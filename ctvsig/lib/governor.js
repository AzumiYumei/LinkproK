'use strict';
/**
 * Global load governor — one process serves every task, so the SUM of the
 * tasks' concurrency settings (not any single task) is what can saturate the
 * box. Every dispatcher tick asks the governor for its ceiling instead of
 * trusting its own `def.concurrency`:
 *
 *   - one process-wide in-flight budget is shared by the live runs: each gets
 *     a fair floor (budget / live runs) and may borrow whatever the others
 *     are not using, so capacity flows to whoever has due slots — a night-
 *     curve task idles and its share flows to a peaking one automatically;
 *   - a fresh task ramps up (starts at `RAMP_START`, doubles every step)
 *     instead of injecting its full concurrency in one burst;
 *   - when the heap or RSS runs toward the service memory cap, every task's
 *     ceiling is scaled down (60% -> 30% -> 10%) and recovers one level per
 *     probe, so the process sheds load BEFORE the OOM kill, not after it.
 *
 * The governor never blocks a send directly — it only shapes the ceiling each
 * dispatcher already obeys, so retries, make-ups and edge re-announces all
 * share the same budget naturally.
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
 * configured heap limit drops one level each (live-data growth -> shed).
 * Kept near the heap limit: V8 normally lets old space sit around 75-80%
 * between major GCs, and shedding on that sawtooth throttled healthy runs
 * (60% -> 100% -> 60% every few seconds) instead of protecting against a real
 * OOM. RSS against the cgroup budget is the primary safety line below. */
const SHED_HEAP = [0.97, 0.93, 0.88];
/** Shed thresholds for RSS against `CTVSIG_RSS_BUDGET` (the cgroup cap):
 * normal committed heap churn fills part of the box, so RSS sheds only near
 * the cgroup kill line; the heap thresholds catch live-data growth near the
 * V8 heap limit. */
const SHED_RSS = [0.97, 0.94, 0.9];
/** Levels: full speed, then 60%, 30%, 10% of the computed allowance. */
const LEVELS = [1, 0.6, 0.3, 0.1];

class Governor {
  constructor() {
    this._runs = new Map(); // id -> { base, active, ramp, rampAt, at }
    this._probeAt = 0;
    this._levelIdx = 0;
    this._recoverAt = 0;
    this._lastDetail = '';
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

  /** Facts for the panel: current shed level and the global budget usage,
   * including the per-run active/ceiling numbers the monitor lists. */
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
    return {
      level: LEVELS[this._levelIdx],
      levelPct: Math.round(LEVELS[this._levelIdx] * 100),
      inflight,
      budget: CONFIG.maxGlobalInflight,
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
