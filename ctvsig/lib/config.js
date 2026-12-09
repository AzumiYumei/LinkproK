'use strict';
/** Central paths and tunables. Everything is relative to the tool root so the
 * folder can be copied anywhere and still find its own state. */
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');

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
  templatesFile: path.join(DATA, 'templates.json'),
  ledgerFile: path.join(DATA, 'ledger.jsonl'),
  runsFile: path.join(DATA, 'runs.json'),
  timeout: Number(process.env.CTVSIG_TIMEOUT) || 25000,
  defaultConcurrency: 24,
  maxConcurrency: 400,
  /** Global ledger cap (rows kept on disk after a trim). Trim runs once the
   * file exceeds `maxLedgerRows * TRIM_SLACK`, so the file never holds much
   * more than the cap; each rewrite is amortised over that slack. */
  maxLedgerRows: num('CTVSIG_MAX_LEDGER_ROWS', 200000),
  /** Below this much free space on the data volume, rows stop hitting disk
   * (tasks keep their in-session counters and detail ring). */
  minFreeBytes: num('CTVSIG_MIN_FREE_BYTES', 512 * 1024 * 1024),
  /** Per-task detail cap default/max (rows persisted by one task; 0 = off). */
  defaultTaskRows: num('CTVSIG_TASK_ROWS', 5000),
  maxTaskRows: 200000,
  /** Civil days one task may span (window replacement). */
  maxDays: 30,
  /** Slot cap for one task. Slot tables are flat typed arrays (~12 B/slot:
   * timestamp 8 B + country/shell/state/tries 1 B each), so prepare() itself
   * stays small; the danger is the send phase, whose working set adds roughly
   * a constant +200 MB at full-throttle burst rates. Measured on the 384 MB
   * service: 1×10M burst peaks at ~357 MB (fits), 2×6M at ~388 MB (does not).
   * Default 10M keeps the worst measured burst inside the cap; 50M-slot tasks
   * (the old "if it parses, it fires") are rejected with a clear message. */
  maxCount: num('CTVSIG_MAX_COUNT', 10000000),
  /** Live-slot budget across all tasks that still hold a table (running or
   * stopped-but-resumable): their tables share one process, so the session
   * total — not any single task — is what must fit the cap. 10M ≈ 1×10M or
   * 2×5M burst measured safe; 12M measured over the red line. */
  maxLiveSlots: num('CTVSIG_MAX_LIVE_SLOTS', 10000000),
  /** Claim pool (residential IP ledger). `claimMaxPerDay` bounds the file
   * growth per day; each entry is ~45 B, so the default 200k ≈ 9 MB/day and
   * with the 96 h cooldown the file tops out around 36 MB. Set it below a
   * task's size and the tail of that task falls back to repeated synthetics. */
  claimIpsFile: path.join(DATA, 'claim-ips.json'),
  claimCooldownHours: num('CTVSIG_CLAIM_COOLDOWN_H', 96),
  claimMaxUsesPerIp: num('CTVSIG_CLAIM_MAX_USES', 1),
  claimMaxPerDay: num('CTVSIG_CLAIM_PER_DAY', 200000),
};

module.exports = { CONFIG, ROOT, DATA };
