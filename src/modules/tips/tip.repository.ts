/**
 * Tips repository — the only module that talks SQL.
 *
 * Every statement is parameterised. The few dynamically composed fragments
 * (WHERE clauses, ORDER BY) are built from a fixed whitelist, never from raw
 * user input.
 */

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { asRecord, withTransaction } from '../../infrastructure/database/db.ts';
import { conflict, notFound } from '../../shared/errors.ts';
import { contentFingerprint, nowIso, slugify, truncate } from '../../shared/text.ts';
import {
  CATEGORIES,
  CATEGORY_LABELS,
  type CategoryCount,
  type CategoryId,
  type Difficulty,
  type InsertOutcome,
  type Paginated,
  type ServiceStats,
  type TagCount,
  type Tip,
  type TipCandidate,
  type TipQuery,
  type TipRow,
  type TipStatus,
} from './tip.types.ts';

export const API_BASE_PATH = '/api/v1';

// ---------------------------------------------------------------------------
// Storage encoding for tags
//
// Tags live in a single space-padded column so FTS5 external content can index
// them directly and `LIKE '% tag %'` is an exact match rather than a prefix hit.
// ---------------------------------------------------------------------------

export function encodeTags(tags: readonly string[]): string {
  const clean = tags.map((tag) => normaliseTag(tag)).filter((tag) => tag.length > 0);
  if (clean.length === 0) return '';
  return ` ${[...new Set(clean)].join(' ')} `;
}

export function decodeTags(encoded: string): string[] {
  const trimmed = encoded.trim();
  if (trimmed === '') return [];
  return trimmed.split(/\s+/u).filter((tag) => tag.length > 0);
}

/** Canonical form of a tag: lowercase kebab-case. */
export function normaliseTag(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32);
}

/**
 * Converts a user search string into a safe FTS5 MATCH expression.
 *
 * Each token is quoted, so FTS5 operators (`*`, `"`, `NEAR`, `OR`, `-`) typed by
 * a user are treated as literal text instead of syntax — this is both an
 * injection guard and a usability win. Tokens are implicitly AND-ed.
 * Returns an empty string when nothing usable remains.
 */
export function toFtsMatchExpression(raw: string): string {
  const tokens = raw
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/u)
    .filter((token) => token.length > 1)
    .slice(0, 8);

  if (tokens.length === 0) return '';
  return tokens.map((token) => `"${token.replace(/"/gu, '""')}"`).join(' ');
}

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  return fallback;
}

export function rowToTip(row: TipRow | Record<string, unknown>): Tip {
  const record = row as unknown as Record<string, unknown>;
  const slug = asString(record['slug']);
  const category = asString(record['category'], 'beginners') as CategoryId;
  const sourceUrl = record['source_url'];

  return {
    id: asString(record['public_id']),
    slug,
    title: asString(record['title']),
    summary: asString(record['summary']),
    body: asString(record['body']),
    category,
    categoryLabel: CATEGORY_LABELS[category] ?? 'Uncategorised',
    difficulty: asString(record['difficulty'], 'beginner') as Difficulty,
    tags: decodeTags(asString(record['tags'])),
    source: {
      name: asString(record['source_name'], 'Unknown'),
      ...(typeof sourceUrl === 'string' && sourceUrl !== '' ? { url: sourceUrl } : {}),
    },
    score: asNumber(record['score']),
    status: asString(record['status'], 'published') as TipStatus,
    createdAt: asString(record['created_at']),
    updatedAt: asString(record['updated_at']),
    url: `${API_BASE_PATH}/tips/${encodeURIComponent(slug)}`,
  };
}

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

interface WhereClause {
  readonly sql: string;
  readonly params: (string | number)[];
}

interface Filters {
  readonly category?: CategoryId | undefined;
  readonly difficulty?: Difficulty | undefined;
  readonly tag?: string | undefined;
  readonly status?: TipStatus | undefined;
}

function buildWhere(filters: Filters, matchExpression: string): WhereClause {
  const clauses: string[] = [];
  const params: (string | number)[] = [];

  if (matchExpression !== '') {
    clauses.push('tips_fts MATCH ?');
    params.push(matchExpression);
  }
  clauses.push('t.status = ?');
  params.push(filters.status ?? 'published');

  if (filters.category) {
    clauses.push('t.category = ?');
    params.push(filters.category);
  }
  if (filters.difficulty) {
    clauses.push('t.difficulty = ?');
    params.push(filters.difficulty);
  }
  if (filters.tag) {
    // Exact match against the space-padded tag column.
    clauses.push('t.tags LIKE ?');
    params.push(`% ${normaliseTag(filters.tag)} %`);
  }

  return { sql: clauses.join(' AND '), params };
}

function orderByClause(query: TipQuery, matchExpression: string): string {
  // Column names come from a fixed whitelist — never from user input.
  const direction = query.order === 'asc' ? 'ASC' : 'DESC';

  switch (query.sort) {
    case 'relevance':
      // bm25() returns lower-is-better; weight title > tags > body.
      return matchExpression === ''
        ? `t.score DESC, t.created_at DESC`
        : `bm25(tips_fts, 10.0, 1.0, 5.0) ASC`;
    case 'score':
      return `t.score ${direction}, t.created_at DESC`;
    case 'recent':
      return `t.created_at ${direction}, t.id ${direction}`;
    case 'title':
      return `t.title COLLATE NOCASE ${direction}`;
    default:
      return `t.score DESC, t.created_at DESC`;
  }
}

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

export interface TipRepository {
  list(query: TipQuery): Paginated<Tip>;
  findByIdOrSlug(identifier: string, options?: { includeUnpublished?: boolean }): Tip | undefined;
  random(status?: TipStatus): Tip | undefined;
  insert(candidate: TipCandidate): InsertOutcome;
  insertMany(candidates: readonly TipCandidate[]): {
    inserted: number;
    duplicates: number;
    ids: string[];
  };
  castVote(identifier: string, voterHash: string): { counted: boolean; tip: Tip };
  categoryCounts(status?: TipStatus): CategoryCount[];
  tagCounts(limit: number, status?: TipStatus): TagCount[];
  stats(): ServiceStats;
  countAll(): number;
}

export function createTipRepository(db: DatabaseSync): TipRepository {
  const selectColumns = `
    t.id, t.public_id, t.slug, t.title, t.body, t.summary, t.category, t.difficulty,
    t.tags, t.source_name, t.source_url, t.score, t.status, t.fingerprint,
    t.created_at, t.updated_at
  `;

  function tableFor(matchExpression: string): string {
    return matchExpression === ''
      ? 'tips t'
      : 'tips t JOIN tips_fts ON tips_fts.rowid = t.id';
  }

  function findBySlugOrPublicId(
    identifier: string,
    includeUnpublished: boolean,
  ): TipRow | undefined {
    const statusClause = includeUnpublished ? '' : " AND status = 'published'";
    // Public ids are UUIDs, so a numeric-only check would never match them.
    const row = db
      .prepare(`SELECT * FROM tips WHERE (slug = ? OR public_id = ?)${statusClause} LIMIT 1`)
      .get(identifier, identifier);
    return row === undefined ? undefined : (asRecord(row) as unknown as TipRow);
  }

  /** Finds a slug that is not yet taken, appending a counter when needed. */
  function uniqueSlug(title: string, preferred: string | undefined): string {
    const base = slugify(preferred ?? title) || 'tip';
    const exists = db.prepare('SELECT 1 FROM tips WHERE slug = ? LIMIT 1');
    if (exists.get(base) === undefined) return base;

    for (let suffix = 2; suffix <= 50; suffix += 1) {
      const candidate = `${base}-${suffix}`;
      if (exists.get(candidate) === undefined) return candidate;
    }
    // Pathological collision: fall back to a short random discriminator.
    return `${base}-${randomUUID().slice(0, 8)}`;
  }

  function insertOne(candidate: TipCandidate): InsertOutcome {
    const fingerprint = contentFingerprint(candidate.title, candidate.body);
    const existing = db.prepare('SELECT * FROM tips WHERE fingerprint = ? LIMIT 1').get(fingerprint);
    if (existing !== undefined) {
      return { outcome: 'duplicate', tip: rowToTip(asRecord(existing) as unknown as TipRow) };
    }

    const timestamp = nowIso();
    const slug = uniqueSlug(candidate.title, undefined);
    const publicId = candidate.externalId ?? randomUUID();
    const tags = encodeTags(candidate.tags);
    const summary = candidate.summary ?? truncate(candidate.body, 180);

    try {
      const result = db
        .prepare(
          `INSERT INTO tips (
             public_id, slug, title, body, summary, category, difficulty, tags,
             source_name, source_url, score, status, fingerprint, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
        )
        .run(
          publicId,
          slug,
          candidate.title.trim(),
          candidate.body.trim(),
          summary,
          candidate.category,
          candidate.difficulty,
          tags,
          candidate.source.name,
          candidate.source.url ?? null,
          candidate.status ?? 'published',
          fingerprint,
          timestamp,
          timestamp,
        );

      const inserted = db
        .prepare('SELECT * FROM tips WHERE id = ? LIMIT 1')
        .get(asNumber(result.lastInsertRowid));

      if (inserted === undefined) {
        throw conflict('Tip was inserted but could not be read back.');
      }
      return { outcome: 'inserted', tip: rowToTip(asRecord(inserted) as unknown as TipRow) };
    } catch (error) {
      // Unique-constraint race: another writer inserted the same content first.
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('UNIQUE constraint failed')) {
        const winner = db.prepare('SELECT * FROM tips WHERE fingerprint = ? LIMIT 1').get(fingerprint);
        return {
          outcome: 'duplicate',
          ...(winner === undefined
            ? {}
            : { tip: rowToTip(asRecord(winner) as unknown as TipRow) }),
        };
      }
      throw error;
    }
  }

  return {
    list(query) {
      const matchExpression = query.q ? toFtsMatchExpression(query.q) : '';
      const where = buildWhere(
        {
          category: query.category,
          difficulty: query.difficulty,
          tag: query.tag,
          status: query.status,
        },
        matchExpression,
      );

      const table = tableFor(matchExpression);
      const order = orderByClause(query, matchExpression);

      const totalRow = db
        .prepare(`SELECT COUNT(*) AS total FROM ${table} WHERE ${where.sql}`)
        .get(...where.params);
      const total = asNumber(asRecord(totalRow)['total']);

      const offset = (query.page - 1) * query.limit;
      const rows = db
        .prepare(
          `SELECT ${selectColumns}
             FROM ${table}
            WHERE ${where.sql}
            ORDER BY ${order}
            LIMIT ? OFFSET ?`,
        )
        .all(...where.params, query.limit, offset);

      const items = rows.map((row) => rowToTip(asRecord(row) as unknown as TipRow));
      const totalPages = total === 0 ? 0 : Math.ceil(total / query.limit);

      return {
        items,
        page: query.page,
        limit: query.limit,
        total,
        totalPages,
        hasNext: query.page < totalPages,
        hasPrev: query.page > 1 && total > 0,
      };
    },

    findByIdOrSlug(identifier, options = {}) {
      const row = findBySlugOrPublicId(identifier, options.includeUnpublished ?? false);
      return row === undefined ? undefined : rowToTip(row);
    },

    random(status = 'published') {
      const row = db
        .prepare('SELECT * FROM tips WHERE status = ? ORDER BY RANDOM() LIMIT 1')
        .get(status);
      return row === undefined ? undefined : rowToTip(asRecord(row) as unknown as TipRow);
    },

    insert: insertOne,

    insertMany(candidates) {
      return withTransaction(db, () => {
        let inserted = 0;
        let duplicates = 0;
        const ids: string[] = [];

        for (const candidate of candidates) {
          const result = insertOne(candidate);
          if (result.outcome === 'inserted') {
            inserted += 1;
            if (result.tip) ids.push(result.tip.id);
          } else {
            duplicates += 1;
          }
        }

        return { inserted, duplicates, ids };
      });
    },

    castVote(identifier, voterHash) {
      return withTransaction(db, () => {
        const row = findBySlugOrPublicId(identifier, false);
        if (row === undefined) {
          throw notFound(`No published tip matches '${identifier}'.`);
        }

        const vote = db
          .prepare('INSERT OR IGNORE INTO tip_votes (tip_id, voter_hash, created_at) VALUES (?, ?, ?)')
          .run(row.id, voterHash, nowIso());
        const counted = asNumber(vote.changes) > 0;

        if (counted) {
          db.prepare('UPDATE tips SET score = score + 1, updated_at = ? WHERE id = ?').run(
            nowIso(),
            row.id,
          );
        }

        const updated = db.prepare('SELECT * FROM tips WHERE id = ? LIMIT 1').get(row.id);
        if (updated === undefined) {
          throw conflict('Tip disappeared while recording a vote.');
        }
        return { counted, tip: rowToTip(asRecord(updated) as unknown as TipRow) };
      });
    },

    categoryCounts(status = 'published') {
      const rows = db
        .prepare('SELECT category, COUNT(*) AS count FROM tips WHERE status = ? GROUP BY category')
        .all(status);
      const counts = new Map<string, number>();
      for (const row of rows) {
        const record = asRecord(row);
        counts.set(asString(record['category']), asNumber(record['count']));
      }

      return CATEGORIES.map((category) => ({
        id: category.id,
        label: category.label,
        description: category.description,
        count: counts.get(category.id) ?? 0,
      }))
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    },

    tagCounts(limit = 60, status = 'published') {
      const rows = db
        .prepare('SELECT tags FROM tips WHERE status = ? AND tags <> \'\'')
        .all(status);

      const counts = new Map<string, number>();
      for (const row of rows) {
        for (const tag of decodeTags(asString(asRecord(row)['tags']))) {
          counts.set(tag, (counts.get(tag) ?? 0) + 1);
        }
      }

      return [...counts.entries()]
        .map(([tag, count]) => ({ tag, count }))
        .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
        .slice(0, Math.max(0, limit));
    },

    stats() {
      const totals = asRecord(
        db
          .prepare(
            `SELECT
               COUNT(*)                                            AS total,
               SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END) AS published,
               SUM(CASE WHEN status = 'pending'   THEN 1 ELSE 0 END) AS pending,
               SUM(score)                                          AS votes,
               MAX(created_at)                                     AS newest
             FROM tips`,
          )
          .get(),
      );

      const lastIngest = asRecord(
        db.prepare('SELECT MAX(finished_at) AS at FROM ingest_runs').get(),
      );

      const tagSet = new Set<string>();
      for (const row of db.prepare("SELECT tags FROM tips WHERE status = 'published'").all()) {
        for (const tag of decodeTags(asString(asRecord(row)['tags']))) tagSet.add(tag);
      }

      const lastIngestAt = lastIngest['at'];
      const newestTipAt = totals['newest'];

      return {
        totalTips: asNumber(totals['total']),
        publishedTips: asNumber(totals['published']),
        pendingTips: asNumber(totals['pending']),
        totalVotes: asNumber(totals['votes']),
        categories: Object.keys(CATEGORY_LABELS).length,
        distinctTags: tagSet.size,
        lastIngestAt: typeof lastIngestAt === 'string' ? lastIngestAt : null,
        newestTipAt: typeof newestTipAt === 'string' ? newestTipAt : null,
      } satisfies ServiceStats;
    },

    countAll() {
      return asNumber(asRecord(db.prepare('SELECT COUNT(*) AS total FROM tips').get())['total']);
    },
  };
}
