'use strict';
/**
 * Clock curve model, ported from SignalHub (`server.curve` + `validate_points`).
 *
 * A curve is a short list of control nodes `[x, weight, bend]`:
 *   x      0..24 clock hours (24 included so a civil day closes cleanly)
 *   weight 0..1 relative density
 *   bend   0..1 vertical Bezier control of the segment leaving this node
 *          (0.5 = the plain S-curve)
 *
 * Between two nodes the shape is a cubic Bezier with equally spaced
 * horizontal controls, so the curve stays single valued over the hour axis:
 *
 *   y1 = a.y + (b.y - a.y) * bend
 *   y2 = b.y - (b.y - a.y) * bend
 *   y(t) = (1-t)^3*a.y + 3(1-t)^2*t*y1 + 3(1-t)*t^2*y2 + t^3*b.y
 *
 * The planner samples this at each zone's own local clock, so the same node
 * list produces evening-heavy traffic in New York and in Los Angeles at once.
 */

const HOURS = 24;
const MAX_NODES = 100;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const r = (v, d) => +Number(v).toFixed(d);

/** Interpolate the curve at `x`. Nodes must be sorted by x (normalizeNodes). */
function curveAt(nodes, x) {
  const pts = Array.isArray(nodes) ? nodes : [];
  if (!pts.length) return 1;
  if (x <= pts[0][0]) return pts[0][1];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (x <= b[0]) {
      const span = b[0] - a[0];
      if (span <= 0) return b[1];
      const t = (x - a[0]) / span;
      const bend = a.length > 2 ? a[2] : 0.5;
      const y1 = a[1] + (b[1] - a[1]) * bend;
      const y2 = b[1] - (b[1] - a[1]) * bend;
      return (1 - t) ** 3 * a[1] + 3 * (1 - t) ** 2 * t * y1 + 3 * (1 - t) * t * t * y2 + t ** 3 * b[1];
    }
  }
  return pts[pts.length - 1][1];
}

/**
 * Validate and fold nodes into the saved form: sorted, clamped, rounded.
 * Structural mistakes (not a list, too few/many nodes, duplicate hours,
 * non-finite numbers) throw — the caller surfaces a clear error. Values just
 * outside the range are clamped, so a drag past the edge is never fatal.
 */
function normalizeNodes(nodes) {
  if (!Array.isArray(nodes) || nodes.length < 2 || nodes.length > MAX_NODES) {
    throw new Error(`曲线需要 2–${MAX_NODES} 个节点`);
  }
  const rows = nodes.map((p) => {
    if (!Array.isArray(p) || p.length < 2) throw new Error('曲线节点应为 [时点, 权重, 弧度]');
    const x = Number(p[0]);
    const y = Number(p[1]);
    const bend = p.length > 2 ? Number(p[2]) : 0.5;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(bend)) {
      throw new Error('曲线节点必须是有限数值');
    }
    return [r(clamp(x, 0, HOURS), 3), r(clamp(y, 0, 1), 4), r(clamp(bend, 0, 1), 2)];
  });
  rows.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][0] === rows[i - 1][0]) throw new Error('曲线节点的时点不能重复');
  }
  return rows;
}

/** 24 hourly samples (h = 0..23) of the curve. */
function hourlyValues(nodes) {
  const out = Array(HOURS).fill(0);
  for (let h = 0; h < HOURS; h++) out[h] = Math.max(0, curveAt(nodes, h));
  return out;
}

/**
 * Dense samples of the curve over the civil day: `steps` segments from 0 to
 * 24, so index `i` is hour `i / steps * 24`. The editor and every task chart
 * draw this same list, so a node at 20.5 shows up at the same x wherever the
 * curve is rendered.
 */
function denseValues(nodes, steps = 48) {
  const n = Math.max(1, Math.floor(Number(steps) || 48));
  const out = new Array(n + 1);
  for (let i = 0; i <= n; i++) {
    out[i] = Math.max(0, Math.min(1, curveAt(nodes, (i / n) * HOURS)));
  }
  return out;
}

/** Normalized hourly shares (%) for the panel's proportion table. */
function hourlyShares(nodes) {
  const vals = hourlyValues(nodes);
  const total = vals.reduce((a, b) => a + b, 0);
  return vals.map((v) => (total > 0 ? +((v / total) * 100).toFixed(1) : 0));
}

/**
 * A 24-value clock table (the SDK country pack's viewing hours) as curve
 * nodes: one node per hour plus the closing 24:00 node. Used by the
 * "按当地作息" mode, which trusts each country's own table instead of a
 * user-drawn curve.
 */
function nodesFromHours(hours) {
  const vals = Array.from({ length: HOURS }, (_, h) => Math.max(0, Number(hours && hours[h]) || 0));
  const top = Math.max(...vals);
  const scale = top > 0 ? top : 1;
  const nodes = vals.map((v, h) => [h, +(v / scale).toFixed(4), 0.5]);
  nodes.push([HOURS, +(vals[0] / scale).toFixed(4), 0.5]);
  return nodes;
}

/**
 * Old saved curves (24 flat window-progress values) in the new node form.
 * The historical axis was "window progress", but the numbers themselves are
 * a usable density shape; the user reworks them in the editor.
 */
function migrateFlatPoints(points) {
  const vals = Array.from({ length: HOURS }, (_, h) => Math.max(0, Number(points && points[h]) || 0));
  const nodes = vals.map((v, h) => [h, +Math.min(1, v).toFixed(4), 0.5]);
  nodes.push([HOURS, +Math.min(1, vals[0]).toFixed(4), 0.5]);
  return nodes;
}

module.exports = {
  curveAt, normalizeNodes, hourlyValues, hourlyShares, denseValues, nodesFromHours, migrateFlatPoints,
  HOURS, MAX_NODES,
};
