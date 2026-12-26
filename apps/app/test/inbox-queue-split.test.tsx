// SPDX-License-Identifier: AGPL-3.0-only
// Queue-first Finance Inbox layout (#4520): collapsible secondary action strip, compact header/dropzone when work
// waits, inline xl (>= 1280px) split preview sharing ProposalDetail without duplicate h1 or PhoneActionBar, and full
// deep-link / mobile compatibility on /$slug/inbox/$id.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { STAGED_STATEMENTS_LIMIT, type FileStatus } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

type ViewportMode = 'mobile' | 'md' | 'xl' | 'wide-detail';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  viewport: 'xl' as ViewportMode,
  modules: ['finance', 'social'] as string[],
  search: {} as { status?: string },
  handlers: {} as Record<string, unknown>,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useNavigate: () => vi.fn(),
    useParams: () => ({ slug: 'demo', id: 'p1' }),
    useSearch: () => state.search,
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      [key: string]: unknown;
    }) => {
      const href = to.replace(/\$(\w+)/g, (_match, name: string) => params?.[name] ?? '');
      const domProps: Record<string, unknown> = { href };
      for (const [key, value] of Object.entries(rest)) {
        if (key === 'className' || key === 'aria-current' || key.startsWith('data-')) {
          domProps[key] = value;
        }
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
  return {
    ...real,
    useMediaQuery: (query: string) => {
      if (state.viewport === 'mobile') return false;
      if (query === real.SM_UP) return true;
      if (query === real.INBOX_SPLIT_UP) return state.viewport === 'xl' || state.viewport === 'wide-detail';
      if (query === real.SPLIT_UP) return state.viewport === 'wide-detail';
      return false;
    },
  };
});

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.modules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: true }),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  UploadEntityPicker: () => null,
  useChosenEntity: () => ({ ready: true, legalEntityId: null }),
  useLegalEntity: () => ({ entities: [{ id: 'le1', name: 'Cty Demo', isDefault: true }], settled: true }),
}));

vi.mock('../src/lib/review-shortcuts.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/review-shortcuts.ts')>();
  // Records the handlers the page gave the A, E, R, J and K keys on its latest render (server rendering runs no effect, so the real listener never attaches).
  return { ...real, useReviewShortcuts: (handlers: Record<string, unknown>) => void (state.handlers = handlers) };
});

vi.mock('../src/components/ai-meter.tsx', () => ({
  AiMeter: () => null,
}));

vi.mock('../src/components/two-factor.tsx', () => ({
  TwoFactorOffer: () => null,
  StepUpPrompt: () => null,
  StepUpDialog: () => null,
}));

const { InboxActionStrip, summarizeActionStrip } = await import('../src/components/inbox-action-strip.tsx');
const { ProposalDetail } = await import('../src/components/proposal-detail.tsx');
const { InboxPage } = await import('../src/routes/inbox.tsx');
const { InboxDetailPage } = await import('../src/routes/inbox-detail.tsx');

function renderNode(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const pendingRow = (id: string, sellerName: string, total = '1100000') => ({
  id,
  status: 'pending',
  kind: 'finance.purchase',
  direction: 'purchase',
  revision: 1,
  title: `Hóa đơn ${id}`,
  sellerName,
  buyerName: null,
  total,
  issueDate: '2026-11-20',
  createdAt: '2026-11-23T01:00:00Z',
  legalEntityId: null,
  duplicateOf: null,
  signatureStatus: 'verified',
  failedChecks: 0,
  warnChecks: 0,
  unclassifiedLines: 0,
  requestedByAgent: null,
  extracted: true,
  voided: false,
  expiredAfterDays: null,
  supersededBy: null,
});

const pendingDetail = (id: string, sellerName: string) => ({
  id,
  status: 'pending',
  kind: 'finance.purchase',
  revision: 1,
  title: `Hóa đơn ${id}`,
  legalEntityId: null,
  canApprove: true,
  canEdit: true,
  canReject: true,
  canReextract: false,
  canResubmit: false,
  approveReason: null,
  signatureStatus: 'verified',
  voided: false,
  expiredAfterDays: null,
  supersededBy: null,
  decidedAt: '2026-11-23T00:00:00Z',
  resubmittedAs: null,
  resubmittedFrom: null,
  requestedByAgent: null,
  requestedByMcp: null,
  coAuthor: false,
  reversal: null,
  voucher: null,
  journalVoucher: null,
  engage: null,
  extraction: null,
  file: null,
  readFromFile: null,
  originals: [],
  result: null,
  payload: {
    direction: 'purchase',
    regime: 'circular_88',
    extractionMethod: 'einvoice_xml',
    lookupHints: [],
    seller: { name: sellerName, taxCode: '0101234564', address: 'Hà Nội' },
    buyer: { name: 'Công ty Demo', taxCode: '0309999999' },
    invoice: {
      series: 'C26TAB',
      number: '1234',
      issueDate: '2026-11-20',
      subtotal: '1000000',
      vatTotal: '100000',
      total: '1100000',
      currency: 'VND',
      foreign: null,
    },
    checks: [{ id: 'signature', status: 'pass', detail: null }],
    lines: [
      {
        lineNo: 1,
        description: 'Cước dịch vụ internet',
        amount: '1000000',
        vatRate: '10',
        vatAmount: '100000',
        account: '6422',
        accountRule: { source: 'learned' },
        reason: null,
      },
    ],
  },
});

const fileEntry = (id: string, status: 'processing' | 'failed', filename: string): FileStatus => ({
  id,
  filename,
  contentType: 'application/pdf',
  status,
  version: 1,
  proposalId: null,
  proposalStatus: null,
  voided: false,
  error: status === 'failed' ? 'AI parse failed' : null,
  canReextract: status === 'failed',
  statement: null,
  createdAt: '2026-11-23T01:00:00Z',
});

function seedInboxBase() {
  const qc = state.qc;
  qc.setQueryData(['org', 'get'], { role: 'owner', permissions: [], inboundAddress: 'hd@example.com' });
  qc.setQueryData(['files', 'recent'], []);
  qc.setQueryData(['inbox', 'list', { status: 'pending' }], [pendingRow('p1', 'NCC Alpha'), pendingRow('p2', 'NCC Beta')]);
  qc.setQueryData(['inbox', 'get', { id: 'p1' }], pendingDetail('p1', 'NCC Alpha'));
  qc.setQueryData(['inbox', 'timeline', { id: 'p1' }], { items: [], more: false });
  qc.setQueryData(['accounts', 'list'], [{ code: '6422', name: 'Chi phí quản lý doanh nghiệp', active: true, parent: null }]);
  qc.setQueryData(['accountRules', 'list', { legalEntityId: null }], []);
  qc.setQueryData(['periodLock', 'state', { legalEntityId: undefined }], { lockedThrough: null, openingDate: null });
  qc.setQueryData(['inbox', 'hidden', {}], { count: 0 });
  qc.setQueryData(['marketplace', 'staged', {}], []);
  qc.setQueryData(['marketplace', 'columnsFiles', {}], []);
  qc.setQueryData(['marketplace', 'incomeStaged', {}], []);
  qc.setQueryData(['files', 'staged', { limit: STAGED_STATEMENTS_LIMIT }], { items: [], nextCursor: null, totalCount: 0 });
  qc.setQueryData(['inbox', 'raised', {}], { total: 0, items: [] });
  qc.setQueryData(['inbox', 'originals', {}], { total: 0, items: [] });
  qc.setQueryData(['bank', 'openLines', { legalEntityId: null }], { accounts: [] });
  qc.setQueryData(['social', 'attentionInbox', {}], { total: 0, channels: [], posts: [] });
  qc.setQueryData(['inbound', 'recent'], []);
}

beforeEach(() => {
  state.qc.clear();
  state.viewport = 'xl';
  state.modules = ['finance', 'social'];
  state.search = {};
});

describe('summarizeActionStrip', () => {
  it('sums each secondary category cleanly and returns 0 when idle', () => {
    expect(
      summarizeActionStrip({
        failedFilesCount: 0,
        failedJobsTotal: 0,
        stagedMarketplaceCount: 0,
        stagedColumnsCount: 0,
        stagedIncomeCount: 0,
        stagedStatementsCount: 0,
        openBankLinesCount: 0,
        originalsTotal: 0,
        socialAttentionTotal: 0,
        socialMailsCount: 0,
        hiddenAppsCount: 0,
      }).totalCount,
    ).toBe(0);

    expect(
      summarizeActionStrip({
        failedFilesCount: 2,
        failedJobsTotal: 1,
        stagedMarketplaceCount: 1,
        stagedColumnsCount: 1,
        stagedIncomeCount: 2,
        stagedStatementsCount: 1,
        openBankLinesCount: 3,
        originalsTotal: 2,
        socialAttentionTotal: 4,
        socialMailsCount: 1,
        hiddenAppsCount: 2,
      }),
    ).toEqual({
      failedCount: 3,
      stagedCount: 5,
      bankCount: 3,
      originalsCount: 2,
      socialCount: 5,
      hiddenCount: 2,
      totalCount: 20,
    });
  });
});

describe('InboxActionStrip', () => {
  it('renders nothing when no secondary items exist', () => {
    seedInboxBase();
    const html = renderNode(
      <InboxActionStrip
        slug="demo"
        tab="pending"
        role="owner"
        failedFiles={[]}
        onReextract={() => undefined}
        reextractPending={false}
        reextractError={null}
      />,
    );
    expect(html).toBe('');
  });

  it('starts collapsed with summary count badges and expands on demand in both locales', () => {
    seedInboxBase();
    state.qc.setQueryData(['bank', 'openLines', { legalEntityId: null }], {
      accounts: [{ bankAccount: '1121', open: 3, ambiguous: 0, oldest: '2026-11-01' }],
    });
    state.qc.setQueryData(['inbox', 'originals', {}], {
      total: 1,
      items: [{ id: 'o1', provider: 'MISA', url: 'https://example.test', code: 'ABC123' }],
    });

    const collapsed = renderNode(
      <InboxActionStrip
        slug="demo"
        tab="pending"
        role="owner"
        failedFiles={[fileEntry('f-fail', 'failed', 'broken.pdf')]}
        onReextract={() => undefined}
        reextractPending={false}
        reextractError={null}
      />,
      'vi',
    );
    expect(collapsed).toContain('data-testid="inbox-action-strip"');
    expect(collapsed).toContain('data-testid="inbox-action-strip-toggle"');
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).toContain('5 mục cần xử lý');
    expect(collapsed).toContain('1 lỗi tải/đọc');
    expect(collapsed).toContain('3 dòng ngân hàng mở');
    expect(collapsed).toContain('1 chờ bản gốc');
    expect(collapsed).not.toContain('data-testid="inbox-action-strip-content"');
    expect(collapsed).not.toContain('data-testid="failed-files-card"');

    const expanded = renderNode(
      <InboxActionStrip
        slug="demo"
        tab="pending"
        role="owner"
        failedFiles={[fileEntry('f-fail', 'failed', 'broken.pdf')]}
        onReextract={() => undefined}
        reextractPending={false}
        reextractError={null}
        defaultExpanded
      />,
      'en',
    );
    expect(expanded).toContain('aria-expanded="true"');
    expect(expanded).toContain('data-testid="inbox-action-strip-content"');
    expect(expanded).toContain('data-testid="failed-files-card"');
    expect(expanded).toContain('broken.pdf');
    expect(expanded).toContain('5 items need attention');
    expect(expanded).toContain(catalog('en').inbox.bankLines.title);
  });

  it('counts all qualifying inbound mails beyond the 5-item display slice and caps collapsed file errors to one line', () => {
    seedInboxBase();
    state.qc.setQueryData(
      ['inbound', 'recent'],
      Array.from({ length: 7 }, (_, idx) => ({
        id: `m-${idx}`,
        subject: `Mail ${idx}`,
        from: `sender${idx}@example.com`,
        receivedAt: '2026-11-23T01:00:00Z',
        hasText: true,
      })),
    );
    const failedTwo = [
      fileEntry('f1', 'failed', 'first.pdf'),
      { ...fileEntry('f2', 'failed', 'second.pdf'), error: 'Second parse failure' },
    ];
    const collapsed = renderNode(
      <InboxActionStrip
        slug="demo"
        tab="pending"
        role="owner"
        failedFiles={failedTwo}
        onReextract={() => undefined}
        reextractPending={false}
        reextractError={null}
      />,
      'en',
    );
    expect(collapsed).toContain('7 social items');
    expect(collapsed).toContain('9 items need attention');
    expect(collapsed).toContain('AI parse failed (+1)');
    expect(collapsed).not.toContain('Second parse failure');
  });

  it('uses staged statement totalCount beyond the 100-item first page in InboxActionStrip badges (#2187)', () => {
    seedInboxBase();
    const stagedFile: FileStatus = {
      id: '0190a000-0000-7000-8000-000000000001',
      filename: 'sao-ke-001.xlsx',
      contentType: 'application/zip',
      status: 'staged',
      error: null,
      proposalId: null,
      proposalStatus: null,
      voided: false,
      version: 1,
      canReextract: false,
      createdAt: '2026-11-23T01:00:00Z',
      statement: {
        state: 'staged',
        bankAccount: '1121.VCB',
        accountMask: '******1234',
        filename: 'sao-ke-001.xlsx',
        lines: 2,
        newLines: 2,
        duplicateLines: 0,
        conflictLines: 0,
        feed: null,
        skippedRows: [],
        skippedRowCount: 0,
        from: '2026-11-01',
        to: '2026-11-20',
        totalIn: '500000',
        totalOut: '0',
        decidedBy: null,
        origin: { channel: 'upload', by: 'An', from: null },
        entity: null,
      },
    };
    state.qc.setQueryData(['files', 'staged', { limit: STAGED_STATEMENTS_LIMIT }], {
      items: [stagedFile],
      nextCursor: { createdAt: '2026-11-23T01:00:00.000000Z', id: stagedFile.id },
      totalCount: 135,
    });
    const enHtml = renderNode(
      <InboxActionStrip
        slug="demo"
        tab="pending"
        role="owner"
        failedFiles={[]}
        onReextract={() => undefined}
        reextractPending={false}
        reextractError={null}
      />,
      'en',
    );
    expect(enHtml).toContain('135 items need attention');
    expect(enHtml).toContain('135 staged imports');

    const viHtml = renderNode(
      <InboxActionStrip
        slug="demo"
        tab="pending"
        role="owner"
        failedFiles={[]}
        onReextract={() => undefined}
        reextractPending={false}
        reextractError={null}
      />,
      'vi',
    );
    expect(viHtml).toContain('135 mục cần xử lý');
    expect(viHtml).toContain('135 bảng kê chờ nhập');
  });
});

describe('InboxPage queue-first layout and xl split preview', () => {
  it('keeps processing files outside, hides the large welcome when items wait, and renders xl split preview cleanly', () => {
    seedInboxBase();
    state.qc.setQueryData(['files', 'recent'], [
      fileEntry('f-proc', 'processing', 'reading-now.pdf'),
      fileEntry('f-err', 'failed', 'unreadable.pdf'),
    ]);
    state.qc.setQueryData(['bank', 'openLines', { legalEntityId: null }], {
      accounts: [{ bankAccount: '1121', open: 2, ambiguous: 0, oldest: '2026-11-01' }],
    });

    state.viewport = 'xl';
    const html = renderNode(<InboxPage />, 'vi');

    // Compact dropzone replaces the 2-card welcome while proposals exist.
    expect(html).toContain(catalog('vi').inbox.dropHereCompact);
    expect(html).not.toContain(catalog('vi').inbox.forwardTitle);
    expect(html).not.toContain(catalog('vi').inbox.formatsZip);

    // Live processing chip stays directly visible; failed file card stays inside collapsed strip while surfacing error text inline.
    expect(html).toContain('reading-now.pdf');
    expect(html).not.toContain('unreadable.pdf');
    expect(html).toContain('AI parse failed');
    expect(html).toContain('data-testid="inbox-action-strip"');
    expect(html).toContain('aria-expanded="false"');

    // Split preview renders side-by-side at xl with one h1 and embedded h2 detail (without duplicating page shortcuts).
    expect(html).toContain('data-testid="inbox-split-layout"');
    expect(html).toContain('data-testid="inbox-split-queue"');
    expect(html).toContain('data-testid="inbox-split-preview"');
    expect((html.match(/<h1\b/g) ?? []).length).toBe(1);
    expect(html).toContain('<h2 class="text-lg font-semibold tracking-tight text-foreground">NCC Alpha</h2>');
    expect(html).toContain('href="/demo/inbox/p1"');
    expect(html).toContain(catalog('vi').inbox.preview.openDetail);
    expect(html).not.toContain(catalog('vi').inboxDetail.shortcuts);
    expect(html).toContain('border-dashed border-proposal/60');
    expect(html).toContain(catalog('vi').inboxDetail.approve);
    // PhoneActionBar must not mount inside desktop split preview.
    expect(html).not.toContain('fixed inset-x-0 bottom-0');
  });

  it('shows the welcome cards when empty, and switches cleanly to table (md) and stacked cards (mobile)', () => {
    seedInboxBase();
    state.qc.setQueryData(['inbox', 'list', { status: 'pending' }], []);
    const emptyHtml = renderNode(<InboxPage />, 'vi');
    expect(emptyHtml).toContain(catalog('vi').inbox.dropHere);
    expect(emptyHtml).toContain(catalog('vi').inbox.forwardTitle);
    expect(emptyHtml).not.toContain('data-testid="inbox-split-layout"');

    seedInboxBase();
    state.viewport = 'md';
    const mdHtml = renderNode(<InboxPage />, 'vi');
    expect(mdHtml).not.toContain('data-testid="inbox-split-layout"');
    expect(mdHtml).toContain('NCC Alpha');
    expect(mdHtml).toContain('NCC Beta');

    state.viewport = 'mobile';
    const mobileHtml = renderNode(<InboxPage />, 'vi');
    expect(mobileHtml).not.toContain('data-testid="inbox-split-layout"');
    expect(mobileHtml).toContain('<ul class="space-y-2">');
    expect(mobileHtml).toContain('href="/demo/inbox/p1"');
  });
});

describe('ProposalDetail and InboxDetailPage', () => {
  it('preserves /$slug/inbox/$id deep-link layout and mobile PhoneActionBar', () => {
    seedInboxBase();
    state.viewport = 'mobile';
    const mobileDetail = renderNode(<InboxDetailPage />, 'vi');
    expect((mobileDetail.match(/<h1\b/g) ?? []).length).toBe(1);
    expect(mobileDetail).toContain(catalog('vi').inboxDetail.back);
    expect(mobileDetail).toContain('fixed inset-x-0 bottom-0');

    state.viewport = 'wide-detail';
    const wideDetail = renderNode(<InboxDetailPage />, 'vi');
    expect(wideDetail).toContain('aria-current="page"');
    expect(wideDetail).toContain('lg:grid-cols-5');

    const embedded = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'vi');
    expect((embedded.match(/<h1\b/g) ?? []).length).toBe(0);
    expect(embedded).not.toContain('lg:grid-cols-5');
    expect(embedded).toContain(catalog('vi').inbox.preview.openDetail);
  });

  // (#12077) The page is never without its one h1: while the proposal loads the screen is named by an h1 with no size (the 360px axe walk, page-has-heading-one; a browser test that waits for a visible h1 skips it), the proposal's own header takes over once it is loaded, and embedded in the Inbox there is none (an h2 under the Inbox's own h1).
  it('names the page with one h1 while the proposal loads, and the embedded preview with none', () => {
    seedInboxBase();
    state.qc.removeQueries({ queryKey: ['inbox', 'get', { id: 'p1' }] });
    state.viewport = 'mobile';
    const loading = renderNode(<InboxDetailPage />, 'vi');
    expect((loading.match(/<h1\b/g) ?? []).length).toBe(1);
    expect(loading).toContain(`<h1 class="absolute size-0 overflow-hidden">${catalog('vi').inbox.title}</h1>`);
    const embedded = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'vi');
    expect((embedded.match(/<h1\b/g) ?? []).length).toBe(0);
  });

  it('renders an editable due-date input with 44px touch targets on purchase proposals, and read-only when not editable (#4395)', () => {
    seedInboxBase();
    const withDue = pendingDetail('p1', 'NCC Alpha');
    withDue.payload.invoice = { ...withDue.payload.invoice, dueDate: '2026-12-20' } as typeof withDue.payload.invoice;
    state.qc.setQueryData(['inbox', 'get', { id: 'p1' }], withDue);
    const editableHtml = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'en');
    expect(editableHtml).toContain(catalog('en').inboxDetail.dueDate);
    expect(editableHtml).toContain('20/12/2026');
    expect(editableHtml).toContain('min-h-11');
    expect(editableHtml).toContain(catalog('en').inboxDetail.saveDueDate);
    expect(editableHtml).toContain(catalog('en').inboxDetail.clearDueDate);
    // The field is described by its hint (#5257): the input named by the label carries an aria-describedby that is the id of the hint paragraph.
    const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const dueLabel = new RegExp(`<label[^>]*\\bfor="([^"]+)"[^>]*>\\s*${escapeRe(catalog('en').inboxDetail.dueDate)}\\s*</label>`).exec(editableHtml);
    expect(dueLabel).not.toBeNull();
    const dueInput = new RegExp(`<input[^>]*\\bid="${escapeRe(dueLabel?.[1] ?? '')}"[^>]*>`).exec(editableHtml)?.[0] ?? '';
    const describedBy = /\baria-describedby="([^"]+)"/.exec(dueInput)?.[1] ?? '';
    expect(describedBy).not.toBe('');
    // A date that is not before the invoice date raises no error, so the hint is the only description, and it is the paragraph with that text.
    const hint = new RegExp(`<p[^>]*\\bid="${escapeRe(describedBy)}"[^>]*>${escapeRe(catalog('en').inboxDetail.dueDateHint)}</p>`).exec(editableHtml);
    expect(hint).not.toBeNull();
    expect(dueInput).not.toContain('aria-invalid="true"');

    // Non-editable (e.g. executed) shows due date read-only with no edit controls.
    state.qc.setQueryData(['inbox', 'get', { id: 'p1' }], { ...withDue, status: 'executed', canEdit: false, canApprove: false, canReject: false });
    const readOnlyHtml = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'en');
    expect(readOnlyHtml).toContain(catalog('en').inboxDetail.dueDateReadOnly);
    expect(readOnlyHtml).toContain('20/12/2026');
    expect(readOnlyHtml).not.toContain(catalog('en').inboxDetail.saveDueDate);

    // Sales invoices omit purchase due-date controls.
    const saleDetail = pendingDetail('p1', 'KH Beta');
    saleDetail.payload = { ...saleDetail.payload, direction: 'sale' };
    state.qc.setQueryData(['inbox', 'get', { id: 'p1' }], saleDetail);
    const saleHtml = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'en');
    expect(saleHtml).not.toContain(catalog('en').inboxDetail.saveDueDate);
  });

  it('offers both the original XML and initial PDF/photo on an upgraded proposal with accessible 44px controls and consistent version state (#2326)', () => {
    seedInboxBase();
    const upgraded = {
      ...pendingDetail('p1', 'NCC Alpha'),
      revision: 2,
      file: { id: 'f-pdf', filename: 'hd-5001.pdf', contentType: 'application/pdf', sizeBytes: '12345' },
      readFromFile: { id: 'f-xml', filename: 'hd-5001.xml', contentType: 'application/xml', sizeBytes: '6789' },
      extraction: { version: 1, status: 'done', error: null, inFlight: false, proposalVersion: 1 },
    };
    state.qc.setQueryData(['inbox', 'get', { id: 'p1' }], upgraded);

    const enHtml = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'en');
    expect(enHtml).toContain('data-testid="proposal-files-card"');
    expect(enHtml).toContain('data-testid="proposal-read-from-file"');
    expect(enHtml).toContain('data-testid="proposal-source-file"');
    expect(enHtml).toContain(catalog('en').inboxDetail.revisedFromFileRole);
    expect(enHtml).toContain(catalog('en').inboxDetail.firstReadingFileRole);
    expect(enHtml).toContain('hd-5001.xml');
    expect(enHtml).toContain('hd-5001.pdf');
    expect(enHtml).toContain('aria-label="Download: hd-5001.xml"');
    expect(enHtml).toContain('aria-label="Download: hd-5001.pdf"');
    expect(enHtml).toContain(catalog('en').inboxDetail.xmlHint);
    expect(enHtml).toContain('min-h-11');
    expect(enHtml).not.toContain('data-testid="last-run-failed"');

    const viHtml = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'vi');
    expect(viHtml).toContain(catalog('vi').inboxDetail.revisedFromFileRole);
    expect(viHtml).toContain(catalog('vi').inboxDetail.firstReadingFileRole);
    expect(viHtml).toContain('aria-label="Tải xuống: hd-5001.xml"');
    expect(viHtml).toContain('aria-label="Tải xuống: hd-5001.pdf"');

    // A photo proposal revised by XML also shows both files.
    state.qc.setQueryData(['inbox', 'get', { id: 'p1' }], {
      ...upgraded,
      file: { id: 'f-img', filename: 'hd-5001.png', contentType: 'image/png', sizeBytes: '23456' },
    });
    const photoHtml = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'en');
    expect(photoHtml).toContain('hd-5001.png');
    expect(photoHtml).toContain('hd-5001.xml');
    expect(photoHtml).toContain('aria-label="Download: hd-5001.png"');

    // A failed XML re-read (version 2 vs proposalVersion 1) surfaces the failure banner on the same file's versions.
    state.qc.setQueryData(['inbox', 'get', { id: 'p1' }], {
      ...upgraded,
      extraction: { version: 2, status: 'failed', error: 'XML malformed', inFlight: false, proposalVersion: 1 },
    });
    const failedHtml = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'en');
    expect(failedHtml).toContain('data-testid="last-run-failed"');
    expect(failedHtml).toContain('The last reading (reading 2) failed: XML malformed.');
    expect(failedHtml).toContain(catalog('en').inboxDetail.lastRunKept);

    // Without an upgrade (readFromFile: null), only the single source file box renders.
    state.qc.setQueryData(['inbox', 'get', { id: 'p1' }], {
      ...pendingDetail('p1', 'NCC Alpha'),
      file: { id: 'f-pdf', filename: 'hd-single.pdf', contentType: 'application/pdf', sizeBytes: '12345' },
      readFromFile: null,
    });
    const singleHtml = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'en');
    expect(singleHtml).toContain('data-testid="proposal-source-file"');
    expect(singleHtml).not.toContain('data-testid="proposal-read-from-file"');
    expect(singleHtml).not.toContain(catalog('en').inboxDetail.revisedFromFileRole);
  });

  it('surfaces stale pending extraction runs as failures while hiding in-flight or same-version runs (#5658)', () => {
    const staleRunError = 'Đọc lại quá lâu nên đã dừng; hãy bấm Đọc lại để thử lại';
    seedInboxBase();
    const basePending = {
      ...pendingDetail('p1', 'NCC Alpha'),
      canReextract: true,
      file: { id: 'f-pdf', filename: 'hd-5001.pdf', contentType: 'application/pdf', sizeBytes: '12345' },
    };

    // 1. Stale pending re-read on a pending proposal renders the failure banner and keeps-previous note without a spinner.
    state.qc.setQueryData(['inbox', 'get', { id: 'p1' }], {
      ...basePending,
      extraction: { version: 2, status: 'pending', error: staleRunError, inFlight: false, proposalVersion: 1 },
    });
    const stalePendingEn = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'en');
    expect(stalePendingEn).toContain('data-testid="last-run-failed"');
    expect(stalePendingEn).toContain(`The last reading (reading 2) failed: ${staleRunError}.`);
    expect(stalePendingEn).toContain(catalog('en').inboxDetail.lastRunKept);
    expect(stalePendingEn).not.toContain('data-slot="spinner"');
    expect(stalePendingEn).not.toContain('Reading the document again');

    const stalePendingVi = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'vi');
    expect(stalePendingVi).toContain('data-testid="last-run-failed"');
    expect(stalePendingVi).toContain(`Lần đọc lại gần nhất (lần 2) không thành công: ${staleRunError}.`);
    expect(stalePendingVi).toContain(catalog('vi').inboxDetail.lastRunKept);

    // 2. Post-decision stale PDF re-read on a rejected upgraded proposal renders the failure banner without lastRunKept.
    state.qc.setQueryData(['inbox', 'get', { id: 'p1' }], {
      ...basePending,
      status: 'rejected',
      canEdit: false,
      canApprove: false,
      canReject: false,
      canReextract: true,
      readFromFile: { id: 'f-xml', filename: 'hd-5001.xml', contentType: 'application/xml', sizeBytes: '6789' },
      extraction: { version: 3, status: 'pending', error: staleRunError, inFlight: false, proposalVersion: null },
    });
    const staleRejectedEn = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'en');
    expect(staleRejectedEn).toContain('data-testid="last-run-failed"');
    expect(staleRejectedEn).toContain(`The last reading (reading 3) failed: ${staleRunError}.`);
    expect(staleRejectedEn).not.toContain(catalog('en').inboxDetail.lastRunKept);
    expect(staleRejectedEn).not.toContain('data-slot="spinner"');

    // 3. Active in-flight run renders the reading spinner text and hides the failure banner.
    state.qc.setQueryData(['inbox', 'get', { id: 'p1' }], {
      ...basePending,
      extraction: { version: 2, status: 'pending', error: null, inFlight: true, proposalVersion: 1 },
    });
    const inFlightEn = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'en');
    expect(inFlightEn).toContain('data-slot="spinner"');
    expect(inFlightEn).toContain(catalog('en').inboxDetail.reading.replace('{version}', '2'));
    expect(inFlightEn).not.toContain('data-testid="last-run-failed"');

    // 4. Defensive guard: matching version and proposalVersion suppresses the failure banner even on a stale error.
    state.qc.setQueryData(['inbox', 'get', { id: 'p1' }], {
      ...basePending,
      extraction: { version: 1, status: 'pending', error: staleRunError, inFlight: false, proposalVersion: 1 },
    });
    const sameVersionEn = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'en');
    expect(sameVersionEn).not.toContain('data-testid="last-run-failed"');
    expect(sameVersionEn).not.toContain('data-slot="spinner"');
  });
});

describe('a reply proposal on a thread that has moved on (#8200)', () => {
  const engageDetail = (moved: boolean) => ({
    ...pendingDetail('p1', 'NCC Alpha'),
    kind: 'kernel.conversation_reply',
    payload: null,
    canEdit: false,
    engage: {
      command: 'kernel.conversation.reply_approved',
      about: [{ label: 'contact', value: 'Trần Thị Khách' }, ...(moved ? [{ label: 'conversationMoved', value: 'yes' }] : [])],
      fields: [{ key: 'body', value: 'Dạ còn ạ', long: false }],
    },
  });
  const approveButton = (html: string) => /<button[^>]*>(?:(?!<\/button>).)*Gửi trả lời(?:(?!<\/button>).)*<\/button>/s.exec(html)?.[0] ?? '';

  it('turns the approve button and the A key off, and points the button at the note that says why', () => {
    seedInboxBase();
    state.qc.setQueryData(['inbox', 'get', { id: 'p1' }], engageDetail(true));
    state.handlers = {};
    const html = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'vi');
    const button = approveButton(html);
    expect(button).toContain('disabled=""');
    expect(button).toContain('aria-describedby="engage-conversation-moved-note"');
    expect(html).toContain('id="engage-conversation-moved-note"');
    expect(state.handlers.approve).toBeUndefined();
    // R still rejects: only the approval is off.
    expect(state.handlers.reject).toBeTypeOf('function');
  });

  it('keeps both on for the same reply when the thread has not moved', () => {
    seedInboxBase();
    state.qc.setQueryData(['inbox', 'get', { id: 'p1' }], engageDetail(false));
    state.handlers = {};
    const html = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'vi');
    const button = approveButton(html);
    expect(button).not.toContain('disabled=""');
    expect(button).not.toContain('aria-describedby');
    expect(state.handlers.approve).toBeTypeOf('function');
  });
});

describe('superseded vs time-expired proposal labels (#8317)', () => {
  const newReplyId = '00000000-0000-4000-8000-000000000099';

  const expiredReplyDetail = (supersededBy: string | null, expiredAfterDays: number | null) => ({
    ...pendingDetail('p1', 'NCC Alpha'),
    status: 'expired' as const,
    kind: 'kernel.conversation_reply',
    payload: null,
    canApprove: false,
    canEdit: false,
    canReject: false,
    approveReason: 'not_pending' as const,
    expiredAfterDays,
    supersededBy,
    decidedAt: '2026-12-12T10:15:00Z',
    engage: {
      command: 'kernel.conversation.reply_approved',
      about: [{ label: 'contact', value: 'Trần Thị Khách' }],
      fields: [{ key: 'body', value: 'Dạ lần một', long: true }],
    },
  });

  it('labels a superseded reply card as replaced by a newer reply in VI and EN, with a link to the newer proposal', () => {
    seedInboxBase();
    state.qc.setQueryData(['inbox', 'get', { id: 'p1' }], expiredReplyDetail(newReplyId, null));

    const viHtml = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'vi');
    expect(viHtml).toContain('đã được thay bằng gợi ý trả lời mới hơn');
    expect(viHtml).toContain(catalog('vi').inboxDetail.supersededBadge);
    expect(viHtml).toContain(catalog('vi').inboxDetail.openSupersededBy);
    expect(viHtml).toContain(`/demo/inbox/${newReplyId}`);
    expect(viHtml).toContain(catalog('vi').inboxDetail.engageSupersededReply);
    expect(viHtml).not.toContain('quá hạn tổ chức đặt');
    expect(viHtml).not.toContain(catalog('vi').inboxDetail.expiredAuthorHint);

    const enHtml = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'en');
    expect(enHtml).toContain('replaced by a newer reply');
    expect(enHtml).toContain(catalog('en').inboxDetail.supersededBadge);
    expect(enHtml).toContain(catalog('en').inboxDetail.openSupersededBy);
    expect(enHtml).toContain(catalog('en').inboxDetail.engageSupersededReply);
    expect(enHtml).not.toContain('past the limit the org set');
    expect(enHtml).not.toContain(catalog('en').inboxDetail.expiredAuthorHint);
  });

  it('labels a superseded non-reply proposal (occasion pack) with the generic replaced notice', () => {
    seedInboxBase();
    state.qc.setQueryData(['inbox', 'get', { id: 'p1' }], {
      ...expiredReplyDetail(newReplyId, null),
      kind: 'social.occasion_pack_apply',
      engage: {
        command: 'social.occasion.pack_apply_approved',
        about: [{ label: 'packIdeas', value: '1\n• Ý tưởng' }],
        fields: [{ key: 'occasion', value: 'tet', long: false }],
      },
    });

    const viHtml = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'vi');
    expect(viHtml).toContain('đã được thay bằng một đề xuất mới hơn');
    expect(viHtml).toContain(catalog('vi').inboxDetail.engageSuperseded);
    expect(viHtml).not.toContain('quá hạn tổ chức đặt');
  });

  it('labels a superseded Engage hidden card (member/viewer) as replaced without leaking payload', () => {
    seedInboxBase();
    state.qc.setQueryData(['org', 'get'], { role: 'member', permissions: [], inboundAddress: 'hd@example.com' });
    state.qc.setQueryData(['inbox', 'get', { id: 'p1' }], {
      ...expiredReplyDetail(newReplyId, null),
      engage: null,
    });

    const viHtml = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'vi');
    expect(viHtml).toContain('data-testid="engage-change-hidden"');
    expect(viHtml).toContain(catalog('vi').inboxDetail.engageSuperseded);
    expect(viHtml).toContain(catalog('vi').inboxDetail.supersededBadge);
    expect(viHtml).not.toContain('quá hạn tổ chức đặt');
  });

  it('keeps the N-day expiredNotice for a genuinely timed-out proposal', () => {
    seedInboxBase();
    state.qc.setQueryData(['inbox', 'get', { id: 'p1' }], expiredReplyDetail(null, 4));

    const viHtml = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'vi');
    expect(viHtml).toContain('chờ duyệt 4 ngày mà chưa ai duyệt');
    expect(viHtml).toContain(catalog('vi').inboxDetail.status.expired);
    expect(viHtml).toContain(catalog('vi').inboxDetail.expiredAuthorHint);
    expect(viHtml).not.toContain(catalog('vi').inboxDetail.openSupersededBy);

    const enHtml = renderNode(<ProposalDetail slug="demo" id="p1" mode="embedded" />, 'en');
    expect(enHtml).toContain('waited 4 days and nobody approved it');
    expect(enHtml).toContain(catalog('en').inboxDetail.status.expired);
    expect(enHtml).not.toContain(catalog('en').inboxDetail.openSupersededBy);
  });

  it('distinguishes superseded replies from timed-out proposals in the Inbox expired list', () => {
    seedInboxBase();
    state.search = { status: 'expired' };
    state.viewport = 'md';
    state.qc.setQueryData(['inbox', 'list', { status: 'expired' }], [
      {
        ...pendingRow('p-superseded', 'AI reply'),
        status: 'expired',
        kind: 'kernel.conversation_reply',
        direction: null,
        total: null,
        issueDate: null,
        expiredAfterDays: null,
        supersededBy: newReplyId,
      },
      {
        ...pendingRow('p-timeout', 'NCC Beta'),
        status: 'expired',
        expiredAfterDays: 7,
        supersededBy: null,
      },
    ]);

    const viHtml = renderNode(<InboxPage />, 'vi');
    expect(viHtml).toContain(catalog('vi').inbox.supersededReplyReason);
    expect(viHtml).toContain('Hết hạn sau 7 ngày chờ duyệt');
    expect(viHtml).not.toContain('Hết hạn sau 0 ngày chờ duyệt');

    const enHtml = renderNode(<InboxPage />, 'en');
    expect(enHtml).toContain(catalog('en').inbox.supersededReplyReason);
    expect(enHtml).toContain('Expired after waiting 7 days');
  });
});
