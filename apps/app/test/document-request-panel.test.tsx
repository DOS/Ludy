// SPDX-License-Identifier: AGPL-3.0-only
// DocumentRequestListPanel & Books Health badge UI tests (Wave 6A-2, Refs #10431, #10429):
// covers request listing, status filters, received files & match candidates, 1-click Approve & Match,
// Zalo reminder copy + fallback, remind/cancel/link RBAC gating, AI-off fallback, and zero "Hoi Ly" UI.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode, type RefObject } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DocumentRequestMatchCandidatesResult,
  DocumentRequestRow,
  FinanceBooksHealthResult,
} from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
const capturedLinks = vi.hoisted(
  () => [] as Array<{ to: string; params?: Record<string, unknown> | undefined; search?: Record<string, unknown> | undefined }>,
);
const capturedSheet = vi.hoisted(() => ({
  finalFocus: undefined as unknown,
}));
const mockRpc = vi.hoisted(() => ({
  approveMatch: vi.fn(),
  linkRotate: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    search,
    className,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, unknown>;
    search?: Record<string, unknown>;
    className?: string;
    children: ReactNode;
  } & Record<string, unknown>) => {
    capturedLinks.push({ to, params, search });
    return (
      <a href={to} className={className} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: '00000000-0000-4000-8000-0000000000e1' }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => ({
            queryKey: opts?.input?.requestId ? [...path, opts.input.requestId] : path,
            queryFn: () => Promise.reject(new Error('not fetched')),
            retryOnMount: false,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  const client = new Proxy(
    {},
    {
      get: (_t, namespace: string) =>
        new Proxy(
          {},
          {
            get: (_t2, method: string) => {
              if (namespace === 'financeDocumentRequests' && method === 'approveMatch') return mockRpc.approveMatch;
              if (namespace === 'financeDocumentRequests' && method === 'linkRotate') return mockRpc.linkRotate;
              return vi.fn().mockResolvedValue({ success: true });
            },
          },
        ),
    },
  );
  return { orpc: node([]), client, queryClient: cache.current, errorMessage: (e: unknown) => String(e) };
});

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div data-testid="sheet">{children}</div> : null),
  SheetContent: ({
    children,
    finalFocus,
    closeLabel: _closeLabel,
    ...rest
  }: { children: ReactNode; finalFocus?: unknown; closeLabel?: string } & Record<string, unknown>) => {
    capturedSheet.finalFocus = finalFocus;
    return (
      <div data-testid="sheet-content" {...rest}>
        {children}
      </div>
    );
  },
  SheetHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetBody: ({ children, ...rest }: { children: ReactNode } & Record<string, unknown>) => (
    <div data-slot="sheet-body" {...rest}>
      {children}
    </div>
  ),
  SheetFooter: ({ children, ...rest }: { children: ReactNode } & Record<string, unknown>) => (
    <div data-slot="sheet-footer" {...rest}>
      {children}
    </div>
  ),
  SheetTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ id, children }: { id?: string; children: ReactNode }) => <p id={id}>{children}</p>,
}));

vi.mock('@ludy/ui/components/alert-dialog', () => ({
  AlertDialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div>{children}</div> : null),
  AlertDialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  AlertDialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  AlertDialogTitle: ({ children }: { children: ReactNode }) => <h3>{children}</h3>,
  AlertDialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  AlertDialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  AlertDialogAction: ({ children }: { children: ReactNode }) => <button type="button">{children}</button>,
  AlertDialogCancel: ({ children }: { children: ReactNode }) => <button type="button">{children}</button>,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  DocumentRequestListPanel,
  buildReminderCopyText,
  copyWithFallback,
  filterDocumentRequests,
  formatCandidateMatchReason,
  invalidateDocumentRequestQueries,
} = await import('../src/components/document-request-list-panel.tsx');
const { BooksHealthCard } = await import('../src/components/books-health-card.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const ENTITY_ID = '00000000-0000-4000-8000-0000000000e1';
const REQ_ACTIVE_ID = '00000000-0000-4000-8000-000000000101';
const REQ_COMPLETED_ID = '00000000-0000-4000-8000-000000000102';
const REQ_CANCELLED_ID = '00000000-0000-4000-8000-000000000103';
const ITEM_ID = '00000000-0000-4000-8000-000000000201';
const DOC_ID = '00000000-0000-4000-8000-000000000301';

const sampleRows: DocumentRequestRow[] = [
  {
    org_id: '00000000-0000-4000-8000-000000000001',
    id: REQ_ACTIVE_ID,
    legal_entity_id: ENTITY_ID,
    recipient_name: 'Cong ty TNHH Minh Phat',
    recipient_email: null,
    channel: 'zalo_copy',
    status: 'partially_received',
    due_date: '2026-12-10',
    remind_every_days: 3,
    next_remind_at: null,
    last_reminded_at: null,
    note: 'Bo sung hoa don thang 12',
    created_by: null,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-05T00:00:00.000Z',
    hasActiveLink: true,
    linkExpiresAt: '2026-12-25T00:00:00.000Z',
    linkRevokedAt: null,
    uploadCount: 2,
    maxUploads: 10,
    openItemCount: 1,
    receivedPendingReview: 1,
    generalFileCount: 1,
    overdue: true,
    overdueCount: 1,
    reminderDraft: 'Nho anh chi bo sung chung tu truoc han.',
  },
  {
    org_id: '00000000-0000-4000-8000-000000000001',
    id: REQ_COMPLETED_ID,
    legal_entity_id: ENTITY_ID,
    recipient_name: 'Cong ty An Khang',
    recipient_email: null,
    channel: 'link',
    status: 'completed',
    due_date: '2026-12-12',
    remind_every_days: 3,
    next_remind_at: null,
    last_reminded_at: null,
    note: null,
    created_by: null,
    created_at: '2026-12-02T00:00:00.000Z',
    updated_at: '2026-12-06T00:00:00.000Z',
    hasActiveLink: false,
    linkExpiresAt: null,
    linkRevokedAt: null,
    uploadCount: 1,
    maxUploads: 10,
    openItemCount: 0,
    receivedPendingReview: 0,
    generalFileCount: 0,
    overdue: false,
    overdueCount: 0,
    reminderDraft: null,
  },
  {
    org_id: '00000000-0000-4000-8000-000000000001',
    id: REQ_CANCELLED_ID,
    legal_entity_id: ENTITY_ID,
    recipient_name: 'Nha cung cap C',
    recipient_email: 'ap@vendor.example',
    channel: 'email',
    status: 'cancelled',
    due_date: '2026-12-05',
    remind_every_days: 3,
    next_remind_at: null,
    last_reminded_at: null,
    note: null,
    created_by: null,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-03T00:00:00.000Z',
    hasActiveLink: false,
    linkExpiresAt: null,
    linkRevokedAt: '2026-12-03T00:00:00.000Z',
    uploadCount: 0,
    maxUploads: 10,
    openItemCount: 0,
    receivedPendingReview: 0,
    generalFileCount: 0,
    overdue: false,
    overdueCount: 0,
    reminderDraft: null,
  },
];

function sampleCandidates(
  lyAssist: DocumentRequestMatchCandidatesResult['lyAssist'],
): DocumentRequestMatchCandidatesResult {
  return {
    requestId: REQ_ACTIVE_ID,
    legalEntityId: ENTITY_ID,
    status: 'partially_received',
    dueDate: '2026-12-10',
    overdue: true,
    reminderDraft: 'Nho anh chi bo sung chung tu truoc han.',
    generalFiles: [
      {
        fileId: '00000000-0000-4000-8000-000000000401',
        filename: 'bang-ke-thang-12.pdf',
        contentType: 'application/pdf',
        source: 'general_upload',
        extractedDocumentId: null,
      },
    ],
    items: [
      {
        itemId: ITEM_ID,
        bankLineId: '00000000-0000-4000-8000-000000000501',
        bankDate: '2026-12-04',
        bankAmount: '-15000000',
        bankDescription: 'Thanh toan HD 000123 Minh Phat',
        itemStatus: 'received',
        receivedCount: 1,
        pendingFiles: [
          {
            fileId: '00000000-0000-4000-8000-000000000402',
            filename: 'hd-000123.pdf',
            contentType: 'application/pdf',
            source: 'item_upload',
            extractedDocumentId: DOC_ID,
          },
        ],
        candidates: [
          {
            documentId: DOC_ID,
            partyId: '00000000-0000-4000-8000-000000000601',
            partyName: 'Cong ty TNHH Minh Phat',
            partyTaxCode: '0312345678',
            invoiceSeries: '1C26TMP',
            invoiceNumber: '000123',
            invoiceDate: '2026-12-04',
            total: '15000000',
            currency: 'VND',
            sourceFileId: '00000000-0000-4000-8000-000000000402',
            fileSource: 'item_upload',
            score: 96,
            confidence: 'high',
            amountMatch: 'exact',
            amountVariance: '0',
            daysDiff: 0,
            dateMatch: true,
            taxCodeMatch: true,
            invoiceNumberMatch: true,
            reason: 'Chứng từ tải lên trực tiếp cho dòng sao kê, khớp chính xác số tiền, cùng ngày, trùng số hóa đơn, trùng mã số thuế.',
          },
        ],
      },
    ],
    lyAssist,
  };
}

function renderPanel({
  locale = 'vi',
  rows = sampleRows,
  candidates,
  canManage = true,
  triggerRef,
  initialExpandedRequestId = null,
  initialFilter = 'all',
}: {
  locale?: 'vi' | 'en';
  rows?: DocumentRequestRow[];
  candidates?: DocumentRequestMatchCandidatesResult;
  canManage?: boolean;
  triggerRef?: RefObject<HTMLElement | null> | undefined;
  initialExpandedRequestId?: string | null;
  initialFilter?: 'all' | 'active' | 'completed' | 'cancelled';
}) {
  capturedLinks.length = 0;
  capturedSheet.finalFocus = undefined;
  cache.current.clear();
  cache.current.setQueryData(['financeDocumentRequests', 'list'], rows);
  if (candidates) {
    cache.current.setQueryData(['financeDocumentRequests', 'matchCandidates', candidates.requestId], candidates);
  }
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>
        <DocumentRequestListPanel
          slug="demo"
          legalEntityId={ENTITY_ID}
          open={true}
          onOpenChange={() => {}}
          canManage={canManage}
          triggerRef={triggerRef}
          initialExpandedRequestId={initialExpandedRequestId}
          initialFilter={initialFilter}
        />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('DocumentRequestListPanel & Books Health badges (Wave 6A-2, #10431)', () => {
  beforeEach(() => {
    capturedLinks.length = 0;
  });

  it('renders receivedPendingReview and overdueCount badges in BooksHealthCard with deep links to /bank?docRequests=open', () => {
    cache.current.clear();
    const health: FinanceBooksHealthResult = {
      month: '2026-12',
      legalEntityId: ENTITY_ID,
      purchasePeriod: '2026-12',
      score: 75,
      band: 'attention',
      items: [{ key: 'unmatched_bank_lines', count: 3, amountVnd: null, severity: 'warning', weightDeducted: 20 }],
      priorityHint: { kind: 'deterministic', text: '', topKey: 'unmatched_bank_lines' },
      receivedPendingReview: 2,
      overdueCount: 4,
    };
    cache.current.setQueryData(['org', 'get'], { slug: 'demo', localizationPack: 'vn', baseCurrency: 'VND' });
    cache.current.setQueryData(['financeBooksHealth', 'summary'], health);
    setActiveLocale('vi');
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <BooksHealthCard slug="demo" />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('Đã nhận chứng từ chờ duyệt');
    expect(html).toContain('Quá hạn bổ sung');
    expect(html).toContain('data-testid="books-health-doc-req-received"');
    expect(html).toContain('data-testid="books-health-doc-req-overdue"');

    const deepLinks = capturedLinks.filter((l) => l.to === '/$slug/bank' && l.search?.docRequests === 'open');
    expect(deepLinks).toHaveLength(2);
    expect(deepLinks[0]?.search).toEqual({ month: '2026-12', docRequests: 'open' });
  });

  it('lists active, completed, and cancelled requests with overdue badge, upload quota, and 44 px touch targets', () => {
    const html = renderPanel({ locale: 'vi', initialFilter: 'all' });
    expect(html).toContain('Theo dõi yêu cầu chứng từ');
    expect(html).toContain('Cong ty TNHH Minh Phat');
    expect(html).toContain('Cong ty An Khang');
    expect(html).toContain('Nha cung cap C');
    expect(html).toContain('Quá hạn bổ sung');
    expect(html).toContain('1 chứng từ chờ duyệt');
    expect(html).toContain('Đã tải: 2/10 tệp');
    expect(html).toContain('min-h-11');
    expect(html).toContain('flex-wrap');
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('Ask Ly');
  });

  it('renders expanded request with received files, match candidates, 1-click Approve & Match, read-only Ly note, and actions', () => {
    const html = renderPanel({
      locale: 'vi',
      initialExpandedRequestId: REQ_ACTIVE_ID,
      candidates: sampleCandidates({
        ai: 'used',
        text: 'Hoa don 000123 khop dung so tien va ngay chung tu.',
        fallbackText: 'Co 1 ung vien khop cao.',
      }),
    });

    expect(html).toContain('bang-ke-thang-12.pdf');
    expect(html).toContain('hd-000123.pdf');
    expect(html).toContain('1C26TMP-000123');
    expect(html).toContain('Điểm khớp: 96/100');
    expect(html).toContain('Duyệt &amp; Khớp');
    expect(html).toContain(`data-testid="approve-match-${ITEM_ID}-${DOC_ID}"`);
    expect(html).toContain('Ghi chú đối chiếu (chỉ đọc)');
    expect(html).toContain('Hoa don 000123 khop dung so tien va ngay chung tu.');
    expect(html).toContain('Sao chép tin nhắc Zalo');
    expect(html).toContain('Ghi nhận đã nhắc');
    expect(html).toContain('Đổi liên kết');
    expect(html).toContain('Thu hồi liên kết');
    expect(html).toContain('Hủy yêu cầu');
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('Ask Ly');
  });

  it('renders deterministic AI-off fallback note when Ly AI is off and still allows 1-click Approve & Match', () => {
    const html = renderPanel({
      locale: 'vi',
      initialExpandedRequestId: REQ_ACTIVE_ID,
      candidates: sampleCandidates({
        ai: 'off',
        text: null,
        fallbackText: 'He thong tim thay 1 chung tu khop chinh xac so tien.',
      }),
    });

    expect(html).toContain('Ghi chú đối chiếu tự động');
    expect(html).toContain('He thong tim thay 1 chung tu khop chinh xac so tien.');
    expect(html).not.toContain('Ghi chú đối chiếu (chỉ đọc)');
    expect(html).toContain('Duyệt &amp; Khớp');
    expect(html).not.toContain('Hỏi Ly');
  });

  it('hides write actions for read-only roles while keeping inspection and Zalo copy available', () => {
    const html = renderPanel({
      locale: 'vi',
      canManage: false,
      initialExpandedRequestId: REQ_ACTIVE_ID,
      candidates: sampleCandidates({ ai: 'off', text: null, fallbackText: null }),
    });

    expect(html).toContain('Vai trò hiện tại chỉ có quyền xem');
    expect(html).toContain('Sao chép tin nhắc Zalo');
    expect(html).not.toContain(`data-testid="approve-match-${ITEM_ID}-${DOC_ID}"`);
    expect(html).not.toContain(`data-testid="record-remind-${REQ_ACTIVE_ID}"`);
    expect(html).not.toContain(`data-testid="cancel-request-${REQ_ACTIVE_ID}"`);
  });

  it('renders English locale cleanly without hardcoded Vietnamese text or server cand.reason leakage (#10570)', () => {
    const html = renderPanel({
      locale: 'en',
      initialExpandedRequestId: REQ_ACTIVE_ID,
      candidates: sampleCandidates({ ai: 'off', text: null, fallbackText: '1 exact match found.' }),
    });

    expect(html).toContain('Document request tracking');
    expect(html).toContain('Approve &amp; Match');
    expect(html).toContain('Copy Zalo reminder');
    expect(html).toContain('Cancel request');
    expect(html).toContain(
      'Uploaded directly for this bank line, exact amount match, same date, invoice number matches, tax code matches.',
    );
    expect(html).not.toContain('Theo dõi yêu cầu chứng từ');
    expect(html).not.toContain('Duyệt &amp; Khớp');
    expect(html).not.toContain('Chứng từ tải lên trực tiếp cho dòng sao kê');
    expect(html).not.toContain('Ask Ly');
  });

  it('omits aria-controls on collapsed rows and sets it only when expanded (#10570)', () => {
    const collapsedHtml = renderPanel({ locale: 'vi', initialFilter: 'all', initialExpandedRequestId: null });
    expect(collapsedHtml).toContain(`data-testid="doc-request-toggle-${REQ_ACTIVE_ID}"`);
    expect(collapsedHtml).not.toContain(`aria-controls="doc-request-detail-${REQ_ACTIVE_ID}"`);

    const expandedHtml = renderPanel({
      locale: 'vi',
      initialFilter: 'all',
      initialExpandedRequestId: REQ_ACTIVE_ID,
      candidates: sampleCandidates({ ai: 'off', text: null, fallbackText: null }),
    });
    expect(expandedHtml).toContain(`aria-controls="doc-request-detail-${REQ_ACTIVE_ID}"`);
    expect(expandedHtml).toContain(`id="doc-request-detail-${REQ_ACTIVE_ID}"`);
    expect(expandedHtml).not.toContain(`aria-controls="doc-request-detail-${REQ_COMPLETED_ID}"`);
  });

  it('forwards finalFocus from PeekSheet to SheetContent using triggerRef (#10570)', () => {
    const connectedEl = { isConnected: true } as unknown as HTMLElement;
    const triggerRef = { current: connectedEl };
    renderPanel({ locale: 'vi', triggerRef });
    expect(typeof capturedSheet.finalFocus).toBe('function');
    const resolveFinalFocus = capturedSheet.finalFocus as () => HTMLElement | boolean;
    expect(resolveFinalFocus()).toBe(connectedEl);

    triggerRef.current = { isConnected: false } as unknown as HTMLElement;
    expect(resolveFinalFocus()).toBe(true);
  });

  it('replaces raw UUID fallback with localized label / partyName when invoice series and number are empty (#10570)', () => {
    const unnumbered = sampleCandidates({ ai: 'off', text: null, fallbackText: null });
    unnumbered.items[0]!.candidates[0] = {
      ...unnumbered.items[0]!.candidates[0]!,
      invoiceSeries: '',
      invoiceNumber: '',
      fileSource: 'general_upload',
      amountMatch: 'near',
      amountVariance: '11000',
      daysDiff: 2,
      dateMatch: true,
      taxCodeMatch: false,
      invoiceNumberMatch: false,
    };

    const enHtml = renderPanel({ locale: 'en', initialExpandedRequestId: REQ_ACTIVE_ID, candidates: unnumbered });
    expect(enHtml).toContain('No invoice number');
    expect(enHtml).toContain('aria-label="Approve and match invoice Cong ty TNHH Minh Phat for line');
    expect(enHtml).not.toContain(`>${DOC_ID}<`);
    expect(enHtml).toContain('From general uploaded files, amount variance of');
    expect(enHtml).toContain('2 days apart.');

    const viHtml = renderPanel({ locale: 'vi', initialExpandedRequestId: REQ_ACTIVE_ID, candidates: unnumbered });
    expect(viHtml).toContain('Chưa có số hóa đơn');
    expect(viHtml).not.toContain(`>${DOC_ID}<`);
    expect(viHtml).toContain('Chứng từ từ thư mục tải lên chung, lệch số tiền');
    expect(viHtml).toContain('cách 2 ngày.');
  });

  it('formats manual-check fallback reason when no structured match signals are present (#10570)', () => {
    const stubT = ((key: string) => key) as unknown as Parameters<typeof formatCandidateMatchReason>[1];
    expect(
      formatCandidateMatchReason(
        {
          fileSource: 'extracted_books',
          amountMatch: 'none',
          amountVariance: '0',
          daysDiff: 10,
          dateMatch: false,
          taxCodeMatch: false,
          invoiceNumberMatch: false,
        },
        stubT,
        (v) => v,
      ),
    ).toBe('matchReasons.manualCheck');
  });

  it('filters requests by status and builds reminder copy text with fallback clipboard helper', async () => {
    expect(filterDocumentRequests(sampleRows, 'all')).toHaveLength(3);
    expect(filterDocumentRequests(sampleRows, 'active').map((r) => r.id)).toEqual([REQ_ACTIVE_ID]);
    expect(filterDocumentRequests(sampleRows, 'completed').map((r) => r.id)).toEqual([REQ_COMPLETED_ID]);
    expect(filterDocumentRequests(sampleRows, 'cancelled').map((r) => r.id)).toEqual([REQ_CANCELLED_ID]);

    const tokenUrl = `https://app.ludy.vn/-/doc-upload#${'a'.repeat(43)}`;
    expect(buildReminderCopyText('Reminder text', tokenUrl)).toBe(`Reminder text\n${tokenUrl}`);
    expect(buildReminderCopyText(`Reminder ${tokenUrl}`, tokenUrl)).toBe(`Reminder ${tokenUrl}`);

    const writeText = vi.fn().mockResolvedValue(undefined);
    expect(await copyWithFallback('hello', { clipboard: { writeText } })).toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello');

    const failClipboard = { writeText: vi.fn().mockRejectedValue(new Error('denied')) };
    expect(await copyWithFallback('hello', { clipboard: failClipboard, execCopy: () => true })).toBe(true);
    expect(await copyWithFallback('hello', { clipboard: failClipboard, execCopy: () => false })).toBe(false);
  });

  it('invalidates document request, bank, books health, and Wave 8 deterministic base queries after mutations (#11233)', async () => {
    const spy = vi.spyOn(cache.current, 'invalidateQueries').mockResolvedValue(undefined);
    await invalidateDocumentRequestQueries(cache.current);
    const keys = spy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['financeDocumentRequests', 'list']));
    expect(keys).toContain(JSON.stringify(['financeDocumentRequests', 'byBankLines']));
    expect(keys).toContain(JSON.stringify(['financeDocumentRequests', 'matchCandidates']));
    expect(keys).toContain(JSON.stringify(['financeBooksHealth', 'summary']));
    expect(keys).toContain(JSON.stringify(['financeMonthEnd', 'citEvidenceChecklist']));
    expect(keys).toContain(JSON.stringify(['financeMonthEnd', 'tbSupportingRollForward']));
    expect(keys).toContain(JSON.stringify(['financeMonthEnd', 'taxAuditDossierPreview']));
    expect(keys).toContain(JSON.stringify(['bank', 'lines']));
    expect(keys).toContain(JSON.stringify(['bank', 'matchGroups']));
    // Never invalidate AI summary/readiness keys directly.
    expect(keys).not.toContain(JSON.stringify(['financeMonthEnd', 'citEvidenceSummary']));
    expect(keys).not.toContain(JSON.stringify(['financeMonthEnd', 'taxAuditDossierReadiness']));
    spy.mockRestore();
  });
});

describe('DocumentRequestListPanel banner scrollIntoView (#10570)', () => {
  const dom = createScopedDomHarness();
  const scrollCalls: Array<{ testId: string | null; arg: unknown }> = [];
  let originalScrollIntoView: unknown;

  beforeEach(() => {
    setActiveLocale('vi');
    scrollCalls.length = 0;
    mockRpc.approveMatch.mockReset();
    mockRpc.linkRotate.mockReset();
    dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    originalScrollIntoView = (FakeDomNode.prototype as unknown as Record<string, unknown>).scrollIntoView;
    (FakeDomNode.prototype as unknown as Record<string, unknown>).scrollIntoView = function (
      this: FakeDomNode,
      arg?: unknown,
    ) {
      scrollCalls.push({ testId: this.getAttribute('data-testid'), arg });
    };
  });

  afterEach(async () => {
    if (originalScrollIntoView === undefined) {
      delete (FakeDomNode.prototype as unknown as Record<string, unknown>).scrollIntoView;
    } else {
      (FakeDomNode.prototype as unknown as Record<string, unknown>).scrollIntoView = originalScrollIntoView;
    }
    await dom.teardownScopedDom();
  });

  it('scrolls approveFeedback and panelError banners into view when they become non-null', async () => {
    cache.current.clear();
    const invalidateSpy = vi.spyOn(cache.current, 'invalidateQueries').mockResolvedValue(undefined);
    cache.current.setQueryData(['financeDocumentRequests', 'list'], sampleRows);
    cache.current.setQueryData(
      ['financeDocumentRequests', 'matchCandidates', REQ_ACTIVE_ID],
      sampleCandidates({ ai: 'off', text: null, fallbackText: null }),
    );
    mockRpc.approveMatch
      .mockResolvedValueOnce({
        requestId: REQ_ACTIVE_ID,
        outcome: 'matched',
        requestCompleted: false,
      })
      .mockRejectedValueOnce(new Error('Match failed'));

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={cache.current}>
            <I18nProvider>
              <DocumentRequestListPanel
                slug="demo"
                legalEntityId={ENTITY_ID}
                open
                onOpenChange={() => {}}
                canManage
                initialExpandedRequestId={REQ_ACTIVE_ID}
                initialFilter="all"
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      const rootNode = container as unknown as FakeDomNode;
      const approveBtn = rootNode.querySelector(`[data-testid="approve-match-${ITEM_ID}-${DOC_ID}"]`) as FakeDomNode | null;
      expect(approveBtn).not.toBeNull();

      // First click succeeds -> approveFeedback banner scrolls into view.
      await act(async () => {
        approveBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(scrollCalls).toContainEqual({
        testId: `doc-request-match-feedback-${REQ_ACTIVE_ID}`,
        arg: { behavior: 'smooth', block: 'nearest' },
      });

      // Second click rejects -> panelError banner scrolls into view.
      const retryBtn = rootNode.querySelector(`[data-testid="approve-match-${ITEM_ID}-${DOC_ID}"]`) as FakeDomNode | null;
      expect(retryBtn).not.toBeNull();
      await act(async () => {
        retryBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(scrollCalls).toContainEqual({
        testId: 'doc-request-panel-error',
        arg: { behavior: 'smooth', block: 'nearest' },
      });
    } finally {
      invalidateSpy.mockRestore();
      await act(async () => {
        root.unmount();
      });
    }
  });
});
