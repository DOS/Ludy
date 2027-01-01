// SPDX-License-Identifier: AGPL-3.0-only
// Vy Routines & Multi-Agent Orchestration kernel commands, queries, member-lifecycle halt hooks,
// and bounded Mode B MCP engage-write twins (#13418, Refs #13366; docs/plan/vy-routines.md).
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { VY_LY_DRAFT_REDACTED_TITLE, isRedactedVyLyDraft } from './vy-ly-draft-redaction.ts';
import {
  ADVANCE_REFUND_KIND,
  ADVANCE_REQUEST_KIND,
  ANOMALY_CHECK_PREFIX,
  EXPENSE_CLAIM_KIND,
  INTERNATIONAL_ACCOUNTING_REGIMES,
  JOURNAL_VOUCHER_KIND,
  MARKETPLACE_PAYOUT_COMMAND,
  MAX_BULK_APPROVE,
  PAYROLL_PAYMENT_COMMAND,
  SUPPLIER_PAYMENT_KIND,
  SUPPLIER_PAYMENT_SETTLE_COMMAND,
  TAX_OBLIGATIONS,
  VIETNAM_TIME_ZONE,
  VOUCHER_COMMAND,
  VOUCHER_KIND,
  VY_LY_DRAFT_PROPOSAL_KIND,
  VY_ROUTINE_MAX_PER_ORG,
  addCalendarDays,
  columns,
  computeNextRoutineRunAt,
  onOrAfterWorkingDay,
  tableWrite,
  taxDues,
  validateRoutineSchedule,
  zId,
  zLocalDate,
  zMoney,
  zSignatureStatus,
  zVyRoutineCreateInput,
  zVyRoutineDelegationStatus,
  zVyRoutineDomainReadKey,
  zVyRoutineEnableInput,
  zVyRoutineHaltReason,
  zVyRoutineIdInput,
  zVyRoutineListInput,
  zVyRoutinePlanStep,
  zVyRoutineRunDetailInput,
  zVyRoutineRunExecutionMode,
  zVyRoutineRunNowInput,
  zVyRoutineRunProposalsInput,
  zVyRoutineRunStatus,
  zVyRoutineRunsListInput,
  zVyRoutineStepCoworker,
  zVyRoutineUpdateInput,
  type SignatureStatus,
  type PitFilingPeriod,
  type TaxCalendarObligation,
  type TaxObligation,
  type TaxProfileSettings,
  type VatFilingPeriod,
  type VyRoutineDomainReadKey,
  type VyRoutineHaltReason,
  type VyRoutinePlanStep,
  type VyRoutineRunDetailView,
  type VyRoutineRunProposalItem,
  type VyRoutineRunProposalLink,
  type VyRoutineRunProposalsResult,
  type VyRoutineRunView,
  type VyRoutineView,
} from '@ludy/kernel-contract';
import type {
  Database,
  MemberRole,
  VyActivityCoworkerKey,
  VyActivityDelegationStatus,
  VyActivityStepKind,
  VyActivityStepStatus,
  VyRoutineRunExecutionMode,
  VyRoutineRunExecutionOwner,
  VyRoutineRunSourceScope,
  VyRoutineRunStatus,
  VyRoutineRunTriggerKind,
  VyRoutineScheduleKind,
  VyRoutineStarterKind,
  VyRoutineStatus,
  VyRoutineUnhiredPolicy,
} from '@ludy/db';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type CommandDef,
  type QueryContext,
  type QueryDef,
} from '@ludy/kernel-runtime';
import { acquireAdvisoryXactLock, advisoryLockKey } from './advisory-lock.ts';
import { decideApproval } from './approval.ts';
import { offAppsOf } from './org-apps.ts';
import { SINGLE_APPROVAL_COMMANDS } from './single-approval-commands.ts';
import { appendVyActivityStep, updateVyActivityStep } from './vy-activity.ts';

const VY_ROUTINE_TABLES = {
  ludy_kernel: {
    vy_routine: columns(
      [
        'org_id',
        'id',
        'owner_user_id',
        'legal_entity_id',
        'starter_kind',
        'schedule_kind',
        'schedule_cron',
        'timezone',
        'coworker_plan',
        'unhired_policy',
        'max_proposals_per_run',
        'status',
        'halt_reason',
        'next_run_at',
        'last_run_at',
        'last_run_status',
        'created_by',
        'created_at',
        'updated_at',
      ],
      { name: 'pii', description: 'pii', instruction: 'pii' },
    ),
    vy_routine_run: columns(
      [
        'org_id',
        'id',
        'routine_id',
        'owner_user_id',
        'trigger_kind',
        'triggered_by_user_id',
        'scheduled_for',
        'execution_mode',
        'execution_owner',
        'source_scope',
        'private_read',
        'status',
        'attempt_count',
        'lease_expires_at',
        'started_at',
        'finished_at',
        'wake_deadline_at',
        'tainted',
        'deterministic_counts',
        'ai_run_id',
        'ai_tokens_used',
        'ai_cost_microusd',
        'linked_task_id',
        'external_grant_id',
        'external_wake_delivery_id',
        'error_code',
        'created_at',
        'updated_at',
      ],
      { summary: 'pii' },
    ),
  },
} as const;

const SINGLE_APPROVAL_SET: ReadonlySet<string> = new Set(SINGLE_APPROVAL_COMMANDS);
const PURCHASE_KIND = 'finance.purchase';
const TOP_LEVEL_TOTAL_KINDS: ReadonlySet<string> = new Set([
  VOUCHER_KIND,
  JOURNAL_VOUCHER_KIND,
  ADVANCE_REQUEST_KIND,
  ADVANCE_REFUND_KIND,
  EXPENSE_CLAIM_KIND,
]);
const PAYLOAD_CURRENCY_KINDS: ReadonlySet<string> = new Set([
  SUPPLIER_PAYMENT_KIND,
  ADVANCE_REQUEST_KIND,
  ADVANCE_REFUND_KIND,
]);

const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDIT_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const ENGAGE_SCOPE = 'ludy.engage.write' as const;
const WORKER_LEASE_MS = 15 * 60_000;
const MCP_WAKE_DEADLINE_MS = 10 * 60_000;
const MAX_WORKER_ATTEMPTS = 3;
const MAX_CONCURRENT_RUNS_PER_ORG = 2;
export const VY_ROUTINE_BUSY_BACKOFF_MS = 60_000;
// Must exceed member_vy vy.routine_run expiry (30m) + lease reclaim (15m) across crash retries
// so an orphaned member_vy ai_run can expire and recover without failing permanently.
export const VY_ROUTINE_BUSY_MAX_WINDOW_MS = 90 * 60_000;

function requireUser(ctx: Pick<CommandContext, 'actor'>): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được thao tác này');
  }
  return ctx.actor.userId;
}

function requireSystem(ctx: Pick<CommandContext, 'actor'>): void {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được thao tác này');
  }
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  return value == null ? null : toIso(value);
}

function toTimestampMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

function parseCoworkerPlan(raw: unknown): VyRoutinePlanStep[] {
  const parsed = z.array(zVyRoutinePlanStep).safeParse(raw);
  return parsed.success ? parsed.data : [];
}

function parseDeterministicCounts(
  raw: unknown,
): Record<string, number | string | boolean | null> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, number | string | boolean | null> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      value === null ||
      typeof value === 'number' ||
      typeof value === 'string' ||
      typeof value === 'boolean'
    ) {
      out[key] = value;
    }
  }
  return out;
}

interface RawRoutineRow {
  id: string;
  owner_user_id: string | null;
  legal_entity_id: string | null;
  name: string;
  description: string;
  instruction: string;
  starter_kind: VyRoutineStarterKind | null;
  schedule_kind: VyRoutineScheduleKind;
  schedule_cron: string | null;
  timezone: string;
  coworker_plan: unknown;
  unhired_policy: VyRoutineUnhiredPolicy;
  max_proposals_per_run: number;
  status: VyRoutineStatus;
  halt_reason: VyRoutineHaltReason | null;
  next_run_at: Date | string | null;
  last_run_at: Date | string | null;
  last_run_status: VyRoutineRunStatus | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawRoutineRunRow {
  id: string;
  routine_id: string;
  owner_user_id: string | null;
  trigger_kind: VyRoutineRunTriggerKind;
  triggered_by_user_id: string | null;
  scheduled_for: Date | string;
  execution_mode: VyRoutineRunExecutionMode;
  execution_owner: VyRoutineRunExecutionOwner;
  source_scope: VyRoutineRunSourceScope;
  private_read: boolean;
  status: VyRoutineRunStatus;
  attempt_count: number;
  lease_expires_at: Date | string | null;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  wake_deadline_at: Date | string | null;
  tainted: boolean;
  summary: string | null;
  deterministic_counts: unknown;
  ai_run_id: string | null;
  ai_tokens_used: number;
  ai_cost_microusd: string | number;
  linked_task_id: string | null;
  external_grant_id: string | null;
  external_wake_delivery_id: string | null;
  error_code: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function toRoutineView(row: RawRoutineRow): VyRoutineView {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    legalEntityId: row.legal_entity_id,
    name: row.name,
    description: row.description,
    instruction: row.instruction,
    starterKind: row.starter_kind,
    scheduleKind: row.schedule_kind,
    scheduleCron: row.schedule_cron,
    timezone: row.timezone,
    coworkerPlan: parseCoworkerPlan(row.coworker_plan),
    unhiredPolicy: row.unhired_policy,
    maxProposalsPerRun: row.max_proposals_per_run,
    status: row.status,
    haltReason: row.halt_reason,
    nextRunAt: toIsoOrNull(row.next_run_at),
    lastRunAt: toIsoOrNull(row.last_run_at),
    lastRunStatus: row.last_run_status,
    createdBy: row.created_by,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function toRoutineRunView(row: RawRoutineRunRow, routineName?: string | null): VyRoutineRunView {
  return {
    id: row.id,
    routineId: row.routine_id,
    ...(routineName !== undefined ? { routineName } : {}),
    ownerUserId: row.owner_user_id,
    triggerKind: row.trigger_kind,
    triggeredByUserId: row.triggered_by_user_id,
    scheduledFor: toIso(row.scheduled_for),
    executionMode: row.execution_mode,
    executionOwner: row.execution_owner,
    sourceScope: row.source_scope,
    privateRead: row.private_read,
    status: row.status,
    attemptCount: row.attempt_count,
    leaseExpiresAt: toIsoOrNull(row.lease_expires_at),
    startedAt: toIsoOrNull(row.started_at),
    finishedAt: toIsoOrNull(row.finished_at),
    wakeDeadlineAt: toIsoOrNull(row.wake_deadline_at),
    tainted: row.tainted,
    summary: row.summary,
    deterministicCounts: parseDeterministicCounts(row.deterministic_counts),
    aiRunId: row.ai_run_id,
    aiTokensUsed: row.ai_tokens_used,
    aiCostMicrousd: String(row.ai_cost_microusd ?? '0'),
    linkedTaskId: row.linked_task_id,
    externalGrantId: row.external_grant_id,
    externalWakeDeliveryId: row.external_wake_delivery_id,
    errorCode: row.error_code,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

async function callerMayUseVy(ctx: Pick<CommandContext, 'trx'>): Promise<boolean> {
  const { rows } = await sql<{ ok: boolean }>`SELECT ludy_kernel.ctx_vy_use() AS ok`.execute(ctx.trx);
  return rows[0]?.ok === true;
}

async function callerEntityScope(ctx: Pick<CommandContext, 'trx'>): Promise<readonly string[]> {
  const { rows } = await sql<{ scope: string[] }>`SELECT ludy_kernel.ctx_le_scope() AS scope`.execute(ctx.trx);
  return rows[0]?.scope ?? [];
}

async function memberHasVyUse(ctx: Pick<CommandContext, 'trx' | 'orgId'>, userId: string): Promise<boolean> {
  const { rows } = await sql<{ ok: boolean }>`
    SELECT ludy_kernel.member_has_permission(${ctx.orgId}::uuid, ${userId}::uuid, 'vy.use') AS ok`.execute(ctx.trx);
  return rows[0]?.ok === true;
}

async function resolveMemberEntityScope(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  userId: string,
): Promise<{ exists: boolean; role: MemberRole | null; wholeOrg: boolean; entityIds: ReadonlySet<string> }> {
  const member = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('role')
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  if (!member) {
    return { exists: false, role: null, wholeOrg: false, entityIds: new Set() };
  }
  if (member.role === 'owner' || member.role === 'admin') {
    return { exists: true, role: member.role, wholeOrg: true, entityIds: new Set() };
  }
  const assignments = await ctx.trx
    .selectFrom('ludy_kernel.role_assignment')
    .select('legal_entity_id')
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', userId)
    .execute();
  const scopedIds = assignments
    .map((a) => a.legal_entity_id)
    .filter((id): id is string => id !== null);
  if (scopedIds.length === 0 || assignments.some((a) => a.legal_entity_id === null)) {
    return { exists: true, role: member.role, wholeOrg: true, entityIds: new Set() };
  }
  return {
    exists: true,
    role: member.role,
    wholeOrg: false,
    entityIds: new Set(scopedIds.map((id) => id.toLowerCase())),
  };
}

function entityCoveredByScope(
  scope: { wholeOrg: boolean; entityIds: ReadonlySet<string> },
  legalEntityId: string | null,
): boolean {
  if (scope.wholeOrg) return true;
  if (legalEntityId === null) return false;
  return scope.entityIds.has(legalEntityId.toLowerCase());
}

async function orgKillSwitchActive(ctx: Pick<CommandContext, 'trx' | 'orgId'>): Promise<boolean> {
  const { rows } = await sql<{ active: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM ludy_kernel.kill_switch
      WHERE org_id = ${ctx.orgId}::uuid
        AND released_at IS NULL
        AND scope = 'org'
    ) AS active`.execute(ctx.trx);
  return rows[0]?.active === true;
}

export interface VyRoutineRunRuntimeContext {
  modeBGrantId: string | null;
  globalAiKilled: boolean;
  killedModules: string[];
  hiredCoworkers: string[];
}

async function resolveRoutineRuntimeContext(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  options: {
    checkModeB: boolean;
    ownerRole: MemberRole | null;
    legalEntityId: string | null;
  },
): Promise<VyRoutineRunRuntimeContext> {
  const [{ rows: globalRows }, { rows: switchRows }, entitlements] = await Promise.all([
    sql<{ killed: boolean }>`SELECT ludy_kernel.global_kill_switch_on('ai') AS killed`.execute(ctx.trx),
    sql<{ scope: string; target: string }>`
      SELECT scope, target
        FROM ludy_kernel.kill_switch
       WHERE org_id = ${ctx.orgId}::uuid
         AND released_at IS NULL
         AND scope IN ('module', 'agent')`.execute(ctx.trx),
    ctx.trx
      .selectFrom('ludy_kernel.org_coworker_entitlement')
      .select(['coworker_key', 'status', 'billing_entitled', 'billing_disabled', 'external_grant_id'])
      .where('org_id', '=', ctx.orgId)
      .execute(),
  ]);

  const globalAiKilled = globalRows[0]?.killed === true;
  const killedModules = switchRows.filter((r) => r.scope === 'module').map((r) => r.target);
  const killedAgents = new Set(
    switchRows.filter((r) => r.scope === 'agent').map((r) => r.target.toLowerCase()),
  );
  const hiredCoworkers = entitlements
    .filter((e) => e.status === 'active' && e.billing_entitled && !e.billing_disabled)
    .map((e) => e.coworker_key);

  let modeBGrantId: string | null = null;
  if (
    options.checkModeB &&
    !globalAiKilled &&
    !killedModules.includes('kernel') &&
    options.legalEntityId === null &&
    (options.ownerRole === 'owner' || options.ownerRole === 'admin')
  ) {
    const gmEnt = entitlements.find((e) => e.coworker_key === 'gm');
    const gmActive =
      gmEnt !== undefined &&
      gmEnt.status === 'active' &&
      !gmEnt.billing_disabled &&
      gmEnt.external_grant_id !== null &&
      !killedAgents.has(gmEnt.external_grant_id.toLowerCase());
    if (gmActive && gmEnt.external_grant_id) {
      const { rows: targetRows } = await sql<{ grant_id: string }>`
        SELECT grant_id FROM ludy_kernel.mcp_wake_company_targets(${ctx.orgId}::uuid, 20)`.execute(ctx.trx);
      const targets = targetRows.map((r) => r.grant_id);
      if (targets.includes(gmEnt.external_grant_id)) {
        modeBGrantId = gmEnt.external_grant_id;
      }
    }
  }

  return {
    modeBGrantId,
    globalAiKilled,
    killedModules,
    hiredCoworkers,
  };
}

function rethrowRoutineOwnerDisabled(error: unknown): never {
  const pg = error as { code?: string; message?: string };
  if (pg?.code === '42501' && pg.message?.includes('ROUTINE_OWNER_DISABLED')) {
    throw new DomainError('ROUTINE_OWNER_INELIGIBLE', 409, 'Tài khoản người phụ trách đã bị vô hiệu hóa', {
      haltReason: 'owner_lost_vy_use',
    });
  }
  throw error;
}

async function assertOwnerEligibleForRoutine(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'actor'>,
  ownerUserId: string | null,
  legalEntityId: string | null,
): Promise<{ eligible: true } | { eligible: false; haltReason: VyRoutineHaltReason; message: string }> {
  if (!ownerUserId) {
    return {
      eligible: false,
      haltReason: 'owner_removed',
      message: 'Lịch chạy chưa có người phụ trách hợp lệ; hãy chỉ định lại người phụ trách trước khi bật',
    };
  }
  const scope = await resolveMemberEntityScope(ctx, ownerUserId);
  if (!scope.exists) {
    return {
      eligible: false,
      haltReason: 'owner_removed',
      message: 'Người phụ trách lịch chạy không còn trong tổ chức',
    };
  }
  if (scope.role === 'viewer') {
    return {
      eligible: false,
      haltReason: 'owner_role_downgraded',
      message: 'Thành viên chỉ xem (viewer) không thể phụ trách lịch chạy Vy',
    };
  }
  if (!(await memberHasVyUse(ctx, ownerUserId))) {
    return {
      eligible: false,
      haltReason: 'owner_lost_vy_use',
      message: 'Người phụ trách không còn quyền sử dụng Vy',
    };
  }
  if (ctx.actor.type === 'system') {
    const { rows: activeRows } = await sql<{ active: boolean }>`
      SELECT ludy_kernel.member_vy_member_active(${ctx.orgId}::uuid, ${ownerUserId}::uuid) AS active`.execute(ctx.trx);
    if (activeRows[0]?.active !== true) {
      return {
        eligible: false,
        haltReason: 'owner_lost_vy_use',
        message: 'Tài khoản người phụ trách đã bị vô hiệu hóa hoặc không còn hoạt động',
      };
    }
  }
  if (!entityCoveredByScope(scope, legalEntityId)) {
    return {
      eligible: false,
      haltReason: 'owner_entity_scope_changed',
      message: 'Phạm vi pháp nhân của người phụ trách không còn khớp với lịch chạy',
    };
  }
  return { eligible: true };
}

/**
 * Member lifecycle hook called synchronously inside membership, role, and permission change transactions
 * (`kernel.member.change_role`, `kernel.member.role.assign`, `kernel.member.role.revoke`, `kernel.member.permission.set`).
 * Halts active/paused Vy routines owned by `userId` when their authority no longer covers the routine.
 */
export async function haltMemberVyRoutines(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  userId: string,
  reason: VyRoutineHaltReason,
  options: { onlyIneligible?: boolean } = {},
): Promise<number> {
  const routines = await ctx.trx
    .selectFrom('ludy_kernel.vy_routine')
    .select(['id', 'legal_entity_id'])
    .where('org_id', '=', ctx.orgId)
    .where('owner_user_id', '=', userId)
    .where('status', 'in', ['active', 'paused'])
    .forUpdate()
    .execute();
  if (routines.length === 0) return 0;

  let toHalt: Array<{ id: string; reason: VyRoutineHaltReason }> = [];
  if (options.onlyIneligible) {
    const scope = await resolveMemberEntityScope(ctx, userId);
    const vyUse = scope.exists ? await memberHasVyUse(ctx, userId) : false;
    for (const r of routines) {
      if (!scope.exists) {
        toHalt.push({ id: r.id, reason: 'owner_removed' });
      } else if (scope.role === 'viewer') {
        toHalt.push({ id: r.id, reason: 'owner_role_downgraded' });
      } else if (!vyUse) {
        toHalt.push({ id: r.id, reason: 'owner_lost_vy_use' });
      } else if (!entityCoveredByScope(scope, r.legal_entity_id)) {
        toHalt.push({ id: r.id, reason: 'owner_entity_scope_changed' });
      }
    }
  } else {
    toHalt = routines.map((r) => ({ id: r.id, reason }));
  }

  if (toHalt.length === 0) return 0;
  for (const item of toHalt) {
    await ctx.trx
      .updateTable('ludy_kernel.vy_routine')
      .set({
        status: 'halted_permission',
        halt_reason: item.reason,
        next_run_at: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', item.id)
      .execute();
    await ctx.trx
      .updateTable('ludy_kernel.vy_routine_run')
      .set({
        status: 'halted',
        error_code: item.reason.toUpperCase(),
        lease_expires_at: null,
        finished_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('routine_id', '=', item.id)
      .where('status', 'in', ['queued', 'running'])
      .execute();
  }
  return toHalt.length;
}

function mapMcpGuardError(error: unknown): never {
  const pg = error as { code?: string; message?: string };
  if (pg?.code === '54000' || pg?.code === 'P0001' || pg?.code === '42501') {
    switch (pg.message) {
      case 'VY_ROUTINE_STEP_CAP':
      case 'VY_ROUTINE_MCP_STEP_CAP':
        throw new DomainError('RATE_LIMITED', 429, 'Lượt chạy đã đạt tối đa 12 bước ghi nhận qua MCP');
      case 'VY_ROUTINE_PROPOSAL_CAP':
      case 'VY_ROUTINE_MCP_PROPOSAL_CAP':
        throw new DomainError('RATE_LIMITED', 429, 'Lượt chạy đã đạt giới hạn số đề xuất cho phép');
      case 'VY_ROUTINE_MCP_WAKE_EXPIRED':
        throw new DomainError('CONFLICT', 409, 'Đã quá thời hạn xử lý wake của lượt chạy định kỳ');
      case 'VY_ROUTINE_MCP_RUN_NOT_ACTIVE':
        throw new DomainError('CONFLICT', 409, 'Lượt chạy định kỳ không còn đang hoạt động dưới quyền MCP');
      case 'VY_ROUTINE_MCP_PROPOSAL_NOT_OWNED':
        throw new DomainError('FORBIDDEN', 403, 'Chỉ được liên kết đề xuất đang chờ duyệt do chính kết nối MCP này tạo');
      case 'VY_ROUTINE_MCP_FORBIDDEN':
      case 'VY_ROUTINE_MCP_LEGACY_SUBJECT_FORBIDDEN':
      case 'AGENT_FORBIDDEN':
        throw new DomainError('FORBIDDEN', 403, 'Kết nối MCP không được phép thực hiện thao tác này');
    }
  }
  throw error;
}

// ---------------------------------------------------------------------------
// 1. User Routine Lifecycle Commands
// ---------------------------------------------------------------------------

export const vyRoutineCreate = defineCommand({
  name: 'kernel.vy.routine.create',
  input: zVyRoutineCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDIT_ROLES,
  handler: async (ctx, input): Promise<VyRoutineView> => {
    const userId = requireUser(ctx);
    if (!(await callerMayUseVy(ctx))) {
      throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    }
    const schedule = validateRoutineSchedule(input.scheduleKind, input.scheduleCron ?? null, input.timezone);
    if (!schedule.ok) {
      throw new DomainError('VALIDATION', 422, schedule.message);
    }
    const legalEntityId = input.legalEntityId ?? null;
    const scope = await callerEntityScope(ctx);
    const hasWholeOrg = scope.includes('*');
    if (legalEntityId === null) {
      if (!hasWholeOrg) {
        throw new DomainError('FORBIDDEN', 403, 'Bạn chỉ có thể tạo lịch chạy trong phạm vi pháp nhân được phân quyền');
      }
    } else {
      if (!hasWholeOrg && !scope.some((id) => id.toLowerCase() === legalEntityId.toLowerCase())) {
        throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền tạo lịch chạy cho pháp nhân này');
      }
      const entity = await ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', legalEntityId)
        .executeTakeFirst();
      if (!entity) {
        throw new DomainError('LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân');
      }
    }

    await acquireAdvisoryXactLock(ctx.trx, advisoryLockKey('vy_routine_create', ctx.orgId));
    const { rows: countRows } = await sql<{ n: string }>`
      SELECT count(*)::text AS n
        FROM ludy_kernel.vy_routine
       WHERE org_id = ${ctx.orgId}::uuid
         AND status <> 'archived'`.execute(ctx.trx);
    if (Number(countRows[0]?.n ?? 0) >= VY_ROUTINE_MAX_PER_ORG) {
      throw new DomainError('LIMIT_REACHED', 422, `Mỗi tổ chức chỉ tạo tối đa ${VY_ROUTINE_MAX_PER_ORG} lịch chạy định kỳ`);
    }

    const status: VyRoutineStatus = input.startPaused ? 'paused' : 'active';
    const nextRunAt =
      status === 'active'
        ? computeNextRoutineRunAt(input.scheduleKind, schedule.normalizedCron, input.timezone, ctx.now)
        : null;

    let inserted: RawRoutineRow;
    try {
      inserted = await ctx.trx
        .insertInto('ludy_kernel.vy_routine')
        .values({
          org_id: ctx.orgId,
          owner_user_id: userId,
          legal_entity_id: legalEntityId,
          name: input.name,
          description: input.description,
          instruction: input.instruction,
          starter_kind: input.starterKind ?? null,
          schedule_kind: input.scheduleKind,
          schedule_cron: schedule.normalizedCron,
          timezone: input.timezone,
          coworker_plan: JSON.stringify(input.coworkerPlan),
          unhired_policy: input.unhiredPolicy,
          max_proposals_per_run: input.maxProposalsPerRun,
          status,
          halt_reason: null,
          next_run_at: nextRunAt,
          created_by: userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (error: unknown) {
      const pg = error as { code?: string; message?: string };
      if (pg.code === '54000' && pg.message?.includes('VY_ROUTINE_ORG_CAP')) {
        throw new DomainError('LIMIT_REACHED', 422, `Mỗi tổ chức chỉ tạo tối đa ${VY_ROUTINE_MAX_PER_ORG} lịch chạy định kỳ`);
      }
      rethrowRoutineOwnerDisabled(error);
    }

    ctx.audit({
      routine_id: inserted.id,
      starter_kind: inserted.starter_kind,
      schedule_kind: inserted.schedule_kind,
      status: inserted.status,
      legal_entity_id: inserted.legal_entity_id,
    });
    return toRoutineView(inserted);
  },
});

export const vyRoutineUpdate = defineCommand({
  name: 'kernel.vy.routine.update',
  input: zVyRoutineUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDIT_ROLES,
  target: (input) => ({ type: 'kernel.vy_routine', id: input.routineId }),
  handler: async (ctx, input): Promise<VyRoutineView> => {
    requireUser(ctx);
    if (!(await callerMayUseVy(ctx))) {
      throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.routineId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy lịch chạy định kỳ');
    }
    if (existing.status === 'archived') {
      throw new DomainError('ROUTINE_ARCHIVED', 409, 'Lịch chạy đã lưu trữ không thể chỉnh sửa');
    }

    const nextScheduleKind = input.scheduleKind ?? existing.schedule_kind;
    const nextScheduleCron =
      input.scheduleCron !== undefined
        ? input.scheduleCron
        : nextScheduleKind === 'manual'
          ? null
          : existing.schedule_cron;
    const nextTimezone = input.timezone ?? existing.timezone;
    const schedule = validateRoutineSchedule(nextScheduleKind, nextScheduleCron, nextTimezone);
    if (!schedule.ok) {
      throw new DomainError('VALIDATION', 422, schedule.message);
    }

    const nextRunAt =
      existing.status === 'active'
        ? computeNextRoutineRunAt(nextScheduleKind, schedule.normalizedCron, nextTimezone, ctx.now)
        : null;

    const updated = await ctx.trx
      .updateTable('ludy_kernel.vy_routine')
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.instruction !== undefined ? { instruction: input.instruction } : {}),
        schedule_kind: nextScheduleKind,
        schedule_cron: schedule.normalizedCron,
        timezone: nextTimezone,
        ...(input.coworkerPlan !== undefined ? { coworker_plan: JSON.stringify(input.coworkerPlan) } : {}),
        ...(input.unhiredPolicy !== undefined ? { unhired_policy: input.unhiredPolicy } : {}),
        ...(input.maxProposalsPerRun !== undefined ? { max_proposals_per_run: input.maxProposalsPerRun } : {}),
        next_run_at: nextRunAt,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({ routine_id: updated.id, schedule_kind: updated.schedule_kind });
    return toRoutineView(updated);
  },
});

export const vyRoutineEnable = defineCommand({
  name: 'kernel.vy.routine.enable',
  input: zVyRoutineEnableInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDIT_ROLES,
  target: (input) => ({ type: 'kernel.vy_routine', id: input.routineId }),
  handler: async (ctx, input): Promise<VyRoutineView> => {
    const userId = requireUser(ctx);
    if (!(await callerMayUseVy(ctx))) {
      throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.routineId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy lịch chạy định kỳ');
    }
    if (existing.status === 'archived') {
      throw new DomainError('ROUTINE_ARCHIVED', 409, 'Lịch chạy đã lưu trữ không thể bật lại');
    }

    let targetOwnerId = existing.owner_user_id;
    if (input.ownerUserId !== undefined) {
      if (ctx.role !== 'owner' && ctx.role !== 'admin' && input.ownerUserId !== userId) {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên mới có thể chuyển giao người phụ trách lịch chạy');
      }
      targetOwnerId = input.ownerUserId;
    } else if (targetOwnerId === null && (ctx.role === 'owner' || ctx.role === 'admin')) {
      targetOwnerId = userId;
    }

    const eligibility = await assertOwnerEligibleForRoutine(ctx, targetOwnerId, existing.legal_entity_id);
    if (!eligibility.eligible) {
      throw new DomainError('ROUTINE_OWNER_INELIGIBLE', 409, eligibility.message, {
        haltReason: eligibility.haltReason,
      });
    }
    if (await orgKillSwitchActive(ctx)) {
      throw new DomainError('KILL_SWITCH_ACTIVE', 422, 'Công tắc dừng AI toàn tổ chức đang bật; hãy tắt trước khi bật lịch chạy');
    }

    const nextRunAt = computeNextRoutineRunAt(
      existing.schedule_kind,
      existing.schedule_cron,
      existing.timezone,
      ctx.now,
    );

    let updated: RawRoutineRow;
    try {
      updated = await ctx.trx
        .updateTable('ludy_kernel.vy_routine')
        .set({
          owner_user_id: targetOwnerId,
          status: 'active',
          halt_reason: null,
          next_run_at: nextRunAt,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (error: unknown) {
      rethrowRoutineOwnerDisabled(error);
    }

    ctx.audit({ routine_id: updated.id, owner_user_id: updated.owner_user_id, status: updated.status });
    return toRoutineView(updated);
  },
});

export const vyRoutinePause = defineCommand({
  name: 'kernel.vy.routine.pause',
  input: zVyRoutineIdInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDIT_ROLES,
  target: (input) => ({ type: 'kernel.vy_routine', id: input.routineId }),
  handler: async (ctx, input): Promise<VyRoutineView> => {
    requireUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.routineId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy lịch chạy định kỳ');
    }
    if (existing.status === 'archived') {
      throw new DomainError('ROUTINE_ARCHIVED', 409, 'Lịch chạy đã lưu trữ');
    }
    const updated = await ctx.trx
      .updateTable('ludy_kernel.vy_routine')
      .set({
        status: 'paused',
        halt_reason: null,
        next_run_at: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({ routine_id: updated.id, status: updated.status });
    return toRoutineView(updated);
  },
});

export const vyRoutineArchive = defineCommand({
  name: 'kernel.vy.routine.archive',
  input: zVyRoutineIdInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDIT_ROLES,
  target: (input) => ({ type: 'kernel.vy_routine', id: input.routineId }),
  handler: async (ctx, input): Promise<VyRoutineView> => {
    requireUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.routineId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy lịch chạy định kỳ');
    }
    const updated = await ctx.trx
      .updateTable('ludy_kernel.vy_routine')
      .set({
        status: 'archived',
        next_run_at: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    await ctx.trx
      .updateTable('ludy_kernel.vy_routine_run')
      .set({
        status: 'halted',
        error_code: 'ROUTINE_ARCHIVED',
        lease_expires_at: null,
        finished_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('routine_id', '=', existing.id)
      .where('status', 'in', ['queued', 'running'])
      .execute();

    ctx.audit({ routine_id: updated.id, status: updated.status });
    return toRoutineView(updated);
  },
});

export const vyRoutineRunNow = defineCommand({
  name: 'kernel.vy.routine.run_now',
  input: zVyRoutineRunNowInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDIT_ROLES,
  target: (input) => ({ type: 'kernel.vy_routine', id: input.routineId }),
  handler: async (ctx, input): Promise<VyRoutineRunView> => {
    const userId = requireUser(ctx);
    if (!(await callerMayUseVy(ctx))) {
      throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
    }
    const routine = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.routineId)
      .forUpdate()
      .executeTakeFirst();
    if (!routine) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy lịch chạy định kỳ');
    }
    const hrPrivate = parseCoworkerPlan(routine.coworker_plan).some((step) => step.domainRead === 'hr_operations_pulse');
    if (hrPrivate && routine.owner_user_id !== null && routine.owner_user_id.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ người phụ trách lịch chạy mới có thể chạy thủ công lịch chạy nhân sự riêng tư này',
      );
    }
    if (routine.status === 'archived') {
      throw new DomainError('ROUTINE_ARCHIVED', 409, 'Lịch chạy đã lưu trữ không thể chạy thủ công');
    }
    if (routine.status === 'halted_permission' || routine.status === 'halted_kill_switch') {
      throw new DomainError('ROUTINE_HALTED', 409, 'Lịch chạy đang tạm dừng do quyền hạn hoặc công tắc dừng AI; hãy kiểm tra và bật lại');
    }
    const eligibility = await assertOwnerEligibleForRoutine(ctx, routine.owner_user_id, routine.legal_entity_id);
    if (!eligibility.eligible) {
      throw new DomainError('ROUTINE_OWNER_INELIGIBLE', 409, eligibility.message, {
        haltReason: eligibility.haltReason,
      });
    }
    if (await orgKillSwitchActive(ctx)) {
      throw new DomainError('KILL_SWITCH_ACTIVE', 422, 'Công tắc dừng AI toàn tổ chức đang bật');
    }

    const triggerKind: VyRoutineRunTriggerKind = input.dryRun ? 'manual_test' : 'manual_run';
    let inserted: RawRoutineRunRow;
    try {
      inserted = await ctx.trx
        .insertInto('ludy_kernel.vy_routine_run')
        .values({
          org_id: ctx.orgId,
          routine_id: routine.id,
          owner_user_id: routine.owner_user_id,
          trigger_kind: triggerKind,
          triggered_by_user_id: userId,
          scheduled_for: ctx.now,
          execution_mode: 'open_core_deterministic',
          execution_owner: 'worker',
          source_scope: hrPrivate ? 'member_private' : 'org',
          private_read: hrPrivate,
          status: 'queued',
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (error: unknown) {
      rethrowRoutineOwnerDisabled(error);
    }

    ctx.audit({ routine_id: routine.id, run_id: inserted.id, trigger_kind: triggerKind });
    return toRoutineRunView(inserted, routine.name);
  },
});

// ---------------------------------------------------------------------------
// 2. System / Worker Commands
// ---------------------------------------------------------------------------

export const vyRoutineClaimTick = defineCommand({
  name: 'kernel.vy.routine.claim_tick',
  input: z.strictObject({
    routineId: zId,
    modeBEligible: z.boolean().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.vy_routine', id: input.routineId }),
  handler: async (
    ctx,
    input,
  ): Promise<
    | { claimed: true; routine: VyRoutineView; routineRun: VyRoutineRunView; runtimeContext: VyRoutineRunRuntimeContext }
    | { claimed: false; reason: string; haltReason?: VyRoutineHaltReason }
  > => {
    requireSystem(ctx);
    const routine = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.routineId)
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();
    if (!routine) return { claimed: false, reason: 'locked_or_missing' };
    if (routine.status !== 'active' || routine.next_run_at === null || routine.next_run_at > ctx.now) {
      return { claimed: false, reason: 'not_due' };
    }

    const ownerScope = routine.owner_user_id
      ? await resolveMemberEntityScope(ctx, routine.owner_user_id)
      : { exists: false, role: null as MemberRole | null, wholeOrg: false, entityIds: new Set<string>() };
    const eligibility = await assertOwnerEligibleForRoutine(ctx, routine.owner_user_id, routine.legal_entity_id);
    if (!eligibility.eligible) {
      await ctx.trx
        .updateTable('ludy_kernel.vy_routine')
        .set({
          status: 'halted_permission',
          halt_reason: eligibility.haltReason,
          next_run_at: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', routine.id)
        .execute();
      ctx.audit({ routine_id: routine.id, halted: true, halt_reason: eligibility.haltReason });
      return { claimed: false, reason: 'halted_permission', haltReason: eligibility.haltReason };
    }

    if (await orgKillSwitchActive(ctx)) {
      await ctx.trx
        .updateTable('ludy_kernel.vy_routine')
        .set({
          status: 'halted_kill_switch',
          halt_reason: 'kill_switch',
          next_run_at: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', routine.id)
        .execute();
      ctx.audit({ routine_id: routine.id, halted: true, halt_reason: 'kill_switch' });
      return { claimed: false, reason: 'halted_kill_switch', haltReason: 'kill_switch' };
    }

    await acquireAdvisoryXactLock(ctx.trx, advisoryLockKey('vy_routine_run_slot', ctx.orgId));
    const { rows: runningRows } = await sql<{ n: string }>`
      SELECT count(*)::text AS n
        FROM ludy_kernel.vy_routine_run
       WHERE org_id = ${ctx.orgId}::uuid
         AND status = 'running'`.execute(ctx.trx);
    if (Number(runningRows[0]?.n ?? 0) >= MAX_CONCURRENT_RUNS_PER_ORG) {
      return { claimed: false, reason: 'org_concurrency_cap' };
    }

    const runtimeContext = await resolveRoutineRuntimeContext(ctx, {
      checkModeB: input.modeBEligible === true,
      ownerRole: ownerScope.role,
      legalEntityId: routine.legal_entity_id,
    });

    const scheduledFor = routine.next_run_at;
    const afterBase = scheduledFor > ctx.now ? scheduledFor : ctx.now;
    const nextRunAt = computeNextRoutineRunAt(
      routine.schedule_kind,
      routine.schedule_cron,
      routine.timezone,
      afterBase,
    );

    const hrPrivate = parseCoworkerPlan(routine.coworker_plan).some((step) => step.domainRead === 'hr_operations_pulse');
    const modeB = runtimeContext.modeBGrantId !== null && !hrPrivate;
    await sql`SAVEPOINT vy_routine_claim_slot`.execute(ctx.trx);
    let run: RawRoutineRunRow;
    try {
      run = await ctx.trx
        .insertInto('ludy_kernel.vy_routine_run')
        .values({
          org_id: ctx.orgId,
          routine_id: routine.id,
          owner_user_id: routine.owner_user_id,
          trigger_kind: 'scheduled',
          triggered_by_user_id: null,
          scheduled_for: scheduledFor,
          execution_mode: modeB ? 'dos_claw_wake' : 'open_core_deterministic',
          execution_owner: modeB ? 'external_mcp' : 'worker',
          external_grant_id: modeB ? runtimeContext.modeBGrantId : null,
          source_scope: hrPrivate ? 'member_private' : 'org',
          private_read: hrPrivate,
          status: 'running',
          attempt_count: 1,
          started_at: ctx.now,
          lease_expires_at: modeB ? null : new Date(ctx.now.getTime() + WORKER_LEASE_MS),
          wake_deadline_at: modeB ? new Date(ctx.now.getTime() + MCP_WAKE_DEADLINE_MS) : null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await sql`RELEASE SAVEPOINT vy_routine_claim_slot`.execute(ctx.trx);
    } catch (error: unknown) {
      const pg = error as { code?: string; constraint?: string };
      if (pg.code === '23505' && pg.constraint === 'vy_routine_run_schedule_slot_uq') {
        await sql`ROLLBACK TO SAVEPOINT vy_routine_claim_slot`.execute(ctx.trx);
        await sql`RELEASE SAVEPOINT vy_routine_claim_slot`.execute(ctx.trx);
        await ctx.trx
          .updateTable('ludy_kernel.vy_routine')
          .set({ next_run_at: nextRunAt, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', routine.id)
          .execute();
        return { claimed: false, reason: 'duplicate_slot' };
      }
      throw error;
    }

    const updatedRoutine = await ctx.trx
      .updateTable('ludy_kernel.vy_routine')
      .set({ next_run_at: nextRunAt, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', routine.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      routine_id: routine.id,
      run_id: run.id,
      execution_mode: run.execution_mode,
      execution_owner: run.execution_owner,
    });
    return {
      claimed: true,
      routine: toRoutineView(updatedRoutine),
      routineRun: toRoutineRunView(run, updatedRoutine.name),
      runtimeContext,
    };
  },
});

export const vyRoutineReclaimStale = defineCommand({
  name: 'kernel.vy.routine.reclaim_stale',
  input: z.strictObject({
    runId: zId,
    forceFallbackFromMcp: z.boolean().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.vy_routine_run', id: input.runId }),
  handler: async (
    ctx,
    input,
  ): Promise<
    | { action: 'skip'; reason: string }
    | { action: 'failed_max_attempts'; routine: VyRoutineView; routineRun: VyRoutineRunView }
    | { action: 'halted'; routine: VyRoutineView; routineRun: VyRoutineRunView }
    | {
        action: 'execute_worker';
        fallbackFromMcp: boolean;
        routine: VyRoutineView;
        routineRun: VyRoutineRunView;
        runtimeContext: VyRoutineRunRuntimeContext;
      }
  > => {
    requireSystem(ctx);
    // Always lock parent vy_routine before child vy_routine_run to avoid AB-BA deadlocks with halt/archive/claim.
    const runLookup = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run')
      .select(['id', 'routine_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!runLookup || (runLookup.status !== 'queued' && runLookup.status !== 'running')) {
      return { action: 'skip', reason: 'not_active' };
    }

    // Acquire canonical per-run vy_activity advisory lock BEFORE locking vy_routine and vy_routine_run
    // so lock order matches vy_routine_run_settle_proposal and appendVyActivityStep() without AB-BA deadlocks.
    await acquireAdvisoryXactLock(
      ctx.trx,
      advisoryLockKey('ludy.vy_activity', ctx.orgId.toLowerCase(), 'routine_run', input.runId.toLowerCase()),
    );

    const routine = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', runLookup.routine_id)
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();
    if (!routine) {
      return { action: 'skip', reason: 'routine_locked_or_missing' };
    }

    const run = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();
    if (!run || (run.status !== 'queued' && run.status !== 'running')) {
      return { action: 'skip', reason: 'not_active' };
    }

    // Re-check owner & kill-switch before reclaiming or starting any queued run.
    const eligibility = await assertOwnerEligibleForRoutine(ctx, routine.owner_user_id, routine.legal_entity_id);
    if (!eligibility.eligible || (await orgKillSwitchActive(ctx))) {
      const haltStatus: VyRoutineStatus = !eligibility.eligible ? 'halted_permission' : 'halted_kill_switch';
      const haltReason: VyRoutineHaltReason = !eligibility.eligible ? eligibility.haltReason : 'kill_switch';
      const updatedRoutine = await ctx.trx
        .updateTable('ludy_kernel.vy_routine')
        .set({
          status: haltStatus,
          halt_reason: haltReason,
          next_run_at: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', routine.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      const haltedRun = await ctx.trx
        .updateTable('ludy_kernel.vy_routine_run')
        .set({
          status: 'halted',
          error_code: haltReason.toUpperCase(),
          lease_expires_at: null,
          finished_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', run.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      ctx.audit({ routine_id: routine.id, run_id: run.id, halted: true, halt_reason: haltReason });
      return { action: 'halted', routine: toRoutineView(updatedRoutine), routineRun: toRoutineRunView(haltedRun, routine.name) };
    }

    // Case 1: Freshly queued manual_run / manual_test row or busy-deferred retry -> lease for worker (respecting backoff & org concurrency cap).
    if (run.status === 'queued' && run.execution_owner === 'worker') {
      if (run.lease_expires_at !== null && toTimestampMs(run.lease_expires_at) > ctx.now.getTime()) {
        return { action: 'skip', reason: 'backoff_not_elapsed' };
      }
      if (run.attempt_count >= MAX_WORKER_ATTEMPTS) {
        const failedRun = await ctx.trx
          .updateTable('ludy_kernel.vy_routine_run')
          .set({
            status: 'failed',
            error_code: run.error_code ?? 'WORKER_LEASE_EXPIRED',
            lease_expires_at: null,
            finished_at: ctx.now,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', run.id)
          .returningAll()
          .executeTakeFirstOrThrow();
        await ctx.trx
          .updateTable('ludy_kernel.vy_routine')
          .set({
            last_run_at: ctx.now,
            last_run_status: 'failed',
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', routine.id)
          .execute();
        ctx.audit({
          routine_id: routine.id,
          run_id: run.id,
          action: 'failed_max_attempts',
        });
        return {
          action: 'failed_max_attempts',
          routine: toRoutineView(routine),
          routineRun: toRoutineRunView(failedRun, routine.name),
        };
      }

      await acquireAdvisoryXactLock(ctx.trx, advisoryLockKey('vy_routine_run_slot', ctx.orgId));
      const { rows: runningRows } = await sql<{ n: string }>`
        SELECT count(*)::text AS n
          FROM ludy_kernel.vy_routine_run
         WHERE org_id = ${ctx.orgId}::uuid
           AND status = 'running'`.execute(ctx.trx);
      if (Number(runningRows[0]?.n ?? 0) >= MAX_CONCURRENT_RUNS_PER_ORG) {
        return { action: 'skip', reason: 'org_concurrency_cap' };
      }

      const leased = await ctx.trx
        .updateTable('ludy_kernel.vy_routine_run')
        .set({
          status: 'running',
          attempt_count: run.attempt_count + 1,
          started_at: run.started_at ?? ctx.now,
          lease_expires_at: new Date(ctx.now.getTime() + WORKER_LEASE_MS),
          error_code: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', run.id)
        .where('status', '=', 'queued')
        .returningAll()
        .executeTakeFirst();
      if (!leased) return { action: 'skip', reason: 'race' };
      const runtimeContext = await resolveRoutineRuntimeContext(ctx, {
        checkModeB: false,
        ownerRole: null,
        legalEntityId: routine.legal_entity_id,
      });
      ctx.audit({ routine_id: routine.id, run_id: run.id, action: 'lease_queued' });
      return {
        action: 'execute_worker',
        fallbackFromMcp: false,
        routine: toRoutineView(routine),
        routineRun: toRoutineRunView(leased, routine.name),
        runtimeContext,
      };
    }

    // Case 2: Mode B external_mcp run passed wake_deadline_at (or wake enqueue failed) -> atomic CAS ownership transfer to worker.
    if (run.execution_owner === 'external_mcp') {
      if (!input.forceFallbackFromMcp && (run.wake_deadline_at === null || run.wake_deadline_at > ctx.now)) {
        return { action: 'skip', reason: 'wake_deadline_not_reached' };
      }
      const transferred = await ctx.trx
        .updateTable('ludy_kernel.vy_routine_run')
        .set({
          execution_owner: 'worker',
          execution_mode: 'open_core_deterministic',
          external_grant_id: null,
          wake_deadline_at: null,
          lease_expires_at: new Date(ctx.now.getTime() + WORKER_LEASE_MS),
          attempt_count: run.attempt_count + 1,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', run.id)
        .where('status', '=', 'running')
        .where('execution_owner', '=', 'external_mcp')
        .returningAll()
        .executeTakeFirst();
      if (!transferred) return { action: 'skip', reason: 'cas_lost' };

      const runtimeContext = await resolveRoutineRuntimeContext(ctx, {
        checkModeB: false,
        ownerRole: null,
        legalEntityId: routine.legal_entity_id,
      });
      await appendVyActivityStep(ctx.trx, {
        orgId: ctx.orgId,
        subjectType: 'routine_run',
        subjectId: run.id,
        kind: 'checkpoint',
        status: 'done',
        coworkerKey: 'gm',
        actorType: 'system',
        actorId: null,
        summary: 'Chuyển sang chế độ xử lý dự phòng trên hệ thống do không nhận được phản hồi MCP',
        detail: { reason: input.forceFallbackFromMcp ? 'wake_enqueue_failed' : 'wake_deadline_expired' },
      });
      ctx.audit({ routine_id: routine.id, run_id: run.id, action: 'cas_mcp_to_worker' });
      return {
        action: 'execute_worker',
        fallbackFromMcp: true,
        routine: toRoutineView(routine),
        routineRun: toRoutineRunView(transferred, routine.name),
        runtimeContext,
      };
    }

    // Case 3: Stale worker lease -> fail after MAX_WORKER_ATTEMPTS or extend lease.
    const leaseExpired =
      (run.lease_expires_at !== null && run.lease_expires_at <= ctx.now) ||
      (run.lease_expires_at === null && run.started_at !== null && run.started_at.getTime() <= ctx.now.getTime() - 35 * 60_000);
    if (!leaseExpired) {
      return { action: 'skip', reason: 'lease_still_valid' };
    }

    if (run.attempt_count >= MAX_WORKER_ATTEMPTS) {
      const failedRun = await ctx.trx
        .updateTable('ludy_kernel.vy_routine_run')
        .set({
          status: 'failed',
          error_code: 'WORKER_LEASE_EXPIRED',
          lease_expires_at: null,
          finished_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', run.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await ctx.trx
        .updateTable('ludy_kernel.vy_routine')
        .set({
          last_run_at: ctx.now,
          last_run_status: 'failed',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', routine.id)
        .execute();
      ctx.audit({ routine_id: routine.id, run_id: run.id, action: 'failed_max_attempts' });
      return {
        action: 'failed_max_attempts',
        routine: toRoutineView(routine),
        routineRun: toRoutineRunView(failedRun, routine.name),
      };
    }

    const reclaimed = await ctx.trx
      .updateTable('ludy_kernel.vy_routine_run')
      .set({
        attempt_count: run.attempt_count + 1,
        lease_expires_at: new Date(ctx.now.getTime() + WORKER_LEASE_MS),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', run.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    const runtimeContext = await resolveRoutineRuntimeContext(ctx, {
      checkModeB: false,
      ownerRole: null,
      legalEntityId: routine.legal_entity_id,
    });
    ctx.audit({ routine_id: routine.id, run_id: run.id, action: 'reclaim_worker_lease', attempt: reclaimed.attempt_count });
    return {
      action: 'execute_worker',
      fallbackFromMcp: false,
      routine: toRoutineView(routine),
      routineRun: toRoutineRunView(reclaimed, routine.name),
      runtimeContext,
    };
  },
});

export type VyRoutineDeferBusyResult =
  | { action: 'skip'; reason: string }
  | { action: 'requeued'; retryAt: string; run: VyRoutineRunView }
  | { action: 'failed'; reason: 'busy_window_expired'; run: VyRoutineRunView };

export const vyRoutineDeferBusy = defineCommand({
  name: 'kernel.vy.routine.defer_busy',
  input: z.strictObject({
    runId: zId,
    expectedAttemptCount: z.number().int().min(1).max(20),
    expectedLeaseExpiresAt: z.iso.datetime({ offset: true }),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.vy_routine_run', id: input.runId }),
  handler: async (ctx, input): Promise<VyRoutineDeferBusyResult> => {
    requireSystem(ctx);
    const expectedLeaseMs = new Date(input.expectedLeaseExpiresAt).getTime();
    if (!Number.isFinite(expectedLeaseMs)) {
      return { action: 'skip', reason: 'lease_mismatch' };
    }

    const lookup = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run')
      .select(['id', 'routine_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!lookup) {
      return { action: 'skip', reason: 'not_found' };
    }
    if (lookup.status !== 'running') {
      return { action: 'skip', reason: 'not_running' };
    }

    // Acquire canonical per-run vy_activity advisory lock BEFORE locking vy_routine and vy_routine_run
    // so lock order matches vyRoutineReclaimStale, vy_routine_run_settle_proposal, and appendVyActivityStep().
    await acquireAdvisoryXactLock(
      ctx.trx,
      advisoryLockKey('ludy.vy_activity', ctx.orgId.toLowerCase(), 'routine_run', input.runId.toLowerCase()),
    );

    const routine = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine')
      .select(['id', 'name', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', lookup.routine_id)
      .forUpdate()
      .executeTakeFirst();
    if (!routine) {
      return { action: 'skip', reason: 'not_found' };
    }
    if (
      routine.status === 'archived' ||
      routine.status === 'halted_permission' ||
      routine.status === 'halted_kill_switch'
    ) {
      return { action: 'skip', reason: 'routine_not_runnable' };
    }

    const run = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .forUpdate()
      .executeTakeFirst();
    if (!run) {
      return { action: 'skip', reason: 'not_found' };
    }
    if (run.status !== 'running') {
      return { action: 'skip', reason: 'not_running' };
    }
    if (run.execution_owner !== 'worker') {
      return { action: 'skip', reason: 'not_worker_owned' };
    }
    if (
      run.lease_expires_at === null ||
      run.attempt_count !== input.expectedAttemptCount ||
      toTimestampMs(run.lease_expires_at) !== expectedLeaseMs
    ) {
      return { action: 'skip', reason: 'lease_mismatch' };
    }
    if (toTimestampMs(run.lease_expires_at) <= ctx.now.getTime()) {
      return { action: 'skip', reason: 'lease_expired' };
    }

    const busyAnchorMs = run.started_at !== null ? toTimestampMs(run.started_at) : toTimestampMs(run.created_at);
    const elapsedMs = ctx.now.getTime() - busyAnchorMs;
    if (elapsedMs >= VY_ROUTINE_BUSY_MAX_WINDOW_MS) {
      const failedRun = await ctx.trx
        .updateTable('ludy_kernel.vy_routine_run')
        .set({
          status: 'failed',
          error_code: 'VY_RUN_BUSY',
          lease_expires_at: null,
          finished_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', run.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await ctx.trx
        .updateTable('ludy_kernel.vy_routine')
        .set({
          last_run_at: ctx.now,
          last_run_status: 'failed',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', routine.id)
        .execute();
      await appendVyActivityStep(ctx.trx, {
        orgId: ctx.orgId,
        subjectType: 'routine_run',
        subjectId: run.id,
        kind: 'failed',
        status: 'failed',
        coworkerKey: 'gm',
        actorType: 'system',
        actorId: null,
        summary: 'Lượt chạy định kỳ không thể bắt đầu do Vy bận quá thời gian chờ cho phép',
        detail: { error_code: 'vy_run_busy', elapsed_ms: elapsedMs },
      });
      ctx.audit({
        routine_id: routine.id,
        run_id: run.id,
        action: 'failed_busy_window_expired',
        attempt: run.attempt_count,
        elapsed_ms: elapsedMs,
      });
      return {
        action: 'failed',
        reason: 'busy_window_expired',
        run: toRoutineRunView(failedRun, routine.name),
      };
    }

    // Refund the unused execution attempt since no routine work ran before VY_RUN_BUSY,
    // preserving crash-recovery retries (MAX_WORKER_ATTEMPTS = 3) and keeping attempt_count
    // within CHECK (attempt_count BETWEEN 0 AND 20) across long busy windows.
    // Keep error_code NULL while queued so the UI does not show a destructive error badge during a healthy retry wait.
    const retryAt = new Date(ctx.now.getTime() + VY_ROUTINE_BUSY_BACKOFF_MS);
    const requeued = await ctx.trx
      .updateTable('ludy_kernel.vy_routine_run')
      .set({
        status: 'queued',
        attempt_count: Math.max(0, run.attempt_count - 1),
        lease_expires_at: retryAt,
        error_code: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', run.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      routine_id: routine.id,
      run_id: run.id,
      action: 'requeued_busy',
      attempt: run.attempt_count,
      retry_at: retryAt.toISOString(),
    });
    return {
      action: 'requeued',
      retryAt: retryAt.toISOString(),
      run: toRoutineRunView(requeued, routine.name),
    };
  },
});

const zRecordStepInput = z.strictObject({
  runId: zId,
  stepId: zId.optional(),
  kind: z.enum([
    'started',
    'tool_run',
    'coworker_handoff',
    'checkpoint',
    'proposal_created',
    'human_decision',
    'completed',
    'failed',
  ]),
  status: z.enum(['done', 'active', 'needs_attention', 'upcoming', 'failed']),
  coworkerKey: z.enum(['gm', 'finance', 'sales', 'marketing', 'analytics', 'system']).nullable().optional(),
  actorType: z.enum(['system', 'agent']).default('system'),
  summary: z.string().trim().min(1).max(300),
  detail: z.record(z.string(), z.unknown()).optional(),
  delegatedFromCoworker: z.enum(['gm', 'finance', 'sales', 'marketing', 'analytics', 'system']).nullable().optional(),
  delegatedToCoworker: z.enum(['gm', 'finance', 'sales', 'marketing', 'analytics', 'system']).nullable().optional(),
  delegationStatus: zVyRoutineDelegationStatus.nullable().optional(),
  recordsReadCount: z.number().int().min(0).max(1_000_000).nullable().optional(),
  tokenCost: z.number().int().min(0).max(100_000_000).nullable().optional(),
});

export const vyRoutineRecordStep = defineCommand({
  name: 'kernel.vy.routine.record_step',
  input: zRecordStepInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.vy_routine_run', id: input.runId }),
  handler: async (ctx, input): Promise<{ stepId: string; stepOrder: number }> => {
    requireSystem(ctx);
    if (input.stepId) {
      const updated = await updateVyActivityStep(ctx.trx, {
        orgId: ctx.orgId,
        subjectType: 'routine_run',
        subjectId: input.runId,
        stepId: input.stepId,
        status: input.status as VyActivityStepStatus,
        summary: input.summary,
        ...(input.detail !== undefined ? { detail: input.detail } : {}),
        ...(input.delegationStatus !== undefined
          ? { delegationStatus: input.delegationStatus as VyActivityDelegationStatus | null }
          : {}),
        ...(input.recordsReadCount !== undefined ? { recordsReadCount: input.recordsReadCount } : {}),
        ...(input.tokenCost !== undefined ? { tokenCost: input.tokenCost } : {}),
      });
      return { stepId: updated.id, stepOrder: updated.stepOrder };
    }

    const inserted = await appendVyActivityStep(ctx.trx, {
      orgId: ctx.orgId,
      subjectType: 'routine_run',
      subjectId: input.runId,
      kind: input.kind as VyActivityStepKind,
      status: input.status as VyActivityStepStatus,
      coworkerKey: (input.coworkerKey ?? 'gm') as VyActivityCoworkerKey | null,
      actorType: input.actorType,
      actorId: null,
      summary: input.summary,
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
      ...(input.delegatedFromCoworker !== undefined
        ? { delegatedFromCoworker: input.delegatedFromCoworker as VyActivityCoworkerKey | null }
        : {}),
      ...(input.delegatedToCoworker !== undefined
        ? { delegatedToCoworker: input.delegatedToCoworker as VyActivityCoworkerKey | null }
        : {}),
      ...(input.delegationStatus !== undefined
        ? { delegationStatus: input.delegationStatus as VyActivityDelegationStatus | null }
        : {}),
      ...(input.recordsReadCount !== undefined ? { recordsReadCount: input.recordsReadCount } : {}),
      ...(input.tokenCost !== undefined ? { tokenCost: input.tokenCost } : {}),
    });
    return { stepId: inserted.id, stepOrder: inserted.stepOrder };
  },
});

export const vyRoutineFinishRun = defineCommand({
  name: 'kernel.vy.routine.finish_run',
  input: z.strictObject({
    runId: zId,
    status: zVyRoutineRunStatus,
    executionMode: zVyRoutineRunExecutionMode.optional(),
    privateRead: z.boolean().optional(),
    tainted: z.boolean().optional(),
    summary: z.string().max(4000).nullable().optional(),
    deterministicCounts: z
      .record(z.string(), z.union([z.number(), z.string(), z.boolean(), z.null()]))
      .optional(),
    aiRunId: zId.nullable().optional(),
    aiTokensUsed: z.number().int().min(0).optional(),
    aiCostMicrousd: z.string().regex(/^\d+$/).optional(),
    linkedTaskId: zId.nullable().optional(),
    externalWakeDeliveryId: zId.nullable().optional(),
    errorCode: z.string().max(80).nullable().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.vy_routine_run', id: input.runId }),
  handler: async (ctx, input): Promise<{ finished: boolean; run: VyRoutineRunView | null }> => {
    requireSystem(ctx);
    const lookup = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run')
      .select(['id', 'routine_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!lookup) {
      return { finished: false, run: null };
    }

    // Always lock parent vy_routine before child vy_routine_run to avoid AB-BA deadlocks.
    const isTerminal = input.status !== 'queued' && input.status !== 'running';
    if (isTerminal) {
      await ctx.trx
        .selectFrom('ludy_kernel.vy_routine')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', lookup.routine_id)
        .forUpdate()
        .executeTakeFirst();
    }

    const existing = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      return { finished: false, run: null };
    }
    if (existing.status !== 'queued' && existing.status !== 'running') {
      return { finished: false, run: toRoutineRunView(existing) };
    }

    // If all linked proposals were already decided while the run was still running, finalize directly to
    // 'completed' instead of stranding the run in 'waiting_approval'.
    let effectiveStatus: VyRoutineRunStatus = input.status;
    if (input.status === 'waiting_approval') {
      const { rows: pendingRows } = await sql<{ has_pending: boolean }>`
        SELECT EXISTS (
          SELECT 1
            FROM ludy_kernel.vy_routine_run_proposal rrp
            JOIN ludy_kernel.proposal p
              ON p.org_id = rrp.org_id AND p.id = rrp.proposal_id
           WHERE rrp.org_id = ${ctx.orgId}::uuid
             AND rrp.routine_run_id = ${existing.id}::uuid
             AND p.status = 'pending'
        ) AS has_pending`.execute(ctx.trx);
      if (pendingRows[0]?.has_pending !== true) {
        effectiveStatus = 'completed';
      }
    }

    const updated = await ctx.trx
      .updateTable('ludy_kernel.vy_routine_run')
      .set({
        status: effectiveStatus,
        ...(input.executionMode !== undefined ? { execution_mode: input.executionMode } : {}),
        ...(input.privateRead !== undefined
          ? {
              private_read: input.privateRead,
              source_scope: input.privateRead ? 'member_private' : 'org',
            }
          : {}),
        ...(input.tainted !== undefined ? { tainted: input.tainted } : {}),
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
        ...(input.deterministicCounts !== undefined
          ? { deterministic_counts: JSON.stringify(input.deterministicCounts) }
          : {}),
        ...(input.aiRunId !== undefined ? { ai_run_id: input.aiRunId } : {}),
        ...(input.aiTokensUsed !== undefined ? { ai_tokens_used: input.aiTokensUsed } : {}),
        ...(input.aiCostMicrousd !== undefined ? { ai_cost_microusd: input.aiCostMicrousd } : {}),
        ...(input.linkedTaskId !== undefined ? { linked_task_id: input.linkedTaskId } : {}),
        ...(input.externalWakeDeliveryId !== undefined
          ? { external_wake_delivery_id: input.externalWakeDeliveryId }
          : {}),
        ...(input.errorCode !== undefined ? { error_code: input.errorCode } : {}),
        ...(isTerminal ? { lease_expires_at: null, finished_at: ctx.now } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    if (isTerminal) {
      await ctx.trx
        .updateTable('ludy_kernel.vy_routine')
        .set({
          last_run_at: ctx.now,
          last_run_status: effectiveStatus,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.routine_id)
        .execute();
    }

    ctx.audit({
      routine_id: existing.routine_id,
      run_id: existing.id,
      status: updated.status,
      execution_mode: updated.execution_mode,
      ai_tokens_used: updated.ai_tokens_used,
      error_code: updated.error_code,
    });
    return { finished: true, run: toRoutineRunView(updated) };
  },
});

export const vyRoutineHaltSystem = defineCommand({
  name: 'kernel.vy.routine.halt_system',
  input: z.strictObject({
    routineId: zId,
    status: z.enum(['halted_permission', 'halted_kill_switch']),
    haltReason: zVyRoutineHaltReason,
    runId: zId.optional(),
    errorCode: z.string().max(80).optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.vy_routine', id: input.routineId }),
  handler: async (ctx, input): Promise<{ halted: boolean }> => {
    requireSystem(ctx);
    const updated = await ctx.trx
      .updateTable('ludy_kernel.vy_routine')
      .set({
        status: input.status,
        halt_reason: input.haltReason,
        next_run_at: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.routineId)
      .returning('id')
      .executeTakeFirst();
    if (!updated) return { halted: false };

    let runUpdate = ctx.trx
      .updateTable('ludy_kernel.vy_routine_run')
      .set({
        status: 'halted',
        error_code: input.errorCode ?? input.haltReason.toUpperCase(),
        lease_expires_at: null,
        finished_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('routine_id', '=', input.routineId)
      .where('status', 'in', ['queued', 'running']);
    if (input.runId) {
      runUpdate = runUpdate.where('id', '=', input.runId);
    }
    await runUpdate.execute();

    ctx.audit({ routine_id: input.routineId, status: input.status, halt_reason: input.haltReason });
    return { halted: true };
  },
});

export const vyRoutineLinkProposalSystem = defineCommand({
  name: 'kernel.vy.routine.link_proposal_system',
  input: z.strictObject({
    runId: zId,
    proposalId: zId,
    stepId: zId.nullable().optional(),
    coworkerKey: z.enum(['gm', 'finance', 'sales', 'marketing', 'analytics', 'system']),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.vy_routine_run', id: input.runId }),
  handler: async (ctx, input): Promise<{ linked: boolean; linkId: string | null }> => {
    requireSystem(ctx);
    const lookup = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run')
      .select(['id', 'routine_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!lookup) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy lượt chạy định kỳ');
    }
    const routine = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine')
      .select(['id', 'max_proposals_per_run'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', lookup.routine_id)
      .forShare()
      .executeTakeFirst();
    const run = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .forUpdate()
      .executeTakeFirst();
    if (!routine || !run) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy lượt chạy định kỳ');
    }
    if (input.stepId) {
      const step = await ctx.trx
        .selectFrom('ludy_kernel.vy_activity_step')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.stepId)
        .where('subject_type', '=', 'routine_run')
        .where('subject_id', '=', run.id)
        .executeTakeFirst();
      if (!step) {
        throw new DomainError('VALIDATION', 422, 'Bước hoạt động không thuộc lượt chạy này');
      }
    }
    const { rows: cntRows } = await sql<{ n: string }>`
      SELECT count(*)::text AS n
        FROM ludy_kernel.vy_routine_run_proposal
       WHERE org_id = ${ctx.orgId}::uuid
         AND routine_run_id = ${input.runId}::uuid`.execute(ctx.trx);
    if (Number(cntRows[0]?.n ?? 0) >= routine.max_proposals_per_run) {
      return { linked: false, linkId: null };
    }

    const inserted = await ctx.trx
      .insertInto('ludy_kernel.vy_routine_run_proposal')
      .values({
        org_id: ctx.orgId,
        routine_run_id: input.runId,
        proposal_id: input.proposalId,
        step_id: input.stepId ?? null,
        coworker_key: input.coworkerKey,
      })
      .onConflict((oc) => oc.columns(['org_id', 'routine_run_id', 'proposal_id']).doNothing())
      .returning('id')
      .executeTakeFirst();

    ctx.audit({ run_id: input.runId, proposal_id: input.proposalId, linked: inserted !== undefined });
    return { linked: inserted !== undefined, linkId: inserted?.id ?? null };
  },
});

export const createTaskFromRoutineRun = defineCommand({
  name: 'kernel.task.create_from_routine_run',
  input: z.strictObject({
    runId: zId,
    title: z.string().trim().min(1).max(300),
    description: z.string().max(10000).nullable().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.vy_routine_run', id: input.runId }),
  handler: async (ctx, input): Promise<{ taskId: string; created: boolean }> => {
    requireSystem(ctx);
    const lookup = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run')
      .select(['id', 'routine_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!lookup) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy lượt chạy định kỳ');
    }
    const routine = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine')
      .select(['id', 'owner_user_id', 'legal_entity_id', 'status', 'coworker_plan'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', lookup.routine_id)
      .forShare()
      .executeTakeFirst();
    const run = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run')
      .select(['id', 'linked_task_id', 'status', 'execution_owner', 'private_read', 'trigger_kind'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .forUpdate()
      .executeTakeFirst();
    if (!routine || !run) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy lượt chạy định kỳ');
    }
    if (run.linked_task_id !== null) {
      return { taskId: run.linked_task_id, created: false };
    }
    if (run.status !== 'running' || run.execution_owner !== 'worker') {
      throw new DomainError('CONFLICT', 409, 'Lượt chạy không còn ở trạng thái đang thực thi trên worker');
    }
    if (run.private_read) {
      throw new DomainError('FORBIDDEN', 403, 'Không được tạo công việc chung từ lượt chạy có đọc dữ liệu riêng tư');
    }
    if (parseCoworkerPlan(routine.coworker_plan).some((step) => step.domainRead === 'hr_operations_pulse')) {
      throw new DomainError('FORBIDDEN', 403, 'Không được tạo công việc chung từ lịch chạy có dữ liệu nhân sự tổng hợp');
    }
    if (routine.status === 'archived' || routine.status === 'halted_permission' || routine.status === 'halted_kill_switch') {
      throw new DomainError('ROUTINE_HALTED', 409, 'Lịch chạy đã bị tạm dừng hoặc lưu trữ');
    }
    const eligibility = await assertOwnerEligibleForRoutine(ctx, routine.owner_user_id, routine.legal_entity_id);
    if (!eligibility.eligible) {
      throw new DomainError('ROUTINE_OWNER_INELIGIBLE', 409, eligibility.message);
    }

    const task = await ctx.trx
      .insertInto('ludy_kernel.task')
      .values({
        org_id: ctx.orgId,
        title: input.title,
        description: input.description ?? null,
        kind: 'general',
        source: 'schedule',
        source_ref: JSON.stringify({ type: 'vy.routine_run', id: run.id }),
        tainted: true,
        legal_entity_id: routine.legal_entity_id,
        created_by_type: 'system',
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.trx
      .updateTable('ludy_kernel.vy_routine_run')
      .set({ linked_task_id: task.id, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', run.id)
      .execute();

    ctx.audit({ run_id: run.id, task_id: task.id });
    await ctx.emit('kernel.task.created', { taskId: task.id, positionId: null });
    return { taskId: task.id, created: true };
  },
});

// ---------------------------------------------------------------------------
// 3. Mode B Bounded MCP Engage-Write Commands (ludy.engage.write, R1 internal)
// ---------------------------------------------------------------------------

export const zMcpRoutineStepRecordInput = z.strictObject({
  runId: zId,
  kind: z.enum(['tool_run', 'coworker_handoff', 'checkpoint', 'proposal_created', 'completed', 'failed']),
  status: z.enum(['done', 'active', 'needs_attention', 'failed']),
  coworkerKey: zVyRoutineStepCoworker.nullable().optional(),
  summary: z.string().trim().min(1).max(300),
  delegatedFromCoworker: zVyRoutineStepCoworker.nullable().optional(),
  delegatedToCoworker: zVyRoutineStepCoworker.nullable().optional(),
  delegationStatus: zVyRoutineDelegationStatus.nullable().optional(),
  recordsReadCount: z.number().int().min(0).max(100_000).nullable().optional(),
  tokenCost: z.number().int().min(0).max(10_000_000).nullable().optional(),
});

export const mcpRoutineStepRecord = defineCommand({
  name: 'kernel.mcp.routine_step_record',
  input: zMcpRoutineStepRecordInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  mcp: { scope: ENGAGE_SCOPE },
  target: (input) => ({ type: 'kernel.vy_routine_run', id: input.runId }),
  handler: async (
    ctx,
    input,
  ): Promise<{ stepId: string; runId: string; stepOrder: number; kind: string; status: string }> => {
    try {
      const inserted = await appendVyActivityStep(ctx.trx, {
        orgId: ctx.orgId,
        subjectType: 'routine_run',
        subjectId: input.runId,
        kind: input.kind,
        status: input.status,
        coworkerKey: input.coworkerKey ?? 'gm',
        actorType: 'agent',
        actorId: null,
        summary: input.summary,
        detail: {},
        ...(input.delegatedFromCoworker !== undefined
          ? { delegatedFromCoworker: input.delegatedFromCoworker }
          : {}),
        ...(input.delegatedToCoworker !== undefined
          ? { delegatedToCoworker: input.delegatedToCoworker }
          : {}),
        ...(input.delegationStatus !== undefined
          ? { delegationStatus: input.delegationStatus }
          : {}),
        ...(input.recordsReadCount !== undefined ? { recordsReadCount: input.recordsReadCount } : {}),
        ...(input.tokenCost !== undefined ? { tokenCost: input.tokenCost } : {}),
      });
      ctx.audit({
        run_id: input.runId,
        step_id: inserted.id,
        kind: inserted.kind,
        status: inserted.status,
      });
      return {
        stepId: inserted.id,
        runId: input.runId,
        stepOrder: inserted.stepOrder,
        kind: inserted.kind,
        status: inserted.status,
      };
    } catch (error) {
      mapMcpGuardError(error);
    }
  },
});

export const zMcpRoutineLinkProposalInput = z.strictObject({
  runId: zId,
  proposalId: zId,
  stepId: zId.nullable().optional(),
  coworkerKey: zVyRoutineStepCoworker,
});

export const mcpRoutineLinkProposal = defineCommand({
  name: 'kernel.mcp.routine_link_proposal',
  input: zMcpRoutineLinkProposalInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  mcp: { scope: ENGAGE_SCOPE },
  target: (input) => ({ type: 'kernel.vy_routine_run', id: input.runId }),
  handler: async (
    ctx,
    input,
  ): Promise<{ linkId: string; runId: string; proposalId: string; coworkerKey: string }> => {
    try {
      const inserted = await ctx.trx
        .insertInto('ludy_kernel.vy_routine_run_proposal')
        .values({
          org_id: ctx.orgId,
          routine_run_id: input.runId,
          proposal_id: input.proposalId,
          step_id: input.stepId ?? null,
          coworker_key: input.coworkerKey,
        })
        .returning(['id', 'routine_run_id', 'proposal_id', 'coworker_key'])
        .executeTakeFirstOrThrow();

      ctx.audit({
        run_id: input.runId,
        proposal_id: input.proposalId,
        link_id: inserted.id,
        coworker_key: inserted.coworker_key,
      });
      return {
        linkId: inserted.id,
        runId: inserted.routine_run_id,
        proposalId: inserted.proposal_id,
        coworkerKey: inserted.coworker_key,
      };
    } catch (error) {
      const pg = error as { code?: string; constraint?: string };
      if (pg.code === '23505' && pg.constraint === 'vy_routine_run_proposal_uq') {
        throw new DomainError('CONFLICT', 409, 'Đề xuất này đã được liên kết với lượt chạy');
      }
      mapMcpGuardError(error);
    }
  },
});

// ---------------------------------------------------------------------------
// 4. Queries (under caller RLS)
// ---------------------------------------------------------------------------

export const vyRoutineList = defineQuery({
  name: 'kernel.vy.routine.list',
  input: zVyRoutineListInput.default({}),
  access: ALL_ROLES,
  handler: async (ctx: QueryContext, input): Promise<VyRoutineView[]> => {
    const limit = input.limit ?? 50;
    let query = ctx.trx
      .selectFrom('ludy_kernel.vy_routine')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at', 'desc')
      .limit(limit);
    if (input.status) {
      query = query.where('status', '=', input.status);
    } else if (!input.includeArchived) {
      query = query.where('status', '<>', 'archived');
    }
    const rows = await query.execute();
    return rows.map(toRoutineView);
  },
});

export const vyRoutineGet = defineQuery({
  name: 'kernel.vy.routine.get',
  input: zVyRoutineIdInput,
  access: ALL_ROLES,
  handler: async (ctx: QueryContext, input): Promise<VyRoutineView> => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.routineId)
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy lịch chạy định kỳ');
    }
    return toRoutineView(row);
  },
});

export const vyRoutineRunsList = defineQuery({
  name: 'kernel.vy.routine.runs.list',
  input: zVyRoutineRunsListInput.default({}),
  access: ALL_ROLES,
  handler: async (ctx: QueryContext, input): Promise<VyRoutineRunView[]> => {
    const limit = input.limit ?? 20;
    let query = ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run as rr')
      .leftJoin('ludy_kernel.vy_routine as r', (j) =>
        j.onRef('r.org_id', '=', 'rr.org_id').onRef('r.id', '=', 'rr.routine_id'),
      )
      .selectAll('rr')
      .select('r.name as routine_name')
      .where('rr.org_id', '=', ctx.orgId)
      .orderBy('rr.created_at', 'desc')
      .limit(limit);
    if (input.routineId) {
      query = query.where('rr.routine_id', '=', input.routineId);
    }
    const rows = await query.execute();
    return rows.map((row) => toRoutineRunView(row, row.routine_name));
  },
});

export const vyRoutineRunDetail = defineQuery({
  name: 'kernel.vy.routine.run_detail',
  input: zVyRoutineRunDetailInput,
  access: ALL_ROLES,
  handler: async (ctx: QueryContext, input): Promise<VyRoutineRunDetailView> => {
    const run = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run as rr')
      .leftJoin('ludy_kernel.vy_routine as r', (j) =>
        j.onRef('r.org_id', '=', 'rr.org_id').onRef('r.id', '=', 'rr.routine_id'),
      )
      .selectAll('rr')
      .select('r.name as routine_name')
      .where('rr.org_id', '=', ctx.orgId)
      .where('rr.id', '=', input.runId)
      .executeTakeFirst();
    if (!run) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy lượt chạy định kỳ');
    }
    const links = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run_proposal')
      .select(['id', 'routine_run_id', 'proposal_id', 'step_id', 'coworker_key', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('routine_run_id', '=', run.id)
      .orderBy('created_at', 'asc')
      .limit(25)
      .execute();

    const proposals: VyRoutineRunProposalLink[] = links.map((l) => ({
      id: l.id,
      routineRunId: l.routine_run_id,
      proposalId: l.proposal_id,
      stepId: l.step_id,
      coworkerKey: l.coworker_key,
      createdAt: toIso(l.created_at),
    }));

    return {
      run: toRoutineRunView(run, run.routine_name),
      proposals,
    };
  },
});

export interface VyRoutineDomainReadResult {
  recordsReadCount: number;
  counts: Record<string, number | string | boolean | null>;
  summary: string;
  privateRead: boolean;
}

interface EntityFilter {
  wholeOrg: boolean;
  allowedEntityIds: readonly string[];
  targetLegalEntityId: string | null;
}

async function executeRoutineDomainReadSql(
  trx: QueryContext['trx'],
  orgId: string,
  domainRead: VyRoutineDomainReadKey,
  entityFilter: EntityFilter,
  offApps: ReadonlySet<string>,
  options: { allowHrPulse: boolean } = { allowHrPulse: false },
): Promise<VyRoutineDomainReadResult> {
  const targetLe = entityFilter.targetLegalEntityId;
  const restrictedIds = !entityFilter.wholeOrg ? [...entityFilter.allowedEntityIds] : null;
  const offList = [...offApps];

  const proposalEntitySql = targetLe
    ? sql`AND p.legal_entity_id = ${targetLe}::uuid`
    : restrictedIds
      ? sql`AND p.legal_entity_id = ANY(${restrictedIds}::uuid[])`
      : sql``;

  const taskEntitySql = targetLe
    ? sql`AND t.legal_entity_id = ${targetLe}::uuid`
    : restrictedIds
      ? sql`AND t.legal_entity_id = ANY(${restrictedIds}::uuid[])`
      : sql``;

  // Match member_vy (ludy_projects.task_visible) 1:1 across both AI-on and AI-off paths:
  // Slice 1 routines always run in org-visible scope (privateRead: false) and never include
  // tasks linked to private projects (p.visibility <> 'org') in counts or shared review tasks.
  const taskPrivateProjectSql = sql`AND NOT EXISTS (
    SELECT 1
    FROM ludy_projects.project_task pt
    JOIN ludy_projects.project p
      ON p.org_id = pt.org_id AND p.id = pt.project_id
    WHERE pt.org_id = t.org_id
      AND pt.task_id = t.id
      AND p.visibility <> 'org'
  )`;

  const activityEntitySql = targetLe
    ? sql`AND a.legal_entity_id = ${targetLe}::uuid`
    : restrictedIds
      ? sql`AND a.legal_entity_id = ANY(${restrictedIds}::uuid[])`
      : sql``;

  const fileEntitySql = targetLe
    ? sql`AND f.upload_entity_id = ${targetLe}::uuid`
    : restrictedIds
      ? sql`AND f.upload_entity_id = ANY(${restrictedIds}::uuid[])`
      : sql``;

  const finEntitySql = (alias: string) =>
    targetLe
      ? sql`AND ${sql.ref(`${alias}.legal_entity_id`)} = ${targetLe}::uuid`
      : restrictedIds
        ? sql`AND ${sql.ref(`${alias}.legal_entity_id`)} = ANY(${restrictedIds}::uuid[])`
        : sql``;

  const hasEmptyEntityScope = !entityFilter.wholeOrg && targetLe === null && (restrictedIds?.length ?? 0) === 0;

  const latestRevisionSql = (alias: string) => sql`NOT EXISTS (
    SELECT 1 FROM ludy_finance.journal_entry later
     WHERE later.org_id = ${sql.ref(`${alias}.org_id`)}
       AND later.source_type = ${sql.ref(`${alias}.source_type`)}
       AND later.source_id = ${sql.ref(`${alias}.source_id`)}
       AND later.source_revision > ${sql.ref(`${alias}.source_revision`)}
  )`;

  const unbookedBankLinePredicate = sql`
    NOT EXISTS (
      SELECT 1 FROM ludy_finance.bank_feed_account bfa
       WHERE bfa.org_id = bl.org_id
         AND bfa.legal_entity_id = bl.legal_entity_id
         AND bl.id = ANY (bfa.removed_line_ids)
    )
    AND NOT EXISTS (
      SELECT 1 FROM ludy_finance.cash_voucher cv
      JOIN ludy_finance.journal_entry je
        ON je.org_id = cv.org_id
       AND je.source_id = cv.id
       AND je.source_type = 'finance.cash_voucher'
       AND je.reverses_entry_id IS NULL
       AND ${latestRevisionSql('je')}
       WHERE cv.org_id = bl.org_id
         AND (cv.bank_line_id = bl.id OR cv.counter_bank_line_id = bl.id)
         AND NOT EXISTS (
           SELECT 1 FROM ludy_finance.journal_entry r
            WHERE r.org_id = je.org_id AND r.reverses_entry_id = je.id
         )
    )
    AND NOT EXISTS (
      SELECT 1 FROM ludy_finance.bank_line_voucher_link bvl
      JOIN ludy_finance.journal_entry je
        ON je.org_id = bvl.org_id
       AND je.source_id = bvl.voucher_id
       AND je.source_type = 'finance.cash_voucher'
       AND je.reverses_entry_id IS NULL
       AND ${latestRevisionSql('je')}
       WHERE bvl.org_id = bl.org_id
         AND bvl.bank_line_id = bl.id
         AND bvl.unlinked_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM ludy_finance.journal_entry r
            WHERE r.org_id = je.org_id AND r.reverses_entry_id = je.id
         )
    )
    AND NOT EXISTS (
      SELECT 1 FROM ludy_finance.journal_voucher jv
       WHERE jv.org_id = bl.org_id
         AND jv.payout_bank_line_id = bl.id
         AND NOT (
           EXISTS (
             SELECT 1 FROM ludy_finance.journal_entry je
              WHERE je.org_id = jv.org_id
                AND je.source_id = jv.id
                AND je.source_type = 'finance.journal_voucher'
                AND je.reverses_entry_id IS NULL
           )
           AND NOT EXISTS (
             SELECT 1 FROM ludy_finance.journal_entry je
              WHERE je.org_id = jv.org_id
                AND je.source_id = jv.id
                AND je.source_type = 'finance.journal_voucher'
                AND je.reverses_entry_id IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM ludy_finance.journal_entry r
                   WHERE r.org_id = je.org_id AND r.reverses_entry_id = je.id
                )
           )
         )
    )
    AND NOT EXISTS (
      SELECT 1 FROM ludy_kernel.proposal bp
       WHERE bp.org_id = bl.org_id
         AND bp.status = 'pending'
         AND bp.command IN (
           ${VOUCHER_COMMAND},
           ${PAYROLL_PAYMENT_COMMAND},
           ${MARKETPLACE_PAYOUT_COMMAND},
           ${SUPPLIER_PAYMENT_SETTLE_COMMAND}
         )
         AND (
           pg_catalog.lower(bp.payload ->> 'bankLineId') = pg_catalog.lower(bl.id::text)
           OR pg_catalog.lower(bp.payload ->> 'counterBankLineId') = pg_catalog.lower(bl.id::text)
         )
    )`;

  const checkFinanceHasData = async (asOfLastDate: string, portalPeriodsList?: readonly string[]): Promise<boolean> => {
    const portalPeriodSql =
      portalPeriodsList && portalPeriodsList.length > 0
        ? sql`AND pl.period = ANY(${[...portalPeriodsList]}::text[])`
        : sql``;
    const { rows } = await sql<{ has_data: boolean }>`
      SELECT (
        EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry e
           WHERE e.org_id = ${orgId}::uuid
             AND e.entry_date <= ${asOfLastDate}::date
             ${finEntitySql('e')}
        )
        OR EXISTS (
          SELECT 1 FROM ludy_finance.bank_line bl
           WHERE bl.org_id = ${orgId}::uuid
             AND bl.value_date <= ${asOfLastDate}::date
             ${finEntitySql('bl')}
             AND NOT EXISTS (
               SELECT 1 FROM ludy_finance.bank_feed_account bfa
                WHERE bfa.org_id = bl.org_id
                  AND bfa.legal_entity_id = bl.legal_entity_id
                  AND bl.id = ANY (bfa.removed_line_ids)
             )
        )
        OR EXISTS (
          SELECT 1 FROM ludy_finance.purchase_document d
           WHERE d.org_id = ${orgId}::uuid
             AND d.invoice_date <= ${asOfLastDate}::date
             ${finEntitySql('d')}
        )
        OR EXISTS (
          SELECT 1 FROM ludy_finance.stock_move m
           WHERE m.org_id = ${orgId}::uuid
             AND m.move_date <= ${asOfLastDate}::date
             ${finEntitySql('m')}
        )
        OR EXISTS (
          SELECT 1 FROM ludy_finance.portal_invoice_list pl
           WHERE pl.org_id = ${orgId}::uuid
             AND pl.status = 'done'
             AND pl.removed_at IS NULL
             ${portalPeriodSql}
             ${finEntitySql('pl')}
        )
      ) AS has_data`.execute(trx);
    return rows[0]?.has_data === true;
  };

  const offFilterSql =
    offList.length > 0 ? sql`AND NOT (pg_catalog.split_part(p.command, '.', 1) = ANY(${offList}::text[]))` : sql``;

  const countModuleWork = async (moduleKey: string) => {
    if (offApps.has(moduleKey)) return { pendingProposals: 0, recentActivities: 0 };
    const { rows } = await sql<{ pending_proposals: string; recent_activities: string }>`
      SELECT
        (SELECT count(*)::text FROM ludy_kernel.proposal p
          WHERE p.org_id = ${orgId}::uuid
            AND p.status = 'pending'
            AND pg_catalog.split_part(p.command, '.', 1) = ${moduleKey}
            ${proposalEntitySql}) AS pending_proposals,
        (SELECT count(*)::text FROM ludy_kernel.activity a
          WHERE a.org_id = ${orgId}::uuid
            AND pg_catalog.split_part(a.record_type, '.', 1) = ${moduleKey}
            AND a.occurred_at >= pg_catalog.now() - interval '7 days'
            ${activityEntitySql}) AS recent_activities`.execute(trx);
    return {
      pendingProposals: Number(rows[0]?.pending_proposals ?? 0),
      recentActivities: Number(rows[0]?.recent_activities ?? 0),
    };
  };

  switch (domainRead) {
    case 'today_summary': {
      const { rows } = await sql<{ pending_proposals: string; open_tasks: string; overdue_tasks: string }>`
        SELECT
          (SELECT count(*)::text FROM ludy_kernel.proposal p
            WHERE p.org_id = ${orgId}::uuid
              AND p.status = 'pending'
              ${offFilterSql}
              ${proposalEntitySql}) AS pending_proposals,
          (SELECT count(*)::text FROM ludy_kernel.task t
            WHERE t.org_id = ${orgId}::uuid
              AND t.status IN ('todo', 'in_progress', 'waiting', 'in_review')
              ${taskEntitySql}
              ${taskPrivateProjectSql}) AS open_tasks,
          (SELECT count(*)::text FROM ludy_kernel.task t
            WHERE t.org_id = ${orgId}::uuid
              AND t.status IN ('todo', 'in_progress', 'waiting', 'in_review')
              AND t.due IS NOT NULL
              AND t.due < pg_catalog.now()
              ${taskEntitySql}
              ${taskPrivateProjectSql}) AS overdue_tasks`.execute(trx);
      const pendingProposals = Number(rows[0]?.pending_proposals ?? 0);
      const openTasks = Number(rows[0]?.open_tasks ?? 0);
      const overdueTasks = Number(rows[0]?.overdue_tasks ?? 0);
      const total = pendingProposals + openTasks;
      return {
        recordsReadCount: total,
        counts: { pending_proposals: pendingProposals, open_tasks: openTasks, overdue_tasks: overdueTasks },
        summary: `Tổng hợp hôm nay: ${pendingProposals} đề xuất chờ duyệt, ${openTasks} việc đang mở (${overdueTasks} quá hạn)`,
        privateRead: false,
      };
    }
    case 'today_weekly': {
      const { rows } = await sql<{ week_activities: string; week_tasks_done: string }>`
        SELECT
          (SELECT count(*)::text FROM ludy_kernel.activity a
            WHERE a.org_id = ${orgId}::uuid
              AND a.occurred_at >= pg_catalog.now() - interval '7 days'
              ${activityEntitySql}) AS week_activities,
          (SELECT count(*)::text FROM ludy_kernel.task t
            WHERE t.org_id = ${orgId}::uuid
              AND t.status = 'done'
              AND t.done_at >= pg_catalog.now() - interval '7 days'
              ${taskEntitySql}
              ${taskPrivateProjectSql}) AS week_tasks_done`.execute(trx);
      const weekActivities = Number(rows[0]?.week_activities ?? 0);
      const weekTasksDone = Number(rows[0]?.week_tasks_done ?? 0);
      return {
        recordsReadCount: weekActivities + weekTasksDone,
        counts: { week_activities: weekActivities, week_tasks_done: weekTasksDone },
        summary: `Tổng kết 7 ngày qua: ${weekActivities} hoạt động ghi nhận, ${weekTasksDone} công việc đã hoàn thành`,
        privateRead: false,
      };
    }
    case 'finance_overview': {
      const fin = await countModuleWork('finance');
      const { rows } = await sql<{ failed_files: string }>`
        SELECT count(*)::text AS failed_files
          FROM ludy_kernel.file f
         WHERE f.org_id = ${orgId}::uuid
           AND f.hold_error IS NOT NULL
           AND f.created_at >= pg_catalog.now() - interval '7 days'
           ${fileEntitySql}`.execute(trx);
      const failedFiles = Number(rows[0]?.failed_files ?? 0);
      return {
        recordsReadCount: fin.pendingProposals + failedFiles,
        counts: {
          finance_pending_proposals: fin.pendingProposals,
          finance_week_activities: fin.recentActivities,
          failed_files: failedFiles,
        },
        summary: `Tổng quan tài chính: ${fin.pendingProposals} đề xuất chờ duyệt, ${failedFiles} tệp chứng từ lỗi`,
        privateRead: false,
      };
    }
    case 'finance_receivables': {
      const fin = await countModuleWork('finance');
      return {
        recordsReadCount: fin.pendingProposals + fin.recentActivities,
        counts: {
          finance_receivables_proposals: fin.pendingProposals,
          finance_receivables_activities: fin.recentActivities,
        },
        summary: `Công nợ và chứng từ tài chính: ${fin.pendingProposals} đề xuất chờ duyệt, ${fin.recentActivities} cập nhật trong 7 ngày`,
        privateRead: false,
      };
    }
    case 'finance_cash_risk': {
      if (offApps.has('finance')) {
        return {
          recordsReadCount: 0,
          counts: { finance_app_disabled: true, cash_risk_has_data: false, cash_risk_band: 'no_data' },
          summary: 'Ứng dụng Kế toán đang tắt; bỏ qua kiểm tra rủi ro dòng tiền',
          privateRead: false,
        };
      }
      if (hasEmptyEntityScope) {
        return {
          recordsReadCount: 0,
          counts: { cash_risk_has_data: false, cash_risk_band: 'no_data' },
          summary: 'Rủi ro dòng tiền: chưa có phạm vi pháp nhân được phân quyền (no_data)',
          privateRead: false,
        };
      }
      const { rows: clockRows } = await sql<{ today: string; month_from: string; base_currency: string }>`
        SELECT
          pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today,
          pg_catalog.to_char(pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS month_from,
          COALESCE((SELECT t.base_currency FROM ludy_kernel.tenant t WHERE t.org_id = ${orgId}::uuid), 'VND') AS base_currency`.execute(trx);
      const today = clockRows[0]?.today ?? new Date().toISOString().slice(0, 10);
      const monthFrom = clockRows[0]?.month_from ?? `${today.slice(0, 7)}-01`;
      const baseCurrency = (clockRows[0]?.base_currency ?? 'VND').trim().toUpperCase();

      const currentMonth = today.slice(0, 7);
      const currentQuarter = `${today.slice(0, 4)}-Q${Math.floor((Number(today.slice(5, 7)) - 1) / 3) + 1}`;
      const hasData = await checkFinanceHasData(today, [currentMonth, currentQuarter]);
      if (!hasData) {
        return {
          recordsReadCount: 0,
          counts: {
            cash_risk_has_data: false,
            cash_risk_band: 'no_data',
            cash_risk_currency: baseCurrency,
            cash_risk_negative_cash_days: 0,
            cash_risk_unbooked_bank_lines: 0,
            cash_risk_approved_ap_count: 0,
            cash_risk_booked_cash_amount: '0',
            cash_risk_approved_ap_amount: '0',
            cash_risk_low_point_amount: '0',
            cash_risk_low_point_date: null,
            cash_risk_pending_proposals: 0,
          },
          summary: 'Rủi ro dòng tiền: chưa có dữ liệu kế toán để đánh giá (no_data)',
          privateRead: false,
        };
      }

      const intlRegimes = [...INTERNATIONAL_ACCOUNTING_REGIMES];
      const [cashRowsRes, apRowsRes, negCashRes, bankRes, pendingFin] = await Promise.all([
        sql<{ legal_entity_id: string; account_code: string; net_amount: string }>`
          WITH entity_regimes AS (
            SELECT DISTINCT ON (b.legal_entity_id)
              b.legal_entity_id,
              b.regime
            FROM ludy_finance.legal_entity_books b
            WHERE b.org_id = ${orgId}::uuid
              AND b.effective_from <= ${today}::date
            ORDER BY b.legal_entity_id, b.effective_from DESC
          )
          SELECT
            jl.legal_entity_id::text AS legal_entity_id,
            jl.account_code,
            COALESCE(pg_catalog.sum(jl.debit - jl.credit), 0)::text AS net_amount
          FROM ludy_finance.journal_line jl
          JOIN ludy_finance.journal_entry je
            ON je.org_id = jl.org_id AND je.legal_entity_id = jl.legal_entity_id AND je.id = jl.entry_id
          LEFT JOIN entity_regimes er
            ON er.legal_entity_id = jl.legal_entity_id
          WHERE jl.org_id = ${orgId}::uuid
            AND je.entry_date <= ${today}::date
            AND (
              (
                COALESCE(er.regime, 'tt133') = ANY(${intlRegimes}::text[])
                AND jl.account_code IN ('1000', '1010', '1020')
              )
              OR (
                NOT (COALESCE(er.regime, 'tt133') = ANY(${intlRegimes}::text[]))
                AND (jl.account_code LIKE '111%' OR jl.account_code LIKE '112%')
              )
            )
            ${finEntitySql('jl')}
          GROUP BY jl.legal_entity_id, jl.account_code`.execute(trx),
        sql<{
          legal_entity_id: string;
          ap_count: string;
          ap_amount: string;
          foreign_ap_count: string;
          earliest_base_due_date: string | null;
        }>`
          SELECT
            sp.legal_entity_id::text AS legal_entity_id,
            pg_catalog.count(*) FILTER (WHERE pg_catalog.upper(pg_catalog.btrim(sp.currency)) = ${baseCurrency})::text AS ap_count,
            COALESCE(pg_catalog.sum(sp.amount) FILTER (WHERE pg_catalog.upper(pg_catalog.btrim(sp.currency)) = ${baseCurrency}), 0)::text AS ap_amount,
            pg_catalog.count(*) FILTER (WHERE pg_catalog.upper(pg_catalog.btrim(sp.currency)) <> ${baseCurrency})::text AS foreign_ap_count,
            pg_catalog.to_char(
              pg_catalog.min(d.due_date) FILTER (WHERE pg_catalog.upper(pg_catalog.btrim(sp.currency)) = ${baseCurrency}),
              'YYYY-MM-DD'
            ) AS earliest_base_due_date
          FROM ludy_finance.supplier_payment sp
          LEFT JOIN ludy_finance.purchase_document d
            ON d.org_id = sp.org_id AND d.id = sp.purchase_document_id
          WHERE sp.org_id = ${orgId}::uuid
            AND sp.status = 'approved'
            ${finEntitySql('sp')}
          GROUP BY sp.legal_entity_id`.execute(trx),
        sql<{ neg_days: string }>`
          WITH entity_regimes AS (
            SELECT DISTINCT ON (b.legal_entity_id)
              b.legal_entity_id,
              b.regime
            FROM ludy_finance.legal_entity_books b
            WHERE b.org_id = ${orgId}::uuid
              AND b.effective_from <= ${today}::date
            ORDER BY b.legal_entity_id, b.effective_from DESC
          ),
          acct_daily AS (
            SELECT
              jl.legal_entity_id,
              jl.account_code,
              je.entry_date,
              pg_catalog.sum(jl.debit - jl.credit) AS daily_net
            FROM ludy_finance.journal_line jl
            JOIN ludy_finance.journal_entry je
              ON je.org_id = jl.org_id AND je.legal_entity_id = jl.legal_entity_id AND je.id = jl.entry_id
            LEFT JOIN entity_regimes er
              ON er.legal_entity_id = jl.legal_entity_id
            WHERE jl.org_id = ${orgId}::uuid
              AND je.entry_date <= ${today}::date
              AND (
                (
                  COALESCE(er.regime, 'tt133') = ANY(${intlRegimes}::text[])
                  AND jl.account_code = '1000'
                )
                OR (
                  NOT (COALESCE(er.regime, 'tt133') = ANY(${intlRegimes}::text[]))
                  AND jl.account_code LIKE '111%'
                )
              )
              ${finEntitySql('jl')}
            GROUP BY jl.legal_entity_id, jl.account_code, je.entry_date
          ),
          running AS (
            SELECT
              legal_entity_id,
              account_code,
              entry_date,
              pg_catalog.sum(daily_net) OVER (
                PARTITION BY legal_entity_id, account_code
                ORDER BY entry_date ASC
              ) AS cum_bal
            FROM acct_daily
          ),
          accounts AS (
            SELECT DISTINCT legal_entity_id, account_code FROM running
          ),
          days AS (
            SELECT pg_catalog.generate_series(${monthFrom}::date, ${today}::date, interval '1 day')::date AS day
          )
          SELECT pg_catalog.count(DISTINCT d.day)::text AS neg_days
          FROM days d
          CROSS JOIN accounts a
          LEFT JOIN LATERAL (
            SELECT r.cum_bal
            FROM running r
            WHERE r.legal_entity_id = a.legal_entity_id
              AND r.account_code = a.account_code
              AND r.entry_date <= d.day
            ORDER BY r.entry_date DESC
            LIMIT 1
          ) bal ON true
          WHERE COALESCE(bal.cum_bal, 0) < 0`.execute(trx),
        sql<{ unbooked: string }>`
          SELECT pg_catalog.count(*)::text AS unbooked
          FROM ludy_finance.bank_line bl
          WHERE bl.org_id = ${orgId}::uuid
            AND bl.value_date >= ${monthFrom}::date
            AND bl.value_date <= ${today}::date
            ${finEntitySql('bl')}
            AND ${unbookedBankLinePredicate}`.execute(trx),
        countModuleWork('finance'),
      ]);

      let bookedCash = new Decimal(0);
      const cashByEntity = new Map<string, DecimalValue>();
      for (const row of cashRowsRes.rows) {
        const net = new Decimal(row.net_amount || '0');
        // Include negative cash/bank balances (overdrafts) so risk alerts never mask cash shortfalls.
        bookedCash = bookedCash.plus(net);
        const prev = cashByEntity.get(row.legal_entity_id) ?? new Decimal(0);
        cashByEntity.set(row.legal_entity_id, prev.plus(net));
      }

      let approvedApCount = 0;
      let foreignApCount = 0;
      let approvedApAmount = new Decimal(0);
      const apByEntity = new Map<string, { amount: DecimalValue; count: number; earliestDue: string | null }>();
      for (const row of apRowsRes.rows) {
        const count = Number(row.ap_count ?? 0);
        const foreignCount = Number(row.foreign_ap_count ?? 0);
        const amount = new Decimal(row.ap_amount ?? '0');
        approvedApCount += count;
        foreignApCount += foreignCount;
        approvedApAmount = approvedApAmount.plus(amount);
        apByEntity.set(row.legal_entity_id, {
          amount,
          count,
          earliestDue: row.earliest_base_due_date,
        });
      }

      // Evaluate cash low point per legal entity so one entity's surplus never masks another's shortfall.
      const entityIds = new Set<string>([...cashByEntity.keys(), ...apByEntity.keys()]);
      let lowPointAmount = bookedCash.minus(approvedApAmount);
      let lowPointDate = today;
      let anyEntityNegative = lowPointAmount.isNegative();
      if (entityIds.size > 0) {
        let worstEntityLow: DecimalValue | null = null;
        let worstEntityDate = today;
        for (const leId of entityIds) {
          const leCash = cashByEntity.get(leId) ?? new Decimal(0);
          const leAp = apByEntity.get(leId);
          const leApAmt = leAp?.amount ?? new Decimal(0);
          const leLow = leCash.minus(leApAmt);
          // Use the earliest due date (clamped to today) so imminent shortfalls are never pushed later.
          const rawDue = leAp && leAp.count > 0 ? leAp.earliestDue : null;
          const leDate = rawDue && rawDue > today ? rawDue : today;
          if (leLow.isNegative()) anyEntityNegative = true;
          if (worstEntityLow === null || leLow.lessThan(worstEntityLow)) {
            worstEntityLow = leLow;
            worstEntityDate = leDate;
          }
        }
        if (worstEntityLow !== null) {
          lowPointAmount = worstEntityLow;
          lowPointDate = worstEntityDate;
        }
      }

      const negativeCashDays = Number(negCashRes.rows[0]?.neg_days ?? 0);
      const unbookedBankLines = Number(bankRes.rows[0]?.unbooked ?? 0);
      const pendingProposals = pendingFin.pendingProposals;

      const cashRiskBand: 'low_risk' | 'needs_review' | 'high_risk' =
        anyEntityNegative || negativeCashDays > 0
          ? 'high_risk'
          : unbookedBankLines > 0 || approvedApCount > 0 || foreignApCount > 0
            ? 'needs_review'
            : 'low_risk';

      const recordsReadCount = negativeCashDays + unbookedBankLines + approvedApCount + foreignApCount + pendingProposals;
      const foreignApNote = foreignApCount > 0 ? `, ${foreignApCount} khoản chi ngoại tệ` : '';
      return {
        recordsReadCount,
        counts: {
          cash_risk_has_data: true,
          cash_risk_band: cashRiskBand,
          cash_risk_currency: baseCurrency,
          cash_risk_negative_cash_days: negativeCashDays,
          cash_risk_unbooked_bank_lines: unbookedBankLines,
          cash_risk_approved_ap_count: approvedApCount,
          cash_risk_foreign_ap_count: foreignApCount,
          cash_risk_booked_cash_amount: bookedCash.toFixed(),
          cash_risk_approved_ap_amount: approvedApAmount.toFixed(),
          cash_risk_low_point_amount: lowPointAmount.toFixed(),
          cash_risk_low_point_date: lowPointDate,
          cash_risk_pending_proposals: pendingProposals,
        },
        summary: `Rủi ro dòng tiền (${cashRiskBand}): điểm thấp nhất ${lowPointAmount.toFixed()} ${baseCurrency} (${lowPointDate}), ${negativeCashDays} ngày quỹ âm, ${unbookedBankLines} dòng sao kê chưa hạch toán, ${approvedApCount} khoản chi chờ giải ngân${foreignApNote}`,
        privateRead: false,
      };
    }
    case 'finance_month_close_status': {
      if (offApps.has('finance')) {
        return {
          recordsReadCount: 0,
          counts: { finance_app_disabled: true, month_close_has_data: false, month_close_band: 'no_data' },
          summary: 'Ứng dụng Kế toán đang tắt; bỏ qua kiểm tra trạng thái chốt sổ',
          privateRead: false,
        };
      }
      const { rows: periodRows } = await sql<{
        target_month: string;
        month_num: number;
        month_from: string;
        month_next: string;
        month_last: string;
        quarter_period: string;
        vat_filing_period: string | null;
      }>`
        WITH prev_m AS (
          SELECT (pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh') - interval '1 month')::date AS d
        )
        SELECT
          pg_catalog.to_char(d, 'YYYY-MM') AS target_month,
          pg_catalog.date_part('month', d)::int AS month_num,
          pg_catalog.to_char(d, 'YYYY-MM-DD') AS month_from,
          pg_catalog.to_char((d + interval '1 month')::date, 'YYYY-MM-DD') AS month_next,
          pg_catalog.to_char((d + interval '1 month' - interval '1 day')::date, 'YYYY-MM-DD') AS month_last,
          pg_catalog.to_char(d, 'YYYY') || '-Q' || pg_catalog.date_part('quarter', d)::int::text AS quarter_period,
          (SELECT t.vat_filing_period FROM ludy_kernel.tenant t WHERE t.org_id = ${orgId}::uuid) AS vat_filing_period
        FROM prev_m`.execute(trx);
      const targetMonth = periodRows[0]?.target_month ?? new Date().toISOString().slice(0, 7);
      const targetMonthNum = Number(periodRows[0]?.month_num ?? Number(targetMonth.slice(5, 7)));
      const monthFrom = periodRows[0]?.month_from ?? `${targetMonth}-01`;
      const monthNext = periodRows[0]?.month_next ?? `${targetMonth}-01`;
      const monthLast = periodRows[0]?.month_last ?? monthFrom;
      const quarterPeriod = periodRows[0]?.quarter_period ?? `${targetMonth.slice(0, 4)}-Q1`;
      const vatFilingPeriod = periodRows[0]?.vat_filing_period ?? null;
      const vatApplicable = vatFilingPeriod !== 'quarter' || targetMonthNum % 3 === 0;

      if (hasEmptyEntityScope) {
        return {
          recordsReadCount: 0,
          counts: {
            month_close_month: targetMonth,
            month_close_has_data: false,
            month_close_band: 'no_data',
          },
          summary: `Trạng thái chốt sổ (${targetMonth}): chưa có phạm vi pháp nhân được phân quyền (no_data)`,
          privateRead: false,
        };
      }

      const hasData = await checkFinanceHasData(monthLast, [targetMonth, quarterPeriod]);
      if (!hasData) {
        return {
          recordsReadCount: 0,
          counts: {
            month_close_month: targetMonth,
            month_close_has_data: false,
            month_close_band: 'no_data',
            month_close_open_items: 0,
            month_close_pending_proposals: 0,
            month_close_unbooked_bank_lines: 0,
            month_close_period_locked: false,
            month_close_vat_filed: false,
            month_close_stock_closed: false,
            month_close_portal_lists_count: 0,
          },
          summary: `Trạng thái chốt sổ (${targetMonth}): chưa có dữ liệu kế toán (no_data)`,
          privateRead: false,
        };
      }

      const dateRegex = '^[0-9]{4}-[0-9]{2}-[0-9]{2}$';
      const [pendingPropRes, unbookedBankRes, portalRes, stockRes, vatRes, lockRes] = await Promise.all([
        sql<{ n: string }>`
          SELECT pg_catalog.count(*)::text AS n
          FROM ludy_kernel.proposal p
          CROSS JOIN LATERAL (
            SELECT COALESCE(
              CASE WHEN p.payload ->> 'date' ~ ${dateRegex} THEN p.payload ->> 'date' END,
              CASE WHEN p.payload #>> '{invoice,issueDate}' ~ ${dateRegex} THEN p.payload #>> '{invoice,issueDate}' END,
              pg_catalog.to_char(p.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
            ) AS dated
          ) d
          WHERE p.org_id = ${orgId}::uuid
            AND p.status = 'pending'
            AND p.command LIKE 'finance.%'
            ${proposalEntitySql}
            AND d.dated >= ${monthFrom}
            AND d.dated < ${monthNext}`.execute(trx),
        sql<{ n: string }>`
          SELECT pg_catalog.count(*)::text AS n
          FROM ludy_finance.bank_line bl
          WHERE bl.org_id = ${orgId}::uuid
            AND bl.value_date >= ${monthFrom}::date
            AND bl.value_date < ${monthNext}::date
            ${finEntitySql('bl')}
            AND ${unbookedBankLinePredicate}`.execute(trx),
        sql<{ n: string }>`
          SELECT pg_catalog.count(*)::text AS n
          FROM ludy_finance.portal_invoice_list pl
          WHERE pl.org_id = ${orgId}::uuid
            AND pl.status = 'done'
            AND pl.removed_at IS NULL
            AND pl.period IN (${targetMonth}, ${quarterPeriod})
            ${finEntitySql('pl')}`.execute(trx),
        sql<{ has_open_stock: boolean; has_closed: boolean }>`
          SELECT
            EXISTS (
              SELECT 1 FROM ludy_finance.stock_move m
               WHERE m.org_id = ${orgId}::uuid
                 AND m.move_date < ${monthNext}::date
                 AND m.move_date >= COALESCE(
                   (SELECT pg_catalog.max(p.period_month) + INTERVAL '1 month'
                      FROM ludy_finance.stock_period p
                     WHERE p.org_id = m.org_id
                       AND p.legal_entity_id = m.legal_entity_id
                       AND p.period_month < ${monthFrom}::date),
                   DATE '0001-01-01'
                 )
                 ${finEntitySql('m')}
                 AND NOT EXISTS (
                   SELECT 1 FROM ludy_finance.stock_period sp
                    WHERE sp.org_id = m.org_id
                      AND sp.legal_entity_id = m.legal_entity_id
                      AND sp.period_month >= ${monthFrom}::date
                 )
            ) AS has_open_stock,
            EXISTS (
              SELECT 1 FROM ludy_finance.stock_period sp
               WHERE sp.org_id = ${orgId}::uuid
                 AND sp.period_month >= ${monthFrom}::date
                 ${finEntitySql('sp')}
            ) AS has_closed`.execute(trx),
        sql<{ filed_count: string }>`
          WITH entity_regimes AS (
            SELECT DISTINCT ON (b.legal_entity_id)
              b.legal_entity_id,
              b.regime
            FROM ludy_finance.legal_entity_books b
            WHERE b.org_id = ${orgId}::uuid
              AND b.effective_from <= ${monthLast}::date
            ORDER BY b.legal_entity_id, b.effective_from DESC
          )
          SELECT pg_catalog.count(DISTINCT latest.legal_entity_id)::text AS filed_count
          FROM (
            SELECT DISTINCT ON (v.legal_entity_id, v.period)
              v.legal_entity_id,
              v.status,
              v.source
            FROM ludy_finance.vat_return_filed v
            WHERE v.org_id = ${orgId}::uuid
              AND v.period IN (${targetMonth}, ${quarterPeriod})
              ${finEntitySql('v')}
            ORDER BY v.legal_entity_id, v.period, v.created_at DESC, v.id DESC
          ) latest
          LEFT JOIN entity_regimes er
            ON er.legal_entity_id = latest.legal_entity_id
          WHERE latest.status = 'filed'
            AND latest.source IS NOT NULL
            AND NOT (COALESCE(er.regime, 'tt133') = ANY(${[...INTERNATIONAL_ACCOUNTING_REGIMES]}::text[]))
            AND (
              EXISTS (SELECT 1 FROM ludy_finance.journal_entry e WHERE e.org_id = ${orgId}::uuid AND e.legal_entity_id = latest.legal_entity_id AND e.entry_date <= ${monthLast}::date)
              OR EXISTS (SELECT 1 FROM ludy_finance.bank_line bl WHERE bl.org_id = ${orgId}::uuid AND bl.legal_entity_id = latest.legal_entity_id AND bl.value_date <= ${monthLast}::date)
              OR EXISTS (SELECT 1 FROM ludy_finance.purchase_document d WHERE d.org_id = ${orgId}::uuid AND d.legal_entity_id = latest.legal_entity_id AND d.invoice_date <= ${monthLast}::date)
              OR EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = ${orgId}::uuid AND m.legal_entity_id = latest.legal_entity_id AND m.move_date <= ${monthLast}::date)
              OR EXISTS (SELECT 1 FROM ludy_finance.portal_invoice_list pl WHERE pl.org_id = ${orgId}::uuid AND pl.legal_entity_id = latest.legal_entity_id AND pl.status = 'done' AND pl.removed_at IS NULL AND pl.period IN (${targetMonth}, ${quarterPeriod}))
            )`.execute(trx),
        sql<{ entity_count: string; locked_count: string; vat_entity_count: string }>`
          WITH entity_regimes AS (
            SELECT DISTINCT ON (b.legal_entity_id)
              b.legal_entity_id,
              b.regime
            FROM ludy_finance.legal_entity_books b
            WHERE b.org_id = ${orgId}::uuid
              AND b.effective_from <= ${monthLast}::date
            ORDER BY b.legal_entity_id, b.effective_from DESC
          )
          SELECT
            pg_catalog.count(*)::text AS entity_count,
            pg_catalog.count(*) FILTER (
              WHERE EXISTS (
                SELECT 1 FROM ludy_finance.period_lock lk
                 WHERE lk.org_id = le.org_id
                   AND lk.legal_entity_id = le.id
                   AND lk.locked_through >= ${monthLast}::date
              )
            )::text AS locked_count,
            pg_catalog.count(*) FILTER (
              WHERE NOT (COALESCE(er.regime, 'tt133') = ANY(${[...INTERNATIONAL_ACCOUNTING_REGIMES]}::text[]))
            )::text AS vat_entity_count
          FROM ludy_kernel.legal_entity le
          LEFT JOIN entity_regimes er
            ON er.legal_entity_id = le.id
          WHERE le.org_id = ${orgId}::uuid
            ${
              targetLe
                ? sql`AND le.id = ${targetLe}::uuid`
                : restrictedIds
                  ? sql`AND le.id = ANY(${restrictedIds}::uuid[])`
                  : sql``
            }
            AND (
              EXISTS (SELECT 1 FROM ludy_finance.journal_entry e WHERE e.org_id = le.org_id AND e.legal_entity_id = le.id AND e.entry_date <= ${monthLast}::date)
              OR EXISTS (SELECT 1 FROM ludy_finance.bank_line bl WHERE bl.org_id = le.org_id AND bl.legal_entity_id = le.id AND bl.value_date <= ${monthLast}::date)
              OR EXISTS (SELECT 1 FROM ludy_finance.purchase_document d WHERE d.org_id = le.org_id AND d.legal_entity_id = le.id AND d.invoice_date <= ${monthLast}::date)
              OR EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = le.org_id AND m.legal_entity_id = le.id AND m.move_date <= ${monthLast}::date)
              OR EXISTS (SELECT 1 FROM ludy_finance.portal_invoice_list pl WHERE pl.org_id = le.org_id AND pl.legal_entity_id = le.id AND pl.status = 'done' AND pl.removed_at IS NULL AND pl.period IN (${targetMonth}, ${quarterPeriod}))
            )`.execute(trx),
      ]);

      const pendingProposals = Number(pendingPropRes.rows[0]?.n ?? 0);
      const unbookedBankLines = Number(unbookedBankRes.rows[0]?.n ?? 0);
      const portalListsCount = Number(portalRes.rows[0]?.n ?? 0);
      const stockNeedsClose = stockRes.rows[0]?.has_open_stock === true;
      const stockClosed = stockRes.rows[0]?.has_closed === true && !stockNeedsClose;
      const entityCount = Number(lockRes.rows[0]?.entity_count ?? 0);
      const vatEntityCount = Number(lockRes.rows[0]?.vat_entity_count ?? 0);
      const filedCount = Number(vatRes.rows[0]?.filed_count ?? 0);
      const vatFiled: boolean | null =
        vatApplicable && vatEntityCount > 0 ? filedCount === vatEntityCount : null;
      const lockedCount = Number(lockRes.rows[0]?.locked_count ?? 0);
      const periodLocked = entityCount > 0 && lockedCount === entityCount;

      const openItems =
        (pendingProposals > 0 ? 1 : 0) +
        (unbookedBankLines > 0 ? 1 : 0) +
        (stockNeedsClose ? 1 : 0) +
        (vatFiled === false ? 1 : 0) +
        (!periodLocked ? 1 : 0);

      // Partial core-5 blocker check only (proposals, unbooked bank lines, stock close, VAT filed, period lock).
      // Never emit a false all-clear 'low_risk' because portal invoice diffs, bank balance mismatches,
      // negative cash days, staff advances, marketplace settlements, and depreciation live on finance.month_close.
      const closeBand: 'needs_review' | 'high_risk' = openItems > 2 ? 'high_risk' : 'needs_review';

      const recordsReadCount = pendingProposals + unbookedBankLines + (stockNeedsClose ? 1 : 0) + (vatFiled === false ? 1 : 0) + (!periodLocked ? 1 : 0);
      const closeSummary =
        openItems === 0
          ? `Kiểm tra nhanh chốt sổ (${targetMonth}, cần rà đủ trên màn hình Chốt sổ): 5 nhóm lõi không có mục mở (khóa sổ: ${periodLocked ? 'đã khóa' : 'chưa khóa'}), còn 6 nhóm chi tiết chưa kiểm tại đây.`
          : `Trạng thái chốt sổ (${targetMonth}, ${closeBand}): ${openItems} nhóm lõi đang mở trong 5 nhóm đã kiểm (${pendingProposals} đề xuất, ${unbookedBankLines} sao kê chưa hạch toán, khóa sổ: ${periodLocked ? 'đã khóa' : 'chưa khóa'}). Vui lòng kiểm tra đầy đủ tại màn hình Chốt sổ cuối tháng.`;
      return {
        recordsReadCount,
        counts: {
          month_close_month: targetMonth,
          month_close_has_data: true,
          month_close_partial_check: true,
          month_close_band: closeBand,
          month_close_open_items: openItems,
          month_close_pending_proposals: pendingProposals,
          month_close_unbooked_bank_lines: unbookedBankLines,
          month_close_period_locked: periodLocked,
          month_close_vat_filed: vatFiled,
          month_close_stock_closed: stockClosed,
          month_close_portal_lists_count: portalListsCount,
        },
        summary: closeSummary,
        privateRead: false,
      };
    }
    case 'finance_tax_calendar_readiness': {
      if (offApps.has('finance')) {
        return {
          recordsReadCount: 0,
          counts: { finance_app_disabled: true, tax_calendar_has_data: false, tax_calendar_band: 'no_data' },
          summary: 'Ứng dụng Kế toán đang tắt; bỏ qua kiểm tra sẵn sàng lịch thuế',
          privateRead: false,
        };
      }
      if (hasEmptyEntityScope) {
        return {
          recordsReadCount: 0,
          counts: { tax_calendar_has_data: false, tax_calendar_band: 'no_data' },
          summary: 'Lịch thuế: chưa có phạm vi pháp nhân được phân quyền (no_data)',
          privateRead: false,
        };
      }
      const { rows: todayRows } = await sql<{ today: string }>`
        SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE ${VIETNAM_TIME_ZONE}::text, 'YYYY-MM-DD') AS today`.execute(
        trx,
      );
      const todayVn = todayRows[0]?.today ?? new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
      const [tenantRow, profileRow, entities] = await Promise.all([
        trx
          .selectFrom('ludy_kernel.tenant')
          .select(['vat_filing_period'])
          .where('org_id', '=', orgId)
          .executeTakeFirst(),
        trx
          .selectFrom('ludy_kernel.tax_profile')
          .select(['obligations', 'pit_filing_period', 'fiscal_year_end_month', 'created_at'])
          .where('org_id', '=', orgId)
          .orderBy('created_at')
          .orderBy('id')
          .limit(1)
          .executeTakeFirst(),
        (() => {
          let q = trx
            .selectFrom('ludy_kernel.legal_entity')
            .select(['id', 'kind', 'is_default', 'created_at'])
            .where('org_id', '=', orgId);
          if (targetLe !== null) {
            q = q.where('id', '=', targetLe);
          } else if (restrictedIds !== null) {
            q = q.where('id', 'in', [...restrictedIds]);
          }
          return q.orderBy('is_default', 'desc').orderBy('id', 'asc').limit(50).execute();
        })(),
      ]);

      const activeEntityIds: string[] = [];
      for (const ent of entities) {
        const { rows: entDataRows } = await sql<{ has_data: boolean }>`
          SELECT (
            EXISTS (SELECT 1 FROM ludy_finance.fct_assessment fa WHERE fa.org_id = ${orgId}::uuid AND fa.legal_entity_id = ${ent.id}::uuid AND fa.status <> 'voided')
            OR EXISTS (SELECT 1 FROM ludy_finance.journal_entry e WHERE e.org_id = ${orgId}::uuid AND e.legal_entity_id = ${ent.id}::uuid AND e.entry_date <= ${todayVn}::date)
            OR EXISTS (
              SELECT 1 FROM ludy_finance.bank_line bl
              WHERE bl.org_id = ${orgId}::uuid
                AND bl.legal_entity_id = ${ent.id}::uuid
                AND bl.value_date <= ${todayVn}::date
                AND NOT EXISTS (
                  SELECT 1 FROM ludy_finance.bank_feed_account bfa
                  WHERE bfa.org_id = bl.org_id
                    AND bfa.legal_entity_id = bl.legal_entity_id
                    AND bl.id = ANY (bfa.removed_line_ids)
                )
            )
            OR EXISTS (SELECT 1 FROM ludy_finance.purchase_document d WHERE d.org_id = ${orgId}::uuid AND d.legal_entity_id = ${ent.id}::uuid AND d.invoice_date <= ${todayVn}::date)
            OR EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = ${orgId}::uuid AND m.legal_entity_id = ${ent.id}::uuid AND m.move_date <= ${todayVn}::date)
            OR EXISTS (SELECT 1 FROM ludy_finance.portal_invoice_list pl WHERE pl.org_id = ${orgId}::uuid AND pl.legal_entity_id = ${ent.id}::uuid AND pl.status = 'done' AND pl.removed_at IS NULL)
          ) AS has_data`.execute(trx);
        if (entDataRows[0]?.has_data === true) {
          activeEntityIds.push(ent.id);
        }
      }
      if (activeEntityIds.length === 0) {
        return {
          recordsReadCount: 0,
          counts: {
            tax_calendar_has_data: false,
            tax_calendar_band: 'no_data',
            tax_overdue_count: 0,
            tax_due_soon_7d_count: 0,
            tax_due_soon_14d_count: 0,
            tax_due_soon_30d_count: 0,
            tax_fct_open_count: 0,
            tax_total_open_count: 0,
            tax_calendar_truncated: false,
          },
          summary: 'Lịch thuế: chưa có dữ liệu kế toán (no_data)',
          privateRead: false,
        };
      }
      const activeEntitySet = new Set(activeEntityIds);
      const activeEntities = entities.filter((e) => activeEntitySet.has(e.id));

      const vatFilingPeriod = (tenantRow?.vat_filing_period as VatFilingPeriod | null | undefined) ?? null;
      const pitFilingPeriod = (profileRow?.pit_filing_period as PitFilingPeriod | null | undefined) ?? null;
      const fiscalYearEndMonth = profileRow?.fiscal_year_end_month ?? 12;
      const obligations = (profileRow?.obligations ?? []).filter(
        (o): o is TaxObligation => (TAX_OBLIGATIONS as readonly string[]).includes(o) && o !== 'vat_return',
      );
      const profileSince = profileRow
        ? new Date(new Date(profileRow.created_at).getTime() + 7 * 3_600_000).toISOString().slice(0, 10)
        : null;
      const settings: TaxProfileSettings = {
        obligations,
        vatFilingPeriod,
        pitFilingPeriod,
        fiscalYearEndMonth,
      };
      const overdueFloor = addCalendarDays(todayVn, -365);
      const toDate = addCalendarDays(todayVn, 90);
      const recurringFrom = profileSince
        ? (profileSince > overdueFloor ? profileSince : overdueFloor) < todayVn
          ? profileSince > overdueFloor
            ? profileSince
            : overdueFloor
          : todayVn
        : todayVn;
      const dues = recurringFrom <= toDate ? taxDues(settings, recurringFrom, toDate) : [];
      const periods = [...new Set(dues.map((d) => d.period))];

      const [doneRows, rawReceiptRows, rawFctRows] = await Promise.all([
        periods.length > 0
          ? trx
              .selectFrom('ludy_kernel.tax_obligation_done')
              .select(['legal_entity_id', 'obligation', 'period'])
              .where('org_id', '=', orgId)
              .where('legal_entity_id', 'in', activeEntityIds)
              .where('period', 'in', periods)
              .execute()
          : Promise.resolve([]),
        sql<{
          legal_entity_id: string;
          return_kind: string;
          period: string;
          submitted_on: string;
          id: string;
          supersedes_receipt_id: string | null;
          rn: number;
        }>`
          SELECT * FROM (
            SELECT
              r.legal_entity_id,
              r.return_kind,
              r.period,
              pg_catalog.to_char(r.submitted_on, 'YYYY-MM-DD') AS submitted_on,
              r.id,
              r.supersedes_receipt_id,
              ROW_NUMBER() OVER (
                PARTITION BY r.legal_entity_id
                ORDER BY r.submitted_on DESC, r.created_at DESC, r.id DESC
              )::int AS rn
            FROM ludy_finance.tax_filing_receipt r
            WHERE r.org_id = ${orgId}::uuid
              AND r.legal_entity_id = ANY(${activeEntityIds}::uuid[])
              AND (r.return_kind = 'fct_01_ntnn' OR r.period = ANY(${periods}::text[]))
          ) ranked
          WHERE ranked.rn <= 501`.execute(trx).then((res) => res.rows),
        sql<{
          legal_entity_id: string;
          period: string;
          event_date: string;
          rn: number;
        }>`
          SELECT * FROM (
            SELECT
              a.legal_entity_id,
              a.period,
              COALESCE(
                (
                  SELECT pg_catalog.to_char(
                    COALESCE(sp.paid_at, sp.confirmed_at, sp.approved_at) AT TIME ZONE ${VIETNAM_TIME_ZONE}::text,
                    'YYYY-MM-DD'
                  )
                  FROM ludy_finance.supplier_payment sp
                  WHERE sp.org_id = a.org_id
                    AND sp.legal_entity_id = a.legal_entity_id
                    AND sp.purchase_document_id = a.purchase_document_id
                    AND sp.status IN ('approved', 'paid')
                  ORDER BY COALESCE(sp.paid_at, sp.confirmed_at, sp.approved_at) ASC NULLS LAST, sp.id ASC
                  LIMIT 1
                ),
                pg_catalog.to_char(j.entry_date, 'YYYY-MM-DD'),
                pg_catalog.to_char(d.invoice_date, 'YYYY-MM-DD'),
                pg_catalog.to_char(a.created_at AT TIME ZONE ${VIETNAM_TIME_ZONE}::text, 'YYYY-MM-DD')
              ) AS event_date,
              ROW_NUMBER() OVER (
                PARTITION BY a.legal_entity_id
                ORDER BY a.created_at DESC, a.id DESC
              )::int AS rn
            FROM ludy_finance.fct_assessment a
            LEFT JOIN ludy_finance.journal_entry j
              ON j.org_id = a.org_id AND j.id = a.journal_entry_id
            LEFT JOIN ludy_finance.purchase_document d
              ON d.org_id = a.org_id AND d.id = a.purchase_document_id
            WHERE a.org_id = ${orgId}::uuid
              AND a.legal_entity_id = ANY(${activeEntityIds}::uuid[])
              AND a.status <> 'voided'
          ) ranked
          WHERE ranked.rn <= 501`.execute(trx).then((res) => res.rows),
      ]);

      const truncated =
        rawReceiptRows.some((r) => r.rn > 500) || rawFctRows.some((r) => r.rn > 500);
      const receiptRows = rawReceiptRows.filter((r) => r.rn <= 500);
      const fctRows = rawFctRows.filter((r) => r.rn <= 500);

      const doneSet = new Set(doneRows.map((r) => `${r.legal_entity_id}:${r.obligation}:${r.period}`));
      const supersededReceipts = new Set(
        receiptRows
          .map((r) => r.supersedes_receipt_id)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      );
      const receiptLatestByKey = new Map<string, string>();
      for (const r of receiptRows) {
        if (supersededReceipts.has(r.id)) continue;
        const rk = `${r.legal_entity_id}:${r.return_kind}:${r.period}`;
        const sub = String(r.submitted_on).slice(0, 10);
        const prev = receiptLatestByKey.get(rk);
        if (!prev || sub > prev) receiptLatestByKey.set(rk, sub);
      }
      const returnKindOf = (ob: TaxCalendarObligation, kind: string): string | null => {
        switch (ob) {
          case 'vat_return':
            return kind === 'household' ? 'vat_01_cnkd' : 'vat_01_gtgt';
          case 'pit_withholding':
            return 'pit_05_kk';
          case 'pit_finalization':
            return 'pit_05_qtt';
          case 'cit_finalization':
            return 'cit_03_tndn';
          case 'financial_statements':
            return 'fs_annual';
          case 'fct_withholding':
            return 'fct_01_ntnn';
          default:
            return null;
        }
      };

      const todayMs = Date.parse(`${todayVn}T00:00:00Z`);
      let overdueCount = 0;
      let dueSoon7dCount = 0;
      let dueSoon14dCount = 0;
      let dueSoon30dCount = 0;
      let fctOpenCount = 0;
      let totalOpenCount = 0;

      for (const ent of activeEntities) {
        const entCreatedVn = new Date(new Date(ent.created_at).getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
        for (const d of dues) {
          if (!ent.is_default && d.periodEnd < entCreatedVn) continue;
          if (doneSet.has(`${ent.id}:${d.obligation}:${d.period}`)) continue;
          const rk = returnKindOf(d.obligation, ent.kind);
          if (rk && receiptLatestByKey.has(`${ent.id}:${rk}:${d.period}`)) continue;
          const daysLeft = Math.round((Date.parse(`${d.dueDate}T00:00:00Z`) - todayMs) / 86_400_000);
          totalOpenCount += 1;
          if (daysLeft < 0) overdueCount += 1;
          if (daysLeft >= 0 && daysLeft <= 7) dueSoon7dCount += 1;
          if (daysLeft >= 0 && daysLeft <= 14) dueSoon14dCount += 1;
          if (daysLeft >= 0 && daysLeft <= 30) dueSoon30dCount += 1;
        }
      }

      const fctGroups = new Set<string>();
      for (const f of fctRows) {
        const dueDate = onOrAfterWorkingDay(addCalendarDays(f.event_date, 10));
        if (dueDate < overdueFloor || dueDate > toDate) continue;
        const directSub = receiptLatestByKey.get(`${f.legal_entity_id}:fct_01_ntnn:${f.period}`);
        const monthSub = receiptLatestByKey.get(`${f.legal_entity_id}:fct_01_ntnn:${f.event_date.slice(0, 7)}`);
        if ((directSub && directSub >= f.event_date) || (monthSub && monthSub >= f.event_date)) continue;
        const gk = `${f.legal_entity_id}:${f.period}:${dueDate}`;
        if (fctGroups.has(gk)) continue;
        fctGroups.add(gk);
        const daysLeft = Math.round((Date.parse(`${dueDate}T00:00:00Z`) - todayMs) / 86_400_000);
        fctOpenCount += 1;
        totalOpenCount += 1;
        if (daysLeft < 0) overdueCount += 1;
        if (daysLeft >= 0 && daysLeft <= 7) dueSoon7dCount += 1;
        if (daysLeft >= 0 && daysLeft <= 14) dueSoon14dCount += 1;
        if (daysLeft >= 0 && daysLeft <= 30) dueSoon30dCount += 1;
      }

      const band =
        overdueCount > 0 ? 'overdue' : dueSoon7dCount > 0 ? 'due_soon' : dueSoon30dCount > 0 ? 'attention' : 'clear';
      return {
        recordsReadCount: totalOpenCount,
        counts: {
          tax_calendar_has_data: true,
          tax_calendar_band: band,
          tax_overdue_count: overdueCount,
          tax_due_soon_7d_count: dueSoon7dCount,
          tax_due_soon_14d_count: dueSoon14dCount,
          tax_due_soon_30d_count: dueSoon30dCount,
          tax_fct_open_count: fctOpenCount,
          tax_total_open_count: totalOpenCount,
          tax_calendar_truncated: truncated,
        },
        summary: `Lịch thuế (${band}): ${overdueCount} mục quá hạn, ${dueSoon7dCount} sắp đến hạn trong 7 ngày, ${dueSoon30dCount} trong 30 ngày, ${fctOpenCount} mục thuế nhà thầu đang mở (chỉ số đếm tổng hợp, không tự nộp tờ khai).`,
        privateRead: false,
      };
    }
    case 'crm_sales_week': {
      const crm = await countModuleWork('crm');
      return {
        recordsReadCount: crm.pendingProposals + crm.recentActivities,
        counts: { crm_pending_proposals: crm.pendingProposals, crm_week_activities: crm.recentActivities },
        summary: `Bán hàng (CRM) 7 ngày qua: ${crm.pendingProposals} đề xuất chờ duyệt, ${crm.recentActivities} cập nhật khách hàng`,
        privateRead: false,
      };
    }
    case 'social_summary': {
      const social = await countModuleWork('social');
      return {
        recordsReadCount: social.pendingProposals + social.recentActivities,
        counts: { social_pending_proposals: social.pendingProposals, social_week_activities: social.recentActivities },
        summary: `Mạng xã hội 7 ngày qua: ${social.pendingProposals} đề xuất bài đăng chờ duyệt, ${social.recentActivities} hoạt động`,
        privateRead: false,
      };
    }
    case 'ads_summary': {
      const ads = await countModuleWork('ads');
      return {
        recordsReadCount: ads.pendingProposals + ads.recentActivities,
        counts: { ads_pending_proposals: ads.pendingProposals, ads_week_activities: ads.recentActivities },
        summary: `Quảng cáo 7 ngày qua: ${ads.pendingProposals} đề xuất chiến dịch chờ duyệt, ${ads.recentActivities} hoạt động`,
        privateRead: false,
      };
    }
    case 'projects_today': {
      const { rows } = await sql<{ open_tasks: string; overdue_tasks: string }>`
        SELECT
          (SELECT count(*)::text FROM ludy_kernel.task t
            WHERE t.org_id = ${orgId}::uuid
              AND t.status IN ('todo', 'in_progress', 'waiting', 'in_review')
              ${taskEntitySql}
              ${taskPrivateProjectSql}) AS open_tasks,
          (SELECT count(*)::text FROM ludy_kernel.task t
            WHERE t.org_id = ${orgId}::uuid
              AND t.status IN ('todo', 'in_progress', 'waiting', 'in_review')
              AND t.due IS NOT NULL
              AND t.due < pg_catalog.now()
              ${taskEntitySql}
              ${taskPrivateProjectSql}) AS overdue_tasks`.execute(trx);
      const openTasks = Number(rows[0]?.open_tasks ?? 0);
      const overdueTasks = Number(rows[0]?.overdue_tasks ?? 0);
      return {
        recordsReadCount: openTasks,
        counts: { projects_open_tasks: openTasks, projects_overdue_tasks: overdueTasks },
        summary: `Dự án và công việc: ${openTasks} việc đang mở (${overdueTasks} quá hạn)`,
        privateRead: false,
      };
    }
    case 'signals_open': {
      const { rows } = await sql<{ overdue_tasks: string; flagged_proposals: string; failed_files: string }>`
        SELECT
          (SELECT count(*)::text FROM ludy_kernel.task t
            WHERE t.org_id = ${orgId}::uuid
              AND t.status IN ('todo', 'in_progress', 'waiting', 'in_review')
              AND t.due IS NOT NULL
              AND t.due < pg_catalog.now()
              ${taskEntitySql}
              ${taskPrivateProjectSql}) AS overdue_tasks,
          (SELECT count(*)::text FROM ludy_kernel.proposal p
            WHERE p.org_id = ${orgId}::uuid
              AND p.status = 'pending'
              AND (
                (p.policy_flags IS NOT NULL AND pg_catalog.cardinality(p.policy_flags) > 0)
                OR p.created_at < pg_catalog.now() - interval '24 hours'
              )
              ${offFilterSql}
              ${proposalEntitySql}) AS flagged_proposals,
          (SELECT count(*)::text FROM ludy_kernel.file f
            WHERE f.org_id = ${orgId}::uuid
              AND f.hold_error IS NOT NULL
              AND f.created_at >= pg_catalog.now() - interval '7 days'
              ${fileEntitySql}) AS failed_files`.execute(trx);
      const overdueTasks = Number(rows[0]?.overdue_tasks ?? 0);
      const flaggedProposals = Number(rows[0]?.flagged_proposals ?? 0);
      const failedFiles = Number(rows[0]?.failed_files ?? 0);
      const total = overdueTasks + flaggedProposals + failedFiles;
      return {
        recordsReadCount: total,
        counts: {
          overdue_tasks: overdueTasks,
          flagged_proposals: flaggedProposals,
          failed_files: failedFiles,
        },
        summary: `Tín hiệu ưu tiên: ${total} cảnh báo (${overdueTasks} việc quá hạn, ${flaggedProposals} đề xuất cần xử lý sớm, ${failedFiles} tệp lỗi)`,
        privateRead: false,
      };
    }
    case 'hr_operations_pulse': {
      // Mark HR aggregate reads private so org-scoped finance.proposal.approve RLS
      // on mixed ledger-proposal runs can never expose owner/admin-only HR counts.
      if (offApps.has('hr')) {
        return {
          recordsReadCount: 0,
          counts: {
            hr_pending_approvals: 0,
            hr_probation_ending_30d: 0,
            hr_contract_expiring_30d: 0,
            hr_journey_gaps_pending: 0,
            hr_journey_gaps_overdue: 0,
          },
          summary: 'Nhịp vận hành nhân sự: ứng dụng Nhân sự đang tắt',
          privateRead: true,
        };
      }
      if (!options.allowHrPulse) {
        return {
          recordsReadCount: 0,
          counts: {
            hr_pending_approvals: 0,
            hr_probation_ending_30d: 0,
            hr_contract_expiring_30d: 0,
            hr_journey_gaps_pending: 0,
            hr_journey_gaps_overdue: 0,
          },
          summary: 'Nhịp vận hành nhân sự: chỉ chủ sở hữu hoặc quản trị viên mới xem tổng hợp này',
          privateRead: true,
        };
      }
      const asOfVn = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
      const leIds = targetLe !== null ? [targetLe] : restrictedIds !== null ? restrictedIds : null;
      const { rows } = await sql<{
        payload: {
          pendingApprovals: number;
          probationEnding30d: number;
          contractExpiring30d: number;
          journeyGapsPending: number;
          journeyGapsOverdue: number;
        };
      }>`SELECT ludy_hr.vy_routine_hr_pulse_counts(${orgId}::uuid, ${leIds}::uuid[], ${asOfVn}::date) AS payload`.execute(trx);
      const payload = rows[0]?.payload;
      const pendingApprovals = Number(payload?.pendingApprovals ?? 0);
      const probationEnding30d = Number(payload?.probationEnding30d ?? 0);
      const contractExpiring30d = Number(payload?.contractExpiring30d ?? 0);
      const journeyGapsPending = Number(payload?.journeyGapsPending ?? 0);
      const journeyGapsOverdue = Number(payload?.journeyGapsOverdue ?? 0);
      return {
        recordsReadCount: pendingApprovals + probationEnding30d + contractExpiring30d + journeyGapsPending,
        counts: {
          hr_pending_approvals: pendingApprovals,
          hr_probation_ending_30d: probationEnding30d,
          hr_contract_expiring_30d: contractExpiring30d,
          hr_journey_gaps_pending: journeyGapsPending,
          hr_journey_gaps_overdue: journeyGapsOverdue,
        },
        summary: `Nhịp vận hành nhân sự: ${pendingApprovals} đề xuất chờ duyệt, ${probationEnding30d} thử việc sắp hết hạn, ${contractExpiring30d} hợp đồng sắp hết hạn, ${journeyGapsPending} bước hành trình chưa xong (${journeyGapsOverdue} quá hạn)`,
        privateRead: true,
      };
    }
    case 'sign_ops_pulse': {
      // eSign envelopes are org-scoped (no legal_entity_id column); fail closed for entity-scoped
      // reads or callers so org-wide counts are never surfaced inside a branch-scoped view.
      if (offApps.has('sign') || !entityFilter.wholeOrg || entityFilter.targetLegalEntityId !== null) {
        return {
          recordsReadCount: 0,
          counts: {
            sign_upcoming_renewals: 0,
            sign_pending_post_seal: 0,
            sign_overdue_installments: 0,
            sign_stuck_viewed_48h: 0,
          },
          summary:
            'Vận hành ký kết: 0 hợp đồng sắp đến hạn gia hạn (30 ngày tới), 0 hồ sơ sau niêm phong đang chờ xử lý, 0 đợt thanh toán quá hạn, 0 hồ sơ đã xem chưa ký quá 48 giờ',
          privateRead: false,
        };
      }
      // Match modules/sign/src/pulse.ts (SIGN_STUCK_VIEWED_HOURS = 48) and modules/sign/src/installments.ts
      // (pending with due_date < today in Asia/Ho_Chi_Minh on signed contracts).
      const { rows } = await sql<{
        upcoming_renewals: string;
        pending_post_seal: string;
        overdue_installments: string;
        stuck_viewed_48h: string;
      }>`
        SELECT
          (SELECT count(*)::text
             FROM ludy_sign.envelope_obligation o
             JOIN ludy_sign.envelope e
               ON e.org_id = o.org_id AND e.id = o.envelope_id
            WHERE o.org_id = ${orgId}::uuid
              AND ludy_kernel.org_app_on(o.org_id, 'sign')
              AND o.status = 'confirmed'
              AND o.superseded_by_envelope_id IS NULL
              AND o.expiry_date IS NOT NULL
              AND e.status = 'completed'
              AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
              AND e.retained_org_visible IS DISTINCT FROM false
              AND o.expiry_date >= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
              AND o.expiry_date <= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 30) AS upcoming_renewals,
          (SELECT count(*)::text
             FROM ludy_sign.envelope e
             LEFT JOIN ludy_sign.envelope_post_seal_state s
               ON s.org_id = e.org_id AND s.envelope_id = e.id
            WHERE e.org_id = ${orgId}::uuid
              AND ludy_kernel.org_app_on(e.org_id, 'sign')
              AND e.status = 'completed'
              AND e.seal_status = 'sealed'
              AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
              AND e.retained_org_visible IS DISTINCT FROM false
              AND (s.ops_status IS NULL OR s.ops_status = 'pending')) AS pending_post_seal,
          (SELECT count(*)::text
             FROM ludy_sign.envelope_installment ei
             JOIN ludy_sign.envelope e
               ON e.org_id = ei.org_id AND e.id = ei.envelope_id
            WHERE ei.org_id = ${orgId}::uuid
              AND ludy_kernel.org_app_on(ei.org_id, 'sign')
              AND ei.status = 'pending'
              AND ei.due_date IS NOT NULL
              AND ei.due_date < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
              AND e.status = 'completed'
              AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
              AND e.retained_org_visible IS DISTINCT FROM false) AS overdue_installments,
          (SELECT count(*)::text
             FROM ludy_sign.envelope e
            WHERE e.org_id = ${orgId}::uuid
              AND ludy_kernel.org_app_on(e.org_id, 'sign')
              AND e.status IN ('sent', 'in_progress')
              AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
              AND e.retained_org_visible IS DISTINCT FROM false
              AND EXISTS (
                SELECT 1
                  FROM ludy_sign.signer st
                 WHERE st.org_id = e.org_id
                   AND st.envelope_id = e.id
                   AND st.signer_role != 'cc'
                   AND st.status = 'viewed'
                   AND st.viewed_at IS NOT NULL
                   AND st.viewed_at <= (pg_catalog.now() - interval '48 hours')
              )) AS stuck_viewed_48h`.execute(trx);
      const upcomingRenewals = Number(rows[0]?.upcoming_renewals ?? 0);
      const pendingPostSeal = Number(rows[0]?.pending_post_seal ?? 0);
      const overdueInstallments = Number(rows[0]?.overdue_installments ?? 0);
      const stuckViewed48h = Number(rows[0]?.stuck_viewed_48h ?? 0);
      return {
        recordsReadCount: upcomingRenewals + pendingPostSeal + overdueInstallments + stuckViewed48h,
        counts: {
          sign_upcoming_renewals: upcomingRenewals,
          sign_pending_post_seal: pendingPostSeal,
          sign_overdue_installments: overdueInstallments,
          sign_stuck_viewed_48h: stuckViewed48h,
        },
        summary: `Vận hành ký kết: ${upcomingRenewals} hợp đồng sắp đến hạn gia hạn (30 ngày tới), ${pendingPostSeal} hồ sơ sau niêm phong đang chờ xử lý, ${overdueInstallments} đợt thanh toán quá hạn, ${stuckViewed48h} hồ sơ đã xem chưa ký quá 48 giờ`,
        privateRead: false,
      };
    }
  }
}

export const vyRoutineDomainRead = defineQuery({
  name: 'kernel.vy.routine.domain_read',
  input: z.strictObject({
    domainRead: zVyRoutineDomainReadKey,
    legalEntityId: zId.nullable().optional(),
  }),
  access: EDIT_ROLES,
  memberVy: { reads: [] },
  handler: async (ctx: QueryContext, input): Promise<VyRoutineDomainReadResult> => {
    const scope = await callerEntityScope(ctx);
    const hasWholeOrg = scope.includes('*');
    const targetLe = input.legalEntityId ?? null;
    if (targetLe !== null && !hasWholeOrg && !scope.some((id) => id.toLowerCase() === targetLe.toLowerCase())) {
      throw new DomainError('FORBIDDEN', 403, 'Phạm vi pháp nhân không cho phép đọc dữ liệu này');
    }
    const offApps = new Set(await offAppsOf(ctx.trx, ctx.orgId));
    const { rows: ctxRows } = await sql<{
      actor: string | null;
      kind: string | null;
      role: string | null;
    }>`SELECT
         ludy_kernel.ctx_verified() ->> 'actor' AS actor,
         ludy_kernel.ctx_verified() ->> 'kind' AS kind,
         ludy_kernel.ctx_verified() ->> 'role' AS role`.execute(ctx.trx);
    const caller = ctxRows[0];
    return executeRoutineDomainReadSql(
      ctx.trx,
      ctx.orgId,
      input.domainRead,
      { wholeOrg: hasWholeOrg, allowedEntityIds: hasWholeOrg ? [] : scope, targetLegalEntityId: targetLe },
      offApps,
      {
        allowHrPulse:
          caller?.actor === 'agent' &&
          caller?.kind === 'member_vy' &&
          (caller?.role === 'owner' || caller?.role === 'admin'),
      },
    );
  },
});

export const vyRoutineDomainReadSystem = defineQuery({
  name: 'kernel.vy.routine.domain_read_system',
  input: z.strictObject({
    ownerUserId: zId,
    domainRead: zVyRoutineDomainReadKey,
    legalEntityId: zId.nullable().optional(),
  }),
  access: 'system',
  handler: async (ctx: QueryContext, input): Promise<VyRoutineDomainReadResult> => {
    requireSystem(ctx);
    const targetLe = input.legalEntityId ?? null;
    const eligibility = await assertOwnerEligibleForRoutine(ctx, input.ownerUserId, targetLe);
    if (!eligibility.eligible) {
      throw new DomainError('ROUTINE_OWNER_INELIGIBLE', 409, eligibility.message);
    }
    const ownerScope = await resolveMemberEntityScope(ctx, input.ownerUserId);
    const offApps = new Set(await offAppsOf(ctx.trx, ctx.orgId));
    return executeRoutineDomainReadSql(
      ctx.trx,
      ctx.orgId,
      input.domainRead,
      {
        wholeOrg: ownerScope.wholeOrg,
        allowedEntityIds: [...ownerScope.entityIds],
        targetLegalEntityId: targetLe,
      },
      offApps,
      { allowHrPulse: ownerScope.role === 'owner' || ownerScope.role === 'admin' },
    );
  },
});

// ---------------------------------------------------------------------------
// Slice 2 (#13531, Refs #13366): Add-on Coworker Halt Sync, Run Proposals Query & Settlement Hook
// ---------------------------------------------------------------------------

/**
 * Synchronizes add-on coworker disabling/revocation with active or paused `pause_routine` Vy routines.
 * Invoked via nested `ctx.run('kernel.vy.routine.halt_for_coworker', { coworkerKey })` from
 * `kernel.coworker.entitlement.set` (owner/admin) and `kernel.coworker.entitlement.reconcile` (system).
 */
export const vyRoutineHaltForCoworker = defineCommand({
  name: 'kernel.vy.routine.halt_for_coworker',
  input: z.strictObject({
    coworkerKey: z.enum(['finance', 'sales', 'marketing']),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  writes: [
    tableWrite(VY_ROUTINE_TABLES, 'ludy_kernel', 'vy_routine', [
      'status',
      'halt_reason',
      'next_run_at',
      'updated_at',
    ]),
    tableWrite(VY_ROUTINE_TABLES, 'ludy_kernel', 'vy_routine_run', [
      'status',
      'error_code',
      'lease_expires_at',
      'wake_deadline_at',
      'finished_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<{ haltedRoutines: number; haltedRuns: number }> => {
    const { rows: matched } = await sql<{ id: string }>`
      SELECT id
        FROM ludy_kernel.vy_routine
       WHERE org_id = ${ctx.orgId}::uuid
         AND status IN ('active', 'paused')
         AND unhired_policy = 'pause_routine'
         AND EXISTS (
           SELECT 1
             FROM pg_catalog.jsonb_array_elements(
               CASE WHEN pg_catalog.jsonb_typeof(coworker_plan) = 'array' THEN coworker_plan ELSE '[]'::jsonb END
             ) AS step
            WHERE step ->> 'coworkerKey' = ${input.coworkerKey}
         )
       ORDER BY id ASC
       FOR UPDATE`.execute(ctx.trx);

    if (matched.length === 0) {
      ctx.audit({ coworker_key: input.coworkerKey, halted_routines: 0, halted_runs: 0 });
      return { haltedRoutines: 0, haltedRuns: 0 };
    }

    const routineIds = matched.map((r) => r.id);
    await ctx.trx
      .updateTable('ludy_kernel.vy_routine')
      .set({
        status: 'halted_permission',
        halt_reason: 'coworker_disabled',
        next_run_at: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', routineIds)
      .execute();

    const haltedRunResult = await ctx.trx
      .updateTable('ludy_kernel.vy_routine_run')
      .set({
        status: 'halted',
        error_code: 'COWORKER_DISABLED',
        lease_expires_at: null,
        wake_deadline_at: null,
        finished_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('routine_id', 'in', routineIds)
      .where('status', 'in', ['queued', 'running'])
      .executeTakeFirst();

    const haltedRuns = Number(haltedRunResult.numUpdatedRows ?? 0);
    ctx.audit({
      coworker_key: input.coworkerKey,
      halted_routines: routineIds.length,
      halted_runs: haltedRuns,
    });
    return { haltedRoutines: routineIds.length, haltedRuns };
  },
});

/**
 * Shared settlement hook invoked at the end of `kernel.proposal.approve`, `kernel.proposal.reject`,
 * and `kernel.proposal.expire`. Appends a `human_decision` (or `completed` on expiry) `vy_activity_step`
 * on any linked `routine_run` and transitions `vy_routine_run.status` from `'waiting_approval'` to
 * `'completed'` once zero pending proposals remain on that run.
 */
export async function settleRoutineRunForProposal(
  trx: Transaction<Database>,
  input: {
    proposalId: string;
    outcome: 'approved' | 'rejected' | 'expired';
    actorType: 'user' | 'system';
    actorId: string | null;
  },
): Promise<number> {
  const { rows: available } = await sql<{ exists: boolean }>`
    SELECT pg_catalog.to_regprocedure('ludy_kernel.vy_routine_run_settle_proposal(uuid,text,text,uuid)') IS NOT NULL AS exists`.execute(trx);
  if (!available[0]?.exists) return 0;

  const { rows } = await sql<{ completed: number }>`
    SELECT ludy_kernel.vy_routine_run_settle_proposal(
      ${input.proposalId}::uuid,
      ${input.outcome}::text,
      ${input.actorType}::text,
      ${input.actorId}::uuid
    ) AS completed`.execute(trx);
  return Number(rows[0]?.completed ?? 0);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractRoutineProposalPreview(
  kind: string,
  payload: unknown,
  orgBookCurrency: string,
): {
  total: string | null;
  currency: string | null;
  issueDate: string | null;
  sellerName: string | null;
  failedChecks: number;
  warnChecks: number;
  anomalyChecks: number;
  signatureStatus: SignatureStatus | null;
} {
  if (!isPlainRecord(payload)) {
    return {
      total: null,
      currency: null,
      issueDate: null,
      sellerName: null,
      failedChecks: 0,
      warnChecks: 0,
      anomalyChecks: 0,
      signatureStatus: null,
    };
  }
  const invoice = isPlainRecord(payload.invoice) ? payload.invoice : null;
  const rawTotal = TOP_LEVEL_TOTAL_KINDS.has(kind)
    ? payload.total
    : kind === SUPPLIER_PAYMENT_KIND
      ? payload.amount
      : kind === VY_LY_DRAFT_PROPOSAL_KIND
        ? payload.totalAmount
        : invoice?.total;
  const totalStr = typeof rawTotal === 'string' ? rawTotal.trim().slice(0, 30) : null;
  const total = totalStr && zMoney.safeParse(totalStr).success ? totalStr : null;

  const rawCurrency = PAYLOAD_CURRENCY_KINDS.has(kind)
    ? payload.currency
    : kind === PURCHASE_KIND
      ? invoice?.currency
      : payload.currency;
  const trimmedCurrency =
    typeof rawCurrency === 'string' && rawCurrency.trim().length > 0
      ? rawCurrency.trim().slice(0, 10).toUpperCase()
      : null;
  const hasConvertedForeign = kind === PURCHASE_KIND && isPlainRecord(invoice?.foreign);
  const currency =
    total === null
      ? trimmedCurrency
      : hasConvertedForeign
        ? orgBookCurrency
        : (trimmedCurrency ?? orgBookCurrency);

  const rawDate = TOP_LEVEL_TOTAL_KINDS.has(kind)
    ? payload.date
    : kind === VY_LY_DRAFT_PROPOSAL_KIND
      ? payload.asOfDate
      : invoice?.issueDate;
  const dateStr = typeof rawDate === 'string' ? rawDate.trim().slice(0, 10) : null;
  const issueDate = dateStr && zLocalDate.safeParse(dateStr).success ? dateStr : null;

  const sellerObj = isPlainRecord(payload.seller)
    ? payload.seller
    : isPlainRecord(invoice?.seller)
      ? invoice.seller
      : null;
  const rawSellerName = sellerObj?.name;
  const sellerName =
    typeof rawSellerName === 'string' && rawSellerName.trim().length > 0
      ? rawSellerName.trim().slice(0, 500)
      : null;

  let failedChecks = 0;
  let warnChecks = 0;
  let anomalyChecks = 0;
  if (Array.isArray(payload.checks)) {
    for (const check of payload.checks) {
      if (!isPlainRecord(check)) continue;
      if (check.status === 'fail') failedChecks += 1;
      else if (check.status === 'warn') warnChecks += 1;
      if (typeof check.id === 'string' && check.id.startsWith(ANOMALY_CHECK_PREFIX)) {
        anomalyChecks += 1;
      }
    }
  }

  let signatureStatus: SignatureStatus | null = null;
  if (kind === PURCHASE_KIND) {
    const sigObj = isPlainRecord(payload.signature) ? payload.signature : null;
    const parsedSig = zSignatureStatus.safeParse(sigObj?.status);
    signatureStatus = parsedSig.success ? parsedSig.data : null;
    if (payload.extractionMethod === 'einvoice_xml' && signatureStatus !== 'verified') {
      signatureStatus = 'unverified';
    }
  }

  return {
    total,
    currency,
    issueDate,
    sellerName,
    failedChecks,
    warnChecks,
    anomalyChecks,
    signatureStatus,
  };
}

export const vyRoutineRunProposals = defineQuery({
  name: 'kernel.vy.routine.run.proposals',
  input: zVyRoutineRunProposalsInput,
  access: ALL_ROLES,
  handler: async (ctx: QueryContext, input): Promise<VyRoutineRunProposalsResult> => {
    const run = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!run) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy lượt chạy định kỳ');
    }

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('base_currency')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const orgBookCurrency =
      typeof tenant?.base_currency === 'string' && tenant.base_currency.trim().length > 0
        ? tenant.base_currency.trim().toUpperCase()
        : 'VND';

    const linkedRows = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run_proposal as rrp')
      .innerJoin('ludy_kernel.proposal as p', (join) =>
        join.onRef('p.org_id', '=', 'rrp.org_id').onRef('p.id', '=', 'rrp.proposal_id'),
      )
      .select([
        'rrp.step_id as step_id',
        'rrp.coworker_key as coworker_key',
        'p.id as id',
        'p.kind as kind',
        'p.command as command',
        'p.status as status',
        'p.title as title',
        'p.revision as revision',
        'p.legal_entity_id as legal_entity_id',
        'p.payload as payload',
        'p.eligible_approvers as eligible_approvers',
        'p.authors as authors',
        'p.co_authors as co_authors',
        'p.created_at as created_at',
        'p.decided_at as decided_at',
      ])
      .where('rrp.org_id', '=', ctx.orgId)
      .where('rrp.routine_run_id', '=', input.runId)
      .orderBy('rrp.created_at', 'asc')
      .orderBy('rrp.id', 'asc')
      .limit(MAX_BULK_APPROVE)
      .execute();

    const batchEligibleItems: VyRoutineRunProposalItem[] = [];
    const singleReviewItems: VyRoutineRunProposalItem[] = [];
    const decidedItems: VyRoutineRunProposalItem[] = [];

    for (const row of linkedRows) {
      const redactedVyLyDraft = isRedactedVyLyDraft(row.kind, ctx.role);
      const preview = redactedVyLyDraft
        ? {
            total: null,
            currency: null,
            issueDate: null,
            sellerName: null,
            failedChecks: 0,
            warnChecks: 0,
            anomalyChecks: 0,
            signatureStatus: null,
          }
        : extractRoutineProposalPreview(row.kind, row.payload, orgBookCurrency);
      const isSingleApprovalOnly = SINGLE_APPROVAL_SET.has(row.command);
      let canApprove = false;
      let approveRefusalCode: string | null = null;
      if (row.status === 'pending' && ctx.actor.type === 'user') {
        const decision = await decideApproval(
          ctx.trx,
          ctx.orgId,
          ctx.actor,
          {
            command: row.command,
            status: row.status,
            eligible_approvers: row.eligible_approvers,
            authors: row.authors,
            co_authors: row.co_authors,
          },
          { lock: false },
        );
        if (decision.reason === 'ok') {
          canApprove = true;
        } else {
          approveRefusalCode =
            decision.reason === 'four_eyes' ? 'FOUR_EYES_REQUIRED' : 'NOT_ELIGIBLE';
        }
      }

      const item: VyRoutineRunProposalItem = {
        id: row.id,
        kind: row.kind,
        command: row.command,
        status: row.status,
        title: redactedVyLyDraft ? VY_LY_DRAFT_REDACTED_TITLE : row.title,
        revision: row.revision,
        coworkerKey: row.coworker_key,
        stepId: row.step_id,
        legalEntityId: row.legal_entity_id,
        total: preview.total,
        currency: preview.currency,
        issueDate: preview.issueDate,
        sellerName: preview.sellerName,
        failedChecks: preview.failedChecks,
        warnChecks: preview.warnChecks,
        anomalyChecks: preview.anomalyChecks,
        signatureStatus: preview.signatureStatus,
        isSingleApprovalOnly,
        canApprove,
        approveRefusalCode,
        createdAt: toIso(row.created_at),
        decidedAt: toIsoOrNull(row.decided_at),
      };

      if (row.status !== 'pending') {
        decidedItems.push(item);
      } else if (
        !isSingleApprovalOnly &&
        preview.anomalyChecks === 0 &&
        preview.failedChecks === 0 &&
        canApprove
      ) {
        batchEligibleItems.push(item);
      } else {
        singleReviewItems.push(item);
      }
    }

    const requiresStepUp =
      batchEligibleItems.length > 0 || singleReviewItems.some((item) => item.canApprove);

    return {
      runId: run.id,
      runStatus: run.status,
      batchEligibleItems,
      singleReviewItems,
      decidedItems,
      requiresStepUp,
    };
  },
});

export interface VyRoutineDraftParseGate {
  readonly canUseVy: boolean;
  readonly canCreateRoutine: boolean;
  readonly aiStopped: boolean;
  readonly aiBudgetSpent: boolean;
}

export const vyRoutineDraftParseGate = defineQuery({
  name: 'kernel.vy.routine.draft_parse_gate',
  input: z.strictObject({}),
  access: ALL_ROLES,
  handler: async (ctx: QueryContext): Promise<VyRoutineDraftParseGate> => {
    const userId = requireUser(ctx);
    const { rows } = await sql<{ vy_use: boolean; stopped: boolean; spent: boolean }>`
      WITH member_vy AS (
        SELECT a.id
        FROM ludy_kernel.agent a
        WHERE a.org_id = ${ctx.orgId}::uuid
          AND a.kind = 'member_vy'
          AND a.member_user_id = ${userId}::uuid
        LIMIT 1
      ),
      gm_targets AS (
        SELECT 'gm'::text AS target
        UNION
        SELECT pg_catalog.lower(e.id::text)
        FROM ludy_kernel.org_coworker_entitlement e
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.coworker_key = 'gm'
        UNION
        SELECT pg_catalog.lower(e.external_agent_id)
        FROM ludy_kernel.org_coworker_entitlement e
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.coworker_key = 'gm'
          AND e.external_agent_id IS NOT NULL
        UNION
        SELECT pg_catalog.lower(e.external_grant_id)
        FROM ludy_kernel.org_coworker_entitlement e
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.coworker_key = 'gm'
          AND e.external_grant_id IS NOT NULL
      )
      SELECT
        ludy_kernel.ctx_vy_use() AS vy_use,
        (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid
              AND k.released_at IS NULL
              AND (
                k.scope = 'org'
                OR (k.scope = 'module' AND k.target = 'kernel')
                OR (k.scope = 'agent' AND k.target = (SELECT mv.id::text FROM member_vy mv))
                OR (k.scope = 'agent' AND pg_catalog.lower(k.target) IN (SELECT gt.target FROM gm_targets gt))
              )
          )
        ) AS stopped,
        ludy_kernel.ai_budget_exhausted(
          ${ctx.orgId}::uuid,
          'kernel',
          (SELECT mv.id FROM member_vy mv)
        ) AS spent
    `.execute(ctx.trx);
    const row = rows[0];
    if (row?.vy_use !== true) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn chưa được cấp quyền sử dụng Vy');
    }
    return {
      canUseVy: true,
      canCreateRoutine: ctx.role !== 'viewer',
      aiStopped: row.stopped === true,
      aiBudgetSpent: row.spent === true,
    };
  },
});

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() in commands.ts / queries.ts.
export const vyRoutineCommands: CommandDef<any, any>[] = [
  vyRoutineCreate,
  vyRoutineUpdate,
  vyRoutineEnable,
  vyRoutinePause,
  vyRoutineArchive,
  vyRoutineRunNow,
  vyRoutineClaimTick,
  vyRoutineReclaimStale,
  vyRoutineDeferBusy,
  vyRoutineRecordStep,
  vyRoutineFinishRun,
  vyRoutineHaltSystem,
  vyRoutineHaltForCoworker,
  vyRoutineLinkProposalSystem,
  createTaskFromRoutineRun,
];

export const vyRoutineMcpWriteCommands = [mcpRoutineStepRecord, mcpRoutineLinkProposal];

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() in queries.ts.
export const vyRoutineQueries: QueryDef<any, any>[] = [
  vyRoutineList,
  vyRoutineGet,
  vyRoutineRunsList,
  vyRoutineRunDetail,
  vyRoutineRunProposals,
  vyRoutineDomainRead,
  vyRoutineDomainReadSystem,
  vyRoutineDraftParseGate,
];
