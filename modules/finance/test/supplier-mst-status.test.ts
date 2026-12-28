// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  SUPPLIER_MST_STATUS_UNVERIFIED_CODE,
  SupplierMstStatusCache,
  lookupSupplierMstStatus,
  validateSupplierMst,
} from '../src/domain/supplier-mst-status.ts';
import { collectUnverifiedSupplierMstWarnings } from '../src/domain/supplier-risk.ts';

describe('supplier MST operating-status lookup and cache (Wave 32-1, #13399)', () => {
  it('validates and preserves 10-digit enterprise and 13-digit branch MSTs and refuses 12-digit citizen IDs', () => {
    const ent = validateSupplierMst('9900000010');
    expect(ent).toEqual({
      valid: true,
      canonicalMst: '9900000010',
      kind: 'enterprise',
      checksumValid: false,
    });

    const branch = validateSupplierMst('9900000010 001');
    expect(branch).toEqual({
      valid: true,
      canonicalMst: '9900000010-001',
      kind: 'branch',
      checksumValid: false,
    });

    expect(validateSupplierMst('001200012345')).toEqual({
      valid: false,
      reason: 'individual_cccd_not_allowed',
    });
    expect(validateSupplierMst('12345')).toEqual({
      valid: false,
      reason: 'invalid_format',
    });
  });

  it('scopes cache strictly by (orgId, legalEntityId, canonicalMst)', async () => {
    let clock = 1_000_000;
    const cache = new SupplierMstStatusCache({ now: () => clock });
    const scopeA1 = { orgId: 'org-a', legalEntityId: 'entity-1' };
    const scopeA2 = { orgId: 'org-a', legalEntityId: 'entity-2' };
    const scopeB1 = { orgId: 'org-b', legalEntityId: 'entity-1' };

    let calls = 0;
    const fetchStatus = async () => {
      calls += 1;
      return { found: true, statusText: 'Đang hoạt động', source: 'casso' };
    };

    const first = await lookupSupplierMstStatus(scopeA1, '9900000010-001', { cache, fetchStatus });
    expect(first.ok && first.cached).toBe(false);
    expect(calls).toBe(1);

    const hit = await lookupSupplierMstStatus(scopeA1, '9900000010-001', { cache, fetchStatus });
    expect(hit.ok && hit.cached).toBe(true);
    expect(calls).toBe(1);

    // Different legal entity or org must NOT hit entity-1's cache entry.
    await lookupSupplierMstStatus(scopeA2, '9900000010-001', { cache, fetchStatus });
    expect(calls).toBe(2);
    await lookupSupplierMstStatus(scopeB1, '9900000010-001', { cache, fetchStatus });
    expect(calls).toBe(3);

    // After TTL expiry, next lookup refreshes.
    clock += 25 * 60 * 60 * 1000;
    const refreshed = await lookupSupplierMstStatus(scopeA1, '9900000010-001', { cache, fetchStatus });
    expect(refreshed.ok && refreshed.cached).toBe(false);
    expect(calls).toBe(4);
  });

  it('preserves risky status during upstream outages even after TTL expiry', async () => {
    let clock = 1_000_000;
    const cache = new SupplierMstStatusCache({ now: () => clock, hitTtlMs: 60_000 });
    const scope = { orgId: 'org-a', legalEntityId: 'entity-1' };

    const risky = await lookupSupplierMstStatus(scope, '0301234567', {
      cache,
      fetchStatus: async () => ({
        found: true,
        statusText: 'Người nộp thuế không hoạt động tại địa chỉ đã đăng ký',
        source: 'casso',
      }),
    });
    expect(risky.ok).toBe(true);
    if (risky.ok) expect(risky.record.status).toBe('abandoned');

    // Expire TTL and simulate upstream outage.
    clock += 120_000;
    const duringOutage = await lookupSupplierMstStatus(scope, '0301234567', {
      cache,
      fetchStatus: async () => {
        throw new Error('upstream timeout');
      },
    });
    expect(duringOutage.ok).toBe(true);
    if (duringOutage.ok) {
      expect(duringOutage.record.status).toBe('abandoned');
      expect(duringOutage.record.stale).toBe(true);
      expect(duringOutage.record.preservedRiskyStatus).toBe(true);
      expect(duringOutage.record.warningCode).toBe(SUPPLIER_MST_STATUS_UNVERIFIED_CODE);
    }
  });

  it('emits missing_source and SUPPLIER_MST_STATUS_UNVERIFIED instead of fabricating active', async () => {
    const cache = new SupplierMstStatusCache();
    const scope = { orgId: 'org-a', legalEntityId: 'entity-1' };

    const noSource = await lookupSupplierMstStatus(scope, '9900000010', { cache });
    expect(noSource.ok).toBe(true);
    if (noSource.ok) {
      expect(noSource.record.status).toBe('missing_source');
      expect(noSource.record.verified).toBe(false);
      expect(noSource.record.warningCode).toBe(SUPPLIER_MST_STATUS_UNVERIFIED_CODE);
    }

    const unknownText = await lookupSupplierMstStatus(scope, '9900000010', {
      cache,
      fetchStatus: async () => ({ found: true, statusText: 'Trạng thái lạ', source: 'casso' }),
    });
    expect(unknownText.ok).toBe(true);
    if (unknownText.ok) {
      expect(unknownText.record.status).toBe('missing_source');
      expect(unknownText.record.warningCode).toBe(SUPPLIER_MST_STATUS_UNVERIFIED_CODE);
    }

    const warnings = collectUnverifiedSupplierMstWarnings([
      {
        id: 'doc-1',
        invoiceDate: '2026-12-01',
        dueDate: null,
        partyId: 'p-1',
        sellerTaxCode: '9900000010',
        subtotal: '1000000',
        vatAmount: '80000',
        total: '1080000',
        paymentMethod: 'CK',
        hasVerifiedBankSettlement: true,
        isServiceOrExpense: true,
        hasSupportingEvidence: true,
        hasContractOrPoRef: true,
        sellerMstMissingSource: true,
      },
      {
        id: 'doc-2',
        invoiceDate: '2026-12-01',
        dueDate: null,
        partyId: 'p-2',
        sellerTaxCode: '0301234567',
        subtotal: '1000000',
        vatAmount: '80000',
        total: '1080000',
        paymentMethod: 'CK',
        hasVerifiedBankSettlement: true,
        isServiceOrExpense: true,
        hasSupportingEvidence: true,
        hasContractOrPoRef: true,
        sellerMstStatus: 'active',
      },
    ]);
    expect(warnings).toEqual([
      {
        code: 'SUPPLIER_MST_STATUS_UNVERIFIED',
        status: 'missing_source',
        documentId: 'doc-1',
        sellerTaxCode: '9900000010',
      },
    ]);
  });
});
