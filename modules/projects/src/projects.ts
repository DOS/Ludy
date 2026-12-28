// SPDX-License-Identifier: AGPL-3.0-only
// Projects and a task board over kernel tasks (issue #2591, docs/plan/projects.md, ADR-0048).
import { sql } from 'kysely';
import { z } from 'zod';
import {
  PROJECT_BOARD_LIMIT,
  PROJECT_LIST_LIMIT,
  PROJECT_UNASSIGNED_LIMIT,
  auditValue,
  formatProjectTaskKey,
  normalizeFilter,
  parseTaskChecklist,
  tableWrite,
  vietnamToday,
  zId,
  zProjectArchive,
  zProjectBoardInput,
  zProjectBoardSnapshotsInput,
  zProjectCreate,
  zProjectListInput,
  zProjectMemberCompletedTasksAsk,
  zProjectMemberMutate,
  zProjectSetOwner,
  zProjectSetStatus,
  zProjectTaskCreate,
  zProjectTaskMutate,
  zProjectTaskProjectsInput,
  zProjectTaskReorder,
  zProjectUpdate,
  type FilterAst,
  type ProjectBillingMode,
  type ProjectBoard,
  type ProjectBoardSnapshot,
  type ProjectBoardSnapshotsResult,
  type ProjectBudgetCurrency,
  type ProjectCandidateTask,
  type ProjectColumn,
  type ProjectCostAlertTier,
  type ProjectDetail,
  type ProjectHealthStatus,
  type ProjectListResult,
  type ProjectMarginSummary,
  type ProjectMemberCompletedTasksResult,
  type ProjectMemberView,
  type ProjectStatus,
  type ProjectSummary,
  type ProjectTaskCard,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
  type ProjectTaskProjectEntry,
  type ProjectTaskReorderResult,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import { assertAutomationActor, filterCondition, sortTerms, taskFields, taskSortColumns } from '@ludy/kernel';
import { computeProjectMilestoneBillingSummary } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { isValidScheduleRange } from './domain/timeline.ts';
import { projectsManifest } from './manifest.ts';
import { loadColumnsForProjects, loadProjectColumns, placeProjectTaskBetween, resolveTaskColumnId, type ProjectOrderRow } from './columns.ts';
import {
  applyBulkCustomFieldUpdates,
  buildCustomFieldBoardPredicates,
  buildCustomFieldOrderByExpr,
  computeCustomFieldRollups,
  loadProjectCustomFields,
  loadTaskCustomFieldValuesMap,
} from './custom-fields.ts';
import { loadActiveCycleView, loadCycle } from './cycles.ts';
import { allocateProjectTaskNumber } from './github.ts';
import { loadProjectAlignedGoalsSummary, loadProjectsAlignedGoalsMap, readProjectsGoalsEnabled } from './goals.ts';
import { loadIssueTemplateForTaskCreate, loadProjectIssueTemplates } from './issue-templates.ts';
import { loadProjectLabels, loadTaskLabelsMap, syncTaskLabels, validateProjectLabelIds } from './labels.ts';
import {
  computeProjectMetaFieldRollups,
  loadOrgMetaFields,
  loadProjectMetaFieldValuesMap,
} from './meta-fields.ts';
import { loadProjectMilestones, validateProjectMilestone } from './milestones.ts';
import { loadHrAlignmentResolver, resolveHrOkrBridgeIds } from './okr-bridge.ts';
import { parseStoredRecurrence } from './recurring.ts';
import { loadTaskAttachmentAndSubIssueStats } from './sub-issues.ts';
import {
  MANAGERS,
  READERS,
  WRITERS,
  assertCanManage,
  assertCanSetPrivateVisibility,
  assertClientPartyExists,
  assertNotArchived,
  assertOrgMembers,
  assertValidProjectDateRange,
  canManageProject,
  canWriteProject,
  countHiddenProjectTasks,
  descriptionOf,
  ensurePrivateMembers,
  formatBudgetDecimalOutput,
  formatCostDecimalOutput,
  loadOrgMembers,
  loadProject,
  loadProjectBudgetSummary,
  loadProjectMarginSummariesBatch,
  loadProjectMarginSummary,
  loadProjectMilestoneBillingSummary,
  loadProjectSeatsAndProfiles,
  loadProjectTaskCounts,
  memberProfilesMap,
  normalizeBudgetAmountInput,
  normalizeBudgetHoursInput,
  normalizeCostRateInput,
  ownerDisplayName,
  resolveCreateMemberIds,
  stopRunningProjectTimers,
  syncProjectCostAlertStateOnly,
  taskNotFound,
  userOf,
} from './shared.ts';
import { tasksFromNoteConfirm, tasksFromNoteStart } from './tasks-from-note.ts';

export { READERS, loadProject, userOf };

const TABLES = projectsManifest.tables;
const PROJECT = TABLES.ludy_projects.project;
const TIME_ENTRY_STOP_WRITE = tableWrite(TABLES, 'ludy_projects', 'time_entry', ['ended_at', 'duration_minutes', 'updated_at']);

type TaskStatus = ProjectTaskCard['status'];

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });

export const projectCreate = defineCommand({
  name: 'projects.project.create',
  input: zProjectCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project', [
      'org_id',
      'name',
      'description',
      'owner_user_id',
      'status',
      'visibility',
      'billing_mode',
      'budget_amount',
      'budget_currency',
      'budget_hours',
      'default_hourly_cost_rate',
      'client_party_id',
      'start_on',
      'target_on',
      'health_status',
      'hr_okr_objective_id',
      'hr_okr_key_result_id',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_member', ['org_id', 'project_id', 'user_id', 'created_at']),
  ],
  handler: async (ctx, input): Promise<{ projectId: string }> => {
    const userId = userOf(ctx.actor);
    const ownerUserId = input.ownerUserId ?? userId;
    const visibility = input.visibility ?? 'org';
    assertCanSetPrivateVisibility(ctx, ownerUserId, userId, visibility);
    const memberIds = resolveCreateMemberIds(visibility, input.memberUserIds, userId, ownerUserId);
    const checkIds = [...new Set([ownerUserId, ...memberIds])];
    const orgRoles = await assertOrgMembers(ctx.trx, ctx.orgId, checkIds);
    if (orgRoles.get(ownerUserId) === 'viewer') {
      throw new DomainError('PROJECT_OWNER_FORBIDDEN', 422, 'Người chỉ có quyền xem không thể phụ trách dự án');
    }
    const billingMode = input.billingMode ?? null;
    const budgetAmount = normalizeBudgetAmountInput(input.budgetAmount) ?? null;
    const budgetCurrency: ProjectBudgetCurrency = input.budgetCurrency ?? 'VND';
    const budgetHours = normalizeBudgetHoursInput(input.budgetHours) ?? null;
    const defaultHourlyCostRate = normalizeCostRateInput(input.defaultHourlyCostRate) ?? null;
    const clientPartyId = input.clientPartyId ?? null;
    if (clientPartyId !== null) {
      await assertClientPartyExists(ctx.trx, ctx.orgId, clientPartyId);
    }
    const startOn = input.startOn ?? null;
    const targetOn = input.targetOn ?? null;
    const healthStatus = input.healthStatus ?? null;
    assertValidProjectDateRange(startOn, targetOn);
    const hrBridge =
      (input.hrOkrObjectiveId ?? null) !== null || (input.hrOkrKeyResultId ?? null) !== null
        ? await resolveHrOkrBridgeIds(ctx, input.hrOkrObjectiveId ?? null, input.hrOkrKeyResultId ?? null)
        : { objectiveId: null, keyResultId: null };
    const description = descriptionOf(input.description);
    const created = await ctx.trx
      .insertInto('ludy_projects.project')
      .values({
        org_id: ctx.orgId,
        name: input.name,
        description,
        owner_user_id: ownerUserId,
        status: 'active',
        visibility,
        billing_mode: billingMode,
        budget_amount: budgetAmount,
        budget_currency: budgetCurrency,
        budget_hours: budgetHours,
        default_hourly_cost_rate: defaultHourlyCostRate,
        client_party_id: clientPartyId,
        start_on: startOn,
        target_on: targetOn,
        health_status: healthStatus,
        hr_okr_objective_id: hrBridge.objectiveId,
        hr_okr_key_result_id: hrBridge.keyResultId,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    if (memberIds.length > 0) {
      await ctx.trx
        .insertInto('ludy_projects.project_member')
        .values(
          memberIds.map((uid) => ({
            org_id: ctx.orgId,
            project_id: created.id,
            user_id: uid,
            created_at: ctx.now,
          })),
        )
        .execute();
    }

    ctx.audit({
      projectId: created.id,
      name: auditValue(PROJECT, 'name', input.name),
      description: auditValue(PROJECT, 'description', description),
      ownerUserId,
      visibility,
      billingMode,
      budgetAmount,
      budgetCurrency,
      budgetHours,
      defaultHourlyCostRate,
      clientPartyId,
      startOn,
      targetOn,
      healthStatus,
      hrOkrObjectiveId: hrBridge.objectiveId,
      hrOkrKeyResultId: hrBridge.keyResultId,
      memberCount: memberIds.length,
    });
    await ctx.emit('projects.project.created', { projectId: created.id, ownerUserId });
    await ctx.activity('projects.project', created.id, 'projects.project.created', 'Tạo dự án');
    return { projectId: created.id };
  },
});

export const projectUpdate = defineCommand({
  name: 'projects.project.update',
  input: zProjectUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project', [
      'name',
      'description',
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
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_member', ['org_id', 'project_id', 'user_id', 'created_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_calendar_feed', ['revoked_at', 'updated_at']),
    TIME_ENTRY_STOP_WRITE,
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<{ projectId: string }> => {
    const userId = userOf(ctx.actor);
    const row = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, row, userId);
    assertNotArchived(row);

    const nextName = input.name ?? row.name;
    const nextDescription = input.description !== undefined ? descriptionOf(input.description) : row.description;
    const nextVisibility = input.visibility ?? row.visibility;
    const nextCyclesEnabled = input.cyclesEnabled ?? row.cycles_enabled;
    const nextCycleDurationWeeks = input.cycleDurationWeeks ?? row.cycle_duration_weeks;
    const nextPointsEnabled = input.pointsEnabled ?? row.points_enabled;
    const prevBudgetAmount = formatBudgetDecimalOutput(row.budget_amount);
    const prevBudgetHours = formatBudgetDecimalOutput(row.budget_hours);
    const prevDefaultCostRate = formatCostDecimalOutput(row.default_hourly_cost_rate);
    const nextBillingMode = input.billingMode !== undefined ? input.billingMode : row.billing_mode;
    const nextBudgetAmount =
      input.budgetAmount !== undefined ? (normalizeBudgetAmountInput(input.budgetAmount) ?? null) : prevBudgetAmount;
    const nextBudgetCurrency = input.budgetCurrency ?? row.budget_currency;
    const nextBudgetHours =
      input.budgetHours !== undefined ? (normalizeBudgetHoursInput(input.budgetHours) ?? null) : prevBudgetHours;
    const nextDefaultCostRate =
      input.defaultHourlyCostRate !== undefined
        ? (normalizeCostRateInput(input.defaultHourlyCostRate) ?? null)
        : prevDefaultCostRate;
    const nextClientPartyId = input.clientPartyId !== undefined ? input.clientPartyId : row.client_party_id;
    if (nextClientPartyId !== null && nextClientPartyId !== row.client_party_id) {
      await assertClientPartyExists(ctx.trx, ctx.orgId, nextClientPartyId);
    }
    const nextStartOn = input.startOn !== undefined ? input.startOn : row.start_on;
    const nextTargetOn = input.targetOn !== undefined ? input.targetOn : row.target_on;
    const nextHealthStatus = input.healthStatus !== undefined ? input.healthStatus : row.health_status;
    assertValidProjectDateRange(nextStartOn, nextTargetOn);

    let nextHrObjectiveId = row.hr_okr_objective_id;
    let nextHrKeyResultId = row.hr_okr_key_result_id;
    const hrFieldsTouched = input.hrOkrObjectiveId !== undefined || input.hrOkrKeyResultId !== undefined;
    if (hrFieldsTouched) {
      if (input.hrOkrObjectiveId !== undefined) {
        nextHrObjectiveId = input.hrOkrObjectiveId;
        if (input.hrOkrObjectiveId === null && input.hrOkrKeyResultId === undefined) {
          nextHrKeyResultId = null;
        } else if (
          input.hrOkrObjectiveId !== row.hr_okr_objective_id &&
          input.hrOkrKeyResultId === undefined
        ) {
          nextHrKeyResultId = null;
        }
      }
      if (input.hrOkrKeyResultId !== undefined) {
        nextHrKeyResultId = input.hrOkrKeyResultId;
        if (input.hrOkrKeyResultId === null && input.hrOkrObjectiveId === undefined) {
          nextHrObjectiveId = row.hr_okr_objective_id;
        }
      }
      const hrObjChanged = nextHrObjectiveId !== row.hr_okr_objective_id;
      const hrKrChanged = nextHrKeyResultId !== row.hr_okr_key_result_id;
      const needsHrValidation =
        (hrObjChanged && nextHrObjectiveId !== null) ||
        (hrKrChanged && nextHrKeyResultId !== null) ||
        (hrObjChanged && nextHrKeyResultId !== null);
      if (needsHrValidation) {
        const bridge = await resolveHrOkrBridgeIds(ctx, nextHrObjectiveId, nextHrKeyResultId);
        nextHrObjectiveId = bridge.objectiveId;
        nextHrKeyResultId = bridge.keyResultId;
      }
    }
    if (nextBudgetCurrency !== row.budget_currency) {
      const [
        existingExpense,
        existingCostTimeEntry,
        existingWorkOrder,
        existingCashAdvance,
        existingMaterialIssue,
        existingBudgetLine,
        existingSubcontract,
        existingMaterialReceipt,
      ] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_projects.project_expense')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', row.id)
          .limit(1)
          .executeTakeFirst(),
        ctx.trx
          .selectFrom('ludy_projects.time_entry')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', row.id)
          .where('cost_rate', 'is not', null)
          .limit(1)
          .executeTakeFirst(),
        ctx.trx
          .selectFrom('ludy_projects.project_work_order')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', row.id)
          .where('status', '!=', 'cancelled')
          .limit(1)
          .executeTakeFirst(),
        ctx.trx
          .selectFrom('ludy_projects.project_cash_advance')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', row.id)
          .where('status', '!=', 'cancelled')
          .limit(1)
          .executeTakeFirst(),
        ctx.trx
          .selectFrom('ludy_projects.project_material_issue')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', row.id)
          .where('status', '!=', 'voided')
          .limit(1)
          .executeTakeFirst(),
        ctx.trx
          .selectFrom('ludy_projects.project_budget_line')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', row.id)
          .limit(1)
          .executeTakeFirst(),
        ctx.trx
          .selectFrom('ludy_projects.project_subcontract')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', row.id)
          .limit(1)
          .executeTakeFirst(),
        ctx.trx
          .selectFrom('ludy_projects.project_material_receipt')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', row.id)
          .limit(1)
          .executeTakeFirst(),
      ]);
      if (
        existingExpense ||
        existingCostTimeEntry ||
        existingWorkOrder ||
        existingCashAdvance ||
        existingMaterialIssue ||
        existingBudgetLine ||
        existingSubcontract ||
        existingMaterialReceipt
      ) {
        throw new DomainError(
          'PROJECT_EXPENSE_CURRENCY_MISMATCH',
          409,
          'Không thể đổi đơn vị tiền tệ dự toán khi dự án đã có chi phí, đơn giá vốn theo giờ, lệnh giao việc, tạm ứng, vật tư, hạng mục dự toán hoặc gói thầu phụ',
        );
      }
    }
    const changed = [
      ...(nextName !== row.name ? ['name'] : []),
      ...(nextDescription !== row.description ? ['description'] : []),
      ...(nextVisibility !== row.visibility ? ['visibility'] : []),
      ...(nextCyclesEnabled !== row.cycles_enabled ? ['cyclesEnabled'] : []),
      ...(nextCycleDurationWeeks !== row.cycle_duration_weeks ? ['cycleDurationWeeks'] : []),
      ...(nextPointsEnabled !== row.points_enabled ? ['pointsEnabled'] : []),
      ...(nextBillingMode !== row.billing_mode ? ['billingMode'] : []),
      ...(nextBudgetAmount !== prevBudgetAmount ? ['budgetAmount'] : []),
      ...(nextBudgetCurrency !== row.budget_currency ? ['budgetCurrency'] : []),
      ...(nextBudgetHours !== prevBudgetHours ? ['budgetHours'] : []),
      ...(nextDefaultCostRate !== prevDefaultCostRate ? ['defaultHourlyCostRate'] : []),
      ...(nextClientPartyId !== row.client_party_id ? ['clientPartyId'] : []),
      ...(nextStartOn !== row.start_on ? ['startOn'] : []),
      ...(nextTargetOn !== row.target_on ? ['targetOn'] : []),
      ...(nextHealthStatus !== row.health_status ? ['healthStatus'] : []),
      ...(nextHrObjectiveId !== row.hr_okr_objective_id ? ['hrOkrObjectiveId'] : []),
      ...(nextHrKeyResultId !== row.hr_okr_key_result_id ? ['hrOkrKeyResultId'] : []),
    ];

    if (changed.length > 0) {
      if (row.visibility !== 'private' && nextVisibility === 'private') {
        const { rows: accRows } = await sql<{ has_acceptance: boolean }>`
          SELECT ludy_projects.has_project_acceptance_envelope(${ctx.orgId}::uuid, ${row.id}::uuid) AS has_acceptance
        `.execute(ctx.trx);
        if (accRows[0]?.has_acceptance) {
          throw new DomainError(
            'PROJECT_PRIVATE_ACCEPTANCE_EXISTS',
            409,
            'Dự án đã có biên bản nghiệm thu eSign chia sẻ nên không thể chuyển sang riêng tư',
          );
        }
        const linkedBoard = await ctx.trx
          .selectFrom('ludy_projects.roadmap_board')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', row.id)
          .limit(1)
          .executeTakeFirst();
        if (linkedBoard) {
          throw new DomainError(
            'ROADMAP_PRIVATE_PROJECT_FORBIDDEN',
            422,
            'Không thể gắn dự án riêng tư vào bảng lộ trình công khai',
          );
        }
        // row is already locked FOR UPDATE above; roadmap.item.convert_to_task, projects.triage.accept,
        // and roadmap_item_privacy_guard_tr all lock project FOR SHARE before setting linked_task_id.
        const linkedRoadmapItem = await ctx.trx
          .selectFrom('ludy_projects.roadmap_item as ri')
          .innerJoin('ludy_projects.project_task as pt', (join) =>
            join.onRef('pt.org_id', '=', 'ri.org_id').onRef('pt.task_id', '=', 'ri.linked_task_id'),
          )
          .select('ri.id')
          .where('ri.org_id', '=', ctx.orgId)
          .where('pt.project_id', '=', row.id)
          .where('ri.linked_task_id', 'is not', null)
          .limit(1)
          .executeTakeFirst();
        if (linkedRoadmapItem) {
          throw new DomainError(
            'ROADMAP_PRIVATE_PROJECT_FORBIDDEN',
            422,
            'Không thể chuyển dự án có việc liên kết với lộ trình công khai sang chế độ riêng tư',
          );
        }
        await ensurePrivateMembers(ctx.trx, ctx.orgId, row.id, [row.owner_user_id], ctx.now);
        await stopRunningProjectTimers(ctx, row.id, {
          kind: 'excluded_on_private',
          ownerUserId: row.owner_user_id,
        });
      }
      await ctx.trx
        .updateTable('ludy_projects.project')
        .set({
          name: nextName,
          description: nextDescription,
          visibility: nextVisibility,
          cycles_enabled: nextCyclesEnabled,
          cycle_duration_weeks: nextCycleDurationWeeks,
          points_enabled: nextPointsEnabled,
          billing_mode: nextBillingMode,
          budget_amount: nextBudgetAmount,
          budget_currency: nextBudgetCurrency,
          budget_hours: nextBudgetHours,
          default_hourly_cost_rate: nextDefaultCostRate,
          client_party_id: nextClientPartyId,
          start_on: nextStartOn,
          target_on: nextTargetOn,
          health_status: nextHealthStatus,
          hr_okr_objective_id: nextHrObjectiveId,
          hr_okr_key_result_id: nextHrKeyResultId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();

      if (
        nextBudgetAmount !== prevBudgetAmount ||
        nextBudgetCurrency !== row.budget_currency ||
        nextDefaultCostRate !== prevDefaultCostRate ||
        row.visibility !== nextVisibility
      ) {
        await syncProjectCostAlertStateOnly(ctx, {
          id: row.id,
          status: row.status,
          budget_amount: nextBudgetAmount,
          budget_currency: nextBudgetCurrency,
          default_hourly_cost_rate: nextDefaultCostRate,
          cost_alert_tier: row.cost_alert_tier,
          margin_negative_alerted: row.margin_negative_alerted,
        });
      }
    }

    ctx.audit({
      projectId: row.id,
      changed,
      ...(input.name !== undefined ? { name: auditValue(PROJECT, 'name', nextName) } : {}),
      ...(input.description !== undefined ? { description: auditValue(PROJECT, 'description', nextDescription) } : {}),
      ...(input.visibility !== undefined ? { visibility: nextVisibility } : {}),
      ...(input.cyclesEnabled !== undefined ? { cyclesEnabled: nextCyclesEnabled } : {}),
      ...(input.cycleDurationWeeks !== undefined ? { cycleDurationWeeks: nextCycleDurationWeeks } : {}),
      ...(input.pointsEnabled !== undefined ? { pointsEnabled: nextPointsEnabled } : {}),
      ...(input.billingMode !== undefined ? { billingMode: nextBillingMode } : {}),
      ...(input.budgetAmount !== undefined ? { budgetAmount: nextBudgetAmount } : {}),
      ...(input.budgetCurrency !== undefined ? { budgetCurrency: nextBudgetCurrency } : {}),
      ...(input.budgetHours !== undefined ? { budgetHours: nextBudgetHours } : {}),
      ...(input.defaultHourlyCostRate !== undefined ? { defaultHourlyCostRate: nextDefaultCostRate } : {}),
      ...(input.clientPartyId !== undefined ? { clientPartyId: nextClientPartyId } : {}),
      ...(input.startOn !== undefined ? { startOn: nextStartOn } : {}),
      ...(input.targetOn !== undefined ? { targetOn: nextTargetOn } : {}),
      ...(input.healthStatus !== undefined ? { healthStatus: nextHealthStatus } : {}),
      ...(hrFieldsTouched ? { hrOkrObjectiveId: nextHrObjectiveId, hrOkrKeyResultId: nextHrKeyResultId } : {}),
    });
    if (changed.length > 0) {
      await ctx.emit('projects.project.updated', { projectId: row.id });
      await ctx.activity('projects.project', row.id, 'projects.project.updated', 'Cập nhật thông tin dự án');
    }
    return { projectId: row.id };
  },
});

export const projectSetStatus = defineCommand({
  name: 'projects.project.set_status',
  input: zProjectSetStatus,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project', ['status', 'cost_alert_tier', 'margin_negative_alerted', 'updated_at']),
    TIME_ENTRY_STOP_WRITE,
    // Archiving a project auto-revokes live subcontractor work-order magic links via trigger.
    tableWrite(TABLES, 'ludy_projects', 'project_work_order', ['link_revoked_at', 'updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<{ projectId: string; status: ProjectStatus }> => {
    const userId = userOf(ctx.actor);
    const row = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, row, userId);

    if (row.status !== input.status) {
      if (input.status === 'archived') {
        await stopRunningProjectTimers(ctx, row.id, { kind: 'all' });
      }
      await ctx.trx
        .updateTable('ludy_projects.project')
        .set({ status: input.status, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      if (row.status === 'archived' && input.status !== 'archived') {
        await syncProjectCostAlertStateOnly(ctx, { ...row, status: input.status });
      }
      await ctx.emit('projects.project.status_set', { projectId: row.id, status: input.status });
      await ctx.activity('projects.project', row.id, 'projects.project.status_set', 'Đổi trạng thái dự án');
    }

    ctx.audit({ projectId: row.id, from: row.status, to: input.status });
    return { projectId: row.id, status: input.status };
  },
});

export const projectArchive = defineCommand({
  name: 'projects.project.archive',
  input: zProjectArchive,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project', ['status', 'updated_at']),
    TIME_ENTRY_STOP_WRITE,
    // Archiving a project auto-revokes live subcontractor work-order magic links via trigger.
    tableWrite(TABLES, 'ludy_projects', 'project_work_order', ['link_revoked_at', 'updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<{ projectId: string; status: 'archived' }> => {
    const userId = userOf(ctx.actor);
    const row = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, row, userId);

    if (row.status !== 'archived') {
      await stopRunningProjectTimers(ctx, row.id, { kind: 'all' });
      await ctx.trx
        .updateTable('ludy_projects.project')
        .set({ status: 'archived', updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      await ctx.emit('projects.project.archived', { projectId: row.id });
      await ctx.activity('projects.project', row.id, 'projects.project.archived', 'Lưu trữ dự án');
    }

    ctx.audit({ projectId: row.id, from: row.status });
    return { projectId: row.id, status: 'archived' };
  },
});

export const projectSetOwner = defineCommand({
  name: 'projects.project.set_owner',
  input: zProjectSetOwner,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project', ['owner_user_id', 'updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project_member', ['org_id', 'project_id', 'user_id', 'created_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<{ projectId: string; ownerUserId: string }> => {
    const userId = userOf(ctx.actor);
    const row = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, row, userId);
    assertNotArchived(row);

    const roles = await assertOrgMembers(ctx.trx, ctx.orgId, [input.ownerUserId]);
    if (roles.get(input.ownerUserId) === 'viewer') {
      throw new DomainError('PROJECT_OWNER_FORBIDDEN', 422, 'Người chỉ có quyền xem không thể phụ trách dự án');
    }

    if (row.owner_user_id !== input.ownerUserId) {
      if (row.visibility === 'private') {
        await ensurePrivateMembers(
          ctx.trx,
          ctx.orgId,
          row.id,
          [input.ownerUserId, row.owner_user_id],
          ctx.now,
        );
      }
      await ctx.trx
        .updateTable('ludy_projects.project')
        .set({ owner_user_id: input.ownerUserId, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      await ctx.emit('projects.project.owner_set', { projectId: row.id, ownerUserId: input.ownerUserId });
      await ctx.activity('projects.project', row.id, 'projects.project.owner_set', 'Đổi người phụ trách dự án');
    }

    ctx.audit({ projectId: row.id, fromOwnerUserId: row.owner_user_id, toOwnerUserId: input.ownerUserId });
    return { projectId: row.id, ownerUserId: input.ownerUserId };
  },
});

export const projectMemberAdd = defineCommand({
  name: 'projects.member.add',
  input: zProjectMemberMutate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_member', ['org_id', 'project_id', 'user_id', 'created_at'])],
  target: projectTarget,
  handler: async (ctx, input): Promise<{ projectId: string; userId: string; added: boolean }> => {
    const userId = userOf(ctx.actor);
    const row = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, row, userId);
    assertNotArchived(row);
    await assertOrgMembers(ctx.trx, ctx.orgId, [input.userId]);

    const inserted = await ctx.trx
      .insertInto('ludy_projects.project_member')
      .values({
        org_id: ctx.orgId,
        project_id: row.id,
        user_id: input.userId,
        created_at: ctx.now,
      })
      .onConflict((oc) => oc.columns(['org_id', 'project_id', 'user_id']).doNothing())
      .returning('id')
      .executeTakeFirst();

    const added = inserted !== undefined;
    ctx.audit({ projectId: row.id, memberUserId: input.userId, added });
    if (added) {
      await ctx.emit('projects.member.added', { projectId: row.id, memberUserId: input.userId });
      await ctx.activity('projects.project', row.id, 'projects.member.added', 'Thêm thành viên dự án');
    }
    return { projectId: row.id, userId: input.userId, added };
  },
});

export const projectMemberRemove = defineCommand({
  name: 'projects.member.remove',
  input: zProjectMemberMutate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_member', ['org_id', 'project_id', 'user_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_calendar_feed', ['revoked_at', 'updated_at']),
    tableWrite(TABLES, 'ludy_projects', 'project', ['cost_alert_tier', 'margin_negative_alerted', 'updated_at']),
    TIME_ENTRY_STOP_WRITE,
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<{ projectId: string; userId: string; removed: boolean }> => {
    const userId = userOf(ctx.actor);
    const row = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, row, userId);
    assertNotArchived(row);
    if (row.owner_user_id !== null && input.userId === row.owner_user_id) {
      throw new DomainError(
        'PROJECT_OWNER_CANNOT_REMOVE',
        409,
        'Không thể gỡ người phụ trách chính khỏi dự án; hãy đổi người phụ trách trước',
      );
    }

    const deleted = await ctx.trx
      .deleteFrom('ludy_projects.project_member')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', row.id)
      .where('user_id', '=', input.userId)
      .returning('id')
      .executeTakeFirst();

    const removed = deleted !== undefined;
    if (removed && row.visibility === 'private') {
      const stoppedIds = await stopRunningProjectTimers(ctx, row.id, { kind: 'user', userId: input.userId });
      if (stoppedIds.length > 0) {
        await syncProjectCostAlertStateOnly(ctx, row);
      }
    }
    ctx.audit({ projectId: row.id, memberUserId: input.userId, removed });
    if (removed) {
      await ctx.emit('projects.member.removed', { projectId: row.id, memberUserId: input.userId });
      await ctx.activity('projects.project', row.id, 'projects.member.removed', 'Gỡ thành viên dự án');
    }
    return { projectId: row.id, userId: input.userId, removed };
  },
});

export const projectTaskAdd = defineCommand({
  name: 'projects.task.add',
  input: zProjectTaskMutate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_task', ['org_id', 'project_id', 'task_id', 'task_number', 'added_by', 'created_at']),
    tableWrite(TABLES, 'ludy_projects', 'github_project_binding', ['next_task_number', 'updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<{ projectId: string; taskId: string; added: boolean }> => {
    const userId = userOf(ctx.actor);
    const row = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(row);

    const visibleTask = await ctx.trx
      .selectFrom('ludy_kernel.task')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.taskId)
      .executeTakeFirst();
    if (!visibleTask) throw taskNotFound();

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_task')
      .select(['id', 'project_id'])
      .where('org_id', '=', ctx.orgId)
      .where('task_id', '=', input.taskId)
      .executeTakeFirst();

    if (existing) {
      if (existing.project_id !== row.id) {
        throw new DomainError('TASK_ALREADY_IN_PROJECT', 409, 'Việc này đã thuộc một dự án khác');
      }
      ctx.audit({ projectId: row.id, taskId: input.taskId, added: false });
      return { projectId: row.id, taskId: input.taskId, added: false };
    }

    const taskNumber = await allocateProjectTaskNumber(ctx.trx, ctx.orgId, row.id, ctx.now);

    await ctx.trx
      .insertInto('ludy_projects.project_task')
      .values({
        org_id: ctx.orgId,
        project_id: row.id,
        task_id: input.taskId,
        task_number: taskNumber,
        added_by: userId,
        created_at: ctx.now,
      })
      .execute()
      .catch((error: unknown) => {
        const pg = error as { code?: string; constraint?: string } | null | undefined;
        if (pg?.code === '23505' && pg.constraint === 'project_task_task_uq') {
          throw new DomainError('TASK_ALREADY_IN_PROJECT', 409, 'Việc này đã thuộc một dự án khác');
        }
        throw error;
      });

    ctx.audit({ projectId: row.id, taskId: input.taskId, added: true });
    await ctx.emit('projects.task.added', { projectId: row.id, taskId: input.taskId });
    await ctx.activity('projects.project', row.id, 'projects.task.added', 'Thêm việc vào dự án');
    return { projectId: row.id, taskId: input.taskId, added: true };
  },
});

export const projectTaskRemove = defineCommand({
  name: 'projects.task.remove',
  input: zProjectTaskMutate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_task', ['org_id', 'project_id', 'task_id', 'parent_project_task_id']),
    // Removing a task from a project closes any open cycle membership interval via trigger on project_task.
    tableWrite(TABLES, 'ludy_projects', 'project_cycle_task_history', ['left_at', 'left_reason']),
    // Removing a task from a project cascades ON DELETE CASCADE to ludy_projects.task_dependency, github_task_link, project_task_label, task_attachment, and project_task_field_value.
    tableWrite(TABLES, 'ludy_projects', 'task_dependency', ['org_id', 'project_id', 'id']),
    tableWrite(TABLES, 'ludy_projects', 'github_task_link', ['org_id', 'project_id', 'task_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_task_label', ['org_id', 'project_id', 'project_task_id']),
    tableWrite(TABLES, 'ludy_projects', 'task_attachment', ['org_id', 'project_id', 'project_task_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_task_field_value', ['org_id', 'project_id', 'task_id']),
    // Cascading DELETE on task_attachment fires task_attachment_enqueue_cleanup into task_attachment_blob_cleanup.
    tableWrite(TABLES, 'ludy_projects', 'task_attachment_blob_cleanup', ['org_id', 'storage_key', 'queued_at', 'not_before']),
    // Removing a task from a project clears task_id via ON DELETE SET NULL (task_id) on ludy_projects.time_entry,
    // ludy_projects.project_work_order, and ludy_projects.project_punch_items, and clears linked_task_id on ludy_projects.portal_feedback.
    tableWrite(TABLES, 'ludy_projects', 'time_entry', ['task_id']),
    tableWrite(TABLES, 'ludy_projects', 'portal_feedback', ['linked_task_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_work_order', ['task_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_cash_advance', ['task_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_material_issue', ['task_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_snag', ['linked_task_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_deliverable_proof_pin', ['linked_task_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_punch_items', ['task_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_rfi_submittal', ['task_id']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<{ projectId: string; taskId: string; removed: boolean }> => {
    userOf(ctx.actor);
    const row = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(row);

    const visibleTask = await ctx.trx
      .selectFrom('ludy_kernel.task')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.taskId)
      .executeTakeFirst();
    if (!visibleTask) throw taskNotFound();

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_task')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', row.id)
      .where('task_id', '=', input.taskId)
      .executeTakeFirst();

    let removed = false;
    if (existing) {
      await ctx.trx
        .updateTable('ludy_projects.project_rfi_submittal')
        .set({ task_id: null })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', row.id)
        .where('task_id', '=', input.taskId)
        .where('status', 'not in', ['closed', 'void'])
        .execute();
      await ctx.trx
        .deleteFrom('ludy_projects.project_task')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', row.id)
        .where('task_id', '=', input.taskId)
        .execute();
      removed = true;
    }

    ctx.audit({ projectId: row.id, taskId: input.taskId, removed });
    if (removed) {
      await ctx.emit('projects.task.removed', { projectId: row.id, taskId: input.taskId });
      await ctx.activity('projects.project', row.id, 'projects.task.removed', 'Gỡ việc khỏi dự án');
    }
    return { projectId: row.id, taskId: input.taskId, removed };
  },
});

export const projectTaskReorder = defineCommand({
  name: 'projects.task.reorder',
  input: zProjectTaskReorder,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_task', ['sort_key'])],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectTaskReorderResult> => {
    userOf(ctx.actor);
    const row = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(row);

    const visibleTasks = await ctx.trx
      .selectFrom('ludy_kernel.task')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', [input.taskId, input.anchorId])
      .execute();
    if (visibleTasks.length !== 2) throw taskNotFound();

    const { rows: allRows } = await sql<ProjectOrderRow>`
      SELECT pt.task_id, pt.sort_key
        FROM ludy_projects.project_task pt
        LEFT JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id AND t.id = pt.task_id
       WHERE pt.org_id = ${ctx.orgId}::uuid
         AND pt.project_id = ${row.id}::uuid
       ORDER BY pt.sort_key ASC NULLS LAST, t.due ASC NULLS LAST, t.created_at ASC, pt.task_id ASC, pt.created_at ASC`.execute(ctx.trx);

    if (!allRows.some((r) => r.task_id === input.taskId) || !allRows.some((r) => r.task_id === input.anchorId)) {
      throw taskNotFound();
    }

    const remaining = allRows.filter((r) => r.task_id !== input.taskId);
    const at = remaining.findIndex((r) => r.task_id === input.anchorId);
    const nextKey =
      input.place === 'before'
        ? await placeProjectTaskBetween(ctx, row.id, remaining, at - 1, at)
        : await placeProjectTaskBetween(ctx, row.id, remaining, at, at + 1);

    await ctx.trx
      .updateTable('ludy_projects.project_task')
      .set({ sort_key: nextKey })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', row.id)
      .where('task_id', '=', input.taskId)
      .execute();

    ctx.audit({ projectId: row.id, taskId: input.taskId, anchorId: input.anchorId, place: input.place });
    return { projectId: row.id, taskId: input.taskId };
  },
});

export const projectTaskCreate = defineCommand({
  name: 'projects.task.create',
  input: zProjectTaskCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Calls kernel.task.create via ctx.run (which has no writes declaration), so omits writes to avoid checking
  // nested ludy_kernel.task / wakeup inserts against a ludy_projects-only declaration (human-only command).
  target: projectTarget,
  handler: async (ctx, input): Promise<{ projectId: string; taskId: string }> => {
    const userId = userOf(ctx.actor);
    if (!isValidScheduleRange(input.startOn ?? null, input.due ?? null)) {
      throw new DomainError('INVALID_DATE_RANGE', 422, 'Ngày bắt đầu không được sau hạn hoàn thành');
    }
    // Check existence/status without a row lock before calling kernel.task.create (which locks ludy_kernel.position),
    // then lock ludy_projects.project afterwards so concurrent task/project writes share the position -> project lock order.
    const preview = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(preview);
    const cycleId = input.cycleId ?? null;
    if (cycleId !== null) {
      const cycle = await loadCycle(ctx.trx, ctx.orgId, preview.id, cycleId, false);
      if (cycle.status === 'completed') {
        throw new DomainError('CYCLE_COMPLETED', 409, 'Chu kỳ đã hoàn thành nên không thể chỉnh sửa hoặc gán việc');
      }
    }

    const templateDefaults =
      input.templateId !== undefined
        ? await loadIssueTemplateForTaskCreate(ctx.trx, ctx.orgId, preview.id, input.templateId)
        : null;
    const effectiveDescription =
      input.description !== undefined ? input.description : (templateDefaults?.bodyTemplate ?? undefined);
    const priority: ProjectTaskPriority = input.priority ?? templateDefaults?.defaultPriority ?? 'none';
    const issueType: ProjectTaskIssueType = input.issueType ?? templateDefaults?.issueType ?? 'task';
    const requestedLabelIds =
      input.labelIds !== undefined ? input.labelIds : templateDefaults?.defaultLabelIds;

    const milestoneId = input.milestoneId ?? null;
    if (milestoneId !== null) {
      await validateProjectMilestone(ctx.trx, ctx.orgId, preview.id, milestoneId, true);
    }
    if (requestedLabelIds !== undefined && requestedLabelIds.length > 0) {
      await validateProjectLabelIds(ctx.trx, ctx.orgId, preview.id, requestedLabelIds);
    }

    let effectiveStatus = input.status ?? 'todo';
    if (input.columnId !== undefined) {
      const requestedColumn = await ctx.trx
        .selectFrom('ludy_projects.project_column')
        .select(['id', 'task_status'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', preview.id)
        .where('id', '=', input.columnId)
        .executeTakeFirst();
      if (!requestedColumn) {
        throw new DomainError('COLUMN_NOT_FOUND', 404, 'Không tìm thấy cột trên bảng dự án');
      }
      if (input.status !== undefined && input.status !== requestedColumn.task_status) {
        throw new DomainError('COLUMN_STATUS_MISMATCH', 400, 'Trạng thái không khớp với cột đã chọn');
      }
      effectiveStatus = requestedColumn.task_status;
    }

    const { taskId } = await ctx.run<{ taskId: string }>('kernel.task.create', {
      title: input.title,
      ...(effectiveDescription !== undefined && effectiveDescription.trim().length > 0 ? { description: effectiveDescription } : {}),
      assigneePositionId: input.assigneePositionId,
      ...(input.due !== undefined ? { due: input.due } : {}),
      ...(input.checklist !== undefined ? { checklist: input.checklist } : {}),
    });

    if (effectiveStatus !== 'todo') {
      await ctx.run('kernel.task.set_status', { id: taskId, status: effectiveStatus });
    }

    const row = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(row);
    if (cycleId !== null) {
      const cycle = await loadCycle(ctx.trx, ctx.orgId, row.id, cycleId, false);
      if (cycle.status === 'completed') {
        throw new DomainError('CYCLE_COMPLETED', 409, 'Chu kỳ đã hoàn thành nên không thể chỉnh sửa hoặc gán việc');
      }
    }

    const columns = await loadProjectColumns(ctx.trx, ctx.orgId, row.id, false);
    let columnId: string | null = null;
    if (input.columnId !== undefined) {
      const matched = columns.find((c) => c.id === input.columnId);
      if (!matched) {
        throw new DomainError('COLUMN_NOT_FOUND', 404, 'Không tìm thấy cột trên bảng dự án');
      }
      if (matched.taskStatus !== effectiveStatus) {
        throw new DomainError('COLUMN_STATUS_MISMATCH', 400, 'Trạng thái không khớp với cột đã chọn');
      }
      columnId = matched.id;
    } else if (columns.length > 0) {
      columnId = resolveTaskColumnId(columns, null, effectiveStatus);
    }

    const taskNumber = await allocateProjectTaskNumber(ctx.trx, ctx.orgId, row.id, ctx.now);
    if (milestoneId !== null) {
      await validateProjectMilestone(ctx.trx, ctx.orgId, row.id, milestoneId, true);
    }
    const validLabelIds =
      requestedLabelIds !== undefined ? await validateProjectLabelIds(ctx.trx, ctx.orgId, row.id, requestedLabelIds) : [];

    const insertedPt = await ctx.trx
      .insertInto('ludy_projects.project_task')
      .values({
        org_id: ctx.orgId,
        project_id: row.id,
        task_id: taskId,
        task_number: taskNumber,
        column_id: columnId,
        start_on: input.startOn ?? null,
        cycle_id: cycleId,
        story_points: input.storyPoints ?? null,
        estimated_minutes: input.estimatedMinutes ?? null,
        priority,
        issue_type: issueType,
        milestone_id: milestoneId,
        added_by: userId,
        created_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    if (validLabelIds.length > 0) {
      await syncTaskLabels(ctx.trx, ctx.orgId, row.id, insertedPt.id, ctx.now, validLabelIds);
    }

    if (input.customFields !== undefined && input.customFields.length > 0) {
      await applyBulkCustomFieldUpdates(ctx, row.id, [taskId], input.customFields);
    }

    ctx.audit({
      projectId: row.id,
      taskId,
      assigneePositionId: input.assigneePositionId,
      status: effectiveStatus,
      priority,
      issueType,
      ...(input.templateId !== undefined ? { templateId: input.templateId } : {}),
      ...(columnId !== null ? { columnId } : {}),
      ...(cycleId !== null ? { cycleId } : {}),
      ...(milestoneId !== null ? { milestoneId } : {}),
      ...(validLabelIds.length > 0 ? { labelIds: validLabelIds } : {}),
      ...(input.storyPoints !== undefined ? { storyPoints: input.storyPoints } : {}),
      ...(input.customFields !== undefined && input.customFields.length > 0
        ? { customFieldCount: input.customFields.length }
        : {}),
    });
    await ctx.emit('projects.task.created', { projectId: row.id, taskId });
    await ctx.activity('projects.project', row.id, 'projects.task.created', 'Tạo việc mới trong dự án');
    return { projectId: row.id, taskId };
  },
});

// SystemActor flow action adapter (#13408, docs/plan/ludy-flows.md §6.1): creates a project task on behalf of a
// live verified actingUserId (checking non-viewer role, private project membership, non-archived project, and
// non-completed cycle) and forwards tainted + legalEntityId to kernel.flow.create_task.
export const flowProjectTaskCreate = defineCommand({
  name: 'projects.flow.create_task',
  input: z.strictObject({
    actingUserId: zId,
    flowId: zId,
    flowRunId: zId,
    projectId: zId,
    title: z.string().trim().min(1).max(300),
    description: z.string().max(10000).nullable().optional(),
    assigneePositionId: zId.nullable().optional(),
    due: z.iso.datetime({ offset: true }).nullable().optional(),
    status: z.enum(['todo', 'in_progress', 'waiting', 'in_review', 'done']).optional(),
    columnId: zId.optional(),
    cycleId: zId.optional(),
    priority: z.enum(['none', 'low', 'medium', 'high', 'urgent']).optional(),
    issueType: z.enum(['task', 'bug', 'feature', 'improvement']).optional(),
    legalEntityId: zId.nullable().optional(),
    tainted: z.boolean(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: projectTarget,
  handler: async (ctx, input): Promise<{ projectId: string; taskId: string }> => {
    await assertAutomationActor(
      ctx,
      input.actingUserId,
      ['owner', 'admin', 'member'],
      input.legalEntityId ?? null,
    );
    const preview = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(preview);
    if (preview.visibility === 'private' && preview.owner_user_id !== input.actingUserId) {
      const pm = await ctx.trx
        .selectFrom('ludy_projects.project_member')
        .select('user_id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', preview.id)
        .where('user_id', '=', input.actingUserId)
        .executeTakeFirst();
      if (!pm) {
        throw new DomainError('FORBIDDEN', 403, 'Người kích hoạt quy trình không có quyền truy cập dự án riêng tư này');
      }
    }
    const cycleId = input.cycleId ?? null;
    if (cycleId !== null) {
      const cycle = await loadCycle(ctx.trx, ctx.orgId, preview.id, cycleId, false);
      if (cycle.status === 'completed') {
        throw new DomainError('CYCLE_COMPLETED', 409, 'Chu kỳ đã hoàn thành nên không thể chỉnh sửa hoặc gán việc');
      }
    }
    let effectiveStatus = input.status ?? 'todo';
    if (input.columnId !== undefined) {
      const requestedColumn = await ctx.trx
        .selectFrom('ludy_projects.project_column')
        .select(['id', 'task_status'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', preview.id)
        .where('id', '=', input.columnId)
        .executeTakeFirst();
      if (!requestedColumn) {
        throw new DomainError('COLUMN_NOT_FOUND', 404, 'Không tìm thấy cột trên bảng dự án');
      }
      if (input.status !== undefined && input.status !== requestedColumn.task_status) {
        throw new DomainError('COLUMN_STATUS_MISMATCH', 400, 'Trạng thái không khớp với cột đã chọn');
      }
      effectiveStatus = requestedColumn.task_status;
    }

    const { taskId } = await ctx.run<{ taskId: string }>('kernel.flow.create_task', {
      actingUserId: input.actingUserId,
      flowId: input.flowId,
      flowRunId: input.flowRunId,
      title: input.title,
      description: input.description ?? null,
      assigneePositionId: input.assigneePositionId ?? null,
      due: input.due ?? null,
      status: effectiveStatus,
      legalEntityId: input.legalEntityId ?? null,
      sourceRef: { type: 'projects.project', id: preview.id },
      tainted: input.tainted,
    });

    const row = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(row);
    if (cycleId !== null) {
      const lockedCycle = await loadCycle(ctx.trx, ctx.orgId, row.id, cycleId, false);
      if (lockedCycle.status === 'completed') {
        throw new DomainError('CYCLE_COMPLETED', 409, 'Chu kỳ đã hoàn thành nên không thể chỉnh sửa hoặc gán việc');
      }
    }
    const columns = await loadProjectColumns(ctx.trx, ctx.orgId, row.id, false);
    let columnId: string | null = null;
    if (input.columnId !== undefined) {
      const matched = columns.find((c) => c.id === input.columnId);
      if (!matched) {
        throw new DomainError('COLUMN_NOT_FOUND', 404, 'Không tìm thấy cột trên bảng dự án');
      }
      columnId = matched.id;
    } else if (columns.length > 0) {
      columnId = resolveTaskColumnId(columns, null, effectiveStatus);
    }
    const taskNumber = await allocateProjectTaskNumber(ctx.trx, ctx.orgId, row.id, ctx.now);
    const priority: ProjectTaskPriority = input.priority ?? 'none';
    const issueType: ProjectTaskIssueType = input.issueType ?? 'task';

    await ctx.trx
      .insertInto('ludy_projects.project_task')
      .values({
        org_id: ctx.orgId,
        project_id: row.id,
        task_id: taskId,
        task_number: taskNumber,
        column_id: columnId,
        start_on: null,
        cycle_id: cycleId,
        story_points: null,
        estimated_minutes: null,
        priority,
        issue_type: issueType,
        milestone_id: null,
        added_by: input.actingUserId,
        created_at: ctx.now,
      })
      .execute();

    ctx.audit({
      projectId: row.id,
      taskId,
      status: effectiveStatus,
      priority,
      issueType,
      tainted: input.tainted,
      flowId: input.flowId,
      flowRunId: input.flowRunId,
      actingUserId: input.actingUserId,
    });
    await ctx.emit('projects.task.created', { projectId: row.id, taskId });
    await ctx.activity('projects.project', row.id, 'projects.task.created', 'Tạo việc mới trong dự án qua quy trình tự động');
    return { projectId: row.id, taskId };
  },
});

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export const projectList = defineQuery({
  name: 'projects.project.list',
  input: zProjectListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectListResult> => {
    const userId = userOf(ctx.actor);
    const canWrite = ctx.role !== null && ctx.role !== 'viewer';
    const [goalsEnabled, metaFields] = await Promise.all([
      readProjectsGoalsEnabled(ctx.trx, ctx.orgId),
      loadOrgMetaFields(ctx.trx, ctx.orgId, false),
    ]);
    if (input.status !== undefined && input.status.length === 0) {
      return { projects: [], canWrite, goalsEnabled, metaFields, metaFieldRollups: [], truncated: false, nextCursor: null };
    }
    if (input.goalId !== undefined && !goalsEnabled) {
      return { projects: [], canWrite, goalsEnabled: false, metaFields, metaFieldRollups: [], truncated: false, nextCursor: null };
    }

    const limit = input.limit ?? PROJECT_LIST_LIMIT;

    let q = ctx.trx
      .selectFrom('ludy_projects.project as p')
      .select([
        'p.id',
        'p.name',
        'p.description',
        'p.owner_user_id',
        'p.status',
        'p.visibility',
        'p.cycles_enabled',
        'p.cycle_duration_weeks',
        'p.points_enabled',
        'p.billing_mode',
        'p.budget_amount',
        'p.budget_currency',
        'p.budget_hours',
        'p.default_hourly_cost_rate',
        'p.client_party_id',
        'p.crm_quote_id',
        'p.crm_deal_id',
        'p.crm_sales_order_id',
        'p.start_on',
        'p.target_on',
        'p.health_status',
        'p.hr_okr_objective_id',
        'p.hr_okr_key_result_id',
        'p.created_at',
        'p.updated_at',
      ])
      .where('p.org_id', '=', ctx.orgId)
      .where('p.is_template', '=', false);

    if (input.status !== undefined) {
      q = q.where('p.status', 'in', input.status);
    }
    if (input.search !== undefined) {
      const pattern = `%${escapeLikePattern(input.search)}%`;
      q = q.where(sql<boolean>`p.name ILIKE ${pattern} ESCAPE '\\'`);
    }
    if (input.goalId !== undefined) {
      q = q.where(
        sql<boolean>`EXISTS (
          SELECT 1
            FROM ludy_projects.project_goal_link gl
            JOIN ludy_projects.project_goal g
              ON g.org_id = gl.org_id
             AND g.id = gl.goal_id
           WHERE gl.org_id = p.org_id
             AND gl.project_id = p.id
             AND gl.goal_id = ${input.goalId}::uuid
        )`,
      );
    }
    if (input.hrOkrObjectiveId !== undefined) {
      q = q.where('p.hr_okr_objective_id', '=', input.hrOkrObjectiveId);
    }
    if (input.cursor !== undefined) {
      q = q.where(
        sql<boolean>`EXISTS (
          SELECT 1 FROM ludy_projects.project cur
           WHERE cur.org_id = ${ctx.orgId}::uuid
             AND cur.id = ${input.cursor}::uuid
             AND NOT cur.is_template
             AND (p.updated_at, p.id) < (cur.updated_at, cur.id)
        )`,
      );
    }

    const rows = await q
      .orderBy('p.updated_at', 'desc')
      .orderBy('p.id', 'desc')
      .limit(limit + 1)
      .execute();

    const truncated = rows.length > limit;
    const page = truncated ? rows.slice(0, limit) : rows;
    if (page.length === 0) {
      return { projects: [], canWrite, goalsEnabled, metaFields, metaFieldRollups: [], truncated: false, nextCursor: null };
    }
    const nextCursor = truncated ? (page[page.length - 1]?.id ?? null) : null;

    const projectIds = page.map((r) => r.id);
    const ownerIds = page.map((r) => r.owner_user_id).filter((id): id is string => id !== null);
    const manageableProjects = page.filter((r) => canManageProject(ctx.role, userId, r.owner_user_id));
    const [profiles, memberCountsRes, taskCountsRes, goalsByProject, metaValuesByProject, marginMap, resolveHrAlignment] = await Promise.all([
      memberProfilesMap(ctx.trx, ownerIds),
      sql<{ project_id: string; n: string }>`
        SELECT project_id, pg_catalog.count(*)::text AS n
          FROM ludy_projects.project_member
         WHERE org_id = ${ctx.orgId}::uuid
           AND project_id = ANY(${projectIds}::uuid[])
         GROUP BY project_id`.execute(ctx.trx),
      // Join ludy_kernel.task so open/done counts automatically follow le_scope RLS.
      sql<{ project_id: string; open_n: string; done_n: string }>`
        SELECT pt.project_id,
               pg_catalog.count(*) FILTER (WHERE t.status IN ('todo', 'in_progress', 'waiting', 'in_review'))::text AS open_n,
               pg_catalog.count(*) FILTER (WHERE t.status = 'done')::text AS done_n
          FROM ludy_projects.project_task pt
          JOIN ludy_kernel.task t ON t.org_id = pt.org_id AND t.id = pt.task_id
         WHERE pt.org_id = ${ctx.orgId}::uuid
           AND pt.project_id = ANY(${projectIds}::uuid[])
         GROUP BY pt.project_id`.execute(ctx.trx),
      goalsEnabled ? loadProjectsAlignedGoalsMap(ctx, projectIds) : Promise.resolve(new Map()),
      loadProjectMetaFieldValuesMap(ctx.trx, ctx.orgId, projectIds),
      manageableProjects.length > 0
        ? loadProjectMarginSummariesBatch(ctx.trx, ctx.orgId, manageableProjects)
        : Promise.resolve(new Map<string, ProjectMarginSummary>()),
      loadHrAlignmentResolver(ctx, page),
    ]);
    const membersByProject = new Map(memberCountsRes.rows.map((r) => [r.project_id, Number(r.n)]));
    const tasksByProject = new Map(
      taskCountsRes.rows.map((r) => [r.project_id, { open: Number(r.open_n), done: Number(r.done_n) }]),
    );
    const metaFieldRollups = computeProjectMetaFieldRollups(metaFields, metaValuesByProject);

    const projects: ProjectSummary[] = page.map((r) => {
      const counts = tasksByProject.get(r.id);
      const isManager = canManageProject(ctx.role, userId, r.owner_user_id);
      return {
        id: r.id,
        name: r.name,
        description: r.description,
        ownerUserId: r.owner_user_id,
        ownerName: ownerDisplayName(profiles, r.owner_user_id),
        status: r.status as ProjectStatus,
        visibility: r.visibility as ProjectVisibility,
        cyclesEnabled: r.cycles_enabled,
        cycleDurationWeeks: r.cycle_duration_weeks,
        pointsEnabled: r.points_enabled,
        billingMode: r.billing_mode as ProjectBillingMode | null,
        budgetAmount: formatBudgetDecimalOutput(r.budget_amount),
        budgetCurrency: r.budget_currency as ProjectBudgetCurrency,
        budgetHours: formatBudgetDecimalOutput(r.budget_hours),
        defaultHourlyCostRate: isManager ? formatCostDecimalOutput(r.default_hourly_cost_rate) : null,
        ...(isManager ? { costAlertTier: (marginMap.get(r.id)?.costAlertTier ?? 'none') as ProjectCostAlertTier } : {}),
        clientPartyId: r.client_party_id,
        crmQuoteId: r.crm_quote_id,
        crmDealId: r.crm_deal_id,
        crmSalesOrderId: r.crm_sales_order_id,
        startOn: r.start_on,
        targetOn: r.target_on,
        healthStatus: r.health_status as ProjectHealthStatus | null,
        hrOkrObjectiveId: r.hr_okr_objective_id,
        hrOkrKeyResultId: r.hr_okr_key_result_id,
        hrAlignment: resolveHrAlignment(r),
        memberCount: membersByProject.get(r.id) ?? 0,
        openTaskCount: counts?.open ?? 0,
        doneTaskCount: counts?.done ?? 0,
        canManage: isManager,
        ...(goalsEnabled ? { goals: goalsByProject.get(r.id) ?? [] } : {}),
        metaFieldValues: metaValuesByProject.get(r.id) ?? [],
        createdAt: new Date(r.created_at).toISOString(),
        updatedAt: new Date(r.updated_at).toISOString(),
      };
    });

    return { projects, canWrite, goalsEnabled, metaFields, metaFieldRollups, truncated, nextCursor };
  },
});

export const projectGet = defineQuery({
  name: 'projects.project.get',
  input: z.strictObject({ id: zId }),
  access: READERS,
  handler: async (ctx, input): Promise<ProjectDetail> => {
    const userId = userOf(ctx.actor);
    const row = await loadProject(ctx.trx, ctx.orgId, input.id, false);
    const isManager = canManageProject(ctx.role, userId, row.owner_user_id);
    const [profiles, binding, goalSummary, budgetSummary, marginSummary, milestoneBillingSummary, metaFields, metaValuesMap, resolveHrAlignment] = await Promise.all([
      memberProfilesMap(ctx.trx, row.owner_user_id ? [row.owner_user_id] : []),
      ctx.trx
        .selectFrom('ludy_projects.github_project_binding')
        .select(['github_enabled', 'task_key_prefix'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', row.id)
        .executeTakeFirst(),
      loadProjectAlignedGoalsSummary(ctx, row.id),
      loadProjectBudgetSummary(ctx.trx, ctx.orgId, row),
      isManager ? loadProjectMarginSummary(ctx.trx, ctx.orgId, row) : Promise.resolve(undefined),
      isManager ? loadProjectMilestoneBillingSummary(ctx.trx, ctx.orgId, row.id) : Promise.resolve(undefined),
      loadOrgMetaFields(ctx.trx, ctx.orgId, false),
      loadProjectMetaFieldValuesMap(ctx.trx, ctx.orgId, [row.id]),
      loadHrAlignmentResolver(ctx, [row]),
    ]);
    const githubEnabled = Boolean(binding?.github_enabled);
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      ownerUserId: row.owner_user_id,
      ownerName: ownerDisplayName(profiles, row.owner_user_id),
      status: row.status,
      visibility: row.visibility,
      cyclesEnabled: row.cycles_enabled,
      cycleDurationWeeks: row.cycle_duration_weeks,
      pointsEnabled: row.points_enabled,
      githubEnabled,
      taskKeyPrefix: githubEnabled ? (binding?.task_key_prefix ?? null) : null,
      billingMode: row.billing_mode,
      budgetAmount: formatBudgetDecimalOutput(row.budget_amount),
      budgetCurrency: row.budget_currency,
      budgetHours: formatBudgetDecimalOutput(row.budget_hours),
      defaultHourlyCostRate: isManager ? formatCostDecimalOutput(row.default_hourly_cost_rate) : null,
      ...(marginSummary !== undefined
        ? {
            costAlertTier: marginSummary.costAlertTier,
            marginNegativeAlerted: marginSummary.marginStatus === 'negative',
            marginSummary,
          }
        : {}),
      ...(milestoneBillingSummary !== undefined ? { milestoneBillingSummary } : {}),
      clientPartyId: row.client_party_id,
      crmQuoteId: row.crm_quote_id,
      crmDealId: row.crm_deal_id,
      crmSalesOrderId: row.crm_sales_order_id,
      startOn: row.start_on,
      targetOn: row.target_on,
      healthStatus: row.health_status,
      hrOkrObjectiveId: row.hr_okr_objective_id,
      hrOkrKeyResultId: row.hr_okr_key_result_id,
      hrAlignment: resolveHrAlignment(row),
      budgetSummary,
      canManage: isManager,
      canWrite: canWriteProject(ctx.role, row.status),
      ...(goalSummary.goalsEnabled ? { goals: goalSummary.projectGoals } : {}),
      metaFields,
      metaFieldValues: metaValuesMap.get(row.id) ?? [],
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  },
});

export const projectTitles = defineQuery({
  name: 'projects.project.titles',
  input: z.strictObject({ projectIds: z.array(zId).max(50) }),
  access: READERS,
  handler: async (ctx, input): Promise<Array<{ id: string; name: string }>> => {
    userOf(ctx.actor);
    if (input.projectIds.length === 0) return [];
    const { rows } = await sql<{ id: string; name: string }>`
      SELECT p.id, p.name
      FROM ludy_projects.project p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.id = ANY(${sql.val(input.projectIds)}::uuid[])
        AND NOT p.is_template`.execute(ctx.trx);
    return rows.map((r) => ({ id: r.id, name: r.name }));
  },
});

// Narrow id+name-only projection for Meetings extension/desktop pre-tagging (#8723, ADR-0047 point 10):
// called internally via ctx.query from meetings.meeting.link_targets and meetings.meeting.create, never exposed directly on EXTENSION_ROUTES.
export const projectExtensionLinkTargets = defineQuery({
  name: 'projects.project.extension_link_targets',
  input: z.strictObject({ projectId: zId.optional() }),
  access: WRITERS,
  extension: { scope: 'meetings' },
  handler: async (ctx, input): Promise<Array<{ id: string; name: string }>> => {
    const userId = userOf(ctx.actor);
    const isManager = ctx.role === 'owner' || ctx.role === 'admin';
    if (input.projectId !== undefined) {
      const { rows } = await sql<{ id: string; name: string }>`
        SELECT p.id, p.name
        FROM ludy_projects.project p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.id = ${input.projectId}::uuid
          AND NOT p.is_template
          AND (
            p.visibility = 'org'
            OR ${isManager}
            OR p.owner_user_id = ${userId}::uuid
            OR EXISTS (
              SELECT 1
              FROM ludy_projects.project_member pm
              WHERE pm.org_id = p.org_id
                AND pm.project_id = p.id
                AND pm.user_id = ${userId}::uuid
            )
          )
        LIMIT 1`.execute(ctx.trx);
      return rows.map((r) => ({ id: r.id, name: r.name }));
    }
    const { rows } = await sql<{ id: string; name: string }>`
      SELECT p.id, p.name
      FROM ludy_projects.project p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.status IN ('active', 'on_hold')
        AND NOT p.is_template
        AND (
          p.visibility = 'org'
          OR ${isManager}
          OR p.owner_user_id = ${userId}::uuid
          OR EXISTS (
            SELECT 1
            FROM ludy_projects.project_member pm
            WHERE pm.org_id = p.org_id
              AND pm.project_id = p.id
              AND pm.user_id = ${userId}::uuid
          )
        )
      ORDER BY p.updated_at DESC, p.id DESC
      LIMIT 20`.execute(ctx.trx);
    return rows.map((r) => ({ id: r.id, name: r.name }));
  },
});

export const projectBoard = defineQuery({
  name: 'projects.board',
  input: zProjectBoardInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectBoard> => {
    const userId = userOf(ctx.actor);
    const row = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);

    const orgMembers = await loadOrgMembers(ctx.trx, ctx.orgId);
    const isTeamOrg = orgMembers.length > 1;
    const memberIds = orgMembers.map((m) => m.userId);
    const profileIds = row.owner_user_id && !memberIds.includes(row.owner_user_id) ? [...memberIds, row.owner_user_id] : memberIds;

    const projectMemberRows = await ctx.trx
      .selectFrom('ludy_projects.project_member')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', row.id)
      .execute();
    const onProjectIds = new Set(projectMemberRows.map((m) => m.user_id));

    const { seats, profiles, positionRows } = await loadProjectSeatsAndProfiles(ctx.trx, ctx.orgId, row.id, onProjectIds, profileIds);

    const members: ProjectMemberView[] = orgMembers.map((m) => {
      const p = profiles.get(m.userId);
      return {
        userId: m.userId,
        role: m.role,
        displayName: p?.displayName ?? null,
        email: p?.email ?? null,
        onProject: onProjectIds.has(m.userId),
      };
    });

    const isManager = canManageProject(ctx.role, userId, row.owner_user_id);
    const viewerHasSeat = positionRows.some((p) => p.status !== 'archived' && p.holder_user_id === userId);
    const [hiddenByEntityCount, binding, budgetSummary, marginSummary, resolveHrAlignment] = await Promise.all([
      countHiddenProjectTasks(ctx.trx, ctx.orgId, row.id),
      ctx.trx
        .selectFrom('ludy_projects.github_project_binding')
        .select(['github_enabled', 'task_key_prefix'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', row.id)
        .executeTakeFirst(),
      loadProjectBudgetSummary(ctx.trx, ctx.orgId, row),
      isManager ? loadProjectMarginSummary(ctx.trx, ctx.orgId, row) : Promise.resolve(undefined),
      loadHrAlignmentResolver(ctx, [row]),
    ]);
    const githubEnabled = Boolean(binding?.github_enabled);
    const taskKeyPrefix = githubEnabled ? (binding?.task_key_prefix ?? null) : null;

    const project: ProjectDetail = {
      id: row.id,
      name: row.name,
      description: row.description,
      ownerUserId: row.owner_user_id,
      ownerName: ownerDisplayName(profiles, row.owner_user_id),
      status: row.status,
      visibility: row.visibility,
      cyclesEnabled: row.cycles_enabled,
      cycleDurationWeeks: row.cycle_duration_weeks,
      pointsEnabled: row.points_enabled,
      githubEnabled,
      taskKeyPrefix,
      billingMode: row.billing_mode,
      budgetAmount: formatBudgetDecimalOutput(row.budget_amount),
      budgetCurrency: row.budget_currency,
      budgetHours: formatBudgetDecimalOutput(row.budget_hours),
      defaultHourlyCostRate: isManager ? formatCostDecimalOutput(row.default_hourly_cost_rate) : null,
      ...(marginSummary !== undefined
        ? {
            costAlertTier: marginSummary.costAlertTier,
            marginNegativeAlerted: marginSummary.marginStatus === 'negative',
            marginSummary,
          }
        : {}),
      clientPartyId: row.client_party_id,
      crmQuoteId: row.crm_quote_id,
      crmDealId: row.crm_deal_id,
      crmSalesOrderId: row.crm_sales_order_id,
      startOn: row.start_on,
      targetOn: row.target_on,
      healthStatus: row.health_status,
      hrOkrObjectiveId: row.hr_okr_objective_id,
      hrOkrKeyResultId: row.hr_okr_key_result_id,
      hrAlignment: resolveHrAlignment(row),
      budgetSummary,
      canManage: isManager,
      canWrite: canWriteProject(ctx.role, row.status),
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };

    const now = new Date();
    const filterExpr =
      input.filters !== undefined
        ? filterCondition('kernel.task', input.filters as FilterAst, taskFields({ isOwner: ctx.role === 'owner' }), {
            me: userId,
            today: vietnamToday(now),
            now,
          })
        : null;
    const hasStatusFilter =
      input.filters !== undefined && normalizeFilter('kernel.task', input.filters as FilterAst).all.some((c) => c.field === 'status');
    const orderTerms =
      input.sort !== undefined && input.sort !== null && input.sort.field !== 'priority' && input.sort.field !== 'story_points'
        ? sortTerms('kernel.task', input.sort, taskSortColumns(), sql`t.id`, { field: 'created', dir: 'asc' })
        : null;

    const [columns, labels, rawMilestones, issueTemplates, customFields, activeCycle, goalSummary] = await Promise.all([
      loadProjectColumns(ctx.trx, ctx.orgId, row.id, false),
      loadProjectLabels(ctx.trx, ctx.orgId, row.id),
      loadProjectMilestones(ctx.trx, ctx.orgId, row.id, false, isManager),
      loadProjectIssueTemplates(ctx.trx, ctx.orgId, row.id),
      loadProjectCustomFields(ctx.trx, ctx.orgId, row.id, false),
      row.cycles_enabled || input.cycleFilter?.mode === 'active'
        ? loadActiveCycleView(ctx.trx, ctx.orgId, row.id)
        : Promise.resolve(null),
      loadProjectAlignedGoalsSummary(ctx, row.id),
    ]);
    const milestones = goalSummary.goalsEnabled
      ? rawMilestones.map((m) => ({ ...m, goals: goalSummary.milestoneGoals.get(m.id) ?? [] }))
      : rawMilestones;
    const boardMilestoneBillingSummary = isManager
      ? computeProjectMilestoneBillingSummary(
          rawMilestones.map((m) => ({
            status: m.status,
            billableAmount: m.billableAmount,
            billingCurrency: m.billingCurrency,
            billingStatus: m.billingStatus,
            billingDueOn: m.billingDueOn,
            billedAmount: m.billedAmount,
            collectedAmount: m.collectedAmount,
          })),
          { todayIso: vietnamToday(now) },
        )
      : undefined;
    const projectWithBilling: ProjectDetail =
      boardMilestoneBillingSummary !== undefined
        ? { ...project, milestoneBillingSummary: boardMilestoneBillingSummary }
        : project;
    const projectWithGoals: ProjectDetail = goalSummary.goalsEnabled
      ? { ...projectWithBilling, goals: goalSummary.projectGoals }
      : projectWithBilling;

    let goalFilterMode: 'none' | 'empty' | 'all' | 'subset' = 'none';
    let goalMilestoneIds: string[] = [];
    let goalTaskIds: string[] = [];
    if (input.goalId !== undefined) {
      if (!goalSummary.goalsEnabled) {
        goalFilterMode = 'empty';
      } else {
        const { rows: goalLinkRows } = await sql<{ milestone_id: string | null; task_id: string | null }>`
          SELECT l.milestone_id, l.task_id
            FROM ludy_projects.project_goal_link l
            JOIN ludy_projects.project_goal g
              ON g.org_id = l.org_id
             AND g.id = l.goal_id
           WHERE l.org_id = ${ctx.orgId}::uuid
             AND l.project_id = ${row.id}::uuid
             AND l.goal_id = ${input.goalId}::uuid`.execute(ctx.trx);
        if (goalLinkRows.length === 0) {
          goalFilterMode = 'empty';
        } else if (goalLinkRows.some((gl) => gl.milestone_id === null && gl.task_id === null)) {
          goalFilterMode = 'all';
        } else {
          goalFilterMode = 'subset';
          goalMilestoneIds = Array.from(
            new Set(goalLinkRows.map((gl) => gl.milestone_id).filter((id): id is string => id !== null)),
          );
          goalTaskIds = Array.from(
            new Set(goalLinkRows.map((gl) => gl.task_id).filter((id): id is string => id !== null)),
          );
        }
      }
    }

    const emptyFilter =
      goalFilterMode === 'empty' ||
      (input.status !== undefined && input.status.length === 0) ||
      (input.priority !== undefined && input.priority.length === 0) ||
      (input.issueType !== undefined && input.issueType.length === 0);
    if (emptyFilter) {
      return {
        project: projectWithGoals,
        members,
        seats,
        isTeamOrg,
        viewerHasSeat,
        goalsEnabled: goalSummary.goalsEnabled,
        columns,
        labels,
        milestones,
        issueTemplates,
        customFields,
        customFieldRollups: [],
        tasks: [],
        activeCycle,
        totalVisible: 0,
        hiddenByEntityCount,
        truncated: false,
      };
    }

    let taskQuery = ctx.trx
      .selectFrom('ludy_projects.project_task as pt')
      .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'))
      .select([
        't.id',
        'pt.id as project_task_id',
        't.title',
        't.description',
        't.status',
        'pt.column_id',
        't.assignee_position_id',
        'pt.start_on',
        't.due',
        't.checklist',
        't.revision',
        't.tainted',
        't.created_at',
        'pt.created_at as added_at',
        'pt.cycle_id',
        'pt.story_points',
        'pt.estimated_minutes',
        'pt.recurrence',
        'pt.recurrence_count',
        'pt.recurrence_last_due',
        'pt.recurrence_next_at',
        'pt.recurrence_source_task_id',
        'pt.task_number',
        'pt.priority',
        'pt.issue_type',
        'pt.milestone_id',
        'pt.parent_project_task_id',
        sql<boolean>`(t.checkout_run_id IS NOT NULL AND t.lock_expires_at > pg_catalog.now())`.as('checked_out'),
      ])
      .where('pt.org_id', '=', ctx.orgId)
      .where('pt.project_id', '=', row.id);

    let countQuery = ctx.trx
      .selectFrom('ludy_projects.project_task as pt')
      .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'))
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('pt.org_id', '=', ctx.orgId)
      .where('pt.project_id', '=', row.id);

    if (input.cycleFilter) {
      switch (input.cycleFilter.mode) {
        case 'backlog':
          taskQuery = taskQuery.where('pt.cycle_id', 'is', null);
          countQuery = countQuery.where('pt.cycle_id', 'is', null);
          break;
        case 'active':
          if (activeCycle) {
            taskQuery = taskQuery.where('pt.cycle_id', '=', activeCycle.id);
            countQuery = countQuery.where('pt.cycle_id', '=', activeCycle.id);
          } else {
            taskQuery = taskQuery.where(sql<boolean>`false`);
            countQuery = countQuery.where(sql<boolean>`false`);
          }
          break;
        case 'upcoming': {
          const upcomingClause = sql<boolean>`EXISTS (
            SELECT 1 FROM ludy_projects.project_cycle pc
             WHERE pc.org_id = pt.org_id
               AND pc.project_id = pt.project_id
               AND pc.id = pt.cycle_id
               AND pc.status = 'upcoming'
          )`;
          taskQuery = taskQuery.where(upcomingClause);
          countQuery = countQuery.where(upcomingClause);
          break;
        }
        case 'cycle':
          taskQuery = taskQuery.where('pt.cycle_id', '=', input.cycleFilter.cycleId);
          countQuery = countQuery.where('pt.cycle_id', '=', input.cycleFilter.cycleId);
          break;
        case 'all':
          break;
      }
    }

    if (input.positionId === 'root') {
      taskQuery = taskQuery.where('t.assignee_position_id', 'is', null);
      countQuery = countQuery.where('t.assignee_position_id', 'is', null);
    } else if (input.positionId !== undefined) {
      taskQuery = taskQuery.where('t.assignee_position_id', '=', input.positionId);
      countQuery = countQuery.where('t.assignee_position_id', '=', input.positionId);
    }

    if (input.status !== undefined) {
      taskQuery = taskQuery.where('t.status', 'in', input.status);
      countQuery = countQuery.where('t.status', 'in', input.status);
    } else if (!input.includeCancelled && !hasStatusFilter) {
      taskQuery = taskQuery.where('t.status', '<>', 'cancelled');
      countQuery = countQuery.where('t.status', '<>', 'cancelled');
    }

    if (input.priority !== undefined) {
      taskQuery = taskQuery.where('pt.priority', 'in', input.priority);
      countQuery = countQuery.where('pt.priority', 'in', input.priority);
    }
    if (input.issueType !== undefined) {
      taskQuery = taskQuery.where('pt.issue_type', 'in', input.issueType);
      countQuery = countQuery.where('pt.issue_type', 'in', input.issueType);
    }
    if (input.milestoneId !== undefined) {
      taskQuery = taskQuery.where('pt.milestone_id', '=', input.milestoneId);
      countQuery = countQuery.where('pt.milestone_id', '=', input.milestoneId);
    }
    if (goalFilterMode === 'subset') {
      const goalClause =
        goalMilestoneIds.length > 0 && goalTaskIds.length > 0
          ? sql<boolean>`(pt.milestone_id = ANY(${goalMilestoneIds}::uuid[]) OR pt.task_id = ANY(${goalTaskIds}::uuid[]))`
          : goalMilestoneIds.length > 0
            ? sql<boolean>`pt.milestone_id = ANY(${goalMilestoneIds}::uuid[])`
            : sql<boolean>`pt.task_id = ANY(${goalTaskIds}::uuid[])`;
      taskQuery = taskQuery.where(goalClause);
      countQuery = countQuery.where(goalClause);
    }
    const filterLabelIds = [
      ...new Set([
        ...(input.labelId !== undefined ? [input.labelId] : []),
        ...(input.labelIds ?? []),
      ]),
    ];
    if (filterLabelIds.length > 0) {
      const labelExists = sql<boolean>`EXISTS (
        SELECT 1
          FROM ludy_projects.project_task_label ptl
         WHERE ptl.org_id = pt.org_id
           AND ptl.project_id = pt.project_id
           AND ptl.project_task_id = pt.id
           AND ptl.label_id = ANY(${filterLabelIds}::uuid[])
      )`;
      taskQuery = taskQuery.where(labelExists);
      countQuery = countQuery.where(labelExists);
    }

    if (input.customFields && input.customFields.length > 0) {
      for (const predicate of buildCustomFieldBoardPredicates(customFields, input.customFields)) {
        taskQuery = taskQuery.where(predicate);
        countQuery = countQuery.where(predicate);
      }
    }

    if (filterExpr) {
      taskQuery = taskQuery.where(filterExpr);
      countQuery = countQuery.where(filterExpr);
    }

    const sortCustomField =
      input.sortByCustomFieldId !== undefined
        ? customFields.find((f) => f.id === input.sortByCustomFieldId && f.archivedAt === null)
        : undefined;

    if (!sortCustomField) {
      if (input.sort?.field === 'priority') {
        const priorityDir = input.sort.dir === 'desc' ? 'DESC' : 'ASC';
        taskQuery = taskQuery
          .orderBy(
            sql`CASE pt.priority WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END ${sql.raw(priorityDir)}`,
          )
          .orderBy(sql`pt.sort_key ASC NULLS LAST`)
          .orderBy('t.created_at', 'asc')
          .orderBy('t.id', 'asc');
      } else if (input.sort?.field === 'story_points') {
        const pointsDir = input.sort.dir === 'desc' ? 'DESC' : 'ASC';
        taskQuery = taskQuery
          .orderBy(sql`pt.story_points ${sql.raw(pointsDir)} NULLS LAST`)
          .orderBy(sql`pt.sort_key ASC NULLS LAST`)
          .orderBy('t.created_at', 'asc')
          .orderBy('t.id', 'asc');
      } else if (orderTerms) {
        for (const term of orderTerms) taskQuery = taskQuery.orderBy(term);
      } else {
        taskQuery = taskQuery
          .orderBy(sql`pt.sort_key ASC NULLS LAST`)
          .orderBy(sql`t.due ASC NULLS LAST`)
          .orderBy('t.created_at', 'asc')
          .orderBy('t.id', 'asc');
      }
    }

    const rawTasks = sortCustomField
      ? await taskQuery
          .leftJoin('ludy_projects.project_task_field_value as sort_cfv', (join) =>
            join
              .onRef('sort_cfv.org_id', '=', 'pt.org_id')
              .onRef('sort_cfv.project_id', '=', 'pt.project_id')
              .onRef('sort_cfv.task_id', '=', 'pt.task_id')
              .on('sort_cfv.field_id', '=', sortCustomField.id),
          )
          .orderBy(buildCustomFieldOrderByExpr(sortCustomField, input.sortDirection ?? 'asc'))
          .orderBy(sql`pt.sort_key ASC NULLS LAST`)
          .orderBy('t.created_at', 'asc')
          .orderBy('t.id', 'asc')
          .limit(PROJECT_BOARD_LIMIT + 1)
          .execute()
      : await taskQuery.limit(PROJECT_BOARD_LIMIT + 1).execute();

    const truncated = rawTasks.length > PROJECT_BOARD_LIMIT;
    const page = truncated ? rawTasks.slice(0, PROJECT_BOARD_LIMIT) : rawTasks;
    const totalVisible = truncated ? Number((await countQuery.executeTakeFirstOrThrow()).n) : page.length;

    const taskIds = page.map((t) => t.id);
    const projectTaskIds = page.map((t) => t.project_task_id);
    const milestoneNameById = new Map(milestones.map((m) => [m.id, m.name]));
    const missingMilestoneIds = [
      ...new Set(
        page
          .map((t) => t.milestone_id)
          .filter((id): id is string => id !== null && !milestoneNameById.has(id)),
      ),
    ];

    const parentProjectTaskIds = page
      .map((t) => t.parent_project_task_id)
      .filter((id): id is string => id !== null);

    const [{ commentCounts, openBlockerCounts, blockingCounts }, labelsByProjectTaskId, customFieldsByTaskId, softwareCounts, extraMilestones] = await Promise.all([
      loadProjectTaskCounts(ctx.trx, ctx.orgId, row.id, taskIds),
      loadTaskLabelsMap(ctx.trx, ctx.orgId, row.id, projectTaskIds),
      loadTaskCustomFieldValuesMap(ctx.trx, ctx.orgId, row.id, taskIds),
      loadTaskAttachmentAndSubIssueStats(ctx.trx, ctx.orgId, row.id, projectTaskIds, parentProjectTaskIds),
      missingMilestoneIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_projects.project_milestone')
            .select(['id', 'name'])
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', row.id)
            .where('id', 'in', missingMilestoneIds)
            .execute()
        : Promise.resolve([]),
    ]);
    for (const ms of extraMilestones) {
      milestoneNameById.set(ms.id, ms.name);
    }
    const githubLinkCounts = new Map<string, number>();
    const githubCardMetaByTask = new Map<
      string,
      {
        provider: ProjectTaskCard['githubProvider'];
        branchName: string | null;
        latestCommitSha: string | null;
        latestCommitMessage: string | null;
      }
    >();
    const githubPrSummaryByTask = new Map<
      string,
      {
        reviewState: ProjectTaskCard['githubReviewState'];
        ciState: ProjectTaskCard['githubCiState'];
        ciDetailsUrl: string | null;
        isOpen: boolean;
      }
    >();
    if (githubEnabled && taskIds.length > 0) {
      const linkRows = await ctx.trx
        .selectFrom('ludy_projects.github_task_link')
        .select([
          'task_id',
          'provider',
          'kind',
          'external_state',
          'branch_name',
          'review_state',
          'ci_state',
          'ci_details_url',
          'latest_commit_sha',
          'latest_commit_message',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', row.id)
        .where('task_id', 'in', taskIds)
        .orderBy('last_synced_at', 'desc')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .execute();
      for (const lr of linkRows) {
        githubLinkCounts.set(lr.task_id, (githubLinkCounts.get(lr.task_id) ?? 0) + 1);
        const existingMeta = githubCardMetaByTask.get(lr.task_id);
        if (!existingMeta) {
          githubCardMetaByTask.set(lr.task_id, {
            provider: lr.provider,
            branchName: lr.branch_name,
            latestCommitSha: lr.latest_commit_sha,
            latestCommitMessage: lr.latest_commit_message,
          });
        } else {
          if (existingMeta.provider === null && lr.provider !== null) {
            existingMeta.provider = lr.provider;
          }
          if (existingMeta.branchName === null && lr.branch_name !== null) {
            existingMeta.branchName = lr.branch_name;
          }
          if (existingMeta.latestCommitSha === null && lr.latest_commit_sha !== null) {
            existingMeta.latestCommitSha = lr.latest_commit_sha;
            existingMeta.latestCommitMessage = lr.latest_commit_message;
          }
        }
        if (lr.kind === 'pull_request' && (lr.review_state !== null || lr.ci_state !== null)) {
          const isOpenPr = lr.external_state === 'open' || lr.external_state === 'draft';
          const existing = githubPrSummaryByTask.get(lr.task_id);
          if (!existing || (!existing.isOpen && isOpenPr)) {
            githubPrSummaryByTask.set(lr.task_id, {
              reviewState: lr.review_state,
              ciState: lr.ci_state,
              ciDetailsUrl: lr.ci_details_url,
              isOpen: isOpenPr,
            });
          }
        }
      }
    }

    const tasks: ProjectTaskCard[] = page.map((t) => {
      const status = t.status as TaskStatus;
      const taskNumber = githubEnabled ? t.task_number : null;
      const subStats = softwareCounts.subIssueCounts.get(t.project_task_id);
      const visibleParentTaskId =
        t.parent_project_task_id !== null ? (softwareCounts.parentTaskIdByPtId.get(t.parent_project_task_id) ?? null) : null;
      const prSummary = githubEnabled ? githubPrSummaryByTask.get(t.id) : undefined;
      const gitMeta = githubEnabled ? githubCardMetaByTask.get(t.id) : undefined;
      return {
        id: t.id,
        projectTaskId: t.project_task_id,
        title: t.title,
        description: t.description,
        status,
        columnId: resolveTaskColumnId(columns, t.column_id, status),
        assigneePositionId: t.assignee_position_id,
        startOn: t.start_on,
        due: t.due === null ? null : new Date(t.due).toISOString(),
        checklist: parseTaskChecklist(t.checklist),
        revision: t.revision,
        tainted: t.tainted,
        checkedOut: Boolean(t.checked_out),
        commentCount: commentCounts.get(t.id) ?? 0,
        createdAt: new Date(t.created_at).toISOString(),
        addedAt: new Date(t.added_at).toISOString(),
        cycleId: t.cycle_id,
        storyPoints: t.story_points,
        estimatedMinutes: t.estimated_minutes,
        recurrence: parseStoredRecurrence(t.recurrence),
        recurrenceCount: t.recurrence_count,
        recurrenceLastDue: t.recurrence_last_due,
        recurrenceNextAt: t.recurrence_next_at === null ? null : new Date(t.recurrence_next_at).toISOString(),
        recurrenceSourceTaskId: t.recurrence_source_task_id,
        openBlockerCount: openBlockerCounts.get(t.id) ?? 0,
        blockingCount: blockingCounts.get(t.id) ?? 0,
        taskNumber,
        taskKey: githubEnabled ? formatProjectTaskKey(taskKeyPrefix, taskNumber) : null,
        githubLinkCount: githubEnabled ? (githubLinkCounts.get(t.id) ?? 0) : 0,
        githubProvider: gitMeta?.provider ?? null,
        githubReviewState: prSummary?.reviewState ?? null,
        githubCiState: prSummary?.ciState ?? null,
        githubCiDetailsUrl: prSummary?.ciDetailsUrl ?? null,
        githubBranchName: gitMeta?.branchName ?? null,
        githubLatestCommitSha: gitMeta?.latestCommitSha ?? null,
        githubLatestCommitMessage: gitMeta?.latestCommitMessage ?? null,
        priority: t.priority,
        issueType: t.issue_type,
        milestoneId: t.milestone_id,
        milestoneName: t.milestone_id !== null ? (milestoneNameById.get(t.milestone_id) ?? null) : null,
        labels: labelsByProjectTaskId.get(t.project_task_id) ?? [],
        parentProjectTaskId: visibleParentTaskId !== null ? t.parent_project_task_id : null,
        parentTaskId: visibleParentTaskId,
        subIssueCount: subStats?.total ?? 0,
        subIssueDoneCount: subStats?.done ?? 0,
        attachmentCount: softwareCounts.attachmentCounts.get(t.project_task_id) ?? 0,
        customFields: customFieldsByTaskId.get(t.id) ?? [],
        ...(goalSummary.goalsEnabled ? { goals: goalSummary.taskGoals.get(t.id) ?? [] } : {}),
      };
    });

    const customFieldRollups = computeCustomFieldRollups(customFields, customFieldsByTaskId);

    return {
      project: projectWithGoals,
      members,
      seats,
      isTeamOrg,
      viewerHasSeat,
      goalsEnabled: goalSummary.goalsEnabled,
      columns,
      labels,
      milestones,
      issueTemplates,
      customFields,
      customFieldRollups,
      tasks,
      activeCycle,
      totalVisible,
      hiddenByEntityCount,
      truncated,
    };
  },
});

export const projectUnassignedTasks = defineQuery({
  name: 'projects.unassigned_tasks',
  input: z.strictObject({}),
  access: READERS,
  handler: async (ctx): Promise<ProjectCandidateTask[]> => {
    userOf(ctx.actor);
    const { rows } = await sql<{
      id: string;
      title: string;
      tainted: boolean;
      status: string;
      assignee_position_id: string | null;
      due: Date | string | null;
      created_at: Date | string;
    }>`
      SELECT t.id, t.title, t.tainted, t.status, t.assignee_position_id, t.due, t.created_at
        FROM ludy_kernel.task t
       WHERE t.org_id = ${ctx.orgId}::uuid
         AND NOT EXISTS (
           SELECT 1 FROM ludy_projects.project_task pt
            WHERE pt.org_id = t.org_id AND pt.task_id = t.id
         )
       ORDER BY CASE WHEN t.status IN ('done', 'cancelled') THEN 1 ELSE 0 END ASC,
                t.due ASC NULLS LAST,
                t.created_at DESC,
                t.id DESC
       LIMIT ${PROJECT_UNASSIGNED_LIMIT}`.execute(ctx.trx);

    return rows.map((t) => ({
      id: t.id,
      title: t.title,
      tainted: t.tainted,
      status: t.status as TaskStatus,
      assigneePositionId: t.assignee_position_id,
      due: t.due === null ? null : new Date(t.due).toISOString(),
      createdAt: new Date(t.created_at).toISOString(),
    }));
  },
});

export const projectTaskProjects = defineQuery({
  name: 'projects.task_projects',
  input: zProjectTaskProjectsInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectTaskProjectEntry[]> => {
    userOf(ctx.actor);
    const taskIds = [...new Set(input.taskIds)];
    if (taskIds.length === 0) return [];
    // Join ludy_kernel.task so le_scope RLS filters out tasks outside the caller's legal entities.
    const { rows } = await sql<{ task_id: string; project_id: string; project_name: string }>`
      SELECT pt.task_id, p.id AS project_id, p.name AS project_name
        FROM ludy_projects.project_task pt
        JOIN ludy_projects.project p
          ON p.org_id = pt.org_id AND p.id = pt.project_id
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id AND t.id = pt.task_id
       WHERE pt.org_id = ${ctx.orgId}::uuid
         AND NOT p.is_template
         AND pt.task_id = ANY(${taskIds}::uuid[])`.execute(ctx.trx);

    return rows.map((r) => ({
      taskId: r.task_id,
      project: { id: r.project_id, name: r.project_name },
    }));
  },
});

// Reads completed project tasks attributed to the completing user (completed_by) within a done_at date window.
// Rows with completed_by IS NULL (agent/system completions or legacy unattributable rows) are deterministically excluded rather than inferred from seat holder.
// Manager-only query (called cross-module by hr.probation.* via ctx.query); caller RLS still filters projects and legal entities.
export const projectMemberCompletedTasks = defineQuery({
  name: 'projects.member_completed_tasks',
  input: zProjectMemberCompletedTasksAsk,
  access: MANAGERS,
  handler: async (ctx, input): Promise<ProjectMemberCompletedTasksResult> => {
    userOf(ctx.actor);
    const { rows: countRows } = await sql<{ total_count: number }>`
      SELECT count(*)::int AS total_count
        FROM ludy_projects.project_task pt
        JOIN ludy_projects.project p
          ON p.org_id = pt.org_id AND p.id = pt.project_id
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id AND t.id = pt.task_id
       WHERE pt.org_id = ${ctx.orgId}::uuid
         AND NOT p.is_template
         AND t.status = 'done'
         AND t.completed_by IS NOT NULL
         AND t.completed_by = ${input.userId}::uuid
         AND t.done_at IS NOT NULL
         AND NOT (
           COALESCE(t.source_ref ->> 'type', '') = 'projects.import'
           AND COALESCE(t.source_ref ->> 'importedDone', '') = 'true'
           AND t.done_at = t.created_at
         )
         AND t.done_at >= (${input.from}::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
         AND t.done_at < ((${input.to}::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`.execute(ctx.trx);

    const totalCount = Number(countRows[0]?.total_count ?? 0);
    if (totalCount === 0) {
      return { totalCount: 0, tasks: [] };
    }

    const { rows } = await sql<{
      task_id: string;
      title: string;
      project_id: string;
      project_name: string;
      done_at: Date | string;
    }>`
      SELECT t.id AS task_id,
             t.title,
             p.id AS project_id,
             p.name AS project_name,
             t.done_at
        FROM ludy_projects.project_task pt
        JOIN ludy_projects.project p
          ON p.org_id = pt.org_id AND p.id = pt.project_id
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id AND t.id = pt.task_id
       WHERE pt.org_id = ${ctx.orgId}::uuid
         AND NOT p.is_template
         AND t.status = 'done'
         AND t.completed_by IS NOT NULL
         AND t.completed_by = ${input.userId}::uuid
         AND t.done_at IS NOT NULL
         AND NOT (
           COALESCE(t.source_ref ->> 'type', '') = 'projects.import'
           AND COALESCE(t.source_ref ->> 'importedDone', '') = 'true'
           AND t.done_at = t.created_at
         )
         AND t.done_at >= (${input.from}::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
         AND t.done_at < ((${input.to}::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
       ORDER BY t.done_at DESC, t.id DESC
       LIMIT ${input.limit}`.execute(ctx.trx);

    return {
      totalCount,
      tasks: rows.map((r) => ({
        taskId: r.task_id,
        title: r.title,
        projectId: r.project_id,
        projectName: r.project_name,
        completedAt: new Date(r.done_at).toISOString(),
      })),
    };
  },
});

// Batched board summary across distinct projects (columns + active tasks up to PROJECT_BOARD_LIMIT per project).
// Runs strictly under caller RLS (private projects and le_scope tasks outside caller access are omitted cleanly).
export const projectBoardSnapshots = defineQuery({
  name: 'projects.board_snapshots',
  input: zProjectBoardSnapshotsInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectBoardSnapshotsResult> => {
    userOf(ctx.actor);
    const projectIds = [...new Set(input.projectIds)];
    if (projectIds.length === 0) {
      return { projects: [] };
    }

    const projectRows = await ctx.trx
      .selectFrom('ludy_projects.project as p')
      .select(['p.id', 'p.name'])
      .where('p.org_id', '=', ctx.orgId)
      .where('p.is_template', '=', false)
      .where('p.id', 'in', projectIds)
      .execute();

    if (projectRows.length === 0) {
      return { projects: [] };
    }

    const accessibleIds = projectRows.map((p) => p.id);
    const [columnRows, { rows: taskRows }] = await Promise.all([
      loadColumnsForProjects(ctx.trx, ctx.orgId, accessibleIds),
      sql<{
        project_id: string;
        id: string;
        title: string;
        status: string;
        column_id: string | null;
        rn: number;
      }>`
        WITH ranked AS (
          SELECT pt.project_id,
                 t.id,
                 t.title,
                 t.status,
                 pt.column_id,
                 pg_catalog.row_number() OVER (
                   PARTITION BY pt.project_id
                   ORDER BY pt.sort_key ASC NULLS LAST,
                            t.due ASC NULLS LAST,
                            t.created_at ASC,
                            t.id ASC
                 )::int AS rn
            FROM ludy_projects.project_task pt
            JOIN ludy_kernel.task t
              ON t.org_id = pt.org_id AND t.id = pt.task_id
           WHERE pt.org_id = ${ctx.orgId}::uuid
             AND pt.project_id = ANY(${accessibleIds}::uuid[])
             AND t.status <> 'cancelled'
        )
        SELECT project_id, id, title, status, column_id, rn
          FROM ranked
         WHERE rn <= ${PROJECT_BOARD_LIMIT + 1}
         ORDER BY project_id ASC, rn ASC`.execute(ctx.trx),
    ]);

    const colsByProject = new Map<string, ProjectColumn[]>();
    for (const col of columnRows) {
      const list = colsByProject.get(col.projectId) ?? [];
      list.push(col);
      colsByProject.set(col.projectId, list);
    }

    const tasksByProject = new Map<string, ProjectBoardSnapshot['tasks']>();
    const truncatedByProject = new Set<string>();
    for (const t of taskRows) {
      if (t.rn > PROJECT_BOARD_LIMIT) {
        truncatedByProject.add(t.project_id);
        continue;
      }
      const cols = colsByProject.get(t.project_id) ?? [];
      const status = t.status as TaskStatus;
      const list = tasksByProject.get(t.project_id) ?? [];
      list.push({
        id: t.id,
        title: t.title,
        status,
        columnId: resolveTaskColumnId(cols, t.column_id, status),
      });
      tasksByProject.set(t.project_id, list);
    }

    return {
      projects: projectRows.map((p) => {
        const cols = colsByProject.get(p.id) ?? [];
        return {
          projectId: p.id,
          name: p.name,
          columns: cols.map((c) => ({ id: c.id, name: c.name, taskStatus: c.taskStatus })),
          tasks: tasksByProject.get(p.id) ?? [],
          truncated: truncatedByProject.has(p.id),
        };
      }),
    };
  },
});

export const projectsCommands = [
  projectCreate,
  projectUpdate,
  projectSetStatus,
  projectArchive,
  projectSetOwner,
  projectMemberAdd,
  projectMemberRemove,
  projectTaskAdd,
  projectTaskRemove,
  projectTaskReorder,
  projectTaskCreate,
  flowProjectTaskCreate,
  tasksFromNoteStart,
  tasksFromNoteConfirm,
];
