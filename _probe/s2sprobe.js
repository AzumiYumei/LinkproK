'use strict';
// probe: S2S impression against /ch/r6TI with this campaign's business params.
// Variants: pid=moboboost_int (business) vs pid=meta (proven baseline).
const net = require('../src/net');

const EGRESS_UA =
  'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7233) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const AF_UA = EGRESS_UA;
const IP = process.env.IP || '';

function build(pid, marker) {
  const p = new URLSearchParams({
    af_js_web: 'true',
    af_ss_ver: '2_4_0',
    pid,
    c: '{rlt/2310219}',
    deep_link_value: 'a3c-pJD2-Xysc-YcRa-TOYHFR-en23-1DIKR-CEM-d2s',
    af_dp: 'kalostv://kalostv_main',
    deep_link_sub1: '16078',
    deep_link_sub2: '2310219',
    deep_link_sub3: '708759',
    af_ss_ui: 'true',
    is_retargeting: 'true',
    af_reengagement_window: '30',
    af_inactivity_window: '7d',
    af_sub1: marker,
    af_xplatform: 'true',
    af_xplatform_vt_lookback: '72h',
    af_viewthrough_lookback: '3d',
    af_source_platform: 'android',
    af_source_device_category: 'tv',
    redirect: 'false',
    af_siteid: '12111254431',
    af_c_id: '2310219',
    af_channel: 'moboboost',
    af_ip: IP,
    af_ua: AF_UA,
  });
  return `https://impressions.onelink.me/ch/r6TI?${p}`;
}

(async () => {
  const proxy = process.env.PROXY ? net.parseProxy(process.env.PROXY) : null;
  for (const pid of ['moboboost_int', 'meta']) {
    const marker = `probe-${pid}-${Date.now().toString(36)}`;
    const url = build(pid, marker);
    try {
      const t = Date.now();
      const r = await net.request({
        url,
        proxy,
        timeout: 20000,
        follow: false,
        headers: { 'user-agent': EGRESS_UA, accept: '*/*' },
      });
      console.log(`\n== ${pid} ==`);
      console.log('status', r.status, `${Date.now() - t}ms`);
      console.log('location', r.headers.location || '(none)');
      console.log('body', JSON.stringify((r.body || '').slice(0, 300)));
    } catch (e) {
      console.log(`\n== ${pid} ==\nERR`, e.message);
    }
  }
})();
