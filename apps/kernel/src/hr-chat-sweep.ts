// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15 (S15-1, #7126): Worker sweep for queued, retryable, expired, and lost HR chat deliveries.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import { runHrChatJob, type HrChatJobDeps } from './hr-chat-job.ts';

const ACTOR = { type: 'system' as const, component: 'hr.chat.sweep' };
const SWEEP_BATCH = 50;

export interface HrChatSweepDeps extends HrChatJobDeps {
  workerDb: Db;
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
