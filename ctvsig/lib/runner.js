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
    this._pending = 0;
  }

  /** Build the slot table. Nothing is minted yet — a slot only carries the
   * country it must egress from and the moment it matures. The identity is
   * made inside `_fire` once the proxy is chosen, so memory and disk stay flat
   * no matter how many slots a run holds. */
  prepare() {
    const { count, geoMode, spread, delayMs, retries } = this.def;
    const cc = !geoMode || geoMode === 'all' ? null : geoMode;
    const reachable = [...new Set(this.proxies.usable(cc).map((p) => p.geo).filter(Boolean))];
    const countries = cc ? [cc] : reachable.length ? reachable : [null];
    const now = new Date();
    // shape the window from both size and pace: a batch that can drain in one
    // concurrency wave gets a short window, a big one stretches across the hour
    const waves = count / Math.max(1, this.def.concurrency || 16);
    const spreadHours = this.def.spreadHours || Math.max(0.05, Math.min(6, waves * 0.02 + count / 400));
    for (let i = 0; i < count; i++) {
      const geo = countries[i % countries.length];
      const s = { index: i, geo, identity: null, at: now.getTime(), retries: 0, maxRetries: retries ?? 1 };
      if (spread) {
        // shape from the reserved country so the hour lands right; the actual
        // identity is minted later against whatever proxy serves this slot
        const plan = schedule.scheduleFor(geo, { windowHours: spreadHours, now });
        s.at = now.getTime() + plan.delayMs;
        s.localHour = plan.hour;
      } else if (delayMs) {
        // human jitter inside the requested gap
        s.at = now.getTime() + i * delayMs * (0.6 + Math.random() * 0.8);
      }
      this.slots.push(s);
    }
    this.stats.total = count;
    this._pending = this.slots.length;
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
      pending: this._pending,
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
    const proxy = this.proxies.pick(this.governor, slot.geo);
    // an empty pool means "send direct"; af_ip is still declared from a
    // synthetic identity for the slot's country
    const proxyKey = proxy ? proxy.key : null;
    // mint here, not in prepare(): the identity must match whatever exit this
    // slot actually got. A pinned proxy keeps its real IP and its own country.
    const identity = this.identities.mint({
      geo: proxy && proxy.geo ? proxy.geo : slot.geo,
      ipProxy: proxy && proxy.ip ? proxy.ip : undefined,
      kind: this.tpl.kind || 'ctv',
    });
    slot.identity = identity;
    if (proxy && proxy.geo && slot.geo && proxy.geo !== slot.geo) {
      // the identity was minted for the proxy's country; the slot asked for
      // another. Noted for the panel, the pair itself stays aligned.
      proxy.proxyMismatch = true;
    }
    if (proxy) {
      this.proxies.inflight(proxyKey, 1);
      this.proxies.markUsed(proxyKey);
    }
    let out;
    try {
      out = await sendSignal({
        tpl: this.tpl,
        identity,
        proxy: proxyKey,
        timeout: this.def.timeout || 25000,
      });
    } finally {
      if (proxy) this.proxies.inflight(proxyKey, -1);
    }
    // an unreachable proxy is taken out of rotation immediately
    if (proxy && out.status === 'error' && /proxy|connect|tls|timeout/i.test(out.problems.join(' '))) {
      this.proxies.setState(proxyKey, STATE.bad);
    }

    const row = this.ledger.add({
      run: this.id,
      template: this.tpl.id,
      templateName: this.tpl.name,
      identity: identity.id,
      geo: identity.geo,
      ip: identity.ip,
      ipSource: identity.ip_source,
      proxy: proxyKey,
      status: out.status,
      httpStatus: out.httpStatus,
      ms: out.ms,
      ok: out.ok,
      problems: out.problems,
      body: out.body,
      request: out.request,
      label: identity.label,
      error: out.status === 'error' ? out.problems.join('; ') : null,
    });

    this.stats[out.ok ? 'sent' : out.status === 'failed' ? 'failed' : 'error']++;
    this._event('slot', {
      slot: slot.index,
      status: out.status,
      httpStatus: out.httpStatus,
      ms: out.ms,
      geo: identity.geo,
      label: identity.label,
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
    // slots are launched in order, so a cursor beats rescanning from zero on
    // every tick: 50M slots would otherwise cost 50M visits per 120ms
    let cursor = 0;

    const nearestAt = () => {
      let best = Infinity;
      for (let i = cursor; i < this.slots.length; i++) {
        const s = this.slots[i];
        if (s.done || s.skipped || s.running) continue;
        if (s.at < best) best = s.at;
        // slots are mostly monotonic; a sorted scan can stop at the first hit,
        // but jitter defeats that, so check one more page and then stop
        if (best <= Date.now() + 400) break;
      }
      return best;
    };

    const loop = async () => {
      for (;;) {
        if (this.abort.signal.aborted) return;
        const now = Date.now();
        for (let i = cursor; i < this.slots.length; i++) {
          const slot = this.slots[i];
          if (slot.done || slot.skipped || slot.running) continue;
          if (slot.at > now) {
            // a later slot may still be ripe (jitter), so only skip ahead
            // once the whole tail is known to be in the future
            if (active.size === 0 && i === cursor) break;
            continue;
          }
          if (active.size >= limit) break;
          slot.running = true;
          active.add(slot);
          this._fire(slot)
            .then((finished) => {
              if (!finished) return; // retry scheduled: slot stays pending
              this.stats.done++;
              this._pending--;
            })
            .catch(() => {
              slot.done = true;
              this.stats.done++;
              this.stats.error++;
              this._pending--;
            })
            .finally(() => {
              active.delete(slot);
              slot.running = false;
              this._event('progress', { stats: { ...this.stats } });
            });
        }
        // advance past the leading run of finished slots
        while (cursor < this.slots.length && (this.slots[cursor].done || this.slots[cursor].skipped)) cursor++;
        if (!this._pending && active.size === 0) return;
        // poll: cheap enough at a few hundred ms and immune to a lost wakeup
        const next = nearestAt();
        const gap = next === Infinity ? 400 : next - Date.now();
        if (gap > 3000) {
          this._event('idle', { nextAt: new Date(next).toISOString(), pending: this._pending });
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
