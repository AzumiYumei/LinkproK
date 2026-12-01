'use strict';
/**
 * Emission scheduler.
 *
 * Two layers:
 *
 *  - `pickHour`: the local clock of the *country* an identity belongs to is
 *    weighted by that country's viewing curve, so a burst looks like a stack
 *    of households in their own evening rather than one flat tap. Each pending
 *    slot is pre-assigned a local hour (= a wall-clock instant), and only fires
 *    once real time reaches it.
 *  - `runCron`: the clock stays live for the whole run, so slots spread across
 *    hours fire at those hours instead of all at once at start.
 *
 * Concurrency is a soft ceiling: the dispatcher never exceeds it, and each
 * proxy is paced by a per-key governor.
 */
const sdk = require('./sdk');

const HOUR_MS = 3600 * 1000;

/** Offset (ms) from `now` until `hour:00` in `tz`, wrapping at 24h. */
function msUntilHour(tz, hour, now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const parts = {};
  for (const p of fmt.formatToParts(now)) parts[p.type] = p.value;
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
  const offset = asUtc - now.getTime();
  let targetLocal = Date.UTC(+parts.year, +parts.month - 1, +parts.day, hour, 0, 0);
  if (targetLocal <= asUtc) targetLocal += 24 * HOUR_MS;
  return targetLocal - offset - now.getTime();
}

/**
 * Local hour for a country, weighted by its viewing curve, plus the wait until
 * that hour's slot inside `windowHours`.
 *
 * Two modes:
 *  - clock: absolute — every slot waits for its wall-clock hour (hours away for
 *    a small batch on an off-peak hour);
 *  - window: relative — the curve only shapes *density*, slots fall in
 *    [now, now+window], which is what a live burst wants.
 */
function scheduleFor(cc, { random = Math.random, now = new Date(), windowHours = 0 } = {}) {
  const pack = cc ? sdk.geo.pack(cc) : null;
  const tz = pack ? sdk.geo.timezone(pack, random) : 'UTC';
  const weights = pack ? pack.hours : Array(24).fill(1);
  let hour = 0;
  let delayMs = 0;
  for (let attempt = 0; attempt < 12; attempt++) {
    let total = 0;
    const w = weights.map((v, h) => {
      const jitter = 0.8 + random() * 0.4;
      total += v * jitter;
      return [h, v * jitter];
    });
    let x = random() * total;
    for (const [h, ww] of w) {
      x -= ww;
      if (x <= 0) {
        hour = h;
        break;
      }
    }
    if (windowHours) {
      delayMs = random() * windowHours * HOUR_MS;
      if (delayMs > 1500) break;
      continue;
    }
    delayMs = msUntilHour(tz, hour, now);
    if (delayMs > 2500) break;
  }
  if (delayMs < 1500) delayMs += 1500;
  return { hour, tz, delayMs };
}

/** Plan preview: distribution of local hours for N slots in a country. */
function preview(cc, n = 120, windowHours = 3) {
  const bins = Array(24).fill(0);
  for (let i = 0; i < n; i++) bins[scheduleFor(cc, { windowHours }).hour]++;
  return bins;
}

/** Wait `ms` but stay responsive to an abort signal. */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new Error('aborted'));
    }, { once: true });
  });
}

module.exports = { scheduleFor, msUntilHour, preview, sleep, HOUR_MS };
