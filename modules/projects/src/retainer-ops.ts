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
  PROJECT_RETAINER_MONTH_END_BRIEF_BOTTLENECKS_MAX,
  PROJECT_RETAINER_MONTH_END_BRIEF_CHURN_RISK_MAX,
  PROJECT_RETAINER_MONTH_END_BRIEF_CURRENCIES_MAX,
  PROJECT_RETAINER_MONTH_END_BRIEF_OVER_SERVICED_MAX,
  PROJECT_RETAINER_TEMPLATE_IDS_MAX,
  isGlobalPack,
  tableWrite,
  todoDueInstant,
  vietnamToday,
  zProjectRetainerBatchMonthEndRolloverInput,
  zProjectRetainerBatchRequestBillingProposalsInput,
  zProjectRetainerBatchSpawnNextMonthTasksInput,
  zProjectRetainerMonthEndBriefInputsQueryInput,
  zProjectRetainerMonthEndConsoleInput,
  type LocalizationPack,
  type ProjectBudgetCurrency,
  type ProjectMilestoneBillingStatus,
  type ProjectMilestoneVatRate,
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
  type ProjectRetainerBriefChurnRiskItem,
  type ProjectRetainerBriefCollectionBottleneckItem,
  type ProjectRetainerBriefCounts,
  type ProjectRetainerBriefCurrencyTotal,
  type ProjectRetainerBriefOverServicedItem,
  type ProjectRetainerCadence,
  type ProjectRetainerMonthEndBriefBottleneckKind,
  type ProjectRetainerMonthEndConsoleInput,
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
  addProjectCalendarDaysIso,
  classifyRetainerMonthEndHealth,
  computeNextSopPlaybookRunOn,
  computeRetainerCarryInHours,
  computeRetainerCycleBurnSummary,
  defaultSalesVatRate,
  formatSopPlaybookPeriodKey,
  money,
  reducedRateApplies,
  resolveBillingMonthWindow,
  resolveRetainerPeriodWindow,
  type DecimalValue,
} from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { loadProjectColumns, resolveTaskColumnId } from './columns.ts';
import { allocateProjectTaskNumbers } from './github.ts';
import { syncTaskLabels } from './labels.ts';
import { projectsManifest } from './manifest.ts';
import { executeMilestoneRequestBillingProposalCore } from './milestone-billing-bridge.ts';
import { loadProjectsUpcomingCashInflows } from './retainer-cash-inflows.ts';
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
const MAX_BATCH_PLAYBOOKS = 100;
const MAX_BATCH_STEPS = 500;

function currencyScale(currency: ProjectBudgetCurrency): number {
  return currency === 'VND' ? 0 : 2;
}

function formatCurrencyAmount(value: DecimalValue, currency: ProjectBudgetCurrency): string {
  const scale = currencyScale(currency);
  return value.toDecimalPlaces(scale, Decimal.ROUND_HALF_UP).toFixed(scale);
}

function formatHours(value: DecimalValue): string {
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

/**
 * Only manual playbooks and recurring playbooks whose period matches the retainer cycle cadence
 * participate in month-end retainer batch spawning. Weekly or mismatched-cadence playbooks stay
 * under the recurring playbook worker so they are never double-spawned.
 */
function isPlaybookCompatibleWithRetainerCadence(
  playbookCadence: string,
  retainerCadence: ProjectRetainerCadence,
): boolean {
  if (playbookCadence === 'manual') return true;
  if (retainerCadence === 'quarterly') return playbookCadence === 'quarterly';
  return playbookCadence === 'monthly' || playbookCadence === 'month_end';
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
  latest_proposal_id: string | null;
  latest_proposal_status: string | null;
  latest_proposal_expired: boolean | null;
}

interface ConsoleDailyTimeRow {
  project_id: string;
  work_date: string;
  billable_minutes: number;
  non_billable_minutes: number;
  labor_cost_amount: string;
}

interface ConsoleDailyCostRow {
  kind: 'expense' | 'material';
  project_id: string;
  work_date: string;
  currency: ProjectBudgetCurrency;
  amount: string;
}

interface ConsoleSopReadinessRow {
  kind: 'playbook' | 'template' | 'spawned_template';
  project_id: string;
  item_id: string;
  run_key: string | null;
  extra_key: string | null;
}

export async function loadRetainerMonthEndConsole(
  ctx: QueryContext,
  input: ProjectRetainerMonthEndConsoleInput,
): Promise<ProjectRetainerMonthEndConsoleResult> {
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
        elapsedMonthRatio: monthWindow.elapsedRatio,
        elapsedMonthPct: monthWindow.elapsedPct,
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

    // Query 2: Current, next, and prior retainer milestones (including archived current/next to detect closed cycles)
    // + latest pending/approved billing proposal metadata (checking expiry).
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
        prop.id AS latest_proposal_id,
        prop.status AS latest_proposal_status,
        prop.is_expired AS latest_proposal_expired
      FROM ludy_projects.project_milestone m
      LEFT JOIN LATERAL (
        SELECT
          p.id,
          p.status,
          (p.expires_at IS NOT NULL AND p.expires_at <= pg_catalog.now()) AS is_expired
        FROM ludy_projects.project_automation_proposal p
        WHERE p.org_id = m.org_id
          AND p.project_id = m.project_id
          AND p.milestone_id = m.id
          AND p.action_type = 'create_milestone_invoice_draft'
          AND p.status IN ('pending', 'approved')
        ORDER BY
          CASE WHEN p.status = 'approved' THEN 0 ELSE 1 END,
          p.created_at DESC
        LIMIT 1
      ) prop ON true
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.project_id = ANY(${projectIds}::uuid[])
        AND m.retainer_period_key IS NOT NULL
        AND (
          m.retainer_period_key = ANY(${periodKeysToLoad}::text[])
          OR (m.status <> 'archived' AND m.retainer_period_end_on = ANY(${priorEndDates}::date[]))
        )
      ORDER BY (m.status = 'archived') ASC, m.created_at DESC`.execute(ctx.trx);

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
      if (m.status !== 'archived' && m.retainer_period_end_on && priorEndDates.includes(m.retainer_period_end_on)) {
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
    const projectEndDates = projects.map((p) =>
      p.retainer_cadence === 'quarterly' ? quarterlyWindow.endOn : monthlyWindow.endOn,
    );

    // Queries 3, 4, 5, 6 in parallel (total <= 6 SQL queries across the entire handler).
    const [{ rows: timeRows }, { rows: costRows }, { rows: sopReadinessRows }, ownerProfiles] =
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

        // Query 4: Combined batched direct project expenses and net non-voided material costs grouped by currency
        // (matched strictly to canonicalCurrency in JS; keeps total data queries <= 6).
        sql<ConsoleDailyCostRow>`
          SELECT
            'expense'::text AS kind,
            pe.project_id,
            pe.incurred_on::text AS work_date,
            pe.currency,
            COALESCE(pg_catalog.sum(pe.amount), 0)::text AS amount
          FROM ludy_projects.project_expense pe
          WHERE pe.org_id = ${ctx.orgId}::uuid
            AND pe.project_id = ANY(${projectIds}::uuid[])
            AND pe.incurred_on >= ${minCurrentStartOn}::date
            AND pe.incurred_on <= ${maxCurrentEndOn}::date
          GROUP BY pe.project_id, 3, pe.currency
          UNION ALL
          SELECT
            'material'::text AS kind,
            pmi.project_id,
            pmi.issued_on::text AS work_date,
            pmi.currency,
            COALESCE(
              pg_catalog.sum(
                pg_catalog.round(
                  GREATEST(0::numeric, pmi.quantity - COALESCE(ret.returned_qty, 0::numeric)) * pmi.unit_cost,
                  4
                )
              ),
              0
            )::text AS amount
          FROM ROWS FROM (
            pg_catalog.unnest(${projectIds}::uuid[]),
            pg_catalog.unnest(${projectEndDates}::date[])
          ) AS pc(project_id, current_end_on)
          JOIN ludy_projects.project_material_issue pmi
            ON pmi.org_id = ${ctx.orgId}::uuid
           AND pmi.project_id = pc.project_id
          LEFT JOIN LATERAL (
            SELECT COALESCE(pg_catalog.sum(pmr.quantity), 0)::numeric AS returned_qty
            FROM ludy_projects.project_material_return pmr
            WHERE pmr.org_id = pmi.org_id
              AND pmr.project_id = pmi.project_id
              AND pmr.issue_id = pmi.id
              AND pmr.returned_on <= pc.current_end_on
          ) ret ON true
          WHERE pmi.issued_on >= ${minCurrentStartOn}::date
            AND pmi.issued_on <= pc.current_end_on
            AND (
              pmi.status <> 'voided'
              OR EXISTS (
                SELECT 1
                FROM ludy_projects.project_material_return pmr_v
                WHERE pmr_v.org_id = pmi.org_id
                  AND pmr_v.project_id = pmi.project_id
                  AND pmr_v.issue_id = pmi.id
                  AND pmr_v.return_kind = 'void'
                  AND pmr_v.returned_on > pc.current_end_on
              )
            )
          GROUP BY pmi.project_id, 3, pmi.currency`.execute(ctx.trx),

        // Query 5: Combined next-month SOP playbook & retainer template readiness (single UNION ALL).
        // Matches both manual retainer-ops runs (`retainer-ops:<periodKey>`) and scheduled worker runs (`sched:<playbookId>:<periodKey>`).
        sql<ConsoleSopReadinessRow>`
          SELECT
            'playbook'::text AS kind,
            sp.project_id::text AS project_id,
            sp.id::text AS item_id,
            r.run_key AS run_key,
            sp.cadence::text AS extra_key
          FROM ludy_projects.sop_playbook sp
          LEFT JOIN ludy_projects.sop_playbook_run r
            ON r.org_id = sp.org_id
           AND r.playbook_id = sp.id
           AND (
             r.run_key = ANY(${nextRunKeys}::text[])
             OR r.run_key = ANY(
               ARRAY[
                 'sched:' || sp.id::text || ':' || ${monthlyNextWindow.periodKey}::text,
                 'sched:' || sp.id::text || ':' || ${quarterlyNextWindow.periodKey}::text
               ]
             )
           )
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
        ownerIds.length > 0
          ? memberProfilesMap(ctx.trx, ownerIds)
          : Promise.resolve(new Map<string, { displayName: string | null; email: string }>()),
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

    const expenseByProject = new Map<string, ConsoleDailyCostRow[]>();
    const materialByProject = new Map<string, ConsoleDailyCostRow[]>();
    for (const row of costRows) {
      const target = row.kind === 'material' ? materialByProject : expenseByProject;
      let bucket = target.get(row.project_id);
      if (!bucket) {
        bucket = [];
        target.set(row.project_id, bucket);
      }
      bucket.push(row);
    }

    const playbooksByProject = new Map<string, Map<string, { cadence: string; runKeys: Set<string> }>>();
    const liveTemplatesByProject = new Map<string, Set<string>>();
    const spawnedTemplatesByProjectPeriod = new Map<string, Set<string>>();

    for (const row of sopReadinessRows) {
      if (row.kind === 'playbook') {
        let pbMap = playbooksByProject.get(row.project_id);
        if (!pbMap) {
          pbMap = new Map();
          playbooksByProject.set(row.project_id, pbMap);
        }
        let entry = pbMap.get(row.item_id);
        if (!entry) {
          entry = { cadence: row.extra_key ?? 'manual', runKeys: new Set() };
          pbMap.set(row.item_id, entry);
        }
        if (row.run_key) entry.runKeys.add(row.run_key);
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
    let totalContractedHoursDec: DecimalValue = ZERO;
    let orgTotalLoggedMinutes = 0;
    let totalOverageHoursDec: DecimalValue = ZERO;
    let totalProjectedCarryOutDec: DecimalValue = ZERO;
    let canManageAny = false;

    interface CurrencyAccumulator {
      projectCount: number;
      totalFee: DecimalValue;
      totalCost: DecimalValue;
      billedAmount: DecimalValue;
      unbilledFeeAmount: DecimalValue;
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
      const isCurrentArchived = currentMilestone?.status === 'archived';
      const nextMilestone = milestoneByProjectPeriod.get(`${project.id}:${nextCycleWindow.periodKey}`) ?? null;
      const priorMilestone = priorMilestoneByProjectEnd.get(`${project.id}:${priorEndOn}`) ?? null;

      // Determine canonical retainer currency first so labor cost and direct expenses never mix currencies.
      const canonicalCurrency: ProjectBudgetCurrency =
        (currentMilestone && !isCurrentArchived ? currentMilestone.billing_currency : null) ??
        project.retainer_fee_currency ??
        project.budget_currency ??
        'VND';

      const projectTimeRows = timeByProject.get(project.id) ?? [];
      let billableMinutes = 0;
      let nonBillableMinutes = 0;
      let rawLaborCostDec: DecimalValue = ZERO;
      for (const t of projectTimeRows) {
        if (t.work_date >= cycleWindow.startOn && t.work_date <= cycleWindow.endOn) {
          billableMinutes += Number(t.billable_minutes ?? 0);
          nonBillableMinutes += Number(t.non_billable_minutes ?? 0);
          rawLaborCostDec = rawLaborCostDec.plus(money(t.labor_cost_amount));
        }
      }
      // Labor cost rates are denominated in project.budget_currency; never subtract a different currency from canonicalCurrency.
      const laborCostDec: DecimalValue =
        project.budget_currency === canonicalCurrency ? rawLaborCostDec : ZERO;

      const projectExpenseRows = expenseByProject.get(project.id) ?? [];
      let directExpenseDec: DecimalValue = ZERO;
      for (const e of projectExpenseRows) {
        if (
          e.currency === canonicalCurrency &&
          e.work_date >= cycleWindow.startOn &&
          e.work_date <= cycleWindow.endOn
        ) {
          directExpenseDec = directExpenseDec.plus(money(e.amount));
        }
      }

      const projectMaterialRows = materialByProject.get(project.id) ?? [];
      let materialCostDec: DecimalValue = ZERO;
      for (const m of projectMaterialRows) {
        if (
          m.currency === canonicalCurrency &&
          m.work_date >= cycleWindow.startOn &&
          m.work_date <= cycleWindow.endOn
        ) {
          materialCostDec = materialCostDec.plus(money(m.amount));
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
        todayVn: asOfDate,
      });

      const totalLoggedMinutes = billableMinutes + nonBillableMinutes;
      const totalLoggedHours = minutesToHoursString(totalLoggedMinutes);

      // Manager-only financial calculations (strictly redacted to null for non-managers).
      // When a milestone is materialized, respect its explicit billable_amount (even if null) instead of
      // falling back to project.retainer_fee_amount; archived milestones have no active billable fee.
      const rawFee =
        currentMilestone !== null
          ? isCurrentArchived
            ? null
            : currentMilestone.billable_amount
          : project.retainer_fee_amount;
      const feeDec = rawFee !== null ? money(rawFee) : null;
      const totalCostDec = laborCostDec.plus(directExpenseDec).plus(materialCostDec);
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

        if (currentMilestone && !isCurrentArchived) {
          const hasApprovedProposal = currentMilestone.latest_proposal_status === 'approved';
          const hasActivePendingProposal =
            currentMilestone.latest_proposal_status === 'pending' &&
            currentMilestone.latest_proposal_expired !== true;

          let resolvedStatus: ProjectMilestoneBillingStatus = currentMilestone.billing_status;
          if (hasActivePendingProposal && resolvedStatus === 'none') {
            resolvedStatus = 'invoice_proposed';
          } else if (
            resolvedStatus === 'invoice_proposed' &&
            !hasActivePendingProposal &&
            !hasApprovedProposal &&
            currentMilestone.finance_draft_id === null
          ) {
            // Pending proposal expired or was rejected without clearing milestone.billing_status: allow re-proposing.
            resolvedStatus = 'none';
          }

          billingStatus = resolvedStatus;
          billingProposalId = hasActivePendingProposal
            ? currentMilestone.latest_proposal_id
            : hasApprovedProposal
              ? currentMilestone.latest_proposal_id
              : null;
          financeDraftId = currentMilestone.finance_draft_id;
          billedAmount = formatMilestoneMoneyOutput(currentMilestone.billed_amount);
          collectedAmount = formatMilestoneMoneyOutput(currentMilestone.collected_amount);
          billingDueOn = currentMilestone.billing_due_on;
          invoiceRef = currentMilestone.invoice_ref;

          const isBilledOrCollected =
            hasApprovedProposal ||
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
        } else if (!isCurrentArchived && (feeDec !== null || totalCostDec.gt(ZERO))) {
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
          ? monthWindow.elapsedRatio
          : computeCycleElapsedRatio(cycleWindow.startOn, cycleWindow.endOn, asOfDate);

      // Defense in depth: pass netMarginAmount: null for non-managers so health badge never leaks negative margin.
      const health = classifyRetainerMonthEndHealth({
        milestoneMaterialized: currentMilestone !== null,
        hoursCap,
        carryInHours,
        usedBillableHours: burn.usedBillableHours,
        elapsedMonthRatio: cycleElapsedRatio,
        rolloverMode: project.retainer_rollover_mode,
        rolloverCapHours: formatRetainerHoursOutput(project.retainer_rollover_cap_hours),
        netMarginAmount: canManage && !isCurrentArchived ? netMarginAmount : null,
      });

      // Next-month SOP & template readiness (counts cadence-compatible playbooks for both
      // manual retainer-ops runs and scheduled worker runs).
      const nextRunKey = `retainer-ops:${nextCycleWindow.periodKey}`;
      const projectPlaybooks = playbooksByProject.get(project.id);
      let activePlaybookCount = 0;
      let spawnedPlaybookCount = 0;
      if (projectPlaybooks) {
        for (const [playbookId, pbEntry] of projectPlaybooks.entries()) {
          if (!isPlaybookCompatibleWithRetainerCadence(pbEntry.cadence, cadence)) continue;
          activePlaybookCount += 1;
          if (
            pbEntry.runKeys.has(nextRunKey) ||
            pbEntry.runKeys.has(`sched:${playbookId}:${nextCycleWindow.periodKey}`)
          ) {
            spawnedPlaybookCount += 1;
          }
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
      orgTotalLoggedMinutes += totalLoggedMinutes;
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
    counts.totalLoggedHours = minutesToHoursString(orgTotalLoggedMinutes);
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
      elapsedMonthRatio: monthWindow.elapsedRatio,
      elapsedMonthPct: monthWindow.elapsedPct,
      canManageAny,
      counts,
      totalsByCurrency,
      rows: consoleRows,
      truncated,
    };
}

export const projectRetainerMonthEndConsole = defineQuery({
  name: 'projects.retainer.month_end_console',
  input: zProjectRetainerMonthEndConsoleInput,
  access: READERS,
  handler: (ctx, input): Promise<ProjectRetainerMonthEndConsoleResult> =>
    loadRetainerMonthEndConsole(ctx, input),
});

export interface ProjectRetainerMonthEndBriefInputs {
  asOfDate: string;
  billingMonth: string;
  counts: ProjectRetainerBriefCounts;
  currencyTotals: ProjectRetainerBriefCurrencyTotal[];
  overServicedRetainers: ProjectRetainerBriefOverServicedItem[];
  underUtilizedChurnRisks: ProjectRetainerBriefChurnRiskItem[];
  collectionBottlenecks: ProjectRetainerBriefCollectionBottleneckItem[];
  rolloverTargetByProject: Record<string, ProjectRetainerBatchRolloverTarget>;
  includesPrivateProjects: boolean;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  truncated: boolean;
}

function parseRetainerVatRate(raw: string | null | undefined): ProjectMilestoneVatRate | null {
  if (raw === '8%' || raw === '10%' || raw === '0%' || raw === 'KCT') return raw;
  return null;
}

const BRIEF_BOTTLENECK_PRIORITY: Record<ProjectRetainerMonthEndBriefBottleneckKind, number> = {
  billing_overdue: 0,
  accepted_unbilled: 1,
  unmaterialized_cycle: 2,
  high_30d_unbilled: 3,
};

function stripControlChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    out += code < 0x20 || code === 0x7f ? ' ' : raw[i];
  }
  return out;
}

function sanitizeBriefLabel(raw: string, fallback: string, maxLen = 80): string {
  const cleaned = stripControlChars(raw)
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[`<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0) return fallback;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3).trimEnd()}...` : cleaned;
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

function compareNullableIntAsc(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

function compareNullableDateAsc(a: string | null, b: string | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a.localeCompare(b);
}

/**
 * Wave 35D Slice 3 (#10898): Deterministic, manager-only, PII-minimized inputs for the metered
 * `@Vy` Month-End Retainer Health & Collection Risk Brief (`projects.retainer_month_end_brief`).
 * Composes S1 (`loadRetainerMonthEndConsole`) + S2 (`loadProjectsUpcomingCashInflows`) directly
 * with zero duplicate calculation formulas, under strict caller RLS.
 */
export const projectRetainerMonthEndBriefInputs = defineQuery({
  name: 'projects.retainer.month_end_brief_inputs',
  input: zProjectRetainerMonthEndBriefInputsQueryInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectRetainerMonthEndBriefInputs> => {
    const { rows: metaRows } = await sql<{
      today_vn: string;
      ai_stopped: boolean;
      budget_spent: boolean;
      localization_pack: LocalizationPack | null;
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
        ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'projects', NULL::uuid) AS budget_spent,
        (
          SELECT t.localization_pack
            FROM ludy_kernel.tenant t
           WHERE t.org_id = ${ctx.orgId}::uuid
           LIMIT 1
        ) AS localization_pack`.execute(
      ctx.trx,
    );

    const meta = metaRows[0];
    const asOfDate = meta?.today_vn ?? vietnamToday(new Date());
    const isGlobalOrg = isGlobalPack(meta?.localization_pack);
    const billingMonth = input.billingMonth ?? asOfDate.slice(0, 7);
    const monthWindow = resolveBillingMonthWindow(billingMonth, asOfDate);
    const aiStopped = meta?.ai_stopped === true;
    const aiBudgetSpent = meta?.budget_spent === true;

    const makeEmpty = (aiAllowed: boolean, truncated = false): ProjectRetainerMonthEndBriefInputs => ({
      asOfDate,
      billingMonth: monthWindow.billingMonth,
      counts: {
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
        upcomingInflow30dItemCount: 0,
        excludedAlreadyInvoicedCount: 0,
        totalContractedHours: '0',
        totalLoggedHours: '0',
        totalOverageHours: '0',
      },
      currencyTotals: [],
      overServicedRetainers: [],
      underUtilizedChurnRisks: [],
      collectionBottlenecks: [],
      rolloverTargetByProject: {},
      includesPrivateProjects: false,
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
      truncated,
    });

    // Strictly manager-only (owner/admin or project manager of >= 1 retainer project).
    if (ctx.role === null || ctx.role === 'viewer') {
      return makeEmpty(false);
    }

    const consoleData = await loadRetainerMonthEndConsole(
      ctx,
      input.billingMonth !== undefined ? { billingMonth: input.billingMonth } : {},
    );

    const isOrgManager = ctx.role === 'owner' || ctx.role === 'admin';
    const managedRows = consoleData.rows.filter((r) => r.canManage);
    if (!isOrgManager && managedRows.length === 0) {
      return makeEmpty(false);
    }

    if (managedRows.length === 0) {
      return makeEmpty(true, consoleData.truncated);
    }

    const managedProjectIds = managedRows.map((r) => r.projectId);
    const [inflowsData, { rows: vatRows }] = await Promise.all([
      loadProjectsUpcomingCashInflows(ctx, {
        asOf: asOfDate,
        horizonDays: 90,
        summaryOnly: false,
      }),
      sql<{ project_id: string; vat_rate: string | null }>`
        SELECT DISTINCT ON (prop.project_id)
          prop.project_id,
          prop.payload ->> 'vatRate' AS vat_rate
        FROM ludy_projects.project_automation_proposal prop
        WHERE prop.org_id = ${ctx.orgId}::uuid
          AND prop.project_id = ANY(${managedProjectIds}::uuid[])
          AND prop.action_type = 'create_milestone_invoice_draft'
          AND prop.status IN ('approved', 'pending')
          AND (
            prop.status = 'approved'
            OR prop.expires_at IS NULL
            OR prop.expires_at > pg_catalog.now()
          )
          AND prop.payload ->> 'vatRate' IN ('8%', '10%', '0%', 'KCT')
        ORDER BY
          prop.project_id,
          CASE WHEN prop.status = 'approved' THEN 0 ELSE 1 END,
          prop.created_at DESC,
          prop.id DESC`.execute(ctx.trx),
    ]);

    const defaultVatRateByProject = new Map<string, ProjectMilestoneVatRate>();
    for (const vr of vatRows) {
      const parsed = parseRetainerVatRate(vr.vat_rate);
      if (parsed === null) continue;
      if (!isGlobalOrg && parsed === '8%' && !reducedRateApplies(asOfDate)) continue;
      defaultVatRateByProject.set(vr.project_id, parsed);
    }

    const managedRowById = new Map<string, ProjectRetainerMonthEndRow>();
    const rolloverTargetByProject: Record<string, ProjectRetainerBatchRolloverTarget> = {};
    let totalContractedHoursDec: DecimalValue = ZERO;
    let totalLoggedMinutes = 0;
    let totalOverageHoursDec: DecimalValue = ZERO;

    let overServicedCount = 0;
    let nearCapCount = 0;
    let underUtilizedCount = 0;
    let healthyCount = 0;
    let unmaterializedCount = 0;
    let billingPendingCount = 0;
    let billingReadyToProposeCount = 0;
    let sopPendingCount = 0;
    let nextMonthUnrolledCount = 0;
    let includesPrivateProjects = false;

    for (const row of managedRows) {
      managedRowById.set(row.projectId, row);
      if (row.visibility === 'private') includesPrivateProjects = true;
      if (row.canManage && row.cadenceConfigured) {
        if (!row.milestoneMaterialized) {
          rolloverTargetByProject[row.projectId] = 'current_month';
        } else if (!row.nextMilestoneMaterialized) {
          rolloverTargetByProject[row.projectId] = 'next_month';
        }
      }

      if (row.healthStatus === 'over_serviced') overServicedCount += 1;
      else if (row.healthStatus === 'near_cap') nearCapCount += 1;
      else if (row.healthStatus === 'under_utilized_churn_risk') underUtilizedCount += 1;
      else if (row.healthStatus === 'healthy') healthyCount += 1;
      else if (row.healthStatus === 'unmaterialized') unmaterializedCount += 1;

      if (row.billingPending) billingPendingCount += 1;
      if (row.billingReadyToPropose) billingReadyToProposeCount += 1;
      if (row.pendingPlaybookCount + row.pendingTemplateCount > 0) sopPendingCount += 1;
      if (!row.nextMilestoneMaterialized) nextMonthUnrolledCount += 1;

      const capHours = row.effectiveCapHours ?? row.hoursCap;
      if (capHours !== null) {
        totalContractedHoursDec = totalContractedHoursDec.plus(money(capHours));
      }
      totalLoggedMinutes += row.billableMinutes + row.nonBillableMinutes;
      totalOverageHoursDec = totalOverageHoursDec.plus(money(row.overageHours));
    }

    let upcomingInflow30dItemCount = 0;
    const inflowBucketByCurrency = new Map<
      ProjectBudgetCurrency,
      (typeof inflowsData.buckets)[number]
    >();
    for (const bucket of inflowsData.buckets) {
      inflowBucketByCurrency.set(bucket.currency, bucket);
      upcomingInflow30dItemCount += bucket.d30.itemCount;
    }

    const consoleKpiByCurrency = new Map<ProjectBudgetCurrency, ProjectRetainerMonthEndCurrencyKpi>();
    for (const kpi of consoleData.totalsByCurrency) {
      consoleKpiByCurrency.set(kpi.currency, kpi);
    }

    const currencyTotals: ProjectRetainerBriefCurrencyTotal[] = [];
    for (const currency of CURRENCY_ORDER) {
      const kpi = consoleKpiByCurrency.get(currency);
      const inflow = inflowBucketByCurrency.get(currency);
      if (!kpi && !inflow) continue;
      const zeroAmt = formatCurrencyAmount(ZERO, currency);
      currencyTotals.push({
        currency,
        projectCount: kpi?.projectCount ?? 0,
        totalFeeAmount: kpi?.totalFeeAmount ?? zeroAmt,
        totalCostAmount: kpi?.totalCostAmount ?? zeroAmt,
        totalNetMarginAmount: kpi?.totalNetMarginAmount ?? zeroAmt,
        netMarginPct: kpi?.netMarginPct ?? null,
        billedAmount: kpi?.billedAmount ?? zeroAmt,
        unbilledFeeAmount: kpi?.unbilledFeeAmount ?? zeroAmt,
        inflow30dTotal: inflow?.d30.total ?? zeroAmt,
        inflow30dHigh: inflow?.d30.high ?? zeroAmt,
        inflow30dMedium: inflow?.d30.medium ?? zeroAmt,
        inflow30dProjected: inflow?.d30.projected ?? zeroAmt,
        inflow60dTotal: inflow?.d60.total ?? zeroAmt,
        inflow90dTotal: inflow?.d90.total ?? zeroAmt,
      });
      if (currencyTotals.length >= PROJECT_RETAINER_MONTH_END_BRIEF_CURRENCIES_MAX) break;
    }

    const overServicedCandidates: ProjectRetainerBriefOverServicedItem[] = managedRows
      .filter(
        (row) =>
          row.healthStatus === 'over_serviced' ||
          (row.netMarginAmount !== null && money(row.netMarginAmount).lt(ZERO)),
      )
      .sort((a, b) => {
        const burnCmp = compareNullableDecimalDesc(a.burnPct, b.burnPct);
        if (burnCmp !== 0) return burnCmp;
        const marginCmp = compareNullableDecimalAsc(a.netMarginPct, b.netMarginPct);
        if (marginCmp !== 0) return marginCmp;
        const overCmp = compareNullableDecimalDesc(a.overageHours, b.overageHours);
        if (overCmp !== 0) return overCmp;
        return a.projectId.localeCompare(b.projectId);
      })
      .map((row) => ({
        projectId: row.projectId,
        label: sanitizeBriefLabel(row.projectName, 'Retainer Project'),
        currency: row.feeCurrency,
        burnPct: row.burnPct ?? '0.0',
        contractedHours: row.effectiveCapHours ?? row.hoursCap ?? '0',
        loggedHours: row.totalLoggedHours,
        overageHours: row.overageHours,
        effectiveRate: row.effectiveHourlyRate,
        marginPct: row.netMarginPct,
        netMarginAmount: row.netMarginAmount,
        canManage: row.canManage,
      }));

    const churnCandidates: ProjectRetainerBriefChurnRiskItem[] = managedRows
      .filter((row) => row.healthStatus === 'under_utilized_churn_risk')
      .sort((a, b) => {
        const burnCmp = compareNullableDecimalAsc(a.burnPct, b.burnPct);
        if (burnCmp !== 0) return burnCmp;
        const renewalCmp = compareNullableIntAsc(a.daysUntilRenewal, b.daysUntilRenewal);
        if (renewalCmp !== 0) return renewalCmp;
        const unusedCmp = compareNullableDecimalDesc(a.unusedHours, b.unusedHours);
        if (unusedCmp !== 0) return unusedCmp;
        return a.projectId.localeCompare(b.projectId);
      })
      .map((row) => ({
        projectId: row.projectId,
        label: sanitizeBriefLabel(row.projectName, 'Retainer Project'),
        currency: row.feeCurrency,
        burnPct: row.burnPct ?? '0.0',
        contractedHours: row.effectiveCapHours ?? row.hoursCap ?? '0',
        loggedHours: row.totalLoggedHours,
        unusedHours: row.unusedHours,
        renewalOn: row.renewalOn,
        renewalDaysLeft: row.daysUntilRenewal,
        canManage: row.canManage,
      }));

    const bottleneckByKey = new Map<string, ProjectRetainerBriefCollectionBottleneckItem>();
    for (const row of managedRows) {
      // Exclude projects without a configured retainer cadence (retainer_cadence === null).
      if (!row.cadenceConfigured) continue;
      const feeDec = row.feeAmount !== null ? money(row.feeAmount) : ZERO;
      const currency: ProjectBudgetCurrency = row.feeCurrency ?? 'VND';
      const sopPending = row.pendingPlaybookCount + row.pendingTemplateCount;
      const hasOpsWork =
        !row.milestoneMaterialized || !row.nextMilestoneMaterialized || sopPending > 0;
      if (!feeDec.gt(ZERO) && !hasOpsWork) continue;

      let kind: ProjectRetainerMonthEndBriefBottleneckKind | null = null;
      if (row.billingPending && row.billingDueOn !== null && row.billingDueOn < asOfDate) {
        kind = 'billing_overdue';
      } else if (
        (row.billingStatus === 'accepted' || row.billingStatus === 'ready_for_acceptance') &&
        row.billingPending
      ) {
        kind = 'accepted_unbilled';
      } else if (!row.milestoneMaterialized) {
        kind = 'unmaterialized_cycle';
      } else if (row.billingPending) {
        kind = 'accepted_unbilled';
      } else if (!row.nextMilestoneMaterialized || sopPending > 0) {
        kind = 'unmaterialized_cycle';
      }

      if (kind === null) continue;
      const key = `${row.projectId}:${row.milestoneId ?? 'none'}`;
      bottleneckByKey.set(key, {
        projectId: row.projectId,
        milestoneId: row.milestoneId,
        label: sanitizeBriefLabel(row.projectName, 'Retainer Project'),
        milestoneLabel: row.milestoneName
          ? sanitizeBriefLabel(row.milestoneName, 'Retainer Cycle')
          : null,
        kind,
        currency,
        amount: row.feeAmount ?? '0',
        dueOn: row.billingDueOn ?? row.endOn,
        billingStatus: row.billingStatus,
        billingProposalId: row.billingStatus === 'invoice_proposed' ? row.billingProposalId : null,
        billingReadyToPropose: row.billingReadyToPropose,
        milestoneMaterialized: row.milestoneMaterialized,
        nextMilestoneMaterialized: row.nextMilestoneMaterialized,
        sopPendingCount: sopPending,
        canManage: row.canManage,
        rolloverTarget: rolloverTargetByProject[row.projectId] ?? null,
        defaultVatRate: defaultVatRateByProject.get(row.projectId) ?? null,
      });
    }

    const horizon30End = addProjectCalendarDaysIso(asOfDate, 30);
    for (const item of inflowsData.items) {
      if (item.expectedDate > horizon30End) continue;
      if (!item.projectId) continue;
      const milestoneId = item.milestoneId ?? null;
      const key = `${item.projectId}:${milestoneId ?? 'none'}`;
      if (bottleneckByKey.has(key)) continue;
      // Avoid duplicating an unmaterialized current cycle for the same retainer project.
      if (milestoneId === null && bottleneckByKey.has(`${item.projectId}:none`)) continue;

      const matchedRow = managedRowById.get(item.projectId);
      // Exclude non-retainer projects, unmanaged projects, and retainer projects with retainer_cadence === null.
      if (!matchedRow || !matchedRow.cadenceConfigured) continue;
      const sopPending = matchedRow.pendingPlaybookCount + matchedRow.pendingTemplateCount;
      const matchesCurrentMilestone =
        matchedRow.milestoneId !== null && matchedRow.milestoneId === milestoneId;

      bottleneckByKey.set(key, {
        projectId: item.projectId,
        milestoneId,
        label: sanitizeBriefLabel(item.projectName ?? matchedRow.projectName, 'Retainer Project'),
        milestoneLabel: item.milestoneName
          ? sanitizeBriefLabel(item.milestoneName, 'Milestone')
          : null,
        kind: 'high_30d_unbilled',
        currency: item.currency,
        amount: item.amount,
        dueOn: item.expectedDate,
        billingStatus: matchesCurrentMilestone ? matchedRow.billingStatus : null,
        billingProposalId:
          matchesCurrentMilestone && matchedRow.billingStatus === 'invoice_proposed'
            ? matchedRow.billingProposalId
            : null,
        billingReadyToPropose: matchesCurrentMilestone ? matchedRow.billingReadyToPropose : false,
        milestoneMaterialized: matchedRow.milestoneMaterialized,
        nextMilestoneMaterialized: matchedRow.nextMilestoneMaterialized,
        sopPendingCount: sopPending,
        canManage: matchedRow.canManage,
        rolloverTarget: rolloverTargetByProject[item.projectId] ?? null,
        defaultVatRate: defaultVatRateByProject.get(item.projectId) ?? null,
      });
    }

    const bottleneckCandidates = [...bottleneckByKey.values()].sort((a, b) => {
      const rankDiff = BRIEF_BOTTLENECK_PRIORITY[a.kind] - BRIEF_BOTTLENECK_PRIORITY[b.kind];
      if (rankDiff !== 0) return rankDiff;
      const dueCmp = compareNullableDateAsc(a.dueOn, b.dueOn);
      if (dueCmp !== 0) return dueCmp;
      const amtCmp = money(b.amount).comparedTo(money(a.amount));
      if (amtCmp !== 0) return amtCmp;
      const projCmp = a.projectId.localeCompare(b.projectId);
      if (projCmp !== 0) return projCmp;
      return (a.milestoneId ?? '').localeCompare(b.milestoneId ?? '');
    });

    const overServicedRetainers = overServicedCandidates.slice(
      0,
      PROJECT_RETAINER_MONTH_END_BRIEF_OVER_SERVICED_MAX,
    );
    const underUtilizedChurnRisks = churnCandidates.slice(
      0,
      PROJECT_RETAINER_MONTH_END_BRIEF_CHURN_RISK_MAX,
    );
    const collectionBottlenecks = bottleneckCandidates.slice(
      0,
      PROJECT_RETAINER_MONTH_END_BRIEF_BOTTLENECKS_MAX,
    );

    const truncated =
      consoleData.truncated ||
      inflowsData.truncated ||
      overServicedCandidates.length > PROJECT_RETAINER_MONTH_END_BRIEF_OVER_SERVICED_MAX ||
      churnCandidates.length > PROJECT_RETAINER_MONTH_END_BRIEF_CHURN_RISK_MAX ||
      bottleneckCandidates.length > PROJECT_RETAINER_MONTH_END_BRIEF_BOTTLENECKS_MAX;

    return {
      asOfDate,
      billingMonth: consoleData.billingMonth,
      counts: {
        totalProjects: managedRows.length,
        manageableProjects: managedRows.length,
        overServicedCount,
        nearCapCount,
        underUtilizedCount,
        healthyCount,
        unmaterializedCount,
        billingPendingCount,
        billingReadyToProposeCount,
        sopPendingCount,
        nextMonthUnrolledCount,
        upcomingInflow30dItemCount,
        excludedAlreadyInvoicedCount: inflowsData.excludedAlreadyInvoicedCount,
        totalContractedHours: formatHours(totalContractedHoursDec),
        totalLoggedHours: minutesToHoursString(totalLoggedMinutes),
        totalOverageHours: formatHours(totalOverageHoursDec),
      },
      currencyTotals,
      overServicedRetainers,
      underUtilizedChurnRisks,
      collectionBottlenecks,
      rolloverTargetByProject,
      includesPrivateProjects,
      aiAllowed: true,
      aiStopped,
      aiBudgetSpent,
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
    const auditOutcomes: Array<{
      projectId: string;
      status: ProjectRetainerBatchRolloverItemStatus;
      periodKey: string | null;
      milestoneId: string | null;
      carryInHours: string | null;
      tasksCreated: number;
    }> = [];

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
        auditOutcomes.push({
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
        auditOutcomes.push({
          projectId,
          status: 'skipped_cadence_unset',
          periodKey: null,
          milestoneId: null,
          carryInHours: null,
          tasksCreated: 0,
        });
        continue;
      }

      const currentWindow = resolveRetainerPeriodWindow(monthWindow.startOn, project.retainer_cadence);
      const projectTargetDateOn =
        target === 'current_month' ? currentWindow.startOn : currentWindow.nextCycleOn;

      const res = await executeRetainerRolloverForProject(
        ctx,
        {
          projectId,
          targetDateOn: projectTargetDateOn,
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
      auditOutcomes.push({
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
      batchOutcomes: auditOutcomes,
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
  cadence: string;
  schedule_config: unknown;
  next_run_on: string | null;
  steps: unknown;
}

function parseRawScheduleConfig(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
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

    // 1. Acquire project advisory locks in canonical ascending projectId order using the same lock key
    //    as projects.retainer.rollover_cycle / batch_month_end_rollover so concurrent rollover & spawn serialize.
    for (const projectId of sortedProjectIds) {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`projects.retainer.rollover:${ctx.orgId}:${projectId}`}, 0))`.execute(
        ctx.trx,
      );
    }

    // 2. Pre-validate every project atomically (RBAC + non-archived) without locking project rows yet.
    const projectsById = new Map<string, ProjectRow>();
    const eligibleProjectIds: string[] = [];
    const skipReasonByProjectId = new Map<string, 'skipped_not_retainer' | 'skipped_cadence_unset' | 'renewal_expired'>();
    const nextWindowByProjectId = new Map<string, ReturnType<typeof resolveRetainerPeriodWindow>>();
    for (const projectId of sortedProjectIds) {
      const project = await loadProject(ctx.trx, ctx.orgId, projectId, false);
      assertCanManage(ctx, project, userId);
      assertNotArchived(project);
      projectsById.set(projectId, project);
      const cadence: ProjectRetainerCadence = project.retainer_cadence ?? 'monthly';
      const currentWindow = resolveRetainerPeriodWindow(monthWindow.startOn, cadence);
      const nextWindow = resolveRetainerPeriodWindow(currentWindow.nextCycleOn, cadence);
      nextWindowByProjectId.set(projectId, nextWindow);
      if (project.billing_mode !== 'retainer') {
        skipReasonByProjectId.set(projectId, 'skipped_not_retainer');
      } else if (project.retainer_cadence === null) {
        skipReasonByProjectId.set(projectId, 'skipped_cadence_unset');
      } else if (project.retainer_renewal_on !== null && nextWindow.startOn > project.retainer_renewal_on) {
        skipReasonByProjectId.set(projectId, 'renewal_expired');
      } else {
        eligibleProjectIds.push(projectId);
      }
    }

    // 3. Load active project-bound SOP playbooks for eligible projects, filter to cadence-compatible playbooks,
    //    enforce bounded transaction caps, and acquire locks in global order:
    //    advisory -> sop_playbook -> position -> project -> milestone.
    const { rows: rawActivePlaybooks } =
      eligibleProjectIds.length > 0
        ? await sql<ActivePlaybookCandidate>`
            SELECT
              id,
              project_id,
              cadence,
              schedule_config,
              next_run_on::text AS next_run_on,
              steps
            FROM ludy_projects.sop_playbook
            WHERE org_id = ${ctx.orgId}::uuid
              AND project_id = ANY(${eligibleProjectIds}::uuid[])
              AND active = true
              AND pg_catalog.jsonb_typeof(steps) = 'array'
              AND pg_catalog.jsonb_array_length(steps) > 0
            ORDER BY id ASC`.execute(ctx.trx)
        : { rows: [] as ActivePlaybookCandidate[] };

    const activePlaybooks = rawActivePlaybooks.filter((pb) => {
      const project = projectsById.get(pb.project_id);
      const retainerCadence: ProjectRetainerCadence = project?.retainer_cadence ?? 'monthly';
      return isPlaybookCompatibleWithRetainerCadence(pb.cadence, retainerCadence);
    });

    if (activePlaybooks.length > MAX_BATCH_PLAYBOOKS) {
      throw new DomainError(
        'VALIDATION',
        422,
        `Mỗi lượt tạo hàng loạt tối đa ${MAX_BATCH_PLAYBOOKS} quy trình SOP đang hoạt động; hãy chia nhỏ nhóm dự án`,
      );
    }

    const playbooksByProject = new Map<string, ActivePlaybookCandidate[]>();
    const positionIdsToLock = new Set<string>();
    const playbookLockPairs: Array<{ playbookId: string; runKey: string }> = [];
    let totalBatchSteps = 0;

    for (const pb of activePlaybooks) {
      const steps = parseStoredSteps(pb.steps);
      totalBatchSteps += steps.length;
      if (totalBatchSteps > MAX_BATCH_STEPS) {
        throw new DomainError(
          'VALIDATION',
          422,
          `Mỗi lượt tạo hàng loạt tối đa ${MAX_BATCH_STEPS} bước công việc SOP; hãy chia nhỏ nhóm dự án`,
        );
      }
      const nextWindow = nextWindowByProjectId.get(pb.project_id)!;
      const runKey = `retainer-ops:${nextWindow.periodKey}`;
      playbookLockPairs.push({ playbookId: pb.id, runKey });

      let list = playbooksByProject.get(pb.project_id);
      if (!list) {
        list = [];
        playbooksByProject.set(pb.project_id, list);
      }
      list.push(pb);
      for (const step of steps) {
        if (step.defaultAssigneePositionId) {
          positionIdsToLock.add(step.defaultAssigneePositionId);
        }
      }
    }

    // 3a. Acquire playbook advisory locks in canonical ascending (playbookId, runKey) order BEFORE any row lock.
    playbookLockPairs.sort((a, b) =>
      a.playbookId !== b.playbookId
        ? a.playbookId < b.playbookId
          ? -1
          : 1
        : a.runKey < b.runKey
          ? -1
          : a.runKey > b.runKey
            ? 1
            : 0,
    );
    for (const pair of playbookLockPairs) {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`projects.sop_playbook.run:${ctx.orgId}:${pair.playbookId}:${pair.runKey}`}, 0))`.execute(
        ctx.trx,
      );
    }

    // 3b. Lock sop_playbook rows in ascending ID order before locking positions (matches sopPlaybookRunNow lock order).
    if (activePlaybooks.length > 0) {
      const sortedPlaybookIds = activePlaybooks.map((pb) => pb.id);
      await ctx.trx
        .selectFrom('ludy_projects.sop_playbook')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', sortedPlaybookIds)
        .orderBy('id', 'asc')
        .forUpdate()
        .execute();
    }

    // 3c. Lock referenced positions in ascending ID order BEFORE any project row lock.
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
    let skippedProjectCount = 0;
    let totalPlaybooksRun = 0;
    let totalTemplatesSpawned = 0;
    let totalTasksCreated = 0;
    const items: ProjectRetainerBatchSpawnNextMonthTasksItem[] = [];
    const auditOutcomes: Array<{
      projectId: string;
      nextPeriodKey: string;
      status: ProjectRetainerBatchSpawnItemStatus;
      playbooksRun: number;
      templatesSpawned: number;
      tasksCreated: number;
    }> = [];

    for (const projectId of sortedProjectIds) {
      const project = projectsById.get(projectId)!;
      const nextWindow = nextWindowByProjectId.get(projectId)!;
      const nextPeriodKey = nextWindow.periodKey;
      const runKey = `retainer-ops:${nextPeriodKey}`;

      const skipReason = skipReasonByProjectId.get(projectId);
      if (skipReason) {
        skippedProjectCount += 1;
        items.push({
          projectId,
          nextPeriodKey,
          runKey,
          status: skipReason,
          playbooksRun: 0,
          playbooksSkipped: 0,
          templatesSpawned: 0,
          templatesSkipped: 0,
          tasksCreated: 0,
        });
        auditOutcomes.push({
          projectId,
          nextPeriodKey,
          status: skipReason,
          playbooksRun: 0,
          templatesSpawned: 0,
          tasksCreated: 0,
        });
        continue;
      }

      let playbooksRun = 0;
      let playbooksSkipped = 0;
      let templatesSpawned = 0;
      let templatesSkipped = 0;
      let projectTasksCreated = 0;

      const projectPlaybooks = playbooksByProject.get(projectId) ?? [];
      for (const pb of projectPlaybooks) {
        // Check whether the scheduled playbook worker already ran this playbook for nextPeriodKey.
        const schedRunKey = `sched:${pb.id}:${nextPeriodKey}`;
        const existingSchedRun = await ctx.trx
          .selectFrom('ludy_projects.sop_playbook_run')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('playbook_id', '=', pb.id)
          .where('run_key', '=', schedRunKey)
          .executeTakeFirst();

        if (existingSchedRun) {
          playbooksSkipped += 1;
          continue;
        }

        const res = await executeSopPlaybookRun(
          ctx,
          {
            playbookId: pb.id,
            targetProjectId: projectId,
            baseDateOn: nextWindow.startOn,
            runKey,
          },
          { skipAdvisoryLock: true, skipAudit: true },
        );
        if (res.created) {
          playbooksRun += 1;
          projectTasksCreated += res.taskIds.length;
          // Advance next_run_on past nextWindow.endOn when this batch spawn covers the same monthly/quarterly
          // scheduled period, preventing the recurring worker from double-spawning under sched:<id>:<periodKey>.
          if (
            (pb.cadence === 'monthly' || pb.cadence === 'month_end' || pb.cadence === 'quarterly') &&
            pb.next_run_on !== null &&
            formatSopPlaybookPeriodKey(pb.cadence, pb.next_run_on) === nextPeriodKey
          ) {
            const advancedRunOn = computeNextSopPlaybookRunOn(
              pb.cadence,
              parseRawScheduleConfig(pb.schedule_config),
              nextWindow.endOn,
              { strictAfter: true },
            );
            await ctx.trx
              .updateTable('ludy_projects.sop_playbook')
              .set({
                next_run_on: advancedRunOn,
                updated_at: ctx.now,
              })
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', pb.id)
              .execute();
          }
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
          // Lock project row BEFORE reading existing spawned tasks & next milestone so concurrent
          // rollover_cycle / batch_spawn calls observe committed state cleanly.
          const lockedProject = await loadProject(ctx.trx, ctx.orgId, projectId, true);
          assertCanManage(ctx, lockedProject, userId);
          assertNotArchived(lockedProject);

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
      auditOutcomes.push({
        projectId,
        nextPeriodKey,
        status,
        playbooksRun,
        templatesSpawned,
        tasksCreated: projectTasksCreated,
      });
    }

    ctx.audit({
      billingMonth: monthWindow.billingMonth,
      projectCount: sortedProjectIds.length,
      spawnedProjectCount,
      alreadySpawnedProjectCount,
      noSourceProjectCount,
      skippedProjectCount,
      totalPlaybooksRun,
      totalTemplatesSpawned,
      totalTasksCreated,
      batchOutcomes: auditOutcomes,
    });

    return {
      billingMonth: monthWindow.billingMonth,
      spawnedProjectCount,
      alreadySpawnedProjectCount,
      noSourceProjectCount,
      skippedProjectCount,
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
  retainer_period_key: string | null;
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

    // 1. Discover parent projects for requested milestones; reject 404 if any milestone is missing or cross-org.
    const discoveredMilestones = await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select(['id', 'project_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', sortedMilestoneIds)
      .execute();

    if (discoveredMilestones.length !== sortedMilestoneIds.length) {
      throw new DomainError('MILESTONE_NOT_FOUND', 404, 'Không tìm thấy một hoặc nhiều cột mốc trong tổ chức');
    }

    // 2. Acquire advisory locks in canonical ascending projectId order.
    const sortedProjectIds = canonicalUniqueSortedIds(discoveredMilestones.map((m) => m.project_id));
    for (const projectId of sortedProjectIds) {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`projects.retainer.billing_proposal:${ctx.orgId}:${projectId}`}, 0))`.execute(
        ctx.trx,
      );
    }

    // 3. Pre-validate every parent project atomically (RBAC + non-archived) with FOR SHARE locks,
    //    and batch-validate all non-null client_party_ids in one query so an erased party skips gracefully.
    const projectsById = new Map<string, ProjectRow>();
    const clientPartyIdsToCheck = new Set<string>();
    for (const projectId of sortedProjectIds) {
      const project = await loadProject(ctx.trx, ctx.orgId, projectId, 'share');
      assertCanManage(ctx, project, userId);
      assertNotArchived(project);
      projectsById.set(projectId, project);
      if (project.client_party_id !== null) {
        clientPartyIdsToCheck.add(project.client_party_id);
      }
    }

    const validClientPartyIds = new Set<string>();
    if (clientPartyIdsToCheck.size > 0) {
      const liveParties = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', Array.from(clientPartyIdsToCheck))
        .where('erased_at', 'is', null)
        .execute();
      for (const party of liveParties) {
        validClientPartyIds.add(party.id);
      }
    }

    // 4. Re-query and lock all requested milestones FOR UPDATE in canonical ascending (project_id, id) order
    //    so status checks observe fresh locked rows and prevent AB-BA lock inversion.
    const orderedMilestones = (await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select([
        'id',
        'project_id',
        'status',
        'retainer_period_key',
        'billable_amount',
        'billing_currency',
        'billing_status',
        'billing_proposal_id',
        'finance_draft_id',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', sortedMilestoneIds)
      .orderBy('project_id', 'asc')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute()) as BatchBillingMilestoneMeta[];

    if (orderedMilestones.length !== sortedMilestoneIds.length) {
      throw new DomainError('MILESTONE_NOT_FOUND', 404, 'Không tìm thấy một hoặc nhiều cột mốc trong tổ chức');
    }

    const resolvedVatRate: ProjectMilestoneVatRate =
      input.vatRate ?? defaultSalesVatRate(vietnamToday(ctx.now));

    let createdCount = 0;
    let alreadyProposedCount = 0;
    let alreadyInvoicedCount = 0;
    let skippedCount = 0;
    const items: ProjectRetainerBatchRequestBillingProposalsItem[] = [];
    const auditOutcomes: Array<{
      milestoneId: string;
      projectId: string;
      status: ProjectRetainerBatchBillingItemStatus;
      proposalId: string | null;
    }> = [];

    for (const milestone of orderedMilestones) {
      const project = projectsById.get(milestone.project_id)!;
      if (milestone.status === 'archived') {
        skippedCount += 1;
        items.push({
          milestoneId: milestone.id,
          projectId: milestone.project_id,
          status: 'skipped_archived',
          proposalId: null,
        });
        auditOutcomes.push({
          milestoneId: milestone.id,
          projectId: milestone.project_id,
          status: 'skipped_archived',
          proposalId: null,
        });
        continue;
      }
      if (
        milestone.retainer_period_key === null ||
        milestone.billable_amount === null ||
        money(milestone.billable_amount).lessThanOrEqualTo(ZERO) ||
        (project.client_party_id !== null && !validClientPartyIds.has(project.client_party_id))
      ) {
        skippedCount += 1;
        items.push({
          milestoneId: milestone.id,
          projectId: milestone.project_id,
          status: 'skipped_not_billable',
          proposalId: null,
        });
        auditOutcomes.push({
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
        auditOutcomes.push({
          milestoneId: milestone.id,
          projectId: milestone.project_id,
          status: 'already_invoiced',
          proposalId: milestone.billing_proposal_id,
        });
        continue;
      }

      try {
        const res = await executeMilestoneRequestBillingProposalCore(
          ctx,
          {
            projectId: milestone.project_id,
            milestoneId: milestone.id,
            vatRate: resolvedVatRate,
            createPaymentIntent:
              milestone.billing_currency === 'VND' ? Boolean(input.createPaymentIntent) : false,
          },
          {
            skipAudit: true,
            preloadedProject: project,
            skipClientPartyCheck: true,
          },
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
        auditOutcomes.push({
          milestoneId: milestone.id,
          projectId: milestone.project_id,
          status,
          proposalId: res.proposalId,
        });
      } catch (error) {
        if (error instanceof DomainError) {
          if (error.code === 'MILESTONE_ALREADY_INVOICED') {
            alreadyInvoicedCount += 1;
            items.push({
              milestoneId: milestone.id,
              projectId: milestone.project_id,
              status: 'already_invoiced',
              proposalId: milestone.billing_proposal_id,
            });
            auditOutcomes.push({
              milestoneId: milestone.id,
              projectId: milestone.project_id,
              status: 'already_invoiced',
              proposalId: milestone.billing_proposal_id,
            });
            continue;
          }
          // Note: MILESTONE_BILLING_LOCKED originates from PostgreSQL 23505 which aborts the active
          // transaction (25P02 on subsequent statements), so let it propagate cleanly instead of catching.
          if (error.code === 'MILESTONE_ARCHIVED') {
            skippedCount += 1;
            items.push({
              milestoneId: milestone.id,
              projectId: milestone.project_id,
              status: 'skipped_archived',
              proposalId: null,
            });
            auditOutcomes.push({
              milestoneId: milestone.id,
              projectId: milestone.project_id,
              status: 'skipped_archived',
              proposalId: null,
            });
            continue;
          }
          if (error.code === 'MILESTONE_NOT_BILLABLE') {
            skippedCount += 1;
            items.push({
              milestoneId: milestone.id,
              projectId: milestone.project_id,
              status: 'skipped_not_billable',
              proposalId: null,
            });
            auditOutcomes.push({
              milestoneId: milestone.id,
              projectId: milestone.project_id,
              status: 'skipped_not_billable',
              proposalId: null,
            });
            continue;
          }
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
      vatRate: resolvedVatRate,
      createPaymentIntent: Boolean(input.createPaymentIntent),
      batchOutcomes: auditOutcomes,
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

export const projectRetainerOpsQueries = [
  projectRetainerMonthEndBriefInputs,
  projectRetainerMonthEndConsole,
];
