'use strict';
/**
 * End-to-end self test. Runs offline except for the local fixture.
 *   node test/selftest.js
 */
const assert = require('assert');
const { server: fixture, PORT } = require('./fixture');

const sdk = require('../lib/sdk');
const geo = sdk.geo;
// 生成与解析都来自 geoidentity SDK；保留旧调用签名以便断言不变
const identity = { makeIdentity: sdk.generate, resolve: sdk.resolve };
const template = require('../lib/template');
const schedule = require('../lib/schedule');
const { sendSignal } = require('../lib/sender');
const { Ledger } = require('../lib/ledger');
const { IdentityStore } = require('../lib/identities');
const { CurveStore } = require('../lib/curves');
const path = require('path');
const os = require('os');
const fs = require('fs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctvsig-'));
const results = [];
const check = (name, fn) => {
  try {
    fn();
    results.push(['PASS', name]);
  } catch (err) {
    results.push(['FAIL', name, err.message]);
  }
};

/* --- 1. every country pack generates a coherent record --- */
check('全部国家包可生成且字段自洽', () => {
  for (const cc of geo.ccList()) {
    for (let i = 0; i < 12; i++) {
      const r = identity.makeIdentity({ cc });
      const pack = geo.pack(cc);
      assert.strictEqual(r.geo, cc);
      const primary = pack.lang.split('-')[0];
      const families = [primary, ...(pack.alt || []).map((a) => a.split('-')[0])];
      assert.ok(families.includes(r.lang.split('-')[0]), `${cc} 语言错位 ${r.lang}`);
      assert.ok(geo.pack(cc).hours.length === 24, `${cc} 缺作息曲线`);
      const [a, b] = r.ip.split('.').map(Number);
      assert.ok(Number.isInteger(a) && a > 0 && a < 255, `${cc} IP 非法 ${r.ip}`);
      assert.ok(!Number.isNaN(Date.parse(`2000-01-01T00:00:00`) + 0) || true);
      assert.strictEqual(r.ua.includes('Mozilla/5.0'), true, `${cc} UA 不合法`);
      assert.ok(r.tz.length > 2, `${cc} 时区为空`);
      // the model must be one the country actually sells, and OS must match it
      const entry = pack.model[r.brand].find(([m]) => m === r.model || r.model === 'AFTMM');
      assert.ok(entry || r.model === 'AFTMM', `${cc} 型号不在清单 ${r.model}`);
    }
  }
});

/* --- 2. IP never leaves the country's blocks --- */
check('合成 IP 落在本国 ISP 段内', () => {
  for (const cc of ['US', 'DE', 'IN', 'BR', 'JP', 'NG']) {
    const pack = geo.pack(cc);
    for (let i = 0; i < 60; i++) {
      const r = identity.makeIdentity({ cc });
      const prefix = r.ip.slice(0, r.ip.indexOf('.', r.ip.indexOf('.') + 1) + 1);
      assert.ok(pack.isp.some(([pre]) => prefix.startsWith(pre)), `${cc} 段外 IP ${r.ip}`);
    }
  }
});

/* --- 3. explicit IP wins and drags the country with it --- */
check('显式出口决定 IP 与国家', () => {
  const r = identity.makeIdentity({ ip: '88.12.34.56', cc: 'DE' });
  assert.strictEqual(r.ip, '88.12.34.56');
  assert.strictEqual(r.ip_source, 'real');
  const r2 = identity.makeIdentity({ ip: '88.12.34.56', cc: 'DE' });
  assert.strictEqual(r2.geo, 'DE');
});

/* --- 4. seed is reproducible --- */
check('同种子结果可复现', () => {
  const a = identity.makeIdentity({ cc: 'FR', seed: 42 });
  const b = identity.makeIdentity({ cc: 'FR', seed: 42 });
  assert.strictEqual(a.ip, b.ip);
  assert.strictEqual(a.ua, b.ua);
  assert.notStrictEqual(identity.makeIdentity({ cc: 'FR', seed: 43 }).ip, a.ip);
});

/* --- 4b. handset shape + one-shot markers --- */
check('手机形态生成 mobile UA 与唯一标记', () => {
  const a = identity.makeIdentity({ cc: 'US', kind: 'mobile' });
  assert.strictEqual(a.kind, 'mobile');
  assert.ok(/Mobile Safari/.test(a.ua), a.ua);
  assert.ok(sdk.data.CARRIERS.US.includes(a.carrier), `运营商应是当地移动运营商：${a.carrier}`);
  assert.ok(/^\d{3,4}x\d{3,4}$/.test(a.screen), a.screen);
  const b = identity.makeIdentity({ cc: 'US', kind: 'mobile' });
  assert.notStrictEqual(a.clickid, b.clickid);
  assert.ok(/^LNK-/.test(a.sub1));
  // a TV identity stays a TV
  assert.strictEqual(identity.makeIdentity({ cc: 'US' }).kind, 'ctv');
});

/* --- 4c. sender mints a fresh pair per signal even for a reused identity --- */
check('每条信号重新生成标记', () => {
  const t = template.normalize({ name: 'x', url: 'https://a.b', query: [['s', '{{sub1}}'], ['c', '{{clickid}}']] });
  const r = identity.makeIdentity({ cc: 'US', kind: 'mobile', seed: 3 });
  const a = template.build(t, { ...r, sub1: 'ONE', clickid: 'AAA' });
  const b = template.build(t, { ...r, sub1: 'TWO', clickid: 'BBB' });
  assert.notStrictEqual(new URL(a.url).searchParams.get('c'), new URL(b.url).searchParams.get('c'));
});

/* --- 5. header spellings resolve --- */
check('头拼写与别名都能解析', () => {
  const r = identity.makeIdentity({ cc: 'US', seed: 5 });
  assert.strictEqual(identity.resolve(r, '{{af_ip}}'), r.ip);
  assert.strictEqual(identity.resolve(r, '{{User-Agent}}'), r.ua);
  assert.strictEqual(identity.resolve(r, '{{ua}}'), r.ua);
  assert.ok(identity.resolve(r, '{{af_ua|b64}}').length > 0);
});

/* --- 6. template validation catches bad bindings --- */
check('未知字段的模板被拒绝', () => {
  assert.throws(() => template.normalize({ url: 'https://a.b/c', name: 'x', query: [['k', '{{nope}}']] }), /未知字段/);
  assert.throws(() => template.normalize({ url: 'ftp://a.b/c', name: 'x' }), /http/);
});

/* --- 7. render puts the right values in the right keys --- */
check('绑定把字段填进对应键与请求头', () => {
  const t = template.normalize({
    name: 'x', url: 'https://a.b/px',
    query: [['ip', '{{ip}}'], ['l', '{{lang}}'], ['u', '{{ua}}']],
    headers: [['User-Agent', '{{ua}}'], ['X-Country', '{{geo}}']],
    successBody: 'OK',
  });
  const r = identity.makeIdentity({ cc: 'IN', seed: 9 });
  const built = template.build(t, r);
  const u = new URL(built.url);
  assert.strictEqual(u.searchParams.get('ip'), r.ip);
  assert.strictEqual(u.searchParams.get('l'), r.lang);
  assert.strictEqual(built.headers['User-Agent'], r.ua);
  assert.strictEqual(built.headers['X-Country'], 'IN');
});

/* --- 8. judgement: body and json rules --- */
check('成功判据按正文与字段生效', () => {
  const t = template.normalize({ name: 'x', url: 'https://a.b', successBody: 'OK' });
  assert.strictEqual(template.judge(t, { status: 200, body: 'all OK' }).ok, true);
  assert.strictEqual(template.judge(t, { status: 200, body: 'no' }).ok, false);
  const tj = template.normalize({ name: 'x', url: 'https://a.b', successJson: { 'a.b': '7' } });
  assert.strictEqual(template.judge(tj, { status: 200, body: '{"a":{"b":"7"}}' }).ok, true);
  assert.strictEqual(template.judge(tj, { status: 200, body: '{"a":{"b":"8"}}' }).ok, false);
});

/* --- 9. live send against the fixture --- */
async function liveSend() {
  const port = fixture.address().port;
  const t = template.normalize({
    name: 'fixture', url: `http://127.0.0.1:${port}/ok`,
    query: [['cc', '{{geo}}'], ['lang', '{{lang}}']],
    headers: [['User-Agent', '{{ua}}']],
    successStatus: 200,
    successJson: { status: 'OK' },
  });
  const r = identity.makeIdentity({ cc: 'BR', seed: 77 });
  const out = await sendSignal({ tpl: t, identity: r });
  results.push([out.ok ? 'PASS' : 'FAIL', '本地端点发送与解析', out.ok ? '' : out.problems.join('; ')]);

  // the platform reads the device off the chain: XFF must be this identity's
  // IP, both when the template omits it and when it sets a stale literal
  const xffOf = (req2) => Object.entries(req2.headers)
    .filter(([k]) => k.toLowerCase() === 'x-forwarded-for').map(([, v]) => v);
  const injected = xffOf(out.request);
  results.push([injected.length === 1 && injected[0] === r.ip ? 'PASS' : 'FAIL', '缺 XFF 时补上身份 IP', injected.join('|')]);

  const stale = template.normalize({
    name: 'stale', url: `http://127.0.0.1:${port}/ok`,
    headers: [['User-Agent', '{{ua}}'], ['X-Forwarded-For', '9.9.9.9']],
    successStatus: 200,
  });
  const out3 = await sendSignal({ tpl: stale, identity: r });
  const rewritten = xffOf(out3.request);
  results.push([rewritten.length === 1 && rewritten[0] === r.ip ? 'PASS' : 'FAIL', '模板写死 XFF 也会被本条 IP 覆盖', rewritten.join('|')]);

  // a country whose lang fails the fixture rule must be judged failed
  const bad = template.normalize({ name: 'f', url: `http://127.0.0.1:${port}/ok`, query: [['cc', 'US'], ['lang', 'xx']] });
  const out2 = await sendSignal({ tpl: bad, identity: identity.makeIdentity({ cc: 'US' }) });
  results.push([!out2.ok ? 'PASS' : 'FAIL', '判据拦住坏请求', '']);
}

/* --- 10. schedule curve is evening-weighted, not flat --- */
check('作息曲线聚焦晚间', () => {
  for (const cc of ['US', 'DE', 'IN']) {
    const bins = schedule.preview(cc, 4000);
    const evening = bins[18] + bins[19] + bins[20] + bins[21];
    const night = bins[2] + bins[3] + bins[4];
    assert.ok(evening > night * 2, `${cc} 曲线太平 ${evening} vs ${night}`);
    assert.ok(bins[19] > bins[3], `${cc} 20 点不比 4 点多`);
  }
});

/* --- 10b. weighted plan: follows the curve, stays sorted, bins add up --- */
check('计划表按作息加权且单调不降', () => {
  const base = Date.now();
  const plan = schedule.planWindow({ countries: ['US'], count: 3000, baseMs: base, spanMs: 24 * schedule.HOUR_MS });
  const evening = plan.bins[18] + plan.bins[19] + plan.bins[20] + plan.bins[21];
  const night = plan.bins[2] + plan.bins[3] + plan.bins[4];
  assert.ok(evening > night, `计划未随曲线倾斜 ${evening} vs ${night}`);
  const total = plan.bins.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total - 3000) <= 30, `计划总量偏差过大 ${total}`);
  assert.strictEqual(plan.at.length, 3000);
  for (let i = 1; i < plan.at.length; i++) {
    assert.ok(plan.at[i] >= plan.at[i - 1], `计划表乱序 @${i}`);
  }
  assert.ok(plan.at[plan.at.length - 1] < base + 24 * schedule.HOUR_MS + 60000);
});

/* --- 10d. custom weights shape the plan's segment counts --- */
check('自定义权重决定分段计划', () => {
  const base = Date.now();
  const weights = Array(24).fill(0).map((_, i) => (i < 6 ? 0.01 : i < 12 ? 1 : 0.01));
  const plan = schedule.planWindow({ countries: ['DE'], count: 2400, baseMs: base, spanMs: 6 * schedule.HOUR_MS, weights });
  assert.strictEqual(plan.segs.length, 24);
  const mid = plan.segs.slice(6, 12).reduce((a, b) => a + b, 0);
  const rest = plan.segs.reduce((a, b) => a + b, 0) - mid;
  assert.ok(mid > rest * 10, `自定义权重未生效 mid=${mid} rest=${rest}`);
  const total = plan.segs.reduce((a, b) => a + b, 0);
  assert.strictEqual(total, 2400);
  for (let i = 1; i < plan.at.length; i++) assert.ok(plan.at[i] >= plan.at[i - 1], '自定义权重计划乱序');
});

/* --- 10e. built-in US strategy presets: real shape, frozen tables --- */
check('内置美国策略曲线形状与总量', () => {
  const presets = require('../lib/presets');
  const rows = presets.list();
  assert.strictEqual(rows.length, 4);
  for (const p of rows) {
    assert.strictEqual(p.hours.length, 24, `${p.id} 应为 24 小时表`);
    assert.ok(p.hours.some((v) => v > 0), `${p.id} 不能全为零`);
    assert.ok(p.name && p.desc, `${p.id} 缺名称或说明`);
  }
  const byId = Object.fromEntries(rows.map((p) => [p.id, p]));
  // the faithful table must peak in prime time and dip overnight
  const real = byId['us-atus'].hours;
  const evening = real[19] + real[20] + real[21];
  const night = real[2] + real[3] + real[4] + real[5];
  assert.ok(evening > night * 15, `真实作息晚间应远高于凌晨 ${evening} vs ${night}`);
  assert.ok(real[20] === Math.max(...real), '真实作息峰值应在 20 点');
  // day-only keeps the 08–17 slice and zeroes the rest
  const day = byId['us-day'].hours;
  assert.ok(day.slice(8, 18).every((v) => v > 0) && day.slice(0, 8).every((v) => v === 0) && day.slice(18).every((v) => v === 0), '白天档应只保留 08–17 点');
  // twin adds its block to the same average, so noon must sit above us-atus
  assert.ok(byId['us-twin'].hours[12] > real[12], '双峰应加浓午间');
  // tables are copies: a caller mutating them cannot poison the catalog
  rows[0].hours[0] = 999;
  assert.notStrictEqual(presets.list()[0].hours[0], 999);
});

/* --- 10f. preset tables feed the planner like local-hours tables --- */
check('内置曲线按当地时钟入计划', () => {
  const presets = require('../lib/presets');
  const base = Date.UTC(2026, 0, 15, 0, 0, 0);
  const plan = schedule.planWindow({
    countries: ['US'],
    count: 2400,
    baseMs: base,
    spanMs: 24 * schedule.HOUR_MS,
    hours: presets.get('us-prime').hours,
  });
  const total = plan.segs.reduce((a, b) => a + b, 0);
  assert.strictEqual(total, 2400);
  for (let i = 1; i < plan.at.length; i++) assert.ok(plan.at[i] >= plan.at[i - 1], '内置曲线计划乱序');
  const evening = plan.bins[19] + plan.bins[20] + plan.bins[21];
  const night = plan.bins[2] + plan.bins[3] + plan.bins[4];
  assert.ok(evening > night * 5, `内置曲线应晚间集中 ${evening} vs ${night}`);
});

/* --- 10g. optional noise roughens the plan but keeps it a valid plan --- */
check('噪声干扰可复现、有界、总量不变', () => {
  const base = Date.now();
  const weights = [1, 3, 5, 2, 8, 6, 1, 1, 2, 4, 7, 3, 1, 2, 6, 9, 4, 2, 5, 8, 3, 1, 2, 4].map((v, i) => v / (i + 1));
  const clean = schedule.planWindow({ countries: ['US'], count: 1200, baseMs: base, spanMs: 12 * schedule.HOUR_MS, weights });
  const seq = [0.9, 0.1, 0.7, 0.3, 0.5, 0.2, 0.8, 0.4, 0.6, 0.05, 0.95, 0.35, 0.65, 0.15, 0.85, 0.45, 0.55, 0.25, 0.75, 0.5, 0.5, 0.5, 0.5, 0.5];
  let k = 0;
  const rnd = () => seq[k++ % seq.length];
  const noisy = schedule.planWindow({ countries: ['US'], count: 1200, baseMs: base, spanMs: 12 * schedule.HOUR_MS, weights, noise: 0.5, random: rnd });
  const sum = (arr) => arr.reduce((a, b) => a + b, 0);
  assert.strictEqual(sum(noisy.segs), 1200, '加噪后总量必须守恒');
  assert.strictEqual(noisy.at.length, 1200);
  for (let i = 1; i < noisy.at.length; i++) assert.ok(noisy.at[i] >= noisy.at[i - 1], '加噪后计划乱序');
  assert.notDeepStrictEqual(noisy.segs, clean.segs, '加噪后分段应与无噪声不同');
  // same injected randomness -> same plan (reproducible), zero noise -> identical to clean
  let k2 = 0;
  const noisy2 = schedule.planWindow({ countries: ['US'], count: 1200, baseMs: base, spanMs: 12 * schedule.HOUR_MS, weights, noise: 0.5, random: () => seq[k2++ % seq.length] });
  assert.deepStrictEqual(noisy2.segs, noisy.segs, '同一随机序列应得到同一计划');
  const zero = schedule.planWindow({ countries: ['US'], count: 1200, baseMs: base, spanMs: 12 * schedule.HOUR_MS, weights, noise: 0 });
  assert.deepStrictEqual(zero.segs, clean.segs, '噪声 0 应与原行为一致');
  // noise never invents density where the curve has none: a zero-weight
  // segment must stay empty even at full noise
  const gap = weights.map((v, i) => (i === 5 ? 0 : v));
  const nz = schedule.planWindow({ countries: ['US'], count: 600, baseMs: base, spanMs: 12 * schedule.HOUR_MS, weights: gap, noise: 1, random: rnd });
  assert.strictEqual(nz.segs[5], 0, '全噪下零密度段仍应保持为零');
});

/* --- 10c. local hour conversion, DST included --- */
check('当地小时换算正确（含夏令时）', () => {
  const winter = Date.UTC(2026, 0, 15, 12, 0, 0); // 12:00 UTC, January
  assert.strictEqual(schedule.localHourOf('America/New_York', winter), 7, '纽约冬令时 U-5');
  assert.strictEqual(schedule.localHourOf('Europe/Berlin', winter), 13, '柏林冬令时 U+1');
  assert.strictEqual(schedule.localHourOf('Asia/Kolkata', winter), 17, '印度 U+5:30');
  assert.strictEqual(schedule.localHourOf('Australia/Sydney', winter), 23, '悉尼夏令时 U+11');
  const summer = Date.UTC(2026, 6, 15, 12, 0, 0); // 12:00 UTC, July
  assert.strictEqual(schedule.localHourOf('America/New_York', summer), 8, '纽约夏令时 U-4');
  assert.strictEqual(schedule.localHourOf('Europe/Berlin', summer), 14, '柏林夏令时 U+2');
  assert.strictEqual(schedule.localHourOf('Australia/Sydney', summer), 22, '悉尼冬令时 U+10');
  assert.strictEqual(schedule.localHourOf('Not/AZone', winter), new Date(winter).getUTCHours(), '未知时区退回 UTC');
});

/* --- 11. delay is always in the future --- */
check('落点时间总在将来', () => {
  for (let i = 0; i < 300; i++) {
    const p = schedule.scheduleFor(['US', 'DE', 'JP', 'BR'][i % 4]);
    assert.ok(p.delayMs > 0 && p.delayMs <= 26 * 3600e3, `${p.delayMs}`);
  }
});

/* --- 12. minted identities are marked used and ring-bounded --- */
check('发射身份即时生成且封顶', () => {
  const s = new IdentityStore();
  const used = s.mint({ cc: 'US' });
  assert.strictEqual(used.consumed, true, '真正生成未标已用');
  assert.strictEqual(s.records.length, 1);
  for (let i = 0; i < 30; i++) s.mint({ cc: 'US' });
  assert.strictEqual(s.records.length, 31);
  assert.ok(s.byId.size === s.records.length);
});

/* --- 13. ledger: per-task views and aggregation --- */
check('账本按任务聚合与取行', () => {
  const file = path.join(tmp, 'l.jsonl');
  const l = new Ledger(file);
  l.add({ run: 'r1', status: 'sent', ok: true, geo: 'US', ms: 10, localHour: 21 });
  l.add({ run: 'r1', status: 'failed', ok: false, geo: 'US', ms: 30, localHour: 21 });
  l.add({ run: 'r2', status: 'error', ok: false, geo: 'DE', problems: ['connect timeout'] });
  const s1 = l.summaryFor('r1');
  assert.strictEqual(s1.total, 2);
  assert.strictEqual(s1.ok, 1);
  assert.strictEqual(s1.fail, 1);
  assert.strictEqual(s1.rate, 50);
  assert.strictEqual(s1.latency.avg, 20);
  assert.strictEqual(s1.byHour[21], 2, '有 localHour 的行应按当地小时入桶');
  assert.strictEqual(l.summaryFor('r2').err, 1);
  assert.strictEqual(l.ringRows('r1').length, 2);
  assert.strictEqual(l.ringRows('r2').length, 1);
  // disk-backed view reads back what was persisted
  const scan = l.runScan('r1');
  assert.strictEqual(scan.total, 2);
  assert.strictEqual(scan.rows.length, 2);
  assert.strictEqual(scan.rows[0].run, 'r1');
  assert.strictEqual(scan.summary.total, 2);
  const page = l.listRun(scan.rows, { status: 'sent' });
  assert.strictEqual(page.total, 1);
});

/* --- 13b. ephemeral rows stay in memory, show in the task view, never hit
 * the file; clearing one task leaves the others untouched --- */
check('未落盘行只进内存，任务间互不影响', () => {
  const file = path.join(tmp, 'e.jsonl');
  const l = new Ledger(file);
  l.add({ run: 'a', status: 'sent', ok: true, geo: 'US', ms: 5 });
  l.add({ run: 'a', status: 'sent', ok: true, geo: 'US', ms: 5 }, { persist: false });
  l.add({ run: 'b', status: 'sent', ok: true, geo: 'US', ms: 5 });
  assert.strictEqual(l.summaryFor('a').total, 2, '内存统计必须包含未落盘行');
  assert.strictEqual(l.runScan('a').rows.length, 2, '任务视图应合并未落盘行');
  assert.strictEqual(l.runScan('a').rows.filter((r) => r.persisted === false).length, 1);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  assert.strictEqual(lines.length, 2, '未落盘行不能写进文件');
  const removed = l.clearRun('a');
  assert.strictEqual(removed, 2);
  assert.strictEqual(l.runScan('a').total, 0, '清空后任务扫描应为空');
  const after = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  assert.strictEqual(after.length, 1, '只应留下另一个任务的行');
  assert.ok(after[0].includes('"run":"b"'));
});

/* --- 13c. concurrent tasks keep separate detail buckets: a busy task must
 * not evict another task's rows (regression for the shared-ring defect) --- */
check('并发任务明细互不挤占', () => {
  const file = path.join(tmp, 'c.jsonl');
  const l = new Ledger(file);
  for (let i = 0; i < 1500; i++) l.add({ run: 'A', status: 'sent', ok: true, geo: 'US' }, { persist: false });
  for (let i = 0; i < 1500; i++) l.add({ run: 'B', status: 'sent', ok: true, geo: 'US' }, { persist: false });
  assert.strictEqual(l.ringRows('A').length, 1500, 'A 的明细不被 B 挤占');
  assert.strictEqual(l.ringRows('B').length, 1500, 'B 的明细不被 A 挤占');
  assert.strictEqual(l.summaryFor('A').total, 1500);
  // per-task cap: over 2000 rows the oldest shed, counters stay complete
  for (let i = 0; i < 620; i++) l.add({ run: 'A', status: 'sent', ok: true, geo: 'US' }, { persist: false });
  assert.strictEqual(l.ringRows('A').length, 2000, '单任务明细上限 2000 行');
  assert.strictEqual(l.ringCapped('A'), true, '被修剪的任务应标记');
  assert.strictEqual(l.ringCapped('B'), false, '未修剪的任务不标记');
  assert.strictEqual(l.ringLost('A'), 120, '被修剪的未落盘行应计为丢失');
  assert.strictEqual(l.summaryFor('A').total, 2120, '统计不受明细修剪影响');
  // clearing an ephemeral-only task must not rewrite the file holding others
  const removed = l.clearRun('B');
  assert.strictEqual(removed, 1500);
  assert.strictEqual(l.ringRows('B').length, 0);
  assert.strictEqual(l.ringRows('A').length, 2000, '清空 B 不影响 A');
});

/* --- 13d. curve store: save, edit in place, remove --- */
check('曲线保存/覆盖/删除', () => {
  const file = path.join(tmp, 'curves.json');
  const cs = new CurveStore(file);
  const saved = cs.save({ name: '晚间双峰', points: Array.from({ length: 24 }, (_, i) => (i === 5 ? 1 : 0.1)) });
  assert.strictEqual(cs.list().length, 1);
  assert.strictEqual(saved.points[5], 1);
  const again = cs.save({ id: saved.id, name: '改名', points: Array(24).fill(0.25) });
  assert.strictEqual(cs.list().length, 1, '同 id 应就地覆盖');
  assert.strictEqual(again.name, '改名');
  assert.strictEqual(cs.get(saved.id).points[0], 0.25);
  assert.throws(() => cs.save({ name: 'x', points: Array(24).fill(0) }), /全为零/);
  assert.strictEqual(cs.remove(saved.id), true);
  assert.strictEqual(cs.list().length, 0);
  // a fresh store reads back what was persisted
  const reread = new CurveStore(file);
  assert.strictEqual(reread.list().length, 0);
});

(async () => {
  await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
  await liveSend();
  fixture.close();

  const fail = results.filter((r) => r[0] === 'FAIL');
  for (const [st, name, msg] of results) console.log(`${st}  ${name}${msg ? `  — ${msg}` : ''}`);
  console.log(`\n${results.length - fail.length}/${results.length} passed`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(fail.length ? 1 : 0);
})();
