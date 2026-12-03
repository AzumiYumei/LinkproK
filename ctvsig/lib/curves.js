'use strict';
/**
 * Saved emission curves — clock curves over a civil day.
 *
 * A curve is SignalHub's node model: `[hour, weight, bend]` control points
 * over hours 0..24 with a cubic-Bezier vertical, plus an IANA timezone the
 * shape is anchored to (that is the zone whose clock the curve is read
 * against when the task runs). `lib/curve.js` holds the math.
 *
 * Legacy rows written before the civil-clock model carry 24 flat
 * "window-progress" values with no nodes/tz; `normalize()` folds them into
 * the node form (the numbers stay the same density shape) so the library
 * keeps working across the upgrade. A task still snapshots the curve it was
 * created with, so later edits here never change a past task.
 */
const store = require('./store');
const { CONFIG } = require('./config');
const { normalizeNodes, migrateFlatPoints, hourlyShares, HOURS } = require('./curve');

const MINUTES = 24 * 60;

const id = () => `cur_${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-4)}`;

/**
 * Fold a stored row into the canonical shape:
 *   { id, name, tz, nodes: [[hour,weight,bend],...], updatedAt, createdAt }
 * Flat legacy points (24 numbers) migrate into nodes. A row with neither
 * valid field returns null so a corrupt entry is skipped rather than thrown.
 */
function normalize(row) {
  if (!row || typeof row !== 'object') return null;
  let nodes;
  if (Array.isArray(row.nodes) && row.nodes.length >= 2) {
    try {
      nodes = normalizeNodes(row.nodes);
    } catch {
      return null;
    }
  } else if (Array.isArray(row.points) && row.points.some((v) => Number(v) > 0)) {
    nodes = migrateFlatPoints(row.points);
  } else {
    return null;
  }
  if (!nodes.some(([, w]) => w > 0)) return null;
  return {
    id: String(row.id || id()),
    name: String(row.name || '未命名曲线').slice(0, 60),
    tz: typeof row.tz === 'string' && row.tz ? row.tz : null,
    nodes,
    updatedAt: row.updatedAt || store.nowIso(),
    createdAt: row.createdAt || row.updatedAt || store.nowIso(),
  };
}

class CurveStore {
  constructor(file = CONFIG.curvesFile) {
    this.file = file;
    const raw = store.readJson(file, []);
    this.rows = (Array.isArray(raw) ? raw : []).map(normalize).filter(Boolean);
    // rewrite once when legacy rows were folded, so the file is canonical
    if (this.rows.length && raw.some((r) => r && !('nodes' in r))) this._save();
  }

  _save() {
    store.writeJson(this.file, this.rows);
  }

  list() {
    return this.rows.map((r) => ({ ...r, nodes: r.nodes.map((n) => [...n]) }));
  }

  get(cid) {
    const row = this.rows.find((r) => r.id === cid);
    return row ? { ...row, nodes: row.nodes.map((n) => [...n]) } : null;
  }

  /**
   * Save or overwrite. `nodes` may also be the legacy flat `points` array;
   * `tz` may be null (interpreted at each country's own clock by the tasks
   * that use it). Throws on a structurally invalid curve or an all-zero one.
   */
  save({ id: cid, name, tz, nodes, points }) {
    const folded = normalize({ id: cid, name, tz, nodes: nodes || points });
    if (!folded) throw new Error('曲线不能全为零：至少一段要有密度');
    if (tz !== undefined && tz !== null && tz !== '' && typeof tz === 'string') folded.tz = tz;
    const i = this.rows.findIndex((r) => r.id === folded.id);
    if (i >= 0) {
      folded.createdAt = this.rows[i].createdAt || folded.createdAt;
      this.rows[i] = folded;
    } else {
      this.rows.push(folded);
    }
    this._save();
    return { ...folded, nodes: folded.nodes.map((n) => [...n]) };
  }

  remove(cid) {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => r.id !== cid);
    if (this.rows.length !== before) this._save();
    return this.rows.length !== before;
  }
}

/** Panel helper: per-hour share table for a curve (from lib/curve.js). */
function sharesOf(row) {
  return row && row.nodes ? hourlyShares(row.nodes) : Array(24).fill(0);
}

module.exports = { CurveStore, normalize, sharesOf, HOURS, MINUTES };
