// SPDX-License-Identifier: AGPL-3.0-only
// Component and helper tests for Wave 8A-2 (issue #11095):
// Per-Invoice CIT Expense Evidence Checklist Panel & Wave 6A DocumentRequestDrawer Wiring.
// Covers KPI StatStrip, status & 6-category filters, expandable checklist with conditional aria-controls,
// bitemporal LegalArticleDrawer wiring (pre/post 2025-07-01), Wave 6A DocumentRequestDrawer prefill
// using real bank-line data strictly for confirmed matches (never unconfirmed candidates),
// fail-closed RBAC (loading/viewer vs member/admin/owner), non-bank Zalo/Email reminder copy & Intake link,
// sourceTruncated banner, clean zero-state, AI-off deterministic Ly summary (even with cached AI data; zero "Hoi Ly"),
// persistent polite live region, state reset on [month, legalEntityId] change, mobile 360px wrapping & 44px
// touch targets, and vi/en i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BankLine,
  BankLineVoucher,
  CitEvidenceChecklistOut,
  CitEvidenceInvoiceRowContract,
  CitEvidenceSummaryOut,
} from '@ludy/kernel-contract';
import type { ResolvedLegalCitation } from '@ludy/l10n-vn';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { createScopedDomHarness, FakeDomNode } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  cache: null as unknown as QueryClient,
  aiStatus: 'off' as 'off' | 'ready' | 'budgetStop' | 'unknown',
  drawerProps: null as null | {
    bankLines: readonly BankLine[];
    legalEntityId: string;
    open: boolean;
    drawerId?: string | undefined;
    finalFocus?: { current: HTMLElement | null } | undefined;
    initialRecipientName?: string | undefined;
    initialNote?: string | undefined;
  },
  toasts: [] as Array<{ message: string; tone?: string | undefined }>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.cache = new QC({
    defaultOptions: { queries: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => new Promise(() => undefined),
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
    queryClient: testState.cache,
    errorMessage: String,
    uploadFiles: vi.fn(),
  };
});

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: testState.aiStatus, resetAt: null, percent: null }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    testState.toasts.push({ message, tone });
  },
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    search,
    children,
    className,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    children?: ReactNode;
    className?: string;
  } & Record<string, unknown>) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, v);
      }
    }
    if (search && Object.keys(search).length > 0) {
      href += `?${new URLSearchParams(search).toString()}`;
    }
    return (
      <a href={href} className={className} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/components/document-request-drawer.tsx', () => ({
  DocumentRequestDrawer: (props: {
    bankLines: readonly BankLine[];
    legalEntityId: string;
    open: boolean;
    drawerId?: string | undefined;
    finalFocus?: { current: HTMLElement | null } | undefined;
    onOpenChange: (open: boolean) => void;
    initialRecipientName?: string | undefined;
    initialNote?: string | undefined;
  }) => {
    testState.drawerProps = {
      bankLines: props.bankLines,
      legalEntityId: props.legalEntityId,
      open: props.open,
      drawerId: props.drawerId,
      finalFocus: props.finalFocus,
      initialRecipientName: props.initialRecipientName,
      initialNote: props.initialNote,
    };
    if (!props.open) return null;
    return (
      <div
        id={props.drawerId}
        data-testid="mock-document-request-drawer"
        data-recipient={props.initialRecipientName ?? ''}
        data-note={props.initialNote ?? ''}
        data-bank-line-id={props.bankLines[0]?.id ?? ''}
        data-bank-line-date={props.bankLines[0]?.date ?? ''}
        data-bank-line-amount={props.bankLines[0]?.amount ?? ''}
        data-bank-line-desc={props.bankLines[0]?.description ?? ''}
      >
        <button
          type="button"
          data-testid="mock-drawer-close"
          onClick={() => props.onOpenChange(false)}
        >
          Close
        </button>
      </div>
    );
  },
}));

const {
  CitExpenseEvidencePanel,
  buildMissingEvidenceNote,
  canCreateCitDocumentRequest,
  computeCitEvidenceChecklistDigest,
  findReminderDraftForInvoice,
  formatCitInvoiceRef,
  hasActiveDocumentRequest,
  isConfirmedBankLinkedInvoice,
  sanitizeSellerLabel,
} = await import('../src/components/finance/cit-expense-evidence-panel.tsx');

const ENTITY_ID = '0190a000-0000-7000-8000-000000000001';
const DOC_BANK_ID = '0190a000-0000-7000-8000-000000000101';
const DOC_NON_BANK_ID = '0190a000-0000-7000-8000-000000000102';
const DOC_WAITING_ID = '0190a000-0000-7000-8000-000000000103';
const DOC_COMPLETE_ID = '0190a000-0000-7000-8000-000000000104';
const DOC_CANDIDATE_ID = '0190a000-0000-7000-8000-000000000105';
const BANK_LINE_1 = '0190a000-0000-7000-8000-000000000201';
const BANK_LINE_2 = '0190a000-0000-7000-8000-000000000202';
const BANK_LINE_CANDIDATE = '0190a000-0000-7000-8000-000000000203';
const BANK_IMPORT_1 = '0190a000-0000-7000-8000-000000000299';
const FILE_UUID = '0190a000-0000-7000-8000-000000000301';
const RAW_SELLER_UUID = '550e8400-e29b-41d4-a716-446655440000';

const REAL_BANK_LINE_VOUCHER: BankLineVoucher = {
  bankAccount: '1121',
  line: {
    id: BANK_LINE_1,
    date: '2025-08-22',
    description: 'FT25234 TT HD 0000123 MINH ANH',
    amount: '-11000000',
    balance: '85000000',
    reference: 'FT25234',
    ambiguous: false,
    importId: BANK_IMPORT_1,
    state: { status: 'open' },
  },
  voucher: null,
  suggested: null,
  candidates: [],
};

const BANK_INCOMPLETE_INVOICE: CitEvidenceInvoiceRowContract = {
  documentId: DOC_BANK_ID,
  partyId: '0190a000-0000-7000-8000-000000000401',
  sellerName: 'Công ty TNHH Minh Anh',
  sellerTaxCode: '0101234567',
  invoiceSeries: '1C25TMA',
  invoiceNumber: '0000123',
  invoiceDate: '2025-08-15',
  entryDate: '2025-08-15',
  dueDate: '2025-08-30',
  currency: 'VND',
  subtotal: '10000000',
  vatAmount: '1000000',
  total: '11000000',
  citExposure: '2000000',
  categories: ['non_cash_over_threshold', 'services_consulting_marketing'],
  legalRefIds: ['vn/nd/181-2025-nd-cp/art-26', 'vn/tt/96-2015-btc/art-4'],
  sameDaySellerTotal: '11000000',
  sameDayAggregateTriggered: false,
  status: 'incomplete',
  requiredCount: 3,
  uploadedCount: 1,
  pendingReviewCount: 0,
  waitingClientCount: 0,
  missingCount: 2,
  items: [
    {
      kind: 'non_cash_payment',
      requiredByCategories: ['non_cash_over_threshold', 'services_consulting_marketing'],
      state: 'uploaded',
      autoDetected: true,
      source: 'supplier_payment',
      matchedFiles: [{ fileId: FILE_UUID, filename: 'UNC_MinhAnh_0000123.pdf', source: 'intake_item' }],
      legalRefId: 'vn/nd/181-2025-nd-cp/art-26',
    },
    {
      kind: 'contract_or_po',
      requiredByCategories: ['services_consulting_marketing'],
      state: 'missing',
      autoDetected: false,
      source: 'none',
      matchedFiles: [],
      legalRefId: 'vn/tt/96-2015-btc/art-4',
    },
    {
      kind: 'acceptance_minutes',
      requiredByCategories: ['services_consulting_marketing'],
      state: 'missing',
      autoDetected: false,
      source: 'none',
      matchedFiles: [],
      legalRefId: 'vn/tt/96-2015-btc/art-4',
    },
  ],
  bankLineId: BANK_LINE_1,
  bankLineMatchKind: 'matched',
  documentRequest: null,
};

const CANDIDATE_BANK_INVOICE: CitEvidenceInvoiceRowContract = {
  ...BANK_INCOMPLETE_INVOICE,
  documentId: DOC_CANDIDATE_ID,
  sellerName: 'Công ty Cổ phần Dịch vụ Sao Việt',
  sellerTaxCode: '0108887776',
  invoiceSeries: '1C25TSV',
  invoiceNumber: '0000555',
  bankLineId: BANK_LINE_CANDIDATE,
  bankLineMatchKind: 'candidate',
  documentRequest: null,
};

const NON_BANK_LEGACY_INVOICE: CitEvidenceInvoiceRowContract = {
  documentId: DOC_NON_BANK_ID,
  partyId: null,
  sellerName: `party:${RAW_SELLER_UUID}`,
  sellerTaxCode: null,
  invoiceSeries: '1C25TKT',
  invoiceNumber: '0000456',
  invoiceDate: '2025-06-10',
  entryDate: '2025-06-10',
  dueDate: null,
  currency: 'VND',
  subtotal: '25000000',
  vatAmount: '2500000',
  total: '27500000',
  citExposure: '5000000',
  categories: ['non_cash_over_threshold', 'fixed_asset_or_tool'],
  legalRefIds: ['vn/tt/219-2013-btc/art-15', 'vn/tt/45-2013-btc/art-3'],
  sameDaySellerTotal: '27500000',
  sameDayAggregateTriggered: true,
  status: 'incomplete',
  requiredCount: 2,
  uploadedCount: 0,
  pendingReviewCount: 0,
  waitingClientCount: 0,
  missingCount: 2,
  items: [
    {
      kind: 'non_cash_payment',
      requiredByCategories: ['non_cash_over_threshold'],
      state: 'missing',
      autoDetected: false,
      source: 'none',
      matchedFiles: [],
      legalRefId: 'vn/tt/219-2013-btc/art-15',
    },
    {
      kind: 'handover_minutes',
      requiredByCategories: ['fixed_asset_or_tool'],
      state: 'missing',
      autoDetected: false,
      source: 'none',
      matchedFiles: [],
      legalRefId: 'vn/tt/45-2013-btc/art-3',
    },
  ],
  bankLineId: null,
  bankLineMatchKind: 'none',
  documentRequest: null,
};

const WAITING_INVOICE: CitEvidenceInvoiceRowContract = {
  documentId: DOC_WAITING_ID,
  partyId: '0190a000-0000-7000-8000-000000000403',
  sellerName: 'Công ty Cho thuê Mặt bằng An Phú',
  sellerTaxCode: '0309876543',
  invoiceSeries: '1C25TAP',
  invoiceNumber: '0000789',
  invoiceDate: '2025-08-20',
  entryDate: '2025-08-20',
  dueDate: '2025-08-25',
  currency: 'VND',
  subtotal: '15000000',
  vatAmount: '0',
  total: '15000000',
  citExposure: '3000000',
  categories: ['office_rent_individual_landlord'],
  legalRefIds: ['vn/tt/96-2015-btc/art-4'],
  sameDaySellerTotal: '15000000',
  sameDayAggregateTriggered: false,
  status: 'waiting_client',
  requiredCount: 1,
  uploadedCount: 0,
  pendingReviewCount: 0,
  waitingClientCount: 1,
  missingCount: 0,
  items: [
    {
      kind: 'lease_contract',
      requiredByCategories: ['office_rent_individual_landlord'],
      state: 'waiting_client',
      autoDetected: false,
      source: 'document_request_item',
      matchedFiles: [],
      legalRefId: 'vn/tt/96-2015-btc/art-4',
    },
  ],
  bankLineId: BANK_LINE_2,
  bankLineMatchKind: 'matched',
  documentRequest: {
    requestId: '0190a000-0000-7000-8000-000000000501',
    itemId: '0190a000-0000-7000-8000-000000000502',
    bankLineId: BANK_LINE_2,
    requestStatus: 'sent',
    itemStatus: 'pending',
    dueDate: '2025-09-05',
    receivedCount: 0,
    hasActiveLink: true,
  },
};

const COMPLETE_INVOICE: CitEvidenceInvoiceRowContract = {
  documentId: DOC_COMPLETE_ID,
  partyId: '0190a000-0000-7000-8000-000000000404',
  sellerName: 'Global Logistics Co.',
  sellerTaxCode: '0109998887',
  invoiceSeries: '1C25TGL',
  invoiceNumber: '0000999',
  invoiceDate: '2025-08-22',
  entryDate: '2025-08-22',
  dueDate: null,
  currency: 'USD',
  subtotal: '40000000',
  vatAmount: '0',
  total: '40000000',
  citExposure: '0',
  categories: ['import_goods'],
  legalRefIds: ['vn/tt/78-2014-btc/art-6'],
  sameDaySellerTotal: '40000000',
  sameDayAggregateTriggered: false,
  status: 'complete',
  requiredCount: 1,
  uploadedCount: 1,
  pendingReviewCount: 0,
  waitingClientCount: 0,
  missingCount: 0,
  items: [
    {
      kind: 'customs_declaration',
      requiredByCategories: ['import_goods'],
      state: 'uploaded',
      autoDetected: false,
      source: 'intake_item',
      matchedFiles: [
        { fileId: '0190a000-0000-7000-8000-000000000302', filename: 'TKHQ_0000999.pdf', source: 'intake_item' },
      ],
      legalRefId: 'vn/tt/78-2014-btc/art-6',
    },
  ],
  bankLineId: null,
  bankLineMatchKind: 'none',
  documentRequest: null,
};

const SAMPLE_CHECKLIST: CitEvidenceChecklistOut = {
  month: '2025-08',
  legalEntityId: ENTITY_ID,
  asOfDate: '2025-08-31',
  summary: {
    scannedDocumentCount: 15,
    flaggedInvoiceCount: 5,
    completeInvoiceCount: 1,
    pendingReviewInvoiceCount: 0,
    waitingClientInvoiceCount: 1,
    incompleteInvoiceCount: 3,
    totalRequiredItems: 10,
    uploadedItemCount: 3,
    receivedPendingReviewItemCount: 0,
    waitingClientItemCount: 1,
    missingItemCount: 6,
    byCategory: {
      non_cash_over_threshold: 3,
      fixed_asset_or_tool: 1,
      services_consulting_marketing: 2,
      office_rent_individual_landlord: 1,
      import_goods: 1,
      cross_period_accrual: 0,
    },
    totalCitExposureVnd: '12000000',
    citRate: '0.2',
    sourceTruncated: false,
  },
  invoices: [
    BANK_INCOMPLETE_INVOICE,
    CANDIDATE_BANK_INVOICE,
    NON_BANK_LEGACY_INVOICE,
    WAITING_INVOICE,
    COMPLETE_INVOICE,
  ],
  reminderDrafts: [
    {
      sellerKey: `doc:${DOC_NON_BANK_ID}`,
      partyId: null,
      sellerName: '',
      sellerTaxCode: null,
      invoiceCount: 1,
      missingItemCount: 2,
      documentIds: [DOC_NON_BANK_ID],
      draftVi: 'Kính gửi Quý đối tác,\nVui lòng bổ sung chứng từ cho hóa đơn 1C25TKT-0000456.',
    },
  ],
  reminderDraftVi: 'Kính gửi Quý đối tác,\nVui lòng bổ sung chứng từ cho hóa đơn 1C25TKT-0000456.',
  sourceTruncated: false,
};

function clickFakeNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
}

function collectNestedKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectNestedKeys(v as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

const domHarness = createScopedDomHarness();

beforeEach(() => {
  testState.cache.clear();
  testState.aiStatus = 'off';
  testState.drawerProps = null;
  testState.toasts = [];
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
});

describe('CIT Expense Evidence Panel pure helpers (#11095)', () => {
  it('enforces fail-closed RBAC matching finance.document_request.create', () => {
    expect(canCreateCitDocumentRequest('owner', false)).toBe(false);
    expect(canCreateCitDocumentRequest('admin', false)).toBe(false);
    expect(canCreateCitDocumentRequest('member', false)).toBe(false);
    expect(canCreateCitDocumentRequest('viewer', true)).toBe(false);
    expect(canCreateCitDocumentRequest(null, true)).toBe(false);
    expect(canCreateCitDocumentRequest(undefined, true)).toBe(false);
    expect(canCreateCitDocumentRequest('owner', true)).toBe(true);
    expect(canCreateCitDocumentRequest('admin', true)).toBe(true);
    expect(canCreateCitDocumentRequest('member', true)).toBe(true);
  });

  it('sanitizes missing or UUID seller labels and formats invoice refs safely', () => {
    expect(sanitizeSellerLabel('', 'Nhà cung cấp chưa rõ')).toBe('Nhà cung cấp chưa rõ');
    expect(sanitizeSellerLabel(RAW_SELLER_UUID, 'Nhà cung cấp chưa rõ')).toBe('Nhà cung cấp chưa rõ');
    expect(sanitizeSellerLabel(`party:${RAW_SELLER_UUID}`, 'Nhà cung cấp chưa rõ')).toBe('Nhà cung cấp chưa rõ');
    expect(sanitizeSellerLabel('  Công ty ABC  ', 'Nhà cung cấp chưa rõ')).toBe('Công ty ABC');
    expect(formatCitInvoiceRef({ invoiceSeries: '1C25TMA', invoiceNumber: '0000123' })).toBe('1C25TMA-0000123');
    expect(formatCitInvoiceRef({ invoiceSeries: '', invoiceNumber: RAW_SELLER_UUID })).toBe('#');
  });

  it('restricts 1-click bank requests to confirmed matches only, detects active requests, and avoids cross-supplier draft leakage', () => {
    expect(isConfirmedBankLinkedInvoice(BANK_INCOMPLETE_INVOICE)).toBe(true);
    expect(isConfirmedBankLinkedInvoice(CANDIDATE_BANK_INVOICE)).toBe(false);
    expect(isConfirmedBankLinkedInvoice(NON_BANK_LEGACY_INVOICE)).toBe(false);
    expect(isConfirmedBankLinkedInvoice(COMPLETE_INVOICE)).toBe(false);

    expect(hasActiveDocumentRequest(BANK_INCOMPLETE_INVOICE)).toBe(false);
    expect(hasActiveDocumentRequest(WAITING_INVOICE)).toBe(true);

    const d1 = computeCitEvidenceChecklistDigest(SAMPLE_CHECKLIST);
    const d2 = computeCitEvidenceChecklistDigest({
      ...SAMPLE_CHECKLIST,
      summary: { ...SAMPLE_CHECKLIST.summary, missingItemCount: 3 },
    });
    expect(d1).not.toBe(d2);

    const note = buildMissingEvidenceNote(
      BANK_INCOMPLETE_INVOICE,
      viMessages.citEvidence.itemKinds,
      'Thiếu chứng từ:',
    );
    expect(note).toContain('Hợp đồng mua bán / Đơn đặt hàng (PO)');
    expect(note).toContain('Biên bản nghiệm thu');
    expect(note).not.toContain('UNC');

    expect(findReminderDraftForInvoice(SAMPLE_CHECKLIST, DOC_NON_BANK_ID)).toContain('1C25TKT-0000456');
    // Unmatched documentId must return null so another supplier's combined draft can never leak.
    expect(findReminderDraftForInvoice(SAMPLE_CHECKLIST, DOC_BANK_ID)).toBeNull();
  });

  it('keeps 100% vi.ts / en.ts key parity for citEvidence namespace', () => {
    const viKeys = collectNestedKeys(viMessages.citEvidence as unknown as Record<string, unknown>);
    const enKeys = collectNestedKeys(enMessages.citEvidence as unknown as Record<string, unknown>);
    expect(viKeys).toEqual(enKeys);
  });
});

describe('CitExpenseEvidencePanel rendering & interactions (#11095)', () => {
  it('renders KPI StatStrip, filters, persistent live region, deterministic AI-off fallback (even with cached AI data), zero Hoi Ly, zero raw UUIDs, and 44px touch targets', () => {
    const digest = computeCitEvidenceChecklistDigest(SAMPLE_CHECKLIST);
    testState.aiStatus = 'off';
    testState.cache.setQueryData(['org', 'get'], { slug: 'demo', role: 'member' });
    testState.cache.setQueryData(['financeMonthEnd', 'citEvidenceChecklist'], SAMPLE_CHECKLIST);
    // Stale AI-used cache from earlier when AI was enabled MUST NOT be shown under Rule-based label when AI is off!
    testState.cache.setQueryData<CitEvidenceSummaryOut>(
      ['financeMonthEnd', 'citEvidenceSummary', digest],
      {
        ai: 'used',
        summary: 'STALE_AI_TEXT_MUST_NOT_LEAK_WHEN_AI_OFF',
        fallback: false,
      },
    );

    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.cache}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <CitExpenseEvidencePanel
            slug="demo"
            month="2025-08"
            legalEntityId={ENTITY_ID}
            ready={true}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="cit-evidence-panel"');
    expect(html).toContain('data-testid="cit-evidence-stat-strip"');
    expect(html).toContain('data-testid="cit-evidence-kpi-flagged"');
    expect(html).toContain('data-testid="cit-evidence-kpi-ratio"');
    expect(html).toContain('data-testid="cit-evidence-kpi-missing"');
    expect(html).toContain('data-testid="cit-evidence-kpi-exposure"');
    expect(html).toContain('12.000.000');
    expect(html).toContain('1 đủ / 4 chưa đủ');
    expect(html).toContain('Đủ chứng từ');
    expect(html).toContain('Đang chờ NCC');
    expect(html).toContain('Đã nhận, chờ khớp');
    expect(html).toContain('Thiếu chứng từ');

    // Persistent polite live region mounted even before any copy event
    expect(html).toContain('data-testid="cit-evidence-copy-feedback"');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');

    // Autonomous Ly summary banner in deterministic fallback mode; stale AI text suppressed; ZERO "Hỏi Ly" / "Ask Ly"
    expect(html).toContain('data-testid="cit-evidence-ly-summary"');
    expect(html).toContain('data-ai-mode="fallback"');
    expect(html).not.toContain('STALE_AI_TEXT_MUST_NOT_LEAK_WHEN_AI_OFF');
    expect(html).not.toMatch(/Hỏi\s+Ly|Hoi\s+Ly|Ask\s+Ly/i);

    // Zero raw UUIDs leaked in visible text (seller fallback rendered instead of party:<uuid>)
    expect(html).toContain('Nhà cung cấp chưa rõ');
    expect(html).not.toContain(RAW_SELLER_UUID);

    // Mobile wrapping & 44px touch targets
    expect(html).toContain('min-h-11');
    expect(html).toContain('h-auto');
    expect(html).toContain('whitespace-normal');
  });

  it('renders explicit sourceTruncated alert banner and clean zero-state cleanly', () => {
    const truncatedEmpty: CitEvidenceChecklistOut = {
      ...SAMPLE_CHECKLIST,
      summary: {
        ...SAMPLE_CHECKLIST.summary,
        scannedDocumentCount: 1000,
        flaggedInvoiceCount: 0,
        completeInvoiceCount: 0,
        pendingReviewInvoiceCount: 0,
        waitingClientInvoiceCount: 0,
        incompleteInvoiceCount: 0,
        totalRequiredItems: 0,
        uploadedItemCount: 0,
        receivedPendingReviewItemCount: 0,
        waitingClientItemCount: 0,
        missingItemCount: 0,
        totalCitExposureVnd: '0',
        sourceTruncated: true,
      },
      invoices: [],
      reminderDrafts: [],
      reminderDraftVi: null,
      sourceTruncated: true,
    };
    testState.cache.setQueryData(['org', 'get'], { slug: 'demo', role: 'owner' });
    testState.cache.setQueryData(['financeMonthEnd', 'citEvidenceChecklist'], truncatedEmpty);

    const htmlTruncated = renderToStaticMarkup(
      <QueryClientProvider client={testState.cache}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <CitExpenseEvidencePanel
            slug="demo"
            month="2025-08"
            legalEntityId={ENTITY_ID}
            ready={true}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(htmlTruncated).toContain('data-testid="cit-evidence-truncated-warning"');
    expect(htmlTruncated).toContain('Quét chưa đủ');
    expect(htmlTruncated).not.toContain('>Đủ chứng từ<');

    // Clean non-truncated zero-state
    const cleanEmpty: CitEvidenceChecklistOut = {
      ...truncatedEmpty,
      summary: { ...truncatedEmpty.summary, scannedDocumentCount: 8, sourceTruncated: false },
      sourceTruncated: false,
    };
    testState.cache.setQueryData(['financeMonthEnd', 'citEvidenceChecklist'], cleanEmpty);
    const htmlClean = renderToStaticMarkup(
      <QueryClientProvider client={testState.cache}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <CitExpenseEvidencePanel
            slug="demo"
            month="2025-08"
            legalEntityId={ENTITY_ID}
            ready={true}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(htmlClean).not.toContain('data-testid="cit-evidence-truncated-warning"');
    expect(htmlClean).toContain('Không có hóa đơn nào cần bổ sung chứng từ TNDN');
  });

  it('supports interactive filtering, conditional aria-controls, bitemporal LegalArticleDrawer trigger, real bank-line Wave 6A drawer prefill, candidate-match guard, non-bank reminder copy, and state reset on month change', async () => {
    const body = domHarness.installScopedDom();
    const copiedTexts: string[] = [];
    const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        clipboard: {
          writeText: async (text: string) => {
            copiedTexts.push(text);
          },
        },
      },
      configurable: true,
      writable: true,
    });
    try {
      const openedCitations: Array<{ key: string; id: string; asOfDate: string }> = [];
      const digest = computeCitEvidenceChecklistDigest(SAMPLE_CHECKLIST);
      testState.aiStatus = 'ready';
      testState.cache.setQueryData(['org', 'get'], { slug: 'demo', role: 'member' });
      testState.cache.setQueryData(['financeMonthEnd', 'citEvidenceChecklist'], SAMPLE_CHECKLIST);
      testState.cache.setQueryData<BankLineVoucher>(['bank', 'lineVoucher'], REAL_BANK_LINE_VOUCHER);
      testState.cache.setQueryData<CitEvidenceSummaryOut>(
        ['financeMonthEnd', 'citEvidenceSummary', digest],
        {
          ai: 'used',
          summary: 'Ưu tiên bổ sung 6 mục chứng từ thiếu cho 3 hóa đơn chưa đủ hồ sơ.',
          fallback: false,
        },
      );

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      const renderPanel = (monthValue: string) => (
        <QueryClientProvider client={testState.cache}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <CitExpenseEvidencePanel
              slug="demo"
              month={monthValue}
              legalEntityId={ENTITY_ID}
              ready={true}
              drawerId="shared-risk-legal-drawer"
              onOpenCitation={(key: string, resolved: ResolvedLegalCitation, asOfDate: string) => {
                openedCitations.push({ key, id: resolved.citation.id, asOfDate });
              }}
            />
          </IntlProvider>
        </QueryClientProvider>
      );

      await act(async () => {
        root.render(renderPanel('2025-08'));
      });

      // AI-used mode renders with proposal attribution
      expect(body.querySelector('[data-testid="cit-evidence-ly-summary"]')?.getAttribute('data-ai-mode')).toBe('ai');
      expect(body.querySelector('[data-testid="cit-evidence-ly-summary-text"]')?.textContent).toContain('Ưu tiên bổ sung');

      // Conditional aria-controls: absent while collapsed, present and matching details id when expanded
      const bankToggle = body.querySelector(`[data-testid="cit-evidence-toggle-${DOC_BANK_ID}"]`);
      expect(bankToggle?.getAttribute('aria-expanded')).toBe('false');
      expect(bankToggle?.getAttribute('aria-controls')).toBeNull();

      await act(async () => {
        clickFakeNode(bankToggle);
      });
      expect(bankToggle?.getAttribute('aria-expanded')).toBe('true');
      const controlsId = bankToggle?.getAttribute('aria-controls');
      expect(controlsId).toBeTruthy();
      expect(body.querySelector(`[id="${controlsId}"]`)).not.toBeNull();

      // Clicking legal citation badge on post-2025-07-01 invoice opens shared drawer as of invoiceDate (2025-08-15)
      const postBadge = body.querySelector(
        `[data-testid="cit-evidence-legal-badge-${DOC_BANK_ID}-non_cash_payment"]`,
      );
      await act(async () => {
        clickFakeNode(postBadge);
      });
      expect(openedCitations.at(-1)).toEqual({
        key: `cit-evidence:${DOC_BANK_ID}:non_cash_payment`,
        id: 'vn/nd/181-2025-nd-cp/art-26',
        asOfDate: '2025-08-15',
      });

      // Clicking 1-click "Yêu cầu chứng từ" opens Wave 6A DocumentRequestDrawer prefilled with the REAL bank statement line
      const requestBtn = body.querySelector(`[data-testid="cit-evidence-request-docs-${DOC_BANK_ID}"]`);
      expect(requestBtn?.getAttribute('aria-expanded')).toBe('false');
      expect(requestBtn?.getAttribute('aria-controls')).toBeNull();
      await act(async () => {
        clickFakeNode(requestBtn);
      });
      const drawer = body.querySelector('[data-testid="mock-document-request-drawer"]');
      expect(drawer).not.toBeNull();
      expect(requestBtn?.getAttribute('aria-expanded')).toBe('true');
      expect(requestBtn?.getAttribute('aria-controls')).toBeTruthy();
      expect(requestBtn?.getAttribute('aria-controls')).toBe(testState.drawerProps?.drawerId);
      expect(drawer?.getAttribute('id')).toBe(testState.drawerProps?.drawerId);
      expect(testState.drawerProps?.finalFocus?.current).toBe(requestBtn);
      expect(drawer?.getAttribute('data-bank-line-id')).toBe(BANK_LINE_1);
      expect(drawer?.getAttribute('data-bank-line-date')).toBe('2025-08-22');
      expect(drawer?.getAttribute('data-bank-line-amount')).toBe('-11000000');
      expect(drawer?.getAttribute('data-bank-line-desc')).toBe('FT25234 TT HD 0000123 MINH ANH');
      expect(drawer?.getAttribute('data-recipient')).toBe('Công ty TNHH Minh Anh');
      expect(drawer?.getAttribute('data-note')).toContain('1C25TMA-0000123');
      expect(drawer?.getAttribute('data-note')).toContain('Hợp đồng mua bán / Đơn đặt hàng (PO)');

      // Closing the drawer keeps DocumentRequestDrawer mounted across open={false} with finalFocus wired
      await act(async () => {
        clickFakeNode(body.querySelector('[data-testid="mock-drawer-close"]'));
      });
      expect(body.querySelector('[data-testid="mock-document-request-drawer"]')).toBeNull();
      expect(testState.drawerProps?.open).toBe(false);
      expect(testState.drawerProps?.finalFocus?.current).toBe(requestBtn);
      expect(requestBtn?.getAttribute('aria-expanded')).toBe('false');
      expect(requestBtn?.getAttribute('aria-controls')).toBeNull();

      // Unconfirmed candidate bank-line invoice MUST NOT offer direct 1-click document-request creation; shows confirm bank match link instead
      await act(async () => {
        clickFakeNode(body.querySelector(`[data-testid="cit-evidence-toggle-${DOC_CANDIDATE_ID}"]`));
      });
      expect(body.querySelector(`[data-testid="cit-evidence-request-docs-${DOC_CANDIDATE_ID}"]`)).toBeNull();
      const confirmBankLink = body.querySelector(
        `[data-testid="cit-evidence-confirm-bank-match-${DOC_CANDIDATE_ID}"]`,
      );
      expect(confirmBankLink?.getAttribute('href')).toBe('/demo/bank?month=2025-08');

      // Expand pre-2025-07-01 non-bank invoice: bitemporal 20M rule asOfDate + Zalo/Email copy + Intake upload link
      const nonBankToggle = body.querySelector(`[data-testid="cit-evidence-toggle-${DOC_NON_BANK_ID}"]`);
      await act(async () => {
        clickFakeNode(nonBankToggle);
      });
      const legacyBadge = body.querySelector(
        `[data-testid="cit-evidence-legal-badge-${DOC_NON_BANK_ID}-non_cash_payment"]`,
      );
      await act(async () => {
        clickFakeNode(legacyBadge);
      });
      expect(openedCitations.at(-1)).toEqual({
        key: `cit-evidence:${DOC_NON_BANK_ID}:non_cash_payment`,
        id: 'vn/tt/219-2013-btc/art-15',
        asOfDate: '2025-06-10',
      });

      const copyBtn = body.querySelector(`[data-testid="cit-evidence-copy-reminder-${DOC_NON_BANK_ID}"]`);
      await act(async () => {
        clickFakeNode(copyBtn);
      });
      expect(copiedTexts).toEqual([SAMPLE_CHECKLIST.reminderDraftVi]);
      expect(body.querySelector('[data-testid="cit-evidence-copy-feedback"]')?.textContent).toContain('Đã sao chép');
      const intakeLink = body.querySelector(`[data-testid="cit-evidence-link-intake-${DOC_NON_BANK_ID}"]`);
      expect(intakeLink?.getAttribute('href')).toBe('/demo/intake');

      // Status filter narrows list; category filter with 0 items shows filtered empty
      await act(async () => {
        clickFakeNode(body.querySelector('[data-testid="cit-evidence-filter-status-complete"]'));
      });
      expect(body.querySelector(`[data-testid="cit-evidence-invoice-${DOC_COMPLETE_ID}"]`)).not.toBeNull();
      expect(body.querySelector(`[data-testid="cit-evidence-invoice-${DOC_BANK_ID}"]`)).toBeNull();

      await act(async () => {
        clickFakeNode(body.querySelector('[data-testid="cit-evidence-filter-category-cross_period_accrual"]'));
      });
      expect(body.querySelector('[data-testid="cit-evidence-filtered-empty"]')).not.toBeNull();

      // Changing month resets filters, expanded rows, and open drawer cleanly
      await act(async () => {
        root.render(renderPanel('2025-09'));
      });
      expect(body.querySelector('[data-testid="mock-document-request-drawer"]')).toBeNull();
      expect(body.querySelector('[data-testid="cit-evidence-filtered-empty"]')).toBeNull();
      expect(
        body.querySelector(`[data-testid="cit-evidence-toggle-${DOC_BANK_ID}"]`)?.getAttribute('aria-expanded'),
      ).toBe('false');
    } finally {
      if (originalNavigatorDescriptor) {
        Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    }
  });

  it('hides interactive document-request button for viewer and while org role is still loading (fail-closed RBAC)', async () => {
    const body = domHarness.installScopedDom();
    testState.cache.setQueryData(['financeMonthEnd', 'citEvidenceChecklist'], SAMPLE_CHECKLIST);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const mountTree = () => (
      <QueryClientProvider client={testState.cache}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <CitExpenseEvidencePanel
            slug="demo"
            month="2025-08"
            legalEntityId={ENTITY_ID}
            ready={true}
          />
        </IntlProvider>
      </QueryClientProvider>
    );

    // 1. Org not loaded yet -> fail-closed: even a cached checklist is not shown (#12881)
    await act(async () => {
      root.render(mountTree());
    });
    expect(body.querySelector('[data-testid="cit-evidence-loading"]')).not.toBeNull();
    expect(body.querySelector(`[data-testid="cit-evidence-toggle-${DOC_BANK_ID}"]`)).toBeNull();

    // 2. Org loaded with role === 'viewer' -> fail-closed + read-only hint
    await act(async () => {
      testState.cache.setQueryData(['org', 'get'], { slug: 'demo', role: 'viewer' });
      root.render(mountTree());
    });
    await act(async () => {
      clickFakeNode(body.querySelector(`[data-testid="cit-evidence-toggle-${DOC_BANK_ID}"]`));
    });
    expect(body.querySelector(`[data-testid="cit-evidence-request-docs-${DOC_BANK_ID}"]`)).toBeNull();
    expect(body.querySelector(`[data-testid="cit-evidence-viewer-readonly-${DOC_BANK_ID}"]`)).not.toBeNull();
  });

  it('does not lock out retry while bankLineQuery is refetching after a transient error, and clears once idle error persists (#11233)', async () => {
    const body = domHarness.installScopedDom();
    testState.cache.setQueryData(['org', 'get'], { slug: 'demo', role: 'member' });
    testState.cache.setQueryData(['financeMonthEnd', 'citEvidenceChecklist'], SAMPLE_CHECKLIST);

    // Seed an errored bank-line query currently refetching (isError=true, isFetching=true)
    const bankQuery = testState.cache.getQueryCache().build(testState.cache, {
      queryKey: ['bank', 'lineVoucher'],
      queryFn: () => new Promise(() => undefined),
    });
    bankQuery.setState({
      ...bankQuery.state,
      status: 'error',
      fetchStatus: 'fetching',
      error: new Error('Temporary network error'),
      errorUpdateCount: 1,
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const mountTree = () => (
      <QueryClientProvider client={testState.cache}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <CitExpenseEvidencePanel
            slug="demo"
            month="2025-08"
            legalEntityId={ENTITY_ID}
            ready={true}
          />
        </IntlProvider>
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(mountTree());
    });
    await act(async () => {
      clickFakeNode(body.querySelector(`[data-testid="cit-evidence-toggle-${DOC_BANK_ID}"]`));
    });
    const requestBtn = body.querySelector(`[data-testid="cit-evidence-request-docs-${DOC_BANK_ID}"]`);
    await act(async () => {
      clickFakeNode(requestBtn);
    });

    // While retry fetch is in flight: NO error toast and button shows loading state (disabled)
    expect(testState.toasts).toHaveLength(0);
    expect(requestBtn?.hasAttribute('disabled')).toBe(true);

    // Retry resolves -> drawer opens cleanly without lockout
    await act(async () => {
      testState.cache.setQueryData<BankLineVoucher>(['bank', 'lineVoucher'], REAL_BANK_LINE_VOUCHER);
      root.render(mountTree());
    });
    expect(testState.toasts).toHaveLength(0);
    expect(body.querySelector('[data-testid="mock-document-request-drawer"]')).not.toBeNull();

    // Now test idle error (isError=true, isFetching=false): toast fires and drawer closes
    await act(async () => {
      bankQuery.setState({
        ...bankQuery.state,
        status: 'error',
        fetchStatus: 'idle',
        data: undefined,
        error: new Error('Permanent bank-line failure'),
        errorUpdateCount: 2,
      });
      root.render(mountTree());
    });
    expect(testState.toasts).toHaveLength(1);
    expect(testState.toasts[0]?.tone).toBe('error');
    expect(body.querySelector('[data-testid="mock-document-request-drawer"]')).toBeNull();
  });

  it('keeps citEvidenceSummary gated off when AI status is unknown (only ai.status === ready) (#11233)', () => {
    testState.aiStatus = 'unknown';
    const digest = computeCitEvidenceChecklistDigest(SAMPLE_CHECKLIST);
    testState.cache.setQueryData(['org', 'get'], { slug: 'demo', role: 'owner' });
    testState.cache.setQueryData(['financeMonthEnd', 'citEvidenceChecklist'], SAMPLE_CHECKLIST);
    testState.cache.setQueryData<CitEvidenceSummaryOut>(
      ['financeMonthEnd', 'citEvidenceSummary', digest],
      {
        ai: 'used',
        summary: 'STALE_AI_SHOULD_NOT_SHOW_WHILE_UNKNOWN',
        fallback: false,
      },
    );

    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.cache}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <CitExpenseEvidencePanel slug="demo" month="2025-08" legalEntityId={ENTITY_ID} ready={true} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-ai-mode="fallback"');
    expect(html).not.toContain('STALE_AI_SHOULD_NOT_SHOW_WHILE_UNKNOWN');
  });
});
