const net = require('../src/net');
const { makeDevice } = require('../src/device');
const { mediaParams, tranidOf } = require('../src/attribution');
const proxy = net.parseProxy('http://127.0.0.1:7897');
const d = makeDevice({ kind: 'ctv' });

async function go(name, q) {
  const r = await net.request({ url: 'https://kalostvotv.onelink.me/r6TI?' + q, proxy, headers: { 'user-agent': d.ua }, follow: false });
  const loc = r.headers.location || '';
  const m = r.body.match(/var store_link = '([^']+)'/);
  const store = loc || (m ? m[1].replace(/\\u003D/g, '=').replace(/\\u0026/g, '&') : '');
  console.log(`[${name}] ${r.status} tranid=${tranidOf(decodeURIComponent(store)) || '-'} store=${store.slice(0, 120)}`);
  const ref = r.body.match(/var referrer = '([^']+)'/);
  if (ref) console.log('   referrer:', decodeURIComponent(ref[1]).slice(0, 200));
}

(async () => {
  await go('full media (no skip)', mediaParams(d));
  await go('full media + skip', mediaParams(d) + '&af_skip_verification=1');
  await go('full media + ss_ui', mediaParams(d) + '&af_ss_ui=true');
  await go('full media + ss_ui + skip', mediaParams(d) + '&af_ss_ui=true&af_skip_verification=1');
  await go('full media + force', mediaParams(d) + '&af_force_redirect=true');
})();
