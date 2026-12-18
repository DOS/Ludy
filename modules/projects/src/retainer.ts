// SPDX-License-Identifier: AGPL-3.0-only
// Wave 29D Slice 1 (#9791, Refs #9790): Project Retainer configuration & cycle status API.
// All writes execute through Runtime.execute() with assertCanManage + assertNotArchived.
// All reads execute under caller RLS (private_project_scope + le_scope) and redact feeAmount,
// feeCurrency, and milestone billing fields to null for non-managers (Wave 25 / 28A parity).
import { sql } from 'kysely';
import {
  PROJECT_RETAINER_TEMPLATE_IDS_MAX,
  tableWrite,
  zProjectRetainerStatusInput,
  zProjectRetainerUpdateConfigInput,
  type ProjectBudgetCurrency,
  type ProjectMilestoneBillingStatus,
  type ProjectMilestoneStatus,
  type ProjectRetainerCadence,
  type ProjectRetainerCurrentCycle,
  type ProjectRetainerCycleHistoryItem,
  type ProjectRetainerRolloverMode,
  type ProjectRetainerStatusResult,
} from '@ludy/kernel-contract';
import {
  Decimal,
  computeRetainerCarryInHours,
  computeRetainerCycleBurnSummary,
  money,
  resolveRetainerPeriodWindow,
} from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { projectsManifest } from './manifest.ts';
import { loadMilestoneTaskCounts } from './milestones.ts';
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
const SIXTY = new Decimal(60);

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });

function addOneIsoDay(isoDate: string): string {
  const [yStr, mStr, dStr] = isoDate.split('-');
  const dt = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + 1));
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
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

async function queryVnToday(trx: Trx): Promise<string> {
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

async function buildProjectRetainerStatus(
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
    if (currentRow?.retainer_carry_in_hours !== null && currentRow?.retainer_carry_in_hours !== undefined) {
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

export const projectRetainerCommands = [projectRetainerUpdateConfig] as const;
export const projectRetainerQueries = [projectRetainerStatus] as const;
