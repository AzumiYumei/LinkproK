'use strict';
/** Central paths and tunables. Everything is relative to the tool root so the
 * folder can be copied anywhere and still find its own state. */
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
// `CTVSIG_DATA` relocates the whole state dir (tests run against a temp copy);
// without it everything stays relative to the tool root so the folder can be
// copied anywhere and still find its own state.
const DATA = process.env.CTVSIG_DATA ? path.resolve(process.env.CTVSIG_DATA) : path.join(ROOT, 'data');

const num = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};

const CONFIG = {
  root: ROOT,
  data: DATA,
  port: Number(process.env.CTVSIG_PORT) || 8787,
  bind: process.env.CTVSIG_BIND || '127.0.0.1',
  curvesFile: path.join(DATA, 'curves.json'),
  appTemplatesFile: path.join(DATA, 'app-templates.json'),
  ledgerFile: path.join(DATA, 'ledger.jsonl'),
  runsFile: path.join(DATA, 'runs.json'),
  settingsFile: path.join(DATA, 'settings.json'),
  timeout: Number(process.env.CTVSIG_TIMEOUT) || 25000,
  keepAlive: process.env.CTVSIG_KEEP_ALIVE !== '0',
  defaultConcurrency: 24,
  /** Per-task concurrency ceiling (the panel input and the runner both clamp
   * to it). Set high enough for 500+ concurrent sends; the load governor still
   * shares one process-wide in-flight budget across live tasks. */
  maxConcurrency: num('CTVSIG_MAX_CONCURRENCY', 2000),
  /** Global ledger cap (rows kept on disk after a trim). Trim runs once the
   * file exceeds `maxLedgerRows * TRIM_SLACK`, so the file never holds much
   * more than the cap; each rewrite is amortised over that slack. */
  maxLedgerRows: num('CTVSIG_MAX_LEDGER_ROWS', 200000),
  /** Hard size cap for the ledger file: only failed signals are recorded and
   * the file is kept within this many bytes (5 MiB). When an append would
   * cross the cap the oldest rows are dropped so the newest failures fit. */
  maxLedgerBytes: num('CTVSIG_MAX_LEDGER_BYTES', 5 * 1024 * 1024),
  /** Below this much free space on the data volume, rows stop hitting disk
   * (tasks keep their in-session counters and detail ring). */
  minFreeBytes: num('CTVSIG_MIN_FREE_BYTES', 512 * 1024 * 1024),
  /** Process-wide in-flight budget shared by every running task: a task's own
   * concurrency is its ceiling, the governor divides the budget across the
   * live tasks (fair floor + borrow of idle capacity) and ramps fresh tasks
   * up instead of injecting their full concurrency at once. */
  maxGlobalInflight: num('CTVSIG_MAX_GLOBAL_INFLIGHT', 1000),
  /** Process-wide steady request-rate ceiling (requests/sec; 0 = unlimited).
   * Measured inflection on the cloud egress against CloudFront is ~135-140 RPS;
   * 120 RPS keeps a ~12-15% margin while preventing catch-up bursts, and the
   * governor locks onto sustainable throughput via ceiling-aware cruise control.
   * Can be adjusted dynamically at runtime without restarting active tasks. */
  maxGlobalRps: num('CTVSIG_MAX_GLOBAL_RPS', 120),
  /** Initial quiet period (ms) when `x-cache: error` bursts trip the edge
   * circuit breaker (0 = disabled). Short drain window followed by probing. */
  edgeCooldownMs: num('CTVSIG_EDGE_COOLDOWN_MS', 5000),
  /** Interval (ms) between single-slot probes while the edge circuit is
   * recovering after cooldown. */
  edgeProbeMs: num('CTVSIG_EDGE_PROBE_MS', 2000),
  /** RSS bytes the load governor treats as the red line (0 = off): past the
   * shed thresholds the governor scales every task's ceiling down (60% ->
   * 30% -> 10%) and recovers one level per probe, so the process sheds load
   * before the cgroup kills it. The deployed unit sets this to its 384M cap. */
  rssBudgetBytes: num('CTVSIG_RSS_BUDGET', 0),
  /** Per-task detail cap default/max (rows persisted by one task; 0 = off). */
  defaultTaskRows: num('CTVSIG_TASK_ROWS', 5000),
  maxTaskRows: 200000,
  /** Civil days one task may span (window replacement). */
  maxDays: 30,
  /** Slot cap for one task. Beyond `streamFrom` slots a task switches to the
   * span-block streaming planner (lib/stream.js): only one block (`streamChunk`)
   * of slot rows is materialized at a time, so a 100M-slot task holds the same
   * ~tens of MB working set as a small one — the flat ~12 B/slot table is what
   * forced the old 10M cap and cannot be raised by itself (100M × 12 B ≈ 1.2 GB
   * against a 384 MB envelope). Per-country quotas are also clamped to each
   * country's enumerable address capacity and the shortfall redistributed, so a
   * task up to the total owned capacity (≈360.9M across 26 markets) never
   * repeats an IP; 150M leaves headroom below that ceiling. */
  maxCount: num('CTVSIG_MAX_COUNT', 150000000),
  /** Task count at which the runner stops materializing the whole slot table
   * and starts streaming span blocks. Kept below the old hard cap so every
   * task above it is memory-flat; smaller tasks keep the classic path. */
  streamFrom: num('CTVSIG_STREAM_FROM', 2000000),
  /** Slots per burst-mode stream block (8 B timestamp + 3×1 B geo/shell/state
   * rows ≈ 11 B/slot). The block the runner holds in `_win` is the streaming
   * task's resident working set — 500k ≈ 5.5 MB per task, so several large
   * tasks fit beside each other under the service memory cap; planning cost
   * stays trivial because blocks are materialized one at a time. */
  streamChunk: num('CTVSIG_STREAM_CHUNK', 500000),
  /** Live-slot budget across all tasks that still hold a table or a stream
   * plan (running or stopped-but-resumable): their tables share one process,
   * so the session total — not any single task — is what must fit the cap.
   * A materialized task counts by its count; a streaming task counts by its
   * block footprint (`streamChunk`), since that is all it can hold. */
  maxLiveSlots: num('CTVSIG_MAX_LIVE_SLOTS', 10000000),
  /** Claim pool (residential IP ledger). `claimMaxPerDay` bounds the file
   * growth per day; each entry is ~45 B, so the default 200k ≈ 9 MB/day and
   * with the 96 h cooldown the file tops out around 36 MB. Set it below a
   * task's size and the tail of that task falls back to repeated synthetics. */
  claimIpsFile: path.join(DATA, 'claim-ips.json'),
  claimCooldownHours: num('CTVSIG_CLAIM_COOLDOWN_H', 96),
  claimMaxUsesPerIp: num('CTVSIG_CLAIM_MAX_USES', 1),
  claimMaxPerDay: num('CTVSIG_CLAIM_PER_DAY', 200000),
  /** In-memory/file claim entries cap (0 = no cap). Entries are kept newest
   * first and the oldest are rotated out past this cap: 600k+ entries used to
   * exhaust the 192 MB service heap during boot/flush on long-running tasks.
   * 250k entries ≈ 11 MB JSON + ~35 MB JS heap. */
  claimMaxEntries: num('CTVSIG_CLAIM_MAX_ENTRIES', 250000),
  /** Debounce for flushing the claim pool to disk (the whole state is
   * re-serialised per flush; see claimpool.js). */
  claimFlushMs: num('CTVSIG_CLAIM_FLUSH_MS', 10000),
};

module.exports = { CONFIG, ROOT, DATA };
