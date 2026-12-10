'use strict';
/**
 * Local fixture: a fake signal endpoint.
 *
 * The endpoint answers like a tracking pixel: 200 `OK` when the bound fields
 * line up, 400 with a reason when they do not. That lets the whole pipeline be
 * exercised — identity, binding, scheduling, pacing, judgement, ledger, panel —
 * without any outside network.
 */
const http = require('http');

const PORT = Number(process.env.FIXTURE_PORT) || 9911;

const seen = [];

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (url.pathname === '/health') {
    res.writeHead(200);
    return res.end('ok');
  }
  if (url.pathname === '/ok') {
    const cc = url.searchParams.get('cc');
    const lang = url.searchParams.get('lang');
    const ua = req.headers['user-agent'] || '';
    const ip = req.headers['x-forwarded-for'] || '';
    // `delay` (ms, capped): a slow answer for exercising stop/resume paths
    const delay = Math.min(5000, Math.max(0, Number(url.searchParams.get('delay') || 0)));
    // `xcache=error` answers 200 + OK but with an error page header, so a test
    // can prove the sender judges it failed rather than counting a 200 as sent
    const xcache = url.searchParams.get('xcache') || 'Miss from cloudfront';
    const respond = () => {
      // the endpoint behaves like an ad server: rejects an incoherent pair
      if (cc && lang && !lang.includes('-')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'lang not locale-shaped', cc, lang }));
        return;
      }
      seen.push({ cc, lang, ua, ip, at: Date.now() });
      res.writeHead(200, { 'content-type': 'application/json', 'x-cache': xcache });
      res.end(JSON.stringify({ status: 'OK', cc, lang, ua_ok: ua.startsWith('Mozilla/5.0'), ip_ok: Boolean(ip) }));
    };
    if (delay) setTimeout(respond, delay);
    else respond();
    return;
  }
  if (url.pathname === '/seen') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ count: seen.length, last: seen.slice(-5) }));
  }
  res.writeHead(404);
  res.end('nope');
});

if (require.main === module) {
  server.listen(PORT, '127.0.0.1', () => console.log(`fixture on ${PORT}`));
}

module.exports = { server, PORT };
