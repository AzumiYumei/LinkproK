const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const CTVUA = 'Mozilla/5.0 (Linux; Android 12; AFTC_R5 Build/QT) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/111.0.0.0 Safari/537.36';
const tests = [
  ['full params', 'https://kalostvotv.onelink.me/r6TI?c=kalos_mobo&af_channel=moboboost&af_siteid=12111254431&af_sub1=subone&af_adset=set1&af_ad=ad1&af_click_lookback=7d&af_viewthrough_lookback=7d&af_impression=true', UA],
  ['gps_adid', 'https://kalostvotv.onelink.me/r6TI?c=bot&gps_adid=38400000-8cf0-11bd-b23e-10b96e40000d&af_impression=true', UA],
  ['imp only ctv ua', 'https://kalostvotv.onelink.me/r6TI?af_impression=true&c=ctv&gps_adid=38400000-8cf0-11bd-b23e-10b96e40000d', CTVUA],
  ['retarget', 'https://kalostvotv.onelink.me/r6TI?is_retargeting=true&c=rt&af_channel=ch', UA],
];
(async () => {
  for (const [name, u, ua] of tests) {
    try {
      const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 15000);
      const r = await fetch(u, { redirect: 'manual', headers: { 'user-agent': ua }, signal: ac.signal });
      clearTimeout(to);
      const loc = r.headers.get('location') || '';
      let body = '';
      if (!loc) body = (await r.text()).slice(0, 400).replace(/\s+/g, ' ');
      console.log(`[${name}]`, r.status, loc || body);
      const ref = loc ? decodeURIComponent((loc.match(/referrer=([^&]*)/) || [])[1] || '') : '';
      if (ref) {
        console.log('  referrer raw:', ref);
        const t = (ref.match(/af_tranid=([^&]*)/) || [])[1];
        if (t) console.log('  tranid decoded:', Buffer.from(decodeURIComponent(t), 'base64').toString());
      }
    } catch (e) { console.log('ERR', name, e.message); }
  }
})();
