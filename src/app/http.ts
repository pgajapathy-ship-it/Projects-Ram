/**
 * HTTP primitives: request context, response envelopes and body reading.
 *
 * The API envelope is uniform across every endpoint so clients need exactly one
 * success shape and one failure shape:
 *
 *   success -> { "success": true,  "data": ..., "meta"?: ... }
 *   failure -> { "success": false, "error": { "code": ..., "message": ..., "details"?: ... } }
 */

import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';
import { AppError, badRequest, payloadTooLarge, unsupportedMediaType } from '../shared/errors.ts';
import type { Logger } from '../shared/logger.ts';

export interface RequestContext {
  /** Correlation id, echoed in the `x-request-id` response header. */
  readonly id: string;
  readonly method: string;
  readonly url: URL;
  /** Decoded pathname, normalised without a trailing slash. */
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: IncomingHttpHeaders;
  /** Client address, or the proxied address when trust proxy is enabled. */
  readonly ip: string;
  /** Parsed JSON body, or `undefined` when the request has no body. */
  readonly body: unknown;
  readonly receivedAt: number;
  readonly log: Logger;
}

export interface HttpResult {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * A streamed file response. Static assets are streamed rather than buffered so
 * memory use stays flat regardless of asset size, and conditional requests are
 * answered from the ETag without touching the file.
 */
export interface FileResult {
  readonly kind: 'file';
  readonly status: number;
  readonly stream: Readable;
  readonly contentType: string;
  readonly size: number;
  readonly etag: string;
  readonly cacheControl: string;
}

export type HandlerResult = HttpResult | FileResult;

export function isFileResult(value: HandlerResult): value is FileResult {
  return (value as FileResult).kind === 'file';
}

export interface ApiMeta {
  readonly [key: string]: unknown;
}

/** Serialises a payload into the standard success envelope. */
export function envelope(data: unknown, meta?: ApiMeta): Record<string, unknown> {
  return meta === undefined ? { success: true, data } : { success: true, data, meta };
}

export function json(status: number, body: unknown, headers?: Record<string, string>): HttpResult {
  return headers === undefined ? { status, body } : { status, body, headers };
}

export function ok(data: unknown, meta?: ApiMeta): HttpResult {
  return { status: 200, body: envelope(data, meta) };
}

export function created(data: unknown, location?: string): HttpResult {
  const headers = location === undefined ? undefined : { location };
  return headers === undefined
    ? { status: 201, body: envelope(data) }
    : { status: 201, body: envelope(data), headers };
}

/** 202 is the correct status for "accepted, awaiting review". */
export function accepted(data: unknown): HttpResult {
  return { status: 202, body: envelope(data) };
}

export function noContent(): HttpResult {
  return { status: 204 };
}

/** Normalises a pathname: collapses duplicate slashes and drops a trailing one. */
export function normalisePath(pathname: string): string {
  const collapsed = pathname.replace(/\/{2,}/gu, '/');
  if (collapsed.length > 1 && collapsed.endsWith('/')) {
    return collapsed.slice(0, -1);
  }
  return collapsed;
}

/** `::ffff:127.0.0.1` -> `127.0.0.1`, so IPv4-mapped IPv6 addresses compare equal. */
export function normaliseIp(raw: string | undefined): string {
  if (!raw) return 'unknown';
  const withoutZone = raw.split('%')[0] ?? raw;
  return withoutZone.startsWith('::ffff:') ? withoutZone.slice(7) : withoutZone;
}

export function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = req.headers['x-forwarded-for'];
    const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    const first = raw?.split(',')[0]?.trim();
    if (first) return normaliseIp(first);
  }
  return normaliseIp(req.socket.remoteAddress);
}

/**
 * Reads and parses a JSON request body with a hard size ceiling.
 *
 * The ceiling is enforced while streaming, so an oversized upload is rejected
 * without ever being fully buffered — the request cannot be used to exhaust
 * process memory.
 */
export async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const method = (req.method ?? 'GET').toUpperCase();
  const canHaveBody = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
  if (!canHaveBody) return undefined;

  const declared = Number.parseInt(String(req.headers['content-length'] ?? ''), 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    // Drain so the socket can be reused, then reject.
    req.resume();
    throw payloadTooLarge(maxBytes);
  }

  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (contentType !== '' && !contentType.includes('application/json')) {
    req.resume();
    throw unsupportedMediaType();
  }

  const chunks: Buffer[] = [];
  let size = 0;

  try {
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      size += buffer.byteLength;
      if (size > maxBytes) {
        req.resume();
        throw payloadTooLarge(maxBytes);
      }
      chunks.push(buffer);
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw badRequest('The request body could not be read.');
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw === '') return undefined;

  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw badRequest('Request body must be valid JSON.');
  }
}
