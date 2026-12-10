// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15 (S15-1, #7126; #7267 cron sweep): Worker sweeps for HR chat reminders and queued/retryable/expired/lost deliveries.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import {
  HR_CHAT_QUIET_END_HOUR_VN,
  HR_CHAT_QUIET_START_HOUR_VN,
  type HrChatRemindersResult,
} from '@ludy/kernel-contract';
import type { Runtime } from '@ludy/kernel-runtime';
import { runHrChatJob, type HrChatJobDeps } from './hr-chat-job.ts';

const ACTOR = { type: 'system' as const, component: 'hr.chat.sweep' };
const REMINDERS_ACTOR = { type: 'system' as const, component: 'hr.chat.reminders_sweep' };
const SWEEP_BATCH = 50;
const REMINDERS_DUE_BATCH = 200;
const MAX_DUE_ORG_PAGES = 50;
const VN_OFFSET_MS = 7 * 60 * 60_000;

export interface HrChatSweepDeps extends HrChatJobDeps {
  workerDb: Db;
}

export interface HrChatRemindersSweepDeps {
  runtime: Runtime;
  workerDb: Db;
  now?: Date;
  cursorOrgId?: string | null;
}

export interface HrChatRemindersSweepTotals {
  skippedQuietHours: boolean;
  orgs: number;
  attendanceQueued: number;
  approvalDigestQueued: number;
  deduplicated: number;
  failed: number;
  nextCursorOrgId: string | null;
}

export async function runHrChatSweep(
  deps: HrChatSweepDeps,
): Promise<{ sent: number; failed: number; ambiguous: number; skipped: number }> {
  const summary = { sent: 0, failed: 0, ambiguous: 0, skipped: 0 };
  const { rows } = await sql<{ org_id: string; id: string; action: 'send' | 'lost' | 'expire' }>`
    SELECT org_id, id, action FROM ludy_hr.chat_delivery_open(${SWEEP_BATCH}::int)
  `.execute(deps.workerDb);

  for (const row of rows) {
    try {
      const hrOn = await deps.runtime.appOn(row.org_id, 'hr', { fresh: true });
      if (!hrOn) {
        summary.skipped += 1;
        continue;
      }

      if (row.action === 'lost') {
        await deps.runtime.execute(
          'hr.chat.delivery.record',
          { id: row.id, outcome: 'ambiguous', httpStatus: null, code: 'WORKER_LOST' },
          { actor: ACTOR, orgId: row.org_id },
        );
        summary.ambiguous += 1;
        continue;
      }

      if (row.action === 'expire') {
        await deps.runtime.execute(
          'hr.chat.delivery.record',
          { id: row.id, outcome: 'expired', httpStatus: null, code: 'DELIVERY_EXPIRED' },
          { actor: ACTOR, orgId: row.org_id },
        );
        summary.failed += 1;
        continue;
      }

      const result = await runHrChatJob(deps, { orgId: row.org_id, id: row.id });
      summary[result] += 1;
    } catch (error) {
      console.error(
        `[hr-chat-sweep] delivery ${row.id.slice(0, 8)}`,
        error instanceof Error ? error.name : typeof error,
      );
      summary.failed += 1;
    }
  }

  return summary;
}

export async function runHrChatRemindersSweep(
  deps: HrChatRemindersSweepDeps,
): Promise<HrChatRemindersSweepTotals> {
  const now = deps.now ?? new Date();
  const hourVn = new Date(now.getTime() + VN_OFFSET_MS).getUTCHours();
  if (hourVn >= HR_CHAT_QUIET_START_HOUR_VN || hourVn < HR_CHAT_QUIET_END_HOUR_VN) {
    return {
      skippedQuietHours: true,
      orgs: 0,
      attendanceQueued: 0,
      approvalDigestQueued: 0,
      deduplicated: 0,
      failed: 0,
      nextCursorOrgId: deps.cursorOrgId ?? null,
    };
  }

  const totals: HrChatRemindersSweepTotals = {
    skippedQuietHours: false,
    orgs: 0,
    attendanceQueued: 0,
    approvalDigestQueued: 0,
    deduplicated: 0,
    failed: 0,
    nextCursorOrgId: null,
  };

  let afterOrgId: string | null = deps.cursorOrgId ?? null;
  for (let page = 0; page < MAX_DUE_ORG_PAGES; page += 1) {
    let { rows } = await sql<{ org_id: string }>`
      SELECT org_id
      FROM ludy_hr.chat_reminders_due_orgs(${REMINDERS_DUE_BATCH}::int, ${afterOrgId}::uuid)
      ORDER BY org_id ASC
    `.execute(deps.workerDb);
    if (rows.length === 0 && page === 0 && afterOrgId !== null) {
      afterOrgId = null;
      ({ rows } = await sql<{ org_id: string }>`
        SELECT org_id
        FROM ludy_hr.chat_reminders_due_orgs(${REMINDERS_DUE_BATCH}::int, NULL::uuid)
        ORDER BY org_id ASC
      `.execute(deps.workerDb));
    }
    if (rows.length === 0) {
      totals.nextCursorOrgId = null;
      break;
    }

    for (const row of rows) {
      try {
        const hrOn = await deps.runtime.appOn(row.org_id, 'hr', { fresh: true });
        if (!hrOn) {
          continue;
        }

        const res = await deps.runtime.execute<HrChatRemindersResult>(
          'hr.chat.reminders_sweep',
          deps.now ? { atIso: deps.now.toISOString() } : {},
          { actor: REMINDERS_ACTOR, orgId: row.org_id },
        );
        totals.orgs += 1;
        totals.attendanceQueued += res.attendanceQueued;
        totals.approvalDigestQueued += res.approvalDigestQueued;
        totals.deduplicated += res.deduplicated;
      } catch (error) {
        console.error(
          `[hr-chat-reminders-sweep] org ${row.org_id.slice(0, 8)}`,
          error instanceof Error ? error.name : typeof error,
        );
        totals.failed += 1;
      }
    }

    afterOrgId = rows[rows.length - 1]!.org_id;
    if (rows.length < REMINDERS_DUE_BATCH) {
      totals.nextCursorOrgId = null;
      break;
    }
    totals.nextCursorOrgId = afterOrgId;
  }

  return totals;
}
