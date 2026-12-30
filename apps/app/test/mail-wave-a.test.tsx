// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave A Ludy Mail features (#13801):
// 1. Attachment preview MIME & magic-byte safety (HTML/SVG/XML/spoofed payloads blocked, PDF/raster allowed)
// 2. CSP-safe pdf.js <canvas> PDF preview (zero <iframe>, multi-page + zoom) & raster image zoom
// 3. Undo Send single-shot cancel / flush / timer expiry / dispose, metadata merge, and isolated failed-send store
// 4. Contact autocomplete deduplication, Vietnamese diacritic folding, ranking & exclusion
// 5. MailComposer autocomplete keyboard/Enter behavior (valid typed email never overwritten by substring match)
// 6. MailThreadList Select All (partial indeterminate / full uncheck) & desktop hover quick actions
import { act, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IntlProvider } from 'use-intl';

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      h(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? h('div', null, children) : null),
    DialogContent: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
  };
});

const mockRenderPage = vi.fn(async () => ({ width: 600, height: 800 }));
const mockDestroy = vi.fn(async () => undefined);
vi.mock('../src/lib/sign-pdf.ts', () => ({
  loadPdfDocument: vi.fn(async () => ({
    pageCount: 2,
    getPageSize: async () => ({ width: 600, height: 800 }),
    renderPage: mockRenderPage,
    destroy: mockDestroy,
  })),
}));

import {
  MailAttachmentPreviewDialog,
  base64ToBytes,
  classifyAttachmentPreview,
  verifyAttachmentMagicBytes,
} from '../src/components/mail/mail-attachment-preview.tsx';
import { MailComposer } from '../src/components/mail/mail-composer.tsx';
import {
  buildMailContactSuggestions,
  filterMailContactSuggestions,
  mergeMailContactSuggestions,
  type MailContactSuggestion,
} from '../src/components/mail/mail-contact-suggestions.ts';
import { MailRecipientSearchContext } from '../src/components/mail/mail-recipient-search-context.ts';
import { MailThreadList } from '../src/components/mail/mail-thread-list.tsx';
import {
  createUndoSendController,
  deleteFailedUndoSendForOrg,
  getFailedUndoSendsForOrg,
  mergeDraftWithSavedMetadata,
  pickNewerSavedDraft,
  remainingUndoSeconds,
  removeFailedUndoSend,
  saveFailedUndoSendForOrg,
  upsertFailedUndoSend,
} from '../src/components/mail/mail-undo-send.ts';
import type { MailComposerDraft, MailThreadSummaryView } from '../src/components/mail/types.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function pressKey(node: FakeDomNode, key: string): void {
  node.dispatchEvent({ type: 'keydown', key, bubbles: true, cancelable: true });
}

function makeFakeTimers() {
  let nowMs = 1_000_000;
  let nextId = 1;
  const tasks = new Map<number, { fn: () => void; at: number }>();
  return {
    timers: {
      now: () => nowMs,
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextId++;
        tasks.set(id, { fn, at: nowMs + ms });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (handle: ReturnType<typeof setTimeout>) => {
        tasks.delete(handle as unknown as number);
      },
    },
    advanceBy(ms: number) {
      nowMs += ms;
      for (const [id, task] of Array.from(tasks.entries())) {
        if (task.at <= nowMs) {
          tasks.delete(id);
          task.fn();
        }
      }
    },
    pendingCount: () => tasks.size,
  };
}

const SAMPLE_THREADS: MailThreadSummaryView[] = [
  {
    id: 't-1',
    mailboxId: 'mb-1',
    subject: 'Báo giá tháng 12',
    snippet: 'Gửi anh báo giá mới nhất.',
    participants: [{ address: 'khach@example.com', name: 'Trần Bình' }],
    lastMessageAt: '2026-12-29T08:00:00.000Z',
    messageCount: 2,
    unreadCount: 1,
    isFlagged: false,
    isImportant: false,
    hasAttachments: true,
    hasInvoiceCandidate: true,
    labels: [],
  },
  {
    id: 't-2',
    mailboxId: 'mb-1',
    subject: 'Hợp đồng dịch vụ',
    snippet: 'Anh kiểm tra điều khoản giúp em.',
    participants: [{ address: 'phaply@example.com', name: 'Lê Hoa' }],
    lastMessageAt: '2026-12-29T07:00:00.000Z',
    messageCount: 1,
    unreadCount: 0,
    isFlagged: true,
    isImportant: false,
    hasAttachments: false,
    hasInvoiceCandidate: false,
    labels: [],
  },
];

const EMPTY_DRAFT: MailComposerDraft = {
  draftId: null,
  threadId: null,
  mode: 'new',
  replyToMessageId: null,
  to: [],
  cc: [],
  bcc: [],
  subject: '',
  bodyText: '',
  attachments: [],
  signatureId: null,
  draftVersion: 1,
  draftContentHash: '',
  visibility: 'author_only',
};

describe('Mail Wave A attachment preview safety (#13801)', () => {
  it('allows safe PDF and raster image MIME types', () => {
    expect(classifyAttachmentPreview('application/pdf', 'hoa-don.pdf')).toBe('pdf');
    expect(classifyAttachmentPreview('application/pdf; charset=binary', 'report.pdf')).toBe('pdf');
    expect(classifyAttachmentPreview('image/png', 'photo.png')).toBe('image');
    expect(classifyAttachmentPreview('image/jpeg', 'photo.jpg')).toBe('image');
    expect(classifyAttachmentPreview('image/webp', 'banner.webp')).toBe('image');
    expect(classifyAttachmentPreview('image/gif', 'anim.gif')).toBe('image');
    expect(classifyAttachmentPreview('application/octet-stream', 'scan.pdf')).toBe('pdf');
    expect(classifyAttachmentPreview('', 'receipt.PNG')).toBe('image');
  });

  it('blocks HTML, SVG, XML, JS, CSS and spoofed extensions from inline preview', () => {
    expect(classifyAttachmentPreview('text/html', 'invoice.html')).toBe('download_only');
    expect(classifyAttachmentPreview('text/html; charset=utf-8', 'invoice.pdf')).toBe('download_only');
    expect(classifyAttachmentPreview('application/xhtml+xml', 'page.xhtml')).toBe('download_only');
    expect(classifyAttachmentPreview('image/svg+xml', 'logo.svg')).toBe('download_only');
    expect(classifyAttachmentPreview('image/png', 'evil.svg')).toBe('download_only');
    expect(classifyAttachmentPreview('image/jpeg', 'evil.html')).toBe('download_only');
    expect(classifyAttachmentPreview('application/pdf', 'evil.svgz')).toBe('download_only');
    expect(classifyAttachmentPreview('text/xml', 'einvoice.xml')).toBe('download_only');
    expect(classifyAttachmentPreview('application/javascript', 'run.js')).toBe('download_only');
    expect(classifyAttachmentPreview('application/zip', 'archive.zip')).toBe('download_only');
  });

  it('verifies magic bytes and rejects spoofed HTML/SVG payloads disguised as PDF or PNG', () => {
    const pdfBytes = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n');
    expect(verifyAttachmentMagicBytes('pdf', pdfBytes)).toBe('application/pdf');

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    expect(verifyAttachmentMagicBytes('image', pngBytes)).toBe('image/png');

    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00]);
    expect(verifyAttachmentMagicBytes('image', jpegBytes)).toBe('image/jpeg');

    const gifBytes = new TextEncoder().encode('GIF89a...');
    expect(verifyAttachmentMagicBytes('image', gifBytes)).toBe('image/gif');

    const webpBytes = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    ]);
    expect(verifyAttachmentMagicBytes('image', webpBytes)).toBe('image/webp');

    const spoofedHtml = new TextEncoder().encode('<html><script>alert(1)</script></html>');
    expect(verifyAttachmentMagicBytes('pdf', spoofedHtml)).toBeNull();
    expect(verifyAttachmentMagicBytes('image', spoofedHtml)).toBeNull();

    const spoofedSvg = new TextEncoder().encode('<svg onload=alert(1)></svg>');
    expect(verifyAttachmentMagicBytes('image', spoofedSvg)).toBeNull();

    const decoded = base64ToBytes(btoa('%PDF-1.4'));
    expect(verifyAttachmentMagicBytes('pdf', decoded)).toBe('application/pdf');
  });
});

describe('Mail Wave A Undo Send controller & recovery helpers (#13801)', () => {
  it('cancels before delay with zero flushes and ignores repeated cancel/flush', () => {
    const fake = makeFakeTimers();
    const onFlush = vi.fn();
    const onCancel = vi.fn();

    const controller = createUndoSendController({
      payload: { subject: 'Hello' },
      delayMs: 6_000,
      onFlush,
      onCancel,
      timers: fake.timers,
    });

    expect(controller.status()).toBe('pending');
    expect(remainingUndoSeconds(controller.entry.sendAt, fake.timers.now())).toBe(6);

    fake.advanceBy(2_500);
    expect(controller.remainingSeconds()).toBe(4);
    expect(onFlush).not.toHaveBeenCalled();

    expect(controller.cancel()).toBe(true);
    expect(controller.cancel()).toBe(false);
    expect(controller.flush()).toBe(false);
    expect(controller.status()).toBe('cancelled');
    expect(fake.pendingCount()).toBe(0);

    fake.advanceBy(10_000);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledWith({ subject: 'Hello' });
    expect(onFlush).not.toHaveBeenCalled();
  });

  it('flushes once on timer expiry, Send Now, or dispose (never silently drops)', () => {
    const fake1 = makeFakeTimers();
    const onFlush1 = vi.fn();
    const onCancel1 = vi.fn();
    const ctrl1 = createUndoSendController({
      payload: 'expire',
      delayMs: 6_000,
      onFlush: onFlush1,
      onCancel: onCancel1,
      timers: fake1.timers,
    });
    fake1.advanceBy(6_000);
    expect(ctrl1.status()).toBe('flushed');
    expect(ctrl1.cancel()).toBe(false);
    expect(onFlush1).toHaveBeenCalledTimes(1);
    expect(onCancel1).not.toHaveBeenCalled();

    const fake2 = makeFakeTimers();
    const onFlush2 = vi.fn();
    const ctrl2 = createUndoSendController({
      payload: 'now',
      delayMs: 6_000,
      onFlush: onFlush2,
      onCancel: vi.fn(),
      timers: fake2.timers,
    });
    expect(ctrl2.flush()).toBe(true);
    expect(ctrl2.flush()).toBe(false);
    expect(fake2.pendingCount()).toBe(0);
    expect(onFlush2).toHaveBeenCalledTimes(1);
    expect(onFlush2).toHaveBeenCalledWith('now');

    const fake3 = makeFakeTimers();
    const onFlush3 = vi.fn();
    const ctrl3 = createUndoSendController({
      payload: 'unmount',
      delayMs: 6_000,
      onFlush: onFlush3,
      onCancel: vi.fn(),
      timers: fake3.timers,
    });
    ctrl3.dispose();
    ctrl3.dispose();
    expect(onFlush3).toHaveBeenCalledTimes(1);
    expect(onFlush3).toHaveBeenCalledWith('unmount');
  });

  it('merges newer server-saved draft metadata when restoring after Undo or failure', () => {
    const merged = mergeDraftWithSavedMetadata(
      {
        ...EMPTY_DRAFT,
        subject: 'Draft v1',
        draftId: null,
        draftVersion: 1,
        draftContentHash: '',
        visibility: 'shared',
        confirmedVisibility: 'author_only',
      },
      {
        draftId: 'msg-saved-1',
        threadId: 'th-saved-1',
        draftVersion: 3,
        draftContentHash: 'hash-v3',
        confirmedVisibility: 'shared',
        attachments: [
          { id: 'att-1', filename: 'a.pdf', contentType: 'application/pdf', sizeBytes: 1200 },
        ],
      },
    );
    expect(merged.draftId).toBe('msg-saved-1');
    expect(merged.threadId).toBe('th-saved-1');
    expect(merged.draftVersion).toBe(3);
    expect(merged.draftContentHash).toBe('hash-v3');
    expect(merged.confirmedVisibility).toBe('shared');
    expect(merged.attachments.map((a) => a.id)).toEqual(['att-1']);

    // An older saved snapshot must not regress confirmedVisibility.
    const olderIgnored = mergeDraftWithSavedMetadata(
      {
        ...EMPTY_DRAFT,
        draftId: 'msg-saved-1',
        draftVersion: 4,
        draftContentHash: 'hash-v4',
        visibility: 'author_only',
        confirmedVisibility: 'shared',
      },
      {
        draftId: 'msg-saved-1',
        threadId: 'th-saved-1',
        draftVersion: 2,
        draftContentHash: 'hash-v2',
        confirmedVisibility: 'author_only',
        attachments: [],
      },
    );
    expect(olderIgnored.confirmedVisibility).toBe('shared');

    const newerWithoutVisibility = mergeDraftWithSavedMetadata(
      {
        ...EMPTY_DRAFT,
        draftId: 'msg-saved-1',
        draftVersion: 1,
        draftContentHash: 'hash-v1',
        visibility: 'shared',
        confirmedVisibility: 'shared',
      },
      {
        draftId: 'msg-saved-1',
        threadId: 'th-saved-1',
        draftVersion: 2,
        draftContentHash: 'hash-v2',
        attachments: [],
      },
    );
    expect(newerWithoutVisibility.confirmedVisibility).toBe('shared');

    const newerSession = pickNewerSavedDraft(
      { draftId: 'msg-1', threadId: 'th-1', draftVersion: 2, draftContentHash: 'h2', attachments: [] },
      { draftId: 'msg-1', threadId: 'th-1', draftVersion: 4, draftContentHash: 'h4', attachments: [] },
    );
    expect(newerSession?.draftVersion).toBe(4);
    const newerToken = pickNewerSavedDraft(
      { draftId: 'msg-1', threadId: 'th-1', draftVersion: 5, draftContentHash: 'h5', attachments: [] },
      { draftId: 'msg-1', threadId: 'th-1', draftVersion: 4, draftContentHash: 'h4', attachments: [] },
    );
    expect(newerToken?.draftVersion).toBe(5);
  });

  it('keeps failed background sends isolated and removes only explicit id', () => {
    let list = upsertFailedUndoSend([], {
      id: 10,
      mailboxId: 'mb-1',
      subject: 'Invoice',
      errorMessage: 'Network error',
      meta: { draft: EMPTY_DRAFT },
    });
    list = upsertFailedUndoSend(list, {
      id: 11,
      mailboxId: 'mb-1',
      subject: 'Quote',
      errorMessage: 'Timeout',
      meta: { draft: EMPTY_DRAFT },
    });
    expect(list).toHaveLength(2);
    list = removeFailedUndoSend(list, 10);
    expect(list.map((i) => i.id)).toEqual([11]);

    // User+org scoped persistent store isolates org A vs org B AND user 1 vs user 2 across route unmounts.
    saveFailedUndoSendForOrg('user-1', 'org-a', {
      id: 99,
      mailboxId: 'mb-a',
      subject: 'Org A invoice',
      errorMessage: 'Offline',
      meta: { draft: EMPTY_DRAFT },
    });
    expect(getFailedUndoSendsForOrg('user-1', 'org-a').map((i) => i.id)).toEqual([99]);
    expect(getFailedUndoSendsForOrg('user-2', 'org-a')).toEqual([]);
    expect(getFailedUndoSendsForOrg('user-1', 'org-b')).toEqual([]);
    expect(getFailedUndoSendsForOrg(null, 'org-a')).toEqual([]);
    deleteFailedUndoSendForOrg('user-1', 'org-a', 99);
    expect(getFailedUndoSendsForOrg('user-1', 'org-a')).toEqual([]);
  });
});

describe('Mail Wave A contact autocomplete helpers (#13801)', () => {
  it('merges org members, CRM contacts, and recent senders with deduplication and priority', () => {
    const list = buildMailContactSuggestions({
      members: [{ email: 'An@example.com', displayName: 'Nguyễn An' }],
      crmContacts: [
        { email: 'an@example.com', name: 'CRM duplicate' },
        { email: 'binh@example.com', name: 'Trần Bình' },
        { email: 'not-an-email', name: 'Invalid' },
      ],
      recentParticipants: [
        { address: 'binh@example.com', name: 'Recent Bình' },
        { address: 'cuong@example.org', name: 'Lê Cường' },
      ],
    });

    expect(list).toEqual([
      { email: 'an@example.com', name: 'Nguyễn An', source: 'member' },
      { email: 'binh@example.com', name: 'Trần Bình', source: 'crm' },
      { email: 'cuong@example.org', name: 'Lê Cường', source: 'recent' },
    ]);
  });

  it('supports Vietnamese diacritic-insensitive matching and excludes existing recipients', () => {
    const suggestions = buildMailContactSuggestions({
      members: [{ email: 'an@example.com', displayName: 'Nguyễn Văn Ân' }],
      crmContacts: [{ email: 'binh@example.com', name: 'Đặng Bình' }],
      recentParticipants: [{ address: 'hoa@example.net', name: 'Lê Hoa' }],
    });

    const matches = filterMailContactSuggestions(suggestions, 'dang', []);
    expect(matches.map((m) => m.email)).toEqual(['binh@example.com']);

    const excluded = filterMailContactSuggestions(suggestions, 'binh', ['BINH@EXAMPLE.COM']);
    expect(excluded).toEqual([]);

    const afterComma = filterMailContactSuggestions(suggestions, 'other@example.org, hoa', []);
    expect(afterComma.map((m) => m.email)).toEqual(['hoa@example.net']);
  });

  it('finds a full name typed without its middle name, only when every typed word starts a word (#14002)', () => {
    const suggestions = buildMailContactSuggestions({
      crmContacts: [
        { email: 'a1@example.com', name: 'Nguyễn Văn An' },
        { email: 'b2@example.com', name: 'Nguyễn Thị Lan' },
      ],
    });
    const emails = (typed: string) => filterMailContactSuggestions(suggestions, typed).map((m) => m.email);
    expect(emails('nguyen an')).toEqual(['a1@example.com']);
    expect(emails('An Nguyễn')).toEqual(['a1@example.com']);
    expect(emails('nguyen binh')).toEqual([]);
  });

  it('adds server results without repeating a loaded contact (#14002)', () => {
    const loaded = [{ email: 'an@example.com', name: 'Nguyễn An', source: 'member' as const }];
    const merged = mergeMailContactSuggestions(loaded, [
      { email: 'an@example.com', name: 'CRM An', source: 'crm' },
      { email: 'xa@example.com', name: 'Khách Xa', source: 'crm' },
    ]);
    expect(merged.map((m) => `${m.source}:${m.email}`)).toEqual(['member:an@example.com', 'crm:xa@example.com']);
    expect(mergeMailContactSuggestions(loaded, [])).toBe(loaded);

    const recent = mergeMailContactSuggestions(
      [{ email: 'kh@example.com', name: null, source: 'recent' }],
      [{ email: 'kh@example.com', name: 'Nguyễn Văn Khách', source: 'crm' }],
    );
    expect(filterMailContactSuggestions(recent, 'nguyen')).toEqual([
      { email: 'kh@example.com', name: 'Nguyễn Văn Khách', source: 'crm' },
    ]);
  });
});

describe('Mail Wave A mounted DOM behavior (#13801)', () => {
  const harness = createScopedDomHarness();

  afterEach(async () => {
    mockRenderPage.mockClear();
    mockDestroy.mockClear();
    await harness.teardownScopedDom();
  });

  function createContainer() {
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    return { container, root };
  }

  it('blocks inline rendering of HTML/SVG inside MailAttachmentPreviewDialog', async () => {
    const { container, root } = createContainer();
    const onDownload = vi.fn();

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <MailAttachmentPreviewDialog
            open
            attachment={{
              id: 'att-svg',
              filename: 'diagram.svg',
              contentType: 'image/svg+xml',
              sizeBytes: 1200,
            }}
            previewKind="image"
            blobUrl="blob:fake-url"
            onOpenChange={() => undefined}
            onDownload={onDownload}
          />
        </IntlProvider>,
      );
    });

    expect(container.querySelector('[data-testid="mail-attachment-preview-image"]')).toBeNull();
    expect(container.querySelector('[data-testid="mail-attachment-preview-pdf"]')).toBeNull();
    expect(container.querySelector('[data-testid="mail-attachment-preview-blocked"]')).not.toBeNull();

    const downloadBtn = container.querySelector('[data-testid="mail-attachment-preview-download-btn"]');
    expect(downloadBtn).not.toBeNull();
    await act(async () => {
      clickNode(downloadBtn!);
    });
    expect(onDownload).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
  });

  it('renders safe PDF with pdf.js canvas (no iframe) and safe PNG with zoom controls', async () => {
    const { container, root } = createContainer();
    const pdfBytes = new Uint8Array(new TextEncoder().encode('%PDF-1.7\n'));

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <MailAttachmentPreviewDialog
            open
            attachment={{
              id: 'att-pdf',
              filename: 'hoa-don.pdf',
              contentType: 'application/pdf',
              sizeBytes: 4096,
            }}
            previewKind="pdf"
            blobUrl={null}
            pdfBytes={pdfBytes}
            onOpenChange={() => undefined}
            onDownload={() => undefined}
          />
        </IntlProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const canvas = container.querySelector('[data-testid="mail-attachment-preview-pdf"]');
    expect(canvas).not.toBeNull();
    expect(canvas?.tagName).toBe('CANVAS');
    expect(container.querySelector('iframe')).toBeNull();

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <MailAttachmentPreviewDialog
            open
            attachment={{
              id: 'att-png',
              filename: 'receipt.png',
              contentType: 'image/png',
              sizeBytes: 2048,
            }}
            previewKind="image"
            blobUrl="blob:png-url"
            onOpenChange={() => undefined}
            onDownload={() => undefined}
          />
        </IntlProvider>,
      );
    });

    expect(container.querySelector('[data-testid="mail-attachment-preview-image"]')).not.toBeNull();
    const zoomIn = container.querySelector('[data-testid="mail-attachment-preview-zoom-in"]')!;
    const zoomReset = container.querySelector('[data-testid="mail-attachment-preview-zoom-reset"]')!;
    expect(zoomReset.textContent).toBe('100%');
    await act(async () => {
      clickNode(zoomIn);
    });
    expect(zoomReset.textContent).toBe('125%');

    await act(async () => {
      root.unmount();
    });
  });

  it('commits valid typed email even when it is a substring of a suggestion, and selects via ArrowDown+Enter', async () => {
    const { container, root } = createContainer();

    await act(async () => {
      root.render(
        <MailComposer
          initialDraft={EMPTY_DRAFT}
          contactSuggestions={[
            { email: 'lan@example.com', name: 'Trần Lan', source: 'crm' },
            { email: 'an@example.org', name: 'Nguyễn An', source: 'member' },
          ]}
          onSend={() => undefined}
        />,
      );
    });

    const toInput = container.querySelector('[data-testid="mail-composer-to-input"]')!;

    // Typing "an@example.com" when "lan@example.com" matches as a substring MUST commit "an@example.com" on Enter!
    await act(async () => {
      toInput.dispatchEvent({ type: 'focus', bubbles: true });
      setInputValue(toInput, 'an@example.com');
    });
    await act(async () => {
      pressKey(toInput, 'Enter');
    });
    expect(container.querySelector('[data-testid="mail-chip-to-an@example.com"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mail-chip-to-lan@example.com"]')).toBeNull();

    // Explicit ArrowDown + Enter selects the suggestion.
    await act(async () => {
      setInputValue(toInput, 'an');
    });
    expect(container.querySelector('[data-testid="mail-composer-to-suggestions"]')).not.toBeNull();
    await act(async () => {
      pressKey(toInput, 'ArrowDown');
    });
    await act(async () => {
      pressKey(toInput, 'Enter');
    });
    expect(container.querySelector('[data-testid="mail-chip-to-an@example.org"]')).not.toBeNull();

    // Picking a suggestion after a comma preserves the leading valid email.
    await act(async () => {
      setInputValue(toInput, 'truoc@example.net, lan');
    });
    await act(async () => {
      pressKey(toInput, 'ArrowDown');
    });
    await act(async () => {
      pressKey(toInput, 'Enter');
    });
    expect(container.querySelector('[data-testid="mail-chip-to-truoc@example.net"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mail-chip-to-lan@example.com"]')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it('keeps the highlighted person when a server result arrives late (#14002)', async () => {
    const { container, root } = createContainer();
    const onTokenChange = vi.fn();
    const renderWith = (found: MailContactSuggestion[]) =>
      act(async () => {
        root.render(
          <MailRecipientSearchContext.Provider value={{ onTokenChange, found }}>
            <MailComposer
              initialDraft={EMPTY_DRAFT}
              contactSuggestions={[{ email: 'hoa.z@example.com', name: 'Hoa Z', source: 'crm' }]}
              onSend={() => undefined}
            />
          </MailRecipientSearchContext.Provider>,
        );
      });

    await renderWith([]);
    const toInput = container.querySelector('[data-testid="mail-composer-to-input"]')!;
    await act(async () => {
      toInput.dispatchEvent({ type: 'focus', bubbles: true });
      setInputValue(toInput, 'truoc@example.net, hoa');
    });
    expect(onTokenChange).toHaveBeenLastCalledWith('hoa');
    await act(async () => {
      pressKey(toInput, 'ArrowDown');
    });

    // "Hoa A" sorts before the highlighted "Hoa Z".
    await renderWith([{ email: 'hoa.a@example.com', name: 'Hoa A', source: 'crm' }]);
    expect(container.querySelector('[data-testid="mail-composer-to-suggestion-hoa.a@example.com"]')).not.toBeNull();
    await act(async () => {
      pressKey(toInput, 'Enter');
    });
    expect(container.querySelector('[data-testid="mail-chip-to-hoa.z@example.com"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mail-chip-to-hoa.a@example.com"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it('renders Select All checkbox and desktop hover quick actions on MailThreadList', async () => {
    const { container, root } = createContainer();
    const onToggleSelectAll = vi.fn();
    const onBulkArchive = vi.fn();
    const onBulkTrash = vi.fn();
    const onBulkMarkRead = vi.fn();

    await act(async () => {
      root.render(
        <MailThreadList
          folderTitle="Hộp thư đến"
          threads={SAMPLE_THREADS}
          selectedThreadId={null}
          selectedIds={['t-1']}
          searchQuery=""
          quickFilter="all"
          onSearchChange={() => undefined}
          onQuickFilterChange={() => undefined}
          onSelectThread={() => undefined}
          onToggleBulkSelect={() => undefined}
          onToggleSelectAll={onToggleSelectAll}
          onBulkArchive={onBulkArchive}
          onBulkTrash={onBulkTrash}
          onBulkMarkRead={onBulkMarkRead}
          onBulkMarkUnread={() => undefined}
        />,
      );
    });

    const selectAll = container.querySelector('[data-testid="mail-select-all-checkbox"]')!;
    expect(selectAll.getAttribute('aria-checked')).toBe('mixed');
    const selectAllInput = selectAll.parentNode!.querySelectorAll('input').find((el) => el.type === 'checkbox')!;
    expect(selectAllInput).not.toBeNull();

    await act(async () => {
      selectAllInput.checked = true;
      clickNode(selectAllInput);
    });
    expect(onToggleSelectAll).toHaveBeenCalledWith(true);

    await act(async () => {
      root.render(
        <MailThreadList
          folderTitle="Hộp thư đến"
          threads={SAMPLE_THREADS}
          selectedThreadId={null}
          selectedIds={['t-1', 't-2']}
          searchQuery=""
          quickFilter="all"
          onSearchChange={() => undefined}
          onQuickFilterChange={() => undefined}
          onSelectThread={() => undefined}
          onToggleBulkSelect={() => undefined}
          onToggleSelectAll={onToggleSelectAll}
          onBulkArchive={onBulkArchive}
          onBulkTrash={onBulkTrash}
          onBulkMarkRead={onBulkMarkRead}
          onBulkMarkUnread={() => undefined}
        />,
      );
    });
    const fullSelectAll = container.querySelector('[data-testid="mail-select-all-checkbox"]')!;
    expect(fullSelectAll.getAttribute('aria-checked')).toBe('true');
    const fullSelectAllInput = fullSelectAll.parentNode!.querySelectorAll('input').find((el) => el.type === 'checkbox')!;
    await act(async () => {
      fullSelectAllInput.checked = false;
      clickNode(fullSelectAllInput);
    });
    expect(onToggleSelectAll).toHaveBeenCalledWith(false);

    const quickArchive = container.querySelector('[data-testid="mail-thread-quick-archive-t-1"]')!;
    const quickTrash = container.querySelector('[data-testid="mail-thread-quick-trash-t-1"]')!;
    const quickRead = container.querySelector('[data-testid="mail-thread-quick-read-t-1"]')!;

    await act(async () => {
      clickNode(quickArchive);
      clickNode(quickTrash);
      clickNode(quickRead);
    });

    expect(onBulkArchive).toHaveBeenCalledWith(['t-1']);
    expect(onBulkTrash).toHaveBeenCalledWith(['t-1']);
    expect(onBulkMarkRead).toHaveBeenCalledWith(['t-1']);

    await act(async () => {
      root.unmount();
    });
  });
});
