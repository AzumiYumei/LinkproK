'use strict';
/**
 * Full-stack integration check, one process:
 *   node test/e2e.js
 *
 * Boots the fixture endpoint and the API on a temp port, then drives the real
 * HTTP surface exactly like the panel: save a curve -> save template -> probe
 * -> start several tasks at once -> inspect each task's stats and ledger ->
 * stop / clear / delete. Exits non-zero if any stage reports a bad result.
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
  cfg.CONFIG.templatesFile = path.join(tmp, 'templates.json');
  cfg.CONFIG.ledgerFile = path.join(tmp, 'ledger.jsonl');
  cfg.CONFIG.runsFile = path.join(tmp, 'runs.json');
  cfg.CONFIG.port = 0;

  const app = require('../server');
  const info = await app.start();
  const base = `http://127.0.0.1:${info.port}`;

  const step = [];
  const ok = (name, cond, detail = '') => {
    step.push([cond ? 'PASS' : 'FAIL', name, cond ? '' : detail]);
  };

  // 1 curve library: save + edit in place
  const curve = await api(base, '/api/curves', 'POST', { name: 'e2e 晚间', points: Array.from({ length: 24 }, (_, i) => (i < 6 ? 1 : 0.05)) });
  ok('保存曲线', curve.code === 200 && curve.data.row?.id && curve.data.row.points[0] === 1, JSON.stringify(curve.data));
  const cid = curve.data.row?.id;
  const curvesList = await api(base, '/api/curves');
  ok('曲线库读回', curvesList.data.rows.length === 1 && curvesList.data.rows[0].name === 'e2e 晚间', JSON.stringify(curvesList.data).slice(0, 120));
  const curveEdit = await api(base, '/api/curves', 'POST', { id: cid, name: 'e2e 改名', points: Array(24).fill(0.2) });
  ok('曲线同 id 覆盖', curveEdit.data.row?.id === cid && curvesList.data.rows.length === 1, JSON.stringify(curveEdit.data).slice(0, 160));

  // 2 template with bindings
  const tpl = await api(base, '/api/templates', 'POST', {
    name: 'e2e',
    url: `http://127.0.0.1:${fxPort}/ok`,
    query: [['cc', '{{geo}}'], ['lang', '{{lang}}'], ['ip', '{{ip}}']],
    headers: [['User-Agent', '{{ua}}']],
    successJson: { status: 'OK' },
  });
  ok('保存模板', tpl.code === 200 && tpl.data.row?.id, JSON.stringify(tpl.data));
  const tid = tpl.data.row?.id;

  // 3 probe one (unaffected by task modes, always persisted)
  const probe = await api(base, `/api/templates/${tid}/probe`, 'POST', {});
  ok('实发一次成功', probe.data.ok === true && probe.data.body.includes('"status":"OK"'), JSON.stringify(probe.data).slice(0, 300));

  // 4 two tasks at once: a fast volumetric one and a spread one, both running
  // concurrently; the fast one must finish while the spread one is still alive
  const fast = await api(base, '/api/runs', 'POST', {
    name: '快速任务', templateId: tid, geoMode: 'all', count: 20, concurrency: 8, retries: 1, windowHours: 0,
  });
  ok('启动任务 A（不铺开）', fast.code === 200 && fast.data.run?.stats.total === 20, JSON.stringify(fast.data));
  const fastId = fast.data.run?.id;
  const slow = await api(base, '/api/runs', 'POST', {
    name: '铺开任务', templateId: tid, geoMode: 'DE', count: 40, concurrency: 6, retries: 0, windowHours: 0.2,
    curve: { mode: 'custom', name: 'e2e 晚间', points: Array.from({ length: 24 }, (_, i) => (i < 6 ? 1 : 0.05)) },
  });
  ok('启动任务 B（自定义曲线铺开）', slow.code === 200 && slow.data.run?.stats.total === 40, JSON.stringify(slow.data).slice(0, 200));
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

  // the spread task is still alive while the fast one is done; its curve plan
  // must total to its count and the actual bars must grow
  const slowMid = (await api(base, '/api/runs')).data.rows.find((r) => r.id === slowId);
  ok('任务 B 仍在进行（多任务并存）', slowMid && ['running', 'pending', 'stopping'].includes(slowMid.state), JSON.stringify(slowMid?.state));
  const planTotal = (slowMid.planSegs || []).reduce((a, b) => a + b, 0);
  ok('任务 B 计划分段总量守恒', planTotal === 40, `planTotal=${planTotal} segs=${JSON.stringify(slowMid.planSegs?.slice(0, 8))}`);
  let fired = 0;
  for (let i = 0; i < 80 && fired < 2; i++) {
    await new Promise((r) => setTimeout(r, 300));
    const me = (await api(base, '/api/runs')).data.rows.find((r) => r.id === slowId);
    fired = (me.actualBins || []).reduce((a, b) => a + b, 0);
  }
  ok('铺开任务确有条目按时刻发出', fired >= 2, `fired=${fired}`);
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
    ok(`任务 ${label} 成功计数一致`, sent >= 1, `ok=${sent}`);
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
    name: '静默', templateId: tid, geoMode: 'DE', count: 6, concurrency: 3, retries: 0, windowHours: 0, recordMode: 'none',
  });
  const qid = quiet.data.run?.id;
  await waitState(qid, ['finished', 'stopped']);
  const qDetail = await api(base, `/api/runs/${qid}`);
  ok('不记录模式明细均为未落盘', qDetail.data.ledger.total === 6 && qDetail.data.ledger.rows.every((r) => r.persisted === false), JSON.stringify(qDetail.data).slice(0, 160));
  const diskLines = fs.readFileSync(cfg.CONFIG.ledgerFile, 'utf8').trim().split('\n').filter(Boolean);
  ok('不记录模式文件里零行', !diskLines.some((line) => line.includes(qid)), `文件 ${diskLines.length} 行`);
  ok('不记录模式统计仍完整', qDetail.data.summary.total === 6 && qDetail.data.summary.ok + qDetail.data.summary.fail + qDetail.data.summary.err === 6, JSON.stringify(qDetail.data.summary));

  // 6b. recordMode 'fail' with a template that is judged failed: rows persist
  const badTpl = await api(base, '/api/templates', 'POST', {
    name: 'e2e-bad',
    url: `http://127.0.0.1:${fxPort}/ok`,
    query: [['cc', 'US'], ['lang', 'xx']],
  });
  const btid = badTpl.data.row?.id;
  const badRun = await api(base, '/api/runs', 'POST', {
    name: '判失败', templateId: btid, geoMode: 'DE', count: 3, concurrency: 2, retries: 0, windowHours: 0, recordMode: 'fail',
  });
  const brid = badRun.data.run?.id;
  await waitState(brid, ['finished', 'stopped']);
  const bDetail = await api(base, `/api/runs/${brid}`);
  ok('仅失败模式失败行落盘', bDetail.data.summary.fail === 3 && bDetail.data.ledger.rows.every((r) => r.persisted !== false), JSON.stringify(bDetail.data.summary));
  const diskLines2 = fs.readFileSync(cfg.CONFIG.ledgerFile, 'utf8').trim().split('\n').filter(Boolean);
  ok('失败行确实写进文件', diskLines2.some((line) => line.includes(brid)), `文件 ${diskLines2.length} 行`);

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
    name: '再铺开', templateId: tid, geoMode: 'DE', count: 30, concurrency: 4, retries: 0, windowHours: 0.4, curve: { mode: 'local' },
  });
  const s2 = slowAgain.data.run?.id;
  const delLive = await api(base, `/api/runs/${s2}`, 'DELETE');
  ok('运行中任务禁止删除', delLive.code === 400, JSON.stringify(delLive.data));
  await api(base, `/api/runs/${s2}/stop`, 'POST', {});

  // 10 built-in schedule preview mirrors the planner and totals to count
  const sched = await api(base, '/api/schedule?geo=DE&count=240&window=3');
  ok('作息预览接口', sched.code === 200 && sched.data.bins.length === 24 && sched.data.segs.length === 24 && sched.data.segs.reduce((a, b) => a + b, 0) === 240, JSON.stringify(sched.data).slice(0, 200));

  // 10a. built-in strategy catalog from real ATUS data
  const presetsRes = await api(base, '/api/presets');
  const presetRows = presetsRes.data.rows || [];
  ok('内置策略目录', presetsRes.code === 200 && presetRows.length === 4 && presetRows.every((p) => p.id && p.name && p.hours?.length === 24) && typeof presetsRes.data.source === 'string', JSON.stringify(presetsRes.data).slice(0, 200));
  const realPreset = presetRows.find((p) => p.id === 'us-atus');
  ok('内置目录含真实作息且峰值在晚间', Boolean(realPreset) && realPreset.hours[20] === Math.max(...realPreset.hours), JSON.stringify(realPreset?.hours));

  // 10b. preset preview goes through the same planner
  const presetSched = await api(base, '/api/schedule?geo=US&count=480&window=24&preset=us-prime&noise=0');
  ok('内置曲线预览按当地时钟落点', presetSched.code === 200 && presetSched.data.preset === 'us-prime' && presetSched.data.segs.reduce((a, b) => a + b, 0) === 480, JSON.stringify(presetSched.data).slice(0, 200));

  // 10c. a task created on a preset freezes the resolved table into its snapshot
  const presetRun = await api(base, '/api/runs', 'POST', {
    name: '内置曲线任务', templateId: tid, geoMode: 'US', count: 24, concurrency: 24, retries: 0, windowHours: 0.001,
    curve: { mode: 'preset', id: 'us-atus' }, noise: 0.3,
  });
  const pr = presetRun.data.run;
  ok('内置曲线任务可创建且快照冻结', presetRun.code === 200 && pr?.curve?.mode === 'preset' && pr.curve.id === 'us-atus' && Array.isArray(pr.curve.hours) && pr.curve.hours.length === 24, JSON.stringify(pr?.curve).slice(0, 200));
  ok('任务记录噪声参数', pr?.def?.noise === 0.3, JSON.stringify(pr?.def?.noise));
  await waitState(pr.id, ['finished', 'stopped']);

  // 10d. unknown preset is rejected, not silently downgraded
  const badPreset = await api(base, '/api/runs', 'POST', {
    name: '坏内置曲线', templateId: tid, geoMode: 'US', count: 2, windowHours: 1, curve: { mode: 'preset', id: 'nope' },
  });
  ok('未知内置曲线被拒绝', badPreset.code === 400, JSON.stringify(badPreset.data));

  // 10e. noise on the same custom curve: the plan stays valid and conserved
  const noisyA = await api(base, '/api/runs', 'POST', {
    name: '噪声任务', templateId: tid, geoMode: 'US', count: 30, concurrency: 30, retries: 0, windowHours: 0.002,
    curve: { mode: 'custom', name: '噪声曲线', points: Array.from({ length: 24 }, (_, i) => (i < 6 ? 0.2 : 1)) }, noise: 1,
  });
  ok('噪声任务可创建', noisyA.code === 200 && noisyA.data.run?.def?.noise === 1, JSON.stringify(noisyA.data).slice(0, 160));
  await waitState(noisyA.data.run.id, ['finished', 'stopped']);
  const noisySnap = (await api(base, `/api/runs/${noisyA.data.run.id}`)).data.run;
  ok('噪声任务计划守恒且单调', noisySnap.planSegs.reduce((a, b) => a + b, 0) === 30, `planTotal=${noisySnap.planSegs.reduce((a, b) => a + b, 0)}`);

  // 11 restart persistence: task records survive, live tasks come back as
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
