'use strict';
// Bisect which parameter flips 9hSQ from "Miss from cloudfront" to "Error from cloudfront".
const net = require('../src/net');

const proxy = net.parseProxy('http://127.0.0.1:7897');
const UA = 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/3.0 TV Safari/537.36';
const BASE = [
  ['af_xp', 'social'],
  ['pid', 'Social_tiktok_linkpro_10448'],
  ['c', 'linkpro-tk{zshi_2267339}'],
  ['deep_link_value', 'home_2267339_0_0_'],
  ['af_dp', 'playletszyhw://'],
  ['af_viewthrough_lookback', '24h'],
  ['af_ip', '24.16.44.190'],
  ['af_ua', UA],
];
const ADD = [
  ['af_js_web', 'true'],
  ['af_ss_ver', '2_4_0'],
  ['af_ss_ui', 'true'],
  ['redirect', 'false'],
  ['af_xplatform', 'true'],
  ['af_xplatform_vt_lookback', '72h'],
  ['af_source_platform', 'tizen'],
  ['af_source_device_category', 'tv'],
  ['is_retargeting', 'true'],
  ['af_reengagement_window', '30'],
  ['af_inactivity_window', '7d'],
  ['af_siteid', '12111254431'],
  ['af_channel', 'moboboost'],
  ['af_c_id', '2310219'],
  ['af_ad_id', '708759'],
];

const qs = (pairs) => pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');

async function one(pairs, path = '9hSQ') {
  const url = `https://impressions.onelink.me/${path}?` + qs([...pairs, ['af_sub1', 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)]]);
  const r = await net.request({ url, proxy, timeout: 20000, follow: false, headers: { 'user-agent': UA, accept: '*/*' } });
  return { status: r.status, cache: (r.headers['x-cache'] || '-').toLowerCase(), body: (r.body || '').trim().slice(0, 8) };
}
const kind = (x) => (/error/.test(x.cache) ? 'ERR' : /miss/.test(x.cache) ? 'miss' : x.cache || '?');

(async () => {
  let base = [...BASE];
  const b0 = await one(base);
  console.log('base           ', b0.status, kind(b0), b0.body);
  for (const p of ADD) {
    base = [...base, p];
    const r = await one(base);
    console.log(`+${p[0]}`.padEnd(15), r.status, kind(r), r.body);
    await new Promise((s) => setTimeout(s, 200));
  }
  // now try removing single params from the full set to find the trigger
  console.log('--- removal from full ---');
  let full = base;
  for (const p of ADD) {
    const without = full.filter(([k]) => k !== p[0]);
    const r = await one(without);
    console.log(`-${p[0]}`.padEnd(15), r.status, kind(r), r.body);
    await new Promise((s) => setTimeout(s, 200));
  }
})();
