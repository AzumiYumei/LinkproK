'use strict';
/**
 * Minimal HTTP(S) client, dependency-free so the tool runs on a bare Node
 * install.
 *
 * Uses bounded Keep-Alive pools by default so high-rate sending does not burn
 * CPU and ephemeral sockets on fresh TCP/TLS handshakes for every signal, while
 * still returning raw headers and body verbatim for template verification.
 */
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { CONFIG } = require('./config');

const DEFAULT_TIMEOUT = 25000;

const agentOpts = {
  keepAlive: true,
  keepAliveMsecs: 15000,
  maxSockets: 256,
  maxFreeSockets: 64,
  scheduling: 'lifo',
};
const httpAgent = new http.Agent(agentOpts);
const httpsAgent = new https.Agent(agentOpts);

function hasHeader(headers, target) {
  const lower = target.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function collectRawHeaders(rawHeaders) {
  const out = {};
  if (!Array.isArray(rawHeaders)) return out;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const k = String(rawHeaders[i]).toLowerCase();
    const v = String(rawHeaders[i + 1]).trim();
    out[k] = out[k] ? `${out[k]}, ${v}` : v;
  }
  return out;
}

/**
 * Request one URL.
 * @param {object} opts { url, method, headers, body, timeout, follow, maxBytes, keepAlive }
 * @returns {Promise<{status:number, headers:object, body:string, url:string, ms:number}>}
 */
async function request(opts) {
  const started = Date.now();
  const url = new URL(opts.url);
  if (!/^https?:$/.test(url.protocol)) throw new Error(`unsupported protocol: ${url.protocol}`);
  const secure = url.protocol === 'https:';
  const timeout = opts.timeout || DEFAULT_TIMEOUT;
  const maxBytes = opts.maxBytes || 1024 * 1024;
  const usePool = opts.keepAlive !== false && CONFIG.keepAlive !== false;

  const headers = { ...(opts.headers || {}) };
  if (!hasHeader(headers, 'accept')) headers.accept = '*/*';
  if (!hasHeader(headers, 'accept-encoding')) headers['accept-encoding'] = 'identity';
  if (opts.body != null) {
    if (!hasHeader(headers, 'content-length')) headers['content-length'] = Buffer.byteLength(opts.body);
    if (!hasHeader(headers, 'content-type')) headers['content-type'] = 'application/x-www-form-urlencoded';
  }

  const mod = secure ? https : http;
  const agent = usePool ? (secure ? httpsAgent : httpAgent) : false;

  const resData = await new Promise((resolve, reject) => {
    let settled = false;
    let truncated = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const req = mod.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: Number(url.port) || (secure ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: opts.method || 'GET',
      headers,
      agent,
      timeout,
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        if (truncated) return;
        size += chunk.length;
        if (size > maxBytes) {
          const keep = chunk.subarray(0, Math.max(0, chunk.length - (size - maxBytes)));
          if (keep.length) chunks.push(keep);
          truncated = true;
          res.destroy();
          finish(null, {
            status: res.statusCode || 0,
            headers: collectRawHeaders(res.rawHeaders),
            body: Buffer.concat(chunks).toString('utf8'),
          });
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        finish(null, {
          status: res.statusCode || 0,
          headers: collectRawHeaders(res.rawHeaders),
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
      res.on('close', () => {
        if (!settled && truncated) {
          finish(null, {
            status: res.statusCode || 0,
            headers: collectRawHeaders(res.rawHeaders),
            body: Buffer.concat(chunks).toString('utf8'),
          });
        }
      });
      res.on('error', (err) => {
        if (truncated) return;
        finish(new Error(err.message));
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error('response timeout'));
    });
    req.on('error', (err) => {
      if (truncated) return;
      finish(new Error(err.message));
    });
    if (opts.body != null) req.write(opts.body);
    req.end();
  });

  const result = {
    status: resData.status,
    headers: resData.headers,
    body: resData.body,
    url: url.href,
    ms: Date.now() - started,
  };
  const location = resData.headers.location;
  if (opts.follow && location && resData.status >= 300 && resData.status < 400 && (opts.maxRedirects ?? 5) > 0) {
    if (!/^https?:/i.test(location)) return result;
    return request({ ...opts, url: new URL(location, url).href, maxRedirects: (opts.maxRedirects ?? 5) - 1 });
  }
  return result;
}

module.exports = { request, DEFAULT_TIMEOUT, httpAgent, httpsAgent };
