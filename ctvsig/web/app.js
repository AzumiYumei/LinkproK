'use strict';
/* Panel logic. Plain DOM, 6 independent views, one SSE feed, no framework. */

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
let currentArmEdit = null;
let appDirty = false;
let curves = [];
let presets = [];
let fillSeq = 0;
let fillOpen = false;
const fillCache = new Map();
let lastFocus = null;
let detailId = null;
let detailRun = null;
let detailSeq = 0;
let sseConnected = false;
let runsLimitShown = 30;
let runsStateFilter = '';
let currentView = 'tasks';

const STATUS_TEXT = { sent: '成功', failed: '判失败', error: '异常' };
const STATE_TEXT = { running: '进行中', stopping: '停止中', stopped: '已停', finished: '完成', pending: '待开始', interrupted: '已中断' };
const isLive = (s) => s === 'pending' || s === 'running' || s === 'stopping';

const toast = (msg, bad) => {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `on${bad ? ' bad' : ''}`;
  clearTimeout(t._x);
  t._x = setTimeout(() => (t.className = ''), 2600);
};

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

/* ---------------- Shell Navigation & Routing ---------------- */

const VIEW_IDS = ['tasks', 'create', 'detail', 'apps', 'curves', 'monitor'];

function closeMobileSidebar() {
  $('#app-shell').classList.remove('sidebar-open');
}

function setSidebarCollapsed(collapsed, persist = true) {
  $('#app-shell').classList.toggle('sidebar-collapsed', collapsed);
  if (persist) {
    try { localStorage.setItem('ctvsig_sidebar_collapsed', collapsed ? '1' : '0'); } catch {}
  }
  setTimeout(() => redrawVisibleCanvases(), 190);
}

setSidebarCollapsed((() => {
  try { return localStorage.getItem('ctvsig_sidebar_collapsed') === '1'; } catch { return false; }
})(), false);

$('#sidebar-toggle').addEventListener('click', () => {
  setSidebarCollapsed(!$('#app-shell').classList.contains('sidebar-collapsed'));
});
$('#mobile-menu-btn').addEventListener('click', () => {
  $('#app-shell').classList.toggle('sidebar-open');
});
$('#sidebar-backdrop').addEventListener('click', closeMobileSidebar);

function navigate(view, { id = null, syncHash = true } = {}) {
  const target = VIEW_IDS.includes(view) ? view : 'tasks';
  currentView = target;
  closeMobileSidebar();
  closeLogDrawer();

  $$('.view').forEach((v) => v.classList.toggle('on', v.id === `view-${target}`));
  const navActive = target === 'detail' ? 'tasks' : target;
  $$('#nav-list .nav-item').forEach((btn) => btn.classList.toggle('on', btn.dataset.view === navActive));

  if (syncHash) {
    const nextHash = target === 'detail' && id ? `#/tasks/${encodeURIComponent(id)}` : `#/${target}`;
    if (location.hash !== nextHash) history.replaceState(null, '', nextHash);
  }
  window.scrollTo({ top: 0, behavior: 'auto' });

  if (target === 'tasks') {
    loadRuns();
    renderLive();
  } else if (target === 'create') {
    requestAnimationFrame(() => refreshCurvePreview(true));
  } else if (target === 'curves') {
    if (!curveNodes.length) newCurve();
    requestAnimationFrame(() => drawEditor());
  } else if (target === 'monitor') {
    loadSystem();
  } else if (target === 'detail' && id) {
    openDetail(id, { skipNav: true });
  }
}

function applyHashRoute() {
  const h = (location.hash || '').replace(/^#\/?/, '');
  if (!h) return;
  if (h.startsWith('tasks/')) {
    const rid = decodeURIComponent(h.slice(6));
    if (rid) return navigate('detail', { id: rid, syncHash: false });
  }
  if (VIEW_IDS.includes(h) && h !== 'detail') {
    navigate(h, { syncHash: false });
  }
}

window.addEventListener('hashchange', applyHashRoute);

$$('#nav-list .nav-item').forEach((btn) => btn.addEventListener('click', () => navigate(btn.dataset.view)));
$('#nav-new-task').addEventListener('click', () => navigate('create'));
$('#tasks-new-btn').addEventListener('click', () => navigate('create'));
$('#mobile-new-btn').addEventListener('click', () => navigate('create'));
$('#create-back').addEventListener('click', () => navigate('tasks'));
$('#goto-curves').addEventListener('click', () => navigate('curves'));
$('#sidebar-health').addEventListener('click', () => navigate('monitor'));
$('#dt-back').addEventListener('click', () => {
  detailId = null;
  detailRun = null;
  navigate('tasks');
});

/* ---------------- System Monitor ---------------- */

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

  // Sidebar health widget
  sysSetText('#sys-conc', `${c.inflight ?? 0}/${c.budget ?? '—'}`);
  sysSetTone('#sys-conc', c.severity || 'ok');
  const rpsLim = c.rpsLimit > 0 ? c.rpsLimit : null;
  const rpsTgt = c.rpsTarget > 0 ? c.rpsTarget : null;
  const rpsAct = c.rpsActual ?? 0;
  const edgeLabel = c.edgeState === 'cooling'
    ? `冷却 ${Math.ceil((c.edgeCoolRemainingMs || 0) / 1000)}s`
    : c.edgeState === 'probing'
      ? '探针恢复'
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
  sysSetTone('#nav-sys-dot', sev);
  sysSetTone('#sb-health-dot', sev);

  // Monitor page
  sysSetText('#sys-state', SYS_SEV_TEXT[sev] || sev);
  sysSetPill('#sys-state', sev);
  sysSetText('#sys-updated', d.ts ? `更新于 ${fmtTime(d.ts)} · 每 4 秒刷新` : '每 4 秒刷新');
  sysSetText('#sys-k-conc', `${c.inflight ?? 0}/${c.budget ?? '—'}`);
  sysSetTone('#sys-k-conc', c.severity || 'ok');
  sysSetText('#sys-k-rps', rpsText);
  sysSetTone('#sys-k-rps', rpsTone);
  const rpsInp = $('#sys-rps-input');
  if (rpsInp && document.activeElement !== rpsInp && !rpsInp.dataset.dirty && c.rpsTarget != null) {
    rpsInp.value = String(c.rpsTarget);
  }
  $$('#rps-quick .chip').forEach((b) => b.classList.toggle('on', Number(b.dataset.rps) === Number(c.rpsTarget)));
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
    const frag = document.createDocumentFragment();
    if (!rows.length) {
      const tr = el('tr');
      const td = el('td', 'hint', '暂无活跃的发送任务');
      td.colSpan = 5;
      tr.append(td);
      frag.append(tr);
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
        frag.append(tr);
      }
    }
    tb.replaceChildren(frag);
  }
}

async function loadSystem() {
  if (sysBusy) return;
  sysBusy = true;
  try {
    const data = await api('/api/system');
    renderSystem(data);
  } catch {
    if (!sysLast) {
      for (const id of ['sys-conc', 'sys-rps', 'sys-load', 'sys-cpu', 'sys-mem', 'sys-disk']) sysSetText(`#${id}`, '—');
      sysSetText('#sys-updated', '监控不可用');
    }
  } finally {
    sysBusy = false;
  }
}

$('#sys-refresh').addEventListener('click', loadSystem);
$('#sys-rps-input').addEventListener('input', (e) => { e.target.dataset.dirty = '1'; });
$('#sys-rps-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#sys-rps-save').click(); });

async function applyGlobalRps(val) {
  if (!Number.isFinite(val) || val < 0 || val > 5000) {
    return toast('全局 RPS 必须在 0–5000 之间（0 表示不限速）', true);
  }
  const out = await api('/api/system/rps', { method: 'POST', body: { maxGlobalRps: val } });
  const inp = $('#sys-rps-input');
  delete inp.dataset.dirty;
  inp.value = String(out.maxGlobalRps);
  toast(out.maxGlobalRps > 0 ? `全局限速已调至 ${out.maxGlobalRps} RPS` : '已关闭全局 RPS 限速');
  loadSystem();
}

$('#sys-rps-save').addEventListener('click', () => withBusy($('#sys-rps-save'), async () => {
  try {
    await applyGlobalRps(Number($('#sys-rps-input').value));
  } catch (err) {
    toast(err.message, true);
  }
}));
$$('#rps-quick .chip').forEach((b) => b.addEventListener('click', async () => {
  try {
    await applyGlobalRps(Number(b.dataset.rps));
  } catch (err) {
    toast(err.message, true);
  }
}));

/* ---------------- Curve Math ---------------- */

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

/* ---------------- Boot & Reference Catalogs ---------------- */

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
  applyHashRoute();
}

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

function fillGeos() {
  const dl = $('#geo-codes');
  const dlFrag = document.createDocumentFragment();
  dlFrag.append(Object.assign(el('option', '', '全部地区按密度'), { value: 'all' }));
  for (const g of meta.geos) dlFrag.append(Object.assign(el('option', '', `${g.cc} · ${g.lang}`), { value: g.cc }));
  dl.replaceChildren(dlFrag);

  const sel = $('#run-geo');
  const selFrag = document.createDocumentFragment();
  selFrag.append(Object.assign(el('option', '', '选择地区…'), { value: '' }));
  selFrag.append(Object.assign(el('option', '', '全部地区（按密度）'), { value: 'all' }));
  for (const g of meta.geos) selFrag.append(Object.assign(el('option', '', `${g.cc} · ${g.lang}`), { value: g.cc }));
  sel.replaceChildren(selFrag);
  syncGeoPicker();
}

function addGeo(cc) {
  if (!cc) return;
  $('#run-geos').value = cc;
  syncGeoPicker();
  syncQuickChips();
  loadFill();
  refreshCurvePreview();
}

function syncGeoPicker() {
  const list = readGeos();
  const sel = $('#run-geo');
  if (list.length === 1) sel.value = list[0].cc === 'ALL' ? 'all' : list[0].cc;
  else sel.value = '';
}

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
  const frag = document.createDocumentFragment();
  frag.append(Object.assign(el('option', '', '跟随任务地区（不锚定）'), { value: '' }));
  const zones = new Set(TZ_CHOICES);
  for (const g of meta.geos) for (const tz of g.tz || []) zones.add(tz);
  for (const tz of [...zones].sort()) frag.append(Object.assign(el('option', '', tz), { value: tz }));
  sel.replaceChildren(frag);
}

/* ---------------- App Templates (Independent View 4) ---------------- */

const ARM_TEXT = { ctv: 'CTV 曝光（电视）', vta: 'VTA 曝光（手机）', cta: 'CTA 点击（手机）' };
const ARM_ORDER = ['ctv', 'vta', 'cta'];

function setAppDirty(dirty) {
  appDirty = Boolean(dirty);
  $('#app-dirty-pill').classList.toggle('hidden', !appDirty);
}

function setAppSubtab(sub) {
  $$('#app-subtabs .seg-btn').forEach((b) => b.classList.toggle('on', b.dataset.sub === sub));
  for (const key of ['overview', 'arms', 'promos', 'pids']) {
    $(`#app-panel-${key}`).classList.toggle('hidden', key !== sub);
  }
  if (sub === 'arms' && currentApp) {
    const pick = currentArmEdit && currentArmEdit.appId === currentApp.id && currentApp.arms[currentArmEdit.arm]
      ? currentArmEdit.arm
      : ARM_ORDER.find((a) => currentApp.arms && currentApp.arms[a]);
    if (pick) openArmEditor(currentApp, pick);
  }
}

$$('#app-subtabs .seg-btn').forEach((b) => b.addEventListener('click', () => setAppSubtab(b.dataset.sub)));

$$('#arm-switch-tabs .seg-btn').forEach((b) => b.addEventListener('click', () => {
  if (!currentApp) return;
  const arm = b.dataset.arm;
  if (!currentApp.arms || !currentApp.arms[arm]) return toast(`应用当前未启用 ${arm.toUpperCase()} 臂`, true);
  syncArmEditToDraft();
  openArmEditor(currentApp, arm);
}));

function applyAppTemplatesData(rows, { skipRefresh = false } = {}) {
  appTemplates = rows || [];
  $('#app-count').textContent = `${appTemplates.length} 个应用`;
  const sel = $('#app-list');
  const selFrag = document.createDocumentFragment();
  for (const a of appTemplates) {
    const tags = (a.armList || []).map((x) => x.toUpperCase()).join('/');
    selFrag.append(Object.assign(el('option', '', `${a.name} · ${tags || '无臂'}`), { value: a.id }));
  }
  sel.replaceChildren(selFrag);

  if (appTemplates.length) {
    const keep = appTemplates.find((a) => a.id === (currentApp && currentApp.id)) || appTemplates[0];
    sel.value = keep.id;
    openApp(keep);
  } else {
    currentApp = null;
    renderApp({ name: '', app: {}, arms: {}, promotions: [], pids: [] });
  }
  renderAppRail();
  if (!skipRefresh) refreshRunOptions();
}

function renderAppRail() {
  const rail = $('#app-list-cards');
  const frag = document.createDocumentFragment();
  for (const a of appTemplates) {
    const tags = (a.armList || []).map((x) => x.toUpperCase()).join(' / ') || '无启用臂';
    const item = el('button', `app-card-item${currentApp && currentApp.id === a.id ? ' on' : ''}`);
    item.type = 'button';
    item.append(
      el('strong', '', a.name || a.id),
      el('span', '', `${tags} · ${(a.promotions || []).length} 剧 / ${(a.pids || []).length} PID`),
    );
    item.addEventListener('click', () => {
      $('#app-list').value = a.id;
      openApp(a);
      renderAppRail();
    });
    frag.append(item);
  }
  if (!appTemplates.length) {
    frag.append(el('p', 'hint', '还没有应用模板，点击右上角「新建应用」创建。'));
  }
  rail.replaceChildren(frag);
}

async function loadAppTemplates(opts = {}) {
  const data = await api('/api/app-templates');
  applyAppTemplatesData(data.rows, opts);
}

function openApp(a) {
  currentApp = JSON.parse(JSON.stringify(a));
  currentArmEdit = null;
  setAppDirty(false);
  renderApp(currentApp);
  const firstArm = ARM_ORDER.find((arm) => currentApp.arms && currentApp.arms[arm]);
  if (firstArm) openArmEditor(currentApp, firstArm);
}

function renderApp(a) {
  $('#a-name').value = a.name || '';
  $('#a-package').value = (a.app && a.app.package) || '';
  $('#a-platform').value = (a.app && a.app.platform) || 'android';
  if (!Array.isArray(a.pids)) a.pids = [];
  if (!Array.isArray(a.armProfiles) || !a.armProfiles.length) {
    a.armProfiles = ARM_ORDER.filter((x) => a.arms && a.arms[x]).map((x) => localProfile(a, x));
  }
  const host = $('#app-arms');
  const armFrag = document.createDocumentFragment();
  for (const arm of ARM_ORDER) armFrag.append(armCard(a, arm));
  host.replaceChildren(armFrag);

  const pool = $('#app-pool');
  const poolFrag = document.createDocumentFragment();
  (a.promotions || []).forEach((p, i) => poolFrag.append(poolRow(a, p, i)));
  if (!(a.promotions || []).length) {
    poolFrag.append(el('p', 'hint', '还没有剧集。点「+ 剧集」添加；CTV/VTA/CTA 三臂共用这里的 c 与 deep link。'));
  }
  pool.replaceChildren(poolFrag);
  $('#app-pool-total').textContent = poolTotalText(a.promotions);

  const pids = $('#app-pids');
  const pidFrag = document.createDocumentFragment();
  (a.pids || []).forEach((p, i) => pidFrag.append(pidRow(a, p, i)));
  if (!(a.pids || []).length) {
    pidFrag.append(el('p', 'hint', '还没有 PID。点「+ PID」添加；每条臂的 pid 参数都从这里按任务比例抽取。'));
  }
  pids.replaceChildren(pidFrag);
  $('#app-pid-total').textContent = poolTotalText(a.pids);

  $$('#arm-switch-tabs .seg-btn').forEach((b) => {
    const enabled = Boolean(a.arms && a.arms[b.dataset.arm]);
    b.disabled = !enabled;
    b.classList.toggle('on', Boolean(currentArmEdit && currentArmEdit.arm === b.dataset.arm));
  });
}

function poolTotalText(rows) {
  if (!Array.isArray(rows) || !rows.length) return '';
  const sum = rows.reduce((s, r) => s + Math.max(0, Number(r.weight) || 0), 0);
  const text = `合计 ${sum.toFixed(2)}%`;
  return Math.abs(sum - 100) < 0.005 ? text : `${text}（保存时按比例归一到 100%）`;
}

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
  head.style.marginBottom = '6px';
  head.append(el('h4', '', ARM_TEXT[arm]));
  const chk = el('input');
  chk.type = 'checkbox';
  chk.checked = Boolean(raw);
  chk.title = '该应用是否启用此信号臂';
  chk.addEventListener('change', () => {
    setAppDirty(true);
    if (chk.checked && !a.arms[arm]) {
      a.arms[arm] = armScaffold(arm);
      renderApp(a);
    } else if (!chk.checked && a.arms[arm]) {
      delete a.arms[arm];
      renderApp(a);
    }
  });
  const lbl = el('label', 'chk');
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
    setAppDirty(true);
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
  btn.type = 'button';
  btn.style.marginTop = '8px';
  btn.addEventListener('click', () => {
    openArmEditor(a, arm);
    setAppSubtab('arms');
  });
  card.append(btn);
  return card;
}

function armScaffold(arm) {
  const common = [
    ['af_xp', 'social'],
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
  name.addEventListener('change', () => { p.name = name.value; setAppDirty(true); });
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
    setAppDirty(true);
    renderApp(a);
  });
  const c = el('input');
  c.value = p.c || '';
  c.placeholder = 'c 参数';
  c.className = 'mono';
  c.addEventListener('change', () => { p.c = c.value.trim(); setAppDirty(true); });
  const w = el('input');
  w.type = 'number';
  w.min = '0';
  w.max = '100';
  w.step = '0.1';
  w.value = String(p.weight == null ? 0 : p.weight);
  w.title = '默认剧集比例（%），任务里可再分配';
  w.addEventListener('change', () => {
    const rows = a.promotions || [];
    const next = MixMath.rebalanceWeights(rows.map((x) => clampPct(x.weight)), i, w.value);
    rows.forEach((x, k) => (x.weight = next[k]));
    setAppDirty(true);
    renderApp(a);
  });
  const del = el('button', 'del', '×');
  del.type = 'button';
  del.title = '从剧集池删除';
  del.addEventListener('click', () => {
    a.promotions.splice(i, 1);
    const rest = a.promotions || [];
    if (rest.length) {
      const next = MixMath.normalizeWeights(rest.map((x) => clampPct(x.weight)));
      rest.forEach((x, k) => (x.weight = next[k]));
    }
    setAppDirty(true);
    renderApp(a);
  });
  row.append(name, number, c, w, del);
  return row;
}

const clampPct = MixMath.clampPct;

function evenPcts(ids) {
  const pcts = MixMath.normalizeWeights(ids.map(() => 1));
  return Object.fromEntries(ids.map((id, i) => [id, pcts[i]]));
}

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

function linkedEdit(group, id, value) {
  const ids = Object.keys(group);
  const idx = ids.indexOf(id);
  if (idx < 0) return group;
  const next = MixMath.rebalanceWeights(ids.map((k) => group[k]), idx, value);
  ids.forEach((k, i) => (group[k] = next[i]));
  return group;
}

function clampInputText(inp) {
  const raw = Number(inp.value);
  if (inp.value !== '' && (raw < 0 || raw > 100)) inp.value = String(clampPct(raw));
}

function renormalizeGroup(group) {
  const ids = Object.keys(group);
  if (!ids.length) return group;
  const sum = ids.reduce((s, k) => s + (Number(group[k]) || 0), 0);
  if (Math.abs(sum - 100) < 0.005) return group;
  const next = MixMath.normalizeWeights(ids.map((k) => group[k]));
  ids.forEach((k, i) => (group[k] = next[i]));
  return group;
}

function renderMixBar(barSel, values) {
  const bar = $(barSel);
  if (!bar) return;
  const frag = document.createDocumentFragment();
  values.filter((v) => v > 0).forEach((v, i) => {
    const seg = el('div', `mix-seg seg-c${i % 7}`);
    seg.style.width = `${v}%`;
    frag.append(seg);
  });
  bar.replaceChildren(frag);
}

function syncGroupInputs(key, group, totalId, skipId) {
  const map = mixState.inputs[key];
  if (map) {
    for (const [id, input] of map) {
      if (group[id] == null || id === skipId) continue;
      input.value = String(group[id]);
    }
  }
  const vals = Object.values(group).map((v) => clampPct(v));
  if (totalId) setTotal(totalId, vals);
  const barId = key === 'arms' ? '#run-mix-arm-bar' : key === 'promos' ? '#run-mix-promo-bar' : '#run-mix-pid-bar';
  renderMixBar(barId, vals);
}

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
    setAppDirty(true);
    renderApp(a);
  });
  const name = el('input');
  name.value = p.name || '';
  name.placeholder = '渠道名';
  name.title = '渠道名（只用于面板显示与统计）';
  name.addEventListener('change', () => { p.name = name.value.trim(); setAppDirty(true); });
  const prefix = el('input');
  prefix.value = p.cPrefix || '';
  prefix.placeholder = 'c 前缀（可选）';
  prefix.className = 'mono';
  prefix.title = '该渠道的 campaign 前缀，如 linkpro-tk';
  prefix.addEventListener('change', () => { p.cPrefix = prefix.value.trim(); setAppDirty(true); });
  const w = el('input');
  w.type = 'number';
  w.min = '0';
  w.max = '100';
  w.step = '0.1';
  w.value = String(p.weight == null ? 0 : p.weight);
  w.title = '默认 PID 比例（%），任务里可再分配';
  w.addEventListener('change', () => {
    const rows = a.pids || [];
    const next = MixMath.rebalanceWeights(rows.map((x) => clampPct(x.weight)), i, w.value);
    rows.forEach((x, k) => (x.weight = next[k]));
    setAppDirty(true);
    renderApp(a);
  });
  const del = el('button', 'del', '×');
  del.type = 'button';
  del.title = '从 PID 池删除';
  del.addEventListener('click', () => {
    a.pids.splice(i, 1);
    const rest = a.pids || [];
    if (rest.length) {
      const next = MixMath.normalizeWeights(rest.map((x) => clampPct(x.weight)));
      rest.forEach((x, k) => (x.weight = next[k]));
    }
    setAppDirty(true);
    renderApp(a);
  });
  row.append(pid, name, prefix, w, del);
  return row;
}

function openArmEditor(a, arm) {
  const raw = a.arms[arm];
  if (!raw) return;
  currentArmEdit = { appId: a.id, arm };
  $('#arm-edit-target').textContent = `正在编辑「${a.name}」的 ${arm.toUpperCase()} 臂`;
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
  $$('#arm-switch-tabs .seg-btn').forEach((b) => b.classList.toggle('on', b.dataset.arm === arm));
  renderApp(a);
  const msg = $('#tpl-msg');
  msg.textContent = `修改会即时同步到应用草稿；完成后点右上角「保存应用模板」持久化。`;
  msg.className = 'msg';
}

function syncArmEditToDraft() {
  const metaArm = currentArmEdit;
  if (!metaArm || !currentApp || currentApp.id !== metaArm.appId) return false;
  const raw = currentApp.arms && currentApp.arms[metaArm.arm];
  if (!raw) return false;
  const payload = {
    url: $('#t-url').value.trim(),
    method: $('#t-method').value,
    verified: false,
    successStatus: $('#t-status').value,
    successBody: $('#t-sbody').value,
    bodyType: $('#t-bodytype').value,
    body: $('#t-body').value,
    notes: $('#t-notes').value,
    successJsonMode: $('#t-json-all').checked ? 'all' : 'any',
    query: tplRows.map.query.map((r) => {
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
  currentApp.arms[metaArm.arm] = { ...raw, ...payload };
  if (payload.expect == null) delete currentApp.arms[metaArm.arm].expect;
  currentApp.armProfiles = ARM_ORDER.filter((x) => currentApp.arms && currentApp.arms[x]).map((x) => localProfile(currentApp, x));
  return true;
}

function saveArmEdit() {
  const metaArm = currentArmEdit;
  if (!currentApp || !metaArm || currentApp.id !== metaArm.appId) throw new Error('应用已被切换或重建，请重新打开该臂');
  if (!syncArmEditToDraft()) throw new Error('该臂已不存在');
  setAppDirty(true);
  renderApp(currentApp);
  const msg = $('#tpl-msg');
  msg.textContent = `已把 ${metaArm.arm.toUpperCase()} 臂写入草稿；点右上角「保存应用模板」落盘。`;
  msg.className = 'msg good';
}

$('#app-list').addEventListener('change', (e) => {
  const a = appTemplates.find((x) => x.id === e.target.value);
  if (a) {
    openApp(a);
    renderAppRail();
  }
});
$('#app-new').addEventListener('click', () => {
  currentApp = { id: `app_${Date.now().toString(36)}`, name: '新应用', app: { name: '', package: '', platform: 'android' }, arms: {}, pids: [], promotions: [] };
  currentArmEdit = null;
  setAppDirty(true);
  renderApp(currentApp);
  renderAppRail();
  setAppSubtab('overview');
});
$('#app-del').addEventListener('click', async () => {
  if (!currentApp || !appTemplates.some((a) => a.id === currentApp.id)) return;
  if (!confirm(`删除应用模板「${currentApp.name}」？已建任务不受影响。`)) return;
  await api(`/api/app-templates/${encodeURIComponent(currentApp.id)}`, { method: 'DELETE' });
  toast('已删除应用模板');
  await loadAppTemplates();
});

['#a-name', '#a-package', '#a-platform'].forEach((s) => $(s).addEventListener('input', () => setAppDirty(true)));
$('#tpl-form').addEventListener('change', () => {
  if (syncArmEditToDraft()) setAppDirty(true);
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
  currentApp.promotions.forEach((p) => (p.weight = clampPct(p.weight)));
  const rows = currentApp.promotions;
  const old = rows.slice(0, -1);
  rows[rows.length - 1].weight = old.length ? old.reduce((s, p) => s + p.weight, 0) / old.length : 100;
  const next = MixMath.normalizeWeights(rows.map((p) => p.weight));
  rows.forEach((p, i) => (p.weight = next[i]));
  setAppDirty(true);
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
  setAppDirty(true);
  renderApp(currentApp);
});

function evenPool(rows) {
  if (!Array.isArray(rows) || !rows.length) return;
  const next = MixMath.normalizeWeights(rows.map(() => 1));
  rows.forEach((r, i) => (r.weight = next[i]));
}
$('#app-pool-even').addEventListener('click', () => {
  if (!currentApp) return;
  evenPool(currentApp.promotions);
  setAppDirty(true);
  renderApp(currentApp);
});
$('#app-pid-even').addEventListener('click', () => {
  if (!currentApp) return;
  evenPool(currentApp.pids);
  setAppDirty(true);
  renderApp(currentApp);
});

$('#app-save').addEventListener('click', () => withBusy($('#app-save'), async () => {
  const msg = $('#app-msg');
  if (!currentApp) return;
  if (currentArmEdit && currentArmEdit.appId === currentApp.id) syncArmEditToDraft();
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
    setAppDirty(false);
    msg.textContent = '已保存应用模板';
    msg.className = 'msg good';
    toast('已保存应用模板');
    await loadAppTemplates({ skipRefresh: true });
    currentApp = JSON.parse(JSON.stringify(out.row));
    renderApp(currentApp);
    renderAppRail();
    refreshRunOptions();
  } catch (err) {
    msg.textContent = err.message;
    msg.className = 'msg bad';
  }
}));

$('#app-preview').addEventListener('click', () => withBusy($('#app-preview'), async () => {
  const pre = $('#app-preview-out');
  if (!currentApp) return;
  setAppSubtab('overview');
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
    box.replaceChildren();
    return;
  }
  const app = selectedApp();
  const first = readGeos()[0];
  const cc = first && first.cc !== 'ALL' ? first.cc : null;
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
    if (seq !== fillSeq) return;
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
      sec.append(el('div', 'fill-row', `${a.method} ${a.url}`));
      const hs = Object.entries(a.headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n');
      if (hs) sec.append(el('pre', 'preview', hs));
    }
    body.append(sec);
  }
  box.replaceChildren(head, body);
}

const readList = (text) => String(text || '').split(',').map((s) => s.trim()).filter(Boolean);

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
    if (kind === 'query' && String(key).toLowerCase() === 'pid') {
      v.value = '{{promo_pid}}';
      v.title = 'PID 由渠道 PID 池按任务比例抽取；此处固定为 {{promo_pid}}';
      v.readOnly = true;
    }
    const del = el('button', '', '×');
    del.type = 'button';
    del.addEventListener('click', () => {
      wrap.remove();
      this.map[kind] = this.map[kind].filter((r) => r.el !== wrap);
      if (syncArmEditToDraft()) setAppDirty(true);
    });
    wrap.append(k, v, del);
    $(`#t-${kind}`).append(wrap);
    const row = { el: wrap, k, v };
    this.map[kind].push(row);
    [k, v].forEach((i) => i.addEventListener('focus', () => (lastFocus = i)));
    return row;
  },
};

$$('[data-add]').forEach((b) => b.addEventListener('click', () => tplRows.add(b.dataset.add)));

$('#tpl-save').addEventListener('click', () => {
  const msg = $('#tpl-msg');
  if (!currentArmEdit) {
    msg.textContent = '先在「概览与试发」或上方选择信号臂';
    msg.className = 'msg bad';
    return;
  }
  try {
    saveArmEdit();
  } catch (err) {
    msg.textContent = err.message;
    msg.className = 'msg bad';
  }
});

$('#tpl-preview-btn').addEventListener('click', () => withBusy($('#tpl-preview-btn'), async () => {
  if (!currentArmEdit || !currentApp) return toast('先选择一个信号臂', true);
  const pre = $('#tpl-preview');
  pre.textContent = '渲染中…';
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
  if (!currentArmEdit || !currentApp) return toast('先选择一个信号臂', true);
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

/* ---------------- Field Drawer ---------------- */

const drawer = {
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
  if (syncArmEditToDraft()) setAppDirty(true);
}

$('#field-search').addEventListener('input', (e) => drawer.renderFields(e.target.value));

/* ---------------- Curve Studio (Independent View 5) ---------------- */

let curveNodes = [];
let currentCurve = null;

$$('#curve-lib-tabs .seg-btn').forEach((b) => b.addEventListener('click', () => {
  const lib = b.dataset.lib;
  $$('#curve-lib-tabs .seg-btn').forEach((x) => x.classList.toggle('on', x.dataset.lib === lib));
  $('#curve-lib-custom').classList.toggle('hidden', lib !== 'custom');
  $('#curve-lib-presets').classList.toggle('hidden', lib !== 'presets');
}));

function applyCurvesData(rows, { skipRefresh = false } = {}) {
  curves = rows || [];
  $('#curve-count').textContent = String(curves.length);
  const host = $('#curve-lib-list');
  const frag = document.createDocumentFragment();
  if (!curves.length) {
    frag.append(el('p', 'hint', '还没有保存的自定义曲线；在右侧绘制后点「保存曲线」。'));
  }
  for (const c of curves) {
    const card = el('div', `curve-lib-item${currentCurve && currentCurve.id === c.id ? ' on' : ''}`);
    const top = el('div', 'curve-lib-top');
    top.append(el('strong', '', c.name));
    const spark = el('canvas', 'spark');
    spark.width = 96;
    spark.height = 24;
    drawSpark(spark, c.nodes);
    top.append(spark);
    const metaLine = el('div', 'meta', `${c.tz || '跟随地区'} · ${shapeText(c.nodes)}`);
    const act = el('div', 'row tight');
    act.style.marginTop = '6px';
    const use = el('button', 'mini', '用于任务');
    use.type = 'button';
    use.addEventListener('click', (ev) => {
      ev.stopPropagation();
      useCurveForTask(c);
    });
    const del = el('button', 'mini danger', '删');
    del.type = 'button';
    del.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      await api(`/api/curves/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
      toast('已删除曲线');
      if (currentCurve && currentCurve.id === c.id) newCurve();
      loadCurves();
    });
    act.append(use, del);
    card.append(top, metaLine, act);
    card.addEventListener('click', () => editCurve(c));
    frag.append(card);
  }
  host.replaceChildren(frag);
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
  ctx.beginPath();
  vals.forEach((v, i) => {
    const x = (i + 0.5) * bw;
    const y = h - 2 - (v / max) * (h - 4);
    if (i) ctx.lineTo(x, y);
    else ctx.moveTo(x, y);
  });
  ctx.strokeStyle = '#2563eb';
  ctx.lineWidth = 1.6;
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
  applyCurvesData(curves, { skipRefresh: true });
  drawEditor();
}

function newCurve() {
  currentCurve = null;
  curveNodes = [[0, 0.5, 0.5], [24, 0.5, 0.5]];
  $('#curve-name').value = '';
  $('#curve-tz').value = '';
  $('#curve-msg').textContent = '新曲线：拖动节点绘制后保存';
  $('#curve-msg').className = 'msg';
  curveSelected = 0;
  applyCurvesData(curves, { skipRefresh: true });
  drawEditor();
}

function useCurveForTask(c) {
  const sel = $('#run-curve');
  const opt = [...sel.options].find((o) => o.value === c.id);
  if (!opt) return toast('曲线列表未刷新', true);
  sel.value = c.id;
  navigate('create');
  refreshCurvePreview(true);
  toast(`已选择曲线「${c.name}」`);
}

const EDIT = { h: 270 };
let curveSelected = 0;
let dragIndex = null;
let editorRaf = 0;
let handleEls = [];

function editorMetrics() {
  const canvas = $('#curve-canvas');
  const w = canvas.clientWidth || 640;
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
    ctx.fillStyle = i === curveSelected ? '#2563eb' : '#ffffff';
    ctx.strokeStyle = '#2563eb';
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
    toast('已保存曲线');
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

$('#curve-use').addEventListener('click', () => {
  if (!currentCurve) return toast('先保存曲线再用于任务', true);
  useCurveForTask(currentCurve);
});

$('#curve-refresh').addEventListener('click', () => loadCurves());

function applyPresetsData(data, { skipRefresh = false } = {}) {
  presets = (data && data.rows) || [];
  $('#preset-src').textContent = `数据源：${(data && data.source) || ''}`;
  const host = $('#preset-lib-list');
  const frag = document.createDocumentFragment();
  for (const p of presets) {
    const card = el('div', 'curve-lib-item');
    const top = el('div', 'curve-lib-top');
    top.append(el('strong', '', p.name));
    const spark = el('canvas', 'spark');
    spark.width = 96;
    spark.height = 24;
    drawSpark(spark, p.curve);
    top.append(spark);
    const metaLine = el('div', 'meta', `${p.tz} · ${p.desc}`);
    const act = el('div', 'row tight');
    act.style.marginTop = '6px';
    const use = el('button', 'mini', '用于任务');
    use.type = 'button';
    use.addEventListener('click', (ev) => {
      ev.stopPropagation();
      usePresetForTask(p);
    });
    act.append(use);
    card.append(top, metaLine, act);
    frag.append(card);
  }
  host.replaceChildren(frag);
  if (!skipRefresh && $('#run-curve')) refreshRunOptions();
}

function usePresetForTask(p) {
  const sel = $('#run-curve');
  const opt = [...sel.options].find((o) => o.value === p.id);
  if (!opt) return toast('内置曲线列表未刷新', true);
  sel.value = p.id;
  navigate('create');
  refreshCurvePreview(true);
  toast(`已选择内置曲线「${p.name}」`);
}

/* ---------------- Task Create & Mix Controls (Independent View 2) ---------------- */

function refreshRunOptions() {
  const runSel = $('#run-template');
  const keepRun = runSel.value;
  const runFrag = document.createDocumentFragment();
  if (appTemplates.length) {
    const g = el('optgroup');
    g.label = '应用模板（CTV/VTA/CTA + 剧集池 + PID 池）';
    for (const a of appTemplates) {
      const tags = (a.armList || []).map((x) => x.toUpperCase()).join('/');
      const pool = `${(a.promotions || []).length} 剧 / ${(a.pids || []).length} PID`;
      g.append(Object.assign(el('option', '', `${a.name} · ${tags || '无臂'} · ${pool}`), { value: `app:${a.id}` }));
    }
    runFrag.append(g);
  } else {
    runFrag.append(Object.assign(el('option', '', '（还没有应用模板，先去「应用模板」新建）'), { value: '' }));
  }
  runSel.replaceChildren(runFrag);
  if (keepRun && [...runSel.options].some((o) => o.value === keepRun)) runSel.value = keepRun;
  renderMixPanel();

  const sel = $('#run-curve');
  const keep = sel.value;
  const cFrag = document.createDocumentFragment();
  cFrag.append(Object.assign(el('option', '', '内置 · 按当地作息曲线'), { value: 'local' }));
  if (presets.length) {
    const group = el('optgroup');
    group.label = '内置策略 · SignalHub 调研';
    for (const p of presets) group.append(Object.assign(el('option', '', p.name), { value: p.id }));
    cFrag.append(group);
  }
  for (const c of curves) cFrag.append(Object.assign(el('option', '', `自定义 · ${c.name}`), { value: c.id }));
  sel.replaceChildren(cFrag);
  if (keep && [...sel.options].some((o) => o.value === keep)) sel.value = keep;
  refreshCurvePreview(true);
  loadFill();
}

function selectedApp() {
  const v = $('#run-template').value;
  return v.startsWith('app:') ? appTemplates.find((a) => a.id === v.slice(4)) : null;
}

const mixState = {
  arms: {},
  promos: {},
  pids: {},
  known: new Set(),
  knownPids: new Set(),
  appId: null,
  inputs: { arms: new Map(), promos: new Map(), pids: new Map() },
};

function setTotal(id, values) {
  const host = $(id);
  if (!host) return;
  const sum = values.reduce((s, v) => s + v, 0);
  host.textContent = values.length ? `合计 ${sum.toFixed(2)}%` : '';
  host.classList.toggle('warn-hint', values.length > 0 && Math.abs(sum - 100) > 0.005);
}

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
  const armsHost = $('#run-mix-arms');
  const armFrag = document.createDocumentFragment();
  mixState.inputs.arms.clear();

  const armIds = app.armList || [];
  const curArms = Object.values(mixState.arms).filter((v) => v > 0);
  const armAvg = curArms.length ? curArms.reduce((s, v) => s + v, 0) / curArms.length : 100 / Math.max(1, armIds.length);
  for (const arm of armIds) if (mixState.arms[arm] == null) mixState.arms[arm] = armAvg;
  for (const arm of Object.keys(mixState.arms)) if (!armIds.includes(arm)) delete mixState.arms[arm];
  renormalizeGroup(mixState.arms);

  for (const arm of armIds) {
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
    const solo = armIds.length <= 1;
    if (solo) mixState.arms[arm] = 100;
    inp.value = String(mixState.arms[arm] == null ? 0 : mixState.arms[arm]);
    inp.disabled = solo;
    if (solo) inp.title = '只有一个启用的信号臂时它的比例必然是 100%';
    inp.addEventListener('input', () => {
      if (solo) return;
      linkedEdit(mixState.arms, arm, inp.value);
      clampInputText(inp);
      syncGroupInputs('arms', mixState.arms, '#run-mix-arm-total', arm);
      updateMixNote(app);
    });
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
    armFrag.append(lab);
  }
  armsHost.replaceChildren(armFrag);
  const armVals = armIds.map((a) => mixState.arms[a] || 0);
  setTotal('#run-mix-arm-total', armVals);
  renderMixBar('#run-mix-arm-bar', armVals);
  renderMixRows(app, 'promos', '#run-mix-pool', app.promotions, (p) => p.name || p.id, (p) => `${p.id} · ${p.c || ''}`);
  renderMixRows(app, 'pids', '#run-mix-pid', app.pids, (p) => p.name || p.pid || p.id, (p) => `${p.pid || p.id}${p.cPrefix ? ` · c 前缀 ${p.cPrefix}` : ''}`);
  updateMixNote(app);
}

function renderMixRows(app, key, hostSel, rows, nameOf, titleOf) {
  const host = $(hostSel);
  if (!host) return;
  const list = rows || [];
  const known = mixState[key === 'promos' ? 'known' : 'knownPids'];
  const poolIds = new Set(list.map((p) => p.id));
  if (poolIds.size) {
    for (const id of Object.keys(mixState[key])) if (!poolIds.has(id) && known.has(id)) delete mixState[key][id];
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
  const barId = key === 'promos' ? '#run-mix-promo-bar' : '#run-mix-pid-bar';
  const frag = document.createDocumentFragment();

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
    w.value = chk.checked && mixState[key][p.id] != null ? String(mixState[key][p.id]) : '0';
    w.disabled = !chk.checked;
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
        const cur = Object.values(mixState[key]).filter((v) => v > 0);
        const avg = cur.length ? cur.reduce((s, v) => s + v, 0) / cur.length : 100;
        const own = clampPct(p.weight);
        mixState[key][p.id] = own > 0 ? own : avg;
        const ids = Object.keys(mixState[key]);
        const next = MixMath.normalizeWeights(ids.map((k) => mixState[key][k]));
        ids.forEach((k, i) => (mixState[key][k] = next[i]));
      } else {
        delete mixState[key][p.id];
        const rest = Object.keys(mixState[key]);
        if (rest.length) {
          const next = MixMath.normalizeWeights(rest.map((k) => mixState[key][k]));
          rest.forEach((k, n) => (mixState[key][k] = next[n]));
        }
      }
      renderMixPanel();
    });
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
    frag.append(row);
    mixState.inputs[key].set(p.id, w);
    syncSolo();
  }
  host.replaceChildren(frag);
  const vals = Object.values(mixState[key]).map((v) => clampPct(v));
  setTotal(totalId, vals);
  renderMixBar(barId, vals);
}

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
  if (mixTimer) clearTimeout(mixTimer);
  mixTimer = setTimeout(() => {
    api(`/api/app-templates/${encodeURIComponent(app.id)}/mix`, { method: 'POST', body })
      .then((out) => {
        if (seq !== mixSeq) return;
        const parts = out.arms.filter((a) => a.planned > 0).map((a) => `${a.arm.toUpperCase()} ${a.planned}`);
        const plist = out.promotions.map((p) => `${p.id.replace(/^zshi_/, '')} ${p.planned}`);
        const pidlist = (out.pids || []).map((p) => `${p.name || p.pid} ${p.planned}`);
        const dramaText = out.promotions.length
          ? promos.length
            ? `剧集 ${plist.join(' · ')}`
            : `沿用池内 ${out.promotions.length} 部剧默认比例`
          : '剧集池为空，任务会被拒绝';
        const pidText = (out.pids || []).length
          ? pids.length
            ? `PID ${pidlist.join(' · ')}`
            : `沿用池内 ${out.pids.length} 个渠道默认比例`
          : 'PID 池为空';
        note.textContent = `精确配额共 ${out.count} 条：${parts.join(' · ') || '未选信号'}；${dramaText}；${pidText}。`;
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
$('#mix-arm-even').addEventListener('click', () => {
  const app = selectedApp();
  if (!app) return;
  mixState.arms = evenPcts(app.armList || []);
  renderMixPanel();
});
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
  const picked = sel === 'local' ? null : presets.find((p) => p.id === sel) || curves.find((c) => c.id === sel);
  const shape = picked ? curveShape(picked.nodes || picked.curve) : null;
  const paint = (bins, expect, now, label) => {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 420;
    const height = 150;
    canvas.width = w * dpr;
    canvas.height = height * dpr;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const scale = shape && expect && expect.length ? Math.max(...expect) / Math.max(...shape, 1e-9) : 0;
    drawCurveChart(ctx, w, height, {
      shape,
      scale,
      now,
      series: [
        { values: expect, color: '#94a3b8', dashed: true },
        { values: bins, color: '#2563eb', fill: 'rgba(37,99,235,.14)' },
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
    if (sel === 'local') label = '按涉入国家当地作息';
    else if (presets.some((p) => p.id === sel)) label = `内置「${presets.find((p) => p.id === sel).name}」`;
    else label = `自定义「${(curves.find((x) => x.id === sel) || {}).name || sel}」`;
    const perDay = (data.perDay || []).map((d) => d.count);
    const now = data.nowHour != null ? data.nowHour : data.tz ? nowHourIn(data.tz) : null;
    paint(data.bins, data.expect, now,
      `${label} · ${data.tz} · 铺开 ${data.days} 天 · 每天约 ${perDay.join(' / ') || count} 条${noiseNote}。`);
  } catch (err) {
    if (seq === previewSeq) note.textContent = `预览失败：${err.message}`;
  }
}

function curveShape(nodes) {
  const out = new Array(49);
  for (let i = 0; i <= 48; i++) out[i] = Math.max(0, Math.min(1, curveAt(nodes, (i / 48) * 24)));
  return out;
}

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

/* ---------------- Shared Light-Mode Chart Renderer ---------------- */

const CHART = { pad: { l: 44, r: 12, t: 20, b: 22 }, yTicks: 4 };

function niceScale(max) {
  const top = Math.max(1, max);
  const pow = 10 ** Math.floor(Math.log10(top));
  for (const m of [1, 2, 2.5, 5, 10]) {
    const step = pow * m;
    if (top / step <= CHART.yTicks) return { max: step * Math.ceil(top / step), step };
  }
  return { max: pow * 10, step: pow * 2.5 };
}

function shortNum(v) {
  const n = Number(v) || 0;
  if (Math.abs(n) >= 1e9) return `${+(n / 1e9).toFixed(1)}G`;
  if (Math.abs(n) >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (Math.abs(n) >= 1e3) return `${+(n / 1e3).toFixed(2).replace(/\.?0+$/, '')}k`;
  return String(Math.round(n * 10) / 10);
}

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
  const hasCounts = counts.some((v) => v > 0);
  const density = mode === 'density' || (!hasCounts && !(scale > 0));
  const shapeMax = shape && shape.length ? Math.max(...shape) * (density ? 1 : scale) : 0;
  const yMax = density
    ? (fixedMax > 0 ? fixedMax : Math.max(0.0001, shapeMax))
    : niceScale(fixedMax > 0 ? fixedMax : Math.max(shapeMax, ...counts, 1)).max;
  const yOf = (v) => padT + plotH - (Math.max(0, Math.min(yMax, Number(v) || 0)) / yMax) * plotH;
  const yLabel = density ? (v) => `${Math.round((v / yMax) * 100)}%` : (v) => shortNum(v);

  ctx.font = '10px sans-serif';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  for (let i = 0; i <= CHART.yTicks; i++) {
    const frac = i / CHART.yTicks;
    const y = padT + plotH - frac * plotH;
    ctx.strokeStyle = i === 0 ? 'rgba(15,23,42,.2)' : 'rgba(15,23,42,.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
    ctx.fillStyle = '#64748b';
    ctx.fillText(yLabel(frac * yMax), padL - 6, y);
  }

  const xStep = plotW < 360 ? 6 : 3;
  for (let hh = 0; hh <= 24; hh += xStep) {
    const x = xOf(hh);
    ctx.strokeStyle = hh % 6 === 0 ? 'rgba(15,23,42,.10)' : 'rgba(15,23,42,.04)';
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, padT + plotH);
    ctx.stroke();
    ctx.fillStyle = '#64748b';
    ctx.textAlign = hh === 0 ? 'left' : hh === 24 ? 'right' : 'center';
    ctx.fillText(`${String(hh).padStart(2, '0')}:00`, x, padT + plotH + 11);
  }
  ctx.textAlign = 'left';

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
      ctx.save();
      ctx.lineTo(xOf(24), padT + plotH);
      ctx.lineTo(xOf(0), padT + plotH);
      ctx.closePath();
      const g = ctx.createLinearGradient(0, padT, 0, padT + plotH);
      g.addColorStop(0, 'rgba(37,99,235,.18)');
      g.addColorStop(1, 'rgba(37,99,235,0)');
      ctx.fillStyle = g;
      ctx.fill();
      ctx.restore();
      ctx.beginPath();
      for (let i = 0; i <= seg; i++) {
        const x = xOf((i / seg) * 24);
        const y = yOf(shape[i] * k);
        if (i) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      }
    }
    ctx.strokeStyle = density ? '#2563eb' : 'rgba(100,116,139,.65)';
    ctx.lineWidth = density ? 2.4 : 1.3;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();
    ctx.setLineDash([]);
  }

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
      g.addColorStop(1, 'rgba(37,99,235,0)');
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
    ctx.lineWidth = s.width || 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    if (s.dashed) ctx.setLineDash([4, 3]);
    ctx.stroke();
    if (s.dashed) ctx.setLineDash([]);
  }

  if (now != null && Number.isFinite(Number(now))) {
    const hh = ((Number(now) % 24) + 24) % 24;
    const x = Math.max(padL + 1, Math.min(padL + plotW - 1, xOf(hh)));
    ctx.strokeStyle = 'rgba(239,68,68,.78)';
    ctx.lineWidth = 1.4;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, padT + plotH);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(x, padT, 2.6, 0, Math.PI * 2);
    ctx.fillStyle = '#ef4444';
    ctx.fill();
    const label = `现在 ${String(Math.floor(hh)).padStart(2, '0')}:${String(Math.round((hh % 1) * 60)).padStart(2, '0')}`;
    ctx.font = '10px sans-serif';
    const tw = ctx.measureText(label).width + 10;
    const tx = Math.max(padL, Math.min(x - tw / 2, padL + plotW - tw));
    ctx.fillStyle = 'rgba(239,68,68,.12)';
    ctx.fillRect(tx, padT + 3, tw, 14);
    ctx.fillStyle = '#dc2626';
    ctx.textAlign = 'center';
    ctx.fillText(label, tx + tw / 2, padT + 10);
  }

  ctx.fillStyle = '#64748b';
  ctx.font = '10px sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(density ? '相对密度' : '信号/小时', 2, 7);
}

/* ---------------- Live Tasks & Tasks Overview (Independent View 1) ---------------- */

const liveRuns = new Map();
let renderQueued = false;
const queueRender = () => {
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    try {
      renderLive();
    } catch {
      /* keep SSE alive */
    }
  }, 150);
};

function upsertLive(run) {
  const entry = liveRuns.get(run.id) || { run: null, stream: [], nextAt: null };
  entry.run = run;
  liveRuns.set(run.id, entry);
  queueRender();
}

function updateLiveBadge(count) {
  const b = $('#nav-live-badge');
  if (b) {
    b.textContent = String(count);
    b.classList.toggle('hidden', count <= 0);
  }
}

function renderLive() {
  const host = $('#live-tasks');
  const ids = [...liveRuns.keys()].filter((id) => isLive(liveRuns.get(id).run.state));
  $('#live-count').textContent = `${ids.length} 进行中`;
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
  const title = el('b', 'card-title', '');
  head.append(title);
  const actions = el('div', 'row tight');
  const stop = el('button', 'mini', '停止');
  stop.type = 'button';
  stop.addEventListener('click', async () => {
    await api(`/api/runs/${encodeURIComponent(id)}/stop`, { method: 'POST', body: {} });
    toast('已请求停止');
  });
  const detail = el('button', 'mini primary', '详情');
  detail.type = 'button';
  detail.addEventListener('click', () => openDetail(id));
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
  const cells = [
    ['预计发送', ''],
    ['已发送', 's-ok'],
    ['发送失败', 's-fail'],
  ].map(([label, cls]) => {
    const c = mk();
    c.label.textContent = label;
    if (cls) c.b.className = cls;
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
  card._ui = { title, cells, barInner, canvas, nextLine, nextHint, armLine, stream };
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
  if (ui._sig !== `${total}|${s.sent}|${failed}|${done}`) {
    ui._sig = `${total}|${s.sent}|${failed}|${done}`;
    ui.cells[0].b.textContent = total;
    ui.cells[1].b.textContent = s.sent ?? 0;
    ui.cells[2].b.textContent = failed;
    ui.barInner.style.width = `${(done / Math.max(1, total) * 100).toFixed(1)}%`;
  }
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
    const w = ui.canvas.clientWidth || 500;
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
        { values: expect, color: '#94a3b8', dashed: true },
        { values: run.actualBins || [], color: '#2563eb', fill: 'rgba(37,99,235,.14)' },
        { values: run.failBins || [], color: '#d97706' },
      ],
      mode: 'count',
    });
  }
  const next = entry.nextAt || run.nextAt;
  const nextText = next
    ? `下一条信号 ${hhmm(next)}（按当地曲线等待）`
    : (isLive(run.state) ? '等待排程…' : '');
  if (ui.nextLine.textContent !== nextText) ui.nextLine.textContent = nextText;
  const lateSec = Math.round((Number(timing.lateMaxMs) || 0) / 1000);
  let hint = '';
  if (isLive(run.state)) {
    if (timing.backlog > 0) {
      hint = `追赶中：还有 ${timing.backlog} 条已到点待发${timing.late ? `（已延迟 ${timing.late} 条，最长 ${lateSec} 秒）` : ''}`;
    } else if (timing.late > 0) {
      hint = `已延迟发出 ${timing.late} 条到点信号（最长延迟 ${lateSec} 秒）`;
    }
  }
  const dl = run.delivery || {};
  const shortfall = Number(dl.shortfall) || 0;
  if (shortfall > 0) {
    const gap = `失败 ${shortfall} 条（不重试、不补发）`;
    hint = hint ? `${hint}；${gap}` : gap;
  }
  if (ui.nextHint.textContent !== hint) ui.nextHint.textContent = hint;
  ui.nextHint.classList.toggle('hidden', !hint);

  const live = Array.isArray(run.arms) ? run.arms : [];
  const armText = live.length > 1
    ? live.filter((a) => a.planned > 0).map((a) => `${a.arm.toUpperCase()} ${a.sent}/${a.planned}${a.failed || a.error ? `（失败 ${a.failed + a.error}）` : ''}`).join(' · ')
    : '';
  if (ui.armLine.textContent !== armText) ui.armLine.textContent = armText;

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

function runMiniButtons(r) {
  const id = encodeURIComponent(r.id);
  const stop = el('button', 'mini', '停止');
  stop.type = 'button';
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
  resume.type = 'button';
  resume.disabled = !r.resumable;
  resume.title = r.resumable ? '从停止处继续发送剩余信号' : '无法原地继续；可用「重来」重新发起';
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
  rerun.type = 'button';
  rerun.disabled = isLive(r.state);
  rerun.title = '按原参数重新发起一条新任务';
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
  if (detailId) syncDetailButtons(lastRuns);
}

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

function renderRunsTable(rows) {
  const body = $('#runs-tbl tbody');
  const filtered = filterRunsList(rows, $('#runs-search').value, runsStateFilter);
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

    const sfTd = el('td', 'num');
    sfTd.append(el('span', 's-ok', String(r.stats.sent)), ' / ', el('span', 's-fail', String(r.stats.failed + r.stats.error)));

    const stTd = el('td');
    stTd.append(stateBadge(r.state));

    const detail = el('button', 'mini', '详情');
    detail.type = 'button';
    detail.addEventListener('click', () => openDetail(r.id));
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
  const left = filtered.length - shown.length;
  moreBtn.classList.toggle('hidden', left <= 0);
  if (left > 0) moreBtn.textContent = `显示更多（还有 ${left} 条）`;
  syncLiveFromRows(rows);
}

$('#runs-refresh').addEventListener('click', loadRuns);
$$('#runs-state-pills .seg-btn').forEach((b) => b.addEventListener('click', () => {
  runsStateFilter = b.dataset.state || '';
  $$('#runs-state-pills .seg-btn').forEach((x) => x.classList.toggle('on', x === b));
  renderRunsTable(lastRuns);
}));
$('#runs-search').addEventListener('input', () => renderRunsTable(lastRuns));
$('#runs-more').addEventListener('click', () => {
  runsLimitShown += 40;
  renderRunsTable(lastRuns);
});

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
    if (!app) return toast('先选一个应用模板（没有就去「应用模板」新建）', true);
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
    await loadRuns();
    navigate('tasks');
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

/* ---------------- Task Detail (Independent View 3) & Log Drawer ---------------- */

function setDetailSubtab(sub) {
  $$('#dt-subtabs .seg-btn').forEach((b) => b.classList.toggle('on', b.dataset.sub === sub));
  for (const key of ['overview', 'logs', 'meta']) {
    $(`#dt-panel-${key}`).classList.toggle('hidden', key !== sub);
  }
  if (sub === 'overview' && detailRun) {
    requestAnimationFrame(() => drawTaskCurve($('#dt-curve'), detailRun, 170));
  }
}

$$('#dt-subtabs .seg-btn').forEach((b) => b.addEventListener('click', () => setDetailSubtab(b.dataset.sub)));

function openLogDrawer(row) {
  const text = [
    `时间 ${row.ts}  状态 ${STATUS_TEXT[row.status] || row.status}${row.persisted === false ? `（${row.note || '未落盘'}）` : ''}`,
    `身份 ${row.identity}  地区 ${row.geo}  IP ${row.ip} (${row.ipSource})`,
    row.arm || row.promotion ? `信号 ${row.arm ? String(row.arm).toUpperCase() : '—'}  剧集 ${row.promotion || '—'}${row.promotionName ? `（${row.promotionName}）` : ''}${row.pid ? `  PID ${row.pid}` : ''}` : '',
    `模板 ${row.templateName} (${row.template})  HTTP ${row.httpStatus}  ${row.ms}ms${row.localHour != null ? `  当地 ${String(row.localHour).padStart(2, '0')}:00（${row.tz || '?'}）` : ''}`,
    row.platform || row.cacheState ? `平台 ${row.platform || '—'}  缓存 ${row.cacheState || '—'}` : '',
    row.upstreamHeaders ? `上游头 ${Object.entries(row.upstreamHeaders).map(([k, v]) => `${k}: ${v}`).join(' · ')}` : '',
    row.problems && row.problems.length ? `问题 ${row.problems.join('; ')}` : '',
    row.request ? `\n${row.request.method} ${row.request.url}\n${Object.entries(row.request.headers).map(([k, v]) => `${k}: ${v}`).join('\n')}` : '',
    `\n返回:\n${row.body}`,
  ].filter(Boolean).join('\n');
  $('#dt-log-detail').textContent = text;
  $('#dt-log-drawer-sub').textContent = `${row.geo || '—'} · ${row.arm ? String(row.arm).toUpperCase() : '—'} · HTTP ${row.httpStatus ?? '—'}`;
  $('#log-drawer-backdrop').classList.remove('hidden');
  $('#log-drawer').classList.remove('hidden');
}

function closeLogDrawer() {
  $('#log-drawer-backdrop').classList.add('hidden');
  $('#log-drawer').classList.add('hidden');
  $$('#dt-log-tbl tbody tr.is-selected').forEach((tr) => tr.classList.remove('is-selected'));
}

$('#log-drawer-backdrop').addEventListener('click', closeLogDrawer);
$('#dt-log-close').addEventListener('click', closeLogDrawer);
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !$('#log-drawer').classList.contains('hidden')) closeLogDrawer();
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

function syncDetailButtons(rows) {
  const me = rows.find((r) => r.id === detailId);
  if (!me) return;
  $('#dt-stop').disabled = !isLive(me.state);
  $('#dt-resume').disabled = !me.resumable;
  $('#dt-resume').title = me.resumable ? '从停止处继续发送剩余信号' : '没有可继续的剩余槽位';
  $('#dt-rerun').disabled = isLive(me.state);
}

async function openDetail(id, { skipNav = false } = {}) {
  detailId = id;
  detailRun = null;
  $('#dt-status').value = '';
  closeLogDrawer();
  if (!skipNav) navigate('detail', { id, syncHash: true });
  setDetailSubtab('overview');
  await refreshDetail(true);
}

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
    openDetail(out.run.id);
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
    detailRun = null;
    await loadRuns();
    navigate('tasks');
  } catch (err) {
    toast(err.message, true);
  }
});

async function refreshDetail(reset, more = false) {
  if (!detailId) return;
  const reqId = detailId;
  const seq = ++detailSeq;
  if (reset) closeLogDrawer();
  const tbody = $('#dt-log-tbl tbody');
  const shownBefore = more ? tbody.children.length : 0;
  const status = $('#dt-status').value;
  const limit = more ? 100 : Math.max(100, tbody.children.length || 100);
  const data = await api(`/api/runs/${encodeURIComponent(reqId)}?status=${status}&offset=${shownBefore}&limit=${limit}`);
  if (seq !== detailSeq || detailId !== reqId) return;

  const run = data.run;
  const sum = data.summary;
  detailRun = run;

  $('#dt-title').textContent = run.name || run.templateName || run.id;
  $('#dt-state-badge').replaceChildren(stateBadge(run.state));
  $('#dt-stop').disabled = !isLive(run.state);
  $('#dt-resume').disabled = !run.resumable;
  $('#dt-resume').title = run.resumable ? '从停止处继续发送剩余信号' : '没有可继续的剩余槽位';
  $('#dt-rerun').disabled = isLive(run.state);

  const s = run.stats || {};
  $('#dt-total').textContent = s.total ?? 0;
  $('#dt-ok').textContent = sum.ok;
  $('#dt-fail').textContent = sum.fail + sum.err;
  $('#dt-err').textContent = sum.err;
  $('#dt-rate').textContent = sum.total ? `${sum.rate}%` : '—';
  $('#dt-lat').textContent = `${sum.latency.avg}ms`;
  const done = (s.done || 0) + (s.skipped || 0);
  $('#dt-progress').textContent = `${done}/${s.total ?? '—'}`;

  const curveName = run.curve?.mode === 'custom'
    ? `自定义「${run.curve.name}」${run.curve.tz ? ` @${run.curve.tz}` : ''}`
    : run.curve?.mode === 'preset'
      ? `内置「${run.curve.name}」`
      : '按当地作息';
  const noisePct = Math.round((Number(run.def?.noise) || 0) * 100);
  const days = run.def?.days ?? 0;
  const cap = data.taskRows > 0 ? `${data.taskRows} 行` : '不限';
  const metaPairs = [
    ['任务 ID', run.id],
    ['应用', run.app ? (run.app.name || run.app.id) : (run.templateName || run.templateId)],
    ['目标地区', geoLabel(run.def)],
    ['曲线', curveName],
    ['铺开 / 噪声', `${days > 0 ? `${run.days || days} 天（${run.tz || 'UTC'}）` : '尽快发'}${noisePct > 0 ? ` · 噪声 ±${noisePct}%` : ''}`],
    ['明细落盘', `${data.persisted}/${cap}${data.diskOk ? '' : '（磁盘不足暂停）'}`],
    ['全局并发', data.systemLoad ? `${data.systemLoad.inflight}/${data.systemLoad.budget}${data.systemLoad.level < 1 ? `（保护 ${Math.round(data.systemLoad.level * 100)}%）` : ''}` : '—'],
    ['时间区间', `${fmtDate(run.startedAt)}${run.endedAt ? ` → ${fmtDate(run.endedAt)}` : ''}`],
  ];
  const mFrag = document.createDocumentFragment();
  for (const [k, v] of metaPairs) {
    const item = el('div', 'meta-item');
    item.append(el('span', '', k), el('b', '', v));
    mFrag.append(item);
  }
  $('#dt-meta-grid').replaceChildren(mFrag);
  $('#dt-meta').textContent = metaPairs.map(([k, v]) => `${k} ${v}`).join(' · ');

  const rangeNote = days > 0 && run.rangeStart && run.rangeEnd ? `计划区间 ${fmtDate(run.rangeStart)} → ${fmtDate(run.rangeEnd)}` : '';
  const timing = run.timing || {};
  const lateSec = Math.round((Number(timing.lateMaxMs) || 0) / 1000);
  const dl = run.delivery || {};
  const shortfall = Number(dl.shortfall) || 0;
  const gapNote = shortfall > 0 ? `失败 ${shortfall} 条（不重试、不补发）` : '';
  const catchUp = timing.backlog > 0
    ? `追赶中：${timing.backlog} 条已到点待发${timing.late ? `（已延迟 ${timing.late} 条，最长 ${lateSec} 秒）` : ''}`
    : timing.late > 0
      ? `到点信号全部发出（${timing.late} 条延迟发出，最长 ${lateSec} 秒）`
      : '';
  $('#dt-plan-meta').textContent = [
    rangeNote,
    run.perDay && run.perDay.length ? `每天 ${run.perDay.map((d) => d.count).join(' / ')} 条` : '',
    catchUp,
    gapNote,
  ].filter(Boolean).join(' · ');
  $('#dt-plan-meta').classList.toggle('warn', Boolean(gapNote));

  if (!$('#dt-panel-overview').classList.contains('hidden')) {
    drawTaskCurve($('#dt-curve'), run, 170);
  }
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
      openLogDrawer(r);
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
        ? '运行中：明细含重启前磁盘记录与本会话新行'
        : data.capped
          ? '运行中：明细仅保留本会话最近 2000 行'
          : '运行中：明细来自本会话'
      : data.ledger.truncated
        ? '明细已截断：仅保留最近部分行'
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

function drawTaskCurve(canvas, run, height = 170) {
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
    ctx.fillStyle = '#64748b';
    ctx.font = '12px sans-serif';
    ctx.fillText(run.instant ? '尽快发模式（未按曲线铺开）' : '等待开始…', 14, height / 2);
    return;
  }
  const shape = run.curveShape || null;
  const scale = shape && expect.length ? Math.max(...expect) / Math.max(...shape, 1e-9) : 0;
  const timing = run.timing || {};
  drawCurveChart(ctx, w, height, {
    shape,
    scale,
    now: timing.nowHour != null ? timing.nowHour : null,
    series: [
      { values: expect, color: '#94a3b8', dashed: true },
      { values: actual, color: '#2563eb', fill: 'rgba(37,99,235,.14)' },
      { values: fail, color: '#d97706' },
    ],
    mode: 'count',
  });
}

/* ---------------- SSE & Background Polling ---------------- */

function setLiveStatus(on) {
  sseConnected = Boolean(on);
  $('#live').classList.toggle('on', sseConnected);
  const mob = $('#live-mobile');
  if (mob) mob.classList.toggle('on', sseConnected);
}

const es = new EventSource(appUrl('/api/events'));
es.onopen = () => setLiveStatus(true);
es.onerror = () => setLiveStatus(false);
es.onmessage = (ev) => {
  const e = JSON.parse(ev.data);
  if (e.type === 'start') {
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
    if (currentView === 'detail' && detailId === e.run) refreshDetail(true);
  }
};

boot().catch((err) => toast(`启动失败：${err.message}`, true));

function redrawVisibleCanvases() {
  if (currentView === 'curves') drawEditor();
  if (currentView === 'create') refreshCurvePreview(true);
  if (currentView === 'tasks') {
    for (const card of $$('#live-tasks .live-card')) {
      if (card._ui) card._ui._chartSig = '';
    }
    renderLive();
  }
  if (currentView === 'detail' && detailRun && !$('#dt-panel-overview').classList.contains('hidden')) {
    drawTaskCurve($('#dt-curve'), detailRun, 170);
  }
}

let resizeTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(redrawVisibleCanvases, 160);
});

let pollTick = 0;
setInterval(() => {
  if (document.hidden) return;
  pollTick++;
  loadSystem();
  const hasLive = [...liveRuns.values()].some((en) => isLive(en.run?.state));
  if (currentView === 'tasks' && (hasLive || !sseConnected || pollTick % 3 === 0)) loadRuns();
  if (currentView === 'detail' && detailId && detailRun && isLive(detailRun.state)) {
    const firstPage = ($('#dt-log-tbl tbody').children.length || 0) <= 100;
    if (firstPage && pollTick % 2 === 0) refreshDetail(false);
  }
}, 4000);
