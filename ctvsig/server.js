'use strict';
/**
 * Zero-dependency HTTP API + static panel.
 *
 * Bind defaults to loopback: the panel drives real sends, so it should not be
 * exposed without intent.
 *
 * Everything is scoped to a task (`run`). Several tasks may run at once; each
 * keeps its own curve, counters, window and ledger rows. Task records survive
 * a restart (runs.json); a task that was running when the service stopped is
 * loaded back as `interrupted` so its rows stay viewable.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { URL } = require('url');
const { CONFIG } = require('./lib/config');
const store = require('./lib/store');
const { IdentityStore } = require('./lib/identities');
const { ClaimPool } = require('./lib/claimpool');
const { Ledger } = require('./lib/ledger');
const { CurveStore } = require('./lib/curves');
const curveLib = require('./lib/curve');
const presets = require('./lib/presets');
const template = require('./lib/template');
const appTemplate = require('./lib/apptemplate');
const mix = require('./lib/mix');
const seedApps = require('./lib/seed-apps');
const sdk = require('./lib/sdk');
const schedule = require('./lib/schedule');
const { shared: loadGovernor } = require('./lib/governor');
const { SystemMetrics } = require('./lib/sysmetrics');
const { Run, LIVE_STATES, reviveState, TASK_ROWS } = require('./lib/runner');

const WEB = path.resolve(__dirname, 'web');
const MAX_BODY = 8 * 1024 * 1024;
const ARCHIVE_LIMIT = 500;

const identities = new IdentityStore();
const pool = new ClaimPool();
const ledger = new Ledger();
const curves = new CurveStore();
/** Application templates: one app, several arms, one drama pool, one pid pool.
 * Seeded on first boot so the panel opens with FlickReels runnable as-is. The
 * single-arm template library is gone; `data/templates.json` is no longer read
 * (a v1 seed is upgraded in place and any other app gets a derived pid pool). */
let appTemplates = loadAppTemplates();
/** id -> Run (live) or plain snapshot (archive). */
const runs = new Map();
const clients = new Set();
/** Host/process/disk probe for the panel monitor (`GET /api/system`). */
const systemMetrics = new SystemMetrics({
  dataDir: CONFIG.data,
  ledgerFile: CONFIG.ledgerFile,
  rssBudgetBytes: CONFIG.rssBudgetBytes,
  minFreeBytes: CONFIG.minFreeBytes,
  maxLedgerBytes: CONFIG.maxLedgerBytes,
});

/** Current concurrency for the monitor: exact in-flight send count per live
 * task from each Run, paired with the governor's current ceiling/budget and
 * shed level. Archived records have no live sends and are left out. */
function concurrencySnapshot(now = Date.now()) {
  const gov = loadGovernor.snapshot(now);
  const limits = new Map((gov.tasks || []).map((t) => [t.id, t]));
  const tasks = [];
  let inflight = 0;
  for (const run of runs.values()) {
    if (typeof run.inFlight !== 'function' || !LIVE_STATES.has(run.state)) continue;
    const active = run.inFlight();
    const g = limits.get(run.id) || {};
    const def = run.def || {};
    inflight += active;
    tasks.push({
      id: run.id,
      name: def.name || def.appName || def.templateName || run.id,
      state: run.state,
      active,
      limit: g.limit != null ? g.limit : null,
      base: g.base != null ? g.base : def.concurrency != null ? def.concurrency : null,
      ramp: g.ramp != null ? g.ramp : null,
    });
  }
  tasks.sort((a, b) => b.active - a.active || String(a.name).localeCompare(String(b.name)));
  return {
    inflight,
    budget: gov.budget,
    rpsTarget: gov.rpsTarget,
    rpsLimit: gov.rpsLimit,
    rpsActual: gov.rpsActual,
    edgeState: gov.edgeState,
    edgeCoolRemainingMs: gov.edgeCoolRemainingMs,
    edgeTrips: gov.edgeTrips,
    edgeErrRate: gov.edgeErrRate,
    runs: tasks.length,
    tasks,
    level: gov.level,
    levelPct: gov.levelPct,
    clients: clients.size,
  };
}

function systemSnapshot(now = Date.now()) {
  return systemMetrics.snapshot({ concurrency: concurrencySnapshot(now) }, now);
}

/* ---------- helpers ---------- */

const acceptsGzip = (req) => /\bgzip\b/i.test(String(req?.headers?.['accept-encoding'] || ''));

const json = (res, code, obj, req = null) => {
  const raw = Buffer.from(JSON.stringify(obj), 'utf8');
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    vary: 'Accept-Encoding',
  };
  if (raw.length > 1024 && acceptsGzip(req)) {
    const gz = zlib.gzipSync(raw, { level: 6 });
    headers['content-encoding'] = 'gzip';
    headers['content-length'] = gz.length;
    res.writeHead(code, headers);
    return res.end(gz);
  }
  headers['content-length'] = raw.length;
  res.writeHead(code, headers);
  res.end(raw);
};
const sendCachedJson = (req, res, cacheObj) => {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    vary: 'Accept-Encoding',
  };
  if (cacheObj.gz && acceptsGzip(req)) {
    headers['content-encoding'] = 'gzip';
    headers['content-length'] = cacheObj.gz.length;
    res.writeHead(200, headers);
    return res.end(cacheObj.gz);
  }
  headers['content-length'] = cacheObj.raw.length;
  res.writeHead(200, headers);
  return res.end(cacheObj.raw);
};
const bad = (res, code, message, req = null) => json(res, code, { error: message }, req);

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('请求体不是 JSON'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Read the app template file; a missing file seeds the built-in FlickReels app
 * once. An explicitly empty array is kept — the operator deleted it.
 *
 * Three migrations run here so an existing deployment keeps working:
 *  - an untouched copy of the previous seed is upgraded to the current one;
 *  - an app without a pid pool gets one derived from its arm literals, and each
 *    arm's literal `pid` is rebound to `{{promo_pid}}` (the de facto pool before
 *    the pool existed);
 *  - pool weights saved as the old share numbers (`1` each) are rescaled to
 *    percent. A hand-edited app keeps everything else exactly as it is.
 */
function loadAppTemplates() {
  const file = CONFIG.appTemplatesFile;
  const raw = store.readJson(file, null);
  if (!Array.isArray(raw)) {
    const seeded = [appTemplate.normalizeApp(seedApps.flickreels())];
    store.writeJson(file, seeded);
    return seeded;
  }
  let migrated = false;
  const rows = raw.map((a) => {
    if (!a || typeof a !== 'object') return a;
    if (seedApps.isUntouchedV1(a) || seedApps.isUntouchedV2(a)) {
      migrated = true;
      const fresh = appTemplate.normalizeApp(seedApps.flickreels());
      // keep the operator's timestamps; the arms and pools are what the
      // migration is for
      fresh.createdAt = a.createdAt || fresh.createdAt;
      return fresh;
    }
    let next = a;
    if (!Array.isArray(next.pids) || !next.pids.length) {
      const pids = appTemplate.derivePids(next.arms);
      if (pids.length) {
        migrated = true;
        next = { ...next, pids };
      }
    }
    if (Array.isArray(next.pids) && next.pids.length) {
      const arms = rebindArmPids(next.arms);
      if (arms !== next.arms) {
        migrated = true;
        next = { ...next, arms };
      }
    }
    const pool = Array.isArray(next.promotions) ? next.promotions : [];
    const poolSum = pool.reduce((s, p) => s + Math.max(0, Number(p.weight) || 0), 0);
    // a legacy share pool (1 per row) sums to the row count; any pool whose
    // total is not a distribution is rescaled to percent, preserving ratios
    if (pool.length && Math.abs(poolSum - 100) > 0.5) {
      migrated = true;
      next = { ...next, promotions: appTemplate.scalePoolTo100(pool.map((p) => ({ ...p }))) };
    }
    const pidSum = (next.pids || []).reduce((s, p) => s + Math.max(0, Number(p.weight) || 0), 0);
    if ((next.pids || []).length && Math.abs(pidSum - 100) > 0.5) {
      migrated = true;
      next = { ...next, pids: appTemplate.scalePoolTo100(next.pids.map((p) => ({ ...p }))) };
    }
    return next;
  });
  if (migrated) store.writeJson(file, rows);
  return rows;
}

/** Rebind every arm's literal `pid` query value to the `{{promo_pid}}` binding,
 * returning the same object when nothing changed (so the caller can tell). */
function rebindArmPids(armsIn) {
  if (!armsIn || typeof armsIn !== 'object') return armsIn;
  let changed = false;
  const arms = {};
  for (const [arm, raw] of Object.entries(armsIn)) {
    if (!raw || !Array.isArray(raw.query)) {
      arms[arm] = raw;
      continue;
    }
    let hit = false;
    const query = raw.query.map(([k, v]) => {
      if (String(k).toLowerCase() !== 'pid') return [k, v];
      if (String(v).includes('{{promo_pid}}')) return [k, v];
      hit = true;
      return [k, '{{promo_pid}}'];
    });
    if (!hit) {
      arms[arm] = raw;
      continue;
    }
    changed = true;
    arms[arm] = { ...raw, query };
  }
  return changed ? arms : armsIn;
}

function saveAppTemplates() {
  store.writeJson(CONFIG.appTemplatesFile, appTemplates);
}

/** Persist the task records (cap the archive list). Called on create/end/del
 * and stop, and on a slow timer while a task runs, so a crash leaves a
 * checkpoint a restart can continue from instead of a lost task. A failed
 * write (a full disk, a transient IO error) must never take the service down
 * from a timer callback — the next progress tick retries it. */
function saveRuns() {
  try {
    const archive = [...runs.values()]
      .map(snapshotOf)
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
      .slice(0, ARCHIVE_LIMIT);
    store.writeJson(CONFIG.runsFile, archive);
  } catch (err) {
    console.error(`[runs] checkpoint failed: ${err && err.message}`);
  }
}

const snapshotOf = (r) => (typeof r.snapshot === 'function' ? r.snapshot() : r);

function briefSnapshot(r) {
  const snap = snapshotOf(r);
  const live = LIVE_STATES.has(snap.state);
  const def = snap.def || {};
  const curve = snap.curve || { mode: 'local' };
  const out = {
    id: snap.id,
    name: snap.name || null,
    templateId: snap.templateId,
    templateName: snap.templateName,
    app: snap.app || null,
    arms: Array.isArray(snap.arms)
      ? snap.arms.map((a) => ({
          arm: a.arm,
          kind: a.kind,
          planned: a.planned || 0,
          sent: a.sent || 0,
          failed: a.failed || 0,
          error: a.error || 0,
        }))
      : [],
    state: snap.state,
    startedAt: snap.startedAt,
    endedAt: snap.endedAt || null,
    def: {
      geoList: def.geoList,
      geoWeights: def.geoWeights,
      geoMode: def.geoMode,
      days: def.days,
      noise: def.noise,
      concurrency: def.concurrency,
      count: def.count,
    },
    curve: { mode: curve.mode || 'local', id: curve.id, name: curve.name, tz: curve.tz },
    stats: snap.stats,
    pending: snap.pending,
    progress: snap.progress,
    resumable: Boolean(snap.resumable),
    days: snap.days,
    tz: snap.tz,
    instant: Boolean(snap.instant),
    delivery: snap.delivery,
    timing: snap.timing,
  };
  if (live) {
    out.curveShape = snap.curveShape || null;
    out.expectBins = snap.expectBins;
    out.planBins = snap.planBins;
    out.actualBins = snap.actualBins;
    out.failBins = snap.failBins;
    out.nextAt = snap.nextAt;
    out.rangeStart = snap.rangeStart;
    out.rangeEnd = snap.rangeEnd;
  }
  return out;
}

let saveTimer = null;
/** Checkpoint a running task at most this often (a write is a full rewrite of
 * the small runs file, so per-event saving would be wasteful). */
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveRuns();
  }, 5000);
}

function broadcast(event) {
  if (event.type === 'end' || event.type === 'run-error') saveRuns();
  else if (event.type === 'progress') scheduleSave();
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) {
    try {
      // a stalled viewer must never back up the send loop: progress events are
      // full snapshots and slot events are cosmetic, so a slow client skips
      // frames instead of queueing megabytes inside the service
      if (res.writableLength > 1 << 20) continue;
      res.write(frame);
    } catch {
      clients.delete(res);
    }
  }
}

/* ---------- boot: restore runtime settings & task records ---------- */

(function loadRuntimeSettings() {
  const saved = store.readJson(CONFIG.settingsFile, null);
  if (saved && Number.isFinite(Number(saved.maxGlobalRps)) && Number(saved.maxGlobalRps) >= 0) {
    try {
      loadGovernor.setMaxRps(Number(saved.maxGlobalRps));
    } catch {
      /* keep env default */
    }
  }
})();

(function loadRuns() {
  const raw = store.readJson(CONFIG.runsFile, []);
  if (!Array.isArray(raw)) return;
  for (const snap of raw) {
    if (!snap || !snap.id) continue;
    // a task that was live at the crash is rebuilt from its checkpoint and
    // continued below; only a record that cannot be rebuilt falls back to a
    // plain (unresumable) archive entry
    if (LIVE_STATES.has(snap.state) || snap.state === 'interrupted') {
      // rebuildRun re-registers the task under the original id itself
      if (rebuildRun(snap)) continue;
    }
    // an archived record has no slot table in this process, so it can never
    // be resumed — only re-issued (rerun) from its frozen definition
    runs.set(snap.id, { ...snap, state: reviveState(snap.state), resumable: false });
  }
})();

/** Rebuild a task that was live when the process died, from its saved
 * snapshot. Reuses `startRun` for the frozen definition, then restores the id,
 * cursor and counters so the continuation picks up where the checkpoint was.
 * Returns null when the definition no longer plans (the record stays archived). */
function rebuildRun(snap) {
  try {
    const prev = runs.get(snap.id);
    runs.delete(snap.id);
    // pin the rebuilt plan to the task's original start so remaining slots keep
    // their planned instants instead of shifting to the restart moment
    const planBaseMs = snap.rangeStart ? Date.parse(snap.rangeStart) : null;
    const out = startRun({ ...snap.def, count: snap.def && snap.def.count }, { resume: true, planBaseMs });
    if (out.error) {
      if (prev) runs.set(snap.id, prev);
      return null;
    }
    // startRun registered the task under the freshly generated id; resumeFrom
    // then adopts the original one, so move the map key across as well or the
    // same task ends up listed twice (and persisted twice)
    runs.delete(out.run.id);
    out.run.resumeFrom(snap);
    runs.set(out.run.id, out.run);
    // the rebuilt task's pre-crash rows are on disk only: adopt them into the
    // session ledger so the detail view keeps its counters, rows and the
    // per-task persist cap instead of showing a fresh zeroed task
    ledger.adoptRun(snap.id);
    saveRuns();
    return out.run;
  } catch {
    return null;
  }
}

/* ---------- static ---------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const staticCache = new Map();

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.join(WEB, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(WEB)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('404');
  }
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('404');
  }
  if (stat.isDirectory()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('404');
  }
  let cached = staticCache.get(file);
  if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
    const raw = fs.readFileSync(file);
    const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    const gz = raw.length > 512 ? zlib.gzipSync(raw, { level: 6 }) : null;
    cached = { mtimeMs: stat.mtimeMs, size: stat.size, etag, raw, gz };
    staticCache.set(file, cached);
  }
  const mime = MIME[path.extname(file)] || 'application/octet-stream';
  if (req.headers['if-none-match'] === cached.etag) {
    res.writeHead(304, {
      etag: cached.etag,
      'cache-control': 'no-cache',
      vary: 'Accept-Encoding',
    });
    return res.end();
  }
  const headers = {
    'content-type': mime,
    'cache-control': 'no-cache',
    etag: cached.etag,
    vary: 'Accept-Encoding',
  };
  if (cached.gz && acceptsGzip(req)) {
    headers['content-encoding'] = 'gzip';
    headers['content-length'] = cached.gz.length;
    res.writeHead(200, headers);
    return res.end(cached.gz);
  }
  headers['content-length'] = cached.raw.length;
  res.writeHead(200, headers);
  return res.end(cached.raw);
}

/* ---------- task helpers ---------- */

/** Pending/in-flight rows of a task. A live task is served from the session
 * ring merged with its adopted pre-restart disk tail (never blocks on disk
 * per request); an archive from disk (streamed once, cached). */
function taskRows(run, { status, offset = 0, limit = 100 } = {}, scanCache = null) {
  const live = typeof run.snapshot === 'function' && LIVE_STATES.has(run.state);
  if (live) return { ...ledger.listLive(run.id, { status, offset, limit }) };
  const scan = scanCache || ledger.runScan(run.id);
  const page = ledger.listRun(scan.rows, { status, offset, limit });
  return { ...page, scope: 'disk', truncated: scan.truncated };
}

function taskDetail(run, query) {
  const snap = snapshotOf(run);
  const status = query.get('status') || null;
  const offset = Number(query.get('offset')) || 0;
  const limit = Math.min(Number(query.get('limit')) || 100, 500);
  const live = typeof run.snapshot === 'function' && LIVE_STATES.has(run.state);
  const scan = live ? null : ledger.runScan(run.id);
  const page = taskRows(run, { status, offset, limit }, scan);
  // counters: session aggregates when available (complete and cheap),
  // otherwise re-aggregated from the task's rows
  const summary = ledger.summaryFor(run.id) || (live ? ledger.summarize(ledger.ringRows(run.id)) : scan.summary);
  return {
    run: snap,
    ledger: { total: page.total, rows: page.rows, scope: page.scope, truncated: Boolean(page.truncated) },
    summary,
    sampled: live,
    // true when the session detail view had to shed rows: counters stay
    // complete, but the row list holds only the newest window
    capped: live && ledger.ringCapped(run.id),
    // ephemeral rows shed from the session and never persisted: gone for good,
    // so the detail list is genuinely partial (counters are not)
    lost: ledger.ringLost(run.id),
    // rows this task actually sent to disk this session, and its configured
    // cap — the panel says so instead of leaving the user guessing
    persisted: ledger.persistedFor(run.id),
    taskRows: TASK_ROWS,
    diskOk: ledger.volumeOk(),
    // process-wide load facts: the global in-flight budget, its current use,
    // and the memory-shedding level the governor is applying
    systemLoad: loadGovernor.snapshot(),
    runtime: snap.stats || null,
  };
}

/**
 * Validate a task definition and start it. Shared by create and rerun so a
 * re-issued task passes exactly the same checks as a fresh one. Returns
 * `{ run }` on success or `{ error, code }` for the caller to report.
 */
/**
 * Parse a geo target into `{ list, weights }`, or `{ error }`.
 * Accepts `geos=US:3,DE:1` (query) or a `geoList`/`geoWeights` pair (body,
 * rerun of a frozen def). An empty target means all markets by density.
 * Weights are positive numbers; a plain list is all ones.
 */
function parseGeos(raw, rawWeights) {
  const pairs = [];
  if (Array.isArray(raw)) {
    raw.forEach((cc, i) => pairs.push([String(cc), Array.isArray(rawWeights) ? rawWeights[i] : 1]));
  } else {
    for (const part of String(raw || '').split(',')) {
      const [cc, w] = part.split(':');
      if (cc && cc.trim()) pairs.push([cc.trim(), w === undefined ? 1 : Number(w)]);
    }
  }
  const seen = new Set();
  const list = [];
  const weights = [];
  for (const [ccRaw, w] of pairs) {
    const cc = ccRaw.trim().toUpperCase();
    if (!cc || seen.has(cc)) continue;
    seen.add(cc);
    list.push(cc);
    weights.push(Number.isFinite(Number(w)) && Number(w) > 0 ? Number(w) : 1);
  }
  // `all` (or an empty target) means every market, weighted by density
  const markets = sdk.geo.ccList();
  if (!list.length || (list.length === 1 && list[0] === 'ALL')) {
    return { list: markets.slice(), weights: markets.map((c) => Number(sdk.geo.MARKETS[c].density) || 1) };
  }
  if (list.length > 32) return { error: '地区最多 32 个', code: 400 };
  for (const cc of list) if (cc !== 'ALL' && !markets.includes(cc)) return { error: `未知地区: ${cc}`, code: 400 };
  if (list.includes('ALL')) {
    const i = list.indexOf('ALL');
    const w = weights[i];
    list.splice(i, 1);
    weights.splice(i, 1);
    const extra = Math.max(1, Number(w) || 1);
    for (const cc of markets) {
      if (seen.has(cc)) continue;
      list.push(cc);
      weights.push(extra);
    }
  }
  const ws = weights.map((w) => (Number.isFinite(Number(w)) && Number(w) > 0 ? Number(w) : 0));
  if (ws.every((w) => w === 0)) ws.fill(1);
  return { list, weights: ws };
}

function startRun(rawDef, { resume = false, planBaseMs = null } = {}) {
  const def = rawDef && typeof rawDef === 'object' ? rawDef : {};
  const appId = def.appTemplateId ? String(def.appTemplateId) : '';
  // the single-arm template library is gone: a task must name an app template.
  // An archived task without one cannot be reproduced, and saying so is
  // clearer than silently re-sending an approximation.
  if (!appId) {
    return {
      error: '任务必须来自应用模板（appTemplateId）。单臂模板已移除；旧模板请在「模板」页导入为应用后再建任务',
      code: 400,
    };
  }
  const count = Math.floor(Number(def.count));
  if (!Number.isFinite(count) || count < 1) return { error: 'count 必须 ≥ 1', code: 400 };
  if (count > CONFIG.maxCount) {
    return { error: `数量上限 ${CONFIG.maxCount}（当前 ${count}）；超大任务会把进程内存撑爆，请拆成多条任务`, code: 400 };
  }
  // every live task holds either a flat slot table (≈12 B/slot) or, for a
  // streaming task, one block window (`streamChunk`); sum what the session
  // still holds so N concurrent big tasks cannot add up past the memory
  // ceiling. A streaming task counts by its block footprint, not its count.
  // A restart rebuild is admitted regardless: the task already existed and
  // its checkpoint must not be dropped just because the budget is tight.
  const willStream = count > CONFIG.streamFrom;
  const footprint = (c) => (willStream ? Math.min(c, CONFIG.streamChunk) : c);
  let liveSlots = 0;
  for (const r of runs.values()) {
    if (typeof r.snapshot !== 'function') continue;
    if (r._stream) liveSlots += Math.min(r._count || 0, CONFIG.streamChunk);
    else if (r._at) liveSlots += r._count || 0;
  }
  if (!resume && liveSlots + footprint(count) > CONFIG.maxLiveSlots) {
    return { error: `并发槽位预算 ${CONFIG.maxLiveSlots} 已占 ${liveSlots}，再开 ${count} 条超预算；先跑完或删除已停任务，或拆小数量`, code: 400 };
  }

  // Resolve the source: an app template (one app, several arms, one drama pool,
  // one pid pool). An app run freezes the compiled arm templates, the arm mix,
  // the drama mix and the pid pool into its definition, so a rerun reproduces
  // exactly the same endpoints, arms, pids and landing links even after the app
  // library is edited or the app is deleted.
  let t = null;
  let appSnap = null;
  let armTpls = null;
  let frozenArmWeights = null;
  let frozenPromoMix = null;
  let frozenPidMix = null;
  let taskPids = null;
  if (appId) {
    let app;
    if (def.appSnapshot && typeof def.appSnapshot === 'object') {
      // rerun: the frozen subset of the app (chosen arms + mixed dramas + pids)
      app = def.appSnapshot;
    } else {
      app = appTemplates.find((x) => x.id === appId);
      if (!app) return { error: `应用模板不存在：${appId}`, code: 404 };
    }
    try {
      app = appTemplate.normalizeApp(app);
    } catch (err) {
      return { error: `应用模板无法解析：${err.message}`, code: 400 };
    }
    const bad = [];
    // a rerun reads back the frozen maps; a create sends percentages like
    // `{ctv: 50, vta: 30, cta: 20}` (and `{<pidId>: 100}`)
    const armMix = appTemplate.normalizeArmMix(def.armWeights, app, bad);
    const promoMix = appTemplate.normalizePromotionMix(def.promotionMix, app, bad);
    const pidMix = appTemplate.normalizePidMix(def.pidMix, app, bad);
    if (bad.length) return { error: bad.join('；'), code: 400 };
    const chosen = appTemplate.availableArms(app).filter((a) => armMix[a] > 0);
    if (!chosen.length) return { error: '至少选择一个已启用的信号臂', code: 400 };
    const mixRows = promoMix.length
      ? promoMix
      : app.promotions.map((p) => ({ id: p.id, weight: Math.max(0, Number(p.weight) || 100) }));
    taskPids = pidMix.length ? pidMix : appTemplate.defaultPoolMix(app.pids);
    try {
      armTpls = chosen.map((arm) =>
        appTemplate.armRunnerTemplate(app, arm, appTemplate.poolWithMix(app, arm, mixRows)));
    } catch (err) {
      return { error: `应用模板的 ${err.message}`, code: 400 };
    }
    // an arm that binds `{{promo_c}}` (or another drama field) has no drama
    // left to draw from an empty pool: it would send `c=`, naming nothing.
    // Refuse up front instead of burning slots on a request the endpoint
    // cannot attribute. The same rule holds for `{{promo_pid}}` and an empty
    // pid pool.
    if (!mixRows.length) {
      const empty = armTpls.find((tpl) => appTemplate.usesPromo(tpl));
      if (empty) {
        return {
          error: `应用「${app.name}」的剧集池为空：${String(empty.arm).toUpperCase()} 臂要发送剧集 c / deep link，请先在模板页添加剧集`,
          code: 400,
        };
      }
    }
    if (!taskPids.length) {
      const empty = armTpls.find((tpl) => appTemplate.usesPid(tpl));
      if (empty) {
        return {
          error: `应用「${app.name}」的 PID 池为空：${String(empty.arm).toUpperCase()} 臂要发送 pid，请先在模板页添加渠道 PID`,
          code: 400,
        };
      }
    }
    t = armTpls[0];
    // the snapshot is only the input needed to rebuild the same arms: the
    // chosen arms, the dramas this task sends and the pid rows it draws. The
    // whole app would bloat every archived task's record (and every /api/runs
    // poll) with the bits this task never uses.
    const kept = new Set(mixRows.map((r) => r.id));
    const keptPid = new Set(taskPids.map((r) => r.id));
    appSnap = {
      id: app.id,
      name: app.name,
      app: app.app,
      arms: Object.fromEntries(chosen.map((a) => [a, app.arms[a]])),
      pids: (app.pids || []).filter((p) => keptPid.has(p.id)),
      promotions: app.promotions.filter((p) => kept.has(p.id)),
      createdAt: app.createdAt,
    };
    frozenArmWeights = {};
    for (const a of chosen) frozenArmWeights[a] = armMix[a];
    frozenPromoMix = mixRows.filter((r) => r.weight > 0).map((r) => ({ id: r.id, weight: r.weight }));
    frozenPidMix = taskPids.filter((r) => r.weight > 0).map((r) => ({ id: r.id, weight: r.weight }));
  }

  // curve snapshot: 'local' (built-in local-hours shape), 'preset' (a
  // built-in SignalHub strategy, resolved by id and frozen), or 'custom'
  // (the task's own node list). Mode + nodes + tz are frozen into the task,
  // so editing or deleting the saved curve later never changes this task.
  // A snapshot that already carries frozen nodes (rerun of a past task) is
  // honored even if the preset id no longer resolves.
  const rawCurve = def.curve && typeof def.curve === 'object' ? def.curve : {};
  const frozen = Array.isArray(rawCurve.nodes) && rawCurve.nodes.length >= 2 ? rawCurve.nodes : null;
  const preset = rawCurve.mode === 'preset' ? presets.get(rawCurve.id) : null;
  if (rawCurve.mode === 'preset' && !preset && !frozen) return { error: '内置曲线不存在', code: 400 };
  let curve;
  if (preset) {
    curve = { mode: 'preset', id: preset.id, name: preset.name, tz: preset.tz, nodes: preset.curve };
  } else if (rawCurve.mode === 'preset' && frozen) {
    // the preset catalog dropped this id since the task ran; its frozen nodes
    // still reproduce the exact plan a rerun should follow
    let fnodes;
    try {
      fnodes = curveLib.normalizeNodes(frozen);
    } catch (err) {
      return { error: `曲线快照无法解析：${err.message}`, code: 400 };
    }
    curve = {
      mode: 'preset',
      id: rawCurve.id,
      name: String(rawCurve.name || rawCurve.id || '内置曲线').slice(0, 60),
      tz: typeof rawCurve.tz === 'string' && rawCurve.tz && schedule.isValidTz(rawCurve.tz) ? rawCurve.tz : null,
      nodes: fnodes,
    };
  } else if (rawCurve.mode === 'custom') {
    let nodes;
    try {
      nodes = curveLib.normalizeNodes(rawCurve.nodes || rawCurve.points || []);
    } catch (err) {
      return { error: err.message, code: 400 };
    }
    if (!nodes.some(([, w]) => w > 0)) return { error: '自定义曲线不能全为零', code: 400 };
    const tz = typeof rawCurve.tz === 'string' && rawCurve.tz ? rawCurve.tz : null;
    if (tz && !schedule.isValidTz(tz)) return { error: '曲线时区不是有效的 IANA 名称', code: 400 };
    curve = { mode: 'custom', name: String(rawCurve.name || '自定义曲线').slice(0, 60), tz, nodes };
  } else {
    curve = { mode: 'local', name: '按当地作息' };
  }

  // geo target: the frozen pair on a rerun, else a bare `geoMode` string from
  // older clients and tests, else all markets
  const geo = parseGeos(
    Array.isArray(def.geoList) && def.geoList.length ? def.geoList : def.geoMode,
    def.geoWeights,
  );
  if (geo.error) return { error: geo.error, code: geo.code };

  const days = Math.max(0, Math.min(CONFIG.maxDays, Math.floor(Number(def.days) || 0)));
  const noise = Math.max(0, Math.min(1, Number(def.noise) || 0));
  // fixed policy, not configurable: no retries, no top-up, only failed
  // signals recorded, exactly 1000 persisted rows per task
  const recordMode = 'fail';
  const taskRows = TASK_ROWS;
  const run = new Run({
    def: {
      ...def,
      name: String(def.name || '').slice(0, 60) || null,
      appTemplateId: appId || undefined,
      appName: appSnap ? appSnap.name : undefined,
      appSnapshot: appSnap || undefined,
      armWeights: frozenArmWeights || undefined,
      promotionMix: frozenPromoMix || undefined,
      pidMix: frozenPidMix || undefined,
      templateName: t.name,
      geoList: geo.list,
      geoWeights: geo.weights,
      curve,
      noise,
      days,
      recordMode,
      taskRows,
      retries: 0,
      topup: undefined,
      concurrency: Math.min(def.concurrency || CONFIG.defaultConcurrency, CONFIG.maxConcurrency),
      timeout: CONFIG.timeout,
    },
    template: t,
    arms: armTpls || undefined,
    armWeights: appId && frozenArmWeights ? frozenArmWeights : undefined,
    pids: taskPids || undefined,
    identities,
    ledger,
    pool,
    onEvent: broadcast,
  });
  try {
    run.prepare({ baseMs: planBaseMs });
  } catch (err) {
    return { error: err.message, code: 400 };
  }
  runs.set(run.id, run);
  saveRuns();
  // a rebuild is launched by the boot sequence once the server listens
  if (!resume) run.run().catch((err) => broadcast({ type: 'run-error', run: run.id, error: err.message }));
  return { run };
}

/* ---------- routes ---------- */

let metaCache = null;
let presetsCache = null;

async function route(req, res, url) {
  const { pathname } = url;
  const method = req.method.toUpperCase();

  if (method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write(': hi\n\n');
    clients.add(res);
    const beat = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      clearInterval(beat);
      clients.delete(res);
    });
    return;
  }

  /* -- system monitor: concurrency, loadavg, CPU, memory, disk -- */
  if (method === 'GET' && pathname === '/api/system') {
    return json(res, 200, systemSnapshot(), req);
  }

  if (method === 'POST' && pathname === '/api/system/rps') {
    const body = await readBody(req);
    const raw = body.maxGlobalRps ?? body.rps;
    const val = Number(raw);
    if (!Number.isFinite(val) || val < 0 || val > 5000) {
      return bad(res, 400, 'maxGlobalRps 必须是 0–5000 之间的数值（0 表示不限速）', req);
    }
    const applied = loadGovernor.setMaxRps(val);
    metaCache = null;
    store.writeJson(CONFIG.settingsFile, { maxGlobalRps: applied, updatedAt: store.nowIso() });
    return json(res, 200, { ok: true, maxGlobalRps: applied, concurrency: concurrencySnapshot() }, req);
  }

  /* -- meta -- */
  if (method === 'GET' && pathname === '/api/meta') {
    if (!metaCache) {
      const geos = sdk.geo.PACKS;
      const payload = {
        fields: template.keyCatalogSample(),
        platforms: ['tizen', 'webos', 'roku', 'androidtv', 'fireos'],
        geos: Object.keys(geos).map((cc) => ({
          cc,
          lang: geos[cc].lang,
          tz: [...new Set(geos[cc].cities.map((c) => c[1]))],
          brands: Object.keys(geos[cc].model),
        })),
        limits: { maxConcurrency: CONFIG.maxConcurrency, maxGlobalInflight: CONFIG.maxGlobalInflight, maxGlobalRps: CONFIG.maxGlobalRps, maxDays: CONFIG.maxDays, maxCount: CONFIG.maxCount, maxLiveSlots: CONFIG.maxLiveSlots, taskRows: TASK_ROWS },
      };
      const raw = Buffer.from(JSON.stringify(payload), 'utf8');
      metaCache = { raw, gz: raw.length > 1024 ? zlib.gzipSync(raw, { level: 6 }) : null };
    }
    return sendCachedJson(req, res, metaCache);
  }

  /* -- curves -- */
  if (pathname === '/api/curves' && method === 'GET') {
    return json(res, 200, { rows: curves.list() }, req);
  }

  if (pathname === '/api/curves' && method === 'POST') {
    const body = await readBody(req);
    const row = curves.save({
      id: body.id,
      name: body.name,
      tz: typeof body.tz === 'string' && body.tz ? body.tz : undefined,
      nodes: body.nodes || body.points,
    });
    return json(res, 200, { row }, req);
  }

  if (pathname.startsWith('/api/curves/') && method === 'DELETE') {
    const id = decodeURIComponent(pathname.split('/').pop());
    return json(res, 200, { ok: curves.remove(id) }, req);
  }

  /* -- built-in strategy curves (BLS ATUS-based) -- */
  if (pathname === '/api/presets' && method === 'GET') {
    if (!presetsCache) {
      const raw = Buffer.from(JSON.stringify({ source: presets.SOURCE, rows: presets.list() }), 'utf8');
      presetsCache = { raw, gz: raw.length > 1024 ? zlib.gzipSync(raw, { level: 6 }) : null };
    }
    return sendCachedJson(req, res, presetsCache);
  }

  /* -- app templates: one app, several arms, one drama pool, one pid pool -- */
  if (pathname === '/api/app-templates' && method === 'GET') {
    return json(res, 200, {
      rows: appTemplates.map((a) => ({
        ...a,
        armList: appTemplate.availableArms(a),
        armProfiles: appTemplate.APP_ARMS
          .filter((arm) => a.arms && a.arms[arm])
          .map((arm) => appTemplate.armProfile(a, arm)),
        poolSize: a.promotions.length,
        pidSize: a.pids.length,
      })),
    }, req);
  }

  if (pathname === '/api/app-templates' && method === 'POST') {
    const body = await readBody(req);
    const app = appTemplate.normalizeApp(body);
    const i = appTemplates.findIndex((x) => x.id === app.id);
    if (i >= 0) appTemplates[i] = app;
    else appTemplates.push(app);
    saveAppTemplates();
    return json(res, 200, { row: app });
  }

  if (pathname.startsWith('/api/app-templates/') && method === 'DELETE') {
    const id = decodeURIComponent(pathname.split('/').pop());
    appTemplates = appTemplates.filter((a) => a.id !== id);
    saveAppTemplates();
    return json(res, 200, { ok: true });
  }

  /** Per-arm request preview for one promotion, so the panel can show the
   * exact CTV/VTA/CTA URLs a task will send. `promotion` picks the row (the
   * first by default); `pid` picks the channel pid; `cc` picks the sample
   * country. A draft `app` in the body previews the unsaved editor buffer
   * instead of the stored copy. */
  if (pathname.endsWith('/app-preview') && pathname.startsWith('/api/app-templates/') && method === 'POST') {
    const id = decodeURIComponent(pathname.split('/')[3]);
    const stored = appTemplates.find((x) => x.id === id);
    if (!stored) return bad(res, 404, '应用模板不存在');
    const body = await readBody(req);
    let app = stored;
    if (body.app && typeof body.app === 'object') {
      try {
        app = appTemplate.normalizeApp({ ...body.app, id: stored.id });
      } catch (err) {
        return bad(res, 400, `草稿无法预览：${err.message}`);
      }
    }
    const cc = body.cc && String(body.cc).toLowerCase() !== 'all' ? String(body.cc) : undefined;
    const arms = [];
    // a representative pid row: the named one, else the pool's first
    const pidRow = (app.pids || []).find((p) => p.id === body.pid) || (app.pids || [])[0] || null;
    for (const armId of appTemplate.availableArms(app)) {
      const promo = app.promotions.find((p) => p.id === body.promotion) || app.promotions[0] || null;
      const armPool = promo ? appTemplate.poolWithMix(app, armId, [{ id: promo.id, weight: 1 }]) : [];
      let t;
      try {
        t = appTemplate.armRunnerTemplate(app, armId, armPool);
      } catch (err) {
        arms.push({ arm: armId, error: err.message });
        continue;
      }
      // the arm renders `{{promo_*}}`; with no drama the preview would show an
      // empty `c=` and look like a valid request, so say why
      if (!promo && appTemplate.usesPromo(t)) {
        arms.push({ arm: armId, error: `剧集池为空，${armId.toUpperCase()} 臂的剧集参数会渲染为空；先添加剧集` });
        continue;
      }
      if (!pidRow && appTemplate.usesPid(t)) {
        arms.push({ arm: armId, error: `PID 池为空，${armId.toUpperCase()} 臂的 pid 参数会渲染为空；先添加渠道 PID` });
        continue;
      }
      // A TV arm's platform/category come from the *shell* the task draws, and a
      // CDN/attribution backend reads those as the device context. Minting a
      // shell-less TV identity here would preview `af_source_platform=android`
      // + `category=set_top_box` (the SDK default), which no slot of this task
      // sends — for the verified arm that difference is exactly the measured
      // context. Draw the same shell a slot would.
      const pick = t.kind === 'mobile' ? null : schedule.pickShell(t, cc, true);
      const identity = sdk.generate({ country: cc, kind: t.kind, os: pick ? pick.shell : undefined, seed: 20261211 });
      if (promo) template.applyPromotion(identity, appTemplate.promoWithPid(armPool[0] || promo, pidRow));
      const built = template.build(t, identity);
      arms.push({
        arm: armId,
        kind: t.kind,
        name: t.name,
        method: built.method,
        url: built.url,
        headers: built.headers,
        body: built.body,
        promotion: promo ? promo.id : null,
        pid: pidRow ? pidRow.pid : null,
        shell: pick ? pick.shell : null,
        osFallback: Boolean(pick && pick.fallback),
      });
    }
    return json(res, 200, {
      app: { id: app.id, name: app.name, arms: appTemplate.availableArms(app), promotions: app.promotions, pids: app.pids },
      arms,
    });
  }

  /** Exact quota preview for a task's mixes: how many slots each arm, each
   * drama and each pid gets for a given count. The pid pool has its own layout,
   * independent of the drama pool. */
  if (pathname.endsWith('/mix') && pathname.startsWith('/api/app-templates/') && method === 'POST') {
    const id = decodeURIComponent(pathname.split('/')[3]);
    const app = appTemplates.find((x) => x.id === id);
    if (!app) return bad(res, 404, '应用模板不存在');
    const body = await readBody(req);
    const badList = [];
    const count = Math.max(1, Math.floor(Number(body.count) || 1));
    const armMix = appTemplate.normalizeArmMix(body.armWeights, app, badList);
    const promoMix = appTemplate.normalizePromotionMix(body.promotionMix, app, badList);
    const pidMix = appTemplate.normalizePidMix(body.pidMix, app, badList);
    if (badList.length) return bad(res, 400, badList.join('；'));
    const plan = appTemplate.mixPlan(app, count, armMix, pidMix);
    const rows = promoMix.length
      ? promoMix
      : app.promotions.map((p) => ({ id: p.id, weight: Math.max(0, Number(p.weight) || 1) }));
    // an empty pool has no drama quota to lay out; `layout` would fall back to
    // a single synthetic weight and index past `rows`, so answer with none
    const byId = new Map();
    if (rows.length) {
      // drama quotas from the same coprime-stride layout the runner applies to
      // the pool, so the preview number is literally the slot count a task fires
      const layout = mix.layout(rows.map((r) => Math.max(0, Number(r.weight) || 0)), count);
      layout.quota.forEach((q, i) => byId.set(rows[i].id, q));
    }
    return json(res, 200, {
      count,
      arms: plan.arms.map((a) => ({ arm: a, weight: armMix[a], planned: plan.counts[a] })),
      promotions: app.promotions
        .filter((p) => byId.has(p.id))
        .map((p) => ({ id: p.id, name: p.name, weight: rows.find((r) => r.id === p.id).weight, planned: byId.get(p.id) })),
      pids: plan.pids.map((p) => ({ id: p.id, pid: p.pid, name: p.name, cPrefix: p.cPrefix, weight: p.weight, planned: p.planned })),
    });
  }

  /** Probe one arm of an app template for real. Each arm keeps its own shape
   * (a CTV arm mints a TV device, a VTA/CTA arm a handset), so an unverified
   * arm can be checked before a task relies on it. `arm` is required: a
   * combined probe that fires three requests at once would burn three
   * identities and hide which one answered. */
  if (pathname.endsWith('/probe') && pathname.startsWith('/api/app-templates/') && method === 'POST') {
    const id = decodeURIComponent(pathname.split('/')[3]);
    const app = appTemplates.find((x) => x.id === id);
    if (!app) return bad(res, 404, '应用模板不存在');
    const body = await readBody(req);
    const armId = String(body.arm || '').trim();
    if (!appTemplate.APP_ARMS.includes(armId)) return bad(res, 400, `请指定要试发的信号臂：${appTemplate.APP_ARMS.join('/')}`);
    if (!appTemplate.availableArms(app).includes(armId)) return bad(res, 400, `该应用没有启用的 ${armId} 臂`);
    const geo = body.geo ? String(body.geo).toUpperCase() : null;
    if (geo && !sdk.geo.pack(geo)) return bad(res, 400, `未知国家 ${geo}`);
    const t = appTemplate.probeTemplate(app, armId);
    const dramas = app.promotions || [];
    const promo = body.promotion
      ? dramas.find((p) => p.id === body.promotion)
      : dramas[0];
    // a named drama that is not in the pool is a typo, not "use the first one":
    // probing the wrong drama would answer for a request no task will send
    if (body.promotion && !promo) return bad(res, 400, `剧集 ${body.promotion} 不在应用模板的剧集池`);
    if (!promo && appTemplate.usesPromo(t)) {
      return bad(res, 400, `应用「${app.name}」的剧集池为空：${armId.toUpperCase()} 臂要发送剧集 c / deep link，先添加剧集再试发`);
    }
    // a probe of a pooled-pid arm must carry a real pid, or it would send
    // `pid=` and answer for a request no task sends
    const pids = app.pids || [];
    const pidRow = body.pid ? pids.find((p) => p.id === body.pid || p.pid === body.pid) : pids[0];
    if (body.pid && !pidRow) return bad(res, 400, `PID ${body.pid} 不在应用模板的 PID 池`);
    if (!pidRow && appTemplate.usesPid(t)) {
      return bad(res, 400, `应用「${app.name}」的 PID 池为空：${armId.toUpperCase()} 臂要发送 pid，先添加渠道 PID 再试发`);
    }
    t.promotions = promo ? appTemplate.poolWithMix(app, armId, [{ id: promo.id, weight: 1 }]) : [];
    const probePromo = t.promotions[0] ? appTemplate.promoWithPid(t.promotions[0], pidRow) : null;
    if (probePromo) t.promotions = [probePromo];
    const pick = t.kind === 'mobile' ? null : schedule.pickShell(t, geo, true);
    // a TV arm has no shell to send with in a country that sells none; a
    // handset arm never needs one
    const poisoned = geo && t.kind !== 'mobile' && !pick;
    let identity = null;
    let out = { ok: false, status: 'error', httpStatus: 0, ms: 0, body: '', problems: [], request: null };
    const ip = geo ? pool.reserve(geo) : undefined;
    let ipUsed = false;
    try {
      identity = identities.mint({
        geo, kind: t.kind, os: pick ? pick.shell : undefined, ip,
        ipSource: ip ? 'pool' : undefined,
      });
      if (poisoned) {
        out.problems = [`${geo} 没有可用外壳`];
      } else {
        ipUsed = true;
        const markers = t.promotions && t.promotions[0] ? { promo: t.promotions[0] } : undefined;
        out = await require('./lib/sender').sendSignal({ tpl: t, identity, markers, timeout: CONFIG.timeout });
      }
    } catch (err) {
      out.problems = [`身份生成失败：${err.message}`];
    }
    if (ip && !ipUsed) pool.release(geo, ip);
    if (pick && pick.fallback) out.osFallback = true;
    const localHour = identity ? schedule.localHourOf(identity.tz) : 0;
    ledger.add({
      run: 'probe', template: t.id, templateName: t.name, arm: armId,
      promotion: promo ? promo.id : null, promotionName: promo ? promo.name : null,
      pid: pidRow ? pidRow.pid : null,
      identity: identity ? identity.id : null,
      geo: identity ? identity.geo : geo, platform: identity ? identity.platform : null,
      ip: identity ? identity.ip : null, ipSource: identity ? identity.ip_source : null, status: out.status,
      httpStatus: out.httpStatus, ms: out.ms, ok: out.ok, problems: out.problems, body: out.body, request: out.request,
      cacheState: out.cacheState || null, upstreamHeaders: out.upstreamHeaders || null,
      tz: identity ? identity.tz || null : null, localHour,
    });
    return json(res, 200, { ...out, arm: armId, promotion: promo ? promo.id : null, pid: pidRow ? pidRow.pid : null, identity, localHour });
  }

  /* -- runs (tasks) -- */
  if (pathname === '/api/runs' && method === 'GET') {
    const brief = url.searchParams.get('brief') === '1';
    const rawLimit = Number(url.searchParams.get('limit'));
    let rows = [...runs.values()]
      .map(brief ? briefSnapshot : snapshotOf)
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
    if (Number.isFinite(rawLimit) && rawLimit > 0) rows = rows.slice(0, Math.floor(rawLimit));
    return json(res, 200, { rows }, req);
  }

  if (pathname === '/api/runs' && method === 'POST') {
    const out = startRun(await readBody(req));
    if (out.error) return bad(res, out.code, out.error, req);
    return json(res, 200, { run: out.run.snapshot() }, req);
  }

  if (pathname.startsWith('/api/runs/')) {
    const parts = pathname.split('/').filter(Boolean); // ['api','runs','<id>', ...]
    const rid = decodeURIComponent(parts[2] || '');
    const run = runs.get(rid);
    const sub = parts[3] || '';

    if (!run) return bad(res, 404, '任务不存在');

    if (sub === 'stop' && method === 'POST') {
      if (typeof run.stop === 'function') run.stop();
      saveRuns();
      return json(res, 200, { run: snapshotOf(run) });
    }

    // continue a stopped task from where it stopped (same slot table)
    if (sub === 'resume' && method === 'POST') {
      if (LIVE_STATES.has(run.state)) return bad(res, 400, run.state === 'stopping' ? '任务正在停止，稍等片刻再继续' : '任务仍在进行');
      if (typeof run.resume !== 'function') return bad(res, 400, '任务记录不在本会话中，无法继续；可用「重来」重新发起');
      if (!run.canResume()) return bad(res, 400, '没有可继续的剩余槽位；要整条重发请用「重来」');
      run.resume();
      saveRuns();
      run.run().catch((err) => broadcast({ type: 'run-error', run: run.id, error: err.message }));
      return json(res, 200, { run: snapshotOf(run) });
    }

    // re-issue an ended task: a new task with the same definition (frozen
    // curve) planned from now. Works for finished, stopped,
    // interrupted and archived records alike.
    if (sub === 'rerun' && method === 'POST') {
      if (LIVE_STATES.has(run.state)) return bad(res, 400, '任务还在进行，先停止再重来');
      const snap = snapshotOf(run);
      const out = startRun(snap.def);
      if (out.error) return bad(res, out.code, out.error);
      return json(res, 200, { run: out.run.snapshot(), from: snap.id });
    }

    if (sub === 'ledger' && method === 'DELETE') {
      const removed = ledger.clearRun(rid);
      return json(res, 200, { ok: true, removed });
    }

    if (sub === '' && method === 'GET') {
      return json(res, 200, taskDetail(run, url.searchParams), req);
    }

    if (sub === '' && method === 'DELETE') {
      if (typeof run.snapshot === 'function' && LIVE_STATES.has(run.state)) {
        return bad(res, 400, '任务还在运行，先停止再删除');
      }
      runs.delete(rid);
      const removed = ledger.clearRun(rid);
      saveRuns();
      return json(res, 200, { ok: true, removed });
    }

    return bad(res, 404, '未找到接口');
  }

  /* -- scheduling preview (local-hours shape, strategy preset, or saved/custom nodes) -- */
  if (pathname === '/api/schedule' && method === 'GET') {
    const { searchParams } = url;
    const geo = parseGeos(searchParams.get('geos') || searchParams.get('geo'));
    if (geo.error) return bad(res, 400, geo.error);
    const count = Math.min(Math.max(Number(searchParams.get('count')) || 240, 1), 20000);
    const days = Math.max(1, Math.min(CONFIG.maxDays, Math.floor(Number(searchParams.get('days')) || 1)));
    const countries = geo.list;
    const preset = presets.get(searchParams.get('preset'));
    const savedId = searchParams.get('curve');
    const saved = savedId ? curves.get(savedId) : null;
    const noise = Math.max(0, Math.min(1, Number(searchParams.get('noise')) || 0));
    const tzQ = searchParams.get('tz');
    let cv = { mode: 'local' };
    if (preset) cv = { mode: 'preset', tz: preset.tz, nodes: preset.curve };
    else if (saved) cv = { mode: 'custom', tz: tzQ || saved.tz, nodes: saved.nodes };
    try {
      const plan = schedule.planTask({ countries, weights: geo.weights, count, days, baseMs: Date.now(), curve: cv, noise });
    return json(res, 200, {
        geos: geo.list.map((c, i) => `${c}:${geo.weights[i]}`).join(','),
        days: plan.days,
        tz: plan.tz,
        preset: preset ? preset.id : null,
        curve: saved ? saved.id : null,
        noise,
        bins: plan.bins,
        // the same two numbers a task's snapshot carries, so the preview and
        // the task detail chart are built from one source and look the same
        expect: plan.expect,
        instant: plan.instant,
        // burst mode has no civil span, so there is no "now" on the clock
        nowHour: plan.instant ? null : +schedule.hourFracAt(plan.tz, Date.now()).toFixed(3),
        perDay: plan.perDay.map((d) => ({ start: new Date(d.start).toISOString(), end: new Date(d.end).toISOString(), count: d.count })),
        rangeStart: new Date(plan.startMs).toISOString(),
        rangeEnd: new Date(plan.endMs).toISOString(),
      }, req);
    } catch (err) {
      return bad(res, 400, err.message);
    }
  }

  return bad(res, 404, '未找到接口');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || `${CONFIG.bind}:${CONFIG.port}`}`);
  try {
    if (url.pathname.startsWith('/api/')) return await route(req, res, url);
    if (req.method !== 'GET') return bad(res, 405, '只支持 GET');
    return serveStatic(req, res, url.pathname);
  } catch (err) {
    if (!res.headersSent) bad(res, 400, err.message);
  }
});

function start() {
  return new Promise((resolve) => {
    // drop cooled-down, fully-spent claims once per boot so the file shrinks
    // on its own; the reserve path cannot afford a full sweep
    pool.prune();
    server.listen(CONFIG.port, CONFIG.bind, () => {
      console.log(`ctvsig → http://${CONFIG.bind}:${CONFIG.port}`);
      // continue every task the crash interrupted: a restart must never be a
      // reason for a task to stop on its own
      for (const r of runs.values()) {
        if (typeof r.run !== 'function' || r.state !== 'running') continue;
        r.run().catch((err) => broadcast({ type: 'run-error', run: r.id, error: err.message }));
      }
      resolve(server.address());
    });
  });
}

module.exports = { start, server, identities, ledger, curves, parseGeos };

if (require.main === module) start();
