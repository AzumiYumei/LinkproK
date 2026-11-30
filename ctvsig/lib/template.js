'use strict';
/**
 * Signal templates — the half the operator fills in.
 *
 * A template is pure data: an endpoint, a query key list, a header list, a
 * success rule and a body sample. Each of those may contain `{{field}}`
 * bindings that are resolved from the generated identity at send time, so the
 * operator only ever decides *which* generated field goes into *which* key.
 *
 * Bindings are validated against the identity key catalog on save, which is
 * what keeps a mismatch (typo, renamed field) from quietly sending empties.
 */
const { resolve, keyCatalog, makeIdentity, HEADER_MAP } = require('./identity');

const METHODS = new Set(['GET', 'POST']);
const BODY_TYPES = new Set(['none', 'json', 'form']);

class TemplateError extends Error {}

const id = () =>
  `tpl_${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-4)}`;

/** Fresh, schema-checked shape. Unknown keys are dropped. */
function normalize(input = {}) {
  const t = {
    id: input.id || id(),
    name: String(input.name || '未命名信号').slice(0, 80),
    kind: input.kind === 'mobile' ? 'mobile' : 'ctv',
    enabled: input.enabled !== false,
    method: String(input.method || 'GET').toUpperCase(),
    url: String(input.url || '').trim(),
    query: Array.isArray(input.query) ? input.query.map(pair) : [],
    headers: Array.isArray(input.headers) ? input.headers.map(pair) : [],
    bodyType: BODY_TYPES.has(input.bodyType) ? input.bodyType : 'none',
    body: String(input.body || ''),
    successStatus: input.successStatus == null || input.successStatus === '' ? 200 : Number(input.successStatus),
    successBody: String(input.successBody ?? ''),
    successJson: input.successJson && typeof input.successJson === 'object' ? input.successJson : {},
    successJsonMode: input.successJsonMode === 'all' ? 'all' : 'any',
    notes: String(input.notes || ''),
    createdAt: input.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const bad = [];
  if (!METHODS.has(t.method)) bad.push(`method 只能是 GET/POST，收到 ${t.method}`);
  if (!/^https?:\/\/[^\s]+$/i.test(t.url)) bad.push('url 必须是 http(s) 绝对地址');
  for (const [where, list] of [['query', t.query], ['headers', t.headers]]) {
    for (const [k, v] of list) {
      for (const name of bindings(v)) {
      if (!isBindable(name)) bad.push(`${where} 的 ${k} 绑定了未知字段 {{${name}}}`);
    }
    }
  }
  for (const [k, v] of Object.entries(t.successJson)) {
    for (const name of bindings(String(v))) {
      if (!isBindable(name)) bad.push(`successJson.${k} 绑定了未知字段 {{${name}}}`);
    }
  }
  if (!Number.isInteger(t.successStatus) || t.successStatus < 100 || t.successStatus > 599) {
    bad.push('successStatus 必须是 100–599 的整数');
  }
  for (const name of bindings(t.url)) if (!isBindable(name)) bad.push(`url 绑定了未知字段 {{${name}}}`);
  for (const name of bindings(t.body)) if (!isBindable(name)) bad.push(`body 绑定了未知字段 {{${name}}}`);

  if (bad.length) throw new TemplateError(bad.join('；'));
  return t;
}

const pair = (p) => {
  if (Array.isArray(p)) return [String(p[0] ?? ''), String(p[1] ?? '')];
  return [String(p?.key ?? p?.k ?? ''), String(p?.value ?? p?.v ?? '')];
};

/** Every {{name}} occurrence in a string. */
function bindings(text) {
  return [...String(text ?? '').matchAll(/\{\{\s*([a-z0-9_-]+)/gi)].map((m) => m[1].toLowerCase());
}

const CATALOG = new Set(
  keyCatalog(makeIdentity({ seed: 1 }))
    .map((x) => x.key.toLowerCase())
    .concat(
      Object.keys(HEADER_MAP).map((k) => k.toLowerCase()),
      Object.values(HEADER_MAP).map((k) => k.toLowerCase()),
      Object.keys(require('./identity').ALIAS).map((k) => k.toLowerCase()),
    ),
);
const isBindable = (name) => CATALOG.has(String(name).toLowerCase());

/** Names used by this template, in first-seen order. */
function usedFields(t) {
  const set = new Set();
  const scan = (s) => bindings(s).forEach((n) => set.add(n));
  scan(t.url);
  t.query.forEach(([, v]) => scan(v));
  t.headers.forEach(([, v]) => scan(v));
  scan(t.body);
  Object.values(t.successJson).forEach((v) => scan(String(v)));
  return [...set];
}

/** Build the concrete request for one identity. */
function build(t, identity, extra = {}) {
  const fill = (s) => resolve({ ...identity, ...extra }, s);
  const url = new URL(fill(t.url));
  for (const [k, v] of t.query) {
    if (!k) continue;
    url.searchParams.append(k, fill(v));
  }
  const headers = {};
  for (const [k, v] of t.headers) {
    if (!k) continue;
    headers[k] = fill(v);
  }
  // a body type implies a content type unless the template set one explicitly
  if (t.bodyType === 'json' && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) {
    headers['Content-Type'] = 'application/json';
  }
  let body = null;
  if (t.method === 'POST' && t.bodyType !== 'none') body = fill(t.body);
  return { method: t.method, url: url.href, headers, body };
}

/** Decide whether a response counts as a delivered signal. */
function judge(t, res) {
  const problems = [];
  if (res.error) problems.push(res.error);
  if (t.successStatus && res.status !== t.successStatus) problems.push(`状态 ${res.status} ≠ ${t.successStatus}`);
  if (t.successBody) {
    if (!res.body || !res.body.includes(t.successBody)) problems.push(`正文缺少 "${t.successBody.slice(0, 40)}"`);
  }
  const checks = Object.entries(t.successJson).filter(([, v]) => String(v).trim() !== '');
  if (checks.length) {
    let doc = null;
    try {
      doc = JSON.parse(res.body || '');
    } catch {
      problems.push('返回不是 JSON，无法校验字段');
    }
    if (doc && typeof doc === 'object') {
      const read = (path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc);
      const hits = checks.map(([path, want]) => {
        const got = read(path);
        const ok = String(want).includes('{{') ? true : String(got) === String(want);
        return { path, ok, got };
      });
      const pass = t.successJsonMode === 'all' ? hits.every((h) => h.ok) : hits.some((h) => h.ok);
      if (!pass) problems.push(`JSON 字段校验失败：${hits.filter((h) => !h.ok).map((h) => h.path).join(', ')}`);
    }
  }
  return { ok: problems.length === 0, problems };
}

/** Sample request rendered with a throwaway identity, for the UI preview. */
function preview(t) {
  const identity = makeIdentity({ seed: 12345, kind: t.kind });
  const req = build(t, identity);
  return { identity, request: req };
}

/** Bindable key catalog paired with a sample value, for the binding picker. */
function keyCatalogSample() {
  const sample = makeIdentity({ seed: 7 });
  return keyCatalog(sample).map((entry) => ({ ...entry, header: HEADER_MAP[entry.key] || null }));
}

module.exports = { TemplateError, normalize, build, judge, preview, usedFields, bindings, CATALOG, HEADER_MAP, id, keyCatalogSample };
