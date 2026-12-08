#!/usr/bin/env node
// Compare two benchmark result sets and score the three goal dimensions.
//
//   node tools/perf/compare.mjs <baseline.json> <candidate.json> [--target 0.4] [--browser-loads cold,warm]
//   node tools/perf/compare.mjs --summarize <results.json> [--out summary.json]
//
// Inputs are run-all.mjs results (or summaries made with --summarize, e.g. tools/perf/baselines/*.json).
// Scores are geometric means of candidate/baseline ratios of medians; improvement = 1 - score.
//   Pi      = scenario CPU-s, startup CPU-s, peak RSS, idle RSS (after traffic), cold start ms (spawn ->
//             first full page), per server mode (embed, admin).
//   Browser = LCP, ready (map ready / route list ready / list ready), TBT+1 ms, per scenario and load.
//   Data    = wire bytes (all origin traffic incl. service worker) for cold and warm loads per scenario.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const DIMENSIONS = ['pi', 'browser', 'data'];

function spreadOf(value) {
  if (value && typeof value === 'object' && 'median' in value) return { min: value.min, median: value.median, max: value.max, n: value.n ?? value.values?.length ?? 1 };
  if (typeof value === 'number') return { min: value, median: value, max: value, n: 1 };
  return null;
}

/** Flattens a run-all result (or an existing summary) into {key: {dimension, scored, unit, label, min, median, max, n}}. */
export function extractMetrics(result, { browserLoads = ['cold', 'warm'] } = {}) {
  if (result.tool === 'perf-summary') return result.metrics;
  const metrics = {};
  const add = (key, dimension, scored, unit, label, value, offset = 0) => {
    const s = spreadOf(value);
    if (!s || s.median == null) return;
    metrics[key] = { dimension, scored, unit, label, offset, ...s };
  };
  const server = result.server;
  if (server?.modes) {
    for (const [mode, data] of Object.entries(server.modes)) {
      const s = data.summary;
      add(`pi.${mode}.scenarioCpuSec`, 'pi', true, 's', `${mode}: scenario CPU (${server.config.visits} visits)`, s.scenario?.cpuSec);
      add(`pi.${mode}.startupCpuSec`, 'pi', true, 's', `${mode}: startup CPU (spawn to settled)`, s.startup?.cpuSec);
      add(`pi.${mode}.peakRssMB`, 'pi', true, 'MB', `${mode}: peak RSS`, s.peakRssMB);
      add(`pi.${mode}.idleRssMB`, 'pi', true, 'MB', `${mode}: idle RSS after traffic`, s.idle?.rssAfterTrafficMB);
      add(`pi.${mode}.idleFootprintMB`, 'pi', true, 'MB', `${mode}: idle footprint after traffic (RSS + swapped/compressed)`, s.idle?.footprintAfterTrafficMB);
      add(`pi.${mode}.coldStartMs`, 'pi', true, 'ms', `${mode}: cold start to first full page`, s.coldStart?.firstPageMs);
      add(`pi.${mode}.healthMs`, 'pi', false, 'ms', `${mode}: spawn to /api/health 200`, s.coldStart?.healthMs);
      add(`pi.${mode}.idleRssAfterStartupMB`, 'pi', false, 'MB', `${mode}: idle RSS after startup`, s.idle?.rssAfterStartupMB);
      add(`pi.${mode}.idleCpuSecPerMin`, 'pi', false, 's/min', `${mode}: idle CPU per minute`, s.idle?.cpuSecPerMin);
      add(`pi.${mode}.startupPeakRssMB`, 'pi', false, 'MB', `${mode}: startup peak RSS`, s.startup?.peakRssMB);
      add(`data.server.${mode}.scenarioEncodedBytes`, 'data', false, 'B', `${mode}: server scenario bytes sent (encoded)`, s.scenario?.encodedBytes);
      for (const [name, req] of Object.entries(s.scenario?.requests || {})) {
        add(`pi.${mode}.req.${name}.p50Ms`, 'pi', false, 'ms', `${mode}: ${name} p50`, req.p50Ms);
        add(`pi.${mode}.req.${name}.p95Ms`, 'pi', false, 'ms', `${mode}: ${name} p95`, req.p95Ms);
        add(`data.server.${mode}.req.${name}.encodedBytes`, 'data', false, 'B', `${mode}: ${name} encoded bytes/request`, req.encodedBytesPerRequest);
      }
    }
  }
  const browser = result.browser;
  if (browser?.scenarios) {
    for (const [name, sc] of Object.entries(browser.scenarios)) {
      for (const load of ['cold', 'warm']) {
        const l = sc[load];
        if (!l) continue;
        const scoredBrowser = browserLoads.includes(load);
        add(`browser.${name}.${load}.lcpMs`, 'browser', scoredBrowser, 'ms', `${name} ${load}: LCP`, l.lcpMs);
        add(`browser.${name}.${load}.readyMs`, 'browser', scoredBrowser, 'ms', `${name} ${load}: ready`, l.readyMs);
        add(`browser.${name}.${load}.tbtMs`, 'browser', scoredBrowser, 'ms', `${name} ${load}: TBT (+1 in score)`, l.tbtMs, 1);
        add(`browser.${name}.${load}.fcpMs`, 'browser', false, 'ms', `${name} ${load}: FCP`, l.fcpMs);
        add(`browser.${name}.${load}.jsHeapUsedMB`, 'browser', false, 'MB', `${name} ${load}: JS heap after ready`, l.jsHeapUsedMB);
        add(`browser.${name}.${load}.adminToggleMs`, 'browser', false, 'ms', `${name} ${load}: first route toggle`, l.adminToggleMs);
        add(`data.${name}.${load}.wireDownBytes`, 'data', true, 'B', `${name} ${load}: bytes to browser (wire, until 5 s quiet)`, l.wireDownBytes, 1);
        add(`data.${name}.${load}.wireDownBytesAtSettle`, 'data', false, 'B', `${name} ${load}: bytes to browser at settle`, l.wireDownBytesAtSettle);
        add(`data.${name}.${load}.wireRequests`, 'data', false, '', `${name} ${load}: requests (wire)`, l.wireRequests);
        if (l.timeouts != null || l.brokenPages != null) {
          add(`browser.${name}.${load}.failedLoads`, 'browser', false, '', `${name} ${load}: failed loads (timeouts + broken pages)`, (l.timeouts || 0) + (l.brokenPages || 0));
        }
        add(`data.${name}.${load}.pageFirstPartyEncodedBytes`, 'data', false, 'B', `${name} ${load}: page first-party encoded bytes (CDP)`, l.pageFirstPartyEncodedBytes);
      }
    }
  }
  return metrics;
}

export function summarize(result) {
  const meta = {
    label: result.label,
    createdAt: result.finishedAt || result.startedAt,
    git: result.git,
    harnessVersion: result.server?.harnessVersion,
    browserHarnessVersion: result.browser?.harnessVersion,
    serverReusedFrom: result.serverReusedFrom,
    serverConfig: result.server?.config,
    browserConfig: result.browser?.config,
    browserVersion: result.browser?.browserVersion,
    host: { server: result.server?.host, browser: result.browser?.host }
  };
  return { tool: 'perf-summary', meta, metrics: extractMetrics(result) };
}

const geomean = arr => Math.exp(arr.reduce((a, v) => a + Math.log(v), 0) / arr.length);
const fmt = (v, unit) => {
  if (v == null) return 'n/a';
  if (unit === 'B') return v >= 1048576 ? `${(v / 1048576).toFixed(2)} MiB` : v >= 1024 ? `${(v / 1024).toFixed(1)} KiB` : `${Math.round(v)} B`;
  return `${Math.abs(v) >= 100 ? Math.round(v) : Number(v.toFixed(2))}${unit && unit !== 'B' ? ` ${unit}` : ''}`;
};
const fmtSpread = (m) => (m.n > 1 ? `${fmt(m.median, m.unit)} (${fmt(m.min, m.unit)}–${fmt(m.max, m.unit)})` : fmt(m.median, m.unit));

export function compare(baseRes, candRes, { target = 0.4, browserLoads = ['cold', 'warm'], showAll = false } = {}) {
  const base = extractMetrics(baseRes, { browserLoads });
  const cand = extractMetrics(candRes, { browserLoads });
  const rows = [];
  const ratios = { pi: [], browser: [], data: [] };
  // Idle memory: score the footprint when both sides have it (harness >= 2), otherwise RSS.
  for (const key of Object.keys(base)) {
    const m = key.match(/^pi\.(\w+)\.idleFootprintMB$/);
    if (!m) continue;
    const rssKey = `pi.${m[1]}.idleRssMB`;
    if (cand[key] && base[rssKey]) base[rssKey] = { ...base[rssKey], scored: false };
    else base[key] = { ...base[key], scored: false };
  }
  for (const [key, b] of Object.entries(base)) {
    const c = cand[key];
    if (!c) continue;
    const off = b.offset || 0;
    const ratio = (c.median + off) / (b.median + off);
    const change = c.median - b.median;
    const noise = Math.max((b.max ?? b.median) - (b.min ?? b.median), (c.max ?? c.median) - (c.min ?? c.median));
    const negligible = Math.abs(ratio - 1) < 0.01;
    const noisy = !negligible && (b.n > 1 || c.n > 1) && noise >= Math.abs(change);
    const scored = b.scored && (b.dimension !== 'browser' || browserLoads.some(l => key.includes(`.${l}.`)));
    if (scored && Number.isFinite(ratio) && ratio > 0) ratios[b.dimension].push(ratio);
    rows.push({ key, dimension: b.dimension, scored, label: b.label, b, c, ratio, pct: (ratio - 1) * 100, noisy, negligible });
  }
  // A candidate page that times out or breaks where the baseline did not would otherwise "win" on
  // fewer bytes and less work; such failures fail the browser and data dimensions outright.
  const failures = Object.entries(cand)
    .filter(([key]) => key.endsWith('.failedLoads'))
    .filter(([key, c]) => c.max > (base[key]?.max ?? 0))
    .map(([key, c]) => `${key.replace(/^browser\./, '').replace(/\.failedLoads$/, '')} (${c.max} vs ${base[key]?.max ?? 0})`);
  const scores = {};
  for (const d of DIMENSIONS) {
    if (!ratios[d].length) continue;
    const score = geomean(ratios[d]);
    const failed = failures.length > 0 && d !== 'pi';
    scores[d] = { score, improvement: 1 - score, n: ratios[d].length, pass: !failed && 1 - score >= target, ...(failed ? { failures } : {}) };
  }
  return { rows, scores, target, failures, missing: Object.keys(base).filter(k => !cand[k] && base[k].scored) };
}

function envNotes(res, name) {
  const notes = [];
  const sh = res.server?.host || res.meta?.host?.server;
  const bh = res.browser?.host || res.meta?.host?.browser;
  if (sh?.before) notes.push(`${name} server bench load avg ${sh.before.loadavg?.join('/')} -> ${sh.after?.loadavg?.join('/')} on ${sh.before.cpus} CPUs (${sh.before.platform}/${sh.before.arch})`);
  if (bh?.before) notes.push(`${name} browser bench load avg ${bh.before.loadavg?.join('/')} -> ${bh.after?.loadavg?.join('/')}`);
  return notes;
}

export function renderMarkdown(baseRes, candRes, result, { showAll = false } = {}) {
  const lines = [];
  const bl = baseRes.label || baseRes.meta?.label;
  const cl = candRes.label || candRes.meta?.label;
  lines.push(`## Performance comparison: ${bl} -> ${cl}`, '');
  lines.push(`Target: >= ${(result.target * 100).toFixed(0)}% improvement per dimension (score = geometric mean of candidate/baseline medians).`, '');
  lines.push('| Dimension | Score | Improvement | Metrics | Result |', '|---|---|---|---|---|');
  for (const d of DIMENSIONS) {
    const s = result.scores[d];
    if (!s) { lines.push(`| ${d} | n/a | n/a | 0 | n/a |`); continue; }
    lines.push(`| ${d} | ${s.score.toFixed(3)} | ${(s.improvement * 100).toFixed(1)}% | ${s.n} | ${s.pass ? 'PASS' : 'FAIL'} |`);
  }
  lines.push('');
  for (const d of DIMENSIONS) {
    const rows = result.rows.filter(r => r.dimension === d && (showAll || r.scored));
    if (!rows.length) continue;
    lines.push(`### ${d}${showAll ? '' : ' (scored metrics; --all shows diagnostics)'}`, '');
    lines.push('| Metric | Baseline median (min–max) | Candidate median (min–max) | Change | Note |', '|---|---|---|---|---|');
    for (const r of rows) {
      const note = [r.scored ? '' : 'info', r.noisy ? 'NOISY: run-to-run range >= change' : '', r.negligible ? 'no change (<1%)' : ''].filter(Boolean).join('; ');
      lines.push(`| ${r.label} | ${fmtSpread(r.b)} | ${fmtSpread(r.c)} | ${r.pct >= 0 ? '+' : ''}${r.pct.toFixed(1)}% | ${note} |`);
    }
    lines.push('');
  }
  if (result.failures?.length) lines.push(`FAIL: candidate loads failed more often than the baseline: ${result.failures.join(', ')}`, '');
  if (result.missing.length) lines.push(`Missing in candidate (not scored): ${result.missing.join(', ')}`, '');
  const notes = [...envNotes(baseRes, 'baseline'), ...envNotes(candRes, 'candidate')];
  const bh = baseRes.server?.harnessVersion ?? baseRes.meta?.harnessVersion;
  const ch = candRes.server?.harnessVersion ?? candRes.meta?.harnessVersion;
  if (bh != null && ch != null && bh !== ch) notes.push(`WARNING: server harness versions differ (${bh} vs ${ch})`);
  const bbh = baseRes.browser?.harnessVersion ?? baseRes.meta?.browserHarnessVersion;
  const cbh = candRes.browser?.harnessVersion ?? candRes.meta?.browserHarnessVersion;
  if (bbh != null && cbh != null && bbh !== cbh) notes.push(`WARNING: browser harness versions differ (${bbh} vs ${cbh}); browser and data scores are not comparable`);
  const bf = JSON.stringify(baseRes.server?.config?.fixture ?? baseRes.meta?.serverConfig?.fixture);
  const cf = JSON.stringify(candRes.server?.config?.fixture ?? candRes.meta?.serverConfig?.fixture);
  if (bf && cf && bf !== cf) notes.push(`WARNING: fixtures differ (${bf} vs ${cf})`);
  if (notes.length) lines.push('Environment:', ...notes.map(n => `- ${n}`), '');
  return lines.join('\n');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      target: { type: 'string', default: '0.4' },
      'browser-loads': { type: 'string', default: 'cold,warm' },
      summarize: { type: 'string' },
      out: { type: 'string' },
      all: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false }
    }
  });
  if (values.summarize) {
    const summary = summarize(JSON.parse(readFileSync(values.summarize, 'utf8')));
    const text = JSON.stringify(summary, null, 2);
    if (values.out) writeFileSync(values.out, `${text}\n`); else console.log(text);
  } else {
    if (positionals.length !== 2) {
      console.error('usage: compare.mjs <baseline.json> <candidate.json> [--target 0.4] [--all] [--json]');
      process.exit(2);
    }
    const [b, c] = positionals.map(p => JSON.parse(readFileSync(p, 'utf8')));
    const result = compare(b, c, { target: Number(values.target), browserLoads: values['browser-loads'].split(',') });
    if (values.json) console.log(JSON.stringify({ scores: result.scores, rows: result.rows.map(({ b: _b, c: _c, ...r }) => r) }, null, 2));
    else console.log(renderMarkdown(b, c, result, { showAll: values.all }));
    process.exit(Object.values(result.scores).every(s => s.pass) ? 0 : 1);
  }
}
