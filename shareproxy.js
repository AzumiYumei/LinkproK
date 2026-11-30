/**
 * Tiny forward proxy so the phone can egress through the same IP as the S2S
 * signal. Chains to UPSTREAM (the desktop's own proxy) when set, so the phone's
 * traffic leaves from the exact address we put into `af_ip`.
 *
 * usage: UPSTREAM=http://127.0.0.1:7897 node shareproxy.js
 */
const http = require('http');
const net = require('net');
const { URL } = require('url');

const PORT = Number(process.env.PORT || 8899);
const UPSTREAM = process.env.UPSTREAM ? new URL(process.env.UPSTREAM) : null;

const quiet = (s) => {
  s.on('error', () => s.destroy());
  return s;
};

function connectVia(host, port, onSocket) {
  if (!UPSTREAM) {
    const s = quiet(net.connect(port, host, () => onSocket(s)));
    return;
  }
  const s = net.connect(Number(UPSTREAM.port), UPSTREAM.hostname, () => {
    s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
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
  const u = http.request(
    {
      host: url.hostname,
      port: Number(url.port) || 80,
      method: req.method,
      path: url.pathname + url.search,
      headers: { ...req.headers, host: url.host },
    },
    (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    },
  );
  u.on('error', (e) => {
    if (!res.headersSent) res.writeHead(502);
    res.end(e.message);
  });
  req.pipe(u);
});
server.on('clientError', (e, sock) => sock.destroy());

server.on('connect', (req, sock, head) => {
  quiet(sock);
  const [host, port] = req.url.split(':');
  console.log('[connect]', host);
  connectVia(host, Number(port) || 443, (up) => {
    quiet(up);
    sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) up.write(head);
    up.pipe(sock);
    sock.pipe(up);
  });
});

process.on('uncaughtException', (e) => console.error('[proxy]', e.message));

server.listen(PORT, '0.0.0.0', () => console.log(`shared egress proxy on 0.0.0.0:${PORT} upstream=${UPSTREAM || 'direct'}`));
