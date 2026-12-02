'use strict';
/**
 * Built-in strategy curves from real US TV-usage data.
 *
 * Source: BLS American Time Use Survey, table A-3, "Watching television"
 * row — percent of the civilian population 15+ watching TV at each hour of
 * the day, annual averages for the three latest published years:
 *
 *   2023  [3.7, 1.8, 1.1, 0.8, 0.9, 1.4, 2.1, 3.1, 4.6, 5.9, 7.2, 8.6,
 *          8.1, 10.2, 11.2, 12.1, 13.6, 16.0, 18.5, 26.2, 33.1, 32.8, 20.5, 8.9]
 *   2024  [4.8, 2.5, 1.5, 0.8, 1.0, 1.4, 1.9, 3.1, 4.5, 5.6, 6.4, 7.8,
 *          8.3, 9.5, 10.4, 10.9, 13.0, 14.6, 18.2, 25.9, 33.0, 31.3, 20.8, 9.6]
 *   2025  [3.4, 1.6, 1.0, 0.6, 0.7, 0.9, 1.8, 3.6, 4.6, 6.1, 7.6, 8.0,
 *          8.5, 9.9, 11.5, 12.5, 13.6, 14.8, 18.4, 24.7, 32.6, 31.1, 19.4, 8.7]
 *
 * Shape (stable across the three years): deep overnight trough (03:00–05:00
 * under 1.5%), slow daytime climb with a small noon bump, one broad
 * prime-time peak at 20:00 (~33%), decaying through late evening.
 *
 * Every preset is a 24-value *clock* table indexed by local hour: the planner
 * samples it at each target zone's own local time, so a task that crosses
 * prime time lands its slots there no matter when the task itself starts.
 *
 * Strategies (all anchored on the same average data):
 *   us-atus   真实作息     the faithful average — evening-heavy, quiet at night
 *   us-prime  黄金档加浓   same split with prime time sharpened (p=1.5)
 *   us-twin   午间+晚间双峰 a noon block (12:30, σ=1h) added to the evening
 *   us-day    白天档       only the 08:00–17:00 slice, evenings off
 *
 * Ids never collide with saved curves (`cur_*`) and are frozen: tasks snapshot
 * the table they were created with, so editing this file later cannot change
 * a past task.
 */

const US_2023 = [3.7, 1.8, 1.1, 0.8, 0.9, 1.4, 2.1, 3.1, 4.6, 5.9, 7.2, 8.6, 8.1, 10.2, 11.2, 12.1, 13.6, 16.0, 18.5, 26.2, 33.1, 32.8, 20.5, 8.9];
const US_2024 = [4.8, 2.5, 1.5, 0.8, 1.0, 1.4, 1.9, 3.1, 4.5, 5.6, 6.4, 7.8, 8.3, 9.5, 10.4, 10.9, 13.0, 14.6, 18.2, 25.9, 33.0, 31.3, 20.8, 9.6];
const US_2025 = [3.4, 1.6, 1.0, 0.6, 0.7, 0.9, 1.8, 3.6, 4.6, 6.1, 7.6, 8.0, 8.5, 9.9, 11.5, 12.5, 13.6, 14.8, 18.4, 24.7, 32.6, 31.1, 19.4, 8.7];

const r2 = (v) => +v.toFixed(2);
const avg = (rows) => rows[0].map((_, i) => r2(rows.reduce((s, r) => s + r[i], 0) / rows.length));
const US_AVG = avg([US_2023, US_2024, US_2025]);

/** Sharpen (p>1) or flatten (p<1) a table while keeping the same peak. */
const sharpen = (hours, p) => {
  const top = Math.max(...hours);
  return hours.map((v) => r2(top * Math.pow(v / top, p)));
};

/** Real table plus a noon block: normal bump at 12:30, width 1h. */
const twin = (hours, amp = 24) => hours.map((v, h) => r2(v + amp * Math.exp(-((h - 12.5) ** 2) / 2)));

/** Keep only the 08:00–17:00 slice; evening and night are off. */
const dayMask = (hours) => hours.map((v, h) => (h >= 8 && h <= 17 ? v : 0));

const PRESETS = [
  {
    id: 'us-atus',
    strategy: 'real',
    name: 'US 真实作息（ATUS）',
    desc: 'BLS ATUS 2023–2025 三年平均：黄金档 20 点峰值 33%，凌晨 3–5 点不足 1.5%。',
    hours: US_AVG,
  },
  {
    id: 'us-prime',
    strategy: 'prime',
    name: 'US 黄金档加浓',
    desc: '在真实分布上锐化黄金档（18–23 点）：晚间更集中，白天与深夜更薄。',
    hours: sharpen(US_AVG, 1.5),
  },
  {
    id: 'us-twin',
    strategy: 'twin',
    name: 'US 午间+晚间双峰',
    desc: '真实分布叠加午间 12–13 点的加浓模块，午、晚两个观看块并存。',
    hours: twin(US_AVG),
  },
  {
    id: 'us-day',
    strategy: 'day',
    name: 'US 白天档',
    desc: '只保留真实数据里 08–17 点的份额，晚间与深夜清零，适合纯白天投放。',
    hours: dayMask(US_AVG),
  },
];

const SOURCE = 'BLS ATUS 表 A-3「Watching television」，2023–2025 三年平均';

const byId = new Map(PRESETS.map((p) => [p.id, p]));

/** Catalog copy for the panel/API — deep enough that callers can't mutate. */
function list() {
  return PRESETS.map((p) => ({ id: p.id, strategy: p.strategy, name: p.name, desc: p.desc, hours: p.hours.slice() }));
}

function get(cid) {
  const p = byId.get(String(cid));
  return p ? { id: p.id, strategy: p.strategy, name: p.name, desc: p.desc, hours: p.hours.slice() } : null;
}

module.exports = { list, get, SOURCE, US_AVG, US_2023, US_2024, US_2025 };
