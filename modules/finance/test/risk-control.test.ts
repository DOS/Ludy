// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for MISA-style Risk Control pure domain logic (Wave 70a, Issue #8125; Audit A9, Issue #8259).
import { describe, expect, it } from 'vitest';
import {
  RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
  RISK_CONTROL_LEGACY_THRESHOLD_CITATION,
} from '@ludy/kernel-contract';
import {
  evaluateRiskControlSummary,
  findDuplicateSupplierInvoices,
  findHighValueMissingTaxCode,
  findStalePendingProposals,
  normalizeRiskInvoiceNumber,
  resolveRiskControlDocVnd,
  resolveRiskControlThreshold,
  type RiskControlProposalInput,
  type RiskControlPurchaseDocInput,
} from '../src/domain/risk-control.ts';

const LE_ID = '00000000-0000-4000-8000-000000000001';
const PARTY_A = '00000000-0000-4000-8000-000000000010';
const PARTY_B = '00000000-0000-4000-8000-000000000020';

describe('normalizeRiskInvoiceNumber', () => {
  it('trims, uppercases, and strips internal whitespace', () => {
    expect(normalizeRiskInvoiceNumber('  hd 00123  ')).toBe('HD00123');
    expect(normalizeRiskInvoiceNumber('   ')).toBe('');
  });
});

describe('resolveRiskControlThreshold', () => {
  it('applies 5,000,000 VND from 2025-07-01 with Law 48/2024/QH15 & Decree 181/2025/ND-CP citation', () => {
    expect(resolveRiskControlThreshold('2025-07-01')).toEqual({
      amount: '5000000',
      citation: RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
    });
    expect(resolveRiskControlThreshold('2026-08')).toEqual({
      amount: '5000000',
      citation: RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
    });
  });

  it('applies 20,000,000 VND prior to 2025-07-01 with Decree 209/2013 & Circular 219/2013 citation', () => {
    expect(resolveRiskControlThreshold('2025-06-30')).toEqual({
      amount: '20000000',
      citation: RISK_CONTROL_LEGACY_THRESHOLD_CITATION,
    });
    expect(resolveRiskControlThreshold('2025-06')).toEqual({
      amount: '20000000',
      citation: RISK_CONTROL_LEGACY_THRESHOLD_CITATION,
    });
  });

  it('respects explicit override thresholds', () => {
    expect(resolveRiskControlThreshold('2026-08', '10000000')).toEqual({
      amount: '10000000',
      citation: 'Custom threshold override',
    });
  });
});

describe('resolveRiskControlDocVnd', () => {
  const baseDoc = {
    documentId: '00000000-0000-4000-8000-000000000901',
    partyId: PARTY_A,
    partyName: 'NCC FX',
    invoiceNumber: 'FX-01',
    invoiceDate: '2026-08-10',
    taxCode: null,
  };

  it('normalizes VND amounts directly', () => {
    expect(
      resolveRiskControlDocVnd({ ...baseDoc, currency: 'vnd', total: '12500000.0000' }),
    ).toEqual({
      currency: 'VND',
      total: '12500000',
      totalVnd: '12500000',
      exchangeRate: null,
      missingExchangeRate: false,
    });
  });

  it('converts foreign-currency amounts via decimal.js exchangeRate', () => {
    expect(
      resolveRiskControlDocVnd({ ...baseDoc, currency: 'usd', total: '200.5', exchangeRate: '25450' }),
    ).toEqual({
      currency: 'USD',
      total: '200.5',
      totalVnd: '5102725',
      exchangeRate: '25450',
      missingExchangeRate: false,
    });
  });

  it('uses authoritative booked totalVnd when present alongside a valid exchangeRate', () => {
    expect(
      resolveRiskControlDocVnd({
        ...baseDoc,
        currency: 'USD',
        total: '200',
        exchangeRate: '25450',
        totalVnd: '5090001',
      }),
    ).toEqual({
      currency: 'USD',
      total: '200',
      totalVnd: '5090001',
      exchangeRate: '25450',
      missingExchangeRate: false,
    });
  });

  it('flags missing or invalid exchange rates on non-VND invoices instead of treating them as VND', () => {
    expect(
      resolveRiskControlDocVnd({ ...baseDoc, currency: 'USD', total: '1000', exchangeRate: null }),
    ).toEqual({
      currency: 'USD',
      total: '1000',
      totalVnd: null,
      exchangeRate: null,
      missingExchangeRate: true,
    });
    expect(
      resolveRiskControlDocVnd({ ...baseDoc, currency: 'EUR', total: '500', exchangeRate: '0' }),
    ).toEqual({
      currency: 'EUR',
      total: '500',
      totalVnd: null,
      exchangeRate: null,
      missingExchangeRate: true,
    });
  });
});

describe('findDuplicateSupplierInvoices', () => {
  it('groups non-voided supplier invoices sharing (partyId, normalizedInvoiceNumber) and ignores voided docs', () => {
    const docs: RiskControlPurchaseDocInput[] = [
      {
        documentId: '00000000-0000-4000-8000-000000000101',
        partyId: PARTY_A,
        partyName: 'NCC A',
        invoiceNumber: ' 000123 ',
        invoiceDate: '2026-08-05',
        total: '12500000',
        currency: 'VND',
        taxCode: '0312345678',
      },
      {
        documentId: '00000000-0000-4000-8000-000000000102',
        partyId: PARTY_A,
        partyName: 'NCC A',
        invoiceNumber: '000 123',
        invoiceDate: '2026-08-12',
        total: '12500000.5',
        currency: 'VND',
        taxCode: '0312345678',
      },
      {
        documentId: '00000000-0000-4000-8000-000000000103',
        partyId: PARTY_A,
        partyName: 'NCC A',
        invoiceNumber: '000123',
        invoiceDate: '2026-08-15',
        total: '5000000',
        currency: 'VND',
        taxCode: '0312345678',
        voided: true,
      },
      {
        documentId: '00000000-0000-4000-8000-000000000104',
        partyId: PARTY_B,
        partyName: 'NCC B',
        invoiceNumber: '000123',
        invoiceDate: '2026-08-10',
        total: '9000000',
        currency: 'VND',
        taxCode: '0399999990',
      },
    ];

    const groups = findDuplicateSupplierInvoices(docs);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toEqual({
      partyId: PARTY_A,
      partyName: 'NCC A',
      normalizedInvoiceNumber: '000123',
      invoiceNumberDisplay: '000123',
      count: 2,
      totalAmount: '25000000.5',
      hasMissingExchangeRate: false,
      documentIds: [
        '00000000-0000-4000-8000-000000000101',
        '00000000-0000-4000-8000-000000000102',
      ],
      latestInvoiceDate: '2026-08-12',
      severity: 'high',
    });
  });

  it('sums duplicate foreign-currency invoices in VND and flags groups with missing FX rates', () => {
    const docs: RiskControlPurchaseDocInput[] = [
      {
        documentId: '00000000-0000-4000-8000-000000000111',
        partyId: PARTY_A,
        partyName: 'NCC USD',
        invoiceNumber: 'USD-99',
        invoiceDate: '2026-08-05',
        total: '100',
        currency: 'USD',
        exchangeRate: '25000',
        taxCode: '0312345678',
      },
      {
        documentId: '00000000-0000-4000-8000-000000000112',
        partyId: PARTY_A,
        partyName: 'NCC USD',
        invoiceNumber: 'USD-99',
        invoiceDate: '2026-08-06',
        total: '100',
        currency: 'USD',
        exchangeRate: null,
        taxCode: '0312345678',
      },
    ];

    const groups = findDuplicateSupplierInvoices(docs);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.totalAmount).toBe('2500000');
    expect(groups[0]?.hasMissingExchangeRate).toBe(true);
  });
});

describe('findHighValueMissingTaxCode', () => {
  it('flags post-2025-07-01 purchases >= 5,000,000 VND (and legacy pre-2025-07-01 >= 20,000,000 VND) missing taxCode', () => {
    const docs: RiskControlPurchaseDocInput[] = [
      {
        documentId: '00000000-0000-4000-8000-000000000201',
        partyId: PARTY_A,
        partyName: 'NCC Thiếu MST 5M',
        invoiceNumber: 'INV-5M',
        invoiceDate: '2026-08-08',
        total: '5000000',
        currency: 'VND',
        taxCode: null,
      },
      {
        documentId: '00000000-0000-4000-8000-000000000202',
        partyId: PARTY_A,
        partyName: 'NCC Thiếu MST 25M',
        invoiceNumber: 'INV-25M',
        invoiceDate: '2026-08-14',
        total: '25500000',
        currency: 'VND',
        taxCode: '   ',
      },
      {
        documentId: '00000000-0000-4000-8000-000000000203',
        partyId: PARTY_A,
        partyName: 'NCC Dưới ngưỡng 5M',
        invoiceNumber: 'INV-4.99M',
        invoiceDate: '2026-08-13',
        total: '4999999.99',
        currency: 'VND',
        taxCode: null,
      },
      {
        documentId: '00000000-0000-4000-8000-000000000204',
        partyId: PARTY_B,
        partyName: 'NCC Có MST',
        invoiceNumber: 'INV-50M',
        invoiceDate: '2026-08-14',
        total: '50000000',
        currency: 'VND',
        taxCode: '0311111110',
      },
      {
        documentId: '00000000-0000-4000-8000-000000000205',
        partyId: PARTY_A,
        partyName: 'NCC Đã hủy',
        invoiceNumber: 'INV-VOID',
        invoiceDate: '2026-08-14',
        total: '40000000',
        currency: 'VND',
        taxCode: null,
        voided: true,
      },
      {
        documentId: '00000000-0000-4000-8000-000000000206',
        partyId: PARTY_A,
        partyName: 'NCC Kỳ cũ 19M',
        invoiceNumber: 'INV-LEGACY-19M',
        invoiceDate: '2025-06-29',
        total: '19999999.99',
        currency: 'VND',
        taxCode: null,
      },
      {
        documentId: '00000000-0000-4000-8000-000000000207',
        partyId: PARTY_A,
        partyName: 'NCC Kỳ cũ 20M',
        invoiceNumber: 'INV-LEGACY-20M',
        invoiceDate: '2025-06-30',
        total: '20000000',
        currency: 'VND',
        taxCode: null,
      },
    ];

    const items = findHighValueMissingTaxCode(docs);
    expect(items.map((item) => item.documentId)).toEqual([
      '00000000-0000-4000-8000-000000000202',
      '00000000-0000-4000-8000-000000000201',
      '00000000-0000-4000-8000-000000000207',
    ]);
    expect(items[0]?.severity).toBe('high');
    expect(items[0]?.total).toBe('25500000');
    expect(items[0]?.totalVnd).toBe('25500000');
    expect(items[0]?.appliedThresholdVnd).toBe('5000000');
    expect(items[0]?.thresholdCitation).toBe(RISK_CONTROL_CURRENT_THRESHOLD_CITATION);

    expect(items[2]?.appliedThresholdVnd).toBe('20000000');
    expect(items[2]?.thresholdCitation).toBe(RISK_CONTROL_LEGACY_THRESHOLD_CITATION);
  });

  it('aggregates same-day split purchases from one supplier missing taxCode against the 5M/20M threshold (#8358)', () => {
    const docs: RiskControlPurchaseDocInput[] = [
      // 2 x 3M VND = 6M VND >= 5M on 2026-08-15 -> both flagged
      {
        documentId: '00000000-0000-4000-8000-000000000301',
        partyId: PARTY_A,
        partyName: 'NCC Tach Hoa Don',
        invoiceNumber: 'SPLIT-1',
        invoiceDate: '2026-08-15',
        total: '3000000',
        currency: 'VND',
        taxCode: null,
      },
      {
        documentId: '00000000-0000-4000-8000-000000000302',
        partyId: PARTY_A,
        partyName: 'NCC Tach Hoa Don',
        invoiceNumber: 'SPLIT-2',
        invoiceDate: '2026-08-15',
        total: '3000000',
        currency: 'VND',
        taxCode: '   ',
      },
      // Different supplier same day (3M < 5M) -> ignored
      {
        documentId: '00000000-0000-4000-8000-000000000303',
        partyId: PARTY_B,
        partyName: 'NCC Khac',
        invoiceNumber: 'OTHER-1',
        invoiceDate: '2026-08-15',
        total: '3000000',
        currency: 'VND',
        taxCode: null,
      },
      // Same supplier next day (3M + 3M voided = 3M < 5M) -> ignored
      {
        documentId: '00000000-0000-4000-8000-000000000304',
        partyId: PARTY_A,
        partyName: 'NCC Tach Hoa Don',
        invoiceNumber: 'NEXT-1',
        invoiceDate: '2026-08-16',
        total: '3000000',
        currency: 'VND',
        taxCode: null,
      },
      {
        documentId: '00000000-0000-4000-8000-000000000305',
        partyId: PARTY_A,
        partyName: 'NCC Tach Hoa Don',
        invoiceNumber: 'NEXT-VOID',
        invoiceDate: '2026-08-16',
        total: '3000000',
        currency: 'VND',
        taxCode: null,
        voided: true,
      },
      // Pre-2025-07-01: 2 x 3M = 6M < 20M -> ignored
      {
        documentId: '00000000-0000-4000-8000-000000000306',
        partyId: PARTY_A,
        partyName: 'NCC Cu',
        invoiceNumber: 'LEG-1',
        invoiceDate: '2025-06-15',
        total: '3000000',
        currency: 'VND',
        taxCode: null,
      },
      {
        documentId: '00000000-0000-4000-8000-000000000307',
        partyId: PARTY_A,
        partyName: 'NCC Cu',
        invoiceNumber: 'LEG-2',
        invoiceDate: '2025-06-15',
        total: '3000000',
        currency: 'VND',
        taxCode: null,
      },
    ];

    const items = findHighValueMissingTaxCode(docs);
    expect(items.map((item) => item.documentId)).toEqual([
      '00000000-0000-4000-8000-000000000301',
      '00000000-0000-4000-8000-000000000302',
    ]);
  });

  it('evaluates foreign-currency invoices in VND equivalent and flags missing exchange rates conservatively', () => {
    const docs: RiskControlPurchaseDocInput[] = [
      {
        // 200 USD * 25,450 = 5,090,000 VND >= 5,000,000 VND -> flagged
        documentId: '00000000-0000-4000-8000-000000000211',
        partyId: PARTY_A,
        partyName: 'Foreign Vendor Over',
        invoiceNumber: 'USD-200',
        invoiceDate: '2026-08-14',
        total: '200',
        currency: 'USD',
        exchangeRate: '25450',
        taxCode: null,
      },
      {
        // 100 USD * 25,450 = 2,545,000 VND < 5,000,000 VND -> ignored
        documentId: '00000000-0000-4000-8000-000000000212',
        partyId: PARTY_A,
        partyName: 'Foreign Vendor Under',
        invoiceNumber: 'USD-100',
        invoiceDate: '2026-08-12',
        total: '100',
        currency: 'USD',
        exchangeRate: '25450',
        taxCode: null,
      },
      {
        // 50 USD with missing exchange rate -> flagged with missingExchangeRate=true (never compared as 50 VND)
        documentId: '00000000-0000-4000-8000-000000000213',
        partyId: PARTY_A,
        partyName: 'Foreign Vendor No Rate',
        invoiceNumber: 'USD-50-NORATE',
        invoiceDate: '2026-08-13',
        total: '50',
        currency: 'USD',
        exchangeRate: null,
        taxCode: null,
      },
    ];

    const items = findHighValueMissingTaxCode(docs);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      documentId: '00000000-0000-4000-8000-000000000211',
      currency: 'USD',
      total: '5090000',
      foreignTotal: '200',
      totalVnd: '5090000',
      exchangeRate: '25450',
      missingExchangeRate: false,
      appliedThresholdVnd: '5000000',
      severity: 'high',
    });
    expect(items[1]).toMatchObject({
      documentId: '00000000-0000-4000-8000-000000000213',
      currency: 'USD',
      total: '50',
      foreignTotal: '50',
      totalVnd: null,
      exchangeRate: null,
      missingExchangeRate: true,
      appliedThresholdVnd: '5000000',
      severity: 'high',
    });
  });
});

describe('findStalePendingProposals', () => {
  it('detects finance.* proposals aged >= staleDays and ignores non-finance or fresh proposals', () => {
    const proposals: RiskControlProposalInput[] = [
      {
        proposalId: '00000000-0000-4000-8000-000000000301',
        command: 'finance.purchase.record',
        title: 'Hóa đơn mua cũ',
        createdAt: '2026-08-01T00:00:00.000Z',
      },
      {
        proposalId: '00000000-0000-4000-8000-000000000302',
        command: 'finance.voucher.record',
        title: 'Phiếu chi mới',
        createdAt: '2026-08-12T00:00:00.000Z',
      },
      {
        proposalId: '00000000-0000-4000-8000-000000000303',
        command: 'hr.payroll.post',
        title: 'Bảng lương không thuộc finance',
        createdAt: '2026-07-01T00:00:00.000Z',
      },
    ];

    const stale = findStalePendingProposals(proposals, '2026-08-15T00:00:00.000Z', 7);
    expect(stale).toEqual([
      {
        proposalId: '00000000-0000-4000-8000-000000000301',
        command: 'finance.purchase.record',
        title: 'Hóa đơn mua cũ',
        createdAt: '2026-08-01T00:00:00.000Z',
        ageDays: 14,
        severity: 'medium',
      },
    ]);
  });
});

describe('evaluateRiskControlSummary', () => {
  it('returns clean when there are zero findings and results are not truncated', () => {
    const summary = evaluateRiskControlSummary({
      legalEntityId: LE_ID,
      month: '2026-08',
      purchaseDocs: [],
      pendingProposals: [],
      asOfIso: '2026-08-15T00:00:00.000Z',
    });
    expect(summary.status).toBe('clean');
    expect(summary.truncated).toBe(false);
    expect(summary.purchaseInvoicesTruncated).toBe(false);
    expect(summary.staleProposalsTruncated).toBe(false);
    expect(summary.scannedPurchaseInvoices).toBe(0);
    expect(summary.totalPurchaseInvoices).toBe(0);
    expect(summary.highValueThresholdVnd).toBe('5000000');
    expect(summary.thresholdCitation).toBe(RISK_CONTROL_CURRENT_THRESHOLD_CITATION);
    expect(summary.totalFindings).toBe(0);
    expect(summary.severityCounts).toEqual({ high: 0, medium: 0, low: 0 });
  });

  it('never reports clean when purchase invoices or stale proposals are truncated past the scan cap', () => {
    const summary = evaluateRiskControlSummary({
      legalEntityId: LE_ID,
      month: '2026-08',
      purchaseDocs: [],
      pendingProposals: [],
      totalPurchaseInvoices: 245,
      totalStaleProposals: 0,
      asOfIso: '2026-08-15T00:00:00.000Z',
    });
    expect(summary.totalFindings).toBe(0);
    expect(summary.truncated).toBe(true);
    expect(summary.purchaseInvoicesTruncated).toBe(true);
    expect(summary.scannedPurchaseInvoices).toBe(0);
    expect(summary.totalPurchaseInvoices).toBe(245);
    expect(summary.status).toBe('attention');

    const proposalTruncatedSummary = evaluateRiskControlSummary({
      legalEntityId: LE_ID,
      month: '2025-06',
      purchaseDocs: [],
      pendingProposals: [],
      totalPurchaseInvoices: 0,
      totalStaleProposals: 205,
      asOfIso: '2025-06-30T00:00:00.000Z',
    });
    expect(proposalTruncatedSummary.truncated).toBe(true);
    expect(proposalTruncatedSummary.staleProposalsTruncated).toBe(true);
    expect(proposalTruncatedSummary.status).toBe('attention');
    expect(proposalTruncatedSummary.highValueThresholdVnd).toBe('20000000');
    expect(proposalTruncatedSummary.thresholdCitation).toBe(RISK_CONTROL_LEGACY_THRESHOLD_CITATION);
  });

  it('returns attention when only medium-severity stale proposals exist', () => {
    const summary = evaluateRiskControlSummary({
      legalEntityId: LE_ID,
      month: '2026-08',
      purchaseDocs: [],
      pendingProposals: [
        {
          proposalId: '00000000-0000-4000-8000-000000000301',
          command: 'finance.purchase.record',
          title: 'Đề xuất treo',
          createdAt: '2026-08-01T00:00:00.000Z',
        },
      ],
      asOfIso: '2026-08-15T00:00:00.000Z',
    });
    expect(summary.status).toBe('attention');
    expect(summary.totalFindings).toBe(1);
    expect(summary.severityCounts).toEqual({ high: 0, medium: 1, low: 0 });
  });

  it('returns critical when high-severity findings exist', () => {
    const summary = evaluateRiskControlSummary({
      legalEntityId: LE_ID,
      month: '2026-08',
      purchaseDocs: [
        {
          documentId: '00000000-0000-4000-8000-000000000401',
          partyId: PARTY_A,
          partyName: 'NCC A',
          invoiceNumber: 'INV-1',
          invoiceDate: '2026-08-10',
          total: '21000000',
          currency: 'VND',
          taxCode: null,
        },
      ],
      pendingProposals: [
        {
          proposalId: '00000000-0000-4000-8000-000000000301',
          command: 'finance.purchase.record',
          title: 'Đề xuất treo',
          createdAt: '2026-08-01T00:00:00.000Z',
        },
      ],
      asOfIso: '2026-08-15T00:00:00.000Z',
    });
    expect(summary.status).toBe('critical');
    expect(summary.totalFindings).toBe(2);
    expect(summary.severityCounts).toEqual({ high: 1, medium: 1, low: 0 });
  });

  it('omits VN Decree 181 5M/20M VND threshold semantics for Global packs while preserving duplicates and stale proposals in bookCurrency (#12644)', () => {
    expect(resolveRiskControlThreshold('2026-08', undefined, 'global')).toEqual({
      amount: '0',
      citation: '',
    });
    expect(resolveRiskControlThreshold('2025-06', undefined, 'global')).toEqual({
      amount: '0',
      citation: '',
    });
    expect(resolveRiskControlThreshold('2026-08', '10000', 'global')).toEqual({
      amount: '10000',
      citation: 'Custom threshold override',
    });

    const usdDocs: RiskControlPurchaseDocInput[] = [
      {
        documentId: '00000000-0000-4000-8000-000000000701',
        partyId: PARTY_A,
        partyName: 'Acme Cloud Services LLC',
        invoiceNumber: 'INV-US-100',
        invoiceDate: '2026-11-05',
        total: '1250.25',
        currency: 'USD',
        taxCode: null,
      },
      {
        documentId: '00000000-0000-4000-8000-000000000702',
        partyId: PARTY_A,
        partyName: 'Acme Cloud Services LLC',
        invoiceNumber: 'inv-us-100',
        invoiceDate: '2026-11-09',
        total: '1250.50',
        currency: 'USD',
        taxCode: null,
      },
      {
        documentId: '00000000-0000-4000-8000-000000000703',
        partyId: PARTY_B,
        partyName: 'Euro Hosting GmbH',
        invoiceNumber: 'EU-55',
        invoiceDate: '2026-11-12',
        total: '50000',
        currency: 'EUR',
        exchangeRate: '1.1',
        taxCode: null,
      },
    ];

    expect(
      findHighValueMissingTaxCode(usdDocs, undefined, {
        bookCurrency: 'USD',
        localizationPack: 'global',
      }),
    ).toEqual([]);

    const summary = evaluateRiskControlSummary({
      legalEntityId: LE_ID,
      month: '2026-11',
      purchaseDocs: usdDocs,
      pendingProposals: [
        {
          proposalId: '00000000-0000-4000-8000-000000000710',
          command: 'finance.purchase.record',
          title: 'Pending vendor bill approval',
          createdAt: '2026-11-01T00:00:00.000Z',
        },
      ],
      asOfIso: '2026-11-15T00:00:00.000Z',
      bookCurrency: 'USD',
      localizationPack: 'global',
    });

    expect(summary.highValueThresholdVnd).toBe('0');
    expect(summary.thresholdCitation).toBe('');
    expect(summary.highValueMissingTaxCode).toEqual([]);
    expect(summary.duplicateInvoices).toHaveLength(1);
    expect(summary.duplicateInvoices[0]?.totalAmount).toBe('2500.75');
    expect(summary.stalePendingProposals).toHaveLength(1);
    expect(summary.status).toBe('critical');
    expect(summary.severityCounts).toEqual({ high: 1, medium: 1, low: 0 });
    expect(summary.totalFindings).toBe(2);
  });

  it('marks Global pack summaries clean when zero duplicates, zero stale proposals, and not truncated (#12644)', () => {
    const cleanGlobal = evaluateRiskControlSummary({
      legalEntityId: LE_ID,
      month: '2026-11',
      purchaseDocs: [
        {
          documentId: '00000000-0000-4000-8000-000000000801',
          partyId: PARTY_A,
          partyName: 'UK Logistics Ltd',
          invoiceNumber: 'UK-2026-01',
          invoiceDate: '2026-11-10',
          total: '8500.00',
          currency: 'GBP',
          taxCode: null,
        },
      ],
      pendingProposals: [],
      asOfIso: '2026-11-15T00:00:00.000Z',
      bookCurrency: 'GBP',
      localizationPack: 'global',
    });

    expect(cleanGlobal.status).toBe('clean');
    expect(cleanGlobal.highValueThresholdVnd).toBe('0');
    expect(cleanGlobal.thresholdCitation).toBe('');
    expect(cleanGlobal.highValueMissingTaxCode).toEqual([]);
    expect(cleanGlobal.totalFindings).toBe(0);
  });
});
