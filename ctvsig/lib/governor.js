'use strict';
/**
 * Global load governor — one process serves every task, so the SUM of the
 * tasks' concurrency settings and egress request rate (not any single task)
 * is what saturates the host or trips upstream CloudFront/WAF limits.
 *
 * Every dispatcher tick asks the governor for two gates:
 *   1. `limitFor(id, base, active, now)`: in-flight concurrency ceiling (fair
 *      floor + borrow across live runs, fresh-task ramp, and memory shedding);
 *   2. `tryAcquire(id, now)`: smooth global RPS token bucket + edge circuit
 *      breaker. Prevents catch-up/resume bursts and detects `x-cache: error`
 *      bursts early, pausing dispatch to drain the upstream window, probing
 *      for recovery, and applying AIMD rate recovery.
 */
const { CONFIG } = require('./config');

/** A run that has not ticked this long leaves the registry (idle ticks can
 * gap to 30 s; a finished task is forgotten explicitly anyway). */
const STALE_MS = 45000;
/** Heap/RSS probe cadence. */
const MEM_PROBE_MS = 2000;
/** Recovery needs the pressure gone for this long before stepping back down. */
const RECOVER_STABLE_MS = 8000;
/** A fresh task starts here (clamped to its own base), not at full base. */
const RAMP_START = 8;
/** Ramp doubling cadence. */
const RAMP_STEP_MS = 2000;
/** Shed thresholds for the V8 heap: heapUsed past these fractions of the
 * configured heap limit drops one level each (live-data growth -> shed). */
const SHED_HEAP = [0.97, 0.93, 0.88];
/** Shed thresholds for RSS against `CTVSIG_RSS_BUDGET` (the cgroup cap). */
const SHED_RSS = [0.97, 0.94, 0.9];
/** Levels: full speed, then 60%, 30%, 10% of the computed allowance. */
const LEVELS = [1, 0.6, 0.3, 0.1];

/** Sliding window (seconds) for edge-error ratio detection. */
const EDGE_WINDOW_SEC = 3;
const EDGE_MIN_SAMPLES = 12;
const EDGE_MIN_ERRORS = 5;
const EDGE_TRIP_RATIO = 0.3;
/** Immediate trip on consecutive edge errors (< 100 ms reaction). */
const EDGE_STREAK_TRIP = 5;
const EDGE_PROBE_OK_NEEDED = 2;
/** Fast confirmation probe interval once the first probe succeeds. */
const EDGE_CONFIRM_MS = 400;
/** Fast ramp back up to the learned safe cruise rate, then hold across 3
 * full 60 s upstream windows before gently exploring higher. */
const FAST_RAMP_STEP_MS = 5000;
const CRUISE_HOLD_MS = 180000;
const EXPLORE_STEP_MS = 60000;
const SEND_HISTORY_SEC = 65;

class Governor {
  constructor() {
    this._runs = new Map(); // id -> { base, active, ramp, rampAt, at }
    this._probeAt = 0;
    this._levelIdx = 0;
    this._recoverAt = 0;
    this._lastDetail = '';

    // smooth global RPS token bucket
    this._tokens = null;
    this._tokenAt = 0;
    this._sendBuckets = []; // [{ sec, count }]

    // edge circuit breaker + ceiling-aware cruise recovery
    this._edgeState = 'normal'; // 'normal' | 'cooling' | 'probing'
    this._coolUntil = 0;
    this._edgeProbeAt = 0;
    this._probeInFlight = false;
    this._probeOkStreak = 0;
    this._trips = 0;
    this._consecutiveTrips = 0;
    this._aimdRps = null;
    this._cruiseRps = null;
    this._cruiseReachedAt = 0;
    this._normalSince = 0;
    this._edgeErrStreak = 0;
    this._lastAimdAt = 0;
    this._outcomeBuckets = []; // [{ sec, total, edgeErr }]
  }

  _configuredRps() {
    const v = Number(CONFIG.maxGlobalRps);
    return Number.isFinite(v) && v > 0 ? Math.min(5000, v) : 0;
  }

  /** Effective global RPS ceiling (0 = unlimited):
   *  1) fast ramp from post-trip resume rate back to learned `_cruiseRps`;
   *  2) hold steady at `_cruiseRps` for `CRUISE_HOLD_MS` (3 x 60 s windows);
   *  3) gently explore upward every `EXPLORE_STEP_MS` until `target`. */
  _effectiveRps(now = Date.now()) {
    const target = this._configuredRps();
    if (!(target > 0)) return 0;
    if (this._aimdRps == null) return target;
    if (this._edgeState === 'normal') {
      const cruiseTarget = this._cruiseRps != null ? Math.min(target, this._cruiseRps) : target;
      while (this._aimdRps < cruiseTarget && now - this._lastAimdAt >= FAST_RAMP_STEP_MS) {
        const stepInc = Math.max(2, Math.ceil((cruiseTarget - this._aimdRps) / 2));
        this._lastAimdAt += FAST_RAMP_STEP_MS;
        this._aimdRps = Math.min(cruiseTarget, this._aimdRps + stepInc);
        if (this._aimdRps >= cruiseTarget) {
          this._cruiseReachedAt = this._lastAimdAt;
        }
      }
      if (this._aimdRps >= cruiseTarget && this._aimdRps < target) {
        if (!this._cruiseReachedAt) this._cruiseReachedAt = this._lastAimdAt || now;
        const nextExploreAt = this._lastAimdAt < this._cruiseReachedAt + CRUISE_HOLD_MS
          ? this._cruiseReachedAt + CRUISE_HOLD_MS
          : this._lastAimdAt + EXPLORE_STEP_MS;
        if (now >= nextExploreAt) {
          const steps = 1 + Math.floor((now - nextExploreAt) / EXPLORE_STEP_MS);
          const stepInc = Math.max(2, Math.min(6, Math.round(target * 0.05)));
          this._aimdRps = Math.min(target, this._aimdRps + steps * stepInc);
          this._cruiseRps = this._aimdRps;
          this._lastAimdAt = nextExploreAt + (steps - 1) * EXPLORE_STEP_MS;
          if (this._aimdRps >= target) {
            this._aimdRps = null;
            this._cruiseRps = null;
            this._cruiseReachedAt = 0;
            this._consecutiveTrips = 0;
          }
        }
      } else if (this._aimdRps >= target) {
        this._aimdRps = null;
        this._cruiseRps = null;
        this._cruiseReachedAt = 0;
        this._consecutiveTrips = 0;
      }
    }
    return this._aimdRps != null ? Math.min(target, this._aimdRps) : target;
  }

  /** Dynamically update the configured global RPS ceiling without restarting
   * running tasks (0 = disable RPS cap). */
  setMaxRps(rps, now = Date.now()) {
    const v = Number(rps);
    if (!Number.isFinite(v) || v < 0 || v > 5000) {
      throw new RangeError('全局 RPS 上限必须是 0–5000 的数值');
    }
    const clean = Math.round(v * 10) / 10;
    CONFIG.maxGlobalRps = clean;
    this._aimdRps = null;
    this._cruiseRps = null;
    this._cruiseReachedAt = 0;
    this._consecutiveTrips = 0;
    if (clean === 0) {
      this._tokens = null;
      this._tokenAt = now;
    } else {
      const cap = this._bucketCap(clean);
      if (this._tokens != null) this._tokens = Math.min(this._tokens, cap);
    }
    return clean;
  }

  _bucketCap(rps) {
    return Math.max(1, Math.min(12, Math.ceil(rps * 0.1)));
  }

  _tallySend(now) {
    if (this._normalSince === 0 && this._edgeState === 'normal') this._normalSince = now;
    const sec = Math.floor(now / 1000);
    const tail = this._sendBuckets[this._sendBuckets.length - 1];
    if (tail && tail.sec === sec) tail.count++;
    else this._sendBuckets.push({ sec, count: 1 });
    while (this._sendBuckets.length && this._sendBuckets[0].sec < sec - SEND_HISTORY_SEC) {
      this._sendBuckets.shift();
    }
  }

  _recentAvgRps(now, windowSec) {
    const curSec = Math.floor(now / 1000);
    const minSec = curSec - windowSec;
    let sum = 0;
    for (const b of this._sendBuckets) {
      if (b.sec >= minSec && b.sec <= curSec) sum += b.count;
    }
    if (!sum) return 0;
    return sum / Math.max(1, windowSec);
  }

  _actualRps(now) {
    const curSec = Math.floor(now / 1000);
    // sum the previous 3 complete seconds (plus partial current second when
    // elapsed) so the reading stays smooth without lagging 10 s behind stops
    let sum = 0;
    const minSec = curSec - 3;
    for (const b of this._sendBuckets) {
      if (b.sec >= minSec && b.sec < curSec) sum += b.count;
    }
    const cur = this._sendBuckets.find((b) => b.sec === curSec);
    const frac = Math.max(0.25, (now % 1000) / 1000);
    if (cur) return Math.round((sum + cur.count) / (3 + frac));
    return Math.round(sum / 3);
  }

  /**
   * Request permission to dispatch one slot right now.
   * Returns `{ ok: true, waitMs: 0, probe?: boolean }` or
   * `{ ok: false, waitMs: number, reason: 'edge-cooling' | 'edge-probing' | 'rps-limit' }`.
   */
  tryAcquire(id, now = Date.now()) {
    void id;
    const cooldownMs = Math.max(0, Number(CONFIG.edgeCooldownMs) || 0);
    if (cooldownMs > 0) {
      if (this._edgeState === 'cooling') {
        if (now < this._coolUntil) {
          return {
            ok: false,
            waitMs: Math.max(20, Math.min(1000, this._coolUntil - now)),
            reason: 'edge-cooling',
          };
        }
        this._edgeState = 'probing';
        this._edgeProbeAt = 0;
        this._probeInFlight = false;
        this._probeOkStreak = 0;
      }
      if (this._edgeState === 'probing') {
        if (this._probeInFlight && now - this._edgeProbeAt > 30000) {
          this._probeInFlight = false;
        }
        const baseProbeMs = Math.max(100, Number(CONFIG.edgeProbeMs) || 2000);
        const probeMs = this._probeOkStreak > 0 ? Math.min(baseProbeMs, EDGE_CONFIRM_MS) : baseProbeMs;
        if (this._probeInFlight || (this._edgeProbeAt > 0 && now - this._edgeProbeAt < probeMs)) {
          const waitMs = this._probeInFlight
            ? 250
            : Math.max(20, Math.min(1000, (this._edgeProbeAt + probeMs) - now));
          return { ok: false, waitMs, reason: 'edge-probing' };
        }
        this._probeInFlight = true;
        this._edgeProbeAt = now;
        this._tallySend(now);
        return { ok: true, waitMs: 0, probe: true };
      }
    }

    const rps = this._effectiveRps(now);
    if (!(rps > 0)) {
      this._tallySend(now);
      return { ok: true, waitMs: 0 };
    }
    const cap = this._bucketCap(rps);
    if (this._tokens == null) {
      this._tokens = Math.min(cap, 2);
      this._tokenAt = now;
    } else if (now > this._tokenAt) {
      this._tokens = Math.min(cap, this._tokens + ((now - this._tokenAt) * rps) / 1000);
      this._tokenAt = now;
    }
    if (this._tokens >= 1) {
      this._tokens -= 1;
      this._tallySend(now);
      return { ok: true, waitMs: 0 };
    }
    const waitMs = Math.max(5, Math.min(1000, Math.ceil(((1 - this._tokens) * 1000) / rps)));
    return { ok: false, waitMs, reason: 'rps-limit' };
  }

  /** Report a completed signal exchange so the edge breaker can pause on
   * `x-cache: error` bursts, probe recovery, and steer AIMD speed. */
  recordOutcome(out, now = Date.now()) {
    const cooldownMs = Math.max(0, Number(CONFIG.edgeCooldownMs) || 0);
    if (!(cooldownMs > 0)) return;
    const isEdgeErr = Boolean(
      out && (
        out.cacheState === 'error'
        || (out.edge && !out.ok && (out.httpStatus === 0 || out.httpStatus >= 500 || out.httpStatus === 429))
      ),
    );

    if (this._edgeState === 'probing') {
      this._probeInFlight = false;
      if (isEdgeErr) {
        this._probeOkStreak = 0;
        return;
      }
      this._probeOkStreak++;
      if (this._probeOkStreak >= EDGE_PROBE_OK_NEEDED) {
        this._edgeState = 'normal';
        this._normalSince = now;
        this._edgeErrStreak = 0;
        this._tokens = 1;
        this._tokenAt = now;
        this._lastAimdAt = now;
        this._outcomeBuckets = [];
        this._cruiseReachedAt = (this._aimdRps != null && this._cruiseRps != null && this._aimdRps >= this._cruiseRps) ? now : 0;
        const target = this._configuredRps();
        console.warn(
          `[governor] ${new Date(now).toISOString()} edge circuit closed: probing ok -> resuming${
            target > 0 && this._aimdRps != null ? ` at ${this._aimdRps} rps (cruise ${this._cruiseRps || target} rps)` : ''
          }`,
        );
      }
      return;
    }

    if (this._edgeState === 'cooling') return;

    this._edgeErrStreak = isEdgeErr ? this._edgeErrStreak + 1 : 0;
    const sec = Math.floor(now / 1000);
    const tail = this._outcomeBuckets[this._outcomeBuckets.length - 1];
    if (tail && tail.sec === sec) {
      tail.total++;
      if (isEdgeErr) tail.edgeErr++;
    } else {
      this._outcomeBuckets.push({ sec, total: 1, edgeErr: isEdgeErr ? 1 : 0 });
    }
    const minSec = sec - (EDGE_WINDOW_SEC - 1);
    while (this._outcomeBuckets.length && this._outcomeBuckets[0].sec < minSec) {
      this._outcomeBuckets.shift();
    }

    let total = 0;
    let edgeErr = 0;
    for (const b of this._outcomeBuckets) {
      total += b.total;
      edgeErr += b.edgeErr;
    }
    const streakTrip = this._edgeErrStreak >= EDGE_STREAK_TRIP;
    const ratioTrip = total >= EDGE_MIN_SAMPLES && edgeErr >= EDGE_MIN_ERRORS && edgeErr / total >= EDGE_TRIP_RATIO;
    if (streakTrip || ratioTrip) {
      const streak = this._edgeErrStreak;
      this._trips++;
      this._consecutiveTrips++;
      // Keep a fixed short quiet drain period; fast probing discovers exact
      // upstream unblock time instead of compounding blind 51s waits.
      const coolMs = cooldownMs;
      this._edgeState = 'cooling';
      this._coolUntil = now + coolMs;
      this._probeInFlight = false;
      this._probeOkStreak = 0;
      this._outcomeBuckets = [];
      this._edgeErrStreak = 0;
      const target = this._configuredRps();
      if (target > 0) {
        const cur = this._aimdRps != null ? Math.min(target, this._aimdRps) : target;
        const activeSec = this._normalSince > 0 ? Math.min(60, Math.floor((now - this._normalSince) / 1000)) : 0;
        const obsRps = activeSec >= 20 ? this._recentAvgRps(now, activeSec) : 0;
        const tripRef = obsRps > 0 ? Math.min(cur, obsRps) : cur;
        const floor = target >= 10 ? 10 : 1;
        this._cruiseRps = Math.max(floor, Math.round(tripRef * 0.88));
        this._aimdRps = Math.max(floor, Math.round(this._cruiseRps * 0.85));
        this._cruiseReachedAt = 0;
        this._lastAimdAt = now;
      }
      console.warn(
        `[governor] ${new Date(now).toISOString()} edge circuit open (${edgeErr}/${total} in ${EDGE_WINDOW_SEC}s, streak ${streak}): cooling ${Math.round(coolMs / 1000)}s${
          this._cruiseRps != null ? `, cruise ${this._cruiseRps} rps (resume ${this._aimdRps} rps)` : ''
        }`,
      );
    }
  }

  /**
   * The dispatch ceiling for one run right now. `base` is the task's own
   * concurrency setting, `active` its current in-flight count, both reported
   * by the dispatcher on every tick. One process-wide budget is shared across
   * live runs (default 1000) so a single task can run at 500+ concurrency.
   */
  limitFor(id, base, active, now = Date.now()) {
    this._probe(now);
    // capacity the other live runs are actually holding right now
    let others = 0;
    let live = 0;
    for (const [k, r] of this._runs) {
      if (now - r.at > STALE_MS) {
        this._runs.delete(k);
        continue;
      }
      if (k !== id) {
        others += r.active;
        live++;
      }
    }
    // ramp: a fresh task starts small and doubles every step while it runs
    const prev = this._runs.get(id);
    let ramp;
    let rampAt;
    if (!prev) {
      ramp = Math.min(base, RAMP_START);
      rampAt = now;
    } else if (prev.ramp < base && now - prev.rampAt >= RAMP_STEP_MS) {
      ramp = Math.min(base, prev.ramp * 2);
      rampAt = now;
    } else {
      ramp = prev.ramp;
      rampAt = prev.rampAt;
    }
    // fair floor for every live run (this one included), then borrow: unused
    // capacity of the others is mine on top of the floor
    const share = Math.max(1, Math.floor(CONFIG.maxGlobalInflight / (live + 1)));
    const borrow = Math.max(1, CONFIG.maxGlobalInflight - others);
    const allowance = Math.max(1, Math.floor(
      Math.min(base, ramp, Math.max(share, borrow)) * LEVELS[this._levelIdx],
    ));
    this._runs.set(id, { base, active, ramp, rampAt, at: now, limit: allowance });
    return allowance;
  }

  /** A finished/stopped run stops holding a share immediately. */
  forget(id) {
    this._runs.delete(id);
  }

  /** Heap + RSS probe, throttled; sheds a level at once, recovers gradually. */
  _probe(now) {
    if (now - this._probeAt < MEM_PROBE_MS) return;
    this._probeAt = now;
    let heapRatio = 0;
    let rssRatio = 0;
    try {
      const v8 = require('v8');
      const hs = v8.getHeapStatistics();
      const mu = process.memoryUsage();
      heapRatio = mu.heapUsed / (hs.heap_size_limit || 1);
      if (CONFIG.rssBudgetBytes > 0) rssRatio = mu.rss / CONFIG.rssBudgetBytes;
    } catch {
      return; // no v8 stats: run at full level rather than guess
    }
    const ratio = Math.max(heapRatio, rssRatio);
    const target = Math.max(
      this._levelFor(heapRatio, SHED_HEAP),
      CONFIG.rssBudgetBytes > 0 ? this._levelFor(rssRatio, SHED_RSS) : 0,
    ); // 0 = full speed
    if (target > this._levelIdx) {
      this._levelIdx = target;
      this._recoverAt = 0;
      this._log(now, ratio, heapRatio, rssRatio, 'shedding');
    } else if (target < this._levelIdx) {
      // recovery needs the pressure to stay gone for a few probes: a churny
      // steady state would otherwise oscillate the level (and the journal)
      // every couple of seconds
      if (!this._recoverAt) this._recoverAt = now;
      if (now - this._recoverAt >= RECOVER_STABLE_MS) {
        this._recoverAt = now;
        this._levelIdx--;
        this._log(now, ratio, heapRatio, rssRatio, 'recovering');
      }
    } else {
      this._recoverAt = 0;
    }
  }

  /** Pure: the shed level for a ratio against a descending threshold list.
   * 0 = full speed, then one level per threshold exceeded (60%, 30%, 10%). */
  _levelFor(ratio, thresholds = SHED_HEAP) {
    return thresholds.reduce((n, t) => n + (ratio > t ? 1 : 0), 0);
  }

  _log(now, ratio, heapRatio, rssRatio, what) {
    const pct = (r) => `${Math.round(r * 100)}%`;
    const detail = `heap ${pct(heapRatio)}${CONFIG.rssBudgetBytes > 0 ? ` rss ${pct(rssRatio)}` : ''} -> level ${LEVELS[this._levelIdx]}`;
    if (what !== 'watching' || detail !== this._lastDetail) {
      this._lastDetail = detail;
      console.warn(`[governor] ${new Date(now).toISOString()} ${what}: ${detail}`);
    }
  }

  /** Facts for the panel: current shed level, global budget/RPS usage, and
   * edge circuit-breaker state. */
  snapshot(now = Date.now()) {
    let inflight = 0;
    let runs = 0;
    const tasks = [];
    for (const [id, r] of this._runs) {
      if (now - r.at > STALE_MS) {
        this._runs.delete(id);
        continue;
      }
      inflight += r.active;
      runs++;
      tasks.push({
        id,
        active: r.active,
        limit: r.limit != null ? r.limit : null,
        base: r.base,
        ramp: r.ramp,
        at: r.at,
      });
    }
    tasks.sort((a, b) => b.active - a.active || String(a.id).localeCompare(String(b.id)));
    let heapRatio = null;
    let rssRatio = null;
    let mem = null;
    try {
      const v8 = require('v8');
      const hs = v8.getHeapStatistics();
      const mu = process.memoryUsage();
      heapRatio = mu.heapUsed / (hs.heap_size_limit || 1);
      if (CONFIG.rssBudgetBytes > 0) rssRatio = mu.rss / CONFIG.rssBudgetBytes;
      const mb = (b) => Math.round(b / 1048576);
      mem = {
        rss: mb(mu.rss),
        heapUsed: mb(mu.heapUsed),
        heapCommitted: mb(hs.total_heap_size),
        external: mb(mu.external),
        arrayBuffers: mb(mu.arrayBuffers || 0),
      };
    } catch {
      /* detail only */
    }
    const curSec = Math.floor(now / 1000);
    const minSec = curSec - (EDGE_WINDOW_SEC - 1);
    let outTot = 0;
    let outErr = 0;
    for (const b of this._outcomeBuckets) {
      if (b.sec >= minSec) {
        outTot += b.total;
        outErr += b.edgeErr;
      }
    }
    const rpsTarget = this._configuredRps();
    const rpsLimit = this._effectiveRps(now);
    return {
      level: LEVELS[this._levelIdx],
      levelPct: Math.round(LEVELS[this._levelIdx] * 100),
      inflight,
      budget: CONFIG.maxGlobalInflight,
      rpsTarget,
      rpsLimit,
      rpsCruise: this._cruiseRps,
      rpsActual: this._actualRps(now),
      edgeState: this._edgeState,
      edgeCoolRemainingMs: this._edgeState === 'cooling' ? Math.max(0, this._coolUntil - now) : 0,
      edgeTrips: this._trips,
      edgeErrRate: outTot > 0 ? +(outErr / outTot).toFixed(3) : 0,
      runs,
      tasks,
      heapRatio: heapRatio == null ? null : +heapRatio.toFixed(3),
      rssRatio: rssRatio == null ? null : +rssRatio.toFixed(3),
      mem,
    };
  }
}

/** The process-wide instance every Run shares (one budget per service). */
const shared = new Governor();

module.exports = { Governor, shared, LEVELS, SHED_HEAP, SHED_RSS, RAMP_START, RAMP_STEP_MS };
