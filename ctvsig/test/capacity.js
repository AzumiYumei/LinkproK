'use strict';
/* Streaming capacity probe: per-record bytes, IP collisions, load and recall
 * cost, without ever building one giant string.
 *
 * `CTVSIG_CAP_POOL=1` routes each record through the claim pool first, so the
 * dup figure reflects what a real pool-backed run gets; without it the probe
 * measures the raw SDK digs. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const sdk = require('../lib/sdk');
const { ClaimPool } = require('../lib/claimpool');

const N = Number(process.argv[2] || 500000);
const USE_POOL = !!process.env.CTVSIG_CAP_POOL;

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctvsig-cap-'));
  const file = path.join(tmp, 'ids.jsonl');
  const pool = USE_POOL ? new ClaimPool(path.join(tmp, 'claims.json')) : null;
  // a pool run needs the day quota to track N, or it just measures the cap
  if (pool) pool.maxPerDay = N;

  const ips = new Set();
  const blocks = new Set();
  const byCc = {};
  let dup = 0;
  let noIp = 0;
  let bytes = 0;

  const t0 = Date.now();
  const fd = fs.openSync(file, 'w');
  const batch = [];
  for (let i = 0; i < N; i++) {
    const kind = i % 2 ? 'mobile' : 'ctv';
    let r;
    if (pool) {
      const probe = sdk.generate({ kind });
      const ip = pool.reserve(probe.geo);
      if (!ip) noIp++;
      r = ip ? sdk.generate({ kind, geo: probe.geo, ip, ipSource: 'pool' }) : probe;
    } else {
      r = sdk.generate({ kind });
    }
    if (ips.has(r.ip)) dup++;
    ips.add(r.ip);
    blocks.add(r.ip.split('.').slice(0, 3).join('.'));
    byCc[r.geo] = (byCc[r.geo] || 0) + 1;
    const line = JSON.stringify(r) + '\n';
    bytes += Buffer.byteLength(line);
    batch.push(line);
    if (batch.length === 5000) {
      fs.writeSync(fd, batch.join(''));
      batch.length = 0;
    }
  }
  if (batch.length) fs.writeSync(fd, batch.join(''));
  fs.closeSync(fd);
  const genMs = Date.now() - t0;

  // load: stream + parse line by line (a whole-file read breaks past 512 MB)
  const back = [];
  const t1 = Date.now();
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) if (line) back.push(JSON.parse(line));
  const loadMs = Date.now() - t1;

  const q = back[Math.floor(back.length / 2)].ip;
  const t2 = Date.now();
  back.filter((r) => r.ip === q);
  const scanMs = Date.now() - t2;

  const perRec = bytes / N;
  const f = (n) => (n / 1024 / 1024).toFixed(1);
  console.log(`records          ${N}`);
  console.log(`gen              ${genMs} ms (${Math.round(N / (genMs / 1000))}/s)`);
  console.log(`bytes/record     ${perRec.toFixed(0)} -> ${f(bytes)} MiB`);
  console.log(`projected 50M    ${(perRec * 5e7 / 1024 ** 3).toFixed(1)} GiB`);
  console.log(`ip dup           ${dup} (${(dup / N * 100).toFixed(2)}%)`);
  console.log(`pool             ${USE_POOL ? `on, noIp ${noIp}` : 'off (raw SDK digs)'}`);
  console.log(`distinct /24     ${blocks.size}`);
  console.log(`load+parse       ${loadMs} ms`);
  console.log(`linear scan      ${scanMs} ms`);
  console.log(`countries        ${Object.keys(byCc).length}`);

  fs.rmSync(tmp, { recursive: true, force: true });
}

main();
