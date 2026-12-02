// SPDX-License-Identifier: AGPL-3.0-only
// Periodic worker sweep that closes stale member-Vy runs (#2906, widened to every feature by #5817): every 5 minutes, finds expired running runs of a
// member's Vy, of any feature (meetings.summary was the first; catch_up, notes_minutes, ask, brief, transcribe and notes.* leave the same orphans), through
// the worker-only definer ludy_meetings.summary_runs_expired_due (the name is kept: the queue and this job already use it; ids only, never
// prompt, result body, summary, decisions, or PII) and closes each through kernel.member_vy.run.finish in the
// org's system context with fixed code AGENT_RUN_NOT_LIVE (or null when a ready result already exists so the run
// closes as succeeded instead of stalling behind LIMIT 100).
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { MemberVyRunErrorCode } from '@ludy/kernel';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';

export const MEETINGS_SUMMARY_SWEEP_CRON = '*/5 * * * *';
const PER_PASS = 100;

const ACTOR = { type: 'system' as const, component: 'meetings.member_vy.sweep' };
const EXPIRED_ERROR_CODE: MemberVyRunErrorCode = 'AGENT_RUN_NOT_LIVE';
const codeOf = (error: unknown) => (error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');

export interface MeetingsSummarySweepResult {
  found: number;
  closed: number;
  failures: number;
}

async function finishExpiredRun(runtime: Runtime, orgId: string, runId: string): Promise<{ closed: boolean }> {
  try {
    return await runtime.execute<{ closed: boolean }>(
      'kernel.member_vy.run.finish',
      { runId, errorCode: EXPIRED_ERROR_CODE },
      { actor: ACTOR, orgId },
    );
  } catch (error: unknown) {
    // When a ready result row already exists while ai_run is still running, member_vy_run_finish derives status='succeeded'
    // and raises SQLSTATE 22023 (mapped to DomainError INTERNAL) for a non-null errorCode. Retrying once with errorCode: null
    // closes only ready-backed runs as succeeded and still rejects non-ready runs inside SQL.
    if (error instanceof DomainError && error.code === 'INTERNAL') {
      return await runtime.execute<{ closed: boolean }>(
        'kernel.member_vy.run.finish',
        { runId, errorCode: null },
        { actor: ACTOR, orgId },
      );
    }
    throw error;
  }
}

/** Closes expired running member-Vy runs of every feature via kernel.member_vy.run.finish. */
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
      const res = await finishExpiredRun(deps.runtime, row.org_id, row.run_id);
      if (res.closed) done.closed += 1;
    } catch (error: unknown) {
      done.failures += 1;
      console.warn(`[meetings-summary-sweep] org ${row.org_id.slice(0, 8)} run ${row.run_id.slice(0, 8)}`, codeOf(error));
    }
  }
  return done;
}
