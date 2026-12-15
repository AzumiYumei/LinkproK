'use strict';
/**
 * Claim pool — hands out an unused IP inside a market's residential prefixes.
 *
 * The SDK synthesises an address from a prefix on every draw, which repeats
 * as soon as a task gets large enough (the same `a.b` and a 1/254 chance on
 * the last two octets). This pool remembers what a country has already spent
 * and retries inside the prefix before giving up, so `ipSource` can stay
 * `'pool'`; when the pool is dry (daily cap or a full bounded ledger) the
 * runner falls back to the SDK's deterministic per-country enumeration, which
 * still hands out a unique address inside the country's prefixes and keeps the
 * ISP operator aligned with that address.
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
const DEFAULT_MAX_ENTRIES = 250000;
/** Legacy pool files above this size are not parsed into the 192MB service
 * heap (a 28MB / 600k-entry JSON used to spike heap/RSS and OOM at boot):
 * they are renamed aside and a fresh bounded pool starts. */
const MAX_LOAD_BYTES = 16 * 1024 * 1024;
const RETRIES = 8;
/** Debounce for flushing claims to disk. The whole state is re-serialised on
 * every flush (tens of MB once the pool is full) — a crash loses at most the
 * last few seconds of claims, which just re-reserve. Ten seconds keeps the
 * allocation churn small against the service heap cap. */
const COLD_MS = 10000;
/** Effective debounce: CONFIG.claimFlushMs (tests shorten it). */
const flushMs = () => Math.max(10, Number(CONFIG.claimFlushMs) || COLD_MS);
/** Sweep cooled-down, fully-spent claims hourly so the in-memory state and
 * the file stop growing at the day cap between restarts. */
const PRUNE_MS = 60 * 60 * 1000;

function hasKeys(obj) {
  for (const _ in obj) return true;
  return false;
}

class ClaimPool {
  constructor(file = CONFIG.claimIpsFile) {
    this.file = file;
    this.cooldownMs = (CONFIG.claimCooldownHours || DEFAULT_COOLDOWN_HOURS) * 3600 * 1000;
    this.maxUses = CONFIG.claimMaxUsesPerIp || DEFAULT_MAX_USES;
    this.maxPerDay = CONFIG.claimMaxPerDay || DEFAULT_MAX_PER_DAY;
    // 0 disables the cap; otherwise the newest entries win and the oldest are
    // rotated out so long-running services do not grow to 600k+ objects
    this.maxEntries = CONFIG.claimMaxEntries == null
      ? DEFAULT_MAX_ENTRIES
      : Math.max(0, Number(CONFIG.claimMaxEntries) || 0);
    this.state = this._load();
    let count = this._countEntries();
    let trimmed = false;
    if (this.maxEntries > 0 && count > this.maxEntries) {
      count = this._trimToCap(this.maxEntries);
      trimmed = true;
    }
    this._count = count;
    this._today = this._dayKey();
    this._todayCount = this._countToday();
    this._timer = null;
    // shrink a legacy oversized file once, immediately, instead of waiting
    // for the debounced flush timer to allocate another large JSON string
    if (trimmed) this._flush();
    if (typeof setInterval === 'function') {
      const sweeper = setInterval(() => this.prune(), PRUNE_MS);
      if (sweeper.unref) sweeper.unref();
    }
  }

  _load() {
    try {
      const size = fs.statSync(this.file).size;
      if (size > MAX_LOAD_BYTES) {
        const aside = `${this.file}.legacy`;
        try {
          fs.renameSync(this.file, aside);
          console.warn(`[claimpool] oversized ledger (${(size / 1048576).toFixed(1)}MB) moved to ${aside}; starting a bounded pool`);
        } catch {
          /* leave it; first flush will overwrite when the pool has claims */
        }
        return {};
      }
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && typeof raw === 'object') return raw;
    } catch {
      /* missing or unreadable: start empty rather than refuse to send */
    }
    return {};
  }

  _countEntries() {
    let n = 0;
    for (const cc in this.state) {
      const per = this.state[cc];
      for (const ip in per) {
        if (per[ip]) n++;
      }
    }
    return n;
  }

  /** Keep the newest `max` entries by `at`, deleting older ones in place.
   * One counting pass builds a coarse time-bucket histogram (~1 minute
   * buckets), then deletes everything older than the cutoff bucket; no array
   * of all keys and no multi-pass timestamp binary search (the legacy 600k
   * file used to make both startup and heap pressure worse). Returns the kept
   * count. */
  _trimToCap(max) {
    if (!(max > 0)) return this._countEntries();
    const BUCKET_MS = 60 * 1000;
    const buckets = new Map();
    let total = 0;
    for (const cc in this.state) {
      const per = this.state[cc];
      for (const ip in per) {
        const cell = per[ip];
        if (!cell) continue;
        total++;
        const b = Math.floor((Number(cell.at) || 0) / BUCKET_MS);
        buckets.set(b, (buckets.get(b) || 0) + 1);
      }
    }
    if (total <= max) return total;
    const keys = [...buckets.keys()].sort((a, b) => b - a);
    let keptNewer = 0;
    let cutoff = keys[keys.length - 1];
    let cutoffQuota = max;
    for (const b of keys) {
      const n = buckets.get(b) || 0;
      if (keptNewer + n <= max) {
        keptNewer += n;
        continue;
      }
      cutoff = b;
      cutoffQuota = max - keptNewer;
      break;
    }
    let cutoffKept = 0;
    for (const cc in this.state) {
      const per = this.state[cc];
      for (const ip in per) {
        const cell = per[ip];
        if (!cell) continue;
        const b = Math.floor((Number(cell.at) || 0) / BUCKET_MS);
        if (b > cutoff) continue;
        if (b === cutoff && cutoffKept < cutoffQuota) {
          cutoffKept++;
          continue;
        }
        delete per[ip];
      }
      if (!hasKeys(per)) delete this.state[cc];
    }
    return keptNewer + cutoffKept;
  }

  _dayKey(at = Date.now()) {
    return new Date(at).toISOString().slice(0, 10);
  }

  _countToday() {
    const day = this._today;
    let n = 0;
    // for...in walks the property table in place: no Object.values() array of
    // hundreds of thousands of cells allocated on the boot path
    for (const cc in this.state) {
      const per = this.state[cc];
      for (const ip in per) {
        if (this._dayKey(per[ip].at) === day) n++;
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

    if (this.maxEntries > 0 && this._count >= this.maxEntries) {
      // Never rotate entries that are still inside their cooldown: that would
      // hand a burnt address out again and shadow the next attribution. The
      // hourly prune frees cooled entries; until then the caller falls back to
      // the SDK's deterministic per-country enumeration.
      return null;
    }

    for (let tries = 0; tries < RETRIES; tries++) {
      const [prefix] = prefixes[Math.floor(Math.random() * prefixes.length)];
      const ip = synth(prefix);
      if (!this._free(cc, ip)) continue;
      const per = (this.state[cc] = this.state[cc] || {});
      per[ip] = { at: Date.now(), uses: (per[ip] ? per[ip].uses : 0) + 1 };
      this._count++;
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
    if (!cell) return;
    delete this.state[cc][ip];
    this._count = Math.max(0, this._count - 1);
    if (!hasKeys(this.state[cc])) delete this.state[cc];
    // the day count followed the reserve, so hand that back too
    if (this._dayKey(cell.at) === this._today && this._todayCount > 0) this._todayCount--;
    this._schedule();
  }

  _schedule() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this._flush();
    }, flushMs());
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

  /** Drop entries that are both cooled down and fully used, shrink the file.
   * Walks with for...in (no Object.entries pair arrays): the pool can hold
   * 600k+ addresses on the boot path and materialising them all at once
   * exhausted the 192 MB service heap at startup. */
  prune() {
    const now = Date.now();
    let removed = 0;
    for (const cc in this.state) {
      const per = this.state[cc];
      for (const ip in per) {
        const cell = per[ip];
        if (cell && now - cell.at > this.cooldownMs && cell.uses >= this.maxUses) {
          delete per[ip];
          removed++;
        }
      }
      if (!hasKeys(per)) delete this.state[cc];
    }
    this._count = Math.max(0, this._count - removed);
    if (this.maxEntries > 0 && this._count > this.maxEntries) {
      this._count = this._trimToCap(this.maxEntries);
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
