// SPDX-License-Identifier: AGPL-3.0-only
// Stage 11C (S11-3, #6515): Employee self-service profile/bank-change requests and
// employment/income verification letter PDF + Ludy Ky ket eSign handoff.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { memberProfiles } from '@ludy/kernel';
import {
  auditValue,
  tableWrite,
  vietnamToday,
  zHrEmploymentLetterAttachEnvelope,
  zHrEmploymentLetterDecide,
  zHrEmploymentLetterList,
  zHrEmploymentLetterPdfAsk,
  zHrEmploymentLetterRef,
  zHrProfileChangeDecide,
  zHrProfileChangeList,
  zHrProfileChangeRef,
  zHrSelfEmploymentLetterList,
  zHrSelfEmploymentLetterSubmit,
  zHrSelfProfileChangeSubmit,
  zHrSelfProfileChangesGetAsk,
  type HrEmploymentLetterActionResult,
  type HrEmploymentLetterKind,
  type HrEmploymentLetterPdfResult,
  type HrEmploymentLetterStatus,
  type HrEmploymentLetterView,
  type HrProfileChangeActionResult,
  type HrProfileChangeKind,
  type HrProfileChangeStatus,
  type HrProfileChangeSubmitResult,
  type HrProfileChangeView,
  type HrSelfProfileChangesState,
} from '@ludy/kernel-contract';
import { bankByCode, money, toMoney } from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { defaultEmployeeCode } from './contract-pdf.ts';
import { ACCOUNT_PLACE, MANAGERS, lockEmployeeErasure, memberLabel, subjectOf, userOf } from './employees.ts';
import {
  employmentLetterPdfFilename,
  employmentLetterPdfTitle,
  renderEmploymentLetterPdf,
} from './employment-letter-pdf.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';
import { assertNotSelfApprover, resolveSelfEmployee, selfNotLinked, STAFF_ROLES } from './self-helpers.ts';

const PROFILE_CHANGE = hrManifest.tables.ludy_hr.employee_profile_change_request;
const LETTER_REQUEST = hrManifest.tables.ludy_hr.employment_letter_request;

const profileRequestNotFound = () =>
  new DomainError('HR_PROFILE_CHANGE_NOT_FOUND', 404, 'Không tìm thấy yêu cầu cập nhật hồ sơ này');
const invalidProfileRequestState = (message: string) =>
  new DomainError('HR_PROFILE_CHANGE_INVALID_STATE', 409, message);

const letterRequestNotFound = () =>
  new DomainError('HR_EMPLOYMENT_LETTER_NOT_FOUND', 404, 'Không tìm thấy yêu cầu cấp giấy xác nhận này');
const invalidLetterRequestState = (message: string) =>
  new DomainError('HR_EMPLOYMENT_LETTER_INVALID_STATE', 409, message);

export function maskBankAccountNumber(raw: string): string {
  const compact = raw.replace(/\s+/g, '').trim();
  if (compact.length <= 4) return '****';
  return `${'*'.repeat(Math.min(12, Math.max(4, compact.length - 4)))}${compact.slice(-4)}`;
}

async function assertLegalEntityInScope(trx: QueryContext['trx'], entityId: string): Promise<void> {
  const { rows } = await sql<{ scope: string[] }>`SELECT ludy_kernel.ctx_le_scope()::text[] AS scope`.execute(trx);
  const scope = rows[0]?.scope ?? [];
  if (!scope.includes('*') && !scope.includes(entityId)) {
    throw new DomainError('FORBIDDEN', 403, 'Pháp nhân nằm ngoài phạm vi quản lý của bạn');
  }
}

function isoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

async function assertSignEnvelopeExists(ctx: CommandContext, envelopeId: string): Promise<void> {
  if (!ctx.installed('sign')) {
    throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Không tìm thấy hồ sơ ký số trong tổ chức');
  }
  await ctx.query('sign.envelope.get', { envelopeId });
}

interface RawProfileChangeRow {
  id: string;
  legal_entity_id: string;
  employee_id: string;
  employee_name: string;
  department_name: string | null;
  erased_at: Date | string | null;
  requester_user_id: string | null;
  request_kind: HrProfileChangeKind;
  proposed_bank_code: string | null;
  proposed_bank_name: string | null;
  proposed_bank_account_masked: string | null;
  proposed_bank_account_sealed: string | null;
  proposed_phone: string | null;
  proposed_address: string | null;
  proposed_emergency_contact: string | null;
  reason: string | null;
  status: HrProfileChangeStatus;
  decision_note: string | null;
  decided_by: string | null;
  decided_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

async function hydrateProfileChangeViews(
  trx: QueryContext['trx'],
  rows: readonly RawProfileChangeRow[],
): Promise<HrProfileChangeView[]> {
  if (rows.length === 0) return [];
  const deciderIds = rows.map((r) => r.decided_by).filter((id): id is string => id !== null);
  const profiles = deciderIds.length > 0 ? await memberProfiles(trx, deciderIds) : new Map();
  return rows.map((r) => {
    const erased = r.erased_at !== null;
    return {
      id: r.id,
      legalEntityId: r.legal_entity_id,
      employeeId: r.employee_id,
      employeeName: r.employee_name,
      departmentName: erased ? null : r.department_name,
      requesterUserId: erased ? null : r.requester_user_id,
      requestKind: r.request_kind,
      proposedBankCode: erased ? null : r.proposed_bank_code,
      proposedBankName: erased ? null : r.proposed_bank_name,
      proposedBankAccountMasked: erased ? null : r.proposed_bank_account_masked,
      hasProposedBankAccount: !erased && r.proposed_bank_account_sealed !== null,
      proposedPhone: erased ? null : r.proposed_phone,
      proposedAddress: erased ? null : r.proposed_address,
      proposedEmergencyContact: erased ? null : r.proposed_emergency_contact,
      reason: erased ? null : r.reason,
      status: r.status,
      decisionNote: erased ? null : r.decision_note,
      decidedBy: r.decided_by,
      decidedByName: r.decided_by ? memberLabel(profiles.get(r.decided_by)) : null,
      decidedAt: r.decided_at === null ? null : isoString(r.decided_at),
      createdAt: isoString(r.created_at),
      updatedAt: isoString(r.updated_at),
    };
  });
}

async function queryProfileChangeViews(
  trx: QueryContext['trx'],
  orgId: string,
  filters: {
    employeeId?: string;
    status?: HrProfileChangeStatus;
    requestKind?: HrProfileChangeKind;
    limit: number;
  },
): Promise<HrProfileChangeView[]> {
  let q = trx
    .selectFrom('ludy_hr.employee_profile_change_request as r')
    .innerJoin('ludy_hr.payroll_employee as e', (j) =>
      j.onRef('e.org_id', '=', 'r.org_id').onRef('e.id', '=', 'r.employee_id'),
    )
    .leftJoin('ludy_hr.department as d', (j) =>
      j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
    )
    .select([
      'r.id',
      'r.legal_entity_id',
      'r.employee_id',
      'e.display_name as employee_name',
      'e.erased_at',
      'd.name as department_name',
      'r.requester_user_id',
      'r.request_kind',
      'r.proposed_bank_code',
      'r.proposed_bank_name',
      'r.proposed_bank_account_masked',
      'r.proposed_bank_account_sealed',
      'r.proposed_phone',
      'r.proposed_address',
      'r.proposed_emergency_contact',
      'r.reason',
      'r.status',
      'r.decision_note',
      'r.decided_by',
      'r.decided_at',
      'r.created_at',
      'r.updated_at',
    ])
    .where('r.org_id', '=', orgId)
    .orderBy('r.created_at', 'desc')
    .orderBy('r.id', 'desc')
    .limit(filters.limit);

  if (filters.employeeId !== undefined) q = q.where('r.employee_id', '=', filters.employeeId);
  if (filters.status !== undefined) q = q.where('r.status', '=', filters.status);
  if (filters.requestKind !== undefined) q = q.where('r.request_kind', '=', filters.requestKind);

  const rows = (await q.execute()) as RawProfileChangeRow[];
  return hydrateProfileChangeViews(trx, rows);
}

interface RawEmploymentLetterRow {
  id: string;
  legal_entity_id: string;
  employee_id: string;
  employee_name: string;
  department_name: string | null;
  job_title: string | null;
  erased_at: Date | string | null;
  requester_user_id: string | null;
  letter_kind: HrEmploymentLetterKind;
  include_salary: boolean;
  purpose: string | null;
  status: HrEmploymentLetterStatus;
  decision_note: string | null;
  decided_by: string | null;
  decided_at: Date | string | null;
  sign_envelope_id: string | null;
  pdf_file_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

async function hydrateEmploymentLetterViews(
  trx: QueryContext['trx'],
  rows: readonly RawEmploymentLetterRow[],
): Promise<HrEmploymentLetterView[]> {
  if (rows.length === 0) return [];
  const deciderIds = rows.map((r) => r.decided_by).filter((id): id is string => id !== null);
  const profiles = deciderIds.length > 0 ? await memberProfiles(trx, deciderIds) : new Map();
  return rows.map((r) => {
    const erased = r.erased_at !== null;
    return {
      id: r.id,
      legalEntityId: r.legal_entity_id,
      employeeId: r.employee_id,
      employeeName: r.employee_name,
      departmentName: erased ? null : r.department_name,
      jobTitle: erased ? null : r.job_title,
      requesterUserId: erased ? null : r.requester_user_id,
      letterKind: r.letter_kind,
      includeSalary: r.include_salary,
      purpose: erased ? null : r.purpose,
      status: r.status,
      decisionNote: erased ? null : r.decision_note,
      decidedBy: r.decided_by,
      decidedByName: r.decided_by ? memberLabel(profiles.get(r.decided_by)) : null,
      decidedAt: r.decided_at === null ? null : isoString(r.decided_at),
      signEnvelopeId: r.sign_envelope_id,
      pdfFileId: r.pdf_file_id,
      createdAt: isoString(r.created_at),
      updatedAt: isoString(r.updated_at),
    };
  });
}

async function queryEmploymentLetterViews(
  trx: QueryContext['trx'],
  orgId: string,
  filters: {
    employeeId?: string;
    status?: HrEmploymentLetterStatus;
    letterKind?: HrEmploymentLetterKind;
    limit: number;
  },
): Promise<HrEmploymentLetterView[]> {
  let q = trx
    .selectFrom('ludy_hr.employment_letter_request as r')
    .innerJoin('ludy_hr.payroll_employee as e', (j) =>
      j.onRef('e.org_id', '=', 'r.org_id').onRef('e.id', '=', 'r.employee_id'),
    )
    .leftJoin('ludy_hr.department as d', (j) =>
      j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
    )
    .select([
      'r.id',
      'r.legal_entity_id',
      'r.employee_id',
      'e.display_name as employee_name',
      'e.job_title',
      'e.erased_at',
      'd.name as department_name',
      'r.requester_user_id',
      'r.letter_kind',
      'r.include_salary',
      'r.purpose',
      'r.status',
      'r.decision_note',
      'r.decided_by',
      'r.decided_at',
      'r.sign_envelope_id',
      'r.pdf_file_id',
      'r.created_at',
      'r.updated_at',
    ])
    .where('r.org_id', '=', orgId)
    .orderBy('r.created_at', 'desc')
    .orderBy('r.id', 'desc')
    .limit(filters.limit);

  if (filters.employeeId !== undefined) q = q.where('r.employee_id', '=', filters.employeeId);
  if (filters.status !== undefined) q = q.where('r.status', '=', filters.status);
  if (filters.letterKind !== undefined) q = q.where('r.letter_kind', '=', filters.letterKind);

  const rows = (await q.execute()) as RawEmploymentLetterRow[];
  return hydrateEmploymentLetterViews(trx, rows);
}

// ============================================================================
// 1. Self-Service Profile & Bank-Account Change Requests
// ============================================================================
export const selfProfileChangesGet = defineQuery({
  name: 'hr.self.profile_changes.get',
  input: zHrSelfProfileChangesGetAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx): Promise<HrSelfProfileChangesState> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    const record = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['address', 'phone', 'emergency_contact', 'bank_code', 'bank_account_sealed', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', emp.id)
      .executeTakeFirstOrThrow();

    const erased = record.erased_at !== null;
    const requests = await queryProfileChangeViews(ctx.trx, ctx.orgId, {
      employeeId: emp.id,
      limit: 50,
    });

    return {
      employeeId: emp.id,
      address: erased ? null : record.address,
      phone: erased ? null : record.phone,
      emergencyContact: erased ? null : record.emergency_contact,
      bankCode: erased ? null : record.bank_code,
      hasBankAccount: !erased && record.bank_account_sealed !== null,
      requests,
    };
  },
});

export const selfProfileChangeSubmit = defineCommand({
  name: 'hr.self.profile_change.submit',
  input: zHrSelfProfileChangeSubmit,
  sealedInput: ['bankAccountNumber'],
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_profile_change_request', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'requester_user_id',
      'request_kind',
      'proposed_bank_code',
      'proposed_bank_name',
      'proposed_bank_account_masked',
      'proposed_bank_account_sealed',
      'proposed_phone',
      'proposed_address',
      'proposed_emergency_contact',
      'reason',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrProfileChangeSubmitResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, emp.id);
    const record = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['status', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', emp.id)
      .executeTakeFirst();
    if (!record || record.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa theo yêu cầu');
    }
    if (record.status !== 'active') {
      throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Nhân viên đã nghỉ việc, không thể gửi yêu cầu cập nhật hồ sơ');
    }

    let proposedBankCode: string | null = null;
    let proposedBankName: string | null = null;
    let proposedBankAccountMasked: string | null = null;
    let proposedBankAccountSealed: string | null = null;
    let proposedPhone: string | null = null;
    let proposedAddress: string | null = null;
    let proposedEmergencyContact: string | null = null;

    if (input.requestKind === 'bank_account') {
      const bank = bankByCode(input.bankCode as string);
      if (!bank) {
        throw new DomainError('HR_BANK_UNKNOWN', 422, 'Ngân hàng này không có trong danh sách ngân hàng của Ludy');
      }
      const rawAccount = (input.bankAccountNumber as string).trim();
      proposedBankCode = bank.code;
      proposedBankName = (input.bankName?.trim() || bank.shortName || bank.name).slice(0, 120);
      proposedBankAccountMasked = maskBankAccountNumber(rawAccount);
      proposedBankAccountSealed = await ctx.seal(subjectOf(emp.id), ACCOUNT_PLACE, rawAccount);
    } else if (input.requestKind === 'contact') {
      proposedPhone = (input.phone as string).trim();
    } else if (input.requestKind === 'address') {
      proposedAddress = (input.address as string).trim();
    } else if (input.requestKind === 'emergency_contact') {
      proposedEmergencyContact = (input.emergencyContact as string).trim();
    }

    const inserted = await ctx.trx
      .insertInto('ludy_hr.employee_profile_change_request')
      .values({
        org_id: ctx.orgId,
        employee_id: emp.id,
        requester_user_id: callerUserId,
        request_kind: input.requestKind,
        proposed_bank_code: proposedBankCode,
        proposed_bank_name: proposedBankName,
        proposed_bank_account_masked: proposedBankAccountMasked,
        proposed_bank_account_sealed: proposedBankAccountSealed,
        proposed_phone: proposedPhone,
        proposed_address: proposedAddress,
        proposed_emergency_contact: proposedEmergencyContact,
        reason: input.reason ?? null,
        status: 'pending',
        created_by: callerUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'legal_entity_id'])
      .executeTakeFirstOrThrow();

    ctx.audit({
      requestId: inserted.id,
      employeeId: emp.id,
      legalEntityId: inserted.legal_entity_id,
      requestKind: input.requestKind,
      bankAccountSealed: auditValue(PROFILE_CHANGE, 'proposed_bank_account_sealed', proposedBankAccountSealed),
    });

    return { requestId: inserted.id, status: 'pending' };
  },
});

export const selfProfileChangeCancel = defineCommand({
  name: 'hr.self.profile_change.cancel',
  input: zHrProfileChangeRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { requestId: string }) => ({ type: 'hr.employee_profile_change_request', id: input.requestId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'employee_profile_change_request', ['status', 'updated_at'])],
  handler: async (ctx, input): Promise<HrProfileChangeActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    const preRead = await ctx.trx
      .selectFrom('ludy_hr.employee_profile_change_request')
      .select(['id', 'employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .executeTakeFirst();
    if (!preRead) throw profileRequestNotFound();
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.employee_profile_change_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'request_kind', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw profileRequestNotFound();
    await assertLegalEntityInScope(ctx.trx, existing.legal_entity_id);
    if (existing.employee_id !== emp.id) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ nhân viên đã gửi mới có thể hủy yêu cầu này');
    }
    if (existing.status !== 'pending') {
      throw invalidProfileRequestState('Chỉ hủy được yêu cầu cập nhật hồ sơ đang chờ duyệt');
    }

    await ctx.trx
      .updateTable('ludy_hr.employee_profile_change_request')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      requestId: existing.id,
      employeeId: existing.employee_id,
      requestKind: existing.request_kind,
      toStatus: 'cancelled',
    });

    return {
      requestId: existing.id,
      employeeId: existing.employee_id,
      requestKind: existing.request_kind as HrProfileChangeKind,
      status: 'cancelled',
    };
  },
});

export const profileChangeList = defineQuery({
  name: 'hr.profile_change.list',
  input: zHrProfileChangeList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrProfileChangeView[]> => {
    userOf(ctx.actor);
    return queryProfileChangeViews(ctx.trx, ctx.orgId, {
      ...(input.employeeId !== undefined ? { employeeId: input.employeeId } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.requestKind !== undefined ? { requestKind: input.requestKind } : {}),
      limit: input.limit,
    });
  },
});

export const profileChangeDecide = defineCommand({
  name: 'hr.profile_change.decide',
  input: zHrProfileChangeDecide,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { requestId: string }) => ({ type: 'hr.employee_profile_change_request', id: input.requestId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', [
      'bank_code',
      'bank_account_sealed',
      'phone',
      'address',
      'emergency_contact',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_profile_change_request', [
      'status',
      'decision_note',
      'decided_by',
      'decided_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrProfileChangeActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = ctx.role;
    if (!role) throw new DomainError('FORBIDDEN', 403, 'Chưa xác định vai trò trong tổ chức');

    const preRead = await ctx.trx
      .selectFrom('ludy_hr.employee_profile_change_request')
      .select(['id', 'employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .executeTakeFirst();
    if (!preRead) throw profileRequestNotFound();
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);

    const selfApproved = await assertNotSelfApprover(
      ctx.trx,
      ctx.orgId,
      callerUserId,
      role,
      preRead.employee_id,
      true,
    );

    const emp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'legal_entity_id', 'status', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', preRead.employee_id)
      .forUpdate()
      .executeTakeFirst();
    if (!emp || emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã xóa theo yêu cầu');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.employee_profile_change_request')
      .select([
        'id',
        'legal_entity_id',
        'employee_id',
        'request_kind',
        'proposed_bank_code',
        'proposed_bank_account_sealed',
        'proposed_phone',
        'proposed_address',
        'proposed_emergency_contact',
        'status',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw profileRequestNotFound();
    await assertLegalEntityInScope(ctx.trx, existing.legal_entity_id);
    if (existing.status !== 'pending') {
      throw invalidProfileRequestState('Yêu cầu cập nhật hồ sơ này đã được xử lý trước đó');
    }

    const isBankApprove = existing.request_kind === 'bank_account' && input.decision === 'approve';
    if (isBankApprove) {
      if (ctx.actor.type !== 'user' || !hasFreshMfa(ctx.actor)) {
        throw new DomainError(
          'STEP_UP_REQUIRED',
          403,
          'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để duyệt đổi tài khoản ngân hàng',
        );
      }
      if (emp.status !== 'active') {
        throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Nhân viên đã nghỉ việc, không thể duyệt đổi tài khoản ngân hàng');
      }
      if (!existing.proposed_bank_code || !existing.proposed_bank_account_sealed || !bankByCode(existing.proposed_bank_code)) {
        throw invalidProfileRequestState('Yêu cầu đổi tài khoản ngân hàng thiếu thông tin ngân hàng hợp lệ');
      }
    } else if (input.decision === 'approve' && emp.status !== 'active') {
      throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Nhân viên đã nghỉ việc, không thể duyệt cập nhật hồ sơ');
    }

    const nextStatus = input.decision === 'approve' ? 'approved' : 'rejected';

    if (input.decision === 'approve') {
      const empPatch: {
        bank_code?: string | null;
        bank_account_sealed?: string | null;
        phone?: string | null;
        address?: string | null;
        emergency_contact?: string | null;
        updated_at: Date;
      } = { updated_at: ctx.now };

      if (existing.request_kind === 'bank_account') {
        empPatch.bank_code = existing.proposed_bank_code;
        empPatch.bank_account_sealed = existing.proposed_bank_account_sealed;
      } else if (existing.request_kind === 'contact') {
        empPatch.phone = existing.proposed_phone;
      } else if (existing.request_kind === 'address') {
        empPatch.address = existing.proposed_address;
      } else if (existing.request_kind === 'emergency_contact') {
        empPatch.emergency_contact = existing.proposed_emergency_contact;
      }

      await ctx.trx
        .updateTable('ludy_hr.payroll_employee')
        .set(empPatch)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', emp.id)
        .execute();
    }

    await ctx.trx
      .updateTable('ludy_hr.employee_profile_change_request')
      .set({
        status: nextStatus,
        decided_by: callerUserId,
        decided_at: ctx.now,
        ...(input.decisionNote !== undefined ? { decision_note: input.decisionNote } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      requestId: existing.id,
      employeeId: existing.employee_id,
      requestKind: existing.request_kind,
      decision: nextStatus,
      bankAccountSealed: auditValue(PROFILE_CHANGE, 'proposed_bank_account_sealed', existing.proposed_bank_account_sealed),
      stepUpVerified: isBankApprove,
      selfApproved,
      decisionNote: auditValue(PROFILE_CHANGE, 'decision_note', input.decisionNote ?? null),
    });

    return {
      requestId: existing.id,
      employeeId: existing.employee_id,
      requestKind: existing.request_kind as HrProfileChangeKind,
      status: nextStatus,
    };
  },
});

// ============================================================================
// 2. Employment & Income Verification Letter Requests + PDF -> eSign
// ============================================================================
export const selfEmploymentLetterList = defineQuery({
  name: 'hr.self.employment_letter.list',
  input: zHrSelfEmploymentLetterList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrEmploymentLetterView[]> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();
    return queryEmploymentLetterViews(ctx.trx, ctx.orgId, {
      employeeId: emp.id,
      ...(input.status !== undefined ? { status: input.status } : {}),
      limit: input.limit,
    });
  },
});

export const selfEmploymentLetterSubmit = defineCommand({
  name: 'hr.self.employment_letter.submit',
  input: zHrSelfEmploymentLetterSubmit,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employment_letter_request', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'requester_user_id',
      'letter_kind',
      'include_salary',
      'purpose',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<{ requestId: string; status: 'pending' }> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, emp.id);
    const record = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['status', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', emp.id)
      .executeTakeFirst();
    if (!record || record.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa theo yêu cầu');
    }
    if (record.status !== 'active') {
      throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Nhân viên đã nghỉ việc, không thể gửi yêu cầu cấp giấy xác nhận');
    }

    const includeSalary = input.letterKind === 'income_verification' ? input.includeSalary : false;
    const inserted = await ctx.trx
      .insertInto('ludy_hr.employment_letter_request')
      .values({
        org_id: ctx.orgId,
        employee_id: emp.id,
        requester_user_id: callerUserId,
        letter_kind: input.letterKind,
        include_salary: includeSalary,
        purpose: input.purpose ?? null,
        status: 'pending',
        created_by: callerUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'legal_entity_id'])
      .executeTakeFirstOrThrow();

    ctx.audit({
      requestId: inserted.id,
      employeeId: emp.id,
      legalEntityId: inserted.legal_entity_id,
      letterKind: input.letterKind,
      includeSalary,
    });

    return { requestId: inserted.id, status: 'pending' };
  },
});

export const selfEmploymentLetterCancel = defineCommand({
  name: 'hr.self.employment_letter.cancel',
  input: zHrEmploymentLetterRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { requestId: string }) => ({ type: 'hr.employment_letter_request', id: input.requestId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'employment_letter_request', ['status', 'updated_at'])],
  handler: async (ctx, input): Promise<HrEmploymentLetterActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    const preRead = await ctx.trx
      .selectFrom('ludy_hr.employment_letter_request')
      .select(['id', 'employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .executeTakeFirst();
    if (!preRead) throw letterRequestNotFound();
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.employment_letter_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'letter_kind', 'status', 'sign_envelope_id', 'pdf_file_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw letterRequestNotFound();
    await assertLegalEntityInScope(ctx.trx, existing.legal_entity_id);
    if (existing.employee_id !== emp.id) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ nhân viên đã gửi mới có thể hủy yêu cầu này');
    }
    if (existing.status !== 'pending') {
      throw invalidLetterRequestState('Chỉ hủy được yêu cầu cấp giấy xác nhận đang chờ duyệt');
    }

    await ctx.trx
      .updateTable('ludy_hr.employment_letter_request')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      requestId: existing.id,
      employeeId: existing.employee_id,
      letterKind: existing.letter_kind,
      toStatus: 'cancelled',
    });

    return {
      requestId: existing.id,
      employeeId: existing.employee_id,
      letterKind: existing.letter_kind as HrEmploymentLetterKind,
      status: 'cancelled',
      signEnvelopeId: null,
      pdfFileId: null,
    };
  },
});

export const employmentLetterList = defineQuery({
  name: 'hr.employment_letter.list',
  input: zHrEmploymentLetterList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrEmploymentLetterView[]> => {
    userOf(ctx.actor);
    return queryEmploymentLetterViews(ctx.trx, ctx.orgId, {
      ...(input.employeeId !== undefined ? { employeeId: input.employeeId } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.letterKind !== undefined ? { letterKind: input.letterKind } : {}),
      limit: input.limit,
    });
  },
});

export const employmentLetterDecide = defineCommand({
  name: 'hr.employment_letter.decide',
  input: zHrEmploymentLetterDecide,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { requestId: string }) => ({ type: 'hr.employment_letter_request', id: input.requestId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employment_letter_request', [
      'status',
      'decision_note',
      'decided_by',
      'decided_at',
      'sign_envelope_id',
      'pdf_file_id',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrEmploymentLetterActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = ctx.role;
    if (!role) throw new DomainError('FORBIDDEN', 403, 'Chưa xác định vai trò trong tổ chức');

    const preRead = await ctx.trx
      .selectFrom('ludy_hr.employment_letter_request')
      .select(['id', 'employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .executeTakeFirst();
    if (!preRead) throw letterRequestNotFound();
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);

    const selfApproved = await assertNotSelfApprover(
      ctx.trx,
      ctx.orgId,
      callerUserId,
      role,
      preRead.employee_id,
      true,
    );

    const emp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'status', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', preRead.employee_id)
      .executeTakeFirst();
    if (!emp || emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã xóa theo yêu cầu');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.employment_letter_request')
      .select([
        'id',
        'legal_entity_id',
        'employee_id',
        'letter_kind',
        'status',
        'decided_by',
        'decided_at',
        'sign_envelope_id',
        'pdf_file_id',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw letterRequestNotFound();
    await assertLegalEntityInScope(ctx.trx, existing.legal_entity_id);

    if (input.decision === 'issue') {
      if (existing.status !== 'pending' && existing.status !== 'approved') {
        throw invalidLetterRequestState('Chỉ phát hành được yêu cầu đang chờ duyệt hoặc đã duyệt');
      }
      if (emp.status !== 'active') {
        throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Nhân viên đã nghỉ việc, không thể phát hành giấy xác nhận');
      }
    } else {
      if (existing.status !== 'pending') {
        throw invalidLetterRequestState('Yêu cầu cấp giấy xác nhận này đã được xử lý trước đó');
      }
      if (input.decision === 'approve' && emp.status !== 'active') {
        throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Nhân viên đã nghỉ việc, không thể duyệt giấy xác nhận');
      }
      if (input.signEnvelopeId !== undefined || input.pdfFileId !== undefined) {
        throw invalidLetterRequestState('Chỉ gắn tệp PDF hoặc hồ sơ ký khi phát hành giấy xác nhận');
      }
    }

    if (input.signEnvelopeId !== undefined) {
      await assertSignEnvelopeExists(ctx, input.signEnvelopeId);
    }
    if (input.pdfFileId !== undefined) {
      const file = await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.pdfFileId)
        .executeTakeFirst();
      if (!file) {
        throw new DomainError('SIGN_FILE_NOT_FOUND', 404, 'Không tìm thấy tệp PDF đã lưu trong tổ chức');
      }
    }

    const nextStatus: 'approved' | 'rejected' | 'issued' =
      input.decision === 'approve' ? 'approved' : input.decision === 'reject' ? 'rejected' : 'issued';
    const nextSignEnvelopeId = input.signEnvelopeId ?? existing.sign_envelope_id;
    const nextPdfFileId = input.pdfFileId ?? existing.pdf_file_id;
    const keepApprovedStamp = existing.status === 'approved' && existing.decided_by !== null && existing.decided_at !== null;

    await ctx.trx
      .updateTable('ludy_hr.employment_letter_request')
      .set({
        status: nextStatus,
        decided_by: keepApprovedStamp ? existing.decided_by : callerUserId,
        decided_at: keepApprovedStamp ? existing.decided_at : ctx.now,
        ...(input.decisionNote !== undefined ? { decision_note: input.decisionNote } : {}),
        ...(nextStatus === 'issued' ? { sign_envelope_id: nextSignEnvelopeId, pdf_file_id: nextPdfFileId } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      requestId: existing.id,
      employeeId: existing.employee_id,
      letterKind: existing.letter_kind,
      decision: nextStatus,
      hasSignEnvelope: nextSignEnvelopeId !== null,
      selfApproved,
      decisionNote: auditValue(LETTER_REQUEST, 'decision_note', input.decisionNote ?? null),
    });

    return {
      requestId: existing.id,
      employeeId: existing.employee_id,
      letterKind: existing.letter_kind as HrEmploymentLetterKind,
      status: nextStatus,
      signEnvelopeId: nextSignEnvelopeId,
      pdfFileId: nextPdfFileId,
    };
  },
});

export const employmentLetterAttachEnvelope = defineCommand({
  name: 'hr.employment_letter.attach_envelope',
  input: zHrEmploymentLetterAttachEnvelope,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { requestId: string }) => ({ type: 'hr.employment_letter_request', id: input.requestId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employment_letter_request', [
      'status',
      'sign_envelope_id',
      'pdf_file_id',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrEmploymentLetterActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = ctx.role;
    if (!role) throw new DomainError('FORBIDDEN', 403, 'Chưa xác định vai trò trong tổ chức');

    const preRead = await ctx.trx
      .selectFrom('ludy_hr.employment_letter_request')
      .select(['id', 'employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .executeTakeFirst();
    if (!preRead) throw letterRequestNotFound();
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
    await assertNotSelfApprover(ctx.trx, ctx.orgId, callerUserId, role, preRead.employee_id, true);

    const emp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', preRead.employee_id)
      .executeTakeFirst();
    if (!emp || emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã xóa theo yêu cầu');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.employment_letter_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'letter_kind', 'status', 'sign_envelope_id', 'pdf_file_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw letterRequestNotFound();
    await assertLegalEntityInScope(ctx.trx, existing.legal_entity_id);
    if (existing.status !== 'approved' && existing.status !== 'issued') {
      throw invalidLetterRequestState('Chỉ gửi qua Ludy Ký kết được giấy xác nhận đã duyệt hoặc đã phát hành');
    }
    if (existing.sign_envelope_id !== null) {
      throw invalidLetterRequestState('Giấy xác nhận này đã gắn hồ sơ Ludy Ký kết rồi');
    }

    await assertSignEnvelopeExists(ctx, input.signEnvelopeId);

    let nextPdfFileId = existing.pdf_file_id;
    if (input.pdfFileId !== undefined && existing.pdf_file_id === null) {
      const file = await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.pdfFileId)
        .executeTakeFirst();
      if (!file) {
        throw new DomainError('SIGN_FILE_NOT_FOUND', 404, 'Không tìm thấy tệp PDF đã lưu trong tổ chức');
      }
      nextPdfFileId = input.pdfFileId;
    }

    await ctx.trx
      .updateTable('ludy_hr.employment_letter_request')
      .set({
        status: 'issued',
        sign_envelope_id: input.signEnvelopeId,
        pdf_file_id: nextPdfFileId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      requestId: existing.id,
      employeeId: existing.employee_id,
      letterKind: existing.letter_kind,
      signEnvelopeId: input.signEnvelopeId,
    });

    return {
      requestId: existing.id,
      employeeId: existing.employee_id,
      letterKind: existing.letter_kind as HrEmploymentLetterKind,
      status: 'issued',
      signEnvelopeId: input.signEnvelopeId,
      pdfFileId: nextPdfFileId,
    };
  },
});

function contractTypeLabel(contractType: string | null | undefined): string {
  if (contractType === 'indefinite') return 'Không xác định thời hạn / Indefinite term';
  if (contractType === 'fixed_term') return 'Xác định thời hạn / Fixed term';
  return 'Thỏa thuận lao động hiện hành / Current employment agreement';
}

export const employmentLetterPdf = defineQuery({
  name: 'hr.employment_letter.pdf',
  input: zHrEmploymentLetterPdfAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrEmploymentLetterPdfResult> => {
    const callerUserId = userOf(ctx.actor);
    const req = await ctx.trx
      .selectFrom('ludy_hr.employment_letter_request')
      .select([
        'id',
        'legal_entity_id',
        'employee_id',
        'letter_kind',
        'include_salary',
        'purpose',
        'status',
        'decided_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .executeTakeFirst();
    if (!req) throw letterRequestNotFound();
    await assertLegalEntityInScope(ctx.trx, req.legal_entity_id);

    if (ctx.role !== 'owner' && ctx.role !== 'admin') {
      const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
      if (!emp || emp.id !== req.employee_id) {
        throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền tải giấy xác nhận của nhân viên khác');
      }
    }

    if (req.status !== 'approved' && req.status !== 'issued') {
      throw invalidLetterRequestState('Giấy xác nhận chỉ xuất PDF sau khi nhân sự đã duyệt hoặc phát hành');
    }

    const employee = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .leftJoin('ludy_hr.department as d', (j) =>
        j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
      )
      .select([
        'e.id',
        'e.legal_entity_id',
        'e.display_name',
        'e.job_title',
        'e.user_id',
        'e.erased_at',
        'e.advance_terms_snapshot',
        'd.name as department_name',
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.id', '=', req.employee_id)
      .executeTakeFirst();
    if (!employee) throw letterRequestNotFound();
    if (employee.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa theo yêu cầu, không xuất lại PDF được');
    }

    const [entity, tenant, employments, candidate, memberMap] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['name', 'tax_code'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', req.legal_entity_id)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'tax_code', 'address'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_employment')
        .select(['effective_from', 'contract_type', 'base_wage'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', employee.id)
        .orderBy('effective_from', 'asc')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.candidate')
        .select(['email'])
        .where('org_id', '=', ctx.orgId)
        .where('hired_employee_id', '=', employee.id)
        .where('erased_at', 'is', null)
        .orderBy('updated_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
      employee.user_id !== null ? memberProfiles(ctx.trx, [employee.user_id]) : Promise.resolve(new Map()),
    ]);

    const snapshotTerms: { effective_from: string; contract_type: string; base_wage: string }[] = Array.isArray(
      employee.advance_terms_snapshot,
    )
      ? [...(employee.advance_terms_snapshot as { effective_from?: unknown; contract_type?: unknown; base_wage?: unknown }[])]
          .filter(
            (item): item is { effective_from: string; contract_type: string; base_wage: string } =>
              Boolean(item) &&
              typeof item.effective_from === 'string' &&
              typeof item.contract_type === 'string' &&
              typeof item.base_wage === 'string',
          )
          .sort((a, b) => (a.effective_from < b.effective_from ? -1 : a.effective_from > b.effective_from ? 1 : 0))
      : [];

    // payroll_employment is owner_admin-only RLS; fall back to payroll_employee.advance_terms_snapshot when a linked member requests their own PDF.
    const termHistory =
      employments.length > 0
        ? employments.map((row) => ({
            effectiveFrom: iso(row.effective_from),
            contractType: row.contract_type,
            baseWage: row.base_wage,
          }))
        : snapshotTerms.map((row) => ({
            effectiveFrom: row.effective_from.slice(0, 10),
            contractType: row.contract_type,
            baseWage: row.base_wage,
          }));

    const firstEmployment = termHistory[0] ?? null;
    const latestEmployment = termHistory.length > 0 ? termHistory[termHistory.length - 1]! : null;
    const hireDate = firstEmployment?.effectiveFrom ?? null;

    let verifiedMonthlyGross: string | null = null;
    let salarySourceLabel: string | null = null;
    if (req.letter_kind === 'income_verification' && req.include_salary) {
      const latestRunLine = await ctx.trx
        .selectFrom('ludy_hr.payroll_line as l')
        .innerJoin('ludy_hr.payroll_run as r', (j) =>
          j.onRef('r.org_id', '=', 'l.org_id').onRef('r.id', '=', 'l.run_id'),
        )
        .select(['l.gross', 'r.month'])
        .where('l.org_id', '=', ctx.orgId)
        .where('l.employee_id', '=', employee.id)
        .where('l.kind', '=', 'pay')
        .where('l.status', '=', 'calculated')
        .where('r.status', 'in', ['approved', 'paid', 'closed'])
        .orderBy('r.month', 'desc')
        .limit(1)
        .executeTakeFirst();

      if (latestRunLine && latestRunLine.gross !== null && money(latestRunLine.gross).greaterThan(0)) {
        verifiedMonthlyGross = toMoney(money(latestRunLine.gross));
        salarySourceLabel = `Bảng lương kỳ ${latestRunLine.month} (đã duyệt)`;
      } else if (latestEmployment && latestEmployment.baseWage && money(latestEmployment.baseWage).greaterThan(0)) {
        verifiedMonthlyGross = toMoney(money(latestEmployment.baseWage));
        salarySourceLabel = 'Mức lương cơ bản theo hợp đồng lao động hiện hành';
      }
    }

    const issuedOn = req.decided_at ? iso(req.decided_at) : vietnamToday();
    const bytes = renderEmploymentLetterPdf({
      requestId: req.id,
      letterKind: req.letter_kind as HrEmploymentLetterKind,
      includeSalary: req.include_salary,
      issuedOn,
      purpose: req.purpose,
      legalEntityName: entity?.name ?? tenant?.name ?? 'Doanh nghiệp',
      legalEntityTaxCode: entity?.tax_code ?? tenant?.tax_code ?? null,
      legalEntityAddress: tenant?.address ?? null,
      employeeName: employee.display_name,
      employeeCode: defaultEmployeeCode(employee.id) ?? employee.id.slice(0, 8).toUpperCase(),
      departmentName: employee.department_name ?? null,
      jobTitle: employee.job_title ?? null,
      hireDate,
      contractTypeLabel: contractTypeLabel(latestEmployment?.contractType),
      verifiedMonthlyGross,
      salarySourceLabel,
      includeSignTags: input.includeSignTags ?? false,
    });

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const memberEmail = employee.user_id !== null ? memberMap.get(employee.user_id)?.email ?? null : null;
    const employeeEmail = memberEmail ?? candidate?.email ?? null;

    return {
      requestId: req.id,
      filename: employmentLetterPdfFilename(employee.display_name, req.letter_kind as HrEmploymentLetterKind, req.id),
      title: employmentLetterPdfTitle(employee.display_name, req.letter_kind as HrEmploymentLetterKind),
      contentType: 'application/pdf',
      sha256,
      pdfBase64: Buffer.from(bytes).toString('base64'),
      employeeEmail,
    };
  },
});

export const hrStage11cCommands = [
  selfProfileChangeSubmit,
  selfProfileChangeCancel,
  profileChangeDecide,
  selfEmploymentLetterSubmit,
  selfEmploymentLetterCancel,
  employmentLetterDecide,
  employmentLetterAttachEnvelope,
];

export const hrStage11cQueries = [
  selfProfileChangesGet,
  profileChangeList,
  selfEmploymentLetterList,
  employmentLetterList,
  employmentLetterPdf,
];
