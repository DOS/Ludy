// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  classifyEInvoiceSeries,
  EINVOICE_SERIES_KINDS,
  zEInvoiceDraft,
  zEInvoiceDraftSummary,
  zEInvoiceSeriesKind,
} from '../src/index.ts';

const ID = '0190a3c4-0000-7000-8000-000000000001';

describe('e-invoice series classification and draft contract fields', () => {
  it('classifies 6-char and 7-char series strings', () => {
    expect(EINVOICE_SERIES_KINDS).toEqual(['standard_coded', 'non_coded', 'cash_register']);
    expect(classifyEInvoiceSeries('C26TSB')).toBe('standard_coded');
    expect(classifyEInvoiceSeries('1K26TSB')).toBe('non_coded');
    expect(classifyEInvoiceSeries('C26MSB')).toBe('cash_register');
    expect(classifyEInvoiceSeries('bad')).toBeNull();
    expect(zEInvoiceSeriesKind.safeParse('cash_register').success).toBe(true);
    expect(zEInvoiceSeriesKind.safeParse('other').success).toBe(false);
  });

  it('validates seriesSymbol and seriesKind on zEInvoiceDraft and zEInvoiceDraftSummary', () => {
    const draft = zEInvoiceDraft.safeParse({
      id: ID,
      legalEntityId: ID,
      state: 'draft',
      seriesId: ID,
      seriesSymbol: 'C26MSB',
      seriesKind: 'cash_register',
      date: '2026-11-03',
      saleDate: null,
      lateReason: null,
      lateSale: false,
      currency: 'VND',
      buyer: { kind: 'consumer', partyId: null, taxCode: null, name: null, address: null, email: null, identity: null },
      lines: [],
      subtotal: '0',
      vatAmount: '0',
      total: '0',
      createdAt: '2026-11-03T00:00:00.000Z',
      updatedAt: '2026-11-03T00:00:00.000Z',
      issues: [],
      issuedNumber: null,
      errorCode: null,
      correction: null,
    });
    expect(draft.success).toBe(true);

    const summary = zEInvoiceDraftSummary.safeParse({
      id: ID,
      state: 'issued',
      date: '2026-11-03',
      buyerName: 'Bán cho người tiêu dùng',
      buyerIdentity: null,
      total: '110000',
      issueCount: 0,
      issuedNumber: '0000001',
      errorCode: null,
      evidenceStored: true,
      updatedAt: '2026-11-03T00:00:00.000Z',
      buyerKind: 'consumer',
      buyerHasTaxCode: false,
      seriesSymbol: 'K26TSB',
      seriesKind: 'non_coded',
      correction: null,
      correctedBy: null,
      replaced: false,
    });
    expect(summary.success).toBe(true);
  });
});
