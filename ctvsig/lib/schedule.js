'use strict';
/**
 * Emission scheduler.
 *
 * `planWindow` is what actually shapes a task: it lays `count` slots over
 * [base, base+span) so their density follows a weight table —
 *
 *   - without `weights`, the window is cut into 24 segments and each segment is
 *     weighted by the mixed viewing curve of the countries in play at *their
 *     own* local clock (same behaviour as before: evening-heavy); `hours`
 *     replaces the country tables with a caller-supplied 24-hour clock table
 *     (a built-in strategy preset), still sampled at each zone's local time;
 *   - with `weights` (a saved or custom curve, one value per segment), the
 *     segment densities are taken straight from the curve — that is how a
 *     user-drawn window-progress curve becomes slot times.
 *
 * `noise` (0..1, default 0) roughens the per-segment weights by a random
 * factor in [1-noise, 1+noise] before allotment: two tasks built from the same
 * curve stop sharing one plan, so repeated runs don't look identical. It is
 * drawn once per plan with `random` (injectable for tests); noise 0 keeps the
 * old deterministic behaviour.
 *
 * Slots are allotted to segments in proportion (cumulative rounding) and
 * spread evenly inside their segment. The resulting table is non-decreasing by
 * construction, so the dispatcher can walk it with a single cursor. Returned:
 *
 *   at    Float64Array — wake times
 *   bins  number[24]   — planned send counts by local hour (for the panel)
 *   segs  number[K]    — planned send counts per window segment (the curve)
 *
 * `scheduleFor`/`msUntilHour` are the older absolute-clock helpers (wait for a
 * wall-clock hour); kept for previews and tests.
 */
const sdk = require('./sdk');

const HOUR_MS = 3600 * 1000;
const SEGMENTS = 24;

/** Local hour [0..24) for a fixed-offset zone (getTimezoneOffset sign). */
function localHourAt(offsetMin, ms) {
  const min = Math.floor(ms / 60000) - (Number(offsetMin) || 0);
  return Math.floor((((min % 1440) + 1440) % 1440) / 60);
}

/**
 * True local hour [0..24) in `tz` at `ms`, DST included (cached formatter per
 * zone). Falls back to the SDK's fixed-offset table, then UTC. This is the
 * basis for both planning and actual-hour bins, so plan and actual stay
 * comparable year-round.
 */
const _hourFmt = new Map();
function tzHour(tz, ms) {
  if (!tz) return new Date(ms).getUTCHours();
  let fmt = _hourFmt.get(tz);
  if (fmt === undefined) {
    try {
      fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hour12: false });
      fmt.format(ms); // probe: throws for an unknown zone
    } catch {
      fmt = null;
    }
    _hourFmt.set(tz, fmt);
  }
  if (fmt) {
    const h = Number(fmt.format(ms)) % 24;
    if (Number.isInteger(h) && !Number.isNaN(h)) return h;
  }
  const off = sdk.util.TZ_OFFSET_MIN[tz];
  if (off != null) return localHourAt(off, ms);
  return new Date(ms).getUTCHours();
}

/** One country as a planner group: its slot share and time-zone mix. */
function countryGroup(cc, share) {
  const pack = cc ? sdk.geo.pack(cc) : null;
  if (!pack) return { cc, share, zones: [{ tz: 'UTC', w: 1, hours: Array(24).fill(1) }] };
  const counts = new Map();
  for (const [, tz] of pack.cities) counts.set(tz, (counts.get(tz) || 0) + 1);
  let total = 0;
  for (const w of counts.values()) total += w;
  return {
    cc,
    share,
    zones: [...counts.entries()].map(([tz, w]) => ({
      tz,
      w: w / total,
      hours: pack.hours,
    })),
  };
}

/**
 * Planner groups for a country list. `null` means "no pinned country": the SDK
 * picks by density, so the group is expanded over all countries by their own
 * density weight.
 */
function buildGroups(countries) {
  const list = countries && countries.length ? countries : [null];
  const share = 1 / list.length;
  const groups = [];
  for (const cc of list) {
    if (cc) {
      groups.push(countryGroup(cc, share));
      continue;
    }
    const all = sdk.geo.ccList();
    const dens = all.map((c) => [c, sdk.geo.MARKETS[c].density || 1]);
    const total = dens.reduce((a, [, w]) => a + w, 0);
    for (const [c, w] of dens) groups.push(countryGroup(c, share * (w / total)));
  }
  return groups;
}

/** Mixed curve weight of the instant `ms` under `groups`. */
function mixWeight(groups, ms, hours) {
  let w = 0;
  for (const g of groups) {
    for (const z of g.zones) w += g.share * z.w * (hours || z.hours)[tzHour(z.tz, ms)];
  }
  return w;
}

/**
 * Weighted slot plan. Returns:
 *   at   Float64Array — non-decreasing wake times inside [base, base+span)
 *   bins number[24]   — planned send counts by local hour (for the panel)
 *   segs number[K]    — planned send counts per window segment (K = 24)
 *
 * `hours` (24 values, optional): replace the per-country tables of the
 * no-weights path with a caller-supplied local-clock table (strategy preset).
 * `noise` (0..1, optional): multiply each segment weight by
 * 1 + (random*2-1)*noise before allotment.
 */
function planWindow({ countries, count, baseMs, spanMs, weights, hours, noise = 0, random = Math.random } = {}) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  const at = new Float64Array(n);
  const bins = Array(24).fill(0);
  const K = weights && weights.length ? Math.max(1, Math.floor(weights.length)) : SEGMENTS;
  const segs = Array(K).fill(0);
  if (!n) return { at, bins, segs };
  const groups = buildGroups(countries);
  const span = Math.max(0, Number(spanMs) || 0);
  const width = span / K;
  const base = Number(baseMs) || Date.now();
  const raw = new Array(K);
  if (weights && weights.length) {
    for (let k = 0; k < K; k++) raw[k] = Math.max(1e-9, Number(weights[k]) || 0);
  } else if (hours && hours.length) {
    for (let k = 0; k < K; k++) {
      const mid = base + (k + 0.5) * width;
      let w = 0;
      for (const g of groups) {
        for (const z of g.zones) w += g.share * z.w * Math.max(0, Number(hours[tzHour(z.tz, mid)]) || 0);
      }
      raw[k] = Math.max(1e-9, w);
    }
  } else {
    for (let k = 0; k < K; k++) raw[k] = Math.max(1e-9, mixWeight(groups, base + (k + 0.5) * width));
  }
  // optional roughening: same curve, different draw — keeps repeated tasks
  // from sharing one identical layout (density stays, exact placement drifts)
  const nz = Math.max(0, Math.min(1, Number(noise) || 0));
  const w = new Array(K);
  for (let k = 0; k < K; k++) {
    w[k] = nz > 0 ? Math.max(1e-9, raw[k] * (1 + (random() * 2 - 1) * nz)) : raw[k];
  }
  let totalW = 0;
  for (const v of w) totalW += v;
  // cumulative rounding: targets are monotone, so no segment receives a
  // negative share and the last one lands exactly on n
  let acc = 0;
  let cursor = 0;
  let i = 0;
  for (let k = 0; k < K; k++) {
    acc += w[k];
    const target = Math.round((acc / totalW) * n);
    const c = target - cursor;
    cursor = target;
    if (!c) continue;
    segs[k] = c;
    const start = base + (k * span) / K;
    for (let j = 0; j < c; j++) at[i++] = start + ((j + Math.random()) / c) * width;
    const mid = start + width / 2;
    for (const g of groups) {
      for (const z of g.zones) bins[tzHour(z.tz, mid)] += c * g.share * z.w;
    }
  }
  for (let h = 0; h < 24; h++) bins[h] = Math.round(bins[h]);
  return { at, bins, segs };
}

/** Offset (ms) from `now` until `hour:00` in `tz`, wrapping at 24h. */
function msUntilHour(tz, hour, now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const parts = {};
  for (const p of fmt.formatToParts(now)) parts[p.type] = p.value;
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
  const offset = asUtc - now.getTime();
  let targetLocal = Date.UTC(+parts.year, +parts.month - 1, +parts.day, hour, 0, 0);
  if (targetLocal <= asUtc) targetLocal += 24 * HOUR_MS;
  return targetLocal - offset - now.getTime();
}

/**
 * Local hour for a country, weighted by its viewing curve, plus the wait until
 * that hour's slot inside `windowHours`.
 *
 * Two modes:
 *  - clock: absolute — every slot waits for its wall-clock hour (hours away for
 *    a small batch on an off-peak hour);
 *  - window: relative — the curve only shapes *density*, slots fall in
 *    [now, now+window], which is what a live burst wants.
 */
function scheduleFor(cc, { random = Math.random, now = new Date(), windowHours = 0 } = {}) {
  const pack = cc ? sdk.geo.pack(cc) : null;
  const tz = pack ? sdk.geo.timezone(pack, random) : 'UTC';
  const weights = pack ? pack.hours : Array(24).fill(1);
  let hour = 0;
  let delayMs = 0;
  for (let attempt = 0; attempt < 12; attempt++) {
    let total = 0;
    const w = weights.map((v, h) => {
      const jitter = 0.8 + random() * 0.4;
      total += v * jitter;
      return [h, v * jitter];
    });
    let x = random() * total;
    for (const [h, ww] of w) {
      x -= ww;
      if (x <= 0) {
        hour = h;
        break;
      }
    }
    if (windowHours) {
      delayMs = random() * windowHours * HOUR_MS;
      if (delayMs > 1500) break;
      continue;
    }
    delayMs = msUntilHour(tz, hour, now);
    if (delayMs > 2500) break;
  }
  if (delayMs < 1500) delayMs += 1500;
  return { hour, tz, delayMs };
}

/** Plan preview: distribution of local hours for N slots in a country. */
function preview(cc, n = 120, windowHours = 3) {
  const bins = Array(24).fill(0);
  for (let i = 0; i < n; i++) bins[scheduleFor(cc, { windowHours }).hour]++;
  return bins;
}

/** Local hour of `ms` in `tz`, DST-aware (see tzHour). */
function localHourOf(tz, ms = Date.now()) {
  return tzHour(tz, ms);
}

/** The window a task stretches over when the operator leaves it blank. */
function autoSpreadHours(count, concurrency = 16) {
  const waves = (Number(count) || 0) / Math.max(1, Number(concurrency) || 16);
  return Math.max(0.05, Math.min(6, waves * 0.02 + (Number(count) || 0) / 400));
}

/** Wait `ms` but stay responsive to an abort signal. */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new Error('aborted'));
    }, { once: true });
  });
}

module.exports = {
  planWindow, localHourAt, localHourOf, autoSpreadHours, SEGMENTS,
  scheduleFor, msUntilHour, preview, sleep, HOUR_MS,
};
