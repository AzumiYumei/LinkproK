'use strict';
/**
 * Minimal HTTP(S) client, dependency-free so the tool runs on a bare Node
 * install.
 *
 * Slightly different from a normal client on purpose: every call returns the
 * raw status line, headers and body so a signal's reply can be judged and
 * logged verbatim.
 */
const net = require('net');
const tls = require('tls');
const { URL } = require('url');

const DEFAULT_TIMEOUT = 25000;

/**
 * Request one URL.
 * @param {object} opts { url, method, headers, body, timeout, follow, maxBytes }
 * @returns {Promise<{status:number, headers:object, body:string, url:string, ms:number}>}
 */
async function request(opts) {
  const started = Date.now();
  const url = new URL(opts.url);
  if (!/^https?:$/.test(url.protocol)) throw new Error(`unsupported protocol: ${url.protocol}`);
  const secure = url.protocol === 'https:';
  const port = Number(url.port) || (secure ? 443 : 80);
  const timeout = opts.timeout || DEFAULT_TIMEOUT;

  let socket;
  if (secure) {
    socket = await new Promise((resolve, reject) => {
      const t = tls.connect({ host: url.hostname, port, servername: url.hostname });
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
  if (!socket) socket = net.connect({ host: url.hostname, port });

  const headers = {
    host: url.host,
    accept: '*/*',
    'accept-encoding': 'identity',
    connection: 'close',
    ...(opts.headers || {}),
  };
  if (opts.body != null) {
    headers['content-length'] = Buffer.byteLength(opts.body);
    if (!headers['content-type']) headers['content-type'] = 'application/x-www-form-urlencoded';
  }
  const head =
    `${opts.method || 'GET'} ${url.pathname}${url.search} HTTP/1.1\r\n` +
    Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') +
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
      if (size > (opts.maxBytes || 1024 * 1024)) socket.destroy();
    });
    socket.once('error', (e) => reject(new Error(e.message)));
    socket.once('close', () => resolve(Buffer.concat(chunks)));
    socket.write(head);
    if (opts.body != null) socket.write(opts.body);
  });

  const sep = raw.indexOf('\r\n\r\n');
  const headText = sep < 0 ? raw.toString('latin1') : raw.subarray(0, sep).toString('latin1');
  const bodyBuf = sep < 0 ? Buffer.alloc(0) : raw.subarray(sep + 4);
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
  let body = bodyBuf.toString('utf8');
  if (resHeaders['transfer-encoding'] === 'chunked') body = dechunk(bodyBuf);

  const result = { status, headers: resHeaders, body, url: url.href, ms: Date.now() - started };
  const location = resHeaders.location;
  if (opts.follow && location && status >= 300 && status < 400 && (opts.maxRedirects ?? 5) > 0) {
    if (!/^https?:/i.test(location)) return result;
    return request({ ...opts, url: new URL(location, url).href, maxRedirects: (opts.maxRedirects ?? 5) - 1 });
  }
  return result;
}

function dechunk(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const eol = buf.indexOf('\r\n', i);
    if (eol < 0) break;
    const size = parseInt(buf.subarray(i, eol).toString('latin1'), 16);
    if (Number.isNaN(size)) break;
    const start = eol + 2;
    out.push(buf.subarray(start, start + size));
    if (size === 0) break;
    i = start + size + 2;
  }
  return Buffer.concat(out).toString('utf8');
}

module.exports = { request, DEFAULT_TIMEOUT };
