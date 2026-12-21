// SPDX-License-Identifier: AGPL-3.0-only
// Component, decimal math, accessibility, i18n, and API wrapper tests for eSign Slice 13b (#6722):
// - VersionDiffDialog: inline redline segments, side-by-side 2-column mode, material change filter & badge,
//   category tags (money/date/term/party), 1-click copy summary, and poll-safe initialV1EnvelopeId/initialV2EnvelopeId pre-selection.
// - EnvelopeLineageCard: 1-click "So sánh với bản trước" (lineage-compare-prev-btn) when parentEnvelopeId exists.
// - SignQuoteTableEditor & InstantiateTemplateForm: dynamic multi-line rows, exact decimal.js subtotal/VAT/grand total preview,
//   hiding raw items.* scalar inputs, CRM Quote selector, deterministic & Vy pre-fill triggers, and paired labels.
// - VI/EN i18n key parity and zero em dashes in English copy.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SignDiffCompareResult, SignQuoteTableRowInput } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const routerState = vi.hoisted(() => ({
  slug: 'acme',
  id: '01900000-0000-7000-8000-000000000013',
}));

const clientMocks = vi.hoisted(() => ({
  instantiate: vi.fn(),
  prefill: vi.fn(),
  lineage: vi.fn(),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      className?: string;
    } & Record<string, unknown>) =>
      createElement(
        'a',
        {
          href: to.replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? ''),
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      ),
    useParams: () => ({ slug: routerState.slug, id: routerState.id }),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, className, ...rest }: { children?: ReactNode | undefined; className?: string } & Record<string, unknown>) =>
      createElement(
        tag,
        {
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      );
  return {
    Dialog: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-slot': 'dialog' }, children) : null,
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: new QC(),
    client: {
      sign: {
        template: {
          instantiate: clientMocks.instantiate,
          prefill: clientMocks.prefill,
        },
        envelope: {
          lineage: clientMocks.lineage,
        },
      },
    },
    getCurrentOrg: () => routerState.slug,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { signApi } = await import('../src/lib/sign-api.ts');
const { VersionDiffDialog } = await import('../src/components/sign/version-diff-dialog.tsx');
const { EnvelopeLineageCard } = await import('../src/components/sign/envelope-lineage-card.tsx');
const {
  SignQuoteTableEditor,
  createEmptyQuoteRow,
  hasQuoteTableMergeVariables,
} = await import('../src/components/sign/sign-quote-table-editor.tsx');
const {
  InstantiateTemplateForm,
  applyPrefillQuoteTableResult,
  normalizeSignQuoteCurrency,
  resolvePrefillQuoteCurrency,
} = await import('../src/routes/sign-templates.tsx');

afterEach(() => {
  vi.clearAllMocks();
});

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi', qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function assertPairedLabels(html: string): void {
  const labelForMatches = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1]!));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (/type="hidden"/.test(tag)) continue;
    const idMatch = /\bid="([^"]+)"/.exec(tag);
    const ariaLabelMatch = /\baria-label="([^"]+)"/.exec(tag);
    expect(Boolean((idMatch && labelForMatches.has(idMatch[1]!)) || ariaLabelMatch), `Unlabelled control: ${tag}`).toBe(
      true,
    );
  }
}

const SAMPLE_DIFF_RESULT: SignDiffCompareResult = {
  ai: 'off',
  diff: {
    pageCountV1: 1,
    pageCountV2: 1,
    stats: {
      totalHunks: 3,
      addedCount: 0,
      removedCount: 0,
      modifiedCount: 2,
      unchangedCount: 1,
      materialCount: 1,
      identical: false,
    },
    hunks: [
      {
        index: 0,
        kind: 'unchanged',
        pageV1: 1,
        pageV2: 1,
        beforeText: 'Dieu 1: Pham vi dich vu tu van doanh nghiep.',
        afterText: 'Dieu 1: Pham vi dich vu tu van doanh nghiep.',
        changeTags: [],
      },
      {
        index: 1,
        kind: 'modified',
        pageV1: 1,
        pageV2: 1,
        beforeText: 'Gia tri hop dong: 100.000.000 VND, thanh toan trong 15 ngay.',
        afterText: 'Gia tri hop dong: 120.000.000 VND, thanh toan trong 30 ngay.',
        inlineSegments: [
          { kind: 'equal', text: 'Gia tri hop dong: ' },
          { kind: 'removed', text: '100.000.000' },
          { kind: 'added', text: '120.000.000' },
          { kind: 'equal', text: ' VND, thanh toan trong ' },
          { kind: 'removed', text: '15' },
          { kind: 'added', text: '30' },
          { kind: 'equal', text: ' ngay.' },
        ],
        changeTags: ['money', 'date', 'term'],
      },
      {
        index: 2,
        kind: 'modified',
        pageV1: 1,
        pageV2: 1,
        beforeText: 'Dai dien Ben B: Nguyen Van A.',
        afterText: 'Dai dien Ben B: Tran Thi B.',
        inlineSegments: [
          { kind: 'equal', text: 'Dai dien Ben B: ' },
          { kind: 'removed', text: 'Nguyen Van A.' },
          { kind: 'added', text: 'Tran Thi B.' },
        ],
        changeTags: ['party'],
      },
    ],
  },
  summaryText: 'Gia tri hop dong tang tu 100 trieu len 120 trieu VND.',
  riskDeltas: [],
};

describe('Slice 13b signApi wrappers (#6722)', () => {
  it('forwards quoteItems, quoteCurrency, and crmQuoteId to oRPC client', async () => {
    const quoteItems: SignQuoteTableRowInput[] = [
      {
        description: 'Goi thiet ke thuong hieu',
        unit: 'Goi',
        quantity: '2',
        unitPrice: '5000000',
        discountPercent: '10',
        vatRate: '8',
      },
    ];
    clientMocks.instantiate.mockResolvedValueOnce({
      envelopeId: '01900000-0000-7000-8000-000000000201',
      status: 'draft',
      version: 1,
      links: [],
    });
    clientMocks.prefill.mockResolvedValueOnce({
      status: 'used',
      values: { customer_name: 'Cong ty Minh Anh' },
      quoteItems,
      quoteTotals: {
        subtotal: '9000000',
        vatAmount: '720000',
        grandTotal: '9720000',
        rowCount: 1,
        currency: 'VND',
      },
      proposedByAi: false,
      summary: 'Da dien tu bao gia CRM',
      warning: null,
      costDisplay: null,
    });

    await signApi.instantiateTemplate({
      templateId: '01900000-0000-7000-8000-000000000200',
      title: 'Bao gia dich vu',
      recipients: [{ roleKey: 'r1', name: 'Nguyen Van A' }],
      mergeValues: { customer_name: 'Cong ty Minh Anh' },
      quoteItems,
      quoteCurrency: 'VND',
    });
    expect(clientMocks.instantiate).toHaveBeenCalledWith(
      expect.objectContaining({ quoteItems, quoteCurrency: 'VND' }),
    );

    const prefillRes = await signApi.prefillTemplateVariables({
      templateId: '01900000-0000-7000-8000-000000000200',
      crmQuoteId: '01900000-0000-7000-8000-000000000299',
    });
    expect(prefillRes.quoteItems).toHaveLength(1);
    expect(clientMocks.prefill).toHaveBeenCalledWith({
      templateId: '01900000-0000-7000-8000-000000000200',
      crmQuoteId: '01900000-0000-7000-8000-000000000299',
    });
  });
});

describe('Slice 13b VersionDiffDialog (#6722)', () => {
  const envelopes = [
    { id: 'env-v1', title: 'Hop dong v1', sourceFileId: 'file-v1' },
    { id: 'env-v2', title: 'Hop dong v2', sourceFileId: 'file-v2' },
  ];

  it('renders inline redline segments, smart filters, material count badge, category tags, copy summary, and preselected v1/v2', () => {
    const html = renderLocale(
      <VersionDiffDialog
        open
        onOpenChange={vi.fn()}
        existingEnvelopes={envelopes}
        initialV1EnvelopeId="env-v1"
        initialV2EnvelopeId="env-v2"
        initialResult={SAMPLE_DIFF_RESULT}
        initialViewMode="inline"
        initialFilterMode="changes"
      />,
      'vi',
    );

    expect(html).toContain('data-testid="diff-mode-inline"');
    expect(html).toContain('data-testid="diff-mode-side-by-side"');
    expect(html).toContain('data-testid="diff-filter-all"');
    expect(html).toContain('data-testid="diff-filter-changes"');
    expect(html).toContain('data-testid="diff-filter-material"');
    expect(html).toContain('data-testid="diff-material-count-badge"');
    expect(html).toContain('data-testid="diff-copy-summary-btn"');
    expect(html).toContain('data-testid="diff-inline-hunk-1"');
    expect(html).toContain('data-diff-seg="removed"');
    expect(html).toContain('100.000.000');
    expect(html).toContain('data-diff-seg="added"');
    expect(html).toContain('120.000.000');
    expect(html).toContain('data-testid="diff-hunk-tag-money"');
    expect(html).toContain('data-testid="diff-hunk-tag-date"');
    expect(html).toContain('data-testid="diff-hunk-tag-term"');
    expect(html).toContain('data-testid="diff-hunk-tag-party"');
    expect(html).toContain('value="env-v1" selected=""');
    expect(html).toContain('value="env-v2" selected=""');
    assertPairedLabels(html);
  });

  it('renders side-by-side 2-column mode and filters to material hunks only when material filter is active', () => {
    const html = renderLocale(
      <VersionDiffDialog
        open
        onOpenChange={vi.fn()}
        existingEnvelopes={envelopes}
        initialResult={SAMPLE_DIFF_RESULT}
        initialViewMode="side-by-side"
        initialFilterMode="material"
      />,
      'vi',
    );

    expect(html).toContain('data-testid="diff-sbs-hunk-1"');
    expect(html).toContain('sm:grid-cols-2');
    // Hunk 2 only has 'party' tag so material filter excludes it; hunk 0 is unchanged so excluded too.
    expect(html).not.toContain('data-testid="diff-sbs-hunk-2"');
    expect(html).not.toContain('data-testid="diff-sbs-hunk-0"');
  });
});

describe('Slice 13b EnvelopeLineageCard 1-click compare (#6722)', () => {
  it('renders 1-click compare button when parentEnvelopeId and handler are provided', () => {
    const qc = new QueryClient();
    qc.setQueryData(['sign', 'envelope', 'lineage', 'env-child'], {
      envelopeId: 'env-child',
      ancestors: [
        {
          id: 'env-parent',
          title: 'Hop dong goc v1',
          status: 'completed',
          sealStatus: 'sealed',
          sourceKind: 'standalone',
          parentEnvelopeId: null,
          relationshipKind: null,
          certificateCode: 'LUDY-2026-0001',
          completedAt: '2026-12-01T00:00:00Z',
          createdAt: '2026-12-01T00:00:00Z',
          depth: 1,
        },
      ],
      descendants: [],
    });

    const withParentHtml = renderLocale(
      <EnvelopeLineageCard
        slug="acme"
        envelopeId="env-child"
        parentEnvelopeId="env-parent"
        onCompareWithPrevious={vi.fn()}
      />,
      'vi',
      qc,
    );
    expect(withParentHtml).toContain('data-testid="lineage-compare-prev-btn"');
    expect(withParentHtml).toContain('So sánh với bản trước');
    expect(withParentHtml).toContain('max-md:min-h-11');

    const rootQc = new QueryClient();
    rootQc.setQueryData(['sign', 'envelope', 'lineage', 'env-root'], {
      envelopeId: 'env-root',
      ancestors: [],
      descendants: [
        {
          id: 'env-child',
          title: 'Ban sua doi v2',
          status: 'draft',
          sealStatus: null,
          sourceKind: 'standalone',
          parentEnvelopeId: 'env-root',
          relationshipKind: 'revision',
          certificateCode: null,
          completedAt: null,
          createdAt: '2026-12-02T00:00:00Z',
          depth: 1,
        },
      ],
    });
    const rootHtml = renderLocale(
      <EnvelopeLineageCard
        slug="acme"
        envelopeId="env-root"
        parentEnvelopeId={null}
        onCompareWithPrevious={vi.fn()}
      />,
      'vi',
      rootQc,
    );
    expect(rootHtml).not.toContain('data-testid="lineage-compare-prev-btn"');
  });
});

describe('Slice 13b SignQuoteTableEditor & InstantiateTemplateForm (#6722)', () => {
  it('detects items.* variables and computes exact decimal.js subtotal, VAT, and grand total', () => {
    expect(hasQuoteTableMergeVariables(['customer_name', 'items.description', 'items.line_total'])).toBe(true);
    expect(hasQuoteTableMergeVariables(['customer_name', 'total_amount'])).toBe(false);
    expect(createEmptyQuoteRow().quantity).toBe('1');

    const rows: SignQuoteTableRowInput[] = [
      {
        description: 'Thiet ke giao dien web',
        unit: 'Goi',
        quantity: '2',
        unitPrice: '1500000',
        discountPercent: '10',
        vatRate: '8',
      },
      {
        description: 'Bao tri he thong',
        unit: 'Thang',
        quantity: '1',
        unitPrice: '500000',
        discountPercent: '0',
        vatRate: '10',
      },
    ];
    // Row 1: 2 * 1,500,000 = 3,000,000 -> -10% = 2,700,000; VAT 8% = 216,000; line total = 2,916,000
    // Row 2: 1 * 500,000 = 500,000; VAT 10% = 50,000; line total = 550,000
    // Totals: subtotal = 3.200.000 VND, VAT = 266.000 VND, grand total = 3.466.000 VND
    const html = renderLocale(
      <SignQuoteTableEditor rows={rows} currency="VND" aiSuggested onChangeRows={vi.fn()} />,
      'vi',
    );
    expect(html).toContain('data-testid="sign-quote-table-editor"');
    expect(html).toContain('data-testid="quote-table-add-row-btn"');
    expect(html).toContain('data-testid="quote-table-remove-row-0"');
    expect(html).toContain('data-testid="quote-table-ai-badge"');
    expect(html).toContain('3.200.000 VND');
    expect(html).toContain('266.000 VND');
    expect(html).toContain('3.466.000 VND');
    assertPairedLabels(html);
  });

  it('hides raw items.* scalar inputs and renders quote table editor, CRM quote select, and Vy pre-fill button', () => {
    const html = renderLocale(
      <InstantiateTemplateForm
        roles={[
          {
            id: 'role-1',
            roleKey: 'r1',
            signerRole: 'signer',
            roleLabel: 'Khach hang',
            routingOrder: 1,
            deliveryMode: 'link',
            requireEmailOtp: false,
            fixedUserId: null,
          },
        ]}
        title="Bao gia dich vu 2026"
        recipients={{ r1: { name: 'Nguyen Van A', email: '', phone: '', deliveryMode: 'link' } }}
        mergeVariables={['customer_name', 'items.description', 'items.qty', 'items.line_total']}
        mergeValues={{ customer_name: 'Cong ty Minh Anh' }}
        quoteItems={[createEmptyQuoteRow()]}
        crmEnabled
        crmContacts={[{ id: 'c1', name: 'Cong ty Minh Anh', kind: 'company', taxCode: '0100000000' }]}
        crmQuotes={[{ id: 'q1', number: 'BG-2026-001', partyName: 'Cong ty Minh Anh', total: '3466000' }]}
        crmSalesOrders={[{ id: 'so1', number: 'DH-2026-001', buyerName: 'Cong ty Minh Anh', total: '3466000' }]}
        autoSend={false}
        autoSendAllowed={false}
        error={null}
        pending={false}
        onChangeTitle={vi.fn()}
        onChangeRecipient={vi.fn()}
        onChangeAutoSend={vi.fn()}
        onSubmit={vi.fn()}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="sign-quote-table-editor"');
    expect(html).toContain('data-testid="sign-tpl-merge-var-input-customer_name"');
    expect(html).not.toContain('data-testid="sign-tpl-merge-var-input-items.description"');
    expect(html).toContain('data-testid="sign-tpl-crm-quote-select"');
    expect(html).toContain('BG-2026-001');
    expect(html).toContain('data-testid="sign-tpl-prefill-btn"');
    expect(html).toContain('data-testid="template-quote-vy-prefill-btn"');
    assertPairedLabels(html);
  });

  it('preserves USD 49.99 currency and minor units in SignQuoteTableEditor, InstantiateTemplateForm, and prefill currency resolution (#11380)', async () => {
    const usdRows: SignQuoteTableRowInput[] = [
      {
        description: 'Global SaaS License',
        unit: 'Seat',
        quantity: '1',
        unitPrice: '49.99',
        discountPercent: '0',
        vatRate: '0',
      },
    ];

    const editorHtml = renderLocale(
      <SignQuoteTableEditor rows={usdRows} currency="USD" onChangeRows={vi.fn()} />,
      'en',
    );
    expect(editorHtml).toContain('49.99 USD');
    expect(editorHtml).not.toContain('50 VND');
    expect(editorHtml).not.toContain('50 USD');

    const jpyRows: SignQuoteTableRowInput[] = [
      {
        description: 'Tokyo Support Pack',
        unit: 'Month',
        quantity: '2',
        unitPrice: '1500',
        discountPercent: '0',
        vatRate: '10',
      },
    ];
    const jpyHtml = renderLocale(
      <SignQuoteTableEditor rows={jpyRows} currency="JPY" onChangeRows={vi.fn()} />,
      'en',
    );
    expect(jpyHtml).toContain('3,300 JPY');
    expect(jpyHtml).not.toContain('3,300.00 JPY');

    const formHtml = renderLocale(
      <InstantiateTemplateForm
        roles={[
          {
            id: 'role-usd-1',
            roleKey: 'r1',
            signerRole: 'signer',
            roleLabel: 'Customer',
            routingOrder: 1,
            deliveryMode: 'link',
            requireEmailOtp: false,
            fixedUserId: null,
          },
        ]}
        title="Global MSA 2026"
        recipients={{ r1: { name: 'Jane Doe', email: '', phone: '', deliveryMode: 'link' } }}
        mergeVariables={['customer_name', 'items.description', 'items.line_total']}
        mergeValues={{ customer_name: 'Northwind Inc.' }}
        quoteItems={usdRows}
        quoteCurrency="USD"
        crmEnabled
        crmQuotes={[{ id: 'q-usd', number: 'BG-2026-0499', partyName: 'Northwind Inc.', total: '49.99', currency: 'USD' }]}
        selectedQuoteId="q-usd"
        autoSend={false}
        autoSendAllowed={false}
        error={null}
        pending={false}
        onChangeTitle={vi.fn()}
        onChangeRecipient={vi.fn()}
        onChangeAutoSend={vi.fn()}
        onSubmit={vi.fn()}
      />,
      'en',
    );
    expect(formHtml).toContain('49.99 USD');
    expect(formHtml).not.toContain('50 VND');
    expect(formHtml).toContain('BG-2026-0499 - Northwind Inc. (49.99 USD)');
    assertPairedLabels(formHtml);

    expect(normalizeSignQuoteCurrency(' usd ')).toBe('USD');
    expect(normalizeSignQuoteCurrency('bad')).toBe('VND');
    expect(normalizeSignQuoteCurrency('ZZZ')).toBe('VND');
    expect(
      resolvePrefillQuoteCurrency({
        prefillCurrency: 'USD',
        selectedQuoteCurrency: 'VND',
        currentCurrency: 'VND',
      }),
    ).toBe('USD');
    expect(
      resolvePrefillQuoteCurrency({
        prefillCurrency: undefined,
        selectedSalesOrderCurrency: 'EUR',
        selectedQuoteCurrency: 'USD',
        currentCurrency: 'VND',
      }),
    ).toBe('EUR');
    expect(
      resolvePrefillQuoteCurrency({
        prefillCurrency: undefined,
        selectedQuoteCurrency: 'USD',
        currentCurrency: 'VND',
      }),
    ).toBe('USD');

    // Prefill updates rows and currency atomically: switching to a quote/notes prefill with no quoteItems
    // must NEVER relabel already-populated USD rows as VND.
    const afterUsdPrefill = applyPrefillQuoteTableResult({
      currentItems: [createEmptyQuoteRow()],
      currentCurrency: 'VND',
      nextItems: usdRows,
      prefillCurrency: 'USD',
    });
    expect(afterUsdPrefill).toEqual({ items: usdRows, currency: 'USD' });

    const afterEmptyVndPrefill = applyPrefillQuoteTableResult({
      currentItems: afterUsdPrefill.items,
      currentCurrency: afterUsdPrefill.currency,
      nextItems: [],
      prefillCurrency: undefined,
      selectedQuoteCurrency: 'VND',
    });
    expect(afterEmptyVndPrefill).toEqual({ items: usdRows, currency: 'USD' });

    const vndRows: SignQuoteTableRowInput[] = [
      { description: 'Goi dich vu VN', unit: 'Goi', quantity: '1', unitPrice: '1000000', discountPercent: '0', vatRate: '10' },
    ];
    const afterVndPrefill = applyPrefillQuoteTableResult({
      currentItems: afterUsdPrefill.items,
      currentCurrency: afterUsdPrefill.currency,
      nextItems: vndRows,
      prefillCurrency: 'VND',
    });
    expect(afterVndPrefill).toEqual({ items: vndRows, currency: 'VND' });

    clientMocks.instantiate.mockResolvedValueOnce({
      envelopeId: '01900000-0000-7000-8000-000000000299',
      status: 'draft',
      version: 1,
      links: [],
    });
    await signApi.instantiateTemplate({
      templateId: '01900000-0000-7000-8000-000000000200',
      title: 'Global MSA 2026',
      recipients: [{ roleKey: 'r1', name: 'Jane Doe' }],
      quoteItems: usdRows,
      quoteCurrency: 'USD',
    });
    expect(clientMocks.instantiate).toHaveBeenCalledWith(
      expect.objectContaining({ quoteItems: usdRows, quoteCurrency: 'USD' }),
    );
  });
});

describe('Slice 13b i18n parity & English copy rules (#6722)', () => {
  function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
    const keys: string[] = [];
    for (const [k, v] of Object.entries(obj)) {
      const full = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        keys.push(...flattenKeys(v as Record<string, unknown>, full));
      } else {
        keys.push(full);
      }
    }
    return keys.sort();
  }

  it('maintains 100% VI/EN key parity across sign.diff, sign.lineage, and sign.templates.quoteTable with zero em dashes in English', () => {
    expect(flattenKeys(viCatalog.sign.diff)).toEqual(flattenKeys(en.sign.diff));
    expect(flattenKeys(viCatalog.sign.lineage)).toEqual(flattenKeys(en.sign.lineage));
    expect(flattenKeys(viCatalog.sign.templates.quoteTable)).toEqual(flattenKeys(en.sign.templates.quoteTable));

    const enStrings = [
      ...Object.values(en.sign.diff),
      ...Object.values(en.sign.lineage),
      ...Object.values(en.sign.templates.quoteTable),
    ];
    for (const value of enStrings) {
      expect(typeof value === 'string' && value.includes('\u2014')).toBe(false);
    }
  });
});
