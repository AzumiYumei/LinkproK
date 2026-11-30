/**
 * Closed loop: S2S signal from a real egress IP, then uninstall -> GAID reset ->
 * organic-shaped reinstall on the attached phone, then read the AF verdict.
 * usage: node _probe\loop.js <variant: ctv|phone>
 */
const s2s = require('../src/s2s');
const closer = require('../src/closer');
const runner = require('../src/deviceRunner');
const net = require('../src/net');

const variant = process.argv[2] || 'ctv';
const PROXY = process.env.PROXY || 'http://127.0.0.1:7897';

const CTV_UA = 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7233) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const PHONE_UA = 'Mozilla/5.0 (Linux; Android 8.1.0; Redmi 5 Plus Build/OPM1.171019.019) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

(async () => {
  const proxy = net.parseProxy(PROXY);
  const ip = JSON.parse((await net.request({ url: 'https://api.ipify.org?format=json', proxy, timeout: 15000 })).body).ip;
  console.log('egress', ip);

  const device = {
    egressIp: ip,
    ua: variant === 'ctv' ? CTV_UA : PHONE_UA,
    sourcePlatform: 'android',
    sourceCategory: variant === 'ctv' ? 'tv' : 'smartphone',
  };
  const res = await s2s.impression(device, { proxy, timeout: 20000 });
  console.log('signal', res.status, JSON.stringify((res.body || '').trim()), 'sub1', res.sub1);
  if (!res.ok) return console.log('signal rejected');

  console.log('gaid before', runner.currentGaid());
  const r = await closer.closeLoop({ settle: 55 });
  console.log('gaid after ', r.after, '| installed', r.installed);
  if (r.error) console.log('error', r.error);
  const v = closer.verdict(r.raw);
  console.log('VERDICT', JSON.stringify(v));
  console.log('sub1 match?', v.sub1 === res.sub1);
  if (v.sub1 !== res.sub1) console.log('raw attributionId:', (r.attributionId || '').slice(0, 400));
})();
