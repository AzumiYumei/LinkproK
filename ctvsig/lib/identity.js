'use strict';
/**
 * Synthetic household identity generator.
 *
 * The output is one flat record of mapped keys (`ip`, `ua`, `lang`, `os`,
 * `platform`, `model`, `device_id`, header keys, ...). Every value is derived
 * from a single country pack, so nothing can disagree with anything else:
 * the IP falls in that country's real ISP blocks, the locale belongs to that
 * country, the TV model sells there, and the OS shell is the one that model
 * actually runs. OS build numbers are pinned to the vendor/model, not random.
 *
 * `withIpProxy` turns the IP into the proxy's real exit address instead of a
 * synthesized one; all other fields then follow the *exit's* country.
 */
const crypto = require('crypto');
const geo = require('./geo');

const APPLE_TZ_OFFSETS = {
  'America/New_York': 240, 'America/Chicago': 300, 'America/Denver': 420,
  'America/Los_Angeles': 480, 'America/Toronto': 240, 'America/Vancouver': 480,
  'America/Edmonton': 420, 'America/Sao_Paulo': 180, 'America/Bahia': 180,
  'America/Recife': 180, 'America/Mexico_City': 360, 'America/Monterrey': 360,
  'America/Tijuana': 480, 'America/Argentina/Buenos_Aires': 180,
};

const GENERIC_TZ = {
  'Europe/London': 'GMT', 'Europe/Berlin': 'GMT+1', 'Europe/Paris': 'GMT+1',
  'Europe/Madrid': 'GMT+1', 'Europe/Rome': 'GMT+1', 'Europe/Amsterdam': 'GMT+1',
  'Europe/Warsaw': 'GMT+1', 'Europe/Istanbul': 'GMT+3', 'Asia/Kolkata': 'GMT+5:30',
  'Asia/Jakarta': 'GMT+7', 'Asia/Makassar': 'GMT+8', 'Asia/Jayapura': 'GMT+9',
  'Asia/Manila': 'GMT+8', 'Asia/Ho_Chi_Minh': 'GMT+7', 'Asia/Bangkok': 'GMT+7',
  'Asia/Tokyo': 'GMT+9', 'Asia/Seoul': 'GMT+9', 'Asia/Riyadh': 'GMT+3',
  'Asia/Dubai': 'GMT+4', 'Africa/Cairo': 'GMT+2', 'Africa/Johannesburg': 'GMT+2',
  'Africa/Lagos': 'GMT+1', 'Asia/Hong_Kong': 'GMT+8',
};

/* ---------- primitives ---------- */

function rng(seed) {
  if (seed == null) return Math.random;
  let s = Array.isArray(seed) ? seed.reduce((a, b) => (a * 31 + b) | 0, 7) : Number(seed) | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (r, arr) => arr[Math.floor(r() * arr.length) % arr.length];
const int = (r, a, b) => a + Math.floor(r() * (b - a + 1));
const hex = (r, n) => Array.from({ length: n }, () => '0123456789abcdef'[Math.floor(r() * 16)]).join('');

function uuid(r) {
  const b = [];
  for (let i = 0; i < 16; i++) b.push(Math.floor(r() * 256));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/* ---------- platform shells ---------- */

const SHELLS = {
  tizen(r, lang) {
    const ver = pick(r, ['6.0', '6.5', '7.0']);
    const chrome = `${int(r, 76, 85)}.${int(r, 0, 0)}.${int(r, 3800, 4600)}.${int(r, 50, 180)}`;
    const build = `${int(r, 1000, 2999)}`;
    return `Mozilla/5.0 (SMART-TV; LINUX; Tizen ${ver}) AppleWebKit/537.36 (KHTML, like Gecko) ${chrome}/${build} TV Safari/537.36`;
  },
  webos() {
    return 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/87.0.4280.88 Safari/537.36 WebAppManager';
  },
  roku(r) {
    const hw = pick(r, ['4800X', '3940X', '3810X', '3820X', '3920X', '3900X']);
    return `Mozilla/5.0 (Roku; ${hw}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/83.0.4103.122 Safari/537.36`;
  },
  androidtv(r, lang, model) {
    const os = pick(r, [9, 10, 11, 12]);
    const build = pick(r, ['RQ1A.210105.003', 'RP1A.200720.011', 'QT1A.200402.002', 'SP1A.210812.016']);
    return `Mozilla/5.0 (Linux; Android ${os}; ${model} Build/${build}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${int(r, 100, 124)}.0.${int(r, 4000, 6000)}.${int(r, 80, 200)} Safari/537.36`;
  },
  fireos(r, lang) {
    const os = pick(r, [7, 8, 9]);
    return `Mozilla/5.0 (Linux; Android ${os}; AFTMM Build/PS7233) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${int(r, 98, 118)}.0.${int(r, 4000, 6000)}.${int(r, 80, 200)} Safari/537.36`;
  },
  cast(r) {
    return pick(r, [
      'Mozilla/5.0 (X11; Linux armv7l) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.225 Safari/537.36 CrKey/1.56.500000',
      'Mozilla/5.0 (Linux; Android 10; Chromecast) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.166 Safari/537.36 CrKey/1.54.250000',
    ]);
  },
  android(r, lang, model, osv) {
    const os = osv || pick(r, [9, 10, 11, 12, 13, 14]);
    const chrome = `${int(r, 96, 129)}.0.${int(r, 4000, 6800)}.${int(r, 60, 210)}`;
    return `Mozilla/5.0 (Linux; Android ${os}; ${model}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Mobile Safari/537.36`;
  },
};

/** Chromecast and Fire TV report a short hardware token, not the marketing name. */
const SHORT_MODEL = { cast: (m) => (m === 'Chromecast' ? 'Chromecast' : m), fireos: () => 'AFTMM', roku: (m) => m };

/* ---------- handset population (what a plain VTA impression runs on) ---------- */
const HANDSETS = {
  US: [['samsung', 'SM-A155U'], ['samsung', 'SM-G991U'], ['Google', 'Pixel 7'], ['motorola', 'moto g 5G'], ['OnePlus', 'LE2125'], ['TCL', '5185'], ['BLU', 'G91']],
  GB: [['samsung', 'SM-A155F'], ['Google', 'Pixel 7a'], ['motorola', 'moto g54'], ['Nokia', 'G42'], ['Xiaomi', 'Redmi Note 12']],
  CA: [['samsung', 'SM-A155W'], ['Google', 'Pixel 6a'], ['motorola', 'moto g 5G'], ['TCL', '5185']],
  AU: [['samsung', 'SM-A155F'], ['Google', 'Pixel 7a'], ['Xiaomi', 'Redmi Note 12'], ['OPPO', 'CPH2269']],
  DE: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi Note 12'], ['motorola', 'moto g54'], ['Nokia', 'G42']],
  FR: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi Note 12'], ['Wiko', 'Power U10'], ['motorola', 'moto g54']],
  ES: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi 12'], ['motorola', 'moto g54'], ['TCL', '5185']],
  IT: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi 12'], ['motorola', 'moto g54'], ['OPPO', 'CPH2269']],
  NL: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi 12'], ['Google', 'Pixel 7a']],
  BR: [['motorola', 'moto g54'], ['samsung', 'SM-A155M'], ['Xiaomi', 'Redmi Note 12'], ['realme', 'RMX3630'], ['TCL', '5185']],
  MX: [['motorola', 'moto g54'], ['samsung', 'SM-A155M'], ['Xiaomi', 'Redmi 12'], ['Nokia', 'G42']],
  AR: [['motorola', 'moto g54'], ['samsung', 'SM-A155M'], ['Xiaomi', 'Redmi Note 12']],
  IN: [['Redmi', '22120RN86'], ['samsung', 'SM-A155F'], ['realme', 'RMX3630'], ['vivo', 'V2231'], ['OPPO', 'CPH2477'], ['Infinix', 'X6819']],
  ID: [['Redmi', '22120RN86'], ['samsung', 'SM-A155F'], ['OPPO', 'CPH2477'], ['realme', 'RMX3630'], ['Infinix', 'X6819']],
  PH: [['Redmi', '22120RN86'], ['samsung', 'SM-A155F'], ['realme', 'RMX3630'], ['TECNO', 'KI5']],
  VN: [['Redmi', '22120RN86'], ['samsung', 'SM-A155F'], ['OPPO', 'CPH2477'], ['vivo', 'V2231']],
  TH: [['samsung', 'SM-A155F'], ['Redmi', '22120RN86'], ['OPPO', 'CPH2477'], ['realme', 'RMX3630']],
  TR: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi Note 12'], ['OPPO', 'CPH2477'], ['TECNO', 'KI5']],
  PL: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi 12'], ['motorola', 'moto g54']],
  JP: [['samsung', 'SM-A155F'], ['Google', 'Pixel 7a'], ['Xiaomi', 'Redmi Note 12'], ['Sony', 'XQ-DQ44']],
  KR: [['samsung', 'SM-A155N'], ['Google', 'Pixel 7a'], ['Xiaomi', 'Redmi Note 12']],
  SA: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi 12'], ['TECNO', 'KI5'], ['Infinix', 'X6819']],
  AE: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi Note 12'], ['TECNO', 'KI5']],
  EG: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi 12'], ['TECNO', 'KI5'], ['Infinix', 'X6819']],
  ZA: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi 12'], ['TECNO', 'KI5']],
  NG: [['TECNO', 'KI5'], ['Infinix', 'X6819'], ['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi 12']],
};
const HAND_OS = [9, 10, 11, 12, 13, 14];

/* ---------- generation ---------- */

function weightedCountry(r, cc) {
  if (cc) {
    const p = geo.pack(cc);
    if (!p) throw new Error(`未知国家包: ${cc}`);
    return [cc.toUpperCase(), p];
  }
  const list = geo.ccList();
  const total = list.reduce((s, k) => s + geo.PACKS[k].density, 0);
  let x = r() * total;
  for (const k of list) {
    x -= geo.PACKS[k].density;
    if (x <= 0) return [k, geo.PACKS[k]];
  }
  return [list[0], geo.PACKS[list[0]]];
}

/**
 * @param {object} opts
 *   cc        force a country (e.g. from the proxy exit)
 *   os        force a platform shell
 *   ipProxy   real exit address to use instead of a synthesized one
 *   ip        literal IP
 *   seed      make the record reproducible
 *   usedIds   Set of device ids already handed out
 */
function makeIdentity(opts = {}) {
  const r = rng(opts.seed);
  const [cc, p] = weightedCountry(r, opts.cc);
  const src = opts.ipProxy ? 'proxy' : 'synthetic';

  const lang = geo.locale(p, r);
  const tz = geo.timezone(p, r);
  const org = pick(r, geo.ORGS[cc] || geo.ORGS.US);

  const isMobile = (opts.kind || 'ctv') === 'mobile';
  let brand;
  let model;
  let shell;
  if (isMobile) {
    // a handset: the plain VTA shape — real cheap phone, real Android release
    [brand, model] = pick(r, HANDSETS[cc] || HANDSETS.US);
    shell = 'android';
    opts.osVersion = pick(r, HAND_OS);
  } else {
    const allowed = Object.keys(p.model);
    brand = opts.os ? brandWithOs(p, opts.os, r) || pick(r, allowed) : pick(r, allowed);
    [model, shell] = pick(r, p.model[brand]);
  }

  const ip = opts.ip || (opts.ipProxy ? opts.ipProxy : geo.address(p, r));

  const modelOut = isMobile ? model : (SHORT_MODEL[shell] || ((m) => m))(model);
  const ua = SHELLS[shell](r, lang, modelOut, opts.osVersion);

  const gid = uuid(r);
  const [w, h] = isMobile
    ? pick(r, [[360, 800], [360, 780], [393, 873], [412, 915], [720, 1600]])
    : pick(r, [[1280, 720], [1366, 768], [1920, 1080], [1920, 1080], [1920, 1080], [2560, 1440], [3840, 2160]]);
  const rec = {
    id: null,
    kind: isMobile ? 'mobile' : 'ctv',
    geo: cc,
    ip,
    ip_source: src,
    org,
    lang,
    tz,
    timezone_offset: APPLE_TZ_OFFSETS[tz] ?? null,
    gmt_offset_header: GENERIC_TZ[tz] || 'GMT+0',
    platform: shell,
    platform_header: shell === 'fireos' ? 'android' : shell,
    brand,
    model: modelOut,
    os: shell,
    os_version: isMobile ? String(opts.osVersion) : String(pick(r, { tizen: [5, 6], webos: [5, 6], roku: [10, 11], androidtv: [9, 10, 11, 12], fireos: [7, 8, 9], cast: [10] }[shell] || [10])),
    screen: `${w}x${h}`,
    device_id: gid,
    gaid: gid.replace(/-/g, ''),
    idfv: shell === 'tizen' || shell === 'webos' || shell === 'roku' || shell === 'cast' ? uuid(r) : null,
    ua,
    app_version: `${int(r, 1, 5)}.${int(r, 0, 12)}.${int(r, 0, 30)}`,
    sdk_version: `${int(r, 6, 9)}.${int(r, 0, 9)}.${int(r, 0, 9)}`,
    carrier: isMobile ? org : null,
    isp: org,
    mtu: isMobile ? 1370 + Math.floor(r() * 60) : geo.mtu(r),
    mac: Array.from({ length: 6 }, () => hex(r, 2).toUpperCase()).join(':'),
    dnt: pick(r, [0, 0, 0, 1]),
    connect_type: isMobile ? pick(r, [2, 2, 1, 0]) : pick(r, [0, 0, 1]),
    device_type: isMobile ? pick(r, [1, 1, 3]) : 3,
    keepalive: 0,
    fs: null,
    ciphers: geo.CIPHERS.join(':'),
    display: isMobile ? pick(r, ['touch', 'touch', 'none']) : pick(r, ['none', 'none', 'none', 'touch']),
    dpr: isMobile ? pick(r, [2, 2.5, 3, 3.5]) : pick(r, [1, 1, 1, 1.5]),
    installed_at: null,
    household_id: `hh_${hex(r, 10)}`,
    // one-shot per-signal handles; the sender mints a fresh pair per delivery
    sub1: opts.sub1 || `LNK-${hex(r, 12)}`,
    clickid: opts.clickid || uuid(r),
    created_at: new Date().toISOString(),
    label: `${cc} ${brand} ${modelOut}`,
    status: 'active',
    note: '',
    _seed: opts.seed ?? null,
  };

  // every derived key is also mirrored under its on-the-wire header spelling
  for (const k of Object.keys(rec)) {
    if (SHORT.test(k) || HEADER_KEYS.has(k.toLowerCase())) continue;
    const hk = HEADER_MAP[k];
    if (hk) rec[hk] = String(rec[k] ?? '');
  }
  rec.id = recipeId(cc, `${ip}|${rec.created_at}|${gid}`);
  return rec;
}

function brandWithOs(p, os, r) {
  const hits = Object.keys(p.model).filter((b) => p.model[b].some(([, s]) => s === os));
  return hits.length ? pick(r, hits) : null;
}

/* ---------- derived / key mapping ---------- */

const SHORT = /^(hn|hwu|dg|sub1|clickid|kind)$/;

/** Canonical field -> on-the-wire header name, for the fields a TV request
 * normally carries. Everything else can be bound as a query key as-is. */
const HEADER_MAP = {
  ua: 'User-Agent',
  lang: 'Accept-Language',
  platform: 'X-Platform',
  platform_header: 'X-Platform',
  model: 'X-Model',
  os: 'X-OS',
  os_version: 'X-OS-Version',
  device_id: 'X-Device-Id',
  gaid: 'X-Gaid',
  idfv: 'X-Idfv',
  app_version: 'X-App-Version',
  sdk_version: 'X-Sdk-Version',
  screen: 'X-Screen',
  tz: 'X-Timezone',
  timezone_offset: 'X-Timezone-Offset',
  gmt_offset_header: 'X-Gmt-Offset',
  ip: 'X-Forwarded-For',
  dnt: 'DNT',
  connect_type: 'X-Connect-Type',
  device_type: 'X-Device-Type',
  keepalive: 'X-Keepalive',
  fs: 'X-Fs',
  ciphers: 'X-Ciphers',
  display: 'X-Display',
  dpr: 'X-Dpr',
  mtu: 'X-Mtu',
  carrier: 'X-Carrier',
  isp: 'X-Isp',
  mac: 'X-Mac',
  brand: 'X-Brand',
  household_id: 'X-Household-Id',
  app_id: 'X-App-Id',
  sub1: 'X-Sub1',
  clickid: 'X-Clickid',
  kind: 'X-Kind',
};
const HEADER_KEYS = new Set(Object.values(HEADER_MAP).map((v) => v.toLowerCase()));

/** Short aliases accepted in {{...}} bindings (how the AF capture spells them). */
const ALIAS = {
  af_ua: 'ua', af_ip: 'ip', af_lang: 'lang', af_model: 'model', af_os: 'os',
  af_os_version: 'os_version', af_device_id: 'device_id', af_gps_adid: 'gaid',
  app_id: 'app_id', sdk: 'sdk_version', af_sub1: 'sub1', af_clickid: 'clickid', click_id: 'clickid',
};

const FIELD_RULES = {
  platform: (v) => (v === 'fireos' ? 'android' : v),
  screen: (v) => v,
  keepalive: String,
  fs: (v) => (v == null ? '' : String(v)),
  dnt: String,
  connect_type: String,
  device_type: String,
  app_id: (v) => v,
};

const KNOWN = new Set();
for (const k of ['id', 'geo', 'ip', 'ip_source', 'org', 'lang', 'tz', 'timezone_offset', 'gmt_offset_header', 'platform', 'platform_header', 'brand', 'model', 'os', 'os_version', 'screen', 'device_id', 'gaid', 'idfv', 'ua', 'app_version', 'sdk_version', 'carrier', 'isp', 'mtu', 'mac', 'dnt', 'connect_type', 'device_type', 'keepalive', 'fs', 'ciphers', 'display', 'household_id', 'label', 'status', 'note']) KNOWN.add(k);

/** All bindable names for a record, including header spellings. */
const FORMAT_HINT = {
  iso: (v) => v, b64: (v) => Buffer.from(String(v)).toString('base64'),
};

function headerKey(field) {
  return HEADER_MAP[field] || null;
}

function fieldExists(rec, name) {
  if (name in rec) return name;
  const a = ALIAS[name];
  if (a && a in rec) return a;
  if (HEADER_MAP[a]) return a;
  return null;
}

/** Resolve a binding value ({{name}} / literal / {{name|format}}). */
function resolve(rec, value) {
  return String(value ?? '').replace(/\{\{\s*([a-z0-9_-]+)\s*(?:\|\s*([a-z0-9]+))?\s*\}\}/gi, (m, name, fmt) => {
    const lower = String(name).toLowerCase();
    let f = null;
    for (const k of Object.keys(rec)) if (k.toLowerCase() === lower && rec[k] != null) { f = k; break; }
    if (!f) {
      const a = ALIAS[lower];
      if (a && rec[a] != null) f = a;
    }
    if (!f) return '';
    const s = String(rec[f]);
    const fn = fmt && FORMAT_HINT[fmt];
    return fn ? fn(s) : s;
  });
}

/** Bindable key list for the UI (name -> sample). */
function keyCatalog(sample) {
  const out = [];
  for (const k of Object.keys(sample)) {
    if (k.startsWith('_') || k === 'id' || k === 'created_at' || k === 'status' || k === 'label' || k === 'note') continue;
    if (HEADER_KEYS.has(k)) continue;
    out.push({ key: k, header: HEADER_MAP[k] || null, sample: String(sample[k] ?? '') });
  }
  return out;
}

function recipeId(cc, salt) {
  return `${String(cc).toUpperCase()}${crypto.createHash('sha1').update(String(salt)).digest('hex').slice(0, 8)}`;
}

module.exports = { makeIdentity, resolve, keyCatalog, recipeId, ALIAS, HEADER_MAP, KNOWN, FORMAT_HINT, rng };
