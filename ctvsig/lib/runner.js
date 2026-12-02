'use strict';
/**
 * Run director: turns a task definition into a paced signal stream.
 *
 * A task has a template, a slot count, a window and a curve policy: which
 * countries, which shape (a saved window-progress curve or the built-in
 * local-hours curve), pace, recording mode. Slots live in flat typed arrays —
 * one timestamp, country index, state byte and retry counter per slot — so a
 * multi-million-slot task costs ~12 bytes per slot instead of a heap object per
 * slot and stays inside the service memory cap. The timestamp table is built by
 * `schedule.planWindow` in non-decreasing order (weighted by the task's curve,
 * or by each country's local viewing clock), so the dispatcher walks it with a
 * single cursor and never rescans millions of slots. Each signal mints its
 * identity at send time and lets it go when the exchange ends, so memory and
 * disk stay flat no matter how many slots a task holds — and with
 * `recordMode: 'fail'`/`'none'` the disk cost drops further still.
 *
 * Several tasks may run at the same time; each Run owns its cursor, timers and
 * abort controller, and reports its own progress. `planSegs`/`actualSegs` power
 * the per-task curve view: the shape that was planned versus what actually left
 * the door, bucketed over the window, so the current position of the emitter is
 * visible on the curve itself.
 *
 * Failure of one slot never stops the task: the slot is retried up to
 * `retries`. Retries sit in a small side list keyed by their next attempt
 * time, which keeps the main table sorted.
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
    // planned vs actual distribution over local hours [0..23], and over the
    // task window split into 24 segments (the curve view)
    this.planBins = Array(24).fill(0);
    this.actualBins = Array(24).fill(0);
    this.planSegs = Array(24).fill(0);
    this.actualSegs = Array(24).fill(0);
    this._windowStart = 0;
    this._windowEnd = 0;
    this._instant = false;
    this.nextAt = null;
    this.recordMode = ['all', 'fail', 'none'].includes(this.def.recordMode) ? this.def.recordMode : 'all';
  }

  /** Build the slot table. Nothing is minted yet — a slot only carries the
   * country it must egress from and the moment it matures. The identity is
   * made inside `_fire`, so memory and disk stay flat no matter how many slots
   * a task holds.
   *
   * The window is shaped from the task's curve:
   *   - `curve.mode === 'custom'` (a saved/drawn curve): segment densities are
   *     the curve's 24 values, straight over the window;
   *   - `curve.mode === 'preset'` (a built-in strategy): a 24-value local-clock
   *     table sampled at each participant's own local hour, like `local`;
   *   - otherwise the built-in local-hours curve of the task's countries;
   *   - `def.noise` (0..1, optional) roughens the per-segment weights so two
   *     tasks on the same curve don't share one identical layout;
   *   - `windowHours <= 0` means "fire as fast as concurrency allows" (no
   *     spread), keeping the old burst behaviour without a separate mode. */
  prepare() {
    const { count, geoMode, retries, windowHours } = this.def;
    const cc = !geoMode || geoMode === 'all' ? null : String(geoMode).toUpperCase();
    const countries = cc ? [cc] : [null];
    const n = Math.max(0, Math.floor(Number(count) || 0));
    const base = Date.now() + 1500;
    const wh = Math.max(0, Number(windowHours) || 0);
    this._countries = countries;
    this._count = n;
    this._maxRetries = Math.max(0, Math.min(255, Math.floor(retries ?? 1)));
    this._retryList = [];
    const geoIdx = new Uint16Array(n);
    const state = new Uint8Array(n);
    const tries = new Uint8Array(n);
    let at;
    if (wh <= 0) {
      at = new Float64Array(n);
      at.fill(base);
      this._instant = true;
      this._windowStart = base;
      this._windowEnd = base;
      this.planSegs = Array(24).fill(0);
      this.planBins = Array(24).fill(0);
      this.nextAt = null;
    } else {
      const span = Math.max(3000, wh * 3600 * 1000);
      const curve = this.def.curve || {};
      const weights = curve.mode === 'custom' && Array.isArray(curve.points) && curve.points.length
        ? curve.points
        : undefined;
      const hours = curve.mode === 'preset' && Array.isArray(curve.hours) && curve.hours.length === 24
        ? curve.hours
        : undefined;
      const noise = Math.max(0, Math.min(1, Number(this.def.noise) || 0));
      const plan = schedule.planWindow({ countries, count: n, baseMs: base, spanMs: span, weights, hours, noise });
      at = plan.at;
      this.planSegs = plan.segs;
      this.planBins = plan.bins;
      this._instant = false;
      this._windowStart = base;
      this._windowEnd = base + span;
      this.nextAt = base;
    }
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
      planSegs: this.planSegs.slice(),
      actualSegs: this.actualSegs.slice(),
      windowStart: this._windowStart ? new Date(this._windowStart).toISOString() : null,
      windowEnd: this._windowEnd ? new Date(this._windowEnd).toISOString() : null,
      instant: this._instant,
      nextAt: this.state === 'running' ? this.nextAt : null,
    };
  }

  stop() {
    this.state = 'stopping';
    this.abort.abort();
    for (const r of this._sleeping.splice(0)) r('aborted');
  }

  _event(type, payload) {
    try {
      this.onEvent({ type, run: this.id, ...payload });
    } catch {
      /* a broken listener must not kill the task */
    }
  }

  _wait(ms) {
    return new Promise((resolve) => {
      if (this.abort.signal.aborted) return resolve('aborted');
      const t = setTimeout(() => {
        this._sleeping.splice(this._sleeping.indexOf(resolve), 1);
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

    // actual histogram over the household's clock and over the window segments
    this.actualBins[localHour]++;
    let seg = null;
    if (!this._instant && this._windowEnd > this._windowStart) {
      const frac = (Date.now() - this._windowStart) / (this._windowEnd - this._windowStart);
      seg = Math.max(0, Math.min(this.actualSegs.length - 1, Math.floor(frac * this.actualSegs.length)));
      this.actualSegs[seg]++;
    }

    // recording policy:
    //   'all'  → every row to disk;
    //   'fail' → only failures/errors to disk;
    //   'none' → nothing to disk.
    // In every mode the row is tallied in memory, so the session's stats,
    // recent list and live feed stay complete; rows below the mode's bar are
    // marked `persisted:false` and vanish on restart.
    const toDisk = this.recordMode === 'all' || (this.recordMode === 'fail' && !out.ok);
    this.ledger.add({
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
      note: toDisk ? null : '未落盘（仅本会话内存）',
      tz: identity.tz || null,
      localHour,
    }, { persist: toDisk });
    if (toDisk) this.stats.recorded++;

    this.stats[out.ok ? 'sent' : out.status === 'failed' ? 'failed' : 'error']++;
    // the event carries only what the stream view shows; the full row lives in
    // the ledger (fetched per task), so a slow viewer never receives bodies
    this._event('slot', {
      slot: i,
      status: out.status,
      httpStatus: out.httpStatus,
      ms: out.ms,
      geo: identity.geo,
      label: identity.label,
      problems: out.problems,
      localHour,
      seg,
      persisted: toDisk,
    });

    if (!out.ok && this._retries[i] < this._maxRetries) {
      this._retries[i]++;
      this._at[i] = Date.now() + 400;
      return 'retry';
    }
    return 'done';
  }

  /** Main loop: one dispatcher, parked on a timer until the next slot matures. */
  async run() {
    this.state = 'running';
    this._event('start', { total: this.stats.total });
    const limit = Math.max(1, Math.min(this.def.concurrency || 16, 400));
    const active = new Set();
    const at = this._at;
    const st = this._state;
    const n = this._count;
    const retryList = this._retryList;
    // the table is non-decreasing, so one cursor drives dispatch: every slot
    // at or before `cursor` is out of the main path (running, done or parked
    // in the retry list), everything after it is still pending in order
    let cursor = 0;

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
          this._event('progress', { stats: { ...this.stats } });
        });
    };

    const loop = async () => {
      for (;;) {
        if (this.abort.signal.aborted) return;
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
        if (!this._pending && active.size === 0) return;
        let next = cursor < n ? at[cursor] : Infinity;
        for (const i of retryList) if (at[i] < next) next = at[i];
        this.nextAt = next === Infinity ? null : next;
        const gap = next === Infinity ? 400 : next - Date.now();
        if (gap > 3000) {
          this._event('idle', { nextAt: new Date(next).toISOString(), pending: this._pending });
        }
        const cap = active.size >= limit ? 250 : active.size ? 800 : 15000;
        await this._wait(Math.min(Math.max(120, gap), cap));
      }
    };

    await loop();
    this.state = this.abort.signal.aborted ? 'stopped' : 'finished';
    this.endedAt = new Date().toISOString();
    this.nextAt = null;
    this._event('end', { stats: { ...this.stats }, state: this.state });
    // a finished task releases its (multi-megabyte) slot table; a stopped one
    // may still have signals in flight, so it keeps the table until settled
    if (!this.abort.signal.aborted) this._releaseSlots();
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
