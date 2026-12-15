'use strict';
/**
 * One signal = one identity + one template render + one HTTP exchange.
 *
 * The identity's `ip` is both declared (if a binding uses it) and used as
 * `X-Forwarded-For` unless the template already set that header. That is the
 * behaviour that makes an IP-claimed impression line up with the connection a
 * real TV would have made.
 */
const net = require('./net');
const template = require('./template');

async function sendSignal({ tpl, identity, markers, timeout = 25000 }) {
  const started = Date.now();
  // one-shot handles: a stored identity may be reused, a signal may not. A
  // retry passes the slot's `markers` so the same event is re-announced.
  const fresh = {
    ...identity,
    sub1: (markers && markers.sub1) || `LNK-${require('crypto').randomBytes(6).toString('hex')}`,
    clickid: (markers && markers.clickid) || require('crypto').randomUUID(),
  };
  // a template with a promotion pool binds the drama this slot drew, so
  // `{{promo_c}}`/`{{promo_deep_link}}` resolve to one landing link per signal
  if (markers && markers.promo) template.applyPromotion(fresh, markers.promo);
  const req = template.build(tpl, fresh);
  const headers = { ...req.headers };
  // the chain head must be this signal's own IP: if a stale literal is left in
  // the template, the platform reads the wrong device. So the template's slot
  // is a placeholder position, not a source of truth. The build context must
  // see the rewritten header, so headers is handed over by reference.
  const xffKey = Object.keys(headers).find((k) => k.toLowerCase() === 'x-forwarded-for');
  if (identity.ip) {
    if (xffKey) headers[xffKey] = identity.ip;
    else headers['X-Forwarded-For'] = identity.ip;
  }
  if (req.ctx) req.ctx.headers = headers;

  let res;
  try {
    res = await net.request({
      url: req.url,
      method: req.method,
      headers,
      body: req.body,
      timeout,
      follow: false,
    });
  } catch (err) {
    const verdict = template.judge(tpl, { status: 0, body: '', error: err.message }, req.ctx);
    return {
      ok: false,
      status: 'error',
      httpStatus: 0,
      ms: Date.now() - started,
      body: '',
      problems: verdict.problems,
      cacheState: verdict.cacheState,
      edge: false,
      request: { method: req.method, url: req.url, headers },
    };
  }

  const verdict = template.judge(tpl, res, req.ctx);
  return {
    ok: verdict.ok,
    status: verdict.ok ? 'sent' : 'failed',
    httpStatus: res.status,
    ms: Date.now() - started,
    body: res.body,
    problems: verdict.problems,
    cacheState: verdict.cacheState,
    // edge hit: the CDN answered for the origin (a failed outcome; the slot
    // settles once and the next planned slot proceeds normally)
    edge: Boolean(verdict.edge),
    request: { method: req.method, url: req.url, headers },
    upstreamHeaders: res.headers,
  };
}

module.exports = { sendSignal };
