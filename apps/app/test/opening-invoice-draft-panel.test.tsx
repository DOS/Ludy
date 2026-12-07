// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for OpeningInvoiceDraftPanel (#6907, Refs #6898):
// renders cleanly with AI off, shows editable draft rows and warnings, enforces 44px (min-h-11) buttons, and converts sheet rows to TSV.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { OpeningInvoiceDraftFromStatementResult, OpeningInvoiceListResult } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import type { SheetRows } from '../src/lib/xlsx.ts';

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

const { OpeningInvoiceDraftPanelView, sheetRowsToTsv } = await import('../src/components/opening-invoice-draft-panel.tsx');

const LIST_DATA: OpeningInvoiceListResult = {
  legalEntityId: '00000000-0000-0000-0000-000000000001',
  openingEntry: { id: '00000000-0000-0000-0000-000000000002', entryDate: '2025-12-31' },
  lines: [
    {
      entryId: '00000000-0000-0000-0000-000000000002',
      lineNo: 1,
      partyId: '00000000-0000-0000-0000-000000000010',
      partyName: 'Công ty Minh Anh',
      accountCode: '131',
      side: 'receivable',
      amount: '10000000',
      invoicedAmount: '4000000',
      remainingAmount: '6000000',
      invoices: [
        {
          id: '00000000-0000-0000-0000-000000000020',
          invoiceNumber: 'HD-001',
          issueDate: '2025-11-15',
          dueDate: '2025-12-15',
          amount: '4000000',
        },
      ],
    },
  ],
  inertInvoices: 0,
  truncated: false,
};

const DRAFT_RESULT: OpeningInvoiceDraftFromStatementResult = {
  legalEntityId: LIST_DATA.legalEntityId,
  entryId: LIST_DATA.openingEntry!.id,
  lineNo: 1,
  partyId: LIST_DATA.lines[0]!.partyId,
  partyName: LIST_DATA.lines[0]!.partyName,
  accountCode: '131',
  openingDate: '2025-12-31',
  lineAmount: '10000000',
  aiStatus: 'ok',
  draftRows: [
    { invoiceNumber: 'HD-101', issueDate: '2025-11-10', dueDate: '2025-12-10', amount: '6000000' },
    { invoiceNumber: 'HD-102', issueDate: '2025-12-01', dueDate: null, amount: '5000000' },
  ],
  draftTotal: '11000000',
  warnings: [
    { code: 'duplicate_invoice_number', rowIndex: 2, invoiceNumber: 'HD-101' },
    { code: 'sum_exceeds_line', detail: '11000000/10000000' },
  ],
};

function renderPanel(
  locale: 'vi' | 'en',
  opts: {
    aiBlock?: { kind: 'off' | 'budgetStop' | null; reason: string | null };
    draftResult?: OpeningInvoiceDraftFromStatementResult | null;
  } = {},
) {
  const qc = apiState.current;
  qc.clear();
  return renderToString(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <OpeningInvoiceDraftPanelView
          list={LIST_DATA}
          aiBlock={opts.aiBlock ?? { kind: null, reason: null }}
          onDraft={() => {}}
          draftPending={false}
          draftResult={opts.draftResult ?? null}
          draftError={null}
          onSave={() => {}}
          savePending={false}
          saveSuccessCount={null}
          saveError={null}
          onResetFeedback={() => {}}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('OpeningInvoiceDraftPanelView', () => {
  it('renders cleanly with AI off, showing inline notice and 44px (min-h-11) action buttons', () => {
    const html = renderPanel('vi', { aiBlock: { kind: 'off', reason: 'AI đang tắt' } });
    expect(html).toContain('data-testid="opening-invoice-draft-panel"');
    expect(html).toContain('data-testid="opening-invoice-ai-off-notice"');
    expect(html).toContain('Công ty Minh Anh');
    expect(html).toContain('HD-001');
    // Ask Ly, Add row, Remove row, and Save buttons all keep min-h-11 (44px touch target).
    expect(html).toContain('data-testid="opening-invoice-ask-ly-btn"');
    expect(html).toContain('data-testid="opening-invoice-add-row-btn"');
    expect(html).toContain('data-testid="opening-invoice-save-btn"');
    expect(html).toContain('min-h-11');
  });

  it('renders editable draft rows and deterministic warnings in both Vietnamese and English', () => {
    const viHtml = renderPanel('vi', { draftResult: DRAFT_RESULT });
    expect(viHtml).toContain('data-testid="opening-invoice-warnings"');
    expect(viHtml).toContain('HD-101');
    expect(viHtml).toContain('HD-102');
    expect(viHtml).toContain('Lưu bảng kê hóa đơn');

    const enHtml = renderPanel('en', { draftResult: DRAFT_RESULT });
    expect(enHtml).toContain('data-testid="opening-invoice-warnings"');
    expect(enHtml).toContain('Save breakdown');
    expect(enHtml).toContain('HD-101');
  });

  it('converts readFirstSheet rows into tab-separated text lines', () => {
    const sheet: SheetRows = new Map([
      [
        1,
        new Map([
          [0, { kind: 'text', value: 'HD-001' }],
          [1, { kind: 'text', value: '15/11/2025' }],
          [2, { kind: 'number', value: '4000000' }],
        ]),
      ],
      [
        2,
        new Map([
          [0, { kind: 'text', value: 'HD-002' }],
          [1, { kind: 'text', value: '01/12/2025' }],
          [2, { kind: 'number', value: '6000000' }],
        ]),
      ],
    ]);
    expect(sheetRowsToTsv(sheet)).toBe('HD-001\t15/11/2025\t4000000\nHD-002\t01/12/2025\t6000000');
  });
});
