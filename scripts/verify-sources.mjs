/**
 * Verifies that every source URL cited in the corpus still resolves.
 *
 *   node scripts/verify-sources.mjs
 *
 * Attribution is part of the product: a tip pointing at a dead reference is a
 * defect. Run this after editing data/seed-tips.json. Exits non-zero when any
 * reference fails, so it can gate a release.
 *
 * Some sites reject HEAD or block non-browser agents, so a HEAD failure is
 * retried as a GET with a browser-like User-Agent before being reported.
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const SEED_PATH = fileURLToPath(new URL('../data/seed-tips.json', import.meta.url));
const TIMEOUT_MS = 20_000;
const CONCURRENCY = 6;

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function probe(url, method) {
  const response = await fetch(url, {
    method,
    redirect: 'follow',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { 'user-agent': BROWSER_UA, accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8' },
  });
  // Drain so the socket can be reused.
  await response.arrayBuffer().catch(() => {});
  return response;
}

async function check(url) {
  try {
    let response = await probe(url, 'HEAD');
    // 403/405 often mean "HEAD not allowed" rather than "gone".
    if (response.status === 403 || response.status === 405 || response.status === 501) {
      response = await probe(url, 'GET');
    }
    return { url, status: response.status, ok: response.status < 400 };
  } catch (error) {
    return { url, status: 0, ok: false, error: error instanceof Error ? error.message : 'unknown error' };
  }
}

/** Runs `worker` over `items` with a bounded number of concurrent tasks. */
async function mapLimit(items, limit, worker) {
  const results = [];
  let index = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const current = index;
      index += 1;
      if (current >= items.length) return;
      results[current] = await worker(items[current]);
    }
  });

  await Promise.all(runners);
  return results;
}

const seed = JSON.parse(await readFile(SEED_PATH, 'utf8'));
const tips = Array.isArray(seed) ? seed : seed.tips;

const byUrl = new Map();
for (const tip of tips) {
  const url = tip?.source?.url;
  if (typeof url !== 'string' || url === '') continue;
  if (!byUrl.has(url)) byUrl.set(url, []);
  byUrl.get(url).push(tip.title);
}

const urls = [...byUrl.keys()].sort();
process.stdout.write(`Checking ${urls.length} unique source URLs from ${tips.length} tips…\n\n`);

const results = await mapLimit(urls, CONCURRENCY, check);

const failures = results.filter((result) => !result.ok);
for (const result of results) {
  const marker = result.ok ? 'ok  ' : 'FAIL';
  process.stdout.write(`${marker} ${String(result.status).padStart(3)}  ${result.url}${result.error ? ` (${result.error})` : ''}\n`);
}

process.stdout.write(`\n${results.length - failures.length}/${results.length} reachable\n`);

if (failures.length > 0) {
  process.stdout.write('\nUnreachable references:\n');
  for (const failure of failures) {
    process.stdout.write(`  ${failure.url}\n`);
    for (const title of byUrl.get(failure.url) ?? []) {
      process.stdout.write(`    cited by: ${title}\n`);
    }
  }
  process.exit(1);
}
