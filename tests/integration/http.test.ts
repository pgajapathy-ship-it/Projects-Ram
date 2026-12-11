/**
 * End-to-end HTTP tests.
 *
 * These boot the real application on an ephemeral port — the same router,
 * middleware, validation, static server and SQLite storage used in production —
 * and exercise the public surface over a real socket.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startTestApp, type TestApp } from '../helpers/app.ts';
import { candidate } from '../helpers/database.ts';
import type { Tip } from '../../src/modules/tips/tip.types.ts';

interface Envelope<T> {
  success: boolean;
  data: T;
  meta?: Record<string, unknown>;
}

interface ErrorEnvelope {
  success: boolean;
  error: { code: string; message: string; details?: { issues?: { path: string; message: string }[] } };
}

function seed(app: TestApp, overrides: Parameters<typeof candidate>[0] = {}): Tip {
  const result = app.core.repository.insert(candidate(overrides));
  assert.ok(result.tip, 'seed insert failed');
  return result.tip;
}

describe('HTTP surface', () => {
  let app: TestApp;

  before(async () => {
    app = await startTestApp();
  });

  after(async () => {
    await app.close();
  });

  describe('service endpoints', () => {
    it('reports liveness on /health', async () => {
      const { status, body } = await app.json<Envelope<{ status: string; version: string }>>('/health');
      assert.equal(status, 200);
      assert.equal(body.success, true);
      assert.equal(body.data.status, 'ok');
      assert.equal(body.data.version, '1.0.0');
    });

    it('reports readiness on /ready', async () => {
      const { status, body } = await app.json<Envelope<{ status: string; detail: string }>>('/ready');
      assert.equal(status, 200);
      assert.equal(body.data.status, 'ready');
      assert.match(body.data.detail, /database reachable/u);
    });

    it('serves service metadata listing the API routes', async () => {
      const { status, body } = await app.json<Envelope<{ endpoints: string[]; apiBase: string }>>('/api/v1/meta');
      assert.equal(status, 200);
      assert.equal(body.data.apiBase, '/api/v1');
      assert.ok(body.data.endpoints.some((entry) => entry === 'GET /api/v1/tips'));
      assert.ok(body.data.endpoints.some((entry) => entry === 'POST /api/v1/tips'));
    });

    it('serves an OpenAPI 3.1 document', async () => {
      const { status, body } = await app.json<Envelope<{ openapi: string; paths: Record<string, unknown> }>>(
        '/api/v1/openapi.json',
      );
      assert.equal(status, 200);
      assert.equal(body.data.openapi, '3.1.0');
      assert.ok(Object.hasOwn(body.data.paths, '/api/v1/tips'));
      assert.ok(Object.hasOwn(body.data.paths, '/api/v1/tips/{identifier}/vote'));
    });

    it('serves corpus statistics', async () => {
      const { status, body } = await app.json<Envelope<{ publishedTips: number; categories: number }>>('/api/v1/stats');
      assert.equal(status, 200);
      assert.equal(body.data.categories, 11);
    });

    it('lists categories with counts', async () => {
      const { status, body } = await app.json<Envelope<{ id: string; label: string; count: number }[]>>(
        '/api/v1/categories',
      );
      assert.equal(status, 200);
      assert.equal(body.data.length, 11);
      assert.ok(body.data.every((entry) => typeof entry.label === 'string'));
    });

    it('lists tags and honours the limit parameter', async () => {
      const { status, body } = await app.json<Envelope<{ tag: string; count: number }[]>>('/api/v1/tags?limit=3');
      assert.equal(status, 200);
      assert.ok(body.data.length <= 3);
    });
  });

  describe('listing and reading tips', () => {
    let published: Tip;

    before(() => {
      published = seed(app, {
        title: 'Integration test published tip',
        body: 'Body for the integration test published tip, comfortably longer than the minimum length.',
        category: 'privacy',
        difficulty: 'advanced',
        tags: ['integration', 'privacy-test'],
      });
    });

    it('returns the published tip in the list with pagination metadata', async () => {
      const { status, body } = await app.json<Envelope<Tip[]>>('/api/v1/tips');
      assert.equal(status, 200);
      assert.ok(body.data.some((tip) => tip.slug === published.slug));
      assert.equal(body.meta?.['page'], 1);
      assert.ok(typeof body.meta?.['total'] === 'number');
      assert.ok(typeof body.meta?.['totalPages'] === 'number');
    });

    it('filters by category, difficulty and tag', async () => {
      const byCategory = await app.json<Envelope<Tip[]>>('/api/v1/tips?category=privacy');
      assert.ok(byCategory.body.data.every((tip) => tip.category === 'privacy'));

      const byDifficulty = await app.json<Envelope<Tip[]>>('/api/v1/tips?difficulty=advanced');
      assert.ok(byDifficulty.body.data.every((tip) => tip.difficulty === 'advanced'));

      const byTag = await app.json<Envelope<Tip[]>>('/api/v1/tips?tag=integration');
      assert.equal(byTag.body.data.length, 1);
    });

    it('searches full text and reports the resolved sort', async () => {
      const { body } = await app.json<Envelope<Tip[]>>('/api/v1/tips?q=integration%20published');
      assert.ok(body.data.length >= 1);
      assert.equal((body.meta?.['query'] as Record<string, unknown>)['sort'], 'relevance');
    });

    it('fetches a single tip by slug', async () => {
      const { status, body } = await app.json<Envelope<Tip>>(`/api/v1/tips/${published.slug}`);
      assert.equal(status, 200);
      assert.equal(body.data.id, published.id);
      assert.equal(body.data.categoryLabel, 'Privacy');
      assert.deepEqual(body.data.tags, ['integration', 'privacy-test']);
    });

    it('returns a random published tip', async () => {
      const { status, body } = await app.json<Envelope<Tip>>('/api/v1/tips/random');
      assert.equal(status, 200);
      assert.ok(body.data.slug.length > 0);
    });

    it('returns a 404 envelope for an unknown tip', async () => {
      const { status, body } = await app.json<ErrorEnvelope>('/api/v1/tips/not-a-real-tip');
      assert.equal(status, 404);
      assert.equal(body.success, false);
      assert.equal(body.error.code, 'NOT_FOUND');
    });

    it('rejects an invalid identifier with a 422', async () => {
      const { status, body } = await app.json<ErrorEnvelope>('/api/v1/tips/%20%20');
      assert.equal(status, 422);
      assert.equal(body.error.code, 'VALIDATION_ERROR');
    });

    it('rejects invalid query parameters with a 422 listing the issues', async () => {
      const { status, body } = await app.json<ErrorEnvelope>('/api/v1/tips?limit=9999&page=0&category=nope');
      assert.equal(status, 422);
      assert.equal(body.error.code, 'VALIDATION_ERROR');
      const paths = (body.error.details?.issues ?? []).map((issue) => issue.path);
      assert.ok(paths.includes('query.limit'));
      assert.ok(paths.includes('query.page'));
      assert.ok(paths.includes('query.category'));
    });
  });

  describe('submitting tips', () => {
    const validBody = {
      title: 'A community submitted integration tip',
      body: 'This body is submitted over HTTP and must be comfortably longer than the forty character minimum.',
      category: 'nodes',
      tags: ['integration'],
      source: { name: 'HTTP test' },
    };

    it('accepts a valid submission with 202 and queues it for review', async () => {
      const { status, body } = await app.json<Envelope<Tip>>('/api/v1/tips', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(validBody),
      });

      assert.equal(status, 202);
      assert.equal(body.data.status, 'pending');

      // A pending submission must not be readable or listable publicly.
      const fetched = await app.json<ErrorEnvelope>(`/api/v1/tips/${body.data.slug}`);
      assert.equal(fetched.status, 404);

      const listed = await app.json<Envelope<Tip[]>>('/api/v1/tips?tag=integration');
      assert.ok(!listed.body.data.some((tip) => tip.slug === body.data.slug));
    });

    it('rejects a duplicate submission with 409', async () => {
      const { status, body } = await app.json<ErrorEnvelope>('/api/v1/tips', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(validBody),
      });
      assert.equal(status, 409);
      assert.equal(body.error.code, 'CONFLICT');
    });

    it('ignores client-supplied score, status and id', async () => {
      const { status, body } = await app.json<Envelope<Tip>>('/api/v1/tips', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...validBody,
          title: 'A submission attempting privilege escalation',
          body: 'This submission tries to set score and status directly, which the validator must strip entirely.',
          score: 99999,
          status: 'published',
          id: 'attacker-controlled',
        }),
      });

      assert.equal(status, 202);
      assert.equal(body.data.score, 0);
      assert.equal(body.data.status, 'pending');
      assert.notEqual(body.data.id, 'attacker-controlled');
    });

    it('rejects a body that fails validation with 422 and field paths', async () => {
      const { status, body } = await app.json<ErrorEnvelope>('/api/v1/tips', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'short', body: 'tiny', category: 'bogus' }),
      });

      assert.equal(status, 422);
      const paths = (body.error.details?.issues ?? []).map((issue) => issue.path);
      assert.ok(paths.includes('body.title'));
      assert.ok(paths.includes('body.body'));
      assert.ok(paths.includes('body.category'));
    });

    it('rejects malformed JSON with 400', async () => {
      const { status, body } = await app.json<ErrorEnvelope>('/api/v1/tips', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{ not json',
      });
      assert.equal(status, 400);
      assert.equal(body.error.code, 'BAD_REQUEST');
    });

    it('rejects a non-JSON content type with 415', async () => {
      const { status, body } = await app.json<ErrorEnvelope>('/api/v1/tips', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'hello',
      });
      assert.equal(status, 415);
      assert.equal(body.error.code, 'UNSUPPORTED_MEDIA_TYPE');
    });

    it('rejects an oversized body with 413', async () => {
      const { status, body } = await app.json<ErrorEnvelope>('/api/v1/tips', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...validBody, title: 'x'.repeat(80_000) }),
      });
      assert.equal(status, 413);
      assert.equal(body.error.code, 'PAYLOAD_TOO_LARGE');
    });

    it('rejects an empty body with 422', async () => {
      const { status, body } = await app.json<ErrorEnvelope>('/api/v1/tips', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '',
      });
      assert.equal(status, 422);
      assert.equal(body.error.code, 'VALIDATION_ERROR');
    });
  });

  describe('voting', () => {
    let tip: Tip;

    before(() => {
      tip = seed(app, {
        title: 'Integration test votable tip',
        body: 'Body for the integration test votable tip, comfortably longer than the minimum length.',
      });
    });

    it('counts the first vote from a client', async () => {
      const { status, body } = await app.json<Envelope<{ counted: boolean; score: number }>>(
        `/api/v1/tips/${tip.slug}/vote`,
        { method: 'POST' },
      );
      assert.equal(status, 200);
      assert.equal(body.data.counted, true);
      assert.equal(body.data.score, 1);
    });

    it('does not count a repeat vote from the same client', async () => {
      const { status, body } = await app.json<Envelope<{ counted: boolean; score: number }>>(
        `/api/v1/tips/${tip.slug}/vote`,
        { method: 'POST' },
      );
      assert.equal(status, 200);
      assert.equal(body.data.counted, false);
      assert.equal(body.data.score, 1);
    });

    it('rejects a vote on an unknown tip with 404', async () => {
      const { status, body } = await app.json<ErrorEnvelope>('/api/v1/tips/no-such-tip/vote', { method: 'POST' });
      assert.equal(status, 404);
      assert.equal(body.error.code, 'NOT_FOUND');
    });
  });

  describe('method and path handling', () => {
    it('returns 405 with an Allow header for an unsupported verb', async () => {
      const response = await app.request('/api/v1/tips', { method: 'DELETE' });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get('allow'), 'GET, POST, OPTIONS');
      const body = (await response.json()) as ErrorEnvelope;
      assert.equal(body.error.code, 'METHOD_NOT_ALLOWED');
    });

    it('answers a CORS preflight with 204 and the allowed methods', async () => {
      const response = await app.request('/api/v1/tips', { method: 'OPTIONS' });
      assert.equal(response.status, 204);
      assert.equal(response.headers.get('allow'), 'GET, POST, OPTIONS');
    });

    it('returns a JSON 404 for an unknown API path', async () => {
      const response = await app.request('/api/v1/does-not-exist');
      assert.equal(response.status, 404);
      assert.match(response.headers.get('content-type') ?? '', /application\/json/u);
      const body = (await response.json()) as ErrorEnvelope;
      assert.equal(body.error.code, 'NOT_FOUND');
    });

    it('tolerates a trailing slash', async () => {
      const response = await app.request('/api/v1/stats/');
      assert.equal(response.status, 200);
    });
  });

  describe('security headers and request ids', () => {
    it('sets the hardening headers on every response', async () => {
      const response = await app.request('/health');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('x-frame-options'), 'DENY');
      assert.equal(response.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
      assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'self'/u);
    });

    it('generates a request id and echoes a well-formed one', async () => {
      const generated = await app.request('/health');
      assert.match(generated.headers.get('x-request-id') ?? '', /^[0-9a-f-]{36}$/u);

      const echoed = await app.request('/health', { headers: { 'x-request-id': 'trace-abc-123' } });
      assert.equal(echoed.headers.get('x-request-id'), 'trace-abc-123');
    });

    it('replaces a malformed request id rather than reflecting it', async () => {
      const response = await app.request('/health', { headers: { 'x-request-id': 'bad id with spaces' } });
      assert.notEqual(response.headers.get('x-request-id'), 'bad id with spaces');
    });

    it('exposes rate limit headers', async () => {
      const response = await app.request('/api/v1/stats');
      assert.ok(Number(response.headers.get('x-ratelimit-limit')) > 0);
      assert.ok(Number(response.headers.get('x-ratelimit-remaining')) >= 0);
    });

    it('never leaks a stack trace on a 404', async () => {
      const { body } = await app.json<ErrorEnvelope>('/api/v1/nope');
      const serialised = JSON.stringify(body);
      assert.equal(serialised.includes('    at '), false, 'response contained a stack frame');
      assert.equal(serialised.includes('src/'), false, 'response contained an internal path');
      assert.equal(serialised.includes('node_modules'), false, 'response contained a dependency path');
    });
  });

  describe('static UI', () => {
    it('serves the app shell at the root', async () => {
      const response = await app.request('/');
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') ?? '', /text\/html/u);
      const html = await response.text();
      assert.match(html, /Bitcoin Tips/u);
    });

    it('serves the stylesheet and the client script', async () => {
      const css = await app.request('/styles.css');
      assert.equal(css.status, 200);
      assert.match(css.headers.get('content-type') ?? '', /text\/css/u);

      const js = await app.request('/app.js');
      assert.equal(js.status, 200);
      assert.match(js.headers.get('content-type') ?? '', /text\/javascript/u);
    });

    it('serves the favicon as an image', async () => {
      const icon = await app.request('/favicon.svg');
      assert.equal(icon.status, 200);
      assert.match(icon.headers.get('content-type') ?? '', /image\/svg\+xml/u);
    });

    it('sends an ETag and answers a conditional request with 304', async () => {
      const first = await app.request('/styles.css');
      const etag = first.headers.get('etag');
      assert.ok(etag, 'expected an ETag');

      const second = await app.request('/styles.css', { headers: { 'if-none-match': etag ?? '' } });
      assert.equal(second.status, 304);
    });

    it('requires revalidation so a deploy is never served stale', async () => {
      // The UI assets are not content-hashed, so a long max-age would pin
      // clients to an old bundle after a deploy.
      const response = await app.request('/app.js');
      assert.equal(response.headers.get('cache-control'), 'no-cache');
    });

    it('answers HEAD with headers but no body', async () => {
      const response = await app.request('/', { method: 'HEAD' });
      assert.equal(response.status, 200);
      assert.ok(Number(response.headers.get('content-length')) > 0);
      assert.equal(await response.text(), '');
    });

    it('falls back to the app shell for an unknown client route', async () => {
      const response = await app.request('/some/deep/client/route');
      assert.equal(response.status, 200);
      assert.match(await response.text(), /Bitcoin Tips/u);
    });

    it('refuses a path traversal attempt', async () => {
      const response = await app.request('/%2e%2e%2f%2e%2e%2fpackage.json');
      assert.ok([403, 404].includes(response.status), `unexpected status ${response.status}`);
    });

    it('does not serve a file outside the public directory', async () => {
      const response = await app.request('/..%2fpackage.json');
      const text = await response.text();
      assert.equal(text.includes('"devDependencies"'), false, 'leaked package.json');
    });
  });

  describe('error envelope consistency', () => {
    it('uses the same envelope for every error class', async () => {
      const responses = await Promise.all([
        app.json<ErrorEnvelope>('/api/v1/nope'),
        app.json<ErrorEnvelope>('/api/v1/tips/%20'),
        app.json<ErrorEnvelope>('/api/v1/tips', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
      ]);

      for (const response of responses) {
        assert.equal(response.body.success, false);
        assert.ok(typeof response.body.error.code === 'string');
        assert.ok(typeof response.body.error.message === 'string');
      }
    });
  });
});

describe('rate limiting', () => {
  it('throttles a client that exceeds the limit and advertises Retry-After', async () => {
    const app = await startTestApp({
      env: { RATE_LIMIT_MAX_REQUESTS: '3', RATE_LIMIT_WINDOW_MS: '60000' },
    });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        const response = await app.request('/api/v1/stats');
        statuses.push(response.status);
        if (response.status === 429) {
          assert.ok(Number(response.headers.get('retry-after')) >= 1);
          const body = (await response.json()) as ErrorEnvelope;
          assert.equal(body.error.code, 'RATE_LIMITED');
        }
      }

      assert.equal(statuses.slice(0, 3).every((status) => status === 200), true);
      assert.equal(statuses[3], 429);
      assert.equal(statuses[4], 429);
    } finally {
      await app.close();
    }
  });

  it('never throttles the health and readiness probes', async () => {
    const app = await startTestApp({
      env: { RATE_LIMIT_MAX_REQUESTS: '2', RATE_LIMIT_WINDOW_MS: '60000' },
    });
    try {
      for (let i = 0; i < 6; i += 1) {
        const response = await app.request('/health');
        assert.equal(response.status, 200);
      }
    } finally {
      await app.close();
    }
  });
});

describe('CORS policy', () => {
  it('echoes a listed origin', async () => {
    const app = await startTestApp({ env: { CORS_ORIGINS: 'https://allowed.test' } });
    try {
      const response = await app.request('/api/v1/stats', { headers: { origin: 'https://allowed.test' } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('access-control-allow-origin'), 'https://allowed.test');
    } finally {
      await app.close();
    }
  });

  it('rejects an unlisted origin with 403', async () => {
    const app = await startTestApp({ env: { CORS_ORIGINS: 'https://allowed.test' } });
    try {
      const response = await app.request('/api/v1/stats', { headers: { origin: 'https://evil.test' } });
      assert.equal(response.status, 403);
      const body = (await response.json()) as ErrorEnvelope;
      assert.equal(body.error.code, 'FORBIDDEN');
    } finally {
      await app.close();
    }
  });

  it('allows non-browser clients that send no Origin', async () => {
    const app = await startTestApp({ env: { CORS_ORIGINS: 'https://allowed.test' } });
    try {
      const response = await app.request('/api/v1/stats');
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    } finally {
      await app.close();
    }
  });

  it('can be configured to serve no UI at all', async () => {
    const app = await startTestApp({ serveUi: false });
    try {
      const root = await app.request('/');
      assert.equal(root.status, 404);
      const api = await app.request('/api/v1/stats');
      assert.equal(api.status, 200);
    } finally {
      await app.close();
    }
  });
});
