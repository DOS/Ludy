// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for MISA-style Risk Control pure domain logic (Wave 70a, Issue #8125).
import { describe, expect, it } from 'vitest';
import {
  evaluateRiskControlSummary,
  findDuplicateSupplierInvoices,
  findHighValueMissingTaxCode,
  findStalePendingProposals,
  normalizeRiskInvoiceNumber,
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
      documentIds: [
        '00000000-0000-4000-8000-000000000101',
        '00000000-0000-4000-8000-000000000102',
      ],
      latestInvoiceDate: '2026-08-12',
      severity: 'high',
    });
  });
});

describe('findHighValueMissingTaxCode', () => {
  it('flags non-voided purchases >= 20,000,000 VND with blank or null taxCode', () => {
    const docs: RiskControlPurchaseDocInput[] = [
      {
        documentId: '00000000-0000-4000-8000-000000000201',
        partyId: PARTY_A,
        partyName: 'NCC Thiếu MST',
        invoiceNumber: 'INV-20M',
        invoiceDate: '2026-08-08',
        total: '20000000',
        currency: 'VND',
        taxCode: null,
      },
      {
        documentId: '00000000-0000-4000-8000-000000000202',
        partyId: PARTY_A,
        partyName: 'NCC Thiếu MST',
        invoiceNumber: 'INV-25M',
        invoiceDate: '2026-08-14',
        total: '25500000',
        currency: 'VND',
        taxCode: '   ',
      },
      {
        documentId: '00000000-0000-4000-8000-000000000203',
        partyId: PARTY_A,
        partyName: 'NCC Dưới ngưỡng',
        invoiceNumber: 'INV-19M',
        invoiceDate: '2026-08-14',
        total: '19999999.99',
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
    ];

    const items = findHighValueMissingTaxCode(docs);
    expect(items.map((item) => item.documentId)).toEqual([
      '00000000-0000-4000-8000-000000000202',
      '00000000-0000-4000-8000-000000000201',
    ]);
    expect(items[0]?.severity).toBe('high');
    expect(items[0]?.total).toBe('25500000');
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
  it('returns clean when there are zero findings', () => {
    const summary = evaluateRiskControlSummary({
      legalEntityId: LE_ID,
      month: '2026-08',
      purchaseDocs: [],
      pendingProposals: [],
      asOfIso: '2026-08-15T00:00:00.000Z',
    });
    expect(summary.status).toBe('clean');
    expect(summary.totalFindings).toBe(0);
    expect(summary.severityCounts).toEqual({ high: 0, medium: 0, low: 0 });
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
});
