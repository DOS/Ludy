// SPDX-License-Identifier: AGPL-3.0-only
// Worker sweep dispatching due active Email drip sequence enrollments (#8770).
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { Runtime } from '@ludy/kernel-runtime';
import { mailErrorCode } from './mail-queue.ts';

export const EMAIL_SEQUENCE_SWEEP_MS = 15_000;
const CLAIM_LIMIT = 50;
const ACTOR = { type: 'system', component: 'email.sequence' } as const;

export async function sweepEmailSequences(workerDb: Db, runtime: Runtime): Promise<number> {
  if (!runtime.installed('email')) return 0;
  const { rows } = await sql<{ org_id: string; enrollment_id: string }>`
    SELECT org_id, enrollment_id FROM ludy_email.sequence_enrollments_due_claim(${CLAIM_LIMIT}::int)`.execute(workerDb);

  const seen = new Set<string>();
  let processed = 0;
  for (const row of rows) {
    if (seen.has(row.enrollment_id)) continue;
    seen.add(row.enrollment_id);
    try {
      await runtime.execute(
        'email.sequence.dispatch_enrollment',
        { enrollmentId: row.enrollment_id },
        { actor: ACTOR, orgId: row.org_id },
      );
      processed += 1;
    } catch (error) {
      console.error(`[email.sequence] sweep ${row.enrollment_id.slice(0, 8)}: ${mailErrorCode(error)}`);
    }
  }
  return processed;
}
