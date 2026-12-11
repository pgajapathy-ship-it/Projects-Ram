/**
 * Static asset serving for the bundled UI.
 *
 * Hardened against path traversal: the request path is decoded, resolved against
 * the public directory and then re-checked to confirm the result is still inside
 * that directory. Only a whitelist of extensions is served, so the directory can
 * never leak source maps, dotfiles or unexpected types.
 */

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { forbidden } from '../shared/errors.ts';
import type { FileResult } from './http.ts';

const CONTENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
});

/**
 * Assets are not content-hashed (there is no build step for the UI), so a long
 * `max-age` would serve stale JavaScript after a deploy. `no-cache` still allows
 * the browser to keep the file — it just has to revalidate, and the ETag makes
 * that a cheap 304. Correctness over a marginal bandwidth win.
 */
const CACHE_CONTROL = 'no-cache';

export interface StaticAsset {
  readonly filePath: string;
  readonly contentType: string;
  readonly size: number;
  readonly etag: string;
  readonly cacheControl: string;
}

export interface StaticFileServer {
  /** Resolves a URL path to a servable asset, or `undefined` when not found. */
  resolveAsset(urlPath: string): Promise<StaticAsset | undefined>;
  toResult(asset: StaticAsset): FileResult;
  readonly root: string;
}

export function createStaticFileServer(rootDir: string): StaticFileServer {
  const root = resolve(rootDir);

  async function resolveAsset(urlPath: string): Promise<StaticAsset | undefined> {
    let decoded: string;
    try {
      decoded = decodeURIComponent(urlPath);
    } catch {
      return undefined;
    }

    // Reject NUL bytes and backslashes outright (Windows path tricks).
    if (decoded.includes('\u0000') || decoded.includes('\\')) {
      throw forbidden('Invalid path.');
    }

    const relativePath = decoded.replace(/^\/+/u, '');
    const requested = relativePath === '' ? 'index.html' : relativePath;
    const absolute = resolve(join(root, requested));

    // Containment check: the resolved path must remain inside `root`.
    const within = absolute === root || absolute.startsWith(root + sep);
    if (!within) {
      throw forbidden('Path traversal is not permitted.');
    }

    const extension = extname(absolute).toLowerCase();
    const contentType = CONTENT_TYPES[extension];
    if (!contentType) {
      return undefined;
    }

    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(absolute);
    } catch {
      return undefined;
    }
    if (!info.isFile()) return undefined;

    const etag = `W/"${createHash('sha256')
      .update(`${absolute}:${info.size}:${info.mtimeMs}`)
      .digest('hex')
      .slice(0, 24)}"`;

    return {
      filePath: absolute,
      contentType,
      size: info.size,
      etag,
      cacheControl: CACHE_CONTROL,
    };
  }

  return {
    root,

    resolveAsset,

    toResult(asset) {
      return {
        kind: 'file',
        status: 200,
        stream: createReadStream(asset.filePath),
        contentType: asset.contentType,
        size: asset.size,
        etag: asset.etag,
        cacheControl: asset.cacheControl,
      };
    },
  };
}

/** Human-readable path for logs, without leaking the absolute filesystem path. */
export function relativeTo(root: string, target: string): string {
  return relative(root, target) || '.';
}
