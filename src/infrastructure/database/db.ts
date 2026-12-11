/**
 * SQLite connection management.
 *
 * Uses Node's built-in `node:sqlite` driver: synchronous, in-process, zero
 * dependencies and zero network surface. Statements are always parameterised —
 * no SQL string concatenation anywhere in this codebase.
 *
 * Synchronous access is deliberate and safe here: every query is index-backed
 * and sub-millisecond, and the alternative (an async driver plus a connection
 * pool) would add a dependency for no measurable benefit at this scale.
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { internalError } from '../../shared/errors.ts';
import type { Logger } from '../../shared/logger.ts';

export interface DatabaseHandle {
  readonly db: DatabaseSync;
  readonly path: string;
  close(): void;
}

export function openDatabase(path: string, logger: Logger): DatabaseHandle {
  if (path !== ':memory:') {
    try {
      mkdirSync(dirname(path), { recursive: true });
    } catch (error) {
      throw internalError('Could not create the database directory.', error);
    }
  }

  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path);
  } catch (error) {
    throw internalError(`Could not open the SQLite database at ${path}.`, error);
  }

  // `busy_timeout` lets concurrent writers wait rather than failing instantly.
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');

  if (path !== ':memory:') {
    // WAL gives readers and the single writer concurrency without blocking.
    // NORMAL sync is the correct durability/latency trade-off with WAL.
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
  }

  logger.debug('database opened', { path, sqlite: 'node:sqlite' });

  return {
    db,
    path,
    close(): void {
      try {
        db.close();
      } catch (error) {
        logger.warn('error while closing the database', { error });
      }
    },
  };
}

/** Runs `fn` inside a transaction, rolling back on any thrown error. */
export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn();
    db.exec('COMMIT;');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // The transaction was already rolled back by SQLite; nothing to do.
    }
    throw error;
  }
}

/** Narrows a driver row to a plain record without leaking `unknown` outward. */
export function asRecord(row: unknown): Record<string, unknown> {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return {};
  return row as Record<string, unknown>;
}
