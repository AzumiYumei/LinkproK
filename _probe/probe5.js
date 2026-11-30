const fs = require('fs');
const html = fs.readFileSync('middle.html', 'utf8');
const m = html.match(/window\.__PRELOAD_DATA__ = (\{.*?\});\n/s);
const data = JSON.parse(m[1]);
console.log('id', data.id, 'code', data.code, 'web_sign', data.web_sign, 'ip', data.ip);
(async () => {
  const r = await fetch('https://website.kalostv.com/share/click', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': data.ua,
      referer: 'https://website.kalostv.com/share/middle/' + data.code,
      origin: 'https://website.kalostv.com',
    },
    body: JSON.stringify({ code: data.id, web_sign: data.web_sign, ua: data.ua, ip: data.ip, FCP: '{}' }),
  });
  console.log(r.status);
  console.log([...r.headers].map(([k, v]) => k + ': ' + v).join('\n'));
  console.log(await r.text());
})();
