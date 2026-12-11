/**
 * Runtime configuration.
 *
 * Configuration is read once, validated, frozen, and injected downward — no
 * module reaches into `process.env` on its own. That keeps configuration
 * separate from business logic and makes the service trivially testable with an
 * explicit environment object.
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBoolean, parseInteger } from '../shared/text.ts';
import { parseLogLevel, type LogLevel } from '../shared/logger.ts';

export type NodeEnv = 'development' | 'test' | 'production';

export interface RateLimitConfig {
  readonly windowMs: number;
  readonly maxRequests: number;
  readonly writeMaxRequests: number;
}

export interface CollectorConfig {
  readonly allowRemote: boolean;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly seedPath: string;
  readonly sourcesPath: string;
}

export interface AppConfig {
  readonly env: NodeEnv;
  readonly isProduction: boolean;
  readonly version: string;
  readonly host: string;
  readonly port: number;
  readonly databasePath: string;
  readonly corsOrigins: readonly string[];
  readonly rateLimit: RateLimitConfig;
  readonly maxBodyBytes: number;
  readonly logLevel: LogLevel;
  readonly serveUi: boolean;
  /**
   * Salt for hashing voter IP addresses. Random per boot unless VOTE_SALT is
   * set, so raw client addresses are never persisted and de-duplication state
   * cannot be correlated across restarts.
   */
  readonly voteSalt: string;
  /**
   * When true, the client address is taken from `x-forwarded-for`. Only enable
   * behind a trusted reverse proxy — otherwise clients can spoof the header and
   * bypass per-IP rate limiting.
   */
  readonly trustProxy: boolean;
  readonly publicDir: string;
  readonly collector: CollectorConfig;
}

/** Repository root, derived from this file's location (src/app/config.ts). */
export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Best-effort `.env` loading. Absent file is not an error — every setting has a
 * safe default. Existing environment variables always win.
 */
export function loadDotEnv(path = join(projectRoot, '.env')): void {
  try {
    process.loadEnvFile(path);
  } catch {
    // No .env present, or Node without loadEnvFile support: defaults apply.
  }
}

function readVersion(): string {
  try {
    const raw = readFileSync(join(projectRoot, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function resolveFromRoot(path: string): string {
  return isAbsolute(path) ? path : resolve(projectRoot, path);
}

function parseCorsOrigins(raw: string | undefined, env: NodeEnv): readonly string[] {
  const entries = (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (entries.length > 0) return entries;

  // Defaults: permissive only where it cannot hurt (local development).
  return env === 'production' ? [] : ['http://127.0.0.1:8787', 'http://localhost:8787'];
}

function normaliseEnv(raw: string | undefined): NodeEnv {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === 'production' || value === 'test') return value;
  return 'development';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnv = normaliseEnv(env['NODE_ENV']);
  const isProduction = nodeEnv === 'production';

  const databasePathRaw = (env['DATABASE_PATH'] ?? '').trim();
  const databasePath =
    databasePathRaw === ':memory:'
      ? ':memory:'
      : resolveFromRoot(databasePathRaw === '' ? './data/bitcoin-tips.db' : databasePathRaw);

  const port = parseInteger(env['PORT'], 8787);
  // Port 0 means "any free port", which is how tests bind without colliding.
  if (port < 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${port}. Must be between 0 and 65535.`);
  }

  const config: AppConfig = {
    env: nodeEnv,
    isProduction,
    version: readVersion(),
    host: (env['HOST'] ?? '127.0.0.1').trim() || '127.0.0.1',
    port,
    databasePath,
    corsOrigins: parseCorsOrigins(env['CORS_ORIGINS'], nodeEnv),
    rateLimit: {
      windowMs: Math.max(1_000, parseInteger(env['RATE_LIMIT_WINDOW_MS'], 60_000)),
      maxRequests: Math.max(1, parseInteger(env['RATE_LIMIT_MAX_REQUESTS'], 240)),
      writeMaxRequests: Math.max(1, parseInteger(env['RATE_LIMIT_WRITE_MAX_REQUESTS'], 30)),
    },
    maxBodyBytes: Math.max(1_024, parseInteger(env['MAX_BODY_BYTES'], 65_536)),
    logLevel: parseLogLevel(env['LOG_LEVEL'], isProduction ? 'info' : 'debug'),
    serveUi: parseBoolean(env['SERVE_UI'], true),
    voteSalt: (env['VOTE_SALT'] ?? '').trim() || randomUUID(),
    trustProxy: parseBoolean(env['TRUST_PROXY'], false),
    publicDir: join(projectRoot, 'public'),
    collector: {
      allowRemote: parseBoolean(env['COLLECTOR_ALLOW_REMOTE'], false),
      timeoutMs: Math.max(1_000, parseInteger(env['COLLECTOR_TIMEOUT_MS'], 10_000)),
      maxBytes: Math.max(4_096, parseInteger(env['COLLECTOR_MAX_BYTES'], 2_000_000)),
      seedPath: join(projectRoot, 'data', 'seed-tips.json'),
      sourcesPath: join(projectRoot, 'config', 'sources.json'),
    },
  };

  return Object.freeze(config);
}
