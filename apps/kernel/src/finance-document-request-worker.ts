// SPDX-License-Identifier: AGPL-3.0-only
// Hourly internal worker sweep for Finance Document Request 3-day reminders (Wave 6A-1; Refs #10430, #10429).
// Zero egress: scans active orgs with the finance app enabled and queues human-approved reminder cards via
// finance.document_request.queue_due_reminders (never auto-sends outbound email without human approval).
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';

export const DOCUMENT_REQUEST_REMINDER_SWEEP_MS = 60 * 60 * 1000;
const SWEEP_ORG_PAGE_SIZE = 100;
const SWEEP_MAX_PAGES = 20;
const SYSTEM_ACTOR: Actor = { type: 'system', component: 'worker:finance-document-request-reminders' };

/**
 * Scans active orgs with the `finance` app enabled and queues human-approved reminder cards
 * for open document requests whose `next_remind_at <= now()`. Logs only short org IDs and error codes.
 */
export async function sweepFinanceDocumentRequestReminders(deps: {
  runtime: Runtime;
  workerDb: Db;
  pageSize?: number;
}): Promise<{ orgs: number; queued: number }> {
  const pageSize = Math.max(1, Math.min(deps.pageSize ?? SWEEP_ORG_PAGE_SIZE, SWEEP_ORG_PAGE_SIZE));
  let after: string | null = null;
  let orgs = 0;
  let queued = 0;

  for (let page = 0; page < SWEEP_MAX_PAGES; page += 1) {
    const { rows }: { rows: Array<{ org_id: string }> } = await sql<{ org_id: string }>`
      SELECT org_id
        FROM ludy_finance.period_close_due(${after}::uuid, ${pageSize}::int)
    `.execute(deps.workerDb);
    if (rows.length === 0) break;

    for (const row of rows) {
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'finance', { fresh: true }))) continue;
        const result = await deps.runtime.execute<{ checked: number; queued: number }>(
          'finance.document_request.queue_due_reminders',
          {},
          { actor: SYSTEM_ACTOR, orgId: row.org_id },
        );
        orgs += 1;
        queued += result.queued;
      } catch (error) {
        if (error instanceof DomainError && error.code === 'MODULE_OFF') continue;
        console.warn(
          `[finance-document-request-reminders] org ${row.org_id.slice(0, 8)}`,
          error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
        );
      }
    }

    if (rows.length < pageSize) break;
    after = rows.at(-1)?.org_id ?? null;
    if (!after) break;
  }

  return { orgs, queued };
}
