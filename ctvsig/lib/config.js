'use strict';
/** Central paths and tunables. Everything is relative to the tool root so the
 * folder can be copied anywhere and still find its own state. */
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');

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
  maxLedgerRows: 500000,
};

module.exports = { CONFIG, ROOT, DATA };
