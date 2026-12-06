// SPDX-License-Identifier: AGPL-3.0-only
// The open invoices behind an opening balance (#6898) on the opening-balance page, rendered on the server with the API's answers seeded in the cache: each line of the opening entry that takes invoices is listed with what
// was entered and what is left (no due date), only an owner or an admin gets the button that opens the dialog (named for its party, a 44 px target), an entity with no opening entry or none of those lines says so,
// the banner for the invoices of a reversed opening entry shows, the entries are checked the way the server checks them (sums in whole dong with BigInt, never a JS number), and the Vietnamese and English texts are in step.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { OpeningInvoiceLine, OpeningInvoiceListResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => {
  // orpc.<a>.<b>.queryOptions() gives the path as its key; nothing is ever fetched.
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), errorMessage: (e: unknown) => String(e), queryClient: {} };
});

const { OpeningInvoicesCard, breakdownErrors, invoicedOf } = await import('../src/components/opening-invoices-card.tsx');

const ENTITY = '0192f0aa-1111-7222-8333-944445555777';
const ENTRY = '0192f0aa-2222-7222-8333-944445555777';
const A = '0192f0aa-3333-7222-8333-944445555777';
const S = '0192f0aa-4444-7222-8333-944445555777';
const LINES: OpeningInvoiceLine[] = [
  {
    entryId: ENTRY,
    lineNo: 1,
    partyId: A,
    partyName: 'Khách Ánh Dương',
    accountCode: '131',
    side: 'receivable',
    amount: '1000000',
    invoicedAmount: '900000',
    remainingAmount: '100000',
    invoices: [
      { id: '0192f0aa-5555-7222-8333-944445555777', invoiceNumber: 'HD-1', issueDate: '2026-01-10', dueDate: null, amount: '600000' },
      { id: '0192f0aa-6666-7222-8333-944445555777', invoiceNumber: 'HD-2', issueDate: '2026-02-10', dueDate: '2026-03-10', amount: '300000' },
    ],
  },
  { entryId: ENTRY, lineNo: 4, partyId: S, partyName: 'Nhà cung cấp Bình Minh', accountCode: '331', side: 'payable', amount: '800000', invoicedAmount: '800000', remainingAmount: '0', invoices: [] },
];
const VIEW = (over: Partial<OpeningInvoiceListResult> = {}): OpeningInvoiceListResult => ({
  legalEntityId: ENTITY,
  openingEntry: { id: ENTRY, entryDate: '2025-12-31' },
  lines: LINES,
  inertInvoices: 0,
  truncated: false,
  ...over,
});

function render(view: OpeningInvoiceListResult | null, role: string | null, locale: 'vi' | 'en' = 'en'): string {
  const qc = new QueryClient();
  if (view) qc.setQueryData(['openingInvoice', 'list'], view);
  if (role) qc.setQueryData(['org', 'get'], { role });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <OpeningInvoicesCard legalEntityId={ENTITY} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('OpeningInvoicesCard', () => {
  it('lists each line that takes invoices with what is entered and what is left, to every role', () => {
    for (const role of ['owner', 'admin', 'member', 'viewer']) {
      const html = render(VIEW(), role);
      expect(html).toContain('Khách Ánh Dương');
      expect(html).toContain('Nhà cung cấp Bình Minh');
      expect(html).toContain('receivable');
      expect(html).toContain('payable');
      expect(html).toContain('1,000,000');
      expect(html).toContain('(2)');
      expect(html).toContain('100,000');
      expect(html).toContain('(no due date)');
      expect(html).toContain(en.openingInvoices.allSplit);
      // The line with no invoice entered says so.
      expect(html).toContain(en.openingInvoices.none);
    }
  });

  it('gives the button to an owner or an admin only, named for its party, with a 44 px target', () => {
    for (const role of ['owner', 'admin']) {
      const html = render(VIEW(), role);
      expect(html).toContain('aria-label="Break down by invoice: Khách Ánh Dương"');
      expect(html).toContain('aria-label="Break down by invoice: Nhà cung cấp Bình Minh"');
      expect(html.match(/min-h-11/g)?.length).toBeGreaterThanOrEqual(2);
      expect(html).not.toContain(en.openingInvoices.readOnly);
    }
    for (const role of ['member', 'viewer']) {
      const html = render(VIEW(), role);
      expect(html).not.toContain('aria-label="Break down by invoice');
      expect(html).toContain(en.openingInvoices.readOnly);
    }
  });

  it('says so when the entity has no opening entry, or the entry has no such line, and draws nothing while loading', () => {
    expect(render(VIEW({ openingEntry: null, lines: [] }), 'owner')).toContain('data-testid="opening-invoices-none"');
    expect(render(VIEW({ lines: [] }), 'owner')).toContain('data-testid="opening-invoices-empty"');
    const loading = render(null, 'owner');
    expect(loading).not.toContain('opening-invoices-none');
    expect(loading).not.toContain('opening-invoices-empty');
    expect(loading).not.toContain('opening-invoices-line');
  });

  it('shows the banner for the invoices of a reversed opening entry, and the note for a long list', () => {
    expect(render(VIEW({ inertInvoices: 3 }), 'owner')).toContain('3 invoices belong');
    expect(render(VIEW({ inertInvoices: 1 }), 'owner')).toContain('1 invoice belongs');
    expect(render(VIEW(), 'owner')).not.toContain('opening-invoices-inert');
    expect(render(VIEW({ truncated: true }), 'owner')).toContain(en.openingInvoices.truncated);
  });

  it('writes the Vietnamese card', () => {
    const html = render(VIEW({ inertInvoices: 2 }), 'owner', 'vi');
    expect(html).toContain(viMessages.openingInvoices.title);
    expect(html).toContain('100.000');
    expect(html).toContain('chưa có hạn');
    expect(html).toContain('Chia theo hóa đơn');
    expect(html).toContain('Có 2 hóa đơn thuộc bút toán số dư đầu kỳ đã bị đảo');
  });

  it('keeps the Vietnamese and English texts in step', () => {
    const keys = (value: unknown, prefix = ''): string[] =>
      Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => (typeof v === 'object' && v !== null ? keys(v, `${prefix}${k}.`) : [`${prefix}${k}`]));
    expect(keys(viMessages.openingInvoices).sort()).toEqual(keys(en.openingInvoices).sort());
    // The same placeholders in both languages, so a value passed to one is never dropped in the other.
    const holes = (text: string) => [...text.matchAll(/\{(\w+)/g)].map((m) => m[1]).sort();
    const flat = (value: unknown, prefix = ''): Array<[string, string]> =>
      Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => (typeof v === 'object' && v !== null ? flat(v, `${prefix}${k}.`) : [[`${prefix}${k}`, String(v)] as [string, string]]));
    const vi = new Map(flat(viMessages.openingInvoices));
    for (const [key, text] of flat(en.openingInvoices)) expect([...new Set(holes(vi.get(key) ?? ''))], key).toEqual([...new Set(holes(text))]);
  });
});

describe('breakdownErrors', () => {
  const OPENING = '2025-12-31';
  const row = (over: Partial<{ invoiceNumber: string; issueDate: string; dueDate: string; amount: string }> = {}) => ({ invoiceNumber: 'HD-1', issueDate: '2025-06-30', dueDate: '', amount: '600000', ...over });

  it('accepts whole rows that fit the line, with or without a due date', () => {
    expect(breakdownErrors([row(), row({ invoiceNumber: 'HD-2', dueDate: '2025-07-30', amount: '400000' })], OPENING, '1000000')).toEqual({ rows: [{}, {}], over: null, ok: true });
    // An empty list is a valid breakdown: it clears the line.
    expect(breakdownErrors([], OPENING, '1000000')).toEqual({ rows: [], over: null, ok: true });
  });

  it('marks a missing or repeated number, a bad amount and the dates, by field', () => {
    expect(breakdownErrors([row({ invoiceNumber: '  ' })], OPENING, '1000000').rows).toEqual([{ number: true }]);
    expect(breakdownErrors([row({ invoiceNumber: 'x'.repeat(51) })], OPENING, '1000000').rows).toEqual([{ number: true }]);
    expect(breakdownErrors([row(), row({ invoiceNumber: ' hd-1 ', amount: '1' })], OPENING, '1000000').rows).toEqual([{}, { duplicate: true }]);
    for (const amount of ['', '0', '-5', '1.5', '1,000', '12345678901234567']) expect(breakdownErrors([row({ amount })], OPENING, '9999999999999999').rows, amount).toEqual([{ amount: true }]);
    expect(breakdownErrors([row({ issueDate: '' })], OPENING, '1000000').rows).toEqual([{ issueDate: true }]);
    expect(breakdownErrors([row({ issueDate: '2026-01-01' })], OPENING, '1000000').rows).toEqual([{ issueDate: true }]);
    expect(breakdownErrors([row({ issueDate: OPENING })], OPENING, '1000000').rows).toEqual([{}]);
    expect(breakdownErrors([row({ dueDate: '2025-06-29' })], OPENING, '1000000').rows).toEqual([{ dueDate: true }]);
    expect(breakdownErrors([row({ dueDate: '2025-06-30' })], OPENING, '1000000').rows).toEqual([{}]);
  });

  it('says by how much the invoices exceed the line, in whole dong without losing digits', () => {
    const over = breakdownErrors([row({ amount: '600000' }), row({ invoiceNumber: 'HD-2', amount: '400001' })], OPENING, '1000000');
    expect(over).toMatchObject({ over: '1', ok: false });
    // Amounts above 2^53 are summed exactly (BigInt on the digits).
    const big = breakdownErrors([row({ amount: '9007199254740993' }), row({ invoiceNumber: 'HD-2', amount: '9007199254740993' })], OPENING, '18014398509481984');
    expect(big.over).toBe('2');
  });

  it('adds only the amounts that are valid', () => {
    expect(invoicedOf([row({ amount: '5' }), row({ amount: 'abc' }), row({ amount: '7' })])).toBe(12n);
    expect(invoicedOf([])).toBe(0n);
  });
});
