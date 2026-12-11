import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createCapturingSink, Logger, parseLogLevel } from '../../src/shared/logger.ts';

function makeLogger(level: 'debug' | 'info' | 'warn' | 'error' = 'debug') {
  const capture = createCapturingSink();
  return { logger: new Logger({ level, sink: capture.sink }), capture };
}

describe('Logger', () => {
  it('emits one valid JSON object per line', () => {
    const { logger, capture } = makeLogger();
    logger.info('hello', { a: 1 });
    logger.warn('world');

    assert.equal(capture.lines.length, 2);
    const first = JSON.parse(capture.lines[0] ?? '') as Record<string, unknown>;
    assert.equal(first['msg'], 'hello');
    assert.equal(first['level'], 'info');
    assert.equal(first['a'], 1);
    assert.ok(typeof first['ts'] === 'string');
  });

  it('respects the configured level', () => {
    const { logger, capture } = makeLogger('warn');
    logger.debug('skipped');
    logger.info('skipped');
    logger.warn('kept');
    logger.error('kept');

    assert.equal(capture.lines.length, 2);
  });

  it('redacts sensitive-looking keys', () => {
    const { logger, capture } = makeLogger();
    logger.info('auth attempt', {
      password: 'hunter2',
      seedPhrase: 'abandon ability able',
      authorization: 'Bearer abc',
      apiKey: 'k',
      token: 't',
      safe: 'visible',
    });

    const record = JSON.parse(capture.lines[0] ?? '') as Record<string, unknown>;
    assert.equal(record['password'], '[REDACTED]');
    assert.equal(record['seedPhrase'], '[REDACTED]');
    assert.equal(record['authorization'], '[REDACTED]');
    assert.equal(record['apiKey'], '[REDACTED]');
    assert.equal(record['token'], '[REDACTED]');
    assert.equal(record['safe'], 'visible');
  });

  it('redacts nested keys too', () => {
    const { logger, capture } = makeLogger();
    logger.info('nested', { outer: { inner: { privateKey: 'x', keep: 1 } } });

    const record = JSON.parse(capture.lines[0] ?? '') as { outer: { inner: Record<string, unknown> } };
    assert.equal(record.outer.inner['privateKey'], '[REDACTED]');
    assert.equal(record.outer.inner['keep'], 1);
  });

  it('merges child bindings', () => {
    const { logger, capture } = makeLogger();
    logger.child({ requestId: 'r1' }).child({ path: '/x' }).info('request');

    const record = JSON.parse(capture.lines[0] ?? '') as Record<string, unknown>;
    assert.equal(record['requestId'], 'r1');
    assert.equal(record['path'], '/x');
  });

  it('serialises errors including their cause', () => {
    const { logger, capture } = makeLogger();
    const cause = new Error('root cause');
    logger.error('failed', { error: new Error('wrapper', { cause }) });

    const record = JSON.parse(capture.lines[0] ?? '') as {
      error: { message: string; stack: string; cause: { message: string } };
    };
    assert.equal(record.error.message, 'wrapper');
    assert.ok(record.error.stack.length > 0);
    assert.equal(record.error.cause.message, 'root cause');
  });

  it('never throws on circular context', () => {
    const { logger, capture } = makeLogger();
    const circular: Record<string, unknown> = { name: 'loop' };
    circular['self'] = circular;

    assert.doesNotThrow(() => logger.info('circular', { circular }));
    assert.equal(capture.lines.length, 1);
  });
});

describe('parseLogLevel', () => {
  it('accepts known levels case-insensitively', () => {
    assert.equal(parseLogLevel('DEBUG'), 'debug');
    assert.equal(parseLogLevel(' warn '), 'warn');
  });

  it('falls back for unknown or missing values', () => {
    assert.equal(parseLogLevel('verbose', 'error'), 'error');
    assert.equal(parseLogLevel(undefined, 'info'), 'info');
  });
});
