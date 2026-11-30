'use strict';
/**
 * Append-only ledger, keyed on the correlation markers.
 *
 * A row records what was claimed (af_ip, identity, markers) and what came back.
 * `has()` is the resume guard: a marker that is already spent must never be
 * re-fired, because a second signal on the same IP+marker just shadows itself.
 */
const fs = require('fs');
const path = require('path');

class Ledger {
  constructor(file) {
    this.file = path.resolve(file || 'data/ledger.jsonl');
    this.seen = new Set(); // markers and clickids already spent
    this.rows = 0;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    if (fs.existsSync(this.file)) {
      for (const line of fs.readFileSync(this.file, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.rows++;
        try {
          const row = JSON.parse(line);
          if (row.sub1) this.seen.add(row.sub1);
          if (row.clickid) this.seen.add(row.clickid);
        } catch {
          /* skip torn line */
        }
      }
    }
  }

  has(...keys) {
    return keys.some((k) => k && this.seen.has(k));
  }

  add(row) {
    if (row.sub1) this.seen.add(row.sub1);
    if (row.clickid) this.seen.add(row.clickid);
    fs.appendFileSync(this.file, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`);
    this.rows++;
  }

  /** Last row matching a predicate, newest first. */
  lastWhere(pred) {
    if (!fs.existsSync(this.file)) return null;
    const lines = fs.readFileSync(this.file, 'utf8').split(/\r?\n/).filter((l) => l.trim());
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const row = JSON.parse(lines[i]);
        if (pred(row)) return row;
      } catch {
        /* skip */
      }
    }
    return null;
  }

  rowsOf(pred) {
    if (!fs.existsSync(this.file)) return [];
    const out = [];
    for (const line of fs.readFileSync(this.file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (pred(row)) out.push(row);
      } catch {
        /* skip */
      }
    }
    return out;
  }

  stats() {
    const out = { rows: 0, sent: 0, failed: 0, byApp: {}, byArm: {}, byGeo: {} };
    for (const row of this.rowsOf(() => true)) {
      out.rows++;
      if (row.status === 'sent') out.sent++;
      else out.failed++;
      const app = row.app || '??';
      out.byApp[app] = (out.byApp[app] || 0) + 1;
      const arm = row.arm || '??';
      out.byArm[arm] = (out.byArm[arm] || 0) + 1;
      const cc = row.geo || '??';
      out.byGeo[cc] = (out.byGeo[cc] || 0) + 1;
    }
    return out;
  }
}

module.exports = { Ledger };
