const UA = 'Mozilla/5.0 (Linux; Android 12; AFTC_R5 Build/QT) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/111.0.0.0 Safari/537.36';
async function g(name, u, ua = UA, opts = {}) {
  try {
    const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 15000);
    const r = await fetch(u, { method: opts.method || 'GET', redirect: 'manual', headers: { 'user-agent': ua, ...(opts.headers || {}) }, signal: ac.signal, body: opts.body });
    clearTimeout(to);
    const loc = r.headers.get('location') || '';
    const t = loc ? '' : (await r.text()).slice(0, 120).replace(/\s+/g, ' ');
    console.log(`[${name}] ${r.status} ${loc || t}`);
  } catch (e) { console.log(`[${name}] ERR ${e.message}`); }
}
const I = 'https://impressions.onelink.me/r6TI';
(async () => {
  await g('empty', I);
  await g('imp noeq', I + '?af_impression');
  await g('imp=1', I + '?af_impression=1');
  await g('pid only + imp', I + '?af_impression=true&pid=foo');
  await g('opt headers af_ua param', I + '?af_impression=true&af_ua=' + encodeURIComponent(UA) + '&gps_adid=38400000-8cf0-11bd-b23e-10b96e40000d');
  await g('json accept', I + '?af_impression=true', UA, { headers: { accept: 'application/json' } });
  await g('options', I, UA, { method: 'OPTIONS' });
  await g('long params', I + '?af_impression=true&af_siteid=' + 'x'.repeat(200) + '&c=' + 'y'.repeat(200));
  // rollershort repeatability
  for (let i = 1; i <= 3; i++) await g('rollershort ' + i, 'https://short.rollershort.com/api/short/jump/6b039078dd92d');
  // moboboost repeatability
  for (let i = 1; i <= 3; i++) await g('mobo ' + i, 'https://go.moboboost.com/d/12111254431');
})();
