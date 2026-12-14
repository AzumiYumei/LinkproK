'use strict';
/**
 * Run director: turns a task definition into a paced signal stream.
 *
 * A task has a template, a slot count, a civil-day span and a curve policy:
 * which countries, which clock curve (a saved/preset node list or the
 * built-in local-hours shape), anchor timezone, noise, record mode, per-task
 * persist cap. Slots live in flat typed arrays — one timestamp, country
 * index (one byte), state byte, retry counter and shell byte per slot — so a
 * multi-million-slot task costs ~12 bytes per slot and stays inside the
 * service memory cap. A per-slot device (identity + one-shot markers) exists
 * only while that slot is in flight or parked for a retry (`_markers`), and
 * the slot table itself is released when a task finishes, so memory is flat
 * through the whole life of a task.
 *
 * An application template runs several signal arms on one task. `arms` is a
 * list of per-arm templates (CTV / VTA / CTA); `armWeights` is the app's
 * `{ ctv: 3, vta: 1 }` map. Every slot's arm and drama come from two exact
 * quota layouts (`lib/mix.js`) evaluated by slot index, so a 3:1 arm mix lands
 * that share within ±1 slot, the same slot keeps its arm and drama across
 * retries and a resume, and a streaming task never holds a table for either
 * mix.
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
const crypto = require('crypto');
const { sendSignal } = require('./sender');
const schedule = require('./schedule');
const curveLib = require('./curve');
const template = require('./template');
const templateApp = require('./apptemplate');
const streamLib = require('./stream');
const mix = require('./mix');
const { CONFIG } = require('./config');
const governorLib = require('./governor');

/** Shells in a fixed order: a slot stores the index, so `shellBins` can count
 * directly. mobile slots use 255. */
const SHELLS = ['tizen', 'webos', 'roku', 'fireos', 'androidtv'];
const NO_SHELL = 255;

const PENDING = 0;
const RUNNING = 1;
const RETRY = 2;
const DONE = 3;

/** CDN edge hit (CloudFront answering for the origin) cooldown: the slot is
 * re-announced once, serialised, this long after it failed — not on the 400ms
 * ordinary retry, which just burns attempts against a down edge. */
const EDGE_COOLDOWN_MS = 15000;
/** A slot that keeps hitting the edge is re-announced at most this many times
 * before it settles as failed (so one dead edge cannot stall a task). */
const EDGE_MAX = 30;
/** The park queue is capped: once this many slots wait on the CDN cooldown,
 * further edge outcomes go through the ordinary retry/settle path instead of
 * growing the queue without bound (an edge storm would otherwise park every
 * slot of a large task and hold its data objects in the map). */
const EDGE_QUEUE_MAX = 200;
/** Park times chain one cooldown apart so a broken edge is probed, not
 * flooded — but the chain never extends past this horizon, so a deep backlog
 * still drains within minutes once the edge recovers. */
const EDGE_QUEUE_SPAN_MS = 4 * EDGE_COOLDOWN_MS;
/** Consecutive edge (or clean) outcomes before the cf-share gate steps the
 * concurrency factor; the factor never drops below 100/base (≈ one probe). */
const EDGE_GATE_RUN = 8;

/** A task record restored from disk cannot resume; a state that was live when
 * the service stopped comes back as `interrupted` so its rows stay viewable. */
const LIVE_STATES = new Set(['pending', 'running', 'stopping']);
const reviveState = (state) => (LIVE_STATES.has(state) ? 'interrupted' : state);

const PROGRESS_MS = 400; // aggregate progress events harder than this
const SLOT_BATCH_MS = 500; // stream batches, not one event per signal
const SLOT_BATCH_MAX = 30; // newest items kept per batch
const IDLE_MS = 60 * 1000; // repeat an idle notice at most this often

let seq = 0;

/** Target countries and their weights. The server freezes `geoList`/`geoWeights`
 * (already validated); a bare `geoMode` string is still accepted so direct
 * construction (tests) works. `all` expands to every country by density. */
function geoPlan(def) {
  if (Array.isArray(def.geoList) && def.geoList.length) {
    const list = def.geoList.map((c) => String(c).toUpperCase());
    const weights = Array.isArray(def.geoWeights) && def.geoWeights.length === list.length
      ? def.geoWeights.map((w) => Math.max(0, Number(w) || 0))
      : list.map(() => 1);
    return { list, weights };
  }
  const list = [...new Set(String(def.geoMode || '').split(',').map((c) => c.trim().toUpperCase()).filter(Boolean))];
  if (!list.length || (list.length === 1 && list[0] === 'ALL')) {
    const all = schedule.sdk.geo.ccList();
    return { list: all, weights: all.map((c) => schedule.sdk.geo.MARKETS[c].density || 1) };
  }
  return { list, weights: list.map(() => 1) };
}

class Run {
  /**
   * `arms` is the application template's runnable arm list (one `template`
   * shape per CTV/VTA/CTA arm). `pids` is the task's pid pool (already mixed
   * to the task's percentages), independent of the drama pool every arm
   * carries in `tpl.promotions`. A single-arm task is not a supported shape any
   * more: an app always has at least one arm.
   */
  constructor({ def, template: tpl, arms, armWeights, pids, identities, ledger, pool, onEvent, governor }) {
    // the *task's* history starts here: re-announcing a slot across retries is
    // the point, re-announcing it across a rerun is not. A random tail gives
    // the drama draw and the one-shot markers a fresh seed; the arm layout is
    // indexed by slot only, so it stays identical for the same weights.
    this.id = `run_${Date.now().toString(36)}_${(seq++).toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    this.def = def;
    this.armTpls = Array.isArray(arms) && arms.length ? arms : [tpl];
    this.tpl = this.armTpls[0];
    // arm weights are the app's frozen `{ ctv: 50, cta: 50 }` map (an app run's
    // def, create and rerun alike); a missing/empty map means an even split
    this._armWeights = armWeights && typeof armWeights === 'object' ? armWeights : null;
    // first-running arm names the task; an app run overrides both fields in
    // `snapshot` with the app id/name it was started from
    // a per-task key so a promotion pool mixes dramas differently in each task
    // while staying slot-stable within one (a retry re-announces the same link)
    this._key = schedule.sdk.util.hash32(this.id, 0x5f3a) | 0;
    this.identities = identities;
    this.ledger = ledger;
    this.pool = pool || null;
    this.onEvent = onEvent || (() => {});
    // the process-wide load governor (fair share of the global in-flight
    // budget, fresh-task ramp, memory shedding); tests may inject their own
    this.governor = governor || governorLib.shared;
    this.abort = new AbortController();
    this.startedAt = new Date().toISOString();
    this.endedAt = null;
    // slot table: parallel typed arrays, built by prepare()
    this._at = null;
    this._geoIdx = null;
    this._state = null;
    this._retries = null;
    this._countryList = [];
    this._count = 0;
    this._shell = null;
    this._shellBins = Array(SHELLS.length).fill(0);
    // per-slot devices (identity + one-shot markers), alive only while a slot
    // is in flight or parked for a retry — a spent slot drops its entry, so a
    // task of any length keeps this tiny
    this._markers = new Map();
    this._maxRetries = 1;
    this._retryList = [];
    this.stats = { total: 0, done: 0, sent: 0, failed: 0, error: 0, skipped: 0, recorded: 0 };
    this.state = 'pending';
    this._sleeping = [];
    this._pending = 0;
    // arm / drama / pid mixes: exact quotas + slot-index bijections (lib/mix).
    // The pid layout is independent of the drama layout: a slot draws one pid
    // and one drama from two separate pools, exactly like it draws one arm.
    this._armOf = () => 0;
    this._armQuota = this.armTpls.map(() => 0);
    this._armSent = this.armTpls.map(() => 0);
    this._armFailed = this.armTpls.map(() => 0);
    this._armError = this.armTpls.map(() => 0);
    this._promoLayout = null;
    this._promoPool = null;
    this._promoQuota = [];
    this._promoActual = [];
    this._pidPool = Array.isArray(pids) && pids.length ? pids : [];
    this._pidLayout = null;
    this._pidQuota = [];
    this._pidActual = [];
    // streaming mode (count > streamFrom): the slot table is materialized one
    // block at a time into a sliding window, so a 100M-slot task holds only
    // ~chunk rows. `_stream` is the plan; `_base` is the absolute index of
    // window slot 0; `_win` flags a slot parked for retry from a loaded block.
    this._stream = null;
    this._base = 0;
    this._win = null;
    // make-up sends: a planned slot that failed even after its retries is
    // settled (it can never fire twice), but delivered volume is short. Each
    // such failure may be replaced by the same arm + drama on a fresh device
    // placed at the same point of the clock, so the plan's volume is still
    // reached. `def.topup` is how many replacement rounds a failure may have
    // (default 1 = every failed slot gets one make-up; 0 turns it off). Total
    // replacements never exceed `count × topup`.
    this._topupQueue = [];
    this._topupData = new Map();
    this._topupCap = Math.max(0, Math.min(3, Math.floor(Number(this.def.topup ?? 1)) || 0));
    this._topupMade = 0;
    this._topupActive = 0;
    this._topupSeq = 0;
    // streaming retries: attempt counts and parked slots live on the instance
    // (not inside the dispatcher loop) so a stop/resume keeps them — a parked
    // retry that was lost on resume would leave `pending` stuck forever
    this._retryCount = new Map();
    this._parked = new Map();
    // CDN edge queue: slots parked on the CDN cooldown. Drain respects the
    // (gate-shrunk) concurrency ceiling, so a broken edge is probed roughly
    // one at a time while a recovered edge empties the backlog quickly; the
    // map is capped (`EDGE_QUEUE_MAX`), so it is bounded.
    this._edge = new Map();
    this._edgeNextAt = 0;
    this._edgeCount = new Map();
    // cf-share gate: consecutive edge outcomes vs clean ones, and the current
    // concurrency factor (100 = full). An edge-dominant run steps the factor
    // down so the CDN is probed instead of flooded; clean outcomes step it
    // back up, so a recovered edge returns to full speed on its own.
    this._edgeStreak = 0;
    this._cleanStreak = 0;
    this._factor = 100;
    // delivery accounting: a *planned slot* that exhausted its retries is a
    // real shortfall; a make-up that lands erases it again. `stats.failed` is
    // attempt-level (a retry that eventually succeeds still counted one
    // failure), so it cannot answer "did the plan's volume arrive".
    this._failedSlots = 0;
    this._topupOk = 0;
    // in-flight slot indices live on the instance so a loop generation
    // resumed after a stop still counts pre-stop signals against the
    // concurrency limit; the cursor survives the seam too, so a resumed loop
    // does not rescan millions of already-dispatched slots
    this._active = new Set();
    this._cursor = 0;
    // planned vs actual distribution over the anchor clock [0..23] — the same
    // axis the curve is drawn on (lib/schedule.hourAt), so the curve, the plan
    // and what has landed are directly comparable on one chart
    this.planBins = Array(24).fill(0);
    this.actualBins = Array(24).fill(0);
    /** failed + errored sends on the same anchor clock (subset of actual) */
    this.failBins = Array(24).fill(0);
    // the curve's own count per anchor hour (fractional) — the "设定曲线"
    // line in count units, computed by the planner from the same spans
    this.expectBins = Array(24).fill(0);
    // catch-up accounting: a slot past its planned instant is never dropped.
    // It fires as soon as concurrency frees up, and these numbers make the
    // delay visible instead of silent (`due` = expected by now, `backlog` =
    // already due but still waiting, `behind` = due − settled)
    this._expectPlan = null;
    this._lateFired = 0;
    this._lateMaxMs = 0;
    this._backlog = 0;
    this._dueCache = { at: 0, now: 0, value: 0 };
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
    const { retries } = this.def;
    const { list, weights } = geoPlan(this.def);
    const n = Math.max(0, Math.floor(Number(this.def.count) || 0));
    const base = Date.now() + 1500;
    this._countryList = list;
    this._maxRetries = Math.max(0, Math.min(255, Math.floor(retries ?? 1)));
    this._retryList = [];
    const defDays = Math.max(0, Math.floor(Number(this.def.days) || 0));
    const streamFrom = Math.max(1, Number(CONFIG.streamFrom) || Infinity);
    const hasCtv = this.armTpls.some((t) => (t.kind || 'ctv') !== 'mobile');
    const shellTpl = this.armTpls.find((t) => (t.kind || 'ctv') !== 'mobile') || this.tpl;

    // streaming mode: a task too large for a flat table is planned block by
    // block, so prepare() itself is O(1) in `n` (only the span skeleton and
    // per-country quotas are built, all tiny). Covers 尽快发 (days = 0) too:
    // a huge burst task stays memory-flat instead of materializing a
    // ~12 B/slot table in one shot. `def.stream === true` forces the streaming
    // path for any size (tests and ops debugging).
    if (n > streamFrom || this.def.stream === true) {
      const curve = this.def.curve || {};
      const nodes = Array.isArray(curve.nodes) && curve.nodes.length >= 2 ? curve.nodes : null;
      const mode = nodes && (curve.mode === 'custom' || curve.mode === 'preset') ? curve.mode : 'local';
      const tz = mode !== 'local' && schedule.isValidTz(curve.tz) ? curve.tz : null;
      // the arm layout is index-only, so it can be asked about a slot before
      // the streaming plan clamps the total; mobile arms must skip TV shells
      this._makeMixes(n);
      const mobileSlot = hasCtv ? (i) => (this.armTpls[this._armOf(i)].kind || 'ctv') === 'mobile' : null;
      const plan = streamLib.planStream({
        countries: list,
        weights,
        count: n,
        days: defDays,
        baseMs: base,
        curve: mode === 'local' ? { mode: 'local' } : { mode, tz, nodes },
        tpl: shellTpl,
        noise: Math.max(0, Math.min(1, Number(this.def.noise) || 0)),
        mobileSlot,
      });
      this._stream = plan;
      this._base = 0;
      this._win = null;
      this._count = plan.n;
      this._at = null;
      this._geoIdx = null;
      this._state = null;
      this._retries = null;
      this._shell = null;
      this.planBins = plan.bins;
      this.expectBins = plan.expect ? plan.expect.slice() : Array(24).fill(0);
      this._instant = Boolean(plan.burst);
      this._rangeStart = plan.startMs;
      this._rangeEnd = plan.endMs;
      this._tz = plan.tz;
      this._perDay = plan.bounds.slice(0, -1).map((s, i) => ({ start: s, end: plan.bounds[i + 1], count: null }));
      this._shellBins = Array(SHELLS.length).fill(0);
      // the address-space clamp may shrink the total; re-cut both mixes so the
      // reported quotas match what will actually fire
      this._makeMixes(plan.n);
      this.nextAt = base;
      this._markers = new Map();
      this.stats.total = plan.n;
      this._pending = plan.n;
      this._capped = plan.capped;
      this._requested = plan.requested;
      return this;
    }
    const geoIdx = quotaIndex(list.length, weights, n);
    const state = new Uint8Array(n);
    const tries = new Uint8Array(n);

    let plan;
    if (defDays <= 0) {
      plan = {
        at: new Float64Array(n).fill(base),
        bins: Array(24).fill(0),
        expect: Array(24).fill(0),
        instant: true,
        startMs: base,
        endMs: base,
        tz: schedule.anchorTzFor(list, weights, null),
        days: 0,
        perDay: [],
      };
    } else {
      const curve = this.def.curve || {};
      const nodes = Array.isArray(curve.nodes) && curve.nodes.length >= 2 ? curve.nodes : null;
      const mode = nodes && (curve.mode === 'custom' || curve.mode === 'preset') ? curve.mode : 'local';
      const tz = mode !== 'local' && schedule.isValidTz(curve.tz) ? curve.tz : null;
      plan = schedule.planTask({
        countries: list,
        weights,
        count: n,
        days: defDays,
        baseMs: base,
        curve: mode === 'local' ? { mode: 'local' } : { mode, tz, nodes },
        noise: Math.max(0, Math.min(1, Number(this.def.noise) || 0)),
      });
    }
    const at = plan.at;
    this.planBins = plan.bins;
    this.expectBins = plan.expect ? plan.expect.slice() : Array(24).fill(0);
    this._instant = plan.instant;
    this._rangeStart = plan.startMs;
    this._rangeEnd = plan.endMs;
    this._tz = plan.tz;
    this._perDay = plan.perDay;
    this.nextAt = plan.instant ? null : base;
    this._makeMixes(n);
    // per-slot one-byte country index (exact quota, shuffled — see quotaIndex)
    // and per-slot shell drawn by the template's country shell weights; both
    // flat typed arrays, so the table stays ~12 B per slot at any count.
    // Mobile-arm slots keep NO_SHELL even when the task also has a CTV arm.
    const mobileSlot = hasCtv
      ? (i) => (this.armTpls[this._armOf(i)].kind || 'ctv') === 'mobile'
      : null;
    this._shell = buildShells(shellTpl, geoIdx, list, !hasCtv, mobileSlot);
    this._shellBins = binShells(this._shell);
    this._markers = new Map();
    this._at = at;
    this._geoIdx = geoIdx;
    this._state = state;
    this._retries = tries;
    this._count = n;
    this.stats.total = n;
    this._pending = n;
    return this;
  }

  /** Exact arm, drama and pid quotas for a task of `total` slots, plus the
   * slot-index lookups.
   *
   * Every app task gets the exact drama layout: its arms carry one shared,
   * already-mixed pool, so the task's drama quota is the pool's own quota. The
   * pid pool has its own layout, drawn independently, so a slot's pid and its
   * drama never correlate. */
  _makeMixes(total) {
    const n = Math.max(0, Math.floor(Number(total) || 0));
    const src = this._armWeights;
    const weights = this.armTpls.map((t) => {
      const w = src ? Number(src[t.arm || '']) || 0 : 1;
      return w > 0 ? w : 0;
    });
    const armLayout = mix.layout(weights.some((w) => w > 0) ? weights : this.armTpls.map(() => 1), n);
    this._armQuota = armLayout.quota;
    this._armOf = n ? armLayout.at : () => 0;
    // drama layout: `tpl.promotions` carries only the dramas this task sends,
    // so its own order and weights are already the task's mix
    const pool = Array.isArray(this.tpl.promotions) ? this.tpl.promotions : [];
    const aligned = pool.length > 0
      && this.armTpls.every((t) => Array.isArray(t.promotions) && t.promotions.length === pool.length);
    if (aligned) {
      const promoLayout = mix.layout(pool.map((p) => Math.max(0, Number(p.weight) || 0)), n);
      this._promoLayout = promoLayout;
      this._promoPool = pool;
      this._promoQuota = promoLayout.quota;
      this._promoActual = pool.map(() => 0);
    } else {
      this._promoLayout = null;
      this._promoPool = null;
      this._promoQuota = [];
      this._promoActual = [];
    }
    // pid layout: the task's pid pool, independent of the drama pool
    if (this._pidPool.length) {
      const pidLayout = mix.layout(this._pidPool.map((p) => Math.max(0, Number(p.weight) || 0)), n);
      this._pidLayout = pidLayout;
      this._pidQuota = pidLayout.quota;
      this._pidActual = this._pidPool.map(() => 0);
    } else {
      this._pidLayout = null;
      this._pidQuota = [];
      this._pidActual = [];
    }
  }

  /** The pid pool row this slot's `pid` parameter announces. */
  _pidPick(i) {
    if (!this._pidLayout || !this._pidPool.length) return null;
    return this._pidPool[this._pidLayout.at(i)] || null;
  }

  /** The drama this slot announces, from the arm's own pool row (the app pool
   * may override `c`/deep link per channel), paired with the pid row the same
   * slot drew. A pid row with a channel prefix rewrites the drama's `c` to that
   * channel, so a TikTok pid never carries a Facebook campaign code. */
  _promoPick(i, tpl) {
    const pool = tpl && Array.isArray(tpl.promotions) ? tpl.promotions : null;
    if (!pool || !pool.length) return null;
    const base = this._promoLayout && this._promoPool && pool.length === this._promoPool.length
      ? pool[this._promoLayout.at(i)] || null
      : template.pickPromotion(tpl, i, this._key);
    return templateApp.promoWithPid(base, this._pidPick(i));
  }

  snapshot() {
    const done = this.stats.done + this.stats.skipped;
    const app = this.def.appTemplateId
      ? { id: this.def.appTemplateId, name: this.def.appName || this.def.templateName || null }
      : null;
    const timing = this._timing();
    const curve = this.def.curve || { mode: 'local' };
    const nodes = Array.isArray(curve.nodes) && curve.nodes.length >= 2 ? curve.nodes : null;
    return {
      id: this.id,
      name: this.def.name || null,
      templateId: this.def.appTemplateId || this.tpl.id,
      templateName: this.def.appName || this.tpl.name,
      app,
      arms: this.armTpls.map((t, i) => ({
        arm: t.arm || `arm${i}`,
        name: t.name,
        kind: t.kind || 'ctv',
        planned: this._armQuota[i] || 0,
        sent: this._armSent[i] || 0,
        failed: this._armFailed[i] || 0,
        error: this._armError[i] || 0,
      })),
      promotions: (this._promoPool || []).map((p, i) => ({
        id: p.id,
        name: p.name,
        weight: p.weight,
        planned: this._promoQuota[i] || 0,
        actual: this._promoActual[i] || 0,
      })),
      pids: (this._pidPool || []).map((p, i) => ({
        id: p.id,
        pid: p.pid,
        name: p.name,
        weight: p.weight,
        planned: this._pidQuota[i] || 0,
        actual: this._pidActual[i] || 0,
      })),
      state: this.state,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      def: this.def,
      curve,
      stats: { ...this.stats },
      pending: this._pending,
      planBins: this.planBins.slice(),
      expectBins: this.expectBins.slice(),
      shellBins: this._shellBins.slice(),
      actualBins: this.actualBins.slice(),
      failBins: this.failBins.slice(),
      rangeStart: this._rangeStart ? new Date(this._rangeStart).toISOString() : null,
      rangeEnd: this._rangeEnd ? new Date(this._rangeEnd).toISOString() : null,
      tz: this._tz,
      days: this._perDay.length,
      perDay: this._perDay.map((d) => ({ start: new Date(d.start).toISOString(), end: new Date(d.end).toISOString(), count: d.count })),
      instant: this._instant,
      progress: this.stats.total ? +(done / this.stats.total * 100).toFixed(2) : 0,
      nextAt: this.state === 'running' ? this.nextAt : null,
      // the curve the task was frozen with, as dense 0..24 samples; every
      // chart (preview, live card, detail) draws this same list, so what the
      // user set and what the task follows cannot be two different pictures
      curveShape: this._curveShape(),
      curveNodes: nodes ? nodes.map((n) => [...n]) : null,
      // where "now" sits on the curve (anchor clock) and how far the task is
      // running behind its own plan; `late` slots were sent after their planned
      // instant (never skipped), `backlog` are due but still waiting on
      // concurrency — both are 0 when the task keeps up
      timing,
      // delivery accounting for the volume question: `failedSlots` are planned
      // slots that exhausted their retries, `topupMade`/`topupOk` what was
      // re-sent and delivered on a fresh device, `shortfall` the remaining gap
      // to the plan (planned volume minus delivered volume)
      delivery: {
        failedSlots: this._failedSlots,
        topupMade: this._topupMade,
        topupOk: this._topupOk,
        topupCap: this._topupCap,
        shortfall: Math.max(0, this._failedSlots - this._topupOk),
      },
      // where the dispatcher got to, so a restart can continue past it instead
      // of re-sending every slot (see resumeFrom)
      cursor: this._cursor,
      // streaming tasks report the address-space clamp instead of holding a table
      streaming: Boolean(this._stream),
      capped: Boolean(this._capped),
      requested: this._requested != null ? this._requested : this.stats.total,
      // a stopped task keeps its slot table, so it can continue from where it
      // stopped; a released (finished) one cannot
      resumable: this.canResume(),
    };
  }

  /** The frozen curve as 49 dense samples over its 0..24 axis (null for the
   * local-hours mode, whose per-hour shape is the plan itself). Computed once
   * per plan, because every progress snapshot sends it. */
  _curveShape() {
    if (this._shapeCache !== undefined) return this._shapeCache;
    const curve = this.def.curve || {};
    const nodes = Array.isArray(curve.nodes) && curve.nodes.length >= 2 ? curve.nodes : null;
    this._shapeCache = nodes ? curveLib.denseValues(nodes, 48) : null;
    return this._shapeCache;
  }

  /**
   * Chart/timing facts on the anchor clock:
   *   nowHour   where the "now" marker sits (0..24; null after the span)
   *   due       slots whose planned instant has passed
   *   backlog   due but not yet settled (fire as soon as a worker frees)
   *   behind    due − settled, i.e. honest "how far behind the curve"
   *   late      slots actually sent after their instant
   *   lateMaxMs longest such delay
   *   running   the civil span is live right now
   */  _timing() {
    const now = Date.now();
    const live = this.state === 'running' || this.state === 'pending';
    const inSpan = Boolean(this._rangeStart) && now >= this._rangeStart && now < this._rangeEnd;
    const settled = this.stats.done;
    let due = 0;
    if (this._instant) {
      due = this._count;
    } else if (this._at) {
      // the table is sorted: count everything at or before `now`
      const at = this._at;
      let lo = 0;
      let hi = at.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (at[mid] <= now) lo = mid + 1;
        else hi = mid;
      }
      due = lo;
    } else if (this._stream) {
      due = this._streamDue(now);
    } else {
      // released (finished/stopped archived) task: its span is over or the
      // table is gone, so the plan is judged complete
      due = this.stats.total;
    }
    const backlog = Math.max(0, Math.min(this._count, due - settled));
    return {
      nowHour: this._tz && this._rangeStart && inSpan ? +schedule.hourFracAt(this._tz, now).toFixed(3) : null,
      due,
      backlog: live ? backlog : 0,
      behind: live ? backlog : 0,
      late: this._lateFired,
      lateMaxMs: Math.round(this._lateMaxMs),
      running: live && inSpan,
    };
  }

  /** Slots whose planned instant has passed, for the streaming planner. The
   * spans are monotone in time, so a prefix walk answers this; a small cache
   * keeps the 400 ms progress path from re-walking the span skeleton. */
  _streamDue(now) {
    const p = this._stream;
    if (!p || !p.zones) return this.stats.total;
    const cached = this._dueCache;
    if (cached.at === p && now - cached.now < 5000) return cached.value;
    let due = 0;
    for (const z of p.zones) {
      const { spanLo, spanHi, spanC } = z;
      for (let k = 0; k < spanLo.length; k++) {
        if (spanLo[k] >= now) break;
        if (spanHi[k] <= now) {
          due += spanC[k];
          continue;
        }
        // partial span: assume a uniform share of its count has matured
        due += Math.round((spanC[k] * (now - spanLo[k])) / Math.max(1, spanHi[k] - spanLo[k]));
        break;
      }
    }
    this._dueCache = { at: p, now, value: due };
    return due;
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
    return this.state === 'stopped' && (Boolean(this._at) || Boolean(this._stream)) && this._pending > 0;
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

  /**
   * Rebuild a task that was live when the process died, from its last saved
   * snapshot, and leave it ready to continue: same id (so the drama/pid
   * layouts and markers reproduce), same frozen definition, same clock. The
   * cursor and every settled counter are restored so nothing before the
   * checkpoint fires again.
   *
   * Flat tasks re-plan their table and mark slots `<= cursor` done; streaming
   * tasks re-plan and the plan seeks back to the cursor on the first block.
   * Both paths keep the plan's timing (a burst task re-fires overdue slots at
   * once, a curved task waits for its own instants), so a restart costs the
   * downtime, not the plan.
   */
  resumeFrom(snap) {
    // the caller has already built the slot table from the same frozen def
    this.id = snap.id;
    this._key = schedule.sdk.util.hash32(this.id, 0x5f3a) | 0;
    this.startedAt = snap.startedAt || this.startedAt;
    this._rangeStart = snap.rangeStart ? Date.parse(snap.rangeStart) : this._rangeStart;
    this._rangeEnd = snap.rangeEnd ? Date.parse(snap.rangeEnd) : this._rangeEnd;
    const cursor = Math.max(0, Math.min(this._count, Math.floor(Number(snap.cursor) || 0)));
    const done = Math.max(0, Math.min(cursor, Math.floor(Number(snap.stats && snap.stats.done) || 0)));
    if (this._stream) {
      // the first block seeks the plan back to the cursor for us
      this._cursor = cursor;
      this.stats.done = done;
    } else {
      const st = this._state;
      for (let i = 0; i < done; i++) st[i] = DONE;
      // slots between `done` and `cursor` were sent but not settled at the
      // crash. They are parked as due retries, not left as bare RETRY rows:
      // the dispatch loop only re-fires RETRY slots that sit on the retry
      // list, so a bare mark would count in `_pending` yet never fire.
      const now = Date.now();
      this._retryList.length = 0;
      for (let i = done; i < cursor; i++) {
        st[i] = RETRY;
        this._at[i] = now;
        this._retryList.push(i);
      }
      this._cursor = cursor;
      this.stats.done = done;
      this._pending = Math.max(0, this._count - done);
    }
    const s = snap.stats || {};
    for (const k of ['sent', 'failed', 'error', 'skipped', 'recorded']) {
      this.stats[k] = Math.max(0, Math.floor(Number(s[k]) || 0));
    }
    // streaming slots between `done` and the cursor were in flight or parked
    // for a retry at the crash; their retry state cannot be rebuilt and the
    // plan only seeks forward, so they can never settle. Count them as
    // skipped — after the counter restore above, which would otherwise
    // overwrite it — so `_pending` can still reach zero and a revived
    // streaming task can reach its own end instead of running forever.
    if (this._stream) {
      // streaming slots between `done` and the cursor were in flight or parked
      // for a retry at the crash; their retry state cannot be rebuilt and the
      // plan only seeks forward, so they can never settle. Count them as
      // skipped (after the counter restore above, which would otherwise
      // overwrite it) and hang pending off the cursor — otherwise `_pending`
      // keeps those slots forever and a revived streaming task can never
      // reach its own end, staying "running" with nothing left to send.
      this.stats.skipped += Math.max(0, cursor - this.stats.done);
      this._pending = Math.max(0, this._count - cursor);
    }
    if (Array.isArray(snap.actualBins)) this.actualBins = snap.actualBins.slice(0, 24).map(Number);
    if (Array.isArray(snap.failBins)) this.failBins = snap.failBins.slice(0, 24).map(Number);
    this.state = 'running';
    this.abort = new AbortController();
    this.endedAt = null;
    this._lastIdleNext = null;
    return this;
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
      // carry the hour histograms so a live card's chart updates with progress
      // instead of waiting for the 4 s /api/runs poll (3 × 24 small numbers)
    this._event('progress', {
      stats: { ...this.stats },
      pending: this._pending,
      planBins: this.planBins,
      expectBins: this.expectBins,
      actualBins: this.actualBins,
      failBins: this.failBins,
      // "now" on the curve + catch-up status, so the marker moves with the
      // 400 ms progress tick instead of the slow poll
      timing: this._timing(),
      now: new Date().toISOString(),
      arms: this.armTpls.map((t, i) => ({
        arm: t.arm || `arm${i}`,
        planned: this._armQuota[i] || 0,
        sent: this._armSent[i] || 0,
        failed: this._armFailed[i] || 0,
        error: this._armError[i] || 0,
      })),
    });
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

  /** Resolve one slot's country + shell + enumeration seed. In streaming mode
   * the values come from the current block window (materialized on demand);
   * in flat mode from the parallel tables. */
  _slotData(i) {
    const shellOf = (si) => (si === NO_SHELL ? null : SHELLS[si]);
    if (this._stream) {
      this._ensureWindow(i);
      const w = this._win;
      const j = i - w.start;
      return { geo: this._countryList[w.geo[j]], shell: shellOf(w.shell[j]), idx: w.uidx[j], seed: i };
    }
    return {
      geo: this._countryList[this._geoIdx[i]],
      shell: shellOf(this._shell[i]),
      idx: null,
      seed: i,
    };
  }

  /** Ensure the block containing absolute slot `i` is materialized. */
  _ensureWindow(i) {
    // planned slots only: a negative/out-of-range index is a pseudo-slot (or a
    // bug) and must never reach the planner — `block(-chunk, chunk)` would
    // silently consume real slots and advance the plan cursor past them
    if (!Number.isInteger(i) || i < 0 || i >= this._count) {
      throw new RangeError(`slot index out of range: ${i} (0..${this._count - 1})`);
    }
    if (this._win && i >= this._win.start && i < this._win.start + this._win.len) return;
    const chunk = Math.max(1, Number(CONFIG.streamChunk) || 2000000);
    // the merge can only emit forward from the plan's own cursor, so the
    // window start never sits behind it: a chunk size that changed since the
    // last block (env drift, or a test racing the shared config) must not
    // rewind the merge — that would re-emit from the middle and run the heap
    // dry past the plan's end
    const planAt = this._stream.cursor;
    let start = Math.max(Math.floor(i / chunk) * chunk, planAt);
    const len = Math.min(chunk, this._count - start);
    const b = this._stream.block(start, len);
    this._win = { start, len, at: b.at, geo: b.geo, shell: b.shell, uidx: b.uidx };
  }

  async _fire(i, data) {
    // a make-up (negative pseudo-slot id) must always carry its own slot data;
    // asking the planner for row -1 would mint a make-up with a *planned*
    // slot's geo/shell/seed — or, in streaming mode, drain a block and drag the
    // plan cursor forward. Fail the send instead of corrupting the plan.
    if (i < 0 && !data) {
      // settle as an error so the top-up counter still releases the loop
      this.stats.error++;
      this._pushSlot({ slot: i, at: Date.now(), status: 'error', httpStatus: 0, ms: 0, geo: null, label: null, problems: ['补发缺少槽位数据，已跳过'], localHour: 0, arm: null, pid: null, promotion: null });
      return 'done';
    }
    const desc = data || this._slotData(i);
    const { geo, shell, idx } = desc;
    // A make-up send is not a planned slot: it carries its own template/drama
    // and a distinct seed, and must not move the per-drama settlement counts.
    // The flag is explicit because a make-up's id is a negative number, which
    // `Number.isFinite` cannot distinguish from a planned index.
    const isTopup = desc.topup === true;
    const armIdx = isTopup ? Math.max(0, this.armTpls.indexOf(desc.tpl)) : this._armOf(i);
    const tpl = desc.tpl || this.armTpls[armIdx] || this.tpl;
    // make-up sends use a distinct seed, so the SDK mints a different household
    // (a replacement on the dead device would reproduce the failure). Planned
    // slots keep the streaming seed / synthetic flat-mode behaviour. The seed
    // must be a number: the SDK's enumerator expects a 32-bit integer.
    const deviceSeed = isTopup ? desc.seed : this._stream ? desc.seed : undefined;
    // `key` feeds the marker/drama hash; make-ups use a value outside the plan
    const key = isTopup ? -(1000001 + Number(desc.topupIdx || 0)) : i;
    // the device, and its one-shot markers, are made once per slot and reused
    // by every retry of it: a retry is the same household knocking again. The
    // entry lives in `_markers` only from here until the slot is done (or
    // mint fails), so the map holds at most `concurrency` (+retry) devices,
    // not one per slot of the task.
    let slot = this._markers.get(i);
    let localHour = 0;
    let identity;
    let reserved;
    let out;
    try {
      if (!slot) {
        const ip = this.pool ? this.pool.reserve(geo) : undefined;
        reserved = ip;
        identity = this.identities.mint({
          geo,
          kind: tpl.kind || 'ctv',
          // a mobile slot never carries a TV shell, even in a mixed task
          os: (tpl.kind || 'ctv') === 'mobile' ? undefined : shell,
          ip,
          ipSource: !this.pool ? undefined : ip ? 'pool' : 'synthetic-dup',
          index: idx,
          deviceSeed,
          key: this._key,
        });
        reserved = undefined;
        // born here, goes when the slot settles (or when the loop folds it
        // away on an unexpected exit) — a retry is the same household
        slot = { ...newMarkers(tpl, key, this._key, desc.promo !== undefined ? desc.promo : this._promoPick(i, tpl)), identity };
        this._markers.set(i, slot);
      }
      identity = slot.identity;
      localHour = schedule.localHourOf(identity.tz);
      out = await sendSignal({
        tpl,
        identity,
        markers: slot,
        timeout: this.def.timeout || 25000,
      });
    } catch (err) {
      // a mint that threw never made a household: the address goes back to
      // the pool so it is not burned before the retry re-reserves it
      if (reserved && this.pool) this.pool.release(geo, reserved);
      out = { ok: false, status: 'error', httpStatus: 0, ms: 0, body: '', problems: [err.message], request: null };
      if (identity) localHour = schedule.localHourOf(identity.tz);
    }

    // histograms on the anchor clock — the same axis the curve is drawn on, so
    // the chart's plan/actual/fail lines really sit over the curve the user
    // set (the household's own `localHour` still goes to the ledger row)
    const anchorHour = identity && this._tz ? schedule.hourAt(this._tz, Date.now()) : localHour;
    this.actualBins[anchorHour]++;
    if (!out.ok) this.failBins[anchorHour]++;
    // a make-up has no planned instant to be late against
    const plannedAt = isTopup ? NaN : this._at ? this._at[i] : NaN;
    if (Number.isFinite(plannedAt) && plannedAt < Date.now()) {
      const late = Date.now() - plannedAt;
      if (late > 500) {
        this._lateFired++;
        if (late > this._lateMaxMs) this._lateMaxMs = late;
      }
    }
    if (out.ok) this._armSent[armIdx]++;
    else if (out.status === 'failed') this._armFailed[armIdx]++;
    else this._armError[armIdx]++;

    // recording policy:
    //   'all'  → every row to disk (up to the task's own cap);
    //   'fail' → only failures/errors to disk;
    //   'none' → nothing to disk.
    // In every mode the row is tallied in memory, so the session's stats,
    // recent list and live feed stay complete; rows below the mode's bar are
    // marked `persisted:false` and vanish on restart. `taskRows` caps how many
    // rows this one task may persist, so a runaway batch cannot fill the disk.
    const toDisk = this.recordMode === 'all' || (this.recordMode === 'fail' && !out.ok);
    const promo = slot && slot.promo ? slot.promo : null;
    const rec = this.ledger.add({
      run: this.id,
      template: tpl.id,
      templateName: tpl.name,
      arm: tpl.arm || null,
      pid: promo && promo.pid ? promo.pid : null,
      promotion: promo ? promo.id : null,
      promotionName: promo ? promo.name : null,
      identity: identity ? identity.id : null,
      geo: identity ? identity.geo : geo,
      ip: identity ? identity.ip : null,
      ipSource: identity ? identity.ip_source : null,
      status: out.status,
      httpStatus: out.httpStatus,
      ms: out.ms,
      ok: out.ok,
      problems: out.problems,
      body: out.body,
      request: out.request,
      label: identity ? identity.label : null,
      error: out.status === 'error' ? out.problems.join('; ') : null,
      tz: identity ? identity.tz || null : null,
      localHour,
      platform: identity ? identity.platform || null : null,
      cacheState: out.cacheState || null,
      upstreamHeaders: out.upstreamHeaders || null,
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
      geo: identity ? identity.geo : geo,
      label: identity ? identity.label : null,
      problems: out.problems,
      localHour,
      arm: tpl.arm || null,
      pid: promo && promo.pid ? promo.pid : null,
      promotion: promo ? promo.id : null,
    });

    // a CDN edge hit is not the household's fault and does not consume the
    // ordinary retry budget: the edge is down for everyone, so re-knocking 400ms
    // later just burns attempts against it. The slot keeps its device/markers
    // and waits out the CDN cooldown before a single re-announce. A slot
    // already re-announced EDGE_MAX times — or an edge queue at its cap —
    // settles through the ordinary failure path below instead of parking, so
    // neither the queue nor its per-slot counter can grow without bound.
    if (!out.ok && !isTopup && out.edge) {
      const n = (this._edgeCount.get(i) || 0) + 1;
      this._edgeCount.set(i, n);
      if (n <= EDGE_MAX && this._edge.size < EDGE_QUEUE_MAX) return 'edge';
      this._edgeCount.delete(i);
    }
    if (!out.ok && !isTopup && !this._stream && this._retries[i] < this._maxRetries) {
      // parked: the retry re-announces the same device and markers later
      this._retries[i]++;
      this._at[i] = Date.now() + 400;
      return 'retry';
    }
    // streaming retry: count the attempt and re-park (the loop owns the timing)
    if (!out.ok && !isTopup && this._stream) {
      const n = this._retryCount.get(i) || 0;
      if (n < this._maxRetries) {
        this._retryCount.set(i, n + 1);
        return 'retry';
      }
    }
    // settled for good: let the device (and its markers) go, so the map never
    // accumulates one entry per slot of a long task
    // the drama count is a settlement count, not an attempt count: a slot that
    // is retried announced the same drama repeatedly, and counting each attempt
    // would make 已发 exceed the planned quota
    if (!isTopup) {
      const promoIdx = this._promoLayout ? this._promoLayout.at(i) : -1;
      if (promoIdx >= 0 && this._promoActual[promoIdx] != null) this._promoActual[promoIdx]++;
      const pidIdx = this._pidLayout ? this._pidLayout.at(i) : -1;
      if (pidIdx >= 0 && this._pidActual[pidIdx] != null) this._pidActual[pidIdx]++;
      if (!out.ok) this._failedSlots++;
    } else if (out.ok) {
      this._topupOk++;
    }
    this._markers.delete(i);
    if (this._stream) this._retryCount.delete(i); // settled: no per-slot leak
    this._edgeCount.delete(i); // an edge slot that finally settles: no leak
    // a failed send gets a make-up chance: same arm and drama, fresh device,
    // placed at the failure's own anchor hour so the make-up keeps the planned
    // time-shape instead of bunching up at the end of the task. A make-up that
    // fails again may itself be replaced while the round budget lasts, so
    // `topup: 2` really means "two more tries", not a silent single pass.
    if (!out.ok) {
      const round = (Number(desc.topupRound) || 0) + 1;
      if (round <= this._topupCap) this._queueTopup(tpl, slot, geo, shell, identity, anchorHour, round);
    }
    return 'done';
  }

  /**
   * Schedule one make-up send for a send that failed even after its retries.
   *
   * The failed planned slot itself is settled — it can never fire again, so
   * `done`, `total` and the progress bar keep meaning "planned slots settled".
   * A replacement rides beside the table on a *fresh* device (re-announcing the
   * dead household would just reproduce the failure), with the same arm and
   * drama so the task's mix does not shift, and counts only towards `sent` —
   * which is what "delivered volume still reached the plan" means.
   *
   * Bounded by `count × topup` total replacements and by `topup` rounds per
   * chain, so a permanently broken endpoint cannot loop forever.
   */
  _queueTopup(tpl, slot, geo, shell, identity, hour, round = 1) {
    if (!(this._topupCap > 0)) return;
    if (round > this._topupCap) return;
    if (this._topupMade >= this._count * this._topupCap) return;
    const idx = this._topupSeq++;
    this._topupMade++;
    // arm comes from the failed slot's own template; the drama too, so a
    // make-up cannot shift the task's per-drama mix
    const data = {
      geo: identity ? identity.geo : geo,
      shell: (tpl.kind || 'ctv') === 'mobile' ? null : shell,
      idx: null,
      topup: true,
      topupIdx: idx,
      // A distinct *numeric* seed is what makes the replacement a different
      // household; reusing the slot index would reproduce the same IP/device,
      // and the SDK requires a number here (a string is rejected outright).
      // The offset keeps make-up seeds out of the plan's [0, count) range.
      seed: (0x40000000 + (idx >>> 0)) | 0,
      hour,
      tpl,
      promo: slot && slot.promo ? slot.promo : null,
      // which make-up round this is (1..topup), so a failure can be replaced
      // again while the budget lasts, and the count is visible in the snapshot
      topupRound: round,
    };
    this._topupData.set(idx, data);
    this._topupQueue.push(idx);
  }

  /** Launch queued make-up sends while concurrency is free. Each one is its own
   * pseudo-slot id (`-1 - n`) so the marker map, the retry state and the stream
   * row can all address it without touching the planned table.
   *
   * `dispatch(id, data)` must be the *dispatcher's own* launcher: a make-up
   * carries its slot data explicitly, so it never asks the planner for a row
   * (index -1 does not exist — minting it would drain a whole stream block and
   * corrupt the plan cursor). */
  _drainTopups(dispatch, active, limit) {
    while (this._topupQueue.length && active.size < limit) {
      const idx = this._topupQueue.shift();
      const data = this._topupData.get(idx);
      this._topupData.delete(idx);
      if (!data) continue;
      const id = -1 - idx;
      this._topupActive++;
      dispatch(id, data);
    }
  }

  /** Park a slot that hit the CDN edge. It keeps its device/markers (the retry
   * re-announces the same household) and waits out the shared cooldown; park
   * times chain one cooldown apart, capped at `EDGE_QUEUE_SPAN_MS` ahead, so
   * the next wave of probes is never scheduled further out than that. Always
   * succeeds — the over-budget checks live in `_fire`. */
  _parkEdge(i, data) {
    const atMs = Math.max(Date.now() + EDGE_COOLDOWN_MS, Math.min(this._edgeNextAt, Date.now() + EDGE_QUEUE_SPAN_MS));
    this._edgeNextAt = Math.max(this._edgeNextAt, atMs);
    this._edge.set(i, { data, atMs });
    return true;
  }

  /** Feed one settled outcome into the cf-share gate and return the current
   * concurrency factor (100 = full). Edge-dominant traffic halves the factor
   * (floor 100/base ≈ 1 probe at a time); clean traffic grows it back by a
   * tenth per step. */
  _gate(edge, base) {
    const floor = 100 / base; // one probe at most
    if (edge) {
      this._cleanStreak = 0;
      if (++this._edgeStreak >= EDGE_GATE_RUN) {
        this._edgeStreak = 0;
        this._factor = Math.max(floor, this._factor / 2);
      }
    } else {
      this._edgeStreak = 0;
      if (++this._cleanStreak >= EDGE_GATE_RUN) {
        this._cleanStreak = 0;
        this._factor = Math.min(100, this._factor + 10);
      }
    }
    return Math.max(floor, this._factor);
  }

  /** Launch every due edge re-announce that fits the current concurrency
   * ceiling (`dispatch(id, data)` is the dispatcher's own launcher so the
   * re-announce rides its bookkeeping). The cf-share gate is what protects a
   * dead edge: it steps the factor down to a single probe while edge outcomes
   * dominate, and back up as soon as they run clean again — so the backlog
   * drains at full width once the edge recovers instead of one slot per
   * cooldown forever. */
  _drainEdge(dispatch, active, limit) {
    if (!this._edge.size) return;
    const now = Date.now();
    for (const [i, rec] of this._edge) {
      if (active.size >= limit) return;
      if (rec.atMs > now) continue;
      this._edge.delete(i);
      dispatch(i, rec.data);
    }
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
    if (this._stream) {
      await this._runStream(controller);
      return this._finish(controller);
    }
    const base = Math.max(1, Math.min(this.def.concurrency || 16, 400));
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

    const launch = (i, fromRetry, data) => {
      // a make-up send (negative id) has no row in the planned table: it is
      // settled by decrementing its own counter, never `stats.done`
      const topup = i < 0;
      active.add(i);
      this._fire(i, data)
        .then((outcome) => {
          if (topup) {
            this._topupActive--;
            return;
          }
          this._gate(outcome === 'edge', base);
          if (outcome === 'edge') {
            // CDN edge: park on the shared cooldown, not the 400ms retry list.
            // A slot already queued keeps its single entry; it is not on
            // `retryList`, so it is not dropped by the pass below.
            st[i] = RETRY;
            this._parkEdge(i, data);
          } else if (outcome === 'retry') {
            st[i] = RETRY;
            // a retry parks back on the same list. A `fromRetry` slot keeps its
            // existing entry (updating it here would make the pass below drop
            // it, because the state is checked again after the pass), so a
            // repeated failure would be stranded forever with no timer.
            if (!fromRetry) retryList.push(i);
          } else {
            st[i] = DONE;
            this.stats.done++;
            this._pending--;
          }
        })
        .catch(() => {
          if (topup) {
            this._topupActive--;
            this.stats.error++;
            this._markers.delete(i);
            return;
          }
          st[i] = DONE;
          this.stats.done++;
          this.stats.error++;
          this._pending--;
          this._markers.delete(i); // an unexpected exit must not leak a device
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
        // the ceiling is the tighter of the cf-share gate (edge storms) and
        // the global governor (process-wide budget, ramp, memory shedding)
        const gateLimit = Math.max(1, Math.round(base * this._gate(false, base) / 100));
        const limit = Math.min(gateLimit, this.governor.limitFor(this.id, base, active.size, now));
        // parked slots first — they are few and their time has usually passed
        for (let k = 0; k < retryList.length; k++) {
          const i = retryList[k];
          if (st[i] !== RETRY || at[i] > now) continue;
          if (active.size >= limit) break;
          st[i] = RUNNING;
          launch(i, true);
        }
        // a due CDN edge re-announce rides ahead of the table (serialised)
        this._drainEdge((id, data) => launch(id, false, data), active, limit);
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
        // make-up sends: replacements for planned slots that failed for good.
        // They fire as soon as a worker frees (there is no plan instant to wait
        // for). `!this._pending` keeps the tail honest: the loop only exits once
        // every planned slot settled AND the make-up queue is empty/done.
        this._drainTopups((id, data) => launch(id, false, data), active, limit);
        if (!this._pending && active.size === 0 && !this._topupActive && !this._topupQueue.length && !this._edge.size) return;
        let next = cursor < n ? at[cursor] : Infinity;
        for (const i of retryList) if (at[i] < next) next = at[i];
        for (const rec of this._edge.values()) if (rec.atMs < next) next = rec.atMs;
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
    return this._finish(controller);
  }

  /** Shared tail: record the terminal state and release the table unless the
   * task stopped (a stopped task keeps its plan so it can resume). */
  _finish(controller) {
    // a superseded generation (stop landed, resume already started the next
    // loop) must not overwrite the newest state — but the very first
    // generation still reports `finished` for a naturally drained task
    if (this.abort !== controller) return this.snapshot();
    this.governor.forget(this.id); // stop holding a share of the budget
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

  /**
   * Streaming dispatcher. A sliding block of `streamChunk` slots is materialized
   * into `_win` as the cursor advances, so memory stays flat (< one block) no
   * matter how many slots the task holds. Dispatch order is still a single
   * ascending cursor over the (globally sorted) merged timeline; a slot parked
   * for retry remembers its own block data so a retry never reloads a block.
   */
  async _runStream(controller) {
    const base = Math.max(1, Math.min(this.def.concurrency || 16, 400));
    const active = this._active;
    const n = this._count;
    // parked retries carry their own resolved slot data (they are few — at most
    // concurrency + 1 — and a retry re-announces the same device). The map is
    // instance-level so a stop/resume seam does not strand a parked slot (the
    // loop stays alive for it, so losing it would wait forever).
    const parked = this._parked;
    let cursor = this._cursor;
    // a completion wake: when a slot settles the loop is nudged immediately
    // instead of waiting out the poll interval, so throughput tracks the
    // send rate rather than the timer
    let wake = null;
    const nudge = () => { if (wake) { const w = wake; wake = null; w(); } };

    const launch = (i, data) => {
      const topup = i < 0;
      active.add(i);
      this._fire(i, data)
        .then((outcome) => {
          if (topup) {
            this._topupActive--;
            return;
          }
          this._gate(outcome === 'edge', base);
          if (outcome === 'edge') {
            this._parkEdge(i, data);
            nudge();
          } else if (outcome === 'retry') {
            parked.set(i, { data, atMs: Date.now() + 400 });
          } else {
            this.stats.done++;
            this._pending--;
            this._markers.delete(i);
          }
        })
        .catch(() => {
          if (topup) {
            this._topupActive--;
            this.stats.error++;
            this._markers.delete(i);
            return;
          }
          this.stats.done++;
          this.stats.error++;
          this._pending--;
          this._markers.delete(i);
        })
        .finally(() => {
          active.delete(i);
          this._progress();
          nudge();
        });
    };

    const loop = async () => {
      for (;;) {
        if (controller.signal.aborted) return;
        const now = Date.now();
        // the ceiling is the tighter of the cf-share gate (edge storms) and
        // the global governor (process-wide budget, ramp, memory shedding)
        const gateLimit = Math.max(1, Math.round(base * this._gate(false, base) / 100));
        const limit = Math.min(gateLimit, this.governor.limitFor(this.id, base, active.size, now));
        // due retries first — they are few and usually overdue
        for (const [i, rec] of parked) {
          if (active.size >= limit) break;
          if (rec.atMs > now) continue;
          parked.delete(i);
          launch(i, rec.data);
        }
        // then the sorted timeline
        while (cursor < n && active.size < limit) {
          this._ensureWindow(cursor);
          const t = this._win.at[cursor - this._win.start];
          if (t > now) break;
          const data = this._slotData(cursor);
          cursor++;
          launch(cursor - 1, data);
        }
        this._cursor = cursor;
        // make-up sends ride the same ceiling: they only fire when a worker is
        // free, and the loop stays alive until their queue has drained
        this._drainTopups((id, data) => launch(id, data), active, limit);
        // a due CDN edge re-announce rides ahead of the timeline (serialised)
        this._drainEdge((id, data) => launch(id, data), active, limit);
        if (!this._pending && active.size === 0 && parked.size === 0 && !this._topupActive && !this._topupQueue.length && !this._edge.size) return;
        // next wake: earliest of the next due slot, a parked retry or an edge
        let next = Infinity;
        if (cursor < n) {
          this._ensureWindow(cursor);
          next = this._win.at[cursor - this._win.start];
        }
        for (const rec of parked.values()) if (rec.atMs < next) next = rec.atMs;
        for (const rec of this._edge.values()) if (rec.atMs < next) next = rec.atMs;
        this.nextAt = next === Infinity ? null : next;
        const gap = next === Infinity ? 400 : next - Date.now();
        if (active.size >= limit) {
          // at the ceiling: wake as soon as a slot settles (or on a short
          // timer as a safety net), so dispatch tracks the send rate
          await Promise.race([
            new Promise((r) => { wake = r; }),
            this._wait(50),
          ]);
        } else {
          const cap = active.size ? 800 : gap > 60000 ? 30000 : 15000;
          await this._wait(Math.min(Math.max(120, gap), cap));
        }
      }
    };

    await loop();
  }

  _releaseSlots() {
    this._at = null;
    this._geoIdx = null;
    this._state = null;
    this._retries = null;
    this._countryList = [];
    this._shell = null;
    this._markers = new Map();
    this._retryList = [];
    this._stream = null;
    this._win = null;
    this._count = 0;
    this._retryCount = new Map();
    this._parked = new Map();
    this._edge = new Map();
    this._edgeNextAt = 0;
    this._edgeCount = new Map();
  }
}

/** Arm short tag for the sub1 prefix (`ctv` → `ctv`, `vta` → `vta`). */
const armTag = (arm) => String(arm || 'ctv').slice(0, 4);

/** One-shot markers for an identity: stable for the whole slot, so a retry
 * re-announces the same event instead of minting a second one. When the
 * template declares a promotion pool, the slot's drama is drawn here too (same
 * slot → same drama), so one channel signal mixes several landing links. */
function newMarkers(tpl, slotIndex = 0, key = 0, promo) {
  return {
    sub1: `flk-${armTag(tpl.arm)}-${crypto.randomBytes(5).toString('hex').slice(0, 8)}`,
    clickid: crypto.randomUUID(),
    promo: promo !== undefined ? promo : template.pickPromotion(tpl, slotIndex, key),
  };
}

/** Country index of every slot: the exact integer quota of `n` slots from
 * `weights` (max-remainder), expanded and shuffled so the mix matches the
 * weights without random drift. One byte per slot, so a multi-million-slot
 * task costs megabytes here instead of gigabytes of string references. */
function quotaIndex(count, weights, n) {
  const out = new Uint8Array(n);
  if (!n) return out;
  const k = Math.max(1, count | 0);
  const ws = weights.map((w) => Math.max(0, Number(w) || 0));
  const total = ws.reduce((a, b) => a + b, 0);
  const scaled = total > 0 ? ws.map((w) => (w / total) * n) : ws.map(() => n / ws.length);
  const quota = schedule.maxRemainder(scaled, n);
  let p = 0;
  for (let c = 0; c < k; c++) for (let m = 0; m < quota[c]; m++) out[p++] = c;
  for (let a = out.length - 1; a > 0; a--) {
    const j = Math.floor(Math.random() * (a + 1));
    const t = out[a];
    out[a] = out[j];
    out[j] = t;
  }
  return out;
}

/** Shell pool for one country: the intersection of the country's shells and
 * the template's `os` weights (a plain equal draw when the template has none),
 * or null when the country offers no shell of the template. */
function shellPool(tpl, cc) {
  const avail = schedule.shellsOf(cc);
  if (!avail.length) return null;
  const pref = tpl && tpl.os && typeof tpl.os === 'object' ? tpl.os : null;
  if (pref && Object.keys(pref).length) {
    const pool = avail
      .map((shell) => [shell, Math.max(0, Number(pref[shell]) || 0)])
      .filter(([, w]) => w > 0);
    if (pool.length) return pool;
    return null;
  }
  return avail.map((shell) => [shell, 1]);
}

/** Per-slot shell index, drawn from the slot's country and the template's os
 * weights (a per-slot weighted draw, so a country's mix stays true). `mobile`
 * slots get NO_SHELL; a ctv slot whose country offers no shell of the
 * template throws, naming the country. The country's pool is built once and
 * drawn per slot, so even a 50M-slot table pays O(1) per slot. */
function buildShells(tpl, geoIdx, countries, mobileOnly = false, mobileSlot = null) {
  const out = new Uint8Array(geoIdx.length);
  if (mobileOnly || (tpl.kind || 'ctv') === 'mobile') return out.fill(NO_SHELL);
  const pools = new Map(); // country index -> [[shellIdx, weight], ...]
  for (let i = 0; i < geoIdx.length; i++) {
    if (mobileSlot && mobileSlot(i)) {
      out[i] = NO_SHELL;
      continue;
    }
    const ci = geoIdx[i];
    let pool = pools.get(ci);
    if (!pool) {
      const cc = countries[ci];
      const list = shellPool(tpl, cc);
      if (!list) throw new Error(`${cc} 没有模板要求的外壳`);
      pool = list.map(([shell, w]) => [SHELLS.indexOf(shell), w]);
      pools.set(ci, pool);
    }
    let total = 0;
    for (const [, w] of pool) total += w;
    let hit = Math.random() * total;
    out[i] = pool[pool.length - 1][0];
    for (const [si, w] of pool) {
      hit -= w;
      if (hit < 0) {
        out[i] = si;
        break;
      }
    }
  }
  return out;
}

/** Count slots per shell index; mobile slots do not appear. */
function binShells(shells) {
  const bins = Array(SHELLS.length).fill(0);
  for (const s of shells) if (s < NO_SHELL) bins[s]++;
  return bins;
}

module.exports = { Run, reviveState, LIVE_STATES, SHELLS, NO_SHELL };
