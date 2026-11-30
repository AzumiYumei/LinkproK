'use strict';
/**
 * Runtime defaults. Campaign identity lives in profiles/*.json; this file only
 * covers how to move requests and where to keep state.
 */

const CONFIG = {
  // profile used when none is given on the command line
  defaultProfile: process.env.LINKPROK_PROFILE || 'flickreels-ctv',
  // profile used by `install`, so a closer knows what to expect back
  defaultInstallProfile: process.env.LINKPROK_INSTALL_PROFILE || 'flickreels-ctv',

  // Dedicated signal egress. Must be stable and cheap; its real IP is irrelevant
  // because `af_ip` is declared explicitly (verified 2026-11-29).
  senderProxy: process.env.LINKPROK_SENDER_PROXY || process.env.PROXY || null,

  // Local HTTP forwarder that the device's global proxy points at, i.e. the
  // device's own egress. `af_ip` is read from here.
  deviceProxy: process.env.LINKPROK_DEVICE_PROXY || 'http://127.0.0.1:8899',

  ledger: process.env.LINKPROK_LEDGER || 'data/ledger.jsonl',
  claimIps: process.env.LINKPROK_CLAIM_IPS || 'data/claim-ips.json',

  timeout: Number(process.env.LINKPROK_TIMEOUT) || 20000,
  rps: Number(process.env.LINKPROK_RPS) || 1.5,

  // An IP stays out of rotation for the whole lookback plus margin: AppsFlyer
  // caches the GCD per egress IP, so reuse shadows the new signal.
  claimCooldownHours: Number(process.env.LINKPROK_CLAIM_COOLDOWN_H) || 96,
  maxClaimsPerDay: Number(process.env.LINKPROK_MAX_CLAIMS_PER_DAY) || 500,

  // Proxy health probes. Must be IPv4-only: `af_ip` is a v4 literal, and dual
  // stack exits answer with a v6 first otherwise.
  ipEcho: process.env.LINKPROK_IP_ECHO || 'https://api.ipify.org',
  geoEcho: process.env.LINKPROK_GEO_ECHO || 'https://ipinfo.io/json',

  // Market weights used only for `plan` previews. Real geo comes from the IP.
  markets: [
    { cc: 'US', weight: 40, tz: 'America/New_York', lang: 'en-US' },
    { cc: 'HK', weight: 10, tz: 'Asia/Hong_Kong', lang: 'en' },
    { cc: 'IN', weight: 12, tz: 'Asia/Kolkata', lang: 'en-IN' },
    { cc: 'BD', weight: 8, tz: 'Asia/Dhaka', lang: 'en' },
    { cc: 'PK', weight: 6, tz: 'Asia/Karachi', lang: 'en' },
    { cc: 'ID', weight: 6, tz: 'Asia/Jakarta', lang: 'en' },
    { cc: 'PH', weight: 5, tz: 'Asia/Manila', lang: 'en' },
    { cc: 'NG', weight: 4, tz: 'Africa/Lagos', lang: 'en' },
    { cc: 'BR', weight: 4, tz: 'America/Sao_Paulo', lang: 'pt-BR' },
    { cc: 'VN', weight: 3, tz: 'Asia/Ho_Chi_Minh', lang: 'en' },
    { cc: 'TH', weight: 2, tz: 'Asia/Bangkok', lang: 'en' },
  ],
};

// Legacy shape kept so old call sites and tests keep working.
const GEO_MIX = CONFIG.markets;
const CAMPAIGN = {
  packageName: 'com.zyhwplatform.shortplay',
  impressionHost: 'https://impressions.onelink.me',
  oneLinkHost: 'https://flickreelsapp.onelink.me',
};

module.exports = { CONFIG, GEO_MIX, CAMPAIGN };
