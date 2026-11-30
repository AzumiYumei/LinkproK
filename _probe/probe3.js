const UAS = {
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  desktop: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  androidtv: 'Mozilla/5.0 (Linux; Android 11; SHIELD Android TV Build/RQ1A.210105.003) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/111.0.0.0 Safari/537.36',
  tizen: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) 76.0.3809.146/6.0 TV Safari/537.36',
};

async function probe(name, u, ua, extraHeaders = {}) {
  try {
    const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 15000);
    const r = await fetch(u, { redirect: 'manual', headers: { 'user-agent': ua, ...extraHeaders }, signal: ac.signal });
    clearTimeout(to);
    const loc = r.headers.get('location') || '';
    const ct = r.headers.get('content-type') || '';
    let body = '';
    if (!loc) body = (await r.text()).slice(0, 200).replace(/\s+/g, ' ');
    console.log(`[${name}] ${r.status} ct=${ct} ${loc || body}`);
  } catch (e) { console.log('ERR', name, e.message); }
}

(async () => {
  const OL = 'https://kalostvotv.onelink.me/r6TI';
  for (const [k, ua] of Object.entries(UAS)) {
    await probe('onelink plain ' + k, OL, ua);
    await probe('onelink imp ' + k, OL + '?af_impression=true&c=imp', ua);
  }
  await probe('onelink imp + gps_adid', OL + '?af_impression=true&c=imp&gps_adid=abc-def', UAS.android);
  await probe('onelink with af_dp', OL + '?af_impression=true&af_dp=kalostv%3A%2F%2Fkalostv_main', UAS.android);
  // moboboost d with UAs
  for (const [k, ua] of Object.entries(UAS)) {
    await probe('mobo d ' + k, 'https://go.moboboost.com/d/12111254431', ua);
  }
})();
