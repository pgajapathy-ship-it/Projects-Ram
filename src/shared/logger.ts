/**
 * Minimal structured logger.
 *
 * Emits one JSON object per line so logs are directly ingestible by any log
 * pipeline (Loki, CloudWatch, Datadog, `jq`). Deliberately dependency-free:
 * a logger is not worth a supply-chain risk in a service this size.
 *
 * Sensitive-looking keys are redacted before serialisation so credentials,
 * tokens and seed phrases can never reach the log stream.
 */

import { nowIso } from './text.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/** Keys whose values are never written to the log stream. */
const REDACT_KEY_PATTERN =
  /(pass(word|phrase)?|secret|token|api[-_]?key|authorization|cookie|mnemonic|seed|private[-_]?key|session)/i;

const MAX_REDACT_DEPTH = 6;

function redact(value: unknown, depth = 0): unknown {
  if (depth > MAX_REDACT_DEPTH) return '[Truncated]';
  if (value === null || typeof value !== 'object') return value;

  if (Array.isArray(value)) {
    return value.slice(0, 50).map((entry) => redact(entry, depth + 1));
  }

  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    output[key] = REDACT_KEY_PATTERN.test(key) ? '[REDACTED]' : redact(entry, depth + 1);
  }
  return output;
}

function serialiseError(error: Error): Record<string, unknown> {
  const base: Record<string, unknown> = {
    name: error.name,
    message: error.message,
    stack: error.stack,
  };
  const cause: unknown = error.cause;
  if (cause instanceof Error) {
    base['cause'] = serialiseError(cause);
  } else if (cause !== undefined) {
    base['cause'] = redact(cause);
  }
  return base;
}

function normalise(value: unknown): unknown {
  if (value instanceof Error) return serialiseError(value);
  return redact(value);
}

export type LogSink = (line: string) => void;

const defaultSink: LogSink = (line) => {
  process.stdout.write(`${line}\n`);
};

export interface LoggerOptions {
  readonly level?: LogLevel;
  readonly bindings?: Record<string, unknown>;
  readonly sink?: LogSink;
}

export class Logger {
  readonly level: LogLevel;
  private readonly bindings: Record<string, unknown>;
  private readonly sink: LogSink;

  constructor(options: LoggerOptions = {}) {
    this.level = options.level ?? 'info';
    this.bindings = options.bindings ?? {};
    this.sink = options.sink ?? defaultSink;
  }

  /** Returns a logger that stamps every record with additional context. */
  child(bindings: Record<string, unknown>): Logger {
    return new Logger({
      level: this.level,
      bindings: { ...this.bindings, ...bindings },
      sink: this.sink,
    });
  }

  isEnabled(level: LogLevel): boolean {
    return LEVEL_RANK[level] >= LEVEL_RANK[this.level];
  }

  debug(message: string, context?: Record<string, unknown>): void {
    this.write('debug', message, context);
  }

  info(message: string, context?: Record<string, unknown>): void {
    this.write('info', message, context);
  }

  warn(message: string, context?: Record<string, unknown>): void {
    this.write('warn', message, context);
  }

  error(message: string, context?: Record<string, unknown>): void {
    this.write('error', message, context);
  }

  private write(level: LogLevel, message: string, context?: Record<string, unknown>): void {
    if (!this.isEnabled(level)) return;

    const record: Record<string, unknown> = {
      ts: nowIso(),
      level,
      msg: message,
    };

    // Redaction is key-aware at every level, not just for nested values: a
    // top-level `password` field must be scrubbed exactly like a nested one.
    const assign = (source: Record<string, unknown>): void => {
      for (const [key, value] of Object.entries(source)) {
        record[key] = REDACT_KEY_PATTERN.test(key) ? '[REDACTED]' : normalise(value);
      }
    };

    assign(this.bindings);
    if (context) assign(context);

    let line: string;
    try {
      line = JSON.stringify(record);
    } catch {
      line = JSON.stringify({ ts: nowIso(), level: 'error', msg: 'log serialisation failed' });
    }
    this.sink(line);
  }
}

export function parseLogLevel(raw: string | undefined, fallback: LogLevel = 'info'): LogLevel {
  const candidate = (raw ?? '').trim().toLowerCase();
  if (candidate === 'debug' || candidate === 'info' || candidate === 'warn' || candidate === 'error') {
    return candidate;
  }
  return fallback;
}

/** Collects log lines in memory. Used by tests to assert on emitted records. */
export function createCapturingSink(): { sink: LogSink; lines: string[]; records: () => unknown[] } {
  const lines: string[] = [];
  return {
    sink: (line) => {
      lines.push(line);
    },
    lines,
    records: () => lines.map((line) => JSON.parse(line) as unknown),
  };
}
