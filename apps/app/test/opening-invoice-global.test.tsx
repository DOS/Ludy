// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Opening Invoice Breakdown, Draft Panel, and Opening Balance Template Global pack parity (#12512):
// - Decimal minor-unit amount validation and input sanitization for USD/KWD vs whole VND/JPY.
// - Global vs VN Excel template download instructions (1100/2000 vs 131/331) and active international chart round-trip.
// - OpeningBalancePage passing { legalEntityId, date } to orpc.accounts.list.queryOptions and enforcing fail-closed orgMatchesSlug.
// - WCAG 2.5.3 Label in Name and 44px (min-h-11) mobile targets on EN & VI renders.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpeningInvoiceListResult } from '@ludy/kernel-contract';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { buildTemplate, sheetToRows, TEMPLATE_HEADERS, templateGuideLines } from '../src/lib/opening-balance.ts';
import { readFirstSheet, type SheetRows } from '../src/lib/xlsx.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'global-co',
  entity: { ready: true, legalEntityId: '00000000-0000-0000-0000-000000000099' as string | undefined },
  accountsListInputs: [] as Array<unknown>,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children?: unknown; to?: string }) => <a href={to ?? '#'}>{children as string}</a>,
  useParams: () => ({ slug: state.slug }),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => state.entity,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            if (path.join('.') === 'accounts.list') {
              state.accountsListInputs.push(opts?.input);
            }
            return {
              queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
              queryFn: () => Promise.reject(new Error('not fetched in SSR test')),
            };
          };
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
    queryClient: state.qc,
    apiFetch: () => Promise.reject(new Error('not fetched')),
    getCurrentOrg: () => state.slug,
    isStepUpRequired: () => false,
    errorMessage: String,
  };
});

const {
  OpeningInvoiceDraftPanelView,
  isValidOpeningInvoiceAmount,
  openingInvoiceMinorUnits,
  sanitizeOpeningInvoiceAmountInput,
} = await import('../src/components/opening-invoice-draft-panel.tsx');
const { OpeningBalancePage } = await import('../src/routes/opening-balance.tsx');

const GLOBAL_LIST: OpeningInvoiceListResult = {
  legalEntityId: '00000000-0000-0000-0000-000000000099',
  openingEntry: { id: '00000000-0000-0000-0000-000000000002', entryDate: '2025-12-31' },
  lines: [
    {
      entryId: '00000000-0000-0000-0000-000000000002',
      lineNo: 1,
      partyId: '00000000-0000-0000-0000-000000000010',
      partyName: 'Acme Customer LLC',
      accountCode: '1100',
      side: 'receivable',
      amount: '1250.5',
      invoicedAmount: '500.25',
      remainingAmount: '750.25',
      invoices: [
        {
          id: '00000000-0000-0000-0000-000000000020',
          invoiceNumber: 'INV-US-01',
          issueDate: '2025-11-15',
          dueDate: '2025-12-15',
          amount: '500.25',
        },
      ],
    },
  ],
  inertInvoices: 0,
  truncated: false,
};

beforeEach(() => {
  state.qc.clear();
  state.slug = 'global-co';
  state.entity = { ready: true, legalEntityId: '00000000-0000-0000-0000-000000000099' };
  state.accountsListInputs = [];
  setActiveLocale('en');
});

afterEach(() => {
  setActiveLocale('vi');
});

describe('Opening Invoice decimal validation & sanitization (#12512)', () => {
  it('validates minor-unit precision per currency and preserves whole VND/JPY', () => {
    expect(openingInvoiceMinorUnits('VND')).toBe(0);
    expect(openingInvoiceMinorUnits('JPY')).toBe(0);
    expect(openingInvoiceMinorUnits('USD')).toBe(2);
    expect(openingInvoiceMinorUnits('EUR')).toBe(2);
    expect(openingInvoiceMinorUnits('GBP')).toBe(2);
    expect(openingInvoiceMinorUnits('KWD')).toBe(3);

    // USD (2 decimals)
    expect(isValidOpeningInvoiceAmount('1250.50', 'USD')).toBe(true);
    expect(isValidOpeningInvoiceAmount('1250.5', 'USD')).toBe(true);
    expect(isValidOpeningInvoiceAmount('0.01', 'USD')).toBe(true);
    expect(isValidOpeningInvoiceAmount('1250.555', 'USD')).toBe(false);
    expect(isValidOpeningInvoiceAmount('0.00', 'USD')).toBe(false);
    expect(isValidOpeningInvoiceAmount('-10.50', 'USD')).toBe(false);
    expect(isValidOpeningInvoiceAmount('1e5', 'USD')).toBe(false);

    // KWD (3 decimals)
    expect(isValidOpeningInvoiceAmount('12.345', 'KWD')).toBe(true);
    expect(isValidOpeningInvoiceAmount('12.3456', 'KWD')).toBe(false);

    // VND & JPY (0 decimals)
    expect(isValidOpeningInvoiceAmount('5000000', 'VND')).toBe(true);
    expect(isValidOpeningInvoiceAmount('5000000.5', 'VND')).toBe(false);
    expect(isValidOpeningInvoiceAmount('1000', 'JPY')).toBe(true);
    expect(isValidOpeningInvoiceAmount('1000.5', 'JPY')).toBe(false);
  });

  it('sanitizes amount input according to bookCurrency minor units without silently stripping decimal commas or repeated dots', () => {
    expect(sanitizeOpeningInvoiceAmountInput('125.567', 'USD')).toBe('125.56');
    expect(sanitizeOpeningInvoiceAmountInput('12.3456', 'KWD')).toBe('12.345');
    expect(sanitizeOpeningInvoiceAmountInput('125.50', 'VND')).toBe('12550');
    // Comma and repeated-dot inputs in USD are preserved so validation rejects them instead of silently changing magnitude.
    expect(sanitizeOpeningInvoiceAmountInput('1250,50', 'USD')).toBe('1250,50');
    expect(isValidOpeningInvoiceAmount(sanitizeOpeningInvoiceAmountInput('1250,50', 'USD'), 'USD')).toBe(false);
    expect(sanitizeOpeningInvoiceAmountInput('1.250.000', 'USD')).toBe('1.250.000');
    expect(isValidOpeningInvoiceAmount(sanitizeOpeningInvoiceAmountInput('1.250.000', 'USD'), 'USD')).toBe(false);
  });
});

describe('OpeningInvoiceDraftPanelView Global pack & USD rendering (#12512)', () => {
  it('renders 1100/2000 labels, USD decimal amounts without truncation, decimal inputMode, and 44px controls', () => {
    setActiveLocale('en');
    const enHtml = renderToString(
      <QueryClientProvider client={state.qc}>
        <OrgCurrencyProvider currency="USD">
          <I18nProvider>
            <OpeningInvoiceDraftPanelView
              list={GLOBAL_LIST}
              aiBlock={{ kind: null, reason: null }}
              onDraft={() => {}}
              draftPending={false}
              draftResult={null}
              draftError={null}
              onSave={() => {}}
              savePending={false}
              saveSuccessCount={null}
              saveError={null}
              onResetFeedback={() => {}}
              bookCurrency="USD"
              isGlobal
            />
          </I18nProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>,
    );

    expect(enHtml).toContain('1100 / 2000');
    expect(enHtml).toContain('Amount (USD)');
    expect(enHtml).toContain('500.25');
    expect(enHtml).toContain('750.25');
    expect(enHtml).toContain('1,250.50');
    expect(enHtml).toContain('inputMode="decimal"');
    expect(enHtml).toContain('min-h-11');
    // WCAG 2.5.3 Label in Name: Remove button visible label is verbatim prefix of aria-label.
    expect(enHtml).toContain('aria-label="Remove invoice row 1"');
    expect(enHtml).toContain('>Remove</button>');

    setActiveLocale('vi');
    const viHtml = renderToString(
      <QueryClientProvider client={state.qc}>
        <OrgCurrencyProvider currency="USD">
          <I18nProvider>
            <OpeningInvoiceDraftPanelView
              list={GLOBAL_LIST}
              aiBlock={{ kind: null, reason: null }}
              onDraft={() => {}}
              draftPending={false}
              draftResult={null}
              draftError={null}
              onSave={() => {}}
              savePending={false}
              saveSuccessCount={null}
              saveError={null}
              onResetFeedback={() => {}}
              bookCurrency="USD"
              isGlobal
            />
          </I18nProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>,
    );

    expect(viHtml).toContain('1100 / 2000');
    expect(viHtml).toContain('Số tiền (USD)');
    expect(viHtml).toContain('aria-label="Xóa dòng hóa đơn 1"');
    expect(viHtml).toContain('>Xóa</button>');
  });
});

describe('Opening Balance Excel template Global vs VN instructions (#12512)', () => {
  it('writes 1100/2000 and USD decimal instructions for Global, preserves 3-decimal KWD text cells, and keeps 131/331 for VN', async () => {
    const globalGuide = templateGuideLines({ isGlobal: true, bookCurrency: 'USD' }).join('\n');
    expect(globalGuide).toContain('1100');
    expect(globalGuide).toContain('2000');
    expect(globalGuide).toContain('USD');
    expect(globalGuide).toContain('2 decimal places');
    expect(globalGuide).not.toContain('131');
    expect(globalGuide).not.toContain('331');

    const globalJpyGuide = templateGuideLines({ isGlobal: true, bookCurrency: 'JPY' }).join('\n');
    expect(globalJpyGuide).toContain('whole JPY');

    const vnGuide = templateGuideLines({ isGlobal: false, bookCurrency: 'VND' }).join('\n');
    expect(vnGuide).toContain('131');
    expect(vnGuide).toContain('331');
    expect(vnGuide).toContain('số nguyên đồng');

    const bytes = buildTemplate(
      [
        { code: '1010', name: 'Cash' },
        { code: '1100', name: 'Accounts Receivable' },
        { code: '2000', name: 'Accounts Payable' },
      ],
      { isGlobal: true, bookCurrency: 'USD' },
    );
    const sheet = await readFirstSheet(bytes);
    expect(sheet.get(2)?.get(0)?.value).toBe('1010');
    expect(sheet.get(3)?.get(0)?.value).toBe('1100');
    expect(sheet.get(4)?.get(0)?.value).toBe('2000');

    // KWD text cell "1.250" stays "1.250" rather than being stripped into "1250".
    const kwdSheet: SheetRows = new Map([
      [1, new Map(TEMPLATE_HEADERS.map((h, i) => [i, { kind: 'text' as const, value: h }]))],
      [2, new Map([[0, { kind: 'text' as const, value: '1100' }], [2, { kind: 'text' as const, value: '1.250' }]])],
    ]);
    const kwdResult = sheetToRows(kwdSheet, 'KWD');
    expect(kwdResult).toMatchObject({ ok: true, rows: [{ accountCode: '1100', debit: '1.250' }] });
  });
});

describe('OpeningBalancePage accounts.list scope and fail-closed orgMatchesSlug guard (#12512)', () => {
  it('passes { legalEntityId, date } to accounts.list and renders Global copy for a matching Global org', () => {
    setActiveLocale('en');
    state.qc.setQueryData(
      ['org', 'get'],
      {
        slug: 'global-co',
        role: 'owner',
        localizationPack: 'global',
        baseCurrency: 'USD',
      },
      { updatedAt: 1000 },
    );

    const html = renderToString(
      <QueryClientProvider client={state.qc}>
        <OrgCurrencyProvider currency="USD">
          <I18nProvider>
            <OpeningBalancePage />
          </I18nProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>,
    );

    expect(html).not.toContain('data-testid="opening-balance-skeleton"');
    expect(html).toContain('Receivables (1100) and payables (2000)');
    expect(html).toContain('in USD');
    expect(state.accountsListInputs).toHaveLength(1);
    expect(state.accountsListInputs[0]).toMatchObject({
      legalEntityId: '00000000-0000-0000-0000-000000000099',
      date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
  });

  it('fails closed with skeleton when cached org slug does not match active route slug', () => {
    setActiveLocale('en');
    state.slug = 'target-org';
    state.qc.setQueryData(
      ['org', 'get'],
      {
        slug: 'previous-org',
        role: 'owner',
        localizationPack: 'global',
        baseCurrency: 'USD',
      },
      { updatedAt: 1000 },
    );

    const html = renderToString(
      <QueryClientProvider client={state.qc}>
        <OrgCurrencyProvider currency="USD">
          <I18nProvider>
            <OpeningBalancePage />
          </I18nProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="opening-balance-skeleton"');
    expect(html).not.toContain('data-testid="opening-balance-download-template-btn"');
    expect(html).not.toContain('data-testid="opening-invoice-draft-panel"');
  });
});
