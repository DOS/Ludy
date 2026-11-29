// SPDX-License-Identifier: AGPL-3.0-only
// Periodic worker sweep that closes stale meetings.summary runs (#2906): every 5 minutes, finds expired running
// meetings.summary runs through the worker-only definer ludy_meetings.summary_runs_expired_due (ids only, never
// prompt, result body, summary, decisions, or PII) and closes each through kernel.member_vy.run.finish in the
// org's system context with fixed code AGENT_RUN_NOT_LIVE.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { MemberVyRunErrorCode } from '@ludy/kernel';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';

export const MEETINGS_SUMMARY_SWEEP_CRON = '*/5 * * * *';
const PER_PASS = 100;

const ACTOR = { type: 'system' as const, component: 'meetings.summary.sweep' };
const EXPIRED_ERROR_CODE: MemberVyRunErrorCode = 'AGENT_RUN_NOT_LIVE';
const codeOf = (error: unknown) => (error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');

export interface MeetingsSummarySweepResult {
  found: number;
  closed: number;
  failures: number;
}

/** Closes expired running meetings.summary runs via kernel.member_vy.run.finish. */
export async function runMeetingsSummarySweep(deps: {
  runtime: Runtime;
  workerDb: Db;
  perPass?: number;
}): Promise<MeetingsSummarySweepResult> {
  const done: MeetingsSummarySweepResult = { found: 0, closed: 0, failures: 0 };
  const { rows } = await sql<{ org_id: string; run_id: string }>`
    SELECT org_id, run_id FROM ludy_meetings.summary_runs_expired_due(${deps.perPass ?? PER_PASS}::int)`.execute(deps.workerDb);
  for (const row of rows) {
    done.found += 1;
    try {
      const res = await deps.runtime.execute<{ closed: boolean }>(
        'kernel.member_vy.run.finish',
        { runId: row.run_id, errorCode: EXPIRED_ERROR_CODE },
        { actor: ACTOR, orgId: row.org_id },
      );
      if (res.closed) done.closed += 1;
    } catch (error: unknown) {
      done.failures += 1;
      console.warn(`[meetings-summary-sweep] org ${row.org_id.slice(0, 8)} run ${row.run_id.slice(0, 8)}`, codeOf(error));
    }
  }
  return done;
}
