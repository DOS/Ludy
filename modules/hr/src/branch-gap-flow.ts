// SPDX-License-Identifier: AGPL-3.0-only
// Read-only system command and query backing Ludy Flows scheduled trigger hr.shift.staffing_gap (#14191).
// Uses worker-only SECURITY DEFINER ludy_hr.flow_shift_staffing_gap_snapshot because
// ludy_hr.shift_staffing_target, shift_template, shift_assignment, work_location, and department
// enforce RESTRICTIVE RLS requiring ctx_actor_type() = 'user'.
// Returns strictly non-PII per-legal_entity_id aggregate counts ONLY
// (zero employee IDs, zero candidate names, zero branch/department names, zero PII).
import { sql } from 'kysely';
import {
  vietnamToday,
  zHrFlowShiftStaffingGap,
  zHrFlowShiftStaffingGapsInput,
  type HrFlowShiftStaffingGap,
  type HrShiftStaffingGapBucket,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { DAY_MS, addDaysLocalDate, mondayOfLocalWeek } from './shifts.ts';

interface ShiftStaffingGapSnapshotRow {
  legal_entity_id: string;
  critical_count: number;
  warn_count: number;
  total_gaps: number;
  bucket: string;
}

const MAX_FLOW_STAFFING_GAP_SPAN_DAYS = 31;

function parseStrictUtcDateMs(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  const ms = Date.UTC(y!, m! - 1, d!);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== dateStr) {
    throw new DomainError('VALIDATION', 422, 'Invalid calendar date for staffing gap evaluation');
  }
  return ms;
}

export function shiftStaffingGapBucketOf(counts: {
  criticalCount: number;
  warnCount: number;
}): HrShiftStaffingGapBucket | null {
  if (counts.criticalCount > 0) return 'critical';
  if (counts.warnCount > 0) return 'warn';
  return null;
}

export function defaultStaffingGapWeekWindow(todayIso: string): {
  dateFrom: string;
  dateTo: string;
} {
  const dateFrom = mondayOfLocalWeek(todayIso);
  return {
    dateFrom,
    dateTo: addDaysLocalDate(dateFrom, 6),
  };
}

async function findFlowShiftStaffingGaps(
  ctx: QueryContext,
  input: unknown,
): Promise<HrFlowShiftStaffingGap[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Only the system actor may read shift staffing gap flow alerts',
    );
  }
  const parsed = zHrFlowShiftStaffingGapsInput.parse(input);
  let dateFrom: string;
  let dateTo: string;
  if (parsed.dateFrom || parsed.dateTo) {
    if (!parsed.dateFrom || !parsed.dateTo) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Both dateFrom and dateTo must be provided together',
      );
    }
    const fromMs = parseStrictUtcDateMs(parsed.dateFrom);
    const toMs = parseStrictUtcDateMs(parsed.dateTo);
    if (toMs < fromMs) {
      throw new DomainError('VALIDATION', 422, 'dateTo must be on or after dateFrom');
    }
    if (Math.round((toMs - fromMs) / DAY_MS) + 1 > MAX_FLOW_STAFFING_GAP_SPAN_DAYS) {
      throw new DomainError(
        'VALIDATION',
        422,
        `Shift staffing gap window may span at most ${MAX_FLOW_STAFFING_GAP_SPAN_DAYS} days`,
      );
    }
    dateFrom = parsed.dateFrom;
    dateTo = parsed.dateTo;
  } else {
    const win = defaultStaffingGapWeekWindow(vietnamToday());
    dateFrom = win.dateFrom;
    dateTo = win.dateTo;
  }

  const { rows } = await sql<ShiftStaffingGapSnapshotRow>`
    SELECT
      legal_entity_id,
      critical_count,
      warn_count,
      total_gaps,
      bucket
    FROM ludy_hr.flow_shift_staffing_gap_snapshot(
      ${dateFrom}::date,
      ${dateTo}::date,
      ${parsed.legalEntityId ?? null}::uuid
    )
  `.execute(ctx.trx);

  const out: HrFlowShiftStaffingGap[] = [];
  for (const row of rows) {
    const criticalCount = Math.max(0, Number(row.critical_count));
    const warnCount = Math.max(0, Number(row.warn_count));
    const totalGaps = criticalCount + warnCount;
    const bucket = shiftStaffingGapBucketOf({ criticalCount, warnCount });
    if (!bucket || totalGaps === 0) continue;
    out.push(
      zHrFlowShiftStaffingGap.parse({
        legalEntityId: row.legal_entity_id,
        dateFrom,
        dateTo,
        criticalCount,
        warnCount,
        totalGaps,
        bucket,
      }),
    );
  }
  return out;
}

export const flowShiftStaffingGaps = defineCommand({
  name: 'hr.flow.shift_staffing_gaps',
  input: zHrFlowShiftStaffingGapsInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowShiftStaffingGaps,
});

// Read-only system query counterpart to hr.flow.shift_staffing_gaps so scheduled sweeps
// never write nested R0 audit_event rows (#14101, #14104).
export const flowShiftStaffingGapsQuery = defineQuery({
  name: 'hr.flow.shift_staffing_gaps_eval',
  input: zHrFlowShiftStaffingGapsInput,
  access: 'system',
  handler: findFlowShiftStaffingGaps,
});

export const hrBranchGapFlowCommands = [flowShiftStaffingGaps];
export const hrBranchGapFlowQueries = [flowShiftStaffingGapsQuery];
