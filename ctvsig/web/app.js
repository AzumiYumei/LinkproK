'use strict';
/* Panel logic. Plain DOM, one SSE feed, no framework. */

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let meta = { fields: [], platforms: [], geos: [], limits: {} };
let appTemplates = [];
let currentApp = null;
let curves = [];
let presets = [];
let fillSeq = 0;
let fillOpen = false;
let fillCache = new Map();
let lastFocus = null;
let detailId = null;
let detailRun = null;
let detailOffset = 0;
let detailSeq = 0;
let sseConnected = false;
let runsLimitShown = 25;

const STATUS_TEXT = { sent: '成功', failed: '判失败', error: '异常' };
const STATE_TEXT = { running: '进行中', stopping: '停止中', stopped: '已停', finished: '完成', pending: '待开始', interrupted: '已中断' };
const isLive = (s) => s === 'pending' || s === 'running' || s === 'stopping';

const withBusy = async (btn, fn) => {
  if (!btn) return fn();
  btn.classList.add('is-busy');
  btn.disabled = true;
  try {
    return await fn();
  } finally {
    btn.classList.remove('is-busy');
    btn.disabled = false;
  }
};

function switchTab(name) {
  $$('#tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === name));
  $$('.tab').forEach((t) => t.classList.toggle('on', t.id === `tab-${name}`));
  if (name === 'curve') {
    if (!curveNodes.length) newCurve();
    if (!curves.length) loadCurves({ skipRefresh: true });
    drawEditor();
  }
  if (name === 'stats') {
    if (lastRuns.length) renderStatsTable(lastRuns);
    loadStatsTable();
  }
}

function updateLiveBadge(count) {
  const b = $('#nav-live-badge');
  if (!b) return;
  b.textContent = String(count);
  b.classList.toggle('hidden', count <= 0);
}

const toast = (msg, bad) => {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `on${bad ? ' bad' : ''}`;
  clearTimeout(t._x);
  t._x = setTimeout(() => (t.className = ''), 2600);
};

const appUrl = (path) => new URL(path.replace(/^\//, ''), document.baseURI).href;

async function api(path, opts = {}) {
  const res = await fetch(appUrl(path), {
    headers: { 'content-type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const fmtTime = (iso) => (iso ? new Date(iso).toLocaleTimeString('zh-CN', { hour12: false }) : '');
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '');
const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '—');
const hhmm = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/* ---------------- system monitor: concurrency / load / CPU / memory / disk ---------------- */

let sysLast = null;
let sysBusy = false;
const SYS_SEV_TEXT = { ok: '正常', warn: '注意', crit: '告警' };

const fmtBytes = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let x = v;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024;
    i++;
  }
  return `${i === 0 || x >= 100 ? Math.round(x) : x.toFixed(1)}${units[i]}`;
};
const fmtDur = (sec) => {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}天 ${h}小时` : h > 0 ? `${h}小时 ${m}分` : `${m}分 ${s % 60}秒`;
};

function sysSetText(sel, text) {
  const n = $(sel);
  if (n && n.textContent !== text) n.textContent = text;
}
function sysSetTone(sel, sev) {
  const n = $(sel);
  if (!n) return;
  n.classList.toggle('warn', sev === 'warn');
  n.classList.toggle('bad', sev === 'crit');
}
function sysSetPill(sel, sev) {
  const n = $(sel);
  if (!n) return;
  n.classList.toggle('s-ok', sev === 'ok');
  n.classList.toggle('s-fail', sev === 'warn');
  n.classList.toggle('s-err', sev === 'crit');
}

function renderSystem(d) {
  sysLast = d;
  const c = d.concurrency || {};
  const load = d.load || {};
  const cpu = d.cpu || {};
  const mem = d.memory || {};
  const proc = mem.process || {};
  const disk = d.disk || {};
  const host = d.host || {};
  const sev = d.severity || 'ok';

  // compact header strip (visible on every tab)
  sysSetText('#sys-conc', `${c.inflight ?? 0}/${c.budget ?? '—'}`);
  sysSetTone('#sys-conc', c.severity || 'ok');
  const rpsLim = c.rpsLimit > 0 ? c.rpsLimit : null;
  const rpsTgt = c.rpsTarget > 0 ? c.rpsTarget : null;
  const rpsAct = c.rpsActual ?? 0;
  const edgeLabel = c.edgeState === 'cooling'
    ? `冷却 ${Math.ceil((c.edgeCoolRemainingMs || 0) / 1000)}s`
    : c.edgeState === 'probing'
      ? '探针恢复中'
      : null;
  const rpsText = edgeLabel || (rpsLim ? `${rpsAct}/${rpsLim}` : `${rpsAct}/不限`);
  const rpsTone = c.edgeState && c.edgeState !== 'normal' ? 'warn' : 'ok';
  sysSetText('#sys-rps', rpsText);
  sysSetTone('#sys-rps', rpsTone);
  sysSetText('#sys-load', load.avg ? Number(load.avg[0]).toFixed(2) : '—');
  sysSetTone('#sys-load', load.severity || 'ok');
  sysSetText('#sys-cpu', `${cpu.usagePct ?? 0}%`);
  sysSetTone('#sys-cpu', cpu.severity || 'ok');
  sysSetText('#sys-mem', `${mem.usedPct ?? 0}%`);
  sysSetTone('#sys-mem', mem.severity || 'ok');
  sysSetText('#sys-disk', disk.ok && disk.usedPct != null ? `${disk.usedPct}%` : '—');
  sysSetTone('#sys-disk', disk.severity || 'ok');
  const tip = (sel, text) => {
    const n = $(sel);
    if (n && n.parentElement) n.parentElement.title = text;
  };
  tip('#sys-conc', `在飞 ${c.inflight ?? 0} / 预算 ${c.budget ?? '—'}，活跃任务 ${c.runs ?? 0}，保护级别 ${c.level == null ? '—' : `${Math.round(c.level * 100)}%`}`);
  tip('#sys-rps', `全局实时 ${rpsAct} RPS，有效上限 ${rpsLim ?? '不限'} RPS（设定 ${rpsTgt ?? '不限'} RPS），边缘状态：${edgeLabel || '正常'}，累计熔断 ${c.edgeTrips ?? 0} 次`);
  tip('#sys-load', load.avg ? `负载 1m ${load.avg[0]} / 5m ${load.avg[1]} / 15m ${load.avg[2]}，每核 ${load.perCore ?? '—'}（${load.cores ?? '—'} 核）` : '当前平台不支持 loadavg');
  tip('#sys-cpu', `${cpu.model || 'CPU'} · ${cpu.cores ?? '—'} 核 · user ${cpu.userPct ?? 0}% / sys ${cpu.systemPct ?? 0}%`);
  tip('#sys-mem', `主机已用 ${fmtBytes(mem.usedBytes)} / ${fmtBytes(mem.totalBytes)}，可用 ${fmtBytes(mem.availableBytes)}；进程 RSS ${fmtBytes(proc.rssBytes)}${proc.rssBudgetBytes ? ` / 预算 ${fmtBytes(proc.rssBudgetBytes)}（${proc.rssPct}%）` : ''}`);
  tip('#sys-disk', disk.ok ? `数据盘已用 ${fmtBytes(disk.usedBytes)} / ${fmtBytes(disk.totalBytes)}，可用 ${fmtBytes(disk.availableBytes)}` : '磁盘容量不可用');

  // detailed card on the run tab
  sysSetText('#sys-state', SYS_SEV_TEXT[sev] || sev);
  sysSetPill('#sys-state', sev);
  sysSetText('#sys-updated', d.ts ? `更新于 ${fmtTime(d.ts)}` : '');
  sysSetText('#sys-k-conc', `${c.inflight ?? 0}/${c.budget ?? '—'}`);
  sysSetTone('#sys-k-conc', c.severity || 'ok');
  sysSetText('#sys-k-rps', rpsText);
  sysSetTone('#sys-k-rps', rpsTone);
  const rpsInp = $('#sys-rps-input');
  if (rpsInp && document.activeElement !== rpsInp && !rpsInp.dataset.dirty && c.rpsTarget != null) {
    rpsInp.value = String(c.rpsTarget);
  }
  sysSetText('#sys-k-load', load.avg ? Number(load.avg[0]).toFixed(2) : '—');
  sysSetTone('#sys-k-load', load.severity || 'ok');
  sysSetText('#sys-k-cpu', `${cpu.usagePct ?? 0}%`);
  sysSetTone('#sys-k-cpu', cpu.severity || 'ok');
  sysSetText('#sys-k-mem', `${mem.usedPct ?? 0}%`);
  sysSetTone('#sys-k-mem', mem.severity || 'ok');
  sysSetText('#sys-k-disk', disk.ok && disk.usedPct != null ? `${disk.usedPct}%` : '—');
  sysSetTone('#sys-k-disk', disk.severity || 'ok');
  sysSetText('#sys-k-proc', proc.rssPct != null ? `${proc.rssPct}%` : fmtBytes(proc.rssBytes));
  sysSetTone('#sys-k-proc', proc.severity || 'ok');

  const meters = [
    { label: 'CPU', value: `${cpu.usagePct ?? 0}% · ${cpu.cores ?? '—'} 核`, pct: cpu.usagePct, sev: cpu.severity },
    { label: '主机内存', value: `${mem.usedPct ?? 0}% · ${fmtBytes(mem.usedBytes)}/${fmtBytes(mem.totalBytes)}`, pct: mem.usedPct, sev: mem.severity },
    proc.rssPct != null
      ? { label: '进程 RSS / 预算', value: `${proc.rssPct}% · ${fmtBytes(proc.rssBytes)}/${fmtBytes(proc.rssBudgetBytes)}`, pct: proc.rssPct, sev: proc.severity }
      : { label: '进程堆', value: `${proc.heapPct ?? 0}% · ${fmtBytes(proc.heapUsedBytes)}/${fmtBytes(proc.heapLimitBytes)}`, pct: proc.heapPct, sev: proc.severity },
    { label: '磁盘使用率', value: disk.ok ? `${disk.usedPct ?? 0}% · 可用 ${fmtBytes(disk.availableBytes)}` : '不可用', pct: disk.ok ? disk.usedPct : 0, sev: disk.severity || 'ok' },
    disk.ledger && disk.ledger.pct != null
      ? { label: '账本占用', value: `${disk.ledger.pct}% · ${fmtBytes(disk.ledger.bytes)}/${fmtBytes(disk.ledger.maxBytes)}`, pct: disk.ledger.pct, sev: disk.ledger.severity || 'ok' }
      : null,
    mem.swap && mem.swap.totalBytes
      ? { label: 'Swap', value: `${mem.swap.usedPct ?? 0}% · ${fmtBytes(mem.swap.usedBytes)}/${fmtBytes(mem.swap.totalBytes)}`, pct: mem.swap.usedPct, sev: (mem.swap.usedPct || 0) >= 95 ? 'crit' : (mem.swap.usedPct || 0) >= 80 ? 'warn' : 'ok' }
      : null,
    mem.cgroup && mem.cgroup.limitBytes
      ? { label: 'cgroup 内存', value: `${mem.cgroup.usedPct ?? 0}% · ${fmtBytes(mem.cgroup.usedBytes)}/${fmtBytes(mem.cgroup.limitBytes)}`, pct: mem.cgroup.usedPct, sev: mem.cgroup.severity || 'ok' }
      : null,
  ].filter(Boolean);
  const meterBox = $('#sys-meters');
  const sigMeters = meters.map((m) => m.label).join('|');
  if (meterBox._sig !== sigMeters || meterBox.children.length !== meters.length) {
    meterBox._sig = sigMeters;
    const frag = document.createDocumentFragment();
    for (const m of meters) {
      const p = Math.max(0, Math.min(100, Number(m.pct) || 0));
      const tone = m.sev === 'crit' ? 'bad' : m.sev === 'warn' ? 'warn' : '';
      const card = el('div', 'sys-meter');
      const head = el('div', 'sys-mhead');
      const lbl = el('span', '', m.label);
      const val = el('b', tone, m.value);
      head.append(lbl, val);
      const bar = el('div', 'bar');
      const fill = el('i', tone);
      fill.style.width = `${p.toFixed(1)}%`;
      bar.append(fill);
      card.append(head, bar);
      card._parts = { val, fill };
      frag.append(card);
    }
    meterBox.replaceChildren(frag);
  } else {
    meters.forEach((m, i) => {
      const parts = meterBox.children[i] && meterBox.children[i]._parts;
      if (!parts) return;
      const p = Math.max(0, Math.min(100, Number(m.pct) || 0));
      const tone = m.sev === 'crit' ? 'bad' : m.sev === 'warn' ? 'warn' : '';
      if (parts.val.textContent !== m.value) parts.val.textContent = m.value;
      if (parts.val.className !== tone) parts.val.className = tone;
      if (parts.fill.className !== tone) parts.fill.className = tone;
      const w = `${p.toFixed(1)}%`;
      if (parts.fill.style.width !== w) parts.fill.style.width = w;
    });
  }

  const alerts = Array.isArray(d.alerts) ? d.alerts : [];
  const alertBox = $('#sys-alerts');
  const alertText = alerts.map((a) => `${a.severity === 'crit' ? '告警' : '注意'}：${a.message}`).join(' · ');
  if (alertBox.textContent !== alertText) alertBox.textContent = alertText;
  alertBox.classList.toggle('hidden', !alerts.length);
  alertBox.classList.toggle('warn', alerts.length > 0 && sev !== 'crit');
  alertBox.classList.toggle('bad', sev === 'crit');

  const diskMeta = disk.ok
    ? [
        `数据盘：已用 ${fmtBytes(disk.usedBytes)} / ${fmtBytes(disk.totalBytes)}（${disk.usedPct ?? 0}%），可用 ${fmtBytes(disk.availableBytes)}`,
        `落盘下限 ${fmtBytes(disk.minFreeBytes)}${disk.belowMinFree ? '（已低于下限，停止落盘）' : ''}`,
        disk.ledger && disk.ledger.maxBytes != null
          ? `账本 ${fmtBytes(disk.ledger.bytes)} / ${fmtBytes(disk.ledger.maxBytes)}（${disk.ledger.pct ?? 0}%）`
          : `账本 ${fmtBytes(disk.ledger && disk.ledger.bytes)}`,
      ].join(' · ')
    : `数据盘不可用：${disk.error || '未知错误'}`;
  sysSetText('#sys-disk-meta', diskMeta);

  const hostMeta = [
    host.hostname,
    `${host.platform || '—'} ${host.arch || ''} · Node ${host.node || '—'}`,
    `${host.cores ?? '—'} 核 · ${cpu.model || 'CPU'}`,
    load.avg ? `负载 ${load.avg.join(' / ')}（每核 ${load.perCore ?? '—'}）` : '负载 —（当前平台不支持 loadavg）',
    `主机运行 ${fmtDur(host.uptimeSec)} · 进程运行 ${fmtDur(host.processUptimeSec)}`,
    `并发保护级别 ${c.level != null ? `${Math.round(c.level * 100)}%` : '—'} · 面板连接 ${c.clients ?? 0}`,
    `全局限速 ${rpsTgt ? `${rpsTgt} RPS${rpsLim && rpsLim < rpsTgt ? `（自适应恢复 ${rpsLim} RPS）` : ''}` : '不限'} · 边缘 ${edgeLabel || '正常'}`,
  ].filter(Boolean).join(' · ');
  sysSetText('#sys-host-meta', hostMeta);

  const tb = $('#sys-tasks tbody');
  const rows = Array.isArray(c.tasks) ? c.tasks : [];
  const sig = JSON.stringify(rows.map((t) => [t.id, t.state, t.active, t.limit, t.base, t.name]));
  if (tb._sig !== sig) {
    tb._sig = sig;
    tb.innerHTML = '';
    if (!rows.length) {
      const tr = el('tr');
      const td = el('td', 'hint', '暂无活跃的发送任务');
      td.colSpan = 5;
      tr.append(td);
      tb.append(tr);
    } else {
      for (const t of rows.slice(0, 20)) {
        const tr = el('tr');
        tr.append(
          el('td', '', t.name || t.id),
          el('td', '', STATE_TEXT[t.state] || t.state || '—'),
          el('td', 'num', String(t.active ?? 0)),
          el('td', 'num', t.limit == null ? '—' : String(t.limit)),
          el('td', 'num', t.base == null ? '—' : String(t.base)),
        );
        tb.append(tr);
      }
    }
  }
}

async function loadSystem() {
  if (sysBusy) return;
  sysBusy = true;
  try {
    const data = await api('/api/system');
    renderSystem(data);
  } catch {
    // the 4 s poll must not toast on every tick while the server restarts;
    // only blank the monitor when there is no earlier reading to keep showing
    if (!sysLast) {
      for (const id of ['sys-conc', 'sys-rps', 'sys-load', 'sys-cpu', 'sys-mem', 'sys-disk']) sysSetText(`#${id}`, '—');
      sysSetText('#sys-updated', '监控不可用');
    }
  } finally {
    sysBusy = false;
  }
}

/* curve math (mirrors ctvsig/lib/curve.js) */
function curveAt(nodes, x) {
  const pts = Array.isArray(nodes) ? nodes : [];
  if (!pts.length) return 0;
  if (x <= pts[0][0]) return pts[0][1];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (x <= b[0]) {
      const span = b[0] - a[0];
      if (span <= 0) return b[1];
      const t = (x - a[0]) / span;
      const bend = a.length > 2 ? a[2] : 0.5;
      const y1 = a[1] + (b[1] - a[1]) * bend;
      const y2 = b[1] - (b[1] - a[1]) * bend;
      return (1 - t) ** 3 * a[1] + 3 * (1 - t) ** 2 * t * y1 + 3 * (1 - t) * t * t * y2 + t ** 3 * b[1];
    }
  }
  return pts[pts.length - 1][1];
}
function hourlyShares(nodes) {
  const vals = Array.from({ length: 24 }, (_, h) => Math.max(0, curveAt(nodes, h)));
  const total = vals.reduce((a, b) => a + b, 0);
  return vals.map((v) => (total > 0 ? +((v / total) * 100).toFixed(1) : 0));
}

/* ---------------- tabs & monitor collapse ---------------- */

function setSysExpanded(open, persist = true) {
  const details = $('#sys-details');
  const btn = $('#sys-toggle');
  if (details) details.classList.toggle('hidden', !open);
  if (btn) btn.textContent = open ? '收起详情' : '展开详情';
  if (persist) {
    try { localStorage.setItem('ctvsig_sys_open', open ? '1' : '0'); } catch {}
  }
}

setSysExpanded((() => {
  try { return localStorage.getItem('ctvsig_sys_open') === '1'; } catch { return false; }
})(), false);

$('#sys-toggle').addEventListener('click', () => {
  setSysExpanded($('#sys-details').classList.contains('hidden'));
});

$('#sysbar').addEventListener('click', () => {
  if (!$('#tab-run').classList.contains('on')) switchTab('run');
  setSysExpanded(true);
  $('#sys-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

$$('#tabs button').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

/* ---------------- boot ---------------- */

async function boot() {
  const [metaData, appsData, presetsData, curvesData, runsData, sysData] = await Promise.all([
    api('/api/meta'),
    api('/api/app-templates'),
    api('/api/presets'),
    api('/api/curves'),
    api('/api/runs?brief=1&limit=200'),
    api('/api/system').catch(() => null),
  ]);
  meta = metaData;
  fillGeos();
  applyLimits();
  drawer.renderFields('');
  fillTzOptions();
  applyAppTemplatesData(appsData.rows, { skipRefresh: true });
  applyPresetsData(presetsData, { skipRefresh: true });
  applyCurvesData(curvesData.rows, { skipRefresh: true });
  refreshRunOptions();
  lastRuns = runsData.rows || [];
  lastRunsSig = runsSignature(lastRuns);
  renderRunsTable(lastRuns);
  if (sysData) renderSystem(sysData);
  if (sseConnected) $('#live').classList.add('on');
}

/** Server-side limits drive the form: the count box accepts exactly what the
 * API will take, so an over-cap number is visible before the request. */
function applyLimits() {
  const lim = meta.limits || {};
  const set = (sel, k) => {
    const v = Number(lim[k]);
    if (!Number.isFinite(v) || v <= 0) return;
    const inp = $(sel);
    if (!inp) return;
    inp.max = String(v);
    if (Number(inp.value) > v) inp.value = String(v);
  };
  set('#run-count', 'maxCount');
  set('#run-conc', 'maxConcurrency');
  set('#run-days', 'maxDays');
  const c = $('#run-count');
  if (c && lim.maxCount) c.title = `单条任务上限 ${lim.maxCount} 条（服务端限制）`;
}

/** Fill the country datalist behind the geo field and the picker next to it. */
function fillGeos() {
  const dl = $('#geo-codes');
  dl.innerHTML = '';
  dl.append(Object.assign(el('option', '', '全部地区按密度'), { value: 'all' }));
  for (const g of meta.geos) dl.append(Object.assign(el('option', '', `${g.cc} · ${g.lang}`), { value: g.cc }));
  // the old single-country selector, kept beside the free-form field: picking
  // one writes it into the field, exactly like before multi-region existed
  const sel = $('#run-geo');
  sel.innerHTML = '';
  sel.append(Object.assign(el('option', '', '选择地区…'), { value: '' }));
  sel.append(Object.assign(el('option', '', '全部地区（按密度）'), { value: 'all' }));
  for (const g of meta.geos) sel.append(Object.assign(el('option', '', `${g.cc} · ${g.lang}`), { value: g.cc }));
  syncGeoPicker();
}

/** Quick pick → write the field, as the single selector always did. */
function addGeo(cc) {
  if (!cc) return;
  $('#run-geos').value = cc;
  syncGeoPicker();
  loadFill();
  refreshCurvePreview();
}

/** Keep the quick picker mirroring the field; blank while several are listed. */
function syncGeoPicker() {
  const list = readGeos();
  const sel = $('#run-geo');
  if (list.length === 1) sel.value = list[0].cc === 'ALL' ? 'all' : list[0].cc;
  else sel.value = '';
}

/** `US:3,DE:1` → normalized list, weight included. Junk entries are dropped. */
function readGeos() {
  const out = [];
  const seen = new Set();
  for (const part of $('#run-geos').value.split(',')) {
    const [rawCc, rawW] = part.split(':');
    const cc = (rawCc || '').trim().toUpperCase();
    if (!cc || seen.has(cc)) continue;
    seen.add(cc);
    const w = Number(rawW);
    out.push({ cc, weight: rawW !== undefined && Number.isFinite(w) && w > 0 ? w : 1 });
  }
  return out;
}

/** Display form of a task's frozen geo pair; equal weights drop the `:1`.
 * Tasks older than the pair carry only `geoMode` — show that as it was stored. */
function geoLabel(def) {
  const list = def && def.geoList;
  if (!Array.isArray(list) || !list.length) return (def && def.geoMode) || '—';
  if (meta.geos.length && list.length >= meta.geos.length) return '全部地区';
  const ws = Array.isArray(def.geoWeights) ? def.geoWeights : [];
  const shown = list.slice(0, 6).map((cc, i) => (Number(ws[i]) > 0 && Number(ws[i]) !== 1 ? `${cc}:${ws[i]}` : cc));
  return shown.join(',') + (list.length > 6 ? ` +${list.length - 6}` : '');
}

const TZ_CHOICES = ['UTC', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles',
  'Europe/London', 'Europe/Berlin', 'Asia/Kolkata', 'Asia/Tokyo', 'Australia/Sydney', 'Asia/Shanghai'];

function fillTzOptions() {
  const sel = $('#curve-tz');
  sel.innerHTML = '';
  sel.append(Object.assign(el('option', '', '跟随任务地区（不锚定）'), { value: '' }));
  const zones = new Set(TZ_CHOICES);
  for (const g of meta.geos) for (const tz of g.tz || []) zones.add(tz);
  for (const tz of [...zones].sort()) sel.append(Object.assign(el('option', '', tz), { value: tz }));
}

/* ---------------- app templates: one app, several arms, two pools ---------------- */

const ARM_TEXT = { ctv: 'CTV 曝光（电视）', vta: 'VTA 曝光（手机）', cta: 'CTA 点击（手机）' };
const ARM_ORDER = ['ctv', 'vta', 'cta'];

function applyAppTemplatesData(rows, { skipRefresh = false } = {}) {
  appTemplates = rows || [];
  $('#app-count').textContent = `${appTemplates.length} 个应用`;
  const sel = $('#app-list');
  const frag = document.createDocumentFragment();
  for (const a of appTemplates) {
    const tags = (a.armList || []).map((x) => x.toUpperCase()).join('/');
    frag.append(Object.assign(el('option', '', `${a.name} · ${tags || '无臂'}`), { value: a.id }));
  }
  sel.replaceChildren(frag);
  if (appTemplates.length) {
    const keep = appTemplates.find((a) => a.id === (currentApp && currentApp.id)) || appTemplates[0];
    sel.value = keep.id;
    openApp(keep);
  } else {
    currentApp = null;
    renderApp({ name: '', app: {}, arms: {}, promotions: [] });
  }
  if (!skipRefresh) refreshRunOptions();
}

async function loadAppTemplates(opts = {}) {
  const data = await api('/api/app-templates');
  applyAppTemplatesData(data.rows, opts);
}

/** Work on a deep copy so an unsaved edit never leaks into the run form. */
function openApp(a) {
  currentApp = JSON.parse(JSON.stringify(a));
  renderApp(currentApp);
}

function renderApp(a) {
  $('#a-name').value = a.name || '';
  $('#a-package').value = (a.app && a.app.package) || '';
  $('#a-platform').value = (a.app && a.app.platform) || 'android';
  if (!Array.isArray(a.pids)) a.pids = [];
  // armProfiles come from the server list; a fresh/unsaved app re-derives what
  // it can locally so the flags line is never blank
  if (!Array.isArray(a.armProfiles) || !a.armProfiles.length) a.armProfiles = ARM_ORDER.filter((x) => a.arms && a.arms[x]).map((x) => localProfile(a, x));
  const host = $('#app-arms');
  host.innerHTML = '';
  for (const arm of ARM_ORDER) host.append(armCard(a, arm));
  const pool = $('#app-pool');
  pool.innerHTML = '';
  (a.promotions || []).forEach((p, i) => pool.append(poolRow(a, p, i)));
  if (!(a.promotions || []).length) pool.append(el('p', 'hint', '还没有剧集。点「+ 剧集」添加；CTV/VTA/CTA 三臂共用这里的 c 与 deep link。'));
  $('#app-pool-total').textContent = poolTotalText(a.promotions);
  const pids = $('#app-pids');
  pids.innerHTML = '';
  (a.pids || []).forEach((p, i) => pids.append(pidRow(a, p, i)));
  if (!(a.pids || []).length) pids.append(el('p', 'hint', '还没有 PID。点「+ PID」添加；每条臂的 pid 参数都从这里按任务比例抽取。'));
  $('#app-pid-total').textContent = poolTotalText(a.pids);
}

/** "合计 100.00%" plus a warning when a pool is not a full distribution. */
function poolTotalText(rows) {
  if (!Array.isArray(rows) || !rows.length) return '';
  const sum = rows.reduce((s, r) => s + Math.max(0, Number(r.weight) || 0), 0);
  const text = `合计 ${sum.toFixed(2)}%`;
  return Math.abs(sum - 100) < 0.005 ? text : `${text}（保存时按比例归一到 100%）`;
}

/** Local mirror of `appTemplate.armProfile`, for an app that has not been
 * saved yet (the server's normalization has not run). */
function localProfile(a, arm) {
  const raw = (a.arms || {})[arm] || {};
  const names = new Set((raw.query || []).map(([k]) => String(k).toLowerCase()).concat((raw.headers || []).map(([k]) => String(k).toLowerCase())));
  return {
    arm,
    kind: arm === 'ctv' ? 'ctv' : 'mobile',
    tv: arm === 'ctv',
    verified: raw.verified === true,
    xplatform: names.has('af_xplatform'),
    gaid: names.has('advertising_id'),
    model: names.has('af_model'),
    osVersion: names.has('af_os_version'),
    expect: raw.expect || { require: [], bound: [], forbid: [] },
  };
}

function armCard(a, arm) {
  const raw = (a.arms && a.arms[arm]) || null;
  const profile = (a.armProfiles || []).find((p) => p.arm === arm) || null;
  const isEditing = Boolean(currentArmEdit && currentArmEdit.appId === a.id && currentArmEdit.arm === arm);
  const card = el('div', `arm-card${raw && raw.enabled === false ? ' disabled' : ''}${isEditing ? ' active-arm' : ''}`);
  const head = el('div', 'row between');
  head.append(el('h4', '', ARM_TEXT[arm]));
  const chk = el('input');
  chk.type = 'checkbox';
  chk.checked = Boolean(raw);
  chk.title = '该应用是否启用此信号臂';
  chk.addEventListener('change', () => {
    if (chk.checked && !a.arms[arm]) {
      a.arms[arm] = armScaffold(arm);
      renderApp(a);
    } else if (!chk.checked && a.arms[arm]) {
      delete a.arms[arm];
      renderApp(a);
    }
  });
  const lbl = el('label', 'chk');
  lbl.style.margin = '0';
  lbl.append(chk, el('span', '', '启用'));
  head.append(lbl);
  card.append(head);
  if (!raw) {
    card.append(el('p', 'hint', '未启用'));
    return card;
  }
  const url = el('input');
  url.value = raw.url || '';
  url.placeholder = 'https://…';
  url.addEventListener('change', () => {
    raw.url = url.value.trim();
  });
  card.append(el('label', '', '接口地址'), url);
  const qn = (raw.query || []).length;
  const hn = (raw.headers || []).length;
  card.append(el('div', 'arm-meta', `查询 ${qn} 项 · 请求头 ${hn} 项 · ${raw.method || 'GET'} · 判定 HTTP ${raw.successStatus == null ? 200 : raw.successStatus}${raw.successBody ? ` + “${raw.successBody}”` : ''}`));
  const flags = [];
  flags.push(arm === 'ctv' ? '电视 UA + TV 平台' : '手机 UA');
  flags.push(raw.query && raw.query.some(([k]) => k === 'af_xplatform') ? '跨平台' : '无跨平台');
  flags.push(raw.query && raw.query.some(([k]) => k === 'advertising_id') ? '带 GAID' : '无 GAID');
  flags.push(raw.query && raw.query.some(([k]) => k === 'af_model') ? '带机型/系统' : '');
  flags.push(raw.query && raw.query.some(([k]) => k === 'redirect') ? 'redirect=false' : '');
  card.append(el('div', 'arm-meta', flags.filter(Boolean).join(' · ')));
  if (profile) {
    const req = (profile.expect && profile.expect.require) || [];
    const forbid = (profile.expect && profile.expect.forbid) || [];
    const bits = [`臂类型 ${profile.kind === 'ctv' ? 'CTV（电视）' : '手机'}`];
    if (profile.broken) bits.push('该臂参数目前无法解析：点「编辑请求」修正');
    else bits.push(profile.verified ? '已验证配方' : '未实测：先「试发」确认');
    if (req.length) bits.push(`必须 ${req.join(', ')}`);
    if (forbid.length) bits.push(`禁止 ${forbid.join(', ')}`);
    if (!raw.expect) bits.push('判定按请求自动推导');
    card.append(el('div', `arm-meta${profile.verified ? '' : ' warn'}`, bits.join(' · ')));
  }
  const btn = el('button', 'mini', '编辑请求');
  btn.addEventListener('click', () => {
    openArmEditor(a, arm);
    renderApp(a);
    $('#tpl-form').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
  card.append(btn);
  return card;
}

/** A ready-made arm shape, so "enable" does not produce an unrunnable arm.
 * The CTV shape follows the measured Facebook recipe (no click id); the mobile
 * arms keep their click id, which is how a handset impression is traced. */
function armScaffold(arm) {
  const common = [
    ['af_xp', 'social'],
    // the channel handle always comes from the app's pid pool
    ['pid', '{{promo_pid}}'],
    ['c', '{{promo_c}}'],
    ['deep_link_value', '{{promo_deep_link}}'],
    ['af_dp', 'playletszyhw://'],
    ['af_sub1', '{{sub1}}'],
  ];
  const device = [];
  if (arm === 'ctv') device.push(['af_viewthrough_lookback', '24h'], ['af_xplatform', 'true'], ['af_xplatform_vt_lookback', '72h']);
  if (arm === 'vta') device.push(['af_viewthrough_lookback', '24h'], ['af_model', '{{model}}'], ['af_os_version', '{{os_version}}']);
  if (arm === 'cta') device.push(['redirect', 'false'], ['advertising_id', '{{gaid}}'], ['af_model', '{{model}}'], ['af_os_version', '{{os_version}}']);
  const tail = [
    ['af_source_platform', '{{platform}}'],
    ['af_source_device_category', '{{category}}'],
    ['af_ip', '{{ip}}'],
    ['af_ua', '{{ua}}'],
  ];
  // a click id belongs to the handset arms; the measured TV impression has none
  const q = [...common, ...device, ...tail];
  if (arm !== 'ctv') q.push(['clickid', '{{clickid}}']);
  return {
    enabled: true,
    method: 'GET',
    url: arm === 'cta' ? 'https://flickreelsapp.onelink.me/9hSQ' : 'https://impressions.onelink.me/9hSQ',
    query: q,
    headers: arm === 'ctv'
      ? [['User-Agent', '{{ua}}'], ['Accept', 'text/html'], ['Accept-Language', '{{lang}}'], ['X-Forwarded-For', '{{ip}}']]
      : [['User-Agent', '{{ua}}'], ['Accept', '*/*'], ['Host', arm === 'cta' ? 'flickreelsapp.onelink.me' : 'impressions.onelink.me'], ['Accept-Encoding', 'identity'], ['X-Forwarded-For', '{{ip}}']],
    successStatus: 200,
    successBody: 'OK',
  };
}

function poolRow(a, p, i) {
  const row = el('div', 'pool-row');
  row.append(el('span', 'hint', String(i + 1)));
  const name = el('input');
  name.value = p.name || '';
  name.placeholder = '剧名';
  name.title = '剧名（只用于面板显示与统计）';
  name.addEventListener('change', () => (p.name = name.value));
  const number = el('input');
  number.value = p.number || '';
  number.placeholder = '剧集号';
  number.title = '剧集号：c / deep link / 落地页按它生成';
  number.addEventListener('change', () => {
    p.number = number.value.trim();
    if (!p.id) p.id = `zshi_${p.number}`;
    if (!p.c) p.c = `linkpro-fb{zshi_${p.number}}`;
    if (!p.deep_link_value) p.deep_link_value = `home_${p.number}_0_0_`;
    if (!p.url) p.url = `https://www.flickreels.net/app-landing_page/${p.number}`;
    renderApp(a);
  });
  const c = el('input');
  c.value = p.c || '';
  c.placeholder = 'c 参数';
  c.className = 'mono';
  c.addEventListener('change', () => (p.c = c.value.trim()));
  const w = el('input');
  w.type = 'number';
  w.min = '0';
  w.max = '100';
  w.step = '0.1';
  w.value = String(p.weight == null ? 0 : p.weight);
  w.title = '默认剧集比例（%），任务里可再分配';
  w.addEventListener('change', () => {
    // pool percentages are linked too: the other rows absorb the difference
    const rows = a.promotions || [];
    const next = MixMath.rebalanceWeights(rows.map((x) => clampPct(x.weight)), i, w.value);
    rows.forEach((x, k) => (x.weight = next[k]));
    renderApp(a);
  });
  const del = el('button', 'del', '×');
  del.title = '从剧集池删除';
  del.addEventListener('click', () => {
    a.promotions.splice(i, 1);
    // the pool stays a 100% distribution: the remaining rows absorb the share
    const rest = a.promotions || [];
    if (rest.length) {
      const next = MixMath.normalizeWeights(rest.map((x) => clampPct(x.weight)));
      rest.forEach((x, k) => (x.weight = next[k]));
    }
    renderApp(a);
  });
  row.append(name, number, c, w, del);
  return row;
}

/** Clamp a percentage to [0, 100], keeping two decimals. Linked edits use
 * `MixMath.splitPct` so the whole group always totals exactly 100%. */
const clampPct = MixMath.clampPct;

/** Even percentages over `n` rows summing to exactly 100. */
function evenPcts(ids) {
  const pcts = MixMath.normalizeWeights(ids.map(() => 1));
  return Object.fromEntries(ids.map((id, i) => [id, pcts[i]]));
}
/** A pool's own percentages, normalized to a 100% distribution. Only rows the
 * pool itself sends (weight > 0) join the task: a 0% pool row must not appear
 * pre-checked at 0%, which is the "is it 0% or 14%?" ambiguity. A pool where
 * nothing is enabled falls back to an even split so it is still usable. */
function poolPcts(rows) {
  const list = rows || [];
  if (!list.length) return {};
  const positive = list.filter((r) => clampPct(r.weight) > 0);
  if (!positive.length) {
    const even = MixMath.normalizeWeights(list.map(() => 1));
    return Object.fromEntries(list.map((r, i) => [r.id, even[i]]));
  }
  const next = MixMath.normalizeWeights(positive.map((r) => clampPct(r.weight)));
  return Object.fromEntries(positive.map((r, i) => [r.id, next[i]]));
}

/** Apply a linked edit to one row of a `{ id: percent }` group: the other rows
 * absorb the rest in proportion to their current values, so the group sums to
 * 100 and every displayed number is the real share. */
function linkedEdit(group, id, value) {
  const ids = Object.keys(group);
  const idx = ids.indexOf(id);
  if (idx < 0) return group;
  const next = MixMath.rebalanceWeights(ids.map((k) => group[k]), idx, value);
  ids.forEach((k, i) => (group[k] = next[i]));
  return group;
}

/** Rewrite a focused percentage input whose text is outside 0–100, so the
 * displayed number never disagrees with the group it just rebalanced. In-range
 * typing is left alone, which keeps the caret where the operator put it. */
function clampInputText(inp) {
  const raw = Number(inp.value);
  if (inp.value !== '' && (raw < 0 || raw > 100)) inp.value = String(clampPct(raw));
}

/** Keep a mix group a real distribution: if it does not total 100 (an app was
 * re-saved with an arm/pool row added or removed), every member absorbs the
 * difference in proportion to its current value. */
function renormalizeGroup(group) {
  const ids = Object.keys(group);
  if (!ids.length) return group;
  const sum = ids.reduce((s, k) => s + (Number(group[k]) || 0), 0);
  if (Math.abs(sum - 100) < 0.005) return group;
  const next = MixMath.normalizeWeights(ids.map((k) => group[k]));
  ids.forEach((k, i) => (group[k] = next[i]));
  return group;
}

/** Push the group's percentages into the inputs already on screen. `skipId`
 * leaves the input the operator is typing in untouched, so its caret never
 * jumps while the other rows rebalance. */
function syncGroupInputs(key, group, totalId, skipId) {
  const map = mixState.inputs[key];
  if (map) {
    for (const [id, input] of map) {
      if (group[id] == null || id === skipId) continue;
      input.value = String(group[id]);
    }
  }
  if (totalId) setTotal(totalId, Object.values(group).map((v) => clampPct(v)));
}

/** One pid pool row: the channel handle, its display name, the campaign
 * prefix it requires, and the default percentage. */
function pidRow(a, p, i) {
  const row = el('div', 'pool-row pid-row');
  row.append(el('span', 'hint', String(i + 1)));
  const pid = el('input');
  pid.value = p.pid || '';
  pid.placeholder = 'pid';
  pid.className = 'mono';
  pid.title = '渠道 PID，例如 Social_facebook_linkpro_10448；会填进臂的 {{promo_pid}}';
  pid.addEventListener('change', () => {
    p.pid = pid.value.trim();
    if (!p.id) p.id = p.pid;
    if (!p.name) p.name = p.pid;
    renderApp(a);
  });
  const name = el('input');
  name.value = p.name || '';
  name.placeholder = '渠道名';
  name.title = '渠道名（只用于面板显示与统计）';
  name.addEventListener('change', () => (p.name = name.value.trim()));
  const prefix = el('input');
  prefix.value = p.cPrefix || '';
  prefix.placeholder = 'c 前缀（可选）';
  prefix.className = 'mono';
  prefix.title = '该渠道的 campaign 前缀，如 linkpro-tk；填写后剧集的 c 会改写成 该前缀{剧集id}，避免 TikTok 的 pid 带 Facebook 的 c';
  prefix.addEventListener('change', () => (p.cPrefix = prefix.value.trim()));
  const w = el('input');
  w.type = 'number';
  w.min = '0';
  w.max = '100';
  w.step = '0.1';
  w.value = String(p.weight == null ? 0 : p.weight);
  w.title = '默认 PID 比例（%），任务里可再分配';
  w.addEventListener('change', () => {
    // linked like the drama pool: the other channels absorb the difference
    const rows = a.pids || [];
    const next = MixMath.rebalanceWeights(rows.map((x) => clampPct(x.weight)), i, w.value);
    rows.forEach((x, k) => (x.weight = next[k]));
    renderApp(a);
  });
  const del = el('button', 'del', '×');
  del.title = '从 PID 池删除';
  del.addEventListener('click', () => {
    a.pids.splice(i, 1);
    const rest = a.pids || [];
    if (rest.length) {
      const next = MixMath.normalizeWeights(rest.map((x) => clampPct(x.weight)));
      rest.forEach((x, k) => (x.weight = next[k]));
    }
    renderApp(a);
  });
  row.append(pid, name, prefix, w, del);
  return row;
}

/** The full per-arm editor: the same binder the single-template page used, but
 * scoped to one arm of the app (query/headers/body/expect). */
function openArmEditor(a, arm) {
  const raw = a.arms[arm];
  if (!raw) return;
  currentArmEdit = { appId: a.id, arm };
  $('#arm-edit-target').textContent = `正在编辑应用「${a.name}」的 ${arm.toUpperCase()} 臂`;
  $('#t-name').value = `${a.name} · ${ARM_TEXT[arm]}`;
  $('#t-arm').value = arm;
  $('#t-os').value = osText(raw.os || {});
  $('#t-url').value = raw.url || '';
  $('#t-method').value = raw.method || 'GET';
  $('#t-status').value = raw.successStatus == null ? 200 : raw.successStatus;
  $('#t-sbody').value = raw.successBody || '';
  $('#t-bodytype').value = raw.bodyType || 'none';
  $('#t-body').value = raw.body || '';
  $('#t-notes').value = raw.notes || '';
  const ex = raw.expect || {};
  $('#t-bound').value = Array.isArray(ex.bound) ? ex.bound.join(',') : '';
  $('#t-forbid').value = Array.isArray(ex.forbid) ? ex.forbid.join(',') : '';
  $('#t-json-all').checked = raw.successJsonMode === 'all';
  tplRows.clear();
  (raw.query || []).forEach((p) => tplRows.add('query', ...p));
  (raw.headers || []).forEach((p) => tplRows.add('headers', ...p));
  Object.entries(raw.successJson || {}).forEach(([k, v]) => tplRows.add('json', k, v));
  const msg = $('#tpl-msg');
  msg.textContent = `正在编辑应用「${a.name}」的 ${arm.toUpperCase()} 臂；「写回草稿」后，应用整体仍需在上方点「保存应用模板」。`;
  msg.className = 'msg';
}

/** Write the binder back into the arm of the *draft* app. Persisting is a
 * separate step ("保存应用模板"), so an arm edit and a pool edit saved in one
 * go never fight over which copy the server holds. */
function saveArmEdit() {
  const meta = currentArmEdit;
  if (!currentApp || currentApp.id !== meta.appId) throw new Error('应用已被切换或重建，请重新打开该臂');
  const raw = currentApp.arms[meta.arm];
  if (!raw) throw new Error('该臂已不存在');
  const payload = {
    url: $('#t-url').value.trim(),
    method: $('#t-method').value,
    // any hand edit invalidates the "verified recipe" marker: the shape the
    // SignalHub review measured is no longer what this arm sends
    verified: false,
    successStatus: $('#t-status').value,
    successBody: $('#t-sbody').value,
    bodyType: $('#t-bodytype').value,
    body: $('#t-body').value,
    notes: $('#t-notes').value,
    successJsonMode: $('#t-json-all').checked ? 'all' : 'any',
    query: tplRows.map.query.map((r) => {
      // the pid is pooled: an arm's pid slot always binds the task's pid draw
      if (String(r.k.value).toLowerCase() === 'pid') return [r.k.value, '{{promo_pid}}'];
      return [r.k.value, r.v.value];
    }),
    headers: tplRows.map.headers.map((r) => [r.k.value, r.v.value]),
    os: readOs($('#t-os').value),
    successJson: Object.fromEntries(tplRows.map.json.filter((r) => r.k.value).map((r) => [r.k.value, r.v.value])),
  };
  const bound = readList($('#t-bound').value);
  const forbid = readList($('#t-forbid').value);
  if (bound.length || forbid.length) payload.expect = { ...(bound.length ? { bound } : {}), ...(forbid.length ? { forbid } : {}) };
  else if (raw.expect) payload.expect = null;
  currentApp.arms[meta.arm] = { ...raw, ...payload };
  if (payload.expect == null) delete currentApp.arms[meta.arm].expect;
  // the arm shape changed, so the locally derived profile must follow it
  currentApp.armProfiles = ARM_ORDER.filter((x) => currentApp.arms && currentApp.arms[x]).map((x) => localProfile(currentApp, x));
  renderApp(currentApp);
  const msg = $('#tpl-msg');
  msg.textContent = `已把 ${meta.arm.toUpperCase()} 臂写入草稿；点上方「保存应用模板」才会落盘。`;
  msg.className = 'msg';
}

let currentArmEdit = null;

/* ---- app template editor bindings ---- */
$('#app-list').addEventListener('change', (e) => {
  const a = appTemplates.find((x) => x.id === e.target.value);
  if (a) openApp(a);
});
$('#app-new').addEventListener('click', () => {
  currentApp = { id: `app_${Date.now().toString(36)}`, name: '新应用', app: { name: '', package: '', platform: 'android' }, arms: {}, pids: [], promotions: [] };
  renderApp(currentApp);
});
$('#app-del').addEventListener('click', async () => {
  if (!currentApp || !appTemplates.some((a) => a.id === currentApp.id)) return;
  if (!confirm(`删除应用模板「${currentApp.name}」？已建任务不受影响。`)) return;
  await api(`/api/app-templates/${encodeURIComponent(currentApp.id)}`, { method: 'DELETE' });
  toast('已删除应用模板');
  await loadAppTemplates();
});
$('#app-pool-add').addEventListener('click', () => {
  if (!currentApp) return;
  const n = (currentApp.promotions || []).length + 1;
  currentApp.promotions.push({
    id: '',
    number: '',
    name: `新剧集 ${n}`,
    c: '',
    deep_link_value: '',
    url: '',
    weight: 0,
    channels: {},
  });
  // a new row joins at an even share: it carries the pool's average weight and
  // the whole pool is normalized again, so the total stays 100% and the fresh
  // drama actually gets sent (a 0% row would never fire)
  currentApp.promotions.forEach((p) => (p.weight = clampPct(p.weight)));
  const rows = currentApp.promotions;
  const old = rows.slice(0, -1);
  rows[rows.length - 1].weight = old.length ? old.reduce((s, p) => s + p.weight, 0) / old.length : 100;
  const next = MixMath.normalizeWeights(rows.map((p) => p.weight));
  rows.forEach((p, i) => (p.weight = next[i]));
  renderApp(currentApp);
});
$('#app-pid-add').addEventListener('click', () => {
  if (!currentApp) return;
  if (!Array.isArray(currentApp.pids)) currentApp.pids = [];
  const n = currentApp.pids.length + 1;
  currentApp.pids.push({ id: '', pid: '', name: `渠道 ${n}`, cPrefix: '', weight: 0 });
  currentApp.pids.forEach((p) => (p.weight = clampPct(p.weight)));
  const rows = currentApp.pids;
  const old = rows.slice(0, -1);
  rows[rows.length - 1].weight = old.length ? old.reduce((s, p) => s + p.weight, 0) / old.length : 100;
  const next = MixMath.normalizeWeights(rows.map((p) => p.weight));
  rows.forEach((p, i) => (p.weight = next[i]));
  renderApp(currentApp);
});
/** Even split for a pool: every row 100/n (the remainder goes to the largest
 * fractional parts, so the total is exactly 100%). */
function evenPool(rows) {
  if (!Array.isArray(rows) || !rows.length) return;
  const next = MixMath.normalizeWeights(rows.map(() => 1));
  rows.forEach((r, i) => (r.weight = next[i]));
}
$('#app-pool-even').addEventListener('click', () => {
  if (!currentApp) return;
  evenPool(currentApp.promotions);
  renderApp(currentApp);
});
$('#app-pid-even').addEventListener('click', () => {
  if (!currentApp) return;
  evenPool(currentApp.pids);
  renderApp(currentApp);
});
$('#app-save').addEventListener('click', () => withBusy($('#app-save'), async () => {
  const msg = $('#app-msg');
  if (!currentApp) return;
  // read the identity fields from the form into the draft first, so a name
  // typed and saved in one go is the name that is stored
  currentApp.name = $('#a-name').value.trim() || currentApp.name;
  currentApp.app = {
    name: $('#a-name').value.trim(),
    package: $('#a-package').value.trim(),
    platform: $('#a-platform').value,
  };
  const body = {
    id: currentApp.id,
    name: currentApp.name,
    app: currentApp.app,
    arms: currentApp.arms,
    pids: (currentApp.pids || []).filter((p) => p && (p.pid || p.id)),
    promotions: currentApp.promotions
      .filter((p) => p.number || p.id || p.c)
      .map((p) => {
        const num = String(p.number || '').trim();
        return {
          id: p.id || (num ? `zshi_${num}` : ''),
          number: num,
          name: p.name,
          c: p.c || (num ? `linkpro-fb{zshi_${num}}` : ''),
          deep_link_value: p.deep_link_value || (num ? `home_${num}_0_0_` : ''),
          url: p.url || (num ? `https://www.flickreels.net/app-landing_page/${num}` : ''),
          weight: p.weight,
          channels: p.channels || {},
        };
      }),
    notes: currentApp.notes || '',
  };
  try {
    const out = await api('/api/app-templates', { method: 'POST', body });
    fillCache.clear();
    msg.textContent = '已保存';
    msg.className = 'msg good';
    await loadAppTemplates({ skipRefresh: true });
    currentApp = JSON.parse(JSON.stringify(out.row));
    renderApp(currentApp);
    refreshRunOptions();
  } catch (err) {
    msg.textContent = err.message;
    msg.className = 'msg bad';
  }
}));
$('#app-preview').addEventListener('click', () => withBusy($('#app-preview'), async () => {
  const pre = $('#app-preview-out');
  if (!currentApp) return;
  pre.classList.remove('hidden');
  pre.textContent = '渲染中…';
  try {
    const out = await api(`/api/app-templates/${encodeURIComponent(currentApp.id)}/app-preview`, { method: 'POST', body: {} });
    pre.textContent = (out.arms || []).map((a) => {
      if (a.error) return `【${a.arm}】${a.error}`;
      const hs = Object.entries(a.headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n');
      return `【${a.arm} · 剧集 ${a.promotion || '—'}${a.pid ? ` · PID ${a.pid}` : ''}】\n${a.method} ${a.url}\n${hs}`;
    }).join('\n\n');
  } catch (err) {
    pre.textContent = err.message;
  }
}));

/** Real one-shot send per arm: an unverified arm must be probed before a task
 * relies on it, and a combined probe would hide which arm answered. */
$$('.app-probe').forEach((btn) => btn.addEventListener('click', () => withBusy(btn, async () => {
  const pre = $('#app-preview-out');
  const msg = $('#app-msg');
  if (!currentApp) return;
  const arm = btn.dataset.arm;
  pre.classList.remove('hidden');
  pre.textContent = `试发 ${arm.toUpperCase()} …`;
  msg.textContent = '';
  try {
    const geo = (readGeos()[0] || {}).cc;
    const out = await api(`/api/app-templates/${encodeURIComponent(currentApp.id)}/probe`, {
      method: 'POST',
      body: { arm, geo: geo && geo !== 'ALL' ? geo : undefined },
    });
    const lines = [
      `${out.ok ? '成功' : '失败'} · ${arm.toUpperCase()} · HTTP ${out.httpStatus} · ${out.ms}ms`,
      out.identity ? `身份 ${out.identity.geo} · ${out.identity.platform} · ${out.identity.ip}${out.osFallback ? '（无该外壳，已回落）' : ''}` : '',
      out.problems && out.problems.length ? `问题 ${out.problems.join('; ')}` : '',
      out.request ? `\n${out.request.method} ${out.request.url}` : '',
      out.body ? `\n返回:\n${out.body.slice(0, 1200)}` : '',
    ].filter(Boolean);
    pre.textContent = lines.join('\n');
    msg.textContent = out.ok ? '试发成功（HTTP 200 不等于归因，只说明请求被接受）' : '试发失败，详见下方';
    msg.className = `msg ${out.ok ? 'good' : 'bad'}`;
  } catch (err) {
    pre.textContent = err.message;
    msg.textContent = err.message;
    msg.className = 'msg bad';
  }
})));

let fillTimer = 0;
async function loadFill({ immediate = false } = {}) {
  const box = $('#run-fill');
  const id = $('#run-template').value;
  if (!id || !id.startsWith('app:')) {
    box.innerHTML = '';
    return;
  }
  const app = selectedApp();
  const first = readGeos()[0];
  const cc = first && first.cc !== 'ALL' ? first.cc : null; // `all` previews on a random country
  // Collapsed by default: avoid burning a POST /app-preview on initial page load
  if (!fillOpen) {
    renderAppFillShell(box, app, cc);
    return;
  }
  const cacheKey = `${id}|${cc || ''}`;
  if (fillCache.has(cacheKey)) {
    renderAppFill(box, fillCache.get(cacheKey), cc);
    return;
  }
  const seq = ++fillSeq;
  const runFetch = async () => {
    let data;
    try {
      data = await api(`/api/app-templates/${encodeURIComponent(id.slice(4))}/app-preview`, { method: 'POST', body: { cc } });
      fillCache.set(cacheKey, data);
    } catch (err) {
      if (seq === fillSeq) box.innerHTML = `<p class="hint">${esc(err.message)}</p>`;
      return;
    }
    if (seq !== fillSeq) return; // a newer selection already ran
    renderAppFill(box, data, cc);
  };
  if (immediate) {
    box.innerHTML = '<p class="hint">预览加载中…</p>';
    return runFetch();
  }
  clearTimeout(fillTimer);
  fillTimer = setTimeout(runFetch, 200);
}

function renderAppFillShell(box, app, cc) {
  const armsCount = app ? (app.armList || []).length : 0;
  const head = el('div', 'fill-head');
  head.append(el('b', '', `请求样本预览 · ${app?.name || '应用'}（${armsCount} 个信号臂）`));
  head.append(el('span', 'meta', `样本地区 ${cc || '按密度随机'}`));
  const toggle = el('button', 'mini', '展开预览');
  toggle.type = 'button';
  toggle.addEventListener('click', () => {
    fillOpen = true;
    loadFill({ immediate: true });
  });
  head.append(toggle);
  box.replaceChildren(head);
}

/** App fill: one section per enabled arm, each a real rendered URL. */
function renderAppFill(box, data, cc) {
  const head = el('div', 'fill-head');
  head.append(el('b', '', `应用「${data.app?.name || ''}」· ${(data.arms || []).length} 个信号臂样本`));
  head.append(el('span', 'meta', `样本身份 ${cc || '按密度随机'}`));
  const toggle = el('button', 'mini', fillOpen ? '收起' : '展开预览');
  toggle.type = 'button';
  const body = el('div', `fill-body${fillOpen ? '' : ' hidden'}`);
  toggle.addEventListener('click', () => {
    fillOpen = !body.classList.toggle('hidden');
    toggle.textContent = fillOpen ? '收起' : '展开预览';
  });
  head.append(toggle);
  for (const a of data.arms || []) {
    const sec = el('div', 'arm-section');
    const shell = a.shell ? ` · ${a.shell}${a.osFallback ? '（回落到该国现有外壳）' : ''}` : '';
    sec.append(el('h4', '', `${ARM_TEXT[a.arm] || a.arm}${a.promotion ? ` · 剧集 ${a.promotion}` : ''}${shell}`));
    if (a.error) {
      sec.append(el('p', 'hint', a.error));
    } else {
      sec.append(el('div', 'fill-row is-sub', `${a.method} ${a.url}`));
      const hs = Object.entries(a.headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n');
      if (hs) sec.append(el('pre', 'preview', hs));
    }
    body.append(sec);
  }
  box.replaceChildren(head, body);
}

const readList = (text) => String(text || '').split(',').map((s) => s.trim()).filter(Boolean);

/** `os` is a shell → weight map; the field is `roku:9,tizen:1` text. */
function osText(os) {
  return Object.entries(os || {}).map(([shell, w]) => `${shell}:${w}`).join(',');
}

function readOs(text) {
  const out = {};
  for (const part of String(text || '').split(',')) {
    const [shell, w] = part.split(':');
    const name = String(shell || '').trim().toLowerCase();
    if (!name) continue;
    out[name] = Number(w) > 0 ? Number(w) : 1;
  }
  return out;
}

const tplRows = {
  map: { query: [], headers: [], json: [] },
  clear() {
    for (const k of Object.keys(this.map)) {
      this.map[k].forEach((r) => r.el.remove());
      this.map[k] = [];
    }
  },
  add(kind, key = '', value = '') {
    const wrap = el('div', 'bindrow');
    const k = el('input');
    k.placeholder = kind === 'json' ? '字段路径' : '键';
    k.value = key;
    const v = el('input');
    v.placeholder = '值 / {{字段}}';
    v.value = value;
    // a pid row always comes from the pool; showing the literal pid it used to
    // carry would invite an edit the save path would silently revert
    if (kind === 'query' && String(key).toLowerCase() === 'pid') {
      v.value = '{{promo_pid}}';
      v.title = 'PID 由渠道 PID 池按任务比例抽取；此处固定为 {{promo_pid}}';
      v.readOnly = true;
    }
    const del = el('button', '', '×');
    del.addEventListener('click', () => {
      wrap.remove();
      this.map[kind] = this.map[kind].filter((r) => r.el !== wrap);
    });
    wrap.append(k, v, del);
    const host = $(`#t-${kind}`);
    host.append(wrap);
    const row = { el: wrap, k, v };
    this.map[kind].push(row);
    [k, v].forEach((i) => i.addEventListener('focus', () => (lastFocus = i)));
    return row;
  },
};

$$('[data-add]').forEach((b) => b.addEventListener('click', () => tplRows.add(b.dataset.add)));

$('#tpl-save').addEventListener('click', async () => {
  const msg = $('#tpl-msg');
  if (!currentArmEdit) {
    msg.textContent = '先在应用卡片的某个臂上点「编辑请求」';
    msg.className = 'msg bad';
    return;
  }
  try {
    await saveArmEdit();
  } catch (err) {
    msg.textContent = err.message;
    msg.className = 'msg bad';
  }
});

$('#tpl-preview-btn').addEventListener('click', () => withBusy($('#tpl-preview-btn'), async () => {
  if (!currentArmEdit || !currentApp) return toast('先在应用卡片的某个臂上点「编辑请求」', true);
  const pre = $('#tpl-preview');
  pre.textContent = '渲染中…';
  // preview the *draft* arm, not the stored copy: what the operator is typing
  // is what the URL must show, otherwise the button lies about unsaved edits
  const draft = JSON.parse(JSON.stringify(currentApp));
  const raw = (draft.arms || {})[currentArmEdit.arm];
  if (!raw) return (pre.textContent = '该臂已不存在');
  draft.arms[currentArmEdit.arm] = {
    ...raw,
    method: $('#t-method').value,
    url: $('#t-url').value.trim(),
    query: tplRows.map.query.map((r) => [r.k.value, r.v.value]),
    headers: tplRows.map.headers.map((r) => [r.k.value, r.v.value]),
    bodyType: $('#t-bodytype').value,
    body: $('#t-body').value,
    os: readOs($('#t-os').value),
    successStatus: Number($('#t-status').value) || 200,
    successBody: $('#t-sbody').value,
  };
  try {
    const out = await api(`/api/app-templates/${encodeURIComponent(currentApp.id)}/app-preview`, { method: 'POST', body: { app: draft } });
    const hit = (out.arms || []).find((a) => a.arm === currentArmEdit.arm);
    if (!hit) return (pre.textContent = '该臂当前未启用');
    if (hit.error) return (pre.textContent = hit.error);
    pre.textContent = `${hit.method} ${hit.url}\n\n${Object.entries(hit.headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n')}${hit.body ? `\n\n${hit.body}` : ''}`;
  } catch (err) {
    pre.textContent = err.message;
  }
}));

$('#tpl-probe').addEventListener('click', () => withBusy($('#tpl-probe'), async () => {
  if (!currentArmEdit || !currentApp) return toast('先在应用卡片的某个臂上点「编辑请求」', true);
  const pre = $('#tpl-probe-out');
  pre.textContent = '发送中…';
  try {
    const geo = (readGeos()[0] || {}).cc;
    const pid = (currentApp.pids || [])[0];
    const out = await api(`/api/app-templates/${encodeURIComponent(currentApp.id)}/probe`, {
      method: 'POST',
      body: {
        arm: currentArmEdit.arm,
        geo: geo && geo !== 'ALL' ? geo : undefined,
        pid: pid ? pid.id : undefined,
      },
    });
    pre.textContent = `【${out.ok ? '成功' : '失败'}】HTTP ${out.httpStatus} ${out.ms}ms\n${(out.problems || []).join('; ')}\n\n${String(out.body || '').slice(0, 2000)}`;
  } catch (err) {
    pre.textContent = err.message;
  }
}));

/* ---------------- field drawer ---------------- */

const drawer = {
  fields: [],
  renderFields(filter) {
    const host = $('#field-list');
    if (!meta.fields) {
      host.replaceChildren();
      return;
    }
    const needle = (filter || '').toLowerCase();
    const frag = document.createDocumentFragment();
    for (const f of meta.fields) {
      if (needle && !`${f.key} ${f.header || ''} ${f.sample}`.toLowerCase().includes(needle)) continue;
      const b = el('button', f.header ? 'hdr' : '', f.key);
      b.type = 'button';
      b.title = `${f.sample}${f.header ? `\n头：${f.header}` : ''}`;
      b.addEventListener('click', () => insert(`{{${f.key}}}`));
      frag.append(b);
    }
    host.replaceChildren(frag);
  },
};

function insert(text) {
  const i = lastFocus;
  if (!i) return;
  const s = i.selectionStart ?? i.value.length;
  i.value = i.value.slice(0, s) + text + i.value.slice(s);
  i.selectionStart = i.selectionEnd = s + text.length;
  i.focus();
}

$('#field-search').addEventListener('input', (e) => drawer.renderFields(e.target.value));

/* ================= curves (SignalHub-style editor) ================= */

let curveNodes = []; // current editing buffer: [[h,w,b],...]
let currentCurve = null; // the saved curve being edited, null = unsaved

function applyCurvesData(rows, { skipRefresh = false } = {}) {
  curves = rows || [];
  $('#curve-count').textContent = `${curves.length} 条`;
  const body = $('#curve-tbl tbody');
  const frag = document.createDocumentFragment();
  for (const c of curves) {
    const tr = el('tr');
    const nameTd = el('td');
    nameTd.append(el('span', '', c.name), ' ');
    const spark = el('canvas', 'spark');
    spark.width = 110;
    spark.height = 26;
    drawSpark(spark, c.nodes);
    nameTd.append(spark);
    nameTd.style.cursor = 'pointer';
    nameTd.addEventListener('click', () => editCurve(c));
    const edit = el('button', 'mini', '编辑');
    edit.addEventListener('click', () => editCurve(c));
    const use = el('button', 'mini', '用于任务');
    use.addEventListener('click', () => useCurveForTask(c));
    const del = el('button', 'mini danger', '删');
    del.addEventListener('click', async () => {
      await api(`/api/curves/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
      toast('已删除曲线');
      loadCurves();
    });
    const td = el('td', 'actions-cell');
    td.append(edit, ' ', use, ' ', del);
    tr.append(nameTd, el('td', '', c.tz || '跟随地区'), el('td', '', shapeText(c.nodes)), el('td', '', fmtDate(c.updatedAt)), td);
    frag.append(tr);
  }
  body.replaceChildren(frag);
  if (!skipRefresh) refreshRunOptions();
}

async function loadCurves(opts = {}) {
  const data = await api('/api/curves');
  applyCurvesData(data.rows, opts);
}

function shapeText(nodes) {
  const shares = hourlyShares(nodes);
  const buckets = [[0, 6, '深夜'], [6, 12, '上午'], [12, 18, '下午'], [18, 24, '晚间']];
  return buckets.map(([a, b, label]) => `${label} ${shares.slice(a, b).reduce((x, y) => x + y, 0).toFixed(0)}%`).join(' · ');
}

function drawSpark(canvas, nodes) {
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  const vals = Array.from({ length: 24 }, (_, x) => Math.max(0, curveAt(nodes, x)));
  const max = Math.max(...vals, 0.0001);
  const bw = w / 24;
  // a compact curve sparkline (no bars) — matches the main charts
  ctx.beginPath();
  vals.forEach((v, i) => {
    const x = (i + 0.5) * bw;
    const y = h - 1 - (v / max) * (h - 2);
    if (i) ctx.lineTo(x, y);
    else ctx.moveTo(x, y);
  });
  ctx.strokeStyle = '#4ea1ff';
  ctx.lineWidth = 1.5;
  ctx.lineJoin = 'round';
  ctx.stroke();
}

function editCurve(c) {
  currentCurve = c;
  curveNodes = c.nodes.map((n) => [...n]);
  $('#curve-name').value = c.name;
  $('#curve-tz').value = c.tz || '';
  $('#curve-msg').textContent = '';
  curveSelected = 0;
  drawEditor();
}

function newCurve() {
  currentCurve = null;
  // a plain flat day — the user reworks it in the editor
  curveNodes = [[0, 0.5, 0.5], [24, 0.5, 0.5]];
  $('#curve-name').value = '';
  $('#curve-tz').value = '';
  $('#curve-msg').textContent = '新曲线：拖动节点绘制后保存';
  $('#curve-msg').className = 'msg';
  curveSelected = 0;
  drawEditor();
}

function useCurveForTask(c) {
  const sel = $('#run-curve');
  const opt = [...sel.options].find((o) => o.value === c.id);
  if (!opt) return toast('曲线列表未刷新', true);
  sel.value = c.id;
  switchTab('run');
  refreshCurvePreview();
  toast(`已选择曲线「${c.name}」`);
}

/* edit geometry: canvas maps 0..24 h horizontally and 0..1 vertically. The
 * padding comes from CHART so the editor's drag handles land exactly on the
 * same pixels as the shared renderer's curve. */
const EDIT = { h: 230 };
let curveSelected = 0;
let dragIndex = null;
let editorRaf = 0;
let handleEls = [];

/** Metrics only — never touches canvas size (resizing clears the bitmap). */
function editorMetrics() {
  const canvas = $('#curve-canvas');
  const w = canvas.clientWidth || 600;
  const pad = CHART.pad;
  const plotW = w - pad.l - pad.r;
  const plotH = EDIT.h - pad.t - pad.b;
  return { w, plotW, plotH, x: (hh) => pad.l + (hh / 24) * plotW, y: (v) => pad.t + (1 - v) * plotH };
}

function drawEditorCanvas() {
  if (!curveNodes.length) return;
  const canvas = $('#curve-canvas');
  const { w, x, y } = editorMetrics();
  const dpr = window.devicePixelRatio || 1;
  const needW = Math.round(w * dpr);
  const needH = Math.round(EDIT.h * dpr);
  if (canvas.width !== needW || canvas.height !== needH) {
    canvas.width = needW;
    canvas.height = needH;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const shape = curveShape(curveNodes);
  drawCurveChart(ctx, w, EDIT.h, { shape, mode: 'density', yMax: 1 });
  curveNodes.forEach((n, i) => {
    const px = x(n[0]);
    const py = y(Math.max(0, Math.min(1, n[1])));
    ctx.beginPath();
    ctx.arc(px, py, i === curveSelected ? 6 : 4.5, 0, Math.PI * 2);
    ctx.fillStyle = i === curveSelected ? '#4f9cff' : '#e2e8f0';
    ctx.strokeStyle = '#4f9cff';
    ctx.lineWidth = 2;
    ctx.fill();
    ctx.stroke();
  });
}

function scheduleEditorCanvas() {
  if (editorRaf) return;
  editorRaf = requestAnimationFrame(() => {
    editorRaf = 0;
    drawEditorCanvas();
  });
}

function drawEditor() {
  if (!curveNodes.length) return;
  drawEditorCanvas();
  syncEditorFields({ rebuildHandles: true });
}

function formatHourClock(hh) {
  const h = Math.floor(hh);
  const m = Math.round((hh - h) * 60);
  return `${String(m >= 60 ? h + 1 : h).padStart(2, '0')}:${String(m >= 60 ? 0 : m).padStart(2, '0')}`;
}

function showCurveTooltip(px, py, node) {
  const tip = $('#curve-tooltip');
  if (!tip || !node) return;
  tip.textContent = `${formatHourClock(node[0])} · 权重 ${node[1].toFixed(2)}`;
  tip.style.left = `${px}px`;
  tip.style.top = `${py}px`;
  tip.classList.remove('hidden');
}

function hideCurveTooltip() {
  const tip = $('#curve-tooltip');
  if (tip) tip.classList.add('hidden');
}

function syncEditorFields({ rebuildHandles = true } = {}) {
  const sel = $('#curve-node');
  const nodeFrag = document.createDocumentFragment();
  curveNodes.forEach((n, i) => {
    nodeFrag.append(Object.assign(el('option', '', `${n[0].toFixed(2)} 时`), { value: String(i) }));
  });
  sel.replaceChildren(nodeFrag);
  sel.value = String(Math.min(curveSelected, curveNodes.length - 1));
  const i = Math.min(Math.max(0, curveSelected), curveNodes.length - 1);
  const n = curveNodes[i];
  if (!n) return;
  $('#curve-weight').value = n[1].toFixed(2);
  $('#curve-bend').value = String(n[2]);
  $('#curve-bend').disabled = i === curveNodes.length - 1;

  const { x, y } = editorMetrics();
  if (rebuildHandles) {
    const host = $('#curve-points');
    host.style.height = `${EDIT.h}px`;
    const hFrag = document.createDocumentFragment();
    handleEls = [];
    curveNodes.forEach((nn, idx) => {
      const btn = el('button', 'curve-point');
      btn.type = 'button';
      btn.style.left = `${x(nn[0])}px`;
      btn.style.top = `${y(Math.max(0, Math.min(1, nn[1])))}px`;
      btn.title = `${nn[0].toFixed(2)} 时 · 权重 ${nn[1].toFixed(2)}`;
      if (idx === curveSelected) btn.classList.add('sel');
      btn.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        curveSelected = idx;
        dragIndex = idx;
        btn.setPointerCapture(ev.pointerId);
        handleEls.forEach((b, k) => b.classList.toggle('sel', k === idx));
        const cur = curveNodes[idx];
        showCurveTooltip(x(cur[0]), y(cur[1]), cur);
        drawEditorCanvas();
        $('#curve-node').value = String(idx);
        $('#curve-weight').value = cur[1].toFixed(2);
        $('#curve-bend').value = String(cur[2]);
        $('#curve-bend').disabled = idx === curveNodes.length - 1;
      });
      btn.addEventListener('pointermove', (ev) => {
        if (dragIndex !== idx) return;
        const g = editorMetrics();
        const rect = $('#curve-canvas').getBoundingClientRect();
        const px = ev.clientX - rect.left;
        const py = ev.clientY - rect.top;
        const hh = Math.max(0, Math.min(24, ((px - CHART.pad.l) / g.plotW) * 24));
        const v = Math.max(0, Math.min(1, 1 - (py - CHART.pad.t) / g.plotH));
        const nn2 = curveNodes[idx];
        nn2[1] = +v.toFixed(3);
        if (idx > 0 && idx < curveNodes.length - 1) {
          nn2[0] = +Math.max(curveNodes[idx - 1][0] + 0.01, Math.min(curveNodes[idx + 1][0] - 0.01, hh)).toFixed(2);
        }
        const nx = g.x(nn2[0]);
        const ny = g.y(nn2[1]);
        btn.style.left = `${nx}px`;
        btn.style.top = `${ny}px`;
        btn.title = `${nn2[0].toFixed(2)} 时 · 权重 ${nn2[1].toFixed(2)}`;
        $('#curve-weight').value = nn2[1].toFixed(2);
        showCurveTooltip(nx, ny, nn2);
        scheduleEditorCanvas();
      });
      const stop = () => {
        if (dragIndex === idx) {
          dragIndex = null;
          hideCurveTooltip();
          syncEditorFields({ rebuildHandles: false });
        }
      };
      btn.addEventListener('pointerup', stop);
      btn.addEventListener('pointercancel', stop);
      btn.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        removeNode(idx);
      });
      handleEls.push(btn);
      hFrag.append(btn);
    });
    host.replaceChildren(hFrag);
  }
  const shares = hourlyShares(curveNodes);
  const grid = $('#curve-shares');
  const sFrag = document.createDocumentFragment();
  shares.forEach((s, h) => {
    const cell = el('span');
    cell.innerHTML = `${h}:00 <b>${s.toFixed(1)}%</b>`;
    sFrag.append(cell);
  });
  grid.replaceChildren(sFrag);
}

function removeNode(i) {
  if (i <= 0 || i >= curveNodes.length - 1) return;
  curveNodes.splice(i, 1);
  curveSelected = Math.min(curveSelected, curveNodes.length - 1);
  drawEditor();
}

(function bindEditor() {
  const canvas = $('#curve-canvas');
  canvas.addEventListener('dblclick', (ev) => {
    if (curveNodes.length >= 100) return;
    const g = editorMetrics();
    const rect = canvas.getBoundingClientRect();
    const px = ev.clientX - rect.left;
    const py = ev.clientY - rect.top;
    const hh = ((px - CHART.pad.l) / g.plotW) * 24;
    const v = Math.max(0, Math.min(1, 1 - (py - CHART.pad.t) / g.plotH));
    if (hh <= 0.05 || hh >= 23.95) return;
    if (curveNodes.some((n) => Math.abs(n[0] - hh) < 0.05)) return;
    curveNodes.push([+hh.toFixed(2), +v.toFixed(3), 0.5]);
    curveNodes.sort((a, b) => a[0] - b[0]);
    curveSelected = curveNodes.findIndex((n) => n[0] === +hh.toFixed(2));
    drawEditor();
  });
})();

$('#curve-node').addEventListener('change', (e) => {
  curveSelected = Number(e.target.value) || 0;
  drawEditor();
});
$('#curve-weight').addEventListener('change', (e) => {
  const n = curveNodes[curveSelected];
  if (!n) return;
  n[1] = +Math.max(0, Math.min(1, Number(e.target.value) || 0)).toFixed(3);
  drawEditor();
});
$('#curve-bend').addEventListener('input', (e) => {
  const n = curveNodes[curveSelected];
  if (!n || curveSelected === curveNodes.length - 1) return;
  n[2] = +Number(e.target.value).toFixed(2);
  drawEditor();
});
$('#curve-delnode').addEventListener('click', () => removeNode(curveSelected));

$('#curve-save').addEventListener('click', () => withBusy($('#curve-save'), async () => {
  const msg = $('#curve-msg');
  try {
    const out = await api('/api/curves', {
      method: 'POST',
      body: {
        id: currentCurve ? currentCurve.id : undefined,
        name: $('#curve-name').value || '未命名曲线',
        tz: $('#curve-tz').value || null,
        nodes: curveNodes,
      },
    });
    currentCurve = out.row;
    msg.textContent = '已保存';
    msg.className = 'msg good';
    await loadCurves();
  } catch (err) {
    msg.textContent = err.message;
    msg.className = 'msg bad';
  }
}));

$('#curve-new').addEventListener('click', newCurve);

$('#curve-del').addEventListener('click', async () => {
  if (!currentCurve) return;
  await api(`/api/curves/${encodeURIComponent(currentCurve.id)}`, { method: 'DELETE' });
  toast('已删除曲线');
  newCurve();
  loadCurves();
});

$('#curve-use').addEventListener('click', async () => {
  if (!currentCurve) return toast('先保存曲线再用于任务', true);
  useCurveForTask(currentCurve);
});

$('#curve-refresh').addEventListener('click', () => loadCurves());

/* ---------------- built-in strategy curves ---------------- */

function applyPresetsData(data, { skipRefresh = false } = {}) {
  presets = (data && data.rows) || [];
  $('#preset-src').textContent = `数据源：${(data && data.source) || ''}`;
  const body = $('#preset-tbl tbody');
  const frag = document.createDocumentFragment();
  for (const p of presets) {
    const nameTd = el('td');
    nameTd.append(el('span', '', p.name), ' ');
    const spark = el('canvas', 'spark');
    spark.width = 110;
    spark.height = 26;
    drawSpark(spark, p.curve);
    nameTd.append(spark);
    const use = el('button', 'mini', '用于任务');
    use.addEventListener('click', () => usePresetForTask(p));
    const td = el('td', 'actions-cell');
    td.append(use);
    const tr = el('tr');
    tr.append(nameTd, el('td', '', `${p.tz} · ${p.desc}`), td);
    frag.append(tr);
  }
  body.replaceChildren(frag);
  // keep the run select in step with the fetched catalog
  if (!skipRefresh && $('#run-curve')) refreshRunOptions();
}

async function loadPresets(opts = {}) {
  const data = await api('/api/presets');
  applyPresetsData(data, opts);
}

function usePresetForTask(p) {
  const sel = $('#run-curve');
  const opt = [...sel.options].find((o) => o.value === p.id);
  if (!opt) return toast('内置曲线列表未刷新', true);
  sel.value = p.id;
  switchTab('run');
  refreshCurvePreview();
  toast(`已选择内置曲线「${p.name}」`);
}

/* ================= run (tasks) ================= */

function refreshRunOptions() {
  // signal source: app templates only. The single-arm library is gone; every
  // task names one app, and its arms share the app's drama and pid pools.
  const runSel = $('#run-template');
  const keepRun = runSel.value;
  runSel.innerHTML = '';
  if (appTemplates.length) {
    const g = el('optgroup');
    g.label = '应用模板（CTV/VTA/CTA + 剧集池 + PID 池）';
    for (const a of appTemplates) {
      const tags = (a.armList || []).map((x) => x.toUpperCase()).join('/');
      const pool = `${(a.promotions || []).length} 剧 / ${(a.pids || []).length} PID`;
      g.append(Object.assign(el('option', '', `${a.name} · ${tags || '无臂'} · ${pool}`), { value: `app:${a.id}` }));
    }
    runSel.append(g);
  } else {
    runSel.append(Object.assign(el('option', '', '（还没有应用模板，先去「模板」页新建）'), { value: '' }));
  }
  if (keepRun && [...runSel.options].some((o) => o.value === keepRun)) runSel.value = keepRun;
  renderMixPanel();

  const sel = $('#run-curve');
  const keep = sel.value;
  sel.innerHTML = '';
  sel.append(Object.assign(el('option', '', '内置 · 按当地作息曲线'), { value: 'local' }));
  if (presets.length) {
    const group = el('optgroup');
    group.label = '内置策略 · SignalHub 调研';
    for (const p of presets) group.append(Object.assign(el('option', '', p.name), { value: p.id }));
    sel.append(group);
  }
  for (const c of curves) sel.append(Object.assign(el('option', '', `自定义 · ${c.name}`), { value: c.id }));
  if (keep && [...sel.options].some((o) => o.value === keep)) sel.value = keep;
  refreshCurvePreview();
  loadFill();
}

/** The selected source: an app id (`app:<id>`), or null when no app exists. */
function selectedApp() {
  const v = $('#run-template').value;
  return v.startsWith('app:') ? appTemplates.find((a) => a.id === v.slice(4)) : null;
}

const mixState = {
  arms: {}, // arm → percent
  promos: {}, // promo id → percent (absent = not sent)
  pids: {}, // pid row id → percent (absent = not sent)
  known: new Set(), // pool ids already rendered for this app
  knownPids: new Set(),
  appId: null,
  // rendered inputs per group, so a linked edit updates the other rows in
  // place instead of rebuilding the panel (which would drop keyboard focus)
  inputs: { arms: new Map(), promos: new Map(), pids: new Map() },
};

/** A total line under a mix section. */
function setTotal(id, values) {
  const host = $(id);
  if (!host) return;
  const sum = values.reduce((s, v) => s + v, 0);
  host.textContent = values.length ? `合计 ${sum.toFixed(2)}%` : '';
  host.classList.toggle('warn-hint', values.length > 0 && Math.abs(sum - 100) > 0.005);
}

/** Rebuild the arm + drama + pid mix controls for the selected app. */
function renderMixPanel() {
  const app = selectedApp();
  const box = $('#run-mix');
  if (!box) return;
  if (!app) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  if (mixState.appId !== app.id) {
    mixState.appId = app.id;
    mixState.arms = evenPcts(app.armList || []);
    mixState.promos = poolPcts(app.promotions);
    mixState.pids = poolPcts(app.pids);
    mixState.known = new Set();
    mixState.knownPids = new Set();
  }
  // arms
  const armsHost = $('#run-mix-arms');
  armsHost.innerHTML = '';
  mixState.inputs.arms.clear();
  // Same reconciliation for arms: an app re-saved with another arm enabled must
  // join this task's mix at a real share (the number its input shows), not stay
  // at 0 and silently fire no slots while the panel looks even.
  const armIds = app.armList || [];
  const curArms = Object.values(mixState.arms).filter((v) => v > 0);
  const armAvg = curArms.length ? curArms.reduce((s, v) => s + v, 0) / curArms.length : 100 / Math.max(1, armIds.length);
  for (const arm of armIds) if (mixState.arms[arm] == null) mixState.arms[arm] = armAvg;
  for (const arm of Object.keys(mixState.arms)) if (!armIds.includes(arm)) delete mixState.arms[arm];
  renormalizeGroup(mixState.arms);
  for (const arm of app.armList || []) {
    const prof = (app.armProfiles || []).find((p) => p.arm === arm) || null;
    const lab = el('label', '', `${ARM_TEXT[arm] || arm}${prof && !prof.verified ? '（未实测）' : ''}`);
    lab.title = prof
      ? `${prof.kind === 'ctv' ? '电视设备' : '手机设备'}${prof.xplatform ? ' · 跨平台' : ''}${prof.gaid ? ' · 带 GAID' : ''}${prof.verified ? ' · 已验证配方' : ' · 先在模板页试发确认'}`
      : arm;
    const inp = el('input');
    inp.type = 'number';
    inp.min = '0';
    inp.max = '100';
    inp.step = '0.1';
    // a single-arm app has exactly one legal share: 100%
    const solo = (app.armList || []).length <= 1;
    if (solo) mixState.arms[arm] = 100;
    inp.value = String(mixState.arms[arm] == null ? 0 : mixState.arms[arm]);
    inp.disabled = solo;
    if (solo) inp.title = '只有一个启用的信号臂时它的比例必然是 100%';
    // linked: typing one arm's share immediately recalculates the other arms,
    // so the three always add up to 100 and the number shown is the real share
    inp.addEventListener('input', () => {
      if (solo) return;
      linkedEdit(mixState.arms, arm, inp.value);
      clampInputText(inp);
      syncGroupInputs('arms', mixState.arms, '#run-mix-arm-total', arm);
      updateMixNote(app);
    });
    // commit normalizes the value the operator typed as well
    inp.addEventListener('change', () => {
      if (solo) {
        mixState.arms[arm] = 100;
        return;
      }
      linkedEdit(mixState.arms, arm, inp.value);
      inp.value = String(mixState.arms[arm]);
      syncGroupInputs('arms', mixState.arms, '#run-mix-arm-total');
      updateMixNote(app);
    });
    mixState.inputs.arms.set(arm, inp);
    lab.append(inp, el('span', 'pct', '%'));
    armsHost.append(lab);
  }
  setTotal('#run-mix-arm-total', (app.armList || []).map((a) => mixState.arms[a] || 0));
  renderMixRows(app, 'promos', '#run-mix-pool', app.promotions, (p) => p.name || p.id, (p) => `${p.id} · ${p.c || ''}`);
  renderMixRows(app, 'pids', '#run-mix-pid', app.pids, (p) => p.name || p.pid || p.id, (p) => `${p.pid || p.id}${p.cPrefix ? ` · c 前缀 ${p.cPrefix}` : ''}`);
  updateMixNote(app);
}

/** Drama / pid rows: a checkbox decides "sent at all", the percent input is the
 * share. Both pools reconcile the same way: rows added since the last render
 * join at their pool percentage, ids the app dropped are pruned, and an
 * operator's deliberate exclusion survives a re-render. */
function renderMixRows(app, key, hostSel, rows, nameOf, titleOf) {
  const host = $(hostSel);
  if (!host) return;
  host.innerHTML = '';
  const list = rows || [];
  const known = mixState[key === 'promos' ? 'known' : 'knownPids'];
  const poolIds = new Set(list.map((p) => p.id));
  if (poolIds.size) {
    for (const id of Object.keys(mixState[key])) if (!poolIds.has(id) && known.has(id)) delete mixState[key][id];
    // only rows the pool actually sends join the task, and only once: an
    // operator's later uncheck must survive the next render
    const defaults = poolPcts(list);
    for (const p of list) {
      if (known.has(p.id) || p.id in mixState[key] || !(p.id in defaults)) continue;
      mixState[key][p.id] = defaults[p.id];
    }
  }
  known.clear();
  for (const id of poolIds) known.add(id);
  renormalizeGroup(mixState[key]);
  mixState.inputs[key].clear();
  const totalId = key === 'promos' ? '#run-mix-promo-total' : '#run-mix-pid-total';
  for (const p of list) {
    const row = el('div', 'promo-row');
    const chk = el('input');
    chk.type = 'checkbox';
    chk.checked = mixState[key][p.id] != null;
    const w = el('input');
    w.type = 'number';
    w.min = '0';
    w.max = '100';
    w.step = '0.1';
    // an unchecked row sends nothing, so its share reads 0 — showing the
    // pool's default percent next to an unchecked box invites the "is it 14%
    // or 0%?" question
    w.value = chk.checked && mixState[key][p.id] != null ? String(mixState[key][p.id]) : '0';
    w.disabled = !chk.checked;
    // one sent row means its share is 100 by definition; disabling the box
    // stops the "100? or something else?" ambiguity
    const syncSolo = () => {
      const ids = Object.keys(mixState[key]);
      const lone = ids.length <= 1 && ids.includes(p.id);
      if (lone) {
        mixState[key][p.id] = 100;
        w.value = '100';
      }
      w.disabled = !chk.checked || lone;
      if (!chk.checked) w.title = '未勾选：该项不进入任务';
      else if (lone) w.title = '本组只发送这一项，比例必然是 100%';
      else w.title = '本任务该项的发送占比；改动后其余勾选项按现值吸收差额';
    };
    chk.addEventListener('change', () => {
      if (chk.checked) {
        // re-including a row takes its pool share back from the rows still sent;
        // a row the pool itself leaves at 0% joins at the group's average so a
        // checked box is never 0% (the old "checked but sends nothing" trap).
        // Normalize the whole group rather than editing one row, so the new row
        // gets a real share instead of taking everything from its siblings.
        const cur = Object.values(mixState[key]).filter((v) => v > 0);
        const avg = cur.length ? cur.reduce((s, v) => s + v, 0) / cur.length : 100;
        const own = clampPct(p.weight);
        mixState[key][p.id] = own > 0 ? own : avg;
        const ids = Object.keys(mixState[key]);
        const next = MixMath.normalizeWeights(ids.map((k) => mixState[key][k]));
        ids.forEach((k, i) => (mixState[key][k] = next[i]));
      } else {
        delete mixState[key][p.id];
        // an excluded row must not leave the rest totalling 99%: the rows
        // still sent absorb its share in proportion to their own values
        const rest = Object.keys(mixState[key]);
        if (rest.length) {
          const next = MixMath.normalizeWeights(rest.map((k) => mixState[key][k]));
          rest.forEach((k, n) => (mixState[key][k] = next[n]));
        }
      }
      renderMixPanel();
    });
    // linked like the arm mix: the other checked rows absorb the difference
    w.addEventListener('input', () => {
      if (!chk.checked || w.disabled) return;
      linkedEdit(mixState[key], p.id, w.value);
      clampInputText(w);
      syncGroupInputs(key, mixState[key], totalId, p.id);
      updateMixNote(app);
    });
    w.addEventListener('change', () => {
      if (!chk.checked || w.disabled) return;
      linkedEdit(mixState[key], p.id, w.value);
      w.value = String(mixState[key][p.id]);
      syncGroupInputs(key, mixState[key], totalId);
      updateMixNote(app);
    });
    chk.title = '本任务是否发送该项';
    const name = el('span', 'pname', nameOf(p));
    name.title = titleOf(p);
    row.append(chk, name, w, el('span', 'pct', '%'));
    host.append(row);
    mixState.inputs[key].set(p.id, w);
    syncSolo();
  }
  setTotal(totalId, Object.values(mixState[key]).map((v) => clampPct(v)));
}

/** Ask the server for the exact quota (the same code a task uses), so the
 * preview cannot drift from what will actually fire. A failed request falls
 * back to the local estimate. */
let mixSeq = 0;
let mixTimer = 0;
function updateMixNote(app) {
  const note = $('#run-mix-hint');
  if (!note) return;
  const total = Math.max(1, Number($('#run-count').value) || 0);
  const arms = (app.armList || []).filter((a) => (mixState.arms[a] || 0) > 0);
  const sum = arms.reduce((x, a) => x + (mixState.arms[a] || 0), 0);
  const promos = Object.entries(mixState.promos).filter(([, w]) => w > 0);
  const pids = Object.entries(mixState.pids).filter(([, w]) => w > 0);
  if (!sum) {
    // invalidate any request still in flight, or its answer would overwrite
    // this message a moment later
    mixSeq++;
    if (mixTimer) clearTimeout(mixTimer);
    mixTimer = 0;
    note.textContent = '没有选中的信号臂：任务会用全部已启用臂均分。';
    return;
  }
  const seq = ++mixSeq;
  const share = (pairs) => {
    const ps = pairs.reduce((x, [, w]) => x + w, 0);
    return pairs.map(([id, w]) => `${id.replace(/^zshi_/, '')} ≈ ${Math.floor((w / ps) * total)}`);
  };
  const fallback = () => {
    const dramaText = !(app.promotions || []).length
      ? '剧集池为空，任务无法创建'
      : promos.length ? `剧集 ${share(promos).join(' · ')}` : '沿用剧集池默认比例';
    const pidText = !(app.pids || []).length
      ? 'PID 池为空'
      : pids.length ? `PID ${share(pids).join(' · ')}` : '沿用 PID 池默认比例';
    note.textContent = `共 ${total} 条：${arms.map((a) => `${a.toUpperCase()} ≈ ${Math.floor(((mixState.arms[a] || 0) / sum) * total)}`).join(' · ')}；${dramaText}；${pidText}。`;
  };
  const body = {
    count: total,
    armWeights: Object.fromEntries(arms.map((a) => [a, mixState.arms[a]])),
    promotionMix: promos.length ? Object.fromEntries(promos) : undefined,
    pidMix: pids.length ? Object.fromEntries(pids) : undefined,
  };
  // typing a percentage fires an input event per keystroke; only the last value
  // matters, and each request walks the whole pool. `seq` still guards against
  // a slow answer overwriting a newer note.
  if (mixTimer) clearTimeout(mixTimer);
  mixTimer = setTimeout(() => {
    api(`/api/app-templates/${encodeURIComponent(app.id)}/mix`, { method: 'POST', body })
      .then((out) => {
        if (seq !== mixSeq) return;
        const parts = out.arms.filter((a) => a.planned > 0).map((a) => `${a.arm.toUpperCase()} ${a.planned}`);
        const plist = out.promotions.map((p) => `${p.id.replace(/^zshi_/, '')} ${p.planned}`);
        const pidlist = (out.pids || []).map((p) => `${p.name || p.pid} ${p.planned}`);
        // "no drama picked" is legal only when the pool has rows (its own
        // percentages apply); an empty pool means the task will be refused
        const dramaText = out.promotions.length
          ? promos.length
            ? `剧集 ${plist.join(' · ')}`
            : `未勾选剧集，沿用池内 ${out.promotions.length} 部剧的默认比例`
          : '剧集池为空，任务会被拒绝：先在模板页添加剧集';
        const pidText = (out.pids || []).length
          ? pids.length
            ? `PID ${pidlist.join(' · ')}`
            : `未勾选 PID，沿用池内 ${out.pids.length} 个渠道的默认比例`
          : 'PID 池为空：带 pid 的臂会被拒绝，先在模板页添加渠道 PID';
        note.textContent = `共 ${out.count} 条：${parts.join(' · ') || '未选信号'}；${dramaText}；${pidText}。三组比例联动、各自合计 100%：显示多少就是实际占比（误差 < 1 条），同一槽位重试不换臂/剧集/PID。`;
      })
      .catch(() => {
        if (seq === mixSeq) fallback();
      });
  }, 220);
}

$('#mix-even').addEventListener('click', () => {
  const app = selectedApp();
  if (!app) return;
  const even = evenPcts((app.promotions || []).map((p) => p.id));
  for (const id of Object.keys(even)) mixState.promos[id] = even[id];
  renderMixPanel();
});
/** Put every pool row back into a mix group. A row whose pool weight is 0 joins
 * at the group's average so 全选 really sends it; then the whole group is
 * normalized, keeping all members' relative shares. */
function includeAll(key, rows) {
  const list = rows || [];
  const cur = Object.values(mixState[key]).filter((v) => v > 0);
  const avg = cur.length ? cur.reduce((s, v) => s + v, 0) / cur.length : 100 / Math.max(1, list.length);
  for (const p of list) {
    if (p.id in mixState[key]) continue;
    const own = clampPct(p.weight);
    mixState[key][p.id] = own > 0 ? own : avg;
  }
  const ids = Object.keys(mixState[key]);
  const next = MixMath.normalizeWeights(ids.map((k) => mixState[key][k]));
  ids.forEach((k, i) => (mixState[key][k] = next[i]));
}
$('#mix-all').addEventListener('click', () => {
  const app = selectedApp();
  if (!app) return;
  includeAll('promos', app.promotions);
  renderMixPanel();
});
/** Arm shares: an even split in the fewest clicks. */
$('#mix-arm-even').addEventListener('click', () => {
  const app = selectedApp();
  if (!app) return;
  mixState.arms = evenPcts(app.armList || []);
  renderMixPanel();
});
/** Drama shares: every pool row at its own default percentage (the pool
 * editor's number), so a task reproduces the app's default mix. */
$('#mix-pool-weight').addEventListener('click', () => {
  const app = selectedApp();
  if (!app) return;
  mixState.promos = poolPcts(app.promotions);
  renderMixPanel();
});
$('#mix-pid-even').addEventListener('click', () => {
  const app = selectedApp();
  if (!app) return;
  mixState.pids = evenPcts((app.pids || []).map((p) => p.id));
  renderMixPanel();
});
$('#mix-pid-all').addEventListener('click', () => {
  const app = selectedApp();
  if (!app) return;
  includeAll('pids', app.pids);
  renderMixPanel();
});

let previewSeq = 0;
let previewTimer = 0;
let lastPreviewQuery = '';
let lastPreviewData = null;

function refreshCurvePreview(immediate = false) {
  clearTimeout(previewTimer);
  const run = () => doRefreshCurvePreview();
  if (immediate) return run();
  previewTimer = setTimeout(run, 180);
}

async function doRefreshCurvePreview() {
  const sel = $('#run-curve').value;
  const canvas = $('#run-curve-canvas');
  const note = $('#run-curve-note');
  const days = Number($('#run-days').value) || 0;
  const noisePct = Number($('#run-noise').value) || 0;
  // the same shape list the task will freeze, so the preview and the task's
  // own chart are the same picture (curve on its anchor clock + planned counts)
  const picked = sel === 'local' ? null : presets.find((p) => p.id === sel) || curves.find((c) => c.id === sel);
  const shape = picked ? curveShape(picked.nodes || picked.curve) : null;
  const paint = (bins, expect, now, label) => {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 600;
    const height = 132;
    canvas.width = w * dpr;
    canvas.height = height * dpr;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // put the curve on the count axis: its peak matches the expected peak, so
    // "设定曲线" and "计划每小时" are the same line in count units
    const scale = shape && expect && expect.length ? Math.max(...expect) / Math.max(...shape, 1e-9) : 0;
    drawCurveChart(ctx, w, height, {
      shape,
      scale,
      now,
      series: [
        { values: expect, color: '#9fc3e8', dashed: true },
        { values: bins, color: '#4f9cff', fill: 'rgba(79,156,255,.16)' },
      ],
      mode: 'count',
    });
    note.textContent = label;
    const legend = $('#run-curve-legend');
    legend.innerHTML = shape
      ? '<i class="ln curve"></i>设定曲线 <i class="ln sent"></i>计划每小时 <i class="ln act"></i>散点落位 <i class="ln now"></i>现在'
      : '<i class="ln sent"></i>计划每小时 <i class="ln act"></i>散点落位 <i class="ln now"></i>现在（按当地作息，无单一曲线）';
  };
  if (days <= 0) {
    paint(Array(24).fill(0), Array(24).fill(0), null, '铺开 0 天：尽快发，曲线只用于对照（不铺开）。');
    return;
  }
  const noiseNote = noisePct > 0 ? `；噪声 ±${noisePct}%` : '';
  const seq = ++previewSeq;
  const geos = readGeos().map((g) => `${g.cc}:${g.weight}`).join(',') || 'all';
  const count = Math.min(Number($('#run-count').value) || 240, 20000);
  const q = new URLSearchParams({ geos, count: String(count), days: String(days), noise: String(Math.min(1, noisePct / 100)) });
  if (sel !== 'local' && presets.some((p) => p.id === sel)) q.set('preset', sel);
  else if (sel !== 'local') q.set('curve', sel);
  const qs = q.toString();
  try {
    const data = qs === lastPreviewQuery && lastPreviewData ? lastPreviewData : await api(`/api/schedule?${qs}`);
    if (seq !== previewSeq) return;
    lastPreviewQuery = qs;
    lastPreviewData = data;
    let label;
    if (sel === 'local') label = `按涉入国家当地作息`;
    else if (presets.some((p) => p.id === sel)) label = `内置「${presets.find((p) => p.id === sel).name}」`;
    else label = `自定义「${(curves.find((x) => x.id === sel) || {}).name || sel}」`;
    const perDay = (data.perDay || []).map((d) => d.count);
    // "now" is only meaningful while a plan is live; the preview's clock is
    // the same anchor zone the task will use
    const now = data.nowHour != null ? data.nowHour : data.tz ? nowHourIn(data.tz) : null;
    paint(data.bins, data.expect, now,
      `${label} · ${data.tz} · 铺开 ${data.days} 天 · 每天约 ${perDay.join(' / ') || count} 条${noiseNote}。`);
  } catch (err) {
    if (seq === previewSeq) note.textContent = `预览失败：${err.message}`;
  }
}

/** The curve as 49 dense samples over 0..24 (same math as lib/curve.js). */
function curveShape(nodes) {
  const out = new Array(49);
  for (let i = 0; i <= 48; i++) out[i] = Math.max(0, Math.min(1, curveAt(nodes, (i / 48) * 24)));
  return out;
}

/** Current local hour fraction in `tz` (0..24), for the "now" marker. */
function nowHourIn(tz) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
    }).formatToParts(new Date());
    const o = Object.fromEntries(parts.filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]));
    return (Number(o.hour) % 24) + Number(o.minute) / 60;
  } catch {
    return null;
  }
}

/* ================= charts: one renderer for every curve picture =================
 *
 * The editor, the run-page preview, each live card and the task-detail chart all
 * call `drawCurveChart` with the same data shape:
 *
 *   shape   dense 0..24 samples of the curve the task was set to
 *   series  hourly counts on that same 0..24 clock (plan / actual / fail)
 *   scale   shape × scale = the curve in signals/hour (count mode)
 *   now     where "now" sits on the clock (0..24), or null
 *
 * so a picture can never come from a different binning than the task itself.
 * Both axes are labelled: x = anchor clock 0..24, y = signals/hour (or relative
 * density when a caller only has a shape).
 */
const CHART = { pad: { l: 42, r: 10, t: 20, b: 22 }, yTicks: 4 };

/** Nice y-axis max and step (1/2/2.5/5 × 10^n) for count charts. */
function niceScale(max) {
  const top = Math.max(1, max);
  const pow = 10 ** Math.floor(Math.log10(top));
  for (const m of [1, 2, 2.5, 5, 10]) {
    const step = pow * m;
    if (top / step <= CHART.yTicks) return { max: step * Math.ceil(top / step), step };
  }
  return { max: pow * 10, step: pow * 2.5 };
}

/** Short number for axis labels: 1234 → "1.2k". */
function shortNum(v) {
  const n = Number(v) || 0;
  if (Math.abs(n) >= 1e9) return `${+(n / 1e9).toFixed(1)}G`;
  if (Math.abs(n) >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (Math.abs(n) >= 1e3) return `${+(n / 1e3).toFixed(2).replace(/\.?0+$/, '')}k`;
  return String(Math.round(n * 10) / 10);
}

/**
 * Draw one curve chart, in CSS pixels (caller sets the device transform).
 *
 * `shape` is scaled by `opts.scale` when given, so the curve and the hourly
 * counts share one y-axis. In density mode nothing is scaled and y labels read
 * as percentages of the peak.
 */
function drawCurveChart(ctx, w, h, opts = {}) {
  const { shape, series = [], now = null, scale = 0, mode = 'count', yMax: fixedMax = 0 } = opts;
  ctx.clearRect(0, 0, w, h);
  const padL = CHART.pad.l;
  const padR = CHART.pad.r;
  const padT = CHART.pad.t;
  const padB = CHART.pad.b;
  const plotW = Math.max(1, w - padL - padR);
  const plotH = Math.max(1, h - padT - padB);
  const xOf = (hh) => padL + (Math.max(0, Math.min(24, hh)) / 24) * plotW;

  const counts = [];
  for (const s of series) for (const v of s.values || []) counts.push(Number(v) || 0);
  // `density` is for surfaces with no count series (the curve editor) and for a
  // plan with nothing scheduled yet (0 days): then the curve is the subject and
  // the y axis reads as percentages. A real plan always gets 信号/小时, even in
  // local-hours mode where there is no frozen shape.
  const hasCounts = counts.some((v) => v > 0);
  const density = mode === 'density' || (!hasCounts && !(scale > 0));
  const shapeMax = shape && shape.length ? Math.max(...shape) * (density ? 1 : scale) : 0;
  let yMax;
  if (density) {
    yMax = fixedMax > 0 ? fixedMax : Math.max(0.0001, shapeMax);
  } else {
    yMax = niceScale(fixedMax > 0 ? fixedMax : Math.max(shapeMax, ...counts, 1)).max;
  }
  const yOf = (v) => padT + plotH - (Math.max(0, Math.min(yMax, Number(v) || 0)) / yMax) * plotH;
  const yLabel = density ? (v) => `${Math.round((v / yMax) * 100)}%` : (v) => shortNum(v);

  // horizontal grid + y ticks
  ctx.font = '9px sans-serif';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  for (let i = 0; i <= CHART.yTicks; i++) {
    const frac = i / CHART.yTicks;
    const y = padT + plotH - frac * plotH;
    ctx.strokeStyle = i === 0 ? 'rgba(132,150,168,.42)' : 'rgba(132,150,168,.13)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
    ctx.fillStyle = '#8496a8';
    ctx.fillText(yLabel(frac * yMax), padL - 5, y);
  }

  // vertical grid + x ticks every 3 hours (edge labels align inward so the
  // "00:00" and "24:00" glyphs are never clipped by the plot edge)
  for (let hh = 0; hh <= 24; hh += 3) {
    const x = xOf(hh);
    ctx.strokeStyle = hh % 6 === 0 ? 'rgba(132,150,168,.17)' : 'rgba(132,150,168,.07)';
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, padT + plotH);
    ctx.stroke();
    ctx.fillStyle = '#8496a8';
    ctx.textAlign = hh === 0 ? 'left' : hh === 24 ? 'right' : 'center';
    ctx.fillText(`${String(hh).padStart(2, '0')}:00`, x, padT + plotH + 10);
  }
  ctx.textAlign = 'left';

  // the curve, scaled into count units when a scale is given. In count mode
  // it sits behind the hourly series as a light dashed reference; in density
  // mode (the editor) it is the subject and gets the bright stroke + fill.
  if (shape && shape.length > 1) {
    const k = density ? 1 : scale || 1;
    const seg = shape.length - 1;
    ctx.beginPath();
    for (let i = 0; i <= seg; i++) {
      const x = xOf((i / seg) * 24);
      const y = yOf(shape[i] * k);
      if (i) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    }
    if (density) {
      // area under the curve (soft, so the bars/lines on top stay readable)
      ctx.save();
      ctx.lineTo(xOf(24), padT + plotH);
      ctx.lineTo(xOf(0), padT + plotH);
      ctx.closePath();
      const g = ctx.createLinearGradient(0, padT, 0, padT + plotH);
      g.addColorStop(0, 'rgba(78,161,255,.20)');
      g.addColorStop(1, 'rgba(78,161,255,0)');
      ctx.fillStyle = g;
      ctx.fill();
      ctx.restore();
      // stroke the curve itself (rebuild the path; the fill closed it)
      ctx.beginPath();
      for (let i = 0; i <= seg; i++) {
        const x = xOf((i / seg) * 24);
        const y = yOf(shape[i] * k);
        if (i) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      }
    }
    ctx.strokeStyle = density ? '#4ea1ff' : 'rgba(122,152,184,.75)';
    ctx.lineWidth = density ? 2.2 : 1.2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    if (!density) ctx.setLineDash([]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // hourly series: one point per clock hour, placed at that hour's middle
  for (const s of series) {
    const vals = s.values || [];
    if (!vals.some((v) => Number(v) > 0)) continue;
    if (s.fill) {
      ctx.beginPath();
      ctx.moveTo(xOf(0), padT + plotH);
      for (let i = 0; i < vals.length; i++) ctx.lineTo(xOf(i + 0.5), yOf(vals[i]));
      ctx.lineTo(xOf(vals.length), padT + plotH);
      ctx.closePath();
      const g = ctx.createLinearGradient(0, padT, 0, padT + plotH);
      g.addColorStop(0, s.fill);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.fill();
    }
    ctx.beginPath();
    for (let i = 0; i < vals.length; i++) {
      const x = xOf(i + 0.5);
      const y = yOf(vals[i]);
      if (i) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    }
    ctx.strokeStyle = s.color;
    ctx.lineWidth = s.width || 1.8;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    if (s.dashed) ctx.setLineDash([4, 3]);
    ctx.stroke();
    if (s.dashed) ctx.setLineDash([]);
  }

  // "now" marker: dashed vertical line + a small clock label
  if (now != null && Number.isFinite(Number(now))) {
    const hh = ((Number(now) % 24) + 24) % 24;
    const x = Math.max(padL + 1, Math.min(padL + plotW - 1, xOf(hh)));
    ctx.strokeStyle = 'rgba(240,225,90,.85)';
    ctx.lineWidth = 1.4;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, padT + plotH);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(x, padT, 2.4, 0, Math.PI * 2);
    ctx.fillStyle = '#f0e15a';
    ctx.fill();
    const label = `现在 ${String(Math.floor(hh)).padStart(2, '0')}:${String(Math.round((hh % 1) * 60)).padStart(2, '0')}`;
    ctx.font = '9px sans-serif';
    const tw = ctx.measureText(label).width + 8;
    const tx = Math.max(padL, Math.min(x - tw / 2, padL + plotW - tw));
    ctx.fillStyle = 'rgba(240,225,90,.16)';
    ctx.fillRect(tx, padT + 3, tw, 13);
    ctx.fillStyle = '#f0e15a';
    ctx.textAlign = 'center';
    ctx.fillText(label, tx + tw / 2, padT + 9.5);
  }

  // axis caption (the clock ticks 00:00–24:00 already label the x axis); drawn
  // above the top tick's row so it cannot collide with the peak y label
  ctx.fillStyle = '#6f8296';
  ctx.font = '9px sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(density ? '相对密度' : '信号/小时', 2, 5);
  ctx.textAlign = 'left';
}

/* live tasks: several may run at once, each with its own hour canvas and
 * signal stream */
const liveRuns = new Map(); // id -> { run, stream: [], nextAt }
let renderQueued = false;
const queueRender = () => {
  if (renderQueued) return;
  renderQueued = true;
  // a plain timeout, not rAF: the panel may sit in a background window while a
  // long task runs, and rAF is throttled to nothing there
  setTimeout(() => {
    renderQueued = false;
    try {
      renderLive();
    } catch {
      /* a render slip must not kill the SSE feed */
    }
  }, 150);
};

function upsertLive(run) {
  const entry = liveRuns.get(run.id) || { run: null, stream: [], nextAt: null };
  entry.run = run;
  liveRuns.set(run.id, entry);
  queueRender();
}

function renderLive() {
  const host = $('#live-tasks');
  const ids = [...liveRuns.keys()].filter((id) => isLive(liveRuns.get(id).run.state));
  $('#live-count').textContent = String(ids.length);
  updateLiveBadge(ids.length);
  $('#live-empty').classList.toggle('hidden', ids.length > 0);
  for (const child of [...host.children]) {
    if (!ids.includes(child.dataset.id)) child.remove();
  }
  for (const id of ids) {
    const entry = liveRuns.get(id);
    let card = host.querySelector(`[data-id="${id}"]`);
    if (!card) {
      card = buildLiveCard(id);
      host.append(card);
    }
    updateLiveCard(card, entry);
  }
}

function buildLiveCard(id) {
  const card = el('div', 'live-card');
  card.dataset.id = id;
  const head = el('div', 'row between');
  const title = el('b', '', '');
  head.append(title);
  const actions = el('div', 'row tight');
  const stop = el('button', 'mini', '停止');
  stop.addEventListener('click', async () => {
    await api(`/api/runs/${encodeURIComponent(id)}/stop`, { method: 'POST', body: {} });
    toast('已请求停止');
  });
  const detail = el('button', 'mini', '详情');
  detail.addEventListener('click', () => {
    switchTab('stats');
    openDetail(id);
  });
  actions.append(stop, detail);
  head.append(actions);
  const kpis = el('div', 'kpis small');
  const mk = () => {
    const d = el('div');
    const b = el('b', '', '0');
    d.append(b, el('span', '', ''));
    kpis.append(d);
    return { b, label: d.lastChild };
  };
  // the three headline numbers the operator watches: planned, delivered, failed
  const cells = [
    ['预计发送', '', '#9fc3e8'],
    ['已发送', '#37c98a', '#37c98a'],
    ['发送失败', '#f0a33a', '#f0a33a'],
  ].map(([label, cls, color]) => {
    const c = mk();
    c.label.textContent = label;
    if (color) c.b.style.color = color;
    void cls;
    return c;
  });
  const bar = el('div', 'bar');
  const barInner = el('i');
  bar.append(barInner);
  const legend = el('div', 'chart-legend');
  legend.innerHTML = '<i class="ln curve"></i>设定曲线 <i class="ln sent"></i>计划每小时 <i class="ln act"></i>已发 <i class="ln fail"></i>失败 <i class="ln now"></i>现在';
  const canvas = el('canvas');
  canvas.height = 132;
  const nextLine = el('div', 'meta');
  const nextHint = el('div', 'meta warn');
  const armLine = el('div', 'meta arm-line');
  const stream = el('ul', 'stream');
  card.append(head, kpis, armLine, bar, legend, canvas, nextLine, nextHint, stream);
  card._ui = { title, cells, barInner, canvas, nextLine, nextHint, armLine, stream, meta: null };
  return card;
}

function updateLiveCard(card, entry) {
  const run = entry.run;
  const ui = card._ui;
  const s = run.stats || {};
  const noisePct = Math.round((Number(run.def?.noise) || 0) * 100);
  const days = run.def?.days ?? 0;
  const titleText = `${run.name || run.templateName || run.templateId} · ${geoLabel(run.def)} · ${days > 0 ? `铺开 ${run.days || days} 天` : '尽快发'}${noisePct > 0 ? ` · 噪声 ±${noisePct}%` : ''}`;
  if (ui.title.textContent !== titleText) ui.title.textContent = titleText;
  const done = (s.done || 0) + (s.skipped || 0);
  const total = s.total || 0;
  const failed = (s.failed || 0) + (s.error || 0);
  // cheap numeric guard: writing textContent / width on every 400 ms progress
  // tick forces style+layout work even when nothing changed
  if (ui._sig !== `${total}|${s.sent}|${failed}|${done}`) {
    ui._sig = `${total}|${s.sent}|${failed}|${done}`;
    ui.cells[0].b.textContent = total;
    ui.cells[1].b.textContent = s.sent ?? 0;
    ui.cells[2].b.textContent = failed;
    ui.barInner.style.width = `${(done / Math.max(1, total) * 100).toFixed(1)}%`;
  }
  {
    // one chart source for every surface: the frozen curve shape (or the
    // local-hours plan when the curve mode is local), the planned counts, what
    // landed, what failed, and where "now" sits on the anchor clock
    const timing = run.timing || {};
    const shape = run.curveShape || null;
    const sig = [
      (run.expectBins || []).join(','),
      (run.planBins || []).join(','),
      (run.actualBins || []).join(','),
      (run.failBins || []).join(','),
      timing.nowHour == null ? '' : timing.nowHour,
      shape ? shape.length : 0,
    ].join('|');
    if (ui._chartSig !== sig) {
      ui._chartSig = sig;
      const dpr = window.devicePixelRatio || 1;
      const w = ui.canvas.clientWidth || 600;
      const height = 132;
      ui.canvas.width = w * dpr;
      ui.canvas.height = height * dpr;
      const ctx = ui.canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const expect = run.expectBins || [];
      const scale = shape && expect.length ? Math.max(...expect) / Math.max(...shape, 1e-9) : 0;
      drawCurveChart(ctx, w, height, {
        shape,
        scale,
        now: timing.nowHour,
        series: [
          { values: expect, color: '#9fc3e8', dashed: true },
          { values: run.actualBins || [], color: '#4ea1ff', fill: 'rgba(78,161,255,.16)' },
          { values: run.failBins || [], color: '#f0a33a' },
        ],
        mode: 'count',
      });
    }
  }
  const next = entry.nextAt || run.nextAt;
  const nextText = next
    ? `下一条信号 ${hhmm(next)}（按当地曲线等待）`
    : (isLive(run.state) ? '等待排程…' : '');
  if (ui.nextLine.textContent !== nextText) ui.nextLine.textContent = nextText;
  // catch-up status: a late slot is never skipped, it is sent as soon as a
  // worker frees — say so, with the backlog it is working through
  const timing = run.timing || {};
  const lateSec = Math.round((Number(timing.lateMaxMs) || 0) / 1000);
  let hint = '';
  if (isLive(run.state)) {
    if (timing.backlog > 0) {
      hint = `追赶中：还有 ${timing.backlog} 条已到点、正在按并发逐条发出${timing.late ? `（已延迟发出 ${timing.late} 条，最长 ${lateSec} 秒）` : ''}`;
    } else if (timing.late > 0) {
      hint = `已延迟发出 ${timing.late} 条到点信号（最长延迟 ${lateSec} 秒），发送量不减少`;
    }
  }
  // failures that exhausted retries leave a real gap in delivered volume — say
  // so here instead of letting 已发 quietly stop short of 预计. Attempt-level
  // failures are not the gap: landed make-ups close it again.
  const dl = run.delivery || {};
  const shortfall = Number(dl.shortfall) || 0;
  if (shortfall > 0) {
    const gap = `失败 ${shortfall} 条（不重试、不补发）`;
    hint = hint ? `${hint}；${gap}` : gap;
  }
  if (ui.nextHint) {
    if (ui.nextHint.textContent !== hint) ui.nextHint.textContent = hint;
    ui.nextHint.classList.toggle('hidden', !hint);
  }
  // per-arm counts on an app task (skip the DOM when no arm data arrived)
  if (ui.armLine) {
    const live = Array.isArray(run.arms) ? run.arms : [];
    const armText = live.length > 1
      ? live.filter((a) => a.planned > 0).map((a) => `${a.arm.toUpperCase()} ${a.sent}/${a.planned}${a.failed || a.error ? `（失败 ${a.failed + a.error}）` : ''}`).join(' · ')
      : '';
    if (ui.armLine.textContent !== armText) ui.armLine.textContent = armText;
  }
  // stream: newest first. Prepend only fresh head items and trim tail without rebuilding.
  const want = entry.stream;
  if (ui.stream._n !== want.length || ui.stream._first !== want[0]) {
    const idx = ui.stream._first ? want.indexOf(ui.stream._first) : -1;
    if (idx > 0 && ui.stream.lastElementChild) {
      const frag = document.createDocumentFragment();
      for (let k = 0; k < idx; k++) frag.append(streamRow(want[k]));
      ui.stream.prepend(frag);
      while (ui.stream.children.length > want.length) ui.stream.lastElementChild.remove();
    } else if (idx !== 0 || ui.stream.children.length !== want.length) {
      const frag = document.createDocumentFragment();
      for (const item of want) frag.append(streamRow(item));
      ui.stream.replaceChildren(frag);
    }
    ui.stream._n = want.length;
    ui.stream._first = want[0];
  }
}

/** One row in a live task's signal stream. */
function streamRow(item) {
  const li = el('li');
  const cls = item.status === 'sent' ? 'ok' : item.status === 'failed' ? 'fail' : 'err';
  li.append(el('span', 't', item.at || ''), el('span', cls, STATUS_TEXT[item.status] || item.status), el('span', '', `#${item.slot}`), el('span', '', item.geo || ''));
  if (item.arm) li.append(el('span', 'dimtag', String(item.arm).toUpperCase()));
  if (item.promotion) li.append(el('span', 'dimtag', String(item.promotion).replace(/^zshi_/, '')));
  if (item.localHour != null) li.append(el('span', '', `当地 ${String(item.localHour).padStart(2, '0')}:00`));
  if (item.persisted === false) li.append(el('span', 'dimtag', '未落盘'));
  if (item.problems && item.problems.length) li.append(el('span', 'err', item.problems[0]));
  return li;
}

/** Action buttons for a task row / detail panel: stop, resume (从停止处继续),
 * rerun (按原参数重来). Resume is only for a stopped task whose remaining
 * slots are still in this session; rerun works for any non-live task. */
function runMiniButtons(r) {
  const id = encodeURIComponent(r.id);
  const stop = el('button', 'mini', '停止');
  stop.disabled = !isLive(r.state);
  stop.title = '停止任务：未发出的槽位保留，可稍后「继续」';
  stop.addEventListener('click', async () => {
    try {
      await api(`/api/runs/${id}/stop`, { method: 'POST', body: {} });
      toast('已请求停止');
    } catch (err) {
      toast(err.message, true);
    }
  });
  const resume = el('button', 'mini', '继续');
  resume.disabled = !r.resumable;
  resume.title = r.resumable
    ? '从停止处继续发送剩余信号（已完成的不会重发）'
    : '该任务无法原地继续（服务重启过或已无剩余槽位）；可用「重来」重新发起';
  resume.addEventListener('click', async () => {
    try {
      const out = await api(`/api/runs/${id}/resume`, { method: 'POST', body: {} });
      upsertLive(out.run);
      toast('已继续');
      loadRuns();
    } catch (err) {
      toast(err.message, true);
    }
  });
  const rerun = el('button', 'mini', '重来');
  rerun.disabled = isLive(r.state);
  rerun.title = '按原参数（模板、地区、数量、曲线、记录模式）发起一条新任务';
  rerun.addEventListener('click', async () => {
    try {
      const out = await api(`/api/runs/${id}/rerun`, { method: 'POST', body: {} });
      upsertLive(out.run);
      toast(`已重来：${out.run.id}`);
      loadRuns();
    } catch (err) {
      toast(err.message, true);
    }
  });
  return [stop, resume, rerun];
}

let lastRuns = [];
let lastRunsSig = '';
let lastStatsSig = '';

const runsSignature = (rows) => JSON.stringify((rows || []).map((r) => [r.id, r.state, r.stats.done, r.stats.sent, r.stats.failed, r.stats.error, r.resumable, r.stats.total]));

function stateBadge(state) {
  const s = state || 'unknown';
  return el('span', `state-badge st-${s}`, STATE_TEXT[s] || s);
}

function filterRunsList(rows, searchVal, stateVal) {
  const q = String(searchVal || '').trim().toLowerCase();
  const st = String(stateVal || '');
  return (rows || []).filter((r) => {
    if (st === 'live' && !isLive(r.state)) return false;
    if (st && st !== 'live' && r.state !== st) return false;
    if (!q) return true;
    const hay = `${r.id} ${r.name || ''} ${r.templateName || ''} ${geoLabel(r.def)}`.toLowerCase();
    return hay.includes(q);
  });
}

async function loadRuns() {
  const data = await api('/api/runs?brief=1&limit=200');
  lastRuns = data.rows || [];
  const sig = runsSignature(lastRuns);
  if (sig === lastRunsSig) {
    syncLiveFromRows(lastRuns);
    return;
  }
  lastRunsSig = sig;
  renderRunsTable(lastRuns);
  if ($('#tab-stats').classList.contains('on')) renderStatsTable(lastRuns);
}

/** Refresh live-card state from a fresh snapshot without touching the table. */
function syncLiveFromRows(rows) {
  const known = new Set(rows.map((r) => r.id));
  for (const id of [...liveRuns.keys()]) if (!known.has(id)) liveRuns.delete(id);
  for (const r of rows) {
    const en = liveRuns.get(r.id);
    if (en) en.run = { ...en.run, ...r };
    else if (isLive(r.state)) upsertLive(r);
  }
  queueRender();
}

/** Render the "全部任务" table from a run snapshot. */
function renderRunsTable(rows) {
  const body = $('#runs-tbl tbody');
  const filtered = filterRunsList(rows, $('#runs-search')?.value, $('#runs-state-filter')?.value);
  $('#runs-count').textContent = `${filtered.length}${filtered.length !== rows.length ? `/${rows.length}` : ''} 条`;
  const shown = filtered.slice(0, runsLimitShown);
  const frag = document.createDocumentFragment();
  if (!shown.length) {
    const tr = el('tr');
    const td = el('td', 'hint', rows.length ? '没有匹配的任务' : '暂无任务记录');
    td.colSpan = 8;
    tr.append(td);
    frag.append(tr);
  }
  for (const r of shown) {
    const tr = el('tr');
    const name = r.name || r.templateName || r.templateId;
    const done = (r.stats.done || 0) + (r.stats.skipped || 0);
    const total = Math.max(1, r.stats.total || 0);
    const progPct = Math.min(100, Math.round((done / total) * 100));
    const progTd = el('td', 'prog-cell');
    const progTxt = el('div', 'prog-text', `${done}/${r.stats.total}`);
    const miniBar = el('div', 'mini-bar');
    const barFill = el('i');
    barFill.style.width = `${progPct}%`;
    miniBar.append(barFill);
    progTd.append(progTxt, miniBar);

    const sfTd = el('td');
    const okSpan = el('span', 's-ok', String(r.stats.sent));
    const failSpan = el('span', 's-fail', String(r.stats.failed + r.stats.error));
    sfTd.append(okSpan, ' / ', failSpan);

    const stTd = el('td');
    stTd.append(stateBadge(r.state));

    const detail = el('button', 'mini', '详情');
    detail.addEventListener('click', () => {
      switchTab('stats');
      openDetail(r.id);
    });
    const td = el('td', 'actions-cell');
    td.append(detail, ' ', ...runMiniButtons(r));
    tr.append(
      el('td', '', fmtTime(r.startedAt)),
      el('td', '', name),
      el('td', '', r.templateName || r.templateId),
      el('td', '', geoLabel(r.def)),
      progTd,
      sfTd,
      stTd,
      td,
    );
    frag.append(tr);
  }
  body.replaceChildren(frag);
  const moreBtn = $('#runs-more');
  if (moreBtn) {
    const left = filtered.length - shown.length;
    moreBtn.classList.toggle('hidden', left <= 0);
    if (left > 0) moreBtn.textContent = `显示更多（还有 ${left} 条）`;
  }
  syncLiveFromRows(rows);
}

$('#run-start').addEventListener('click', () => withBusy($('#run-start'), async () => {
  const curveSel = $('#run-curve').value;
  let curve;
  if (curveSel === 'local') {
    curve = { mode: 'local' };
  } else if (presets.some((p) => p.id === curveSel)) {
    curve = { mode: 'preset', id: curveSel };
  } else {
    const c = curves.find((x) => x.id === curveSel);
    if (!c) return toast('所选曲线不存在', true);
    curve = { mode: 'custom', name: c.name, tz: c.tz, nodes: c.nodes };
  }
  try {
    const app = selectedApp();
    if (!app) return toast('先选一个应用模板（没有就去「模板」页新建）', true);
    const promoWeights = Object.fromEntries(Object.entries(mixState.promos).filter(([, w]) => w > 0));
    const pidWeights = Object.fromEntries(Object.entries(mixState.pids).filter(([, w]) => w > 0));
    const body = {
      name: $('#run-name').value,
      appTemplateId: app.id,
      armWeights: Object.fromEntries((app.armList || []).map((a) => [a, mixState.arms[a] || 0])),
      promotionMix: Object.keys(promoWeights).length ? promoWeights : undefined,
      pidMix: Object.keys(pidWeights).length ? pidWeights : undefined,
      geoList: readGeos().map((g) => g.cc),
      geoWeights: readGeos().map((g) => g.weight),
      count: Number($('#run-count').value),
      concurrency: Number($('#run-conc').value),
      days: Number($('#run-days').value) || 0,
      noise: Math.min(1, Math.max(0, (Number($('#run-noise').value) || 0) / 100)),
      curve,
    };
    const out = await api('/api/runs', { method: 'POST', body });
    upsertLive(out.run);
    $('#run-current').textContent = `已创建任务 ${out.run.id} · ${out.run.templateName} · 共 ${out.run.stats.total} 条`;
    toast('任务已开始');
    loadRuns();
  } catch (err) {
    toast(err.message, true);
  }
}));

$('#run-template').addEventListener('change', () => {
  renderMixPanel();
  loadFill();
});
$('#run-count').addEventListener('input', () => {
  const app = selectedApp();
  if (app) updateMixNote(app);
});
$('#run-geo').addEventListener('change', () => addGeo($('#run-geo').value));
$('#run-geos').addEventListener('change', () => {
  syncGeoPicker();
  syncQuickChips();
  loadFill();
  refreshCurvePreview();
});
['#run-count', '#run-days', '#run-noise'].forEach((sel) => $(sel).addEventListener('change', () => {
  syncQuickChips();
  refreshCurvePreview();
}));
$('#run-curve').addEventListener('change', () => refreshCurvePreview(true));

function syncQuickChips() {
  const curGeo = $('#run-geos').value.trim();
  $$('#geo-quick .chip').forEach((b) => b.classList.toggle('on', b.dataset.geo === curGeo));
  const curCnt = String(Number($('#run-count').value) || '');
  $$('#count-quick .chip').forEach((b) => b.classList.toggle('on', b.dataset.count === curCnt));
}
$$('#geo-quick .chip').forEach((b) => b.addEventListener('click', () => {
  addGeo(b.dataset.geo);
  syncQuickChips();
}));
$$('#count-quick .chip').forEach((b) => b.addEventListener('click', () => {
  const inp = $('#run-count');
  const max = Number(inp.max) || Infinity;
  inp.value = String(Math.min(max, Number(b.dataset.count) || 240));
  syncQuickChips();
  const app = selectedApp();
  if (app) updateMixNote(app);
  refreshCurvePreview(true);
}));
syncQuickChips();

$('#runs-search').addEventListener('input', () => renderRunsTable(lastRuns));
$('#runs-state-filter').addEventListener('change', () => renderRunsTable(lastRuns));
$('#runs-more').addEventListener('click', () => {
  runsLimitShown += 40;
  renderRunsTable(lastRuns);
});

/* ================= stats: per-task ================= */

async function loadStatsTable() {
  const data = await api('/api/runs?brief=1&limit=200');
  lastRuns = data.rows || [];
  renderStatsTable(lastRuns, true);
}

/** Render the stats table from a run snapshot (reuses the run page's fetch).
 * A signature guard keeps the 4 s poll from rebuilding identical rows. */
function renderStatsTable(rows, force = false) {
  const searchVal = $('#st-search')?.value || '';
  const stateVal = $('#st-state-filter')?.value || '';
  const sig = `${runsSignature(rows)}|${searchVal}|${stateVal}|${detailId || ''}`;
  if (!force && sig === lastStatsSig) {
    syncDetailButtons(rows);
    return;
  }
  lastStatsSig = sig;
  const body = $('#st-task-tbl tbody');
  const filtered = filterRunsList(rows, searchVal, stateVal);
  $('#st-count').textContent = `${filtered.length}${filtered.length !== rows.length ? `/${rows.length}` : ''} 条`;
  $('#st-empty').classList.toggle('hidden', rows.length > 0);
  const frag = document.createDocumentFragment();
  if (rows.length > 0 && !filtered.length) {
    const tr = el('tr');
    const td = el('td', 'hint', '没有匹配的任务');
    td.colSpan = 10;
    tr.append(td);
    frag.append(tr);
  }
  for (const r of filtered) {
    const done = r.stats.done + r.stats.skipped;
    const tr = el('tr');
    if (detailId && r.id === detailId) tr.classList.add('is-selected');
    const name = r.name || r.templateName || r.templateId;
    const src = el('td');
    src.append(el('div', '', r.templateName || r.templateId));
    if (Array.isArray(r.arms) && r.arms.length > 1) {
      src.append(el('div', 'meta', r.arms.map((a) => `${String(a.arm).toUpperCase()} ${a.planned}`).join(' · ')));
    }
    const stTd = el('td');
    stTd.append(stateBadge(r.state));
    tr.append(
      el('td', '', fmtTime(r.startedAt)),
      el('td', '', name),
      src,
      el('td', '', `${done}/${r.stats.total}`),
      el('td', 'num s-ok', String(r.stats.sent)),
      el('td', 'num s-fail', String(r.stats.failed)),
      el('td', 'num s-err', String(r.stats.error)),
      el('td', 'num', pct(r.stats.sent, done)),
      stTd,
    );
    const btn = el('button', 'mini', '详情');
    btn.addEventListener('click', () => openDetail(r.id));
    const td = el('td', 'actions-cell');
    td.append(btn, ' ', ...runMiniButtons(r));
    tr.append(td);
    tr.dataset.run = r.id;
    frag.append(tr);
  }
  body.replaceChildren(frag);
  if (detailId) syncDetailButtons(rows);
}

$('#st-search').addEventListener('input', () => renderStatsTable(lastRuns, true));
$('#st-state-filter').addEventListener('change', () => renderStatsTable(lastRuns, true));

/** Keep the detail pane's action buttons in step with the task's state. */
function syncDetailButtons(rows) {
  const me = rows.find((r) => r.id === detailId);
  if (!me) return;
  $('#dt-stop').disabled = !isLive(me.state);
  const rs = $('#dt-resume');
  if (rs) {
    rs.disabled = !me.resumable;
    rs.title = me.resumable ? '从停止处继续发送剩余信号' : '没有可继续的剩余槽位';
  }
  const rr = $('#dt-rerun');
  if (rr) rr.disabled = isLive(me.state);
}

$('#st-refresh').addEventListener('click', loadStatsTable);
$('#sys-refresh').addEventListener('click', loadSystem);
$('#sys-rps-input').addEventListener('input', (e) => { e.target.dataset.dirty = '1'; });
$('#sys-rps-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#sys-rps-save').click(); });
$('#sys-rps-save').addEventListener('click', () => withBusy($('#sys-rps-save'), async () => {
  const inp = $('#sys-rps-input');
  const val = Number(inp.value);
  if (!Number.isFinite(val) || val < 0 || val > 5000) {
    return toast('全局 RPS 必须在 0–5000 之间（0 表示不限速）', true);
  }
  try {
    const out = await api('/api/system/rps', { method: 'POST', body: { maxGlobalRps: val } });
    delete inp.dataset.dirty;
    inp.value = String(out.maxGlobalRps);
    toast(out.maxGlobalRps > 0 ? `全局限速已调至 ${out.maxGlobalRps} RPS` : '已关闭全局 RPS 限速');
    loadSystem();
  } catch (err) {
    toast(err.message, true);
  }
}));

async function openDetail(id) {
  detailId = id;
  detailOffset = 0;
  $('#task-detail').classList.remove('hidden');
  $('#dt-status').value = '';
  $('#dt-log-detail').classList.add('hidden');
  $('#dt-log-inspector').classList.add('hidden');
  if (lastRuns.length) renderStatsTable(lastRuns, true);
  $('#task-detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
  await refreshDetail(true);
}

$('#dt-close').addEventListener('click', () => {
  detailId = null;
  detailRun = null;
  $('#task-detail').classList.add('hidden');
  if (lastRuns.length) renderStatsTable(lastRuns, true);
});

$('#dt-log-close').addEventListener('click', () => {
  $('#dt-log-inspector').classList.add('hidden');
  $('#dt-log-detail').classList.add('hidden');
  $$('#dt-log-tbl tbody tr.is-selected').forEach((tr) => tr.classList.remove('is-selected'));
});

$('#dt-log-copy').addEventListener('click', async () => {
  const text = $('#dt-log-detail').textContent || '';
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制明细详情');
  } catch {
    toast('复制失败，请手动选择', true);
  }
});

$('#dt-refresh').addEventListener('click', () => refreshDetail(false));
$('#dt-status').addEventListener('change', () => refreshDetail(true));
$('#dt-more').addEventListener('click', () => refreshDetail(false, true));

$('#dt-stop').addEventListener('click', async () => {
  if (!detailId) return;
  await api(`/api/runs/${encodeURIComponent(detailId)}/stop`, { method: 'POST', body: {} });
  toast('已请求停止');
  refreshDetail(true);
});

$('#dt-resume').addEventListener('click', async () => {
  if (!detailId) return;
  try {
    const out = await api(`/api/runs/${encodeURIComponent(detailId)}/resume`, { method: 'POST', body: {} });
    upsertLive(out.run);
    toast('已继续');
    refreshDetail(true);
    loadRuns();
  } catch (err) {
    toast(err.message, true);
  }
});

$('#dt-rerun').addEventListener('click', async () => {
  if (!detailId) return;
  try {
    const out = await api(`/api/runs/${encodeURIComponent(detailId)}/rerun`, { method: 'POST', body: {} });
    upsertLive(out.run);
    toast(`已重来：${out.run.id}`);
    refreshDetail(true);
    loadRuns();
  } catch (err) {
    toast(err.message, true);
  }
});

$('#dt-clear').addEventListener('click', async () => {
  if (!detailId) return;
  if (!confirm('清空该任务的全部明细行（以及由明细派生的统计）。任务进度计数保留，此操作不可撤销。')) return;
  const out = await api(`/api/runs/${encodeURIComponent(detailId)}/ledger`, { method: 'DELETE' });
  toast(`已删除 ${out.removed} 条明细`);
  refreshDetail(true);
});

$('#dt-del').addEventListener('click', async () => {
  if (!detailId) return;
  if (!confirm('删除该任务及其全部明细？此操作不可撤销。')) return;
  try {
    await api(`/api/runs/${encodeURIComponent(detailId)}`, { method: 'DELETE' });
    toast('已删除任务');
    detailId = null;
    $('#task-detail').classList.add('hidden');
    loadStatsTable();
    loadRuns();
  } catch (err) {
    toast(err.message, true);
  }
});

async function refreshDetail(reset, more = false) {
  if (!detailId) return;
  const reqId = detailId;
  const seq = ++detailSeq;
  if (reset) {
    detailOffset = 0;
    $('#dt-log-detail').classList.add('hidden');
    $('#dt-log-inspector').classList.add('hidden');
  }
  const tbody = $('#dt-log-tbl tbody');
  const shownBefore = more ? tbody.children.length : 0;
  const status = $('#dt-status').value;
  const limit = more ? 100 : Math.max(100, tbody.children.length || 100);
  const data = await api(`/api/runs/${encodeURIComponent(reqId)}?status=${status}&offset=${shownBefore}&limit=${limit}`);
  if (seq !== detailSeq || detailId !== reqId) return;
  const run = data.run;
  const sum = data.summary;
  $('#dt-title').textContent = `任务详情 · ${run.name || run.templateName || run.id}`;
  // action buttons mirror this task's state: stop while live; resume only when
  // the remaining slots are still in this session; rerun when not live
  $('#dt-stop').disabled = !isLive(run.state);
  $('#dt-resume').disabled = !run.resumable;
  $('#dt-resume').title = run.resumable ? '从停止处继续发送剩余信号（已完成的不重发）' : '没有可继续的剩余槽位';
  $('#dt-rerun').disabled = isLive(run.state);
  const s = run.stats || {};
  $('#dt-total').textContent = s.total ?? 0;
  $('#dt-ok').textContent = sum.ok;
  $('#dt-fail').textContent = sum.fail + sum.err;
  $('#dt-err').textContent = sum.err;
  $('#dt-rate').textContent = sum.total ? `${sum.rate}%` : '—';
  $('#dt-lat').textContent = `${sum.latency.avg}ms`;
  const done = (run.stats?.done || 0) + (run.stats?.skipped || 0);
  $('#dt-progress').textContent = `${done}/${run.stats?.total ?? '—'}`;
  const curveName = run.curve?.mode === 'custom'
    ? `自定义「${run.curve.name}」${run.curve.tz ? ` @${run.curve.tz}` : ''}`
    : run.curve?.mode === 'preset'
      ? `内置「${run.curve.name}」`
      : '按当地作息';
  const noisePct = Math.round((Number(run.def?.noise) || 0) * 100);
  const days = run.def?.days ?? 0;
  const cap = data.taskRows > 0 ? `${data.taskRows} 行` : '不限';
  $('#dt-meta').textContent = [
    `任务 ${run.id}`,
    run.app ? `应用 ${run.app.name || run.app.id}` : null,
    `模板 ${run.templateName || run.templateId}`,
    `地区 ${geoLabel(run.def)}`,
    `曲线 ${curveName}`,
    noisePct > 0 ? `噪声 ±${noisePct}%` : '',
    days > 0 ? `铺开 ${run.days || days} 天（${run.tz || 'UTC'}）` : '尽快发',
    `明细落盘 ${data.persisted}/${cap}${data.diskOk ? '' : '（磁盘余量不足，已暂停落盘）'}`,
    data.systemLoad
      ? `全局并发 ${data.systemLoad.inflight}/${data.systemLoad.budget}${data.systemLoad.level < 1 ? `（内存保护 ${Math.round(data.systemLoad.level * 100)}%）` : ''}`
      : '',
    `开始 ${fmtDate(run.startedAt)}`,
    run.endedAt ? `结束 ${fmtDate(run.endedAt)}` : '',
    `明细范围 ${data.ledger.scope === 'session' ? '本会话（运行中）' : data.ledger.scope === 'merged' ? '本会话+重启前磁盘' : '磁盘全量'}`,
  ].filter(Boolean).join(' · ');
  const rangeNote = days > 0 && run.rangeStart && run.rangeEnd
    ? `计划区间 ${fmtDate(run.rangeStart)} → ${fmtDate(run.rangeEnd)}`
    : '';
  const timing = run.timing || {};
  const lateSec = Math.round((Number(timing.lateMaxMs) || 0) / 1000);
  // Delivery accounting: `stats.failed` counts *attempts* (a retry that later
  // succeeds still adds one), so it overstates the gap. `delivery.shortfall`
  // is planned volume minus delivered volume, with landed make-ups subtracted.
  const dl = run.delivery || {};
  const shortfall = Number(dl.shortfall) || 0;
  const gapNote = shortfall > 0
    ? `失败 ${shortfall} 条（不重试、不补发）`
    : '';
  const catchUp = timing.backlog > 0
    ? `追赶中：${timing.backlog} 条已到点待发${timing.late ? `（已延迟 ${timing.late} 条，最长 ${lateSec} 秒）` : ''}`
    : timing.late > 0
      ? `到点信号全部发出（${timing.late} 条延迟发出，最长 ${lateSec} 秒，未跳过）`
      : '';
  $('#dt-plan-meta').textContent = [
    rangeNote,
    run.perDay && run.perDay.length ? `每天 ${run.perDay.map((d) => d.count).join(' / ')} 条` : '',
    catchUp,
    gapNote,
  ].filter(Boolean).join(' · ');
  $('#dt-plan-meta').classList.toggle('warn', Boolean(gapNote));
  drawTaskCurve($('#dt-curve'), run, 150);
  detailRun = run;
  fillGeoTable('#dt-geo', sum.byGeo);
  fillArmTable(run, sum.byArm || {});
  fillPromoTable(run, sum.byPromotion || {});
  fillPidTable(run, sum.byPid || {});

  const frag = document.createDocumentFragment();
  for (const r of data.ledger.rows) {
    const tr = el('tr');
    tr.append(
      el('td', '', fmtTime(r.ts)),
      el('td', r.status === 'sent' ? 's-ok' : r.status === 'failed' ? 's-fail' : 's-err', STATUS_TEXT[r.status] || r.status),
      el('td', '', r.arm ? String(r.arm).toUpperCase() : '—'),
      el('td', '', r.promotion ? String(r.promotion).replace(/^zshi_/, '') : '—'),
      el('td', 'mono', r.pid ? String(r.pid).replace(/^Social_/, '') : '—'),
      el('td', '', r.geo || '—'),
      el('td', '', r.localHour != null ? `${String(r.localHour).padStart(2, '0')}:00` : '—'),
      el('td', '', r.platform || '—'),
      el('td', '', r.ip || '—'),
      el('td', 'num', String(r.httpStatus ?? '—')),
      el('td', r.cacheState === 'error' ? 's-fail' : '', r.cacheState || '—'),
      el('td', 'num', r.ms != null ? `${r.ms}ms` : '—'),
      el('td', '', (r.body || '').slice(0, 40)),
    );
    tr.addEventListener('click', () => {
      $$('#dt-log-tbl tbody tr.is-selected').forEach((row) => row.classList.remove('is-selected'));
      tr.classList.add('is-selected');
      const insp = $('#dt-log-inspector');
      const box = $('#dt-log-detail');
      insp.classList.remove('hidden');
      box.classList.remove('hidden');
      box.textContent = [
        `时间 ${r.ts}  状态 ${STATUS_TEXT[r.status] || r.status}${r.persisted === false ? `（${r.note || '未落盘'}）` : ''}`,
        `身份 ${r.identity}  地区 ${r.geo}  IP ${r.ip} (${r.ipSource})`,
        r.arm || r.promotion ? `信号 ${r.arm ? String(r.arm).toUpperCase() : '—'}  剧集 ${r.promotion || '—'}${r.promotionName ? `（${r.promotionName}）` : ''}${r.pid ? `  PID ${r.pid}` : ''}` : '',
        `模板 ${r.templateName} (${r.template})  HTTP ${r.httpStatus}  ${r.ms}ms${r.localHour != null ? `  当地 ${String(r.localHour).padStart(2, '0')}:00（${r.tz || '?'}）` : ''}`,
        r.platform || r.cacheState ? `平台 ${r.platform || '—'}  缓存 ${r.cacheState || '—'}` : '',
        r.upstreamHeaders ? `上游头 ${Object.entries(r.upstreamHeaders).map(([k, v]) => `${k}: ${v}`).join(' · ')}` : '',
        r.problems.length ? `问题 ${r.problems.join('; ')}` : '',
        r.request ? `\n${r.request.method} ${r.request.url}\n${Object.entries(r.request.headers).map(([k, v]) => `${k}: ${v}`).join('\n')}` : '',
        `\n返回:\n${r.body}`,
      ].filter(Boolean).join('\n');
      insp.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    frag.append(tr);
  }
  if (!more) tbody.replaceChildren(frag);
  else tbody.append(frag);
  const shown = tbody.children.length;
  $('#dt-log-count').textContent = `${shown}/${data.ledger.total}`;
  $('#dt-scope').textContent = data.lost
    ? `明细不完整：${data.lost} 行未落盘，已随会话明细修剪丢失（统计计数不受影响）`
    : data.sampled
      ? data.ledger.scope === 'merged'
        ? '运行中：明细含重启前磁盘记录与本会话新行（统计不受影响）'
        : data.capped
          ? '运行中：明细仅保留本会话最近 2000 行（统计不受影响），落盘行结束后可见'
          : '运行中：明细来自本会话（未落盘行也可见）'
      : data.ledger.truncated
        ? '明细已截断：仅保留最近部分行（统计计数不受影响）'
        : '磁盘全量';
  $('#dt-more').disabled = shown >= data.ledger.total;
}

function fillGeoTable(sel, by) {
  const body = $(`${sel} tbody`);
  if (!body) return;
  const rows = Object.entries(by || {}).sort((a, b) => b[1].total - a[1].total);
  const frag = document.createDocumentFragment();
  for (const [k, v] of rows) {
    const tr = el('tr');
    tr.append(el('td', '', k), el('td', 'num s-ok', String(v.ok)), el('td', 'num s-fail', String(v.fail)), el('td', 'num s-err', String(v.err)), el('td', 'num', pct(v.ok, v.total)));
    frag.append(tr);
  }
  body.replaceChildren(frag);
}

/** Per-arm table: planned quota from the task snapshot next to what the ledger
 * counted per arm, so a mix can be checked at a glance. */
function fillArmTable(run, by) {
  const body = $('#dt-arm tbody');
  if (!body) return;
  const planned = Array.isArray(run.arms) ? run.arms : [];
  const seen = new Set();
  const frag = document.createDocumentFragment();
  for (const a of planned) {
    seen.add(a.arm);
    const got = by[a.arm] || { ok: 0, fail: 0, err: 0, total: 0 };
    const tr = el('tr');
    tr.append(
      el('td', '', `${String(a.arm).toUpperCase()}${a.kind === 'mobile' ? '（手机）' : '（电视）'}`),
      el('td', 'num', String(a.planned)),
      el('td', 'num s-ok', String(got.ok)),
      el('td', 'num s-fail', String(got.fail)),
      el('td', 'num s-err', String(got.err)),
    );
    frag.append(tr);
  }
  for (const [arm, got] of Object.entries(by)) {
    if (seen.has(arm)) continue;
    const tr = el('tr');
    tr.append(el('td', '', arm), el('td', 'num', '—'), el('td', 'num s-ok', String(got.ok)), el('td', 'num s-fail', String(got.fail)), el('td', 'num s-err', String(got.err)));
    frag.append(tr);
  }
  if (!frag.childNodes.length) {
    const tr = el('tr');
    const td = el('td', 'hint', '暂无信号');
    td.colSpan = 5;
    tr.append(td);
    frag.append(tr);
  }
  body.replaceChildren(frag);
}

/** Per-drama table: planned (from the task's snapshot) next to what the ledger
 * actually counted, so a mix can be checked without grepping the ledger. */
function fillPromoTable(run, by) {
  const body = $('#dt-promo tbody');
  if (!body) return;
  const planned = Array.isArray(run.promotions) ? run.promotions : [];
  const seen = new Set();
  const frag = document.createDocumentFragment();
  for (const p of planned) {
    seen.add(p.id);
    const got = by[p.id] || { ok: 0, fail: 0, err: 0, total: 0 };
    const tr = el('tr');
    tr.append(
      el('td', '', p.name || p.id),
      el('td', 'num', String(p.planned)),
      el('td', 'num', String(p.actual)),
      el('td', 'num s-ok', String(got.ok)),
      el('td', 'num s-fail', String(got.fail)),
      el('td', 'num s-err', String(got.err)),
    );
    frag.append(tr);
  }
  for (const [id, got] of Object.entries(by)) {
    if (seen.has(id)) continue;
    const tr = el('tr');
    tr.append(el('td', '', id), el('td', 'num', '—'), el('td', 'num', '—'), el('td', 'num s-ok', String(got.ok)), el('td', 'num s-fail', String(got.fail)), el('td', 'num s-err', String(got.err)));
    frag.append(tr);
  }
  body.replaceChildren(frag);
}

/** Per-pid table: planned (from the task's snapshot) next to what the ledger
 * counted, so a pid mix can be checked at a glance. */
function fillPidTable(run, by) {
  const body = $('#dt-pid tbody');
  if (!body) return;
  const planned = Array.isArray(run.pids) ? run.pids : [];
  const seen = new Set();
  const frag = document.createDocumentFragment();
  for (const p of planned) {
    const key = p.pid || p.id;
    seen.add(key);
    const got = by[key] || { ok: 0, fail: 0, err: 0, total: 0 };
    const tr = el('tr');
    tr.append(
      el('td', '', p.name || p.pid || p.id),
      el('td', 'mono', key),
      el('td', 'num', String(p.planned)),
      el('td', 'num', String(p.actual)),
      el('td', 'num s-ok', String(got.ok)),
      el('td', 'num s-fail', String(got.fail)),
      el('td', 'num s-err', String(got.err)),
    );
    frag.append(tr);
  }
  for (const [key, got] of Object.entries(by)) {
    if (!key || key === 'null' || seen.has(key)) continue;
    const tr = el('tr');
    tr.append(el('td', '', key), el('td', 'mono', key), el('td', 'num', '—'), el('td', 'num', '—'), el('td', 'num s-ok', String(got.ok)), el('td', 'num s-fail', String(got.fail)), el('td', 'num s-err', String(got.err)));
    frag.append(tr);
  }
  if (!frag.childNodes.length) {
    const tr = el('tr');
    const td = el('td', 'hint', '该任务没有 PID 池（不带 pid 的臂）');
    td.colSpan = 7;
    tr.append(td);
    frag.append(tr);
  }
  body.replaceChildren(frag);
}

/** The task-detail chart: the same picture the live card draws, from the same
 * snapshot fields (curve shape + counts + now), for a finished or stopped task
 * as well. */
function drawTaskCurve(canvas, run, height = 132) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 600;
  canvas.width = w * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, height);
  const plan = run.planBins && run.planBins.length ? run.planBins : Array(24).fill(0);
  const expect = run.expectBins && run.expectBins.length ? run.expectBins : Array(24).fill(0);
  const actual = run.actualBins && run.actualBins.length ? run.actualBins : Array(24).fill(0);
  const fail = run.failBins && run.failBins.length ? run.failBins : Array(24).fill(0);
  if (run.instant || (!plan.some((v) => v > 0) && !actual.some((v) => v > 0))) {
    ctx.fillStyle = '#8496a8';
    ctx.font = '11px sans-serif';
    ctx.fillText(run.instant ? '尽快发模式（未按曲线铺开）' : '等待开始…', 8, height / 2);
    return;
  }
  const shape = run.curveShape || null;
  const scale = shape && expect.length ? Math.max(...expect) / Math.max(...shape, 1e-9) : 0;
  const timing = run.timing || {};
  drawCurveChart(ctx, w, height, {
    shape,
    scale,
    // a live task shows where "now" is; an ended one keeps its last position
    now: timing.nowHour != null ? timing.nowHour : null,
    series: [
      { values: expect, color: '#9fc3e8', dashed: true },
      { values: actual, color: '#4ea1ff', fill: 'rgba(78,161,255,.16)' },
      { values: fail, color: '#f0a33a' },
    ],
    mode: 'count',
  });
}

/* ---------------- SSE ---------------- */

const es = new EventSource(appUrl('/api/events'));
es.onopen = () => {
  sseConnected = true;
  $('#live').classList.add('on');
};
es.onmessage = (ev) => {
  const e = JSON.parse(ev.data);
  if (e.type === 'start') {
    // a task started elsewhere (another tab, or the API): pull its record so
    // it shows up as a live card here too
    if (e.snapshot) upsertLive(e.snapshot);
    else if (e.run && !liveRuns.has(e.run)) {
      api('/api/runs?brief=1&limit=50').then((d) => {
        const r = d.rows.find((x) => x.id === e.run);
        if (r) upsertLive(r);
      }).catch(() => {});
    }
  }
  if (e.type === 'progress') {
    const en = liveRuns.get(e.run);
    if (en && en.run) {
      en.run.stats = e.stats || en.run.stats;
      if (e.pending != null) en.run.pending = e.pending;
      if (e.actualBins) en.run.actualBins = e.actualBins;
      if (e.failBins) en.run.failBins = e.failBins;
      if (e.expectBins) en.run.expectBins = e.expectBins;
      if (e.timing) en.run.timing = e.timing;
      if (e.arms) en.run.arms = en.run.arms.map((a) => { const f = e.arms.find((x) => x.arm === a.arm); return f ? { ...a, ...f } : a; });
      if (e.planBins && !(en.run.planBins || []).some((v) => v > 0)) en.run.planBins = e.planBins;
      queueRender();
    }
  }
  if (e.type === 'slots') {
    const en = liveRuns.get(e.run);
    if (en) {
      for (const item of e.items || []) {
        en.stream.unshift({ ...item, at: hhmm(new Date(item.at || Date.now()).toISOString()) });
      }
      if (en.stream.length > 60) en.stream.length = 60;
      queueRender();
    }
  }
  if (e.type === 'idle') {
    const en = liveRuns.get(e.run);
    if (en) {
      en.nextAt = e.nextAt;
      queueRender();
    }
  }
  if (e.type === 'end' || e.type === 'run-error') {
    if (e.type === 'run-error') toast(`任务出错：${e.error}`, true);
    const en = liveRuns.get(e.run);
    if (en && en.run) {
      en.run.state = e.type === 'run-error' ? en.run.state : (e.state || 'finished');
      if (e.stats) en.run.stats = e.stats;
    }
    queueRender();
    loadRuns();
    if ($('#tab-stats').classList.contains('on')) {
      loadStatsTable();
      if (detailId === e.run && !$('#task-detail').classList.contains('hidden')) refreshDetail(true);
    }
  }
};
es.onerror = () => {
  sseConnected = false;
  $('#live').classList.remove('on');
};

boot().catch((err) => toast(`启动失败：${err.message}`, true));

// A resized window (or an orientation change) changes every canvas's CSS width,
// and the bitmap would otherwise keep stretching. Repaint whichever surface is
// visible, debounced so a drag-resize does not redraw per pixel.
let resizeTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if ($('#tab-curve').classList.contains('on')) drawEditor();
    if ($('#tab-run').classList.contains('on')) {
      for (const card of $$('#live-tasks .live-card')) {
        if (card._ui) card._ui._chartSig = '';
      }
      renderLive();
      refreshCurvePreview(true);
    }
    if ($('#tab-stats').classList.contains('on') && detailRun && !$('#task-detail').classList.contains('hidden')) {
      drawTaskCurve($('#dt-curve'), detailRun, 150);
    }
  }, 180);
});

// 后台轮询：只在对应页签可见时拉取，避免隐藏页签白跑网络与重绘；SSE 已连上
// 且无活跃任务时降低 /api/runs 兜底频率，详情仅对进行中任务自动刷新。
let pollTick = 0;
setInterval(() => {
  if (document.hidden) return;
  pollTick++;
  const onRun = $('#tab-run').classList.contains('on');
  const onStats = $('#tab-stats').classList.contains('on');
  loadSystem();
  const hasLive = [...liveRuns.values()].some((en) => isLive(en.run?.state));
  if (onRun && (hasLive || !sseConnected || pollTick % 3 === 0)) loadRuns();
  if (onStats) {
    if (hasLive || !sseConnected || pollTick % 3 === 0) loadStatsTable();
    else if (lastRuns.length) renderStatsTable(lastRuns);
    if (detailId && !$('#task-detail').classList.contains('hidden') && detailRun && isLive(detailRun.state)) {
      const firstPage = ($('#dt-log-tbl tbody').children.length || 0) <= 100;
      if (firstPage && pollTick % 2 === 0) refreshDetail(false);
    }
  }
}, 4000);
