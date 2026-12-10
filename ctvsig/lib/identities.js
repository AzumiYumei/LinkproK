'use strict';
/**
 * Identity store — a thin ring over the `geoidentity` SDK.
 *
 * Generation itself lives in the standalone SDK (see lib/sdk.js for the
 * resolution order); this class only:
 *   - mints one record per signal, at the moment of sending, never persisted;
 *   - keeps a small in-memory ring so the panel can show recent rows;
 *   - guards against recent ip|ua repeats for synthetic addresses.
 */
const sdk = require('./sdk');

const MAX_RECORDS = 20000;

class IdentityStore {
  constructor() {
    this.records = [];
    this.byId = new Map();
    this._seen = new Set();
    this._seenOrder = [];
  }

  /**
   * One identity, made at the moment of sending and never written to disk. A
   * task of 50M therefore leaves no identity file: the ledger row carries the
   * ip/geo/label for audit, and the copy exists only for one exchange.
   *
   * opts: cc/geo (country), kind ('ctv'|'mobile'), os (TV shell),
   *       ip (literal address), ipSource, used=false for previews.
   */
  mint(opts = {}) {
    const cc = opts.cc || opts.geo || undefined;
    const gen = () => sdk.generate({
      country: cc,
      kind: opts.kind,
      os: opts.os,
      ip: opts.ip,
      ipSource: opts.ipSource,
      index: opts.index,
      deviceSeed: opts.deviceSeed,
      key: opts.key,
    });
    // enum mode (index/deviceSeed) is a bijection over the address space, so
    // the IP is unique by construction — no dedup retries, no per-slot Set
    // churn. Synthetic mode keeps the recent ip|ua guard.
    const enumMode = opts.index != null || opts.deviceSeed != null;
    let rec = gen();
    if (!enumMode) {
      for (let attempt = 0; attempt < 6 && this._seen.has(`${rec.ip}|${rec.ua}`); attempt++) rec = gen();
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
    this.records.push(rec);
    this.byId.set(rec.id, rec);
    while (this.records.length > MAX_RECORDS) {
      const gone = this.records.shift();
      this.byId.delete(gone.id);
    }
  }
}

module.exports = { IdentityStore };
