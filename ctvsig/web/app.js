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

/* ---------------- tabs ---------------- */

$$('#tabs button').forEach((b) => b.addEventListener('click', () => {
  $$('#tabs button').forEach((x) => x.classList.toggle('on', x === b));
  $$('.tab').forEach((t) => t.classList.toggle('on', t.id === `tab-${b.dataset.tab}`));
  if (b.dataset.tab === 'curve') {
    loadCurves();
    drawEditor();
  }
  if (b.dataset.tab === 'stats') loadStatsTable();
  if (b.dataset.tab === 'tpl') loadTemplates();
}));

/* ---------------- boot ---------------- */

async function boot() {
  meta = await api('/api/meta');
  fillGeos($('#run-geo'), true);
  drawer.renderFields('');
  await loadTemplates();
  await loadPresets();
  await loadCurves();
  await refreshRunOptions();
  await loadRuns();
  $('#live').classList.add('on');
}

function fillGeos(sel, withAll) {
  sel.innerHTML = '';
  if (withAll) sel.append(Object.assign(el('option', '', '全部地区'), { value: 'all' }));
  for (const g of meta.geos) sel.append(Object.assign(el('option', '', `${g.cc} · ${g.lang}`), { value: g.cc }));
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

/* Fill preview for the send screen: which slots are fixed, which get
 * substituted, and by what. Identities are minted per signal, so this is the
 * only place the request shape is shown before a task. */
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

/* ================= curves ================= */

const SEG = 24;
let curvePoints = Array(SEG).fill(0.5);
let currentCurve = null; // the saved curve being edited, null = unsaved
let curveDrawing = false;

async function loadCurves() {
  curves = (await api('/api/curves')).rows;
  $('#curve-count').textContent = `${curves.length} 条`;
  const body = $('#curve-tbl tbody');
  body.innerHTML = '';
  for (const c of curves) {
    const tr = el('tr');
    const spark = el('canvas', 'spark');
    spark.width = 110;
    spark.height = 26;
    drawSpark(spark, c.points);
    const nameTd = el('td');
    nameTd.append(el('span', '', c.name), ' ');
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
    tr.append(nameTd, el('td', '', shapeText(c.points)), el('td', '', fmtDate(c.updatedAt)), td);
    body.append(tr);
  }
  refreshRunOptions();
}

function shapeText(pts) {
  const max = Math.max(...pts, 0.0001);
  const parts = [];
  const buckets = [[0, 6, '前段'], [6, 12, '中前'], [12, 18, '中后'], [18, 24, '尾段']];
  for (const [a, b, label] of buckets) {
    const avg = pts.slice(a, b).reduce((x, y) => x + y, 0) / (b - a);
    parts.push(`${label} ${(avg / max * 100).toFixed(0)}%`);
  }
  return parts.join(' · ');
}

function drawSpark(canvas, pts) {
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  const max = Math.max(...pts, 0.0001);
  const bw = w / pts.length;
  pts.forEach((v, i) => {
    const bh = (v / max) * (h - 2);
    ctx.fillStyle = '#4ea1ff';
    ctx.fillRect(i * bw + 0.5, h - bh, bw - 1, bh);
  });
}

function editCurve(c) {
  currentCurve = c;
  curvePoints = c.points.slice(0, SEG);
  while (curvePoints.length < SEG) curvePoints.push(0);
  $('#curve-name').value = c.name;
  $('#curve-msg').textContent = '';
  drawEditor();
}

function newCurve() {
  currentCurve = null;
  curvePoints = Array(SEG).fill(0.5);
  $('#curve-name').value = '';
  $('#curve-msg').textContent = '新曲线：拖动绘制后保存';
  $('#curve-msg').className = 'msg';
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

const PRESETS = {
  flat: () => Array(SEG).fill(0.5),
  front: () => Array.from({ length: SEG }, (_, i) => Math.max(0.05, 1 - i / (SEG - 1))),
  back: () => Array.from({ length: SEG }, (_, i) => Math.max(0.05, i / (SEG - 1))),
  twin: () => {
    const g = (x, mu, s) => Math.exp(-((x - mu) ** 2) / (2 * s * s));
    const pts = [];
    for (let i = 0; i < SEG; i++) {
      const x = i / (SEG - 1);
      pts.push(Math.min(1, Math.max(0.05, (g(x, 0.25, 0.12) + g(x, 0.75, 0.12)) * 1.1)));
    }
    return pts;
  },
  rampup: () => Array.from({ length: SEG }, (_, i) => 0.05 + 0.95 * ((i + 1) / SEG)),
  zero: () => Array(SEG).fill(0),
};

$$('#tab-curve [data-preset]').forEach((b) => b.addEventListener('click', () => {
  const p = PRESETS[b.dataset.preset];
  if (!p) return;
  curvePoints = p();
  drawEditor();
}));

function drawEditor() {
  const canvas = $('#curve-canvas');
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 600;
  const h = 200;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  drawCurveShape(ctx, w, h, curvePoints);
}

// shared shape renderer (both the editor and the run preview)
function drawCurveShape(ctx, w, h, pts, opts = {}) {
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = opts.bg || '#1b2430';
  ctx.fillRect(0, 0, w, h);
  const pad = 14;
  const plotH = h - pad - 8;
  const bw = w / pts.length;
  ctx.strokeStyle = '#253040';
  ctx.fillStyle = '#8496a8';
  ctx.font = '9px sans-serif';
  for (let k = 0; k <= 4; k++) {
    const y = pad + plotH * (k / 4);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
    ctx.fillText(`${100 - k * 25}%`, 2, y - 1);
  }
  const max = Math.max(...pts, 0.0001);
  pts.forEach((v, i) => {
    const bh = (v / max) * plotH;
    ctx.fillStyle = '#4ea1ff';
    ctx.fillRect(i * bw + 0.5, pad + plotH - bh, Math.max(1, bw - 1.5), bh);
  });
  // window progress ticks
  ctx.fillStyle = '#8496a8';
  for (let i = 0; i < pts.length; i += 4) ctx.fillText(`${Math.round((i / pts.length) * 100)}%`, i * bw + 1, h - 1);
}

(function bindEditor() {
  const canvas = $('#curve-canvas');
  const valueAt = (ev) => {
    const rect = canvas.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width - 1, ev.clientX - rect.left));
    const y = Math.max(0, Math.min(rect.height - 1, ev.clientY - rect.top));
    return { i: Math.min(SEG - 1, Math.floor((x / rect.width) * SEG)), v: Math.max(0, Math.min(1, 1 - y / rect.height)) };
  };
  const paint = (ev) => {
    const { i, v } = valueAt(ev);
    curvePoints[i] = +v.toFixed(3);
    drawEditor();
  };
  canvas.addEventListener('pointerdown', (ev) => {
    curveDrawing = true;
    canvas.setPointerCapture(ev.pointerId);
    paint(ev);
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (curveDrawing) paint(ev);
  });
  canvas.addEventListener('pointerup', () => (curveDrawing = false));
  canvas.addEventListener('pointercancel', () => (curveDrawing = false));
})();

$('#curve-save').addEventListener('click', async () => {
  const msg = $('#curve-msg');
  try {
    const out = await api('/api/curves', {
      method: 'POST',
      body: { id: currentCurve ? currentCurve.id : undefined, name: $('#curve-name').value || '未命名曲线', points: curvePoints },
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
    drawSpark(spark, p.hours.map((v) => Math.max(0, v)));
    nameTd.append(spark);
    const use = el('button', 'mini', '用于任务');
    use.addEventListener('click', () => usePresetForTask(p));
    const td = el('td');
    td.append(use);
    trAppend(body, nameTd, el('td', '', p.desc), td);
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
    group.label = '内置策略 · 美国（ATUS）';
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
  const windowHours = Number($('#run-window').value) || 0;
  const noisePct = Number($('#run-noise').value) || 0;
  if (windowHours <= 0) {
    note.textContent = '窗口为 0：尽快发，不按曲线铺开。';
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 600;
    canvas.width = w * dpr;
    canvas.height = 84 * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    drawCurveShape(ctx, w, 84, Array(SEG).fill(0.1));
    return;
  }
  const noiseNote = noisePct > 0 ? `；噪声 ±${noisePct}%（每次任务重掷）` : '';
  if (sel === 'local' || presets.some((p) => p.id === sel)) {
    const seq = ++previewSeq;
    const geo = $('#run-geo').value;
    const count = Number($('#run-count').value) || 240;
    const presetQ = sel === 'local' ? '' : `&preset=${encodeURIComponent(sel)}`;
    const noise = Math.min(1, noisePct / 100);
    try {
      const data = await api(`/api/schedule?geo=${encodeURIComponent(geo)}&count=${count}&window=${windowHours}${presetQ}&noise=${noise}`);
      if (seq !== previewSeq) return;
      const segs = data.segs && data.segs.length ? data.segs : Array(SEG).fill(1);
      drawSegsOnCanvas(canvas, segs, 84);
      if (sel === 'local') {
        note.textContent = `按涉入国家的当地观看曲线落点（${geo === 'all' ? '全部地区' : geo}，窗口 ${windowHours} 小时）${noiseNote}。`;
      } else {
        const p = presets.find((x) => x.id === sel);
        note.textContent = `内置策略「${p ? p.name : sel}」：按当地时钟 ${windowHours} 小时窗口落点${noiseNote}。`;
      }
    } catch {
      /* preview is best-effort */
    }
    return;
  }
  const c = curves.find((x) => x.id === sel);
  if (!c) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 600;
  canvas.width = w * dpr;
  canvas.height = 84 * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  // saved curves are window-progress shapes: show them as-is (noise reshapes
  // density, not the drawn layout; the run-time snapshot applies it)
  drawCurveShape(ctx, w, 84, c.points);
  note.textContent = `自定义曲线「${c.name}」：窗口 ${windowHours} 小时，按段密度落点${noiseNote}。`;
}

function drawSegsOnCanvas(canvas, segs, height) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 600;
  canvas.width = w * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const max = Math.max(...segs, 1);
  drawCurveShape(ctx, w, height, segs.map((v) => v / max));
}

/* planned vs actual curve with the window position line; shared by the live
 * card and the task detail */
function drawTaskCurve(canvas, run, height = 90) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 600;
  canvas.width = w * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, height);
  const plan = run.planSegs && run.planSegs.length ? run.planSegs : Array(SEG).fill(0);
  const actual = run.actualSegs && run.actualSegs.length ? run.actualSegs : Array(SEG).fill(0);
  if (run.instant || (!plan.some((v) => v > 0) && !actual.some((v) => v > 0))) {
    ctx.fillStyle = '#8496a8';
    ctx.font = '11px sans-serif';
    ctx.fillText(run.instant ? '尽快发模式（未铺开曲线）' : '等待开始…', 8, height / 2);
    return;
  }
  const max = Math.max(1, ...plan, ...actual);
  const bw = w / plan.length;
  const draw = (arr, color, inset) => {
    arr.forEach((v, i) => {
      const bh = (v / max) * (height - 14);
      ctx.fillStyle = color;
      ctx.fillRect(i * bw + inset, height - 4 - bh, Math.max(1, bw - inset * 2), bh);
    });
  };
  draw(plan, '#3a5677', 1);
  draw(actual, '#4ea1ff', 1);
  // window position line: where the emitter is right now
  let pos = null;
  if (run.windowStart && run.windowEnd && run.windowEnd > run.windowStart) {
    pos = (Date.now() - new Date(run.windowStart).getTime()) / (new Date(run.windowEnd).getTime() - new Date(run.windowStart).getTime());
  }
  if (pos != null) {
    const x = Math.max(0, Math.min(1, pos)) * w;
    ctx.strokeStyle = '#f0a33a';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height - 8);
    ctx.stroke();
    ctx.fillStyle = '#f0a33a';
    ctx.font = '10px sans-serif';
    const label = `当前位置 ${(Math.max(0, Math.min(1, pos)) * 100).toFixed(0)}%`;
    ctx.fillText(label, Math.min(w - 90, Math.max(2, x + 4)), 11);
  }
  ctx.fillStyle = '#8496a8';
  ctx.font = '9px sans-serif';
  for (let i = 0; i < plan.length; i += 6) ctx.fillText(`${Math.round((i / plan.length) * 100)}%`, i * bw + 1, height - 1);
}

/* live tasks: several may run at once, each with its own curve canvas and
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
  }, 120);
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
  // order: 成功 判失败 异常 待发
  const cells = [['成功', '#37c98a'], ['判失败', '#f0a33a'], ['异常', '#ee5f6d'], ['待发', '']].map(([label]) => {
    const c = mk();
    c.label.textContent = label;
    return c;
  });
  const bar = el('div', 'bar');
  const barInner = el('i');
  bar.append(barInner);
  const canvas = el('canvas');
  canvas.height = 90;
  const stream = el('ul', 'stream');
  card.append(head, kpis, bar, canvas, stream);
  card._ui = { title, cells, barInner, canvas, stream, meta: null };
  return card;
}

function updateLiveCard(card, entry) {
  const run = entry.run;
  const ui = card._ui;
  const s = run.stats || {};
  const noisePct = Math.round((Number(run.def?.noise) || 0) * 100);
  ui.title.textContent = `${run.name || run.templateName || run.templateId} · ${run.templateName || ''} · ${run.def?.geoMode || '—'}${noisePct > 0 ? ` · 噪声 ±${noisePct}%` : ''}`;
  const left = Math.max(0, (s.total || 0) - (s.done || 0) - (s.skipped || 0));
  ui.cells[0].b.textContent = s.sent ?? 0;
  ui.cells[1].b.textContent = s.failed ?? 0;
  ui.cells[2].b.textContent = s.error ?? 0;
  ui.cells[3].b.textContent = left;
  ui.barInner.style.width = `${(((s.done || 0) + (s.skipped || 0)) / Math.max(1, s.total || 1) * 100).toFixed(1)}%`;
  drawTaskCurve(ui.canvas, run, 90);
  // stream: newest first, cheap diff via first element identity
  const want = entry.stream;
  if (ui.stream._n !== want.length || ui.stream._first !== want[0]) {
    ui.stream.textContent = '';
    for (const item of want) {
      const li = el('li');
      const cls = item.status === 'sent' ? 'ok' : item.status === 'failed' ? 'fail' : 'err';
      li.append(el('span', 't', item.at), el('span', cls, STATUS_TEXT[item.status] || item.status), el('span', '', `#${item.slot}`), el('span', '', item.geo || ''));
      if (item.seg != null) li.append(el('span', '', `第 ${item.seg + 1}/24 段`));
      if (item.localHour != null) li.append(el('span', '', `当地 ${String(item.localHour).padStart(2, '0')}:00`));
      if (item.persisted === false) li.append(el('span', 'dimtag', '未落盘'));
      if (item.problems && item.problems.length) li.append(el('span', 'err', item.problems[0]));
      ui.stream.append(li);
    }
    ui.stream._n = want.length;
    ui.stream._first = want[0];
  }
}

async function loadRuns() {
  const data = await api('/api/runs');
  const body = $('#runs-tbl tbody');
  body.innerHTML = '';
  for (const r of data.rows.slice(0, 60)) {
    const tr = el('tr');
    const name = r.name || r.templateName || r.templateId;
    tr.append(
      el('td', '', fmtTime(r.startedAt)),
      el('td', '', name),
      el('td', '', r.templateName || r.templateId),
      el('td', '', (r.def && r.def.geoMode) || '—'),
      el('td', '', `${(r.stats.done + r.stats.skipped)}/${r.stats.total}`),
      el('td', '', ``),
      el('td', '', STATE_TEXT[r.state] || r.state),
    );
    tr.children[5].innerHTML = `<span class="s-ok">${r.stats.sent}</span> / <span class="s-fail">${r.stats.failed + r.stats.error}</span>`;
    const detail = el('button', 'mini', '详情');
    detail.addEventListener('click', () => {
      $$('#tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === 'stats'));
      $$('.tab').forEach((t) => t.classList.toggle('on', t.id === 'tab-stats'));
      openDetail(r.id);
    });
    const stop = el('button', 'mini', '停止');
    stop.disabled = !isLive(r.state);
    stop.addEventListener('click', async () => {
      await api(`/api/runs/${encodeURIComponent(r.id)}/stop`, { method: 'POST', body: {} });
      toast('已请求停止');
    });
    const td = el('td');
    td.append(detail, ' ', stop);
    tr.append(td);
    body.append(tr);
  }
  // keep the live cards in step: refresh known entries, add new live ones,
  // drop entries for tasks that no longer exist
  const known = new Set(data.rows.map((r) => r.id));
  for (const id of [...liveRuns.keys()]) if (!known.has(id)) liveRuns.delete(id);
  for (const r of data.rows) {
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
    curve = { mode: 'custom', name: c.name, points: c.points };
  }
  try {
    const body = {
      name: $('#run-name').value,
      templateId: $('#run-template').value,
      geoMode: $('#run-geo').value,
      count: Number($('#run-count').value),
      concurrency: Number($('#run-conc').value),
      retries: Number($('#run-retry').value),
      recordMode: $('#run-record').value,
      windowHours: Number($('#run-window').value) || 0,
      noise: Math.min(1, Math.max(0, (Number($('#run-noise').value) || 0) / 100)),
      curve,
    };
    const out = await api('/api/runs', { method: 'POST', body });
    upsertLive(out.run);
    $('#run-current').textContent = `已创建任务 ${out.run.id} · ${out.run.templateName} · 共 ${out.run.stats.total}`;
    toast('任务已开始');
    loadRuns();
  } catch (err) {
    toast(err.message, true);
  }
});

$('#run-template').addEventListener('change', loadFill);
$('#run-geo').addEventListener('change', () => {
  loadFill();
  refreshCurvePreview();
});
['#run-count', '#run-window', '#run-noise'].forEach((sel) => $(sel).addEventListener('change', refreshCurvePreview));
$('#run-curve').addEventListener('change', refreshCurvePreview);

/* ================= stats: per-task ================= */

async function loadStatsTable() {
  const data = await api('/api/runs');
  const body = $('#st-task-tbl tbody');
  body.innerHTML = '';
  $('#st-count').textContent = `${data.rows.length} 条`;
  $('#st-empty').classList.toggle('hidden', data.rows.length > 0);
  for (const r of data.rows) {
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
    td.append(btn);
    tr.append(td);
    tr.dataset.run = r.id;
    body.append(tr);
  }
  if (detailId) {
    const me = data.rows.find((r) => r.id === detailId);
    if (me) $('#dt-stop').disabled = !isLive(me.state);
  }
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
  $('#dt-ok').textContent = sum.ok;
  $('#dt-fail').textContent = sum.fail;
  $('#dt-err').textContent = sum.err;
  $('#dt-rate').textContent = sum.total ? `${sum.rate}%` : '—';
  $('#dt-lat').textContent = `${sum.latency.avg}ms`;
  const done = (run.stats?.done || 0) + (run.stats?.skipped || 0);
  $('#dt-progress').textContent = `${done}/${run.stats?.total ?? '—'}`;
  const curveName = run.curve?.mode === 'custom'
    ? `自定义「${run.curve.name}」`
    : run.curve?.mode === 'preset'
      ? `内置「${run.curve.preset || run.curve.name}」`
      : '按当地作息';
  const noisePct = Math.round((Number(run.def?.noise) || 0) * 100);
  $('#dt-meta').textContent = [
    `任务 ${run.id}`,
    `模板 ${run.templateName || run.templateId}`,
    `地区 ${run.def?.geoMode || '—'}`,
    `曲线 ${curveName}`,
    noisePct > 0 ? `噪声 ±${noisePct}%` : '',
    `窗口 ${run.def?.windowHours ? `${run.def.windowHours} 小时` : '尽快发'}`,
    `开始 ${fmtDate(run.startedAt)}`,
    run.endedAt ? `结束 ${fmtDate(run.endedAt)}` : '',
    `明细范围 ${data.ledger.scope === 'session' ? '本会话（运行中）' : '磁盘全量'}`,
  ].filter(Boolean).join(' · ');
  $('#dt-stop').disabled = !isLive(run.state);
  $('#dt-del').disabled = isLive(run.state);
  drawTaskCurve($('#dt-curve'), run, 110);
  drawBars($('#dt-hour'), sum.byHour);
  fillGeoTable('#dt-geo', sum.byGeo);

  tbody.innerHTML = more ? tbody.innerHTML : '';
  for (const r of data.ledger.rows) {
    const tr = el('tr');
    tr.append(
      el('td', '', fmtTime(r.ts)),
      el('td', r.status === 'sent' ? 's-ok' : r.status === 'failed' ? 's-fail' : 's-err', STATUS_TEXT[r.status] || r.status),
      el('td', '', r.geo || '—'),
      el('td', '', r.localHour != null ? `${String(r.localHour).padStart(2, '0')}:00` : '—'),
      el('td', '', r.ip || '—'),
      el('td', '', String(r.httpStatus ?? '—')),
      el('td', '', r.ms != null ? `${r.ms}ms` : '—'),
      el('td', '', (r.body || '').slice(0, 40)),
    );
    tr.addEventListener('click', () => {
      const box = $('#dt-log-detail');
      box.classList.remove('hidden');
      box.textContent = [
        `时间 ${r.ts}  状态 ${STATUS_TEXT[r.status] || r.status}${r.persisted === false ? '（未落盘，仅本会话）' : ''}`,
        `身份 ${r.identity}  地区 ${r.geo}  IP ${r.ip} (${r.ipSource})`,
        `模板 ${r.templateName} (${r.template})  HTTP ${r.httpStatus}  ${r.ms}ms${r.localHour != null ? `  当地 ${String(r.localHour).padStart(2, '0')}:00（${r.tz || '?'}）` : ''}`,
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

/* ---------------- charts ---------------- */

function drawBars(canvas, bins) {
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight || 110;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);
  const list = bins && bins.length ? bins : Array(24).fill(0);
  const max = Math.max(1, ...list);
  const bw = w / 24;
  list.forEach((v, i) => {
    const bh = (v / max) * (h - 14);
    ctx.fillStyle = i >= 18 || i <= 1 ? '#4ea1ff' : '#3a5677';
    ctx.fillRect(i * bw + 1, h - 12 - bh, bw - 2, bh);
  });
  ctx.fillStyle = '#8496a8';
  ctx.font = '9px sans-serif';
  for (let i = 0; i < 24; i += 4) ctx.fillText(String(i), i * bw + 1, h - 2);
}

/* ---------------- SSE ---------------- */

const es = new EventSource(appUrl('/api/events'));
es.onmessage = (ev) => {
  const e = JSON.parse(ev.data);
  if (e.type === 'start') {
    // a task started elsewhere (another tab, or the API): pull its record so
    // it shows up as a live card here too
    if (e.run && !liveRuns.has(e.run)) {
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
      queueRender();
    }
  }
  if (e.type === 'slot') {
    const en = liveRuns.get(e.run);
    if (en) {
      en.stream.unshift({
        at: fmtTime(new Date().toISOString()),
        slot: e.slot,
        status: e.status,
        geo: e.geo,
        seg: e.seg,
        localHour: e.localHour,
        persisted: e.persisted,
        problems: e.problems,
        label: e.label,
      });
      if (en.stream.length > 60) en.stream.length = 60;
      queueRender();
    }
  }
  if (e.type === 'idle') {
    const en = liveRuns.get(e.run);
    if (en) en.nextAt = e.nextAt;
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

setInterval(() => {
  if ($('#tab-run').classList.contains('on')) {
    loadRuns();
  }
  if ($('#tab-stats').classList.contains('on')) {
    loadStatsTable();
    if (detailId && !$('#task-detail').classList.contains('hidden')) {
      const firstPage = ($('#dt-log-tbl tbody').children.length || 0) <= 100;
      if (firstPage) refreshDetail(false);
    }
  }
}, 4000);
