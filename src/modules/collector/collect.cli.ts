/**
 * Collector CLI.
 *
 *   node src/modules/collector/collect.cli.ts [--dry-run] [--skip-remote]
 *
 * Exits non-zero when any source fails, so a cron job or CI step can detect a
 * broken feed instead of silently ingesting nothing.
 */

import { loadConfig, loadDotEnv } from '../../app/config.ts';
import { openDatabase } from '../../infrastructure/database/db.ts';
import { runMigrations } from '../../infrastructure/database/migrations.ts';
import { Logger } from '../../shared/logger.ts';
import { createTipRepository } from '../tips/tip.repository.ts';
import { recentIngestRuns, runCollection } from './collector.service.ts';

loadDotEnv();

const flags = new Set(process.argv.slice(2).filter((arg) => arg.startsWith('--')));
const dryRun = flags.has('--dry-run');
const skipRemote = flags.has('--skip-remote');

const config = loadConfig();
const logger = new Logger({ level: config.logLevel, bindings: { command: 'collect' } });

const database = openDatabase(config.databasePath, logger);
runMigrations(database.db, logger);

const repository = createTipRepository(database.db);

const report = await runCollection(
  {
    db: database.db,
    repository,
    logger,
    seedPath: config.collector.seedPath,
    sourcesPath: config.collector.sourcesPath,
    allowRemote: config.collector.allowRemote,
    timeoutMs: config.collector.timeoutMs,
    maxBytes: config.collector.maxBytes,
  },
  { dryRun, skipRemote },
);

const failures = report.sources.filter((source) => source.error !== undefined);

process.stdout.write(`\nCollection ${dryRun ? '(dry run — changes rolled back)' : 'complete'}\n`);
process.stdout.write(`${'-'.repeat(64)}\n`);
for (const source of report.sources) {
  const status = source.error ? `FAILED: ${source.error}` : 'ok';
  process.stdout.write(
    `${source.source.padEnd(28)} inserted=${String(source.inserted).padStart(4)} ` +
      `duplicates=${String(source.duplicates).padStart(4)} rejected=${String(source.rejected).padStart(3)}  ${status}\n`,
  );
}
process.stdout.write(`${'-'.repeat(64)}\n`);
process.stdout.write(
  `totals: inserted=${report.totals.inserted} duplicates=${report.totals.duplicates} ` +
    `rejected=${report.totals.rejected}\n`,
);
process.stdout.write(`corpus size: ${repository.countAll()} tip(s)\n\n`);

const runs = recentIngestRuns(database.db, 5);
if (runs.length > 0 && !dryRun) {
  process.stdout.write('recent ingest runs:\n');
  for (const run of runs) {
    process.stdout.write(
      `  ${String(run['source'])} @ ${String(run['started_at'])} -> ` +
        `inserted=${String(run['inserted'])} duplicates=${String(run['duplicates'])}` +
        `${run['error'] ? ` error=${String(run['error'])}` : ''}\n`,
    );
  }
  process.stdout.write('\n');
}

database.close();

if (failures.length > 0) {
  process.stderr.write(`${failures.length} source(s) failed.\n`);
  process.exit(1);
}
