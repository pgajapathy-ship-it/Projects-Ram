/**
 * Cross-cutting HTTP security concerns: response headers, CORS and rate
 * limiting. Kept in one module because they are applied uniformly by the
 * request pipeline in `server.ts`.
 */

/**
 * Baseline security headers. Equivalent to the common `helmet` defaults, minus
 * the dependency. `unsafe-inline` is granted to styles only because the UI ships
 * a single self-contained stylesheet; scripts are restricted to same-origin.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'geolocation=(), microphone=(), camera=(), payment=()',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
});

export interface CorsDecision {
  readonly allowed: boolean;
  readonly headers: Readonly<Record<string, string>>;
}

const CORS_METHODS = 'GET, POST, OPTIONS';
const CORS_HEADERS = 'content-type, x-request-id';

/**
 * Resolves CORS for a request origin.
 *
 * An empty allow-list means "same-origin only": no CORS headers are emitted, so
 * browsers block cross-origin reads. A wildcard allow-list echoes `*` but never
 * combined with credentials.
 */
export function resolveCors(
  origin: string | undefined,
  allowedOrigins: readonly string[],
): CorsDecision {
  if (!origin) return { allowed: true, headers: {} };

  const wildcard = allowedOrigins.includes('*');
  const listed = allowedOrigins.some((allowed) => allowed.toLowerCase() === origin.toLowerCase());

  if (!wildcard && !listed) {
    return { allowed: false, headers: {} };
  }

  return {
    allowed: true,
    headers: {
      'access-control-allow-origin': wildcard ? '*' : origin,
      'access-control-allow-methods': CORS_METHODS,
      'access-control-allow-headers': CORS_HEADERS,
      'access-control-max-age': '600',
      // Lets caches serve the right response per origin when echoing it back.
      ...(wildcard ? {} : { vary: 'origin' }),
    },
  };
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

export interface RateLimiterOptions {
  readonly windowMs: number;
  readonly maxRequests: number;
  readonly maxKeys?: number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  /** Seconds until the current window resets — sent as `retry-after`. */
  readonly retryAfterSeconds: number;
  readonly resetAt: number;
}

export interface RateLimiter {
  check(key: string): RateLimitDecision;
  /** Drops expired buckets. Called on a timer and opportunistically. */
  sweep(now?: number): number;
  readonly size: number;
}

/**
 * Fixed-window counter, keyed per client.
 *
 * Chosen over a sliding-window log because memory stays bounded by
 * `maxKeys` rather than by request volume, and a fixed window is sufficient to
 * blunt brute force and accidental floods.
 */
export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const { windowMs, maxRequests } = options;
  const maxKeys = options.maxKeys ?? 20_000;
  const buckets = new Map<string, { count: number; resetAt: number }>();

  function sweep(now = Date.now()): number {
    let removed = 0;
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now) {
        buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  return {
    get size() {
      return buckets.size;
    },

    sweep,

    check(key) {
      const now = Date.now();

      // Opportunistic eviction keeps the map bounded without a timer.
      if (buckets.size >= maxKeys) {
        sweep(now);
        if (buckets.size >= maxKeys) {
          // Still full: evict a bucket, but never one that is currently over its
          // limit. That over-limit state is the anti-abuse signal; discarding it
          // would let a client shed its own block by flooding fresh keys until
          // the blocked bucket is evicted. Among eligible (not-over-limit)
          // buckets the soonest-to-expire is the most stale, so it goes first.
          let evictKey: string | undefined;
          let evictAt = Number.POSITIVE_INFINITY;
          for (const [candidateKey, bucket] of buckets) {
            if (bucket.count > maxRequests) continue;
            if (bucket.resetAt < evictAt) {
              evictAt = bucket.resetAt;
              evictKey = candidateKey;
            }
          }

          // Pathological case: every tracked bucket is over its limit. Evict the
          // soonest-expiring one so the map cannot grow without bound; a genuine
          // flood is already being rejected by the buckets that remain.
          if (evictKey === undefined) {
            for (const [candidateKey, bucket] of buckets) {
              if (bucket.resetAt < evictAt) {
                evictAt = bucket.resetAt;
                evictKey = candidateKey;
              }
            }
          }

          if (evictKey !== undefined) buckets.delete(evictKey);
        }
      }

      const existing = buckets.get(key);
      if (!existing || existing.resetAt <= now) {
        const resetAt = now + windowMs;
        buckets.set(key, { count: 1, resetAt });
        return {
          allowed: true,
          limit: maxRequests,
          remaining: maxRequests - 1,
          retryAfterSeconds: Math.ceil(windowMs / 1000),
          resetAt,
        };
      }

      existing.count += 1;
      const allowed = existing.count <= maxRequests;
      return {
        allowed,
        limit: maxRequests,
        remaining: Math.max(0, maxRequests - existing.count),
        retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
        resetAt: existing.resetAt,
      };
    },
  };
}

/**
 * Flattens the non-empty parts of a URLSearchParams into a plain object.
 *
 * The first occurrence of a repeated key wins. Parameter pollution (appending a
 * second `limit=10000` to an already-validated query) must not be able to
 * override the value a caller inspected, so later duplicates are ignored rather
 * than overwriting.
 */
export function searchParamsToObject(params: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of params) {
    if (value === '') continue;
    if (Object.hasOwn(out, key)) continue;
    out[key] = value;
  }
  return out;
}
