import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { describe, it } from 'node:test';
import { AppError } from '../../src/shared/errors.ts';
import {
  accepted,
  clientIp,
  created,
  envelope,
  json,
  noContent,
  normaliseIp,
  normalisePath,
  ok,
  readJsonBody,
} from '../../src/app/http.ts';

/** Builds the smallest object that satisfies `readJsonBody`. */
function fakeRequest(options: {
  method?: string;
  body?: string;
  headers?: Record<string, string>;
  remoteAddress?: string;
}): IncomingMessage {
  const stream = Readable.from(options.body === undefined ? [] : [Buffer.from(options.body, 'utf8')]);
  const request = stream as unknown as IncomingMessage & { socket: { remoteAddress?: string } };
  Object.assign(request, {
    method: options.method ?? 'POST',
    headers: options.headers ?? { 'content-type': 'application/json' },
    socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' },
    resume: () => {},
  });
  return request;
}

describe('normalisePath', () => {
  it('collapses duplicate slashes and strips a trailing slash', () => {
    assert.equal(normalisePath('/a//b/'), '/a/b');
  });

  it('preserves the root path', () => {
    assert.equal(normalisePath('/'), '/');
  });

  it('leaves a clean path alone', () => {
    assert.equal(normalisePath('/api/v1/tips'), '/api/v1/tips');
  });
});

describe('normaliseIp', () => {
  it('unwraps IPv4-mapped IPv6 addresses', () => {
    assert.equal(normaliseIp('::ffff:127.0.0.1'), '127.0.0.1');
  });

  it('strips a zone index', () => {
    assert.equal(normaliseIp('fe80::1%eth0'), 'fe80::1');
  });

  it('falls back for a missing address', () => {
    assert.equal(normaliseIp(undefined), 'unknown');
  });
});

describe('clientIp', () => {
  it('uses the socket address by default', () => {
    assert.equal(clientIp(fakeRequest({ remoteAddress: '10.0.0.9' }), false), '10.0.0.9');
  });

  it('ignores x-forwarded-for unless trust proxy is enabled', () => {
    const request = fakeRequest({ remoteAddress: '10.0.0.9', headers: { 'x-forwarded-for': '1.2.3.4' } });
    assert.equal(clientIp(request, false), '10.0.0.9');
  });

  it('honours the first x-forwarded-for entry when trusted', () => {
    const request = fakeRequest({
      remoteAddress: '10.0.0.9',
      headers: { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' },
    });
    assert.equal(clientIp(request, true), '1.2.3.4');
  });
});

describe('response envelopes', () => {
  it('wraps data in the success envelope', () => {
    assert.deepEqual(envelope('x'), { success: true, data: 'x' });
  });

  it('includes meta only when provided', () => {
    assert.deepEqual(envelope('x', { page: 1 }), { success: true, data: 'x', meta: { page: 1 } });
    assert.equal(Object.hasOwn(envelope('x'), 'meta'), false);
  });

  it('builds the expected status codes', () => {
    assert.equal(ok('x').status, 200);
    assert.equal(created('x').status, 201);
    assert.equal(created('x', '/api/v1/tips/y').headers?.['location'], '/api/v1/tips/y');
    assert.equal(accepted('x').status, 202);
    assert.equal(noContent().status, 204);
    assert.equal(noContent().body, undefined);
  });

  it('carries custom headers through json()', () => {
    assert.deepEqual(json(200, { a: 1 }, { 'x-custom': 'v' }).headers, { 'x-custom': 'v' });
  });
});

describe('readJsonBody', () => {
  it('parses a JSON body', async () => {
    const body = await readJsonBody(fakeRequest({ body: '{"a":1}' }), 1024);
    assert.deepEqual(body, { a: 1 });
  });

  it('returns undefined for an empty body', async () => {
    assert.equal(await readJsonBody(fakeRequest({ body: '' }), 1024), undefined);
  });

  it('returns undefined for methods that cannot carry a body', async () => {
    assert.equal(await readJsonBody(fakeRequest({ method: 'GET', body: '{"a":1}' }), 1024), undefined);
  });

  it('rejects invalid JSON with a 400', async () => {
    await assert.rejects(
      () => readJsonBody(fakeRequest({ body: '{not json' }), 1024),
      (error: unknown) => error instanceof AppError && error.statusCode === 400,
    );
  });

  it('rejects a body over the limit with a 413', async () => {
    await assert.rejects(
      () => readJsonBody(fakeRequest({ body: JSON.stringify({ big: 'x'.repeat(500) }) }), 100),
      (error: unknown) => error instanceof AppError && error.statusCode === 413,
    );
  });

  it('rejects an over-limit content-length before reading', async () => {
    await assert.rejects(
      () => readJsonBody(fakeRequest({ body: '{}', headers: { 'content-type': 'application/json', 'content-length': '999999' } }), 100),
      (error: unknown) => error instanceof AppError && error.statusCode === 413,
    );
  });

  it('rejects a non-JSON content type with a 415', async () => {
    await assert.rejects(
      () => readJsonBody(fakeRequest({ body: 'a=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } }), 1024),
      (error: unknown) => error instanceof AppError && error.statusCode === 415,
    );
  });
});
