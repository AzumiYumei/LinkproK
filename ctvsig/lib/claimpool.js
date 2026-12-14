'use strict';
/**
 * Claim pool — hands out an unused IP inside a market's residential prefixes.
 *
 * The SDK synthesises an address from a prefix on every draw, which repeats
 * as soon as a task gets large enough (the same `a.b` and a 1/254 chance on
 * the last two octets). This pool remembers what a country has already spent
 * and retries inside the prefix before giving up, so `ipSource` can stay
 * `'pool'` instead of falling back to `'synthetic-dup'`.
 *
 * The on-disk document is `{ CC: { "a.b.c.d": {at, uses} } }`; an entry is
 * unusable for `cooldownHours` and after `maxUsesPerIp` uses. Writes are
 * debounced and swapped in through a temp file, so the send path never waits
 * on a rename.
 */
const fs = require('fs');
const path = require('path');
const store = require('./store');
const { CONFIG } = require('./config');

const DEFAULT_COOLDOWN_HOURS = 96;
const DEFAULT_MAX_USES = 1;
const DEFAULT_MAX_PER_DAY = 500;
const RETRIES = 8;
/** Debounce for flushing claims to disk. The whole state is re-serialised on
 * every flush, and at a heavy send rate that JSON string used to be built
 * every 200 ms — constant multi-megabyte large-object churn against a small
 * heap. Two seconds keeps the file fresh enough (a crash loses at most the
 * last two seconds of claims, which just re-reserve) at a tenth of the
 * allocation pressure. */
const COLD_MS = 2000;
/** Sweep cooled-down, fully-spent claims hourly so the in-memory state and
 * the file stop growing at the day cap between restarts. */
const PRUNE_MS = 60 * 60 * 1000;

class ClaimPool {
  constructor(file = CONFIG.claimIpsFile) {
    this.file = file;
    this.cooldownMs = (CONFIG.claimCooldownHours || DEFAULT_COOLDOWN_HOURS) * 3600 * 1000;
    this.maxUses = CONFIG.claimMaxUsesPerIp || DEFAULT_MAX_USES;
    this.maxPerDay = CONFIG.claimMaxPerDay || DEFAULT_MAX_PER_DAY;
    this.state = this._load();
    this._today = this._dayKey();
    this._todayCount = this._countToday();
    this._timer = null;
    if (typeof setInterval === 'function') {
      const sweeper = setInterval(() => this.prune(), PRUNE_MS);
      if (sweeper.unref) sweeper.unref();
    }
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && typeof raw === 'object') return raw;
    } catch {
      /* missing or unreadable: start empty rather than refuse to send */
    }
    return {};
  }

  _dayKey(at = Date.now()) {
    return new Date(at).toISOString().slice(0, 10);
  }

  _countToday() {
    const day = this._today;
    let n = 0;
    for (const per of Object.values(this.state)) {
      for (const cell of Object.values(per)) {
        if (this._dayKey(cell.at) === day) n++;
      }
    }
    return n;
  }

  /**
   * Is `ip` usable? Unknown is free; a known one is free while the claim is
   * still under `maxUses` inside the cooldown, or once the cooldown has run
   * out (same rule as the old `ipPool`: `maxUses` bounds a single window).
   */
  _free(cc, ip) {
    const cell = this.state[cc] && this.state[cc][ip];
    if (!cell) return true;
    return Date.now() - cell.at > this.cooldownMs || cell.uses < this.maxUses;
  }

  /**
   * One address for `cc`, or null when every prefix offer is spent / the
   * daily cap is hit. Never throws: a mid-task dry spell must not fail the run.
   */
  reserve(cc) {
    if (!cc) return null;
    if (this._dayKey() !== this._today) {
      this._today = this._dayKey();
      this._todayCount = this._countToday();
    }
    if (this._todayCount >= this.maxPerDay) return null;
    const prefixes = prefixesOf(cc);
    if (!prefixes.length) return null;

    for (let tries = 0; tries < RETRIES; tries++) {
      const [prefix] = prefixes[Math.floor(Math.random() * prefixes.length)];
      const ip = synth(prefix);
      if (!this._free(cc, ip)) continue;
      const per = (this.state[cc] = this.state[cc] || {});
      per[ip] = { at: Date.now(), uses: (per[ip] ? per[ip].uses : 0) + 1 };
      this._todayCount++;
      this._schedule();
      return ip;
    }
    return null;
  }

  /** Free an address again (the send never left). */
  release(cc, ip) {
    if (!cc || !ip || !this.state[cc]) return;
    const cell = this.state[cc][ip];
    delete this.state[cc][ip];
    if (!Object.keys(this.state[cc]).length) delete this.state[cc];
    // the day count followed the reserve, so hand that back too
    if (cell && this._dayKey(cell.at) === this._today && this._todayCount > 0) this._todayCount--;
    this._schedule();
  }

  _schedule() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this._flush();
    }, COLD_MS);
    if (this._timer.unref) this._timer.unref();
  }

  _flush() {
    try {
      store.ensureDir(this.file);
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state));
      fs.renameSync(tmp, this.file);
    } catch {
      /* the next reserve retries the write */
    }
  }

  /** Drop entries that are both cooled down and fully used, shrink the file. */
  prune() {
    const now = Date.now();
    for (const [cc, per] of Object.entries(this.state)) {
      for (const [ip, cell] of Object.entries(per)) {
        if (now - cell.at > this.cooldownMs && cell.uses >= this.maxUses) delete per[ip];
      }
      if (!Object.keys(per).length) delete this.state[cc];
    }
    this._flush();
  }
}

/** `a.b` prefix → a random host in it, avoiding .0/.255 of the /24. */
function synth(prefix) {
  const [a, b] = String(prefix).split('.');
  const c = 1 + Math.floor(Math.random() * 254);
  const d = 1 + Math.floor(Math.random() * 254);
  return `${a}.${b}.${c}.${d}`;
}

let cachedPrefixes = null;
/** Country prefix table, loaded once from the SDK. */
function prefixesOf(cc) {
  if (!cachedPrefixes) {
    cachedPrefixes = require('./sdk').prefixes;
  }
  return cachedPrefixes ? cachedPrefixes(cc) : [];
}

module.exports = { ClaimPool, synth, prefixesOf, path };
