/**
 * Collector service.
 *
 * Ingests tips from the curated seed file and, when explicitly enabled, from
 * configured remote JSON sources. Every path funnels through the same validation
 * schema and the same repository deduplication, so a malformed or hostile remote
 * payload cannot enter the corpus.
 *
 * Remote fetching is off by default: an outbound HTTP client is an attack
 * surface, and enabling it should be an explicit operator decision.
 */

import { readFile } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { asRecord } from '../../infrastructure/database/db.ts';
import { nowIso } from '../../shared/text.ts';
import type { Logger } from '../../shared/logger.ts';
import type { ValidationIssue } from '../../shared/errors.ts';
import {
  arraySchema,
  booleanSchema,
  defaultSchema,
  literalSchema,
  objectSchema,
  optionalSchema,
  stringSchema,
  tryParse,
} from '../../shared/validation.ts';
import { httpUrlSchema, tagSchema } from '../tips/tip.schema.ts';
import type { TipRepository } from '../tips/tip.repository.ts';
import {
  CATEGORY_IDS,
  DIFFICULTY_LEVELS,
  TIP_STATUSES,
  type Difficulty,
  type TipCandidate,
} from '../tips/tip.types.ts';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

/**
 * A tip as it appears in a seed file or a remote feed. Identical for both, so a
 * remote source cannot supply fields a curated entry could not.
 */
export const tipCandidateSchema = objectSchema(
  {
    externalId: optionalSchema(stringSchema({ min: 1, max: 80 })),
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
    status: optionalSchema(literalSchema(TIP_STATUSES)),
  },
  { unknownKeys: 'strip' },
);

const sourceConfigSchema = objectSchema({
  name: stringSchema({ min: 2, max: 120 }),
  url: httpUrlSchema,
  enabled: defaultSchema(booleanSchema(), true),
  /**
   * Trusted sources publish directly; untrusted ones land in the review queue.
   * Defaults to untrusted so a new feed can never publish without review.
   */
  trusted: defaultSchema(booleanSchema(), false),
});

// ---------------------------------------------------------------------------
// Seed file loading
// ---------------------------------------------------------------------------

export interface RejectedCandidate {
  readonly index: number;
  readonly externalId?: string;
  readonly issues: readonly ValidationIssue[];
}

export interface CandidateLoadResult {
  readonly candidates: readonly TipCandidate[];
  readonly rejected: readonly RejectedCandidate[];
}

/** Accepts either a bare array or an object with a `tips` array. */
function extractTipArray(payload: unknown): unknown[] | undefined {
  if (Array.isArray(payload)) return payload;
  if (typeof payload === 'object' && payload !== null) {
    const tips = (payload as Record<string, unknown>)['tips'];
    if (Array.isArray(tips)) return tips;
  }
  return undefined;
}

/**
 * Validates a raw payload into candidates.
 *
 * Invalid entries are collected and reported rather than aborting the run, so one
 * bad record in a large feed does not block the rest.
 */
export function parseCandidates(payload: unknown): CandidateLoadResult {
  const raw = extractTipArray(payload);
  if (!raw) {
    return {
      candidates: [],
      rejected: [
        {
          index: -1,
          issues: [{ path: '(root)', message: 'expected an array or an object with a `tips` array' }],
        },
      ],
    };
  }

  const candidates: TipCandidate[] = [];
  const rejected: RejectedCandidate[] = [];

  raw.forEach((entry, index) => {
    const parsed = tryParse(tipCandidateSchema, entry, `tips[${index}]`);
    if (!parsed.ok || !parsed.value) {
      const rawId =
        typeof entry === 'object' && entry !== null
          ? (entry as Record<string, unknown>)['externalId']
          : undefined;
      rejected.push(
        typeof rawId === 'string'
          ? { index, externalId: rawId, issues: parsed.issues }
          : { index, issues: parsed.issues },
      );
      return;
    }

    const value = parsed.value;
    candidates.push({
      title: value.title,
      body: value.body,
      summary: value.summary,
      category: value.category,
      difficulty: value.difficulty,
      tags: value.tags,
      source: value.source,
      status: value.status,
      externalId: value.externalId,
    });
  });

  return { candidates, rejected };
}

export async function loadSeedCandidates(path: string): Promise<CandidateLoadResult> {
  const raw = await readFile(path, 'utf8');
  let payload: unknown;
  try {
    payload = JSON.parse(raw) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'parse error';
    throw new Error(`Seed file at ${path} is not valid JSON: ${message}`);
  }
  return parseCandidates(payload);
}

// ---------------------------------------------------------------------------
// Remote sources
// ---------------------------------------------------------------------------

export interface RemoteSource {
  readonly name: string;
  readonly url: string;
  readonly enabled: boolean;
  readonly trusted: boolean;
}

export async function loadRemoteSources(path: string): Promise<RemoteSource[]> {
  let payload: unknown;
  try {
    payload = JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch {
    // A missing or unreadable sources file simply means "no remote sources".
    return [];
  }

  const list = extractTipArray(payload);
  if (!list) return [];

  const sources: RemoteSource[] = [];
  for (const [index, entry] of list.entries()) {
    const parsed = tryParse(sourceConfigSchema, entry, `sources[${index}]`);
    if (!parsed.ok || !parsed.value) continue;
    sources.push({
      name: parsed.value.name,
      url: parsed.value.url,
      enabled: parsed.value.enabled,
      trusted: parsed.value.trusted,
    });
  }
  return sources;
}

export interface FetchOptions {
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

/**
 * Fetches and parses a remote JSON source with a hard size ceiling and timeout.
 *
 * The body is streamed and abandoned as soon as it exceeds `maxBytes`, so a
 * misconfigured or hostile endpoint cannot exhaust process memory.
 */
export async function fetchRemoteJson(url: string, options: FetchOptions): Promise<unknown> {
  const response = await fetch(url, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(options.timeoutMs),
    headers: {
      accept: 'application/json',
      'user-agent': 'bitcoin-tips-service/1.0 (+collector)',
    },
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`);
  }

  // Redirects are followed, so re-validate the final scheme.
  const finalUrl = new URL(response.url);
  if (finalUrl.protocol !== 'https:' && finalUrl.protocol !== 'http:') {
    throw new Error(`Refusing to read a response from ${finalUrl.protocol}`);
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!contentType.includes('json')) {
    throw new Error(`Expected a JSON response, received '${contentType || 'no content-type'}'`);
  }

  const declared = Number.parseInt(response.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(declared) && declared > options.maxBytes) {
    throw new Error(`Response declares ${declared} bytes, over the ${options.maxBytes} byte limit`);
  }

  const body = response.body;
  if (!body) throw new Error('Response had no body');

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    size += value.byteLength;
    if (size > options.maxBytes) {
      await reader.cancel();
      throw new Error(`Response exceeded the ${options.maxBytes} byte limit`);
    }
    chunks.push(value);
  }

  const text = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error('Response body was not valid JSON');
  }
}

// ---------------------------------------------------------------------------
// Ingestion
// ---------------------------------------------------------------------------

export interface SourceReport {
  readonly source: string;
  readonly inserted: number;
  readonly duplicates: number;
  readonly rejected: number;
  readonly error?: string;
}

export interface CollectionReport {
  readonly dryRun: boolean;
  readonly sources: readonly SourceReport[];
  readonly totals: {
    readonly inserted: number;
    readonly duplicates: number;
    readonly rejected: number;
  };
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface CollectorDeps {
  readonly db: DatabaseSync;
  readonly repository: TipRepository;
  readonly logger: Logger;
  readonly seedPath: string;
  readonly sourcesPath: string;
  readonly allowRemote: boolean;
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

/**
 * Ingests one batch inside its own transaction.
 *
 * Per-source transactions hold the write lock for milliseconds rather than for
 * the whole run, so a long collection cannot block live votes. A dry run does
 * the real work and then rolls it back.
 */
function ingestBatch(
  deps: CollectorDeps,
  sourceName: string,
  candidates: readonly TipCandidate[],
  rejectedCount: number,
  dryRun: boolean,
): SourceReport {
  const { db, repository, logger } = deps;
  const startedAt = nowIso();

  db.exec('BEGIN IMMEDIATE;');
  try {
    const run = db
      .prepare('INSERT INTO ingest_runs (source, started_at) VALUES (?, ?)')
      .run(sourceName, startedAt);
    const runId = Number(run.lastInsertRowid);

    let inserted = 0;
    let duplicates = 0;

    for (const candidate of candidates) {
      const outcome = repository.insert(candidate);
      if (outcome.outcome === 'inserted') {
        inserted += 1;
      } else {
        duplicates += 1;
      }
    }

    db.prepare(
      'UPDATE ingest_runs SET finished_at = ?, inserted = ?, duplicates = ?, rejected = ? WHERE id = ?',
    ).run(nowIso(), inserted, duplicates, rejectedCount, runId);

    db.exec(dryRun ? 'ROLLBACK;' : 'COMMIT;');

    return { source: sourceName, inserted, duplicates, rejected: rejectedCount };
  } catch (error) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // Already rolled back.
    }

    const message = error instanceof Error ? error.message : 'unknown error';
    logger.error('ingest batch failed', { source: sourceName, error });

    // Record the failure outside the rolled-back transaction so it survives.
    try {
      db.prepare(
        'INSERT INTO ingest_runs (source, started_at, finished_at, error) VALUES (?, ?, ?, ?)',
      ).run(sourceName, startedAt, nowIso(), message);
    } catch {
      // Failure bookkeeping is best-effort.
    }

    return { source: sourceName, inserted: 0, duplicates: 0, rejected: rejectedCount, error: message };
  }
}

export async function runCollection(
  deps: CollectorDeps,
  options: { dryRun?: boolean; skipRemote?: boolean } = {},
): Promise<CollectionReport> {
  const dryRun = options.dryRun === true;
  const startedAt = nowIso();
  const reports: SourceReport[] = [];

  // --- Curated seed ---------------------------------------------------------
  try {
    const seed = await loadSeedCandidates(deps.seedPath);
    for (const rejected of seed.rejected) {
      deps.logger.warn('seed entry rejected', {
        index: rejected.index,
        externalId: rejected.externalId,
        issues: rejected.issues,
      });
    }
    reports.push(ingestBatch(deps, 'seed:curated', seed.candidates, seed.rejected.length, dryRun));
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error';
    deps.logger.error('could not load the seed file', { error });
    reports.push({ source: 'seed:curated', inserted: 0, duplicates: 0, rejected: 0, error: message });
  }

  // --- Remote sources -------------------------------------------------------
  if (deps.allowRemote && options.skipRemote !== true) {
    const sources = (await loadRemoteSources(deps.sourcesPath)).filter((source) => source.enabled);

    for (const source of sources) {
      try {
        const payload = await fetchRemoteJson(source.url, {
          timeoutMs: deps.timeoutMs,
          maxBytes: deps.maxBytes,
        });
        const parsed = parseCandidates(payload);

        // Untrusted feeds always land in the review queue, regardless of what
        // the payload claims about its own status.
        const candidates = source.trusted
          ? parsed.candidates
          : parsed.candidates.map((candidate) => ({ ...candidate, status: 'pending' as const }));

        reports.push(
          ingestBatch(deps, `remote:${source.name}`, candidates, parsed.rejected.length, dryRun),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : 'unknown error';
        deps.logger.error('remote source failed', { source: source.name, url: source.url, error });
        reports.push({
          source: `remote:${source.name}`,
          inserted: 0,
          duplicates: 0,
          rejected: 0,
          error: message,
        });
      }
    }
  }

  const totals = reports.reduce(
    (accumulator, report) => ({
      inserted: accumulator.inserted + report.inserted,
      duplicates: accumulator.duplicates + report.duplicates,
      rejected: accumulator.rejected + report.rejected,
    }),
    { inserted: 0, duplicates: 0, rejected: 0 },
  );

  return { dryRun, sources: reports, totals, startedAt, finishedAt: nowIso() };
}

/** Reads back the most recent ingest runs, for operational reporting. */
export function recentIngestRuns(db: DatabaseSync, limit = 10): Record<string, unknown>[] {
  return db
    .prepare(
      `SELECT source, started_at, finished_at, inserted, duplicates, rejected, error
         FROM ingest_runs ORDER BY id DESC LIMIT ?`,
    )
    .all(Math.max(1, Math.min(limit, 100)))
    .map((row) => asRecord(row));
}
