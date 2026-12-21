// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33B Slice 3 (#10549): Deterministic read-only Project Scope Creep & Change-Order Drafter source query.
// Enforces manager-only RBAC via assertCanManage (-> 403) BEFORE reading budget/rate/cost signals,
// respects project_visibility RLS, blocks templates and archived projects, runs strictly bounded scans
// (tasks LIMIT 30, milestones LIMIT 20, portal feedback LIMIT 20 with zero PII, existing COs LIMIT 20
// omitting decided_by_name/decided_by_email_hash/decision_note), tags all free-text tainted: true,
// and computes 100% decimal.js grounded rate and amount bounds (null whenever no explicit billable rate exists).
import { sql } from 'kysely';
import {
  PROJECT_CHANGE_ORDER_AMOUNT_DELTA_MAX_ABS,
  PROJECT_CHANGE_ORDER_DRAFT_EXISTING_COS_MAX,
  PROJECT_CHANGE_ORDER_DRAFT_FEEDBACK_MAX,
  PROJECT_CHANGE_ORDER_DRAFT_FEEDBACK_SNIPPET_MAX,
  PROJECT_CHANGE_ORDER_DRAFT_MILESTONES_MAX,
  PROJECT_CHANGE_ORDER_DRAFT_TASKS_MAX,
  PROJECT_CHANGE_ORDER_HOURS_DELTA_MINUTES_MAX,
  PROJECT_CHANGE_ORDER_SCHEDULE_DELTA_DAYS_MAX,
  zProjectChangeOrderVyDraftInput,
  type ProjectBudgetCurrency,
  type ProjectChangeOrderDraftExistingOrder,
  type ProjectChangeOrderDraftFeedbackEvidence,
  type ProjectChangeOrderDraftMetrics,
  type ProjectChangeOrderDraftMilestoneEvidence,
  type ProjectChangeOrderDraftSignal,
  type ProjectChangeOrderDraftTaskEvidence,
  type ProjectChangeOrderStatus,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { loadProjectsAiMeta } from './roadmap.ts';
import {
  READERS,
  assertCanManage,
  assertNotArchived,
  loadProject,
  loadProjectBudgetSummary,
  loadProjectMarginSummary,
  userOf,
  type ProjectRow,
  type Trx,
} from './shared.ts';
import { checkProjectsVyAccess } from './tasks-from-note.ts';

const TASK_TITLE_MAX = 240;
const MILESTONE_NAME_MAX = 120;
const CO_TITLE_MAX = 200;

export interface ProjectChangeOrderDraftSource {
  projectId: string;
  projectName: string;
  asOfDate: string;
  locale: 'vi' | 'en';
  currency: ProjectBudgetCurrency;
  metrics: ProjectChangeOrderDraftMetrics;
  signals: ProjectChangeOrderDraftSignal[];
  overrunTasks: ProjectChangeOrderDraftTaskEvidence[];
  overdueMilestones: ProjectChangeOrderDraftMilestoneEvidence[];
  portalFeedback: ProjectChangeOrderDraftFeedbackEvidence[];
  existingChangeOrders: ProjectChangeOrderDraftExistingOrder[];
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

interface RawTimeAggRow {
  logged_total_minutes: number;
  logged_billable_minutes: number;
  rated_billable_minutes: number;
  rated_billable_weighted_sum: string;
}

interface RawTaskAggRow {
  overrun_task_count: number;
  unestimated_task_count: number;
  task_overrun_minutes: number;
  unestimated_logged_minutes: number;
  billable_task_overrun_minutes: number;
  billable_unestimated_logged_minutes: number;
}

interface RawTaskEvidenceRow {
  task_id: string;
  title: string;
  status: string;
  estimated_minutes: number | null;
  logged_minutes: number;
  overrun_minutes: number;
  unestimated: boolean;
}

interface RawMilestoneAggRow {
  overdue_count: number;
  max_slip_days: number;
}

interface RawMilestoneEvidenceRow {
  milestone_id: string;
  name: string;
  target_on: Date | string;
  slip_days: number;
  billable_amount: string | null;
}

interface RawFeedbackAggRow {
  open_count: number;
}

interface RawFeedbackEvidenceRow {
  feedback_id: string;
  task_title: string | null;
  body: string | null;
  created_at: Date | string;
}

interface RawExistingCoAggRow {
  total_count: number;
  applied_hours_delta_minutes: string | number;
}

interface RawExistingCoRow {
  id: string;
  code: string;
  title: string;
  amount_delta: string;
  hours_delta_minutes: number;
  schedule_delta_days: number;
  status: ProjectChangeOrderStatus;
  created_at: Date | string;
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function toIso(value: Date | string): string {
  return toDate(value).toISOString();
}

function formatLocalDate(value: Date | string): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      return trimmed.slice(0, 10);
    }
  }
  return toDate(value).toISOString().slice(0, 10);
}

function formatMoney2(value: ReturnType<typeof money>): string {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

function clampText(raw: string | null | undefined, max: number): string {
  if (!raw) return '';
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, Math.max(1, max - 3)).trimEnd()}...`;
}

async function loadNonTemplateProject(
  trx: Trx,
  orgId: string,
  projectId: string,
): Promise<ProjectRow> {
  try {
    return await loadProject(trx, orgId, projectId, false);
  } catch (err) {
    if (err instanceof DomainError && err.code === 'PROJECT_NOT_FOUND') {
      const tmpl = await trx
        .selectFrom('ludy_projects.project')
        .select('id')
        .where('org_id', '=', orgId)
        .where('id', '=', projectId)
        .where('is_template', '=', true)
        .executeTakeFirst();
      if (tmpl) {
        throw new DomainError(
          'PROJECT_TEMPLATE_FORBIDDEN',
          409,
          'Không hỗ trợ phụ lục thay đổi phạm vi trên dự án mẫu',
        );
      }
    }
    throw err;
  }
}

export const projectChangeOrderDraftSource = defineQuery({
  name: 'projects.change_order.draft_source',
  access: READERS,
  input: zProjectChangeOrderVyDraftInput,
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  async handler(ctx, input): Promise<ProjectChangeOrderDraftSource> {
    const userId = userOf(ctx.actor);
    const project = await loadNonTemplateProject(ctx.trx, ctx.orgId, input.projectId);
    // Manager RBAC check runs strictly BEFORE reading any budget, rate, cost, or scope signals.
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const locale: 'vi' | 'en' = input.locale ?? 'vi';

    const vyAccess = await checkProjectsVyAccess(ctx, { requireNotes: false });
    const aiMeta = await loadProjectsAiMeta(ctx.trx, ctx.orgId);
    const aiAllowed = vyAccess.reason !== 'forbidden';
    const aiStopped = vyAccess.reason === 'paused' || aiMeta.aiStopped;
    const aiBudgetSpent = vyAccess.reason === 'budget' || aiMeta.aiBudgetSpent;

    const budgetSummary = await loadProjectBudgetSummary(ctx.trx, ctx.orgId, project);
    const marginSummary = await loadProjectMarginSummary(ctx.trx, ctx.orgId, project);
    const currency: ProjectBudgetCurrency = project.budget_currency ?? budgetSummary.currency;

    // 1. Time aggregate and explicit positive billable hourly rate (zero fallback to internal cost rate).
    const { rows: timeAggRows } = await sql<RawTimeAggRow>`
      SELECT
        COALESCE(pg_catalog.sum(te.duration_minutes), 0)::int AS logged_total_minutes,
        COALESCE(pg_catalog.sum(CASE WHEN te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS logged_billable_minutes,
        COALESCE(
          pg_catalog.sum(
            CASE
              WHEN te.billable AND te.hourly_rate IS NOT NULL AND te.hourly_rate > 0
              THEN te.duration_minutes
              ELSE 0
            END
          ),
          0
        )::int AS rated_billable_minutes,
        COALESCE(
          pg_catalog.sum(
            CASE
              WHEN te.billable AND te.hourly_rate IS NOT NULL AND te.hourly_rate > 0
              THEN te.duration_minutes::numeric * te.hourly_rate
              ELSE 0
            END
          ),
          0
        )::text AS rated_billable_weighted_sum
      FROM ludy_projects.time_entry te
      WHERE te.org_id = ${ctx.orgId}::uuid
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
        )`.execute(ctx.trx);

    const timeAgg = timeAggRows[0];
    const asOfDate = aiMeta.todayVn;
    const loggedTotalMinutes = Math.max(0, Number(timeAgg?.logged_total_minutes ?? 0));
    const loggedBillableMinutes = Math.max(0, Number(timeAgg?.logged_billable_minutes ?? 0));
    const ratedBillableMinutes = Math.max(0, Number(timeAgg?.rated_billable_minutes ?? 0));

    let groundedHourlyRate: string | null = null;
    if (ratedBillableMinutes > 0) {
      const rateDec = money(timeAgg?.rated_billable_weighted_sum ?? '0')
        .div(ratedBillableMinutes)
        .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      if (rateDec.isFinite() && rateDec.greaterThan(0)) {
        groundedHourlyRate = formatMoney2(rateDec);
      }
    }

    // 2. Overrun & unestimated tasks (exact totals + bounded LIMIT 30).
    // Keep total logged minutes for scope-effort signals while separating billable overrun/unestimated
    // minutes so non-billable rework never inflates groundedSuggestedAmountDelta.
    const { rows: taskAggRows } = await sql<RawTaskAggRow>`
      WITH task_time AS (
        SELECT
          te.task_id,
          COALESCE(pg_catalog.sum(te.duration_minutes), 0)::int AS logged_minutes,
          COALESCE(
            pg_catalog.sum(te.duration_minutes) FILTER (WHERE te.billable IS TRUE),
            0
          )::int AS billable_logged_minutes
        FROM ludy_projects.time_entry te
        WHERE te.org_id = ${ctx.orgId}::uuid
          AND te.project_id = ${project.id}::uuid
          AND te.task_id IS NOT NULL
          AND te.ended_at IS NOT NULL
          AND te.duration_minutes IS NOT NULL
          AND te.duration_minutes > 0
        GROUP BY te.task_id
      ),
      scoped_tasks AS (
        SELECT
          pt.task_id,
          pt.estimated_minutes,
          COALESCE(tt.logged_minutes, 0)::int AS logged_minutes,
          COALESCE(tt.billable_logged_minutes, 0)::int AS billable_logged_minutes
        FROM ludy_projects.project_task pt
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id
         AND t.id = pt.task_id
        LEFT JOIN task_time tt
          ON tt.task_id = pt.task_id
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND pt.project_id = ${project.id}::uuid
          AND t.status <> 'cancelled'
      )
      SELECT
        COALESCE(
          pg_catalog.count(*) FILTER (
            WHERE estimated_minutes IS NOT NULL
              AND estimated_minutes > 0
              AND logged_minutes > estimated_minutes
          ),
          0
        )::int AS overrun_task_count,
        COALESCE(
          pg_catalog.count(*) FILTER (
            WHERE (estimated_minutes IS NULL OR estimated_minutes = 0)
              AND logged_minutes > 0
          ),
          0
        )::int AS unestimated_task_count,
        COALESCE(
          pg_catalog.sum(
            CASE
              WHEN estimated_minutes IS NOT NULL
                AND estimated_minutes > 0
                AND logged_minutes > estimated_minutes
              THEN logged_minutes - estimated_minutes
              ELSE 0
            END
          ),
          0
        )::int AS task_overrun_minutes,
        COALESCE(
          pg_catalog.sum(
            CASE
              WHEN (estimated_minutes IS NULL OR estimated_minutes = 0)
                AND logged_minutes > 0
              THEN logged_minutes
              ELSE 0
            END
          ),
          0
        )::int AS unestimated_logged_minutes,
        COALESCE(
          pg_catalog.sum(
            CASE
              WHEN estimated_minutes IS NOT NULL
                AND estimated_minutes > 0
                AND billable_logged_minutes > estimated_minutes
              THEN billable_logged_minutes - estimated_minutes
              ELSE 0
            END
          ),
          0
        )::int AS billable_task_overrun_minutes,
        COALESCE(
          pg_catalog.sum(
            CASE
              WHEN (estimated_minutes IS NULL OR estimated_minutes = 0)
                AND billable_logged_minutes > 0
              THEN billable_logged_minutes
              ELSE 0
            END
          ),
          0
        )::int AS billable_unestimated_logged_minutes
      FROM scoped_tasks`.execute(ctx.trx);

    const taskAgg = taskAggRows[0];
    const overrunTaskCount = Math.max(0, Number(taskAgg?.overrun_task_count ?? 0));
    const unestimatedTaskCount = Math.max(0, Number(taskAgg?.unestimated_task_count ?? 0));
    const taskOverrunMinutes = Math.max(0, Number(taskAgg?.task_overrun_minutes ?? 0));
    const unestimatedLoggedMinutes = Math.max(0, Number(taskAgg?.unestimated_logged_minutes ?? 0));
    const billableTaskOverrunMinutes = Math.max(
      0,
      Number(taskAgg?.billable_task_overrun_minutes ?? 0),
    );
    const billableUnestimatedLoggedMinutes = Math.max(
      0,
      Number(taskAgg?.billable_unestimated_logged_minutes ?? 0),
    );

    const { rows: taskEvidenceRows } = await sql<RawTaskEvidenceRow>`
      WITH task_time AS (
        SELECT
          te.task_id,
          COALESCE(pg_catalog.sum(te.duration_minutes), 0)::int AS logged_minutes
        FROM ludy_projects.time_entry te
        WHERE te.org_id = ${ctx.orgId}::uuid
          AND te.project_id = ${project.id}::uuid
          AND te.task_id IS NOT NULL
          AND te.ended_at IS NOT NULL
          AND te.duration_minutes IS NOT NULL
          AND te.duration_minutes > 0
        GROUP BY te.task_id
      )
      SELECT
        pt.task_id,
        t.title,
        t.status,
        pt.estimated_minutes,
        COALESCE(tt.logged_minutes, 0)::int AS logged_minutes,
        CASE
          WHEN pt.estimated_minutes IS NOT NULL
            AND pt.estimated_minutes > 0
            AND COALESCE(tt.logged_minutes, 0) > pt.estimated_minutes
          THEN (COALESCE(tt.logged_minutes, 0) - pt.estimated_minutes)::int
          ELSE 0
        END AS overrun_minutes,
        ((pt.estimated_minutes IS NULL OR pt.estimated_minutes = 0) AND COALESCE(tt.logged_minutes, 0) > 0) AS unestimated
      FROM ludy_projects.project_task pt
      JOIN ludy_kernel.task t
        ON t.org_id = pt.org_id
       AND t.id = pt.task_id
      LEFT JOIN task_time tt
        ON tt.task_id = pt.task_id
      WHERE pt.org_id = ${ctx.orgId}::uuid
        AND pt.project_id = ${project.id}::uuid
        AND t.status <> 'cancelled'
        AND (
          (
            pt.estimated_minutes IS NOT NULL
            AND pt.estimated_minutes > 0
            AND COALESCE(tt.logged_minutes, 0) > pt.estimated_minutes
          )
          OR (
            (pt.estimated_minutes IS NULL OR pt.estimated_minutes = 0)
            AND COALESCE(tt.logged_minutes, 0) > 0
          )
        )
      ORDER BY
        CASE
          WHEN pt.estimated_minutes IS NOT NULL AND pt.estimated_minutes > 0
          THEN COALESCE(tt.logged_minutes, 0) - pt.estimated_minutes
          ELSE COALESCE(tt.logged_minutes, 0)
        END DESC,
        COALESCE(tt.logged_minutes, 0) DESC,
        pt.task_id ASC
      LIMIT ${PROJECT_CHANGE_ORDER_DRAFT_TASKS_MAX}`.execute(ctx.trx);

    const overrunTasks: ProjectChangeOrderDraftTaskEvidence[] = taskEvidenceRows.map((row) => ({
      taskId: row.task_id,
      title: clampText(row.title, TASK_TITLE_MAX),
      status: row.status,
      estimatedMinutes: row.estimated_minutes !== null ? Number(row.estimated_minutes) : null,
      loggedMinutes: Math.max(0, Number(row.logged_minutes)),
      overrunMinutes: Math.max(0, Number(row.overrun_minutes)),
      unestimated: Boolean(row.unestimated),
      tainted: true,
    }));

    // 3. Overdue open milestones (exact totals + bounded LIMIT 20).
    const { rows: milestoneAggRows } = await sql<RawMilestoneAggRow>`
      SELECT
        COALESCE(pg_catalog.count(*), 0)::int AS overdue_count,
        COALESCE(pg_catalog.max((${asOfDate}::date - pm.target_on)::int), 0)::int AS max_slip_days
      FROM ludy_projects.project_milestone pm
      WHERE pm.org_id = ${ctx.orgId}::uuid
        AND pm.project_id = ${project.id}::uuid
        AND pm.status = 'open'
        AND pm.target_on IS NOT NULL
        AND pm.target_on < ${asOfDate}::date`.execute(ctx.trx);

    const milestoneAgg = milestoneAggRows[0];
    const overdueMilestoneCount = Math.max(0, Number(milestoneAgg?.overdue_count ?? 0));
    const maxMilestoneSlipDays = Math.max(0, Number(milestoneAgg?.max_slip_days ?? 0));

    const { rows: milestoneEvidenceRows } = await sql<RawMilestoneEvidenceRow>`
      SELECT
        pm.id AS milestone_id,
        pm.name,
        pm.target_on,
        (${asOfDate}::date - pm.target_on)::int AS slip_days,
        pm.billable_amount::text AS billable_amount
      FROM ludy_projects.project_milestone pm
      WHERE pm.org_id = ${ctx.orgId}::uuid
        AND pm.project_id = ${project.id}::uuid
        AND pm.status = 'open'
        AND pm.target_on IS NOT NULL
        AND pm.target_on < ${asOfDate}::date
      ORDER BY pm.target_on ASC, pm.id ASC
      LIMIT ${PROJECT_CHANGE_ORDER_DRAFT_MILESTONES_MAX}`.execute(ctx.trx);

    const overdueMilestones: ProjectChangeOrderDraftMilestoneEvidence[] = milestoneEvidenceRows.map(
      (row) => ({
        milestoneId: row.milestone_id,
        name: clampText(row.name, MILESTONE_NAME_MAX),
        targetOn: formatLocalDate(row.target_on),
        slipDays: Math.max(1, Number(row.slip_days)),
        billableAmount:
          row.billable_amount !== null ? formatMoney2(money(row.billable_amount)) : null,
        tainted: true,
      }),
    );

    // 4. Unresolved Client Portal changes_requested feedback (LIMIT 20, strictly ZERO client PII).
    // Explicitly omits author_name and submitter_email_hash; guards meeting-sourced task titles.
    const { rows: feedbackAggRows } = await sql<RawFeedbackAggRow>`
      SELECT COALESCE(pg_catalog.count(*), 0)::int AS open_count
      FROM ludy_projects.portal_feedback pf
      WHERE pf.org_id = ${ctx.orgId}::uuid
        AND pf.project_id = ${project.id}::uuid
        AND pf.verdict = 'changes_requested'
        AND pf.resolution_status <> 'resolved'`.execute(ctx.trx);

    const openChangesRequestedCount = Math.max(0, Number(feedbackAggRows[0]?.open_count ?? 0));

    const { rows: feedbackEvidenceRows } = await sql<RawFeedbackEvidenceRow>`
      SELECT
        pf.id AS feedback_id,
        CASE
          WHEN pt.id IS NULL THEN NULL
          WHEN m.from_meeting THEN pt.client_title
          ELSE COALESCE(pt.client_title, t.title)
        END AS task_title,
        pf.body,
        pf.created_at
      FROM ludy_projects.portal_feedback pf
      LEFT JOIN ludy_projects.portal_task pt
        ON pt.org_id = pf.org_id
       AND pt.project_id = pf.project_id
       AND pt.id = pf.portal_task_id
      LEFT JOIN ludy_kernel.task t
        ON t.org_id = pt.org_id
       AND t.id = pt.task_id
      LEFT JOIN LATERAL (
        SELECT COALESCE((
          t.id IS NOT NULL
          AND pg_catalog.jsonb_typeof(t.source_ref) = 'object'
          AND (
            pg_catalog.left(t.source_ref ->> 'type', 9) = 'meetings.'
            OR pg_catalog.left(t.source_ref ->> 'via', 9) = 'meetings.'
            OR (
              t.source_ref ->> 'type' = 'projects.roadmap_item'
              AND EXISTS (
                WITH RECURSIVE chain(item_id) AS (
                  SELECT CASE
                    WHEN pg_catalog.lower(t.source_ref ->> 'id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      THEN (pg_catalog.lower(t.source_ref ->> 'id'))::uuid
                  END
                  UNION
                  SELECT i.merged_into_item_id
                  FROM chain c
                  JOIN ludy_projects.roadmap_item i
                    ON i.org_id = t.org_id
                   AND i.id = c.item_id
                  WHERE i.merged_into_item_id IS NOT NULL
                )
                SELECT 1
                FROM chain c
                JOIN ludy_projects.roadmap_signal rs
                  ON rs.org_id = t.org_id
                 AND rs.roadmap_item_id = c.item_id
                WHERE rs.source_type = 'meetings.meeting'
              )
            )
          )
        ), false) AS from_meeting
      ) m ON true
      WHERE pf.org_id = ${ctx.orgId}::uuid
        AND pf.project_id = ${project.id}::uuid
        AND pf.verdict = 'changes_requested'
        AND pf.resolution_status <> 'resolved'
      ORDER BY pf.created_at DESC, pf.id DESC
      LIMIT ${PROJECT_CHANGE_ORDER_DRAFT_FEEDBACK_MAX}`.execute(ctx.trx);

    const portalFeedback: ProjectChangeOrderDraftFeedbackEvidence[] = feedbackEvidenceRows.map(
      (row) => ({
        feedbackId: row.feedback_id,
        taskTitle: row.task_title ? clampText(row.task_title, TASK_TITLE_MAX) : null,
        snippet: clampText(row.body, PROJECT_CHANGE_ORDER_DRAFT_FEEDBACK_SNIPPET_MAX),
        createdAt: toIso(row.created_at),
        tainted: true,
      }),
    );

    // 5. Recent existing non-cancelled Change Orders (LIMIT 20, omitting decided_by_name, decided_by_email_hash, decision_note).
    const { rows: coAggRows } = await sql<RawExistingCoAggRow>`
      SELECT
        COALESCE(pg_catalog.count(*), 0)::int AS total_count,
        COALESCE(
          pg_catalog.sum(co.hours_delta_minutes) FILTER (WHERE co.status = 'applied'),
          0
        )::bigint AS applied_hours_delta_minutes
      FROM ludy_projects.project_change_order co
      WHERE co.org_id = ${ctx.orgId}::uuid
        AND co.project_id = ${project.id}::uuid
        AND co.status <> 'cancelled'`.execute(ctx.trx);

    const existingChangeOrderCount = Math.max(0, Number(coAggRows[0]?.total_count ?? 0));
    const appliedHoursCoveredMinutes = Math.max(
      0,
      Number(coAggRows[0]?.applied_hours_delta_minutes ?? 0),
    );

    const { rows: existingCoRows } = await sql<RawExistingCoRow>`
      SELECT
        co.id,
        co.code,
        co.title,
        co.amount_delta::text AS amount_delta,
        co.hours_delta_minutes,
        co.schedule_delta_days,
        co.status,
        co.created_at
      FROM ludy_projects.project_change_order co
      WHERE co.org_id = ${ctx.orgId}::uuid
        AND co.project_id = ${project.id}::uuid
        AND co.status <> 'cancelled'
      ORDER BY co.created_at DESC, co.id DESC
      LIMIT ${PROJECT_CHANGE_ORDER_DRAFT_EXISTING_COS_MAX}`.execute(ctx.trx);

    const existingChangeOrders: ProjectChangeOrderDraftExistingOrder[] = existingCoRows.map(
      (row) => ({
        id: row.id,
        code: row.code,
        title: clampText(row.title, CO_TITLE_MAX),
        amountDelta: formatMoney2(money(row.amount_delta)),
        hoursDeltaMinutes: Number(row.hours_delta_minutes),
        scheduleDeltaDays: Number(row.schedule_delta_days),
        status: row.status,
        createdAt: toIso(row.created_at),
        tainted: true,
      }),
    );

    // 6. Compute deterministic project hours overrun and grounded decimal bounds.
    let projectHoursOverrunMinutes = 0;
    if (project.budget_hours !== null) {
      const budgetHoursDec = money(project.budget_hours);
      if (budgetHoursDec.isFinite() && budgetHoursDec.greaterThanOrEqualTo(0)) {
        const budgetMinutes = budgetHoursDec
          .times(60)
          .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
          .toNumber();
        if (loggedBillableMinutes > budgetMinutes) {
          projectHoursOverrunMinutes = loggedBillableMinutes - budgetMinutes;
        }
      }
    }

    // Net hours already covered by applied Change Orders out of task-level overrun/unestimated totals
    // (project.budget_hours already incorporates applied Change Orders via projects.change_order.apply).
    const netTaskAndUnestimatedMinutes = Math.max(
      0,
      taskOverrunMinutes + unestimatedLoggedMinutes - appliedHoursCoveredMinutes,
    );
    const groundedOverrunMinutes = Math.max(
      projectHoursOverrunMinutes,
      netTaskAndUnestimatedMinutes,
    );
    const groundedSuggestedHoursDeltaMinutes = Math.min(
      PROJECT_CHANGE_ORDER_HOURS_DELTA_MINUTES_MAX,
      groundedOverrunMinutes,
    );
    const groundedSuggestedScheduleDeltaDays = Math.min(
      PROJECT_CHANGE_ORDER_SCHEDULE_DELTA_DAYS_MAX,
      maxMilestoneSlipDays,
    );

    // Price suggested amount delta strictly from billable overrun/unestimated minutes (net of applied COs)
    // so non-billable rework stays visible as scope-effort signals without inflating billed amounts.
    const netBillableTaskAndUnestimatedMinutes = Math.max(
      0,
      billableTaskOverrunMinutes + billableUnestimatedLoggedMinutes - appliedHoursCoveredMinutes,
    );
    const groundedBillableOverrunMinutes = Math.max(
      projectHoursOverrunMinutes,
      netBillableTaskAndUnestimatedMinutes,
    );
    const groundedBillableSuggestedHoursDeltaMinutes = Math.min(
      PROJECT_CHANGE_ORDER_HOURS_DELTA_MINUTES_MAX,
      groundedBillableOverrunMinutes,
    );

    let groundedSuggestedAmountDelta: string | null = null;
    if (groundedHourlyRate !== null && groundedBillableSuggestedHoursDeltaMinutes > 0) {
      const rawAmount = money(groundedHourlyRate)
        .times(groundedBillableSuggestedHoursDeltaMinutes)
        .div(60)
        .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      const maxAbs = money(PROJECT_CHANGE_ORDER_AMOUNT_DELTA_MAX_ABS);
      if (rawAmount.isFinite() && rawAmount.greaterThan(0)) {
        const bounded = rawAmount.greaterThan(maxAbs) ? maxAbs : rawAmount;
        groundedSuggestedAmountDelta = formatMoney2(bounded);
      }
    }
    const groundedMaxAmountDelta = groundedSuggestedAmountDelta;

    const signals: ProjectChangeOrderDraftSignal[] = [];
    if (projectHoursOverrunMinutes > 0 || overrunTaskCount > 0) {
      const overrunMins = Math.max(projectHoursOverrunMinutes, taskOverrunMinutes);
      signals.push({
        code: 'HOURS_OVERRUN',
        severity: projectHoursOverrunMinutes > 0 || taskOverrunMinutes >= 240 ? 'critical' : 'warn',
        count: Math.max(overrunTaskCount, projectHoursOverrunMinutes > 0 ? 1 : 0),
        overrunMinutes: overrunMins,
        maxSlipDays: null,
      });
    }
    if (unestimatedTaskCount > 0) {
      signals.push({
        code: 'UNESTIMATED_SCOPE_TASKS',
        severity: unestimatedLoggedMinutes >= 120 || unestimatedTaskCount >= 2 ? 'warn' : 'info',
        count: unestimatedTaskCount,
        overrunMinutes: unestimatedLoggedMinutes,
        maxSlipDays: null,
      });
    }
    if (overdueMilestoneCount > 0) {
      signals.push({
        code: 'MILESTONE_SLIP',
        severity: maxMilestoneSlipDays >= 7 ? 'critical' : 'warn',
        count: overdueMilestoneCount,
        overrunMinutes: null,
        maxSlipDays: maxMilestoneSlipDays,
      });
    }
    if (openChangesRequestedCount > 0) {
      signals.push({
        code: 'PORTAL_CHANGE_REQUESTS',
        severity: openChangesRequestedCount >= 2 ? 'warn' : 'info',
        count: openChangesRequestedCount,
        overrunMinutes: null,
        maxSlipDays: null,
      });
    }

    const metrics: ProjectChangeOrderDraftMetrics = {
      currency,
      budgetAmount:
        budgetSummary.budgetAmount !== null ? formatMoney2(money(budgetSummary.budgetAmount)) : null,
      budgetHours:
        budgetSummary.budgetHours !== null ? formatMoney2(money(budgetSummary.budgetHours)) : null,
      spentAmount: formatMoney2(money(budgetSummary.spentAmount)),
      marginPercent:
        marginSummary.grossMarginPct !== null
          ? formatMoney2(money(marginSummary.grossMarginPct))
          : null,
      loggedBillableMinutes,
      loggedTotalMinutes,
      overrunTaskCount,
      unestimatedTaskCount,
      taskOverrunMinutes,
      unestimatedLoggedMinutes,
      projectHoursOverrunMinutes,
      overdueMilestoneCount,
      maxMilestoneSlipDays,
      openChangesRequestedCount,
      existingChangeOrderCount,
      groundedHourlyRate,
      groundedOverrunMinutes,
      groundedSuggestedHoursDeltaMinutes,
      groundedSuggestedScheduleDeltaDays,
      groundedSuggestedAmountDelta,
      groundedMaxAmountDelta,
    };

    return {
      projectId: project.id,
      projectName: clampText(project.name, TASK_TITLE_MAX),
      asOfDate,
      locale,
      currency,
      metrics,
      signals,
      overrunTasks,
      overdueMilestones,
      portalFeedback,
      existingChangeOrders,
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
    };
  },
});

export const projectChangeOrderDraftQueries = [projectChangeOrderDraftSource] as const;
