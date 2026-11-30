'use strict';
/**
 * Device closer.
 *
 * Turns a booked unit into a real install so the attribution is not only an
 * impression but a closed conversion. Order is fixed and was learned the hard
 * way:
 *
 *   uninstall -> clear app data -> rotate GAID -> install -> launch -> read
 *
 * If the app is reinstalled over an existing copy (or its prefs survive),
 * AppsFlyer keeps the old record and the new signal reads as a miss no matter
 * how good it is.
 *
 * The install itself goes through a plain `market://` intent with the Play
 * client forced: only the Play client records a referrer, and only for the
 * `market://` form.
 */
const runner = require('./deviceRunner');
const attribution = require('./attribution');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SETTLE_MS = 60000;

/** Organic-shaped store URL: no referrer, so only an impression can claim it. */
function organicMarketUrl(pkg) {
  return `market://details?id=${pkg}`;
}

/** Referrer-bearing URL for the CTT (click) arm. */
function marketUrlFromTranid(pkg, tranid, dp) {
  const ref = `af_dp=${encodeURIComponent(dp || '')}&af_tranid=${tranid}`;
  return `market://details?id=${pkg}&referrer=${encodeURIComponent(ref)}`;
}

/**
 * Full close loop with reset and verdict read-back.
 * @param {object} opts
 *   pkg        package name
 *   organic    install with no referrer (proves an impression claimed it)
 *   storeUrl   explicit store URL to open
 *   tranid     tranid to rebuild a referrer for
 *   settle     seconds to wait before reading (default 60)
 *   pollMs     read-back poll interval (default 5s)
 *   readFor    seconds to keep polling for a verdict (default 120)
 */
async function closeLoop(opts = {}) {
  const pkg = opts.pkg;
  if (!pkg) throw new Error('closeLoop requires pkg');
  const out = { before: null, after: null, installed: false, verdict: null, error: null };

  try {
    if (runner.installed(pkg)) {
      runner.shell(`pm uninstall ${pkg}`);
      await sleep(3000);
    }
    // `pm clear` answers "Failed" (and execFileSync throws) when the package is
    // not installed, which is normal on a first run. Data is gone either way.
    try {
      runner.shell(`pm clear ${pkg}`);
    } catch {
      /* not installed */
    }

    out.before = runner.currentGaid();
    out.after = runner.rotateGaid ? runner.rotateGaid() : null;
    if (runner.rotateGaid) {
      out.after = await runner.waitNewGaid(out.before, opts.gaidTimeout || 25000);
      if (out.before && out.after === out.before) {
        out.error = 'gaid did not rotate';
        return out;
      }
    }

    const useReferrer = !opts.organic && (opts.storeUrl || opts.tranid);
    const target = useReferrer
      ? opts.storeUrl || marketUrlFromTranid(pkg, opts.tranid, opts.dp)
      : organicMarketUrl(pkg);
    runner.openStore(target);
    out.marketUrl = target;
    out.installed = await runner.autoInstall(pkg, (opts.installTimeout || 240) * 1000);
    if (!out.installed) {
      out.error = 'install did not complete';
      return out;
    }
    // Play's page can sit on 打开 after the install; make sure it really landed.
    if (!runner.installedStrict(pkg)) {
      out.error = 'package not present after Play reported done';
      return out;
    }

    // Play's page is still in front, and `am start` on top of it can be
    // swallowed (reporting "app is in background") while Play finishes up.
    // Go to the launcher first, and if that still fails, re-open the store
    // deep link — the 打开 button path is the last resort.
    runner.shell('input keyevent KEYCODE_HOME');
    await sleep(2000);
    runner.launch(pkg);
    if (!(await runner.waitRunning(pkg, 30000))) {
      runner.launch(pkg);
      if (!(await runner.waitRunning(pkg, 20000))) {
        out.error = 'app did not start';
        return out;
      }
    }
    // A cold process that is not in front never runs its launch attribution.
    await sleep(3000);
    if (!/shortplay/.test(runner.shell('dumpsys activity activities 2>/dev/null | grep -m1 topResumedActivity'))) {
      runner.shell(`am start -n ${runner.resolveLauncher(pkg)}`);
      await runner.waitRunning(pkg, 15000);
    }
    await sleep((opts.settle ?? SETTLE_MS / 1000) * 1000);

    // Keep polling even after a verdict appears: the SDK writes a local
    // "organic install" placeholder that carries no install_time, and the real
    // GCD answer can land seconds later. A verdict with no install_time is
    // provisional, so only stop early once the server has actually answered.
    const until = Date.now() + (opts.readFor || 120) * 1000;
    while (Date.now() < until) {
      const v = attribution.summarise(attribution.readAttribution(pkg));
      if (v) {
        out.verdict = v;
        if (v.installTime) break;
      }
      await sleep(opts.pollMs || 5000);
    }
    if (!out.verdict) out.error = 'no attribution record written';
    return out;
  } catch (err) {
    out.error = err.message;
    return out;
  }
}

module.exports = { closeLoop, organicMarketUrl, marketUrlFromTranid, SETTLE_MS };
