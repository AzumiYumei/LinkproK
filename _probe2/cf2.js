'use strict';
// Which factor produces "Error from cloudfront"? path shape (/ch vs /), template, or egress?
const net = require('../src/net');

const UA = 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/3.0 TV Safari/537.36';
const Q = 'af_xp=social&pid=Social_tiktok_linkpro_10448&c=linkpro-tk%7Bzshi_2267339%7D&deep_link_value=home_2267339_0_0_&af_dp=playletszyhw%3A%2F%2F&af_sub1=MK&af_viewthrough_lookback=24h&af_ip=24.16.44.190&af_ua=' + encodeURIComponent(UA) + '&af_xplatform=true&af_xplatform_vt_lookback=72h&af_source_platform=tizen&af_source_device_category=tv';

async function probe(proxy, host, path) {
  const url = `https://${host}/${path}?` + Q.replace('MK', 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
  const r = await net.request({ url, proxy, timeout: 20000, follow: false, headers: { 'user-agent': UA, accept: '*/*' } });
  return { status: r.status, cache: (r.headers['x-cache'] || '-').toLowerCase(), pop: r.headers['x-amz-cf-pop'] || '-', body: (r.body || '').trim().slice(0, 6) };
}

(async () => {
  const proxy = net.parseProxy('http://127.0.0.1:7897');
  const combos = [
    ['proxy', 'impressions.onelink.me', 'ch/9hSQ'],
    ['proxy', 'impressions.onelink.me', '9hSQ'],
    ['proxy', 'impressions.onelink.me', 'ch/r6TI'],
    ['proxy', 'impressions.onelink.me', 'r6TI'],
    ['direct', 'impressions.onelink.me', 'ch/9hSQ'],
    ['direct', 'impressions.onelink.me', '9hSQ'],
  ];
  for (const [eg, host, path] of combos) {
    const out = [];
    for (let i = 0; i < 5; i++) {
      try {
        out.push(await probe(eg === 'direct' ? null : proxy, host, path));
      } catch (e) {
        out.push({ err: e.message.slice(0, 30) });
      }
      await new Promise((s) => setTimeout(s, 200));
    }
    const cf = out.filter((x) => /error/.test(x.cache || '')).length;
    const miss = out.filter((x) => /miss/.test(x.cache || '')).length;
    console.log(`${eg.padEnd(6)} ${path.padEnd(10)} cfErr=${cf} miss=${miss} pops=${[...new Set(out.map((x) => x.pop))].join(',')} bodies=${[...new Set(out.map((x) => x.body))].join('|')}`);
  }
})();
