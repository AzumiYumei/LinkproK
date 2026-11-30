'use strict';
/**
 * Claim-IP pool.
 *
 * A "claim IP" is the address we put in `af_ip` and that the installing device
 * must actually egress from. The pool exists for one measured reason:
 *
 *   **AppsFlyer caches the GCD per egress IP.** Reusing an IP inside the
 *   attribution window returns the *previous* record with `iscache:true` and
 *   the old markers — the new signal looks like a miss when it is really a
 *   shadowed one. So an IP is single-use as a claim target, and stays cooling
 *   down for the whole lookback window plus margin.
 *
 * State is persisted, because a restart must not re-hand out burnt addresses.
 * Entries are keyed by IP, never by proxy: two proxies can share an egress.
 */
const fs = require('fs');
const path = require('path');

const PRIVATE = [
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^0\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, // CGNAT
  /^22[4-9]\.|^23\d\.|^24\d\.|^25[0-5]\./, // multicast / reserved
];

const isV4 = (ip) => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(ip);
const isUsable = (ip) => isV4(ip) && !PRIVATE.some((re) => re.test(ip));

const DAY = 24 * 60 * 60 * 1000;

class PoolError extends Error {}

class IpPool {
  /**
   * @param {object} opts
   *  file            persisted state path
   *  cooldownHours   how long an IP stays out of rotation (default 96 = 72h
   *                  lookback + margin)
   *  maxUsesPerIp    hard cap per IP ever (default 1)
   *  maxPerDay       cap of claims served per calendar day
   *  now             injectable clock
   */
  constructor(opts = {}) {
    this.file = path.resolve(opts.file || 'data/claim-ips.json');
    this.cooldownMs = (Number(opts.cooldownHours) || 96) * 60 * 60 * 1000;
    this.maxUsesPerIp = Number(opts.maxUsesPerIp) || 1;
    this.maxPerDay = Number(opts.maxPerDay) || 500;
    this.now = opts.now || (() => Date.now());
    this.entries = new Map();
    this.dayCount = new Map();
    this.load();
  }

  load() {
    if (!fs.existsSync(this.file)) return;
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return;
    }
    for (const [ip, e] of Object.entries(raw.ips || {})) this.entries.set(ip, e);
    for (const [day, n] of Object.entries(raw.days || {})) this.dayCount.set(day, Number(n) || 0);
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const ips = {};
    for (const [ip, e] of this.entries) ips[ip] = e;
    const days = {};
    // keep a week of daily counters, drop the rest
    const cutoff = new Date(this.now() - 7 * DAY).toISOString().slice(0, 10);
    for (const [day, n] of this.dayCount) if (day >= cutoff) days[day] = n;
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ schema_version: 1, ips, days }, null, 0));
    fs.renameSync(tmp, this.file);
  }

  get size() {
    return this.entries.size;
  }

  today() {
    return new Date(this.now()).toISOString().slice(0, 10);
  }

  /** True when the IP has never been used, or its cool-down has fully elapsed. */
  available(ip) {
    const e = this.entries.get(ip);
    if (!e) return true;
    if (e.status === 'dead') return false;
    if ((e.uses || 0) >= this.maxUsesPerIp) {
      return this.now() - (e.last || 0) >= this.cooldownMs;
    }
    return !e.inflight;
  }

  /** Register an address; returns true when it was new. */
  add(ip, meta = {}) {
    if (!isUsable(ip)) return false;
    if (this.entries.has(ip)) return false;
    this.entries.set(ip, {
      geo: meta.geo || null,
      proxy: meta.proxy || null,
      source: meta.source || null,
      first: this.now(),
      last: null,
      uses: 0,
      ok: 0,
      fail: 0,
      inflight: false,
      status: 'new',
    });
    return true;
  }

  addMany(list, meta = {}) {
    let added = 0;
    let skipped = 0;
    for (const item of list) {
      const ip = typeof item === 'string' ? item : item && item.ip;
      if (!ip) continue;
      if (this.add(ip, typeof item === 'object' ? { ...meta, ...item } : meta)) added++;
      else skipped++;
    }
    this.save();
    return { added, skipped };
  }

  /** Newest-first scan; the first usable IP wins. */
  reserve(geo = null) {
    const day = this.today();
    if ((this.dayCount.get(day) || 0) >= this.maxPerDay) throw new PoolError(`daily claim cap reached (${this.maxPerDay})`);
    for (const [ip, e] of this.entries) {
      if (geo && e.geo && e.geo !== geo) continue;
      if (!this.available(ip)) continue;
      e.inflight = true;
      this.dayCount.set(day, (this.dayCount.get(day) || 0) + 1);
      this.save();
      return { ip, geo: e.geo, proxy: e.proxy };
    }
    return null;
  }

  /** Mark the reserved IP as consumed; `dead` retires it for good. */
  commit(ip, { ok = true, dead = false } = {}) {
    const e = this.entries.get(ip);
    if (!e) return;
    e.inflight = false;
    e.last = this.now();
    e.uses = (e.uses || 0) + 1;
    if (ok) e.ok = (e.ok || 0) + 1;
    else e.fail = (e.fail || 0) + 1;
    e.status = dead ? 'dead' : 'used';
    this.save();
  }

  /** Give the reservation back untouched (e.g. the signal never left). */
  release(ip) {
    const e = this.entries.get(ip);
    if (!e) return;
    e.inflight = false;
    const day = this.today();
    const n = this.dayCount.get(day) || 0;
    if (n > 0) this.dayCount.set(day, n - 1);
    this.save();
  }

  stats() {
    const out = { total: 0, fresh: 0, used: 0, cooling: 0, dead: 0, inflight: 0, byGeo: {} };
    for (const [, e] of this.entries) {
      out.total++;
      if (e.status === 'dead') out.dead++;
      else if (e.inflight) out.inflight++;
      else if (!e.uses) out.fresh++;
      else if (this.now() - (e.last || 0) < this.cooldownMs) out.cooling++;
      else out.used++;
      if (e.geo) out.byGeo[e.geo] = (out.byGeo[e.geo] || 0) + 1;
    }
    out.claimedToday = this.dayCount.get(this.today()) || 0;
    return out;
  }
}

module.exports = { IpPool, PoolError, isUsable };
