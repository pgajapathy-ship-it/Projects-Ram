/**
 * Readiness probe implementation.
 *
 * Readiness must exercise the actual dependency (the database), not just report
 * that the process is up — otherwise a broken database keeps receiving traffic.
 */

import type { DatabaseSync } from 'node:sqlite';
import { asRecord } from '../infrastructure/database/db.ts';

/** Result of a readiness probe. */
export interface ReadinessReport {
  readonly ready: boolean;
  readonly detail: string;
}

export function checkReadinessFromDb(db: DatabaseSync): ReadinessReport {
  try {
    const row = asRecord(db.prepare('SELECT COUNT(*) AS total FROM tips').get());
    const total = Number(row['total'] ?? 0);
    return { ready: true, detail: `database reachable, ${total} tip(s) stored` };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown error';
    return { ready: false, detail: `database query failed: ${message}` };
  }
}
