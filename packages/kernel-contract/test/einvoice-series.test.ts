// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  classifyEInvoiceSeries,
  EINVOICE_EOD_TRANSMISSION_STATES,
  EINVOICE_SERIES_KINDS,
  isEInvoiceEodOverdue,
  zEInvoiceDraft,
  zEInvoiceDraftSummary,
  zEInvoiceEodTransmissionState,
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
      issuedAt: '2026-11-03T10:00:00.000Z',
      eodTransmissionState: 'not_applicable',
      eodTransmittedAt: null,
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

  it('validates EOD transmission states and Vietnam (UTC+7) end-of-day overdue calculation', () => {
    expect(EINVOICE_EOD_TRANSMISSION_STATES).toEqual(['not_applicable', 'pending_eod', 'transmitted', 'failed']);
    expect(zEInvoiceEodTransmissionState.safeParse('pending_eod').success).toBe(true);
    expect(zEInvoiceEodTransmissionState.safeParse('unknown').success).toBe(false);

    // Issued at 2026-12-04T16:59:59Z = 2026-12-04 23:59:59+07 (Vietnam issue day: 2026-12-04).
    const base = {
      state: 'issued',
      seriesKind: 'cash_register' as const,
      seriesSymbol: 'C26MSB',
      eodTransmissionState: 'pending_eod' as const,
      issuedAt: '2026-12-04T16:59:59.000Z',
      date: '2026-12-04',
    };
    // Still 23:59:59+07 on 2026-12-04: not overdue.
    expect(isEInvoiceEodOverdue(base, new Date('2026-12-04T16:59:59.999Z'))).toBe(false);
    // 00:00:00+07 on 2026-12-05: overdue.
    expect(isEInvoiceEodOverdue(base, new Date('2026-12-04T17:00:00.000Z'))).toBe(true);

    // Issued at 2026-12-04T17:00:00Z = 2026-12-05 00:00:00+07 (Vietnam issue day: 2026-12-05).
    const nextDay = { ...base, issuedAt: '2026-12-04T17:00:00.000Z', date: '2026-12-05' };
    expect(isEInvoiceEodOverdue(nextDay, new Date('2026-12-05T16:59:59.000Z'))).toBe(false);
    expect(isEInvoiceEodOverdue(nextDay, new Date('2026-12-05T17:00:00.000Z'))).toBe(true);

    // Non-pending, non-issued, and non-cash-register are never overdue.
    expect(isEInvoiceEodOverdue({ ...base, eodTransmissionState: 'transmitted' }, new Date('2026-12-05T17:00:00.000Z'))).toBe(false);
    expect(isEInvoiceEodOverdue({ ...base, eodTransmissionState: 'failed' }, new Date('2026-12-05T17:00:00.000Z'))).toBe(false);
    expect(isEInvoiceEodOverdue({ ...base, eodTransmissionState: 'not_applicable' }, new Date('2026-12-05T17:00:00.000Z'))).toBe(false);
    expect(isEInvoiceEodOverdue({ ...base, seriesKind: 'standard_coded', seriesSymbol: 'C26TSB' }, new Date('2026-12-05T17:00:00.000Z'))).toBe(false);
    expect(isEInvoiceEodOverdue({ ...base, state: 'draft' }, new Date('2026-12-05T17:00:00.000Z'))).toBe(false);
    // Falls back to `date` when `issuedAt` is missing or invalid.
    expect(isEInvoiceEodOverdue({ ...base, issuedAt: null, date: '2026-12-04' }, new Date('2026-12-04T17:00:00.000Z'))).toBe(true);
    expect(isEInvoiceEodOverdue({ ...base, issuedAt: 'invalid', date: null }, new Date('2026-12-04T17:00:00.000Z'))).toBe(false);
  });
});
