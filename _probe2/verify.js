'use strict';
/**
 * Verify ONE compliant impression against the live phone, hint-free:
 *   uninstall -> official-shaped GAID reset -> single S2S impression (no GAID)
 *   -> plain organic Play install -> launch -> read AF verdict.
 *
 * usage: node _probe2/verify.js <path|ch> [af_ip] [uaKind]
 */
const net = require('../src/net');
const runner = require('../src/deviceRunner');
const { uuidV4 } = require('../src/device');
const { execFileSync } = require('child_process');

const MODE = process.argv[2] || 'plain';
const AF_IP = process.argv[3] || null;
const UA_KIND = process.argv[4] || 'tizen';
const PROXY = 'http://127.0.0.1:7897';
const PKG = 'com.zyhwplatform.shortplay';

const UAS = {
  tizen: 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/3.0 TV Safari/537.36',
  phone: 'Mozilla/5.0 (Linux; Android 8.1.0; Redmi 5 Plus Build/OPM1.171019.019) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36',
};
const UA = UAS[UA_KIND];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (c) => {
  try {
    return execFileSync('adb', ['-s', 'fe4adece0904', 'shell', c], { encoding: 'utf8', timeout: 120000 }).trim();
  } catch {
    return '';
  }
};

function verdict() {
  const raw = sh(`su -c ${JSON.stringify(`cat /data/data/${PKG}/shared_prefs/appsflyer-data.xml`)}`);
  const m = raw.match(/attributionId">([^<]+)</);
  if (!m) return { empty: true, tail: raw.slice(0, 120) };
  return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
}

(async () => {
  const proxy = net.parseProxy(PROXY);
  const marker = `lv-${MODE}-${Date.now().toString(36)}`;
  const clickid = uuidV4();

  // 1. clean slate
  sh(`pm uninstall ${PKG}`);
  await sleep(2500);
  const prefs = '/data/data/com.google.android.gms/shared_prefs/adid_settings.xml';
  const oldGaid = (sh(`su -c ${JSON.stringify(`cat ${prefs}`)}`).match(/adid_key">([0-9a-f-]{36})</i) || [])[1] || null;
  const newGaid = uuidV4();
  if (oldGaid) sh(`su -c ${JSON.stringify(`sed -i s/${oldGaid}/${newGaid}/g /data/data/com.google.android.gms/databases/node.db ${prefs}`)}`);
  sh(`su -c ${JSON.stringify(`sed -i 's|<int name="adid_reset_count" value="[0-9]*"|<int name="adid_reset_count" value="99"|' ${prefs}`)}`);
  sh('am force-stop com.google.android.gms');
  sh('am force-stop com.android.vending');
  await sleep(1500);
  const gaidNow = (sh(`su -c ${JSON.stringify(`cat ${prefs}`)}`).match(/adid_key">([0-9a-f-]{36})</i) || [])[1] || null;
  console.log(`pkg uninstalled | gaid ${oldGaid} -> ${gaidNow} (${gaidNow !== oldGaid ? 'rotated' : 'NOT ROTATED'})`);

  // 2. the signal — af_ip is the receiver's own measured egress unless overridden
  const afIp = AF_IP || (await net.request({ url: 'https://api.ipify.org?format=json', proxy, timeout: 15000 })).body.match(/"ip":"([^"]+)"/)[1];
  const q = [
    ['af_xp', 'social'], ['pid', 'Social_tiktok_linkpro_10448'], ['c', 'linkpro-tk{zshi_2267339}'],
    ['deep_link_value', 'home_2267339_0_0_'], ['af_dp', 'playletszyhw://'], ['af_sub1', marker],
    ['af_viewthrough_lookback', '24h'], ['af_ip', afIp], ['af_ua', UA],
    ['af_xplatform', 'true'], ['af_xplatform_vt_lookback', '72h'],
    ['af_source_platform', 'tizen'], ['af_source_device_category', 'tv'], ['clickid', clickid],
  ].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  const url = `https://impressions.onelink.me/${MODE === 'ch' ? 'ch/' : ''}9hSQ?${q}`;
  const res = await net.request({ url, proxy, timeout: 20000, follow: false, headers: { 'user-agent': UA, accept: '*/*' } });
  console.log(`signal ${MODE} ${afIp} -> ${res.status} ${(res.headers['x-cache'] || '-')} ${JSON.stringify((res.body || '').trim())}`);
  console.log('marker', marker);
  if (res.status !== 200 || !/^ok$/i.test((res.body || '').trim())) return;

  // 3. plain organic install (no referrer), then first launch
  await sleep(8000);
  sh(`am start -a android.intent.action.VIEW -d "market://details?id=${PKG}" -p com.android.vending`);
  await sleep(9000);
  const t0 = Date.now();
  while (Date.now() - t0 < 300000) {
    if (sh(`pm list packages ${PKG}`).includes(PKG)) break;
    const xml = sh('uiautomator dump /sdcard/v.xml >/dev/null 2>&1; cat /sdcard/v.xml');
    const m = xml.match(/text="(安装|Install|更新|Update|继续|仍然安装|Install anyway)"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    if (m) sh(`input tap ${Math.round((+m[2] + +m[4]) / 2)} ${Math.round((+m[3] + +m[5]) / 2)}`);
    else {
      const ok = xml.match(/text="(打开|Open)"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
      if (ok) sh(`input tap ${Math.round((+ok[2] + +ok[4]) / 2)} ${Math.round((+ok[3] + +ok[5]) / 2)}`);
    }
    await sleep(4000);
  }
  if (!sh(`pm list packages ${PKG}`).includes(PKG)) return console.log('INSTALL FAILED');
  console.log(`installed in ${((Date.now() - t0) / 1000).toFixed(0)}s, launching`);
  sh(`monkey -p ${PKG} -c android.intent.category.LAUNCHER 1`);

  for (let i = 0; i < 10; i++) {
    await sleep(10000);
    const v = verdict();
    console.log(`  +${(i + 1) * 10}s`, JSON.stringify(v).slice(0, 220));
    if (!v.empty) {
      console.log('MARKER_MATCH', v.af_sub1 === marker);
      break;
    }
  }
})();
