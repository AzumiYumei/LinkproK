'use strict';
/**
 * Unit + batch engine — template driven.
 *
 * One unit = one claim IP on one physical egress, one fresh marker, one signal.
 *
 *   claim IP  (af_ip)  -> the address the installing device must egress from
 *   sender    (proxy)  -> where the request physically leaves from; irrelevant
 *                         to matching, so a single stable exit is enough
 *
 * A unit is only worth booking if a real organic install can land from the same
 * claim IP inside the window, so units are paced and single-use by design.
 */
const { ConfigError } = require('./errors');
const s2s = require('./s2s');
const template = require('./template');
const { uuidV4 } = require('./device');
const { inPeakWindow } = require('./model');
const { CONFIG } = require('./config');
const { Ledger } = require('./ledger');

/** Resolve the device's current egress by asking it to call the echo through itself. */
async function measureDeviceEgress(deviceProxy, timeout) {
  if (!deviceProxy) return null;
  const net = require('./net');
  try {
    const r = await net.request({
      url: CONFIG.ipEcho,
      proxy: net.parseProxy(deviceProxy),
      timeout: timeout || CONFIG.timeout,
      headers: { 'user-agent': 'curl/8.5.0' },
    });
    const m = (r.body || '').match(/(\d{1,3}(?:\.\d{1,3}){3})/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * Send one unit.
 *
 * @param {object} cfg
 *   tpl          loaded template
 *   ipPool       IpPool holding claim IPs
 *   ledger       Ledger
 *   senderProxy  parsed proxy for the request
 *   deviceProxy  proxy the device egresses through (used to verify af_ip)
 *   af_ip        explicit claim IP; otherwise reserved from ipPool or measured
 *   markerPrefix
 *   sub1/clickid/identity/gaid/lang/timeout/peakOnly/geo
 */
async function runUnit(cfg) {
  const tpl = cfg.tpl;
  if (!tpl) throw new ConfigError('runUnit requires a template');

  let claim = null;
  let afIp = cfg.af_ip || null;
  let reserved = false;

  if (!afIp) {
    if (cfg.deviceProxy && !cfg.ipPool) {
      afIp = await measureDeviceEgress(cfg.deviceProxy, cfg.timeout);
      if (!afIp) return { status: 'no_claim_ip', row: { status: 'no_claim_ip' } };
    } else if (cfg.ipPool) {
      claim = cfg.ipPool.reserve(cfg.geo || null);
      if (!claim) return { status: 'pool_empty', row: { status: 'pool_empty' } };
      afIp = claim.ip;
      reserved = true;
    } else {
      return { status: 'no_claim_ip', row: { status: 'no_claim_ip' } };
    }
  }

  // The claim IP must be what the device really egresses from for probabilistic
  // arms; a mismatch is the single most common silent failure.
  if (cfg.verifyEgress && cfg.deviceProxy) {
    const actual = await measureDeviceEgress(cfg.deviceProxy, cfg.timeout);
    if (actual && actual !== afIp) {
      if (reserved && cfg.ipPool) cfg.ipPool.release(afIp);
      const row = { status: 'ip_mismatch', af_ip: afIp, device_ip: actual };
      cfg.ledger && cfg.ledger.add(row);
      return { status: 'ip_mismatch', row };
    }
  }

  const sub1 = cfg.sub1 || s2s.markerFor(cfg.markerPrefix || tpl.id);
  const clickid = cfg.clickid || uuidV4();
  const identity = cfg.identity || template.pickIdentity(tpl);

  const row = {
    app: tpl.id,
    arm: tpl.arm,
    af_ip: afIp,
    device_ip: cfg.deviceProxy ? afIp : null,
    sender: cfg.senderProxy ? `${cfg.senderProxy.host}:${cfg.senderProxy.port}` : 'direct',
    geo: (claim && claim.geo) || cfg.geo || null,
    ua: identity.af_ua,
    sub1,
    clickid,
  };

  try {
    const res = await s2s.send(tpl, {
      af_ip: afIp,
      proxy: cfg.senderProxy,
      timeout: cfg.timeout,
      forwardFor: cfg.forwardFor,
      sub1,
      clickid,
      identity,
      gaid: cfg.gaid,
      lang: cfg.lang,
    });
    row.signal = res.status;
    row.cache = res.cache;
    row.status = res.ok ? 'sent' : `s2s_${res.status || 'err'}`;
    if (!res.ok) row.problems = res.problems;
    if (reserved && cfg.ipPool) cfg.ipPool.commit(afIp, { ok: res.ok });
    cfg.ledger && cfg.ledger.add(row);
    return { status: row.status, row, marker: sub1, clickid };
  } catch (err) {
    row.status = 'error';
    row.error = err.message;
    if (reserved && cfg.ipPool) cfg.ipPool.release(afIp);
    cfg.ledger && cfg.ledger.add(row);
    return { status: 'error', row, error: err.message };
  }
}

/**
 * Batch.
 * @param {object} cfg  as runUnit, plus count/concurrency/geo[]/onProgress/peakOnly
 */
async function runBatch(cfg) {
  const ledger = cfg.ledger instanceof Ledger ? cfg.ledger : new Ledger(cfg.ledger);
  const concurrency = Math.max(1, Number(cfg.concurrency) || 4);
  const total = Math.max(0, Number(cfg.count) || 0);

  const geos = (cfg.geo || []).filter(Boolean);
  const jobs = Array.from({ length: total }, (_, i) => (geos.length ? geos[i % geos.length] : null));
  // Peak hours are a property of the market, so resolve the timezone per job
  // instead of measuring everything against UTC.
  const tzOf = (cc) => (CONFIG.markets.find((m) => m.cc === cc) || {}).tz || 'UTC';
  const stats = { total, done: 0, ok: 0, fail: 0, skipped: 0 };
  let cursor = 0;

  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= jobs.length) return;
      if (cfg.peakOnly && !inPeakWindow(tzOf(jobs[i])).ok) {
        stats.skipped++;
        stats.done++;
        if (cfg.onProgress) cfg.onProgress(stats);
        continue;
      }
      const r = await runUnit({ ...cfg, ledger, geo: jobs[i] });
      stats.done++;
      if (r.status === 'sent') stats.ok++;
      else if (r.status !== 'skipped') stats.fail++;
      if (cfg.onProgress) cfg.onProgress(stats, r);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length || 1) }, worker));
  return { stats, ledger: ledger.file };
}

module.exports = { runUnit, runBatch, measureDeviceEgress };
