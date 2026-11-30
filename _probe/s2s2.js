/**
 * Compare S2S VTA payload shapes, all with the phone's real egress IP and the
 * real install path. Prints only AppsFlyer's verdict.
 *
 * variant a: af_ip only
 * variant b: af_ip + af_ua (device)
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

async function verdict() {
  const af = sh(q(`cat /data/data/${pkg}/shared_prefs/appsflyer-data.xml`));
  return (af.match(/attributionId">([^<]+)/) || [, ''])[1].replace(/&quot;/g, '"');
}

async function trial(name, extra) {
  sh(`pm uninstall ${pkg}`);
  sh(q(`sed -i 's|<string name="adid_key">[^<]*</string>|<string name="adid_key"></string>|' ${prefs}`));
  sleep(3000);

  const ip = (await net.request({ url: 'https://api.ipify.org?format=json', proxy })).body.match(/"ip":"([^"]+)"/)[1];
  const params = new URLSearchParams({
    pid: 'moboboost_int',
    af_channel: 'moboboost',
    af_siteid: '12111254431',
    c: '{rlt/2310219}',
    campaign: '{rlt/2310219}',
    af_ad: 'kalos_ctv_banner',
    af_impression: 'true',
    af_viewthrough_lookback: '7d',
    af_ip: ip,
    af_lang: 'en',
    af_tz: 'Asia/Kolkata',
    ...extra,
  });
  const r = await net.request({
    url: 'https://impressions.onelink.me/r6TI?' + params,
    proxy,
    timeout: 20000,
    headers: { 'user-agent': extra.af_ua || 'AppsFlyer/1.0', accept: '*/*' },
  });
  console.log(`[${name}] signal ${r.status} ip=${ip}`);
  sleep(15000);

  sh(`am start -a android.intent.action.VIEW -d "market://details?id=${pkg}" -p com.android.vending`);
  sleep(8000);
  for (let i = 0; i < 20; i++) {
    if (sh(`pm list packages ${pkg}`).includes(pkg)) break;
    const xml = (() => { try { return sh(`uiautomator dump /sdcard/x.xml >/dev/null; cat /sdcard/x.xml`); } catch { return ''; } })();
    const m = xml.match(/text="(安装|打开|继续)"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    if (m) sh(`input tap ${Math.round((+m[2] + +m[4]) / 2)} ${Math.round((+m[3] + +m[5]) / 2)}`);
    sleep(5000);
  }
  if (!sh(`pm list packages ${pkg}`).includes(pkg)) return console.log(`[${name}] install failed`);
  sh(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
  sleep(22000);
  console.log(`[${name}] VERDICT:`, await verdict());
}

(async () => {
  await trial('a-ip-only', {});
  await trial('b-ip-ua', { af_ua: UA });
})();
