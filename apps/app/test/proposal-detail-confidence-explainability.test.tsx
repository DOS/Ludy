// SPDX-License-Identifier: AGPL-3.0-only
// SSR, mounted DOM, accessibility, and i18n parity tests for Wave 20-2 (#12689):
// - Currency-aware <ConfidenceReasonChips bookCurrency={bookCurrency} /> in ProposalDetail,
//   BankAccountSuggestion, and VoucherFormPanel (USD/EUR/GBP/SGD/JPY + VND zero regression)
// - Structured deterministic "Why Ly proposed this" evidence block in ProposalDetail with
//   match/source basis, check pass/warn/fail tally, currency-aware high-value cap explanation,
//   duplicate/override callouts, and ZERO raw UUID leaks
// - Fail-closed orgMatchesSlug currency/evidence guard, WCAG 2.5.3 verbatim visible-text prefix
//   in EN & VI, >= 44px touch targets, 1:1 EN/VI i18n parity, 100% AI-off, zero coworker chat UI.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankAccountSuggestion as BankAccountSuggestionData, BankLineVoucher, ConfidenceReasonCode, ConfidenceTier } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useNavigate: () => vi.fn(),
    useParams: () => ({ slug: 'acme-us', id: 'prop-usd-high' }),
    useSearch: () => ({}),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string>; [key: string]: unknown }) => {
      const href = to.replace(/\$(\w+)/g, (_m, n: string) => params?.[n] ?? '');
      const domProps: Record<string, unknown> = { href };
      for (const [k, v] of Object.entries(rest)) {
        if (k === 'className' || k.startsWith('data-') || k.startsWith('aria-')) domProps[k] = v;
      }
      return createElement('a', domProps, children);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'infiniteOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'queryKey') {
          return (options?: { input?: unknown }) => (options?.input === undefined ? path : [...path, options.input]);
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: testState.qc,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    fetchFile: () => Promise.reject(new Error('not fetched')),
    getCurrentOrg: () => null,
    apiFetch: () => Promise.reject(new Error('not fetched')),
  };
});

vi.mock('../src/lib/media.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/media.ts')>();
  return { ...real, useMediaQuery: () => true };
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
  useChosenEntity: () => ({ ready: true, legalEntityId: '0190a000-0000-7000-8000-0000000000e1' }),
  useLegalEntity: () => ({
    entities: [{ id: '0190a000-0000-7000-8000-0000000000e1', name: 'Acme US LLC', isDefault: true }],
    settled: true,
  }),
}));

vi.mock('../src/lib/review-shortcuts.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/review-shortcuts.ts')>();
  return { ...real, useReviewShortcuts: () => undefined };
});

vi.mock('../src/components/two-factor.tsx', () => ({
  TwoFactorOffer: () => null,
  StepUpPrompt: () => null,
  StepUpDialog: () => null,
}));

// FormPanel portals via Sheet to document.body, which renderToStaticMarkup omits; render inline for SSR assertions.
vi.mock('../src/components/form-panel.tsx', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    FormPanel: (p: {
      title: string;
      description?: ReactNode;
      footer: ReactNode | ((close: () => void) => ReactNode);
      children: ReactNode;
    }) =>
      createElement(
        'form',
        { 'aria-label': p.title },
        p.description ? createElement('p', null, p.description) : null,
        p.children,
        typeof p.footer === 'function' ? p.footer(() => undefined) : p.footer,
      ),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProposalDetail } = await import('../src/components/proposal-detail.tsx');
const { BankAccountSuggestion } = await import('../src/components/bank-account-suggestion.tsx');
const { VoucherFormPanel } = await import('../src/routes/vouchers.tsx');

const DUPLICATE_UUID = '0190a000-0000-7000-8000-00000000d999';
const LEARNED_RULE_UUID = '0190a000-0000-7000-8000-00000000b777';
const BANK_LINE_UUID = '0190a000-0000-7000-8000-00000000c555';

function renderStatic(node: ReactNode, locale: 'en' | 'vi' = 'en', currency = 'USD'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
        <OrgCurrencyProvider currency={currency}>{node}</OrgCurrencyProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function flushDom(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

function clickNode(node: FakeDomNode): void {
  const propsKey = Object.keys(node).find((k) => k.startsWith('__reactProps'));
  const props = propsKey ? (node as unknown as Record<string, Record<string, unknown>>)[propsKey] : undefined;
  const onClick = props?.onClick;
  if (typeof onClick === 'function') {
    onClick({ preventDefault() {}, stopPropagation() {}, currentTarget: node, target: node });
  }
}

function makeProposalDetail(overrides: {
  id?: string;
  kind?: string;
  confidenceTier?: ConfidenceTier;
  confidenceScore?: string;
  confidenceReasons?: ConfidenceReasonCode[];
  duplicateOf?: string | null;
  learnedRuleIds?: string[];
  failedChecks?: number;
  warnChecks?: number;
  anomalyChecks?: number;
  currency?: string;
  total?: string | null;
  checks?: Array<{ id: string; status: 'pass' | 'warn' | 'fail'; message?: string }>;
  voucher?: Record<string, unknown> | null;
  reversal?: { entryId: string; entryDate: string; reason: string } | null;
  payload?: Record<string, unknown> | null;
} = {}) {
  const currency = overrides.currency ?? 'USD';
  const total = overrides.total === undefined ? '1250.00' : overrides.total;
  const kind = overrides.kind ?? (overrides.voucher ? 'finance.cash_voucher' : overrides.reversal ? 'finance.journal_reversal' : 'finance.purchase');
  return {
    id: overrides.id ?? 'prop-usd-high',
    status: 'pending',
    kind,
    direction: kind === 'finance.purchase' ? 'purchase' : null,
    revision: 1,
    title: 'Cloud Infrastructure Bill #409',
    sellerName: 'Acme Cloud Inc',
    buyerName: null,
    legalEntityId: '0190a000-0000-7000-8000-0000000000e1',
    total,
    issueDate: '2026-12-10',
    failedChecks: overrides.failedChecks ?? 0,
    warnChecks: overrides.warnChecks ?? 1,
    anomalyChecks: overrides.anomalyChecks ?? 0,
    unclassifiedLines: 0,
    learnedRuleIds: overrides.learnedRuleIds ?? [LEARNED_RULE_UUID],
    otherRuleLines: 0,
    signatureStatus: 'verified',
    duplicateOf: overrides.duplicateOf === undefined ? DUPLICATE_UUID : overrides.duplicateOf,
    createdAt: '2026-12-10T09:00:00Z',
    requestedByAgent: null,
    requestedByMcp: null,
    extracted: true,
    expiredAfterDays: null,
    voided: false,
    confidenceTier: overrides.confidenceTier ?? 'medium',
    confidenceScore: overrides.confidenceScore ?? '0.79',
    confidenceReasons: overrides.confidenceReasons ?? [
      'xml_signature_verified',
      'high_value_amount',
      'rule_history_overridden',
      'possible_duplicate',
    ],
    payload:
      overrides.payload !== undefined
        ? overrides.payload
        : {
            direction: 'purchase',
            extractionMethod: 'einvoice_xml',
            signature: { status: 'verified' },
            seller: { name: 'Acme Cloud Inc', taxCode: '99-1234567', address: null, email: null, phone: null },
            buyer: { name: 'Acme US LLC', taxCode: '88-7654321', address: null, email: null, phone: null },
            invoice: {
              series: 'INV',
              number: '409',
              issueDate: '2026-12-10',
              currency,
              subtotal: total,
              vatTotal: '0',
              total,
            },
            lines: [
              {
                lineNo: 1,
                description: 'Dedicated compute cluster',
                amount: total,
                account: '6200',
                accountRule: { source: 'learned' },
              },
            ],
            checks: overrides.checks ?? [
              { id: 'totals_match', status: 'pass' },
              { id: 'signature', status: 'pass' },
              { id: 'unusual_amount', status: 'warn' },
            ],
          },
    reversal: overrides.reversal ?? null,
    voucher: overrides.voucher ?? null,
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
  };
}

describe('ProposalDetail currency-aware confidence & Why Ly proposed this (#12689)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.qc.clear();
    testState.qc.setQueryData(['org', 'get'], {
      slug: 'acme-us',
      role: 'owner',
      baseCurrency: 'USD',
      localizationPack: 'global',
      permissions: [],
    });
    testState.qc.setQueryData(['inbox', 'list', { status: 'pending' }], []);
    testState.qc.setQueryData(['accounts', 'list'], [
      { code: '6200', name: 'General and Administrative Expenses', active: true },
      { code: '1010', name: 'Operating Bank', active: true },
      { code: '2000', name: 'Accounts Payable', active: true },
    ]);
    testState.qc.setQueryData(['chart', 'get'], { agents: [] });
    testState.qc.setQueryData(['chart', 'templates'], []);
    testState.qc.setQueryData(['inbox', 'timeline', { id: 'prop-usd-high' }], { items: [], more: false });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('SSR: renders currency-aware ConfidenceReasonChips, structured Why Ly proposed this evidence, and ZERO raw UUID leaks', () => {
    testState.qc.setQueryData(['inbox', 'get', { id: 'prop-usd-high' }], makeProposalDetail());

    const enHtml = renderStatic(<ProposalDetail slug="acme-us" id="prop-usd-high" mode="embedded" />, 'en', 'USD');
    expect(enHtml).toContain('data-testid="confidence-reasons"');
    expect(enHtml).toContain('data-testid="confidence-reason-high_value_amount"');
    expect(enHtml).toMatch(/Amount is (?:US)?\$1,000\.00 or higher/);
    expect(enHtml).toContain('Why Ly proposed this');
    expect(enHtml).toContain('data-testid="why-proposed-panel"');
    expect(enHtml).toContain('E-invoice XML with verified digital signature');
    expect(enHtml).toContain('2 passed · 1 warning · 0 failed');
    expect(enHtml).toMatch(/At or above (?:US)?\$1,000\.00; capped below High confidence/);
    expect(enHtml).toContain('Possible duplicate of an existing invoice');
    expect(enHtml).toContain('Rule was previously overridden by reviewers');
    expect(enHtml).toContain('Works with AI off');
    // Strictly zero raw UUID leaks for duplicateOf and learnedRuleIds.
    expect(enHtml).not.toContain(DUPLICATE_UUID);
    expect(enHtml).not.toContain(LEARNED_RULE_UUID);

    const viHtml = renderStatic(<ProposalDetail slug="acme-us" id="prop-usd-high" mode="embedded" />, 'vi', 'USD');
    expect(viHtml).toContain('Vì sao Ly đề xuất');
    expect(viHtml).toContain('2 đạt · 1 cảnh báo · 0 lỗi');
    expect(viHtml).toContain('Có thể trùng với hóa đơn đã ghi nhận');
    expect(viHtml).toContain('Quy tắc từng bị người duyệt chỉnh sửa trước đây');
    expect(viHtml).toContain('Hoạt động khi tắt AI');
    expect(viHtml).not.toContain(DUPLICATE_UUID);
    expect(viHtml).not.toContain(LEARNED_RULE_UUID);
  });

  it('SSR: supports sub-threshold USD ($500), VND 20M zero-regression, JPY threshold, and fails closed on org slug mismatch', () => {
    testState.qc.setQueryData(
      ['inbox', 'get', { id: 'prop-usd-small' }],
      makeProposalDetail({
        id: 'prop-usd-small',
        total: '500.00',
        confidenceTier: 'high',
        confidenceScore: '0.95',
        confidenceReasons: ['xml_signature_verified', 'rule_vendor_exact'],
        duplicateOf: null,
        warnChecks: 0,
        checks: [{ id: 'totals_match', status: 'pass' }],
      }),
    );
    const usdSmallHtml = renderStatic(<ProposalDetail slug="acme-us" id="prop-usd-small" mode="embedded" />, 'en', 'USD');
    expect(usdSmallHtml).not.toContain('data-testid="confidence-reason-high_value_amount"');
    expect(usdSmallHtml).not.toContain('data-testid="why-proposed-high-value"');
    expect(usdSmallHtml).toContain('No duplicate invoice detected');
    expect(usdSmallHtml).toContain('No prior reviewer overrides flagged');

    // VND zero-regression.
    testState.qc.setQueryData(['org', 'get'], {
      slug: 'demo-vn',
      role: 'owner',
      baseCurrency: 'VND',
      localizationPack: 'vn',
      permissions: [],
    });
    testState.qc.setQueryData(
      ['inbox', 'get', { id: 'prop-vnd-high' }],
      makeProposalDetail({
        id: 'prop-vnd-high',
        currency: 'VND',
        total: '20000000',
        confidenceReasons: ['xml_signature_verified', 'high_value_amount'],
        duplicateOf: null,
      }),
    );
    const vndViHtml = renderStatic(<ProposalDetail slug="demo-vn" id="prop-vnd-high" mode="embedded" />, 'vi', 'VND');
    expect(vndViHtml).toContain('Giá trị từ 20 triệu đồng trở lên');
    const vndEnHtml = renderStatic(<ProposalDetail slug="demo-vn" id="prop-vnd-high" mode="embedded" />, 'en', 'VND');
    expect(vndEnHtml).toContain('Amount is 20,000,000 VND or higher');

    // JPY threshold formatting (150,000 JPY).
    testState.qc.setQueryData(['org', 'get'], {
      slug: 'tokyo-jp',
      role: 'owner',
      baseCurrency: 'JPY',
      localizationPack: 'global',
      permissions: [],
    });
    testState.qc.setQueryData(
      ['inbox', 'get', { id: 'prop-jpy-high' }],
      makeProposalDetail({
        id: 'prop-jpy-high',
        currency: 'JPY',
        total: '150000',
        confidenceReasons: ['xml_signature_verified', 'high_value_amount'],
        duplicateOf: null,
      }),
    );
    const jpyEnHtml = renderStatic(<ProposalDetail slug="tokyo-jp" id="prop-jpy-high" mode="embedded" />, 'en', 'JPY');
    expect(jpyEnHtml).toMatch(/150,000/);

    // Fail-closed when cached org slug ('tokyo-jp') mismatches active route slug ('other-org').
    const mismatchHtml = renderStatic(<ProposalDetail slug="other-org" id="prop-jpy-high" mode="embedded" />, 'en', 'JPY');
    expect(mismatchHtml).not.toContain('data-testid="confidence-reasons"');
    expect(mismatchHtml).not.toContain('data-testid="why-proposed-panel"');
  });

  it('SSR: omits high-value cap row when unflagged or awaiting FX rate, hides inapplicable invoice checks on reversals/vouchers, distinguishes voucher provenance, and omits Ly disclosure on non-finance proposals', () => {
    // 1. Foreign-currency invoice awaiting exchange rate (EUR invoice on USD org) -> keeps server-flagged high_value_amount chip & row labeled in invoice currency (EUR), never USD.
    testState.qc.setQueryData(
      ['inbox', 'get', { id: 'prop-fx-pending' }],
      makeProposalDetail({
        id: 'prop-fx-pending',
        currency: 'EUR',
        total: '1200.00',
        confidenceReasons: ['xml_signature_verified', 'high_value_amount'],
        duplicateOf: null,
      }),
    );
    const fxPendingHtml = renderStatic(<ProposalDetail slug="acme-us" id="prop-fx-pending" mode="embedded" />, 'en', 'USD');
    expect(fxPendingHtml).toContain('data-testid="confidence-reason-high_value_amount"');
    expect(fxPendingHtml).toContain('data-testid="why-proposed-high-value"');
    expect(fxPendingHtml).toMatch(/(?:€|EUR\s*)1,000\.00/);
    expect(fxPendingHtml).not.toMatch(/(?:US)?\$1,000\.00/);

    // 1b. Duplicate detected in payload.checks (posted document duplicate with duplicateOf: null) -> flags duplicate warning, never "No duplicate invoice detected".
    testState.qc.setQueryData(
      ['inbox', 'get', { id: 'prop-dup-check-only' }],
      makeProposalDetail({
        id: 'prop-dup-check-only',
        total: '450.00',
        duplicateOf: null,
        failedChecks: 1,
        warnChecks: 0,
        confidenceTier: 'low',
        confidenceScore: '0.45',
        confidenceReasons: ['xml_signature_verified', 'failed_checks'],
        checks: [
          { id: 'totals_match', status: 'pass' },
          { id: 'duplicate', status: 'fail' },
        ],
      }),
    );
    const dupCheckHtml = renderStatic(<ProposalDetail slug="acme-us" id="prop-dup-check-only" mode="embedded" />, 'en', 'USD');
    expect(dupCheckHtml).toContain('Possible duplicate of an existing invoice');
    expect(dupCheckHtml).not.toContain('No duplicate invoice detected');

    // 2. Reversal proposal with null total -> uses neutral confidence title (not Ly) and omits high-value cap and inapplicable duplicate/override rows.
    testState.qc.setQueryData(
      ['inbox', 'get', { id: 'prop-reversal' }],
      makeProposalDetail({
        id: 'prop-reversal',
        kind: 'finance.journal_reversal',
        total: null,
        payload: null,
        reversal: { entryId: '0190a000-0000-7000-8000-000000000888', entryDate: '2026-12-10', reason: 'Wrong date' },
        confidenceTier: 'medium',
        confidenceScore: '0.65',
        confidenceReasons: ['non_invoice_proposal'],
        duplicateOf: null,
        warnChecks: 0,
      }),
    );
    const reversalHtml = renderStatic(<ProposalDetail slug="acme-us" id="prop-reversal" mode="embedded" />, 'en', 'USD');
    expect(reversalHtml).toContain('Why this confidence level');
    expect(reversalHtml).not.toContain('Why Ly proposed this');
    expect(reversalHtml).not.toContain('data-testid="why-proposed-high-value"');
    expect(reversalHtml).not.toContain('data-testid="why-proposed-duplicate"');
    expect(reversalHtml).not.toContain('data-testid="why-proposed-override"');

    // 2b. Unextracted agent invoice proposal -> uses neutral title and does NOT claim "No duplicate invoice detected".
    testState.qc.setQueryData(
      ['inbox', 'get', { id: 'prop-agent-unextracted' }],
      {
        ...makeProposalDetail({
          id: 'prop-agent-unextracted',
          total: '400.00',
          duplicateOf: null,
          confidenceReasons: ['rule_vendor_exact'],
          warnChecks: 0,
        }),
        extracted: false,
        requestedByAgent: { id: '0190a000-0000-7000-8000-00000000009a', name: 'Import Bot' },
      },
    );
    const unextractedHtml = renderStatic(<ProposalDetail slug="acme-us" id="prop-agent-unextracted" mode="embedded" />, 'en', 'USD');
    expect(unextractedHtml).toContain('Why this confidence level');
    expect(unextractedHtml).not.toContain('data-testid="why-proposed-duplicate"');
    expect(unextractedHtml).not.toContain('data-testid="why-proposed-override"');

    // 3. Suggested voucher without reason classifies as bank statement match; voucher without matchedBy uses neutral voucher basis (not manual).
    testState.qc.setQueryData(
      ['inbox', 'get', { id: 'prop-voucher-suggested' }],
      makeProposalDetail({
        id: 'prop-voucher-suggested',
        kind: 'finance.cash_voucher',
        total: '450.00',
        payload: null,
        voucher: {
          type: 'bank_debit',
          date: '2026-12-10',
          cashAccount: '1010',
          description: 'Cloud bill payment',
          total: '450.00',
          party: null,
          lines: [{ account: '6200', amount: '450.00' }],
          matchedBy: { kind: 'suggested' },
        },
        confidenceTier: 'medium',
        confidenceScore: '0.65',
        confidenceReasons: ['non_invoice_proposal'],
        duplicateOf: null,
        warnChecks: 0,
      }),
    );
    const voucherHtml = renderStatic(<ProposalDetail slug="acme-us" id="prop-voucher-suggested" mode="embedded" />, 'en', 'USD');
    expect(voucherHtml).toContain('data-testid="why-proposed-basis">Bank statement match<');
    expect(voucherHtml).not.toContain('data-testid="why-proposed-duplicate"');

    testState.qc.setQueryData(
      ['inbox', 'get', { id: 'prop-voucher-system' }],
      makeProposalDetail({
        id: 'prop-voucher-system',
        kind: 'finance.cash_voucher',
        total: '450.00',
        payload: null,
        voucher: {
          type: 'bank_debit',
          date: '2026-12-10',
          cashAccount: '1010',
          description: 'Recurring rent voucher',
          total: '450.00',
          party: null,
          lines: [{ account: '6200', amount: '450.00' }],
        },
        confidenceTier: 'medium',
        confidenceScore: '0.65',
        confidenceReasons: ['non_invoice_proposal'],
        duplicateOf: null,
        warnChecks: 0,
      }),
    );
    const systemVoucherHtml = renderStatic(<ProposalDetail slug="acme-us" id="prop-voucher-system" mode="embedded" />, 'en', 'USD');
    expect(systemVoucherHtml).toContain('data-testid="why-proposed-basis">Cash or bank voucher proposal<');
    expect(systemVoucherHtml).not.toContain('Manual cash or bank voucher');

    // 4. Anomaly tally formats as warnings (N unusual) without double-counting.
    testState.qc.setQueryData(
      ['inbox', 'get', { id: 'prop-anomaly' }],
      makeProposalDetail({
        id: 'prop-anomaly',
        anomalyChecks: 1,
        warnChecks: 1,
        duplicateOf: null,
        confidenceReasons: ['xml_signature_verified', 'anomaly_checks'],
        checks: [
          { id: 'totals_match', status: 'pass' },
          { id: 'anomaly_vendor_amount', status: 'warn' },
        ],
      }),
    );
    const anomalyHtml = renderStatic(<ProposalDetail slug="acme-us" id="prop-anomaly" mode="embedded" />, 'en', 'USD');
    expect(anomalyHtml).toContain('1 passed · 1 warning (1 unusual) · 0 failed');

    // 5. Non-finance proposal (Ads campaign launch) -> renders ConfidenceReasonChips without Ly finance disclosure.
    testState.qc.setQueryData(
      ['inbox', 'get', { id: 'prop-ads' }],
      makeProposalDetail({
        id: 'prop-ads',
        kind: 'ads.campaign_launch',
        total: null,
        payload: null,
        confidenceTier: 'medium',
        confidenceScore: '0.65',
        confidenceReasons: ['non_invoice_proposal'],
        duplicateOf: null,
        warnChecks: 0,
      }),
    );
    const adsHtml = renderStatic(<ProposalDetail slug="acme-us" id="prop-ads" mode="embedded" />, 'en', 'USD');
    expect(adsHtml).toContain('data-testid="confidence-reasons"');
    expect(adsHtml).toContain('data-testid="confidence-reason-non_invoice_proposal"');
    expect(adsHtml).not.toContain('data-testid="why-proposed-toggle"');
    expect(adsHtml).not.toContain('data-testid="why-proposed-panel"');
    expect(adsHtml).not.toContain('Why Ly proposed this');
  });

  it('mounted DOM: toggles Why Ly proposed this panel, enforces WCAG 2.5.3 verbatim prefix in EN & VI, and resets on proposal change', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    testState.qc.setQueryData(['inbox', 'get', { id: 'prop-usd-high' }], makeProposalDetail());
    testState.qc.setQueryData(
      ['inbox', 'get', { id: 'prop-usd-second' }],
      makeProposalDetail({ id: 'prop-usd-second', duplicateOf: null }),
    );

    const renderDetail = async (id: string, locale: 'en' | 'vi', currency = 'USD') => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
              <OrgCurrencyProvider currency={currency}>
                <ProposalDetail slug="acme-us" id={id} mode="embedded" />
              </OrgCurrencyProvider>
            </IntlProvider>
          </QueryClientProvider>,
        );
        await flushDom();
      });
    };

    await renderDetail('prop-usd-high', 'en');
    const rootNode = container as unknown as FakeDomNode;

    const toggleEn = rootNode.querySelector('[data-testid="why-proposed-toggle"]');
    expect(toggleEn).not.toBeNull();
    expect(toggleEn?.getAttribute('aria-expanded')).toBe('true');
    const visibleEn = toggleEn!.textContent.trim();
    const ariaEn = toggleEn!.getAttribute('aria-label') ?? '';
    expect(ariaEn.startsWith(visibleEn), `EN "${ariaEn}" startsWith "${visibleEn}"`).toBe(true);
    expect(rootNode.querySelector('[data-testid="why-proposed-panel"]')).not.toBeNull();

    // Collapse panel.
    await act(async () => {
      clickNode(toggleEn!);
      await flushDom();
    });
    expect(toggleEn?.getAttribute('aria-expanded')).toBe('false');
    expect(rootNode.querySelector('[data-testid="why-proposed-panel"]')).toBeNull();

    // Switching proposal id resets disclosure back to expanded.
    await renderDetail('prop-usd-second', 'vi');
    const toggleVi = rootNode.querySelector('[data-testid="why-proposed-toggle"]');
    expect(toggleVi?.getAttribute('aria-expanded')).toBe('true');
    const visibleVi = toggleVi!.textContent.trim();
    const ariaVi = toggleVi!.getAttribute('aria-label') ?? '';
    expect(ariaVi.startsWith(visibleVi), `VI "${ariaVi}" startsWith "${visibleVi}"`).toBe(true);
    expect(rootNode.querySelector('[data-testid="why-proposed-panel"]')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });
});

describe('BankAccountSuggestion & VoucherFormPanel currency-aware chips and WCAG 2.5.3 (#12689)', () => {
  beforeEach(() => {
    testState.qc.clear();
    testState.qc.setQueryData(['org', 'get'], {
      slug: 'acme-us',
      role: 'owner',
      baseCurrency: 'USD',
      localizationPack: 'global',
      permissions: [],
    });
    testState.qc.setQueryData(['booksRegime', 'effective', { legalEntityId: '0190a000-0000-7000-8000-0000000000e1', date: '2026-12-10' }], {
      regime: 'us_gaap',
      chartVersion: '2026.1',
    });
    testState.qc.setQueryData(['accounts', 'list', { legalEntityId: '0190a000-0000-7000-8000-0000000000e1', date: '2026-12-10' }], [
      { code: '1010', name: 'Operating Bank', active: true },
      { code: '2000', name: 'Accounts Payable', active: true },
      { code: '6300', name: 'Other Operating Expenses', active: true },
    ]);
    testState.qc.setQueryData(['parties', 'list', { all: true }], []);
    testState.qc.setQueryData(['parties', 'pick', { all: true }], { items: [], truncated: false });
  });

  it('renders USD high-value ConfidenceReasonChips, deterministic threshold note, and WCAG 2.5.3 aria-label on BankAccountSuggestion', () => {
    const answer: BankAccountSuggestionData = {
      ai: 'used',
      suggestion: {
        account: '6300',
        name: 'Other Operating Expenses',
        source: 'ai',
        confidenceTier: 'medium',
        confidenceScore: '0.58',
        confidenceReasons: ['bank_account_ai_suggested', 'high_value_amount'],
      },
    };
    testState.qc.setQueryData(['bank', 'accountSuggest', { bankLineId: BANK_LINE_UUID }], answer);

    const enHtml = renderStatic(
      <BankAccountSuggestion
        bankLineId={BANK_LINE_UUID}
        currentAccount="2000"
        bookCurrency="USD"
        onUse={() => undefined}
      />,
      'en',
      'USD',
    );
    expect(enHtml).toContain('data-testid="confidence-reason-high_value_amount"');
    expect(enHtml).toMatch(/Amount is (?:US)?\$1,000\.00 or higher/);
    expect(enHtml).toContain('data-testid="bank-account-suggestion-why"');
    expect(enHtml).toContain('works with AI off');
    expect(enHtml).toContain('min-h-11');
    expect(enHtml).toContain('aria-label="Use account 6300 (Other Operating Expenses)"');

    const viHtml = renderStatic(
      <BankAccountSuggestion
        bankLineId={BANK_LINE_UUID}
        currentAccount="2000"
        bookCurrency="USD"
        onUse={() => undefined}
      />,
      'vi',
      'USD',
    );
    expect(viHtml).toContain('data-testid="bank-account-suggestion-why"');
    expect(viHtml).toContain('hoạt động khi tắt AI');
    expect(viHtml).toContain('aria-label="Dùng tài khoản 6300 (Other Operating Expenses)"');
  });

  it('renders currency-aware ConfidenceReasonChips and deterministic note on both VoucherFormPanel call sites', () => {
    const suggestedLine: BankLineVoucher = {
      bankAccount: '1010',
      line: {
        id: BANK_LINE_UUID,
        date: '2026-12-10',
        description: 'WIRE 99-1234567 INV 409',
        amount: '-1250.00',
        balance: '4000.00',
        reference: 'WIRE-409',
        ambiguous: false,
        importId: '0190a000-0000-7000-8000-000000000099',
        state: { status: 'open' },
      },
      voucher: {
        type: 'bank_debit',
        date: '2026-12-10',
        amount: '1250.00',
        description: 'WIRE 99-1234567 INV 409',
        counterAccount: '2000',
      },
      suggested: {
        party: { id: 'p-1', name: 'Acme Cloud Inc', taxCode: '99-1234567' },
        reason: 'tax_code',
      },
      candidates: [
        {
          party: { id: 'p-1', name: 'Acme Cloud Inc', taxCode: '99-1234567' },
          reason: 'tax_code',
        },
      ],
      confidenceTier: 'medium',
      confidenceScore: '0.79',
      confidenceReasons: ['bank_match_strong', 'high_value_amount'],
    };

    const suggestedHtml = renderStatic(
      <VoucherFormPanel slug="acme-us" onClose={() => undefined} fromLine={suggestedLine} />,
      'en',
      'USD',
    );
    expect(suggestedHtml).toContain('data-testid="voucher-line-confidence"');
    expect(suggestedHtml).toContain('data-testid="voucher-line-confidence-note"');
    expect(suggestedHtml).toMatch(/Amount is (?:US)?\$1,000\.00 or higher/);

    const ambiguousLine: BankLineVoucher = {
      ...suggestedLine,
      suggested: null,
      candidates: [
        { party: { id: 'p-1', name: 'Acme Cloud Inc', taxCode: null }, reason: 'name' },
        { party: { id: 'p-2', name: 'Acme Logistics LLC', taxCode: null }, reason: 'name' },
      ],
      confidenceTier: 'medium',
      confidenceScore: '0.51',
      confidenceReasons: ['bank_match_ambiguous', 'high_value_amount'],
    };

    const ambiguousHtml = renderStatic(
      <VoucherFormPanel slug="acme-us" onClose={() => undefined} fromLine={ambiguousLine} />,
      'en',
      'USD',
    );
    expect(ambiguousHtml).toContain('data-testid="voucher-line-confidence"');
    expect(ambiguousHtml).toContain('data-testid="confidence-reason-bank_match_ambiguous"');
    expect(ambiguousHtml).toMatch(/Amount is (?:US)?\$1,000\.00 or higher/);
  });
});

describe('1:1 EN/VI i18n parity and hygiene guardrails (#12689)', () => {
  function leafEntries(obj: Record<string, unknown>, prefix = ''): Array<[string, string]> {
    const out: Array<[string, string]> = [];
    for (const [k, v] of Object.entries(obj)) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        out.push(...leafEntries(v as Record<string, unknown>, next));
      } else {
        out.push([next, String(v)]);
      }
    }
    return out.sort(([a], [b]) => a.localeCompare(b));
  }

  function icuPlaceholders(message: string): string[] {
    const names = new Set<string>();
    for (const match of message.matchAll(/\{([a-zA-Z0-9_]+)(?:,|\})/g)) {
      if (match[1]) names.add(match[1]);
    }
    return [...names].sort();
  }

  it('maintains 1:1 EN/VI key and ICU placeholder parity across inboxDetail.whyProposed and vouchers.form.accountSuggestWhy', () => {
    for (const [enObj, viObj] of [
      [
        en.inboxDetail.whyProposed as unknown as Record<string, unknown>,
        viMessages.inboxDetail.whyProposed as unknown as Record<string, unknown>,
      ],
      [
        en.vouchers.form.accountSuggestWhy as unknown as Record<string, unknown>,
        viMessages.vouchers.form.accountSuggestWhy as unknown as Record<string, unknown>,
      ],
    ] as const) {
      const enLeaves = leafEntries(enObj);
      const viLeaves = leafEntries(viObj);
      expect(enLeaves.map(([k]) => k)).toEqual(viLeaves.map(([k]) => k));
      for (let i = 0; i < enLeaves.length; i += 1) {
        const [key, enVal] = enLeaves[i]!;
        const [, viVal] = viLeaves[i]!;
        expect(icuPlaceholders(viVal), key).toEqual(icuPlaceholders(enVal));
        expect(enVal, `en ${key}`).not.toContain('\u2014');
        expect(viVal, `vi ${key}`).not.toContain('\u2014');
        expect(enVal, `en ${key}`).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly|An\s+Nhân|DOS/i);
        expect(viVal, `vi ${key}`).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly|An\s+Nhân|DOS/i);
      }
    }
  });

  it('enforces SPDX line 1, explicit bookCurrency on ConfidenceReasonChips, >= 44px targets, and zero coworker chat controls', () => {
    const proposalSrc = readFileSync(resolve(import.meta.dirname, '../src/components/proposal-detail.tsx'), 'utf8');
    const suggestSrc = readFileSync(resolve(import.meta.dirname, '../src/components/bank-account-suggestion.tsx'), 'utf8');
    const vouchersSrc = readFileSync(resolve(import.meta.dirname, '../src/routes/vouchers.tsx'), 'utf8');
    const testSrc = readFileSync(resolve(import.meta.dirname, './proposal-detail-confidence-explainability.test.tsx'), 'utf8');

    for (const [name, src] of [
      ['proposal-detail.tsx', proposalSrc],
      ['bank-account-suggestion.tsx', suggestSrc],
      ['proposal-detail-confidence-explainability.test.tsx', testSrc],
    ] as const) {
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), name).toBe(true);
      expect(src, name).not.toContain('\u2014');
    }

    for (const [name, src] of [
      ['proposal-detail.tsx', proposalSrc],
      ['bank-account-suggestion.tsx', suggestSrc],
      ['vouchers.tsx', vouchersSrc],
    ] as const) {
      expect(src, name).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly/i);
      const chipCalls = [...src.matchAll(/<ConfidenceReasonChips\b[^>]*>/g)].map((m) => m[0]);
      expect(chipCalls.length, name).toBeGreaterThanOrEqual(1);
      for (const call of chipCalls) {
        expect(call, `${name}: ${call}`).toContain('bookCurrency=');
      }
    }
    expect(suggestSrc).toContain('min-h-11');
    expect(proposalSrc).toContain('why-proposed-toggle');
    expect(proposalSrc).toContain('orgMatchesSlug');
  });
});
