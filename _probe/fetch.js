const fs = require('fs');
const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const url = process.argv[2];
(async () => {
  const r = await fetch(url, { headers: { 'user-agent': UA } });
  const t = await r.text();
  fs.writeFileSync(process.argv[3] || 'C:/temp_page.html', t);
  console.log('status', r.status, 'len', t.length);
  const js = [...t.matchAll(/src="([^"]+\.js[^"]*)"/g)].map((x) => x[1]);
  console.log(js.join('\n'));
})();
