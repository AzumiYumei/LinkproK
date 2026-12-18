'use strict';
/**
 * Built-in strategy catalog — SignalHub's researched curves.
 *
 * These are the seven send-strategy presets from SignalHub
 * (`examples/us-send-strategies.json`), frozen into `lib/hub-presets.js`:
 * three US behaviour models (general/mobile/TV), three US ad-exposure
 * references (CTV, mobile weekday, mobile weekend) and one UK evening
 * Each preset is a `[hour, weight, bend]` node list over hours 0..24 with
 * `tz: null` (universal); the planner samples it at each target household
 * zone's own wall clock, so the shape lands on local prime time everywhere.
 *
 * The upstream tables come from public research — BLS ATUS hourly activity
 * (2024/2025), Pew/YouGov/PNAS phone-use studies, Xumo FAST landscape,
 * Nielsen upfront, Adduro CTV hourly shares, Aarki in-app bids, Odeeo game
 * impressions, Ofcom/Openreach UK peaks. See the upstream document's
 * `sources` block for URLs; this catalog only ships the curve shapes.
 *
 * Ids are frozen (`us-*`/`uk-*`) and never collide with saved curves
 * (`cur_*`). Tasks snapshot the resolved nodes at creation, so editing this
 * catalog cannot change a past task.
 */
const hub = require('./hub-presets');

const SOURCE = '通用预设策略（基于公开作息与展示调研，按目标地区当地时间自动适配）';

/** Catalog copy for the panel/API — deep enough that callers can't mutate. */
function list() {
  return hub.list().map((p) => ({ id: p.id, name: p.name, tz: p.tz, desc: p.desc, curve: p.curve.map((n) => [...n]) }));
}

function get(cid) {
  const p = hub.get(String(cid));
  return p ? { id: p.id, name: p.name, tz: p.tz, desc: p.desc, curve: p.curve.map((n) => [...n]) } : null;
}

module.exports = { list, get, SOURCE };
