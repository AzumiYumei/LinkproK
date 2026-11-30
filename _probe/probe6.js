const CTV = 'Mozilla/5.0 (Linux; Android 12; AFTC_R5 Build/QT) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/111.0.0.0 Safari/537.36';
const GAID = '38400000-8cf0-11bd-b23e-10b96e40000d';

async function t(name, u, ua = CTV, method = 'GET', body = null) {
  try {
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), 20000);
    const r = await fetch(u, {
      method,
      redirect: 'manual',
      headers: { 'user-agent': ua, ...(body ? { 'content-type': 'application/json' } : {}) },
      signal: ac.signal,
      body,
    });
    clearTimeout(to);
    const txt = (await r.text()).slice(0, 300).replace(/\s+/g, ' ');
    console.log(`[${name}] ${r.status} | ${txt} | loc=${r.headers.get('location') || ''}`);
  } catch (e) {
    console.log(`[${name}] ERR ${e.message}`);
  }
}

(async () => {
  const B = 'https://impressions.onelink.me/r6TI';
  await t('no params', B);
  await t('unknown onelink id', 'https://impressions.onelink.me/ZZZZZ?af_impression=true');
  await t('only af_impression', B + '?af_impression=true');
  await t('impression + gps_adid', B + `?af_impression=true&gps_adid=${GAID}`);
  await t('impression + bad gps_adid', B + '?af_impression=true&gps_adid=notauuid');
  await t('impression + idfa', B + '?af_impression=true&idfa=38400000-8cf0-11bd-b23e-10b96e40000d');
  await t('impression + idfv', B + '?af_impression=true&idfv=3840000A-8CF0-11BD-B23E-10B96E40000D');
  await t('impression + siteid+ad', B + '?af_impression=true&af_siteid=1&af_ad=2&af_channel=ctv&c=camp');
  await t('impression + vta lookback', B + '?af_impression=true&af_viewthrough_lookback=7d');
  await t('impression + vta lookback 1d', B + '?af_impression=true&af_viewthrough_lookback=1d');
  await t('impression + click lookback', B + '?af_impression=true&af_click_lookback=7d');
  await t('impression + is_retargeting', B + '?af_impression=true&is_retargeting=true');
  await t('impression + af_dp', B + '?af_impression=true&af_dp=kalostv%3A%2F%2Fkalostv_main');
  await t('POST impression', B + `?af_impression=true&gps_adid=${GAID}`, CTV, 'POST', '{}');
  // legacy endpoint
  await t('legacy app.appsflyer impression', 'https://app.appsflyer.com/impression/com.kwshortvideo.kalostv?af_impression=true&gps_adid=' + GAID);
  await t('legacy with pid', 'https://app.appsflyer.com/com.kwshortvideo.kalostv?pid=kalos_ctv&af_impression=true&gps_adid=' + GAID);
})();
