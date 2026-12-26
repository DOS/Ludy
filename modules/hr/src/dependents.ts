// SPDX-License-Identifier: AGPL-3.0-only
// Self-service PIT dependent registration drafts & HR verification workflow (#6010 Stage 9B).
// Employees submit dependent registration requests on /hr/my (optionally using Stage 7D zero-LLM
// sandboxed OCR autofill with zero raw image persistence); HR owners/admins verify and approve
// before committing to ludy_hr.payroll_dependent.
import { sql } from 'kysely';
import {
  auditValue,
  tableWrite,
  vietnamToday,
  zHrDependentRequestDecide,
  zHrDependentRequestList,
  zHrDependentRequestRef,
  zHrSelfDependentRequestSubmit,
  zHrSelfDependentsGetAsk,
  type HrDependentRequestActionResult,
  type HrDependentRequestApproveResult,
  type HrDependentRequestStatus,
  type HrDependentRequestView,
  type HrDependentView,
  type HrRelation,
  type HrSelfDependentSubmitResult,
  type HrSelfDependentsState,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  DEPENDENT_COLUMNS,
  DEPENDENT_IDENTITY_PLACE,
  DEPENDENT_TAX_CODE_PLACE,
  MANAGERS,
  lockEmployeeErasure,
  requireValidTaxCodeForOrg,
  subjectOf,
  userOf,
} from './employees.ts';
import { assertNotSelfApprover, resolveSelfEmployee, selfNotLinked, STAFF_ROLES } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';

const DEPENDENT_REQUEST = hrManifest.tables.ludy_hr.dependent_request;

const dependentRequestNotFound = () =>
  new DomainError('HR_DEPENDENT_REQUEST_NOT_FOUND', 404, 'Không tìm thấy yêu cầu đăng ký người phụ thuộc này');
const invalidDependentRequestState = (message: string) =>
  new DomainError('HR_DEPENDENT_REQUEST_INVALID_STATE', 409, message);

async function assertLegalEntityInScope(trx: QueryContext['trx'], entityId: string): Promise<void> {
  const { rows } = await sql<{ scope: string[] }>`SELECT ludy_kernel.ctx_le_scope()::text[] AS scope`.execute(trx);
  const scope = rows[0]?.scope ?? [];
  if (!scope.includes('*') && !scope.includes(entityId)) {
    throw new DomainError('FORBIDDEN', 403, 'Pháp nhân nằm ngoài phạm vi quản lý của bạn');
  }
}

async function preReadAndLockEmployeeErasure(
  trx: QueryContext['trx'],
  orgId: string,
  requestId: string,
): Promise<{ id: string; employee_id: string }> {
  const preRead = await trx
    .selectFrom('ludy_hr.dependent_request')
    .select(['id', 'employee_id'])
    .where('org_id', '=', orgId)
    .where('id', '=', requestId)
    .executeTakeFirst();
  if (!preRead) throw dependentRequestNotFound();
  await lockEmployeeErasure(trx, orgId, preRead.employee_id);
  return preRead;
}

interface RawDependentRequestRow {
  id: string;
  legal_entity_id: string;
  employee_id: string;
  employee_name: string;
  department_name: string | null;
  erased_at: Date | string | null;
  full_name: string;
  relationship: HrRelation;
  birth_date: Date | string | null;
  registered_on: Date | string;
  national_id_sealed: string | null;
  tax_code_sealed: string | null;
  status: HrDependentRequestStatus;
  note: string | null;
  decision_note: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | string | null;
  payroll_dependent_id: string | null;
  created_at: Date | string;
}

function mapDependentRequestView(row: RawDependentRequestRow): HrDependentRequestView {
  const erased = row.erased_at !== null;
  return {
    id: row.id,
    employeeId: row.employee_id,
    employeeName: row.employee_name,
    legalEntityId: row.legal_entity_id,
    departmentName: erased ? null : row.department_name,
    fullName: row.full_name,
    relationship: row.relationship,
    birthDate: erased || row.birth_date === null ? null : iso(row.birth_date),
    registeredOn: iso(row.registered_on),
    hasIdentityNumber: !erased && row.national_id_sealed !== null,
    hasTaxCode: !erased && row.tax_code_sealed !== null,
    status: row.status,
    note: erased ? null : row.note,
    decisionNote: erased ? null : row.decision_note,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at === null ? null : new Date(row.reviewed_at).toISOString(),
    payrollDependentId: row.payroll_dependent_id,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

async function queryDependentRequestViews(
  trx: QueryContext['trx'],
  orgId: string,
  filters: { employeeId?: string; status?: HrDependentRequestStatus; limit: number },
): Promise<HrDependentRequestView[]> {
  let q = trx
    .selectFrom('ludy_hr.dependent_request as r')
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
      'r.full_name',
      'r.relationship',
      'r.birth_date',
      'r.registered_on',
      'r.national_id_sealed',
      'r.tax_code_sealed',
      'r.status',
      'r.note',
      'r.decision_note',
      'r.reviewed_by',
      'r.reviewed_at',
      'r.payroll_dependent_id',
      'r.created_at',
    ])
    .where('r.org_id', '=', orgId)
    .orderBy('r.created_at', 'desc')
    .orderBy('r.id', 'desc')
    .limit(filters.limit);

  if (filters.employeeId !== undefined) {
    q = q.where('r.employee_id', '=', filters.employeeId);
  }
  if (filters.status !== undefined) {
    q = q.where('r.status', '=', filters.status);
  }
  const rows = (await q.execute()) as RawDependentRequestRow[];
  return rows.map(mapDependentRequestView);
}

export const selfDependentsGet = defineQuery({
  name: 'hr.self.dependents.get',
  input: zHrSelfDependentsGetAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx): Promise<HrSelfDependentsState> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    const depResult = await sql<{
      id: string;
      display_name: string;
      relation: string;
      birth_date: string | null;
      registered_on: string;
      ended_on: string | null;
      has_identity_number: boolean;
      has_tax_code: boolean;
    }>`
      SELECT id, display_name, relation, birth_date, registered_on, ended_on, has_identity_number, has_tax_code
      FROM ludy_hr.self_payroll_dependents(${ctx.orgId}::uuid)
    `.execute(ctx.trx);

    const dependents: HrDependentView[] = depResult.rows.map((d) => ({
      id: d.id,
      displayName: d.display_name,
      relation: d.relation as HrRelation,
      birthDate: d.birth_date,
      registeredOn: d.registered_on,
      endedOn: d.ended_on,
      hasIdentityNumber: d.has_identity_number,
      hasTaxCode: d.has_tax_code,
    }));

    const requests = await queryDependentRequestViews(ctx.trx, ctx.orgId, {
      employeeId: emp.id,
      limit: 50,
    });

    return {
      employeeId: emp.id,
      dependents,
      requests,
    };
  },
});

export const selfDependentSubmit = defineCommand({
  name: 'hr.self.dependents.submit',
  input: zHrSelfDependentRequestSubmit,
  sealedInput: ['identityNumber', 'taxCode'],
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'dependent_request', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'full_name',
      'relationship',
      'birth_date',
      'registered_on',
      'national_id_sealed',
      'tax_code_sealed',
      'status',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrSelfDependentSubmitResult> => {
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
      throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Nhân viên đã nghỉ việc, không thể đăng ký người phụ thuộc mới');
    }
    await requireValidTaxCodeForOrg(ctx, input.taxCode);

    const subject = subjectOf(emp.id);
    const nationalIdSealed =
      input.identityNumber !== undefined ? await ctx.seal(subject, DEPENDENT_IDENTITY_PLACE, input.identityNumber) : null;
    const taxCodeSealed =
      input.taxCode !== undefined ? await ctx.seal(subject, DEPENDENT_TAX_CODE_PLACE, input.taxCode) : null;
    const registeredOn = input.registeredOn ?? vietnamToday(ctx.now);

    const inserted = await ctx.trx
      .insertInto('ludy_hr.dependent_request')
      .values({
        org_id: ctx.orgId,
        employee_id: emp.id,
        full_name: input.fullName,
        relationship: input.relationship,
        birth_date: input.birthDate ?? null,
        registered_on: registeredOn,
        national_id_sealed: nationalIdSealed,
        tax_code_sealed: taxCodeSealed,
        status: 'pending',
        note: input.note ?? null,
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
      relationship: input.relationship,
      registeredOn,
      fullName: auditValue(DEPENDENT_REQUEST, 'full_name', input.fullName),
      ...(input.birthDate !== undefined ? { hasBirthDate: true } : {}),
      ...(nationalIdSealed !== null ? { hasIdentityNumber: true } : {}),
      ...(taxCodeSealed !== null ? { hasTaxCode: true } : {}),
      ...(input.note !== undefined ? { note: auditValue(DEPENDENT_REQUEST, 'note', input.note) } : {}),
    });

    return { requestId: inserted.id, status: 'pending' };
  },
});

export const selfDependentCancel = defineCommand({
  name: 'hr.self.dependents.cancel',
  input: zHrDependentRequestRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { requestId: string }) => ({ type: 'hr.dependent_request', id: input.requestId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'dependent_request', ['status', 'updated_at'])],
  handler: async (ctx, input): Promise<HrDependentRequestActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    await preReadAndLockEmployeeErasure(ctx.trx, ctx.orgId, input.requestId);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.dependent_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw dependentRequestNotFound();
    await assertLegalEntityInScope(ctx.trx, existing.legal_entity_id);
    if (existing.employee_id !== emp.id) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ nhân viên đã gửi mới có thể hủy yêu cầu này');
    }
    if (existing.status !== 'pending') {
      throw invalidDependentRequestState('Chỉ hủy được yêu cầu đăng ký người phụ thuộc đang chờ duyệt');
    }

    await ctx.trx
      .updateTable('ludy_hr.dependent_request')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({ requestId: existing.id, employeeId: existing.employee_id, toStatus: 'cancelled' });
    return { requestId: existing.id, status: 'cancelled' };
  },
});

export const dependentRequestList = defineQuery({
  name: 'hr.dependent_request.list',
  input: zHrDependentRequestList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrDependentRequestView[]> => {
    userOf(ctx.actor);
    return queryDependentRequestViews(ctx.trx, ctx.orgId, {
      ...(input.employeeId !== undefined ? { employeeId: input.employeeId } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      limit: input.limit,
    });
  },
});

export const dependentRequestApprove = defineCommand({
  name: 'hr.dependent_request.approve',
  input: zHrDependentRequestDecide,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { requestId: string }) => ({ type: 'hr.dependent_request', id: input.requestId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_dependent', DEPENDENT_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'dependent_request', [
      'status',
      'decision_note',
      'reviewed_by',
      'reviewed_at',
      'payroll_dependent_id',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrDependentRequestApproveResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = ctx.role;
    if (!role) throw new DomainError('FORBIDDEN', 403, 'Chưa xác định vai trò trong tổ chức');

    const preRead = await preReadAndLockEmployeeErasure(ctx.trx, ctx.orgId, input.requestId);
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
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã xóa theo yêu cầu, không thể duyệt người phụ thuộc');
    }
    if (emp.status !== 'active') {
      throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Nhân viên đã nghỉ việc, không thể duyệt đăng ký người phụ thuộc');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.dependent_request')
      .select([
        'id',
        'legal_entity_id',
        'employee_id',
        'status',
        'full_name',
        'relationship',
        'birth_date',
        'registered_on',
        'national_id_sealed',
        'tax_code_sealed',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw dependentRequestNotFound();
    if (existing.legal_entity_id !== emp.legal_entity_id) {
      throw invalidDependentRequestState('Pháp nhân của yêu cầu không khớp hồ sơ nhân viên');
    }
    await assertLegalEntityInScope(ctx.trx, emp.legal_entity_id);
    if (existing.status !== 'pending') {
      throw invalidDependentRequestState('Yêu cầu đăng ký người phụ thuộc này đã được xử lý trước đó');
    }

    const registeredOn = iso(existing.registered_on);
    const depRow = await ctx.trx
      .insertInto('ludy_hr.payroll_dependent')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: emp.legal_entity_id,
        employee_id: emp.id,
        display_name: existing.full_name,
        relation: existing.relationship,
        birth_date: existing.birth_date,
        registered_on: registeredOn,
        national_id_sealed: existing.national_id_sealed,
        tax_code_sealed: existing.tax_code_sealed,
        created_by: callerUserId,
        created_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.trx
      .updateTable('ludy_hr.dependent_request')
      .set({
        status: 'approved',
        reviewed_by: callerUserId,
        reviewed_at: ctx.now,
        payroll_dependent_id: depRow.id,
        ...(input.note !== undefined ? { decision_note: input.note } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    const noted = input.note !== undefined;
    ctx.audit({
      requestId: existing.id,
      employeeId: existing.employee_id,
      dependentId: depRow.id,
      relationship: existing.relationship,
      registeredOn,
      name: auditValue(DEPENDENT_REQUEST, 'full_name', existing.full_name),
      selfApproved,
      noted,
    });

    return {
      requestId: existing.id,
      employeeId: existing.employee_id,
      dependentId: depRow.id,
      status: 'approved',
    };
  },
});

export const dependentRequestReject = defineCommand({
  name: 'hr.dependent_request.reject',
  input: zHrDependentRequestDecide,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input: { requestId: string }) => ({ type: 'hr.dependent_request', id: input.requestId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'dependent_request', [
      'status',
      'decision_note',
      'reviewed_by',
      'reviewed_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrDependentRequestActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = ctx.role;
    if (!role) throw new DomainError('FORBIDDEN', 403, 'Chưa xác định vai trò trong tổ chức');

    await preReadAndLockEmployeeErasure(ctx.trx, ctx.orgId, input.requestId);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.dependent_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw dependentRequestNotFound();
    await assertLegalEntityInScope(ctx.trx, existing.legal_entity_id);

    const selfApproved = await assertNotSelfApprover(
      ctx.trx,
      ctx.orgId,
      callerUserId,
      role,
      existing.employee_id,
      true,
    );
    if (existing.status !== 'pending') {
      throw invalidDependentRequestState('Yêu cầu đăng ký người phụ thuộc này đã được xử lý trước đó');
    }

    await ctx.trx
      .updateTable('ludy_hr.dependent_request')
      .set({
        status: 'rejected',
        reviewed_by: callerUserId,
        reviewed_at: ctx.now,
        ...(input.note !== undefined ? { decision_note: input.note } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    const noted = input.note !== undefined;
    ctx.audit({
      requestId: existing.id,
      employeeId: existing.employee_id,
      toStatus: 'rejected',
      selfApproved,
      noted,
    });

    return { requestId: existing.id, status: 'rejected' };
  },
});

export const hrDependentRequestCommands = [
  selfDependentSubmit,
  selfDependentCancel,
  dependentRequestApprove,
  dependentRequestReject,
];

export const hrDependentRequestQueries = [selfDependentsGet, dependentRequestList];
