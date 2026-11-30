const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const paths = [
  'https://go.moboboost.com/i/12111254431',
  'https://go.moboboost.com/imp/12111254431',
  'https://go.moboboost.com/impression/12111254431',
  'https://go.moboboost.com/d/12111254431?sub1=test',
  'https://kalostvotv.onelink.me/r6TI?af_impression=true',
  'https://kalostvotv.onelink.me/r6TI?af_channel=mobo&c=bot1&af_siteid=mobo&is_retargeting=true',
];
(async () => {
  for (const u of paths) {
    try {
      const ac = new AbortController();
      const to = setTimeout(() => ac.abort(), 15000);
      const r = await fetch(u, { redirect: 'manual', headers: { 'user-agent': UA }, signal: ac.signal });
      clearTimeout(to);
      let loc = r.headers.get('location') || '';
      let body = '';
      if (!loc) body = (await r.text()).slice(0, 300).replace(/\s+/g, ' ');
      console.log(r.status, u, '=>', loc || body);
    } catch (e) { console.log('ERR', u, e.message); }
  }
})();
