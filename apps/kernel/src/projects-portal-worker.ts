// SPDX-License-Identifier: AGPL-3.0-only
// Nightly keeping cleanup worker for Projects Client Portal OTP challenges (#5894, parent #2603, ADR-0053, ADR-0062).
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { Runtime, SystemActor } from '@ludy/kernel-runtime';

export const PORTAL_OTP_RETENTION_HOURS = 24;
const SWEEP_ORG_BATCH = 500;
const SWEEP_ORG_BATCH_MAX = 5000;

const PORTAL_CLEANUP_ACTOR: SystemActor = {
  type: 'system',
  component: 'worker:projects-portal-otp-cleanup',
};

export async function sweepPortalOtpCleanup(deps: {
  workerDb: Db;
  runtime: Runtime;
  now?: Date;
  batchSize?: number;
  log?: Pick<Console, 'log' | 'error'>;
}): Promise<{ orgs: number; deleted: number }> {
  const log = deps.log ?? console;
  const nowMs = (deps.now ?? new Date()).getTime();
  const cutoff = new Date(nowMs - PORTAL_OTP_RETENTION_HOURS * 3_600_000);
  const rawBatch = deps.batchSize !== undefined && Number.isFinite(deps.batchSize) ? deps.batchSize : SWEEP_ORG_BATCH;
  const batchSize = Math.min(Math.max(Math.trunc(rawBatch), 1), SWEEP_ORG_BATCH_MAX);

  const totals = { orgs: 0, deleted: 0 };
  let afterOrgId: string | null = null;
  for (;;) {
    const { rows: orgs } = await sql<{ org_id: string }>`
      SELECT org_id
        FROM ludy_projects.cleanup_portal_otp_due_orgs(${cutoff}::timestamptz, ${batchSize}::int, ${afterOrgId}::uuid)
       ORDER BY org_id ASC`.execute(deps.workerDb);
    if (orgs.length === 0) break;

    const prevCursor = afterOrgId;
    for (const row of orgs) {
      afterOrgId = row.org_id;
      try {
        const res = await deps.runtime.execute<{ deleted: number }>(
          'kernel.projects_portal.otp_cleanup',
          { cutoff: cutoff.toISOString() },
          { actor: PORTAL_CLEANUP_ACTOR, orgId: row.org_id },
        );
        totals.orgs += 1;
        totals.deleted += res.deleted;
      } catch (error) {
        log.error(`[projects-portal-cleanup] org ${row.org_id.slice(0, 8)} failed`, error instanceof Error ? error.name : 'error');
      }
    }

    if (orgs.length < batchSize) break;
    if (prevCursor !== null && afterOrgId !== null && afterOrgId <= prevCursor) break;
  }
  return totals;
}
