const net = require('../src/net');
const { makeDevice } = require('../src/device');
const { mediaParams, tranidOf } = require('../src/attribution');
const proxy = net.parseProxy('http://127.0.0.1:7897');
const UAS = {
  handset: 'Mozilla/5.0 (Linux; Android 13; Redmi Note 11 Build/TP1A.220624.014) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  androidtv: 'Mozilla/5.0 (Linux; Android 11; SHIELD Android TV Build/RQ1A.210105.003) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/111.0.0.0 Safari/537.36',
  firetv: 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7233) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/96.0.4664.104 Safari/537.36',
  tizen: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) 76.0.3809.146/6.0 TV Safari/537.36',
  pixel: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
};
const d = makeDevice({ kind: 'ctv' });

async function go(name, ua, q) {
  const r = await net.request({ url: 'https://kalostvotv.onelink.me/r6TI?' + q, proxy, headers: { 'user-agent': ua }, follow: false });
  const loc = r.headers.location || '';
  const m = r.body.match(/var store_link = '([^']+)'/);
  const store = loc || (m ? m[1].replace(/\\u003D/g, '=').replace(/\\u0026/g, '&') : '');
  const t = tranidOf(decodeURIComponent(store));
  console.log(`[${name}] ${r.status} tranid=${t || '-'} -> ${store.slice(0, 100)}`);
}

(async () => {
  const noDp = mediaParams(d).split('&').filter((kv) => !kv.startsWith('af_dp=')).join('&');
  for (const [k, ua] of Object.entries(UAS)) await go(`nodp ${k}`, ua, noDp);
  await go('nodp handset + skip', UAS.handset, noDp + '&af_skip_verification=1');
  await go('withdp handset', UAS.handset, mediaParams(d));
})();
