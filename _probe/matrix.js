/**
 * Matrix probe: which signal shape actually matches.
 * usage: node _probe\matrix.js <pid> <platform> <category> [ua-kind]
 */
const s2s = require('../src/s2s');
const closer = require('../src/closer');
const net = require('../src/net');

const [pid, platform, category, uaKind] = process.argv.slice(2);
const PROXY = process.env.PROXY || 'http://127.0.0.1:7897';
const CTV_UA = 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7233) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const PHONE_UA = 'Mozilla/5.0 (Linux; Android 8.1.0; Redmi 5 Plus Build/OPM1.171019.019) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const WIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 Edg/157.0.0.0';
const TIZEN_UA = 'Mozilla/5.0 (SMART-TV; Linux; Tizen 10.0) AppleWebKit/537.36 (KHTML, like Gecko) 130.0.6723.116/10.0 TV Safari/537.36';

const UA_OF = { phone: PHONE_UA, ctv: CTV_UA, win: WIN_UA, tizen: TIZEN_UA };

(async () => {
  const proxy = net.parseProxy(PROXY);
  const ip = JSON.parse((await net.request({ url: 'https://api.ipify.org?format=json', proxy, timeout: 15000 })).body).ip;
  const uaKind = process.env.UA || 'ctv';
  const device = {
    egressIp: ip,
    ua: UA_OF[uaKind] || CTV_UA,
    sourcePlatform: platform,
    sourceCategory: category,
  };
  const res = await s2s.impression(device, { proxy, timeout: 20000, pid });
  console.log(`[${pid} ${platform}/${category} ${uaKind}] signal ${res.status} ${JSON.stringify((res.body || '').trim())}`);
  if (!res.ok) return;
  // install with NO referrer: only a probabilistic VTA can claim it
  const r = await closer.closeLoop({ settle: 50, gaidTimeout: 20000, organic: true });
  const v = closer.verdict(r.raw);
  console.log(`  gaid ${r.before} -> ${r.after} installed=${r.installed}`);
  console.log('  VERDICT', JSON.stringify(v), 'match=', v.sub1 === res.sub1);
  if (v.sub1 !== res.sub1) console.log('  raw:', (r.attributionId || '').slice(0, 300));
})();
