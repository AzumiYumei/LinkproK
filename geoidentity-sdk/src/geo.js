'use strict';
/**
 * 地区选择与派生：从国家包抽出语言、城市/时区/邮编/区号，或在真实 ISP 段内造地址。
 * 所有派生都只读同一个国家包，这是"自洽"的来源。
 */
const { MARKETS, PACKS } = require('./data');
const _ = require('./util');

function pack(cc) {
  if (cc == null) return null;
  return MARKETS[String(cc).toUpperCase()] || null;
}

function ccList() {
  return Object.keys(MARKETS);
}

/** 随机国家（按 density 权重）；地区池可被 override 收窄。 */
function weightedCountry(r, cc, only) {
  if (cc) {
    const p = pack(cc);
    if (!p) throw new Error(`未知国家包: ${cc}`);
    return [String(cc).toUpperCase(), p];
  }
  const list = (only && only.length ? only.map((c) => String(c).toUpperCase()) : ccList()).filter((c) => MARKETS[c]);
  if (!list.length) throw new Error(`没有可用国家包: ${only && only.join(',')}`);
  const k = _.weighted(r, list.map((c) => [c, MARKETS[c].density || 1]));
  return [k, MARKETS[k]];
}

/** 加权 locale，双语市场按 35% 出第二语言。 */
function locale(p, r) {
  const alt = p.alt || [];
  if (alt.length && r() < 0.35) return _.pick(r, alt);
  return p.lang;
}

/** 城市行：[城市, 时区, 邮编样式, 区号]。 */
function city(p, r) {
  return _.pick(r, p.cities);
}

/** 加权抽一个 IANA 时区（按城市覆盖面），给只关心时区、不要整条记录的调用方。 */
function timezone(p, r) {
  const counts = new Map();
  for (const [, tz] of p.cities) counts.set(tz, (counts.get(tz) || 0) + 1);
  return _.weighted(r, [...counts.entries()].map(([tz, w]) => [tz, w]));
}

/** 当地作息权重，带随机抖动；同一国家两次抽样时钟不会完全一样。 */
function hourWeight(p, hour, r) {
  const base = p.hours[((hour % 24) + 24) % 24];
  return base * (0.75 + r() * 0.5);
}

/** 在国家的真实住宅段内合成一个地址。 */
function syntheticIp(p, r) {
  const [prefix] = _.pick(r, p.isp);
  return _.addressIn(prefix, r);
}

/** 从国家 ISP 段推一个运营商/ISP 名。 */
function operator(p, r) {
  return _.pick(r, p.isp)[1];
}

/** MTU 按链路类型给（Wi-Fi 局域网 vs 移动无线）。 */
function mtu(r) {
  return 1400 + Math.floor(r() * 100);
}

/** 入参若是合法 IPv4 就归一化为字符串，否则 null。 */
function geoOfIp(ip) {
  return _.isIPv4(ip) ? String(ip) : null;
}

module.exports = {
  pack, ccList, weightedCountry, locale, city, timezone, hourWeight, syntheticIp, operator, mtu, geoOfIp, PACKS, MARKETS,
};
