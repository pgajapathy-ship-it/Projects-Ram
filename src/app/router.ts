/**
 * Minimal path router.
 *
 * Supports static segments and `:param` placeholders. Patterns are compiled
 * once at registration, so matching is a linear scan over pre-split arrays —
 * fast enough for a service with tens of routes and far cheaper to audit than a
 * regex-per-route approach.
 */

import { methodNotAllowed } from '../shared/errors.ts';
import type { HandlerResult, RequestContext } from './http.ts';
import { normalisePath } from './http.ts';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';

export interface RouteMatch {
  readonly params: Readonly<Record<string, string>>;
}

export type RouteHandler = (
  ctx: RequestContext,
  match: RouteMatch,
) => Promise<HandlerResult> | HandlerResult;

interface CompiledRoute {
  readonly method: HttpMethod;
  readonly pattern: string;
  readonly segments: readonly string[];
  readonly handler: RouteHandler;
}

export type RouterResult =
  | { readonly kind: 'matched'; readonly route: CompiledRoute; readonly params: Record<string, string> }
  | { readonly kind: 'method-not-allowed'; readonly allow: readonly string[] }
  | { readonly kind: 'not-found' };

export interface Router {
  add(method: HttpMethod, pattern: string, handler: RouteHandler): void;
  get(pattern: string, handler: RouteHandler): void;
  post(pattern: string, handler: RouteHandler): void;
  /** Handles CORS preflight; returns the allowed methods for the path. */
  options(pathname: string): readonly string[];
  resolve(method: string, pathname: string): RouterResult;
  readonly routes: readonly { method: HttpMethod; pattern: string }[];
}

function splitPath(pathname: string): string[] {
  const normalised = normalisePath(pathname);
  if (normalised === '/' || normalised === '') return [];
  return normalised.split('/').filter((segment) => segment.length > 0);
}

/** Percent-decodes a path segment, tolerating malformed escapes. */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function createRouter(): Router {
  const routes: CompiledRoute[] = [];

  function add(method: HttpMethod, pattern: string, handler: RouteHandler): void {
    routes.push({
      method,
      pattern,
      segments: splitPath(pattern),
      handler,
    });
  }

  /**
   * Returns every route whose path shape matches, ignoring the verb.
   *
   * Collecting all matches (rather than returning the first) is what lets the
   * same path be registered under several verbs: `GET /api/v1/tips` and
   * `POST /api/v1/tips` must both resolve.
   */
  function matchAll(pathname: string): { route: CompiledRoute; params: Record<string, string> }[] {
    const target = splitPath(pathname);
    const matches: { route: CompiledRoute; params: Record<string, string> }[] = [];

    for (const route of routes) {
      if (route.segments.length !== target.length) continue;

      const params: Record<string, string> = {};
      let matched = true;

      for (let i = 0; i < route.segments.length; i += 1) {
        const pattern = route.segments[i];
        const actual = target[i];
        if (pattern === undefined || actual === undefined) {
          matched = false;
          break;
        }

        if (pattern.startsWith(':')) {
          params[pattern.slice(1)] = decodeSegment(actual);
          continue;
        }

        if (pattern !== actual) {
          matched = false;
          break;
        }
      }

      if (matched) matches.push({ route, params });
    }

    return matches;
  }

  return {
    add,
    get: (pattern, handler) => add('GET', pattern, handler),
    post: (pattern, handler) => add('POST', pattern, handler),

    options(pathname) {
      const methods = new Set(matchAll(pathname).map((match) => match.route.method));
      if (methods.size > 0) methods.add('OPTIONS');
      return [...methods];
    },

    resolve(method, pathname) {
      const matches = matchAll(pathname);
      if (matches.length === 0) {
        return { kind: 'not-found' };
      }

      const exact = matches.find((match) => match.route.method === method);
      if (exact) {
        return { kind: 'matched', route: exact.route, params: exact.params };
      }

      // The path exists, but not for this verb: report an accurate Allow header.
      const allow = new Set(matches.map((match) => match.route.method));
      allow.add('OPTIONS');
      return { kind: 'method-not-allowed', allow: [...allow] };
    },

    get routes() {
      return routes.map((route) => ({ method: route.method, pattern: route.pattern }));
    },
  };
}

/** Helper for handlers that want to fail with a correct `Allow` header. */
export function requireAllowed(allow: readonly string[]): never {
  throw methodNotAllowed(allow);
}
