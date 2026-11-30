const net = require('../src/net');
const proxy = net.parseProxy('http://127.0.0.1:7897');
const UA = 'Mozilla/5.0 (Linux; Android 12; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
async function go(name, obj) {
  const r = await net.request({ url: 'https://kalostvotv.onelink.me/r6TI?' + new URLSearchParams(obj).toString(), proxy, headers: { 'user-agent': UA }, follow: false });
  const loc = r.headers.location || '';
  const hasStore = r.body.includes('store_link =');
  console.log(`[${name}] ${r.status} loc=${loc.slice(0, 50)} store=${hasStore}`);
}
(async () => {
  await go('baseline', { c: 'x', af_skip_verification: '1' });
  await go('+channel', { c: 'x', af_channel: 'a', af_skip_verification: '1' });
  await go('+siteid', { c: 'x', af_siteid: '1', af_skip_verification: '1' });
  await go('+campaign', { c: 'x', campaign: 'y', af_skip_verification: '1' });
  await go('+gps', { c: 'x', gps_adid: '123e4567-e89b-42d3-a456-426614174000', af_skip_verification: '1' });
  await go('+retarget', { c: 'x', is_retargeting: 'true', af_skip_verification: '1' });
  await go('+dp', { c: 'x', af_dp: 'kalostv://kalostv_main', af_skip_verification: '1' });
  await go('+dp+channel', { c: 'x', af_dp: 'kalostv://kalostv_main', af_channel: 'a', af_skip_verification: '1' });
  await go('+dp+siteid', { c: 'x', af_dp: 'kalostv://kalostv_main', af_siteid: '1', af_skip_verification: '1' });
  await go('+dp+gps', { c: 'x', af_dp: 'kalostv://kalostv_main', gps_adid: '123e4567-e89b-42d3-a456-426614174000', af_skip_verification: '1' });
  await go('+dp+campaign', { c: 'x', af_dp: 'kalostv://kalostv_main', campaign: 'y', af_skip_verification: '1' });
  await go('+dp+braces campaign', { af_dp: 'kalostv://kalostv_main', campaign: '{rlt/2310219}', af_skip_verification: '1' });
  await go('+dp+braces c', { af_dp: 'kalostv://kalostv_main', c: '{rlt/2310219}', af_skip_verification: '1' });
})();
