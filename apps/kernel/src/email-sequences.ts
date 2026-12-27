// SPDX-License-Identifier: AGPL-3.0-only
// Worker sweep dispatching due active Email drip sequence enrollments (#8770, #13305).
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { Runtime } from '@ludy/kernel-runtime';
import type { EmailSequenceDispatchResult, EmailSequenceOrgCapDeferReason } from '@ludy/mod-email';
import { mailErrorCode } from './mail-queue.ts';

export const EMAIL_SEQUENCE_SWEEP_MS = 15_000;
const CLAIM_LIMIT = 50;
const PER_ORG_CLAIM_CAP = 10;
const ACTOR = { type: 'system', component: 'email.sequence' } as const;

export async function sweepEmailSequences(workerDb: Db, runtime: Runtime): Promise<number> {
  if (!runtime.installed('email')) return 0;
  const { rows } = await sql<{ org_id: string; enrollment_id: string }>`
    SELECT org_id, enrollment_id
      FROM ludy_email.sequence_enrollments_due_claim(${CLAIM_LIMIT}::int, ${PER_ORG_CLAIM_CAP}::int)`.execute(workerDb);

  const seen = new Set<string>();
  const orgDeferred = new Map<string, { reason: EmailSequenceOrgCapDeferReason; until: string }>();
  let processed = 0;
  for (const row of rows) {
    if (seen.has(row.enrollment_id)) continue;
    seen.add(row.enrollment_id);
    try {
      const knownDefer = orgDeferred.get(row.org_id);
      const input = knownDefer
        ? {
            enrollmentId: row.enrollment_id,
            orgEmailDeferReason: knownDefer.reason,
            orgEmailDeferUntil: knownDefer.until,
          }
        : { enrollmentId: row.enrollment_id };
      const result = await runtime.execute<EmailSequenceDispatchResult>(
        'email.sequence.dispatch_enrollment',
        input,
        { actor: ACTOR, orgId: row.org_id },
      );
      processed += 1;
      if (result.deferredEnrollmentIds) {
        for (const deferredId of result.deferredEnrollmentIds) {
          seen.add(deferredId);
        }
      }
      if (
        result.action === 'deferred' &&
        result.deferUntil &&
        (result.deferReason === 'daily_cap' ||
          result.deferReason === 'monthly_cap' ||
          result.deferReason === 'guard_paused')
      ) {
        orgDeferred.set(row.org_id, { reason: result.deferReason, until: result.deferUntil });
      }
    } catch (error) {
      console.error(`[email.sequence] sweep ${row.enrollment_id.slice(0, 8)}: ${mailErrorCode(error)}`);
    }
  }
  return processed;
}
