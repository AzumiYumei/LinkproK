'use strict';
/**
 * 系统外壳与 UA —— 每个外壳的 UA 都按真实证据表构造。
 *
 * 证据来源（2026-11 核对）：
 *   - FlickReels 成功样本（Tizen 6.0 + SamsungBrowser/3.0）
 *   - KalosTV / 通用 GCD 成功样本（Tizen 10.0 + 130.0.6723.116/10.0）
 *   - SignalHub 部署池/快照（Tizen 8.0 → 108.0.5359.1/8.0、9.0 → 120.0.6099.5/9.0、
 *     SamsungBrowser/9.0 Tizen 10.0；webOS Chrome/120.0.6099.270）
 *   - 本仓库早期脚本样例（Roku DVP-9.10、Fire OS Silk、Tizen 6.0 第二形态、
 *     webOS Chrome 87/94）——未与现场观测独立对照，按同语法构造
 *
 * 每个构造器返回 { ua, osVersion, hardware }，UA 与 os_version、机型三者同源：
 * 首部字段不会出现「os_version=8 而 UA 写着 Tizen 6.0」的矛盾。Tizen/webOS 版本号
 * 只取核实的世代，并按机型上市年份配对，不产生「2020 款电视跑 Tizen 10.0」这类时代错位。
 *
 * 设备类别校验：tizen / webos / roku / fireos / androidtv 全部通过 SignalHub 的电视判定
 * （tizen|web0s|android tv|google tv|AFT|roku dvp 标记且不含 handheld 词）。
 * 经典 Chromecast 的 CrKey 形态不在该判定规则覆盖内，且生产池无样本，故不再生成。
 */
const _ = require('./util');

/* ---------- Tizen（三星） ---------- */
/** 世代 → UA（同世代多个观测形态都保留；6.0 第二形态出自本仓库早期脚本样例）。 */
const TIZEN_UA = {
  '6.0': [
    'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/3.0 TV Safari/537.36',
    'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) 76.0.3809.146/6.0 TV Safari/537.36',
  ],
  '8.0': [
    'Mozilla/5.0 (SMART-TV; LINUX; Tizen 8.0) AppleWebKit/537.36 (KHTML, like Gecko) 108.0.5359.1/8.0 TV Safari/537.36',
  ],
  '9.0': [
    'Mozilla/5.0 (SMART-TV; LINUX; Tizen 9.0) AppleWebKit/537.36 (KHTML, like Gecko) 120.0.6099.5/9.0 TV Safari/537.36',
  ],
  '10.0': [
    'Mozilla/5.0 (SMART-TV; LINUX; Tizen 10.0) AppleWebKit/537.36 (KHTML, like Gecko) 130.0.6723.116/10.0 TV Safari/537.36',
    'Mozilla/5.0 (SMART-TV; Linux; Tizen 10.0) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/9.0 Chrome/130.0.6723.116 TV Safari/537.36',
  ],
};

/** 机型 → 允许的 Tizen 世代：DU 系列（2024）取 8/9/10 世代（与 SignalHub 设备池的
 * 现代形态一致）；TU 系列（2020）、Q60A/B（2021/22）取 6.0。 */
function tizenVersionsFor(model) {
  if (/^(UN|UA|UE|UQ)?\d*[A-Z]?D[UK]/.test(model) || /Q60D|Q70D|S90D/.test(model)) return ['8.0', '9.0', '10.0'];
  return ['6.0'];
}

/* ---------- webOS（LG） ---------- */
/** 世代 → UA（Chrome 版本与世代严格配对，无随机组合；120 形态见 SignalHub 设备池，87/94 见桥接样例）。 */
const WEBOS_UA = {
  '6': [
    'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/87.0.4280.88 Safari/537.36 WebAppManager',
  ],
  '22': [
    'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/94.0.4606.110 Safari/537.36 WebAppManager',
  ],
  '23': [
    'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.5359.128 Safari/537.36 WebAppManager',
  ],
  '24': [
    'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.270 Safari/537.36 WebAppManager',
  ],
};

/** 机型 → webOS 世代：C4/B4/G4（2024）→ 24；UR7/UR8/UR9（2023）→ 23；C2/G2（2022）→ 22；其余 6（2020–21 机型）。 */
function webosVersionsFor(model) {
  if (/C4|G4|B4/.test(model)) return ['24'];
  if (/UR7|UR8|UR9/.test(model)) return ['23'];
  if (/C2|G2/.test(model)) return ['22'];
  return ['6'];
}

/* ---------- Roku ---------- */
/**
 * `Roku/DVP-<os> (<build>)` 是 Roku OS 的规范 UA 形态（判定器按 \broku/(dvp|dtv) 匹配）。
 * 9.10 串取自本仓库早期脚本样例（未独立核实）；12.0 沿用同一语法结构（build 号按 Roku 固件命名惯例）。
 */
const ROKU_UA = {
  '9.10': 'Roku/DVP-9.10 (519.10E04111A)',
  '12.0': 'Roku/DVP-12.0 (4218.12E04120A)',
};

/* ---------- Fire OS（亚马逊） ---------- */
/**
 * 采用 Silk 浏览器形态（WebView 形态带 Mobile 词会被判定器按 handheld 排除）。
 * AFTMM/AFTKA 两串取自本仓库早期脚本样例，未独立核实。
 */
const FIREOS_UA = {
  AFTMM: [
    {
      ua: 'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7233) AppleWebKit/537.36 (KHTML, like Gecko) Silk/125.5.2 like Chrome/125.0.6422.147 Safari/537.36',
      osVersion: '9',
    },
  ],
  AFTKA: [
    {
      ua: 'Mozilla/5.0 (Linux; Android 7.1.2; AFTKA Build/NS6547) AppleWebKit/537.36 (KHTML, like Gecko) Silk/98.2.2 like Chrome/98.0.4758.101 Safari/537.36',
      osVersion: '7.1.2',
    },
  ],
};

/* ---------- Android TV / Google TV ---------- */
/**
 * 设备名必须携带 `Android TV` / `Google TV` 平台词（判定器据此归类）。
 * Chrome 浏览器形态（无 Mobile 后缀）是 Android TV 上浏览器的真实 UA 结构。
 * 表内两行按同名产品的系统世代构造（未独立核实）；其余机型走通用兜底。
 */
const ANDROIDTV_UA = {
  'SHIELD Android TV': [
    {
      ua: 'Mozilla/5.0 (Linux; Android 11; SHIELD Android TV Build/RQ1A.210105.003) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36',
      osVersion: '11',
    },
    {
      ua: 'Mozilla/5.0 (Linux; Android 9; SHIELD Android TV Build/PPR1.180610.011) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/74.0.3729.157 Safari/537.36',
      osVersion: '9',
    },
  ],
  'Chromecast with Google TV': [
    {
      ua: 'Mozilla/5.0 (Linux; Android 12; Chromecast with Google TV Build/STTE.220621.001) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/110.0.5481.154 Safari/537.36',
      osVersion: '12',
    },
    {
      ua: 'Mozilla/5.0 (Linux; Android 10; Chromecast with Google TV Build/QTS1.210311.008) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/83.0.4103.106 Safari/537.36',
      osVersion: '10',
    },
  ],
};

/** Android 版本 → 系统 Build 串（AOSP 命名惯例）与合理的 Chrome 版本区间。 */
const ATV_BUILDS = {
  10: 'QT1A.200402.002',
  11: 'RQ1A.210105.003',
  12: 'SP1A.210812.016',
};
const ATV_CHROME = { 10: [83, 92], 11: [92, 104], 12: [104, 118] };

/* ---------- 外壳构造器 ---------- */
/**
 * 每个构造器返回 { ua, osVersion, hardware }：
 *   ua        完整 User-Agent（来自证据表，逐字或同语法）
 *   osVersion 写入首部字段的系统版本（与 UA 内字面量一致）
 *   hardware  UA 中展示的硬件名（电视可能显示短硬件串而非营销名）
 */
const TV_SHELLS = {
  tizen(r, lang, model) {
    const ver = _.pick(r, tizenVersionsFor(model || ''));
    return { ua: _.pick(r, TIZEN_UA[ver]), osVersion: ver, hardware: null };
  },
  webos(r, lang, model) {
    const ver = _.pick(r, webosVersionsFor(model || ''));
    return { ua: _.pick(r, WEBOS_UA[ver]), osVersion: ver, hardware: null };
  },
  roku(r, lang, model) {
    const ver = _.pick(r, Object.keys(ROKU_UA));
    return { ua: ROKU_UA[ver], osVersion: ver, hardware: model };
  },
  fireos(r, lang, model) {
    const rows = FIREOS_UA[model] || FIREOS_UA.AFTMM;
    const hit = _.pick(r, rows);
    return { ua: hit.ua, osVersion: hit.osVersion, hardware: model };
  },
  androidtv(r, lang, model) {
    const rows = ANDROIDTV_UA[model];
    if (rows) {
      const hit = _.pick(r, rows);
      return { ua: hit.ua, osVersion: hit.osVersion, hardware: model };
    }
    // 未知机型兜底：设备名用平台词 "Android TV"（营销型号保留在记录字段里，
    // 判定器按平台词归类）；Chrome 版本按 Android 版本区间取值。
    const ver = _.pick(r, [10, 11, 12]);
    const [lo, hi] = ATV_CHROME[ver];
    return {
      ua: `Mozilla/5.0 (Linux; Android ${ver}; Android TV Build/${ATV_BUILDS[ver]}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${_.int(r, lo, hi)}.0.${_.int(r, 4000, 6000)}.${_.int(r, 80, 200)} Safari/537.36`,
      osVersion: ver,
      hardware: model,
    };
  },
};

/**
 * 移动端外壳（浏览器 UA）。安卓版本由调用方指定，保证与 os_version 字段同源。
 * @param {function} r
 * @param {string} model 手机营销名，如 "moto g54"
 * @param {number|string} osv Android 主版本
 */
function mobile(r, model, osv) {
  const os = osv == null ? _.pick(r, [10, 11, 12, 13, 14]) : osv;
  const chrome = `${_.int(r, 96, 129)}.0.${_.int(r, 4000, 6800)}.${_.int(r, 60, 210)}`;
  return {
    ua: `Mozilla/5.0 (Linux; Android ${os}; ${model}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Mobile Safari/537.36`,
    osVersion: os,
  };
}

/** 品牌 OUI（MAC 前三段），让 MAC 看起来是那家厂的设备。 */
const OUI = {
  Samsung: '8C:79:F5', LG: 'A8:23:FE', Roku: 'CC:6D:A0', Amazon: '68:54:FD', Google: 'F4:F5:D8',
  NVIDIA: '00:04:4B', Sony: '78:84:3C', Philips: '54:2A:1B', TCL: '8C:79:F5', Vizio: 'D8:6C:63',
  Panasonic: 'AC:5F:3E', Hisense: '30:74:96', Sharp: '4C:AA:16', Mi: '64:CC:2E', OnePlus: '94:65:2D',
  Xiaomi: '64:B4:73', Redmi: '64:B4:73', realme: '74:AC:B9', OPPO: '34:CE:00', vivo: '3C:E1:A1',
  samsung: '8C:79:F5', motorola: '24:DA:9B', Nokia: '00:1E:9C', TECNO: 'D8:32:14', Infinix: 'B4:C3:D9',
  Wiko: '60:FD:A6', Polytron: '00:1A:79', Coocaa: '14:CF:92',
};

module.exports = { TV_SHELLS, mobile, OUI };
