'use strict';
/**
 * Run director: turns a task definition into a paced signal stream.
 *
 * A task has a template, a slot count, a civil-day span and a curve policy:
 * which countries, which clock curve (a saved/preset node list or the
 * built-in local-hours shape), anchor timezone, noise, record mode, per-task
 * persist cap. Slots live in flat typed arrays — one timestamp, country
 * index, state byte and retry counter per slot — so a multi-million-slot task
 * costs ~12 bytes per slot instead of a heap object per slot and stays inside
 * the service memory cap.
 *
 * The timestamp table comes from `schedule.planTask`: the count is spread
 * over civil days of the anchor timezone starting at creation, densified by
 * the curve at each household zone's own wall clock. The table is sorted, so
 * the dispatcher walks it with a single cursor and never rescans millions of
 * slots. Each signal mints its identity at send time and lets it go when the
 * exchange ends, so memory and disk stay flat no matter how many slots a task
 * holds — and with `recordMode: 'fail'`/`'none'` and the per-task persist cap
 * the disk cost drops further.
 *
 * Event throttling: the panel stream is what "floods" on a big task, so
 * `progress` and per-signal events are batched — a task of two million slots
 * emits on the order of a few events per second, not one per signal. Both the
 * workers and the panel stay responsive that way.
 *
 * Several tasks may run at the same time; each Run owns its cursor, timers
 * and abort controller, and reports its own progress.
 */
const { sendSignal } = require('./sender');
const schedule = require('./schedule');

const PENDING = 0;
const RUNNING = 1;
const RETRY = 2;
const DONE = 3;

/** A task record restored from disk cannot resume; a state that was live when
 * the service stopped comes back as `interrupted` so its rows stay viewable. */
const LIVE_STATES = new Set(['pending', 'running', 'stopping']);
const reviveState = (state) => (LIVE_STATES.has(state) ? 'interrupted' : state);

const PROGRESS_MS = 400; // aggregate progress events harder than this
const SLOT_BATCH_MS = 500; // stream batches, not one event per signal
const SLOT_BATCH_MAX = 30; // newest items kept per batch
const IDLE_MS = 60 * 1000; // repeat an idle notice at most this often

let seq = 0;

class Run {
  constructor({ def, template, identities, ledger, onEvent }) {
    this.id = `run_${Date.now().toString(36)}_${(seq++).toString(36)}`;
    this.def = def;
    this.tpl = template;
    this.identities = identities;
    this.ledger = ledger;
    this.onEvent = onEvent || (() => {});
    this.abort = new AbortController();
    this.startedAt = new Date().toISOString();
    this.endedAt = null;
    // slot table: parallel typed arrays, built by prepare()
    this._at = null;
    this._geoIdx = null;
    this._state = null;
    this._retries = null;
    this._countries = [];
    this._count = 0;
    this._maxRetries = 1;
    this._retryList = [];
    this.stats = { total: 0, done: 0, sent: 0, failed: 0, error: 0, skipped: 0, recorded: 0 };
    this.state = 'pending';
    this._sleeping = [];
    this._pending = 0;
    // in-flight slot indices live on the instance so a loop generation
    // resumed after a stop still counts pre-stop signals against the
    // concurrency limit; the cursor survives the seam too, so a resumed loop
    // does not rescan millions of already-dispatched slots
    this._active = new Set();
    this._cursor = 0;
    // planned vs actual distribution over local hours [0..23] (the households'
    // own clocks) — the same basis the ledger tallies, so plan and actual
    // are directly comparable on the 24-hour chart
    this.planBins = Array(24).fill(0);
    this.actualBins = Array(24).fill(0);
    this._rangeStart = 0;
    this._rangeEnd = 0;
    this._instant = false;
    this._tz = null;
    this._perDay = [];
    this.nextAt = null;
    this.recordMode = ['all', 'fail', 'none'].includes(this.def.recordMode) ? this.def.recordMode : 'all';
    this.taskRows = Math.max(0, Math.floor(Number(this.def.taskRows) || 0));
    // event throttling state
    this._lastProgress = 0;
    this._slotQueue = [];
    this._lastBatch = 0;
    this._batchTimer = null;
    this._lastIdleAt = 0;
    this._lastIdleNext = null;
  }

  /**
   * Build the slot table. Nothing is minted yet — a slot only carries the
   * country it must egress from and the moment it matures. The identity is
   * made inside `_fire`, so memory and disk stay flat no matter how many slots
   * a task holds.
   *
   *   - `curve.mode === 'custom'`/`'preset'` with nodes: clock curve sampled
   *     at each zone's local time, anchored to the curve's own timezone (or
   *     the country's primary zone);
   *   - otherwise the built-in local-hours shape of the task's countries;
   *   - `def.days` is the civil-day span; `<= 0` means "fire as fast as
   *     concurrency allows" (burst, for probes and tests);
   *   - `def.noise` (0..1) moves a share of timestamps <= 60 s, bounded by
   *     neighbours — the plan is still the plan, just not identical to the
   *     next task's.
   */
  prepare() {
    const { count, geoMode, retries, days } = this.def;
    const cc = !geoMode || geoMode === 'all' ? null : String(geoMode).toUpperCase();
    const countries = cc ? [cc] : [null];
    const n = Math.max(0, Math.floor(Number(count) || 0));
    const base = Date.now() + 1500;
    this._countries = countries;
    this._count = n;
    this._maxRetries = Math.max(0, Math.min(255, Math.floor(retries ?? 1)));
    this._retryList = [];
    const geoIdx = new Uint16Array(n);
    const state = new Uint8Array(n);
    const tries = new Uint8Array(n);
    const defDays = Math.max(0, Math.floor(Number(days) || 0));

    let plan;
    if (defDays <= 0) {
      plan = {
        at: new Float64Array(n).fill(base),
        bins: Array(24).fill(0),
        instant: true,
        startMs: base,
        endMs: base,
        tz: null,
        days: 0,
        perDay: [],
      };
    } else {
      const curve = this.def.curve || {};
      const nodes = Array.isArray(curve.nodes) && curve.nodes.length >= 2 ? curve.nodes : null;
      const mode = nodes && (curve.mode === 'custom' || curve.mode === 'preset') ? curve.mode : 'local';
      plan = schedule.planTask({
        countries,
        count: n,
        days: defDays,
        baseMs: base,
        curve: mode === 'local' ? { mode: 'local' } : { mode, tz: curve.tz || null, nodes },
        noise: Math.max(0, Math.min(1, Number(this.def.noise) || 0)),
      });
    }
    const at = plan.at;
    this.planBins = plan.bins;
    this._instant = plan.instant;
    this._rangeStart = plan.startMs;
    this._rangeEnd = plan.endMs;
    this._tz = plan.tz;
    this._perDay = plan.perDay;
    this.nextAt = plan.instant ? null : base;
    for (let i = 0; i < n; i++) geoIdx[i] = i % countries.length;
    this._at = at;
    this._geoIdx = geoIdx;
    this._state = state;
    this._retries = tries;
    this.stats.total = n;
    this._pending = n;
    return this;
  }

  snapshot() {
    const done = this.stats.done + this.stats.skipped;
    return {
      id: this.id,
      name: this.def.name || null,
      templateId: this.tpl.id,
      templateName: this.tpl.name,
      state: this.state,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      def: this.def,
      curve: this.def.curve || { mode: 'local' },
      stats: { ...this.stats },
      pending: this._pending,
      planBins: this.planBins.slice(),
      actualBins: this.actualBins.slice(),
      rangeStart: this._rangeStart ? new Date(this._rangeStart).toISOString() : null,
      rangeEnd: this._rangeEnd ? new Date(this._rangeEnd).toISOString() : null,
      tz: this._tz,
      days: this._perDay.length,
      perDay: this._perDay.map((d) => ({ start: new Date(d.start).toISOString(), end: new Date(d.end).toISOString(), count: d.count })),
      instant: this._instant,
      progress: this.stats.total ? +(done / this.stats.total * 100).toFixed(2) : 0,
      nextAt: this.state === 'running' ? this.nextAt : null,
      // a stopped task keeps its slot table, so it can continue from where it
      // stopped; a released (finished) one cannot
      resumable: this.canResume(),
    };
  }

  /** Request a stop. Idempotent for a task that is not live: a second call
   * can never flip a stopped or finished task back to `stopping`. */
  stop() {
    if (this.state !== 'running' && this.state !== 'pending') return false;
    this.state = 'stopping';
    this.abort.abort();
    for (const r of this._sleeping.splice(0)) r('aborted');
    this._flushSlots(true);
    return true;
  }

  /** Can this task continue from where it stopped? A stopped task keeps its
   * slot table (only a fully drained one releases it), so the remaining slots
   * — parked retries and undispatched ones — can be re-dispatched as-is. */
  canResume() {
    return this.state === 'stopped' && Boolean(this._at) && this._pending > 0;
  }

  /** Continue a stopped task: re-arm the abort controller and let `run()`
   * walk on. Done slots are skipped, parked retries and pending slots fire on
   * their planned (or past-due) times. The caller must re-enter `run()`. */
  resume() {
    if (!this.canResume()) return false;
    this.abort = new AbortController();
    this.endedAt = null;
    this._lastIdleNext = null;
    this.state = 'running';
    return true;
  }

  _event(type, payload) {
    try {
      this.onEvent({ type, run: this.id, ...payload });
    } catch {
      /* a broken listener must not kill the task */
    }
  }

  /** Aggregate progress: one event per PROGRESS_MS at most (terminal calls
   * pass `force` so a finish or error is never delayed). */
  _progress(force = false) {
    const now = Date.now();
    if (!force && now - this._lastProgress < PROGRESS_MS) return;
    this._lastProgress = now;
    this._event('progress', { stats: { ...this.stats }, pending: this._pending });
  }

  /** Queue a signal row for the next stream batch (never one event per row). */
  _pushSlot(item) {
    this._slotQueue.push(item);
    if (this._slotQueue.length > SLOT_BATCH_MAX) this._slotQueue.splice(0, this._slotQueue.length - SLOT_BATCH_MAX);
    if (this._batchTimer) return;
    const wait = Math.max(0, SLOT_BATCH_MS - (Date.now() - this._lastBatch));
    this._batchTimer = setTimeout(() => {
      this._batchTimer = null;
      this._flushSlots(false);
    }, wait);
    /* the timer is a plain one: the panel stream is cosmetic and a batch
       arriving a little late (or spliced away by shutdown) is fine */
  }

  _flushSlots(force) {
    if (this._batchTimer) {
      clearTimeout(this._batchTimer);
      this._batchTimer = null;
    }
    if (!this._slotQueue.length) return;
    if (!force && Date.now() - this._lastBatch < SLOT_BATCH_MS - 50) return;
    this._lastBatch = Date.now();
    const items = this._slotQueue.splice(0);
    this._event('slots', { items });
  }

  _wait(ms) {
    return new Promise((resolve) => {
      if (this.abort.signal.aborted) return resolve('aborted');
      const t = setTimeout(() => {
        // guard: a stale timer from a previous (stopped) loop generation must
        // not remove a newer resolver — indexOf(-1) would splice the wrong one
        const k = this._sleeping.indexOf(resolve);
        if (k >= 0) this._sleeping.splice(k, 1);
        resolve('timeout');
      }, ms);
      this._sleeping.push(resolve);
    });
  }

  async _fire(i) {
    const geo = this._countries[this._geoIdx[i]];
    // mint here, not in prepare(): the identity matches the slot's country.
    // It is not stored on the slot — the signal carries it, then it goes.
    const identity = this.identities.mint({ geo, kind: this.tpl.kind || 'ctv' });
    // household's clock at departure, for the actual-hour histogram
    const localHour = schedule.localHourOf(identity.tz);
    let out;
    try {
      out = await sendSignal({
        tpl: this.tpl,
        identity,
        timeout: this.def.timeout || 25000,
      });
    } catch (err) {
      out = { ok: false, status: 'error', httpStatus: 0, ms: 0, body: '', problems: [err.message], request: null };
    }

    // actual histogram over the household's own clock
    this.actualBins[localHour]++;

    // recording policy:
    //   'all'  → every row to disk (up to the task's own cap);
    //   'fail' → only failures/errors to disk;
    //   'none' → nothing to disk.
    // In every mode the row is tallied in memory, so the session's stats,
    // recent list and live feed stay complete; rows below the mode's bar are
    // marked `persisted:false` and vanish on restart. `taskRows` caps how many
    // rows this one task may persist, so a runaway batch cannot fill the disk.
    const toDisk = this.recordMode === 'all' || (this.recordMode === 'fail' && !out.ok);
    const rec = this.ledger.add({
      run: this.id,
      template: this.tpl.id,
      templateName: this.tpl.name,
      identity: identity.id,
      geo: identity.geo,
      ip: identity.ip,
      ipSource: identity.ip_source,
      status: out.status,
      httpStatus: out.httpStatus,
      ms: out.ms,
      ok: out.ok,
      problems: out.problems,
      body: out.body,
      request: out.request,
      label: identity.label,
      error: out.status === 'error' ? out.problems.join('; ') : null,
      tz: identity.tz || null,
      localHour,
    }, { persist: toDisk, taskRows: this.taskRows });
    if (rec.persisted !== false) this.stats.recorded++;

    this.stats[out.ok ? 'sent' : out.status === 'failed' ? 'failed' : 'error']++;
    // the event carries only what the stream view shows; the full row lives in
    // the ledger (fetched per task), so a slow viewer never receives bodies
    this._pushSlot({
      slot: i,
      at: Date.now(),
      status: out.status,
      httpStatus: out.httpStatus,
      ms: out.ms,
      geo: identity.geo,
      label: identity.label,
      problems: out.problems,
      localHour,
    });

    if (!out.ok && this._retries[i] < this._maxRetries) {
      this._retries[i]++;
      this._at[i] = Date.now() + 400;
      return 'retry';
    }
    return 'done';
  }

  /** Main loop: one dispatcher, parked on a timer until the next slot matures.
   * `run()` keeps its own abort controller, so a loop parked by `stop()` exits
   * even if `resume()` has already armed the next one. The in-flight set
   * (`_active`) lives on the instance: a resumed loop still counts pre-stop
   * signals against the concurrency cap, and only PENDING slots dispatch, so
   * no slot ever fires twice. */
  async run() {
    const controller = this.abort;
    this.state = 'running';
    this._event('start', { total: this.stats.total, snapshot: this.snapshot() });
    const limit = Math.max(1, Math.min(this.def.concurrency || 16, 400));
    const active = this._active; // instance-level: survives the stop/resume seam
    const at = this._at;
    const st = this._state;
    const n = this._count;
    const retryList = this._retryList;
    // the table is non-decreasing, so one cursor drives dispatch: every slot
    // at or before `cursor` is out of the main path (running, done or parked
    // in the retry list), everything after it is still pending in order.
    // The cursor lives on the instance, so a resumed loop does not rescan
    // already-dispatched slots.
    let cursor = this._cursor;

    const launch = (i, fromRetry) => {
      active.add(i);
      this._fire(i)
        .then((outcome) => {
          if (outcome === 'retry') {
            st[i] = RETRY;
            if (!fromRetry) retryList.push(i);
          } else {
            st[i] = DONE;
            this.stats.done++;
            this._pending--;
          }
        })
        .catch(() => {
          st[i] = DONE;
          this.stats.done++;
          this.stats.error++;
          this._pending--;
        })
        .finally(() => {
          active.delete(i);
          this._progress();
        });
    };

    const loop = async () => {
      for (;;) {
        if (controller.signal.aborted) return;
        const now = Date.now();
        // parked slots first — they are few and their time has usually passed
        for (let k = 0; k < retryList.length; k++) {
          const i = retryList[k];
          if (st[i] !== RETRY || at[i] > now) continue;
          if (active.size >= limit) break;
          st[i] = RUNNING;
          launch(i, true);
        }
        // then the ordered table; the first future slot ends the pass
        while (cursor < n && active.size < limit && at[cursor] <= now) {
          if (st[cursor] === PENDING) {
            st[cursor] = RUNNING;
            launch(cursor, false);
          }
          cursor++;
        }
        // drop finished retries so the parked list stays small
        let w = 0;
        for (let k = 0; k < retryList.length; k++) {
          const i = retryList[k];
          if (st[i] !== DONE) retryList[w++] = i;
        }
        retryList.length = w;
        this._cursor = cursor; // saved for a possible resume
        if (!this._pending && active.size === 0) return;
        let next = cursor < n ? at[cursor] : Infinity;
        for (const i of retryList) if (at[i] < next) next = at[i];
        this.nextAt = next === Infinity ? null : next;
        const gap = next === Infinity ? 400 : next - Date.now();
        if (gap > 3000) {
          // one idle notice per meaningful change — not one per poll
          const nowMs = Date.now();
          const changed = this._lastIdleNext !== next;
          if (changed || nowMs - this._lastIdleAt > IDLE_MS) {
            this._lastIdleAt = nowMs;
            this._lastIdleNext = next;
            this._event('idle', { nextAt: new Date(next).toISOString(), pending: this._pending });
          }
        }
        const cap = active.size >= limit ? 250 : active.size ? 800 : gap > 60000 ? 30000 : 15000;
        await this._wait(Math.min(Math.max(120, gap), cap));
      }
    };

    await loop();
    // a superseded generation (stop landed, resume already started the next
    // loop) must not overwrite the newest state — but the very first
    // generation still reports `finished` for a naturally drained task
    if (this.abort !== controller) return this.snapshot();
    this.state = controller.signal.aborted ? 'stopped' : 'finished';
    this.endedAt = new Date().toISOString();
    this.nextAt = null;
    this._flushSlots(true);
    this._progress(true);
    this._event('end', { stats: { ...this.stats }, state: this.state });
    // a finished task releases its (multi-megabyte) slot table; a stopped one
    // keeps the table — its remaining slots can still be resumed later
    if (!controller.signal.aborted) this._releaseSlots();
    return this.snapshot();
  }

  _releaseSlots() {
    this._at = null;
    this._geoIdx = null;
    this._state = null;
    this._retries = null;
    this._countries = [];
    this._retryList = [];
    this._count = 0;
  }
}

module.exports = { Run, reviveState, LIVE_STATES };
