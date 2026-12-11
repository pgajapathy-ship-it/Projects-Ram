/**
 * Shared test helpers: an in-memory database with migrations applied, and a
 * logger that discards output.
 */

import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../src/infrastructure/database/db.ts';
import { runMigrations } from '../../src/infrastructure/database/migrations.ts';
import { createTipRepository, type TipRepository } from '../../src/modules/tips/tip.repository.ts';
import { createTipsService, type TipsService } from '../../src/modules/tips/tip.service.ts';
import { Logger } from '../../src/shared/logger.ts';
import type { TipCandidate } from '../../src/modules/tips/tip.types.ts';

/** A logger that writes nothing, so test output stays readable. */
export function silentLogger(): Logger {
  return new Logger({ level: 'error', sink: () => {} });
}

export interface TestDatabase {
  readonly db: DatabaseSync;
  readonly repository: TipRepository;
  readonly service: TipsService;
  readonly logger: Logger;
  close(): void;
}

export function createTestDatabase(voteSalt = 'test-salt'): TestDatabase {
  const logger = silentLogger();
  const handle = openDatabase(':memory:', logger);
  runMigrations(handle.db, logger);

  const repository = createTipRepository(handle.db);
  const service = createTipsService({ repository, voteSalt, logger });

  return {
    db: handle.db,
    repository,
    service,
    logger,
    close: () => handle.close(),
  };
}

/** Builds a valid candidate, overriding only what a test cares about. */
export function candidate(overrides: Partial<TipCandidate> = {}): TipCandidate {
  return {
    title: 'Use a hardware wallet for meaningful balances',
    body: 'A hardware wallet keeps the private keys off a general-purpose computer and requires physical confirmation for every signature, which removes remote key extraction as an attack path.',
    category: 'security',
    difficulty: 'beginner',
    tags: ['hardware-wallet'],
    source: { name: 'Test Source', url: 'https://example.com/source' },
    ...overrides,
  };
}
