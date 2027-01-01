// SPDX-License-Identifier: AGPL-3.0-only
// Read-only system command and query backing Ludy Flows scheduled trigger hr.leave.carryover_expiring (#14248).
// Uses worker-only SECURITY DEFINER ludy_hr.flow_leave_carryover_expiring_snapshot because
// ludy_hr.leave_carryover_entry and ludy_hr.payroll_leave_entry enforce RESTRICTIVE RLS requiring
// ctx_actor_type() = 'user'.
// Returns strictly non-PII per-(legal_entity_id, to_year) aggregate counts and urgency bucket ONLY
// (zero employee names, zero employee UUIDs, zero salaries, and zero raw individual day balances).
import { sql } from 'kysely';
import {
  vietnamToday,
  zHrFlowLeaveCarryoverExpiring,
  zHrFlowLeaveCarryoverExpiringInput,
  type HrFlowLeaveCarryoverExpiring,
  type HrLeaveCarryoverExpiryBucket,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { isoDate } from './payroll-dates.ts';

interface LeaveCarryoverExpiringSnapshotRow {
  legal_entity_id: string;
  to_year: number;
  expiring_soon_count: number;
  expired_unprocessed_count: number;
  total_at_risk_count: number;
  earliest_expiry_on: Date | string;
  bucket: string;
}

const DAY_MS = 86_400_000;
const DEFAULT_HORIZON_DAYS = 30;
const MAX_HORIZON_DAYS = 30;

function parseStrictUtcDateMs(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  const ms = Date.UTC(y!, m! - 1, d!);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== dateStr) {
    throw new DomainError('VALIDATION', 422, 'Invalid calendar date for leave carryover expiry evaluation');
  }
  return ms;
}

export function leaveCarryoverExpiryBucketOf(args: {
  asOfDate: string;
  earliestExpiryOn: string;
  expiredUnprocessedCount: number;
  expiringSoonCount: number;
}): HrLeaveCarryoverExpiryBucket | null {
  if (args.expiredUnprocessedCount > 0) return 'overdue';
  if (args.expiringSoonCount <= 0) return null;
  const daysLeft = Math.round(
    (parseStrictUtcDateMs(args.earliestExpiryOn) - parseStrictUtcDateMs(args.asOfDate)) / DAY_MS,
  );
  if (daysLeft <= 7) return 'd7';
  if (daysLeft <= 14) return 'd14';
  return 'd30';
}

async function findFlowLeaveCarryoverExpiring(
  ctx: QueryContext,
  input: unknown,
): Promise<HrFlowLeaveCarryoverExpiring[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Only the system actor may read leave carryover expiry flow alerts',
    );
  }
  const parsed = zHrFlowLeaveCarryoverExpiringInput.parse(input);
  const asOfDate = parsed.asOfDate ?? vietnamToday();
  parseStrictUtcDateMs(asOfDate);
  const horizonDays = parsed.horizonDays ?? DEFAULT_HORIZON_DAYS;
  if (horizonDays < 1 || horizonDays > MAX_HORIZON_DAYS) {
    throw new DomainError(
      'VALIDATION',
      422,
      `Leave carryover expiry horizon must be between 1 and ${MAX_HORIZON_DAYS} days`,
    );
  }

  const { rows } = await sql<LeaveCarryoverExpiringSnapshotRow>`
    SELECT
      legal_entity_id,
      to_year,
      expiring_soon_count,
      expired_unprocessed_count,
      total_at_risk_count,
      earliest_expiry_on,
      bucket
    FROM ludy_hr.flow_leave_carryover_expiring_snapshot(
      ${asOfDate}::date,
      ${horizonDays}::integer,
      ${parsed.legalEntityId ?? null}::uuid,
      ${parsed.toYear ?? null}::integer
    )
  `.execute(ctx.trx);

  const out: HrFlowLeaveCarryoverExpiring[] = [];
  for (const row of rows) {
    const expiringSoonCount = Math.max(0, Number(row.expiring_soon_count));
    const expiredUnprocessedCount = Math.max(0, Number(row.expired_unprocessed_count));
    const totalAtRiskCount = expiringSoonCount + expiredUnprocessedCount;
    if (totalAtRiskCount === 0) continue;
    const earliestExpiryOn = isoDate(row.earliest_expiry_on);
    const bucket = leaveCarryoverExpiryBucketOf({
      asOfDate,
      earliestExpiryOn,
      expiredUnprocessedCount,
      expiringSoonCount,
    });
    if (!bucket) continue;
    out.push(
      zHrFlowLeaveCarryoverExpiring.parse({
        legalEntityId: row.legal_entity_id,
        toYear: Number(row.to_year),
        expiringSoonCount,
        expiredUnprocessedCount,
        totalAtRiskCount,
        earliestExpiryOn,
        bucket,
      }),
    );
  }
  return out;
}

export const flowLeaveCarryoverExpiring = defineCommand({
  name: 'hr.flow.leave_carryover_expiring',
  input: zHrFlowLeaveCarryoverExpiringInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowLeaveCarryoverExpiring,
});

// Read-only system query counterpart to hr.flow.leave_carryover_expiring so scheduled sweeps
// never write nested R0 audit_event rows (#14101, #14104).
export const flowLeaveCarryoverExpiringQuery = defineQuery({
  name: 'hr.flow.leave_carryover_expiring_eval',
  input: zHrFlowLeaveCarryoverExpiringInput,
  access: 'system',
  handler: findFlowLeaveCarryoverExpiring,
});

export const hrLeaveCarryoverFlowCommands = [flowLeaveCarryoverExpiring];
export const hrLeaveCarryoverFlowQueries = [flowLeaveCarryoverExpiringQuery];
