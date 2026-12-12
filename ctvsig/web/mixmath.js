'use strict';
/**
 * Percentage math shared by the panel and its tests.
 *
 * Every mix (arms, dramas, pids) and every pool (dramas, pids) is a 100%
 * distribution. The panel edits are *linked*: changing one row makes the other
 * rows absorb the difference in proportion to their current values, so the
 * displayed percentages always add up to exactly 100 and are therefore the
 * percentages that actually fire.
 *
 *   splitPct(100, [50, 50])             -> [50, 50]
 *   splitPct(100, [0, 0])               -> [50, 50]   (all-zero splits evenly)
 *   rebalanceWeights([33.33, 33.33, 33.34], 0, 0) -> [0, 49.99, 50.01]
 *   rebalanceWeights([50, 50], 0, 100)  -> [100, 0]
 *
 * All values are rounded to two decimals (hundredths of a percent) and the
 * rounding remainder is handed to the largest fractional parts, so a group
 * sums to exactly 100.00%.
 */
(function (factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.MixMath = api;
})(function () {
  const clampPct = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    return Math.round(Math.max(0, Math.min(100, n)) * 100) / 100;
  };

  /** Split `total` percent over `weights`, keeping their proportions. Returns
   * one 2-decimal number per weight; the parts sum to `total` exactly. An
   * all-zero (or empty) weight list splits evenly. */
  function splitPct(total, weights) {
    const list = Array.isArray(weights) ? weights : [];
    const n = list.length;
    if (!n) return [];
    const target = Math.round(clampPct(total) * 100);
    let ws = list.map((w) => Math.max(0, Number(w) || 0));
    let sum = ws.reduce((a, b) => a + b, 0);
    if (!(sum > 0)) {
      ws = ws.map(() => 1);
      sum = n;
    }
    const exact = ws.map((w) => (w / sum) * target);
    const parts = exact.map((x) => Math.floor(x));
    const left = target - parts.reduce((a, b) => a + b, 0);
    if (left > 0) {
      // hundredths lost to flooring go to the largest fractional remainders
      const order = exact
        .map((x, i) => [x - Math.floor(x), i])
        .sort((a, b) => b[0] - a[0] || a[1] - b[1]);
      for (let k = 0; k < left; k++) parts[order[k % n][1]]++;
    }
    return parts.map((v) => v / 100);
  }

  /** Normalize a weight list to a 100% distribution. */
  function normalizeWeights(weights) {
    return splitPct(100, weights);
  }

  /** Set `weights[index]` to `value` and let every other row absorb the rest in
   * proportion to its current value. A single row always becomes 100%. */
  function rebalanceWeights(weights, index, value) {
    const out = (Array.isArray(weights) ? weights : []).map((w) => clampPct(w));
    if (index < 0 || index >= out.length) return normalizeWeights(out);
    const clamped = clampPct(value);
    out[index] = clamped;
    const rest = out.map((_, i) => i).filter((i) => i !== index);
    if (!rest.length) {
      out[index] = 100;
      return out;
    }
    const parts = splitPct(100 - clamped, rest.map((i) => out[i]));
    rest.forEach((i, k) => (out[i] = parts[k]));
    return out;
  }

  return { clampPct, splitPct, normalizeWeights, rebalanceWeights };
});
