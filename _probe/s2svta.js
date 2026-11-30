/**
 * S2S VTA experiment, no GAID in the URL at all.
 * Signal carries af_ip (the phone's egress) + af_ua + af_lang/af_tz, then the
 * app is installed from Play. AppsFlyer must match on IP+UA fingerprint.
 */
const net = require('../src/net');
const { execFileSync } = require('child_process');

const sh = (c) => execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 180000 });
const q = (s) => `su -c ${JSON.stringify(s)}`;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const proxy = net.parseProxy(process.env.PROXY);
const pkg = 'com.kwshortvideo.kalostv';
const prefs = '/data/data/com.google.android.gms/shared_prefs/adid_settings.xml';

const UA = 'Mozilla/5.0 (Linux; Android 13; Redmi Note 11 Build/TP1A.220624.014) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

// fresh gaid (not passed in the URL, but AppsFlyer will read it from Play/Firebase)
sh(q(`sed -i 's|<string name="adid_key">[^<]*</string>|<string name="adid_key"></string>|' ${prefs}`));

(async () => {
  sh(`pm uninstall ${pkg}`);
  sleep(3000);

  const ip = (await net.request({ url: 'https://api.ipify.org?format=json', proxy })).body.match(/"ip":"([^"]+)"/)[1];
  console.log('egress ip for the signal:', ip);

  const q2 = new URLSearchParams({
    pid: 'moboboost_int',
    af_channel: 'moboboost',
    af_siteid: '12111254431',
    c: '{rlt/2310219}',
    campaign: '{rlt/2310219}',
    af_ad: 'kalos_ctv_banner',
    af_dp: 'kalostv://kalostv_main',
    af_impression: 'true',
    af_viewthrough_lookback: '7d',
    af_ip: ip,
    af_ua: UA,
    af_lang: 'en',
    af_tz: 'Asia/Kolkata',
    is_retargeting: 'true',
    af_reengagement_window: '30',
  });
  const r = await net.request({
    url: 'https://impressions.onelink.me/r6TI?' + q2,
    proxy,
    timeout: 20000,
    headers: { 'user-agent': UA, accept: '*/*' },
  });
  console.log('VTA signal:', r.status, r.body.trim().slice(0, 20));
  sleep(20000);

  sh(`am start -a android.intent.action.VIEW -d "market://details?id=${pkg}" -p com.android.vending`);
  sleep(9000);
  for (let i = 0; i < 18; i++) {
    if (sh(`pm list packages ${pkg}`).includes(pkg)) break;
    const xml = (() => { try { return sh(`uiautomator dump /sdcard/x.xml >/dev/null; cat /sdcard/x.xml`); } catch { return ''; } })();
    const m = xml.match(/text="(安装|打开|取消|继续)"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    if (m) sh(`input tap ${Math.round((+m[2] + +m[4]) / 2)} ${Math.round((+m[3] + +m[5]) / 2)}`);
    sleep(5000);
  }
  if (!sh(`pm list packages ${pkg}`).includes(pkg)) return console.log('install failed');
  console.log('installed, launching');
  sh(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
  sleep(25000);
  const af = sh(q(`cat /data/data/${pkg}/shared_prefs/appsflyer-data.xml`));
  console.log('RESULT:', (af.match(/attributionId">([^<]+)/) || [, ''])[1].replace(/&quot;/g, '"'));
})();
