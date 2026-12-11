/**
 * Composition root.
 *
 * Builds the object graph explicitly — database, repository, service, router,
 * application — so every dependency is visible in one place and tests can
 * assemble the same graph against an in-memory database.
 */

import { openDatabase, type DatabaseHandle } from '../infrastructure/database/db.ts';
import { runMigrations, type MigrationResult } from '../infrastructure/database/migrations.ts';
import { createTipRepository, type TipRepository } from '../modules/tips/tip.repository.ts';
import { createTipsService, type TipsService } from '../modules/tips/tip.service.ts';
import { registerTipRoutes } from '../modules/tips/tip.routes.ts';
import { registerMetaRoutes } from '../modules/meta/meta.routes.ts';
import { buildOpenApiDocument } from '../openapi.ts';
import type { Logger } from '../shared/logger.ts';
import type { AppConfig } from './config.ts';
import { createRouter, type Router } from './router.ts';
import { checkReadinessFromDb, type ReadinessReport } from './readiness.ts';
import { createStaticFileServer, type StaticFileServer } from './static.ts';

export interface Core {
  readonly database: DatabaseHandle;
  readonly migrations: MigrationResult;
  readonly repository: TipRepository;
  readonly service: TipsService;
  readonly router: Router;
  readonly readiness: () => ReadinessReport;
}

export interface CreateCoreOptions {
  readonly config: AppConfig;
  readonly logger: Logger;
}

export function createCore(options: CreateCoreOptions): Core {
  const { config, logger } = options;

  const database = openDatabase(config.databasePath, logger);
  const migrations = runMigrations(database.db, logger);

  const repository = createTipRepository(database.db);
  const service = createTipsService({
    repository,
    voteSalt: config.voteSalt,
    logger,
  });

  const router = createRouter();

  registerTipRoutes(router, { service });
  registerMetaRoutes(router, {
    version: config.version,
    env: config.env,
    startedAt: Date.now(),
    tipCount: () => repository.countAll(),
    checkReady: () => checkReadinessFromDb(database.db),
    openApiDocument: () =>
      buildOpenApiDocument({
        version: config.version,
        serverUrl: `http://${config.host}:${config.port}`,
      }),
  });

  return {
    database,
    migrations,
    repository,
    service,
    router,
    readiness: () => checkReadinessFromDb(database.db),
  };
}

/** Returns a static file server, or `null` when UI serving is disabled. */
export function createStaticServer(config: AppConfig): StaticFileServer | null {
  if (!config.serveUi) return null;
  return createStaticFileServer(config.publicDir);
}
