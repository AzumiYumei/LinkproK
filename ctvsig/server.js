'use strict';
/**
 * Zero-dependency HTTP API + static panel.
 *
 * Bind defaults to loopback: the panel drives real sends, and a proxy list can
 * carry credentials, so it should not be exposed without intent.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { CONFIG } = require('./lib/config');
const store = require('./lib/store');
const { ProxyPool, Governor } = require('./lib/proxy');
const { IdentityStore } = require('./lib/identities');
const { Ledger } = require('./lib/ledger');
const template = require('./lib/template');
const sdk = require('./lib/sdk');
const { Run } = require('./lib/runner');
const schedule = require('./lib/schedule');

const WEB = path.resolve(__dirname, 'web');
const MAX_BODY = 8 * 1024 * 1024;

const pool = new ProxyPool();
const identities = new IdentityStore();
const ledger = new Ledger();
let templates = store.readJson(CONFIG.templatesFile, []);
if (!fs.existsSync(CONFIG.templatesFile)) {
  // first boot: seed the bundled starters
  const seed = store.readJson(path.join(CONFIG.data, 'templates.flickreels.json'), []);
  if (seed.length) {
    templates = seed;
    store.writeJson(CONFIG.templatesFile, seed);
  }
}
const runs = new Map();
const clients = new Set();

/* ---------- helpers ---------- */

const json = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
};
const bad = (res, code, message) => json(res, code, { error: message });

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('请求体不是 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function saveTemplates() {
  store.writeJson(CONFIG.templatesFile, templates);
}

function broadcast(event) {
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) {
    try {
      // a stalled viewer must never back up the send loop: progress events are
      // full snapshots and slot events are cosmetic, so a slow client skips
      // frames instead of queueing megabytes inside the service
      if (res.writableLength > 1 << 20) continue;
      res.write(frame);
    } catch {
      clients.delete(res);
    }
  }
}

/* ---------- static ---------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.join(WEB, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(WEB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('404');
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

/* ---------- routes ---------- */

async function route(req, res, url) {
  const { pathname } = url;
  const method = req.method.toUpperCase();

  if (method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write(': hi\n\n');
    clients.add(res);
    const beat = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      clearInterval(beat);
      clients.delete(res);
    });
    return;
  }

  /* -- meta -- */
  if (method === 'GET' && pathname === '/api/meta') {
    const geos = sdk.geo.PACKS;
    return json(res, 200, {
      fields: template.keyCatalogSample(),
      platforms: ['tizen', 'webos', 'roku', 'androidtv', 'fireos', 'cast'],
      geos: Object.keys(geos).map((cc) => ({
        cc,
        lang: geos[cc].lang,
        tz: [...new Set(geos[cc].cities.map((c) => c[1]))],
        brands: Object.keys(geos[cc].model),
      })),
      limits: { maxConcurrency: CONFIG.maxConcurrency },
    });
  }

  if (method === 'GET' && pathname === '/api/stats') {
    const templateNames = new Map(templates.map((t) => [t.id, t.name]));
    const sum = ledger.summary();
    for (const k of Object.keys(sum.byTemplate)) {
      if (templateNames.has(k)) sum.byTemplate[templateNames.get(k)] = sum.byTemplate[k];
    }
    return json(res, 200, {
      ledger: sum,
      proxies: pool.stats().counts,
      identities: identities.stats(),
      templates: templates.length,
      running: [...runs.values()].filter((r) => r.state === 'running' || r.state === 'stopping').length,
      ledgerRows: sum.total,
    });
  }

  /* -- identities -- */
  if (pathname === '/api/identities' && method === 'GET') {
    const { searchParams } = url;
    return json(res, 200, identities.list({
      geo: searchParams.get('geo'),
      status: searchParams.get('status'),
      q: searchParams.get('q'),
      offset: Number(searchParams.get('offset')) || 0,
      limit: Math.min(Number(searchParams.get('limit')) || 100, 500),
    }));
  }

  if (pathname === '/api/identities/generate' && method === 'POST') {
    const body = await readBody(req);
    const count = Math.min(Number(body.count) || 10, 5000);
    if (body.useProxies) {
      const usable = pool.usable(body.geo || null);
    if (!usable.length) return bad(res, 400, '没有可用代理，无法以真实出口生成。先导入并体检代理，或关闭「使用代理出口」。');
      const rows = identities.generate(count, { proxies: usable, os: body.os || undefined, kind: body.kind || undefined });
      return json(res, 200, { rows });
    }
    const rows = identities.generate(count, { cc: body.cc || undefined, os: body.os || undefined, geo: body.geo || undefined, kind: body.kind || undefined });
    return json(res, 200, { rows, note: rows[0]?.ip_source === 'synthetic' ? '未使用代理，IP 为按国家段合成' : null });
  }

  if (pathname === '/api/identities' && method === 'DELETE') {
    const body = await readBody(req);
    if (body.all) {
      if (!body.confirm) return bad(res, 400, '传 confirm:true 才清空');
      identities.clear(body.consumedOnly);
      return json(res, 200, { ok: true, stats: identities.stats() });
    }
    identities.remove(body.ids || []);
    return json(res, 200, { ok: true, stats: identities.stats() });
  }

  /* -- proxies -- */
  if (pathname === '/api/proxies' && method === 'GET') {
    return json(res, 200, { rows: pool.rows().slice(0, 3000), stats: pool.stats() });
  }

  if (pathname === '/api/proxies' && method === 'POST') {
    const body = await readBody(req);
    const lines = String(body.text || '').split(/\r?\n/);
    const out = pool.addMany(lines);
    return json(res, 200, { ...out, stats: pool.stats() });
  }

  if (pathname === '/api/proxies' && method === 'DELETE') {
    const body = await readBody(req);
    if (body.all) {
      if (!body.confirm) return bad(res, 400, '传 confirm:true 才清空');
      for (const k of [...pool.items.keys()]) pool.items.delete(k);
      pool._save();
      return json(res, 200, { ok: true, stats: pool.stats() });
    }
    for (const k of body.keys || []) pool.items.delete(k);
    pool._save();
    return json(res, 200, { ok: true, stats: pool.stats() });
  }

  if (pathname === '/api/proxies/check' && method === 'POST') {
    const body = await readBody(req);
    const keys = (body.keys && body.keys.length ? body.keys : [...pool.items.keys()]).slice(0, 2000);
    if (!keys.length) return bad(res, 400, '代理池为空');
    const concurrency = Math.min(Number(body.concurrency) || 12, 40);
    broadcast({ type: 'check-start', total: keys.length });
    let cursor = 0;
    let done = 0;
    const worker = async () => {
      for (;;) {
        const i = cursor++;
        if (i >= keys.length) return;
        const item = await pool.verify(keys[i]);
        done++;
        broadcast({ type: 'check', row: item, done, total: keys.length });
        if (done === keys.length) broadcast({ type: 'check-end', stats: pool.stats() });
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, keys.length) }, worker));
    return json(res, 200, { stats: pool.stats() });
  }

  /* -- templates -- */
  if (pathname === '/api/templates' && method === 'GET') {
    return json(res, 200, { rows: templates });
  }

  if (pathname === '/api/templates' && method === 'POST') {
    const body = await readBody(req);
    const t = template.normalize(body);
    const i = templates.findIndex((x) => x.id === t.id);
    if (i >= 0) templates[i] = t;
    else templates.push(t);
    saveTemplates();
    return json(res, 200, { row: t });
  }

  if (pathname.startsWith('/api/templates/') && method === 'DELETE') {
    const id = decodeURIComponent(pathname.split('/').pop());
    templates = templates.filter((t) => t.id !== id);
    saveTemplates();
    return json(res, 200, { ok: true });
  }

  if (pathname.endsWith('/preview') && pathname.startsWith('/api/templates/') && method === 'POST') {
    const id = decodeURIComponent(pathname.split('/')[3]);
    const t = templates.find((x) => x.id === id);
    if (!t) return bad(res, 404, '模板不存在');
    return json(res, 200, { preview: template.preview(t) });
  }

  /**
   * Fill the template with a throwaway identity for the chosen country and
   * report, per slot, whether the value is fixed or substituted and by what.
   * Used by the send screen so the shape of the traffic is visible before a
   * run, and because identities are no longer kept anywhere.
   */
  if (pathname.endsWith('/fill') && pathname.startsWith('/api/templates/') && method === 'POST') {
    const id = decodeURIComponent(pathname.split('/')[3]);
    const t = templates.find((x) => x.id === id);
    if (!t) return bad(res, 404, '模板不存在');
    const body = await readBody(req);
    const cc = body.cc && body.cc !== 'all' ? String(body.cc) : undefined;
    const identity = sdk.generate({ country: cc, kind: t.kind, seed: Date.now() });
    const built = template.build(t, identity);
    const href = new URL(built.url);
    // values in order, since a template may repeat a key
    const builtQuery = t.query.filter(([k]) => k).map(([k]) => href.searchParams.get(k) ?? '');
    const headerOut = (name) => {
      const hit = Object.keys(built.headers).find((h) => h.toLowerCase() === String(name).toLowerCase());
      return hit ? built.headers[hit] : null;
    };
    const slot = (raw, out) => {
      const names = template.bindings(raw);
      return { raw: String(raw ?? ''), out: String(out ?? ''), filled: names.length > 0, by: names };
    };
    const query = t.query.filter(([k]) => k)
      .map(([k, v], i) => ({ name: k, ...slot(v, builtQuery[i]) }));
    return json(res, 200, {
      method: built.method,
      url: built.url,
      base: t.url,
      query,
      headers: t.headers.filter(([k]) => k).map(([k, v]) => ({ name: k, ...slot(v, headerOut(k)) })),
      body: t.method === 'POST' && t.bodyType !== 'none' ? { type: t.bodyType, ...slot(t.body, built.body) } : null,
      identity: { geo: identity.geo, ip: identity.ip, lang: identity.lang, ua: identity.ua, seed: identity._seed },
      success: { status: t.successStatus, body: t.successBody },
    });
  }

  if (pathname.endsWith('/probe') && pathname.startsWith('/api/templates/') && method === 'POST') {
    // one real shot, for checking the endpoint before a full run
    const id = decodeURIComponent(pathname.split('/')[3]);
    const t = templates.find((x) => x.id === id);
    if (!t) return bad(res, 404, '模板不存在');
    const body = await readBody(req);
    const geo = body.geo || null;
    const identity = identities.mint({ geo, kind: t.kind });
    const proxy = pool.pick(new Governor(1000), geo);
    // no egress configured: still probe over the direct connection
    const proxyKey = proxy ? proxy.key : null;
    const out = await require('./lib/sender').sendSignal({ tpl: t, identity, proxy: proxyKey, timeout: CONFIG.timeout });
    const localHour = schedule.localHourOf(identity.tz);
    ledger.add({
      run: 'probe', template: t.id, templateName: t.name, identity: identity.id, geo: identity.geo,
      ip: identity.ip, ipSource: identity.ip_source, proxy: proxyKey, status: out.status,
      httpStatus: out.httpStatus, ms: out.ms, ok: out.ok, problems: out.problems, body: out.body, request: out.request,
      tz: identity.tz || null, localHour,
    });
    return json(res, 200, { ...out, identity, proxy: proxyKey, localHour });
  }

  /* -- runs -- */
  if (pathname === '/api/runs' && method === 'GET') {
    return json(res, 200, { rows: [...runs.values()].map((r) => r.snapshot()).reverse() });
  }

  if (pathname === '/api/runs' && method === 'POST') {
    const def = await readBody(req);
    if (!def.templateId) return bad(res, 400, '缺少 templateId');
    if (!def.count || def.count < 1) return bad(res, 400, 'count 必须 ≥ 1');
    const t = templates.find((x) => x.id === def.templateId);
    if (!t) return bad(res, 404, '模板不存在');
    // recording mode: all | fail | none — unknown values fall back to 'all'
    const recordMode = ['all', 'fail', 'none'].includes(def.recordMode) ? def.recordMode : 'all';
    // no proxy is not fatal: with an empty pool the run egresses directly
    const noProxy = pool.usable(def.geoMode === 'all' ? null : def.geoMode).length === 0;
    const run = new Run({
      def: { ...def, recordMode, concurrency: Math.min(def.concurrency || CONFIG.defaultConcurrency, CONFIG.maxConcurrency), timeout: CONFIG.timeout },
      template: t,
      identities,
      proxies: pool,
      ledger,
      onEvent: broadcast,
    });
    run.prepare();
    runs.set(run.id, run);
    store.writeJson(CONFIG.runsFile, [...runs.values()].slice(-50).map((r) => r.snapshot()));
    run.run().catch((err) => broadcast({ type: 'run-error', run: run.id, error: err.message }));
    return json(res, 200, { run: run.snapshot() });
  }

  if (pathname.startsWith('/api/runs/') && method === 'POST' && pathname.endsWith('/stop')) {
    const id = pathname.split('/')[3];
    const run = runs.get(id);
    if (!run) return bad(res, 404, '运行不存在');
    run.stop();
    return json(res, 200, { run: run.snapshot() });
  }

  /* -- ledger -- */
  if (pathname === '/api/ledger' && method === 'GET') {
    const { searchParams } = url;
    return json(res, 200, ledger.list({
      run: searchParams.get('run'),
      geo: searchParams.get('geo'),
      status: searchParams.get('status'),
      template: searchParams.get('template'),
      offset: Number(searchParams.get('offset')) || 0,
      limit: Math.min(Number(searchParams.get('limit')) || 100, 500),
    }));
  }

  if (pathname === '/api/ledger' && method === 'DELETE') {
    ledger.clear();
    return json(res, 200, { ok: true });
  }

  /* -- scheduling preview -- */
  if (pathname === '/api/schedule' && method === 'GET') {
    const { searchParams } = url;
    const cc = searchParams.get('geo');
    const count = Math.min(Math.max(Number(searchParams.get('count')) || 240, 1), 20000);
    const concurrency = Math.min(Math.max(Number(searchParams.get('concurrency')) || 24, 1), 400);
    const windowHours = Number(searchParams.get('window')) || schedule.autoSpreadHours(count, concurrency);
    const countries = cc && cc !== 'all' ? [String(cc).toUpperCase()] : null;
    const plan = schedule.planWindow({
      countries,
      count,
      baseMs: Date.now(),
      spanMs: Math.max(0.05, windowHours) * schedule.HOUR_MS,
    });
    return json(res, 200, { geo: cc || 'all', hours: windowHours, bins: plan.bins });
  }

  return bad(res, 404, '未找到接口');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || `${CONFIG.bind}:${CONFIG.port}`}`);
  try {
    if (url.pathname.startsWith('/api/')) return await route(req, res, url);
    if (req.method !== 'GET') return bad(res, 405, '只支持 GET');
    return serveStatic(req, res, url.pathname);
  } catch (err) {
    if (!res.headersSent) bad(res, 400, err.message);
  }
});

function start() {
  return new Promise((resolve) => {
    server.listen(CONFIG.port, CONFIG.bind, () => {
      console.log(`ctvsig → http://${CONFIG.bind}:${CONFIG.port}`);
      resolve(server.address());
    });
  });
}

module.exports = { start, server, pool, identities, ledger };

if (require.main === module) start();
