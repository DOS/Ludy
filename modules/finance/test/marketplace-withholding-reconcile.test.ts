// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Decree 117/2025 and Decree 252/2026 corporate e-commerce withholding reconciliation (#13400).
import { describe, expect, it } from 'vitest';
import { reconcileMarketplaceWithholding } from '../src/domain/marketplace-withholding-reconcile.ts';

describe('reconcileMarketplaceWithholding (#13400)', () => {
  it('suppresses false bank shortfall and raises double_tax_risk for corporate sellers under Decree 117/2025', () => {
    const res = reconcileMarketplaceWithholding({
      sellerKind: 'company',
      settlementDate: '2025-07-01',
      grossSales: '10000000',
      sellerDiscount: '500000',
      refunds: '500000',
      platformFees: '1000000',
      platformWithheldVat: '90000',
      platformWithheldPit: '45000',
      bankNetReceived: '7865000',
    });

    expect(res.regimePeriod).toBe('decree_117');
    expect(res.legalRefId).toBe('vn/nd/117-2025-nd-cp/art-1');
    expect(res.receivableBeforeWithholding).toBe('9000000');
    expect(res.platformWithheldTotal).toBe('135000');
    expect(res.rawBankShortfall).toBe('135000');
    expect(res.reconciledVariance).toBe('0');
    expect(res.falseShortfallSuppressed).toBe(true);
    expect(res.doubleTaxWarning).toBe(true);
    expect(res.recommendedReceivableAccount).toBe('1388');
    expect(res.warnings.map((w) => w.code)).toEqual(['double_tax_risk']);
  });

  it('switches legal reference to Decree 252/2026 Arts. 43-46 starting 2026-07-01', () => {
    const before = reconcileMarketplaceWithholding({
      sellerKind: 'company',
      settlementDate: '2026-06-30',
      grossSales: '1000000',
      platformWithheldVat: '10000',
      bankNetReceived: '990000',
    });
    expect(before.regimePeriod).toBe('decree_117');
    expect(before.legalRefId).toBe('vn/nd/117-2025-nd-cp/art-1');

    const after = reconcileMarketplaceWithholding({
      sellerKind: 'company',
      settlementDate: '2026-07-01',
      grossSales: '1000000',
      platformWithheldVat: '10000',
      bankNetReceived: '990000',
    });
    expect(after.regimePeriod).toBe('decree_252');
    expect(after.legalRefId).toBe('vn/nd/252-2026-nd-cp/art-43');
    expect(after.warnings[0]?.messageEn).toContain('Decree 252/2026/ND-CP');
  });

  it('flags pre-2025-07-01 withholding and preserves clean household reconciliation without double-tax warning', () => {
    const pre = reconcileMarketplaceWithholding({
      sellerKind: 'household',
      settlementDate: '2025-06-30',
      grossSales: '1000000',
      platformWithheldVat: '10000',
      platformWithheldPit: '5000',
      bankNetReceived: '985000',
    });
    expect(pre.regimePeriod).toBe('pre_decree_117');
    expect(pre.falseShortfallSuppressed).toBe(true);
    expect(pre.doubleTaxWarning).toBe(false);
    expect(pre.warnings.map((w) => w.code)).toEqual(['pre_effective_withholding']);

    const preCompany = reconcileMarketplaceWithholding({
      sellerKind: 'company',
      settlementDate: '2025-06-30',
      grossSales: '1000000',
      platformWithheldVat: '10000',
      bankNetReceived: '990000',
    });
    expect(preCompany.warnings.map((w) => w.code)).toEqual(['pre_effective_withholding', 'double_tax_risk']);
    expect(preCompany.warnings[1]?.messageEn).toContain('prior to the 2025-07-01 effective date');
    expect(preCompany.warnings[1]?.messageEn).not.toContain('under Decree 117/2025/ND-CP');

    const hkd = reconcileMarketplaceWithholding({
      sellerKind: 'household',
      settlementDate: '2025-12-15',
      grossSales: '2000000',
      platformWithheldVat: '20000',
      platformWithheldPit: '10000',
      bankNetReceived: '1970000',
    });
    expect(hkd.doubleTaxWarning).toBe(false);
    expect(hkd.recommendedReceivableAccount).toBeNull();
    expect(hkd.warnings).toEqual([]);
  });

  it('emits unreconciled_variance when cash received differs even after withholding using decimal precision', () => {
    const res = reconcileMarketplaceWithholding({
      sellerKind: 'company',
      settlementDate: '2026-01-01',
      grossSales: '1000000.50',
      platformFees: '100000.25',
      platformWithheldVat: '50000.25',
      bankNetReceived: '849000',
    });
    expect(res.reconciledVariance).toBe('1000');
    expect(res.falseShortfallSuppressed).toBe(false);
    expect(res.warnings.map((w) => w.code)).toEqual(['double_tax_risk', 'unreconciled_variance']);
  });
});
