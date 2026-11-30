'use strict';
/**
 * Sending ledger — one row per signal attempt, append-only.
 *
 * Rows keep the resolved request (URL/headers/body) as well as the reply, so a
 * "failed" can be re-read weeks later instead of guessed at. Aggregation is
 * done on read; the panel only ever asks for summaries.
 */
const store = require('./store');
const { CONFIG } = require('./config');

const STATUS = {
  sent: 'ok',
  failed: 'fail',
  error: 'err',
};

class Ledger {
  constructor(file = CONFIG.ledgerFile) {
    this.file = file;
    this.count = 0;
  }

  add(row) {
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
    };
    store.appendLine(this.file, rec);
    this.count++;
    if (this.count % 2000 === 0) store.trimLog(this.file, CONFIG.maxLedgerRows);
    return rec;
  }

  /** Newest-first slice, filtered. */
  list({ run, geo, status, template, offset = 0, limit = 100 } = {}) {
    let rows = this._all();
    if (run) rows = rows.filter((r) => r.run === run);
    if (geo) rows = rows.filter((r) => r.geo === geo);
    if (status) rows = rows.filter((r) => r.status === status);
    if (template) rows = rows.filter((r) => r.template === template);
    rows.reverse();
    return { total: rows.length, rows: rows.slice(offset, offset + limit) };
  }

  _all() {
    return store.readLines(this.file).map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  summary() {
    const rows = this._all();
    const s = {
      total: rows.length,
      ok: 0,
      fail: 0,
      err: 0,
      byGeo: {},
      byTemplate: {},
      byHour: Array(24).fill(0),
      byStatus: {},
      latency: { n: 0, sum: 0, max: 0 },
      recent: [],
    };
    for (const r of rows) {
      const key = r.status === 'sent' ? 'ok' : r.status === 'failed' ? 'fail' : 'err';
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
      const h = new Date(r.ts).getHours();
      if (Number.isInteger(h)) s.byHour[h]++;
      if (typeof r.ms === 'number') {
        s.latency.n++;
        s.latency.sum += r.ms;
        s.latency.max = Math.max(s.latency.max, r.ms);
      }
    }
    s.rate = s.total ? +(s.ok / s.total * 100).toFixed(2) : 0;    s.latency.avg = s.latency.n ? Math.round(s.latency.sum / s.latency.n) : 0;
    delete s.latency.sum;
    s.recent = rows.slice(-20).reverse();
    return s;
  }

  clear() {
    store.writeJson(`${this.file}.bak.json`, this._all().slice(-5000));
    require('fs').writeFileSync(this.file, '');
  }
}

module.exports = { Ledger, STATUS };
