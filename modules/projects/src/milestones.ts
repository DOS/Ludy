// SPDX-License-Identifier: AGPL-3.0-only
// Per-project deliverable milestones (#6339, parent #6290, ADR-0064; Wave 28A Slice 1 #9732, Refs #9731).
// All writes run through Runtime.execute() under project-owner / org-owner / org-admin authorization
// and compute progress counts strictly under caller RLS (le_scope + private_project_scope).
// All milestone billing/acceptance/money fields are redacted to null for non-managers (Wave 25 parity).
import { sql } from 'kysely';
import {
  PROJECT_MILESTONES_ACTIVE_MAX,
  REBALANCE_AT,
  auditValue,
  keyBetween,
  spreadKeys,
  tableWrite,
  vietnamToday,
  zProjectMilestoneCreateInput,
  zProjectMilestoneDeleteInput,
  zProjectMilestoneUpdateBillingInput,
  zProjectMilestoneUpdateInput,
  zProjectMilestonesListInput,
  type ProjectBudgetCurrency,
  type ProjectMilestone,
  type ProjectMilestoneBillingStatus,
  type ProjectMilestoneDeleteResult,
  type ProjectMilestoneMutateResult,
  type ProjectMilestoneStatus,
  type ProjectMilestonesListResult,
} from '@ludy/kernel-contract';
import { computeProjectMilestoneBillingSummary, money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { loadProjectAlignedGoalsSummary } from './goals.ts';
import { projectsManifest } from './manifest.ts';
import {
  READERS,
  WRITERS,
  assertCanManage,
  assertNotArchived,
  canManageProject,
  descriptionOf,
  formatMilestoneMoneyOutput,
  formatRetainerHoursOutput,
  loadProject,
  loadProjectMilestoneBillingSummary,
  normalizeMilestoneBillableAmountInput,
  normalizeMilestoneNonNegativeAmountInput,
  userOf,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const PROJECT_MILESTONE = TABLES.ludy_projects.project_milestone;

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });

const milestoneNotFound = () => new DomainError('MILESTONE_NOT_FOUND', 404, 'Không tìm thấy cột mốc này trong dự án');

export const MILESTONE_SELECT_COLUMNS = [
  'id',
  'project_id',
  'name',
  'description',
  'target_on',
  'status',
  'sort_key',
  'created_at',
  'updated_at',
  'billable_amount',
  'billing_currency',
  'billing_status',
  'billing_due_on',
  'acceptance_envelope_id',
  'acceptance_certificate_code',
  'accepted_at',
  'billing_proposal_id',
  'finance_draft_id',
  'payment_intent_id',
  'invoice_ref',
  'billed_amount',
  'billed_at',
  'collected_amount',
  'collected_at',
  'retainer_period_key',
  'retainer_period_start_on',
  'retainer_period_end_on',
  'retainer_hours_cap_snapshot',
  'retainer_carry_in_hours',
] as const;

export interface MilestoneRow {
  id: string;
  project_id: string;
  name: string;
  description: string | null;
  target_on: string | null;
  status: ProjectMilestoneStatus;
  sort_key: string;
  created_at: Date | string;
  updated_at: Date | string;
  billable_amount: string | null;
  billing_currency: ProjectBudgetCurrency;
  billing_status: ProjectMilestoneBillingStatus;
  billing_due_on: string | null;
  acceptance_envelope_id: string | null;
  acceptance_certificate_code: string | null;
  accepted_at: Date | string | null;
  billing_proposal_id: string | null;
  finance_draft_id: string | null;
  payment_intent_id: string | null;
  invoice_ref: string | null;
  billed_amount: string | null;
  billed_at: Date | string | null;
  collected_amount: string | null;
  collected_at: Date | string | null;
  retainer_period_key: string | null;
  retainer_period_start_on: string | null;
  retainer_period_end_on: string | null;
  retainer_hours_cap_snapshot: string | null;
  retainer_carry_in_hours: string | null;
}

interface MilestoneCountRow {
  milestone_id: string;
  task_count: number;
  done_task_count: number;
}

function isoOrNull(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

export function toMilestoneView(row: MilestoneRow, counts?: MilestoneCountRow, includeBilling = false): ProjectMilestone {
  const base: ProjectMilestone = {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    description: row.description,
    targetOn: row.target_on,
    status: row.status,
    sortKey: row.sort_key,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    taskCount: counts?.task_count ?? 0,
    doneTaskCount: counts?.done_task_count ?? 0,
    retainerPeriodKey: row.retainer_period_key,
    retainerPeriodStartOn: row.retainer_period_start_on,
    retainerPeriodEndOn: row.retainer_period_end_on,
    retainerHoursCapSnapshot: formatRetainerHoursOutput(row.retainer_hours_cap_snapshot),
    retainerCarryInHours: formatRetainerHoursOutput(row.retainer_carry_in_hours),
  };

  if (!includeBilling) {
    return {
      ...base,
      billableAmount: null,
      billingCurrency: null,
      billingStatus: null,
      billingDueOn: null,
      acceptanceEnvelopeId: null,
      acceptanceCertificateCode: null,
      acceptedAt: null,
      billingProposalId: null,
      financeDraftId: null,
      paymentIntentId: null,
      invoiceRef: null,
      billedAmount: null,
      billedAt: null,
      collectedAmount: null,
      collectedAt: null,
    };
  }

  return {
    ...base,
    billableAmount: formatMilestoneMoneyOutput(row.billable_amount),
    billingCurrency: row.billing_currency,
    billingStatus: row.billing_status,
    billingDueOn: row.billing_due_on,
    acceptanceEnvelopeId: row.acceptance_envelope_id,
    acceptanceCertificateCode: row.acceptance_certificate_code,
    acceptedAt: isoOrNull(row.accepted_at),
    billingProposalId: row.billing_proposal_id,
    financeDraftId: row.finance_draft_id,
    paymentIntentId: row.payment_intent_id,
    invoiceRef: row.invoice_ref,
    billedAmount: formatMilestoneMoneyOutput(row.billed_amount),
    billedAt: isoOrNull(row.billed_at),
    collectedAmount: formatMilestoneMoneyOutput(row.collected_amount),
    collectedAt: isoOrNull(row.collected_at),
  };
}

function hasLinkedOrCollectedBilling(row: Pick<
  MilestoneRow,
  'finance_draft_id' | 'acceptance_envelope_id' | 'collected_amount'
>): boolean {
  if (row.finance_draft_id !== null || row.acceptance_envelope_id !== null) return true;
  if (row.collected_amount !== null && money(row.collected_amount).greaterThan(0)) return true;
  return false;
}

function isBillingProgressLocked(row: Pick<
  MilestoneRow,
  'finance_draft_id' | 'acceptance_envelope_id' | 'collected_amount' | 'billed_amount' | 'billing_status'
>): boolean {
  if (hasLinkedOrCollectedBilling(row)) return true;
  if (row.billed_amount !== null && money(row.billed_amount).greaterThan(0)) return true;
  return (
    row.billing_status === 'acceptance_sent' ||
    row.billing_status === 'invoice_proposed' ||
    row.billing_status === 'invoiced' ||
    row.billing_status === 'partially_collected' ||
    row.billing_status === 'collected'
  );
}

/** Loads visible task counts per milestone via caller-scoped ludy_kernel.task RLS. */
export async function loadMilestoneTaskCounts(
  trx: Trx,
  orgId: string,
  projectId: string,
  milestoneIds?: readonly string[],
): Promise<Map<string, MilestoneCountRow>> {
  if (milestoneIds !== undefined && milestoneIds.length === 0) return new Map();
  const filterByIds =
    milestoneIds !== undefined ? sql`AND pt.milestone_id = ANY(${[...milestoneIds]}::uuid[])` : sql`AND pt.milestone_id IS NOT NULL`;
  const { rows } = await sql<MilestoneCountRow>`
    SELECT pt.milestone_id,
           pg_catalog.count(t.id)::int AS task_count,
           pg_catalog.count(t.id) FILTER (WHERE t.status = 'done')::int AS done_task_count
      FROM ludy_projects.project_task pt
      JOIN ludy_kernel.task t
        ON t.org_id = pt.org_id
       AND t.id = pt.task_id
     WHERE pt.org_id = ${orgId}::uuid
       AND pt.project_id = ${projectId}::uuid
       ${filterByIds}
     GROUP BY pt.milestone_id`.execute(trx);
  return new Map(rows.map((r) => [r.milestone_id, r]));
}

export async function loadProjectMilestones(
  trx: Trx,
  orgId: string,
  projectId: string,
  includeArchived = false,
  includeBilling = false,
): Promise<ProjectMilestone[]> {
  let q = trx
    .selectFrom('ludy_projects.project_milestone')
    .select(MILESTONE_SELECT_COLUMNS)
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId);
  if (!includeArchived) {
    q = q.where('status', '<>', 'archived');
  }
  const rows = await q.orderBy('sort_key', 'asc').orderBy('id', 'asc').execute();
  if (rows.length === 0) return [];
  const countsById = await loadMilestoneTaskCounts(
    trx,
    orgId,
    projectId,
    rows.map((r) => r.id),
  );
  return rows.map((row) => toMilestoneView(row, countsById.get(row.id), includeBilling));
}

/** Validates a milestone belongs to the target project and returns its display name. */
export async function validateProjectMilestone(
  trx: Trx,
  orgId: string,
  projectId: string,
  milestoneId: string,
  rejectArchived: boolean,
): Promise<{ id: string; name: string; status: ProjectMilestoneStatus }> {
  const row = await trx
    .selectFrom('ludy_projects.project_milestone')
    .select(['id', 'name', 'status'])
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', milestoneId)
    .executeTakeFirst();
  if (!row) throw milestoneNotFound();
  if (rejectArchived && row.status === 'archived') {
    throw new DomainError('MILESTONE_ARCHIVED', 409, 'Không thể gán việc vào cột mốc đã lưu trữ');
  }
  return row;
}

export async function nextMilestoneSortKey(
  ctx: CommandContext,
  projectId: string,
  existing: ReadonlyArray<{ id: string; sort_key: string }>,
): Promise<string> {
  const last = existing.length > 0 ? existing[existing.length - 1]!.sort_key : null;
  if (last === null || last.length < REBALANCE_AT) {
    const candidate = keyBetween(last, null);
    if (candidate.length <= REBALANCE_AT && (last === null || last < candidate)) {
      return candidate;
    }
  }
  const keys = spreadKeys(existing.length);
  if (existing.length > 0) {
    const ids = existing.map((m) => m.id);
    await sql`UPDATE ludy_projects.project_milestone AS pm
      SET sort_key = v.key,
          updated_at = ${ctx.now}
      FROM pg_catalog.unnest(${ids}::uuid[], ${keys}::text[]) AS v(id, key)
     WHERE pm.org_id = ${ctx.orgId}::uuid
       AND pm.project_id = ${projectId}::uuid
       AND pm.id = v.id`.execute(ctx.trx);
  }
  const latest = keys.length > 0 ? (keys[keys.length - 1] ?? null) : null;
  return keyBetween(latest, null);
}

export const projectMilestoneList = defineQuery({
  name: 'projects.milestone.list',
  input: zProjectMilestonesListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectMilestonesListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const isManager = canManageProject(ctx.role, userId, project.owner_user_id);
    const [rawMilestones, goalSummary] = await Promise.all([
      loadProjectMilestones(ctx.trx, ctx.orgId, project.id, input.includeArchived ?? false, isManager),
      loadProjectAlignedGoalsSummary(ctx, project.id),
    ]);
    const milestones = goalSummary.goalsEnabled
      ? rawMilestones.map((m) => ({ ...m, goals: goalSummary.milestoneGoals.get(m.id) ?? [] }))
      : rawMilestones;
    const milestoneBillingSummary = isManager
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
          { todayIso: vietnamToday(new Date()) },
        )
      : undefined;
    return {
      projectId: project.id,
      milestones,
      ...(milestoneBillingSummary !== undefined ? { milestoneBillingSummary } : {}),
    };
  },
});

export const projectMilestoneCreate = defineCommand({
  name: 'projects.milestone.create',
  input: zProjectMilestoneCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_milestone', [
      'org_id',
      'project_id',
      'name',
      'description',
      'target_on',
      'status',
      'sort_key',
      'billable_amount',
      'billing_currency',
      'billing_status',
      'billing_due_on',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectMilestoneMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select(['id', 'name', 'status', 'sort_key'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .orderBy('sort_key', 'asc')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    const active = existing.filter((m) => m.status !== 'archived');
    if (active.length >= PROJECT_MILESTONES_ACTIVE_MAX) {
      throw new DomainError('PROJECT_MILESTONES_MAX', 422, 'Mỗi dự án tối đa 50 cột mốc đang hoạt động');
    }
    const lowerName = input.name.toLowerCase();
    if (active.some((m) => m.name.toLowerCase() === lowerName)) {
      throw new DomainError('PROJECT_MILESTONE_DUPLICATE', 409, 'Tên cột mốc đã tồn tại trong dự án');
    }

    const billableAmount = normalizeMilestoneBillableAmountInput(input.billableAmount) ?? null;
    const billingCurrency: ProjectBudgetCurrency = input.billingCurrency ?? project.budget_currency;
    const billingDueOn = input.billingDueOn ?? null;

    const sortKey = await nextMilestoneSortKey(ctx, project.id, existing);
    const created = await ctx.trx
      .insertInto('ludy_projects.project_milestone')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        name: input.name,
        description: descriptionOf(input.description),
        target_on: input.targetOn ?? null,
        status: 'open',
        sort_key: sortKey,
        billable_amount: billableAmount,
        billing_currency: billingCurrency,
        billing_status: 'none',
        billing_due_on: billingDueOn,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(MILESTONE_SELECT_COLUMNS)
      .executeTakeFirstOrThrow();

    const milestone = toMilestoneView(created, undefined, true);
    const milestoneBillingSummary = await loadProjectMilestoneBillingSummary(ctx.trx, ctx.orgId, project.id);
    ctx.audit({
      projectId: project.id,
      milestoneId: milestone.id,
      name: auditValue(PROJECT_MILESTONE, 'name', milestone.name),
      description: auditValue(PROJECT_MILESTONE, 'description', milestone.description),
      targetOn: milestone.targetOn,
      status: milestone.status,
      billableAmount: milestone.billableAmount,
      billingCurrency: milestone.billingCurrency,
      billingDueOn: milestone.billingDueOn,
    });
    await ctx.emit('projects.milestone.created', { projectId: project.id, milestoneId: milestone.id });
    await ctx.activity('projects.project', project.id, 'projects.milestone.created', 'Tạo cột mốc mới');
    return { milestone, milestoneBillingSummary };
  },
});

export const projectMilestoneUpdate = defineCommand({
  name: 'projects.milestone.update',
  input: zProjectMilestoneUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_milestone', [
      'name',
      'description',
      'target_on',
      'status',
      'billable_amount',
      'billing_currency',
      'billing_status',
      'billing_due_on',
      'accepted_at',
      'invoice_ref',
      'billed_amount',
      'billed_at',
      'collected_amount',
      'collected_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectMilestoneMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select(MILESTONE_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .forUpdate()
      .execute();

    const current = existing.find((m) => m.id === input.milestoneId);
    if (!current) throw milestoneNotFound();

    const nextName = input.name !== undefined ? input.name : current.name;
    const nextDescription = input.description !== undefined ? descriptionOf(input.description) : current.description;
    const nextTargetOn = input.targetOn !== undefined ? input.targetOn : current.target_on;
    const nextStatus = input.status !== undefined ? input.status : current.status;
    const normalizedBillable =
      input.billableAmount !== undefined ? (normalizeMilestoneBillableAmountInput(input.billableAmount) ?? null) : current.billable_amount;
    const nextBillingCurrency: ProjectBudgetCurrency = input.billingCurrency ?? current.billing_currency;
    let nextBillingDueOn = input.billingDueOn !== undefined ? input.billingDueOn : current.billing_due_on;
    let nextBillingStatus: ProjectMilestoneBillingStatus = current.billing_status;
    let nextAcceptedAt: Date | null = current.accepted_at ? new Date(current.accepted_at) : null;
    let nextInvoiceRef: string | null = current.invoice_ref;
    let nextBilledAmount: string | null = current.billed_amount;
    let nextBilledAt: Date | null = current.billed_at ? new Date(current.billed_at) : null;
    let nextCollectedAmount: string | null = current.collected_amount;
    let nextCollectedAt: Date | null = current.collected_at ? new Date(current.collected_at) : null;

    const billableChanged =
      (normalizedBillable === null) !== (current.billable_amount === null) ||
      (normalizedBillable !== null &&
        current.billable_amount !== null &&
        !money(normalizedBillable).equals(money(current.billable_amount)));

    if (billableChanged && isBillingProgressLocked(current)) {
      throw new DomainError(
        'MILESTONE_BILLING_LOCKED',
        409,
        'Không thể thay đổi hoặc bỏ giá trị thanh toán khi cột mốc đã nghiệm thu, xuất hóa đơn hoặc đã ghi nhận thu tiền',
      );
    }

    if (input.billableAmount === null && current.billable_amount !== null) {
      nextBillingStatus = 'none';
      if (input.billingDueOn === undefined) nextBillingDueOn = null;
      nextAcceptedAt = null;
      nextInvoiceRef = null;
      nextBilledAmount = null;
      nextBilledAt = null;
      nextCollectedAmount = null;
      nextCollectedAt = null;
    }

    if (nextBillingCurrency !== current.billing_currency && isBillingProgressLocked(current)) {
      throw new DomainError(
        'MILESTONE_BILLING_LOCKED',
        409,
        'Không thể đổi đơn vị tiền tệ khi cột mốc đã nghiệm thu, xuất hóa đơn hoặc đã ghi nhận thu tiền',
      );
    }

    if (nextStatus === 'archived' && current.status !== 'archived') {
      const billedDec = current.billed_amount !== null ? money(current.billed_amount) : money('0');
      const collectedDec = current.collected_amount !== null ? money(current.collected_amount) : money('0');
      if (billedDec.greaterThan(collectedDec) || current.acceptance_envelope_id !== null || current.finance_draft_id !== null) {
        throw new DomainError(
          'MILESTONE_BILLING_LOCKED',
          409,
          'Không thể lưu trữ cột mốc còn công nợ chưa thu hoặc đang gắn biên bản nghiệm thu / bản nháp hóa đơn',
        );
      }
    }

    const currencyChanged = nextBillingCurrency !== current.billing_currency;
    const archivingNow = nextStatus === 'archived' && current.status !== 'archived';
    if (billableChanged || currencyChanged || archivingNow) {
      const activeInvoiceProposal = await ctx.trx
        .selectFrom('ludy_projects.project_automation_proposal')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('milestone_id', '=', current.id)
        .where('action_type', '=', 'create_milestone_invoice_draft')
        .where('status', 'in', ['pending', 'approved'])
        .limit(1)
        .executeTakeFirst();
      if (activeInvoiceProposal) {
        throw new DomainError(
          'MILESTONE_BILLING_LOCKED',
          409,
          'Không thể thay đổi giá trị thanh toán, tiền tệ hoặc lưu trữ cột mốc đang có đề xuất tạo hóa đơn nháp chờ duyệt hoặc đã duyệt',
        );
      }
    }

    if (
      normalizedBillable !== null &&
      current.status !== 'completed' &&
      nextStatus === 'completed' &&
      nextBillingStatus === 'none'
    ) {
      nextBillingStatus = 'ready_for_acceptance';
    }

    if (nextStatus !== 'archived') {
      const otherActive = existing.filter((m) => m.id !== current.id && m.status !== 'archived');
      if (current.status === 'archived' && otherActive.length >= PROJECT_MILESTONES_ACTIVE_MAX) {
        throw new DomainError('PROJECT_MILESTONES_MAX', 422, 'Mỗi dự án tối đa 50 cột mốc đang hoạt động');
      }
      const lowerNext = nextName.toLowerCase();
      if (otherActive.some((m) => m.name.toLowerCase() === lowerNext)) {
        throw new DomainError('PROJECT_MILESTONE_DUPLICATE', 409, 'Tên cột mốc đã tồn tại trong dự án');
      }
    }

    const updated = await ctx.trx
      .updateTable('ludy_projects.project_milestone')
      .set({
        name: nextName,
        description: nextDescription,
        target_on: nextTargetOn,
        status: nextStatus,
        billable_amount: normalizedBillable,
        billing_currency: nextBillingCurrency,
        billing_status: nextBillingStatus,
        billing_due_on: nextBillingDueOn,
        accepted_at: nextAcceptedAt,
        invoice_ref: nextInvoiceRef,
        billed_amount: nextBilledAmount,
        billed_at: nextBilledAt,
        collected_amount: nextCollectedAmount,
        collected_at: nextCollectedAt,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', current.id)
      .returning(MILESTONE_SELECT_COLUMNS)
      .executeTakeFirstOrThrow();

    const [countsById, milestoneBillingSummary] = await Promise.all([
      loadMilestoneTaskCounts(ctx.trx, ctx.orgId, project.id, [updated.id]),
      loadProjectMilestoneBillingSummary(ctx.trx, ctx.orgId, project.id),
    ]);
    const milestone = toMilestoneView(updated, countsById.get(updated.id), true);
    ctx.audit({
      projectId: project.id,
      milestoneId: milestone.id,
      ...(input.name !== undefined ? { name: auditValue(PROJECT_MILESTONE, 'name', milestone.name) } : {}),
      ...(input.description !== undefined
        ? { description: auditValue(PROJECT_MILESTONE, 'description', milestone.description) }
        : {}),
      ...(input.targetOn !== undefined ? { targetOn: milestone.targetOn } : {}),
      ...(input.status !== undefined ? { status: milestone.status } : {}),
      ...(input.billableAmount !== undefined ? { billableAmount: milestone.billableAmount } : {}),
      ...(input.billingCurrency !== undefined ? { billingCurrency: milestone.billingCurrency } : {}),
      ...(input.billingDueOn !== undefined ? { billingDueOn: milestone.billingDueOn } : {}),
      ...(nextBillingStatus !== current.billing_status ? { billingStatus: nextBillingStatus } : {}),
    });
    await ctx.emit('projects.milestone.updated', {
      projectId: project.id,
      milestoneId: milestone.id,
      status: milestone.status,
      previousStatus: current.status,
    });
    return { milestone, milestoneBillingSummary };
  },
});

export const projectMilestoneUpdateBilling = defineCommand({
  name: 'projects.milestone.update_billing',
  input: zProjectMilestoneUpdateBillingInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_milestone', [
      'billing_status',
      'accepted_at',
      'invoice_ref',
      'billed_amount',
      'billed_at',
      'collected_amount',
      'collected_at',
      'billing_due_on',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectMilestoneMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const current = await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select(MILESTONE_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.milestoneId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) throw milestoneNotFound();
    if (current.status === 'archived') {
      throw new DomainError('MILESTONE_ARCHIVED', 409, 'Không thể cập nhật thanh toán cho cột mốc đã lưu trữ');
    }
    if (current.billable_amount === null) {
      throw new DomainError(
        'MILESTONE_NOT_BILLABLE',
        422,
        'Cột mốc chưa có giá trị thanh toán; hãy thiết lập số tiền thanh toán trước',
      );
    }

    const nextBillingDueOn = input.billingDueOn !== undefined ? input.billingDueOn : current.billing_due_on;
    let nextInvoiceRef =
      input.invoiceRef !== undefined
        ? (input.invoiceRef === null || input.invoiceRef.trim() === '' ? null : input.invoiceRef.trim())
        : current.invoice_ref;

    const inputBilled = normalizeMilestoneNonNegativeAmountInput(input.billedAmount);
    const inputCollected = normalizeMilestoneNonNegativeAmountInput(input.collectedAmount);
    const defaultBillableStr = formatMilestoneMoneyOutput(current.billable_amount)!;
    const currentCollectedDec = current.collected_amount !== null ? money(current.collected_amount) : null;

    let nextAcceptedAt: Date | null = current.accepted_at ? new Date(current.accepted_at) : null;
    let nextBilledAmount: string | null = current.billed_amount;
    let nextBilledAt: Date | null = current.billed_at ? new Date(current.billed_at) : null;
    let nextCollectedAmount: string | null = current.collected_amount;
    let nextCollectedAt: Date | null = current.collected_at ? new Date(current.collected_at) : null;

    switch (input.billingStatus) {
      case 'none': {
        if (isBillingProgressLocked(current)) {
          throw new DomainError(
            'MILESTONE_BILLING_LOCKED',
            409,
            'Không thể đặt lại trạng thái thanh toán khi cột mốc đã gắn biên bản nghiệm thu, bản nháp hóa đơn hoặc đã lập hóa đơn / thu tiền',
          );
        }
        nextAcceptedAt = null;
        nextInvoiceRef = null;
        nextBilledAmount = null;
        nextBilledAt = null;
        nextCollectedAmount = null;
        nextCollectedAt = null;
        break;
      }
      case 'ready_for_acceptance': {
        if (isBillingProgressLocked(current)) {
          throw new DomainError(
            'MILESTONE_BILLING_LOCKED',
            409,
            'Không thể quay lại bước chờ nghiệm thu khi cột mốc đã gắn chứng từ eSign, hóa đơn hoặc đã lập hóa đơn / thu tiền',
          );
        }
        nextAcceptedAt = null;
        nextInvoiceRef = null;
        nextBilledAmount = null;
        nextBilledAt = null;
        nextCollectedAmount = null;
        nextCollectedAt = null;
        break;
      }
      case 'accepted': {
        if (isBillingProgressLocked(current)) {
          throw new DomainError(
            'MILESTONE_BILLING_LOCKED',
            409,
            'Không thể lùi về trạng thái đã nghiệm thu khi cột mốc đã gắn bản nháp hóa đơn hoặc đã lập hóa đơn / thu tiền',
          );
        }
        nextAcceptedAt = current.accepted_at ? new Date(current.accepted_at) : ctx.now;
        nextInvoiceRef = null;
        nextBilledAmount = null;
        nextBilledAt = null;
        nextCollectedAmount = null;
        nextCollectedAt = null;
        break;
      }
      case 'invoiced': {
        if (currentCollectedDec !== null && currentCollectedDec.greaterThan(0)) {
          throw new DomainError(
            'MILESTONE_BILLING_LOCKED',
            409,
            'Không thể chuyển về chưa thu tiền khi cột mốc đã ghi nhận số tiền thu',
          );
        }
        nextAcceptedAt = current.accepted_at ? new Date(current.accepted_at) : ctx.now;
        const resolvedBilled =
          inputBilled !== undefined
            ? inputBilled
            : (formatMilestoneMoneyOutput(current.billed_amount) ?? defaultBillableStr);
        if (resolvedBilled === null || money(resolvedBilled).lessThanOrEqualTo(0)) {
          throw new DomainError(
            'MILESTONE_BILLING_INVALID_AMOUNT',
            422,
            'Số tiền đã lập hóa đơn phải lớn hơn 0',
          );
        }
        if (inputCollected !== undefined && inputCollected !== null && money(inputCollected).greaterThan(0)) {
          throw new DomainError(
            'MILESTONE_BILLING_INVALID_AMOUNT',
            422,
            'Hãy chọn Đã thu một phần hoặc Đã thu đủ khi ghi nhận số tiền đã thu lớn hơn 0',
          );
        }
        nextBilledAmount = resolvedBilled;
        nextBilledAt = current.billed_at ? new Date(current.billed_at) : ctx.now;
        nextCollectedAmount = '0.0000';
        nextCollectedAt = null;
        break;
      }
      case 'partially_collected': {
        nextAcceptedAt = current.accepted_at ? new Date(current.accepted_at) : ctx.now;
        const resolvedBilled =
          inputBilled !== undefined
            ? inputBilled
            : (formatMilestoneMoneyOutput(current.billed_amount) ?? defaultBillableStr);
        if (resolvedBilled === null || money(resolvedBilled).lessThanOrEqualTo(0)) {
          throw new DomainError(
            'MILESTONE_BILLING_INVALID_AMOUNT',
            422,
            'Số tiền đã lập hóa đơn phải lớn hơn 0',
          );
        }
        const resolvedCollected =
          inputCollected !== undefined ? inputCollected : formatMilestoneMoneyOutput(current.collected_amount);
        if (resolvedCollected === null || money(resolvedCollected).lessThanOrEqualTo(0)) {
          throw new DomainError(
            'MILESTONE_BILLING_INVALID_AMOUNT',
            422,
            'Số tiền thu một phần phải lớn hơn 0',
          );
        }
        if (money(resolvedCollected).greaterThanOrEqualTo(money(resolvedBilled))) {
          throw new DomainError(
            'MILESTONE_BILLING_INVALID_AMOUNT',
            422,
            'Số tiền thu một phần phải nhỏ hơn số tiền đã lập hóa đơn; hãy chọn Đã thu đủ nếu đã thu hết',
          );
        }
        nextBilledAmount = resolvedBilled;
        nextBilledAt = current.billed_at ? new Date(current.billed_at) : ctx.now;
        nextCollectedAmount = resolvedCollected;
        const collectedUnchanged =
          currentCollectedDec !== null && money(resolvedCollected).equals(currentCollectedDec);
        nextCollectedAt = collectedUnchanged && current.collected_at ? new Date(current.collected_at) : ctx.now;
        break;
      }
      case 'collected': {
        nextAcceptedAt = current.accepted_at ? new Date(current.accepted_at) : ctx.now;
        const resolvedBilled =
          inputBilled !== undefined
            ? inputBilled
            : (formatMilestoneMoneyOutput(current.billed_amount) ?? defaultBillableStr);
        if (resolvedBilled === null || money(resolvedBilled).lessThanOrEqualTo(0)) {
          throw new DomainError(
            'MILESTONE_BILLING_INVALID_AMOUNT',
            422,
            'Số tiền đã lập hóa đơn phải lớn hơn 0',
          );
        }
        const resolvedCollected = inputCollected !== undefined ? inputCollected : resolvedBilled;
        if (resolvedCollected === null || !money(resolvedCollected).equals(money(resolvedBilled))) {
          throw new DomainError(
            'MILESTONE_BILLING_INVALID_AMOUNT',
            422,
            'Trạng thái Đã thu đủ yêu cầu số tiền đã thu bằng đúng số tiền đã lập hóa đơn',
          );
        }
        nextBilledAmount = resolvedBilled;
        nextBilledAt = current.billed_at ? new Date(current.billed_at) : ctx.now;
        nextCollectedAmount = resolvedCollected;
        const collectedUnchanged =
          currentCollectedDec !== null && money(resolvedCollected).equals(currentCollectedDec);
        nextCollectedAt = collectedUnchanged && current.collected_at ? new Date(current.collected_at) : ctx.now;
        break;
      }
    }

    const updated = await ctx.trx
      .updateTable('ludy_projects.project_milestone')
      .set({
        billing_status: input.billingStatus,
        accepted_at: nextAcceptedAt,
        invoice_ref: nextInvoiceRef,
        billed_amount: nextBilledAmount,
        billed_at: nextBilledAt,
        collected_amount: nextCollectedAmount,
        collected_at: nextCollectedAt,
        billing_due_on: nextBillingDueOn,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', current.id)
      .returning(MILESTONE_SELECT_COLUMNS)
      .executeTakeFirstOrThrow();

    const [countsById, milestoneBillingSummary] = await Promise.all([
      loadMilestoneTaskCounts(ctx.trx, ctx.orgId, project.id, [updated.id]),
      loadProjectMilestoneBillingSummary(ctx.trx, ctx.orgId, project.id),
    ]);
    const milestone = toMilestoneView(updated, countsById.get(updated.id), true);

    ctx.audit({
      projectId: project.id,
      milestoneId: milestone.id,
      previousBillingStatus: current.billing_status,
      billingStatus: milestone.billingStatus,
      billedAmount: milestone.billedAmount,
      collectedAmount: milestone.collectedAmount,
      billingDueOn: milestone.billingDueOn,
      invoiceRef: auditValue(PROJECT_MILESTONE, 'invoice_ref', milestone.invoiceRef),
    });
    await ctx.emit('projects.milestone.billing_updated', {
      projectId: project.id,
      milestoneId: milestone.id,
      billingStatus: updated.billing_status,
      previousBillingStatus: current.billing_status,
    });
    await ctx.activity('projects.project', project.id, 'projects.milestone.billing_updated', 'Cập nhật trạng thái thanh toán cột mốc');
    return { milestone, milestoneBillingSummary };
  },
});

export const projectMilestoneDelete = defineCommand({
  name: 'projects.milestone.delete',
  input: zProjectMilestoneDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_milestone', ['org_id', 'project_id', 'id']),
    tableWrite(TABLES, 'ludy_projects', 'project_task', ['milestone_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_work_order', ['milestone_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_cash_advance', ['milestone_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_material_issue', ['milestone_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_budget_line', ['milestone_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_warranty', ['retention_milestone_id']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectMilestoneDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select([
        'id',
        'finance_draft_id',
        'acceptance_envelope_id',
        'billed_amount',
        'collected_amount',
        'billing_status',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.milestoneId)
      .forUpdate()
      .executeTakeFirst();

    if (existing && isBillingProgressLocked(existing)) {
      throw new DomainError(
        'MILESTONE_BILLING_DELETE_BLOCKED',
        409,
        'Không thể xóa cột mốc đã gắn biên bản nghiệm thu, bản nháp hóa đơn hoặc đã lập hóa đơn / thu tiền',
      );
    }

    if (existing) {
      const activeInvoiceProposal = await ctx.trx
        .selectFrom('ludy_projects.project_automation_proposal')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('milestone_id', '=', existing.id)
        .where('action_type', '=', 'create_milestone_invoice_draft')
        .where('status', 'in', ['pending', 'approved'])
        .limit(1)
        .executeTakeFirst();
      if (activeInvoiceProposal) {
        throw new DomainError(
          'MILESTONE_BILLING_DELETE_BLOCKED',
          409,
          'Không thể xóa cột mốc đang có đề xuất tạo hóa đơn nháp chờ duyệt hoặc đã duyệt',
        );
      }

      const linkedRfi = await ctx.trx
        .selectFrom('ludy_projects.project_rfi_submittal')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('milestone_id', '=', existing.id)
        .limit(1)
        .executeTakeFirst();
      if (linkedRfi) {
        throw new DomainError(
          'PROJECT_MILESTONE_LINKED_TO_RFI',
          409,
          'Không thể xóa cột mốc đang được liên kết với phiếu RFI hoặc hồ sơ trình duyệt',
        );
      }
    }

    await ctx.trx
      .updateTable('ludy_projects.project_task')
      .set({ milestone_id: null })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('milestone_id', '=', input.milestoneId)
      .execute();

    const deletedRows = await ctx.trx
      .deleteFrom('ludy_projects.project_milestone')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.milestoneId)
      .returning('id')
      .execute();

    const deleted = deletedRows.length > 0;
    ctx.audit({ projectId: project.id, milestoneId: input.milestoneId, deleted });
    if (deleted) {
      await ctx.emit('projects.milestone.deleted', { projectId: project.id, milestoneId: input.milestoneId });
      await ctx.activity('projects.project', project.id, 'projects.milestone.deleted', 'Xóa cột mốc');
    }
    return { projectId: project.id, milestoneId: input.milestoneId, deleted };
  },
});

export const projectMilestoneCommands = [
  projectMilestoneCreate,
  projectMilestoneUpdate,
  projectMilestoneUpdateBilling,
  projectMilestoneDelete,
];

export const projectMilestoneQueries = [
  projectMilestoneList,
];
