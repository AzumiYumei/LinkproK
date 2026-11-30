const net = require('../src/net');
const { makeDevice } = require('../src/device');
const { mediaParams, tranidOf } = require('../src/attribution');
const { execFileSync } = require('child_process');
const proxy = net.parseProxy('http://127.0.0.1:7897');
const sh = (c) => execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 120000 });
const GAID = '7599fcf0-3c9c-484a-9d27-77911df5bce6';

(async () => {
  sh('pm uninstall com.kwshortvideo.kalostv');
  await new Promise((r) => setTimeout(r, 3000));
  const d = makeDevice({ kind: 'handset' });
  d.gaid = GAID;
  const r = await net.request({
    url: 'https://kalostvotv.onelink.me/r6TI?' + mediaParams(d) + '&af_skip_verification=1',
    proxy, timeout: 20000, headers: { 'user-agent': d.ua }, follow: false,
  });
  const store = (r.headers.location || (r.body.match(/var store_link = '([^']+)'/) || [])[1] || '')
    .replace(/\\u003D/g, '=').replace(/\\u0026/g, '&');
  console.log('click', r.status, 'tranid', tranidOf(store));
  sh(`am start -a android.intent.action.VIEW -d "${store}" -p com.android.vending`);
  console.log('opened store');
})();
