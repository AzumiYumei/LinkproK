/**
 * VTA experiment: fire a view-through impression carrying the device's own GAID,
 * then install and read AppsFlyer's verdict.
 */
const net = require('../src/net');
const { makeDevice } = require('../src/device');
const { CAMPAIGN } = require('../src/config');
const { execFileSync } = require('child_process');

const sh = (c) => execFileSync('adb', ['shell', c], { encoding: 'utf8', timeout: 180000 });
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const proxy = process.env.PROXY ? net.parseProxy(process.env.PROXY) : null;
const GAID = '7599fcf0-3c9c-484a-9d27-77911df5bce6';
const pkg = 'com.kwshortvideo.kalostv';

(async () => {
  for (const pid of ['meta', 'moboboost_int']) {
    sh(`pm uninstall ${pkg}`);
    sleep(2000);
    const d = makeDevice({ kind: 'handset' });
    d.gaid = GAID;
    const q = new URLSearchParams({
      pid,
      af_channel: pid === 'meta' ? 'moboboost' : 'moboboost',
      af_siteid: CAMPAIGN.siteId,
      c: CAMPAIGN.campaign,
      campaign: CAMPAIGN.campaign,
      af_ad: CAMPAIGN.ad,
      af_dp: CAMPAIGN.deepLink,
      af_impression: 'true',
      af_viewthrough_lookback: '7d',
      gps_adid: GAID,
      is_retargeting: 'true',
      af_reengagement_window: '30',
    });
    const r = await net.request({
      url: `https://impressions.onelink.me/r6TI?${q}`,
      proxy,
      timeout: 20000,
      headers: { 'user-agent': d.ua, accept: '*/*' },
    });
    console.log(`pid=${pid} impression -> ${r.status} ${r.body.trim().slice(0, 20)}`);
    if (r.status !== 200) continue;
    sleep(45000);
    sh(`am start -a android.intent.action.VIEW -d "market://details?id=${pkg}" -p com.android.vending`);
    sleep(8000);
    // drive Play: install + play-protect
    for (let i = 0; i < 14; i++) {
      if (sh(`pm list packages ${pkg}`).includes(pkg)) break;
      const xml = (() => { try { return sh(`uiautomator dump /sdcard/x.xml >/dev/null; cat /sdcard/x.xml`); } catch { return ''; } })();
      const m = xml.match(/text="(安装|打开|取消)"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
      if (m) {
        const x = Math.round((+m[2] + +m[4]) / 2);
        const y = Math.round((+m[3] + +m[5]) / 2);
        sh(`input tap ${x} ${y}`);
      }
      sleep(5000);
    }
    if (!sh(`pm list packages ${pkg}`).includes(pkg)) { console.log('  install failed'); continue; }
    sh(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
    sleep(20000);
    const af = sh(`su -c ${JSON.stringify(`cat /data/data/${pkg}/shared_prefs/appsflyer-data.xml`)}`);
    const row = (af.match(/attributionId">([^<]+)/) || [, ''])[1].replace(/&quot;/g, '"');
    console.log('  RESULT:', row);
  }
})();
