// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 41 (#11944) pure VN vs Global employee onboarding completeness evaluator.
import { describe, expect, it } from 'vitest';
import type { HrEmployeeDocumentKind } from '@ludy/kernel-contract';
import {
  evaluateEmployeeCompleteness,
  matchesEmployeeCompletenessFilter,
} from '../src/onboarding-completeness.ts';

describe('evaluateEmployeeCompleteness (Stage 41 S41-1 #11944)', () => {
  it('computes 12 VN items for compulsory contracts (indefinite/fixed_term) including BHXH and mandatory docs', () => {
    const empty = evaluateEmployeeCompleteness({
      localizationPack: 'vn',
      erased: false,
      contractType: 'indefinite',
      hasBirthDate: false,
      hasPhone: false,
      hasAddress: false,
      hasEmergencyContact: false,
      hasNationalId: false,
      hasTaxCode: false,
      hasInsuranceNumber: false,
      hasBankCode: false,
      hasBankAccount: false,
      validDocumentKinds: new Set<HrEmployeeDocumentKind>(),
    });
    expect(empty.completenessTotal).toBe(12);
    expect(empty.completenessDone).toBe(0);
    expect(empty.payrollBlockingMissing).toEqual([
      'nationalId',
      'bankPayout',
      'taxCode',
      'insuranceNumber',
    ]);
    expect(empty.profileDocsMissing).toEqual([
      'birthDate',
      'phone',
      'address',
      'emergencyContact',
      'cccd_id',
      'tax_commitment_08',
      'health_check',
      'degree_certificate',
    ]);

    const full = evaluateEmployeeCompleteness({
      localizationPack: 'vn',
      erased: false,
      contractType: 'fixed_term',
      hasBirthDate: true,
      hasPhone: true,
      hasAddress: true,
      hasEmergencyContact: true,
      hasNationalId: true,
      hasTaxCode: true,
      hasInsuranceNumber: true,
      hasBankCode: true,
      hasBankAccount: true,
      validDocumentKinds: new Set<HrEmployeeDocumentKind>([
        'cccd_id',
        'tax_commitment_08',
        'health_check',
        'degree_certificate',
      ]),
    });
    expect(full.completenessTotal).toBe(12);
    expect(full.completenessDone).toBe(12);
    expect(full.payrollBlockingMissing).toEqual([]);
    expect(full.profileDocsMissing).toEqual([]);
  });

  it('omits compulsory BHXH (insuranceNumber) for VN non-compulsory contracts (none)', () => {
    const res = evaluateEmployeeCompleteness({
      localizationPack: 'vn',
      erased: false,
      contractType: 'none',
      hasBirthDate: true,
      hasPhone: true,
      hasAddress: true,
      hasEmergencyContact: true,
      hasNationalId: true,
      hasTaxCode: true,
      hasInsuranceNumber: false,
      hasBankCode: true,
      hasBankAccount: true,
      validDocumentKinds: new Set<HrEmployeeDocumentKind>([
        'cccd_id',
        'tax_commitment_08',
        'health_check',
        'degree_certificate',
      ]),
    });
    expect(res.completenessTotal).toBe(11);
    expect(res.completenessDone).toBe(11);
    expect(res.payrollBlockingMissing).toEqual([]);
    expect(res.profileDocsMissing).toEqual([]);
  });

  it('computes 8 Global items and suppresses VN-only BHXH, Mau 08, health_check, and degree_certificate', () => {
    const empty = evaluateEmployeeCompleteness({
      localizationPack: 'global',
      erased: false,
      contractType: 'indefinite',
      hasBirthDate: false,
      hasPhone: false,
      hasAddress: false,
      hasEmergencyContact: false,
      hasNationalId: false,
      hasTaxCode: false,
      hasInsuranceNumber: false,
      hasBankCode: false,
      hasBankRoutingCode: false,
      hasBankAccount: false,
      validDocumentKinds: new Set<HrEmployeeDocumentKind>(),
    });
    expect(empty.completenessTotal).toBe(8);
    expect(empty.completenessDone).toBe(0);
    expect(empty.payrollBlockingMissing).toEqual(['bankPayout', 'taxCode', 'nationalId']);
    expect(empty.profileDocsMissing).toEqual([
      'birthDate',
      'phone',
      'address',
      'emergencyContact',
      'cccd_id',
    ]);
    expect(empty.payrollBlockingMissing).not.toContain('insuranceNumber');
    expect(empty.profileDocsMissing).not.toContain('tax_commitment_08');

    const globalRoutingComplete = evaluateEmployeeCompleteness({
      localizationPack: 'global',
      erased: false,
      contractType: 'indefinite',
      hasBirthDate: true,
      hasPhone: true,
      hasAddress: true,
      hasEmergencyContact: true,
      hasNationalId: true,
      hasTaxCode: true,
      hasInsuranceNumber: false,
      hasBankCode: false,
      hasBankRoutingCode: false,
      hasBankAccount: true,
      validDocumentKinds: new Set<HrEmployeeDocumentKind>(['cccd_id']),
    });
    expect(globalRoutingComplete.completenessTotal).toBe(8);
    expect(globalRoutingComplete.completenessDone).toBe(8);
    expect(globalRoutingComplete.payrollBlockingMissing).toEqual([]);
    expect(globalRoutingComplete.profileDocsMissing).toEqual([]);
  });

  it('returns 0/0 and empty arrays for erased employees', () => {
    const erased = evaluateEmployeeCompleteness({
      localizationPack: 'vn',
      erased: true,
      contractType: 'indefinite',
      hasBirthDate: false,
      hasPhone: false,
      hasAddress: false,
      hasEmergencyContact: false,
      hasNationalId: false,
      hasTaxCode: false,
      hasInsuranceNumber: false,
      hasBankCode: false,
      hasBankAccount: false,
      validDocumentKinds: new Set<HrEmployeeDocumentKind>(),
    });
    expect(erased).toEqual({
      completenessDone: 0,
      completenessTotal: 0,
      payrollBlockingMissing: [],
      profileDocsMissing: [],
    });
    expect(matchesEmployeeCompletenessFilter(erased, null, { missing: 'complete' })).toBe(false);
  });

  it('filters accurately by missing and onboarding statuses', () => {
    const payrollMissing = {
      completenessDone: 6,
      completenessTotal: 8,
      payrollBlockingMissing: ['bankPayout' as const],
      profileDocsMissing: ['cccd_id' as const],
    };
    const docsOnlyMissing = {
      completenessDone: 7,
      completenessTotal: 8,
      payrollBlockingMissing: [],
      profileDocsMissing: ['phone' as const],
    };
    const complete = {
      completenessDone: 8,
      completenessTotal: 8,
      payrollBlockingMissing: [],
      profileDocsMissing: [],
    };

    expect(matchesEmployeeCompletenessFilter(payrollMissing, 'pending', { missing: 'payroll_blocking' })).toBe(true);
    expect(matchesEmployeeCompletenessFilter(docsOnlyMissing, 'pending', { missing: 'payroll_blocking' })).toBe(false);
    expect(matchesEmployeeCompletenessFilter(docsOnlyMissing, 'submitted', { missing: 'docs' })).toBe(true);
    expect(matchesEmployeeCompletenessFilter(complete, 'approved', { missing: 'complete' })).toBe(true);
    expect(matchesEmployeeCompletenessFilter(docsOnlyMissing, 'submitted', { onboarding: 'submitted' })).toBe(true);
    expect(matchesEmployeeCompletenessFilter(docsOnlyMissing, 'pending', { onboarding: 'submitted' })).toBe(false);
    expect(
      matchesEmployeeCompletenessFilter(payrollMissing, 'pending', {
        missing: 'payroll_blocking',
        onboarding: 'pending',
      }),
    ).toBe(true);
  });
});
