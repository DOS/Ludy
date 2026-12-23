// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for 1-Page Owner Tax Confirmation Brief domain helpers (#8732, BRIEF-1; Refs #8572).
import { describe, expect, it } from 'vitest';
import { portalInvoiceCarryForwardSourceRef } from '../src/carry-forward.ts';
import {
  computeBriefSha256,
  computeCitTaxableBase,
  computeLedgerEntriesFingerprint,
  computeLedgerFingerprint,
  computeTotalTaxPayable,
  computeVatPayable,
  computeVatTaxableBase,
  positivePayable,
  quarterOfMonth,
  relevantReceiptPeriodsForMonth,
  requiredConfirmationRiskLevel,
  resolveConfirmationStatus,
  type OwnerTaxBriefLedgerFingerprintInput,
  type OwnerTaxBriefSnapshot,
} from '../src/domain/owner-tax-brief.ts';

describe('owner tax brief domain math and fingerprinting (#8732)', () => {
  it('clamps negative balances to zero and sums positive payables with decimal.js precision', () => {
    expect(positivePayable('-500000')).toBe('0');
    expect(positivePayable('0')).toBe('0');
    expect(positivePayable('1250000.50')).toBe('1250000.5');

    const total = computeTotalTaxPayable({
      vatPayable: '10000000.25',
      citPayable: '-2000000',
      pitPayable: '3500000.75',
      fctPayable: '450000',
    });
    expect(total).toBe('13950001');
  });

  it('computes VAT payable from return activity when present and falls back to 3331/133 ledger when empty', () => {
    expect(
      computeVatPayable({
        outputVat: '15000000',
        inputVat: '6000000',
        carriedIn: '1000000',
        deductible: '5000000',
        ledger3331Balance: '0',
        ledger133Balance: '0',
        hasReturnActivity: true,
      }),
    ).toBe('9000000');

    expect(
      computeVatPayable({
        outputVat: '2000000',
        inputVat: '5000000',
        carriedIn: '0',
        deductible: '5000000',
        ledger3331Balance: '999999',
        ledger133Balance: '0',
        hasReturnActivity: true,
      }),
    ).toBe('0');

    expect(
      computeVatPayable({
        outputVat: '0',
        inputVat: '0',
        carriedIn: '0',
        deductible: '0',
        ledger3331Balance: '8000000',
        ledger133Balance: '2500000',
        hasReturnActivity: false,
      }),
    ).toBe('5500000');
  });

  it('maps calendar months to quarters and hardBlockers to R2/R3', () => {
    expect(quarterOfMonth('2026-01')).toBe('2026-Q1');
    expect(quarterOfMonth('2026-03')).toBe('2026-Q1');
    expect(quarterOfMonth('2026-04')).toBe('2026-Q2');
    expect(quarterOfMonth('2026-09')).toBe('2026-Q3');
    expect(quarterOfMonth('2026-12')).toBe('2026-Q4');

    expect(requiredConfirmationRiskLevel(0)).toBe('R2');
    expect(requiredConfirmationRiskLevel(1)).toBe('R3');
    expect(requiredConfirmationRiskLevel(3)).toBe('R3');
  });

  it('produces deterministic 64-hex SHA-256 ledger fingerprint and detects changes', () => {
    const base: OwnerTaxBriefLedgerFingerprintInput = {
      period: '2026-05',
      legalEntityId: '00000000-0000-0000-0000-000000000001',
      entryCount: '12',
      maxEntryId: '00000000-0000-0000-0000-000000000012',
      maxEntryCreatedAt: '2026-05-31T10:00:00Z',
      lineCount: '24',
      sumDebit: '50000000.00',
      sumCredit: '50000000',
      receiptCount: '1',
      latestReceiptId: '00000000-0000-0000-0000-000000000099',
      latestReceiptCreatedAt: '2026-06-05T08:00:00Z',
    };
    const fp1 = computeLedgerFingerprint(base);
    const fp2 = computeLedgerFingerprint({ ...base, sumDebit: '50000000' });
    const fp3 = computeLedgerFingerprint({ ...base, entryCount: '13' });

    expect(fp1).toMatch(/^[0-9a-f]{64}$/);
    expect(fp1).toBe(fp2);
    expect(fp3).not.toBe(fp1);

    const efp1 = computeLedgerEntriesFingerprint(base);
    const efp2 = computeLedgerEntriesFingerprint({ ...base, sumDebit: '50000000' });
    const efp3 = computeLedgerEntriesFingerprint({ ...base, entryCount: '13' });
    expect(efp1).toBe(efp2);
    expect(efp3).not.toBe(efp1);

    const receiptOnlyFp = computeLedgerFingerprint({ ...base, receiptCount: '2' });
    expect(receiptOnlyFp).not.toBe(fp1);

    const sha1 = 'a'.repeat(64);
    const sha2 = 'b'.repeat(64);

    expect(
      resolveConfirmationStatus({ ledgerFingerprint: fp1, briefSha256: sha1, ledgerEntriesFingerprint: efp1 }, null),
    ).toEqual({
      confirmationStatus: 'unconfirmed',
      invalidatedReason: null,
    });
    expect(
      resolveConfirmationStatus(
        { ledgerFingerprint: fp1, briefSha256: sha1, ledgerEntriesFingerprint: efp1 },
        { ledgerFingerprint: fp1, briefSha256: sha1, ledgerEntriesFingerprint: efp1 },
      ),
    ).toEqual({
      confirmationStatus: 'confirmed',
      invalidatedReason: null,
    });
    expect(
      resolveConfirmationStatus(
        { ledgerFingerprint: fp3, briefSha256: sha2, ledgerEntriesFingerprint: efp3 },
        { ledgerFingerprint: fp1, briefSha256: sha1, ledgerEntriesFingerprint: efp1 },
      ),
    ).toEqual({
      confirmationStatus: 'invalidated',
      invalidatedReason: 'new_entries_posted',
    });
    // Receipt-only change does not report new_entries_posted (#8817)
    expect(
      resolveConfirmationStatus(
        { ledgerFingerprint: receiptOnlyFp, briefSha256: sha2, ledgerEntriesFingerprint: efp1 },
        { ledgerFingerprint: fp1, briefSha256: sha1, ledgerEntriesFingerprint: efp1 },
      ),
    ).toEqual({
      confirmationStatus: 'invalidated',
      invalidatedReason: 'filing_receipts_changed',
    });
    // Non-ledger brief edit (e.g. input_vat_check not_deductible) invalidates via briefSha256 (#8817)
    expect(
      resolveConfirmationStatus(
        { ledgerFingerprint: fp1, briefSha256: sha2, ledgerEntriesFingerprint: efp1 },
        { ledgerFingerprint: fp1, briefSha256: sha1, ledgerEntriesFingerprint: efp1 },
      ),
    ).toEqual({
      confirmationStatus: 'invalidated',
      invalidatedReason: 'brief_changed',
    });
  });

  it('scopes relevant tax filing receipt periods to month, quarter, and year (#8817)', () => {
    expect(relevantReceiptPeriodsForMonth('2026-05')).toEqual(['2026-05', '2026-Q2', '2026']);
    expect(relevantReceiptPeriodsForMonth('2026-01')).toEqual(['2026-01', '2026-Q1', '2026']);
    expect(relevantReceiptPeriodsForMonth('2026-12')).toEqual(['2026-12', '2026-Q4', '2026']);
  });

  it('builds opaque, seller- and template-distinguishing carry-forward invoice refs without clear-text MST (#8817)', () => {
    const sellerA = portalInvoiceCarryForwardSourceRef('purchase', '2026-04', {
      sellerTaxCode: '0101234567',
      template: '1',
      series: 'C26TAA',
      number: '0000123',
    });
    const sellerASame = portalInvoiceCarryForwardSourceRef('purchase', '2026-04', {
      sellerTaxCode: '0101234567',
      template: null,
      series: '1C26TAA',
      number: '123',
    });
    const sellerB = portalInvoiceCarryForwardSourceRef('purchase', '2026-04', {
      sellerTaxCode: '0309876543',
      template: '1',
      series: 'C26TAA',
      number: '0000123',
    });
    const sellerADifferentTemplate = portalInvoiceCarryForwardSourceRef('purchase', '2026-04', {
      sellerTaxCode: '0101234567',
      template: '2',
      series: 'C26TAA',
      number: '0000123',
    });

    expect(sellerA).toMatch(/^purchase:2026-04:[0-9a-f]{24}$/);
    expect(sellerA).not.toContain('0101234567');
    expect(sellerA).not.toContain('C26TAA');
    // Duplicate rows of the same invoice (including embedded template digit & leading zeros) deduplicate
    expect(sellerA).toBe(sellerASame);
    // Distinct sellers or distinct templates produce distinct opaque references
    expect(sellerA).not.toBe(sellerB);
    expect(sellerA).not.toBe(sellerADifferentTemplate);
  });

  it('produces deterministic 64-hex SHA-256 briefSha256 over snapshot', () => {
    const snapshot: OwnerTaxBriefSnapshot = {
      period: '2026-05',
      legalEntityId: '00000000-0000-0000-0000-000000000001',
      entityKind: 'company',
      regime: 'tt133',
      vat: {
        taxableBase: '100000000',
        outputVat: '10000000',
        inputVat: '3000000',
        carriedIn: '0',
        deductible: '3000000',
        ledger3331Balance: '10000000',
        ledger133Balance: '3000000',
        payable: '7000000',
      },
      cit: {
        householdExempt: false,
        quarter: '2026-Q2',
        ratePercent: '20',
        taxableBase: '25000000',
        estimatedQuarter: '5000000',
        ledger3334Balance: '5000000',
        payable: '5000000',
      },
      pit: { ledger3335Balance: '1200000', payable: '1200000' },
      fct: { ledger33382Balance: '800000', payable: '800000' },
      totalTaxPayable: '14000000',
      risk: {
        score: 100,
        riskBand: 'low_risk',
        hardBlockers: 0,
        highCount: 0,
        mediumCount: 0,
        lowCount: 0,
        requiredRiskLevel: 'R2',
      },
      ledgerFingerprint: 'a'.repeat(64),
    };
    const h1 = computeBriefSha256(snapshot);
    const h2 = computeBriefSha256({ ...snapshot });
    const h3 = computeBriefSha256({ ...snapshot, totalTaxPayable: '14000001' });
    const hWithEntriesFp = computeBriefSha256({ ...snapshot, ledgerEntriesFingerprint: 'e'.repeat(64) });
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).toBe(h2);
    expect(hWithEntriesFp).toBe(h1);
    expect(h3).not.toBe(h1);
    expect(computeBriefSha256({ ...snapshot, vat: { ...snapshot.vat, taxableBase: '100000001' } })).not.toBe(h1);
  });

  it('computes canonical decimal.js taxableBase values for VAT and CIT (#11955)', () => {
    expect(computeVatTaxableBase('25000000.00')).toBe('25000000');
    expect(computeVatTaxableBase('1234567.50')).toBe('1234567.5');
    expect(computeVatTaxableBase('0.00')).toBe('0');
    expect(computeVatTaxableBase('-500000.00')).toBe('-500000');

    expect(computeCitTaxableBase('10000000.00')).toBe('10000000');
    expect(computeCitTaxableBase('1500000.25')).toBe('1500000.25');
    expect(computeCitTaxableBase('0')).toBe('0');
    expect(computeCitTaxableBase('-4500000')).toBe('0');
  });
});
