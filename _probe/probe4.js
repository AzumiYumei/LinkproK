const UA = 'Mozilla/5.0 (Linux; Android 12; AFTC_R5 Build/QT) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/111.0.0.0 Safari/537.36';
const GAID = '38400000-8cf0-11bd-b23e-10b96e40000d';

async function probe(name, u, opts = {}) {
  try {
    const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 20000);
    const r = await fetch(u, { redirect: 'manual', headers: { 'user-agent': opts.ua || UA, ...(opts.headers || {}) }, signal: ac.signal, method: opts.method || 'GET', body: opts.body });
    clearTimeout(to);
    const loc = r.headers.get('location') || '';
    const ct = r.headers.get('content-type') || '';
    let body = '';
    if (!loc) body = (await r.text()).slice(0, 200).replace(/\s+/g, ' ');
    console.log(`[${name}] ${r.status} ct=${ct} loc=${loc}`);
    if (body) console.log('   body:', body);
  } catch (e) { console.log('ERR', name, e.message); }
}

const Q = `?af_channel=ctv&af_siteid=moboimp&c=ctv_vta&af_ad_id=ad1&gps_adid=${GAID}&af_impression=true`;

(async () => {
  await probe('impressions.onelink', 'https://impressions.onelink.me/r6TI' + Q);
  await probe('impressions.onelink noflag', 'https://impressions.onelink.me/r6TI' + Q.replace('&af_impression=true', ''));
  await probe('app.appsflyer impression', 'https://app.appsflyer.com/impression/com.kwshortvideo.kalostv' + Q);
  await probe('onelink af_impression', 'https://kalostvotv.onelink.me/r6TI' + Q);
  await probe('onelink VTA lookback', `https://kalostvotv.onelink.me/r6TI?af_impression=true&af_viewthrough_lookback=7d&gps_adid=${GAID}&c=vta`);
  // does mobo pass query params to rollershort?
  await probe('mobo d with subs', 'https://go.moboboost.com/d/12111254431?sub1=x&c=hello&af_siteid=zz');
  // rollershort jump direct with query
  await probe('rollershort jump q', 'https://short.rollershort.com/api/short/jump/6b039078dd92d?sub1=x&c=hello');
})();
