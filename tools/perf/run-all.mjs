#!/usr/bin/env node
// Full benchmark: build (optional) -> fixture -> [lock] prime caches -> server bench -> browser bench [unlock]
// -> results/<label>-<timestamp>.json (and an optional comparison against a baseline).
//
//   node tools/perf/run-all.mjs --label baseline [--runs 3] [--no-build] [--repo <worktree>]
//        [--visits 10] [--skip-server] [--skip-browser] [--quick] [--channel chrome]
//        [--compare <baseline results or summary json>]
//   (package.json: bun run perf:bench -- --label candidate --no-build)

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { SCRATCH_ROOT, withBenchLock, readJson } from './lib.mjs';
import { DEFAULT_FIXTURE_DIR, generateFixture } from './fixture.mjs';
import { benchServer, prepareApp, primeData } from './bench-server.mjs';
import { benchBrowser } from './bench-browser.mjs';
import { compare, renderMarkdown } from './compare.mjs';

const { values } = parseArgs({
  options: {
    label: { type: 'string', default: 'unlabelled' },
    runs: { type: 'string', default: '3' },
    'server-runs': { type: 'string' },
    visits: { type: 'string', default: '10' },
    'no-build': { type: 'boolean', default: false },
    repo: { type: 'string', default: process.cwd() },
    fixture: { type: 'string', default: DEFAULT_FIXTURE_DIR },
    runtime: { type: 'string', default: 'bun' },
    channel: { type: 'string' },
    modes: { type: 'string', default: 'embed,admin' },
    scenarios: { type: 'string', default: 'embed,map,maps,admin' },
    'skip-server': { type: 'boolean', default: false },
    'skip-browser': { type: 'boolean', default: false },
    quick: { type: 'boolean', default: false },
    compare: { type: 'string' },
    'reuse-server': { type: 'string' },
    out: { type: 'string' }
  }
});

const repoDir = resolve(values.repo);
const log = m => console.error(`${new Date().toISOString().slice(11, 19)} ${m}`);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const tmpDir = join(SCRATCH_ROOT, 'tmp');
mkdirSync(tmpDir, { recursive: true });

if (!values['no-build']) {
  log(`[build] bun run build in ${repoDir}`);
  const logPath = join(SCRATCH_ROOT, 'logs', `build-${values.label}-${stamp}.log`);
  mkdirSync(dirname(logPath), { recursive: true });
  const r = spawnSync('bun', ['run', 'build'], { cwd: repoDir, env: { ...process.env, TMPDIR: tmpDir, NEXT_TELEMETRY_DISABLED: '1' }, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  writeFileSync(logPath, `${r.stdout || ''}${r.stderr || ''}`);
  if (r.status !== 0) {
    log(`[build] failed; see ${logPath}`);
    process.exit(1);
  }
}

const git = (() => {
  const g = args => { try { return execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim(); } catch { return null; } };
  return { commit: g(['rev-parse', 'HEAD']), branch: g(['rev-parse', '--abbrev-ref', 'HEAD']), dirty: Boolean(g(['status', '--porcelain', '--', 'src', 'public', 'next.config.js', 'package.json'])) };
})();

const manifestPath = join(values.fixture, 'manifest.json');
const existing = existsSync(manifestPath) ? readJson(manifestPath) : null;
if (!existing || existing.seed !== 20261207 || existing.scale !== 1) {
  log('[fixture] generating');
  generateFixture({ out: values.fixture });
}

const runs = Number(values.runs);
const result = await withBenchLock(`${values.label}:run-all`, async () => {
  const runDir = join(SCRATCH_ROOT, 'runs', `${values.label}-${stamp}`);
  mkdirSync(runDir, { recursive: true });
  const { appDir, buildId } = prepareApp({ repoDir });
  log(`[app] ${appDir} (build ${buildId})`);
  const primed = await primeData({ appDir, fixtureDataDir: join(values.fixture, 'data'), runDir, runtime: values.runtime, log });
  const out = { tool: 'run-all', label: values.label, startedAt: new Date().toISOString(), git, buildId, priming: primed.info };
  if (values['reuse-server']) {
    // Re-score browser changes without re-measuring the server part (same build only).
    const prev = readJson(resolve(values['reuse-server']));
    if (prev.buildId !== buildId) throw new Error(`--reuse-server build ${prev.buildId} differs from current build ${buildId}`);
    out.server = prev.server;
    out.serverReusedFrom = { label: prev.label, startedAt: prev.startedAt };
  } else if (!values['skip-server']) {
    out.server = await benchServer({
      label: values.label, runs: Number(values['server-runs'] || runs), visits: Number(values.visits), modes: values.modes.split(','), runtime: values.runtime,
      repoDir, fixtureDir: values.fixture, quick: values.quick, primedDataDir: primed.primedDir, primingInfo: primed.info, runDir, log
    });
  }
  if (!values['skip-browser']) {
    out.browser = await benchBrowser({
      label: values.label, runs, scenarios: values.scenarios.split(','), repoDir, fixtureDir: values.fixture, runtime: values.runtime,
      channel: values.channel || null, primedDataDir: primed.primedDir, runDir, log
    });
  }
  rmSync(primed.primedDir, { recursive: true, force: true });
  out.finishedAt = new Date().toISOString();
  out.runDir = runDir;
  return out;
}, { log });

const outPath = values.out || join(SCRATCH_ROOT, 'results', `${values.label}-${stamp}.json`);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(result, null, 2));
log(`[done] ${outPath}`);
if (values.compare) {
  const base = JSON.parse(readFileSync(values.compare, 'utf8'));
  console.log(renderMarkdown(base, result, compare(base, result)));
}
console.log(outPath);
