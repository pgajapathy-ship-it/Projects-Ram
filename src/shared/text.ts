/**
 * Pure text helpers shared across modules. No I/O, no state — trivially unit
 * testable and safe to call on untrusted input.
 */

import { createHash } from 'node:crypto';

/** Collapses runs of whitespace and trims. Safe on any string. */
export function collapseWhitespace(input: string): string {
  return input.replace(/\s+/gu, ' ').trim();
}

/**
 * Normalises text for comparison/deduplication: lower-cased, punctuation
 * stripped, whitespace collapsed. Two tips that differ only in formatting
 * collapse to the same normal form.
 */
export function normaliseForComparison(input: string): string {
  return collapseWhitespace(input)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Converts arbitrary text into a URL-safe slug.
 * Returns an empty string when the input has no usable characters.
 */
export function slugify(input: string, maxLength = 72): string {
  const base = collapseWhitespace(input)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');

  if (base.length <= maxLength) return base;

  const clipped = base.slice(0, maxLength);
  const lastDash = clipped.lastIndexOf('-');
  return (lastDash > maxLength * 0.6 ? clipped.slice(0, lastDash) : clipped).replace(/-+$/gu, '');
}

/**
 * Stable content fingerprint used for deduplication. Combining title and body
 * means the same advice re-published with a different title is still caught by
 * a title-only or body-only match, while unrelated tips never collide.
 */
export function contentFingerprint(title: string, body: string): string {
  const payload = `${normaliseForComparison(title)}\u0000${normaliseForComparison(body)}`;
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/** Truncates to at most `max` characters, appending an ellipsis when cut. */
export function truncate(input: string, max: number): string {
  if (max <= 0) return '';
  if (input.length <= max) return input;
  if (max <= 1) return input.slice(0, max);
  return `${input.slice(0, max - 1).trimEnd()}\u2026`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** Parses a boolean-ish env var. Returns `fallback` when unset/unrecognised. */
export function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const value = raw.trim().toLowerCase();
  if (value === '') return fallback;
  if (value === '1' || value === 'true' || value === 'yes' || value === 'on') return true;
  if (value === '0' || value === 'false' || value === 'no' || value === 'off') return false;
  return fallback;
}

/** Parses an integer env var, falling back when unset or not a finite integer. */
export function parseInteger(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(value) ? value : fallback;
}

/**
 * Escapes text for safe interpolation into HTML. Used by the server-rendered
 * markup paths (error pages); the client UI writes user data via `textContent`.
 */
export function escapeHtml(input: string): string {
  return input
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}
