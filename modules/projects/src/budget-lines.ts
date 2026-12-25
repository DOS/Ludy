// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37A Slice 1 (#11763): Project Cost Budget Lines (BOQ) & Zero-Double-Counting Deterministic Variance Engine.
// All writes run through Runtime.execute() with canonical lock ordering (project -> project_budget_line),
// strict manager-only RBAC (assertCanManage), decimal.js arithmetic, and 1:1 reconciliation with loadProjectMarginSummary.
import { sql } from 'kysely';
import {
  PROJECT_BUDGET_LINES_ACTIVE_MAX,
  PROJECT_BUDGET_LINE_ALERT_THRESHOLD_DEFAULT,
  PROJECT_BUDGET_LINE_AMOUNT_MAX,
  PROJECT_BUDGET_LINE_CATEGORIES_CONTRACT,
  auditValue,
  tableWrite,
  zProjectBudgetLineBatchAssignInput,
  zProjectBudgetLineBulkUpsertInput,
  zProjectBudgetLineCreateInput,
  zProjectBudgetLineDeleteInput,
  zProjectBudgetLineListInput,
  zProjectBudgetLineReorderInput,
  zProjectBudgetLineUpdateInput,
  zProjectBudgetLineVarianceSummaryInput,
  type ProjectBudgetCategoryVarianceItem,
  type ProjectBudgetCurrency,
  type ProjectBudgetLine,
  type ProjectBudgetLineBatchAssignResult,
  type ProjectBudgetLineBulkUpsertResult,
  type ProjectBudgetLineCategoryContract,
  type ProjectBudgetLineDeleteResult,
  type ProjectBudgetLineListResult,
  type ProjectBudgetLineMutateResult,
  type ProjectBudgetLineReorderResult,
  type ProjectBudgetLineSourceKindContract,
  type ProjectBudgetLineStatusContract,
  type ProjectBudgetLineVarianceItem,
  type ProjectBudgetLineVarianceStatus,
  type ProjectBudgetLineVarianceSummaryResult,
  type ProjectBudgetUnallocatedBucket,
  type ProjectBudgetVarianceTotals,
} from '@ludy/kernel-contract';
import { Decimal, computeProjectMarginSummaryFromTotals, money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { loadExpenseProject, toIso } from './expenses.ts';
import { projectsManifest } from './manifest.ts';
import {
  READERS,
  WRITERS,
  assertActiveBudgetLineBelongsToProject,
  assertCanManage,
  assertNotArchived,
  canManageProject,
  canWriteProject,
  computeActiveWeeksFromEarliest,
  formatCostDecimalOutput,
  loadProject,
  memberProfilesMap,
  userOf,
  type ProjectRow,
  type Trx,
} from './shared.ts';
export { assertActiveBudgetLineBelongsToProject };

const TABLES = projectsManifest.tables;
const PROJECT_BUDGET_LINE = TABLES.ludy_projects.project_budget_line;

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
const AMOUNT_MAX_DEC = new Decimal(PROJECT_BUDGET_LINE_AMOUNT_MAX);

const pgCode = (error: unknown) => (error as { code?: string } | null)?.code;
const pgConstraint = (error: unknown) => (error as { constraint?: string } | null)?.constraint;

const projectTarget = (input: { projectId: string }) => ({
  type: 'projects.project',
  id: input.projectId,
});

function normalizeOptionalText(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function trimDecimalDisplay(value: string): string {
  const trimmed = value.includes('.') ? value.replace(/\.?0+$/, '') : value;
  return trimmed === '' || trimmed === '-0' ? '0' : trimmed;
}

function formatQtyOutput(value: string | null): string | null {
  if (value === null) return null;
  return trimDecimalDisplay(money(value).toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed(6));
}

function formatMoney4(value: InstanceType<typeof Decimal>): string {
  const rounded = value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? '0.0000' : rounded.toFixed(4);
}

function normalizeNonNegativeMoney4(raw: string, fieldLabel = 'Số tiền dự toán'): string {
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(raw);
  } catch {
    throw new DomainError('PROJECT_BUDGET_LINE_INVALID_AMOUNT', 422, `${fieldLabel} không hợp lệ`);
  }
  if (!parsed.isFinite() || parsed.isNegative() || parsed.greaterThan(AMOUNT_MAX_DEC)) {
    throw new DomainError(
      'PROJECT_BUDGET_LINE_INVALID_AMOUNT',
      422,
      `${fieldLabel} phải từ 0 đến giới hạn cho phép`,
    );
  }
  return formatMoney4(parsed);
}

function normalizePositiveQty6(raw: string): string {
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(raw);
  } catch {
    throw new DomainError('PROJECT_BUDGET_LINE_INVALID_QUANTITY', 422, 'Khối lượng dự toán không hợp lệ');
  }
  if (!parsed.isFinite() || parsed.lessThanOrEqualTo(ZERO)) {
    throw new DomainError('PROJECT_BUDGET_LINE_INVALID_QUANTITY', 422, 'Khối lượng dự toán phải lớn hơn 0');
  }
  return parsed.toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed(6);
}

export function resolveBudgetLineAmounts(input: {
  plannedQuantity?: string | null | undefined;
  plannedUnitRate?: string | null | undefined;
  plannedAmount?: string | undefined;
  revisedAmount?: string | undefined;
}): {
  plannedQuantity: string | null;
  plannedUnitRate: string | null;
  plannedAmount: string;
  revisedAmount: string;
} {
  const plannedQuantity =
    input.plannedQuantity !== undefined && input.plannedQuantity !== null
      ? normalizePositiveQty6(input.plannedQuantity)
      : null;
  const plannedUnitRate =
    input.plannedUnitRate !== undefined && input.plannedUnitRate !== null
      ? normalizeNonNegativeMoney4(input.plannedUnitRate, 'Đơn giá dự toán')
      : null;

  let plannedAmount: string;
  if (input.plannedAmount !== undefined) {
    plannedAmount = normalizeNonNegativeMoney4(input.plannedAmount, 'Giá trị dự toán ban đầu');
  } else if (plannedQuantity !== null && plannedUnitRate !== null) {
    const computed = money(plannedQuantity)
      .mul(money(plannedUnitRate))
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    if (!computed.isFinite() || computed.isNegative() || computed.greaterThan(AMOUNT_MAX_DEC)) {
      throw new DomainError(
        'PROJECT_BUDGET_LINE_INVALID_AMOUNT',
        422,
        'Giá trị dự toán tính từ khối lượng x đơn giá vượt quá giới hạn cho phép',
      );
    }
    plannedAmount = formatMoney4(computed);
  } else {
    throw new DomainError(
      'PROJECT_BUDGET_LINE_INVALID_AMOUNT',
      422,
      'Cần nhập giá trị dự toán hoặc đủ cả khối lượng và đơn giá',
    );
  }

  const revisedAmount =
    input.revisedAmount !== undefined
      ? normalizeNonNegativeMoney4(input.revisedAmount, 'Giá trị dự toán điều chỉnh')
      : plannedAmount;

  return { plannedQuantity, plannedUnitRate, plannedAmount, revisedAmount };
}

async function assertMilestoneBelongsToProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  milestoneId: string,
): Promise<void> {
  const row = await trx
    .selectFrom('ludy_projects.project_milestone')
    .select('id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', milestoneId)
    .forShare()
    .executeTakeFirst();
  if (!row) {
    throw new DomainError(
      'PROJECT_MILESTONE_NOT_FOUND',
      404,
      'Không tìm thấy cột mốc này trong dự án',
    );
  }
}

async function assertChangeOrderBelongsToProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  changeOrderId: string,
): Promise<void> {
  const row = await trx
    .selectFrom('ludy_projects.project_change_order')
    .select('id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', changeOrderId)
    .forShare()
    .executeTakeFirst();
  if (!row) {
    throw new DomainError(
      'CHANGE_ORDER_NOT_FOUND',
      404,
      'Không tìm thấy phụ lục thay đổi phạm vi này trong dự án',
    );
  }
}

interface RawBudgetLineRow {
  id: string;
  project_id: string;
  code: string;
  name: string;
  category: string;
  unit: string | null;
  planned_quantity: string | null;
  planned_unit_rate: string | null;
  planned_amount: string;
  revised_amount: string;
  currency: string;
  milestone_id: string | null;
  change_order_id: string | null;
  source_kind: string;
  source_quote_line_no: number | null;
  alert_threshold_pct: number;
  status: string;
  sort_order: number;
  note: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const BUDGET_LINE_SELECT_COLUMNS = [
  'id',
  'project_id',
  'code',
  'name',
  'category',
  'unit',
  'planned_quantity',
  'planned_unit_rate',
  'planned_amount',
  'revised_amount',
  'currency',
  'milestone_id',
  'change_order_id',
  'source_kind',
  'source_quote_line_no',
  'alert_threshold_pct',
  'status',
  'sort_order',
  'note',
  'created_by',
  'created_at',
  'updated_at',
] as const;

function hydrateBudgetLines(
  rows: ReadonlyArray<RawBudgetLineRow>,
  profiles: ReadonlyMap<string, { displayName: string | null; email: string | null }>,
): ProjectBudgetLine[] {
  return rows.map((row) => {
    const profile = row.created_by ? profiles.get(row.created_by) : undefined;
    return {
      id: row.id,
      projectId: row.project_id,
      code: row.code,
      name: row.name,
      category: row.category as ProjectBudgetLineCategoryContract,
      unit: row.unit,
      plannedQuantity: formatQtyOutput(row.planned_quantity),
      plannedUnitRate:
        row.planned_unit_rate !== null
          ? (formatCostDecimalOutput(row.planned_unit_rate) ?? '0.0000')
          : null,
      plannedAmount: formatCostDecimalOutput(row.planned_amount) ?? '0.0000',
      revisedAmount: formatCostDecimalOutput(row.revised_amount) ?? '0.0000',
      currency: row.currency as ProjectBudgetCurrency,
      milestoneId: row.milestone_id,
      changeOrderId: row.change_order_id,
      sourceKind: row.source_kind as ProjectBudgetLineSourceKindContract,
      sourceQuoteLineNo: row.source_quote_line_no,
      alertThresholdPct: Number(row.alert_threshold_pct),
      status: row.status as ProjectBudgetLineStatusContract,
      sortOrder: Number(row.sort_order),
      note: row.note,
      createdBy: row.created_by,
      createdByDisplayName: profile ? (profile.displayName ?? profile.email ?? null) : null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  });
}

const BUDGET_LINE_ARCHIVED_HISTORY_MAX = 500;

async function fetchBudgetLineRowsForProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  includeArchived: boolean,
): Promise<RawBudgetLineRow[]> {
  if (!includeArchived) {
    return (await trx
      .selectFrom('ludy_projects.project_budget_line')
      .select(BUDGET_LINE_SELECT_COLUMNS)
      .where('org_id', '=', orgId)
      .where('project_id', '=', projectId)
      .where('status', '!=', 'archived')
      .orderBy('sort_order', 'asc')
      .orderBy('id', 'asc')
      .execute()) as RawBudgetLineRow[];
  }
  const { rows } = await sql<RawBudgetLineRow>`
    SELECT *
    FROM (
      (
        SELECT
          id, project_id, code, name, category, unit,
          planned_quantity::text AS planned_quantity,
          planned_unit_rate::text AS planned_unit_rate,
          planned_amount::text AS planned_amount,
          revised_amount::text AS revised_amount,
          currency, milestone_id, change_order_id, source_kind,
          source_quote_line_no, alert_threshold_pct, status, sort_order,
          note, created_by, created_at, updated_at
        FROM ludy_projects.project_budget_line
        WHERE org_id = ${orgId}::uuid
          AND project_id = ${projectId}::uuid
          AND status <> 'archived'
      )
      UNION ALL
      (
        SELECT
          id, project_id, code, name, category, unit,
          planned_quantity::text AS planned_quantity,
          planned_unit_rate::text AS planned_unit_rate,
          planned_amount::text AS planned_amount,
          revised_amount::text AS revised_amount,
          currency, milestone_id, change_order_id, source_kind,
          source_quote_line_no, alert_threshold_pct, status, sort_order,
          note, created_by, created_at, updated_at
        FROM ludy_projects.project_budget_line
        WHERE org_id = ${orgId}::uuid
          AND project_id = ${projectId}::uuid
          AND status = 'archived'
        ORDER BY updated_at DESC, id DESC
        LIMIT ${BUDGET_LINE_ARCHIVED_HISTORY_MAX}
      )
    ) AS bounded_lines
    ORDER BY sort_order ASC, id ASC`.execute(trx);
  return rows;
}

interface RawSnapshotCostRow {
  source_kind: 'expense' | 'material' | 'work_order' | 'cash_advance' | 'labor';
  budget_line_id: string | null;
  cnt: number;
  total_amount: string;
  billable_amount: string;
  unbilled_amount: string;
  trailing_amount: string;
  earliest_trailing_ts: Date | string | null;
  extra_int: number;
  extra_flag: boolean;
  now_ts: Date | string;
}

interface RawVarianceSnapshotRow {
  lines_json: RawBudgetLineRow[];
  costs_json: RawSnapshotCostRow[];
}

export async function loadProjectBudgetLineVarianceSummary(
  trx: Trx,
  orgId: string,
  project: Pick<ProjectRow, 'id' | 'budget_amount' | 'budget_currency' | 'default_hourly_cost_rate'>,
  includeArchived: boolean,
): Promise<ProjectBudgetLineVarianceSummaryResult> {
  // Single-statement CTE guarantees budget lines, expenses, materials, open work orders, open cash
  // advances, labor, AND marginSummary inputs are ALL read from the exact same PostgreSQL MVCC
  // snapshot (zero double-counting, orphan drift, or marginSummary skew under concurrent writes).
  const archivedBranch = includeArchived
    ? sql`
      UNION ALL
      (
        SELECT
          id, project_id, code, name, category, unit,
          planned_quantity::text AS planned_quantity,
          planned_unit_rate::text AS planned_unit_rate,
          planned_amount::text AS planned_amount,
          revised_amount::text AS revised_amount,
          currency, milestone_id, change_order_id, source_kind,
          source_quote_line_no, alert_threshold_pct, status, sort_order,
          note, created_by, created_at, updated_at
        FROM ludy_projects.project_budget_line
        WHERE org_id = ${orgId}::uuid
          AND project_id = ${project.id}::uuid
          AND status = 'archived'
        ORDER BY updated_at DESC, id DESC
        LIMIT ${BUDGET_LINE_ARCHIVED_HISTORY_MAX}
      )`
    : sql``;

  const { rows: snapshotRows } = await sql<RawVarianceSnapshotRow>`
    WITH bounded_lines AS (
      (
        SELECT
          id, project_id, code, name, category, unit,
          planned_quantity::text AS planned_quantity,
          planned_unit_rate::text AS planned_unit_rate,
          planned_amount::text AS planned_amount,
          revised_amount::text AS revised_amount,
          currency, milestone_id, change_order_id, source_kind,
          source_quote_line_no, alert_threshold_pct, status, sort_order,
          note, created_by, created_at, updated_at
        FROM ludy_projects.project_budget_line
        WHERE org_id = ${orgId}::uuid
          AND project_id = ${project.id}::uuid
          AND status <> 'archived'
      )
      ${archivedBranch}
    ),
    cost_rows AS (
      SELECT
        'expense'::text AS source_kind,
        pe.budget_line_id,
        pg_catalog.count(*)::int AS cnt,
        COALESCE(pg_catalog.sum(pe.amount), 0)::text AS total_amount,
        COALESCE(pg_catalog.sum(CASE WHEN pe.billable THEN pe.amount ELSE 0 END), 0)::text AS billable_amount,
        COALESCE(pg_catalog.sum(CASE WHEN pe.billable AND pe.billed_at IS NULL THEN pe.amount ELSE 0 END), 0)::text AS unbilled_amount,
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
        )::text AS trailing_amount,
        pg_catalog.min(
          CASE
            WHEN pe.incurred_on >= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 27
             AND pe.incurred_on <= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
            THEN pe.incurred_on::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'
            ELSE NULL
          END
        ) AS earliest_trailing_ts,
        0::int AS extra_int,
        false AS extra_flag,
        pg_catalog.now() AS now_ts
      FROM ludy_projects.project_expense pe
      WHERE pe.org_id = ${orgId}::uuid
        AND pe.project_id = ${project.id}::uuid
        AND pe.currency = ${project.budget_currency}
      GROUP BY pe.budget_line_id
      UNION ALL
      SELECT
        'material'::text AS source_kind,
        pmi.budget_line_id,
        pg_catalog.count(*)::int AS cnt,
        COALESCE(
          pg_catalog.sum(
            pg_catalog.round(GREATEST(0::numeric, pmi.quantity - pmi.returned_quantity) * pmi.unit_cost, 4)
          ),
          0
        )::text AS total_amount,
        '0'::text AS billable_amount,
        '0'::text AS unbilled_amount,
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
        )::text AS trailing_amount,
        pg_catalog.min(
          CASE
            WHEN pmi.issued_on >= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 27
             AND pmi.issued_on <= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
             AND (pmi.quantity - pmi.returned_quantity) > 0
             AND pmi.unit_cost > 0
            THEN pmi.issued_on::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'
            ELSE NULL
          END
        ) AS earliest_trailing_ts,
        0::int AS extra_int,
        COALESCE(
          pg_catalog.bool_or(pmi.unit_cost_provisional AND (pmi.quantity - pmi.returned_quantity) > 0),
          false
        ) AS extra_flag,
        pg_catalog.now() AS now_ts
      FROM ludy_projects.project_material_issue pmi
      WHERE pmi.org_id = ${orgId}::uuid
        AND pmi.project_id = ${project.id}::uuid
        AND pmi.currency = ${project.budget_currency}
        AND pmi.status <> 'voided'
      GROUP BY pmi.budget_line_id
      UNION ALL
      SELECT
        'work_order'::text AS source_kind,
        pwo.budget_line_id,
        pg_catalog.count(*)::int AS cnt,
        COALESCE(pg_catalog.sum(pwo.agreed_amount), 0)::text AS total_amount,
        '0'::text AS billable_amount,
        '0'::text AS unbilled_amount,
        '0'::text AS trailing_amount,
        NULL::timestamptz AS earliest_trailing_ts,
        0::int AS extra_int,
        false AS extra_flag,
        pg_catalog.now() AS now_ts
      FROM ludy_projects.project_work_order pwo
      WHERE pwo.org_id = ${orgId}::uuid
        AND pwo.project_id = ${project.id}::uuid
        AND pwo.currency = ${project.budget_currency}
        AND pwo.status IN ('draft', 'sent', 'submitted', 'revision_requested')
      GROUP BY pwo.budget_line_id
      UNION ALL
      SELECT
        'cash_advance'::text AS source_kind,
        pca.budget_line_id,
        pg_catalog.count(*)::int AS cnt,
        COALESCE(
          pg_catalog.sum(
            GREATEST(
              0::numeric,
              pca.amount - (pca.settled_expense_amount - pca.overspend_reimbursed_amount) - pca.returned_cash_amount
            )
          ),
          0
        )::text AS total_amount,
        '0'::text AS billable_amount,
        '0'::text AS unbilled_amount,
        '0'::text AS trailing_amount,
        NULL::timestamptz AS earliest_trailing_ts,
        0::int AS extra_int,
        false AS extra_flag,
        pg_catalog.now() AS now_ts
      FROM ludy_projects.project_cash_advance pca
      WHERE pca.org_id = ${orgId}::uuid
        AND pca.project_id = ${project.id}::uuid
        AND pca.currency = ${project.budget_currency}
        AND pca.status IN ('open', 'partially_settled')
      GROUP BY pca.budget_line_id
      UNION ALL
      SELECT
        'labor'::text AS source_kind,
        NULL::uuid AS budget_line_id,
        pg_catalog.count(*)::int AS cnt,
        COALESCE(
          pg_catalog.sum(
            pg_catalog.round(
              (te.duration_minutes::numeric * COALESCE(te.cost_rate, p.default_hourly_cost_rate, 0)) / 60,
              4
            )
          ),
          0
        )::text AS total_amount,
        '0'::text AS billable_amount,
        '0'::text AS unbilled_amount,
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
        )::text AS trailing_amount,
        pg_catalog.min(
          CASE
            WHEN te.started_at >= pg_catalog.now() - interval '28 days'
             AND te.started_at <= pg_catalog.now()
             AND COALESCE(te.cost_rate, p.default_hourly_cost_rate, 0) > 0
            THEN te.started_at
            ELSE NULL
          END
        ) AS earliest_trailing_ts,
        COALESCE(pg_catalog.sum(te.duration_minutes), 0)::int AS extra_int,
        COALESCE(pg_catalog.bool_or(te.cost_rate IS NOT NULL), false) AS extra_flag,
        pg_catalog.now() AS now_ts
      FROM ludy_projects.time_entry te
      JOIN ludy_projects.project p
        ON p.org_id = te.org_id
       AND p.id = te.project_id
      WHERE te.org_id = ${orgId}::uuid
        AND te.project_id = ${project.id}::uuid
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
    )
    SELECT
      COALESCE(
        (SELECT pg_catalog.jsonb_agg(bl ORDER BY bl.sort_order ASC, bl.id ASC) FROM bounded_lines bl),
        '[]'::jsonb
      ) AS lines_json,
      COALESCE(
        (SELECT pg_catalog.jsonb_agg(cr) FROM cost_rows cr),
        '[]'::jsonb
      ) AS costs_json`.execute(trx);

  const snapshot = snapshotRows[0];
  const rawLines: RawBudgetLineRow[] = Array.isArray(snapshot?.lines_json) ? snapshot.lines_json : [];
  const snapshotCostRes = {
    rows: (Array.isArray(snapshot?.costs_json) ? snapshot.costs_json : []) as RawSnapshotCostRow[],
  };

  const creatorIds = [
    ...new Set(rawLines.map((r) => r.created_by).filter((id): id is string => id !== null)),
  ];
  const profiles = await memberProfilesMap(trx, creatorIds);
  const hydratedLines = hydrateBudgetLines(rawLines, profiles);

  const visibleLineIds = new Set(hydratedLines.map((l) => l.id));

  type CostAccumulator = {
    expenseDec: InstanceType<typeof Decimal>;
    expenseCount: number;
    materialDec: InstanceType<typeof Decimal>;
    materialIssueCount: number;
    workOrderDec: InstanceType<typeof Decimal>;
    openWorkOrderCount: number;
    advanceDec: InstanceType<typeof Decimal>;
    openAdvanceCount: number;
  };
  const emptyAcc = (): CostAccumulator => ({
    expenseDec: ZERO,
    expenseCount: 0,
    materialDec: ZERO,
    materialIssueCount: 0,
    workOrderDec: ZERO,
    openWorkOrderCount: 0,
    advanceDec: ZERO,
    openAdvanceCount: 0,
  });

  const lineAccMap = new Map<string, CostAccumulator>();
  for (const line of hydratedLines) {
    lineAccMap.set(line.id, emptyAcc());
  }
  const unallocAcc = emptyAcc();

  const bucketFor = (budgetLineId: string | null): CostAccumulator => {
    if (budgetLineId !== null && visibleLineIds.has(budgetLineId)) {
      return lineAccMap.get(budgetLineId)!;
    }
    return unallocAcc;
  };

  let laborCostDec: InstanceType<typeof Decimal> = ZERO;
  let laborMinutesTotal = 0;
  let hasExplicitCostRate = false;
  let totalExpenseCount = 0;
  let billableExpenseDec: InstanceType<typeof Decimal> = ZERO;
  let unbilledExpenseDec: InstanceType<typeof Decimal> = ZERO;
  let totalMaterialIssueCount = 0;
  let hasProvisionalMaterialCost = false;
  let totalOpenAdvanceCount = 0;
  let trailingCostDec: InstanceType<typeof Decimal> = ZERO;
  const earliestTrailingTimestamps: Array<Date | string | null | undefined> = [];
  let snapshotNowDate = new Date();

  for (const row of snapshotCostRes.rows) {
    if (row.now_ts) {
      snapshotNowDate = row.now_ts instanceof Date ? row.now_ts : new Date(row.now_ts);
    }
    if (row.earliest_trailing_ts) {
      earliestTrailingTimestamps.push(row.earliest_trailing_ts);
    }
    if (row.source_kind === 'labor') {
      laborCostDec = laborCostDec.plus(money(row.total_amount));
      laborMinutesTotal += Number(row.extra_int ?? 0);
      if (row.extra_flag) hasExplicitCostRate = true;
      trailingCostDec = trailingCostDec.plus(money(row.trailing_amount));
      continue;
    }
    const b = bucketFor(row.budget_line_id);
    if (row.source_kind === 'expense') {
      b.expenseDec = b.expenseDec.plus(money(row.total_amount));
      b.expenseCount += Number(row.cnt ?? 0);
      totalExpenseCount += Number(row.cnt ?? 0);
      billableExpenseDec = billableExpenseDec.plus(money(row.billable_amount));
      unbilledExpenseDec = unbilledExpenseDec.plus(money(row.unbilled_amount));
      trailingCostDec = trailingCostDec.plus(money(row.trailing_amount));
    } else if (row.source_kind === 'material') {
      b.materialDec = b.materialDec.plus(money(row.total_amount));
      b.materialIssueCount += Number(row.cnt ?? 0);
      totalMaterialIssueCount += Number(row.cnt ?? 0);
      if (row.extra_flag) hasProvisionalMaterialCost = true;
      trailingCostDec = trailingCostDec.plus(money(row.trailing_amount));
    } else if (row.source_kind === 'work_order') {
      b.workOrderDec = b.workOrderDec.plus(money(row.total_amount));
      b.openWorkOrderCount += Number(row.cnt ?? 0);
    } else if (row.source_kind === 'cash_advance') {
      b.advanceDec = b.advanceDec.plus(money(row.total_amount));
      b.openAdvanceCount += Number(row.cnt ?? 0);
      totalOpenAdvanceCount += Number(row.cnt ?? 0);
    }
  }

  let plannedTotalDec = ZERO;
  let revisedTotalDec = ZERO;
  let actualExpenseTotalDec = unallocAcc.expenseDec;
  let actualMaterialTotalDec = unallocAcc.materialDec;
  let committedWorkOrderTotalDec = unallocAcc.workOrderDec;
  let committedAdvanceTotalDec = unallocAcc.advanceDec;
  let activeLineCount = 0;
  let lockedLineCount = 0;
  let overBudgetLineCount = 0;
  let warningLineCount = 0;

  type CategoryAccumulator = {
    lineCount: number;
    plannedDec: InstanceType<typeof Decimal>;
    revisedDec: InstanceType<typeof Decimal>;
    actualDec: InstanceType<typeof Decimal>;
    committedDec: InstanceType<typeof Decimal>;
  };
  const categoryAccMap = new Map<ProjectBudgetLineCategoryContract, CategoryAccumulator>();

  const lines: ProjectBudgetLineVarianceItem[] = hydratedLines.map((line) => {
    const acc = lineAccMap.get(line.id)!;
    const plannedDec = money(line.plannedAmount);
    const revisedDec = money(line.revisedAmount);
    const actualDec = acc.expenseDec.plus(acc.materialDec);
    const committedDec = acc.workOrderDec.plus(acc.advanceDec);
    const totalExposureDec = actualDec.plus(committedDec);
    const remainingDec = revisedDec.minus(totalExposureDec);
    const varianceDec = revisedDec.minus(actualDec);

    let actualUtilizationPct: string | null = null;
    let exposureUtilizationPct: string | null = null;
    let varianceStatus: ProjectBudgetLineVarianceStatus;
    if (revisedDec.greaterThan(ZERO)) {
      actualUtilizationPct = actualDec
        .mul(HUNDRED)
        .div(revisedDec)
        .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
        .toFixed(2);
      exposureUtilizationPct = totalExposureDec
        .mul(HUNDRED)
        .div(revisedDec)
        .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
        .toFixed(2);
      if (totalExposureDec.greaterThan(revisedDec)) {
        varianceStatus = 'over_budget';
      } else if (
        totalExposureDec
          .mul(HUNDRED)
          .greaterThanOrEqualTo(revisedDec.mul(line.alertThresholdPct))
      ) {
        varianceStatus = 'warning';
      } else {
        varianceStatus = 'healthy';
      }
    } else {
      varianceStatus = totalExposureDec.greaterThan(ZERO) ? 'over_budget' : 'no_budget';
    }

    if (line.status !== 'archived') {
      plannedTotalDec = plannedTotalDec.plus(plannedDec);
      revisedTotalDec = revisedTotalDec.plus(revisedDec);
      if (line.status === 'active') activeLineCount += 1;
      if (line.status === 'locked') lockedLineCount += 1;
      if (varianceStatus === 'over_budget') overBudgetLineCount += 1;
      if (varianceStatus === 'warning') warningLineCount += 1;

      const catAcc = categoryAccMap.get(line.category) ?? {
        lineCount: 0,
        plannedDec: ZERO,
        revisedDec: ZERO,
        actualDec: ZERO,
        committedDec: ZERO,
      };
      catAcc.lineCount += 1;
      catAcc.plannedDec = catAcc.plannedDec.plus(plannedDec);
      catAcc.revisedDec = catAcc.revisedDec.plus(revisedDec);
      catAcc.actualDec = catAcc.actualDec.plus(actualDec);
      catAcc.committedDec = catAcc.committedDec.plus(committedDec);
      categoryAccMap.set(line.category, catAcc);
    }

    actualExpenseTotalDec = actualExpenseTotalDec.plus(acc.expenseDec);
    actualMaterialTotalDec = actualMaterialTotalDec.plus(acc.materialDec);
    committedWorkOrderTotalDec = committedWorkOrderTotalDec.plus(acc.workOrderDec);
    committedAdvanceTotalDec = committedAdvanceTotalDec.plus(acc.advanceDec);

    return {
      ...line,
      actualExpenseAmount: formatMoney4(acc.expenseDec),
      actualMaterialAmount: formatMoney4(acc.materialDec),
      actualAmount: formatMoney4(actualDec),
      committedWorkOrderAmount: formatMoney4(acc.workOrderDec),
      committedAdvanceAmount: formatMoney4(acc.advanceDec),
      committedAmount: formatMoney4(committedDec),
      totalExposureAmount: formatMoney4(totalExposureDec),
      remainingAmount: formatMoney4(remainingDec),
      varianceAmount: formatMoney4(varianceDec),
      actualUtilizationPct,
      exposureUtilizationPct,
      varianceStatus,
      expenseCount: acc.expenseCount,
      materialIssueCount: acc.materialIssueCount,
      openWorkOrderCount: acc.openWorkOrderCount,
      openAdvanceCount: acc.openAdvanceCount,
    };
  });

  const unallocActualDec = laborCostDec.plus(unallocAcc.expenseDec).plus(unallocAcc.materialDec);
  const unallocCommittedDec = unallocAcc.workOrderDec.plus(unallocAcc.advanceDec);
  const unallocExposureDec = unallocActualDec.plus(unallocCommittedDec);

  const unallocated: ProjectBudgetUnallocatedBucket = {
    laborCostAmount: formatMoney4(laborCostDec),
    actualExpenseAmount: formatMoney4(unallocAcc.expenseDec),
    actualMaterialAmount: formatMoney4(unallocAcc.materialDec),
    actualAmount: formatMoney4(unallocActualDec),
    committedWorkOrderAmount: formatMoney4(unallocAcc.workOrderDec),
    committedAdvanceAmount: formatMoney4(unallocAcc.advanceDec),
    committedAmount: formatMoney4(unallocCommittedDec),
    totalExposureAmount: formatMoney4(unallocExposureDec),
    expenseCount: unallocAcc.expenseCount,
    materialIssueCount: unallocAcc.materialIssueCount,
    openWorkOrderCount: unallocAcc.openWorkOrderCount,
    openAdvanceCount: unallocAcc.openAdvanceCount,
  };

  const actualTotalDec = laborCostDec.plus(actualExpenseTotalDec).plus(actualMaterialTotalDec);
  const committedTotalDec = committedWorkOrderTotalDec.plus(committedAdvanceTotalDec);
  const totalExposureTotalDec = actualTotalDec.plus(committedTotalDec);
  const remainingTotalDec = revisedTotalDec.minus(totalExposureTotalDec);
  const varianceTotalDec = revisedTotalDec.minus(actualTotalDec);

  const projectBudgetDec = project.budget_amount !== null ? money(project.budget_amount) : null;
  const totals: ProjectBudgetVarianceTotals = {
    plannedTotal: formatMoney4(plannedTotalDec),
    revisedTotal: formatMoney4(revisedTotalDec),
    laborCostTotal: formatMoney4(laborCostDec),
    actualExpenseTotal: formatMoney4(actualExpenseTotalDec),
    actualMaterialTotal: formatMoney4(actualMaterialTotalDec),
    actualTotal: formatMoney4(actualTotalDec),
    committedWorkOrderTotal: formatMoney4(committedWorkOrderTotalDec),
    committedAdvanceTotal: formatMoney4(committedAdvanceTotalDec),
    committedTotal: formatMoney4(committedTotalDec),
    totalExposureTotal: formatMoney4(totalExposureTotalDec),
    remainingTotal: formatMoney4(remainingTotalDec),
    varianceTotal: formatMoney4(varianceTotalDec),
    activeLineCount,
    lockedLineCount,
    overBudgetLineCount,
    warningLineCount,
    projectBudgetAmount: projectBudgetDec !== null ? formatMoney4(projectBudgetDec) : null,
    budgetAllocationDelta:
      projectBudgetDec !== null ? formatMoney4(projectBudgetDec.minus(revisedTotalDec)) : null,
  };

  const byCategory: ProjectBudgetCategoryVarianceItem[] = [];
  for (const cat of PROJECT_BUDGET_LINE_CATEGORIES_CONTRACT) {
    const acc = categoryAccMap.get(cat);
    if (!acc) continue;
    const totalExposureDec = acc.actualDec.plus(acc.committedDec);
    byCategory.push({
      category: cat,
      lineCount: acc.lineCount,
      plannedAmount: formatMoney4(acc.plannedDec),
      revisedAmount: formatMoney4(acc.revisedDec),
      actualAmount: formatMoney4(acc.actualDec),
      committedAmount: formatMoney4(acc.committedDec),
      totalExposureAmount: formatMoney4(totalExposureDec),
      remainingAmount: formatMoney4(acc.revisedDec.minus(totalExposureDec)),
      varianceAmount: formatMoney4(acc.revisedDec.minus(acc.actualDec)),
    });
  }

  const marginSummary = computeProjectMarginSummaryFromTotals(
    {
      budgetAmount: project.budget_amount,
      budgetCurrency: project.budget_currency,
      defaultHourlyCostRate: project.default_hourly_cost_rate,
    },
    {
      laborMinutesTotal,
      laborCostAmount: formatMoney4(laborCostDec),
      expenseTotalAmount: formatMoney4(actualExpenseTotalDec),
      billableExpenseAmount: formatMoney4(billableExpenseDec),
      unbilledExpenseAmount: formatMoney4(unbilledExpenseDec),
      expenseCount: totalExpenseCount,
      hasExplicitCostRate,
      trailing28dCostAmount: formatMoney4(trailingCostDec),
      activeWeeksInTrailingWindow: computeActiveWeeksFromEarliest(
        snapshotNowDate,
        ...earliestTrailingTimestamps,
      ),
      openAdvanceAmount: formatMoney4(committedAdvanceTotalDec),
      openAdvanceCount: totalOpenAdvanceCount,
      materialCostAmount: formatMoney4(actualMaterialTotalDec),
      materialIssueCount: totalMaterialIssueCount,
      hasProvisionalMaterialCost,
    },
  );

  return {
    projectId: project.id,
    projectCurrency: project.budget_currency,
    lines,
    unallocated,
    totals,
    byCategory,
    marginSummary,
  };
}

// ---------------------------------------------------------------------------
// Queries (Manager-only)
// ---------------------------------------------------------------------------

export const projectBudgetLineList = defineQuery({
  name: 'projects.budget_line.list',
  input: zProjectBudgetLineListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectBudgetLineListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const includeArchived = input.includeArchived === true || input.status === 'archived';
    const rawLines = await fetchBudgetLineRowsForProject(ctx.trx, ctx.orgId, project.id, includeArchived);
    const activeCount = rawLines.filter((r) => r.status !== 'archived').length;

    const filtered = rawLines.filter((row) => {
      if (input.category !== undefined && row.category !== input.category) return false;
      if (input.status !== undefined && row.status !== input.status) return false;
      if (input.milestoneId !== undefined && row.milestone_id !== input.milestoneId) return false;
      return true;
    });

    const creatorIds = [
      ...new Set(filtered.map((r) => r.created_by).filter((id): id is string => id !== null)),
    ];
    const profiles = await memberProfilesMap(ctx.trx, creatorIds);
    const lines = hydrateBudgetLines(filtered, profiles);

    return {
      projectId: project.id,
      projectCurrency: project.budget_currency,
      lines,
      activeCount,
      canManageProject: canManageProject(ctx.role, userId, project.owner_user_id),
      canWrite: canWriteProject(ctx.role, project.status),
    };
  },
});

export const projectBudgetLineVarianceSummary = defineQuery({
  name: 'projects.budget_line.variance_summary',
  input: zProjectBudgetLineVarianceSummaryInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectBudgetLineVarianceSummaryResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);
    return loadProjectBudgetLineVarianceSummary(
      ctx.trx,
      ctx.orgId,
      project,
      input.includeArchived === true,
    );
  },
});

// ---------------------------------------------------------------------------
// Commands (Manager-only)
// ---------------------------------------------------------------------------

export const projectBudgetLineCreate = defineCommand({
  name: 'projects.budget_line.create',
  input: zProjectBudgetLineCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_budget_line', [
      'org_id',
      'project_id',
      'code',
      'name',
      'category',
      'unit',
      'planned_quantity',
      'planned_unit_rate',
      'planned_amount',
      'revised_amount',
      'currency',
      'milestone_id',
      'change_order_id',
      'source_kind',
      'source_quote_line_no',
      'alert_threshold_pct',
      'status',
      'sort_order',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectBudgetLineMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const { rows: statsRows } = await sql<{ active_count: number; max_sort: number }>`
      SELECT
        pg_catalog.count(*) FILTER (WHERE status <> 'archived')::int AS active_count,
        COALESCE(pg_catalog.max(sort_order), -1)::int AS max_sort
      FROM ludy_projects.project_budget_line
      WHERE org_id = ${ctx.orgId}::uuid
        AND project_id = ${project.id}::uuid`.execute(ctx.trx);
    const stats = statsRows[0] ?? { active_count: 0, max_sort: -1 };
    if (stats.active_count >= PROJECT_BUDGET_LINES_ACTIVE_MAX) {
      throw new DomainError(
        'PROJECT_BUDGET_LINES_MAX',
        422,
        `Mỗi dự án chỉ hỗ trợ tối đa ${PROJECT_BUDGET_LINES_ACTIVE_MAX} hạng mục dự toán đang hoạt động`,
      );
    }

    if (input.milestoneId) {
      await assertMilestoneBelongsToProject(ctx.trx, ctx.orgId, project.id, input.milestoneId);
    }
    if (input.changeOrderId) {
      await assertChangeOrderBelongsToProject(ctx.trx, ctx.orgId, project.id, input.changeOrderId);
    }

    const code = input.code.trim();
    const name = input.name.trim();
    const unit = normalizeOptionalText(input.unit) ?? null;
    const note = normalizeOptionalText(input.note) ?? null;
    const amounts = resolveBudgetLineAmounts(input);
    const sortOrder = input.sortOrder ?? stats.max_sort + 1;
    const alertThresholdPct = input.alertThresholdPct ?? PROJECT_BUDGET_LINE_ALERT_THRESHOLD_DEFAULT;
    const sourceKind: ProjectBudgetLineSourceKindContract = input.sourceKind ?? 'manual';

    let inserted: RawBudgetLineRow;
    try {
      inserted = (await ctx.trx
        .insertInto('ludy_projects.project_budget_line')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          code,
          name,
          category: input.category,
          unit,
          planned_quantity: amounts.plannedQuantity,
          planned_unit_rate: amounts.plannedUnitRate,
          planned_amount: amounts.plannedAmount,
          revised_amount: amounts.revisedAmount,
          currency: project.budget_currency,
          milestone_id: input.milestoneId ?? null,
          change_order_id: input.changeOrderId ?? null,
          source_kind: sourceKind,
          source_quote_line_no: input.sourceQuoteLineNo ?? null,
          alert_threshold_pct: alertThresholdPct,
          status: 'active',
          sort_order: sortOrder,
          note,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(BUDGET_LINE_SELECT_COLUMNS)
        .executeTakeFirstOrThrow()) as RawBudgetLineRow;
    } catch (error) {
      if (pgCode(error) === '23505' && pgConstraint(error) === 'project_budget_line_active_code_uq') {
        throw new DomainError(
          'PROJECT_BUDGET_LINE_CODE_DUPLICATE',
          409,
          'Mã hạng mục dự toán này đã tồn tại trong dự án',
        );
      }
      throw error;
    }

    const profiles = await memberProfilesMap(ctx.trx, [userId]);
    const line = hydrateBudgetLines([inserted], profiles)[0]!;

    ctx.audit({
      projectId: project.id,
      budgetLineId: line.id,
      code: line.code,
      name: auditValue(PROJECT_BUDGET_LINE, 'name', line.name),
      category: line.category,
      plannedAmount: line.plannedAmount,
      revisedAmount: line.revisedAmount,
      currency: line.currency,
      sourceKind: line.sourceKind,
      note: auditValue(PROJECT_BUDGET_LINE, 'note', line.note),
    });
    await ctx.emit('projects.budget_line.created', {
      projectId: project.id,
      budgetLineId: line.id,
      code: line.code,
      category: line.category,
      revisedAmount: line.revisedAmount,
      currency: line.currency,
    });
    await ctx.activity('projects.project', project.id, 'projects.budget_line.created', 'Thêm hạng mục dự toán BOQ');

    return { line };
  },
});

export const projectBudgetLineUpdate = defineCommand({
  name: 'projects.budget_line.update',
  input: zProjectBudgetLineUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_budget_line', [
      'code',
      'name',
      'category',
      'unit',
      'planned_quantity',
      'planned_unit_rate',
      'planned_amount',
      'revised_amount',
      'milestone_id',
      'change_order_id',
      'alert_threshold_pct',
      'status',
      'sort_order',
      'note',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectBudgetLineMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_budget_line')
      .select(BUDGET_LINE_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.budgetLineId)
      .forUpdate()
      .executeTakeFirst()) as RawBudgetLineRow | undefined;
    if (!existing) {
      throw new DomainError(
        'PROJECT_BUDGET_LINE_NOT_FOUND',
        404,
        'Không tìm thấy hạng mục dự toán này trong dự án',
      );
    }

    const otherFieldTouched =
      input.code !== undefined ||
      input.name !== undefined ||
      input.category !== undefined ||
      input.unit !== undefined ||
      input.plannedQuantity !== undefined ||
      input.plannedUnitRate !== undefined ||
      input.plannedAmount !== undefined ||
      input.revisedAmount !== undefined ||
      input.milestoneId !== undefined ||
      input.changeOrderId !== undefined ||
      input.alertThresholdPct !== undefined ||
      input.sortOrder !== undefined ||
      input.note !== undefined;

    if (existing.status === 'locked') {
      const unlockingOnly = input.status === 'active' && !otherFieldTouched;
      if (!unlockingOnly) {
        throw new DomainError(
          'PROJECT_BUDGET_LINE_LOCKED',
          409,
          'Hạng mục dự toán đã khóa; cần mở khóa trước khi chỉnh sửa',
        );
      }
    }

    const nextStatus: ProjectBudgetLineStatusContract =
      input.status ?? (existing.status as ProjectBudgetLineStatusContract);
    if (existing.status === 'archived' && nextStatus !== 'archived') {
      if (existing.currency !== project.budget_currency) {
        throw new DomainError(
          'PROJECT_EXPENSE_CURRENCY_MISMATCH',
          409,
          'Không thể khôi phục hạng mục dự toán có đơn vị tiền tệ khác với tiền tệ hiện tại của dự án',
        );
      }
      const { rows: countRows } = await sql<{ active_count: number }>`
        SELECT pg_catalog.count(*)::int AS active_count
        FROM ludy_projects.project_budget_line
        WHERE org_id = ${ctx.orgId}::uuid
          AND project_id = ${project.id}::uuid
          AND status <> 'archived'`.execute(ctx.trx);
      if (Number(countRows[0]?.active_count ?? 0) >= PROJECT_BUDGET_LINES_ACTIVE_MAX) {
        throw new DomainError(
          'PROJECT_BUDGET_LINES_MAX',
          422,
          `Mỗi dự án chỉ hỗ trợ tối đa ${PROJECT_BUDGET_LINES_ACTIVE_MAX} hạng mục dự toán đang hoạt động`,
        );
      }
    }

    if (input.milestoneId !== undefined && input.milestoneId !== null) {
      await assertMilestoneBelongsToProject(ctx.trx, ctx.orgId, project.id, input.milestoneId);
    }
    if (input.changeOrderId !== undefined && input.changeOrderId !== null) {
      await assertChangeOrderBelongsToProject(ctx.trx, ctx.orgId, project.id, input.changeOrderId);
    }

    const nextCode = input.code !== undefined ? input.code.trim() : existing.code;
    const nextName = input.name !== undefined ? input.name.trim() : existing.name;
    const nextCategory =
      input.category ?? (existing.category as ProjectBudgetLineCategoryContract);
    const nextUnit =
      input.unit !== undefined ? (normalizeOptionalText(input.unit) ?? null) : existing.unit;
    const qtyOrRateChanged = input.plannedQuantity !== undefined || input.plannedUnitRate !== undefined;
    let nextPlannedQty =
      input.plannedQuantity !== undefined
        ? input.plannedQuantity !== null
          ? normalizePositiveQty6(input.plannedQuantity)
          : null
        : existing.planned_quantity;
    let nextPlannedRate =
      input.plannedUnitRate !== undefined
        ? input.plannedUnitRate !== null
          ? normalizeNonNegativeMoney4(input.plannedUnitRate, 'Đơn giá dự toán')
          : null
        : existing.planned_unit_rate;
    let nextPlannedAmount: string;
    if (input.plannedAmount !== undefined) {
      nextPlannedAmount = normalizeNonNegativeMoney4(input.plannedAmount, 'Giá trị dự toán ban đầu');
      if (!qtyOrRateChanged && nextPlannedAmount !== existing.planned_amount) {
        nextPlannedQty = null;
        nextPlannedRate = null;
      }
    } else if (qtyOrRateChanged && nextPlannedQty !== null && nextPlannedRate !== null) {
      const computed = money(nextPlannedQty)
        .mul(money(nextPlannedRate))
        .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      if (!computed.isFinite() || computed.isNegative() || computed.greaterThan(AMOUNT_MAX_DEC)) {
        throw new DomainError(
          'PROJECT_BUDGET_LINE_INVALID_AMOUNT',
          422,
          'Giá trị dự toán tính từ khối lượng x đơn giá vượt quá giới hạn cho phép',
        );
      }
      nextPlannedAmount = formatMoney4(computed);
    } else {
      nextPlannedAmount = existing.planned_amount;
    }
    const hadPriorRevision =
      existing.change_order_id !== null ||
      !money(existing.revised_amount).equals(money(existing.planned_amount));
    const nextRevisedAmount =
      input.revisedAmount !== undefined
        ? normalizeNonNegativeMoney4(input.revisedAmount, 'Giá trị dự toán điều chỉnh')
        : !hadPriorRevision && nextPlannedAmount !== existing.planned_amount
          ? nextPlannedAmount
          : existing.revised_amount;
    const nextMilestoneId =
      input.milestoneId !== undefined ? input.milestoneId : existing.milestone_id;
    const nextChangeOrderId =
      input.changeOrderId !== undefined ? input.changeOrderId : existing.change_order_id;
    const nextAlertThresholdPct = input.alertThresholdPct ?? existing.alert_threshold_pct;
    const nextSortOrder = input.sortOrder ?? existing.sort_order;
    const nextNote =
      input.note !== undefined ? (normalizeOptionalText(input.note) ?? null) : existing.note;

    let updated: RawBudgetLineRow;
    try {
      updated = (await ctx.trx
        .updateTable('ludy_projects.project_budget_line')
        .set({
          code: nextCode,
          name: nextName,
          category: nextCategory,
          unit: nextUnit,
          planned_quantity: nextPlannedQty,
          planned_unit_rate: nextPlannedRate,
          planned_amount: nextPlannedAmount,
          revised_amount: nextRevisedAmount,
          milestone_id: nextMilestoneId,
          change_order_id: nextChangeOrderId,
          alert_threshold_pct: nextAlertThresholdPct,
          status: nextStatus,
          sort_order: nextSortOrder,
          note: nextNote,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', existing.id)
        .returning(BUDGET_LINE_SELECT_COLUMNS)
        .executeTakeFirstOrThrow()) as RawBudgetLineRow;
    } catch (error) {
      if (pgCode(error) === '23505' && pgConstraint(error) === 'project_budget_line_active_code_uq') {
        throw new DomainError(
          'PROJECT_BUDGET_LINE_CODE_DUPLICATE',
          409,
          'Mã hạng mục dự toán này đã tồn tại trong dự án',
        );
      }
      throw error;
    }

    const profiles = updated.created_by ? await memberProfilesMap(ctx.trx, [updated.created_by]) : new Map();
    const line = hydrateBudgetLines([updated], profiles)[0]!;

    ctx.audit({
      projectId: project.id,
      budgetLineId: line.id,
      code: line.code,
      name: auditValue(PROJECT_BUDGET_LINE, 'name', line.name),
      category: line.category,
      plannedAmount: line.plannedAmount,
      revisedAmount: line.revisedAmount,
      status: line.status,
      note: auditValue(PROJECT_BUDGET_LINE, 'note', line.note),
    });
    await ctx.emit('projects.budget_line.updated', {
      projectId: project.id,
      budgetLineId: line.id,
      code: line.code,
      status: line.status,
      revisedAmount: line.revisedAmount,
    });

    return { line };
  },
});

export const projectBudgetLineDelete = defineCommand({
  name: 'projects.budget_line.delete',
  input: zProjectBudgetLineDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_budget_line', ['org_id', 'project_id', 'id']),
    tableWrite(TABLES, 'ludy_projects', 'project_expense', ['budget_line_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_material_issue', ['budget_line_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_work_order', ['budget_line_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_cash_advance', ['budget_line_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract', ['budget_line_id', 'updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_subcontract_cert', ['updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_material_receipt', ['budget_line_id', 'updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectBudgetLineDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_budget_line')
      .select(['id', 'code', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.budgetLineId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError(
        'PROJECT_BUDGET_LINE_NOT_FOUND',
        404,
        'Không tìm thấy hạng mục dự toán này trong dự án',
      );
    }
    if (existing.status === 'locked') {
      throw new DomainError(
        'PROJECT_BUDGET_LINE_LOCKED',
        409,
        'Hạng mục dự toán đã khóa nên không thể xóa; hãy mở khóa trước',
      );
    }

    await sql`
      WITH locked_subs AS MATERIALIZED (
        SELECT ps.id
        FROM ludy_projects.project_subcontract ps
        WHERE ps.org_id = ${ctx.orgId}::uuid
          AND ps.project_id = ${project.id}::uuid
          AND ps.budget_line_id = ${existing.id}::uuid
        ORDER BY ps.id ASC
        FOR UPDATE
      )
      UPDATE ludy_projects.project_subcontract ps
      SET updated_at = GREATEST(ps.updated_at + interval '1 millisecond', ${ctx.now}::timestamptz)
      FROM locked_subs
      WHERE ps.org_id = ${ctx.orgId}::uuid
        AND ps.project_id = ${project.id}::uuid
        AND ps.id = locked_subs.id`.execute(ctx.trx);

    await sql`
      WITH locked_certs AS MATERIALIZED (
        SELECT c.id
        FROM ludy_projects.project_subcontract_cert c
        JOIN ludy_projects.project_subcontract ps
          ON ps.org_id = c.org_id
         AND ps.project_id = c.project_id
         AND ps.id = c.subcontract_id
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.project_id = ${project.id}::uuid
          AND ps.budget_line_id = ${existing.id}::uuid
          AND c.status IN ('draft', 'submitted')
        ORDER BY c.id ASC
        FOR UPDATE OF c
      )
      UPDATE ludy_projects.project_subcontract_cert c
      SET updated_at = GREATEST(c.updated_at + interval '1 millisecond', ${ctx.now}::timestamptz)
      FROM locked_certs
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.project_id = ${project.id}::uuid
        AND c.id = locked_certs.id`.execute(ctx.trx);

    await sql`
      WITH locked_receipts AS MATERIALIZED (
        SELECT r.id
        FROM ludy_projects.project_material_receipt r
        WHERE r.org_id = ${ctx.orgId}::uuid
          AND r.project_id = ${project.id}::uuid
          AND r.budget_line_id = ${existing.id}::uuid
          AND r.status IN ('draft', 'submitted')
        ORDER BY r.id ASC
        FOR UPDATE
      )
      UPDATE ludy_projects.project_material_receipt r
      SET updated_at = GREATEST(r.updated_at + interval '1 millisecond', ${ctx.now}::timestamptz)
      FROM locked_receipts
      WHERE r.org_id = ${ctx.orgId}::uuid
        AND r.project_id = ${project.id}::uuid
        AND r.id = locked_receipts.id`.execute(ctx.trx);

    await ctx.trx
      .deleteFrom('ludy_projects.project_budget_line')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      projectId: project.id,
      budgetLineId: existing.id,
      code: existing.code,
    });
    await ctx.emit('projects.budget_line.deleted', {
      projectId: project.id,
      budgetLineId: existing.id,
      code: existing.code,
    });

    return {
      deleted: true,
      budgetLineId: existing.id,
      projectId: project.id,
    };
  },
});

export const projectBudgetLineBulkUpsert = defineCommand({
  name: 'projects.budget_line.bulk_upsert',
  input: zProjectBudgetLineBulkUpsertInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_budget_line', [
      'org_id',
      'project_id',
      'code',
      'name',
      'category',
      'unit',
      'planned_quantity',
      'planned_unit_rate',
      'planned_amount',
      'revised_amount',
      'currency',
      'milestone_id',
      'source_kind',
      'alert_threshold_pct',
      'status',
      'sort_order',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectBudgetLineBulkUpsertResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    if (
      input.expectedCurrency !== undefined &&
      input.expectedCurrency !== project.budget_currency
    ) {
      throw new DomainError(
        'PROJECT_BUDGET_LINE_CURRENCY_MISMATCH',
        409,
        `Tiền tệ dự án đã đổi sang ${project.budget_currency}, khác với đề xuất ${input.expectedCurrency}. Hãy chạy lại đề xuất trước khi lưu`,
      );
    }

    const onConflict = input.onConflict ?? 'update';

    const seenLowerCodes = new Set<string>();
    const milestoneIdsToCheck = new Set<string>();
    const normalizedItems = input.items.map((item) => {
      const code = item.code.trim();
      const lower = code.toLowerCase();
      if (seenLowerCodes.has(lower)) {
        throw new DomainError(
          'PROJECT_BUDGET_LINE_DUPLICATE_CODE_IN_BATCH',
          422,
          `Mã hạng mục dự toán "${code}" bị trùng lặp trong cùng lô cập nhật`,
        );
      }
      seenLowerCodes.add(lower);
      if (item.milestoneId) milestoneIdsToCheck.add(item.milestoneId);
      const amounts = resolveBudgetLineAmounts(item);
      return {
        code,
        lower,
        name: item.name.trim(),
        category: item.category,
        hasUnit: item.unit !== undefined,
        unit: normalizeOptionalText(item.unit) ?? null,
        hasPlannedQuantity: item.plannedQuantity !== undefined,
        plannedQuantity: amounts.plannedQuantity,
        hasPlannedUnitRate: item.plannedUnitRate !== undefined,
        plannedUnitRate: amounts.plannedUnitRate,
        plannedAmount: amounts.plannedAmount,
        hasRevisedAmount: item.revisedAmount !== undefined,
        revisedAmount: amounts.revisedAmount,
        milestoneId: item.milestoneId,
        sourceKind: (item.sourceKind ?? 'manual') as ProjectBudgetLineSourceKindContract,
        hasAlertThresholdPct: item.alertThresholdPct !== undefined,
        alertThresholdPct: item.alertThresholdPct ?? PROJECT_BUDGET_LINE_ALERT_THRESHOLD_DEFAULT,
        sortOrder: item.sortOrder,
        hasNote: item.note !== undefined,
        note: normalizeOptionalText(item.note) ?? null,
      };
    });

    const existingRows = (await ctx.trx
      .selectFrom('ludy_projects.project_budget_line')
      .select(BUDGET_LINE_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('status', '!=', 'archived')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute()) as RawBudgetLineRow[];

    if (milestoneIdsToCheck.size > 0) {
      const requestedMilestoneIds = [...milestoneIdsToCheck];
      const foundMilestones = await ctx.trx
        .selectFrom('ludy_projects.project_milestone')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', 'in', requestedMilestoneIds)
        .forShare()
        .execute();
      if (foundMilestones.length !== requestedMilestoneIds.length) {
        throw new DomainError(
          'PROJECT_MILESTONE_NOT_FOUND',
          404,
          'Một hoặc nhiều cột mốc được chọn không thuộc dự án này',
        );
      }
    }

    const existingByLowerCode = new Map<string, RawBudgetLineRow>();
    let maxSortOrder = -1;
    for (const row of existingRows) {
      existingByLowerCode.set(row.code.trim().toLowerCase(), row);
      if (row.sort_order > maxSortOrder) maxSortOrder = row.sort_order;
    }

    let pendingCreateCount = 0;
    const skippedCodes: string[] = [];
    for (const item of normalizedItems) {
      const match = existingByLowerCode.get(item.lower);
      if (match) {
        if (onConflict === 'skip') {
          skippedCodes.push(item.code);
          continue;
        }
        if (onConflict === 'error') {
          throw new DomainError(
            'PROJECT_BUDGET_LINE_CODE_DUPLICATE',
            409,
            `Hạng mục dự toán "${match.code}" đã tồn tại trong dự án`,
          );
        }
        if (match.status === 'locked') {
          throw new DomainError(
            'PROJECT_BUDGET_LINE_LOCKED',
            409,
            `Hạng mục dự toán "${match.code}" đang bị khóa nên không thể cập nhật hàng loạt`,
          );
        }
      } else {
        pendingCreateCount += 1;
      }
    }

    if (existingRows.length + pendingCreateCount > PROJECT_BUDGET_LINES_ACTIVE_MAX) {
      throw new DomainError(
        'PROJECT_BUDGET_LINES_MAX',
        422,
        `Mỗi dự án chỉ hỗ trợ tối đa ${PROJECT_BUDGET_LINES_ACTIVE_MAX} hạng mục dự toán đang hoạt động`,
      );
    }

    let createdCount = 0;
    let updatedCount = 0;
    const toInsert: Array<{
      org_id: string;
      project_id: string;
      code: string;
      name: string;
      category: ProjectBudgetLineCategoryContract;
      unit: string | null;
      planned_quantity: string | null;
      planned_unit_rate: string | null;
      planned_amount: string;
      revised_amount: string;
      currency: ProjectBudgetCurrency;
      milestone_id: string | null;
      source_kind: ProjectBudgetLineSourceKindContract;
      alert_threshold_pct: number;
      status: 'active';
      sort_order: number;
      note: string | null;
      created_by: string;
      created_at: Date;
      updated_at: Date;
    }> = [];

    for (const item of normalizedItems) {
      const match = existingByLowerCode.get(item.lower);
      if (match) {
        if (onConflict === 'skip') continue;
        const hadPriorRevision =
          match.change_order_id !== null ||
          !money(match.revised_amount).equals(money(match.planned_amount));
        const nextRevisedAmount = item.hasRevisedAmount
          ? item.revisedAmount
          : hadPriorRevision
            ? match.revised_amount
            : item.plannedAmount;
        const plannedAmountChanged = !money(item.plannedAmount).equals(money(match.planned_amount));
        const clearStaleQtyRate =
          plannedAmountChanged && (!item.hasPlannedQuantity || !item.hasPlannedUnitRate);
        await ctx.trx
          .updateTable('ludy_projects.project_budget_line')
          .set({
            code: item.code,
            name: item.name,
            category: item.category,
            unit: item.hasUnit ? item.unit : match.unit,
            planned_quantity: item.hasPlannedQuantity
              ? item.plannedQuantity
              : clearStaleQtyRate
                ? null
                : match.planned_quantity,
            planned_unit_rate: item.hasPlannedUnitRate
              ? item.plannedUnitRate
              : clearStaleQtyRate
                ? null
                : match.planned_unit_rate,
            planned_amount: item.plannedAmount,
            revised_amount: nextRevisedAmount,
            milestone_id: item.milestoneId !== undefined ? item.milestoneId : match.milestone_id,
            alert_threshold_pct: item.hasAlertThresholdPct
              ? item.alertThresholdPct
              : match.alert_threshold_pct,
            sort_order: item.sortOrder ?? match.sort_order,
            note: item.hasNote ? item.note : match.note,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', '=', match.id)
          .execute();
        updatedCount += 1;
      } else {
        maxSortOrder += 1;
        toInsert.push({
          org_id: ctx.orgId,
          project_id: project.id,
          code: item.code,
          name: item.name,
          category: item.category,
          unit: item.unit,
          planned_quantity: item.plannedQuantity,
          planned_unit_rate: item.plannedUnitRate,
          planned_amount: item.plannedAmount,
          revised_amount: item.revisedAmount,
          currency: project.budget_currency,
          milestone_id: item.milestoneId ?? null,
          source_kind: item.sourceKind,
          alert_threshold_pct: item.alertThresholdPct,
          status: 'active',
          sort_order: item.sortOrder ?? maxSortOrder,
          note: item.note,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        });
        createdCount += 1;
      }
    }

    if (toInsert.length > 0) {
      await ctx.trx.insertInto('ludy_projects.project_budget_line').values(toInsert).execute();
    }

    const finalRows = await fetchBudgetLineRowsForProject(ctx.trx, ctx.orgId, project.id, false);
    const creatorIds = [
      ...new Set(finalRows.map((r) => r.created_by).filter((id): id is string => id !== null)),
    ];
    const profiles = await memberProfilesMap(ctx.trx, creatorIds);
    const lines = hydrateBudgetLines(finalRows, profiles);

    ctx.audit({
      projectId: project.id,
      createdCount,
      updatedCount,
      skippedCount: skippedCodes.length,
      totalActiveCount: lines.length,
    });
    await ctx.emit('projects.budget_line.bulk_upserted', {
      projectId: project.id,
      createdCount,
      updatedCount,
      skippedCount: skippedCodes.length,
    });

    return {
      projectId: project.id,
      createdCount,
      updatedCount,
      skippedCodes,
      lines,
    };
  },
});

export const projectBudgetLineReorder = defineCommand({
  name: 'projects.budget_line.reorder',
  input: zProjectBudgetLineReorderInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_budget_line', ['sort_order', 'updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectBudgetLineReorderResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const uniqueIds = new Set(input.orderedIds);
    if (uniqueIds.size !== input.orderedIds.length) {
      throw new DomainError('VALIDATION', 422, 'Danh sách sắp xếp chứa mã hạng mục dự toán trùng lặp');
    }

    const existingRows = (await ctx.trx
      .selectFrom('ludy_projects.project_budget_line')
      .select(BUDGET_LINE_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('status', '!=', 'archived')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute()) as RawBudgetLineRow[];

    const existingById = new Map(existingRows.map((r) => [r.id, r]));
    for (const id of input.orderedIds) {
      if (!existingById.has(id)) {
        throw new DomainError(
          'PROJECT_BUDGET_LINE_NOT_FOUND',
          404,
          'Một hoặc nhiều hạng mục dự toán không tồn tại hoặc đã lưu trữ',
        );
      }
    }

    const remaining = existingRows
      .filter((r) => !uniqueIds.has(r.id))
      .sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
    const fullOrderIds = [...input.orderedIds, ...remaining.map((r) => r.id)];
    const fullOrders = fullOrderIds.map((_, idx) => idx);

    await sql`
      UPDATE ludy_projects.project_budget_line pbl
         SET sort_order = ord.sort_order,
             updated_at = ${ctx.now}
        FROM ROWS FROM (
          pg_catalog.unnest(${fullOrderIds}::uuid[]),
          pg_catalog.unnest(${fullOrders}::int[])
        ) AS ord(id, sort_order)
       WHERE pbl.org_id = ${ctx.orgId}::uuid
         AND pbl.project_id = ${project.id}::uuid
         AND pbl.id = ord.id`.execute(ctx.trx);

    const finalRows = await fetchBudgetLineRowsForProject(ctx.trx, ctx.orgId, project.id, false);
    const creatorIds = [
      ...new Set(finalRows.map((r) => r.created_by).filter((id): id is string => id !== null)),
    ];
    const profiles = await memberProfilesMap(ctx.trx, creatorIds);
    const lines = hydrateBudgetLines(finalRows, profiles);

    ctx.audit({
      projectId: project.id,
      reorderedCount: fullOrderIds.length,
    });

    return {
      projectId: project.id,
      reorderedCount: fullOrderIds.length,
      lines,
    };
  },
});

export const projectBudgetLineBatchAssign = defineCommand({
  name: 'projects.budget_line.batch_assign',
  input: zProjectBudgetLineBatchAssignInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_expense', ['budget_line_id', 'updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_material_issue', ['budget_line_id', 'updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_work_order', ['budget_line_id', 'updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_cash_advance', ['budget_line_id', 'updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectBudgetLineBatchAssignResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    if (input.budgetLineId !== null) {
      await assertActiveBudgetLineBelongsToProject(ctx.trx, ctx.orgId, project.id, input.budgetLineId);
    }

    const expenseIds = new Set<string>();
    const materialIds = new Set<string>();
    const workOrderIds = new Set<string>();
    const cashAdvanceIds = new Set<string>();

    for (const item of input.items) {
      switch (item.kind) {
        case 'expense':
          expenseIds.add(item.id);
          break;
        case 'material_issue':
          materialIds.add(item.id);
          break;
        case 'work_order':
          workOrderIds.add(item.id);
          break;
        case 'cash_advance':
          cashAdvanceIds.add(item.id);
          break;
      }
    }

    const updatedByKind = {
      expense: 0,
      material_issue: 0,
      work_order: 0,
      cash_advance: 0,
    };
    let skippedCount = 0;
    const onlyIfUnallocated = input.onlyIfUnallocated === true;

    const loadArchivedLineIdSet = async (
      rows: ReadonlyArray<{ budget_line_id: string | null }>,
    ): Promise<Set<string>> => {
      const refIds = [
        ...new Set(rows.map((r) => r.budget_line_id).filter((id): id is string => id !== null)),
      ].sort();
      if (refIds.length === 0) return new Set();
      const refLines = await ctx.trx
        .selectFrom('ludy_projects.project_budget_line')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', 'in', refIds)
        .orderBy('id', 'asc')
        .forShare()
        .execute();
      return new Set(refLines.filter((r) => r.status === 'archived').map((r) => r.id));
    };

    if (expenseIds.size > 0) {
      const ids = [...expenseIds].sort();
      if (onlyIfUnallocated) {
        const found = await ctx.trx
          .selectFrom('ludy_projects.project_expense')
          .select(['id', 'budget_line_id'])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', 'in', ids)
          .orderBy('id', 'asc')
          .forUpdate()
          .execute();
        if (found.length !== ids.length) {
          throw new DomainError(
            'PROJECT_EXPENSE_NOT_FOUND',
            404,
            'Một hoặc nhiều khoản chi phí không tồn tại trong dự án này',
          );
        }
        const archivedIds = await loadArchivedLineIdSet(found);
        const linkedReceiptRows = await ctx.trx
          .selectFrom('ludy_projects.project_material_receipt')
          .select('expense_id')
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('expense_id', 'in', ids)
          .execute();
        const linkedReceiptExpenseIds = new Set(
          linkedReceiptRows.map((r) => r.expense_id).filter((v): v is string => v !== null),
        );
        const eligibleIds = found
          .filter(
            (r) =>
              !linkedReceiptExpenseIds.has(r.id) &&
              (r.budget_line_id === null || archivedIds.has(r.budget_line_id)),
          )
          .map((r) => r.id);
        let updatedCountForKind = 0;
        if (eligibleIds.length > 0) {
          const archivedList = [...archivedIds];
          const updated = await ctx.trx
            .updateTable('ludy_projects.project_expense')
            .set({ budget_line_id: input.budgetLineId, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .where('id', 'in', eligibleIds)
            .where((eb) =>
              archivedList.length > 0
                ? eb.or([
                    eb('budget_line_id', 'is', null),
                    eb('budget_line_id', 'in', archivedList),
                  ])
                : eb('budget_line_id', 'is', null),
            )
            .returning('id')
            .execute();
          updatedCountForKind = updated.length;
        }
        updatedByKind.expense = updatedCountForKind;
        skippedCount += found.length - updatedCountForKind;
      } else {
        const linkedReceipt = await ctx.trx
          .selectFrom('ludy_projects.project_material_receipt')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('expense_id', 'in', ids)
          .limit(1)
          .executeTakeFirst();
        if (linkedReceipt) {
          throw new DomainError(
            'PROJECT_EXPENSE_LINKED_MATERIAL_RECEIPT',
            409,
            'Khoản chi phí được tạo từ phiếu nhập vật tư công trường đã phê duyệt nên không thể gán lại hạng mục dự toán',
          );
        }
        const updated = await ctx.trx
          .updateTable('ludy_projects.project_expense')
          .set({ budget_line_id: input.budgetLineId, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', 'in', ids)
          .returning('id')
          .execute();
        if (updated.length !== ids.length) {
          throw new DomainError(
            'PROJECT_EXPENSE_NOT_FOUND',
            404,
            'Một hoặc nhiều khoản chi phí không tồn tại trong dự án này',
          );
        }
        updatedByKind.expense = updated.length;
      }
    }

    if (materialIds.size > 0) {
      const ids = [...materialIds].sort();
      if (onlyIfUnallocated) {
        const found = await ctx.trx
          .selectFrom('ludy_projects.project_material_issue')
          .select(['id', 'budget_line_id'])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', 'in', ids)
          .orderBy('id', 'asc')
          .forUpdate()
          .execute();
        if (found.length !== ids.length) {
          throw new DomainError(
            'PROJECT_MATERIAL_NOT_FOUND',
            404,
            'Một hoặc nhiều phiếu xuất vật tư không tồn tại trong dự án này',
          );
        }
        const archivedIds = await loadArchivedLineIdSet(found);
        const eligibleIds = found
          .filter((r) => r.budget_line_id === null || archivedIds.has(r.budget_line_id))
          .map((r) => r.id);
        let updatedCountForKind = 0;
        if (eligibleIds.length > 0) {
          const archivedList = [...archivedIds];
          const updated = await ctx.trx
            .updateTable('ludy_projects.project_material_issue')
            .set({ budget_line_id: input.budgetLineId, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .where('id', 'in', eligibleIds)
            .where((eb) =>
              archivedList.length > 0
                ? eb.or([
                    eb('budget_line_id', 'is', null),
                    eb('budget_line_id', 'in', archivedList),
                  ])
                : eb('budget_line_id', 'is', null),
            )
            .returning('id')
            .execute();
          updatedCountForKind = updated.length;
        }
        updatedByKind.material_issue = updatedCountForKind;
        skippedCount += found.length - updatedCountForKind;
      } else {
        const updated = await ctx.trx
          .updateTable('ludy_projects.project_material_issue')
          .set({ budget_line_id: input.budgetLineId, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', 'in', ids)
          .returning('id')
          .execute();
        if (updated.length !== ids.length) {
          throw new DomainError(
            'PROJECT_MATERIAL_NOT_FOUND',
            404,
            'Một hoặc nhiều phiếu xuất vật tư không tồn tại trong dự án này',
          );
        }
        updatedByKind.material_issue = updated.length;
      }
    }

    if (workOrderIds.size > 0) {
      const ids = [...workOrderIds].sort();
      if (onlyIfUnallocated) {
        const found = await ctx.trx
          .selectFrom('ludy_projects.project_work_order')
          .select(['id', 'budget_line_id'])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', 'in', ids)
          .orderBy('id', 'asc')
          .forUpdate()
          .execute();
        if (found.length !== ids.length) {
          throw new DomainError(
            'PROJECT_WORK_ORDER_NOT_FOUND',
            404,
            'Một hoặc nhiều lệnh giao việc không tồn tại trong dự án này',
          );
        }
        const archivedIds = await loadArchivedLineIdSet(found);
        const eligibleIds = found
          .filter((r) => r.budget_line_id === null || archivedIds.has(r.budget_line_id))
          .map((r) => r.id);
        let updatedCountForKind = 0;
        if (eligibleIds.length > 0) {
          const archivedList = [...archivedIds];
          const updated = await ctx.trx
            .updateTable('ludy_projects.project_work_order')
            .set({ budget_line_id: input.budgetLineId, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .where('id', 'in', eligibleIds)
            .where((eb) =>
              archivedList.length > 0
                ? eb.or([
                    eb('budget_line_id', 'is', null),
                    eb('budget_line_id', 'in', archivedList),
                  ])
                : eb('budget_line_id', 'is', null),
            )
            .returning('id')
            .execute();
          updatedCountForKind = updated.length;
        }
        updatedByKind.work_order = updatedCountForKind;
        skippedCount += found.length - updatedCountForKind;
      } else {
        const updated = await ctx.trx
          .updateTable('ludy_projects.project_work_order')
          .set({ budget_line_id: input.budgetLineId, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', 'in', ids)
          .returning('id')
          .execute();
        if (updated.length !== ids.length) {
          throw new DomainError(
            'PROJECT_WORK_ORDER_NOT_FOUND',
            404,
            'Một hoặc nhiều lệnh giao việc không tồn tại trong dự án này',
          );
        }
        updatedByKind.work_order = updated.length;
      }
    }

    if (cashAdvanceIds.size > 0) {
      const ids = [...cashAdvanceIds].sort();
      if (onlyIfUnallocated) {
        const found = await ctx.trx
          .selectFrom('ludy_projects.project_cash_advance')
          .select(['id', 'budget_line_id'])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', 'in', ids)
          .orderBy('id', 'asc')
          .forUpdate()
          .execute();
        if (found.length !== ids.length) {
          throw new DomainError(
            'PROJECT_CASH_ADVANCE_NOT_FOUND',
            404,
            'Một hoặc nhiều khoản tạm ứng không tồn tại trong dự án này',
          );
        }
        const archivedIds = await loadArchivedLineIdSet(found);
        const eligibleIds = found
          .filter((r) => r.budget_line_id === null || archivedIds.has(r.budget_line_id))
          .map((r) => r.id);
        let updatedCountForKind = 0;
        if (eligibleIds.length > 0) {
          const archivedList = [...archivedIds];
          const updated = await ctx.trx
            .updateTable('ludy_projects.project_cash_advance')
            .set({ budget_line_id: input.budgetLineId, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .where('id', 'in', eligibleIds)
            .where((eb) =>
              archivedList.length > 0
                ? eb.or([
                    eb('budget_line_id', 'is', null),
                    eb('budget_line_id', 'in', archivedList),
                  ])
                : eb('budget_line_id', 'is', null),
            )
            .returning('id')
            .execute();
          updatedCountForKind = updated.length;
        }
        updatedByKind.cash_advance = updatedCountForKind;
        skippedCount += found.length - updatedCountForKind;
      } else {
        const updated = await ctx.trx
          .updateTable('ludy_projects.project_cash_advance')
          .set({ budget_line_id: input.budgetLineId, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', 'in', ids)
          .returning('id')
          .execute();
        if (updated.length !== ids.length) {
          throw new DomainError(
            'PROJECT_CASH_ADVANCE_NOT_FOUND',
            404,
            'Một hoặc nhiều khoản tạm ứng không tồn tại trong dự án này',
          );
        }
        updatedByKind.cash_advance = updated.length;
      }
    }

    const updatedCount =
      updatedByKind.expense +
      updatedByKind.material_issue +
      updatedByKind.work_order +
      updatedByKind.cash_advance;

    ctx.audit({
      projectId: project.id,
      budgetLineId: input.budgetLineId,
      updatedCount,
      skippedCount,
      updatedByKind,
    });
    await ctx.emit('projects.budget_line.batch_assigned', {
      projectId: project.id,
      budgetLineId: input.budgetLineId,
      updatedCount,
      skippedCount,
    });

    return {
      projectId: project.id,
      budgetLineId: input.budgetLineId,
      updatedCount,
      skippedCount,
      updatedByKind,
    };
  },
});

export const projectBudgetLineQueries = [
  projectBudgetLineList,
  projectBudgetLineVarianceSummary,
] as const;

export const projectBudgetLineCommands = [
  projectBudgetLineCreate,
  projectBudgetLineUpdate,
  projectBudgetLineDelete,
  projectBudgetLineBulkUpsert,
  projectBudgetLineReorder,
  projectBudgetLineBatchAssign,
] as const;
