const net = require('../src/net');
const proxy = net.parseProxy('http://127.0.0.1:7897');
const UA = 'Mozilla/5.0 (Linux; Android 12; Pixel 6 Build/SD1A.210817.036) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/111.0.0.0 Mobile Safari/537.36';

async function load() {
  const r = await net.request({ url: 'https://website.kalostv.com/share/middle/ymggtfac3f10uk0cuoix31j4?campaign=%7Brlt/2310219%7D', proxy, headers: { 'user-agent': UA } });
  const m = r.body.match(/window\.__PRELOAD_DATA__ = (\{.*?\});\n/s);
  return { r, data: m && JSON.parse(m[1]) };
}

(async () => {
  const a = await load();
  console.log('load1', a.r.status, 'ip', a.data && a.data.ip, 'web_sign', a.data && a.data.web_sign && a.data.web_sign.slice(0, 12));
  const b = await load();
  console.log('load2', b.r.status, 'ip', b.data && b.data.ip, 'same web_sign?', a.data && b.data && a.data.web_sign === b.data.web_sign);

  // 1) use load1's sign, correct ip
  let s = a.data;
  let res = await net.request({
    url: 'https://website.kalostv.com/share/click', proxy, method: 'POST',
    headers: { 'user-agent': UA, origin: 'https://website.kalostv.com', referer: 'https://website.kalostv.com/share/middle/' + s.code },
    body: JSON.stringify({ code: s.id, web_sign: s.web_sign, ua: UA, ip: s.ip }),
  });
  console.log('click with own sign ->', res.status, res.body.slice(0, 120));

  // 2) same sign reused immediately
  res = await net.request({
    url: 'https://website.kalostv.com/share/click', proxy, method: 'POST',
    headers: { 'user-agent': UA, origin: 'https://website.kalostv.com', referer: 'https://website.kalostv.com/share/middle/' + s.code },
    body: JSON.stringify({ code: s.id, web_sign: s.web_sign, ua: UA, ip: s.ip }),
  });
  console.log('click reuse sign ->', res.status, res.body.slice(0, 120));

  // 3) wrong ip
  res = await net.request({
    url: 'https://website.kalostv.com/share/click', proxy, method: 'POST',
    headers: { 'user-agent': UA, origin: 'https://website.kalostv.com' },
    body: JSON.stringify({ code: s.id, web_sign: s.web_sign, ua: UA, ip: '1.2.3.4' }),
  });
  console.log('click wrong ip ->', res.status, res.body.slice(0, 120));

  // 4) wrong ua
  res = await net.request({
    url: 'https://website.kalostv.com/share/click', proxy, method: 'POST',
    headers: { 'user-agent': UA, origin: 'https://website.kalostv.com' },
    body: JSON.stringify({ code: s.id, web_sign: s.web_sign, ua: 'Mozilla/5.0 (X11)', ip: s.ip }),
  });
  console.log('click wrong ua ->', res.status, res.body.slice(0, 120));

  // 5) land_page_event
  res = await net.request({
    url: 'https://website.kalostv.com/land_page_event', proxy, method: 'POST',
    headers: { 'user-agent': UA, origin: 'https://website.kalostv.com' },
    body: JSON.stringify({ event_name: 'ViewContent', ua: UA, middle_page_url: 'https://website.kalostv.com/share/middle/' + s.code, web_sign: s.web_sign, stay_duration: 4200, fbp: 'fb.1.1700000000000.123' }),
  });
  console.log('land_page_event ->', res.status, res.body.slice(0, 120));
})();
