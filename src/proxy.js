'use strict';
/**
 * Proxy pool: rotation, health, per-egress rate budget and cool-down.
 *
 * The point of the pool is that every synthetic unit egresses from a different
 * "fake" IP, so AppsFlyer's IP+UA fingerprint (and its geo/reputation checks)
 * sees a plausible spread of residential/mobile addresses instead of one
 * datacenter address hammering the OneLink.
 */
const fs = require('fs');
const net = require('./net');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class ProxyPool {
  constructor(opts = {}) {
    this.list = [];
    this.rps = Number(opts.rps) || 1; // requests per second, per proxy
    this.maxPerDay = Number(opts.maxPerDayPerProxy) || 400;
    this.timeout = Number(opts.timeout) || 15000;
    this.ipEcho = opts.ipEcho || 'https://api.ipify.org?format=json';
    this.discovered = opts.discover !== false;
    this.clock = new Map();
    this.state = new Map();
    this.cursor = 0;
  }

  static fromList(items, opts) {
    const pool = new ProxyPool(opts);
    for (const raw of items) {
      if (!raw || raw.startsWith('#')) continue;
      try {
        pool.list.push(net.parseProxy(raw));
      } catch (err) {
        process.stderr.write(`[pool] skip ${raw}: ${err.message}\n`);
      }
    }
    if (!pool.list.length) throw new Error('proxy pool is empty');
    return pool;
  }

  static fromFile(file, opts) {
    if (!fs.existsSync(file)) throw new Error(`proxy file not found: ${file}`);
    return ProxyPool.fromList(fs.readFileSync(file, 'utf8').split(/\r?\n/), opts);
  }

  /** optional single proxy, so the tool works without a pool */
  static direct() {
    const pool = new ProxyPool({});
    pool.list.push(null);
    return pool;
  }

  get size() {
    return this.list.length;
  }

  slot(proxy) {
    const key = proxy ? proxy.raw : 'direct';
    if (!this.state.has(key)) this.state.set(key, { used: 0, ok: 0, fail: 0, dead: false, ip: null });
    return this.state.get(key);
  }

  /** Round-robin over live proxies that still have daily budget. */
  pick() {
    for (let i = 0; i < this.list.length; i++) {
      const proxy = this.list[this.cursor++ % this.list.length];
      const s = this.slot(proxy);
      if (s.dead) continue;
      if (s.used >= this.maxPerDay) continue;
      s.used++;
      return { proxy, slot: s };
    }
    return null;
  }

  /** Global + per-proxy pacing. */
  async pace(proxy) {
    const key = proxy ? proxy.raw : 'direct';
    const now = Date.now();
    const minGap = 1000 / Math.max(0.05, this.rps);
    const last = this.clock.get(key) || 0;
    const wait = last + minGap - now;
    if (wait > 0) await sleep(wait);
    this.clock.set(key, Math.max(now, last + minGap));
  }

  /** Resolve the real egress IP behind a proxy (used for af_ip + geo sanity). */
  async resolveIp(proxy) {
    const s = this.slot(proxy);
    if (s.ip) return s.ip;
    if (!this.discovered) return null;
    try {
      const r = await net.request({ url: this.ipEcho, proxy, timeout: this.timeout, headers: { 'user-agent': 'curl/8.5.0' } });
      if (r.status === 200) {
        const m = r.body.match(/(\d{1,3}(?:\.\d{1,3}){3})/);
        if (m) {
          s.ip = m[1];
          return s.ip;
        }
      }
    } catch {
      /* ignore, af_ip is optional */
    }
    return null;
  }

  mark(proxy, ok) {
    const s = this.slot(proxy);
    if (ok) s.ok++;
    else {
      s.fail++;
      if (s.fail >= 5 && s.ok === 0) s.dead = true;
    }
  }

  summary() {
    let ok = 0;
    let fail = 0;
    let dead = 0;
    for (const s of this.state.values()) {
      ok += s.ok;
      fail += s.fail;
      if (s.dead) dead++;
    }
    return { proxies: this.list.length, ok, fail, dead, used: [...this.state.values()].reduce((a, s) => a + s.used, 0) };
  }
}

module.exports = { ProxyPool, sleep };
