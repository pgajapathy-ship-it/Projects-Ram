import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import {
  fetchRemoteJson,
  loadRemoteSources,
  loadSeedCandidates,
  parseCandidates,
  recentIngestRuns,
  runCollection,
} from '../../src/modules/collector/collector.service.ts';
import { candidate, createTestDatabase, silentLogger, type TestDatabase } from '../helpers/database.ts';

const SEED_PATH = fileURLToPath(new URL('../../data/seed-tips.json', import.meta.url));

function validEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    externalId: 'probe',
    title: 'A perfectly valid tip entry',
    body: 'This body is comfortably longer than the forty character minimum required by the schema.',
    category: 'security',
    difficulty: 'beginner',
    tags: ['opsec'],
    source: { name: 'Probe Source' },
    ...overrides,
  };
}

describe('parseCandidates', () => {
  it('accepts a bare array', () => {
    const result = parseCandidates([validEntry()]);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.rejected.length, 0);
  });

  it('accepts an object with a tips array', () => {
    const result = parseCandidates({ version: 1, tips: [validEntry(), validEntry({ externalId: 'two' })] });
    assert.equal(result.candidates.length, 2);
  });

  it('reports a root issue for a payload of the wrong shape', () => {
    const result = parseCandidates({ nope: true });
    assert.equal(result.candidates.length, 0);
    assert.equal(result.rejected[0]?.index, -1);
  });

  it('keeps valid entries while rejecting invalid ones', () => {
    const result = parseCandidates([
      validEntry(),
      validEntry({ externalId: 'bad', title: 'short' }),
      validEntry({ externalId: 'bad2', category: 'not-a-category' }),
    ]);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.rejected.length, 2);
    assert.deepEqual(result.rejected.map((entry) => entry.externalId), ['bad', 'bad2']);
    assert.equal(result.rejected[0]?.index, 1);
  });

  it('strips fields that are not part of the contract', () => {
    const result = parseCandidates([validEntry({ score: 9999, status: 'published', injected: true })]);
    assert.equal(result.candidates[0]?.status, 'published');
    assert.equal(Object.hasOwn(result.candidates[0] ?? {}, 'injected'), false);
    assert.equal(Object.hasOwn(result.candidates[0] ?? {}, 'score'), false);
  });

  it('rejects a javascript: source url', () => {
    const result = parseCandidates([validEntry({ source: { name: 'Bad', url: 'javascript:alert(1)' } })]);
    assert.equal(result.candidates.length, 0);
  });

  it('rejects uppercase or spaced tags', () => {
    assert.equal(parseCandidates([validEntry({ tags: ['Seed Phrase'] })]).candidates.length, 0);
    assert.equal(parseCandidates([validEntry({ tags: ['seed-phrase'] })]).candidates.length, 1);
  });
});

describe('shipped seed file', () => {
  it('parses with no rejected entries', async () => {
    const result = await loadSeedCandidates(SEED_PATH);
    assert.ok(result.candidates.length >= 80, `expected at least 80 tips, found ${result.candidates.length}`);
    assert.deepEqual(result.rejected, [], JSON.stringify(result.rejected, null, 2));
  });

  it('has unique external ids and unique content', async () => {
    const { candidates } = await loadSeedCandidates(SEED_PATH);
    const ids = candidates.map((entry) => entry.externalId);
    assert.equal(new Set(ids).size, ids.length, 'duplicate externalId in the seed file');

    const titles = candidates.map((entry) => entry.title.toLowerCase().trim());
    assert.equal(new Set(titles).size, titles.length, 'duplicate title in the seed file');
  });

  it('uses only known categories and levels', async () => {
    const { candidates } = await loadSeedCandidates(SEED_PATH);
    for (const entry of candidates) {
      assert.ok(entry.category.length > 0);
      assert.ok(['beginner', 'intermediate', 'advanced'].includes(entry.difficulty));
      assert.ok(entry.source.name.length > 0);
    }
  });

  it('rejects a malformed seed file with a clear error', async () => {
    await assert.rejects(() => loadSeedCandidates(`${SEED_PATH}.missing`), /ENOENT|no such file/u);
  });
});

describe('loadRemoteSources', () => {
  it('returns an empty list when the file is missing', async () => {
    assert.deepEqual(await loadRemoteSources('/nonexistent/sources.json'), []);
  });

  it('reads the shipped empty source list', async () => {
    const path = fileURLToPath(new URL('../../config/sources.json', import.meta.url));
    assert.deepEqual(await loadRemoteSources(path), []);
  });
});

describe('fetchRemoteJson', () => {
  let server: Server;
  let baseUrl = '';

  before(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      switch (url.pathname) {
        case '/ok':
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ tips: [validEntry()] }));
          break;
        case '/array':
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify([validEntry()]));
          break;
        case '/html':
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<html></html>');
          break;
        case '/badjson':
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{ not json');
          break;
        case '/huge':
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ tips: [], padding: 'x'.repeat(200_000) }));
          break;
        case '/redirect':
          res.writeHead(302, { location: '/ok' });
          res.end();
          break;
        default:
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end('{"error":"nope"}');
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const options = { timeoutMs: 5_000, maxBytes: 50_000 };

  it('parses a JSON object payload', async () => {
    const payload = await fetchRemoteJson(`${baseUrl}/ok`, options);
    assert.equal(parseCandidates(payload).candidates.length, 1);
  });

  it('parses a JSON array payload', async () => {
    const payload = await fetchRemoteJson(`${baseUrl}/array`, options);
    assert.equal(parseCandidates(payload).candidates.length, 1);
  });

  it('follows a redirect', async () => {
    const payload = await fetchRemoteJson(`${baseUrl}/redirect`, options);
    assert.equal(parseCandidates(payload).candidates.length, 1);
  });

  it('rejects a non-JSON content type', async () => {
    await assert.rejects(() => fetchRemoteJson(`${baseUrl}/html`, options), /Expected a JSON response/u);
  });

  it('rejects an unparsable body', async () => {
    await assert.rejects(() => fetchRemoteJson(`${baseUrl}/badjson`, options), /not valid JSON/u);
  });

  it('rejects a response over the size ceiling', async () => {
    await assert.rejects(
      () => fetchRemoteJson(`${baseUrl}/huge`, { timeoutMs: 5_000, maxBytes: 10_000 }),
      /exceeded the 10000 byte limit|over the 10000 byte limit/u,
    );
  });

  it('rejects a non-2xx status', async () => {
    await assert.rejects(() => fetchRemoteJson(`${baseUrl}/missing`, options), /HTTP 404/u);
  });
});

describe('runCollection', () => {
  let harness: TestDatabase;

  before(() => {
    harness = createTestDatabase();
  });

  after(() => {
    harness.close();
  });

  function deps(overrides: Record<string, unknown> = {}) {
    return {
      db: harness.db,
      repository: harness.repository,
      logger: silentLogger(),
      seedPath: SEED_PATH,
      sourcesPath: '/nonexistent/sources.json',
      allowRemote: false,
      timeoutMs: 5_000,
      maxBytes: 1_000_000,
      ...overrides,
    };
  }

  it('ingests the curated seed into an empty database', async () => {
    const report = await runCollection(deps());
    assert.equal(report.dryRun, false);
    assert.ok(report.totals.inserted >= 80, `inserted ${report.totals.inserted}`);
    assert.equal(report.totals.rejected, 0);
    assert.equal(report.sources[0]?.source, 'seed:curated');
    assert.equal(report.sources[0]?.error, undefined);
  });

  it('is idempotent: a second run inserts nothing new', async () => {
    const before = harness.repository.countAll();
    const report = await runCollection(deps());
    assert.equal(report.totals.inserted, 0);
    assert.ok(report.totals.duplicates >= 80);
    assert.equal(harness.repository.countAll(), before);
  });

  it('rolls everything back on a dry run', async () => {
    const fresh = createTestDatabase();
    try {
      const report = await runCollection({ ...deps(), db: fresh.db, repository: fresh.repository }, { dryRun: true });
      assert.equal(report.dryRun, true);
      assert.ok(report.totals.inserted >= 80);
      assert.equal(fresh.repository.countAll(), 0, 'dry run must not persist rows');
      assert.equal(recentIngestRuns(fresh.db).length, 0, 'dry run must not persist ingest records');
    } finally {
      fresh.close();
    }
  });

  it('records an ingest run for observability', () => {
    const runs = recentIngestRuns(harness.db, 5);
    assert.ok(runs.length >= 1);
    assert.equal(runs[0]?.['source'], 'seed:curated');
    assert.ok(Number(runs[0]?.['inserted']) >= 0);
  });

  it('reports a missing seed file as a source failure without throwing', async () => {
    const fresh = createTestDatabase();
    try {
      const report = await runCollection({
        ...deps(),
        db: fresh.db,
        repository: fresh.repository,
        seedPath: '/definitely/missing.json',
      });
      assert.ok(report.sources[0]?.error);
      assert.equal(report.totals.inserted, 0);
    } finally {
      fresh.close();
    }
  });

  it('ignores remote sources when remote collection is disabled', async () => {
    const fresh = createTestDatabase();
    try {
      const report = await runCollection({
        ...deps(),
        db: fresh.db,
        repository: fresh.repository,
        allowRemote: false,
      });
      assert.equal(report.sources.filter((source) => source.source.startsWith('remote:')).length, 0);
    } finally {
      fresh.close();
    }
  });

  it('inserts candidate rows supplied directly, marking duplicates', () => {
    const fresh = createTestDatabase();
    try {
      const first = fresh.repository.insertMany([candidate({ title: 'Direct insert probe', body: 'Body for the direct insert probe, comfortably longer than the minimum length.' })]);
      const second = fresh.repository.insertMany([candidate({ title: 'Direct insert probe', body: 'Body for the direct insert probe, comfortably longer than the minimum length.' })]);
      assert.equal(first.inserted, 1);
      assert.equal(second.inserted, 0);
      assert.equal(second.duplicates, 1);
    } finally {
      fresh.close();
    }
  });
});
