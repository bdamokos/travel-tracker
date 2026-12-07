#!/usr/bin/env node
// Browser benchmark: Playwright Chromium (headless) against the production build, with CPU
// throttling (CDP) and network shaping (a local byte-counting proxy that every browser request,
// including service-worker requests, passes through).
//
//   node tools/perf/bench-browser.mjs [--label baseline] [--runs 3] [--scenarios embed,map,maps,admin]
//        [--cpu-throttle 4] [--down-mbps 20] [--up-mbps 5] [--rtt 40] [--url http://127.0.0.1:3000]
//        [--repo <worktree>] [--fixture <dir>] [--out <results.json>] [--no-lock]
//
// Without --url it starts its own embed + admin servers through bench-server.mjs (warm caches).

import { mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { SCRATCH_ROOT, hostInfo, httpGet, median, nowMs, readJson, round, sleep, spread, withBenchLock, resetAgents } from './lib.mjs';
import { DEFAULT_FIXTURE_DIR, generateFixture } from './fixture.mjs';
import { ADMIN_HOST, PUBLIC_HOST, prepareApp, prepareData, primeData, startServer, waitForHealth } from './bench-server.mjs';

if (!process.env.PLAYWRIGHT_BROWSERS_PATH && existsSync(join(SCRATCH_ROOT, 'ms-playwright'))) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(SCRATCH_ROOT, 'ms-playwright');
}

// 2: data metric counts until the wire is quiet for 5 s after settling (was: bytes at settle).
export const BROWSER_HARNESS_VERSION = 2;

// ---------------------------------------------------------------------------------------------
// Shaping + counting TCP proxy

export async function createShapingProxy({ targetHost = '127.0.0.1', targetPort, downMbps = 20, upMbps = 5, rttMs = 40 }) {
  const downPerMs = (downMbps * 1e6) / 8 / 1000;
  const upPerMs = (upMbps * 1e6) / 8 / 1000;
  const half = rttMs / 2;
  let downFree = 0;
  let upFree = 0;
  const stats = { downBytes: 0, upBytes: 0, connections: 0, requests: [], lastActivity: nowMs(), openConnections: 0 };
  const sockets = new Set();

  const makeQueue = sink => {
    const queue = [];
    let flushing = false;
    let endAfter = false;
    const flush = async () => {
      flushing = true;
      while (queue.length) {
        const wait = queue[0].at - nowMs();
        if (wait > 0) await sleep(wait);
        const { buf } = queue.shift();
        if (!sink.destroyed) sink.write(buf);
      }
      flushing = false;
      if (endAfter && !sink.destroyed) sink.end();
    };
    return {
      push(at, buf) { queue.push({ at, buf }); if (!flushing) flush(); },
      end() { endAfter = true; if (!flushing && !queue.length && !sink.destroyed) sink.end(); }
    };
  };

  const REQ_RE = /(?:^|\r\n\r\n)(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\S+) HTTP\/1\.[01]\r\n/g;
  const server = net.createServer(client => {
    stats.connections++;
    stats.openConnections++;
    sockets.add(client);
    const upstream = net.connect(targetPort, targetHost);
    sockets.add(upstream);
    const toClient = makeQueue(client);
    const toUpstream = makeQueue(upstream);
    // TCP handshake costs one round trip before the first request bytes can travel.
    let first = true;
    client.on('data', buf => {
      stats.upBytes += buf.length;
      stats.lastActivity = nowMs();
      const text = buf.toString('latin1', 0, Math.min(buf.length, 8192));
      for (const m of text.matchAll(REQ_RE)) stats.requests.push({ t: nowMs(), method: m[1], path: m[2] });
      const now = nowMs();
      upFree = Math.max(upFree, now) + buf.length / upPerMs;
      toUpstream.push(upFree + half + (first ? rttMs : 0), buf);
      first = false;
    });
    upstream.on('data', buf => {
      stats.downBytes += buf.length;
      stats.lastActivity = nowMs();
      const now = nowMs();
      downFree = Math.max(downFree, now) + buf.length / downPerMs;
      toClient.push(downFree + half, buf);
    });
    client.on('end', () => toUpstream.end());
    upstream.on('end', () => toClient.end());
    const kill = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('error', kill);
    upstream.on('error', kill);
    client.on('close', () => { stats.openConnections--; sockets.delete(client); });
    upstream.on('close', () => sockets.delete(upstream));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    stats,
    reset() { stats.downBytes = 0; stats.upBytes = 0; stats.requests = []; stats.connections = 0; },
    close: () => new Promise(r => { for (const s of sockets) s.destroy(); server.close(() => r()); })
  };
}

// ---------------------------------------------------------------------------------------------
// In-page instrumentation

const INIT_SCRIPT = ({ expectedSegments, expectedRoutes, kind }) => {
  const perf = { lcp: null, longtasks: [], readyAt: null, readyDetail: null, layoutShift: 0 };
  Object.defineProperty(window, '__perf', { value: perf, configurable: true });
  try {
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) perf.lcp = e.renderTime || e.loadTime || e.startTime;
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch { /* unsupported */ }
  try {
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) perf.longtasks.push([e.startTime, e.duration]);
    }).observe({ type: 'longtask', buffered: true });
  } catch { /* unsupported */ }
  try {
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) if (!e.hadRecentInput) perf.layoutShift += e.value;
    }).observe({ type: 'layout-shift', buffered: true });
  } catch { /* unsupported */ }
  const check = () => {
    if (perf.readyAt != null) return;
    if (kind === 'map') {
      const container = document.querySelector('.leaflet-container');
      if (!container) return;
      const markers = document.querySelectorAll('.leaflet-marker-icon').length;
      const paths = document.querySelectorAll('.leaflet-overlay-pane path').length;
      const canvas = document.querySelector('.leaflet-overlay-pane canvas');
      perf.lastDetail = { markers, paths, canvas: Boolean(canvas) };
      if (markers >= 1 && (paths >= expectedSegments || canvas)) {
        perf.readyAt = performance.now();
        perf.readyDetail = { markers, paths, canvas: Boolean(canvas) };
      }
    } else if (kind === 'admin') {
      const toggles = document.querySelectorAll('button[aria-controls^="route-panel-"]').length;
      perf.lastDetail = { toggles };
      if (toggles >= expectedRoutes) {
        perf.readyAt = performance.now();
        perf.readyDetail = { toggles };
      }
    } else if (kind === 'list') {
      if (document.readyState === 'complete' && document.querySelector('main, h1, a[href^="/map/"]')) {
        perf.readyAt = performance.now();
        perf.readyDetail = { links: document.querySelectorAll('a[href^="/map/"], a[href^="/embed/"]').length };
      }
    }
  };
  const timer = setInterval(() => { check(); if (perf.readyAt != null) clearInterval(timer); }, 25);
};

export const SCENARIOS = {
  embed: { host: 'public', path: m => `/embed/${m.bigTripId}`, kind: 'map', server: 'embed' },
  map: { host: 'public', path: m => `/map/${m.bigTripId}`, kind: 'map', server: 'embed' },
  maps: { host: 'public', path: () => '/maps', kind: 'list', server: 'embed' },
  admin: { host: 'admin', path: m => `/admin/edit/${m.bigTripId}?section=routes`, kind: 'admin', server: 'admin' }
};

// Settled = ready condition met, no in-flight page request and no proxy traffic for `quietMs`.
// A page that is blank (no visible text) for `blankMs` after its load event is reported as broken
// instead of waiting for the full timeout (current /embed: hydration error #418 empties the body).
async function waitSettled(page, proxy, { quietMs = 500, timeoutMs = 180_000, blankMs = 15_000, inflight }) {
  const t0 = nowMs();
  let blankSince = null;
  for (;;) {
    const state = await page.evaluate(() => ({
      ready: window.__perf?.readyAt ?? null,
      blank: document.readyState === 'complete' && Boolean(document.body) && document.body.innerText.trim().length === 0
    })).catch(() => ({ ready: null, blank: false }));
    const quietFor = nowMs() - proxy.stats.lastActivity;
    // CDP sometimes never reports completion for requests answered by the service worker; a request
    // still "in flight" after 5 s with a quiet wire is treated as finished (and listed in results).
    const pending = [...inflight.values()].filter(r => nowMs() - r.t < 5000);
    if (state.ready != null && quietFor >= quietMs && pending.length === 0) {
      return { timedOut: false, brokenPage: false, waitedMs: nowMs() - t0, stuckRequests: [...inflight.values()].map(r => r.url).slice(0, 10) };
    }
    if (state.ready == null && state.blank) {
      blankSince ??= nowMs();
      if (nowMs() - blankSince >= blankMs && quietFor >= quietMs) return { timedOut: true, brokenPage: true, waitedMs: nowMs() - t0 };
    } else blankSince = null;
    if (nowMs() - t0 > timeoutMs) return { timedOut: true, brokenPage: false, waitedMs: nowMs() - t0, quietFor, stuckRequests: [...inflight.values()].map(r => r.url).slice(0, 10) };
    await sleep(100);
  }
}

async function loadOnce({ page, cdp, url, proxy, scenario, cfg }) {
  const resources = {};
  const typeById = new Map();
  const inflight = new Map();
  let requestCount = 0;
  const onReq = e => { requestCount++; inflight.set(e.requestId, { t: nowMs(), url: e.request.url.slice(0, 160) }); };
  const onResp = e => { typeById.set(e.requestId, { type: e.type, url: e.response.url, fromSW: e.response.fromServiceWorker, fromCache: e.response.fromDiskCache }); };
  const onFinished = e => {
    inflight.delete(e.requestId);
    const info = typeById.get(e.requestId) || { type: 'Other', url: '' };
    const origin = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(info.url) ? 'firstParty' : 'thirdParty';
    const key = `${origin}:${info.type}`;
    const r = (resources[key] ||= { count: 0, encodedBytes: 0 });
    r.count++;
    r.encodedBytes += e.encodedDataLength;
  };
  const onFailed = e => { inflight.delete(e.requestId); };
  cdp.on('Network.requestWillBeSent', onReq);
  cdp.on('Network.responseReceived', onResp);
  cdp.on('Network.loadingFinished', onFinished);
  cdp.on('Network.loadingFailed', onFailed);
  const pageErrors = [];
  const onPageError = error => pageErrors.push(String(error.message || error).slice(0, 200));
  page.on('pageerror', onPageError);
  const consoleErrors = [];
  const onConsole = msg => { if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 200)); };
  page.on('console', onConsole);

  // Let the previous navigation's traffic drain before resetting counters.
  for (let i = 0; i < 50 && nowMs() - proxy.stats.lastActivity < 300; i++) await sleep(100);
  proxy.reset();
  const navStart = nowMs();
  let navError = null;
  try {
    await page.goto(url, { waitUntil: 'commit', timeout: 180_000 });
  } catch (error) {
    navError = String(error.message || error).slice(0, 300);
  }
  const settle = await waitSettled(page, proxy, { inflight, timeoutMs: cfg.timeoutMs });
  const wallMs = nowMs() - navStart;
  let interaction = null;
  if (scenario.kind === 'admin' && !settle.timedOut) {
    interaction = await page.evaluate(async () => {
      const btn = document.querySelector('button[aria-controls^="route-panel-"]');
      if (!btn) return null;
      const t0 = performance.now();
      btn.click();
      return await new Promise(resolve => {
        const poll = () => {
          if (btn.getAttribute('aria-expanded') === 'true') {
            requestAnimationFrame(() => resolve({ toggleMs: performance.now() - t0 }));
          } else if (performance.now() - t0 > 30000) resolve({ toggleMs: null });
          else setTimeout(poll, 5);
        };
        poll();
      });
    }).catch(() => null);
  }
  const m = await page.evaluate(() => {
    const p = window.__perf || {};
    const nav = performance.getEntriesByType('navigation')[0];
    const fcp = performance.getEntriesByName('first-contentful-paint')[0];
    return {
      fcp: fcp ? fcp.startTime : null,
      lcp: p.lcp,
      readyAt: p.readyAt,
      readyDetail: p.readyDetail || (p.lastDetail ? { notReady: p.lastDetail } : null),
      longtasks: p.longtasks || [],
      cls: p.layoutShift,
      responseStart: nav?.responseStart ?? null,
      responseEnd: nav?.responseEnd ?? null,
      domContentLoaded: nav?.domContentLoadedEventEnd ?? null,
      load: nav?.loadEventEnd ?? null,
      transferSize: nav?.transferSize ?? null,
      swControlled: Boolean(navigator.serviceWorker?.controller)
    };
  }).catch(error => ({ error: String(error) }));
  await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
  const heap = await cdp.send('Runtime.getHeapUsage').catch(() => null);
  // Bytes at "settled" depend on when background traffic (service-worker install and offline
  // warm-up) happens to pause; the data metric therefore keeps counting until the wire has been
  // quiet for `drainQuietMs` (max `drainMaxMs`), i.e. every byte the visit causes.
  const atSettle = { downBytes: proxy.stats.downBytes, requests: proxy.stats.requests.length };
  const drainStart = nowMs();
  while (nowMs() - proxy.stats.lastActivity < cfg.drainQuietMs && nowMs() - drainStart < cfg.drainMaxMs) await sleep(100);
  const drainTimedOut = nowMs() - proxy.stats.lastActivity < cfg.drainQuietMs;

  cdp.off('Network.requestWillBeSent', onReq);
  cdp.off('Network.responseReceived', onResp);
  cdp.off('Network.loadingFinished', onFinished);
  cdp.off('Network.loadingFailed', onFailed);
  page.off('console', onConsole);
  page.off('pageerror', onPageError);

  const fcp = m.fcp ?? 0;
  const until = m.readyAt ?? Infinity;
  let tbt = 0;
  let longTaskMs = 0;
  for (const [start, dur] of m.longtasks || []) {
    longTaskMs += dur;
    if (start + dur > fcp && start < until) tbt += Math.max(0, dur - 50);
  }
  const firstPartyBytes = Object.entries(resources).filter(([k]) => k.startsWith('firstParty')).reduce((a, [, v]) => a + v.encodedBytes, 0);
  return {
    url: url.replace(/^http:\/\/[^/]+/, ''),
    navError,
    timedOut: settle.timedOut,
    brokenPage: settle.brokenPage,
    settle: { waitedMs: round(settle.waitedMs), quietForMs: round(settle.quietFor), stuckRequests: settle.stuckRequests || [] },
    pageErrors: pageErrors.slice(0, 5),
    wallMs: round(wallMs),
    fcpMs: round(m.fcp),
    lcpMs: round(m.lcp),
    readyMs: round(m.readyAt),
    readyDetail: m.readyDetail,
    tbtMs: round(tbt),
    longTaskMs: round(longTaskMs),
    longTasks: (m.longtasks || []).length,
    cls: round(m.cls, 4),
    ttfbMs: round(m.responseStart),
    documentResponseEndMs: round(m.responseEnd),
    domContentLoadedMs: round(m.domContentLoaded),
    loadMs: round(m.load),
    jsHeapUsedMB: heap ? round(heap.usedSize / 1048576, 2) : null,
    swControlled: m.swControlled,
    adminToggleMs: interaction ? round(interaction.toggleMs) : null,
    wire: {
      downBytes: proxy.stats.downBytes,
      upBytes: proxy.stats.upBytes,
      connections: proxy.stats.connections,
      requests: proxy.stats.requests.length,
      downBytesAtSettle: atSettle.downBytes,
      requestsAtSettle: atSettle.requests,
      drainMs: round(nowMs() - drainStart),
      drainTimedOut
    },
    wireRequests: proxy.stats.requests.map(r => `${r.method} ${r.path.length > 160 ? `${r.path.slice(0, 160)}…` : r.path}`),
    page: { requests: requestCount, firstPartyEncodedBytes: firstPartyBytes, byType: resources },
    consoleErrors: consoleErrors.slice(0, 10)
  };
}

async function runScenario({ browser, name, scenario, manifest, proxies, cfg, log }) {
  const proxy = proxies[scenario.server];
  const host = scenario.host === 'admin' ? ADMIN_HOST : PUBLIC_HOST;
  const url = `http://${host}:${proxy.port}${scenario.path(manifest)}`;
  const context = await browser.newContext({ viewport: { width: 1350, height: 940 }, serviceWorkers: 'allow' });
  await context.addInitScript(INIT_SCRIPT, { expectedSegments: manifest.expected.leafRouteSegments, expectedRoutes: manifest.expected.routes, kind: scenario.kind });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: false });
  if (cfg.cpuThrottle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: cfg.cpuThrottle });
  const cold = await loadOnce({ page, cdp, url, proxy, scenario, cfg });
  const warm = await loadOnce({ page, cdp, url, proxy, scenario, cfg });
  await context.close();
  log(`[browser] ${name}: cold ready ${cold.readyMs} ms (LCP ${cold.lcpMs}, TBT ${cold.tbtMs}, ${round(cold.wire.downBytes / 1048576, 2)} MB), warm ready ${warm.readyMs} ms (${round(warm.wire.downBytes / 1048576, 2)} MB)${cold.timedOut || warm.timedOut ? ' TIMEOUT' : ''}`);
  return { cold, warm };
}

const NUMERIC_KEYS = ['wallMs', 'fcpMs', 'lcpMs', 'readyMs', 'tbtMs', 'longTaskMs', 'longTasks', 'cls', 'ttfbMs', 'documentResponseEndMs', 'domContentLoadedMs', 'loadMs', 'jsHeapUsedMB', 'adminToggleMs'];

function summarizeLoads(loads) {
  const out = {};
  for (const k of NUMERIC_KEYS) out[k] = spread(loads.map(l => l[k]));
  out.wireDownBytes = spread(loads.map(l => l.wire.downBytes));
  out.wireUpBytes = spread(loads.map(l => l.wire.upBytes));
  out.wireRequests = spread(loads.map(l => l.wire.requests));
  out.wireDownBytesAtSettle = spread(loads.map(l => l.wire.downBytesAtSettle));
  out.drainTimeouts = loads.filter(l => l.wire.drainTimedOut).length;
  out.pageRequests = spread(loads.map(l => l.page.requests));
  out.pageFirstPartyEncodedBytes = spread(loads.map(l => l.page.firstPartyEncodedBytes));
  out.timeouts = loads.filter(l => l.timedOut).length;
  out.brokenPages = loads.filter(l => l.brokenPage).length;
  return out;
}

export async function benchBrowser(opts) {
  const cfg = {
    label: 'unlabelled', runs: 3, scenarios: ['embed', 'map', 'maps', 'admin'], cpuThrottle: 4, downMbps: 20, upMbps: 5, rttMs: 40,
    timeoutMs: 180_000, drainQuietMs: 5000, drainMaxMs: 90_000, repoDir: process.cwd(), fixtureDir: DEFAULT_FIXTURE_DIR, url: null, runtime: 'bun', stubLatencyMs: 100, ...opts
  };
  const log = cfg.log || (m => console.error(m));
  const { chromium } = await import('playwright');
  if (!existsSync(join(cfg.fixtureDir, 'manifest.json'))) generateFixture({ out: cfg.fixtureDir });
  const manifest = readJson(join(cfg.fixtureDir, 'manifest.json'));
  const runDir = cfg.runDir || join(SCRATCH_ROOT, 'runs', `${cfg.label}-browser-${Date.now()}`);
  mkdirSync(runDir, { recursive: true });

  const servers = {};
  const targets = {};
  let buildId = null;
  const needed = [...new Set(cfg.scenarios.map(s => SCENARIOS[s].server))];
  if (cfg.url) {
    const u = new URL(cfg.url);
    for (const s of needed) targets[s] = { port: Number(u.port || 80) };
  } else {
    const app = prepareApp({ repoDir: cfg.repoDir });
    buildId = app.buildId;
    let dataSrc = join(cfg.fixtureDir, 'data');
    if (cfg.primedDataDir) dataSrc = cfg.primedDataDir;
    else dataSrc = (await primeData({ appDir: app.appDir, fixtureDataDir: dataSrc, runDir, runtime: cfg.runtime, log, latencyMs: cfg.stubLatencyMs })).primedDir;
    for (const s of needed) {
      const dataDir = prepareData(dataSrc, join(runDir, `browser-data-${s}`));
      servers[s] = await startServer({ appDir: app.appDir, dataDir, mode: s, runtime: cfg.runtime, runDir, latencyMs: cfg.stubLatencyMs, sampleMs: 1000 });
      await waitForHealth(servers[s]);
      targets[s] = { port: servers[s].port };
    }
  }
  const proxies = {};
  for (const s of needed) proxies[s] = await createShapingProxy({ targetPort: targets[s].port, downMbps: cfg.downMbps, upMbps: cfg.upMbps, rttMs: cfg.rttMs });

  const launchOptions = {
    headless: true,
    // Resolve every host except loopback to NOTFOUND: no request can leave the machine (OSM tiles,
    // Wikipedia thumbnails and other third-party assets fail fast and identically for every build).
    args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1', '--disable-background-networking', '--disable-component-update', '--no-first-run']
  };
  let browser;
  let channel = cfg.channel || 'bundled';
  try {
    browser = await chromium.launch({ ...launchOptions, ...(cfg.channel ? { channel: cfg.channel } : {}) });
  } catch (error) {
    if (cfg.channel) throw error;
    log(`[browser] bundled Chromium unavailable (${String(error.message).split('\n')[0]}); falling back to channel=chrome`);
    channel = 'chrome';
    browser = await chromium.launch({ ...launchOptions, channel });
  }
  const result = {
    tool: 'bench-browser', harnessVersion: BROWSER_HARNESS_VERSION, label: cfg.label, startedAt: new Date().toISOString(), buildId,
    browserVersion: browser.version(),
    browserChannel: channel,
    host: { before: hostInfo() },
    config: { runs: cfg.runs, scenarios: cfg.scenarios, drainQuietMs: cfg.drainQuietMs, drainMaxMs: cfg.drainMaxMs, cpuThrottle: cfg.cpuThrottle, downMbps: cfg.downMbps, upMbps: cfg.upMbps, rttMs: cfg.rttMs, url: cfg.url, runtime: cfg.runtime, fixture: { version: manifest.fixtureVersion, seed: manifest.seed, scale: manifest.scale } },
    scenarios: {}
  };
  try {
    // Server-side warm-up so the first measured load does not pay one-off render/compile costs.
    for (const name of cfg.scenarios) {
      const sc = SCENARIOS[name];
      const host = sc.host === 'admin' ? ADMIN_HOST : PUBLIC_HOST;
      await httpGet(`http://127.0.0.1:${targets[sc.server].port}${sc.path(manifest)}`, { hostHeader: `${host}:${targets[sc.server].port}`, agentKey: 'browser-warmup' });
    }
    resetAgents();
    const raw = Object.fromEntries(cfg.scenarios.map(n => [n, []]));
    for (let r = 0; r < cfg.runs; r++) {
      for (const name of cfg.scenarios) {
        raw[name].push(await runScenario({ browser, name, scenario: SCENARIOS[name], manifest, proxies, cfg, log }));
      }
    }
    for (const name of cfg.scenarios) {
      result.scenarios[name] = {
        kind: SCENARIOS[name].kind,
        cold: summarizeLoads(raw[name].map(x => x.cold)),
        warm: summarizeLoads(raw[name].map(x => x.warm)),
        runs: raw[name]
      };
    }
  } finally {
    await browser.close();
    for (const p of Object.values(proxies)) await p.close();
    for (const s of Object.values(servers)) await s.stop();
    if (!cfg.keepData) for (const s of Object.keys(servers)) rmSync(join(runDir, `browser-data-${s}`), { recursive: true, force: true });
  }
  result.host.after = hostInfo();
  result.finishedAt = new Date().toISOString();
  result.runDir = runDir;
  return result;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { values } = parseArgs({
    options: {
      label: { type: 'string', default: 'unlabelled' },
      runs: { type: 'string', default: '3' },
      scenarios: { type: 'string', default: 'embed,map,maps,admin' },
      'cpu-throttle': { type: 'string', default: '4' },
      'down-mbps': { type: 'string', default: '20' },
      'up-mbps': { type: 'string', default: '5' },
      rtt: { type: 'string', default: '40' },
      url: { type: 'string' },
      runtime: { type: 'string', default: 'bun' },
      channel: { type: 'string' },
      timeout: { type: 'string', default: '180000' },
      repo: { type: 'string', default: process.cwd() },
      fixture: { type: 'string', default: DEFAULT_FIXTURE_DIR },
      out: { type: 'string' },
      'primed-data': { type: 'string' },
      'no-lock': { type: 'boolean', default: false }
    }
  });
  const opts = {
    label: values.label, runs: Number(values.runs), scenarios: values.scenarios.split(',').filter(Boolean),
    cpuThrottle: Number(values['cpu-throttle']), downMbps: Number(values['down-mbps']), upMbps: Number(values['up-mbps']), rttMs: Number(values.rtt),
    url: values.url || null, runtime: values.runtime, repoDir: resolve(values.repo), fixtureDir: resolve(values.fixture),
    primedDataDir: values['primed-data'] ? resolve(values['primed-data']) : null,
    channel: values.channel || null,
    timeoutMs: Number(values.timeout)
  };
  const run = () => benchBrowser(opts);
  const result = values['no-lock'] ? await run() : await withBenchLock(`${values.label}:bench-browser`, run);
  const out = values.out || join(SCRATCH_ROOT, 'results', `${values.label}-browser-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2));
  console.log(out);
}
