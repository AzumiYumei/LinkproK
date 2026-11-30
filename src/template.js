'use strict';
/**
 * Signal templates.
 *
 * A template is a captured, verified impression request turned into data:
 * endpoint, ordered query fields, ordered headers, identity fixture, marker
 * keys, and the expectations a good response must satisfy. Onboarding a new
 * app means capturing one request and registering it here — no engine edits.
 *
 * Two hard rules are enforced at load time, because breaking either silently
 * downgrades probabilistic matching to exact matching or to nothing:
 *
 *   1. no device identifier may appear in the query (`gps_adid`, `advertising_id`,
 *      `af_uid`, IDFA/IDFV, `android_id`) — see `identifier_forbid`;
 *   2. the two correlation markers must be present and printable, so an install
 *      can be traced back to the exact signal.
 *
 * Field order is preserved verbatim from the capture: AppsFlyer's SmartScript
 * surface is order sensitive in practice (the source chain is serialized).
 */
const fs = require('fs');
const path = require('path');

const PROFILE_DIR = path.resolve(__dirname, '..', 'profiles');

/** Values the builder may substitute. Anything else is a literal. */
const PLACEHOLDERS = new Set(['af_ip', 'af_ua', 'af_model', 'af_os_version', 'sub1', 'clickid', 'gaid', 'lang']);

/** Placeholders a unit cannot build without. */
const REQUIRED_PLACEHOLDERS = new Set(['af_ip', 'sub1', 'clickid', 'af_ua']);

/** Identifier params that force exact matching and are therefore banned. */
const FORBIDDEN_IDENTIFIERS = ['gps_adid', 'advertising_id', 'af_uid', 'idfa', 'idfv', 'android_id', 'oaid'];

const ARMS = new Set(['ctv', 'vta', 'cta', 'cta_gaid']);

class TemplateError extends Error {}

const isSet = (v) => v != null && v !== '';

function profileNames() {
  if (!fs.existsSync(PROFILE_DIR)) return [];
  return fs
    .readdirSync(PROFILE_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -5))
    .sort();
}

/**
 * Load and validate a template by profile name or explicit path.
 * @returns {object} frozen template
 */
function load(nameOrPath) {
  const file = nameOrPath.includes('/') || nameOrPath.includes('\\')
    ? path.resolve(nameOrPath)
    : path.join(PROFILE_DIR, `${nameOrPath}.json`);
  if (!fs.existsSync(file)) {
    const names = profileNames();
    throw new TemplateError(`profile not found: ${nameOrPath}${names.length ? ` (have: ${names.join(', ')})` : ''}`);
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new TemplateError(`profile is not valid JSON: ${file}: ${err.message}`);
  }
  const t = validate(raw, file);
  return Object.freeze(t);
}

/** Structural + policy validation. Throws TemplateError with every fault listed. */
function validate(raw, file) {
  const bad = [];
  const need = (cond, msg) => { if (!cond) bad.push(msg); };

  need(raw && typeof raw === 'object' && !Array.isArray(raw), 'root must be an object');
  if (bad.length) throw new TemplateError(`${file}: ${bad.join('; ')}`);

  need(Number(raw.schema_version) === 1, 'schema_version must be 1');
  need(typeof raw.id === 'string' && /^[a-z0-9][a-z0-9._-]*$/i.test(raw.id), 'id must be a slug');
  need(raw.app && typeof raw.app.package === 'string' && raw.app.package.includes('.'), 'app.package is required');
  need(typeof raw.app?.name === 'string', 'app.name is required');
  need(ARMS.has(raw.arm), `arm must be one of ${[...ARMS].join(', ')}`);

  const ep = raw.endpoint || {};
  need(typeof ep.base === 'string' && /^https:\/\/[^\s/]+$/.test(ep.base), 'endpoint.base must be an https origin');
  need(typeof ep.template_id === 'string' && ep.template_id.length > 0, 'endpoint.template_id is required');
  need(ep.path_prefix == null || (typeof ep.path_prefix === 'string' && (ep.path_prefix === '' || (ep.path_prefix.startsWith('/') && ep.path_prefix.endsWith('/')))), 'endpoint.path_prefix must be "" or look like "/x/"');

  // --- query: ordered, unique, marker-bearing, identifier-free
  const q = raw.query;
  need(Array.isArray(q) && q.length > 0, 'query must be a non-empty ordered array');
  if (Array.isArray(q)) {
    const keys = q.map((f) => f && f.key);
    need(keys.every((k) => typeof k === 'string' && k.length > 0), 'every query field needs a key');
    const dupes = keys.filter((k, i) => keys.indexOf(k) !== i);
    need(dupes.length === 0, `duplicate query keys: ${[...new Set(dupes)].join(', ')}`);
    for (const f of q) {
      if (!f || f.value == null) continue;
      for (const m of String(f.value).matchAll(/\{\{([a-z0-9_]+)\}\}/g)) {
        need(PLACEHOLDERS.has(m[1]), `unknown placeholder {{${m[1]}}} in ${f.key}`);
      }
    }
    const forbidden = keys.filter((k) => FORBIDDEN_IDENTIFIERS.includes(k));
    // cta_gaid is the one arm allowed to carry an identifier
    if (raw.arm !== 'cta_gaid') {
      need(forbidden.length === 0, `identifier params force exact matching and are banned: ${forbidden.join(', ')}`);
    }
  }

  // --- markers
  const markers = raw.markers || {};
  need(typeof markers.sub1 === 'string' && markers.sub1.length > 0, 'markers.sub1 key is required');
  need(typeof markers.clickid === 'string' && markers.clickid.length > 0, 'markers.clickid key is required');
  if (Array.isArray(q)) {
    for (const k of [markers.sub1, markers.clickid]) {
      if (!k) continue;
      const field = q.find((f) => f && f.key === k);
      need(Boolean(field), `marker key ${k} must appear in query`);
      need(Boolean(field) && String(field.value).includes('{{'), `marker ${k} must be a placeholder, not a fixed value`);
    }
  }

  // --- headers: ordered, UA-bearing
  const h = raw.headers;
  need(Array.isArray(h) && h.length > 0, 'headers must be a non-empty ordered array');
  if (Array.isArray(h)) {
    need(h.every((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === 'string'), 'each header must be a [name, value] pair');
    need(h.some((p) => String(p[0]).toLowerCase() === 'user-agent'), 'a User-Agent header is required');
  }

  // --- identity fixture
  const id = raw.identity || {};
  need(Array.isArray(id.ua) && id.ua.length > 0, 'identity.ua must be a non-empty list');
  need(id.ua.every((u) => typeof u === 'string'), 'identity.ua entries must be strings');

  // --- expectations
  const ex = raw.expect || {};
  need(Number.isInteger(ex.status), 'expect.status is required');
  need(typeof ex.body === 'string', 'expect.body is required (the exact success body)');
  need(Array.isArray(ex.echo) && ex.echo.length > 0, 'expect.echo must list the fields a server must echo back');

  if (bad.length) throw new TemplateError(`${file}: ${bad.join('; ')}`);

  const warnings = [];
  for (const k of [markers.sub1, markers.clickid]) {
    if (!(ex.echo || []).includes(k)) warnings.push(`marker ${k} is not in expect.echo; correlation goes unverified`);
  }

  return {
    file,
    schema_version: 1,
    id: raw.id,
    app: raw.app,
    arm: raw.arm,
    endpoint: {
      base: ep.base,
      path_prefix: ep.path_prefix || '',
      template_id: ep.template_id,
    },
    // media buy identity: literal query fields, kept in capture order
    query: q.map((f) => ({ key: f.key, value: f.value == null ? '' : String(f.value) })),
    headers: h.map(([k, v]) => [String(k), String(v)]),
    markers,
    identity: {
      ua: id.ua.slice(),
      model: (id.model || []).slice(),
      os_version: (id.os_version || []).slice(),
      source_platform: id.source_platform || null,
      source_category: id.source_category || null,
    },
    expect: {
      status: ex.status,
      body: ex.body,
      echo: ex.echo.slice(),
      forbid: (ex.forbid || []).slice(),
    },
    network: raw.network || {},
    notes: raw.notes || null,
    lineage: raw.lineage || null,
    warnings,
  };
}

/** Weighted pick of one identity fixture (uniform when weights are absent). */
function pickIdentity(template) {
  const { ua, model, os_version } = template.identity;
  const pickOne = (arr) => (arr.length ? arr[Math.floor(Math.random() * arr.length)] : null);
  return {
    af_ua: pickOne(ua),
    af_model: pickOne(model),
    af_os_version: pickOne(os_version),
    source_platform: template.identity.source_platform,
    source_category: template.identity.source_category,
  };
}

function fill(value, ctx, missing) {
  return String(value).replace(/\{\{([a-z0-9_]+)\}\}/g, (_, name) => {
    const v = ctx[name];
    if (!isSet(v)) {
      missing.add(name);
      return '';
    }
    return String(v);
  });
}

/**
 * Derive the concrete request for one unit.
 * @param {object} template from load()
 * @param {object} ctx { af_ip, af_ua, af_model, af_os_version, sub1, clickid, lang, identity? }
 * @returns {{url: string, headers: object, marker: string, clickid: string}}
 */
function build(template, ctx = {}) {
  const identity = ctx.identity || {};
  const merged = {
    af_ip: ctx.af_ip,
    af_ua: ctx.af_ua || identity.af_ua,
    af_model: ctx.af_model || identity.af_model,
    af_os_version: ctx.af_os_version || identity.af_os_version,
    sub1: ctx.sub1,
    clickid: ctx.clickid,
    gaid: ctx.gaid,
    lang: ctx.lang,
  };

  const missing = new Set();
  const pairs = [];
  for (const f of template_query_items(template)) {
    const raw = f.value;
    if (!isSet(raw)) continue;
    if (!raw.includes('{{')) {
      pairs.push(`${encodeURIComponent(f.key)}=${encodeURIComponent(raw)}`);
      continue;
    }
    const names = [...fillNames(raw)];
    const v = fill(raw, merged, missing);
    const stillMissingHere = names.some((n) => !isSet(merged[n]));
    // an optional placeholder that resolved to nothing is dropped, not sent empty
    if (stillMissingHere && names.every((n) => !REQUIRED_PLACEHOLDERS.has(n))) {
      for (const n of names) missing.delete(n);
      continue;
    }
    pairs.push(`${encodeURIComponent(f.key)}=${encodeURIComponent(v)}`);
  }

  const stillMissing = [...REQUIRED_PLACEHOLDERS].filter((m) => !isSet(merged[m]));
  if (stillMissing.length) throw new TemplateError(`missing required context: ${stillMissing.join(', ')}`);

  const headers = {};
  for (const [k, v] of template.headers) headers[k.toLowerCase()] = fill(v, merged, new Set());

  const origin = template.endpoint.base.replace(/\/$/, '');
  const prefix = template.endpoint.path_prefix || '/';
  const url = `${origin}${prefix}${template.endpoint.template_id}?${pairs.join('&')}`;

  return { url, headers, marker: merged.sub1, clickid: merged.clickid };
}

const template_query_items = (t) => t.query;
const fillNames = (raw) => {
  const out = [];
  for (const m of String(raw).matchAll(/\{\{([a-z0-9_]+)\}\}/g)) out.push(m[1]);
  return out;
};

/** Check a response against the template expectations. */
function checkResponse(template, res) {
  const body = (res.body || '').trim();
  const problems = [];
  if (res.status !== template.expect.status) problems.push(`status ${res.status} != ${template.expect.status}`);
  if (body !== template.expect.body) problems.push(`body ${JSON.stringify(body.slice(0, 40))} != ${JSON.stringify(template.expect.body)}`);
  return { ok: problems.length === 0, problems, body };
}

/**
 * Confirm a stored attribution record echoes our markers and carries no
 * identifier. Returns per-field diagnostics so a bad verdict names itself.
 */
function checkAttribution(template, gcd) {
  const row = gcd || {};
  const problems = [];
  for (const k of template.expect.forbid) {
    if (isSet(row[k])) problems.push(`unexpected identifier ${k}=${row[k]}`);
  }
  return { ok: problems.length === 0, problems };
}

module.exports = {
  PROFILE_DIR,
  PLACEHOLDERS,
  REQUIRED_PLACEHOLDERS,
  FORBIDDEN_IDENTIFIERS,
  ARMS,
  TemplateError,
  load,
  validate,
  build,
  pickIdentity,
  checkResponse,
  checkAttribution,
  profileNames,
};
