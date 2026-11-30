#!/usr/bin/env node
'use strict';
/**
 * linkprok — attribution-claim pipeline.
 *
 *   verify <profile>       one full closed-loop run on the attached device
 *   send <profile>         fire units only (no device)
 *   pair <profile>         send one, then close it on the device
 *   probe <profile>        shoot the template once and show what came back
 *   templates              list profiles and validate them
 *   import --ips file      load claim IPs into the pool
 *   pool                   claim-IP budget and per-market spread
 *   check --proxies file   health/geo scan of proxies
 *   stats                  ledger report
 *   plan --count N         market quota preview
 *   egress                 run the device forwarder
 *
 * The unit of work is (profile, claim IP). `af_ip` is always the device's real
 * egress and the request itself may leave anywhere — see README.
 */
const fs = require('fs');
const path = require('path');
const { CONFIG } = require('./src/config');
const net = require('./src/net');
const template = require('./src/template');
const { IpPool } = require('./src/ipPool');
const { Ledger } = require('./src/ledger');
const { runUnit, runBatch, measureDeviceEgress } = require('./src/engine');
const attribution = require('./src/attribution');
const { quota } = require('./src/model');
const { ConfigError } = require('./src/errors');

const argv = process.argv.slice(2);
let cmd = argv[0] || 'help';
const flag = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
};
const num = (name, def) => {
  const v = Number(flag(name, NaN));
  return Number.isFinite(v) ? v : def;
};
const str = (name, def) => {
  const v = flag(name, def);
  return typeof v === 'string' ? v : def;
};
const geoList = () => {
  const v = flag('geo', null);
  return typeof v === 'string' ? v.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean) : [];
};

const profileName = (arg) => arg || str('profile', CONFIG.defaultProfile);

function loadProfile(name) {
  const tpl = template.load(name);
  for (const w of tpl.warnings) process.stderr.write(`[warn] ${tpl.id}: ${w}\n`);
  return tpl;
}

function senderProxy() {
  const raw = str('sender', CONFIG.senderProxy);
  return raw ? net.parseProxy(raw) : null;
}

function openPool() {
  return new IpPool({
    file: str('claim-ips', CONFIG.claimIps),
    cooldownHours: num('cooldown', CONFIG.claimCooldownHours),
    maxPerDay: num('max-per-day', CONFIG.maxClaimsPerDay),
  });
}

function parseIps(file) {
  return fs
    .readFileSync(path.resolve(file), 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => {
      // "1.2.3.4:7897" | "http://u:p@1.2.3.4:1" | "1.2.3.4 US" | "1.2.3.4"
      let ip = null;
      let geo = null;
      let proxy = null;
      const parts = l.split(/\s+/);
      if (parts.length > 1 && /^[A-Za-z]{2}$/.test(parts[1])) geo = parts[1].toUpperCase();
      const cand = parts[0];
      if (cand.includes('://')) {
        proxy = cand;
        try {
          ip = net.parseProxy(cand).host;
        } catch {
          return null;
        }
      } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(cand)) {
        ip = cand.split(':')[0];
        proxy = `http://${cand}`;
      } else {
        // Bare IP, possibly with a trailing " US" tag already stripped above.
        ip = cand;
      }
      return { ip, geo, proxy };
    })
    .filter(Boolean);
}

function line(row) {
  const bits = [row.status || '?', row.app || '-', row.arm || '-', row.af_ip || '-', row.geo || '-'];
  if (row.problems) bits.push(row.problems.join('|'));
  return bits.join(' ');
}

async function main() {
  switch (cmd) {
    case 'templates': {
      const names = template.profileNames();
      if (!names.length) throw new ConfigError(`no profiles in ${template.PROFILE_DIR}`);
      let bad = 0;
      for (const n of names) {
        try {
          const t = template.load(n);
          const idCount = t.query.filter((f) => template.FORBIDDEN_IDENTIFIERS.includes(f.key)).length;
          console.log(`ok    ${t.id}  ${t.arm.padEnd(7)} ${t.app.package} ids=${idCount} q=${t.query.length}`);
          for (const w of t.warnings) console.log(`      warn ${w}`);
        } catch (err) {
          bad++;
          console.log(`FAIL  ${n}: ${err.message}`);
        }
      }
      if (bad) process.exitCode = 1;
      break;
    }
    case 'probe': {
      const tpl = loadProfile(profileName(argv[1]));
      const afIp = str('af-ip', null) || (await measureDeviceEgress(CONFIG.deviceProxy, CONFIG.timeout));
      if (!afIp) throw new ConfigError(`could not read the device egress via ${CONFIG.deviceProxy} (is src/egress.js up?)`);
      const res = await require('./src/s2s').send(tpl, {
        af_ip: afIp,
        proxy: senderProxy(),
        timeout: num('timeout', CONFIG.timeout),
      });
      console.log(`endpoint  ${res.url.replace(/\?.*/, '')}`);
      console.log(`af_ip     ${afIp}`);
      console.log(`response  ${res.status} cache=${res.cache || '-'} body=${JSON.stringify(res.body)}`);
      console.log(`marker    ${res.marker}  clickid ${res.clickid}`);
      if (!res.ok) {
        console.log(`problems  ${res.problems.join('; ')}`);
        process.exitCode = 1;
      }
      break;
    }
    case 'send': {
      const tpl = loadProfile(profileName(argv[1]));
      const count = num('count', 1);
      const ledger = new Ledger(str('ledger', CONFIG.ledger));
      const pool = flag('no-pool', false) === true ? null : openPool();
      if (pool && !pool.size) throw new ConfigError(`claim pool is empty — import IPs first (${pool.file})`);
      const base = {
        tpl,
        ledger,
        ipPool: pool,
        senderProxy: senderProxy(),
        deviceProxy: flag('no-verify', false) === true ? null : CONFIG.deviceProxy,
        verifyEgress: flag('no-verify', false) !== true,
        af_ip: str('af-ip', null) || undefined,
        geo: geoList()[0] || null,
        timeout: num('timeout', CONFIG.timeout),
      };
      console.log(`${tpl.id} x${count} sender=${base.senderProxy ? `${base.senderProxy.host}:${base.senderProxy.port}` : 'direct'} verify=${base.verifyEgress}`);
      const { stats } = await runBatch({
        ...base,
        count,
        concurrency: num('concurrency', 1),
        geo: geoList(),
        peakOnly: flag('peak', false) === true,
        onProgress(s, r) {
          if (r) console.log(`  ${line(r.row)}`);
          if (s.done === s.total) console.log(`done ok=${s.ok} fail=${s.fail} skipped=${s.skipped}`);
        },
      });
      if (!stats.ok) process.exitCode = 1;
      break;
    }
    case 'pair': {
      const tpl = loadProfile(profileName(argv[1]));
      if (flag('no-store', false) === true) break;
      const ledger = new Ledger(str('ledger', CONFIG.ledger));
      const pool = flag('no-pool', false) === true ? null : openPool();
      const afIp = str('af-ip', null) || (await measureDeviceEgress(CONFIG.deviceProxy, CONFIG.timeout));
      if (!afIp) throw new ConfigError(`could not read the device egress via ${CONFIG.deviceProxy}`);
      if (pool && !str('af-ip', null) && !pool.available(afIp)) {
        console.log(`[warn] claim IP ${afIp} already used/cooling — expect a cached record`);
      }

      // The exit can drift (multi-IP nodes rotate per connection). Send, then
      // re-read: if the device moved, af_ip no longer matches the install and
      // the only honest verdict is Organic. Retry on a fresh reading.
      const attempts = num('attempts', 3);
      let res = null;
      let sentIp = afIp;
      for (let i = 1; i <= attempts; i++) {
        sentIp = i === 1 ? afIp : await measureDeviceEgress(CONFIG.deviceProxy, CONFIG.timeout);
        if (!sentIp) throw new ConfigError('could not read the device egress');
        res = await runUnit({
          tpl,
          ledger,
          ipPool: pool,
          senderProxy: senderProxy(),
          deviceProxy: CONFIG.deviceProxy,
          af_ip: sentIp,
          geo: geoList()[0] || null,
          timeout: num('timeout', CONFIG.timeout),
        });
        console.log(`signal  ${line(res.row)}`);
        if (res.status !== 'sent') break;
        await new Promise((r) => setTimeout(r, 1500));
        const after = await measureDeviceEgress(CONFIG.deviceProxy, CONFIG.timeout);
        if (after && after === sentIp) break;
        console.log(`[warn] egress drifted ${sentIp} -> ${after}; discarding unit (attempt ${i}/${attempts})`);
        ledger.add({ ...res.row, status: 'drifted', note: 'egress moved between send and install' });
        res = null;
      }
      if (!res) {
        process.exitCode = 1;
        break;
      }

      // It is burnt for this window either way; record it so a later run warns.
      if (pool) {
        if (!pool.entries.has(sentIp)) pool.add(sentIp, { source: 'measured' });
        if (!pool.entries.get(sentIp).uses) pool.commit(sentIp, { ok: true });
      }
      console.log(`install on ${sentIp} — device exit re-checked just before`);

      // One impression on a virgin IP does not reliably claim the install: the
      // edge is still a cache miss, and an Organic verdict is final. Confirmed
      // by contrast — a single signal lands Organic, two spaced signals on the
      // same IP land Non-organic with the LAST clickid echoed. Re-fire the
      // same IP before installing (--echoes, default 2).
      const echoes = num('echoes', 2);
      for (let i = 2; i <= echoes; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const again = await runUnit({
          tpl,
          ledger,
          ipPool: null,
          senderProxy: senderProxy(),
          deviceProxy: CONFIG.deviceProxy,
          af_ip: sentIp,
          geo: geoList()[0] || null,
          timeout: num('timeout', CONFIG.timeout),
        });
        console.log(`signal  ${line(again.row)} (echo ${i}/${echoes})`);
        res = again;
      }

      const warm = num('warm', 300);
      if (warm > 0) {
        console.log(`settling ${sentIp} for ${warm}s (skip with --warm 0)`);
        await new Promise((r) => setTimeout(r, warm * 1000));
        const still = await measureDeviceEgress(CONFIG.deviceProxy, CONFIG.timeout);
        if (still !== sentIp) {
          console.log(`[warn] egress moved to ${still} while settling — expect Organic`);
        }
      }
      if (res.status !== 'sent') {
        process.exitCode = 1;
        break;
      }
      const closer = require('./src/closer');
      const out = await closer.closeLoop({
        pkg: tpl.app.package,
        organic: tpl.arm !== 'cta' && tpl.arm !== 'cta_gaid',
        tranid: res.row.tranid,
        settle: num('settle', 60),
        readFor: num('read-for', 120),
      });
      let judged = attribution.judge(tpl, res, out.verdict);

      // A miss usually means the edge is still holding an older/stale GCD for
      // this IP. Once the impressions are in, the cache refreshes on its own,
      // so re-sending on the SAME IP and reinstalling is a cheap retry.
      const retries = num('retries', 2);
      let attempt = 0;
      while (!judged.ok && out.installed && !out.error && attempt < retries) {
        attempt++;
        const nowIp = await measureDeviceEgress(CONFIG.deviceProxy, CONFIG.timeout);
        if (nowIp !== sentIp) {
          console.log(`[warn] egress moved to ${nowIp}; stopping retries`);
          break;
        }
        console.log(`miss on ${sentIp} — re-firing and reinstalling (retry ${attempt}/${retries})`);
        for (let i = 0; i < echoes; i++) {
          res = await runUnit({
            tpl,
            ledger,
            ipPool: null,
            senderProxy: senderProxy(),
            deviceProxy: CONFIG.deviceProxy,
            af_ip: sentIp,
            geo: geoList()[0] || null,
            timeout: num('timeout', CONFIG.timeout),
          });
          console.log(`signal  ${line(res.row)} (retry ${attempt} echo ${i + 1}/${echoes})`);
          await new Promise((r) => setTimeout(r, 2000));
        }
        await new Promise((r) => setTimeout(r, 30000));
        const again = await closer.closeLoop({
          pkg: tpl.app.package,
          organic: tpl.arm !== 'cta' && tpl.arm !== 'cta_gaid',
          tranid: res.row.tranid,
          settle: num('settle', 60),
          readFor: num('read-for', 120),
        });
        Object.assign(out, again);
        judged = attribution.judge(tpl, res, out.verdict);
        console.log(`verdict ${JSON.stringify(out.verdict)}`);
      }
      console.log(`install ${out.installed ? 'ok' : 'FAILED'} ${out.error || ''}`.trim());
      console.log(judged.ok ? 'PASS' : `FAIL  ${judged.problems.join('; ')}`);
      ledger.add({ ...res.row, app: tpl.id, arm: tpl.arm, phase: 'verdict', verdict: out.verdict, pass: judged.ok, problems: judged.problems });
      if (!judged.ok) process.exitCode = 1;
      break;
    }
    case 'verify': {
      // pair, but always from a fresh claim IP and always expecting a pass.
      // Rewrite in place and re-enter; `cmd` is the loop variable, so it has to
      // move too or this recurses forever on 'verify'.
      argv[0] = 'pair';
      cmd = 'pair';
      return main();
    }
    case 'import': {
      const file = str('ips', null);
      if (!file) throw new ConfigError('usage: import --ips file.txt');
      const pool = openPool();
      const { added, skipped } = pool.addMany(parseIps(file), { source: path.basename(file) });
      console.log(`added ${added} skipped ${skipped} total ${pool.size}`);
      console.log(JSON.stringify(pool.stats()));
      break;
    }
    case 'pool': {
      const pool = openPool();
      console.log(JSON.stringify(pool.stats(), null, 2));
      break;
    }
    case 'check': {
      const file = str('proxies', null);
      if (!file) throw new ConfigError('usage: check --proxies file.txt');
      const health = require('./src/health');
      const lines = fs.readFileSync(path.resolve(file), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
      console.log(`checking ${lines.length} proxies...`);
      const rows = await health.check(lines, {
        concurrency: num('concurrency', 8),
        log: (r) => {
          if (r.ok) console.log(`  ok   ${r.cc} ${(r.residential ? 'residential' : 'datacenter').padEnd(11)} ${String(r.ms).padStart(5)}ms ${r.ip} ${String(r.isp).slice(0, 32)}`);
          else console.log(`  fail ${String(r.raw).slice(0, 40)} ${r.error}`);
        },
      });
      const good = rows.filter((r) => r.ok);
      const keep = good.filter((r) => r.residential);
      const out = path.resolve(str('out', path.join(path.dirname(path.resolve(file)), 'proxies.ok.txt')));
      fs.writeFileSync(out, keep.map((r) => r.raw).join('\n') + (keep.length ? '\n' : ''));
      console.log(`\nalive ${good.length}/${rows.length} residential ${keep.length} -> ${out}`);
      break;
    }
    case 'stats': {
      console.log(JSON.stringify(new Ledger(str('ledger', CONFIG.ledger)).stats(), null, 2));
      break;
    }
    case 'plan': {
      for (const q of quota(num('count', 100))) console.log(`${q.geo.cc.padEnd(3)} ${q.geo.tz.padEnd(18)} ${q.count}`);
      break;
    }
    case 'egress': {
      process.env.PORT = String(num('port', 8899));
      const up = str('upstream', process.env.UPSTREAM || null);
      if (up) process.env.UPSTREAM = up.startsWith('http') ? up : `http://${up}`;
      process.env.EGRESS_LOG = str('log', '_probe2/egress.log');
      require('./src/egress');
      await new Promise(() => {});
      break;
    }
    default: {
      console.log(
        [
          'linkprok <command> [profile] [options]',
          '',
          '  templates                 validate + list profiles',
          '  probe [profile]           shoot the template once, show the response',
          '  send [profile]            fire units from the claim pool',
          '  pair [profile]            send one, then install + read the verdict',
          '  verify [profile]          alias of pair',
          '  import --ips file.txt     load claim IPs (ip, ip:port, proxy, or "ip XX")',
          '  pool                      claim-IP budget',
          '  check --proxies f.txt     proxy health/geo scan',
          '  stats                     ledger report',
          '  plan --count N            market quota preview',
          '  egress                    device forwarder (--upstream host:port)',
          '',
          'options',
          '  --profile name            profile id (default LINKPROK_PROFILE)',
          '  --af-ip IP                override the claim IP (default: read the device)',
          '  --sender proxy://         physical egress for the request (default LINKPROK_SENDER_PROXY)',
          '  --geo XX                  restrict claim market',
          '  --claim-ips file          claim pool state file',
          '  --count N --concurrency N batch size / parallelism',
          '  --no-verify               do not check af_ip against the device',
          '  --no-pool                 do not consume claim IPs',
          '  --peak                    only send in local evening hours',
          '  --warm SECONDS            settle time before installing (default 300, 0 = off)',
          '  --echoes N                impressions on the claim IP before installing (default 2)',
          '  --retries N               re-fire + reinstall on a miss (default 2)',
          '  --attempts N              fresh-egress retries on drift (default 3)',
          '',
          `device egress : ${CONFIG.deviceProxy}`,
          `sender egress : ${CONFIG.senderProxy || '(direct)'}`,
          `profiles      : ${template.PROFILE_DIR}`,
        ].join('\n'),
      );
    }
  }
}

main().catch((err) => {
  console.error(`error: ${err.message}`);
  process.exit(1);
});
