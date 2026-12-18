'use strict';
/**
 * Host / process health metrics for the panel monitor (`GET /api/system`).
 *
 * Everything here is synchronous and cheap because the panel polls it while
 * visible: CPU is derived from `os.cpus()` deltas (cached for MIN_CPU_MS),
 * Linux reads `/proc/meminfo` (MemAvailable, not bare MemFree) and cgroup
 * v1/v2 memory files when present, and disk capacity comes from `statfsSync`
 * on the data directory. On platforms without loadavg/cgroup (Windows dev)
 * those fields are `null` instead of fabricated numbers.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const v8 = require('v8');

/** Minimum gap between two /proc/stat samples; a faster poll reuses the
 * previous reading instead of dividing milliseconds of ticks into noise. */
const MIN_CPU_MS = 500;

/** Alert thresholds. CPU / load / host memory / disk are percentages (except
 * loadPerCore and the byte thresholds); heap and RSS use the same shed lines
 * the load governor applies, so the monitor warns before it starts shedding. */
const THRESHOLDS = {
  cpu: { warn: 75, crit: 90 },
  loadPerCore: { warn: 1, crit: 2 },
  hostMem: { warn: 85, crit: 95 },
  heap: { warn: 88, crit: 97 },
  rss: { warn: 90, crit: 97 },
  cgroup: { warn: 85, crit: 95 },
  disk: { warn: 90, crit: 95 },
};

const RANK = { ok: 0, warn: 1, crit: 2 };
const round = (v, digits = 1) => {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
};
const clampPct = (v) => Math.max(0, Math.min(100, v));
const pctOf = (part, whole) => (whole > 0 ? round((part / whole) * 100, 1) : null);
const worst = (a, b) => (RANK[b] > RANK[a] ? b : a);
const grade = (value, limits) => {
  if (value == null || !Number.isFinite(value)) return 'ok';
  return value >= limits.crit ? 'crit' : value >= limits.warn ? 'warn' : 'ok';
};

function humanBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let x = v;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024;
    i++;
  }
  return `${i === 0 || x >= 100 ? Math.round(x) : round(x, 1)}${units[i]}`;
}

/* ---------- CPU ---------- */

function readCpuTimes() {
  const cpus = os.cpus() || [];
  let model = '';
  let speedMhz = 0;
  const cores = cpus.map((c) => {
    if (!model && c.model) model = String(c.model).trim();
    if (!speedMhz && c.speed) speedMhz = Number(c.speed) || 0;
    const t = c.times || {};
    const row = {
      user: Number(t.user) || 0,
      nice: Number(t.nice) || 0,
      sys: Number(t.sys) || 0,
      idle: Number(t.idle) || 0,
      irq: Number(t.irq) || 0,
    };
    row.total = row.user + row.nice + row.sys + row.idle + row.irq;
    return row;
  });
  return { at: Date.now(), model, speedMhz, cores };
}

const zeroTimes = () => ({ user: 0, nice: 0, sys: 0, idle: 0, irq: 0, total: 0 });
const sumTimes = (cores) => cores.reduce((a, c) => {
  a.user += c.user;
  a.nice += c.nice;
  a.sys += c.sys;
  a.idle += c.idle;
  a.irq += c.irq;
  a.total += c.total;
  return a;
}, zeroTimes());
const diffTimes = (a, b) => {
  const d = {
    user: Math.max(0, (b.user || 0) - (a.user || 0)),
    nice: Math.max(0, (b.nice || 0) - (a.nice || 0)),
    sys: Math.max(0, (b.sys || 0) - (a.sys || 0)),
    idle: Math.max(0, (b.idle || 0) - (a.idle || 0)),
    irq: Math.max(0, (b.irq || 0) - (a.irq || 0)),
  };
  d.total = d.user + d.nice + d.sys + d.idle + d.irq;
  return d;
};
function ratios(d) {
  if (!d || !(d.total > 0)) return null;
  const busy = Math.max(0, d.total - d.idle);
  return {
    usagePct: round(clampPct((busy / d.total) * 100), 1),
    userPct: round(clampPct((d.user / d.total) * 100), 1),
    systemPct: round(clampPct(((d.sys + d.nice + d.irq) / d.total) * 100), 1),
    idlePct: round(clampPct((d.idle / d.total) * 100), 1),
  };
}

/* ---------- loadavg ---------- */

function readLoadAvg() {
  if (process.platform === 'win32') return null;
  try {
    const l = os.loadavg();
    if (!Array.isArray(l) || l.length < 3) return null;
    return [round(Number(l[0]) || 0, 2), round(Number(l[1]) || 0, 2), round(Number(l[2]) || 0, 2)];
  } catch {
    return null;
  }
}

/* ---------- memory ---------- */

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
}

function readNumFile(file) {
  const t = readText(file);
  if (t == null || t === 'max') return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Linux `/proc/meminfo` values are kB; MemAvailable is the reclaimable-aware
 * number (free + reclaimable caches), so `used = total - available` matches
 * what `free` reports as used rather than counting page cache as pressure. */
function readMemInfo() {
  if (process.platform !== 'linux') return null;
  const text = readText('/proc/meminfo');
  if (!text) return null;
  const out = {};
  for (const line of text.split('\n')) {
    const m = /^(\w+):\s+(\d+)/.exec(line);
    if (m) out[m[1]] = Number(m[2]) * 1024;
  }
  return out.MemTotal ? out : null;
}

/** Best-effort cgroup memory usage (the deployed unit caps the service at
 * 384M); resolves the container's own cgroup path before falling back to the
 * mount root so a host-wide number is never reported as the service's. */
function readCgroupMemory() {
  if (process.platform !== 'linux') return null;
  try {
    const lines = (readText('/proc/self/cgroup') || '').split('\n');
    const v2 = lines.find((l) => l.startsWith('0::'));
    if (v2) {
      const rel = v2.slice(3).trim();
      const bases = [];
      if (rel && rel !== '/') bases.push(path.join('/sys/fs/cgroup', rel));
      bases.push('/sys/fs/cgroup');
      for (const base of bases) {
        const limitBytes = readNumFile(`${base}/memory.max`);
        const usedBytes = readNumFile(`${base}/memory.current`);
        if (limitBytes != null && limitBytes > 0 && usedBytes != null) {
          return { version: 2, usedBytes, limitBytes, usedPct: pctOf(usedBytes, limitBytes) };
        }
      }
    }
    const v1 = lines.find((l) => {
      const m = /^\d+:([^:]*):(.*)$/.exec(l);
      return m && m[1].split(',').includes('memory');
    });
    if (v1) {
      const rel = v1.split(':')[2] || '/';
      const base = `/sys/fs/cgroup/memory${rel === '/' ? '' : rel}`;
      const limitBytes = readNumFile(`${base}/memory.limit_in_bytes`);
      const usedBytes = readNumFile(`${base}/memory.usage_in_bytes`);
      // v1 reports "unlimited" as a huge page-aligned number; ignore it
      if (limitBytes != null && limitBytes > 0 && limitBytes < 1e15 && usedBytes != null) {
        return { version: 1, usedBytes, limitBytes, usedPct: pctOf(usedBytes, limitBytes) };
      }
    }
  } catch {
    /* best effort only */
  }
  return null;
}

function readMemory(rssBudgetBytes) {
  const info = readMemInfo();
  const totalBytes = (info && info.MemTotal) || os.totalmem();
  const freeBytes = info && info.MemFree != null ? info.MemFree : os.freemem();
  const availableBytes = info && info.MemAvailable != null ? info.MemAvailable : freeBytes;
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  let swap = null;
  if (info && info.SwapTotal > 0) {
    const swapUsed = Math.max(0, info.SwapTotal - (info.SwapFree || 0));
    swap = { totalBytes: info.SwapTotal, usedBytes: swapUsed, usedPct: pctOf(swapUsed, info.SwapTotal) };
  }
  const mu = process.memoryUsage();
  let heapLimitBytes = 0;
  try {
    heapLimitBytes = v8.getHeapStatistics().heap_size_limit || 0;
  } catch {
    heapLimitBytes = 0;
  }
  const budget = Number(rssBudgetBytes) > 0 ? Number(rssBudgetBytes) : 0;
  const proc = {
    rssBytes: mu.rss,
    heapTotalBytes: mu.heapTotal,
    heapUsedBytes: mu.heapUsed,
    heapLimitBytes: heapLimitBytes || null,
    externalBytes: mu.external,
    arrayBuffersBytes: mu.arrayBuffers || 0,
    rssBudgetBytes: budget || null,
    rssPct: budget ? pctOf(mu.rss, budget) : null,
    heapPct: heapLimitBytes ? pctOf(mu.heapUsed, heapLimitBytes) : null,
  };
  return {
    totalBytes,
    freeBytes,
    availableBytes,
    usedBytes,
    usedPct: pctOf(usedBytes, totalBytes),
    swap,
    process: proc,
    cgroup: readCgroupMemory(),
  };
}

/* ---------- disk ---------- */

function readDisk(dataDir, ledgerFile, minFreeBytes, maxLedgerBytes) {
  let target = dataDir;
  let stats = null;
  let error = null;
  try {
    // the data directory may not exist yet on a fresh local checkout: report
    // the nearest existing parent's volume instead of failing the whole probe
    while (target && !fs.existsSync(target)) {
      const parent = path.dirname(target);
      if (parent === target) break;
      target = parent;
    }
    if (target && typeof fs.statfsSync === 'function') stats = fs.statfsSync(target);
    else error = 'statfsSync 不可用';
  } catch (err) {
    error = err && err.message ? err.message : String(err);
  }
  let ledgerBytes = 0;
  try {
    ledgerBytes = fs.statSync(ledgerFile).size;
  } catch {
    ledgerBytes = 0;
  }
  const ledger = {
    bytes: ledgerBytes,
    maxBytes: maxLedgerBytes > 0 ? maxLedgerBytes : null,
    pct: maxLedgerBytes > 0 ? pctOf(ledgerBytes, maxLedgerBytes) : null,
  };
  if (!stats) {
    return { ok: false, error: error || '磁盘容量不可用', path: target || null, minFreeBytes, ledger };
  }
  const bsize = Number(stats.bsize) || 1;
  const totalBytes = Number(stats.blocks) * bsize;
  const freeBytes = Number(stats.bfree) * bsize;
  const availableBytes = Number(stats.bavail) * bsize;
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  return {
    ok: true,
    path: target || null,
    totalBytes,
    usedBytes,
    freeBytes,
    availableBytes,
    usedPct: pctOf(usedBytes, totalBytes),
    availablePct: pctOf(availableBytes, totalBytes),
    minFreeBytes,
    belowMinFree: minFreeBytes > 0 ? availableBytes < minFreeBytes : false,
    ledger,
  };
}

function readHost() {
  const cpus = os.cpus() || [];
  const fallbackCores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : 1;
  return {
    hostname: os.hostname(),
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    node: process.version,
    cores: cpus.length || fallbackCores || 1,
    uptimeSec: Math.round(os.uptime()),
    processUptimeSec: Math.round(process.uptime()),
  };
}

class SystemMetrics {
  constructor(opts = {}) {
    this.dataDir = opts.dataDir || path.join(__dirname, '..', 'data');
    this.ledgerFile = opts.ledgerFile || path.join(this.dataDir, 'ledger.jsonl');
    this.rssBudgetBytes = Number(opts.rssBudgetBytes) || 0;
    this.minFreeBytes = Number(opts.minFreeBytes) || 0;
    this.maxLedgerBytes = Number(opts.maxLedgerBytes) || 0;
    this._cpuPrev = readCpuTimes();
    this._cpuOut = this._buildCpu(this._cpuPrev, null);
    this._cpuAt = this._cpuPrev.at;
  }

  _buildCpu(cur, prev) {
    const curAgg = sumTimes(cur.cores);
    const prevAgg = prev ? sumTimes(prev.cores) : null;
    const diff = prevAgg ? diffTimes(prevAgg, curAgg) : null;
    const r = (diff && ratios(diff)) || ratios(curAgg) || { usagePct: 0, userPct: 0, systemPct: 0, idlePct: 100 };
    const perCore = cur.cores.map((c, i) => {
      const b = prev && prev.cores[i];
      const rr = (b && ratios(diffTimes(b, c))) || ratios(c);
      return rr ? rr.usagePct : 0;
    });
    return {
      model: cur.model || null,
      speedMhz: cur.speedMhz || null,
      cores: cur.cores.length,
      usagePct: r.usagePct,
      userPct: r.userPct,
      systemPct: r.systemPct,
      idlePct: r.idlePct,
      perCore,
      intervalMs: prev ? Math.max(0, cur.at - prev.at) : 0,
    };
  }

  _sampleCpu(now) {
    if (this._cpuOut && now - this._cpuAt < MIN_CPU_MS) return this._cpuOut;
    const cur = readCpuTimes();
    const next = this._buildCpu(cur, this._cpuPrev);
    // Keep the previous baseline when the counters did not advance (same-ms
    // call or counter reset): the cached value is less misleading than 0/100.
    if (next.intervalMs > 0 || !this._cpuOut) {
      this._cpuOut = next;
      this._cpuPrev = cur;
    }
    this._cpuAt = now;
    return this._cpuOut;
  }

  /** Full snapshot. `extra.concurrency` is merged when supplied (the server
   * passes the live governor/task view); without it the host fields still
   * work and no concurrency alert is emitted. */
  snapshot(extra = {}, now = Date.now()) {
    const cpu = this._sampleCpu(now);
    const host = readHost();
    const loadAvg = readLoadAvg();
    const loadPerCore = loadAvg && host.cores > 0 ? round(loadAvg[0] / host.cores, 2) : null;
    const memory = readMemory(this.rssBudgetBytes);
    const disk = readDisk(this.dataDir, this.ledgerFile, this.minFreeBytes, this.maxLedgerBytes);
    const concurrency = extra.concurrency ? { ...extra.concurrency } : null;
    const alerts = [];

    const cpuSev = grade(cpu.usagePct, THRESHOLDS.cpu);
    if (cpuSev !== 'ok') alerts.push({ key: 'cpu', severity: cpuSev, message: `CPU 使用率 ${cpu.usagePct}%` });

    const loadSev = loadPerCore == null ? 'ok' : grade(loadPerCore, THRESHOLDS.loadPerCore);
    if (loadSev !== 'ok') alerts.push({ key: 'load', severity: loadSev, message: `1 分钟负载 ${loadAvg[0]}（每核 ${loadPerCore}）` });

    const memSev = grade(memory.usedPct, THRESHOLDS.hostMem);
    if (memSev !== 'ok') alerts.push({ key: 'memory', severity: memSev, message: `主机内存使用率 ${memory.usedPct}%` });

    let procSev = 'ok';
    const proc = memory.process;
    if (proc.heapPct != null) {
      const s = grade(proc.heapPct, THRESHOLDS.heap);
      procSev = worst(procSev, s);
      if (s !== 'ok') alerts.push({ key: 'process-heap', severity: s, message: `进程堆使用率 ${proc.heapPct}%` });
    }
    if (proc.rssPct != null) {
      const s = grade(proc.rssPct, THRESHOLDS.rss);
      procSev = worst(procSev, s);
      if (s !== 'ok') alerts.push({ key: 'process-rss', severity: s, message: `进程 RSS ${humanBytes(proc.rssBytes)} 占内存预算 ${proc.rssPct}%` });
    }
    proc.severity = procSev;

    let cgroupSev = 'ok';
    if (memory.cgroup && memory.cgroup.usedPct != null) {
      cgroupSev = grade(memory.cgroup.usedPct, THRESHOLDS.cgroup);
      memory.cgroup.severity = cgroupSev;
      if (cgroupSev !== 'ok') alerts.push({ key: 'cgroup', severity: cgroupSev, message: `cgroup 内存使用率 ${memory.cgroup.usedPct}%（${humanBytes(memory.cgroup.usedBytes)} / ${humanBytes(memory.cgroup.limitBytes)}）` });
    }

    let diskSev = 'ok';
    if (!disk.ok) {
      diskSev = 'warn';
      alerts.push({ key: 'disk', severity: diskSev, message: `磁盘容量读取失败：${disk.error}` });
    } else if (disk.belowMinFree) {
      diskSev = 'crit';
      alerts.push({ key: 'disk', severity: diskSev, message: `数据盘可用空间 ${humanBytes(disk.availableBytes)} 低于落盘下限 ${humanBytes(disk.minFreeBytes)}（已暂停落盘）` });
    } else {
      diskSev = grade(disk.usedPct, THRESHOLDS.disk);
      if (diskSev !== 'ok') alerts.push({ key: 'disk', severity: diskSev, message: `磁盘使用率 ${disk.usedPct}%（可用 ${humanBytes(disk.availableBytes)}）` });
    }
    disk.severity = diskSev;

    let ledgerSev = 'ok';
    if (disk.ledger && disk.ledger.maxBytes && disk.ledger.bytes > disk.ledger.maxBytes) {
      // the ledger trims itself below the cap; being over it means trimming
      // could not keep up — worth a warning, unlike the normal 90–100% sawtooth
      ledgerSev = 'warn';
      alerts.push({ key: 'ledger', severity: ledgerSev, message: `账本 ${humanBytes(disk.ledger.bytes)} 超过上限 ${humanBytes(disk.ledger.maxBytes)}` });
    }
    disk.ledger.severity = ledgerSev;

    let concSev = 'ok';
    if (concurrency) {
      if (concurrency.level != null && concurrency.level < 1) {
        concSev = concurrency.level <= 0.3 ? 'crit' : 'warn';
        alerts.push({ key: 'concurrency', severity: concSev, message: `内存保护已触发：全局并发降至 ${Math.round(concurrency.level * 100)}%` });
      }
      if (concurrency.budget > 0 && concurrency.inflight >= concurrency.budget) {
        const s = 'warn';
        if (RANK[s] > RANK[concSev]) concSev = s;
        if (!alerts.some((a) => a.key === 'concurrency')) {
          alerts.push({ key: 'concurrency', severity: s, message: `全局在飞并发已达预算 ${concurrency.inflight}/${concurrency.budget}` });
        }
      }
      if (concurrency.edgeState === 'cooling' || concurrency.edgeState === 'probing') {
        const s = 'warn';
        if (RANK[s] > RANK[concSev]) concSev = s;
        const phase = concurrency.edgeState === 'cooling'
          ? `静默冷却 ${Math.ceil((concurrency.edgeCoolRemainingMs || 0) / 1000)}s`
          : '探针探测恢复中';
        alerts.push({
          key: 'edge-breaker',
          severity: s,
          message: `触发边缘错误熔断（${phase}）${concurrency.rpsLimit ? `，恢复后限速 ${concurrency.rpsLimit} RPS` : ''}`,
        });
      }
      concurrency.severity = concSev;
      concurrency.utilizationPct = concurrency.budget > 0 ? pctOf(concurrency.inflight, concurrency.budget) : null;
    }

    let severity = 'ok';
    for (const s of [cpuSev, loadSev, memSev, procSev, cgroupSev, diskSev, ledgerSev, concSev]) severity = worst(severity, s);

    return {
      ts: new Date(now).toISOString(),
      severity,
      alerts,
      host: {
        hostname: host.hostname,
        platform: host.platform,
        release: host.release,
        arch: host.arch,
        node: host.node,
        cores: host.cores,
        uptimeSec: host.uptimeSec,
        processUptimeSec: host.processUptimeSec,
      },
      load: {
        supported: loadAvg != null,
        avg: loadAvg,
        perCore: loadPerCore,
        cores: host.cores,
        severity: loadSev,
      },
      cpu: { ...cpu, severity: cpuSev },
      memory: {
        ...memory,
        severity: memSev,
        cgroupSeverity: cgroupSev,
      },
      disk,
      concurrency,
    };
  }
}

module.exports = { SystemMetrics, THRESHOLDS, humanBytes };
