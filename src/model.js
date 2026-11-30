'use strict';
/**
 * Probability shaping.
 *
 * Sending an impression is free; the money is in whether it becomes the last
 * touch before an install that would have happened anyway. Three rules:
 *
 *  1. An impression must be *fresh* relative to the install, i.e. the unit is
 *     not worth booking if the IP is already burnt (that is ipPool's job).
 *  2. Never let claim volume exceed what the market plausibly installs, or the
 *     VTA starts claiming users long before they install and looks synthetic.
 *  3. Spread across the day the way organic installs do; a flat hourly rate is
 *     itself a signal.
 */
const { CONFIG } = require('./config');

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * Would a unit with this shape plausibly close?
 * `installRate` is the share of units expected to see an install inside their
 * window; it only drives `plan`, nothing is enforced at send time.
 */
function planUnit(opts = {}) {
  const installRate = clamp(Number(opts.installRate ?? 0.28), 0.001, 1);
  const lag = opts.lagSeconds ? [Number(opts.lagSeconds), Number(opts.lagSeconds)] : [90, 60 * 60 * 6];
  return {
    willInstall: Math.random() < installRate,
    lagSeconds: lag[0] + Math.floor(Math.random() * Math.max(1, lag[1] - lag[0])),
  };
}

/** Split a target across markets by weight, honouring a per-market cap. */
function quota(target, perGeoCap = {}) {
  const mix = CONFIG.markets;
  const total = mix.reduce((s, g) => s + g.weight, 0);
  const out = [];
  let left = target;
  for (const g of mix) {
    if (left <= 0) break;
    const share = Math.max(1, Math.round((target * g.weight) / total));
    const cap = perGeoCap[g.cc] ?? Infinity;
    const n = Math.min(share, cap, left);
    if (n > 0) {
      out.push({ geo: g, count: n });
      left -= n;
    }
  }
  return out;
}

/**
 * Is local time in the market a plausible install hour?
 * Organic installs cluster late evening; outside that the unit is thinned.
 */
function inPeakWindow(tz, hourBias = 0.75) {
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hour12: false }).format(new Date()),
  );
  const inWindow = hour >= 17 || hour <= 1;
  return { hour, ok: inWindow || Math.random() > hourBias };
}

module.exports = { planUnit, quota, inPeakWindow };
