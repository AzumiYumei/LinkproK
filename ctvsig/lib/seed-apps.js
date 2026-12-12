'use strict';
/**
 * FlickReels application template — one app, three signal arms, seven dramas,
 * three channel pids.
 *
 * Values come from the SignalHub records the single-template library carries:
 *   - CTV/Facebook: `pid=Social_facebook_linkpro_10448`, 9hSQ impression host,
 *     `af_xplatform=true` + 72h cross-platform lookback, TV shape. This is the
 *     one recipe the SignalHub review measured live (2026-11-17), so it is
 *     marked `verified`;
 *   - VTA/CTA: handset shapes (`flickreelsapp.onelink.me` click endpoint,
 *     `redirect=false`, model/os version, GAID for the click). Derived, not yet
 *     probed, so they are marked unverified and the panel says so;
 *   - the seven retired dramas with their Facebook `c`/deep link, whose landing
 *     pages are the shared promotion pool.
 *
 * The `promotions` list is the *app-wide* drama pool: every arm draws from the
 * same rows, so a task's drama mix applies to whichever signal arm a slot got.
 * Each row's `channels` block can override a channel's `c`/deep link.
 *
 * The `pids` list is the app's channel pool, independent of the drama pool.
 * Every arm's `pid` slot is `{{promo_pid}}`, so one app can send the same
 * request shape under Facebook, TikTok or YouTube pids and a task decides the
 * pid split separately from the drama split. Only Facebook is enabled by
 * default: the TikTok/YouTube handles are known (the single-template library
 * carried all three) but their `c` prefixes are not measured, so they start at
 * 0% and the operator opts in per task.
 */
function flickreelsPromotions() {
  // percent rows summing to exactly 100; the editor keeps the pool at 100
  const weights = [14.29, 14.29, 14.29, 14.29, 14.29, 14.29, 14.26];
  return [
    ['zshi_2267338', 'Little Cowgirl and the Rejects · 2267338', 2267338],
    ['zshi_2504448', 'Dumped at the Altar, Crowned by My Billionaire Sister · 2504448', 2504448],
    ['zshi_2504460', "The Aloof Wolf King's Secret Thoughts · 2504460", 2504460],
    ['zshi_2504461', "His Plus-Size Ex Is the Don's Wife Now · 2504461", 2504461],
    ['zshi_2504465', 'Third Wedding, Last Goodbye · 2504465', 2504465],
    ['zshi_2504472', 'Bully My Brother? Face His Three Powerful Protectors · 2504472', 2504472],
    ['zshi_2504477', 'My Son Helped My Husband Cheat—with His Teacher · 2504477', 2504477],
  ].map(([id, name, n], i) => ({
    id,
    number: String(n),
    name,
    c: `linkpro-fb{zshi_${n}}`,
    deep_link_value: `home_${n}_0_0_`,
    url: `https://www.flickreels.net/app-landing_page/${n}`,
    weight: weights[i],
    channels: {},
  }));
}

/** The channel pids the app can send under. `Social_<channel>_linkpro_10448`
 * is the handle shape the SignalHub library used; `cPrefix` is the campaign
 * code prefix a slot on that channel must announce. Facebook stays the only
 * channel at 100%; the others are present but zero until a task opts in. */
function flickreelsPids() {
  return [
    { id: 'facebook', pid: 'Social_facebook_linkpro_10448', name: 'Facebook · linkpro_10448', weight: 100, cPrefix: '' },
    { id: 'tiktok', pid: 'Social_tiktok_linkpro_10448', name: 'TikTok · linkpro_10448', weight: 0, cPrefix: 'linkpro-tk' },
    { id: 'youtube', pid: 'Social_youtube_linkpro_10448', name: 'YouTube · linkpro_10448', weight: 0, cPrefix: 'linkpro-yt' },
  ];
}

/** CTV arm: the verified `flickreels-facebook` recipe, verbatim.
 *
 * The only Facebook CTV recipe SignalHub measured live (2026-11-17) is a
 * *Tizen* CTV request: `af_source_platform=tizen` and
 * `af_source_device_category=tv` are part of the measured URL, and the GCD hit
 * was produced with that exact context. The arm therefore pins the TV shell to
 * Tizen (`os: { tizen: 1 }`) instead of drawing from the usual five-shell mix:
 * a Roku or Fire TV identity would send `af_source_platform=roku|android` /
 * `category=set_top_box`, which is a different request than the one that was
 * verified. The bindings are kept so the judgement still proves the values came
 * from the identity, and the operator can widen `os` in the panel — the arm
 * then falls back to "unverified" territory on its own.
 *
 * `clickid` is deliberately absent: the measured recipe has no click id (that
 * belongs to the click arm). `af_sub1` stays a per-send marker, and
 * `Accept-Language` stays bound to the identity's language, which the SignalHub
 * record describes as the only other substituted value. */
function ctvArm() {
  return {
    enabled: true,
    // the only Facebook channel recipe SignalHub measured live (2026-11-17)
    verified: true,
    method: 'GET',
    url: 'https://impressions.onelink.me/9hSQ',
    query: [
      ['af_xp', 'social'],
      ['pid', '{{promo_pid}}'],
      ['c', '{{promo_c}}'],
      ['deep_link_value', '{{promo_deep_link}}'],
      ['af_dp', 'playletszyhw://'],
      ['af_sub1', '{{sub1}}'],
      ['af_viewthrough_lookback', '24h'],
      ['af_ip', '{{ip}}'],
      ['af_ua', '{{ua}}'],
      ['af_xplatform', 'true'],
      ['af_xplatform_vt_lookback', '72h'],
      ['af_source_platform', '{{platform}}'],
      ['af_source_device_category', '{{category}}'],
    ],
    headers: [
      ['User-Agent', '{{ua}}'],
      ['Accept', 'text/html'],
      ['Accept-Language', '{{lang}}'],
      ['X-Forwarded-For', '{{ip}}'],
    ],
    // every country pack offers Tizen, so this never empties the shell pool
    os: { tizen: 1 },
    expect: {
      require: ['af_ip', 'af_ua'],
      bound: ['af_ip', 'af_ua', 'af_source_platform', 'af_source_device_category'],
      forbid: ['advertising_id', 'gps_adid', 'af_uid', 'af_model', 'af_os_version'],
    },
    successStatus: 200,
    successBody: 'OK',
    notes: 'CTV 曝光臂：SignalHub 已验证的 Facebook 配方原样（Tizen 电视上下文、跨平台 72h、无设备 ID、无 clickid）；c/deep_link 来自剧集池。',
  };
}

/** VTA arm: handset view-through impression, no identifier. Derived from the
 * verified handset shapes; not yet probed against the Facebook channel. It keeps
 * the handset request envelope the project's templates use (Accept-Encoding
 * identity, explicit Host) so its wire shape matches a real handset impression
 * rather than only its query string. */
function vtaArm() {
  return {
    enabled: true,
    verified: false,
    method: 'GET',
    url: 'https://impressions.onelink.me/9hSQ',
    query: [
      ['af_xp', 'social'],
      ['pid', '{{promo_pid}}'],
      ['c', '{{promo_c}}'],
      ['deep_link_value', '{{promo_deep_link}}'],
      ['af_dp', 'playletszyhw://'],
      ['af_sub1', '{{sub1}}'],
      ['af_viewthrough_lookback', '24h'],
      ['af_source_platform', '{{platform}}'],
      ['af_source_device_category', '{{category}}'],
      ['af_ip', '{{ip}}'],
      ['af_ua', '{{ua}}'],
      ['af_model', '{{model}}'],
      ['af_os_version', '{{os_version}}'],
      ['clickid', '{{clickid}}'],
    ],
    headers: [
      ['User-Agent', '{{ua}}'],
      ['Accept', '*/*'],
      ['Host', 'impressions.onelink.me'],
      ['Accept-Encoding', 'identity'],
      ['X-Forwarded-For', '{{ip}}'],
    ],
    expect: {
      require: ['af_ip', 'af_ua', 'af_model', 'af_os_version'],
      bound: ['af_ip', 'af_ua', 'af_source_platform', 'af_source_device_category', 'af_model', 'af_os_version'],
      forbid: ['advertising_id', 'gps_adid', 'af_uid'],
    },
    // no advertising id is sent, so nothing may assert one equals the device
    successStatus: 200,
    successBody: 'OK',
    notes: 'VTA 曝光臂：手机 UA/机型/系统版本，无跨平台参数、无设备 ID。',
  };
}

/** CTA arm: handset click through the app OpenLink, `redirect=false`, and the
 * handset's advertising id (the user's CTA requirement: GAID + handset UA).
 * Derived from the verified handset shapes; not yet probed. */
function ctaArm() {
  return {
    enabled: true,
    verified: false,
    method: 'GET',
    url: 'https://flickreelsapp.onelink.me/9hSQ',
    query: [
      ['af_xp', 'social'],
      ['pid', '{{promo_pid}}'],
      ['c', '{{promo_c}}'],
      ['deep_link_value', '{{promo_deep_link}}'],
      ['af_dp', 'playletszyhw://'],
      ['af_sub1', '{{sub1}}'],
      ['redirect', 'false'],
      ['advertising_id', '{{gaid}}'],
      ['af_source_platform', '{{platform}}'],
      ['af_source_device_category', '{{category}}'],
      ['af_ip', '{{ip}}'],
      ['af_ua', '{{ua}}'],
      ['af_model', '{{model}}'],
      ['af_os_version', '{{os_version}}'],
      ['clickid', '{{clickid}}'],
    ],
    headers: [
      ['User-Agent', '{{ua}}'],
      ['Accept', '*/*'],
      ['Host', 'flickreelsapp.onelink.me'],
      ['Accept-Encoding', 'identity'],
      ['X-Forwarded-For', '{{ip}}'],
    ],
    expect: {
      require: ['af_ip', 'af_ua', 'af_model', 'af_os_version', 'advertising_id'],
      bound: ['af_ip', 'af_ua', 'af_source_platform', 'af_source_device_category', 'af_model', 'af_os_version', 'advertising_id'],
      forbid: ['gps_adid', 'af_uid'],
    },
    successStatus: 200,
    successBody: 'OK',
    notes: 'CTA 点击臂：点进链路 + 手机 GAID；redirect=false 才能拿正文判据。',
  };
}

/** The starter app template. `seedVersion` marks the seed shape so a boot-time
 * migration can upgrade an untouched copy of an older seed without touching an
 * operator's edits (see `isUntouchedV2`). */
function flickreels() {
  return {
    id: 'flickreels',
    name: 'FlickReels',
    seedVersion: 3,
    app: { name: 'FlickReels', package: 'com.zyhwplatform.shortplay', platform: 'android' },
    arms: { ctv: ctvArm(), vta: vtaArm(), cta: ctaArm() },
    pids: flickreelsPids(),
    promotions: flickreelsPromotions(),
    notes: '来自 SignalHub 现有记录：Facebook 渠道 CTV 已验证配方（Tizen 上下文）+ 手机 VTA/CTA 臂；三条臂共用一个剧集池和一个渠道 PID 池，信号 / 剧集 / PID 三种比例都在任务里分配。',
  };
}

/** True for a stored app that is still the *v2* seed, never edited.
 *
 * v2 had no pid pool (each arm carried the literal Facebook pid), a drama pool
 * weighted `1` per row (a weight, not a percentage), and a `seedVersion` of 2.
 * The panel flips `verified` to false on any hand edit, so a still-`true` CTV
 * arm plus the v2 fingerprint means nobody has touched it: replacing it with the
 * v3 seed (pid pool, percent pool) is safe. Anything else keeps what the
 * operator has and is migrated field by field instead. */
function isUntouchedV2(app) {
  if (!app || app.id !== 'flickreels' || Number(app.seedVersion) !== 2) return false;
  if (Array.isArray(app.pids) && app.pids.length) return false;
  const ctv = app.arms && app.arms.ctv;
  if (!ctv || ctv.verified !== true) return false;
  const want = flickreelsPromotions();
  const have = Array.isArray(app.promotions) ? app.promotions : [];
  if (have.length !== want.length) return false;
  const wantById = new Map(want.map((p) => [p.id, p]));
  for (const p of have) {
    const w = wantById.get(p.id);
    if (!w || p.c !== w.c || p.deep_link_value !== w.deep_link_value) return false;
    // v2 wrote weight 1 on every row; a hand edit changed the shape
    if (Number(p.weight) !== 1) return false;
  }
  return true;
}

/** True for a stored app that is still the *v1* seed, never edited.
 *
 * v1 shipped a CTV arm that drew from five TV shells and carried a `clickid`,
 * which drifted from the one measured Facebook recipe (Tizen context, no click
 * id). The panel flips `verified` to false on any hand edit, so a still-`true`
 * arm plus the v1 fingerprint means nobody has touched it: upgrading it to the
 * current seed is safe. Anything else keeps what the operator has. */
function isUntouchedV1(app) {
  if (!app || app.id !== 'flickreels' || app.seedVersion) return false;
  const ctv = app.arms && app.arms.ctv;
  const vta = app.arms && app.arms.vta;
  const cta = app.arms && app.arms.cta;
  if (!ctv || !vta || !cta) return false;
  if (ctv.verified !== true) return false;
  const cq = new Map((ctv.query || []).map(([k]) => [k, true]));
  const vh = new Set((vta.headers || []).map(([k]) => String(k).toLowerCase()));
  const ah = new Set((cta.headers || []).map(([k]) => String(k).toLowerCase()));
  if (!(cq.has('clickid') && !cq.has('advertising_id') && ctv.os && Number(ctv.os.tizen) === 35
    && !vh.has('accept-encoding') && !ah.has('accept-encoding'))) return false;
  // the pool must still be the v1 seed pool, unchanged: the upgrade rebuilds the
  // whole app, so a hand-edited drama list must keep the operator's version
  // (weights are not compared: both v1 and v2 wrote a flat 1 per row)
  const want = flickreelsPromotions();
  const have = Array.isArray(app.promotions) ? app.promotions : [];
  if (have.length !== want.length) return false;
  const wantById = new Map(want.map((p) => [p.id, p]));
  for (const p of have) {
    const w = wantById.get(p.id);
    if (!w || p.c !== w.c || p.deep_link_value !== w.deep_link_value) return false;
  }
  return true;
}

module.exports = {
  flickreels,
  flickreelsPromotions,
  flickreelsPids,
  ctvArm,
  vtaArm,
  ctaArm,
  isUntouchedV1,
  isUntouchedV2,
};
