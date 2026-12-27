// SPDX-License-Identifier: AGPL-3.0-only
// Vy Workspace v2 structured activity timeline helpers (#13278, Refs #13271; docs/plan/vy-workspace-v2.md section 3.3).
// Every write to ludy_kernel.vy_activity_step locks its parent first on the caller's command transaction (trx):
//   - task and proposal: SELECT ... FOR UPDATE under caller RLS;
//   - external_mcp_action: transaction-scoped advisory lock (synchronized with the AFTER DELETE cleanup trigger
//     under READ COMMITTED) followed by plain SELECT under caller SELECT RLS so ordinary member proposers can
//     append steps without loosening external_mcp_action_proposal_update RLS and without orphan races.
// Note: apply_tenant_rls installs agent_write_guard on vy_activity_step, so org-chart agent contexts cannot write
// directly; steps with actor_type = 'agent' are recorded by worker/system contexts on the agent's behalf.
import { sql } from 'kysely';
import type {
  VyActivityActorType,
  VyActivityCoworkerKey,
  VyActivityStepKind,
  VyActivityStepStatus,
  VyActivitySubjectType,
} from '@ludy/db';
import { DomainError, type CommandContext } from '@ludy/kernel-runtime';
import { acquireAdvisoryXactLock, advisoryLockKey } from './advisory-lock.ts';

export const VY_ACTIVITY_SUMMARY_MAX = 300;
export const VY_ACTIVITY_DETAIL_MAX_KEYS = 16;

const VY_ACTIVITY_DETAIL_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const VY_ACTIVITY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VY_ACTIVITY_ISO_TS_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2}))?$/;
// IDs, codes, enum tokens, and ISO timestamps only: no whitespace, '@', or free-text prose.
const VY_ACTIVITY_DETAIL_CODE_RE = /^[A-Za-z0-9_.:/-]{1,80}$/;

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
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertSafeVyActivityDetail(detail: Record<string, unknown>): void {
  const entries = Object.entries(detail);
  if (entries.length > VY_ACTIVITY_DETAIL_MAX_KEYS) {
    throw new DomainError('INVALID_INPUT', 400, `Trường detail chỉ được chứa tối đa ${VY_ACTIVITY_DETAIL_MAX_KEYS} khóa`);
  }
  for (const [key, value] of entries) {
    if (!VY_ACTIVITY_DETAIL_KEY_RE.test(key)) {
      throw new DomainError('INVALID_INPUT', 400, 'Khóa trong trường detail của bước hoạt động không hợp lệ');
    }
    if (value === null || typeof value === 'boolean') continue;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        throw new DomainError('INVALID_INPUT', 400, 'Giá trị số trong trường detail phải hữu hạn');
      }
      continue;
    }
    if (typeof value === 'string') {
      if (VY_ACTIVITY_UUID_RE.test(value) || VY_ACTIVITY_ISO_TS_RE.test(value)) continue;
      const digitCount = value.replace(/[^0-9]/g, '').length;
      if (!VY_ACTIVITY_DETAIL_CODE_RE.test(value) || digitCount >= 10) {
        throw new DomainError(
          'INVALID_INPUT',
          400,
          'Trường detail chỉ lưu mã định danh, mã trạng thái hoặc số lượng, không chứa văn bản tự do hoặc dữ liệu cá nhân',
        );
      }
      continue;
    }
    throw new DomainError('INVALID_INPUT', 400, 'Trường detail chỉ chấp nhận giá trị đơn (mã, số, boolean hoặc null)');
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
  throw new DomainError('INVALID_INPUT', 400, 'Loại đối tượng bước hoạt động không hợp lệ');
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
    throw new DomainError('INVALID_INPUT', 400, `Tóm tắt bước hoạt động phải từ 1 đến ${VY_ACTIVITY_SUMMARY_MAX} ký tự`);
  }
  const detail = input.detail ?? {};
  if (!isPlainObject(detail)) {
    throw new DomainError('INVALID_INPUT', 400, 'Trường detail của bước hoạt động phải là đối tượng JSON');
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
  };
}
