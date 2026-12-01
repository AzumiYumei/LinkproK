#!/usr/bin/env node
'use strict';
/**
 * geoidentity CLI
 *
 *   geoidentity US                     一份美国 CTV 身份
 *   geoidentity DE --mobile -n 5       五份德国手机身份
 *   geoidentity --any -n 20            按权重混合 20 份
 *   geoidentity JP --seed 42           可复现
 *   geoidentity --countries            列出支持的国家
 *   geoidentity US --ip 88.12.34.56    固定出口
 *   geoidentity FR --fill "R={{region}}"   渲染模板
 */
const api = require('../src');

const argv = process.argv.slice(2);
const opt = { n: 1, kind: 'ctv', json: false, country: null, seed: null, ip: null, os: null, fill: [], pretty: false };
let explicit = null;

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '-h' || a === '--help') return help();
  else if (a === '--countries') return listCountries();
  else if (a === '--mobile') opt.kind = 'mobile';
  else if (a === '--ctv') opt.kind = 'ctv';
  else if (a === '--any') opt.country = null;
  else if (a === '--json' || a === '-j') opt.json = true;
  else if (a === '--pretty' || a === '-p') opt.pretty = true;
  else if (a === '-n') opt.n = Number(argv[++i]) || 1;
  else if (a === '--seed') opt.seed = argv[++i];
  else if (a === '--ip') opt.ip = argv[++i];
  else if (a === '--os') opt.os = argv[++i];
  else if (a === '--fill') opt.fill.push(argv[++i]);
  else if (!a.startsWith('-') && /^[A-Za-z]{2}$/.test(a)) { opt.country = a.toUpperCase(); explicit = a; }
  else { console.error(`未知参数: ${a}`); process.exit(2); }
}

let rows;
try {
  rows = api.generateMany(Math.max(1, opt.n), {
    country: opt.country,
    kind: opt.kind,
    seed: opt.seed,
    ip: opt.ip,
    os: opt.os,
  });
} catch (err) {
  console.error('生成失败:', err.message);
  process.exit(1);
}

if (opt.fill.length) {
  for (const r of rows) {
    for (const tpl of opt.fill) console.log(api.resolve(r, tpl));
  }
  return;
}

const slim = (r) => {
  if (opt.json) return r;
  return [
    `${r.id}  ${r.label}`,
    `  ip        ${r.ip} (${r.ip_source})  isp ${r.isp}`,
    `  geo       ${r.geo}  ${r.region}  ${r.city}  ${r.postal}  区号 ${r.area_code}`,
    `  locale    ${r.lang}  ${r.tz}  GMT${r.offset >= 0 ? '-' : '+'}${Math.abs(r.offset) / 60}`,
    `  device    ${r.platform} ${r.os_version} ${r.brand} ${r.model}  ${r.screen}  dpr ${r.dpr}`,
    `  ids       ${r.device_id}  gaid ${r.gaid}`,
    `  ua        ${r.ua}`,
    r.lat ? `  gps       ${r.lat}, ${r.lng}` : '',
  ].filter(Boolean).join('\n');
};

if (opt.json) {
  const body = rows.length === 1 ? rows[0] : rows;
  console.log(JSON.stringify(body, null, opt.pretty ? 2 : 0));
} else {
  console.log(rows.map(slim).join('\n\n'));
}

function listCountries() {
  for (const c of api.countries()) {
    const meta = api.country(c);
    console.log(`${c}  ${meta.lang}  ${meta.cities.length} 城  ${meta.brands.join('/')}`);
  }
}

function help() {
  console.log(`geoidentity — 地区自洽的虚假用户信息

用法: geoidentity <CC>|--any [选项]

  CC                 国家代码，如 US DE JP（见 --countries）
  --any              不指定，按权重混合
  --mobile           手机身份（默认是电视 CTV）
  --os <shell>       指定电视外壳 tizen/webos/roku/androidtv/fireos/cast
  --ip <addr>        固定出口 IP（国家随之定为该 IP 所属）
  --seed <s>         可复现随机源
  -n <count>         生成条数（默认 1）
  --fill <tpl>       按 {{键}} 渲染模板，可重复
  -j, --json         输出 JSON
  -p, --pretty       配合 JSON，缩进
  --countries        列出国家

示例:
  geoidentity SG --mobile -n 3 -j
  geoidentity DE --seed 7 --fill "{{User-Agent}}"
  geoidentity --any -n 50 -j > users.json`);
}
