'use strict';
/**
 * 人工重跑用：从 RIPE Stat 的 announced-prefixes 拉每个 ASN 的公告前缀，
 * 折叠成 /16 粒度后写 `src/prefixes.json`。
 *
 *   node scripts/gen-prefixes.js
 *
 * 为什么不按 /20–/24 原样存：现有 `util.addressIn` 只填后两段（/16），
 * 折叠成 /16 后与产出形态同构，调用方与既有断言都不用改。单 ISP 限额
 * 与冲突去重也在这里做完，运行期只读 JSON。
 */
const fs = require('fs');
const path = require('path');
const https = require('https');

const OUT = path.join(__dirname, '..', 'src', 'prefixes.json');
const DELAY_MS = 400;
/** Capacity sizing: one /16 folds to 254×254 host addresses for the enumerator.
 * A single-country task needs >10M unique households, so the heavy markets must
 * carry enough prefixes: US 360 × 64516 ≈ 23.2M, and the whole set ≈ 330M.
 * `PER_ISP_CAP` bounds per-ASN noise; `PER_COUNTRY.max` caps the file size for
 * the fat markets. Cross-country duplicates are resolved at load (data.js). */
const PER_COUNTRY = { min: 60, max: 360 };
const PER_ISP_CAP = 120;
const ISP_TARGET = 6;

/** 市场 → { 运营商名: ASN }。名字沿用 data.js 里既有的住宅 ISP。 */
const ASN = {
  US: { 'Comcast Cable': 7922, 'Charter Spectrum': 11426, 'AT&T Internet': 7018, 'Verizon Fios': 701, 'CenturyLink': 209, 'Cox Communications': 22773 },
  GB: { 'Virgin Media': 5089, BT: 2856, 'Sky Broadband': 5607, TalkTalk: 9105 },
  CA: { Rogers: 812, Bell: 577, Telus: 852, Shaw: 6327 },
  AU: { Telstra: 1221, Optus: 4804, TPG: 7545, iiNet: 4739 },
  DE: { 'Deutsche Telekom': 3320, Vodafone: 3209, '1&1': 8560, O2: 6805 },
  FR: { Orange: 3215, SFR: 15557, Free: 12322, Bouygues: 5410 },
  ES: { Movistar: 3352, Vodafone: 12430, Orange: 12479, Yoigo: 15704 },
  IT: { TIM: 3269, Vodafone: 30722, Fastweb: 12874, Iliad: 1267 },
  NL: { KPN: 1136, Ziggo: 33915, 'T-Mobile': 50266, Delta: 15542 },
  BR: { 'Vivo Fibra': 27699, Claro: 28573, TIM: 26615, Oi: 7738 },
  MX: { Telmex: 8151, Izzi: 18734, Megacable: 13999, Totalplay: 17072 },
  AR: { Fibertel: 10318, Telecom: 7303, Movistar: 22927 },
  IN: { 'Jio Fiber': 55836, 'Airtel Xstream': 9498, BSNL: 9829, 'ACT Fibernet': 24309, Hathway: 17488 },
  ID: { IndiHome: 7713, 'First Media': 23700, Biznet: 17451, MyRepublic: 138840 },
  PH: { 'PLDT Home': 9299, Globe: 4775, 'Converge ICT': 17639, Sky: 23944 },
  VN: { Viettel: 7552, VNPT: 45899, FPT: 18403, CMC: 38254 },
  TH: { 'AIS Fibre': 133543, 'True Online': 7470, '3BB': 45758, TOT: 23969 },
  TR: { 'Turk Telekom': 9121, Turkcell: 15924, Vodafone: 15897, TurkNet: 12735 },
  PL: { Orange: 5617, Play: 39603, UPC: 6830, Netia: 12741 },
  JP: { NTT: 4713, SoftBank: 17676, KDDI: 2516, 'So-net': 2527 },
  KR: { KT: 4766, 'SK Broadband': 9318, 'LG U+': 3786 },
  SA: { STC: 39891, Mobily: 35819, Zain: 41125, Salam: 39386 },
  AE: { Etisalat: 5384, du: 15802 },
  EG: { WE: 8452, Orange: 36992, Vodafone: 24863, Etisalat: 5536 },
  ZA: { Telkom: 5713, Vumatel: 37611, Vodacom: 29975, Afrihost: 37611 },
  NG: { MTN: 29465, Airtel: 36873, Glo: 37282, Spectranet: 37148 },
};

/* 聚合 ASN 会一次给出大量 /16（如 TE 级骨干），单国超过上限时按顺序截断即可。 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'user-agent': 'ctvsig-prefix-gen/1' } }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (body += d));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(err);
          }
        });
      })
      .on('error', reject);
  });
}

/** 只收 IPv4 的 /16–/24，折叠到 /16 并去重。 */
function foldTo16(list) {
  const seen = new Set();
  for (const p of list) {
    if (p.prefix == null) continue;
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(p.prefix);
    if (!m) continue;
    const bits = Number(m[5]);
    if (bits < 16 || bits > 24) continue;
    seen.add(`${m[1]}.${m[2]}`);
  }
  return [...seen].sort();
}

async function main() {
  // Reruns fetch from a public API that sometimes hiccups (seen: DNS failure
  // mid-run, leaving countries at zero). Merge with the previous file so a bad
  // run never shrinks what is already known; the union is order-stable because
  // rows are `[prefix, name]` strings and fresh rows come first.
  let prev = {};
  try {
    prev = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  } catch {
    prev = {};
  }
  const out = {};
  const failures = [];
  const keys = Object.keys(ASN);
  let next = 0;

  async function worker() {
    while (next < keys.length) {
      const cc = keys[next++];
      const isps = ASN[cc];
      const fresh = [];
      const names = Object.keys(isps);
      for (const name of names) {
        if (fresh.length >= PER_COUNTRY.max) break;
        const asn = isps[name];
        try {
          const json = await fetchJson(`https://stat.ripe.net/data/announced-prefixes/data.json?resource=AS${asn}`);
          const folded = foldTo16(json.data.prefixes || []).slice(0, PER_ISP_CAP);
          for (const p of folded) fresh.push([p, name]);
        } catch (err) {
          failures.push(`${cc} ${name} AS${asn}: ${err.message}`);
        }
        await sleep(DELAY_MS);
      }
      const rows = fresh.slice(0, PER_COUNTRY.max);
      const seen = new Set(rows.map((r) => r[0]));
      for (const r of Array.isArray(prev[cc]) ? prev[cc] : []) {
        if (rows.length >= PER_COUNTRY.max) break;
        if (seen.has(r[0])) continue;
        seen.add(r[0]);
        rows.push(r);
      }
      out[cc] = rows.length ? rows : null;
      console.log(`${cc}: ${fresh.length} 新 / ${out[cc] ? out[cc].length : 0} 条`);
    }
  }
  await Promise.all(Array.from({ length: 5 }, worker));

  const empty = Object.entries(out).filter(([, v]) => !v || v.length < PER_COUNTRY.min).map(([k, v]) => `${k}=${v ? v.length : 0}`);
  if (empty.length) console.log(`\n未达 ${PER_COUNTRY.min} 条（保留手写兜底即可）：${empty.join(' ')}`);
  if (failures.length) console.log(`\n跳过：\n${failures.join('\n')}`);

  // 并发完成顺序不定，落盘前按 ASN 表的键序重建，保证同一输入两次输出逐字相同
  const ordered = {};
  for (const cc of keys) ordered[cc] = out[cc];
  fs.writeFileSync(OUT, `${JSON.stringify(ordered, null, 2)}\n`);
  console.log(`\n写入 ${OUT}`);
}

if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
module.exports = { ASN, foldTo16, PER_COUNTRY, PER_ISP_CAP };
