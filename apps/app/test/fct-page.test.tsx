// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Foreign Contractor Tax (Form 01/NTNN) UI screen & helpers (issue #8574 FCT-2):
// covers decimal.js NET/GROSS preview, AI-off deterministic fallback, AI-on Ly pre-fill badge,
// draft/posted table actions, export & eTax receipt filing tab, and full vi/en i18n parity.
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { FctPeriodReportContract, FctSuggestResult } from '@ludy/kernel-contract';
import {
  formatFctPeriodKey,
  formatPercentRate,
  previewFctCalculation,
} from '../src/lib/fct.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => Promise.reject(new Error('not fetched')),
            retryOnMount: false,
          });
        }
        if (prop === 'mutationOptions') {
          return () => ({
            mutationFn: () => Promise.resolve({ proposalId: '0190a000-0000-7000-8000-000000009999' }),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: cache.current,
    apiFetch: vi.fn(),
    getCurrentOrg: () => 'acme',
    errorMessage: String,
    uploadFiles: vi.fn(),
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: '0190a000-0000-7000-8000-000000000001' }),
}));

const { FctPage } = await import('../src/routes/fct.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');
const viMessages = catalog('vi');
const enMessages = catalog('en');

const ENTITY_ID = '0190a000-0000-7000-8000-000000000001';
const DOC_ID = '0190a000-0000-7000-8000-000000000101';
const DRAFT_ID = '0190a000-0000-7000-8000-000000000201';
const POSTED_ID = '0190a000-0000-7000-8000-000000000202';

const SAMPLE_REPORT: FctPeriodReportContract = {
  legalEntityId: ENTITY_ID,
  period: { period: '2026-06', kind: 'month', from: '2026-06-01', to: '2026-06-30' },
  assessments: [
    {
      id: DRAFT_ID,
      legalEntityId: ENTITY_ID,
      period: '2026-06',
      purchaseDocumentId: null,
      invoiceSeries: 'META',
      invoiceNumber: 'AD-100',
      invoiceDate: '2026-06-05',
      partyId: '0190a000-0000-7000-8000-000000000301',
      partyName: 'Meta Platforms Ireland Ltd',
      partyTaxCode: null,
      contractMode: 'net',
      serviceCategory: 'services_saas',
      currency: 'USD',
      foreignAmount: '1000.00',
      exchangeRate: '25000',
      baseVnd: '25000000',
      citRate: '0.05',
      vatRate: '0.05',
      citTaxableVnd: '26315789',
      citAmountVnd: '1315789',
      vatTaxableVnd: '27700831',
      vatAmountVnd: '1385042',
      totalTaxVnd: '2700831',
      deductibleVat: true,
      status: 'draft',
      journalEntryId: null,
      createdBy: '0190a000-0000-7000-8000-000000000401',
      createdAt: '2026-06-05T10:00:00.000Z',
      updatedAt: '2026-06-05T10:00:00.000Z',
    },
    {
      id: POSTED_ID,
      legalEntityId: ENTITY_ID,
      period: '2026-06',
      purchaseDocumentId: null,
      invoiceSeries: 'LIC',
      invoiceNumber: 'SW-200',
      invoiceDate: '2026-06-08',
      partyId: '0190a000-0000-7000-8000-000000000302',
      partyName: 'Global Software Royalty Inc',
      partyTaxCode: null,
      contractMode: 'gross',
      serviceCategory: 'software_royalty',
      currency: 'USD',
      foreignAmount: '2000.00',
      exchangeRate: '25000',
      baseVnd: '50000000',
      citRate: '0.10',
      vatRate: '0',
      citTaxableVnd: '50000000',
      citAmountVnd: '5000000',
      vatTaxableVnd: '50000000',
      vatAmountVnd: '0',
      totalTaxVnd: '5000000',
      deductibleVat: false,
      status: 'posted',
      journalEntryId: '0190a000-0000-7000-8000-000000000501',
      createdBy: '0190a000-0000-7000-8000-000000000401',
      createdAt: '2026-06-08T10:00:00.000Z',
      updatedAt: '2026-06-08T10:00:00.000Z',
    },
  ],
  totals: {
    count: 2,
    draftCount: 1,
    postedCount: 1,
    voidedCount: 0,
    baseVnd: '75000000',
    citAmountVnd: '6315789',
    vatAmountVnd: '1385042',
    totalTaxVnd: '7700831',
  },
  filingLifecycle: 'receipt_stored',
  receipt: {
    receiptId: '0190a000-0000-7000-8000-000000000601',
    fileId: '0190a000-0000-7000-8000-000000000602',
    fileName: '01-ntnn-2026-06-etax.pdf',
    receiptNumber: '1102026000123456',
    submittedOn: '2026-06-20',
    createdAt: '2026-06-20T09:00:00.000Z',
  },
  candidates: [
    {
      documentId: DOC_ID,
      partyId: '0190a000-0000-7000-8000-000000000303',
      partyName: 'Amazon Web Services Singapore',
      partyTaxCode: null,
      invoiceSeries: 'AWS',
      invoiceNumber: 'INV-88',
      invoiceDate: '2026-06-12',
      currency: 'USD',
      foreignTotal: '500.00',
      exchangeRate: '25000',
      totalVnd: '12500000',
    },
  ],
};

const SUGGEST_AI_OFF: FctSuggestResult = {
  ai: 'off',
  fallback: true,
  suggestions: [
    {
      documentId: DOC_ID,
      suggestedCategory: 'services_saas',
      suggestedContractMode: 'net',
      citRate: '0.05',
      vatRate: '0.05',
      confidence: 'high',
      reason: 'Gợi ý nhóm Dịch vụ/SaaS/Quảng cáo (5% GTGT, 5% TNDN, hợp đồng NET theo TT 103); cần kiểm tra hợp đồng thực tế.',
      source: 'deterministic',
    },
  ],
};

const SUGGEST_AI_ON: FctSuggestResult = {
  ai: 'used',
  fallback: false,
  suggestions: [
    {
      documentId: DOC_ID,
      suggestedCategory: 'services_saas',
      suggestedContractMode: 'net',
      citRate: '0.05',
      vatRate: '0.05',
      confidence: 'high',
      reason: 'Gợi ý nhóm Dịch vụ/SaaS (5% GTGT, 5% TNDN, NET theo TT 103); cần kiểm tra hợp đồng.',
      source: 'ai',
    },
  ],
};

async function renderFct(opts: {
  locale?: 'vi' | 'en';
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  suggest?: FctSuggestResult;
  path?: string;
}): Promise<string> {
  cache.current.clear();
  const routePath = opts.path ?? '/acme/accounting/fct';
  const routeSlug = routePath.split('/')[1] || 'acme';
  cache.current.setQueryData(['org', 'get'], { slug: routeSlug, role: opts.role ?? 'owner' });
  cache.current.setQueryData(['financeTax', 'fctPeriod'], SAMPLE_REPORT);
  if (opts.suggest) {
    cache.current.setQueryData(['financeTax', 'fctSuggest'], opts.suggest);
  }

  const locale = opts.locale ?? 'vi';
  const rootRoute = createRootRoute();
  const fctRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/$slug/accounting/fct',
    component: () => (
      <QueryClientProvider client={cache.current}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          <FctPage />
        </IntlProvider>
      </QueryClientProvider>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([fctRoute]),
    history: createMemoryHistory({ initialEntries: [opts.path ?? '/acme/accounting/fct'] }),
  });
  await router.load();
  return renderToString(<RouterProvider router={router} />);
}

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...flattenKeys(v as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

describe('FCT client helpers & Form 01/NTNN UI (#8574 FCT-2)', () => {
  it('computes exact NET and GROSS Circular 103 previews via decimal.js', () => {
    const netPreview = previewFctCalculation({
      contractMode: 'net',
      serviceCategory: 'services_saas',
      foreignAmount: '1000',
      exchangeRate: '25000',
    });
    expect(netPreview).toEqual({
      baseVnd: '25000000',
      citAmountVnd: '1315789',
      vatAmountVnd: '1385042',
      totalTaxVnd: '2700831',
    });

    const grossPreview = previewFctCalculation({
      contractMode: 'gross',
      serviceCategory: 'software_royalty',
      foreignAmount: '2000',
      exchangeRate: '25000',
    });
    expect(grossPreview).toEqual({
      baseVnd: '50000000',
      citAmountVnd: '5000000',
      vatAmountVnd: '0',
      totalTaxVnd: '5000000',
    });

    expect(formatPercentRate('0.05')).toBe('5%');
    expect(formatPercentRate('0')).toBe('0%');
    expect(formatFctPeriodKey('month', 2026, 6, 2)).toBe('2026-06');
    expect(formatFctPeriodKey('quarter', 2026, 6, 2)).toBe('2026-Q2');
  });

  it('renders cleanly in AI-off deterministic fallback mode with StatStrip, candidates, drafts, and export buttons', async () => {
    const html = await renderFct({ locale: 'vi', suggest: SUGGEST_AI_OFF });
    expect(html).toContain('data-testid="fct-kpis"');
    expect(html).toContain('data-testid="fct-candidates-panel"');
    expect(html).toContain('data-ai-mode="fallback"');
    expect(html).toContain('Amazon Web Services Singapore');
    expect(html).toContain(`data-testid="fct-candidate-add-${DOC_ID}"`);
    expect(html).toContain(`data-testid="fct-row-${DRAFT_ID}"`);
    expect(html).toContain(`data-testid="fct-post-${DRAFT_ID}"`);
    expect(html).toContain(`data-testid="fct-void-${DRAFT_ID}"`);
    expect(html).toContain(`data-testid="fct-journal-link-${POSTED_ID}"`);
    expect(html).toContain('data-testid="fct-export-xlsx"');
    expect(html).toContain('data-testid="fct-export-xml"');
    // Owner Directive #1210: Ly is never conversational (zero chat drawer / chat wording)
    expect(html.toLowerCase()).not.toContain('chat with ly');
  });

  it('renders AI-on Ly pre-fill badge when financeTax.fctSuggest returns ai: used', async () => {
    const html = await renderFct({ locale: 'en', suggest: SUGGEST_AI_ON });
    expect(html).toContain('data-ai-mode="ai"');
    expect(html).toContain('Ly suggestion (AI)');
    expect(html).toContain('Add to 01/NTNN');
    expect(html).toContain('Submit R3 posting');
    expect(html).toContain('Void draft');
  });

  it('maintains 100% vi/en i18n key parity for fct and navigation/meter labels', () => {
    const viFctKeys = flattenKeys(viMessages.fct as unknown as Record<string, unknown>);
    const enFctKeys = flattenKeys(enMessages.fct as unknown as Record<string, unknown>);
    expect(viFctKeys).toEqual(enFctKeys);
    expect(viFctKeys.length).toBeGreaterThan(40);

    expect(viMessages.aiMeter.features.finance_fct_classify).toBeTruthy();
    expect(enMessages.aiMeter.features.finance_fct_classify).toBeTruthy();
    expect(viMessages.nav.fct).toBeTruthy();
    expect(enMessages.nav.fct).toBeTruthy();
    expect(viMessages.nav.financeSidebar.taxFct).toBeTruthy();
    expect(enMessages.nav.financeSidebar.taxFct).toBeTruthy();
    expect(viMessages.financeMonthEndHub.receipts.fctLink).toBeTruthy();
    expect(enMessages.financeMonthEndHub.receipts.fctLink).toBeTruthy();
  });
});
