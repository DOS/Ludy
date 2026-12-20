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
  PROJECT_PORTFOLIO_UTILIZATION_BUCKET_LIMIT,
  PROJECT_PORTFOLIO_UTILIZATION_MEMBER_LIMIT,
  PROJECT_WORKLOAD_DEFAULT_WEEKLY_MINUTES,
  vietnamToday,
  zProjectPortfolioProfitabilityInput,
  zProjectPortfolioUtilizationInput,
  zonedInstant,
  type HrWorkloadApprovedLeave,
  type ProjectBillingMode,
  type ProjectBudgetCurrency,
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
  computePortfolioProfitability,
  computePortfolioUtilization,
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
  const milestoneBilledWindowFilter = hasWindow
    ? sql`COALESCE((pm.billed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, pm.billing_due_on, pm.target_on, (pm.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) BETWEEN ${fromOn}::date AND ${toOn}::date`
    : sql`TRUE`;
  const milestoneUnbilledWindowFilter = hasWindow
    ? sql`COALESCE(pm.billing_due_on, pm.target_on, (pm.accepted_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, (pm.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) BETWEEN ${fromOn}::date AND ${toOn}::date`
    : sql`TRUE`;

  // Queries 2, 3, 4, 5 in parallel (strictly <= 5 total SQL queries for the whole request).
  const [timeRes, expenseRes, milestoneRes, profiles] = await Promise.all([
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
  const milestoneByProject = new Map(milestoneRes.rows.map((r) => [r.project_id, r]));

  const calcInputs: ProjectProfitabilityProjectInput[] = page.map((row) => {
    const tAgg = timeByProject.get(row.id);
    const eAgg = expenseByProject.get(row.id);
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

export const projectsPortfolioUtilization = defineQuery({
  name: 'projects.portfolio.utilization',
  input: zProjectPortfolioUtilizationInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPortfolioUtilizationResult> => {
    const userId = userOf(ctx.actor);
    const asOfDate = vietnamToday(new Date());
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
  },
});

export const projectPortfolioProfitabilityQueries: QueryDef<unknown, unknown>[] = [
  projectsPortfolioProfitability,
  projectsPortfolioUtilization,
] as unknown as QueryDef<unknown, unknown>[];
