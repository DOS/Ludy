// SPDX-License-Identifier: AGPL-3.0-only
// Vy Workspace v2 structured activity timeline helpers (#13278, Refs #13271; docs/plan/vy-workspace-v2.md section 3.3).
// Every write to ludy_kernel.vy_activity_step locks its parent row (task, proposal, or external_mcp_action_proposal)
// first via SELECT ... FOR UPDATE on the caller's command transaction (trx) so concurrent writers serialize without
// deadlocks and step_order stays strictly monotonic per (org_id, subject_type, subject_id).
import { sql } from 'kysely';
import type {
  VyActivityActorType,
  VyActivityCoworkerKey,
  VyActivityStepKind,
  VyActivityStepStatus,
  VyActivitySubjectType,
} from '@ludy/db';
import { DomainError, type CommandContext } from '@ludy/kernel-runtime';

export const VY_ACTIVITY_SUMMARY_MAX = 300;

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

/**
 * Acquires a row-level FOR UPDATE lock on the parent subject row inside `trx` under the caller's RLS context.
 * Returns true if the parent row exists and is visible/writable to the caller; false otherwise.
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
  const { rows } = await sql<{ id: string }>`
    SELECT id FROM ludy_kernel.external_mcp_action_proposal
     WHERE org_id = ${orgId}::uuid AND id = ${subjectId}::uuid
     FOR UPDATE`.execute(trx);
  return rows.length === 1;
}

/**
 * Locks the parent subject row FOR UPDATE, allocates the next monotonic step_order, and inserts one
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
