const net = require('../src/net');
const proxy = net.parseProxy(process.env.TEST_PROXY || 'http://127.0.0.1:7897');
(async () => {
  let r = await net.request({ url: 'https://impressions.onelink.me/r6TI?af_impression=true&gps_adid=38400000-8cf0-11bd-b23e-10b96e40000d&c=nettest', proxy, headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 Chrome/111 Safari/537.36' } });
  console.log(r.status, r.body.slice(0, 60));
  r = await net.request({ url: 'https://kalostvotv.onelink.me/r6TI?c=x&af_skip_verification=1', proxy });
  console.log(r.status, r.headers.location);
  r = await net.request({ url: 'https://short.rollershort.com/api/short/jump/6b039078dd92d', proxy, follow: true });
  console.log(r.status, r.redirects.length, r.url, r.body.length);
})();
