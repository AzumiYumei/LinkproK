'use strict';
// Probe: which impression surface accepts a self-declared af_ip/af_ua for r6TI and 9hSQ,
// and whether the response is stable OK. No install.
const net = require('../src/net');

const proxy = net.parseProxy('http://127.0.0.1:7897');
const UA_TIZEN = 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/3.0 TV Safari/537.36';
const UA_PHONE = 'Mozilla/5.0 (Linux; Android 13; Redmi Note 11 Build/TP1A.220624.014) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36';
const IN_IP = '103.87.68.14';
const US_IP = '24.16.44.190';

const r6 = 'af_js_web=true&af_ss_ver=2_4_0&pid=moboboost_int&c=%7Brlt%2F2310219%7D&deep_link_value=a3c-pJD2-Xysc-YcRa-TOYHFR-en23-1DIKR-CEM-d2s&af_dp=kalostv%3A%2F%2Fkalostv_main&deep_link_sub1=16078&deep_link_sub2=2310219&deep_link_sub3=708759&af_ss_ui=true&is_retargeting=true&af_reengagement_window=30&af_inactivity_window=7d&af_sub1=MARK&af_xplatform=true&af_xplatform_vt_lookback=72h&af_viewthrough_lookback=3d&af_source_platform=tizen&af_source_device_category=tv&redirect=false&af_siteid=12111254431&af_c_id=2310219&af_ad_id=708759&af_channel=moboboost&af_ip=IP&af_ua=UA';

const f9 = 'af_xp=social&pid=Social_tiktok_linkpro_10448&c=linkpro-tk%7Bzshi_2267339%7D&deep_link_value=home_2267339_0_0_&af_dp=playletszyhw%3A%2F%2F&af_sub1=MARK&af_viewthrough_lookback=24h&af_ip=IP&af_ua=UA&af_xplatform=true&af_xplatform_vt_lookback=72h&af_source_platform=tizen&af_source_device_category=tv&clickid=CID';

async function go(name, url, ua) {
  const t = Date.now();
  try {
    const r = await net.request({ url, proxy, timeout: 20000, follow: false, headers: { 'user-agent': ua, accept: '*/*' } });
    console.log(`${name.padEnd(34)} ${r.status} ${(Date.now() - t + 'ms').padEnd(7)} ${JSON.stringify((r.body || '').trim().slice(0, 40))} cf=${r.headers['x-cache'] || '-'}`);
  } catch (e) {
    console.log(`${name.padEnd(34)} ERR ${e.message}`);
  }
}

(async () => {
  const mk = (base, payload, ip, ua, mark) =>
    base + payload.replace('MARK', mark).replace('IP', encodeURIComponent(ip)).replace('UA', encodeURIComponent(ua)).replace('CID', '0e891d14-a074-4c85-803b-6415ee49e270');

  const stamp = Date.now().toString(36);
  await go('r6TI /ch  IN-ip tizen', mk('https://impressions.onelink.me/ch/r6TI?', r6, IN_IP, UA_TIZEN, 'p-' + stamp + '-1'), UA_TIZEN);
  await go('r6TI /    IN-ip tizen', mk('https://impressions.onelink.me/r6TI?', r6, IN_IP, UA_TIZEN, 'p-' + stamp + '-2'), UA_TIZEN);
  await go('r6TI /    US-ip phone', mk('https://impressions.onelink.me/r6TI?', r6, US_IP, UA_PHONE, 'p-' + stamp + '-3'), UA_PHONE);
  await go('9hSQ /ch  IN-ip tizen', mk('https://impressions.onelink.me/ch/9hSQ?', f9, IN_IP, UA_TIZEN, 'p-' + stamp + '-4'), UA_TIZEN);
  await go('9hSQ /    IN-ip tizen', mk('https://impressions.onelink.me/9hSQ?', f9, IN_IP, UA_TIZEN, 'p-' + stamp + '-5'), UA_TIZEN);
  await go('9hSQ /    no ip/ua', 'https://impressions.onelink.me/9hSQ?af_sub1=x' + stamp, UA_TIZEN);
  await go('9hSQ /    private ip', mk('https://impressions.onelink.me/9hSQ?', f9, '10.1.2.3', UA_TIZEN, 'p-' + stamp + '-6'), UA_TIZEN);
  await go('9hSQ /    bad ip', mk('https://impressions.onelink.me/9hSQ?', f9, 'not.an.ip', UA_TIZEN, 'p-' + stamp + '-7'), UA_TIZEN);
  await go('9hSQ /    empty ip', mk('https://impressions.onelink.me/9hSQ?', f9, '', UA_TIZEN, 'p-' + stamp + '-8'), UA_TIZEN);
})();
