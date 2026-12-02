'use strict';
/**
 * Sending ledger — one row per signal attempt, append-only.
 *
 * Rows keep the resolved request (URL/headers/body) as well as the reply, so a
 * "failed" can be re-read weeks later instead of guessed at. Aggregation is
 * done on read; the panel only ever asks for summaries.
 *
 * Recording mode (`add(row, { persist })`):
 *   - persist true  → row hits disk (the default for probes and 'all' runs);
 *   - persist false → row only tally+ring, `persisted: false` flag. Keeps the
 *     session's live stats and the recent-log view complete without growing
 *     the file — after a restart only persisted rows remain, and `ephemeral`
 *     in the summary says how many session-only rows are in the counters.
 */
const fs = require('fs');
const store = require('./store');
const { CONFIG } = require('./config');

const STATUS = {
  sent: 'ok',
  failed: 'fail',
  error: 'err',
};

const RING = 2000;

class Ledger {
  constructor(file = CONFIG.ledgerFile) {
    this.file = file;
    this.count = 0;
    this._trimming = false;
    // line count of the live file, so trimming never has to read it back
    this._lines = store.countLines(file);
    this._stale = false;
    // rows tallied in memory but never written (recordMode 'fail'/'none');
    // counts only rows present in the live counters, so it resets whenever
    // those counters are rebuilt from disk (boot, trim) and on clear
    this._ephemeral = 0;
    this.agg = null;
    this._seed();
  }

  add(row, { persist = true } = {}) {
    const rec = {
      ts: store.nowIso(),
      run: row.run || null,
      template: row.template || null,
      templateName: row.templateName || null,
      identity: row.identity || null,
      geo: row.geo || null,
      ip: row.ip || null,
      ipSource: row.ipSource || null,
      proxy: row.proxy || null,
      status: row.status || 'error',
      httpStatus: row.httpStatus ?? null,
      ms: row.ms ?? null,
      ok: Boolean(row.ok),
      problems: row.problems || [],
      body: (row.body || '').slice(0, 600),
      request: row.request || null,
      label: row.label || null,
      error: row.error || null,
      note: row.note || null,
      tz: row.tz || null,
      localHour: Number.isInteger(row.localHour) ? row.localHour : null,
    };
    if (persist) {
      store.appendLine(this.file, rec);
      this.count++;
      this._lines++;
    } else {
      rec.persisted = false;
      this._ephemeral++;
    }
    this._tally(this.agg, rec);
    this.agg.recent.unshift(rec);
    if (this.agg.recent.length > RING) this.agg.recent.pop();
    // trim well past the cap rather than every 2000 rows: each trim rewrites
    // the whole file, so doing it rarely keeps the amortised cost near zero
    if (this._lines > CONFIG.maxLedgerRows * 1.25 && !this._trimming) this.trim();
    return rec;
  }

  /**
   * Rewrite the ledger down to the newest `maxLedgerRows`. Runs off the send
   * path: the tail is copied to a temp file and swapped in, so a burst of
   * appends is never blocked on reading hundreds of megabytes back.
   */
  trim() {
    this._trimming = true;
    const keep = CONFIG.maxLedgerRows;
    try {
      const tmp = `${this.file}.${process.pid}.tmp`;
      store.copyTail(this.file, tmp, keep);
      // the append descriptor pins the old inode; drop it before the swap
      store.releaseAppender(this.file);
      fs.renameSync(tmp, this.file);
      this._lines = keep;
      // counters described the pre-trim file. Rebuilding them costs a full
      // read, so mark stale and rebuild lazily on the next panel request
      // rather than stalling the send loop here.
      this._stale = true;
      // the ring may still hold rows the trim just dropped
      if (this.agg.recent.length > RING) this.agg.recent.length = RING;
    } catch {
      /* a failed trim just means the file grows until the next attempt */
    } finally {
      this._trimming = false;
    }
  }

  /** Newest-first slice, filtered. Served from the in-memory ring. */
  list({ run, geo, status, template, offset = 0, limit = 100 } = {}) {
    let rows = this.agg.recent;
    if (run) rows = rows.filter((r) => r.run === run);
    if (geo) rows = rows.filter((r) => r.geo === geo);
    if (status) rows = rows.filter((r) => r.status === status);
    if (template) rows = rows.filter((r) => r.template === template);
    return { total: rows.length, rows: rows.slice(offset, offset + limit) };
  }

  /** Totals are kept as running counters so a refresh never rescans the file. */
  _blank() {
    return {
      total: 0, ok: 0, fail: 0, err: 0, byGeo: {}, byTemplate: {},
      byHour: Array(24).fill(0), byStatus: {}, latency: { n: 0, sum: 0, max: 0 },
      rate: 0, recent: [],
    };
  }

  _tally(s, r) {
    const key = r.status === 'sent' ? 'ok' : r.status === 'failed' ? 'fail' : 'err';
    s.total++;
    s[key]++;
    s.byStatus[r.status] = (s.byStatus[r.status] || 0) + 1;
    const g = r.geo || '??';
    s.byGeo[g] = s.byGeo[g] || { ok: 0, fail: 0, err: 0, total: 0 };
    s.byGeo[g][key]++;
    s.byGeo[g].total++;
    const t = r.templateName || r.template || '?';
    s.byTemplate[t] = s.byTemplate[t] || { ok: 0, fail: 0, err: 0, total: 0 };
    s.byTemplate[t][key]++;
    s.byTemplate[t].total++;
    // prefer the household's own clock (recorded at send time); older rows
    // and rows without a tz fall back to the sender's local hour
    const h = Number.isInteger(r.localHour) ? r.localHour : new Date(r.ts).getHours();
    if (Number.isInteger(h)) s.byHour[h]++;
    if (typeof r.ms === 'number') {
      s.latency.n++;
      s.latency.sum += r.ms;
      s.latency.max = Math.max(s.latency.max, r.ms);
    }
  }

  /**
   * Rebuild counters from the file — once at boot, and after each trim.
   * Streamed line by line: after a long run the file approaches a gigabyte,
   * and reading it back as one string (plus a 500k-entry parsed array) would
   * spike the service straight past its memory cap. Only the newest `RING`
   * rows are kept for the panel.
   *
   * A rebuild only sees persisted rows, so counters lose any session-only
   * rows they held; `_ephemeral` resets with them so the count always matches
   * what the live counters actually include.
   */
  _seed() {
    this._stale = false;
    this._ephemeral = 0;
    const s = this._blank();
    let keep = [];
    store.streamLines(this.file, (line) => {
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        return;
      }
      if (!r || typeof r !== 'object') return;
      this._tally(s, r);
      keep.push(r);
      if (keep.length > RING * 2) keep.splice(0, keep.length - RING);
    });
    s.recent = keep.slice(-RING).reverse();
    this.agg = s;
  }

  summary() {
    if (this._stale) this._seed();
    const s = this.agg;
    const out = { ...s, byGeo: { ...s.byGeo }, byTemplate: { ...s.byTemplate } };
    out.rate = s.total ? +(s.ok / s.total * 100).toFixed(2) : 0;
    out.latency = {
      n: s.latency.n, avg: s.latency.n ? Math.round(s.latency.sum / s.latency.n) : 0, max: s.latency.max,
    };
    out.recent = s.recent.slice(0, 20);
    out.ephemeral = this._ephemeral;
    return out;
  }

  clear() {
    const tail = [];
    store.streamLines(this.file, (line) => {
      try {
        tail.push(JSON.parse(line));
      } catch {
        /* skip unreadable line */
      }
      if (tail.length > 10000) tail.splice(0, tail.length - 5000);
    });
    store.writeJson(`${this.file}.bak.json`, tail.slice(-5000));
    fs.writeFileSync(this.file, '');
    this._lines = 0;
    this._ephemeral = 0;
    this.agg = this._blank();
  }
}

module.exports = { Ledger, STATUS };
