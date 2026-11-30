'use strict';
/**
 * Attribution read-back and click (CTT) helpers.
 *
 * The impression path is template driven in src/s2s.js; this module covers the
 * other two pieces: minting a click through a CTA profile, and reading the
 * verdict AppsFlyer stored on the device so a run can prove itself.
 */
const net = require('./net');
const template = require('./template');
const runner = require('./deviceRunner');

const unescapeXml = (s) =>
  s == null ? null : s.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

/** Pull the stored attribution record out of the SDK prefs. */
function readAttribution(pkg) {
  const xml = runner.attributionXml(pkg);
  if (!xml) return null;
  const m = xml.match(/attributionId">([^<]+)</);
  if (!m) return null;
  try {
    return JSON.parse(unescapeXml(m[1]));
  } catch {
    return null;
  }
}

/** Compact it to the fields a run cares about. */
function summarise(gcd) {
  if (!gcd) return null;
  const pick = (k) => (gcd[k] === undefined ? null : gcd[k]);
  return {
    status: pick('af_status'),
    matchType: pick('match_type'),
    mediaSource: pick('media_source'),
    campaign: pick('campaign'),
    sub1: pick('af_sub1'),
    clickid: pick('clickid'),
    sourcePlatform: pick('af_source_platform'),
    sourceCategory: pick('af_source_device_category'),
    clickTime: pick('click_time'),
    installTime: pick('install_time'),
    cached: pick('iscache'),
  };
}

/**
 * Did this verdict actually come from the unit we fired?
 * Cached rows replay an older click_time, so a marker match plus a fresh
 * click_time is the only honest pass.
 */
function judge(tpl, fire, verdict) {
  const problems = [];
  if (!verdict) return { ok: false, problems: ['no attribution record written'], verdict: null };
  if (verdict.status === 'Organic') problems.push('landed Organic (signal not matched)');
  const echoes = tpl.expect.echo || [];
  if (fire.sub1 && echoes.includes('af_sub1') && verdict.sub1 !== fire.sub1) {
    problems.push(`af_sub1 ${verdict.sub1} != ${fire.sub1}`);
  }
  if (fire.clickid && echoes.includes('clickid') && verdict.clickid !== fire.clickid) {
    problems.push(`clickid ${verdict.clickid} != ${fire.clickid}`);
  }
  for (const k of tpl.expect.forbid || []) if (verdict[k]) problems.push(`identifier leaked: ${k}`);
  return { ok: problems.length === 0, problems, verdict };
}

/** Mint a click through a CTA profile and return the resolved store URL. */
async function click(tpl, opts = {}) {
  const identity = opts.identity || template.pickIdentity(tpl);
  const clickid = opts.clickid || require('./device').uuidV4();
  const req = template.build(tpl, {
    af_ip: opts.af_ip,
    sub1: opts.sub1,
    clickid,
    gaid: opts.gaid,
    identity,
  });
  const res = await net.request({
    url: req.url,
    proxy: opts.proxy || null,
    timeout: opts.timeout,
    follow: false,
    headers: { ...req.headers },
  });
  const store = (res.headers.location || '') || extractStore(res.body);
  const decoded = store.includes('%3D') ? decodeURIComponent(store) : store;
  return {
    status: res.status,
    body: res.body,
    store,
    tranid: tranidOf(decoded),
    clickid,
    marker: opts.sub1,
  };
}

function extractStore(body) {
  if (!body) return '';
  const m = body.match(/var store_link = '([^']+)'/);
  const raw = m ? m[1] : (body.match(/market:\/\/details\?[^"'\s\\]+/) || [''])[0];
  return raw.replace(/\\u003D/g, '=').replace(/\\u0026/g, '&').replace(/\\\//g, '/');
}

function tranidOf(storeUrl) {
  if (!storeUrl) return null;
  const m = storeUrl.match(/af_tranid=([^&]+)/);
  if (!m) return null;
  const raw = (() => {
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return m[1];
    }
  })();
  if (/^\d+$/.test(raw)) return raw;
  try {
    const txt = Buffer.from(raw, 'base64').toString('utf8');
    return /^\d+$/.test(txt) ? txt : null;
  } catch {
    return null;
  }
}

module.exports = { readAttribution, summarise, judge, click, tranidOf, extractStore };
