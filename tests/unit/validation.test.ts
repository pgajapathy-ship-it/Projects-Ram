import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AppError } from '../../src/shared/errors.ts';
import {
  arraySchema,
  booleanSchema,
  defaultSchema,
  integerSchema,
  literalSchema,
  objectSchema,
  optionalSchema,
  parseOrThrow,
  stringSchema,
  tryParse,
} from '../../src/shared/validation.ts';

describe('stringSchema', () => {
  it('trims and accepts valid input', () => {
    assert.equal(parseOrThrow(stringSchema(), '  hello  '), 'hello');
  });

  it('enforces minimum length', () => {
    const result = tryParse(stringSchema({ min: 5 }), 'abc', 'title');
    assert.equal(result.ok, false);
    assert.equal(result.issues[0]?.path, 'title');
  });

  it('enforces maximum length', () => {
    assert.equal(tryParse(stringSchema({ max: 3 }), 'abcd').ok, false);
  });

  it('rejects non-strings', () => {
    assert.equal(tryParse(stringSchema(), 42).ok, false);
    assert.equal(tryParse(stringSchema(), null).ok, false);
  });

  it('enforces a pattern with a custom hint', () => {
    const schema = stringSchema({ pattern: /^[a-z]+$/u, patternHint: 'lowercase only' });
    const result = tryParse(schema, 'ABC');
    assert.equal(result.ok, false);
    assert.equal(result.issues[0]?.message, 'lowercase only');
  });
});

describe('integerSchema', () => {
  it('accepts numbers and numeric strings', () => {
    assert.equal(parseOrThrow(integerSchema(), 7), 7);
    assert.equal(parseOrThrow(integerSchema(), '7'), 7);
  });

  it('rejects fractional values', () => {
    assert.equal(tryParse(integerSchema(), '7.5').ok, false);
    assert.equal(tryParse(integerSchema(), 7.5).ok, false);
  });

  it('enforces bounds', () => {
    assert.equal(tryParse(integerSchema({ min: 1 }), 0).ok, false);
    assert.equal(tryParse(integerSchema({ max: 10 }), 11).ok, false);
  });
});

describe('booleanSchema', () => {
  it('accepts real booleans and common string forms', () => {
    assert.equal(parseOrThrow(booleanSchema(), true), true);
    assert.equal(parseOrThrow(booleanSchema(), 'false'), false);
    assert.equal(parseOrThrow(booleanSchema(), '1'), true);
  });

  it('rejects anything else', () => {
    assert.equal(tryParse(booleanSchema(), 'maybe').ok, false);
  });
});

describe('literalSchema', () => {
  it('accepts a listed value and rejects others', () => {
    const schema = literalSchema(['a', 'b']);
    assert.equal(parseOrThrow(schema, 'a'), 'a');
    assert.equal(tryParse(schema, 'c').ok, false);
  });

  it('lists the allowed values in the message', () => {
    const result = tryParse(literalSchema(['x', 'y']), 'z');
    assert.match(result.issues[0]?.message ?? '', /x, y/u);
  });
});

describe('modifiers', () => {
  it('optional passes undefined, null and empty string through', () => {
    const schema = optionalSchema(stringSchema());
    assert.equal(parseOrThrow(schema, undefined), undefined);
    assert.equal(parseOrThrow(schema, null), undefined);
    assert.equal(parseOrThrow(schema, ''), undefined);
    assert.equal(parseOrThrow(schema, 'ok'), 'ok');
  });

  it('default substitutes for absent values', () => {
    const schema = defaultSchema(stringSchema(), 'fallback');
    assert.equal(parseOrThrow(schema, undefined), 'fallback');
    assert.equal(parseOrThrow(schema, ''), 'fallback');
    assert.equal(parseOrThrow(schema, 'given'), 'given');
  });
});

describe('arraySchema', () => {
  it('accepts arrays', () => {
    assert.deepEqual(parseOrThrow(arraySchema(stringSchema()), ['a', 'b']), ['a', 'b']);
  });

  it('splits comma-separated strings', () => {
    assert.deepEqual(parseOrThrow(arraySchema(stringSchema({ trim: true })), 'a, b ,c'), ['a', 'b', 'c']);
  });

  it('deduplicates case-insensitively when asked', () => {
    assert.deepEqual(parseOrThrow(arraySchema(stringSchema(), { unique: true }), ['A', 'a', 'b']), ['A', 'b']);
  });

  it('enforces max length', () => {
    assert.equal(tryParse(arraySchema(stringSchema(), { max: 2 }), ['a', 'b', 'c']).ok, false);
  });

  it('reports the failing index in the path', () => {
    const result = tryParse(arraySchema(stringSchema({ min: 3 })), ['valid', 'x']);
    assert.equal(result.ok, false);
    assert.equal(result.issues[0]?.path, 'input[1]');
  });

  it('rejects non-arrays', () => {
    assert.equal(tryParse(arraySchema(stringSchema()), 5).ok, false);
  });
});

describe('objectSchema', () => {
  const schema = objectSchema({
    name: stringSchema({ min: 2 }),
    age: defaultSchema(integerSchema({ min: 0 }), 0),
  });

  it('parses valid objects and applies defaults', () => {
    assert.deepEqual(parseOrThrow(schema, { name: 'ab' }), { name: 'ab', age: 0 });
  });

  it('strips unknown keys by default', () => {
    const result = parseOrThrow(schema, { name: 'ab', admin: true });
    assert.deepEqual(Object.keys(result), ['name', 'age']);
  });

  it('can reject unknown keys instead', () => {
    const strict = objectSchema({ a: stringSchema() }, { unknownKeys: 'error' });
    const result = tryParse(strict, { a: 'x', b: 'y' });
    assert.equal(result.ok, false);
    assert.equal(result.issues[0]?.path, 'input.b');
  });

  it('nests issue paths', () => {
    const result = tryParse(schema, { name: 'a' });
    assert.equal(result.issues[0]?.path, 'input.name');
  });

  it('rejects arrays and null', () => {
    assert.equal(tryParse(schema, []).ok, false);
    assert.equal(tryParse(schema, null).ok, false);
  });

  it('accumulates every issue rather than stopping at the first', () => {
    const result = tryParse(schema, { name: 'a', age: -1 });
    assert.equal(result.issues.length, 2);
  });
});

describe('parseOrThrow', () => {
  it('throws a 422 AppError carrying the issues', () => {
    assert.throws(
      () => parseOrThrow(stringSchema({ min: 5 }), 'ab', 'query'),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.equal(error.statusCode, 422);
        assert.equal(error.code, 'VALIDATION_ERROR');
        return true;
      },
    );
  });
});
