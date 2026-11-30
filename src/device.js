'use strict';
/**
 * Synthetic device identities.
 *
 * Two things matter for an IP/probabilistic VTA match:
 *   - the egress IP must be a *real* address in the target market (proxy),
 *   - the UA must be the model/browser mix an organic installer there would have.
 * The GAID/IDFV is synthesized as well: it is harmless when it does not match,
 * and turns the hit deterministic when it does.
 */
const crypto = require('crypto');
const { GEO_MIX } = require('./config');

const CHROME = ['131.0.6778.135', '130.0.6723.107', '129.0.6668.100', '128.0.6613.146', '127.0.6533.103'];

/** Popular, cheap Android models per market (what organic traffic actually runs). */
const MODELS = {
  IN: [
    ['Redmi', 'M2101K7AI'], ['Redmi', 'Note 11'], ['samsung', 'SM-A125F'], ['vivo', 'V2027'],
    ['OPPO', 'CPH2185'], ['realme', 'RMX3231'], ['TECNO', 'KE5'], ['Infinix', 'X6819'], ['Redmi', '9A'],
  ],
  BD: [['Redmi', '9A'], ['samsung', 'SM-A035F'], ['vivo', 'V2111'], ['realme', 'RMX3511'], ['TECNO', 'KE5'], ['Walton', 'Primo H8']],
  PK: [['Redmi', 'Note 10'], ['samsung', 'SM-A135F'], ['Infinix', 'X6819'], ['TECNO', 'KE5'], ['vivo', 'V2109']],
  ID: [['Redmi', 'Note 11'], ['OPPO', 'CPH2269'], ['samsung', 'SM-A035G'], ['vivo', 'V2140'], ['realme', 'RMX3501'], ['Infinix', 'X6819']],
  PH: [['Redmi', '9C'], ['samsung', 'SM-A035F'], ['realme', 'RMX3511'], ['OPPO', 'CPH2269'], ['TECNO', 'KE5']],
  NG: [['TECNO', 'KE5'], ['Infinix', 'X6819'], ['samsung', 'SM-A035F'], ['Redmi', '9A']],
  EG: [['samsung', 'SM-A035F'], ['OPPO', 'CPH2269'], ['Redmi', '9A'], ['Infinix', 'X6819']],
  US: [['samsung', 'SM-G991U'], ['Google', 'Pixel 7'], ['motorola', 'moto g 5G'], ['OnePlus', 'LE2125']],
  BR: [['motorola', 'moto g(60)'], ['samsung', 'SM-A035M'], ['Xiaomi', 'Redmi Note 10'], ['realme', 'RMX3501']],
  VN: [['OPPO', 'CPH2269'], ['samsung', 'SM-A035F'], ['Xiaomi', 'Redmi 9C'], ['vivo', 'V2111']],
  TH: [['samsung', 'SM-A035F'], ['OPPO', 'CPH2269'], ['Xiaomi', 'Redmi 9A'], ['vivo', 'V2111']],
};

const OS = ['10', '11', '12', '13', '14'];

/** Large-screen / living-room fingerprints: what a CTV VTA impression looks like. */
const CTV_PROFILES = [
  { name: 'firetv', platform: 'android', category: 'tv', ua: (v) => `Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7233) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Safari/537.36`, w: 1920, h: 1080, store: true },
  { name: 'androidtv', platform: 'android', category: 'tv', ua: (v) => `Mozilla/5.0 (Linux; Android 11; SHIELD Android TV Build/RQ1A.210105.003) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Safari/537.36`, w: 1920, h: 1080, store: true },
  { name: 'tizen', platform: 'tizen', category: 'tv', ua: (v) => `Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) ${v} TV Safari/537.36`, w: 1920, h: 1080, store: false },
  { name: 'webos', platform: 'webos', category: 'tv', ua: (v) => `Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Safari/537.36 WebAppManager`, w: 1280, h: 720, store: false },
  { name: 'roku', platform: 'roku', category: 'tv', ua: () => `Mozilla/5.0 (Roku; 4800X) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/83.0.4103.122 Safari/537.36`, w: 1920, h: 1080, store: false },
];

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const randInt = (a, b) => a + Math.floor(Math.random() * (b - a + 1));

function weightedGeo() {
  const total = GEO_MIX.reduce((s, g) => s + g.weight, 0);
  let r = Math.random() * total;
  for (const g of GEO_MIX) {
    r -= g.weight;
    if (r <= 0) return g;
  }
  return GEO_MIX[0];
}

/** Look one market up by country code (throws on unknown). */
function geoByCc(cc) {
  const hit = GEO_MIX.find((g) => g.cc === String(cc).toUpperCase());
  if (!hit) throw new Error(`unknown geo: ${cc}`);
  return hit;
}

function uuidV4() {
  const b = crypto.randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Build one synthetic identity.
 * @param {object} opts { geo, kind: 'ctv'|'handset', gaid }
 */
function makeDevice(opts = {}) {
  const geo = opts.geo || weightedGeo();
  const kind = opts.kind || 'ctv';
  const chrome = pick(CHROME);

  if (kind === 'ctv') {
    const profile = pick(CTV_PROFILES);
    return {
      kind,
      geo,
      gaid: opts.gaid || uuidV4(),
      ua: profile.ua(chrome),
      model: profile.name,
      // declared fingerprint for the S2S signal (claim, not connection fact)
      sourcePlatform: profile.platform,
      sourceCategory: profile.category,
      osVersion: '9',
      screen: `${profile.w}x${profile.h}`,
      locale: geo.lang,
      tz: geo.tz,
      isCtv: true,
      // only Android-based TV shells (Fire TV, Android TV) can receive the
      // market:// handoff; Tizen/webOS/Roku fall back to the web landing
      canInstall: profile.store,
      // CTV impressions usually have no IDFA; some boxes still expose an IFA
      idfv: null,
    };
  }

  const [brand, model] = pick(MODELS[geo.cc] || MODELS.IN);
  const os = pick(OS);
  return {
    kind,
    geo,
    gaid: opts.gaid || uuidV4(),
    ua: `Mozilla/5.0 (Linux; Android ${os}; ${brand} ${model} Build/RP1A.200720.011) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Mobile Safari/537.36`,
    model: `${brand} ${model}`,
    sourcePlatform: 'android',
    sourceCategory: 'smartphone',
    osVersion: os,
    screen: `${pick(['360x800', '360x780', '393x873', '412x915', '720x1600'])}`,
    locale: geo.lang,
    tz: geo.tz,
    isCtv: false,
    idfv: null,
  };
}

module.exports = { makeDevice, weightedGeo, geoByCc, uuidV4, pick, randInt, MODELS, CTV_PROFILES };
