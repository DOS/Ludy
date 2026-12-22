// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36A Slice 2 (#11107): Unit & SSR UI tests for:
//   - lib/project-work-orders.ts pure helpers (hash-only token extraction, Decimal PIT threshold,
//     amount diff comparison, VAT preview, file validation, safe https:// URL validation,
//     public fetch header-only token transport with credentials: 'omit' & no-referrer)
//   - ProjectWorkOrdersCard KPIs, list rendering, status/PIT/AP badges
//   - ProjectWorkOrderFormDialog strict lazy-mount & Finance-OFF zero-query guards, edit vendor lock,
//     Slice 3 scopeActionSlot hook
//   - ProjectWorkOrderReviewDrawer submission rounds, tainted badge, safe https:// links only,
//     diff confirmation checkbox, Circular 111/2013 PIT reminder, Finance OFF fallback,
//     Slice 3 auditPanelSlot hook
//   - ProjectExpensesCard work-order read-only lock badge & hidden edit/delete actions
//   - PublicWorkOrderView states (invalid, rateLimited, revision banner, form, submitted)
//     and safe markdown rendering (no raw HTML execution)
//   - VI/EN i18n parity, zero em dashes, zero forbidden coworker/assistant terms.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  PROJECT_EXPENSE_LIST_LIMIT,
  WORK_ORDER_TOKEN_HEADER,
  type ProjectExpense,
  type ProjectExpenseListResult,
  type ProjectExpenseLiveFinanceStatusResult,
  type ProjectMarginSummary,
  type ProjectWorkOrderDetail,
  type ProjectWorkOrderGetResult,
  type ProjectWorkOrderItem,
  type ProjectWorkOrderListResult,
  type ProjectWorkOrderPublicViewResult,
  type ProjectWorkOrderSubmissionItem,
} from '@ludy/kernel-contract';
import { TooltipProvider } from '@ludy/ui/components/tooltip';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  WORK_ORDER_PAGE_PATH,
  computeWorkOrderVatPreview,
  deletePublicWorkOrderAttachment,
  formatWorkOrderFileSize,
  formatWorkOrderInputAmount,
  isPitReminderRequired,
  isValidWorkOrderAmountInput,
  loadPublicWorkOrderView,
  safeWorkOrderDeliverableUrl,
  submitPublicWorkOrder,
  uploadPublicWorkOrderAttachment,
  validateWorkOrderAttachmentFile,
  workOrderAmountsDiffer,
  workOrderShareUrl,
  workOrderTokenOfHash,
} from '../src/lib/project-work-orders.ts';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
const queryOptionsLog = vi.hoisted(() => ({ paths: [] as string[] }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    hash,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    hash?: string;
    children?: ReactNode;
    [key: string]: unknown;
  }) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, v);
      }
    }
    if (hash) href = `${href}#${hash}`;
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'demo-org' }),
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({
    children,
    closeLabel: _closeLabel,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    [key: string]: unknown;
  }) => (
    <div role="dialog" {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  DialogTitle: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <h2 {...rest}>{children}</h2>
  ),
  DialogDescription: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <p {...rest}>{children}</p>
  ),
  DialogFooter: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  DialogClose: ({
    children,
    onClick,
    render: _render,
    ...rest
  }: {
    children?: ReactNode;
    onClick?: () => void;
    render?: unknown;
    [key: string]: unknown;
  }) => (
    <button type="button" onClick={onClick} {...rest}>
      {children}
    </button>
  ),
  DialogTrigger: ({
    children,
    render: _render,
    ...rest
  }: {
    children?: ReactNode;
    render?: unknown;
    [key: string]: unknown;
  }) => <span {...rest}>{children}</span>,
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
  SheetContent: ({
    children,
    closeLabel: _closeLabel,
    side: _side,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    side?: string;
    [key: string]: unknown;
  }) => (
    <div role="dialog" {...rest}>
      {children}
    </div>
  ),
  SheetHeader: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  SheetTitle: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <h2 {...rest}>{children}</h2>
  ),
  SheetDescription: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <p {...rest}>{children}</p>
  ),
  SheetBody: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  SheetFooter: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            queryOptionsLog.paths.push(path.join('.'));
            return {
              queryKey: [...path, args?.input ?? {}],
              queryFn: () => Promise.resolve({}),
            };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: queryClientState.current,
    errorMessage: String,
    getCurrentOrg: () => 'demo-org',
    apiFetch: vi.fn(),
  };
});

const { orpc } = await import('../src/lib/api.ts');
const { ProjectWorkOrdersCard } = await import(
  '../src/components/projects/project-work-orders-card.tsx'
);
const {
  ProjectWorkOrderFormDialog,
  initialWorkOrderFormDraft,
  validateWorkOrderFormDraft,
} = await import('../src/components/projects/project-work-order-form-dialog.tsx');
const { ProjectWorkOrderReviewDrawer } = await import(
  '../src/components/projects/project-work-order-review-drawer.tsx'
);
const { ProjectExpensesCard } = await import(
  '../src/components/projects/project-expenses-card.tsx'
);
const { PublicWorkOrderView } = await import('../src/routes/public-work-order.tsx');

const PROJECT_ID = '01900000-0000-7000-8000-000000000501';
const ORDER_ID = '01900000-0000-7000-8000-000000000601';
const ORDER_ID_2 = '01900000-0000-7000-8000-000000000602';
const EXPENSE_ID = '01900000-0000-7000-8000-000000000701';
const PROPOSAL_ID = '01900000-0000-7000-8000-000000000801';
const SUBMISSION_ID = '01900000-0000-7000-8000-000000000901';
const ATTACHMENT_ID = '01900000-0000-7000-8000-000000000951';
const VALID_TOKEN = 'A'.repeat(43);

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      <TooltipProvider>{node}</TooltipProvider>
    </IntlProvider>
  </QueryClientProvider>
);

const sampleMargin: ProjectMarginSummary = {
  currency: 'VND',
  defaultHourlyCostRate: null,
  budgetAmount: '20000000.0000',
  laborMinutesTotal: 0,
  laborHoursTotal: '0.00',
  laborCostAmount: '0.0000',
  expenseTotalAmount: '3000000.0000',
  billableExpenseAmount: '0.0000',
  unbilledExpenseAmount: '0.0000',
  expenseCount: 1,
  totalActualCostAmount: '3000000.0000',
  grossMarginAmount: '17000000.0000',
  grossMarginPct: '85.00',
  costBurnPct: '15.00',
  costAlertTier: 'none',
  marginStatus: 'healthy',
  weeklyBurnRateAmount: '0.0000',
  estimatedRunwayWeeks: null,
  hasCostData: true,
};

function makeWorkOrderItem(overrides: Partial<ProjectWorkOrderItem> = {}): ProjectWorkOrderItem {
  return {
    id: ORDER_ID,
    projectId: PROJECT_ID,
    taskId: null,
    milestoneId: null,
    budgetLineId: null,
    vendorKind: 'person',
    vendorPartyId: null,
    vendorName: 'Nguyen Minh Anh',
    vendorContact: 'minhanh@example.com',
    vendorTaxCode: '079099001234',
    title: 'Landing page UI design',
    scopeMd: '## Deliverables\n- Desktop and mobile Figma files\n- Exported SVG icons',
    agreedAmount: '3000000.0000',
    currency: 'VND',
    vatRate: 'KCT',
    dueOn: '2026-12-30',
    status: 'submitted',
    acceptedAmount: null,
    acceptedVatAmount: null,
    acceptedAt: null,
    acceptedBy: null,
    expenseId: null,
    financeProposalId: null,
    payableStatus: 'none',
    pitReminderRequired: true,
    hasActiveLink: true,
    linkExpiresAt: '2027-01-20T00:00:00.000Z',
    linkRevokedAt: null,
    latestRoundNo: 1,
    latestClaimedAmount: '3500000.0000',
    createdBy: null,
    createdAt: '2026-12-10T02:00:00.000Z',
    updatedAt: '2026-12-15T04:00:00.000Z',
    ...overrides,
  };
}

function makeSubmission(
  overrides: Partial<ProjectWorkOrderSubmissionItem> = {},
): ProjectWorkOrderSubmissionItem {
  return {
    id: SUBMISSION_ID,
    workOrderId: ORDER_ID,
    roundNo: 1,
    submitterName: 'Nguyen Minh Anh',
    claimedAmount: '3500000.0000',
    invoiceRef: 'DNTT-2026-01',
    deliveryNote: 'Uploaded final Figma link and PDF specification.',
    deliverableLinks: [
      { url: 'https://figma.com/file/work-order-demo', label: 'Figma master file' },
      { url: 'javascript:alert(1)', label: 'Bad script link' },
    ],
    bankInfo: {
      bankName: 'Vietcombank',
      accountNumber: '0011001234567',
      accountHolder: 'NGUYEN MINH ANH',
      branch: 'Ho Chi Minh City',
    },
    tainted: true,
    decision: 'pending',
    decisionNote: null,
    decidedAt: null,
    decidedBy: null,
    createdAt: '2026-12-15T04:00:00.000Z',
    attachments: [
      {
        id: ATTACHMENT_ID,
        workOrderId: ORDER_ID,
        submissionId: SUBMISSION_ID,
        filename: 'deliverable-spec.pdf',
        contentType: 'application/pdf',
        sizeBytes: 124_500,
        sha256: 'a'.repeat(64),
        tainted: true,
        createdAt: '2026-12-15T03:55:00.000Z',
      },
    ],
    ...overrides,
  };
}

function makeWorkOrderDetail(
  overrides: Partial<ProjectWorkOrderDetail> = {},
): ProjectWorkOrderDetail {
  return {
    ...makeWorkOrderItem(),
    submissions: [makeSubmission()],
    unattachedAttachments: [],
    financeProposalLive: null,
    financeEnabled: true,
    ...overrides,
  };
}

function makePublicView(
  overrides: Partial<ProjectWorkOrderPublicViewResult> = {},
): ProjectWorkOrderPublicViewResult {
  return {
    orgName: 'Ludy Studio',
    projectName: 'Website Redesign',
    workOrder: {
      id: ORDER_ID,
      vendorKind: 'person',
      vendorName: 'Nguyen Minh Anh',
      title: 'Landing page UI design',
      scopeMd: '## Scope\n- Clean layout\n<script>window.__xss=1</script>',
      agreedAmount: '3000000.0000',
      currency: 'VND',
      vatRate: 'KCT',
      dueOn: '2026-12-30',
      status: 'sent',
      linkExpiresAt: '2027-01-20T00:00:00.000Z',
      canSubmit: true,
    },
    submissions: [],
    attachments: [],
    ...overrides,
  };
}

function makeExpense(overrides: Partial<ProjectExpense> = {}): ProjectExpense {
  return {
    id: EXPENSE_ID,
    projectId: PROJECT_ID,
    budgetLineId: null,
    category: 'contractor',
    title: 'Landing page UI design',
    vendorName: 'Nguyen Minh Anh',
    incurredOn: '2026-12-15',
    amount: '3000000.0000',
    currency: 'VND',
    billable: false,
    billedAt: null,
    invoiceRef: null,
    voucherHandoffStatus: 'none',
    financeVoucherProposalId: null,
    financeInvoiceDraftId: null,
    note: null,
    createdBy: null,
    createdByDisplayName: null,
    canManage: true,
    createdAt: '2026-12-15T04:00:00.000Z',
    updatedAt: '2026-12-15T04:00:00.000Z',
    ...overrides,
  };
}

function collectLeafStrings(obj: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof obj !== 'object' || obj === null) return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out[key] = v;
    } else if (typeof v === 'object' && v !== null) {
      Object.assign(out, collectLeafStrings(v, key));
    }
  }
  return out;
}

describe('Wave 36A Slice 2 UI: External Work Orders & Zero-Login Magic Link (#11107)', () => {
  beforeEach(() => {
    queryClientState.current.clear();
    queryOptionsLog.paths = [];
  });

  it('parses hash-only magic-link tokens and enforces exact Decimal PIT and VAT helpers', () => {
    expect(WORK_ORDER_PAGE_PATH).toBe('/-/work-order');
    expect(workOrderShareUrl('https://app.ludy.vn', `/-/work-order#${VALID_TOKEN}`)).toBe(
      `https://app.ludy.vn/-/work-order#${VALID_TOKEN}`,
    );
    expect(
      workOrderShareUrl('https://app.ludy.vn', `https://other.example/-/work-order#${VALID_TOKEN}`),
    ).toBe(`https://other.example/-/work-order#${VALID_TOKEN}`);

    expect(workOrderTokenOfHash(`#${VALID_TOKEN}`)).toBe(VALID_TOKEN);
    expect(workOrderTokenOfHash('')).toBeNull();
    expect(workOrderTokenOfHash('#')).toBeNull();
    expect(workOrderTokenOfHash('#short')).toBeNull();

    expect(formatWorkOrderInputAmount('3000000.0000')).toBe('3000000');
    expect(formatWorkOrderInputAmount('100.5000')).toBe('100.5');
    expect(formatWorkOrderInputAmount(null)).toBe('');

    expect(isValidWorkOrderAmountInput('3000000')).toBe(true);
    expect(isValidWorkOrderAmountInput('3000000.25')).toBe(true);
    expect(isValidWorkOrderAmountInput('0')).toBe(false);
    expect(isValidWorkOrderAmountInput('-100')).toBe(false);
    expect(isValidWorkOrderAmountInput('abc')).toBe(false);

    expect(workOrderAmountsDiffer('3000000', '3000000.0000')).toBe(false);
    expect(workOrderAmountsDiffer('3000000', '3500000.0000')).toBe(true);

    // Circular 111/2013 exact 2,000,000 VND threshold for individuals only
    expect(isPitReminderRequired('person', 'VND', '1999999.9999')).toBe(false);
    expect(isPitReminderRequired('person', 'VND', '2000000')).toBe(true);
    expect(isPitReminderRequired('person', 'VND', '3000000.0000')).toBe(true);
    expect(isPitReminderRequired('company', 'VND', '10000000')).toBe(false);
    expect(isPitReminderRequired('person', 'USD', '5000000')).toBe(false);

    // Exact Decimal VAT preview with deductible vs non-deductible expense impact
    expect(computeWorkOrderVatPreview('3000000', 'VND', '10%', true)).toEqual({
      ok: true,
      net: '3000000',
      vat: '300000',
      gross: '3300000',
      expenseAmount: '3000000',
    });
    expect(computeWorkOrderVatPreview('3000000', 'VND', '10%', false)).toEqual({
      ok: true,
      net: '3000000',
      vat: '300000',
      gross: '3300000',
      expenseAmount: '3300000',
    });
    expect(computeWorkOrderVatPreview('100.55', 'USD', '8%', false)).toEqual({
      ok: true,
      net: '100.5500',
      vat: '8.04',
      gross: '108.5900',
      expenseAmount: '108.5900',
    });
    expect(computeWorkOrderVatPreview('0', 'VND', 'KCT', true)).toEqual({ ok: false });

    // Attachment validation & safe URL checks
    expect(
      validateWorkOrderAttachmentFile({ name: 'empty.pdf', size: 0, type: 'application/pdf' }),
    ).toBe('empty');
    expect(
      validateWorkOrderAttachmentFile({
        name: 'big.pdf',
        size: 10 * 1024 * 1024 + 1,
        type: 'application/pdf',
      }),
    ).toBe('tooLarge');
    expect(
      validateWorkOrderAttachmentFile({ name: 'page.html', size: 1024, type: 'text/html' }),
    ).toBe('unsupportedType');
    expect(
      validateWorkOrderAttachmentFile({ name: 'ok.pdf', size: 1024, type: 'application/pdf' }),
    ).toBeNull();
    expect(formatWorkOrderFileSize(512)).toBe('512 B');
    expect(formatWorkOrderFileSize(2048)).toBe('2.0 KB');
    expect(formatWorkOrderFileSize(2 * 1024 * 1024)).toBe('2.00 MB');

    expect(safeWorkOrderDeliverableUrl('https://figma.com/file/demo')).toBe(
      'https://figma.com/file/demo',
    );
    expect(safeWorkOrderDeliverableUrl('http://insecure.example')).toBeNull();
    expect(safeWorkOrderDeliverableUrl('javascript:alert(1)')).toBeNull();
    expect(safeWorkOrderDeliverableUrl('data:text/html,hi')).toBeNull();
  });

  it('transports public magic-link tokens strictly in the x-work-order-token header with credentials omitted', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).not.toContain(VALID_TOKEN);
      expect(url).not.toContain('?');
      expect(init?.referrerPolicy).toBe('no-referrer');
      expect(init?.credentials).toBe('omit');
      const headers = new Headers(init?.headers);
      expect(headers.get(WORK_ORDER_TOKEN_HEADER)).toBe(VALID_TOKEN);
      if (url.endsWith('/api/projects/work-order/view')) {
        return new Response(JSON.stringify(makePublicView()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/projects/work-order/attachment')) {
        return new Response(
          JSON.stringify({
            attachment: {
              id: ATTACHMENT_ID,
              workOrderId: ORDER_ID,
              submissionId: null,
              filename: 'sample.pdf',
              contentType: 'application/pdf',
              sizeBytes: 12,
              createdAt: '2026-12-15T04:00:00.000Z',
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith(`/api/projects/work-order/attachments/${ATTACHMENT_ID}`)) {
        expect(init?.method).toBe('DELETE');
        return new Response(JSON.stringify({ ok: true, id: ATTACHMENT_ID }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          workOrderId: ORDER_ID,
          workOrderStatus: 'submitted',
          submission: {
            id: SUBMISSION_ID,
            roundNo: 1,
            submitterName: 'Nguyen Minh Anh',
            claimedAmount: '3000000.0000',
            invoiceRef: null,
            deliveryNote: null,
            deliverableLinks: [],
            hasBankInfo: false,
            decision: 'pending',
            createdAt: '2026-12-15T04:00:00.000Z',
          },
          linkedAttachmentIds: [],
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    });

    const viewRes = await loadPublicWorkOrderView(VALID_TOKEN, fetchMock as unknown as typeof fetch);
    expect(viewRes.kind).toBe('ok');

    const file = new File(['%PDF-1.4'], 'sample.pdf', { type: 'application/pdf' });
    const uploadRes = await uploadPublicWorkOrderAttachment(
      VALID_TOKEN,
      file,
      fetchMock as unknown as typeof fetch,
    );
    expect(uploadRes.kind).toBe('ok');

    const deleteRes = await deletePublicWorkOrderAttachment(
      VALID_TOKEN,
      ATTACHMENT_ID,
      fetchMock as unknown as typeof fetch,
    );
    expect(deleteRes).toEqual({ kind: 'ok', id: ATTACHMENT_ID });

    const submitRes = await submitPublicWorkOrder(
      VALID_TOKEN,
      { claimedAmount: '3000000', deliverableLinks: [], attachmentIds: [] },
      fetchMock as unknown as typeof fetch,
    );
    expect(submitRes.kind).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Client guards & 404 distinction (notFound vs invalidLink) + 409/429 handling on pending attachment delete
    const noFetch = vi.fn();
    expect(
      await deletePublicWorkOrderAttachment('short', ATTACHMENT_ID, noFetch as unknown as typeof fetch),
    ).toEqual({ kind: 'invalidLink' });
    expect(
      await deletePublicWorkOrderAttachment(VALID_TOKEN, 'not-a-uuid', noFetch as unknown as typeof fetch),
    ).toEqual({ kind: 'notFound' });
    expect(noFetch).not.toHaveBeenCalled();

    const makeDeleteStatusFetch = (status: number, body: Record<string, unknown>) =>
      vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

    expect(
      await deletePublicWorkOrderAttachment(
        VALID_TOKEN,
        ATTACHMENT_ID,
        makeDeleteStatusFetch(404, { code: 'PROJECT_WORK_ORDER_ATTACHMENT_NOT_FOUND' }) as unknown as typeof fetch,
      ),
    ).toEqual({ kind: 'notFound' });
    expect(
      await deletePublicWorkOrderAttachment(
        VALID_TOKEN,
        ATTACHMENT_ID,
        makeDeleteStatusFetch(404, { code: 'WORK_ORDER_LINK_INVALID' }) as unknown as typeof fetch,
      ),
    ).toEqual({ kind: 'invalidLink' });
    expect(
      await deletePublicWorkOrderAttachment(
        VALID_TOKEN,
        ATTACHMENT_ID,
        makeDeleteStatusFetch(409, { code: 'WORK_ORDER_ATTACHMENT_INVALID', message: 'Locked' }) as unknown as typeof fetch,
      ),
    ).toEqual({ kind: 'conflict', code: 'WORK_ORDER_ATTACHMENT_INVALID', message: 'Locked' });
    expect(
      await deletePublicWorkOrderAttachment(
        VALID_TOKEN,
        ATTACHMENT_ID,
        makeDeleteStatusFetch(429, { code: 'RATE_LIMITED' }) as unknown as typeof fetch,
      ),
    ).toEqual({ kind: 'rateLimited' });
  });

  it('validates work order form drafts and enforces lazy mount + Finance-OFF zero-query guards', () => {
    const emptyDraft = initialWorkOrderFormDraft(null);
    expect(validateWorkOrderFormDraft(emptyDraft, false)).toBe('vendorNameRequiredError');
    expect(validateWorkOrderFormDraft({ ...emptyDraft, vendorName: 'Anh' }, false)).toBe(
      'titleRequiredError',
    );
    expect(
      validateWorkOrderFormDraft(
        { ...emptyDraft, vendorName: 'Anh', title: 'Design', agreedAmount: '0' },
        false,
      ),
    ).toBe('amountInvalidError');
    expect(
      validateWorkOrderFormDraft(
        {
          ...emptyDraft,
          vendorName: 'Anh',
          title: 'Design',
          agreedAmount: '3000000',
          linkTtlDays: '91',
        },
        false,
      ),
    ).toBe('ttlInvalidError');
    expect(
      validateWorkOrderFormDraft(
        {
          ...emptyDraft,
          vendorName: 'Anh',
          title: 'Design',
          agreedAmount: '3000000',
          linkTtlDays: '30',
        },
        false,
      ),
    ).toBeNull();

    // Closed dialog mounts zero queries
    const closedHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWorkOrderFormDialog
          open={false}
          onOpenChange={() => {}}
          projectId={PROJECT_ID}
          projectCurrency="VND"
          financeEnabled={true}
          tasks={[]}
          editingWorkOrder={null}
        />,
      ),
    );
    expect(closedHtml).toBe('');
    expect(queryOptionsLog.paths).toEqual([]);

    // Open dialog with Finance OFF never queries parties.pick or finance endpoints, and renders Slice 3 scope slot
    const openFinanceOffHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWorkOrderFormDialog
          open={true}
          onOpenChange={() => {}}
          projectId={PROJECT_ID}
          projectCurrency="VND"
          financeEnabled={false}
          tasks={[]}
          editingWorkOrder={null}
          scopeActionSlot={() => (
            <button type="button" data-testid="vy-scope-slot">
              Vy slot
            </button>
          )}
        />,
      ),
    );
    expect(openFinanceOffHtml).toContain('data-testid="work-order-form-dialog"');
    expect(openFinanceOffHtml).toContain('data-testid="vy-scope-slot"');
    expect(
      queryOptionsLog.paths.filter((p) => p.includes('parties') || p.includes('finance')),
    ).toEqual([]);

    // Edit mode on non-draft work order locks vendor fields
    const lockedEditHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWorkOrderFormDialog
          open={true}
          onOpenChange={() => {}}
          projectId={PROJECT_ID}
          projectCurrency="VND"
          financeEnabled={true}
          tasks={[]}
          editingWorkOrder={makeWorkOrderItem({ status: 'sent' })}
        />,
      ),
    );
    expect(lockedEditHtml).toContain('data-testid="work-order-dialog-rotate-link-btn"');
    expect(lockedEditHtml).toContain('disabled=""');
  });

  it('renders ProjectWorkOrdersCard with KPIs, PIT badge, AP status badge, and review CTA', () => {
    const listData: ProjectWorkOrderListResult = {
      projectId: PROJECT_ID,
      financeEnabled: true,
      items: [
        makeWorkOrderItem({ id: ORDER_ID, status: 'submitted', pitReminderRequired: true }),
        makeWorkOrderItem({
          id: ORDER_ID_2,
          title: 'Accepted branding package',
          status: 'accepted',
          acceptedAmount: '5000000.0000',
          payableStatus: 'proposal_pending',
          financeProposalId: PROPOSAL_ID,
          pitReminderRequired: false,
        }),
      ],
      total: 2,
      summary: {
        totalCount: 2,
        openCount: 1,
        submittedCount: 1,
        acceptedCount: 1,
        agreedTotalByCurrency: { VND: '8000000.0000' },
        acceptedTotalByCurrency: { VND: '5000000.0000' },
      },
    };
    const listInput = { projectId: PROJECT_ID, limit: 20, offset: 0 };
    const { queryKey } = orpc.projects.workOrders.list.queryOptions({ input: listInput });
    queryClientState.current.setQueryData(queryKey, listData);

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWorkOrdersCard
          slug="demo-org"
          projectId={PROJECT_ID}
          project={{ id: PROJECT_ID, name: 'Website Redesign', status: 'active' }}
          projectCurrency="VND"
          canManage={true}
          tasks={[]}
          initialListData={listData}
        />,
      ),
    );

    expect(html).toContain('data-testid="project-work-orders-card"');
    expect(html).toContain('data-testid="project-work-orders-kpis"');
    expect(html).toContain(`data-testid="work-order-pit-badge-${ORDER_ID}"`);
    expect(html).toContain(`data-testid="work-order-ap-badge-${ORDER_ID_2}"`);
    expect(html).toContain('Landing page UI design');
    expect(html).toContain('Accepted branding package');
  });

  it('renders ProjectWorkOrderReviewDrawer with tainted badge, safe links only, diff confirmation, Circular 111/2013 PIT reminder, and Slice 3 audit slot', () => {
    // Closed drawer emits zero queries
    const closedHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWorkOrderReviewDrawer
          open={false}
          onOpenChange={() => {}}
          slug="demo-org"
          projectId={PROJECT_ID}
          workOrderId={ORDER_ID}
          canManage={true}
        />,
      ),
    );
    expect(closedHtml).toBe('');
    expect(queryOptionsLog.paths).toEqual([]);

    // Seed detail query with Finance OFF and pending submission where claimed (3.5M) != agreed (3.0M)
    const detail = makeWorkOrderDetail({ financeEnabled: false });
    const getResult: ProjectWorkOrderGetResult = { workOrder: detail };
    const { queryKey } = orpc.projects.workOrders.get.queryOptions({
      input: { projectId: PROJECT_ID, workOrderId: ORDER_ID },
    });
    queryClientState.current.setQueryData(queryKey, getResult);

    const htmlFinanceOff = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWorkOrderReviewDrawer
          open={true}
          onOpenChange={() => {}}
          slug="demo-org"
          projectId={PROJECT_ID}
          workOrderId={ORDER_ID}
          canManage={true}
          initialDetail={detail}
          auditPanelSlot={() => <div data-testid="vy-audit-slot">Vy audit slot</div>}
        />,
      ),
    );

    expect(htmlFinanceOff).toContain('data-testid="work-order-review-drawer"');
    expect(htmlFinanceOff).toContain('data-testid="vy-audit-slot"');
    expect(htmlFinanceOff).toContain('data-testid="work-order-tainted-badge-1"');
    expect(htmlFinanceOff).toContain('https://figma.com/file/work-order-demo');
    expect(htmlFinanceOff).not.toContain('javascript:alert(1)');
    expect(htmlFinanceOff).toContain('rel="noopener noreferrer"');
    expect(htmlFinanceOff).toContain('data-testid="work-order-amount-diff-alert"');
    expect(htmlFinanceOff).toContain('data-testid="work-order-amount-diff-confirm-checkbox"');
    expect(htmlFinanceOff).toContain('data-testid="work-order-pit-reminder"');
    expect(htmlFinanceOff).toContain('08/CK-TNCN');
    expect(htmlFinanceOff).toContain('TK 3335');
    expect(htmlFinanceOff).toContain('data-testid="work-order-manual-recorded-alert"');
    // Zero Finance queries when Finance is OFF
    expect(
      queryOptionsLog.paths.filter(
        (p) => p.includes('accounts') || p.includes('bookEntities') || p.includes('parties'),
      ),
    ).toEqual([]);
  });

  it('shows read-only lock badge and hides Edit/Delete buttons for work-order-linked rows in ProjectExpensesCard', () => {
    const listData: ProjectExpenseListResult = {
      projectId: PROJECT_ID,
      projectCurrency: 'VND',
      defaultHourlyCostRate: null,
      totalCount: 1,
      hasMore: false,
      canManageProject: true,
      canWrite: true,
      marginSummary: sampleMargin,
      expenses: [makeExpense({ id: EXPENSE_ID })],
    };
    const { queryKey } = orpc.projects.expenses.list.queryOptions({
      input: { projectId: PROJECT_ID, limit: PROJECT_EXPENSE_LIST_LIMIT, offset: 0 },
    });
    queryClientState.current.setQueryData(queryKey, listData);

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectExpensesCard
          slug="demo-org"
          projectId={PROJECT_ID}
          project={{ id: PROJECT_ID, name: 'Website Redesign', status: 'active', clientPartyId: null }}
          canManage={true}
          marginSummary={sampleMargin}
          financeEnabled={false}
          workOrderLinkedExpenseIds={new Set([EXPENSE_ID])}
        />,
      ),
    );

    expect(html).toContain(`data-testid="expense-work-order-locked-badge-${EXPENSE_ID}"`);
    expect(html).not.toContain(`data-testid="edit-project-expense-${EXPENSE_ID}"`);
    expect(html).not.toContain(`data-testid="delete-project-expense-${EXPENSE_ID}"`);
  });

  it('hides Finance voucher proposal and reset-proposal buttons for work-order-linked rows when Finance is enabled (#11142)', () => {
    const linkedOpenId = '01900000-0000-7000-8000-000000000711';
    const linkedRejectedId = '01900000-0000-7000-8000-000000000712';
    const unlinkedOpenId = '01900000-0000-7000-8000-000000000713';
    const unlinkedRejectedId = '01900000-0000-7000-8000-000000000714';
    const rejectedProposalId1 = '01900000-0000-7000-8000-000000000811';
    const rejectedProposalId2 = '01900000-0000-7000-8000-000000000812';

    const listData: ProjectExpenseListResult = {
      projectId: PROJECT_ID,
      projectCurrency: 'VND',
      defaultHourlyCostRate: null,
      totalCount: 4,
      hasMore: false,
      canManageProject: true,
      canWrite: true,
      marginSummary: sampleMargin,
      expenses: [
        makeExpense({
          id: linkedOpenId,
          title: 'Work order open expense',
          voucherHandoffStatus: 'none',
          financeVoucherProposalId: null,
        }),
        makeExpense({
          id: linkedRejectedId,
          title: 'Work order rejected proposal expense',
          voucherHandoffStatus: 'proposed',
          financeVoucherProposalId: rejectedProposalId1,
        }),
        makeExpense({
          id: unlinkedOpenId,
          title: 'Regular open expense',
          voucherHandoffStatus: 'none',
          financeVoucherProposalId: null,
        }),
        makeExpense({
          id: unlinkedRejectedId,
          title: 'Regular rejected proposal expense',
          voucherHandoffStatus: 'proposed',
          financeVoucherProposalId: rejectedProposalId2,
        }),
      ],
    };

    const liveStatus: ProjectExpenseLiveFinanceStatusResult = {
      projectId: PROJECT_ID,
      financeEnabled: true,
      items: [
        {
          expenseId: linkedRejectedId,
          voucherHandoffStatus: 'proposed',
          effectiveVoucherStatus: 'rejected',
          financeVoucherProposalId: rejectedProposalId1,
          proposalStatus: 'rejected',
          proposalCommand: 'finance.voucher.record',
          proposalDecidedAt: '2026-12-16T01:00:00.000Z',
          proposalDecisionNote: 'Incorrect account',
          voucherId: null,
          voucherCode: null,
          journalEntryId: null,
          voucherVoided: false,
          canResetProposal: true,
          financeInvoiceDraftId: null,
          invoiceRef: null,
          billedAt: null,
          financeDraftState: null,
          financeDraftTotal: null,
          financeDraftInvoiceNumber: null,
        },
        {
          expenseId: unlinkedRejectedId,
          voucherHandoffStatus: 'proposed',
          effectiveVoucherStatus: 'rejected',
          financeVoucherProposalId: rejectedProposalId2,
          proposalStatus: 'rejected',
          proposalCommand: 'finance.voucher.record',
          proposalDecidedAt: '2026-12-16T01:00:00.000Z',
          proposalDecisionNote: 'Incorrect account',
          voucherId: null,
          voucherCode: null,
          journalEntryId: null,
          voucherVoided: false,
          canResetProposal: true,
          financeInvoiceDraftId: null,
          invoiceRef: null,
          billedAt: null,
          financeDraftState: null,
          financeDraftTotal: null,
          financeDraftInvoiceNumber: null,
        },
      ],
    };

    const { queryKey } = orpc.projects.expenses.list.queryOptions({
      input: { projectId: PROJECT_ID, limit: PROJECT_EXPENSE_LIST_LIMIT, offset: 0 },
    });
    queryClientState.current.setQueryData(queryKey, listData);

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectExpensesCard
          slug="demo-org"
          projectId={PROJECT_ID}
          project={{ id: PROJECT_ID, name: 'Website Redesign', status: 'active', clientPartyId: null }}
          canManage={true}
          marginSummary={sampleMargin}
          financeEnabled={true}
          initialLiveFinanceStatus={liveStatus}
          workOrderLinkedExpenseIds={new Set([linkedOpenId, linkedRejectedId])}
        />,
      ),
    );

    // Work-order-linked rows show read-only lock badge and hide edit, delete, propose-voucher, and reset-proposal buttons
    expect(html).toContain(`data-testid="expense-work-order-locked-badge-${linkedOpenId}"`);
    expect(html).not.toContain(`data-testid="propose-expense-voucher-${linkedOpenId}"`);
    expect(html).not.toContain(`data-testid="reset-expense-proposal-${linkedOpenId}"`);
    expect(html).not.toContain(`data-testid="edit-project-expense-${linkedOpenId}"`);
    expect(html).not.toContain(`data-testid="delete-project-expense-${linkedOpenId}"`);

    expect(html).toContain(`data-testid="expense-work-order-locked-badge-${linkedRejectedId}"`);
    expect(html).not.toContain(`data-testid="propose-expense-voucher-${linkedRejectedId}"`);
    expect(html).not.toContain(`data-testid="reset-expense-proposal-${linkedRejectedId}"`);
    expect(html).not.toContain(`data-testid="edit-project-expense-${linkedRejectedId}"`);
    expect(html).not.toContain(`data-testid="delete-project-expense-${linkedRejectedId}"`);

    // Unlinked rows in the same card still render propose-voucher and reset-proposal controls when Finance is enabled
    expect(html).not.toContain(`data-testid="expense-work-order-locked-badge-${unlinkedOpenId}"`);
    expect(html).toContain(`data-testid="propose-expense-voucher-${unlinkedOpenId}"`);
    expect(html).toContain(`data-testid="edit-project-expense-${unlinkedOpenId}"`);
    expect(html).toContain(`data-testid="delete-project-expense-${unlinkedOpenId}"`);

    expect(html).not.toContain(`data-testid="expense-work-order-locked-badge-${unlinkedRejectedId}"`);
    expect(html).toContain(`data-testid="reset-expense-proposal-${unlinkedRejectedId}"`);
  });

  it('renders PublicWorkOrderView states safely without raw HTML injection', () => {
    const invalidHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <PublicWorkOrderView token="" state={{ kind: 'invalid' }} onRetry={() => {}} />,
      ),
    );
    expect(invalidHtml).toContain('data-testid="public-work-order-invalid"');

    const rateLimitedHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <PublicWorkOrderView
          token={VALID_TOKEN}
          state={{ kind: 'rateLimited' }}
          onRetry={() => {}}
        />,
      ),
    );
    expect(rateLimitedHtml).toContain('data-testid="public-work-order-rate-limited"');

    const formHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <PublicWorkOrderView
          token={VALID_TOKEN}
          state={{
            kind: 'ok',
            view: makePublicView({
              workOrder: {
                ...makePublicView().workOrder,
                status: 'revision_requested',
                canSubmit: true,
              },
              submissions: [
                {
                  id: '01900000-0000-7000-8000-000000000902',
                  roundNo: 1,
                  submitterName: 'Nguyen Minh Anh',
                  claimedAmount: '3000000.0000',
                  invoiceRef: null,
                  deliveryNote: 'First draft',
                  deliverableLinks: [{ url: 'https://figma.com/file/v1', label: 'v1' }],
                  hasBankInfo: false,
                  decision: 'revision_requested',
                  decisionNote: 'Please export icons at 2x resolution.',
                  decidedAt: '2026-12-16T02:00:00.000Z',
                  createdAt: '2026-12-15T04:00:00.000Z',
                },
              ],
            }),
          }}
          onRetry={() => {}}
        />,
      ),
    );
    expect(formHtml).toContain('data-testid="public-work-order-revision-banner"');
    expect(formHtml).toContain('Please export icons at 2x resolution.');
    expect(formHtml).toContain('data-testid="public-work-order-form"');
    expect(formHtml).toContain('value="3000000"');
    expect(formHtml).not.toContain('<script>');

    const submittedHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <PublicWorkOrderView
          token={VALID_TOKEN}
          state={{
            kind: 'ok',
            view: makePublicView({
              workOrder: {
                ...makePublicView().workOrder,
                status: 'submitted',
                canSubmit: false,
              },
            }),
          }}
          onRetry={() => {}}
        />,
      ),
    );
    expect(submittedHtml).toContain('data-testid="public-work-order-submitted"');
    expect(submittedHtml).toContain('Đã nộp bài thành công - chờ quản lý nghiệm thu');

    // Pending (unsubmitted) attachments render an accessible >=44px remove button while submitted ones do not.
    const submittedAttId = '01900000-0000-7000-8000-000000000952';
    const pendingHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <PublicWorkOrderView
          token={VALID_TOKEN}
          state={{
            kind: 'ok',
            view: makePublicView({
              attachments: [
                {
                  id: ATTACHMENT_ID,
                  submissionId: null,
                  filename: 'wrong-draft.pdf',
                  contentType: 'application/pdf',
                  sizeBytes: 2048,
                  createdAt: '2026-12-15T04:00:00.000Z',
                },
                {
                  id: submittedAttId,
                  submissionId: SUBMISSION_ID,
                  filename: 'round1-locked.pdf',
                  contentType: 'application/pdf',
                  sizeBytes: 4096,
                  createdAt: '2026-12-14T04:00:00.000Z',
                },
              ],
            }),
          }}
          onRetry={() => {}}
        />,
      ),
    );
    expect(pendingHtml).toContain('Tệp đính kèm (1/5)');
    expect(pendingHtml).toContain(`data-testid="public-work-order-remove-file-${ATTACHMENT_ID}"`);
    expect(pendingHtml).toContain('aria-label="Xóa tệp wrong-draft.pdf"');
    expect(pendingHtml).toContain('min-h-11 min-w-11');
    expect(pendingHtml).not.toContain(`data-testid="public-work-order-remove-file-${submittedAttId}"`);
    expect(pendingHtml).not.toContain('round1-locked.pdf');
  });

  it('maintains 100% VI/EN i18n key parity with zero em dashes and zero forbidden assistant/chat terms', () => {
    const viWorkOrders = collectLeafStrings(viMessages.projects.workOrders);
    const enWorkOrders = collectLeafStrings(en.projects.workOrders);

    expect(Object.keys(viWorkOrders).sort()).toEqual(Object.keys(enWorkOrders).sort());
    expect(viMessages.projects.expenses.workOrderLockedBadge).toBeTruthy();
    expect(en.projects.expenses.workOrderLockedBadge).toBeTruthy();
    expect(viMessages.projects.expenses.workOrderLockedTooltip).toBeTruthy();
    expect(en.projects.expenses.workOrderLockedTooltip).toBeTruthy();

    for (const [key, value] of [
      ...Object.entries(viWorkOrders),
      ...Object.entries(enWorkOrders),
    ]) {
      expect(value, `em dash in ${key}`).not.toContain('\u2014');
      expect(value, `forbidden term in ${key}`).not.toMatch(/trợ lý|\bassistant\b|\bHỏi\s/i);
    }
  });
});
