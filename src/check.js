// Proxy reachability probes built on Cloudflare's TCP socket API.
// Workers allow at most 6 concurrent outbound sockets per invocation, so the
// batch runner stays at 5.

import { connect } from 'cloudflare:sockets';

const DEFAULT_TIMEOUT = 4000;
const MAX_CONCURRENCY = 5;

function withTimeout(promise, ms, label = 'timeout') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function errText(err) {
  if (!err) return 'unknown';
  return String(err.message || err.name || err);
}

/**
 * Cheap TCP handshake check. Proves the port is open and reachable from
 * Cloudflare's network — NOT that the host actually speaks HTTP proxy.
 */
export async function tcpProbe(entry, timeoutMs = DEFAULT_TIMEOUT) {
  const started = Date.now();
  let socket;
  try {
    socket = connect({ hostname: entry.host, port: entry.port });
    await withTimeout(socket.opened, timeoutMs);
    return { ok: true, latency: Date.now() - started, mode: 'tcp' };
  } catch (err) {
    return { ok: false, latency: null, mode: 'tcp', error: errText(err) };
  } finally {
    try {
      if (socket) socket.close();
    } catch {
      /* already closed */
    }
  }
}

/**
 * Full HTTP-proxy check: speaks the proxy protocol on the raw socket and asks
 * it to fetch an HTTP URL. Proves the host really proxies traffic.
 * Slow (~1 per 100-3000ms) — use it for spot checks, not for the whole pool.
 */
export async function httpProbe(entry, timeoutMs = 6000) {
  const started = Date.now();
  let socket;
  let writer;
  let reader;
  try {
    socket = connect({ hostname: entry.host, port: entry.port });
    await withTimeout(socket.opened, timeoutMs);

    writer = socket.writable.getWriter();
    const request =
      'GET http://www.gstatic.com/generate_204 HTTP/1.1\r\n' +
      'Host: www.gstatic.com\r\n' +
      'User-Agent: Mozilla/5.0 (compatible; cf-proxy-pool/1.0)\r\n' +
      'Accept: */*\r\n' +
      'Connection: close\r\n\r\n';
    await withTimeout(writer.write(new TextEncoder().encode(request)), timeoutMs);

    reader = socket.readable.getReader();
    const { value } = await withTimeout(reader.read(), timeoutMs);
    if (!value || value.length === 0) {
      return { ok: false, latency: null, mode: 'http', error: 'empty response' };
    }

    const head = new TextDecoder().decode(value.slice(0, 128));
    const m = head.match(/^HTTP\/1\.[01]\s+(\d{3})/);
    if (!m) {
      return {
        ok: false,
        latency: null,
        mode: 'http',
        error: `not-http: ${head.slice(0, 48).replace(/\s+/g, ' ')}`,
      };
    }
    const status = Number(m[1]);
    return {
      ok: status >= 200 && status < 400,
      latency: Date.now() - started,
      mode: 'http',
      status,
    };
  } catch (err) {
    return { ok: false, latency: null, mode: 'http', error: errText(err) };
  } finally {
    try {
      if (reader) reader.cancel().catch(() => {});
    } catch {
      /* ignore */
    }
    try {
      if (writer) writer.releaseLock();
    } catch {
      /* ignore */
    }
    try {
      if (socket) socket.close();
    } catch {
      /* ignore */
    }
  }
}

/** Run probes over entries with bounded concurrency, preserving order. */
export async function probeBatch(entries, options = {}) {
  const mode = options.mode === 'http' ? 'http' : 'tcp';
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT;
  const concurrency = Math.max(1, Math.min(options.concurrency || MAX_CONCURRENCY, MAX_CONCURRENCY));
  const probe = mode === 'http' ? httpProbe : tcpProbe;

  const results = new Array(entries.length);
  let cursor = 0;

  const runners = Array.from({ length: Math.min(concurrency, entries.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= entries.length) return;
      const entry = entries[index];
      let r;
      try {
        r = await probe(entry, timeoutMs);
      } catch (err) {
        r = { ok: false, latency: null, mode, error: errText(err) };
      }
      results[index] = { entry, ...r };
    }
  });

  await Promise.all(runners);
  return results;
}
