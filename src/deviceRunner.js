'use strict';
/**
 * Handset closer: turns a booked unit into a real install so the attribution is
 * not only an impression (VTA) but a full click->install conversion.
 *
 * Requires adb + one device (a spare phone or an emulator running Android 10+,
 * ideally on a proxy/VPN in the target market). Pure CLI, no Appium.
 */
const { execFileSync } = require('child_process');

function adb(args, opts = {}) {
  return execFileSync('adb', args, {
    encoding: 'utf8',
    timeout: opts.timeout || 60000,
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

/** adb shell with the whole remote command as one string (URLs contain &). */
function shell(cmd, opts = {}) {
  return adb(['shell', cmd], opts);
}

function devices() {
  return adb(['devices'])
    .split(/\r?\n/)
    .slice(1)
    .map((l) => l.split(/\s+/))
    .filter((p) => p[1] === 'device')
    .map((p) => p[0]);
}

function installed(pkg) {
  try {
    return shell(`pm list packages ${pkg}`).includes(pkg);
  } catch {
    return false;
  }
}

/**
 * Install from the OneLink store URL.
 *
 * Use the `market://` intent straight from OneLink: the Play *client* records
 * that referrer, whereas the `https://play.google.com/...` variant only sets it
 * for the "instant" web flow and is silently dropped when the Play task is
 * already alive (which is why the first attempt landed as Organic).
 */
function installFromStoreUrl(storeUrl) {
  const ref = (storeUrl.match(/referrer=([^&]+)/) || [])[1];
  const pkg = (storeUrl.match(/id=([\w.]+)/) || [, ''])[1];
  const decoded = decodeURIComponent(ref);
  const market = `market://details?id=${pkg}&referrer=${encodeURIComponent(decoded)}`;
  // force the Play client (a Xiaomi market would otherwise swallow market://)
  shell(`am start -a android.intent.action.VIEW -d "${market}" -p com.android.vending`);
  return market;
}

/** Bare product page: no referrer, so the install looks purely organic. */
function installOrganic(storeUrl) {
  const pkg = (storeUrl.match(/id=([\w.]+)/) || [, ''])[1];
  const market = `market://details?id=${pkg}`;
  shell(`am start -a android.intent.action.VIEW -d "${market}" -p com.android.vending`);
  return market;
}

/** Variant for phones where only the Play web URL works. */
function installFromPlayUrl(storeUrl) {
  const ref = (storeUrl.match(/referrer=([^&]+)/) || [])[1];
  const pkg = (storeUrl.match(/id=([\w.]+)/) || [, ''])[1];
  const play =
    'https://play.google.com/store/apps/details?id=' +
    pkg +
    '&referrer=' +
    encodeURIComponent(decodeURIComponent(ref));
  shell(`am start -a android.intent.action.VIEW -d "${play}" -p com.android.vending`);
  return play;
}

/** Wait until the package shows up (Play install), bounded. */
async function waitInstalled(pkg, ms = 180000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (installed(pkg)) return true;
    await new Promise((r) => setTimeout(r, 3000));
  }
  return installed(pkg);
}

/** Open a market:// URL with the Play client forced. */
function openStore(marketUrl) {
  shell(`am start -a android.intent.action.VIEW -d "${marketUrl}" -p com.android.vending`);
  return marketUrl;
}

/**
 * Launcher component of a package, or null.
 * `monkey` returns success while the app never starts (it is queued behind the
 * Play page), so the closer resolves the real activity and starts it.
 */
function resolveLauncher(pkg) {
  try {
    const out = shell(`cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${pkg}`);
    const m = out.match(/\b([\w.]+)\/([\w.$]+)\s*$/m);
    return m ? `${m[1]}/${m[2]}` : null;
  } catch {
    return null;
  }
}

function launch(pkg, component) {
  const comp = component || resolveLauncher(pkg);
  if (comp) shell(`am start -n ${comp}`);
  else shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
  return comp;
}

/** Block until the package has a running process. */
async function waitRunning(pkg, ms = 30000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      if (shell(`pidof ${pkg}`).trim()) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

const fs = require('fs');
const os = require('os');
const path = require('path');

/** Pull the current UI tree and return [{text,bounds,center}] for clickable labels. */
function uiNodes() {
  const remote = '/sdcard/lp_ui.xml';
  const local = path.join(os.tmpdir(), `lp_ui_${process.pid}.xml`);
  try {
    shell(`uiautomator dump ${remote}`);
    adb(['pull', remote, local]);
    const xml = fs.readFileSync(local, 'utf8');
    const out = [];
    const re = /<node[^>]*?text="([^"]*)"[^>]*?bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g;
    let m;
    while ((m = re.exec(xml))) {
      if (!m[1]) continue;
      const [x1, y1, x2, y2] = m.slice(2).map(Number);
      out.push({ text: m[1], x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) });
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      fs.unlinkSync(local);
    } catch {
      /* ignore */
    }
  }
}

const INSTALL_LABELS = [/^安装$/, /^Install$/i, /^更新$/, /^Update$/i];
const CONFIRM_LABELS = [/^确定$/, /^OK$/i, /^仍然安装$/, /^Install anyway$/i, /^继续$/, /^允许$/];
// Play shows this dialog when the download itself fails, not when a tap missed.
const RETRY_LABELS = [/^重试$/, /^Retry$/i, /^再试一次$/, /^知道了$/, /^Got it$/i];

/** Is the package installed? `pm list packages` can lag right after an install. */
function installedStrict(pkg) {
  try {
    if (shell(`pm path ${pkg}`).includes('package:')) return true;
  } catch {
    /* fall through */
  }
  try {
    return shell(`pm list packages ${pkg}`).split(/\r?\n/).some((l) => l.trim() === `package:${pkg}`);
  } catch {
    return false;
  }
}

/**
 * Drive the Play page to completion.
 *
 * `pm path` is the only trusted success signal: the page shows 打开/Open for an
 * already-installed app too, so a stale 打开 button would otherwise read as
 * "done" right after an uninstall.
 *
 * The page is also flaky on its own — it can sit on 请重试 forever if the load
 * failed — so a retry tap is tried before the scrolling fallback.
 */
async function autoInstall(pkg, ms = 240000) {
  const until = Date.now() + ms;
  let scrolled = 0;
  let misses = 0;
  while (Date.now() < until) {
    if (installedStrict(pkg)) return true;
    const nodes = uiNodes();
    const install = nodes.find((n) => INSTALL_LABELS.some((re) => re.test(n.text)));
    if (install) {
      shell(`input tap ${install.x} ${install.y}`);
      await new Promise((r) => setTimeout(r, 4000));
      continue;
    }
    const retry = nodes.find((n) => RETRY_LABELS.some((re) => re.test(n.text)));
    if (retry) {
      shell(`input tap ${retry.x} ${retry.y}`);
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    const confirm = nodes.find((n) => CONFIRM_LABELS.some((re) => re.test(n.text)));
    if (confirm) {
      shell(`input tap ${confirm.x} ${confirm.y}`);
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    if (++misses >= 2 && scrolled < 3) {
      shell('input swipe 640 900 640 400 300');
      scrolled++;
      misses = 0;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  return installedStrict(pkg);
}

/** AppsFlyer/attribution log lines, to confirm the SDK saw the click. */
function attributionLog(pkg, lines = 60) {
  try {
    adb(['logcat', '-c']);
    return adb(['logcat', '-d']).split(/\r?\n/).filter((l) => /appsflyer|attribution|tranid/i.test(l)).slice(-lines);
  } catch {
    return [];
  }
}

/** Raw AppsFlyer prefs (root) — holds the attribution verdict AppsFlyer stored. */
function attributionXml(pkg) {
  try {
    const xml = shell(`su -c ${JSON.stringify(`cat /data/data/${pkg}/shared_prefs/appsflyer-data.xml 2>/dev/null`)}`);
    return xml || null;
  } catch {
    return null;
  }
}

/** `attributionId` JSON out of that prefs file, if the SDK wrote one. */
function attributionOf(xml) {
  if (!xml) return null;
  const m = xml.match(/attributionId">([^<]+)</);
  if (!m) return null;
  return m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

/**
 * Read the device's current Google Advertising ID.
 *
 * GMS 26.x keeps the live value in `databases/node.db` (proto-encoded); the
 * `adid_settings.xml` string is only a vestige and is usually empty. Both are
 * checked, because older builds still use the prefs one.
 */
const GMS_ADID_PREFS = '/data/data/com.google.android.gms/shared_prefs/adid_settings.xml';
const GMS_ADID_DB = '/data/data/com.google.android.gms/databases/node.db';
const GAID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function currentGaid() {
  try {
    const xml = shell(`su -c ${JSON.stringify(`cat ${GMS_ADID_PREFS}`)}`);
    const m = xml.match(/adid_key">([0-9a-f-]{36})</i);
    if (m) return m[1];
  } catch {
    /* fall through to the db */
  }
  try {
    const db = shell(`su -c ${JSON.stringify(`grep -aoE '[0-9a-f-]{36}' ${GMS_ADID_DB}`)}`);
    const hits = (db.match(GAID_RE) || []).map((s) => s.toLowerCase());
    return hits.length ? hits[hits.length - 1] : null;
  } catch {
    return null;
  }
}

/**
 * Force a fresh GAID.
 *
 * Required between test installs: AppsFlyer keys the install record on the
 * device IFA, so reinstalling with the same one reads as Organic no matter
 * what we sent. Order is fixed — GMS must be dead before the files are edited,
 * otherwise it flushes its in-memory copy back over the write on restart.
 *
 * The new id is written straight into node.db (same length, so an in-place
 * sed is safe) and the prefs copy is blanked for consistency; GMS then serves
 * the new value to every SDK on the next query.
 */
function resetGaid() {
  const before = currentGaid();
  const next = require('./device').uuidV4();
  const run = (c) => {
    try {
      shell(c);
      return true;
    } catch {
      return false;
    }
  };

  run('am force-stop com.google.android.gms');
  run('am force-stop com.android.vending');
  if (before) run(`su -c ${JSON.stringify(`sed -i s/${before}/${next}/g ${GMS_ADID_DB} ${GMS_ADID_PREFS}`)}`);
  run(`su -c ${JSON.stringify(`sed -i 's|<string name="adid_key">[^<]*</string>|<string name="adid_key">${next}</string>|' ${GMS_ADID_PREFS}`)}`);
  run(`su -c ${JSON.stringify(`sed -i 's|<int name="adid_reset_count" value="[0-9]*"|<int name="adid_reset_count" value="99"|' ${GMS_ADID_PREFS}`)}`);
  run('am startservice com.google.android.gms/.ads.identifier.service.AdvertisingIdService');

  return { before, next };
}

/** Poll until the GAID differs from `before` (or timeout). */
async function waitNewGaid(before, ms = 25000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const now = currentGaid();
    if (now && now !== before) return now;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return currentGaid();
}

/** Force a fresh GAID. Aliases resetGaid; returns the same {before, next}. */
function rotateGaid() {
  return resetGaid();
}

module.exports = {
  adb,
  shell,
  devices,
  installed,
  installedStrict,
  installFromStoreUrl,
  installOrganic,
  installFromPlayUrl,
  openStore,
  autoInstall,
  waitInstalled,
  launch,
  resolveLauncher,
  waitRunning,
  attributionLog,
  attributionXml,
  attributionOf,
  currentGaid,
  resetGaid,
  rotateGaid,
  waitNewGaid,
};
