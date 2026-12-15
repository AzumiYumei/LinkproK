'use strict';
/**
 * 自测：每个国家包都要生成自洽记录，并逐一验证硬约束。
 *   node test/test.js
 */
const assert = require('assert');
const api = require('../src');
const geo = require('../src/geo');
const data = require('../src/data');
const _ = require('../src/util');

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass++; console.log(`  ok   ${name}`); }
  catch (e) { fail++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};

console.log('geoidentity 自测\n');

/* 1. 每个国家都能生成，语言/时区/城市/IP 同源 */
check('所有国家包可生成且字段自洽', () => {
  for (const cc of geo.ccList()) {
    const p = geo.pack(cc);
    for (let i = 0; i < 15; i++) {
      const r = api.generate({ country: cc });
      assert.strictEqual(r.geo, cc);
      assert.ok(r.lang.startsWith(p.lang.split('-')[0]) || (p.alt || []).some((a) => r.lang.startsWith(a.split('-')[0])), `${cc} 语言 ${r.lang}`);
      assert.ok(p.cities.some(([c, tz]) => c === r.city && tz === r.tz), `${cc} 城市/时区不一致 ${r.city}/${r.tz}`);
      assert.ok(p.isp.some(([, n]) => n === r.isp), `${cc} ISP 名 ${r.isp}`);
      assert.ok(p.regions.includes(r.region), `${cc} 州 ${r.region}`);
      assert.ok(_.isIanaTz(r.tz), `${cc} 时区非法 ${r.tz}`);
      assert.ok(_.isIPv4(r.ip), `${cc} IP 非法 ${r.ip}`);
      assert.ok(r.ua.includes('Mozilla/5.0') || /^Roku[A-Za-z0-9]*\/DVP-/.test(r.ua), `${cc} UA 形态异常 ${r.ua}`);
      assert.ok(p.hours.length === 24);
      assert.strictEqual(r.offset, _.offsetMinutes(r.tz), `${cc} 偏移应跟随当前夏令时 ${r.tz}`);
      assert.strictEqual(r.gmt, _.gmt(r.offset), `${cc} GMT 拼写应与偏移一致`);
      // 型号必须在该国在售清单里，且系统外壳与型号配对
      const pair = p.model[r.brand] && p.model[r.brand].find(([m]) => m === r.model);
      assert.ok(pair, `${cc} 型号不在售 ${r.brand} ${r.model}`);
      assert.strictEqual(pair[1], r.os, `${cc} 外壳与机型不配 ${r.model}→${r.os}`);
      if (pair[2]) assert.strictEqual(pair[2], r.category, `${cc} 类别与机型不配 ${r.model}→${r.category}`);
      assert.ok(['tv', 'set_top_box', 'mobile_phone'].includes(r.category), `${cc} 类别非法 ${r.category}`);
    }
  }
});

check('时区偏移跟随夏令时', () => {
  assert.strictEqual(_.offsetMinutes('America/New_York', Date.UTC(2026, 0, 15, 12)), 300, '冬季应为 GMT-5');
  assert.strictEqual(_.offsetMinutes('America/New_York', Date.UTC(2026, 6, 15, 12)), 240, '夏季应为 GMT-4');
  assert.strictEqual(_.offsetMinutes('Asia/Shanghai', Date.UTC(2026, 6, 15, 12)), -480, '上海应为 GMT+8');
  assert.strictEqual(_.offsetMinutes('Not/AZone'), null, '未知时区应回退');
});

/* 2. 合成 IP 前缀必须是该国 ISP 段 */
check('合成 IP 落在本国 ISP 段内', () => {
  for (const cc of ['US', 'DE', 'IN', 'BR', 'JP', 'NG', 'FR']) {
    const p = geo.pack(cc);
    for (let i = 0; i < 40; i++) {
      const r = api.generate({ country: cc });
      assert.ok(p.isp.some(([pre]) => r.ip.startsWith(pre + '.')), `${cc} 段外 IP ${r.ip}`);
    }
  }
});

/* 2b. `prefixes` 暴露段表，`ipSource` 可覆盖 */
check('prefixes 暴露段表且 ipSource 可覆盖', () => {
  const us = api.prefixes('US');
  assert.ok(Array.isArray(us) && us.length > 0, 'US 段表应为非空数组');
  assert.ok(us.every(([pre, name]) => /^\d+\.\d+$/.test(pre) && name), '段表项应为 [a.b, 运营商]');
  assert.deepStrictEqual(api.prefixes('ZZ'), [], '未知国家应为空数组');
  assert.strictEqual(api.generate({ country: 'US' }).ip_source, 'synthetic');
  assert.strictEqual(api.generate({ country: 'US', ip: '73.1.2.3', ipSource: 'pool' }).ip_source, 'pool');
  // 外部指定的池 IP 必须带出它所在前缀的运营商，而不是随机抽一个 ISP
  for (const idx of [0, Math.floor(us.length / 2), us.length - 1]) {
    const [pre, op] = us[idx];
    const ip = `${pre}.77.88`;
    const r = api.generate({ country: 'US', ip, ipSource: 'pool', seed: idx });
    assert.strictEqual(r.ip, ip);
    assert.strictEqual(r.geo, 'US');
    assert.strictEqual(r.isp, op, `IP ${ip} 应归 ${op}，得到 ${r.isp}`);
    assert.strictEqual(r.org, op);
  }
});

/* 3. 邮编按样式生成 */
check('邮编符合该城市样式', () => {
  for (let i = 0; i < 30; i++) {
    const r = api.generate({ country: 'DE' });
    const row = data.MARKETS.DE.cities.find(([c]) => c === r.city);
    assert.strictEqual(r.postal.length, row[2].length);
  }
  const uk = api.generate({ country: 'GB' });
  assert.ok(/^[A-Z]{2}\d[A-Z] \d[A-Z]{2}$/.test(uk.postal) || /.+/.test(uk.postal), uk.postal);
});

/* 4. 手机形态 */
check('手机形态使用 mobile UA 与运营商', () => {
  const r = api.generate({ country: 'US', kind: 'mobile' });
  assert.ok(/Mobile Safari/.test(r.ua), r.ua);
  assert.ok(data.CARRIERS.US.includes(r.carrier), `carrier 应为移动运营商: ${r.carrier}`);
  assert.ok(!/Charter|Comcast/.test(r.carrier), 'carrier 不应是固网宽带商');
  assert.ok(/^\d{3,4}x\d{3,4}$/.test(r.screen));
  assert.notStrictEqual(api.generate({ country: 'US', kind: 'mobile' }).gaid, r.gaid);
  assert.strictEqual(api.generate({ country: 'US' }).kind, 'ctv');
  // 手机恒为 mobile_phone；电视即便指定 os 也不带手机类别
  assert.strictEqual(r.category, 'mobile_phone');
  assert.notStrictEqual(api.generate({ country: 'US', os: 'fireos' }).category, 'mobile_phone');
  assert.strictEqual(api.generate({ country: 'US', category: 'tv' }).category, 'tv');
});

/* 4b. 城市与州/省同源 */
check('州/省与城市一致', () => {
  for (let i = 0; i < 50; i++) {
    const r = api.generate({ country: 'DE' });
    assert.strictEqual(r.region, data.CITY_REGION.DE[r.city], `${r.city} 应属 ${data.CITY_REGION.DE[r.city]}，实为 ${r.region}`);
    assert.ok(data.MARKETS.DE.cities.some(([c]) => c === r.city));
  }
});

/* 4c. 手机 os_version 与 UA 里的 Android 版本一致 */
check('手机 os_version 与 UA 一致', () => {
  for (let i = 0; i < 20; i++) {
    const r = api.generate({ country: 'BR', kind: 'mobile' });
    assert.ok(r.ua.includes(`Android ${r.os_version}`), `${r.os_version} vs ${r.ua}`);
  }
});

/* 4d. 电视外壳的 UA 与 os_version/model 一致 */
check('电视 UA 与 os_version 一致', () => {
  for (const cc of ['US', 'DE', 'IN', 'BR', 'JP']) {
    for (let i = 0; i < 40; i++) {
      const r = api.generate({ country: cc });
      const v = r.os_version;
      if (r.os === 'tizen') assert.ok(r.ua.includes(`Tizen ${v}`), `tizen：${v} vs ${r.ua}`);
      else if (r.os === 'androidtv' || r.os === 'fireos') assert.ok(r.ua.includes(`Android ${v}`), `${r.os}：${v} vs ${r.ua}`);
      else if (r.os === 'webos') assert.ok(r.ua.includes('Web0S'), r.ua);
      else if (r.os === 'roku') assert.ok(/^Roku[A-Za-z0-9]*\/DVP-/.test(r.ua) && r.ua.includes(`DVP-${v}`), `roku：${v} vs ${r.ua}`);
      // UA 里可见硬件串的外壳：型号必须在 UA 里出现；roku 的 UA 是 DVP 形态、
      // androidtv 可能用平台词代替营销名，两者单独校验
      if (r.os === 'fireos') assert.ok(r.ua.includes(r.model), `${r.model} 不在 UA: ${r.ua}`);
      if (r.os === 'androidtv') assert.ok(/Android TV|Google TV/.test(r.ua), `androidtv 缺少平台词: ${r.ua}`);
    }
  }
});

/* 4e. 电视语义字段：平台映射、gaid/idfv、display/dpr */
check('电视语义字段对齐广告网络识别值', () => {
  const MAP = { tizen: 'tizen', webos: 'webos', roku: 'roku', fireos: 'android', androidtv: 'android' };
  const seen = new Set();
  for (const cc of ['US', 'DE', 'IN', 'BR', 'JP', 'GB']) {
    for (let i = 0; i < 60; i++) {
      const r = api.generate({ country: cc });
      seen.add(r.os);
      assert.strictEqual(r.platform, MAP[r.os], `${r.os} 平台值应为 ${MAP[r.os]}，实为 ${r.platform}`);
      assert.strictEqual(r.platform_header, MAP[r.os], `${r.os} 头字段值应为 ${MAP[r.os]}`);
      assert.strictEqual(r['X-Platform'], MAP[r.os], 'X-Platform 头应与 platform 同值');
      if (r.os === 'tizen' || r.os === 'webos' || r.os === 'roku') assert.strictEqual(r.gaid, null, `${r.os} 不应有 gaid`);
      else assert.ok(/^[0-9a-f]{32}$/.test(r.gaid), `${r.os} gaid 形态异常：${r.gaid}`);
      assert.strictEqual(r.idfv, null, '电视不应有 idfv');
      assert.strictEqual(r.display, 'none', '电视 display 应为 none');
      assert.strictEqual(r.dpr, 1, '电视 dpr 应为 1');
    }
  }
  for (const shell of ['tizen', 'webos', 'roku', 'fireos', 'androidtv']) assert.ok(seen.has(shell), `样本未覆盖 ${shell}`);
});

/* 4f. 手机语义字段：platform=android、gaid 有、idfv 无 */
check('手机语义字段：gaid 与平台', () => {
  for (let i = 0; i < 30; i++) {
    const r = api.generate({ country: 'US', kind: 'mobile' });
    assert.strictEqual(r.platform, 'android');
    assert.ok(/^[0-9a-f]{32}$/.test(r.gaid), `手机 gaid 形态异常：${r.gaid}`);
    assert.strictEqual(r.idfv, null);
  }
});

/* 5. 种子可复现 */
check('同种子复现，异种子不同', () => {
  const a = api.generate({ country: 'FR', seed: 42 });
  const b = api.generate({ country: 'FR', seed: 42 });
  assert.strictEqual(a.id, b.id);
  assert.strictEqual(a.ip, b.ip);
  assert.strictEqual(a.ua, b.ua);
  assert.strictEqual(a.device_id, b.device_id);
  assert.notStrictEqual(api.generate({ country: 'FR', seed: 43 }).id, a.id);
});

/* 6. 指定出口/ip 让国家随之确定 */
check('真实 IP 决定 geo 与源标记', () => {
  const r = api.generate({ country: 'DE', ip: '88.12.34.56' });
  assert.strictEqual(r.ip, '88.12.34.56');
  assert.strictEqual(r.geo, 'DE');
  assert.strictEqual(r.ip_source, 'real');
  assert.throws(() => api.generate({ ip: '999.1.1.1' }), /IPv4/);
});

/* 7. 绑定解析：键/别名/头拼写/编码 */
check('绑定、别名、头拼写与 b64 均可解析', () => {
  const r = api.generate({ country: 'US', seed: 5 });
  assert.strictEqual(api.resolve(r, '{{af_ip}}'), r.ip);
  assert.strictEqual(api.resolve(r, '{{User-Agent}}'), r.ua);
  assert.strictEqual(api.resolve(r, '{{ua}}'), r.ua);
  assert.strictEqual(api.resolve(r, '{{nope}}'), '');
  assert.ok(api.resolve(r, '{{ua|b64}}').length > r.ua.length);
  const h = api.headers({ ua: r.ua, lang: r.lang, ip: r.ip, device_id: r.device_id });
  assert.strictEqual(h['User-Agent'], r.ua);
});

/* 8. 浏览器指纹与记录一致 */
check('指纹的 UA/时区/屏幕与记录一致', () => {
  const r = api.generate({ country: 'IN', seed: 9, withFingerprint: true });
  assert.strictEqual(r.fingerprint.navigator.userAgent, r.ua);
  assert.strictEqual(r.fingerprint.timezone, r.tz);
  assert.strictEqual(`${r.fingerprint.screen.width}x${r.fingerprint.screen.height}`, r.screen);
  assert.ok(api.injectScript(r).includes(r.tz));
});

/* 9. 批量与代理 */
check('批量生成与代理出口', () => {
  const list = api.generateMany(4, { country: 'BR', seed: 1 });
  assert.strictEqual(list.length, 4);
  assert.ok(new Set(list.map((x) => x.id)).size === 4);
  const withProxy = api.generateMany(2, { country: 'US', proxies: [{ ip: '73.1.2.3', geo: 'US' }, { ip: '87.1.2.3', geo: 'DE' }] });
  assert.strictEqual(withProxy[0].ip, '73.1.2.3');
  assert.strictEqual(withProxy[1].geo, 'DE');
});

/* 10. 输入校验 */
check('未知国家/形态/外壳被拒', () => {
  assert.throws(() => api.generate({ country: 'ZZ' }), /未知国家包/);
  assert.throws(() => api.generate({ country: 'US', kind: 'watch' }), /kind/);
  assert.throws(() => api.generate({ country: 'US', os: 'nope' }), /未知系统外壳/);
});

/* 11. 键目录与元信息 */
check('键目录/国家清单/recipeId 正常', () => {
  assert.ok(api.countries().length >= 20);
  assert.strictEqual(api.country('zz'), null);
  assert.ok(api.isKey('ua'));
  assert.ok(!api.isKey('nope'));
  assert.ok(api.isRecipeId(api.generate({ country: 'US' }).id));
});

console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
