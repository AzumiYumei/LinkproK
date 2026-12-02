'use strict';
/**
 * Saved emission curves — the shape of a task's send window.
 *
 * A curve is 24 density values over the run window (0→100%), drawn and saved
 * in the panel. A task snapshots the curve it was created with, so editing or
 * deleting a curve never changes a past or running task.
 */
const store = require('./store');
const { CONFIG } = require('./config');

const SEGMENTS = 24;

const id = () => `cur_${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-4)}`;

/** Clamp to 24 segments of 0..1, rounding for a stable saved form. */
function normalizePoints(points) {
  const out = [];
  for (let i = 0; i < SEGMENTS; i++) {
    const v = Number(Array.isArray(points) ? points[i] : 0);
    out.push(Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);
  }
  return out.map((v) => +v.toFixed(4));
}

class CurveStore {
  constructor(file = CONFIG.curvesFile) {
    this.file = file;
    this.rows = store.readJson(file, []);
    if (!Array.isArray(this.rows)) this.rows = [];
  }

  _save() {
    store.writeJson(this.file, this.rows);
  }

  list() {
    return this.rows.map((r) => ({ ...r, points: [...r.points] }));
  }

  get(cid) {
    const row = this.rows.find((r) => r.id === cid);
    return row ? { ...row, points: [...row.points] } : null;
  }

  save({ id: cid, name, points }) {
    const pts = normalizePoints(points);
    if (!pts.some((v) => v > 0)) throw new Error('曲线不能全为零：至少一段要有密度');
    const row = {
      id: cid || id(),
      name: String(name || '未命名曲线').slice(0, 60),
      points: pts,
      updatedAt: store.nowIso(),
      createdAt: null,
    };
    const i = this.rows.findIndex((r) => r.id === row.id);
    if (i >= 0) {
      row.createdAt = this.rows[i].createdAt || row.updatedAt;
      this.rows[i] = row;
    } else {
      row.createdAt = row.updatedAt;
      this.rows.push(row);
    }
    this._save();
    return { ...row, points: [...row.points] };
  }

  remove(cid) {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => r.id !== cid);
    if (this.rows.length !== before) this._save();
    return this.rows.length !== before;
  }
}

module.exports = { CurveStore, SEGMENTS, normalizePoints };
