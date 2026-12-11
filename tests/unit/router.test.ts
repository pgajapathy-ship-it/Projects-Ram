import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRouter } from '../../src/app/router.ts';

const ok = () => ({ status: 200, body: { ok: true } });

function buildRouter() {
  const router = createRouter();
  router.get('/api/v1/tips', ok);
  router.post('/api/v1/tips', ok);
  router.get('/api/v1/tips/random', ok);
  router.get('/api/v1/tips/:identifier', ok);
  router.post('/api/v1/tips/:identifier/vote', ok);
  router.get('/health', ok);
  return router;
}

describe('router matching', () => {
  it('matches a static path', () => {
    const result = buildRouter().resolve('GET', '/health');
    assert.equal(result.kind, 'matched');
  });

  it('matches a parameterised path and decodes the segment', () => {
    const result = buildRouter().resolve('GET', '/api/v1/tips/never-share%20seed');
    assert.equal(result.kind, 'matched');
    if (result.kind === 'matched') {
      assert.equal(result.params['identifier'], 'never-share seed');
    }
  });

  it('prefers a static segment over a parameter of the same shape', () => {
    const result = buildRouter().resolve('GET', '/api/v1/tips/random');
    assert.equal(result.kind, 'matched');
    if (result.kind === 'matched') {
      assert.equal(result.route.pattern, '/api/v1/tips/random');
    }
  });

  it('ignores a trailing slash', () => {
    assert.equal(buildRouter().resolve('GET', '/health/').kind, 'matched');
  });

  it('collapses duplicate slashes', () => {
    assert.equal(buildRouter().resolve('GET', '//health').kind, 'matched');
  });

  it('returns not-found for an unknown path', () => {
    assert.equal(buildRouter().resolve('GET', '/nope').kind, 'not-found');
  });

  it('returns method-not-allowed with the allowed verbs', () => {
    const result = buildRouter().resolve('DELETE', '/api/v1/tips');
    assert.equal(result.kind, 'method-not-allowed');
    if (result.kind === 'method-not-allowed') {
      assert.deepEqual([...result.allow].sort(), ['GET', 'OPTIONS', 'POST']);
    }
  });

  it('does not match a path with the wrong segment count', () => {
    assert.equal(buildRouter().resolve('GET', '/api/v1/tips/a/b').kind, 'not-found');
  });

  it('lists allowed methods for preflight', () => {
    const allow = buildRouter().options('/api/v1/tips/:identifier/vote');
    assert.deepEqual(allow, ['POST', 'OPTIONS']);
  });

  it('returns no methods for an unknown path', () => {
    assert.deepEqual(buildRouter().options('/nothing/here'), []);
  });

  it('exposes its registered routes', () => {
    const routes = buildRouter().routes;
    assert.ok(routes.length >= 6);
    assert.ok(routes.every((route) => typeof route.pattern === 'string'));
  });
});
