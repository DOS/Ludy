// SPDX-License-Identifier: AGPL-3.0-only
// Monthly Retainer Rollover & deterministic Budget/Scope-Creep Health inputs (Wave 17B Slice 3, Refs #8348, Refs #8338).
// All hours, money, percentage, and rollover arithmetic runs strictly via decimal.js; reads obey org_id + #2604 private-project RLS.
import { sql } from 'kysely';
import {
  DEFAULT_TIME_ZONE,
  PROJECT_RETAINER_ROLLOVER_MONTHS_DEFAULT,
  zProjectBudgetHealthInputsQueryInput,
  zProjectRetainerRolloverInput,
  zonedDate,
  zonedInstant,
  type ProjectBillingMode,
  type ProjectBudgetCurrency,
  type ProjectBudgetHealthMetrics,
  type ProjectBudgetScopeCreepReason,
  type ProjectRetainerRolloverPeriod,
  type ProjectRetainerRolloverResult,
  type ProjectStatus,
} from '@ludy/kernel-contract';
import { Decimal, computeProjectBudgetSummaryFromTotals, money } from '@ludy/l10n-vn';
import { defineQuery } from '@ludy/kernel-runtime';
import {
  READERS,
  canManageProject,
  formatBudgetDecimalOutput,
  loadProject,
  loadProjectMarginSummary,
  userOf,
  type Trx,
} from './shared.ts';

const ZERO = new Decimal(0);
const SIXTY = new Decimal(60);
const HUNDRED = new Decimal(100);
const THIRTY = new Decimal(30);
const EIGHTY = new Decimal(80);
const MILESTONE_CONTEXT_LIMIT = 5;

const LEGACY_IANA_TIMEZONES: Readonly<Record<string, string>> = {
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
};

function canonicalTimeZone(tz: string | null | undefined): string {
  const raw = tz ?? DEFAULT_TIME_ZONE;
  return LEGACY_IANA_TIMEZONES[raw] ?? raw;
}

export interface MonthlyTimeBucket {
  billableMinutes: number;
  nonBillableMinutes: number;
  usedAmount: string;
  unbilledAmount: string;
}

export interface ProjectBudgetHealthInputsSource {
  project: {
    id: string;
    name: string;
    status: ProjectStatus;
    clientPartyId: string | null;
    billingMode: ProjectBillingMode | null;
    currency: ProjectBudgetCurrency;
  };
  metrics: ProjectBudgetHealthMetrics;
  milestoneLabels: string[];
  periodCount: number;
  suggestedInvoiceRef: string | null;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatYearMonth(year: number, monthIndexZeroBased: number): string {
  const normalizedYear = year + Math.floor(monthIndexZeroBased / 12);
  const normalizedMonth = ((monthIndexZeroBased % 12) + 12) % 12;
  return `${String(normalizedYear).padStart(4, '0')}-${pad2(normalizedMonth + 1)}`;
}

/** Builds `months` contiguous YYYY-MM keys ending at `todayDate` (YYYY-MM-DD) plus exact timezone UTC bounds. */
export function buildRetainerMonthWindow(
  todayDate: string,
  months: number,
  timeZone: string,
): {
  monthKeys: string[];
  windowStartIso: string;
  windowEndExclusiveIso: string;
} {
  const [yearStr, monthStr] = todayDate.split('-');
  const endYear = Number(yearStr);
  const endMonthZero = Number(monthStr) - 1;
  const count = Math.max(1, Math.min(12, Math.trunc(months)));
  const monthKeys: string[] = [];
  for (let offset = count - 1; offset >= 0; offset--) {
    monthKeys.push(formatYearMonth(endYear, endMonthZero - offset));
  }
  const firstMonth = monthKeys[0]!;
  const nextMonthAfterEnd = formatYearMonth(endYear, endMonthZero + 1);
  const windowStartIso = new Date(zonedInstant(timeZone, `${firstMonth}-01`, 0)).toISOString();
  const windowEndExclusiveIso = new Date(zonedInstant(timeZone, `${nextMonthAfterEnd}-01`, 0)).toISOString();
  return { monthKeys, windowStartIso, windowEndExclusiveIso };
}

function parseOptionalDecimal(value: string | null | undefined): InstanceType<typeof Decimal> | null {
  if (value === null || value === undefined || value.trim() === '') return null;
  return money(value);
}

/**
 * Pure decimal.js sequential monthly retainer rollover calculator.
 * For each calendar month in `monthKeys`:
 *   - carryInHours = previous month's carryOutHours (0.00 for first month in window when quota exists)
 *   - netDeltaHours = allocatedHours - usedBillableHours
 *   - carryOutHours = carryInHours + netDeltaHours
 * Same exact cumulative carry-in/carry-out applies to monthly quota amount when configured.
 */
export function computeRetainerRolloverPeriods(params: {
  monthKeys: readonly string[];
  monthlyQuotaHours: string | null;
  monthlyQuotaAmount: string | null;
  buckets: ReadonlyMap<string, MonthlyTimeBucket>;
}): {
  periods: ProjectRetainerRolloverPeriod[];
  currentRolloverHours: string | null;
  currentRolloverAmount: string | null;
  overageWarning: boolean;
} {
  const quotaHoursDec = parseOptionalDecimal(params.monthlyQuotaHours);
  const quotaAmountDec = parseOptionalDecimal(params.monthlyQuotaAmount);

  let carryHoursDec: InstanceType<typeof Decimal> | null = quotaHoursDec !== null ? ZERO : null;
  let carryAmountDec: InstanceType<typeof Decimal> | null = quotaAmountDec !== null ? ZERO : null;

  const periods: ProjectRetainerRolloverPeriod[] = [];

  for (const month of params.monthKeys) {
    const bucket = params.buckets.get(month);
    const billableMinutes = bucket ? Math.max(0, Math.trunc(bucket.billableMinutes)) : 0;
    const nonBillableMinutes = bucket ? Math.max(0, Math.trunc(bucket.nonBillableMinutes)) : 0;

    const usedBillableHoursDec = new Decimal(billableMinutes)
      .div(SIXTY)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const usedNonBillableHoursDec = new Decimal(nonBillableMinutes)
      .div(SIXTY)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const usedAmountDec = (bucket ? money(bucket.usedAmount) : ZERO).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const unbilledAmountDec = (bucket ? money(bucket.unbilledAmount) : ZERO).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

    let allocatedHours: string | null = null;
    let carryInHours: string | null = null;
    let netDeltaHours: string | null = null;
    let carryOutHours: string | null = null;
    let carryOutHoursDec: InstanceType<typeof Decimal> | null = null;

    if (quotaHoursDec !== null && carryHoursDec !== null) {
      const alloc = quotaHoursDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const delta = alloc.minus(usedBillableHoursDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const nextCarry = carryHoursDec.plus(delta).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      allocatedHours = alloc.toFixed(2);
      carryInHours = carryHoursDec.toFixed(2);
      netDeltaHours = delta.toFixed(2);
      carryOutHours = nextCarry.toFixed(2);
      carryOutHoursDec = nextCarry;
      carryHoursDec = nextCarry;
    }

    let allocatedAmount: string | null = null;
    let carryInAmount: string | null = null;
    let carryOutAmount: string | null = null;
    let carryOutAmountDec: InstanceType<typeof Decimal> | null = null;

    if (quotaAmountDec !== null && carryAmountDec !== null) {
      const allocAmt = quotaAmountDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const nextCarryAmt = carryAmountDec
        .plus(allocAmt)
        .minus(usedAmountDec)
        .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      allocatedAmount = allocAmt.toFixed(2);
      carryInAmount = carryAmountDec.toFixed(2);
      carryOutAmount = nextCarryAmt.toFixed(2);
      carryOutAmountDec = nextCarryAmt;
      carryAmountDec = nextCarryAmt;
    }

    let utilizationPercent: string | null = null;
    if (quotaHoursDec !== null && quotaHoursDec.greaterThan(ZERO)) {
      utilizationPercent = usedBillableHoursDec
        .mul(HUNDRED)
        .div(quotaHoursDec)
        .toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
        .toFixed(1);
    } else if (quotaAmountDec !== null && quotaAmountDec.greaterThan(ZERO)) {
      utilizationPercent = usedAmountDec
        .mul(HUNDRED)
        .div(quotaAmountDec)
        .toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
        .toFixed(1);
    }

    const overage =
      (carryOutHoursDec !== null && carryOutHoursDec.isNegative()) ||
      (carryOutAmountDec !== null && carryOutAmountDec.isNegative());

    periods.push({
      month,
      allocatedHours,
      usedBillableHours: usedBillableHoursDec.toFixed(2),
      usedNonBillableHours: usedNonBillableHoursDec.toFixed(2),
      carryInHours,
      netDeltaHours,
      carryOutHours,
      utilizationPercent,
      allocatedAmount,
      usedAmount: usedAmountDec.toFixed(2),
      carryInAmount,
      carryOutAmount,
      unbilledAmount: unbilledAmountDec.toFixed(2),
      overage,
    });
  }

  const last = periods.at(-1);
  return {
    periods,
    currentRolloverHours: last?.carryOutHours ?? null,
    currentRolloverAmount: last?.carryOutAmount ?? null,
    overageWarning: last?.overage ?? false,
  };
}

async function queryMonthlyTimeBuckets(
  trx: Trx,
  orgId: string,
  projectId: string,
  timeZone: string,
  windowStartIso: string,
  windowEndExclusiveIso: string,
): Promise<Map<string, MonthlyTimeBucket>> {
  const { rows } = await sql<{
    month_key: string;
    billable_minutes: number;
    non_billable_minutes: number;
    used_amount: string;
    unbilled_amount: string;
  }>`
    SELECT
      pg_catalog.to_char(te.started_at AT TIME ZONE ${timeZone}, 'YYYY-MM') AS month_key,
      COALESCE(pg_catalog.sum(CASE WHEN te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS billable_minutes,
      COALESCE(pg_catalog.sum(CASE WHEN NOT te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS non_billable_minutes,
      COALESCE(
        pg_catalog.sum(
          CASE
            WHEN te.billable AND te.hourly_rate IS NOT NULL
            THEN pg_catalog.round((te.duration_minutes::numeric * te.hourly_rate) / 60, 2)
            ELSE 0
          END
        ),
        0
      )::text AS used_amount,
      COALESCE(
        pg_catalog.sum(
          CASE
            WHEN te.billable AND te.hourly_rate IS NOT NULL AND te.billed_at IS NULL
            THEN pg_catalog.round((te.duration_minutes::numeric * te.hourly_rate) / 60, 2)
            ELSE 0
          END
        ),
        0
      )::text AS unbilled_amount
    FROM ludy_projects.time_entry te
    WHERE te.org_id = ${orgId}::uuid
      AND te.project_id = ${projectId}::uuid
      AND te.ended_at IS NOT NULL
      AND te.duration_minutes IS NOT NULL
      AND te.started_at >= ${windowStartIso}::timestamptz
      AND te.started_at < ${windowEndExclusiveIso}::timestamptz
      AND (
        te.task_id IS NULL
        OR EXISTS (
          SELECT 1
          FROM ludy_kernel.task t
          WHERE t.org_id = te.org_id
            AND t.id = te.task_id
        )
      )
    GROUP BY 1
    ORDER BY 1 ASC`.execute(trx);

  const map = new Map<string, MonthlyTimeBucket>();
  for (const row of rows) {
    map.set(row.month_key, {
      billableMinutes: Number(row.billable_minutes ?? 0),
      nonBillableMinutes: Number(row.non_billable_minutes ?? 0),
      usedAmount: row.used_amount ?? '0.00',
      unbilledAmount: row.unbilled_amount ?? '0.00',
    });
  }
  return map;
}

export const projectBudgetRetainerRollover = defineQuery({
  name: 'projects.budget.retainer_rollover',
  input: zProjectRetainerRolloverInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectRetainerRolloverResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const months = input.months ?? PROJECT_RETAINER_ROLLOVER_MONTHS_DEFAULT;
    const timeZone = canonicalTimeZone(input.timeZone);

    const { rows: clockRows } = await sql<{ now_ts: Date | string }>`SELECT pg_catalog.now() AS now_ts`.execute(ctx.trx);
    const nowDate = clockRows[0]?.now_ts ? new Date(clockRows[0].now_ts) : new Date();
    const todayDate = zonedDate(timeZone, nowDate.getTime());
    const { monthKeys, windowStartIso, windowEndExclusiveIso } = buildRetainerMonthWindow(todayDate, months, timeZone);

    const buckets = await queryMonthlyTimeBuckets(
      ctx.trx,
      ctx.orgId,
      project.id,
      timeZone,
      windowStartIso,
      windowEndExclusiveIso,
    );

    const monthlyQuotaHours = formatBudgetDecimalOutput(project.budget_hours);
    const monthlyQuotaAmount = formatBudgetDecimalOutput(project.budget_amount);

    const rollover = computeRetainerRolloverPeriods({
      monthKeys,
      monthlyQuotaHours,
      monthlyQuotaAmount,
      buckets,
    });

    return {
      projectId: project.id,
      projectName: project.name,
      billingMode: project.billing_mode,
      currency: project.budget_currency,
      timeZone,
      months,
      monthlyQuotaHours,
      monthlyQuotaAmount,
      periods: rollover.periods,
      currentRolloverHours: rollover.currentRolloverHours,
      currentRolloverAmount: rollover.currentRolloverAmount,
      overageWarning: rollover.overageWarning,
    };
  },
});

export const projectBudgetHealthInputs = defineQuery({
  name: 'projects.budget.health_inputs',
  input: zProjectBudgetHealthInputsQueryInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectBudgetHealthInputsSource> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const isManager = canManageProject(ctx.role, userId, project.owner_user_id);
    const months = input.months ?? PROJECT_RETAINER_ROLLOVER_MONTHS_DEFAULT;
    const timeZone = canonicalTimeZone(input.timeZone);

    const { rows: metaRows } = await sql<{
      now_ts: Date | string;
      ai_stopped: boolean;
      budget_spent: boolean;
    }>`
      SELECT
        pg_catalog.now() AS now_ts,
        (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
             WHERE k.org_id = ${ctx.orgId}::uuid
               AND k.released_at IS NULL
               AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'projects'))
          )
        ) AS ai_stopped,
        ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'projects', NULL::uuid) AS budget_spent`.execute(ctx.trx);

    const meta = metaRows[0];
    const nowDate = meta?.now_ts ? new Date(meta.now_ts) : new Date();
    const todayDate = zonedDate(timeZone, nowDate.getTime());
    const { monthKeys, windowStartIso, windowEndExclusiveIso } = buildRetainerMonthWindow(todayDate, months, timeZone);

    const [totalsRes, buckets, taskCountsRes, milestoneRes, marginSummary] = await Promise.all([
      sql<{
        billable_minutes: number;
        non_billable_minutes: number;
        spent_amount: string;
        invoiced_amount: string;
      }>`
        SELECT
          COALESCE(pg_catalog.sum(CASE WHEN te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS billable_minutes,
          COALESCE(pg_catalog.sum(CASE WHEN NOT te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS non_billable_minutes,
          COALESCE(
            pg_catalog.sum(
              CASE
                WHEN te.billable AND te.hourly_rate IS NOT NULL
                THEN pg_catalog.round((te.duration_minutes::numeric * te.hourly_rate) / 60, 2)
                ELSE 0
              END
            ),
            0
          )::text AS spent_amount,
          COALESCE(
            pg_catalog.sum(
              CASE
                WHEN te.billable AND te.hourly_rate IS NOT NULL AND te.billed_at IS NOT NULL
                THEN pg_catalog.round((te.duration_minutes::numeric * te.hourly_rate) / 60, 2)
                ELSE 0
              END
            ),
            0
          )::text AS invoiced_amount
        FROM ludy_projects.time_entry te
        WHERE te.org_id = ${ctx.orgId}::uuid
          AND te.project_id = ${project.id}::uuid
          AND te.ended_at IS NOT NULL
          AND te.duration_minutes IS NOT NULL
          AND (
            te.task_id IS NULL
            OR EXISTS (
              SELECT 1
              FROM ludy_kernel.task t
              WHERE t.org_id = te.org_id
                AND t.id = te.task_id
            )
          )`.execute(ctx.trx),
      queryMonthlyTimeBuckets(ctx.trx, ctx.orgId, project.id, timeZone, windowStartIso, windowEndExclusiveIso),
      sql<{ open_count: number; overdue_count: number }>`
        SELECT
          pg_catalog.count(*) FILTER (WHERE t.status NOT IN ('done', 'cancelled'))::int AS open_count,
          pg_catalog.count(*) FILTER (
            WHERE t.status NOT IN ('done', 'cancelled')
              AND t.due IS NOT NULL
              AND t.due < pg_catalog.now()
          )::int AS overdue_count
        FROM ludy_projects.project_task pt
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id
         AND t.id = pt.task_id
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND pt.project_id = ${project.id}::uuid`.execute(ctx.trx),
      sql<{ name: string }>`
        SELECT pm.name
          FROM ludy_projects.project_milestone pm
         WHERE pm.org_id = ${ctx.orgId}::uuid
           AND pm.project_id = ${project.id}::uuid
           AND pm.status <> 'completed'
         ORDER BY pm.sort_key ASC, pm.id ASC
         LIMIT ${MILESTONE_CONTEXT_LIMIT}`.execute(ctx.trx),
      isManager ? loadProjectMarginSummary(ctx.trx, ctx.orgId, project) : Promise.resolve(undefined),
    ]);

    const agg = totalsRes.rows[0];
    const billableMinutes = Number(agg?.billable_minutes ?? 0);
    const nonBillableMinutes = Number(agg?.non_billable_minutes ?? 0);
    const totalMinutes = billableMinutes + nonBillableMinutes;
    const spentAmount = money(agg?.spent_amount ?? '0').toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
    const invoicedAmount = money(agg?.invoiced_amount ?? '0').toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);

    const budgetSummary = computeProjectBudgetSummaryFromTotals(
      {
        billingMode: project.billing_mode,
        budgetAmount: project.budget_amount,
        budgetCurrency: project.budget_currency,
        budgetHours: project.budget_hours,
      },
      {
        billableMinutes,
        spentAmount,
        invoicedAmount,
      },
    );

    const monthlyQuotaHours = formatBudgetDecimalOutput(project.budget_hours);
    const monthlyQuotaAmount = formatBudgetDecimalOutput(project.budget_amount);
    const rollover = computeRetainerRolloverPeriods({
      monthKeys,
      monthlyQuotaHours,
      monthlyQuotaAmount,
      buckets,
    });

    const billableHours = new Decimal(billableMinutes).div(SIXTY).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
    const nonBillableHours = new Decimal(nonBillableMinutes)
      .div(SIXTY)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
      .toFixed(2);
    const totalHours = new Decimal(totalMinutes).div(SIXTY).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
    const nonBillableRatioPct =
      totalMinutes > 0
        ? new Decimal(nonBillableMinutes)
            .mul(HUNDRED)
            .div(new Decimal(totalMinutes))
            .toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
            .toFixed(1)
        : '0.0';

    const overdueTaskCount = Number(taskCountsRes.rows[0]?.overdue_count ?? 0);
    const openTaskCount = Number(taskCountsRes.rows[0]?.open_count ?? 0);

    const scopeCreepReasons: ProjectBudgetScopeCreepReason[] = [];
    if (money(nonBillableRatioPct).greaterThan(THIRTY)) {
      scopeCreepReasons.push('non_billable_ratio_high');
    }
    if (
      (budgetSummary.burnPct !== null && money(budgetSummary.burnPct).greaterThan(EIGHTY)) ||
      (budgetSummary.hoursBurnPct !== null && money(budgetSummary.hoursBurnPct).greaterThan(EIGHTY))
    ) {
      scopeCreepReasons.push('budget_burn_high');
    }
    if (overdueTaskCount > 0) {
      scopeCreepReasons.push('overdue_tasks');
    }
    if (project.billing_mode === 'retainer' && rollover.overageWarning) {
      scopeCreepReasons.push('retainer_overage');
    }

    const shortId = project.id.replace(/-/g, '').slice(0, 8).toUpperCase();
    const suggestedInvoiceRef = money(budgetSummary.unbilledAmount).greaterThan(ZERO)
      ? `TIME-${shortId}-${todayDate.replace(/-/g, '')}`
      : null;

    const metrics: ProjectBudgetHealthMetrics = {
      billingMode: project.billing_mode,
      currency: project.budget_currency,
      budgetAmount: budgetSummary.budgetAmount,
      spentAmount: budgetSummary.spentAmount,
      invoicedAmount,
      unbilledAmount: budgetSummary.unbilledAmount,
      burnPct: budgetSummary.burnPct,
      budgetHours: budgetSummary.budgetHours,
      billableHours,
      nonBillableHours,
      totalHours,
      hoursBurnPct: budgetSummary.hoursBurnPct,
      nonBillableRatioPct,
      currentRolloverHours: project.billing_mode === 'retainer' ? rollover.currentRolloverHours : null,
      currentRolloverAmount: project.billing_mode === 'retainer' ? rollover.currentRolloverAmount : null,
      overageWarning: project.billing_mode === 'retainer' ? rollover.overageWarning : false,
      overdueTaskCount,
      openTaskCount,
      scopeCreepSignal: scopeCreepReasons.length > 0,
      scopeCreepReasons,
      ...(marginSummary !== undefined
        ? {
            totalActualCostAmount: marginSummary.totalActualCostAmount,
            laborCostAmount: marginSummary.laborCostAmount,
            expenseTotalAmount: marginSummary.expenseTotalAmount,
            grossMarginAmount: marginSummary.grossMarginAmount,
            grossMarginPct: marginSummary.grossMarginPct,
            weeklyBurnRateAmount: marginSummary.weeklyBurnRateAmount,
            estimatedRunwayWeeks: marginSummary.estimatedRunwayWeeks,
            marginStatus: marginSummary.marginStatus,
          }
        : {}),
    };

    return {
      project: {
        id: project.id,
        name: project.name,
        status: project.status,
        clientPartyId: project.client_party_id,
        billingMode: project.billing_mode,
        currency: project.budget_currency,
      },
      metrics,
      milestoneLabels: milestoneRes.rows.map((r) => r.name),
      periodCount: rollover.periods.length,
      suggestedInvoiceRef,
      aiAllowed: ctx.role !== 'viewer',
      aiStopped: meta?.ai_stopped === true,
      aiBudgetSpent: meta?.budget_spent === true,
    };
  },
});
