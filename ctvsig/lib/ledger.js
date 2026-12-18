'use strict';
/**
 * Sending ledger — one row per signal attempt, append-only.
 *
 * Rows keep the resolved request (URL/headers/body) as well as the reply, so a
 * "failed" can be re-read weeks later instead of guessed at. Everything is
 * scoped to a task: the panel only ever asks for one task's rows.
 *
 * Recording (`add(row, { persist, taskRows })`):
 *   - persist true  → row may hit disk (probes and 'all' tasks);
 *   - persist false → row stays in the in-memory ring only, `persisted: false`.
 *     Keeps the live view complete without growing the file.
 * Rows only reach disk while the guards below allow it, so one runaway task
 * cannot fill the volume:
 *   - per-task cap (`taskRows`): after that many persisted rows the task
 *     keeps counting in memory and the detail ring, disk stops growing;
 *   - disk water level (`CONFIG.minFreeBytes`): below it nothing persists
 *     (checked on a 30 s cache, so the send path pays almost nothing);
 *   - global cap (`CONFIG.maxLedgerRows`): the file is rewritten down to the
 *     newest cap rows once it exceeds cap * slack.
 * A skipped row is marked `persisted:false` with a `note`, so the panel can
 * say why.
 *
 * Task views:
 *   - `ringRows` — session rows of one task (its own bucket, last RING rows),
 *     for a task that is still running: nothing blocks on disk while signals
 *     flow, and a busy task never evicts another task's rows;
 *   - `runScan` — disk rows of one task (streamed once, cached per run id)
 *     merged with the session-only rows, for finished or archived tasks.
 */
const fs = require('fs');
const store = require('./store');
const { CONFIG } = require('./config');

const RING = 2000; // per task
const RING_TOTAL = 20000; // across all tasks, bounds session memory
const TRIM_SLACK = 1.25; // rewrite once at cap*slack, so trims are rare

/** Upstream headers worth keeping for a cache verdict (everything else is noise). */
const UPSTREAM_KEYS = ['x-cache', 'age', 'via', 'x-amz-cf-id', 'x-amz-cf-pop'];
const CACHE_STATES = new Set(['hit', 'miss', 'error']);

/** Keep only the evidence headers, lower-cased, each value clipped. */
function pickUpstream(headers) {
  if (!headers || typeof headers !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if (!UPSTREAM_KEYS.includes(key) || v == null) continue;
    out[key] = String(v).slice(0, 200);
  }
  return Object.keys(out).length ? out : null;
}

class Ledger {
  constructor(file = CONFIG.ledgerFile) {
    this.file = file;
    this.count = 0;
    this._trimming = false;
    // line count of the live file, so trimming never has to read it back
    this._lines = store.countLines(file);
    // byte size of the live file, for the 5 MiB hard cap
    this._bytes = (() => {
      try { return fs.statSync(file).size; } catch { return 0; }
    })();
    // newest-first session rows, one bucket per task ('all' and ephemeral
    // alike); Map order = least recently active task first, for global trim
    this._rings = new Map();
    this._ringCount = 0;
    // per-task count of session rows shed from the bucket, so the panel can
    // say "detail holds only the newest rows" instead of silently dropping;
    // the `Eph` map counts only rows that were never persisted (truly gone)
    this._ringDropped = new Map();
    this._ringDroppedEph = new Map();
    // per-run disk scans; dropped when that run gets a new row or is cleared
    this._runCache = new Map();
    // per-run session aggregates: complete counters for any task created in
    // this session, independent of the ring and of disk retention
    this._runAgg = new Map();
    // per-run count of persisted rows, for the per-task cap and so clearing a
    // task that never wrote to disk can skip the whole-file rewrite
    this._runPersisted = new Map();
    // rows adopted from disk at boot for a task rebuilt after a restart: the
    // pre-restart disk tail plus the disk row count, so a live task's detail
    // view and its per-task persist cap survive the restart (the session ring
    // and aggregates start empty in a new process)
    this._adopted = new Map();
    // disk water level, checked on a short cache
    this._volAt = 0;
    this._volOk = true;
  }

  /** Free space on the data volume, cached ~30 s. */
  volumeOk() {
    const now = Date.now();
    if (now - this._volAt < 30000) return this._volOk;
    this._volAt = now;
    try {
      store.ensureDir(this.file);
      const st = fs.statfsSync ? fs.statfsSync(require('path').dirname(this.file)) : null;
      this._volOk = !st || st.bavail * st.bsize >= CONFIG.minFreeBytes;
    } catch {
      this._volOk = true;
    }
    return this._volOk;
  }

  /** How many rows of `runId` reached disk this session. */
  persistedFor(runId) {
    return this._runPersisted.get(runId) || 0;
  }

  /**
   * Adopt a rebuilt task's disk history at boot, once. Seeds the session
   * aggregate (`_runAgg`), the per-task persist counter (`_runPersisted`, so
   * the taskRows cap continues where it stopped) and a newest-first disk tail
   * for the detail view. Without this, a task revived after a restart shows
   * zero counters and no rows until new sends land — the session-only view
   * loses every pre-restart record.
   */
  adoptRun(runId) {
    if (!runId || this._runAgg.has(runId) || this._adopted.has(runId)) return;
    const RETENTION = 1000;
    const rows = [];
    const s = this._blank();
    let total = 0;
    store.streamLines(this.file, (line) => {
      if (!line.includes(runId)) return;
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        return;
      }
      if (r && typeof r === 'object' && r.run === runId) {
        total++;
        this._tally(s, r);
        rows.push(r);
        if (rows.length > RETENTION) rows.splice(0, rows.length - RETENTION);
      }
    });
    this._runAgg.set(runId, s);
    this._runPersisted.set(runId, total);
    rows.sort((a, b) => (a.ts === b.ts ? 0 : a.ts < b.ts ? 1 : -1));
    this._adopted.set(runId, { rows, total });
  }

  /**
   * Filter + paginate one live task's rows: this session's ring (newest rows,
   * persisted or not) over the adopted pre-restart disk tail. `total` counts
   * every row that exists for the task (adopted disk rows + session rows);
   * `truncated` says the tail skipped older disk rows.
   */
  listLive(runId, opts = {}) {
    const ring = this.ringRows(runId);
    const adopted = this._adopted.get(runId);
    if (!adopted || !adopted.rows.length) return this._page(ring, opts);
    const merged = ring.concat(adopted.rows).sort((a, b) => (a.ts === b.ts ? 0 : a.ts < b.ts ? 1 : -1));
    const page = this._page(merged, opts);
    return {
      total: adopted.total + ring.length,
      rows: page.rows,
      scope: 'merged',
      truncated: adopted.total > adopted.rows.length,
    };
  }

  /**
   * Append one row. `persist` asks for disk; the guards may refuse, in which
   * case the row still lands in the session ring and counters with
   * `persisted:false` and a reason note.
   */
  add(row, { persist = true, taskRows = 0 } = {}) {
    const runId = row.run || null;
    let onDisk = Boolean(persist);
    let note = row.note || null;
    if (onDisk && !this.volumeOk()) {
      onDisk = false;
      note = note || '磁盘余量不足，未落盘';
    }
    if (onDisk && taskRows > 0 && runId && (this._runPersisted.get(runId) || 0) >= taskRows) {
      onDisk = false;
      note = note || `已到本任务落盘上限（${taskRows} 条），之后仅保留会话明细`;
    }
    const rec = {
      ts: store.nowIso(),
      run: runId,
      template: row.template || null,
      templateName: row.templateName || null,
      arm: row.arm || null,
      pid: row.pid || null,
      promotion: row.promotion || null,
      promotionName: row.promotionName || null,
      identity: row.identity || null,
      geo: row.geo || null,
      ip: row.ip || null,
      ipSource: row.ipSource || null,
      status: row.status || 'error',
      httpStatus: row.httpStatus ?? null,
      ms: row.ms ?? null,
      ok: Boolean(row.ok),
      problems: row.problems || [],
      body: (row.body || '').slice(0, 600),
      request: row.request || null,
      label: row.label || null,
      error: row.error || null,
      note,
      tz: row.tz || null,
      localHour: Number.isInteger(row.localHour) ? row.localHour : null,
      platform: row.platform || null,
      cacheState: CACHE_STATES.has(row.cacheState) ? row.cacheState : null,
      upstreamHeaders: pickUpstream(row.upstreamHeaders),
    };
    if (onDisk) {
      // hard byte cap: when the append would cross maxLedgerBytes, drop the
      // oldest rows first so the newest failures fit inside the cap
      // hard byte cap: trim BEFORE appending so file size + this row stays
      // within maxLedgerBytes (keep 10% headroom so trims are amortised)
      const cap = CONFIG.maxLedgerBytes;
      if (cap > 0 && !this._trimming) {
        const lineBytes = Buffer.byteLength(JSON.stringify(rec)) + 1;
        if (this._bytes + lineBytes > cap) {
          this.trimToBytes(Math.max(0, cap - lineBytes - Math.floor(cap * 0.1)));
        }
        if (this._bytes + lineBytes > cap) {
          onDisk = false;
          note = note || '账本已达 5MB 上限，本条未落盘';
        }
      }
      if (onDisk) {
        const written = store.appendLine(this.file, rec);
        this._bytes += written || 0;
        this.count++;
        this._lines++;
      } else {
        rec.persisted = false;
        rec.note = note || '未落盘（仅本会话内存）';
      }
    } else {
      rec.persisted = false;
      rec.note = note || '未落盘（仅本会话内存）';
    }
    // session rows, bucketed by task so a busy task never evicts another
    // task's detail; Map order = least recently active task first
    const key = runId || '';
    let bucket = this._rings.get(key);
    if (!bucket) {
      bucket = [];
      this._rings.set(key, bucket);
    } else {
      // refresh recency: trim sheds the least recently active bucket first
      this._rings.delete(key);
      this._rings.set(key, bucket);
    }
    bucket.unshift(rec);
    this._ringCount++;
    if (bucket.length > RING) {
      const shed = bucket.pop();
      this._ringCount--;
      this._ringDropped.set(key, (this._ringDropped.get(key) || 0) + 1);
      if (shed && shed.persisted === false) {
        this._ringDroppedEph.set(key, (this._ringDroppedEph.get(key) || 0) + 1);
      }
    }
    if (this._ringCount > RING_TOTAL) this._trimRings();
    if (runId) {
      this._runCache.delete(runId);
      if (onDisk) this._runPersisted.set(runId, (this._runPersisted.get(runId) || 0) + 1);
      let s = this._runAgg.get(runId);
      if (!s) {
        s = this._blank();
        this._runAgg.set(runId, s);
      }
      this._tally(s, rec);
    }
    // trim well past the cap rather than every few hundred rows: each trim
    // rewrites the whole file, so doing it rarely keeps the amortised cost
    // near zero while the file stays within cap * TRIM_SLACK rows
    if (this._lines > CONFIG.maxLedgerRows * TRIM_SLACK && !this._trimming) this.trim();
    return rec;
  }

  /**
   * Rewrite the ledger down to the newest `maxLedgerRows`. Runs off the send
   * path: the tail is copied to a temp file and swapped in, so a burst of
   * appends is never blocked on reading hundreds of megabytes back.
   */
  /** Rewrite the ledger down to the newest rows fitting in `maxBytes`
   * (defaults to 90% of the cap, so the next burst has headroom before the
   * next trim). The tail is copied to a temp file and swapped in. */
  trimToBytes(maxBytes = Math.floor(CONFIG.maxLedgerBytes * 0.9)) {
    if (!(CONFIG.maxLedgerBytes > 0)) return;
    this._trimming = true;
    try {
      const tmp = `${this.file}.${process.pid}.tmp`;
      const kept = store.copyTailBytes(this.file, tmp, Math.max(0, maxBytes));
      // the append descriptor pins the old inode; drop it before the swap
      store.releaseAppender(this.file);
      fs.renameSync(tmp, this.file);
      this._bytes = kept;
      this._lines = store.countLines(this.file);
      this._runCache.clear();
    } catch {
      /* a failed trim just means the file grows until the next attempt */
    } finally {
      this._trimming = false;
    }
  }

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
      try { this._bytes = fs.statSync(this.file).size; } catch { this._bytes = 0; }
      this._runCache.clear();
    } catch {
      /* a failed trim just means the file grows until the next attempt */
    } finally {
      this._trimming = false;
    }
  }

  /** Newest-first session rows of one task (ephemeral rows included). */
  ringRows(runId) {
    return (this._rings.get(runId) || []).slice();
  }

  /**
   * Shed oldest rows of the least recently active tasks until the global
   * session total fits. Called only when RING_TOTAL is crossed, so the common
   * path stays a plain unshift/pop.
   */
  _trimRings() {
    for (const [key, bucket] of this._rings) {
      while (this._ringCount > RING_TOTAL && bucket.length) {
        const shed = bucket.pop();
        this._ringCount--;
        this._ringDropped.set(key, (this._ringDropped.get(key) || 0) + 1);
        if (shed && shed.persisted === false) {
          this._ringDroppedEph.set(key, (this._ringDroppedEph.get(key) || 0) + 1);
        }
      }
      if (!bucket.length) this._rings.delete(key);
      if (this._ringCount <= RING_TOTAL) break;
    }
  }

  /** True when this task's session detail had to shed rows (still complete
   * counters via summaryFor). */
  ringCapped(runId) {
    return (this._ringDropped.get(runId) || 0) > 0;
  }

  /** Session rows of this task that were shed and never persisted — rows that
   * no longer exist anywhere, so the detail view must say it is partial. */
  ringLost(runId) {
    return this._ringDroppedEph.get(runId) || 0;
  }

  /** Fresh counter shape used by the session-per-run aggregates and scans. */
  _blank() {
    return {
      total: 0, ok: 0, fail: 0, err: 0,
      byGeo: {}, byArm: {}, byPid: {}, byPromotion: {}, byHour: Array(24).fill(0), byStatus: {},
      latency: { n: 0, sum: 0, max: 0 },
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
    if (r.arm) {
      s.byArm[r.arm] = s.byArm[r.arm] || { ok: 0, fail: 0, err: 0, total: 0 };
      s.byArm[r.arm][key]++;
      s.byArm[r.arm].total++;
    }
    if (r.promotion) {
      s.byPromotion[r.promotion] = s.byPromotion[r.promotion] || { ok: 0, fail: 0, err: 0, total: 0 };
      s.byPromotion[r.promotion][key]++;
      s.byPromotion[r.promotion].total++;
    }
    if (r.pid) {
      s.byPid[r.pid] = s.byPid[r.pid] || { ok: 0, fail: 0, err: 0, total: 0 };
      s.byPid[r.pid][key]++;
      s.byPid[r.pid].total++;
    }
    // prefer the household's own clock (recorded at send time); older rows
    // fall back to the sender's local hour
    const h = Number.isInteger(r.localHour) ? r.localHour : new Date(r.ts).getHours();
    if (Number.isInteger(h)) s.byHour[h]++;
    if (typeof r.ms === 'number') {
      s.latency.n++;
      s.latency.sum += r.ms;
      s.latency.max = Math.max(s.latency.max, r.ms);
    }
  }

  /** Summary shape shared by `summarize` and `runScan`. */
  _summaryOf(s) {
    return {
      total: s.total,
      ok: s.ok,
      fail: s.fail,
      err: s.err,
      rate: s.total ? +(s.ok / s.total * 100).toFixed(2) : 0,
      latency: { n: s.latency.n, avg: s.latency.n ? Math.round(s.latency.sum / s.latency.n) : 0, max: s.latency.max },
      byGeo: s.byGeo,
      byArm: s.byArm,
      byPid: s.byPid,
      byPromotion: s.byPromotion,
      byHour: s.byHour,
      byStatus: s.byStatus,
    };
  }

  /**
   * One streaming pass over the file for a finished/archived task: complete
   * counters over ALL of its rows, plus the newest `RETENTION` rows kept in
   * memory for the detail view. Streamed and cached per run id so a long
   * history (hundreds of thousands of rows) never spikes memory.
   */
  runScan(runId) {
    const hit = this._runCache.get(runId);
    if (hit) {
      this._runCache.delete(runId);
      this._runCache.set(runId, hit);
      return hit;
    }
    const RETENTION = 20000;
    const rows = [];
    const s = {
      total: 0, ok: 0, fail: 0, err: 0,
      byGeo: {}, byArm: {}, byPid: {}, byPromotion: {}, byHour: Array(24).fill(0), byStatus: {},
      latency: { n: 0, sum: 0, max: 0 },
    };
    let total = 0;
    const take = (r) => {
      total++;
      this._tally(s, r);
      rows.push(r);
      if (rows.length > RETENTION) rows.splice(0, rows.length - RETENTION);
    };
    store.streamLines(this.file, (line) => {
      if (!line.includes(runId)) return;
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        return;
      }
      if (r && typeof r === 'object' && r.run === runId) take(r);
    });
    for (const r of this._rings.get(runId) || []) if (r.persisted === false) take(r);
    // newest first: disk rows stream oldest→newest, ephemeral rows come in
    // bucket order, so sort explicitly rather than relying on push order
    rows.sort((a, b) => (a.ts === b.ts ? 0 : a.ts < b.ts ? 1 : -1));
    if (rows.length > RETENTION) rows.splice(RETENTION);
    const out = { rows, total, summary: this._summaryOf(s), truncated: rows.length < total };
    if (this._runCache.size >= 10) {
      const oldest = this._runCache.keys().next().value;
      this._runCache.delete(oldest);
    }
    this._runCache.set(runId, out);
    return out;
  }

  _page(rows, { status, offset = 0, limit = 100 } = {}) {
    let list = rows;
    if (status) list = list.filter((r) => r.status === status);
    return { total: list.length, rows: list.slice(offset, offset + limit) };
  }

  /** Filter + paginate one task's session rows (a running task). */
  listRing(runId, opts = {}) {
    return this._page(this.ringRows(runId), opts);
  }

  /** Filter + paginate a pre-selected row list (see runScan). */
  listRun(rows, opts = {}) {
    return this._page(rows, opts);
  }

  /**
   * Complete counters for a task created in this session — persisted and
   * session-only rows alike, independent of the ring size. `null` for tasks
   * from an earlier session (they are summarized from disk instead).
   */
  summaryFor(runId) {
    const s = this._runAgg.get(runId);
    return s ? this._summaryOf(s) : null;
  }

  /** Aggregate an arbitrary row slice (one task's rows) for the stats view. */
  summarize(rows) {
    const s = this._blank();
    for (const r of rows) this._tally(s, r);
    return this._summaryOf(s);
  }

  /** Drop every row of one task from the file, its bucket and the cache. */
  clearRun(runId) {
    const file = this.file;
    let removed = 0;
    let kept = 0;
    const bucket = this._rings.get(runId) || [];
    // Skip the whole-file rewrite only when no disk row can exist for this
    // task: the file is empty, or every row it produced this session was
    // ephemeral (an aggregate exists, but not one persisted row). An archived
    // task has no aggregate, so it always takes the scan path.
    const knownNoDiskRows = !fs.existsSync(file) || this._lines === 0
      || (this._runAgg.has(runId) && !this._runPersisted.has(runId));
    if (!knownNoDiskRows) {
      const tmp = `${file}.${process.pid}.tmp`;
      let batch = [];
      const out = fs.openSync(tmp, 'w');
      try {
        store.streamLines(file, (line) => {
          let r = null;
          try {
            r = JSON.parse(line);
          } catch {
            /* keep unreadable lines */
          }
          if (r && r.run === runId) {
            removed++;
            return;
          }
          batch.push(line);
          kept++;
          if (batch.length >= 2000) {
            fs.writeSync(out, batch.join('\n') + '\n');
            batch = [];
          }
        });
        if (batch.length) fs.writeSync(out, batch.join('\n') + '\n');
      } finally {
        fs.closeSync(out);
      }
      if (removed) {
        store.releaseAppender(file);
        fs.renameSync(tmp, file);
        this._lines = kept;
        try { this._bytes = fs.statSync(file).size; } catch { this._bytes = 0; }
      } else {
        // no rows of this task on disk: drop the copy instead of swapping
        try {
          fs.unlinkSync(tmp);
        } catch {
          /* already gone */
        }
      }
    }
    removed += bucket.filter((r) => r.persisted === false).length;
    this._ringCount -= bucket.length;
    this._rings.delete(runId);
    this._ringDropped.delete(runId);
    this._ringDroppedEph.delete(runId);
    this._runCache.delete(runId);
    this._runAgg.delete(runId);
    this._runPersisted.delete(runId);
    this._adopted.delete(runId);
    return removed;
  }
}

module.exports = { Ledger, RING };
