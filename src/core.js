// Pure-JS core: parsing, merging, filtering and rendering.
// No Cloudflare-specific imports here so this file also runs under plain Node
// (see test/local.mjs).

const IP_PORT_STRICT = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/;
const IP_PORT_ANY = /(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})/;
const SCHEME_RE = /^(https?|socks4a?|socks5h?|socks):\/\//i;

function validHost(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return false;
    if (Number(p) > 255) return false;
  }
  // reject 0.0.0.0 / 255.255.255.255 style junk
  if (host === '0.0.0.0' || host === '255.255.255.255') return false;
  return true;
}

function validPort(port) {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

function normalizeScheme(raw) {
  const s = String(raw).toLowerCase();
  if (s === 'socks' || s.startsWith('socks5')) return 'socks5';
  if (s.startsWith('socks4')) return 'socks4';
  return 'http';
}

/**
 * Parse one upstream text body into raw entries.
 * Handles: "ip:port", "scheme://ip:port", "ip:port,CC", CSV/TSV rows.
 */
export function parseSourceText(text, source = {}) {
  const out = [];
  if (!text || typeof text !== 'string') return out;

  const defaultProtocol = source.protocol || 'http';
  const region = source.region || 'GLOBAL';
  const maxEntries = source.maxEntries || 5000;
  const sourceId = source.id || 'unknown';

  for (const rawLine of text.split(/\r?\n/)) {
    if (out.length >= maxEntries) break;

    let line = rawLine.trim();
    if (!line) continue;
    if (line[0] === '#' || line.startsWith('//') || line[0] === ';') continue;

    let protocol = defaultProtocol;
    const sm = line.match(SCHEME_RE);
    if (sm) {
      protocol = normalizeScheme(sm[1]);
      line = line.slice(sm[0].length);
    }

    const firstToken = line.split(/[\s,;|]+/)[0] || '';
    let m = firstToken.match(IP_PORT_STRICT) || line.match(IP_PORT_ANY);
    if (!m) continue;

    const host = m[1];
    const port = Number(m[2]);
    if (!validHost(host) || !validPort(port)) continue;

    out.push({
      host,
      port,
      protocol,
      region,
      sources: [sourceId],
    });
  }

  return out;
}

export function keyOf(entry) {
  return `${entry.protocol}://${entry.host}:${entry.port}`;
}

/**
 * Merge the previous pool with freshly scraped entries.
 * - unseen-this-round entries accumulate `misses` (pruned later)
 * - seen entries reset `misses` and keep their verification state
 */
export function mergeEntries(prevEntries = [], incomingEntries = [], now = Date.now()) {
  const map = new Map();

  for (const e of prevEntries) {
    map.set(keyOf(e), {
      host: e.host,
      port: e.port,
      protocol: e.protocol,
      region: e.region || 'GLOBAL',
      sources: Array.isArray(e.sources) ? [...e.sources] : [],
      firstSeen: e.firstSeen || now,
      lastSeen: e.lastSeen || now,
      misses: (e.misses || 0) + 1,
      ok: e.ok === true,
      checked: e.checked === true,
      latency: typeof e.latency === 'number' ? e.latency : null,
      verifiedAt: e.verifiedAt || 0,
      fails: e.fails || 0,
    });
  }

  for (const e of incomingEntries) {
    const k = keyOf(e);
    const cur = map.get(k);
    if (!cur) {
      map.set(k, {
        host: e.host,
        port: e.port,
        protocol: e.protocol,
        region: e.region || 'GLOBAL',
        sources: Array.isArray(e.sources) ? [...e.sources] : [],
        firstSeen: now,
        lastSeen: now,
        misses: 0,
        ok: false,
        checked: false,
        latency: null,
        verifiedAt: 0,
        fails: 0,
      });
      continue;
    }
    cur.lastSeen = now;
    cur.misses = 0;
    for (const s of e.sources || []) {
      if (!cur.sources.includes(s)) cur.sources.push(s);
    }
    if (e.region && e.region !== 'GLOBAL') cur.region = e.region;
  }

  return [...map.values()];
}

/**
 * Drop entries that vanished from every source for N consecutive refreshes,
 * and entries that failed the reachability probe several times in a row.
 */
export function pruneEntries(entries, maxMisses = 6, maxFails = 3) {
  return entries.filter((e) => (e.misses || 0) <= maxMisses && (e.fails || 0) < maxFails);
}

export function parseQuery(url) {
  const p = url.searchParams;
  const str = (k) => {
    const v = p.get(k);
    return v == null || v === '' ? null : v;
  };
  const num = (k) => {
    const v = str(k);
    if (v == null) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };

  let limit = num('limit');
  if (limit == null || limit <= 0) limit = 100;
  limit = Math.min(Math.floor(limit), 2000);

  return {
    alive: ['1', 'true', 'yes', 'on'].includes(String(str('alive') || '').toLowerCase()),
    strict: ['1', 'true', 'yes', 'on'].includes(String(str('strict') || '').toLowerCase()),
    protocol: str('type') || str('protocol'),
    region: str('region') || str('country'),
    maxLatency: num('maxLatency') != null ? num('maxLatency') : num('max_latency'),
    sort: str('sort') || 'verified',
    limit,
    format: (str('format') || '').toLowerCase(),
    mode: (str('mode') || 'tcp').toLowerCase(),
    scheme: ['1', 'true', 'yes', 'on'].includes(String(str('scheme') || '').toLowerCase()),
    auto: ['1', 'true', 'yes', 'on'].includes(String(str('auto') || '').toLowerCase()),
  };
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

const isAlive = (e) => e.checked === true && e.ok === true;

export function filterPool(entries, q) {
  let list = entries.slice();

  // `alive=1&strict=1` -> verified-alive only.  `alive=1` alone keeps the
  // unverified tail as filler, so a freshly built pool still yields a usable
  // subscription instead of a nearly empty one.
  if (q.alive && q.strict) list = list.filter(isAlive);
  if (q.protocol) {
    const want = String(q.protocol).toLowerCase();
    list = list.filter((e) => e.protocol === want);
  }
  if (q.region) {
    const want = String(q.region).toUpperCase();
    list = list.filter((e) => String(e.region || '').toUpperCase() === want);
  }
  if (q.maxLatency != null) {
    const max = Number(q.maxLatency);
    list = list.filter((e) => typeof e.latency === 'number' && e.latency <= max);
  }

  switch (q.sort) {
    case 'latency':
      list.sort((a, b) => (a.latency ?? 1e9) - (b.latency ?? 1e9));
      break;
    case 'random':
      shuffle(list);
      break;
    case 'sources':
      list.sort((a, b) => (b.sources?.length || 0) - (a.sources?.length || 0));
      break;
    case 'verified':
    default:
      list.sort((a, b) => (b.verifiedAt || 0) - (a.verifiedAt || 0));
      break;
  }

  if (q.alive && !q.strict) list = list.filter(isAlive).concat(list.filter((e) => !isAlive(e)));

  return list.slice(0, q.limit);
}

export function statsOf(entries) {
  const byProtocol = {};
  const byRegion = {};
  let checked = 0;
  let alive = 0;
  let latencySum = 0;

  for (const e of entries) {
    byProtocol[e.protocol] = (byProtocol[e.protocol] || 0) + 1;
    byRegion[e.region || 'GLOBAL'] = (byRegion[e.region || 'GLOBAL'] || 0) + 1;
    if (e.checked) checked++;
    if (e.checked && e.ok) {
      alive++;
      if (typeof e.latency === 'number') latencySum += e.latency;
    }
  }

  return {
    total: entries.length,
    checked,
    alive,
    dead: checked - alive,
    avgLatency: alive ? Math.round(latencySum / alive) : null,
    byProtocol,
    byRegion,
  };
}

// ---------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------

const hostPort = (e) => `${e.host}:${e.port}`;

function clashType(protocol) {
  if (protocol === 'socks5') return 'socks5';
  if (protocol === 'socks4') return 'socks5'; // closest widely supported type
  return 'http';
}

function renderClash(entries, meta) {
  const head = [
    '# cf-proxy-pool — Clash / mihomo / Stash subscription',
    `# generated: ${meta.generatedAt}`,
    `# count: ${entries.length}`,
    '',
  ];
  if (!entries.length) return head.concat(['proxies: []', '']).join('\n');

  const used = new Set();
  const lines = ['proxies:'];
  entries.forEach((e, i) => {
    const type = clashType(e.protocol);
    let name = `${type}-${e.host}-${e.port}`;
    if (used.has(name)) name = `${name}#${i}`;
    used.add(name);
    lines.push(`  - name: "${name}"`);
    lines.push(`    type: ${type}`);
    lines.push(`    server: ${e.host}`);
    lines.push(`    port: ${e.port}`);
    lines.push('    udp: false');
  });
  return head.concat(lines).concat(['']).join('\n');
}

function renderSurge(entries) {
  const lines = [];
  for (const e of entries) {
    const type = e.protocol === 'http' ? 'http' : 'socks5';
    lines.push(`${e.host}:${e.port} = ${type}`);
  }
  return lines.join('\n') + (lines.length ? '\n' : '');
}

function renderCsv(entries) {
  const rows = ['host,port,protocol,region,latency_ms,verified_at,sources'];
  for (const e of entries) {
    rows.push(
      [
        e.host,
        e.port,
        e.protocol,
        e.region || 'GLOBAL',
        typeof e.latency === 'number' ? e.latency : '',
        e.verifiedAt ? new Date(e.verifiedAt).toISOString() : '',
        (e.sources || []).join('|'),
      ].join(',')
    );
  }
  return rows.join('\n') + '\n';
}

function b64(str) {
  // Workers has btoa; Node (>=16) has btoa on globalThis too.
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function render(format, entries, meta = {}) {
  const generatedAt = meta.generatedAt || new Date().toISOString();
  const withScheme = meta.scheme === true;
  const line = (e) => (withScheme ? `${e.protocol}://${e.host}:${e.port}` : hostPort(e));
  const asList = () => entries.map(line).join('\n') + (entries.length ? '\n' : '');

  switch (format) {
    case 'txt':
    case 'plain':
    case 'sub':
      return {
        body: asList(),
        contentType: 'text/plain; charset=utf-8',
      };

    case 'clash':
    case 'yaml':
    case 'yml':
      return {
        body: renderClash(entries, { generatedAt }),
        contentType: 'text/yaml; charset=utf-8',
      };

    case 'surge':
      return { body: renderSurge(entries), contentType: 'text/plain; charset=utf-8' };

    case 'base64':
    case 'b64':
      return {
        body: b64(asList()),
        contentType: 'text/plain; charset=utf-8',
      };

    case 'csv':
      return { body: renderCsv(entries), contentType: 'text/csv; charset=utf-8' };

    case 'json':
    default:
      return {
        body: JSON.stringify(
          {
            ok: true,
            generatedAt,
            count: entries.length,
            filters: meta.filters || {},
            pool: meta.poolStats || null,
            proxies: entries.map((e) => ({
              host: e.host,
              port: e.port,
              protocol: e.protocol,
              region: e.region || 'GLOBAL',
              latency: e.latency ?? null,
              verifiedAt: e.verifiedAt ? new Date(e.verifiedAt).toISOString() : null,
              alive: e.ok === true,
              sources: e.sources || [],
            })),
          },
          null,
          2
        ),
        contentType: 'application/json; charset=utf-8',
      };
  }
}
