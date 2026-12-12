'use strict';
/**
 * Emission planner — civil-day, timezone anchored (ported from SignalHub).
 *
 * The old model laid slot times over "now + windowHours" and let the curve
 * reshape density *inside that window*. That is why a task fired its whole
 * batch within hours of creation, at whatever clock time the server happened
 * to be in — the curve never had a clock, just a window fraction.
 *
 * This planner keeps SignalHub's calendar model instead:
 *
 *   - a curve is a clock curve anchored to an IANA timezone (`lib/curve.js`
 *     node list, interpolated with a vertical cubic Bezier);
 *   - the count is spread over the civil days of the anchor zone counting
 *     from the creation instant (`[now, midnight(now) + days)`), never into
 *     the past, and never squeezed below MIN_SPAN (a creation at 23:50 does
 *     not compress a night's batch into ten minutes);
 *   - every target zone is allotted its own quota (max-remainder over zone
 *     weights, SignalHub's `allocate`) and sampled over *actual elapsed time*
 *     in 5-minute steps (`weighted_spans` in calendar_plan.py), each span
 *     weighted by density at that zone's own wall clock — so DST days (23/25 h)
 *     and the partial first day normalize themselves, and a US task hits
 *     New York 8pm and Los Angeles 8pm at their own local instants;
 *   - slots are placed by cumulative rounding (the same conservation rule as
 *     SignalHub's `hourly_amounts`) and the merged table is sorted once;
 *   - optional `noise` is a post-pass, not a density perturbation: a fixed
 *     share of timestamps moves by <= 60 s, bounded by a quarter of the gap to
 *     each neighbour (schedule_jitter.bounded_times). Order and total are
 *     preserved, and a zero-density hour stays empty — two tasks on one curve
 *     differ in trajectory without either firing inside a trough.
 *
 * `days <= 0` stays a burst: every slot at `baseMs` (the old "window 0 = fire
 * as fast as concurrency allows" behaviour, kept for probes and tests).
 */

const sdk = require('./sdk');
const curve = require('./curve');

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const STEP_MS = 300 * 1000; // 5-minute integration step
const CLOCK_CACHE_MS = 50 * 1000; // micro-cache: same zone, nearby instants
const MIN_SHIFT_MS = 1; // schedule_jitter.MIN_SHIFT (semantics: any visible move)
const MAX_SHIFT_MS = 60 * 1000; // schedule_jitter.MAX_SHIFT
const MIN_SPAN_MS = 6 * HOUR_MS; // never squeeze a plan below half a day

/* ---------------- timezone helpers ---------------- */

const _fmt = new Map();
function tzFormatter(tz) {
  if (_fmt.has(tz)) return _fmt.get(tz);
  let f = null;
  try {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    f.format(0); // probe: throws for an unknown zone
  } catch {
    f = null;
  }
  _fmt.set(tz, f);
  return f;
}

/** True for an IANA zone (or 'UTC') this runtime can actually resolve. */
function isValidTz(tz) {
  if (!tz || typeof tz !== 'string') return false;
  return tz === 'UTC' || Boolean(tzFormatter(tz));
}

/** The SDK's fixed-offset fallback for zones without Intl data. */
function fixedOffsetParts(tz, ms) {
  const off = sdk.util && sdk.util.TZ_OFFSET_MIN ? sdk.util.TZ_OFFSET_MIN[tz] : null;
  if (off == null) return null;
  const local = new Date(ms - off * 60000);
  return {
    y: local.getUTCFullYear(),
    mo: local.getUTCMonth() + 1,
    d: local.getUTCDate(),
    h: local.getUTCHours(),
    mi: local.getUTCMinutes(),
    s: local.getUTCSeconds(),
  };
}

/** Wall-clock parts of `ms` in `tz` (DST correct; fixed offset then UTC fallback). */
function tzParts(tz, ms) {
  const f = tz ? tzFormatter(tz) : null;
  if (f) {
    const o = {};
    for (const p of f.formatToParts(ms)) if (p.type !== 'literal') o[p.type] = p.value;
    return { y: +o.year, mo: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, s: +o.second };
  }
  const fixed = fixedOffsetParts(tz, ms);
  if (fixed) return fixed;
  const d = new Date(ms);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() };
}

/** Local hour [0..24) of `ms` in `tz` — DST aware. */
function localHourOf(tz, ms = Date.now()) {
  return clockOf(tz, ms).h;
}

/** Local clock as a fraction of the day (e.g. 20.25 = 20:15 local). */
function localHourFrac(tz, ms = Date.now()) {
  return clockOf(tz, ms).hf;
}

// micro-cache: planners ask the same zone repeatedly for nearby instants
const _clock = new Map();
function clockOf(tz, ms) {
  let c = _clock.get(tz);
  if (!c || ms < c.at || ms - c.at > CLOCK_CACHE_MS) {
    const p = tzParts(tz, ms);
    c = { at: ms, h: p.h % 24, hf: (p.h % 24) + p.mi / 60 + p.s / 3600 };
    _clock.set(tz, c);
  }
  return c;
}

/** UTC-offset (ms) of `tz` at `ms`. */
function offsetMs(tz, ms) {
  const p = tzParts(tz, ms);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

// Offset per 5-minute bucket: a DST jump happens on a bucket edge, so within
// one bucket the offset is constant. Binning a multi-million-slot table by the
// anchor clock then costs one Intl call per bucket, not per slot.
const OFF_BUCKET_MS = 300 * 1000;
const _offCache = new Map();
function offsetAt(tz, ms) {
  const b = Math.floor(ms / OFF_BUCKET_MS);
  const key = `${tz}|${b}`;
  let v = _offCache.get(key);
  if (v === undefined) {
    v = offsetMs(tz, ms);
    if (_offCache.size > 8192) _offCache.clear();
    _offCache.set(key, v);
  }
  return v;
}

/** Anchor-clock hour [0..24) of `ms` — the clock the curve is read against,
 * and therefore the x-axis of every curve chart. */
function hourAt(tz, ms) {
  const local = ms + offsetAt(tz, ms);
  return Math.floor((((local % DAY_MS) + DAY_MS) % DAY_MS) / HOUR_MS);
}

/** Anchor-clock day fraction (20.25 = 20:15) — where the "now" marker sits. */
function hourFracAt(tz, ms) {
  const local = ms + offsetAt(tz, ms);
  return (((local % DAY_MS) + DAY_MS) % DAY_MS) / HOUR_MS;
}

/**
 * UTC instant of local midnight for the civil day containing `ms`.
 * Two offset-correction passes, then a forward scan for days whose midnight
 * is skipped by a DST/date-line jump (the day begins at its first instant).
 */
function civilMidnight(tz, ms) {
  const p = tzParts(tz, ms);
  const guess = Date.UTC(p.y, p.mo - 1, p.d, 0, 0, 0);
  let t = guess - offsetMs(tz, guess);
  t = guess - offsetMs(tz, t);
  let q = tzParts(tz, t);
  if (q.y === p.y && q.mo === p.mo && q.d === p.d) return t;
  for (let k = 1; k <= 240; k++) {
    const cand = t + k * 60000;
    q = tzParts(tz, cand);
    if (q.y === p.y && q.mo === p.mo && q.d === p.d) return cand;
  }
  return t;
}

/** [start, end) of the civil day containing `ms` — 23/24/25 h around DST. */
function dayBounds(tz, ms) {
  const start = civilMidnight(tz, ms);
  let end = civilMidnight(tz, start + DAY_MS + HOUR_MS - 1000);
  if (end <= start) end = civilMidnight(tz, start + 2 * DAY_MS);
  return [start, end];
}

/** Advance `days` civil days from the midnight `mid`. */
function addCivilDays(tz, mid, days) {
  let t = mid;
  for (let i = 0; i < days; i++) t = civilMidnight(tz, t + DAY_MS + HOUR_MS - 1000);
  return t;
}

/* ---------------- country zones ---------------- */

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
    zones: [...counts.entries()].map(([tz, w]) => ({ tz, w: w / total, hours: pack.hours })),
  };
}

/** The most common IANA zone of a country pack (the anchor for day bounds). */
function primaryZone(cc) {
  const pack = cc ? sdk.geo.pack(cc) : null;
  if (!pack || !Array.isArray(pack.cities) || !pack.cities.length) return null;
  const counts = new Map();
  for (const [, tz] of pack.cities) counts.set(tz, (counts.get(tz) || 0) + 1);
  let best = null;
  let bw = -1;
  for (const [tz, w] of counts) {
    if (w > bw) {
      bw = w;
      best = tz;
    }
  }
  return best;
}

/**
 * Planner groups for a country list. `weights` is parallel to `countries`
 * (equal split when omitted or all zero). `null` means "no pinned country": the
 * SDK picks by density, so the group is expanded over all countries by their own
 * density weight, scaled by that slot's share.
 */
function buildGroups(countries, weights) {
  const list = countries && countries.length ? countries : [null];
  let ws = Array.isArray(weights) && weights.length === list.length
    ? weights.map((w) => Math.max(0, Number(w) || 0))
    : null;
  if (!ws || !ws.some((w) => w > 0)) ws = list.map(() => 1);
  const total = ws.reduce((a, b) => a + b, 0);
  const groups = [];
  for (let i = 0; i < list.length; i++) {
    const cc = list[i];
    const share = ws[i] / total;
    if (cc) {
      groups.push(countryGroup(cc, share));
      continue;
    }
    const all = sdk.geo.ccList();
    const dens = all.map((c) => [c, sdk.geo.MARKETS[c].density || 1]);
    const densTotal = dens.reduce((a, [, w]) => a + w, 0);
    for (const [c, w] of dens) groups.push(countryGroup(c, share * (w / densTotal)));
  }
  return groups;
}

/** Shell names actually offered by a country pack (model rows, not platforms:
 * fireos and androidtv both mean `android` to AF and must stay distinct). */
function shellsOf(cc) {
  const pack = cc ? sdk.geo.pack(cc) : null;
  if (!pack || !pack.model) return [];
  const set = new Set();
  for (const rows of Object.values(pack.model)) for (const [, shell] of rows) set.add(shell);
  return [...set];
}

/**
 * Pick one shell for a ctv slot: a weighted draw inside the intersection of the
 * country's shells and the template's `os` weights. An empty intersection is
 * `null` for a real run (the caller names the country) and, with `withFallback`
 * (probe), a plain equal draw over what the country has, flagged `fallback`.
 * A template without `os` weights means an equal draw over the country's own
 * shells, so the intersection is never empty.
 */
function pickShell(tpl, cc, withFallback = false, random = Math.random) {
  const avail = shellsOf(cc);
  if (!avail.length) return null;
  const pref = tpl && tpl.os && typeof tpl.os === 'object' ? tpl.os : null;
  const draw = (list) => {
    let total = 0;
    for (const [, w] of list) total += w;
    let hit = random() * total;
    for (const [shell, w] of list) {
      hit -= w;
      if (hit < 0) return shell;
    }
    return list[list.length - 1][0];
  };
  if (pref && Object.keys(pref).length) {
    const pool = avail
      .map((shell) => [shell, Math.max(0, Number(pref[shell]) || 0)])
      .filter(([, w]) => w > 0);
    if (pool.length) return { shell: draw(pool) };
    if (!withFallback) return null;
    return { shell: draw(avail.map((shell) => [shell, 1])), fallback: true };
  }
  return { shell: draw(avail.map((shell) => [shell, 1])) };
}

/**
 * Anchor zone for civil-day bounds and for reading the curve: a curve that
 * names its own zone is read on *that* clock (the editor's 锚定时区 — this is
 * what the user drew against), else the heaviest country's primary zone, else
 * UTC. Weight order only, no randomness, so it is stable.
 */
function anchorTzFor(countries, weights, cv) {
  if (cv && isValidTz(cv.tz)) return cv.tz;
  const list = countries && countries.length ? countries : [];
  let cc = list[0] || null;
  if (list.length > 1 && Array.isArray(weights) && weights.length === list.length) {
    let best = -1;
    for (let i = 0; i < list.length; i++) {
      const w = Math.max(0, Number(weights[i]) || 0);
      if (w > best && list[i]) {
        best = w;
        cc = list[i];
      }
    }
  }
  const tz = primaryZone(cc);
  if (tz && isValidTz(tz)) return tz;
  return 'UTC';
}

/* ---------------- planning ---------------- */

/** Max-remainder: floor each weight, hand the rest to the largest fractions. */
function maxRemainder(weights, n) {
  const out = weights.map((v) => Math.floor(v + 1e-9));
  let sum = 0;
  for (const v of out) sum += v;
  let rest = n - sum;
  if (rest > 0) {
    const order = weights.map((v, i) => [v - Math.floor(v + 1e-9), i]).sort((a, b) => b[0] - a[0]);
    for (let k = 0; k < rest; k++) out[order[k % order.length][1]] += 1;
  } else if (rest < 0) {
    const order = weights.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
    for (let k = 0; k < order.length && rest < 0; k++) {
      const i = order[k][1];
      const cut = Math.min(out[i], -rest);
      out[i] -= cut;
      rest += cut;
    }
  }
  return out;
}

/**
 * SignalHub `bounded_times`, in place on a sorted Float64Array:
 * `strength` share of the instants move <= 60 s earlier/later, each bounded by
 * a quarter of the distance to its neighbours (bounds read from the originals,
 * so a moved value can never cross a neighbour and order is preserved).
 */
function boundedJitter(at, strength, lower, end, rng) {
  const n = at.length;
  if (!n || !(strength > 0)) return;
  const last = end - 0.001;
  // bounds for slot i need the *original* of i-1 / i / i+1. One forward pass
  // keeps at[i..n) pristine and carries the original of i-1 — so the table is
  // never copied, which used to double a multi-hundred-MB Float64Array.
  const bounds = (s, prev, next) => {
    let left = Math.max(lower, s - MAX_SHIFT_MS);
    let right = Math.min(last, s + MAX_SHIFT_MS);
    if (prev != null) left = Math.max(left, s - (s - prev) / 4);
    if (next != null) right = Math.min(right, s + (next - s) / 4);
    return [left, right];
  };
  let eligible = 0;
  for (let i = 0; i < n; i++) {
    const s = at[i];
    const [l, r] = bounds(s, i > 0 ? at[i - 1] : null, i < n - 1 ? at[i + 1] : null);
    if (s - l >= MIN_SHIFT_MS || r - s >= MIN_SHIFT_MS) eligible++;
  }
  let quota = Math.round(eligible * strength);
  if (strength && eligible) quota = Math.max(1, quota);
  if (!quota) return;
  let remain = eligible;
  let prevOrig = null;
  for (let i = 0; i < n; i++) {
    const s = at[i]; // still the original; only earlier slots were rewritten
    const [l, r] = bounds(s, prevOrig, i < n - 1 ? at[i + 1] : null);
    const earlier = s - l >= MIN_SHIFT_MS;
    const later = r - s >= MIN_SHIFT_MS;
    if (earlier || later) {
      const selected = remain > 0 && (remain === quota || rng() * remain < quota);
      remain--;
      if (selected) {
        quota--;
        if (earlier && (!later || rng() < 0.5)) {
          at[i] = Math.max(l, s - (MIN_SHIFT_MS + rng() * (s - l - MIN_SHIFT_MS)));
        } else {
          at[i] = Math.min(r, s + (MIN_SHIFT_MS + rng() * (r - s - MIN_SHIFT_MS)));
        }
      }
    }
    prevOrig = s;
  }
}

/**
 * Build the slot plan for a task.
 *
 * Inputs:
 *   countries  ['US'] | ['US','CA'] | [null] (all) — target list
 *   weights    optional, parallel to `countries` (equal split when omitted)
 *   count      total signals
 *   days       civil days to spread over; <= 0 = burst at `baseMs`
 *   baseMs     creation instant (no slot is placed before it)
 *   curve      { mode:'local' } | { mode:'preset'|'custom', tz, nodes }
 *   noise      0..1 — share of timestamps moved (bounded jitter)
 *   random     injectable RNG for tests
 *
 * Returns:
 *   at       Float64Array — slot times, sorted
 *   bins     number[24]   — planned counts on the anchor clock (chart x-axis)
 *   expect   number[24]   — the curve's own share of `count` per anchor hour,
 *                           fractional: the target the plan rounds toward
 *   instant burst mode?
 *   startMs/endMs        — the civil range
 *   tz      anchor zone (null in burst mode)
 *   days    effective civil-day count
 *   perDay  [{start, end, count}]
 */
function planTask({ countries, weights, count, days, baseMs, curve: cv, noise = 0, random = Math.random } = {}) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  if (Array.isArray(weights) && weights.length && countries && weights.length !== countries.length) {
    throw new Error(`weights 长度 ${weights.length} 与 countries 长度 ${countries.length} 不符`);
  }
  const at = new Float64Array(Math.max(0, n));
  const bins = Array(24).fill(0);
  const expect = Array(24).fill(0);
  const base = Number(baseMs) || Date.now();
  const d = Math.max(0, Math.floor(Number(days) || 0));
  if (!n) return { at, bins, expect, instant: false, startMs: base, endMs: base, tz: null, days: d, perDay: [] };
  if (d <= 0) {
    at.fill(base);
    return { at, bins, expect, instant: true, startMs: base, endMs: base, tz: null, days: 0, perDay: [] };
  }

  const anchored = cv && (cv.mode === 'preset' || cv.mode === 'custom') && Array.isArray(cv.nodes) && cv.nodes.length >= 2;
  const tzAnchor = anchorTzFor(countries, weights, anchored ? cv : null);

  // [start, end): civil days from the creation instant, extended so a late
  // creation still gets a workable span instead of a ten-minute sliver
  const start = base;
  const mid0 = civilMidnight(tzAnchor, start);
  let dayCount = d;
  let end = addCivilDays(tzAnchor, mid0, dayCount);
  while (end - start < MIN_SPAN_MS && dayCount < d + 14) {
    dayCount++;
    end = addCivilDays(tzAnchor, mid0, dayCount);
  }

  // zones with weights; anchored modes read the curve on the anchor clock for
  // every zone (one civil day, one x-axis — what the editor draws), while local
  // mode reads each zone's own viewing table at that zone's own clock and lets
  // each zone end at its own midnight (otherwise zones west of the anchor lose
  // their last evening and the plan's tail sags away from the curve)
  const groups = buildGroups(countries, weights);
  const zones = [];
  for (const g of groups) for (const z of g.zones) zones.push({ tz: z.tz, w: g.share * z.w, hours: anchored ? null : z.hours });
  const zoneW = zones.map((z) => z.w);
  const zoneQ = maxRemainder(zoneW.map((w) => w * n), n);

  const nodes = anchored ? cv.nodes : null;
  const densityOf = anchored
    ? (ms) => Math.max(0, curve.curveAt(nodes, hourFracAt(tzAnchor, ms)))
    : (ms, z) => (z.hours[clockOf(z.tz, ms).h] || 0);

  // per-zone placement into its own quota segment of the final table
  let offset = 0;
  for (let zi = 0; zi < zones.length; zi++) {
    const z = zones[zi];
    const q = zoneQ[zi];
    if (q <= 0) continue;
    // weighted spans over actual elapsed time (calendar_plan.weighted_spans)
    let totalW = 0;
    const spans = [];
    for (let lo = start; lo < end; lo += STEP_MS) {
      const hi = Math.min(end, lo + STEP_MS);
      const w = densityOf((lo + hi) / 2, z) * (hi - lo);
      if (w > 0) {
        spans.push([lo, hi, w]);
        totalW += w;
      }
    }
    if (!(totalW > 0)) {
      throw new Error(`所选地区在计划时段内曲线权重为零（${z.tz}）：请换曲线或时区`);
    }
    // cumulative rounding + uniform placement inside each span; per-span sort
    // keeps the segment sorted without a full pass later. The same span weight
    // is the curve's expected count for that clock hour — one number per hour,
    // so the chart's "expected" line and the binning always agree.
    let acc = 0;
    let cursor = 0;
    let i = offset;
    for (const [lo, hi, w] of spans) {
      acc += w;
      const target = Math.round((acc / totalW) * q);
      const c = target - cursor;
      cursor = target;
      const mid = (lo + hi) / 2;
      const h = hourAt(tzAnchor, mid);
      expect[h] += (q * w) / totalW;
      if (c <= 0) continue;
      for (let j = 0; j < c; j++) at[i++] = lo + random() * (hi - lo);
      at.subarray(i - c, i).sort();
      bins[h] += c;
    }
    offset += q;
  }

  const strength = Math.max(0, Math.min(1, Number(noise) || 0));
  at.sort();
  if (strength > 0) boundedJitter(at, strength, start, end, random);

  // per-civil-day buckets (anchor clock)
  const bounds = [mid0];
  while (bounds[bounds.length - 1] < end) bounds.push(addCivilDays(tzAnchor, bounds[bounds.length - 1], 1));
  const perDay = [];
  let p = 0;
  for (let j = 0; j < bounds.length - 1; j++) {
    let c = 0;
    while (p < n && at[p] < bounds[j + 1]) {
      p++;
      c++;
    }
    perDay.push({ start: bounds[j], end: bounds[j + 1], count: c });
  }

  return {
    at,
    bins,
    expect: expect.map((v) => +v.toFixed(2)),
    instant: false,
    startMs: start,
    endMs: end,
    tz: tzAnchor,
    days: bounds.length - 1,
    perDay,
  };
}

/** Unique households the SDK can enumerate for `cc` (0 when unknown). */
function capacityOf(cc) {
  if (!cc) return 0;
  try {
    return sdk.capacity ? sdk.capacity(cc) : 0;
  } catch {
    return 0;
  }
}

/** Country weights clamped to owned capacity and redistributed to countries with
 * room. Returns integer quotas (sum = n when total capacity permits, else the
 * total capacity). `capped` flags a request the address space cannot satisfy. */
function clampQuota(weights, caps, n) {
  const k = weights.length;
  const out = new Array(k).fill(0);
  const room = caps.map((c) => Math.max(0, Number(c) || 0));
  let ws = weights.map((w) => Math.max(0, Number(w) || 0));
  if (!ws.some((w) => w > 0)) ws = ws.map(() => 1);
  let want = Math.max(0, Math.floor(Number(n) || 0));
  const totalCap = room.reduce((a, b) => a + b, 0);
  const capped = want > totalCap;
  if (capped) want = totalCap;
  let live = ws.map((w, i) => (room[i] > 0 ? w : 0));
  // iterative proportional fill: hand each live country its share of what is
  // still wanted, drop any that hits its cap, repeat until it settles
  let remaining = want;
  for (let guard = 0; guard < k + 2 && remaining > 0; guard++) {
    const totalW = live.reduce((a, b) => a + b, 0);
    if (!(totalW > 0)) break;
    let assigned = 0;
    const next = live.slice();
    for (let i = 0; i < k; i++) {
      if (!(next[i] > 0)) continue;
      const share = (next[i] / totalW) * remaining;
      const give = Math.min(Math.ceil(share), room[i] - out[i]);
      if (give > 0) {
        out[i] += give;
        assigned += give;
      }
      if (out[i] >= room[i]) next[i] = 0;
    }
    if (!assigned) break;
    remaining -= assigned;
    live = next;
  }
  // fix rounding drift (ceil can overshoot): trim the largest holders
  let over = out.reduce((a, b) => a + b, 0) - want;
  while (over > 0) {
    let at = -1;
    for (let i = 0; i < k; i++) if (out[i] > 0 && (at < 0 || out[i] > out[at])) at = i;
    if (at < 0) break;
    out[at]--;
    over--;
  }
  return { quota: out, capped, totalCap };
}

module.exports = {
  planTask, localHourOf, localHourFrac, hourAt, hourFracAt, isValidTz, civilMidnight, dayBounds, addCivilDays,
  anchorTzFor, boundedJitter, buildGroups, primaryZone, maxRemainder, HOUR_MS,
  pickShell, shellsOf, capacityOf, clampQuota, MIN_SPAN_MS, sdk,
};
