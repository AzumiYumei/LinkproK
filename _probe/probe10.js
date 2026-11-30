const CTV = 'Mozilla/5.0 (Linux; Android 12; AFTC_R5 Build/QT) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/111.0.0.0 Safari/537.36';
const I = 'https://impressions.onelink.me/r6TI';
const G = '123e4567-e89b-42d3-a456-426614174000';
async function g(name, u, opts = {}) {
  try {
    const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 15000);
    const r = await fetch(u, { redirect: 'manual', headers: { 'user-agent': opts.ua || CTV }, signal: ac.signal });
    clearTimeout(to);
    console.log(`[${name}] ${r.status} ${(r.headers.get('location') || (await r.text()).slice(0, 80)).replace(/\s+/g, ' ')}`);
  } catch (e) { console.log(`[${name}] ERR ${e.message}`); }
}
(async () => {
  await g('siteid only', I + '?af_impression=true&af_siteid=12111254431');
  await g('no siteid', I + '?af_impression=true&c=camp');
  await g('braces unencoded', I + '?af_impression=true&c={rlt/2310219}');
  await g('braces encoded', I + '?af_impression=true&c=%7Brlt/2310219%7D');
  await g('lookback 30d', I + `?af_impression=true&gps_adid=${G}&af_viewthrough_lookback=30d`);
  await g('lookback bogus', I + `?af_impression=true&gps_adid=${G}&af_viewthrough_lookback=zzz`);
  await g('bogus params', I + '?af_impression=true&food=bar&gps_adid=' + G);
  await g('af_force_redirect click', 'https://kalostvotv.onelink.me/r6TI?af_force_redirect=true&c=x&af_dp=kalostv%3A%2F%2Fkalostv_main');
  await g('skip universal', 'https://kalostvotv.onelink.me/r6TI?af_skip_verification=1&c=x');
  // desktop UA on click
  await g('click desktop', 'https://kalostvotv.onelink.me/r6TI?c=x', { ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131' });
  // trailing slash /alt host
  await g('impressions alt /impression path', 'https://impressions.onelink.me/r6TI/impression?af_impression=true');
  await g('onelink imp on impress domain lowercase', I.toLowerCase() + '?af_impression=true');
})();
