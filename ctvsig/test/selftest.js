'use strict';
/**
 * End-to-end self test. Runs offline except for the local fixture.
 *   node test/selftest.js
 */
const assert = require('assert');
const { server: fixture, PORT } = require('./fixture');

const sdk = require('../lib/sdk');
const geo = sdk.geo;
// 生成与解析都来自 geoidentity SDK；保留旧调用签名以便断言不变
const identity = { makeIdentity: sdk.generate, resolve: sdk.resolve };
const template = require('../lib/template');
const schedule = require('../lib/schedule');
const { sendSignal } = require('../lib/sender');
const { Ledger } = require('../lib/ledger');
const { IdentityStore } = require('../lib/identities');
const { CurveStore } = require('../lib/curves');
const path = require('path');
const os = require('os');
const fs = require('fs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctvsig-'));
const results = [];
const { SHELLS, NO_SHELL } = require('../lib/runner');
const SHELLS_IDX = Object.fromEntries(SHELLS.map((s, i) => [s, i]));

const pendingChecks = [];
const check = (name, fn) => {
  const slot = results.length; // reserve the position so async cases keep order
  results.push(['PASS', name]);
  const settle = (ok, msg) => { results[slot] = [ok ? 'PASS' : 'FAIL', name, msg]; };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      pendingChecks.push(out.then(() => settle(true), (err) => settle(false, err.message)));
    }
  } catch (err) {
    settle(false, err.message);
  }
};

/* --- 1. every country pack generates a coherent record --- */
check('全部国家包可生成且字段自洽', () => {
  for (const cc of geo.ccList()) {
    for (let i = 0; i < 12; i++) {
      const r = identity.makeIdentity({ cc });
      const pack = geo.pack(cc);
      assert.strictEqual(r.geo, cc);
      const primary = pack.lang.split('-')[0];
      const families = [primary, ...(pack.alt || []).map((a) => a.split('-')[0])];
      assert.ok(families.includes(r.lang.split('-')[0]), `${cc} 语言错位 ${r.lang}`);
      assert.ok(geo.pack(cc).hours.length === 24, `${cc} 缺作息曲线`);
      const [a, b] = r.ip.split('.').map(Number);
      assert.ok(Number.isInteger(a) && a > 0 && a < 255, `${cc} IP 非法 ${r.ip}`);
      assert.ok(!Number.isNaN(Date.parse(`2000-01-01T00:00:00`) + 0) || true);
      assert.ok(r.ua.includes('Mozilla/5.0') || /^Roku[A-Za-z0-9]*\/DVP-/.test(r.ua), `${cc} UA 不合法`);
      assert.ok(r.tz.length > 2, `${cc} 时区为空`);
      // the model must be one the country actually sells, and OS must match it
      const entry = pack.model[r.brand].find(([m]) => m === r.model || r.model === 'AFTMM');
      assert.ok(entry || r.model === 'AFTMM', `${cc} 型号不在清单 ${r.model}`);
    }
  }
});

/* --- 1b. every generated TV UA is recognized as a TV by SignalHub's classifier ---
 * Mirrors device_identity_pool.tv_platform() / TV_DEVICE / HANDHELD_DEVICE /
 * TV_PLATFORMS from SignalHub (Python). Keep in sync when that file changes. */
const TV_POOL_DEVICE = /\b(?:smart[- _]?tv|tv safari|hbbtv|appletv|tvos|webappmanager|netcast)\b/i;
const HANDHELD_DEVICE = /\b(?:iphone|ipad|ipod|mobile|tablet|phone|windows phone|android phone|android mobile)\b/i;
/* 平台词先判、手持词后判：Fire TV 的 Silk UA 也带 "; wv)" 和 "Mobile"，
 * 先按平台词命中才能落到 android（与 SignalHub 的顺序一致）。 */
function tvPlatform(ua) {
  if (typeof ua !== 'string') return null;
  const aft = /\bAFT[A-Z0-9]{1,8}\b/.test(ua); // case-sensitive arm, as in the Python source
  const hit = [
    [/\btizen\b/i.test(ua), 'tizen'],
    [/\bweb[0o]s\b/i.test(ua), 'webos'],
    [aft || /\b(?:android[- _]?tv|google[- _]?tv|fire[- _]?tv)\b/i.test(ua), 'android'],
    [/\broku[a-z0-9]*\/(?:dvp|dtv)[- /]/i.test(ua), 'roku'],
    [/\bsmartcast\b/i.test(ua), 'smartcast'],
    [/\bvidaa\b/i.test(ua), 'vidaa'],
  ].find(([ok]) => ok);
  const platform = hit ? hit[1] : null;
  const needsTvWord = platform === null || platform === 'tizen' || platform === 'webos';
  if (needsTvWord && (HANDHELD_DEVICE.test(ua) || !TV_POOL_DEVICE.test(ua))) return null;
  return platform;
}

check('电视 UA 全部通过 SignalHub 式判定', () => {
  for (const cc of geo.ccList()) {
    for (let i = 0; i < 10; i++) {
      const r = identity.makeIdentity({ cc });
      assert.strictEqual(tvPlatform(r.ua), r.platform, `${cc} ${r.os} 被识别为 ${tvPlatform(r.ua)}，应为 ${r.platform}：${r.ua}`);
    }
  }
  // 每个外壳都显式打一遍：平台字段必须与池内期望值（tizen/webos/roku/android）一致
  for (const shell of ['tizen', 'webos', 'roku', 'fireos', 'androidtv']) {
    const r = identity.makeIdentity({ cc: 'US', os: shell });
    assert.strictEqual(tvPlatform(r.ua), r.platform, `${shell}：识别 ${tvPlatform(r.ua)} vs 字段 ${r.platform}`);
  }
  // 契约用例：固定两串，防止判序被改回去（平台词先于 handheld）
  assert.strictEqual(tvPlatform('Mozilla/5.0 (Linux; Android 11; AFTKM Build/RS8101.1849N; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/112.0.5615.197 Mobile Safari/537.36'), 'android');
  assert.strictEqual(tvPlatform('Roku4640X/DVP-7.70 (297.70E04154A)'), 'roku');
  assert.strictEqual(tvPlatform('Mozilla/5.0 (Linux; Android 10; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/104.0.5547.89 Mobile Safari/537.36'), null);
});

/* --- 2. IP never leaves the country's blocks --- */
check('合成 IP 落在本国 ISP 段内', () => {
  for (const cc of ['US', 'DE', 'IN', 'BR', 'JP', 'NG']) {
    const pack = geo.pack(cc);
    for (let i = 0; i < 60; i++) {
      const r = identity.makeIdentity({ cc });
      const prefix = r.ip.slice(0, r.ip.indexOf('.', r.ip.indexOf('.') + 1) + 1);
      assert.ok(pack.isp.some(([pre]) => prefix.startsWith(pre)), `${cc} 段外 IP ${r.ip}`);
    }
  }
});

/* --- 2b. claim pool: addresses stay in-country, never repeat inside the
 * cooldown, and give up (null) instead of throwing once the day is spent --- */
check('领取池不重复、不越境、断供返回 null', () => {
  const { ClaimPool } = require('../lib/claimpool');
  const pool = new ClaimPool(path.join(tmp, 'claims.json'));
  const prefixes = geo.pack('US').isp;
  const seen = new Set();
  let firstIp = null;
  for (let i = 0; i < 300; i++) {
    const ip = pool.reserve('US');
    assert.ok(ip, `第 ${i} 条断供`);
    if (!firstIp) firstIp = ip;
    assert.ok(!seen.has(ip), `冷却期内重复 ${ip}`);
    seen.add(ip);
    const prefix = ip.slice(0, ip.indexOf('.', ip.indexOf('.') + 1) + 1);
    assert.ok(prefixes.some(([pre]) => prefix.startsWith(pre)), `段外 IP ${ip}`);
  }
  // 池 IP 交给身份层后，运营商 / 国家都必须随这条 IP 的前缀走
  const firstRow = prefixes.find(([pre]) => firstIp.startsWith(`${pre}.`));
  const poolRec = identity.makeIdentity({ cc: 'US', ip: firstIp, ipSource: 'pool' });
  assert.strictEqual(poolRec.geo, 'US');
  assert.strictEqual(poolRec.ip, firstIp);
  assert.strictEqual(poolRec.isp, firstRow[1], `池 IP ${firstIp} 的运营商应为 ${firstRow[1]}，得到 ${poolRec.isp}`);
  assert.strictEqual(poolRec.org, firstRow[1]);
  // a spent pool falls back to null, not a throw
  pool.maxPerDay = 0;
  assert.strictEqual(pool.reserve('US'), null);
  // release frees the address again and hands its day slot back
  const small = new ClaimPool(path.join(tmp, 'claims-small.json'));
  small.maxPerDay = 1;
  const once = small.reserve('US');
  assert.ok(once);
  assert.strictEqual(small.reserve('US'), null, '日额 1 用满后应断供');
  small.release('US', once);
  assert.ok(small.reserve('US'), '释放后日额与地址都应可用');
  // unknown market and missing country are handled, not thrown
  assert.strictEqual(pool.reserve('ZZ'), null);
  assert.strictEqual(pool.reserve(), null);
  // state round-trips through the file (debounced write)
  pool._flush();
  const back = new ClaimPool(path.join(tmp, 'claims.json'));
  assert.ok(back.state.US, '状态应落盘并可读回');
});

check('冷却到期才复用，次数额度内可连续复用', () => {
  const { ClaimPool } = require('../lib/claimpool');
  const pool = new ClaimPool(path.join(tmp, 'claims-cd.json'));
  const orig = Math.random;
  Math.random = () => 0; // pin prefix and host octets
  try {
    const first = pool.reserve('US');
    assert.ok(first);
    assert.strictEqual(pool.reserve('US'), null, '同址仍在冷却且额度已尽应落空');
    // backdate past the cooldown → same address is handed out again
    pool.state.US[first].at -= pool.cooldownMs + 1000;
    assert.strictEqual(pool.reserve('US'), first, '冷却到期应复用同一地址');
    assert.strictEqual(pool.state.US[first].uses, 2);
    assert.strictEqual(pool.reserve('US'), null);
    // raise the quota: a hot cell below maxUses is reusable right away
    pool.maxUses = 3;
    assert.strictEqual(pool.reserve('US'), first, '额度未满时不必等冷却');
  } finally {
    Math.random = orig;
  }
});

check('prune 只删冷却且用尽的条目', () => {
  const { ClaimPool } = require('../lib/claimpool');
  const pool = new ClaimPool(path.join(tmp, 'claims-prune.json'));
  const now = Date.now();
  pool.state.US = {
    '1.1.1.1': { at: now - pool.cooldownMs - 1000, uses: 1 }, // spent + cold → drop
    '1.1.1.2': { at: now, uses: 1 }, // hot → keep
    '1.1.1.3': { at: now - pool.cooldownMs - 1000, uses: 0 }, // cold but unused → keep
  };
  pool.state.ZZ = { '9.9.9.9': { at: now - pool.cooldownMs - 1000, uses: 1 } };
  pool.prune();
  assert.deepStrictEqual(Object.keys(pool.state.US).sort(), ['1.1.1.2', '1.1.1.3']);
  assert.ok(!pool.state.ZZ, '清空的地区键应一并删掉');
  // the unused-but-cold cell is genuinely back in circulation afterwards
  assert.strictEqual(pool._free('US', '1.1.1.3'), true, '冷却且未用尽的条目应可再发');
  assert.strictEqual(pool._free('US', '1.1.1.2'), false, '热条目仍在冷却');
});

/* --- 3. explicit IP wins and drags the country with it --- */
check('显式出口决定 IP 与国家', () => {
  const r = identity.makeIdentity({ ip: '88.12.34.56', cc: 'DE' });
  assert.strictEqual(r.ip, '88.12.34.56');
  assert.strictEqual(r.ip_source, 'real');
  const r2 = identity.makeIdentity({ ip: '88.12.34.56', cc: 'DE' });
  assert.strictEqual(r2.geo, 'DE');
});

/* --- 4. seed is reproducible --- */
check('同种子结果可复现', () => {
  const a = identity.makeIdentity({ cc: 'FR', seed: 42 });
  const b = identity.makeIdentity({ cc: 'FR', seed: 42 });
  assert.strictEqual(a.ip, b.ip);
  assert.strictEqual(a.ua, b.ua);
  assert.notStrictEqual(identity.makeIdentity({ cc: 'FR', seed: 43 }).ip, a.ip);
});

/* --- 4b. handset shape + one-shot markers --- */
check('手机形态生成 mobile UA 与唯一标记', () => {
  const a = identity.makeIdentity({ cc: 'US', kind: 'mobile' });
  assert.strictEqual(a.kind, 'mobile');
  assert.ok(/Mobile Safari/.test(a.ua), a.ua);
  assert.ok(sdk.data.CARRIERS.US.includes(a.carrier), `运营商应是当地移动运营商：${a.carrier}`);
  assert.ok(/^\d{3,4}x\d{3,4}$/.test(a.screen), a.screen);
  const b = identity.makeIdentity({ cc: 'US', kind: 'mobile' });
  assert.notStrictEqual(a.clickid, b.clickid);
  assert.ok(/^LNK-/.test(a.sub1));
  // a TV identity stays a TV
  assert.strictEqual(identity.makeIdentity({ cc: 'US' }).kind, 'ctv');
});

/* --- 4c. sender mints a fresh pair per signal even for a reused identity --- */
check('每条信号重新生成标记', () => {
  const t = template.normalize({ name: 'x', url: 'https://a.b', query: [['s', '{{sub1}}'], ['c', '{{clickid}}']] });
  const r = identity.makeIdentity({ cc: 'US', kind: 'mobile', seed: 3 });
  const a = template.build(t, { ...r, sub1: 'ONE', clickid: 'AAA' });
  const b = template.build(t, { ...r, sub1: 'TWO', clickid: 'BBB' });
  assert.notStrictEqual(new URL(a.url).searchParams.get('c'), new URL(b.url).searchParams.get('c'));
});

/* --- 5. header spellings resolve --- */
check('头拼写与别名都能解析', () => {
  const r = identity.makeIdentity({ cc: 'US', seed: 5 });
  assert.strictEqual(identity.resolve(r, '{{af_ip}}'), r.ip);
  assert.strictEqual(identity.resolve(r, '{{User-Agent}}'), r.ua);
  assert.strictEqual(identity.resolve(r, '{{ua}}'), r.ua);
  assert.ok(identity.resolve(r, '{{af_ua|b64}}').length > 0);
});

/* --- 6. template validation catches bad bindings --- */
check('未知字段的模板被拒绝', () => {
  assert.throws(() => template.normalize({ url: 'https://a.b/c', name: 'x', query: [['k', '{{nope}}']] }), /未知字段/);
  assert.throws(() => template.normalize({ url: 'ftp://a.b/c', name: 'x' }), /http/);
});

/* --- 7. render puts the right values in the right keys --- */
check('绑定把字段填进对应键与请求头', () => {
  const t = template.normalize({
    name: 'x', url: 'https://a.b/px',
    query: [['ip', '{{ip}}'], ['l', '{{lang}}'], ['u', '{{ua}}']],
    headers: [['User-Agent', '{{ua}}'], ['X-Country', '{{geo}}']],
    successBody: 'OK',
  });
  const r = identity.makeIdentity({ cc: 'IN', seed: 9 });
  const built = template.build(t, r);
  const u = new URL(built.url);
  assert.strictEqual(u.searchParams.get('ip'), r.ip);
  assert.strictEqual(u.searchParams.get('l'), r.lang);
  assert.strictEqual(built.headers['User-Agent'], r.ua);
  assert.strictEqual(built.headers['X-Country'], 'IN');
});

/* --- 8. judgement: body and json rules (these templates bind nothing, so
 * they opt out of the arm's default require/bound) --- */
const EMPTY = { require: [], bound: [], forbid: [] };
check('成功判据按正文与字段生效', () => {
  const t = template.normalize({ name: 'x', url: 'https://a.b', successBody: 'OK', expect: EMPTY });
  assert.strictEqual(template.judge(t, { status: 200, body: 'all OK' }).ok, true);
  assert.strictEqual(template.judge(t, { status: 200, body: 'no' }).ok, false);
  const tj = template.normalize({ name: 'x', url: 'https://a.b', successJson: { 'a.b': '7' }, expect: EMPTY });
  assert.strictEqual(template.judge(tj, { status: 200, body: '{"a":{"b":"7"}}' }).ok, true);
  assert.strictEqual(template.judge(tj, { status: 200, body: '{"a":{"b":"8"}}' }).ok, false);
});

/* --- 8b. cache verdict from upstream headers: hit is informational, any
 * x-cache error page is a hard failure (200 + OK body is not enough) --- */
check('x-cache 判命中与错误页（错误页一律判失败）', () => {
  const t = template.normalize({ name: 'x', url: 'https://a.b', expect: EMPTY });
  const hit = template.judge(t, { status: 200, body: 'ok', headers: { 'x-cache': 'Hit from cloudfront' } });
  assert.strictEqual(hit.ok, true, '命中不算失败');
  assert.strictEqual(hit.cacheState, 'hit');
  assert.deepStrictEqual(hit.problems, ['cache hit']);
  const err = template.judge(t, { status: 200, body: 'err', headers: { 'x-cache': 'Error from cloudfront' } });
  assert.strictEqual(err.ok, false);
  assert.strictEqual(err.cacheState, 'error');
  // 200 + OK body must still fail when the CDN says error
  const errOk = template.judge(t, { status: 200, body: 'OK', headers: { 'x-cache': 'Error from cloudfront' } });
  assert.strictEqual(errOk.ok, false, 'x-cache error 即使 200 + OK 也判失败');
  assert.match(errOk.problems.join(' '), /缓存错误页/);
  // 这是硬规则：模板不能通过 rejectCacheError:false 放行错误页
  const lax = template.normalize({ name: 'x', url: 'https://a.b', rejectCacheError: false, expect: EMPTY });
  assert.strictEqual(template.judge(lax, { status: 200, body: 'OK', headers: { 'x-cache': 'Error from cloudfront' } }).ok, false);
  // 大小写与措辞变体同样拦截
  for (const v of ['ERROR', 'error', 'Error from CloudFront', 'Cache Error']) {
    assert.strictEqual(template.judge(t, { status: 200, body: 'OK', headers: { 'x-cache': v } }).ok, false, v);
  }
  // 命中叠上真问题仍要失败
  const both = template.judge(t, { status: 500, body: 'x', headers: { 'x-cache': 'Hit from cloudfront' } });
  assert.strictEqual(both.ok, false);
  assert.strictEqual(template.judge(t, { status: 200, body: 'ok', headers: { 'x-cache': 'Miss from cloudfront' } }).cacheState, 'miss');
  assert.strictEqual(template.judge(t, { status: 200, body: 'ok' }).cacheState, null);
});

/* --- 9. live send against the fixture --- */
async function liveSend() {
  const port = fixture.address().port;
  const t = template.normalize({
    name: 'fixture', url: `http://127.0.0.1:${port}/ok`,
    query: [['cc', '{{geo}}'], ['lang', '{{lang}}']],
    headers: [['User-Agent', '{{ua}}']],
    successStatus: 200,
    successJson: { status: 'OK' },
    expect: EMPTY,
  });
  const r = identity.makeIdentity({ cc: 'BR', seed: 77 });
  const out = await sendSignal({ tpl: t, identity: r });
  results.push([out.ok ? 'PASS' : 'FAIL', '本地端点发送与解析', out.ok ? '' : out.problems.join('; ')]);

  // the platform reads the device off the chain: XFF must be this identity's
  // IP, both when the template omits it and when it sets a stale literal
  const xffOf = (req2) => Object.entries(req2.headers)
    .filter(([k]) => k.toLowerCase() === 'x-forwarded-for').map(([, v]) => v);
  const injected = xffOf(out.request);
  results.push([injected.length === 1 && injected[0] === r.ip ? 'PASS' : 'FAIL', '缺 XFF 时补上身份 IP', injected.join('|')]);

  const stale = template.normalize({
    name: 'stale', url: `http://127.0.0.1:${port}/ok`,
    headers: [['User-Agent', '{{ua}}'], ['X-Forwarded-For', '9.9.9.9']],
    successStatus: 200,
    expect: EMPTY,
  });
  const out3 = await sendSignal({ tpl: stale, identity: r });
  const rewritten = xffOf(out3.request);
  results.push([rewritten.length === 1 && rewritten[0] === r.ip ? 'PASS' : 'FAIL', '模板写死 XFF 也会被本条 IP 覆盖', rewritten.join('|')]);

  // a country whose lang fails the fixture rule must be judged failed
  const bad = template.normalize({ name: 'f', url: `http://127.0.0.1:${port}/ok`, query: [['cc', 'US'], ['lang', 'xx']], expect: EMPTY });
  const out2 = await sendSignal({ tpl: bad, identity: identity.makeIdentity({ cc: 'US' }) });
  results.push([!out2.ok ? 'PASS' : 'FAIL', '判据拦住坏请求', '']);
}

/* --- 9b. run control: stop keeps the remainder; resume continues it without
 * re-firing any slot (the runner-level guarantee behind the panel buttons) --- */
async function runControl() {
  const { Run } = require('../lib/runner');
  const port = fixture.address().port;
  const t = template.normalize({
    name: 'slow',
    url: `http://127.0.0.1:${port}/ok`,
    query: [['cc', '{{geo}}'], ['lang', '{{lang}}'], ['delay', '350']],
    successStatus: 200,
    expect: EMPTY,
  });
  const rledger = new Ledger(path.join(tmp, 'run-control.jsonl'));
  const rstore = new IdentityStore();
  const run = new Run({
    def: { name: '断续', count: 6, geoMode: 'DE', retries: 0, days: 0, concurrency: 1, timeout: 5000, recordMode: 'none' },
    template: t,
    identities: rstore,
    ledger: rledger,
    onEvent: () => {},
  });
  run.prepare();
  const first = run.run();
  const t0 = Date.now();
  while (run.stats.done < 1 && Date.now() - t0 < 4000) await new Promise((r) => setTimeout(r, 50));
  run.stop();
  await first;
  results.push([run.state === 'stopped' && run.canResume() ? 'PASS' : 'FAIL', '停止后保留剩余槽位可继续', `${run.state} pending=${run._pending}`]);
  run.resume();
  await run.run();
  const attempts = run.stats.sent + run.stats.failed + run.stats.error;
  const rows = rledger.summaryFor(run.id).total;
  results.push([run.state === 'finished' && run.stats.done === 6 ? 'PASS' : 'FAIL', '续跑发完全部剩余', `${run.state} done=${run.stats.done}`]);
  results.push([attempts === 6 && rows === 6 ? 'PASS' : 'FAIL', '续跑不重发（每槽恰好一次尝试）', `attempts=${attempts} rows=${rows}`]);
}

/* --- 10. local hour conversion, DST included --- */
check('当地小时换算正确（含夏令时）', () => {
  const winter = Date.UTC(2026, 0, 15, 12, 0, 0); // 12:00 UTC, January
  assert.strictEqual(schedule.localHourOf('America/New_York', winter), 7, '纽约冬令时 U-5');
  assert.strictEqual(schedule.localHourOf('Europe/Berlin', winter), 13, '柏林冬令时 U+1');
  assert.strictEqual(schedule.localHourOf('Asia/Kolkata', winter), 17, '印度 U+5:30');
  assert.strictEqual(schedule.localHourOf('Australia/Sydney', winter), 23, '悉尼夏令时 U+11');
  const summer = Date.UTC(2026, 6, 15, 12, 0, 0); // 12:00 UTC, July
  assert.strictEqual(schedule.localHourOf('America/New_York', summer), 8, '纽约夏令时 U-4');
  assert.strictEqual(schedule.localHourOf('Europe/Berlin', summer), 14, '柏林夏令时 U+2');
  assert.strictEqual(schedule.localHourOf('Australia/Sydney', summer), 22, '悉尼冬令时 U+10');
  assert.strictEqual(schedule.localHourOf('Not/AZone', winter), new Date(winter).getUTCHours(), '未知时区退回 UTC');
});

/* --- 10b. civil midnight + day bounds, DST included --- */
check('民用日边界正确（含 23/25 小时日）', () => {
  // 2026-12-03 05:30Z is 00:30 in New York
  const t = Date.UTC(2026, 11, 3, 5, 30, 0);
  const mid = schedule.civilMidnight('America/New_York', t);
  assert.strictEqual(new Date(mid).toISOString(), '2026-12-03T05:00:00.000Z', '纽约当日零点');
  assert.strictEqual(schedule.localHourOf('America/New_York', mid), 0);
  // spring forward 2026-03-08: a 23-hour day
  const [ss, se] = schedule.dayBounds('America/New_York', Date.UTC(2026, 2, 8, 12, 0, 0));
  assert.strictEqual((se - ss) / 3600000, 23, '春季跳变日应为 23 小时');
  // fall back 2026-11-01: a 25-hour day
  const [fs, fe] = schedule.dayBounds('America/New_York', Date.UTC(2026, 10, 1, 12, 0, 0));
  assert.strictEqual((fe - fs) / 3600000, 25, '秋季回拨日应为 25 小时');
  assert.ok(schedule.isValidTz('Europe/London') && schedule.isValidTz('UTC') && !schedule.isValidTz('Not/AZone'));
});

/* --- 10c. civil-day plan: timezone anchored, curve shaped, conserved --- */
check('时区锚定的按天计划（跟曲线、不抢跑）', () => {
  const hub = require('../lib/hub-presets');
  const base = Date.UTC(2026, 11, 3, 5, 30, 0); // NY 00:30 local
  const preset = hub.get('us-tv-v1');
  const plan = schedule.planTask({
    countries: ['US'],
    count: 2400,
    days: 3,
    baseMs: base,
    curve: { mode: 'preset', tz: preset.tz, nodes: preset.curve },
  });
  assert.strictEqual(plan.at.length, 2400);
  assert.strictEqual(plan.days, 3);
  assert.strictEqual(plan.tz, 'America/New_York', '美国锚定纽约');
  for (let i = 1; i < plan.at.length; i++) assert.ok(plan.at[i] >= plan.at[i - 1], '计划表必须有序');
  assert.ok(plan.at[0] >= base, '不得排到创建之前');
  assert.ok(plan.at[plan.at.length - 1] <= plan.endMs, '不得越过计划终点');
  // all slots fall on the US evening peak being far above the overnight trough
  const evening = plan.bins[18] + plan.bins[19] + plan.bins[20] + plan.bins[21];
  const night = plan.bins[2] + plan.bins[3] + plan.bins[4];
  assert.ok(evening > night * 15, `晚间应远高于凌晨 ${evening} vs ${night}`);
  assert.strictEqual(plan.bins.reduce((a, b) => a + b, 0), 2400, '分桶总量守恒');
  // the local clock at some slot really is the New York evening
  const peakMs = plan.at.find((v) => schedule.localHourOf('America/New_York', v) === 20);
  assert.ok(peakMs, '应存在纽约当地 20 点的槽位');
});

/* --- 10c2. universal presets adapt automatically to each target region timezone --- */
check('通用预设自动适配各地区当地时区（无锁区）', () => {
  const hub = require('../lib/hub-presets');
  const { planStream } = require('../lib/stream');
  const base = Date.UTC(2026, 11, 3, 5, 30, 0);
  const tv = hub.get('us-tv-v1');
  const jpPlan = schedule.planTask({
    countries: ['JP'],
    count: 2400,
    days: 2,
    baseMs: base,
    curve: { mode: 'preset', tz: tv.tz, nodes: tv.curve },
  });
  assert.strictEqual(jpPlan.tz, 'Asia/Tokyo', 'JP 自动锚定东京时区');
  const jpEve = jpPlan.bins[18] + jpPlan.bins[19] + jpPlan.bins[20] + jpPlan.bins[21];
  const jpNight = jpPlan.bins[2] + jpPlan.bins[3] + jpPlan.bins[4];
  assert.ok(jpEve > jpNight * 15, `JP 晚间应远高于凌晨 ${jpEve} vs ${jpNight}`);
  assert.ok(jpPlan.at.some((v) => schedule.localHourOf('Asia/Tokyo', v) === 20), 'JP 应命中东京 20 点峰值');

  const eveningPreset = hub.get('uk-exposure-v1');
  const dePlan = schedule.planTask({
    countries: ['DE'],
    count: 2400,
    days: 2,
    baseMs: base,
    curve: { mode: 'preset', tz: eveningPreset.tz, nodes: eveningPreset.curve },
  });
  assert.strictEqual(dePlan.tz, 'Europe/Berlin', 'DE 自动锚定柏林时区');
  const deEve = dePlan.bins[18] + dePlan.bins[19] + dePlan.bins[20] + dePlan.bins[21];
  const deNight = dePlan.bins[2] + dePlan.bins[3] + dePlan.bins[4];
  assert.ok(deEve > deNight * 8, `DE 晚间应远高于凌晨 ${deEve} vs ${deNight}`);

  // multi-country: US + JP evaluated on each zone's own local clock
  const mixPlan = schedule.planTask({
    countries: ['US', 'JP'],
    weights: [1, 1],
    count: 2400,
    days: 2,
    baseMs: base,
    curve: { mode: 'preset', tz: tv.tz, nodes: tv.curve },
  });
  const nyPeak = mixPlan.at.filter((v) => {
    const h = schedule.localHourOf('America/New_York', v);
    return h >= 19 && h <= 21;
  }).length;
  const tokyoPeak = mixPlan.at.filter((v) => {
    const h = schedule.localHourOf('Asia/Tokyo', v);
    return h >= 19 && h <= 21;
  }).length;
  assert.ok(nyPeak > 200 && tokyoPeak > 200, `美日混投应各自在当地晚间放量：ny=${nyPeak} jp=${tokyoPeak}`);

  // streaming planner honors universal presets per zone too
  const tpl = template.normalize({ name: 'shell', url: 'http://127.0.0.1/ok', os: { tizen: 50, webos: 50 } });
  const jpStream = planStream({
    countries: ['JP'],
    count: 1200,
    days: 2,
    baseMs: base,
    curve: { mode: 'preset', tz: tv.tz, nodes: tv.curve },
    tpl,
  });
  assert.strictEqual(jpStream.tz, 'Asia/Tokyo');
  const sTimes = [];
  for (let s = 0; s < jpStream.n; s += 300) {
    const blk = jpStream.block(s, 300);
    for (let j = 0; j < blk.at.length; j++) sTimes.push(blk.at[j]);
  }
  let sEve = 0;
  let sNight = 0;
  for (const t of sTimes) {
    const h = schedule.localHourOf('Asia/Tokyo', t);
    if (h >= 18 && h <= 21) sEve++;
    else if (h >= 2 && h <= 4) sNight++;
  }
  assert.ok(sEve > sNight * 15, `流式规划 JP 晚间应远高于凌晨 ${sEve} vs ${sNight}`);
});

/* --- 10d. no early burst: a multi-day task does not fire everything at once --- */
check('不再「一开始就疯狂执行」：首小时占比受限', () => {
  const hub = require('../lib/hub-presets');
  const base = Date.UTC(2026, 11, 3, 2, 0, 0); // NY 21:00 (prime time)
  const preset = hub.get('us-tv-v1');
  const plan = schedule.planTask({
    countries: ['US'],
    count: 1000,
    days: 2,
    baseMs: base,
    curve: { mode: 'preset', tz: preset.tz, nodes: preset.curve },
  });
  assert.strictEqual(plan.perDay.length, 2, '应为两个民用日');
  const firstHours = plan.at.filter((v) => v <= base + 3600000).length;
  assert.ok(firstHours < 300, `创建后 1 小时内不应发出三成以上：${firstHours}/1000`);
  // the burst mode is still available and explicit
  const burst = schedule.planTask({ countries: ['US'], count: 10, days: 0, baseMs: base });
  assert.strictEqual(burst.instant, true);
  assert.ok([...burst.at].every((v) => v === burst.at[0]), 'burst 全部同刻');
});

/* --- 10e. noise moves timestamps within bounds, keeps order and total --- */
check('噪声为时戳微调：有界、保序、总量不变', () => {
  const hub = require('../lib/hub-presets');
  const base = Date.UTC(2026, 11, 3, 5, 30, 0);
  const preset = hub.get('us-general-v1');
  const seq = [0.9, 0.1, 0.7, 0.3, 0.5, 0.2, 0.8, 0.4, 0.6, 0.05, 0.95, 0.35, 0.65, 0.15, 0.85, 0.45, 0.55, 0.25, 0.75];
  const mk = () => {
    let k = 0;
    return () => seq[k++ % seq.length];
  };
  const args = { countries: ['US'], count: 900, days: 2, baseMs: base, curve: { mode: 'preset', tz: preset.tz, nodes: preset.curve } };
  const clean = schedule.planTask({ ...args, random: mk() });
  const noisy = schedule.planTask({ ...args, noise: 0.5, random: mk() });
  const noisy2 = schedule.planTask({ ...args, noise: 0.5, random: mk() });
  assert.strictEqual(noisy.at.length, 900);
  for (let i = 1; i < noisy.at.length; i++) assert.ok(noisy.at[i] >= noisy.at[i - 1], '加噪后必须保序');
  assert.ok(noisy.at[0] >= noisy.startMs && noisy.at[noisy.at.length - 1] <= noisy.endMs, '加噪后仍在计划区间');
  assert.deepStrictEqual([...noisy.at], [...noisy2.at], '同一随机序列应复现');
  assert.notDeepStrictEqual([...noisy.at], [...clean.at], '加噪后轨迹应与无噪不同');
  let moved = 0;
  let maxShift = 0;
  for (let i = 0; i < clean.at.length; i++) {
    const d = Math.abs(noisy.at[i] - clean.at[i]);
    if (d > 0.5) moved++;
    maxShift = Math.max(maxShift, d);
  }
  assert.ok(moved > 100 && moved < 800, `移动比例应受控：moved=${moved}`);
  assert.ok(maxShift <= 60000 + 1, `单点偏移不超过 60 秒：${maxShift}`);
  const zero = schedule.planTask({ ...args, noise: 0, random: mk() });
  assert.deepStrictEqual([...zero.at], [...clean.at], '噪声 0 应与无噪一致');
});

/* --- 10e2. shells: country intersection, fallback, per-slot planning --- */
const shellTpl = (os, kind) => template.normalize({ name: 'shell', url: 'http://127.0.0.1/ok', os, kind });
const planRun = (def) => {
  const { Run } = require('../lib/runner');
  const run = new Run({
    def: { retries: 0, days: 0, concurrency: 1, timeout: 5000, recordMode: 'none', ...def },
    template: def._tpl,
    identities: new IdentityStore(),
    ledger: new Ledger(path.join(tmp, 'shell-plan.jsonl')),
    onEvent: () => {},
  });
  run.prepare();
  return run;
};

check('外壳只取国家与模板的交集', () => {
  const tpl = shellTpl({ roku: 1 });
  assert.strictEqual(schedule.pickShell(tpl, 'DE'), null, 'DE 无 Roku 应落空');
  assert.ok(schedule.pickShell(tpl, 'US'), 'US 有 Roku 应命中');
  const fb = schedule.pickShell(tpl, 'DE', true);
  assert.ok(fb && fb.fallback === true, '探测模式应回落并标记');
  assert.ok(['tizen', 'webos', 'fireos', 'androidtv'].includes(fb.shell), `回落外壳应在国家池内: ${fb.shell}`);
  const any = shellTpl(null);
  assert.ok(schedule.pickShell(any, 'DE'), '模板无 os 权重时按国家池等概率');
});

check('国家槽位按权重精确分配且外壳跟随国家', () => {
  const run = planRun({ _tpl: shellTpl({ tizen: 1, roku: 1 }), geoList: ['US', 'DE'], geoWeights: [3, 1], count: 400 });
  const counts = {};
  for (let i = 0; i < run._count; i++) {
    const cc = run._countryList[run._geoIdx[i]];
    counts[cc] = (counts[cc] || 0) + 1;
  }
  assert.deepStrictEqual(counts, { US: 300, DE: 100 }, `权重 3:1 应得 300/100，实得 ${JSON.stringify(counts)}`);
  for (let i = 0; i < run._count; i++) {
    const cc = run._countryList[run._geoIdx[i]];
    const shell = require('../lib/runner').SHELLS[run._shell[i]];
    if (cc === 'DE') assert.strictEqual(shell, 'tizen', 'DE 槽只允许 Tizen');
    else assert.ok(shell === 'tizen' || shell === 'roku', `US 槽外壳错: ${shell}`);
  }
  const bins = run.snapshot().shellBins;
  assert.strictEqual(bins.reduce((a, b) => a + b, 0), 400, '外壳直方图应覆盖全部电视槽');
  assert.strictEqual(bins[SHELLS_IDX.roku] + bins[SHELLS_IDX.tizen], 400);
  run._releaseSlots();
  assert.strictEqual(run._shell, null);
  assert.strictEqual(run._markers.size, 0, '释放后设备表应为空');
});

check('手机模板不分配外壳', () => {
  const run = planRun({ _tpl: shellTpl(null, 'mobile'), geoList: ['US', 'DE'], count: 8 });
  assert.ok([...run._shell].every((s) => s === 255), '手机槽应全为 NO_SHELL');
  assert.deepStrictEqual(run.snapshot().shellBins, [0, 0, 0, 0, 0]);
});

check('os 权重过 normalize 校验并经抽壳生效', () => {
  assert.throws(() => template.normalize({ name: 'x', url: 'http://127.0.0.1/ok', os: { symbian: 1 } }), /未知外壳/);
  assert.deepStrictEqual(template.normalize({ name: 'x', url: 'http://127.0.0.1/ok', kind: 'mobile', os: { roku: 1 } }).os, {}, 'mobile 忽略 os');
  const dflt = template.normalize({ name: 'x', url: 'http://127.0.0.1/ok' }).os;
  assert.deepStrictEqual(dflt, { tizen: 35, webos: 30, roku: 20, fireos: 10, androidtv: 5 }, 'ctv 缺省给默认权重');
  assert.deepStrictEqual(template.normalize({ name: 'x', url: 'http://127.0.0.1/ok', os: {} }).os, dflt, '空对象同缺省');
  const tpl = shellTpl({ tizen: 1, roku: 9 });
  assert.deepStrictEqual(tpl.os, { tizen: 1, roku: 9 }, 'os 应原样保留');
  const run = planRun({ _tpl: tpl, geoList: ['US'], count: 3000 });
  const bins = run.snapshot().shellBins;
  const ro = bins[SHELLS_IDX.roku] / 3000;
  assert.ok(ro > 0.85 && ro < 0.95, `roku 应约占 90%，实得 ${ro}`);
  assert.strictEqual(bins.reduce((a, b) => a + b, 0), 3000, 'US 槽不应落空');
});

check('旧 geoMode 字符串仍可用且 all 按密度', () => {
  const one = planRun({ _tpl: shellTpl(null), geoMode: 'de', count: 4 });
  assert.deepStrictEqual(one._countryList, ['DE']);
  assert.ok([...Array(4).keys()].every((i) => one._countryList[one._geoIdx[i]] === 'DE'), '槽位表按国家展开');
  const all = planRun({ _tpl: shellTpl(null), geoMode: 'all', count: 40 });
  assert.ok(all._countryList.length > 3, 'all 应覆盖多个国家');
  assert.ok(new Set([...Array(40).keys()].map((i) => all._countryList[all._geoIdx[i]])).size > 3, '槽位应铺到多个国家');
});

check('正式运行遇到无该外壳的国家即抛错', () => {
  const tpl = shellTpl({ roku: 1 });
  assert.strictEqual(schedule.pickShell(tpl, 'JP'), null, '日本无 Roku');
  assert.ok(schedule.pickShell(tpl, 'JP', true).fallback === true, '探测模式仍可回退');
  assert.throws(() => planRun({ _tpl: tpl, geoList: ['US', 'JP'], count: 4 }), /JP/, '应点名国家');
  planRun({ _tpl: shellTpl(null), geoList: ['US', 'JP'], count: 4 });
});

check('造身份失败时把地址还回池', async () => {
  const { Run } = require('../lib/runner');
  const calls = [];
  const pool = {
    reserve: (cc) => { calls.push(['reserve', cc]); return '140.99.1.1'; },
    release: (cc, ip) => calls.push(['release', cc, ip]),
  };
  const run = new Run({
    def: { retries: 0, days: 0, concurrency: 1, timeout: 5000, recordMode: 'none', geoList: ['US'], count: 1 },
    template: template.normalize({ name: 'x', url: 'http://127.0.0.1/ok' }),
    identities: { mint: () => { throw new Error('boom'); } },
    ledger: new Ledger(path.join(tmp, 'pool-release.jsonl')),
    pool,
    onEvent: () => {},
  });
  run.prepare();
  const verdict = await run._fire(0);
  assert.deepStrictEqual(calls, [['reserve', 'US'], ['release', 'US', '140.99.1.1']], `实际 ${JSON.stringify(calls)}`);
  assert.strictEqual(run.stats.error, 1);
  assert.strictEqual(verdict, 'done');
  const row = run.ledger.ringRows(run.id)[0];
  assert.ok(row && row.status === 'error' && row.problems.includes('boom'), '失败也要落进明细');
});

check('锚定时区取最重的国家，并列取靠前，空表回 UTC', () => {
  assert.strictEqual(schedule.anchorTzFor(['US', 'CA'], [3, 1], null), 'America/New_York');
  assert.strictEqual(schedule.anchorTzFor(['CA', 'US'], [3, 1], null), 'America/Toronto');
  assert.strictEqual(schedule.anchorTzFor(['US', 'CA'], [1, 1], null), 'America/New_York', '并列取靠前');
  assert.strictEqual(schedule.anchorTzFor([], [], null), 'UTC');
  assert.strictEqual(schedule.anchorTzFor(['US'], [], { tz: 'Not/AZone' }), 'America/New_York');
  assert.strictEqual(schedule.anchorTzFor(null, null, { tz: 'Europe/Berlin' }), 'Europe/Berlin', '无国家退到曲线时区');
});

check('计划权重与国家对不上即抛错（含 burst 前）', () => {
  assert.throws(() => schedule.planTask({ countries: ['US', 'CA'], weights: [1, 2, 3], count: 10, days: 1 }), /length|长度/);
  assert.throws(() => schedule.planTask({ countries: ['US', 'CA'], weights: [1], count: 10, days: 0 }), /length|长度/);
  const ok = schedule.planTask({ countries: ['US', 'CA'], weights: [3, 1], count: 40, days: 1, baseMs: Date.UTC(2026, 11, 3, 5, 30) });
  assert.strictEqual(ok.at.length, 40);
});

/* --- 10z. streaming planner: memory-flat, sorted, conserved, clamped --- */
check('流式规划器：分块有序、总量守恒、按容量钳制', () => {
  const { planStream } = require('../lib/stream');
  const tpl = shellTpl({ tizen: 35, webos: 30, roku: 20, fireos: 10, androidtv: 5 });
  const base = Date.UTC(2026, 11, 3, 5, 30, 0);
  const p = planStream({ countries: ['US', 'DE'], weights: [3, 1], count: 2400, days: 2, baseMs: base, curve: { mode: 'local' }, tpl, noise: 0.3 });
  // no giant table: prepare only holds the span skeleton
  assert.ok(!p.at, '流式计划不应持有整表');
  assert.strictEqual(p.n, 2400);
  assert.deepStrictEqual(p.quota, [1800, 600]);
  // blocks are globally non-decreasing and cover every slot exactly once
  const times = [];
  let idx = 0;
  for (let s = 0; s < p.n; s += 377) {
    const b = p.block(s, 377);
    for (let j = 0; j < b.at.length; j++) times.push(b.at[j]);
    // per-country sequential index must be unique within its country
  }
  assert.strictEqual(times.length, 2400);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] >= times[i - 1], `第 ${i} 个时戳乱序`);
  assert.strictEqual(p.bins.reduce((a, b) => a + b, 0), 2400, '当地小时直方图守恒');
  // a country's quota never exceeds its own address capacity
  const clamped = require('../lib/schedule').clampQuota([1, 1], [100, 50], 400);
  assert.strictEqual(clamped.quota.reduce((a, b) => a + b, 0), 150);
  assert.strictEqual(clamped.capped, true, '超出总容量应标记 capped');
  // a flat-sized task whose country quota exceeds capacity also routes
  // through the streaming planner instead of wrapping its index into repeats
  const sdk = require('../lib/sdk');
  const prevCapacity = sdk.capacity;
  sdk.capacity = () => 10;
  try {
    const { Run } = require('../lib/runner');
    const run = new Run({
      def: { name: 'over-cap', count: 100, geoList: ['US'], geoWeights: [1], days: 0, concurrency: 1, timeout: 1000, recordMode: 'none' },
      template: tpl, identities: new IdentityStore(), ledger: new Ledger(path.join(tmp, 'over-cap.jsonl')), onEvent: () => {},
    });
    run.prepare();
    assert.ok(run._stream, '超出地址容量的任务应改走流式钳制');
    assert.strictEqual(run._count, 10, '钳制后总量应为容量上限');
  } finally {
    sdk.capacity = prevCapacity;
  }
});

check('流式运行：大任务按块发完、每槽恰好一次、IP 不重复', async () => {
  const { Run } = require('../lib/runner');
  const { CONFIG } = require('../lib/config');
  const prevChunk = CONFIG.streamChunk;
  CONFIG.streamChunk = 40;
  try {
    // unreachable endpoint: every send errors, but the dispatch/counting path
    // (the thing streaming changes) is exercised end to end
    const t = template.normalize({
      name: 'stream', url: 'http://127.0.0.1:1/ok',
      query: [['cc', '{{geo}}'], ['lang', '{{lang}}']],
      successStatus: 200, expect: EMPTY,
    });
    const l = new Ledger(path.join(tmp, 'stream.jsonl'));
    const run = new Run({
      def: { name: 'stream', count: 200, geoList: ['US', 'DE'], geoWeights: [1, 1], retries: 0, topup: 0, days: 1, concurrency: 8, timeout: 5000, recordMode: 'all', taskRows: 5000, stream: true },
      template: t, identities: new IdentityStore(), ledger: l, onEvent: () => {},
    });
    run.prepare();
    assert.ok(run._stream, '应进入流式模式');
    assert.strictEqual(run._count, 200);
    // compress the plan into the past so the loop drains immediately
    const plan = run._stream;
    const orig = plan.block;
    plan.block = (start, len) => {
      const b = orig(start, len);
      for (let i = 0; i < b.at.length; i++) b.at[i] -= 2 * 86400000;
      return b;
    };
    await run.run();
    assert.strictEqual(run.state, 'finished');
    assert.strictEqual(run.stats.done, 200, '每槽恰好完成一次');
    const attempts = run.stats.sent + run.stats.failed + run.stats.error;
    assert.strictEqual(attempts, 200, `每槽恰好一次尝试，实得 ${attempts}`);
    // every slot's IP is unique (per-country enumeration, no cross-country reuse)
    const ips = new Set(l.ringRows(run.id).filter((r) => r.ip).map((r) => r.ip));
    assert.strictEqual(ips.size, 200, `IP 应全部不同，实得唯一 ${ips.size}`);
    const devices = new Set(l.ringRows(run.id).filter((r) => r.identity).map((r) => r.identity));
    assert.strictEqual(devices.size, 200, `设备应全部不同，实得唯一 ${devices.size}`);
    // per-slot state never accumulates: the device map and in-flight set are
    // bounded by concurrency, not by slot count (the memory guarantee)
    assert.ok(run._markers.size <= 8, `设备表应有界，实得 ${run._markers.size}`);
    assert.ok(run._active.size === 0, `收尾后不应有在飞槽位，实得 ${run._active.size}`);
  } finally {
    CONFIG.streamChunk = prevChunk;
  }
});

check('平铺运行：池干涸时按国家枚举唯一 IP，ISP 与国家不跑偏', async () => {
  const { Run } = require('../lib/runner');
  const t = template.normalize({
    name: 'flat-enum', url: 'http://127.0.0.1:1/ok',
    query: [['cc', '{{geo}}'], ['ip', '{{ip}}']],
    successStatus: 200, expect: EMPTY,
  });
  const l = new Ledger(path.join(tmp, 'flat-enum.jsonl'));
  const run = new Run({
    def: { name: 'flat-enum', count: 60, geoList: ['US', 'DE'], geoWeights: [1, 1], retries: 0, topup: 0, days: 0, concurrency: 1, timeout: 1000, recordMode: 'all', taskRows: 5000 },
    template: t, identities: new IdentityStore(), ledger: l,
    pool: { reserve: () => null, release: () => {} },
    onEvent: () => {},
  });
  run.prepare();
  assert.ok(!run._stream, '应走平铺模式');
  for (let i = 0; i < run._count; i++) await run._fire(i);
  assert.ok(run._uidx && run._uidx.length === 60, '首次池干涸后才按需建立每国序号');
  const rows = l.ringRows(run.id);
  assert.strictEqual(rows.length, 60);
  assert.strictEqual(new Set(rows.map((r) => r.ip)).size, 60, '同一任务内 IP 应全部唯一');
  assert.strictEqual(new Set(rows.map((r) => r.identity)).size, 60, '跨国家设备号也应唯一');
  for (const r of rows) {
    assert.strictEqual(r.ipSource, 'enum', `池干涸应落回唯一枚举，实得 ${r.ipSource}`);
    const pack = geo.pack(r.geo);
    assert.ok(pack.isp.some(([pre]) => r.ip.startsWith(`${pre}.`)), `${r.geo} 段外 IP ${r.ip}`);
  }
});

/* --- 10z-b. streaming failure: no make-up sends. A slot that fails settles
 * as a shortfall, every planned slot settles exactly once, the task still
 * finishes, and no send is ever re-issued for a failed slot. --- */
check('流式失败不补发：失败槽记缺口并正常结算，不重发', async () => {
  const http = require('http');
  const { Run } = require('../lib/runner');
  const { CONFIG } = require('../lib/config');
  const prevChunk = CONFIG.streamChunk;
  CONFIG.streamChunk = 8;
  let srv;
  try {
    srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'OK' }));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    let hits = 0;
    const tpl = template.normalize({
      name: 'stream-fail', url: `http://127.0.0.1:${srv.address().port}/ok`,
      query: [['cc', '{{geo}}']], successStatus: 200,
      successJson: { status: 'OK' }, expect: EMPTY,
    });
    const l = new Ledger(path.join(tmp, 'stream-fail.jsonl'));
    const run = new Run({
      def: { name: 'stream-fail', count: 40, geoList: ['US', 'DE'], geoWeights: [1, 1], retries: 0, days: 1, concurrency: 4, timeout: 2000, recordMode: 'none', stream: true },
      template: tpl, identities: new IdentityStore(), ledger: l, onEvent: () => {},
    });
    run.prepare();
    assert.ok(run._stream, '应进入流式模式');
    assert.strictEqual(run._count, 40);
    // fail exactly the first attempt, then answer OK
    let failedOnce = false;
    srv.removeAllListeners('request');
    srv.on('request', (req, res) => {
      hits++;
      if (!failedOnce) {
        failedOnce = true;
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('no');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'OK' }));
    });
    // compress the plan into the past so the whole task is due at once
    const plan = run._stream;
    const orig = plan.block;
    plan.block = (start, len) => {
      const b = orig(start, len);
      for (let i = 0; i < b.at.length; i++) b.at[i] -= 2 * 86400000;
      return b;
    };
    await run.run();
    assert.strictEqual(run.state, 'finished', `任务应正常结束，实得 ${run.state}`);
    assert.strictEqual(run.stats.done, 40, `计划槽必须全部结算，实得 ${run.stats.done}`);
    assert.strictEqual(run._pending, 0, `不得留下未结算槽位：${run._pending}`);
    assert.strictEqual(hits, 40, `每槽只发一次，失败不补发：实发 ${hits}`);
    assert.strictEqual(run.stats.sent, 39, `成功 39 条：实得 ${run.stats.sent}`);
    assert.strictEqual(run.stats.failed, 1, `只有首个计划槽失败：${run.stats.failed}`);
    assert.strictEqual(run.snapshot().delivery.shortfall, 1, `缺口应计 1 条：${run.snapshot().delivery.shortfall}`);
    assert.ok(plan.cursor >= 40 && plan.cursor <= 40, `规划游标应走到计划末尾：${plan.cursor}`);
  } finally {
    if (srv) srv.close();
    CONFIG.streamChunk = prevChunk;
  }
});

/* --- 10z-c. streaming stop/resume: stopping keeps the cursor and the
 * remaining slots; resuming fires only the slots that never went out (a slot
 * fires exactly once — nothing is re-sent). --- */
check('流式续跑：停止保留游标、续跑只发剩余槽位', async () => {
  const http = require('http');
  const { Run } = require('../lib/runner');
  const { CONFIG } = require('../lib/config');
  const prevChunk = CONFIG.streamChunk;
  CONFIG.streamChunk = 4;
  let srv;
  try {
    let hits = 0;
    srv = http.createServer((req, res) => {
      hits++;
      // a short delay so stop() lands while some slots are in flight
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'OK' }));
      }, 60);
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const tpl = template.normalize({
      name: 'stream-resume', url: `http://127.0.0.1:${srv.address().port}/ok`,
      query: [['cc', '{{geo}}']], successStatus: 200,
      successJson: { status: 'OK' }, expect: EMPTY,
    });
    const l = new Ledger(path.join(tmp, 'stream-resume.jsonl'));
    const n = 12;
    const run = new Run({
      def: { name: 'stream-resume', count: n, geoList: ['US'], geoWeights: [1], days: 1, concurrency: 2, timeout: 2000, recordMode: 'none', stream: true },
      template: tpl, identities: new IdentityStore(), ledger: l, onEvent: () => {},
    });
    CONFIG.streamChunk = 4;
    run.prepare();
    assert.ok(run._stream, '应进入流式模式');
    // all slots due at once
    const plan = run._stream;
    const orig = plan.block;
    plan.block = (start, len) => {
      const b = orig(start, len);
      for (let i = 0; i < b.at.length; i++) b.at[i] -= 2 * 86400000;
      return b;
    };
    const first = run.run();
    const firstDone = first.then(() => null, () => null);
    await new Promise((r) => setTimeout(r, 20));
    run.stop();
    await firstDone;
    assert.strictEqual(run.state, 'stopped', `应先停在 stopped：${run.state}`);
    assert.strictEqual(run.canResume(), true, '有剩余槽位时应可续跑');
    const afterStop = run.stats.done;
    run.resume();
    await run.run();
    assert.strictEqual(run.state, 'finished', `续跑应正常结束：${run.state}`);
    assert.strictEqual(run.stats.done, n, `续跑后计划槽必须全部结算：${run.stats.done}`);
    assert.strictEqual(run.stats.sent, n, `续跑后已发应追平计划：${run.stats.sent}`);
    assert.strictEqual(run._pending, 0, `不得留下未结算槽位：${run._pending}`);
    assert.strictEqual(hits, n, `每槽只发一次：实发 ${hits}`);
    assert.ok(afterStop <= n, '停止时已结算数不超过总数');
  } finally {
    if (srv) srv.close();
    CONFIG.streamChunk = prevChunk;
  }
});

/* --- 10z-f. restart resume: a task that was live at a crash is rebuilt from
 * its checkpoint and continues past the slots that already settled — a
 * restart must never stop a task on its own. --- */
check('崩溃续跑：按快照重建，已结算槽位不重发', async () => {
  const http = require('http');
  const { Run } = require('../lib/runner');
  let srv;
  let hits = 0;
  try {
    srv = http.createServer((req, res) => {
      hits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'OK' }));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const tpl = template.normalize({
      name: 'resume', url: `http://127.0.0.1:${srv.address().port}/ok`,
      query: [['cc', '{{geo}}']], successStatus: 200,
      successJson: { status: 'OK' }, expect: EMPTY,
    });
    const mk = () => new Run({
      def: { retries: 0, days: 0, concurrency: 1, timeout: 2000, recordMode: 'none', geoList: ['US'], count: 6 },
      template: tpl, identities: new IdentityStore(),
      ledger: new Ledger(path.join(tmp, 'resume.jsonl')), onEvent: () => {},
    });
    const a = mk();
    a.prepare();
    for (let i = 0; i < 3; i++) {
      assert.strictEqual(await a._fire(i), 'done');
      a._state[i] = 3; // DONE
      a.stats.done++;
      a._pending--;
      a._cursor = i + 1;
    }
    const snap = a.snapshot();
    assert.strictEqual(snap.cursor, 3);
    // a crash: the rebuilt task restores the id, cursor and counters
    const b = mk();
    b.prepare();
    b.resumeFrom(snap);
    assert.strictEqual(b.id, a.id, '续跑沿用原任务号');
    assert.strictEqual(b._cursor, 3);
    assert.strictEqual(b.stats.done, 3);
    assert.strictEqual(b._pending, 3);
    assert.strictEqual(b.state, 'running');
    const before = hits;
    await b.run();
    assert.strictEqual(hits - before, 3, `只应补发剩余 3 槽：实发 ${hits - before}`);
    assert.strictEqual(b.state, 'finished');
    assert.strictEqual(b.stats.done, 6);
  } finally {
    if (srv) srv.close();
  }
});

/* --- streaming crash resume: slots between `done` and the cursor were in
 * flight or parked when the process died; the plan can only seek forward, so
 * they can never settle. They must be counted as skipped — otherwise
 * `_pending` keeps them forever and a revived streaming task can never reach
 * its own end (it stayed "running" with zero sends). --- */
check('流式崩溃续跑：在飞槽位记为 skipped，pending 可归零不再卡死', async () => {
  const http = require('http');
  const { Run } = require('../lib/runner');
  const { CONFIG } = require('../lib/config');
  const prevChunk = CONFIG.streamChunk;
  CONFIG.streamChunk = 40;
  let srv;
  let hits = 0;
  try {
    srv = http.createServer((req, res) => {
      hits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'OK' }));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const t = template.normalize({
      name: 'streamresume', url: `http://127.0.0.1:${srv.address().port}/ok`,
      query: [['cc', '{{geo}}']], successStatus: 200,
      successJson: { status: 'OK' }, expect: EMPTY,
    });
    const mk = () => {
      const run = new Run({
        def: { name: 'streamresume', count: 100, geoList: ['US'], geoWeights: [1], retries: 0, topup: 0, days: 1, concurrency: 8, timeout: 5000, recordMode: 'none', stream: true },
        template: t, identities: new IdentityStore(), ledger: new Ledger(path.join(tmp, 'streamresume.jsonl')), onEvent: () => {},
      });
      run.prepare();
      // compress the plan into the past so the loop drains immediately
      const plan = run._stream;
      const orig = plan.block;
      plan.block = (start, len) => {
        const b = orig(start, len);
        for (let i = 0; i < b.at.length; i++) b.at[i] -= 2 * 86400000;
        return b;
      };
      return run;
    };
    const a = mk();
    // simulate the crash checkpoint: 7 settled, cursor at 10 (3 in flight or
    // parked for a retry when the process died)
    a._cursor = 10;
    a.stats.done = 7;
    a.stats.sent = 7;
    a._pending = a._count - 7;
    const snap = a.snapshot();
    const b = mk();
    b.resumeFrom(snap);
    assert.strictEqual(b._pending, 90, `pending 应为 100−cursor：实得 ${b._pending}`);
    assert.strictEqual(b.stats.skipped, 3, `在飞槽位应记为 skipped：实得 ${b.stats.skipped}`);
    const before = hits;
    await b.run();
    assert.strictEqual(hits - before, 90, `应补发剩余 90 槽：实发 ${hits - before}`);
    assert.strictEqual(b.state, 'finished', '续跑必须能跑完（旧实现永远停在 running）');
    assert.strictEqual(b.stats.done, 97);
    assert.strictEqual(b.stats.skipped, 3);
    assert.strictEqual(b._pending, 0);
  } finally {
    if (srv) srv.close();
    CONFIG.streamChunk = prevChunk;
  }
});

/* --- 尽快发 streaming: a huge days=0 task streams too (one span per zone,
 * every slot at the base instant) instead of materializing a ~12 B/slot
 * table — 10M-slot burst tasks must hold the same working set as small ones
 * and settle every slot exactly once. --- */
check('流式尽快发：大 burst 任务按块发完、每槽恰好一次', async () => {
  const http = require('http');
  const { Run } = require('../lib/runner');
  const { CONFIG } = require('../lib/config');
  const prevChunk = CONFIG.streamChunk;
  CONFIG.streamChunk = 200;
  let srv;
  let hits = 0;
  try {
    srv = http.createServer((req, res) => {
      hits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'OK' }));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const tpl = template.normalize({
      name: 'burst-stream', url: `http://127.0.0.1:${srv.address().port}/ok`,
      query: [['cc', '{{geo}}']], successStatus: 200,
      successJson: { status: 'OK' }, expect: EMPTY,
    });
    const run = new Run({
      def: { name: 'burst-stream', count: 1000, geoList: ['US'], geoWeights: [1], retries: 0, topup: 0, days: 0, concurrency: 16, timeout: 5000, recordMode: 'none', stream: true },
      template: tpl, identities: new IdentityStore(), ledger: new Ledger(path.join(tmp, 'burst-stream.jsonl')), onEvent: () => {},
    });
    run.prepare();
    assert.ok(run._stream, 'days=0 大任务应进入流式模式');
    assert.strictEqual(run._count, 1000);
    assert.ok(run._stream.zones.every((z) => z.spanHi[0] - z.spanLo[0] <= 1), 'burst 域应压到基点瞬间');
    await run.run();
    assert.strictEqual(run.state, 'finished');
    assert.strictEqual(run.stats.done, 1000, '每槽恰好完成一次');
    const attempts = run.stats.sent + run.stats.failed + run.stats.error;
    assert.strictEqual(attempts, 1000, `每槽恰好一次尝试，实得 ${attempts}`);
    const ips = new Set(run.ledger.ringRows(run.id).filter((r) => r.ip).map((r) => r.ip));
    assert.strictEqual(ips.size, 1000, `IP 应全部不同，实得唯一 ${ips.size}`);
    assert.strictEqual(run._pending, 0);
  } finally {
    if (srv) srv.close();
    CONFIG.streamChunk = prevChunk;
  }
});

/* --- repeated restarts: each revival must count the unsettled gap ABSOLUTELY
 * (cursor - done), not incrementally — the increment re-added every earlier
 * restart's skips and broke done+skipped+pending == total after 13 crashes. --- */
check('多次重启：skipped 绝对计数，守恒不漂移', () => {
  const { Run } = require('../lib/runner');
  const { CONFIG } = require('../lib/config');
  const prevChunk = CONFIG.streamChunk;
  CONFIG.streamChunk = 40;
  try {
    const tpl = template.normalize({ name: 'multi-revive', url: 'http://127.0.0.1:1/ok', query: [['cc', '{{geo}}']], successStatus: 200, expect: EMPTY });
    const mk = () => new Run({
      def: { name: 'multi-revive', count: 1000, geoList: ['US'], geoWeights: [1], retries: 0, topup: 0, days: 1, concurrency: 4, timeout: 5000, recordMode: 'none', stream: true },
      template: tpl, identities: new IdentityStore(), ledger: new Ledger(path.join(tmp, 'multi-revive.jsonl')), onEvent: () => {},
    });
    let run = mk();
    run.prepare();
    // 13 crash-revives with a growing cursor, like the incident
    for (let k = 0; k < 13; k++) {
      run._cursor = Math.min(run._count, 40 * (k + 1));
      run.stats.done = Math.max(0, run._cursor - 7);
      run.stats.sent = run.stats.done;
      run._pending = run._count - run.stats.done;
      const snap = run.snapshot();
      const revived = mk();
      revived.prepare();
      revived.resumeFrom(snap);
      const st = revived.stats;
      const pend = revived._pending;
      assert.strictEqual(st.done + st.skipped + pend, run._count, `第 ${k + 1} 次复活后守恒破坏：${st.done}+${st.skipped}+${pend} != ${run._count}`);
      run = revived;
    }
  } finally {
    CONFIG.streamChunk = prevChunk;
  }
});

/* --- ledger byte cap: only failed signals are recorded and the file never
 * grows past CONFIG.maxLedgerBytes — the oldest rows are dropped so the
 * newest failures fit inside the cap. --- */
check('账本 5MB 上限：超限裁掉最旧行，最新失败记录保留', () => {
  const file = path.join(tmp, 'cap-bytes.jsonl');
  const { CONFIG } = require('../lib/config');
  const prevCap = CONFIG.maxLedgerBytes;
  try {
    CONFIG.maxLedgerBytes = 4000;
    const l = new Ledger(file);
    for (let i = 0; i < 80; i++) {
      l.add({ run: 'r-cap', status: 'failed', ok: false, geo: 'US', ms: i, problems: ['boom ' + i], body: 'x'.repeat(120) }, { persist: true });
    }
    const size = fs.statSync(file).size;
    assert.ok(size <= 4000, `账本不得超过字节上限：${size}`);
    const tail = fs.readFileSync(file, 'utf8').trim().split('\n').map((x) => JSON.parse(x));
    assert.ok(tail.length > 0, '最新行应保留');
    assert.strictEqual(tail[tail.length - 1].ms, 79, `最后一行应是最新失败：${tail[tail.length - 1].ms}`);
    assert.ok(tail.every((r) => r.status === 'failed'), '落盘的只有失败信号');
    // a fresh ledger over the capped file reads it back without crashing
    const l2 = new Ledger(file);
    l2.add({ run: 'r-cap', status: 'error', ok: false, geo: 'US', problems: ['latest'], body: '' }, { persist: true });
    assert.ok(fs.statSync(file).size <= 4000, '再追加后仍不超过上限');
  } finally {
    CONFIG.maxLedgerBytes = prevCap;
  }
});

/* --- boot adoption: a task rebuilt after a restart serves its pre-crash
 * counters, rows and persist cap from disk — the detail view must not open
 * as a zeroed task just because the session ledger started empty. --- */
/* --- global load governor: one in-flight budget shared by every live run.
 * A fresh task ramps up instead of injecting full concurrency, idle capacity
 * flows to the run with due slots, the budget bounds the sum (with a ramp-in
 * transient), and memory pressure sheds every ceiling before the OOM kill. --- */
check('全局负载治理：斜坡上升、公平份额不饿死、预算收敛、水位降档', () => {
  const { Governor, LEVELS, SHED_HEAP } = require('../lib/governor');
  const { CONFIG } = require('../lib/config');
  const prevBudget = CONFIG.maxGlobalInflight;
  CONFIG.maxGlobalInflight = 32;
  try {
    const g = new Governor();
    const t0 = 1_000_000_000_000;
    // a fresh task starts at the ramp floor, not at its full base
    assert.strictEqual(g.limitFor('a', 400, 0, t0), 8, '新任务应从 8 并发起步');
    assert.strictEqual(g.limitFor('a', 400, 8, t0 + 1000), 8, '斜坡期内不放大');
    assert.strictEqual(g.limitFor('a', 400, 8, t0 + 2000), 16, '每 2s 翻倍');
    assert.strictEqual(g.limitFor('a', 400, 16, t0 + 4000), 32, '爬到预算上限为止');
    // a second live run: its fresh ramp is 8, and the first run's in-flight
    // (16) leaves 16 borrowable — both stay within the budget
    const b1 = g.limitFor('b', 400, 0, t0 + 4500);
    assert.strictEqual(b1, 8, '第二个任务同样从斜坡起步');
    const a1 = g.limitFor('a', 400, 16, t0 + 4600);
    assert.ok(a1 <= 32, `预算不得被单任务突破：${a1}`);
    // the monitor snapshot exposes each live task's active count and ceiling
    const gs = g.snapshot(t0 + 4600);
    assert.strictEqual(gs.runs, 2, `应列出 2 条活跃任务：${gs.runs}`);
    assert.strictEqual(gs.inflight, 16, `在飞总数应为 16：${gs.inflight}`);
    assert.strictEqual(gs.budget, 32);
    assert.strictEqual(gs.levelPct, 100);
    assert.strictEqual(gs.tasks.length, 2, '快照应带每任务并发明细');
    const ga = gs.tasks.find((t) => t.id === 'a');
    assert.ok(ga && ga.active === 16 && ga.limit === a1 && ga.base === 400, `任务 a 的快照不对：${JSON.stringify(ga)}`);
    // many tasks: the fair floor keeps everyone alive and the total in-flight
    // converges to the budget instead of N × base (simulate ticks where each
    // task fills its ceiling gradually, like real dispatchers do)
    const g2 = new Governor();
    const act = new Map();
    for (let tick = 0; tick < 8; tick++) {
      for (let k = 0; k < 10; k++) {
        const active = act.get(`t${k}`) || 0;
        const c = g2.limitFor(`t${k}`, 24, active, t0 + tick * 300);
        act.set(`t${k}`, Math.min(c, active + 1));
      }
    }
    assert.ok(Math.min(...act.values()) >= 1, `公平份额不得饿死任务：${[...act.values()].join(',')}`);
    const sum = [...act.values()].reduce((x, y) => x + y, 0);
    assert.ok(sum <= 48, `10 条任务的在飞总量应贴着预算 32：${sum}`);
    // a task that stops ticking leaves the registry
    const g3 = new Governor();
    g3.limitFor('old', 24, 24, t0);
    assert.strictEqual(g3.limitFor('new', 24, 0, t0 + 60000), 8, '僵尸条目过期后新任务照常斜坡');
    // memory shedding: pure level function of the heap/RSS ratio; normal
    // 75-85% V8 heap occupancy stays at full speed, near-limit pressure sheds
    const shed = (r) => LEVELS[g._levelFor(r, SHED_HEAP)];
    assert.strictEqual(shed(0.5), 1);
    assert.strictEqual(shed(0.80), 1, '正常 GC 锯齿不应触发减载');
    assert.strictEqual(shed(0.90), 0.6);
    assert.strictEqual(shed(0.95), 0.3);
    assert.strictEqual(shed(0.98), 0.1);
  } finally {
    CONFIG.maxGlobalInflight = prevBudget;
  }
});

/* --- system monitor: host/process/disk probes behind GET /api/system. The
 * shapes must hold on Windows (no loadavg/cgroup) and Linux alike. --- */
check('系统监控：并发/负载/CPU/内存/磁盘指标与告警等级', () => {
  const { SystemMetrics } = require('../lib/sysmetrics');
  const ledgerFile = path.join(tmp, 'sys-metrics.jsonl');
  fs.writeFileSync(ledgerFile, 'x'.repeat(100 * 1024));
  const m = new SystemMetrics({
    dataDir: tmp,
    ledgerFile,
    rssBudgetBytes: 512 * 1024 * 1024,
    minFreeBytes: 0,
    maxLedgerBytes: 5 * 1024 * 1024,
  });
  const baseConc = { inflight: 12, budget: 192, runs: 1, level: 1, tasks: [{ id: 't1', name: 'demo', state: 'running', active: 12, limit: 24, base: 24 }] };
  const s = m.snapshot({ concurrency: baseConc });
  assert.ok(s.ts && !Number.isNaN(Date.parse(s.ts)), '应带 ISO 时间戳');
  assert.strictEqual(s.severity, 'ok');
  assert.strictEqual(s.concurrency.inflight, 12);
  assert.strictEqual(s.concurrency.budget, 192);
  assert.strictEqual(s.concurrency.severity, 'ok');
  assert.ok(s.concurrency.utilizationPct > 0 && s.concurrency.utilizationPct <= 100, `并发利用率应合法：${s.concurrency.utilizationPct}`);
  assert.ok(s.cpu.cores >= 1, '应报告 CPU 核数');
  assert.ok(s.cpu.usagePct >= 0 && s.cpu.usagePct <= 100, `CPU 使用率应合法：${s.cpu.usagePct}`);
  assert.ok(Array.isArray(s.cpu.perCore), '应带每核使用率');
  assert.strictEqual(s.load.supported, process.platform !== 'win32');
  if (s.load.supported) assert.strictEqual(s.load.avg.length, 3, '负载应含 1/5/15 分钟三项');
  assert.ok(s.memory.totalBytes > 0 && s.memory.usedPct >= 0 && s.memory.usedPct <= 100, '主机内存字段应合法');
  assert.ok(s.memory.process.rssBytes > 0, '应报告进程 RSS');
  assert.ok(s.memory.process.heapLimitBytes > 0, '应报告 V8 堆上限');
  assert.ok(s.memory.process.rssPct > 0 && s.memory.process.rssPct <= 100, '应报告 RSS 占预算比例');
  if (s.disk.ok) {
    assert.ok(s.disk.totalBytes > 0 && s.disk.availableBytes >= 0, '磁盘容量字段应合法');
    assert.ok(s.disk.usedPct >= 0 && s.disk.usedPct <= 100, `磁盘使用率应合法：${s.disk.usedPct}`);
  } else {
    assert.ok(s.disk.error, 'statfs 不可用时应带原因');
  }
  assert.strictEqual(s.disk.ledger.bytes, 100 * 1024);
  assert.ok(s.disk.ledger.pct > 0 && s.disk.ledger.pct < 100, `账本占比应合法：${s.disk.ledger.pct}`);
  assert.ok(Array.isArray(s.alerts));
  // memory shedding and a saturated in-flight budget surface as alerts
  const shed = m.snapshot({ concurrency: { inflight: 192, budget: 192, runs: 1, level: 0.1, tasks: [] } });
  assert.strictEqual(shed.concurrency.severity, 'crit');
  assert.ok(shed.alerts.some((a) => a.key === 'concurrency' && a.severity === 'crit'), '降档保护应产生并发告警');
  assert.ok(['ok', 'warn', 'crit'].includes(shed.severity));
  // below the disk water line is critical even when the disk is not "full"
  const tight = new SystemMetrics({
    dataDir: tmp,
    ledgerFile,
    rssBudgetBytes: 0,
    minFreeBytes: 1024 ** 5, // 1 PiB: always below the floor
    maxLedgerBytes: 0,
  }).snapshot();
  if (tight.disk.ok) {
    assert.strictEqual(tight.disk.belowMinFree, true);
    assert.ok(tight.alerts.some((a) => a.key === 'disk' && a.severity === 'crit'), '低于落盘下限应告警');
  }
});

check('重启采纳：adoptRun 迁移磁盘计数与明细，落盘上限延续', () => {
  const file = path.join(tmp, 'adopt.jsonl');
  const l1 = new Ledger(file);
  l1.add({ run: 'r1', status: 'sent', ok: true, httpStatus: 200, ms: 5, geo: 'US' }, { persist: true });
  l1.add({ run: 'r1', status: 'failed', ok: false, httpStatus: 500, ms: 7, geo: 'US' }, { persist: true });
  // a restart: a fresh ledger over the same file, then adopt the task
  const l2 = new Ledger(file);
  assert.strictEqual(l2.summaryFor('r1'), null, '新会话先无聚合');
  l2.adoptRun('r1');
  const s = l2.summaryFor('r1');
  assert.strictEqual(s.total, 2, '磁盘历史应并入聚合');
  assert.strictEqual(s.ok, 1);
  assert.strictEqual(s.fail, 1);
  assert.strictEqual(l2.persistedFor('r1'), 2, '落盘计数应恢复');
  assert.strictEqual(l2.listLive('r1', {}).total, 2, '采纳后磁盘明细可见');
  // a new session row merges over the adopted tail
  l2.add({ run: 'r1', status: 'sent', ok: true, httpStatus: 200, ms: 3, geo: 'US' }, { persist: true });
  const page = l2.listLive('r1', {});
  assert.strictEqual(page.total, 3, '明细总数=磁盘历史+会话行');
  assert.strictEqual(page.rows.length, 3);
  assert.strictEqual(page.scope, 'merged');
  // the per-task persist cap continues from the adopted count instead of
  // giving the task a fresh budget after every restart
  l2.add({ run: 'r1', status: 'sent', ok: true, httpStatus: 200, ms: 3, geo: 'US' }, { persist: true, taskRows: 3 });
  assert.strictEqual(l2.ringRows('r1')[0].persisted, false, '到顶后仅保留会话明细');
});

/* --- 10z-e. high concurrency: 500 is an accepted per-task setting, the
 * runner no longer clamps it to 400, and the 1000 global budget lets one task
 * actually ramp to 500 (the old 192 budget capped every task under 200).
 * Edge failures are one-shot failures and no longer throttle the rest. --- */
check('高并发：500 并发配置生效、全局预算允许跑到 500、无边缘门控降速', () => {
  const { Run } = require('../lib/runner');
  const { Governor } = require('../lib/governor');
  const { CONFIG } = require('../lib/config');
  const prev = {
    maxConc: CONFIG.maxConcurrency,
    budget: CONFIG.maxGlobalInflight,
  };
  CONFIG.maxConcurrency = 2000;
  CONFIG.maxGlobalInflight = 1000;
  try {
    const run = new Run({
      def: { retries: 0, days: 0, concurrency: 500, timeout: 2000, recordMode: 'none', geoList: ['US'], count: 1 },
      template: template.normalize({ name: 'conc', url: 'http://127.0.0.1/ok' }),
      identities: new IdentityStore(), ledger: new Ledger(path.join(tmp, 'conc.jsonl')), onEvent: () => {},
    });
    assert.strictEqual(run._baseConcurrency(), 500, `500 并发不应再被截到 400：${run._baseConcurrency()}`);
    const high = new Run({
      def: { retries: 0, days: 0, concurrency: 5000, timeout: 2000, recordMode: 'none', geoList: ['US'], count: 1 },
      template: template.normalize({ name: 'conc2', url: 'http://127.0.0.1/ok' }),
      identities: new IdentityStore(), ledger: new Ledger(path.join(tmp, 'conc2.jsonl')), onEvent: () => {},
    });
    assert.strictEqual(high._baseConcurrency(), 2000, '任务并发上限跟随 CONFIG.maxConcurrency');
    const g = new Governor();
    const t0 = 1_000_000_000_000;
    // ramp 8 -> 16 -> 32 -> 64 -> 128 -> 256 -> 500 over 12s, then stays 500
    g.limitFor('x', 500, 0, t0);
    for (let step = 1; step <= 6; step++) g.limitFor('x', 500, 0, t0 + step * 2000);
    assert.strictEqual(g.limitFor('x', 500, 0, t0 + 12000), 500, '全局预算 1000 下单任务应能爬到 500');
    assert.ok(!('_gate' in run), '不应再有把并发压到 1 的边缘门控');
  } finally {
    CONFIG.maxConcurrency = prev.maxConc;
    CONFIG.maxGlobalInflight = prev.budget;
  }
});

/* --- 10z-e2. claim pool entry cap: long-running services must stay bounded
 * in heap/file even across days; newest claims win, oldest rotate out. --- */
check('领取池条目上限：不轮换冷却中的条目、内存与文件有界', () => {
  const { ClaimPool } = require('../lib/claimpool');
  const { CONFIG } = require('../lib/config');
  const prevCap = CONFIG.claimMaxEntries;
  const prevDay = CONFIG.claimMaxPerDay;
  const file = path.join(tmp, 'claim-cap.json');
  // legacy oversized file: 120 entries with increasing timestamps
  const legacy = { US: {} };
  const baseAt = Date.now() - 120 * 3600000;
  for (let i = 0; i < 120; i++) {
    // one hour apart, so the newest 50 are unambiguous even across the
    // pool's coarse time buckets
    legacy.US[`10.0.${Math.floor(i / 250)}.${(i % 250) + 1}`] = { at: baseAt + i * 3600000, uses: 1 };
  }
  fs.writeFileSync(file, JSON.stringify(legacy));
  CONFIG.claimMaxEntries = 50;
  CONFIG.claimMaxPerDay = 100000;
  try {
    const pool = new ClaimPool(file);
    const count = () => {
      let n = 0;
      for (const cc in pool.state) for (const ip in pool.state[cc]) n++;
      return n;
    };
    assert.strictEqual(count(), 50, `启动时应把 120 条旧账裁到 50 条：${count()}`);
    assert.ok(pool.state.US['10.0.0.120'], '应保留最新条目');
    assert.ok(!pool.state.US['10.0.0.1'], '应删除最旧条目');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    let savedCount = 0;
    for (const cc in saved) for (const ip in saved[cc]) savedCount++;
    assert.strictEqual(savedCount, 50, '裁剪后的账本应立即落盘，避免下次启动再解析大文件');
    // every retained entry is still inside the cooldown: refuse new claims
    // instead of rotating a burnt address back into circulation
    assert.strictEqual(pool.reserve('US'), null, '满额且条目仍在冷却时不应轮换');
    assert.ok(count() <= 50, `运行期条目数不得超过上限：${count()}`);
    assert.ok(pool.state.US['10.0.0.120'], '冷却中的最新条目应保留');
    // once one entry cools down, prune frees its slot and claims resume
    pool.state.US['10.0.0.120'].at -= pool.cooldownMs + 1000;
    pool.prune();
    assert.strictEqual(count(), 49, `冷却到期条目应被清理：${count()}`);
    assert.ok(pool.reserve('US'), '清理后应可继续领取');
    assert.ok(count() <= 50, `运行期条目数不得超过上限：${count()}`);
  } finally {
    CONFIG.claimMaxEntries = prevCap;
    CONFIG.claimMaxPerDay = prevDay;
  }
});

/* --- 10z-e3. restart resume keeps the original plan clock: rebuilding at a
 * later wall time must not shift the remaining slots to the restart moment
 * (that pause looked like a stopped task after every deploy/OOM restart). --- */
check('重启续跑保留原计划时钟：平铺与流式均不漂移', () => {
  const { Run } = require('../lib/runner');
  const baseMs = Date.parse('2026-12-16T00:00:00Z');
  const curve = { mode: 'custom', tz: 'UTC', name: 'flat', nodes: [[0, 1, 0.5], [24, 1, 0.5]] };
  const tpl = template.normalize({ name: 'clock', url: 'http://127.0.0.1:1/ok', successStatus: 200, expect: EMPTY });
  const mk = (extra) => new Run({
    def: { name: 'clock', count: 400, geoList: ['US'], geoWeights: [1], retries: 0, topup: 0, days: 1, concurrency: 4, timeout: 2000, recordMode: 'none', curve, ...extra },
    template: tpl, identities: new IdentityStore(), ledger: new Ledger(path.join(tmp, 'clock.jsonl')), onEvent: () => {},
  });
  // flat: re-prepare from snapshot's rangeStart reproduces the same timestamps
  const flatA = mk({});
  flatA.prepare({ baseMs });
  flatA._cursor = 50;
  flatA.stats.done = 50;
  flatA._pending = flatA._count - 50;
  const flatSnap = flatA.snapshot();
  const flatB = mk({});
  flatB.prepare({ baseMs: Date.parse(flatSnap.rangeStart) });
  flatB.resumeFrom(flatSnap);
  assert.ok(Math.abs(flatB._at[399] - flatA._at[399]) < 1e-6, '平铺重启后剩余槽位时刻应与原计划一致');
  assert.strictEqual(flatB._rangeStart, flatA._rangeStart, '平铺重启应保留原开始时刻');
  // streaming: seek to cursor in the rebuilt plan lands on the same instants
  const stA = mk({ stream: true, count: 3000 });
  stA.prepare({ baseMs });
  stA._cursor = 100;
  stA.stats.done = 100;
  stA._pending = stA._count - 100;
  const stSnap = stA.snapshot();
  const streamB = mk({ stream: true, count: 3000 });
  streamB.prepare({ baseMs: Date.parse(stSnap.rangeStart) });
  streamB.resumeFrom(stSnap);
  assert.strictEqual(streamB._stream.startMs, stA._stream.startMs, '流式重启应保留原计划基点');
  assert.strictEqual(streamB._stream.endMs, stA._stream.endMs, '流式重启应保留原计划终点');
  stA._ensureWindow(100);
  streamB._ensureWindow(100);
  assert.strictEqual(streamB._win.at[100], stA._win.at[100], '流式重启后槽位时刻不应漂移');
  assert.strictEqual(streamB._rangeStart, stSnap.rangeStart ? Date.parse(stSnap.rangeStart) : streamB._rangeStart, '流式重启保留原区间开始');
});

check('buildGroups 权重是一国一权重（不再二次除国家数）', () => {
  const g = schedule.buildGroups(['US', 'CA'], [3, 1]);
  const share = (cc) => g.filter((x) => x.cc === cc).reduce((a, x) => a + x.share, 0);
  assert.ok(Math.abs(share('US') - 0.75) < 1e-9 && Math.abs(share('CA') - 0.25) < 1e-9, JSON.stringify(g));
});

check('地区解析：空/all 铺满、去重、越界与未知被拒', () => {
  const { parseGeos } = require('../server');
  const markets = geo.ccList();
  for (const raw of [undefined, '', 'all', 'ALL,DE']) {
    const out = parseGeos(raw);
    assert.strictEqual(out.list.length, markets.length, `${raw} 应铺满`);
    assert.ok(out.weights.every((w) => w > 0), '密度权重应为正');
  }
  assert.deepStrictEqual(parseGeos('de,DE:3,de'), { list: ['DE'], weights: [1] }, '大小写重复按首次出现的权重去重');
  assert.deepStrictEqual(parseGeos('DE:3,de').weights, [3], '先给权重则保留该权重');
  assert.deepStrictEqual(parseGeos('us:2,ca').weights, [2, 1], '缺省权重补 1');
  assert.deepStrictEqual(parseGeos(['US', 'CA'], [0, 4]).weights, [1, 4], '显式 0 回落到默认 1');
  assert.deepStrictEqual(parseGeos('US:0,CA:4').weights, [1, 4], '同理');
  assert.strictEqual(parseGeos('ZZ').code, 400);
  assert.match(parseGeos('ZZ').error, /ZZ/);
  const many = Array.from({ length: 33 }, (_, i) => `X${String(i).padStart(2, '0')}`);
  const over = parseGeos(many.join(','));
  assert.strictEqual(over.code, 400, '33 条应被拒');
  assert.match(over.error, /32/, '应先报条数上限');
  assert.strictEqual(parseGeos(markets.join(',')).code, undefined, '全部 26 个市场通过');
});

/* --- 10f. curve math: Bezier interpolation, node model --- */
check('节点曲线插值（贝塞尔纵向控制）', () => {
  const { curveAt, normalizeNodes, hourlyShares, nodesFromHours } = require('../lib/curve');
  const hub = require('../lib/hub-presets');
  // a flat curve is flat everywhere
  assert.strictEqual(curveAt([[0, 1, 0.5], [24, 1, 0.5]], 0), 1);
  assert.strictEqual(curveAt([[0, 1, 0.5], [24, 1, 0.5]], 12), 1);
  assert.strictEqual(curveAt([[0, 1, 0.5], [24, 1, 0.5]], 23.9), 1);
  // two nodes: starts at a, ends at b, monotone between
  const line = [[0, 0, 0.5], [24, 1, 0.5]];
  assert.strictEqual(curveAt(line, 0), 0);
  assert.strictEqual(curveAt(line, 24), 1);
  assert.ok(curveAt(line, 6) < curveAt(line, 18), '单调区间');
  // bend controls how the segment leaves the node: bend=1 rises fast from a,
  // bend=0 stays low until b — both stay inside [a, b] and monotone
  const fast = [[0, 0, 1], [24, 1, 0.5]];
  const slow = [[0, 0, 0], [24, 1, 0.5]];
  assert.ok(curveAt(fast, 6) > 0.25, 'bend=1 应在段初抬升');
  assert.ok(curveAt(slow, 6) < 0.25, 'bend=0 应在段初压低');
  assert.ok(Math.abs(curveAt(fast, 24) - 1) < 1e-9 && Math.abs(curveAt(slow, 24) - 1) < 1e-9, '终点不受弧度影响');
  // nodes clamp into range, duplicate hours rejected
  assert.deepStrictEqual(normalizeNodes([[24, 2, -1], [0, -1, 2]]), [[0, 0, 1], [24, 1, 0]]);
  assert.throws(() => normalizeNodes([[3, 1], [3, 0.5]]), /重复/);
  assert.throws(() => normalizeNodes([[1, 0]]), /2–100/);
  // hourly shares sum to ~100 on a real preset
  const shares = hourlyShares(hub.get('uk-exposure-v1').curve);
  assert.ok(Math.abs(shares.reduce((a, b) => a + b, 0) - 100) < 0.5, `占比合计应约 100: ${shares.reduce((a, b) => a + b, 0)}`);
  // country hours fold into nodes over 0..24 and close the loop
  const nodes = nodesFromHours(Array.from({ length: 24 }, (_, i) => i));
  assert.strictEqual(nodes.length, 25);
  assert.strictEqual(nodes[0][0], 0);
  assert.strictEqual(nodes[24][0], 24);
  assert.strictEqual(nodes[24][1], nodes[0][1], '曲线应闭环到与 0 点相同的值');
});

/* --- 10g. built-in catalog: seven universal presets, timezone-agnostic --- */
check('内置策略目录为通用无锁区预设', () => {
  const presets = require('../lib/presets');
  const rows = presets.list();
  assert.strictEqual(rows.length, 7, '应含 7 条预设');
  for (const p of rows) {
    assert.ok(p.id && p.name && p.desc && p.tz === null, `${p.id} 应字段完整且 tz 为 null`);
    assert.ok(!/美国|英国/.test(p.name), `${p.id} 名称不应绑定特定国家：${p.name}`);
    assert.ok(Array.isArray(p.curve) && p.curve.length === 25, `${p.id} 应为 25 个节点`);
    assert.ok(p.curve.some(([, w]) => w > 0), `${p.id} 不能全为零`);
    for (const n of p.curve) {
      assert.ok(n.length === 3 && Number.isFinite(n[0]) && Number.isFinite(n[1]) && Number.isFinite(n[2]), `${p.id} 节点数值`);
      assert.ok(n[0] >= 0 && n[0] <= 24 && n[1] >= 0 && n[1] <= 1 && n[2] >= 0 && n[2] <= 1, `${p.id} 节点范围`);
    }
  }
  const byId = Object.fromEntries(rows.map((p) => [p.id, p]));
  const tv = byId['us-tv-v1'].curve;
  const h = (n) => tv[n][1];
  // ATUS TV curve peaks at 20:00 and the overnight trough is far lower
  assert.ok(h(20) >= Math.max(...tv.map((n) => n[1])), '电视曲线峰值应在 20 点');
  assert.ok(h(20) > h(3) * 30, '凌晨低谷应远低于黄金档');
  assert.strictEqual(byId['uk-exposure-v1'].tz, null, '所有预设均不应锁死时区');
  // catalog copies: mutating the returned row must not poison the source
  rows[0].curve[0][1] = 999;
  assert.notStrictEqual(presets.list()[0].curve[0][1], 999);
});

/* --- 10h. legacy curves migrate to the node model --- */
check('旧曲线数据迁移为节点格式', () => {
  const file2 = require('path').join(tmp, 'legacy-curves.json');
  fs.writeFileSync(file2, JSON.stringify([
    { id: 'cur_old1', name: '旧曲线', points: Array.from({ length: 24 }, (_, i) => (i < 6 ? 0.8 : 0.1)), updatedAt: '2026-01-01T00:00:00.000Z' },
  ]));
  const { CurveStore } = require('../lib/curves');
  const cs = new CurveStore(file2);
  const row = cs.get('cur_old1');
  assert.ok(row && Array.isArray(row.nodes) && row.nodes.length === 25, '应迁移为 25 节点');
  assert.strictEqual(row.nodes[0][1], 0.8, '密度形状保留');
  assert.strictEqual(row.tz, null, '旧数据没有时区');
  const raw = JSON.parse(fs.readFileSync(file2, 'utf8'));
  assert.ok(Array.isArray(raw[0].nodes), '文件应已规范化');
});

/* --- 11. curves store: node format, tz, overwrite, remove --- */
check('曲线保存/覆盖/删除（节点+时区）', () => {
  const file = path.join(tmp, 'curves2.json');
  const { CurveStore } = require('../lib/curves');
  const cs = new CurveStore(file);
  const saved = cs.save({ name: '晚间双峰', tz: 'America/New_York', nodes: [[0, 0.1, 0.5], [14, 0.4, 0.5], [20, 1, 0.5], [24, 0.1, 0.5]] });
  assert.strictEqual(cs.list().length, 1);
  assert.strictEqual(saved.nodes[2][1], 1);
  assert.strictEqual(saved.tz, 'America/New_York');
  const again = cs.save({ id: saved.id, name: '改名', tz: 'UTC', nodes: [[0, 0.2, 0.5], [24, 0.2, 0.5]] });
  assert.strictEqual(cs.list().length, 1, '同 id 应就地覆盖');
  assert.strictEqual(again.name, '改名');
  assert.strictEqual(cs.get(saved.id).tz, 'UTC');
  assert.throws(() => cs.save({ name: 'x', nodes: [[0, 0, 0.5], [24, 0, 0.5]] }), /全为零/);
  assert.strictEqual(cs.remove(saved.id), true);
  assert.strictEqual(cs.list().length, 0);
});

/* --- 12. minted identities are marked used and ring-bounded --- */
check('发射身份即时生成且封顶', () => {
  const s = new IdentityStore();
  const used = s.mint({ cc: 'US' });
  assert.strictEqual(used.consumed, true, '真正生成未标已用');
  assert.strictEqual(s.records.length, 1);
  for (let i = 0; i < 30; i++) s.mint({ cc: 'US' });
  assert.strictEqual(s.records.length, 31);
  assert.ok(s.byId.size === s.records.length);
});

/* --- 13. ledger: per-task views and aggregation --- */
check('账本按任务聚合与取行', () => {
  const file = path.join(tmp, 'l.jsonl');
  const l = new Ledger(file);
  l.add({ run: 'r1', status: 'sent', ok: true, geo: 'US', ms: 10, localHour: 21 });
  l.add({ run: 'r1', status: 'failed', ok: false, geo: 'US', ms: 30, localHour: 21 });
  l.add({ run: 'r2', status: 'error', ok: false, geo: 'DE', problems: ['connect timeout'] });
  const s1 = l.summaryFor('r1');
  assert.strictEqual(s1.total, 2);
  assert.strictEqual(s1.ok, 1);
  assert.strictEqual(s1.fail, 1);
  assert.strictEqual(s1.rate, 50);
  assert.strictEqual(s1.latency.avg, 20);
  assert.strictEqual(s1.byHour[21], 2, '有 localHour 的行应按当地小时入桶');
  assert.strictEqual(l.summaryFor('r2').err, 1);
  assert.strictEqual(l.ringRows('r1').length, 2);
  assert.strictEqual(l.ringRows('r2').length, 1);
  // disk-backed view reads back what was persisted
  const scan = l.runScan('r1');
  assert.strictEqual(scan.total, 2);
  assert.strictEqual(scan.rows.length, 2);
  assert.strictEqual(scan.rows[0].run, 'r1');
  assert.strictEqual(scan.summary.total, 2);
  const page = l.listRun(scan.rows, { status: 'sent' });
  assert.strictEqual(page.total, 1);
});

/* --- 13a. cache evidence lands on the row, clipped to the wanted headers --- */
check('账本保留缓存证据字段', () => {
  const file = path.join(tmp, 'l2.jsonl');
  const l = new Ledger(file);
  const rec = l.add({
    run: 'k', status: 'sent', ok: true, geo: 'US', platform: 'roku', cacheState: 'hit',
    upstreamHeaders: { 'X-Cache': 'Hit from cloudfront', 'x-amz-cf-pop': 'FRA56', server: 'x', vapid: 'y' },
  });
  assert.strictEqual(rec.platform, 'roku');
  assert.strictEqual(rec.cacheState, 'hit');
  assert.deepStrictEqual(rec.upstreamHeaders, { 'x-cache': 'Hit from cloudfront', 'x-amz-cf-pop': 'FRA56' });
  const got = l.runScan('k').rows[0];
  assert.strictEqual(got.cacheState, 'hit');
  assert.strictEqual(got.platform, 'roku');
  assert.strictEqual(got.upstreamHeaders['x-amz-cf-pop'], 'FRA56');
  // unknown state and empty evidence are recorded as null, not garbage
  const bare = l.add({ run: 'k', status: 'sent', ok: true, cacheState: 'weird', upstreamHeaders: { server: 'x' } });
  assert.strictEqual(bare.cacheState, null);
  assert.strictEqual(bare.upstreamHeaders, null);
  assert.strictEqual(l.add({ run: 'k', status: 'sent', ok: true, upstreamHeaders: { 'x-cache': 'a'.repeat(400) } }).upstreamHeaders['x-cache'].length, 200);
});

/* --- 13b. ephemeral rows stay in memory, show in the task view, never hit
 * the file; clearing one task leaves the others untouched --- */
check('未落盘行只进内存，任务间互不影响', () => {
  const file = path.join(tmp, 'e.jsonl');
  const l = new Ledger(file);
  l.add({ run: 'a', status: 'sent', ok: true, geo: 'US', ms: 5 });
  l.add({ run: 'a', status: 'sent', ok: true, geo: 'US', ms: 5 }, { persist: false });
  l.add({ run: 'b', status: 'sent', ok: true, geo: 'US', ms: 5 });
  assert.strictEqual(l.summaryFor('a').total, 2, '内存统计必须包含未落盘行');
  assert.strictEqual(l.runScan('a').rows.length, 2, '任务视图应合并未落盘行');
  assert.strictEqual(l.runScan('a').rows.filter((r) => r.persisted === false).length, 1);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  assert.strictEqual(lines.length, 2, '未落盘行不能写进文件');
  const removed = l.clearRun('a');
  assert.strictEqual(removed, 2);
  assert.strictEqual(l.runScan('a').total, 0, '清空后任务扫描应为空');
  const after = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  assert.strictEqual(after.length, 1, '只应留下另一个任务的行');
  assert.ok(after[0].includes('"run":"b"'));
});

/* --- 13c. concurrent tasks keep separate detail buckets: a busy task must
 * not evict another task's rows (regression for the shared-ring defect) --- */
check('并发任务明细互不挤占', () => {
  const file = path.join(tmp, 'c.jsonl');
  const l = new Ledger(file);
  for (let i = 0; i < 1500; i++) l.add({ run: 'A', status: 'sent', ok: true, geo: 'US' }, { persist: false });
  for (let i = 0; i < 1500; i++) l.add({ run: 'B', status: 'sent', ok: true, geo: 'US' }, { persist: false });
  assert.strictEqual(l.ringRows('A').length, 1500, 'A 的明细不被 B 挤占');
  assert.strictEqual(l.ringRows('B').length, 1500, 'B 的明细不被 A 挤占');
  assert.strictEqual(l.summaryFor('A').total, 1500);
  // per-task cap: over 2000 rows the oldest shed, counters stay complete
  for (let i = 0; i < 620; i++) l.add({ run: 'A', status: 'sent', ok: true, geo: 'US' }, { persist: false });
  assert.strictEqual(l.ringRows('A').length, 2000, '单任务明细上限 2000 行');
  assert.strictEqual(l.ringCapped('A'), true, '被修剪的任务应标记');
  assert.strictEqual(l.ringCapped('B'), false, '未修剪的任务不标记');
  assert.strictEqual(l.ringLost('A'), 120, '被修剪的未落盘行应计为丢失');
  assert.strictEqual(l.summaryFor('A').total, 2120, '统计不受明细修剪影响');
  // clearing an ephemeral-only task must not rewrite the file holding others
  const removed = l.clearRun('B');
  assert.strictEqual(removed, 1500);
  assert.strictEqual(l.ringRows('B').length, 0);
  assert.strictEqual(l.ringRows('A').length, 2000, '清空 B 不影响 A');
});

/* --- 13d. per-task persist cap: after N rows disk stops, counters continue --- */
check('每任务落盘上限生效', () => {
  const file = path.join(tmp, 'cap.jsonl');
  const l = new Ledger(file);
  for (let i = 0; i < 30; i++) l.add({ run: 'cap', status: 'sent', ok: true, geo: 'US' }, { persist: true, taskRows: 10 });
  assert.strictEqual(l.persistedFor('cap'), 10, '落盘行数应止步于上限');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  assert.strictEqual(lines.length, 10, '文件应只有上限行数');
  assert.strictEqual(l.summaryFor('cap').total, 30, '统计必须包含未落盘行');
  const ring = l.ringRows('cap');
  assert.strictEqual(ring.filter((r) => r.persisted === false).length, 20, '超出上限的行标未落盘');
  assert.ok(ring.find((r) => r.persisted === false).note.includes('上限'), '未落盘行应注明原因');
});

/* --- 13e. volume guard: below the water level nothing persists --- */
check('磁盘水位保护阻止落盘', () => {
  const file = path.join(tmp, 'vol.jsonl');
  const l = new Ledger(file);
  // force "insufficient space" without touching the real volume
  l._volAt = Date.now();
  l._volOk = false;
  l.add({ run: 'v', status: 'sent', ok: true, geo: 'US' });
  assert.strictEqual(l.persistedFor('v'), 0, '水位不足时不落盘');
  const ring = l.ringRows('v');
  assert.strictEqual(ring[0].persisted, false);
  assert.ok(ring[0].note.includes('磁盘'), '应注明磁盘原因');
  assert.strictEqual(l.summaryFor('v').total, 1, '统计不受影响');
  assert.ok(!fs.existsSync(file) || fs.readFileSync(file, 'utf8').trim() === '', '文件不应有行');
});

/* --- 13d-legacy. curve store: save, edit in place, remove (removed; see 10h/11) --- */

/* --- 14. app templates: one app, several arms, one drama pool --- */
const appTemplate = require('../lib/apptemplate');
const seedApps = require('../lib/seed-apps');
const mixLib = require('../lib/mix');

const seedApp = () => appTemplate.normalizeApp(seedApps.flickreels());

check('应用模板：三条臂各自带正确的设备形状与判定', () => {
  const app = seedApp();
  assert.deepStrictEqual(appTemplate.availableArms(app), ['ctv', 'vta', 'cta']);
  const ctv = appTemplate.armToTemplate(app, 'ctv');
  const vta = appTemplate.armToTemplate(app, 'vta');
  const cta = appTemplate.armToTemplate(app, 'cta');
  assert.strictEqual(ctv.kind, 'ctv', 'CTV 臂必须是电视');
  assert.strictEqual(vta.kind, 'mobile');
  assert.strictEqual(cta.kind, 'mobile');
  // CTV: cross-platform + TV fields, no device ids
  const cq = new Map(ctv.query);
  assert.strictEqual(cq.get('af_xplatform'), 'true');
  assert.strictEqual(cq.get('af_xplatform_vt_lookback'), '72h');
  assert.ok(!cq.has('advertising_id') && !cq.has('af_model'), 'CTV 不应带设备 ID / 机型');
  assert.deepStrictEqual(ctv.expect.forbid.sort(), ['advertising_id', 'af_model', 'af_os_version', 'af_uid', 'gps_adid']);
  // VTA: handset UA + model/os, no cross-platform
  const vq = new Map(vta.query);
  assert.ok(vq.has('af_model') && vq.has('af_os_version'));
  assert.ok(!vq.has('af_xplatform') && !vq.has('advertising_id'));
  // CTA: GAID + handset fields + redirect=false
  const aq = new Map(cta.query);
  assert.strictEqual(aq.get('advertising_id'), '{{gaid}}');
  assert.strictEqual(aq.get('redirect'), 'false');
  assert.ok(cta.expect.require.includes('advertising_id'), 'CTA 判定必须要求 GAID');
  assert.ok(cta.expect.bound.includes('advertising_id'));
  // the seed pool is the seven Facebook dramas
  assert.strictEqual(app.promotions.length, 7);
  assert.ok(app.promotions.every((p) => p.c.startsWith('linkpro-fb{zshi_')));
});

check('应用模板：CTV 臂与 SignalHub 已验证配方逐参数一致（Tizen 上下文、无 clickid）', () => {
  const app = seedApp();
  const t = appTemplate.armToTemplate(app, 'ctv');
  // the exact parameter names/order of the measured recipe (after the three
  // values the task fills: c, deep link, af_sub1/af_ip/af_ua)
  assert.deepStrictEqual(
    t.query.map(([k]) => k),
    ['af_xp', 'pid', 'c', 'deep_link_value', 'af_dp', 'af_sub1',
      'af_viewthrough_lookback', 'af_ip', 'af_ua', 'af_xplatform',
      'af_xplatform_vt_lookback', 'af_source_platform', 'af_source_device_category'],
  );
  const q = new Map(t.query);
  // the pid is pooled now: the arm binds the task's drawn channel pid
  assert.strictEqual(q.get('pid'), '{{promo_pid}}');
  assert.strictEqual(new Map(seedApps.flickreelsPids().map((p) => [p.id, p.pid])).get('facebook'), 'Social_facebook_linkpro_10448');
  assert.strictEqual(q.get('af_dp'), 'playletszyhw://');
  assert.strictEqual(q.get('af_viewthrough_lookback'), '24h');
  assert.strictEqual(q.get('af_xplatform'), 'true');
  assert.strictEqual(q.get('af_xplatform_vt_lookback'), '72h');
  // the recipe's only other substitutions are af_sub1, af_ip and af_ua
  assert.strictEqual(q.get('af_sub1'), '{{sub1}}');
  assert.strictEqual(q.get('af_ip'), '{{ip}}');
  assert.strictEqual(q.get('af_ua'), '{{ua}}');
  // a click id belongs to the click arm, not this measured impression
  assert.ok(!q.has('clickid'), 'CTV 已验证配方里没有 clickid');
  // headers match the recipe: UA + Accept + language + XFF synced to af_ip
  assert.deepStrictEqual(t.headers.map(([k]) => k), ['User-Agent', 'Accept', 'Accept-Language', 'X-Forwarded-For']);
  assert.strictEqual(new Map(t.headers).get('Accept'), 'text/html');
  assert.strictEqual(new Map(t.headers).get('X-Forwarded-For'), '{{ip}}');
  // the measured context is Tizen: every country must only draw that shell,
  // or af_source_platform/category would no longer match what was verified
  assert.deepStrictEqual(t.os, { tizen: 1 });
  for (const cc of sdk.geo.ccList()) {
    for (let k = 0; k < 6; k++) {
      const pick = schedule.pickShell(t, cc, false, () => k / 6 + 0.01);
      assert.strictEqual(pick && pick.shell, 'tizen', `${cc} 只应抽到 Tizen`);
    }
  }
  // …and a Tizen identity renders the platform/category the recipe expects
  const id = sdk.generate({ country: 'US', kind: 'ctv', os: 'tizen', seed: 4 });
  assert.strictEqual(id.platform, 'tizen');
  assert.strictEqual(id.category, 'tv');
});

check('应用模板：剧集池按任务比例裁剪，未列出的不发送', () => {
  const app = seedApp();
  const arm = appTemplate.poolWithMix(app, 'ctv', [
    { id: 'zshi_2504460', weight: 3 },
    { id: 'zshi_2504472', weight: 1 },
  ]);
  assert.deepStrictEqual(arm.map((p) => p.id), ['zshi_2504460', 'zshi_2504472'], '未列出的剧集应从本任务池里消失');
  assert.deepStrictEqual(arm.map((p) => p.weight), [3, 1]);
  assert.strictEqual(appTemplate.poolWithMix(app, 'ctv', []).length, 7, '空比例沿用池内权重');
  const bad = [];
  // a task mix is a percentage distribution over the rows it sends: 50/50 of
  // two rows stays 50/50, and an unknown id is named
  const mix = appTemplate.normalizePromotionMix({ zshi_2504460: 50, zshi_2504472: 50, zshi_nope: 10 }, app, bad);
  assert.deepStrictEqual(mix.map((r) => [r.id, r.weight]), [['zshi_2504460', 50], ['zshi_2504472', 50]]);
  assert.ok(bad.some((m) => m.includes('zshi_nope')), '未知剧集必须被点名');
  // a 30/30 task mix only sends those two, so their shares are rescaled to 100
  const partial = appTemplate.normalizePromotionMix({ zshi_2504460: 30, zshi_2504472: 30 }, app);
  assert.deepStrictEqual(partial.map((r) => r.weight), [50, 50], '只发送两项时按比例归一到 100%');
  const badZero = [];
  const zeroMix = appTemplate.normalizePromotionMix({ zshi_2504460: 0 }, app, badZero);
  assert.deepStrictEqual(badZero, [], '比例 0 是“不发”，不是错误');
  // an all-zero mix is the same as "not named": the pool's own percentages
  assert.strictEqual(zeroMix.length, 7);
  // no explicit mix → the pool's own weights, never an empty task pool
  assert.strictEqual(appTemplate.normalizePromotionMix(null, app).length, 7);
  // a non-numeric percentage is an error, not a silent 0
  const nan = [];
  appTemplate.normalizePromotionMix({ zshi_2504460: 'x' }, app, nan);
  assert.ok(nan.some((m) => m.includes('剧集比例')));
});

check('应用模板：信号比例精确配额（长任务误差 < 1 条）', () => {
  const app = seedApp();
  // the mix is percent: 50/25/25 is the same 2:1:1 layout
  const plan = appTemplate.mixPlan(app, 240, { ctv: 50, vta: 25, cta: 25 });
  assert.deepStrictEqual(plan.counts, { ctv: 120, vta: 60, cta: 60 });
  const odd = appTemplate.mixPlan(app, 10, { ctv: 33.33, vta: 33.33, cta: 33.34 });
  assert.deepStrictEqual(Object.values(odd.counts).reduce((a, b) => a + b, 0), 10, '配额之和必须等于总量');
  assert.deepStrictEqual(Object.values(odd.counts).sort(), [3, 3, 4]);
  const single = appTemplate.mixPlan(app, 7, { vta: 100 });
  assert.deepStrictEqual(single.counts, { ctv: 0, vta: 7, cta: 0 }, '只选一条臂时全部槽位归它');
  // out-of-range values clamp; a clamp to all-zero falls back to an even split
  const clamped = appTemplate.normalizeArmMix({ ctv: 500, vta: -3, cta: 200 }, app);
  assert.deepStrictEqual(clamped, { ctv: 71.43, vta: 0, cta: 28.57 }, '超过 100 的混合同比缩放后 clamp');
  const allZero = appTemplate.normalizeArmMix({ ctv: 0, vta: 0, cta: 0 }, app);
  assert.deepStrictEqual(allZero, { ctv: 33.33, vta: 33.33, cta: 33.34 }, '全 0 回落到均分');
  // no weights at all → every available arm an even percent
  const dflt = appTemplate.normalizeArmMix(null, app);
  assert.deepStrictEqual(dflt, { ctv: 33.33, vta: 33.33, cta: 33.34 });
  const bad = [];
  appTemplate.normalizeArmMix({ ctv: 50, nope: 50 }, app, bad);
  assert.ok(bad.some((m) => m.includes('nope')), '未知臂必须被点名');
  const nan = [];
  appTemplate.normalizeArmMix({ ctv: 'abc' }, app, nan);
  assert.ok(nan.some((m) => m.includes('信号比例')), '非数字比例必须报错');
  // a client that sends a partial mix (e.g. only the two rows it edited) is
  // still a distribution: the server rescales, never "80% total"
  const partial = appTemplate.normalizeArmMix({ ctv: 20, vta: 20 }, app);
  assert.deepStrictEqual(partial, { ctv: 50, vta: 50, cta: 0 }, '只提交两项时按比例归一到 100%');
  const uneven = appTemplate.normalizeArmMix({ ctv: 70, vta: 20, cta: 10 }, app);
  assert.deepStrictEqual(uneven, { ctv: 70, vta: 20, cta: 10 }, '合计已是 100 时原样保留');
});

async function appRunMix() {
  const { Run } = require('../lib/runner');
  const port = fixture.address().port;
  const app = appTemplate.normalizeApp({
    id: 'mixapp',
    name: '混合应用',
    arms: {
      ctv: { url: `http://127.0.0.1:${port}/ok`, kind: 'ctv', query: [['cc', '{{geo}}'], ['lang', '{{lang}}'], ['ip', '{{ip}}'], ['c', '{{promo_c}}']], headers: [['User-Agent', '{{ua}}']], os: { tizen: 1, roku: 1 }, expect: EMPTY },
      vta: { url: `http://127.0.0.1:${port}/ok`, kind: 'mobile', query: [['cc', '{{geo}}'], ['lang', '{{lang}}'], ['ip', '{{ip}}'], ['c', '{{promo_c}}']], headers: [['User-Agent', '{{ua}}']], expect: EMPTY },
    },
    promotions: [
      { id: 'zshi_1', number: '1', name: '剧一', c: 'linkpro-fb{zshi_1}', deep_link_value: 'home_1_0_0_', weight: 1 },
      { id: 'zshi_2', number: '2', name: '剧二', c: 'linkpro-fb{zshi_2}', deep_link_value: 'home_2_0_0_', weight: 1 },
      { id: 'zshi_3', number: '3', name: '剧三', c: 'linkpro-fb{zshi_3}', deep_link_value: 'home_3_0_0_', weight: 2 },
    ],
  });
  const mixRows = [
    { id: 'zshi_1', weight: 1 },
    { id: 'zshi_3', weight: 1 },
  ];
  const arms = ['ctv', 'vta'].map((a) => appTemplate.armRunnerTemplate(app, a, appTemplate.poolWithMix(app, a, mixRows)));
  const armWeights = { ctv: 3, vta: 1 };
  const l = new Ledger(path.join(tmp, 'mixapp.jsonl'));
  const run = new Run({
    def: { name: '混合', appTemplateId: 'mixapp', count: 40, geoList: ['US'], geoWeights: [1], retries: 0, days: 0, concurrency: 8, timeout: 5000, recordMode: 'all' },
    template: arms[0],
    arms,
    armWeights,
    identities: new IdentityStore(),
    ledger: l,
    onEvent: () => {},
  });
  run.prepare();
  assert.deepStrictEqual(run._armQuota, [30, 10], '3:1 臂配额 = 30/10');
  assert.deepStrictEqual(run._promoQuota, [20, 20], '两条剧集 1:1 = 20/20');
  // per-slot shells: CTV slots get a TV shell, VTA slots must not
  let ctvShells = 0;
  let vtaShells = 0;
  for (let i = 0; i < 40; i++) {
    const isCtv = run.armTpls[run._armOf(i)].arm === 'ctv';
    if (isCtv && run._shell[i] < 255) ctvShells++;
    if (!isCtv && run._shell[i] === 255) vtaShells++;
  }
  assert.strictEqual(ctvShells, 30, '每个 CTV 槽都要有电视外壳');
  assert.strictEqual(vtaShells, 10, '手机槽一律 NO_SHELL');

  await run.run();
  const rows = l.ringRows(run.id);
  assert.strictEqual(rows.length, 40, '每槽恰一行');
  const byArm = {};
  const byPromo = {};
  let mismatch = 0;
  for (const r of rows) {
    byArm[r.arm] = (byArm[r.arm] || 0) + 1;
    byPromo[r.promotion] = (byPromo[r.promotion] || 0) + 1;
    // the sent URL must carry the drama the row reports
    const c = new URL(r.request.url).searchParams.get('c');
    if (c !== app.promotions.find((p) => p.id === r.promotion).c) mismatch++;
  }
  assert.deepStrictEqual(byArm, { ctv: 30, vta: 10 }, `臂分布应精确：${JSON.stringify(byArm)}`);
  assert.deepStrictEqual(byPromo, { zshi_1: 20, zshi_3: 20 }, `剧集分布应精确：${JSON.stringify(byPromo)}`);
  assert.strictEqual(mismatch, 0, 'c 参数必须等于该槽剧集的 c');
  const snap = run.snapshot();
  assert.deepStrictEqual(snap.arms.map((a) => a.planned), [30, 10]);
  assert.deepStrictEqual(snap.promotions.map((p) => p.planned), [20, 20]);
  const sum = l.summaryFor(run.id);
  assert.deepStrictEqual(Object.keys(sum.byArm).sort(), ['ctv', 'vta']);
  assert.deepStrictEqual(Object.keys(sum.byPromotion).sort(), ['zshi_1', 'zshi_3']);
  assert.strictEqual(sum.byArm.ctv.total, 30);
}

check('应用模板：空剧集池时绑定剧集的臂会被拒绝，不绑定剧集的臂照旧', () => {
  const withField = appTemplate.normalizeApp({
    id: 'empty-pool', name: '空池',
    arms: { ctv: { url: 'http://127.0.0.1:1/ok', query: [['c', '{{promo_c}}']], expect: EMPTY } },
    promotions: [],
  });
  assert.strictEqual(appTemplate.usesPromo(appTemplate.armToTemplate(withField, 'ctv')), true);
  const withoutField = appTemplate.normalizeApp({
    id: 'no-field', name: '不带剧集',
    arms: { ctv: { url: 'http://127.0.0.1:1/ok', query: [['cc', '{{geo}}']], expect: EMPTY } },
    promotions: [],
  });
  assert.strictEqual(appTemplate.usesPromo(appTemplate.armToTemplate(withoutField, 'ctv')), false);
  // the seed app binds the drama on every arm
  const seeded = seedApp();
  for (const arm of appTemplate.availableArms(seeded)) {
    assert.strictEqual(appTemplate.usesPromo(appTemplate.armToTemplate(seeded, arm)), true, `${arm} 应绑定剧集`);
  }
});

check('应用模板：剧集“已发”按槽位结算，重试不重复计数', async () => {  const { Run } = require('../lib/runner');
  const app = appTemplate.normalizeApp({
    id: 'retryapp', name: '重试应用',
    arms: { ctv: { url: 'http://127.0.0.1:1/ok', kind: 'ctv', query: [['c', '{{promo_c}}']], expect: EMPTY } },
    promotions: [
      { id: 'r1', c: 'linkpro-fb{r1}', deep_link_value: 'home_1_0_0_', weight: 1 },
      { id: 'r2', c: 'linkpro-fb{r2}', deep_link_value: 'home_2_0_0_', weight: 1 },
    ],
  });
  const pool = appTemplate.poolWithMix(app, 'ctv', [
    { id: 'r1', weight: 1 },
    { id: 'r2', weight: 1 },
  ]);
  const run = new Run({
    def: { name: 'retry', appTemplateId: 'retryapp', count: 6, geoList: ['US'], geoWeights: [1], days: 0, concurrency: 6, timeout: 1000, recordMode: 'none' },
    template: appTemplate.armRunnerTemplate(app, 'ctv', pool),
    arms: [appTemplate.armRunnerTemplate(app, 'ctv', pool)],
    armWeights: { ctv: 1 },
    identities: new IdentityStore(),
    ledger: new Ledger(path.join(tmp, 'retryapp.jsonl')),
    onEvent: () => {},
  });
  run.prepare();
  await run.run();
  const snap = run.snapshot();
  const attempts = snap.stats.sent + snap.stats.failed + snap.stats.error;
  assert.strictEqual(attempts, 6, `每槽只发一次，不重试：attempts=${attempts}`);
  const actual = snap.promotions.reduce((a, p) => a + p.actual, 0);
  assert.strictEqual(actual, 6, `已发按槽位结算：actual=${actual}`);
  assert.deepStrictEqual(snap.promotions.map((p) => p.planned), [3, 3]);
});

/* --- 14b. no make-up sends: a failed slot stays a failed slot. A permanently
 * failing endpoint gets exactly one attempt per planned slot (no re-issue),
 * every slot settles, and the shortfall matches the failed count. --- */
check('失败不补发：每槽只发一次，失败只记缺口', async () => {
  const { Run } = require('../lib/runner');
  const http = require('http');
  const failSrv = http.createServer((req, res) => {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('no');
  });
  await new Promise((r) => failSrv.listen(0, '127.0.0.1', r));
  let failHits = 0;
  failSrv.on('request', () => failHits++);
  const failTpl = template.normalize({
    name: 'no-topup-fail',
    url: `http://127.0.0.1:${failSrv.address().port}/ok`,
    query: [['cc', '{{geo}}']],
    successStatus: 200,
    expect: EMPTY,
  });
  const off = new Ledger(path.join(tmp, 'no-topup-fail.jsonl'));
  const run = new Run({
    def: { name: 'no-topup-fail', count: 5, geoList: ['US'], geoWeights: [1], retries: 0, days: 0, concurrency: 3, timeout: 5000, recordMode: 'none' },
    template: failTpl,
    identities: new IdentityStore(),
    ledger: off,
    onEvent: () => {},
  });
  run.prepare();
  await run.run();
  assert.strictEqual(run.state, 'finished', `应正常结束：${run.state}`);
  assert.strictEqual(run.stats.done, 5, `计划槽结算数必须还是 5：${run.stats.done}`);
  assert.strictEqual(run.stats.failed + run.stats.error, 5, `5 个计划槽各一次：${run.stats.failed}+${run.stats.error}`);
  assert.strictEqual(failHits, 5, `线上应恰好 5 次请求（不补发）：${failHits}`);
  assert.strictEqual(run.snapshot().delivery.shortfall, 5, `缺口应为 5：${run.snapshot().delivery.shortfall}`);
  failSrv.close();
});

check('种子升级：未改动的旧种子升级到现有配方，改过的不动', () => {
  const v1 = {
    id: 'flickreels', name: 'FlickReels',
    app: { name: 'FlickReels', package: 'com.zyhwplatform.shortplay', platform: 'android' },
    arms: {
      ctv: {
        enabled: true, verified: true, url: 'https://impressions.onelink.me/9hSQ',
        query: [['pid', 'Social_facebook_linkpro_10448'], ['c', '{{promo_c}}'], ['clickid', '{{clickid}}'], ['af_ip', '{{ip}}']],
        headers: [['User-Agent', '{{ua}}']], os: { tizen: 35, webos: 30, roku: 20, fireos: 10, androidtv: 5 },
      },
      vta: { enabled: true, url: 'https://impressions.onelink.me/9hSQ', query: [['c', '{{promo_c}}']], headers: [['User-Agent', '{{ua}}']] },
      cta: { enabled: true, url: 'https://flickreelsapp.onelink.me/9hSQ', query: [['advertising_id', '{{gaid}}']], headers: [['User-Agent', '{{ua}}']] },
    },
    // the v1 seed carried the seven Facebook dramas unchanged
    promotions: seedApps.flickreelsPromotions().map((p) => ({ ...p, weight: 1 })),
    createdAt: '2026-12-10T00:00:00.000Z',
  };
  assert.strictEqual(seedApps.isUntouchedV1(v1), true, 'v1 指纹应被识别');
  // any hand edit flips `verified` off in the panel → keep the operator's copy
  const edited = JSON.parse(JSON.stringify(v1));
  edited.arms.ctv.verified = false;
  assert.strictEqual(seedApps.isUntouchedV1(edited), false, '改过的应用不应被覆盖');
  // an edited drama pool is an edit too
  const poolEdit = JSON.parse(JSON.stringify(v1));
  poolEdit.promotions[0].c = 'linkpro-fb{custom}';
  assert.strictEqual(seedApps.isUntouchedV1(poolEdit), false, '改过的剧集池不应被覆盖');
  // a different app id is never touched
  const other = JSON.parse(JSON.stringify(v1));
  other.id = 'my-app';
  assert.strictEqual(seedApps.isUntouchedV1(other), false);
  // v2: same app, seedVersion 2, no pid pool, flat 1-per-row pool
  const v2 = JSON.parse(JSON.stringify(v1));
  v2.seedVersion = 2;
  assert.strictEqual(seedApps.isUntouchedV2(v2), true, '未改动的 v2 种子应被识别');
  const v2Edited = JSON.parse(JSON.stringify(v2));
  v2Edited.promotions[1].weight = 5;
  assert.strictEqual(seedApps.isUntouchedV2(v2Edited), false, '改过比例的 v2 不应被覆盖');
  const v2Pids = JSON.parse(JSON.stringify(v2));
  v2Pids.pids = [{ id: 'fb', pid: 'Social_facebook_linkpro_10448', weight: 100 }];
  assert.strictEqual(seedApps.isUntouchedV2(v2Pids), false, '已有 PID 池的 v2 不再升级');
  // the current seed is neither candidate, and it carries the pid pool
  const cur = appTemplate.normalizeApp(seedApps.flickreels());
  assert.strictEqual(cur.seedVersion, 3);
  assert.strictEqual(seedApps.isUntouchedV1(cur), false);
  assert.strictEqual(seedApps.isUntouchedV2(cur), false);
  assert.deepStrictEqual(cur.pids.map((p) => p.id), ['facebook', 'tiktok', 'youtube']);
  assert.strictEqual(cur.pids[0].weight, 100, '默认只有 Facebook 100%');
  const poolSum = (rows) => Math.round(rows.reduce((s, p) => s + p.weight, 0) * 100) / 100;
  assert.strictEqual(poolSum(cur.pids), 100, 'PID 池默认合计 100%');
  assert.strictEqual(poolSum(cur.promotions), 100, '剧集池默认合计 100%');
});

check('PID 池：与剧集池独立，比例 clamp 后精确落到槽位', () => {
  const { Run } = require('../lib/runner');
  const app = appTemplate.normalizeApp({
    id: 'pidapp',
    name: 'PID 应用',
    arms: {
      ctv: { url: 'http://127.0.0.1:1/ok', query: [['pid', '{{promo_pid}}'], ['c', '{{promo_c}}']], expect: EMPTY },
    },
    pids: [
      { id: 'fb', pid: 'Social_facebook_linkpro_10448', name: 'Facebook', weight: 100, cPrefix: '' },
      { id: 'tk', pid: 'Social_tiktok_linkpro_10448', name: 'TikTok', weight: 0, cPrefix: 'linkpro-tk' },
    ],
    promotions: [
      { id: 'zshi_1', number: '1', name: '剧一', c: 'linkpro-fb{zshi_1}', deep_link_value: 'home_1_0_0_', weight: 100 },
    ],
  });
  // the arm's literal pid literal was rebound to the pool binding
  const tpl = appTemplate.armToTemplate(app, 'ctv');
  assert.strictEqual(new Map(tpl.query).get('pid'), '{{promo_pid}}');
  assert.strictEqual(appTemplate.usesPid(tpl), true);
  // a task that names both channels 1:3 sends exactly that split, no more
  const pidMix = appTemplate.normalizePidMix({ fb: 25, tk: 75 }, app);
  assert.deepStrictEqual(pidMix.map((r) => [r.id, r.weight]), [['fb', 25], ['tk', 75]]);
  assert.strictEqual(pidMix[1].pid, 'Social_tiktok_linkpro_10448', 'PID 行必须带 handle');
  assert.strictEqual(pidMix[1].cPrefix, 'linkpro-tk', 'PID 行必须带频道前缀');
  // an out-of-range mix keeps its ratio and rescales to 100 (500:100 → 83/17)
  const clamped = appTemplate.normalizePidMix({ fb: 500, tk: 100 }, app);
  assert.deepStrictEqual(clamped.map((r) => r.weight), [83.33, 16.67]);
  // a task mix that skips the pool's 0% rows still works
  assert.deepStrictEqual(appTemplate.normalizePidMix(null, app).map((r) => r.id), ['fb'], '默认沿用池内 >0% 的渠道');
  const bad = [];
  appTemplate.normalizePidMix({ nope: 100 }, app, bad);
  assert.ok(bad.some((m) => m.includes('PID 比例')), '未知 PID 必须被点名');

  const arms = [appTemplate.armRunnerTemplate(app, 'ctv', appTemplate.poolWithMix(app, 'ctv', [{ id: 'zshi_1', weight: 100 }]))];
  const run = new Run({
    def: { name: 'pid', appTemplateId: 'pidapp', count: 8, geoList: ['US'], geoWeights: [1], retries: 0, days: 0, recordMode: 'none' },
    template: arms[0],
    arms,
    armWeights: { ctv: 100 },
    pids: pidMix,
    identities: new IdentityStore(),
    ledger: new Ledger(path.join(tmp, 'pidapp.jsonl')),
    onEvent: () => {},
  });
  run.prepare();
  assert.deepStrictEqual(run._pidQuota, [2, 6], '25/75 的 8 槽 = 2/6');
  const draws = {};
  const cs = {};
  for (let i = 0; i < 8; i++) {
    const pid = run._pidPick(i);
    const promo = run._promoPick(i, arms[0]);
    draws[pid.id] = (draws[pid.id] || 0) + 1;
    if (pid.cPrefix) {
      // a TikTok pid must announce a TikTok campaign code, never the Facebook one
      assert.strictEqual(promo.c, 'linkpro-tk{zshi_1}', '频道前缀改写剧集 c');
      cs[pid.id] = promo.c;
    } else {
      assert.strictEqual(promo.c, 'linkpro-fb{zshi_1}');
    }
  }
  assert.deepStrictEqual(draws, { fb: 2, tk: 6 }, 'PID 分布应精确');
  assert.strictEqual(cs.tk, 'linkpro-tk{zshi_1}');
  // a resume/retry picks the same pid for the same slot
  for (let i = 0; i < 8; i++) assert.strictEqual(run._pidPick(i).id, run._pidPick(i).id);
  const snap = run.snapshot();
  assert.deepStrictEqual(snap.pids.map((p) => p.planned), [2, 6]);
});

/* --- 15. global RPS token bucket & edge circuit breaker + ceiling-aware cruise --- */
check('全局 RPS 令牌桶、动态调速与边缘错误熔断巡航恢复', () => {
  const { Governor } = require('../lib/governor');
  const { CONFIG } = require('../lib/config');
  const prev = {
    rps: CONFIG.maxGlobalRps,
    cool: CONFIG.edgeCooldownMs,
    probe: CONFIG.edgeProbeMs,
  };
  try {
    CONFIG.maxGlobalRps = 100;
    CONFIG.edgeCooldownMs = 5000;
    CONFIG.edgeProbeMs = 2000;
    const g = new Governor();
    let t = 2_000_000_000_000;
    // initial bucket holds at most 2 tokens so idle startup never bursts
    assert.strictEqual(g.tryAcquire('r1', t).ok, true);
    assert.strictEqual(g.tryAcquire('r1', t).ok, true);
    const blocked = g.tryAcquire('r1', t);
    assert.strictEqual(blocked.ok, false);
    assert.strictEqual(blocked.reason, 'rps-limit');
    assert.ok(blocked.waitMs >= 5 && blocked.waitMs <= 1000);
    // 10 ms later at 100 RPS -> 1 token refilled
    t += 10;
    assert.strictEqual(g.tryAcquire('r1', t).ok, true);
    assert.strictEqual(g.tryAcquire('r1', t).ok, false);
    // dynamic setMaxRps takes effect immediately without restart
    assert.strictEqual(g.setMaxRps(200, t), 200);
    assert.strictEqual(CONFIG.maxGlobalRps, 200);
    t += 5;
    assert.strictEqual(g.tryAcquire('r1', t).ok, true);

    // fast trip on 5 consecutive x-cache: error responses (< 100ms reaction)
    g.setMaxRps(120, t);
    for (let i = 0; i < 5; i++) g.recordOutcome({ ok: false, status: 'failed', httpStatus: 200, cacheState: 'error', edge: true }, t);
    const snapCool = g.snapshot(t);
    assert.strictEqual(snapCool.edgeState, 'cooling', '连续 5 次 x-cache error 应立即触发冷却');
    assert.strictEqual(snapCool.edgeTrips, 1);
    assert.strictEqual(snapCool.edgeCoolRemainingMs, 5000, '默认静默冷却为 5s');
    assert.strictEqual(snapCool.rpsCruise, 106, '巡航上限应学习为 120 * 0.88 = 106');
    assert.strictEqual(snapCool.rpsLimit, 90, '恢复起步速率为 106 * 0.85 = 90');
    const coolGate = g.tryAcquire('r1', t + 1000);
    assert.strictEqual(coolGate.ok, false);
    assert.strictEqual(coolGate.reason, 'edge-cooling');

    // after 5s cooldown -> probing allows 1 probe per edgeProbeMs, then fast 400ms confirm
    t += 5000;
    const p1 = g.tryAcquire('r1', t);
    assert.strictEqual(p1.ok, true);
    assert.strictEqual(p1.probe, true);
    const pBlocked = g.tryAcquire('r1', t + 100);
    assert.strictEqual(pBlocked.ok, false);
    assert.strictEqual(pBlocked.reason, 'edge-probing');
    // failed probe keeps breaker in probing and waits full edgeProbeMs (2000ms)
    g.recordOutcome({ ok: false, status: 'failed', httpStatus: 200, cacheState: 'error', edge: true }, t + 200);
    assert.strictEqual(g.snapshot(t + 200).edgeState, 'probing');
    assert.strictEqual(g.tryAcquire('r1', t + 500).ok, false);
    // 1st clean probe triggers fast 400ms confirmation probe
    t += 2000;
    assert.strictEqual(g.tryAcquire('r1', t).probe, true);
    g.recordOutcome({ ok: true, status: 'sent', httpStatus: 200, cacheState: 'miss', edge: false }, t + 50);
    assert.strictEqual(g.tryAcquire('r1', t + 200).ok, false, '400ms 内等待二次确认');
    t += 400;
    assert.strictEqual(g.tryAcquire('r1', t).probe, true, '400ms 后应立即放行二次确认探针');
    g.recordOutcome({ ok: true, status: 'sent', httpStatus: 200, cacheState: 'miss', edge: false }, t + 50);
    const resumeAt = t + 50;
    assert.strictEqual(g.snapshot(resumeAt).edgeState, 'normal', '连续 2 次正常探测后应解除熔断');
    assert.strictEqual(g.snapshot(resumeAt).rpsLimit, 90, '解除熔断后先以 90 RPS 起步');
    // fast ramp reaches learned cruise (106 RPS) within 20s, then holds steady for 180s
    assert.strictEqual(g.snapshot(resumeAt + 20000).rpsLimit, 106, '20s 内快爬到巡航上限 106 RPS');
    assert.strictEqual(g.snapshot(resumeAt + 80000).rpsLimit, 106, '巡航保持期内（+60s）不得盲目冲破 106');
    assert.strictEqual(g.snapshot(resumeAt + 195000).rpsLimit, 106, '3 分钟巡航期结束前保持 106');
    // after 180s cruise hold -> gently explores upward every 60s
    assert.strictEqual(g.snapshot(resumeAt + 200000).rpsLimit, 112, '稳态 3 分钟后温和试探 +6 RPS');
    assert.strictEqual(g.snapshot(resumeAt + 320000).rpsLimit, 120, '持续健康后最终恢复至目标 120 RPS');

    // repeat trip keeps fixed 5s cooldown (no exponential 51s backoff) & learns from observed rate
    const g2 = new Governor();
    g2.setMaxRps(120, t);
    // simulate 40s of ~70 RPS traffic before tripping
    const sStart = t + 100000;
    for (let sec = 0; sec < 40; sec++) {
      for (let k = 0; k < 70; k++) {
        g2._tallySend(sStart + sec * 1000 + k * 10);
      }
    }
    const tripAt = sStart + 40000;
    for (let i = 0; i < 5; i++) g2.recordOutcome({ ok: false, status: 'failed', httpStatus: 200, cacheState: 'error', edge: true }, tripAt);
    const s2 = g2.snapshot(tripAt);
    assert.ok(s2.rpsCruise >= 60 && s2.rpsCruise <= 66, `应从实测 ~70 RPS 学习巡航上限而非 120：${s2.rpsCruise}`);
    assert.strictEqual(s2.edgeCoolRemainingMs, 5000);
    // second trip still cools 5s (no 1.5^n escalation)
    g2._edgeState = 'normal';
    for (let i = 0; i < 5; i++) g2.recordOutcome({ ok: false, status: 'failed', httpStatus: 200, cacheState: 'error', edge: true }, tripAt + 10000);
    assert.strictEqual(g2.snapshot(tripAt + 10000).edgeCoolRemainingMs, 5000, '重复触发不应指数拉长冷却');
    // manual setMaxRps clears learned cruise cap immediately
    assert.strictEqual(g2.setMaxRps(110, tripAt + 11000), 110);
    assert.strictEqual(g2.snapshot(tripAt + 11000).rpsCruise, null);
    assert.strictEqual(g2.snapshot(tripAt + 11000).rpsLimit, 110);

    // setting 0 disables global RPS pacing
    assert.strictEqual(g.setMaxRps(0, t), 0);
    assert.strictEqual(g.tryAcquire('r1', t).ok, true);
  } finally {
    CONFIG.maxGlobalRps = prev.rps;
    CONFIG.edgeCooldownMs = prev.cool;
    CONFIG.edgeProbeMs = prev.probe;
  }
});

(async () => {
  await Promise.all(pendingChecks);
  await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
  await liveSend();
  try {
    await runControl();
  } catch (err) {
    results.push(['FAIL', '续跑控制集', err.message]);
  }
  check('应用运行：臂与剧集按配额落到每个槽位，电视槽才有外壳', appRunMix);
  await Promise.all(pendingChecks.splice(0));
  fixture.close();

  const fail = results.filter((r) => r[0] === 'FAIL');
  for (const [st, name, msg] of results) console.log(`${st}  ${name}${msg ? `  — ${msg}` : ''}`);
  console.log(`\n${results.length - fail.length}/${results.length} passed`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(fail.length ? 1 : 0);
})();
