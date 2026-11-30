'use strict';
/**
 * Run director: turns a run definition into a paced signal stream.
 *
 * A run has a template, a slot count, and a policy (which countries, which
 * proxies, pace). Slots are prepared up front — each gets its own identity (or a
 * caller-supplied one) and its own local-hour instant — then dispatched on a
 * live clock so the stream follows the curve instead of a metronome.
 *
 * Failure of one slot never stops the run: bad proxies are parked by the pool
 * and the slot is retried on another egress, up to `retries`.
 */
const { sendSignal } = require('./sender');
const { Governor, STATE } = require('./proxy');
const schedule = require('./schedule');

class Run {
  constructor({ def, template, identities, proxies, ledger, onEvent }) {
    this.id = `run_${Date.now().toString(36)}`;
    this.def = def;
    this.tpl = template;
    this.identities = identities;
    this.proxies = proxies;
    this.ledger = ledger;
    this.onEvent = onEvent || (() => {});
    this.governor = new Governor(def.perProxyRps || 1.5);
    this.abort = new AbortController();
    this.startedAt = new Date().toISOString();
    this.endedAt = null;
    this.slots = [];
    this.stats = { total: 0, done: 0, sent: 0, failed: 0, error: 0, skipped: 0 };
    this.state = 'pending';
    this._sleeping = [];
  }

  /** Build the slot table. Short identity stock is topped up from the store
   * rather than leaving slots unfilled — a run of 500 should mean 500. With no
   * country constraint, identities are drawn from the countries the pool can
   * actually egress from, so a slot never lands without a matching proxy. */
  prepare() {
    const { count, geoMode, spread, delayMs, retries } = this.def;
    const cc = !geoMode || geoMode === 'all' ? null : geoMode;
    const reachable = [...new Set(this.proxies.usable(cc).map((p) => p.geo).filter(Boolean))];
    const countries = cc ? [cc] : reachable;
    const freeIn = (geo) => this.identities.records.filter((r) => !r.consumed && (!geo || r.geo === geo)).length;
    const free = countries.reduce((s, geo) => s + freeIn(geo), 0);
    if (free < count) {
      const need = count - free;
      const buckets = countries.length ? countries : [null];
      for (let i = 0; i < buckets.length; i++) {
        // spread the shortfall over reachable countries, remainder on the last
        const share = Math.floor(need / buckets.length) + (i === buckets.length - 1 ? need % buckets.length : 0);
        if (share <= 0) continue;
        const geo = buckets[i];
        const proxy = geo ? this.proxies.usable(geo)[0] : null;
        this.identities.generate(share, { cc: geo, geo, ip: proxy && proxy.ip });
      }
    }
    const now = new Date();
    // shape the window from both size and pace: a batch that can drain in one
    // concurrency wave gets a short window, a big one stretches across the hour
    const waves = count / Math.max(1, this.def.concurrency || 16);
    const spreadHours = this.def.spreadHours || Math.max(0.05, Math.min(6, waves * 0.02 + count / 400));
    for (let i = 0; i < count; i++) {
      const geo = countries.length ? countries[i % countries.length] : cc;
      const identity = this.identities.take(geo);
      if (!identity) {
        if (process.env.CTVSIG_DEBUG) console.log(`[run] slot ${i} empty (geo=${geo})`);
        this.stats.skipped++;
        this.stats.total++;
        continue;
      }
      const s = { index: i, identity, at: now.getTime(), retries: 0, maxRetries: retries ?? 1 };
      if (spread) {
        const plan = schedule.scheduleFor(identity.geo, { windowHours: spreadHours, now });
        s.at = now.getTime() + plan.delayMs;
        s.localHour = plan.hour;
      } else if (delayMs) {
        // human jitter inside the requested gap
        s.at = now.getTime() + i * delayMs * (0.6 + Math.random() * 0.8);
      }
      this.slots.push(s);
    }
    this.stats.total = count;
    return this;
  }

  snapshot() {
    return {
      id: this.id,
      name: this.def.name || null,
      templateId: this.tpl.id,
      templateName: this.tpl.name,
      state: this.state,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      def: this.def,
      stats: { ...this.stats },
      pending: this.slots.filter((s) => !s.done && !s.skipped).length,
    };
  }

  stop() {
    this.state = 'stopping';
    this.abort.abort();
    for (const r of this._sleeping.splice(0)) r('aborted');
  }

  _event(type, payload) {
    try {
      this.onEvent({ type, run: this.id, ...payload });
    } catch {
      /* a broken listener must not kill the run */
    }
  }

  _wait(ms) {
    return new Promise((resolve) => {
      if (this.abort.signal.aborted) return resolve('aborted');
      const t = setTimeout(() => {
        this._sleeping.splice(this._sleeping.indexOf(resolve), 1);
        resolve('timeout');
      }, ms);
      this._sleeping.push(resolve);
    });
  }

  async _fire(slot) {
    const proxy = this.proxies.pick(this.governor, slot.identity.geo);
    if (!proxy) {
      // no egress at all: retry for a while, then park the slot
      slot.done = true;
      slot.skipped = true;
      this.stats.skipped++;
      this._event('slot', { slot: slot.index, status: 'skipped', reason: '无可用代理' });
      return;
    }
    if (proxy.geo && slot.identity.geo && proxy.geo !== slot.identity.geo) {
      // the identity was generated for another country; keep the pair aligned
      proxy.proxyMismatch = true;
    }
    this.proxies.inflight(proxy.key, 1);
    this.proxies.markUsed(proxy.key);
    let out;
    try {
      out = await sendSignal({
        tpl: this.tpl,
        identity: slot.identity,
        proxy: proxy.key,
        timeout: this.def.timeout || 25000,
      });
    } finally {
      this.proxies.inflight(proxy.key, -1);
    }
    // an unreachable proxy is taken out of rotation immediately
    if (out.status === 'error' && /proxy|connect|tls|timeout/i.test(out.problems.join(' '))) {
      this.proxies.setState(proxy.key, STATE.bad);
    }

    const row = this.ledger.add({
      run: this.id,
      template: this.tpl.id,
      templateName: this.tpl.name,
      identity: slot.identity.id,
      geo: slot.identity.geo,
      ip: slot.identity.ip,
      ipSource: slot.identity.ip_source,
      proxy: proxy.key,
      status: out.status,
      httpStatus: out.httpStatus,
      ms: out.ms,
      ok: out.ok,
      problems: out.problems,
      body: out.body,
      request: out.request,
      label: slot.identity.label,
      error: out.status === 'error' ? out.problems.join('; ') : null,
    });

    this.stats[out.ok ? 'sent' : out.status === 'failed' ? 'failed' : 'error']++;
    this._event('slot', {
      slot: slot.index,
      status: out.status,
      httpStatus: out.httpStatus,
      ms: out.ms,
      geo: slot.identity.geo,
      label: slot.identity.label,
      problems: out.problems,
      row,
    });

    if (!out.ok && slot.retries < slot.maxRetries) {
      slot.retries++;
      slot.at = Date.now() + 400;
      return false;
    }
    slot.done = true;
    return true;
  }

  /** Main loop: one dispatcher, parked on a timer until the next slot matures. */
  async run() {
    this.state = 'running';
    this._event('start', { total: this.stats.total });
    const limit = Math.max(1, Math.min(this.def.concurrency || 16, 400));
    const active = new Set();

    const nearestAt = () => {
      let best = Infinity;
      for (const s of this.slots) {
        if (s.done || s.skipped) continue;
        if (s.at < best) best = s.at;
      }
      return best;
    };

    const loop = async () => {
      for (;;) {
        if (this.abort.signal.aborted) return;
        const now = Date.now();
        // launch everything that is ripe, up to the ceiling
        let launched = 0;
        for (const slot of this.slots) {
          if (active.size >= limit) break;
          if (slot.done || slot.skipped) continue;
          if (slot.at > now) continue;
          active.add(slot);
          launched++;
          this._fire(slot)
            .then((finished) => {
              if (!finished) return; // retry scheduled: slot stays pending
              this.stats.done++;
            })
            .catch(() => {
              slot.done = true;
              this.stats.done++;
              this.stats.error++;
            })
            .finally(() => {
              active.delete(slot);
              this._event('progress', { stats: { ...this.stats } });
            });
        }
        const pending = this.slots.some((s) => !s.done && !s.skipped);
        if (!pending && active.size === 0) return;
        // poll: cheap enough at a few hundred ms and immune to a lost wakeup
        const next = nearestAt();
        const gap = next === Infinity ? 400 : next - Date.now();
        if (gap > 3000) {
          this._event('idle', { nextAt: new Date(next).toISOString(), pending: this.slots.filter((s) => !s.done && !s.skipped).length });
        }
        const cap = active.size >= limit ? 250 : 800;
        await this._wait(Math.min(Math.max(120, gap), cap));
      }
    };

    await loop();
    this.state = this.abort.signal.aborted ? 'stopped' : 'finished';
    this.endedAt = new Date().toISOString();
    this._event('end', { stats: { ...this.stats }, state: this.state });
    return this.snapshot();
  }
}

module.exports = { Run };
