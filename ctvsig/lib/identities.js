'use strict';
/**
 * Identity store — a thin ring over the `geoidentity` SDK.
 *
 * Generation itself lives in the standalone SDK (see lib/sdk.js for the
 * resolution order); this class only:
 *   - mints one record per signal, at the moment of sending, never persisted;
 *   - keeps a small in-memory ring so the panel can show recent rows;
 *   - guards against recent ip|ua repeats for *synthetic* addresses only
 *     (a pinned proxy exit repeats by definition).
 * `consumed` records stay for audit.
 */
const store = require('./store');
const sdk = require('./sdk');
const { CONFIG } = require('./config');

const MAX_RECORDS = 20000;

class IdentityStore {
  constructor(file = CONFIG.identitiesFile) {
    this.file = file;
    // legacy file is read once if present, purely so nothing looks lost
    const raw = store.readJson(file, []);
    this.records = Array.isArray(raw) ? raw : [];
    this.byId = new Map(this.records.map((r) => [r.id, r]));
    this._seen = new Set();
    this._seenOrder = [];
  }

  /**
   * One identity, made at the moment of sending and never written to disk. A
   * run of 50M therefore leaves no identity file: the ledger row carries the
   * ip/geo/label for audit, and the copy exists only for one exchange.
   *
   * opts: cc/geo (country), kind ('ctv'|'mobile'), os (TV shell),
   *       ipProxy (real proxy exit — wins and pins the country's ISP shape),
   *       ip (literal address), used=false for previews.
   */
  mint(opts = {}) {
    const cc = opts.cc || opts.geo || undefined;
    // a pinned proxy exit must be a dotted quad; anything else falls back to
    // a synthetic address rather than sending a malformed X-Forwarded-For
    const pinned = sdk.util.isIPv4(opts.ipProxy) ? opts.ipProxy : undefined;
    const gen = () => sdk.generate({
      country: cc,
      kind: opts.kind,
      os: opts.os,
      ip: pinned || opts.ip,
    });
    let rec = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      rec = gen();
      // a pinned proxy exit repeats by definition; only synthetic IPs need dedup
      if (pinned || !this._seen.has(`${rec.ip}|${rec.ua}`)) break;
    }
    this.remember(rec, opts.used !== false);
    return rec;
  }

  /** Put a record in the in-memory ring, evicting the oldest past the cap. */
  remember(rec, used = true) {
    if (used) rec.consumed = true;
    const key = `${rec.ip}|${rec.ua}`;
    this._seen.add(key);
    this._seenOrder.push(key);
    if (this._seenOrder.length > MAX_RECORDS) this._seen.delete(this._seenOrder.shift());
    // legacy records loaded from file are not re-added; drop them as we go
    this.records.push(rec);
    this.byId.set(rec.id, rec);
    while (this.records.length > MAX_RECORDS) {
      const gone = this.records.shift();
      this.byId.delete(gone.id);
    }
  }

  _save() {
    // nothing persisted any more; kept for callers that expect the name
  }

  /**
   * Generate `count` records for inspection. Provisional: they are *not*
   * persisted and not reserved — a run mints its own. Handy for previewing what
   * a country yields. `proxy` (a pool item with .ip/.geo) pins the IP to the
   * real exit and the country to where that exit lives.
   */
  generate(count, opts = {}) {
    const n = Math.max(1, Math.min(5000, Number(count) || 1));
    const list = opts.proxies && opts.proxies.length ? opts.proxies : null;
    const out = [];
    for (let i = 0; i < n; i++) {
      const proxy = list ? list[i % list.length] : null;
      const rec = this.mint({
        cc: proxy && proxy.geo ? proxy.geo : opts.geo || opts.cc,
        os: opts.os,
        kind: opts.kind,
        ipProxy: proxy && proxy.ip ? proxy.ip : undefined,
        ip: proxy ? undefined : opts.ip,
        used: false,
      });
      if (proxy) {
        rec.proxy = proxy.key;
        rec.label = `${rec.label} · ${proxy.geo || '??'}`;
      }
      out.push(rec);
    }
    return out;
  }

  remove(ids) {
    const set = new Set(ids);
    this.records = this.records.filter((r) => !set.has(r.id));
    this._save();
  }

  clear(consumedOnly) {
    this.records = consumedOnly ? this.records.filter((r) => !r.consumed) : [];
    this._save();
  }

  list({ geo, status, q, offset = 0, limit = 100 } = {}) {
    let rows = this.records;
    if (geo) rows = rows.filter((r) => r.geo === geo);
    if (status === 'free') rows = rows.filter((r) => !r.consumed);
    if (status === 'used') rows = rows.filter((r) => r.consumed);
    if (q) {
      const needle = q.toLowerCase();
      rows = rows.filter((r) => `${r.ip} ${r.ua} ${r.label} ${r.id}`.toLowerCase().includes(needle));
    }
    const total = rows.length;
    return { total, rows: rows.slice(-1 * (offset + limit)).slice(0, limit), free: this.records.filter((r) => !r.consumed).length };
  }

  stats() {
    const by = {};
    let used = 0;
    for (const r of this.records) {
      by[r.geo] = by[r.geo] || { total: 0, used: 0 };
      by[r.geo].total++;
      if (r.consumed) {
        by[r.geo].used++;
        used++;
      }
    }
    return { total: this.records.length, free: this.records.length - used, byGeo: by };
  }
}

module.exports = { IdentityStore };
