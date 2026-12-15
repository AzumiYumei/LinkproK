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

/** 时区在某一时刻的真实 UTC 偏移（分钟，与本机 getTimezoneOffset 同号，西为正；含夏令时）。
 * 失败（未知时区/无 Intl）返回 null，由调用方回退固定表。按小时缓存，发送热路径只付一次 Intl 成本。 */
const _offsetFmt = new Map();
const _offsetCache = new Map();
function offsetMinutes(tz, ms = Date.now()) {
  if (!tz) return null;
  const hour = Math.floor(ms / 3600000);
  const key = `${tz}|${hour}`;
  if (_offsetCache.has(key)) return _offsetCache.get(key);
  let v = null;
  try {
    let f = _offsetFmt.get(tz);
    if (!f) {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit',
        day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
      });
      _offsetFmt.set(tz, f);
    }
    const p = {};
    for (const part of f.formatToParts(ms)) if (part.type !== 'literal') p[part.type] = part.value;
    const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
    v = Math.round((Math.floor(ms / 1000) * 1000 - asUTC) / 60000);
  } catch {
    v = null;
  }
  if (_offsetCache.size > 4096) _offsetCache.clear();
  _offsetCache.set(key, v);
  return v;
}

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

/* ---------- 确定性枚举（无重复家庭地址分配） ---------- */

/**
 * 稳定的 32 位字符串散列（FNV-1a + 尾部混合），带 salt 出互不相关的种子。
 * 用作枚举的最小随机性来源：同 (str, salt) 恒定，跨进程一致。
 */
function hash32(str, salt = 0) {
  let h = (2166136261 ^ (salt | 0)) | 0;
  const s = String(str);
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  h ^= h >>> 15;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** 16 位 Feistel 网络（4 轮 8 位半块）：与 [0, 65536) 一一映射，用于前缀内打散。 */
function feistel16(i, key = 0) {
  let L = (i >> 8) & 0xff;
  let R = i & 0xff;
  let k = key | 0;
  for (let round = 0; round < 4; round++) {
    const f = (Math.imul(R + k + round * 0x9e37, 0x85ebca6b) >>> 11) & 0xff;
    const t = L ^ f;
    L = R;
    R = t;
    k = (Math.imul(k, 0x9e3779b9) + 0x7f4a7c15 + round) | 0;
  }
  return ((L << 8) | R) & 0xffff;
}

/** feistel16 的逆置换（测试与反查用）。 */
function unfeistel16(out, key = 0) {
  const ks = [];
  let k = key | 0;
  for (let round = 0; round < 4; round++) {
    ks.push(k);
    k = (Math.imul(k, 0x9e3779b9) + 0x7f4a7c15 + round) | 0;
  }
  let L = (out >> 8) & 0xff;
  let R = out & 0xff;
  for (let round = 3; round >= 0; round--) {
    const f = (Math.imul(L + ks[round] + round * 0x9e37, 0x85ebca6b) >>> 11) & 0xff;
    const t = R ^ f;
    R = L;
    L = t;
  }
  return ((L << 8) | R) & 0xffff;
}

const gcd = (a, b) => {
  while (b) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
};

/** 与 n 互质的步进 [1, n-1]，由 key 决定：n 元行置换 `(a*i+b) mod n` 的斜率。 */
function coprimeStride(n, key) {
  if (n <= 2) return 1;
  let a = 1 + (hash32(`stride:${key}`, n) % (n - 1));
  for (let k = 0; k < n && gcd(a, n) !== 1; k++) a = (a % (n - 1)) + 1;
  return a;
}

/**
 * 把一个 /16（`a.b`）折叠成 254×254 个可用主机位（/24 的 .0/.255 不用）。
 */
const HOSTS_PER_PREFIX = 254 * 254;

/** 该前缀表的地址空间大小。 */
function addressSpace(prefixes) {
  return (prefixes ? prefixes.length : 0) * HOSTS_PER_PREFIX;
}

/** 254×254 域上的 4 轮 Feistel（纯整型）：与 [0, 64516) 一一映射。
 * 不必是做 65536 域的 cycle-walk：域恰好等于主机位数量，双射由结构保证，
 * 无重试、无保底分支。 */
function feistel254x254(i, key = 0) {
  let L = Math.floor(i / 254);
  let R = i % 254;
  let k = key | 0;
  for (let round = 0; round < 4; round++) {
    const f = ((Math.imul(R + k + round * 0x9e37, 0x85ebca6b) >>> 11) & 0xff) % 254;
    const t = (L + f) % 254;
    L = R;
    R = t;
    k = (Math.imul(k, 0x9e3779b9) + 0x7f4a7c15 + round) | 0;
  }
  return L * 254 + R;
}

/** feistel254x254 的逆置换（测试与反查用）。 */
function unfeistel254x254(out, key = 0) {
  const ks = [];
  let k = key | 0;
  for (let round = 0; round < 4; round++) {
    ks.push(k);
    k = (Math.imul(k, 0x9e3779b9) + 0x7f4a7c15 + round) | 0;
  }
  let L = Math.floor(out / 254);
  let R = out % 254;
  for (let round = 3; round >= 0; round--) {
    const f = ((Math.imul(L + ks[round] + round * 0x9e37, 0x85ebca6b) >>> 11) & 0xff) % 254;
    const t = (R - f + 254) % 254;
    R = L;
    L = t;
  }
  return L * 254 + R;
}

/**
 * 确定性无重复地址枚举：第 `index` 个家庭 → 前缀表里的一个唯一地址。
 *
 * - `[0, space)` 内的不同 index 必得不同地址（行置换、主机位置换都是双射）；
 * - index ≥ space 时按模回绕（超出物理空间后无法再保证唯一，调用方应先比较容量）；
 * - 同一 (index, key) 恒定复现，key 不同则整张地址表重新打散（不同任务不重样）。
 *
 * 返回 `{ ip, row }`：row 是前缀行号，调用方把运营商名与地址对齐时用它。
 */
function enumerateAddress(prefixes, index, key = 0) {
  const n = prefixes ? prefixes.length : 0;
  if (!n) throw new Error('前缀表为空，无法枚举地址');
  const space = n * HOSTS_PER_PREFIX;
  let idx = Math.floor(Number(index) || 0) % space;
  if (idx < 0) idx += space;
  const row0 = idx % n;
  const off0 = (idx - row0) / n;
  const row = (coprimeStride(n, key) * row0 + (n === 1 ? 0 : hash32(`row:${key}`, 1) % n)) % n;
  const o = feistel254x254(off0, key);
  const c = 1 + Math.floor(o / 254);
  const d = 1 + (o % 254);
  return { ip: `${prefixes[row][0]}.${c}.${d}`, row };
}

/** 32 位域上的 6 轮 Feistel（16 位半块，纯整型）：与 [0, 2^32) 一一映射。 */
function feistel32(x, key = 0) {
  let L = (Math.floor((Number(x) || 0) >>> 0) / 65536) >>> 0;
  let R = (Number(x) || 0) >>> 0 & 0xffff;
  let k = key | 0;
  for (let round = 0; round < 6; round++) {
    const f = (Math.imul((R ^ k) >>> 0, 0x85ebca6b) >>> 16) & 0xffff;
    const t = (L ^ f) & 0xffff;
    L = R;
    R = t;
    k = (Math.imul(k, 0x9e3779b9) + 0x7f4a7c15 + round) | 0;
  }
  return ((L & 0xffff) * 65536 + (R & 0xffff)) >>> 0;
}

/** feistel32 的逆置换（测试与反查用）。 */
function unfeistel32(out, key = 0) {
  const ks = [];
  let k = key | 0;
  for (let round = 0; round < 6; round++) {
    ks.push(k);
    k = (Math.imul(k, 0x9e3779b9) + 0x7f4a7c15 + round) | 0;
  }
  let L = (Math.floor((Number(out) || 0) >>> 0) / 65536) >>> 0 & 0xffff;
  let R = (Number(out) || 0) >>> 0 & 0xffff;
  for (let round = 5; round >= 0; round--) {
    const f = (Math.imul((L ^ ks[round]) >>> 0, 0x85ebca6b) >>> 16) & 0xffff;
    const t = R ^ f;
    R = L;
    L = t;
  }
  return ((L & 0xffff) * 65536 + (R & 0xffff)) >>> 0;
}

/**
 * 由槽位序号确定地推出一户设备的 device_id 与 household_id：
 *
 * - `seed` 是任务内的槽位序号（< 2^32），`key` 是任务键（不同任务 key 不同）；
 * - 同一 (seed, key) 恒定复现——重试复用同一台设备；不同 seed 必得不同 id，
 *   因为 device 的前 8 位十六进制来自一个 32 位双射（feistel32），household 同理；
 * - 版本/变体位按 UUID 规范覆写（只动第 12、16 位十六进制，不破坏注入性）。
 */
function uidFromSeed(seed, key = 0) {
  const s = (Math.floor(Number(seed) || 0) >>> 0);
  const k = key | 0;
  const w = [0, 1, 2, 3].map((i) => feistel32(s, k + ((i + 1) * 0x9e37) | 0));
  const hex8 = (v) => (v >>> 0).toString(16).padStart(8, '0');
  let h = hex8(w[0]) + hex8(w[1]) + hex8(w[2]) + hex8(w[3]);
  h = h.slice(0, 12) + '4' + h.slice(13);
  h = h.slice(0, 16) + '89ab'[(w[0] >>> 28) & 3] + h.slice(17);
  const device = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  const hh = hex8(feistel32(s, k ^ 0x5bd1e995)) + hex8(feistel32(s, k ^ 0x27d4eb2f)).slice(0, 2);
  return { device, household: `hh_${hh.slice(0, 10)}` };
}

module.exports = {
  rng, pick, int, hex, digit, uuid, weighted, fromPattern, addressIn,
  isIPv4, isCC, isIanaTz, TZ_OFFSET_MIN, TZ_ALIAS_APPLE, offsetMinutes, gmt, SHADER_HINTS,
  hash32, feistel16, unfeistel16, feistel254x254, unfeistel254x254, feistel32, unfeistel32, uidFromSeed,
  addressSpace, enumerateAddress, HOSTS_PER_PREFIX, coprimeStride,
};
