// SPDX-License-Identifier: AGPL-3.0-only
// Shared database loaders and permission checks for the projects module.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  PROJECT_TIME_DURATION_MAX,
  PROJECT_TIME_DURATION_MIN,
  type ProjectBillingMode,
  type ProjectBudgetCurrency,
  type ProjectBudgetSummary,
  type ProjectCostAlertTier,
  type ProjectHealthStatus,
  type ProjectMarginSummary,
  type ProjectMilestoneBillingStatus,
  type ProjectMilestoneBillingSummary,
  type ProjectRetainerCadence,
  type ProjectRetainerRolloverMode,
  type ProjectSeat,
  type ProjectSeatHolder,
  type ProjectStatus,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import {
  Decimal,
  computeProjectBudgetSummaryFromTotals,
  computeProjectMarginSummaryFromTotals,
  computeProjectMilestoneBillingSummary,
  money,
} from '@ludy/l10n-vn';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

export const READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
export const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
export const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

export function assertTaskNotCheckedOut(
  task: { checkout_run_id: string | null; lock_expires_at: Date | string | null },
  now: Date,
): void {
  if (
    task.checkout_run_id !== null &&
    task.lock_expires_at !== null &&
    new Date(task.lock_expires_at).getTime() > now.getTime()
  ) {
    throw new DomainError('TASK_CHECKED_OUT', 409, 'Việc này đang được xử lý');
  }
}

export type Trx = QueryContext['trx'];

export interface ProjectRow {
  id: string;
  name: string;
  description: string | null;
  owner_user_id: string | null;
  status: ProjectStatus;
  visibility: ProjectVisibility;
  cycles_enabled: boolean;
  cycle_duration_weeks: number;
  points_enabled: boolean;
  billing_mode: ProjectBillingMode | null;
  budget_amount: string | null;
  budget_currency: ProjectBudgetCurrency;
  budget_hours: string | null;
  default_hourly_cost_rate: string | null;
  cost_alert_tier: ProjectCostAlertTier;
  margin_negative_alerted: boolean;
  client_party_id: string | null;
  start_on: string | null;
  target_on: string | null;
  health_status: ProjectHealthStatus | null;
  hr_okr_objective_id: string | null;
  hr_okr_key_result_id: string | null;
  retainer_cadence: ProjectRetainerCadence | null;
  retainer_hours_cap: string | null;
  retainer_fee_amount: string | null;
  retainer_fee_currency: ProjectBudgetCurrency;
  retainer_rollover_mode: ProjectRetainerRolloverMode;
  retainer_rollover_cap_hours: string | null;
  retainer_auto_rollover: boolean;
  retainer_next_cycle_on: string | null;
  retainer_renewal_on: string | null;
  retainer_template_ids: string[] | null;
  crm_quote_id: string | null;
  crm_deal_id: string | null;
  crm_sales_order_id: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export function normalizeBudgetAmountInput(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(value);
  } catch {
    throw new DomainError('PROJECT_INVALID_BUDGET', 422, 'Số tiền dự toán không hợp lệ');
  }
  if (parsed.isNegative()) {
    throw new DomainError('PROJECT_INVALID_BUDGET', 422, 'Số tiền dự toán không được âm');
  }
  return parsed.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

export function normalizeBudgetHoursInput(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(value);
  } catch {
    throw new DomainError('PROJECT_INVALID_BUDGET', 422, 'Số giờ dự toán không hợp lệ');
  }
  if (parsed.isNegative()) {
    throw new DomainError('PROJECT_INVALID_BUDGET', 422, 'Số giờ dự toán không được âm');
  }
  return parsed.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

export function formatBudgetDecimalOutput(value: string | null): string | null {
  if (value === null) return null;
  return money(value).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

export function normalizeCostRateInput(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(value);
  } catch {
    throw new DomainError('PROJECT_INVALID_COST_RATE', 422, 'Đơn giá vốn theo giờ không hợp lệ');
  }
  if (parsed.isNegative()) {
    throw new DomainError('PROJECT_INVALID_COST_RATE', 422, 'Đơn giá vốn theo giờ không được âm');
  }
  return parsed.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

export function normalizeExpenseAmountInput(value: string): string {
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(value);
  } catch {
    throw new DomainError('PROJECT_EXPENSE_INVALID_AMOUNT', 422, 'Số tiền chi phí không hợp lệ');
  }
  if (!parsed.isFinite() || parsed.lessThanOrEqualTo(0)) {
    throw new DomainError('PROJECT_EXPENSE_INVALID_AMOUNT', 422, 'Số tiền chi phí phải lớn hơn 0');
  }
  return parsed.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

export function formatCostDecimalOutput(value: string | null): string | null {
  if (value === null) return null;
  return money(value).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

export function normalizeMilestoneBillableAmountInput(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(value);
  } catch {
    throw new DomainError('MILESTONE_BILLING_INVALID_AMOUNT', 422, 'Giá trị thanh toán cột mốc không hợp lệ');
  }
  if (!parsed.isFinite() || parsed.lessThanOrEqualTo(0)) {
    throw new DomainError('MILESTONE_BILLING_INVALID_AMOUNT', 422, 'Giá trị thanh toán cột mốc phải lớn hơn 0');
  }
  return parsed.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

export function normalizeMilestoneNonNegativeAmountInput(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(value);
  } catch {
    throw new DomainError('MILESTONE_BILLING_INVALID_AMOUNT', 422, 'Số tiền thanh toán cột mốc không hợp lệ');
  }
  if (!parsed.isFinite() || parsed.isNegative()) {
    throw new DomainError('MILESTONE_BILLING_INVALID_AMOUNT', 422, 'Số tiền thanh toán cột mốc không được âm');
  }
  return parsed.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

export function formatMilestoneMoneyOutput(value: string | null): string | null {
  if (value === null) return null;
  return money(value).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

export function normalizeRetainerHoursCapInput(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(value);
  } catch {
    throw new DomainError('PROJECT_RETAINER_INVALID_CONFIG', 422, 'Hạn mức giờ gói định kỳ không hợp lệ');
  }
  if (!parsed.isFinite() || parsed.lessThanOrEqualTo(0)) {
    throw new DomainError('PROJECT_RETAINER_INVALID_CONFIG', 422, 'Hạn mức giờ gói định kỳ phải lớn hơn 0');
  }
  return parsed.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

export function normalizeRetainerRolloverCapInput(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(value);
  } catch {
    throw new DomainError('PROJECT_RETAINER_INVALID_CONFIG', 422, 'Trần giờ chuyển tiếp gói định kỳ không hợp lệ');
  }
  if (!parsed.isFinite() || parsed.isNegative()) {
    throw new DomainError('PROJECT_RETAINER_INVALID_CONFIG', 422, 'Trần giờ chuyển tiếp gói định kỳ không được âm');
  }
  return parsed.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

export function normalizeRetainerFeeAmountInput(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(value);
  } catch {
    throw new DomainError('PROJECT_RETAINER_INVALID_CONFIG', 422, 'Phí gói định kỳ không hợp lệ');
  }
  if (!parsed.isFinite() || parsed.lessThanOrEqualTo(0)) {
    throw new DomainError('PROJECT_RETAINER_INVALID_CONFIG', 422, 'Phí gói định kỳ phải lớn hơn 0');
  }
  return parsed.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

export function formatRetainerHoursOutput(value: string | null): string | null {
  if (value === null) return null;
  return money(value).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

export function formatRetainerFeeOutput(value: string | null): string | null {
  if (value === null) return null;
  return money(value).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

export async function loadProjectMilestoneBillingSummary(
  trx: Trx,
  orgId: string,
  projectId: string,
): Promise<ProjectMilestoneBillingSummary> {
  const [{ rows: clockRows }, rows] = await Promise.all([
    sql<{ today_vn: string }>`SELECT (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today_vn`.execute(trx),
    trx
      .selectFrom('ludy_projects.project_milestone')
      .select([
        'status',
        'billable_amount',
        'billing_currency',
        'billing_status',
        'billing_due_on',
        'billed_amount',
        'collected_amount',
      ])
      .where('org_id', '=', orgId)
      .where('project_id', '=', projectId)
      .where('status', '<>', 'archived')
      .where('billable_amount', 'is not', null)
      .execute(),
  ]);

  const todayIso = clockRows[0]?.today_vn;
  return computeProjectMilestoneBillingSummary(
    rows.map((r) => ({
      status: r.status,
      billableAmount: r.billable_amount,
      billingCurrency: r.billing_currency as ProjectBudgetCurrency,
      billingStatus: r.billing_status as ProjectMilestoneBillingStatus,
      billingDueOn: r.billing_due_on,
      billedAmount: r.billed_amount,
      collectedAmount: r.collected_amount,
    })),
    todayIso ? { todayIso } : undefined,
  );
}

/**
 * Batch-loads per-project milestone billing summaries and the portfolio-wide per-currency cash-loop rollup
 * in a single caller-RLS query (zero N+1, strictly separated by currency via decimal.js).
 */
export async function loadProjectMilestoneBillingSummariesBatch(
  trx: Trx,
  orgId: string,
  projectIds: readonly string[],
  todayIso: string,
): Promise<{
  byProject: Map<string, ProjectMilestoneBillingSummary>;
  portfolioSummary: ProjectMilestoneBillingSummary;
}> {
  const byProject = new Map<string, ProjectMilestoneBillingSummary>();
  if (projectIds.length === 0) {
    return {
      byProject,
      portfolioSummary: computeProjectMilestoneBillingSummary([], { todayIso }),
    };
  }

  const rows = await trx
    .selectFrom('ludy_projects.project_milestone')
    .select([
      'project_id',
      'status',
      'billable_amount',
      'billing_currency',
      'billing_status',
      'billing_due_on',
      'billed_amount',
      'collected_amount',
    ])
    .where('org_id', '=', orgId)
    .where('project_id', 'in', [...projectIds])
    .where('status', '<>', 'archived')
    .where('billable_amount', 'is not', null)
    .execute();

  const grouped = new Map<
    string,
    Array<{
      status: 'open' | 'completed' | 'archived';
      billableAmount: string | null;
      billingCurrency: ProjectBudgetCurrency;
      billingStatus: ProjectMilestoneBillingStatus;
      billingDueOn: string | null;
      billedAmount: string | null;
      collectedAmount: string | null;
    }>
  >();
  const allItems: Array<{
    status: 'open' | 'completed' | 'archived';
    billableAmount: string | null;
    billingCurrency: ProjectBudgetCurrency;
    billingStatus: ProjectMilestoneBillingStatus;
    billingDueOn: string | null;
    billedAmount: string | null;
    collectedAmount: string | null;
  }> = [];

  for (const r of rows) {
    const item = {
      status: r.status,
      billableAmount: r.billable_amount,
      billingCurrency: r.billing_currency as ProjectBudgetCurrency,
      billingStatus: r.billing_status as ProjectMilestoneBillingStatus,
      billingDueOn: r.billing_due_on,
      billedAmount: r.billed_amount,
      collectedAmount: r.collected_amount,
    };
    allItems.push(item);
    const list = grouped.get(r.project_id) ?? [];
    list.push(item);
    grouped.set(r.project_id, list);
  }

  for (const [projectId, list] of grouped) {
    const summary = computeProjectMilestoneBillingSummary(list, { todayIso });
    if (summary.hasBillableMilestones) {
      byProject.set(projectId, summary);
    }
  }

  return {
    byProject,
    portfolioSummary: computeProjectMilestoneBillingSummary(allItems, { todayIso }),
  };
}

export function assertValidProjectDateRange(startOn: string | null, targetOn: string | null): void {
  if (startOn !== null && targetOn !== null && targetOn < startOn) {
    throw new DomainError('PROJECT_INVALID_DATE_RANGE', 422, 'Ngày bắt đầu dự án không được sau ngày mục tiêu');
  }
}

export async function assertClientPartyExists(trx: Trx, orgId: string, partyId: string): Promise<void> {
  const row = await trx
    .selectFrom('ludy_kernel.party')
    .select('id')
    .where('org_id', '=', orgId)
    .where('id', '=', partyId)
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('PROJECT_CLIENT_PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tác khách hàng trong tổ chức này');
  }
}

export async function loadProjectBudgetSummary(
  trx: Trx,
  orgId: string,
  project: Pick<ProjectRow, 'id' | 'billing_mode' | 'budget_amount' | 'budget_currency' | 'budget_hours'>,
): Promise<ProjectBudgetSummary> {
  const { rows } = await sql<{ billable_minutes: number; spent_amount: string; invoiced_amount: string }>`
    SELECT
      COALESCE(pg_catalog.sum(CASE WHEN te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS billable_minutes,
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
    WHERE te.org_id = ${orgId}::uuid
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
      )`.execute(trx);

  const agg = rows[0];
  return computeProjectBudgetSummaryFromTotals(
    {
      billingMode: project.billing_mode,
      budgetAmount: project.budget_amount,
      budgetCurrency: project.budget_currency,
      budgetHours: project.budget_hours,
    },
    {
      billableMinutes: Number(agg?.billable_minutes ?? 0),
      spentAmount: agg?.spent_amount ?? '0',
      invoicedAmount: agg?.invoiced_amount ?? '0',
    },
  );
}

export async function loadProjectBudgetSummariesBatch(
  trx: Trx,
  orgId: string,
  projects: readonly Pick<ProjectRow, 'id' | 'billing_mode' | 'budget_amount' | 'budget_currency' | 'budget_hours'>[],
): Promise<Map<string, ProjectBudgetSummary>> {
  const configured = projects.filter(
    (p) => p.budget_amount !== null || p.budget_hours !== null || p.billing_mode !== null,
  );
  const result = new Map<string, ProjectBudgetSummary>();
  if (configured.length === 0) return result;

  const projectIds = configured.map((p) => p.id);
  const { rows } = await sql<{
    project_id: string;
    billable_minutes: number;
    spent_amount: string;
    invoiced_amount: string;
  }>`
    SELECT
      te.project_id,
      COALESCE(pg_catalog.sum(CASE WHEN te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS billable_minutes,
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
    WHERE te.org_id = ${orgId}::uuid
      AND te.project_id = ANY(${projectIds}::uuid[])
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
      )
    GROUP BY te.project_id`.execute(trx);

  const aggByProject = new Map(rows.map((r) => [r.project_id, r]));
  for (const project of configured) {
    const agg = aggByProject.get(project.id);
    const summary = computeProjectBudgetSummaryFromTotals(
      {
        billingMode: project.billing_mode,
        budgetAmount: project.budget_amount,
        budgetCurrency: project.budget_currency,
        budgetHours: project.budget_hours,
      },
      {
        billableMinutes: Number(agg?.billable_minutes ?? 0),
        spentAmount: agg?.spent_amount ?? '0',
        invoicedAmount: agg?.invoiced_amount ?? '0',
      },
    );
    if (summary.hasBudget) {
      result.set(project.id, summary);
    }
  }
  return result;
}

interface RawMarginTimeAggRow {
  project_id: string;
  labor_minutes_total: number;
  labor_cost_amount: string;
  has_explicit_cost_rate: boolean;
  trailing_labor_cost_amount: string;
  earliest_trailing_ts: Date | string | null;
}

interface RawMarginExpenseAggRow {
  project_id: string;
  expense_count: number;
  expense_total_amount: string;
  billable_expense_amount: string;
  unbilled_expense_amount: string;
  trailing_expense_amount: string;
  earliest_trailing_ts: Date | string | null;
}

interface RawMarginAdvanceAggRow {
  project_id: string;
  open_advance_count: number;
  open_advance_amount: string;
}

interface RawMarginMaterialAggRow {
  project_id: string;
  material_issue_count: number;
  material_cost_amount: string;
  has_provisional_material_cost: boolean;
  trailing_material_cost_amount: string;
  earliest_trailing_ts: Date | string | null;
}

export function computeActiveWeeksFromEarliest(
  nowDate: Date,
  ...dates: Array<Date | string | null | undefined>
): number {
  let minMs: number | null = null;
  for (const val of dates) {
    if (!val) continue;
    const ms = val instanceof Date ? val.getTime() : Date.parse(val);
    if (Number.isFinite(ms) && (minMs === null || ms < minMs)) minMs = ms;
  }
  if (minMs === null) return 4;
  const spanDays = Math.max(1 / 24, (nowDate.getTime() - minMs) / (24 * 60 * 60 * 1000));
  return Math.min(4, Math.max(1, Math.ceil(spanDays / 7)));
}

export async function loadProjectMarginSummariesBatch(
  trx: Trx,
  orgId: string,
  projects: readonly Pick<
    ProjectRow,
    'id' | 'budget_amount' | 'budget_currency' | 'default_hourly_cost_rate'
  >[],
): Promise<Map<string, ProjectMarginSummary>> {
  const result = new Map<string, ProjectMarginSummary>();
  if (projects.length === 0) return result;

  const projectIds = projects.map((p) => p.id);
  const [{ rows: clockRows }, { rows: timeRows }, { rows: expenseRows }, { rows: advanceRows }, { rows: materialRows }] = await Promise.all([
    sql<{ now_ts: Date | string }>`SELECT pg_catalog.now() AS now_ts`.execute(trx),
    sql<RawMarginTimeAggRow>`
      SELECT
        te.project_id,
        COALESCE(pg_catalog.sum(te.duration_minutes), 0)::int AS labor_minutes_total,
        COALESCE(pg_catalog.bool_or(te.cost_rate IS NOT NULL), false) AS has_explicit_cost_rate,
        COALESCE(
          pg_catalog.sum(
            pg_catalog.round(
              (te.duration_minutes::numeric * COALESCE(te.cost_rate, p.default_hourly_cost_rate, 0)) / 60,
              4
            )
          ),
          0
        )::text AS labor_cost_amount,
        COALESCE(
          pg_catalog.sum(
            CASE
              WHEN te.started_at >= pg_catalog.now() - interval '28 days'
               AND te.started_at <= pg_catalog.now()
              THEN pg_catalog.round(
                (te.duration_minutes::numeric * COALESCE(te.cost_rate, p.default_hourly_cost_rate, 0)) / 60,
                4
              )
              ELSE 0
            END
          ),
          0
        )::text AS trailing_labor_cost_amount,
        pg_catalog.min(
          CASE
            WHEN te.started_at >= pg_catalog.now() - interval '28 days'
             AND te.started_at <= pg_catalog.now()
             AND COALESCE(te.cost_rate, p.default_hourly_cost_rate, 0) > 0
            THEN te.started_at
            ELSE NULL
          END
        ) AS earliest_trailing_ts
      FROM ludy_projects.time_entry te
      JOIN ludy_projects.project p
        ON p.org_id = te.org_id
       AND p.id = te.project_id
      WHERE te.org_id = ${orgId}::uuid
        AND te.project_id = ANY(${projectIds}::uuid[])
        AND te.ended_at IS NOT NULL
        AND te.duration_minutes IS NOT NULL
        AND te.duration_minutes > 0
        AND (
          te.task_id IS NULL
          OR EXISTS (
            SELECT 1
            FROM ludy_kernel.task t
            WHERE t.org_id = te.org_id
              AND t.id = te.task_id
          )
        )
      GROUP BY te.project_id`.execute(trx),
    sql<RawMarginExpenseAggRow>`
      SELECT
        pe.project_id,
        pg_catalog.count(*)::int AS expense_count,
        COALESCE(pg_catalog.sum(pe.amount), 0)::text AS expense_total_amount,
        COALESCE(pg_catalog.sum(CASE WHEN pe.billable THEN pe.amount ELSE 0 END), 0)::text AS billable_expense_amount,
        COALESCE(pg_catalog.sum(CASE WHEN pe.billable AND pe.billed_at IS NULL THEN pe.amount ELSE 0 END), 0)::text AS unbilled_expense_amount,
        COALESCE(
          pg_catalog.sum(
            CASE
              WHEN pe.incurred_on >= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 27
               AND pe.incurred_on <= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
              THEN pe.amount
              ELSE 0
            END
          ),
          0
        )::text AS trailing_expense_amount,
        pg_catalog.min(
          CASE
            WHEN pe.incurred_on >= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 27
             AND pe.incurred_on <= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
            THEN pe.incurred_on::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'
            ELSE NULL
          END
        ) AS earliest_trailing_ts
      FROM ludy_projects.project_expense pe
      JOIN ludy_projects.project p
        ON p.org_id = pe.org_id
       AND p.id = pe.project_id
       AND pe.currency = p.budget_currency
      WHERE pe.org_id = ${orgId}::uuid
        AND pe.project_id = ANY(${projectIds}::uuid[])
      GROUP BY pe.project_id`.execute(trx),
    sql<RawMarginAdvanceAggRow>`
      SELECT
        pca.project_id,
        pg_catalog.count(*)::int AS open_advance_count,
        COALESCE(
          pg_catalog.sum(
            GREATEST(
              0::numeric,
              pca.amount - (pca.settled_expense_amount - pca.overspend_reimbursed_amount) - pca.returned_cash_amount
            )
          ),
          0
        )::text AS open_advance_amount
      FROM ludy_projects.project_cash_advance pca
      JOIN ludy_projects.project p
        ON p.org_id = pca.org_id
       AND p.id = pca.project_id
       AND pca.currency = p.budget_currency
      WHERE pca.org_id = ${orgId}::uuid
        AND pca.project_id = ANY(${projectIds}::uuid[])
        AND pca.status IN ('open', 'partially_settled')
      GROUP BY pca.project_id`.execute(trx),
    sql<RawMarginMaterialAggRow>`
      SELECT
        pmi.project_id,
        pg_catalog.count(*)::int AS material_issue_count,
        COALESCE(
          pg_catalog.sum(
            pg_catalog.round(GREATEST(0::numeric, pmi.quantity - pmi.returned_quantity) * pmi.unit_cost, 4)
          ),
          0
        )::text AS material_cost_amount,
        COALESCE(
          pg_catalog.bool_or(pmi.unit_cost_provisional AND (pmi.quantity - pmi.returned_quantity) > 0),
          false
        ) AS has_provisional_material_cost,
        COALESCE(
          pg_catalog.sum(
            CASE
              WHEN pmi.issued_on >= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 27
               AND pmi.issued_on <= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
              THEN pg_catalog.round(GREATEST(0::numeric, pmi.quantity - pmi.returned_quantity) * pmi.unit_cost, 4)
              ELSE 0
            END
          ),
          0
        )::text AS trailing_material_cost_amount,
        pg_catalog.min(
          CASE
            WHEN pmi.issued_on >= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 27
             AND pmi.issued_on <= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
             AND (pmi.quantity - pmi.returned_quantity) > 0
             AND pmi.unit_cost > 0
            THEN pmi.issued_on::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'
            ELSE NULL
          END
        ) AS earliest_trailing_ts
      FROM ludy_projects.project_material_issue pmi
      JOIN ludy_projects.project p
        ON p.org_id = pmi.org_id
       AND p.id = pmi.project_id
       AND pmi.currency = p.budget_currency
      WHERE pmi.org_id = ${orgId}::uuid
        AND pmi.project_id = ANY(${projectIds}::uuid[])
        AND pmi.status <> 'voided'
      GROUP BY pmi.project_id`.execute(trx),
  ]);

  const nowDate = clockRows[0]?.now_ts ? new Date(clockRows[0].now_ts) : new Date();
  const timeByProject = new Map(timeRows.map((r) => [r.project_id, r]));
  const expenseByProject = new Map(expenseRows.map((r) => [r.project_id, r]));
  const advanceByProject = new Map(advanceRows.map((r) => [r.project_id, r]));
  const materialByProject = new Map(materialRows.map((r) => [r.project_id, r]));

  for (const project of projects) {
    const tAgg = timeByProject.get(project.id);
    const eAgg = expenseByProject.get(project.id);
    const aAgg = advanceByProject.get(project.id);
    const mAgg = materialByProject.get(project.id);
    const trailingCost = money(tAgg?.trailing_labor_cost_amount ?? '0')
      .plus(money(eAgg?.trailing_expense_amount ?? '0'))
      .plus(money(mAgg?.trailing_material_cost_amount ?? '0'))
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
      .toFixed(4);
    const activeWeeks = computeActiveWeeksFromEarliest(
      nowDate,
      tAgg?.earliest_trailing_ts,
      eAgg?.earliest_trailing_ts,
      mAgg?.earliest_trailing_ts,
    );

    result.set(
      project.id,
      computeProjectMarginSummaryFromTotals(
        {
          budgetAmount: project.budget_amount,
          budgetCurrency: project.budget_currency,
          defaultHourlyCostRate: project.default_hourly_cost_rate,
        },
        {
          laborMinutesTotal: Number(tAgg?.labor_minutes_total ?? 0),
          laborCostAmount: tAgg?.labor_cost_amount ?? '0',
          expenseTotalAmount: eAgg?.expense_total_amount ?? '0',
          billableExpenseAmount: eAgg?.billable_expense_amount ?? '0',
          unbilledExpenseAmount: eAgg?.unbilled_expense_amount ?? '0',
          expenseCount: Number(eAgg?.expense_count ?? 0),
          hasExplicitCostRate: Boolean(tAgg?.has_explicit_cost_rate),
          trailing28dCostAmount: trailingCost,
          activeWeeksInTrailingWindow: activeWeeks,
          openAdvanceAmount: aAgg?.open_advance_amount ?? '0',
          openAdvanceCount: Number(aAgg?.open_advance_count ?? 0),
          materialCostAmount: mAgg?.material_cost_amount ?? '0',
          materialIssueCount: Number(mAgg?.material_issue_count ?? 0),
          hasProvisionalMaterialCost: Boolean(mAgg?.has_provisional_material_cost),
        },
      ),
    );
  }
  return result;
}

export async function loadProjectMarginSummary(
  trx: Trx,
  orgId: string,
  project: Pick<ProjectRow, 'id' | 'budget_amount' | 'budget_currency' | 'default_hourly_cost_rate'>,
): Promise<ProjectMarginSummary> {
  const map = await loadProjectMarginSummariesBatch(trx, orgId, [project]);
  return map.get(project.id)!;
}

function costAlertTierRank(tier: ProjectCostAlertTier): number {
  if (tier === 'over_100') return 2;
  if (tier === 'warning_80') return 1;
  return 0;
}

async function persistProjectCostAlertTransition(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now' | 'emit'>,
  project: Pick<
    ProjectRow,
    'id' | 'status' | 'budget_amount' | 'budget_currency' | 'default_hourly_cost_rate' | 'cost_alert_tier' | 'margin_negative_alerted'
  >,
): Promise<void> {
  if (project.status === 'archived') {
    return;
  }

  const budgetDec = project.budget_amount !== null ? money(project.budget_amount) : null;
  const hasPositiveBudget = budgetDec !== null && budgetDec.greaterThan(0);

  // Fast path: when no positive money budget is configured and no persisted alert state needs clearing, skip DB scans.
  if (!hasPositiveBudget && project.cost_alert_tier === 'none' && !project.margin_negative_alerted) {
    return;
  }

  let nextTier: ProjectCostAlertTier = 'none';
  let nextNegative = false;
  if (hasPositiveBudget && budgetDec !== null) {
    // Aggregates directly on time_entry, project_expense, and project_material_issue (all tenant +
    // project_visibility RLS, without joining LE-filtered kernel.task) so project-wide cost alert state stays
    // accurate across all legal entities while never returning hidden amounts or rows to the caller.
    const [{ rows: timeRows }, { rows: expenseRows }, { rows: materialRows }] = await Promise.all([
      sql<{ labor_cost_amount: string; has_explicit_cost_rate: boolean }>`
        SELECT
          COALESCE(
            pg_catalog.sum(
              pg_catalog.round(
                (te.duration_minutes::numeric * COALESCE(te.cost_rate, p.default_hourly_cost_rate, 0)) / 60,
                4
              )
            ),
            0
          )::text AS labor_cost_amount,
          COALESCE(pg_catalog.bool_or(te.cost_rate IS NOT NULL), false) AS has_explicit_cost_rate
        FROM ludy_projects.time_entry te
        JOIN ludy_projects.project p
          ON p.org_id = te.org_id
         AND p.id = te.project_id
        WHERE te.org_id = ${ctx.orgId}::uuid
          AND te.project_id = ${project.id}::uuid
          AND te.ended_at IS NOT NULL
          AND te.duration_minutes IS NOT NULL
          AND te.duration_minutes > 0`.execute(ctx.trx),
      sql<{ expense_total_amount: string; expense_count: number }>`
        SELECT
          COALESCE(pg_catalog.sum(pe.amount), 0)::text AS expense_total_amount,
          pg_catalog.count(*)::int AS expense_count
        FROM ludy_projects.project_expense pe
        WHERE pe.org_id = ${ctx.orgId}::uuid
          AND pe.project_id = ${project.id}::uuid
          AND pe.currency = ${project.budget_currency}`.execute(ctx.trx),
      sql<{ material_cost_amount: string; material_issue_count: number }>`
        SELECT
          COALESCE(
            pg_catalog.sum(
              pg_catalog.round(GREATEST(0::numeric, pmi.quantity - pmi.returned_quantity) * pmi.unit_cost, 4)
            ),
            0
          )::text AS material_cost_amount,
          pg_catalog.count(*)::int AS material_issue_count
        FROM ludy_projects.project_material_issue pmi
        WHERE pmi.org_id = ${ctx.orgId}::uuid
          AND pmi.project_id = ${project.id}::uuid
          AND pmi.currency = ${project.budget_currency}
          AND pmi.status <> 'voided'`.execute(ctx.trx),
    ]);

    const tAgg = timeRows[0];
    const eAgg = expenseRows[0];
    const mAgg = materialRows[0];
    const totalCostDec = money(tAgg?.labor_cost_amount ?? '0')
      .plus(money(eAgg?.expense_total_amount ?? '0'))
      .plus(money(mAgg?.material_cost_amount ?? '0'))
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const hasCostData =
      project.default_hourly_cost_rate !== null ||
      Boolean(tAgg?.has_explicit_cost_rate) ||
      Number(eAgg?.expense_count ?? 0) > 0 ||
      Number(mAgg?.material_issue_count ?? 0) > 0 ||
      totalCostDec.greaterThan(0);

    if (totalCostDec.greaterThanOrEqualTo(budgetDec)) {
      nextTier = 'over_100';
    } else if (totalCostDec.mul(100).greaterThanOrEqualTo(budgetDec.mul(80))) {
      nextTier = 'warning_80';
    } else {
      nextTier = 'none';
    }
    nextNegative = hasCostData && totalCostDec.greaterThan(budgetDec);
  }

  const prevRank = costAlertTierRank(project.cost_alert_tier);
  if (nextTier !== project.cost_alert_tier || nextNegative !== project.margin_negative_alerted) {
    await ctx.trx
      .updateTable('ludy_projects.project')
      .set({
        cost_alert_tier: nextTier,
        margin_negative_alerted: nextNegative,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', project.id)
      .execute();

    const crossedThresholds: Array<'warning_80' | 'over_100' | 'margin_negative'> = [];
    if (costAlertTierRank(nextTier) > prevRank) {
      crossedThresholds.push(nextTier === 'over_100' ? 'over_100' : 'warning_80');
    }
    const marginNegativeCrossed = !project.margin_negative_alerted && nextNegative;
    if (marginNegativeCrossed) {
      crossedThresholds.push('margin_negative');
    }
    if (crossedThresholds.length > 0) {
      await ctx.emit('projects.budget.threshold_crossed', {
        projectId: project.id,
        previousTier: project.cost_alert_tier,
        costAlertTier: nextTier,
        marginNegativeCrossed,
        crossedThresholds,
      });
    }
  }
}

export async function syncProjectCostAlertStateOnly(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now' | 'emit'>,
  project: Pick<
    ProjectRow,
    'id' | 'status' | 'budget_amount' | 'budget_currency' | 'default_hourly_cost_rate' | 'cost_alert_tier' | 'margin_negative_alerted'
  >,
): Promise<void> {
  await persistProjectCostAlertTransition(ctx, project);
}

export async function syncProjectCostAlertState(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now' | 'emit'>,
  project: Pick<
    ProjectRow,
    'id' | 'status' | 'budget_amount' | 'budget_currency' | 'default_hourly_cost_rate' | 'cost_alert_tier' | 'margin_negative_alerted'
  >,
): Promise<ProjectMarginSummary> {
  await persistProjectCostAlertTransition(ctx, project);
  return loadProjectMarginSummary(ctx.trx, ctx.orgId, project);
}

export interface MemberProfile {
  displayName: string | null;
  email: string | null;
}

export function userOf(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới thực hiện được việc này');
  }
  return actor.userId;
}

export const projectNotFound = () => new DomainError('PROJECT_NOT_FOUND', 404, 'Không tìm thấy dự án này');
export const taskNotFound = () => new DomainError('TASK_NOT_FOUND', 404, 'Không tìm thấy việc hoặc bạn không có quyền xem đơn vị của việc này');

export function descriptionOf(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

export function canManageProject(role: MemberRole | null, userId: string, ownerUserId: string | null): boolean {
  if (role === 'owner' || role === 'admin') return true;
  if (role !== null && role !== 'viewer' && ownerUserId !== null && ownerUserId === userId) return true;
  return false;
}

export function canWriteProject(role: MemberRole | null, status: ProjectStatus): boolean {
  return role !== null && role !== 'viewer' && status !== 'archived';
}

export function assertCanManage(
  ctx: { role: MemberRole | null },
  row: Pick<ProjectRow, 'owner_user_id'>,
  userId: string,
): void {
  if (!canManageProject(ctx.role, userId, row.owner_user_id)) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người phụ trách dự án, quản trị viên hoặc chủ sở hữu mới thực hiện được việc này');
  }
}

/** Rejects setting private visibility on creation unless caller is org owner/admin or project owner. */
export function assertCanSetPrivateVisibility(
  ctx: CommandContext,
  ownerUserId: string | null,
  userId: string,
  visibility: ProjectVisibility,
): void {
  if (visibility === 'private' && !canManageProject(ctx.role, userId, ownerUserId)) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người phụ trách dự án, quản trị viên hoặc chủ sở hữu mới được đặt chế độ riêng tư');
  }
}

/** Deduplicates initial member IDs and auto-includes creator and owner for private projects to prevent self-lockout. */
export function resolveCreateMemberIds(
  visibility: ProjectVisibility,
  memberUserIds: readonly string[] | undefined,
  creatorUserId: string,
  ownerUserId: string,
): string[] {
  const base = memberUserIds !== undefined ? [...new Set(memberUserIds)] : [...new Set([ownerUserId, creatorUserId])];
  if (visibility !== 'private') return base;
  return [...new Set([...base, creatorUserId, ownerUserId])];
}

/** Idempotently inserts missing project_member rows (used on org -> private transition and private owner changes). */
export async function ensurePrivateMembers(
  trx: Trx,
  orgId: string,
  projectId: string,
  userIds: ReadonlyArray<string | null | undefined>,
  now: Date,
): Promise<void> {
  const unique = [...new Set(userIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (unique.length === 0) return;
  await trx
    .insertInto('ludy_projects.project_member')
    .values(
      unique.map((uid) => ({
        org_id: orgId,
        project_id: projectId,
        user_id: uid,
        created_at: now,
      })),
    )
    .onConflict((oc) => oc.columns(['org_id', 'project_id', 'user_id']).doNothing())
    .execute();
}

export function assertNotArchived(row: Pick<ProjectRow, 'status'>): void {
  if (row.status === 'archived') {
    throw new DomainError('PROJECT_ARCHIVED', 409, 'Dự án đã lưu trữ nên không thể chỉnh sửa');
  }
}

export async function loadProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  lock: boolean | 'share' = false,
): Promise<ProjectRow> {
  let q = trx
    .selectFrom('ludy_projects.project')
    .select([
      'id',
      'name',
      'description',
      'owner_user_id',
      'status',
      'visibility',
      'cycles_enabled',
      'cycle_duration_weeks',
      'points_enabled',
      'billing_mode',
      'budget_amount',
      'budget_currency',
      'budget_hours',
      'default_hourly_cost_rate',
      'cost_alert_tier',
      'margin_negative_alerted',
      'client_party_id',
      'start_on',
      'target_on',
      'health_status',
      'hr_okr_objective_id',
      'hr_okr_key_result_id',
      'retainer_cadence',
      'retainer_hours_cap',
      'retainer_fee_amount',
      'retainer_fee_currency',
      'retainer_rollover_mode',
      'retainer_rollover_cap_hours',
      'retainer_auto_rollover',
      'retainer_next_cycle_on',
      'retainer_renewal_on',
      'retainer_template_ids',
      'crm_quote_id',
      'crm_deal_id',
      'crm_sales_order_id',
      'created_by',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', orgId)
    .where('id', '=', projectId)
    .where('is_template', '=', false);
  if (lock === true) q = q.forUpdate();
  else if (lock === 'share') q = q.forShare();
  const row = await q.executeTakeFirst();
  if (!row) throw projectNotFound();
  return {
    ...row,
    status: row.status as ProjectStatus,
    visibility: row.visibility as ProjectVisibility,
    billing_mode: row.billing_mode as ProjectBillingMode | null,
    budget_currency: row.budget_currency as ProjectBudgetCurrency,
    cost_alert_tier: row.cost_alert_tier as ProjectCostAlertTier,
    health_status: row.health_status as ProjectHealthStatus | null,
    retainer_cadence: row.retainer_cadence as ProjectRetainerCadence | null,
    retainer_fee_currency: row.retainer_fee_currency as ProjectBudgetCurrency,
    retainer_rollover_mode: row.retainer_rollover_mode as ProjectRetainerRolloverMode,
  };
}

export async function memberProfilesMap(trx: Trx, userIds: readonly string[]): Promise<Map<string, MemberProfile>> {
  const unique = [...new Set(userIds)];
  const map = new Map<string, MemberProfile>();
  if (unique.length === 0) return map;
  const { rows } = await sql<{ user_id: string; email: string; display_name: string | null }>`
    SELECT user_id, email, display_name
      FROM ludy_kernel.member_profiles(${unique}::uuid[])`.execute(trx);
  for (const r of rows) {
    map.set(r.user_id, { displayName: r.display_name, email: r.email });
  }
  return map;
}

export async function loadOrgMembers(trx: Trx, orgId: string): Promise<Array<{ userId: string; role: MemberRole }>> {
  const rows = await trx
    .selectFrom('ludy_kernel.tenant_member')
    .select(['user_id', 'role'])
    .where('org_id', '=', orgId)
    .orderBy('created_at', 'asc')
    .orderBy('user_id', 'asc')
    .execute();
  return rows.map((r) => ({ userId: r.user_id, role: r.role as MemberRole }));
}

export async function assertOrgMembers(trx: Trx, orgId: string, userIds: readonly string[]): Promise<Map<string, MemberRole>> {
  const unique = [...new Set(userIds)];
  const map = new Map<string, MemberRole>();
  if (unique.length === 0) return map;
  const rows = await trx
    .selectFrom('ludy_kernel.tenant_member')
    .select(['user_id', 'role'])
    .where('org_id', '=', orgId)
    .where('user_id', 'in', unique)
    .execute();
  for (const r of rows) {
    map.set(r.user_id, r.role as MemberRole);
  }
  for (const id of unique) {
    if (!map.has(id)) {
      throw new DomainError('PROJECT_MEMBER_NOT_FOUND', 404, 'Thành viên không thuộc tổ chức này');
    }
  }
  return map;
}

export function ownerDisplayName(profiles: ReadonlyMap<string, MemberProfile>, ownerUserId: string | null): string | null {
  if (ownerUserId === null) return null;
  const profile = profiles.get(ownerUserId);
  if (!profile) return null;
  return profile.displayName ?? profile.email ?? null;
}

export function safePublicMemberName(
  profiles: ReadonlyMap<string, MemberProfile>,
  userId: string,
  fallback: string,
  maxLen = 120,
): string {
  const display = profiles.get(userId)?.displayName?.trim() ?? '';
  if (display.length > 0 && !display.includes('@')) {
    if (display.length <= maxLen) return display;
    let end = maxLen;
    if (end > 0) {
      const code = display.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        end -= 1;
      }
    }
    return display.slice(0, end);
  }
  return fallback;
}

type SeatStatus = ProjectSeat['status'];

export async function countHiddenProjectTasks(trx: Trx, orgId: string, projectId: string): Promise<number> {
  // Compare project_task against le_scope-filtered ludy_kernel.task without SECURITY DEFINER.
  const { rows } = await sql<{ count: string }>`
    SELECT pg_catalog.count(*)::text AS count
      FROM ludy_projects.project_task pt
     WHERE pt.org_id = ${orgId}::uuid
       AND pt.project_id = ${projectId}::uuid
       AND NOT EXISTS (
         SELECT 1 FROM ludy_kernel.task t
          WHERE t.org_id = pt.org_id AND t.id = pt.task_id
       )`.execute(trx);
  return Number(rows[0]?.count ?? 0);
}

export async function loadProjectSeatsAndProfiles(
  trx: Trx,
  orgId: string,
  projectId: string,
  onProjectIds: ReadonlySet<string>,
  extraProfileIds: readonly string[] = [],
): Promise<{
  seats: ProjectSeat[];
  profiles: Map<string, MemberProfile>;
  positionRows: Array<{
    id: string;
    title: string;
    status: string;
    holder_user_id: string | null;
    holder_agent_id: string | null;
  }>;
}> {
  const { rows: usedPositionRows } = await sql<{ id: string }>`
    SELECT DISTINCT t.assignee_position_id AS id
      FROM ludy_projects.project_task pt
      JOIN ludy_kernel.task t ON t.org_id = pt.org_id AND t.id = pt.task_id
     WHERE pt.org_id = ${orgId}::uuid
       AND pt.project_id = ${projectId}::uuid
       AND t.assignee_position_id IS NOT NULL`.execute(trx);
  const usedPositionIds = usedPositionRows.map((p) => p.id);

  const positionRows = await trx
    .selectFrom('ludy_kernel.position')
    .select(['id', 'title', 'status', 'holder_user_id', 'holder_agent_id'])
    .where('org_id', '=', orgId)
    .where((eb) =>
      usedPositionIds.length > 0 ? eb.or([eb('status', '<>', 'archived'), eb('id', 'in', usedPositionIds)]) : eb('status', '<>', 'archived'),
    )
    .orderBy('title', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const agentIds = positionRows.map((p) => p.holder_agent_id).filter((id): id is string => id !== null);
  const positionUserIds = positionRows.map((p) => p.holder_user_id).filter((id): id is string => id !== null);
  const allProfileIds = [...new Set([...extraProfileIds, ...positionUserIds])];
  const profiles = await memberProfilesMap(trx, allProfileIds);

  const agentNames = new Map<string, string>();
  if (agentIds.length > 0) {
    const agents = await trx
      .selectFrom('ludy_kernel.agent')
      .select(['id', 'display_name'])
      .where('org_id', '=', orgId)
      .where('id', 'in', agentIds)
      .execute();
    for (const a of agents) agentNames.set(a.id, a.display_name);
  }

  const seats: ProjectSeat[] = positionRows.map((p) => {
    let holder: ProjectSeatHolder | null = null;
    if (p.holder_user_id !== null) {
      const prof = profiles.get(p.holder_user_id);
      holder = {
        type: 'user',
        userId: p.holder_user_id,
        displayName: prof?.displayName ?? null,
        email: prof?.email ?? null,
      };
    } else if (p.holder_agent_id !== null) {
      holder = {
        type: 'agent',
        agentId: p.holder_agent_id,
        name: agentNames.get(p.holder_agent_id) ?? null,
      };
    }
    return {
      id: p.id,
      title: p.title,
      status: p.status as SeatStatus,
      onProject: p.holder_user_id !== null && onProjectIds.has(p.holder_user_id),
      holder,
    };
  });

  return { seats, profiles, positionRows };
}

export async function loadProjectTaskCounts(
  trx: Trx,
  orgId: string,
  projectId: string,
  taskIds: readonly string[],
): Promise<{
  commentCounts: Map<string, number>;
  openBlockerCounts: Map<string, number>;
  blockingCounts: Map<string, number>;
}> {
  const commentCounts = new Map<string, number>();
  const openBlockerCounts = new Map<string, number>();
  const blockingCounts = new Map<string, number>();
  if (taskIds.length === 0) {
    return { commentCounts, openBlockerCounts, blockingCounts };
  }
  const [{ rows: counts }, { rows: blockerRows }, { rows: blockingRows }] = await Promise.all([
    sql<{ task_id: string; n: string }>`
      SELECT task_id, pg_catalog.count(*)::text AS n
        FROM ludy_kernel.task_comment
       WHERE org_id = ${orgId}::uuid
         AND task_id = ANY(${[...taskIds]}::uuid[])
       GROUP BY task_id`.execute(trx),
    sql<{ task_id: string; n: string }>`
      SELECT d.blocked_task_id AS task_id, pg_catalog.count(*)::text AS n
        FROM ludy_projects.task_dependency d
        JOIN ludy_kernel.task bt
          ON bt.org_id = d.org_id AND bt.id = d.blocker_task_id
       WHERE d.org_id = ${orgId}::uuid
         AND d.project_id = ${projectId}::uuid
         AND d.blocked_task_id = ANY(${[...taskIds]}::uuid[])
         AND bt.status NOT IN ('done', 'cancelled')
       GROUP BY d.blocked_task_id`.execute(trx),
    sql<{ task_id: string; n: string }>`
      SELECT d.blocker_task_id AS task_id, pg_catalog.count(*)::text AS n
        FROM ludy_projects.task_dependency d
        JOIN ludy_kernel.task bt
          ON bt.org_id = d.org_id AND bt.id = d.blocker_task_id
        JOIN ludy_kernel.task dt
          ON dt.org_id = d.org_id AND dt.id = d.blocked_task_id
       WHERE d.org_id = ${orgId}::uuid
         AND d.project_id = ${projectId}::uuid
         AND d.blocker_task_id = ANY(${[...taskIds]}::uuid[])
         AND bt.status NOT IN ('done', 'cancelled')
         AND dt.status NOT IN ('done', 'cancelled')
       GROUP BY d.blocker_task_id`.execute(trx),
  ]);
  for (const c of counts) commentCounts.set(c.task_id, Number(c.n));
  for (const b of blockerRows) openBlockerCounts.set(b.task_id, Number(b.n));
  for (const b of blockingRows) blockingCounts.set(b.task_id, Number(b.n));
  return { commentCounts, openBlockerCounts, blockingCounts };
}

export interface StoppedTimeEntryTiming {
  endedAt: Date;
  durationMinutes: number;
  clampedToMax: boolean;
}

/** Computes clamped 1..14400 minute duration when stopping an active timer at `now`. */
export function computeStoppedTimeEntry(startedAt: Date | string, now: Date): StoppedTimeEntryTiming {
  const startedMs = startedAt instanceof Date ? startedAt.getTime() : Date.parse(startedAt);
  const endedAt = now.getTime() < startedMs ? new Date(startedMs) : now;
  const rawMinutes = Math.round((endedAt.getTime() - startedMs) / 60_000);
  const clampedToMax = rawMinutes > PROJECT_TIME_DURATION_MAX;
  const durationMinutes = Math.min(PROJECT_TIME_DURATION_MAX, Math.max(PROJECT_TIME_DURATION_MIN, rawMinutes));
  return { endedAt, durationMinutes, clampedToMax };
}

export type StopRunningProjectTimersScope =
  | { kind: 'all' }
  | { kind: 'user'; userId: string }
  | { kind: 'excluded_on_private'; ownerUserId: string | null };

/**
 * Stops active timers (`ended_at IS NULL`) inside an already-locked project (`FOR UPDATE` on `project` first)
 * so archive, private visibility, or membership revocation transitions never lock users out of `time_entry_running_uq`.
 */
export async function stopRunningProjectTimers(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now' | 'emit'>,
  projectId: string,
  scope: StopRunningProjectTimersScope,
): Promise<string[]> {
  let scopeFilter = sql`TRUE`;
  if (scope.kind === 'user') {
    scopeFilter = sql`te.user_id = ${scope.userId}::uuid`;
  } else if (scope.kind === 'excluded_on_private') {
    const ownerCheck = scope.ownerUserId === null ? sql`TRUE` : sql`te.user_id <> ${scope.ownerUserId}::uuid`;
    scopeFilter = sql`
      te.user_id IS NOT NULL
      AND ${ownerCheck}
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_projects.project_member pm
        WHERE pm.org_id = te.org_id
          AND pm.project_id = te.project_id
          AND pm.user_id = te.user_id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member tm
        WHERE tm.org_id = te.org_id
          AND tm.user_id = te.user_id
          AND tm.role IN ('owner', 'admin')
      )`;
  }

  const { rows: runningTimers } = await sql<{ id: string; task_id: string | null; started_at: Date | string }>`
    SELECT te.id, te.task_id, te.started_at
      FROM ludy_projects.time_entry te
     WHERE te.org_id = ${ctx.orgId}::uuid
       AND te.project_id = ${projectId}::uuid
       AND te.ended_at IS NULL
       AND ${scopeFilter}
     ORDER BY te.id ASC
     FOR UPDATE OF te`.execute(ctx.trx);

  const stoppedIds: string[] = [];
  for (const timer of runningTimers) {
    const timing = computeStoppedTimeEntry(timer.started_at, ctx.now);
    await ctx.trx
      .updateTable('ludy_projects.time_entry')
      .set({
        ended_at: timing.endedAt,
        duration_minutes: timing.durationMinutes,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', timer.id)
      .execute();
    stoppedIds.push(timer.id);
    await ctx.emit('projects.time.stopped', {
      projectId,
      entryId: timer.id,
      taskId: timer.task_id,
      durationMinutes: timing.durationMinutes,
      autoStopped: true,
    });
  }
  return stoppedIds;
}

export async function assertActiveBudgetLineBelongsToProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  budgetLineId: string,
): Promise<void> {
  const row = await trx
    .selectFrom('ludy_projects.project_budget_line')
    .select(['id', 'status'])
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', budgetLineId)
    .forShare()
    .executeTakeFirst();
  if (!row) {
    throw new DomainError(
      'PROJECT_BUDGET_LINE_NOT_FOUND',
      404,
      'Không tìm thấy hạng mục dự toán này trong dự án',
    );
  }
  if (row.status === 'archived') {
    throw new DomainError(
      'PROJECT_BUDGET_LINE_ARCHIVED',
      409,
      'Không thể gắn chi phí vào hạng mục dự toán đã lưu trữ',
    );
  }
}
