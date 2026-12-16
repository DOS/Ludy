// SPDX-License-Identifier: AGPL-3.0-only
// The staff advances card of the Kế toán Tổng quan (#6916): the rows, the empty state, the lines for a balance that names nobody and for persons the company owes, a cut list, the "Hoàn ứng" actions only for the roles that
// may start a voucher, what the two actions start the forms with, and that a copy of a posted voucher (#6897) is unchanged by the optional party and note the settle start adds. Server-rendered, in both languages.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { AdvanceSettleCandidates, AdvanceSettleProposal, StaffAdvances } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { journalCopyOf } from '../src/lib/journal-voucher.ts';
import { settleByCash, settleByJournal, settleByPurchaseDocuments } from '../src/lib/staff-advances.ts';
import { voucherCopyOf } from '../src/lib/vouchers.ts';

const apiState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  apiState.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched in SSR test')),
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: object) => ({ mutationFn: () => Promise.reject(new Error('not mutated in SSR test')), ...opts });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: apiState.current,
    apiFetch: () => undefined,
    getCurrentOrg: () => null,
    errorMessage: String,
  };
});

const { StaffAdvancesTable } = await import('../src/routes/staff-advances-card.tsx');
const { AdvanceSettlePanelView } = await import('../src/components/advance-settle-panel.tsx');

const DATA: StaffAdvances = {
  asOf: '2026-12-06',
  legalEntityId: 'le-1',
  persons: [
    { partyId: 'p-1', name: 'Nguyễn An', balance: '600000', oldestDate: '2026-08-28', isOverdue: true, daysOpen: 100 },
    { partyId: 'p-2', name: 'Trần Bình', balance: '1000000', oldestDate: '2026-11-06', isOverdue: false, daysOpen: 30 },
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

  it('says the date is not known, not today, for a person with no oldest unsettled advance', () => {
    const html = render('en', { ...DATA, persons: [{ partyId: 'p-3', name: 'Lê Cúc', balance: '9000', oldestDate: null, isOverdue: false, daysOpen: null }], total: '9000' });
    expect(html).toContain('Not known');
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
  it('starts a balanced journal voucher from selected purchase documents (Dr 331 per supplier, Cr 141 employee)', () => {
    expect(
      settleByPurchaseDocuments(
        person,
        [
          { documentId: 'd-1', supplierPartyId: 'sup-1', total: '250000' },
          { documentId: 'd-2', supplierPartyId: 'sup-2', total: '300000' },
        ],
        'Hoàn ứng của An',
        'batch note',
      ),
    ).toEqual({
      description: 'Hoàn ứng của An',
      note: 'batch note',
      lines: [
        { account: '331', debit: '250000', credit: '', partyId: 'sup-1' },
        { account: '331', debit: '300000', credit: '', partyId: 'sup-2' },
        { account: '141', debit: '', credit: '550000', partyId: 'p-1' },
      ],
    });
  });
});

describe('AdvanceSettlePanelView (#6927)', () => {
  const CANDIDATES_DATA: AdvanceSettleCandidates = {
    asOf: '2026-12-06',
    legalEntityId: '00000000-0000-0000-0000-000000000001',
    partyId: '00000000-0000-0000-0000-000000000010',
    partyName: 'Nguyễn An',
    openBalance: '600000',
    oldestDate: '2026-11-01',
    isOverdue: true,
    candidates: [
      {
        documentId: '00000000-0000-0000-0000-000000000101',
        invoiceSeries: '1C26TAA',
        invoiceNumber: '0000123',
        invoiceDate: '2026-11-10',
        supplierPartyId: '00000000-0000-0000-0000-000000000201',
        supplierName: 'Công ty Văn phòng phẩm A',
        total: '400000',
        matchReason: 'uploader',
        summary: 'Giấy in A4',
      },
    ],
    truncated: false,
  };

  const renderPanel = (
    locale: 'vi' | 'en',
    aiBlock: { kind: 'off' | 'budgetStop' | null; reason: string | null },
    proposal: AdvanceSettleProposal | null = null,
  ) =>
    renderToString(
      <QueryClientProvider client={apiState.current}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          <AdvanceSettlePanelView
            data={CANDIDATES_DATA}
            aiBlock={aiBlock}
            onAskLy={() => undefined}
            proposePending={false}
            proposal={proposal}
            proposeError={null}
            onApprove={() => undefined}
            onClose={() => undefined}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

  it('renders cleanly with AI off notice while keeping candidate checkboxes available', () => {
    const html = renderPanel('vi', { kind: 'off', reason: 'AI off' });
    expect(html).toContain('data-testid="advance-settle-panel"');
    expect(html).toContain('data-testid="advance-settle-ai-off-notice"');
    expect(html).toContain('data-testid="advance-settle-candidate-row"');
    expect(html).toContain('1C26TAA/0000123');
    expect(html).toContain('Người tải lên');
    expect(html).toContain('min-h-11');
  });

  it('renders Ly rationale note and proposed selection when AI returns ok', () => {
    const proposal: AdvanceSettleProposal = {
      ...CANDIDATES_DATA,
      aiStatus: 'ok',
      selectedIds: [CANDIDATES_DATA.candidates[0]!.documentId],
      proposedTotal: '400000',
      note: 'Hóa đơn 0000123 khớp ngày sau tạm ứng.',
      warnings: [],
    };
    const html = renderPanel('vi', { kind: null, reason: null }, proposal);
    expect(html).toContain('data-testid="advance-settle-ly-note"');
    expect(html).toContain('Hóa đơn 0000123 khớp ngày sau tạm ứng.');
    expect(html).not.toContain('data-testid="advance-settle-ai-off-notice"');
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
