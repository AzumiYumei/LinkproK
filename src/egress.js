/**
 * Device egress forwarder.
 *
 * The emulator/phone points its global proxy here; this forwards through
 * UPSTREAM (the desktop proxy) so the device leaves from a chosen address.
 * `af_ip` is read back through this same path, so the two cannot drift.
 *
 * Plain HTTP gets rewritten to origin form; CONNECT gets tunnelled.
 * Requests are logged (one line each) because the log is the only proof that
 * the app really used the proxy rather than connecting direct.
 *
 * usage: UPSTREAM=http://127.0.0.1:7897 PORT=8899 node src/egress.js
 *        UPSTREAM_PORT=7897 node src/egress.js        (both shorthand)
 */
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = Number(process.env.PORT) || 8899;
const UPSTREAM = process.env.UPSTREAM
  ? new URL(process.env.UPSTREAM)
  : process.env.UPSTREAM_PORT
    ? new URL(`http://127.0.0.1:${process.env.UPSTREAM_PORT}`)
    : null;
const LOG = process.env.EGRESS_LOG ? path.resolve(process.env.EGRESS_LOG) : null;

if (LOG) fs.writeFileSync(LOG, '');

function log(line) {
  if (LOG) fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
}

const quiet = (s) => {
  s.on('error', () => s.destroy());
  return s;
};

function upstreamParts() {
  if (!UPSTREAM) return null;
  const auth = UPSTREAM.username
    ? `Basic ${Buffer.from(`${decodeURIComponent(UPSTREAM.username)}:${decodeURIComponent(UPSTREAM.password || '')}`).toString('base64')}`
    : null;
  return { host: UPSTREAM.hostname, port: Number(UPSTREAM.port) || 80, auth };
}

function connectVia(host, port, onSocket) {
  const up = upstreamParts();
  if (!up) {
    const s = quiet(net.connect(port, host, () => onSocket(s)));
    return;
  }
  const s = net.connect(up.port, up.host, () => {
    const authHeader = up.auth ? `Proxy-Authorization: Basic ${up.auth}\r\n` : '';
    s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${authHeader}\r\n`);
    let buf = '';
    const onData = (c) => {
      buf += c.toString('latin1');
      if (!buf.includes('\r\n\r\n')) return;
      s.removeListener('data', onData);
      if (!/^HTTP\/1\.[01] 200/.test(buf)) return s.destroy();
      onSocket(s);
    };
    s.on('data', onData);
  });
  quiet(s);
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url);
  } catch {
    res.writeHead(400);
    return res.end('bad url');
  }
  log(`${req.method} ${url.href}`);
  const up = upstreamParts();
  const targetPort = Number(url.port) || 80;
  const target = http.request(
    {
      host: up ? up.host : url.hostname,
      port: up ? up.port : targetPort,
      method: req.method,
      path: up ? url.href : url.pathname + url.search,
      headers: { ...req.headers, host: url.host, ...(up && up.auth ? { 'proxy-authorization': `Basic ${up.auth}` } : {}) },
    },
    (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    },
  );
  target.on('error', (e) => {
    if (!res.headersSent) res.writeHead(502);
    res.end(e.message);
  });
  req.pipe(target);
});
server.on('clientError', (e, sock) => sock.destroy());

server.on('connect', (req, sock, head) => {
  quiet(sock);
  const [host, port] = req.url.split(':');
  log(`CONNECT ${host}:${port || 443}`);
  connectVia(host, Number(port) || 443, (up) => {
    quiet(up);
    sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) up.write(head);
    up.pipe(sock);
    sock.pipe(up);
  });
});

process.on('uncaughtException', (e) => log(`ERR ${e.message}`));

server.listen(PORT, '0.0.0.0', () =>
  log(`listening 0.0.0.0:${PORT} upstream=${UPSTREAM ? `${UPSTREAM.hostname}:${UPSTREAM.port}` : 'direct'}`),
);
