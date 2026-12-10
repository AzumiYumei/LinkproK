'use strict';
/**
 * geoidentity — 地区自洽的虚假用户信息 SDK。
 *
 * 给它一个地区，拿回一份彼此咬合的虚构用户（IP、ISP、城市、邮编、区号、
 * 时区、语言、设备、UA、GAID…）。要么当测试数据，要么直接灌进代理/爬虫
 * 的指纹层。
 *
 *   const geoId = require('geoidentity');
 *   const u = geoId.generate({ country: 'DE' });
 *   geoId.resolve(u, '{{User-Agent}}');   // 同一条记录的 UA
 *
 * 全部能力见 README。零依赖、离线、可复现（出 seed）。
 */
const _ = require('./util');
const geoData = require('./geo');
const data = require('./data');
const core = require('./identity');
const { fingerprint, injectSource } = require('./verify');
const ua = require('./ua');

/** 可用国家代码（大写的 ISO-3166 两位）。 */
const countries = () => geoData.ccList();

/** 国家 meta（语言、城市、是否支持等），未知返回 null。 */
function country(cc) {
  const p = geoData.pack(cc);
  if (!p) return null;
  return {
    cc: String(cc).toUpperCase(),
    lang: p.lang,
    alt: p.alt || [],
    cities: p.cities.map((c) => c[0]),
    timezones: [...new Set(p.cities.map((c) => c[1]))],
    regions: p.regions,
    density: p.density,
    brands: Object.keys(p.model),
    isps: p.isp.map(([, n]) => n),
  };
}

/**
 * 生成一份身份。
 *
 * 枚举模式（index/key）：给每个槽位一个序号，把「序号 × 任务键」经双射映射成
 * 唯一家庭地址与设备号——大任务里同键不重复、跨任务不重样。index 超出该国
 * 容量时按模回绕（不再保证唯一，调用方应先比对 `capacity(cc)`）。
 *
 * @param {object} opts { country, kind, os, ip, seed, only, withFingerprint,
 *                        index, key, deviceSeed }
 */
function generate(opts = {}) {
  return core.makeIdentity(normalizeOpts(opts));
}

/** 批量生成；大集合可传 onRecord 逐条处理、不攒数组。 */
function generateMany(count, opts = {}) {
  return core.makeIdentities(count, normalizeOpts(opts));
}

/** 把记录渲染进模板串/对象（{{键}}、{{键|b64}}）。 */
function resolve(rec, value) {
  return core.resolve(rec, value);
}

/** 一次渲染整份对象（浅层键值），返回新对象。 */
function fill(rec, obj = {}) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[k] = core.resolve(rec, v);
  return out;
}

/** 记录 → 请求头（按线上 header 名），只取 ua/lang/ip 等常用项。 */
function headers(rec, extra = {}) {
  const base = {
    'User-Agent': rec.ua,
    'Accept-Language': rec.lang,
    'X-Forwarded-For': rec.ip,
    'X-Device-Id': rec.device_id,
  };
  for (const [k, v] of Object.entries(extra)) base[k] = core.resolve(rec, v);
  return base;
}

/** 浏览器端一致性对象（navigator/screen/tz/canvas）。 */
function fingerprintOf(rec, seed) {
  return fingerprint(rec, _.rng(seed == null ? [rec.device_id] : seed));
}

/** 可直接 evaluateOnNewDocument 的注入脚本。 */
function injectScript(rec) {
  return injectSource(fingerprintOf(rec));
}

/** 可绑定键目录（拒绝空格、大小写归一），供表单校验。 */
function keys(sample) {
  return core.keyCatalog(sample || generate({ country: 'US' }));
}

/** A country's announced prefix rows (`[prefix, operator]`), or `[]`. */
function prefixes(cc) {
  const p = cc ? geoData.pack(String(cc).toUpperCase()) : null;
  return p && Array.isArray(p.isp) ? p.isp : [];
}

/** A country's enumerable household capacity: prefix rows × 64516 usable
 * hosts per /16. This is the ceiling on non-repeating `index` values. */
function capacity(cc) {
  return _.addressSpace(prefixes(cc));
}

function isKey(name, sample) {
  return keys(sample).some((k) => k.key === String(name).toLowerCase());
}

const RECIPE = /^[A-Z]{2}[0-9a-f]{8}$/;
const isRecipeId = (id) => RECIPE.test(String(id));

const AVAILABLE = Object.freeze({ countries: countries(), all: geoData.ccList() });

function normalizeOpts(opts = {}) {
  const out = {};
  if (opts.country != null) {
    const cc = String(opts.country).toUpperCase();
    geoData.pack(cc) || (() => { throw new Error(`未知国家包: ${opts.country}`); })();
    out.country = cc;
  }
  if (opts.cc != null) out.country = String(opts.cc).toUpperCase();
  if (opts.kind != null) {
    if (opts.kind !== 'mobile' && opts.kind !== 'ctv') throw new Error(`kind 只能是 ctv/mobile，收到 ${opts.kind}`);
    out.kind = opts.kind;
  }
  if (opts.os != null) out.os = opts.os;
  if (opts.category != null) out.category = opts.category;
  if (opts.ipSource != null) out.ipSource = opts.ipSource;
  if (opts.seed != null) out.seed = opts.seed;
  if (opts.index != null) {
    const idx = Number(opts.index);
    if (!Number.isFinite(idx)) throw new Error(`index 必须是数字: ${opts.index}`);
    out.index = Math.floor(idx);
  }
  if (opts.key != null) out.key = Number(opts.key) | 0;
  if (opts.deviceSeed != null) {
    const d = Number(opts.deviceSeed);
    if (!Number.isFinite(d)) throw new Error(`deviceSeed 必须是数字: ${opts.deviceSeed}`);
    out.deviceSeed = Math.floor(d);
  }
  if (opts.ip != null) {
    _.isIPv4(opts.ip) || (() => { throw new Error(`不是合法 IPv4: ${opts.ip}`); })();
    out.ip = opts.ip;
  }
  if (opts.only != null) {
    out.only = [].concat(opts.only).map((c) => String(c).toUpperCase());
    for (const c of out.only) geoData.pack(c) || (() => { throw new Error(`未知国家包: ${c}`); })();
  }
  if (opts.withFingerprint) out.withFingerprint = true;
  if (opts.sub1) out.sub1 = opts.sub1;
  if (opts.clickid) out.clickid = opts.clickid;
  if (opts.timezone) out.timezone = opts.timezone;
  if (opts.proxies) out.proxies = opts.proxies;
  return out;
}
module.exports = {
  generate,
  generateMany,
  resolve,
  fill,
  headers,
  fingerprint: fingerprintOf,
  injectScript,
  keys,
  isKey,
  countries,
  country,
  prefixes,
  capacity,
  isRecipeId,
  AVAILABLE,
  HEADER_MAP: core.HEADER_MAP,
  ALIAS: core.ALIAS,
  recipeId: core.recipeId,
  // 低层件，供需要自定义外壳/字段的高级用法
  data,
  TV_SHELLS: ua.TV_SHELLS,
  geo: geoData,
  util: _,
};
