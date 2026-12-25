// SPDX-License-Identifier: AGPL-3.0-only
// Unit and UI tests for Wave 20-4 (#12691): Supplier Payment Batch and AP Cash-Out Planner.
// Covers pure decimal.js grouping & early-payment discount what-if simulation across ISO 4217
// CURRENCY_MINOR_UNITS (0dp VND/JPY, 2dp USD/EUR, 3dp KWD), bank-account-changed (<=30d) 24h hold
// safety badges, proactive mixed-currency batch guards, Global multi-currency parity (hiding VN-only
// VietQR hints) + VN VND zero-regression, fail-closed orgMatchesSlug, [slug, legalEntityId] reset,
// synchronous live-query formula-safe UTF-8 BOM last4-only CSV exports, WCAG 2.5.3 verbatim prefixes
// in EN & VI, >=44px mobile touch targets, 1:1 EN/VI i18n parity, and 100% AI-off deterministic UX.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupplierPayable, SupplierPayment } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import {
  SUPPLIER_PLANNER_CSV_REVOKE_DELAY_MS,
  SUPPLIER_PLANNER_CSV_UTF8_BOM,
  approvedPaymentBatchCsvFilename,
  buildApprovedPaymentBatchCsv,
  buildSupplierPayablesPlanCsv,
  classifySupplierPayableReadiness,
  computeSelectedCashOutPlan,
  downloadSupplierPlannerCsv,
  escapeSupplierPlannerCsvCell,
  filterSupplierPayables,
  getCurrencyMinorUnits,
  neutralizeSupplierPlannerCsvFormula,
  parseEarlyDiscountPercent,
  sanitizeAccountLast4Cell,
  sanitizeSupplierPlannerCsvFilename,
  summarizeApprovedPaymentBatch,
  summarizeSupplierPayables,
  supplierPayablesPlanCsvFilename,
  validatePaymentBatchCurrencyMix,
  type ApprovedPaymentBatchCsvLabels,
  type SupplierPayablesPlanCsvLabels,
} from '../src/lib/supplier-payment-planner.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  inboxRequests: [] as Array<Record<string, unknown>>,
  apiFetchCalls: [] as string[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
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
        if (prop === 'mutationOptions') return (opts?: object) => ({ mutationFn: () => Promise.resolve(), ...opts });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  const client = {
    inbox: {
      request: async (payload: Record<string, unknown>) => {
        testState.inboxRequests.push(payload);
        return { proposalId: '00000000-0000-4000-8000-000000000999' };
      },
    },
  };
  return {
    orpc: node([]),
    client,
    queryClient: testState.qc,
    apiFetch: async (url: string) => {
      testState.apiFetchCalls.push(url);
      return { blob: async () => new Blob(['xlsx']) };
    },
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  const { createElement: h } = await import('react');
  return {
    ...actual,
    Link: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('a', { href: '#proposal', className }, children),
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: Record<string, unknown> & {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': Boolean(checked),
        disabled,
        onClick: () => onCheckedChange?.(!checked),
        ...rest,
      }),
  };
});

vi.mock('../src/components/supplier-vietqr-sheet.tsx', () => ({
  SupplierVietQrSheet: () => null,
}));

vi.mock('../src/components/two-factor.tsx', () => ({
  StepUpPrompt: () => null,
  StepUpDialog: () => null,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SupplierPayablePanel } = await import('../src/components/supplier-payable-panel.tsx');
const { SupplierPaymentsPanel } = await import('../src/components/supplier-payments-panel.tsx');

const PARTY_A = '00000000-0000-4000-8000-0000000000e1';
const PARTY_B = '00000000-0000-4000-8000-0000000000e2';
const PARTY_C = '00000000-0000-4000-8000-0000000000e3';
const PARTY_D = '00000000-0000-4000-8000-0000000000e4';

const PAYABLES: readonly SupplierPayable[] = [
  {
    purchaseDocumentId: '00000000-0000-4000-8000-0000000000d1',
    partyId: PARTY_A,
    partyName: 'Công ty TNHH Đông Dương',
    invoiceNumber: 'INV-1001',
    invoiceDate: '2026-12-01',
    amount: '1000.10',
    currency: 'USD',
    account: 'ready',
    accountChangedOn: null,
  },
  {
    purchaseDocumentId: '00000000-0000-4000-8000-0000000000d2',
    partyId: PARTY_B,
    partyName: '=HYPERLINK("https://evil.example","Apex Logistics")',
    invoiceNumber: 'INV-1002',
    invoiceDate: '2026-12-05',
    amount: '250.20',
    currency: 'USD',
    account: 'ready',
    accountChangedOn: '2026-12-18',
  },
  {
    purchaseDocumentId: '00000000-0000-4000-8000-0000000000d3',
    partyId: PARTY_C,
    partyName: 'Công ty TNHH Ánh Dương',
    invoiceNumber: 'HD-0042',
    invoiceDate: '2026-12-03',
    amount: '333333',
    currency: 'VND',
    account: 'none',
    accountChangedOn: null,
  },
  {
    purchaseDocumentId: '00000000-0000-4000-8000-0000000000d4',
    partyId: PARTY_D,
    partyName: 'Kuwait Supply Co',
    invoiceNumber: 'KW-09',
    invoiceDate: '2026-12-04',
    amount: '10.000',
    currency: 'KWD',
    account: 'many',
    accountChangedOn: null,
  },
];

const APPROVED_PAYMENTS: readonly SupplierPayment[] = [
  {
    id: '00000000-0000-4000-8000-0000000000f1',
    partyId: PARTY_A,
    purchaseDocumentId: '00000000-0000-4000-8000-0000000000d1',
    amount: '100.10',
    currency: 'USD',
    status: 'approved',
    bankName: 'Chase Bank',
    last4: '4321',
    approvedAt: '2026-12-20T09:00:00.000Z',
    payableAfter: null,
    holdReason: null,
    confirmedAt: null,
    confirmedChannel: null,
    staleAt: null,
    cancelledAt: null,
    paidAt: null,
    exportedAt: null,
    exportCount: 0,
  },
  {
    id: '00000000-0000-4000-8000-0000000000f2',
    partyId: PARTY_B,
    purchaseDocumentId: '00000000-0000-4000-8000-0000000000d2',
    amount: '200.20',
    currency: 'USD',
    status: 'approved',
    bankName: '=CMD("calc")',
    last4: '8901',
    approvedAt: '2026-12-21T09:00:00.000Z',
    payableAfter: '2099-12-22T09:00:00.000Z',
    holdReason: 'new_account',
    confirmedAt: '2026-12-21T10:00:00.000Z',
    confirmedChannel: 'phone_on_file',
    staleAt: null,
    cancelledAt: null,
    paidAt: null,
    exportedAt: '2026-12-21T11:00:00.000Z',
    exportCount: 2,
  },
  {
    id: '00000000-0000-4000-8000-0000000000f3',
    partyId: PARTY_C,
    purchaseDocumentId: '00000000-0000-4000-8000-0000000000d3',
    amount: '1500000',
    currency: 'VND',
    status: 'approved',
    bankName: 'Vietcombank',
    last4: '****',
    approvedAt: '2026-12-21T12:00:00.000Z',
    payableAfter: null,
    holdReason: null,
    confirmedAt: null,
    confirmedChannel: null,
    staleAt: null,
    cancelledAt: null,
    paidAt: null,
    exportedAt: null,
    exportCount: 0,
  },
];

const SUPPLIER_NAMES = new Map<string, string>([
  [PARTY_A, 'Công ty TNHH Đông Dương'],
  [PARTY_B, '+44-555-0100 Apex Logistics'],
  [PARTY_C, 'Công ty TNHH Ánh Dương'],
]);

const EN_PLAN_CSV_LABELS: SupplierPayablesPlanCsvLabels = {
  headers: en.vendors.payable.planner.csvHeaders,
  readiness: {
    ready: en.vendors.payable.planner.readiness.ready,
    account_changed_hold: en.vendors.payable.planner.readiness.account_changed_hold,
    missing_account: en.vendors.payable.planner.readiness.missing_account,
    multi_account: en.vendors.payable.planner.readiness.multi_account,
  },
  yes: en.vendors.payable.planner.csvYes,
  no: en.vendors.payable.planner.csvNo,
  unnamedSupplier: en.vendors.payments.vietqr.supplierLabel,
  truncatedRowLabel: en.vendors.payable.planner.csvTruncatedLabel,
  truncatedDetail: (count) => `Truncated at ${count}`,
};

const EN_BATCH_CSV_LABELS: ApprovedPaymentBatchCsvLabels = {
  headers: en.vendors.payments.batchSummary.csvHeaders,
  yes: en.vendors.payments.batchSummary.csvYes,
  no: en.vendors.payments.batchSummary.csvNo,
  unnamedSupplier: en.vendors.payments.vietqr.supplierLabel,
  holdReady: en.vendors.payments.batchSummary.csvHoldReady,
  holdActive: (when) => `On 24h hold until ${when}`,
  notExported: en.vendors.payments.batchSummary.csvNotExported,
  exportedTimes: (count) => `Exported (${count}x)`,
  unconfirmed: en.vendors.payments.batchSummary.csvUnconfirmed,
  confirmChannels: en.vendors.payments.confirmChannel,
};

function renderStatic(node: ReactNode, locale: 'en' | 'vi' = 'en', currency = 'USD'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <OrgCurrencyProvider currency={currency}>
        <I18nProvider>{node}</I18nProvider>
      </OrgCurrencyProvider>
    </QueryClientProvider>,
  );
}

async function flushDom(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'text';
  }
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function collectNodes(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
  const out: FakeDomNode[] = [];
  const walk = (n: FakeDomNode) => {
    if (predicate(n)) out.push(n);
    for (const child of n.childNodes) walk(child);
  };
  walk(root);
  return out;
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return collectNodes(root, (n) => n.getAttribute('data-testid') === testId)[0] ?? null;
}

function findAllByTestId(root: FakeDomNode, testId: string): FakeDomNode[] {
  return collectNodes(root, (n) => n.getAttribute('data-testid') === testId);
}

function flattenKeys(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out[path] = v;
    } else if (v && typeof v === 'object') {
      Object.assign(out, flattenKeys(v as Record<string, unknown>, path));
    }
  }
  return out;
}

function extractPlaceholders(value: string): string[] {
  const matches = value.matchAll(/\{([a-zA-Z_][a-zA-Z0-9_]*)(?:,|\})/g);
  return [...new Set([...matches].map((m) => m[1]!))].sort();
}

describe('Supplier Payment Planner pure decimal.js engine (#12691)', () => {
  it('resolves ISO 4217 minor units safely via CURRENCY_MINOR_UNITS', () => {
    expect(getCurrencyMinorUnits('VND')).toBe(0);
    expect(getCurrencyMinorUnits('JPY')).toBe(0);
    expect(getCurrencyMinorUnits('USD')).toBe(2);
    expect(getCurrencyMinorUnits('EUR')).toBe(2);
    expect(getCurrencyMinorUnits('KWD')).toBe(3);
    expect(getCurrencyMinorUnits('CHF')).toBe(2);
    expect(getCurrencyMinorUnits('constructor')).toBe(0);
  });

  it('classifies readiness into four disjoint buckets', () => {
    expect(classifySupplierPayableReadiness(PAYABLES[0]!)).toBe('ready');
    expect(classifySupplierPayableReadiness(PAYABLES[1]!)).toBe('account_changed_hold');
    expect(classifySupplierPayableReadiness(PAYABLES[2]!)).toBe('missing_account');
    expect(classifySupplierPayableReadiness(PAYABLES[3]!)).toBe('multi_account');
    expect(
      classifySupplierPayableReadiness({ account: 'none', accountChangedOn: '2026-12-20' }),
    ).toBe('missing_account');
  });

  it('groups multi-currency payables with exact decimal.js sums and zero float drift', () => {
    const summary = summarizeSupplierPayables(PAYABLES, 'USD');
    expect(summary.totalCount).toBe(4);
    expect(summary.supplierCount).toBe(4);
    expect(summary.changedAccountCount).toBe(1);
    expect(summary.blockedCount).toBe(2);
    expect(summary.currencies).toEqual(['USD', 'KWD', 'VND']);

    const usd = summary.byCurrency.find((g) => g.currency === 'USD')!;
    expect(usd.totalAmount).toBe('1250.30');
    expect(usd.readyAmount).toBe('1000.10');
    expect(usd.accountChangedHoldAmount).toBe('250.20');
    expect(usd.requestableCount).toBe(2);
    expect(usd.requestableAmount).toBe('1250.30');

    const vnd = summary.byCurrency.find((g) => g.currency === 'VND')!;
    expect(vnd.totalAmount).toBe('333333');
    expect(vnd.missingAccountAmount).toBe('333333');

    const kwd = summary.byCurrency.find((g) => g.currency === 'KWD')!;
    expect(kwd.totalAmount).toBe('10.000');
    expect(kwd.multiAccountAmount).toBe('10.000');
  });

  it('computes exact early-payment discount what-if savings across 0dp, 2dp, and 3dp currencies', () => {
    const allIds = new Set(PAYABLES.map((p) => p.purchaseDocumentId));
    const plan = computeSelectedCashOutPlan(PAYABLES, allIds, '1.5', 'USD');
    expect(plan.discountValid).toBe(true);
    expect(plan.discountPercent).toBe('1.5');
    expect(plan.selectedCount).toBe(4);
    expect(plan.changedAccountCount).toBe(1);
    expect(plan.blockedCount).toBe(2);

    // USD: 1000.10 * 1.5% = 15.0015 -> 15.00; 250.20 * 1.5% = 3.753 -> 3.75; total savings = 18.75, net = 1231.55
    const usd = plan.byCurrency.find((g) => g.currency === 'USD')!;
    expect(usd.grossTotal).toBe('1250.30');
    expect(usd.discountSavings).toBe('18.75');
    expect(usd.netCashOut).toBe('1231.55');

    // VND (0dp): 333333 * 1.5% = 4999.995 -> ROUND_HALF_UP = 5000, net = 328333
    const vnd = plan.byCurrency.find((g) => g.currency === 'VND')!;
    expect(vnd.grossTotal).toBe('333333');
    expect(vnd.discountSavings).toBe('5000');
    expect(vnd.netCashOut).toBe('328333');

    // KWD (3dp): 10.000 * 1.5% = 0.150, net = 9.850
    const kwd = plan.byCurrency.find((g) => g.currency === 'KWD')!;
    expect(kwd.grossTotal).toBe('10.000');
    expect(kwd.discountSavings).toBe('0.150');
    expect(kwd.netCashOut).toBe('9.850');

    // Comma decimal ergonomics & invalid input rejection
    expect(parseEarlyDiscountPercent('2,25')).toMatchObject({ valid: true, normalized: '2.25' });
    expect(parseEarlyDiscountPercent('-1')).toMatchObject({ valid: false, normalized: '0' });
    expect(parseEarlyDiscountPercent('100.1')).toMatchObject({ valid: false, normalized: '0' });
    expect(parseEarlyDiscountPercent('=1+1')).toMatchObject({ valid: false, normalized: '0' });
  });

  it('filters payables with Vietnamese-diacritic-insensitive search, readiness, and currency', () => {
    expect(filterSupplierPayables(PAYABLES, { query: 'dong duong' }).map((p) => p.invoiceNumber)).toEqual([
      'INV-1001',
    ]);
    expect(filterSupplierPayables(PAYABLES, { query: 'anh duong hd-0042' }).map((p) => p.invoiceNumber)).toEqual([
      'HD-0042',
    ]);
    expect(filterSupplierPayables(PAYABLES, { readiness: 'account_changed_hold' }).map((p) => p.invoiceNumber)).toEqual([
      'INV-1002',
    ]);
    expect(filterSupplierPayables(PAYABLES, { currency: 'USD' })).toHaveLength(2);
  });

  it('validates mixed-currency approved batches and summarizes exact decimal.js totals', () => {
    const usdOnly = validatePaymentBatchCurrencyMix(APPROVED_PAYMENTS.slice(0, 2));
    expect(usdOnly).toEqual({ valid: true, isMixedCurrency: false, currencies: ['USD'], currencyCount: 1 });

    const mixed = validatePaymentBatchCurrencyMix(APPROVED_PAYMENTS, 'USD');
    expect(mixed).toEqual({ valid: false, isMixedCurrency: true, currencies: ['USD', 'VND'], currencyCount: 2 });

    const picked = new Set([APPROVED_PAYMENTS[0]!.id, APPROVED_PAYMENTS[1]!.id]);
    const summary = summarizeApprovedPaymentBatch(APPROVED_PAYMENTS, picked, Date.parse('2026-12-21T15:00:00.000Z'), 'USD');
    expect(summary.isMixedCurrency).toBe(false);
    expect(summary.selectedCount).toBe(2);
    expect(summary.heldCount).toBe(1);
    expect(summary.exportedCount).toBe(1);
    expect(summary.byCurrency[0]).toMatchObject({ currency: 'USD', totalAmount: '300.30', count: 2 });
  });
});

describe('Formula-safe UTF-8 BOM last4-only CSV builders (#12691)', () => {
  it('neutralizes formula prefixes including leading whitespace and invisible Unicode fillers', () => {
    expect(neutralizeSupplierPlannerCsvFormula('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(neutralizeSupplierPlannerCsvFormula('   +1+1')).toBe("'   +1+1");
    expect(neutralizeSupplierPlannerCsvFormula('\u200B\u3164@cmd')).toBe("'\u200B\u3164@cmd");
    expect(neutralizeSupplierPlannerCsvFormula('\u2800-10')).toBe("'\u2800-10");
    expect(neutralizeSupplierPlannerCsvFormula('\t=1')).toBe("'\t=1");
    expect(escapeSupplierPlannerCsvCell('Acme "Co", Ltd')).toBe('"Acme ""Co"", Ltd"');
  });

  it('strictly enforces last4-only output and refuses raw bank account numbers', () => {
    expect(sanitizeAccountLast4Cell('4321')).toBe('4321');
    expect(sanitizeAccountLast4Cell('****')).toBe('****');
    expect(sanitizeAccountLast4Cell('0011001238901')).toBe('****');
    expect(sanitizeAccountLast4Cell('1234567890')).toBe('****');
    expect(sanitizeAccountLast4Cell('=1234')).toBe('****');
    expect(sanitizeAccountLast4Cell('')).toBe('****');
  });

  it('builds UTF-8 BOM RFC 4180 CRLF AP Cash-Out Plan CSV with formula neutralization and truncation notice', () => {
    const csv = buildSupplierPayablesPlanCsv({
      items: PAYABLES.slice(0, 2),
      selectedIds: new Set([PAYABLES[0]!.purchaseDocumentId]),
      discountPctRaw: '2',
      hasMore: true,
      loadedTotal: 100,
      labels: EN_PLAN_CSV_LABELS,
    });
    expect(csv.startsWith(SUPPLIER_PLANNER_CSV_UTF8_BOM)).toBe(true);
    expect(csv).toContain('\r\n');
    expect(csv).toContain('"\'=HYPERLINK(""https://evil.example"",""Apex Logistics"")"');
    expect(csv).toContain(',1000.10,2,20.00,980.10,');
    expect(csv).toContain('"Partial export notice"');
    expect(csv).toContain('"Truncated at 100"');
  });

  it('builds approved payment batch CSV strictly emitting last4 only and zero raw UUIDs or raw account numbers', () => {
    const poisonedPayment: SupplierPayment = {
      ...APPROVED_PAYMENTS[0]!,
      partyId: '00000000-0000-4000-8000-0000000000ff',
      last4: '0011001238901',
    };
    const csv = buildApprovedPaymentBatchCsv({
      payments: [APPROVED_PAYMENTS[1]!, poisonedPayment],
      names: SUPPLIER_NAMES,
      selectedIds: new Set([APPROVED_PAYMENTS[1]!.id]),
      nowMs: Date.parse('2026-12-21T15:00:00.000Z'),
      labels: EN_BATCH_CSV_LABELS,
    });
    expect(csv.startsWith(SUPPLIER_PLANNER_CSV_UTF8_BOM)).toBe(true);
    expect(csv).toContain('\r\n');
    expect(csv).toContain('"\'+44-555-0100 Apex Logistics"');
    expect(csv).toContain('"\'=CMD(""calc"")"');
    expect(csv).toContain('"8901"');
    expect(csv).toContain('"****"');
    expect(csv).not.toContain('0011001238901');
    expect(csv).not.toContain('00000000-0000-4000-8000-0000000000ff');
  });

  it('sanitizes CSV filenames against traversal, invisible characters, and reserved names', () => {
    expect(sanitizeSupplierPlannerCsvFilename('../CON\u202E.csv')).toBe('_con.csv');
    expect(
      supplierPayablesPlanCsvFilename({
        orgSlug: 'Đông Dương / Co',
        readiness: 'account_changed_hold',
        currency: 'USD',
        partial: true,
      }),
    ).toBe('dong-duong-co-ap-cash-out-plan-account-changed-hold-usd-partial.csv');
    expect(
      approvedPaymentBatchCsvFilename({
        orgSlug: 'global-co',
        currency: 'USD',
        selectedOnly: true,
      }),
    ).toBe('global-co-approved-payment-batch-usd-selected.csv');
  });

  it('returns false safely in SSR when document is absent', () => {
    expect(downloadSupplierPlannerCsv('test.csv', 'a,b')).toBe(false);
  });
});

describe('SupplierPayablePanel & SupplierPaymentsPanel UI, safety controls, and interactive DOM (#12691)', () => {
  beforeEach(() => {
    testState.qc.clear();
    testState.inboxRequests.length = 0;
    testState.apiFetchCalls.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders Global AP Cash-Out Planner with readiness KPIs, 24h changed-account badge, >=44px targets, and zero coworker chat UI', () => {
    testState.qc.setQueryData(['org', 'get'], {
      slug: 'global-co',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    testState.qc.setQueryData(['supplierPayment', 'payable'], { items: [...PAYABLES], more: false });

    const html = renderStatic(<SupplierPayablePanel slug="global-co" legalEntityId="le-1" />, 'en', 'USD');
    expect(html).toContain('data-testid="supplier-payable-kpi-strip"');
    expect(html).toContain('data-testid="supplier-payable-currency-total-USD"');
    expect(html).toContain('data-testid="supplier-payable-currency-total-VND"');
    expect(html).toContain('data-testid="supplier-payable-currency-total-KWD"');
    expect(html).toContain('data-testid="supplier-payable-changed-badge"');
    expect(html).toContain('data-testid="supplier-payable-changed-hold-rule"');
    expect(html).toContain('24-hour hold applies if self-approved or with a single approver');
    expect(html).toContain('min-h-11');
    expect(html).toContain('focus-visible:ring-2');
    // Global hint omits VN-only 331 ledger jargon.
    expect(html).not.toContain('331 payable ledger');
    // Zero coworker chat controls or DOS/An Nhan branding.
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('Ask Ly');
    expect(html).not.toContain('An Nhan');
  });

  it('fails closed when org.slug does not match route slug in both panels', () => {
    testState.qc.setQueryData(['org', 'get'], {
      slug: 'previous-org',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    testState.qc.setQueryData(['supplierPayment', 'payable'], { items: [...PAYABLES], more: false });
    testState.qc.setQueryData(['supplierPayment', 'list'], [...APPROVED_PAYMENTS]);

    expect(renderStatic(<SupplierPayablePanel slug="new-org" />, 'en', 'USD')).toBe('');
    expect(
      renderStatic(<SupplierPaymentsPanel names={SUPPLIER_NAMES} slug="new-org" />, 'en', 'USD'),
    ).toBe('');
  });

  it('hides VN-only VietQR hints cleanly for Global orgs while keeping 100% VN VND zero-regression', () => {
    // Global org with VND + USD approved payments: VietQR hidden & Global hint shown.
    testState.qc.setQueryData(['org', 'get'], {
      slug: 'global-co',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    testState.qc.setQueryData(['supplierPayment', 'list'], [...APPROVED_PAYMENTS]);
    const globalHtml = renderStatic(
      <SupplierPaymentsPanel names={SUPPLIER_NAMES} slug="global-co" />,
      'en',
      'USD',
    );
    expect(globalHtml).not.toContain('data-testid="supplier-payment-vietqr"');
    expect(globalHtml).not.toContain('VietQR');
    expect(globalHtml).toContain('data-testid="supplier-payments-batch-summary"');
    expect(globalHtml).toContain('data-testid="supplier-payments-global-note"');

    // Vietnam org with VND approved payment: VietQR preserved & VN hint preserved.
    testState.qc.clear();
    testState.qc.setQueryData(['org', 'get'], {
      slug: 'vn-co',
      role: 'owner',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    });
    testState.qc.setQueryData(['supplierPayment', 'list'], [APPROVED_PAYMENTS[2]!]);
    const vnHtml = renderStatic(
      <SupplierPaymentsPanel names={SUPPLIER_NAMES} slug="vn-co" />,
      'vi',
      'VND',
    );
    expect(vnHtml).toContain('data-testid="supplier-payment-vietqr"');
    expect(vnHtml).toContain('Quét VietQR');
    expect(vnHtml).not.toContain('data-testid="supplier-payments-global-note"');
  });

  it('supports interactive multi-select, early-payment discount simulation, live synchronous CSV export, and [slug, legalEntityId] reset in SupplierPayablePanel', async () => {
    const dom = createScopedDomHarness();
    dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;

    const downloaded: Array<{ filename: string; content: string }> = [];
    const blobPromises = new Map<string, Promise<string>>();
    const createObjectURL = vi.fn((blob: Blob) => {
      const id = `blob:test-${blobPromises.size + 1}`;
      blobPromises.set(
        id,
        blob.arrayBuffer().then((buf) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf)),
      );
      return id;
    });
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreateElement(tag) as unknown as FakeDomNode & {
        href?: string;
        download?: string;
        click?: () => void;
      };
      if (tag === 'a') {
        el.click = () => {
          downloaded.push({ filename: String(el.download ?? ''), content: String(el.href ?? '') });
        };
      }
      return el as unknown as HTMLElement;
    }) as typeof document.createElement);

    try {
      setActiveLocale('en');
      testState.qc.setQueryData(['org', 'get'], {
        slug: 'global-co',
        role: 'owner',
        localizationPack: 'global',
        baseCurrency: 'USD',
      });
      testState.qc.setQueryData(['supplierPayment', 'payable'], { items: [...PAYABLES], more: false });

      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);

      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <OrgCurrencyProvider currency="USD">
              <I18nProvider>
                <SupplierPayablePanel slug="global-co" legalEntityId="le-1" />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await flushDom();

      // Click "Select all ready" -> selects the 2 USD ready/changed-account bills (1000.10 + 250.20 = 1250.30).
      const selectReadyBtn = findByTestId(container, 'supplier-payable-select-ready')!;
      await act(async () => clickNode(selectReadyBtn));
      await flushDom();

      // Click 2% discount preset -> savings = 25.00, net = 1225.30.
      const preset2 = findByTestId(container, 'supplier-payable-discount-preset-2')!;
      await act(async () => clickNode(preset2));
      await flushDom();

      const planUsd = findByTestId(container, 'supplier-payable-plan-currency-USD')!;
      expect(planUsd.textContent).toContain('1,250.30');
      expect(planUsd.textContent).toContain('25.00');
      expect(planUsd.textContent).toContain('1,225.30');
      expect(findByTestId(container, 'supplier-payable-plan-changed-notice')).not.toBeNull();

      // Enter invalid discount -> inline role="alert" error shown.
      const discountInput = findByTestId(container, 'supplier-payable-discount-input')!;
      await act(async () => setInputValue(discountInput, '-5'));
      await flushDom();
      expect(findByTestId(container, 'supplier-payable-discount-error')).not.toBeNull();

      // Restore valid custom decimal discount 1.5%.
      await act(async () => setInputValue(discountInput, '1.5'));
      await flushDom();
      expect(findByTestId(container, 'supplier-payable-discount-error')).toBeNull();

      // Mutate searchInputRef.current.value directly (without waiting for React re-render) and click Export CSV synchronously.
      const searchInput = findByTestId(container, 'supplier-payable-search')!;
      fakeValueSetter.call(searchInput, 'dong duong');
      const exportBtn = findByTestId(container, 'supplier-payable-export-csv')!;
      await act(async () => clickNode(exportBtn));
      await flushDom();

      expect(downloaded).toHaveLength(1);
      expect(downloaded[0]!.filename).toBe('global-co-ap-cash-out-plan.csv');
      const csvText = await blobPromises.get(downloaded[0]!.content)!;
      expect(csvText.startsWith(SUPPLIER_PLANNER_CSV_UTF8_BOM)).toBe(true);
      expect(csvText).toContain('INV-1001');
      expect(csvText).not.toContain('INV-1002');
      expect(csvText).not.toContain('HD-0042');
      expect(
        setTimeoutSpy.mock.calls.some((call) => call[1] === SUPPLIER_PLANNER_CSV_REVOKE_DELAY_MS),
      ).toBe(true);

      // Switch legalEntityId -> resets selection, search, and discount back to defaults.
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <OrgCurrencyProvider currency="USD">
              <I18nProvider>
                <SupplierPayablePanel slug="global-co" legalEntityId="le-2" />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await flushDom();
      expect(findByTestId(container, 'supplier-payable-plan-currency-USD')).toBeNull();
      expect(findByTestId(container, 'supplier-payable-discount-input')!.value).toBe('0');

      await act(async () => root.unmount());
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('proactively warns and blocks download on mixed-currency selection, recovers via currency quick-select, exports last4-only CSV, and resets on entity switch in SupplierPaymentsPanel', async () => {
    const dom = createScopedDomHarness();
    dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;

    const blobPromises = new Map<string, Promise<string>>();
    const downloaded: Array<{ filename: string; content: string }> = [];
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn((blob: Blob) => {
        const id = `blob:batch-${blobPromises.size + 1}`;
        blobPromises.set(
          id,
          blob.arrayBuffer().then((buf) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf)),
        );
        return id;
      }),
      revokeObjectURL: vi.fn(),
    });
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreateElement(tag) as unknown as FakeDomNode & {
        href?: string;
        download?: string;
        click?: () => void;
      };
      if (tag === 'a') {
        el.click = () => {
          downloaded.push({ filename: String(el.download ?? ''), content: String(el.href ?? '') });
        };
      }
      return el as unknown as HTMLElement;
    }) as typeof document.createElement);

    try {
      setActiveLocale('en');
      testState.qc.setQueryData(['org', 'get'], {
        slug: 'global-co',
        role: 'owner',
        localizationPack: 'global',
        baseCurrency: 'USD',
      });
      testState.qc.setQueryData(['supplierPayment', 'list'], [...APPROVED_PAYMENTS]);

      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);

      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <OrgCurrencyProvider currency="USD">
              <I18nProvider>
                <SupplierPaymentsPanel names={SUPPLIER_NAMES} slug="global-co" legalEntityId="le-1" />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await flushDom();

      // Pick first (USD) and third (VND) payments -> mixed-currency warning appears and Download button is disabled!
      const checkboxes = findAllByTestId(container, 'supplier-payment-pick');
      expect(checkboxes).toHaveLength(3);
      await act(async () => {
        clickNode(checkboxes[0]!);
        clickNode(checkboxes[2]!);
      });
      await flushDom();

      const mixedAlert = findByTestId(container, 'supplier-payments-mixed-currency-warning');
      expect(mixedAlert).not.toBeNull();
      expect(mixedAlert!.textContent).toContain('USD, VND');
      const downloadBtn = findByTestId(container, 'supplier-payments-download')!;
      expect(downloadBtn.getAttribute('disabled')).not.toBeNull();

      // Click "Select USD (1)" quick-select -> picks ONLY downloadable f1 ($100.10), skipping held+exported f2 so re-export stays strictly manual!
      const pickUsdBtn = findByTestId(container, 'supplier-payments-pick-currency-USD')!;
      expect(pickUsdBtn.textContent).toContain('(1)');
      await act(async () => clickNode(pickUsdBtn));
      await flushDom();

      expect(findByTestId(container, 'supplier-payments-mixed-currency-warning')).toBeNull();
      expect(findByTestId(container, 'supplier-payments-currency-total-USD')!.textContent).toContain('100.10');
      expect(findByTestId(container, 'supplier-payments-download')!.getAttribute('disabled')).toBeNull();

      // Export selected batch CSV -> strictly last4 only (only f1 selected, f2 excluded), UTF-8 BOM.
      const exportBatchBtn = findByTestId(container, 'supplier-payments-export-csv')!;
      await act(async () => clickNode(exportBatchBtn));
      await flushDom();

      expect(downloaded).toHaveLength(1);
      expect(downloaded[0]!.filename).toBe('global-co-approved-payment-batch-usd-selected.csv');
      const csvText = await blobPromises.get(downloaded[0]!.content)!;
      expect(csvText.startsWith(SUPPLIER_PLANNER_CSV_UTF8_BOM)).toBe(true);
      expect(csvText).toContain('"4321"');
      expect(csvText).not.toContain('"8901"');
      expect(csvText).not.toContain('Vietcombank');

      // Switch legalEntityId -> clears picked selection.
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <OrgCurrencyProvider currency="USD">
              <I18nProvider>
                <SupplierPaymentsPanel names={SUPPLIER_NAMES} slug="global-co" legalEntityId="le-2" />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await flushDom();
      expect(findByTestId(container, 'supplier-payments-download')!.getAttribute('disabled')).not.toBeNull();

      await act(async () => root.unmount());
    } finally {
      await dom.teardownScopedDom();
    }
  });
});

describe('1:1 EN/VI i18n parity, WCAG 2.5.3 verbatim prefixes, and copy hygiene (#12691)', () => {
  it('maintains 1:1 key & ICU placeholder parity across vendors.payable.planner and vendors.payments.batchSummary', () => {
    const namespaces = [
      ['vendors.payable.planner', en.vendors.payable.planner, viMessages.vendors.payable.planner],
      ['vendors.payments.batchSummary', en.vendors.payments.batchSummary, viMessages.vendors.payments.batchSummary],
    ] as const;

    for (const [name, enNs, viNs] of namespaces) {
      const enFlat = flattenKeys(enNs as unknown as Record<string, unknown>);
      const viFlat = flattenKeys(viNs as unknown as Record<string, unknown>);
      expect(Object.keys(viFlat).sort(), `${name} keys`).toEqual(Object.keys(enFlat).sort());
      for (const [key, enVal] of Object.entries(enFlat)) {
        const viVal = viFlat[key]!;
        expect(enVal.trim().length, `${name}.${key} en`).toBeGreaterThan(0);
        expect(viVal.trim().length, `${name}.${key} vi`).toBeGreaterThan(0);
        expect(extractPlaceholders(viVal), `${name}.${key} placeholders`).toEqual(
          extractPlaceholders(enVal),
        );
        // Zero em dashes, zero literal coworker names, zero DOS/An Nhan branding, <=140 char vi inline copy.
        expect(enVal, `${name}.${key} en em-dash`).not.toContain('\u2014');
        expect(viVal, `${name}.${key} vi em-dash`).not.toContain('\u2014');
        expect(viVal.length, `${name}.${key} vi <= 140 chars`).toBeLessThanOrEqual(140);
        expect(enVal, `${name}.${key} en no DOS`).not.toMatch(/\b(DOS|An Nhan)\b/i);
        expect(viVal, `${name}.${key} vi no DOS`).not.toMatch(/\b(DOS|An Nhan)\b/i);
      }
    }
  });

  it('enforces WCAG 2.5.3 Label in Name verbatim visible-text prefix on every labelled button in BOTH EN and VI', () => {
    for (const [locale, catalog] of [
      ['en', en],
      ['vi', viMessages],
    ] as const) {
      const p = catalog.vendors.payable.planner;
      const b = catalog.vendors.payments.batchSummary;

      expect(p.exportCsvAria.startsWith(p.exportCsv), `${locale} planner.exportCsvAria`).toBe(true);
      expect(
        p.exportCsvPartialAria.startsWith(p.exportCsvPartial),
        `${locale} planner.exportCsvPartialAria`,
      ).toBe(true);
      expect(b.selectAllAria.startsWith(b.selectAll), `${locale} batchSummary.selectAllAria`).toBe(
        true,
      );
      expect(
        b.selectCurrencyAria.startsWith(`${b.selectCurrency} ({count})`),
        `${locale} batchSummary.selectCurrencyAria`,
      ).toBe(true);
      expect(b.exportCsvAria.startsWith(b.exportCsv), `${locale} batchSummary.exportCsvAria`).toBe(
        true,
      );
      expect(
        b.exportCsvSelectedAria.startsWith(b.exportCsvSelected),
        `${locale} batchSummary.exportCsvSelectedAria`,
      ).toBe(true);
    }
  });
});
