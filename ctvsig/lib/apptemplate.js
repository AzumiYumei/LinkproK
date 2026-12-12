'use strict';
/**
 * Application-level templates — one app, several signal arms, one drama pool,
 * one pid pool.
 *
 * The older per-arm template library is gone. An operator runs an *app*:
 * FlickReels sends CTV impressions, VTA impressions and CTA clicks through the
 * same OpenLinks campaign, every arm pick carries a real drama's `c` / deep
 * link from the shared drama pool, and every arm's `pid` comes from the
 * independent channel pid pool.
 *
 * An app template is therefore:
 *
 *   {
 *     id, name, app: { name, package, platform },
 *     arms: {
 *       ctv: { ...arm },   // TV shape: xplatform + tv platform/category
 *       vta: { ...arm },   // handset impression: mobile UA, model/os version
 *       cta: { ...arm },   // handset click: clickid, optional GAID
 *     },
 *     pids: [ { id, pid, name, weight, cPrefix? } ],
 *     promotions: [ { id, number, name, c, deep_link_value, url, weight,
 *                     channels?: { cta?: {...}, vta?: {...}, ctv?: {...} } } ],
 *   }
 *
 * Each arm owns its own endpoint/query/headers/expect because the arms are
 * genuinely different requests. Each promotion owns the per-drama values; the
 * top-level `c`/`deep_link_value` are the impression arms' defaults, and a
 * promotion may override any arm's pair under `channels` (a click landing link
 * is often a different endpoint than a view-through impression).
 *
 * A pid row is one channel handle (`Social_facebook_linkpro_10448`). Arms whose
 * query carries `pid` are rewritten to `{{promo_pid}}`, so the pid pool fills
 * that parameter per slot exactly like the drama pool fills `c`. A pid row may
 * name a `cPrefix` (`linkpro-tk`), in which case the slot's `c` is composed as
 * `linkpro-tk{<drama id>}` — that is how one app mixes Facebook / TikTok /
 * YouTube channels without pairing a pid with the wrong campaign code.
 *
 * All three mixes are percentages (0–100). Values are clamped, and a total
 * other than 100 is treated as shares and normalized by the quota layout.
 *
 * A task snapshots the arm mix, drama mix and pid mix, so editing the template
 * later never changes a task that already exists.
 */
const template = require('./template');
const mixLib = require('./mix');

const APP_ARMS = ['ctv', 'vta', 'cta'];
/** The arm's device shape. An app arm is one of the three canonical signal
 * kinds. */
const ARM_KIND = { ctv: 'ctv', vta: 'mobile', cta: 'mobile' };
const ARM_LABEL = { ctv: 'CTV 曝光（电视）', vta: 'VTA 曝光（手机）', cta: 'CTA 点击（手机）' };
const DEFAULT_MIX = { ctv: 100 / 3, vta: 100 / 3, cta: 100 / 3 };

class AppTemplateError extends Error {}

const round2 = (n) => Math.round(n * 100) / 100;
const clampPct = (n) => Math.max(0, Math.min(100, round2(Number(n) || 0)));

/** Scale a pool's percentages to exactly 100, preserving ratios. All-zero pools
 * get an even split; an empty pool stays empty. This is what keeps the template
 * editor's percentages a real distribution instead of seven 1% rows. */
function scalePoolTo100(rows) {
  if (!rows.length) return rows;
  const sum = rows.reduce((a, r) => a + Math.max(0, Number(r.weight) || 0), 0);
  if (!(sum > 0)) {
    const even = round2(100 / rows.length);
    rows.forEach((r) => (r.weight = even));
  } else {
    let acc = 0;
    for (const r of rows) {
      r.weight = round2((Math.max(0, Number(r.weight) || 0) / sum) * 100);
      acc = round2(acc + r.weight);
    }
    // rounding leaves a few hundredths: put them on the largest row so the
    // displayed total is exactly 100%
    const target = rows.reduce((best, r) => (r.weight > best.weight ? r : best), rows[0]);
    target.weight = clampPct(round2(target.weight + (100 - acc)));
  }
  return rows;
}

/**
 * Turn raw mix entries into clamped percentages that total exactly 100.
 *
 * The panel shows a percentage per row, so the number typed must be the share
 * that actually fires: values are clamped to `[0, 100]` and the positive ones
 * are rescaled to a 100% distribution (a legacy weight mix `3:1:1` becomes
 * `60/20/20`, and `50/30` becomes `62.5/37.5` instead of pretending the 80%
 * total means something). Negatives become 0; a non-numeric value is an error.
 */
function percentEntries(pairs, bad, label) {
  const out = new Map();
  let max = 0;
  for (const [id, raw] of pairs) {
    if (raw == null || raw === '') {
      out.set(id, 0);
      continue;
    }
    const n = Number(raw);
    if (!Number.isFinite(n)) {
      bad.push(`${label} ${id} 必须是数字`);
      out.set(id, 0);
      continue;
    }
    const v = Math.max(0, n);
    out.set(id, v);
    if (v > max) max = v;
  }
  // a legacy weight mix (`ctv: 300, vta: 100`) keeps its 3:1 ratio: rescale
  // against the largest entry before clamping, so no share collapses to 100
  if (max > 100) for (const [id, v] of out) out.set(id, (v / max) * 100);
  let sum = 0;
  for (const [id, v] of out) {
    const c = clampPct(v);
    out.set(id, c);
    sum += c;
  }
  if (sum > 0) {
    let acc = 0;
    let biggest = null;
    for (const [id, v] of out) {
      const w = clampPct((v / sum) * 100);
      out.set(id, w);
      acc = round2(acc + w);
      if (!biggest || w > out.get(biggest)) biggest = id;
    }
    // rounding leaves a few hundredths: the largest row absorbs them so the
    // displayed total is exactly 100%
    if (biggest) out.set(biggest, clampPct(round2(out.get(biggest) + (100 - acc))));
  }
  return out;
}

/**
 * Derive the arm's default judgement from what it actually sends.
 *
 * The arm can use a different shape (a click without GAID, an impression
 * without af_model), so the default must describe *this* arm: every known
 * identity-bound key it sends is asserted equal to the identity, `af_ip`/
 * `af_ua` are required when present, and the rest of the arm's standard "never
 * carry" set is forbidden. This keeps a mismatch visible without failing a
 * signal for a parameter the arm never promised to send. An explicit `expect`
 * on the arm still replaces the derived one as a whole.
 */
function deriveExpect(armId, raw) {
  const kind = ARM_KIND[armId] || 'ctv';
  const sent = new Set();
  for (const [k] of raw.query || []) if (k) sent.add(String(k).toLowerCase());
  for (const [k] of raw.headers || []) if (k) sent.add(String(k).toLowerCase());
  const bound = Object.keys(template.BOUND).filter((k) => {
    const also = template.BOUND[k].also;
    return sent.has(k) || (also && sent.has(also));
  });
  const require = ['af_ip', 'af_ua'].filter((k) => bound.includes(k));
  const standard = kind === 'mobile'
    ? ['advertising_id', 'gps_adid', 'af_uid']
    : ['advertising_id', 'gps_adid', 'af_uid', 'af_model', 'af_os_version'];
  const forbid = standard.filter((k) => !bound.includes(k));
  return { require, bound, forbid };
}

/** One arm → the per-arm template the sender already knows how to run.
 * When the app owns a pid pool, the arm's `pid` parameter is rebound to
 * `{{promo_pid}}`: the pool (not the arm literal) is the single source of the
 * channel handle, exactly like `c` comes from the drama pool. */
function armToTemplate(app, armId) {
  const raw = app.arms && app.arms[armId];
  if (!raw) return null;
  const kind = ARM_KIND[armId];
  const t = {
    id: `${app.id}--${armId}`,
    name: `${app.name} · ${ARM_LABEL[armId] || armId}`,
    arm: armId,
    kind,
    enabled: raw.enabled !== false,
    method: raw.method || 'GET',
    url: raw.url,
    query: raw.query || [],
    headers: raw.headers || [],
    bodyType: raw.bodyType || 'none',
    body: raw.body || '',
    os: kind === 'ctv' ? (raw.os && Object.keys(raw.os).length ? raw.os : { ...template.DEFAULT_OS }) : {},
    expect: raw.expect || deriveExpect(armId, raw),
    successStatus: raw.successStatus == null ? 200 : raw.successStatus,
    successBody: raw.successBody == null ? 'OK' : raw.successBody,
    successJson: raw.successJson || {},
    successJsonMode: raw.successJsonMode || 'any',
    rejectCacheError: raw.rejectCacheError !== false,
    notes: raw.notes || '',
    createdAt: app.createdAt,
  };
  const normalized = template.normalize(t);
  const pids = Array.isArray(app.pids) ? app.pids : [];
  if (pids.length) {
    for (const pair of normalized.query) {
      if (String(pair[0]).toLowerCase() === 'pid') pair[1] = '{{promo_pid}}';
    }
  }
  return normalized;
}

/** Flatten an app template's full promotion pool into `template.promotions`
 * rows the sender understands. An arm may bind `{{promo_c}}` directly (the
 * pool row's own pair) or `{{promo_number}}` / `{{promo_name}}` (to compose a
 * channel-specific value with `resolve`). Rows are returned in pool order and
 * carry their weight, so the exact quota layout applies unchanged. */
function poolPromotions(app, armId) {
  const pool = Array.isArray(app.promotions) ? app.promotions : [];
  return pool.map((p) => {
    const over = p.channels && p.channels[armId] ? p.channels[armId] : {};
    return {
      id: p.id,
      name: p.name,
      c: over.c != null ? over.c : p.c,
      deep_link_value: over.deep_link_value != null ? over.deep_link_value : p.deep_link_value,
      url: over.url != null ? over.url : p.url,
      weight: p.weight,
    };
  });
}

/** Everything the runner needs to fire one arm slot. */
function armRunnerTemplate(app, armId, pool) {
  const t = armToTemplate(app, armId);
  if (!t) throw new AppTemplateError(`应用模板缺 ${armId} 臂`);
  t.promotions = pool || poolPromotions(app, armId);
  return t;
}

/** One arm's required/sent parameter set, for the panel to show what the arm
 * promises (CTV: cross-platform + TV fields; VTA: handset UA + model/OS; CTA:
 * GAID + handset UA). */
function armProfile(app, armId) {
  const raw = app && app.arms && app.arms[armId];
  if (!raw) return null;
  let t;
  try {
    t = armToTemplate(app, armId);
  } catch {
    // a hand-edited file can hold an arm that no longer normalizes; the list
    // view must still load so the panel can show and fix it
    return { arm: armId, kind: ARM_KIND[armId], broken: true, expect: { require: [], bound: [], forbid: [] } };
  }
  const names = new Set();
  for (const [k] of t.query || []) names.add(String(k).toLowerCase());
  for (const [k] of t.headers || []) names.add(String(k).toLowerCase());
  const has = (k) => names.has(k);
  return {
    arm: armId,
    kind: t.kind,
    tv: t.kind !== 'mobile',
    verified: raw.verified === true,
    xplatform: has('af_xplatform'),
    gaid: has('advertising_id'),
    model: has('af_model'),
    osVersion: has('af_os_version'),
    clickid: has('clickid'),
    pid: template.armPid(t),
    expect: t.expect,
  };
}

/** One arm's pool rows with a task's drama mix applied: rows the mix names are
 * kept with the task's percentage, and a row the mix leaves out is dropped — a
 * slot must never announce a drama the task excluded (that would be an
 * unplanned promo, not a variation). An empty mix keeps the pool's own rows and
 * weights. */
function poolWithMix(app, armId, mixRows) {
  return mixLib.pickPool(poolPromotions(app, armId), mixRows);
}

/** The pid pool a task actually draws from, in pool order. */
function pidPoolWithMix(app, mixRows) {
  return mixLib.pickPool(app && Array.isArray(app.pids) ? app.pids : [], mixRows);
}

/** A pid row's display name. */
function pidLabel(row) {
  return row ? row.name || row.pid || row.id : null;
}

/** Pair a drama row with the pid row the same slot drew. A pid row with a
 * `cPrefix` rewrites the campaign code to its channel (`linkpro-tk{<id>}`),
 * because a TikTok pid must not announce a Facebook campaign code. */
function promoWithPid(promo, pidRow) {
  if (!promo) return null;
  const row = { ...promo };
  if (pidRow && pidRow.pid) row.pid = pidRow.pid;
  if (pidRow && pidRow.cPrefix) row.c = `${pidRow.cPrefix}{${promo.id}}`;
  return row;
}

/** True when the arm's request binds a drama field (`{{promo_c}}` and friends).
 * Such an arm cannot run against an empty pool: it would send `c=` and announce
 * no drama at all, which the endpoint would either reject or attribute to
 * nothing — worse than refusing the task up front. */
function usesPromo(tpl) {
  if (!tpl) return false;
  return template.usedFields(tpl).some((k) => template.PROMO_FIELDS.has(k));
}

/** True when the arm's request binds a pid (`{{promo_pid}}`). Such an arm
 * cannot run against an empty pid pool: it would send `pid=`. */
function usesPid(tpl) {
  if (!tpl) return false;
  return template.usedFields(tpl).includes('promo_pid');
}

/** Arms this app can actually fire. */
function availableArms(app) {
  return APP_ARMS.filter((a) => app && app.arms && app.arms[a] && app.arms[a].enabled !== false);
}

/**
 * A probe-scoped view of one arm: same request shape, but every arm-level
 * expectation is off. A probe exists to learn what the endpoint answers — a
 * local `expect` mismatch (e.g. an unverified arm whose parameter list is still
 * a guess) must not hide the real HTTP status. `kind` is kept, because a TV arm
 * still has to mint a TV identity to be representative.
 */
function probeTemplate(app, armId) {
  const t = armToTemplate(app, armId);
  if (!t) return null;
  t.expect = { require: [], bound: [], forbid: [] };
  t.successBody = '';
  return t;
}

/**
 * A task's arm mix in percent: `{ ctv: 50, vta: 30, cta: 20 }`. Missing arms
 * are 0; a mix with no positive entry defaults to an even split for every
 * available arm; a positive percentage for an arm the app does not have is
 * rejected.
 */
function normalizeArmMix(input, app, bad = []) {
  const src = input && typeof input === 'object' ? input : {};
  for (const k of Object.keys(src)) {
    if (!APP_ARMS.includes(k)) bad.push(`未知信号臂 ${k}（可选 ${APP_ARMS.join('/')}）`);
  }
  const pairs = APP_ARMS.filter((a) => Object.prototype.hasOwnProperty.call(src, a)).map((a) => [a, src[a]]);
  const pct = percentEntries(pairs, bad, '信号比例');
  const mix = {};
  for (const arm of APP_ARMS) mix[arm] = pct.has(arm) ? pct.get(arm) : 0;
  const arms = availableArms(app);
  if (!arms.some((a) => mix[a] > 0)) {
    // even split that still totals exactly 100: the last arm absorbs rounding
    const each = arms.length ? round2(100 / arms.length) : 0;
    arms.forEach((arm, i) => {
      mix[arm] = i === arms.length - 1 ? round2(100 - each * (arms.length - 1)) : each;
    });
  }
  for (const arm of APP_ARMS) {
    if (mix[arm] > 0 && !arms.includes(arm)) {
      bad.push(`应用模板没有启用的 ${arm} 臂，不能分配该信号`);
    }
  }
  return mix;
}

/** Normalize one input row (`{id, weight}` / `{id: weight}` / string). */
function mixEntries(input) {
  const pairs = [];
  const push = (id, weight) => {
    const key = String(id || '').trim();
    if (key) pairs.push([key, weight]);
  };
  if (Array.isArray(input)) {
    for (const row of input) {
      if (row == null) continue;
      if (typeof row === 'string') push(row, 100);
      else push(row.id, row.weight);
    }
  } else if (input && typeof input === 'object') {
    for (const [id, w] of Object.entries(input)) push(id, w);
  }
  return pairs;
}

/** Default pids for a task: the pool rows with a positive default percentage;
 * if the pool is all zero, every row an even share. Rows keep the pool fields
 * (`pid`, `cPrefix`), because the runner binds them per slot. */
function defaultPoolMix(pool) {
  const rows = (pool || []).filter((p) => Number(p.weight) > 0);
  const use = rows.length ? rows : (pool || []);
  if (!use.length) return [];
  const even = round2(100 / use.length);
  return use.map((p) => ({ ...p, weight: Number(p.weight) > 0 ? clampPct(p.weight) : even }));
}

/**
 * A task's drama mix: `[{id, weight}, …]` or `{ id: weight }`, in percent.
 * Ids not in the pool are rejected (a typo must not silently send a different
 * drama). A row weighted 0 is simply not sent. A mix with no positive weight
 * falls back to the pool's own percentages.
 */
function normalizePromotionMix(input, app, bad = []) {
  const pool = Array.isArray(app && app.promotions) ? app.promotions : [];
  if (!pool.length) return [];
  const byId = new Map(pool.map((p) => [p.id, p]));
  const pairs = [];
  for (const [id, w] of mixEntries(input)) {
    if (!byId.has(id)) {
      bad.push(`剧集比例里的 ${id} 不在应用模板的剧集池`);
      continue;
    }
    pairs.push([id, w]);
  }
  const pct = percentEntries(pairs, bad, '剧集比例');
  const rows = [];
  for (const p of pool) if (pct.has(p.id) && pct.get(p.id) > 0) rows.push({ id: p.id, weight: pct.get(p.id) });
  if (!rows.length) return defaultPoolMix(pool);
  return rows;
}

/**
 * A task's pid mix: independent of the drama pool, same percent/clamp rules.
 * `id` names a pid row; an unknown id is rejected.
 */
function normalizePidMix(input, app, bad = []) {
  const pool = Array.isArray(app && app.pids) ? app.pids : [];
  if (!pool.length) return [];
  const byId = new Map(pool.map((p) => [p.id, p]));
  const pairs = [];
  for (const [id, w] of mixEntries(input)) {
    if (!byId.has(id)) {
      bad.push(`PID 比例里的 ${id} 不在应用模板的 PID 池`);
      continue;
    }
    pairs.push([id, w]);
  }
  const pct = percentEntries(pairs, bad, 'PID 比例');
  const rows = [];
  // carry the pool row's pid and channel prefix: the runner draws from these
  // rows directly, so a bare `{id, weight}` would lose the handle it sends
  for (const p of pool) if (pct.has(p.id) && pct.get(p.id) > 0) rows.push({ ...p, weight: pct.get(p.id) });
  if (!rows.length) return defaultPoolMix(pool);
  return rows;
}

/** Derive pid rows from arm literals, for migrating an app saved before the
 * pid pool existed. Unique pid values, in arm order; a channel prefix is
 * inferred from the handle when it names a known channel. */
function derivePids(armsIn) {
  const out = [];
  const seen = new Set();
  const infer = (pid) => {
    if (/tiktok/i.test(pid)) return 'linkpro-tk';
    if (/youtube/i.test(pid)) return 'linkpro-yt';
    return '';
  };
  const add = (pid) => {
    if (!pid || seen.has(pid) || /\{\{/.test(pid)) return;
    seen.add(pid);
    out.push({
      id: pid,
      pid,
      name: /facebook/i.test(pid) ? 'Facebook' : /tiktok/i.test(pid) ? 'TikTok' : /youtube/i.test(pid) ? 'YouTube' : pid,
      weight: 0,
      cPrefix: infer(pid),
    });
  };
  for (const armId of APP_ARMS) {
    const raw = armsIn && armsIn[armId];
    if (!raw || !Array.isArray(raw.query)) continue;
    const hit = raw.query.find(([k]) => String(k).toLowerCase() === 'pid');
    if (hit) add(String(hit[1] ?? '').trim());
  }
  if (!out.length) return [];
  const even = round2(100 / out.length);
  for (const row of out) row.weight = even;
  return out;
}

/** One pid pool row, schema-checked. */
function normPidRow(p, i, bad, seenIds, seenPids) {
  if (!p || typeof p !== 'object') {
    bad.push(`PID 池第 ${i + 1} 项不是对象`);
    return null;
  }
  const pid = String(p.pid ?? p.value ?? '').trim();
  if (!pid) {
    bad.push(`PID 池第 ${i + 1} 项缺 pid`);
    return null;
  }
  if (seenPids.has(pid)) {
    bad.push(`PID 池重复 pid ${pid}`);
    return null;
  }
  seenPids.add(pid);
  const id = String(p.id || pid).trim().slice(0, 80);
  if (seenIds.has(id)) {
    bad.push(`PID 池重复 id ${id}`);
    return null;
  }
  seenIds.add(id);
  const w = Number(p.weight);
  return {
    id,
    pid: pid.slice(0, 200),
    name: String(p.name || pid).slice(0, 120),
    weight: Number.isFinite(w) ? clampPct(w) : 0,
    cPrefix: String(p.cPrefix ?? p.c_prefix ?? '').trim().slice(0, 80),
  };
}

/** App template normalization. An app with a single arm is legal (some apps
 * only sell one kind of signal); arms that are present must be runnable. */
function normalizeApp(input = {}) {
  const bad = [];
  const app = {
    id: String(input.id || `app_${Date.now().toString(36)}`).slice(0, 60),
    name: String(input.name || '未命名应用').slice(0, 80),
    app: {
      name: String((input.app && input.app.name) || input.name || '').slice(0, 80),
      package: String((input.app && input.app.package) || '').slice(0, 120),
      platform: String((input.app && input.app.platform) || 'android').slice(0, 20),
    },
    arms: {},
    pids: [],
    promotions: [],
    notes: String(input.notes || ''),
    // provenance of the built-in starter shape; survives a save so a later boot
    // can tell an untouched seed from an edited app
    seedVersion: Number.isFinite(Number(input.seedVersion)) && Number(input.seedVersion) > 0 ? Number(input.seedVersion) : undefined,
    createdAt: input.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const armsIn = input.arms && typeof input.arms === 'object' ? input.arms : {};
  // pids first: armToTemplate rebinds the pid slot when the pool exists. An app
  // saved before the pool was introduced derives its rows from the literals the
  // arms already carry.
  const pidsIn = Array.isArray(input.pids) ? input.pids : derivePids(armsIn);
  {
    const seenIds = new Set();
    const seenPids = new Set();
    for (let i = 0; i < pidsIn.length; i++) {
      const row = normPidRow(pidsIn[i], i, bad, seenIds, seenPids);
      if (row) app.pids.push(row);
    }
  }
  for (const armId of APP_ARMS) {
    const raw = armsIn[armId];
    if (!raw) continue;
    let t;
    try {
      t = armToTemplate({ ...app, arms: { [armId]: raw } }, armId);
    } catch (err) {
      bad.push(`${armId} 臂：${err.message}`);
      continue;
    }
    app.arms[armId] = {
      enabled: t.enabled,
      // provenance for the panel: the arm shape came from a verified recipe
      // (CTV/Facebook) or is still a derived guess that must be probed first
      verified: raw.verified === true,
      method: t.method,
      url: t.url,
      query: t.query,
      headers: t.headers,
      bodyType: t.bodyType,
      body: t.body,
      os: t.os,
      expect: t.expect,
      successStatus: t.successStatus,
      successBody: t.successBody,
      successJson: t.successJson,
      successJsonMode: t.successJsonMode,
      rejectCacheError: t.rejectCacheError,
      notes: t.notes,
    };
  }
  for (const k of Object.keys(armsIn)) {
    if (!APP_ARMS.includes(k)) bad.push(`未知信号臂 ${k}（可选 ${APP_ARMS.join('/')}）`);
  }
  if (!Object.keys(app.arms).length) bad.push('至少需要一个信号臂（ctv/vta/cta）');

  const poolIn = Array.isArray(input.promotions) ? input.promotions : [];
  const seen = new Set();
  for (let i = 0; i < poolIn.length; i++) {
    const p = poolIn[i];
    if (!p || typeof p !== 'object') {
      bad.push(`剧集池第 ${i + 1} 项不是对象`);
      continue;
    }
    const id = String(p.id || '').trim();
    if (!id) {
      bad.push(`剧集池第 ${i + 1} 项缺 id`);
      continue;
    }
    if (seen.has(id)) {
      bad.push(`剧集池重复 id ${id}`);
      continue;
    }
    seen.add(id);
    const c = String(p.c || '').trim();
    const deep = String(p.deep_link_value ?? p.deepLink ?? '').trim();
    if (!c || !deep) {
      bad.push(`剧集 ${id} 缺 c 或 deep_link_value`);
      continue;
    }
    const w = Number(p.weight);
    const row = {
      id,
      number: String(p.number || (String(c).match(/(\d{5,})/) || [])[1] || id).slice(0, 24),
      name: String(p.name || id).slice(0, 120),
      c,
      deep_link_value: deep,
      url: String(p.url || p.promotionUrl || '').trim(),
      weight: Number.isFinite(w) ? clampPct(w) : 100,
      channels: {},
    };
    if (p.channels && typeof p.channels === 'object') {
      for (const armId of APP_ARMS) {
        const over = p.channels[armId];
        if (!over || typeof over !== 'object') continue;
        const oc = String(over.c ?? '').trim();
        const od = String(over.deep_link_value ?? over.deepLink ?? '').trim();
        if (!oc && !od) continue;
        row.channels[armId] = {
          c: oc || c,
          deep_link_value: od || deep,
          url: String(over.url || row.url || '').trim(),
        };
      }
    }
    app.promotions.push(row);
  }

  // A pool is a distribution, not a set of arbitrary weights: the editor shows
  // percentages, so a pool that does not total 100 is rescaled (preserving the
  // ratios) instead of silently sending a 1-of-7 share for seven 1% rows.
  for (const rows of [app.pids, app.promotions]) {
    if (!rows.length) continue;
    const sum = rows.reduce((s, r) => s + Math.max(0, Number(r.weight) || 0), 0);
    if (Math.abs(sum - 100) > 0.05) scalePoolTo100(rows);
  }

  if (bad.length) throw new AppTemplateError(bad.join('；'));
  return app;
}

/** One arm's quota for a total and mix, computed by the same layout the runner
 * uses, so the panel's preview and the task's real slots can never disagree.
 * The pid pool gets its own exact layout, independent of the drama pool. */
function mixPlan(app, total, armMix, pidMix) {
  const bad = [];
  const mix = normalizeArmMix(armMix, app, bad);
  const pids = normalizePidMix(pidMix, app, bad);
  if (bad.length) throw new AppTemplateError(bad.join('；'));
  const arms = availableArms(app);
  const n = Math.max(0, Math.floor(Number(total) || 0));
  const layout = mixLib.layout(arms.map((a) => mix[a] || 0), n);
  const counts = {};
  arms.forEach((a, i) => (counts[a] = layout.quota[i] || 0));
  const pidLayout = pids.length ? mixLib.layout(pids.map((p) => p.weight), n) : null;
  const pidRows = (app.pids || [])
    .filter((p) => pids.some((r) => r.id === p.id))
    .map((p) => {
      const i = pids.findIndex((r) => r.id === p.id);
      return {
        id: p.id,
        pid: p.pid,
        name: p.name,
        cPrefix: p.cPrefix,
        weight: pids[i].weight,
        planned: pidLayout ? pidLayout.quota[i] || 0 : 0,
      };
    });
  return { total: n, counts, arms, pids: pidRows };
}

module.exports = {
  AppTemplateError,
  APP_ARMS,
  ARM_KIND,
  ARM_LABEL,
  DEFAULT_MIX,
  clampPct,
  scalePoolTo100,
  normalizeApp,
  normalizeArmMix,
  normalizePromotionMix,
  normalizePidMix,
  defaultPoolMix,
  derivePids,
  armRunnerTemplate,
  armToTemplate,
  armProfile,
  probeTemplate,
  poolPromotions,
  poolWithMix,
  pidPoolWithMix,
  pidLabel,
  promoWithPid,
  availableArms,
  deriveExpect,
  mixPlan,
  usesPromo,
  usesPid,
};
