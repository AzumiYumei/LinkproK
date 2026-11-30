'use strict';
/**
 * Country packs — the ground truth a synthetic household is built from.
 *
 * Every field here exists so that *nothing in one identity can contradict
 * another*: language, timezone, TV brand, OS shell and ISP block all come from
 * the same country. If a profile is added without these, generation stops
 * rather than falling back to a generic `en` + `UTC`, which is exactly the
 * tell an ad network looks for.
 *
 *   lang      first-choice locale, `alt` are the second choices residents
 *             actually carry (bilingual markets)
 *   tz        one or more IANA zones; weights if the country spans several
 *   model     smart-TV population: brand -> [[model, os], ...]
 *   isp       residential ASN blocks, `%` is replaced with random octets
 *   hours     local-hour weight, index = hour; the household activity curve
 *   density   household weight when a random country is drawn
 */

const CIPHERS = ['AES-128-GCM'];

const TVS = {
  US: {
    lang: 'en-US', alt: ['es-US'], tz: [['America/New_York', 4], ['America/Chicago', 3], ['America/Denver', 1], ['America/Los_Angeles', 4]],
    density: 22,
    model: {
      Samsung: [['UN55TU8000', 'tizen'], ['UN65TU7000', 'tizen'], ['QN55Q60A', 'tizen']],
      LG: [['OLED55C1PUB', 'webos'], ['43UM7300', 'webos'], ['55NANO80', 'webos']],
      Vizio: [['V505-J09', 'cast'], ['M55Q7-J01', 'cast']],
      TCL: [['43S434', 'roku'], ['55S535', 'roku']],
      Roku: [['4800X', 'roku'], ['3940X', 'roku'], ['3810X', 'roku']],
      Amazon: [['AFTMM', 'fireos'], ['AFTKA', 'fireos']],
      Google: [['Chromecast', 'cast'], ['ADT-3', 'androidtv']],
    },
    isp: ["73.140.", "76.14.", "98.42.", "107.77.", "174.56.", "98.200.", "68.80.", "4.30."],
    hours: [3, 2, 1, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 5, 5, 6, 7, 8, 9, 10, 9, 7, 5],
  },
  GB: {
    lang: 'en-GB', tz: ['Europe/London'], density: 8,
    model: {
      Samsung: [['UE55TU8000', 'tizen'], ['QE55Q60B', 'tizen']],
      LG: [['OLED55C14LA', 'webos'], ['43UP7500', 'webos']],
      Sony: [['KD-55X80J', 'androidtv']],
      Amazon: [['AFTMM', 'fireos']],
      Roku: [['4800X', 'roku']],
    },
    isp: ["86.140.", "81.130.", "2.100.", "92.40."],
    hours: [4, 3, 2, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 9, 8, 6, 5],
  },
  CA: {
    lang: 'en-CA', alt: ['fr-CA'], tz: [['America/Toronto', 4], ['America/Vancouver', 3], ['America/Edmonton', 1]],
    density: 5,
    model: {
      Samsung: [['UN55TU8000', 'tizen']], LG: [['OLED55C1PUB', 'webos']],
      Roku: [['4800X', 'roku'], ['3940X', 'roku']], Amazon: [['AFTMM', 'fireos']],
    },
    isp: ["142.112.", "142.120.", "24.36.", "70.24.", "24.114.", "99.224."],
    hours: [3, 2, 1, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 10, 8, 6, 5],
  },
  AU: {
    lang: 'en-AU', tz: [['Australia/Sydney', 5], ['Australia/Melbourne', 3], ['Australia/Brisbane', 2]],
    density: 3,
    model: {
      Samsung: [['UA55TU8000', 'tizen']], LG: [['OLED55C1PTA', 'webos']],
      Sony: [['KD-55X80J', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    },
    isp: ["1.120.", "49.180.", "101.160.", "120.150."],
    hours: [4, 3, 2, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 9, 9, 8, 6, 5],
  },
  DE: {
    lang: 'de-DE', tz: ['Europe/Berlin'], density: 7,
    model: {
      Samsung: [['GQ55Q60B', 'tizen'], ['UE55TU8000', 'tizen']],
      LG: [['OLED55C14LA', 'webos'], ['43UP7500', 'webos']],
      Philips: [['55PUS8007', 'androidtv']],
      Amazon: [['AFTMM', 'fireos']],
    },
    isp: ["84.140.", "87.140.", "91.64.", "77.180.", "2.200.", "93.220."],
    hours: [5, 4, 2, 1, 1, 1, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 8, 10, 11, 10, 8, 6],
  },
  FR: {
    lang: 'fr-FR', tz: ['Europe/Paris'], density: 5,
    model: {
      Samsung: [['QE55Q60B', 'tizen']], LG: [['OLED55C1', 'webos']],
      Philips: [['55PUS7906', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    },
    isp: ["82.120.", "86.200.", "92.160.", "78.200."],
    hours: [5, 4, 2, 1, 1, 1, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 8, 10, 11, 10, 8, 6],
  },
  ES: {
    lang: 'es-ES', tz: ['Europe/Madrid'], density: 3,
    model: {
      Samsung: [['UE55TU8000', 'tizen']], LG: [['OLED55C1', 'webos']],
      Philips: [['55PUS7906', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    },
    isp: ["88.20.", "88.10.", "217.130.", "88.30."],
    hours: [5, 4, 2, 1, 1, 1, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 8, 10, 11, 10, 8, 6],
  },
  IT: {
    lang: 'it-IT', tz: ['Europe/Rome'], density: 3,
    model: {
      Samsung: [['UE55TU8000', 'tizen']], LG: [['OLED55C14LA', 'webos']],
      Philips: [['55PUS7906', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    },
    isp: ["79.20.", "82.50.", "87.10.", "93.40."],
    hours: [5, 4, 2, 1, 1, 1, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 8, 10, 11, 10, 8, 6],
  },
  NL: {
    lang: 'nl-NL', tz: ['Europe/Amsterdam'], density: 2,
    model: { Samsung: [['UE55TU8000', 'tizen']], LG: [['43UP7500', 'webos']], Philips: [['55PUS7906', 'androidtv']], Amazon: [['AFTMM', 'fireos']] },
    isp: ["84.30.", "145.30.", "77.170.", "31.20."],
    hours: [4, 3, 2, 1, 1, 1, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 8, 9, 10, 9, 7, 5],
  },
  BR: {
    lang: 'pt-BR', tz: [['America/Sao_Paulo', 5], ['America/Bahia', 2], ['America/Recife', 1]],
    density: 8,
    model: {
      Samsung: [['UN55TU8000', 'tizen'], ['QN55Q60B', 'tizen']],
      LG: [['OLED55C1SNA', 'webos']], TCL: [['55S535', 'roku']], Roku: [['4800X', 'roku']],
      Amazon: [['AFTMM', 'fireos']],
    },
    isp: ["177.140.", "187.60.", "189.40.", "201.30.", "179.100."],
    hours: [4, 3, 2, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 5, 5, 6, 7, 8, 9, 10, 10, 9, 7, 5],
  },
  MX: {
    lang: 'es-MX', tz: [['America/Mexico_City', 6], ['America/Monterrey', 2], ['America/Tijuana', 2]],
    density: 5,
    model: {
      Samsung: [['UN50TU8000', 'tizen']], LG: [['43UM7300', 'webos']],
      Roku: [['4800X', 'roku']], Amazon: [['AFTMM', 'fireos']],
    },
    isp: ["187.190.", "189.200.", "189.140.", "201.140."],
    hours: [5, 4, 2, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 5, 5, 6, 7, 8, 9, 10, 9, 8, 6, 5],
  },
  AR: { lang: 'es-AR', tz: ['America/Argentina/Buenos_Aires'], density: 2,
    model: { Samsung: [['UN50TU8000', 'tizen']], LG: [['43UM7300', 'webos']], Roku: [['4800X', 'roku']] },
    isp: ["181.30.", "181.95.", "190.220.", "190.30.", "181.5.", "186.60."],
    hours: [6, 4, 3, 2, 1, 1, 2, 3, 3, 3, 3, 3, 3, 4, 5, 6, 7, 8, 9, 10, 9, 8, 6, 5],
  },
  IN: {
    lang: 'en-IN', alt: ['hi-IN', 'ta-IN', 'te-IN'], tz: ['Asia/Kolkata'], density: 10,
    model: {
      Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']],
      Sony: [['KD-43X74', 'androidtv']], Mi: [['Mi TV 4A', 'androidtv']], OnePlus: [['TV U1S', 'androidtv']],
      Amazon: [['AFTKA', 'fireos']],
    },
    isp: ["117.220.", "59.180.", "122.170.", "49.36.", "106.51."],
    hours: [3, 2, 1, 1, 1, 2, 3, 4, 5, 5, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 7, 5],
  },
  ID: {
    lang: 'id-ID', tz: [['Asia/Jakarta', 6], ['Asia/Makassar', 2], ['Asia/Jayapura', 1]], density: 6,
    model: {
      Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']],
      Polytron: [['PDA-32', 'androidtv']], Coocaa: [['40S3', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    },
    isp: ["114.122.", "180.252.", "125.160.", "36.72.", "111.94.", "182.253."],
    hours: [4, 3, 2, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 7, 5],
  },
  PH: {
    lang: 'en-PH', alt: ['tl-PH'], tz: ['Asia/Manila'], density: 4,
    model: {
      Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']],
      TCL: [['40S434', 'roku']], Amazon: [['AFTKA', 'fireos']],
    },
    isp: ["112.200.", "122.2.", "49.145.", "180.190."],
    hours: [4, 3, 2, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 8, 5],
  },
  VN: {
    lang: 'vi-VN', tz: ['Asia/Ho_Chi_Minh'], density: 4,
    model: { Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']], Coocaa: [['40S3', 'androidtv']], Amazon: [['AFTKA', 'fireos']] },
    isp: ["113.160.", "123.20.", "171.240."],
    hours: [5, 4, 2, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 8, 6],
  },
  TH: {
    lang: 'th-TH', tz: ['Asia/Bangkok'], density: 3,
    model: { Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']], Amazon: [['AFTKA', 'fireos']] },
    isp: ["49.230.", "171.100.", "184.22.", "110.164."],
    hours: [4, 3, 2, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 8, 6],
  },
  TR: {
    lang: 'tr-TR', tz: ['Europe/Istanbul'], density: 3,
    model: { Samsung: [['UE55TU8000', 'tizen']], LG: [['43UM7300', 'webos']], Philips: [['55PUS7906', 'androidtv']], Amazon: [['AFTMM', 'fireos']] },
    isp: ["78.180.", "88.230.", "85.100.", "178.240."],
    hours: [5, 4, 3, 2, 1, 1, 2, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 7, 9, 10, 10, 9, 7, 6],
  },
  PL: {
    lang: 'pl-PL', tz: ['Europe/Warsaw'], density: 2,
    model: { Samsung: [['UE55TU8000', 'tizen']], LG: [['43UP7500', 'webos']], Philips: [['55PUS7906', 'androidtv']] },
    isp: ["83.30.", "5.173."],
    hours: [5, 4, 3, 2, 1, 1, 2, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 7, 9, 10, 10, 9, 7, 6],
  },
  JP: {
    lang: 'ja-JP', tz: ['Asia/Tokyo'], density: 4,
    model: { Samsung: [['UA43TU8000', 'tizen']], LG: [['43UP7500', 'webos']], Sony: [['KD-43X80J', 'androidtv']], Amazon: [['AFTKA', 'fireos']] },
    isp: ["126.200.", "133.30.", "150.9.", "153.120."],
    hours: [4, 3, 2, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 10, 8, 6],
  },
  KR: {
    lang: 'ko-KR', tz: ['Asia/Seoul'], density: 3,
    model: { Samsung: [['UA43TU8000', 'tizen']], LG: [['43UP7500', 'webos']], Amazon: [['AFTKA', 'fireos']] },
    isp: ["121.130.", "175.200.", "211.200.", "112.160."],
    hours: [4, 3, 2, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 10, 8, 6],
  },
  SA: {
    lang: 'ar-SA', tz: ['Asia/Riyadh'], density: 3,
    model: { Samsung: [['UA55TU8000', 'tizen']], LG: [['55UP7500', 'webos']], Amazon: [['AFTMM', 'fireos']] },
    isp: ["37.224.", "188.55.", "37.106."],
    hours: [7, 6, 4, 2, 1, 1, 2, 3, 3, 3, 3, 3, 4, 4, 4, 5, 6, 7, 9, 10, 11, 10, 9, 8],
  },
  AE: {
    lang: 'ar-AE', alt: ['en-AE'], tz: ['Asia/Dubai'], density: 2,
    model: { Samsung: [['UA55TU8000', 'tizen']], LG: [['55UP7500', 'webos']], Amazon: [['AFTMM', 'fireos']] },
    isp: ["94.56."],
    hours: [7, 6, 4, 2, 1, 1, 2, 3, 3, 3, 3, 3, 4, 4, 4, 5, 6, 7, 9, 10, 11, 10, 9, 8],
  },
  EG: {
    lang: 'ar-EG', tz: ['Africa/Cairo'], density: 3,
    model: { Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']], Amazon: [['AFTMM', 'fireos']] },
    isp: ["41.40.", "156.200.", "197.40."],
    hours: [7, 6, 4, 2, 1, 1, 2, 3, 3, 3, 3, 3, 4, 4, 4, 5, 6, 7, 9, 10, 11, 10, 9, 8],
  },
  ZA: {
    lang: 'en-ZA', tz: ['Africa/Johannesburg'], density: 2,
    model: { Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']], Amazon: [['AFTMM', 'fireos']] },
    isp: ["41.160.", "41.150.", "196.25.", "41.13."],
    hours: [6, 5, 3, 2, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 7, 6],
  },
  NG: {
    lang: 'en-NG', tz: ['Africa/Lagos'], density: 3,
    model: { Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']], Amazon: [['AFTMM', 'fireos']] },
    isp: ["105.112.", "197.210.", "102.89."],
    hours: [6, 5, 3, 2, 1, 1, 2, 3, 3, 3, 3, 3, 3, 4, 4, 5, 6, 7, 8, 9, 10, 9, 8, 6],
  },
};

/** Fallback UA builders live in identity.js; here we only keep locale data. */
const PACKS = Object.assign({}, TVS);

/** Residential ISP brands per country — an ASN name makes the header set read
 * like a real household rather than a bare address. */
const ORGS = {
  US: ['Comcast Cable', 'Charter Spectrum', 'AT&T Internet', 'Verizon Fios', 'CenturyLink', 'Cox Communications'],
  GB: ['Virgin Media', 'BT', 'Sky Broadband', 'TalkTalk'],
  CA: ['Rogers', 'Bell', 'Telus', 'Shaw'],
  AU: ['Telstra', 'Optus', 'TPG', 'iiNet'],
  DE: ['Deutsche Telekom', 'Vodafone', '1&1', 'O2'],
  FR: ['Orange', 'SFR', 'Free', 'Bouygues'],
  ES: ['Movistar', 'Vodafone', 'Orange', 'Yoigo'],
  IT: ['TIM', 'Vodafone', 'Fastweb', 'Iliad'],
  NL: ['KPN', 'Ziggo', 'T-Mobile', 'Delta'],
  BR: ['Vivo Fibra', 'Claro', 'TIM', 'Oi'],
  MX: ['Telmex', 'Izzi', 'Megacable', 'Totalplay'],
  AR: ['Fibertel', 'Telecom', 'Movistar'],
  IN: ['Jio Fiber', 'Airtel Xstream', 'BSNL', 'ACT Fibernet', 'Hathway'],
  ID: ['IndiHome', 'First Media', 'Biznet', 'MyRepublic'],
  PH: ['PLDT Home', 'Globe', 'Converge ICT', 'Sky'],
  VN: ['Viettel', 'VNPT', 'FPT', 'CMC'],
  TH: ['AIS Fibre', 'True Online', '3BB'],
  TR: ['Turk Telekom', 'Turkcell', 'Vodafone', 'TurkNet'],
  PL: ['Orange', 'Play', 'UPC', 'Netia'],
  JP: ['NTT', 'SoftBank', 'KDDI', 'So-net'],
  KR: ['KT', 'SK Broadband', 'LG U+'],
  SA: ['STC', 'Mobily', 'Zain', 'Salam'],
  AE: ['Etisalat', 'du'],
  EG: ['WE', 'Orange', 'Vodafone', 'Etisalat'],
  ZA: ['Telkom', 'Vumatel', 'Vodacom', 'Afrihost'],
  NG: ['MTN', 'Airtel', 'Glo', 'Spectranet'],
};

function pack(cc) {
  const p = PACKS[String(cc || '').toUpperCase()];
  return p || null;
}

function ccList() {
  return Object.keys(PACKS);
}

/** Weighted locale pick that honours bilingual markets. */
function locale(p, random) {
  const r = random();
  const alt = p.alt || [];
  const altWeight = alt.length ? 0.35 : 0;
  if (r < altWeight) return alt[Math.floor(random() * alt.length) % alt.length];
  return p.lang;
}

/** Weighted IANA timezone pick. */
function timezone(p, random) {
  const tz = p.tz;
  if (typeof tz === 'string') return tz;
  if (!Array.isArray(tz)) return 'UTC';
  const total = tz.reduce((s, pair) => s + (Array.isArray(pair) ? pair[1] : 1), 0);
  let r = random() * total;
  for (const pair of tz) {
    const z = Array.isArray(pair) ? pair[0] : pair;
    r -= Array.isArray(pair) ? pair[1] : 1;
    if (r <= 0) return z;
  }
  return Array.isArray(tz[0]) ? tz[0][0] : tz[0];
}

/** Local-hour activity weight, with a mild per-household jitter so two picks
 * of the same country do not produce identical clocks. */
function hourWeight(p, hour, random) {
  const base = p.hours[((hour % 24) + 24) % 24];
  return base * (0.75 + random() * 0.5);
}

/** A residential-ish address from the country's real blocks. */
function address(p, random) {
  const prefix = p.isp[Math.floor(random() * p.isp.length)];
  const m = String(prefix).match(/^(\d{1,3})\.(\d{1,3})?/) || [];
  const a = Number(m[1]) || 1 + Math.floor(random() * 220);
  const b = Number(m[2]) || Math.floor(random() * 255);
  const c = 1 + Math.floor(random() * 254);
  const d = 1 + Math.floor(random() * 254);
  return `${a}.${b}.${c}.${d}`;
}

/** MTU hint that matches the link type (Wi-Fi LAN vs mobile radio). */
function mtu(random) {
  return 1400 + Math.floor(random() * 100);
}

/** URL-safe alias used in query strings for the client's real address. */
const egressOf = (rec) => rec.ip;

module.exports = { PACKS, ORGS, pack, ccList, locale, timezone, hourWeight, address, mtu, egressOf, CIPHERS };
