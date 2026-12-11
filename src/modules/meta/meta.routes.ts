/**
 * Service-level routes: health, readiness, metadata and the OpenAPI document.
 *
 * Liveness and readiness are deliberately separate: `/health` answers "is the
 * process running?", `/ready` answers "can it serve traffic?" — an orchestrator
 * must be able to tell those apart before routing traffic to a new instance.
 */

import { ok, type HttpResult } from '../../app/http.ts';
import type { Router } from '../../app/router.ts';
import { serviceUnavailable } from '../../shared/errors.ts';
import { nowIso } from '../../shared/text.ts';
import { API_BASE_PATH } from '../tips/tip.repository.ts';

export interface ReadinessReport {
  readonly ready: boolean;
  readonly detail: string;
}

export interface MetaRoutesDeps {
  readonly version: string;
  readonly env: string;
  readonly startedAt: number;
  readonly tipCount: () => number;
  readonly checkReady: () => ReadinessReport;
  readonly openApiDocument: () => unknown;
}

export function registerMetaRoutes(router: Router, deps: MetaRoutesDeps): void {
  router.get('/health', (): HttpResult => {
    const uptimeSeconds = Math.round((Date.now() - deps.startedAt) / 1000);
    return ok({
      status: 'ok',
      version: deps.version,
      env: deps.env,
      uptimeSeconds,
      time: nowIso(),
    });
  });

  router.get('/ready', (): HttpResult => {
    const report = deps.checkReady();
    if (!report.ready) {
      throw serviceUnavailable(`Service is not ready: ${report.detail}`);
    }
    return ok({ status: 'ready', detail: report.detail, tips: deps.tipCount() });
  });

  router.get('/api/v1/meta', (): HttpResult =>
    ok({
      name: 'bitcoin-tips-service',
      version: deps.version,
      env: deps.env,
      apiBase: API_BASE_PATH,
      documentation: '/api/v1/openapi.json',
      endpoints: router.routes
        .filter((route) => route.pattern.startsWith('/api/'))
        .map((route) => `${route.method} ${route.pattern}`),
    }),
  );

  router.get('/api/v1/openapi.json', (): HttpResult => ok(deps.openApiDocument()));
}
