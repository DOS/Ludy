// SPDX-License-Identifier: AGPL-3.0-only
// Wave 29D Slice 1 (#9791, Refs #9790) & Slice 2 (#9792, Refs #9790): Project Retainer configuration,
// cycle status API, and idempotent cycle rollover engine (manual + opt-in worker).
// All writes execute through Runtime.execute() with assertCanManage + assertNotArchived (or verified worker actor).
// All reads execute under caller RLS (private_project_scope + le_scope) and redact feeAmount,
// feeCurrency, and milestone billing fields to null for non-managers (Wave 25 / 28A parity).
import { sql } from 'kysely';
import { z } from 'zod';
import { notifyMembers, ownersAndAdmins } from '@ludy/kernel';
import {
  DEFAULT_TIME_ZONE,
  PROJECT_LIST_LIMIT,
  PROJECT_MILESTONES_ACTIVE_MAX,
  PROJECT_RETAINER_ADVISOR_PROJECTS_MAX,
  PROJECT_RETAINER_TEMPLATE_IDS_MAX,
  tableWrite,
  todoDueInstant,
  vietnamToday,
  zId,
  zProjectRetainerRolloverCycleInput,
  zProjectRetainerStatusInput,
  zProjectRetainerUpdateConfigInput,
  type ProjectBudgetCurrency,
  type ProjectMilestoneBillingStatus,
  type ProjectMilestoneStatus,
  type ProjectPortfolioRetainerSummary,
  type ProjectRetainerAdvisorCounts,
  type ProjectRetainerAdvisorProjectFact,
  type ProjectRetainerAdvisorRiskKind,
  type ProjectRetainerCadence,
  type ProjectRetainerCurrentCycle,
  type ProjectRetainerCycleHistoryItem,
  type ProjectRetainerRolloverCycleResult,
  type ProjectRetainerRolloverMode,
  type ProjectRetainerStatusResult,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import {
  Decimal,
  computeRetainerCarryInHours,
  computeRetainerCycleBurnSummary,
  money,
  resolveRetainerPeriodWindow,
  type RetainerCycleBurnSummary,
} from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { loadProjectColumns, resolveTaskColumnId } from './columns.ts';
import { allocateProjectTaskNumbers } from './github.ts';
import { syncTaskLabels } from './labels.ts';
import { projectsManifest } from './manifest.ts';
import { loadMilestoneTaskCounts, nextMilestoneSortKey } from './milestones.ts';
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
  normalizeRetainerFeeAmountInput,
  normalizeRetainerHoursCapInput,
  normalizeRetainerRolloverCapInput,
  userOf,
  type ProjectRow,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const RETAINER_HISTORY_LIMIT = 24;
const RETAINER_WORKER_COMPONENT = 'worker:projects-retainer';
const TASK_TITLE_MAX = 300;
const SIXTY = new Decimal(60);

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });

function addIsoDays(isoDate: string, deltaDays: number): string {
  const [yStr, mStr, dStr] = isoDate.split('-');
  const dt = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + deltaDays));
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addOneIsoDay(isoDate: string): string {
  return addIsoDays(isoDate, 1);
}

export function subtractOneIsoDay(isoDate: string): string {
  return addIsoDays(isoDate, -1);
}

function buildRetainerMilestoneName(
  periodKey: string,
  startOn: string,
  activeNamesLower: ReadonlySet<string>,
): string {
  const base = `Gói định kỳ ${periodKey}`;
  if (!activeNamesLower.has(base.toLowerCase())) return base;
  const withStart = `${base} (${startOn})`;
  if (!activeNamesLower.has(withStart.toLowerCase())) return withStart;
  for (let n = 2; n <= PROJECT_MILESTONES_ACTIVE_MAX + 2; n += 1) {
    const candidate = `${base} (${startOn} #${n})`;
    if (!activeNamesLower.has(candidate.toLowerCase())) return candidate;
  }
  return `${base} (${startOn} #${PROJECT_MILESTONES_ACTIVE_MAX + 3})`;
}

function shouldAdvanceNextCycleOn(
  currentNextCycleOn: string | null,
  windowStartOn: string,
  windowNextCycleOn: string,
): boolean {
  if (currentNextCycleOn === null) return true;
  return currentNextCycleOn >= windowStartOn && currentNextCycleOn < windowNextCycleOn;
}

export function buildClonedTemplateTaskTitle(
  tpl: { name: string; title_prefix: string | null },
  periodKey: string,
): string {
  const prefix = tpl.title_prefix?.trim() ?? '';
  const name = tpl.name.trim();
  const core = prefix.length > 0 ? `${prefix} ${name}` : name;
  const suffix = ` (${periodKey})`;
  const maxCore = Math.max(1, TASK_TITLE_MAX - suffix.length);
  const clipped = core.length > maxCore ? core.slice(0, maxCore).trimEnd() : core;
  return `${clipped}${suffix}`;
}

function minutesToHoursString(minutes: number): string {
  const safe = Number.isFinite(minutes) && minutes > 0 ? Math.trunc(minutes) : 0;
  return new Decimal(safe).div(SIXTY).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

interface DailyTimeRow {
  work_date: string;
  billable_minutes: number;
  non_billable_minutes: number;
}

function sumWindowMinutes(
  dailyRows: readonly DailyTimeRow[],
  startOn: string,
  endOn: string,
): { billableMinutes: number; nonBillableMinutes: number } {
  let billableMinutes = 0;
  let nonBillableMinutes = 0;
  for (const row of dailyRows) {
    if (row.work_date >= startOn && row.work_date <= endOn) {
      billableMinutes += Number(row.billable_minutes ?? 0);
      nonBillableMinutes += Number(row.non_billable_minutes ?? 0);
    }
  }
  return { billableMinutes, nonBillableMinutes };
}

export async function queryVnToday(trx: Trx): Promise<string> {
  const { rows } = await sql<{ today_vn: string }>`
    SELECT (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today_vn`.execute(trx);
  if (rows[0]?.today_vn) return rows[0].today_vn;
  const nowVn = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const y = String(nowVn.getUTCFullYear()).padStart(4, '0');
  const m = String(nowVn.getUTCMonth() + 1).padStart(2, '0');
  const d = String(nowVn.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function queryDailyTimeBuckets(
  trx: Trx,
  orgId: string,
  projectId: string,
  minStartOn: string,
  maxEndOn: string,
): Promise<DailyTimeRow[]> {
  const windowStartIso = `${minStartOn}T00:00:00+07:00`;
  const windowEndExclusiveIso = `${addOneIsoDay(maxEndOn)}T00:00:00+07:00`;
  const { rows } = await sql<DailyTimeRow>`
    SELECT
      (te.started_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS work_date,
      COALESCE(pg_catalog.sum(CASE WHEN te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS billable_minutes,
      COALESCE(pg_catalog.sum(CASE WHEN NOT te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS non_billable_minutes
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
    GROUP BY 1`.execute(trx);
  return rows;
}

function isRetainerConfigured(project: ProjectRow): boolean {
  return (
    project.retainer_cadence !== null ||
    project.retainer_hours_cap !== null ||
    project.retainer_fee_amount !== null ||
    project.retainer_renewal_on !== null ||
    project.retainer_auto_rollover ||
    (project.retainer_template_ids !== null && project.retainer_template_ids.length > 0)
  );
}

export async function buildProjectRetainerStatus(
  trx: Trx,
  orgId: string,
  project: ProjectRow,
  isManager: boolean,
): Promise<ProjectRetainerStatusResult> {
  const [todayVn, cycleRows] = await Promise.all([
    queryVnToday(trx),
    trx
      .selectFrom('ludy_projects.project_milestone')
      .select([
        'id',
        'name',
        'status',
        'retainer_period_key',
        'retainer_period_start_on',
        'retainer_period_end_on',
        'retainer_hours_cap_snapshot',
        'retainer_carry_in_hours',
        'billable_amount',
        'billing_currency',
        'billing_status',
        'billing_due_on',
        'billed_amount',
        'collected_amount',
        'invoice_ref',
      ])
      .where('org_id', '=', orgId)
      .where('project_id', '=', project.id)
      .where('retainer_period_key', 'is not', null)
      .where('status', '<>', 'archived')
      .orderBy(sql`retainer_period_start_on DESC NULLS LAST`)
      .orderBy('retainer_period_key', 'desc')
      .limit(RETAINER_HISTORY_LIMIT)
      .execute(),
  ]);

  const rawTemplateIds = project.retainer_template_ids ?? [];
  let liveTemplateIds: string[] = [];
  if (rawTemplateIds.length > 0) {
    const liveTemplates = await trx
      .selectFrom('ludy_projects.project_issue_template')
      .select('id')
      .where('org_id', '=', orgId)
      .where('project_id', '=', project.id)
      .where('id', 'in', rawTemplateIds)
      .execute();
    const liveSet = new Set(liveTemplates.map((r) => r.id));
    liveTemplateIds = rawTemplateIds.filter((id) => liveSet.has(id));
  }

  const effectiveCadence: ProjectRetainerCadence | null =
    project.retainer_cadence ?? (project.billing_mode === 'retainer' ? 'monthly' : null);
  const currentWindow = effectiveCadence !== null ? resolveRetainerPeriodWindow(todayVn, effectiveCadence) : null;

  let minStartOn: string | null = currentWindow?.startOn ?? null;
  let maxEndOn: string | null = currentWindow?.endOn ?? null;
  for (const row of cycleRows) {
    if (row.retainer_period_start_on !== null) {
      if (minStartOn === null || row.retainer_period_start_on < minStartOn) {
        minStartOn = row.retainer_period_start_on;
      }
    }
    if (row.retainer_period_end_on !== null) {
      if (maxEndOn === null || row.retainer_period_end_on > maxEndOn) {
        maxEndOn = row.retainer_period_end_on;
      }
    }
  }

  const [dailyBuckets, countsById] = await Promise.all([
    minStartOn !== null && maxEndOn !== null
      ? queryDailyTimeBuckets(trx, orgId, project.id, minStartOn, maxEndOn)
      : Promise.resolve<DailyTimeRow[]>([]),
    loadMilestoneTaskCounts(
      trx,
      orgId,
      project.id,
      cycleRows.map((r) => r.id),
    ),
  ]);

  const cycles: ProjectRetainerCycleHistoryItem[] = cycleRows.map((row) => {
    const minutes =
      row.retainer_period_start_on !== null && row.retainer_period_end_on !== null
        ? sumWindowMinutes(dailyBuckets, row.retainer_period_start_on, row.retainer_period_end_on)
        : { billableMinutes: 0, nonBillableMinutes: 0 };
    const counts = countsById.get(row.id);
    return {
      milestoneId: row.id,
      name: row.name,
      periodKey: row.retainer_period_key!,
      startOn: row.retainer_period_start_on,
      endOn: row.retainer_period_end_on,
      status: row.status as ProjectMilestoneStatus,
      hoursCapSnapshot: formatRetainerHoursOutput(row.retainer_hours_cap_snapshot),
      carryInHours: formatRetainerHoursOutput(row.retainer_carry_in_hours),
      usedBillableHours: minutesToHoursString(minutes.billableMinutes),
      taskCount: counts?.task_count ?? 0,
      doneTaskCount: counts?.done_task_count ?? 0,
      billableAmount: isManager ? formatMilestoneMoneyOutput(row.billable_amount) : null,
      billingCurrency: isManager ? (row.billing_currency as ProjectBudgetCurrency) : null,
      billingStatus: isManager ? (row.billing_status as ProjectMilestoneBillingStatus) : null,
      billingDueOn: isManager ? row.billing_due_on : null,
      billedAmount: isManager ? formatMilestoneMoneyOutput(row.billed_amount) : null,
      collectedAmount: isManager ? formatMilestoneMoneyOutput(row.collected_amount) : null,
      invoiceRef: isManager ? row.invoice_ref : null,
    };
  });

  let currentCycle: ProjectRetainerCurrentCycle | null = null;
  if (currentWindow !== null) {
    const currentRow = cycleRows.find((r) => r.retainer_period_key === currentWindow.periodKey) ?? null;
    const hoursCap = currentRow?.retainer_hours_cap_snapshot ?? project.retainer_hours_cap;

    let carryInHours = '0.00';
    if (currentRow !== null) {
      carryInHours = formatRetainerHoursOutput(currentRow.retainer_carry_in_hours) ?? '0.00';
    } else if (project.retainer_rollover_mode === 'carry_unused') {
      const priorCycle = cycles.find(
        (c) => c.endOn !== null && addOneIsoDay(c.endOn) === currentWindow.startOn,
      );
      if (priorCycle) {
        const priorBaseCap = priorCycle.hoursCapSnapshot ?? project.retainer_hours_cap;
        if (priorBaseCap !== null) {
          const priorEffectiveCap = money(priorBaseCap)
            .plus(priorCycle.carryInHours !== null ? money(priorCycle.carryInHours) : new Decimal(0))
            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
            .toFixed(2);
          carryInHours = computeRetainerCarryInHours({
            rolloverMode: project.retainer_rollover_mode,
            previousEffectiveCapHours: priorEffectiveCap,
            previousUsedHours: priorCycle.usedBillableHours,
            rolloverCapHours: project.retainer_rollover_cap_hours,
          });
        }
      }
    }

    const currentMinutes = sumWindowMinutes(dailyBuckets, currentWindow.startOn, currentWindow.endOn);
    const burn = computeRetainerCycleBurnSummary({
      hoursCap,
      carryInHours,
      billableMinutes: currentMinutes.billableMinutes,
      nonBillableMinutes: currentMinutes.nonBillableMinutes,
      renewalOn: project.retainer_renewal_on,
      todayVn,
    });

    currentCycle = {
      periodKey: currentWindow.periodKey,
      startOn: currentWindow.startOn,
      endOn: currentWindow.endOn,
      nextCycleOn: currentWindow.nextCycleOn,
      milestoneId: currentRow?.id ?? null,
      hoursCap: burn.hoursCap,
      carryInHours: burn.carryInHours,
      effectiveCapHours: burn.effectiveCapHours,
      billableMinutes: burn.billableMinutes,
      nonBillableMinutes: burn.nonBillableMinutes,
      usedBillableHours: burn.usedBillableHours,
      usedNonBillableHours: burn.usedNonBillableHours,
      remainingHours: burn.remainingHours,
      overageHours: burn.overageHours,
      burnPct: burn.burnPct,
      burnStatus: burn.burnStatus,
      daysUntilRenewal: burn.daysUntilRenewal,
      renewalStatus: burn.renewalStatus,
    };
  }

  return {
    projectId: project.id,
    projectName: project.name,
    billingMode: project.billing_mode,
    canManage: isManager,
    configured: isRetainerConfigured(project),
    config: {
      cadence: project.retainer_cadence,
      hoursCap: formatRetainerHoursOutput(project.retainer_hours_cap),
      feeAmount: isManager ? formatRetainerFeeOutput(project.retainer_fee_amount) : null,
      feeCurrency: isManager ? project.retainer_fee_currency : null,
      rolloverMode: project.retainer_rollover_mode,
      rolloverCapHours: formatRetainerHoursOutput(project.retainer_rollover_cap_hours),
      autoRollover: project.retainer_auto_rollover,
      nextCycleOn: project.retainer_next_cycle_on,
      renewalOn: project.retainer_renewal_on,
      templateIds: liveTemplateIds,
    },
    currentCycle,
    cycles,
  };
}

export const projectRetainerStatus = defineQuery({
  name: 'projects.retainer.status',
  input: zProjectRetainerStatusInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectRetainerStatusResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const isManager = canManageProject(ctx.role, userId, project.owner_user_id);
    return buildProjectRetainerStatus(ctx.trx, ctx.orgId, project, isManager);
  },
});

export const projectRetainerUpdateConfig = defineCommand({
  name: 'projects.retainer.update_config',
  input: zProjectRetainerUpdateConfigInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project', [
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
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectRetainerStatusResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const nextCadence: ProjectRetainerCadence | null =
      input.cadence !== undefined ? input.cadence : project.retainer_cadence;
    const nextHoursCap =
      input.hoursCap !== undefined ? (normalizeRetainerHoursCapInput(input.hoursCap) ?? null) : project.retainer_hours_cap;
    const nextFeeAmount =
      input.feeAmount !== undefined
        ? (normalizeRetainerFeeAmountInput(input.feeAmount) ?? null)
        : project.retainer_fee_amount;
    const nextFeeCurrency: ProjectBudgetCurrency = input.feeCurrency ?? project.retainer_fee_currency;
    const nextRolloverMode: ProjectRetainerRolloverMode = input.rolloverMode ?? project.retainer_rollover_mode;
    const rawRolloverCap =
      input.rolloverCapHours !== undefined
        ? (normalizeRetainerRolloverCapInput(input.rolloverCapHours) ?? null)
        : project.retainer_rollover_cap_hours;
    const nextRolloverCapHours = nextRolloverMode === 'none' ? null : rawRolloverCap;
    const nextAutoRollover = input.autoRollover ?? project.retainer_auto_rollover;
    let nextCycleOn = input.nextCycleOn !== undefined ? input.nextCycleOn : project.retainer_next_cycle_on;
    const nextRenewalOn = input.renewalOn !== undefined ? input.renewalOn : project.retainer_renewal_on;

    if (nextAutoRollover && nextCadence === null) {
      throw new DomainError(
        'PROJECT_RETAINER_INVALID_CONFIG',
        422,
        'Cần chọn chu kỳ tháng hoặc quý trước khi bật tự động chuyển kỳ',
      );
    }

    const cadenceChanged = input.cadence !== undefined && input.cadence !== project.retainer_cadence;
    const nextCycleUnchangedOrUnset =
      input.nextCycleOn === undefined || input.nextCycleOn === project.retainer_next_cycle_on;
    if (
      nextAutoRollover &&
      nextCadence !== null &&
      (nextCycleOn === null || (cadenceChanged && nextCycleUnchangedOrUnset))
    ) {
      const todayVn = await queryVnToday(ctx.trx);
      nextCycleOn = resolveRetainerPeriodWindow(todayVn, nextCadence).nextCycleOn;
    }

    let nextTemplateIds: string[] | null = project.retainer_template_ids;
    if (input.templateIds !== undefined) {
      if (input.templateIds === null || input.templateIds.length === 0) {
        nextTemplateIds = null;
      } else {
        const uniqueIds = [...new Set(input.templateIds)];
        if (uniqueIds.length > PROJECT_RETAINER_TEMPLATE_IDS_MAX) {
          throw new DomainError(
            'PROJECT_RETAINER_INVALID_CONFIG',
            422,
            'Mỗi gói định kỳ tối đa 20 mẫu công việc lặp lại',
          );
        }
        const matched = await ctx.trx
          .selectFrom('ludy_projects.project_issue_template')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', 'in', uniqueIds)
          .execute();
        if (matched.length !== uniqueIds.length) {
          throw new DomainError(
            'PROJECT_RETAINER_TEMPLATE_NOT_FOUND',
            422,
            'Một hoặc nhiều mẫu công việc không thuộc dự án này',
          );
        }
        nextTemplateIds = uniqueIds;
      }
    }

    await ctx.trx
      .updateTable('ludy_projects.project')
      .set({
        retainer_cadence: nextCadence,
        retainer_hours_cap: nextHoursCap,
        retainer_fee_amount: nextFeeAmount,
        retainer_fee_currency: nextFeeCurrency,
        retainer_rollover_mode: nextRolloverMode,
        retainer_rollover_cap_hours: nextRolloverCapHours,
        retainer_auto_rollover: nextAutoRollover,
        retainer_next_cycle_on: nextCycleOn,
        retainer_renewal_on: nextRenewalOn,
        retainer_template_ids: nextTemplateIds,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', project.id)
      .execute();

    const updatedProject: ProjectRow = {
      ...project,
      retainer_cadence: nextCadence,
      retainer_hours_cap: nextHoursCap,
      retainer_fee_amount: nextFeeAmount,
      retainer_fee_currency: nextFeeCurrency,
      retainer_rollover_mode: nextRolloverMode,
      retainer_rollover_cap_hours: nextRolloverCapHours,
      retainer_auto_rollover: nextAutoRollover,
      retainer_next_cycle_on: nextCycleOn,
      retainer_renewal_on: nextRenewalOn,
      retainer_template_ids: nextTemplateIds,
      updated_at: ctx.now,
    };

    ctx.audit({
      projectId: project.id,
      cadence: nextCadence,
      hoursCap: nextHoursCap,
      feeAmount: nextFeeAmount,
      feeCurrency: nextFeeCurrency,
      rolloverMode: nextRolloverMode,
      rolloverCapHours: nextRolloverCapHours,
      autoRollover: nextAutoRollover,
      nextCycleOn,
      renewalOn: nextRenewalOn,
      templateCount: nextTemplateIds?.length ?? 0,
    });
    await ctx.emit('projects.retainer.config_updated', {
      projectId: project.id,
      cadence: nextCadence,
      rolloverMode: nextRolloverMode,
      autoRollover: nextAutoRollover,
    });
    await ctx.activity('projects.project', project.id, 'projects.retainer.config_updated', 'Cập nhật cấu hình gói định kỳ');

    return buildProjectRetainerStatus(ctx.trx, ctx.orgId, updatedProject, true);
  },
});

function noOpRolloverResult(
  projectId: string,
  reason: ProjectRetainerRolloverCycleResult['reason'],
  overrides: Partial<ProjectRetainerRolloverCycleResult> = {},
): ProjectRetainerRolloverCycleResult {
  return {
    projectId,
    created: false,
    reason,
    periodKey: null,
    startOn: null,
    endOn: null,
    nextCycleOn: null,
    milestoneId: null,
    hoursCapSnapshot: null,
    carryInHours: null,
    billableAmount: null,
    billingCurrency: null,
    tasksCreated: 0,
    notified: 0,
    ...overrides,
  };
}

export async function executeRetainerRolloverForProject(
  ctx: CommandContext,
  input: z.infer<typeof zProjectRetainerRolloverCycleInput>,
  options: { skipAdvisoryLock?: boolean; skipAudit?: boolean } = {},
): Promise<ProjectRetainerRolloverCycleResult> {
    const isSystem = ctx.actor.type === 'system';
    let userId: string | null = null;
    if (ctx.actor.type === 'system') {
      if (ctx.actor.component !== RETAINER_WORKER_COMPONENT) {
        throw new DomainError('FORBIDDEN', 403, 'Không có quyền thực hiện chuyển kỳ định kỳ tự động');
      }
    } else {
      userId = userOf(ctx.actor);
    }

    // 1. Serialize concurrent manual/worker rollovers for this project before row locking.
    if (!options.skipAdvisoryLock) {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`projects.retainer.rollover:${ctx.orgId}:${input.projectId}`}, 0))`.execute(
        ctx.trx,
      );
    }

    // 2. Lock project FOR UPDATE and validate authorization, active state, and retainer cadence.
    let project: ProjectRow;
    if (isSystem) {
      const row = await ctx.trx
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
          'created_by',
          'created_at',
          'updated_at',
          'is_template',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.projectId)
        .forUpdate()
        .executeTakeFirst();
      if (!row || row.is_template || row.status !== 'active' || row.billing_mode !== 'retainer') {
        return noOpRolloverResult(input.projectId, 'project_inactive');
      }
      project = row as unknown as ProjectRow;
    } else {
      project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
      assertCanManage(ctx, project, userId!);
      assertNotArchived(project);
      if (project.billing_mode !== 'retainer') {
        throw new DomainError(
          'PROJECT_RETAINER_INVALID_CONFIG',
          422,
          'Dự án chưa bật hình thức gói dịch vụ định kỳ',
        );
      }
    }

    const cadence = project.retainer_cadence;
    if (cadence === null) {
      if (isSystem) {
        return noOpRolloverResult(project.id, 'cadence_unset', {
          nextCycleOn: project.retainer_next_cycle_on,
        });
      }
      throw new DomainError(
        'PROJECT_RETAINER_INVALID_CONFIG',
        422,
        'Cần chọn chu kỳ tháng hoặc quý trước khi tạo kỳ định kỳ mới',
      );
    }

    const todayVn = await queryVnToday(ctx.trx);

    if (isSystem) {
      if (!project.retainer_auto_rollover) {
        return noOpRolloverResult(project.id, 'auto_disabled', {
          nextCycleOn: project.retainer_next_cycle_on,
        });
      }
      if (project.retainer_next_cycle_on === null || project.retainer_next_cycle_on > todayVn) {
        return noOpRolloverResult(project.id, 'not_due', {
          nextCycleOn: project.retainer_next_cycle_on,
        });
      }
    }

    const targetDateOn = isSystem ? project.retainer_next_cycle_on! : (input.targetDateOn ?? todayVn);
    const targetWindow = resolveRetainerPeriodWindow(targetDateOn, cadence);

    // 3. Renewal-expiry guard: NEVER generate or bill a cycle starting after retainer_renewal_on.
    if (project.retainer_renewal_on !== null && targetWindow.startOn > project.retainer_renewal_on) {
      return noOpRolloverResult(project.id, 'renewal_expired', {
        periodKey: targetWindow.periodKey,
        startOn: targetWindow.startOn,
        endOn: targetWindow.endOn,
        nextCycleOn: project.retainer_next_cycle_on,
      });
    }

    // 4. Idempotent lookup across ALL statuses (including archived -> archived-period non-resurrection).
    const existingPeriod = await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select([
        'id',
        'status',
        'retainer_period_start_on',
        'retainer_period_end_on',
        'retainer_hours_cap_snapshot',
        'retainer_carry_in_hours',
        'billable_amount',
        'billing_currency',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('retainer_period_key', '=', targetWindow.periodKey)
      .executeTakeFirst();

    if (existingPeriod) {
      let nextCycleOn = project.retainer_next_cycle_on;
      if (shouldAdvanceNextCycleOn(nextCycleOn, targetWindow.startOn, targetWindow.nextCycleOn)) {
        nextCycleOn = targetWindow.nextCycleOn;
        await ctx.trx
          .updateTable('ludy_projects.project')
          .set({
            retainer_next_cycle_on: nextCycleOn,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', project.id)
          .execute();
      }
      return {
        projectId: project.id,
        created: false,
        reason: 'already_exists',
        periodKey: targetWindow.periodKey,
        startOn: existingPeriod.retainer_period_start_on ?? targetWindow.startOn,
        endOn: existingPeriod.retainer_period_end_on ?? targetWindow.endOn,
        nextCycleOn,
        milestoneId: existingPeriod.id,
        hoursCapSnapshot: formatRetainerHoursOutput(existingPeriod.retainer_hours_cap_snapshot),
        carryInHours: formatRetainerHoursOutput(existingPeriod.retainer_carry_in_hours),
        billableAmount: formatMilestoneMoneyOutput(existingPeriod.billable_amount),
        billingCurrency: existingPeriod.billing_currency as ProjectBudgetCurrency,
        tasksCreated: 0,
        notified: 0,
      };
    }

    // 4b. Overlap guard across cadence switches (e.g. monthly 2026-07 + 2026-08 -> quarterly 2026-Q3):
    // NEVER double-bill overlapping calendar dates across any retainer milestone (including archived).
    const overlappingPeriod = await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select([
        'id',
        'retainer_period_key',
        'retainer_period_start_on',
        'retainer_period_end_on',
        'retainer_hours_cap_snapshot',
        'retainer_carry_in_hours',
        'billable_amount',
        'billing_currency',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('retainer_period_key', 'is not', null)
      .where('retainer_period_start_on', 'is not', null)
      .where('retainer_period_end_on', 'is not', null)
      .where('retainer_period_start_on', '<=', targetWindow.endOn)
      .where('retainer_period_end_on', '>=', targetWindow.startOn)
      .orderBy('retainer_period_end_on', 'desc')
      .limit(1)
      .executeTakeFirst();

    if (overlappingPeriod) {
      let nextCycleOn = project.retainer_next_cycle_on;
      if (isSystem && shouldAdvanceNextCycleOn(nextCycleOn, targetWindow.startOn, targetWindow.nextCycleOn)) {
        nextCycleOn = targetWindow.nextCycleOn;
        await ctx.trx
          .updateTable('ludy_projects.project')
          .set({
            retainer_next_cycle_on: nextCycleOn,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', project.id)
          .execute();
      }
      return {
        projectId: project.id,
        created: false,
        reason: 'overlaps_existing',
        periodKey: targetWindow.periodKey,
        startOn: targetWindow.startOn,
        endOn: targetWindow.endOn,
        nextCycleOn,
        milestoneId: overlappingPeriod.id,
        hoursCapSnapshot: formatRetainerHoursOutput(overlappingPeriod.retainer_hours_cap_snapshot),
        carryInHours: formatRetainerHoursOutput(overlappingPeriod.retainer_carry_in_hours),
        billableAmount: formatMilestoneMoneyOutput(overlappingPeriod.billable_amount),
        billingCurrency: overlappingPeriod.billing_currency as ProjectBudgetCurrency,
        tasksCreated: 0,
        notified: 0,
      };
    }

    // 5. Lock project milestones FOR UPDATE and enforce PROJECT_MILESTONES_ACTIVE_MAX (50).
    const existingMilestones = await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select(['id', 'name', 'status', 'sort_key'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .orderBy('sort_key', 'asc')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    const activeMilestones = existingMilestones.filter((m) => m.status !== 'archived');
    if (activeMilestones.length >= PROJECT_MILESTONES_ACTIVE_MAX) {
      throw new DomainError('PROJECT_MILESTONES_MAX', 422, 'Mỗi dự án tối đa 50 cột mốc đang hoạt động');
    }

    // 6. Compute carryInHours strictly via decimal.js from the immediately preceding non-archived cycle milestone.
    let carryInHours = '0.00';
    if (project.retainer_rollover_mode === 'carry_unused') {
      const priorEndOn = subtractOneIsoDay(targetWindow.startOn);
      const priorMilestone = await ctx.trx
        .selectFrom('ludy_projects.project_milestone')
        .select([
          'id',
          'retainer_period_start_on',
          'retainer_period_end_on',
          'retainer_hours_cap_snapshot',
          'retainer_carry_in_hours',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('retainer_period_key', 'is not', null)
        .where('status', '<>', 'archived')
        .where('retainer_period_end_on', '=', priorEndOn)
        .orderBy('created_at', 'desc')
        .limit(1)
        .executeTakeFirst();

      if (
        priorMilestone &&
        priorMilestone.retainer_period_start_on !== null &&
        priorMilestone.retainer_period_end_on !== null
      ) {
        const priorBaseCap = priorMilestone.retainer_hours_cap_snapshot ?? project.retainer_hours_cap;
        if (priorBaseCap !== null) {
          const priorEffectiveCap = money(priorBaseCap)
            .plus(
              priorMilestone.retainer_carry_in_hours !== null
                ? money(priorMilestone.retainer_carry_in_hours)
                : new Decimal(0),
            )
            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
            .toFixed(2);
          const priorBuckets = await queryDailyTimeBuckets(
            ctx.trx,
            ctx.orgId,
            project.id,
            priorMilestone.retainer_period_start_on,
            priorMilestone.retainer_period_end_on,
          );
          const priorMinutes = sumWindowMinutes(
            priorBuckets,
            priorMilestone.retainer_period_start_on,
            priorMilestone.retainer_period_end_on,
          );
          const priorUsedHours = minutesToHoursString(priorMinutes.billableMinutes);
          carryInHours = computeRetainerCarryInHours({
            rolloverMode: project.retainer_rollover_mode,
            previousEffectiveCapHours: priorEffectiveCap,
            previousUsedHours: priorUsedHours,
            rolloverCapHours: project.retainer_rollover_cap_hours,
          });
        }
      }
    }

    const hoursCapSnapshot = formatRetainerHoursOutput(project.retainer_hours_cap);
    const billableAmount = formatMilestoneMoneyOutput(project.retainer_fee_amount);
    const billingCurrency: ProjectBudgetCurrency = project.retainer_fee_currency;
    const billingDueOn = billableAmount !== null ? targetWindow.endOn : null;
    const activeNamesLower = new Set(activeMilestones.map((m) => m.name.toLowerCase()));
    const milestoneName = buildRetainerMilestoneName(targetWindow.periodKey, targetWindow.startOn, activeNamesLower);
    const sortKey = await nextMilestoneSortKey(ctx, project.id, existingMilestones);

    // 7. Insert Wave 28A billable project_milestone (billing_status = 'none': strictly human-approved billing).
    const createdMilestone = await ctx.trx
      .insertInto('ludy_projects.project_milestone')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        name: milestoneName,
        description: `Chu kỳ định kỳ ${targetWindow.startOn} đến ${targetWindow.endOn}`,
        target_on: targetWindow.endOn,
        status: 'open',
        sort_key: sortKey,
        billable_amount: billableAmount,
        billing_currency: billingCurrency,
        billing_status: 'none',
        billing_due_on: billingDueOn,
        retainer_period_key: targetWindow.periodKey,
        retainer_period_start_on: targetWindow.startOn,
        retainer_period_end_on: targetWindow.endOn,
        retainer_hours_cap_snapshot: hoursCapSnapshot,
        retainer_carry_in_hours: carryInHours,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();

    // 7b. Link any pre-spawned retainer template tasks (from batch_spawn_next_month_tasks run prior to rollover)
    //     for this exact periodKey onto the newly materialized milestone so milestone task counts stay accurate.
    const { rows: linkedPreSpawnedTasks } = await sql<{ task_id: string }>`
      UPDATE ludy_projects.project_task pt
      SET milestone_id = ${createdMilestone.id}::uuid
      FROM ludy_kernel.task t
      WHERE pt.org_id = ${ctx.orgId}::uuid
        AND pt.project_id = ${project.id}::uuid
        AND pt.milestone_id IS NULL
        AND t.org_id = pt.org_id
        AND t.id = pt.task_id
        AND t.source_ref ->> 'type' = 'projects.retainer_cycle'
        AND t.source_ref ->> 'periodKey' = ${targetWindow.periodKey}
      RETURNING pt.task_id`.execute(ctx.trx);

    if (linkedPreSpawnedTasks.length > 0) {
      const linkedTaskIds = linkedPreSpawnedTasks.map((r) => r.task_id);
      await sql`
        UPDATE ludy_kernel.task
        SET source_ref = pg_catalog.jsonb_set(source_ref, '{id}'::text[], pg_catalog.to_jsonb(${createdMilestone.id}::text), true),
            updated_at = ${ctx.now}
        WHERE org_id = ${ctx.orgId}::uuid
          AND id = ANY(${linkedTaskIds}::uuid[])`.execute(ctx.trx);
    }

    // 8. Optionally clone <= 20 tasks from valid same-project retainer_template_ids.
    const shouldSpawnTasks = input.spawnTasks ?? true;
    const configuredTemplateIds = (project.retainer_template_ids ?? []).slice(0, PROJECT_RETAINER_TEMPLATE_IDS_MAX);
    let tasksCreated = 0;

    if (shouldSpawnTasks && configuredTemplateIds.length > 0) {
      const templateRows = await ctx.trx
        .selectFrom('ludy_projects.project_issue_template')
        .select(['id', 'name', 'issue_type', 'default_priority', 'default_label_ids', 'title_prefix', 'body_template'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', 'in', configuredTemplateIds)
        .execute();

      const byId = new Map(templateRows.map((row) => [row.id, row]));
      const existingSpawnedRows = await sql<{ template_id: string }>`
        SELECT DISTINCT (t.source_ref ->> 'templateId') AS template_id
        FROM ludy_projects.project_task pt
        INNER JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id
          AND t.id = pt.task_id
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND pt.project_id = ${project.id}::uuid
          AND t.source_ref ->> 'type' = 'projects.retainer_cycle'
          AND t.source_ref ->> 'periodKey' = ${targetWindow.periodKey}
          AND t.source_ref ->> 'templateId' IS NOT NULL`.execute(ctx.trx);
      const alreadySpawnedTemplateIds = new Set(existingSpawnedRows.rows.map((r) => r.template_id));
      const orderedTemplates = configuredTemplateIds
        .filter((id) => !alreadySpawnedTemplateIds.has(id))
        .map((id) => byId.get(id))
        .filter((row): row is NonNullable<typeof row> => row !== undefined);

      if (orderedTemplates.length > 0) {
        const hasAnyLabels = orderedTemplates.some((tpl) => (tpl.default_label_ids?.length ?? 0) > 0);
        const [columns, liveLabels, allocatedNumbers] = await Promise.all([
          loadProjectColumns(ctx.trx, ctx.orgId, project.id, false),
          hasAnyLabels
            ? ctx.trx
                .selectFrom('ludy_projects.project_label')
                .select('id')
                .where('org_id', '=', ctx.orgId)
                .where('project_id', '=', project.id)
                .execute()
            : Promise.resolve<Array<{ id: string }>>([]),
          allocateProjectTaskNumbers(ctx.trx, ctx.orgId, project.id, orderedTemplates.length, ctx.now),
        ]);
        const todoColumnId = columns.length > 0 ? resolveTaskColumnId(columns, null, 'todo') : null;
        const liveLabelSet = new Set(liveLabels.map((l) => l.id));
        const dueInstant = new Date(todoDueInstant(targetWindow.endOn, '23:59', DEFAULT_TIME_ZONE));

        for (let i = 0; i < orderedTemplates.length; i += 1) {
          const tpl = orderedTemplates[i]!;
          const title = buildClonedTemplateTaskTitle(tpl, targetWindow.periodKey);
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
              source: isSystem ? 'schedule' : 'human',
              source_ref: JSON.stringify({
                type: 'projects.retainer_cycle',
                id: createdMilestone.id,
                periodKey: targetWindow.periodKey,
                templateId: tpl.id,
              }),
              created_by_type: isSystem ? 'system' : 'user',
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
              project_id: project.id,
              task_id: insertedTask.id,
              task_number: allocatedNumbers[i] ?? null,
              column_id: todoColumnId,
              start_on: targetWindow.startOn,
              priority: tpl.default_priority as ProjectTaskPriority,
              issue_type: tpl.issue_type as ProjectTaskIssueType,
              milestone_id: createdMilestone.id,
              added_by: userId,
              created_at: ctx.now,
            })
            .returning('id')
            .executeTakeFirstOrThrow();

          const validLabelIds = (tpl.default_label_ids ?? []).filter((id) => liveLabelSet.has(id));
          if (validLabelIds.length > 0) {
            await syncTaskLabels(ctx.trx, ctx.orgId, project.id, insertedPt.id, ctx.now, validLabelIds);
          }
          tasksCreated += 1;
        }
      }
    }

    // 9. Advance retainer_next_cycle_on only when rolling over the due cycle (never skip intermediate cycles on far-future manual targets).
    let nextCycleOn = project.retainer_next_cycle_on;
    if (shouldAdvanceNextCycleOn(nextCycleOn, targetWindow.startOn, targetWindow.nextCycleOn)) {
      nextCycleOn = targetWindow.nextCycleOn;
      await ctx.trx
        .updateTable('ludy_projects.project')
        .set({
          retainer_next_cycle_on: nextCycleOn,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', project.id)
        .execute();
    }

    // 10. Notify project manager on auto-rollover (deduped per project + periodKey, PII-free detail).
    let notified = 0;
    if (isSystem) {
      const recipients = project.owner_user_id ? [project.owner_user_id] : await ownersAndAdmins(ctx);
      if (recipients.length > 0) {
        notified = await notifyMembers(ctx, {
          kind: 'projects.automation_alert',
          users: recipients,
          key: `projects:retainer_rollover:${project.id}:${targetWindow.periodKey}`,
          subject: { type: 'projects.project', id: project.id },
          detail: {
            projectId: project.id,
            milestoneId: createdMilestone.id,
            periodKey: targetWindow.periodKey,
            tasksCreated: String(tasksCreated),
            triggerEvent: 'projects.retainer.cycle_rolled_over',
          },
        });
      }
    }

    // 11. PII-free audit, outbox event, and activity log.
    if (!options.skipAudit) {
      ctx.audit({
        projectId: project.id,
        milestoneId: createdMilestone.id,
        periodKey: targetWindow.periodKey,
        startOn: targetWindow.startOn,
        endOn: targetWindow.endOn,
        nextCycleOn,
        hoursCapSnapshot,
        carryInHours,
        billableAmount,
        billingCurrency,
        tasksCreated,
        notified,
        triggeredBy: isSystem ? 'system' : 'user',
      });
    }
    await ctx.emit('projects.retainer.cycle_rolled_over', {
      projectId: project.id,
      milestoneId: createdMilestone.id,
      periodKey: targetWindow.periodKey,
      tasksCreated,
      auto: isSystem,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.retainer.cycle_rolled_over',
      isSystem ? `Tự động tạo kỳ định kỳ ${targetWindow.periodKey}` : `Tạo kỳ định kỳ ${targetWindow.periodKey}`,
    );

    return {
      projectId: project.id,
      created: true,
      reason: 'created',
      periodKey: targetWindow.periodKey,
      startOn: targetWindow.startOn,
      endOn: targetWindow.endOn,
      nextCycleOn,
      milestoneId: createdMilestone.id,
      hoursCapSnapshot,
      carryInHours,
      billableAmount,
      billingCurrency,
      tasksCreated,
      notified,
    };
}

export const projectRetainerRolloverCycle = defineCommand({
  name: 'projects.retainer.rollover_cycle',
  input: zProjectRetainerRolloverCycleInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Writes across ludy_projects.{project,project_milestone,project_task,project_task_label,github_project_binding}
  // and ludy_kernel.{task,notification} (non-agent, non-proposal command; mirrors projects.recurring.advance & projects.task.create).
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectRetainerRolloverCycleResult> =>
    executeRetainerRolloverForProject(ctx, input),
});

export interface ActiveRetainerProjectRef {
  id: string;
  retainer_cadence: ProjectRetainerCadence | null;
  retainer_hours_cap: string | null;
  retainer_fee_amount?: string | null | undefined;
  retainer_fee_currency?: ProjectBudgetCurrency | null | undefined;
  retainer_rollover_mode: ProjectRetainerRolloverMode;
  retainer_rollover_cap_hours: string | null;
  retainer_auto_rollover?: boolean | undefined;
  retainer_renewal_on: string | null;
}

export interface ActiveRetainerHealthEntry {
  cadence: ProjectRetainerCadence;
  periodKey: string;
  startOn: string;
  endOn: string;
  milestoneId: string | null;
  burn: RetainerCycleBurnSummary;
}

/**
 * Batched zero-N+1 retainer cycle burn and renewal evaluator (2 SQL queries total, caller RLS).
 * Shared by projects.today, projects.portfolio.overview, and projects.retainer.advisor_inputs.
 */
export async function loadActiveRetainerHealthBatch(
  trx: Trx,
  orgId: string,
  projects: readonly ActiveRetainerProjectRef[],
  todayVn: string,
): Promise<Map<string, ActiveRetainerHealthEntry>> {
  const result = new Map<string, ActiveRetainerHealthEntry>();
  if (projects.length === 0) return result;

  const projectIds = projects.map((p) => p.id);
  const monthlyWindow = resolveRetainerPeriodWindow(todayVn, 'monthly');
  const quarterlyWindow = resolveRetainerPeriodWindow(todayVn, 'quarterly');
  const priorMonthlyEndOn = subtractOneIsoDay(monthlyWindow.startOn);
  const priorQuarterlyEndOn = subtractOneIsoDay(quarterlyWindow.startOn);

  const cycleRows = await trx
    .selectFrom('ludy_projects.project_milestone')
    .select([
      'id',
      'project_id',
      'retainer_period_key',
      'retainer_period_start_on',
      'retainer_period_end_on',
      'retainer_hours_cap_snapshot',
      'retainer_carry_in_hours',
    ])
    .where('org_id', '=', orgId)
    .where('project_id', 'in', projectIds)
    .where('status', '<>', 'archived')
    .where('retainer_period_key', 'is not', null)
    .where((eb) =>
      eb.or([
        eb('retainer_period_key', 'in', [monthlyWindow.periodKey, quarterlyWindow.periodKey]),
        eb('retainer_period_end_on', 'in', [priorMonthlyEndOn, priorQuarterlyEndOn]),
      ]),
    )
    .execute();

  let minStartOn =
    monthlyWindow.startOn < quarterlyWindow.startOn ? monthlyWindow.startOn : quarterlyWindow.startOn;
  let maxEndOn = monthlyWindow.endOn > quarterlyWindow.endOn ? monthlyWindow.endOn : quarterlyWindow.endOn;

  const cyclesByProject = new Map<string, typeof cycleRows>();
  for (const row of cycleRows) {
    const list = cyclesByProject.get(row.project_id) ?? [];
    list.push(row);
    cyclesByProject.set(row.project_id, list);
    if (row.retainer_period_start_on !== null && row.retainer_period_start_on < minStartOn) {
      minStartOn = row.retainer_period_start_on;
    }
    if (row.retainer_period_end_on !== null && row.retainer_period_end_on > maxEndOn) {
      maxEndOn = row.retainer_period_end_on;
    }
  }

  const windowStartIso = `${minStartOn}T00:00:00+07:00`;
  const windowEndExclusiveIso = `${addOneIsoDay(maxEndOn)}T00:00:00+07:00`;

  const { rows: dailyRows } = await sql<{
    project_id: string;
    work_date: string;
    billable_minutes: number;
    non_billable_minutes: number;
  }>`
    SELECT
      te.project_id,
      (te.started_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS work_date,
      COALESCE(pg_catalog.sum(CASE WHEN te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS billable_minutes,
      COALESCE(pg_catalog.sum(CASE WHEN NOT te.billable THEN te.duration_minutes ELSE 0 END), 0)::int AS non_billable_minutes
    FROM ludy_projects.time_entry te
    WHERE te.org_id = ${orgId}::uuid
      AND te.project_id = ANY(${projectIds}::uuid[])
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
    GROUP BY 1, 2`.execute(trx);

  const dailyByProject = new Map<string, DailyTimeRow[]>();
  for (const row of dailyRows) {
    const list = dailyByProject.get(row.project_id) ?? [];
    list.push({
      work_date: row.work_date,
      billable_minutes: Number(row.billable_minutes ?? 0),
      non_billable_minutes: Number(row.non_billable_minutes ?? 0),
    });
    dailyByProject.set(row.project_id, list);
  }

  for (const project of projects) {
    const cadence: ProjectRetainerCadence = project.retainer_cadence ?? 'monthly';
    const currentWindow = cadence === 'quarterly' ? quarterlyWindow : monthlyWindow;
    const projectCycles = cyclesByProject.get(project.id) ?? [];
    const currentRow = projectCycles.find((r) => r.retainer_period_key === currentWindow.periodKey) ?? null;
    const projectBuckets = dailyByProject.get(project.id) ?? [];

    const hoursCap = currentRow?.retainer_hours_cap_snapshot ?? project.retainer_hours_cap;
    let carryInHours = '0.00';
    if (currentRow !== null) {
      carryInHours = formatRetainerHoursOutput(currentRow.retainer_carry_in_hours) ?? '0.00';
    } else if (project.retainer_rollover_mode === 'carry_unused') {
      const priorEnd = subtractOneIsoDay(currentWindow.startOn);
      const priorRow = projectCycles.find((r) => r.retainer_period_end_on === priorEnd) ?? null;
      if (priorRow && priorRow.retainer_period_start_on !== null && priorRow.retainer_period_end_on !== null) {
        const priorBaseCap = priorRow.retainer_hours_cap_snapshot ?? project.retainer_hours_cap;
        if (priorBaseCap !== null) {
          const priorCarry = formatRetainerHoursOutput(priorRow.retainer_carry_in_hours);
          const priorEffectiveCap = money(priorBaseCap)
            .plus(priorCarry !== null ? money(priorCarry) : new Decimal(0))
            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
            .toFixed(2);
          const priorMinutes = sumWindowMinutes(
            projectBuckets,
            priorRow.retainer_period_start_on,
            priorRow.retainer_period_end_on,
          );
          carryInHours = computeRetainerCarryInHours({
            rolloverMode: project.retainer_rollover_mode,
            previousEffectiveCapHours: priorEffectiveCap,
            previousUsedHours: minutesToHoursString(priorMinutes.billableMinutes),
            rolloverCapHours: project.retainer_rollover_cap_hours,
          });
        }
      }
    }

    const currentMinutes = sumWindowMinutes(projectBuckets, currentWindow.startOn, currentWindow.endOn);
    const burn = computeRetainerCycleBurnSummary({
      hoursCap,
      carryInHours,
      billableMinutes: currentMinutes.billableMinutes,
      nonBillableMinutes: currentMinutes.nonBillableMinutes,
      renewalOn: project.retainer_renewal_on,
      todayVn,
    });

    result.set(project.id, {
      cadence,
      periodKey: currentWindow.periodKey,
      startOn: currentWindow.startOn,
      endOn: currentWindow.endOn,
      milestoneId: currentRow?.id ?? null,
      burn,
    });
  }

  return result;
}

export function buildPortfolioRetainerSummary(
  project: ActiveRetainerProjectRef,
  entry: ActiveRetainerHealthEntry,
): ProjectPortfolioRetainerSummary {
  return {
    cadence: entry.cadence,
    periodKey: entry.periodKey,
    hoursCap: entry.burn.hoursCap,
    carryInHours: entry.burn.carryInHours,
    effectiveCapHours: entry.burn.effectiveCapHours,
    usedBillableHours: entry.burn.usedBillableHours,
    overageHours: entry.burn.overageHours,
    burnPct: entry.burn.burnPct,
    burnStatus: entry.burn.burnStatus,
    feeAmount: formatRetainerFeeOutput(project.retainer_fee_amount ?? null),
    feeCurrency: (project.retainer_fee_currency ?? null) as ProjectBudgetCurrency | null,
    renewalOn: entry.burn.renewalOn,
    daysUntilRenewal: entry.burn.daysUntilRenewal,
    renewalStatus: entry.burn.renewalStatus,
    autoRollover: Boolean(project.retainer_auto_rollover),
  };
}

export interface ProjectRetainerAdvisorInputs {
  asOfDate: string;
  counts: ProjectRetainerAdvisorCounts;
  projects: ProjectRetainerAdvisorProjectFact[];
  includesPrivateProjects: boolean;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  truncated: boolean;
}

const zProjectRetainerAdvisorInputsQueryInput = z.strictObject({
  projectId: zId.optional(),
});

function retainerAdvisorRiskPriority(kinds: readonly ProjectRetainerAdvisorRiskKind[]): number {
  if (kinds.includes('hours_cap_over')) return 6;
  if (kinds.includes('renewal_expired')) return 5;
  if (kinds.includes('renewal_urgent')) return 4;
  if (kinds.includes('hours_cap_warning')) return 3;
  if (kinds.includes('renewal_upcoming')) return 2;
  if (kinds.includes('cycle_unmaterialized')) return 1;
  return 0;
}

export const projectRetainerAdvisorInputs = defineQuery({
  name: 'projects.retainer.advisor_inputs',
  input: zProjectRetainerAdvisorInputsQueryInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectRetainerAdvisorInputs> => {
    const userId = userOf(ctx.actor);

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
    const aiAllowed = ctx.role !== null && ctx.role !== 'viewer';
    const aiStopped = meta?.ai_stopped === true;
    const aiBudgetSpent = meta?.budget_spent === true;

    const emptyInputs = (truncated = false): ProjectRetainerAdvisorInputs => ({
      asOfDate,
      counts: {
        activeRetainerProjects: 0,
        flaggedProjects: 0,
        overCapCount: 0,
        warningCapCount: 0,
        renewalDueCount: 0,
        renewalExpiredCount: 0,
        unmaterializedCycleCount: 0,
      },
      projects: [],
      includesPrivateProjects: false,
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
      truncated,
    });

    // Viewers are never managers and must never receive internal retainer telemetry or trigger AI spend.
    if (!aiAllowed) {
      return emptyInputs();
    }

    const isManagerExpr =
      ctx.role === 'owner' || ctx.role === 'admin'
        ? sql<boolean>`TRUE`
        : userId !== null
          ? sql<boolean>`p.owner_user_id = ${userId}::uuid`
          : sql<boolean>`FALSE`;

    let projectQuery = ctx.trx
      .selectFrom('ludy_projects.project as p')
      .select([
        'p.id',
        'p.name',
        'p.visibility',
        'p.owner_user_id',
        'p.retainer_cadence',
        'p.retainer_hours_cap',
        'p.retainer_fee_amount',
        'p.retainer_fee_currency',
        'p.retainer_rollover_mode',
        'p.retainer_rollover_cap_hours',
        'p.retainer_auto_rollover',
        'p.retainer_renewal_on',
      ])
      .where('p.org_id', '=', ctx.orgId)
      .where('p.is_template', '=', false)
      .where('p.status', '=', 'active')
      .where('p.billing_mode', '=', 'retainer')
      .where(isManagerExpr);

    if (input.projectId !== undefined) {
      projectQuery = projectQuery.where('p.id', '=', input.projectId);
    }

    const rawRows = await projectQuery
      .orderBy('p.updated_at', 'desc')
      .orderBy('p.id', 'asc')
      .limit(PROJECT_LIST_LIMIT + 1)
      .execute();

    const listTruncated = rawRows.length > PROJECT_LIST_LIMIT;
    const projectRows = (listTruncated ? rawRows.slice(0, PROJECT_LIST_LIMIT) : rawRows).filter((r) =>
      canManageProject(ctx.role, userId, r.owner_user_id),
    );

    if (projectRows.length === 0) {
      return emptyInputs(listTruncated);
    }

    const healthMap = await loadActiveRetainerHealthBatch(
      ctx.trx,
      ctx.orgId,
      projectRows.map((r) => ({
        id: r.id,
        retainer_cadence: r.retainer_cadence as ProjectRetainerCadence | null,
        retainer_hours_cap: r.retainer_hours_cap,
        retainer_fee_amount: r.retainer_fee_amount,
        retainer_fee_currency: r.retainer_fee_currency as ProjectBudgetCurrency | null,
        retainer_rollover_mode: r.retainer_rollover_mode as ProjectRetainerRolloverMode,
        retainer_rollover_cap_hours: r.retainer_rollover_cap_hours,
        retainer_auto_rollover: r.retainer_auto_rollover,
        retainer_renewal_on: r.retainer_renewal_on,
      })),
      asOfDate,
    );

    let flaggedProjects = 0;
    let overCapCount = 0;
    let warningCapCount = 0;
    let renewalDueCount = 0;
    let renewalExpiredCount = 0;
    let unmaterializedCycleCount = 0;

    const allFacts: ProjectRetainerAdvisorProjectFact[] = [];
    const visibilityById = new Map<string, string>();

    for (const row of projectRows) {
      const entry = healthMap.get(row.id);
      if (!entry) continue;
      visibilityById.set(row.id, row.visibility);

      const isManager = canManageProject(ctx.role, userId, row.owner_user_id);
      const riskKinds: ProjectRetainerAdvisorRiskKind[] = [];
      if (entry.burn.burnStatus === 'over_100') {
        riskKinds.push('hours_cap_over');
        overCapCount += 1;
      } else if (entry.burn.burnStatus === 'warning_80') {
        riskKinds.push('hours_cap_warning');
        warningCapCount += 1;
      }
      if (entry.burn.renewalStatus === 'expired') {
        riskKinds.push('renewal_expired');
        renewalDueCount += 1;
        renewalExpiredCount += 1;
      } else if (entry.burn.renewalStatus === 'urgent_7') {
        riskKinds.push('renewal_urgent');
        renewalDueCount += 1;
      } else if (entry.burn.renewalStatus === 'upcoming_30') {
        riskKinds.push('renewal_upcoming');
        renewalDueCount += 1;
      }
      if (entry.milestoneId === null) {
        riskKinds.push('cycle_unmaterialized');
        unmaterializedCycleCount += 1;
      }
      if (riskKinds.length > 0) {
        flaggedProjects += 1;
      }

      allFacts.push({
        projectId: row.id,
        name: row.name,
        canManage: isManager,
        cadence: entry.cadence,
        periodKey: entry.periodKey,
        startOn: entry.startOn,
        endOn: entry.endOn,
        milestoneMaterialized: entry.milestoneId !== null,
        hoursCap: entry.burn.hoursCap,
        carryInHours: entry.burn.carryInHours,
        effectiveCapHours: entry.burn.effectiveCapHours,
        usedBillableHours: entry.burn.usedBillableHours,
        remainingHours: entry.burn.remainingHours,
        overageHours: entry.burn.overageHours,
        burnPct: entry.burn.burnPct,
        burnStatus: entry.burn.burnStatus,
        // Manager-only financial redaction: non-managers never receive feeAmount or feeCurrency.
        feeAmount: isManager ? formatRetainerFeeOutput(row.retainer_fee_amount) : null,
        feeCurrency: isManager ? (row.retainer_fee_currency as ProjectBudgetCurrency) : null,
        rolloverMode: row.retainer_rollover_mode as ProjectRetainerRolloverMode,
        autoRollover: row.retainer_auto_rollover,
        renewalOn: entry.burn.renewalOn,
        daysUntilRenewal: entry.burn.daysUntilRenewal,
        renewalStatus: entry.burn.renewalStatus,
        riskKinds,
      });
    }

    allFacts.sort((a, b) => {
      const pDiff = retainerAdvisorRiskPriority(b.riskKinds) - retainerAdvisorRiskPriority(a.riskKinds);
      if (pDiff !== 0) return pDiff;
      const aBurn = a.burnPct !== null ? money(a.burnPct) : new Decimal(-1);
      const bBurn = b.burnPct !== null ? money(b.burnPct) : new Decimal(-1);
      const burnDiff = bBurn.comparedTo(aBurn);
      if (burnDiff !== 0) return burnDiff;
      const aDays = a.daysUntilRenewal ?? Number.POSITIVE_INFINITY;
      const bDays = b.daysUntilRenewal ?? Number.POSITIVE_INFINITY;
      if (aDays !== bDays) return aDays - bDays;
      return a.name.localeCompare(b.name) || a.projectId.localeCompare(b.projectId);
    });

    const cappedProjects = allFacts.slice(0, PROJECT_RETAINER_ADVISOR_PROJECTS_MAX);
    const includesPrivateProjects = projectRows.some((p) => visibilityById.get(p.id) === 'private');

    return {
      asOfDate,
      counts: {
        activeRetainerProjects: allFacts.length,
        flaggedProjects,
        overCapCount,
        warningCapCount,
        renewalDueCount,
        renewalExpiredCount,
        unmaterializedCycleCount,
      },
      projects: cappedProjects,
      includesPrivateProjects,
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
      truncated: listTruncated || allFacts.length > PROJECT_RETAINER_ADVISOR_PROJECTS_MAX,
    };
  },
});

export const projectRetainerCommands = [projectRetainerUpdateConfig, projectRetainerRolloverCycle] as const;
export const projectRetainerQueries = [projectRetainerStatus, projectRetainerAdvisorInputs] as const;
