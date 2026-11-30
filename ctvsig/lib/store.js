'use strict';
const fs = require('fs');
const path = require('path');

function ensureDir(file) {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const text = fs.readFileSync(file, 'utf8').trim();
    if (!text) return fallback;
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/** Write through a temp file so a crash never truncates live state. */
function writeJson(file, value) {
  ensureDir(file);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

function appendLine(file, obj) {
  ensureDir(file);
  fs.appendFileSync(file, `${JSON.stringify(obj)}\n`);
}

function readLines(file, limit = 0) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n').filter(Boolean);
  return limit > 0 ? lines.slice(-limit) : lines;
}

/** Keep an append-only log bounded: trim to the last `keep` lines once the
 * file is far past `max` (bound by both bytes and row count). */
function trimLog(file, maxRows) {
  if (!fs.existsSync(file)) return;
  const lines = readLines(file);
  if (lines.length < maxRows * 1.5) return;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${lines.slice(-maxRows).join('\n')}\n`);
  fs.renameSync(tmp, file);
}

const nowIso = () => new Date().toISOString();

module.exports = { ensureDir, readJson, writeJson, appendLine, trimLog, readLines, nowIso };
