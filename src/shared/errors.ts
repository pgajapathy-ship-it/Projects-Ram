/**
 * Application error taxonomy.
 *
 * Every failure that reaches the HTTP layer is represented as an `AppError` so
 * the transport layer can map it to a stable status code and machine-readable
 * error code without leaking internal details (stack traces, SQL, file paths)
 * to clients.
 */

export type ErrorCode =
  | 'BAD_REQUEST'
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'METHOD_NOT_ALLOWED'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'RATE_LIMITED'
  | 'FORBIDDEN'
  | 'INTERNAL_ERROR'
  | 'SERVICE_UNAVAILABLE';

/** A single field-level validation problem, safe to return to clients. */
export interface ValidationIssue {
  /** Dotted path of the offending field, e.g. `body.tags[2]`. */
  readonly path: string;
  /** Human-readable explanation. Never contains internal implementation detail. */
  readonly message: string;
}

export interface AppErrorOptions {
  readonly statusCode: number;
  readonly code: ErrorCode;
  readonly message: string;
  /** Extra client-safe context (e.g. validation issues). */
  readonly details?: unknown;
  /**
   * Whether `message`/`details` may be sent to the client. Defaults to true for
   * 4xx and false for 5xx, so unexpected failures stay opaque externally while
   * remaining fully visible in logs.
   */
  readonly expose?: boolean;
  /** Internal cause, logged but never serialised to the response. */
  readonly cause?: unknown;
}

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: ErrorCode;
  readonly details: unknown;
  readonly expose: boolean;
  /** Marks this error as already logged, preventing duplicate log lines. */
  logged = false;

  constructor(options: AppErrorOptions) {
    super(options.message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.details = options.details;
    this.expose = options.expose ?? options.statusCode < 500;
    Error.captureStackTrace?.(this, AppError);
  }

  /** Serialises to the public API error envelope. */
  toResponse(): { success: false; error: { code: ErrorCode; message: string; details?: unknown } } {
    const error: { code: ErrorCode; message: string; details?: unknown } = {
      code: this.code,
      message: this.expose ? this.message : 'An unexpected internal error occurred.',
    };
    if (this.expose && this.details !== undefined) {
      error.details = this.details;
    }
    return { success: false, error };
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

export function badRequest(message: string, details?: unknown): AppError {
  return new AppError({ statusCode: 400, code: 'BAD_REQUEST', message, details });
}

export function validationError(message: string, issues: readonly ValidationIssue[]): AppError {
  return new AppError({ statusCode: 422, code: 'VALIDATION_ERROR', message, details: { issues } });
}

export function notFound(message: string, details?: unknown): AppError {
  return new AppError({ statusCode: 404, code: 'NOT_FOUND', message, details });
}

export function conflict(message: string, details?: unknown): AppError {
  return new AppError({ statusCode: 409, code: 'CONFLICT', message, details });
}

export function methodNotAllowed(allow: readonly string[]): AppError {
  return new AppError({
    statusCode: 405,
    code: 'METHOD_NOT_ALLOWED',
    message: 'HTTP method not allowed for this resource.',
    details: { allow },
  });
}

export function payloadTooLarge(maxBytes: number): AppError {
  return new AppError({
    statusCode: 413,
    code: 'PAYLOAD_TOO_LARGE',
    message: `Request body exceeds the ${maxBytes} byte limit.`,
  });
}

export function unsupportedMediaType(): AppError {
  return new AppError({
    statusCode: 415,
    code: 'UNSUPPORTED_MEDIA_TYPE',
    message: 'Content-Type must be application/json.',
  });
}

export function forbidden(message: string): AppError {
  return new AppError({ statusCode: 403, code: 'FORBIDDEN', message });
}

export function serviceUnavailable(message: string): AppError {
  return new AppError({ statusCode: 503, code: 'SERVICE_UNAVAILABLE', message, expose: true });
}

export function rateLimited(retryAfterSeconds: number, limit: number): AppError {
  return new AppError({
    statusCode: 429,
    code: 'RATE_LIMITED',
    message: 'Too many requests. Please slow down and retry shortly.',
    details: { retryAfterSeconds, limit },
  });
}

export function internalError(message: string, cause?: unknown): AppError {
  return new AppError({ statusCode: 500, code: 'INTERNAL_ERROR', message, expose: false, cause });
}
