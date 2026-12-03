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
};

module.exports = { CONFIG, ROOT, DATA };
