// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pure party balance confirmation helpers (issue #6815).
import { describe, expect, it } from 'vitest';
import {
  buildConfirmationOpenInvoices,
  buildConfirmationWording,
  computeBalanceSummary,
  derivePartyRole,
  resolveConfirmationAccount,
} from '../src/domain/party-balance-confirmation.ts';

describe('party balance confirmation domain helpers (#6815)', () => {
  it('derives party role from receivable and payable activity', () => {
    expect(derivePartyRole({ hasReceivableActivity: true, hasPayableActivity: false })).toBe('customer');
    expect(derivePartyRole({ hasReceivableActivity: false, hasPayableActivity: true })).toBe('supplier');
    expect(derivePartyRole({ hasReceivableActivity: true, hasPayableActivity: true })).toBe('both');
    expect(derivePartyRole({ hasReceivableActivity: false, hasPayableActivity: false })).toBe('customer');
  });

  it('resolves explicit account override or auto-derives from activity and larger balance', () => {
    expect(resolveConfirmationAccount('331', { hasReceivableActivity: true, hasPayableActivity: false })).toBe('331');
    expect(resolveConfirmationAccount(undefined, { hasReceivableActivity: false, hasPayableActivity: true })).toBe('331');
    expect(resolveConfirmationAccount(undefined, { hasReceivableActivity: true, hasPayableActivity: false })).toBe('131');
    expect(
      resolveConfirmationAccount(undefined, {
        hasReceivableActivity: true,
        hasPayableActivity: true,
        receivableClosing: '5000000',
        payableClosing: '-12000000',
      }),
    ).toBe('331');
    expect(
      resolveConfirmationAccount(undefined, {
        hasReceivableActivity: true,
        hasPayableActivity: true,
        receivableClosing: '15000000',
        payableClosing: '-12000000',
      }),
    ).toBe('131');
  });

  it('computes opening, period turnover, and closing balances accurately with decimal.js', () => {
    const summary = computeBalanceSummary({
      openingDebit: '10000000.50',
      openingCredit: '2000000.25',
      periodDebit: '5000000',
      periodCredit: '3500000.25',
      closingDebit: '15000000.50',
      closingCredit: '5500000.50',
    });
    expect(summary).toEqual({
      openingBalance: '8000000.25',
      periodDebit: '5000000',
      periodCredit: '3500000.25',
      closingBalance: '9500000',
    });
  });

  it('throws if closing totals do not equal opening + debit - credit', () => {
    expect(() =>
      computeBalanceSummary({
        openingDebit: '100',
        openingCredit: '0',
        periodDebit: '50',
        periodCredit: '20',
        closingDebit: '150',
        closingCredit: '10',
      }),
    ).toThrow(/mismatch/i);
  });

  it('allocates open 131 sales invoices newest-first with partial settlement and unlinked balance', () => {
    const res = buildConfirmationOpenInvoices({
      accountCode: '131',
      closingBalance: '18000000',
      asOfDate: '2026-12-31',
      receivableTermsDays: 30,
      documents: [
        { id: 'doc-1', series: 'C26TAA', number: '0001', date: '2026-10-01', total: '10000000', currency: 'VND' },
        { id: 'doc-2', series: 'C26TAA', number: '0002', date: '2026-12-15', total: '12000000', currency: 'VND' },
      ],
    });
    expect(res.unlinkedBalance).toBe('0');
    expect(res.openInvoices).toEqual([
      {
        id: 'doc-1',
        series: 'C26TAA',
        number: '0001',
        date: '2026-10-01',
        dueDate: '2026-10-31',
        dueDateEstimated: true,
        currency: 'VND',
        total: '10000000',
        settled: '4000000',
        remaining: '6000000',
      },
      {
        id: 'doc-2',
        series: 'C26TAA',
        number: '0002',
        date: '2026-12-15',
        dueDate: '2027-01-14',
        dueDateEstimated: true,
        currency: 'VND',
        total: '12000000',
        settled: '0',
        remaining: '12000000',
      },
    ]);
  });

  it('allocates open 331 purchase invoices and reports unlinked balance when closing exceeds invoices', () => {
    const res = buildConfirmationOpenInvoices({
      accountCode: '331',
      closingBalance: '-25000000',
      asOfDate: '2026-12-31',
      documents: [
        { id: 'po-1', series: 'K26TBB', number: '0042', date: '2026-12-10', dueDate: '2027-01-09', total: '20000000', currency: 'VND' },
      ],
    });
    expect(res.openInvoices).toEqual([
      {
        id: 'po-1',
        series: 'K26TBB',
        number: '0042',
        date: '2026-12-10',
        dueDate: '2027-01-09',
        dueDateEstimated: false,
        currency: 'VND',
        total: '20000000',
        settled: '0',
        remaining: '20000000',
      },
    ]);
    expect(res.unlinkedBalance).toBe('5000000');
  });

  it('returns empty open invoices and zero unlinked balance for zero or opposite-side closing balance', () => {
    expect(
      buildConfirmationOpenInvoices({
        accountCode: '131',
        closingBalance: '0',
        asOfDate: '2026-12-31',
        documents: [{ id: 'd1', series: 'C26', number: '1', date: '2026-12-01', total: '5000000', currency: 'VND' }],
      }),
    ).toEqual({ openInvoices: [], unlinkedBalance: '0' });

    expect(
      buildConfirmationOpenInvoices({
        accountCode: '131',
        closingBalance: '-3000000',
        asOfDate: '2026-12-31',
        documents: [{ id: 'd1', series: 'C26', number: '1', date: '2026-12-01', total: '5000000', currency: 'VND' }],
      }),
    ).toEqual({ openInvoices: [], unlinkedBalance: '0' });

    expect(
      buildConfirmationOpenInvoices({
        accountCode: '331',
        closingBalance: '4000000',
        asOfDate: '2026-12-31',
        documents: [{ id: 'p1', series: 'K26', number: '1', date: '2026-12-01', total: '5000000', currency: 'VND' }],
      }),
    ).toEqual({ openInvoices: [], unlinkedBalance: '0' });
  });

  it('builds standard Vietnamese practice wording and two signature blocks', () => {
    const out = buildConfirmationWording({
      accountCode: '131',
      fromDate: '2026-01-01',
      asOfDate: '2026-12-31',
      entityName: 'Công ty TNHH Minh An',
      partyName: 'Công ty Cổ phần Hải Đăng',
    });
    expect(out.wording.title).toBe('BIÊN BẢN ĐỐI CHIẾU CÔNG NỢ');
    expect(out.wording.subtitle).toContain('01/01/2026');
    expect(out.wording.subtitle).toContain('31/12/2026');
    expect(out.wording.subtitle).toContain('131');
    expect(out.wording.practiceNote).toContain('không quy định mẫu biểu bắt buộc');
    expect(out.signatures.entitySide.partyName).toBe('Công ty TNHH Minh An');
    expect(out.signatures.counterpartySide.partyName).toBe('Công ty Cổ phần Hải Đăng');
  });
});
