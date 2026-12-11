/**
 * Database reset CLI.
 *
 *   node src/infrastructure/database/reset.cli.ts --force
 *
 * Destructive: deletes every stored tip, vote and ingest record. It refuses to
 * act without the explicit `--force` flag so it can never be triggered by a
 * stray command or a copy-pasted snippet.
 */

import { loadConfig, loadDotEnv } from '../../app/config.ts';
import { Logger } from '../../shared/logger.ts';
import { openDatabase } from './db.ts';
import { runMigrations } from './migrations.ts';

loadDotEnv();

const args = process.argv.slice(2);
const forced = args.includes('--force');

const config = loadConfig();
const logger = new Logger({ level: config.logLevel, bindings: { command: 'db:reset' } });

if (!forced) {
  process.stderr.write(
    'Refusing to delete data without --force.\n\n' +
      '  This command removes every tip, vote and ingest record from\n' +
      `  ${config.databasePath}\n\n` +
      '  Re-run with:  npm run db:reset -- --force\n',
  );
  process.exit(1);
}

const database = openDatabase(config.databasePath, logger);
runMigrations(database.db, logger);

const before = database.db
  .prepare(
    `SELECT
       (SELECT COUNT(*) FROM tips)       AS tips,
       (SELECT COUNT(*) FROM tip_votes)  AS votes,
       (SELECT COUNT(*) FROM ingest_runs) AS runs`,
  )
  .get() as Record<string, number> | undefined;

process.stdout.write(
  `before: tips=${String(before?.['tips'] ?? 0)} votes=${String(before?.['votes'] ?? 0)} ingest_runs=${String(before?.['runs'] ?? 0)}\n`,
);

// One transaction so a failure cannot leave the corpus half-deleted.
database.db.exec('BEGIN IMMEDIATE;');
try {
  database.db.exec('DELETE FROM tip_votes;');
  database.db.exec('DELETE FROM tips;');
  database.db.exec('DELETE FROM ingest_runs;');
  database.db.exec('COMMIT;');
} catch (error) {
  database.db.exec('ROLLBACK;');
  logger.error('reset failed', { error });
  database.close();
  process.exit(1);
}

// Reclaim space left behind by the deleted rows.
database.db.exec('VACUUM;');

process.stdout.write('after: tips=0 votes=0 ingest_runs=0\n');
process.stdout.write('Run `npm run collect` to repopulate the corpus from data/seed-tips.json.\n');

database.close();
