// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 7E (#5382): 1-click internal payslip publishing receipts (`ludy_hr.payslip_receipt`)
// and audited handbook/policy read acknowledgements (`ludy_hr.policy_acknowledgement`).
import { sql } from 'kysely';
import {
  auditValue,
  tableWrite,
  zHrPayslipDisputeResolve,
  zHrPayslipPublish,
  zHrPayslipReceiptList,
  zHrPolicyAcknowledgementList,
  zHrPolicyPublish,
  zHrSelfPayslipDispute,
  zHrSelfPayslipReceiptList,
  zHrSelfPayslipReceiptRef,
  zHrSelfPolicyAcknowledge,
  zHrSelfPolicyList,
  type HrPayslipPublishResult,
  type HrPayslipReceiptView,
  type HrPolicyAcknowledgementView,
  type HrPolicyNotesListResult,
  type HrPolicyPublishResult,
  type HrSelfPayslipReceiptView,
  type HrSelfPolicyAcknowledgementView,
  type Note,
  type NoteSummary,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { MANAGERS, resolveEntity, userOf } from './employees.ts';
import { STAFF_ROLES, resolveSelfEmployee, selfNotLinked } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { runNotFound } from './payroll-run.ts';

const PAYSLIP_RECEIPT = hrManifest.tables.ludy_hr.payslip_receipt;

const receiptNotFound = () =>
  new DomainError('HR_PAYSLIP_RECEIPT_NOT_FOUND', 404, 'Không tìm thấy phiếu lương đã phát hành này');
const policyAckNotFound = () =>
  new DomainError('HR_POLICY_ACK_NOT_FOUND', 404, 'Không tìm thấy yêu cầu xác nhận nội quy này');

const isoTs = (v: Date | string | null): string | null => (v === null ? null : new Date(v).toISOString());

async function lockSelfReceiptRow(ctx: QueryContext, employeeId: string, receiptId: string) {
  const row = await ctx.trx
    .selectFrom('ludy_hr.payslip_receipt')
    .select(['id', 'run_id', 'status', 'viewed_at'])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', '=', employeeId)
    .where('id', '=', receiptId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw receiptNotFound();
  return row;
}

async function loadSelfReceiptRow(ctx: QueryContext, employeeId: string, receiptId: string) {
  const row = await ctx.trx
    .selectFrom('ludy_hr.payslip_receipt as pr')
    .innerJoin('ludy_hr.payroll_run as r', (j) => j.onRef('r.org_id', '=', 'pr.org_id').onRef('r.id', '=', 'pr.run_id'))
    .leftJoin('ludy_hr.payroll_line as l', (j) =>
      j
        .onRef('l.org_id', '=', 'pr.org_id')
        .onRef('l.run_id', '=', 'pr.run_id')
        .onRef('l.employee_id', '=', 'pr.employee_id')
        .on('l.kind', '=', 'pay'),
    )
    .select([
      'pr.id',
      'pr.run_id',
      'l.id as line_id',
      'r.month',
      'pr.status',
      'pr.published_at',
      'pr.viewed_at',
      'pr.confirmed_at',
      'pr.disputed_at',
      'pr.dispute_reason',
      'pr.resolved_at',
      'pr.resolution_note',
    ])
    .where('pr.org_id', '=', ctx.orgId)
    .where('pr.employee_id', '=', employeeId)
    .where('pr.id', '=', receiptId)
    .executeTakeFirst();
  if (!row) throw receiptNotFound();
  return row;
}

function toSelfReceiptView(row: Awaited<ReturnType<typeof loadSelfReceiptRow>>): HrSelfPayslipReceiptView {
  return {
    id: row.id,
    runId: row.run_id,
    lineId: row.line_id ?? null,
    month: row.month,
    status: row.status,
    publishedAt: new Date(row.published_at).toISOString(),
    viewedAt: isoTs(row.viewed_at),
    confirmedAt: isoTs(row.confirmed_at),
    disputedAt: isoTs(row.disputed_at),
    disputeReason: row.dispute_reason,
    resolvedAt: isoTs(row.resolved_at),
    resolutionNote: row.resolution_note,
  };
}

export interface PublishPayslipReceiptsCoreResult {
  runId: string;
  legalEntityId: string;
  month: string;
  publishedCount: number;
  alreadyPublishedCount: number;
}

export async function publishPayslipReceiptsCore(
  ctx: CommandContext,
  runId: string,
): Promise<PublishPayslipReceiptsCoreResult> {
  const callerUserId = userOf(ctx.actor);
  const run = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'legal_entity_id', 'month', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', runId)
    .forShare()
    .executeTakeFirst();
  if (!run) throw runNotFound();
  if (run.status === 'draft') {
    throw new DomainError('HR_RUN_NOT_APPROVED', 409, 'Chỉ phát hành được phiếu lương cho bảng lương đã duyệt');
  }

  const eligibleLines = await ctx.trx
    .selectFrom('ludy_hr.payroll_line as l')
    .innerJoin('ludy_hr.payroll_employee as e', (j) =>
      j.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.employee_id'),
    )
    .select(['l.employee_id'])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.run_id', '=', run.id)
    .where('l.kind', '=', 'pay')
    .where('l.status', '=', 'calculated')
    .where('e.erased_at', 'is', null)
    .execute();

  const existing = await ctx.trx
    .selectFrom('ludy_hr.payslip_receipt')
    .select(['employee_id'])
    .where('org_id', '=', ctx.orgId)
    .where('run_id', '=', run.id)
    .execute();
  const existingIds = new Set(existing.map((r) => r.employee_id));
  const toInsert = eligibleLines.filter((l) => !existingIds.has(l.employee_id));

  let insertedCount = 0;
  if (toInsert.length > 0) {
    const inserted = await ctx.trx
      .insertInto('ludy_hr.payslip_receipt')
      .values(
        toInsert.map((l) => ({
          org_id: ctx.orgId,
          legal_entity_id: run.legal_entity_id,
          run_id: run.id,
          employee_id: l.employee_id,
          status: 'published' as const,
          published_by: callerUserId,
          published_at: ctx.now,
          created_by: callerUserId,
        })),
      )
      .onConflict((oc) => oc.columns(['org_id', 'run_id', 'employee_id']).doNothing())
      .returning(['id'])
      .execute();
    insertedCount = inserted.length;
  }

  return {
    runId: run.id,
    legalEntityId: run.legal_entity_id,
    month: run.month,
    publishedCount: insertedCount,
    alreadyPublishedCount: Math.max(0, eligibleLines.length - insertedCount),
  };
}

export const payslipPublish = defineCommand({
  name: 'hr.payslip.publish',
  input: zHrPayslipPublish,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.payroll_run', id: input.runId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payslip_receipt', [
      'legal_entity_id',
      'run_id',
      'employee_id',
      'status',
      'published_by',
      'published_at',
      'created_by',
    ]),
  ],
  handler: async (ctx, input): Promise<HrPayslipPublishResult> => {
    const res = await publishPayslipReceiptsCore(ctx, input.runId);
    ctx.audit({
      runId: res.runId,
      legalEntityId: res.legalEntityId,
      publishedCount: res.publishedCount,
      alreadyPublishedCount: res.alreadyPublishedCount,
    });

    return {
      runId: res.runId,
      publishedCount: res.publishedCount,
      alreadyPublishedCount: res.alreadyPublishedCount,
    };
  },
});

export const payslipReceiptList = defineQuery({
  name: 'hr.payslip.receipt.list',
  input: zHrPayslipReceiptList,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.payroll_run', id: input.runId }),
  handler: async (ctx, input): Promise<HrPayslipReceiptView[]> => {
    const rows = await ctx.trx
      .selectFrom('ludy_hr.payslip_receipt as pr')
      .leftJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'pr.org_id').onRef('e.id', '=', 'pr.employee_id'),
      )
      .leftJoin('ludy_hr.payroll_line as l', (j) =>
        j
          .onRef('l.org_id', '=', 'pr.org_id')
          .onRef('l.run_id', '=', 'pr.run_id')
          .onRef('l.employee_id', '=', 'pr.employee_id')
          .on('l.kind', '=', 'pay'),
      )
      .select([
        'pr.id',
        'pr.legal_entity_id',
        'pr.run_id',
        'l.id as line_id',
        'pr.employee_id',
        sql<string | null>`CASE WHEN e.erased_at IS NULL THEN e.display_name ELSE NULL END`.as('employee_name'),
        'pr.status',
        'pr.published_at',
        'pr.viewed_at',
        'pr.confirmed_at',
        'pr.disputed_at',
        sql<string | null>`CASE WHEN e.erased_at IS NULL THEN pr.dispute_reason ELSE NULL END`.as('dispute_reason'),
        'pr.resolved_by',
        'pr.resolved_at',
        sql<string | null>`CASE WHEN e.erased_at IS NULL THEN pr.resolution_note ELSE NULL END`.as('resolution_note'),
      ])
      .where('pr.org_id', '=', ctx.orgId)
      .where('pr.run_id', '=', input.runId)
      .orderBy('pr.published_at', 'desc')
      .orderBy('pr.id', 'asc')
      .execute();

    return rows.map((r) => ({
      id: r.id,
      legalEntityId: r.legal_entity_id,
      runId: r.run_id,
      lineId: r.line_id ?? null,
      employeeId: r.employee_id,
      employeeName: r.employee_name ?? null,
      status: r.status,
      publishedAt: new Date(r.published_at).toISOString(),
      viewedAt: isoTs(r.viewed_at),
      confirmedAt: isoTs(r.confirmed_at),
      disputedAt: isoTs(r.disputed_at),
      disputeReason: r.dispute_reason ?? null,
      resolvedBy: r.resolved_by ?? null,
      resolvedAt: isoTs(r.resolved_at),
      resolutionNote: r.resolution_note ?? null,
    }));
  },
});

export const payslipDisputeResolve = defineCommand({
  name: 'hr.payslip.dispute.resolve',
  input: zHrPayslipDisputeResolve,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.payslip_receipt', id: input.receiptId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payslip_receipt', [
      'status',
      'confirmed_at',
      'resolved_by',
      'resolved_at',
      'resolution_note',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrPayslipReceiptView> => {
    const callerUserId = userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.payslip_receipt as pr')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'pr.org_id').onRef('e.id', '=', 'pr.employee_id'),
      )
      .select(['pr.id', 'pr.legal_entity_id', 'pr.run_id', 'pr.employee_id', 'pr.status', 'pr.disputed_by', 'e.display_name', 'e.erased_at', 'e.user_id'])
      .where('pr.org_id', '=', ctx.orgId)
      .where('pr.id', '=', input.receiptId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw receiptNotFound();
    if (existing.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa, không xử lý được thắc mắc');
    }
    if (existing.user_id === callerUserId || existing.disputed_by === callerUserId) {
      throw new DomainError(
        'HR_PAYSLIP_DISPUTE_SELF_RESOLVE_FORBIDDEN',
        403,
        'Không thể tự xử lý thắc mắc phiếu lương của chính mình',
      );
    }
    if (existing.status !== 'disputed') {
      throw new DomainError('HR_PAYSLIP_NOT_DISPUTED', 409, 'Phiếu lương này không ở trạng thái đang thắc mắc');
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.payslip_receipt')
      .set({
        status: 'confirmed',
        confirmed_at: ctx.now,
        resolved_by: callerUserId,
        resolved_at: ctx.now,
        resolution_note: input.resolutionNote,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    const line = await ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', updated.run_id)
      .where('employee_id', '=', updated.employee_id)
      .where('kind', '=', 'pay')
      .executeTakeFirst();

    ctx.audit({
      receiptId: updated.id,
      runId: updated.run_id,
      employeeId: updated.employee_id,
      resolutionNote: auditValue(PAYSLIP_RECEIPT, 'resolution_note', input.resolutionNote),
    });

    return {
      id: updated.id,
      legalEntityId: updated.legal_entity_id,
      runId: updated.run_id,
      lineId: line?.id ?? null,
      employeeId: updated.employee_id,
      employeeName: existing.display_name,
      status: updated.status,
      publishedAt: new Date(updated.published_at).toISOString(),
      viewedAt: isoTs(updated.viewed_at),
      confirmedAt: isoTs(updated.confirmed_at),
      disputedAt: isoTs(updated.disputed_at),
      disputeReason: updated.dispute_reason,
      resolvedBy: updated.resolved_by,
      resolvedAt: isoTs(updated.resolved_at),
      resolutionNote: updated.resolution_note,
    };
  },
});

export const selfPayslipReceiptList = defineQuery({
  name: 'hr.self.payslip_receipt.list',
  input: zHrSelfPayslipReceiptList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrSelfPayslipReceiptView[]> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) return [];

    const rows = await ctx.trx
      .selectFrom('ludy_hr.payslip_receipt as pr')
      .innerJoin('ludy_hr.payroll_run as r', (j) => j.onRef('r.org_id', '=', 'pr.org_id').onRef('r.id', '=', 'pr.run_id'))
      .leftJoin('ludy_hr.payroll_line as l', (j) =>
        j
          .onRef('l.org_id', '=', 'pr.org_id')
          .onRef('l.run_id', '=', 'pr.run_id')
          .onRef('l.employee_id', '=', 'pr.employee_id')
          .on('l.kind', '=', 'pay'),
      )
      .select([
        'pr.id',
        'pr.run_id',
        'l.id as line_id',
        'r.month',
        'pr.status',
        'pr.published_at',
        'pr.viewed_at',
        'pr.confirmed_at',
        'pr.disputed_at',
        'pr.dispute_reason',
        'pr.resolved_at',
        'pr.resolution_note',
      ])
      .where('pr.org_id', '=', ctx.orgId)
      .where('pr.employee_id', '=', emp.id)
      .orderBy('r.month', 'desc')
      .orderBy('pr.published_at', 'desc')
      .limit(input.limit)
      .execute();

    return rows.map((row) => toSelfReceiptView(row));
  },
});

export const selfPayslipView = defineCommand({
  name: 'hr.self.payslip.view',
  input: zHrSelfPayslipReceiptRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input) => ({ type: 'hr.payslip_receipt', id: input.receiptId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'payslip_receipt', ['status', 'viewed_at', 'updated_at'])],
  handler: async (ctx, input): Promise<HrSelfPayslipReceiptView> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    const row = await lockSelfReceiptRow(ctx, emp.id, input.receiptId);
    if (row.status === 'published') {
      await ctx.trx
        .updateTable('ludy_hr.payslip_receipt')
        .set({ status: 'viewed', viewed_at: ctx.now, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
      ctx.audit({ receiptId: row.id, runId: row.run_id, employeeId: emp.id, status: 'viewed' });
      return toSelfReceiptView(await loadSelfReceiptRow(ctx, emp.id, input.receiptId));
    }

    ctx.audit({ receiptId: row.id, runId: row.run_id, employeeId: emp.id, status: row.status });
    return toSelfReceiptView(await loadSelfReceiptRow(ctx, emp.id, input.receiptId));
  },
});

export const selfPayslipConfirm = defineCommand({
  name: 'hr.self.payslip.confirm',
  input: zHrSelfPayslipReceiptRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input) => ({ type: 'hr.payslip_receipt', id: input.receiptId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payslip_receipt', ['status', 'viewed_at', 'confirmed_at', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrSelfPayslipReceiptView> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    const row = await lockSelfReceiptRow(ctx, emp.id, input.receiptId);
    if (row.status !== 'published' && row.status !== 'viewed') {
      throw new DomainError('HR_PAYSLIP_RECEIPT_INVALID_STATE', 409, 'Phiếu lương này không thể xác nhận ở trạng thái hiện tại');
    }

    await ctx.trx
      .updateTable('ludy_hr.payslip_receipt')
      .set({
        status: 'confirmed',
        viewed_at: row.viewed_at ?? ctx.now,
        confirmed_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    ctx.audit({ receiptId: row.id, runId: row.run_id, employeeId: emp.id, status: 'confirmed' });
    return toSelfReceiptView(await loadSelfReceiptRow(ctx, emp.id, input.receiptId));
  },
});

export const selfPayslipDispute = defineCommand({
  name: 'hr.self.payslip.dispute',
  input: zHrSelfPayslipDispute,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input) => ({ type: 'hr.payslip_receipt', id: input.receiptId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payslip_receipt', [
      'status',
      'viewed_at',
      'disputed_at',
      'disputed_by',
      'dispute_reason',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrSelfPayslipReceiptView> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    const row = await lockSelfReceiptRow(ctx, emp.id, input.receiptId);
    if (row.status !== 'published' && row.status !== 'viewed') {
      throw new DomainError('HR_PAYSLIP_RECEIPT_INVALID_STATE', 409, 'Phiếu lương này không thể gửi thắc mắc ở trạng thái hiện tại');
    }

    const disputeReason = input.reason;

    await ctx.trx
      .updateTable('ludy_hr.payslip_receipt')
      .set({
        status: 'disputed',
        viewed_at: row.viewed_at ?? ctx.now,
        disputed_at: ctx.now,
        disputed_by: callerUserId,
        dispute_reason: disputeReason,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    ctx.audit({
      receiptId: row.id,
      runId: row.run_id,
      employeeId: emp.id,
      status: 'disputed',
      disputeReason: auditValue(PAYSLIP_RECEIPT, 'dispute_reason', disputeReason),
    });
    return toSelfReceiptView(await loadSelfReceiptRow(ctx, emp.id, input.receiptId));
  },
});

async function loadSharedPolicyNote(ctx: QueryContext, noteId: string): Promise<{ available: boolean; note: Note | null }> {
  if (!ctx.installed('notes')) return { available: false, note: null };
  try {
    const res = await ctx.query<Note>('notes.note.get', { noteId });
    if (res.status === 'not_installed') return { available: false, note: null };
    const n = res.value;
    if (n.visibility !== 'org' || n.deletedAt !== null || n.archivedAt !== null) {
      return { available: true, note: null };
    }
    return { available: true, note: n };
  } catch (error: unknown) {
    if (error instanceof DomainError && error.code === 'MODULE_OFF') {
      return { available: false, note: null };
    }
    if (error instanceof DomainError && error.code === 'NOTE_NOT_FOUND') {
      return { available: true, note: null };
    }
    throw error;
  }
}

async function loadSharedPolicyNotes(
  ctx: QueryContext,
  noteIds: readonly string[],
): Promise<Map<string, string>> {
  const bodies = new Map<string, string>();
  if (noteIds.length === 0 || !ctx.installed('notes')) return bodies;
  try {
    const res = await ctx.query<Array<{ id: string; body: string }>>('notes.note.shared_bodies', {
      noteIds: [...noteIds],
    });
    if (res.status === 'not_installed') return bodies;
    for (const row of res.value) {
      bodies.set(row.id, row.body);
    }
    return bodies;
  } catch (error: unknown) {
    if (error instanceof DomainError && error.code === 'MODULE_OFF') {
      return bodies;
    }
    throw error;
  }
}

export const policyNotesList = defineQuery({
  name: 'hr.policy.notes.list',
  input: zHrSelfPolicyList.pick({}).optional(),
  access: MANAGERS,
  handler: async (ctx): Promise<HrPolicyNotesListResult> => {
    if (!ctx.installed('notes')) return { notesAvailable: false, notes: [] };
    try {
      const res = await ctx.query<NoteSummary[]>('notes.note.list', { view: 'shared', limit: 50 });
      if (res.status === 'not_installed') return { notesAvailable: false, notes: [] };
      const notes = res.value
        .filter((n) => n.visibility === 'org' && n.deletedAt === null && n.archivedAt === null)
        .map((n) => ({
          id: n.id,
          title: n.title,
          updatedAt: n.updatedAt,
        }));
      return { notesAvailable: true, notes };
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'MODULE_OFF') {
        return { notesAvailable: false, notes: [] };
      }
      throw error;
    }
  },
});

export const policyPublish = defineCommand({
  name: 'hr.policy.publish',
  input: zHrPolicyPublish,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({
    type: 'hr.policy_acknowledgement',
    id: input.noteId ?? input.legalEntityId ?? '00000000-0000-0000-0000-000000000000',
  }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'policy_acknowledgement', [
      'legal_entity_id',
      'employee_id',
      'note_id',
      'policy_title',
      'policy_version',
      'status',
      'created_by',
    ]),
  ],
  handler: async (ctx, input): Promise<HrPolicyPublishResult> => {
    const callerUserId = userOf(ctx.actor);
    const legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    let resolvedTitle = input.policyTitle?.trim() ?? '';

    if (input.noteId !== undefined) {
      const { available, note } = await loadSharedPolicyNote(ctx, input.noteId);
      if (!available) {
        throw new DomainError('MODULE_OFF', 404, 'Mô-đun Ghi chú chưa được bật');
      }
      if (!note) {
        throw new DomainError('HR_POLICY_NOTE_NOT_SHARED', 422, 'Chỉ phát hành được tài liệu đang chia sẻ toàn tổ chức');
      }
      if (resolvedTitle === '') {
        resolvedTitle = note.title.trim().slice(0, 200);
      }
    }

    if (resolvedTitle === '') {
      throw new DomainError('HR_POLICY_TITLE_REQUIRED', 422, 'Tên nội quy hoặc tài liệu không được để trống');
    }

    const activeEmployees = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('status', '=', 'active')
      .where('erased_at', 'is', null)
      .execute();

    const existing = await ctx.trx
      .selectFrom('ludy_hr.policy_acknowledgement')
      .select(['employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('policy_title', '=', resolvedTitle)
      .where('policy_version', '=', input.policyVersion)
      .execute();
    const existingIds = new Set(existing.map((r) => r.employee_id));
    const toInsert = activeEmployees.filter((e) => !existingIds.has(e.id));

    if (toInsert.length > 0) {
      await ctx.trx
        .insertInto('ludy_hr.policy_acknowledgement')
        .values(
          toInsert.map((e) => ({
            org_id: ctx.orgId,
            legal_entity_id: legalEntityId,
            employee_id: e.id,
            note_id: input.noteId ?? null,
            policy_title: resolvedTitle,
            policy_version: input.policyVersion,
            status: 'pending' as const,
            created_by: callerUserId,
          })),
        )
        .onConflict((oc) =>
          oc.columns(['org_id', 'legal_entity_id', 'employee_id', 'policy_title', 'policy_version']).doNothing(),
        )
        .execute();
    }

    ctx.audit({
      legalEntityId,
      noteId: input.noteId ?? null,
      policyVersion: input.policyVersion,
      publishedCount: toInsert.length,
      alreadyPublishedCount: activeEmployees.length - toInsert.length,
    });

    return {
      legalEntityId,
      noteId: input.noteId ?? null,
      policyTitle: resolvedTitle,
      policyVersion: input.policyVersion,
      publishedCount: toInsert.length,
      alreadyPublishedCount: activeEmployees.length - toInsert.length,
    };
  },
});

export const policyAcknowledgementList = defineQuery({
  name: 'hr.policy.acknowledgement.list',
  input: zHrPolicyAcknowledgementList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrPolicyAcknowledgementView[]> => {
    let q = ctx.trx
      .selectFrom('ludy_hr.policy_acknowledgement as pa')
      .leftJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'pa.org_id').onRef('e.id', '=', 'pa.employee_id'),
      )
      .select([
        'pa.id',
        'pa.legal_entity_id',
        'pa.employee_id',
        sql<string | null>`CASE WHEN e.erased_at IS NULL THEN e.display_name ELSE NULL END`.as('employee_name'),
        'pa.note_id',
        'pa.policy_title',
        'pa.policy_version',
        'pa.status',
        'pa.acknowledged_at',
        'pa.created_at',
      ])
      .where('pa.org_id', '=', ctx.orgId);

    if (input.legalEntityId !== undefined) q = q.where('pa.legal_entity_id', '=', input.legalEntityId);
    if (input.policyVersion !== undefined) q = q.where('pa.policy_version', '=', input.policyVersion);
    if (input.status !== undefined) q = q.where('pa.status', '=', input.status);

    const rows = await q.orderBy('pa.created_at', 'desc').orderBy('pa.id', 'asc').limit(input.limit).execute();

    return rows.map((r) => ({
      id: r.id,
      legalEntityId: r.legal_entity_id,
      employeeId: r.employee_id,
      employeeName: r.employee_name ?? null,
      noteId: r.note_id ?? null,
      policyTitle: r.policy_title,
      policyVersion: r.policy_version,
      status: r.status,
      acknowledgedAt: isoTs(r.acknowledged_at),
      createdAt: new Date(r.created_at).toISOString(),
    }));
  },
});

export const selfPolicyList = defineQuery({
  name: 'hr.self.policy.acknowledgement.list',
  input: zHrSelfPolicyList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrSelfPolicyAcknowledgementView[]> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) return [];

    let q = ctx.trx
      .selectFrom('ludy_hr.policy_acknowledgement as pa')
      .select([
        'pa.id',
        'pa.note_id',
        'pa.policy_title',
        'pa.policy_version',
        'pa.status',
        'pa.acknowledged_at',
        'pa.created_at',
      ])
      .where('pa.org_id', '=', ctx.orgId)
      .where('pa.employee_id', '=', emp.id);

    if (input.status !== undefined) q = q.where('pa.status', '=', input.status);

    const rows = await q.orderBy('pa.created_at', 'desc').orderBy('pa.id', 'asc').limit(input.limit).execute();

    const uniqueNoteIds = [...new Set(rows.map((r) => r.note_id).filter((id): id is string => id !== null))];
    const noteBodies = await loadSharedPolicyNotes(ctx, uniqueNoteIds);

    return rows.map((r) => {
      const noteBody = r.note_id !== null ? (noteBodies.get(r.note_id) ?? null) : null;
      return {
        id: r.id,
        noteId: r.note_id ?? null,
        policyTitle: r.policy_title,
        policyVersion: r.policy_version,
        noteBody,
        noteAvailable: noteBody !== null,
        status: r.status,
        acknowledgedAt: isoTs(r.acknowledged_at),
        createdAt: new Date(r.created_at).toISOString(),
      };
    });
  },
});

export const selfPolicyAcknowledge = defineCommand({
  name: 'hr.self.policy.acknowledge',
  input: zHrSelfPolicyAcknowledge,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input) => ({ type: 'hr.policy_acknowledgement', id: input.acknowledgementId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'policy_acknowledgement', ['status', 'acknowledged_at', 'updated_at'])],
  handler: async (ctx, input): Promise<HrSelfPolicyAcknowledgementView> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    const existing = await ctx.trx
      .selectFrom('ludy_hr.policy_acknowledgement')
      .select(['id', 'note_id', 'policy_title', 'policy_version', 'status', 'acknowledged_at', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('id', '=', input.acknowledgementId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw policyAckNotFound();

    let status = existing.status;
    let acknowledgedAt = existing.acknowledged_at;
    if (existing.status === 'pending') {
      const updated = await ctx.trx
        .updateTable('ludy_hr.policy_acknowledgement')
        .set({
          status: 'acknowledged',
          acknowledged_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning(['status', 'acknowledged_at'])
        .executeTakeFirstOrThrow();
      status = updated.status;
      acknowledgedAt = updated.acknowledged_at;
    }

    const noteInfo = existing.note_id !== null ? await loadSharedPolicyNote(ctx, existing.note_id) : null;
    ctx.audit({
      acknowledgementId: existing.id,
      employeeId: emp.id,
      policyVersion: existing.policy_version,
      status,
    });

    return {
      id: existing.id,
      noteId: existing.note_id ?? null,
      policyTitle: existing.policy_title,
      policyVersion: existing.policy_version,
      noteBody: noteInfo?.note?.body ?? null,
      noteAvailable: Boolean(noteInfo?.available && noteInfo?.note !== null),
      status,
      acknowledgedAt: isoTs(acknowledgedAt),
      createdAt: new Date(existing.created_at).toISOString(),
    };
  },
});

export const hrPayslipPolicyCommands = [
  payslipPublish,
  payslipDisputeResolve,
  selfPayslipView,
  selfPayslipConfirm,
  selfPayslipDispute,
  policyPublish,
  selfPolicyAcknowledge,
];

export const hrPayslipPolicyQueries = [
  payslipReceiptList,
  selfPayslipReceiptList,
  policyNotesList,
  policyAcknowledgementList,
  selfPolicyList,
];
