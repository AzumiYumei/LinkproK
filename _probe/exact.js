/**
 * Send the baseline's exact query string (case VTA-S2S-B001/B002), only
 * swapping af_ip/af_ua/af_sub1 for ours. Isolates parameter set from install path.
 * usage: node _probe\exact.js
 */
const net = require('../src/net');
const closer = require('../src/closer');
const { uuidV4 } = require('../src/device');

const BASE =
  'af_js_web=true&af_ss_ver=2_4_0&pid=meta&c=2085152' +
  '&deep_link_value=a3c-ncTf-NzrQ-3Ghm-TO1CDI-id23-18OWW-N88-d2s' +
  '&af_dp=kalostv%3A%2F%2Fkalostv_main&deep_link_sub1=30104&deep_link_sub2=2085152' +
  '&deep_link_sub3=1119758&deep_link_sub4=2085152&deep_link_sub5=id&af_ss_ui=true' +
  '&is_retargeting=true&af_reengagement_window=30&af_inactivity_window=7d&af_ch_model=' +
  '&af_ch_os_version=19.0.0&af_sub1=MARKER&af_xplatform=true&af_xplatform_vt_lookback=72h' +
  '&af_viewthrough_lookback=3d&af_source_platform=windows&af_source_device_category=desktop' +
  '&redirect=false&af_siteid=30104&af_c_id=2085152&af_ad_id=1119758&af_channel=meta' +
  '&af_ip=IP&af_ua=UA';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 Edg/157.0.0.0';

(async () => {
  const proxy = net.parseProxy(process.env.PROXY || 'http://127.0.0.1:7897');
  const ip = JSON.parse((await net.request({ url: 'https://api.ipify.org?format=json', proxy })).body).ip;
  const sub1 = `exact-${uuidV4()}`;
  const url =
    'https://impressions.onelink.me/ch/r6TI?' +
    BASE.replace('MARKER', sub1).replace('IP', ip).replace('UA', encodeURIComponent(UA));
  console.log('signal', ip, sub1);
  const res = await net.request({ url, proxy, follow: false, headers: { 'user-agent': UA, accept: '*/*' } });
  console.log(' ->', res.status, JSON.stringify((res.body || '').trim()));
  if (res.status !== 200) return;
  const r = await closer.closeLoop({ settle: 50, gaidTimeout: 20000, organic: true });
  const v = closer.verdict(r.raw);
  console.log('VERDICT', JSON.stringify(v));
})();
