'use strict';
/**
 * Identity store. Records are generated in batches and handed out to exactly
 * one signal by default — an `ip` reused across two impressions is a cache
 * shadow, not a second user. `consumed` records stay for audit.
 */
const store = require('./store');
const { makeIdentity, recipeId } = require('./identity');
const { CONFIG } = require('./config');

const MAX_RECORDS = 20000;

class IdentityStore {
  constructor(file = CONFIG.identitiesFile) {
    this.file = file;
    const raw = store.readJson(file, []);
    this.records = Array.isArray(raw) ? raw : [];
    this.byId = new Map(this.records.map((r) => [r.id, r]));
  }

  _save() {
    if (this.records.length > MAX_RECORDS) this.records = this.records.slice(-MAX_RECORDS);
    this.byId = new Map(this.records.map((r) => [r.id, r]));
    store.writeJson(this.file, this.records);
  }

  /**
   * Generate `count` records. `proxy` (a pool item with .ip/.geo) pins the IP
   * to the real exit and the country to where that exit lives.
   */
  /**
   * Generate `count` records. `proxy` (a pool item with .ip/.geo) pins the IP
   * to the real exit and the country to where that exit lives.
   */
  generate(count, opts = {}) {
    const n = Math.max(1, Math.min(5000, Number(count) || 1));
    const list = opts.proxies && opts.proxies.length ? opts.proxies : null;
    const out = [];
    const seen = new Set(this.records.map((r) => `${r.ip}|${r.ua}`));
    for (let i = 0; i < n; i++) {
      let rec = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        const proxy = list ? list[i % list.length] : null;
        rec = makeIdentity({
          cc: proxy ? proxy.geo : opts.geo || opts.cc,
          os: opts.os,
          ipProxy: proxy ? proxy.ip : undefined,
          ip: proxy ? undefined : opts.ip,
        });
        if (!seen.has(`${rec.ip}|${rec.ua}`)) break;
        rec = null;
      }
      if (!rec) continue;
      if (list) {
        const proxy = list[i % list.length];
        rec.proxy = proxy.key;
        rec.label = `${rec.label} · ${proxy.geo || '??'}`;
      }
      seen.add(`${rec.ip}|${rec.ua}`);
      out.push(rec);
    }
    this.records.push(...out);
    this._save();
    return out;
  }

  /** Next unused record, preferring the requested country. */
  take(geo) {
    const hits = this.records.filter((r) => !r.consumed && (!geo || r.geo === geo));
    const pool = hits.length ? hits : this.records.filter((r) => !r.consumed);
    if (!pool.length) return null;
    const rec = pool[Math.floor(Math.random() * pool.length)];
    rec.consumed = true;
    return rec;
  }

  release(id) {
    const rec = this.byId.get(id);
    if (rec) rec.consumed = false;
  }

  consume(id) {
    const rec = this.byId.get(id);
    if (rec) rec.consumed = true;
    return rec || null;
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

module.exports = { IdentityStore, recipeId };
