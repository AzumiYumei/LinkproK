const net = require('../src/net');
const proxy = net.parseProxy('http://127.0.0.1:7897');
const UA = 'Mozilla/5.0 (Linux; Android 12; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const params = {
  pid: 'moboboost_int', af_channel: 'moboboost', af_siteid: '12111254431', c: '{rlt/2310219}',
  campaign: '{rlt/2310219}', af_ad: 'kalos_ctv_banner', deep_link_sub1: '16078', deep_link_sub2: '2310219',
  deep_link_sub3: '708759', deep_link_value: 'a3c-pJD2-Xysc-YcRa-TOYHFR-en23-1DIKR-CEM-d2s', deep_link_sub5: 'en',
  is_retargeting: 'true', af_reengagement_window: '30', af_inactivity_window: '7d', af_dp: 'kalostv://kalostv_main',
  af_click_lookback: '7d', af_viewthrough_lookback: '7d', gps_adid: '123e4567-e89b-42d3-a456-426614174000',
};
async function go(name, q) {
  try {
    const r = await net.request({ url: 'https://kalostvotv.onelink.me/r6TI?' + q, proxy, headers: { 'user-agent': UA }, follow: false });
    const loc = r.headers.location || '';
    console.log(`[${name}] ${r.status} ${loc.slice(0, 70) || r.body.slice(0, 60).replace(/\s+/g, ' ')}`);
  } catch (e) { console.log(`[${name}] ERR ${e.message}`); }
}
(async () => {
  const all = new URLSearchParams({ ...params, af_skip_verification: '1' }).toString();
  await go('ALL', all);
  for (const k of Object.keys(params)) {
    const q = new URLSearchParams({ ...params, af_skip_verification: '1' });
    q.delete(k);
    await go('-' + k, q.toString());
  }
})();
