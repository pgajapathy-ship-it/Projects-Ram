/**
 * Schema migrations.
 *
 * Migrations are forward-only, ordered and recorded in `schema_migrations`.
 * Each migration runs inside its own transaction, so a failure leaves the
 * database exactly as it was before that migration started.
 *
 * The full-text index is an FTS5 *external content* table: it stores only the
 * inverted index and reads column values from `tips` via `content=`. Triggers
 * keep it in sync, which means search results can never drift from the rows.
 */

import type { DatabaseSync } from 'node:sqlite';
import type { Logger } from '../../shared/logger.ts';

export interface Migration {
  readonly id: number;
  readonly name: string;
  readonly up: (db: DatabaseSync) => void;
}

export const migrations: readonly Migration[] = [
  {
    id: 1,
    name: 'create_tips_and_fulltext_index',
    up(db) {
      db.exec(`
        CREATE TABLE tips (
          id           INTEGER PRIMARY KEY,
          public_id    TEXT    NOT NULL UNIQUE,
          slug         TEXT    NOT NULL UNIQUE,
          title        TEXT    NOT NULL,
          body         TEXT    NOT NULL,
          summary      TEXT    NOT NULL,
          category     TEXT    NOT NULL,
          difficulty   TEXT    NOT NULL,
          -- Space-separated, padded with spaces so LIKE '% tag %' is exact.
          -- Kept as a plain column so FTS5 external content can index it directly.
          tags         TEXT    NOT NULL DEFAULT '',
          source_name  TEXT    NOT NULL,
          source_url   TEXT,
          score        INTEGER NOT NULL DEFAULT 0,
          status       TEXT    NOT NULL DEFAULT 'published',
          fingerprint  TEXT    NOT NULL UNIQUE,
          created_at   TEXT    NOT NULL,
          updated_at   TEXT    NOT NULL,
          CHECK (score >= 0),
          CHECK (status IN ('published', 'pending', 'rejected')),
          CHECK (difficulty IN ('beginner', 'intermediate', 'advanced'))
        );

        CREATE INDEX idx_tips_status_created ON tips(status, created_at DESC);
        CREATE INDEX idx_tips_status_score   ON tips(status, score DESC);
        CREATE INDEX idx_tips_category      ON tips(category, status);
        CREATE INDEX idx_tips_difficulty    ON tips(difficulty, status);

        CREATE VIRTUAL TABLE tips_fts USING fts5(
          title,
          body,
          tags,
          content='tips',
          content_rowid='id',
          tokenize='porter unicode61'
        );

        CREATE TRIGGER tips_after_insert AFTER INSERT ON tips BEGIN
          INSERT INTO tips_fts(rowid, title, body, tags)
          VALUES (new.id, new.title, new.body, new.tags);
        END;

        CREATE TRIGGER tips_after_delete AFTER DELETE ON tips BEGIN
          INSERT INTO tips_fts(tips_fts, rowid, title, body, tags)
          VALUES ('delete', old.id, old.title, old.body, old.tags);
        END;

        CREATE TRIGGER tips_after_update AFTER UPDATE ON tips BEGIN
          INSERT INTO tips_fts(tips_fts, rowid, title, body, tags)
          VALUES ('delete', old.id, old.title, old.body, old.tags);
          INSERT INTO tips_fts(rowid, title, body, tags)
          VALUES (new.id, new.title, new.body, new.tags);
        END;
      `);
    },
  },
  {
    id: 2,
    name: 'create_tip_votes',
    up(db) {
      // `voter_hash` is a salted hash of the client IP, never the raw address,
      // so vote de-duplication does not require storing personal data.
      db.exec(`
        CREATE TABLE tip_votes (
          tip_id     INTEGER NOT NULL REFERENCES tips(id) ON DELETE CASCADE,
          voter_hash TEXT    NOT NULL,
          created_at TEXT    NOT NULL,
          PRIMARY KEY (tip_id, voter_hash)
        );

        CREATE INDEX idx_tip_votes_created ON tip_votes(created_at);
      `);
    },
  },
  {
    id: 3,
    name: 'create_ingest_runs',
    up(db) {
      // Observability for the collector: which sources ran, what they yielded
      // and whether they failed. Makes a silent feed regression visible.
      db.exec(`
        CREATE TABLE ingest_runs (
          id          INTEGER PRIMARY KEY,
          source      TEXT    NOT NULL,
          started_at  TEXT    NOT NULL,
          finished_at TEXT,
          inserted    INTEGER NOT NULL DEFAULT 0,
          duplicates  INTEGER NOT NULL DEFAULT 0,
          rejected    INTEGER NOT NULL DEFAULT 0,
          error       TEXT
        );

        CREATE INDEX idx_ingest_runs_source ON ingest_runs(source, started_at DESC);
      `);
    },
  },
];

export interface MigrationResult {
  readonly applied: readonly string[];
  readonly currentVersion: number;
}

export function runMigrations(db: DatabaseSync, logger: Logger): MigrationResult {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id         INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = db.prepare('SELECT id FROM schema_migrations ORDER BY id').all();
  const appliedIds = new Set(
    appliedRows.map((row) => Number((row as Record<string, unknown>)['id'])),
  );

  const applied: string[] = [];

  for (const migration of migrations) {
    if (appliedIds.has(migration.id)) continue;

    db.exec('BEGIN IMMEDIATE;');
    try {
      migration.up(db);
      db.prepare('INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)').run(
        migration.id,
        migration.name,
        new Date().toISOString(),
      );
      db.exec('COMMIT;');
    } catch (error) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Already rolled back by SQLite.
      }
      logger.error('migration failed', { migration: migration.name, error });
      throw error;
    }

    applied.push(`${migration.id}_${migration.name}`);
    logger.info('migration applied', { id: migration.id, name: migration.name });
  }

  const maxId = migrations.reduce((max, migration) => Math.max(max, migration.id), 0);

  return { applied, currentVersion: maxId };
}
