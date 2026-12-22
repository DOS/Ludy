// SPDX-License-Identifier: AGPL-3.0-only
// Cross-Project Profitability, Client Margin & Team Utilization Engine (Wave 34B Slice 1, Refs #10621).
// Runs strictly under caller RLS (org_id + #2604 private-project isolation + LE task visibility EXISTS)
// with bounded batched SQL (max 5 SQL for profitability; max 4 SQL + 1 optional HR availability query
// for utilization), zero cross-schema SQL, strict manager-only financial redaction, and decimal.js math.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  DEFAULT_TIME_ZONE,
  PROJECT_LIST_LIMIT,
  PROJECT_PORTFOLIO_MARGIN_AUDIT_CURRENCIES_MAX,
  PROJECT_PORTFOLIO_MARGIN_AUDIT_LOW_RATE_MAX,
  PROJECT_PORTFOLIO_MARGIN_AUDIT_RETAINERS_MAX,
  PROJECT_PORTFOLIO_MARGIN_AUDIT_UTIL_HOTSPOTS_MAX,
  PROJECT_PORTFOLIO_MARGIN_AUDIT_WIP_MAX,
  PROJECT_PORTFOLIO_UTILIZATION_BUCKET_LIMIT,
  PROJECT_PORTFOLIO_UTILIZATION_MAX_DAYS,
  PROJECT_PORTFOLIO_UTILIZATION_MEMBER_LIMIT,
  PROJECT_WORKLOAD_DEFAULT_WEEKLY_MINUTES,
  vietnamToday,
  zProjectPortfolioMarginAuditInputsQueryInput,
  zProjectPortfolioProfitabilityInput,
  zProjectPortfolioUtilizationInput,
  zonedInstant,
  type HrWorkloadApprovedLeave,
  type ProjectBillingMode,
  type ProjectBudgetCurrency,
  type ProjectMarginStatus,
  type ProjectPortfolioMarginAuditCounts,
  type ProjectPortfolioMarginAuditCurrencyTotal,
  type ProjectPortfolioMarginAuditLowRateClient,
  type ProjectPortfolioMarginAuditOverServicedRetainer,
  type ProjectPortfolioMarginAuditUnbilledWipDrain,
  type ProjectPortfolioMarginAuditUtilizationHotspot,
  type ProjectPortfolioProfitabilityInput,
  type ProjectPortfolioProfitabilityResult,
  type ProjectPortfolioUtilizationResult,
  type ProjectPortfolioUtilizationScope,
  type ProjectStatus,
  type ProjectVisibility,
  type ProjectWorkloadHoliday,
  type ProjectWorkloadHrSyncStatus,
} from '@ludy/kernel-contract';
import {
  Decimal,
  computePortfolioProfitability,
  computePortfolioUtilization,
  money,
  type ProjectProfitabilityProjectInput,
  type ProjectUtilizationMemberInput,
} from '@ludy/l10n-vn';
import { defineQuery, type QueryContext, type QueryDef } from '@ludy/kernel-runtime';
import { addLocalDays } from './recurring.ts';
import {
  READERS,
  canManageProject,
  memberProfilesMap,
  ownerDisplayName,
  projectNotFound,
  userOf,
} from './shared.ts';
import { fetchHrWorkloadAvailability, listVietnamHolidaysInWindow } from './workload.ts';

const DEFAULT_ACTIVE_STATUSES: readonly ProjectStatus[] = ['active', 'on_hold', 'done'];
const DEFAULT_UTILIZATION_LOOKBACK_DAYS = 29; // inclusive 30-day window

const CANONICAL_PROJECT_CURRENCY_SQL = sql`CASE WHEN p.billing_mode = 'retainer' AND p.retainer_fee_amount IS NOT NULL THEN COALESCE(p.retainer_fee_currency, p.budget_currency, 'VND') ELSE COALESCE(p.budget_currency, p.retainer_fee_currency, 'VND') END`;

function escapeLikePattern(value: string): string {
  return value.replace(/[!%_]/g, (ch) => `!${ch}`);
}

interface RawProfitabilityProjectRow {
  id: string;
  name: string;
  status: string;
  visibility: string;
  owner_user_id: string | null;
  client_party_id: string | null;
  client_party_name: string | null;
  billing_mode: string | null;
  budget_amount: string | null;
  budget_currency: string | null;
  retainer_hours_cap: string | null;
  retainer_fee_amount: string | null;
  retainer_fee_currency: string | null;
}

interface RawProfitabilityTimeAggRow {
  project_id: string;
  total_logged_minutes: number;
  billable_logged_minutes: number;
  non_billable_logged_minutes: number;
  billed_time_amount: string;
  unbilled_time_amount: string;
  labor_cost_amount: string;
}

interface RawProfitabilityExpenseAggRow {
  project_id: string;
  direct_expense_amount: string;
  billed_expense_amount: string;
  unbilled_expense_amount: string;
}

interface RawProfitabilityMaterialAggRow {
  project_id: string;
  material_cost_amount: string;
}

interface RawProfitabilityMilestoneAggRow {
  project_id: string;
  has_billable_milestones: boolean;
  billed_milestones_amount: string;
  unbilled_milestones_amount: string;
}

/**
 * Shared loader for `projects.portfolio.profitability` and downstream Wave 34B Slice 3 advisors
 * so every surface reuses the exact same caller-RLS batched SQL and decimal.js profitability math.
 * Runs at most 5 SQL queries regardless of project count.
 */
export async function loadPortfolioProfitabilityData(
  ctx: QueryContext,
  input: ProjectPortfolioProfitabilityInput,
  asOfDate: string,
): Promise<ProjectPortfolioProfitabilityResult> {
  const userId = userOf(ctx.actor);
  const fromOn = input.fromOn ?? null;
  const toOn = input.toOn ?? null;

  const empty = (canViewFinancials: boolean): ProjectPortfolioProfitabilityResult => ({
    asOfDate,
    fromOn,
    toOn,
    canViewFinancials,
    totalsByCurrency: [],
    clients: [],
    projects: [],
    truncated: false,
  });

  if (ctx.role === null || ctx.role === 'viewer') {
    return empty(false);
  }

  const isOrgManager = ctx.role === 'owner' || ctx.role === 'admin';

  const checkMemberOwnsAnyProject = async (): Promise<boolean> => {
    if (isOrgManager) return true;
    const { rows } = await sql<{ found: number }>`
      SELECT 1 AS found
        FROM ludy_projects.project p
       WHERE p.org_id = ${ctx.orgId}::uuid
         AND NOT p.is_template
         AND p.owner_user_id = ${userId}::uuid
       LIMIT 1`.execute(ctx.trx);
    return rows.length > 0;
  };

  if (input.status !== undefined && input.status.length === 0) {
    return empty(await checkMemberOwnsAnyProject());
  }

  // Query 1: caller-RLS manageable projects + client party name (bounded to PROJECT_LIST_LIMIT + 1).
  const roleOwnerFilter = isOrgManager ? sql`TRUE` : sql`p.owner_user_id = ${userId}::uuid`;
  const statusFilter =
    input.status !== undefined
      ? sql`p.status = ANY(${input.status}::text[])`
      : input.includeArchived === true
        ? sql`TRUE`
        : sql`p.status = ANY(${[...DEFAULT_ACTIVE_STATUSES]}::text[])`;
  const billingModeFilter =
    input.billingMode !== undefined ? sql`p.billing_mode = ${input.billingMode}` : sql`TRUE`;
  const currencyFilter =
    input.currency !== undefined
      ? sql`${CANONICAL_PROJECT_CURRENCY_SQL} = ${input.currency}`
      : sql`TRUE`;
  const clientFilter =
    input.clientPartyId !== undefined ? sql`p.client_party_id = ${input.clientPartyId}::uuid` : sql`TRUE`;
  const ownerFilter =
    input.ownerUserId !== undefined ? sql`p.owner_user_id = ${input.ownerUserId}::uuid` : sql`TRUE`;
  const searchFilter =
    input.search !== undefined
      ? sql`p.name ILIKE ${`%${escapeLikePattern(input.search)}%`} ESCAPE '!'`
      : sql`TRUE`;

  const { rows: rawProjectRows } = await sql<RawProfitabilityProjectRow>`
    SELECT
      p.id,
      p.name,
      p.status,
      p.visibility,
      p.owner_user_id,
      p.client_party_id,
      party.name AS client_party_name,
      p.billing_mode,
      p.budget_amount::text AS budget_amount,
      p.budget_currency,
      p.retainer_hours_cap::text AS retainer_hours_cap,
      p.retainer_fee_amount::text AS retainer_fee_amount,
      p.retainer_fee_currency
    FROM ludy_projects.project p
    LEFT JOIN ludy_kernel.party party
      ON party.org_id = p.org_id
     AND party.id = p.client_party_id
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND NOT p.is_template
      AND ${roleOwnerFilter}
      AND ${statusFilter}
      AND ${billingModeFilter}
      AND ${currencyFilter}
      AND ${clientFilter}
      AND ${ownerFilter}
      AND ${searchFilter}
    ORDER BY p.updated_at DESC, p.id DESC
    LIMIT ${PROJECT_LIST_LIMIT + 1}`.execute(ctx.trx);

  // Defense-in-depth RBAC gate via canManageProject.
  const manageableRows = rawProjectRows.filter((row) =>
    canManageProject(ctx.role, userId, row.owner_user_id),
  );
  const truncated = manageableRows.length > PROJECT_LIST_LIMIT;
  const page = truncated ? manageableRows.slice(0, PROJECT_LIST_LIMIT) : manageableRows;

  if (page.length === 0) {
    return empty(await checkMemberOwnsAnyProject());
  }

  const projectIds = page.map((r) => r.id);
  const ownerIds = [...new Set(page.map((r) => r.owner_user_id).filter((id): id is string => id !== null))];

  const hasWindow = fromOn !== null && toOn !== null;
  const windowStartInstant = hasWindow ? new Date(zonedInstant(DEFAULT_TIME_ZONE, fromOn, 0)) : null;
  const windowEndExclusiveInstant = hasWindow
    ? new Date(zonedInstant(DEFAULT_TIME_ZONE, addLocalDays(toOn, 1), 0))
    : null;

  const timeWindowFilter =
    windowStartInstant !== null && windowEndExclusiveInstant !== null
      ? sql`te.started_at >= ${windowStartInstant} AND te.started_at < ${windowEndExclusiveInstant}`
      : sql`TRUE`;
  const expenseWindowFilter = hasWindow
    ? sql`pe.incurred_on >= ${fromOn}::date AND pe.incurred_on <= ${toOn}::date`
    : sql`TRUE`;
  const materialWindowFilter = hasWindow
    ? sql`pmi.issued_on >= ${fromOn}::date AND pmi.issued_on <= ${toOn}::date`
    : sql`TRUE`;
  const milestoneBilledWindowFilter = hasWindow
    ? sql`COALESCE((pm.billed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, pm.billing_due_on, pm.target_on, (pm.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) BETWEEN ${fromOn}::date AND ${toOn}::date`
    : sql`TRUE`;
  const milestoneUnbilledWindowFilter = hasWindow
    ? sql`COALESCE(pm.billing_due_on, pm.target_on, (pm.accepted_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, (pm.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) BETWEEN ${fromOn}::date AND ${toOn}::date`
    : sql`TRUE`;

  // Batched parallel reads (zero N+1 regardless of project count).
  const [timeRes, expenseRes, materialRes, milestoneRes, profiles] = await Promise.all([
    // Query 2: batched completed time entries with LE task visibility EXISTS check.
    sql<RawProfitabilityTimeAggRow>`
      SELECT
        te.project_id,
        COALESCE(pg_catalog.sum(te.duration_minutes), 0)::int AS total_logged_minutes,
        COALESCE(pg_catalog.sum(CASE WHEN te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS billable_logged_minutes,
        COALESCE(pg_catalog.sum(CASE WHEN NOT te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS non_billable_logged_minutes,
        COALESCE(
          pg_catalog.sum(
            CASE
              WHEN te.billable
               AND te.hourly_rate IS NOT NULL
               AND te.billed_at IS NOT NULL
               AND p.budget_currency = ${CANONICAL_PROJECT_CURRENCY_SQL}
              THEN pg_catalog.round((te.duration_minutes::numeric * te.hourly_rate) / 60, 4)
              ELSE 0
            END
          ),
          0
        )::text AS billed_time_amount,
        COALESCE(
          pg_catalog.sum(
            CASE
              WHEN te.billable
               AND te.hourly_rate IS NOT NULL
               AND te.billed_at IS NULL
               AND p.budget_currency = ${CANONICAL_PROJECT_CURRENCY_SQL}
              THEN pg_catalog.round((te.duration_minutes::numeric * te.hourly_rate) / 60, 4)
              ELSE 0
            END
          ),
          0
        )::text AS unbilled_time_amount,
        COALESCE(
          pg_catalog.sum(
            CASE
              WHEN p.budget_currency = ${CANONICAL_PROJECT_CURRENCY_SQL}
              THEN pg_catalog.round(
                (te.duration_minutes::numeric * COALESCE(te.cost_rate, p.default_hourly_cost_rate, 0)) / 60,
                4
              )
              ELSE 0
            END
          ),
          0
        )::text AS labor_cost_amount
      FROM ludy_projects.time_entry te
      JOIN ludy_projects.project p
        ON p.org_id = te.org_id
       AND p.id = te.project_id
      WHERE te.org_id = ${ctx.orgId}::uuid
        AND te.project_id = ANY(${projectIds}::uuid[])
        AND te.ended_at IS NOT NULL
        AND te.duration_minutes IS NOT NULL
        AND te.duration_minutes > 0
        AND ${timeWindowFilter}
        AND (
          te.task_id IS NULL
          OR EXISTS (
            SELECT 1
            FROM ludy_kernel.task t
            WHERE t.org_id = te.org_id
              AND t.id = te.task_id
          )
        )
      GROUP BY te.project_id`.execute(ctx.trx),
    // Query 3: batched project expenses matching canonical project currency.
    sql<RawProfitabilityExpenseAggRow>`
      SELECT
        pe.project_id,
        COALESCE(pg_catalog.sum(pe.amount), 0)::text AS direct_expense_amount,
        COALESCE(
          pg_catalog.sum(CASE WHEN pe.billable AND pe.billed_at IS NOT NULL THEN pe.amount ELSE 0 END),
          0
        )::text AS billed_expense_amount,
        COALESCE(
          pg_catalog.sum(CASE WHEN pe.billable AND pe.billed_at IS NULL THEN pe.amount ELSE 0 END),
          0
        )::text AS unbilled_expense_amount
      FROM ludy_projects.project_expense pe
      JOIN ludy_projects.project p
        ON p.org_id = pe.org_id
       AND p.id = pe.project_id
       AND pe.currency = ${CANONICAL_PROJECT_CURRENCY_SQL}
      WHERE pe.org_id = ${ctx.orgId}::uuid
        AND pe.project_id = ANY(${projectIds}::uuid[])
        AND ${expenseWindowFilter}
      GROUP BY pe.project_id`.execute(ctx.trx),
    // Batched net material consumption matching canonical project currency.
    // When a date window is specified (#11606 Item 4), net only returns recorded on or before toOn
    // and include issues voided strictly after toOn so closed historical periods stay invariant.
    hasWindow && toOn !== null
      ? sql<RawProfitabilityMaterialAggRow>`
          SELECT
            pmi.project_id,
            COALESCE(
              pg_catalog.sum(
                pg_catalog.round(
                  GREATEST(0::numeric, pmi.quantity - COALESCE(ret.returned_qty, 0::numeric)) * pmi.unit_cost,
                  4
                )
              ),
              0
            )::text AS material_cost_amount
          FROM ludy_projects.project_material_issue pmi
          JOIN ludy_projects.project p
            ON p.org_id = pmi.org_id
           AND p.id = pmi.project_id
           AND pmi.currency = ${CANONICAL_PROJECT_CURRENCY_SQL}
          LEFT JOIN (
            SELECT
              pmr.org_id,
              pmr.project_id,
              pmr.issue_id,
              COALESCE(pg_catalog.sum(pmr.quantity), 0)::numeric AS returned_qty
            FROM ludy_projects.project_material_return pmr
            WHERE pmr.org_id = ${ctx.orgId}::uuid
              AND pmr.project_id = ANY(${projectIds}::uuid[])
              AND pmr.returned_on <= ${toOn}::date
            GROUP BY pmr.org_id, pmr.project_id, pmr.issue_id
          ) ret
            ON ret.org_id = pmi.org_id
           AND ret.project_id = pmi.project_id
           AND ret.issue_id = pmi.id
          WHERE pmi.org_id = ${ctx.orgId}::uuid
            AND pmi.project_id = ANY(${projectIds}::uuid[])
            AND ${materialWindowFilter}
            AND (
              pmi.status <> 'voided'
              OR EXISTS (
                SELECT 1
                FROM ludy_projects.project_material_return pmr_v
                WHERE pmr_v.org_id = pmi.org_id
                  AND pmr_v.project_id = pmi.project_id
                  AND pmr_v.issue_id = pmi.id
                  AND pmr_v.return_kind = 'void'
                  AND pmr_v.returned_on > ${toOn}::date
              )
            )
          GROUP BY pmi.project_id`.execute(ctx.trx)
      : sql<RawProfitabilityMaterialAggRow>`
          SELECT
            pmi.project_id,
            COALESCE(
              pg_catalog.sum(
                pg_catalog.round(GREATEST(0::numeric, pmi.quantity - pmi.returned_quantity) * pmi.unit_cost, 4)
              ),
              0
            )::text AS material_cost_amount
          FROM ludy_projects.project_material_issue pmi
          JOIN ludy_projects.project p
            ON p.org_id = pmi.org_id
           AND p.id = pmi.project_id
           AND pmi.currency = ${CANONICAL_PROJECT_CURRENCY_SQL}
          WHERE pmi.org_id = ${ctx.orgId}::uuid
            AND pmi.project_id = ANY(${projectIds}::uuid[])
            AND pmi.status <> 'voided'
          GROUP BY pmi.project_id`.execute(ctx.trx),
    // Query 4: batched billable milestones matching canonical project currency.
    // Retain already-billed/collected milestones even after archival so historical revenue is never lost.
    sql<RawProfitabilityMilestoneAggRow>`
      SELECT
        pm.project_id,
        COALESCE(
          pg_catalog.bool_or(
            pm.status <> 'archived'
            OR pm.billing_status IN ('invoiced', 'partially_collected', 'collected')
          ),
          false
        ) AS has_billable_milestones,
        COALESCE(
          pg_catalog.sum(
            CASE
              WHEN pm.billing_status IN ('invoiced', 'partially_collected', 'collected')
               AND ${milestoneBilledWindowFilter}
              THEN COALESCE(pm.billed_amount, pm.billable_amount)
              ELSE 0
            END
          ),
          0
        )::text AS billed_milestones_amount,
        COALESCE(
          pg_catalog.sum(
            CASE
              WHEN pm.status <> 'archived'
               AND pm.billing_status IN ('ready_for_acceptance', 'acceptance_sent', 'accepted', 'invoice_proposed')
               AND ${milestoneUnbilledWindowFilter}
              THEN pm.billable_amount
              ELSE 0
            END
          ),
          0
        )::text AS unbilled_milestones_amount
      FROM ludy_projects.project_milestone pm
      JOIN ludy_projects.project p
        ON p.org_id = pm.org_id
       AND p.id = pm.project_id
       AND pm.billing_currency = ${CANONICAL_PROJECT_CURRENCY_SQL}
      WHERE pm.org_id = ${ctx.orgId}::uuid
        AND pm.project_id = ANY(${projectIds}::uuid[])
        AND pm.billable_amount IS NOT NULL
        AND pm.billable_amount > 0
      GROUP BY pm.project_id`.execute(ctx.trx),
    // Query 5: project owner display names.
    memberProfilesMap(ctx.trx, ownerIds),
  ]);

  const timeByProject = new Map(timeRes.rows.map((r) => [r.project_id, r]));
  const expenseByProject = new Map(expenseRes.rows.map((r) => [r.project_id, r]));
  const materialByProject = new Map(materialRes.rows.map((r) => [r.project_id, r]));
  const milestoneByProject = new Map(milestoneRes.rows.map((r) => [r.project_id, r]));

  const calcInputs: ProjectProfitabilityProjectInput[] = page.map((row) => {
    const tAgg = timeByProject.get(row.id);
    const eAgg = expenseByProject.get(row.id);
    const matAgg = materialByProject.get(row.id);
    const mAgg = milestoneByProject.get(row.id);
    const currency = (
      row.billing_mode === 'retainer' && row.retainer_fee_amount !== null
        ? (row.retainer_fee_currency ?? row.budget_currency ?? 'VND')
        : (row.budget_currency ?? row.retainer_fee_currency ?? 'VND')
    ) as ProjectBudgetCurrency;
    const contractBudgetAmount =
      row.billing_mode === 'retainer'
        ? (row.retainer_fee_amount ?? row.budget_amount ?? null)
        : (row.budget_amount ?? null);

    return {
      projectId: row.id,
      projectName: row.name,
      status: row.status,
      visibility: row.visibility,
      billingMode: (row.billing_mode ?? null) as ProjectBillingMode | null,
      currency,
      contractBudgetAmount,
      retainerHoursCap: row.retainer_hours_cap,
      clientPartyId: row.client_party_id,
      clientPartyName: row.client_party_name,
      ownerUserId: row.owner_user_id,
      ownerName: ownerDisplayName(profiles, row.owner_user_id),
      hasBillableMilestones: Boolean(mAgg?.has_billable_milestones),
      hasRetainerMilestones: Boolean(mAgg?.has_billable_milestones),
      billedMilestonesAmount: mAgg?.billed_milestones_amount ?? '0',
      unbilledMilestonesAmount: mAgg?.unbilled_milestones_amount ?? '0',
      billedTimeAmount: tAgg?.billed_time_amount ?? '0',
      unbilledTimeAmount: tAgg?.unbilled_time_amount ?? '0',
      billedExpenseAmount: eAgg?.billed_expense_amount ?? '0',
      unbilledExpenseAmount: eAgg?.unbilled_expense_amount ?? '0',
      laborCostAmount: tAgg?.labor_cost_amount ?? '0',
      directExpenseAmount: eAgg?.direct_expense_amount ?? '0',
      materialCostAmount: matAgg?.material_cost_amount ?? '0',
      totalLoggedMinutes: Number(tAgg?.total_logged_minutes ?? 0),
      billableLoggedMinutes: Number(tAgg?.billable_logged_minutes ?? 0),
      nonBillableLoggedMinutes: Number(tAgg?.non_billable_logged_minutes ?? 0),
    };
  });

  const calc = computePortfolioProfitability(
    calcInputs,
    input.sortBy !== undefined ? { sortBy: input.sortBy } : undefined,
  );

  return {
    asOfDate,
    fromOn,
    toOn,
    canViewFinancials: true,
    totalsByCurrency: calc.totalsByCurrency,
    clients: calc.clients,
    projects: calc.projects.map((p) => ({
      ...p,
      status: p.status as ProjectStatus,
      visibility: p.visibility as ProjectVisibility,
    })),
    truncated,
  };
}

export const projectsPortfolioProfitability = defineQuery({
  name: 'projects.portfolio.profitability',
  input: zProjectPortfolioProfitabilityInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPortfolioProfitabilityResult> => {
    const asOfDate = vietnamToday(new Date());
    return loadPortfolioProfitabilityData(ctx, input, asOfDate);
  },
});

interface RawUtilizationProjectRow {
  id: string;
  name: string;
  owner_user_id: string | null;
}

interface RawUtilizationMemberRow {
  user_id: string;
  role: string;
  weekly_minutes: number | null;
}

interface RawUtilizationTimeBucketRow {
  user_id: string;
  project_id: string;
  total_minutes: number;
  billable_minutes: number;
  non_billable_minutes: number;
}

function makeEmptyUtilizationResult(params: {
  asOfDate: string;
  fromOn: string;
  toOn: string;
  canViewUtilization: boolean;
  scope: ProjectPortfolioUtilizationScope;
  hrSyncStatus: ProjectWorkloadHrSyncStatus;
  workingDaysInRange: number;
  holidayDays: number;
  holidays: ProjectWorkloadHoliday[];
  truncated: boolean;
}): ProjectPortfolioUtilizationResult {
  return {
    asOfDate: params.asOfDate,
    fromOn: params.fromOn,
    toOn: params.toOn,
    canViewUtilization: params.canViewUtilization,
    scope: params.scope,
    hrSyncStatus: params.hrSyncStatus,
    workingDaysInRange: params.workingDaysInRange,
    holidayDays: params.holidayDays,
    holidays: params.holidays,
    teamTotals: {
      memberCount: 0,
      grossCapacityMinutes: 0,
      availableCapacityMinutes: 0,
      grossCapacityHours: '0.00',
      availableCapacityHours: '0.00',
      totalLoggedMinutes: 0,
      billableLoggedMinutes: 0,
      nonBillableLoggedMinutes: 0,
      totalLoggedHours: '0.00',
      billableLoggedHours: '0.00',
      nonBillableLoggedHours: '0.00',
      billableUtilizationPct: null,
      totalUtilizationPct: null,
      billableRatioPct: null,
      status: 'no_capacity',
      overloadedCount: 0,
      highCount: 0,
      optimalCount: 0,
      underutilizedCount: 0,
      noCapacityCount: 0,
    },
    members: [],
    truncated: params.truncated,
  };
}

interface PortfolioUtilizationQueryInput {
  fromOn?: string | undefined;
  toOn?: string | undefined;
  projectId?: string | undefined;
  status?: ProjectStatus[] | undefined;
  includeArchived?: boolean | undefined;
}

/**
 * Shared loader for `projects.portfolio.utilization` and `projects.portfolio.margin_audit_inputs`
 * so both reuse the exact same caller-RLS batched SQL and decimal.js utilization engine.
 */
async function loadPortfolioUtilizationData(
  ctx: QueryContext,
  input: PortfolioUtilizationQueryInput,
  asOfDate: string,
): Promise<ProjectPortfolioUtilizationResult> {
    const userId = userOf(ctx.actor);
    const fromOn = input.fromOn ?? addLocalDays(asOfDate, -DEFAULT_UTILIZATION_LOOKBACK_DAYS);
    const toOn = input.toOn ?? asOfDate;

    // Viewer gets redacted empty response with zero SQL or HR queries and zero financial fields.
    if (ctx.role === null || ctx.role === 'viewer') {
      return makeEmptyUtilizationResult({
        asOfDate,
        fromOn,
        toOn,
        canViewUtilization: false,
        scope: 'none',
        hrSyncStatus: 'hr_unavailable',
        workingDaysInRange: 0,
        holidayDays: 0,
        holidays: [],
        truncated: false,
      });
    }

    const isOrgManager = ctx.role === 'owner' || ctx.role === 'admin';

    if (input.projectId === undefined && input.status !== undefined && input.status.length === 0) {
      const holidays = listVietnamHolidaysInWindow(fromOn, toOn);
      const emptyCalc = computePortfolioUtilization({ fromOn, toOn, holidays, members: [] });
      return makeEmptyUtilizationResult({
        asOfDate,
        fromOn,
        toOn,
        canViewUtilization: true,
        scope: isOrgManager ? 'org' : 'self_only',
        hrSyncStatus: 'hr_unavailable',
        workingDaysInRange: emptyCalc.workingDaysInRange,
        holidayDays: emptyCalc.holidayDays,
        holidays,
        truncated: false,
      });
    }

    // Query 1: caller-RLS visible non-template projects (bounded to PROJECT_LIST_LIMIT + 1).
    let projectRows: RawUtilizationProjectRow[];
    if (input.projectId !== undefined) {
      const { rows } = await sql<RawUtilizationProjectRow>`
        SELECT p.id, p.name, p.owner_user_id
          FROM ludy_projects.project p
         WHERE p.org_id = ${ctx.orgId}::uuid
           AND p.id = ${input.projectId}::uuid
           AND NOT p.is_template
         LIMIT 1`.execute(ctx.trx);
      if (rows.length === 0) {
        throw projectNotFound();
      }
      projectRows = rows;
    } else {
      const statusFilter =
        input.status !== undefined
          ? sql`p.status = ANY(${input.status}::text[])`
          : input.includeArchived === true
            ? sql`TRUE`
            : sql`p.status = ANY(${[...DEFAULT_ACTIVE_STATUSES]}::text[])`;
      const { rows } = await sql<RawUtilizationProjectRow>`
        SELECT p.id, p.name, p.owner_user_id
          FROM ludy_projects.project p
         WHERE p.org_id = ${ctx.orgId}::uuid
           AND NOT p.is_template
           AND ${statusFilter}
         ORDER BY p.updated_at DESC, p.id DESC
         LIMIT ${PROJECT_LIST_LIMIT + 1}`.execute(ctx.trx);
      projectRows = rows;
    }

    const projectsTruncated = projectRows.length > PROJECT_LIST_LIMIT;
    const visibleProjects = projectsTruncated ? projectRows.slice(0, PROJECT_LIST_LIMIT) : projectRows;
    const projectNameById = new Map(visibleProjects.map((p) => [p.id, p.name]));
    const targetProjectIds = visibleProjects.map((p) => p.id);

    const managedProjectIds = isOrgManager
      ? targetProjectIds
      : visibleProjects.filter((p) => p.owner_user_id === userId).map((p) => p.id);

    const scope: ProjectPortfolioUtilizationScope = isOrgManager
      ? 'org'
      : managedProjectIds.length > 0
        ? 'managed_and_self'
        : 'self_only';

    const windowStartInstant = new Date(zonedInstant(DEFAULT_TIME_ZONE, fromOn, 0));
    const windowEndExclusiveInstant = new Date(zonedInstant(DEFAULT_TIME_ZONE, addLocalDays(toOn, 1), 0));

    // Query 2: active org members + optional member_capacity override in one batched query (cap 500).
    const memberScopeFilter =
      scope === 'org'
        ? sql`TRUE`
        : scope === 'self_only'
          ? sql`tm.user_id = ${userId}::uuid`
          : sql`(
              tm.user_id = ${userId}::uuid
              OR EXISTS (
                SELECT 1
                FROM ludy_projects.project_member pm
                WHERE pm.org_id = tm.org_id
                  AND pm.user_id = tm.user_id
                  AND pm.project_id = ANY(${managedProjectIds}::uuid[])
              )
              OR EXISTS (
                SELECT 1
                FROM ludy_projects.time_entry te
                WHERE te.org_id = tm.org_id
                  AND te.user_id = tm.user_id
                  AND te.project_id = ANY(${managedProjectIds}::uuid[])
                  AND te.ended_at IS NOT NULL
                  AND te.duration_minutes IS NOT NULL
                  AND te.duration_minutes > 0
                  AND te.started_at >= ${windowStartInstant}
                  AND te.started_at < ${windowEndExclusiveInstant}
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
            )`;

    const { rows: rawMembers } = await sql<RawUtilizationMemberRow>`
      SELECT
        tm.user_id,
        tm.role,
        mc.weekly_minutes
      FROM ludy_kernel.tenant_member tm
      LEFT JOIN ludy_projects.member_capacity mc
        ON mc.org_id = tm.org_id
       AND mc.user_id = tm.user_id
      WHERE tm.org_id = ${ctx.orgId}::uuid
        AND tm.role <> 'viewer'
        AND ${memberScopeFilter}
      ORDER BY tm.created_at ASC, tm.user_id ASC
      LIMIT ${PROJECT_PORTFOLIO_UTILIZATION_MEMBER_LIMIT + 1}`.execute(ctx.trx);

    const membersTruncated = rawMembers.length > PROJECT_PORTFOLIO_UTILIZATION_MEMBER_LIMIT;
    const memberPage = membersTruncated
      ? rawMembers.slice(0, PROJECT_PORTFOLIO_UTILIZATION_MEMBER_LIMIT)
      : rawMembers;
    const memberIds = memberPage.map((m) => m.user_id);

    // Optional cross-module HR availability query (zero cross-schema SQL; graceful fallback when HR is off).
    const hrAvailability = await fetchHrWorkloadAvailability(ctx, fromOn, toOn);
    const hrSyncStatus: ProjectWorkloadHrSyncStatus =
      hrAvailability === null ? 'hr_unavailable' : hrAvailability.scope === 'org' ? 'synced' : 'self_only';
    const windowHolidays: ProjectWorkloadHoliday[] =
      hrAvailability !== null ? hrAvailability.holidays : listVietnamHolidaysInWindow(fromOn, toOn);

    const leavesByUser = new Map<string, HrWorkloadApprovedLeave[]>();
    if (hrAvailability !== null) {
      for (const leave of hrAvailability.leaves) {
        const list = leavesByUser.get(leave.userId) ?? [];
        list.push(leave);
        leavesByUser.set(leave.userId, list);
      }
    }

    // Queries 3 & 4 in parallel (strictly <= 4 SQL queries + 1 optional HR availability query total).
    const timeScopeFilter =
      scope === 'managed_and_self'
        ? sql`(te.user_id = ${userId}::uuid OR te.project_id = ANY(${managedProjectIds}::uuid[]))`
        : sql`TRUE`;

    const [timeBucketsRes, profiles] = await Promise.all([
      memberIds.length > 0 && targetProjectIds.length > 0
        ? sql<RawUtilizationTimeBucketRow>`
            SELECT
              te.user_id,
              te.project_id,
              COALESCE(pg_catalog.sum(te.duration_minutes), 0)::int AS total_minutes,
              COALESCE(pg_catalog.sum(CASE WHEN te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS billable_minutes,
              COALESCE(pg_catalog.sum(CASE WHEN NOT te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS non_billable_minutes
            FROM ludy_projects.time_entry te
            WHERE te.org_id = ${ctx.orgId}::uuid
              AND te.project_id = ANY(${targetProjectIds}::uuid[])
              AND te.user_id = ANY(${memberIds}::uuid[])
              AND te.ended_at IS NOT NULL
              AND te.duration_minutes IS NOT NULL
              AND te.duration_minutes > 0
              AND te.started_at >= ${windowStartInstant}
              AND te.started_at < ${windowEndExclusiveInstant}
              AND ${timeScopeFilter}
              AND (
                te.task_id IS NULL
                OR EXISTS (
                  SELECT 1
                  FROM ludy_kernel.task t
                  WHERE t.org_id = te.org_id
                    AND t.id = te.task_id
                )
              )
            GROUP BY te.user_id, te.project_id
            ORDER BY total_minutes DESC, te.user_id ASC, te.project_id ASC
            LIMIT ${PROJECT_PORTFOLIO_UTILIZATION_BUCKET_LIMIT + 1}`.execute(ctx.trx)
        : Promise.resolve({ rows: [] as RawUtilizationTimeBucketRow[] }),
      memberProfilesMap(ctx.trx, memberIds),
    ]);

    const bucketsTruncated = timeBucketsRes.rows.length > PROJECT_PORTFOLIO_UTILIZATION_BUCKET_LIMIT;
    const bucketPage = bucketsTruncated
      ? timeBucketsRes.rows.slice(0, PROJECT_PORTFOLIO_UTILIZATION_BUCKET_LIMIT)
      : timeBucketsRes.rows;

    const bucketsByUser = new Map<string, RawUtilizationTimeBucketRow[]>();
    for (const bucket of bucketPage) {
      const list = bucketsByUser.get(bucket.user_id) ?? [];
      list.push(bucket);
      bucketsByUser.set(bucket.user_id, list);
    }

    const memberInputs: ProjectUtilizationMemberInput[] = memberPage.map((member) => {
      const profile = profiles.get(member.user_id);
      const userBuckets = bucketsByUser.get(member.user_id) ?? [];
      let totalLoggedMinutes = 0;
      let billableLoggedMinutes = 0;
      let nonBillableLoggedMinutes = 0;
      const projectBreakdown = userBuckets.map((b) => {
        const total = Number(b.total_minutes ?? 0);
        const billable = Number(b.billable_minutes ?? 0);
        const nonBillable = Number(b.non_billable_minutes ?? 0);
        totalLoggedMinutes += total;
        billableLoggedMinutes += billable;
        nonBillableLoggedMinutes += nonBillable;
        return {
          projectId: b.project_id,
          projectName: projectNameById.get(b.project_id) ?? '',
          totalMinutes: total,
          billableMinutes: billable,
          nonBillableMinutes: nonBillable,
        };
      });

      return {
        userId: member.user_id,
        role: member.role,
        displayName: profile?.displayName ?? null,
        email: profile?.email ?? null,
        weeklyMinutes: member.weekly_minutes ?? PROJECT_WORKLOAD_DEFAULT_WEEKLY_MINUTES,
        hasCapacityOverride: member.weekly_minutes !== null,
        leaves: leavesByUser.get(member.user_id) ?? [],
        totalLoggedMinutes,
        billableLoggedMinutes,
        nonBillableLoggedMinutes,
        projectBreakdown,
      };
    });

    const calc = computePortfolioUtilization({
      fromOn,
      toOn,
      holidays: windowHolidays,
      members: memberInputs,
    });

    return {
      asOfDate,
      fromOn,
      toOn,
      canViewUtilization: true,
      scope,
      hrSyncStatus,
      workingDaysInRange: calc.workingDaysInRange,
      holidayDays: calc.holidayDays,
      holidays: windowHolidays,
      teamTotals: calc.teamTotals,
      members: calc.members.map((m) => ({
        ...m,
        role: m.role as MemberRole,
      })),
      truncated: projectsTruncated || membersTruncated || bucketsTruncated,
    };
}

export const projectsPortfolioUtilization = defineQuery({
  name: 'projects.portfolio.utilization',
  input: zProjectPortfolioUtilizationInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPortfolioUtilizationResult> => {
    const asOfDate = vietnamToday(new Date());
    return loadPortfolioUtilizationData(ctx, input, asOfDate);
  },
});

export interface ProjectPortfolioMarginAuditInputs {
  asOfDate: string;
  fromOn: string | null;
  toOn: string | null;
  utilizationFromOn: string;
  utilizationToOn: string;
  counts: ProjectPortfolioMarginAuditCounts;
  currencyTotals: ProjectPortfolioMarginAuditCurrencyTotal[];
  overServicedRetainers: ProjectPortfolioMarginAuditOverServicedRetainer[];
  unbilledWipDrains: ProjectPortfolioMarginAuditUnbilledWipDrain[];
  lowRateClients: ProjectPortfolioMarginAuditLowRateClient[];
  utilizationHotspots: ProjectPortfolioMarginAuditUtilizationHotspot[];
  includesPrivateProjects: boolean;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  truncated: boolean;
}

const AUDIT_LABEL_MAX_CHARS = 120;

function clampAuditLabel(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const normalized = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  return normalized.length > AUDIT_LABEL_MAX_CHARS
    ? normalized.slice(0, AUDIT_LABEL_MAX_CHARS).trim()
    : normalized;
}

function resolveAuditUtilizationWindow(
  fromOn: string | null,
  toOn: string | null,
  asOfDate: string,
): { fromOn: string; toOn: string } {
  if (fromOn !== null && toOn !== null) {
    const calendarDays =
      Math.round((Date.parse(`${toOn}T00:00:00Z`) - Date.parse(`${fromOn}T00:00:00Z`)) / 86_400_000) + 1;
    if (calendarDays <= PROJECT_PORTFOLIO_UTILIZATION_MAX_DAYS) {
      return { fromOn, toOn };
    }
    return { fromOn: addLocalDays(toOn, -DEFAULT_UTILIZATION_LOOKBACK_DAYS), toOn };
  }
  return { fromOn: addLocalDays(asOfDate, -DEFAULT_UTILIZATION_LOOKBACK_DAYS), toOn: asOfDate };
}

function marginHealthSeverityRank(health: ProjectMarginStatus): number {
  switch (health) {
    case 'negative':
      return 0;
    case 'thin':
      return 1;
    case 'healthy':
      return 2;
    case 'none':
      return 3;
  }
}

function currencyOrderRank(currency: ProjectBudgetCurrency): number {
  if (currency === 'VND') return 0;
  if (currency === 'USD') return 1;
  return 2;
}

function utilizationHotspotRank(status: string): number {
  switch (status) {
    case 'overloaded':
      return 0;
    case 'high':
      return 1;
    case 'underutilized':
      return 2;
    case 'optimal':
      return 3;
    default:
      return 4;
  }
}

function compareNullableDecimalAsc(a: string | null, b: string | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return money(a).comparedTo(money(b));
}

function compareNullableDecimalDesc(a: string | null, b: string | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return money(b).comparedTo(money(a));
}

/**
 * Wave 34B Slice 3 (#10694): Bounded, manager-only, PII-free & UUID-free inputs for `@Vy` Margin Leak
 * & Rate-Card Advisor (`projects.portfolio_margin_audit`). Reuses `loadPortfolioProfitabilityData`
 * and `loadPortfolioUtilizationData` with zero duplicate math, and reads AI kill-switch & budget
 * status inside the same transaction.
 */
export const projectsPortfolioMarginAuditInputs = defineQuery({
  name: 'projects.portfolio.margin_audit_inputs',
  input: zProjectPortfolioMarginAuditInputsQueryInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPortfolioMarginAuditInputs> => {
    const { rows: metaRows } = await sql<{
      today_vn: string;
      ai_stopped: boolean;
      budget_spent: boolean;
    }>`
      SELECT
        pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS today_vn,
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
    const asOfDate = meta?.today_vn ?? vietnamToday(new Date());
    const fromOn = input.fromOn ?? null;
    const toOn = input.toOn ?? null;
    const utilWindow = resolveAuditUtilizationWindow(fromOn, toOn, asOfDate);
    const aiStopped = meta?.ai_stopped === true;
    const aiBudgetSpent = meta?.budget_spent === true;

    const makeEmpty = (aiAllowed: boolean, truncated = false): ProjectPortfolioMarginAuditInputs => ({
      asOfDate,
      fromOn,
      toOn,
      utilizationFromOn: utilWindow.fromOn,
      utilizationToOn: utilWindow.toOn,
      counts: {
        managedProjectCount: 0,
        negativeMarginProjectCount: 0,
        thinMarginProjectCount: 0,
        overServicedRetainerCount: 0,
        unbilledWipProjectCount: 0,
        overloadedMemberCount: 0,
        underutilizedMemberCount: 0,
        teamBillableUtilizationPct: null,
      },
      currencyTotals: [],
      overServicedRetainers: [],
      unbilledWipDrains: [],
      lowRateClients: [],
      utilizationHotspots: [],
      includesPrivateProjects: false,
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
      truncated,
    });

    if (ctx.role === null || ctx.role === 'viewer') {
      return makeEmpty(false);
    }

    const profInput: ProjectPortfolioProfitabilityInput = {
      ...(fromOn !== null && toOn !== null ? { fromOn, toOn } : {}),
      ...(input.includeArchived ? { includeArchived: true } : {}),
      ...(input.currency !== undefined ? { currency: input.currency } : {}),
    };

    const profData = await loadPortfolioProfitabilityData(ctx, profInput, asOfDate);

    // Strictly manager-only (owner/admin or project-owner member): ordinary members never spend AI or read financials.
    if (!profData.canViewFinancials) {
      return makeEmpty(false);
    }

    if (profData.projects.length === 0) {
      return makeEmpty(true, profData.truncated);
    }

    const utilData = await loadPortfolioUtilizationData(
      ctx,
      {
        fromOn: utilWindow.fromOn,
        toOn: utilWindow.toOn,
        ...(input.includeArchived ? { includeArchived: true } : {}),
      },
      asOfDate,
    );

    const currencyTotals: ProjectPortfolioMarginAuditCurrencyTotal[] = profData.totalsByCurrency
      .slice(0, PROJECT_PORTFOLIO_MARGIN_AUDIT_CURRENCIES_MAX)
      .map((b) => ({
        currency: b.currency,
        projectCount: b.projectCount,
        healthyCount: b.healthyCount,
        thinCount: b.thinCount,
        negativeCount: b.negativeCount,
        noneCount: b.noneCount,
        billedRevenueAmount: b.billedRevenueAmount,
        unbilledWipAmount: b.unbilledWipAmount,
        recognizedRevenueAmount: b.recognizedRevenueAmount,
        laborCostAmount: b.laborCostAmount,
        directExpenseAmount: b.directExpenseAmount,
        materialCostAmount: b.materialCostAmount,
        totalCostAmount: b.totalCostAmount,
        netProfitAmount: b.netProfitAmount,
        netMarginPct: b.netMarginPct,
        marginHealth: b.marginHealth,
        totalLoggedHours: b.totalLoggedHours,
        billableLoggedHours: b.billableLoggedHours,
        nonBillableLoggedHours: b.nonBillableLoggedHours,
        effectiveHourlyRate: b.effectiveHourlyRate,
      }));

    const allOverServicedRetainers = profData.projects
      .filter(
        (p) =>
          p.billingMode === 'retainer' &&
          (p.marginHealth === 'negative' ||
            p.marginHealth === 'thin' ||
            (p.retainerHoursUsedRatio !== null && money(p.retainerHoursUsedRatio).gte('0.80'))),
      )
      .sort((a, b) => {
        const ratioDiff = compareNullableDecimalDesc(a.retainerHoursUsedRatio, b.retainerHoursUsedRatio);
        if (ratioDiff !== 0) return ratioDiff;
        const marginDiff = compareNullableDecimalAsc(a.netMarginPct, b.netMarginPct);
        if (marginDiff !== 0) return marginDiff;
        const costDiff = money(b.totalCostAmount).comparedTo(money(a.totalCostAmount));
        if (costDiff !== 0) return costDiff;
        return a.projectName.localeCompare(b.projectName);
      });

    const overServicedRetainers: ProjectPortfolioMarginAuditOverServicedRetainer[] = allOverServicedRetainers
      .slice(0, PROJECT_PORTFOLIO_MARGIN_AUDIT_RETAINERS_MAX)
      .map((p) => ({
        projectName: clampAuditLabel(p.projectName) ?? 'Project',
        clientLabel: clampAuditLabel(p.clientPartyName),
        currency: p.currency,
        retainerHoursCap: p.retainerHoursCap,
        billableLoggedHours: p.billableLoggedHours,
        totalLoggedHours: p.totalLoggedHours,
        retainerHoursUsedPct:
          p.retainerHoursUsedRatio !== null
            ? money(p.retainerHoursUsedRatio)
                .mul(100)
                .toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
                .toFixed(1)
            : null,
        recognizedRevenueAmount: p.recognizedRevenueAmount,
        totalCostAmount: p.totalCostAmount,
        netProfitAmount: p.netProfitAmount,
        netMarginPct: p.netMarginPct,
        marginHealth: p.marginHealth,
        effectiveHourlyRate: p.effectiveHourlyRate,
      }));

    const allUnbilledWipProjects = profData.projects
      .filter((p) => money(p.unbilledWipAmount).gt(0))
      .sort((a, b) => {
        const curDiff = currencyOrderRank(a.currency) - currencyOrderRank(b.currency);
        if (curDiff !== 0) return curDiff;
        const wipDiff = money(b.unbilledWipAmount).comparedTo(money(a.unbilledWipAmount));
        if (wipDiff !== 0) return wipDiff;
        return a.projectName.localeCompare(b.projectName);
      });

    const unbilledWipDrains: ProjectPortfolioMarginAuditUnbilledWipDrain[] = allUnbilledWipProjects
      .slice(0, PROJECT_PORTFOLIO_MARGIN_AUDIT_WIP_MAX)
      .map((p) => ({
        projectName: clampAuditLabel(p.projectName) ?? 'Project',
        clientLabel: clampAuditLabel(p.clientPartyName),
        currency: p.currency,
        unbilledWipAmount: p.unbilledWipAmount,
        unbilledTimeAmount: p.unbilledTimeAmount,
        unbilledExpenseAmount: p.unbilledExpenseAmount,
        unbilledMilestonesAmount: p.unbilledMilestonesAmount,
        billedRevenueAmount: p.billedRevenueAmount,
        netMarginPct: p.netMarginPct,
        marginHealth: p.marginHealth,
      }));

    const allLowRateClients = profData.clients
      .filter(
        (c) =>
          c.marginHealth === 'negative' ||
          c.marginHealth === 'thin' ||
          c.effectiveHourlyRate !== null,
      )
      .sort((a, b) => {
        const sevDiff = marginHealthSeverityRank(a.marginHealth) - marginHealthSeverityRank(b.marginHealth);
        if (sevDiff !== 0) return sevDiff;
        const marginDiff = compareNullableDecimalAsc(a.netMarginPct, b.netMarginPct);
        if (marginDiff !== 0) return marginDiff;
        const curDiff = currencyOrderRank(a.currency) - currencyOrderRank(b.currency);
        if (curDiff !== 0) return curDiff;
        const ehrDiff = compareNullableDecimalAsc(a.effectiveHourlyRate, b.effectiveHourlyRate);
        if (ehrDiff !== 0) return ehrDiff;
        if (b.totalLoggedMinutes !== a.totalLoggedMinutes) {
          return b.totalLoggedMinutes - a.totalLoggedMinutes;
        }
        return (a.clientPartyName ?? '').localeCompare(b.clientPartyName ?? '');
      });

    const lowRateClients: ProjectPortfolioMarginAuditLowRateClient[] = allLowRateClients
      .slice(0, PROJECT_PORTFOLIO_MARGIN_AUDIT_LOW_RATE_MAX)
      .map((c) => ({
        clientLabel: clampAuditLabel(c.clientPartyName),
        currency: c.currency,
        projectCount: c.projectCount,
        recognizedRevenueAmount: c.recognizedRevenueAmount,
        unbilledWipAmount: c.unbilledWipAmount,
        totalCostAmount: c.totalCostAmount,
        netProfitAmount: c.netProfitAmount,
        netMarginPct: c.netMarginPct,
        marginHealth: c.marginHealth,
        totalLoggedHours: c.totalLoggedHours,
        billableLoggedHours: c.billableLoggedHours,
        effectiveHourlyRate: c.effectiveHourlyRate,
      }));

    const allHotspotCandidates = utilData.members
      .filter(
        (m) =>
          m.status === 'overloaded' ||
          m.status === 'high' ||
          m.status === 'underutilized' ||
          (m.totalLoggedMinutes > 0 && m.nonBillableLoggedMinutes * 100 >= m.totalLoggedMinutes * 30),
      )
      .sort((a, b) => {
        const rankDiff = utilizationHotspotRank(a.status) - utilizationHotspotRank(b.status);
        if (rankDiff !== 0) return rankDiff;
        if (a.status === 'overloaded' || a.status === 'high') {
          const totalDiff = compareNullableDecimalDesc(a.totalUtilizationPct, b.totalUtilizationPct);
          if (totalDiff !== 0) return totalDiff;
        } else {
          const nonBillableDiff = b.nonBillableLoggedMinutes - a.nonBillableLoggedMinutes;
          if (nonBillableDiff !== 0) return nonBillableDiff;
          const billableDiff = compareNullableDecimalAsc(a.billableUtilizationPct, b.billableUtilizationPct);
          if (billableDiff !== 0) return billableDiff;
        }
        return a.userId.localeCompare(b.userId);
      });

    const hotspotCandidates = allHotspotCandidates.slice(
      0,
      PROJECT_PORTFOLIO_MARGIN_AUDIT_UTIL_HOTSPOTS_MAX,
    );

    const utilizationHotspots: ProjectPortfolioMarginAuditUtilizationHotspot[] = hotspotCandidates.map(
      (m, index) => ({
        memberLabel: `M${index + 1}`,
        status: m.status,
        availableCapacityHours: m.availableCapacityHours,
        billableLoggedHours: m.billableLoggedHours,
        nonBillableLoggedHours: m.nonBillableLoggedHours,
        totalLoggedHours: m.totalLoggedHours,
        billableUtilizationPct: m.billableUtilizationPct,
        totalUtilizationPct: m.totalUtilizationPct,
        billableRatioPct: m.billableRatioPct,
      }),
    );

    const negativeMarginProjectCount = profData.projects.filter(
      (p) => p.marginHealth === 'negative',
    ).length;
    const thinMarginProjectCount = profData.projects.filter((p) => p.marginHealth === 'thin').length;
    const includesPrivateProjects = profData.projects.some((p) => p.visibility === 'private');

    return {
      asOfDate,
      fromOn,
      toOn,
      utilizationFromOn: utilData.fromOn,
      utilizationToOn: utilData.toOn,
      counts: {
        managedProjectCount: profData.projects.length,
        negativeMarginProjectCount,
        thinMarginProjectCount,
        overServicedRetainerCount: allOverServicedRetainers.length,
        unbilledWipProjectCount: allUnbilledWipProjects.length,
        overloadedMemberCount: utilData.teamTotals.overloadedCount,
        underutilizedMemberCount: utilData.teamTotals.underutilizedCount,
        teamBillableUtilizationPct: utilData.teamTotals.billableUtilizationPct,
      },
      currencyTotals,
      overServicedRetainers,
      unbilledWipDrains,
      lowRateClients,
      utilizationHotspots,
      includesPrivateProjects,
      aiAllowed: true,
      aiStopped,
      aiBudgetSpent,
      truncated:
        profData.truncated ||
        utilData.truncated ||
        profData.totalsByCurrency.length > PROJECT_PORTFOLIO_MARGIN_AUDIT_CURRENCIES_MAX ||
        allOverServicedRetainers.length > PROJECT_PORTFOLIO_MARGIN_AUDIT_RETAINERS_MAX ||
        allUnbilledWipProjects.length > PROJECT_PORTFOLIO_MARGIN_AUDIT_WIP_MAX ||
        allLowRateClients.length > PROJECT_PORTFOLIO_MARGIN_AUDIT_LOW_RATE_MAX ||
        allHotspotCandidates.length > PROJECT_PORTFOLIO_MARGIN_AUDIT_UTIL_HOTSPOTS_MAX,
    };
  },
});

export const projectPortfolioProfitabilityQueries: QueryDef<unknown, unknown>[] = [
  projectsPortfolioProfitability,
  projectsPortfolioUtilization,
  projectsPortfolioMarginAuditInputs,
] as unknown as QueryDef<unknown, unknown>[];
