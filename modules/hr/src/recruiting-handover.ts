// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 22 (S22-2, #8390):
// 1-click Offer & Pre-boarding handover into Employee & Contract:
// - `hr.recruiting.candidate.hire_preview` sensitive query returning accepted/active offer terms
//   (with Labor Code 2019 Art. 25 `<= 60`-day probation cap suggestion) and masked pre-boarding readiness.
// - Deterministic helpers for `hr.recruiting.candidate.hire` preserving `payroll_employee.id === preboarding_invite.id`
//   so SubjectVault `'employee:' || id` ciphertexts unseal without re-encryption, and reusing existing
//   approved pre-boarding employees without creating duplicates.
import { sql } from 'kysely';
import {
  HR_RELATIONS,
  isGlobalPack,
  zHrCandidateHirePreviewAsk,
  type HrCandidateHirePreviewResult,
  type HrContractType,
  type HrHirePreviewOffer,
  type HrHirePreviewPreboarding,
  type HrJobOfferStatus,
  type HrPreboardingInviteStatus,
  type HrPreboardingRequestableField,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  addCalendarDaysIso,
  computeStatutoryProbationEndOn,
  money,
  type ProbationRoleTier,
} from '@ludy/l10n-vn';
import {
  ACCOUNT_PLACE,
  IDENTITY_PLACE,
  INSURANCE_PLACE,
  MANAGERS,
  TAX_CODE_PLACE,
  assertLegalEntityAllowed,
  requireKnownBankForOrg,
  subjectOf,
  userOf,
} from './employees.ts';
import { isoDate } from './payroll-dates.ts';
import {
  parseRequestedFieldsJson,
  resolveEffectiveBankCode,
  syncVnPreboardingDependents,
} from './preboarding.ts';

const isoDateNullable = (value: Date | string | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10);
};

const formatDecimalWage = (raw: string): string => {
  const parsed = money(raw);
  return parsed.isInteger() ? parsed.toFixed(0) : parsed.toFixed(2);
};

const formatDecimalWageNullable = (raw: string | null | undefined): string | null =>
  raw === null || raw === undefined ? null : formatDecimalWage(raw);

const candidateNotFound = () =>
  new DomainError('HR_CANDIDATE_NOT_FOUND', 404, 'Không tìm thấy ứng viên này');
const candidateErased = () =>
  new DomainError('HR_CANDIDATE_ERASED', 409, 'Hồ sơ ứng viên này đã được xóa theo yêu cầu');

function countValidDependents(raw: unknown): number {
  if (!Array.isArray(raw)) return 0;
  let count = 0;
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const fullName = typeof rec.fullName === 'string' ? rec.fullName.trim() : '';
    const relationship =
      typeof rec.relationship === 'string' && (HR_RELATIONS as readonly string[]).includes(rec.relationship);
    if (fullName && relationship) count += 1;
  }
  return count;
}

const PROBATION_DAYS_PER_MONTH = 30;

export interface SuggestedProbationResult {
  suggestedProbationEndOn: string | null;
  probationCapApplied: boolean;
}

/**
 * Computes inclusive probation end date and whether Vietnam Labor Code 2019 Art. 25 cap was applied.
 * On Global (`localization_pack === 'global'`) orgs, the VN statutory cap is suppressed (`probationMonths * 30`
 * inclusive calendar days, `probationCapApplied: false`). On Vietnam (`vn`) orgs, `PROBATION_CAPS[tier].maxDays`
 * is strictly enforced (defaulting to `'college_or_above'`, 60 calendar days).
 */
export function computeProbationSuggestion(
  startOn: string | null | undefined,
  probationMonths: number | null | undefined,
  probationRoleTier: ProbationRoleTier = 'college_or_above',
  options?: { isGlobalPack?: boolean },
): SuggestedProbationResult {
  if (
    !startOn ||
    probationMonths === null ||
    probationMonths === undefined ||
    !Number.isInteger(probationMonths) ||
    probationMonths < 1
  ) {
    return { suggestedProbationEndOn: null, probationCapApplied: false };
  }
  const uncappedEndOn = addCalendarDaysIso(startOn, probationMonths * PROBATION_DAYS_PER_MONTH - 1);
  if (options?.isGlobalPack === true) {
    return { suggestedProbationEndOn: uncappedEndOn, probationCapApplied: false };
  }
  const statutoryEndOn = computeStatutoryProbationEndOn(startOn, probationMonths, probationRoleTier);
  const probationCapApplied =
    statutoryEndOn !== null && uncappedEndOn !== null && statutoryEndOn < uncappedEndOn;
  return { suggestedProbationEndOn: statutoryEndOn, probationCapApplied };
}

/**
 * Computes inclusive probation end date: capped strictly by `PROBATION_CAPS[tier].maxDays` on Vietnam (`vn`) orgs
 * (Labor Code 2019 Art. 25, defaulting to `'college_or_above'` 60 calendar days), and uncapped on Global orgs.
 */
export function computeSuggestedProbationEndOn(
  startOn: string | null | undefined,
  probationMonths: number | null | undefined,
  probationRoleTier: ProbationRoleTier = 'college_or_above',
  options?: { isGlobalPack?: boolean },
): string | null {
  return computeProbationSuggestion(startOn, probationMonths, probationRoleTier, options).suggestedProbationEndOn;
}

export interface HandoverOfferRow {
  id: string;
  status: HrJobOfferStatus;
  job_title: string;
  department_name: string | null;
  contract_type: HrContractType;
  offered_base_wage: string;
  probation_wage: string | null;
  allowances_wage: string;
  probation_months: number | null;
  start_on: string;
}

export async function loadHandoverOffer(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  params: { legalEntityId: string; candidateId: string },
): Promise<HandoverOfferRow | null> {
  const row = await ctx.trx
    .selectFrom('ludy_hr.job_offer')
    .select([
      'id',
      'status',
      'job_title',
      'department_name',
      'contract_type',
      'offered_base_wage',
      'probation_wage',
      'allowances_wage',
      'probation_months',
      'start_on',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', params.legalEntityId)
    .where('candidate_id', '=', params.candidateId)
    .where('status', 'in', ['accepted', 'sent', 'approved'])
    .orderBy(sql`CASE WHEN status = 'accepted' THEN 0 WHEN status = 'sent' THEN 1 ELSE 2 END`, 'asc')
    .orderBy(sql`COALESCE(decided_at, sent_at, approved_at, created_at)`, 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();

  if (!row) return null;
  return {
    id: row.id,
    status: row.status as HrJobOfferStatus,
    job_title: row.job_title,
    department_name: row.department_name,
    contract_type: row.contract_type as HrContractType,
    offered_base_wage: formatDecimalWage(row.offered_base_wage),
    probation_wage: formatDecimalWageNullable(row.probation_wage),
    allowances_wage: formatDecimalWage(row.allowances_wage),
    probation_months: row.probation_months,
    start_on: isoDate(row.start_on),
  };
}

export async function loadActiveDepartmentIdByName(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  params: { legalEntityId: string; departmentName: string | null },
): Promise<string | null> {
  const trimmed = params.departmentName?.trim();
  if (!trimmed) return null;
  const dept = await ctx.trx
    .selectFrom('ludy_hr.department')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', params.legalEntityId)
    .where('archived_at', 'is', null)
    .where(sql<boolean>`pg_catalog.lower(pg_catalog.btrim(name)) = pg_catalog.lower(${trimmed})`)
    .orderBy('id', 'asc')
    .limit(1)
    .executeTakeFirst();
  return dept?.id ?? null;
}

export interface LockedHandoverPreboardingInvite {
  id: string;
  status: 'submitted' | 'approved';
  employee_id: string | null;
  hasOwnEmployeeLink: boolean;
  expected_start_date: string | null;
  display_name: string | null;
  phone: string | null;
  address: string | null;
  emergency_contact: string | null;
  birth_date: string | null;
  bank_code: string | null;
  bank_name: string | null;
  bank_routing_code: string | null;
  dependents_json: unknown;
  requested_fields: HrPreboardingRequestableField[] | null;
  staging_subject_ref: string | null;
  national_id_sealed: string | null;
  tax_code_sealed: string | null;
  insurance_number_sealed: string | null;
  bank_account_sealed: string | null;
  hasSealedPii: boolean;
}

export async function lockHandoverPreboardingInvite(
  ctx: CommandContext,
  params: { legalEntityId: string; candidateId: string },
): Promise<LockedHandoverPreboardingInvite | null> {
  const row = await ctx.trx
    .selectFrom('ludy_hr.preboarding_invite')
    .select([
      'id',
      'status',
      'employee_id',
      'expected_start_date',
      'display_name',
      'phone',
      'address',
      'emergency_contact',
      'birth_date',
      'bank_code',
      'bank_name',
      'bank_routing_code',
      'dependents_json',
      'requested_fields',
      'staging_subject_ref',
      'national_id_sealed',
      'tax_code_sealed',
      'insurance_number_sealed',
      'bank_account_sealed',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', params.legalEntityId)
    .where('candidate_id', '=', params.candidateId)
    .where('status', 'in', ['submitted', 'approved'])
    .where('pdpl_consent_at', 'is not', null)
    .orderBy(sql`CASE WHEN status = 'approved' AND employee_id IS NOT NULL THEN 0 WHEN status = 'submitted' THEN 1 ELSE 2 END`, 'asc')
    .orderBy(sql`COALESCE(submitted_at, reviewed_at, created_at)`, 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .forUpdate()
    .executeTakeFirst();

  if (!row) return null;

  let linkedEmployeeId = row.employee_id;
  if (linkedEmployeeId === null) {
    const siblingApproved = await ctx.trx
      .selectFrom('ludy_hr.preboarding_invite')
      .select('employee_id')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', params.legalEntityId)
      .where('candidate_id', '=', params.candidateId)
      .where('status', '=', 'approved')
      .where('employee_id', 'is not', null)
      .orderBy('reviewed_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    linkedEmployeeId = siblingApproved?.employee_id ?? null;
  }

  return {
    id: row.id,
    status: row.status as 'submitted' | 'approved',
    employee_id: linkedEmployeeId,
    hasOwnEmployeeLink: row.employee_id !== null,
    expected_start_date: isoDateNullable(row.expected_start_date),
    display_name: row.display_name,
    phone: row.phone,
    address: row.address,
    emergency_contact: row.emergency_contact,
    birth_date: isoDateNullable(row.birth_date),
    bank_code: row.bank_code,
    bank_name: row.bank_name,
    bank_routing_code: row.bank_routing_code,
    dependents_json: row.dependents_json,
    requested_fields: parseRequestedFieldsJson(row.requested_fields),
    staging_subject_ref: row.staging_subject_ref,
    national_id_sealed: row.national_id_sealed,
    tax_code_sealed: row.tax_code_sealed,
    insurance_number_sealed: row.insurance_number_sealed,
    bank_account_sealed: row.bank_account_sealed,
    hasSealedPii: Boolean(
      row.national_id_sealed !== null ||
        row.tax_code_sealed !== null ||
        row.insurance_number_sealed !== null ||
        row.bank_account_sealed !== null,
    ),
  };
}

export async function syncPreboardingEmployeeForHire(
  ctx: CommandContext,
  params: {
    invite: LockedHandoverPreboardingInvite;
    legalEntityId: string;
    departmentId: string | null;
    hasExplicitDepartmentId: boolean;
    jobTitle: string | null;
    hasExplicitJobTitle: boolean;
    candidateDisplayName: string;
    candidatePhone: string | null;
    effectiveFrom: string;
    userId: string;
  },
): Promise<{
  employeeId: string;
  reusedExistingEmployee: boolean;
  dependentsCreated: number;
}> {
  const { invite } = params;
  const requestedSet =
    invite.requested_fields && invite.requested_fields.length > 0
      ? new Set<HrPreboardingRequestableField>(invite.requested_fields)
      : null;
  const fieldAllowed = (field: HrPreboardingRequestableField): boolean =>
    requestedSet === null || requestedSet.has(field);

  const resolvedBankCode = fieldAllowed('bankPayout')
    ? resolveEffectiveBankCode(invite.bank_code, invite.bank_routing_code)
    : null;
  await requireKnownBankForOrg(ctx, resolvedBankCode);

  const stagingRef = invite.staging_subject_ref;
  let employeeId = invite.employee_id;
  let reusedExistingEmployee = false;

  if (employeeId !== null) {
    const emp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select([
        'id',
        'status',
        'erased_at',
        'department_id',
        'job_title',
        'address',
        'phone',
        'emergency_contact',
        'birth_date',
        'bank_code',
        'national_id_sealed',
        'tax_code_sealed',
        'insurance_number_sealed',
        'bank_account_sealed',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', employeeId)
      .forUpdate()
      .executeTakeFirst();

    if (!emp) {
      throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy hồ sơ nhân viên liên kết');
    }
    if (emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa theo yêu cầu, không sửa được nữa');
    }
    if (emp.status !== 'active') {
      throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Nhân viên này đã nghỉ việc');
    }

    let nationalIdSealed = fieldAllowed('nationalId') ? invite.national_id_sealed : null;
    let taxCodeSealed = fieldAllowed('taxCode') ? invite.tax_code_sealed : null;
    let insuranceNumberSealed = fieldAllowed('insuranceNumber') ? invite.insurance_number_sealed : null;
    let bankAccountSealed = fieldAllowed('bankPayout') ? invite.bank_account_sealed : null;

    if (stagingRef !== null) {
      const resealItems: { field: 'nationalId' | 'taxCode' | 'insuranceNumber' | 'bankAccount'; sealed: string; place: string }[] = [];
      if (emp.national_id_sealed === null && nationalIdSealed !== null) {
        resealItems.push({ field: 'nationalId', sealed: nationalIdSealed, place: IDENTITY_PLACE });
      }
      if (emp.tax_code_sealed === null && taxCodeSealed !== null) {
        resealItems.push({ field: 'taxCode', sealed: taxCodeSealed, place: TAX_CODE_PLACE });
      }
      if (emp.insurance_number_sealed === null && insuranceNumberSealed !== null) {
        resealItems.push({ field: 'insuranceNumber', sealed: insuranceNumberSealed, place: INSURANCE_PLACE });
      }
      if (emp.bank_account_sealed === null && bankAccountSealed !== null) {
        resealItems.push({ field: 'bankAccount', sealed: bankAccountSealed, place: ACCOUNT_PLACE });
      }
      if (resealItems.length > 0) {
        const resealed = await ctx.resealSubject(
          stagingRef,
          subjectOf(employeeId),
          resealItems.map(({ sealed, place }) => ({ sealed, place })),
        );
        resealItems.forEach((item, idx) => {
          const val = resealed[idx] ?? null;
          if (item.field === 'nationalId') nationalIdSealed = val;
          else if (item.field === 'taxCode') taxCodeSealed = val;
          else if (item.field === 'insuranceNumber') insuranceNumberSealed = val;
          else if (item.field === 'bankAccount') bankAccountSealed = val;
        });
      }
    }

    const patch: {
      department_id?: string | null;
      job_title?: string | null;
      address?: string | null;
      phone?: string | null;
      emergency_contact?: string | null;
      birth_date?: string | null;
      bank_code?: string | null;
      national_id_sealed?: string | null;
      tax_code_sealed?: string | null;
      insurance_number_sealed?: string | null;
      bank_account_sealed?: string | null;
      updated_at: Date;
    } = {
      updated_at: ctx.now,
    };

    if (params.hasExplicitDepartmentId || params.departmentId !== null) {
      patch.department_id = params.departmentId;
    }
    if (params.hasExplicitJobTitle || params.jobTitle !== null) {
      patch.job_title = params.jobTitle;
    }
    if (fieldAllowed('address') && emp.address === null && invite.address !== null) patch.address = invite.address;
    const fallbackPhone = (fieldAllowed('phone') ? invite.phone : null) ?? params.candidatePhone;
    if (emp.phone === null && fallbackPhone !== null) patch.phone = fallbackPhone;
    if (fieldAllowed('emergencyContact') && emp.emergency_contact === null && invite.emergency_contact !== null) {
      patch.emergency_contact = invite.emergency_contact;
    }
    if (fieldAllowed('birthDate') && emp.birth_date === null && invite.birth_date !== null) {
      patch.birth_date = invite.birth_date;
    }
    if (emp.national_id_sealed === null && nationalIdSealed !== null) {
      patch.national_id_sealed = nationalIdSealed;
    }
    if (emp.tax_code_sealed === null && taxCodeSealed !== null) {
      patch.tax_code_sealed = taxCodeSealed;
    }
    if (emp.insurance_number_sealed === null && insuranceNumberSealed !== null) {
      patch.insurance_number_sealed = insuranceNumberSealed;
    }
    if (fieldAllowed('bankPayout') && emp.bank_account_sealed === null && bankAccountSealed !== null) {
      patch.bank_account_sealed = bankAccountSealed;
      if (resolvedBankCode !== null) {
        patch.bank_code = resolvedBankCode;
      } else if (invite.bank_name !== null || invite.bank_routing_code !== null) {
        // Avoid pairing a newly submitted Global bank account with an obsolete bank_code.
        patch.bank_code = null;
      }
    }

    await ctx.trx
      .updateTable('ludy_hr.payroll_employee')
      .set(patch)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', employeeId)
      .execute();

    reusedExistingEmployee = true;
  } else {
    // Preserve invite.id as payroll_employee.id so SubjectVault ('employee:' || invite.id) keys unseal without re-encryption.
    employeeId = invite.id;

    let nationalIdSealed = fieldAllowed('nationalId') ? invite.national_id_sealed : null;
    let taxCodeSealed = fieldAllowed('taxCode') ? invite.tax_code_sealed : null;
    let insuranceNumberSealed = fieldAllowed('insuranceNumber') ? invite.insurance_number_sealed : null;
    let bankAccountSealed = fieldAllowed('bankPayout') ? invite.bank_account_sealed : null;

    if (stagingRef !== null) {
      const resealItems: { field: 'nationalId' | 'taxCode' | 'insuranceNumber' | 'bankAccount'; sealed: string; place: string }[] = [];
      if (nationalIdSealed !== null) {
        resealItems.push({ field: 'nationalId', sealed: nationalIdSealed, place: IDENTITY_PLACE });
      }
      if (taxCodeSealed !== null) {
        resealItems.push({ field: 'taxCode', sealed: taxCodeSealed, place: TAX_CODE_PLACE });
      }
      if (insuranceNumberSealed !== null) {
        resealItems.push({ field: 'insuranceNumber', sealed: insuranceNumberSealed, place: INSURANCE_PLACE });
      }
      if (bankAccountSealed !== null) {
        resealItems.push({ field: 'bankAccount', sealed: bankAccountSealed, place: ACCOUNT_PLACE });
      }
      if (resealItems.length > 0) {
        const resealed = await ctx.resealSubject(
          stagingRef,
          subjectOf(employeeId),
          resealItems.map(({ sealed, place }) => ({ sealed, place })),
        );
        resealItems.forEach((item, idx) => {
          const val = resealed[idx] ?? null;
          if (item.field === 'nationalId') nationalIdSealed = val;
          else if (item.field === 'taxCode') taxCodeSealed = val;
          else if (item.field === 'insuranceNumber') insuranceNumberSealed = val;
          else if (item.field === 'bankAccount') bankAccountSealed = val;
        });
      }
    }

    await ctx.trx
      .insertInto('ludy_hr.payroll_employee')
      .values({
        org_id: ctx.orgId,
        id: employeeId,
        legal_entity_id: params.legalEntityId,
        department_id: params.departmentId,
        job_title: params.jobTitle,
        display_name: invite.display_name ?? params.candidateDisplayName,
        address: fieldAllowed('address') ? invite.address : null,
        phone: (fieldAllowed('phone') ? invite.phone : null) ?? params.candidatePhone,
        emergency_contact: fieldAllowed('emergencyContact') ? invite.emergency_contact : null,
        national_id_sealed: nationalIdSealed,
        bank_account_sealed: bankAccountSealed,
        bank_code: fieldAllowed('bankPayout') ? resolvedBankCode : null,
        birth_date: fieldAllowed('birthDate') ? invite.birth_date : null,
        tax_code_sealed: taxCodeSealed,
        insurance_number_sealed: insuranceNumberSealed,
        is_foreign: false,
        work_permit_exempt: false,
        work_permit_expires_on: null,
        work_permit_number_sealed: null,
        created_by: params.userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();
  }

  // Sync submitted VN dependents only when transitioning an unapproved submission,
  // never re-applying dependents from an already-approved invite (which could resurrect ended rows).
  const dependentsCreated =
    invite.status === 'submitted' && fieldAllowed('dependents')
      ? await syncVnPreboardingDependents(ctx, {
          legalEntityId: params.legalEntityId,
          employeeId,
          dependentsJson: invite.dependents_json,
          expectedStartDate: invite.expected_start_date ?? params.effectiveFrom,
          actorUserId: params.userId,
        })
      : 0;

  if (!invite.hasOwnEmployeeLink || invite.status !== 'approved' || invite.employee_id !== employeeId || stagingRef !== null) {
    await ctx.trx
      .updateTable('ludy_hr.preboarding_invite')
      .set({
        status: 'approved',
        employee_id: employeeId,
        reviewed_at: ctx.now,
        reviewed_by: params.userId,
        ...(stagingRef !== null
          ? {
              national_id_sealed: null,
              tax_code_sealed: null,
              insurance_number_sealed: null,
              bank_account_sealed: null,
              staging_subject_ref: null,
            }
          : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', invite.id)
      .execute();
  }

  if (stagingRef !== null) {
    await sql`SELECT ludy_kernel.subject_key_shred(${[stagingRef]}::text[]) AS n`.execute(ctx.trx);
  }

  return { employeeId, reusedExistingEmployee, dependentsCreated };
}

export const candidateHirePreview = defineQuery({
  name: 'hr.recruiting.candidate.hire_preview',
  input: zHrCandidateHirePreviewAsk,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  handler: async (ctx, input): Promise<HrCandidateHirePreviewResult> => {
    userOf(ctx.actor);
    const candidate = await ctx.trx
      .selectFrom('ludy_hr.candidate')
      .select(['id', 'legal_entity_id', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.candidateId)
      .executeTakeFirst();
    if (!candidate) throw candidateNotFound();
    await assertLegalEntityAllowed(ctx, candidate.legal_entity_id);
    if (candidate.erased_at !== null) throw candidateErased();

    const [tenant, offer] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      loadHandoverOffer(ctx, {
        legalEntityId: candidate.legal_entity_id,
        candidateId: candidate.id,
      }),
    ]);
    const localizationPack: LocalizationPack =
      tenant?.localization_pack === 'global' ? 'global' : 'vn';
    const globalPack = isGlobalPack(localizationPack);

    const acceptedOffer: HrHirePreviewOffer | null = offer
      ? {
          offerId: offer.id,
          status: offer.status,
          jobTitle: offer.job_title,
          departmentName: offer.department_name,
          contractType: offer.contract_type,
          offeredBaseWage: offer.offered_base_wage,
          probationWage: offer.probation_wage,
          allowancesWage: offer.allowances_wage,
          probationMonths: offer.probation_months,
          startOn: offer.start_on,
          suggestedProbationEndOn: computeSuggestedProbationEndOn(
            offer.start_on,
            offer.probation_months,
            input.probationRoleTier ?? 'college_or_above',
            { isGlobalPack: globalPack },
          ),
        }
      : null;

    const preboardingRow = await ctx.trx
      .selectFrom('ludy_hr.preboarding_invite')
      .select([
        'id',
        'status',
        'employee_id',
        'expected_start_date',
        'pdpl_consent_at',
        'bank_code',
        sql<boolean>`(national_id_sealed IS NOT NULL)`.as('has_national_id'),
        sql<boolean>`(tax_code_sealed IS NOT NULL)`.as('has_tax_code'),
        sql<boolean>`(bank_account_sealed IS NOT NULL)`.as('has_bank_account'),
        sql<boolean>`(insurance_number_sealed IS NOT NULL)`.as('has_insurance_number'),
        'dependents_json',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', candidate.legal_entity_id)
      .where('candidate_id', '=', candidate.id)
      .where('status', 'in', ['submitted', 'approved'])
      .orderBy(sql`CASE WHEN status = 'approved' AND employee_id IS NOT NULL THEN 0 WHEN status = 'submitted' THEN 1 ELSE 2 END`, 'asc')
      .orderBy(sql`COALESCE(submitted_at, reviewed_at, created_at)`, 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();

    const preboarding: HrHirePreviewPreboarding | null = preboardingRow
      ? {
          inviteId: preboardingRow.id,
          status: preboardingRow.status as HrPreboardingInviteStatus,
          linkedEmployeeId: preboardingRow.employee_id,
          expectedStartDate: isoDateNullable(preboardingRow.expected_start_date),
          pdplConsented: preboardingRow.pdpl_consent_at !== null,
          bankCode: preboardingRow.bank_code,
          hasNationalId: Boolean(preboardingRow.has_national_id),
          hasTaxCode: Boolean(preboardingRow.has_tax_code),
          hasBankAccount: Boolean(preboardingRow.has_bank_account),
          hasInsuranceNumber: Boolean(preboardingRow.has_insurance_number),
          dependentsCount: countValidDependents(preboardingRow.dependents_json),
        }
      : null;

    return {
      candidateId: candidate.id,
      legalEntityId: candidate.legal_entity_id,
      acceptedOffer,
      preboarding,
    };
  },
});

export const hrRecruitingHandoverQueries = [candidateHirePreview];
