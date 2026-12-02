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

let meta = { fields: [], platforms: [], geos: [] };
let templates = [];
let fillSeq = 0;
let currentTpl = null;
let lastFocus = null;
let checkTotal = 0;
let checkDone = 0;
let logOffset = 0;
let activeRun = null;

const STATUS_TEXT = { sent: '成功', failed: '判失败', error: '异常' };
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

/* ---------------- tabs ---------------- */

$$('#tabs button').forEach((b) => b.addEventListener('click', () => {
  $$('#tabs button').forEach((x) => x.classList.toggle('on', x === b));
  $$('.tab').forEach((t) => t.classList.toggle('on', t.id === `tab-${b.dataset.tab}`));
  if (b.dataset.tab === 'proxy') loadProxies();
  if (b.dataset.tab === 'stats') loadStats();
  if (b.dataset.tab === 'log') loadLog(true);
  if (b.dataset.tab === 'tpl') loadTemplates();
}));

/* ---------------- boot ---------------- */

async function boot() {
  meta = await api('/api/meta');
  fillGeos($('#run-geo'), true);
  drawer.renderFields('');
  await loadTemplates();
  await loadSchedulePreview();
  $('#live').classList.add('on');
}

function fillGeos(sel, withAll) {
  sel.innerHTML = '';
  if (withAll) sel.append(Object.assign(el('option', '', '全部地区'), { value: 'all' }));
  for (const g of meta.geos) sel.append(Object.assign(el('option', '', `${g.cc} · ${g.lang}`), { value: g.cc }));
}

/* ---------------- proxies ---------------- */

$('#proxy-add').addEventListener('click', async () => {
  try {
    const out = await api('/api/proxies', { method: 'POST', body: { text: $('#proxy-text').value } });
    $('#proxy-out').textContent = `新增 ${out.added}，跳过 ${out.skipped}`;
    $('#proxy-text').value = '';
    loadProxies();
  } catch (err) {
    toast(err.message, true);
  }
});

async function loadProxies() {
  const data = await api('/api/proxies');
  const c = data.stats.counts;
  $('#proxy-sum').textContent = `可用 ${c.ok} / 共 ${c.total} · 住宅 ${c.residential}`;
  const body = $('#proxy-tbl tbody');
  body.innerHTML = '';
  for (const r of data.rows) {
    const tr = el('tr');
    const chk = el('input');
    chk.type = 'checkbox';
    chk.value = r.key;
    const td0 = el('td');
    td0.append(chk);
    const state = el('td', r.state === 'ok' ? 's-ok' : r.state === 'bad' ? 's-err' : '', r.state === 'ok' ? '正常' : r.state === 'bad' ? '异常' : '未检');
    tr.append(td0, el('td', 'mono', r.key), el('td', '', r.ip || '—'), el('td', '', r.geo || '—'),
      el('td', '', (r.org || '—').slice(0, 28)), el('td', '', r.residential == null ? '—' : r.residential ? '住宅' : '机房'),
      el('td', '', r.latency != null ? `${r.latency}ms` : '—'), state, el('td', '', String(r.sent || 0)));
    const again = el('button', 'mini', '重测');
    again.addEventListener('click', async () => {
      again.disabled = true;
      await api('/api/proxies/check', { method: 'POST', body: { keys: [r.key], concurrency: 1 } });
      loadProxies();
    });
    const del = el('button', 'mini', '删');
    del.addEventListener('click', async () => {
      await api('/api/proxies', { method: 'DELETE', body: { keys: [r.key] } });
      loadProxies();
    });
    const td = el('td');
    td.append(again, del);
    tr.append(td);
    if (r.error) tr.title = r.error;
    body.append(tr);
  }
}

async function runCheck(only) {
  const keys = only === 'bad'
    ? $$('#proxy-tbl tbody input:checked').map((i) => i.value)
    : undefined;
  if (only === 'bad' && !keys.length) {
    // fall back to every currently failing one
  }
  try {
    await api('/api/proxies/check', { method: 'POST', body: { keys } });
    toast('体检完成');
    loadProxies();
  } catch (err) {
    toast(err.message, true);
  }
}
$('#proxy-check').addEventListener('click', () => runCheck());

/* ---------------- templates ---------------- */

async function loadTemplates() {
  templates = (await api('/api/templates')).rows;
  const sel = $('#tpl-list');
  sel.innerHTML = '';
  for (const t of templates) sel.append(Object.assign(el('option', '', t.name), { value: t.id }));
  if (templates.length) {
    const keep = templates.find((t) => t.id === currentTpl) || templates[0];
    sel.value = keep.id;
    openTemplate(keep);
  } else {
    currentTpl = null;
    $('#tpl-form').querySelectorAll('input,textarea,select').forEach((i) => (i.value = ''));
    tplRows.clear();
  }
  const runSel = $('#run-template');
  runSel.innerHTML = '';
  for (const t of templates) runSel.append(Object.assign(el('option', '', t.name), { value: t.id }));
  loadFill();
}

/* Fill preview for the send screen: which slots are fixed, which get
 * substituted, and by what. Identities are minted per signal, so this is the
 * only place the request shape is shown before a run. */
async function loadFill() {
  const box = $('#run-fill');
  const id = $('#run-template').value;
  if (!id) {
    box.innerHTML = '';
    return;
  }
  const seq = ++fillSeq;
  const cc = $('#run-geo').value;
  box.innerHTML = '<p class="hint">预览中…</p>';
  let data;
  try {
    data = await api(`/api/templates/${encodeURIComponent(id)}/fill`, { method: 'POST', body: { cc } });
  } catch (err) {
    if (seq === fillSeq) box.innerHTML = `<p class="hint">${esc(err.message)}</p>`;
    return;
  }
  if (seq !== fillSeq) return; // a newer selection already ran
  box.innerHTML = '';

  const head = el('div', 'fill-head');
  head.append(el('b', '', `${data.method} ${data.base}`));
  if (data.identity) {
    head.append(el('span', 'meta', `样本身份 ${data.identity.geo} · ${data.identity.ip}`));
  }
  const toggle = el('button', 'mini', '收起');
  head.append(toggle);
  const bodyBox = el('div', 'fill-body');
  toggle.addEventListener('click', () => {
    const off = bodyBox.classList.toggle('hidden');
    toggle.textContent = off ? '展开' : '收起';
  });
  box.append(head, bodyBox);

  const legend = el('p', 'hint');
  legend.innerHTML = '<span class="tag fixed">固定</span> 原样发出 · <span class="tag sub">替换</span> 每次发射按身份填充';
  bodyBox.append(legend);
  if ($('#run-geo').value === 'all') legend.append(el('span', 'meta', ' · 地区选“全部”时每条国别随机，此处只是一例'));

  const row = (label, cell, kind) => {
    const r = el('div', `fill-row ${kind}`);
    r.append(el('span', 'fill-name', label), el('span', 'fill-val', cell.out || '—'));
    if (cell.filled) {
      r.append(el('span', 'tag sub', `← ${cell.by.map((b) => `{{${b}}}`).join(' ')}`));
      if (cell.raw !== cell.out) r.append(el('span', 'fill-raw', `原值 ${cell.raw}`));
    } else {
      r.append(el('span', 'tag fixed', '固定'));
    }
    return r;
  };

  const q = el('div');
  q.append(el('h4', '', '查询参数'));
  if (!data.query.length) q.append(el('p', 'hint', '无'));
  data.query.forEach((c) => q.append(row(c.name, c, c.filled ? 'is-sub' : 'is-fixed')));

  const h = el('div');
  h.append(el('h4', '', '请求头'));
  if (!data.headers.length) h.append(el('p', 'hint', '无'));
  data.headers.forEach((c) => h.append(row(c.name, c, c.filled ? 'is-sub' : 'is-fixed')));

  bodyBox.append(q, h);

  if (data.body) {
    const b = el('div');
    b.append(el('h4', '', `正文（${data.body.type}）`));
    b.append(row('body', data.body, data.body.filled ? 'is-sub' : 'is-fixed'));
    bodyBox.append(b);
  }

  const ok = el('p', 'hint');
  ok.textContent = `成功判据：HTTP ${data.success.status}${data.success.body ? ` 且正文含 “${data.success.body}”` : ''}`;
  bodyBox.append(ok);
}

$('#tpl-list').addEventListener('change', (e) => {
  const t = templates.find((x) => x.id === e.target.value);
  if (t) openTemplate(t);
});

function openTemplate(t) {
  currentTpl = t.id;
  $('#t-name').value = t.name;
  $('#t-kind').value = t.kind || 'ctv';
  $('#t-url').value = t.url;
  $('#t-method').value = t.method;
  $('#t-status').value = t.successStatus;
  $('#t-sbody').value = t.successBody;
  $('#t-bodytype').value = t.bodyType;
  $('#t-body').value = t.body;
  $('#t-notes').value = t.notes;
  $('#t-json-all').checked = t.successJsonMode === 'all';
  tplRows.clear();
  t.query.forEach((p) => tplRows.add('query', ...p));
  t.headers.forEach((p) => tplRows.add('headers', ...p));
  Object.entries(t.successJson).forEach(([k, v]) => tplRows.add('json', k, v));
  $('#tpl-msg').textContent = '';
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

$('#tpl-new').addEventListener('click', () => {
  currentTpl = null;
  $('#tpl-form').querySelectorAll('input[type=text],input:not([type]),textarea').forEach((i) => (i.value = ''));
  $('#tpl-name').value = '新模板';
  tplRows.clear();
  tplRows.add('headers', 'User-Agent', '{{ua}}');
  tplRows.add('headers', 'Accept-Language', '{{lang}}');
});

$('#tpl-save').addEventListener('click', async () => {
  const msg = $('#tpl-msg');
  const payload = {
    id: currentTpl || undefined,
    name: $('#t-name').value,
    url: $('#t-url').value,
    method: $('#t-method').value,
    kind: $('#t-kind').value,
    successStatus: $('#t-status').value,
    successBody: $('#t-sbody').value,
    bodyType: $('#t-bodytype').value,
    body: $('#t-body').value,
    notes: $('#t-notes').value,
    successJsonMode: $('#t-json-all').checked ? 'all' : 'any',
    query: tplRows.map.query.map((r) => [r.k.value, r.v.value]),
    headers: tplRows.map.headers.map((r) => [r.k.value, r.v.value]),
    successJson: Object.fromEntries(tplRows.map.json.filter((r) => r.k.value).map((r) => [r.k.value, r.v.value])),
  };
  try {
    const out = await api('/api/templates', { method: 'POST', body: payload });
    currentTpl = out.row.id;
    msg.textContent = '已保存';
    msg.className = 'msg good';
    await loadTemplates();
  } catch (err) {
    msg.textContent = err.message;
    msg.className = 'msg bad';
  }
});

$('#tpl-del').addEventListener('click', async () => {
  if (!currentTpl) return;
  await api(`/api/templates/${encodeURIComponent(currentTpl)}`, { method: 'DELETE' });
  currentTpl = null;
  toast('已删除模板');
  loadTemplates();
});

$('#tpl-preview-btn').addEventListener('click', async () => {
  if (!currentTpl) return toast('先保存模板', true);
  const out = await api(`/api/templates/${encodeURIComponent(currentTpl)}/preview`, { method: 'POST', body: {} });
  const r = out.preview.request;
  drawer.setPreview(`${r.method} ${r.url}\n\n${Object.entries(r.headers).map(([k, v]) => `${k}: ${v}`).join('\n')}${r.body ? `\n\n${r.body}` : ''}`);
});

$('#tpl-probe').addEventListener('click', async () => {
  if (!currentTpl) return toast('先保存模板', true);
  const pre = $('#tpl-probe-out');
  pre.textContent = '发送中…';
  try {
    const out = await api(`/api/templates/${encodeURIComponent(currentTpl)}/probe`, { method: 'POST', body: {} });
    pre.textContent = `【${out.ok ? '成功' : '失败'}】HTTP ${out.httpStatus} ${out.ms}ms\n${out.problems.join('; ')}\n\n${out.body.slice(0, 2000)}`;
  } catch (err) {
    pre.textContent = err.message;
  }
});

/* ---------------- field drawer ---------------- */

const drawer = {
  fields: [],
  renderFields(filter) {
    const host = $('#field-list');
    host.innerHTML = '';
    if (!meta.fields) return;
    const needle = (filter || '').toLowerCase();
    for (const f of meta.fields) {
      if (needle && !`${f.key} ${f.header || ''} ${f.sample}`.toLowerCase().includes(needle)) continue;
      const b = el('button', f.header ? 'hdr' : '', f.key);
      b.title = `${f.sample}${f.header ? `\n头：${f.header}` : ''}`;
      b.addEventListener('click', () => insert(`{{${f.key}}}`));
      host.append(b);
    }
  },
  setPreview(text) {
    $('#tpl-preview').textContent = text;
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

/* ---------------- run ---------------- */

$('#run-template').addEventListener('change', loadFill);
$('#run-geo').addEventListener('change', loadFill);

$('#run-spread').addEventListener('change', (e) => {
  $('#run-delay-wrap').classList.toggle('hidden', e.target.checked);
  $('#run-window-wrap').classList.toggle('hidden', !e.target.checked);
  $('#run-hint').textContent = e.target.checked
    ? '每条按所在国的本地时钟曲线落点。窗口内越接近当地晚间越密，窗口留空则按批量大小自动。'
    : '按固定间隔顺序发送，不看当地几点。';
  if (e.target.checked) loadSchedulePreview();
});
$('#run-hint').textContent = '每条按所在国的本地时钟曲线落点。窗口内越接近当地晚间越密，窗口留空则按批量大小自动。';

/* Planned vs actual local-hour chart. The plan comes from /api/schedule
 * (same planner the run uses), the actual bars accumulate from the live run
 * — so after a run you can see the two match instead of trusting the label. */
let hourPlan = Array(24).fill(0);
let hourActual = Array(24).fill(0);

async function loadSchedulePreview() {
  if (!$('#run-spread').checked) {
    hourPlan = Array(24).fill(0);
    drawHourChart();
    $('#hour-note').textContent = '当前为固定间隔模式，不按当地作息落点。';
    return;
  }
  const geo = $('#run-geo').value;
  const count = Number($('#run-count').value) || 240;
  const conc = Number($('#run-conc').value) || 24;
  const win = Number($('#run-window').value) || '';
  try {
    const data = await api(`/api/schedule?geo=${encodeURIComponent(geo)}&count=${count}&concurrency=${conc}${win ? `&window=${win}` : ''}`);
    hourPlan = data.bins;
    drawHourChart();
    $('#hour-note').textContent = `按当地作息计划的落点分布（${geo === 'all' ? '全部地区' : geo}，窗口 ${data.hours.toFixed(2)} 小时）。开始后叠加实际发出的当地小时。`;
  } catch {
    /* preview is best-effort */
  }
}

function drawHourChart() {
  const canvas = $('#hour-canvas');
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 600;
  const h = 90;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);
  const maxPlan = Math.max(1, ...hourPlan);
  const bw = w / 24;
  for (let i = 0; i < 24; i++) {
    const ph = (hourPlan[i] / maxPlan) * (h - 16);
    ctx.fillStyle = '#3a5677';
    ctx.fillRect(i * bw + 1, h - 14 - ph, bw - 2, ph);
    if (hourActual[i] > 0) {
      const ah = (hourActual[i] / maxPlan) * (h - 16);
      ctx.fillStyle = i >= 18 || i <= 1 ? '#4ea1ff' : '#7f95ad';
      ctx.fillRect(i * bw + 1, h - 14 - Math.min(ah, h - 16), bw - 2, Math.min(ah, h - 16));
    }
  }
  ctx.fillStyle = '#8496a8';
  ctx.font = '9px sans-serif';
  for (let i = 0; i < 24; i += 4) ctx.fillText(String(i), i * bw + 1, h - 2);
}
['#run-geo', '#run-count', '#run-conc', '#run-window'].forEach((sel) => {
  $(sel).addEventListener('change', loadSchedulePreview);
});

$('#run-start').addEventListener('click', async () => {
  try {
    const body = {
      templateId: $('#run-template').value,
      geoMode: $('#run-geo').value,
      count: Number($('#run-count').value),
      concurrency: Number($('#run-conc').value),
      retries: Number($('#run-retry').value),
      recordMode: $('#run-record').value,
      spread: $('#run-spread').checked,
      spreadHours: Number($('#run-window').value) || undefined,
      delayMs: Number($('#run-delay').value),
    };
    const out = await api('/api/runs', { method: 'POST', body });
    activeRun = out.run.id;
    $('#run-stop').disabled = false;
    $('#run-start').disabled = true;
    $('#stream').innerHTML = '';
    resetLive(out.run.stats);
    hourActual = Array(24).fill(0);
    hourPlan = out.run.planBins && out.run.planBins.some((v) => v > 0) ? out.run.planBins : hourPlan;
    drawHourChart();
    $('#run-current').textContent = `运行 ${out.run.id} · ${out.run.templateName} · 共 ${out.run.stats.total}`;
    toast('已开始');
    loadRuns();
  } catch (err) {
    toast(err.message, true);
  }
});

$('#run-stop').addEventListener('click', async () => {
  if (!activeRun) return;
  await api(`/api/runs/${activeRun}/stop`, { method: 'POST', body: {} });
  toast('已请求停止');
});

function resetLive(stats) {
  $('#live-sent').textContent = stats.sent || 0;
  $('#live-fail').textContent = stats.failed || 0;
  $('#live-err').textContent = stats.error || 0;
  $('#live-left').textContent = stats.total || 0;
  $('#live-bar').style.width = '0%';
}

async function loadRuns() {
  const data = await api('/api/runs');
  const body = $('#runs-tbl tbody');
  body.innerHTML = '';
  const RECORD_TEXT = { all: '全部', fail: '仅失败', none: '不记录' };
  for (const r of data.rows.slice(0, 30)) {
    const done = r.stats.done + r.stats.skipped;
    const tr = el('tr');
    tr.append(
      el('td', '', fmtTime(r.startedAt)),
      el('td', '', r.templateName || r.templateId),
      el('td', '', (r.def && r.def.geoMode) || '—'),
      el('td', '', `${done}/${r.stats.total}`),
      el('td', '', ``),
      el('td', '', RECORD_TEXT[(r.def && r.def.recordMode) || 'all'] || '—'),
      el('td', '', ({ running: '进行中', stopping: '停止中', stopped: '已停', finished: '完成', pending: '待开始' })[r.state] || r.state),
    );
    tr.children[4].innerHTML = `<span class="s-ok">${r.stats.sent}</span> / <span class="s-fail">${r.stats.failed + r.stats.error}</span>`;
    body.append(tr);
  }
  const live = data.rows.find((r) => r.id === activeRun && (r.state === 'running' || r.state === 'stopping'));
  if (!live) {
    $('#run-stop').disabled = true;
    $('#run-start').disabled = false;
  }
}

/* ---------------- stats ---------------- */

async function loadStats() {
  const d = await api('/api/stats');
  const s = d.ledger;
  $('#st-total').textContent = `${s.total} 条${s.ephemeral ? `（含 ${s.ephemeral} 条未落盘）` : ''}`;
  $('#st-ok').textContent = s.ok;
  $('#st-fail').textContent = s.fail;
  $('#st-err').textContent = s.err;
  $('#st-rate').textContent = `${s.rate}%`;
  $('#st-lat').textContent = `${s.latency.avg}ms`;
  fillGeoTable('#st-geo', s.byGeo);
  fillGeoTable('#st-tpl', s.byTemplate);
  drawBars($('#hour-total'), s.byHour);
  await refreshKpis();
}

function fillGeoTable(sel, by) {
  const body = $(`${sel} tbody`);
  body.innerHTML = '';
  const rows = Object.entries(by).sort((a, b) => b[1].total - a[1].total);
  for (const [k, v] of rows) {
    const tr = el('tr');
    tr.append(el('td', '', k), el('td', 's-ok', String(v.ok)), el('td', 's-fail', String(v.fail)), el('td', 's-err', String(v.err)), el('td', '', pct(v.ok, v.total)));
    body.append(tr);
  }
}

async function refreshKpis() {
  const d = await api('/api/stats');
  const c = d.proxies || {};
  void c;
}

/* ---------------- charts ---------------- */

function drawBars(canvas, bins) {
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);
  const max = Math.max(1, ...bins);
  const bw = w / 24;
  bins.forEach((v, i) => {
    const bh = (v / max) * (h - 14);
    ctx.fillStyle = i >= 18 || i <= 1 ? '#4ea1ff' : '#3a5677';
    ctx.fillRect(i * bw + 1, h - 12 - bh, bw - 2, bh);
  });
  ctx.fillStyle = '#8496a8';
  ctx.font = '9px sans-serif';
  for (let i = 0; i < 24; i += 4) ctx.fillText(String(i), i * bw + 1, h - 2);
}

/* ---------------- log ---------------- */

async function loadLog(reset) {
  if (reset) {
    logOffset = 0;
    $('#log-detail').classList.add('hidden');
  }
  const status = $('#log-status').value;
  const data = await api(`/api/ledger?status=${status}&offset=${logOffset}&limit=100`);
  const body = $('#log-tbl tbody');
  if (reset) body.innerHTML = '';
  for (const r of data.rows) {
    const tr = el('tr');
    tr.append(
      el('td', '', fmtTime(r.ts)),
      el('td', r.status === 'sent' ? 's-ok' : r.status === 'failed' ? 's-fail' : 's-err', STATUS_TEXT[r.status] || r.status),
      el('td', '', r.geo || '—'),
      el('td', '', r.localHour != null ? `${String(r.localHour).padStart(2, '0')}:00` : '—'),
      el('td', '', r.ip || '—'),
      el('td', '', r.templateName || r.template || '—'),
      el('td', '', String(r.httpStatus ?? '—')),
      el('td', '', r.ms != null ? `${r.ms}ms` : '—'),
      el('td', '', (r.body || '').slice(0, 40)),
    );
    tr.addEventListener('click', () => {
      const box = $('#log-detail');
      box.classList.remove('hidden');
      box.textContent = [
        `时间 ${r.ts}  状态 ${STATUS_TEXT[r.status] || r.status}${r.persisted === false ? '（未落盘，仅本会话）' : ''}`,
        `身份 ${r.identity}  地区 ${r.geo}  IP ${r.ip} (${r.ipSource})  代理 ${r.proxy}`,
        `模板 ${r.templateName} (${r.template})  HTTP ${r.httpStatus}  ${r.ms}ms${r.localHour != null ? `  当地 ${String(r.localHour).padStart(2, '0')}:00（${r.tz || '?'}）` : ''}`,
        r.problems.length ? `问题 ${r.problems.join('; ')}` : '',
        r.request ? `\n${r.request.method} ${r.request.url}\n${Object.entries(r.request.headers).map(([k, v]) => `${k}: ${v}`).join('\n')}` : '',
        `\n返回:\n${r.body}`,
      ].filter(Boolean).join('\n');
    });
    body.append(tr);
  }
  logOffset += data.rows.length;
  $('#log-more').disabled = logOffset >= data.total;
}

$('#log-refresh').addEventListener('click', () => loadLog(true));
$('#log-status').addEventListener('change', () => loadLog(true));
$('#log-more').addEventListener('click', () => loadLog(false));
$('#log-clear').addEventListener('click', async () => {
  await api('/api/ledger', { method: 'DELETE' });
  toast('已清空明细（旧数据留在 ledger.jsonl.bak.json）');
  loadLog(true);
});

/* ---------------- SSE ---------------- */

const es = new EventSource(appUrl('/api/events'));
es.onmessage = (ev) => {
  const e = JSON.parse(ev.data);
  if (e.type === 'start' || e.type === 'progress') {
    const s = e.stats || {};
    if (e.type === 'progress' && s.total != null) {
      $('#live-sent').textContent = s.sent;
      $('#live-fail').textContent = s.failed;
      $('#live-err').textContent = s.error;
      $('#live-left').textContent = Math.max(0, s.total - s.done - (s.skipped || 0));
      $('#live-bar').style.width = `${((s.done / Math.max(1, s.total)) * 100).toFixed(1)}%`;
    }
  }
  if (e.type === 'slot') {
    const li = el('li');
    const cls = e.status === 'sent' ? 'ok' : e.status === 'failed' ? 'fail' : 'err';
    li.append(el('span', 't', fmtTime(new Date().toISOString())), el('span', cls, STATUS_TEXT[e.status] || e.status), el('span', '', `#${e.slot}`), el('span', '', e.geo || ''), el('span', 'mono', e.label || ''));
    if (e.localHour != null) li.append(el('span', '', `当地 ${String(e.localHour).padStart(2, '0')}:00`));
    if (e.persisted === false) li.append(el('span', 'dimtag', '未落盘'));
    if (e.problems && e.problems.length) li.append(el('span', 'err', e.problems[0]));
    const list = $('#stream');
    list.prepend(li);
    while (list.children.length > 120) list.lastChild.remove();
    if (e.localHour != null) {
      hourActual[e.localHour]++;
      drawHourChart();
    }
  }
  if (e.type === 'end' || e.type === 'run-error') {
    if (e.type === 'run-error') toast(`运行出错：${e.error}`, true);
    activeRun = null;
    $('#run-stop').disabled = true;
    $('#run-start').disabled = false;
    loadRuns();
  }
  if (e.type === 'check') {
    checkTotal = e.total;
    checkDone = e.done;
    $('#check-bar').style.width = `${((e.done / Math.max(1, e.total)) * 100).toFixed(1)}%`;
  }
  if (e.type === 'check-end') {
    $('#check-bar').style.width = '100%';
    setTimeout(() => ($('#check-bar').style.width = '0%'), 1600);
  }
};
es.onerror = () => $('#live').classList.remove('on');

boot().catch((err) => toast(`启动失败：${err.message}`, true));
setInterval(() => {
  if ($('#tab-run').classList.contains('on')) loadRuns();
}, 4000);
