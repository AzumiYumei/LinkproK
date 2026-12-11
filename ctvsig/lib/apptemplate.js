'use strict';
/**
 * Application-level templates — one app, several signal arms, one drama pool.
 *
 * The older per-arm template (`lib/template.js`) is still the unit the sender
 * knows: one endpoint, one query list, one success rule. What an operator
 * actually runs, though, is an *app*: FlickReels sends CTV impressions, VTA
 * impressions and CTA clicks through the same OpenLinks campaign, and every arm
 * pick must carry a real drama's `c` / deep link from one shared pool.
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
 * A task snapshots the arm mix and the drama mix, so editing the template later
 * never changes a task that already exists.
 */
const template = require('./template');
const mixLib = require('./mix');

const APP_ARMS = ['ctv', 'vta', 'cta'];
/** The arm's device shape. An app arm is one of the three canonical signal
 * kinds; the single-template library still has the `cta_gaid` variant. */
const ARM_KIND = { ctv: 'ctv', vta: 'mobile', cta: 'mobile' };
const ARM_LABEL = { ctv: 'CTV 曝光（电视）', vta: 'VTA 曝光（手机）', cta: 'CTA 点击（手机）' };
const DEFAULT_MIX = { ctv: 1, vta: 1, cta: 1 };

class AppTemplateError extends Error {}

/**
 * Derive the arm's default judgement from what it actually sends.
 *
 * The single templates hard-code an expect per arm; an app arm can use a
 * different shape (a click without GAID, an impression without af_model), so
 * the default must describe *this* arm: every known identity-bound key it
 * sends is asserted equal to the identity, `af_ip`/`af_ua` are required when
 * present, and the rest of the arm's standard "never carry" set is forbidden.
 * This keeps a mismatch visible without failing a signal for a parameter the
 * arm never promised to send. An explicit `expect` on the arm still replaces
 * the derived one as a whole.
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

/** One arm → the per-arm template the sender already knows how to run. */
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
  return template.normalize(t);
}

/** Flatten an app template's full promotion pool into `template.promotions`
 * rows the sender understands. An arm may bind `{{promo_c}}` directly (the
 * pool row's own pair) or `{{promo_number}}` / `{{promo_name}}` (to compose a
 * channel-specific value with `resolve`). Rows are returned in pool order and
 * carry their weight, so the existing weighted draw applies unchanged. */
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
    expect: t.expect,
  };
}

/** One arm's pool rows with a task's drama mix applied: rows the mix names are
 * kept with the task's weight, and a row the mix leaves out is dropped — a slot
 * must never announce a drama the task excluded (that would be an unplanned
 * promo, not a variation). An empty mix keeps the pool's own rows and weights. */
function poolWithMix(app, armId, mixRows) {
  return mixLib.pickPool(poolPromotions(app, armId), mixRows);
}

/** True when the arm's request binds a drama field (`{{promo_c}}` and friends).
 * Such an arm cannot run against an empty pool: it would send `c=` and announce
 * no drama at all, which the endpoint would either reject or attribute to
 * nothing — worse than refusing the task up front. */
function usesPromo(tpl) {
  if (!tpl) return false;
  return template.usedFields(tpl).some((k) => template.PROMO_FIELDS.has(k));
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
 * A task's arm mix: `{ ctv: 5, vta: 3, cta: 2 }`. Missing arms are 0; a mix
 * with no positive entry defaults to 1 for every available arm; a positive
 * weight for an arm the app does not have is rejected.
 */
function normalizeArmMix(input, app, bad = []) {
  const mix = {};
  const src = input && typeof input === 'object' ? input : {};
  for (const arm of APP_ARMS) {
    const w = src[arm] == null || src[arm] === '' ? 0 : Number(src[arm]);
    if (!Number.isFinite(w) || w < 0) bad.push(`信号比例 ${arm} 必须是非负数`);
    mix[arm] = Number.isFinite(w) && w > 0 ? w : 0;
  }
  for (const k of Object.keys(src)) {
    if (!APP_ARMS.includes(k)) bad.push(`未知信号臂 ${k}（可选 ${APP_ARMS.join('/')}）`);
  }
  if (!APP_ARMS.some((a) => mix[a] > 0)) {
    for (const arm of availableArms(app)) mix[arm] = 1;
  }
  for (const arm of APP_ARMS) {
    if (mix[arm] > 0 && !availableArms(app).includes(arm)) {
      bad.push(`应用模板没有启用的 ${arm} 臂，不能分配该信号`);
    }
  }
  return mix;
}

/** A task's drama mix: `[{id, weight}, …]` or `{ id: weight }`. Ids not in the
 * pool are rejected (a typo must not silently send a different drama), and so
 * is a row weighted 0 (write nothing instead of naming a drama you do not
 * send). A mix with no positive weight falls back to the pool's own weights. */
function normalizePromotionMix(input, app, bad = []) {
  const pool = Array.isArray(app && app.promotions) ? app.promotions : [];
  if (!pool.length) return [];
  const byId = new Map(pool.map((p) => [p.id, p]));
  const weights = new Map();
  const push = (id, weight) => {
    const key = String(id || '').trim();
    if (!key) return;
    if (!byId.has(key)) {
      bad.push(`剧集比例里的 ${key} 不在应用模板的剧集池`);
      return;
    }
    const w = weight == null || weight === '' ? 1 : Number(weight);
    if (!Number.isFinite(w) || w < 0) {
      bad.push(`剧集 ${key} 的权重必须是非负数`);
      return;
    }
    if (w === 0) {
      bad.push(`剧集 ${key} 的权重是 0；不发送请直接从比例里去掉该剧集`);
      return;
    }
    weights.set(key, w);
  };
  if (Array.isArray(input)) {
    for (const row of input) {
      if (row == null) continue;
      if (typeof row === 'string') push(row, 1);
      else push(row.id, row.weight);
    }
  } else if (input && typeof input === 'object') {
    for (const [id, w] of Object.entries(input)) push(id, w);
  }
  // pool order keeps the report stable
  const rows = [];
  for (const p of pool) if (weights.has(p.id)) rows.push({ id: p.id, weight: weights.get(p.id) });
  if (!rows.some((r) => r.weight > 0)) {
    return pool.map((p) => ({ id: p.id, weight: Math.max(0, Number(p.weight) || 0) || 1 }));
  }
  return rows;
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
    promotions: [],
    notes: String(input.notes || ''),
    // provenance of the built-in starter shape; survives a save so a later boot
    // can tell an untouched seed from an edited app
    seedVersion: Number.isFinite(Number(input.seedVersion)) && Number(input.seedVersion) > 0 ? Number(input.seedVersion) : undefined,
    createdAt: input.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const armsIn = input.arms && typeof input.arms === 'object' ? input.arms : {};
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
      weight: Number.isFinite(w) && w > 0 ? w : 1,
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

  if (bad.length) throw new AppTemplateError(bad.join('；'));
  return app;
}

/** One arm's quota for a total and mix, computed by the same layout the runner
 * uses, so the panel's preview and the task's real slots can never disagree. */
function mixPlan(app, total, armMix) {
  const bad = [];
  const mix = normalizeArmMix(armMix, app, bad);
  if (bad.length) throw new AppTemplateError(bad.join('；'));
  const arms = availableArms(app);
  const n = Math.max(0, Math.floor(Number(total) || 0));
  const layout = mixLib.layout(arms.map((a) => mix[a] || 0), n);
  const counts = {};
  arms.forEach((a, i) => (counts[a] = layout.quota[i] || 0));
  return { total: n, counts, arms };
}

module.exports = {
  AppTemplateError,
  APP_ARMS,
  ARM_KIND,
  ARM_LABEL,
  DEFAULT_MIX,
  normalizeApp,
  normalizeArmMix,
  normalizePromotionMix,
  armRunnerTemplate,
  armToTemplate,
  armProfile,
  probeTemplate,
  poolPromotions,
  poolWithMix,
  availableArms,
  deriveExpect,
  mixPlan,
  usesPromo,
};
