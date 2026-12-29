// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave A Ludy Mail features (#13801):
// 1. Attachment preview MIME & magic-byte safety (HTML/SVG/XML/spoofed payloads blocked, PDF/raster allowed)
// 2. Undo Send single-shot cancel / flush / timer expiry / dispose guarantees
// 3. Contact autocomplete deduplication, Vietnamese diacritic folding, ranking & exclusion
// 4. MailComposer autocomplete keyboard/click UI + free-typed email fallback
// 5. MailThreadList Select All (none / partial indeterminate / all) & row hover quick actions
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

import {
  MAIL_PDF_PREVIEW_SANDBOX,
  MailAttachmentPreviewDialog,
  base64ToBytes,
  classifyAttachmentPreview,
  verifyAttachmentMagicBytes,
} from '../src/components/mail/mail-attachment-preview.tsx';
import { MailComposer } from '../src/components/mail/mail-composer.tsx';
import {
  buildMailContactSuggestions,
  filterMailContactSuggestions,
} from '../src/components/mail/mail-contact-suggestions.ts';
import { MailThreadList } from '../src/components/mail/mail-thread-list.tsx';
import {
  createUndoSendController,
  remainingUndoSeconds,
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
      for (const [id, task] of [...tasks.entries()]) {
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
    participants: [{ address: 'khach@acme.vn', name: 'Trần Bình' }],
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
    participants: [{ address: 'phaply@acme.vn', name: 'Lê Hoa' }],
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

  it('keeps PDF iframe sandbox free of allow-scripts + allow-same-origin combination', () => {
    expect(MAIL_PDF_PREVIEW_SANDBOX.includes('allow-scripts')).toBe(false);
    expect(MAIL_PDF_PREVIEW_SANDBOX.includes('allow-same-origin')).toBe(false);
  });
});

describe('Mail Wave A Undo Send controller (#13801)', () => {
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
});

describe('Mail Wave A contact autocomplete helpers (#13801)', () => {
  it('merges org members, CRM contacts, and recent senders with deduplication and priority', () => {
    const list = buildMailContactSuggestions({
      members: [{ email: 'An@CongTy.vn', displayName: 'Nguyễn An' }],
      crmContacts: [
        { email: 'an@congty.vn', name: 'CRM duplicate' },
        { email: 'binh@khach.vn', name: 'Trần Bình' },
        { email: 'not-an-email', name: 'Invalid' },
      ],
      recentParticipants: [
        { address: 'binh@khach.vn', name: 'Recent Bình' },
        { address: 'cuong@ncc.vn', name: 'Lê Cường' },
      ],
    });

    expect(list).toEqual([
      { email: 'an@congty.vn', name: 'Nguyễn An', source: 'member' },
      { email: 'binh@khach.vn', name: 'Trần Bình', source: 'crm' },
      { email: 'cuong@ncc.vn', name: 'Lê Cường', source: 'recent' },
    ]);
  });

  it('supports Vietnamese diacritic-insensitive matching and excludes existing recipients', () => {
    const suggestions = buildMailContactSuggestions({
      members: [{ email: 'an@congty.vn', displayName: 'Nguyễn Văn Ân' }],
      crmContacts: [{ email: 'binh@khach.vn', name: 'Đặng Bình' }],
      recentParticipants: [{ address: 'hoa@doi-tac.vn', name: 'Lê Hoa' }],
    });

    const matches = filterMailContactSuggestions(suggestions, 'dang', []);
    expect(matches.map((m) => m.email)).toEqual(['binh@khach.vn']);

    const excluded = filterMailContactSuggestions(suggestions, 'binh', ['BINH@KHACH.VN']);
    expect(excluded).toEqual([]);

    const afterComma = filterMailContactSuggestions(suggestions, 'other@x.vn, hoa', []);
    expect(afterComma.map((m) => m.email)).toEqual(['hoa@doi-tac.vn']);
  });
});

describe('Mail Wave A mounted DOM behavior (#13801)', () => {
  const harness = createScopedDomHarness();

  afterEach(async () => {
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

  it('renders safe PDF in a sandboxed iframe and safe PNG with zoom controls', async () => {
    const { container, root } = createContainer();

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
            blobUrl="blob:pdf-url"
            onOpenChange={() => undefined}
            onDownload={() => undefined}
          />
        </IntlProvider>,
      );
    });

    const iframe = container.querySelector('[data-testid="mail-attachment-preview-pdf"]');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('sandbox')).toBe(MAIL_PDF_PREVIEW_SANDBOX);
    expect(iframe?.getAttribute('referrerpolicy') ?? iframe?.getAttribute('referrerPolicy')).toBe('no-referrer');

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

  it('selects matching autocomplete suggestion via keyboard Enter and falls back to free-typed email', async () => {
    const { container, root } = createContainer();
    const onSend = vi.fn();

    await act(async () => {
      root.render(
        <MailComposer
          initialDraft={EMPTY_DRAFT}
          contactSuggestions={[
            { email: 'an@congty.vn', name: 'Nguyễn An', source: 'member' },
            { email: 'anh@khach.vn', name: 'Trần Anh', source: 'crm' },
          ]}
          onSend={onSend}
        />,
      );
    });

    const toInput = container.querySelector('[data-testid="mail-composer-to-input"]')!;
    await act(async () => {
      toInput.dispatchEvent({ type: 'focus', bubbles: true });
      setInputValue(toInput, 'an');
    });

    expect(container.querySelector('[data-testid="mail-composer-to-suggestions"]')).not.toBeNull();

    // Move to second option and commit with Enter.
    await act(async () => {
      pressKey(toInput, 'ArrowDown');
    });
    await act(async () => {
      pressKey(toInput, 'Enter');
    });

    expect(container.querySelector('[data-testid="mail-chip-to-anh@khach.vn"]')).not.toBeNull();

    // Free-typed email with no match still commits safely on Enter.
    await act(async () => {
      setInputValue(toInput, 'moi@external.example');
    });
    await act(async () => {
      pressKey(toInput, 'Enter');
    });

    expect(container.querySelector('[data-testid="mail-chip-to-moi@external.example"]')).not.toBeNull();

    // Picking a suggestion after a comma preserves the leading valid email.
    await act(async () => {
      setInputValue(toInput, 'truoc@doi-tac.vn, an');
    });
    await act(async () => {
      pressKey(toInput, 'Enter');
    });
    expect(container.querySelector('[data-testid="mail-chip-to-truoc@doi-tac.vn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mail-chip-to-an@congty.vn"]')).not.toBeNull();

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

    // Full selection clears all when toggled off.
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
