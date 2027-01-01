// SPDX-License-Identifier: AGPL-3.0-only
// Vy Workspace v2 structured activity timeline helpers and read queries (#13278, #13279, Refs #13271;
// docs/plan/vy-workspace-v2.md sections 3.3 and 4).
// Every write to ludy_kernel.vy_activity_step locks its parent first on the caller's command transaction (trx):
//   - task and proposal: SELECT ... FOR UPDATE under caller RLS;
//   - external_mcp_action: transaction-scoped advisory lock (synchronized with the AFTER DELETE cleanup trigger
//     under READ COMMITTED) followed by plain SELECT under caller SELECT RLS so ordinary member proposers can
//     append steps without loosening external_mcp_action_proposal_update RLS and without orphan races.
// Note: apply_tenant_rls installs agent_write_guard on vy_activity_step, so org-chart agent contexts cannot write
// directly; steps with actor_type = 'agent' are recorded by worker/system contexts on the agent's behalf.
import { sql } from 'kysely';
import { z } from 'zod';
import { vyLyDraftTitleForRole } from './vy-ly-draft-redaction.ts';
import {
  COWORKER_BY_MODULE,
  COWORKER_ROSTER,
  isTodayAnnotation,
  todayCoworkerKey,
  zId,
  zVyActivityDetailInput,
  zVyActivityListInput,
  type CoworkerKey,
  type ExternalMcpProposalView,
  type HrActionFeedResult,
  type InboxDetail,
  type InboxItem,
  type TaskStatus,
  type TodayList,
  type VyActivityDetailResult,
  type VyActivityGroup,
  type VyActivityItem,
  type VyActivityLifecycleStatus,
  type VyActivityListResult,
  type VySourceRecord,
  type VyTimelineStep,
} from '@ludy/kernel-contract';
import type {
  MemberRole,
  VyActivityActorType,
  VyActivityCoworkerKey,
  VyActivityDelegationStatus,
  VyActivityStepKind,
  VyActivityStepStatus,
  VyActivitySubjectType,
} from '@ludy/db';
import { DomainError, defineQuery, type CommandContext, type QueryContext, type QueryDef } from '@ludy/kernel-runtime';
import { acquireAdvisoryXactLock, advisoryLockKey } from './advisory-lock.ts';
import { proposalOfApp } from './org-apps.ts';
import {
  resolveVyChannelScope,
  vyChannelProposalMatchSql,
  vyChannelTaskMatchSql,
  type ResolvedVyChannelScope,
} from './vy-channels.ts';

export const VY_ACTIVITY_SUMMARY_MAX = 300;
export const VY_ACTIVITY_DETAIL_MAX_KEYS = 16;

const VY_ACTIVITY_DETAIL_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const VY_ACTIVITY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VY_ACTIVITY_ISO_TS_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2}))?$/;
// IDs, codes, enum tokens, and ISO timestamps only: no whitespace, '@', or free-text prose.
const VY_ACTIVITY_DETAIL_CODE_RE = /^[A-Za-z0-9_.:/-]{1,80}$/;

const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ACTIVITY_TASK_LIMIT = 50;
const ACTIVITY_COMPLETED_TASK_LIMIT = 30;
const ACTIVITY_PROPOSAL_LIMIT = 50;
const ACTIVITY_DECIDED_PROPOSAL_LIMIT = 20;
const ACTIVITY_EXTERNAL_MCP_LIMIT = 20;
const ACTIVITY_ROUTINE_RUN_LIMIT = 20;
const ACTIVITY_TIMELINE_LIMIT = 100;

export interface AppendVyActivityStepInput {
  orgId: string;
  subjectType: VyActivitySubjectType;
  subjectId: string;
  kind: VyActivityStepKind;
  status: VyActivityStepStatus;
  coworkerKey?: VyActivityCoworkerKey | null;
  actorType: VyActivityActorType;
  actorId?: string | null;
  summary: string;
  /** Structured metadata: IDs, codes, and counts only (never raw PII or message text). */
  detail?: Record<string, unknown>;
  occurredAt?: Date | string;
  delegatedFromCoworker?: VyActivityCoworkerKey | null;
  delegatedToCoworker?: VyActivityCoworkerKey | null;
  delegationStatus?: VyActivityDelegationStatus | null;
  recordsReadCount?: number | null;
  tokenCost?: number | null;
}

export interface UpdateVyActivityStepInput {
  orgId: string;
  subjectType: VyActivitySubjectType;
  subjectId: string;
  stepId: string;
  status?: VyActivityStepStatus;
  summary?: string;
  detail?: Record<string, unknown>;
  delegationStatus?: VyActivityDelegationStatus | null;
  recordsReadCount?: number | null;
  tokenCost?: number | null;
}

export interface VyActivityStepRow {
  id: string;
  orgId: string;
  subjectType: VyActivitySubjectType;
  subjectId: string;
  stepOrder: number;
  kind: VyActivityStepKind;
  status: VyActivityStepStatus;
  coworkerKey: VyActivityCoworkerKey | null;
  actorType: VyActivityActorType;
  actorId: string | null;
  summary: string;
  detail: Record<string, unknown>;
  occurredAt: Date;
  delegatedFromCoworker: VyActivityCoworkerKey | null;
  delegatedToCoworker: VyActivityCoworkerKey | null;
  delegationStatus: VyActivityDelegationStatus | null;
  recordsReadCount: number | null;
  tokenCost: number | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertSafeVyActivityDetail(detail: Record<string, unknown>): void {
  const entries = Object.entries(detail);
  if (entries.length > VY_ACTIVITY_DETAIL_MAX_KEYS) {
    throw new DomainError('VALIDATION', 400, `Trường detail chỉ được chứa tối đa ${VY_ACTIVITY_DETAIL_MAX_KEYS} khóa`);
  }
  for (const [key, value] of entries) {
    if (!VY_ACTIVITY_DETAIL_KEY_RE.test(key)) {
      throw new DomainError('VALIDATION', 400, 'Khóa trong trường detail của bước hoạt động không hợp lệ');
    }
    if (value === null || typeof value === 'boolean') continue;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        throw new DomainError('VALIDATION', 400, 'Giá trị số trong trường detail phải hữu hạn');
      }
      continue;
    }
    if (typeof value === 'string') {
      if (VY_ACTIVITY_UUID_RE.test(value) || VY_ACTIVITY_ISO_TS_RE.test(value)) continue;
      const digitCount = value.replace(/[^0-9]/g, '').length;
      if (!VY_ACTIVITY_DETAIL_CODE_RE.test(value) || digitCount >= 10) {
        throw new DomainError(
          'VALIDATION',
          400,
          'Trường detail chỉ lưu mã định danh, mã trạng thái hoặc số lượng, không chứa văn bản tự do hoặc dữ liệu cá nhân',
        );
      }
      continue;
    }
    throw new DomainError('VALIDATION', 400, 'Trường detail chỉ chấp nhận giá trị đơn (mã, số, boolean hoặc null)');
  }
}

/**
 * Acquires the canonical parent-first serialization lock inside `trx` under the caller's RLS context.
 * Returns true if the parent row exists and is visible/lockable to the caller; false otherwise.
 */
export async function lockVyActivityParent(
  trx: CommandContext['trx'],
  orgId: string,
  subjectType: VyActivitySubjectType,
  subjectId: string,
): Promise<boolean> {
  if (subjectType === 'task') {
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM ludy_kernel.task
       WHERE org_id = ${orgId}::uuid AND id = ${subjectId}::uuid
       FOR UPDATE`.execute(trx);
    return rows.length === 1;
  }
  if (subjectType === 'proposal') {
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM ludy_kernel.proposal
       WHERE org_id = ${orgId}::uuid AND id = ${subjectId}::uuid
       FOR UPDATE`.execute(trx);
    return rows.length === 1;
  }
  if (subjectType === 'external_mcp_action') {
    // PostgreSQL applies UPDATE RLS to SELECT ... FOR [KEY] SHARE, which would exclude ordinary member proposers
    // under external_mcp_action_proposal_update. Instead, serialize via the canonical per-subject advisory lock
    // paired with vy_activity_step_cleanup_on_parent_delete() under READ COMMITTED, then verify parent visibility
    // with plain SELECT (enforcing external_mcp_action_proposal_select RLS).
    const { rows: isoRows } = await sql<{ iso: string }>`SELECT pg_catalog.current_setting('transaction_isolation') AS iso`.execute(trx);
    const iso = isoRows[0]?.iso;
    if (iso !== 'read committed') {
      throw new DomainError('CONFLICT', 409, 'Giao dịch cần ở mức READ COMMITTED để ghi bước hoạt động MCP ngoài', {
        isolation: iso ?? 'unknown',
      });
    }
    await acquireAdvisoryXactLock(
      trx,
      advisoryLockKey('ludy.vy_activity', orgId.toLowerCase(), 'external_mcp_action', subjectId.toLowerCase()),
    );
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM ludy_kernel.external_mcp_action_proposal
       WHERE org_id = ${orgId}::uuid AND id = ${subjectId}::uuid`.execute(trx);
    return rows.length === 1;
  }
  if (subjectType === 'routine_run') {
    // Serialize with vy_activity_step_cleanup_on_parent_delete() under READ COMMITTED via advisory lock,
    // then verify parent visibility via plain SELECT under vy_routine_run_parent_visibility RLS (so MCP engage-write
    // contexts can append bounded steps without requiring UPDATE RLS on vy_routine_run).
    const { rows: isoRows } = await sql<{ iso: string }>`SELECT pg_catalog.current_setting('transaction_isolation') AS iso`.execute(trx);
    const iso = isoRows[0]?.iso;
    if (iso !== 'read committed') {
      throw new DomainError('CONFLICT', 409, 'Giao dịch cần ở mức READ COMMITTED để ghi bước hoạt động lịch chạy Vy', {
        isolation: iso ?? 'unknown',
      });
    }
    await acquireAdvisoryXactLock(
      trx,
      advisoryLockKey('ludy.vy_activity', orgId.toLowerCase(), 'routine_run', subjectId.toLowerCase()),
    );
    const { rows } = await sql<{ id: string }>`
      SELECT id FROM ludy_kernel.vy_routine_run
       WHERE org_id = ${orgId}::uuid AND id = ${subjectId}::uuid`.execute(trx);
    return rows.length === 1;
  }
  throw new DomainError('VALIDATION', 400, 'Loại đối tượng bước hoạt động không hợp lệ');
}

/**
 * Locks the parent subject row, allocates the next monotonic step_order, and inserts one
 * ludy_kernel.vy_activity_step row on `trx`. Fails closed with NOT_FOUND if the parent is absent or outside RLS.
 */
export async function appendVyActivityStep(
  trx: CommandContext['trx'],
  input: AppendVyActivityStepInput,
): Promise<VyActivityStepRow> {
  const summary = input.summary.trim();
  if (summary.length === 0 || summary.length > VY_ACTIVITY_SUMMARY_MAX) {
    throw new DomainError('VALIDATION', 400, `Tóm tắt bước hoạt động phải từ 1 đến ${VY_ACTIVITY_SUMMARY_MAX} ký tự`);
  }
  const detail = input.detail ?? {};
  if (!isPlainObject(detail)) {
    throw new DomainError('VALIDATION', 400, 'Trường detail của bước hoạt động phải là đối tượng JSON');
  }
  assertSafeVyActivityDetail(detail);

  const locked = await lockVyActivityParent(trx, input.orgId, input.subjectType, input.subjectId);
  if (!locked) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy đối tượng hoạt động hoặc bạn không có quyền cập nhật');
  }

  const { rows: maxRows } = await sql<{ next_order: number }>`
    SELECT COALESCE(MAX(step_order), 0) + 1 AS next_order
      FROM ludy_kernel.vy_activity_step
     WHERE org_id = ${input.orgId}::uuid
       AND subject_type = ${input.subjectType}
       AND subject_id = ${input.subjectId}::uuid`.execute(trx);
  const stepOrder = Number(maxRows[0]?.next_order ?? 1);

  const inserted = await trx
    .insertInto('ludy_kernel.vy_activity_step')
    .values({
      org_id: input.orgId,
      subject_type: input.subjectType,
      subject_id: input.subjectId,
      step_order: stepOrder,
      kind: input.kind,
      status: input.status,
      coworker_key: input.coworkerKey ?? null,
      actor_type: input.actorType,
      actor_id: input.actorId ?? null,
      summary,
      detail: JSON.stringify(detail),
      ...(input.occurredAt !== undefined ? { occurred_at: input.occurredAt } : {}),
      ...(input.delegatedFromCoworker !== undefined ? { delegated_from_coworker: input.delegatedFromCoworker } : {}),
      ...(input.delegatedToCoworker !== undefined ? { delegated_to_coworker: input.delegatedToCoworker } : {}),
      ...(input.delegationStatus !== undefined ? { delegation_status: input.delegationStatus } : {}),
      ...(input.recordsReadCount !== undefined ? { records_read_count: input.recordsReadCount } : {}),
      ...(input.tokenCost !== undefined ? { tokens_used: input.tokenCost } : {}),
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  return {
    id: inserted.id,
    orgId: inserted.org_id,
    subjectType: inserted.subject_type,
    subjectId: inserted.subject_id,
    stepOrder: inserted.step_order,
    kind: inserted.kind,
    status: inserted.status,
    coworkerKey: inserted.coworker_key,
    actorType: inserted.actor_type,
    actorId: inserted.actor_id,
    summary: inserted.summary,
    detail: isPlainObject(inserted.detail) ? inserted.detail : {},
    occurredAt: inserted.occurred_at,
    delegatedFromCoworker: inserted.delegated_from_coworker,
    delegatedToCoworker: inserted.delegated_to_coworker,
    delegationStatus: inserted.delegation_status,
    recordsReadCount: inserted.records_read_count,
    tokenCost: inserted.tokens_used,
  };
}

/**
 * Updates an existing vy_activity_step in place after locking its parent subject row under caller RLS.
 */
export async function updateVyActivityStep(
  trx: CommandContext['trx'],
  input: UpdateVyActivityStepInput,
): Promise<VyActivityStepRow> {
  let summary: string | undefined;
  if (input.summary !== undefined) {
    summary = input.summary.trim();
    if (summary.length === 0 || summary.length > VY_ACTIVITY_SUMMARY_MAX) {
      throw new DomainError('VALIDATION', 400, `Tóm tắt bước hoạt động phải từ 1 đến ${VY_ACTIVITY_SUMMARY_MAX} ký tự`);
    }
  }
  if (input.detail !== undefined) {
    if (!isPlainObject(input.detail)) {
      throw new DomainError('VALIDATION', 400, 'Trường detail của bước hoạt động phải là đối tượng JSON');
    }
    assertSafeVyActivityDetail(input.detail);
  }
  const locked = await lockVyActivityParent(trx, input.orgId, input.subjectType, input.subjectId);
  if (!locked) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy đối tượng hoạt động hoặc bạn không có quyền cập nhật');
  }
  const updated = await trx
    .updateTable('ludy_kernel.vy_activity_step')
    .set({
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(input.detail !== undefined ? { detail: JSON.stringify(input.detail) } : {}),
      ...(input.delegationStatus !== undefined ? { delegation_status: input.delegationStatus } : {}),
      ...(input.recordsReadCount !== undefined ? { records_read_count: input.recordsReadCount } : {}),
      ...(input.tokenCost !== undefined ? { tokens_used: input.tokenCost } : {}),
    })
    .where('org_id', '=', input.orgId)
    .where('subject_type', '=', input.subjectType)
    .where('subject_id', '=', input.subjectId)
    .where('id', '=', input.stepId)
    .returningAll()
    .executeTakeFirst();
  if (!updated) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy bước hoạt động cần cập nhật');
  }
  return {
    id: updated.id,
    orgId: updated.org_id,
    subjectType: updated.subject_type,
    subjectId: updated.subject_id,
    stepOrder: updated.step_order,
    kind: updated.kind,
    status: updated.status,
    coworkerKey: updated.coworker_key,
    actorType: updated.actor_type,
    actorId: updated.actor_id,
    summary: updated.summary,
    detail: isPlainObject(updated.detail) ? updated.detail : {},
    occurredAt: updated.occurred_at,
    delegatedFromCoworker: updated.delegated_from_coworker,
    delegatedToCoworker: updated.delegated_to_coworker,
    delegationStatus: updated.delegation_status,
    recordsReadCount: updated.records_read_count,
    tokenCost: updated.tokens_used,
  };
}

/**
 * Same as appendVyActivityStep, but no-ops cleanly when running current code against a pre-migration
 * schema that predates ludy_kernel.vy_activity_step (e.g. migration-upgrade DB tests).
 */
export async function appendVyActivityStepIfAvailable(
  trx: CommandContext['trx'],
  input: AppendVyActivityStepInput,
): Promise<VyActivityStepRow | null> {
  const { rows } = await sql<{ exists: boolean }>`
    SELECT pg_catalog.to_regclass('ludy_kernel.vy_activity_step') IS NOT NULL AS exists`.execute(trx);
  if (!rows[0]?.exists) return null;
  return appendVyActivityStep(trx, input);
}

// ---------------------------------------------------------------------------------------------------------------
// Unified Activity/Tasks lifecycle read queries (docs/plan/vy-workspace-v2.md section 4, #13279)
// ---------------------------------------------------------------------------------------------------------------

const zProposalSourceRef = z.object({ type: z.literal('kernel.proposal'), id: zId });

function requireUser(ctx: QueryContext): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  }
  return ctx.actor.userId;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  return value == null ? null : toIso(value);
}

function truncateSummary(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= VY_ACTIVITY_SUMMARY_MAX) return cleaned || '...';
  return `${cleaned.slice(0, VY_ACTIVITY_SUMMARY_MAX - 1)}…`;
}

function coworkerKeyForModule(moduleName: string | null | undefined): CoworkerKey {
  if (moduleName && Object.hasOwn(COWORKER_BY_MODULE, moduleName)) {
    return COWORKER_BY_MODULE[moduleName]!;
  }
  return 'gm';
}

function coworkerKeyForProposalKind(kind: string): CoworkerKey {
  if (kind.startsWith('finance.') || kind.startsWith('hr.')) return 'finance';
  if (kind.startsWith('social.') || kind.startsWith('ads.') || kind.startsWith('email.')) return 'marketing';
  if (kind.startsWith('crm.') || kind.startsWith('kernel.conversation')) return 'sales';
  if (kind.startsWith('analytics.')) return 'analytics';
  return 'gm';
}

function resolveCoworkerName(
  key: CoworkerKey | null,
  roster: Readonly<Record<string, string>>,
  overrideName?: string | null,
): string | null {
  if (overrideName && overrideName.trim().length > 0) return overrideName.trim();
  if (!key) return null;
  return roster[key] ?? COWORKER_ROSTER[key] ?? null;
}

function mapTaskLifecycle(
  status: string,
  runStatus: string | null,
  hasPendingProposal: boolean,
): { group: VyActivityGroup; lifecycleStatus: VyActivityLifecycleStatus } {
  if (status === 'done') return { group: 'completed', lifecycleStatus: 'completed' };
  if (status === 'cancelled') return { group: 'completed', lifecycleStatus: 'dismissed' };
  if (runStatus === 'failed') return { group: 'active', lifecycleStatus: 'failed' };
  if (hasPendingProposal || status === 'in_review') {
    return { group: 'active', lifecycleStatus: 'ready_for_review' };
  }
  if (status === 'in_progress') return { group: 'active', lifecycleStatus: 'working' };
  if (status === 'waiting') return { group: 'active', lifecycleStatus: 'needs_attention' };
  return { group: 'active', lifecycleStatus: 'started' };
}

function mapProposalLifecycle(status: string): { group: VyActivityGroup; lifecycleStatus: VyActivityLifecycleStatus } {
  if (status === 'pending') return { group: 'active', lifecycleStatus: 'ready_for_review' };
  if (status === 'approved') return { group: 'active', lifecycleStatus: 'approved' };
  if (status === 'executed') return { group: 'completed', lifecycleStatus: 'completed' };
  if (status === 'rejected' || status === 'expired') return { group: 'completed', lifecycleStatus: 'dismissed' };
  return { group: 'active', lifecycleStatus: 'needs_attention' };
}

function mapExternalMcpLifecycle(status: string): { group: VyActivityGroup; lifecycleStatus: VyActivityLifecycleStatus } {
  if (status === 'pending') return { group: 'active', lifecycleStatus: 'ready_for_review' };
  if (status === 'approved') return { group: 'active', lifecycleStatus: 'approved' };
  if (status === 'unknown') return { group: 'active', lifecycleStatus: 'needs_attention' };
  if (status === 'executed') return { group: 'completed', lifecycleStatus: 'completed' };
  if (status === 'failed') return { group: 'active', lifecycleStatus: 'failed' };
  return { group: 'completed', lifecycleStatus: 'dismissed' };
}

function mapRoutineRunLifecycle(status: string): { group: VyActivityGroup; lifecycleStatus: VyActivityLifecycleStatus } {
  if (status === 'queued') return { group: 'active', lifecycleStatus: 'started' };
  if (status === 'running') return { group: 'active', lifecycleStatus: 'working' };
  if (status === 'waiting_approval') return { group: 'active', lifecycleStatus: 'ready_for_review' };
  if (status === 'failed') return { group: 'active', lifecycleStatus: 'failed' };
  if (status === 'partial' || status === 'halted') return { group: 'active', lifecycleStatus: 'needs_attention' };
  if (status === 'completed') return { group: 'completed', lifecycleStatus: 'completed' };
  return { group: 'completed', lifecycleStatus: 'dismissed' };
}

function resolveHrWatchDeepLink(watch: { href: string; tabHint?: string | undefined; category?: string | undefined }): string | null {
  const base = safeInAppPath(watch.href);
  if (base === null) return null;
  if (
    (base === '/hr/payroll' && watch.tabHint === 'global_close') ||
    watch.category === 'global_payroll_draft_open' ||
    watch.category === 'global_payroll_missing_payout_details'
  ) {
    return safeInAppPath('/hr/payroll?tab=global_close');
  }
  if (base === '/hr/attendance' && watch.tabHint === 'shifts') {
    return safeInAppPath('/hr/attendance?tab=shifts');
  }
  if (base === '/hr/attendance' && (watch.tabHint === 'kiosk_offline' || watch.tabHint === 'kiosk_anomalies')) {
    return safeInAppPath('/hr/attendance?tab=kiosk');
  }
  if (base === '/hr/payroll' && watch.tabHint === 'attendance_pay') {
    return safeInAppPath('/hr/payroll?tab=attendance_pay');
  }
  if (base === '/hr/payroll' && watch.tabHint === 'branch_cost') {
    return safeInAppPath('/hr/payroll?tab=branch_cost');
  }
  if (base === '/hr/employees' && watch.tabHint === 'certificates') {
    return safeInAppPath('/hr/employees?tab=records&section=certificates');
  }
  if (base === '/hr/employees' && watch.tabHint === 'staff_expenses') {
    return safeInAppPath('/hr/employees?tab=approvals&section=staff_expenses');
  }
  if (base === '/hr/my' && watch.tabHint === 'staff_expenses') {
    return safeInAppPath('/hr/my?tab=staff_expenses');
  }
  if (base === '/hr/employees' && watch.tabHint === 'commissions') {
    return safeInAppPath('/hr/employees?tab=approvals&section=commissions');
  }
  if (base === '/hr/my' && watch.tabHint === 'commissions') {
    return safeInAppPath('/hr/my?tab=commissions');
  }
  if (base === '/hr/payroll' && watch.tabHint === 'budget') {
    return safeInAppPath('/hr/payroll?tab=budget');
  }
  if (base === '/hr/recruiting' && (watch.tabHint === 'headcount_slots' || watch.tabHint === 'budget')) {
    return safeInAppPath('/hr/recruiting?tab=headcount_slots');
  }
  if (base === '/hr/my' && watch.tabHint === 'headcount_slots') {
    return safeInAppPath('/hr/my?tab=headcount_slots');
  }
  if (base === '/hr/employees' && watch.category === 'onboarding_missing_payroll_fields') {
    return safeInAppPath('/hr/employees?missing=payroll_blocking');
  }
  if (base === '/hr/employees' && watch.category === 'self_onboarding_pending_review') {
    return safeInAppPath('/hr/employees?onboarding=submitted');
  }
  return base;
}

const GROUP_RANK: Readonly<Record<VyActivityGroup, number>> = {
  active: 0,
  suggested: 1,
  completed: 2,
};

const STATUS_RANK: Readonly<Record<VyActivityLifecycleStatus, number>> = {
  failed: 0,
  ready_for_review: 1,
  needs_attention: 2,
  working: 3,
  started: 4,
  approved: 5,
  suggested: 6,
  completed: 7,
  dismissed: 8,
};

function compareActivityItems(a: VyActivityItem, b: VyActivityItem): number {
  const g = GROUP_RANK[a.group] - GROUP_RANK[b.group];
  if (g !== 0) return g;
  const s = STATUS_RANK[a.lifecycleStatus] - STATUS_RANK[b.lifecycleStatus];
  if (s !== 0) return s;
  const t = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  if (Number.isFinite(t) && t !== 0) return t;
  return a.id.localeCompare(b.id);
}

function parseTaskProposalRef(sourceRef: unknown): string | null {
  const parsed = zProposalSourceRef.safeParse(sourceRef);
  return parsed.success ? parsed.data.id : null;
}

function safeInAppPath(href: string | null | undefined): string | null {
  if (!href) return null;
  if (!href.startsWith('/') || href.startsWith('//') || href.includes('\\')) {
    return null;
  }
  for (let i = 0; i < href.length; i += 1) {
    const code = href.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  return href;
}

async function queryOk<T>(ctx: QueryContext, name: string, input: unknown): Promise<T | null> {
  const res = await ctx.query<T>(name, input);
  return res.status === 'ok' ? res.value : null;
}

function normalizeBookCurrency(raw: string | null | undefined): string {
  const trimmed = raw?.trim().toUpperCase();
  return trimmed && /^[A-Z]{3}$/.test(trimmed) ? trimmed : 'VND';
}

export const vyActivityList = defineQuery({
  name: 'kernel.vy.activity.list',
  input: zVyActivityListInput.default({}),
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<VyActivityListResult> => {
    const userId = requireUser(ctx);
    const filter = input.filter ?? 'all';
    const limit = input.limit ?? 50;

    // 0. Read org book currency and disabled apps (ADR-0053) in one primary-key lookup.
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['apps_off', 'base_currency'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const offApps = tenant?.apps_off ?? [];
    const orgBookCurrency = normalizeBookCurrency(tenant?.base_currency);

    // 0b. If channelId is given, verify ownership under caller RLS and resolve channel scope upfront (fail closed).
    let channelScope: ResolvedVyChannelScope | null = null;
    if (input.channelId !== undefined) {
      channelScope = await resolveVyChannelScope(ctx, userId, input.channelId, offApps);
      if (!channelScope) {
        return {
          items: [],
          counts: { all: 0, active: 0, suggested: 0, completed: 0 },
        };
      }
    }

    // 1. Read deterministic Today brief items & coworker roster under caller RLS.
    let todayData: TodayList | null = null;
    try {
      todayData = await queryOk<TodayList>(ctx, 'kernel.today', {});
    } catch {
      todayData = null;
    }
    const roster: Record<string, string> = {
      ...COWORKER_ROSTER,
      ...todayData?.coworkers,
    };

    // 2. Read open tasks and recently completed tasks (last 7 days) under separate caps so completed history never starves active tasks.
    // When channelId is active, apply the channel scope predicate in SQL BEFORE LIMIT so outside tasks never starve channel tasks.
    const taskChannelFilterSql = channelScope
      ? sql`AND ${vyChannelTaskMatchSql(ctx.orgId, userId, channelScope, sql.ref('t.id'), sql.ref('p.module'))}`
      : sql``;
    const { rows: taskRows } = await sql<{
      id: string;
      title: string;
      status: string;
      due: Date | null;
      source_ref: unknown;
      created_at: Date;
      updated_at: Date;
      done_at: Date | null;
      assignee_position_id: string | null;
      position_module: string | null;
      agent_name: string | null;
      run_status: string | null;
      latest_step_kind: string | null;
      latest_step_status: string | null;
    }>`
      (
        SELECT t.id, t.title, t.status, t.due, t.source_ref, t.created_at, t.updated_at, t.done_at,
               t.assignee_position_id,
               p.module AS position_module,
               a.display_name AS agent_name,
               r.status AS run_status,
               ls.kind AS latest_step_kind,
               ls.status AS latest_step_status
          FROM ludy_kernel.task t
          LEFT JOIN ludy_kernel.position p
            ON p.org_id = t.org_id AND p.id = t.assignee_position_id
          LEFT JOIN ludy_kernel.agent a
            ON a.org_id = p.org_id AND a.id = p.holder_agent_id
          LEFT JOIN ludy_kernel.ai_run r
            ON r.org_id = t.org_id AND r.id = t.checkout_run_id
          LEFT JOIN LATERAL (
            SELECT s.kind, s.status
              FROM ludy_kernel.vy_activity_step s
             WHERE s.org_id = t.org_id
               AND s.subject_type = 'task'
               AND s.subject_id = t.id
             ORDER BY s.step_order DESC, s.occurred_at DESC
             LIMIT 1
          ) ls ON true
         WHERE t.org_id = ${ctx.orgId}::uuid
           AND t.status IN ('todo', 'in_progress', 'waiting', 'in_review')
           ${taskChannelFilterSql}
         ORDER BY COALESCE(t.updated_at, t.created_at) DESC, t.id DESC
         LIMIT ${ACTIVITY_TASK_LIMIT}
      )
      UNION ALL
      (
        SELECT t.id, t.title, t.status, t.due, t.source_ref, t.created_at, t.updated_at, t.done_at,
               t.assignee_position_id,
               p.module AS position_module,
               a.display_name AS agent_name,
               r.status AS run_status,
               NULL::text AS latest_step_kind,
               NULL::text AS latest_step_status
          FROM ludy_kernel.task t
          LEFT JOIN ludy_kernel.position p
            ON p.org_id = t.org_id AND p.id = t.assignee_position_id
          LEFT JOIN ludy_kernel.agent a
            ON a.org_id = p.org_id AND a.id = p.holder_agent_id
          LEFT JOIN ludy_kernel.ai_run r
            ON r.org_id = t.org_id AND r.id = t.checkout_run_id
         WHERE t.org_id = ${ctx.orgId}::uuid
           AND t.status IN ('done', 'cancelled')
           AND COALESCE(t.done_at, t.updated_at, t.created_at) >= pg_catalog.now() - interval '7 days'
           ${taskChannelFilterSql}
         ORDER BY COALESCE(t.done_at, t.updated_at, t.created_at) DESC, t.id DESC
         LIMIT ${ACTIVITY_COMPLETED_TASK_LIMIT}
      )`.execute(ctx.trx);

    // 3. Read pending proposals via kernel.inbox.list (enforcing proposal RLS + decimal amounts) and recent decided proposals.
    // When channelId is active, select up to ACTIVITY_PROPOSAL_LIMIT matching pending proposal IDs in SQL FIRST
    // (avoiding kernel.inbox.list's 200-row org-wide cap), then hydrate those exact IDs via kernel.inbox.list.
    let pendingProposals: InboxItem[] = [];
    if (channelScope) {
      let pendingIdsQuery = ctx.trx
        .selectFrom('ludy_kernel.proposal')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'pending')
        .where(
          vyChannelProposalMatchSql(
            ctx.orgId,
            userId,
            channelScope,
            sql.ref('ludy_kernel.proposal.id'),
            sql.ref('ludy_kernel.proposal.source_task_id'),
            sql.ref('ludy_kernel.proposal.kind'),
            sql.ref('ludy_kernel.proposal.command'),
          ),
        );
      if (offApps.length > 0) {
        pendingIdsQuery = pendingIdsQuery.where(sql<boolean>`NOT (${proposalOfApp(offApps)})`);
      }
      const matchedPendingRows = await pendingIdsQuery
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(ACTIVITY_PROPOSAL_LIMIT)
        .execute();
      if (matchedPendingRows.length > 0) {
        try {
          const listed = await queryOk<InboxItem[]>(ctx, 'kernel.inbox.list', {
            status: 'pending',
            ids: matchedPendingRows.map((r) => r.id),
          });
          pendingProposals = (listed ?? []).slice(0, ACTIVITY_PROPOSAL_LIMIT);
        } catch {
          pendingProposals = [];
        }
      }
    } else {
      try {
        const listed = await queryOk<InboxItem[]>(ctx, 'kernel.inbox.list', { status: 'pending' });
        pendingProposals = (listed ?? []).slice(0, ACTIVITY_PROPOSAL_LIMIT);
      } catch {
        pendingProposals = [];
      }
    }

    // Batch-read payload currency hints for pending proposals so non-VND invoices/vouchers display accurate currency.
    const pendingCurrencyById = new Map<string, string>();
    if (pendingProposals.length > 0) {
      const pendingIds = pendingProposals.map((p) => p.id);
      const { rows: currencyRows } = await sql<{
        id: string;
        kind: string;
        payload_currency: string | null;
        has_converted_foreign: boolean;
      }>`
        SELECT prop.id,
               prop.kind,
               CASE
                 WHEN prop.kind = 'finance.purchase' THEN prop.payload->'invoice'->>'currency'
                 ELSE prop.payload->>'currency'
               END AS payload_currency,
               (prop.kind = 'finance.purchase' AND prop.payload->'invoice'->'foreign' IS NOT NULL) AS has_converted_foreign
          FROM ludy_kernel.proposal prop
         WHERE prop.org_id = ${ctx.orgId}::uuid
           AND prop.id = ANY(${pendingIds}::uuid[])`.execute(ctx.trx);
      for (const cr of currencyRows) {
        if (cr.kind === 'finance.purchase') {
          pendingCurrencyById.set(
            cr.id,
            cr.has_converted_foreign ? orgBookCurrency : normalizeBookCurrency(cr.payload_currency ?? orgBookCurrency),
          );
        } else {
          pendingCurrencyById.set(cr.id, normalizeBookCurrency(cr.payload_currency ?? orgBookCurrency));
        }
      }
    }

    let decidedQuery = ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id', 'kind', 'command', 'title', 'status', 'source_task_id', 'created_at', 'decided_at'])
      .where('org_id', '=', ctx.orgId)
      .where('status', 'in', ['executed', 'rejected', 'expired'])
      .where(sql<boolean>`COALESCE(decided_at, created_at) >= pg_catalog.now() - interval '7 days'`)
      .orderBy(sql`COALESCE(decided_at, created_at) DESC`)
      .orderBy('id', 'desc')
      .limit(ACTIVITY_DECIDED_PROPOSAL_LIMIT);
    if (offApps.length > 0) {
      decidedQuery = decidedQuery.where(sql<boolean>`NOT (${proposalOfApp(offApps)})`);
    }
    if (channelScope) {
      decidedQuery = decidedQuery.where(
        vyChannelProposalMatchSql(
          ctx.orgId,
          userId,
          channelScope,
          sql.ref('ludy_kernel.proposal.id'),
          sql.ref('ludy_kernel.proposal.source_task_id'),
          sql.ref('ludy_kernel.proposal.kind'),
          sql.ref('ludy_kernel.proposal.command'),
        ),
      );
    }
    const decidedProposals = await decidedQuery.execute();

    // 4. Read external MCP action proposals (pending + recent 7 days) matching externalMcpProposalList role access (owner/admin/member only).
    const externalMcpRows =
      ctx.role !== 'viewer'
        ? (
            await sql<{
              id: string;
              server_name: string | null;
              tool_name: string;
              summary: string;
              status: string;
              created_at: Date;
              updated_at: Date;
            }>`
              (
                SELECT p.id, s.name AS server_name, p.tool_name, p.summary, p.status, p.created_at, p.updated_at
                  FROM ludy_kernel.external_mcp_action_proposal p
                  LEFT JOIN ludy_kernel.external_mcp_server s
                    ON s.org_id = p.org_id AND s.id = p.server_id
                 WHERE p.org_id = ${ctx.orgId}::uuid
                   AND p.status IN ('pending', 'approved', 'unknown')
                 ORDER BY p.updated_at DESC, p.id DESC
                 LIMIT ${ACTIVITY_EXTERNAL_MCP_LIMIT}
              )
              UNION ALL
              (
                SELECT p.id, s.name AS server_name, p.tool_name, p.summary, p.status, p.created_at, p.updated_at
                  FROM ludy_kernel.external_mcp_action_proposal p
                  LEFT JOIN ludy_kernel.external_mcp_server s
                    ON s.org_id = p.org_id AND s.id = p.server_id
                 WHERE p.org_id = ${ctx.orgId}::uuid
                   AND p.status IN ('executed', 'failed', 'rejected')
                   AND p.updated_at >= pg_catalog.now() - interval '7 days'
                 ORDER BY p.updated_at DESC, p.id DESC
                 LIMIT ${ACTIVITY_EXTERNAL_MCP_LIMIT}
              )`.execute(ctx.trx)
          ).rows
        : [];

    // 5. Batch-resolve caller's newest active Vy thread linked to any visible task or verified-visible proposal (bounded, zero N+1).
    const pendingProposalById = new Map<string, InboxItem>(pendingProposals.map((p) => [p.id, p]));
    const decidedProposalById = new Map(decidedProposals.map((p) => [p.id, p]));
    const taskIds = taskRows.map((row) => row.id);
    const verifiedProposalIds = new Set<string>();
    for (const p of pendingProposals) verifiedProposalIds.add(p.id);
    for (const p of decidedProposals) verifiedProposalIds.add(p.id);
    const proposalIdList = [...verifiedProposalIds];

    const threadByTaskId = new Map<string, string>();
    const threadByProposalId = new Map<string, string>();
    if (taskIds.length > 0) {
      const { rows: taskThreadRows } = await sql<{ id: string; task_id: string }>`
        SELECT DISTINCT ON (task_id) id, task_id
          FROM ludy_kernel.member_coworker_thread
         WHERE org_id = ${ctx.orgId}::uuid
           AND member_user_id = ${userId}::uuid
           AND coworker_key = 'gm'
           AND archived_at IS NULL
           AND task_id = ANY(${taskIds}::uuid[])
         ORDER BY task_id, updated_at DESC, id DESC
         LIMIT ${ACTIVITY_TASK_LIMIT + ACTIVITY_COMPLETED_TASK_LIMIT}`.execute(ctx.trx);
      for (const row of taskThreadRows) {
        threadByTaskId.set(row.task_id, row.id);
      }
    }
    if (proposalIdList.length > 0) {
      const { rows: propThreadRows } = await sql<{ id: string; proposal_id: string }>`
        SELECT DISTINCT ON (proposal_id) id, proposal_id
          FROM ludy_kernel.member_coworker_thread
         WHERE org_id = ${ctx.orgId}::uuid
           AND member_user_id = ${userId}::uuid
           AND coworker_key = 'gm'
           AND archived_at IS NULL
           AND proposal_id = ANY(${proposalIdList}::uuid[])
         ORDER BY proposal_id, updated_at DESC, id DESC
         LIMIT ${ACTIVITY_PROPOSAL_LIMIT + ACTIVITY_DECIDED_PROPOSAL_LIMIT}`.execute(ctx.trx);
      for (const row of propThreadRows) {
        threadByProposalId.set(row.proposal_id, row.id);
      }
    }

    const coveredProposalIds = new Set<string>();
    const items: VyActivityItem[] = [];
    const todayAppByItemId = new Map<string, string>();

    for (const row of taskRows) {
      const rawProposalRefId = parseTaskProposalRef(row.source_ref);
      const linkedPendingProposal = rawProposalRefId ? pendingProposalById.get(rawProposalRefId) ?? null : null;
      const verifiedProposalId =
        rawProposalRefId && (pendingProposalById.has(rawProposalRefId) || decidedProposalById.has(rawProposalRefId))
          ? rawProposalRefId
          : null;

      const effectiveRunStatus =
        row.run_status ??
        (row.latest_step_kind === 'failed' || row.latest_step_status === 'failed' ? 'failed' : null);
      const { group, lifecycleStatus } = mapTaskLifecycle(
        row.status,
        effectiveRunStatus,
        linkedPendingProposal !== null,
      );
      // Only hide the standalone proposal card when the linked task itself is still open/active;
      // closing a review task must never bury a still-pending proposal inside the completed tab.
      if (verifiedProposalId && group !== 'completed') {
        coveredProposalIds.add(verifiedProposalId);
      }

      const coworkerKey: CoworkerKey =
        row.position_module !== null
          ? coworkerKeyForModule(row.position_module)
          : linkedPendingProposal
            ? coworkerKeyForProposalKind(linkedPendingProposal.kind)
            : 'gm';
      const coworkerName = resolveCoworkerName(coworkerKey, roster, row.agent_name);

      items.push({
        id: `task:${row.id}`,
        subjectType: 'task',
        subjectId: row.id,
        group,
        lifecycleStatus,
        title: row.title,
        coworkerKey,
        coworkerName,
        severity: lifecycleStatus === 'failed' ? 'block' : lifecycleStatus === 'ready_for_review' ? 'warn' : null,
        amount: linkedPendingProposal?.total ?? null,
        currency: linkedPendingProposal?.total ? pendingCurrencyById.get(linkedPendingProposal.id) ?? orgBookCurrency : null,
        dueAt: toIsoOrNull(row.due),
        updatedAt: toIso(row.done_at ?? row.updated_at ?? row.created_at),
        hasProposal: verifiedProposalId !== null,
        proposalId: verifiedProposalId,
        taskId: row.id,
        linkedThreadId:
          threadByTaskId.get(row.id) ?? (verifiedProposalId ? threadByProposalId.get(verifiedProposalId) ?? null : null),
        deepLink: `/tasks/${encodeURIComponent(row.id)}`,
        inspectable: true,
      });
    }

    for (const p of pendingProposals) {
      if (coveredProposalIds.has(p.id)) continue;
      const coworkerKey = coworkerKeyForProposalKind(p.kind);
      const { group, lifecycleStatus } = mapProposalLifecycle(p.status);
      items.push({
        id: `proposal:${p.id}`,
        subjectType: 'proposal',
        subjectId: p.id,
        group,
        lifecycleStatus,
        title: vyLyDraftTitleForRole(p.kind, p.title, ctx.role),
        coworkerKey,
        coworkerName: resolveCoworkerName(coworkerKey, roster),
        severity: p.failedChecks > 0 ? 'block' : 'warn',
        amount: p.total ?? null,
        currency: p.total ? pendingCurrencyById.get(p.id) ?? orgBookCurrency : null,
        dueAt: p.issueDate ?? null,
        updatedAt: p.createdAt,
        hasProposal: true,
        proposalId: p.id,
        taskId: null,
        linkedThreadId: threadByProposalId.get(p.id) ?? null,
        deepLink: `/inbox/${encodeURIComponent(p.id)}`,
        inspectable: true,
      });
    }

    for (const p of decidedProposals) {
      if (coveredProposalIds.has(p.id) || pendingProposalById.has(p.id)) continue;
      const coworkerKey = coworkerKeyForProposalKind(p.kind);
      const { group, lifecycleStatus } = mapProposalLifecycle(p.status);
      items.push({
        id: `proposal:${p.id}`,
        subjectType: 'proposal',
        subjectId: p.id,
        group,
        lifecycleStatus,
        title: vyLyDraftTitleForRole(p.kind, p.title, ctx.role),
        coworkerKey,
        coworkerName: resolveCoworkerName(coworkerKey, roster),
        severity: null,
        amount: null,
        currency: null,
        dueAt: null,
        updatedAt: toIso(p.decided_at ?? p.created_at),
        hasProposal: true,
        proposalId: p.id,
        taskId: null,
        linkedThreadId: threadByProposalId.get(p.id) ?? null,
        deepLink: `/inbox/${encodeURIComponent(p.id)}`,
        inspectable: true,
      });
    }

    for (const row of externalMcpRows) {
      const { group, lifecycleStatus } = mapExternalMcpLifecycle(row.status);
      const title = truncateSummary(
        row.summary || `${row.server_name ? `${row.server_name}: ` : ''}${row.tool_name}`,
      );
      items.push({
        id: `external_mcp:${row.id}`,
        subjectType: 'external_mcp_action',
        subjectId: row.id,
        group,
        lifecycleStatus,
        title,
        coworkerKey: 'gm',
        coworkerName: resolveCoworkerName('gm', roster),
        severity: lifecycleStatus === 'failed' ? 'block' : lifecycleStatus === 'ready_for_review' ? 'warn' : null,
        amount: null,
        currency: null,
        dueAt: null,
        updatedAt: toIso(row.updated_at ?? row.created_at),
        hasProposal: true,
        proposalId: null,
        taskId: null,
        linkedThreadId: null,
        deepLink: '/ai-connections',
        inspectable: true,
      });
    }

    // 4b. Read recent visible Vy routine runs (active + last 7 days completed) under caller RLS.
    // When channelId is active, filter routine runs by their linked task in SQL BEFORE LIMIT so unrelated runs never starve channel runs.
    const routineRunChannelFilterSql = channelScope
      ? sql`AND rr.linked_task_id IS NOT NULL AND EXISTS (
          SELECT 1
            FROM ludy_kernel.task lt
            LEFT JOIN ludy_kernel.position lp
              ON lp.org_id = lt.org_id AND lp.id = lt.assignee_position_id
           WHERE lt.org_id = rr.org_id
             AND lt.id = rr.linked_task_id
             AND ${vyChannelTaskMatchSql(ctx.orgId, userId, channelScope, sql.ref('lt.id'), sql.ref('lp.module'))}
        )`
      : sql``;
    const { rows: routineRunRows } = await sql<{
      id: string;
      routine_id: string;
      routine_name: string | null;
      status: string;
      linked_task_id: string | null;
      proposal_count: string;
      updated_at: Date;
      created_at: Date;
    }>`
      (
        SELECT rr.id, rr.routine_id, r.name AS routine_name, rr.status, rr.linked_task_id,
               (SELECT count(*)::text FROM ludy_kernel.vy_routine_run_proposal p
                 WHERE p.org_id = rr.org_id AND p.routine_run_id = rr.id) AS proposal_count,
               rr.updated_at, rr.created_at
          FROM ludy_kernel.vy_routine_run rr
          LEFT JOIN ludy_kernel.vy_routine r
            ON r.org_id = rr.org_id AND r.id = rr.routine_id
         WHERE rr.org_id = ${ctx.orgId}::uuid
           AND rr.status IN ('queued', 'running', 'waiting_approval', 'partial', 'failed', 'halted')
           ${routineRunChannelFilterSql}
         ORDER BY rr.updated_at DESC, rr.id DESC
         LIMIT ${ACTIVITY_ROUTINE_RUN_LIMIT}
      )
      UNION ALL
      (
        SELECT rr.id, rr.routine_id, r.name AS routine_name, rr.status, rr.linked_task_id,
               (SELECT count(*)::text FROM ludy_kernel.vy_routine_run_proposal p
                 WHERE p.org_id = rr.org_id AND p.routine_run_id = rr.id) AS proposal_count,
               rr.updated_at, rr.created_at
          FROM ludy_kernel.vy_routine_run rr
          LEFT JOIN ludy_kernel.vy_routine r
            ON r.org_id = rr.org_id AND r.id = rr.routine_id
         WHERE rr.org_id = ${ctx.orgId}::uuid
           AND rr.status IN ('completed', 'skipped')
           AND rr.updated_at >= pg_catalog.now() - interval '7 days'
           ${routineRunChannelFilterSql}
         ORDER BY rr.updated_at DESC, rr.id DESC
         LIMIT ${ACTIVITY_ROUTINE_RUN_LIMIT}
      )`.execute(ctx.trx);

    for (const row of routineRunRows) {
      const { group, lifecycleStatus } = mapRoutineRunLifecycle(row.status);
      const hasProposal = Number(row.proposal_count) > 0;
      items.push({
        id: `routine_run:${row.id}`,
        subjectType: 'routine_run',
        subjectId: row.id,
        group,
        lifecycleStatus,
        title: truncateSummary(row.routine_name || 'Lịch chạy định kỳ của Vy'),
        coworkerKey: 'gm',
        coworkerName: resolveCoworkerName('gm', roster),
        severity: lifecycleStatus === 'failed' ? 'block' : lifecycleStatus === 'ready_for_review' || lifecycleStatus === 'needs_attention' ? 'warn' : null,
        amount: null,
        currency: null,
        dueAt: null,
        updatedAt: toIso(row.updated_at ?? row.created_at),
        hasProposal,
        proposalId: null,
        taskId: row.linked_task_id,
        linkedThreadId: null,
        deepLink: `/vy/routines/${encodeURIComponent(row.routine_id)}?run=${encodeURIComponent(row.id)}`,
        inspectable: false,
      });
    }

    // 6. Add non-proposal Today signals and HR watches as deterministic items.
    const nowIso = new Date().toISOString();
    for (const signal of todayData?.items ?? []) {
      if (signal.kind === 'proposal' || isTodayAnnotation(signal)) continue;
      const severity = signal.severity ?? null;
      const isSuggested = signal.kind === 'flag' && (severity === null || severity === 'info');
      const coworkerKey = todayCoworkerKey(signal.app);
      const itemId = `today:${signal.app}:${signal.id}`;
      todayAppByItemId.set(itemId, signal.app);
      items.push({
        id: itemId,
        subjectType: 'today_signal',
        subjectId: signal.id,
        group: isSuggested ? 'suggested' : 'active',
        lifecycleStatus: isSuggested ? 'suggested' : 'needs_attention',
        title: signal.title.key,
        titleKey: signal.title.key,
        ...(signal.title.params ? { titleParams: signal.title.params } : {}),
        coworkerKey,
        coworkerName: resolveCoworkerName(coworkerKey, roster),
        severity,
        amount: signal.amount ?? null,
        currency: signal.currency ?? null,
        dueAt: signal.dueAt ?? null,
        updatedAt: signal.dueAt ?? nowIso,
        ...(signal.count !== undefined && signal.count > 0 ? { count: signal.count } : {}),
        hasProposal: false,
        proposalId: null,
        taskId: null,
        linkedThreadId: null,
        deepLink: safeInAppPath(signal.href),
        inspectable: false,
      });
    }

    if (ctx.installed('hr')) {
      try {
        const hrFeed = await queryOk<HrActionFeedResult>(ctx, 'hr.action_feed', { windowDays: 30 });
        for (const watch of hrFeed?.items ?? []) {
          const isSuggested = watch.severity === 'info';
          const mappedSeverity = watch.severity === 'critical' ? 'block' : watch.severity;
          items.push({
            id: `hr_watch:${watch.id}`,
            subjectType: 'hr_watch',
            subjectId: watch.id,
            group: isSuggested ? 'suggested' : 'active',
            lifecycleStatus: isSuggested ? 'suggested' : 'needs_attention',
            title: watch.id,
            titleKey: watch.id,
            coworkerKey: 'finance',
            coworkerName: resolveCoworkerName('finance', roster),
            severity: mappedSeverity,
            amount: null,
            currency: null,
            dueAt: watch.dueDate ?? null,
            updatedAt: watch.dueDate ?? nowIso,
            ...(watch.count > 0 ? { count: watch.count } : {}),
            hasProposal: false,
            proposalId: null,
            taskId: null,
            linkedThreadId: null,
            deepLink: resolveHrWatchDeepLink(watch),
            inspectable: false,
          });
        }
      } catch {
        // HR module disabled, unentitled, or caller lacks HR manager/admin scope: degrade silently.
      }
    }

    // Tasks, pending proposals, decided proposals, and routine runs are already filtered by channelScope in SQL BEFORE LIMIT;
    // here we filter external_mcp_action, today_signal, and hr_watch.
    const scopedItems = channelScope
      ? items.filter((item) => {
          if (item.subjectType === 'task' || item.subjectType === 'proposal' || item.subjectType === 'routine_run') {
            return true;
          }
          if (item.subjectType === 'today_signal') {
            return channelScope.scopeApp !== null && todayAppByItemId.get(item.id) === channelScope.scopeApp;
          }
          if (item.subjectType === 'hr_watch') {
            return channelScope.scopeApp === 'hr';
          }
          return false;
        })
      : items;

    scopedItems.sort(compareActivityItems);

    const counts = {
      all: scopedItems.length,
      active: scopedItems.filter((item) => item.group === 'active').length,
      suggested: scopedItems.filter((item) => item.group === 'suggested').length,
      completed: scopedItems.filter((item) => item.group === 'completed').length,
    };

    const filtered = filter === 'all' ? scopedItems : scopedItems.filter((item) => item.group === filter);
    return {
      items: filtered.slice(0, limit),
      counts,
    };
  },
});

async function loadVyActivitySteps(
  ctx: QueryContext,
  subjectType: VyActivitySubjectType,
  subjectId: string,
  userId: string,
  roster: Readonly<Record<string, string>>,
): Promise<VyTimelineStep[]> {
  // Fetch the newest ACTIVITY_TIMELINE_LIMIT steps, then reverse so display stays chronological.
  const rows = (
    await ctx.trx
      .selectFrom('ludy_kernel.vy_activity_step')
      .select([
        'id',
        'step_order',
        'kind',
        'status',
        'coworker_key',
        'actor_type',
        'actor_id',
        'summary',
        'occurred_at',
        'delegated_from_coworker',
        'delegated_to_coworker',
        'delegation_status',
        'records_read_count',
        'tokens_used',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('subject_type', '=', subjectType)
      .where('subject_id', '=', subjectId)
      .orderBy('step_order', 'desc')
      .orderBy('occurred_at', 'desc')
      .limit(ACTIVITY_TIMELINE_LIMIT)
      .execute()
  ).reverse();

  return rows.map((row) => {
    const coworkerKey = (row.coworker_key as CoworkerKey | null) ?? null;
    const delegatedFrom = (row.delegated_from_coworker as CoworkerKey | null) ?? null;
    const delegatedTo = (row.delegated_to_coworker as CoworkerKey | null) ?? null;
    return {
      id: `step:${row.id}`,
      stepOrder: row.step_order,
      kind: row.kind,
      status: row.status,
      coworkerKey,
      coworkerName: resolveCoworkerName(coworkerKey, roster),
      actorType: row.actor_type,
      ...(row.actor_type === 'user' ? { isCurrentUser: row.actor_id === userId } : {}),
      summary: truncateSummary(row.summary),
      occurredAt: toIso(row.occurred_at),
      source: 'step',
      ...(delegatedFrom !== null ? { delegatedFromCoworker: delegatedFrom } : {}),
      ...(delegatedTo !== null ? { delegatedToCoworker: delegatedTo } : {}),
      ...(row.delegation_status !== null ? { delegationStatus: row.delegation_status } : {}),
      ...(row.records_read_count !== null ? { recordsReadCount: row.records_read_count } : {}),
      ...(row.tokens_used !== null ? { tokenCost: row.tokens_used } : {}),
    };
  });
}

function mapProposalActivityKind(kind: string): { kind: VyActivityStepKind; status: VyActivityStepStatus } {
  if (kind === 'proposal.approved' || kind === 'approved') return { kind: 'human_decision', status: 'done' };
  if (kind === 'proposal.rejected' || kind === 'rejected') return { kind: 'human_decision', status: 'done' };
  if (kind === 'proposal.expired' || kind === 'expired') return { kind: 'failed', status: 'failed' };
  if (kind === 'proposal.created' || kind === 'proposed' || kind === 'created') {
    return { kind: 'proposal_created', status: 'done' };
  }
  return { kind: 'checkpoint', status: 'done' };
}

async function loadProposalActivitySteps(
  ctx: QueryContext,
  proposalId: string,
  userId: string,
  coworkerKey: CoworkerKey,
  roster: Readonly<Record<string, string>>,
): Promise<VyTimelineStep[]> {
  // Matches ludy_kernel.activity schema in packages/kernel/src/timeline.ts (record_type, record_id, kind, occurred_at).
  const rows = (
    await ctx.trx
      .selectFrom('ludy_kernel.activity')
      .select(['id', 'kind', 'summary', 'actor_id', 'agent_id', 'occurred_at'])
      .where('org_id', '=', ctx.orgId)
      .where('record_type', '=', 'kernel.proposal')
      .where('record_id', '=', proposalId)
      .orderBy('occurred_at', 'desc')
      .orderBy('id', 'desc')
      .limit(50)
      .execute()
  ).reverse();

  return rows.map((row, idx) => {
    const mapped = mapProposalActivityKind(row.kind);
    const actorType: VyActivityActorType = row.agent_id ? 'agent' : row.actor_id ? 'user' : 'system';
    return {
      id: `activity:${row.id}`,
      stepOrder: 1000 + idx,
      kind: mapped.kind,
      status: mapped.status,
      coworkerKey: actorType === 'user' ? null : coworkerKey,
      coworkerName: actorType === 'user' ? null : resolveCoworkerName(coworkerKey, roster),
      actorType,
      ...(actorType === 'user' ? { isCurrentUser: row.actor_id === userId } : {}),
      summary: truncateSummary(row.summary),
      occurredAt: toIso(row.occurred_at),
      source: 'proposal_activity',
    };
  });
}

function sortTimelineSteps(steps: VyTimelineStep[]): VyTimelineStep[] {
  const sorted = [...steps].sort((a, b) => {
    if (a.source === 'step' && b.source === 'step') {
      if (a.stepOrder !== b.stepOrder) return a.stepOrder - b.stepOrder;
    }
    const timeDiff = Date.parse(a.occurredAt) - Date.parse(b.occurredAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    if (a.stepOrder !== b.stepOrder) return a.stepOrder - b.stepOrder;
    return a.id.localeCompare(b.id);
  });
  return sorted.length > ACTIVITY_TIMELINE_LIMIT ? sorted.slice(-ACTIVITY_TIMELINE_LIMIT) : sorted;
}

export const vyActivityDetail = defineQuery({
  name: 'kernel.vy.activity.detail',
  input: zVyActivityDetailInput,
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<VyActivityDetailResult> => {
    const userId = requireUser(ctx);

    const roster: Record<string, string> = { ...COWORKER_ROSTER };

    if (input.subjectType === 'task') {
      const { rows } = await sql<{
        id: string;
        title: string;
        description: string | null;
        status: string;
        due: Date | null;
        source_ref: unknown;
        created_at: Date;
        updated_at: Date;
        done_at: Date | null;
        checkout_run_id: string | null;
        created_by_run: string | null;
        created_by_type: string;
        position_module: string | null;
        agent_name: string | null;
      }>`
        SELECT t.id, t.title, t.description, t.status, t.due, t.source_ref, t.created_at, t.updated_at, t.done_at,
               t.checkout_run_id, t.created_by_run, t.created_by_type,
               p.module AS position_module,
               a.display_name AS agent_name
          FROM ludy_kernel.task t
          LEFT JOIN ludy_kernel.position p
            ON p.org_id = t.org_id AND p.id = t.assignee_position_id
          LEFT JOIN ludy_kernel.agent a
            ON a.org_id = p.org_id AND a.id = p.holder_agent_id
         WHERE t.org_id = ${ctx.orgId}::uuid
           AND t.id = ${input.subjectId}::uuid`.execute(ctx.trx);
      const task = rows[0];
      if (!task) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy hoạt động này');
      }

      const rawLinkedProposalId = parseTaskProposalRef(task.source_ref);
      let embeddedProposal: InboxDetail | null = null;
      if (rawLinkedProposalId) {
        try {
          embeddedProposal = await queryOk<InboxDetail>(ctx, 'kernel.inbox.get', { id: rawLinkedProposalId });
        } catch {
          embeddedProposal = null;
        }
      }
      const verifiedProposalId = embeddedProposal?.id ?? null;

      const coworkerKey: CoworkerKey =
        task.position_module !== null
          ? coworkerKeyForModule(task.position_module)
          : embeddedProposal
            ? coworkerKeyForProposalKind(embeddedProposal.kind)
            : 'gm';
      const coworkerName = resolveCoworkerName(coworkerKey, roster, task.agent_name);

      const explicitSteps = await loadVyActivitySteps(ctx, 'task', task.id, userId, roster);
      const comments = (
        await ctx.trx
          .selectFrom('ludy_kernel.task_comment')
          .select(['id', 'body', 'author_type', 'author_id', 'created_at'])
          .where('org_id', '=', ctx.orgId)
          .where('task_id', '=', task.id)
          .orderBy('created_at', 'desc')
          .limit(50)
          .execute()
      ).reverse();

      const runIds = [task.checkout_run_id, task.created_by_run].filter(
        (val): val is string => typeof val === 'string' && val.length > 0,
      );
      const runs =
        runIds.length > 0
          ? await ctx.trx
              .selectFrom('ludy_kernel.ai_run')
              .select(['id', 'status', 'error', 'started_at', 'finished_at'])
              .where('org_id', '=', ctx.orgId)
              .where('id', 'in', runIds)
              .limit(10)
              .execute()
          : [];

      const latestExplicitStep = explicitSteps[explicitSteps.length - 1];
      const latestRunStatus =
        runs.find((r) => r.id === task.checkout_run_id)?.status ??
        runs[0]?.status ??
        (latestExplicitStep && (latestExplicitStep.kind === 'failed' || latestExplicitStep.status === 'failed')
          ? 'failed'
          : null);
      const { lifecycleStatus } = mapTaskLifecycle(
        task.status,
        latestRunStatus,
        embeddedProposal?.status === 'pending',
      );

      const mergedSteps: VyTimelineStep[] = [...explicitSteps];
      if (!explicitSteps.some((s) => s.kind === 'started')) {
        mergedSteps.push({
          id: `task-created:${task.id}`,
          stepOrder: 0,
          kind: 'started',
          status: 'done',
          coworkerKey,
          coworkerName,
          actorType: task.created_by_type === 'agent' ? 'agent' : task.created_by_type === 'system' ? 'system' : 'user',
          summary: truncateSummary(task.title),
          occurredAt: toIso(task.created_at),
          source: 'task',
        });
      }

      for (const run of runs) {
        const failed = run.status === 'failed';
        const running = run.status === 'running';
        mergedSteps.push({
          id: `run:${run.id}`,
          stepOrder: 500,
          kind: failed ? 'failed' : 'tool_run',
          status: failed ? 'failed' : running ? 'active' : 'done',
          coworkerKey,
          coworkerName,
          actorType: 'agent',
          summary: failed
            ? truncateSummary(run.error || 'Lượt xử lý AI gặp lỗi')
            : running
              ? 'Đang xử lý công việc'
              : 'Hoàn tất lượt xử lý',
          occurredAt: toIso(run.finished_at ?? run.started_at),
          source: 'ai_run',
        });
      }

      for (const comment of comments) {
        const actorType: VyActivityActorType =
          comment.author_type === 'agent' ? 'agent' : comment.author_type === 'system' ? 'system' : 'user';
        mergedSteps.push({
          id: `comment:${comment.id}`,
          stepOrder: 700,
          kind: 'checkpoint',
          status: 'done',
          coworkerKey: actorType === 'agent' ? coworkerKey : null,
          coworkerName: actorType === 'agent' ? coworkerName : null,
          actorType,
          ...(actorType === 'user' ? { isCurrentUser: comment.author_id === userId } : {}),
          summary: truncateSummary(comment.body),
          occurredAt: toIso(comment.created_at),
          source: 'comment',
        });
      }

      if (embeddedProposal) {
        const proposalSteps = await loadVyActivitySteps(ctx, 'proposal', embeddedProposal.id, userId, roster);
        mergedSteps.push(...proposalSteps);
        const proposalActivity = await loadProposalActivitySteps(ctx, embeddedProposal.id, userId, coworkerKey, roster);
        const hasExplicitDecision = proposalSteps.some((s) => s.kind === 'human_decision');
        for (const act of proposalActivity) {
          if (hasExplicitDecision && act.kind === 'human_decision') continue;
          mergedSteps.push(act);
        }
      }

      const linkedThread = await ctx.trx
        .selectFrom('ludy_kernel.member_coworker_thread')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('member_user_id', '=', userId)
        .where('coworker_key', '=', 'gm')
        .where('archived_at', 'is', null)
        .where((eb) =>
          verifiedProposalId
            ? eb.or([eb('task_id', '=', task.id), eb('proposal_id', '=', verifiedProposalId)])
            : eb('task_id', '=', task.id),
        )
        .orderBy('updated_at', 'desc')
        .limit(1)
        .executeTakeFirst();

      const sourceRecords: VySourceRecord[] = [
        {
          id: task.id,
          label: truncateSummary(task.title),
          kind: 'task',
          href: `/tasks/${encodeURIComponent(task.id)}`,
        },
      ];
      if (embeddedProposal) {
        sourceRecords.push({
          id: embeddedProposal.id,
          label: truncateSummary(embeddedProposal.title),
          kind: 'proposal',
          href: `/inbox/${encodeURIComponent(embeddedProposal.id)}`,
        });
      }

      return {
        subjectType: 'task',
        subjectId: task.id,
        title: task.title,
        description: task.description,
        lifecycleStatus,
        coworkerKey,
        coworkerName,
        dueAt: toIsoOrNull(task.due),
        createdAt: toIso(task.created_at),
        updatedAt: toIso(task.done_at ?? task.updated_at ?? task.created_at),
        taskId: task.id,
        taskStatus: task.status as TaskStatus,
        proposalId: verifiedProposalId,
        linkedThreadId: linkedThread?.id ?? null,
        deepLink: `/tasks/${encodeURIComponent(task.id)}`,
        steps: sortTimelineSteps(mergedSteps),
        embeddedProposal,
        externalMcpProposal: null,
        sourceRecords,
      };
    }

    if (input.subjectType === 'proposal') {
      let embeddedProposal: InboxDetail | null = null;
      try {
        embeddedProposal = await queryOk<InboxDetail>(ctx, 'kernel.inbox.get', { id: input.subjectId });
      } catch (error) {
        if (error instanceof DomainError && error.status === 404) {
          throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy hoạt động này');
        }
        throw error;
      }
      if (!embeddedProposal) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy hoạt động này');
      }

      const coworkerKey = coworkerKeyForProposalKind(embeddedProposal.kind);
      const coworkerName = resolveCoworkerName(coworkerKey, roster);
      const { lifecycleStatus } = mapProposalLifecycle(embeddedProposal.status);

      // Find any linked review task under caller RLS.
      const { rows: linkedTaskRows } = await sql<{ id: string; title: string; status: string }>`
        SELECT id, title, status
          FROM ludy_kernel.task
         WHERE org_id = ${ctx.orgId}::uuid
           AND source_ref->>'type' = 'kernel.proposal'
           AND source_ref->>'id' = ${embeddedProposal.id}
         ORDER BY created_at DESC
         LIMIT 1`.execute(ctx.trx);
      const linkedTask = linkedTaskRows[0] ?? null;

      const explicitSteps = await loadVyActivitySteps(ctx, 'proposal', embeddedProposal.id, userId, roster);
      const activitySteps = await loadProposalActivitySteps(ctx, embeddedProposal.id, userId, coworkerKey, roster);
      const mergedSteps: VyTimelineStep[] = [...explicitSteps];

      // Avoid duplicating human_decision if explicit vy_activity_step already captured it.
      const hasExplicitDecision = explicitSteps.some((s) => s.kind === 'human_decision');
      for (const act of activitySteps) {
        if (hasExplicitDecision && act.kind === 'human_decision') continue;
        mergedSteps.push(act);
      }

      if (linkedTask) {
        const comments = (
          await ctx.trx
            .selectFrom('ludy_kernel.task_comment')
            .select(['id', 'body', 'author_type', 'author_id', 'created_at'])
            .where('org_id', '=', ctx.orgId)
            .where('task_id', '=', linkedTask.id)
            .orderBy('created_at', 'desc')
            .limit(50)
            .execute()
        ).reverse();
        for (const comment of comments) {
          const actorType: VyActivityActorType =
            comment.author_type === 'agent' ? 'agent' : comment.author_type === 'system' ? 'system' : 'user';
          mergedSteps.push({
            id: `comment:${comment.id}`,
            stepOrder: 700,
            kind: 'checkpoint',
            status: 'done',
            coworkerKey: actorType === 'agent' ? coworkerKey : null,
            coworkerName: actorType === 'agent' ? coworkerName : null,
            actorType,
            ...(actorType === 'user' ? { isCurrentUser: comment.author_id === userId } : {}),
            summary: truncateSummary(comment.body),
            occurredAt: toIso(comment.created_at),
            source: 'comment',
          });
        }
      }

      if (mergedSteps.length === 0) {
        mergedSteps.push({
          id: `proposal-created:${embeddedProposal.id}`,
          stepOrder: 0,
          kind: 'proposal_created',
          status: embeddedProposal.status === 'pending' ? 'needs_attention' : 'done',
          coworkerKey,
          coworkerName,
          actorType: embeddedProposal.requestedByAgent || embeddedProposal.requestedByMcp ? 'agent' : 'user',
          summary: truncateSummary(embeddedProposal.title),
          occurredAt: embeddedProposal.createdAt,
          source: 'proposal_activity',
        });
      }

      const linkedThread = await ctx.trx
        .selectFrom('ludy_kernel.member_coworker_thread')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('member_user_id', '=', userId)
        .where('coworker_key', '=', 'gm')
        .where('archived_at', 'is', null)
        .where((eb) =>
          linkedTask
            ? eb.or([eb('proposal_id', '=', embeddedProposal.id), eb('task_id', '=', linkedTask.id)])
            : eb('proposal_id', '=', embeddedProposal.id),
        )
        .orderBy('updated_at', 'desc')
        .limit(1)
        .executeTakeFirst();

      const sourceRecords: VySourceRecord[] = [
        {
          id: embeddedProposal.id,
          label: truncateSummary(embeddedProposal.title),
          kind: 'proposal',
          href: `/inbox/${encodeURIComponent(embeddedProposal.id)}`,
        },
      ];
      if (linkedTask) {
        sourceRecords.push({
          id: linkedTask.id,
          label: truncateSummary(linkedTask.title),
          kind: 'task',
          href: `/tasks/${encodeURIComponent(linkedTask.id)}`,
        });
      }

      return {
        subjectType: 'proposal',
        subjectId: embeddedProposal.id,
        title: embeddedProposal.title,
        description: null,
        lifecycleStatus,
        coworkerKey,
        coworkerName,
        dueAt: embeddedProposal.issueDate ?? null,
        createdAt: embeddedProposal.createdAt,
        updatedAt: embeddedProposal.decidedAt ?? embeddedProposal.createdAt,
        taskId: linkedTask?.id ?? null,
        taskStatus: linkedTask ? (linkedTask.status as TaskStatus) : null,
        proposalId: embeddedProposal.id,
        linkedThreadId: linkedThread?.id ?? null,
        deepLink: `/inbox/${encodeURIComponent(embeddedProposal.id)}`,
        steps: sortTimelineSteps(mergedSteps),
        embeddedProposal,
        externalMcpProposal: null,
        sourceRecords,
      };
    }

    if (input.subjectType === 'routine_run') {
      const { rows: runRows } = await sql<{
        id: string;
        routine_id: string;
        routine_name: string | null;
        status: string;
        summary: string | null;
        error_code: string | null;
        linked_task_id: string | null;
        created_at: Date;
        updated_at: Date;
        finished_at: Date | null;
      }>`
        SELECT rr.id, rr.routine_id, r.name AS routine_name, rr.status, rr.summary, rr.error_code,
               rr.linked_task_id, rr.created_at, rr.updated_at, rr.finished_at
          FROM ludy_kernel.vy_routine_run rr
          LEFT JOIN ludy_kernel.vy_routine r
            ON r.org_id = rr.org_id AND r.id = rr.routine_id
         WHERE rr.org_id = ${ctx.orgId}::uuid
           AND rr.id = ${input.subjectId}::uuid`.execute(ctx.trx);
      const run = runRows[0];
      if (!run) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy hoạt động này');
      }

      const { lifecycleStatus } = mapRoutineRunLifecycle(run.status);
      const explicitSteps = await loadVyActivitySteps(ctx, 'routine_run', run.id, userId, roster);
      const linkedProposals = await ctx.trx
        .selectFrom('ludy_kernel.vy_routine_run_proposal as rp')
        .innerJoin('ludy_kernel.proposal as p', (j) =>
          j.onRef('p.org_id', '=', 'rp.org_id').onRef('p.id', '=', 'rp.proposal_id'),
        )
        .select(['p.id', 'p.kind', 'p.title'])
        .where('rp.org_id', '=', ctx.orgId)
        .where('rp.routine_run_id', '=', run.id)
        .orderBy('rp.created_at', 'asc')
        .limit(25)
        .execute();

      const sourceRecords: VySourceRecord[] = [
        {
          id: run.routine_id,
          label: truncateSummary(run.routine_name || 'Lịch chạy định kỳ của Vy'),
          kind: 'vy_routine',
          href: `/vy/routines/${encodeURIComponent(run.routine_id)}`,
        },
      ];
      if (run.linked_task_id) {
        sourceRecords.push({
          id: run.linked_task_id,
          label: 'Công việc rà soát kết quả',
          kind: 'task',
          href: `/tasks/${encodeURIComponent(run.linked_task_id)}`,
        });
      }
      for (const prop of linkedProposals) {
        sourceRecords.push({
          id: prop.id,
          label: truncateSummary(vyLyDraftTitleForRole(prop.kind, prop.title, ctx.role)),
          kind: 'proposal',
          href: `/inbox/${encodeURIComponent(prop.id)}`,
        });
      }

      const firstProposalId = linkedProposals[0]?.id ?? null;
      let embeddedProposal: InboxDetail | null = null;
      if (firstProposalId) {
        try {
          embeddedProposal = await queryOk<InboxDetail>(ctx, 'kernel.inbox.get', { id: firstProposalId });
        } catch {
          embeddedProposal = null;
        }
      }

      return {
        subjectType: 'routine_run',
        subjectId: run.id,
        title: truncateSummary(run.routine_name || 'Lịch chạy định kỳ của Vy'),
        description: run.summary ?? run.error_code ?? null,
        lifecycleStatus,
        coworkerKey: 'gm',
        coworkerName: resolveCoworkerName('gm', roster),
        dueAt: null,
        createdAt: toIso(run.created_at),
        updatedAt: toIso(run.finished_at ?? run.updated_at ?? run.created_at),
        taskId: run.linked_task_id,
        taskStatus: null,
        proposalId: embeddedProposal?.id ?? null,
        linkedThreadId: null,
        deepLink: `/vy/routines/${encodeURIComponent(run.routine_id)}?run=${encodeURIComponent(run.id)}`,
        steps: sortTimelineSteps(explicitSteps),
        embeddedProposal,
        externalMcpProposal: null,
        sourceRecords,
      };
    }

    // external_mcp_action: preserve externalMcpProposalList role gate (owner/admin/member only, never viewer).
    if (ctx.role === 'viewer') {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy hoạt động này');
    }
    const { rows: mcpRows } = await sql<{
      id: string;
      server_id: string;
      server_name: string | null;
      tool_name: string;
      arguments: unknown;
      summary: string;
      tainted: boolean;
      status: string;
      proposed_by: string;
      decided_by: string | null;
      decided_at: Date | null;
      decision_note: string | null;
      executed_at: Date | null;
      result_preview: string | null;
      error_message: string | null;
      created_at: Date;
      updated_at: Date;
    }>`
      SELECT p.id, p.server_id, s.name AS server_name, p.tool_name, p.arguments, p.summary, p.tainted,
             p.status, p.proposed_by, p.decided_by, p.decided_at, p.decision_note,
             p.executed_at, p.result_preview, p.error_message, p.created_at, p.updated_at
        FROM ludy_kernel.external_mcp_action_proposal p
        LEFT JOIN ludy_kernel.external_mcp_server s
          ON s.org_id = p.org_id AND s.id = p.server_id
       WHERE p.org_id = ${ctx.orgId}::uuid
         AND p.id = ${input.subjectId}::uuid`.execute(ctx.trx);
    const mcp = mcpRows[0];
    if (!mcp) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy hoạt động này');
    }

    const { lifecycleStatus } = mapExternalMcpLifecycle(mcp.status);
    const externalMcpProposal: ExternalMcpProposalView = {
      id: mcp.id,
      serverId: mcp.server_id,
      serverName: mcp.server_name ?? '',
      toolName: mcp.tool_name,
      arguments: isPlainObject(mcp.arguments) ? mcp.arguments : {},
      summary: mcp.summary,
      tainted: true,
      status: mcp.status as ExternalMcpProposalView['status'],
      proposedBy: mcp.proposed_by,
      decidedBy: mcp.decided_by,
      decidedAt: toIsoOrNull(mcp.decided_at),
      decisionNote: mcp.decision_note,
      executedAt: toIsoOrNull(mcp.executed_at),
      resultPreview: mcp.result_preview,
      errorMessage: mcp.error_message,
      createdAt: toIso(mcp.created_at),
    };

    const explicitSteps = await loadVyActivitySteps(ctx, 'external_mcp_action', mcp.id, userId, roster);
    const mergedSteps: VyTimelineStep[] = [...explicitSteps];
    if (explicitSteps.length === 0) {
      mergedSteps.push({
        id: `mcp-created:${mcp.id}`,
        stepOrder: 0,
        kind: 'proposal_created',
        status: mcp.status === 'pending' ? 'needs_attention' : 'done',
        coworkerKey: 'gm',
        coworkerName: resolveCoworkerName('gm', roster),
        actorType: 'agent',
        summary: truncateSummary(mcp.summary || mcp.tool_name),
        occurredAt: toIso(mcp.created_at),
        source: 'external_mcp',
      });
      if (mcp.decided_at) {
        mergedSteps.push({
          id: `mcp-decided:${mcp.id}`,
          stepOrder: 1,
          kind: 'human_decision',
          status: 'done',
          coworkerKey: null,
          coworkerName: null,
          actorType: 'user',
          isCurrentUser: mcp.decided_by === userId,
          summary: mcp.status === 'rejected' ? 'Đã từ chối hành động MCP ngoài' : 'Đã duyệt hành động MCP ngoài',
          occurredAt: toIso(mcp.decided_at),
          source: 'external_mcp',
        });
      }
      if (mcp.executed_at) {
        const failed = mcp.status === 'failed';
        mergedSteps.push({
          id: `mcp-executed:${mcp.id}`,
          stepOrder: 2,
          kind: failed ? 'failed' : 'completed',
          status: failed ? 'failed' : 'done',
          coworkerKey: 'gm',
          coworkerName: resolveCoworkerName('gm', roster),
          actorType: 'system',
          summary: failed
            ? truncateSummary(mcp.error_message || 'Thực thi hành động MCP ngoài thất bại')
            : 'Đã thực thi hành động MCP ngoài',
          occurredAt: toIso(mcp.executed_at),
          source: 'external_mcp',
        });
      }
    }

    return {
      subjectType: 'external_mcp_action',
      subjectId: mcp.id,
      title: truncateSummary(mcp.summary || mcp.tool_name),
      description: mcp.result_preview ?? mcp.error_message ?? null,
      lifecycleStatus,
      coworkerKey: 'gm',
      coworkerName: resolveCoworkerName('gm', roster),
      dueAt: null,
      createdAt: toIso(mcp.created_at),
      updatedAt: toIso(mcp.updated_at ?? mcp.created_at),
      taskId: null,
      taskStatus: null,
      proposalId: null,
      linkedThreadId: null,
      deepLink: '/ai-connections',
      steps: sortTimelineSteps(mergedSteps),
      embeddedProposal: null,
      externalMcpProposal,
      sourceRecords: [
        {
          id: mcp.server_id,
          label: mcp.server_name || mcp.tool_name,
          kind: 'external_mcp_server',
          href: '/ai-connections',
        },
      ],
    };
  },
});

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() in queries.ts.
export const vyActivityQueries: QueryDef<any, any>[] = [vyActivityList, vyActivityDetail];
