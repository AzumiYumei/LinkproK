'use strict';
/**
 * Run director: turns a run definition into a paced signal stream.
 *
 * A run has a template, a slot count, and a policy (which countries, which
 * proxies, pace, recording mode). Slots live in flat typed arrays — one
 * timestamp, country index, state byte and retry counter per slot — so a
 * multi-million-slot run costs ~12 bytes per slot instead of a heap object per
 * slot and stays inside the service memory cap. When spreading, the timestamp
 * table is built by `schedule.planWindow` in non-decreasing order and weighted
 * by each country's local viewing curve, so the dispatcher walks it with a
 * single cursor and never rescans millions of slots. Each signal mints its
 * identity at send time and lets it go when the exchange ends, so memory and
 * disk stay flat no matter how many slots a run holds — and with
 * `recordMode: 'fail'`/`'none'` the disk cost drops further still.
 *
 * Failure of one slot never stops the run: bad proxies are parked by the pool
 * and the slot is retried on another egress, up to `retries`. Retries sit in a
 * small side list keyed by their next attempt time, which keeps the main
 * table sorted.
 */
const { sendSignal } = require('./sender');
const { Governor, STATE } = require('./proxy');
const schedule = require('./schedule');

const PENDING = 0;
const RUNNING = 1;
const RETRY = 2;
const DONE = 3;

class Run {
  constructor({ def, template, identities, proxies, ledger, onEvent }) {
    this.id = `run_${Date.now().toString(36)}`;
    this.def = def;
    this.tpl = template;
    this.identities = identities;
    this.proxies = proxies;
    this.ledger = ledger;
    this.onEvent = onEvent || (() => {});
    this.governor = new Governor(def.perProxyRps || 1.5);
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
    // planned vs actual distribution over local hours [0..23]; planBins is
    // filled by prepare() when spreading, actualBins by _fire() as signals go
    this.planBins = Array(24).fill(0);
    this.actualBins = Array(24).fill(0);
    this.recordMode = ['all', 'fail', 'none'].includes(this.def.recordMode) ? this.def.recordMode : 'all';
  }

  /** Build the slot table. Nothing is minted yet — a slot only carries the
   * country it must egress from and the moment it matures. The identity is
   * made inside `_fire` once the proxy is chosen, so memory and disk stay flat
   * no matter how many slots a run holds.
   *
   * When `spread` is on, maturities come from `schedule.planWindow`: slot
   * density follows the viewing curve of the run's countries at their own
   * local clock, so a burst looks like households in their evening. With
   * `spread` off, slots follow the fixed `delayMs` gap (or fire at once). */
  prepare() {
    const { count, geoMode, spread, delayMs, retries } = this.def;
    const cc = !geoMode || geoMode === 'all' ? null : String(geoMode).toUpperCase();
    const reachable = [...new Set(this.proxies.usable(cc).map((p) => p.geo).filter(Boolean))];
    const countries = cc ? [cc] : reachable.length ? reachable : [null];
    const n = Math.max(0, Math.floor(Number(count) || 0));
    const base = Date.now();
    // shape the window from both size and pace: a batch that can drain in one
    // concurrency wave gets a short window, a big one stretches across the hour
    const spreadHours = Math.max(0, Number(this.def.spreadHours) || schedule.autoSpreadHours(n, this.def.concurrency));
    this._countries = countries;
    this._count = n;
    this._maxRetries = Math.max(0, Math.min(255, Math.floor(retries ?? 1)));
    this._retryList = [];
    const geoIdx = new Uint16Array(n);
    const state = new Uint8Array(n);
    const tries = new Uint8Array(n);
    let at;
    if (spread) {
      // curve-weighted plan: density follows each country's local viewing
      // clock (see lib/schedule.js), and the table stays non-decreasing so
      // the dispatcher keeps its single-cursor walk
      const plan = schedule.planWindow({ countries, count: n, baseMs: base + 1500, spanMs: Math.max(3000, spreadHours * 3600 * 1000 - 1500) });
      at = plan.at;
      this.planBins = plan.bins;
    } else {
      at = new Float64Array(n);
      if (Number(delayMs) > 0) {
        // human jitter inside the requested gap; ±40% of one gap keeps rows
        // in order (step stays positive) while the spacing still reads as a gap
        const step = Number(delayMs);
        for (let i = 0; i < n; i++) at[i] = base + (i + (Math.random() * 0.8 - 0.4)) * step;
      } else {
        at.fill(base);
      }
      this.planBins = Array(24).fill(0);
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
      stats: { ...this.stats },
      pending: this._pending,
      planBins: this.planBins.slice(),
      actualBins: this.actualBins.slice(),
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
      /* a broken listener must not kill the run */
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
    const proxy = this.proxies.pick(this.governor, geo);
    // an empty pool means "send direct"; af_ip is still declared from a
    // synthetic identity for the slot's country
    const proxyKey = proxy ? proxy.key : null;
    // mint here, not in prepare(): the identity must match whatever exit this
    // slot actually got. A pinned proxy keeps its real IP and its own country.
    // It is not stored on the slot — the signal carries it, then it goes.
    const identity = this.identities.mint({
      geo: proxy && proxy.geo ? proxy.geo : geo,
      ipProxy: proxy && proxy.ip ? proxy.ip : undefined,
      kind: this.tpl.kind || 'ctv',
    });
    if (proxy && proxy.geo && geo && proxy.geo !== geo) {
      // the identity was minted for the proxy's country; the slot asked for
      // another. Noted for the panel, the pair itself stays aligned.
      proxy.proxyMismatch = true;
    }
    if (proxy) {
      this.proxies.inflight(proxyKey, 1);
      this.proxies.markUsed(proxyKey);
    }
    // household's clock at departure, for the actual-hour histogram
    const localHour = schedule.localHourOf(identity.tz);
    let out;
    try {
      out = await sendSignal({
        tpl: this.tpl,
        identity,
        proxy: proxyKey,
        timeout: this.def.timeout || 25000,
      });
    } finally {
      if (proxy) this.proxies.inflight(proxyKey, -1);
    }
    // an unreachable proxy is taken out of rotation immediately
    if (proxy && out.status === 'error' && /proxy|connect|tls|timeout/i.test(out.problems.join(' '))) {
      this.proxies.setState(proxyKey, STATE.bad);
    }

    // actual local-hour histogram: what the household's clock read when the
    // signal left, whether a row is kept or not (counted from the departure
    // hour captured before the request)
    this.actualBins[localHour]++;

    // recording policy:
    //   'all'  → every row to disk;
    //   'fail' → only failures/errors to disk;
    //   'none' → nothing to disk.
    // In every mode the row is tallied in memory, so the session's stats,
    // recent list and live feed stay complete; rows below the mode's bar are
    // marked `persisted:false` and vanish on restart.
    const toDisk = this.recordMode === 'all' || (this.recordMode === 'fail' && !out.ok);
    const row = this.ledger.add({
      run: this.id,
      template: this.tpl.id,
      templateName: this.tpl.name,
      identity: identity.id,
      geo: identity.geo,
      ip: identity.ip,
      ipSource: identity.ip_source,
      proxy: proxyKey,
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
    this._event('slot', {
      slot: i,
      status: out.status,
      httpStatus: out.httpStatus,
      ms: out.ms,
      geo: identity.geo,
      label: identity.label,
      problems: out.problems,
      localHour,
      persisted: toDisk,
      row,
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
    this._event('end', { stats: { ...this.stats }, state: this.state });
    // a finished run releases its (multi-megabyte) slot table; a stopped one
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

module.exports = { Run };
