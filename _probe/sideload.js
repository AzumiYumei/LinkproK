/**
 * Baseline install path: signal, then sideload the APK set with adb
 * install-multiple (no Play referrer at all). This is exactly how case
 * VTA-S2S-B001 produced Non-organic/probabilistic.
 * usage: node _probe\sideload.js [pid] [platform] [category]
 */
const path = require('path');
const s2s = require('../src/s2s');
const closer = require('../src/closer');
const runner = require('../src/deviceRunner');
const net = require('../src/net');

const pid = process.argv[2] || 'meta';
const platform = process.argv[3] || 'android';
const category = process.argv[4] || 'tv';
const PKG = 'com.kwshortvideo.kalostv';
const DIR = path.join(__dirname, 'apk');
const UA = 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7233) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const proxy = net.parseProxy(process.env.PROXY || 'http://127.0.0.1:7897');
  const ip = JSON.parse((await net.request({ url: 'https://api.ipify.org?format=json', proxy })).body).ip;
  const res = await s2s.impression({ egressIp: ip, ua: UA, sourcePlatform: platform, sourceCategory: category }, { proxy, pid });
  console.log(`[${pid} ${platform}/${category}] signal ${res.status} ${JSON.stringify(res.body.trim())} ip=${ip}`);
  if (!res.ok) return;

  if (runner.installed(PKG)) runner.shell(`pm uninstall ${PKG}`);
  await sleep(3000);
  const g = runner.resetGaid();
  const after = await runner.waitNewGaid(g.before, 20000);
  console.log('gaid', g.before, '->', after);

  const apks = ['base.apk', 'split_config.arm64_v8a.apk', 'split_config.xxhdpi.apk'].map((f) => path.join(DIR, f));
  const out = runner.adb(['install-multiple', '-r', '-g', ...apks], { timeout: 300000 });
  console.log('install:', out.split('\n').slice(-2).join(' | '));
  if (!runner.installed(PKG)) return console.log('not installed');

  runner.launch(PKG);
  await sleep(55000);
  const raw = runner.attributionXml(PKG);
  console.log('VERDICT', JSON.stringify(closer.verdict(raw)));
  console.log('sub1', res.sub1);
  console.log('raw', (runner.attributionOf(raw) || '').slice(0, 400));
})();
