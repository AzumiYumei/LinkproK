const net = require('../src/net');
const fs = require('fs');
(async () => {
  const UA = 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7233) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  const r = await net.request({
    url: 'https://website.kalostv.com/share/middle/ymggtfac3f10uk0cuoix31j4?campaign=%7Brlt/2310219%7D',
    headers: { 'user-agent': UA },
  });
  fs.writeFileSync(__dirname + '/middle2.html', r.body);
  console.log(r.status, r.body.length);
  const scripts = [...r.body.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
  console.log(scripts);
  const inl = [...r.body.matchAll(/jump_info|share\/click|land_page_event|web_sign/g)].map((m) => m[0]);
  console.log([...new Set(inl)]);
})();
