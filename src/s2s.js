'use strict';
/**
 * S2S signal dispatch — template driven.
 *
 * Shape rules come from the profile (see src/template.js); this module only
 * carries them out. What matters operationally:

 *   - the signal may leave from any proxy. `af_ip` is what AppsFlyer matches
 *     against, and it is honoured over the TCP source (measured on 2026-11-29:
 *     same URL, af_ip flipped from the sender's IP to the device's IP, verdict
 *     went Organic -> Non-organic). So the sender can sit in a cheap stable
 *     location while the claim IP tracks the installing device.
 *   - one fresh marker + one fresh clickid per signal, always. They are the only
 *     handles back to a later install.
 *   - the response is judged against the profile's expectation, never by
 *     vibes: `X-Cache: Error from cloudfront` is not decisive, an exact body is.
 */
const net = require('./net');
const template = require('./template');
const { uuidV4 } = require('./device');

function markerFor(prefix) {
  return `${prefix}-${uuidV4()}`;
}

/**
 * Send one impression.
 *
 * @param {object} tpl      loaded template
 * @param {object} opts
 *   af_ip      claim IP (must equal what the installing device egresses from)
 *   proxy      physical egress proxy for this request (may differ from af_ip)
 *   timeout
 *   forwardFor X-Forwarded-For value; defaults to af_ip
 *   sub1/clickid  reuse instead of minting
 *   identity   fixture override (from template.pickIdentity)
 *   gaid       for identifier arms
 *   lang
 */
async function send(tpl, opts = {}) {
  const sub1 = opts.sub1 || markerFor(tpl.app && tpl.app.name ? tpl.app.name.toLowerCase().replace(/\s+/g, '') : 'linkprok');
  const clickid = opts.clickid || uuidV4();
  const identity = opts.identity || template.pickIdentity(tpl);

  const req = template.build(tpl, {
    af_ip: opts.af_ip,
    sub1,
    clickid,
    gaid: opts.gaid,
    lang: opts.lang,
    identity,
  });

  const headers = { ...req.headers };
  const forwardFor = opts.forwardFor === undefined ? opts.af_ip : opts.forwardFor;
  if (forwardFor) headers['x-forwarded-for'] = forwardFor;

  let res;
  try {
    res = await net.request({
      url: req.url,
      proxy: opts.proxy || null,
      timeout: opts.timeout,
      follow: false,
      headers,
    });
  } catch (err) {
    return { ok: false, status: 0, body: '', url: req.url, marker: sub1, clickid, problems: [err.message] };
  }

  const verdict = template.checkResponse(tpl, res);
  return {
    ok: verdict.ok,
    status: res.status,
    body: verdict.body,
    cache: res.headers['x-cache'] || null,
    url: req.url,
    marker: sub1,
    clickid,
    problems: verdict.problems,
  };
}

module.exports = { send, markerFor };
