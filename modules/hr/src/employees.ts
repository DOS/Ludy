// SPDX-License-Identifier: AGPL-3.0-only
// Employees, their employment terms and their dependents (issue #2530; payroll plan docs/plan/payroll.md §6.1 and §6.6, ADR-0046, ADR-0017). Owners and admins only: the commands'
// and queries' access says so and so do the database's policies (ludy_hr's owner_admin), so a member, a viewer, an agent or the system reads and writes none of it.
//
// What a person's record holds, and where:
// - the identity number and the bank account number are sealed under the person's own key (ctx.seal under the subject `employee:<id>`, ADR-0017). A command takes them as input
//   and declares them in `sealedInput`, so the runtime keeps them out of every hash, response, event, statement and error; only the sensitive query `hr.payroll.employee.get`
//   opens them, for the one employee asked for. No image of an identity document is stored anywhere.
// - the name and the address are pii: the erasure clears them (a placeholder), after the person's key is shredded.
// - the terms (contract type, region, base wage) are rows that are never edited: a raise is a new row, so a past month recomputes to the same figures.
//
// Audit facts carry ids, counts, the changed field names and a marker for every classified value (auditValue), never a value. Results carry ids only (idempotency rows keep them).
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { kernelManifest, memberProfiles } from '@ludy/kernel';
import {
  HR_EMPLOYEE_DOCUMENT_ERASED_TITLE,
  HR_ERASED_NAME,
  HR_RETENTION_YEARS,
  auditValue,
  isValidVietnamTaxCode,
  tableWrite,
  zHrDependentAdd,
  zHrDependentEnd,
  zHrEmployeeAdd,
  zHrEmployeeContractPdfAsk,
  zHrEmployeeEdit,
  zHrEmployeeEnd,
  zHrEmployeeJobLossAsk,
  zHrEmployeeLinkMember,
  zHrEmployeeLinkSummaryInput,
  zHrEmployeeList,
  zHrEmployeeRef,
  zHrEmployeeSeveranceAsk,
  zHrEmploymentAdd,
  zHrFinalizationSet,
  zHrPayrollInputs,
  type HrContractAlert,
  type HrContractForm,
  type HrDependentView,
  type HrEmployee,
  type HrEmployeeContractPdf,
  type HrEmployeeDocumentKind,
  type HrEmployeeErased,
  type HrEmployeeJobLossResult,
  type HrEmployeeLinkSummary,
  type HrEmployeeSeveranceResult,
  type HrEmployeeSummary,
  type HrEmploymentTerms,
  type HrEmploymentView,
  type HrPayFunction,
  type HrProbationRoleTier,
  type HrSelfOnboardingStatus,
  type HrWritten,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { addCalendarDaysIso, analyzeContractRenewalHistory, calculateJobLossAllowance, calculateSeveranceAllowance, checkLaborContractTerms, countCompletedCalendarMonths, deriveFixedTermEndDateIso, evaluateContractAlerts, isBankCode, money, sum, toMoney } from '@ludy/l10n-vn';
import {
  contractFilename,
  contractTitle,
  defaultContractNumber,
  defaultEmployeeCode,
  isFlatTaxContract,
  renderLaborContractPdf,
} from './contract-pdf.ts';
import { hrManifest } from './manifest.ts';
import {
  evaluateEmployeeCompleteness,
  matchesEmployeeCompletenessFilter,
} from './onboarding-completeness.ts';
import { isoDate as iso, monthEnd, previousMonth, termsInForceForMonth } from './payroll-dates.ts';

export const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
export const OWNERS: readonly MemberRole[] = ['owner'];
export const EMPLOYEE = hrManifest.tables.ludy_hr.payroll_employee;
export const DEPENDENT = hrManifest.tables.ludy_hr.payroll_dependent;
export const EMPLOYMENT = hrManifest.tables.ludy_hr.payroll_employment;

// Where the sealed values are stored: a value opens only at the place it was sealed for (ctx.open), so a sealed text copied to another column never reads.
// Category B (ADR-0054 section 2): immutable AES-256-GCM SubjectVault AAD place strings; kept as crove_hr.* so pre-cutover sealed PII continues to open.
export const IDENTITY_PLACE = 'crove_hr.payroll_employee.national_id_sealed';
export const ACCOUNT_PLACE = 'crove_hr.payroll_employee.bank_account_sealed';
export const TAX_CODE_PLACE = 'crove_hr.payroll_employee.tax_code_sealed';
export const INSURANCE_PLACE = 'crove_hr.payroll_employee.insurance_number_sealed';
export const WORK_PERMIT_PLACE = 'crove_hr.payroll_employee.work_permit_number_sealed';
export const DEPENDENT_IDENTITY_PLACE = 'ludy_hr.payroll_dependent.national_id_sealed';
export const DEPENDENT_TAX_CODE_PLACE = 'ludy_hr.payroll_dependent.tax_code_sealed';
// The subject every sealed value of one person is under: one key to shred.
export const subjectOf = (employeeId: string): string => `employee:${employeeId}`;

export const EMPLOYEE_COLUMNS = [
  'org_id',
  'id',
  'legal_entity_id',
  'department_id',
  'home_location_id',
  'allow_cross_branch_shifts',
  'job_title',
  'user_id',
  'display_name',
  'address',
  'phone',
  'emergency_contact',
  'national_id_sealed',
  'bank_account_sealed',
  'bank_code',
  'birth_date',
  'tax_code_sealed',
  'insurance_number_sealed',
  'is_foreign',
  'work_permit_exempt',
  'work_permit_expires_on',
  'work_permit_number_sealed',
  'created_by',
  'created_at',
  'updated_at',
] as const;
export const EMPLOYMENT_COLUMNS = [
  'org_id',
  'id',
  'legal_entity_id',
  'employee_id',
  'effective_from',
  'contract_type',
  'contract_form',
  'term_months',
  'contract_end_on',
  'fixed_term_sequence',
  'probation_role_tier',
  'probation_end_on',
  'probation_wage',
  'region',
  'base_wage',
  'pay_function',
  'pay_basis',
  'hourly_rate',
  'piece_rate',
  'scheduled_hours_per_day',
  'tax_resident',
  'created_by',
  'created_at',
] as const;
export const DEPENDENT_COLUMNS = [
  'org_id',
  'id',
  'legal_entity_id',
  'employee_id',
  'display_name',
  'relation',
  'birth_date',
  'registered_on',
  'national_id_sealed',
  'tax_code_sealed',
  'created_by',
  'created_at',
] as const;

interface PreparedEmploymentRow {
  effective_from: string;
  contract_type: HrEmploymentTerms['contractType'];
  contract_form: HrContractForm | null;
  term_months: number | null;
  contract_end_on: string | null;
  fixed_term_sequence: number | null;
  probation_role_tier: HrProbationRoleTier | null;
  probation_end_on: string | null;
  probation_wage: string | null;
  region: HrEmploymentTerms['region'];
  base_wage: string;
  pay_function: HrEmploymentTerms['payFunction'];
  pay_basis: HrEmploymentTerms['payBasis'];
  hourly_rate: string | null;
  piece_rate: string | null;
  scheduled_hours_per_day: string | null;
  tax_resident: boolean;
}

type EmploymentTermsInput = Omit<HrEmploymentTerms, 'payFunction' | 'payBasis' | 'taxResident'> & {
  payFunction?: HrPayFunction | undefined;
  payBasis?: HrEmploymentTerms['payBasis'] | undefined;
  taxResident?: boolean | undefined;
};

const VN_ONLY_CONTRACT_ERROR_CODES = new Set<string>([
  'probation_exceeds_cap',
  'probation_wage_below_85_percent',
  'unknown_probation_role_tier',
  'fixed_term_exceeds_36_months',
  'must_convert_to_indefinite',
  'oral_contract_not_allowed',
  'probation_not_allowed_under_one_month',
]);

export function prepareEmploymentTerms(
  terms: EmploymentTermsInput,
  defaultPayFunction: HrPayFunction = 'admin',
  options?: { contractAnchorStart?: string; isGlobalPack?: boolean },
): PreparedEmploymentRow {
  const payBasis = terms.payBasis ?? 'monthly';
  const hourlyRate = terms.hourlyRate ?? null;
  const pieceRate = terms.pieceRate ?? null;
  const scheduledHoursPerDay = payBasis === 'hourly' ? (terms.scheduledHoursPerDay ?? null) : null;
  const taxResident = terms.taxResident ?? true;
  const contractForm = terms.contractForm ?? null;
  const termMonths = terms.termMonths ?? null;
  const fixedTermSequence = terms.fixedTermSequence ?? null;
  const probationRoleTier = terms.probationRoleTier ?? null;
  const probationEndOn = terms.probationEndOn ?? null;
  const probationWage = terms.probationWage ?? null;
  const contractEndOn =
    terms.contractEndOn ??
    (terms.contractType === 'fixed_term' && termMonths !== null
      ? deriveFixedTermEndDateIso(terms.effectiveFrom, termMonths)
      : null);

  const hasMetadata =
    contractForm !== null ||
    termMonths !== null ||
    contractEndOn !== null ||
    fixedTermSequence !== null ||
    probationRoleTier !== null ||
    probationEndOn !== null ||
    probationWage !== null;

  if (hasMetadata) {
    const hasProbation = probationRoleTier !== null || probationEndOn !== null || probationWage !== null;
    const contractualWage =
      payBasis === 'hourly'
        ? (hourlyRate ?? terms.baseWage)
        : payBasis === 'piece_rate'
          ? (pieceRate ?? terms.baseWage)
          : terms.baseWage;
    const checkStartDate = options?.contractAnchorStart ?? terms.effectiveFrom;
    const check = checkLaborContractTerms({
      contractKind: terms.contractType === 'none' ? 'under_one_month' : terms.contractType,
      ...(contractForm !== null ? { form: contractForm } : {}),
      startDate: checkStartDate,
      endDate: contractEndOn,
      termMonths,
      fixedTermSequence,
      contractWage: contractualWage,
      probation: hasProbation
        ? {
            roleTier: probationRoleTier ?? '',
            startDate: terms.effectiveFrom,
            endDate: probationEndOn,
            wage: probationWage,
          }
        : null,
    });
    const errorFindings = check.findings.filter(
      (f) => f.severity === 'error' && (!options?.isGlobalPack || !VN_ONLY_CONTRACT_ERROR_CODES.has(f.code)),
    );
    if (
      options?.contractAnchorStart !== undefined &&
      contractEndOn !== null &&
      terms.effectiveFrom > contractEndOn &&
      !errorFindings.some((f) => f.code === 'contract_end_before_start')
    ) {
      errorFindings.push({
        code: 'contract_end_before_start',
        severity: 'error',
        field: 'endDate',
        message: 'Contract endDate cannot be earlier than effectiveFrom.',
        cite: 'Labor Code 2019 Art. 20(1)',
      });
    }
    if (terms.contractType !== 'fixed_term' && (termMonths !== null || fixedTermSequence !== null)) {
      if (fixedTermSequence !== null && !errorFindings.some((f) => f.field === 'fixedTermSequence')) {
        errorFindings.push({
          code: 'invalid_fixed_term_sequence',
          severity: 'error',
          field: 'fixedTermSequence',
          message: 'fixedTermSequence is only valid for fixed_term contracts.',
          cite: 'Labor Code 2019 Art. 20(2)',
        });
      }
      if (termMonths !== null && !errorFindings.some((f) => f.field === 'termMonths')) {
        errorFindings.push({
          code: 'invalid_fixed_term_duration',
          severity: 'error',
          field: 'termMonths',
          message: 'termMonths is only valid for fixed_term contracts.',
          cite: 'Labor Code 2019 Art. 20(1)(b)',
        });
      }
    }
    if (errorFindings.length > 0) {
      throw new DomainError(
        'HR_CONTRACT_INVALID',
        422,
        'Thông tin hợp đồng hoặc thử việc chưa đáp ứng quy định của Bộ luật Lao động 2019',
        { findings: errorFindings },
      );
    }
  }

  return {
    effective_from: terms.effectiveFrom,
    contract_type: terms.contractType,
    contract_form: contractForm,
    term_months: termMonths,
    contract_end_on: contractEndOn,
    fixed_term_sequence: fixedTermSequence,
    probation_role_tier: probationRoleTier,
    probation_end_on: probationEndOn,
    probation_wage: probationWage,
    region: terms.region,
    base_wage: terms.baseWage,
    pay_function: terms.payFunction ?? defaultPayFunction,
    pay_basis: payBasis,
    hourly_rate: hourlyRate,
    piece_rate: pieceRate,
    scheduled_hours_per_day: scheduledHoursPerDay,
    tax_resident: taxResident,
  };
}

export const userOf = (actor: QueryContext['actor']): string => {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return actor.userId;
};

export const memberLabel = (profile: { displayName: string | null; email: string } | undefined): string | null =>
  profile ? (profile.displayName && profile.displayName.trim().length > 0 ? profile.displayName : profile.email) : null;

const notFound = () => new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
const erasedError = () => new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa theo yêu cầu, không sửa được nữa');

// Today as a date in Vietnam (UTC+7), the day an employment's start is compared with.
export const vietnamDay = (now: Date): string => new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);

type Ctx = CommandContext;

// Reusable SQL predicate matching rows visible to the caller's sealed legal-entity scope (scalar subquery evaluates once per query).
export function legalEntityScopeSql(column = 'legal_entity_id') {
  return sql<boolean>`('*' = ANY(COALESCE((SELECT ludy_kernel.ctx_le_scope()), ARRAY[]::text[])) OR ${sql.ref(column)}::text = ANY(COALESCE((SELECT ludy_kernel.ctx_le_scope()), ARRAY[]::text[])))`;
}

// The org's legal entity a new employee belongs to: the one named (it must exist), else the org's default entity.
export async function assertLegalEntityAllowed(
  ctx: Pick<QueryContext, 'trx'>,
  legalEntityId: string,
): Promise<void> {
  const { rows } = await sql<{ scope: string[] | null }>`SELECT ludy_kernel.ctx_le_scope()::text[] AS scope`.execute(
    ctx.trx,
  );
  const scope = rows[0]?.scope;
  if (scope && (scope.includes('*') || scope.includes(legalEntityId))) return;
  throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền truy cập pháp nhân này');
}

export async function resolveEntity(ctx: Pick<QueryContext, 'trx' | 'orgId'>, requested: string | undefined): Promise<string> {
  const row = requested
    ? await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('id').where('org_id', '=', ctx.orgId).where('id', '=', requested).executeTakeFirst()
    : await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('id').where('org_id', '=', ctx.orgId).where('is_default', '=', true).executeTakeFirst();
  if (!row) throw new DomainError('HR_LEGAL_ENTITY_REQUIRED', 422, 'Hãy chọn pháp nhân của nhân viên');
  return row.id;
}

// A bank code of the list kept as data in @ludy/l10n-vn: a code that is not in it is refused, so the file cut by bank never meets a code nobody can name (#2897).
export function requireKnownBank(code: string | null | undefined): void {
  if (code !== null && code !== undefined && !isBankCode(code)) throw new DomainError('HR_BANK_UNKNOWN', 422, 'Ngân hàng này chưa có trong danh sách');
}

// Global Mode organizations may record any valid bank/BIC/SWIFT/routing identifier matching zHrBankCode
// without being restricted to Vietnam's VN_BANKS allowlist (#11626); Vietnam organizations keep strict VN_BANKS validation.
export async function requireKnownBankForOrg(ctx: Ctx, code: string | null | undefined): Promise<void> {
  if (code === null || code === undefined) return;
  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select('localization_pack')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  if (tenant?.localization_pack === 'global') return;
  requireKnownBank(code);
}

// Global Mode organizations may record any alphanumeric Tax ID (TIN/SSN/UTR/EIN/NIF) matching zHrTaxCode,
// while Vietnam organizations keep strict 10- or 12-digit personal MST validation (#11944).
export async function requireValidTaxCodeForOrg(ctx: Ctx, taxCode: string | null | undefined): Promise<void> {
  if (taxCode === null || taxCode === undefined) return;
  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select('localization_pack')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  if (tenant?.localization_pack === 'global') return;
  if (!isValidVietnamTaxCode(taxCode)) {
    throw new DomainError('VALIDATION', 422, 'Mã số thuế cá nhân phải gồm 10 hoặc 12 chữ số');
  }
}

// An employee row, locked for the change that follows. An erased one cannot be changed any more.
export async function loadEmployee(ctx: Ctx, employeeId: string, options: { allowErased?: boolean } = {}) {
  const row = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'legal_entity_id', 'department_id', 'home_location_id', 'user_id', 'status', 'ended_on', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', employeeId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw notFound();
  if (row.erased_at !== null && !options.allowErased) throw erasedError();
  return row;
}

export async function resolveWorkLocation(
  trx: Pick<Ctx, 'trx'>['trx'],
  orgId: string,
  locationId: string,
  legalEntityId: string,
  opts: { allowArchivedIfSameAs?: string | null } = {},
): Promise<{ id: string; code: string; name: string; legalEntityId: string; archivedAt: Date | null }> {
  const loc = await trx
    .selectFrom('ludy_hr.work_location')
    .select(['id', 'legal_entity_id', 'code', 'name', 'archived_at'])
    .where('org_id', '=', orgId)
    .where('id', '=', locationId)
    .executeTakeFirst();
  if (!loc) throw new DomainError('HR_WORK_LOCATION_NOT_FOUND', 404, 'Không tìm thấy chi nhánh / địa điểm làm việc này');
  if (loc.legal_entity_id !== legalEntityId) {
    throw new DomainError('HR_WORK_LOCATION_WRONG_ENTITY', 422, 'Chi nhánh không thuộc pháp nhân đã chọn');
  }
  if (loc.archived_at !== null && opts.allowArchivedIfSameAs !== loc.id) {
    throw new DomainError('HR_WORK_LOCATION_ARCHIVED', 409, 'Chi nhánh này đã ngừng hoạt động, không thể gán mới');
  }
  return {
    id: loc.id,
    code: loc.code,
    name: loc.name,
    legalEntityId: loc.legal_entity_id,
    archivedAt: loc.archived_at,
  };
}

export async function resolveDepartment(
  ctx: Pick<Ctx, 'trx' | 'orgId'>,
  departmentId: string,
  legalEntityId: string,
  currentDepartmentId: string | null = null,
): Promise<{ id: string; name: string; payFunction: HrPayFunction }> {
  const dept = await ctx.trx
    .selectFrom('ludy_hr.department')
    .select(['id', 'legal_entity_id', 'name', 'pay_function', 'archived_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', departmentId)
    .forShare()
    .executeTakeFirst();
  if (!dept) throw new DomainError('HR_DEPARTMENT_NOT_FOUND', 404, 'Không tìm thấy phòng ban này');
  if (dept.legal_entity_id !== legalEntityId) {
    throw new DomainError('HR_DEPARTMENT_WRONG_ENTITY', 422, 'Phòng ban không thuộc pháp nhân của nhân viên');
  }
  if (dept.archived_at !== null && currentDepartmentId !== dept.id) {
    throw new DomainError('HR_DEPARTMENT_ARCHIVED', 409, 'Phòng ban này đã ngừng sử dụng, không thể gán cho nhân viên');
  }
  return { id: dept.id, name: dept.name, payFunction: dept.pay_function };
}

export const requireActive = (employee: { status: string }): void => {
  if (employee.status !== 'active') throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Nhân viên này đã nghỉ việc');
};

const targetOf = (input: { employeeId: string }) => ({ type: 'hr.payroll_employee', id: input.employeeId });

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const employeeAdd = defineCommand({
  name: 'hr.payroll.employee.add',
  input: zHrEmployeeAdd,
  // The identity number, account number and work permit number are sealed under the new person's key; the runtime keeps them out of every record the command leaves.
  sealedInput: ['identityNumber', 'accountNumber', 'taxCode', 'insuranceNumber', 'workPermitNumber'],
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', EMPLOYEE_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employment', EMPLOYMENT_COLUMNS),
  ],
  handler: async (ctx, input): Promise<HrWritten> => {
    const userId = userOf(ctx.actor);
    await requireKnownBankForOrg(ctx, input.bankCode);
    await requireValidTaxCodeForOrg(ctx, input.taxCode);
    if (input.userId !== undefined) {
      const member = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select('role')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', input.userId)
        .executeTakeFirst();
      if (!member) {
        throw new DomainError('HR_MEMBER_NOT_FOUND', 404, 'Không tìm thấy thành viên này trong tổ chức');
      }
      if (member.role === 'viewer') {
        throw new DomainError('HR_MEMBER_ROLE_VIEWER', 422, 'Người xem (viewer) không thể liên kết với hồ sơ nhân viên');
      }
    }
    const legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    const dept = input.departmentId === undefined ? null : await resolveDepartment(ctx, input.departmentId, legalEntityId);
    const homeLocation =
      input.homeLocationId === undefined
        ? null
        : await resolveWorkLocation(ctx.trx, ctx.orgId, input.homeLocationId, legalEntityId);
    const allowCrossBranchShifts = input.allowCrossBranchShifts ?? true;
    const prepared = prepareEmploymentTerms(input.employment, dept?.payFunction ?? 'admin');
    // The id first: the subject of the sealed values names it.
    const { rows } = await sql<{ id: string }>`SELECT ludy_kernel.uuid_v7() AS id`.execute(ctx.trx);
    const employeeId = rows[0]?.id;
    if (!employeeId) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
    const subject = subjectOf(employeeId);
    const identity = input.identityNumber === undefined ? null : await ctx.seal(subject, IDENTITY_PLACE, input.identityNumber);
    const account = input.accountNumber === undefined ? null : await ctx.seal(subject, ACCOUNT_PLACE, input.accountNumber);
    const taxSealed = input.taxCode === undefined ? null : await ctx.seal(subject, TAX_CODE_PLACE, input.taxCode);
    const insuranceSealed = input.insuranceNumber === undefined ? null : await ctx.seal(subject, INSURANCE_PLACE, input.insuranceNumber);
    const workPermitSealed = input.workPermitNumber === undefined ? null : await ctx.seal(subject, WORK_PERMIT_PLACE, input.workPermitNumber);
    try {
      await ctx.trx
        .insertInto('ludy_hr.payroll_employee')
        .values({
          org_id: ctx.orgId,
          id: employeeId,
          legal_entity_id: legalEntityId,
          department_id: dept?.id ?? null,
          home_location_id: homeLocation?.id ?? null,
          allow_cross_branch_shifts: allowCrossBranchShifts,
          job_title: input.jobTitle ?? null,
          user_id: input.userId ?? null,
          display_name: input.displayName,
          address: input.address ?? null,
          phone: input.phone ?? null,
          emergency_contact: input.emergencyContact ?? null,
          national_id_sealed: identity,
          bank_account_sealed: account,
          bank_code: input.bankCode ?? null,
          birth_date: input.birthDate ?? null,
          tax_code_sealed: taxSealed,
          insurance_number_sealed: insuranceSealed,
          is_foreign: input.isForeign,
          work_permit_exempt: input.workPermitExempt,
          work_permit_expires_on: input.workPermitExpiresOn ?? null,
          work_permit_number_sealed: workPermitSealed,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .execute();
    } catch (error) {
      const pg = error as { code?: string; constraint?: string };
      if (pg.code === '23505' && pg.constraint === 'payroll_employee_org_user_uidx') {
        throw new DomainError('HR_MEMBER_ALREADY_LINKED', 409, 'Thành viên này đã được liên kết với một hồ sơ nhân viên khác');
      }
      throw error;
    }
    const employment = await ctx.trx
      .insertInto('ludy_hr.payroll_employment')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        employee_id: employeeId,
        ...prepared,
        created_by: userId,
        created_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    ctx.audit({
      employeeId,
      employmentId: employment.id,
      legalEntityId,
      departmentId: dept?.id ?? null,
      homeLocationId: homeLocation?.id ?? null,
      linkedUserId: input.userId ?? null,
      allowCrossBranchShifts,
      hasJobTitle: input.jobTitle !== undefined,
      name: auditValue(EMPLOYEE, 'display_name', input.displayName),
      address: auditValue(EMPLOYEE, 'address', input.address ?? null),
      phone: auditValue(EMPLOYEE, 'phone', input.phone ?? null),
      emergencyContact: auditValue(EMPLOYEE, 'emergency_contact', input.emergencyContact ?? null),
      hasIdentityNumber: identity !== null,
      hasAccountNumber: account !== null,
      bank: auditValue(EMPLOYEE, 'bank_code', input.bankCode ?? null),
      hasTaxNumber: taxSealed !== null,
      hasInsuranceNo: insuranceSealed !== null,
      birth: auditValue(EMPLOYEE, 'birth_date', input.birthDate ?? null),
      isForeign: input.isForeign,
      workPermitExempt: input.workPermitExempt,
      hasWorkPermitNumber: workPermitSealed !== null,
      workPermitExpiresOn: auditValue(EMPLOYEE, 'work_permit_expires_on', input.workPermitExpiresOn ?? null),
      effectiveFrom: prepared.effective_from,
      contractType: prepared.contract_type,
      contractForm: prepared.contract_form,
      termMonths: prepared.term_months,
      contractEndOn: prepared.contract_end_on,
      fixedTermSequence: prepared.fixed_term_sequence,
      probationRoleTier: prepared.probation_role_tier,
      probationEndOn: prepared.probation_end_on,
      probationWage: auditValue(EMPLOYMENT, 'probation_wage', prepared.probation_wage),
      region: prepared.region,
      payFunction: prepared.pay_function,
      payBasis: prepared.pay_basis,
      scheduledHoursPerDay: prepared.scheduled_hours_per_day,
      taxResident: prepared.tax_resident,
      baseWage: auditValue(EMPLOYMENT, 'base_wage', prepared.base_wage),
      hourlyRate: auditValue(EMPLOYMENT, 'hourly_rate', prepared.hourly_rate),
      pieceRate: auditValue(EMPLOYMENT, 'piece_rate', prepared.piece_rate),
    });
    return { employeeId, employmentId: employment.id };
  },
});

export const employeeEdit = defineCommand({
  name: 'hr.payroll.employee.edit',
  input: zHrEmployeeEdit,
  sealedInput: ['identityNumber', 'accountNumber', 'taxCode', 'insuranceNumber', 'workPermitNumber'],
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: targetOf,
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', ['display_name', 'address', 'phone', 'emergency_contact', 'national_id_sealed', 'bank_account_sealed', 'bank_code', 'birth_date', 'tax_code_sealed', 'insurance_number_sealed', 'is_foreign', 'work_permit_exempt', 'work_permit_number_sealed', 'work_permit_expires_on', 'department_id', 'home_location_id', 'allow_cross_branch_shifts', 'job_title', 'updated_at'])],
  handler: async (ctx, input): Promise<HrWritten> => {
    // A former employee's record is kept as it is for the retention: no change, and no clearing of the numbers, the name or the address; the owner's erasure is the way out. The one
    // exceptions are what a leaver still needs: for the declarations (#2533) the birth date, the tax code and the insurance number, and for paying what is still owed (a final month, a
    // refund) the account number and the bank (#2905); all audited like any edit. An erased person is refused by loadEmployee before this point.
    await requireKnownBankForOrg(ctx, input.bankCode);
    await requireValidTaxCodeForOrg(ctx, input.taxCode);
    const employee = await loadEmployee(ctx, input.employeeId);
    if (
      employee.status !== 'active' &&
      (input.displayName !== undefined ||
        input.address !== undefined ||
        input.identityNumber !== undefined ||
        input.isForeign !== undefined ||
        input.workPermitExempt !== undefined ||
        input.workPermitNumber !== undefined ||
        input.workPermitExpiresOn !== undefined ||
        input.departmentId !== undefined ||
        input.homeLocationId !== undefined ||
        input.allowCrossBranchShifts !== undefined ||
        input.jobTitle !== undefined)
    ) {
      requireActive(employee);
    }
    const subject = subjectOf(input.employeeId);
    const changed: string[] = [];
    const set: {
      display_name?: string;
      address?: string | null;
      phone?: string | null;
      emergency_contact?: string | null;
      national_id_sealed?: string | null;
      bank_account_sealed?: string | null;
      bank_code?: string | null;
      birth_date?: string | null;
      tax_code_sealed?: string | null;
      insurance_number_sealed?: string | null;
      is_foreign?: boolean;
      work_permit_exempt?: boolean;
      work_permit_number_sealed?: string | null;
      work_permit_expires_on?: string | null;
      department_id?: string | null;
      home_location_id?: string | null;
      allow_cross_branch_shifts?: boolean;
      job_title?: string | null;
      updated_at: Date;
    } = { updated_at: ctx.now };
    if (input.displayName !== undefined) {
      set.display_name = input.displayName;
      changed.push('displayName');
    }
    if (input.address !== undefined) {
      set.address = input.address;
      changed.push('address');
    }
    if (input.phone !== undefined) {
      set.phone = input.phone;
      changed.push('phone');
    }
    if (input.emergencyContact !== undefined) {
      set.emergency_contact = input.emergencyContact;
      changed.push('emergencyContact');
    }
    if (input.identityNumber !== undefined) {
      set.national_id_sealed = input.identityNumber === null ? null : await ctx.seal(subject, IDENTITY_PLACE, input.identityNumber);
      changed.push('identityNumber');
    }
    if (input.accountNumber !== undefined) {
      set.bank_account_sealed = input.accountNumber === null ? null : await ctx.seal(subject, ACCOUNT_PLACE, input.accountNumber);
      changed.push('accountNumber');
    }
    if (input.bankCode !== undefined) {
      set.bank_code = input.bankCode;
      changed.push('bankCode');
    }
    if (input.birthDate !== undefined) {
      set.birth_date = input.birthDate;
      changed.push('birthDate');
    }
    if (input.taxCode !== undefined) {
      set.tax_code_sealed = input.taxCode === null ? null : await ctx.seal(subject, TAX_CODE_PLACE, input.taxCode);
      changed.push('taxCode');
    }
    if (input.insuranceNumber !== undefined) {
      set.insurance_number_sealed = input.insuranceNumber === null ? null : await ctx.seal(subject, INSURANCE_PLACE, input.insuranceNumber);
      changed.push('insuranceNumber');
    }
    if (input.isForeign !== undefined) {
      set.is_foreign = input.isForeign;
      changed.push('isForeign');
    }
    if (input.workPermitExempt !== undefined) {
      set.work_permit_exempt = input.workPermitExempt;
      changed.push('workPermitExempt');
    }
    if (input.workPermitNumber !== undefined) {
      set.work_permit_number_sealed = input.workPermitNumber === null ? null : await ctx.seal(subject, WORK_PERMIT_PLACE, input.workPermitNumber);
      changed.push('workPermitNumber');
    }
    if (input.workPermitExpiresOn !== undefined) {
      set.work_permit_expires_on = input.workPermitExpiresOn;
      changed.push('workPermitExpiresOn');
    }
    if (input.departmentId !== undefined) {
      if (input.departmentId === null) {
        set.department_id = null;
      } else {
        const dept = await resolveDepartment(ctx, input.departmentId, employee.legal_entity_id, employee.department_id);
        set.department_id = dept.id;
      }
      changed.push('departmentId');
    }
    if (input.homeLocationId !== undefined) {
      if (input.homeLocationId === null) {
        set.home_location_id = null;
      } else {
        const loc = await resolveWorkLocation(ctx.trx, ctx.orgId, input.homeLocationId, employee.legal_entity_id, {
          allowArchivedIfSameAs: employee.home_location_id,
        });
        set.home_location_id = loc.id;
      }
      changed.push('homeLocationId');
    }
    if (input.allowCrossBranchShifts !== undefined) {
      set.allow_cross_branch_shifts = input.allowCrossBranchShifts;
      changed.push('allowCrossBranchShifts');
    }
    if (input.jobTitle !== undefined) {
      set.job_title = input.jobTitle;
      changed.push('jobTitle');
    }
    await ctx.trx.updateTable('ludy_hr.payroll_employee').set(set).where('org_id', '=', ctx.orgId).where('id', '=', input.employeeId).execute();
    ctx.audit({ employeeId: input.employeeId, changed });
    return { employeeId: input.employeeId };
  },
});

// The person's authorization for the payer to finalize their income tax for a year (08/UQ-QTT-TNCN, #2533). A fact about the person, not a payroll figure: a former employee's
// record is not changed (the ended person finalizes alone), and the list holds a year once.
export const employeeFinalizationSet = defineCommand({
  name: 'hr.payroll.employee.finalization.set',
  input: zHrFinalizationSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: targetOf,
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', ['finalization_authorized_years', 'updated_at'])],
  handler: async (ctx, input): Promise<HrWritten> => {
    requireActive(await loadEmployee(ctx, input.employeeId));
    // A year that has not begun cannot be authorized yet (Vietnam's year).
    if (input.year > Number(vietnamDay(ctx.now).slice(0, 4))) throw new DomainError('HR_YEAR_NOT_BEGUN', 422, 'Chưa thể ghi nhận ủy quyền cho một năm chưa bắt đầu');
    const row = await ctx.trx.selectFrom('ludy_hr.payroll_employee').select('finalization_authorized_years').where('org_id', '=', ctx.orgId).where('id', '=', input.employeeId).executeTakeFirstOrThrow();
    const years = new Set<number>(row.finalization_authorized_years);
    if (input.authorized) years.add(input.year);
    else years.delete(input.year);
    await ctx.trx
      .updateTable('ludy_hr.payroll_employee')
      .set({ finalization_authorized_years: [...years].sort((a, b) => a - b), updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.employeeId)
      .execute();
    ctx.audit({ employeeId: input.employeeId, year: input.year, authorized: input.authorized });
    return { employeeId: input.employeeId };
  },
});

export const employmentAdd = defineCommand({
  name: 'hr.payroll.employment.add',
  input: zHrEmploymentAdd,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: targetOf,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employment', EMPLOYMENT_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', ['advance_terms_snapshot']),
  ],
  handler: async (ctx, input): Promise<HrWritten> => {
    const employee = await loadEmployee(ctx, input.employeeId);
    requireActive(employee);
    // A new row starts after the newest one: a past month keeps the figures it was computed with.
    const priorRows = await ctx.trx
      .selectFrom('ludy_hr.payroll_employment')
      .select(TERMS_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .orderBy('effective_from', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute();
    const priorTermsAsc = priorRows.map((r) => termsView(r as TermsRow));
    const newest = priorTermsAsc.length > 0 ? priorTermsAsc[priorTermsAsc.length - 1]! : null;
    if (newest && input.effectiveFrom <= newest.effectiveFrom) {
      throw new DomainError('HR_EMPLOYMENT_NOT_NEWER', 422, 'Ngày hiệu lực phải sau ngày hiệu lực của dòng gần nhất');
    }

    const isDefiniteTermInput =
      input.contractType === 'fixed_term' ||
      (input.contractType === 'none' && (input.contractEndOn !== undefined || input.contractForm !== undefined));
    if (isDefiniteTermInput && priorTermsAsc.length > 0) {
      const art20 = analyzeContractRenewalHistory(
        priorTermsAsc.map((t) => ({
          effectiveFrom: t.effectiveFrom,
          contractType: t.contractType,
          contractForm: t.contractForm,
          termMonths: t.termMonths,
          contractEndOn: t.contractEndOn,
          fixedTermSequence: t.fixedTermSequence,
          probationEndOn: t.probationEndOn,
        })),
      );
      if (art20.consecutiveFixedTermCount >= 2) {
        const derivedInputEnd =
          input.contractEndOn ??
          (input.contractType === 'fixed_term' && input.termMonths !== undefined && input.termMonths !== null
            ? deriveFixedTermEndDateIso(input.effectiveFrom, input.termMonths)
            : null);
        const isMidTermAmendment =
          input.contractType === 'fixed_term' &&
          art20.activeFixedTermEndOn !== null &&
          input.effectiveFrom <= art20.activeFixedTermEndOn &&
          (derivedInputEnd === null || derivedInputEnd === art20.activeFixedTermEndOn) &&
          (input.fixedTermSequence === undefined ||
            input.fixedTermSequence === null ||
            input.fixedTermSequence === art20.activeFixedTermSequence);
        if (!isMidTermAmendment) {
          throw new DomainError(
            'HR_ART20_INDEFINITE_REQUIRED',
            422,
            'Nhân viên đã ký đủ 2 hợp đồng lao động xác định thời hạn liên tiếp theo Điều 20(2) Bộ luật Lao động 2019. Hãy chuyển sang hợp đồng không xác định thời hạn hoặc thực hiện gia hạn kèm ngoại lệ luật định.',
            { consecutiveFixedTermCount: art20.consecutiveFixedTermCount },
          );
        }
      }
    }

    const prepared = prepareEmploymentTerms(input);
    const row = await ctx.trx
      .insertInto('ludy_hr.payroll_employment')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: employee.legal_entity_id,
        employee_id: input.employeeId,
        ...prepared,
        created_by: userOf(ctx.actor),
        created_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    ctx.audit({
      employeeId: input.employeeId,
      employmentId: row.id,
      effectiveFrom: prepared.effective_from,
      contractType: prepared.contract_type,
      contractForm: prepared.contract_form,
      termMonths: prepared.term_months,
      contractEndOn: prepared.contract_end_on,
      fixedTermSequence: prepared.fixed_term_sequence,
      probationRoleTier: prepared.probation_role_tier,
      probationEndOn: prepared.probation_end_on,
      probationWage: auditValue(EMPLOYMENT, 'probation_wage', prepared.probation_wage),
      region: prepared.region,
      payFunction: prepared.pay_function,
      payBasis: prepared.pay_basis,
      scheduledHoursPerDay: prepared.scheduled_hours_per_day,
      taxResident: prepared.tax_resident,
      baseWage: auditValue(EMPLOYMENT, 'base_wage', prepared.base_wage),
      hourlyRate: auditValue(EMPLOYMENT, 'hourly_rate', prepared.hourly_rate),
      pieceRate: auditValue(EMPLOYMENT, 'piece_rate', prepared.piece_rate),
    });
    return { employeeId: input.employeeId, employmentId: row.id };
  },
});

export const employeeEnd = defineCommand({
  name: 'hr.payroll.employee.end',
  input: zHrEmployeeEnd,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: targetOf,
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', ['status', 'ended_on', 'updated_at'])],
  handler: async (ctx, input): Promise<HrWritten> => {
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const employee = await loadEmployee(ctx, input.employeeId);
    requireActive(employee);
    // The last day of work cannot come before the first day of the first terms. A raise already scheduled after it stays as it is: its row cannot be changed.
    const first = await ctx.trx
      .selectFrom('ludy_hr.payroll_employment')
      .select('effective_from')
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .orderBy('effective_from', 'asc')
      .limit(1)
      .executeTakeFirst();
    if (first && input.endedOn < iso(first.effective_from)) {
      throw new DomainError('HR_END_BEFORE_START', 422, 'Ngày nghỉ việc không thể trước ngày bắt đầu làm việc');
    }
    const unreturned = await ctx.trx
      .selectFrom('ludy_hr.employee_asset_handover')
      .select(['id', 'asset_code', 'asset_name'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', '=', 'assigned')
      .orderBy('handed_over_on', 'asc')
      .limit(200)
      .execute();
    const overrideNote = input.assetOverrideNote?.trim() ?? '';
    if (unreturned.length > 0 && !overrideNote) {
      const codes = unreturned.map((a) => `${a.asset_code} (${a.asset_name})`).join(', ');
      throw new DomainError(
        'HR_UNRETURNED_ASSETS',
        409,
        `Nhân viên còn ${unreturned.length} tài sản chưa thu hồi (${codes}). Hãy thu hồi hoặc nhập lý do ngoại lệ trước khi cho nghỉ việc.`,
      );
    }
    await ctx.trx
      .updateTable('ludy_hr.payroll_employee')
      .set({ status: 'ended', ended_on: input.endedOn, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.employeeId)
      .execute();
    ctx.audit({
      employeeId: input.employeeId,
      endedOn: input.endedOn,
      ...(unreturned.length > 0
        ? {
            unreturnedAssetsCount: unreturned.length,
            unreturnedAssetCodes: unreturned.map((a) => a.asset_code),
            assetOverrideProvided: true,
            assetOverrideNoteLength: overrideNote.length,
          }
        : {}),
    });
    return { employeeId: input.employeeId };
  },
});

export const dependentAdd = defineCommand({
  name: 'hr.payroll.dependent.add',
  input: zHrDependentAdd,
  sealedInput: ['identityNumber', 'taxCode'],
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: targetOf,
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_dependent', DEPENDENT_COLUMNS)],
  handler: async (ctx, input): Promise<HrWritten> => {
    const employee = await loadEmployee(ctx, input.employeeId);
    requireActive(employee);
    await requireValidTaxCodeForOrg(ctx, input.taxCode);
    const subject = subjectOf(input.employeeId);
    const nationalIdSealed = input.identityNumber !== undefined ? await ctx.seal(subject, DEPENDENT_IDENTITY_PLACE, input.identityNumber) : null;
    const taxCodeSealed = input.taxCode !== undefined ? await ctx.seal(subject, DEPENDENT_TAX_CODE_PLACE, input.taxCode) : null;
    const row = await ctx.trx
      .insertInto('ludy_hr.payroll_dependent')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: employee.legal_entity_id,
        employee_id: input.employeeId,
        display_name: input.displayName,
        relation: input.relation,
        birth_date: input.birthDate ?? null,
        registered_on: input.registeredOn,
        national_id_sealed: nationalIdSealed,
        tax_code_sealed: taxCodeSealed,
        created_by: userOf(ctx.actor),
        created_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    ctx.audit({
      employeeId: input.employeeId,
      dependentId: row.id,
      name: auditValue(DEPENDENT, 'display_name', input.displayName),
      relation: input.relation,
      registeredOn: input.registeredOn,
      ...(input.birthDate !== undefined ? { hasBirthDate: true } : {}),
      ...(nationalIdSealed !== null ? { hasIdentityNumber: true } : {}),
      ...(taxCodeSealed !== null ? { hasTaxCode: true } : {}),
    });
    return { employeeId: input.employeeId, dependentId: row.id };
  },
});

export const dependentEnd = defineCommand({
  name: 'hr.payroll.dependent.end',
  input: zHrDependentEnd,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { dependentId: string }) => ({ type: 'hr.payroll_dependent', id: input.dependentId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_dependent', ['ended_on'])],
  handler: async (ctx, input): Promise<HrWritten> => {
    const dependent = await ctx.trx
      .selectFrom('ludy_hr.payroll_dependent')
      .select(['id', 'employee_id', 'registered_on', 'ended_on'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.dependentId)
      .forUpdate()
      .executeTakeFirst();
    if (!dependent) throw new DomainError('HR_DEPENDENT_NOT_FOUND', 404, 'Không tìm thấy người phụ thuộc này');
    await loadEmployee(ctx, dependent.employee_id);
    if (dependent.ended_on !== null) throw new DomainError('HR_DEPENDENT_ENDED', 409, 'Người phụ thuộc này đã được kết thúc');
    if (input.endedOn < iso(dependent.registered_on)) throw new DomainError('HR_DEPENDENT_END_BEFORE_START', 422, 'Ngày kết thúc không thể trước ngày đăng ký');
    await ctx.trx.updateTable('ludy_hr.payroll_dependent').set({ ended_on: input.endedOn }).where('org_id', '=', ctx.orgId).where('id', '=', input.dependentId).execute();
    ctx.audit({ employeeId: dependent.employee_id, dependentId: input.dependentId, endedOn: input.endedOn });
    return { employeeId: dependent.employee_id, dependentId: input.dependentId };
  },
});

// The day an ended employee's retention runs out: HR_RETENTION_YEARS after the last day of work.
export function retentionEnds(endedOn: string): string {
  const [year, month, day] = endedOn.split('-').map(Number) as [number, number, number];
  const ends = new Date(Date.UTC(year + HR_RETENTION_YEARS, month - 1, day));
  return ends.toISOString().slice(0, 10);
}

// The erasure of an ended employee after the retention (plan 6.6): the name, the address, the birth date, the bank and the dependents' names are cleared, and the person's key is shredded, so the identity
// number and the account number, which stay in their row byte for byte, can never be opened again. The employment rows stay: amounts that tie to no person. R3 for owners: it
// cannot be undone, so it asks for a fresh second factor first; subject_key_shred itself asserts an owner.
export async function lockEmployeeErasure(
  trx: QueryContext['trx'],
  orgId: string,
  employeeId: string,
): Promise<void> {
  const key = `hr_emp_erase:${orgId.toLowerCase()}:${employeeId.toLowerCase()}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

export const employeeErase = defineCommand({
  name: 'hr.payroll.employee.erase',
  runsWhenOff: 'erases an ended employee\'s personal data after the retention, which the owner may still do while the app is off',
  input: zHrEmployeeRef,
  risk: 'R3',
  sideEffect: 'irreversible',
  access: OWNERS,
  target: targetOf,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', ['display_name', 'address', 'phone', 'emergency_contact', 'birth_date', 'bank_code', 'work_permit_expires_on', 'department_id', 'home_location_id', 'manager_employee_id', 'job_title', 'user_id', 'erased_at', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_dependent', ['display_name', 'birth_date', 'national_id_sealed', 'tax_code_sealed']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'dependent_request', ['status', 'full_name', 'birth_date', 'national_id_sealed', 'tax_code_sealed', 'note', 'decision_note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'leave_request', ['status', 'reason', 'decision_note', 'hospital_discharge_on', 'bhxh_certificate_no', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'leave_carryover_entry', ['status', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_correction_request', ['status', 'reason', 'decision_note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_log', ['note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'comp_off_entry', ['note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'onboarding_submission', ['status', 'address', 'birth_date', 'national_id_sealed', 'bank_code', 'bank_account_sealed', 'tax_code_sealed', 'insurance_number_sealed', 'note', 'decision_note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'overtime_request', ['status', 'reason', 'decision_note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'probation_review', ['completed_tasks_snapshot', 'attendance_snapshot', 'review_note', 'ai_draft_note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_installment', ['status', 'note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_request', ['status', 'reason', 'decision_note', 'cap_override_note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_adjustment_item', ['status', 'reason', 'decision_note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'business_trip_request', ['status', 'destination', 'purpose', 'decision_note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'business_trip_expense', [
      'status',
      'vendor_name',
      'invoice_number',
      'description',
      'receipt_filename',
      'receipt_mime_type',
      'receipt_size_bytes',
      'receipt_sha256',
      'decision_note',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'staff_expense_claim', [
      'status',
      'vendor_name',
      'invoice_number',
      'description',
      'receipt_filename',
      'receipt_mime_type',
      'receipt_size_bytes',
      'receipt_sha256',
      'decision_note',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'commission_plan', ['active', 'note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'global_deduction_rule', ['label', 'active', 'note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'commission_statement_line', [
      'status',
      'cancelled_by',
      'source_order_number',
      'note',
      'decision_note',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'contract_addendum', ['change_summary', 'previous_title', 'new_title', 'void_reason', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_lifecycle_change', [
      'status',
      'previous_job_title',
      'new_job_title',
      'note',
      'decision_note',
      'allowance_changes',
      'cancelled_by',
      'cancelled_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_asset_handover', ['serial_number', 'notes', 'acknowledged_note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_certificate', ['title', 'issuer', 'certificate_no', 'skill_area', 'file_id', 'note', 'revoke_reason', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_document', ['erased_at', 'status', 'title', 'file_id', 'issuer', 'notes', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_recognition_discipline', ['status', 'revoked_at', 'revoked_by', 'title', 'summary', 'hearing_reference', 'revoke_reason', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'okr_key_result', ['last_checkin_note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'okr_objective', ['title', 'owner_employee_id', 'status', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'shift_assignment', ['note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'shift_open_claim', ['status', 'note', 'review_note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'shift_swap_request', ['status', 'reason', 'decision_note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payslip_email_delivery', ['recipient_hint', 'provider_message_id', 'error_code', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payslip_receipt', ['dispute_reason', 'resolution_note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'timesheet_confirmation', ['dispute_reason', 'resolution_note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'recurring_allowance', ['active', 'label', 'note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', ['status', 'title', 'note', 'decision_note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'candidate', ['referred_by_employee_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'offboarding_task', ['status', 'note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_journey_item', ['title', 'description', 'assigned_user_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'one_on_one_note', ['summary', 'action_items', 'employee_reflection', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'record_minutes', ['summary', 'decisions', 'action_items', 'consent_subject_name', 'erased_at', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_profile_change_request', [
      'status',
      'proposed_bank_code',
      'proposed_bank_name',
      'proposed_bank_account_masked',
      'proposed_bank_account_sealed',
      'proposed_phone',
      'proposed_address',
      'proposed_emergency_contact',
      'reason',
      'decision_note',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'employment_letter_request', ['status', 'purpose', 'decision_note', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'review_participant', [
      'department_id',
      'self_summary',
      'self_highlights',
      'self_challenges',
      'manager_summary',
      'manager_strengths',
      'manager_growth',
      'final_note',
      'linked_okr_objective_ids',
      'linked_recognition_ids',
      'erased_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'pit_finalization_item', ['authorization_status', 'certificate_03_ref', 'employee_note', 'hr_note', 'erased_at', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'preboarding_invite', [
      'status',
      'display_name',
      'email',
      'phone',
      'address',
      'emergency_contact',
      'birth_date',
      'bank_code',
      'bank_name',
      'bank_routing_code',
      'national_id_sealed',
      'tax_code_sealed',
      'insurance_number_sealed',
      'bank_account_sealed',
      'dependents_json',
      'staging_subject_ref',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'member_chat_link', ['revoked_at', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_kiosk_pin', ['employee_id']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'kiosk_offline_punch', ['review_note', 'updated_at']),
    // The person's key, deleted by ludy_kernel.subject_key_shred.
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'subject_key', ['ref']),
    // PDPL erasure tombstone for orphaned hr_evidence files (#13285).
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'file', ['erased_at']),
  ],
  handler: async (ctx, input): Promise<HrEmployeeErased> => {
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const employee = await loadEmployee(ctx, input.employeeId);
    const empUserBeforeErase = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.employeeId)
      .executeTakeFirst();
    if (employee.status !== 'ended' || employee.ended_on === null) {
      throw new DomainError('HR_EMPLOYEE_NOT_ENDED', 409, 'Chỉ xóa được hồ sơ của nhân viên đã nghỉ việc');
    }
    const until = retentionEnds(iso(employee.ended_on));
    // The record is kept through the end of that day: the erasure may run from the next one.
    if (vietnamDay(ctx.now) <= until) {
      throw new DomainError('HR_RETENTION_NOT_PASSED', 409, `Hồ sơ phải được giữ đến hết ngày ${until} (thời hạn lưu trữ ${HR_RETENTION_YEARS} năm sau ngày nghỉ việc)`);
    }
    const dependents = await ctx.trx
      .updateTable('ludy_hr.payroll_dependent')
      .set({ display_name: HR_ERASED_NAME, birth_date: null, national_id_sealed: null, tax_code_sealed: null })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .returning('id')
      .execute();
    const cancelledDependentRequests = await ctx.trx
      .updateTable('ludy_hr.dependent_request')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', '=', 'pending')
      .returning('id')
      .execute();
    // Cancel non-terminal requests first (ahead of erased_at so transition triggers allow cancellation cleanly),
    // then mark payroll_employee erased_at and wipe free-text/sealed/snapshot PII across all HR tables.
    const cancelledRequests = await ctx.trx
      .updateTable('ludy_hr.leave_request')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .returning('id')
      .execute();
    const cancelledOnboarding = await ctx.trx
      .updateTable('ludy_hr.onboarding_submission')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', '=', 'pending')
      .returning('id')
      .execute();
    const cancelledOvertime = await ctx.trx
      .updateTable('ludy_hr.overtime_request')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .returning('id')
      .execute();
    const cancelledAdvances = await ctx.trx
      .updateTable('ludy_hr.salary_advance_request')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .returning('id')
      .execute();
    if (cancelledAdvances.length > 0) {
      await ctx.trx
        .updateTable('ludy_hr.salary_advance_installment')
        .set({ status: 'cancelled', updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('request_id', 'in', cancelledAdvances.map((row) => row.id))
        .where('status', '=', 'scheduled')
        .execute();
    }
    const cancelledAdjustments = await ctx.trx
      .updateTable('ludy_hr.payroll_adjustment_item')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', '=', 'pending')
      .returning('id')
      .execute();
    const cancelledTrips = await ctx.trx
      .updateTable('ludy_hr.business_trip_request')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .returning('id')
      .execute();
    const cancelledTripExpenses = await ctx.trx
      .updateTable('ludy_hr.business_trip_expense')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', 'in', ['draft', 'submitted'])
      .returning('id')
      .execute();
    const cancelledStaffExpenses = await ctx.trx
      .updateTable('ludy_hr.staff_expense_claim')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', 'in', ['draft', 'submitted'])
      .returning('id')
      .execute();
    const actorUserId = userOf(ctx.actor);
    const cancelledCommissionLines = await ctx.trx
      .updateTable('ludy_hr.commission_statement_line')
      .set({ status: 'cancelled', cancelled_by: actorUserId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', '=', 'draft')
      .returning('id')
      .execute();
    const cancelledShiftClaims = await ctx.trx
      .updateTable('ludy_hr.shift_open_claim')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', '=', 'pending')
      .returning('id')
      .execute();
    const cancelledShiftSwaps = await ctx.trx
      .updateTable('ludy_hr.shift_swap_request')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where((eb) => eb.or([eb('requester_employee_id', '=', input.employeeId), eb('target_employee_id', '=', input.employeeId)]))
      .where('status', '=', 'pending')
      .returning('id')
      .execute();
    const cancelledOffboardingTasks = await ctx.trx
      .updateTable('ludy_hr.offboarding_task')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', '=', 'pending')
      .returning('id')
      .execute();
    const cancelledAttendanceCorrections = await ctx.trx
      .updateTable('ludy_hr.attendance_correction_request')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', 'in', ['pending', 'pending_l1', 'pending_final'])
      .returning('id')
      .execute();
    await ctx.trx
      .updateTable('ludy_hr.recurring_allowance')
      .set({ active: false, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('active', '=', true)
      .execute();
    const cancelledKpiCommissions = await ctx.trx
      .updateTable('ludy_hr.kpi_commission_entry')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', '=', 'draft')
      .returning('id')
      .execute();
    const cancelledProfileChanges = await ctx.trx
      .updateTable('ludy_hr.employee_profile_change_request')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', '=', 'pending')
      .returning('id')
      .execute();
    const cancelledEmploymentLetters = await ctx.trx
      .updateTable('ludy_hr.employment_letter_request')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', 'in', ['pending', 'approved'])
      .returning('id')
      .execute();
    const revokedKudos = await ctx.trx
      .updateTable('ludy_hr.employee_recognition_discipline')
      .set({
        status: 'revoked',
        revoked_at: ctx.now,
        revoked_by: actorUserId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('entry_kind', '=', 'kudos')
      .where('status', '=', 'active')
      .returning('id')
      .execute();
    const cancelledCarryovers = await ctx.trx
      .updateTable('ludy_hr.leave_carryover_entry')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', '=', 'preview')
      .returning('id')
      .execute();
    const cancelledLifecycleChanges = await ctx.trx
      .updateTable('ludy_hr.employee_lifecycle_change')
      .set({
        status: 'cancelled',
        cancelled_by: actorUserId,
        cancelled_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('status', 'in', ['pending_approval', 'scheduled'])
      .returning('id')
      .execute();
    const clearedDirectReportManagers = await ctx.trx
      .updateTable('ludy_hr.payroll_employee')
      .set({ manager_employee_id: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('manager_employee_id', '=', input.employeeId)
      .returning('id')
      .execute();
    await ctx.trx
      .updateTable('ludy_hr.payroll_employee')
      .set({ display_name: HR_ERASED_NAME, address: null, phone: null, emergency_contact: null, birth_date: null, bank_code: null, work_permit_expires_on: null, department_id: null, home_location_id: null, manager_employee_id: null, job_title: null, user_id: null, erased_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.employeeId)
      .execute();
    const erasedLifecycleChanges = await ctx.trx
      .updateTable('ludy_hr.employee_lifecycle_change')
      .set({
        previous_job_title: null,
        new_job_title: null,
        note: sql<string | null>`CASE WHEN note IS NOT NULL THEN '[erased]' ELSE NULL END`,
        decision_note: sql<string | null>`CASE WHEN decision_note IS NOT NULL THEN '[erased]' ELSE NULL END`,
        allowance_changes: sql<string | null>`CASE
          WHEN allowance_changes IS NOT NULL THEN (
            SELECT pg_catalog.jsonb_agg(
              CASE
                WHEN pg_catalog.jsonb_typeof(elem) = 'object' AND elem ? 'label'
                  THEN pg_catalog.jsonb_set(elem, '{label}', '"Phụ cấp"'::jsonb, false)
                ELSE elem
              END
              ORDER BY ord
            )
            FROM pg_catalog.jsonb_array_elements(allowance_changes) WITH ORDINALITY AS t(elem, ord)
          )
          ELSE NULL
        END`,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([
          eb('previous_job_title', 'is not', null),
          eb('new_job_title', 'is not', null),
          eb.and([eb('note', 'is not', null), eb('note', '!=', '[erased]')]),
          eb.and([eb('decision_note', 'is not', null), eb('decision_note', '!=', '[erased]')]),
          sql<boolean>`(allowance_changes IS NOT NULL AND EXISTS (
            SELECT 1 FROM pg_catalog.jsonb_array_elements(allowance_changes) AS elem
             WHERE pg_catalog.jsonb_typeof(elem) = 'object'
               AND elem ? 'label'
               AND elem ->> 'label' IS DISTINCT FROM 'Phụ cấp'
          ))`,
        ]),
      )
      .returning('id')
      .execute();
    await ctx.trx
      .updateTable('ludy_hr.leave_request')
      .set({ reason: null, decision_note: null, hospital_discharge_on: null, bhxh_certificate_no: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([
          eb('reason', 'is not', null),
          eb('decision_note', 'is not', null),
          eb('hospital_discharge_on', 'is not', null),
          eb('bhxh_certificate_no', 'is not', null),
        ]),
      )
      .execute();
    const erasedDependentRequests = await ctx.trx
      .updateTable('ludy_hr.dependent_request')
      .set({
        full_name: HR_ERASED_NAME,
        birth_date: null,
        national_id_sealed: null,
        tax_code_sealed: null,
        note: null,
        decision_note: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([
          eb('full_name', '!=', HR_ERASED_NAME),
          eb('birth_date', 'is not', null),
          eb('national_id_sealed', 'is not', null),
          eb('tax_code_sealed', 'is not', null),
          eb('note', 'is not', null),
          eb('decision_note', 'is not', null),
        ]),
      )
      .returning('id')
      .execute();
    await ctx.trx
      .updateTable('ludy_hr.attendance_log')
      .set({ note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('note', 'is not', null)
      .execute();
    const erasedAttendanceCorrections = await ctx.trx
      .updateTable('ludy_hr.attendance_correction_request')
      .set({ reason: null, decision_note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) => eb.or([eb('reason', 'is not', null), eb('decision_note', 'is not', null)]))
      .returning('id')
      .execute();
    const erasedCompOffEntries = await ctx.trx
      .updateTable('ludy_hr.comp_off_entry')
      .set({ note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('note', 'is not', null)
      .returning('id')
      .execute();
    const erasedOnboarding = await ctx.trx
      .updateTable('ludy_hr.onboarding_submission')
      .set({
        address: null,
        birth_date: null,
        national_id_sealed: null,
        bank_code: null,
        bank_account_sealed: null,
        tax_code_sealed: null,
        insurance_number_sealed: null,
        note: null,
        decision_note: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([
          eb('address', 'is not', null),
          eb('birth_date', 'is not', null),
          eb('national_id_sealed', 'is not', null),
          eb('bank_code', 'is not', null),
          eb('bank_account_sealed', 'is not', null),
          eb('tax_code_sealed', 'is not', null),
          eb('insurance_number_sealed', 'is not', null),
          eb('note', 'is not', null),
          eb('decision_note', 'is not', null),
        ]),
      )
      .returning('id')
      .execute();
    await ctx.trx
      .updateTable('ludy_hr.overtime_request')
      .set({ reason: null, decision_note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) => eb.or([eb('reason', 'is not', null), eb('decision_note', 'is not', null)]))
      .execute();
    const erasedProbation = await ctx.trx
      .updateTable('ludy_hr.probation_review')
      .set({
        completed_tasks_snapshot: '[]',
        attendance_snapshot: '{}',
        review_note: null,
        ai_draft_note: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where(
        sql<boolean>`(completed_tasks_snapshot <> '[]'::jsonb OR attendance_snapshot <> '{}'::jsonb OR review_note IS NOT NULL OR ai_draft_note IS NOT NULL)`,
      )
      .returning('id')
      .execute();
    await ctx.trx
      .updateTable('ludy_hr.salary_advance_request')
      .set({ reason: null, decision_note: null, cap_override_note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([eb('reason', 'is not', null), eb('decision_note', 'is not', null), eb('cap_override_note', 'is not', null)]),
      )
      .execute();
    await ctx.trx
      .updateTable('ludy_hr.salary_advance_installment')
      .set({ note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('note', 'is not', null)
      .execute();
    await ctx.trx
      .updateTable('ludy_hr.payroll_adjustment_item')
      .set({ reason: null, decision_note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) => eb.or([eb('reason', 'is not', null), eb('decision_note', 'is not', null)]))
      .execute();
    await ctx.trx
      .updateTable('ludy_hr.business_trip_request')
      .set({ destination: null, purpose: null, decision_note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) => eb.or([eb('destination', 'is not', null), eb('purpose', 'is not', null), eb('decision_note', 'is not', null)]))
      .execute();
    const erasedAddendums = await ctx.trx
      .updateTable('ludy_hr.contract_addendum')
      .set({
        change_summary: '[erased]',
        previous_title: null,
        new_title: null,
        void_reason: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([
          eb('change_summary', '!=', '[erased]'),
          eb('previous_title', 'is not', null),
          eb('new_title', 'is not', null),
          eb('void_reason', 'is not', null),
        ]),
      )
      .returning('id')
      .execute();
    const erasedAssets = await ctx.trx
      .updateTable('ludy_hr.employee_asset_handover')
      .set({
        serial_number: null,
        notes: null,
        acknowledged_note: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([
          eb('serial_number', 'is not', null),
          eb('notes', 'is not', null),
          eb('acknowledged_note', 'is not', null),
        ]),
      )
      .returning('id')
      .execute();
    const certFilesBeforeErase = await ctx.trx
      .selectFrom('ludy_hr.employee_certificate')
      .select(['file_id', 'previous_file_ids'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([
          eb('file_id', 'is not', null),
          sql<boolean>`pg_catalog.cardinality(previous_file_ids) > 0`,
        ]),
      )
      .execute();
    const docFilesBeforeErase = await ctx.trx
      .selectFrom('ludy_hr.employee_document')
      .select(['file_id', 'previous_file_ids'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([
          eb('file_id', 'is not', null),
          sql<boolean>`pg_catalog.cardinality(previous_file_ids) > 0`,
        ]),
      )
      .execute();
    const candidateEvidenceFileIds = [
      ...new Set(
        [
          ...certFilesBeforeErase.flatMap((r) => [r.file_id, ...(r.previous_file_ids ?? [])]),
          ...docFilesBeforeErase.flatMap((r) => [r.file_id, ...(r.previous_file_ids ?? [])]),
        ].filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    ].sort();
    // z_employee_certificate_write_guard clears previous_file_ids to '{}' on erasure.
    const erasedCertificates = await ctx.trx
      .updateTable('ludy_hr.employee_certificate')
      .set({
        title: '[erased]',
        issuer: null,
        certificate_no: null,
        skill_area: null,
        file_id: null,
        note: null,
        revoke_reason: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([
          eb('title', '!=', '[erased]'),
          eb('issuer', 'is not', null),
          eb('certificate_no', 'is not', null),
          eb('skill_area', 'is not', null),
          eb('file_id', 'is not', null),
          eb('note', 'is not', null),
          eb('revoke_reason', 'is not', null),
          sql<boolean>`pg_catalog.cardinality(previous_file_ids) > 0`,
        ]),
      )
      .returning('id')
      .execute();
    // z_employee_document_write_guard clears previous_file_ids to '{}' on erasure.
    const erasedDocuments = await ctx.trx
      .updateTable('ludy_hr.employee_document')
      .set({
        erased_at: sql`COALESCE(erased_at, ${ctx.now})`,
        status: 'revoked',
        title: HR_EMPLOYEE_DOCUMENT_ERASED_TITLE,
        file_id: null,
        issuer: null,
        notes: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([
          eb('erased_at', 'is', null),
          eb('status', '!=', 'revoked'),
          eb('title', '!=', HR_EMPLOYEE_DOCUMENT_ERASED_TITLE),
          eb('file_id', 'is not', null),
          eb('issuer', 'is not', null),
          eb('notes', 'is not', null),
          sql<boolean>`pg_catalog.cardinality(previous_file_ids) > 0`,
        ]),
      )
      .returning('id')
      .execute();
    if (candidateEvidenceFileIds.length > 0) {
      // Lock candidate hr_evidence file rows in deterministic ID order (FOR UPDATE) to serialize against
      // concurrent employee.erase (shared file) and zz_hr_*_file_entity_guard (FOR SHARE on attach).
      await sql`
        SELECT f.id
          FROM ludy_kernel.file f
         WHERE f.org_id = ${ctx.orgId}::uuid
           AND f.id = ANY (${candidateEvidenceFileIds}::uuid[])
           AND f.source = 'hr_evidence'
           AND f.erased_at IS NULL
         ORDER BY f.id ASC
         FOR UPDATE
      `.execute(ctx.trx);
      await sql`SELECT pg_catalog.set_config('ludy.hr_evidence_erase', '1', true)`.execute(ctx.trx);
      await sql`
        UPDATE ludy_kernel.file f
           SET erased_at = pg_catalog.now()
         WHERE f.org_id = ${ctx.orgId}::uuid
           AND f.id = ANY (${candidateEvidenceFileIds}::uuid[])
           AND f.source = 'hr_evidence'
           AND f.erased_at IS NULL
           AND NOT EXISTS (
             SELECT 1
               FROM ludy_hr.employee_certificate c
              WHERE c.org_id = f.org_id
                AND c.file_id = f.id
           )
           AND NOT EXISTS (
             SELECT 1
               FROM ludy_hr.employee_document d
              WHERE d.org_id = f.org_id
                AND d.file_id = f.id
           )
      `.execute(ctx.trx);
      await sql`SELECT pg_catalog.set_config('ludy.hr_evidence_erase', '', true)`.execute(ctx.trx);
    }
    const erasedRecognitionDiscipline = await ctx.trx
      .updateTable('ludy_hr.employee_recognition_discipline')
      .set({
        title: '[erased]',
        summary: null,
        hearing_reference: null,
        revoke_reason: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([
          eb('title', '!=', '[erased]'),
          eb('summary', 'is not', null),
          eb('hearing_reference', 'is not', null),
          eb('revoke_reason', 'is not', null),
        ]),
      )
      .returning('id')
      .execute();
    const erasedOkrKeyResults = await ctx.trx
      .updateTable('ludy_hr.okr_key_result')
      .set({ last_checkin_note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('last_checkin_note', 'is not', null)
      .where(({ eb, selectFrom }) =>
        eb(
          'objective_id',
          'in',
          selectFrom('ludy_hr.okr_objective')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('owner_employee_id', '=', input.employeeId),
        ),
      )
      .returning('id')
      .execute();
    const erasedOkrObjectives = await ctx.trx
      .updateTable('ludy_hr.okr_objective')
      .set({
        title: sql<string>`CASE WHEN scope = 'individual' THEN '[erased]' ELSE title END`,
        owner_employee_id: null,
        status: sql<'draft' | 'active' | 'completed' | 'archived'>`CASE WHEN scope = 'individual' AND status IN ('draft', 'active') THEN 'archived' ELSE status END`,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('owner_employee_id', '=', input.employeeId)
      .returning('id')
      .execute();
    const erasedShiftAssignments = await ctx.trx
      .updateTable('ludy_hr.shift_assignment')
      .set({ note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('note', 'is not', null)
      .returning('id')
      .execute();
    const erasedShiftClaims = await ctx.trx
      .updateTable('ludy_hr.shift_open_claim')
      .set({ note: null, review_note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) => eb.or([eb('note', 'is not', null), eb('review_note', 'is not', null)]))
      .returning('id')
      .execute();
    const erasedShiftSwaps = await ctx.trx
      .updateTable('ludy_hr.shift_swap_request')
      .set({ reason: null, decision_note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where((eb) => eb.or([eb('requester_employee_id', '=', input.employeeId), eb('target_employee_id', '=', input.employeeId)]))
      .where((eb) => eb.or([eb('reason', 'is not', null), eb('decision_note', 'is not', null)]))
      .returning('id')
      .execute();
    const erasedPayslipDeliveries = await ctx.trx
      .updateTable('ludy_hr.payslip_email_delivery')
      .set({ recipient_hint: null, provider_message_id: null, error_code: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([
          eb('recipient_hint', 'is not', null),
          eb('provider_message_id', 'is not', null),
          eb('error_code', 'is not', null),
        ]),
      )
      .returning('id')
      .execute();
    const erasedPayslipReceipts = await ctx.trx
      .updateTable('ludy_hr.payslip_receipt')
      .set({ dispute_reason: null, resolution_note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) => eb.or([eb('dispute_reason', 'is not', null), eb('resolution_note', 'is not', null)]))
      .returning('id')
      .execute();

    const erasedTimesheetConfirmations = await ctx.trx
      .updateTable('ludy_hr.timesheet_confirmation')
      .set({ dispute_reason: null, resolution_note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) => eb.or([eb('dispute_reason', 'is not', null), eb('resolution_note', 'is not', null)]))
      .returning('id')
      .execute();
    await ctx.trx
      .updateTable('ludy_hr.candidate')
      .set({ referred_by_employee_id: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('referred_by_employee_id', '=', input.employeeId)
      .execute();
    const erasedTripExpenses = await ctx.trx
      .updateTable('ludy_hr.business_trip_expense')
      .set({
        vendor_name: null,
        invoice_number: null,
        description: null,
        receipt_filename: null,
        receipt_mime_type: null,
        receipt_size_bytes: null,
        receipt_sha256: null,
        decision_note: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([
          eb('vendor_name', 'is not', null),
          eb('invoice_number', 'is not', null),
          eb('description', 'is not', null),
          eb('receipt_filename', 'is not', null),
          eb('receipt_mime_type', 'is not', null),
          eb('receipt_size_bytes', 'is not', null),
          eb('receipt_sha256', 'is not', null),
          eb('decision_note', 'is not', null),
        ]),
      )
      .returning('id')
      .execute();
    const erasedStaffExpenses = await ctx.trx
      .updateTable('ludy_hr.staff_expense_claim')
      .set({
        vendor_name: null,
        invoice_number: null,
        description: null,
        receipt_filename: null,
        receipt_mime_type: null,
        receipt_size_bytes: null,
        receipt_sha256: null,
        decision_note: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([
          eb('vendor_name', 'is not', null),
          eb('invoice_number', 'is not', null),
          eb('description', 'is not', null),
          eb('receipt_filename', 'is not', null),
          eb('receipt_mime_type', 'is not', null),
          eb('receipt_size_bytes', 'is not', null),
          eb('receipt_sha256', 'is not', null),
          eb('decision_note', 'is not', null),
        ]),
      )
      .returning('id')
      .execute();
    const erasedCommissionPlans = await ctx.trx
      .updateTable('ludy_hr.commission_plan')
      .set({ active: false, note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) => eb.or([eb('active', '=', true), eb('note', 'is not', null)]))
      .returning('id')
      .execute();
    const erasedManualCommissionLines = await ctx.trx
      .updateTable('ludy_hr.commission_statement_line')
      .set({
        source_order_number: null,
        note: null,
        decision_note: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('source_kind', '=', 'manual_batch')
      .where((eb) =>
        eb.or([
          eb('source_order_number', 'is not', null),
          eb('note', 'is not', null),
          eb('decision_note', 'is not', null),
        ]),
      )
      .returning('id')
      .execute();
    const erasedCrmCommissionLines = await ctx.trx
      .updateTable('ludy_hr.commission_statement_line')
      .set({
        note: null,
        decision_note: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('source_kind', '=', 'crm_sales_order')
      .where((eb) => eb.or([eb('note', 'is not', null), eb('decision_note', 'is not', null)]))
      .returning('id')
      .execute();
    const erasedRecurringAllowances = await ctx.trx
      .updateTable('ludy_hr.recurring_allowance')
      .set({ label: 'Phụ cấp', note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) => eb.or([eb('note', 'is not', null), eb('label', '!=', 'Phụ cấp')]))
      .returning('id')
      .execute();
    const erasedKpiCommissions = await ctx.trx
      .updateTable('ludy_hr.kpi_commission_entry')
      .set({ title: null, note: null, decision_note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) => eb.or([eb('title', 'is not', null), eb('note', 'is not', null), eb('decision_note', 'is not', null)]))
      .returning('id')
      .execute();
    const erasedOffboardingTasks = await ctx.trx
      .updateTable('ludy_hr.offboarding_task')
      .set({ note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('note', 'is not', null)
      .returning('id')
      .execute();
    await ctx.trx
      .updateTable('ludy_hr.employee_journey_item')
      .set({ title: '[erased]', description: null, assigned_user_id: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([
          eb('title', '!=', '[erased]'),
          eb('description', 'is not', null),
          eb('assigned_user_id', 'is not', null),
        ]),
      )
      .execute();
    const erasedOneOnOneNotes = await ctx.trx
      .updateTable('ludy_hr.one_on_one_note')
      .set({ summary: '[erased]', action_items: null, employee_reflection: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([
          eb('summary', '!=', '[erased]'),
          eb('action_items', 'is not', null),
          eb('employee_reflection', 'is not', null),
        ]),
      )
      .returning('id')
      .execute();
    const erasedRecordMinutes = await ctx.trx
      .updateTable('ludy_hr.record_minutes')
      .set({
        summary: '[erased]',
        decisions: sql`'[]'::jsonb`,
        action_items: sql`'[]'::jsonb`,
        consent_subject_name: HR_ERASED_NAME,
        erased_at: sql`COALESCE(erased_at, ${ctx.now})`,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where(
        sql<boolean>`(erased_at IS NULL OR summary <> '[erased]' OR decisions <> '[]'::jsonb OR action_items <> '[]'::jsonb OR consent_subject_name <> ${HR_ERASED_NAME})`,
      )
      .returning('id')
      .execute();
    const erasedProfileChanges = await ctx.trx
      .updateTable('ludy_hr.employee_profile_change_request')
      .set({
        proposed_bank_code: null,
        proposed_bank_name: null,
        proposed_bank_account_masked: null,
        proposed_bank_account_sealed: null,
        proposed_phone: null,
        proposed_address: null,
        proposed_emergency_contact: null,
        reason: null,
        decision_note: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) =>
        eb.or([
          eb('proposed_bank_code', 'is not', null),
          eb('proposed_bank_name', 'is not', null),
          eb('proposed_bank_account_masked', 'is not', null),
          eb('proposed_bank_account_sealed', 'is not', null),
          eb('proposed_phone', 'is not', null),
          eb('proposed_address', 'is not', null),
          eb('proposed_emergency_contact', 'is not', null),
          eb('reason', 'is not', null),
          eb('decision_note', 'is not', null),
        ]),
      )
      .returning('id')
      .execute();
    const erasedEmploymentLetters = await ctx.trx
      .updateTable('ludy_hr.employment_letter_request')
      .set({ purpose: null, decision_note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where((eb) => eb.or([eb('purpose', 'is not', null), eb('decision_note', 'is not', null)]))
      .returning('id')
      .execute();
    const erasedReviewParticipants = await ctx.trx
      .updateTable('ludy_hr.review_participant')
      .set({
        department_id: null,
        self_summary: null,
        self_highlights: null,
        self_challenges: null,
        manager_summary: null,
        manager_strengths: null,
        manager_growth: null,
        final_note: null,
        linked_okr_objective_ids: sql`'{}'::uuid[]`,
        linked_recognition_ids: sql`'{}'::uuid[]`,
        erased_at: sql`COALESCE(erased_at, ${ctx.now})`,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where(
        sql<boolean>`(erased_at IS NULL OR department_id IS NOT NULL OR self_summary IS NOT NULL OR self_highlights IS NOT NULL OR self_challenges IS NOT NULL OR manager_summary IS NOT NULL OR manager_strengths IS NOT NULL OR manager_growth IS NOT NULL OR final_note IS NOT NULL OR pg_catalog.cardinality(linked_okr_objective_ids) > 0 OR pg_catalog.cardinality(linked_recognition_ids) > 0)`,
      )
      .returning('id')
      .execute();
    const erasedPitFinalizationPending = await ctx.trx
      .updateTable('ludy_hr.pit_finalization_item')
      .set({
        authorization_status: 'not_applicable',
        certificate_03_ref: null,
        employee_note: null,
        hr_note: null,
        erased_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('erased_at', 'is', null)
      .where('authorization_status', 'in', ['not_requested', 'pending_employee', 'pending_sign'])
      .returning('id')
      .execute();
    const erasedPitFinalizationOther = await ctx.trx
      .updateTable('ludy_hr.pit_finalization_item')
      .set({
        certificate_03_ref: null,
        employee_note: null,
        hr_note: null,
        erased_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('erased_at', 'is', null)
      .returning('id')
      .execute();
    if (empUserBeforeErase?.user_id) {
      await ctx.trx
        .updateTable('ludy_hr.member_chat_link')
        .set({
          revoked_at: sql`COALESCE(revoked_at, ${ctx.now})`,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', empUserBeforeErase.user_id)
        .where('revoked_at', 'is', null)
        .execute();
    }
    const preboardingStagingRows = await ctx.trx
      .selectFrom('ludy_hr.preboarding_invite')
      .select('staging_subject_ref')
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('staging_subject_ref', 'is not', null)
      .execute();
    const stagingSubjectRefs = preboardingStagingRows
      .map((r) => r.staging_subject_ref)
      .filter((ref): ref is string => typeof ref === 'string' && ref.length > 0);
    await ctx.trx
      .updateTable('ludy_hr.preboarding_invite')
      .set({
        status: sql<'pending' | 'submitted' | 'approved' | 'rejected' | 'revoked'>`CASE WHEN status IN ('pending', 'submitted') THEN 'revoked' ELSE status END`,
        display_name: null,
        email: null,
        phone: null,
        address: null,
        emergency_contact: null,
        birth_date: null,
        bank_code: null,
        bank_name: null,
        bank_routing_code: null,
        national_id_sealed: null,
        tax_code_sealed: null,
        insurance_number_sealed: null,
        bank_account_sealed: null,
        dependents_json: null,
        staging_subject_ref: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .execute();
    await sql`
      SELECT ludy_hr.kiosk_pin_clear(
        ${ctx.orgId}::uuid,
        ${employee.legal_entity_id}::uuid,
        ${input.employeeId}::uuid
      )
    `.execute(ctx.trx);
    await ctx.trx
      .updateTable('ludy_hr.kiosk_offline_punch')
      .set({ review_note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .where('review_note', 'is not', null)
      .execute();
    await ctx.trx
      .updateTable('ludy_hr.global_deduction_rule')
      .set({ label: 'Erased deduction rule', active: false, note: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .execute();
    const refsToShred = [...new Set([subjectOf(input.employeeId), ...stagingSubjectRefs])];
    const { rows } = await sql<{ n: number }>`SELECT ludy_kernel.subject_key_shred(${refsToShred}::text[]) AS n`.execute(ctx.trx);
    const shreddedKeys = Number(rows[0]?.n ?? 0);
    ctx.audit({
      employeeId: input.employeeId,
      shreddedKeys,
      dependentsCleared: dependents.length,
      cancelledDependentRequests: cancelledDependentRequests.length,
      erasedDependentRequests: erasedDependentRequests.length,
      cancelledLeaveRequests: cancelledRequests.length,
      cancelledOnboardingSubmissions: cancelledOnboarding.length,
      cancelledOvertimeRequests: cancelledOvertime.length,
      cancelledSalaryAdvances: cancelledAdvances.length,
      cancelledPayrollAdjustments: cancelledAdjustments.length,
      cancelledBusinessTrips: cancelledTrips.length,
      cancelledBusinessTripExpenses: cancelledTripExpenses.length,
      cancelledStaffExpenses: cancelledStaffExpenses.length,
      cancelledCommissionLines: cancelledCommissionLines.length,
      cancelledShiftClaims: cancelledShiftClaims.length,
      cancelledShiftSwaps: cancelledShiftSwaps.length,
      cancelledKpiCommissions: cancelledKpiCommissions.length,
      cancelledOffboardingTasks: cancelledOffboardingTasks.length,
      cancelledAttendanceCorrections: cancelledAttendanceCorrections.length,
      cancelledProfileChanges: cancelledProfileChanges.length,
      cancelledEmploymentLetters: cancelledEmploymentLetters.length,
      cancelledLifecycleChanges: cancelledLifecycleChanges.length,
      clearedDirectReportManagers: clearedDirectReportManagers.length,
      erasedLifecycleChanges: erasedLifecycleChanges.length,
      erasedOnboardingSubmissions: erasedOnboarding.length,
      erasedAttendanceCorrections: erasedAttendanceCorrections.length,
      erasedCompOffEntries: erasedCompOffEntries.length,
      erasedProbationReviews: erasedProbation.length,
      erasedAddendums: erasedAddendums.length,
      erasedAssetHandovers: erasedAssets.length,
      erasedCertificates: erasedCertificates.length,
      erasedDocuments: erasedDocuments.length,
      revokedKudos: revokedKudos.length,
      erasedRecognitionDiscipline: erasedRecognitionDiscipline.length,
      erasedOkrKeyResults: erasedOkrKeyResults.length,
      erasedOkrObjectives: erasedOkrObjectives.length,
      erasedShiftAssignments: erasedShiftAssignments.length,
      erasedShiftClaims: erasedShiftClaims.length,
      erasedShiftSwaps: erasedShiftSwaps.length,
      erasedPayslipDeliveries: erasedPayslipDeliveries.length,
      erasedPayslipReceipts: erasedPayslipReceipts.length,
      erasedTimesheetConfirmations: erasedTimesheetConfirmations.length,
      erasedBusinessTripExpenses: erasedTripExpenses.length,
      erasedStaffExpenses: erasedStaffExpenses.length,
      erasedCommissionPlans: erasedCommissionPlans.length,
      erasedCommissionLines:
        erasedManualCommissionLines.length + erasedCrmCommissionLines.length,
      erasedRecurringAllowances: erasedRecurringAllowances.length,
      erasedKpiCommissions: erasedKpiCommissions.length,
      cancelledCarryovers: cancelledCarryovers.length,
      erasedOffboardingTasks: erasedOffboardingTasks.length,
      erasedOneOnOneNotes: erasedOneOnOneNotes.length,
      erasedRecordMinutes: erasedRecordMinutes.length,
      erasedProfileChanges: erasedProfileChanges.length,
      erasedEmploymentLetters: erasedEmploymentLetters.length,
      erasedReviewParticipants: erasedReviewParticipants.length,
      erasedPitFinalizationItems: erasedPitFinalizationPending.length + erasedPitFinalizationOther.length,
      retentionEnded: until,
    });
    return {
      employeeId: input.employeeId,
      shreddedKeys,
      cleared: [
        'name',
        'address',
        'birth date',
        'bank',
        'work permit expiry',
        'department',
        'job title',
        'dependents names',
        'dependent requests',
        'leave request notes',
        'attendance log notes',
        'onboarding submissions',
        'overtime request notes',
        'probation review snapshots and notes',
        'salary advance notes',
        'payroll adjustment notes',
        'business trip details',
        'business trip expense details and receipts',
        'contract addendum summaries, titles and void reasons',
        'asset handover serial numbers and notes',
        'employee certificate details and notes',
        'employee documents and file references',
        'employee recognition and discipline details and notes',
        'okr individual objective titles, ownership and check-in notes',
        'shift assignment notes and swap notes',
        'payslip email delivery metadata',
        'payslip dispute and resolution notes',
        'monthly timesheet dispute and resolution notes',
        'recurring allowance labels and notes',
        'kpi and commission titles and notes',
        'offboarding task notes',
        'one-on-one check-in summaries, action items and employee reflections',
        'attached meeting minutes copies',
        'profile change requests',
        'employment letter notes',
        'job and pay change notes and titles',
      ],
      kept: [
        { what: 'the identity number, the account number, the tax code, the insurance number and the work permit number', reason: 'They stay in their row, but the key that opens them is deleted: nobody can read them again' },
        { what: 'the employment terms and their wages', reason: 'Amounts that tie to no person once the name is gone; the books keep what accounting law requires' },
      ],
    };
  },
});

export const employeeLinkMember = defineCommand({
  name: 'hr.payroll.employee.link_member',
  input: zHrEmployeeLinkMember,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: targetOf,
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', ['user_id', 'updated_at'])],
  handler: async (ctx, input): Promise<HrWritten> => {
    const callerUserId = userOf(ctx.actor);
    // Serialize with commission cancel/approve/reject/sync and employee erase in global lock order.
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const employee = await loadEmployee(ctx, input.employeeId);
    if (input.userId !== null) {
      requireActive(employee);
      const member = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select('role')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', input.userId)
        .executeTakeFirst();
      if (!member) {
        throw new DomainError('HR_MEMBER_NOT_FOUND', 404, 'Không tìm thấy thành viên này trong tổ chức');
      }
      if (member.role === 'viewer') {
        throw new DomainError('HR_MEMBER_ROLE_VIEWER', 422, 'Người xem (viewer) không thể liên kết với hồ sơ nhân viên');
      }
      if (input.userId !== employee.user_id && employee.user_id !== callerUserId) {
        const guardRes = await sql<{
          sole_owner: boolean;
          has_other_l1: boolean;
          acted_before: boolean;
        }>`
          SELECT
            ludy_hr.is_sole_owner_org(${ctx.orgId}::uuid) AS sole_owner,
            (${employee.department_id}::uuid IS NOT NULL AND EXISTS (
              SELECT 1
                FROM ludy_hr.department d
                JOIN ludy_kernel.tenant_member m
                  ON m.org_id = d.org_id
                 AND m.user_id = d.manager_user_id
               WHERE d.org_id = ${ctx.orgId}::uuid
                 AND d.id = ${employee.department_id}::uuid
                 AND d.archived_at IS NULL
                 AND d.manager_user_id IS NOT NULL
                 AND d.manager_user_id <> ${input.userId}::uuid
                 AND m.role IN ('owner', 'admin', 'member')
            )) AS has_other_l1,
            EXISTS (
              SELECT 1
                FROM ludy_hr.commission_statement_line l
               WHERE l.org_id = ${ctx.orgId}::uuid
                 AND l.employee_id = ${input.employeeId}::uuid
                 AND (l.reviewed_by = ${input.userId}::uuid OR l.cancelled_by = ${input.userId}::uuid)
            ) AS acted_before
        `.execute(ctx.trx);
        const guard = guardRes.rows[0];
        if (guard?.acted_before && !(guard.sole_owner && !guard.has_other_l1)) {
          throw new DomainError(
            'HR_COMMISSION_DRAFT_BLOCKS_UNLINK',
            409,
            'Không thể đổi hoặc gỡ liên kết thành viên khi nhân viên còn dòng sao kê hoa hồng ở trạng thái nháp hoặc thành viên này đã từng duyệt hoặc hủy hoa hồng của hồ sơ đó',
          );
        }
      }
    }
    try {
      await ctx.trx
        .updateTable('ludy_hr.payroll_employee')
        .set({ user_id: input.userId, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.employeeId)
        .execute();
    } catch (error) {
      const pg = error as { code?: string; constraint?: string; message?: string };
      if (pg.code === '23505' && pg.constraint === 'payroll_employee_org_user_uidx') {
        throw new DomainError('HR_MEMBER_ALREADY_LINKED', 409, 'Thành viên này đã được liên kết với một hồ sơ nhân viên khác');
      }
      if (typeof pg.message === 'string' && pg.message.includes('HR_COMMISSION_DRAFT_BLOCKS_UNLINK')) {
        throw new DomainError(
          'HR_COMMISSION_DRAFT_BLOCKS_UNLINK',
          409,
          'Không thể đổi hoặc gỡ liên kết thành viên khi nhân viên còn dòng sao kê hoa hồng ở trạng thái nháp hoặc thành viên này đã từng duyệt hoặc hủy hoa hồng của hồ sơ đó',
        );
      }
      if (typeof pg.message === 'string' && pg.message.includes('HR_COMMISSION_SELF_UNLINK_FORBIDDEN')) {
        throw new DomainError(
          'HR_COMMISSION_SELF_UNLINK_FORBIDDEN',
          403,
          'Bạn không thể tự gỡ hoặc đổi liên kết tài khoản khỏi hồ sơ nhân viên của chính mình khi tổ chức có người duyệt khác',
        );
      }
      throw error;
    }
    ctx.audit({ employeeId: input.employeeId, linkedUserId: input.userId });
    return { employeeId: input.employeeId };
  },
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Queries: every one sensitive (the audit row of the read is committed before it starts).
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const TERMS_SELECT_COLUMNS = [
  'id',
  'employee_id',
  'effective_from',
  'contract_type',
  'contract_form',
  'term_months',
  'contract_end_on',
  'fixed_term_sequence',
  'probation_role_tier',
  'probation_end_on',
  'probation_wage',
  'region',
  'base_wage',
  'pay_function',
  'pay_basis',
  'hourly_rate',
  'piece_rate',
  'scheduled_hours_per_day',
  'tax_resident',
] as const;

export interface TermsRow {
  id: string;
  employee_id: string;
  effective_from: Date | string;
  contract_type: HrEmploymentView['contractType'];
  contract_form: HrEmploymentView['contractForm'];
  term_months: number | null;
  contract_end_on: Date | string | null;
  fixed_term_sequence: number | null;
  probation_role_tier: HrEmploymentView['probationRoleTier'];
  probation_end_on: Date | string | null;
  probation_wage: string | null;
  region: HrEmploymentView['region'];
  base_wage: string;
  pay_function: HrEmploymentView['payFunction'];
  pay_basis: HrEmploymentView['payBasis'];
  hourly_rate: string | null;
  piece_rate: string | null;
  scheduled_hours_per_day: string | null;
  tax_resident: boolean;
}

export const termsView = (r: TermsRow): HrEmploymentView => ({
  id: r.id,
  effectiveFrom: iso(r.effective_from),
  contractType: r.contract_type,
  region: r.region,
  baseWage: r.base_wage,
  payFunction: r.pay_function,
  payBasis: r.pay_basis,
  hourlyRate: r.hourly_rate,
  pieceRate: r.piece_rate,
  scheduledHoursPerDay: r.scheduled_hours_per_day,
  taxResident: r.tax_resident,
  contractForm: r.contract_form,
  termMonths: r.term_months,
  contractEndOn: r.contract_end_on === null ? null : iso(r.contract_end_on),
  fixedTermSequence: r.fixed_term_sequence,
  probationRoleTier: r.probation_role_tier,
  probationEndOn: r.probation_end_on === null ? null : iso(r.probation_end_on),
  probationWage: r.probation_wage,
});

function diffCalendarDays(startIso: string, endIso: string): number {
  const [y1, m1, d1] = startIso.split('-').map(Number) as [number, number, number];
  const [y2, m2, d2] = endIso.split('-').map(Number) as [number, number, number];
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86_400_000);
}

export function maskWorkPermitTail(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length <= 4) return '****';
  return `****${trimmed.slice(-4)}`;
}

export function workPermitAlertsFor(
  employee: { status: string; erased: boolean; isForeign: boolean; workPermitExempt: boolean; workPermitExpiresOn: string | null },
  asOf: string,
  noticeDays = 30,
): HrContractAlert[] {
  if (employee.status !== 'active' || employee.erased || !employee.isForeign || employee.workPermitExempt || employee.workPermitExpiresOn === null) {
    return [];
  }
  const daysRemaining = diffCalendarDays(asOf, employee.workPermitExpiresOn);
  if (daysRemaining < 0) {
    return [
      {
        code: 'work_permit_expired',
        severity: 'error',
        targetDate: employee.workPermitExpiresOn,
        daysRemaining,
        message: 'Giấy phép lao động đã hết hạn; cần gia hạn hoặc rà soát miễn giấy phép lao động',
        cite: 'Labor Code 2019 Art. 151 & 156; Decree 152/2020/ND-CP',
      },
    ];
  }
  if (daysRemaining <= noticeDays) {
    return [
      {
        code: 'work_permit_expiring_soon',
        severity: 'warning',
        targetDate: employee.workPermitExpiresOn,
        daysRemaining,
        message: 'Giấy phép lao động sắp hết hạn trong vòng 30 ngày',
        cite: 'Labor Code 2019 Art. 151 & 156; Decree 152/2020/ND-CP',
      },
    ];
  }
  return [];
}

export function contractStartDateFor(termsDesc: readonly HrEmploymentView[], asOf: string): string | null {
  const inScopeAsc = termsDesc.filter((t) => t.effectiveFrom <= asOf).reverse();
  if (inScopeAsc.length === 0) return null;
  return analyzeContractRenewalHistory(
    inScopeAsc.map((t) => ({
      effectiveFrom: t.effectiveFrom,
      contractType: t.contractType,
      contractForm: t.contractForm,
      termMonths: t.termMonths,
      contractEndOn: t.contractEndOn,
      fixedTermSequence: t.fixedTermSequence,
      probationEndOn: t.probationEndOn,
    })),
  ).activeContractStartDate;
}

export function contractAlertsFor(
  status: 'active' | 'ended',
  current: HrEmploymentView | null,
  asOf: string,
  contractStartDate?: string | null,
): HrContractAlert[] {
  if (status !== 'active' || current === null) return [];
  if (
    current.termMonths === null &&
    current.contractEndOn === null &&
    current.fixedTermSequence === null &&
    current.probationEndOn === null
  ) {
    return [];
  }
  const effectiveStart = contractStartDate ?? current.effectiveFrom;
  try {
    return evaluateContractAlerts(
      {
        contractKind: current.contractType === 'none' ? 'under_one_month' : current.contractType,
        ...(current.contractForm !== null ? { form: current.contractForm } : {}),
        startDate: effectiveStart,
        endDate: current.contractEndOn,
        termMonths: current.termMonths,
        fixedTermSequence: current.fixedTermSequence,
        contractWage: current.baseWage,
        ...(current.probationEndOn !== null
          ? {
              probation: {
                roleTier: current.probationRoleTier ?? 'other',
                startDate: effectiveStart,
                endDate: current.probationEndOn,
                wage: current.probationWage,
              },
            }
          : {}),
      },
      { asOf, noticeDays: 30 },
    ).alerts;
  } catch {
    return [];
  }
}

export function filterResolvedContractAlerts(
  alerts: readonly HrContractAlert[],
  current: Pick<HrEmploymentView, 'effectiveFrom' | 'contractEndOn' | 'probationEndOn'> | null,
  termsDesc: readonly Pick<HrEmploymentView, 'effectiveFrom' | 'contractEndOn' | 'probationEndOn'>[],
): HrContractAlert[] {
  if (!current) return [...alerts];
  const newerRows = termsDesc.filter((t) => t.effectiveFrom > current.effectiveFrom);
  if (newerRows.length === 0) return [...alerts];
  const probationConverted = newerRows.some(
    (t) =>
      t.probationEndOn === null &&
      (current.probationEndOn === null || t.effectiveFrom > current.probationEndOn),
  );
  const contractRenewed = newerRows.some(
    (t) =>
      t.contractEndOn !== current.contractEndOn ||
      (current.contractEndOn !== null && t.effectiveFrom > current.contractEndOn),
  );
  return alerts.filter((a) => {
    if (probationConverted && a.code === 'probation_ending_soon') return false;
    if (contractRenewed && (a.code === 'contract_expiring_soon' || a.code === 'contract_expired')) {
      return false;
    }
    return true;
  });
}

export function matchesEmployeeTodayFocus(
  summary: Pick<HrEmployeeSummary, 'status' | 'current' | 'contractAlerts'>,
  focus: 'probation' | 'expiring',
  today: string = vietnamDay(new Date()),
  termsDesc?: readonly Pick<HrEmploymentView, 'effectiveFrom' | 'contractEndOn' | 'probationEndOn'>[],
): boolean {
  if (summary.status !== 'active' || summary.current === null) return false;
  if (focus === 'probation') {
    if (
      summary.contractAlerts.some(
        (a) =>
          a.code === 'probation_ending_soon' &&
          a.daysRemaining !== null &&
          a.daysRemaining >= 0 &&
          a.daysRemaining <= 30,
      )
    ) {
      return true;
    }
    if (summary.current.probationEndOn !== null && summary.current.probationEndOn < today) {
      const probationConverted =
        termsDesc?.some(
          (t) =>
            t.effectiveFrom > summary.current!.effectiveFrom &&
            t.probationEndOn === null &&
            t.effectiveFrom > summary.current!.probationEndOn!,
        ) ?? false;
      return !probationConverted;
    }
    return false;
  }
  if (summary.current.contractType !== 'fixed_term') return false;
  return summary.contractAlerts.some(
    (a) =>
      (a.code === 'contract_expiring_soon' &&
        a.daysRemaining !== null &&
        a.daysRemaining >= 0 &&
        a.daysRemaining <= 30) ||
      a.code === 'contract_expired',
  );
}

// The terms in force on a day: the newest row that starts on or before it, in a list sorted newest first.
const inForce = (terms: readonly HrEmploymentView[], day: string): HrEmploymentView | null => terms.find((t) => t.effectiveFrom <= day) ?? null;

function recentCompletedMonths(endedOn: string, count: number): string[] {
  const endMonth = endedOn.slice(0, 7);
  let cursor = endedOn === monthEnd(endMonth) ? endMonth : previousMonth(endMonth);
  const months: string[] = [];
  for (let i = 0; i < count; i += 1) {
    months.push(cursor);
    cursor = previousMonth(cursor);
  }
  return months.reverse();
}

function baseWageInForceForMonth(termsAsc: readonly { effective_from: Date | string; base_wage: string }[], month: string): string {
  const matched = termsInForceForMonth(termsAsc, month) ?? termsAsc[0];
  return matched ? matched.base_wage : '0';
}

export const employeeList = defineQuery({
  name: 'hr.payroll.employee.list',
  input: zHrEmployeeList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrEmployeeSummary[]> => {
    const now = new Date();
    const today = vietnamDay(now);
    let focusedEmployeeIds: string[] | null = null;
    if (input.focus !== undefined) {
      const probCutoff = addCalendarDaysIso(today, 30) ?? today;
      const expCutoff = addCalendarDaysIso(today, 30) ?? today;
      const focusFilterSql =
        input.focus === 'probation'
          ? sql<boolean>`
              pe.probation_end_on IS NOT NULL
              AND pe.probation_end_on <= ${probCutoff}::date
              AND NOT EXISTS (
                SELECT 1
                  FROM ludy_hr.payroll_employment fut
                 WHERE fut.org_id = e.org_id
                   AND fut.employee_id = e.id
                   AND fut.effective_from > GREATEST(${today}::date, pe.probation_end_on)
                   AND fut.probation_end_on IS NULL
              )
            `
          : sql<boolean>`
              pe.contract_type = 'fixed_term'
              AND (
                (pe.contract_end_on IS NOT NULL AND pe.contract_end_on <= ${expCutoff}::date)
                OR (
                  pe.contract_end_on IS NULL
                  AND pe.term_months IS NOT NULL
                  AND (pe.effective_from + pg_catalog.make_interval(months => pe.term_months) - interval '1 day')::date <= ${expCutoff}::date
                )
              )
              AND NOT EXISTS (
                SELECT 1
                  FROM ludy_hr.payroll_employment fut
                 WHERE fut.org_id = e.org_id
                   AND fut.employee_id = e.id
                   AND fut.effective_from > pe.effective_from
                   AND (
                     fut.contract_end_on IS DISTINCT FROM pe.contract_end_on
                     OR (pe.contract_end_on IS NOT NULL AND fut.effective_from > pe.contract_end_on)
                   )
              )
            `;
      const focusLimit = input.missing !== undefined || input.onboarding !== undefined ? 10_000 : input.limit;
      const idRes = await sql<{ id: string }>`
        SELECT e.id
          FROM ludy_hr.payroll_employee e
          JOIN LATERAL (
            SELECT pe.effective_from, pe.contract_type, pe.term_months, pe.contract_end_on, pe.probation_end_on
              FROM ludy_hr.payroll_employment pe
             WHERE pe.org_id = e.org_id
               AND pe.employee_id = e.id
               AND pe.effective_from <= ${today}::date
             ORDER BY pe.effective_from DESC, pe.created_at DESC, pe.id DESC
             LIMIT 1
          ) pe ON TRUE
         WHERE e.org_id = ${ctx.orgId}::uuid
           AND e.status = 'active'
           AND e.erased_at IS NULL
           AND ${legalEntityScopeSql('e.legal_entity_id')}
           AND (${input.departmentId ?? null}::uuid IS NULL OR e.department_id = ${input.departmentId ?? null}::uuid)
           AND ${focusFilterSql}
         ORDER BY e.display_name, e.id
         LIMIT ${focusLimit}
      `.execute(ctx.trx);
      focusedEmployeeIds = idRes.rows.map((r) => r.id);
      if (focusedEmployeeIds.length === 0) return [];
    }

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('localization_pack')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const localizationPack: LocalizationPack = tenant?.localization_pack === 'global' ? 'global' : 'vn';

    const needsScan = input.missing !== undefined || input.focus !== undefined;
    const chunkSize = needsScan ? Math.max(input.limit, 250) : input.limit;
    const results: HrEmployeeSummary[] = [];
    let cursor: { displayName: string; id: string } | null = null;

    while (results.length < input.limit) {
      let q = ctx.trx
        .selectFrom('ludy_hr.payroll_employee as e')
        .leftJoin('ludy_hr.department as d', (join) => join.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'))
        .leftJoin('ludy_hr.work_location as wl', (join) => join.onRef('wl.org_id', '=', 'e.org_id').onRef('wl.id', '=', 'e.home_location_id'))
        .select([
          'e.id',
          'e.legal_entity_id',
          'e.display_name',
          'e.department_id',
          'd.name as department_name',
          'e.home_location_id',
          'wl.code as home_location_code',
          'wl.name as home_location_name',
          'e.allow_cross_branch_shifts',
          'e.job_title',
          'e.user_id',
          'e.status',
          'e.ended_on',
          'e.erased_at',
          'e.birth_date',
          'e.phone',
          'e.address',
          'e.emergency_contact',
          'e.bank_code',
          'e.national_id_sealed',
          'e.tax_code_sealed',
          'e.insurance_number_sealed',
          'e.bank_account_sealed',
          'e.is_foreign',
          'e.work_permit_exempt',
          'e.work_permit_expires_on',
          'e.work_permit_number_sealed',
        ])
        .where('e.org_id', '=', ctx.orgId)
        .where(legalEntityScopeSql('e.legal_entity_id'));
      if (focusedEmployeeIds !== null) {
        q = q.where('e.id', 'in', focusedEmployeeIds);
      } else if (input.status !== 'all') {
        q = q.where('e.status', '=', input.status);
      }
      if (input.departmentId !== undefined) q = q.where('e.department_id', '=', input.departmentId);
      if (input.onboarding === 'submitted') {
        q = q.where('e.erased_at', 'is', null).where(
          sql<boolean>`EXISTS (
            SELECT 1
              FROM ludy_hr.preboarding_invite pi
             WHERE pi.org_id = e.org_id
               AND pi.employee_id = e.id
               AND pi.invite_kind = 'employee_self_onboarding'
               AND pi.status = 'submitted'
               AND ${legalEntityScopeSql('pi.legal_entity_id')}
          )`,
        );
      } else if (input.onboarding === 'pending') {
        q = q.where('e.erased_at', 'is', null).where(
          sql<boolean>`EXISTS (
            SELECT 1
              FROM ludy_hr.preboarding_invite pi
             WHERE pi.org_id = e.org_id
               AND pi.employee_id = e.id
               AND pi.invite_kind = 'employee_self_onboarding'
               AND pi.status = 'pending'
               AND pi.expires_at > ${now}
               AND ${legalEntityScopeSql('pi.legal_entity_id')}
          ) AND NOT EXISTS (
            SELECT 1
              FROM ludy_hr.preboarding_invite pi
             WHERE pi.org_id = e.org_id
               AND pi.employee_id = e.id
               AND pi.invite_kind = 'employee_self_onboarding'
               AND pi.status = 'submitted'
               AND ${legalEntityScopeSql('pi.legal_entity_id')}
          )`,
        );
      }
      if (cursor !== null) {
        const { displayName: cursorName, id: cursorId } = cursor;
        q = q.where(
          sql<boolean>`(e.display_name > ${cursorName} OR (e.display_name = ${cursorName} AND e.id > ${cursorId}::uuid))`,
        );
      }

      const employees = await q.orderBy('e.display_name').orderBy('e.id').limit(chunkSize).execute();
      if (employees.length === 0) break;

      const employeeIds = employees.map((e) => e.id);
      const terms = await ctx.trx
        .selectFrom('ludy_hr.payroll_employment')
        .select(TERMS_SELECT_COLUMNS)
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', 'in', employeeIds)
        .orderBy('effective_from', 'desc')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .execute();
      const validDocs = await ctx.trx
        .selectFrom('ludy_hr.employee_document')
        .select(['employee_id', 'document_kind'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', 'in', employeeIds)
        .where('erased_at', 'is', null)
        .where('status', '=', 'valid')
        .where((eb) => eb.or([eb('expires_on', 'is', null), eb('expires_on', '>=', today)]))
        .execute();
      const latestInvitesRes = await sql<{ employee_id: string; id: string; status: HrSelfOnboardingStatus }>`
        SELECT DISTINCT ON (employee_id) employee_id, id, status
          FROM ludy_hr.preboarding_invite
         WHERE org_id = ${ctx.orgId}::uuid
           AND ${legalEntityScopeSql('legal_entity_id')}
           AND employee_id = ANY(${employeeIds}::uuid[])
           AND invite_kind = 'employee_self_onboarding'
           AND (status <> 'pending' OR expires_at > ${now})
         ORDER BY employee_id,
                  CASE status WHEN 'submitted' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
                  created_at DESC,
                  id DESC
      `.execute(ctx.trx);
      const profiles = await memberProfiles(
        ctx.trx,
        employees.map((e) => e.user_id).filter((id): id is string => id !== null),
      );
      const byEmployee = new Map<string, HrEmploymentView[]>();
      for (const t of terms) byEmployee.set(t.employee_id, [...(byEmployee.get(t.employee_id) ?? []), termsView(t as TermsRow)]);
      const validDocKindsByEmployee = new Map<string, Set<HrEmployeeDocumentKind>>();
      for (const doc of validDocs) {
        let set = validDocKindsByEmployee.get(doc.employee_id);
        if (!set) {
          set = new Set<HrEmployeeDocumentKind>();
          validDocKindsByEmployee.set(doc.employee_id, set);
        }
        set.add(doc.document_kind as HrEmployeeDocumentKind);
      }
      const latestInviteByEmployee = new Map<string, { id: string; status: HrSelfOnboardingStatus }>();
      for (const inv of latestInvitesRes.rows) {
        latestInviteByEmployee.set(inv.employee_id, { id: inv.id, status: inv.status });
      }

      for (const e of employees) {
        const empTermsDesc = byEmployee.get(e.id) ?? [];
        const current = inForce(empTermsDesc, today);
        const startDate = contractStartDateFor(empTermsDesc, today);
        const erased = e.erased_at !== null;
        const linkedMemberName = memberLabel(!erased && e.user_id ? profiles.get(e.user_id) : undefined);
        const isForeign = erased ? false : e.is_foreign;
        const workPermitExempt = erased ? false : e.work_permit_exempt;
        const workPermitExpiresOn = erased || e.work_permit_expires_on === null ? null : iso(e.work_permit_expires_on);
        const rawContractAlerts = contractAlertsFor(e.status, current, today, startDate);
        const completeness = evaluateEmployeeCompleteness({
          localizationPack,
          erased,
          contractType: current?.contractType ?? null,
          hasNationalId: e.national_id_sealed !== null,
          hasTaxCode: e.tax_code_sealed !== null,
          hasInsuranceNumber: e.insurance_number_sealed !== null,
          hasBankCode: e.bank_code !== null && e.bank_code.trim().length > 0,
          hasBankAccount: e.bank_account_sealed !== null,
          hasBirthDate: e.birth_date !== null,
          hasPhone: e.phone !== null && e.phone.trim().length > 0,
          hasAddress: e.address !== null && e.address.trim().length > 0,
          hasEmergencyContact: e.emergency_contact !== null && e.emergency_contact.trim().length > 0,
          validDocumentKinds: validDocKindsByEmployee.get(e.id) ?? new Set<HrEmployeeDocumentKind>(),
        });
        const latestInvite = erased ? undefined : latestInviteByEmployee.get(e.id);
        const row: HrEmployeeSummary = {
          id: e.id,
          legalEntityId: e.legal_entity_id,
          displayName: e.display_name,
          departmentId: erased ? null : e.department_id,
          departmentName: erased ? null : (e.department_name ?? null),
          homeLocationId: erased ? null : e.home_location_id,
          homeLocationCode: erased ? null : (e.home_location_code ?? null),
          homeLocationName: erased ? null : (e.home_location_name ?? null),
          allowCrossBranchShifts: e.allow_cross_branch_shifts,
          jobTitle: erased ? null : e.job_title,
          linkedUserId: erased ? null : e.user_id,
          linkedMemberName,
          status: e.status,
          endedOn: e.ended_on === null ? null : iso(e.ended_on),
          isForeign,
          workPermitExempt,
          workPermitExpiresOn,
          hasWorkPermitNumber: e.work_permit_number_sealed !== null,
          current,
          hasIdentityNumber: e.national_id_sealed !== null,
          hasAccountNumber: e.bank_account_sealed !== null,
          completenessDone: completeness.completenessDone,
          completenessTotal: completeness.completenessTotal,
          payrollBlockingMissing: completeness.payrollBlockingMissing,
          profileDocsMissing: completeness.profileDocsMissing,
          latestSelfOnboardingStatus: latestInvite?.status ?? null,
          latestSelfOnboardingInviteId: latestInvite?.id ?? null,
          contractAlerts: [
            ...filterResolvedContractAlerts(rawContractAlerts, current, empTermsDesc),
            ...workPermitAlertsFor({ status: e.status, erased, isForeign, workPermitExempt, workPermitExpiresOn }, today),
          ],
        };
        if (input.focus !== undefined && !matchesEmployeeTodayFocus(row, input.focus, today, byEmployee.get(row.id))) {
          continue;
        }
        if (
          input.missing !== undefined &&
          !matchesEmployeeCompletenessFilter(
            completeness,
            row.latestSelfOnboardingStatus ?? null,
            { missing: input.missing, onboarding: input.onboarding },
          )
        ) {
          continue;
        }
        results.push(row);
        if (results.length >= input.limit) break;
      }

      if (!needsScan || employees.length < chunkSize) break;
      const last = employees[employees.length - 1];
      if (!last) break;
      cursor = { displayName: last.display_name, id: last.id };
    }

    return results;
  },
});

export const employeeGet = defineQuery({
  name: 'hr.payroll.employee.get',
  input: zHrEmployeeRef,
  access: MANAGERS,
  sensitive: true,
  target: (input: { employeeId: string }) => ({ type: 'hr.payroll_employee', id: input.employeeId }),
  handler: async (ctx, input): Promise<HrEmployee> => {
    const e = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .leftJoin('ludy_hr.department as d', (join) => join.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'))
      .leftJoin('ludy_hr.work_location as wl', (join) => join.onRef('wl.org_id', '=', 'e.org_id').onRef('wl.id', '=', 'e.home_location_id'))
      .select([
        'e.id',
        'e.legal_entity_id',
        'e.display_name',
        'e.department_id',
        'd.name as department_name',
        'e.home_location_id',
        'wl.code as home_location_code',
        'wl.name as home_location_name',
        'e.allow_cross_branch_shifts',
        'e.job_title',
        'e.user_id',
        'e.address',
        'e.phone',
        'e.emergency_contact',
        'e.status',
        'e.ended_on',
        'e.erased_at',
        'e.national_id_sealed',
        'e.bank_account_sealed',
        'e.bank_code',
        'e.birth_date',
        'e.tax_code_sealed',
        'e.insurance_number_sealed',
        'e.is_foreign',
        'e.work_permit_exempt',
        'e.work_permit_expires_on',
        'e.work_permit_number_sealed',
        'e.finalization_authorized_years',
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.id', '=', input.employeeId)
      .executeTakeFirst();
    if (!e) throw notFound();
    const terms = (
      await ctx.trx
        .selectFrom('ludy_hr.payroll_employment')
        .select(TERMS_SELECT_COLUMNS)
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', input.employeeId)
        .orderBy('effective_from', 'desc')
        .execute()
    ).map((t) => termsView(t as TermsRow));
    let erased = e.erased_at !== null;
    const dependents: HrDependentView[] = (
      await ctx.trx
        .selectFrom('ludy_hr.payroll_dependent')
        .select(['id', 'display_name', 'relation', 'birth_date', 'registered_on', 'ended_on', 'national_id_sealed', 'tax_code_sealed'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', input.employeeId)
        .orderBy('registered_on')
        .orderBy('id')
        .execute()
    ).map((d) => ({
      id: d.id,
      displayName: d.display_name,
      relation: d.relation as HrDependentView['relation'],
      birthDate: !erased && d.birth_date !== null ? iso(d.birth_date) : null,
      registeredOn: iso(d.registered_on),
      endedOn: d.ended_on === null ? null : iso(d.ended_on),
      hasIdentityNumber: !erased && d.national_id_sealed !== null,
      hasTaxCode: !erased && d.tax_code_sealed !== null,
    }));
    let identityNumber: string | null = null;
    let accountNumber: string | null = null;
    let taxCode: string | null = null;
    let insuranceNumber: string | null = null;
    let workPermitNumber: string | null = null;
    if (!erased) {
      // The sealed values opened, here and only here, for this one employee: the audit row of this read is already committed.
      const subject = subjectOf(e.id);
      const items: { sealed: string; place: string; ref: string }[] = [];
      if (e.national_id_sealed !== null) items.push({ sealed: e.national_id_sealed, place: IDENTITY_PLACE, ref: subject });
      if (e.bank_account_sealed !== null) items.push({ sealed: e.bank_account_sealed, place: ACCOUNT_PLACE, ref: subject });
      if (e.tax_code_sealed !== null) items.push({ sealed: e.tax_code_sealed, place: TAX_CODE_PLACE, ref: subject });
      if (e.insurance_number_sealed !== null) items.push({ sealed: e.insurance_number_sealed, place: INSURANCE_PLACE, ref: subject });
      if (e.work_permit_number_sealed !== null) items.push({ sealed: e.work_permit_number_sealed, place: WORK_PERMIT_PLACE, ref: subject });
      const opened = items.length === 0 ? [] : await ctx.openMany(items);
      let next = 0;
      const take = (present: boolean): string | null => {
        if (!present) return null;
        const value = opened[next++];
        if (typeof value === 'string') return value;
        erased = true;
        return null;
      };
      identityNumber = take(e.national_id_sealed !== null);
      accountNumber = take(e.bank_account_sealed !== null);
      taxCode = take(e.tax_code_sealed !== null);
      insuranceNumber = take(e.insurance_number_sealed !== null);
      workPermitNumber = maskWorkPermitTail(take(e.work_permit_number_sealed !== null));
    }
    const today = vietnamDay(new Date());
    const current = inForce(terms, today);
    const startDate = contractStartDateFor(terms, today);
    const linkedProfile = !erased && e.user_id ? (await memberProfiles(ctx.trx, [e.user_id])).get(e.user_id) : undefined;
    const linkedMemberName = memberLabel(linkedProfile);
    const isForeign = erased ? false : e.is_foreign;
    const workPermitExempt = erased ? false : e.work_permit_exempt;
    const workPermitExpiresOn = erased || e.work_permit_expires_on === null ? null : iso(e.work_permit_expires_on);
    return {
      id: e.id,
      legalEntityId: e.legal_entity_id,
      displayName: e.display_name,
      departmentId: erased ? null : e.department_id,
      departmentName: erased ? null : (e.department_name ?? null),
      homeLocationId: erased ? null : e.home_location_id,
      homeLocationCode: erased ? null : (e.home_location_code ?? null),
      homeLocationName: erased ? null : (e.home_location_name ?? null),
      allowCrossBranchShifts: e.allow_cross_branch_shifts,
      jobTitle: erased ? null : e.job_title,
      linkedUserId: erased ? null : e.user_id,
      linkedMemberName,
      status: e.status,
      endedOn: e.ended_on === null ? null : iso(e.ended_on),
      isForeign,
      workPermitExempt,
      workPermitExpiresOn,
      hasWorkPermitNumber: e.work_permit_number_sealed !== null,
      current,
      hasIdentityNumber: e.national_id_sealed !== null,
      hasAccountNumber: e.bank_account_sealed !== null,
      contractAlerts: [
        ...filterResolvedContractAlerts(contractAlertsFor(e.status, current, today, startDate), current, terms),
        ...workPermitAlertsFor({ status: e.status, erased, isForeign, workPermitExempt, workPermitExpiresOn }, today),
      ],
      address: e.address,
      phone: erased ? null : e.phone,
      emergencyContact: erased ? null : e.emergency_contact,
      identityNumber,
      accountNumber,
      workPermitNumber,
      bankCode: erased ? null : e.bank_code,
      birthDate: e.erased_at === null && e.birth_date !== null ? iso(e.birth_date) : null,
      taxCode,
      insuranceNumber,
      finalizationAuthorizedYears: [...e.finalization_authorized_years],
      erased,
      employments: terms,
      dependents,
    };
  },
});

interface EmployeeTerminationBasisInput {
  employeeId: string;
  endedOn?: string | undefined;
  totalWorkedMonths?: number | undefined;
  unemploymentInsuredMonths?: number | undefined;
  priorSettledMonths?: number | undefined;
}

interface EmployeeTerminationBasis {
  employeeId: string;
  status: 'active' | 'ended';
  hireDate: string;
  endedOn: string;
  totalWorkedMonths: number;
  unemploymentInsuredMonths: number;
  priorSettledMonths: number;
  sixMonthWages: string[];
}

async function loadEmployeeTerminationBasis(
  ctx: QueryContext,
  input: EmployeeTerminationBasisInput,
): Promise<EmployeeTerminationBasis> {
  const e = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'legal_entity_id', 'status', 'ended_on', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', input.employeeId)
    .executeTakeFirst();
  if (!e) throw notFound();
  if (e.erased_at !== null) throw erasedError();
  const termsAsc = await ctx.trx
    .selectFrom('ludy_hr.payroll_employment')
    .select(['effective_from', 'base_wage'])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', '=', e.id)
    .orderBy('effective_from', 'asc')
    .execute();
  const first = termsAsc[0];
  if (!first) throw notFound();
  const hireDate = iso(first.effective_from);
  const today = vietnamDay(new Date());
  const effectiveEndedOn =
    input.endedOn !== undefined
      ? input.endedOn
      : e.ended_on !== null
        ? iso(e.ended_on)
        : today < hireDate
          ? hireDate
          : today;
  if (effectiveEndedOn < hireDate) {
    throw new DomainError('HR_END_BEFORE_START', 422, 'Ngày nghỉ việc không thể trước ngày bắt đầu làm việc');
  }
  const totalWorkedMonths = input.totalWorkedMonths ?? countCompletedCalendarMonths(hireDate, effectiveEndedOn);
  const unemploymentInsuredMonths = input.unemploymentInsuredMonths ?? 0;
  const priorSettledMonths = input.priorSettledMonths ?? 0;

  const wageMonthsCount = totalWorkedMonths >= 6 ? 6 : Math.max(1, totalWorkedMonths);
  const months = recentCompletedMonths(effectiveEndedOn, wageMonthsCount);
  const payLines = await ctx.trx
    .selectFrom('ludy_hr.payroll_line as l')
    .innerJoin('ludy_hr.payroll_run as r', (join) => join.onRef('r.org_id', '=', 'l.org_id').onRef('r.id', '=', 'l.run_id'))
    .select(['r.month', 'l.inputs'])
    .where('l.org_id', '=', ctx.orgId)
    .where('r.legal_entity_id', '=', e.legal_entity_id)
    .where('l.employee_id', '=', e.id)
    .where('l.kind', '=', 'pay')
    .where('r.status', '!=', 'draft')
    .where('r.month', 'in', months)
    .execute();
  const allowancesByMonth = new Map<string, string>();
  for (const line of payLines) {
    const parsed = zHrPayrollInputs.parse(line.inputs ?? {});
    const named = parsed.allowances.filter((a) => a.namedInContract).map((a) => a.amount);
    allowancesByMonth.set(line.month, toMoney(sum(named)));
  }
  const sixMonthWages = months.map((month) => {
    const baseWage = baseWageInForceForMonth(termsAsc, month);
    const allowanceTotal = allowancesByMonth.get(month) ?? '0';
    return toMoney(money(baseWage).plus(money(allowanceTotal)));
  });

  return {
    employeeId: e.id,
    status: e.status,
    hireDate,
    endedOn: effectiveEndedOn,
    totalWorkedMonths,
    unemploymentInsuredMonths,
    priorSettledMonths,
    sixMonthWages,
  };
}

export const employeeSeverance = defineQuery({
  name: 'hr.payroll.employee.severance',
  input: zHrEmployeeSeveranceAsk,
  access: MANAGERS,
  sensitive: true,
  target: targetOf,
  handler: async (ctx, input): Promise<HrEmployeeSeveranceResult> => {
    const basis = await loadEmployeeTerminationBasis(ctx, input);
    const terminationReason = input.terminationReason ?? 'contract_expired';
    const calc = calculateSeveranceAllowance({
      totalWorkedMonths: basis.totalWorkedMonths,
      unemploymentInsuredMonths: basis.unemploymentInsuredMonths,
      priorSettledMonths: basis.priorSettledMonths,
      sixMonthWages: basis.sixMonthWages,
      terminationReason,
      ...(input.paidAmount !== undefined ? { paidAmount: input.paidAmount } : {}),
    });
    return {
      ...basis,
      terminationReason,
      qualifyingMonths: calc.qualifyingMonths,
      qualifyingYears: calc.qualifyingYears,
      averageWage: calc.averageWage,
      eligible: calc.eligible,
      reason: calc.reason,
      amount: calc.amount,
      paidAmount: calc.paidAmount,
      pitExemptAmount: calc.pitExemptAmount,
      taxableExcess: calc.taxableExcess,
      rulesUsed: [...calc.rulesUsed],
    };
  },
});

export const employeeJobLoss = defineQuery({
  name: 'hr.payroll.employee.job_loss',
  input: zHrEmployeeJobLossAsk,
  access: MANAGERS,
  sensitive: true,
  target: targetOf,
  auditDetail: (input) => ({
    termination_reason: input.terminationReason ?? 'organizational_restructuring',
  }),
  handler: async (ctx, input): Promise<HrEmployeeJobLossResult> => {
    const basis = await loadEmployeeTerminationBasis(ctx, input);
    const terminationReason = input.terminationReason ?? 'organizational_restructuring';
    const calc = calculateJobLossAllowance({
      totalWorkedMonths: basis.totalWorkedMonths,
      unemploymentInsuredMonths: basis.unemploymentInsuredMonths,
      priorSettledMonths: basis.priorSettledMonths,
      sixMonthWages: basis.sixMonthWages,
      terminationReason,
      ...(input.paidAmount !== undefined ? { paidAmount: input.paidAmount } : {}),
    });
    return {
      ...basis,
      terminationReason,
      qualifyingMonths: calc.qualifyingMonths,
      qualifyingYears: calc.qualifyingYears,
      averageWage: calc.averageWage,
      eligible: calc.eligible,
      reason: calc.reason,
      amount: calc.amount,
      minimumFloorApplied: calc.minimumFloorApplied,
      paidAmount: calc.paidAmount,
      pitExemptAmount: calc.pitExemptAmount,
      taxableExcess: calc.taxableExcess,
      rulesUsed: [...calc.rulesUsed],
    };
  },
});

export const employeeContractPdf = defineQuery({
  name: 'hr.employee.contract_pdf',
  input: zHrEmployeeContractPdfAsk,
  access: MANAGERS,
  sensitive: true,
  target: targetOf,
  handler: async (ctx, input): Promise<HrEmployeeContractPdf> => {
    const e = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .leftJoin('ludy_hr.department as d', (join) => join.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'))
      .select([
        'e.id',
        'e.legal_entity_id',
        'e.user_id',
        'e.display_name',
        'e.department_id',
        'd.name as department_name',
        'e.job_title',
        'e.address',
        'e.birth_date',
        'e.erased_at',
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.id', '=', input.employeeId)
      .executeTakeFirst();
    if (!e) throw notFound();
    if (e.erased_at !== null) throw erasedError();
    await assertLegalEntityAllowed(ctx, e.legal_entity_id);

    const termRow = await ctx.trx
      .selectFrom('ludy_hr.payroll_employment')
      .select(TERMS_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', e.id)
      .where('id', '=', input.termsId)
      .executeTakeFirst();
    if (!termRow) throw notFound();

    const [entity, tenant, hiredCandidate, profiles] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['name', 'tax_code'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', e.legal_entity_id)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'tax_code', 'address'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_hr.candidate')
        .select(['email'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', e.legal_entity_id)
        .where('hired_employee_id', '=', e.id)
        .where('erased_at', 'is', null)
        .orderBy('updated_at', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst(),
      e.user_id !== null ? memberProfiles(ctx.trx, [e.user_id]) : Promise.resolve(new Map()),
    ]);

    const term = termsView(termRow as TermsRow);
    const contractNumber = defaultContractNumber(term.effectiveFrom, term.id);
    const employerName = entity?.name ?? tenant?.name ?? '';
    const employerTaxCode = entity?.tax_code ?? tenant?.tax_code ?? null;
    const employerAddress = tenant?.address ?? null;
    const linkedEmail = e.user_id !== null ? (profiles.get(e.user_id)?.email ?? null) : null;

    const pdfBytes = renderLaborContractPdf({
      employer: {
        name: employerName,
        taxCode: employerTaxCode,
        address: employerAddress,
      },
      employee: {
        id: e.id,
        code: defaultEmployeeCode(e.id),
        displayName: e.display_name,
        birthDate: e.birth_date === null ? null : iso(e.birth_date),
        address: e.address,
        jobTitle: e.job_title,
        departmentName: e.department_name ?? null,
        workplace: employerAddress,
      },
      terms: {
        id: term.id,
        contractNumber,
        contractType: term.contractType,
        contractForm: term.contractForm,
        termMonths: term.termMonths,
        effectiveFrom: term.effectiveFrom,
        contractEndOn: term.contractEndOn,
        fixedTermSequence: term.fixedTermSequence,
        probationRoleTier: term.probationRoleTier,
        probationEndOn: term.probationEndOn,
        probationWage: term.probationWage,
        baseWage: term.baseWage,
        payBasis: term.payBasis,
        hourlyRate: term.hourlyRate,
        pieceRate: term.pieceRate,
        scheduledHoursPerDay: term.scheduledHoursPerDay,
        region: term.region,
        payFunction: term.payFunction,
        employeeInsurable: term.contractType !== 'none',
        taxResident: term.taxResident,
        flatTax: isFlatTaxContract(term),
      },
      includeSignTags: input.includeSignTags === true,
    });

    return {
      filename: contractFilename(e.display_name, term.effectiveFrom),
      contentType: 'application/pdf',
      pdfBase64: Buffer.from(pdfBytes).toString('base64'),
      title: contractTitle(e.display_name, term.effectiveFrom),
      contractNumber,
      employeeName: e.display_name,
      employeeEmail: hiredCandidate?.email ?? linkedEmail,
    };
  },
});

export const employeeLinkSummary = defineQuery({
  name: 'hr.payroll.employee.link_summary',
  input: zHrEmployeeLinkSummaryInput,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx): Promise<HrEmployeeLinkSummary> => {
    const { rows } = await sql<{ total_count: number; linked_user_ids: string[] }>`
      SELECT
        count(*)::int AS total_count,
        COALESCE(array_agg(user_id) FILTER (WHERE user_id IS NOT NULL), ARRAY[]::uuid[])::text[] AS linked_user_ids
      FROM ludy_hr.payroll_employee
      WHERE org_id = ${ctx.orgId}
        AND ${legalEntityScopeSql('legal_entity_id')}
    `.execute(ctx.trx);
    const row = rows[0];
    return {
      totalCount: row?.total_count ?? 0,
      linkedUserIds: row?.linked_user_ids ?? [],
    };
  },
});

export const hrEmployeeCommands = [employeeAdd, employeeEdit, employeeLinkMember, employeeFinalizationSet, employmentAdd, employeeEnd, dependentAdd, dependentEnd, employeeErase];
export const hrEmployeeQueries = [employeeList, employeeLinkSummary, employeeGet, employeeSeverance, employeeJobLoss, employeeContractPdf];
