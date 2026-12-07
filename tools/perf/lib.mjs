// Shared helpers for the performance harness (plain Node ESM, no dependencies).

import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, rmSync, statSync, readdirSync, existsSync, cpSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';

export const SCRATCH_ROOT = process.env.PERF_SCRATCH || '/Volumes/LEXAR-SSD/scratch/2026-12-07-travel-perf';
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const nowMs = () => Number(process.hrtime.bigint() / 1000n) / 1000;

export function percentile(values, p) {
  const arr = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  if (!arr.length) return null;
  const idx = (arr.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return arr[lo] + (arr[hi] - arr[lo]) * (idx - lo);
}
export const median = values => percentile(values, 0.5);
export const round = (v, d = 1) => (v == null || !Number.isFinite(v) ? v : Math.round(v * 10 ** d) / 10 ** d);

/** {min, median, max, n, values} for repeated measurements of one metric. */
export function spread(values) {
  const v = values.filter(x => Number.isFinite(x));
  if (!v.length) return { min: null, median: null, max: null, n: 0, values: [] };
  return { min: Math.min(...v), median: median(v), max: Math.max(...v), n: v.length, values: v };
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export function execFileText(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else resolve(stdout);
    });
  });
}

export function hostInfo() {
  return {
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0]?.model,
    totalMemMB: Math.round(os.totalmem() / 1048576),
    loadavg: os.loadavg().map(v => round(v, 2)),
    node: process.version,
    hostname: 'redacted'
  };
}

// ---------------------------------------------------------------------------------------------
// HTTP client that measures encoded (wire body) and decoded bytes plus timings.

const agents = new Map();
function agentFor(key, maxSockets) {
  if (!agents.has(key)) agents.set(key, new http.Agent({ keepAlive: true, maxSockets }));
  return agents.get(key);
}
export function resetAgents() {
  for (const agent of agents.values()) agent.destroy();
  agents.clear();
}

/**
 * GET `url` (http only). `hostHeader` overrides Host (admin vs public host routing).
 * Resolves {status, ttfbMs, totalMs, encodedBytes, decodedBytes, contentEncoding, cacheControl}.
 */
export function httpGet(url, { hostHeader, acceptEncoding = 'gzip, deflate, br', headers = {}, timeoutMs = 120_000, maxSockets = 6, agentKey = 'default', keepBody = false } = {}) {
  return new Promise(resolve => {
    const u = new URL(url);
    const started = nowMs();
    let ttfb = null;
    const req = http.request({
      host: u.hostname,
      port: u.port,
      path: `${u.pathname}${u.search}`,
      method: 'GET',
      agent: agentFor(agentKey, maxSockets),
      headers: { ...(hostHeader ? { host: hostHeader } : {}), 'accept-encoding': acceptEncoding, accept: '*/*', 'user-agent': 'travel-tracker-perf-harness', ...headers }
    }, res => {
      ttfb = nowMs() - started;
      const encoding = (res.headers['content-encoding'] || '').toLowerCase();
      let encodedBytes = 0;
      let decodedBytes = 0;
      const chunks = [];
      let decoder = null;
      if (encoding === 'gzip') decoder = zlib.createGunzip();
      else if (encoding === 'br') decoder = zlib.createBrotliDecompress();
      else if (encoding === 'deflate') decoder = zlib.createInflate();
      const finish = (error) => resolve({
        status: res.statusCode,
        ttfbMs: ttfb,
        totalMs: nowMs() - started,
        encodedBytes,
        decodedBytes: decoder ? decodedBytes : encodedBytes,
        contentEncoding: encoding || 'identity',
        contentType: res.headers['content-type'] || '',
        cacheControl: res.headers['cache-control'] || '',
        ...(keepBody ? { body: Buffer.concat(chunks).toString('utf8') } : {}),
        ...(error ? { error: String(error.message || error) } : {})
      });
      if (decoder) {
        decoder.on('data', c => { decodedBytes += c.length; if (keepBody) chunks.push(c); });
        decoder.on('error', finish);
        decoder.on('end', () => finish());
        res.on('data', c => { encodedBytes += c.length; });
        res.pipe(decoder);
      } else {
        res.on('data', c => { encodedBytes += c.length; if (keepBody) chunks.push(c); });
        res.on('end', () => finish());
      }
      res.on('error', finish);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', error => resolve({ status: 0, ttfbMs: ttfb, totalMs: nowMs() - started, encodedBytes: 0, decodedBytes: 0, error: String(error.message || error) }));
    req.end();
  });
}

/** Run async tasks with a concurrency limit, preserving result order. */
export async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

// ---------------------------------------------------------------------------------------------
// Process-tree sampler: RSS and cumulative CPU (user+sys) of a root pid and its descendants.

function parsePsTime(text) {
  // macOS: [[dd-]hh:]mm:ss.cc ; Linux procps: [[dd-]hh:]mm:ss
  let days = 0;
  let rest = text.trim();
  if (rest.includes('-')) {
    const [d, r] = rest.split('-');
    days = Number(d);
    rest = r;
  }
  const parts = rest.split(':').map(Number);
  let secs = 0;
  for (const p of parts) secs = secs * 60 + p;
  return days * 86400 + secs;
}

const CLK_TCK = 100;
function linuxProcSnapshot(rootPid) {
  const out = [];
  const visit = pid => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const utime = Number(fields[11]);
      const stime = Number(fields[12]);
      const cutime = Number(fields[13]);
      const cstime = Number(fields[14]);
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const rss = Number((status.match(/VmRSS:\s+(\d+)/) || [0, 0])[1]);
      out.push({ pid, rssKB: rss, cpuSec: (utime + stime + cutime + cstime) / CLK_TCK });
      let children = [];
      try {
        for (const tid of readdirSync(`/proc/${pid}/task`)) {
          const c = readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8').trim();
          if (c) children = children.concat(c.split(/\s+/).map(Number));
        }
      } catch { /* no children file */ }
      for (const child of children) visit(child);
    } catch { /* process gone */ }
  };
  visit(rootPid);
  return out;
}

async function psSnapshot(rootPid) {
  const text = await execFileText('ps', ['-A', '-o', 'pid=,ppid=,rss=,time=']);
  const rows = text.trim().split('\n').map(line => {
    const [pid, ppid, rss, time] = line.trim().split(/\s+/);
    return { pid: Number(pid), ppid: Number(ppid), rssKB: Number(rss), cpuSec: parsePsTime(time) };
  });
  const byParent = new Map();
  for (const r of rows) {
    if (!byParent.has(r.ppid)) byParent.set(r.ppid, []);
    byParent.get(r.ppid).push(r);
  }
  const root = rows.find(r => r.pid === rootPid);
  if (!root) return [];
  const out = [root];
  for (let i = 0; i < out.length; i++) for (const c of byParent.get(out[i].pid) || []) out.push(c);
  return out;
}

export class TreeSampler {
  constructor(rootPid, { intervalMs = 50, origin = nowMs() } = {}) {
    this.rootPid = rootPid;
    this.intervalMs = intervalMs;
    this.origin = origin;
    this.samples = [];
    this.maxCpuByPid = new Map();
    this.running = false;
    this.useProc = process.platform === 'linux' && existsSync(`/proc/${rootPid}/stat`);
  }
  async snapshot() {
    const procs = this.useProc ? linuxProcSnapshot(this.rootPid) : await psSnapshot(this.rootPid);
    for (const p of procs) this.maxCpuByPid.set(p.pid, Math.max(this.maxCpuByPid.get(p.pid) || 0, p.cpuSec));
    let cpu = 0;
    for (const v of this.maxCpuByPid.values()) cpu += v;
    const rssKB = procs.reduce((a, p) => a + p.rssKB, 0);
    const sample = { t: nowMs() - this.origin, rssKB, cpuSec: cpu, procs: procs.length };
    if (procs.length) this.samples.push(sample);
    return sample;
  }
  start() {
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        const t0 = nowMs();
        try { await this.snapshot(); } catch { /* transient ps failure */ }
        const wait = this.intervalMs - (nowMs() - t0);
        if (wait > 0) await sleep(wait);
      }
    })();
  }
  async stop() {
    this.running = false;
    await this.loop;
  }
  last() { return this.samples[this.samples.length - 1]; }
  /**
   * Memory the tree really holds, including pages the OS compressed or swapped out (RSS alone drops
   * under memory pressure): macOS `footprint` (phys_footprint), Linux VmRSS + VmSwap.
   */
  async footprintKB() {
    const procs = this.useProc ? linuxProcSnapshot(this.rootPid) : await psSnapshot(this.rootPid);
    let total = 0;
    for (const p of procs) {
      if (this.useProc) {
        try {
          const status = readFileSync(`/proc/${p.pid}/status`, 'utf8');
          total += Number((status.match(/VmRSS:\s+(\d+)/) || [0, 0])[1]) + Number((status.match(/VmSwap:\s+(\d+)/) || [0, 0])[1]);
        } catch { /* gone */ }
      } else {
        try {
          const text = await execFileText('footprint', ['-p', String(p.pid)]);
          const m = text.match(/Footprint:\s+([\d.]+)\s+(B|KB|MB|GB)/);
          if (m) total += Number(m[1]) * { B: 1 / 1024, KB: 1, MB: 1024, GB: 1048576 }[m[2]];
        } catch { total += p.rssKB; }
      }
    }
    return total;
  }
  cpuAt(t) {
    let best = null;
    for (const s of this.samples) if (s.t <= t) best = s; else break;
    return best ? best.cpuSec : 0;
  }
  peakRssKB(fromT = 0, toT = Infinity) {
    let peak = 0;
    for (const s of this.samples) if (s.t >= fromT && s.t <= toT) peak = Math.max(peak, s.rssKB);
    return peak;
  }
  avgRssKB(fromT, toT) {
    const s = this.samples.filter(x => x.t >= fromT && x.t <= toT);
    return s.length ? s.reduce((a, x) => a + x.rssKB, 0) / s.length : null;
  }
  /** Downsampled series [[tMs, rssMB, cpuSec]] for the results file. */
  series(stepMs = 250) {
    const out = [];
    let nextT = -Infinity;
    for (const s of this.samples) {
      if (s.t >= nextT) {
        out.push([Math.round(s.t), round(s.rssKB / 1024, 1), round(s.cpuSec, 3)]);
        nextT = s.t + stepMs;
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------------------------
// Benchmark lock: one measuring benchmark at a time on this machine.

export async function withBenchLock(label, fn, { lockDir = join(SCRATCH_ROOT, 'bench.lock'), waitMs = 30 * 60_000, staleMs = 45 * 60_000, log = console.error } = {}) {
  const owner = { pid: process.pid, label, since: new Date().toISOString() };
  const deadline = Date.now() + waitMs;
  let announced = false;
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, 'owner.json'), JSON.stringify(owner));
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let holder = null;
      try { holder = JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')); } catch { /* being written */ }
      let ageMs = 0;
      try {
        ageMs = Date.now() - (existsSync(join(lockDir, 'owner.json')) ? statSync(join(lockDir, 'owner.json')) : statSync(lockDir)).mtimeMs;
      } catch { continue; }
      let alive = true;
      if (holder?.pid) {
        try { process.kill(holder.pid, 0); } catch (e) { alive = e.code === 'EPERM'; }
      }
      if (ageMs > staleMs || (holder && !alive)) {
        log(`[lock] removing stale lock (age ${Math.round(ageMs / 1000)} s, holder ${JSON.stringify(holder)})`);
        rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`bench lock busy for more than ${waitMs / 60000} min: ${JSON.stringify(holder)}`);
      if (!announced) {
        log(`[lock] waiting for ${lockDir} held by ${JSON.stringify(holder)}`);
        announced = true;
      }
      await sleep(5000);
    }
  }
  const release = () => {
    try {
      const holder = JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8'));
      if (holder.pid === process.pid) rmSync(lockDir, { recursive: true, force: true });
    } catch { /* already gone */ }
  };
  const onSignal = sig => { release(); process.exit(sig === 'SIGINT' ? 130 : 143); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  // Refresh mtime so long runs are not considered stale.
  const keepAlive = setInterval(() => {
    try { writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ ...owner, heartbeat: new Date().toISOString() })); } catch { /* ignore */ }
  }, 60_000);
  try {
    return await fn();
  } finally {
    clearInterval(keepAlive);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    release();
  }
}

export function copyDir(src, dest) {
  rmSync(dest, { recursive: true, force: true });
  cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}
