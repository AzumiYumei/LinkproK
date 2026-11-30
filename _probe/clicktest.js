const net = require('../src/net');
const { makeDevice } = require('../src/device');
const { mediaParams } = require('../src/attribution');
const proxy = net.parseProxy('http://127.0.0.1:7897');
const d = makeDevice({ kind: 'ctv' });
const H = { 'user-agent': d.ua, accept: '*/*' };

async function go(name, q, headers = H) {
  const u = 'https://kalostvotv.onelink.me/r6TI?' + q;
  const r = await net.request({ url: u, proxy, headers, follow: false });
  console.log(`[${name}] ${r.status} ${(r.headers.location || '').slice(0, 90)}`);
}

(async () => {
  await go('skip only', 'af_skip_verification=1&c=x');
  await go('skip + gps', 'af_skip_verification=1&c=x&gps_adid=' + d.gaid);
  await go('skip + gps + impulse', 'af_skip_verification=1&c=x&gps_adid=' + d.gaid + '&af_impression=true');
  await go('full media + skip', mediaParams(d) + '&af_skip_verification=1');
  await go('full media + skip + force', mediaParams(d) + '&af_skip_verification=1&af_force_redirect=true');
  await go('minimal + force', 'c=x&af_force_redirect=true');
  await go('media minus af_ip', mediaParams(d).replace(/af_ip=[^&]*&/, '') + '&af_skip_verification=1');
  await go('media minus af_ua', mediaParams(d).replace(/af_ua=[^&]*&/, '') + '&af_skip_verification=1');
  await go('media minus tz', mediaParams(d).replace(/af_tz=[^&]*&?/, '') + '&af_skip_verification=1');
  await go('media minus ip/ua/tz', mediaParams(d).replace(/af_ip=[^&]*&/, '').replace(/af_ua=[^&]*&/, '').replace(/af_tz=[^&]*&?/, '') + '&af_skip_verification=1');
})();
