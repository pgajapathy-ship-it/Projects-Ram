/**
 * OpenAPI 3.1 description of the public API.
 *
 * Generated from the same constants the routes use, so the documented category
 * and difficulty vocabularies cannot drift from the implementation.
 */

import { CATEGORIES, DIFFICULTY_LEVELS } from './modules/tips/tip.types.ts';
import { SORT_FIELDS, SORT_ORDERS } from './modules/tips/tip.schema.ts';
import { API_BASE_PATH } from './modules/tips/tip.repository.ts';

export interface OpenApiContext {
  readonly version: string;
  readonly serverUrl: string;
}

function tipSchema(): Record<string, unknown> {
  return {
    type: 'object',
    required: [
      'id',
      'slug',
      'title',
      'summary',
      'body',
      'category',
      'difficulty',
      'tags',
      'source',
      'score',
      'status',
      'createdAt',
      'updatedAt',
      'url',
    ],
    properties: {
      id: { type: 'string', description: 'Stable public identifier (UUID).' },
      slug: { type: 'string', example: 'never-type-your-seed-phrase-into-a-website' },
      title: { type: 'string' },
      summary: { type: 'string', description: 'One-line takeaway.' },
      body: { type: 'string', description: 'The full tip text.' },
      category: { type: 'string', enum: CATEGORIES.map((category) => category.id) },
      categoryLabel: { type: 'string' },
      difficulty: { type: 'string', enum: [...DIFFICULTY_LEVELS] },
      tags: { type: 'array', items: { type: 'string' } },
      source: {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string' },
          url: { type: 'string', format: 'uri' },
        },
      },
      score: { type: 'integer', minimum: 0 },
      status: { type: 'string', enum: ['published', 'pending', 'rejected'] },
      createdAt: { type: 'string', format: 'date-time' },
      updatedAt: { type: 'string', format: 'date-time' },
      url: { type: 'string', description: 'Absolute path to this resource.' },
    },
  };
}

function errorSchema(): Record<string, unknown> {
  return {
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      error: {
        type: 'object',
        required: ['code', 'message'],
        properties: {
          code: {
            type: 'string',
            enum: [
              'BAD_REQUEST',
              'VALIDATION_ERROR',
              'NOT_FOUND',
              'CONFLICT',
              'METHOD_NOT_ALLOWED',
              'PAYLOAD_TOO_LARGE',
              'UNSUPPORTED_MEDIA_TYPE',
              'RATE_LIMITED',
              'FORBIDDEN',
              'INTERNAL_ERROR',
              'SERVICE_UNAVAILABLE',
            ],
          },
          message: { type: 'string' },
          details: { type: 'object', additionalProperties: true },
        },
      },
    },
  };
}

function envelopeOf(schemaRef: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'object',
    required: ['success', 'data'],
    properties: {
      success: { type: 'boolean', enum: [true] },
      data: schemaRef,
      meta: { type: 'object', additionalProperties: true },
    },
  };
}

function errorResponse(description: string): Record<string, unknown> {
  return {
    description,
    content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
  };
}

const tipListResponse = {
  description: 'A page of published tips.',
  content: {
    'application/json': {
      schema: {
        allOf: [
          envelopeOf({ type: 'array', items: { $ref: '#/components/schemas/Tip' } }),
        ],
      },
    },
  },
};

export function buildOpenApiDocument(context: OpenApiContext): Record<string, unknown> {
  const idParam = {
    name: 'identifier',
    in: 'path',
    required: true,
    schema: { type: 'string' },
    description: 'Tip slug or public id.',
    example: 'never-type-your-seed-phrase-into-a-website',
  };

  return {
    openapi: '3.1.0',
    info: {
      title: 'Bitcoin Tips Service',
      version: context.version,
      description:
        'A curated, deduplicated and searchable corpus of practical Bitcoin tips. ' +
        'Community submissions enter a review queue and are never published directly.',
      license: { name: 'MIT' },
    },
    servers: [{ url: context.serverUrl }],
    tags: [
      { name: 'tips', description: 'Read, search, submit and vote on tips.' },
      { name: 'taxonomy', description: 'Categories and tags.' },
      { name: 'service', description: 'Health, readiness and metadata.' },
    ],
    paths: {
      [`${API_BASE_PATH}/tips`]: {
        get: {
          tags: ['tips'],
          summary: 'List published tips',
          operationId: 'listTips',
          parameters: [
            { name: 'q', in: 'query', schema: { type: 'string', minLength: 2 }, description: 'Full-text search across title, body and tags. Tokens are AND-ed.' },
            { name: 'category', in: 'query', schema: { type: 'string', enum: CATEGORIES.map((c) => c.id) } },
            { name: 'difficulty', in: 'query', schema: { type: 'string', enum: [...DIFFICULTY_LEVELS] } },
            { name: 'tag', in: 'query', schema: { type: 'string' }, description: 'Exact tag match.' },
            { name: 'sort', in: 'query', schema: { type: 'string', enum: [...SORT_FIELDS] }, description: 'Defaults to relevance when `q` is present, otherwise score.' },
            { name: 'order', in: 'query', schema: { type: 'string', enum: [...SORT_ORDERS], default: 'desc' } },
            { name: 'page', in: 'query', schema: { type: 'integer', minimum: 1, default: 1 } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
          ],
          responses: {
            200: tipListResponse,
            422: errorResponse('Query parameters failed validation.'),
            429: errorResponse('Rate limit exceeded.'),
          },
        },
        post: {
          tags: ['tips'],
          summary: 'Submit a tip for review',
          description:
            'Creates a tip with status `pending`. Duplicate content (same normalised title and body) is rejected with 409.',
          operationId: 'submitTip',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['title', 'body', 'category', 'source'],
                  properties: {
                    title: { type: 'string', minLength: 8, maxLength: 160 },
                    body: { type: 'string', minLength: 40, maxLength: 2000 },
                    summary: { type: 'string', minLength: 10, maxLength: 280 },
                    category: { type: 'string', enum: CATEGORIES.map((c) => c.id) },
                    difficulty: { type: 'string', enum: [...DIFFICULTY_LEVELS], default: 'beginner' },
                    tags: { type: 'array', maxItems: 8, items: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*$' } },
                    source: {
                      type: 'object',
                      required: ['name'],
                      properties: {
                        name: { type: 'string', minLength: 2, maxLength: 120 },
                        url: { type: 'string', format: 'uri' },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            202: {
              description: 'Accepted for review.',
              content: { 'application/json': { schema: envelopeOf({ $ref: '#/components/schemas/Tip' }) } },
            },
            409: errorResponse('Identical tip already exists.'),
            422: errorResponse('Body failed validation.'),
            429: errorResponse('Rate limit exceeded.'),
          },
        },
      },
      [`${API_BASE_PATH}/tips/random`]: {
        get: {
          tags: ['tips'],
          summary: 'Tip of the moment',
          operationId: 'randomTip',
          responses: {
            200: { description: 'A random published tip.', content: { 'application/json': { schema: envelopeOf({ $ref: '#/components/schemas/Tip' }) } } },
            404: errorResponse('The corpus is empty.'),
          },
        },
      },
      [`${API_BASE_PATH}/tips/{identifier}`]: {
        get: {
          tags: ['tips'],
          summary: 'Fetch one tip by slug or id',
          operationId: 'getTip',
          parameters: [idParam],
          responses: {
            200: { description: 'The tip.', content: { 'application/json': { schema: envelopeOf({ $ref: '#/components/schemas/Tip' }) } } },
            404: errorResponse('No published tip matches that identifier.'),
          },
        },
      },
      [`${API_BASE_PATH}/tips/{identifier}/vote`]: {
        post: {
          tags: ['tips'],
          summary: 'Upvote a tip',
          description:
            'Idempotent per client: a second vote from the same address returns `counted: false`. ' +
            'Voter addresses are stored only as salted hashes.',
          operationId: 'voteTip',
          parameters: [idParam],
          responses: {
            200: {
              description: 'Vote recorded (or already counted).',
              content: {
                'application/json': {
                  schema: envelopeOf({
                    type: 'object',
                    required: ['counted', 'score'],
                    properties: { counted: { type: 'boolean' }, score: { type: 'integer' } },
                  }),
                },
              },
            },
            404: errorResponse('No published tip matches that identifier.'),
            429: errorResponse('Rate limit exceeded.'),
          },
        },
      },
      [`${API_BASE_PATH}/categories`]: {
        get: {
          tags: ['taxonomy'],
          summary: 'Categories with published tip counts',
          operationId: 'listCategories',
          responses: { 200: { description: 'Category list.', content: { 'application/json': { schema: envelopeOf({ type: 'array', items: { type: 'object' } }) } } } },
        },
      },
      [`${API_BASE_PATH}/tags`]: {
        get: {
          tags: ['taxonomy'],
          summary: 'Most-used tags',
          operationId: 'listTags',
          parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 60 } }],
          responses: { 200: { description: 'Tag frequency list.', content: { 'application/json': { schema: envelopeOf({ type: 'array', items: { type: 'object' } }) } } } },
        },
      },
      [`${API_BASE_PATH}/stats`]: {
        get: {
          tags: ['service'],
          summary: 'Corpus statistics',
          operationId: 'getStats',
          responses: { 200: { description: 'Aggregate counts.', content: { 'application/json': { schema: envelopeOf({ type: 'object' }) } } } },
        },
      },
      [`${API_BASE_PATH}/meta`]: {
        get: {
          tags: ['service'],
          summary: 'Service metadata and endpoint index',
          operationId: 'getMeta',
          responses: { 200: { description: 'Metadata.', content: { 'application/json': { schema: envelopeOf({ type: 'object' }) } } } },
        },
      },
      '/health': {
        get: {
          tags: ['service'],
          summary: 'Liveness probe',
          operationId: 'health',
          responses: { 200: { description: 'Process is alive.', content: { 'application/json': { schema: envelopeOf({ type: 'object' }) } } } },
        },
      },
      '/ready': {
        get: {
          tags: ['service'],
          summary: 'Readiness probe',
          operationId: 'ready',
          responses: {
            200: { description: 'Ready to serve traffic.', content: { 'application/json': { schema: envelopeOf({ type: 'object' }) } } },
            503: errorResponse('Not ready.'),
          },
        },
      },
    },
    components: {
      schemas: {
        Tip: tipSchema(),
        ErrorResponse: errorSchema(),
      },
    },
  };
}
