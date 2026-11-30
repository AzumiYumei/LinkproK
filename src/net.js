'use strict';
/**
 * Minimal HTTP(S) client with proxy support (HTTP CONNECT + SOCKS5).
 * Dependency-free on purpose: the whole tool runs on bare Node.
 */
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const { URL } = require('url');

const DEFAULT_TIMEOUT = 20000;

/** Parse "scheme://user:pass@host:port" | "host:port" | "user:pass@host:port" */
function parseProxy(raw) {
  if (!raw) return null;
  let s = String(raw).trim();
  if (!s) return null;
  let scheme = 'http';
  const m = s.match(/^([a-z0-9]+):\/\//i);
  if (m) {
    scheme = m[1].toLowerCase();
    s = s.slice(m[0].length);
  }
  let user = null;
  let pass = null;
  const at = s.lastIndexOf('@');
  if (at >= 0) {
    const cred = s.slice(0, at);
    s = s.slice(at + 1);
    const i = cred.indexOf(':');
    user = i >= 0 ? decodeURIComponent(cred.slice(0, i)) : decodeURIComponent(cred);
    pass = i >= 0 ? decodeURIComponent(cred.slice(i + 1)) : '';
  }
  const [host, port] = s.replace(/\/.*$/, '').split(':');
  if (!host) throw new Error(`bad proxy: ${raw}`);
  const p = Number(port);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) throw new Error(`bad proxy port: ${raw}`);
  if (!['http', 'https', 'socks5', 'socks5h', 'socks'].includes(scheme)) {
    throw new Error(`unsupported proxy scheme: ${scheme}`);
  }
  return { scheme, host, port: p, user, pass, raw: String(raw).trim() };
}

function formatProxy(p) {
  if (!p) return 'direct';
  return `${p.scheme}://${p.user ? `${p.user}:***@` : ''}${p.host}:${p.port}`;
}

/** Open a TCP tunnel to host:port through the proxy. */
function tunnel(proxy, host, port, timeout) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxy.port, proxy.host);
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      sock.destroy();
      reject(err);
    };
    sock.setTimeout(timeout || DEFAULT_TIMEOUT, () => fail(new Error('proxy connect timeout')));
    sock.once('error', (e) => fail(new Error(`proxy connect failed: ${e.message}`)));
    sock.once('connect', () => {
      if (proxy.scheme === 'socks5' || proxy.scheme === 'socks5h' || proxy.scheme === 'socks') {
        socks5Handshake(sock, host, port, proxy).then(() => resolve(sock), fail);
        return;
      }
      const auth = proxy.user
        ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.user}:${proxy.pass || ''}`).toString('base64')}\r\n`
        : '';
      sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`);
      let buf = '';
      const onData = (chunk) => {
        buf += chunk.toString('latin1');
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        sock.removeListener('data', onData);
        const status = Number(buf.slice(0, buf.indexOf('\r\n')).split(' ')[1]);
        if (status !== 200) return fail(new Error(`proxy CONNECT ${status}`));
        done = true;
        sock.setTimeout(0);
        resolve(sock);
      };
      sock.on('data', onData);
    });
  });
}

function socks5Handshake(sock, host, port, proxy) {
  return new Promise((resolve, reject) => {
    const methods = proxy.user ? [0x00, 0x02] : [0x00];
    sock.write(Buffer.from([0x05, methods.length, ...methods]));
    let stage = 'method';
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'method') {
        if (buf.length < 2) return;
        const [ver, method] = buf;
        buf = buf.subarray(2);
        if (ver !== 5) return reject(new Error('socks5 bad version'));
        if (method === 0x02) {
          stage = 'auth';
          const u = Buffer.from(proxy.user);
          const p = Buffer.from(proxy.pass || '');
          sock.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
          return;
        }
        if (method === 0x00) {
          stage = 'reply';
          return sendConnect();
        }
        return reject(new Error('socks5 no acceptable auth method'));
      }
      if (stage === 'auth') {
        if (buf.length < 2) return;
        if (buf[1] !== 0x00) return reject(new Error('socks5 auth rejected'));
        buf = buf.subarray(2);
        stage = 'reply';
        return sendConnect();
      }
      if (stage === 'reply') {
        if (buf.length < 4) return;
        const rep = buf[1];
        const atyp = buf[3];
        let need = 4;
        if (atyp === 0x01) need += 4;
        else if (atyp === 0x03) need += 1 + buf[4];
        else if (atyp === 0x04) need += 16;
        need += 2;
        if (buf.length < need) return;
        if (rep !== 0x00) return reject(new Error(`socks5 CONNECT reply ${rep}`));
        sock.removeListener('data', onData);
        resolve();
      }
    };
    const sendConnect = () => {
      const name = Buffer.from(host);
      if (name.length > 255) return reject(new Error('socks5 host too long'));
      sock.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 0xff])]));
    };
    sock.on('data', onData);
  });
}

/**
 * Request one URL. Returns { status, headers, body, url, redirects[] }.
 * `follow` = false keeps 3xx untouched (needed for tracking chains).
 */
async function request(opts) {
  const url = new URL(opts.url);
  if (!/^https?:$/.test(url.protocol)) throw new Error(`unsupported protocol: ${url.protocol}`);
  const secure = url.protocol === 'https:';
  const port = Number(url.port) || (secure ? 443 : 80);
  const timeout = opts.timeout || DEFAULT_TIMEOUT;
  const proxy = opts.proxy || null;

  let socket;
  if (proxy) {
    socket = await tunnel(proxy, url.hostname, port, timeout);
  }
  if (secure) {
    socket = await new Promise((resolve, reject) => {
      const opts = { host: url.hostname, port, servername: url.hostname };
      if (socket) Object.assign(opts, { socket });
      const t = tls.connect(opts);
      const to = setTimeout(() => reject(new Error('tls timeout')), timeout);
      t.once('secureConnect', () => {
        clearTimeout(to);
        resolve(t);
      });
      t.once('error', (e) => {
        clearTimeout(to);
        reject(new Error(`tls failed: ${e.message}`));
      });
    });
  }

  const headers = {
    host: url.host,
    accept: '*/*',
    'accept-encoding': 'identity',
    connection: 'close',
    ...(opts.headers || {}),
  };
  if (opts.body != null && !headers['content-type']) headers['content-type'] = 'application/json';
  if (opts.body != null) headers['content-length'] = Buffer.byteLength(opts.body);

  const head =
    `${opts.method || 'GET'} ${url.pathname}${url.search} HTTP/1.1\r\n` +
    Object.entries(headers)
      .map(([k, v]) => `${k}: ${v}`)
      .join('\r\n') +
    '\r\n\r\n';

  const raw = await new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    socket.setTimeout(timeout, () => {
      socket.destroy();
      reject(new Error('response timeout'));
    });
    socket.on('data', (c) => {
      chunks.push(c);
      size += c.length;
      if (size > (opts.maxBytes || 2 * 1024 * 1024)) socket.destroy();
    });
    socket.once('error', (e) => reject(new Error(e.message)));
    socket.once('close', () => resolve(Buffer.concat(chunks)));
    socket.write(head);
    if (opts.body != null) socket.write(opts.body);
  });

  const sep = raw.indexOf('\r\n\r\n');
  const headText = sep < 0 ? raw.toString('latin1') : raw.subarray(0, sep).toString('latin1');
  let bodyBuf = sep < 0 ? Buffer.alloc(0) : raw.subarray(sep + 4);
  const lines = headText.split('\r\n');
  const status = Number(lines[0].split(' ')[1]) || 0;
  const resHeaders = {};
  for (const line of lines.slice(1)) {
    const i = line.indexOf(':');
    if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    resHeaders[k] = resHeaders[k] ? `${resHeaders[k]}, ${v}` : v;
  }
  if (resHeaders['transfer-encoding'] === 'chunked' || resHeaders['content-encoding'] === 'gzip') {
    try {
      bodyBuf = await decodeBody(secure, socket, bodyBuf, resHeaders);
    } catch {
      /* best effort */
    }
  }
  let body = bodyBuf.toString('utf8');

  const result = { status, headers: resHeaders, body, url: url.href, redirects: [] };
  const location = resHeaders.location;
  if (opts.follow && location && status >= 300 && status < 400) {
    if ((opts.maxRedirects ?? 8) <= 0) return result;
    if (!/^https?:/i.test(location)) {
      result.terminal = location; // market:// etc.
      return result;
    }
    const next = new URL(location, url);
    result.redirects.push({ from: url.href, to: next.href, status });
    const r2 = await request({ ...opts, url: next.href, follow: true, maxRedirects: (opts.maxRedirects ?? 8) - 1 });
    return { ...r2, redirects: [...result.redirects, ...r2.redirects] };
  }
  return result;
}

function decodeBody(secure, socket, initial, headers) {
  if (headers['transfer-encoding'] !== 'chunked') return Promise.resolve(initial);
  return new Promise((resolve) => {
    let buf = initial;
    let done = false;
    const tryParse = () => {
      const out = [];
      let i = 0;
      while (i < buf.length) {
        const eol = buf.indexOf('\r\n', i);
        if (eol < 0) return false;
        const size = parseInt(buf.subarray(i, eol).toString('latin1'), 16);
        if (Number.isNaN(size)) return false;
        if (buf.length < eol + 2 + size + 2) return false;
        out.push(buf.subarray(eol + 2, eol + 2 + size));
        i = eol + 2 + size + 2;
        if (size === 0) {
          done = true;
          resolve(Buffer.concat(out));
          return true;
        }
      }
      return false;
    };
    if (tryParse()) return;
    const onData = (c) => {
      buf = Buffer.concat([buf, c]);
      if (!done) tryParse();
    };
    socket.on('data', onData);
    socket.once('close', () => {
      socket.removeListener('data', onData);
      if (!done) resolve(buf);
    });
  });
}

module.exports = { parseProxy, formatProxy, request, tunnel };
