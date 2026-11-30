/**
 * Decisive experiment: write our own GAID into the device, click with that GAID,
 * install, launch, and read AppsFlyer's verdict.
 */
const net = require('../src/net');
const { makeDevice, uuidV4 } = require('../src/device');
const { mediaParams, tranidOf } = require('../src/attribution');
const { execFileSync } = require('child_process');

const sh = (c) => execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 180000 });
const q = (s) => `su -c ${JSON.stringify(s)}`;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const proxy = process.env.PROXY ? net.parseProxy(process.env.PROXY) : null;
const pkg = 'com.kwshortvideo.kalostv';
const prefs = '/data/data/com.google.android.gms/shared_prefs/adid_settings.xml';

function writeGaid(id) {
  sh(q(`sed -i 's|<string name="adid_key">[^<]*</string>|<string name="adid_key">${id}</string>|' ${prefs}`));
  sh(q(`sed -i 's|<int name="adid_reset_count" value="[0-9]*"|<int name="adid_reset_count" value="99"|' ${prefs}`));
  sh('am force-stop com.google.android.gms');
}
const readGaid = () => {
  const m = sh(q(`cat ${prefs}`)).match(/adid_key">([0-9a-f-]{36})</i);
  return m ? m[1] : null;
};

(async () => {
  sh(`pm uninstall ${pkg}`);
  sleep(3000);
  const gaid = uuidV4();
  writeGaid(gaid);
  sleep(2500);
  console.log('written gaid:', gaid, '| read back:', readGaid());

  const d = makeDevice({ kind: 'handset' });
  d.gaid = gaid;
  const r = await net.request({
    url: 'https://kalostvotv.onelink.me/r6TI?' + mediaParams(d) + '&af_skip_verification=1',
    proxy, timeout: 20000, headers: { 'user-agent': d.ua }, follow: false,
  });
  const store = (r.headers.location || (r.body.match(/var store_link = '([^']+)'/) || [])[1] || '')
    .replace(/\\u003D/g, '=').replace(/\\u0026/g, '&');
  console.log('click', r.status, 'tranid', tranidOf(store));
  if (r.status !== 200 || !store) return;
  sh(`am start -a android.intent.action.VIEW -d "${store}" -p com.android.vending`);
  sleep(9000);
  for (let i = 0; i < 16; i++) {
    if (sh(`pm list packages ${pkg}`).includes(pkg)) break;
    const xml = (() => { try { return sh(`uiautomator dump /sdcard/x.xml >/dev/null; cat /sdcard/x.xml`); } catch { return ''; } })();
    const m = xml.match(/text="(安装|打开|取消)"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    if (m) sh(`input tap ${Math.round((+m[2] + +m[4]) / 2)} ${Math.round((+m[3] + +m[5]) / 2)}`);
    sleep(5000);
  }
  if (!sh(`pm list packages ${pkg}`).includes(pkg)) return console.log('install failed');
  sh(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
  sleep(22000);
  const af = sh(q(`cat /data/data/${pkg}/shared_prefs/appsflyer-data.xml`));
  console.log('RESULT:', (af.match(/attributionId">([^<]+)/) || [, ''])[1].replace(/&quot;/g, '"'));
})();
