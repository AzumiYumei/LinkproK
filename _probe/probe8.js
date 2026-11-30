const paths = ['i', 'imp', 'impression', 'impressions', 'px', 'pixel', 'v', 'view', 't', 'track', 'api/imp', 'api/impression'];
const ua = 'Mozilla/5.0 (Linux; Android 11; SHIELD Android TV Build/RQ1A.210105.003) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/111.0.0.0 Safari/537.36';
(async () => {
  for (const p of paths) {
    for (const suffix of ['/12111254431', '/12111254431?gps_adid=8b1f0f1e-2a34-4a55-9c1b-3b0e4d5a6f70']) {
      const u = 'https://go.moboboost.com/' + p + suffix;
      try {
        const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 12000);
        const r = await fetch(u, { redirect: 'manual', headers: { 'user-agent': ua }, signal: ac.signal });
        clearTimeout(to);
        console.log(r.status, u, '|', (r.headers.get('location') || (await r.text()).slice(0, 80)).replace(/\s+/g, ' '));
      } catch (e) { console.log('ERR', u, e.message); }
    }
  }
})();
