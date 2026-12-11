'use strict';
/**
 * Exact mixes for a task: which signal arm each slot fires and which drama it
 * announces. Both mixes are *proportional by construction*: an integer quota
 * per row (max remainder), then a bijective stride permutation over the task's
 * slot indices, so a task of any size lands every row within ±1 of its exact
 * share and a retry or a resume re-picks the same row for the same slot.
 */
const schedule = require('./schedule');

/**
 * Integer quotas + a slot → quota-index mapping.
 *
 *   layout(weights, total) -> { quota, at(i) -> rowIndex }
 *
 * The permutation is `(stride * i + offset) mod total` with a stride coprime to
 * `total`, so every index in `[0, total)` is visited exactly once and the
 * mapping is cheap enough to evaluate per slot (streaming mode never holds a
 * table). A quota segment is then looked up with a binary search.
 */
function layout(weights, total) {
  const n = Math.max(0, Math.floor(Number(total) || 0));
  const ws = (weights && weights.length ? weights : [1]).map((w) => Math.max(0, Number(w) || 0));
  let sum = ws.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) {
    ws.fill(1);
    sum = ws.length;
  }
  const scaled = ws.map((w) => (w / sum) * n);
  const quota = schedule.maxRemainder(scaled, n);
  const cum = [];
  let run = 0;
  for (const q of quota) {
    run += q;
    cum.push(run);
  }
  if (!n) return { quota, cum, at: () => 0 };
  const stride = schedule.sdk.util.coprimeStride(n, 0x7f31);
  const offset = schedule.sdk.util.hash32('mix-off', 0x2b11) % n;
  const at = (i) => {
    const idx = Number(i) || 0;
    const p = (stride * ((idx % n + n) % n) + offset) % n;
    let lo = 0;
    let hi = cum.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (p < cum[mid]) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };
  return { quota, cum, at };
}

/** A task's drama mix applied to one arm's pool: rows the mix does not name
 * are dropped (a slot must never announce a drama the task excluded), named
 * rows take the task's weight. An empty mix means "the pool's own weights". */
function pickPool(pool, mix) {
  const rows = Array.isArray(pool) ? pool : [];
  const named = new Map();
  if (Array.isArray(mix)) {
    for (const r of mix) if (r && r.id) named.set(String(r.id), Number(r.weight));
  } else if (mix && typeof mix === 'object') {
    for (const [k, v] of Object.entries(mix)) named.set(String(k), Number(v));
  }
  if (!named.size) return rows.map((p) => ({ ...p }));
  const out = [];
  for (const p of rows) {
    if (!named.has(p.id)) continue;
    const w = Number(named.get(p.id));
    if (Number.isFinite(w) && w > 0) out.push({ ...p, weight: w });
  }
  return out;
}

module.exports = { layout, pickPool };
