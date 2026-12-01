'use strict';
/**
 * 系统外壳与 UA。
 *
 * 每个外壳的版本号、Build 号不是随机拼出来的：外壳构造器一次返回
 * `{ ua, osVersion }` 三件套（UA、系统版本、硬件串），首部字段与 UA
 * 必然同源——不会出现 `os_version=5` 而 UA 写着 `Tizen 7.0` 的矛盾。
 */
const _ = require('./util');

/**
 * 每个构造器返回 { ua, osVersion, hardware }：
 *   ua       完整 User-Agent
 *   osVersion 写入首部字段的系统版本（与 UA 内字面量一致）
 *   hardware  UA 中展示的硬件名（电视可能显示短硬件串而非营销名）
 */
const TV_SHELLS = {
  tizen(r) {
    const ver = _.pick(r, ['5.5', '6.0', '6.5', '7.0']);
    const chrome = `${_.int(r, 76, 88)}.0.${_.int(r, 3800, 4700)}.${_.int(r, 50, 190)}`;
    const build = `${_.int(r, 1000, 2999)}`;
    return {
      ua: `Mozilla/5.0 (SMART-TV; LINUX; Tizen ${ver}) AppleWebKit/537.36 (KHTML, like Gecko) ${chrome}/${build} TV Safari/537.36`,
      osVersion: ver,
      hardware: null, // UA 不含型号字段
    };
  },
  webos(r) {
    const os = _.pick(r, [4, 5, 6]);
    const chrome = _.pick(r, ['87.0.4280.88', '94.0.4606.110', '108.0.5359.128']);
    return {
      ua: `Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Safari/537.36 WebAppManager`,
      osVersion: os,
      hardware: null,
    };
  },
  roku(r, lang, model) {
    // Roku 设备自己就是在售清单里的型号（4800X 等）；直接用它当硬件串
    return {
      ua: `Mozilla/5.0 (Roku; ${model}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/83.0.4103.122 Safari/537.36`,
      osVersion: _.pick(r, [10, 11, 12]),
      hardware: model,
    };
  },
  cast(r, lang, model) {
    const os = _.pick(r, [9, 10, 11, 12]);
    return {
      ua: `Mozilla/5.0 (Linux; Android ${os}; Chromecast) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${_.int(r, 88, 110)}.0.${_.int(r, 4000, 6000)}.${_.int(r, 80, 200)} Safari/537.36 CrKey/1.${_.int(r, 50, 58)}.${_.int(r, 100000, 999999)}`,
      osVersion: os,
      // cast UA 不含型号；model 保留该国在售的营销名
      hardware: model || 'Chromecast',
    };
  },
  fireos(r, lang, model) {
    const os = _.pick(r, [7, 8, 9]);
    return {
      ua: `Mozilla/5.0 (Linux; Android ${os}; ${model} Build/PS${_.int(r, 7000, 8000)}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${_.int(r, 98, 118)}.0.${_.int(r, 4000, 6000)}.${_.int(r, 80, 200)} Safari/537.36`,
      osVersion: os,
      hardware: model,
    };
  },
  androidtv(r, lang, model) {
    const os = _.pick(r, [9, 10, 11, 12]);
    const build = { 9: 'PI.4626.001', 10: 'QT1A.200402.002', 11: 'RQ1A.210105.003', 12: 'SP1A.210812.016' }[os];
    return {
      ua: `Mozilla/5.0 (Linux; Android ${os}; ${model} Build/${build}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${_.int(r, 100, 124)}.0.${_.int(r, 4000, 6000)}.${_.int(r, 80, 200)} Safari/537.36`,
      osVersion: os,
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
  Sony: '78:84:3C', Philips: '54:2A:1B', TCL: '8C:79:F5', Vizio: 'D8:6C:63', Panasonic: 'AC:5F:3E',
  Hisense: '30:74:96', Sharp: '4C:AA:16', Mi: '64:CC:2E', OnePlus: '94:65:2D', Xiaomi: '64:B4:73',
  Redmi: '64:B4:73', realme: '74:AC:B9', OPPO: '34:CE:00', vivo: '3C:E1:A1', samsung: '8C:79:F5',
  motorola: '24:DA:9B', Nokia: '00:1E:9C', TECNO: 'D8:32:14', Infinix: 'B4:C3:D9', Wiko: '60:FD:A6',
  Polytron: '00:1A:79', Coocaa: '14:CF:92',
};

module.exports = { TV_SHELLS, mobile, OUI };
