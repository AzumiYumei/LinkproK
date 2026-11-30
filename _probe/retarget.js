const net = require('../src/net');
const { makeDevice } = require('../src/device');
const { mediaParams, tranidOf } = require('../src/attribution');
const proxy = process.env.PROXY ? net.parseProxy(process.env.PROXY) : null;
const GAID = process.argv[2];

(async () => {
  const d = makeDevice({ kind: 'handset' });
  if (GAID) d.gaid = GAID;
  for (const variant of [
    ['retarget', mediaParams(d)],
    ['no-retarget', mediaParams(d).replace(/&?is_retargeting=true/, '').replace(/&?af_reengagement_window=30/, '')],
  ]) {
    const [name, q] = variant;
    const r = await net.request({
      url: 'https://kalostvotv.onelink.me/r6TI?' + q + '&af_skip_verification=1',
      proxy, timeout: 20000, headers: { 'user-agent': d.ua }, follow: false,
    });
    const store = r.headers.location || (r.body.match(/var store_link = '([^']+)'/) || [])[1] || '';
    console.log(name, r.status, tranidOf(store.replace(/\\u003D/g, '=').replace(/\\u0026/g, '&')));
    console.log('  ', store.slice(0, 140));
  }
})();
