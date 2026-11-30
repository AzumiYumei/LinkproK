'use strict';
/**
 * Proxy pool with health facts.
 *
 * A proxy is only useful for this tool if it can *be* a household: the tool
 * must know its exit address (that becomes `ip`) and the exit's country (so the
 * generated locale/TV/OS follow it). `check` therefore does two things in one
 * pass — reachable? and where does it actually come out? — and stores both.
 *
 * Rotation is least-recently-used across proxies that are currently `ok`, and
 * per-proxy pacing keeps one household from bursting.
 */
const net = require('./net');
const store = require('./store');
const { CONFIG } = require('./config');

const STATE = { ok: 'ok', bad: 'bad', unknown: 'unknown' };

const DC = /(amazon|digitalocean|linode|hetzner|ovh|vultr|google|microsoft|contabo|oracle|alibaba|tencent|leaseweb|choopa|m247|colocrossing|aliyun|hostinger|scaleway|upcloud|packet|i3d|worldstream)/i;

class ProxyPool {
  constructor(file = CONFIG.proxiesFile) {
    this.file = file;
    this.items = this._load();
    this.cursor = 0;
    this.lastPick = new Map();
  }

  _load() {
    const raw = store.readJson(this.file, {});
    const map = new Map();
    for (const [key, v] of Object.entries(raw || {})) map.set(key, { key, ...v, state: v.state || STATE.unknown });
    return map;
  }

  _save() {
    store.writeJson(this.file, Object.fromEntries(this.items));
  }

  /** Accepts proxy lines or bare host:port; deduplicates on the raw string. */
  addMany(lines) {
    let added = 0;
    let skipped = 0;
    for (const raw of lines) {
      const line = String(raw).trim();
      if (!line || line.startsWith('#')) continue;
      let parsed;
      try {
        parsed = net.parseProxy(line);
      } catch {
        skipped++;
        continue;
      }
      if (!parsed) continue;
      if (this.items.has(parsed.raw)) {
        skipped++;
        continue;
      }
      this.items.set(parsed.raw, {
        key: parsed.raw,
        scheme: parsed.scheme,
        host: parsed.host,
        port: parsed.port,
        hasAuth: Boolean(parsed.user),
        state: STATE.unknown,
        addedAt: store.nowIso(),
        ip: null,
        geo: null,
        org: null,
        residential: null,
        latency: null,
        checkedAt: null,
        error: null,
        inUse: 0,
        sent: 0,
        lastUsed: null,
      });
      added++;
    }
    if (added) this._save();
    return { added, skipped };
  }

  /** Mark a result from `check`. */
  applyCheck(key, row) {
    const item = this.items.get(key);
    if (!item) return null;
    item.checkedAt = store.nowIso();
    item.latency = row.ms ?? null;
    item.error = row.error || null;
    item.ip = row.ip || null;
    item.geo = row.geo || null;
    item.org = row.org || null;
    item.residential = row.residential ?? null;
    item.state = row.ok ? STATE.ok : STATE.bad;
    this._save();
    return item;
  }

  inflight(key, delta) {
    const item = this.items.get(key);
    if (!item) return;
    item.inUse = Math.max(0, (item.inUse || 0) + delta);
  }

  markUsed(key) {
    const item = this.items.get(key);
    if (!item) return;
    item.sent = (item.sent || 0) + 1;
    item.lastUsed = store.nowIso();
  }

  setState(key, state) {
    const item = this.items.get(key);
    if (!item) return;
    item.state = state;
  }

  get(key) {
    return this.items.get(key) || null;
  }

  /** Usable proxies, optionally filtered to a country. */
  usable(geo) {
    const out = [];
    for (const item of this.items.values()) {
      if (item.state !== STATE.ok || !item.ip) continue;
      if (geo && item.geo && item.geo !== geo) continue;
      out.push(item);
    }
    return out;
  }

  /** Least-recently-used pick, skipping proxies already at their pacing cap. */
  pick(governor, geo) {
    const pool = this.usable(geo);
    if (!pool.length) return null;
    pool.sort((a, b) => {
      const ma = this.lastPick.get(a.key) || 0;
      const mb = this.lastPick.get(b.key) || 0;
      return ma - mb;
    });
    for (const item of pool) {
      if (governor) {
        if (!governor.allow(item.key)) continue;
        governor.take(item.key);
      }
      this.lastPick.set(item.key, Date.now());
      return item;
    }
    // every candidate is throttled right now: take the stalest anyway
    const fallback = pool[0];
    this.lastPick.set(fallback.key, Date.now());
    return fallback;
  }

  stats() {
    const by = {};
    let auth = 0;
    for (const item of this.items.values()) {
      const cc = item.geo || '??';
      by[cc] = by[cc] || { total: 0, ok: 0, bad: 0, unknown: 0, residential: 0 };
      by[cc].total++;
      by[cc][item.state] = (by[cc][item.state] || 0) + 1;
      if (item.state === STATE.ok && item.residential) by[cc].residential++;
      if (item.hasAuth) auth++;
    }
    const counts = { total: this.items.size, ok: 0, bad: 0, unknown: 0, residential: 0, auth };
    for (const item of this.items.values()) {
      counts[item.state] = (counts[item.state] || 0) + 1;
      if (item.state === STATE.ok && item.residential) counts.residential++;
    }
    return { counts, byGeo: by };
  }

  rows() {
    return [...this.items.values()].sort((a, b) => (a.geo || '').localeCompare(b.geo || '') || a.key.localeCompare(b.key));
  }

  async verify(key, opts = {}) {
    const item = this.items.get(key);
    if (!item) throw new Error('unknown proxy');
    const parsed = net.parseProxy(key);
    const started = Date.now();
    try {
      const r = await net.request({ url: CONFIG.ipEcho, proxy: parsed, timeout: opts.timeout || 12000, headers: { 'user-agent': 'curl/8.5.0' } });
      const ip = (r.body.match(/(\d{1,3}(?:\.\d{1,3}){3})/) || [])[1];
      if (!ip) throw new Error('未拿到出口 IP');
      let info = {};
      try {
        const g = await net.request({ url: CONFIG.geoEcho.replace('{ip}', ip), timeout: 10000, headers: { 'user-agent': 'curl/8.5.0', accept: 'application/json' } });
        info = JSON.parse(g.body);
      } catch {
        /* geo is best effort; the exit IP is the hard requirement */
      }
      const org = info.org || info.isp || '';
      const row = {
        ok: true,
        ms: Date.now() - started,
        ip,
        geo: (info.country || '').toUpperCase() || null,
        org: org || null,
        residential: org ? !DC.test(org) : null,
      };
      this.applyCheck(key, row);
      return this.get(key);
    } catch (err) {
      this.applyCheck(key, { ok: false, ms: Date.now() - started, error: err.message });
      return this.get(key);
    }
  }
}

/** Token-bucket pacing per key. */
class Governor {
  constructor(perKeyRps = CONFIG.perProxyRps) {
    this.rps = perKeyRps;
    this.buckets = new Map();
  }

  _b(key) {
    let b = this.buckets.get(key);
    if (!b) {
      b = { tokens: this.rps, at: Date.now() };
      this.buckets.set(key, b);
    }
    const now = Date.now();
    b.tokens = Math.min(this.rps, b.tokens + ((now - b.at) / 1000) * this.rps);
    b.at = now;
    return b;
  }

  allow(key) {
    return this._b(key).tokens >= 1;
  }

  take(key) {
    this._b(key).tokens -= 1;
  }
}

module.exports = { ProxyPool, Governor, STATE, DC };
