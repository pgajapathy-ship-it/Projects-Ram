import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRateLimiter, resolveCors, searchParamsToObject, SECURITY_HEADERS } from '../../src/app/security.ts';

describe('resolveCors', () => {
  const allowed = ['https://example.com', 'https://app.example.com'];

  it('allows a request with no Origin header (same-origin, curl, server-to-server)', () => {
    const decision = resolveCors(undefined, allowed);
    assert.equal(decision.allowed, true);
    assert.deepEqual(decision.headers, {});
  });

  it('echoes a listed origin and varies on it', () => {
    const decision = resolveCors('https://example.com', allowed);
    assert.equal(decision.allowed, true);
    assert.equal(decision.headers['access-control-allow-origin'], 'https://example.com');
    assert.equal(decision.headers['vary'], 'origin');
  });

  it('matches the origin case-insensitively', () => {
    assert.equal(resolveCors('https://EXAMPLE.com', allowed).allowed, true);
  });

  it('rejects an unlisted origin', () => {
    assert.equal(resolveCors('https://evil.example', allowed).allowed, false);
  });

  it('rejects every cross-origin request when the allow-list is empty', () => {
    assert.equal(resolveCors('https://example.com', []).allowed, false);
  });

  it('sends a wildcard without credentials when configured', () => {
    const decision = resolveCors('https://anything.test', ['*']);
    assert.equal(decision.allowed, true);
    assert.equal(decision.headers['access-control-allow-origin'], '*');
    assert.equal(decision.headers['vary'], undefined);
    assert.equal(decision.headers['access-control-allow-credentials'], undefined);
  });
});

describe('createRateLimiter', () => {
  it('allows up to the limit then blocks with a retry hint', () => {
    const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 3 });

    assert.equal(limiter.check('ip').allowed, true);
    assert.equal(limiter.check('ip').allowed, true);
    const third = limiter.check('ip');
    assert.equal(third.allowed, true);
    assert.equal(third.remaining, 0);

    const fourth = limiter.check('ip');
    assert.equal(fourth.allowed, false);
    assert.ok(fourth.retryAfterSeconds >= 1);
    assert.equal(fourth.limit, 3);
  });

  it('tracks each key independently', () => {
    const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 1 });
    assert.equal(limiter.check('a').allowed, true);
    assert.equal(limiter.check('a').allowed, false);
    assert.equal(limiter.check('b').allowed, true);
  });

  it('resets after the window elapses', async () => {
    const limiter = createRateLimiter({ windowMs: 30, maxRequests: 1 });
    assert.equal(limiter.check('ip').allowed, true);
    assert.equal(limiter.check('ip').allowed, false);

    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.equal(limiter.check('ip').allowed, true);
  });

  it('sweeps expired buckets', async () => {
    const limiter = createRateLimiter({ windowMs: 20, maxRequests: 5 });
    limiter.check('a');
    limiter.check('b');
    assert.equal(limiter.size, 2);

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(limiter.sweep(), 2);
    assert.equal(limiter.size, 0);
  });

  it('stays bounded by evicting when at capacity', () => {
    const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 5, maxKeys: 3 });
    for (let i = 0; i < 50; i += 1) {
      limiter.check(`ip-${i}`);
    }
    assert.ok(limiter.size <= 3, `size was ${limiter.size}`);
  });

  it('does not let a flood of new keys reset an active counter at capacity', () => {
    // Regression: eviction must drop the most-stale bucket, never a live one.
    // Before the fix, inserting new keys at capacity deleted the oldest-inserted
    // bucket, which reset a blocked client's counter and bypassed the limit.
    const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 2, maxKeys: 16 });

    // An abusive client exhausts its budget.
    assert.equal(limiter.check('attacker').allowed, true);
    assert.equal(limiter.check('attacker').allowed, true);
    assert.equal(limiter.check('attacker').allowed, false, 'attacker should be blocked');

    // The attacker floods the limiter with fresh keys to force eviction.
    for (let i = 0; i < 100; i += 1) {
      limiter.check(`sock-${i}`);
    }

    // The attacker's counter must survive the eviction storm.
    assert.equal(
      limiter.check('attacker').allowed,
      false,
      'a flood of new keys must not reset a blocked client',
    );
  });
});

describe('searchParamsToObject', () => {
  it('drops empty values', () => {
    const params = new URLSearchParams('a=1&b=&c=three');
    assert.deepEqual(searchParamsToObject(params), { a: '1', c: 'three' });
  });

  it('keeps the first value of a repeated key', () => {
    const params = new URLSearchParams('a=1&a=2');
    assert.deepEqual(searchParamsToObject(params), { a: '1' });
  });
});

describe('SECURITY_HEADERS', () => {
  it('locks down framing, sniffing and object embedding', () => {
    assert.equal(SECURITY_HEADERS['x-content-type-options'], 'nosniff');
    assert.equal(SECURITY_HEADERS['x-frame-options'], 'DENY');
    assert.match(SECURITY_HEADERS['content-security-policy'] ?? '', /object-src 'none'/u);
    assert.match(SECURITY_HEADERS['content-security-policy'] ?? '', /frame-ancestors 'none'/u);
    assert.match(SECURITY_HEADERS['content-security-policy'] ?? '', /script-src 'self'/u);
  });
});
