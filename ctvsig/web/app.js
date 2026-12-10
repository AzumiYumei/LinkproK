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
let templates = [];
let curves = [];
let presets = [];
let fillSeq = 0;
let currentTpl = null;
let lastFocus = null;
let detailId = null;
let detailOffset = 0;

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

/* ---------------- tabs ---------------- */

$$('#tabs button').forEach((b) => b.addEventListener('click', () => {
  $$('#tabs button').forEach((x) => x.classList.toggle('on', x === b));
  $$('.tab').forEach((t) => t.classList.toggle('on', t.id === `tab-${b.dataset.tab}`));
  if (b.dataset.tab === 'curve') {
    if (!curveNodes.length) newCurve();
    loadCurves();
    drawEditor();
  }
  if (b.dataset.tab === 'stats') loadStatsTable();
  if (b.dataset.tab === 'tpl') loadTemplates();
}));

/* ---------------- boot ---------------- */

async function boot() {
  meta = await api('/api/meta');
  fillGeos();
  applyLimits();
  drawer.renderFields('');
  fillTzOptions();
  await loadTemplates();
  await loadPresets();
  await loadCurves();
  await refreshRunOptions();
  await loadRuns();
  $('#live').classList.add('on');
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
  set('#run-rows', 'maxTaskRows');
  const c = $('#run-count');
  if (c && lim.maxCount) c.title = `单条任务上限 ${lim.maxCount} 条（服务端限制）`;
  const r = $('#run-rows');
  if (r && lim.maxTaskRows) r.title = `单条任务落盘明细上限 ${lim.maxTaskRows} 条（0 = 不落盘）`;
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

async function loadFill() {
  const box = $('#run-fill');
  const id = $('#run-template').value;
  if (!id) {
    box.innerHTML = '';
    return;
  }
  const seq = ++fillSeq;
  const first = readGeos()[0];
  const cc = first && first.cc !== 'ALL' ? first.cc : null; // `all` previews on a random country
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
  if (!cc) legend.append(el('span', 'meta', ' · 地区留空或为 all 时按密度随机，此处只是一例'));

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
  $('#t-arm').value = t.arm || (t.kind === 'mobile' ? 'vta' : 'ctv');
  $('#t-os').value = osText(t.os);
  $('#t-url').value = t.url;
  $('#t-method').value = t.method;
  $('#t-status').value = t.successStatus;
  $('#t-sbody').value = t.successBody;
  $('#t-bodytype').value = t.bodyType;
  $('#t-body').value = t.body;
  $('#t-notes').value = t.notes;
  const ex = t.expect || {};
  $('#t-bound').value = Array.isArray(ex.bound) ? ex.bound.join(',') : '';
  $('#t-forbid').value = Array.isArray(ex.forbid) ? ex.forbid.join(',') : '';
  $('#t-json-all').checked = t.successJsonMode === 'all';
  tplRows.clear();
  t.query.forEach((p) => tplRows.add('query', ...p));
  t.headers.forEach((p) => tplRows.add('headers', ...p));
  Object.entries(t.successJson).forEach(([k, v]) => tplRows.add('json', k, v));
  $('#tpl-msg').textContent = '';
}

const readList = (text) => String(text || '').split(',').map((s) => s.trim()).filter(Boolean);

/** Empty list fields mean "use the arm default", so they are omitted. */
function expectPayload() {
  const out = {};
  const bound = readList($('#t-bound').value);
  const forbid = readList($('#t-forbid').value);
  if (bound.length) out.bound = bound;
  if (forbid.length) out.forbid = forbid;
  return Object.keys(out).length ? out : null;
}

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
  $('#t-name').value = '新模板';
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
    arm: $('#t-arm').value,
    os: readOs($('#t-os').value),
    successStatus: $('#t-status').value,
    successBody: $('#t-sbody').value,
    bodyType: $('#t-bodytype').value,
    body: $('#t-body').value,
    notes: $('#t-notes').value,
    successJsonMode: $('#t-json-all').checked ? 'all' : 'any',
    expect: expectPayload() || undefined,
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
    await refreshRunOptions();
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

/* ================= curves (SignalHub-style editor) ================= */

let curveNodes = []; // current editing buffer: [[h,w,b],...]
let currentCurve = null; // the saved curve being edited, null = unsaved

async function loadCurves() {
  curves = (await api('/api/curves')).rows;
  $('#curve-count').textContent = `${curves.length} 条`;
  const body = $('#curve-tbl tbody');
  body.innerHTML = '';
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
      refreshRunOptions();
    });
    const td = el('td');
    td.append(edit, ' ', use, ' ', del);
    tr.append(nameTd, el('td', '', c.tz || '跟随地区'), el('td', '', shapeText(c.nodes)), el('td', '', fmtDate(c.updatedAt)), td);
    body.append(tr);
  }
  refreshRunOptions();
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
  $$('#tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === 'run'));
  $$('.tab').forEach((t) => t.classList.toggle('on', t.id === 'tab-run'));
  refreshCurvePreview();
  toast(`已选择曲线「${c.name}」`);
}

/* edit geometry: canvas maps 0..24 h horizontally and 0..1 vertically */
const EDIT = { pad: { l: 34, r: 12, t: 14, b: 22 }, h: 230 };
let curveSelected = 0;
let dragIndex = null;

/** Metrics only — never touches canvas size (resizing clears the bitmap). */
function editorMetrics() {
  const canvas = $('#curve-canvas');
  const w = canvas.clientWidth || 600;
  const plotW = w - EDIT.pad.l - EDIT.pad.r;
  const plotH = EDIT.h - EDIT.pad.t - EDIT.pad.b;
  return { w, plotW, plotH, x: (hh) => EDIT.pad.l + (hh / 24) * plotW, y: (v) => EDIT.pad.t + (1 - v) * plotH };
}

function drawEditor() {
  if (!curveNodes.length) return;
  const canvas = $('#curve-canvas');
  const { w, plotW, plotH, x, y } = editorMetrics();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = w * dpr;
  canvas.height = EDIT.h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, EDIT.h);
  // grid
  ctx.strokeStyle = '#253040';
  ctx.fillStyle = '#8496a8';
  ctx.font = '9px sans-serif';
  for (let q = 0; q <= 4; q++) {
    const gy = EDIT.pad.t + (q / 4) * plotH;
    ctx.beginPath();
    ctx.moveTo(EDIT.pad.l, gy);
    ctx.lineTo(EDIT.pad.l + plotW, gy);
    ctx.stroke();
    ctx.fillText(`${100 - q * 25}%`, 2, gy + 3);
  }
  for (let hh = 0; hh <= 24; hh += 3) {
    const gx = x(hh);
    ctx.beginPath();
    ctx.moveTo(gx, EDIT.pad.t);
    ctx.lineTo(gx, EDIT.pad.t + plotH);
    ctx.stroke();
    ctx.fillText(`${hh}:00`, gx - 8, EDIT.h - 6);
  }
  // the curve (sharp, sampled every 5 minutes)
  ctx.strokeStyle = '#4ea1ff';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  for (let i = 0; i <= 288; i++) {
    const hh = (i / 288) * 24;
    const px = x(hh);
    const py = y(Math.max(0, Math.min(1, curveAt(curveNodes, hh))));
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.stroke();
  // filled area
  ctx.fillStyle = 'rgba(78,161,255,0.10)';
  ctx.beginPath();
  ctx.moveTo(x(0), y(0));
  for (let i = 0; i <= 288; i++) {
    const hh = (i / 288) * 24;
    ctx.lineTo(x(hh), y(Math.max(0, Math.min(1, curveAt(curveNodes, hh)))));
  }
  ctx.lineTo(x(24), y(0));
  ctx.closePath();
  ctx.fill();
  // handles
  curveNodes.forEach((n, i) => {
    const px = x(n[0]);
    const py = y(Math.max(0, Math.min(1, n[1])));
    ctx.beginPath();
    ctx.arc(px, py, i === curveSelected ? 6 : 4.5, 0, Math.PI * 2);
    ctx.fillStyle = i === curveSelected ? '#4ea1ff' : '#d7e0ea';
    ctx.strokeStyle = '#4ea1ff';
    ctx.lineWidth = 2;
    ctx.fill();
    ctx.stroke();
  });
  syncEditorFields();
}

function syncEditorFields() {
  const sel = $('#curve-node');
  sel.innerHTML = '';
  curveNodes.forEach((n, i) => {
    sel.append(Object.assign(el('option', '', `${n[0].toFixed(2)} 时`), { value: String(i) }));
  });
  sel.value = String(Math.min(curveSelected, curveNodes.length - 1));
  const i = Math.min(Math.max(0, curveSelected), curveNodes.length - 1);
  const n = curveNodes[i];
  if (!n) return;
  $('#curve-weight').value = n[1].toFixed(2);
  $('#curve-bend').value = String(n[2]);
  $('#curve-bend').disabled = i === curveNodes.length - 1;
  // pointer overlay: same CSS-pixel space as the drawing
  const host = $('#curve-points');
  host.innerHTML = '';
  host.style.height = `${EDIT.h}px`;
  const { x, y } = editorMetrics();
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
      drawEditor();
    });
    btn.addEventListener('pointermove', (ev) => {
      if (dragIndex !== idx) return;
      const g = editorMetrics();
      const rect = $('#curve-canvas').getBoundingClientRect();
      const px = ev.clientX - rect.left;
      const py = ev.clientY - rect.top;
      const hh = Math.max(0, Math.min(24, ((px - EDIT.pad.l) / g.plotW) * 24));
      const v = Math.max(0, Math.min(1, 1 - (py - EDIT.pad.t) / g.plotH));
      const nn2 = curveNodes[idx];
      nn2[1] = +v.toFixed(3);
      if (idx > 0 && idx < curveNodes.length - 1) {
        nn2[0] = +Math.max(curveNodes[idx - 1][0] + 0.01, Math.min(curveNodes[idx + 1][0] - 0.01, hh)).toFixed(2);
      }
      drawEditor();
    });
    const stop = () => {
      if (dragIndex === idx) dragIndex = null;
    };
    btn.addEventListener('pointerup', stop);
    btn.addEventListener('pointercancel', stop);
    btn.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      removeNode(idx);
    });
    host.append(btn);
  });
  const shares = hourlyShares(curveNodes);
  const grid = $('#curve-shares');
  grid.innerHTML = '';
  shares.forEach((s, h) => {
    const cell = el('span');
    cell.innerHTML = `${h}:00 <b>${s.toFixed(1)}%</b>`;
    grid.append(cell);
  });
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
    const hh = ((px - EDIT.pad.l) / g.plotW) * 24;
    const v = Math.max(0, Math.min(1, 1 - (py - EDIT.pad.t) / g.plotH));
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

$('#curve-save').addEventListener('click', async () => {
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
});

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

async function loadPresets() {
  const data = await api('/api/presets');
  presets = data.rows;
  $('#preset-src').textContent = `数据源：${data.source}`;
  const body = $('#preset-tbl tbody');
  body.innerHTML = '';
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
    const td = el('td');
    td.append(use);
    trAppend(body, nameTd, el('td', '', `${p.tz} · ${p.desc}`), td);
  }
  // keep the run select in step with the fetched catalog
  if ($('#run-curve')) refreshRunOptions();
}

function trAppend(body, ...cells) {
  const tr = el('tr');
  tr.append(...cells);
  body.append(tr);
  return tr;
}

function usePresetForTask(p) {
  const sel = $('#run-curve');
  const opt = [...sel.options].find((o) => o.value === p.id);
  if (!opt) return toast('内置曲线列表未刷新', true);
  sel.value = p.id;
  $$('#tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === 'run'));
  $$('.tab').forEach((t) => t.classList.toggle('on', t.id === 'tab-run'));
  refreshCurvePreview();
  toast(`已选择内置曲线「${p.name}」`);
}

/* ================= run (tasks) ================= */

function refreshRunOptions() {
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
}

let previewSeq = 0;
async function refreshCurvePreview() {
  const sel = $('#run-curve').value;
  const canvas = $('#run-curve-canvas');
  const note = $('#run-curve-note');
  const days = Number($('#run-days').value) || 0;
  const noisePct = Number($('#run-noise').value) || 0;
  if (days <= 0) {
    note.textContent = '铺开 0 天：尽快发，曲线只用于对照（不铺开）。';
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 600;
    canvas.width = w * dpr;
    canvas.height = 110 * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    drawHourBins(ctx, w, 110, Array(24).fill(0), Array(24).fill(0));
    return;
  }
  const noiseNote = noisePct > 0 ? `；噪声 ±${noisePct}%` : '';
  const seq = ++previewSeq;
  const geos = readGeos().map((g) => `${g.cc}:${g.weight}`).join(',') || 'all';
  const count = Math.min(Number($('#run-count').value) || 240, 20000);
  const q = new URLSearchParams({ geos, count: String(count), days: String(days), noise: String(Math.min(1, noisePct / 100)) });
  if (sel !== 'local' && presets.some((p) => p.id === sel)) q.set('preset', sel);
  else if (sel !== 'local') q.set('curve', sel);
  try {
    const data = await api(`/api/schedule?${q.toString()}`);
    if (seq !== previewSeq) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 600;
    canvas.width = w * dpr;
    canvas.height = 110 * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    drawHourBins(ctx, w, 110, data.bins, Array(24).fill(0));
    let label;
    if (sel === 'local') label = `按涉入国家当地作息`;
    else if (presets.some((p) => p.id === sel)) label = `内置「${presets.find((p) => p.id === sel).name}」`;
    else label = `自定义「${(curves.find((x) => x.id === sel) || {}).name || sel}」`;
    const perDay = (data.perDay || []).map((d) => d.count);
    note.textContent = `${label} · ${data.tz} · 铺开 ${data.days} 天 · 每天约 ${perDay.join(' / ') || count} 条${noiseNote}。`;
  } catch (err) {
    if (seq === previewSeq) note.textContent = `预览失败：${err.message}`;
  }
}

/**
 * Hour-of-day line chart. `series` is an ordered list of
 * `{ values: number[24], color, fill?, label? }`; all series share one scale so
 * the plan/actual/failed curves are directly comparable. Drawn as smooth
 * polylines (no bars) with a light area under the first series.
 */
function drawHourLines(ctx, w, h, series, opts = {}) {
  ctx.clearRect(0, 0, w, h);
  const all = [];
  for (const s of series) for (const v of s.values || []) all.push(Number(v) || 0);
  const max = Math.max(1, ...all);
  const padL = opts.padL ?? 6;
  const padR = 6;
  const padT = 8;
  const axisH = 16;
  const plotW = Math.max(1, w - padL - padR);
  const plotH = Math.max(1, h - padT - axisH);
  const xOf = (i) => padL + (i / 23) * plotW;
  const yOf = (v) => padT + plotH - (v / max) * plotH;

  // faint horizontal grid
  ctx.strokeStyle = 'rgba(132,150,168,.16)';
  ctx.lineWidth = 1;
  for (let g = 0; g <= 3; g++) {
    const y = padT + (plotH * g) / 3;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
  }

  for (const s of series) {
    const vals = s.values || [];
    if (!vals.some((v) => v > 0)) continue;
    if (s.fill) {
      ctx.beginPath();
      ctx.moveTo(xOf(0), yOf(vals[0] || 0));
      for (let i = 1; i < 24; i++) ctx.lineTo(xOf(i), yOf(vals[i] || 0));
      ctx.lineTo(xOf(23), padT + plotH);
      ctx.lineTo(xOf(0), padT + plotH);
      ctx.closePath();
      const g = ctx.createLinearGradient(0, padT, 0, padT + plotH);
      g.addColorStop(0, s.fill);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.fill();
    }
    ctx.beginPath();
    for (let i = 0; i < 24; i++) {
      const x = xOf(i);
      const y = yOf(vals[i] || 0);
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

  ctx.fillStyle = '#8496a8';
  ctx.font = '9px sans-serif';
  for (let i = 0; i < 24; i += 6) ctx.fillText(`${i}:00`, xOf(i) - 6, h - 4);
}

/** Back-compat shim: (plan, extra) hour arrays → two line series. */
function drawHourBins(ctx, w, h, bins, extra) {
  drawHourLines(ctx, w, h, [
    { values: bins, color: '#3a5677', fill: 'rgba(78,161,255,.18)' },
    { values: extra || [], color: '#4ea1ff' },
  ]);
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
  const actions = el('div', 'row');
  const stop = el('button', 'mini', '停止');
  stop.addEventListener('click', async () => {
    await api(`/api/runs/${encodeURIComponent(id)}/stop`, { method: 'POST', body: {} });
    toast('已请求停止');
  });
  const detail = el('button', 'mini', '详情');
  detail.addEventListener('click', () => {
    $$('#tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === 'stats'));
    $$('.tab').forEach((t) => t.classList.toggle('on', t.id === 'tab-stats'));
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
  legend.innerHTML = '<i class="ln plan"></i>预计 <i class="ln sent"></i>已发送 <i class="ln fail"></i>失败';
  const canvas = el('canvas');
  canvas.height = 120;
  const nextLine = el('div', 'meta');
  const stream = el('ul', 'stream');
  card.append(head, kpis, bar, legend, canvas, nextLine, stream);
  card._ui = { title, cells, barInner, canvas, nextLine, stream, meta: null };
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
    // only repaint when the histograms actually moved (progress events fire
    // every ~400 ms; the canvas is the most expensive part of the card)
    const sig = `${(run.planBins || []).join(',')}|${(run.actualBins || []).join(',')}|${(run.failBins || []).join(',')}`;
    if (ui._chartSig !== sig) {
      ui._chartSig = sig;
      const dpr = window.devicePixelRatio || 1;
      const w = ui.canvas.clientWidth || 600;
      ui.canvas.width = w * dpr;
      ui.canvas.height = 120 * dpr;
      const ctx = ui.canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawHourLines(ctx, w, 120, [
        { values: run.planBins || [], color: '#3a5677', dashed: true },
        { values: run.actualBins || [], color: '#4ea1ff', fill: 'rgba(78,161,255,.16)' },
        { values: run.failBins || [], color: '#f0a33a' },
      ]);
    }
  }
  const next = entry.nextAt || run.nextAt;
  const nextText = next
    ? `下一条信号 ${hhmm(next)}（按当地曲线等待）`
    : (isLive(run.state) ? '等待排程…' : '');
  if (ui.nextLine.textContent !== nextText) ui.nextLine.textContent = nextText;
  // stream: newest first. Only rebuild when the head item changed; dropping the
  // oldest row alone is handled by removing the tail instead of a full redraw.
  const want = entry.stream;
  if (ui.stream._n !== want.length || ui.stream._first !== want[0]) {
    const last = ui.stream.lastElementChild;
    if (ui.stream._first !== want[0] || !last) {
      ui.stream.textContent = '';
      for (const item of want) ui.stream.append(streamRow(item));
    } else {
      // an item was prepended: build only the newest ones, drop the overflow
      const added = want.findIndex((it) => it === ui.stream._first);
      const fresh = added > 0 ? want.slice(0, added) : [];
      for (let k = fresh.length - 1; k >= 0; k--) ui.stream.prepend(streamRow(fresh[k]));
      while (ui.stream.children.length > want.length) ui.stream.lastElementChild.remove();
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

async function loadRuns() {
  const data = await api('/api/runs');
  lastRuns = data.rows;
  // skip the whole DOM rebuild when the snapshot is unchanged (the 4 s poll
  // would otherwise reflow up to 60 rows for nothing)
  const sig = JSON.stringify(data.rows.map((r) => [r.id, r.state, r.stats.done, r.stats.sent, r.stats.failed, r.stats.error, r.resumable, r.stats.total]));
  if (sig === lastRunsSig) {
    syncLiveFromRows(data.rows);
    return;
  }
  lastRunsSig = sig;
  renderRunsTable(data.rows);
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
  body.innerHTML = '';
  for (const r of rows.slice(0, 60)) {
    const tr = el('tr');
    const name = r.name || r.templateName || r.templateId;
    tr.append(
      el('td', '', fmtTime(r.startedAt)),
      el('td', '', name),
      el('td', '', r.templateName || r.templateId),
      el('td', '', geoLabel(r.def)),
      el('td', '', `${(r.stats.done + r.stats.skipped)}/${r.stats.total}`),
      el('td', '', ``),
      el('td', '', STATE_TEXT[r.state] || r.state),
    );
    tr.children[5].innerHTML = `<span class="s-ok">${r.stats.sent}</span> / <span class="s-fail">${r.stats.failed + r.stats.error}</span>`;
    const detail = el('button', 'mini', '详情');
    detail.addEventListener('click', () => {
      $('#tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === 'stats'));
      $('.tab').forEach((t) => t.classList.toggle('on', t.id === 'tab-stats'));
      openDetail(r.id);
    });
    const td = el('td');
    td.append(detail, ' ', ...runMiniButtons(r));
    tr.append(td);
    body.append(tr);
  }
  // keep the live cards in step: refresh known entries, add new live ones,
  // drop entries for tasks that no longer exist
  const known = new Set(rows.map((r) => r.id));
  for (const id of [...liveRuns.keys()]) if (!known.has(id)) liveRuns.delete(id);
  for (const r of rows) {
    const en = liveRuns.get(r.id);
    if (en) en.run = { ...en.run, ...r };
    else if (isLive(r.state)) upsertLive(r);
  }
  queueRender();
}

$('#run-start').addEventListener('click', async () => {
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
    const body = {
      name: $('#run-name').value,
      templateId: $('#run-template').value,
      geoList: readGeos().map((g) => g.cc),
      geoWeights: readGeos().map((g) => g.weight),
      count: Number($('#run-count').value),
      concurrency: Number($('#run-conc').value),
      retries: Number($('#run-retry').value),
      recordMode: $('#run-record').value,
      taskRows: Number($('#run-rows').value) || 0,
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
});

$('#run-template').addEventListener('change', loadFill);
$('#run-geo').addEventListener('change', () => addGeo($('#run-geo').value));
$('#run-geos').addEventListener('change', () => {
  syncGeoPicker();
  loadFill();
  refreshCurvePreview();
});
['#run-count', '#run-days', '#run-noise'].forEach((sel) => $(sel).addEventListener('change', refreshCurvePreview));
$('#run-curve').addEventListener('change', refreshCurvePreview);

/* ================= stats: per-task ================= */

async function loadStatsTable() {
  const data = await api('/api/runs');
  lastRuns = data.rows;
  renderStatsTable(data.rows);
}

/** Render the stats table from a run snapshot (reuses the run page's fetch).
 * A signature guard keeps the 4 s poll from rebuilding identical rows. */
function renderStatsTable(rows) {
  const sig = JSON.stringify(rows.map((r) => [r.id, r.state, r.stats.done, r.stats.sent, r.stats.failed, r.stats.error, r.resumable, r.stats.total]));
  if (sig === lastStatsSig) {
    syncDetailButtons(rows);
    return;
  }
  lastStatsSig = sig;
  const body = $('#st-task-tbl tbody');
  body.innerHTML = '';
  $('#st-count').textContent = `${rows.length} 条`;
  $('#st-empty').classList.toggle('hidden', rows.length > 0);
  for (const r of rows) {
    const done = r.stats.done + r.stats.skipped;
    const tr = el('tr');
    const name = r.name || r.templateName || r.templateId;
    tr.append(
      el('td', '', fmtTime(r.startedAt)),
      el('td', '', name),
      el('td', '', r.templateName || r.templateId),
      el('td', '', `${done}/${r.stats.total}`),
      el('td', 's-ok', String(r.stats.sent)),
      el('td', 's-fail', String(r.stats.failed)),
      el('td', 's-err', String(r.stats.error)),
      el('td', '', pct(r.stats.sent, done)),
      el('td', '', STATE_TEXT[r.state] || r.state),
    );
    const btn = el('button', 'mini', '详情');
    btn.addEventListener('click', () => openDetail(r.id));
    const td = el('td');
    td.append(btn, ' ', ...runMiniButtons(r));
    tr.append(td);
    tr.dataset.run = r.id;
    body.append(tr);
  }
  if (detailId) syncDetailButtons(rows);
}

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

async function openDetail(id) {
  detailId = id;
  detailOffset = 0;
  $('#task-detail').classList.remove('hidden');
  $('#dt-status').value = '';
  $('#dt-log-detail').classList.add('hidden');
  await refreshDetail(true);
}

$('#dt-close').addEventListener('click', () => {
  detailId = null;
  $('#task-detail').classList.add('hidden');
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
  if (reset) {
    detailOffset = 0;
    $('#dt-log-detail').classList.add('hidden');
  }
  const tbody = $('#dt-log-tbl tbody');
  const shownBefore = more ? tbody.children.length : 0;
  const status = $('#dt-status').value;
  const limit = more ? 100 : Math.max(100, tbody.children.length || 100);
  const data = await api(`/api/runs/${encodeURIComponent(detailId)}?status=${status}&offset=${shownBefore}&limit=${limit}`);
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
    `模板 ${run.templateName || run.templateId}`,
    `地区 ${geoLabel(run.def)}`,
    `曲线 ${curveName}`,
    noisePct > 0 ? `噪声 ±${noisePct}%` : '',
    days > 0 ? `铺开 ${run.days || days} 天（${run.tz || 'UTC'}）` : '尽快发',
    `明细落盘 ${data.persisted}/${cap}${data.diskOk ? '' : '（磁盘余量不足，已暂停落盘）'}`,
    `开始 ${fmtDate(run.startedAt)}`,
    run.endedAt ? `结束 ${fmtDate(run.endedAt)}` : '',
    `明细范围 ${data.ledger.scope === 'session' ? '本会话（运行中）' : '磁盘全量'}`,
  ].filter(Boolean).join(' · ');
  const rangeNote = days > 0 && run.rangeStart && run.rangeEnd
    ? `计划区间 ${fmtDate(run.rangeStart)} → ${fmtDate(run.rangeEnd)}`
    : '';
  $('#dt-plan-meta').textContent = [
    rangeNote,
    run.perDay && run.perDay.length ? `每天 ${run.perDay.map((d) => d.count).join(' / ')} 条` : '',
  ].filter(Boolean).join(' · ');
  drawTaskCurve($('#dt-curve'), run, 130);
  fillGeoTable('#dt-geo', sum.byGeo);

  tbody.innerHTML = more ? tbody.innerHTML : '';
  for (const r of data.ledger.rows) {
    const tr = el('tr');
    tr.append(
      el('td', '', fmtTime(r.ts)),
      el('td', r.status === 'sent' ? 's-ok' : r.status === 'failed' ? 's-fail' : 's-err', STATUS_TEXT[r.status] || r.status),
      el('td', '', r.geo || '—'),
      el('td', '', r.localHour != null ? `${String(r.localHour).padStart(2, '0')}:00` : '—'),
      el('td', '', r.platform || '—'),
      el('td', '', r.ip || '—'),
      el('td', '', String(r.httpStatus ?? '—')),
      el('td', r.cacheState === 'error' ? 's-fail' : '', r.cacheState || '—'),
      el('td', '', r.ms != null ? `${r.ms}ms` : '—'),
      el('td', '', (r.body || '').slice(0, 40)),
    );
    tr.addEventListener('click', () => {
      const box = $('#dt-log-detail');
      box.classList.remove('hidden');
      box.textContent = [
        `时间 ${r.ts}  状态 ${STATUS_TEXT[r.status] || r.status}${r.persisted === false ? `（${r.note || '未落盘'}）` : ''}`,
        `身份 ${r.identity}  地区 ${r.geo}  IP ${r.ip} (${r.ipSource})`,
        `模板 ${r.templateName} (${r.template})  HTTP ${r.httpStatus}  ${r.ms}ms${r.localHour != null ? `  当地 ${String(r.localHour).padStart(2, '0')}:00（${r.tz || '?'}）` : ''}`,
        r.platform || r.cacheState ? `平台 ${r.platform || '—'}  缓存 ${r.cacheState || '—'}` : '',
        r.upstreamHeaders ? `上游头 ${Object.entries(r.upstreamHeaders).map(([k, v]) => `${k}: ${v}`).join(' · ')}` : '',
        r.problems.length ? `问题 ${r.problems.join('; ')}` : '',
        r.request ? `\n${r.request.method} ${r.request.url}\n${Object.entries(r.request.headers).map(([k, v]) => `${k}: ${v}`).join('\n')}` : '',
        `\n返回:\n${r.body}`,
      ].filter(Boolean).join('\n');
    });
    tbody.append(tr);
  }
  const shown = tbody.children.length;
  $('#dt-log-count').textContent = `${shown}/${data.ledger.total}`;
  $('#dt-scope').textContent = data.lost
    ? `明细不完整：${data.lost} 行未落盘，已随会话明细修剪丢失（统计计数不受影响）`
    : data.sampled
      ? data.capped
        ? '运行中：明细仅保留本会话最近 2000 行（统计不受影响），落盘行结束后可见'
        : '运行中：明细来自本会话（未落盘行也可见）'
      : data.ledger.truncated
        ? '明细已截断：仅保留最近部分行（统计计数不受影响）'
        : '磁盘全量';
  $('#dt-more').disabled = shown >= data.ledger.total;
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

/* planned vs actual vs failed on the 24-hour chart (plan = what the curve
 * scheduled, actual = what the households' own clocks reported, fail = the
 * subset that was judged failed) — three curves on one shared scale */
function drawTaskCurve(canvas, run, height = 120) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 600;
  canvas.width = w * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, height);
  const plan = run.planBins && run.planBins.length ? run.planBins : Array(24).fill(0);
  const actual = run.actualBins && run.actualBins.length ? run.actualBins : Array(24).fill(0);
  const fail = run.failBins && run.failBins.length ? run.failBins : Array(24).fill(0);
  if (run.instant || (!plan.some((v) => v > 0) && !actual.some((v) => v > 0))) {
    ctx.fillStyle = '#8496a8';
    ctx.font = '11px sans-serif';
    ctx.fillText(run.instant ? '尽快发模式（未按曲线铺开）' : '等待开始…', 8, height / 2);
    return;
  }
  drawHourLines(ctx, w, height, [
    { values: plan, color: '#3a5677', dashed: true },
    { values: actual, color: '#4ea1ff', fill: 'rgba(78,161,255,.16)' },
    { values: fail, color: '#f0a33a' },
  ]);
}

/* ---------------- SSE ---------------- */

const es = new EventSource(appUrl('/api/events'));
es.onmessage = (ev) => {
  const e = JSON.parse(ev.data);
  if (e.type === 'start') {
    // a task started elsewhere (another tab, or the API): pull its record so
    // it shows up as a live card here too
    if (e.snapshot) upsertLive(e.snapshot);
    else if (e.run && !liveRuns.has(e.run)) {
      api('/api/runs').then((d) => {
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
es.onerror = () => $('#live').classList.remove('on');

boot().catch((err) => toast(`启动失败：${err.message}`, true));

// 后台轮询：只在对应页签可见时拉取，避免隐藏页签白跑网络与重绘；SSE 已连上
// 时实时数据由事件推送，这里的 4s 轮询只做兜底对账。
let pollTick = 0;
setInterval(() => {
  if (document.hidden) return;
  pollTick++;
  const onRun = $('#tab-run').classList.contains('on');
  const onStats = $('#tab-stats').classList.contains('on');
  if (onRun) loadRuns();
  // the stats table only needs the same snapshot the run page just fetched, so
  // when both pages could be live we render it from cache instead of a second
  // request (the two tabs are never visible at once, but the poll may tick
  // across a tab switch)
  if (onStats) {
    if (lastRuns.length) renderStatsTable(lastRuns);
    else loadStatsTable();
    if (detailId && !$('#task-detail').classList.contains('hidden')) {
      const firstPage = ($('#dt-log-tbl tbody').children.length || 0) <= 100;
      if (firstPage && pollTick % 2 === 0) refreshDetail(false);
    }
  }
}, 4000);
