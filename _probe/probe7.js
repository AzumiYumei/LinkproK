const CTV_LIST = {
  roku: 'Mozilla/5.0 (Roku; 4800X) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/83.0.4103.122 Safari/537.36',
  firetv: 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7233) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/96.0.4664.104 Safari/537.36',
  androidtv: 'Mozilla/5.0 (Linux; Android 11; SHIELD Android TV Build/RQ1A.210105.003) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/111.0.0.0 Safari/537.36',
  tizen: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) 76.0.3809.146/6.0 TV Safari/537.36',
  webos: 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/68.0.3440.106 Safari/537.36 WebAppManager',
  appletv: 'Mozilla/5.0 (Linux; Android 9; BRAVIA 4K GB ATV3 Build/PTT1.190515.001.S38) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/96.0.4664.104 Safari/537.36',
};
const GAID = '8b1f0f1e-2a34-4a55-9c1b-3b0e4d5a6f70';
const REAL = 'https://kalostvotv.onelink.me/r6TI';
const IMP = 'https://impressions.onelink.me/r6TI';

function build(base, extra) {
  const p = new URLSearchParams(extra);
  return base + '?' + p.toString();
}

async function t(name, u, ua) {
  try {
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), 20000);
    const r = await fetch(u, { redirect: 'manual', headers: { 'user-agent': ua }, signal: ac.signal });
    clearTimeout(to);
    const txt = (await r.text()).slice(0, 200).replace(/\s+/g, ' ');
    const loc = r.headers.get('location') || '';
    console.log(`[${name}] ${r.status} ${loc || txt}`);
    if (loc.includes('referrer=')) {
      const ref = decodeURIComponent(loc.split('referrer=')[1]);
      console.log('   referrer:', ref);
    }
  } catch (e) {
    console.log(`[${name}] ERR ${e.message}`);
  }
}

(async () => {
  // realistic param set as produced by the middle page + our media params
  const realistic = {
    pid: 'moboboost_int',
    af_channel: 'moboboost',
    af_siteid: '12111254431',
    c: '{rlt/2310219}',
    campaign: '{rlt/2310219}',
    af_ad: 'kalos_ctv_banner',
    deep_link_sub1: '16078',
    deep_link_sub2: '2310219',
    deep_link_sub3: '708759',
    deep_link_value: 'a3c-pJD2-Xysc-YcRa-TOYHFR-en23-1DIKR-CEM-d2s',
    deep_link_sub5: 'en',
    is_retargeting: 'true',
    af_reengagement_window: '30',
    af_inactivity_window: '7d',
    af_ss_ui: 'true',
    af_dp: 'kalostv://kalostv_main',
    af_impression: 'true',
    gps_adid: GAID,
    af_viewthrough_lookback: '7d',
  };
  await t('onelink click realistic', build(REAL, { ...realistic, af_impression: 'false' }), CTV_LIST.androidtv);
  for (const [k, ua] of Object.entries(CTV_LIST)) {
    await t('impression ' + k, build(IMP, realistic), ua);
  }
  // also impression on the real onelink host
  await t('impression realhost', build(REAL, realistic), CTV_LIST.firetv);
  // apk sources
  for (const u of [
    'https://d.apkpure.com/b/APK/com.kwshortvideo.kalostv?version=latest',
    'https://play.google.com/store/apps/details?id=com.kwshortvideo.kalostv&hl=en',
  ]) {
    await t('apk ' + new URL(u).host, u, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
  }
})();
