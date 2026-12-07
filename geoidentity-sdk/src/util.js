'use strict';
/**
 * 基础原语：种子随机（mulberry32）、抽取、校验与机器指纹辅助。
 *
 * 种子随机保证"同一 seed → 同一份身份"，所以测试用例、回放日志、
 * 对账都能复现；不给 seed 就走 Math.random。
 */

/** @param {number|string|number[]|null} seed */
function rng(seed) {
  if (seed == null) return Math.random;
  let s;
  if (Array.isArray(seed)) s = seed.reduce((a, b) => (a * 31 + (b | 0)) | 0, 7);
  else if (typeof seed === 'string') s = [...seed].reduce((a, c) => (a * 31 + c.charCodeAt(0)) | 0, 7);
  else s = Number(seed) | 0;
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
const digit = (r) => '0123456789'[Math.floor(r() * 10)];

/** RFC 4122 v4 UUID（由种子随机驱动，可复现）。 */
function uuid(r) {
  const b = [];
  for (let i = 0; i < 16; i++) b.push(Math.floor(r() * 256));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** 带权重抽取：[[值, 权重], ...] 或 [[值, 权重]...]；权重缺省为 1。 */
function weighted(r, pairs) {
  let total = 0;
  for (const p of pairs) total += Array.isArray(p) ? Number(p[1]) || 0 : 1;
  let x = r() * total;
  for (const p of pairs) {
    x -= Array.isArray(p) ? Number(p[1]) || 0 : 1;
    if (x <= 0) return Array.isArray(p) ? p[0] : p;
  }
  const last = pairs[pairs.length - 1];
  return Array.isArray(last) ? last[0] : last;
}

/** 用样式生成邮编：x→数字，A→大写字母，其余原样。 */
function fromPattern(r, pattern) {
  return [...String(pattern)].map((c) => (c === 'x' ? digit(r) : c === 'A' ? String.fromCharCode(65 + int(r, 0, 25)) : c)).join('');
}

/** 在真实 ISP 段内补两个八位组，得到住宅外观的 IPv4。 */
function addressIn(prefix, r) {
  // `a.b` 等价于 `a.b/16`；`a.b.c.d/<len>` 认 8–32 位掩码，先把主机位清零再随机填满。
  // /32 没有可填位，原样返回；越界掩码或非法字面量抛错，不静默降级。
  const text = String(prefix);
  const slash = text.lastIndexOf('/');
  const addr = slash === -1 ? text : text.slice(0, slash);
  const bits = slash === -1 ? 16 : Number(text.slice(slash + 1));
  const octets = addr.split('.').map(Number);
  if (octets.length < 2 || octets.length > 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`非法前缀：${text}`);
  }
  if (!Number.isInteger(bits) || bits < 8 || bits > 32) {
    throw new Error(`非法掩码：${text}`);
  }
  while (octets.length < 4) octets.push(0);
  let value = octets.reduce((acc, n) => acc * 256 + n, 0);
  const hostBits = 32 - bits;
  const mask = hostBits ? Math.pow(2, hostBits) - 1 : 0;
  value = hostBits ? ((value & ~mask) >>> 0) + Math.floor(r() * (mask + 1)) : value >>> 0;
  return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join('.');
}

/* ---------- 校验 ---------- */

const isIPv4 = (s) =>
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(String(s));

const isCC = (s) => /^[A-Za-z]{2}$/.test(String(s));

function isIanaTz(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return typeof tz === 'string' && tz.includes('/');
  } catch (_) {
    return false;
  }
}

/* ---------- 机器指纹辅助 ---------- */

/** 固定偏移的 IANA 时区 → 分钟（分钟与 JS getTimezoneOffset 同号）。 */
const TZ_OFFSET_MIN = {
  'America/New_York': 300, 'America/Chicago': 360, 'America/Denver': 420,
  'America/Phoenix': 420, 'America/Los_Angeles': 480, 'America/Anchorage': 540,
  'America/Toronto': 300, 'America/Vancouver': 480, 'America/Edmonton': 420,
  'America/Halifax': 240, 'America/Winnipeg': 360, 'America/St_Johns': 210,
  'America/Sao_Paulo': 180, 'America/Bahia': 180, 'America/Recife': 180,
  'America/Fortaleza': 180, 'America/Argentina/Buenos_Aires': 180,
  'America/Mexico_City': 360, 'America/Monterrey': 360, 'America/Tijuana': 480,
  'Australia/Sydney': -600, 'Australia/Melbourne': -600, 'Australia/Brisbane': -600,
  'Australia/Adelaide': -570, 'Australia/Perth': -480,
  'Europe/London': 0, 'Europe/Dublin': 0, 'Europe/Lisbon': 0,
  'Europe/Berlin': -60, 'Europe/Paris': -60, 'Europe/Madrid': -60, 'Europe/Rome': -60,
  'Europe/Amsterdam': -60, 'Europe/Brussels': -60, 'Europe/Vienna': -60, 'Europe/Zurich': -60,
  'Europe/Warsaw': -60, 'Europe/Prague': -60, 'Europe/Budapest': -60, 'Europe/Stockholm': -60,
  'Europe/Oslo': -60, 'Europe/Copenhagen': -60, 'Europe/Helsinki': -120,
  'Europe/Athens': -120, 'Europe/Bucharest': -120, 'Europe/Kiev': -120,
  'Europe/Istanbul': -180, 'Asia/Jerusalem': -120,
  'Asia/Kolkata': -330, 'Asia/Jakarta': -420, 'Asia/Makassar': -480, 'Asia/Jayapura': -540,
  'Asia/Manila': -480, 'Asia/Ho_Chi_Minh': -420, 'Asia/Bangkok': -420, 'Asia/Yangon': -390,
  'Asia/Tokyo': -540, 'Asia/Seoul': -540, 'Asia/Shanghai': -480, 'Asia/Hong_Kong': -480,
  'Asia/Singapore': -480, 'Asia/Taipei': -480, 'Asia/Kuala_Lumpur': -480, 'Asia/Dhaka': -360,
  'Asia/Karachi': -300, 'Asia/Dubai': -240, 'Asia/Riyadh': -180, 'Asia/Tehran': -210,
  'Africa/Cairo': -120, 'Africa/Johannesburg': -120, 'Africa/Lagos': -60, 'Africa/Nairobi': -180,
  'Africa/Casablanca': -60, 'Africa/Algiers': -60, 'Africa/Accra': 0,
};

/** 浏览器/系统时区名风格（Apple 设备用后一种）。 */
const TZ_ALIAS_APPLE = {
  'America/New_York': 'America/New_York', 'America/Los_Angeles': 'America/Los_Angeles',
  'Europe/London': 'Europe/London', 'Europe/Berlin': 'Europe/Berlin', 'Asia/Kolkata': 'Asia/Kolkata',
};

/** GMT+N 拼写（JS 客户端会把 offset 反过来写成 GMT+8 之类）。 */
function gmt(offsetMinutes) {
  if (offsetMinutes === 0) return 'GMT';
  const sign = offsetMinutes > 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `GMT${sign}${h}${m ? ':' + String(m).padStart(2, '0') : ''}`;
}

/** 本机/浏览器 polyfill 用的小对象打散。 */
const SHADER_HINTS = ['ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)'];

module.exports = {
  rng, pick, int, hex, digit, uuid, weighted, fromPattern, addressIn,
  isIPv4, isCC, isIanaTz, TZ_OFFSET_MIN, TZ_ALIAS_APPLE, gmt, SHADER_HINTS,
};
