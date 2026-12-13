'use strict';
/**
 * Signal templates — the per-arm request shape an app template compiles to.
 *
 * A template is pure data: an endpoint, a query key list, a header list, a
 * success rule and a body sample. Each of those may contain `{{field}}`
 * bindings that are resolved from the generated identity at send time, so the
 * operator only ever decides *which* generated field goes into *which* key.
 *
 * The legacy single-arm template library is gone: arms are edited inside an
 * app template. This module is the request engine the app arms still use.
 *
 * Bindings are validated against the identity key catalog on save, which is
 * what keeps a mismatch (typo, renamed field) from quietly sending empties.
 */
const sdk = require('./sdk');
const { resolve, HEADER_MAP } = sdk;

const METHODS = new Set(['GET', 'POST']);
const BODY_TYPES = new Set(['none', 'json', 'form']);
const SHELLS = Object.keys(sdk.TV_SHELLS);
/** ctv 模板缺省的外壳权重：Samsung/LG 占多数，棒/盒是少数（与 market 实况同形）。 */
const DEFAULT_OS = { tizen: 35, webos: 30, roku: 20, fireos: 10, androidtv: 5 };

/** The three arms and the kind each one is welded to. */
const ARM_KIND = { vta: 'mobile', cta: 'mobile', ctv: 'ctv' };
const ARMS = Object.keys(ARM_KIND);

/** AF's closed platform vocabulary; shells fold onto it (no androidtv/fireos). */
const PLATFORMS = new Set(['android', 'ios', 'tizen', 'webos', 'smartcast', 'roku', 'windowsphone', 'vidaa', 'PlayStation', 'website']);
const SHELL_PLATFORM = { tizen: 'tizen', webos: 'webos', roku: 'roku', fireos: 'android', androidtv: 'android' };

/** `bound` key → the identity field it must equal. Also the alias table `judge`
 * looks the key up with: the first spelling is the parameter name, and a
 * second is added only where AF carries the value as a header instead. */
const BOUND = {
  af_ip: { field: 'ip', also: 'x-forwarded-for' },
  af_ua: { field: 'ua', also: 'user-agent' },
  af_source_platform: { field: 'platform' },
  af_source_device_category: { field: 'category' },
  af_model: { field: 'model' },
  af_os_version: { field: 'os_version' },
  advertising_id: { field: 'gaid' },
};

const MOBILE_EXPECT = {
  require: ['af_ip', 'af_ua', 'af_model', 'af_os_version'],
  bound: ['af_ip', 'af_ua', 'af_source_platform', 'af_source_device_category', 'af_model', 'af_os_version'],
  forbid: ['advertising_id', 'gps_adid', 'af_uid'],
};
const CTV_EXPECT = {
  require: ['af_ip', 'af_ua'],
  bound: ['af_ip', 'af_ua', 'af_source_platform', 'af_source_device_category'],
  forbid: ['advertising_id', 'gps_adid', 'af_uid', 'af_model', 'af_os_version'],
};
/** Per-arm default expect; `cta` carries the GAID, `ctv` never does. */
const DEFAULT_EXPECT = {
  vta: MOBILE_EXPECT,
  cta: MOBILE_EXPECT,
  ctv: CTV_EXPECT,
};

class TemplateError extends Error {}

const id = () =>
  `tpl_${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-4)}`;

/** Fresh, schema-checked shape. Unknown keys are dropped. */
function normalize(input = {}) {
  const bad = [];
  const notes = [];
  const arm = normArm(input.arm, input.kind, bad, notes);
  const kind = ARM_KIND[arm] || (input.kind === 'mobile' ? 'mobile' : 'ctv');
  const os = normOs(input.os, kind, bad);
  const t = {
    id: input.id || id(),
    name: String(input.name || '未命名信号').slice(0, 80),
    arm,
    kind,
    os,
    platforms: normPlatforms(input.platforms, os, bad),
    category: normCategory(input.category, kind, bad),
    expect: normExpect(input.expect, arm, bad),
    network: {
      af_ip_must_equal_device_egress: input.network && typeof input.network === 'object'
        && input.network.af_ip_must_equal_device_egress === false ? false : true,
    },
    enabled: input.enabled !== false,
    method: String(input.method || 'GET').toUpperCase(),
    url: String(input.url || '').trim(),
    query: Array.isArray(input.query) ? input.query.map(pair) : [],
    headers: Array.isArray(input.headers) ? input.headers.map(pair) : [],
    bodyType: BODY_TYPES.has(input.bodyType) ? input.bodyType : 'none',
    body: String(input.body || ''),
    promotions: normPromotions(input.promotions, bad),
    successStatus: input.successStatus == null || input.successStatus === '' ? 200 : Number(input.successStatus),
    successBody: String(input.successBody ?? ''),
    successJson: input.successJson && typeof input.successJson === 'object' ? input.successJson : {},
    successJsonMode: input.successJsonMode === 'all' ? 'all' : 'any',
    rejectCacheError: input.rejectCacheError !== false,
    notes: String(input.notes || ''),
    createdAt: input.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  for (const shell of Object.keys(t.os)) {
    if (!SHELLS.includes(shell)) bad.push(`os 含未知外壳 ${shell}（可选 ${SHELLS.join('/')}）`);
  }
  // mobile 模板不分配外壳，入参里的 os 一律忽略（留空）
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

  if (notes.length) t.notes = [t.notes, ...notes].filter(Boolean).join('；');
  if (bad.length) throw new TemplateError(bad.join('；'));
  return t;
}

/** `os` is a shell → positive weight map, keyed by the SDK's TV vocabulary.
 * A ctv template that names no shell gets the default mix; a mobile one is empty. */
function normOs(input, kind) {
  const out = {};
  if (kind === 'mobile') return out;
  if (!input || typeof input !== 'object' || !Object.keys(input).length) return { ...DEFAULT_OS };
  for (const [shell, w] of Object.entries(input)) {
    const weight = Number(w);
    if (Number.isFinite(weight) && weight > 0) out[String(shell).toLowerCase()] = weight;
  }
  // all-zero weights fall back to the default mix rather than an empty draw
  return Object.keys(out).length ? out : { ...DEFAULT_OS };
}

/** `arm` is authoritative; a bare `kind` (older rows) backfills it and notes it.
 * The three mobile arms are indistinguishable from `kind` alone, so `vta` is
 * the backfill — enough to run, the operator can retag. */
function normArm(arm, kind, bad, notes) {
  if (arm != null && arm !== '') {
    const a = String(arm).toLowerCase();
    if (!ARM_KIND[a]) {
      bad.push(`arm 只能是 ${ARMS.join('/')}，收到 ${arm}`);
      return 'ctv';
    }
    if (kind != null && kind !== '' && ARM_KIND[a] !== kind) {
      bad.push(`arm ${a} 要求 kind '${ARM_KIND[a]}'，收到 '${kind}'`);
    }
    return a;
  }
  const k = kind === 'mobile' ? 'mobile' : 'ctv';
  const a = k === 'mobile' ? 'vta' : 'ctv';
  notes.push(`缺 arm，按 kind '${k}' 回填 ${a}`);
  return a;
}

/** `platforms` is optional; when absent it folds out of `os`. Values must land
 * in AF's closed set. A ctv template with no platforms defaults to the shells'
 * folded values, i.e. android for fireos/androidtv. */
function normPlatforms(input, os, bad) {
  if (input == null) {
    const derived = new Set();
    for (const shell of Object.keys(os)) derived.add(SHELL_PLATFORM[shell] || shell);
    return derived.size ? [...derived] : ['android'];
  }
  const list = [].concat(input).map((p) => String(p));
  for (const p of list) if (!PLATFORMS.has(p)) bad.push(`platforms 含未知平台 ${p}（可选 ${[...PLATFORMS].join('/')}）`);
  return [...new Set(list)];
}

const CATEGORIES = new Set(['tv', 'set_top_box', 'mobile_phone']);

/** Promotion-pool binding names. A template that declares `promotions` may bind
 * these; each send resolves to the one promotion the slot drew (see `build`).
 * `promo_pid` is the app template's channel pid pool (independent of the drama
 * pool), so an arm's `pid` slot can vary per slot. `promo_number` / `promo_name`
 * let an arm compose a channel-specific value. */
const PROMO_FIELDS = new Set(['promo_id', 'promo_number', 'promo_name', 'promo_c', 'promo_deep_link', 'promo_url', 'promo_pid']);
/** `category` is only an assertion; the rendered value always comes from the
 * identity. A mobile arm must say mobile_phone (or say nothing). */
function normCategory(input, kind, bad) {
  if (input == null || input === '') return null;
  const c = String(input);
  if (!CATEGORIES.has(c)) bad.push(`category 只能是 ${[...CATEGORIES].join('/')}，收到 ${c}`);
  if (kind === 'mobile' && c === 'set_top_box') bad.push('mobile 臂的 category 不能是 set_top_box');
  if (kind === 'ctv' && c === 'mobile_phone') bad.push('ctv 臂的 category 不能是 mobile_phone');
  return c;
}

/** The `pid` query value an arm sends (`pid=Social_…`), or null when the arm
 * names none. The app template's pid pool replaces it per slot (`{{promo_pid}}`
 * or the bare literal), so one app can carry several channels' pids. */
function armPid(tpl) {
  if (!tpl || !Array.isArray(tpl.query)) return null;
  const hit = tpl.query.find(([k]) => String(k).toLowerCase() === 'pid');
  return hit ? String(hit[1] ?? '').trim() || null : null;
}

/** Bind a pid pool row onto the per-send record, so an arm whose pid slot is
 * `{{promo_pid}}` renders the slot's drawn channel pid. */
function applyPid(rec, pid) {
  if (!rec || pid == null || pid === '') return rec;
  rec.promo_pid = String(pid);
  return rec;
}

/**
 * A template's optional promotion pool: a named list of landing links the send
 * picks from, so one channel signal mixes several dramas instead of a single
 * hard-coded one. Each row is `{ id, name, c, deep_link_value, url, weight }`:
 * `c` and `deep_link_value` are the query values that vary per drama, `url` is
 * the landing page (for the panel/preview), `weight` is the draw share
 * (default 1; a plain list is an equal draw). A pool with any malformed row is
 * rejected rather than silently narrowed.
 */
function normPromotions(input, bad) {
  if (input == null) return [];
  if (!Array.isArray(input)) {
    bad.push('promotions 必须是数组');
    return [];
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < input.length; i++) {
    const p = input[i];
    if (!p || typeof p !== 'object') { bad.push(`promotions[${i}] 不是对象`); continue; }
    const id = String(p.id || '').trim();
    const c = String(p.c || '').trim();
    const deep = String(p.deep_link_value ?? p.deepLink ?? '').trim();
    if (!id) { bad.push(`promotions[${i}] 缺 id`); continue; }
    if (seen.has(id)) { bad.push(`promotions 重复 id ${id}`); continue; }
    if (!c || !deep) { bad.push(`promotions ${id} 缺 c 或 deep_link_value`); continue; }
    seen.add(id);
    const w = Number(p.weight);
    out.push({
      id,
      name: String(p.name || id).slice(0, 120),
      c,
      deep_link_value: deep,
      url: String(p.url || p.promotionUrl || '').trim(),
      weight: Number.isFinite(w) && w > 0 ? w : 1,
    });
  }
  if (input.length && !out.length) bad.push('promotions 全部无效');
  return out;
}

/** Explicit `expect` replaces the arm default as a whole (no merge); absent
 * keys fall back to the arm default. Bound keys must be known and may not also
 * be forbidden. */
function normExpect(input, arm, bad) {
  const base = DEFAULT_EXPECT[arm] || CTV_EXPECT;
  if (!input || typeof input !== 'object') return cloneExpect(base);
  const out = { ...cloneExpect(base) };
  for (const key of ['require', 'bound', 'forbid']) {
    if (input[key] == null) continue;
    if (!Array.isArray(input[key])) {
      bad.push(`expect.${key} 必须是数组`);
      continue;
    }
    out[key] = input[key].map((k) => String(k).toLowerCase());
  }
  for (const k of out.bound) if (!BOUND[k]) bad.push(`expect.bound 含不可识别字段 ${k}（可选 ${Object.keys(BOUND).join('/')}）`);
  const both = out.bound.filter((k) => out.forbid.includes(k));
  if (both.length) bad.push(`expect.bound 与 forbid 同时含 ${both.join(', ')}`);
  return out;
}
const cloneExpect = (e) => ({ require: [...e.require], bound: [...e.bound], forbid: [...e.forbid] });

const pair = (p) => {
  if (Array.isArray(p)) return [String(p[0] ?? ''), String(p[1] ?? '')];
  return [String(p?.key ?? p?.k ?? ''), String(p?.value ?? p?.v ?? '')];
};

/** Every {{name}} occurrence in a string. */
function bindings(text) {
  return [...String(text ?? '').matchAll(/\{\{\s*([a-z0-9_-]+)/gi)].map((m) => m[1].toLowerCase());
}

const CATALOG = new Set(
  sdk.keys(sdk.generate({ seed: 1 }))
    .map((x) => x.key.toLowerCase())
    .concat(
      Object.keys(HEADER_MAP).map((k) => k.toLowerCase()),
      Object.values(HEADER_MAP).map((k) => k.toLowerCase()),
      Object.keys(sdk.ALIAS).map((k) => k.toLowerCase()),
      [...PROMO_FIELDS],
    ),
);
const isBindable = (name) => CATALOG.has(String(name).toLowerCase());

/**
 * Draw one promotion from a template's pool for a slot. `index` is the slot's
 * position (task-stable) and `key` is the task key, so the same slot always
 * draws the same drama (a retry re-announces one event) while different tasks
 * mix differently. The draw is weighted by each row's `weight`, so the share of
 * a drama over a long run follows its weight ("按比例分配"): a large task lands
 * each row in proportion. With no pool this is `null`.
 */
function pickPromotion(t, index = 0, key = 0) {
  const pool = t && Array.isArray(t.promotions) ? t.promotions : null;
  if (!pool || !pool.length) return null;
  if (pool.length === 1) return pool[0];
  let total = 0;
  for (const p of pool) total += Number(p.weight) > 0 ? Number(p.weight) : 1;
  // a 32-bit hash of (index, key) gives a stable, well-spread uniform draw;
  // scaling it by the total weight then walking the cumulative sum selects a row
  const h = (Number(index) || 0) ^ (Math.imul(Number(key) | 0, 0x9e3779b1) >>> 0);
  const u = (Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0) / 4294967296;
  let x = u * total;
  for (const p of pool) {
    x -= Number(p.weight) > 0 ? Number(p.weight) : 1;
    if (x <= 0) return p;
  }
  return pool[pool.length - 1];
}

/** Bind the drawn promotion's fields onto a record so `{{promo_*}}` resolves.
 * A promotion row paired with a pid-pool row also carries `pid`, which renders
 * the arm's `pid` slot (`{{promo_pid}}`). */
function applyPromotion(rec, promo) {
  if (!promo) return rec;
  rec.promo_id = promo.id;
  rec.promo_c = promo.c;
  rec.promo_deep_link = promo.deep_link_value;
  rec.promo_url = promo.url;
  rec.promo_number = promo.number != null ? String(promo.number) : String(promo.id || '').replace(/^.*?(\d+).*$/, '$1');
  rec.promo_name = promo.name || promo.id;
  if (promo.pid) rec.promo_pid = String(promo.pid);
  return rec;
}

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

/** Build the concrete request for one identity. The returned `ctx` is what
 * `judge` proves: the values actually appended (post-render), the headers the
 * send will carry, and the identity they came from. */
function build(t, identity, extra = {}) {
  const fill = (s) => resolve({ ...identity, ...extra }, s);
  const url = new URL(fill(t.url));
  const params = {};
  for (const [k, v] of t.query) {
    if (!k) continue;
    url.searchParams.append(k, fill(v));
    params[k] = fill(v);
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
  return { method: t.method, url: url.href, headers, body, ctx: { params, headers, body, identity: { ...identity, ...extra } } };
}

const lower = (o) => {
  const out = {};
  for (const [k, v] of Object.entries(o || {})) out[k.toLowerCase()] = v;
  return out;
};

/** Decide whether a response counts as a delivered signal.
 *
 * `ctx` is mandatory whenever the template declares a require/bound rule: the
 * platform never echoes the parameters back, so the only place they can be
 * proven is the built request. `bound` compares the sent value against the
 * identity field it must have come from; `forbid` only cares that the key is
 * absent. */
function judge(t, res, ctx) {
  const top = [];
  const expect = t.expect || {};
  if (!ctx || !ctx.identity) {
    if ((expect.require || []).length || (expect.bound || []).length || (expect.forbid || []).length) {
      top.push('no build context');
    }
  } else {
    const sent = { ...lower(ctx.params), ...lower(ctx.headers) };
    const has = (k) => Object.prototype.hasOwnProperty.call(sent, k);
    const lookup = (k) => {
      const names = [k, BOUND[k] && BOUND[k].also].filter(Boolean);
      for (const name of names) {
        if (name === k) { if (has(k)) return sent[k]; continue; }
        if (has(name)) return sent[name];
      }
      return undefined;
    };
    for (const k of expect.require || []) {
      if (!has(k)) top.push(`缺必需参数 ${k}`);
    }
    for (const k of expect.bound || []) {
      const got = lookup(k);
      if (got === undefined) { top.push(`缺绑定参数 ${k}`); continue; }
      const want = ctx.identity[BOUND[k].field];
      if (String(got) !== String(want)) top.push(`绑定不符 ${k}: "${String(got).slice(0, 60)}" ≠ "${String(want).slice(0, 60)}"`);
    }
    for (const k of expect.forbid || []) {
      if (has(k)) top.push(`不应出现的参数 ${k}`);
    }
  }
  const problems = [...top];
  const hdr = res.headers || {};
  const xcache = String(hdr['x-cache'] ?? hdr['X-Cache'] ?? '');
  let cacheState = null;
  // An edge that answered for the origin (CloudFront with no upstream
  // traceparent) is not a delivery: the origin was never reached. It is its
  // own outcome so the runner can park it on the CDN cooldown instead of
  // burning the short in-place retry against a broken edge.
  let edge = false;
  const serverHdr = String(hdr.server ?? hdr.Server ?? '');
  const traced = String(hdr.traceparent ?? hdr.Traceparent ?? '').trim();
  if (/cloudfront/i.test(serverHdr) && !traced) edge = true;
  if (xcache) {
    // A CDN error page is never a delivered signal, even when it answers 200
    // with the right body: the request never reached the business endpoint.
    // This is a hard rule (not a per-template opt-out) — `x-cache: Error…`
    // always fails the row so a cached error cannot inflate the success count.
    if (/\berror\b/i.test(xcache)) {
      cacheState = 'error';
      edge = true;
      problems.push(`缓存错误页（x-cache: ${xcache.slice(0, 60)}）`);
    } else if (/\bhit\b/i.test(xcache)) {
      cacheState = 'hit';
      problems.push('cache hit');
    } else {
      cacheState = 'miss';
    }
  }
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
        // an expected value may itself be a template: fill it from the identity
        const target = String(want).includes('{{') && ctx && ctx.identity ? resolve(ctx.identity, String(want)) : String(want);
        return { path, ok: String(got) === target, got };
      });
      const pass = t.successJsonMode === 'all' ? hits.every((h) => h.ok) : hits.some((h) => h.ok);
      if (!pass) problems.push(`JSON 字段校验失败：${hits.filter((h) => !h.ok).map((h) => h.path).join(', ')}`);
    }
  }
  const ok = problems.length === 0 || problems.every((p) => p === 'cache hit');
  return { ok, problems, cacheState, edge: edge && !ok };
}

/** Bindable key catalog paired with a sample value, for the binding picker. */
function keyCatalogSample() {
  // the SDK catalog already carries each key's header spelling and a sample
  return sdk.keys(sdk.generate({ seed: 7 }));
}

module.exports = { TemplateError, normalize, build, judge, usedFields, bindings, CATALOG, HEADER_MAP, id, keyCatalogSample, DEFAULT_OS, DEFAULT_EXPECT, BOUND, ARM_KIND, ARMS, PLATFORMS, PROMO_FIELDS, pickPromotion, applyPromotion, applyPid, armPid, normPromotions };
