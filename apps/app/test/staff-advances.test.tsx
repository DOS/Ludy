// SPDX-License-Identifier: AGPL-3.0-only
// The staff advances card of the Kế toán Tổng quan (#6916): the rows, the empty state, the lines for a balance that names nobody and for persons the company owes, a cut list, the "Hoàn ứng" actions only for the roles that
// may start a voucher, what the two actions start the forms with, and that a copy of a posted voucher (#6897) is unchanged by the optional party and note the settle start adds. Server-rendered, in both languages.
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { StaffAdvances } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { journalCopyOf } from '../src/lib/journal-voucher.ts';
import { settleByCash, settleByJournal } from '../src/lib/staff-advances.ts';
import { voucherCopyOf } from '../src/lib/vouchers.ts';

vi.mock('../src/lib/api.ts', () => ({ orpc: {}, client: {}, queryClient: {}, apiFetch: () => undefined, getCurrentOrg: () => null, errorMessage: String }));

const { StaffAdvancesTable } = await import('../src/routes/staff-advances-card.tsx');

const DATA: StaffAdvances = {
  asOf: '2026-12-06',
  legalEntityId: 'le-1',
  persons: [
    { partyId: 'p-1', name: 'Nguyễn An', balance: '600000', oldestDate: '2026-08-28', daysOpen: 100 },
    { partyId: 'p-2', name: 'Trần Bình', balance: '1000000', oldestDate: '2026-11-06', daysOpen: 30 },
  ],
  total: '1600000',
  unnamed: '0',
  overSettled: { count: 0, total: '0' },
  truncated: false,
};

const render = (locale: 'vi' | 'en', data: StaffAdvances, canSettle = true) =>
  renderToString(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      <StaffAdvancesTable data={data} canSettle={canSettle} onJournal={() => undefined} onCash={() => undefined} />
    </IntlProvider>,
  );

describe('the staff advances card', () => {
  it('shows each person with the balance and the oldest unsettled advance, and no warning about the days', () => {
    const html = render('en', DATA);
    expect((html.match(/data-testid="staff-advances-row"/g) ?? []).length).toBe(2);
    expect(html).toContain('Nguyễn An');
    expect(html).toContain('100 days');
    expect(html).toContain('data-testid="staff-advances-total"');
    expect(html).not.toContain('data-testid="staff-advances-empty"');
    expect(html).not.toContain('data-testid="staff-advances-unnamed"');
    expect(html).not.toContain('data-testid="staff-advances-over-settled"');
    expect(html).not.toContain('data-testid="staff-advances-truncated"');
    // The days are only a number: no threshold, no warning or alert styling.
    expect(html).not.toContain('text-warning');
    expect(html).not.toContain('text-destructive');
  });

  it('offers the two Hoàn ứng actions only to a role that may start a voucher', () => {
    expect((render('en', DATA, true).match(/data-testid="staff-advances-settle-journal"/g) ?? []).length).toBe(2);
    expect((render('en', DATA, true).match(/data-testid="staff-advances-settle-cash"/g) ?? []).length).toBe(2);
    expect(render('en', DATA, false)).not.toContain('staff-advances-settle');
  });

  it('says it in Vietnamese', () => {
    const html = render('vi', DATA);
    expect(html).toContain('Từ 28/08/2026 (100 ngày)');
    expect(html).toContain('Quyết toán bằng chứng từ');
    expect(html).toContain('Nộp lại tiền');
  });

  it('tells a balance that names nobody, the persons the company owes and a cut list', () => {
    const html = render('en', { ...DATA, unnamed: '70', overSettled: { count: 2, total: '30' }, truncated: true });
    expect(html).toContain('data-testid="staff-advances-unnamed"');
    expect(html).toContain('data-testid="staff-advances-over-settled"');
    expect(html).toContain('2 persons have settled or returned more than was advanced');
    expect(html).toContain('data-testid="staff-advances-truncated"');
  });

  it('says the date is not known, not today, for a person none of whose lines was read', () => {
    const html = render('en', { ...DATA, persons: [{ partyId: 'p-3', name: 'Lê Cúc', balance: '9000', oldestDate: null, daysOpen: null }], total: '9000', truncated: true });
    expect(html).toContain('Not known: the list of lines was cut');
    expect(html).not.toContain('0 days');
  });

  it('shows the empty line when nothing is open', () => {
    const html = render('en', { ...DATA, persons: [], total: '0' });
    expect(html).toContain('data-testid="staff-advances-empty"');
    expect(html).not.toContain('data-testid="staff-advances-row"');
    expect(html).not.toContain('data-testid="staff-advances-total"');
  });
});

describe('what the Hoàn ứng actions start the forms with', () => {
  const person = { partyId: 'p-1', balance: '600000' };
  it('starts a journal voucher with a credit on 141 naming the person and an empty line to fill', () => {
    expect(settleByJournal(person, 'Hoàn ứng của An', 'note')).toEqual({
      description: 'Hoàn ứng của An',
      note: 'note',
      lines: [
        { account: '141', debit: '', credit: '600000', partyId: 'p-1' },
        { account: '', debit: '', credit: '' },
      ],
    });
  });
  it('starts a cash receipt from the person with one counter line on 141 for the balance', () => {
    expect(settleByCash(person, 'Thu tiền nộp lại', 'note')).toEqual({ type: 'cash_receipt', cashAccount: '', partyId: 'p-1', personName: '', description: 'Thu tiền nộp lại', note: 'note', lines: [{ account: '141', amount: '600000' }] });
  });
});

describe('a copy of a posted voucher (#6897) without the new optional fields', () => {
  it('has no party and no note on a journal copy', () => {
    const copy = journalCopyOf({ description: 'Chi phí thuê', lines: [{ lineNo: 1, accountCode: '6427', debit: '5000000', credit: '0' }, { lineNo: 2, accountCode: '3388', debit: '0', credit: '5000000' }] });
    expect(copy).toEqual({ description: 'Chi phí thuê', lines: [{ account: '6427', debit: '5000000', credit: '' }, { account: '3388', debit: '', credit: '5000000' }] });
    expect(copy).not.toHaveProperty('note');
    expect(copy.lines.every((l) => !('partyId' in l))).toBe(true);
  });
  it('has no note on a voucher copy', () => {
    const copy = voucherCopyOf({ type: 'cash_receipt', cashAccount: '1111', amount: '1000' }, { lines: [{ lineNo: 1, accountCode: '1111', debit: '1000', credit: '0' }, { lineNo: 2, accountCode: '5111', debit: '0', credit: '1000' }] });
    expect(copy).toEqual({ ok: true, lines: [{ account: '5111', amount: '1000' }] });
  });
});
