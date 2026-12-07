// Network shim preloaded into the benchmarked server (`bun --preload` / `node --import`).
//
// The app hardcodes its upstream endpoints (Open-Meteo, Wikipedia/Wikidata, OSRM, Overpass,
// Nominatim, Instagram, YNAB), so the harness cannot point them elsewhere through configuration.
// This shim keeps benchmarks offline and deterministic:
//   - loopback requests pass through untouched;
//   - Open-Meteo and Wikipedia/Wikidata are answered in-process with synthetic but well-formed
//     payloads after PERF_STUB_LATENCY_MS (default 100 ms), so the app's real parsing, caching and
//     pacing code still runs;
//   - every other host fails fast like an offline network (fetch rejects, http(s).request errors).
// Each upstream attempt is appended as one JSON line to PERF_SHIM_LOG (if set), so the harness can
// count upstream calls and detect when background warm-up has finished.

import { appendFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const LOG_PATH = process.env.PERF_SHIM_LOG || '';
const LATENCY_MS = Number(process.env.PERF_STUB_LATENCY_MS ?? 100);
const OPEN_METEO_HOSTS = new Set(['api.open-meteo.com', 'historical-forecast-api.open-meteo.com', 'archive-api.open-meteo.com']);
const WIKI_HOSTS = new Set(['en.wikipedia.org', 'www.wikidata.org']);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0']);

function log(entry) {
  if (!LOG_PATH) return;
  try {
    appendFileSync(LOG_PATH, `${JSON.stringify({ t: Date.now(), ...entry })}\n`);
  } catch {
    // Logging must never break the server.
  }
}

function hash(...parts) {
  let h = 2166136261;
  const text = parts.join('|');
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967295;
}

const DAY_MS = 86_400_000;
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
const parseDay = v => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? Date.parse(`${v}T00:00:00.000Z`) : NaN);
const WEATHER_CODES = [0, 1, 2, 3, 45, 51, 61, 63, 71, 80, 95];

function dailyValue(variable, lat, lon, day) {
  const r = hash(variable, lat.toFixed(4), lon.toFixed(4), day);
  const base = 25 - Math.abs(lat) * 0.4;
  switch (variable) {
    case 'temperature_2m_max': return Number((base + 4 + r * 6).toFixed(1));
    case 'temperature_2m_min': return Number((base - 6 + r * 4).toFixed(1));
    case 'temperature_2m_mean': return Number((base + r * 3).toFixed(1));
    case 'precipitation_sum': return Number((r < 0.6 ? 0 : r * 20).toFixed(1));
    case 'precipitation_probability_mean':
    case 'precipitation_probability_max': return Math.round(r * 100);
    case 'windspeed_10m_max':
    case 'wind_speed_10m_max': return Number((5 + r * 30).toFixed(1));
    case 'winddirection_10m_dominant':
    case 'wind_direction_10m_dominant': return Math.round(r * 359);
    case 'weathercode':
    case 'weather_code': return WEATHER_CODES[Math.floor(r * WEATHER_CODES.length) % WEATHER_CODES.length];
    case 'cloudcover_mean':
    case 'cloud_cover_mean':
    case 'relative_humidity_2m_mean': return Math.round(r * 100);
    default: return Number((r * 100).toFixed(1));
  }
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function openMeteo(url) {
  const sp = url.searchParams;
  const lats = (sp.get('latitude') ?? '').split(',').filter(Boolean).map(Number);
  const lons = (sp.get('longitude') ?? '').split(',').filter(Boolean).map(Number);
  if (!lats.length || lats.length !== lons.length || [...lats, ...lons].some(n => !Number.isFinite(n))) {
    return json({ error: true, reason: 'Invalid latitude/longitude' }, 400);
  }
  const variables = (sp.get('daily') ?? '').split(',').filter(Boolean);
  const today = parseDay(isoDay(Date.now()));
  let start;
  let end;
  if (sp.get('start_date') || sp.get('end_date')) {
    start = parseDay(sp.get('start_date'));
    end = parseDay(sp.get('end_date'));
  } else {
    const pastDays = Number(sp.get('past_days') ?? 0);
    start = today - pastDays * DAY_MS;
    end = today + (Number(sp.get('forecast_days') ?? 7) - 1) * DAY_MS;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return json({ error: true, reason: 'Invalid start_date/end_date' }, 400);
  }
  const days = Math.round((end - start) / DAY_MS) + 1;
  const time = Array.from({ length: days }, (_, i) => isoDay(start + i * DAY_MS));
  const bodies = lats.map((lat, i) => {
    const lon = lons[i];
    const daily = { time };
    for (const v of variables) daily[v] = time.map(day => dailyValue(v, lat, lon, day));
    return {
      latitude: lat,
      longitude: lon,
      generationtime_ms: 0.1,
      utc_offset_seconds: 0,
      timezone: sp.get('timezone') ?? 'GMT',
      timezone_abbreviation: 'GMT',
      elevation: 100,
      daily_units: Object.fromEntries([['time', 'iso8601'], ...variables.map(v => [v, ''])]),
      daily
    };
  });
  return json(bodies.length === 1 ? bodies[0] : bodies);
}

function wikiSummary(title) {
  const clean = decodeURIComponent(title).replace(/_/g, ' ');
  const slug = encodeURIComponent(clean.replace(/ /g, '_'));
  const r = hash('wiki', clean);
  const sentences = Array.from({ length: 4 + Math.floor(r * 4) }, (_, i) =>
    `${clean} is a synthetic place used for offline benchmarks, sentence ${i + 1} describing its landscape and history.`);
  return json({
    type: 'standard',
    title: clean,
    displaytitle: clean,
    extract: sentences.join(' '),
    extract_html: `<p>${sentences.join(' ')}</p>`,
    description: 'Synthetic benchmark location',
    lang: 'en',
    dir: 'ltr',
    timestamp: '2026-01-01T00:00:00Z',
    thumbnail: { source: `https://upload.wikimedia.org/synthetic/${slug}/320px.jpg`, width: 320, height: 213 },
    originalimage: { source: `https://upload.wikimedia.org/synthetic/${slug}.jpg`, width: 1600, height: 1067 },
    coordinates: { lat: -20 + r * 10, lon: -65 + r * 10 },
    content_urls: {
      desktop: { page: `https://en.wikipedia.org/wiki/${slug}` },
      mobile: { page: `https://en.m.wikipedia.org/wiki/${slug}` }
    }
  });
}

function wiki(url) {
  if (url.hostname === 'www.wikidata.org') {
    const id = url.searchParams.get('ids') || 'Q0';
    return json({ entities: { [id]: { id, sitelinks: { enwiki: { site: 'enwiki', title: `Synthetic ${id}` } } } } });
  }
  const summaryPrefix = '/api/rest_v1/page/summary/';
  if (url.pathname.startsWith(summaryPrefix)) return wikiSummary(url.pathname.slice(summaryPrefix.length));
  if (url.pathname === '/w/api.php') {
    const coord = url.searchParams.get('gscoord') || '0|0';
    return json({ batchcomplete: '', query: { geosearch: [{ pageid: 1, ns: 0, title: `Synthetic near ${coord}`, lat: 0, lon: 0, dist: 120 }] } });
  }
  return json({ error: 'not found' }, 404);
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const realFetch = globalThis.fetch;

function toUrl(input) {
  if (typeof input === 'string') return new URL(input);
  if (input instanceof URL) return input;
  return new URL(input.url);
}

const shimFetch = async function perfShimFetch(input, init) {
  let url;
  try {
    url = toUrl(input);
  } catch {
    return realFetch(input, init);
  }
  const host = url.hostname;
  if (LOOPBACK.has(host) || url.protocol === 'data:' || url.protocol === 'blob:' || url.protocol === 'file:') {
    return realFetch(input, init);
  }
  if (OPEN_METEO_HOSTS.has(host)) {
    log({ host, kind: 'stub', path: url.pathname, locations: (url.searchParams.get('latitude') || '').split(',').length });
    await delay(LATENCY_MS);
    return openMeteo(url);
  }
  if (WIKI_HOSTS.has(host)) {
    log({ host, kind: 'stub', path: url.pathname });
    await delay(LATENCY_MS);
    return wiki(url);
  }
  log({ host, kind: 'blocked', path: url.pathname });
  throw new TypeError(`fetch failed (perf harness blocks external host ${host})`);
};
globalThis.fetch = shimFetch;

function blockRequest(original, defaultProtocol) {
  return function perfShimRequest(...args) {
    let host = '';
    const first = args[0];
    if (typeof first === 'string' || first instanceof URL) {
      try { host = new URL(first).hostname; } catch { host = ''; }
    } else if (first && typeof first === 'object') {
      host = first.hostname || (first.host || '').split(':')[0] || 'localhost';
    }
    if (!host || LOOPBACK.has(host)) return original.apply(this, args);
    log({ host, kind: 'blocked', via: defaultProtocol });
    const req = original.call(this, { host: '127.0.0.1', port: 9, path: '/', method: 'GET' });
    req.destroy(Object.assign(new Error(`connect ECONNREFUSED (perf harness blocks external host ${host})`), { code: 'ECONNREFUSED' }));
    return req;
  };
}
for (const [mod, proto] of [[http, 'http'], [https, 'https']]) {
  const originalRequest = mod.request;
  const originalGet = mod.get;
  mod.request = blockRequest(originalRequest, proto);
  mod.get = blockRequest(originalGet, proto);
}

log({ host: 'shim', kind: 'loaded', runtime: typeof Bun !== 'undefined' ? `bun ${Bun.version}` : `node ${process.version}` });
