/**
 * Tips HTTP routes. Thin by design: validate, delegate to the service, shape the
 * response. No business rules live here.
 */

import { accepted, ok, type HttpResult, type RequestContext } from '../../app/http.ts';
import { searchParamsToObject } from '../../app/security.ts';
import type { Router } from '../../app/router.ts';
import { parseOrThrow } from '../../shared/validation.ts';
import { createTipBodySchema, listQuerySchema, tipIdentifierSchema } from './tip.schema.ts';
import type { TipsService } from './tip.service.ts';

export interface TipsRoutesDeps {
  readonly service: TipsService;
}

export function registerTipRoutes(router: Router, deps: TipsRoutesDeps): void {
  const { service } = deps;

  // Registered before `/:identifier` so the static segment wins the match.
  router.get('/api/v1/tips/random', (): HttpResult => ok(service.random()));

  router.get('/api/v1/tips', (ctx: RequestContext): HttpResult => {
    const input = parseOrThrow(listQuerySchema, searchParamsToObject(ctx.query), 'query');
    const result = service.list(input);

    return ok(result.items, {
      page: result.page,
      limit: result.limit,
      total: result.total,
      totalPages: result.totalPages,
      hasNext: result.hasNext,
      hasPrev: result.hasPrev,
      query: {
        q: input.q ?? null,
        category: input.category ?? null,
        difficulty: input.difficulty ?? null,
        tag: input.tag ?? null,
        sort: input.sort ?? (input.q ? 'relevance' : 'score'),
        order: input.order,
      },
    });
  });

  router.get('/api/v1/tips/:identifier', (_ctx, match): HttpResult => {
    const identifier = parseOrThrow(tipIdentifierSchema, match.params['identifier'], 'path parameter');
    return ok(service.get(identifier));
  });

  router.post('/api/v1/tips', (ctx): HttpResult => {
    const input = parseOrThrow(createTipBodySchema, ctx.body ?? {}, 'body');
    const tip = service.submit(input);
    // 202: accepted for review, not yet part of the published corpus.
    return accepted(tip);
  });

  router.post('/api/v1/tips/:identifier/vote', (ctx, match): HttpResult => {
    const identifier = parseOrThrow(tipIdentifierSchema, match.params['identifier'], 'path parameter');
    const result = service.vote(identifier, ctx.ip);
    return ok(
      { counted: result.counted, score: result.tip.score, tip: result.tip },
      { counted: result.counted },
    );
  });

  router.get('/api/v1/categories', (): HttpResult => {
    const categories = service.categories();
    return ok(categories, { total: categories.length });
  });

  router.get('/api/v1/tags', (ctx): HttpResult => {
    const requested = Number.parseInt(ctx.query.get('limit') ?? '', 10);
    const limit = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 200) : 60;
    const tags = service.tags(limit);
    return ok(tags, { total: tags.length, limit });
  });

  router.get('/api/v1/stats', (): HttpResult => ok(service.stats()));
}
