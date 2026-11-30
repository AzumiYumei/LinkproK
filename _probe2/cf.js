'use strict';
// Measure: how often does the CF layer answer "Error from cloudfront" on the
// self-declared-IP S2S surface, and does an immediate retry recover it?
const net = require('../src/net');

const proxy = net.parseProxy('http://127.0.0.1:7897');
const UA = 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/3.0 TV Safari/537.36';
const Q = 'af_xp=social&pid=Social_tiktok_linkpro_10448&c=linkpro-tk%7Bzshi_2267339%7D&deep_link_value=home_2267339_0_0_&af_dp=playletszyhw%3A%2F%2F&af_sub1=MARK&af_viewthrough_lookback=24h&af_ip=24.16.44.190&af_ua=UA&af_xplatform=true&af_xplatform_vt_lookback=72h&af_source_platform=tizen&af_source_device_category=tv';

const url1 = (m) => 'https://impressions.onelink.me/ch/9hSQ?' + Q.replace('MARK', m).replace('UA', encodeURIComponent(UA));

(async () => {
  const tally = { miss: 0, cfError: 0, other: 0 };
  const samples = [];
  for (let i = 0; i < 12; i++) {
    const r = await net.request({ url: url1('cf-' + Date.now().toString(36) + '-' + i), proxy, timeout: 20000, follow: false, headers: { 'user-agent': UA, accept: '*/*' } });
    const cache = (r.headers['x-cache'] || '').toLowerCase();
    const kind = /error from cloudfront/.test(cache) ? 'cfError' : /miss/.test(cache) ? 'miss' : 'other';
    tally[kind]++;
    samples.push({ i, status: r.status, cache, body: (r.body || '').trim().slice(0, 6), pop: r.headers['x-amz-cf-pop'] || '' });
    await new Promise((s) => setTimeout(s, 250));
  }
  console.log(JSON.stringify(tally));
  console.log(JSON.stringify(samples.slice(-6)));
  console.log('full header set of a cfError:');
  for (let i = 0; i < 12; i++) {
    const r = await net.request({ url: url1('cf2-' + Date.now().toString(36) + '-' + i), proxy, timeout: 20000, follow: false, headers: { 'user-agent': UA, accept: '*/*' } });
    if (/error from cloudfront/i.test(r.headers['x-cache'] || '')) {
      console.log(JSON.stringify(r.headers, null, 2));
      break;
    }
  }
})();
