const net = require('../src/net');
const proxy = net.parseProxy('http://127.0.0.1:7897');
(async () => {
  const r = await net.request({ url: 'https://website.kalostv.com/share/middle/ymggtfac3f10uk0cuoix31j4?campaign=%7Brlt/2310219%7D', proxy, headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 Chrome/111 Safari/537.36' } });
  console.log('status', r.status);
  const m = r.body.match(/"ip":"([^"]+)"/);
  console.log('ip field =', m && m[1]);
  console.log('ua field =', (r.body.match(/"ua":"([^"]{0,40})/) || [])[1]);
  console.log('has preload', r.body.includes('__PRELOAD_DATA__'));
})();
