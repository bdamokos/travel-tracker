#!/usr/bin/env node
// Server-side benchmark: runs the production standalone build (as the Docker image does) against a
// fresh copy of the synthetic fixture and measures cold start, CPU, memory and request latency/bytes.
//
//   node tools/perf/bench-server.mjs [--label baseline] [--runs 1] [--visits 10] [--modes embed,admin]
//        [--runtime bun|node] [--prefetch on|off] [--cache warm|cold] [--quick]
//        [--docker <image> [--docker-cpus 4] [--docker-memory 8g] [--docker-mount-app]]
//        [--repo <worktree>] [--fixture <dir>] [--out <results.json>] [--no-lock]
//
// Exports prepareApp/prepareData/startServer/buildScenario for bench-browser.mjs and run-all.mjs.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, cpSync, chmodSync, readdirSync, statSync, openSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  SCRATCH_ROOT, TreeSampler, copyDir, execFileText, freePort, hostInfo, httpGet, median, nowMs, percentile, pool,
  readJson, resetAgents, round, sleep, spread, withBenchLock
} from './lib.mjs';
import { generateFixture, DEFAULT_FIXTURE_DIR } from './fixture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHIM_PATH = join(HERE, 'net-shim.mjs');
// 2: adds idle footprint (RSS + compressed/swapped memory).
export const HARNESS_VERSION = 2;
export const ADMIN_HOST = 'localhost';
export const PUBLIC_HOST = '127.0.0.1';

// ---------------------------------------------------------------------------------------------
// Preparation

/** Copies .next/standalone + .next/static + public into a scratch app dir (as the Dockerfile does). */
export function prepareApp({ repoDir, appsRoot = join(SCRATCH_ROOT, 'apps') }) {
  const standalone = join(repoDir, '.next', 'standalone');
  if (!existsSync(join(standalone, 'server.js'))) throw new Error(`No standalone build at ${standalone}; run the build first.`);
  const buildId = readFileSync(join(repoDir, '.next', 'BUILD_ID'), 'utf8').trim();
  const appDir = join(appsRoot, `${basename(repoDir)}-${buildId}`);
  const marker = join(appDir, '.perf-ready');
  if (existsSync(marker) && readFileSync(marker, 'utf8') === buildId) return { appDir, buildId };
  copyDir(standalone, appDir);
  // Never carry a repository data folder into the benchmark app; DATA_DIR points at the fixture.
  rmSync(join(appDir, 'data'), { recursive: true, force: true });
  cpSync(join(repoDir, '.next', 'static'), join(appDir, '.next', 'static'), { recursive: true });
  rmSync(join(appDir, 'public'), { recursive: true, force: true });
  cpSync(join(repoDir, 'public'), join(appDir, 'public'), { recursive: true });
  writeFileSync(marker, buildId);
  return { appDir, buildId };
}

export function prepareData(srcDataDir, destDataDir) {
  copyDir(srcDataDir, destDataDir);
  // Docker runs the app as uid 1001; let it write caches into the bind mount.
  const makeWritable = dir => {
    chmodSync(dir, 0o777);
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      if (statSync(p).isDirectory()) makeWritable(p);
      else chmodSync(p, 0o666);
    }
  };
  makeWritable(destDataDir);
  return destDataDir;
}

function which(cmd) {
  for (const dir of (process.env.PATH || '').split(':')) {
    const p = join(dir, cmd);
    if (existsSync(p)) return p;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Server lifecycle (local process or docker container)

/**
 * Starts one server. Returns {baseUrl, port, rootPid, spawnAt, sampler, logPath, shimLog, stop()}.
 * mode: 'embed' (public container: map preloader on unless prefetch=off) or 'admin' (DISABLE_MAP_PREFETCH).
 */
export async function startServer({ appDir, dataDir, mode = 'embed', runtime = 'bun', prefetch = 'on', runDir, docker = null, sampleMs = 50, latencyMs = 100 }) {
  mkdirSync(runDir, { recursive: true });
  const port = await freePort();
  const logPath = join(runDir, `server-${mode}-${Date.now()}.log`);
  const disablePrefetch = mode === 'admin' || prefetch === 'off';
  if (docker) return startDocker({ appDir, dataDir, mode, port, logPath, disablePrefetch, docker, latencyMs });

  const shimLog = join(runDir, `shim-${mode}-${Date.now()}.jsonl`);
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: join(SCRATCH_ROOT, 'tmp'),
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    PORT: String(port),
    HOSTNAME: '127.0.0.1',
    DATA_DIR: dataDir,
    TRAVEL_TRACKER_DATA_DIR: dataDir,
    ADMIN_DOMAIN: ADMIN_HOST,
    EMBED_DOMAIN: PUBLIC_HOST,
    NEXT_PUBLIC_APP_MODE: mode,
    PERF_SHIM_LOG: shimLog,
    PERF_STUB_LATENCY_MS: String(latencyMs),
    ...(disablePrefetch ? { DISABLE_MAP_PREFETCH: 'true' } : {})
  };
  let cmd;
  let args;
  if (runtime === 'node') {
    cmd = process.execPath;
    args = ['--import', SHIM_PATH, 'server.js'];
  } else {
    cmd = which('bun') || join(process.env.HOME || '', '.bun/bin/bun');
    args = ['--preload', SHIM_PATH, 'server.js'];
  }
  const out = openSync(logPath, 'a');
  const spawnAt = nowMs();
  const child = spawn(cmd, args, { cwd: appDir, env, stdio: ['ignore', out, out] });
  const sampler = new TreeSampler(child.pid, { intervalMs: sampleMs, origin: spawnAt });
  sampler.start();
  let exited = false;
  child.on('exit', () => { exited = true; });
  return {
    kind: 'process',
    runtime,
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    rootPid: child.pid,
    spawnAt,
    sampler,
    logPath,
    shimLog,
    isAlive: () => !exited,
    stop: async () => {
      await sampler.stop();
      if (!exited) {
        child.kill('SIGTERM');
        for (let i = 0; i < 100 && !exited; i++) await sleep(100);
        if (!exited) child.kill('SIGKILL');
      }
    }
  };
}

// Docker: read the container's cgroup from the host when possible (Linux), else `docker exec cat`.
class CgroupSampler {
  constructor(containerId, { intervalMs = 250, origin }) {
    this.id = containerId;
    this.intervalMs = intervalMs;
    this.origin = origin;
    this.samples = [];
    this.hostPath = [
      `/sys/fs/cgroup/system.slice/docker-${containerId}.scope`,
      `/sys/fs/cgroup/docker/${containerId}`
    ].find(p => existsSync(join(p, 'cpu.stat'))) || null;
    this.source = this.hostPath ? `host:${this.hostPath}` : 'docker-exec';
    // `docker exec` runs inside the container's cgroup and costs CPU there: sample it sparingly.
    if (!this.hostPath) this.intervalMs = Math.max(this.intervalMs, 1000);
  }
  async read() {
    let text;
    if (this.hostPath) {
      const f = name => { try { return readFileSync(join(this.hostPath, name), 'utf8'); } catch { return ''; } };
      text = `${f('cpu.stat')}\n__mem ${f('memory.current')}\n__peak ${f('memory.peak')}\n__swap ${f('memory.swap.current')}\n${f('memory.stat')}`;
    } else {
      text = await execFileText('docker', ['exec', this.id, 'sh', '-c',
        'cat /sys/fs/cgroup/cpu.stat; echo "__mem $(cat /sys/fs/cgroup/memory.current)"; echo "__peak $(cat /sys/fs/cgroup/memory.peak 2>/dev/null)"; echo "__swap $(cat /sys/fs/cgroup/memory.swap.current 2>/dev/null)"; cat /sys/fs/cgroup/memory.stat']);
    }
    const get = key => { const m = text.match(new RegExp(`^${key}\\s+(\\d+)`, 'm')); return m ? Number(m[1]) : null; };
    return {
      t: nowMs() - this.origin,
      cpuSec: (get('usage_usec') ?? 0) / 1e6,
      memCurrentKB: (get('__mem') ?? 0) / 1024,
      memPeakKB: (get('__peak') ?? 0) / 1024,
      rssKB: ((get('anon') ?? 0) + (get('kernel') ?? 0)) / 1024,
      swapKB: (get('__swap') ?? 0) / 1024
    };
  }
  start() {
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        const t0 = nowMs();
        try { this.samples.push(await this.read()); } catch { /* container starting/stopping */ }
        const wait = this.intervalMs - (nowMs() - t0);
        if (wait > 0) await sleep(wait);
      }
    })();
  }
  async stop() { this.running = false; await this.loop; }
  last() { return this.samples[this.samples.length - 1]; }
  async snapshot() { const s = await this.read(); this.samples.push(s); return s; }
  cpuAt(t) { let best = null; for (const s of this.samples) if (s.t <= t) best = s; else break; return best ? best.cpuSec : 0; }
  peakRssKB(fromT = 0, toT = Infinity) { let p = 0; for (const s of this.samples) if (s.t >= fromT && s.t <= toT) p = Math.max(p, s.rssKB); return p; }
  avgRssKB(fromT, toT) { const s = this.samples.filter(x => x.t >= fromT && x.t <= toT); return s.length ? s.reduce((a, x) => a + x.rssKB, 0) / s.length : null; }
  async footprintKB() { const s = await this.read(); return s.rssKB + s.swapKB; }
  cgroupPeakKB() { return this.samples.reduce((a, s) => Math.max(a, s.memPeakKB || s.memCurrentKB || 0), 0); }
  series(stepMs = 250) {
    const out = []; let nextT = -Infinity;
    for (const s of this.samples) if (s.t >= nextT) { out.push([Math.round(s.t), round(s.rssKB / 1024, 1), round(s.cpuSec, 3), round(s.memCurrentKB / 1024, 1)]); nextT = s.t + stepMs; }
    return out;
  }
}

async function startDocker({ appDir, dataDir, mode, port, logPath, disablePrefetch, docker, latencyMs }) {
  const name = `travel-perf-${mode}-${process.pid}-${Date.now()}`;
  const args = ['create', '--name', name, '-p', `127.0.0.1:${port}:3000`,
    '-v', `${dataDir}:/app/data`, '-v', `${HERE}:/perf:ro`,
    '-e', 'NODE_ENV=production', '-e', 'NEXT_TELEMETRY_DISABLED=1', '-e', 'PORT=3000', '-e', 'HOSTNAME=0.0.0.0',
    '-e', `ADMIN_DOMAIN=${ADMIN_HOST}`, '-e', `EMBED_DOMAIN=${PUBLIC_HOST}`, '-e', `NEXT_PUBLIC_APP_MODE=${mode}`,
    '-e', 'PERF_SHIM_LOG=/app/data/.perf-shim.jsonl', '-e', `PERF_STUB_LATENCY_MS=${latencyMs}`,
    ...(disablePrefetch ? ['-e', 'DISABLE_MAP_PREFETCH=true'] : []),
    ...(docker.cpus ? ['--cpus', String(docker.cpus)] : []),
    ...(docker.memory ? ['--memory', String(docker.memory)] : []),
    ...(docker.mountApp ? ['-v', `${appDir}:/app-src:ro`, '-w', '/app-src'] : []),
    '--entrypoint', 'bun', docker.image, '--preload', '/perf/net-shim.mjs', 'server.js'];
  await execFileText('docker', args);
  const id = (await execFileText('docker', ['inspect', '-f', '{{.Id}}', name])).trim();
  const spawnAt = nowMs();
  await execFileText('docker', ['start', name]);
  const sampler = new CgroupSampler(id, { intervalMs: 250, origin: spawnAt });
  sampler.start();
  return {
    kind: 'docker',
    runtime: 'bun (docker)',
    container: name,
    cgroupSource: sampler.source,
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    spawnAt,
    sampler,
    logPath,
    shimLog: join(dataDir, '.perf-shim.jsonl'),
    isAlive: () => true,
    stop: async () => {
      await sampler.stop();
      try { writeFileSync(logPath, await execFileText('docker', ['logs', name]).catch(e => `${e.stdout || ''}${e.stderr || ''}`)); } catch { /* ignore */ }
      // On Linux the image's user (nextjs, uid 1001) owns what it created in the bind-mounted data
      // dir, so the host user could not delete it afterwards. Open it up from inside before removal.
      await execFileText('docker', ['exec', name, 'chmod', '-R', 'a+rwX', '/app/data']).catch(() =>
        execFileText('docker', ['run', '--rm', '--user', '0', '--entrypoint', 'chmod', '-v', `${dataDir}:/app/data`, docker.image, '-R', 'a+rwX', '/app/data']).catch(() => {}));
      await execFileText('docker', ['rm', '-f', name]).catch(() => {});
    }
  };
}

export function readShimLog(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

function shimSummary(entries) {
  const byHost = {};
  let stub = 0;
  let blocked = 0;
  for (const e of entries) {
    if (e.kind === 'loaded') continue;
    byHost[e.host] = (byHost[e.host] || 0) + 1;
    if (e.kind === 'stub') stub++;
    if (e.kind === 'blocked') blocked++;
  }
  return { loaded: entries.some(e => e.kind === 'loaded'), stubbedCalls: stub, blockedCalls: blocked, byHost };
}

export async function waitForHealth(server, timeoutMs = 120_000) {
  const deadline = nowMs() + timeoutMs;
  while (nowMs() < deadline) {
    if (!server.isAlive()) throw new Error(`server exited during startup; see ${server.logPath}`);
    const r = await httpGet(`${server.baseUrl}/api/health`, { timeoutMs: 2000, agentKey: `health-${server.port}`, maxSockets: 1 });
    if (r.status === 200) return nowMs() - server.spawnAt;
    await sleep(25);
  }
  throw new Error(`server not healthy after ${timeoutMs} ms; see ${server.logPath}`);
}

/**
 * Waits until background work has finished: no upstream (stubbed) call for `quietMs` and tree CPU
 * below `cpuIdleFrac` of one core over the last 3 s. Returns ms since spawn when settled.
 */
async function waitForSettle(server, { quietMs = 10_000, cpuIdleFrac = 0.03, timeoutMs = 300_000 } = {}) {
  const started = nowMs();
  for (;;) {
    await sleep(500);
    const entries = readShimLog(server.shimLog).filter(e => e.kind !== 'loaded');
    const lastUpstream = entries.length ? entries[entries.length - 1].t : 0;
    const sinceUpstream = Date.now() - lastUpstream;
    const t = nowMs() - server.spawnAt;
    const cpuRate = (server.sampler.cpuAt(t) - server.sampler.cpuAt(t - 3000)) / 3;
    if (sinceUpstream >= quietMs && t > 3500 && cpuRate < cpuIdleFrac) return t;
    if (nowMs() - started > timeoutMs) return t;
  }
}

// ---------------------------------------------------------------------------------------------
// Scenario definition: what a visitor's browser requests from the origin.

export function buildScenario(manifest, mode) {
  const id = manifest.bigTripId;
  if (mode === 'admin') {
    // Requests the trip editor page itself makes on load (bench-browser wire log, cold load);
    // service-worker offline warm-up traffic is excluded (it happens once per browser session).
    return [
      { name: 'adminEditorHtml', path: `/admin/edit/${id}?section=routes`, host: ADMIN_HOST, phase: 'html' },
      { name: 'adminCheck', path: '/api/admin-check', host: ADMIN_HOST, phase: 'api' },
      { name: 'travelDataAdmin', path: `/api/travel-data?id=${id}`, host: ADMIN_HOST, phase: 'api' },
      { name: 'costTrackingAdmin', path: `/api/cost-tracking?id=${id}`, host: ADMIN_HOST, phase: 'api' },
      { name: 'expenseLinks', path: `/api/travel-data/${id}/expense-links`, host: ADMIN_HOST, phase: 'api' }
    ];
  }
  const today = new Date().toISOString().slice(0, 10);
  const markers = manifest.publicMarkers || [];
  const key = v => Number(Number(v.toFixed(4)).toFixed(4)).toFixed(4);
  const points = [...new Set(markers.map(m => `${key(m.coordinates[0])},${key(m.coordinates[1])}`))];
  const mapApis = [
    { name: 'weatherBatch', path: `/api/weather/batch?${new URLSearchParams({ date: today, points: points.join(';') })}`, phase: 'api' },
    ...markers.map(m => {
      const params = new URLSearchParams({ lat: String(m.coordinates[0]), lon: String(m.coordinates[1]) });
      if (m.wikipediaRef) params.set('wikipediaRef', m.wikipediaRef);
      return { name: 'wikipedia', path: `/api/wikipedia/${encodeURIComponent(m.name.trim())}?${params}`, phase: 'api' };
    })
  ];
  return [
    { name: 'embedHtml', path: `/embed/${id}`, host: PUBLIC_HOST, phase: 'html', group: 'embed' },
    ...mapApis.map(r => ({ ...r, host: PUBLIC_HOST, group: 'embed' })),
    { name: 'mapHtml', path: `/map/${id}`, host: PUBLIC_HOST, phase: 'html', group: 'map' },
    ...mapApis.map(r => ({ ...r, host: PUBLIC_HOST, group: 'map' })),
    { name: 'mapsHtml', path: '/maps', host: PUBLIC_HOST, phase: 'html', group: 'maps' }
  ];
}

async function runVisit(server, scenario, concurrency) {
  const results = [];
  const groups = [...new Set(scenario.map(r => r.group || 'all'))];
  for (const g of groups) {
    const items = scenario.filter(r => (r.group || 'all') === g);
    const html = items.filter(r => r.phase === 'html');
    const apis = items.filter(r => r.phase !== 'html');
    for (const r of html) results.push({ ...r, ...(await httpGet(`${server.baseUrl}${r.path}`, { hostHeader: `${r.host}:${server.port}`, agentKey: `visit-${server.port}`, maxSockets: concurrency })) });
    const apiResults = await pool(apis, concurrency, r => httpGet(`${server.baseUrl}${r.path}`, { hostHeader: `${r.host}:${server.port}`, agentKey: `visit-${server.port}`, maxSockets: concurrency }));
    apis.forEach((r, i) => results.push({ ...r, ...apiResults[i] }));
  }
  return results;
}

function summarizeRequests(all) {
  const byName = {};
  for (const r of all) {
    const b = (byName[r.name] ||= { count: 0, statuses: {}, totalMs: [], ttfbMs: [], encodedBytes: 0, decodedBytes: 0, contentEncoding: new Set(), cacheControl: new Set() });
    b.count++;
    b.statuses[r.status] = (b.statuses[r.status] || 0) + 1;
    b.totalMs.push(r.totalMs);
    if (r.ttfbMs != null) b.ttfbMs.push(r.ttfbMs);
    b.encodedBytes += r.encodedBytes;
    b.decodedBytes += r.decodedBytes;
    b.contentEncoding.add(r.contentEncoding);
    if (r.cacheControl) b.cacheControl.add(r.cacheControl);
  }
  const out = {};
  for (const [name, b] of Object.entries(byName)) {
    out[name] = {
      count: b.count,
      statuses: b.statuses,
      p50Ms: round(percentile(b.totalMs, 0.5)),
      p95Ms: round(percentile(b.totalMs, 0.95)),
      maxMs: round(Math.max(...b.totalMs)),
      ttfbP50Ms: round(percentile(b.ttfbMs, 0.5)),
      encodedBytesPerRequest: Math.round(b.encodedBytes / b.count),
      decodedBytesPerRequest: Math.round(b.decodedBytes / b.count),
      contentEncoding: [...b.contentEncoding].join(','),
      cacheControl: [...b.cacheControl].join(' | ')
    };
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// One measured server lifecycle

/** Median of three footprint readings 1 s apart (MB). */
async function footprintMB(server) {
  const vals = [];
  for (let i = 0; i < 3; i++) {
    try { vals.push(await server.sampler.footprintKB()); } catch { /* ignore */ }
    if (i < 2) await sleep(1000);
  }
  return vals.length ? median(vals) / 1024 : null;
}

async function measureOnce({ appDir, baseDataDir, manifest, mode, cfg, runDir, runIndex, log }) {
  const dataDir = prepareData(baseDataDir, join(runDir, `data-${mode}-${runIndex}`));
  const server = await startServer({ appDir, dataDir, mode, runtime: cfg.runtime, prefetch: cfg.prefetch, runDir, docker: cfg.docker, latencyMs: cfg.stubLatencyMs });
  const result = { mode, runIndex };
  try {
    const healthMs = await waitForHealth(server);
    const cpuAtReady = (await server.sampler.snapshot()).cpuSec;
    const firstPath = mode === 'admin' ? `/admin/edit/${manifest.bigTripId}?section=routes` : `/embed/${manifest.bigTripId}`;
    const firstHost = mode === 'admin' ? ADMIN_HOST : PUBLIC_HOST;
    const first = await httpGet(`${server.baseUrl}${firstPath}`, { hostHeader: `${firstHost}:${server.port}`, agentKey: `first-${server.port}` });
    const firstPageMs = nowMs() - server.spawnAt;
    log(`[${mode}#${runIndex}] healthy ${round(healthMs)} ms, first page ${first.status} at ${round(firstPageMs)} ms`);
    const settledAt = await waitForSettle(server, cfg.settle);
    const startupSample = await server.sampler.snapshot();
    result.coldStart = {
      healthMs: round(healthMs),
      firstPageMs: round(firstPageMs),
      firstPageRequestMs: round(first.totalMs),
      firstPageStatus: first.status,
      firstPagePath: firstPath
    };
    result.startup = {
      settledMs: round(settledAt),
      cpuSec: round(startupSample.cpuSec, 3),
      cpuAtReadySec: round(cpuAtReady, 3),
      peakRssMB: round(server.sampler.peakRssKB(0, settledAt) / 1024),
      ...(server.sampler.cgroupPeakKB ? { cgroupPeakMB: round(server.sampler.cgroupPeakKB() / 1024) } : {}),
      upstream: shimSummary(readShimLog(server.shimLog))
    };
    log(`[${mode}#${runIndex}] settled at ${round(settledAt / 1000)} s, startup CPU ${round(startupSample.cpuSec, 2)} s, peak RSS ${result.startup.peakRssMB} MB`);

    // Idle after startup.
    await sleep(cfg.idleSettleMs);
    const tIdle0 = nowMs() - server.spawnAt;
    result.idle = { rssAfterStartupMB: round(server.sampler.avgRssKB(tIdle0 - 5000, tIdle0) / 1024), footprintAfterStartupMB: round(await footprintMB(server)) };
    const cpuIdle0 = (await server.sampler.snapshot()).cpuSec;
    await sleep(cfg.idleCpuWindowMs);
    const cpuIdle1 = (await server.sampler.snapshot()).cpuSec;
    result.idle.cpuSecPerMin = round((cpuIdle1 - cpuIdle0) * 60_000 / cfg.idleCpuWindowMs, 3);
    result.idle.windowMs = cfg.idleCpuWindowMs;

    // Traffic scenario.
    const scenario = buildScenario(manifest, mode);
    const upstreamBefore = readShimLog(server.shimLog).length;
    const tS0 = nowMs() - server.spawnAt;
    const cpuS0 = (await server.sampler.snapshot()).cpuSec;
    const all = [];
    for (let v = 0; v < cfg.visits; v++) all.push(...await runVisit(server, scenario, cfg.concurrency));
    const tS1 = nowMs() - server.spawnAt;
    const cpuS1 = (await server.sampler.snapshot()).cpuSec;
    const failures = all.filter(r => r.status !== 200);
    result.scenario = {
      visits: cfg.visits,
      requestsPerVisit: scenario.length,
      wallMs: round(tS1 - tS0),
      cpuSec: round(cpuS1 - cpuS0, 3),
      peakRssMB: round(server.sampler.peakRssKB(tS0, tS1) / 1024),
      encodedBytes: all.reduce((a, r) => a + r.encodedBytes, 0),
      decodedBytes: all.reduce((a, r) => a + r.decodedBytes, 0),
      non200: failures.length,
      non200Sample: failures.slice(0, 5).map(r => ({ name: r.name, status: r.status, error: r.error })),
      upstreamCalls: readShimLog(server.shimLog).length - upstreamBefore,
      requests: summarizeRequests(all)
    };
    log(`[${mode}#${runIndex}] scenario ${cfg.visits} visits: ${round(tS1 - tS0)} ms wall, CPU ${round(cpuS1 - cpuS0, 2)} s, ${failures.length} non-200`);

    await sleep(cfg.idleSettleMs);
    const tIdle2 = nowMs() - server.spawnAt;
    result.idle.rssAfterTrafficMB = round(server.sampler.avgRssKB(tIdle2 - 5000, tIdle2) / 1024);
    result.idle.footprintAfterTrafficMB = round(await footprintMB(server));
    result.peakRssMB = round(server.sampler.peakRssKB() / 1024);
    result.rssSeries = server.sampler.series(cfg.seriesStepMs);
    result.server = { kind: server.kind, runtime: server.runtime, ...(server.cgroupSource ? { cgroupSource: server.cgroupSource } : {}), sampler: server.sampler.useProc ? '/proc' : (server.kind === 'docker' ? 'cgroup' : 'ps') };
  } finally {
    await server.stop();
    resetAgents();
    result.upstreamTotal = shimSummary(readShimLog(server.shimLog));
    if (!cfg.keepData) rmSync(dataDir, { recursive: true, force: true });
  }
  return result;
}

/** Starts the embed server once on the fixture so weather/Wikipedia caches exist, then returns the primed data dir. */
export async function primeData({ appDir, fixtureDataDir, runDir, runtime = 'bun', docker = null, log = console.error, latencyMs = 100 }) {
  const primedDir = join(runDir, 'primed-data');
  const dataDir = prepareData(fixtureDataDir, join(runDir, 'priming-data'));
  const server = await startServer({ appDir, dataDir, mode: 'embed', runtime, prefetch: 'on', runDir, docker, latencyMs });
  let info;
  try {
    const healthMs = await waitForHealth(server);
    const settledAt = await waitForSettle(server, { quietMs: 10_000, timeoutMs: 600_000 });
    info = { healthMs: round(healthMs), settledMs: round(settledAt), cpuSec: round(server.sampler.last()?.cpuSec, 3), peakRssMB: round(server.sampler.peakRssKB() / 1024), upstream: shimSummary(readShimLog(server.shimLog)) };
    log(`[prime] cold-cache startup settled after ${round(settledAt / 1000)} s, ${info.upstream.stubbedCalls} upstream calls, CPU ${info.cpuSec} s, peak ${info.peakRssMB} MB`);
  } finally {
    await server.stop();
    resetAgents();
  }
  rmSync(join(dataDir, '.perf-shim.jsonl'), { force: true });
  copyDir(dataDir, primedDir);
  rmSync(dataDir, { recursive: true, force: true });
  return { primedDir, info };
}

function aggregateRuns(runs) {
  // Median (with min/max) of each numeric leaf across runs; non-numeric leaves from the first run.
  const agg = (vals) => {
    const first = vals[0];
    if (typeof first === 'number') return spread(vals);
    if (first && typeof first === 'object' && !Array.isArray(first)) {
      const out = {};
      for (const k of Object.keys(first)) out[k] = agg(vals.map(v => v?.[k]));
      return out;
    }
    return first;
  };
  const stripped = runs.map(({ rssSeries, ...rest }) => rest);
  return agg(stripped);
}

export async function benchServer(opts) {
  const cfg = {
    label: 'unlabelled', runs: 1, visits: 10, modes: ['embed', 'admin'], runtime: 'bun', prefetch: 'on', cache: 'warm',
    concurrency: 6, idleSettleMs: 30_000, idleCpuWindowMs: 60_000, seriesStepMs: 250, stubLatencyMs: 100,
    settle: { quietMs: 10_000, cpuIdleFrac: 0.03, timeoutMs: 300_000 }, docker: null, keepData: false,
    repoDir: process.cwd(), fixtureDir: DEFAULT_FIXTURE_DIR, ...opts
  };
  if (cfg.quick) Object.assign(cfg, { idleSettleMs: 5_000, idleCpuWindowMs: 10_000, visits: Math.min(cfg.visits, 2), settle: { ...cfg.settle, quietMs: 5_000 } });
  const log = cfg.log || (m => console.error(m));
  if (!existsSync(join(cfg.fixtureDir, 'manifest.json'))) generateFixture({ out: cfg.fixtureDir });
  const manifest = readJson(join(cfg.fixtureDir, 'manifest.json'));
  const runDir = cfg.runDir || join(SCRATCH_ROOT, 'runs', `${cfg.label}-server-${Date.now()}`);
  mkdirSync(runDir, { recursive: true });
  const docker = cfg.docker;
  const { appDir, buildId } = docker && !docker.mountApp ? { appDir: null, buildId: `image:${docker.image}` } : prepareApp({ repoDir: cfg.repoDir });

  const startedAt = new Date().toISOString();
  const hostBefore = hostInfo();
  let baseDataDir = join(cfg.fixtureDir, 'data');
  let priming = null;
  if (cfg.cache === 'warm') {
    const primed = cfg.primedDataDir ? { primedDir: cfg.primedDataDir, info: cfg.primingInfo } : await primeData({ appDir, fixtureDataDir: baseDataDir, runDir, runtime: cfg.runtime, docker, log, latencyMs: cfg.stubLatencyMs });
    baseDataDir = primed.primedDir;
    priming = primed.info;
  }
  const modes = {};
  for (const mode of cfg.modes) {
    const runs = [];
    for (let i = 0; i < cfg.runs; i++) runs.push(await measureOnce({ appDir, baseDataDir, manifest, mode, cfg, runDir, runIndex: i, log }));
    modes[mode] = { runs, summary: aggregateRuns(runs) };
  }
  return {
    tool: 'bench-server',
    harnessVersion: HARNESS_VERSION,
    label: cfg.label,
    startedAt,
    finishedAt: new Date().toISOString(),
    buildId,
    host: { before: hostBefore, after: hostInfo() },
    config: {
      runs: cfg.runs, visits: cfg.visits, modes: cfg.modes, runtime: docker ? 'docker' : cfg.runtime, prefetch: cfg.prefetch, cache: cfg.cache,
      concurrency: cfg.concurrency, idleSettleMs: cfg.idleSettleMs, idleCpuWindowMs: cfg.idleCpuWindowMs, stubLatencyMs: cfg.stubLatencyMs,
      settle: cfg.settle, quick: Boolean(cfg.quick), docker: docker ? { image: docker.image, cpus: docker.cpus ?? null, memory: docker.memory ?? null, mountApp: Boolean(docker.mountApp) } : null,
      fixture: { version: manifest.fixtureVersion, seed: manifest.seed, scale: manifest.scale, bigTripPrettyBytes: manifest.bytes.bigTripPretty }
    },
    priming,
    modes,
    runDir
  };
}

// ---------------------------------------------------------------------------------------------
// CLI

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { values } = parseArgs({
    options: {
      label: { type: 'string', default: 'unlabelled' },
      runs: { type: 'string', default: '1' },
      visits: { type: 'string', default: '10' },
      modes: { type: 'string', default: 'embed,admin' },
      runtime: { type: 'string', default: 'bun' },
      prefetch: { type: 'string', default: 'on' },
      cache: { type: 'string', default: 'warm' },
      quick: { type: 'boolean', default: false },
      docker: { type: 'string' },
      'docker-cpus': { type: 'string' },
      'docker-memory': { type: 'string' },
      'docker-mount-app': { type: 'boolean', default: false },
      repo: { type: 'string', default: process.cwd() },
      fixture: { type: 'string', default: DEFAULT_FIXTURE_DIR },
      out: { type: 'string' },
      'no-lock': { type: 'boolean', default: false },
      'keep-data': { type: 'boolean', default: false },
      'stub-latency': { type: 'string', default: '100' }
    }
  });
  const opts = {
    label: values.label,
    runs: Number(values.runs),
    visits: Number(values.visits),
    modes: values.modes.split(',').map(s => s.trim()).filter(Boolean),
    runtime: values.runtime,
    prefetch: values.prefetch,
    cache: values.cache,
    quick: values.quick,
    repoDir: resolve(values.repo),
    fixtureDir: resolve(values.fixture),
    keepData: values['keep-data'],
    stubLatencyMs: Number(values['stub-latency']),
    docker: values.docker ? { image: values.docker, cpus: values['docker-cpus'], memory: values['docker-memory'], mountApp: values['docker-mount-app'] } : null
  };
  const run = () => benchServer(opts);
  const result = values['no-lock'] ? await run() : await withBenchLock(`${values.label}:bench-server`, run);
  const out = values.out || join(SCRATCH_ROOT, 'results', `${values.label}-server-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2));
  console.log(out);
}
