// SPDX-License-Identifier: AGPL-3.0-only
// Read-only system command backing Ludy Flows scheduled trigger hr.overtime.cap_warning (#14064).
// Uses worker-only SECURITY DEFINER ludy_hr.flow_overtime_cap_snapshot so SystemActor sweeps
// never bypass RLS carelessly and strictly enforce:
// - erased_at IS NULL
// - org_id / hr app active checks and legal_entity_id scoping
// Returns strictly non-PII aggregate counts ONLY (zero employee names, UUIDs, CCCDs, salaries, or OT rows).
import { sql } from 'kysely';
import {
  vietnamToday,
  zHrFlowOvertimeCapWarning,
  zHrFlowOvertimeCapWarningsInput,
  type HrFlowOvertimeCapWarning,
  type HrOvertimeAnnualCapHours,
  type HrOvertimeCapBucket,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import type { DecimalValue } from '@ludy/l10n-vn';
import { evaluateLaborCodeArt107Caps, normalizeAnnualCapHours } from './overtime-caps.ts';

interface OvertimeCapSnapshotRow {
  legal_entity_id: string;
  period_month: string;
  annual_cap_hours: number;
  near_monthly_count: number;
  over_monthly_count: number;
  near_annual_count: number;
  over_annual_count: number;
  over_daily_12h_count: number;
  bucket: string;
}

export interface OvertimeCapAggregateCounts {
  nearMonthlyCount: number;
  overMonthlyCount: number;
  nearAnnualCount: number;
  overAnnualCount: number;
  overDaily12hCount: number;
}

export interface EmployeeOvertimeCapTotalsInput {
  dailyPairs: ReadonlyArray<{
    normalShiftHours: DecimalValue | string | number;
    dailyOtHours: DecimalValue | string | number;
  }>;
  monthlyOtHours: DecimalValue | string | number;
  annualOtHours: DecimalValue | string | number;
  annualCapHours?: HrOvertimeAnnualCapHours;
}

export function overtimeCapBucketOf(counts: OvertimeCapAggregateCounts): HrOvertimeCapBucket | null {
  if (
    counts.overMonthlyCount > 0 ||
    counts.overAnnualCount > 0 ||
    counts.overDaily12hCount > 0
  ) {
    return 'over';
  }
  if (counts.nearMonthlyCount > 0 || counts.nearAnnualCount > 0) {
    return 'near';
  }
  return null;
}

/**
 * Pure deterministic Art. 107 aggregate counter reusing evaluateLaborCodeArt107Caps (decimal.js, 0 LLM tokens).
 * Keeps zero employee identifiers in its output.
 */
export function aggregateOvertimeCapWarnings(
  employees: readonly EmployeeOvertimeCapTotalsInput[],
  annualCapHours?: HrOvertimeAnnualCapHours,
): OvertimeCapAggregateCounts & { bucket: HrOvertimeCapBucket | null } {
  const cap = normalizeAnnualCapHours(annualCapHours);
  let nearMonthlyCount = 0;
  let overMonthlyCount = 0;
  let nearAnnualCount = 0;
  let overAnnualCount = 0;
  let overDaily12hCount = 0;

  for (const emp of employees) {
    const evalCap = evaluateLaborCodeArt107Caps({
      existingMonthlyOtHours: emp.monthlyOtHours,
      existingAnnualOtHours: emp.annualOtHours,
      annualCapHours: emp.annualCapHours ?? cap,
    });
    if (evalCap.exceedsMonthlyCap) overMonthlyCount += 1;
    else if (evalCap.nearMonthlyCap) nearMonthlyCount += 1;
    if (evalCap.exceedsAnnualCap) overAnnualCount += 1;
    else if (evalCap.nearAnnualCap) nearAnnualCount += 1;

    const hasDailyOver = emp.dailyPairs.some((pair) =>
      evaluateLaborCodeArt107Caps({
        normalShiftHoursToday: pair.normalShiftHours,
        existingDailyOtHours: pair.dailyOtHours,
        annualCapHours: emp.annualCapHours ?? cap,
      }).exceedsDailyCombinedCap,
    );
    if (hasDailyOver) overDaily12hCount += 1;
  }

  const counts: OvertimeCapAggregateCounts = {
    nearMonthlyCount,
    overMonthlyCount,
    nearAnnualCount,
    overAnnualCount,
    overDaily12hCount,
  };
  return {
    ...counts,
    bucket: overtimeCapBucketOf(counts),
  };
}

async function findFlowOvertimeCapWarnings(
  ctx: QueryContext,
  input: unknown,
): Promise<HrFlowOvertimeCapWarning[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Only the system actor may read overtime cap flow warnings',
    );
  }
  const parsed = zHrFlowOvertimeCapWarningsInput.parse(input);
  const asOfDate = parsed.asOfDate ?? vietnamToday();
  const { rows } = await sql<OvertimeCapSnapshotRow>`
    SELECT
      legal_entity_id,
      period_month,
      annual_cap_hours,
      near_monthly_count,
      over_monthly_count,
      near_annual_count,
      over_annual_count,
      over_daily_12h_count,
      bucket
    FROM ludy_hr.flow_overtime_cap_snapshot(
      ${asOfDate}::date,
      ${parsed.legalEntityId ?? null}::uuid
    )
  `.execute(ctx.trx);

  const out: HrFlowOvertimeCapWarning[] = [];
  for (const row of rows) {
    const counts: OvertimeCapAggregateCounts = {
      nearMonthlyCount: Math.max(0, Number(row.near_monthly_count)),
      overMonthlyCount: Math.max(0, Number(row.over_monthly_count)),
      nearAnnualCount: Math.max(0, Number(row.near_annual_count)),
      overAnnualCount: Math.max(0, Number(row.over_annual_count)),
      overDaily12hCount: Math.max(0, Number(row.over_daily_12h_count)),
    };
    const bucket = overtimeCapBucketOf(counts);
    if (!bucket) continue;
    out.push(
      zHrFlowOvertimeCapWarning.parse({
        legalEntityId: row.legal_entity_id,
        periodMonth: row.period_month,
        annualCapHours: normalizeAnnualCapHours(Number(row.annual_cap_hours)),
        ...counts,
        bucket,
      }),
    );
  }
  return out;
}

export const flowOvertimeCapWarnings = defineCommand({
  name: 'hr.flow.overtime_cap_warnings',
  input: zHrFlowOvertimeCapWarningsInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowOvertimeCapWarnings,
});

// Read-only system query counterpart to hr.flow.overtime_cap_warnings so scheduled sweeps
// never write nested R0 audit_event rows (#14101, #14104).
export const flowOvertimeCapWarningsQuery = defineQuery({
  name: 'hr.flow.overtime_cap_warnings_eval',
  input: zHrFlowOvertimeCapWarningsInput,
  access: 'system',
  handler: findFlowOvertimeCapWarnings,
});

export const hrOvertimeCapFlowCommands = [flowOvertimeCapWarnings];
export const hrOvertimeCapFlowQueries = [flowOvertimeCapWarningsQuery];
