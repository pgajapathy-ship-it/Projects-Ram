/**
 * Tips service — business logic.
 *
 * Knows nothing about HTTP: it takes validated inputs, applies the rules of the
 * domain, and returns domain objects. This is what makes it directly unit
 * testable without spinning up a server.
 */

import { createHash } from 'node:crypto';
import { conflict, notFound } from '../../shared/errors.ts';
import type { Logger } from '../../shared/logger.ts';
import type { CreateTipInput, ListQueryInput } from './tip.schema.ts';
import type { TipRepository } from './tip.repository.ts';
import type {
  CategoryCount,
  Paginated,
  ServiceStats,
  TagCount,
  Tip,
  TipCandidate,
  TipQuery,
} from './tip.types.ts';

export interface VoteResult {
  /** False when this voter had already voted for this tip. */
  readonly counted: boolean;
  readonly tip: Tip;
}

export interface TipsService {
  list(input: ListQueryInput): Paginated<Tip>;
  get(identifier: string): Tip;
  random(): Tip;
  submit(input: CreateTipInput): Tip;
  vote(identifier: string, clientIp: string): VoteResult;
  categories(): CategoryCount[];
  tags(limit: number): TagCount[];
  stats(): ServiceStats;
}

export interface TipsServiceDeps {
  readonly repository: TipRepository;
  readonly voteSalt: string;
  readonly logger: Logger;
}

/**
 * One-way hash of a client address. Votes are de-duplicated per tip without
 * ever storing the raw IP address.
 */
export function hashVoter(clientIp: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${clientIp}`, 'utf8').digest('hex').slice(0, 32);
}

export function createTipsService(deps: TipsServiceDeps): TipsService {
  const { repository, voteSalt, logger } = deps;

  return {
    list(input) {
      // With a search term, relevance is the only sensible default ranking;
      // without one, fall back to community score.
      const sort = input.sort ?? (input.q ? 'relevance' : 'score');

      const query: TipQuery = {
        q: input.q,
        category: input.category,
        difficulty: input.difficulty,
        tag: input.tag,
        status: 'published',
        sort,
        order: input.order,
        page: input.page,
        limit: input.limit,
      };

      return repository.list(query);
    },

    get(identifier) {
      const tip = repository.findByIdOrSlug(identifier);
      if (!tip) {
        throw notFound(`No published tip matches '${identifier}'.`);
      }
      return tip;
    },

    random() {
      const tip = repository.random('published');
      if (!tip) {
        throw notFound('No tips are available yet. Run the collector to seed the service.');
      }
      return tip;
    },

    submit(input) {
      const candidate: TipCandidate = {
        title: input.title,
        body: input.body,
        summary: input.summary,
        category: input.category,
        difficulty: input.difficulty,
        tags: input.tags,
        source: input.source,
        // Community submissions are never published directly: they enter a
        // review queue so the public corpus cannot be poisoned or spammed.
        status: 'pending',
      };

      const result = repository.insert(candidate);
      if (result.outcome === 'duplicate' || !result.tip) {
        throw conflict('This tip has already been submitted.', {
          existing: result.tip ? { id: result.tip.id, slug: result.tip.slug } : undefined,
        });
      }

      logger.info('tip submitted for review', {
        tipId: result.tip.id,
        slug: result.tip.slug,
        category: result.tip.category,
      });
      return result.tip;
    },

    vote(identifier, clientIp) {
      const voterHash = hashVoter(clientIp, voteSalt);
      const { counted, tip } = repository.castVote(identifier, voterHash);
      if (!counted) {
        logger.debug('duplicate vote ignored', { tipId: tip.id });
      }
      return { counted, tip };
    },

    categories() {
      return repository.categoryCounts('published');
    },

    tags(limit) {
      return repository.tagCounts(limit, 'published');
    },

    stats() {
      return repository.stats();
    },
  };
}
