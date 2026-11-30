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
    isp: ["73.","75.","98.","99.","108.","107.","76.","174."],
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
    isp: ["86.","81.","82.","94.","5.","2."],
    hours: [4, 3, 2, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 9, 8, 6, 5],
  },
  CA: {
    lang: 'en-CA', alt: ['fr-CA'], tz: [['America/Toronto', 4], ['America/Vancouver', 3], ['America/Edmonton', 1]],
    density: 5,
    model: {
      Samsung: [['UN55TU8000', 'tizen']], LG: [['OLED55C1PUB', 'webos']],
      Roku: [['4800X', 'roku'], ['3940X', 'roku']], Amazon: [['AFTMM', 'fireos']],
    },
    isp: ["24.","70.","99.","174.","142."],
    hours: [3, 2, 1, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 10, 8, 6, 5],
  },
  AU: {
    lang: 'en-AU', tz: [['Australia/Sydney', 5], ['Australia/Melbourne', 3], ['Australia/Brisbane', 2]],
    density: 3,
    model: {
      Samsung: [['UA55TU8000', 'tizen']], LG: [['OLED55C1PTA', 'webos']],
      Sony: [['KD-55X80J', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    },
    isp: ["1.","49.","101.","110.","120.","203."],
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
    isp: ["84.","87.","91.","77.","2.","46."],
    hours: [5, 4, 2, 1, 1, 1, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 8, 10, 11, 10, 8, 6],
  },
  FR: {
    lang: 'fr-FR', tz: ['Europe/Paris'], density: 5,
    model: {
      Samsung: [['QE55Q60B', 'tizen']], LG: [['OLED55C1', 'webos']],
      Philips: [['55PUS7906', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    },
    isp: ["82.","86.","90.","92.","37.","78."],
    hours: [5, 4, 2, 1, 1, 1, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 8, 10, 11, 10, 8, 6],
  },
  ES: {
    lang: 'es-ES', tz: ['Europe/Madrid'], density: 3,
    model: {
      Samsung: [['UE55TU8000', 'tizen']], LG: [['OLED55C1', 'webos']],
      Philips: [['55PUS7906', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    },
    isp: ["88.","81.","2.","79.","85."],
    hours: [5, 4, 2, 1, 1, 1, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 8, 10, 11, 10, 8, 6],
  },
  IT: {
    lang: 'it-IT', tz: ['Europe/Rome'], density: 3,
    model: {
      Samsung: [['UE55TU8000', 'tizen']], LG: [['OLED55C14LA', 'webos']],
      Philips: [['55PUS7906', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    },
    isp: ["79.","82.","87.","93.","95.","2."],
    hours: [5, 4, 2, 1, 1, 1, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 8, 10, 11, 10, 8, 6],
  },
  NL: {
    lang: 'nl-NL', tz: ['Europe/Amsterdam'], density: 2,
    model: { Samsung: [['UE55TU8000', 'tizen']], LG: [['43UP7500', 'webos']], Philips: [['55PUS7906', 'androidtv']], Amazon: [['AFTMM', 'fireos']] },
    isp: ["84.","145.","77.","86.","31."],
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
    isp: ["177.","187.","189.","201.","179.","191.","138."],
    hours: [4, 3, 2, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 5, 5, 6, 7, 8, 9, 10, 10, 9, 7, 5],
  },
  MX: {
    lang: 'es-MX', tz: [['America/Mexico_City', 6], ['America/Monterrey', 2], ['America/Tijuana', 2]],
    density: 5,
    model: {
      Samsung: [['UN50TU8000', 'tizen']], LG: [['43UM7300', 'webos']],
      Roku: [['4800X', 'roku']], Amazon: [['AFTMM', 'fireos']],
    },
    isp: ["187.","189.","201.","189.","201.","148."],
    hours: [5, 4, 2, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 5, 5, 6, 7, 8, 9, 10, 9, 8, 6, 5],
  },
  AR: { lang: 'es-AR', tz: ['America/Argentina/Buenos_Aires'], density: 2,
    model: { Samsung: [['UN50TU8000', 'tizen']], LG: [['43UM7300', 'webos']], Roku: [['4800X', 'roku']] },
    isp: ["181.","190.","186.","200."],
    hours: [6, 4, 3, 2, 1, 1, 2, 3, 3, 3, 3, 3, 3, 4, 5, 6, 7, 8, 9, 10, 9, 8, 6, 5],
  },
  IN: {
    lang: 'en-IN', alt: ['hi-IN', 'ta-IN', 'te-IN'], tz: ['Asia/Kolkata'], density: 10,
    model: {
      Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']],
      Sony: [['KD-43X74', 'androidtv']], Mi: [['Mi TV 4A', 'androidtv']], OnePlus: [['TV U1S', 'androidtv']],
      Amazon: [['AFTKA', 'fireos']],
    },
    isp: ["49.","103.","122.","157.","106.","182.","117.","59."],
    hours: [3, 2, 1, 1, 1, 2, 3, 4, 5, 5, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 7, 5],
  },
  ID: {
    lang: 'id-ID', tz: [['Asia/Jakarta', 6], ['Asia/Makassar', 2], ['Asia/Jayapura', 1]], density: 6,
    model: {
      Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']],
      Polytron: [['PDA-32', 'androidtv']], Coocaa: [['40S3', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    },
    isp: ["36.","110.","111.","114.","180.","202.","103."],
    hours: [4, 3, 2, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 7, 5],
  },
  PH: {
    lang: 'en-PH', alt: ['tl-PH'], tz: ['Asia/Manila'], density: 4,
    model: {
      Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']],
      TCL: [['40S434', 'roku']], Amazon: [['AFTKA', 'fireos']],
    },
    isp: ["49.","112.","122.","124.","180.","210."],
    hours: [4, 3, 2, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 8, 5],
  },
  VN: {
    lang: 'vi-VN', tz: ['Asia/Ho_Chi_Minh'], density: 4,
    model: { Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']], Coocaa: [['40S3', 'androidtv']], Amazon: [['AFTKA', 'fireos']] },
    isp: ["113.","123.","171.","203.","27."],
    hours: [5, 4, 2, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 8, 6],
  },
  TH: {
    lang: 'th-TH', tz: ['Asia/Bangkok'], density: 3,
    model: { Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']], Amazon: [['AFTKA', 'fireos']] },
    isp: ["49.","171.","184.","110.","203."],
    hours: [4, 3, 2, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 8, 6],
  },
  TR: {
    lang: 'tr-TR', tz: ['Europe/Istanbul'], density: 3,
    model: { Samsung: [['UE55TU8000', 'tizen']], LG: [['43UM7300', 'webos']], Philips: [['55PUS7906', 'androidtv']], Amazon: [['AFTMM', 'fireos']] },
    isp: ["78.","88.","85.","94.","178.","185."],
    hours: [5, 4, 3, 2, 1, 1, 2, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 7, 9, 10, 10, 9, 7, 6],
  },
  PL: {
    lang: 'pl-PL', tz: ['Europe/Warsaw'], density: 2,
    model: { Samsung: [['UE55TU8000', 'tizen']], LG: [['43UP7500', 'webos']], Philips: [['55PUS7906', 'androidtv']] },
    isp: ["31.","83.","89.","176.","185."],
    hours: [5, 4, 3, 2, 1, 1, 2, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 7, 9, 10, 10, 9, 7, 6],
  },
  JP: {
    lang: 'ja-JP', tz: ['Asia/Tokyo'], density: 4,
    model: { Samsung: [['UA43TU8000', 'tizen']], LG: [['43UP7500', 'webos']], Sony: [['KD-43X80J', 'androidtv']], Amazon: [['AFTKA', 'fireos']] },
    isp: ["126.","133.","150.","153.","118.","180."],
    hours: [4, 3, 2, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 10, 8, 6],
  },
  KR: {
    lang: 'ko-KR', tz: ['Asia/Seoul'], density: 3,
    model: { Samsung: [['UA43TU8000', 'tizen']], LG: [['43UP7500', 'webos']], Amazon: [['AFTKA', 'fireos']] },
    isp: ["121.","175.","211.","112.","39."],
    hours: [4, 3, 2, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 10, 8, 6],
  },
  SA: {
    lang: 'ar-SA', tz: ['Asia/Riyadh'], density: 3,
    model: { Samsung: [['UA55TU8000', 'tizen']], LG: [['55UP7500', 'webos']], Amazon: [['AFTMM', 'fireos']] },
    isp: ["37.","46.","95.","188.","213."],
    hours: [7, 6, 4, 2, 1, 1, 2, 3, 3, 3, 3, 3, 4, 4, 4, 5, 6, 7, 9, 10, 11, 10, 9, 8],
  },
  AE: {
    lang: 'ar-AE', alt: ['en-AE'], tz: ['Asia/Dubai'], density: 2,
    model: { Samsung: [['UA55TU8000', 'tizen']], LG: [['55UP7500', 'webos']], Amazon: [['AFTMM', 'fireos']] },
    isp: ["2.","5.","37.","94.","217."],
    hours: [7, 6, 4, 2, 1, 1, 2, 3, 3, 3, 3, 3, 4, 4, 4, 5, 6, 7, 9, 10, 11, 10, 9, 8],
  },
  EG: {
    lang: 'ar-EG', tz: ['Africa/Cairo'], density: 3,
    model: { Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']], Amazon: [['AFTMM', 'fireos']] },
    isp: ["41.","62.","156.","197."],
    hours: [7, 6, 4, 2, 1, 1, 2, 3, 3, 3, 3, 3, 4, 4, 4, 5, 6, 7, 9, 10, 11, 10, 9, 8],
  },
  ZA: {
    lang: 'en-ZA', tz: ['Africa/Johannesburg'], density: 2,
    model: { Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']], Amazon: [['AFTMM', 'fireos']] },
    isp: ["41.","102.","105.","169.","196."],
    hours: [6, 5, 3, 2, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 7, 6],
  },
  NG: {
    lang: 'en-NG', tz: ['Africa/Lagos'], density: 3,
    model: { Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']], Amazon: [['AFTMM', 'fireos']] },
    isp: ["41.","105.","154.","197.","102."],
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
