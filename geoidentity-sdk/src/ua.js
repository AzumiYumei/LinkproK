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
/**
 * 世代 → UA。fixture 里唯一可用的 Tizen 串只有 `Tizen 2.3 ... SamsungBrowser/1.0`；
 * 其余世代的 Chrome/SamsungBrowser build 都是按同一语法合成（`SamsungBrowser/7.0` 在
 * fixture 中查无实例），`osVersion` 只跟 UA 里的 `Tizen <ver>` 字面量走。
 */
const TIZEN_UA = {
  '6.0': [
    'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/3.0 TV Safari/537.36',
    'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) 76.0.3809.146/6.0 TV Safari/537.36',
  ],
  // 合成，待证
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
/**
 * 世代 → UA，逐字取自 device-detector `tv*.yml`：检测结果（os.version）与 UA 字面量同源。
 * 注意 5 代那条检测结果是 `"5"`，不是 `5.0`；6.0 那条是 `WEBOS6.0`。
 */
const WEBOS_UA = {
  '5': [
    'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/68.0.3440.106 Safari/537.36 WebAppManager',
  ],
  '6.0': [
    'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/79.0.3945.79 Safari/537.36 HbbTV/1.5.1 ( DRM; LGE; OLED55A16LA; WEBOS6.0 03.00.12; W60_LM21U; DTV_W21U;) FVC/5.0 (LGE; WEBOS6.0 ;)',
  ],
  '22': [
    'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chr0me/87.0.4280.88 Safari/537.36 LG Browser/8.00.00(LGE; 0V50500; 04.41.33; 0x00000001; DTV_C22P); webOS.TV-2022; LG NetCast.TV-2013 Compatible (LGE, 0V50500, wireless)',
  ],
  '23': [
    'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chr0me/94.0.4606.128 Safari/537.36 LG Browser/8.00.00(LGE; 43UR78006LK; 03.31.82; 0x00000001; DTV_W23A); webOS.TV-2022; LG NetCast.TV-2013 Compatible (LGE, 43UR78006LK, wireless)',
  ],
  '24': [
    'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chr0me/108.0.5359.211 Safari/537.36 LG Browser/8.00.00(LGE; 43UT81006LA; 23.20.65; 0x00000001; DTV_W24P); webOS.TV-2022; LG NetCast.TV-2013 Compatible (LGE, 43UT81006LA, wired)',
  ],
};

/**
 * 机型 → webOS 世代，从新到旧排：C1（6.0）会被 C4 规则先截，所以 C1 只能落在 6.0 的
 * 分支里；NANO 也不整族算 6.0（NANO80 是 2020 机，真实为 5）。
 */
function webosVersionsFor(model) {
  if (/C4|B4|G4|UT8/.test(model)) return ['24'];
  if (/UR7|UR8|UR9|QNED/.test(model)) return ['23'];
  if (/C2|G2/.test(model)) return ['22'];
  if (/C1|NANO8[1-9]|UP/.test(model)) return ['6.0'];
  return ['5'];
}

/* ---------- Roku ---------- */
/**
 * `Roku/DVP-<os> (<build>)` 是 Roku OS 的规范 UA 形态。
 * 只有前两条是 fixture 逐字；其余按同一 DVP 语法构造（非逐字）。
 */
const ROKU_UA = {
  '5.2': 'Roku/DVP-5.2 (025.02E03197A)',
  '7.70': 'Roku4640X/DVP-7.70 (297.70E04154A)',
  '13.1': 'Roku/DVP-13.1 (4218.13E04131A)',
  '14.0': 'Roku/DVP-14.0 (4218.14E04140A)',
  '15.1': 'Roku/DVP-15.1 (4218.15E04151A)',
};

/** 机型 → 可用的 Roku 串：4640X 只有 7.70（UA 里也带该硬件名），其余走现代代际（14.0/15.1 为主，13.1 次之）。 */
function rokuVersionsFor(model) {
  return /^4640X$/.test(model || '') ? ['7.70'] : ['14.0', '15.1', '14.0', '13.1'];
}

/* ---------- Fire OS（亚马逊） ---------- */
/**
 * 采用 Silk 浏览器形态（WebView 形态带 Mobile 词，判定器靠 AFT 前缀仍能识别）。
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
  // fixture 逐字：带 `; wv)` 与 `Mobile` 的 WebView 形态，靠 AFT 词仍判 android
  AFTKM: [
    {
      ua: 'Mozilla/5.0 (Linux; Android 11; AFTKM Build/RS8101.1849N; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/112.0.5615.197 Mobile Safari/537.36 cordova-amazon-fireos/3.4.0 AmazonWebAppPlatform/3.4.0;2.0',
      osVersion: '11',
    },
  ],
};

/* ---------- Android TV / Google TV ---------- */
/**
 * 设备名必须携带 `Android TV` / `Google TV` 平台词（判定器据此归类）。
 * 一律用 `; wv)` WebView 形态、不带 `Mobile`（fixture 里 Philips/Haier/BLAUPUNKT/KIVI
 * 四条实测串都是这个形状，带 `Mobile` 的同品牌 Android 10 那条才是误配）。
 * 这四条是 fixture 逐字；SHIELD / Chromecast 的旧两行按同名产品系统世代构造。
 */
const ANDROIDTV_UA = {
  'Philips UHD Android TV': [
    {
      ua: 'Mozilla/5.0 (Linux; Android 11; Philips UHD Android TV Build/RTM2.210929.098; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/105.0.5195.136 YaBrowser/23.1.0.62 (lite) TV Safari/537.36',
      osVersion: '11',
    },
  ],
  'BLAUPUNKT 4K Android TV': [
    {
      ua: 'TV Bro/1.0 Mozilla/5.0 (Linux; Android 9; BLAUPUNKT 4K Android TV Build/PTO6.200304.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/88.0.4324.93 Safari/537.36',
      osVersion: '9',
    },
  ],
  'KIVI 2K Android TV': [
    {
      ua: 'TV Bro/1.0 Mozilla/5.0 (Linux; Android 9; KIVI 2K Android TV Build/PTO6.200622.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/93.0.4577.62 Safari/537.36',
      osVersion: '9',
    },
  ],
  'Haier Android TV DVB2K': [
    {
      ua: 'Mozilla/5.0 (Linux; Android 11; Haier Android TV DVB2K Build/RTM5.220609.084; wv) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/112.0.5615.135  Safari/537.36',
      osVersion: '11',
    },
  ],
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
    const ver = _.pick(r, rokuVersionsFor(model));
    return { ua: ROKU_UA[ver], osVersion: ver, hardware: model };
  },
  fireos(r, lang, model) {
    const rows = FIREOS_UA[model];
    if (rows) {
      const hit = _.pick(r, rows);
      return { ua: hit.ua, osVersion: hit.osVersion, hardware: model };
    }
    // 未列机型：现场插值，始终带本机名，不再回落到别的机型
    return {
      ua: `Mozilla/5.0 (Linux; Android 9; ${model}) AppleWebKit/537.36 (KHTML, like Gecko) Silk/${_.int(r, 90, 130)}.1.${_.int(r, 10, 200)} like Chrome/${_.int(r, 90, 130)}.0.${_.int(r, 4000, 6800)}.${_.int(r, 60, 210)} Safari/537.36`,
      osVersion: '9',
      hardware: model,
    };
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
