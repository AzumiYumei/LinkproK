'use strict';
/**
 * Full-stack integration check, one process:
 *   node test/e2e.js
 *
 * Boots the fixture endpoint, a fake CONNECT proxy with a DE exit, and the API
 * on a temp port, then drives the real HTTP surface exactly like the panel:
 * import proxy -> verify -> generate identities -> save template -> probe ->
 * run 20 -> read stats. Exits non-zero if any stage reports a bad result.
 */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctvsig-e2e-'));
process.env.CTVSIG_IP_ECHO = 'http://127.0.0.1:9/ip'; // overridden below
process.env.CTVSIG_GEO_ECHO = 'http://127.0.0.1:9/geo';

const { server: fixture } = require('./fixture');
const exit = require('http').createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ip: '88.77.66.55', country: 'DE', org: 'Vodafone GmbH' }));
});
exit.on('connect', (req, socket) => {
  const [host, port] = req.url.split(':');
  const up = require('net').connect(Number(port), host, () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
});

const boot = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', r));
const api = (base, p, method = 'GET', body) =>
  fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (res) => ({ code: res.status, data: await res.json().catch(() => ({})) }));

(async () => {
  await boot(fixture);
  await boot(exit);
  const fxPort = fixture.address().port;
  const exitPort = exit.address().port;

  // point config at the local fixture before requiring the server
  process.env.CTVSIG_IP_ECHO = `http://127.0.0.1:${exitPort}/ip`;
  process.env.CTVSIG_DATA = tmp;
  const cfg = require('../lib/config');
  cfg.CONFIG.proxiesFile = path.join(tmp, 'proxies.json');
  cfg.CONFIG.identitiesFile = path.join(tmp, 'identities.json');
  cfg.CONFIG.templatesFile = path.join(tmp, 'templates.json');
  cfg.CONFIG.ledgerFile = path.join(tmp, 'ledger.jsonl');
  cfg.CONFIG.runsFile = path.join(tmp, 'runs.json');
  cfg.CONFIG.port = 0;
  cfg.CONFIG.geoEcho = `http://127.0.0.1:${exitPort}/geo/{ip}`;

  const app = require('../server');
  const info = await app.start();
  const base = `http://127.0.0.1:${info.port}`;

  const step = [];
  const ok = (name, cond, detail = '') => {
    step.push([cond ? 'PASS' : 'FAIL', name, cond ? '' : detail]);
  };

  // 1 proxy import + verify
  const add = await api(base, '/api/proxies', 'POST', { text: `127.0.0.1:${exitPort}` });
  ok('导入代理', add.data.added === 1, JSON.stringify(add.data));
  const chk = await api(base, '/api/proxies/check', 'POST', {});
  const row = (await api(base, '/api/proxies')).data.rows[0];
  ok('体检出口并归类', row.state === 'ok' && row.geo === 'DE' && row.residential === true, JSON.stringify(row));

  // 2 identity generation behind the exit
  const gen = await api(base, '/api/identities/generate', 'POST', { count: 4, useProxies: true });
  ok('按出口生成身份', gen.data.rows?.length === 4 && gen.data.rows.every((r) => r.geo === 'DE' && r.ip === '88.77.66.55'), JSON.stringify(gen.data).slice(0, 200));
  ok('身份语言与地区一致', gen.data.rows.every((r) => r.lang.startsWith('de')), '');

  // 3 template with bindings
  const tpl = await api(base, '/api/templates', 'POST', {
    name: 'e2e',
    url: `http://127.0.0.1:${fxPort}/ok`,
    query: [['cc', '{{geo}}'], ['lang', '{{lang}}'], ['ip', '{{ip}}']],
    headers: [['User-Agent', '{{ua}}']],
    successJson: { status: 'OK' },
  });
  ok('保存模板', tpl.code === 200 && tpl.data.row?.id, JSON.stringify(tpl.data));
  const tid = tpl.data.row?.id;

  // 4 probe one
  const probe = await api(base, `/api/templates/${tid}/probe`, 'POST', {});
  ok('实发一次成功', probe.data.ok === true && probe.data.body.includes('"status":"OK"'), JSON.stringify(probe.data).slice(0, 300));

  // 5 run a batch and wait for the end
  const run = await api(base, '/api/runs', 'POST', {
    templateId: tid, geoMode: 'all', count: 20, concurrency: 8, retries: 1, spread: false, delayMs: 0,
  });
  ok('启动批量', run.code === 200 && run.data.run?.stats.total === 20, JSON.stringify(run.data));
  const rid = run.data.run?.id;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const list = await api(base, '/api/runs');
    const me = list.data.rows.find((r) => r.id === rid);
    if (me && me.state !== 'running' && me.state !== 'pending') break;
  }
  const final = (await api(base, '/api/runs')).data.rows.find((r) => r.id === rid);
  ok('批量跑完且全部成功', final && final.state === 'finished' && final.stats.sent === 20 && final.stats.done === 20, JSON.stringify(final?.stats));

  // 5b. spread run carries the weighted plan; slots actually fire at their
  // planned times (verify a couple of sends land, then stop the long window)
  const spreadRun = await api(base, '/api/runs', 'POST', {
    templateId: tid, geoMode: 'DE', count: 60, concurrency: 8, retries: 0, spread: true, spreadHours: 0.05,
  });
  const srid = spreadRun.data.run?.id;
  const sr = spreadRun.data.run;
  const planTotal = (sr.planBins || []).reduce((a, b) => a + b, 0);
  ok('铺开发射带计划分布且总量守恒', Math.abs(planTotal - 60) <= 4 && sr.planBins.length === 24, `planTotal=${planTotal}`);
  let fired = 0;
  for (let i = 0; i < 80 && fired < 2; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const me = (await api(base, '/api/runs')).data.rows.find((r) => r.id === srid);
    fired = (me.actualBins || []).reduce((a, b) => a + b, 0);
  }
  ok('铺开运行确有条目按时刻发出', fired >= 2, `fired=${fired}`);
  await api(base, `/api/runs/${srid}/stop`, 'POST', {});
  let sFinal;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    sFinal = (await api(base, '/api/runs')).data.rows.find((r) => r.id === srid);
    const actualTotal = (sFinal.actualBins || []).reduce((a, b) => a + b, 0);
    const attempted = sFinal.stats.sent + sFinal.stats.failed + sFinal.stats.error;
    if (sFinal.state === 'stopped' && actualTotal === attempted && attempted >= fired) break;
  }
  {
    const actualTotal = (sFinal.actualBins || []).reduce((a, b) => a + b, 0);
    const attempted = sFinal.stats.sent + sFinal.stats.failed + sFinal.stats.error;
    ok('实际当地小时桶与发出次数吻合', actualTotal === attempted && attempted >= fired, `actual=${actualTotal} attempted=${attempted}`);
  }

  // 5c. schedule preview endpoint mirrors the planner
  const sched = await api(base, '/api/schedule?geo=DE&count=240');
  ok('作息预览接口', sched.code === 200 && sched.data.bins.length === 24 && sched.data.bins.reduce((a, b) => a + b, 0) > 0, JSON.stringify(sched.data).slice(0, 200));

  // 5d. recordMode 'none' must not grow the ledger file by this run's rows
  const quiet = await api(base, '/api/runs', 'POST', {
    templateId: tid, geoMode: 'DE', count: 6, concurrency: 3, retries: 0, spread: false, delayMs: 0, recordMode: 'none',
  });
  const qid = quiet.data.run?.id;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const list = await api(base, '/api/runs');
    const me = list.data.rows.find((r) => r.id === qid);
    if (me && me.state !== 'running' && me.state !== 'pending') break;
  }
  const qFinal = (await api(base, '/api/runs')).data.rows.find((r) => r.id === qid);
  ok('不记录模式跑完且落盘数为零', qFinal.state === 'finished' && qFinal.stats.recorded === 0, JSON.stringify(qFinal?.stats));
  const noneLogs = await api(base, `/api/ledger?run=${qid}&limit=10`);
  ok('不记录模式明细行均为未落盘', noneLogs.data.total === 6 && noneLogs.data.rows.every((r) => r.persisted === false), JSON.stringify(noneLogs.data).slice(0, 160));
  const diskBefore = fs.readFileSync(cfg.CONFIG.ledgerFile, 'utf8').trim().split('\n').filter(Boolean);
  ok('不记录模式文件里零行', !diskBefore.some((line) => line.includes(qid)), `文件 ${diskBefore.length} 行`);

  // 5e. recordMode 'fail' persists only non-successes
  const failRun = await api(base, '/api/runs', 'POST', {
    templateId: tid, geoMode: 'DE', count: 4, concurrency: 2, retries: 0, spread: false, delayMs: 0, recordMode: 'fail',
  });
  const frid = failRun.data.run?.id;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const list = await api(base, '/api/runs');
    const me = list.data.rows.find((r) => r.id === frid);
    if (me && me.state !== 'running' && me.state !== 'pending') break;
  }
  const fFinal = (await api(base, '/api/runs')).data.rows.find((r) => r.id === frid);
  ok('仅失败模式同样跑完', fFinal.state === 'finished' && fFinal.stats.done === 4, JSON.stringify(fFinal?.stats));
  // all four succeeded against the fixture, so 'fail' kept zero rows on disk
  const failLogs = await api(base, `/api/ledger?run=${frid}&limit=10`);
  ok('仅失败模式全成功时内存可见且未落盘', failLogs.data.total === 4 && failLogs.data.rows.every((r) => r.persisted === false), JSON.stringify(failLogs.data).slice(0, 160));
  const diskAfterOk = fs.readFileSync(cfg.CONFIG.ledgerFile, 'utf8');
  ok('仅失败模式成功后盘上无该运行', !diskAfterOk.includes(frid), '');

  // 5f. a genuinely failing run must still get persisted under 'fail'
  const badTpl = await api(base, '/api/templates', 'POST', {
    name: 'e2e-bad',
    url: `http://127.0.0.1:${fxPort}/ok`,
    query: [['cc', 'US'], ['lang', 'xx']],
  });
  const btid = badTpl.data.row?.id;
  const badRun = await api(base, '/api/runs', 'POST', {
    templateId: btid, geoMode: 'DE', count: 3, concurrency: 2, retries: 0, spread: false, delayMs: 0, recordMode: 'fail',
  });
  const brid = badRun.data.run?.id;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const list = await api(base, '/api/runs');
    const me = list.data.rows.find((r) => r.id === brid);
    if (me && me.state !== 'running' && me.state !== 'pending') break;
  }
  const bFinal = (await api(base, '/api/runs')).data.rows.find((r) => r.id === brid);
  ok('判失败跑完', bFinal.state === 'finished' && bFinal.stats.failed === 3, JSON.stringify(bFinal?.stats));
  const bLogs = await api(base, `/api/ledger?run=${brid}&limit=10`);
  ok('仅失败模式失败行落盘', bLogs.data.total === 3 && bLogs.data.rows.every((r) => r.persisted !== false && r.status === 'failed'), JSON.stringify(bLogs.data).slice(0, 200));
  const diskLines2 = fs.readFileSync(cfg.CONFIG.ledgerFile, 'utf8').trim().split('\n').filter(Boolean);
  ok('失败行确实写进文件', diskLines2.some((line) => line.includes(brid)), `文件 ${diskLines2.length} 行`);

  // 6 stats + ledger reflect it
  const stats = await api(base, '/api/stats');
  ok('统计汇总到位', stats.data.ledger.ok >= 20 && stats.data.ledger.rate > 90, JSON.stringify(stats.data.ledger).slice(0, 200));
  const logs = await api(base, '/api/ledger?status=sent&limit=5');
  ok('明细含请求全文', logs.data.rows[0]?.request?.url.includes('/ok'), '');

  // 7 panel assets
  const html = await fetch(`${base}/`).then((r) => r.text());
  ok('面板可加载', html.includes('ctvsig') && html.includes('/app.js'), '');
  const css = await fetch(`${base}/style.css`);
  ok('样式可加载', css.status === 200, String(css.status));

  const fails = step.filter((s) => s[0] === 'FAIL');
  for (const [st, name, detail] of step) console.log(`${st}  ${name}${detail ? `  — ${detail}` : ''}`);
  console.log(`\n${step.length - fails.length}/${step.length} passed`);
  void assert;
  app.server.close();
  fixture.close();
  exit.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(fails.length ? 1 : 0);
})().catch((err) => {
  console.error('e2e crashed:', err.message);
  process.exit(1);
});
