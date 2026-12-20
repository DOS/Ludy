// SPDX-License-Identifier: AGPL-3.0-only
// Wave 35D Slice 1 (#10802): Org-Wide Retainer Month-End Ops Engine & Idempotent 1-Click Batch Actions.
// All writes execute through Runtime.execute() with per-project assertCanManage + assertNotArchived,
// canonical ascending advisory lock ordering, and strictly human-approved pending billing proposals.
// All reads execute under caller RLS (private_project_scope + le_scope), <= 6 batched SQL queries,
// and redact fee/cost/margin/effective-rate/billing fields to null for non-managers.
import { sql } from 'kysely';
import {
  DEFAULT_TIME_ZONE,
  PROJECT_LIST_LIMIT,
  PROJECT_RETAINER_TEMPLATE_IDS_MAX,
  tableWrite,
  todoDueInstant,
  vietnamToday,
  zProjectRetainerBatchMonthEndRolloverInput,
  zProjectRetainerBatchRequestBillingProposalsInput,
  zProjectRetainerBatchSpawnNextMonthTasksInput,
  zProjectRetainerMonthEndConsoleInput,
  type ProjectBudgetCurrency,
  type ProjectMilestoneBillingStatus,
  type ProjectRetainerBatchBillingItemStatus,
  type ProjectRetainerBatchMonthEndRolloverItem,
  type ProjectRetainerBatchMonthEndRolloverResult,
  type ProjectRetainerBatchRequestBillingProposalsItem,
  type ProjectRetainerBatchRequestBillingProposalsResult,
  type ProjectRetainerBatchRolloverItemStatus,
  type ProjectRetainerBatchRolloverTarget,
  type ProjectRetainerBatchSpawnItemStatus,
  type ProjectRetainerBatchSpawnNextMonthTasksItem,
  type ProjectRetainerBatchSpawnNextMonthTasksResult,
  type ProjectRetainerCadence,
  type ProjectRetainerMonthEndConsoleResult,
  type ProjectRetainerMonthEndCounts,
  type ProjectRetainerMonthEndCurrencyKpi,
  type ProjectRetainerMonthEndRow,
  type ProjectRetainerNextMonthSopStatus,
  type ProjectRetainerRolloverMode,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import {
  Decimal,
  classifyRetainerMonthEndHealth,
  computeRetainerCarryInHours,
  computeRetainerCycleBurnSummary,
  money,
  resolveBillingMonthWindow,
  resolveRetainerPeriodWindow,
} from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { loadProjectColumns, resolveTaskColumnId } from './columns.ts';
import { allocateProjectTaskNumbers } from './github.ts';
import { syncTaskLabels } from './labels.ts';
import { projectsManifest } from './manifest.ts';
import { executeMilestoneRequestBillingProposal } from './milestone-billing-bridge.ts';
import {
  addOneIsoDay,
  buildClonedTemplateTaskTitle,
  executeRetainerRolloverForProject,
  subtractOneIsoDay,
} from './retainer.ts';
import {
  READERS,
  WRITERS,
  assertCanManage,
  assertNotArchived,
  canManageProject,
  formatMilestoneMoneyOutput,
  formatRetainerFeeOutput,
  formatRetainerHoursOutput,
  loadProject,
  memberProfilesMap,
  userOf,
  type ProjectRow,
} from './shared.ts';
import { executeSopPlaybookRun, parseStoredSteps } from './sop-playbooks.ts';

const ZERO = new Decimal(0);
const SIXTY = new Decimal(60);
const HUNDRED = new Decimal(100);
const MS_PER_DAY = 86_400_000;
const CURRENCY_ORDER: readonly ProjectBudgetCurrency[] = ['VND', 'USD', 'EUR'];

function currencyScale(currency: ProjectBudgetCurrency): number {
  return currency === 'VND' ? 0 : 2;
}

function formatCurrencyAmount(value: Decimal, currency: ProjectBudgetCurrency): string {
  const scale = currencyScale(currency);
  return value.toDecimalPlaces(scale, Decimal.ROUND_HALF_UP).toFixed(scale);
}

function formatHours(value: Decimal): string {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

function minutesToHoursString(minutes: number): string {
  const safe = Number.isFinite(minutes) && minutes > 0 ? Math.trunc(minutes) : 0;
  return new Decimal(safe).div(SIXTY).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function isoDateToUtcMs(isoDate: string): number {
  const [yStr, mStr, dStr] = isoDate.split('-');
  return Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr));
}

function computeCycleElapsedRatio(startOn: string, endOn: string, asOfDate: string): string {
  if (asOfDate < startOn) return '0.0000';
  if (asOfDate >= endOn) return '1.0000';
  const startMs = isoDateToUtcMs(startOn);
  const endMs = isoDateToUtcMs(endOn);
  const asOfMs = isoDateToUtcMs(asOfDate);
  const totalDays = Math.max(1, Math.floor((endMs - startMs) / MS_PER_DAY) + 1);
  const elapsedDays = Math.min(totalDays, Math.max(1, Math.floor((asOfMs - startMs) / MS_PER_DAY) + 1));
  return new Decimal(elapsedDays).div(totalDays).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

function canonicalUniqueSortedIds(ids: readonly string[]): string[] {
  return Array.from(new Set(ids.map((id) => id.trim().toLowerCase()))).sort();
}

function emptyCounts(): ProjectRetainerMonthEndCounts {
  return {
    totalProjects: 0,
    manageableProjects: 0,
    overServicedCount: 0,
    nearCapCount: 0,
    underUtilizedCount: 0,
    healthyCount: 0,
    unmaterializedCount: 0,
    billingPendingCount: 0,
    billingReadyToProposeCount: 0,
    sopPendingCount: 0,
    nextMonthUnrolledCount: 0,
    totalContractedHours: '0.00',
    totalLoggedHours: '0.00',
    totalOverageHours: '0.00',
    totalProjectedCarryOutHours: '0.00',
  };
}

interface ConsoleProjectRow {
  id: string;
  name: string;
  status: 'active' | 'on_hold';
  visibility: ProjectVisibility;
  owner_user_id: string | null;
  client_party_id: string | null;
  client_party_name: string | null;
  budget_currency: ProjectBudgetCurrency;
  retainer_cadence: ProjectRetainerCadence | null;
  retainer_hours_cap: string | null;
  retainer_fee_amount: string | null;
  retainer_fee_currency: ProjectBudgetCurrency | null;
  retainer_rollover_mode: ProjectRetainerRolloverMode;
  retainer_rollover_cap_hours: string | null;
  retainer_auto_rollover: boolean;
  retainer_renewal_on: string | null;
  retainer_template_ids: string[] | null;
  today_vn: string;
}

interface ConsoleMilestoneRow {
  id: string;
  project_id: string;
  name: string;
  status: string;
  retainer_period_key: string | null;
  retainer_period_start_on: string | null;
  retainer_period_end_on: string | null;
  retainer_hours_cap_snapshot: string | null;
  retainer_carry_in_hours: string | null;
  billable_amount: string | null;
  billing_currency: ProjectBudgetCurrency;
  billing_status: ProjectMilestoneBillingStatus;
  billing_proposal_id: string | null;
  finance_draft_id: string | null;
  billed_amount: string | null;
  collected_amount: string | null;
  billing_due_on: string | null;
  invoice_ref: string | null;
  active_proposal_id: string | null;
}

interface ConsoleDailyTimeRow {
  project_id: string;
  work_date: string;
  billable_minutes: number;
  non_billable_minutes: number;
  labor_cost_amount: string;
}

interface ConsoleDailyExpenseRow {
  project_id: string;
  work_date: string;
  expense_amount: string;
}

interface ConsoleSopReadinessRow {
  kind: 'playbook' | 'template' | 'spawned_template';
  project_id: string;
  item_id: string;
  run_key: string | null;
  extra_key: string | null;
}

export const projectRetainerMonthEndConsole = defineQuery({
  name: 'projects.retainer.month_end_console',
  input: zProjectRetainerMonthEndConsoleInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectRetainerMonthEndConsoleResult> => {
    const userId = userOf(ctx.actor);
    const trimmedSearch = input.search?.trim() ?? '';
    const searchFilter =
      trimmedSearch.length > 0
        ? sql`AND (
            p.name ILIKE ${`%${escapeLikePattern(trimmedSearch)}%`} ESCAPE '\\'
            OR COALESCE(party.name, '') ILIKE ${`%${escapeLikePattern(trimmedSearch)}%`} ESCAPE '\\'
          )`
        : sql``;

    // Query 1: Bounded active/on_hold retainer projects under caller RLS + VN clock date.
    const { rows: rawProjects } = await sql<ConsoleProjectRow>`
      SELECT
        p.id,
        p.name,
        p.status,
        p.visibility,
        p.owner_user_id,
        p.client_party_id,
        party.name AS client_party_name,
        p.budget_currency,
        p.retainer_cadence,
        p.retainer_hours_cap::text AS retainer_hours_cap,
        p.retainer_fee_amount::text AS retainer_fee_amount,
        p.retainer_fee_currency,
        p.retainer_rollover_mode,
        p.retainer_rollover_cap_hours::text AS retainer_rollover_cap_hours,
        p.retainer_auto_rollover,
        p.retainer_renewal_on::text AS retainer_renewal_on,
        p.retainer_template_ids,
        (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today_vn
      FROM ludy_projects.project p
      LEFT JOIN ludy_kernel.party party
        ON party.org_id = p.org_id
       AND party.id = p.client_party_id
       AND party.erased_at IS NULL
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND NOT p.is_template
        AND p.status IN ('active', 'on_hold')
        AND p.billing_mode = 'retainer'
        ${searchFilter}
      ORDER BY p.name ASC, p.id ASC
      LIMIT ${PROJECT_LIST_LIMIT + 1}`.execute(ctx.trx);

    const asOfDate = rawProjects[0]?.today_vn ?? vietnamToday(new Date());
    const billingMonth = input.billingMonth ?? asOfDate.slice(0, 7);
    const monthWindow = resolveBillingMonthWindow(billingMonth, asOfDate);

    if (rawProjects.length === 0) {
      return {
        asOfDate,
        billingMonth: monthWindow.billingMonth,
        startOn: monthWindow.startOn,
        endOn: monthWindow.endOn,
        nextBillingMonth: monthWindow.nextBillingMonth,
        elapsedMonthRatio: monthWindow.elapsedMonthRatio,
        elapsedMonthPct: monthWindow.elapsedMonthPct,
        canManageAny: false,
        counts: emptyCounts(),
        totalsByCurrency: [],
        rows: [],
        truncated: false,
      };
    }

    const truncated = rawProjects.length > PROJECT_LIST_LIMIT;
    const projects = rawProjects.slice(0, PROJECT_LIST_LIMIT);
    const projectIds = projects.map((p) => p.id);

    const monthlyWindow = resolveRetainerPeriodWindow(monthWindow.startOn, 'monthly');
    const monthlyNextWindow = resolveRetainerPeriodWindow(monthlyWindow.nextCycleOn, 'monthly');
    const monthlyPriorEndOn = subtractOneIsoDay(monthlyWindow.startOn);

    const quarterlyWindow = resolveRetainerPeriodWindow(monthWindow.startOn, 'quarterly');
    const quarterlyNextWindow = resolveRetainerPeriodWindow(quarterlyWindow.nextCycleOn, 'quarterly');
    const quarterlyPriorEndOn = subtractOneIsoDay(quarterlyWindow.startOn);

    const periodKeysToLoad = Array.from(
      new Set([
        monthlyWindow.periodKey,
        monthlyNextWindow.periodKey,
        quarterlyWindow.periodKey,
        quarterlyNextWindow.periodKey,
      ]),
    );
    const priorEndDates = Array.from(new Set([monthlyPriorEndOn, quarterlyPriorEndOn]));
    const nextPeriodKeys = Array.from(new Set([monthlyNextWindow.periodKey, quarterlyNextWindow.periodKey]));
    const nextRunKeys = nextPeriodKeys.map((pk) => `retainer-ops:${pk}`);

    // Query 2: Current, next, and prior retainer milestones + active non-expired pending billing proposals.
    const { rows: milestoneRows } = await sql<ConsoleMilestoneRow>`
      SELECT
        m.id,
        m.project_id,
        m.name,
        m.status,
        m.retainer_period_key,
        m.retainer_period_start_on::text AS retainer_period_start_on,
        m.retainer_period_end_on::text AS retainer_period_end_on,
        m.retainer_hours_cap_snapshot::text AS retainer_hours_cap_snapshot,
        m.retainer_carry_in_hours::text AS retainer_carry_in_hours,
        m.billable_amount::text AS billable_amount,
        m.billing_currency,
        m.billing_status,
        m.billing_proposal_id,
        m.finance_draft_id,
        m.billed_amount::text AS billed_amount,
        m.collected_amount::text AS collected_amount,
        m.billing_due_on::text AS billing_due_on,
        m.invoice_ref,
        prop.id AS active_proposal_id
      FROM ludy_projects.project_milestone m
      LEFT JOIN LATERAL (
        SELECT p.id
        FROM ludy_projects.project_automation_proposal p
        WHERE p.org_id = m.org_id
          AND p.project_id = m.project_id
          AND p.milestone_id = m.id
          AND p.action_type = 'create_milestone_invoice_draft'
          AND p.status = 'pending'
          AND (p.expires_at IS NULL OR p.expires_at > pg_catalog.now())
        ORDER BY p.created_at DESC
        LIMIT 1
      ) prop ON true
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.project_id = ANY(${projectIds}::uuid[])
        AND m.status <> 'archived'
        AND m.retainer_period_key IS NOT NULL
        AND (
          m.retainer_period_key = ANY(${periodKeysToLoad}::text[])
          OR m.retainer_period_end_on::text = ANY(${priorEndDates}::text[])
        )
      ORDER BY m.created_at DESC`.execute(ctx.trx);

    const milestoneByProjectPeriod = new Map<string, ConsoleMilestoneRow>();
    const priorMilestoneByProjectEnd = new Map<string, ConsoleMilestoneRow>();
    let minTimeStartOn = monthlyWindow.startOn < quarterlyWindow.startOn ? monthlyWindow.startOn : quarterlyWindow.startOn;
    let maxTimeEndOn = monthlyWindow.endOn > quarterlyWindow.endOn ? monthlyWindow.endOn : quarterlyWindow.endOn;

    for (const m of milestoneRows) {
      if (m.retainer_period_key) {
        const key = `${m.project_id}:${m.retainer_period_key}`;
        if (!milestoneByProjectPeriod.has(key)) {
          milestoneByProjectPeriod.set(key, m);
        }
      }
      if (m.retainer_period_end_on && priorEndDates.includes(m.retainer_period_end_on)) {
        const key = `${m.project_id}:${m.retainer_period_end_on}`;
        if (!priorMilestoneByProjectEnd.has(key)) {
          priorMilestoneByProjectEnd.set(key, m);
        }
        if (m.retainer_period_start_on && m.retainer_period_start_on < minTimeStartOn) {
          minTimeStartOn = m.retainer_period_start_on;
        }
      }
    }

    const minCurrentStartOn =
      monthlyWindow.startOn < quarterlyWindow.startOn ? monthlyWindow.startOn : quarterlyWindow.startOn;
    const maxCurrentEndOn =
      monthlyWindow.endOn > quarterlyWindow.endOn ? monthlyWindow.endOn : quarterlyWindow.endOn;
    const minTimeStartIso = `${minTimeStartOn}T00:00:00+07:00`;
    const maxTimeEndExclusiveIso = `${addOneIsoDay(maxTimeEndOn)}T00:00:00+07:00`;

    const ownerIds = Array.from(
      new Set(projects.map((p) => p.owner_user_id).filter((id): id is string => id !== null)),
    );

    // Queries 3, 4, 5, 6 in parallel (total <= 6 SQL queries across the entire handler).
    const [{ rows: timeRows }, { rows: expenseRows }, { rows: sopReadinessRows }, ownerProfiles] =
      await Promise.all([
        // Query 3: Batched daily time + labor cost with mandatory LE task visibility check.
        sql<ConsoleDailyTimeRow>`
          SELECT
            te.project_id,
            (te.started_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS work_date,
            COALESCE(pg_catalog.sum(CASE WHEN te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS billable_minutes,
            COALESCE(pg_catalog.sum(CASE WHEN NOT te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS non_billable_minutes,
            COALESCE(
              pg_catalog.sum(
                pg_catalog.round(
                  (te.duration_minutes::numeric * COALESCE(te.cost_rate, p.default_hourly_cost_rate, 0)) / 60,
                  4
                )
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
            AND te.started_at >= ${minTimeStartIso}::timestamptz
            AND te.started_at < ${maxTimeEndExclusiveIso}::timestamptz
            AND (
              te.task_id IS NULL
              OR EXISTS (
                SELECT 1
                FROM ludy_kernel.task t
                WHERE t.org_id = te.org_id
                  AND t.id = te.task_id
              )
            )
          GROUP BY te.project_id, 2`.execute(ctx.trx),

        // Query 4: Batched direct project expenses in canonical retainer currency.
        sql<ConsoleDailyExpenseRow>`
          SELECT
            pe.project_id,
            pe.incurred_on::text AS work_date,
            COALESCE(pg_catalog.sum(pe.amount), 0)::text AS expense_amount
          FROM ludy_projects.project_expense pe
          JOIN ludy_projects.project p
            ON p.org_id = pe.org_id
           AND p.id = pe.project_id
           AND pe.currency = COALESCE(p.retainer_fee_currency, p.budget_currency, 'VND')
          WHERE pe.org_id = ${ctx.orgId}::uuid
            AND pe.project_id = ANY(${projectIds}::uuid[])
            AND pe.incurred_on >= ${minCurrentStartOn}::date
            AND pe.incurred_on <= ${maxCurrentEndOn}::date
          GROUP BY pe.project_id, 2`.execute(ctx.trx),

        // Query 5: Combined next-month SOP playbook & retainer template readiness (single UNION ALL).
        sql<ConsoleSopReadinessRow>`
          SELECT
            'playbook'::text AS kind,
            sp.project_id::text AS project_id,
            sp.id::text AS item_id,
            r.run_key AS run_key,
            NULL::text AS extra_key
          FROM ludy_projects.sop_playbook sp
          LEFT JOIN ludy_projects.sop_playbook_run r
            ON r.org_id = sp.org_id
           AND r.playbook_id = sp.id
           AND r.run_key = ANY(${nextRunKeys}::text[])
          WHERE sp.org_id = ${ctx.orgId}::uuid
            AND sp.project_id = ANY(${projectIds}::uuid[])
            AND sp.active = true
            AND pg_catalog.jsonb_typeof(sp.steps) = 'array'
            AND pg_catalog.jsonb_array_length(sp.steps) > 0
          UNION ALL
          SELECT
            'template'::text AS kind,
            pit.project_id::text AS project_id,
            pit.id::text AS item_id,
            NULL::text AS run_key,
            NULL::text AS extra_key
          FROM ludy_projects.project_issue_template pit
          WHERE pit.org_id = ${ctx.orgId}::uuid
            AND pit.project_id = ANY(${projectIds}::uuid[])
          UNION ALL
          SELECT DISTINCT
            'spawned_template'::text AS kind,
            pt.project_id::text AS project_id,
            (t.source_ref ->> 'templateId') AS item_id,
            NULL::text AS run_key,
            (t.source_ref ->> 'periodKey') AS extra_key
          FROM ludy_projects.project_task pt
          INNER JOIN ludy_kernel.task t
            ON t.org_id = pt.org_id
           AND t.id = pt.task_id
          WHERE pt.org_id = ${ctx.orgId}::uuid
            AND pt.project_id = ANY(${projectIds}::uuid[])
            AND t.source_ref ->> 'type' = 'projects.retainer_cycle'
            AND (t.source_ref ->> 'periodKey') = ANY(${nextPeriodKeys}::text[])
            AND t.source_ref ->> 'templateId' IS NOT NULL`.execute(ctx.trx),

        // Query 6: Project owner display profiles (skipped if no owner IDs).
        ownerIds.length > 0 ? memberProfilesMap(ctx.trx, ownerIds) : Promise.resolve(new Map()),
      ]);

    const timeByProject = new Map<string, ConsoleDailyTimeRow[]>();
    for (const row of timeRows) {
      let bucket = timeByProject.get(row.project_id);
      if (!bucket) {
        bucket = [];
        timeByProject.set(row.project_id, bucket);
      }
      bucket.push(row);
    }

    const expenseByProject = new Map<string, ConsoleDailyExpenseRow[]>();
    for (const row of expenseRows) {
      let bucket = expenseByProject.get(row.project_id);
      if (!bucket) {
        bucket = [];
        expenseByProject.set(row.project_id, bucket);
      }
      bucket.push(row);
    }

    const playbooksByProject = new Map<string, Map<string, Set<string>>>();
    const liveTemplatesByProject = new Map<string, Set<string>>();
    const spawnedTemplatesByProjectPeriod = new Map<string, Set<string>>();

    for (const row of sopReadinessRows) {
      if (row.kind === 'playbook') {
        let pbMap = playbooksByProject.get(row.project_id);
        if (!pbMap) {
          pbMap = new Map();
          playbooksByProject.set(row.project_id, pbMap);
        }
        let runs = pbMap.get(row.item_id);
        if (!runs) {
          runs = new Set();
          pbMap.set(row.item_id, runs);
        }
        if (row.run_key) runs.add(row.run_key);
      } else if (row.kind === 'template') {
        let tplSet = liveTemplatesByProject.get(row.project_id);
        if (!tplSet) {
          tplSet = new Set();
          liveTemplatesByProject.set(row.project_id, tplSet);
        }
        tplSet.add(row.item_id);
      } else if (row.kind === 'spawned_template' && row.extra_key) {
        const key = `${row.project_id}:${row.extra_key}`;
        let spawnedSet = spawnedTemplatesByProjectPeriod.get(key);
        if (!spawnedSet) {
          spawnedSet = new Set();
          spawnedTemplatesByProjectPeriod.set(key, spawnedSet);
        }
        spawnedSet.add(row.item_id);
      }
    }

    const counts = emptyCounts();
    let totalContractedHoursDec = ZERO;
    let totalLoggedHoursDec = ZERO;
    let totalOverageHoursDec = ZERO;
    let totalProjectedCarryOutDec = ZERO;
    let canManageAny = false;

    interface CurrencyAccumulator {
      projectCount: number;
      totalFee: Decimal;
      totalCost: Decimal;
      billedAmount: Decimal;
      unbilledFeeAmount: Decimal;
      totalLoggedMinutes: number;
    }
    const currencyBuckets = new Map<ProjectBudgetCurrency, CurrencyAccumulator>();

    const consoleRows: ProjectRetainerMonthEndRow[] = [];

    for (const project of projects) {
      const canManage = canManageProject(ctx.role, userId, project.owner_user_id);
      if (canManage) {
        canManageAny = true;
        counts.manageableProjects += 1;
      }

      const cadence: ProjectRetainerCadence = project.retainer_cadence ?? 'monthly';
      const cycleWindow = cadence === 'quarterly' ? quarterlyWindow : monthlyWindow;
      const nextCycleWindow = cadence === 'quarterly' ? quarterlyNextWindow : monthlyNextWindow;
      const priorEndOn = cadence === 'quarterly' ? quarterlyPriorEndOn : monthlyPriorEndOn;

      const currentMilestone = milestoneByProjectPeriod.get(`${project.id}:${cycleWindow.periodKey}`) ?? null;
      const nextMilestone = milestoneByProjectPeriod.get(`${project.id}:${nextCycleWindow.periodKey}`) ?? null;
      const priorMilestone = priorMilestoneByProjectEnd.get(`${project.id}:${priorEndOn}`) ?? null;

      const projectTimeRows = timeByProject.get(project.id) ?? [];
      let billableMinutes = 0;
      let nonBillableMinutes = 0;
      let laborCostDec = ZERO;
      for (const t of projectTimeRows) {
        if (t.work_date >= cycleWindow.startOn && t.work_date <= cycleWindow.endOn) {
          billableMinutes += Number(t.billable_minutes ?? 0);
          nonBillableMinutes += Number(t.non_billable_minutes ?? 0);
          laborCostDec = laborCostDec.plus(money(t.labor_cost_amount));
        }
      }

      const projectExpenseRows = expenseByProject.get(project.id) ?? [];
      let directExpenseDec = ZERO;
      for (const e of projectExpenseRows) {
        if (e.work_date >= cycleWindow.startOn && e.work_date <= cycleWindow.endOn) {
          directExpenseDec = directExpenseDec.plus(money(e.expense_amount));
        }
      }

      // Compute carryInHours: snapshot on materialized milestone, or deterministic preview from prior cycle.
      let carryInHours = '0.00';
      if (currentMilestone) {
        carryInHours = formatRetainerHoursOutput(currentMilestone.retainer_carry_in_hours) ?? '0.00';
      } else if (
        project.retainer_rollover_mode === 'carry_unused' &&
        priorMilestone &&
        priorMilestone.retainer_period_start_on &&
        priorMilestone.retainer_period_end_on
      ) {
        const priorBaseCap = priorMilestone.retainer_hours_cap_snapshot ?? project.retainer_hours_cap;
        if (priorBaseCap !== null) {
          const priorEffectiveCap = money(priorBaseCap)
            .plus(priorMilestone.retainer_carry_in_hours ? money(priorMilestone.retainer_carry_in_hours) : ZERO)
            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
            .toFixed(2);
          let priorBillableMinutes = 0;
          for (const t of projectTimeRows) {
            if (
              t.work_date >= priorMilestone.retainer_period_start_on &&
              t.work_date <= priorMilestone.retainer_period_end_on
            ) {
              priorBillableMinutes += Number(t.billable_minutes ?? 0);
            }
          }
          carryInHours = computeRetainerCarryInHours({
            rolloverMode: project.retainer_rollover_mode,
            previousEffectiveCapHours: priorEffectiveCap,
            previousUsedHours: minutesToHoursString(priorBillableMinutes),
            rolloverCapHours: formatRetainerHoursOutput(project.retainer_rollover_cap_hours),
          });
        }
      }

      const hoursCap = formatRetainerHoursOutput(
        currentMilestone?.retainer_hours_cap_snapshot ?? project.retainer_hours_cap,
      );
      const burn = computeRetainerCycleBurnSummary({
        hoursCap,
        carryInHours,
        billableMinutes,
        nonBillableMinutes,
        renewalOn: project.retainer_renewal_on,
        asOfDate,
      });

      const totalLoggedMinutes = billableMinutes + nonBillableMinutes;
      const totalLoggedHours = minutesToHoursString(totalLoggedMinutes);

      // Manager-only financial calculations (strictly redacted to null for non-managers).
      const canonicalCurrency: ProjectBudgetCurrency =
        currentMilestone?.billing_currency ??
        project.retainer_fee_currency ??
        project.budget_currency ??
        'VND';
      const rawFee = currentMilestone?.billable_amount ?? project.retainer_fee_amount;
      const feeDec = rawFee !== null ? money(rawFee) : null;
      const totalCostDec = laborCostDec.plus(directExpenseDec);
      const netMarginDec = feeDec !== null ? feeDec.minus(totalCostDec) : null;

      let feeAmount: string | null = null;
      let feeCurrency: ProjectBudgetCurrency | null = null;
      let laborCostAmount: string | null = null;
      let directExpenseAmount: string | null = null;
      let totalCostAmount: string | null = null;
      let netMarginAmount: string | null = null;
      let netMarginPct: string | null = null;
      let effectiveHourlyRate: string | null = null;
      let billingStatus: ProjectMilestoneBillingStatus | null = null;
      let billingProposalId: string | null = null;
      let financeDraftId: string | null = null;
      let billedAmount: string | null = null;
      let collectedAmount: string | null = null;
      let billingDueOn: string | null = null;
      let invoiceRef: string | null = null;
      let billingPending = false;
      let billingReadyToPropose = false;

      if (canManage) {
        feeCurrency = canonicalCurrency;
        feeAmount =
          feeDec !== null ? formatCurrencyAmount(feeDec, canonicalCurrency) : formatRetainerFeeOutput(rawFee);
        laborCostAmount = formatCurrencyAmount(laborCostDec, canonicalCurrency);
        directExpenseAmount = formatCurrencyAmount(directExpenseDec, canonicalCurrency);
        totalCostAmount = formatCurrencyAmount(totalCostDec, canonicalCurrency);
        netMarginAmount = netMarginDec !== null ? formatCurrencyAmount(netMarginDec, canonicalCurrency) : null;
        if (feeDec !== null && feeDec.gt(ZERO) && netMarginDec !== null) {
          netMarginPct = netMarginDec.mul(HUNDRED).div(feeDec).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
        }
        if (feeDec !== null && totalLoggedMinutes > 0) {
          effectiveHourlyRate = formatCurrencyAmount(feeDec.mul(SIXTY).div(totalLoggedMinutes), canonicalCurrency);
        }

        if (currentMilestone) {
          const activePropId = currentMilestone.active_proposal_id;
          const resolvedStatus: ProjectMilestoneBillingStatus =
            activePropId !== null && currentMilestone.billing_status === 'none'
              ? 'invoice_proposed'
              : currentMilestone.billing_status;
          billingStatus = resolvedStatus;
          billingProposalId =
            activePropId ??
            (resolvedStatus === 'invoice_proposed' ? currentMilestone.billing_proposal_id : null);
          financeDraftId = currentMilestone.finance_draft_id;
          billedAmount = formatMilestoneMoneyOutput(currentMilestone.billed_amount);
          collectedAmount = formatMilestoneMoneyOutput(currentMilestone.collected_amount);
          billingDueOn = currentMilestone.billing_due_on;
          invoiceRef = currentMilestone.invoice_ref;

          const isBilledOrCollected =
            resolvedStatus === 'invoiced' ||
            resolvedStatus === 'partially_collected' ||
            resolvedStatus === 'collected' ||
            currentMilestone.finance_draft_id !== null;
          const hasPositiveBillable =
            currentMilestone.billable_amount !== null && money(currentMilestone.billable_amount).gt(ZERO);

          billingPending = hasPositiveBillable && !isBilledOrCollected;
          billingReadyToPropose =
            hasPositiveBillable &&
            !isBilledOrCollected &&
            billingProposalId === null &&
            resolvedStatus !== 'invoice_proposed';

          if (feeDec !== null || totalCostDec.gt(ZERO)) {
            let acc = currencyBuckets.get(canonicalCurrency);
            if (!acc) {
              acc = {
                projectCount: 0,
                totalFee: ZERO,
                totalCost: ZERO,
                billedAmount: ZERO,
                unbilledFeeAmount: ZERO,
                totalLoggedMinutes: 0,
              };
              currencyBuckets.set(canonicalCurrency, acc);
            }
            acc.projectCount += 1;
            if (feeDec !== null) acc.totalFee = acc.totalFee.plus(feeDec);
            acc.totalCost = acc.totalCost.plus(totalCostDec);
            acc.totalLoggedMinutes += totalLoggedMinutes;

            if (currentMilestone.billed_amount !== null && money(currentMilestone.billed_amount).gt(ZERO)) {
              acc.billedAmount = acc.billedAmount.plus(money(currentMilestone.billed_amount));
            } else if (isBilledOrCollected && feeDec !== null) {
              acc.billedAmount = acc.billedAmount.plus(feeDec);
            }
            if (!isBilledOrCollected && feeDec !== null) {
              acc.unbilledFeeAmount = acc.unbilledFeeAmount.plus(feeDec);
            }
          }
        } else if (feeDec !== null || totalCostDec.gt(ZERO)) {
          let acc = currencyBuckets.get(canonicalCurrency);
          if (!acc) {
            acc = {
              projectCount: 0,
              totalFee: ZERO,
              totalCost: ZERO,
              billedAmount: ZERO,
              unbilledFeeAmount: ZERO,
              totalLoggedMinutes: 0,
            };
            currencyBuckets.set(canonicalCurrency, acc);
          }
          acc.projectCount += 1;
          if (feeDec !== null) {
            acc.totalFee = acc.totalFee.plus(feeDec);
            acc.unbilledFeeAmount = acc.unbilledFeeAmount.plus(feeDec);
          }
          acc.totalCost = acc.totalCost.plus(totalCostDec);
          acc.totalLoggedMinutes += totalLoggedMinutes;
        }
      }

      const cycleElapsedRatio =
        cadence === 'monthly'
          ? monthWindow.elapsedMonthRatio
          : computeCycleElapsedRatio(cycleWindow.startOn, cycleWindow.endOn, asOfDate);

      // Defense in depth: pass netMarginAmount: null for non-managers so health badge never leaks negative margin.
      const health = classifyRetainerMonthEndHealth({
        milestoneMaterialized: currentMilestone !== null,
        effectiveCapHours: burn.effectiveCapHours,
        usedBillableHours: burn.usedBillableHours,
        burnPct: burn.burnPct,
        elapsedMonthRatio: cycleElapsedRatio,
        rolloverMode: project.retainer_rollover_mode,
        rolloverCapHours: formatRetainerHoursOutput(project.retainer_rollover_cap_hours),
        netMarginAmount: canManage ? netMarginAmount : null,
      });

      // Next-month SOP & template readiness.
      const nextRunKey = `retainer-ops:${nextCycleWindow.periodKey}`;
      const projectPlaybooks = playbooksByProject.get(project.id);
      const activePlaybookCount = projectPlaybooks ? projectPlaybooks.size : 0;
      let spawnedPlaybookCount = 0;
      if (projectPlaybooks) {
        for (const runKeys of projectPlaybooks.values()) {
          if (runKeys.has(nextRunKey)) spawnedPlaybookCount += 1;
        }
      }
      const pendingPlaybookCount = Math.max(0, activePlaybookCount - spawnedPlaybookCount);

      const liveTemplates = liveTemplatesByProject.get(project.id) ?? new Set<string>();
      const configuredTemplates = Array.from(
        new Set((project.retainer_template_ids ?? []).slice(0, PROJECT_RETAINER_TEMPLATE_IDS_MAX)),
      ).filter((id) => liveTemplates.has(id));
      const spawnedTemplates =
        spawnedTemplatesByProjectPeriod.get(`${project.id}:${nextCycleWindow.periodKey}`) ?? new Set<string>();
      const configuredTemplateCount = configuredTemplates.length;
      const spawnedTemplateCount = configuredTemplates.filter((id) => spawnedTemplates.has(id)).length;
      const pendingTemplateCount = Math.max(0, configuredTemplateCount - spawnedTemplateCount);

      const totalSources = activePlaybookCount + configuredTemplateCount;
      const totalPendingSources = pendingPlaybookCount + pendingTemplateCount;
      const totalSpawnedSources = spawnedPlaybookCount + spawnedTemplateCount;
      let nextMonthSopStatus: ProjectRetainerNextMonthSopStatus;
      if (totalSources === 0) {
        nextMonthSopStatus = 'none';
      } else if (totalPendingSources === 0) {
        nextMonthSopStatus = 'ready';
      } else if (totalSpawnedSources === 0) {
        nextMonthSopStatus = 'pending';
      } else {
        nextMonthSopStatus = 'partial';
      }

      // Accumulate org-wide counts.
      counts.totalProjects += 1;
      if (health.healthStatus === 'over_serviced') counts.overServicedCount += 1;
      else if (health.healthStatus === 'near_cap') counts.nearCapCount += 1;
      else if (health.healthStatus === 'under_utilized_churn_risk') counts.underUtilizedCount += 1;
      else if (health.healthStatus === 'healthy') counts.healthyCount += 1;
      else counts.unmaterializedCount += 1;

      if (billingPending) counts.billingPendingCount += 1;
      if (billingReadyToPropose) counts.billingReadyToProposeCount += 1;
      if (totalPendingSources > 0) counts.sopPendingCount += 1;
      if (nextMilestone === null) counts.nextMonthUnrolledCount += 1;

      if (burn.effectiveCapHours !== null) {
        totalContractedHoursDec = totalContractedHoursDec.plus(money(burn.effectiveCapHours));
      }
      totalLoggedHoursDec = totalLoggedHoursDec.plus(money(totalLoggedHours));
      totalOverageHoursDec = totalOverageHoursDec.plus(money(health.overageHours));
      totalProjectedCarryOutDec = totalProjectedCarryOutDec.plus(money(health.projectedCarryOutHours));

      const ownerProfile = project.owner_user_id ? ownerProfiles.get(project.owner_user_id) : undefined;

      consoleRows.push({
        projectId: project.id,
        projectName: project.name,
        projectStatus: project.status,
        visibility: project.visibility,
        canManage,
        clientPartyId: project.client_party_id,
        clientPartyName: project.client_party_name,
        ownerUserId: project.owner_user_id,
        ownerName: ownerProfile?.displayName ?? null,
        cadence,
        cadenceConfigured: project.retainer_cadence !== null,
        periodKey: cycleWindow.periodKey,
        startOn: cycleWindow.startOn,
        endOn: cycleWindow.endOn,
        nextPeriodKey: nextCycleWindow.periodKey,
        nextCycleStartOn: nextCycleWindow.startOn,
        rolloverMode: project.retainer_rollover_mode,
        rolloverCapHours: formatRetainerHoursOutput(project.retainer_rollover_cap_hours),
        autoRollover: project.retainer_auto_rollover,
        renewalOn: project.retainer_renewal_on,
        daysUntilRenewal: burn.daysUntilRenewal,
        renewalStatus: burn.renewalStatus,
        milestoneId: currentMilestone?.id ?? null,
        milestoneName: currentMilestone?.name ?? null,
        milestoneMaterialized: currentMilestone !== null,
        nextMilestoneId: nextMilestone?.id ?? null,
        nextMilestoneMaterialized: nextMilestone !== null,
        hoursCap,
        carryInHours,
        effectiveCapHours: burn.effectiveCapHours,
        billableMinutes,
        nonBillableMinutes,
        usedBillableHours: burn.usedBillableHours,
        usedNonBillableHours: burn.usedNonBillableHours,
        totalLoggedHours,
        unusedHours: health.unusedHours,
        overageHours: health.overageHours,
        projectedCarryOutHours: health.projectedCarryOutHours,
        burnPct: burn.burnPct,
        healthStatus: health.healthStatus,
        feeAmount,
        feeCurrency,
        laborCostAmount,
        directExpenseAmount,
        totalCostAmount,
        netMarginAmount,
        netMarginPct,
        effectiveHourlyRate,
        billingStatus,
        billingProposalId,
        financeDraftId,
        billedAmount,
        collectedAmount,
        billingDueOn,
        invoiceRef,
        billingPending,
        billingReadyToPropose,
        activePlaybookCount,
        spawnedPlaybookCount,
        pendingPlaybookCount,
        configuredTemplateCount,
        spawnedTemplateCount,
        pendingTemplateCount,
        nextMonthSopStatus,
      });
    }

    counts.totalContractedHours = formatHours(totalContractedHoursDec);
    counts.totalLoggedHours = formatHours(totalLoggedHoursDec);
    counts.totalOverageHours = formatHours(totalOverageHoursDec);
    counts.totalProjectedCarryOutHours = formatHours(totalProjectedCarryOutDec);

    const totalsByCurrency: ProjectRetainerMonthEndCurrencyKpi[] = [];
    for (const currency of CURRENCY_ORDER) {
      const acc = currencyBuckets.get(currency);
      if (!acc) continue;
      const totalNetMargin = acc.totalFee.minus(acc.totalCost);
      const netMarginPct = acc.totalFee.gt(ZERO)
        ? totalNetMargin.mul(HUNDRED).div(acc.totalFee).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1)
        : null;
      const effectiveHourlyRate =
        acc.totalFee.gt(ZERO) && acc.totalLoggedMinutes > 0
          ? formatCurrencyAmount(acc.totalFee.mul(SIXTY).div(acc.totalLoggedMinutes), currency)
          : null;
      totalsByCurrency.push({
        currency,
        projectCount: acc.projectCount,
        totalFeeAmount: formatCurrencyAmount(acc.totalFee, currency),
        totalCostAmount: formatCurrencyAmount(acc.totalCost, currency),
        totalNetMarginAmount: formatCurrencyAmount(totalNetMargin, currency),
        netMarginPct,
        billedAmount: formatCurrencyAmount(acc.billedAmount, currency),
        unbilledFeeAmount: formatCurrencyAmount(acc.unbilledFeeAmount, currency),
        effectiveHourlyRate,
      });
    }

    return {
      asOfDate,
      billingMonth: monthWindow.billingMonth,
      startOn: monthWindow.startOn,
      endOn: monthWindow.endOn,
      nextBillingMonth: monthWindow.nextBillingMonth,
      elapsedMonthRatio: monthWindow.elapsedMonthRatio,
      elapsedMonthPct: monthWindow.elapsedMonthPct,
      canManageAny,
      counts,
      totalsByCurrency,
      rows: consoleRows,
      truncated,
    };
  },
});

export const projectRetainerBatchMonthEndRollover = defineCommand({
  name: 'projects.retainer.batch_month_end_rollover',
  input: zProjectRetainerBatchMonthEndRolloverInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Delegates per-project writes across ludy_projects.{project,project_milestone,project_task,project_task_label}
  // and ludy_kernel.task via executeRetainerRolloverForProject.
  handler: async (ctx, input): Promise<ProjectRetainerBatchMonthEndRolloverResult> => {
    const userId = userOf(ctx.actor);
    const target: ProjectRetainerBatchRolloverTarget = input.target ?? 'next_month';
    const monthWindow = resolveBillingMonthWindow(input.billingMonth);
    const targetDateOn = target === 'current_month' ? monthWindow.startOn : `${monthWindow.nextBillingMonth}-01`;
    const sortedProjectIds = canonicalUniqueSortedIds(input.projectIds);

    // 1. Acquire advisory locks in canonical ascending projectId order to prevent deadlocks.
    for (const projectId of sortedProjectIds) {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`projects.retainer.rollover:${ctx.orgId}:${projectId}`}, 0))`.execute(
        ctx.trx,
      );
    }

    // 2. Pre-validate every project atomically (RBAC + non-archived) before writing anything.
    const projectsById = new Map<string, ProjectRow>();
    for (const projectId of sortedProjectIds) {
      const project = await loadProject(ctx.trx, ctx.orgId, projectId, false);
      assertCanManage(ctx, project, userId);
      assertNotArchived(project);
      projectsById.set(projectId, project);
    }

    // 3. Execute idempotent rollover per project in ascending projectId order.
    let createdCount = 0;
    let alreadyMaterializedCount = 0;
    let skippedCount = 0;
    const items: ProjectRetainerBatchMonthEndRolloverItem[] = [];

    for (const projectId of sortedProjectIds) {
      const project = projectsById.get(projectId)!;
      if (project.billing_mode !== 'retainer') {
        skippedCount += 1;
        items.push({
          projectId,
          status: 'skipped_not_retainer',
          periodKey: null,
          milestoneId: null,
          carryInHours: null,
          tasksCreated: 0,
        });
        continue;
      }
      if (project.retainer_cadence === null) {
        skippedCount += 1;
        items.push({
          projectId,
          status: 'skipped_cadence_unset',
          periodKey: null,
          milestoneId: null,
          carryInHours: null,
          tasksCreated: 0,
        });
        continue;
      }

      const res = await executeRetainerRolloverForProject(
        ctx,
        {
          projectId,
          targetDateOn,
          spawnTasks: input.spawnTasks ?? true,
        },
        { skipAdvisoryLock: true, skipAudit: true },
      );

      let status: ProjectRetainerBatchRolloverItemStatus;
      if (res.reason === 'created') {
        status = 'created';
        createdCount += 1;
      } else if (res.reason === 'already_exists') {
        status = 'already_materialized';
        alreadyMaterializedCount += 1;
      } else if (res.reason === 'overlaps_existing') {
        status = 'overlaps_existing';
        skippedCount += 1;
      } else if (res.reason === 'renewal_expired') {
        status = 'renewal_expired';
        skippedCount += 1;
      } else {
        status = 'skipped_inactive';
        skippedCount += 1;
      }

      items.push({
        projectId,
        status,
        periodKey: res.periodKey,
        milestoneId: res.milestoneId,
        carryInHours: res.carryInHours,
        tasksCreated: res.tasksCreated,
      });
    }

    ctx.audit({
      billingMonth: monthWindow.billingMonth,
      target,
      targetDateOn,
      projectCount: sortedProjectIds.length,
      createdCount,
      alreadyMaterializedCount,
      skippedCount,
    });

    return {
      billingMonth: monthWindow.billingMonth,
      target,
      targetDateOn,
      createdCount,
      alreadyMaterializedCount,
      skippedCount,
      items,
    };
  },
});

interface ActivePlaybookCandidate {
  id: string;
  project_id: string;
  steps: unknown;
}

export const projectRetainerBatchSpawnNextMonthTasks = defineCommand({
  name: 'projects.retainer.batch_spawn_next_month_tasks',
  input: zProjectRetainerBatchSpawnNextMonthTasksInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Calls executeSopPlaybookRun (ctx.run kernel.task.create) and clones retainer_template_ids idempotently.
  handler: async (ctx, input): Promise<ProjectRetainerBatchSpawnNextMonthTasksResult> => {
    const userId = userOf(ctx.actor);
    const monthWindow = resolveBillingMonthWindow(input.billingMonth);
    const sortedProjectIds = canonicalUniqueSortedIds(input.projectIds);

    // 1. Acquire advisory locks in canonical ascending projectId order.
    for (const projectId of sortedProjectIds) {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`projects.retainer.ops_spawn:${ctx.orgId}:${projectId}`}, 0))`.execute(
        ctx.trx,
      );
    }

    // 2. Pre-validate every project atomically (RBAC + non-archived) without locking project rows yet.
    const projectsById = new Map<string, ProjectRow>();
    for (const projectId of sortedProjectIds) {
      const project = await loadProject(ctx.trx, ctx.orgId, projectId, false);
      assertCanManage(ctx, project, userId);
      assertNotArchived(project);
      projectsById.set(projectId, project);
    }

    // 3. Load active project-bound SOP playbooks and pre-lock referenced positions in ascending ID order
    //    BEFORE any project row lock, preserving global position -> project lock order across the batch.
    const { rows: activePlaybooks } = await sql<ActivePlaybookCandidate>`
      SELECT id, project_id, steps
      FROM ludy_projects.sop_playbook
      WHERE org_id = ${ctx.orgId}::uuid
        AND project_id = ANY(${sortedProjectIds}::uuid[])
        AND active = true
        AND pg_catalog.jsonb_typeof(steps) = 'array'
        AND pg_catalog.jsonb_array_length(steps) > 0
      ORDER BY project_id ASC, id ASC`.execute(ctx.trx);

    const playbooksByProject = new Map<string, ActivePlaybookCandidate[]>();
    const positionIdsToLock = new Set<string>();
    for (const pb of activePlaybooks) {
      let list = playbooksByProject.get(pb.project_id);
      if (!list) {
        list = [];
        playbooksByProject.set(pb.project_id, list);
      }
      list.push(pb);
      for (const step of parseStoredSteps(pb.steps)) {
        if (step.defaultAssigneePositionId) {
          positionIdsToLock.add(step.defaultAssigneePositionId);
        }
      }
    }

    if (positionIdsToLock.size > 0) {
      const sortedPositionIds = Array.from(positionIdsToLock).sort();
      await ctx.trx
        .selectFrom('ludy_kernel.position')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', sortedPositionIds)
        .orderBy('id', 'asc')
        .forUpdate()
        .execute();
    }

    // 4. Spawn next-month SOP playbooks + retainer_template_ids idempotently per project.
    let spawnedProjectCount = 0;
    let alreadySpawnedProjectCount = 0;
    let noSourceProjectCount = 0;
    let totalPlaybooksRun = 0;
    let totalTemplatesSpawned = 0;
    let totalTasksCreated = 0;
    const items: ProjectRetainerBatchSpawnNextMonthTasksItem[] = [];

    for (const projectId of sortedProjectIds) {
      const project = projectsById.get(projectId)!;
      const cadence: ProjectRetainerCadence = project.retainer_cadence ?? 'monthly';
      const currentWindow = resolveRetainerPeriodWindow(monthWindow.startOn, cadence);
      const nextWindow = resolveRetainerPeriodWindow(currentWindow.nextCycleOn, cadence);
      const nextPeriodKey = nextWindow.periodKey;
      const runKey = `retainer-ops:${nextPeriodKey}`;

      let playbooksRun = 0;
      let playbooksSkipped = 0;
      let templatesSpawned = 0;
      let templatesSkipped = 0;
      let projectTasksCreated = 0;

      const projectPlaybooks = playbooksByProject.get(projectId) ?? [];
      for (const pb of projectPlaybooks) {
        const res = await executeSopPlaybookRun(
          ctx,
          {
            playbookId: pb.id,
            targetProjectId: projectId,
            baseDateOn: nextWindow.startOn,
            runKey,
          },
          { skipAudit: true },
        );
        if (res.created) {
          playbooksRun += 1;
          projectTasksCreated += res.taskIds.length;
        } else {
          playbooksSkipped += 1;
        }
      }

      const configuredTemplateIds = Array.from(
        new Set((project.retainer_template_ids ?? []).slice(0, PROJECT_RETAINER_TEMPLATE_IDS_MAX)),
      );

      if (configuredTemplateIds.length > 0) {
        const templateRows = await ctx.trx
          .selectFrom('ludy_projects.project_issue_template')
          .select(['id', 'name', 'issue_type', 'default_priority', 'default_label_ids', 'title_prefix', 'body_template'])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', projectId)
          .where('id', 'in', configuredTemplateIds)
          .execute();

        const templateById = new Map(templateRows.map((row) => [row.id, row]));
        const liveOrderedTemplates = configuredTemplateIds
          .map((id) => templateById.get(id))
          .filter((row): row is NonNullable<typeof row> => row !== undefined);

        if (liveOrderedTemplates.length > 0) {
          const [existingSpawnedRows, nextMilestone] = await Promise.all([
            sql<{ template_id: string }>`
              SELECT DISTINCT (t.source_ref ->> 'templateId') AS template_id
              FROM ludy_projects.project_task pt
              INNER JOIN ludy_kernel.task t
                ON t.org_id = pt.org_id
               AND t.id = pt.task_id
              WHERE pt.org_id = ${ctx.orgId}::uuid
                AND pt.project_id = ${projectId}::uuid
                AND t.source_ref ->> 'type' = 'projects.retainer_cycle'
                AND t.source_ref ->> 'periodKey' = ${nextPeriodKey}
                AND t.source_ref ->> 'templateId' IS NOT NULL`.execute(ctx.trx),
            ctx.trx
              .selectFrom('ludy_projects.project_milestone')
              .select('id')
              .where('org_id', '=', ctx.orgId)
              .where('project_id', '=', projectId)
              .where('retainer_period_key', '=', nextPeriodKey)
              .where('status', '<>', 'archived')
              .limit(1)
              .executeTakeFirst(),
          ]);

          const alreadySpawnedIds = new Set(existingSpawnedRows.rows.map((r) => r.template_id));
          const templatesToCreate = liveOrderedTemplates.filter((tpl) => !alreadySpawnedIds.has(tpl.id));
          templatesSkipped = liveOrderedTemplates.length - templatesToCreate.length;

          if (templatesToCreate.length > 0) {
            // Lock project row while allocating sequential task numbers and inserting project tasks.
            const lockedProject = await loadProject(ctx.trx, ctx.orgId, projectId, true);
            assertCanManage(ctx, lockedProject, userId);
            assertNotArchived(lockedProject);

            const hasAnyLabels = templatesToCreate.some((tpl) => (tpl.default_label_ids?.length ?? 0) > 0);
            const [columns, liveLabels, allocatedNumbers] = await Promise.all([
              loadProjectColumns(ctx.trx, ctx.orgId, projectId, false),
              hasAnyLabels
                ? ctx.trx
                    .selectFrom('ludy_projects.project_label')
                    .select('id')
                    .where('org_id', '=', ctx.orgId)
                    .where('project_id', '=', projectId)
                    .execute()
                : Promise.resolve<Array<{ id: string }>>([]),
              allocateProjectTaskNumbers(ctx.trx, ctx.orgId, projectId, templatesToCreate.length, ctx.now),
            ]);

            const todoColumnId = columns.length > 0 ? resolveTaskColumnId(columns, null, 'todo') : null;
            const liveLabelSet = new Set(liveLabels.map((l) => l.id));
            const dueInstant = new Date(todoDueInstant(nextWindow.endOn, '23:59', DEFAULT_TIME_ZONE));

            for (let i = 0; i < templatesToCreate.length; i += 1) {
              const tpl = templatesToCreate[i]!;
              const title = buildClonedTemplateTaskTitle(tpl, nextPeriodKey);
              const insertedTask = await ctx.trx
                .insertInto('ludy_kernel.task')
                .values({
                  org_id: ctx.orgId,
                  title,
                  description: tpl.body_template,
                  assignee_position_id: null,
                  legal_entity_id: null,
                  status: 'todo',
                  due: dueInstant,
                  source: 'human',
                  source_ref: JSON.stringify({
                    type: 'projects.retainer_cycle',
                    id: nextMilestone?.id ?? null,
                    periodKey: nextPeriodKey,
                    templateId: tpl.id,
                  }),
                  created_by_type: 'user',
                  tainted: false,
                  created_at: ctx.now,
                  updated_at: ctx.now,
                })
                .returning('id')
                .executeTakeFirstOrThrow();

              const insertedPt = await ctx.trx
                .insertInto('ludy_projects.project_task')
                .values({
                  org_id: ctx.orgId,
                  project_id: projectId,
                  task_id: insertedTask.id,
                  task_number: allocatedNumbers[i] ?? null,
                  column_id: todoColumnId,
                  start_on: nextWindow.startOn,
                  priority: tpl.default_priority as ProjectTaskPriority,
                  issue_type: tpl.issue_type as ProjectTaskIssueType,
                  milestone_id: nextMilestone?.id ?? null,
                  added_by: userId,
                  created_at: ctx.now,
                })
                .returning('id')
                .executeTakeFirstOrThrow();

              const validLabelIds = (tpl.default_label_ids ?? []).filter((id) => liveLabelSet.has(id));
              if (validLabelIds.length > 0) {
                await syncTaskLabels(ctx.trx, ctx.orgId, projectId, insertedPt.id, ctx.now, validLabelIds);
              }
              await ctx.emit('projects.task.created', {
                projectId,
                taskId: insertedTask.id,
                via: 'projects.retainer_ops',
              });
              templatesSpawned += 1;
              projectTasksCreated += 1;
            }
          }
        }
      }

      const totalSourcesForProject = playbooksRun + playbooksSkipped + templatesSpawned + templatesSkipped;
      let status: ProjectRetainerBatchSpawnItemStatus;
      if (totalSourcesForProject === 0) {
        status = 'no_sources';
        noSourceProjectCount += 1;
      } else if (playbooksRun + templatesSpawned > 0) {
        status = 'spawned';
        spawnedProjectCount += 1;
      } else {
        status = 'already_spawned';
        alreadySpawnedProjectCount += 1;
      }

      totalPlaybooksRun += playbooksRun;
      totalTemplatesSpawned += templatesSpawned;
      totalTasksCreated += projectTasksCreated;

      items.push({
        projectId,
        nextPeriodKey,
        runKey,
        status,
        playbooksRun,
        playbooksSkipped,
        templatesSpawned,
        templatesSkipped,
        tasksCreated: projectTasksCreated,
      });
    }

    ctx.audit({
      billingMonth: monthWindow.billingMonth,
      projectCount: sortedProjectIds.length,
      spawnedProjectCount,
      alreadySpawnedProjectCount,
      noSourceProjectCount,
      totalPlaybooksRun,
      totalTemplatesSpawned,
      totalTasksCreated,
    });

    return {
      billingMonth: monthWindow.billingMonth,
      spawnedProjectCount,
      alreadySpawnedProjectCount,
      noSourceProjectCount,
      totalPlaybooksRun,
      totalTemplatesSpawned,
      totalTasksCreated,
      items,
    };
  },
});

interface BatchBillingMilestoneMeta {
  id: string;
  project_id: string;
  status: string;
  billable_amount: string | null;
  billing_currency: ProjectBudgetCurrency;
  billing_status: ProjectMilestoneBillingStatus;
  billing_proposal_id: string | null;
  finance_draft_id: string | null;
}

export const projectRetainerBatchRequestBillingProposals = defineCommand({
  name: 'projects.retainer.batch_request_billing_proposals',
  input: zProjectRetainerBatchRequestBillingProposalsInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(projectsManifest.tables, 'ludy_projects', 'project_milestone', [
      'billing_status',
      'billing_proposal_id',
      'updated_at',
    ]),
    tableWrite(projectsManifest.tables, 'ludy_projects', 'project_automation_proposal', [
      'org_id',
      'project_id',
      'milestone_id',
      'action_type',
      'title',
      'reason',
      'payload',
      'status',
      'tainted',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  // Creates strictly pending project_automation_proposal (create_milestone_invoice_draft) rows via
  // executeMilestoneRequestBillingProposal; never auto-approves or posts finance invoices/vouchers.
  handler: async (ctx, input): Promise<ProjectRetainerBatchRequestBillingProposalsResult> => {
    const userId = userOf(ctx.actor);
    const sortedMilestoneIds = canonicalUniqueSortedIds(input.milestoneIds);

    // 1. Resolve all requested milestones in ctx.orgId; reject 404 if any milestone is missing or cross-org.
    const rawMilestones = (await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select([
        'id',
        'project_id',
        'status',
        'billable_amount',
        'billing_currency',
        'billing_status',
        'billing_proposal_id',
        'finance_draft_id',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', sortedMilestoneIds)
      .execute()) as BatchBillingMilestoneMeta[];

    if (rawMilestones.length !== sortedMilestoneIds.length) {
      throw new DomainError('MILESTONE_NOT_FOUND', 404, 'Không tìm thấy một hoặc nhiều cột mốc trong tổ chức');
    }

    // 2. Acquire advisory locks in canonical ascending projectId order.
    const sortedProjectIds = canonicalUniqueSortedIds(rawMilestones.map((m) => m.project_id));
    for (const projectId of sortedProjectIds) {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`projects.retainer.billing_proposal:${ctx.orgId}:${projectId}`}, 0))`.execute(
        ctx.trx,
      );
    }

    // 3. Pre-validate every parent project atomically (RBAC + non-archived) before creating any proposal.
    for (const projectId of sortedProjectIds) {
      const project = await loadProject(ctx.trx, ctx.orgId, projectId, 'share');
      assertCanManage(ctx, project, userId);
      assertNotArchived(project);
    }

    // 4. Process milestones in canonical ascending (project_id, id) order to prevent AB-BA lock inversion.
    const orderedMilestones = [...rawMilestones].sort((a, b) => {
      if (a.project_id !== b.project_id) return a.project_id < b.project_id ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    let createdCount = 0;
    let alreadyProposedCount = 0;
    let alreadyInvoicedCount = 0;
    let skippedCount = 0;
    const items: ProjectRetainerBatchRequestBillingProposalsItem[] = [];

    for (const milestone of orderedMilestones) {
      if (milestone.status === 'archived') {
        skippedCount += 1;
        items.push({
          milestoneId: milestone.id,
          projectId: milestone.project_id,
          status: 'skipped_archived',
          proposalId: null,
        });
        continue;
      }
      if (milestone.billable_amount === null || money(milestone.billable_amount).lessThanOrEqualTo(ZERO)) {
        skippedCount += 1;
        items.push({
          milestoneId: milestone.id,
          projectId: milestone.project_id,
          status: 'skipped_not_billable',
          proposalId: null,
        });
        continue;
      }
      if (
        milestone.finance_draft_id !== null ||
        milestone.billing_status === 'invoiced' ||
        milestone.billing_status === 'partially_collected' ||
        milestone.billing_status === 'collected'
      ) {
        alreadyInvoicedCount += 1;
        items.push({
          milestoneId: milestone.id,
          projectId: milestone.project_id,
          status: 'already_invoiced',
          proposalId: milestone.billing_proposal_id,
        });
        continue;
      }

      try {
        const res = await executeMilestoneRequestBillingProposal(
          ctx,
          {
            projectId: milestone.project_id,
            milestoneId: milestone.id,
            vatRate: input.vatRate ?? '8%',
            createPaymentIntent:
              milestone.billing_currency === 'VND' ? Boolean(input.createPaymentIntent) : false,
          },
          { skipAudit: true },
        );
        const status: ProjectRetainerBatchBillingItemStatus = res.reused ? 'already_proposed' : 'created';
        if (res.reused) alreadyProposedCount += 1;
        else createdCount += 1;
        items.push({
          milestoneId: milestone.id,
          projectId: milestone.project_id,
          status,
          proposalId: res.proposalId,
        });
      } catch (error) {
        if (error instanceof DomainError && error.code === 'MILESTONE_ALREADY_INVOICED') {
          alreadyInvoicedCount += 1;
          items.push({
            milestoneId: milestone.id,
            projectId: milestone.project_id,
            status: 'already_invoiced',
            proposalId: milestone.billing_proposal_id,
          });
          continue;
        }
        throw error;
      }
    }

    ctx.audit({
      milestoneCount: sortedMilestoneIds.length,
      createdCount,
      alreadyProposedCount,
      alreadyInvoicedCount,
      skippedCount,
      vatRate: input.vatRate ?? '8%',
      createPaymentIntent: Boolean(input.createPaymentIntent),
    });

    return {
      createdCount,
      alreadyProposedCount,
      alreadyInvoicedCount,
      skippedCount,
      items,
    };
  },
});

export const projectRetainerOpsCommands = [
  projectRetainerBatchMonthEndRollover,
  projectRetainerBatchSpawnNextMonthTasks,
  projectRetainerBatchRequestBillingProposals,
];

export const projectRetainerOpsQueries = [projectRetainerMonthEndConsole];
