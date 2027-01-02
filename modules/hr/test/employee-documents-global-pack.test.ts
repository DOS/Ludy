// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for #14293 item 2 (Step 1): localization_pack-aware mandatory onboarding document kinds.
import { describe, expect, it } from 'vitest';
import {
  HR_GLOBAL_MANDATORY_ONBOARDING_DOCUMENT_KINDS,
  HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS,
  mandatoryOnboardingDocumentKindsForPack,
  type HrEmployeeDocumentKind,
  type HrEmployeeDocumentStatus,
} from '@ludy/kernel-contract';
import { buildMandatoryChecklistForEmployee } from '../src/employee-documents.ts';
import { missingMandatoryDocumentCountForPack } from '../src/today.ts';

function doc(args: {
  id: string;
  kind: HrEmployeeDocumentKind;
  status?: HrEmployeeDocumentStatus;
  expiresOn?: string | null;
}) {
  return {
    id: args.id,
    employee_id: 'emp-1',
    document_kind: args.kind,
    status: args.status ?? 'valid',
    expires_on: args.expiresOn ?? null,
    erased_at: null,
  };
}

describe('mandatoryOnboardingDocumentKindsForPack (#14293 item 2)', () => {
  it('excludes VN-only cccd_id and tax_commitment_08 for global pack and preserves all 4 for vn/unset', () => {
    expect(HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS).toEqual([
      'cccd_id',
      'degree_certificate',
      'health_check',
      'tax_commitment_08',
    ]);
    expect(HR_GLOBAL_MANDATORY_ONBOARDING_DOCUMENT_KINDS).toEqual([
      'degree_certificate',
      'health_check',
    ]);
    expect(mandatoryOnboardingDocumentKindsForPack('global')).toEqual([
      'degree_certificate',
      'health_check',
    ]);
    expect(mandatoryOnboardingDocumentKindsForPack('vn')).toEqual([
      'cccd_id',
      'degree_certificate',
      'health_check',
      'tax_commitment_08',
    ]);
    expect(mandatoryOnboardingDocumentKindsForPack(null)).toEqual(
      HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS,
    );
    expect(mandatoryOnboardingDocumentKindsForPack(undefined)).toEqual(
      HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS,
    );
  });

  it('builds a 2-item checklist for global orgs and ignores VN-only pending/expired rows', () => {
    const today = '2027-03-01';
    const emptyGlobal = buildMandatoryChecklistForEmployee([], today, 'global');
    expect(emptyGlobal.completedCount).toBe(0);
    expect(emptyGlobal.items.map((i) => i.documentKind)).toEqual([
      'degree_certificate',
      'health_check',
    ]);
    expect(emptyGlobal.missingKinds).toEqual(['degree_certificate', 'health_check']);
    expect(emptyGlobal.pendingReviewKinds).toEqual([]);
    expect(emptyGlobal.expiredKinds).toEqual([]);

    const completeGlobal = buildMandatoryChecklistForEmployee(
      [
        doc({ id: 'd-deg', kind: 'degree_certificate', status: 'valid' }),
        doc({ id: 'd-hc', kind: 'health_check', status: 'valid', expiresOn: '2027-06-01' }),
        doc({ id: 'd-cccd', kind: 'cccd_id', status: 'pending_review' }),
        doc({ id: 'd-tax', kind: 'tax_commitment_08', status: 'expired', expiresOn: '2026-01-01' }),
      ],
      today,
      'global',
    );
    expect(completeGlobal.completedCount).toBe(2);
    expect(completeGlobal.items).toHaveLength(2);
    expect(completeGlobal.missingKinds).toEqual([]);
    expect(completeGlobal.pendingReviewKinds).toEqual([]);
    expect(completeGlobal.expiredKinds).toEqual([]);
  });

  it('keeps all 4 mandatory items for vn pack and when localizationPack is omitted', () => {
    const today = '2027-03-01';
    const docs = [
      doc({ id: 'd-deg', kind: 'degree_certificate', status: 'valid' }),
      doc({ id: 'd-hc', kind: 'health_check', status: 'valid', expiresOn: '2027-06-01' }),
    ];

    const vn = buildMandatoryChecklistForEmployee(docs, today, 'vn');
    expect(vn.completedCount).toBe(2);
    expect(vn.items).toHaveLength(4);
    expect(vn.missingKinds).toEqual(['cccd_id', 'tax_commitment_08']);

    const defaulted = buildMandatoryChecklistForEmployee(docs, today);
    expect(defaulted).toEqual(vn);
  });

  it('computes missingMandatoryDocumentCountForPack for global (2 kinds) vs vn/unset (4 kinds) (#14412)', () => {
    expect(missingMandatoryDocumentCountForPack(new Set(['degree_certificate', 'health_check']), 'global')).toBe(0);
    expect(missingMandatoryDocumentCountForPack(new Set(['cccd_id', 'tax_commitment_08']), 'global')).toBe(2);
    expect(missingMandatoryDocumentCountForPack(new Set(['degree_certificate']), 'global')).toBe(1);

    expect(missingMandatoryDocumentCountForPack(new Set(['degree_certificate', 'health_check']), 'vn')).toBe(2);
    expect(
      missingMandatoryDocumentCountForPack(new Set(['cccd_id', 'health_check', 'tax_commitment_08']), 'vn'),
    ).toBe(1);
    expect(
      missingMandatoryDocumentCountForPack(
        new Set(['cccd_id', 'degree_certificate', 'health_check', 'tax_commitment_08']),
        'vn',
      ),
    ).toBe(0);
    expect(missingMandatoryDocumentCountForPack(new Set(['degree_certificate', 'health_check']), null)).toBe(2);
    expect(missingMandatoryDocumentCountForPack(new Set(['degree_certificate', 'health_check']), undefined)).toBe(2);
  });
});
