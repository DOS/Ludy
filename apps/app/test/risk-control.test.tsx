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
  type SupplierRiskScanOut,
  type SupplierRiskSummaryOut,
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
const { computeSupplierRiskScanDigest } = await import('../src/components/finance/supplier-risk-panel.tsx');
const {
  buildDecree441ReviewCsv,
  escapeDecree441CsvCell,
  isVnOrgForDecree441,
} = await import('../src/components/finance/decree-441-checklist-dialog.tsx');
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

async function renderRiskControl(
  summary: FinanceRiskControlSummary,
  locale: 'vi' | 'en' = 'vi',
  options?: {
    audit?: TaxRiskAuditOut;
    supplierRiskSummary?: SupplierRiskSummaryOut;
    org?: { localizationPack?: string; countryCode?: string };
  },
): Promise<string> {
  cache.current.clear();
  cache.current.setQueryData(['financeRiskControl', 'summary'], summary);
  const audit = options?.audit ?? CLEAN_AUDIT;
  cache.current.setQueryData(['financeMonthEnd', 'crossAudit'], audit);
  if (options?.org) {
    cache.current.setQueryData(['org', 'get'], options.org);
  }
  if (options?.supplierRiskSummary) {
    const scanDigest = audit.supplierRisk ? computeSupplierRiskScanDigest(audit.supplierRisk) : null;
    cache.current.setQueryData(
      ['financeMonthEnd', 'supplierRiskSummary', scanDigest],
      options.supplierRiskSummary,
    );
  }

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

  it('renders all 4 supplier-risk finding groups, VND exposures, legal citations on supplier & tax-risk findings, deep links, and AI-off deterministic Ly card with zero Hoi Ly buttons (#10816)', async () => {
    const cleanSummary: FinanceRiskControlSummary = {
      legalEntityId: ENTITY_ID,
      month: '2026-08',
      staleDays: 7,
      highValueThresholdVnd: '5000000',
      thresholdCitation: RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
      status: 'attention',
      severityCounts: { high: 0, medium: 0, low: 0 },
      totalFindings: 0,
      truncated: false,
      purchaseInvoicesTruncated: false,
      scannedPurchaseInvoices: 12,
      totalPurchaseInvoices: 12,
      staleProposalsTruncated: false,
      scannedStaleProposals: 0,
      totalStaleProposals: 0,
      duplicateInvoices: [],
      highValueMissingTaxCode: [],
      stalePendingProposals: [],
    };

    const supplierRisk: SupplierRiskScanOut = {
      asOfDate: '2026-08-31',
      findings: [
        {
          code: 'split_5m_cluster',
          severity: 'high',
          legalRefId: 'vn/nd/181-2025-nd-cp/art-26',
          asOfDate: '2026-08-18',
          vatExposure: '820000',
          citExposure: '1640000',
          totalExposure: '2460000',
          affectedDocumentIds: ['doc-1', 'doc-2'],
          sellerKey: 'mst:0101234567',
          sellerTaxCode: '0101234567',
          partyId: 'party-1',
          remediationVi: 'Bổ sung UNC chuyển khoản cho cụm hóa đơn 4-5 triệu trong 7 ngày.',
          remediationEn: 'Attach bank transfer proof for the 4M-5M rolling 7-day cluster.',
          metrics: {
            invoiceCount: 2,
            clusterTotal: '9020000',
            windowFrom: '2026-08-12',
            windowTo: '2026-08-18',
          },
        },
        {
          code: 'round_service_undocumented',
          severity: 'medium',
          legalRefId: 'vn/tt/96-2015-btc/art-4',
          asOfDate: '2026-08-20',
          vatExposure: '2000000',
          citExposure: '4000000',
          totalExposure: '6000000',
          affectedDocumentIds: ['doc-3'],
          sellerKey: 'mst:0309876543',
          sellerTaxCode: '0309876543',
          partyId: 'party-2',
          remediationVi: 'Đính kèm hợp đồng dịch vụ và biên bản nghiệm thu.',
          remediationEn: 'Attach service contract and acceptance minutes.',
          metrics: {
            invoiceCount: 1,
            flaggedTotal: '22000000',
            monthlyTotal: '22000000',
            month: '2026-08',
            triggerKind: 'single_10m',
          },
        },
        {
          code: 'deferred_5m_overdue_or_no_contract',
          severity: 'high',
          legalRefId: 'vn/nd/181-2025-nd-cp/art-26',
          asOfDate: '2026-08-22',
          vatExposure: '1000000',
          citExposure: '2000000',
          totalExposure: '3000000',
          affectedDocumentIds: ['doc-4'],
          sellerKey: 'mst:0105556667',
          sellerTaxCode: '0105556667',
          partyId: 'party-3',
          remediationVi: 'Hoàn tất chuyển khoản cho hóa đơn trả chậm quá hạn.',
          remediationEn: 'Complete bank transfer for overdue deferred invoice.',
          metrics: {
            invoiceCount: 1,
            unsettledTotal: '11000000',
            overdueCount: 1,
            missingContractCount: 1,
            maxDaysOverdue: 14,
            evaluatedAsOfDate: '2026-08-31',
          },
        },
        {
          code: 'risky_seller_mst',
          severity: 'high',
          legalRefId: 'vn/nd/123-2020-cp/art-10',
          asOfDate: '2026-08-25',
          vatExposure: '500000',
          citExposure: '1000000',
          totalExposure: '1500000',
          affectedDocumentIds: ['doc-5'],
          sellerKey: 'mst:0109998887',
          sellerTaxCode: '0109998887',
          partyId: 'party-4',
          remediationVi: 'Kiểm tra trạng thái bỏ địa chỉ kinh doanh của người bán trên cổng thuế.',
          remediationEn: 'Verify seller absconded status on the tax portal.',
          metrics: {
            invoiceCount: 1,
            invoiceTotal: '5500000',
            mstStatus: 'abandoned',
          },
        },
      ],
      summary: {
        totalFindings: 4,
        highCount: 3,
        mediumCount: 1,
        lowCount: 0,
        byCode: {
          split_5m_cluster: 1,
          round_service_undocumented: 1,
          deferred_5m_overdue_or_no_contract: 1,
          risky_seller_mst: 1,
        },
        totalVatExposure: '4320000',
        totalCitExposure: '8640000',
        totalExposure: '12960000',
        affectedDocumentCount: 5,
        scannedDocumentCount: 12,
        truncated: false,
      },
    };

    const auditWithFindings: TaxRiskAuditOut = {
      ...CLEAN_AUDIT,
      score: 60,
      riskBand: 'needs_review',
      counts: { high: 1, medium: 0, low: 0, hardBlockers: 1 },
      pairs: [
        {
          key: 'cash_threshold_unusual',
          status: 'finding',
          highestSeverity: 'high',
          findings: [
            {
              pair: 'cash_threshold_unusual',
              code: 'cash_voucher_above_threshold',
              severity: 'high',
              hardBlocker: true,
              count: 2,
              amount: '12000000',
              legalRefId: 'vn/nd/181-2025-nd-cp/art-26',
              asOfDate: '2026-08-31',
            },
          ],
        },
        ...CLEAN_AUDIT.pairs.filter((p) => p.key !== 'cash_threshold_unusual'),
      ],
      findings: [
        {
          pair: 'cash_threshold_unusual',
          code: 'cash_voucher_above_threshold',
          severity: 'high',
          hardBlocker: true,
          count: 2,
          amount: '12000000',
          legalRefId: 'vn/nd/181-2025-nd-cp/art-26',
          asOfDate: '2026-08-31',
        },
      ],
      supplierRisk,
    };

    const htmlVi = await renderRiskControl(cleanSummary, 'vi', {
      audit: auditWithFindings,
      supplierRiskSummary: {
        ai: 'off',
        summary: 'Tóm tắt quy tắc: cần ưu tiên xử lý 3 cảnh báo mức cao trước khi khóa kỳ.',
        fallback: true,
      },
    });

    // All 4 finding groups + KPI exposure strip render cleanly
    expect(htmlVi).toContain('data-testid="supplier-risk-panel"');
    expect(htmlVi).toContain('data-testid="supplier-risk-group-split_5m_cluster"');
    expect(htmlVi).toContain('data-testid="supplier-risk-group-round_service_undocumented"');
    expect(htmlVi).toContain('data-testid="supplier-risk-group-deferred_5m_overdue_or_no_contract"');
    expect(htmlVi).toContain('data-testid="supplier-risk-group-risky_seller_mst"');
    expect(htmlVi).toContain('4.320.000');
    expect(htmlVi).toContain('8.640.000');
    expect(htmlVi).toContain('12.960.000');

    // Interactive <LegalCitationBadge> appears on supplier-risk, existing tax-risk, and threshold sections
    expect(htmlVi).toContain('data-testid="supplier-risk-legal-badge-split_5m_cluster-0"');
    expect(htmlVi).toContain('data-testid="supplier-risk-legal-badge-round_service_undocumented-0"');
    expect(htmlVi).toContain('data-testid="supplier-risk-legal-badge-deferred_5m_overdue_or_no_contract-0"');
    expect(htmlVi).toContain('data-testid="supplier-risk-legal-badge-risky_seller_mst-0"');
    expect(htmlVi).toContain('data-testid="risk-control-finding-legal-badge-cash_voucher_above_threshold"');
    expect(htmlVi).toContain('data-testid="risk-control-threshold-legal-badge"');
    expect(htmlVi).toContain('NĐ 181/2025/NĐ-CP Điều 26');
    expect(htmlVi).toContain('TT 96/2015/TT-BTC Điều 4');
    expect(htmlVi).toContain('NĐ 123/2020/NĐ-CP Điều 10');

    // Deep-links to purchase docs (filtered by period), vendors (filtered by MST), and Closed-Loop Document Requests
    expect(htmlVi).toContain('/demo/documents?q=');
    expect(htmlVi).toContain('/demo/vendors?q=0101234567');
    expect(htmlVi).toContain('/demo/bank?');
    expect(htmlVi).toContain('docRequests=open');

    // Autonomous Ly card in deterministic fallback mode; ZERO "Hỏi Ly" / "Ask Ly" chat buttons
    expect(htmlVi).toContain('data-testid="supplier-risk-ly-summary"');
    expect(htmlVi).toContain('data-ai-mode="fallback"');
    expect(htmlVi).toContain('Tóm tắt quy tắc: cần ưu tiên xử lý 3 cảnh báo mức cao trước khi khóa kỳ.');
    expect(htmlVi).not.toMatch(/Hỏi\s+Ly|Hoi\s+Ly|Ask\s+Ly/i);

    // AI-used mode renders with proposal attribution and English locale parity
    const htmlEn = await renderRiskControl(cleanSummary, 'en', {
      audit: auditWithFindings,
      supplierRiskSummary: {
        ai: 'used',
        summary: 'Prioritize reviewing 3 high-severity supplier risk alerts totaling 12,960,000 VND exposure.',
        fallback: false,
      },
    });
    expect(htmlEn).toContain('data-ai-mode="ai"');
    expect(htmlEn).toContain('Prioritize reviewing 3 high-severity supplier risk alerts');
    expect(htmlEn).toContain('AI summary');
    expect(htmlEn).not.toMatch(/Hỏi\s+Ly|Hoi\s+Ly|Ask\s+Ly/i);
  });

  it('never renders internal Postgres UUID sellerKey fallbacks when sellerTaxCode is null (#10816)', async () => {
    const cleanSummary: FinanceRiskControlSummary = {
      legalEntityId: ENTITY_ID,
      month: '2026-08',
      staleDays: 7,
      highValueThresholdVnd: '5000000',
      thresholdCitation: RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
      status: 'attention',
      severityCounts: { high: 0, medium: 0, low: 0 },
      totalFindings: 0,
      truncated: false,
      purchaseInvoicesTruncated: false,
      scannedPurchaseInvoices: 2,
      totalPurchaseInvoices: 2,
      staleProposalsTruncated: false,
      scannedStaleProposals: 0,
      totalStaleProposals: 0,
      duplicateInvoices: [],
      highValueMissingTaxCode: [],
      stalePendingProposals: [],
    };

    const partyUuid = '550e8400-e29b-41d4-a716-446655440000';
    const docUuid = '660e8400-e29b-41d4-a716-446655440000';
    const uuidAudit: TaxRiskAuditOut = {
      ...CLEAN_AUDIT,
      supplierRisk: {
        asOfDate: '2026-08-31',
        findings: [
          {
            code: 'round_service_undocumented',
            severity: 'medium',
            legalRefId: 'vn/tt/96-2015-btc/art-4',
            asOfDate: '2026-08-20',
            vatExposure: '1000000',
            citExposure: '2000000',
            totalExposure: '3000000',
            affectedDocumentIds: ['doc-a'],
            sellerKey: `party:${partyUuid}`,
            sellerTaxCode: null,
            partyId: partyUuid,
            remediationVi: 'Đính kèm hợp đồng dịch vụ.',
            remediationEn: 'Attach service contract.',
            metrics: { invoiceCount: 1, monthlyTotal: '11000000' },
          },
          {
            code: 'deferred_5m_overdue_or_no_contract',
            severity: 'high',
            legalRefId: 'vn/nd/181-2025-nd-cp/art-26',
            asOfDate: '2026-08-22',
            vatExposure: '500000',
            citExposure: '1000000',
            totalExposure: '1500000',
            affectedDocumentIds: [docUuid],
            sellerKey: `doc:${docUuid}`,
            sellerTaxCode: null,
            partyId: null,
            remediationVi: 'Bổ sung hợp đồng trả chậm.',
            remediationEn: 'Attach deferred payment contract.',
            metrics: { invoiceCount: 1, overdueCount: 1, maxDaysOverdue: 5 },
          },
        ],
        summary: {
          totalFindings: 2,
          highCount: 1,
          mediumCount: 1,
          lowCount: 0,
          byCode: {
            split_5m_cluster: 0,
            round_service_undocumented: 1,
            deferred_5m_overdue_or_no_contract: 1,
            risky_seller_mst: 0,
          },
          totalVatExposure: '1500000',
          totalCitExposure: '3000000',
          totalExposure: '4500000',
          affectedDocumentCount: 2,
          scannedDocumentCount: 2,
          truncated: false,
        },
      },
    };

    const htmlVi = await renderRiskControl(cleanSummary, 'vi', { audit: uuidAudit });
    expect(htmlVi).not.toContain(partyUuid);
    expect(htmlVi).not.toContain(docUuid);
    expect(htmlVi).toContain('Nhà cung cấp chưa có MST');
    expect(htmlVi).toContain('Chứng từ chưa gắn nhà cung cấp');

    const htmlEn = await renderRiskControl(cleanSummary, 'en', { audit: uuidAudit });
    expect(htmlEn).not.toContain(partyUuid);
    expect(htmlEn).not.toContain(docUuid);
    expect(htmlEn).toContain('Supplier missing tax ID');
    expect(htmlEn).toContain('Unlinked purchase document');
  });

  it('renders keyboard-focusable horizontal scroll regions and sr-only captions on all 3 wide tables without redundant overflow wrappers (#11233)', async () => {
    const populatedSummary: FinanceRiskControlSummary = {
      legalEntityId: ENTITY_ID,
      month: '2026-08',
      staleDays: 7,
      highValueThresholdVnd: '5000000',
      thresholdCitation: RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
      status: 'critical',
      severityCounts: { high: 2, medium: 1, low: 0 },
      totalFindings: 3,
      truncated: false,
      purchaseInvoicesTruncated: false,
      scannedPurchaseInvoices: 3,
      totalPurchaseInvoices: 3,
      staleProposalsTruncated: false,
      scannedStaleProposals: 1,
      totalStaleProposals: 1,
      duplicateInvoices: [
        {
          partyId: '0190a000-0000-7000-8000-000000000301',
          partyName: 'Công ty TNHH Hòa Bình',
          normalizedInvoiceNumber: '0000123',
          invoiceNumberDisplay: '0000123',
          count: 2,
          totalAmount: '12000000',
          hasMissingExchangeRate: false,
          documentIds: [
            '0190a000-0000-7000-8000-000000000401',
            '0190a000-0000-7000-8000-000000000402',
          ],
          latestInvoiceDate: '2026-08-20',
          severity: 'high',
        },
      ],
      highValueMissingTaxCode: [
        {
          documentId: '0190a000-0000-7000-8000-000000000403',
          partyId: '0190a000-0000-7000-8000-000000000302',
          partyName: 'Công ty Dịch vụ ABC',
          invoiceNumber: 'INV-999',
          invoiceDate: '2026-08-18',
          total: '8000000',
          foreignTotal: null,
          currency: 'VND',
          totalVnd: '8000000',
          exchangeRate: null,
          missingExchangeRate: false,
          appliedThresholdVnd: '5000000',
          thresholdCitation: RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
          severity: 'high',
        },
      ],
      stalePendingProposals: [
        {
          proposalId: '0190a000-0000-7000-8000-000000000501',
          command: 'finance.voucher.post',
          title: 'Duyệt phiếu chi tháng 8',
          createdAt: '2026-08-05T09:00:00Z',
          ageDays: 10,
          severity: 'medium',
        },
      ],
    };

    const html = await renderRiskControl(populatedSummary, 'vi');

    const containers = [...html.matchAll(/<div[^>]*data-slot="table-container"[^>]*>/gi)].map((m) => m[0]);
    expect(containers.length).toBeGreaterThanOrEqual(3);

    const labelledByIds: string[] = [];
    for (const tag of containers) {
      expect(tag).toContain('tabindex="0"');
      expect(tag).toContain('role="region"');
      const labelledBy = /aria-labelledby="([^"]+)"/.exec(tag)?.[1];
      expect(labelledBy).toBeTruthy();
      if (labelledBy) {
        labelledByIds.push(labelledBy);
        expect(html).toContain(`id="${labelledBy}"`);
      }
    }
    expect(new Set(labelledByIds).size).toBe(labelledByIds.length);

    const captions = [...html.matchAll(/<caption[^>]*data-slot="table-caption"[^>]*class="[^"]*sr-only[^"]*"[^>]*>/gi)];
    expect(captions.length).toBeGreaterThanOrEqual(3);

    // No redundant outer <div class="overflow-x-auto"> wrapping data-slot="table-container"
    expect(html).not.toMatch(/<div class="overflow-x-auto">\s*<div[^>]*data-slot="table-container"/);
  });

  it('shows VAT-cut transition findings with their invoices, as a prompt to review and not a conclusion (#14427)', async () => {
    const summary: FinanceRiskControlSummary = {
      month: '2027-01',
      legalEntityId: ENTITY_ID,
      status: 'clean',
      highValueThresholdVnd: '5000000',
      thresholdCitation: RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
      staleDays: 7,
      totalFindings: 0,
      severityCounts: { high: 0, medium: 0, low: 0 },
      scannedPurchaseInvoices: 0,
      totalPurchaseInvoices: 0,
      purchaseInvoicesTruncated: false,
      scannedStaleProposals: 0,
      totalStaleProposals: 0,
      staleProposalsTruncated: false,
      truncated: false,
      duplicateInvoices: [],
      highValueMissingTaxCode: [],
      stalePendingProposals: [],
    };
    const base = { pair: 'invoices_vat' as const, hardBlocker: false, asOfDate: '2027-01-31' };
    const findings = [
      { ...base, code: 'vat_cut_late_spike', severity: 'low' as const, count: 7, amount: '150000000' },
      { ...base, code: 'vat_cut_rate_after_end', severity: 'high' as const, count: 4, amount: '4320000' },
      { ...base, code: 'vat_cut_timing_mismatch', severity: 'medium' as const, count: 1, amount: '11000000' },
    ];
    const audit: TaxRiskAuditOut = {
      ...CLEAN_AUDIT,
      month: '2027-01',
      pairs: CLEAN_AUDIT.pairs.map((p) => (p.key === 'invoices_vat' ? { ...p, status: 'finding' as const, highestSeverity: 'high' as const, findings } : p)),
      findings,
      vatCutTransition: {
        stage: 'after',
        endDate: '2026-12-31',
        spike: { lateCount: 7, lateValue: '150000000', baselineMonths: 3, baselineCount: '4.7', baselineValue: '50000000' },
        invoices: [
          ...[1, 2, 3, 4].map((n) => ({
            id: `00000000-0000-4000-8000-00000000010${n}`,
            findingCode: 'vat_cut_rate_after_end' as const,
            reference: `C27TAA ${n}`,
            invoiceDate: '2027-01-05',
            relatedDate: null,
            counterparty: 'Khách A',
            amount: '1080000',
          })),
          {
            id: '00000000-0000-4000-8000-000000000109',
            findingCode: 'vat_cut_timing_mismatch',
            reference: 'C27TAA 9',
            invoiceDate: '2027-01-04',
            relatedDate: '2026-12-30',
            counterparty: null,
            amount: '11000000',
          },
        ],
        truncated: true,
      },
    };

    const vi = await renderRiskControl(summary, 'vi', { audit });
    expect(vi).toContain('data-testid="vat-cut-review-vat_cut_late_spike"');
    expect(vi).toContain('có thể hoàn toàn bình thường');
    expect(vi).toContain('không phải kết luận sai phạm');
    expect(vi).toContain('10129/CT-VP');
    expect(vi).toContain('4,7 hóa đơn');
    // The three largest first, the rest behind a button a keyboard and a finger can use.
    expect(vi).toContain('C27TAA 3');
    expect(vi).not.toContain('C27TAA 4');
    expect(vi).toContain('aria-expanded="false"');
    expect(vi).toContain('Xem 4 hóa đơn lớn nhất');
    expect(vi).toContain('bán hoặc giao ngày 30/12/2026');
    expect(vi).toContain('mới rà soát các hóa đơn lớn nhất');
    expect(vi).not.toMatch(/Hỏi\s+Ly|trốn thuế|gian lận/i);

    const en = await renderRiskControl(summary, 'en', { audit });
    expect(en).toContain('not a finding of wrongdoing');
    expect(en).toContain('Show the 4 largest invoices');

    const global = await renderRiskControl(summary, 'en', { audit, org: { localizationPack: 'global', countryCode: 'US' } });
    expect(global).not.toContain('vat-cut-review-');
  });

  it('clearly distinguishes VAT non-cash flags from CIT Decree 441/2026/ND-CP verification items with AI off (#11958)', async () => {
    const decree441Summary: FinanceRiskControlSummary = {
      month: '2026-12',
      legalEntityId: ENTITY_ID,
      status: 'clean',
      highValueThresholdVnd: '5000000',
      thresholdCitation: RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
      staleDays: 7,
      totalFindings: 0,
      severityCounts: { high: 0, medium: 0, low: 0 },
      scannedPurchaseInvoices: 3,
      totalPurchaseInvoices: 3,
      purchaseInvoicesTruncated: false,
      scannedStaleProposals: 0,
      totalStaleProposals: 0,
      staleProposalsTruncated: false,
      truncated: false,
      duplicateInvoices: [],
      highValueMissingTaxCode: [],
      stalePendingProposals: [],
    };
    const vatFinding = {
      pair: 'cash_threshold_unusual' as const,
      code: 'non_cash_invoice_unchecked',
      severity: 'high' as const,
      hardBlocker: true,
      count: 1,
      amount: '600000',
      legalRefId: 'vn/nd/181-2025-nd-cp/art-26',
      asOfDate: '2026-12-31',
    };
    const citPurchaseFinding = {
      pair: 'cit_deductibility_provisional' as const,
      code: 'cit_decree441_cash_purchase_review',
      severity: 'medium' as const,
      hardBlocker: false,
      count: 2,
      amount: '5500000',
      legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
      asOfDate: '2026-12-31',
    };
    const citPayrollFinding = {
      pair: 'cit_deductibility_provisional' as const,
      code: 'cit_decree441_cash_payroll_review',
      severity: 'medium' as const,
      hardBlocker: false,
      count: 1,
      amount: '7500000',
      legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
      asOfDate: '2026-12-31',
    };

    const auditWithDecree441: TaxRiskAuditOut = {
      ...CLEAN_AUDIT,
      month: '2026-12',
      score: 70,
      riskBand: 'needs_review',
      counts: { high: 1, medium: 2, low: 0, hardBlockers: 1 },
      pairs: [
        ...CLEAN_AUDIT.pairs.map((p) =>
          p.key === 'cash_threshold_unusual'
            ? { ...p, status: 'finding' as const, highestSeverity: 'high' as const, findings: [vatFinding] }
            : p,
        ),
        {
          key: 'cit_deductibility_provisional' as const,
          status: 'finding' as const,
          highestSeverity: 'medium' as const,
          findings: [citPurchaseFinding, citPayrollFinding],
        },
      ],
      findings: [vatFinding, citPurchaseFinding, citPayrollFinding],
    };

    const htmlVi = await renderRiskControl(decree441Summary, 'vi', { audit: auditWithDecree441 });
    expect(htmlVi).toContain('data-testid="risk-control-finding-non_cash_invoice_unchecked"');
    expect(htmlVi).toContain('data-testid="risk-control-vat-scope-badge"');
    expect(htmlVi).toContain('Khấu trừ thuế GTGT đầu vào');
    expect(htmlVi).toContain('NĐ 181/2025/NĐ-CP Điều 26');

    expect(htmlVi).toContain('data-testid="risk-control-finding-cit_decree441_cash_purchase_review"');
    expect(htmlVi).toContain('data-testid="risk-control-finding-cit_decree441_cash_payroll_review"');
    expect(htmlVi).toContain('data-testid="risk-control-decree441-verify-badge"');
    expect(htmlVi).toContain('Cần kế toán xác minh ngoại lệ Nghị định 441/2026/NĐ-CP');
    expect(htmlVi).toContain('data-testid="risk-control-decree441-no-auto-note"');
    expect(htmlVi).toContain('NĐ 441/2026/NĐ-CP');

    // Checklist trigger buttons and CSV export action render with >= 44px touch targets (#12020)
    expect(htmlVi).toContain('data-testid="risk-control-decree441-export-csv"');
    expect(htmlVi).toContain('Xuất danh sách rà soát NĐ 441 (CSV)');
    expect(htmlVi).toContain('data-testid="risk-control-decree441-checklist-btn-cit_decree441_cash_purchase_review"');
    expect(htmlVi).toContain('data-testid="risk-control-decree441-checklist-btn-cit_decree441_cash_payroll_review"');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).not.toMatch(/Hỏi\s+Ly|Hoi\s+Ly|Ask\s+Ly/i);

    // English locale parity
    const htmlEn = await renderRiskControl(decree441Summary, 'en', { audit: auditWithDecree441 });
    expect(htmlEn).toContain('Export Decree 441 review list (CSV)');
    expect(htmlEn).toContain('Inspect evidence checklist');
    expect(htmlEn).toContain('Needs accountant verification under Decree 441/2026/ND-CP');
    expect(htmlEn).not.toMatch(/Hỏi\s+Ly|Hoi\s+Ly|Ask\s+Ly/i);

    // Hidden cleanly when zero Decree 441 findings exist
    const htmlClean = await renderRiskControl(decree441Summary, 'vi', { audit: CLEAN_AUDIT });
    expect(htmlClean).not.toContain('data-testid="risk-control-decree441-export-csv"');
    expect(htmlClean).not.toContain('data-testid="risk-control-decree441-checklist-btn-cit_decree441_cash_purchase_review"');
    expect(htmlClean).not.toContain('data-testid="risk-control-decree441-verify-badge"');

    // Hidden cleanly for non-VN orgs even if audit contains Decree 441 items
    const htmlGlobal = await renderRiskControl(decree441Summary, 'en', {
      audit: auditWithDecree441,
      org: { localizationPack: 'global', countryCode: 'US' },
    });
    expect(htmlGlobal).not.toContain('data-testid="risk-control-decree441-export-csv"');
    expect(htmlGlobal).not.toContain('data-testid="risk-control-decree441-checklist-btn-cit_decree441_cash_purchase_review"');
    expect(htmlGlobal).not.toContain('data-testid="risk-control-decree441-checklist-btn-cit_decree441_cash_payroll_review"');
    expect(htmlGlobal).not.toContain('data-testid="risk-control-decree441-verify-badge"');

    // Truncated Decree 441 scan with zero findings must NEVER render Pair 7 as clean
    const truncatedZeroAudit: TaxRiskAuditOut = {
      ...CLEAN_AUDIT,
      month: '2026-12',
      pairs: [
        ...CLEAN_AUDIT.pairs,
        {
          key: 'cit_deductibility_provisional',
          status: 'clean',
          highestSeverity: null,
          findings: [],
        },
      ],
      findings: [],
      decree441Truncated: true,
    };
    const htmlTruncatedZero = await renderRiskControl(decree441Summary, 'vi', { audit: truncatedZeroAudit });
    expect(htmlTruncatedZero).toContain('data-testid="risk-control-decree441-truncated-note"');
    expect(htmlTruncatedZero).toContain('Quét chưa đủ');
    const pair7Slice = htmlTruncatedZero.slice(
      htmlTruncatedZero.indexOf('data-testid="risk-control-pair-cit_deductibility_provisional"'),
    );
    expect(pair7Slice).not.toContain('>Khớp<');
    expect(pair7Slice).not.toContain('Không phát hiện chênh lệch trong kỳ.');
  });

  it('builds formula-safe UTF-8 BOM Decree 441 CSV with canonical decimal VND amounts and UUID sanitization (#12020)', () => {
    expect(isVnOrgForDecree441({ localizationPack: 'vn' })).toBe(true);
    expect(isVnOrgForDecree441({ localizationPack: 'global' })).toBe(false);
    expect(isVnOrgForDecree441('vn')).toBe(true);
    expect(isVnOrgForDecree441('global')).toBe(false);
    expect(isVnOrgForDecree441(undefined)).toBe(true);

    // Formula neutralization across =, +, -, @, \t, \r, and leading spaces before formula characters
    expect(escapeDecree441CsvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(escapeDecree441CsvCell('+1+2')).toBe("'+1+2");
    expect(escapeDecree441CsvCell('-500')).toBe("'-500");
    expect(escapeDecree441CsvCell('@cmd')).toBe("'@cmd");
    expect(escapeDecree441CsvCell('\t=1+1')).toBe("'\t=1+1");
    expect(escapeDecree441CsvCell('\r=1+1')).toBe('"\'\r=1+1"');
    expect(escapeDecree441CsvCell(' =HYPERLINK("http://evil.example","x")')).toBe(
      '"\' =HYPERLINK(""http://evil.example"",""x"")"',
    );
    expect(escapeDecree441CsvCell('5500000')).toBe('5500000');

    const rawUuid = '550e8400-e29b-41d4-a716-446655440000';
    const csvVi = buildDecree441ReviewCsv({
      period: '2026-12',
      locale: 'vi',
      findings: [
        {
          pair: 'cit_deductibility_provisional',
          code: 'cit_decree441_cash_purchase_review',
          severity: 'medium',
          hardBlocker: false,
          count: 2,
          amount: '5500000',
          legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
          asOfDate: '2026-12-31',
        },
        {
          pair: 'cit_deductibility_provisional',
          code: 'cit_decree441_cash_payroll_review',
          severity: 'medium',
          hardBlocker: false,
          count: 1,
          amount: '7500000',
          legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
          asOfDate: '2026-12-31',
        },
      ],
      candidates: [
        {
          id: rawUuid,
          findingCode: 'cit_decree441_cash_purchase_review',
          sourceKind: 'cash_voucher',
          reference: '=PC00001',
          transactionDate: '2026-12-15',
          counterparty: '+Nguyen Van A, Nong San',
          amount: '3000000.00',
          groupDayTotal: '5500000',
          category: 'agricultural_or_01_tndn_cash_purchase',
          triggerReason: 'same_day_total',
          legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
        },
        {
          id: '0190a000-0000-7000-8000-000000000999',
          findingCode: 'cit_decree441_cash_payroll_review',
          sourceKind: 'cash_voucher',
          reference: rawUuid,
          transactionDate: '2026-12-25',
          counterparty: rawUuid,
          amount: '7500000',
          groupDayTotal: '7500000',
          category: 'difficult_area_cash_payroll_bonus',
          triggerReason: 'cash_payroll_bonus',
          legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
        },
      ],
    });

    expect(csvVi.startsWith('\uFEFF')).toBe(true);
    expect(csvVi.endsWith('\r\n')).toBe(true);
    expect(csvVi).not.toContain(rawUuid);
    const lines = csvVi.slice(1).trim().split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('Kỳ kiểm tra');
    expect(lines[0]).toContain('Số tiền (VND)');
    expect(lines[1]).toContain("'=PC00001");
    expect(lines[1]).toContain('"\'+Nguyen Van A, Nong San"');
    expect(lines[1]).toContain(',3000000,');
    expect(lines[1]).toContain('01/TNDN');
    expect(lines[1]).toContain('Cần kế toán xác minh ngoại lệ Nghị định 441/2026/NĐ-CP');
    expect(lines[2]).toContain(',PC,');
    expect(lines[2]).toContain('Chưa gắn đối tác');
    expect(lines[2]).toContain(',7500000,');
    expect(lines[2]).toContain('địa bàn kinh tế - xã hội khó khăn');

    // Aggregate fallback + truncated notice when scan hit 1,000-row cap
    const csvEnFallback = buildDecree441ReviewCsv({
      period: '2026-12',
      locale: 'en',
      truncated: true,
      findings: [
        {
          pair: 'cit_deductibility_provisional',
          code: 'cit_decree441_cash_purchase_review',
          severity: 'medium',
          hardBlocker: false,
          count: 2,
          amount: '5500000',
          legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
          asOfDate: '2026-12-31',
        },
      ],
    });
    expect(csvEnFallback.startsWith('\uFEFF')).toBe(true);
    expect(csvEnFallback).toContain('Period,Finding code,Voucher / document ref');
    expect(csvEnFallback).toContain('Period summary (2 items)');
    expect(csvEnFallback).toContain(',5500000,');
    expect(csvEnFallback).toContain('Needs accountant verification under Decree 441/2026/ND-CP');
    expect(csvEnFallback).toContain('decree441_scan_truncated');
    expect(csvEnFallback).toContain('PARTIAL SCAN');
  });
});
