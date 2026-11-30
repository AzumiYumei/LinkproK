const net = require('../src/net');
const proxy = net.parseProxy('http://127.0.0.1:7897');
const UA = 'Mozilla/5.0 (Linux; Android 12; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
(async () => {
  const q = new URLSearchParams({
    af_channel: 'moboboost', af_siteid: '12111254431', c: '{rlt/2310219}', gps_adid: '123e4567-e89b-42d3-a456-426614174000',
    af_dp: 'kalostv://kalostv_main', af_skip_verification: '1',
  }).toString();
  const r = await net.request({ url: 'https://kalostvotv.onelink.me/r6TI?' + q, proxy, headers: { 'user-agent': UA }, follow: false });
  console.log(r.status, r.body.length);
  const m = r.body.match(/market:\/\/[^"'\s\\]+/g);
  console.log('market urls:', m);
  const i = r.body.indexOf('market:');
  if (i > 0) console.log(r.body.slice(Math.max(0, i - 600), i + 600));
})();
