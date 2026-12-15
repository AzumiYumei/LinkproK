'use strict';
const fs = require('fs');
const path = require('path');
const { StringDecoder } = require('string_decoder');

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

/**
 * Feed every line of `file` to `onLine` without ever holding the whole file in
 * memory. Needed for large ledgers: reading a gigabyte-plus append log back as
 * one string is exactly the kind of spike the service memory cap cannot take.
 */
function streamLines(file, onLine) {
  if (!fs.existsSync(file)) return;
  const dec = new StringDecoder('utf8');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    let carry = '';
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      const text = carry + dec.write(buf.subarray(0, n));
      let start = 0;
      for (;;) {
        const idx = text.indexOf('\n', start);
        if (idx < 0) break;
        const line = text.slice(start, idx);
        if (line) onLine(line);
        start = idx + 1;
      }
      carry = text.slice(start);
    }
    if (carry) onLine(carry);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Append stream for hot logs. `fs.appendFileSync` opens and closes the file on
 * every row, which costs ~0.7ms on Windows and caps throughput around 1400/s.
 * Keeping one descriptor open makes an append a single write.
 */
const openAppenders = new Map();

function appendLine(file, obj) {
  ensureDir(file);
  let fd = openAppenders.get(file);
  if (fd === undefined) {
    fd = fs.openSync(file, 'a');
    openAppenders.set(file, fd);
  }
  const line = `${JSON.stringify(obj)}\n`;
  fs.writeSync(fd, line);
  return Buffer.byteLength(line);
}

/** Drop a cached descriptor — needed before replacing the file under it. */
function releaseAppender(file) {
  const fd = openAppenders.get(file);
  if (fd === undefined) return;
  try {
    fs.closeSync(fd);
  } catch {
    /* already gone */
  }
  openAppenders.delete(file);
}

/** Count lines without splitting the whole file into one giant string. */
function countLines(file) {
  if (!fs.existsSync(file)) return 0;
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (!size) return 0;
    const buf = Buffer.allocUnsafe(1 << 20);
    let lines = 0;
    let pos = 0;
    let lastByte = 0x0a;
    while (pos < size) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (!n) break;
      for (let i = 0; i < n; i++) if (buf[i] === 0x0a) lines++;
      lastByte = buf[n - 1];
      pos += n;
    }
    // a trailing unterminated line still counts as one
    if (lastByte !== 0x0a) lines++;
    return lines;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Copy the last `keep` lines of `src` to `dest`, scanning backwards from the
 * end in growing chunks so a multi-hundred-megabyte log is never fully in
 * memory. The cut always lands on a line start.
 */
function copyTail(src, dest, keep) {
  if (!fs.existsSync(src)) {
    fs.writeFileSync(dest, '');
    return 0;
  }
  const fd = fs.openSync(src, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const total = countLines(src);
    if (total <= keep) {
      fs.writeFileSync(dest, size ? fs.readFileSync(src) : '');
      return total;
    }
    let start = 0;
    let chunk = 1 << 16;
    let lines = 0;
    let pos = size;
    scan: while (pos > 0) {
      const span = Math.min(chunk, pos);
      pos -= span;
      const b = Buffer.allocUnsafe(span);
      fs.readSync(fd, b, 0, span, pos);
      for (let i = span - 1; i >= 0; i--) {
        if (b[i] !== 0x0a) continue;
        lines++;
        // one newline beyond the kept rows marks the boundary
        if (lines > keep) {
          start = pos + i + 1;
          break scan;
        }
      }
      chunk = Math.min(chunk * 2, 1 << 24);
    }
    const out = fs.openSync(dest, 'w');
    try {
      const b = Buffer.allocUnsafe(1 << 24);
      let at = start;
      while (at < size) {
        const n = fs.readSync(fd, b, 0, Math.min(b.length, size - at), at);
        if (!n) break;
        fs.writeSync(out, b, 0, n);
        at += n;
      }
    } finally {
      fs.closeSync(out);
    }
    return keep;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Copy the newest part of `src` to `dest` bounded by BYTES: keep the trailing
 * whole lines that fit in `maxBytes` (a hard size cap for the ledger). The
 * cut always lands on a line start.
 */
function copyTailBytes(src, dest, maxBytes) {
  if (!fs.existsSync(src)) {
    fs.writeFileSync(dest, '');
    return 0;
  }
  const fd = fs.openSync(src, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size <= maxBytes) {
      fs.writeFileSync(dest, size ? fs.readFileSync(src) : '');
      return size;
    }
    // start somewhere in the last maxBytes, then advance to the next line start
    let start = size - Math.max(0, maxBytes);
    const probe = Buffer.allocUnsafe(Math.min(1 << 16, size - start));
    fs.readSync(fd, probe, 0, probe.length, start);
    const nl = probe.indexOf(0x0a);
    if (nl < 0) {
      // a single line longer than the budget: drop it entirely
      start = size;
    } else {
      start += nl + 1;
    }
    const out = fs.openSync(dest, 'w');
    try {
      const b = Buffer.allocUnsafe(1 << 20);
      let at = start;
      while (at < size) {
        const n = fs.readSync(fd, b, 0, Math.min(b.length, size - at), at);
        if (!n) break;
        fs.writeSync(out, b, 0, n);
        at += n;
      }
    } finally {
      fs.closeSync(out);
    }
    return size - start;
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = {
  ensureDir, readJson, writeJson, appendLine, releaseAppender, trimLog, readLines, nowIso,
  countLines, copyTail, copyTailBytes, streamLines,
};
