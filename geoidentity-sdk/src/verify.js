'use strict';
/**
 * 浏览器端一致性对象（fingerprint）：nav/screen/timezone/canvas/webgl。
 *
 * 这些值全部取自同一份身份记录，注入 puppeteer/Playwright 的
 * `page.evaluateOnNewDocument` 即可让 JS 读到的 UA、语言、视口、
 * 时区、屏幕与网络层声明的身份一致，不至于"UA 说柏林、JS 读 GMT-5"。
 */
const _ = require('./util');

function rand(r, a, b) {
  return a + Math.floor(r() * (b - a + 1));
}

/** 稳定的假 canvas 指纹，与 device_id 绑定，同一设备重复调用一致。 */
function canvasFor(seed) {
  return {
    hash(algorithm = 'sha-256', text = 'geoidentity') {
      let h = 2166136261;
      const s = `${seed}|${algorithm}|${text}`;
      for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
      return (h >>> 0).toString(16).padStart(8, '0');
    },
    toDataURL() {
      return `data:image/png;base64,${Buffer.from(`canvas:${seed}`).toString('base64')}`;
    },
  };
}

/**
 * @param {object} rec 已生成的记录
 * @param {function} r 该记录的随机源（由 record 的 seed 重建）
 */
function fingerprint(rec, r) {
  const [w, h] = String(rec.screen || '1920x1080').split('x').map(Number);
  const availH = Math.max(320, h - rand(r, 30, 120));
  const langs = String(rec.lang || 'en-US').split(',').filter(Boolean);
  return {
    navigator: {
      userAgent: rec.ua,
      platform: rec.kind === 'mobile' ? 'Linux armv8l' : 'Linux x86_64',
      language: langs[0] || 'en-US',
      languages: langs,
      hardwareConcurrency: _.pick(r, [4, 6, 8, 8, 12]),
      deviceMemory: _.pick(r, [2, 3, 4, 4, 6, 8]),
      maxTouchPoints: rec.kind === 'mobile' ? _.int(r, 5, 10) : rec.display === 'touch' ? _.int(r, 1, 5) : 0,
      vendor: 'Google Inc.',
      webdriver: false,
    },
    screen: { width: w, height: h, availHeight: availH, colorDepth: 24, pixelDepth: 24 },
    timezone: rec.tz,
    locale: rec.lang,
    shader: rec.kind === 'mobile' ? _.pick(r, _.SHADER_HINTS) : 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    canvas: canvasFor(rec.device_id),
  };
}

/** 一段直接可 eval 的 JS：覆盖 navigator/screen/Intl 时区。 */
function injectSource(fp) {
  return `(() => {
  const def = (obj, k, v) => Object.defineProperty(obj, k, { get: () => v, configurable: true });
  def(navigator, 'userAgent', ${JSON.stringify(fp.navigator.userAgent)});
  def(navigator, 'platform', ${JSON.stringify(fp.navigator.platform)});
  def(navigator, 'language', ${JSON.stringify(fp.navigator.language)});
  def(navigator, 'languages', ${JSON.stringify(fp.navigator.languages)});
  def(navigator, 'hardwareConcurrency', ${fp.navigator.hardwareConcurrency});
  def(navigator, 'deviceMemory', ${fp.navigator.deviceMemory});
  def(navigator, 'maxTouchPoints', ${fp.navigator.maxTouchPoints});
  def(navigator, 'webdriver', false);
  def(screen, 'width', ${fp.screen.width});
  def(screen, 'height', ${fp.screen.height});
  def(screen, 'availHeight', ${fp.screen.availHeight});
  def(screen, 'colorDepth', 24);
  def(Intl.DateTimeFormat().resolvedOptions(), 'timeZone', ${JSON.stringify(fp.timezone)});
})();`;
}

module.exports = { fingerprint, injectSource, canvasFor };
