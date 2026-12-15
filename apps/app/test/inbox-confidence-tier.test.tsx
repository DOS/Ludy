// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for deterministic 3-tier confidence badges, Inbox tier filter pills,
// 1-click high-confidence bulk-select invariants, and ProposalDetail reason chips (#8837).
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfidenceReasonCode, ConfidenceTier } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  countByConfidenceTier,
  highConfidenceSelectable,
  matchesConfidenceFilter,
} from '../src/lib/review.ts';
import { REVERSAL_KIND } from '../src/lib/reversal.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  role: 'owner' as string,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useNavigate: () => vi.fn(),
    useParams: () => ({ slug: 'demo', id: 'p-high' }),
    useSearch: () => ({}),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string>; [key: string]: unknown }) => {
      const href = to.replace(/\$(\w+)/g, (_m, n: string) => params?.[n] ?? '');
      const domProps: Record<string, unknown> = { href };
      for (const [k, v] of Object.entries(rest)) {
        if (k === 'className' || k.startsWith('data-')) domProps[k] = v;
      }
      return createElement('a', domProps, children);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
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
    client: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    fetchFile: () => Promise.reject(new Error('not fetched')),
  };
});

vi.mock('../src/lib/media.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/media.ts')>();
  return { ...real, useMediaQuery: () => false };
});

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['finance'],
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false }),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  UploadEntityPicker: () => null,
  useChosenEntity: () => ({ ready: true, legalEntityId: null }),
  useLegalEntity: () => ({ entities: [{ id: 'le1', name: 'Cty Demo', isDefault: true }], settled: true }),
}));

vi.mock('../src/lib/review-shortcuts.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/review-shortcuts.ts')>();
  return { ...real, useReviewShortcuts: () => undefined };
});

vi.mock('../src/components/ai-meter.tsx', () => ({ AiMeter: () => null }));
vi.mock('../src/components/two-factor.tsx', () => ({
  TwoFactorOffer: () => null,
  StepUpPrompt: () => null,
  StepUpDialog: () => null,
}));

const { ProposalBadges } = await import('../src/components/proposal-badges.tsx');
const { InboxPage } = await import('../src/routes/inbox.tsx');
const { ProposalDetail } = await import('../src/components/proposal-detail.tsx');

function renderNode(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

interface TestInboxRow {
  id: string;
  status: string;
  kind: string;
  direction: 'sale' | 'purchase' | null;
  revision: number;
  title: string;
  sellerName: string | null;
  buyerName: string | null;
  legalEntityId: string | null;
  total: string | null;
  issueDate: string | null;
  failedChecks: number;
  warnChecks: number;
  anomalyChecks: number;
  unclassifiedLines: number;
  learnedRuleIds: string[];
  otherRuleLines: number;
  signatureStatus: string | null;
  duplicateOf: string | null;
  createdAt: string;
  requestedByAgent: { id: string; name: string } | null;
  requestedByMcp: null;
  extracted: boolean;
  expiredAfterDays: number | null;
  voided: boolean;
  confidenceTier: ConfidenceTier;
  confidenceScore: string;
  confidenceReasons: ConfidenceReasonCode[];
}

const makeRow = (overrides: Partial<TestInboxRow> = {}): TestInboxRow => ({
  id: 'p-high',
  status: 'pending',
  kind: 'finance.purchase',
  direction: 'purchase',
  revision: 1,
  title: 'HD 001',
  sellerName: 'NCC Sach',
  buyerName: null,
  legalEntityId: 'le1',
  total: '1200000',
  issueDate: '2026-11-20',
  failedChecks: 0,
  warnChecks: 0,
  anomalyChecks: 0,
  unclassifiedLines: 0,
  learnedRuleIds: [],
  otherRuleLines: 0,
  signatureStatus: 'verified',
  duplicateOf: null,
  createdAt: '2026-11-20T09:00:00Z',
  requestedByAgent: null,
  requestedByMcp: null,
  extracted: true,
  expiredAfterDays: null,
  voided: false,
  confidenceTier: 'high',
  confidenceScore: '0.98',
  confidenceReasons: ['xml_signature_verified', 'rule_vendor_exact'],
  ...overrides,
});

describe('confidence tier UI & bulk-select invariants (#8837)', () => {
  beforeEach(() => {
    state.qc.clear();
    state.role = 'owner';
  });

  it('renders localized tier badges in vi and en with semantic variants and omits on voided items', () => {
    for (const locale of ['vi', 'en'] as const) {
      const tiers = catalog(locale).inbox.confidence.tiers;
      const highHtml = renderNode(<ProposalBadges item={makeRow({ confidenceTier: 'high' })} />, locale);
      expect(highHtml).toContain(`>${tiers.high}<`);
      expect(highHtml).toContain('data-confidence-tier="high"');

      const medHtml = renderNode(<ProposalBadges item={makeRow({ confidenceTier: 'medium' })} />, locale);
      expect(medHtml).toContain(`>${tiers.medium}<`);
      expect(medHtml).toContain('data-confidence-tier="medium"');

      const lowHtml = renderNode(<ProposalBadges item={makeRow({ confidenceTier: 'low' })} />, locale);
      expect(lowHtml).toContain(`>${tiers.low}<`);
      expect(lowHtml).toContain('data-confidence-tier="low"');

      const voidedHtml = renderNode(<ProposalBadges item={makeRow({ confidenceTier: 'high', voided: true })} />, locale);
      expect(voidedHtml).not.toContain('data-testid="confidence-tier-badge"');
    }
  });

  it('preserves bulkSelectable invariants in highConfidenceSelectable', () => {
    const rows = [
      makeRow({ id: 'ok-high', confidenceTier: 'high' }),
      makeRow({ id: 'medium-item', confidenceTier: 'medium' }),
      makeRow({ id: 'failed-high', confidenceTier: 'high', failedChecks: 1 }),
      makeRow({ id: 'dup-high', confidenceTier: 'high', duplicateOf: 'other-id' }),
      makeRow({ id: 'unclassified-high', confidenceTier: 'high', unclassifiedLines: 1 }),
      makeRow({ id: 'anomaly-high', confidenceTier: 'high', anomalyChecks: 1 }),
      makeRow({ id: 'reversal-high', confidenceTier: 'high', kind: REVERSAL_KIND }),
    ];
    expect(countByConfidenceTier(rows)).toEqual({ high: 6, medium: 1, low: 0 });
    expect(matchesConfidenceFilter(rows[0]!, 'high')).toBe(true);
    expect(matchesConfidenceFilter(rows[1]!, 'high')).toBe(false);
    expect(highConfidenceSelectable(rows, REVERSAL_KIND).map((r) => r.id)).toEqual(['ok-high']);
  });

  it('renders tier filter pills with 44px touch targets and 1-click high-confidence bulk-select button on InboxPage', () => {
    state.qc.setQueryData(['org', 'get'], { role: 'owner', permissions: [], inboundAddress: null });
    state.qc.setQueryData(['files', 'recent'], []);
    state.qc.setQueryData(['inbox', 'list', { status: 'pending' }], [
      makeRow({ id: 'p-high', confidenceTier: 'high' }),
      makeRow({ id: 'p-med', confidenceTier: 'medium', total: '25000000' }),
      makeRow({ id: 'p-low', confidenceTier: 'low', failedChecks: 1 }),
    ]);

    const html = renderNode(<InboxPage />, 'vi');
    expect(html).toContain('data-testid="filter-confidence-high"');
    expect(html).toContain('data-testid="filter-confidence-medium"');
    expect(html).toContain('data-testid="filter-confidence-low"');
    expect(html).toContain('Tin cậy cao (1)');
    expect(html).toContain('Cần xem nhanh (1)');
    expect(html).toContain('Cần kiểm tra kỹ (1)');
    expect(html).toContain('data-testid="bulk-select-high-confidence"');
    expect(html).toContain('Chọn nhóm Tin cậy cao (1)');
    expect(html).toContain('min-h-11');
  });

  it('renders deterministic Vietnamese and English reason chips on ProposalDetail with zero chat UI', () => {
    state.qc.setQueryData(['org', 'get'], { role: 'owner', permissions: [] });
    state.qc.setQueryData(['inbox', 'list', { status: 'pending' }], []);
    state.qc.setQueryData(['inbox', 'get', { id: 'p-high' }], {
      ...makeRow({
        confidenceTier: 'medium',
        confidenceScore: '0.79',
        confidenceReasons: ['xml_signature_verified', 'high_value_amount'],
      }),
      payload: {
        direction: 'purchase',
        extractionMethod: 'einvoice_xml',
        signature: { status: 'verified' },
        seller: { name: 'NCC Sach', taxCode: '0100100100', address: null, email: null, phone: null },
        buyer: { name: 'Cty Demo', taxCode: '0200200200', address: null, email: null, phone: null },
        invoice: { series: '1C26', number: '001', issueDate: '2026-11-20', currency: 'VND', subtotal: '25000000', vatTotal: '0', total: '25000000' },
        lines: [],
        checks: [],
      },
      reversal: null,
      voucher: null,
      journalVoucher: null,
      supplierPayment: null,
      engage: null,
      error: null,
      file: null,
      readFromFile: null,
      decidedAt: null,
      decisionNote: null,
      result: null,
      canApprove: true,
      approveReason: 'ok',
      coAuthor: false,
      canEdit: true,
      canReject: true,
      canResubmit: false,
      resubmittedAs: null,
      resubmittedFrom: null,
      extraction: null,
      canReextract: false,
      originals: [],
    });

    const viHtml = renderNode(<ProposalDetail slug="demo" id="p-high" />, 'vi');
    expect(viHtml).toContain('data-testid="confidence-reasons"');
    expect(viHtml).toContain('Hóa đơn XML đã xác minh chữ ký số');
    expect(viHtml).toContain('Giá trị từ 20 triệu đồng trở lên');

    const enHtml = renderNode(<ProposalDetail slug="demo" id="p-high" />, 'en');
    expect(enHtml).toContain('E-invoice XML with verified digital signature');
    expect(enHtml).toContain('Amount is 20,000,000 VND or higher');
  });
});
