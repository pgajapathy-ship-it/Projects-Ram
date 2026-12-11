/**
 * Tiny runtime validation engine.
 *
 * TypeScript types vanish at runtime, so every value that crosses a trust
 * boundary (HTTP query strings, request bodies, ingested feed payloads, database
 * rows) is validated here before it reaches business logic.
 *
 * Design notes:
 *  - Errors are *accumulated*, not thrown on first failure, so clients receive
 *    every problem in one response.
 *  - Parsers never mutate their input.
 *  - Only JSON-representable output is produced, which keeps the API contract
 *    honest and prevents prototype-pollution vectors from smuggled objects.
 */

import { validationError, type ValidationIssue } from './errors.ts';

export interface ParseContext {
  /** Dotted path of the value currently being parsed, e.g. `body.tags[0]`. */
  path: string;
  issues: ValidationIssue[];
}

export interface Schema<T> {
  readonly kind: string;
  /** Returns the parsed value, or `undefined` after recording an issue. */
  parse(input: unknown, ctx: ParseContext): T | undefined;
}

export type SchemaType<S> = S extends Schema<infer T> ? T : never;

function record(ctx: ParseContext, message: string): undefined {
  ctx.issues.push({ path: ctx.path || '(root)', message });
  return undefined;
}

function child(ctx: ParseContext, segment: string): ParseContext {
  return { path: ctx.path ? `${ctx.path}.${segment}` : segment, issues: ctx.issues };
}

function index(ctx: ParseContext, i: number): ParseContext {
  return { path: `${ctx.path}[${i}]`, issues: ctx.issues };
}

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

export interface StringOptions {
  readonly min?: number;
  readonly max?: number;
  readonly trim?: boolean;
  readonly pattern?: RegExp;
  readonly patternHint?: string;
}

export function stringSchema(options: StringOptions = {}): Schema<string> {
  const { min = 0, max = Number.MAX_SAFE_INTEGER, trim = true, pattern, patternHint } = options;
  return {
    kind: 'string',
    parse(input, ctx) {
      if (typeof input !== 'string') return record(ctx, 'must be a string');
      const value = trim ? input.trim() : input;
      if (value.length < min) return record(ctx, `must be at least ${min} characters`);
      if (value.length > max) return record(ctx, `must be at most ${max} characters`);
      if (pattern && !pattern.test(value)) {
        return record(ctx, patternHint ?? 'has an invalid format');
      }
      return value;
    },
  };
}

export interface IntegerOptions {
  readonly min?: number;
  readonly max?: number;
}

export function integerSchema(options: IntegerOptions = {}): Schema<number> {
  const { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = options;
  return {
    kind: 'integer',
    parse(input, ctx) {
      // Accept numeric strings so query parameters can use the same schema as
      // JSON bodies. Reject anything with a fractional or exponent part.
      let value: number;
      if (typeof input === 'number') {
        value = input;
      } else if (typeof input === 'string' && /^-?\d+$/u.test(input.trim())) {
        value = Number.parseInt(input.trim(), 10);
      } else {
        return record(ctx, 'must be an integer');
      }
      if (!Number.isSafeInteger(value)) return record(ctx, 'must be a safe integer');
      if (value < min) return record(ctx, `must be greater than or equal to ${min}`);
      if (value > max) return record(ctx, `must be less than or equal to ${max}`);
      return value;
    },
  };
}

export function booleanSchema(): Schema<boolean> {
  return {
    kind: 'boolean',
    parse(input, ctx) {
      if (typeof input === 'boolean') return input;
      if (typeof input === 'string') {
        const value = input.trim().toLowerCase();
        if (value === 'true' || value === '1') return true;
        if (value === 'false' || value === '0') return false;
      }
      return record(ctx, 'must be a boolean');
    },
  };
}

/** Accepts only the listed string literals. */
export function literalSchema<const T extends readonly string[]>(allowed: T): Schema<T[number]> {
  const set = new Set<string>(allowed);
  return {
    kind: `literal(${allowed.join('|')})`,
    parse(input, ctx) {
      if (typeof input !== 'string') return record(ctx, 'must be a string');
      if (!set.has(input)) {
        return record(ctx, `must be one of: ${allowed.join(', ')}`);
      }
      return input as T[number];
    },
  };
}

// ---------------------------------------------------------------------------
// Modifiers
// ---------------------------------------------------------------------------

/** Allows `undefined`/`null`/`''` to pass through as `undefined`. */
export function optionalSchema<T>(inner: Schema<T>): Schema<T | undefined> {
  return {
    kind: `optional(${inner.kind})`,
    parse(input, ctx) {
      if (input === undefined || input === null || input === '') return undefined;
      return inner.parse(input, ctx);
    },
  };
}

/** Substitutes `fallback` when the input is absent or invalid-empty. */
export function defaultSchema<T>(inner: Schema<T>, fallback: T): Schema<T> {
  return {
    kind: `default(${inner.kind})`,
    parse(input, ctx) {
      if (input === undefined || input === null || input === '') return fallback;
      return inner.parse(input, ctx);
    },
  };
}

// ---------------------------------------------------------------------------
// Composites
// ---------------------------------------------------------------------------

export interface ArrayOptions {
  readonly min?: number;
  readonly max?: number;
  /** Deduplicate string results, preserving first-seen order. */
  readonly unique?: boolean;
}

export function arraySchema<T>(item: Schema<T>, options: ArrayOptions = {}): Schema<T[]> {
  const { min = 0, max = 200, unique = false } = options;
  return {
    kind: `array(${item.kind})`,
    parse(input, ctx) {
      const list = Array.isArray(input)
        ? input
        : typeof input === 'string' && input.trim() !== ''
          ? input.split(',')
          : undefined;
      if (!list) return record(ctx, 'must be an array');

      if (list.length < min) return record(ctx, `must contain at least ${min} item(s)`);
      if (list.length > max) return record(ctx, `must contain at most ${max} item(s)`);

      const out: T[] = [];
      list.forEach((entry, i) => {
        const parsed = item.parse(entry, index(ctx, i));
        if (parsed !== undefined) out.push(parsed);
      });

      if (ctx.issues.length > 0) return undefined;
      if (!unique) return out;

      const seen = new Set<string>();
      const deduped: T[] = [];
      for (const entry of out) {
        const key = typeof entry === 'string' ? entry.toLowerCase() : JSON.stringify(entry);
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push(entry);
      }
      return deduped;
    },
  };
}

type Shape = Record<string, Schema<never> | Schema<unknown>>;

type OptionalKeys<S extends Shape> = {
  [K in keyof S]: undefined extends SchemaType<S[K]> ? K : never;
}[keyof S];

type RequiredKeys<S extends Shape> = Exclude<keyof S, OptionalKeys<S>>;

export type ObjectOutput<S extends Shape> = {
  [K in RequiredKeys<S>]: SchemaType<S[K]>;
} & {
  [K in OptionalKeys<S>]?: SchemaType<S[K]>;
};

export interface ObjectOptions {
  /**
   * `strip` (default) silently drops unknown keys — important for request
   * bodies, where a client must not be able to set `score` or `status`.
   * `error` rejects them, which is useful for strict internal contracts.
   */
  readonly unknownKeys?: 'strip' | 'error';
}

export function objectSchema<S extends Shape>(shape: S, options: ObjectOptions = {}): Schema<ObjectOutput<S>> {
  const { unknownKeys = 'strip' } = options;
  const keys = Object.keys(shape);

  return {
    kind: 'object',
    parse(input, ctx) {
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        return record(ctx, 'must be an object');
      }

      const source = input as Record<string, unknown>;
      const out: Record<string, unknown> = {};

      for (const key of keys) {
        const schema = shape[key];
        if (!schema) continue;
        const parsed = schema.parse(source[key], child(ctx, key));
        if (parsed !== undefined) out[key] = parsed;
      }

      if (unknownKeys === 'error') {
        for (const key of Object.keys(source)) {
          if (!keys.includes(key)) {
            ctx.issues.push({ path: child(ctx, key).path, message: 'unknown property' });
          }
        }
      }

      if (ctx.issues.length > 0) return undefined;
      return out as ObjectOutput<S>;
    },
  };
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

export interface ParseResult<T> {
  readonly ok: boolean;
  /** Present when `ok` is true. An `optional` schema may legitimately yield `undefined`. */
  readonly value?: T | undefined;
  readonly issues: readonly ValidationIssue[];
}

/** Non-throwing parse. Prefer this when the caller wants to inspect failures. */
export function tryParse<T>(schema: Schema<T>, input: unknown, label = 'input'): ParseResult<T> {
  const ctx: ParseContext = { path: label, issues: [] };
  const value = schema.parse(input, ctx);
  // Success is decided by the absence of recorded issues, not by the value:
  // an `optional`/`default` schema legitimately produces `undefined`, and every
  // failure path in this module records an issue before returning.
  if (ctx.issues.length > 0) {
    return { ok: false, issues: ctx.issues };
  }
  return { ok: true, value, issues: [] };
}

/** Throwing parse — converts accumulated issues into a 422 `AppError`. */
export function parseOrThrow<T>(schema: Schema<T>, input: unknown, label = 'input'): T {
  const result = tryParse(schema, input, label);
  if (!result.ok) {
    throw validationError(`Request ${label} failed validation.`, result.issues);
  }
  return result.value as T;
}
