'use strict';
/**
 * 国家包：生成一份"自洽"身份的地面真值。
 *
 * 一个国家包内，语言、时区、城市、邮编、区号、住宅 ISP 段、运营商名、
 * 电视/手机机型、系统外壳全部同源，所以不会出现"纽约的 IP + 孟买的语言"
 * 这种好认的破绽。
 *
 *   lang      首选 locale；alt 是当地真会带的第二语言（双语市场）
 *   cities    [城市, IANA 时区, 邮编样式, 区号]；邮编样式里 x=数字 A=字母
 *   model     智能电视保有量：品牌 -> [[型号, 系统���壳], ...]
 *   handsets  该市场真正在跑的低价安卓机：[[品牌, 型号], ...]
 *   isp       住宅 ASN 段：["a.b", "运营商名"]，生成时补后两段
 *   regions   州/省/大区代码
 *   density   随机抽国家时的权重
 *   hours     当地小时活跃权重（索引=小时）
 */
const _ = require('./util');

const GENERIC_HOURS = [3, 2, 1, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 5, 5, 6, 7, 8, 9, 10, 9, 7, 5];
const EU_HOURS = [5, 4, 2, 1, 1, 1, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 8, 10, 11, 10, 8, 6];

const TV = (M) => M;

const MARKETS = {
  US: {
    lang: 'en-US', alt: ['es-US'], density: 30,
    cities: [
      ['New York', 'America/New_York', '100xx', '212'], ['Brooklyn', 'America/New_York', '112xx', '718'],
      ['Los Angeles', 'America/Los_Angeles', '900xx', '213'], ['San Diego', 'America/Los_Angeles', '921xx', '619'],
      ['Chicago', 'America/Chicago', '606xx', '312'], ['Dallas', 'America/Chicago', '752xx', '214'],
      ['Denver', 'America/Denver', '802xx', '303'], ['Seattle', 'America/Los_Angeles', '981xx', '206'],
      ['Miami', 'America/New_York', '331xx', '305'], ['Atlanta', 'America/New_York', '303xx', '404'],
    ],
    regions: ['NY', 'CA', 'TX', 'FL', 'IL', 'WA', 'CO', 'MA', 'GA', 'AZ', 'PA', 'OH', 'MI'],
    model: TV({
      Samsung: [['UN55TU8000', 'tizen'], ['UN65TU7000', 'tizen'], ['QN55Q60A', 'tizen'], ['UN55DU7200', 'tizen']],
      LG: [['OLED55C1PUB', 'webos'], ['43UM7300', 'webos'], ['55NANO80', 'webos'], ['OLED55C4', 'webos']],
      TCL: [['43S434', 'roku'], ['55S535', 'roku']],
      Roku: [['4800X', 'roku'], ['3940X', 'roku'], ['3810X', 'roku']],
      Amazon: [['AFTMM', 'fireos'], ['AFTKA', 'fireos']],
      Google: [['Chromecast with Google TV', 'androidtv']],
      NVIDIA: [['SHIELD Android TV', 'androidtv']],
    }),
    handsets: [['samsung', 'SM-A155U'], ['samsung', 'SM-G991U'], ['Google', 'Pixel 7'], ['motorola', 'moto g 5G'], ['OnePlus', 'LE2125'], ['TCL', '5185']],
    isp: [['73.140', 'Comcast Cable'], ['76.14', 'Charter Spectrum'], ['98.42', 'AT&T Internet'], ['107.77', 'Verizon Fios'], ['174.56', 'CenturyLink'], ['68.80', 'Cox Communications']],
    hours: [3, 2, 1, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 5, 5, 6, 7, 8, 9, 10, 9, 7, 5],
  },
  GB: {
    lang: 'en-GB', density: 9,
    cities: [
      ['London', 'Europe/London', 'E1x xAx', '020'], ['Manchester', 'Europe/London', 'M1x xAx', '0161'],
      ['Birmingham', 'Europe/London', 'B1x xAx', '0121'], ['Leeds', 'Europe/London', 'LS1x xAx', '0113'],
      ['Glasgow', 'Europe/London', 'G1x xAx', '0141'], ['Edinburgh', 'Europe/London', 'EH1x xAx', '0131'],
    ],
    regions: ['England', 'Scotland', 'Wales', 'Northern Ireland'],
    model: TV({
      Samsung: [['UE55TU8000', 'tizen'], ['QE55Q60B', 'tizen']],
      LG: [['OLED55C14LA', 'webos'], ['43UP7500', 'webos']],
      Sony: [['KD-55X80J', 'androidtv']], Amazon: [['AFTMM', 'fireos']], Roku: [['4800X', 'roku']],
    }),
    handsets: [['samsung', 'SM-A155F'], ['Google', 'Pixel 7a'], ['motorola', 'moto g54'], ['Nokia', 'G42'], ['Xiaomi', 'Redmi Note 12']],
    isp: [['86.140', 'Virgin Media'], ['81.130', 'BT'], ['2.100', 'Sky Broadband'], ['92.40', 'TalkTalk']],
    hours: [4, 3, 2, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 9, 8, 6, 5],
  },
  CA: {
    lang: 'en-CA', alt: ['fr-CA'], density: 5,
    cities: [
      ['Toronto', 'America/Toronto', 'M5V 1Ax', '416'], ['Ottawa', 'America/Toronto', 'K1A 0Ax', '613'],
      ['Vancouver', 'America/Vancouver', 'V6B 1Ax', '604'], ['Calgary', 'America/Edmonton', 'T2P 0Ax', '403'],
      ['Montreal', 'America/Toronto', 'H2Y 1Ax', '514'],
    ],
    regions: ['ON', 'BC', 'AB', 'QC', 'MB', 'NS'],
    model: TV({
      Samsung: [['UN55TU8000', 'tizen']], LG: [['OLED55C1PUB', 'webos']],
      Roku: [['4800X', 'roku'], ['3940X', 'roku']], Amazon: [['AFTMM', 'fireos']],
    }),
    handsets: [['samsung', 'SM-A155W'], ['Google', 'Pixel 6a'], ['motorola', 'moto g 5G'], ['TCL', '5185']],
    isp: [['142.112', 'Rogers'], ['142.120', 'Bell'], ['24.36', 'Telus'], ['70.24', 'Shaw']],
    hours: [3, 2, 1, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 10, 8, 6, 5],
  },
  AU: {
    lang: 'en-AU', density: 4,
    cities: [
      ['Sydney', 'Australia/Sydney', '2000', '02'], ['Melbourne', 'Australia/Melbourne', '3000', '03'],
      ['Brisbane', 'Australia/Brisbane', '4000', '07'], ['Perth', 'Australia/Perth', '6000', '08'],
      ['Adelaide', 'Australia/Adelaide', '5000', '08'],
    ],
    regions: ['NSW', 'VIC', 'QLD', 'WA', 'SA'],
    model: TV({
      Samsung: [['UA55TU8000', 'tizen']], LG: [['OLED55C1PTA', 'webos']],
      Sony: [['KD-55X80J', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    }),
    handsets: [['samsung', 'SM-A155F'], ['Google', 'Pixel 7a'], ['Xiaomi', 'Redmi Note 12'], ['OPPO', 'CPH2269']],
    isp: [['1.120', 'Telstra'], ['49.180', 'Optus'], ['101.160', 'TPG'], ['120.150', 'iiNet']],
    hours: [4, 3, 2, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 9, 9, 8, 6, 5],
  },
  DE: {
    lang: 'de-DE', density: 8,
    cities: [
      ['Berlin', 'Europe/Berlin', '10xxx', '030'], ['Hamburg', 'Europe/Berlin', '20xxx', '040'],
      ['Munich', 'Europe/Berlin', '80xxx', '089'], ['Cologne', 'Europe/Berlin', '50xxx', '0221'],
      ['Frankfurt', 'Europe/Berlin', '60xxx', '069'], ['Stuttgart', 'Europe/Berlin', '70xxx', '0711'],
    ],
    regions: ['Berlin', 'Hamburg', 'Bayern', 'NRW', 'Hessen', 'BW'],
    model: TV({
      Samsung: [['GQ55Q60B', 'tizen'], ['UE55TU8000', 'tizen']],
      LG: [['OLED55C14LA', 'webos'], ['43UP7500', 'webos']],
      Philips: [['55PUS8007', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    }),
    handsets: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi Note 12'], ['motorola', 'moto g54'], ['Nokia', 'G42']],
    isp: [['84.140', 'Deutsche Telekom'], ['87.140', 'Vodafone'], ['91.64', '1&1'], ['77.180', 'O2']],
    hours: EU_HOURS,
  },
  FR: {
    lang: 'fr-FR', density: 6,
    cities: [
      ['Paris', 'Europe/Paris', '750xx', '01'], ['Marseille', 'Europe/Paris', '130xx', '04'],
      ['Lyon', 'Europe/Paris', '690xx', '04'], ['Toulouse', 'Europe/Paris', '310xx', '05'],
      ['Lille', 'Europe/Paris', '590xx', '03'],
    ],
    regions: ['IDF', 'PACA', 'ARA', 'OCC', 'HDF'],
    model: TV({
      Samsung: [['QE55Q60B', 'tizen']], LG: [['OLED55C1', 'webos']],
      Philips: [['55PUS7906', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    }),
    handsets: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi Note 12'], ['Wiko', 'Power U10'], ['motorola', 'moto g54']],
    isp: [['82.120', 'Orange'], ['86.200', 'SFR'], ['92.160', 'Free'], ['78.200', 'Bouygues']],
    hours: EU_HOURS,
  },
  ES: {
    lang: 'es-ES', density: 4,
    cities: [
      ['Madrid', 'Europe/Madrid', '280xx', '91'], ['Barcelona', 'Europe/Madrid', '080xx', '93'],
      ['Valencia', 'Europe/Madrid', '460xx', '96'], ['Seville', 'Europe/Madrid', '410xx', '95'],
    ],
    regions: ['MD', 'CT', 'VC', 'AN'],
    model: TV({
      Samsung: [['UE55TU8000', 'tizen']], LG: [['OLED55C1', 'webos']],
      Philips: [['55PUS7906', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    }),
    handsets: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi 12'], ['motorola', 'moto g54'], ['TCL', '5185']],
    isp: [['88.20', 'Movistar'], ['88.10', 'Vodafone'], ['217.130', 'Orange'], ['88.30', 'Yoigo']],
    hours: EU_HOURS,
  },
  IT: {
    lang: 'it-IT', density: 4,
    cities: [
      ['Rome', 'Europe/Rome', '001xx', '06'], ['Milan', 'Europe/Rome', '201xx', '02'],
      ['Naples', 'Europe/Rome', '801xx', '081'], ['Turin', 'Europe/Rome', '101xx', '011'],
    ],
    regions: ['Lazio', 'Lombardia', 'Campania', 'Piemonte'],
    model: TV({
      Samsung: [['UE55TU8000', 'tizen']], LG: [['OLED55C14LA', 'webos']],
      Philips: [['55PUS7906', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    }),
    handsets: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi 12'], ['motorola', 'moto g54'], ['OPPO', 'CPH2269']],
    isp: [['79.20', 'TIM'], ['82.50', 'Vodafone'], ['87.10', 'Fastweb'], ['93.40', 'Iliad']],
    hours: EU_HOURS,
  },
  NL: {
    lang: 'nl-NL', density: 3,
    cities: [
      ['Amsterdam', 'Europe/Amsterdam', '10xx Ax', '020'], ['Rotterdam', 'Europe/Amsterdam', '30xx Ax', '010'],
      ['The Hague', 'Europe/Amsterdam', '25xx Ax', '070'], ['Utrecht', 'Europe/Amsterdam', '35xx Ax', '030'],
    ],
    regions: ['NH', 'ZH', 'ZH', 'UT'],
    model: TV({
      Samsung: [['UE55TU8000', 'tizen']], LG: [['43UP7500', 'webos']],
      Philips: [['55PUS7906', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    }),
    handsets: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi 12'], ['Google', 'Pixel 7a']],
    isp: [['84.30', 'KPN'], ['145.30', 'Ziggo'], ['77.170', 'T-Mobile'], ['31.20', 'Delta']],
    hours: [4, 3, 2, 1, 1, 1, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 8, 9, 10, 9, 7, 5],
  },
  BR: {
    lang: 'pt-BR', density: 10,
    cities: [
      ['Sao Paulo', 'America/Sao_Paulo', '01xxx-xxx', '11'], ['Rio de Janeiro', 'America/Sao_Paulo', '20xxx-xxx', '21'],
      ['Salvador', 'America/Bahia', '40xxx-xxx', '71'], ['Recife', 'America/Recife', '50xxx-xxx', '81'],
      ['Belo Horizonte', 'America/Sao_Paulo', '30xxx-xxx', '31'],
    ],
    regions: ['SP', 'RJ', 'BA', 'PE', 'MG'],
    model: TV({
      Samsung: [['UN55TU8000', 'tizen'], ['QN55Q60B', 'tizen']],
      LG: [['OLED55C1SNA', 'webos']], TCL: [['55S535', 'roku']], Roku: [['4800X', 'roku']], Amazon: [['AFTMM', 'fireos']],
    }),
    handsets: [['motorola', 'moto g54'], ['samsung', 'SM-A155M'], ['Xiaomi', 'Redmi Note 12'], ['realme', 'RMX3630'], ['TCL', '5185']],
    isp: [['177.140', 'Vivo Fibra'], ['187.60', 'Claro'], ['189.40', 'TIM'], ['201.30', 'Oi']],
    hours: [4, 3, 2, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 5, 5, 6, 7, 8, 9, 10, 10, 9, 7, 5],
  },
  MX: {
    lang: 'es-MX', density: 6,
    cities: [
      ['Mexico City', 'America/Mexico_City', '0xxxx', '55'], ['Guadalajara', 'America/Mexico_City', '44xxx', '33'],
      ['Monterrey', 'America/Monterrey', '64xxx', '81'], ['Tijuana', 'America/Tijuana', '22xxx', '664'],
    ],
    regions: ['CDMX', 'JAL', 'NL', 'BC'],
    model: TV({
      Samsung: [['UN50TU8000', 'tizen']], LG: [['43UM7300', 'webos']],
      Roku: [['4800X', 'roku']], Amazon: [['AFTMM', 'fireos']],
    }),
    handsets: [['motorola', 'moto g54'], ['samsung', 'SM-A155M'], ['Xiaomi', 'Redmi 12'], ['Nokia', 'G42']],
    isp: [['187.190', 'Telmex'], ['189.200', 'Izzi'], ['189.140', 'Megacable'], ['201.140', 'Totalplay']],
    hours: [5, 4, 2, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 5, 5, 6, 7, 8, 9, 10, 9, 8, 6, 5],
  },
  AR: {
    lang: 'es-AR', density: 3,
    cities: [
      ['Buenos Aires', 'America/Argentina/Buenos_Aires', 'C1xxx', '11'], ['Cordoba', 'America/Argentina/Buenos_Aires', 'X5xxx', '351'],
      ['Rosario', 'America/Argentina/Buenos_Aires', 'S2xxx', '341'],
    ],
    regions: ['CABA', 'CBA', 'SF'],
    model: TV({
      Samsung: [['UN50TU8000', 'tizen']], LG: [['43UM7300', 'webos']], Roku: [['4800X', 'roku']],
    }),
    handsets: [['motorola', 'moto g54'], ['samsung', 'SM-A155M'], ['Xiaomi', 'Redmi Note 12']],
    isp: [['181.30', 'Fibertel'], ['181.95', 'Telecom'], ['190.220', 'Movistar']],
    hours: [6, 4, 3, 2, 1, 1, 2, 3, 3, 3, 3, 3, 3, 4, 5, 6, 7, 8, 9, 10, 9, 8, 6, 5],
  },
  IN: {
    lang: 'en-IN', alt: ['hi-IN', 'ta-IN', 'te-IN'], density: 12,
    cities: [
      ['Delhi', 'Asia/Kolkata', '1100xx', '011'], ['Mumbai', 'Asia/Kolkata', '4000xx', '022'],
      ['Bengaluru', 'Asia/Kolkata', '5600xx', '080'], ['Chennai', 'Asia/Kolkata', '6000xx', '044'],
      ['Hyderabad', 'Asia/Kolkata', '5000xx', '040'], ['Pune', 'Asia/Kolkata', '4110xx', '020'],
    ],
    regions: ['DL', 'MH', 'KA', 'TN', 'TS'],
    model: TV({
      Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']],
      Sony: [['KD-43X74', 'androidtv']], Mi: [['Mi TV 4A', 'androidtv']], OnePlus: [['TV U1S', 'androidtv']], Amazon: [['AFTKA', 'fireos']],
    }),
    handsets: [['Redmi', '22120RN86'], ['samsung', 'SM-A155F'], ['realme', 'RMX3630'], ['vivo', 'V2231'], ['OPPO', 'CPH2477'], ['Infinix', 'X6819']],
    isp: [['117.220', 'Jio Fiber'], ['59.180', 'Airtel Xstream'], ['122.170', 'BSNL'], ['49.36', 'ACT Fibernet'], ['106.51', 'Hathway']],
    hours: [3, 2, 1, 1, 1, 2, 3, 4, 5, 5, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 7, 5],
  },
  ID: {
    lang: 'id-ID', density: 7,
    cities: [
      ['Jakarta', 'Asia/Jakarta', '10xxx', '021'], ['Surabaya', 'Asia/Jakarta', '60xxx', '031'],
      ['Makassar', 'Asia/Makassar', '90xxx', '0411'], ['Jayapura', 'Asia/Jayapura', '99xxx', '0967'],
    ],
    regions: ['JK', 'JB', 'SN', 'PA'],
    model: TV({
      Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']],
      Polytron: [['PDA-32', 'androidtv']], Coocaa: [['40S3', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    }),
    handsets: [['Redmi', '22120RN86'], ['samsung', 'SM-A155F'], ['OPPO', 'CPH2477'], ['realme', 'RMX3630'], ['Infinix', 'X6819']],
    isp: [['114.122', 'IndiHome'], ['180.252', 'First Media'], ['125.160', 'Biznet'], ['36.72', 'MyRepublic']],
    hours: [4, 3, 2, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 7, 5],
  },
  PH: {
    lang: 'en-PH', alt: ['tl-PH'], density: 5,
    cities: [
      ['Manila', 'Asia/Manila', '10xx', '02'], ['Quezon City', 'Asia/Manila', '11xx', '02'],
      ['Cebu City', 'Asia/Manila', '60xx', '032'], ['Davao', 'Asia/Manila', '80xx', '082'],
    ],
    regions: ['NCR', 'CEB', 'DAV'],
    model: TV({
      Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']], TCL: [['40S434', 'roku']], Amazon: [['AFTKA', 'fireos']],
    }),
    handsets: [['Redmi', '22120RN86'], ['samsung', 'SM-A155F'], ['realme', 'RMX3630'], ['TECNO', 'KI5']],
    isp: [['112.200', 'PLDT Home'], ['122.2', 'Globe'], ['49.145', 'Converge ICT'], ['180.190', 'Sky']],
    hours: [4, 3, 2, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 8, 5],
  },
  VN: {
    lang: 'vi-VN', density: 4,
    cities: [
      ['Hanoi', 'Asia/Ho_Chi_Minh', '1000xx', '024'], ['Ho Chi Minh City', 'Asia/Ho_Chi_Minh', '7000xx', '028'],
      ['Da Nang', 'Asia/Ho_Chi_Minh', '5000xx', '0236'],
    ],
    regions: ['HN', 'SG', 'DN'],
    model: TV({
      Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']], Coocaa: [['40S3', 'androidtv']], Amazon: [['AFTKA', 'fireos']],
    }),
    handsets: [['Redmi', '22120RN86'], ['samsung', 'SM-A155F'], ['OPPO', 'CPH2477'], ['vivo', 'V2231']],
    isp: [['113.160', 'Viettel'], ['123.20', 'VNPT'], ['171.240', 'FPT'], ['125.235', 'CMC']],
    hours: [5, 4, 2, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 8, 6],
  },
  TH: {
    lang: 'th-TH', density: 4,
    cities: [
      ['Bangkok', 'Asia/Bangkok', '10xxx', '02'], ['Chiang Mai', 'Asia/Bangkok', '50xxx', '053'],
      ['Phuket', 'Asia/Bangkok', '83xxx', '076'],
    ],
    regions: ['BKK', 'CNX', 'HKT'],
    model: TV({
      Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']], Amazon: [['AFTKA', 'fireos']],
    }),
    handsets: [['samsung', 'SM-A155F'], ['Redmi', '22120RN86'], ['OPPO', 'CPH2477'], ['realme', 'RMX3630']],
    isp: [['49.230', 'AIS Fibre'], ['171.100', 'True Online'], ['184.22', '3BB'], ['110.164', 'TOT']],
    hours: [4, 3, 2, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 8, 6],
  },
  TR: {
    lang: 'tr-TR', density: 4,
    cities: [
      ['Istanbul', 'Europe/Istanbul', '34xxx', '0212'], ['Ankara', 'Europe/Istanbul', '06xxx', '0312'],
      ['Izmir', 'Europe/Istanbul', '35xxx', '0232'],
    ],
    regions: ['34', '06', '35'],
    model: TV({
      Samsung: [['UE55TU8000', 'tizen']], LG: [['43UM7300', 'webos']], Philips: [['55PUS7906', 'androidtv']], Amazon: [['AFTMM', 'fireos']],
    }),
    handsets: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi Note 12'], ['OPPO', 'CPH2477'], ['TECNO', 'KI5']],
    isp: [['78.180', 'Turk Telekom'], ['88.230', 'Turkcell'], ['85.100', 'Vodafone'], ['178.240', 'TurkNet']],
    hours: [5, 4, 3, 2, 1, 1, 2, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 7, 9, 10, 10, 9, 7, 6],
  },
  PL: {
    lang: 'pl-PL', density: 3,
    cities: [
      ['Warsaw', 'Europe/Warsaw', '00-xxx', '022'], ['Krakow', 'Europe/Warsaw', '30-xxx', '012'],
      ['Gdansk', 'Europe/Warsaw', '80-xxx', '058'],
    ],
    regions: ['MZ', 'MA', 'PM'],
    model: TV({
      Samsung: [['UE55TU8000', 'tizen']], LG: [['43UP7500', 'webos']], Philips: [['55PUS7906', 'androidtv']],
    }),
    handsets: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi 12'], ['motorola', 'moto g54']],
    isp: [['83.30', 'Orange'], ['5.173', 'Play'], ['89.64', 'UPC'], ['185.30', 'Netia']],
    hours: [5, 4, 3, 2, 1, 1, 2, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 7, 9, 10, 10, 9, 7, 6],
  },
  JP: {
    lang: 'ja-JP', density: 5,
    cities: [
      ['Tokyo', 'Asia/Tokyo', '100-00xx', '03'], ['Osaka', 'Asia/Tokyo', '530-00xx', '06'],
      ['Nagoya', 'Asia/Tokyo', '460-00xx', '052'], ['Fukuoka', 'Asia/Tokyo', '810-00xx', '092'],
    ],
    regions: ['Tokyo-to', 'Osaka-fu', 'Aichi-ken', 'Fukuoka-ken'],
    model: TV({
      Samsung: [['UA43TU8000', 'tizen']], LG: [['43UP7500', 'webos']], Sony: [['KD-43X80J', 'androidtv']], Amazon: [['AFTKA', 'fireos']],
    }),
    handsets: [['samsung', 'SM-A155F'], ['Google', 'Pixel 7a'], ['Xiaomi', 'Redmi Note 12'], ['Sony', 'XQ-DQ44']],
    isp: [['126.200', 'NTT'], ['133.30', 'SoftBank'], ['150.9', 'KDDI'], ['153.120', 'So-net']],
    hours: [4, 3, 2, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 10, 8, 6],
  },
  KR: {
    lang: 'ko-KR', density: 3,
    cities: [
      ['Seoul', 'Asia/Seoul', '045xx', '02'], ['Busan', 'Asia/Seoul', '480xx', '051'],
      ['Incheon', 'Asia/Seoul', '210xx', '032'],
    ],
    regions: ['Seoul', 'Busan', 'Incheon'],
    model: TV({
      Samsung: [['UA43TU8000', 'tizen']], LG: [['43UP7500', 'webos']], Amazon: [['AFTKA', 'fireos']],
    }),
    handsets: [['samsung', 'SM-A155N'], ['Google', 'Pixel 7a'], ['Xiaomi', 'Redmi Note 12']],
    isp: [['121.130', 'KT'], ['175.200', 'SK Broadband'], ['211.200', 'LG U+'], ['112.160', 'Korea Telecom']],
    hours: [4, 3, 2, 1, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 10, 8, 6],
  },
  SA: {
    lang: 'ar-SA', density: 4,
    cities: [
      ['Riyadh', 'Asia/Riyadh', '11xxx', '011'], ['Jeddah', 'Asia/Riyadh', '21xxx', '012'],
      ['Dammam', 'Asia/Riyadh', '31xxx', '013'],
    ],
    regions: ['Riyadh', 'Makkah', 'Eastern'],
    model: TV({
      Samsung: [['UA55TU8000', 'tizen']], LG: [['55UP7500', 'webos']], Amazon: [['AFTMM', 'fireos']],
    }),
    handsets: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi 12'], ['TECNO', 'KI5'], ['Infinix', 'X6819']],
    isp: [['37.224', 'STC'], ['188.55', 'Mobily'], ['37.106', 'Zain'], ['95.186', 'Salam']],
    hours: [7, 6, 4, 2, 1, 1, 2, 3, 3, 3, 3, 3, 4, 4, 4, 5, 6, 7, 9, 10, 11, 10, 9, 8],
  },
  AE: {
    lang: 'ar-AE', alt: ['en-AE'], density: 2,
    cities: [
      ['Dubai', 'Asia/Dubai', '00000', '04'], ['Abu Dhabi', 'Asia/Dubai', '00000', '02'],
      ['Sharjah', 'Asia/Dubai', '00000', '06'],
    ],
    regions: ['DU', 'AZ', 'SH'],
    model: TV({
      Samsung: [['UA55TU8000', 'tizen']], LG: [['55UP7500', 'webos']], Amazon: [['AFTMM', 'fireos']],
    }),
    handsets: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi Note 12'], ['TECNO', 'KI5']],
    isp: [['94.56', 'Etisalat'], ['94.200', 'du'], ['176.205', 'Etisalat']],
    hours: [7, 6, 4, 2, 1, 1, 2, 3, 3, 3, 3, 3, 4, 4, 4, 5, 6, 7, 9, 10, 11, 10, 9, 8],
  },
  EG: {
    lang: 'ar-EG', density: 4,
    cities: [
      ['Cairo', 'Africa/Cairo', '11xxx', '02'], ['Alexandria', 'Africa/Cairo', '21xxx', '03'],
      ['Giza', 'Africa/Cairo', '12xxx', '02'],
    ],
    regions: ['C', 'ALX', 'GZ'],
    model: TV({
      Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']], Amazon: [['AFTMM', 'fireos']],
    }),
    handsets: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi 12'], ['TECNO', 'KI5'], ['Infinix', 'X6819']],
    isp: [['41.40', 'WE'], ['156.200', 'Orange'], ['197.40', 'Vodafone'], ['41.65', 'Etisalat']],
    hours: [7, 6, 4, 2, 1, 1, 2, 3, 3, 3, 3, 3, 4, 4, 4, 5, 6, 7, 9, 10, 11, 10, 9, 8],
  },
  ZA: {
    lang: 'en-ZA', density: 3,
    cities: [
      ['Johannesburg', 'Africa/Johannesburg', '20xx', '011'], ['Cape Town', 'Africa/Johannesburg', '80xx', '021'],
      ['Durban', 'Africa/Johannesburg', '40xx', '031'],
    ],
    regions: ['GP', 'WC', 'KZN'],
    model: TV({
      Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']], Amazon: [['AFTMM', 'fireos']],
    }),
    handsets: [['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi 12'], ['TECNO', 'KI5']],
    isp: [['41.160', 'Telkom'], ['41.150', 'Vumatel'], ['196.25', 'Vodacom'], ['41.13', 'Afrihost']],
    hours: [6, 5, 3, 2, 1, 1, 2, 3, 4, 4, 4, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 9, 7, 6],
  },
  NG: {
    lang: 'en-NG', density: 4,
    cities: [
      ['Lagos', 'Africa/Lagos', '10xxxx', '01'], ['Abuja', 'Africa/Lagos', '90xxxx', '09'],
      ['Port Harcourt', 'Africa/Lagos', '50xxxx', '084'],
    ],
    regions: ['LA', 'FC', 'RI'],
    model: TV({
      Samsung: [['UA43TU8000', 'tizen']], LG: [['43LM5600', 'webos']], Amazon: [['AFTMM', 'fireos']],
    }),
    handsets: [['TECNO', 'KI5'], ['Infinix', 'X6819'], ['samsung', 'SM-A155F'], ['Xiaomi', 'Redmi 12']],
    isp: [['105.112', 'MTN'], ['197.210', 'Airtel'], ['102.89', 'Glo'], ['154.120', 'Spectranet']],
    hours: [6, 5, 3, 2, 1, 1, 2, 3, 3, 3, 3, 3, 3, 4, 4, 5, 6, 7, 8, 9, 10, 9, 8, 6],
  },
};

/** 兼容旧调用：PACKS 就是 MARKETS。 */
const PACKS = MARKETS;

/** 城市 → 州/省/大区。城市与 region 必须同源，否则"柏林 + NRW"一眼假。 */
const CITY_REGION = {
  US: { 'New York': 'NY', Brooklyn: 'NY', 'Los Angeles': 'CA', 'San Diego': 'CA', Chicago: 'IL', Dallas: 'TX', Denver: 'CO', Seattle: 'WA', Miami: 'FL', Atlanta: 'GA' },
  GB: { London: 'England', Manchester: 'England', Birmingham: 'England', Leeds: 'England', Glasgow: 'Scotland', Edinburgh: 'Scotland' },
  CA: { Toronto: 'ON', Ottawa: 'ON', Vancouver: 'BC', Calgary: 'AB', Montreal: 'QC' },
  AU: { Sydney: 'NSW', Melbourne: 'VIC', Brisbane: 'QLD', Perth: 'WA', Adelaide: 'SA' },
  DE: { Berlin: 'Berlin', Hamburg: 'Hamburg', Munich: 'Bayern', Cologne: 'NRW', Frankfurt: 'Hessen', Stuttgart: 'BW' },
  FR: { Paris: 'IDF', Marseille: 'PACA', Lyon: 'ARA', Toulouse: 'OCC', Lille: 'HDF' },
  ES: { Madrid: 'MD', Barcelona: 'CT', Valencia: 'VC', Seville: 'AN' },
  IT: { Rome: 'Lazio', Milan: 'Lombardia', Naples: 'Campania', Turin: 'Piemonte' },
  NL: { Amsterdam: 'NH', Rotterdam: 'ZH', 'The Hague': 'ZH', Utrecht: 'UT' },
  BR: { 'Sao Paulo': 'SP', 'Rio de Janeiro': 'RJ', Salvador: 'BA', Recife: 'PE', 'Belo Horizonte': 'MG' },
  MX: { 'Mexico City': 'CDMX', Guadalajara: 'JAL', Monterrey: 'NL', Tijuana: 'BC' },
  AR: { 'Buenos Aires': 'CABA', Cordoba: 'CBA', Rosario: 'SF' },
  IN: { Delhi: 'DL', Mumbai: 'MH', Bengaluru: 'KA', Chennai: 'TN', Hyderabad: 'TS', Pune: 'MH' },
  ID: { Jakarta: 'JK', Surabaya: 'JB', Makassar: 'SN', Jayapura: 'PA' },
  PH: { Manila: 'NCR', 'Quezon City': 'NCR', 'Cebu City': 'CEB', Davao: 'DAV' },
  VN: { Hanoi: 'HN', 'Ho Chi Minh City': 'SG', 'Da Nang': 'DN' },
  TH: { Bangkok: 'BKK', 'Chiang Mai': 'CNX', Phuket: 'HKT' },
  TR: { Istanbul: '34', Ankara: '06', Izmir: '35' },
  PL: { Warsaw: 'MZ', Krakow: 'MA', Gdansk: 'PM' },
  JP: { Tokyo: 'Tokyo-to', Osaka: 'Osaka-fu', Nagoya: 'Aichi-ken', Fukuoka: 'Fukuoka-ken' },
  KR: { Seoul: 'Seoul', Busan: 'Busan', Incheon: 'Incheon' },
  SA: { Riyadh: 'Riyadh', Jeddah: 'Makkah', Dammam: 'Eastern' },
  AE: { Dubai: 'DU', 'Abu Dhabi': 'AZ', Sharjah: 'SH' },
  EG: { Cairo: 'C', Alexandria: 'ALX', Giza: 'GZ' },
  ZA: { Johannesburg: 'GP', 'Cape Town': 'WC', Durban: 'KZN' },
  NG: { Lagos: 'LA', Abuja: 'FC', 'Port Harcourt': 'RI' },
};

/** 移动运营商：手机身份的 carrier 用这组，别拿固网宽带商冒充。 */
const CARRIERS = {
  US: ['T-Mobile', 'Verizon Wireless', 'AT&T Mobility'],
  GB: ['EE', 'O2', 'Vodafone', 'Three'],
  CA: ['Rogers Wireless', 'Bell Mobility', 'Telus Mobility'],
  AU: ['Telstra', 'Optus', 'Vodafone AU'],
  DE: ['Telekom', 'Vodafone', 'O2', '1&1'],
  FR: ['Orange', 'SFR', 'Bouygues', 'Free Mobile'],
  ES: ['Movistar', 'Vodafone', 'Orange', 'Yoigo'],
  IT: ['TIM', 'Vodafone', 'WindTre', 'Iliad'],
  NL: ['KPN', 'Vodafone', 'T-Mobile NL'],
  BR: ['Vivo', 'Claro', 'TIM', 'Oi'],
  MX: ['Telcel', 'AT&T Mexico', 'Movistar'],
  AR: ['Claro', 'Personal', 'Movistar'],
  IN: ['Jio', 'Airtel', 'Vi', 'BSNL'],
  ID: ['Telkomsel', 'XL Axiata', 'Indosat', 'Tri'],
  PH: ['Globe', 'Smart', 'DITO'],
  VN: ['Viettel', 'Vinaphone', 'Mobifone'],
  TH: ['AIS', 'TrueMove', 'dtac'],
  TR: ['Turkcell', 'Vodafone', 'Turk Telekom'],
  PL: ['Orange', 'Play', 'Plus', 'T-Mobile'],
  JP: ['NTT Docomo', 'SoftBank', 'au', 'Rakuten Mobile'],
  KR: ['SKT', 'KT', 'LG U+'],
  SA: ['STC', 'Mobily', 'Zain'],
  AE: ['Etisalat', 'du'],
  EG: ['Vodafone', 'Orange', 'Etisalat', 'WE'],
  ZA: ['Vodacom', 'MTN', 'Cell C', 'Telkom'],
  NG: ['MTN', 'Airtel', 'Glo', '9mobile'],
};

module.exports = { MARKETS, PACKS, GENERIC_HOURS, CITY_REGION, CARRIERS };
