'use strict';
/**
 * Proxy hygiene.
 *
 * Two jobs:
 *  - `check`: resolve every proxy's egress IP + country/ASN and drop the ones
 *    that egress outside the target market. A datacenter IP "installing" a
 *    consumer streaming app is a weak fingerprint-match candidate.
 *  - `lookup`: tag residential/mobile vs datacenter, so only plausible ones
 *    stay in the claim rotation.
 *
 * Output is deliberately plain so it can be piped straight into `ip import`.
 */
const net = require('./net');
const { CONFIG } = require('./config');

const GEO_DB = 'https://ipinfo.io/';
const DC_ASN = /(amazon|digitalocean|linode|hetzner|ovh|vultr|google|microsoft|contabo|oracle|alibaba|tencent|leaseweb|choopa|m247|colocrossing|aliyun)/i;

async function lookup(ip) {
  const r = await net.request({
    url: `${GEO_DB}${ip}/json`,
    timeout: 12000,
    headers: { 'user-agent': 'curl/8.5.0', accept: 'application/json' },
  });
  if (r.status !== 200) throw new Error(`geo ${r.status}`);
  let j;
  try {
    j = JSON.parse(r.body);
  } catch {
    throw new Error('geo body not json');
  }
  const blob = `${j.org || ''} ${j.asn || ''}`;
  const hosting = DC_ASN.test(blob);
  return { cc: (j.country || '??').toUpperCase(), isp: j.org || '', residential: !hosting, mobile: false };
}

/**
 * @param {string[]} lines proxies
 * @param {object} opts { concurrency, timeout, log }
 */
async function check(lines, opts = {}) {
  const limit = Math.max(1, Number(opts.concurrency) || 4);
  const rows = [];
  let cursor = 0;
  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= lines.length) return;
      const raw = lines[i];
      let proxy;
      try {
        proxy = net.parseProxy(raw);
      } catch (err) {
        rows[i] = { raw, ok: false, error: err.message };
        continue;
      }
      const started = Date.now();
      try {
        const r = await net.request({
          url: CONFIG.ipEcho,
          proxy,
          timeout: opts.timeout || 12000,
          headers: { 'user-agent': 'curl/8.5.0' },
        });
        const ip = (r.body.match(/(\d{1,3}(?:\.\d{1,3}){3})/) || [])[1];
        if (!ip) throw new Error('no egress ip');
        let geo;
        try {
          geo = await lookup(ip);
        } catch (err) {
          geo = { cc: '??', isp: `(${err.message})`, residential: false, mobile: false };
        }
        rows[i] = { raw, ok: true, ip, ms: Date.now() - started, ...geo };
      } catch (err) {
        rows[i] = { raw, ok: false, error: err.message, ms: Date.now() - started };
      }
      if (opts.log) opts.log(rows[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, lines.length) }, worker));
  return rows;
}

module.exports = { check, lookup };
