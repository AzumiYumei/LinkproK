'use strict';
/**
 * Full-stack integration check, one process:
 *   node test/e2e.js
 *
 * Boots the fixture endpoint and the API on a temp port, then drives the real
 * HTTP surface exactly like the panel: save a curve -> save an app template ->
 * probe -> start several tasks at once -> inspect each task's stats and ledger
 * -> stop / clear / delete. Exits non-zero if any stage reports a bad result.
 *
 * The single-arm template library is gone, so every task here names an app
 * template; each app keeps the shape the old template had (one fixture arm).
 */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctvsig-e2e-'));

const { server: fixture } = require('./fixture');

const boot = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', r));
const api = (base, p, method = 'GET', body) =>
  fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (res) => ({ code: res.status, data: await res.json().catch(() => ({})) }));

(async () => {
  await boot(fixture);
  const fxPort = fixture.address().port;

  // point config at the local fixture before requiring the server
  process.env.CTVSIG_DATA = tmp;
  const cfg = require('../lib/config');
  cfg.CONFIG.curvesFile = path.join(tmp, 'curves.json');
  cfg.CONFIG.ledgerFile = path.join(tmp, 'ledger.jsonl');
  cfg.CONFIG.runsFile = path.join(tmp, 'runs.json');
  cfg.CONFIG.claimIpsFile = path.join(tmp, 'claim-ips.json');
  cfg.CONFIG.claimFlushMs = 400;
  cfg.CONFIG.appTemplatesFile = path.join(tmp, 'app-templates.json');
  cfg.CONFIG.port = 0;

  // 0. boot migration: a v2 seed (no pid pool, flat 1-per-row pool, literal pid
  // on the arm) is upgraded; a hand-edited app keeps its data but gains a pid
  // pool derived from its arm literal and a percent pool
  const seedApps = require('../lib/seed-apps');
  const v2Seed = JSON.parse(JSON.stringify(seedApps.flickreels()));
  delete v2Seed.pids;
  v2Seed.seedVersion = 2;
  for (const arm of Object.values(v2Seed.arms)) {
    arm.query = arm.query.map(([k, v]) => (String(k).toLowerCase() === 'pid' ? [k, 'Social_facebook_linkpro_10448'] : [k, v]));
  }
  v2Seed.promotions.forEach((p) => { p.weight = 1; });
  const legacyApp = {
    id: 'legacy-app', name: '旧应用',
    app: { name: '旧应用', package: 'com.example.legacy', platform: 'android' },
    arms: {
      ctv: {
        enabled: true, url: `http://127.0.0.1:${fxPort}/ok`,
        query: [['pid', 'Social_tiktok_linkpro_10448'], ['cc', '{{geo}}'], ['lang', '{{lang}}']],
        headers: [['User-Agent', '{{ua}}']],
        expect: { require: [], bound: [], forbid: [] },
      },
    },
    promotions: [
      { id: 'zshi_91', number: '91', name: '剧 91', c: 'linkpro-fb{zshi_91}', deep_link_value: 'home_91_0_0_', weight: 1 },
      { id: 'zshi_92', number: '92', name: '剧 92', c: 'linkpro-fb{zshi_92}', deep_link_value: 'home_92_0_0_', weight: 1 },
    ],
  };
  fs.writeFileSync(cfg.CONFIG.appTemplatesFile, JSON.stringify([v2Seed, legacyApp]), 'utf8');

  const app = require('../server');
  const info = await app.start();
  const base = `http://127.0.0.1:${info.port}`;

  const step = [];
  const ok = (name, cond, detail = '') => {
    step.push([cond ? 'PASS' : 'FAIL', name, cond ? '' : detail]);
  };
  const EMPTY = { require: [], bound: [], forbid: [] };

  /** Create a fixture-backed app with one arm (the old single-template shape). */
  const makeApp = async (id, arm, extra = {}) => {
    const row = {
      id,
      name: id,
      app: { name: id, package: `com.example.${id}`, platform: 'android' },
      arms: { ctv: { enabled: true, method: 'GET', url: `http://127.0.0.1:${fxPort}/ok`, headers: [['User-Agent', '{{ua}}']], successStatus: 200, successBody: 'OK', expect: EMPTY, ...arm } },
      ...extra,
    };
    return api(base, '/api/app-templates', 'POST', row);
  };

  // 1 curve studio removed: GET /api/curves returns [] (for deploy verify compat),
  // POST/DELETE /api/curves are rejected with 400
  const curvesList = await api(base, '/api/curves');
  ok('曲线接口返回空列表兼容', curvesList.code === 200 && Array.isArray(curvesList.data.rows) && curvesList.data.rows.length === 0, JSON.stringify(curvesList.data).slice(0, 120));
  const curveSave = await api(base, '/api/curves', 'POST', {
    name: 'e2e 晚间',
    tz: 'America/New_York',
    nodes: [[0, 0.05, 0.5], [14, 0.4, 0.5], [20, 1, 0.5], [24, 0.05, 0.5]],
  });
  ok('新增自定义曲线已禁用', curveSave.code === 400, JSON.stringify(curveSave.data).slice(0, 120));
  const curveDel = await api(base, '/api/curves/cur_missing', 'DELETE');
  ok('删除自定义曲线已禁用', curveDel.code === 400, JSON.stringify(curveDel.data).slice(0, 120));

  // 0a. the boot migration upgraded the v2 seed and derived a pid pool from the
  // legacy arm's literal pid, rebinding the arm slot to the pool
  const booted = (await api(base, '/api/app-templates')).data.rows || [];
  const upgraded = booted.find((a) => a.id === 'flickreels');
  const legacy = booted.find((a) => a.id === 'legacy-app');
  ok('开机升级 v2 种子到 v3', upgraded?.seedVersion === 3 && (upgraded.pids || []).map((p) => p.id).join('/') === 'facebook/tiktok/youtube', JSON.stringify(upgraded && { v: upgraded.seedVersion, pids: upgraded.pids }));
  ok('开机升级把剧集池归一为百分比', Math.round((upgraded.promotions || []).reduce((s, p) => s + p.weight, 0)) === 100, JSON.stringify((upgraded.promotions || []).map((p) => p.weight)));
  ok('手改应用从臂字面量推导 PID 池', legacy?.pids?.length === 1 && legacy.pids[0].pid === 'Social_tiktok_linkpro_10448' && legacy.pids[0].cPrefix === 'linkpro-tk', JSON.stringify(legacy && legacy.pids));
  const legacyPidSlot = (legacy?.arms?.ctv?.query || []).find(([k]) => k === 'pid');
  ok('手改应用的臂 pid 改为 {{promo_pid}}', legacyPidSlot && legacyPidSlot[1] === '{{promo_pid}}', JSON.stringify(legacyPidSlot));
  ok('手改应用的剧集池按比例归一', Math.round((legacy?.promotions || []).reduce((s, p) => s + p.weight, 0)) === 100, JSON.stringify((legacy?.promotions || []).map((p) => p.weight)));

  // 2 an app template with bindings (smoke arms opt out of the default
  // require/bound: they only carry cc/lang/ip and must stay runnable as-is)
  const tpl = await makeApp('e2e', {
    query: [['cc', '{{geo}}'], ['lang', '{{lang}}'], ['ip', '{{ip}}']],
    successJson: { status: 'OK' },
  });
  ok('保存应用模板', tpl.code === 200 && tpl.data.row?.id === 'e2e', JSON.stringify(tpl.data));
  const tid = 'e2e';

  // 3 probe one (unaffected by task modes, always persisted)
  const probe = await api(base, `/api/app-templates/${tid}/probe`, 'POST', { arm: 'ctv' });
  ok('实发一次成功', probe.data.ok === true && probe.data.body.includes('"status":"OK"'), JSON.stringify(probe.data).slice(0, 300));

  // 3a. a roku-only arm: probe keeps working on a country without Roku,
  // but says so (osFallback) instead of quietly minting a device JP never sells
  const rTpl = await makeApp('e2e-roku', { os: { roku: 1 }, query: [['ip', '{{ip}}']] });
  const rid = 'e2e-roku';
  ok('roku 臂存盘', rTpl.code === 200 && JSON.stringify(rTpl.data.row.arms.ctv.os) === '{"roku":1}', JSON.stringify(rTpl.data).slice(0, 200));
  const pUS = await api(base, `/api/app-templates/${rid}/probe`, 'POST', { arm: 'ctv', geo: 'US' });
  ok('有 Roku 的国家按 Roku 发', pUS.data.ok === true && pUS.data.identity.os === 'roku' && !pUS.data.osFallback, JSON.stringify({ os: pUS.data.identity && pUS.data.identity.os, fb: pUS.data.osFallback }));
  // the probe draws from the claim pool exactly like a run slot (a synthetic
  // af_ip no run ever sees would make probe results unrepresentative)
  ok('probe 也走领取池', pUS.data.identity.ip_source === 'pool' && /^\d+\.\d+\.\d+\.\d+$/.test(pUS.data.identity.ip), JSON.stringify({ src: pUS.data.identity.ip_source, ip: pUS.data.identity.ip }));
  // the claim flush is debounced 2 s (a crash loses at most the last two
  // seconds of claims), so wait past that window before reading the file
  await new Promise((r) => setTimeout(r, 900));
  const claimFile = JSON.parse(fs.readFileSync(cfg.CONFIG.claimIpsFile, 'utf8'));
  ok('领到的地址已记入池账', Boolean(claimFile.US && claimFile.US[pUS.data.identity.ip]), JSON.stringify(claimFile).slice(0, 200));
  const pJP = await api(base, `/api/app-templates/${rid}/probe`, 'POST', { arm: 'ctv', geo: 'JP' });
  ok('无 Roku 的国家回落并标记', pJP.data.ok === true && pJP.data.osFallback === true && pJP.data.identity.os !== 'roku', JSON.stringify({ os: pJP.data.identity && pJP.data.identity.os, fb: pJP.data.osFallback }));
  ok('回落外壳也不为空', Boolean(pJP.data.identity.os));
  ok('坏国家在 probe 报错不落空 id', (await api(base, `/api/app-templates/${rid}/probe`, 'POST', { arm: 'ctv', geo: 'ZZ' })).code === 400);
  // a country with no shell at all takes no address, so nothing is burnt there
  await new Promise((r) => setTimeout(r, 900));
  const afterZZ = JSON.parse(fs.readFileSync(cfg.CONFIG.claimIpsFile, 'utf8'));
  const zzBefore = await makeApp('e2e-roku-zz', { os: { roku: 1 }, query: [['ip', '{{ip}}']] });
  const zzid = 'e2e-roku-zz';
  const pZZ = await api(base, `/api/app-templates/${zzid}/probe`, 'POST', { arm: 'ctv', geo: 'ZZ' });
  ok('坏国家在 probe 报错', zzBefore.code === 200 && pZZ.code === 400);
  ok('坏国家不消耗池额度', !afterZZ.ZZ || Object.keys(afterZZ.ZZ).length === 0, JSON.stringify(afterZZ.ZZ));
  const thRun = await api(base, '/api/runs', 'POST', { appTemplateId: rid, geoMode: 'TH', count: 4, days: 0 });
  ok('正式运行点名无外壳的国家', thRun.code === 400 && /TH/.test(thRun.data.error), JSON.stringify(thRun.data));

  // 4 two tasks at once: a fast volumetric one and a spread one, both running
  // concurrently; the fast one must finish while the spread one is still alive
  const fast = await api(base, '/api/runs', 'POST', {
    name: '快速任务', appTemplateId: tid, geoMode: 'all', count: 20, concurrency: 8, days: 0,
  });
  ok('启动任务 A（不铺开）', fast.code === 200 && fast.data.run?.stats.total === 20, JSON.stringify(fast.data));
  const fastId = fast.data.run?.id;
  const slow = await api(base, '/api/runs', 'POST', {
    name: '铺开任务', appTemplateId: tid, geoMode: 'DE', count: 40, concurrency: 6, days: 2,
    curve: { mode: 'preset', id: 'us-tv-v1' },
  });
  ok('启动任务 B（通用预设按 DE 铺开）', slow.code === 200 && slow.data.run?.stats.total === 40, JSON.stringify(slow.data).slice(0, 200));
  const slowId = slow.data.run?.id;
  const live = await api(base, '/api/runs');
  const liveIds = live.data.rows.filter((r) => ['running', 'pending', 'stopping'].includes(r.state)).map((r) => r.id);
  ok('两条任务可同时进行', liveIds.includes(fastId) && liveIds.includes(slowId), JSON.stringify(liveIds));

  const waitState = async (rid, states, tries = 80) => {
    for (let i = 0; i < tries; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const me = (await api(base, '/api/runs')).data.rows.find((r) => r.id === rid);
      if (me && states.includes(me.state)) return me;
    }
    return null;
  };
  const fastFinal = await waitState(fastId, ['finished', 'stopped']);
  ok('任务 A 跑完且全部成功', fastFinal && fastFinal.state === 'finished' && fastFinal.stats.sent === 20 && fastFinal.stats.done === 20, JSON.stringify(fastFinal?.stats));

  // the spread task is still alive while the fast one is done; its plan must
  // total its count and it must NOT have fired its batch up front
  const slowMid = (await api(base, '/api/runs')).data.rows.find((r) => r.id === slowId);
  ok('任务 B 仍在进行（多任务并存）', slowMid && ['running', 'pending', 'stopping'].includes(slowMid.state), JSON.stringify(slowMid?.state));
  const planTotal = (slowMid.perDay || []).reduce((a, d) => a + d.count, 0);
  ok('任务 B 计划按天守恒', planTotal === 40 && (slowMid.perDay || []).length >= 1, `planTotal=${planTotal} days=${(slowMid.perDay || []).length}`);
  ok('任务 B 锚定 Berlin 且跨日', slowMid?.tz === 'Europe/Berlin' && slowMid?.days >= 1, `tz=${slowMid?.tz} days=${slowMid?.days}`);
  let fired = 0;
  for (let i = 0; i < 40 && fired < 2; i++) {
    await new Promise((r) => setTimeout(r, 300));
    const me = (await api(base, '/api/runs')).data.rows.find((r) => r.id === slowId);
    fired = (me.actualBins || []).reduce((a, b) => a + b, 0);
  }
  // 40 signals over two full days: in the first ~12 s at most a couple can
  // legally land; the old window model would have flushed all of them
  ok('铺开任务不抢跑（头几秒最多零星几条）', fired <= 6, `fired=${fired}`);
  const stopped = await api(base, `/api/runs/${slowId}/stop`, 'POST', {});
  ok('停止任务 B', stopped.code === 200, JSON.stringify(stopped.data).slice(0, 120));
  const slowFinal = await waitState(slowId, ['stopped']);
  {
    const attempted = slowFinal ? slowFinal.stats.sent + slowFinal.stats.failed + slowFinal.stats.error : -1;
    const actualTotal = slowFinal ? (slowFinal.actualBins || []).reduce((a, b) => a + b, 0) : -1;
    // stop may land mid-flight; actual-hour buckets update as signals land
    ok('任务 B 已停且实际桶不超发出数', slowFinal && attempted >= actualTotal - 2 && attempted >= fired, `attempted=${attempted} actual=${actualTotal}`);
  }

  // 5 per-task detail: counters, disk-backed ledger, gold request text
  for (const [rid, label, expect] of [[fastId, 'A', 20], [slowId, 'B', null]]) {
    const detail = await api(base, `/api/runs/${rid}`);
    ok(`任务 ${label} 详情汇总`, detail.code === 200 && detail.data.summary, JSON.stringify(detail.data).slice(0, 160));
    const total = detail.data.ledger.total;
    if (expect != null) ok(`任务 ${label} 明细行数`, total === expect, `total=${total}`);
    const sent = detail.data.summary.ok;
    // Task A must have sent everything; Task B was stopped before its
    // first due slots (that is the point of the fix), so it may have sent
    // nothing at all — but any row it does have must be accounted for.
    if (expect != null) {
      ok(`任务 ${label} 成功计数一致`, sent >= 1, `ok=${sent}`);
    } else {
      ok(`任务 ${label} 计数自洽`, sent <= 40 && total <= sent, `ok=${sent} rows=${total}`);
    }
    if (detail.data.ledger.rows[0]) {
      ok(`任务 ${label} 明细含请求全文`, Boolean(detail.data.ledger.rows[0].request?.url?.includes('/ok')), JSON.stringify(detail.data.ledger.rows[0]).slice(0, 160));
    }
    // status filter on the task's own rows
    const failedOnly = await api(base, `/api/runs/${rid}?status=failed`);
    ok(`任务 ${label} 状态过滤`, failedOnly.data.ledger.rows.every((r) => r.status === 'failed'), '');
  }

  // 5b. one task's rows never leak into another's
  const detailA = await api(base, `/api/runs/${fastId}`);
  const detailB = await api(base, `/api/runs/${slowId}`);
  ok('任务明细互相独立', detailA.data.ledger.rows.every((r) => r.run === fastId) && detailB.data.ledger.rows.every((r) => r.run === slowId), '');

  // 6 recordMode 'none': counters complete, rows stay session-only
  const quiet = await api(base, '/api/runs', 'POST', {
    name: '静默', appTemplateId: tid, geoMode: 'DE', count: 6, concurrency: 3, days: 0,
  });
  const qid = quiet.data.run?.id;
  await waitState(qid, ['finished', 'stopped']);
  const qDetail = await api(base, `/api/runs/${qid}`);
  ok('不记录模式明细均为未落盘', qDetail.data.ledger.total === 6 && qDetail.data.ledger.rows.every((r) => r.persisted === false), JSON.stringify(qDetail.data).slice(0, 160));
  const diskLines = fs.readFileSync(cfg.CONFIG.ledgerFile, 'utf8').trim().split('\n').filter(Boolean);
  ok('不记录模式文件里零行', !diskLines.some((line) => line.includes(qid)), `文件 ${diskLines.length} 行`);
  ok('不记录模式统计仍完整', qDetail.data.summary.total === 6 && qDetail.data.summary.ok + qDetail.data.summary.fail + qDetail.data.summary.err === 6, JSON.stringify(qDetail.data.summary));

  // 6b. recordMode 'fail' with an app that is judged failed: rows persist
  const badTpl = await makeApp('e2e-bad', { query: [['cc', 'US'], ['lang', 'xx']] });
  const btid = 'e2e-bad';
  const badRun = await api(base, '/api/runs', 'POST', {
    name: '判失败', appTemplateId: btid, geoMode: 'DE', count: 3, concurrency: 2, days: 0, recordMode: 'fail',
  });
  ok('判失败应用存盘', badTpl.code === 200 && badRun.code === 200, JSON.stringify(badRun.data).slice(0, 200));
  const brid = badRun.data.run?.id;
  await waitState(brid, ['finished', 'stopped']);
  const bDetail = await api(base, `/api/runs/${brid}`);
  ok('仅失败模式失败行落盘', bDetail.data.summary.fail === 3 && bDetail.data.ledger.rows.every((r) => r.persisted !== false), JSON.stringify(bDetail.data.summary));
  const diskLines2 = fs.readFileSync(cfg.CONFIG.ledgerFile, 'utf8').trim().split('\n').filter(Boolean);
  ok('失败行确实写进文件', diskLines2.some((line) => line.includes(brid)), `文件 ${diskLines2.length} 行`);

  // 6c. a 200 + "OK" answer that carries x-cache: Error is a failure, not a send.
  // Proves the CDN error page cannot inflate the success count end to end.
  const cacheTpl = await makeApp('e2e-xcache', {
    url: `http://127.0.0.1:${fxPort}/ok?xcache=error`,
    query: [['cc', '{{geo}}'], ['lang', '{{lang}}']],
    successJson: { status: 'OK' },
  });
  const ctid = 'e2e-xcache';
  const cacheRun = await api(base, '/api/runs', 'POST', {
    name: '缓存错误页', appTemplateId: ctid, geoMode: 'US', count: 6, concurrency: 3, days: 0,
  });
  ok('缓存错误页应用存盘', cacheTpl.code === 200 && cacheRun.code === 200, JSON.stringify(cacheRun.data).slice(0, 200));
  const crid = cacheRun.data.run?.id;
  await waitState(crid, ['finished', 'stopped']);
  const cDetail = await api(base, `/api/runs/${crid}?limit=50`);
  // every slot fails once and is never re-sent: 6 failed slots, no success,
  // and every row is a cache error
  ok('x-cache error：200+OK 仍全判失败', cDetail.data.summary.ok === 0 && cDetail.data.summary.fail === 6, JSON.stringify(cDetail.data.summary));
  ok('x-cache error：明细标缓存错误', cDetail.data.ledger.rows.every((r) => r.cacheState === 'error' && r.status === 'failed'), JSON.stringify(cDetail.data.ledger.rows.map((r) => [r.status, r.cacheState])).slice(0, 200));
  ok('x-cache error：失败不补发（6 槽各一次尝试）', cDetail.data.ledger.rows.length === 6, `rows=${cDetail.data.ledger.rows.length}`);
  const cRun = cDetail.data.run;
  ok('x-cache error：失败直方图与该任务一致', (cRun.failBins || []).reduce((a, b) => a + b, 0) === 6 && (cRun.actualBins || []).reduce((a, b) => a + b, 0) === 6, JSON.stringify({ fail: cRun.failBins, act: cRun.actualBins }));

  // 7 clear one task's ledger: rows go, other tasks and the task record stay
  const cleared = await api(base, `/api/runs/${fastId}/ledger`, 'DELETE');
  ok('清空单任务明细', cleared.code === 200 && cleared.data.removed === 20, JSON.stringify(cleared.data));
  const afterClear = await api(base, `/api/runs/${fastId}`);
  ok('清空后该任务明细为空', afterClear.data.ledger.total === 0, JSON.stringify(afterClear.data.ledger).slice(0, 120));
  const otherStill = await api(base, `/api/runs/${slowId}`);
  ok('清空不影响其他任务', otherStill.data.ledger.total >= fired, `total=${otherStill.data.ledger.total}`);

  // 8 delete a task: record removed, rows removed
  const del = await api(base, `/api/runs/${fastId}`, 'DELETE');
  ok('删除任务', del.code === 200 && del.data.ok === true, JSON.stringify(del.data));
  const gone = await api(base, `/api/runs/${fastId}`);
  ok('删除后任务不可见', gone.code === 404, String(gone.code));

  // 9 deleting a live task is rejected
  const slowAgain = await api(base, '/api/runs', 'POST', {
    name: '再铺开', appTemplateId: tid, geoMode: 'DE', count: 30, concurrency: 4, days: 1, curve: { mode: 'local' },
  });
  const s2 = slowAgain.data.run?.id;
  const delLive = await api(base, `/api/runs/${s2}`, 'DELETE');
  ok('运行中任务禁止删除', delLive.code === 400, JSON.stringify(delLive.data));
  await api(base, `/api/runs/${s2}/stop`, 'POST', {});

  // 10 built-in schedule preview mirrors the planner and totals to count
  const sched = await api(base, '/api/schedule?geo=DE&count=240&days=3');
  ok('作息预览接口', sched.code === 200 && sched.data.bins.length === 24 && sched.data.days === 3
    && sched.data.perDay.reduce((a, d) => a + d.count, 0) === 240, JSON.stringify(sched.data).slice(0, 260));
  ok('预览含时区与区间', typeof sched.data.tz === 'string' && sched.data.rangeStart && sched.data.rangeEnd, JSON.stringify(sched.data).slice(0, 200));

  // 10-0 weighted multi-country: the preview and the task must agree
  const wSched = await api(base, '/api/schedule?geos=US:3,DE:1&count=400&days=1');
  ok('加权预览按权重分配', wSched.code === 200 && wSched.data.geos === 'US:3,DE:1' && wSched.data.perDay.reduce((a, d) => a + d.count, 0) === 400, JSON.stringify(wSched.data).slice(0, 200));
  const wRun = await api(base, '/api/runs', 'POST', {
    name: '加权任务', appTemplateId: tid, geoList: ['US', 'DE'], geoWeights: [3, 1], count: 40, concurrency: 4, days: 1,
  });
  const wr = wRun.data.run;
  ok('加权任务冻结国家与权重', wRun.code === 200 && JSON.stringify(wr && wr.def && wr.def.geoList) === '["US","DE"]' && JSON.stringify(wr && wr.def && wr.def.geoWeights) === '[3,1]', JSON.stringify(wr && wr.def).slice(0, 200));
  const wrTz = wr && wr.tz;
  const wPlan = await api(base, '/api/schedule?geos=US:3,DE:1&count=10&days=1');
  ok('多国锚定最重的国家', typeof wrTz === 'string' && wrTz === wPlan.data.tz, `run=${wrTz} preview=${wPlan.data.tz}`);
  if (wr && wr.id) await api(base, `/api/runs/${wr.id}/stop`, 'POST', {});
  ok('未知地区被拒', (await api(base, '/api/runs', 'POST', { appTemplateId: tid, geoList: ['ZZ'], count: 2 })).code === 400);
  ok('坏预览地区被拒', (await api(base, '/api/schedule?geos=ZZ&count=2')).code === 400);

  // 10a. built-in strategy catalog: universal timezone-agnostic presets
  const presetsRes = await api(base, '/api/presets');
  const presetRows = presetsRes.data.rows || [];
  ok('内置通用策略目录', presetsRes.code === 200 && presetRows.length === 7 && presetRows.every((p) => p.id && p.name && p.tz === null && !/美国|英国/.test(p.name) && p.curve?.length === 25) && typeof presetsRes.data.source === 'string', JSON.stringify(presetsRes.data).slice(0, 200));
  const realPreset = presetRows.find((p) => p.id === 'us-tv-v1');
  ok('内置目录含通用电视曲线且峰值在 20 点', Boolean(realPreset) && realPreset.curve[20][1] === Math.max(...realPreset.curve.map((n) => n[1])), JSON.stringify(realPreset?.curve?.slice(18, 22)));

  // 10b. preset preview adapts automatically to each target region timezone
  const presetSched = await api(base, '/api/schedule?geo=US&count=480&days=2&preset=us-tv-v1&noise=0');
  ok('内置曲线预览按当地时钟落点', presetSched.code === 200 && presetSched.data.preset === 'us-tv-v1'
    && presetSched.data.tz === 'America/New_York'
    && presetSched.data.perDay.reduce((a, d) => a + d.count, 0) === 480, JSON.stringify(presetSched.data).slice(0, 260));
  const eve = presetSched.data.bins[18] + presetSched.data.bins[19] + presetSched.data.bins[20] + presetSched.data.bins[21];
  const nite = presetSched.data.bins[2] + presetSched.data.bins[3] + presetSched.data.bins[4];
  ok('内置曲线预览晚间远高于凌晨', eve > nite * 15, `eve=${eve} nite=${nite}`);

  const jpSched = await api(base, '/api/schedule?geo=JP&count=480&days=2&preset=us-tv-v1&noise=0');
  const jpEve = jpSched.data.bins[18] + jpSched.data.bins[19] + jpSched.data.bins[20] + jpSched.data.bins[21];
  const jpNite = jpSched.data.bins[2] + jpSched.data.bins[3] + jpSched.data.bins[4];
  ok('同一曲线用于 JP 自动适配东京时区', jpSched.code === 200 && jpSched.data.tz === 'Asia/Tokyo' && jpEve > jpNite * 15, `tz=${jpSched.data.tz} eve=${jpEve} nite=${jpNite}`);

  const deSched = await api(base, '/api/schedule?geo=DE&count=480&days=2&preset=uk-exposure-v1&noise=0');
  ok('晚间通用曲线用于 DE 自动适配柏林时区', deSched.code === 200 && deSched.data.tz === 'Europe/Berlin', `tz=${deSched.data.tz}`);

  const customSched = await api(base, '/api/schedule?geo=US&curve=cur_x');
  ok('调度预览拒绝自定义曲线参数', customSched.code === 400, JSON.stringify(customSched.data));

  // 10c. a task created on a preset freezes the resolved nodes with tz=null
  const presetRun = await api(base, '/api/runs', 'POST', {
    name: '内置曲线任务', appTemplateId: tid, geoMode: 'US', count: 24, concurrency: 24, days: 1,
    curve: { mode: 'preset', id: 'us-tv-v1' }, noise: 0.3,
  });
  const pr = presetRun.data.run;
  ok('内置曲线任务可创建且快照冻结', presetRun.code === 200 && pr?.curve?.mode === 'preset' && pr.curve.id === 'us-tv-v1' && Array.isArray(pr.curve.nodes) && pr.curve.nodes.length === 25, JSON.stringify(pr?.curve).slice(0, 200));
  ok('任务记录噪声参数', pr?.def?.noise === 0.3, JSON.stringify(pr?.def?.noise));
  ok('任务快照通用且主时区按地区解析', pr?.curve?.tz === null && pr?.tz === 'America/New_York' && pr?.def?.days === 1, JSON.stringify({ curveTz: pr?.curve?.tz, tz: pr?.tz, days: pr?.def?.days }));
  await api(base, `/api/runs/${pr.id}/stop`, 'POST', {});

  const jpRun = await api(base, '/api/runs', 'POST', {
    name: 'JP 通用曲线任务', appTemplateId: tid, geoMode: 'JP', count: 12, concurrency: 12, days: 1,
    curve: { mode: 'preset', id: 'us-tv-v1' },
  });
  ok('JP 预设任务主时区为东京', jpRun.code === 200 && jpRun.data.run?.tz === 'Asia/Tokyo' && jpRun.data.run?.curve?.tz === null, JSON.stringify({ tz: jpRun.data.run?.tz, curveTz: jpRun.data.run?.curve?.tz }));
  await api(base, `/api/runs/${jpRun.data.run?.id}/stop`, 'POST', {});

  // 10d. unknown preset is rejected, not silently downgraded
  const badPreset = await api(base, '/api/runs', 'POST', {
    name: '坏内置曲线', appTemplateId: tid, geoMode: 'US', count: 2, days: 1, curve: { mode: 'preset', id: 'nope' },
  });
  ok('未知内置曲线被拒绝', badPreset.code === 400, JSON.stringify(badPreset.data));

  // 10e. noise on a universal preset: plan stays valid and per-task persist cap applies
  const noisyA = await api(base, '/api/runs', 'POST', {
    name: '噪声任务', appTemplateId: tid, geoMode: 'US', count: 30, concurrency: 30, days: 0,
    curve: { mode: 'preset', id: 'us-general-v1' }, noise: 1,
  });
  ok('噪声任务可创建', noisyA.code === 200 && noisyA.data.run?.def?.noise === 1, JSON.stringify(noisyA.data).slice(0, 160));
  await waitState(noisyA.data.run.id, ['finished', 'stopped']);
  const noisyDetail = await api(base, `/api/runs/${noisyA.data.run.id}`);
  ok('噪声任务记录落盘上限', noisyDetail.data.taskRows === 1000, JSON.stringify({ taskRows: noisyDetail.data.taskRows }));

  // 10f. custom curve mode on /api/runs is rejected
  const customRun = await api(base, '/api/runs', 'POST', {
    name: '禁止自定义', appTemplateId: tid, geoMode: 'US', count: 10, days: 1,
    curve: { mode: 'custom', name: '自定义', nodes: [[0, 1, 0.5], [24, 1, 0.5]] },
  });
  ok('新增自定义曲线任务被拒绝', customRun.code === 400, JSON.stringify(customRun.data));

  // 10h. count cap: over maxCount is turned away with a named limit before any
  // multi-hundred-MB slot table is built
  const metaRes = await api(base, '/api/meta');
  ok('meta 暴露数量上限', metaRes.code === 200 && Number(metaRes.data.limits?.maxCount) > 0 && Number(metaRes.data.limits?.maxLiveSlots) > 0, JSON.stringify(metaRes.data.limits));
  ok('meta 并发上限与全局预算允许 500 并发', Number(metaRes.data.limits?.maxConcurrency) >= 500 && Number(metaRes.data.limits?.maxGlobalInflight) >= 500, JSON.stringify(metaRes.data.limits));
  const highRun = await api(base, '/api/runs', 'POST', { name: '高并发配置', appTemplateId: tid, geoMode: 'US', count: 1, concurrency: 500, days: 0 });
  ok('并发 500 不被截断', highRun.code === 200 && highRun.data.run?.def?.concurrency === 500, JSON.stringify(highRun.data.run?.def || highRun.data).slice(0, 240));
  await waitState(highRun.data.run?.id, ['finished', 'stopped']);
  // 10h2. system monitor endpoint: concurrency, loadavg, CPU, memory and disk
  const sysRes = await api(base, '/api/system');
  const sys = sysRes.data || {};
  ok('系统监控接口返回并发/负载/CPU/内存/磁盘指标',
    sysRes.code === 200
    && sys.concurrency && Number.isFinite(sys.concurrency.budget) && Array.isArray(sys.concurrency.tasks)
    && sys.cpu && Number.isFinite(sys.cpu.usagePct) && sys.cpu.cores >= 1
    && sys.memory && sys.memory.totalBytes > 0 && sys.memory.process?.rssBytes > 0
    && sys.disk && typeof sys.disk.ok === 'boolean'
    && Array.isArray(sys.alerts) && ['ok', 'warn', 'crit'].includes(sys.severity),
    JSON.stringify(sys).slice(0, 300));
  ok('系统监控磁盘与账本字段完整',
    !sys.disk?.ok || (sys.disk.totalBytes > 0 && sys.disk.availableBytes >= 0 && Number.isFinite(sys.disk.usedPct) && sys.disk.ledger && Number.isFinite(sys.disk.ledger.bytes)),
    JSON.stringify(sys.disk).slice(0, 240));
  const overRun = await api(base, '/api/runs', 'POST', { appTemplateId: tid, geoMode: 'US', count: metaRes.data.limits.maxCount + 1, days: 1 });
  ok('超上限数量被拒且点名上限', overRun.code === 400 && /上限/.test(overRun.data.error), JSON.stringify(overRun.data));

  // 10i. live-slot budget: slot tables held by this session's tasks (a stopped
  // task keeps its table) count against one aggregate ceiling
  const prevBudget = cfg.CONFIG.maxLiveSlots;
  cfg.CONFIG.maxLiveSlots = 1;
  const overLive = await api(base, '/api/runs', 'POST', { appTemplateId: tid, geoMode: 'US', count: 2, days: 1 });
  cfg.CONFIG.maxLiveSlots = prevBudget;
  ok('并发槽位预算按会话累计拒绝', overLive.code === 400 && /预算/.test(overLive.data.error), JSON.stringify(overLive.data));

  // 11. stop → resume: a stopped task continues from where it stopped;
  // already-attempted slots are not re-fired
  const slowTpl = await makeApp('e2e-slow', { query: [['cc', '{{geo}}'], ['lang', '{{lang}}'], ['delay', '600']] });
  const stid = 'e2e-slow';
  const rslow = await api(base, '/api/runs', 'POST', {
    name: '断续任务', appTemplateId: stid, geoMode: 'DE', count: 8, concurrency: 2, days: 0,
  });
  const rslowId = rslow.data.run?.id;
  ok('启动慢任务', slowTpl.code === 200 && rslow.code === 200 && rslow.data.run?.stats.total === 8, JSON.stringify(rslow.data).slice(0, 160));
  await new Promise((r) => setTimeout(r, 1800)); // the first wave is in flight now
  const sysLive = await api(base, '/api/system');
  const liveTask = (sysLive.data.concurrency?.tasks || []).find((t) => t.id === rslowId);
  ok('系统监控实时显示运行中任务的在飞并发',
    sysLive.code === 200 && Boolean(liveTask) && liveTask.active > 0 && liveTask.base === 2 && liveTask.limit > 0 && sysLive.data.concurrency.inflight >= liveTask.active,
    JSON.stringify({ task: liveTask, conc: sysLive.data.concurrency }).slice(0, 320));
  await api(base, `/api/runs/${rslowId}/stop`, 'POST', {});
  const stoppedMid = await waitState(rslowId, ['stopped']);
  ok('停止后可继续', Boolean(stoppedMid && stoppedMid.resumable), JSON.stringify({ state: stoppedMid?.state, resumable: stoppedMid?.resumable, done: stoppedMid?.stats.done }));
  const resumeRes = await api(base, `/api/runs/${rslowId}/resume`, 'POST', {});
  ok('继续被接受', resumeRes.code === 200 && ['running', 'pending'].includes(resumeRes.data.run?.state), JSON.stringify(resumeRes.data).slice(0, 160));
  const resumedFinal = await waitState(rslowId, ['finished', 'stopped'], 160);
  const attempts = resumedFinal ? resumedFinal.stats.sent + resumedFinal.stats.failed + resumedFinal.stats.error : -1;
  ok('续跑跑完且不重发', Boolean(resumedFinal) && resumedFinal.state === 'finished' && resumedFinal.stats.done === 8 && attempts === 8, JSON.stringify({ state: resumedFinal?.state, done: resumedFinal?.stats.done, attempts }));
  const resAfterDone = await api(base, `/api/runs/${rslowId}/resume`, 'POST', {});
  ok('跑完后不许继续', resAfterDone.code === 400, JSON.stringify(resAfterDone.data));
  const stopAgain = await api(base, `/api/runs/${rslowId}/stop`, 'POST', {});
  ok('重复停止保持已停', stopAgain.code === 200 && stopAgain.data.run?.state === 'finished', JSON.stringify({ state: stopAgain.data.run?.state }));

  // 11a2. retry / top-up / row-cap / record-mode are not settings: client-supplied
  // values are ignored, a task always runs fail-only with fixed 1000 detail rows
  const forced = await api(base, '/api/runs', 'POST', {
    name: '强制参数', appTemplateId: tid, geoMode: 'US', count: 4, concurrency: 2, days: 0,
    retries: 5, topup: 1, taskRows: 99999, recordMode: 'all',
  });
  const fdef = forced.data.run?.def || {};
  ok('强制参数被服务端写死', forced.code === 200 && fdef.retries === 0 && fdef.topup === undefined && fdef.recordMode === 'fail' && fdef.taskRows === 1000, JSON.stringify(fdef).slice(0, 300));
  ok('meta 明细上限固定 1000 且无设置项', metaRes.data.limits?.taskRows === 1000 && !('maxTaskRows' in metaRes.data.limits) && !('defaultTaskRows' in metaRes.data.limits), JSON.stringify(metaRes.data.limits));
  await waitState(forced.data.run.id, ['finished', 'stopped']);

  // 11a3. detail rows are hard-capped at 1000 per task: a task with 1100 failed
  // slots keeps every counter, persists exactly 1000 rows, and never re-sends.
  // Disable edge cooldown here since this fixture permanently returns x-cache: error.
  const prevCoolForCap = cfg.CONFIG.edgeCooldownMs;
  cfg.CONFIG.edgeCooldownMs = 0;
  const capRun = await api(base, '/api/runs', 'POST', {
    name: '明细上限', appTemplateId: ctid, geoMode: 'US', count: 1100, concurrency: 60, days: 0, taskRows: 50000,
  });
  ok('明细上限任务可创建', capRun.code === 200 && capRun.data.run?.def?.taskRows === 1000, JSON.stringify(capRun.data.run?.def || capRun.data).slice(0, 240));
  const capFinal = await waitState(capRun.data.run.id, ['finished', 'stopped'], 160);
  cfg.CONFIG.edgeCooldownMs = prevCoolForCap;
  ok('明细上限任务全部结算且只发一次', capFinal && capFinal.state === 'finished' && capFinal.stats.done === 1100 && capFinal.stats.failed === 1100 && capFinal.stats.sent === 0, JSON.stringify(capFinal?.stats));
  const capId = capRun.data.run.id;
  const capDetail = await api(base, `/api/runs/${capId}?limit=20000`);
  const capDisk = fs.readFileSync(cfg.CONFIG.ledgerFile, 'utf8').trim().split('\n').filter((line) => line.includes(capId)).length;
  ok('任务明细落盘固定最多 1000 条', capDisk === 1000 && capDetail.data.ledger.total === 1100, JSON.stringify({ disk: capDisk, total: capDetail.data.ledger.total }));

  // 11b. rerun: a new task from the same definition (curve, record mode…)
  const rerunRes = await api(base, `/api/runs/${qid}/rerun`, 'POST', {});
  const r2 = rerunRes.data.run;
  ok('重来生成新任务', rerunRes.code === 200 && r2?.id && r2.id !== qid && rerunRes.data.from === qid, JSON.stringify(rerunRes.data).slice(0, 160));
  ok('重来保持原参数', r2?.stats.total === 6 && r2?.def?.geoMode === 'DE' && r2?.def?.recordMode === 'fail', JSON.stringify({ total: r2?.stats.total, geo: r2?.def?.geoMode, record: r2?.def?.recordMode }));
  await waitState(r2.id, ['finished', 'stopped']);
  // a running task refuses another rerun — the slow template keeps the window open
  const slowRerun = await api(base, `/api/runs/${rslowId}/rerun`, 'POST', {});
  const srId = slowRerun.data.run?.id;
  ok('按原参数重来（延迟模板）', slowRerun.code === 200 && slowRerun.data.run?.stats.total === 8, JSON.stringify(slowRerun.data).slice(0, 160));
  const rerunLive = await api(base, `/api/runs/${srId}/rerun`, 'POST', {});
  ok('进行中拒绝重来', rerunLive.code === 400, JSON.stringify(rerunLive.data));
  await api(base, `/api/runs/${srId}/stop`, 'POST', {});

  // 11c. app templates: one app, arms with their own device shapes, one drama
  // pool; a run mixes arms and dramas by exact quota and freezes the result
  const appsRes = await api(base, '/api/app-templates');
  const seededApp = (appsRes.data.rows || []).find((a) => a.id === 'flickreels');
  ok('应用模板开机自带 FlickReels', appsRes.code === 200 && Boolean(seededApp), JSON.stringify(appsRes.data).slice(0, 160));
  ok('FlickReels 含三臂与七部剧', seededApp?.armList?.join('/') === 'ctv/vta/cta' && seededApp.poolSize === 7, JSON.stringify({ arms: seededApp?.armList, pool: seededApp?.poolSize }));
  const profileOf = (arm) => (seededApp?.armProfiles || []).find((p) => p.arm === arm) || {};
  ok('三臂形状：CTV 跨平台+电视，VTA 手机，CTA 带 GAID',
    profileOf('ctv').tv === true && profileOf('ctv').xplatform === true && profileOf('ctv').gaid === false
    && profileOf('vta').kind === 'mobile' && profileOf('vta').model === true && profileOf('vta').gaid === false
    && profileOf('cta').gaid === true && profileOf('cta').model === true,
    JSON.stringify(seededApp?.armProfiles));

  // a fixture-backed app, so a run below hits the local endpoint and no
  // outside network: CTV (TV device) + VTA (handset), three dramas, two pids
  const fxArm = (kind) => ({
    enabled: true,
    method: 'GET',
    url: `http://127.0.0.1:${fxPort}/ok`,
    query: [['cc', '{{geo}}'], ['lang', '{{lang}}'], ['ip', '{{ip}}'], ['c', '{{promo_c}}'], ['dl', '{{promo_deep_link}}'], ['pid', '{{promo_pid}}'], ['plat', '{{platform}}'], ['cat', '{{category}}']],
    headers: [['User-Agent', '{{ua}}']],
    successStatus: 200,
    successBody: 'OK',
    expect: EMPTY,
    ...(kind === 'ctv' ? { os: { tizen: 1 } } : {}),
  });
  const testApp = {
    id: 'e2e-app',
    name: 'e2e 应用',
    app: { name: 'e2e', package: 'com.example.e2e', platform: 'android' },
    arms: { ctv: fxArm('ctv'), vta: fxArm('mobile') },
    pids: [
      { id: 'fb', pid: 'e2e-facebook', name: 'Facebook', weight: 100, cPrefix: '' },
      { id: 'tk', pid: 'e2e-tiktok', name: 'TikTok', weight: 0, cPrefix: 'linkpro-tk' },
    ],
    promotions: [
      { id: 'zshi_11', number: '11', name: '剧 11', c: 'linkpro-fb{zshi_11}', deep_link_value: 'home_11_0_0_', weight: 34 },
      { id: 'zshi_12', number: '12', name: '剧 12', c: 'linkpro-fb{zshi_12}', deep_link_value: 'home_12_0_0_', weight: 33 },
      { id: 'zshi_13', number: '13', name: '剧 13', c: 'linkpro-fb{zshi_13}', deep_link_value: 'home_13_0_0_', weight: 33 },
    ],
  };
  const savedApp = await api(base, '/api/app-templates', 'POST', testApp);
  ok('保存应用模板', savedApp.code === 200 && savedApp.data.row?.id === 'e2e-app', JSON.stringify(savedApp.data).slice(0, 200));
  ok('应用模板带 PID 池并按比例归一', savedApp.data.row?.pids?.length === 2 && Math.round(savedApp.data.row.pids.reduce((s, p) => s + p.weight, 0)) === 100, JSON.stringify(savedApp.data.row?.pids));

  const appPrev = await api(base, '/api/app-templates/e2e-app/app-preview', 'POST', { cc: 'us' });
  ok('两臂预览一次给出各自请求', appPrev.code === 200 && appPrev.data.arms?.length === 2 && appPrev.data.arms.every((a) => a.url.includes('/ok')), JSON.stringify(appPrev.data).slice(0, 240));
  ok('预览的 CTV 臂带电视 UA、VTA 臂带手机 UA',
    appPrev.data.arms.find((a) => a.arm === 'ctv')?.headers['User-Agent'] !== appPrev.data.arms.find((a) => a.arm === 'vta')?.headers['User-Agent'],
    JSON.stringify(appPrev.data.arms.map((a) => [a.arm, a.headers['User-Agent']])));
  ok('预览的 pid 来自 PID 池', appPrev.data.arms.every((a) => new URL(a.url).searchParams.get('pid') === 'e2e-facebook'), JSON.stringify(appPrev.data.arms.map((a) => new URL(a.url).searchParams.get('pid'))));
  // a preview of the TikTok channel rewrites the campaign code to its prefix
  const tkPrev = await api(base, '/api/app-templates/e2e-app/app-preview', 'POST', { cc: 'us', pid: 'tk' });
  ok('TikTok pid 预览改写剧集 c 前缀', tkPrev.code === 200 && new URL(tkPrev.data.arms[0].url).searchParams.get('pid') === 'e2e-tiktok' && /^linkpro-tk\{/.test(new URL(tkPrev.data.arms[0].url).searchParams.get('c')), JSON.stringify(tkPrev.data.arms.map((a) => a.url)).slice(0, 260));

  const mixPrev = await api(base, '/api/app-templates/e2e-app/mix', 'POST', {
    count: 40, armWeights: { ctv: 75, vta: 25 }, promotionMix: { zshi_11: 75, zshi_13: 25 }, pidMix: { fb: 75, tk: 25 },
  });
  ok('混合预览给出精确配额（信号/剧集/PID）',
    mixPrev.code === 200 && mixPrev.data.arms.find((a) => a.arm === 'ctv').planned === 30
    && mixPrev.data.arms.find((a) => a.arm === 'vta').planned === 10
    && mixPrev.data.promotions.length === 2
    && mixPrev.data.promotions.find((p) => p.id === 'zshi_11').planned === 30
    && mixPrev.data.pids.find((p) => p.id === 'fb').planned === 30
    && mixPrev.data.pids.find((p) => p.id === 'tk').planned === 10,
    JSON.stringify(mixPrev.data).slice(0, 300));
  const badMix = await api(base, '/api/app-templates/e2e-app/mix', 'POST', { count: 10, promotionMix: { zshi_nope: 10 } });
  ok('未知剧集被点名拒绝', badMix.code === 400 && /zshi_nope/.test(badMix.data.error), JSON.stringify(badMix.data));
  // the panel now sends whatever the operator sees; a zero share must exclude
  // that arm from the plan instead of leaving a stale quota behind
  const zeroMix = await api(base, '/api/app-templates/e2e-app/mix', 'POST', { count: 40, armWeights: { ctv: 0, vta: 100 } });
  const zeroCtv = zeroMix.data.arms?.find((a) => a.arm === 'ctv');
  ok('零比例的臂不进入预览配额',
    zeroMix.code === 200 && zeroMix.data.arms.find((a) => a.arm === 'vta')?.planned === 40 && !(zeroCtv && zeroCtv.planned > 0),
    JSON.stringify(zeroMix.data).slice(0, 260));
  const partialMix = await api(base, '/api/app-templates/e2e-app/mix', 'POST', { count: 40, promotionMix: { zshi_11: 30, zshi_13: 30 } });
  ok('只提交两项剧集比例时按占比归一到 100%',
    partialMix.code === 200 && partialMix.data.promotions.every((p) => p.planned === 20),
    JSON.stringify(partialMix.data).slice(0, 260));
  // draft preview: unsaved editor content is rendered without persisting it
  const draftPrev = await api(base, '/api/app-templates/e2e-app/app-preview', 'POST', {
    app: { ...testApp, arms: { ...testApp.arms, ctv: { ...testApp.arms.ctv, url: `http://127.0.0.1:${fxPort}/draft-ctv` } } },
  });
  const storedPrev = await api(base, '/api/app-templates/e2e-app/app-preview', 'POST', {});
  ok('草稿预览渲染未保存的臂且不落盘',
    draftPrev.code === 200 && draftPrev.data.arms?.some((a) => String(a.url || '').includes('/draft-ctv'))
    && storedPrev.data.arms.every((a) => !String(a.url || '').includes('/draft-ctv')),
    JSON.stringify({ draft: draftPrev.data.arms?.map((a) => a.url || a.error), stored: storedPrev.data.arms?.map((a) => a.url) }).slice(0, 300));
  const badPid = await api(base, '/api/app-templates/e2e-app/mix', 'POST', { count: 10, pidMix: { nope: 100 } });
  ok('未知 PID 被点名拒绝', badPid.code === 400 && /PID/.test(badPid.data.error), JSON.stringify(badPid.data));
  // a non-numeric percentage is an error now that the panel promises a number
  const nanMix = await api(base, '/api/app-templates/e2e-app/mix', 'POST', { count: 10, armWeights: { ctv: 'abc' } });
  ok('非数字比例被拒绝', nanMix.code === 400 && /信号比例/.test(nanMix.data.error), JSON.stringify(nanMix.data));
  // an arm that binds `{{promo_c}}` cannot run on an empty pool: the task must
  // be refused, not created with `c=` on every row
  const emptyApp = await api(base, '/api/app-templates', 'POST', {
    id: 'e2e-empty', name: 'e2e 空池', arms: { ctv: fxArm('ctv') }, promotions: [],
  });
  const emptyRun = await api(base, '/api/runs', 'POST', {
    appTemplateId: 'e2e-empty', geoList: ['US'], geoWeights: [1], count: 2, days: 0,
  });
  ok('空剧集池拒绝建任务并点名臂', emptyApp.code === 200 && emptyRun.code === 400 && /剧集池为空/.test(emptyRun.data.error) && /CTV/.test(emptyRun.data.error), JSON.stringify(emptyRun.data));
  const emptyMix = await api(base, '/api/app-templates/e2e-empty/mix', 'POST', { count: 40, armWeights: { ctv: 1 } });
  ok('空剧集池的配额预览仍可用', emptyMix.code === 200 && emptyMix.data.promotions.length === 0 && emptyMix.data.arms[0].planned === 40, JSON.stringify(emptyMix.data).slice(0, 200));
  const emptyProbe = await api(base, '/api/app-templates/e2e-empty/probe', 'POST', { arm: 'ctv' });
  ok('空剧集池拒绝试发（不发空 c）', emptyProbe.code === 400 && /剧集池为空/.test(emptyProbe.data.error), JSON.stringify(emptyProbe.data));
  const ghostRun = await api(base, '/api/runs', 'POST', { appTemplateId: 'nope-app', geoList: ['US'], geoWeights: [1], count: 2, days: 0 });
  ok('未知应用被拒 404', ghostRun.code === 404, JSON.stringify(ghostRun.data));
  await api(base, '/api/app-templates/e2e-empty', 'DELETE');

  const appRun = await api(base, '/api/runs', 'POST', {
    name: '应用混合任务', appTemplateId: 'e2e-app', geoList: ['US'], geoWeights: [1], count: 40, concurrency: 10, days: 0,
    armWeights: { ctv: 75, vta: 25 }, promotionMix: { zshi_11: 75, zshi_13: 25 }, pidMix: { fb: 75, tk: 25 },
  });
  ok('应用任务可创建', appRun.code === 200 && appRun.data.run?.stats.total === 40, JSON.stringify(appRun.data).slice(0, 240));
  const appRunId = appRun.data.run?.id;
  ok('任务冻结信号/剧集/PID 三种比例',
    JSON.stringify(appRun.data.run?.def?.armWeights) === '{"ctv":75,"vta":25}'
    && appRun.data.run?.def?.promotionMix?.length === 2
    && appRun.data.run?.def?.pidMix?.length === 2
    && appRun.data.run?.def?.appSnapshot?.pids?.length === 2,
    JSON.stringify({ armWeights: appRun.data.run?.def?.armWeights, promotionMix: appRun.data.run?.def?.promotionMix, pidMix: appRun.data.run?.def?.pidMix }).slice(0, 300));
  const appFinal = await waitState(appRunId, ['finished', 'stopped'], 120);
  ok('应用任务跑完', appFinal && appFinal.state === 'finished' && appFinal.stats.done === 40, JSON.stringify(appFinal?.stats));
  ok('应用任务按比例分臂', appFinal && appFinal.arms.find((a) => a.arm === 'ctv')?.sent === 30 && appFinal.arms.find((a) => a.arm === 'vta')?.sent === 10, JSON.stringify(appFinal?.arms));
  ok('应用任务按比例分剧', appFinal && appFinal.promotions.find((p) => p.id === 'zshi_11')?.actual === 30, JSON.stringify(appFinal?.promotions));
  ok('应用任务按比例分 PID', appFinal && appFinal.pids?.find((p) => p.id === 'fb')?.actual === 30 && appFinal.pids.find((p) => p.id === 'tk')?.actual === 10, JSON.stringify(appFinal?.pids));
  const appDetail = await api(base, `/api/runs/${appRunId}`);
  const ctvRows = appDetail.data.ledger.rows.filter((r) => r.arm === 'ctv');
  const vtaRows = appDetail.data.ledger.rows.filter((r) => r.arm === 'vta');
  ok('明细逐行带臂与剧集', appDetail.data.ledger.total === 40 && ctvRows.length === 30 && vtaRows.length === 10, JSON.stringify({ total: appDetail.data.ledger.total, ctv: ctvRows.length, vta: vtaRows.length }));
  // a slot's pid, drama and campaign code agree: the TikTok channel never
  // announces the Facebook campaign code
  ok('明细每行的 pid / c 与渠道一致', appDetail.data.ledger.rows.every((r) => {
    const q = new URL(r.request.url).searchParams;
    if (r.pid === 'e2e-facebook') return q.get('c') === `linkpro-fb{${r.promotion}}`;
    if (r.pid === 'e2e-tiktok') return q.get('c') === `linkpro-tk{${r.promotion}}`;
    return false;
  }), JSON.stringify(appDetail.data.ledger.rows.slice(0, 3).map((r) => [r.pid, new URL(r.request.url).searchParams.get('c')])).slice(0, 240));
  ok('明细每行带 pid', appDetail.data.ledger.rows.every((r) => r.pid === 'e2e-facebook' || r.pid === 'e2e-tiktok'), JSON.stringify(appDetail.data.ledger.rows.slice(0, 3).map((r) => r.pid)));
  ok('明细汇总额外给出按臂、按剧集与按 PID',
    appDetail.data.summary.byArm?.ctv?.total === 30
    && appDetail.data.summary.byPromotion?.zshi_11?.total === 30
    && appDetail.data.summary.byPid?.['e2e-facebook']?.total === 30
    && appDetail.data.summary.byPid?.['e2e-tiktok']?.total === 10,
    JSON.stringify({ byArm: appDetail.data.summary.byArm, byPromo: appDetail.data.summary.byPromotion, byPid: appDetail.data.summary.byPid }).slice(0, 300));
  // a TV arm pinned to Tizen must never emit another platform context: the
  // measured recipe is `af_source_platform=tizen` + `category=tv`, and that is
  // the whole reason the shell list is locked
  ok('CTV 槽位只发 Tizen/tv 上下文',
    ctvRows.length === 30 && ctvRows.every((r) => {
      const q = new URL(r.request.url).searchParams;
      return q.get('plat') === 'tizen' && q.get('cat') === 'tv';
    }) && vtaRows.every((r) => new URL(r.request.url).searchParams.get('cat') === 'mobile_phone'),
    JSON.stringify(ctvRows.slice(0, 2).map((r) => new URL(r.request.url).searchParams.toString())).slice(0, 240));

  // the app can be deleted; its task must still be rerunnable from the frozen
  // arm templates + drama mix + pid pool (no library lookup)
  await api(base, '/api/app-templates/e2e-app', 'DELETE');
  const rerunApp = await api(base, `/api/runs/${appRunId}/rerun`, 'POST', {});
  ok('应用任务可重来（应用已删除也不受影响）', rerunApp.code === 200 && rerunApp.data.run?.stats.total === 40, JSON.stringify(rerunApp.data).slice(0, 240));
  ok('重来保持原臂、剧集与 PID', rerunApp.data.run?.arms?.find((a) => a.arm === 'ctv')?.planned === 30 && rerunApp.data.run?.promotions?.find((p) => p.id === 'zshi_11')?.planned === 30 && rerunApp.data.run?.pids?.find((p) => p.id === 'tk')?.planned === 10, JSON.stringify({ arms: rerunApp.data.run?.arms, pids: rerunApp.data.run?.pids }));
  await waitState(rerunApp.data.run?.id, ['finished', 'stopped'], 120);

  // a task without an app is refused: the single-arm library no longer exists
  const legacyTplRun = await api(base, '/api/runs', 'POST', { templateId: 'whatever', geoList: ['US'], count: 2 });
  ok('单臂 templateId 任务被拒绝并说明原因', legacyTplRun.code === 400 && /应用模板/.test(legacyTplRun.data.error), JSON.stringify(legacyTplRun.data));
  const legacyApi = await api(base, '/api/templates');
  ok('旧单臂模板接口已移除', legacyApi.code === 404, String(legacyApi.code));

  // app probe: the arm must be named; an unknown arm is refused before sending
  const pNoArm = await api(base, '/api/app-templates/flickreels/probe', 'POST', {});
  ok('应用试发必须点名臂', pNoArm.code === 400 && /ctv/.test(pNoArm.data.error), JSON.stringify(pNoArm.data));
  const pBadArm = await api(base, '/api/app-templates/flickreels/probe', 'POST', { arm: 'banner' });
  ok('未知臂被拒', pBadArm.code === 400, JSON.stringify(pBadArm.data));
  const pBadPid = await api(base, '/api/app-templates/flickreels/probe', 'POST', { arm: 'ctv', pid: 'nope' });
  ok('未知 PID 试发被拒', pBadPid.code === 400 && /PID/.test(pBadPid.data.error), JSON.stringify(pBadPid.data));

  // 11d. dynamic global RPS adjustment API + settings persistence + breaker recovery
  const rpsBad = await api(base, '/api/system/rps', 'POST', { maxGlobalRps: -5 });
  ok('非法全局 RPS 被拒绝', rpsBad.code === 400, JSON.stringify(rpsBad.data));
  const rpsSet = await api(base, '/api/system/rps', 'POST', { maxGlobalRps: 95 });
  const sysAfterRps = await api(base, '/api/system');
  const metaAfterRps = await api(base, '/api/meta');
  const savedSettings = JSON.parse(fs.readFileSync(cfg.CONFIG.settingsFile, 'utf8'));
  ok('动态调整全局 RPS 实时生效并落盘',
    rpsSet.code === 200 && rpsSet.data.maxGlobalRps === 95
    && sysAfterRps.data.concurrency?.rpsTarget === 95
    && metaAfterRps.data.limits?.maxGlobalRps === 95
    && savedSettings.maxGlobalRps === 95,
    JSON.stringify({ set: rpsSet.data, sys: sysAfterRps.data.concurrency?.rpsTarget, file: savedSettings }));
  await api(base, '/api/system/rps', 'POST', { maxGlobalRps: 120 });

  // 12. restart persistence: task records survive, live tasks come back as
  // interrupted, ledger rows of finished tasks remain readable
  app.server.close();
  const app2 = require('../server');
  // fresh module state is not feasible without a new process; instead check
  // the runs file holds both task records
  const runsFile = JSON.parse(fs.readFileSync(cfg.CONFIG.runsFile, 'utf8'));
  ok('任务记录落盘', Array.isArray(runsFile) && runsFile.some((r) => r.id === slowId), JSON.stringify(runsFile).slice(0, 160));
  void app2;
  void assert;

  const fails = step.filter((s) => s[0] === 'FAIL');
  for (const [st, name, detail] of step) console.log(`${st}  ${name}${detail ? `  — ${detail}` : ''}`);
  console.log(`\n${step.length - fails.length}/${step.length} passed`);
  fixture.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(fails.length ? 1 : 0);
})().catch((err) => {
  console.error('e2e crashed:', err.message);
  process.exit(1);
});
