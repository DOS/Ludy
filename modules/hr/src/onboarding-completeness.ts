// SPDX-License-Identifier: AGPL-3.0-only
// Stage 41 (#11944, docs/plan/payroll.md Section 43):
// Pure, deterministic, zero-LLM VN vs Global employee onboarding completeness evaluator.
// Shared across employee directory listing, self-onboarding portal hints, Ly checks, and Vy watches.
import type {
  HrContractType,
  HrEmployeeDocumentKind,
  HrEmployeeMissingFilter,
  HrEmployeeOnboardingFilter,
  HrPayrollBlockingFieldKey,
  HrProfileDocMissingKey,
  HrSelfOnboardingStatus,
  LocalizationPack,
} from '@ludy/kernel-contract';

export interface HrEmployeeCompletenessInput {
  localizationPack: LocalizationPack;
  erased: boolean;
  contractType: HrContractType | null;
  hasBirthDate: boolean;
  hasPhone: boolean;
  hasAddress: boolean;
  hasEmergencyContact: boolean;
  hasNationalId: boolean;
  hasTaxCode: boolean;
  hasInsuranceNumber: boolean;
  hasBankCode: boolean;
  hasBankRoutingCode?: boolean;
  hasBankAccount: boolean;
  validDocumentKinds: ReadonlySet<HrEmployeeDocumentKind>;
}

export interface HrEmployeeCompletenessResult {
  completenessDone: number;
  completenessTotal: number;
  payrollBlockingMissing: HrPayrollBlockingFieldKey[];
  profileDocsMissing: HrProfileDocMissingKey[];
}

export function isCompulsoryVietnamInsuranceContract(contractType: HrContractType | null): boolean {
  return contractType === 'indefinite' || contractType === 'fixed_term';
}

export function evaluateEmployeeCompleteness(
  input: HrEmployeeCompletenessInput,
): HrEmployeeCompletenessResult {
  if (input.erased) {
    return {
      completenessDone: 0,
      completenessTotal: 0,
      payrollBlockingMissing: [],
      profileDocsMissing: [],
    };
  }

  const isGlobal = input.localizationPack === 'global';
  const payrollBlockingMissing: HrPayrollBlockingFieldKey[] = [];
  const profileDocsMissing: HrProfileDocMissingKey[] = [];

  if (isGlobal) {
    // Aligns with Stage 40 Global payout export (bank-file.ts / today.ts): a sealed bank account
    // or IBAN satisfies bankPayout on Global orgs even when payroll_employee.bank_code is null.
    const hasGlobalBankPayout = input.hasBankAccount;
    if (!hasGlobalBankPayout) payrollBlockingMissing.push('bankPayout');
    if (!input.hasTaxCode) payrollBlockingMissing.push('taxCode');
    if (!input.hasNationalId) payrollBlockingMissing.push('nationalId');

    if (!input.hasBirthDate) profileDocsMissing.push('birthDate');
    if (!input.hasPhone) profileDocsMissing.push('phone');
    if (!input.hasAddress) profileDocsMissing.push('address');
    if (!input.hasEmergencyContact) profileDocsMissing.push('emergencyContact');
    // Localized as Government ID / Passport on Global orgs; VN BHXH and Mau 08 are suppressed.
    if (!input.validDocumentKinds.has('cccd_id')) profileDocsMissing.push('cccd_id');

    const completenessTotal = 8;
    const completenessDone = Math.max(
      0,
      completenessTotal - payrollBlockingMissing.length - profileDocsMissing.length,
    );
    return {
      completenessDone,
      completenessTotal,
      payrollBlockingMissing,
      profileDocsMissing,
    };
  }

  // Vietnam (vn) localization pack:
  const requiresBhxh = isCompulsoryVietnamInsuranceContract(input.contractType);
  if (!input.hasNationalId) payrollBlockingMissing.push('nationalId');
  if (!(input.hasBankCode && input.hasBankAccount)) payrollBlockingMissing.push('bankPayout');
  if (!input.hasTaxCode) payrollBlockingMissing.push('taxCode');
  if (requiresBhxh && !input.hasInsuranceNumber) payrollBlockingMissing.push('insuranceNumber');

  if (!input.hasBirthDate) profileDocsMissing.push('birthDate');
  if (!input.hasPhone) profileDocsMissing.push('phone');
  if (!input.hasAddress) profileDocsMissing.push('address');
  if (!input.hasEmergencyContact) profileDocsMissing.push('emergencyContact');
  if (!input.validDocumentKinds.has('cccd_id')) profileDocsMissing.push('cccd_id');
  if (!input.validDocumentKinds.has('tax_commitment_08')) profileDocsMissing.push('tax_commitment_08');
  if (!input.validDocumentKinds.has('health_check')) profileDocsMissing.push('health_check');
  if (!input.validDocumentKinds.has('degree_certificate')) profileDocsMissing.push('degree_certificate');

  const completenessTotal = (requiresBhxh ? 4 : 3) + 8;
  const completenessDone = Math.max(
    0,
    completenessTotal - payrollBlockingMissing.length - profileDocsMissing.length,
  );
  return {
    completenessDone,
    completenessTotal,
    payrollBlockingMissing,
    profileDocsMissing,
  };
}

export function matchesEmployeeCompletenessFilter(
  completeness: HrEmployeeCompletenessResult,
  latestSelfOnboardingStatus: HrSelfOnboardingStatus | null,
  filters: {
    missing?: HrEmployeeMissingFilter | undefined;
    onboarding?: HrEmployeeOnboardingFilter | undefined;
  },
): boolean {
  if (filters.missing === 'payroll_blocking' && completeness.payrollBlockingMissing.length === 0) {
    return false;
  }
  if (filters.missing === 'docs' && completeness.profileDocsMissing.length === 0) {
    return false;
  }
  if (
    filters.missing === 'complete' &&
    (completeness.completenessTotal === 0 ||
      completeness.payrollBlockingMissing.length > 0 ||
      completeness.profileDocsMissing.length > 0)
  ) {
    return false;
  }
  if (filters.onboarding !== undefined && latestSelfOnboardingStatus !== filters.onboarding) {
    return false;
  }
  return true;
}
