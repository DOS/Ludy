// SPDX-License-Identifier: AGPL-3.0-only
// The overdue receivables card of the Kế toán Tổng quan (#6881): the bands and the overdue invoices come from the server, the shares are called a reference that waits for the accountant, a band with no share says so,
// a balance no invoice covers and a cut list are told, and with nothing overdue the empty line shows. Server-rendered, in both languages.
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { ReceivableReview } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({ orpc: {}, client: {}, queryClient: {}, apiFetch: () => undefined, getCurrentOrg: () => null, errorMessage: String }));

const { ReceivableReviewTable } = await import('../src/routes/receivable-review-card.tsx');

const band = (name: ReceivableReview['bands'][number]['band'], count: number, amount: string, percent: string | null, reference: string | null) => ({ band: name, count, amount, referencePercent: percent, referenceAmount: reference });
const DATA: ReceivableReview = {
  asOf: '2026-12-31',
  legalEntityId: 'le-1',
  bands: [band('not_due', 1, '50', null, null), band('under_6_months', 1, '100', null, null), band('months_6_to_12', 1, '1000', '30', '300'), band('years_1_to_2', 0, '0', '50', '0'), band('years_2_to_3', 0, '0', '70', '0'), band('years_3_plus', 1, '8000', '100', '8000')],
  invoices: [
    { documentId: 'd-6', partyId: 'p-1', partyName: 'Khách A', series: 'C26TAA', number: '6', date: '2022-01-01', dueDate: '2022-01-31', amountDue: '8000', daysOverdue: 1795, monthsOverdue: 59, band: 'years_3_plus' },
    { documentId: 'd-3', partyId: 'p-1', partyName: 'Khách A', series: 'C26TAA', number: '3', date: '2026-02-01', dueDate: '2026-03-03', amountDue: '1000', daysOverdue: 303, monthsOverdue: 9, band: 'months_6_to_12' },
  ],
  overdueTotal: '9100',
  referenceTotal: '8300',
  undated: '0',
  truncated: false,
};

const render = (locale: 'vi' | 'en', data: ReceivableReview) =>
  renderToString(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      <ReceivableReviewTable data={data} />
    </IntlProvider>,
  );

describe('the overdue receivables card', () => {
  it('shows the bands, the reference share, the caution and each overdue invoice', () => {
    const html = render('en', DATA);
    expect(html).toContain('data-testid="receivable-review-caution"');
    expect(html).toContain('Circular 48/2019/TT-BTC');
    expect(html).toContain('data-testid="receivable-review-band-years_3_plus"');
    expect(html).toContain('100%');
    expect(html).toContain('No share');
    expect((html.match(/data-testid="receivable-review-row"/g) ?? []).length).toBe(2);
    expect(html).toContain('Khách A');
    expect(html).toContain('C26TAA 6');
    expect(html).toContain('1795 days (59 months)');
    expect(html).not.toContain('data-testid="receivable-review-empty"');
    expect(html).not.toContain('data-testid="receivable-review-truncated"');
    expect(html).not.toContain('data-testid="receivable-review-undated"');
  });

  it('says in Vietnamese that the shares are a reference and wait for the accountant', () => {
    const html = render('vi', DATA);
    expect(html).toContain('mức tham khảo');
    expect(html).toContain('kế toán quyết định');
    expect(html).toContain('Từ 3 năm trở lên');
  });

  it('tells a balance no invoice covers and a cut list', () => {
    const html = render('en', { ...DATA, undated: '50', truncated: true });
    expect(html).toContain('data-testid="receivable-review-undated"');
    expect(html).toContain('data-testid="receivable-review-truncated"');
  });

  it('shows the empty line when nothing is past due', () => {
    const html = render('en', { ...DATA, bands: DATA.bands.map((b) => (b.band === 'not_due' ? b : { ...b, count: 0, amount: '0', referenceAmount: b.referencePercent === null ? null : '0' })), invoices: [], overdueTotal: '0', referenceTotal: '0' });
    expect(html).toContain('data-testid="receivable-review-empty"');
    expect(html).not.toContain('data-testid="receivable-review-row"');
  });

  it('words an opening-balance invoice as the opening balance in both languages while regular invoices keep series and number (#6920)', () => {
    const withOpening: ReceivableReview = {
      ...DATA,
      invoices: [
        { documentId: 'd-open', partyId: 'p-1', partyName: 'Khách A', series: '', number: 'HD-1', date: '2024-11-01', dueDate: '2024-12-01', amountDue: '5000', daysOverdue: 760, monthsOverdue: 25, band: 'years_2_to_3', opening: true },
        DATA.invoices[0]!,
      ],
    };
    const viHtml = render('vi', withOpening);
    expect(viHtml).toContain('Số dư đầu kỳ, hóa đơn số HD-1');
    expect(viHtml).toContain('C26TAA 6');
    const enHtml = render('en', withOpening);
    expect(enHtml).toContain('Opening balance, invoice no. HD-1');
    expect(enHtml).toContain('C26TAA 6');
  });
});
