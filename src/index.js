// cf-proxy-pool — Cloudflare Worker
//
// Aggregates free proxy lists from several upstreams, keeps a rolling pool in
// KV / Cache API, re-verifies a rotating slice every cron tick, and serves the
// result as a ready-to-use subscription URL (Clash / Surge / plain / base64).

import { SOURCES } from './sources.js';
import {
  parseSourceText,
  mergeEntries,
  pruneEntries,
  parseQuery,
  filterPool,
  statsOf,
  render,
} from './core.js';
import { probeBatch, tcpProbe, httpProbe } from './check.js';

const POOL_KEY = 'pool:v1';
const CACHE_URL = 'https://cf-proxy-pool.internal/pool:v1.json';
const POOL_TTL_MS = 15 * 60 * 1000; // serve without refreshing
const HARD_STALE_MS = 6 * 60 * 60 * 1000; // beyond this, refresh before serving
const STALE_VERIFY_MS = 30 * 60 * 1000; // re-verify entries older than this
const MAX_MISSES = 6;
const MAX_FAILS = 3;
const REQUEST_VALIDATE = 12; // small inline batch so requests stay fast
const PROBE_TIMEOUT_MS = 3000;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MEM = { state: null };
let INFLIGHT = null;

// ---------------------------------------------------------------------------
// storage: KV -> Cache API -> isolate memory
// ---------------------------------------------------------------------------

async function loadState(env) {
  try {
    if (env && env.PROXY_KV) {
      const raw = await env.PROXY_KV.get(POOL_KEY, 'json');
      if (raw && Array.isArray(raw.entries)) return raw;
    }
  } catch {
    /* fall through */
  }

  try {
    const cache = caches.default;
    const hit = await cache.match(new Request(CACHE_URL));
    if (hit) {
      const raw = await hit.json();
      if (raw && Array.isArray(raw.entries)) return raw;
    }
  } catch {
    /* fall through */
  }

  return MEM.state;
}

async function saveState(env, state) {
  MEM.state = state;
  const body = JSON.stringify(state);

  let stored = false;
  try {
    if (env && env.PROXY_KV) {
      await env.PROXY_KV.put(POOL_KEY, body);
      stored = true;
    }
  } catch {
    stored = false;
  }

  if (!stored) {
    try {
      const cache = caches.default;
      await cache.put(
        new Request(CACHE_URL),
        new Response(body, {
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': `public, max-age=${Math.floor(POOL_TTL_MS / 1000)}`,
          },
        })
      );
    } catch {
      /* memory-only fallback is fine */
    }
  }
}

// ---------------------------------------------------------------------------
// refresh pipeline
// ---------------------------------------------------------------------------

async function fetchSourceOnce(source) {
  const started = Date.now();
  const res = await fetch(source.url, {
    headers: { 'user-agent': UA, accept: '*/*' },
    signal: AbortSignal.timeout(source.timeout || 15000),
    cf: { cacheTtl: 120, cacheEverything: true },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  const entries = parseSourceText(text, source);
  return { entries, ms: Date.now() - started, bytes: text.length };
}

// One retry: upstream raw.githubusercontent.com occasionally drops a TLS
// handshake when many sources are fetched at once.
async function fetchSource(source) {
  try {
    return await fetchSourceOnce(source);
  } catch (first) {
    await new Promise((r) => setTimeout(r, 400));
    try {
      return await fetchSourceOnce(source);
    } catch (second) {
      throw new Error(`${first.message} / retry: ${second.message}`);
    }
  }
}

function pickForValidation(entries, count, now) {
  if (count <= 0) return [];
  const unverified = entries.filter((e) => !e.verifiedAt);
  const stale = entries
    .filter((e) => e.verifiedAt && now - e.verifiedAt > STALE_VERIFY_MS)
    .sort((a, b) => a.verifiedAt - b.verifiedAt);
  const candidates = unverified.concat(stale);
  if (candidates.length <= count) return candidates;

  const picked = [];
  const seen = new Set();
  while (picked.length < count && seen.size < candidates.length) {
    const i = Math.floor(Math.random() * candidates.length);
    if (seen.has(i)) continue;
    seen.add(i);
    picked.push(candidates[i]);
  }
  return picked;
}

async function refreshState(env, options = {}) {
  const now = Date.now();
  const validateCount = Math.max(0, Number(options.validateCount) || 0);
  const mode = options.mode === 'http' ? 'http' : 'tcp';
  const trigger = options.trigger || 'request';

  const prev = (await loadState(env)) || { entries: [], sources: [] };

  const settled = await Promise.allSettled(SOURCES.map((s) => fetchSource(s)));
  const incoming = [];
  const sourceStats = [];

  for (let i = 0; i < settled.length; i++) {
    const source = SOURCES[i];
    const result = settled[i];
    if (result.status === 'fulfilled') {
      incoming.push(...result.value.entries);
      sourceStats.push({
        id: source.id,
        name: source.name,
        ok: true,
        count: result.value.entries.length,
        ms: result.value.ms,
      });
    } else {
      const reason = result.reason;
      sourceStats.push({
        id: source.id,
        name: source.name,
        ok: false,
        count: 0,
        error: String((reason && reason.message) || reason).slice(0, 200),
      });
    }
  }

  let entries = mergeEntries(prev.entries || [], incoming, now);
  entries = pruneEntries(entries, MAX_MISSES, MAX_FAILS);

  let validated = 0;
  let alive = 0;
  if (validateCount > 0 && entries.length > 0) {
    const candidates = pickForValidation(entries, validateCount, now);
    const results = await probeBatch(candidates, { mode, timeoutMs: PROBE_TIMEOUT_MS, concurrency: 5 });
    for (const r of results) {
      const entry = r.entry;
      entry.checked = true;
      entry.ok = r.ok === true;
      entry.verifiedAt = now;
      entry.latency = r.ok && typeof r.latency === 'number' ? r.latency : null;
      entry.error = r.ok ? null : r.error || null;
      entry.fails = r.ok ? 0 : (entry.fails || 0) + 1;
      validated++;
      if (r.ok) alive++;
    }
  }

  const state = {
    version: 1,
    builtAt: now,
    generatedAt: new Date(now).toISOString(),
    validateMode: mode,
    lastRefresh: { at: new Date(now).toISOString(), trigger, requested: validateCount, validated, alive },
    sources: sourceStats,
    stats: statsOf(entries),
    entries,
  };

  await saveState(env, state);
  return state;
}

async function refreshOnce(env, options) {
  if (INFLIGHT) return INFLIGHT;
  INFLIGHT = refreshState(env, options).finally(() => {
    INFLIGHT = null;
  });
  return INFLIGHT;
}

async function ensureState(env, ctx, options = {}) {
  const state = await loadState(env);
  const age = state && state.builtAt ? Date.now() - state.builtAt : Infinity;

  if (state && age < POOL_TTL_MS) return state;

  if (state && age < HARD_STALE_MS) {
    // serve the stale snapshot now, refresh behind the response
    const p = refreshOnce(env, { validateCount: REQUEST_VALIDATE, ...options }).catch(() => null);
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(p);
    return state;
  }

  return refreshOnce(env, { validateCount: REQUEST_VALIDATE, ...options });
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function baseHeaders(extra = {}) {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, OPTIONS',
    'access-control-allow-headers': '*',
    'x-content-type-options': 'nosniff',
    ...extra,
  };
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: baseHeaders({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extra,
    }),
  });
}

function detectFormat(userAgent, fallback = 'clash') {
  const ua = String(userAgent || '').toLowerCase();
  if (ua.includes('clash') || ua.includes('mihomo') || ua.includes('stash') || ua.includes('verge')) return 'clash';
  if (ua.includes('surge') || ua.includes('shadowrocket') || ua.includes('quantumult') || ua.includes('loon')) return 'surge';
  if (ua.includes('sing-box') || ua.includes('singbox')) return 'clash';
  if (ua.includes('v2ray') || ua.includes('nekobox') || ua.includes('nekoray')) return 'base64';
  return fallback;
}

function parseProxyParam(raw) {
  const m = String(raw || '').trim().match(/^(?:([a-z0-9]+):\/\/)?(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/i);
  if (!m) return null;
  const port = Number(m[3]);
  if (!(port > 0 && port <= 65535)) return null;
  const protocol = (m[1] || 'http').toLowerCase();
  return { host: m[2], port, protocol: protocol.startsWith('socks') ? 'socks5' : 'http' };
}

// ---------------------------------------------------------------------------
// landing page
// ---------------------------------------------------------------------------

function htmlPage(state, origin) {
  const s = state ? state.stats : { total: 0, checked: 0, alive: 0, avgLatency: null, byProtocol: {}, byRegion: {} };
  const proto = Object.entries(s.byProtocol || {})
    .map(([k, v]) => `${k}: ${v}`)
    .join(' · ');
  const region = Object.entries(s.byRegion || {})
    .map(([k, v]) => `${k}: ${v}`)
    .join(' · ');
  const srcRows = (state ? state.sources : [])
    .map(
      (x) =>
        `<tr><td>${x.id}</td><td class="${x.ok ? 'ok' : 'bad'}">${x.ok ? x.count : 'FAIL'}</td><td>${x.ok ? x.ms + ' ms' : (x.error || '')}</td></tr>`
    )
    .join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>cf-proxy-pool</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 32px 20px 64px;
    background: #0b0d10; color: #d7dde3;
    font: 14px/1.65 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  .wrap { max-width: 880px; margin: 0 auto; }
  h1 { font-size: 20px; margin: 0 0 4px; letter-spacing: .5px; }
  .sub { color: #6b7684; margin-bottom: 28px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 26px; }
  .card { background: #12161b; border: 1px solid #1e242c; border-radius: 8px; padding: 12px 14px; }
  .card b { display: block; font-size: 22px; color: #e8eef5; font-weight: 600; }
  .card span { color: #6b7684; font-size: 12px; }
  h2 { font-size: 13px; color: #8b98a7; text-transform: uppercase; letter-spacing: 1px; margin: 26px 0 10px; }
  code, pre { background: #12161b; border: 1px solid #1e242c; border-radius: 6px; }
  code { padding: 1px 6px; color: #7fd6a8; }
  pre { padding: 12px 14px; overflow-x: auto; color: #a8b4c0; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #1a1f26; }
  th { color: #6b7684; font-weight: 500; font-size: 12px; }
  .ok { color: #6fd39a; } .bad { color: #e06c75; }
  a { color: #6aa9ff; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .links a { display: inline-block; margin-right: 16px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>cf-proxy-pool</h1>
  <div class="sub">动态免费代理池 · Cloudflare Workers 边缘聚合 · 可直接作为订阅链接</div>

  <div class="grid">
    <div class="card"><b>${s.total}</b><span>池内总数</span></div>
    <div class="card"><b>${s.alive}</b><span>已验活</span></div>
    <div class="card"><b>${s.checked}</b><span>已探测</span></div>
    <div class="card"><b>${s.avgLatency == null ? '—' : s.avgLatency + ' ms'}</b><span>平均延迟</span></div>
  </div>

  <div class="sub">${proto || '—'}<br>${region || '—'}</div>

  <h2>订阅链接</h2>
  <div class="links">
    <a href="/sub">/sub</a>
    <a href="/sub?scheme=1">/sub?scheme=1</a>
    <a href="/sub?format=base64">/sub?format=base64</a>
    <a href="/sub?format=clash">/sub?format=clash</a>
    <a href="/sub?format=surge">/sub?format=surge</a>
  </div>
  <pre>${origin}/sub?limit=200&amp;alive=1&amp;type=http&amp;sort=latency</pre>
  <div class="sub">默认输出纯 <code>ip:port</code> 每行一条，可直接喂给任意订阅转换器；<code>?scheme=1</code> 加协议前缀，<code>?format=base64</code> 走标准 base64 订阅。</div>

  <h2>API</h2>
  <pre>GET /api/proxies?limit=100&amp;alive=1&amp;type=socks5&amp;region=CN&amp;maxLatency=1500&amp;sort=latency&amp;format=json
GET /api/stats
GET /api/check?proxy=1.2.3.4:8080&amp;mode=http
GET /api/refresh?token=***&amp;validate=20</pre>

  <h2>上游源</h2>
  <table>
    <tr><th>source</th><th>entries</th><th>result</th></tr>
    ${srcRows || '<tr><td colspan="3">尚未抓取</td></tr>'}
  </table>

  <div class="sub" style="margin-top:24px">
    快照时间：${state ? state.generatedAt : '—'}
  </div>
</div>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// handlers
// ---------------------------------------------------------------------------

async function handleSubscription(request, env, ctx, url) {
  const q = parseQuery(url);
  // Plain list by default: one `ip:port` per line, exactly what a generic
  // subscription converter expects. UA sniffing is opt-in via ?auto=1.
  if (!q.format) q.format = q.auto ? detectFormat(request.headers.get('user-agent'), 'txt') : 'txt';
  if (!url.searchParams.has('sort')) q.sort = 'latency';
  if (!url.searchParams.has('limit')) q.limit = 200;

  const state = await ensureState(env, ctx);
  const explicitAlive = url.searchParams.has('alive');
  const aliveFilter = explicitAlive ? q.alive : true;

  let list = filterPool(state.entries, { ...q, alive: aliveFilter });
  let note = '';

  if (list.length === 0 && !explicitAlive) {
    // cold start: nothing verified yet — hand out the raw pool instead of nothing
    list = filterPool(state.entries, { ...q, alive: false });
    note = 'unverified';
  }

  const fmt = q.format === 'json' ? 'txt' : q.format;
  const out = render(fmt, list, {
    generatedAt: state.generatedAt,
    scheme: q.scheme,
    filters: { ...q, alive: aliveFilter, note: note || undefined },
    poolStats: state.stats,
  });

  return new Response(out.body, {
    headers: baseHeaders({
      'content-type': out.contentType,
      'cache-control': 'public, max-age=60',
      'profile-update-interval': '1',
      'subscription-userinfo': 'upload=0; download=0; total=0; expire=0',
    }),
  });
}

async function handleApiProxies(env, ctx, url) {
  const q = parseQuery(url);
  const format = q.format || 'json';
  const state = await ensureState(env, ctx);
  const list = filterPool(state.entries, q);
  const out = render(format, list, {
    generatedAt: state.generatedAt,
    filters: q,
    poolStats: state.stats,
  });
  return new Response(out.body, {
    headers: baseHeaders({ 'content-type': out.contentType, 'cache-control': 'public, max-age=30' }),
  });
}

async function handleStats(env, ctx) {
  const state = await ensureState(env, ctx);
  return json({
    ok: true,
    generatedAt: state.generatedAt,
    builtAt: new Date(state.builtAt).toISOString(),
    ageSeconds: Math.round((Date.now() - state.builtAt) / 1000),
    validateMode: state.validateMode,
    lastRefresh: state.lastRefresh || null,
    stats: state.stats,
    sources: state.sources,
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: baseHeaders() });
    }

    try {
      if (path === '/' || path === '/index.html') {
        const state = await ensureState(env, ctx);
        return new Response(htmlPage(state, url.origin), {
          headers: baseHeaders({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }),
        });
      }

      if (path === '/health') {
        return json({ ok: true, service: 'cf-proxy-pool', time: new Date().toISOString() });
      }

      if (path === '/sub' || path === '/subscribe') return await handleSubscription(request, env, ctx, url);

      if (path === '/clash' || path === '/clash.yaml' || path === '/clash.yml') {
        url.searchParams.set('format', 'clash');
        return await handleSubscription(request, env, ctx, url);
      }
      if (path === '/base64' || path === '/b64') {
        url.searchParams.set('format', 'base64');
        return await handleSubscription(request, env, ctx, url);
      }
      if (path === '/surge') {
        url.searchParams.set('format', 'surge');
        return await handleSubscription(request, env, ctx, url);
      }
      if (path === '/txt' || path === '/plain') {
        url.searchParams.set('format', 'txt');
        return await handleSubscription(request, env, ctx, url);
      }

      if (path === '/api/proxies' || path === '/api/pool' || path === '/json') {
        return await handleApiProxies(env, ctx, url);
      }

      if (path === '/api/stats' || path === '/api/sources') {
        return await handleStats(env, ctx);
      }

      if (path === '/api/check') {
        const entry = parseProxyParam(url.searchParams.get('proxy'));
        if (!entry) return json({ ok: false, error: 'expected ?proxy=ip:port (optional scheme://)' }, 400);
        const mode = url.searchParams.get('mode') === 'http' ? 'http' : 'tcp';
        const r = mode === 'http' ? await httpProbe(entry, 6000) : await tcpProbe(entry, 6000);
        return json({ ok: r.ok === true, proxy: `${entry.host}:${entry.port}`, protocol: entry.protocol, ...r });
      }

      if (path === '/api/refresh') {
        const expected = env.REFRESH_TOKEN;
        if (expected && url.searchParams.get('token') !== expected) {
          return json({ ok: false, error: 'unauthorized' }, 401);
        }
        const nRaw = Number(url.searchParams.get('validate'));
        const validateCount = Number.isFinite(nRaw) ? Math.max(0, Math.min(nRaw, 60)) : 20;
        const mode = url.searchParams.get('mode') === 'http' ? 'http' : 'tcp';
        const state = await refreshState(env, { validateCount, mode });
        return json({
          ok: true,
          generatedAt: state.generatedAt,
          validated: validateCount,
          mode,
          stats: state.stats,
          sources: state.sources,
        });
      }

      return json(
        {
          ok: false,
          error: 'not found',
          paths: ['/', '/sub', '/clash', '/base64', '/surge', '/txt', '/api/proxies', '/api/stats', '/api/check', '/api/refresh', '/health'],
        },
        404
      );
    } catch (err) {
      return json({ ok: false, error: String((err && err.message) || err) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    const batch = Number(env.VALIDATE_BATCH);
    const validateCount = Number.isFinite(batch) && batch > 0 ? Math.min(batch, 1200) : 300;
    try {
      // Await rather than ctx.waitUntil: a partial background refresh leaves the
      // stored snapshot untouched and is much harder to diagnose.
      await refreshState(env, { validateCount, mode: 'tcp', trigger: 'cron' });
    } catch (err) {
      console.error('cron refresh failed:', (err && err.stack) || err);
    }
  },
};
