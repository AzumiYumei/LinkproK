'use strict';
/**
 * Streaming planner — the memory-flat path for very large tasks.
 *
 * `schedule.planTask` materializes the whole slot table (~12 B/slot), so a
 * 100M-slot task would cost ~1.2 GB and OOM a 384 MB service. This planner
 * never holds more than one block (`chunk` slots ≈ 24 MB at 2M) by deriving
 * every slot from its index:
 *
 *   - per-country quotas are clamped to each country's owned address capacity
 *     (`schedule.clampQuota`) and redistributed to countries with room, so a
 *     task that fits the address space never repeats an IP;
 *   - each country becomes a set of zone streams; a zone emits its timestamps
 *     in non-decreasing order, span by span (uniform low-discrepancy points,
 *     no giant sort), and a k-way merge over the zones yields the globally
 *     sorted timeline exactly like `planTask`'s final `at.sort()`;
 *   - country and shell for slot `i` come from an O(1) bijection over `[0, n)`
 *     (a stride-coprime linear permutation), so no per-slot byte arrays are
 *     stored. The IP uses a per-country sequential index (`uidx`, unique
 *     within `[0, capacity(cc))`) while device/household ids use the global
 *     slot index, so identities never collide across countries either.
 *
 * The plan is deterministic given `(def, baseMs)`, so a stopped task can be
 * rebuilt and seeked back to its cursor instead of keeping a table.
 */
const schedule = require('./schedule');
const curveLib = require('./curve');

const SHELLS = ['tizen', 'webos', 'roku', 'fireos', 'androidtv'];
const NO_SHELL = 255;
const STEP_MS = 300 * 1000;

const util = schedule.sdk.util;

/** A deterministic value in [0,1) from an integer index and a task key. */
function unit(i, key) {
  return (util.hash32(`u:${i >>> 0}`, key | 0) >>> 0) / 4294967296;
}

/**
 * Build the per-zone span streams. Each zone gets an integer quota (max
 * remainder over the zone weights), then its `[start, end)` span is sliced into
 * 5-minute steps weighted by the curve / local-hours shape, and cumulative
 * rounding turns the weights into a per-span count (`c`). The span list is
 * tiny (days × 288) and is all the zone needs to emit lazily.
 *
 * Universal curves (without `fixedTz`) sample `curveAt` at each target zone's
 * own local wall clock, so prime time lands locally everywhere; curves with an
 * explicit `fixedTz` read that clock. `expect` accumulates per-anchor-hour
 * counts for the chart.
 */
function buildZones({ countries, weights, n, start, end, curve, tpl, anchored, fixedTz = null, anchorTz, expect, burst }) {
  const groups = schedule.buildGroups(countries, weights);
  const zones = [];
  for (const g of groups) {
    for (const z of g.zones) zones.push({ tz: z.tz, w: g.share * z.w, hours: z.hours, cc: g.cc });
  }
  const zoneW = zones.map((z) => z.w);
  const zoneQ = schedule.maxRemainder(zoneW.map((w) => w * n), n);

  const nodes = anchored ? curve.nodes : null;
  const densityOf = burst
    ? null
    : anchored
      ? fixedTz
        ? (ms) => Math.max(0, curveLib.curveAt(nodes, schedule.hourFracAt(fixedTz, ms)))
        : (ms, z) => Math.max(0, curveLib.curveAt(nodes, schedule.hourFracAt(z.tz, ms)))
      : (ms, z) => (z.hours[schedule.localHourOf(z.tz, ms)] || 0);

  const out = [];
  for (let zi = 0; zi < zones.length; zi++) {
    const z = zones[zi];
    const q = zoneQ[zi];
    if (q <= 0) continue;
    // 尽快发 (burst): every slot fires at the base instant — one span per
    // zone, 1 ms wide so the emitted timestamps stay non-decreasing
    const loList = [];
    const hiList = [];
    const wList = [];
    if (burst) {
      loList.push(start);
      hiList.push(start + 1);
      wList.push(1);
    } else {
      for (let lo = start; lo < end; lo += STEP_MS) {
        const hi = Math.min(end, lo + STEP_MS);
        const w = densityOf((lo + hi) / 2, z) * (hi - lo);
        if (w > 0) {
          loList.push(lo);
          hiList.push(hi);
          wList.push(w);
        }
      }
    }
    const totalW = wList.reduce((a, b) => a + b, 0);
    if (!(totalW > 0)) continue;
    // cumulative rounding turns the weights into a per-span count; the
    // skeleton lands in parallel typed arrays (external memory, ~24 B per
    // span) rather than ~72 B JS objects behind the whole task's life
    const spanLo = new Float64Array(loList.length);
    const spanHi = new Float64Array(hiList.length);
    const spanC = new Uint32Array(loList.length);
    let acc = 0;
    let cursor = 0;
    for (let i = 0; i < loList.length; i++) {
      acc += wList[i];
      const target = Math.round((acc / totalW) * q);
      spanC[i] = target - cursor;
      cursor = target;
      spanLo[i] = loList[i];
      spanHi[i] = hiList[i];
      // expected count for this span's anchor-clock hour (the chart's curve)
      if (expect) expect[schedule.hourAt(anchorTz, (loList[i] + hiList[i]) / 2)] += (q * wList[i]) / totalW;
    }
    out.push({
      tz: z.tz,
      cc: z.cc,
      hours: z.hours,
      spanLo,
      spanHi,
      spanC,
      q,
      // cursor over the span streams
      spanIdx: 0,
      inSpan: 0,
      phase: unit(zi, 0x51a7),
      emitted: 0,
      _next: undefined,
    });
    const zone = out[out.length - 1];
    zone._next = peek(zone);
  }
  return out;
}

/** Next timestamp of a zone without advancing it (Infinity once spent). The
 * span skeleton is three parallel typed arrays (`spanLo`/`spanHi`/`spanC`),
 * so peeking reads by index instead of walking per-span objects — a 30-day
 * plan holds ~8.6k spans per zone and dozens of zones, and objects would put
 * tens of megabytes of live JS heap behind every streaming task. */
function peek(zone) {
  if (zone.emitted >= zone.q) return Infinity;
  const { spanLo, spanHi, spanC } = zone;
  while (zone.spanIdx < spanLo.length) {
    const c = spanC[zone.spanIdx];
    if (zone.inSpan < c) {
      return spanLo[zone.spanIdx] + ((zone.inSpan + zone.phase) / c) * (spanHi[zone.spanIdx] - spanLo[zone.spanIdx]);
    }
    zone.spanIdx++;
    zone.inSpan = 0;
    zone.phase = unit(zone.spanIdx + zone.q * 7, zone.q & 0xffff);
  }
  return Infinity;
}

/** Emit the zone's next timestamp and advance it. */
function take(zone) {
  const v = zone._next;
  zone.inSpan++;
  zone.emitted++;
  zone._next = peek(zone);
  return v;
}

/**
 * A stream plan: everything the runner needs to pull slot blocks without
 * materializing the table.
 *
 *   block(start, len) -> { at: Float64Array, geo: Uint8Array, shell: Uint8Array }
 *
 * `at` is sorted and non-decreasing across blocks (the merge cursor is global),
 * so the runner's single-cursor dispatch works unchanged. `geo` indexes the
 * frozen country list; `shell` indexes `SHELLS` (or NO_SHELL for mobile).
 */
function planStream({ countries, weights, count, days, baseMs, curve, tpl, noise = 0, mobileSlot = null }) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  const list = (countries && countries.length ? countries : ['US']).map((c) => String(c).toUpperCase());
  const ws = Array.isArray(weights) && weights.length === list.length
    ? weights.map((w) => Math.max(0, Number(w) || 0))
    : list.map(() => 1);
  // 尽快发 (days <= 0): every slot fires at the base instant; the plan stays
  // streaming so a 100M-slot burst task holds the same working set as a small
  // one instead of materializing a ~12 B/slot table
  const burst = Math.floor(Number(days) || 0) <= 0;
  const base = Number(baseMs) || Date.now();
  const hasCurve = !burst && curve && (curve.mode === 'preset' || curve.mode === 'custom') && Array.isArray(curve.nodes) && curve.nodes.length >= 2;
  const fixedTz = hasCurve && schedule.isValidTz(curve.tz) ? curve.tz : null;
  const tzAnchor = schedule.anchorTzFor(list, ws, fixedTz ? { tz: fixedTz } : null);

  let start = base;
  let end = base;
  let bounds = [];
  if (!burst) {
    // civil range [base, midnight + days), extended like planTask so a late
    // creation still gets a workable span
    const d = Math.max(1, Math.floor(Number(days) || 1));
    const mid0 = schedule.civilMidnight(tzAnchor, base);
    let dayCount = d;
    end = schedule.addCivilDays(tzAnchor, mid0, dayCount);
    while (end - base < schedule.MIN_SPAN_MS && dayCount < d + 14) {
      dayCount++;
      end = schedule.addCivilDays(tzAnchor, mid0, dayCount);
    }
    bounds = [mid0];
    while (bounds[bounds.length - 1] < end) bounds.push(schedule.addCivilDays(tzAnchor, bounds[bounds.length - 1], 1));
  }

  // capacity clamp: never plan more per country than it has unique addresses
  const caps = list.map((cc) => schedule.capacityOf(cc));
  const clamped = schedule.clampQuota(ws, caps, n);
  // rebuild using clamped quotas as the country weights so zone quotas sum to
  // the (possibly reduced) total
  const total = clamped.quota.reduce((a, b) => a + b, 0);
  const effWeights = clamped.quota.slice();
  const expect = Array(24).fill(0);
  const zones = buildZones({ countries: list, weights: effWeights, n: total, start, end, curve, tpl, anchored: hasCurve, fixedTz, anchorTz: tzAnchor, expect, burst });

  // cumulative country quota for O(log k) geo lookup
  const cum = [];
  let run = 0;
  for (const q of clamped.quota) { run += q; cum.push(run); }
  // bijection on [0, total): stride-coprime linear permutation
  const stride = util.coprimeStride(total || 1, 0x2f6b);
  const offset = total ? util.hash32('geo-off', 0x3311) % total : 0;

  const countryAt = (i) => {
    if (total <= 1) return 0;
    const p = (stride * (i % total) + offset) % total;
    // binary search the cumulative quota
    let lo = 0;
    let hi = cum.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (p < cum[mid]) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };

  // shell pools per country (template os weights ∩ country shells)
  const shellPools = new Map();
  const shellFor = (ccIdx, i) => {
    const cc = list[ccIdx];
    if ((tpl.kind || 'ctv') === 'mobile') return NO_SHELL;
    if (mobileSlot && mobileSlot(i)) return NO_SHELL;
    let pool = shellPools.get(ccIdx);
    if (pool === undefined) {
      const avail = schedule.shellsOf(cc);
      const pref = tpl && tpl.os && typeof tpl.os === 'object' ? tpl.os : null;
      let entries = [];
      if (pref && Object.keys(pref).length) {
        entries = avail.map((s) => [s, Math.max(0, Number(pref[s]) || 0)]).filter(([, w]) => w > 0);
      }
      if (!entries.length) entries = avail.map((s) => [s, 1]);
      pool = entries.map(([s, w]) => [SHELLS.indexOf(s), w]).filter(([si]) => si >= 0);
      shellPools.set(ccIdx, pool);
    }
    if (!pool.length) return NO_SHELL;
    let tw = 0;
    for (const [, w] of pool) tw += w;
    let hit = unit(i, 0x7a11) * tw;
    for (const [si, w] of pool) {
      hit -= w;
      if (hit < 0) return si;
    }
    return pool[pool.length - 1][0];
  };

  // per-civil-day bounds for the runner's perDay display (burst keeps none:
  // there is no civil span to chart)
  if (!bounds.length) bounds = [];

  // global cursor over the merged zone streams
  let cursor = 0;
  let lastEmitted = null; // last jittered timestamp of the previous block
  // per-country sequential counters: the SDK's enumerateAddress is a bijection
  // over [0, capacity(cc)), so each country must see 0,1,2,… — not the global
  // interleaved slot index — to keep its IPs unique
  const perCountry = new Array(list.length).fill(0);
  const bins = Array(24).fill(0);

  // binary min-heap over zone indices keyed by each zone's next timestamp, so
  // each emitted slot is O(log zones) instead of O(zones) — the difference
  // between ~1s and minutes at 100M slots with many zones
  const heap = [];
  const less = (a, b) => zones[a]._next < zones[b]._next;
  const swap = (i, j) => { const t = heap[i]; heap[i] = heap[j]; heap[j] = t; };
  const siftUp = (i) => {
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      swap(i, p);
      i = p;
    }
  };
  const siftDown = (i) => {
    for (;;) {
      const l = i * 2 + 1;
      const r = l + 1;
      let m = i;
      if (l < heap.length && less(heap[l], heap[m])) m = l;
      if (r < heap.length && less(heap[r], heap[m])) m = r;
      if (m === i) break;
      swap(i, m);
      i = m;
    }
  };
  const heapPush = (z) => {
    heap.push(z);
    siftUp(heap.length - 1);
  };
  const heapPop = () => {
    const top = heap[0];
    const lastE = heap.pop();
    if (heap.length) {
      heap[0] = lastE;
      siftDown(0);
    }
    return top;
  };
  for (let z = 0; z < zones.length; z++) if (zones[z]._next !== Infinity) heapPush(z);

  const block = (start, len) => {
    // on resume the runner seeks back to its cursor: emit (and discard) exactly
    // `start` slots through the same merge order, so the zone heap lands on the
    // right position (rare — only when a stopped task continues)
    if (start > cursor) {
      for (let s = cursor; s < start; s++) {
        if (!heap.length) break;
        const z = heapPop();
        take(zones[z]);
        if (zones[z]._next !== Infinity) heapPush(z);
        perCountry[countryAt(s)]++;
      }
      cursor = start;
    }
    const want = Math.max(0, Math.min(len, total - start));
    const at = new Float64Array(want);
    const geo = new Uint8Array(want);
    const shell = new Uint8Array(want);
    const uidx = new Uint32Array(want);
    // k-way merge via the heap: repeatedly take the smallest zone head
    for (let j = 0; j < want; j++) {
      const z = heapPop();
      const t = take(zones[z]);
      at[j] = t;
      if (zones[z]._next !== Infinity) heapPush(z);
      const gi = countryAt(start + j);
      geo[j] = gi;
      shell[j] = shellFor(gi, start + j);
      uidx[j] = perCountry[gi]++;
      cursor++;
    }
    // per-block noise: move a share of instants <= 60 s, bounded by a quarter
    // of the gap to each neighbour AND by the previous block's last value and
    // the next block's first raw value, so the merged timeline stays sorted
    const strength = Math.max(0, Math.min(1, Number(noise) || 0));
    if (strength > 0 && want) {
      const rng = util.rng([start, 0x6e21]);
      const after = heap.length ? zones[heap[0]]._next : Infinity;
      const last = end - 0.001;
      for (let i = 0; i < want; i++) {
        const s = at[i];
        const prev = i > 0 ? at[i - 1] : lastEmitted;
        const next = i < want - 1 ? at[i + 1] : after;
        let left = Math.max(base, s - 60000);
        let right = Math.min(last, s + 60000);
        if (prev != null) left = Math.max(left, s - (s - prev) / 4);
        if (next != null && next !== Infinity) right = Math.min(right, s + (next - s) / 4);
        if (rng() < strength) {
          if (s - left >= 1 && (right - s < 1 || rng() < 0.5)) at[i] = Math.max(left, s - (1 + rng() * (s - left - 1)));
          else if (right - s >= 1) at[i] = Math.min(right, s + (1 + rng() * (right - s - 1)));
        }
      }
      lastEmitted = at[want - 1];
    }
    for (let j = 0; j < want; j++) bins[schedule.hourAt(tzAnchor, at[j])] += 1;
    return { at, geo, shell, uidx };
  };

  return {
    n: total,
    requested: n,
    capped: clamped.capped,
    totalCap: clamped.totalCap,
    countries: list,
    weights: ws,
    quota: clamped.quota,
    tz: tzAnchor,
    startMs: base,
    endMs: end,
    days: burst ? 0 : bounds.length - 1,
    bounds,
    bins,
    expect: expect.map((v) => +v.toFixed(2)),
    // the span skeleton, so the runner can answer "how many are due by now"
    // without materializing a block (three parallel typed arrays per zone)
    zones,
    block,
    countryAt,
    shellFor,
    get cursor() { return cursor; },
  };
}

module.exports = { planStream, SHELLS, NO_SHELL };
