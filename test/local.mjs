// Local smoke test: exercises the pure-JS core against the real upstreams.
// Runs under plain Node (>= 20) with no Cloudflare runtime.
//
//   node test/local.mjs

import { mkdir, writeFile } from 'node:fs/promises';
import { SOURCES } from '../src/sources.js';
import {
  parseSourceText,
  mergeEntries,
  pruneEntries,
  parseQuery,
  filterPool,
  statsOf,
  render,
} from '../src/core.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function fetchSource(source) {
  const started = Date.now();
  const res = await fetch(source.url, {
    headers: { 'user-agent': UA, accept: '*/*' },
    signal: AbortSignal.timeout(source.timeout || 15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  return { entries: parseSourceText(text, source), ms: Date.now() - started, bytes: text.length };
}

console.log(`fetching ${SOURCES.length} sources...\n`);
const settled = await Promise.allSettled(SOURCES.map(fetchSource));

const incoming = [];
const sourceStats = [];
for (let i = 0; i < settled.length; i++) {
  const source = SOURCES[i];
  const result = settled[i];
  if (result.status === 'fulfilled') {
    incoming.push(...result.value.entries);
    sourceStats.push({ id: source.id, ok: true, count: result.value.entries.length, ms: result.value.ms, bytes: result.value.bytes });
  } else {
    sourceStats.push({ id: source.id, ok: false, error: String(result.reason?.message || result.reason) });
  }
}

for (const s of sourceStats) {
  console.log(s.ok ? `  OK   ${s.id.padEnd(20)} ${String(s.count).padStart(5)} entries  ${s.bytes} bytes  ${s.ms} ms` : `  FAIL ${s.id.padEnd(20)} ${s.error}`);
}

const now = Date.now();
const merged = pruneEntries(mergeEntries([], incoming, now), 6);
const stats = statsOf(merged);

console.log('\n--- merged pool ---');
console.log(`raw entries : ${incoming.length}`);
console.log(`unique      : ${merged.length}`);
console.log(`protocols   : ${JSON.stringify(stats.byProtocol)}`);
console.log(`regions     : ${JSON.stringify(stats.byRegion)}`);

// filter behaviour
const q = parseQuery(new URL('https://x/sub?alive=0&type=http&limit=50&sort=latency&scheme=1'));
const filtered = filterPool(merged, q);
console.log(`filter http/limit50 : ${filtered.length}`);

// renderers
const meta = { generatedAt: new Date(now).toISOString(), scheme: true, poolStats: stats };
const txt = render('txt', filtered, meta);
const b64 = render('base64', filtered, meta);
const clash = render('clash', filtered, meta);
const csv = render('csv', filtered, meta);

await mkdir(new URL('../out/', import.meta.url), { recursive: true });
const outDir = new URL('../out/', import.meta.url);
await writeFile(new URL('pool.txt', outDir), txt.body);
await writeFile(new URL('pool.b64.txt', outDir), b64.body);
await writeFile(new URL('pool.clash.yaml', outDir), clash.body);
await writeFile(new URL('pool.csv', outDir), csv.body);
await writeFile(new URL('sources.json', outDir), JSON.stringify(sourceStats, null, 2));

console.log('\n--- render preview ---');
console.log('txt  :', JSON.stringify(txt.body.split('\n').slice(0, 3)));
console.log('clash:', JSON.stringify(clash.body.split('\n').slice(0, 8)));

// assertions
const problems = [];
if (merged.length === 0) problems.push('merged pool is empty');
if (!/^(?:[a-z0-9]+:\/\/)?\d+\.\d+\.\d+\.\d+:\d+$/m.test(txt.body)) problems.push('txt output has no ip:port line');
if (!clash.body.includes('proxies:')) problems.push('clash output missing proxies:');
if (!clash.body.includes('server:')) problems.push('clash output missing server:');
try {
  if (!Buffer.from(b64.body, 'base64').toString('utf8').trim()) problems.push('base64 output decodes to nothing');
} catch {
  problems.push('base64 output is not decodable');
}
if (problems.length) {
  console.error('\nFAILED:\n - ' + problems.join('\n - '));
  process.exit(1);
}

console.log('\nPASS — artifacts written to out/');
