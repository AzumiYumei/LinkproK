'use strict';
/**
 * Self-test: templates, claim pool, ledger, model. No network, no device.
 * Run: node test.js        (+ --live for a real shot at a profile)
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('./src/net');
const template = require('./src/template');
const { IpPool } = require('./src/ipPool');
const { Ledger } = require('./src/ledger');
const { quota, inPeakWindow } = require('./src/model');
const { uuidV4 } = require('./src/device');
const { MARKET_PLACEHOLDER } = { MARKET_PLACEHOLDER: 'af_ip' };

let pass = 0;
const test = (name, fn) => {
  try {
    fn();
    pass++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.log(`  FAIL ${name}: ${err.message}`);
    process.exitCode = 1;
  }
};
const asyncTest = async (name, fn) => {
  try {
    await fn();
    pass++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.log(`  FAIL ${name}: ${err.message}`);
    process.exitCode = 1;
  }
};

const tmp = (name) => path.join(os.tmpdir(), `lp_${process.pid}_${Date.now()}_${name}`);

console.log('proxy');
test('parse http with creds', () => {
  assert.deepStrictEqual(net.parseProxy('http://u:p@1.2.3.4:8080'), {
    scheme: 'http', host: '1.2.3.4', port: 8080, user: 'u', pass: 'p', raw: 'http://u:p@1.2.3.4:8080',
  });
});
test('parse socks5', () => {
  assert.strictEqual(net.parseProxy('socks5://h:1080').scheme, 'socks5');
});
test('reject junk', () => {
  assert.throws(() => net.parseProxy('ftp://x:1'));
  assert.throws(() => net.parseProxy('h:notaport'));
});
test('format hides secret', () => {
  assert.strictEqual(net.formatProxy(net.parseProxy('http://u:sec@h:1')), 'http://u:***@h:1');
});

console.log('template policy');

function validFixture() {
  return {
    schema_version: 1,
    id: 'demo',
    app: { name: 'Demo', package: 'com.demo.app' },
    arm: 'ctv',
    endpoint: { base: 'https://impressions.onelink.me', path_prefix: '', template_id: 'abc' },
    query: [
      { key: 'pid', value: 'x' },
      { key: 'af_ip', value: '{{af_ip}}' },
      { key: 'af_ua', value: '{{af_ua}}' },
      { key: 'af_sub1', value: '{{sub1}}' },
      { key: 'clickid', value: '{{clickid}}' },
    ],
    headers: [['User-Agent', '{{af_ua}}'], ['Accept', '*/*']],
    markers: { sub1: 'af_sub1', clickid: 'clickid' },
    identity: { ua: ['UA/1'] },
    expect: { status: 200, body: 'OK', echo: ['af_sub1', 'clickid'] },
  };
}

test('valid fixture accepts', () => {
  const t = template.validate(validFixture(), 'mem');
  assert.strictEqual(t.id, 'demo');
  assert.ok(t.warnings.length === 0);
});
test('identifier param is refused on probabilistic arms', () => {
  const f = validFixture();
  f.query.push({ key: 'gps_adid', value: '{{gaid}}' });
  assert.throws(() => template.validate(f, 'mem'), /identifier params/);
});
test('identifier allowed on cta_gaid arm', () => {
  const f = validFixture();
  f.arm = 'cta_gaid';
  f.query.push({ key: 'advertising_id', value: '{{gaid}}' });
  assert.doesNotThrow(() => template.validate(f, 'mem'));
});
test('duplicate query keys refused', () => {
  const f = validFixture();
  f.query.push({ key: 'pid', value: 'y' });
  assert.throws(() => template.validate(f, 'mem'), /duplicate/);
});
test('unknown placeholder refused', () => {
  const f = validFixture();
  f.query.push({ key: 'x', value: '{{nope}}' });
  assert.throws(() => template.validate(f, 'mem'), /unknown placeholder/);
});
test('fixed marker refused', () => {
  const f = validFixture();
  f.query.find((x) => x.key === 'af_sub1').value = 'fixed';
  assert.throws(() => template.validate(f, 'mem'), /must be a placeholder/);
});
test('missing UA header refused', () => {
  const f = validFixture();
  f.headers = [['Accept', '*/*']];
  assert.throws(() => template.validate(f, 'mem'), /User-Agent/);
});
test('missing marker in echo warns', () => {
  const f = validFixture();
  f.expect.echo = ['af_sub1'];
  const t = template.validate(f, 'mem');
  assert.ok(t.warnings.some((w) => w.includes('clickid')));
});

console.log('template build');
test('build fills and encodes, keeps order', () => {
  const t = template.validate(validFixture(), 'mem');
  const r = template.build(t, { af_ip: '1.2.3.4', sub1: 'm 1', clickid: 'c-1', af_ua: 'UA/1' });
  assert.ok(r.url.startsWith('https://impressions.onelink.me/abc?pid=x'));
  assert.ok(r.url.includes('af_ip=1.2.3.4'));
  assert.ok(r.url.includes('af_sub1=m%201'));
  assert.ok(r.url.includes('clickid=c-1'));
  assert.strictEqual(r.headers['user-agent'], 'UA/1');
  assert.strictEqual(r.marker, 'm 1');
});
test('build drops unresolvable optional field', () => {
  const f = validFixture();
  f.query.splice(1, 0, { key: 'af_model', value: '{{af_model}}' });
  const t = template.validate(f, 'mem');
  const r = template.build(t, { af_ip: '1.2.3.4', sub1: 'm', clickid: 'c', af_ua: 'u' });
  assert.ok(!r.url.includes('af_model'));
});
test('build refuses without af_ip', () => {
  const t = template.validate(validFixture(), 'mem');
  assert.throws(() => template.build(t, { sub1: 'm', clickid: 'c', af_ua: 'u' }), /af_ip/);
});

console.log('response check');
test('exact body passes, other body fails', () => {
  const t = template.validate(validFixture(), 'mem');
  assert.ok(template.checkResponse(t, { status: 200, body: 'OK' }).ok);
  const bad = template.checkResponse(t, { status: 200, body: 'Error from cloudfront' });
  assert.ok(!bad.ok);
});
test('attribution identifier leak detected', () => {
  const f = validFixture();
  f.expect.forbid = ['gps_adid'];
  const t = template.validate(f, 'mem');
  assert.ok(!template.checkAttribution(t, { gps_adid: 'x' }).ok);
  assert.ok(template.checkAttribution(t, {}).ok);
});

console.log('shipped profiles');
for (const name of template.profileNames()) {
  test(`profile ${name} loads`, () => {
    const t = template.load(name);
    const r = template.build(t, {
      af_ip: '8.8.8.8',
      sub1: 's',
      clickid: 'c',
      gaid: '11111111-2222-4333-8444-555555555555',
      identity: template.pickIdentity(t),
    });
    assert.ok(r.url.startsWith(t.endpoint.base));
    assert.ok(!r.url.includes('{{'));
  });
}
test('every shipped probabilistic profile is identifier-free', () => {
  for (const n of template.profileNames()) {
    const t = template.load(n);
    if (t.arm === 'cta_gaid') continue;
    const leaked = t.query.map((f) => f.key).filter((k) => template.FORBIDDEN_IDENTIFIERS.includes(k));
    assert.deepStrictEqual(leaked, [], `${n} leaks ${leaked}`);
  }
});

console.log('claim pool');
const poolFile = tmp('pool.json');
test('private addrs rejected', () => {
  const p = new IpPool({ file: poolFile });
  assert.strictEqual(p.add('10.0.0.1'), false);
  assert.strictEqual(p.add('192.168.1.9'), false);
  assert.strictEqual(p.add('127.0.0.1'), false);
  assert.strictEqual(p.add('8.8.8.8'), true);
});
test('claim ip is single use inside the window', () => {
  let clock = 1_000_000;
  const p = new IpPool({ file: poolFile, cooldownHours: 96, now: () => clock });
  p.add('1.1.1.1');
  const r = p.reserve();
  assert.strictEqual(r.ip, '1.1.1.1');
  assert.strictEqual(p.reserve(), null, 'inflight must not be handed out twice');
  p.commit('1.1.1.1');
  assert.strictEqual(p.reserve(), null, 'burned ip must stay out');
  clock += 97 * 3600 * 1000;
  assert.strictEqual(p.reserve().ip, '1.1.1.1');
});
test('release gives the ip back and refunds budget', () => {
  const p = new IpPool({ file: tmp('pool2.json') });
  p.add('2.2.2.2');
  p.reserve();
  assert.strictEqual(p.stats().claimedToday, 1);
  p.release('2.2.2.2');
  assert.strictEqual(p.stats().claimedToday, 0);
  assert.strictEqual(p.reserve().ip, '2.2.2.2');
});
test('daily cap throws', () => {
  const p = new IpPool({ file: tmp('pool3.json'), maxPerDay: 1 });
  p.add('3.3.3.3');
  p.add('4.4.4.4');
  p.reserve();
  assert.throws(() => p.reserve(), /daily claim cap/);
});
test('geo filter respected', () => {
  const p = new IpPool({ file: tmp('pool4.json') });
  p.add('5.5.5.5', { geo: 'US' });
  p.add('6.6.6.6', { geo: 'HK' });
  assert.strictEqual(p.reserve('HK').ip, '6.6.6.6');
});
test('state survives reload', () => {
  const f = tmp('pool5.json');
  const a = new IpPool({ file: f });
  a.add('7.7.7.7');
  a.reserve();
  a.commit('7.7.7.7');
  const b = new IpPool({ file: f });
  assert.strictEqual(b.reserve(), null);
});
test('dead ip retired', () => {
  const p = new IpPool({ file: tmp('pool6.json') });
  p.add('8.8.4.4');
  p.reserve();
  p.commit('8.8.4.4', { ok: false, dead: true });
  assert.strictEqual(p.reserve(), null);
});

console.log('misc');
test('uuid is v4', () => {
  assert.match(uuidV4(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});
test('quota sums to target and honours caps', () => {
  assert.strictEqual(quota(100).reduce((s, x) => s + x.count, 0), 100);
  assert.strictEqual(quota(100, { US: 3 }).find((x) => x.geo.cc === 'US').count, 3);
});
test('peak window uses the market tz', () => {
  const r = inPeakWindow('Asia/Kolkata', 0);
  assert.ok(r.hour >= 0 && r.hour <= 23);
});

console.log('ledger');
test('markers dedupe and resume', () => {
  const file = tmp('ledger.jsonl');
  const l = new Ledger(file);
  l.add({ sub1: 'a', clickid: 'k', status: 'sent', app: 'x' });
  assert.ok(l.has('a'));
  assert.ok(l.has('k'));
  assert.ok(!l.has('b'));
  assert.strictEqual(l.stats().sent, 1);
  fs.unlinkSync(file);
});
test('lastWhere finds newest', () => {
  const file = tmp('ledger2.jsonl');
  const l = new Ledger(file);
  l.add({ sub1: 'a', status: 'sent' });
  l.add({ sub1: 'b', status: 'failed' });
  assert.strictEqual(l.lastWhere((r) => r.status === 'failed').sub1, 'b');
  fs.unlinkSync(file);
});
test('judge passes only on echo + fresh record', () => {
  const t = template.load('flickreels-ctv');
  const ok = attributionJudge(t, { sub1: 'm', clickid: 'c' }, {
    status: 'Non-organic', sub1: 'm', clickid: 'c', matchType: 'probabilistic',
  });
  assert.ok(ok.ok);
  const organic = attributionJudge(t, { sub1: 'm', clickid: 'c' }, { status: 'Organic' });
  assert.ok(!organic.ok);
  const stale = attributionJudge(t, { sub1: 'm', clickid: 'c' }, { status: 'Non-organic', sub1: 'other', clickid: 'c' });
  assert.ok(!stale.ok);
});

function attributionJudge(tpl, fire, verdict) {
  return require('./src/attribution').judge(tpl, fire, verdict);
}

const LIVE = process.argv.includes('--live');
(async () => {
  if (LIVE) {
    console.log('live');
    const tpl = template.load(process.env.LINKPROK_PROFILE || 'flickreels-ctv');
    const afIp = process.env.AF_IP;
    if (!afIp) throw new Error('set AF_IP to the device egress');
    const res = await require('./src/s2s').send(tpl, {
      af_ip: afIp,
      proxy: process.env.PROXY ? net.parseProxy(process.env.PROXY) : null,
      timeout: 20000,
    });
    console.log('  signal', res.status, JSON.stringify(res.body));
    if (!res.ok) process.exitCode = 1;
  }
  console.log(`\n${pass} checks passed`);
})();
