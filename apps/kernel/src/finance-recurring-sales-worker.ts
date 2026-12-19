// SPDX-License-Identifier: AGPL-3.0-only
// Daily 07:00 VN worker sweep for Recurring Sales Invoices (Wave 5C-A1; Refs #10100, #10099):
// scans ludy_finance.recurring_sales_invoices_due and creates UNISSUED sales e-invoice drafts
// via finance.recurring_sales_invoice.run_period (zero egress; never auto-issues e-invoices).
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { RecurringSalesInvoiceRunResult } from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';

export const FINANCE_RECURRING_SALES_CRON = '0 7 * * *';
export const FINANCE_RECURRING_SALES_TZ = 'Asia/Ho_Chi_Minh';
const SWEEP_PAGE_SIZE = 100;
const SWEEP_MAX_PAGES = 10;
const SYSTEM_ACTOR: Actor = { type: 'system', component: 'worker:finance-recurring-sales' };

/**
 * Generates unissued draft sales e-invoices for every due active recurring schedule across active orgs
 * with the `finance` app enabled. Isolates per-org/per-schedule errors and logs only short IDs & codes
 * (never schedule names or buyer PII).
 */
export async function sweepFinanceRecurringSales(deps: {
  runtime: Runtime;
  workerDb: Db;
  pageSize?: number;
}): Promise<number> {
  const pageSize = Math.max(1, Math.min(deps.pageSize ?? SWEEP_PAGE_SIZE, SWEEP_PAGE_SIZE));
  type DueRow = {
    org_id: string;
    schedule_id: string;
    next_run_on: string;
    cadence: string;
  };
  const seen = new Set<string>();
  let created = 0;
  let afterNextRunOn: string | null = null;
  let afterOrgId: string | null = null;
  let afterId: string | null = null;

  for (let page = 0; page < SWEEP_MAX_PAGES; page += 1) {
    const queryResult: { rows: DueRow[] } = await sql<DueRow>`
      SELECT org_id, schedule_id, next_run_on::text AS next_run_on, cadence
        FROM ludy_finance.recurring_sales_invoices_due(
          ${pageSize}::int,
          ${afterNextRunOn}::date,
          ${afterOrgId}::uuid,
          ${afterId}::uuid
        )`.execute(deps.workerDb);
    const { rows } = queryResult;
    if (rows.length === 0) break;

    for (const row of rows) {
      // Key by (org_id, schedule_id) so each schedule runs at most once per daily sweep (never catch-up floods).
      const key = `${row.org_id}:${row.schedule_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'finance', { fresh: true }))) continue;
        const result = await deps.runtime.execute<RecurringSalesInvoiceRunResult>(
          'finance.recurring_sales_invoice.run_period',
          { id: row.schedule_id },
          { actor: SYSTEM_ACTOR, orgId: row.org_id },
        );
        if (result.created) {
          created += 1;
        }
      } catch (error) {
        if (error instanceof DomainError && error.code === 'MODULE_OFF') continue;
        console.warn(
          `[finance-recurring-sales] schedule ${row.schedule_id.slice(0, 8)}`,
          error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
        );
      }
    }

    if (rows.length < pageSize) break;
    if (page === SWEEP_MAX_PAGES - 1) {
      console.warn('[finance-recurring-sales] reached sweep page cap; remaining due schedules will run on next pass');
      break;
    }
    const last: DueRow | undefined = rows[rows.length - 1];
    if (!last) break;
    afterNextRunOn = last.next_run_on;
    afterOrgId = last.org_id;
    afterId = last.schedule_id;
  }

  return created;
}
