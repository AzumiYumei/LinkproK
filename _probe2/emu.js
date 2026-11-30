'use strict';
/**
 * MuMu closed-loop verify: uninstall -> GAID rotate -> one S2S impression (no GAID)
 * -> organic Play install -> launch -> read AF verdict. Prints the verdict, not just the marker.
 * usage: node _probe2/emu.js <plain|ch> [af_ip] [install|apk]
 */
const net = require('../src/net');
const { uuidV4 } = require('../src/device');
const { execFileSync } = require('child_process');

const SERIAL = '127.0.0.1:16384';
const MODE = process.argv[2] || 'plain';
const AF_IP = process.argv[3] && process.argv[3] !== '-' ? process.argv[3] : null;
const HOW = process.argv[4] || 'install';
const PKG = 'com.zyhwplatform.shortplay';
const PROXY = process.env.SIGNAL_PROXY || 'http://127.0.0.1:17890'; // HK exit, same as device
const PROXY_PORT = 8899; // device global proxy -> tap -> host 17890 (HK)
const UA = 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/3.0 TV Safari/537.36';
const APK_DIR = 'D:/project/ASeries/AttributionLab/Common/FlickReels/reports/CVC-R-003-flickreels-template-hk-us105-play-20261128/CTV';
const APKS = ['old-1-split_config.arm64_v8a.apk', 'old-2-split_config.xxhdpi.apk', 'old-0-base.apk'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (c, t = 180000) => {
  try {
    return execFileSync('adb', ['-s', SERIAL, 'shell', c], { encoding: 'utf8', timeout: t, maxBuffer: 64 << 20 }).trim();
  } catch {
    return '';
  }
};
const raw = (c) => {
  try {
    return execFileSync('adb', ['-s', SERIAL, 'shell', `su -c ${JSON.stringify(c)}`], { encoding: 'utf8', timeout: 120000, maxBuffer: 64 << 20 }).trim();
  } catch {
    return '';
  }
};

const PREFS = '/data/data/com.google.android.gms/shared_prefs/adid_settings.xml';
function verdict() {
  const x = raw(`cat /data/data/${PKG}/shared_prefs/appsflyer-data.xml`);
  const m = x.match(/attributionId">([^<]+)</);
  if (!m) return { _empty: true };
  try {
    return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
  } catch {
    return { _raw: m[1].slice(0, 200) };
  }
}

(async () => {
  const proxy = net.parseProxy(PROXY);
  const marker = `emu-${MODE}-${Date.now().toString(36)}`;
  const clickid = uuidV4();

  // -- uninstall + provider reset
  sh(`am force-stop ${PKG}`);
  sh(`pm uninstall ${PKG}`);
  await sleep(2000);
  const before = (raw(`cat ${PREFS}`).match(/adid_key">([0-9a-f-]{36})</i) || [])[1] || null;
  const gaid = uuidV4();
  if (before) raw(`sed -i s/${before}/${gaid}/g /data/data/com.google.android.gms/databases/node.db ${PREFS}`);
  raw(`sed -i 's|<string name="adid_key">[^<]*</string>|<string name="adid_key">${gaid}</string>|' ${PREFS}`);
  sh('am force-stop com.google.android.gms');
  sh('am force-stop com.android.vending');
  await sleep(1500);
  const after = (raw(`cat ${PREFS}`).match(/adid_key">([0-9a-f-]{36})</i) || [])[1] || null;
  console.log(`reset ${before} -> ${after} rotated=${after !== before}`);

  // -- signal
  // default: the receiver's own measured egress (this is what AF compares against).
  // NOTE: `curl` in the adb shell ignores the global proxy; the APP honours it.
  // So the install's real exit is the proxy exit, measured explicitly with -x.
  const viaProxy = AF_IP === 'proxy' || !AF_IP;
  const afIp = (AF_IP && AF_IP !== 'proxy')
    ? AF_IP
    : await (async () => {
      for (let i = 0; i < 4; i++) {
        const ip = sh(`curl -sS -m 15 -x http://10.0.2.2:${PROXY_PORT} https://ifconfig.me/ip`, 40000).trim();
        if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip;
        await sleep(1500);
      }
      throw new Error('could not measure device egress');
    })();
  const q = [
    ['af_xp', 'social'], ['pid', 'Social_tiktok_linkpro_10448'], ['c', 'linkpro-tk{zshi_2267339}'],
    ['deep_link_value', 'home_2267339_0_0_'], ['af_dp', 'playletszyhw://'], ['af_sub1', marker],
    ['af_viewthrough_lookback', '24h'], ['af_ip', afIp], ['af_ua', UA],
    ['af_xplatform', 'true'], ['af_xplatform_vt_lookback', '72h'],
    ['af_source_platform', 'tizen'], ['af_source_device_category', 'tv'],
    ['clickid', clickid],
  ].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  const url = `https://impressions.onelink.me/${MODE === 'ch' ? 'ch/' : ''}9hSQ?${q}`;
  const res = await net.request({ url, proxy, timeout: 20000, follow: false, headers: { 'user-agent': UA, accept: '*/*' } });
  const cache = res.headers['x-cache'] || '-';
  console.log(`signal ${MODE} af_ip=${afIp} -> ${res.status} ${cache} ${JSON.stringify((res.body || '').trim())}`);
  console.log('marker', marker, 'url', url.slice(0, 90) + '...');
  if (res.status !== 200 || !/^ok$/i.test((res.body || '').trim())) return;

  await sleep(5000);

  // -- install
  if (HOW === 'apk') {
    console.log('adb install-multiple');
    execFileSync('adb', ['-s', SERIAL, 'install-multiple', '-r', ...APKS.map((f) => `${APK_DIR}/${f}`)],
      { encoding: 'utf8', timeout: 300000 });
    console.log('installed from apk');
  } else {
    sh(`am start -a android.intent.action.VIEW -d "market://details?id=${PKG}" -p com.android.vending`);
    const t0 = Date.now();
    while (Date.now() - t0 < 420000) {
      if (sh(`pm list packages ${PKG}`).includes(PKG)) break;
      const xml = sh('uiautomator dump /sdcard/e.xml >/dev/null 2>&1; cat /sdcard/e.xml', 60000);
      const m = xml.match(/text="(安装|Install|更新|Update|继续|仍然安装|Install anyway|打开|Open)"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
      if (m) sh(`input tap ${Math.round((+m[2] + +m[4]) / 2)} ${Math.round((+m[3] + +m[5]) / 2)}`);
      await sleep(4000);
    }
    if (!sh(`pm list packages ${PKG}`).includes(PKG)) return console.log('INSTALL FAILED');
    console.log(`installed via Play in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  }

  await sleep(2000);
  sh(`monkey -p ${PKG} -c android.intent.category.LAUNCHER 1`);
  console.log('launched, polling verdict');
  for (let i = 0; i < 12; i++) {
    await sleep(10000);
    const v = verdict();
    console.log(`+${(i + 1) * 10}s`, JSON.stringify(v).slice(0, 400));
    if (!v._empty) {
      const hit = v.af_sub1 === marker || v.clickid === clickid;
      console.log('MARKER_MATCH', hit, '| status', v.af_status, '| match', v.match_type, '| click_time', v.click_time, '| install_time', v.install_time);
      if (hit) break;
    }
  }
})();
