// SPDX-License-Identifier: AGPL-3.0-only
// UI render tests for the Accounting Risk Control Hub (Wave 70a, #8125; Audit A9, #8259):
// verifies truncation warning banner (never displaying clean), foreign-currency VND conversion
// and missing FX rate notices, statutory threshold citation, and deterministic AI-off rendering.
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from '@tanstack/react-router';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
  type FinanceRiskControlSummary,
  type TaxRiskAuditOut,
} from '@ludy/kernel-contract';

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
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: cache.current,
    errorMessage: String,
    uploadFiles: vi.fn(),
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: '0190a000-0000-7000-8000-000000000001' }),
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'off' }),
}));

const { RiskControlView } = await import('../src/routes/risk-control.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');

const ENTITY_ID = '0190a000-0000-7000-8000-000000000001';

const CLEAN_AUDIT: TaxRiskAuditOut = {
  month: '2026-08',
  legalEntityId: ENTITY_ID,
  regime: 'tt99',
  score: 100,
  riskBand: 'low_risk',
  counts: { high: 0, medium: 0, low: 0, hardBlockers: 0 },
  pairs: [
    { key: 'invoices_vat', status: 'clean', highestSeverity: null, findings: [] },
    { key: 'vat_ledger', status: 'clean', highestSeverity: null, findings: [] },
    { key: 'bank_cash_arap', status: 'clean', highestSeverity: null, findings: [] },
    { key: 'payroll_ledger', status: 'clean', highestSeverity: null, findings: [] },
    { key: 'stock_ledger', status: 'clean', highestSeverity: null, findings: [] },
    { key: 'cash_threshold_unusual', status: 'clean', highestSeverity: null, findings: [] },
  ],
  findings: [],
};

async function renderRiskControl(summary: FinanceRiskControlSummary, locale: 'vi' | 'en' = 'vi'): Promise<string> {
  cache.current.clear();
  cache.current.setQueryData(['financeRiskControl', 'summary'], summary);
  cache.current.setQueryData(['financeMonthEnd', 'crossAudit'], CLEAN_AUDIT);

  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={cache.current}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          <RiskControlView slug="demo" />
        </IntlProvider>
      </QueryClientProvider>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  await router.load();
  return renderToString(<RouterProvider router={router} />);
}

beforeEach(() => {
  cache.current?.clear();
});

describe('RiskControlView (#8259)', () => {
  it('renders Vietnamese truncation warning, never displays clean, and works with AI off', async () => {
    const truncatedSummary: FinanceRiskControlSummary = {
      legalEntityId: ENTITY_ID,
      month: '2026-08',
      staleDays: 7,
      highValueThresholdVnd: '5000000',
      thresholdCitation: RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
      status: 'attention',
      severityCounts: { high: 0, medium: 0, low: 0 },
      totalFindings: 0,
      truncated: true,
      purchaseInvoicesTruncated: true,
      scannedPurchaseInvoices: 200,
      totalPurchaseInvoices: 245,
      staleProposalsTruncated: false,
      scannedStaleProposals: 0,
      totalStaleProposals: 0,
      duplicateInvoices: [],
      highValueMissingTaxCode: [],
      stalePendingProposals: [],
    };

    const html = await renderRiskControl(truncatedSummary, 'vi');
    expect(html).toContain('data-testid="risk-control-truncated-warning"');
    expect(html).toContain('200/245');
    expect(html).toContain('45');
    expect(html).toContain('Cần xem xét');
    expect(html).not.toContain('>An toàn<');
    expect(html).toContain('Quét chưa đủ');
    expect(html).toContain('48/2024/QH15');
    expect(html).toContain('181/2025/NĐ-CP');
    expect(html).not.toContain('data-testid="risk-control-ask-vy"');
    expect(html).not.toContain('data-testid="risk-control-ask-ly"');
  });

  it('renders foreign-currency VND equivalents and flags missing exchange rates', async () => {
    const fxSummary: FinanceRiskControlSummary = {
      legalEntityId: ENTITY_ID,
      month: '2026-08',
      staleDays: 7,
      highValueThresholdVnd: '5000000',
      thresholdCitation: RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
      status: 'critical',
      severityCounts: { high: 2, medium: 0, low: 0 },
      totalFindings: 2,
      truncated: false,
      purchaseInvoicesTruncated: false,
      scannedPurchaseInvoices: 2,
      totalPurchaseInvoices: 2,
      staleProposalsTruncated: false,
      scannedStaleProposals: 0,
      totalStaleProposals: 0,
      duplicateInvoices: [],
      highValueMissingTaxCode: [
        {
          documentId: '0190a000-0000-7000-8000-000000000101',
          partyId: '0190a000-0000-7000-8000-000000000201',
          partyName: 'Global Cloud Inc',
          invoiceNumber: 'USD-250',
          invoiceDate: '2026-08-14',
          total: '6362500',
          foreignTotal: '250',
          currency: 'USD',
          totalVnd: '6362500',
          exchangeRate: '25450',
          missingExchangeRate: false,
          appliedThresholdVnd: '5000000',
          thresholdCitation: RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
          severity: 'high',
        },
        {
          documentId: '0190a000-0000-7000-8000-000000000102',
          partyId: '0190a000-0000-7000-8000-000000000202',
          partyName: 'No Rate Vendor',
          invoiceNumber: 'EUR-90',
          invoiceDate: '2026-08-13',
          total: '90',
          foreignTotal: '90',
          currency: 'EUR',
          totalVnd: null,
          exchangeRate: null,
          missingExchangeRate: true,
          appliedThresholdVnd: '5000000',
          thresholdCitation: RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
          severity: 'high',
        },
      ],
      stalePendingProposals: [],
    };

    const html = await renderRiskControl(fxSummary, 'vi');
    expect(html).not.toContain('data-testid="risk-control-truncated-warning"');
    expect(html).toContain('Global Cloud Inc');
    expect(html).toContain('Quy đổi:');
    expect(html).toContain('No Rate Vendor');
    expect(html).toContain('Thiếu tỷ giá quy đổi VND');
  });
});
