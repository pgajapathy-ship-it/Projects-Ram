/**
 * Boots the real application on an ephemeral port for end-to-end HTTP tests.
 * Nothing is mocked: the same router, middleware, validation and SQLite storage
 * that production uses are exercised here.
 */

import { loadConfig, type AppConfig } from '../../src/app/config.ts';
import { createApplication, type Application } from '../../src/app/server.ts';
import { createCore, createStaticServer, type Core } from '../../src/app/bootstrap.ts';
import { Logger } from '../../src/shared/logger.ts';

export interface TestApp {
  readonly url: string;
  readonly core: Core;
  readonly config: AppConfig;
  close(): Promise<void>;
  request(path: string, init?: RequestInit): Promise<Response>;
  json<T = unknown>(path: string, init?: RequestInit): Promise<{ status: number; body: T }>;
}

export interface TestAppOptions {
  readonly env?: Record<string, string>;
  readonly serveUi?: boolean;
}

export async function startTestApp(options: TestAppOptions = {}): Promise<TestApp> {
  const env: Record<string, string> = {
    NODE_ENV: 'test',
    DATABASE_PATH: ':memory:',
    PORT: '0',
    LOG_LEVEL: 'error',
    SERVE_UI: options.serveUi === false ? 'false' : 'true',
    RATE_LIMIT_MAX_REQUESTS: '240',
    RATE_LIMIT_WRITE_MAX_REQUESTS: '30',
    VOTE_SALT: 'test-salt',
    ...(options.env ?? {}),
  };

  const config = loadConfig(env as NodeJS.ProcessEnv);
  const logger = new Logger({ level: 'error', sink: () => {} });

  const core = createCore({ config, logger });
  const application: Application = createApplication({
    config,
    logger,
    router: core.router,
    staticServer: createStaticServer(config),
  });

  const { host, port } = await application.listen();
  const url = `http://${host}:${port}`;

  return {
    url,
    core,
    config,
    async close() {
      await application.close(2_000);
      core.database.close();
    },
    request: (path, init) => fetch(`${url}${path}`, init),
    async json<T>(path: string, init?: RequestInit) {
      const response = await fetch(`${url}${path}`, init);
      const text = await response.text();
      let body: unknown = null;
      try {
        body = text === '' ? null : (JSON.parse(text) as unknown);
      } catch {
        body = text;
      }
      return { status: response.status, body: body as T };
    },
  };
}
