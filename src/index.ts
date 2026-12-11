/**
 * Service entrypoint.
 *
 * Responsibilities: load configuration, compose the application, seed an empty
 * database from the curated corpus, start listening, and shut down cleanly on a
 * signal or an unrecoverable error.
 */

import { loadConfig, loadDotEnv } from './app/config.ts';
import { createApplication } from './app/server.ts';
import { createCore, createStaticServer } from './app/bootstrap.ts';
import { Logger } from './shared/logger.ts';
import { runCollection } from './modules/collector/collector.service.ts';

loadDotEnv();

const config = loadConfig();
const logger = new Logger({
  level: config.logLevel,
  bindings: {
    service: 'bitcoin-tips-service',
    version: config.version,
    env: config.env,
    pid: process.pid,
  },
});

const core = createCore({ config, logger });

// A fresh database with an empty corpus is a poor first impression: seed it from
// the curated file so the service is immediately useful. Re-running is harmless
// because ingestion is deduplicated by content fingerprint.
if (core.repository.countAll() === 0) {
  const report = await runCollection({
    db: core.database.db,
    repository: core.repository,
    logger,
    seedPath: config.collector.seedPath,
    sourcesPath: config.collector.sourcesPath,
    allowRemote: config.collector.allowRemote,
    timeoutMs: config.collector.timeoutMs,
    maxBytes: config.collector.maxBytes,
  });
  logger.info('initial corpus seeded', { totals: report.totals });
}

const application = createApplication({
  config,
  logger,
  router: core.router,
  staticServer: createStaticServer(config),
});

const { host, port } = await application.listen();

logger.info('service listening', {
  url: `http://${host}:${port}`,
  docs: `http://${host}:${port}/api/v1/openapi.json`,
  database: config.databasePath,
  tips: core.repository.countAll(),
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  logger.info('shutdown initiated', { signal });
  const timeout = setTimeout(() => {
    logger.error('graceful shutdown timed out; forcing exit');
    process.exit(1);
  }, 15_000);
  timeout.unref();

  try {
    await application.close(10_000);
    core.database.close();
    clearTimeout(timeout);
    logger.info('shutdown complete', { signal });
    process.exit(0);
  } catch (error) {
    logger.error('error during shutdown', { error });
    process.exit(1);
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

// A crash must never leave the process in a half-alive state.
process.on('uncaughtException', (error) => {
  logger.error('uncaught exception', { error });
  void shutdown('uncaughtException');
});

process.on('unhandledRejection', (reason) => {
  logger.error('unhandled promise rejection', { error: reason });
});
