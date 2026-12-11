/**
 * Validation schemas for the tips module.
 *
 * These are the trust boundary: nothing reaches the repository without passing
 * through one of them. Note what is deliberately absent from the create schema
 * — `score`, `status` and `id` are server-controlled, so a client cannot vote
 * itself to the top or publish content directly (unknown keys are stripped).
 */

import {
  arraySchema,
  defaultSchema,
  integerSchema,
  literalSchema,
  objectSchema,
  optionalSchema,
  stringSchema,
  type Schema,
} from '../../shared/validation.ts';
import { CATEGORY_IDS, DIFFICULTY_LEVELS, type CategoryId, type Difficulty } from './tip.types.ts';

/** Absolute http(s) URL. Rejects `javascript:`, `data:` and relative values. */
export const httpUrlSchema: Schema<string> = {
  kind: 'httpUrl',
  parse(input, ctx) {
    const value = stringSchema({ max: 500 }).parse(input, ctx);
    if (value === undefined) return undefined;

    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      ctx.issues.push({ path: ctx.path || '(root)', message: 'must be an absolute URL' });
      return undefined;
    }

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      ctx.issues.push({ path: ctx.path || '(root)', message: 'must use the http or https scheme' });
      return undefined;
    }

    return parsed.toString();
  },
};

/** A single tag: lowercase kebab-case, no whitespace (whitespace breaks the LIKE filter). */
export const tagSchema = stringSchema({
  min: 2,
  max: 32,
  pattern: /^[a-z0-9][a-z0-9-]*$/u,
  patternHint: 'must be lowercase letters, digits or dashes',
});

export const createTipBodySchema = objectSchema(
  {
    title: stringSchema({ min: 8, max: 160 }),
    body: stringSchema({ min: 40, max: 2000 }),
    summary: optionalSchema(stringSchema({ min: 10, max: 280 })),
    category: literalSchema(CATEGORY_IDS),
    difficulty: defaultSchema(literalSchema(DIFFICULTY_LEVELS), 'beginner' as Difficulty),
    tags: defaultSchema(arraySchema(tagSchema, { max: 8, unique: true }), [] as string[]),
    source: objectSchema({
      name: stringSchema({ min: 2, max: 120 }),
      url: optionalSchema(httpUrlSchema),
    }),
  },
  { unknownKeys: 'strip' },
);

export type CreateTipInput = {
  title: string;
  body: string;
  summary?: string | undefined;
  category: CategoryId;
  difficulty: Difficulty;
  tags: string[];
  source: { name: string; url?: string | undefined };
};

export const SORT_FIELDS = ['relevance', 'score', 'recent', 'title'] as const;
export const SORT_ORDERS = ['asc', 'desc'] as const;

/**
 * Public list query.
 *
 * `status` is intentionally not accepted: unvetted submissions must never be
 * readable through the public API.
 */
export const listQuerySchema = objectSchema({
  q: optionalSchema(stringSchema({ min: 2, max: 120 })),
  category: optionalSchema(literalSchema(CATEGORY_IDS)),
  difficulty: optionalSchema(literalSchema(DIFFICULTY_LEVELS)),
  tag: optionalSchema(tagSchema),
  sort: optionalSchema(literalSchema(SORT_FIELDS)),
  order: defaultSchema(literalSchema(SORT_ORDERS), 'desc' as const),
  page: defaultSchema(integerSchema({ min: 1, max: 10_000 }), 1),
  limit: defaultSchema(integerSchema({ min: 1, max: 100 }), 20),
});

export type ListQueryInput = {
  q?: string | undefined;
  category?: CategoryId | undefined;
  difficulty?: Difficulty | undefined;
  tag?: string | undefined;
  sort?: (typeof SORT_FIELDS)[number] | undefined;
  order: (typeof SORT_ORDERS)[number];
  page: number;
  limit: number;
};

/** Identifier accepted in URL paths: numeric id or slug. */
export const tipIdentifierSchema = stringSchema({
  min: 1,
  max: 120,
  pattern: /^[A-Za-z0-9][A-Za-z0-9._-]*$/u,
  patternHint: 'must be a tip id or slug',
});
