'use strict';
/**
 * 生成一份地区自洽的虚构用户身份。
 *
 * 一份记录里的每个字段都从同一个国家包派生：IP 落该国真实住宅段，语言属该国，
 * 城市/时区/邮编/区号同城，电视型号该国在售且与系统外壳配对，安卓机版本是该
 * 机型真跑过的。于是记录里没有任何字段会互相打架。
 *
 * opts:
 *   cc         指定国家（不填按 density 权重随机）
 *   kind       'ctv' | 'mobile'（默认 ctv）
 *   os         指定电视系统外壳
 *   ip         直接指定 IPv4（如真实代理出口）
 *   country    指定真实出口，配合 ip 使用
 *   only       收窄随机国家池
 *   seed       可复现
 *   proxy      代理对象 { ip, geo }，以出口为准
 */
const crypto = require('crypto');
const _ = require('./util');
const geo = require('./geo');
const data = require('./data');
const ua = require('./ua');
const { fingerprint } = require('./verify');

/** 首部字段 → 线上 header 名。其余字段可按原样当查询键。 */
const HEADER_MAP = {
  ua: 'User-Agent', lang: 'Accept-Language', platform: 'X-Platform', model: 'X-Model',
  os: 'X-OS', os_version: 'X-OS-Version', device_id: 'X-Device-Id', gaid: 'X-Gaid', idfv: 'X-Idfv',
  app_version: 'X-App-Version', sdk_version: 'X-Sdk-Version', screen: 'X-Screen',
  tz: 'X-Timezone', offset: 'X-Timezone-Offset', gmt: 'X-Gmt-Offset', ip: 'X-Forwarded-For',
  dnt: 'DNT', connect_type: 'X-Connect-Type', device_type: 'X-Device-Type', ciphers: 'X-Ciphers',
  display: 'X-Display', dpr: 'X-Dpr', mtu: 'X-Mtu', carrier: 'X-Carrier', isp: 'X-Isp', mac: 'X-Mac',
  brand: 'X-Brand', household_id: 'X-Household-Id', postal: 'X-Postal', region: 'X-Region',
  city: 'X-City', sub1: 'X-Sub1', clickid: 'X-Clickid', kind: 'X-Kind',
};
const HEADER_KEYS = new Set(Object.values(HEADER_MAP).map((v) => v.toLowerCase()));

/** {{...}} 绑定里接受的短别名（对齐常见抓包字段）。 */
const ALIAS = {
  af_ua: 'ua', af_ip: 'ip', af_lang: 'lang', af_model: 'model', af_os: 'os',
  af_os_version: 'os_version', af_device_id: 'device_id', af_gps_adid: 'gaid',
  app_id: 'app_id', sdk: 'sdk_version', af_sub1: 'sub1', af_clickid: 'clickid', click_id: 'clickid',
  af_source_platform: 'platform', af_source_device_category: 'category',
};
const SHORT_FIELDS = /^(kind|_seed)$/;

/** 电视外壳 → 广告网络可识别的平台值（af_source_platform / X-Platform）。
 * Android 系电视（Fire OS / Android TV）统一为 android，与 SignalHub 生产池
 * 及电视判定器的映射一致：tizen|webos|android|roku。 */
const TV_PLATFORM = { tizen: 'tizen', webos: 'webos', roku: 'roku', fireos: 'android', androidtv: 'android' };

/* ---------- 生成 ---------- */

function makeIdentity(opts = {}) {
  const enumOn = opts.index != null;
  const runKey = opts.key | 0;
  const idx = enumOn ? Math.floor(Number(opts.index) || 0) : 0;
  // 枚举模式的非身份字段用 (index,key) 散列出种子：同序号同键恒定复现，
  // 换任务键整批重打散；不给 index 时行为与旧版一致（seed 或 Math.random）
  const seed = opts.seed != null ? opts.seed : enumOn ? _.hash32(`enum:${idx}`, runKey) : null;
  const r = _.rng(seed);
  const ccIn = opts.country || opts.cc;
  const [cc, p] = geo.weightedCountry(r, ccIn, opts.only);

  const cityRow = geo.city(p, r);
  const [cityName, tz, postalPattern, area] = cityRow;
  const lang = geo.locale(p, r);
  // 段与运营商名取自同一条 ISP 记录，IP 与 isp 字段因此不会不一致。
  // 枚举模式：第 index 个家庭 → 段表里的唯一地址（含运营商名），同任务不重复
  let ip;
  let ipSource;
  let ispName;
  if (enumOn && !opts.ip && !opts.proxy) {
    const hit = _.enumerateAddress(p.isp, idx, runKey);
    ip = hit.ip;
    ispName = p.isp[hit.row][1];
    ipSource = opts.ipSource || 'enum';
  } else {
    const [ispPrefix, name] = _.pick(r, p.isp);
    ip = opts.ip || opts.proxy || _.addressIn(ispPrefix, r);
    // 指定出口（领取池或真实代理）时，运营商名必须来自该 IP 所在的前缀行；
    // 只有段表里查不到时才保留随机抽到的那一行。
    ispName = (opts.ip || opts.proxy ? operatorForIp(p.isp, ip) : null) || name;
    ipSource = opts.ipSource || (_.isIPv4(opts.ip || opts.proxy) ? 'real' : 'synthetic');
  }

  let isMobile = (opts.kind || 'ctv') === 'mobile';
  if (opts.kind && opts.kind !== 'mobile' && opts.kind !== 'ctv') throw new Error(`kind 只能是 ctv/mobile，收到 ${opts.kind}`);
  let model;
  let osPrefix;
  let osVersion;
  let uaString;
  let brand;
  let category;
  if (isMobile) {
    const [mBrand, mModel] = _.pick(r, p.handsets);
    model = mModel;
    brand = mBrand;
    osPrefix = 'android';
    const shell = ua.mobile(r, model);
    uaString = shell.ua;
    osVersion = shell.osVersion;
  } else {
    if (opts.os && !ua.TV_SHELLS[opts.os]) {
      throw new Error(`未知系统外壳: ${opts.os}（可选 ${Object.keys(ua.TV_SHELLS).join('/')}）`);
    }
    // 指定外壳时按「机型」匹配（不是品牌——同一品牌在不同市场可能只有部分外壳的机型）
    const withShell = opts.os ? pickModelWithShell(r, p, opts.os) : null;
    if (opts.os && !withShell) throw new Error(`${cc} 没有 ${opts.os} 外壳的机型`);
    const [shellBrand, tvModel, shellName, shellCat] = withShell || (() => {
      const b = _.pick(r, Object.keys(p.model));
      const [m, s, cat] = _.pick(r, p.model[b]);
      return [b, m, s, cat];
    })();
    brand = shellBrand;
    category = shellCat || 'tv';
    osPrefix = shellName;
    // 外壳构造器一次给出 UA 与系统版本，首部字段与 UA 必然一致
    const shell = ua.TV_SHELLS[shellName](r, lang, tvModel);
    uaString = shell.ua;
    osVersion = shell.osVersion;
    // 硬件串：UA 里展示的可能与营销名不同（如 Roku 的 4800X）
    model = shell.hardware || tvModel;
  }
  // mobile 恒 mobile_phone（忽略机型位与 opts.category）；电视取 opts.category > 机型位 > tv
  category = isMobile ? 'mobile_phone' : opts.category || category || 'tv';

  // 枚举模式：设备/家庭号由「全局唯一序号」(deviceSeed 优先，否则 index) 双射
  // 推得——同任务不重复、跨任务不重样；IP 用每国序号，设备号用全局序号，避免
  // 不同国家同一序号撞号
  const uid = enumOn ? _.uidFromSeed(opts.deviceSeed != null ? opts.deviceSeed : idx, runKey) : null;
  const deviceId = uid ? uid.device : _.uuid(r);
  const [w, h] = isMobile
    ? _.pick(r, [[360, 800], [360, 780], [393, 873], [412, 915], [720, 1600]])
    : _.pick(r, [[1280, 720], [1366, 768], [1920, 1080], [1920, 1080], [1920, 1080], [2560, 1440], [3840, 2160]]);

  const geoCoords = require('./coords').COORDS[cityName];
  const jitter = (v) => v == null ? null : Number((v + (r() - 0.5) * 0.06).toFixed(4));
  // JS getTimezoneOffset 同号（西为正）。优先按当前时刻算真实偏移（含夏令时），
  // 无 Intl 数据时回退 SDK 固定表，再缺就给一个合理默认。
  const liveOffset = _.offsetMinutes(tz);
  const fixedOffset = _.TZ_OFFSET_MIN[tz];
  const offsetMin = liveOffset != null ? liveOffset : fixedOffset == null ? (isMobile ? -480 : 0) : fixedOffset;

  const rec = {
    kind: isMobile ? 'mobile' : 'ctv',
    geo: cc,
    ip,
    ip_source: ipSource,
    isp: ispName,
    org: ispName,
    lang,
    tz,
    offset: offsetMin,
    gmt: _.gmt(offsetMin),
    city: cityName,
    region: (data.CITY_REGION[cc] || {})[cityName] || _.pick(r, p.regions),
    postal: _.fromPattern(r, postalPattern),
    area_code: area,
    lat: jitter(geoCoords && geoCoords[0]),
    lng: jitter(geoCoords && geoCoords[1]),
    platform: isMobile ? 'android' : TV_PLATFORM[osPrefix],
    platform_header: isMobile ? 'android' : TV_PLATFORM[osPrefix],
    brand,
    model,
    category,
    os: osPrefix,
    os_version: String(osVersion),
    screen: `${w}x${h}`,
    device_id: deviceId,
    // GAID 只有 Android 系设备才有（含 Fire OS / Android TV）；Tizen/webOS/Roku 从不携带
    gaid: isMobile || osPrefix === 'fireos' || osPrefix === 'androidtv' ? deviceId.replace(/-/g, '') : null,
    // IDFV 是 iOS 专有字段，电视与安卓机一律没有
    idfv: null,
    ua: uaString,
    app_version: `${_.int(r, 1, 5)}.${_.int(r, 0, 12)}.${_.int(r, 0, 30)}`,
    sdk_version: `${_.int(r, 6, 9)}.${_.int(r, 0, 9)}.${_.int(r, 0, 9)}`,
    carrier: isMobile ? _.pick(r, data.CARRIERS[cc] || [ispName]) : null,
    mtu: isMobile ? 1370 + Math.floor(r() * 60) : geo.mtu(r),
    mac: `${ua.OUI[brand] || '02:00:00'}:${_.hex(r, 2).toUpperCase()}:${_.hex(r, 2).toUpperCase()}:${_.hex(r, 2).toUpperCase()}`,
    dnt: _.pick(r, [0, 0, 0, 1]),
    connect_type: isMobile ? _.pick(r, [2, 2, 1, 0]) : _.pick(r, [0, 0, 1]),
    device_type: isMobile ? _.pick(r, [1, 1, 3]) : 3,
    ciphers: 'AES-128-GCM',
    display: isMobile ? _.pick(r, ['touch', 'touch', 'none']) : 'none',
    dpr: isMobile ? _.pick(r, [2, 2.5, 3, 3.5]) : 1,
    household_id: uid ? uid.household : `hh_${_.hex(r, 10)}`,
    sub1: opts.sub1 || `LNK-${_.hex(r, 12)}`,
    clickid: opts.clickid || _.uuid(r),
    created_at: new Date().toISOString(),
    label: `${cc} ${brand} ${model}`,
    _seed: opts.seed ?? null,
    _index: enumOn ? idx : null,
    _key: enumOn ? runKey : null,
  };

  // 派生字段同时镜像到它的线上 header 拼写
  for (const k of Object.keys(rec)) {
    if (SHORT_FIELDS.test(k) || HEADER_KEYS.has(k.toLowerCase())) continue;
    const hk = HEADER_MAP[k];
    if (hk) rec[hk] = String(rec[k] ?? '');
  }

  rec.id = recipeId(cc, `${ip}|${deviceId}`);
  if (opts.withFingerprint) rec.fingerprint = fingerprint(rec, _.rng(opts.seed == null ? undefined : [opts.seed, 17]));
  return rec;
}

/** 在国家的 ISP 段表里找覆盖该 IP 的最长前缀，返回对应运营商名（无则 null）。 */
function operatorForIp(rows, ip) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  const value = ((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3];
  let best = null;
  let bestBits = -1;
  for (const [prefix, name] of rows || []) {
    const text = String(prefix);
    const slash = text.lastIndexOf('/');
    const addr = slash === -1 ? text : text.slice(0, slash);
    // 与 util.addressIn 同口径：无掩码的 `a.b` 视为 /16
    const bits = slash === -1 ? 16 : Number(text.slice(slash + 1));
    const octets = addr.split('.').map(Number);
    if (octets.length < 2 || octets.length > 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) continue;
    if (!Number.isInteger(bits) || bits < 8 || bits > 32) continue;
    while (octets.length < 4) octets.push(0);
    const base = ((octets[0] * 256 + octets[1]) * 256 + octets[2]) * 256 + octets[3];
    const size = Math.pow(2, 32 - bits);
    if (Math.floor(value / size) === Math.floor(base / size) && bits > bestBits) {
      bestBits = bits;
      best = name;
    }
  }
  return best;
}

/** 在品牌 × 机型清单里找第一个匹配外壳的机型，返回 [品牌, 机型, 外壳, 类别]。
 * 按机型过滤（而非品牌）：同品牌多外壳时不会串壳，指定外壳时只命中真正该外壳的机型。 */
function pickModelWithShell(r, p, shell) {
  const hits = [];
  for (const [b, rows] of Object.entries(p.model)) {
    for (const [m, s, cat] of rows) if (s === shell) hits.push([b, m, s, cat]);
  }
  return hits.length ? _.pick(r, hits) : null;
}

/* ---------- 批量 / 流式 ---------- */

/**
 * 生成 N 条。country 为固定国家会得到 N 个该国的不同用户；
 * 不传则按权重混合。可选 only 收窄池。`onRecord` 回调用于逐条处理大集合。
 */
function makeIdentities(count, opts = {}) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  const fixedIp = opts.ip ? opts.ip : null;
  const out = [];
  for (let i = 0; i < n; i++) {
    const seed = opts.seed == null ? null : [opts.seed, i];
    let base = { ...opts, seed };
    if (fixedIp) delete base.proxies;
    if (!fixedIp && opts.proxies && opts.proxies.length) {
      const proxy = opts.proxies[i % opts.proxies.length];
      base = { ...base, ip: proxy.ip, country: proxy.geo || proxy.country || opts.country };
    }
    const rec = makeIdentity(base);
    if (opts.onRecord) opts.onRecord(rec, i);
    else out.push(rec);
  }
  return out;
}

/* ---------- 绑定解析 ---------- */

/** {{name}} / {{name|b64}}：从记录取值，未知字段给空串。 */
function resolve(rec, value) {
  if (rec == null) return String(value ?? '');
  return String(value ?? '').replace(/\{\{\s*([a-z0-9_-]+)\s*(?:\|\s*([a-z0-9_]+))?\s*\}\}/gi, (m, name, fmt) => {
    let v = rec[name] ?? rec[ALIAS[name.toLowerCase()]];
    if (v == null) {
      const lower = name.toLowerCase();
      const hit = Object.keys(rec).find((k) => k.toLowerCase() === lower);
      if (hit) v = rec[hit];
    }
    if (v == null) return '';
    return fmt === 'b64' ? Buffer.from(String(v)).toString('base64') : String(v);
  });
}

/** 列出可绑定键和示例值（供 UI/自检）。 */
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

module.exports = { makeIdentity, makeIdentities, resolve, keyCatalog, recipeId, HEADER_MAP, ALIAS };
