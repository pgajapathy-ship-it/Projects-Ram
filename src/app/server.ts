/**
 * HTTP application: request pipeline, error mapping and graceful shutdown.
 *
 * Pipeline order is deliberate — cheap rejections happen before expensive work:
 *   1. security headers + request id
 *   2. CORS resolution
 *   3. rate limiting (per client, per read/write class)
 *   4. body read with a hard size ceiling
 *   5. routing -> handler -> response
 */

import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  AppError,
  forbidden,
  internalError,
  isAppError,
  notFound,
  rateLimited,
} from '../shared/errors.ts';
import type { Logger } from '../shared/logger.ts';
import type { AppConfig } from './config.ts';
import {
  clientIp,
  isFileResult,
  normalisePath,
  readJsonBody,
  type HandlerResult,
  type HttpResult,
  type RequestContext,
} from './http.ts';
import type { Router } from './router.ts';
import { createRateLimiter, resolveCors, searchParamsToObject, SECURITY_HEADERS, type RateLimiter } from './security.ts';
import type { StaticFileServer } from './static.ts';

/** Endpoints exempt from rate limiting so probes are never throttled. */
const RATE_LIMIT_EXEMPT = new Set(['/health', '/ready']);

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u;

/** Parses the request target, tolerating a malformed Host header. */
function parseRequestUrl(req: IncomingMessage): URL | undefined {
  try {
    return new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  } catch {
    return undefined;
  }
}

export interface ApplicationDeps {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly router: Router;
  /** `null` disables static file serving entirely. */
  readonly staticServer: StaticFileServer | null;
}

export interface Application {
  readonly server: Server;
  listen(): Promise<{ host: string; port: number }>;
  close(timeoutMs?: number): Promise<void>;
  readonly startedAt: number;
}

function requestIdFrom(headers: IncomingMessage['headers']): string {
  const raw = headers['x-request-id'];
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate === 'string' && REQUEST_ID_PATTERN.test(candidate)) {
    return candidate;
  }
  return randomUUID();
}

function writeJson(res: ServerResponse, result: HttpResult, headOnly: boolean): void {
  if (result.status === 204 || result.body === undefined) {
    res.writeHead(result.status, { ...(result.headers ?? {}) });
    res.end();
    return;
  }

  const payload = JSON.stringify(result.body);
  res.writeHead(result.status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...(result.headers ?? {}),
  });
  res.end(headOnly ? undefined : payload);
}

function writeFile(
  res: ServerResponse,
  result: Extract<HandlerResult, { kind: 'file' }>,
  ifNoneMatch: string | undefined,
  headOnly: boolean,
  log: Logger,
): void {
  const tags = (ifNoneMatch ?? '').split(',').map((tag) => tag.trim());
  if (tags.includes(result.etag)) {
    res.writeHead(304, { etag: result.etag, 'cache-control': result.cacheControl });
    res.end();
    return;
  }

  res.writeHead(result.status, {
    'content-type': result.contentType,
    'content-length': result.size,
    etag: result.etag,
    'cache-control': result.cacheControl,
  });

  if (headOnly) {
    result.stream.destroy();
    res.end();
    return;
  }

  // A read error mid-stream cannot change the status code, so the connection is
  // torn down instead of leaving the client with a silently truncated asset.
  result.stream.on('error', (error) => {
    log.error('static asset stream failed', { error });
    res.destroy();
  });
  result.stream.pipe(res);
}

function sendError(res: ServerResponse, error: AppError, headOnly: boolean, requestId: string): void {
  const headers: Record<string, string> = { 'x-request-id': requestId };
  if (error.statusCode === 429) {
    const details = error.details as { retryAfterSeconds?: number } | undefined;
    if (details?.retryAfterSeconds !== undefined) {
      headers['retry-after'] = String(details.retryAfterSeconds);
    }
  }
  if (error.statusCode === 413) {
    // The request may be unread; close the connection rather than reuse it.
    headers['connection'] = 'close';
  }
  writeJson(res, { status: error.statusCode, body: error.toResponse(), headers }, headOnly);
}

export function createApplication(deps: ApplicationDeps): Application {
  const { config, logger, router, staticServer } = deps;
  const startedAt = Date.now();

  const readLimiter: RateLimiter = createRateLimiter({
    windowMs: config.rateLimit.windowMs,
    maxRequests: config.rateLimit.maxRequests,
  });
  const writeLimiter: RateLimiter = createRateLimiter({
    windowMs: config.rateLimit.windowMs,
    maxRequests: config.rateLimit.writeMaxRequests,
  });

  // Keeps limiter memory bounded even under sustained traffic.
  const sweepTimer = setInterval(() => {
    readLimiter.sweep();
    writeLimiter.sweep();
  }, Math.max(30_000, config.rateLimit.windowMs));
  sweepTimer.unref();

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const receivedAt = Date.now();
    const requestId = requestIdFrom(req.headers);
    const method = (req.method ?? 'GET').toUpperCase();
    const headOnly = method === 'HEAD';

    let path = '/';
    const urlObject = parseRequestUrl(req);
    if (!urlObject) {
      writeJson(
        res,
        {
          status: 400,
          body: {
            success: false,
            error: { code: 'BAD_REQUEST', message: 'Malformed request URL.' },
          },
        },
        false,
      );
      return;
    }
    path = normalisePath(urlObject.pathname);

    const log = logger.child({ requestId, method, path });
    res.setHeader('x-request-id', requestId);

    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      res.setHeader(name, value);
    }

    let status = 500;
    try {
      // --- CORS -------------------------------------------------------------
      const originHeader = req.headers.origin;
      const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
      const cors = resolveCors(origin, config.corsOrigins);
      if (!cors.allowed) {
        throw forbidden('Origin is not allowed by the CORS policy.');
      }
      for (const [name, value] of Object.entries(cors.headers)) {
        res.setHeader(name, value);
      }

      // --- Preflight --------------------------------------------------------
      if (method === 'OPTIONS') {
        const allow = router.options(path);
        if (allow.length === 0) throw notFound(`No resource at ${path}.`);
        res.setHeader('allow', allow.join(', '));
        status = 204;
        res.writeHead(204);
        res.end();
        return;
      }

      // --- Rate limiting ----------------------------------------------------
      if (!RATE_LIMIT_EXEMPT.has(path)) {
        const limiter = WRITE_METHODS.has(method) ? writeLimiter : readLimiter;
        const decision = limiter.check(clientIp(req, config.trustProxy));
        res.setHeader('x-ratelimit-limit', String(decision.limit));
        res.setHeader('x-ratelimit-remaining', String(decision.remaining));
        res.setHeader('x-ratelimit-reset', String(Math.ceil(decision.resetAt / 1000)));
        if (!decision.allowed) {
          throw rateLimited(decision.retryAfterSeconds, decision.limit);
        }
      }

      // --- Body -------------------------------------------------------------
      const body = await readJsonBody(req, config.maxBodyBytes);

      // --- Route ------------------------------------------------------------
      // HEAD is served by the GET handler with the body suppressed.
      const lookupMethod = headOnly ? 'GET' : method;
      const resolution = router.resolve(lookupMethod, path);

      if (resolution.kind === 'method-not-allowed') {
        const error = new AppError({
          statusCode: 405,
          code: 'METHOD_NOT_ALLOWED',
          message: 'HTTP method not allowed for this resource.',
          details: { allow: resolution.allow },
        });
        res.setHeader('allow', resolution.allow.join(', '));
        throw error;
      }

      if (resolution.kind === 'matched') {
        const ctx: RequestContext = {
          id: requestId,
          method,
          url: urlObject,
          path,
          query: urlObject.searchParams,
          headers: req.headers,
          ip: clientIp(req, config.trustProxy),
          body,
          receivedAt,
          log,
        };

        const result = await resolution.route.handler(ctx, { params: resolution.params });
        status = result.status;
        if (isFileResult(result)) {
          writeFile(res, result, req.headers['if-none-match'], headOnly, log);
        } else {
          writeJson(res, result, headOnly);
        }
      } else {
        // --- Static assets / SPA fallback -----------------------------------
        const wantsAsset =
          staticServer !== null &&
          config.serveUi &&
          (method === 'GET' || headOnly) &&
          !path.startsWith('/api/');

        if (wantsAsset && staticServer) {
          const asset =
            (await staticServer.resolveAsset(path)) ??
            // Unknown non-API path: fall back to the app shell so deep links work.
            (path.includes('.') ? undefined : await staticServer.resolveAsset('/index.html'));

          if (asset) {
            status = 200;
            writeFile(res, staticServer.toResult(asset), req.headers['if-none-match'], headOnly, log);
          } else {
            throw notFound(`No resource at ${path}.`);
          }
        } else {
          throw notFound(`No resource at ${path}.`);
        }
      }
    } catch (error) {
      const appError = isAppError(error) ? error : internalError('Unhandled request failure.', error);
      status = appError.statusCode;

      if (!appError.logged) {
        appError.logged = true;
        const context = {
          status: appError.statusCode,
          code: appError.code,
          error,
          query: searchParamsToObject(urlObject.searchParams),
        };
        if (appError.statusCode >= 500) {
          log.error(appError.message, context);
        } else {
          log.warn(appError.message, context);
        }
      }

      if (!res.headersSent) {
        sendError(res, appError, headOnly, requestId);
      } else {
        res.destroy();
      }
    } finally {
      log.info('request', {
        status,
        durationMs: Date.now() - receivedAt,
        ip: clientIp(req, config.trustProxy),
      });
    }
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      logger.error('request handler crashed', { error });
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      }
      res.end();
    });
  });

  server.on('clientError', (error, socket) => {
    logger.warn('client connection error', { error });
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    } else {
      socket.destroy();
    }
  });

  // Slow-loris mitigation: a header must arrive within the timeout.
  server.headersTimeout = 20_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 10_000;

  return {
    server,
    startedAt,

    listen() {
      return new Promise((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.off('error', onError);
          const address = server.address();
          const port = typeof address === 'object' && address !== null ? address.port : config.port;
          resolve({ host: config.host, port });
        };

        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(config.port, config.host);
      });
    },

    async close(timeoutMs = 10_000): Promise<void> {
      clearInterval(sweepTimer);

      await new Promise<void>((resolve) => {
        const forceTimer = setTimeout(() => {
          // In-flight requests exceeded the grace period: cut them loose.
          server.closeAllConnections();
          resolve();
        }, timeoutMs);
        forceTimer.unref();

        server.close(() => {
          clearTimeout(forceTimer);
          resolve();
        });
        // Keep-alive sockets idle between requests would otherwise hold the
        // close open for the full keep-alive timeout.
        server.closeIdleConnections();
      });
    },
  };
}
