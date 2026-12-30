// SPDX-License-Identifier: AGPL-3.0-only
// Component and utility tests for Ludy Mail Slice 3a UI kit (3-pane workspace, sandboxed HTML reader,
// remote-image opt-in, composer validation & 409 DRAFT_CONFLICT, keyboard navigation, mobile drill-down,
// cross-mailbox tenancy isolation, and AI-off / AI-proposal invariants).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAIL_ACCOUNT_STATUS_LABELS,
  MAIL_AI_CATEGORY_LABELS,
  MAIL_FOLDER_LABELS,
  MAIL_MAX_RECIPIENTS,
  MAIL_SANDBOX_POLICY,
  MAIL_SHORTCUTS,
  MailComposer,
  MailFolderRail,
  MailMessageFrame,
  MailThreadList,
  MailThreadReader,
  MailWorkspace,
  differentReplyTo,
  formatAttachmentSize,
  formatMailAddress,
  formatMailTimestamp,
  formatParticipantLabel,
  isEditableKeyboardTarget,
  isSafePreviewUrl,
  isValidEmailAddress,
  normalizeEmailAddress,
  parseEmailInputList,
  resolvePreviewUrl,
  sanitizeAttachmentFilename,
  type MailAccountStatus,
  type MailAccountView,
  type MailAddress,
  type MailAiActionItem,
  type MailAiCategory,
  type MailAiReplyDraftProposal,
  type MailAttachmentView,
  type MailComposerAttachment,
  type MailComposerDraft,
  type MailComposerMode,
  type MailComposerProps,
  type MailComposerSendPayload,
  type MailDraftConflict,
  type MailDraftVisibility,
  type MailFolderKind,
  type MailFolderRailProps,
  type MailFolderView,
  type MailMemberRole,
  type MailMessageFrameProps,
  type MailMessageStatus,
  type MailMessageView,
  type MailMobilePane,
  type MailProvider,
  type MailQuickFilter,
  type MailScope,
  type MailSignatureOption,
  type MailSyncStatus,
  type MailThreadDetailView,
  type MailThreadListProps,
  type MailThreadReaderProps,
  type MailThreadSummaryView,
  type MailWorkspaceProps,
} from '../src/components/mail/index.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

// Install scoped DOM with oninput/onchange before importing react-dom/client so React 19 tracks controlled inputs.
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

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function pressKey(node: FakeDomNode, key: string, extra: Record<string, unknown> = {}): void {
  node.dispatchEvent({ type: 'keydown', key, bubbles: true, cancelable: true, ...extra });
}

const MAIL_COMPONENTS_DIR = fileURLToPath(new URL('../src/components/mail', import.meta.url));

const SAMPLE_MAILBOXES: MailAccountView[] = [
  {
    id: 'mb-personal',
    emailAddress: 'an@company.test',
    displayName: 'Nguyễn An',
    provider: 'gmail',
    scope: 'private',
    status: 'active',
    role: 'manager',
    unreadCount: 3,
    lastSyncedAt: '2026-12-28T03:00:00.000Z',
    signatureMarkdown: 'Trân trọng,\nNguyễn An',
  },
  {
    id: 'mb-sales',
    emailAddress: 'sales@company.test',
    displayName: 'Phòng Kinh doanh',
    provider: 'outlook',
    scope: 'shared',
    status: 'needs_reauth',
    role: 'viewer',
    unreadCount: 1,
  },
];

const SAMPLE_FOLDERS: MailFolderView[] = [
  { id: 'f-inbox', mailboxId: 'mb-personal', kind: 'inbox', name: 'Hộp thư đến', unreadCount: 3, sortOrder: 1 },
  { id: 'f-drafts', mailboxId: 'mb-personal', kind: 'drafts', name: 'Nháp', unreadCount: 1, sortOrder: 2 },
  { id: 'f-sent', mailboxId: 'mb-personal', kind: 'sent', name: 'Đã gửi', unreadCount: 0, sortOrder: 3 },
  { id: 'f-sales-inbox', mailboxId: 'mb-sales', kind: 'inbox', name: 'Hộp thư đến', unreadCount: 1, sortOrder: 1 },
];

const SAMPLE_ATTACHMENTS: MailAttachmentView[] = [
  {
    id: 'att-1',
    filename: '../../hd-001\u202e.xml',
    contentType: 'application/xml',
    sizeBytes: 24576,
    invoiceCandidate: true,
    financeFileId: null,
  },
  {
    id: 'att-2',
    filename: 'hop-dong-2026.pdf',
    contentType: 'application/pdf',
    sizeBytes: 2_621_440,
    invoiceCandidate: false,
    financeFileId: 'fin-file-1',
  },
];

const SAMPLE_MESSAGE_HTML: MailMessageView = {
  id: 'msg-1',
  threadId: 'th-1',
  mailboxId: 'mb-personal',
  direction: 'inbound',
  status: 'received',
  from: { address: 'khach@partner.example', name: 'Trần Bình' },
  to: [{ address: 'an@company.test', name: 'Nguyễn An' }],
  cc: [{ address: 'ketoan@company.test', name: 'Kế toán' }],
  subject: 'Báo giá Q1 và hóa đơn điện tử',
  sentAt: '2026-12-28T03:15:00.000Z',
  bodyText: 'Chào anh An, em gửi hóa đơn XML đính kèm.',
  htmlPreviewUrl: '/api/mail/message-preview?ticket=abc123',
  htmlPreviewWithImagesUrl: '/api/mail/message-preview?ticket=abc123&allowRemoteImages=1',
  hasRemoteImages: true,
  attachments: SAMPLE_ATTACHMENTS,
};

const SAMPLE_THREADS: MailThreadSummaryView[] = [
  {
    id: 'th-1',
    mailboxId: 'mb-personal',
    subject: 'Báo giá Q1 và hóa đơn điện tử',
    snippet: 'Chào anh An, em gửi hóa đơn XML đính kèm để kiểm tra.',
    participants: [{ address: 'khach@partner.example', name: 'Trần Bình' }],
    lastMessageAt: '2026-12-28T03:15:00.000Z',
    messageCount: 2,
    unreadCount: 1,
    isFlagged: false,
    isImportant: true,
    hasAttachments: true,
    hasInvoiceCandidate: true,
    labels: ['Khách VIP'],
    aiCategory: 'invoice',
    aiSummary: 'Khách hàng gửi hóa đơn điện tử Q1 cần đối chiếu công nợ.',
    aiActionItems: [{ id: 'act-1', title: 'Đưa hóa đơn vào Tài chính', dueHint: 'Hôm nay' }],
    aiTainted: true,
  },
  {
    id: 'th-2',
    mailboxId: 'mb-personal',
    subject: 'Lịch họp triển khai tuần này',
    snippet: 'Thứ Năm 10:00 họp trực tuyến chốt tiến độ.',
    participants: [{ address: 'minh@company.test', name: 'Lê Minh' }],
    lastMessageAt: '2026-12-28T02:10:00.000Z',
    messageCount: 1,
    unreadCount: 0,
    isFlagged: true,
    isImportant: false,
    hasAttachments: false,
    hasInvoiceCandidate: false,
    labels: [],
    aiCategory: 'internal',
  },
  {
    id: 'th-sales-1',
    mailboxId: 'mb-sales',
    subject: 'Yêu cầu báo giá gói doanh nghiệp',
    snippet: 'Khách hàng hỏi báo giá cho 25 nhân sự.',
    participants: [{ address: 'buyer@example.org', name: 'Phạm Lan' }],
    lastMessageAt: '2026-12-28T01:05:00.000Z',
    messageCount: 1,
    unreadCount: 1,
    isFlagged: false,
    isImportant: false,
    hasAttachments: false,
    hasInvoiceCandidate: false,
    labels: [],
  },
];

const SAMPLE_THREAD_DETAIL: MailThreadDetailView = {
  ...SAMPLE_THREADS[0]!,
  messages: [
    {
      ...SAMPLE_MESSAGE_HTML,
      id: 'msg-0',
      bodyText: 'Nhờ anh gửi thông tin xuất hóa đơn giúp em.',
      htmlPreviewUrl: null,
      htmlPreviewWithImagesUrl: null,
      hasRemoteImages: false,
      attachments: [],
      sentAt: '2026-12-27T08:00:00.000Z',
    },
    SAMPLE_MESSAGE_HTML,
  ],
  aiReplyDraft: {
    id: 'draft-ai-1',
    subject: 'Re: Báo giá Q1 và hóa đơn điện tử',
    bodyText: 'Cảm ơn Bình, bên mình đã nhận được hóa đơn và đang kiểm tra.',
    draftVersion: 1,
    draftContentHash: 'sha256:draft-ai-1',
    visibility: 'author_only',
    tainted: true,
  },
};

const SAMPLE_SIGNATURES: MailSignatureOption[] = [
  { id: 'sig-1', label: 'Chữ ký chuẩn', markdown: 'Trân trọng,\nNguyễn An\nCông ty ABC' },
  { id: 'sig-2', label: 'Chữ ký ngắn', markdown: 'Cảm ơn,\nAn' },
];

const SAMPLE_DRAFT: MailComposerDraft = {
  draftId: 'draft-1',
  mode: 'new',
  replyToMessageId: null,
  to: ['khach@partner.example'],
  cc: [],
  bcc: [],
  subject: 'Xác nhận báo giá',
  bodyText: 'Chào anh/chị,',
  attachments: [
    {
      id: 'c-att-1',
      filename: 'bao-gia.pdf',
      sizeBytes: 51200,
      contentType: 'application/pdf',
    },
  ],
  signatureId: 'sig-1',
  draftVersion: 2,
  draftContentHash: 'sha256:v2',
  visibility: 'author_only',
  tainted: false,
};

describe('Ludy Mail Slice 3a utilities and static security invariants', () => {
  it('validates email addresses in linear time and rejects header injection including angle-bracket smuggling', () => {
    expect(isValidEmailAddress('an@company.test')).toBe(true);
    expect(isValidEmailAddress('Nguyễn An <AN@Company.Test>')).toBe(true);
    expect(normalizeEmailAddress('Nguyễn An <AN@Company.Test>')).toBe('an@company.test');
    expect(isValidEmailAddress('not-an-email')).toBe(false);
    expect(isValidEmailAddress('bad\r\nBcc:evil@evil.invalid')).toBe(false);
    expect(isValidEmailAddress('Evil\r\nBcc: victim@example.com <attacker@evil.invalid>')).toBe(false);
    expect(isValidEmailAddress('foo <a@example.com> trailing')).toBe(false);
    expect(isValidEmailAddress('a..b@company.test')).toBe(false);

    const parsed = parseEmailInputList(
      'an@company.test, bad-email; "Bình" <binh@partner.example>, an@company.test',
    );
    expect(parsed.valid).toEqual(['an@company.test', 'binh@partner.example']);
    expect(parsed.invalid).toEqual(['bad-email']);
  });

  it('sanitizes attachment filenames, formats metadata, and enforces safe preview URLs', () => {
    expect(sanitizeAttachmentFilename('../../hd-001\u202e.xml')).toBe('hd-001.xml');
    expect(sanitizeAttachmentFilename('///...')).toBe('tep-dinh-kem');
    expect(formatAttachmentSize(0)).toBe('0 B');
    expect(formatAttachmentSize(24576)).toBe('24 KB');
    expect(formatAttachmentSize(2_621_440)).toBe('2.5 MB');
    expect(formatMailAddress({ address: 'an@company.test', name: 'Nguyễn An' })).toBe('Nguyễn An <an@company.test>');
    expect(
      formatParticipantLabel([
        { address: 'a@example.com' },
        { address: 'c@example.net' },
        { address: 'e@example.org' },
      ]),
    ).toBe('a@example.com, c@example.net +1');
    expect(formatMailTimestamp('2026-12-28T03:15:00.000Z')).toMatch(/^\d{2}\/\d{2} \d{2}:\d{2}$/);

    expect(isSafePreviewUrl('/api/mail/message-preview?ticket=1')).toBe(true);
    expect(isSafePreviewUrl('https://app.example.com/api/mail/message-preview?ticket=1')).toBe(true);
    expect(isSafePreviewUrl('javascript:alert(1)')).toBe(false);
    expect(isSafePreviewUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafePreviewUrl('//evil.invalid/payload')).toBe(false);
    expect(isSafePreviewUrl('/\n/evil.invalid/payload')).toBe(false);
    expect(isSafePreviewUrl('/\t/evil.invalid/payload')).toBe(false);

    expect(resolvePreviewUrl(SAMPLE_MESSAGE_HTML, false)).toBe('/api/mail/message-preview?ticket=abc123');
    expect(resolvePreviewUrl(SAMPLE_MESSAGE_HTML, true)).toBe(
      '/api/mail/message-preview?ticket=abc123&allowRemoteImages=1',
    );
    expect(
      resolvePreviewUrl(
        { htmlPreviewUrl: '/api/mail/message-preview?ticket=abc#section', htmlPreviewWithImagesUrl: null },
        true,
      ),
    ).toBe('/api/mail/message-preview?ticket=abc&allowRemoteImages=1#section');
    expect(
      resolvePreviewUrl(
        { htmlPreviewUrl: 'javascript:alert(1)', htmlPreviewWithImagesUrl: 'data:text/html,x' },
        true,
      ),
    ).toBeNull();
  });

  it('detects editable keyboard targets and exposes domain lookup maps', () => {
    expect(isEditableKeyboardTarget({ tagName: 'INPUT' } as unknown as EventTarget)).toBe(true);
    expect(isEditableKeyboardTarget({ tagName: 'TEXTAREA' } as unknown as EventTarget)).toBe(true);
    expect(isEditableKeyboardTarget({ tagName: 'SELECT' } as unknown as EventTarget)).toBe(true);
    expect(isEditableKeyboardTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(isEditableKeyboardTarget({ tagName: 'DIV', isContentEditable: false } as unknown as EventTarget)).toBe(false);

    expect(MAIL_SANDBOX_POLICY).toBe('allow-popups allow-popups-to-escape-sandbox');
    expect(MAIL_MAX_RECIPIENTS).toBe(100);
    expect(MAIL_FOLDER_LABELS.inbox).toBe('Hộp thư đến');
    expect(MAIL_AI_CATEGORY_LABELS.invoice).toBe('Hóa đơn');
    expect(MAIL_ACCOUNT_STATUS_LABELS.needs_reauth).toBe('Cần kết nối lại');
    expect(MAIL_SHORTCUTS.map((s) => s.key)).toEqual(expect.arrayContaining(['j', 'k', 'r', 'a', 'f', 'e', 's', '#', 'c', 'Escape']));
  });

  it('has zero raw HTML injection sinks and zero coworker chatbot triggers across apps/app/src/components/mail', () => {
    const files = readdirSync(MAIL_COMPONENTS_DIR).filter((name) => /\.tsx?$/.test(name));
    expect(files.length).toBeGreaterThanOrEqual(7);
    for (const file of files) {
      const source = readFileSync(join(MAIL_COMPONENTS_DIR, file), 'utf8');
      expect(source).toContain('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(source).not.toMatch(/dangerouslySetInnerHTML/);
      expect(source).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)\b/i);
      expect(source).not.toMatch(/[\u2014\u2013]/);
    }
  });
});

describe('Ludy Mail Slice 3a mounted DOM behavior', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountNode(node: ReactNode): Promise<{ container: FakeDomNode; rerender: (next: ReactNode) => Promise<void> }> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(node);
      await Promise.resolve();
    });
    return {
      container,
      rerender: async (next: ReactNode) => {
        await act(async () => {
          root.render(next);
          await Promise.resolve();
        });
      },
    };
  }

  it('renders sandboxed iframe with exact sandbox/referrerPolicy and blocks remote images until explicit opt-in', async () => {
    const onAllowRemoteImagesChange = vi.fn();
    const onDownloadAttachment = vi.fn();
    const onSendAttachmentToFinance = vi.fn();

    const frameProps: MailMessageFrameProps = {
      message: SAMPLE_MESSAGE_HTML,
      onAllowRemoteImagesChange,
      onDownloadAttachment,
      onSendAttachmentToFinance,
    };
    const { container } = await mountNode(<MailMessageFrame {...frameProps} />);

    const iframe = container.querySelector('iframe[data-testid="mail-message-iframe"]');
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute('sandbox')).toBe('allow-popups allow-popups-to-escape-sandbox');
    expect(iframe!.getAttribute('referrerpolicy') ?? iframe!.getAttribute('referrerPolicy')).toBe('no-referrer');
    expect(iframe!.getAttribute('src')).toBe('/api/mail/message-preview?ticket=abc123');

    // Remote images blocked by default with explicit opt-in banner.
    const banner = container.querySelector('[data-testid="mail-remote-images-banner"]');
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain('Ảnh ngoài đang được chặn để bảo vệ quyền riêng tư');

    // Sanitized attachment filename rendered (no ../ or bidi override).
    expect(container.textContent).toContain('hd-001.xml');
    expect(container.textContent).not.toContain('../');

    // Opt in to remote images.
    const showImagesBtn = container.querySelector('button[data-testid="mail-show-remote-images-btn"]')!;
    await act(async () => {
      clickNode(showImagesBtn);
    });
    expect(onAllowRemoteImagesChange).toHaveBeenCalledWith('msg-1', true);
    expect(iframe!.getAttribute('src')).toBe('/api/mail/message-preview?ticket=abc123&allowRemoteImages=1');
    expect(container.querySelector('[data-testid="mail-remote-images-banner"]')).toBeNull();

    // Attachment callbacks work.
    await act(async () => {
      clickNode(container.querySelector('button[data-testid="mail-attachment-download-att-1"]')!);
      clickNode(container.querySelector('button[data-testid="mail-attachment-finance-att-1"]')!);
    });
    expect(onDownloadAttachment).toHaveBeenCalledWith(SAMPLE_ATTACHMENTS[0]);
    expect(onSendAttachmentToFinance).toHaveBeenCalledWith(SAMPLE_ATTACHMENTS[0]);
  });

  it('falls back safely to plain text when htmlPreviewUrl is absent or unsafe', async () => {
    const { container } = await mountNode(
      <MailMessageFrame
        message={{
          ...SAMPLE_MESSAGE_HTML,
          id: 'msg-unsafe',
          htmlPreviewUrl: 'javascript:alert(1)',
          htmlPreviewWithImagesUrl: null,
          hasRemoteImages: false,
          bodyText: 'Nội dung thuần văn bản an toàn.',
        }}
      />,
    );
    expect(container.querySelector('iframe')).toBeNull();
    const plain = container.querySelector('[data-testid="mail-message-plaintext"]');
    expect(plain).not.toBeNull();
    expect(plain!.textContent).toContain('Nội dung thuần văn bản an toàn.');
  });

  it('validates MailComposer recipient chips, signature selector, dynamic attachments, and 409 DRAFT_CONFLICT banner', async () => {
    const onSend = vi.fn();
    const onReloadDraft = vi.fn();
    const onOverwriteDraft = vi.fn();

    const baseDraft: MailComposerDraft = { ...SAMPLE_DRAFT, to: [] };
    const composerProps: MailComposerProps = {
      initialDraft: baseDraft,
      signatures: SAMPLE_SIGNATURES,
      aiEnabled: false,
      onSend,
    };
    const { container, rerender } = await mountNode(<MailComposer {...composerProps} />);

    // Clicking Send with no recipient refuses to send and shows validation error.
    await act(async () => {
      clickNode(container.querySelector('button[data-testid="mail-composer-send-btn"]')!);
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="mail-composer-to-error"]')?.textContent).toContain('ít nhất một');

    // Entering invalid email shows inline validation error (separate act blocks so React flushes value before Enter).
    const toInput = container.querySelector('[data-testid="mail-composer-to-input"]')!;
    await act(async () => {
      setInputValue(toInput, 'invalid-address');
    });
    await act(async () => {
      pressKey(toInput, 'Enter');
    });
    expect(container.querySelector('[data-testid="mail-composer-to-error"]')?.textContent).toContain('không hợp lệ');

    // Entering valid email adds recipient chip and allows Send.
    await act(async () => {
      setInputValue(toInput, 'khach@partner.example');
    });
    await act(async () => {
      pressKey(toInput, 'Enter');
    });
    expect(container.querySelector('[data-testid="mail-chip-to-khach@partner.example"]')).not.toBeNull();

    // Change signature and verify preview updates.
    const sigSelect = container.querySelector('select[data-testid="mail-composer-signature-select"]')!;
    await act(async () => {
      setSelectValue(sigSelect, 'sig-2');
    });
    expect(container.querySelector('[data-testid="mail-composer-signature-preview"]')?.textContent).toContain('Cảm ơn,');

    // Parent appends a new attachment after mount -> appears cleanly while removed attachment stays removed.
    await act(async () => {
      clickNode(container.querySelector('button[data-testid="mail-composer-attachment-remove-c-att-1"]')!);
    });
    expect(container.querySelector('[data-testid="mail-composer-attachment-c-att-1"]')).toBeNull();

    await rerender(
      <MailComposer
        {...composerProps}
        initialDraft={{
          ...baseDraft,
          attachments: [
            ...baseDraft.attachments,
            { id: 'c-att-2', filename: 'phu-luc.pdf', sizeBytes: 12000, contentType: 'application/pdf' },
          ],
        }}
      />,
    );
    expect(container.querySelector('[data-testid="mail-composer-attachment-c-att-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="mail-composer-attachment-c-att-2"]')).not.toBeNull();

    // Explicit human Send dispatches expected version/hash payload.
    await act(async () => {
      clickNode(container.querySelector('button[data-testid="mail-composer-send-btn"]')!);
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    const sentPayload = onSend.mock.calls[0]?.[0] as MailComposerSendPayload;
    expect(sentPayload.to).toEqual(['khach@partner.example']);
    expect(sentPayload.expectedDraftVersion).toBe(2);
    expect(sentPayload.expectedContentHash).toBe('sha256:v2');
    expect(sentPayload.signatureId).toBe('sig-2');
    expect(sentPayload.attachments.map((a) => a.id)).toEqual(['c-att-2']);

    // Verify 409 DRAFT_CONFLICT banner disables Send and exposes Reload/Overwrite actions.
    // Also verifies tainted warning stays visible even when aiEnabled is false.
    await domHarness.teardownScopedDom();
    const conflict: MailDraftConflict = {
      code: 'DRAFT_CONFLICT',
      latestVersion: 3,
      updatedByName: 'Lê Minh',
    };
    const { container: conflictContainer } = await mountNode(
      <MailComposer
        initialDraft={{ ...SAMPLE_DRAFT, tainted: true }}
        conflict={conflict}
        aiEnabled={false}
        onSend={onSend}
        onReloadDraft={onReloadDraft}
        onOverwriteDraft={onOverwriteDraft}
      />,
    );
    expect(conflictContainer.querySelector('[data-testid="mail-composer-ai-banner"]')).not.toBeNull();
    const conflictBanner = conflictContainer.querySelector('[data-testid="mail-draft-conflict-banner"]');
    expect(conflictBanner).not.toBeNull();
    expect(conflictBanner!.textContent).toContain('409 DRAFT_CONFLICT');
    const sendBtn = conflictContainer.querySelector('button[data-testid="mail-composer-send-btn"]')!;
    expect(sendBtn.disabled).toBe(true);

    await act(async () => {
      clickNode(conflictContainer.querySelector('button[data-testid="mail-conflict-reload-btn"]')!);
      clickNode(conflictContainer.querySelector('button[data-testid="mail-conflict-overwrite-btn"]')!);
    });
    expect(onReloadDraft).toHaveBeenCalledTimes(1);
    expect(onOverwriteDraft).toHaveBeenCalledTimes(1);
  });

  it('supports keyboard navigation (j/k/r/c/Escape), suppresses shortcuts in inputs, and announces via aria-live', async () => {
    const onSelectThread = vi.fn();
    const workspaceProps: MailWorkspaceProps = {
      mailboxes: SAMPLE_MAILBOXES,
      folders: SAMPLE_FOLDERS,
      threads: SAMPLE_THREADS,
      activeThreadDetail: SAMPLE_THREAD_DETAIL,
      aiEnabled: false,
      signatures: SAMPLE_SIGNATURES,
      onSelectThread,
    };
    const { container } = await mountNode(<MailWorkspace {...workspaceProps} />);
    const workspace = container.querySelector('[data-testid="mail-workspace"]')!;
    const liveRegion = container.querySelector('[data-testid="mail-live-region"]')!;
    expect(liveRegion.getAttribute('aria-live')).toBe('polite');

    // Press j -> selects second thread (th-2) and announces via aria-live.
    await act(async () => {
      pressKey(workspace, 'j');
    });
    expect(onSelectThread).toHaveBeenCalledWith('th-2');
    expect(liveRegion.textContent).toContain('Lịch họp triển khai tuần này');

    // Press k -> returns to first thread (th-1).
    await act(async () => {
      pressKey(workspace, 'k');
    });
    expect(onSelectThread).toHaveBeenLastCalledWith('th-1');

    // Typing j/r/c inside search input does NOT hijack typing or open composer.
    const searchInput = container.querySelector('[data-testid="mail-search-input"]')!;
    await act(async () => {
      pressKey(searchInput, 'c');
      pressKey(searchInput, 'r');
    });
    expect(container.querySelector('[data-testid="mail-composer"]')).toBeNull();

    // Press r outside editable target -> opens inline reply composer.
    await act(async () => {
      pressKey(workspace, 'r');
    });
    expect(container.querySelector('[data-testid="mail-composer"]')).not.toBeNull();

    // Press Escape -> closes composer.
    await act(async () => {
      pressKey(workspace, 'Escape');
    });
    expect(container.querySelector('[data-testid="mail-composer"]')).toBeNull();

    // Press c outside editable target -> opens new compose view.
    await act(async () => {
      pressKey(workspace, 'c');
    });
    expect(container.querySelector('[data-testid="mail-composer"]')).not.toBeNull();
  });

  it('archives, trashes, stars, replies to all and forwards from the keyboard (#13617)', async () => {
    const onArchiveThreads = vi.fn();
    const onTrashThreads = vi.fn();
    const onToggleStar = vi.fn();
    const onComposerDraftChange = vi.fn();
    const props: MailWorkspaceProps = {
      mailboxes: SAMPLE_MAILBOXES,
      folders: SAMPLE_FOLDERS,
      threads: SAMPLE_THREADS,
      selectedThreadId: 'th-1',
      activeThreadDetail: SAMPLE_THREAD_DETAIL,
      initialMobilePane: 'reader',
      onArchiveThreads,
      onTrashThreads,
      onToggleStar,
      onComposerDraftChange,
    };
    const { container, rerender } = await mountNode(<MailWorkspace {...props} />);
    const workspace = container.querySelector('[data-testid="mail-workspace"]')!;
    const searchInput = container.querySelector('[data-testid="mail-search-input"]')!;
    const press = async (node: FakeDomNode, key: string, extra: Record<string, unknown> = {}) => {
      await act(async () => {
        pressKey(node, key, extra);
      });
    };

    // Typing in search and holding a key move nothing.
    for (const key of ['e', '#', 's', 'a', 'f']) {
      await press(searchInput, key);
      await press(workspace, key, { repeat: true });
    }
    expect(onArchiveThreads).not.toHaveBeenCalled();
    expect(onTrashThreads).not.toHaveBeenCalled();
    expect(onToggleStar).not.toHaveBeenCalled();
    expect(onComposerDraftChange).not.toHaveBeenCalled();

    await press(workspace, 'e');
    expect(onArchiveThreads).toHaveBeenCalledWith(['th-1']);
    await press(workspace, '#');
    expect(onTrashThreads).toHaveBeenCalledWith(['th-1']);
    await press(workspace, 's');
    expect(onToggleStar).toHaveBeenCalledWith('th-1', true);

    // Ticked threads win over the open one while the list is on screen.
    await act(async () => {
      const box = container.querySelector('[data-testid="mail-thread-check-th-2"]')!;
      const input = box.parentNode!.querySelectorAll('input').find((el) => el.type === 'checkbox')!;
      input.checked = true;
      clickNode(input);
    });
    await press(workspace, '#');
    expect(onTrashThreads).toHaveBeenLastCalledWith(['th-1']);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mail-reader-back-btn"]')!);
    });
    const retick = container
      .querySelector('[data-testid="mail-thread-check-th-2"]')!
      .parentNode!.querySelectorAll('input')
      .find((el) => el.type === 'checkbox')!;
    await act(async () => {
      retick.checked = true;
      clickNode(retick);
    });
    await press(workspace, '#');
    expect(onTrashThreads).toHaveBeenLastCalledWith(['th-2']);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mail-thread-select-th-1"]')!);
    });

    await press(workspace, 'a');
    expect(onComposerDraftChange).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'reply_all' }));
    // An open composer blocks the list shortcuts.
    await press(workspace, 'e');
    expect(onArchiveThreads).toHaveBeenCalledTimes(1);
    await press(workspace, 'Escape');
    await press(workspace, 'f');
    expect(onComposerDraftChange).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'forward' }));
    await press(workspace, 'Escape');

    // An open dialog owns the keyboard.
    const dialog = new FakeDomNode(1, 'div');
    dialog.setAttribute('role', 'dialog');
    container.appendChild(dialog);
    await press(workspace, 'e');
    expect(onArchiveThreads).toHaveBeenCalledTimes(1);
    container.removeChild(dialog);

    // A viewer cannot move or star.
    await rerender(
      <MailWorkspace {...props} mailboxes={SAMPLE_MAILBOXES.map((mb) => ({ ...mb, role: 'viewer' as const }))} />,
    );
    for (const key of ['e', '#', 's']) await press(workspace, key);
    expect(onArchiveThreads).toHaveBeenCalledTimes(1);
    expect(onTrashThreads).toHaveBeenCalledTimes(3);
    expect(onToggleStar).toHaveBeenCalledTimes(1);
  });

  it('forwards the latest message with its files, and only once it has loaded (#13633)', async () => {
    const onComposerDraftChange = vi.fn();
    const withFiles: MailThreadDetailView = {
      ...SAMPLE_THREAD_DETAIL,
      messages: [
        ...SAMPLE_THREAD_DETAIL.messages.map((message) => ({
          ...message,
          attachments: message.attachments.map((att) => ({ ...att, sha256: 'a'.repeat(64), storageKey: `mail/org/${att.id}` })),
        })),
        // A reply that never went out is not the message to pass on.
        { ...SAMPLE_MESSAGE_HTML, id: 'msg-failed', direction: 'outbound', status: 'failed', bodyText: 'Chưa gửi được', attachments: [] },
      ],
    };
    const props: MailWorkspaceProps = {
      mailboxes: SAMPLE_MAILBOXES,
      folders: SAMPLE_FOLDERS,
      threads: SAMPLE_THREADS,
      selectedThreadId: 'th-1',
      activeThreadDetail: null,
      initialMobilePane: 'reader',
      onComposerDraftChange,
    };
    const { container, rerender } = await mountNode(<MailWorkspace {...props} />);
    const workspace = container.querySelector('[data-testid="mail-workspace"]')!;
    await act(async () => {
      pressKey(workspace, 'f');
    });
    expect(onComposerDraftChange).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="mail-live-region"]')!.textContent).toContain('Chưa có nội dung thư');

    await rerender(<MailWorkspace {...props} activeThreadDetail={withFiles} />);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mail-reader-forward-btn"]')!);
    });
    const draft = onComposerDraftChange.mock.lastCall![0] as MailComposerDraft;
    expect(draft).toMatchObject({ mode: 'forward', to: [], cc: [], subject: 'Fwd: Báo giá Q1 và hóa đơn điện tử' });
    expect(draft.bodyText).toContain(SAMPLE_MESSAGE_HTML.bodyText);
    expect(draft.bodyText).not.toContain('Chưa gửi được');
    expect(draft.attachments.map((att) => att.id)).toEqual(['att-1', 'att-2']);
    expect(container.querySelector('[data-testid="mail-composer-attachment-att-2"]')).not.toBeNull();
  });

  it('offers to write a failed email again, without replacing an open composer (#13690)', async () => {
    const onReopenFailed = vi.fn();
    const failed = {
      ...SAMPLE_MESSAGE_HTML,
      id: 'msg-failed',
      direction: 'outbound' as const,
      status: 'failed' as const,
      errorCode: 'MAILBOX_AUTH_FAILED',
    };
    const props: MailWorkspaceProps = {
      mailboxes: SAMPLE_MAILBOXES,
      folders: SAMPLE_FOLDERS,
      threads: SAMPLE_THREADS,
      selectedThreadId: 'th-1',
      activeThreadDetail: { ...SAMPLE_THREAD_DETAIL, messages: [SAMPLE_MESSAGE_HTML, failed] },
      initialMobilePane: 'reader',
      composerDraft: null,
      onReopenFailed,
      onSendEmail: vi.fn(),
    };
    const reopenSelector = '[data-testid="mail-reopen-failed-msg-failed"]';
    const laterSelector = '[data-testid="mail-failed-later-sent-msg-failed"]';
    const { container, rerender } = await mountNode(<MailWorkspace {...props} />);
    expect(container.querySelector(laterSelector)).toBeNull();
    await act(async () => {
      clickNode(container.querySelector(reopenSelector)!);
    });
    expect(onReopenFailed).toHaveBeenCalledExactlyOnceWith('msg-failed');
    expect(props.onSendEmail).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="mail-live-region"]')!.textContent).toContain('Email chưa được gửi');

    // Sent again since: the failed one stays listed, so say it before it goes out twice.
    await rerender(
      <MailWorkspace
        {...props}
        activeThreadDetail={{
          ...SAMPLE_THREAD_DETAIL,
          messages: [SAMPLE_MESSAGE_HTML, failed, { ...failed, id: 'msg-again', status: 'sent', errorCode: null }],
        }}
      />,
    );
    expect(container.querySelector(laterSelector)).not.toBeNull();
    // An unconfirmed second try may have been delivered too.
    await rerender(
      <MailWorkspace
        {...props}
        activeThreadDetail={{
          ...SAMPLE_THREAD_DETAIL,
          messages: [SAMPLE_MESSAGE_HTML, failed, { ...failed, id: 'msg-again', status: 'ambiguous' }],
        }}
      />,
    );
    expect(container.querySelector(laterSelector)).not.toBeNull();

    // A viewer has no button, and the notice does not mention it.
    await rerender(
      <MailWorkspace {...props} mailboxes={SAMPLE_MAILBOXES.map((mb) => ({ ...mb, role: 'viewer' as const }))} />,
    );
    expect(container.querySelector(reopenSelector)).toBeNull();
    const alert = container.querySelector('[data-testid="mail-delivery-alert-msg-failed"]')!;
    expect(alert.textContent).toContain('MAILBOX_AUTH_FAILED');
    expect(alert.textContent).not.toContain('Soạn lại');

    // The button is off while a reply composer is open in the thread.
    const openReplyDraft: MailComposerDraft = {
      draftId: null,
      threadId: 'th-1',
      mode: 'reply',
      replyToMessageId: SAMPLE_MESSAGE_HTML.id,
      to: [],
      cc: [],
      bcc: [],
      subject: '',
      bodyText: 'Đang viết dở',
      attachments: [],
      signatureId: null,
      draftVersion: 1,
      draftContentHash: '',
      visibility: 'author_only',
    };
    const openReply = renderToStaticMarkup(<MailWorkspace {...props} composerDraft={openReplyDraft} />);
    expect(openReply).toMatch(/<button[^>]*disabled=""[^>]*data-testid="mail-reopen-failed-msg-failed"|<button[^>]*data-testid="mail-reopen-failed-msg-failed"[^>]*disabled=""/);

    // A new-email composer hides the thread reader and its reopen button.
    const openNew = renderToStaticMarkup(<MailWorkspace {...props} composerDraft={{ ...openReplyDraft, threadId: null, mode: 'new', replyToMessageId: null }} />);
    expect(openNew).not.toContain('data-testid="mail-reopen-failed-msg-failed"');
  });

  it('shows the quoted original in a reply, leaves it out on request, and folds it in the reader (#14065)', async () => {
    const onSendEmail = vi.fn();
    const props: MailWorkspaceProps = {
      mailboxes: SAMPLE_MAILBOXES,
      folders: SAMPLE_FOLDERS,
      threads: SAMPLE_THREADS,
      selectedThreadId: 'th-1',
      // A failed answer is the newest message: the last email received is quoted, not that one.
      activeThreadDetail: {
        ...SAMPLE_THREAD_DETAIL,
        messages: [
          ...SAMPLE_THREAD_DETAIL.messages,
          { ...SAMPLE_MESSAGE_HTML, id: 'msg-failed', direction: 'outbound', status: 'failed', bodyText: 'Chưa gửi được' },
        ],
      },
      initialMobilePane: 'reader',
      onSendEmail,
    };
    const find = (testId: string) => container.querySelector(`[data-testid="${testId}"]`);
    const { container } = await mountNode(<MailWorkspace {...props} />);
    await act(async () => {
      clickNode(find('mail-reader-reply-btn')!);
    });
    // The text box stays empty; the original sits below it, folded.
    expect((find('mail-composer-body-input') as unknown as { value: string }).value).toBe('');
    expect(find('mail-composer-quote-preview')).toBeNull();
    await act(async () => {
      clickNode(find('mail-composer-quote-show-btn')!);
    });
    expect(find('mail-composer-quote-preview')!.textContent).toContain('> Chào anh An, em gửi hóa đơn XML đính kèm.');
    await act(async () => {
      clickNode(find('mail-composer-send-btn')!);
    });
    expect(onSendEmail).toHaveBeenLastCalledWith(
      expect.objectContaining({ bodyText: '', quotedText: expect.stringContaining('Trần Bình <khach@partner.example> đã viết:') }),
    );

    const omitted = renderToStaticMarkup(
      <MailComposer initialDraft={{ ...SAMPLE_DRAFT, quotedText: 'Vào ... đã viết:\n> gốc', quoteOmitted: true }} onSend={vi.fn()} />,
    );
    expect(omitted).toContain('data-testid="mail-composer-quote-toggle"');
    expect(omitted).not.toContain('data-testid="mail-composer-quote-show-btn"');
    expect(renderToStaticMarkup(<MailComposer initialDraft={SAMPLE_DRAFT} onSend={vi.fn()} />)).not.toContain(
      'data-testid="mail-composer-quote"',
    );

    await domHarness.teardownScopedDom();
    const { container: frame } = await mountNode(
      <MailMessageFrame
        message={{
          ...SAMPLE_MESSAGE_HTML,
          htmlPreviewUrl: null,
          htmlPreviewWithImagesUrl: null,
          bodyText: 'Em đồng ý.\n\nVào 28/12/2026, An <an@company.test> đã viết:\n> Báo giá cũ',
        }}
      />,
    );
    const plain = frame.querySelector('[data-testid="mail-message-plaintext"]')!;
    expect(plain.textContent).toContain('Em đồng ý.');
    expect(plain.textContent).not.toContain('Báo giá cũ');
    await act(async () => {
      clickNode(frame.querySelector('[data-testid="mail-message-quote-btn-msg-1"]')!);
    });
    expect(plain.textContent).toContain('> Báo giá cũ');
  });

  it('asks to discard a saved draft or the open composer, and offers neither to a viewer (#13741)', async () => {
    const onDiscardDraft = vi.fn();
    const onDiscardComposer = vi.fn();
    const saved = { ...SAMPLE_MESSAGE_HTML, id: 'msg-draft', direction: 'outbound' as const, status: 'draft' as const };
    const props: MailWorkspaceProps = {
      mailboxes: SAMPLE_MAILBOXES,
      folders: SAMPLE_FOLDERS,
      threads: SAMPLE_THREADS,
      selectedThreadId: 'th-1',
      activeThreadDetail: { ...SAMPLE_THREAD_DETAIL, messages: [SAMPLE_MESSAGE_HTML, saved] },
      initialMobilePane: 'reader',
      composerDraft: null,
      onEditDraft: vi.fn(),
      onDiscardDraft,
      onDiscardComposer,
      onSendEmail: vi.fn(),
    };
    const savedSelector = '[data-testid="mail-discard-draft-msg-draft"]';
    const composerSelector = '[data-testid="mail-composer-discard-btn"]';
    const { container, rerender } = await mountNode(<MailWorkspace {...props} />);
    await act(async () => {
      clickNode(container.querySelector(savedSelector)!);
    });
    expect(onDiscardDraft).toHaveBeenCalledExactlyOnceWith('msg-draft');
    expect(container.querySelector(composerSelector)).toBeNull();

    // The same draft open in the composer: one button, in the composer.
    const open: MailComposerDraft = {
      draftId: 'msg-draft',
      threadId: 'th-1',
      mode: 'reply',
      replyToMessageId: null,
      to: ['a@partner.example'],
      cc: [],
      bcc: [],
      subject: 'Re',
      bodyText: 'Đang viết dở',
      attachments: [],
      signatureId: null,
      draftVersion: 2,
      draftContentHash: '',
      visibility: 'author_only',
    };
    await rerender(<MailWorkspace {...props} composerDraft={open} />);
    expect(container.querySelector(savedSelector)).toBeNull();
    await act(async () => {
      clickNode(container.querySelector(composerSelector)!);
    });
    expect(onDiscardComposer).toHaveBeenCalledOnce();
    expect(props.onSendEmail).not.toHaveBeenCalled();

    await rerender(
      <MailWorkspace {...props} mailboxes={SAMPLE_MAILBOXES.map((mb) => ({ ...mb, role: 'viewer' as const }))} />,
    );
    expect(container.querySelector(savedSelector)).toBeNull();
  });

  it('moves nothing from the keyboard when the open thread is hidden or no longer listed (#13617)', async () => {
    const onArchiveThreads = vi.fn();
    const onTrashThreads = vi.fn();
    const props: MailWorkspaceProps = {
      mailboxes: SAMPLE_MAILBOXES,
      folders: SAMPLE_FOLDERS,
      threads: SAMPLE_THREADS,
      selectedThreadId: 'th-1',
      activeThreadDetail: SAMPLE_THREAD_DETAIL,
      onArchiveThreads,
      onTrashThreads,
    };
    // Narrow screen on the list pane: the first thread is preselected but the user has not opened it.
    const { container, rerender } = await mountNode(<MailWorkspace {...props} />);
    const workspace = container.querySelector('[data-testid="mail-workspace"]')!;
    await act(async () => {
      pressKey(workspace, 'e');
      pressKey(workspace, '#');
    });
    expect(onArchiveThreads).not.toHaveBeenCalled();
    expect(onTrashThreads).not.toHaveBeenCalled();

    // Reader open, but the thread has left the list (already archived).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mail-thread-select-th-1"]') ??
        container.querySelector('[data-testid="mail-thread-item-th-1"]')!);
    });
    await rerender(<MailWorkspace {...props} threads={SAMPLE_THREADS.slice(1)} />);
    await act(async () => {
      pressKey(workspace, 'e');
      pressKey(workspace, '#');
    });
    expect(onArchiveThreads).not.toHaveBeenCalled();
    expect(onTrashThreads).not.toHaveBeenCalled();
  });

  it('restores, files as spam and marks unread, and hides a move to the current folder (#13641)', async () => {
    const calls = {
      onArchiveThreads: vi.fn(),
      onTrashThreads: vi.fn(),
      onRestoreThreads: vi.fn(),
      onSpamThreads: vi.fn(),
      onMarkThreadsUnread: vi.fn(),
    };
    const extraFolders = (['archive', 'spam', 'trash'] as const).map((kind, index) => ({
      id: `f-${kind}`,
      mailboxId: 'mb-personal',
      kind,
      name: '',
      unreadCount: 0,
      sortOrder: 10 + index,
    }));
    const props: MailWorkspaceProps = {
      mailboxes: SAMPLE_MAILBOXES,
      folders: [...SAMPLE_FOLDERS, ...extraFolders],
      threads: SAMPLE_THREADS,
      selectedThreadId: 'th-1',
      activeThreadDetail: SAMPLE_THREAD_DETAIL,
      initialMobilePane: 'reader',
      ...calls,
    };
    const { container, rerender } = await mountNode(<MailWorkspace {...props} selectedFolderId="f-inbox" />);
    const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`);
    const shown = () =>
      ['restore', 'unread', 'archive', 'spam', 'trash'].filter((name) => byId(`mail-reader-${name}-btn`) !== null);
    const workspace = byId('mail-workspace')!;
    const click = async (id: string) => {
      await act(async () => {
        clickNode(byId(id)!);
      });
    };

    const expected: Record<string, string[]> = {
      'f-inbox': ['unread', 'archive', 'spam', 'trash'],
      'f-archive': ['restore', 'unread', 'spam', 'trash'],
      'f-spam': ['restore', 'unread', 'archive', 'trash'],
      'f-trash': ['restore', 'unread', 'archive', 'spam'],
      'f-sent': ['unread', 'archive', 'trash'],
      'f-drafts': ['archive', 'trash'],
    };
    for (const [folderId, names] of Object.entries(expected)) {
      await rerender(<MailWorkspace {...props} selectedFolderId={folderId} />);
      expect(shown(), folderId).toEqual(names);
    }

    // The key of the current folder does nothing; the other one still works.
    await rerender(<MailWorkspace {...props} selectedFolderId="f-trash" />);
    await act(async () => {
      pressKey(workspace, '#');
    });
    expect(calls.onTrashThreads).not.toHaveBeenCalled();
    await act(async () => {
      pressKey(workspace, 'e');
    });
    expect(calls.onArchiveThreads).toHaveBeenCalledWith(['th-1']);

    await click('mail-reader-restore-btn');
    expect(calls.onRestoreThreads).toHaveBeenCalledWith(['th-1']);
    expect(workspace.getAttribute('data-mobile-pane')).toBe('list');
    expect(byId('mail-live-region')!.textContent).toContain('về hộp thư đến');
    await click('mail-reader-spam-btn');
    expect(calls.onSpamThreads).toHaveBeenCalledWith(['th-1']);
    await click('mail-reader-unread-btn');
    expect(calls.onMarkThreadsUnread).toHaveBeenCalledWith(['th-1']);
    expect(workspace.getAttribute('data-mobile-pane')).toBe('list');

    // Bulk bar: acts on the ticked threads and clears their ticks.
    const box = byId('mail-thread-check-th-2')!
      .parentNode!.querySelectorAll('input')
      .find((el) => el.type === 'checkbox')!;
    await act(async () => {
      box.checked = true;
      clickNode(box);
    });
    expect(byId('mail-bulk-trash-btn')).toBeNull();
    expect(byId('mail-bulk-spam-btn')).not.toBeNull();
    expect(byId('mail-bulk-unread-btn')).not.toBeNull();
    await click('mail-bulk-restore-btn');
    expect(calls.onRestoreThreads).toHaveBeenLastCalledWith(['th-2']);
    expect(byId('mail-bulk-bar')).toBeNull();

    // A viewer gets none of them.
    await rerender(
      <MailWorkspace
        {...props}
        selectedFolderId="f-trash"
        mailboxes={SAMPLE_MAILBOXES.map((mb) => ({ ...mb, role: 'viewer' as const }))}
      />,
    );
    expect(shown()).toEqual([]);

    // Deep-link without ?folder= defaults list to inbox, yet reader actions follow the real thread_folder (#13694).
    await rerender(
      <MailWorkspace
        {...props}
        selectedFolderId="f-inbox"
        activeThreadDetail={{ ...SAMPLE_THREAD_DETAIL, folderIds: ['f-archive', 'f-sent'] }}
      />,
    );
    expect(shown()).toEqual(['restore', 'unread', 'spam', 'trash']);
    await rerender(
      <MailWorkspace
        {...props}
        selectedFolderId="f-inbox"
        activeThreadDetail={{ ...SAMPLE_THREAD_DETAIL, folderIds: ['f-trash'] }}
      />,
    );
    expect(shown()).toEqual(['restore', 'unread', 'archive', 'spam']);

    // A search over the whole mailbox lists threads of any folder, so the list offers every move (#13965).
    await rerender(<MailWorkspace {...props} selectedFolderId="f-trash" />);
    expect(byId('mail-thread-quick-trash-th-1')).toBeNull();
    await rerender(<MailWorkspace {...props} selectedFolderId="f-trash" searchScope="mailbox" />);
    expect(byId('mail-thread-quick-trash-th-1')).not.toBeNull();
    // The reader still follows the open thread.
    await rerender(
      <MailWorkspace
        {...props}
        selectedFolderId="f-inbox"
        searchScope="mailbox"
        activeThreadDetail={{ ...SAMPLE_THREAD_DETAIL, folderIds: ['f-trash'] }}
      />,
    );
    expect(shown()).toEqual(['restore', 'unread', 'archive', 'spam']);

    // Restoring a parked draft alongside a mailbox switch opens the composer on mobile instead of leaving the list visible (#13694).
    await rerender(
      <MailWorkspace
        {...props}
        selectedMailboxId="mb-sales"
        selectedFolderId="f-inbox"
        initialMobilePane="list"
      />,
    );
    await rerender(
      <MailWorkspace
        {...props}
        selectedMailboxId="mb-personal"
        selectedFolderId="f-inbox"
        initialMobilePane="list"
        composerDraft={{
          draftId: 'draft-restored',
          threadId: null,
          mode: 'new',
          to: ['client@example.test'],
          cc: [],
          bcc: [],
          subject: 'Restored',
          bodyText: 'Unsaved text',
          attachments: [],
          signatureId: null,
          draftVersion: 1,
          draftContentHash: 'h1',
          visibility: 'author_only',
        }}
        restoredDraftNonce={7}
      />,
    );
    expect(workspace.getAttribute('data-mobile-pane')).toBe('compose');
  });

  it('leaves a way back to the list when the open thread is closed on a phone (#13617)', async () => {
    const props: MailWorkspaceProps = {
      mailboxes: SAMPLE_MAILBOXES,
      folders: SAMPLE_FOLDERS,
      threads: SAMPLE_THREADS,
      quickFilter: 'unread',
      selectedThreadId: 'th-1',
      activeThreadDetail: SAMPLE_THREAD_DETAIL,
      initialMobilePane: 'reader',
    };
    const { container, rerender } = await mountNode(<MailWorkspace {...props} />);
    // Archiving in a filtered view closes the thread and opens no other one.
    await rerender(<MailWorkspace {...props} selectedThreadId={null} activeThreadDetail={null} />);
    expect(container.querySelector('[data-testid="mail-reader-empty"]')).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mail-reader-back-btn"]')!);
    });
    const workspace = container.querySelector('[data-testid="mail-workspace"]')!;
    expect(workspace.getAttribute('data-mobile-pane')).toBe('list');
  });

  it('follows the page address on a phone: a link opens the email, Back returns to its row (#13657)', async () => {
    const onCloseThread = vi.fn();
    const props: MailWorkspaceProps = {
      mailboxes: SAMPLE_MAILBOXES,
      folders: SAMPLE_FOLDERS,
      threads: SAMPLE_THREADS,
      selectedThreadId: 'th-1',
      activeThreadDetail: SAMPLE_THREAD_DETAIL,
      onToggleStar: vi.fn(),
      onCloseThread,
    };
    const { container, rerender } = await mountNode(<MailWorkspace {...props} addressThreadId="th-1" />);
    const workspace = container.querySelector('[data-testid="mail-workspace"]')!;
    const row = () => container.querySelector('button[data-testid="mail-thread-select-th-1"]');
    const focused = () => (globalThis.document as unknown as { activeElement: unknown }).activeElement;
    expect(workspace.getAttribute('data-mobile-pane')).toBe('reader');

    // Browser Back removes the thread from the address, Forward puts it back.
    await rerender(<MailWorkspace {...props} addressThreadId={null} />);
    expect(workspace.getAttribute('data-mobile-pane')).toBe('list');
    expect(row()).not.toBeNull();
    expect(focused() === row()).toBe(true);
    await rerender(<MailWorkspace {...props} addressThreadId="th-1" />);
    expect(workspace.getAttribute('data-mobile-pane')).toBe('reader');

    // The in-app back button also asks the parent to clear the address.
    await act(async () => {
      clickNode(container.querySelector('button[data-testid="mail-reader-back-btn"]')!);
    });
    expect(workspace.getAttribute('data-mobile-pane')).toBe('list');
    expect(onCloseThread).toHaveBeenCalledTimes(1);

    // A change of address never closes the folder drawer.
    await act(async () => {
      clickNode(container.querySelector('button[data-testid="mail-mobile-folders-btn"]')!);
    });
    await rerender(<MailWorkspace {...props} addressThreadId={null} />);
    expect(workspace.getAttribute('data-mobile-pane')).toBe('folders');
  });

  it('says when a linked email is loading or cannot be opened, and shows no other email (#13657)', async () => {
    const props: MailWorkspaceProps = {
      mailboxes: SAMPLE_MAILBOXES,
      folders: SAMPLE_FOLDERS,
      threads: SAMPLE_THREADS,
      selectedThreadId: 'th-gone',
      addressThreadId: 'th-gone',
      activeThreadDetail: null,
    };
    const { container, rerender } = await mountNode(<MailWorkspace {...props} pendingThreadState="loading" />);
    expect(container.querySelector('[data-testid="mail-reader-loading"]')).not.toBeNull();
    await rerender(<MailWorkspace {...props} pendingThreadState="unavailable" />);
    expect(container.querySelector('[data-testid="mail-reader-unavailable"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mail-reader-subject"]')).toBeNull();
    expect(container.querySelector('[data-testid="mail-live-region"]')!.textContent).toContain('Không mở được email này');
  });

  it('marks and unmarks a conversation important from the reader and the list, with AI off (#14024)', async () => {
    const onToggleImportant = vi.fn();
    const props: MailWorkspaceProps = {
      mailboxes: SAMPLE_MAILBOXES,
      folders: SAMPLE_FOLDERS,
      threads: SAMPLE_THREADS,
      selectedThreadId: 'th-1',
      activeThreadDetail: SAMPLE_THREAD_DETAIL,
      aiEnabled: false,
      onToggleImportant,
    };
    const { container, rerender } = await mountNode(<MailWorkspace {...props} />);
    const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`);
    expect(byId('mail-thread-important-th-1')!.textContent).toBe('Quan trọng');
    expect(byId('mail-thread-important-th-2')).toBeNull();
    expect(byId('mail-reader-important')).not.toBeNull();
    expect(byId('mail-reader-important-btn')!.getAttribute('aria-pressed')).toBe('true');

    await act(async () => clickNode(byId('mail-reader-important-btn')!));
    expect(onToggleImportant).toHaveBeenLastCalledWith('th-1', false);
    await act(async () => clickNode(byId('mail-thread-quick-important-th-2')!));
    expect(onToggleImportant).toHaveBeenLastCalledWith('th-2', true);

    // A viewer sees the mark but cannot change it.
    await rerender(
      <MailWorkspace {...props} mailboxes={SAMPLE_MAILBOXES.map((mb) => ({ ...mb, role: 'viewer' as const }))} />,
    );
    expect(byId('mail-reader-important')).not.toBeNull();
    expect(byId('mail-reader-important-btn')).toBeNull();
    expect(byId('mail-thread-quick-important-th-2')).toBeNull();
  });

  it('shows threads as given when the parent filters on the server, and a loading state instead of the empty one (#13617)', async () => {
    const onQuickFilterChange = vi.fn();
    const props: MailWorkspaceProps = {
      mailboxes: SAMPLE_MAILBOXES,
      folders: SAMPLE_FOLDERS,
      threads: SAMPLE_THREADS,
      quickFilter: 'unread',
      onQuickFilterChange,
    };
    const { container, rerender } = await mountNode(<MailWorkspace {...props} />);
    // th-2 is read: the parent kept the opened row, so it is not filtered out again here.
    expect(container.querySelector('[data-testid="mail-thread-item-th-2"]')).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mail-filter-important"]')!);
    });
    expect(onQuickFilterChange).toHaveBeenCalledWith('important');

    await rerender(<MailWorkspace {...props} threads={[]} threadsLoading />);
    expect(container.querySelector('[data-testid="mail-thread-list-loading"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mail-thread-list-empty"]')).toBeNull();
    await rerender(<MailWorkspace {...props} threads={[]} />);
    expect(container.querySelector('[data-testid="mail-thread-list-empty"]')).not.toBeNull();
  });

  it('enforces cross-mailbox tenancy isolation and read-only viewer role when switching mailboxes', async () => {
    const { container } = await mountNode(
      <MailWorkspace
        mailboxes={SAMPLE_MAILBOXES}
        folders={SAMPLE_FOLDERS}
        threads={SAMPLE_THREADS}
        activeThreadDetail={SAMPLE_THREAD_DETAIL}
        onArchiveThreads={vi.fn()}
        onTrashThreads={vi.fn()}
        onToggleStar={vi.fn()}
      />,
    );

    // Initially on personal mailbox: sales thread is not visible, personal thread detail is visible.
    expect(container.querySelector('[data-testid="mail-thread-item-th-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mail-thread-item-th-sales-1"]')).toBeNull();

    // Open composer in personal mailbox, then switch to shared viewer mailbox.
    await act(async () => {
      clickNode(container.querySelector('button[data-testid="mail-compose-btn"]')!);
    });
    expect(container.querySelector('[data-testid="mail-composer"]')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector('button[data-testid="mail-mailbox-item-mb-sales"]')!);
    });

    // Private threads and open draft are cleared; sales thread is shown; viewer role disables compose/archive/trash.
    expect(container.querySelector('[data-testid="mail-composer"]')).toBeNull();
    expect(container.querySelector('[data-testid="mail-thread-item-th-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="mail-thread-item-th-sales-1"]')).not.toBeNull();
    expect(container.querySelector('button[data-testid="mail-compose-btn"]')!.disabled).toBe(true);
    expect(container.querySelector('[data-testid="mail-reader-readonly-badge"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mail-reader-archive-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="mail-reader-trash-btn"]')).toBeNull();
  });

  it('works 100% with AI off, shows tainted proposals only when AI is on, and drills down on mobile', async () => {
    // AI-off mode: zero AI summary card, zero AI category badges, zero AI draft banner.
    const { container: aiOffContainer } = await mountNode(
      <MailWorkspace
        mailboxes={SAMPLE_MAILBOXES}
        folders={SAMPLE_FOLDERS}
        threads={SAMPLE_THREADS}
        activeThreadDetail={SAMPLE_THREAD_DETAIL}
        aiEnabled={false}
        initialMobilePane="list"
      />,
    );
    expect(aiOffContainer.querySelector('[data-testid="mail-ai-summary-card"]')).toBeNull();
    expect(aiOffContainer.querySelector('[data-testid="mail-ai-draft-banner"]')).toBeNull();
    expect(aiOffContainer.querySelector('[data-testid="mail-thread-ai-category-th-1"]')).toBeNull();
    // Deterministic invoice badge still renders with AI off.
    expect(aiOffContainer.querySelector('[data-testid="mail-thread-invoice-badge-th-1"]')).not.toBeNull();

    // Mobile drill-down: list -> folders -> select folder -> list -> select thread -> reader -> back -> list.
    const workspace = aiOffContainer.querySelector('[data-testid="mail-workspace"]')!;
    expect(workspace.getAttribute('data-mobile-pane')).toBe('list');

    await act(async () => {
      clickNode(aiOffContainer.querySelector('button[data-testid="mail-mobile-folders-btn"]')!);
    });
    expect(workspace.getAttribute('data-mobile-pane')).toBe('folders');

    await act(async () => {
      clickNode(aiOffContainer.querySelector('button[data-testid="mail-folder-item-inbox-f-inbox"]')!);
    });
    expect(workspace.getAttribute('data-mobile-pane')).toBe('list');

    await act(async () => {
      clickNode(aiOffContainer.querySelector('button[data-testid="mail-thread-select-th-1"]')!);
    });
    expect(workspace.getAttribute('data-mobile-pane')).toBe('reader');

    await act(async () => {
      clickNode(aiOffContainer.querySelector('button[data-testid="mail-reader-back-btn"]')!);
    });
    expect(workspace.getAttribute('data-mobile-pane')).toBe('list');

    // AI-on mode: renders AI summary, triage badge, and opens tainted draft for human review (never auto-sends).
    await domHarness.teardownScopedDom();
    const onSendEmail = vi.fn();
    const { container: aiOnContainer } = await mountNode(
      <MailWorkspace
        mailboxes={SAMPLE_MAILBOXES}
        folders={SAMPLE_FOLDERS}
        threads={SAMPLE_THREADS}
        activeThreadDetail={SAMPLE_THREAD_DETAIL}
        aiEnabled
        onSendEmail={onSendEmail}
      />,
    );
    expect(aiOnContainer.querySelector('[data-testid="mail-ai-summary-card"]')).not.toBeNull();
    expect(aiOnContainer.querySelector('[data-testid="mail-thread-ai-category-th-1"]')).not.toBeNull();
    expect(aiOnContainer.querySelector('[data-testid="mail-ai-draft-banner"]')).not.toBeNull();
    expect(onSendEmail).not.toHaveBeenCalled();

    await act(async () => {
      clickNode(aiOnContainer.querySelector('button[data-testid="mail-open-ai-draft-btn"]')!);
    });
    expect(aiOnContainer.querySelector('[data-testid="mail-composer-ai-banner"]')).not.toBeNull();
    expect(onSendEmail).not.toHaveBeenCalled();
  });

  it('renders subcomponents cleanly via SSR with WCAG-valid ARIA roles, 44px mobile touch classes, and null-safe empty reader', () => {
    const railProps: MailFolderRailProps = {
      mailboxes: SAMPLE_MAILBOXES,
      selectedMailboxId: 'mb-personal',
      folders: SAMPLE_FOLDERS.slice(0, 3),
      selectedFolderId: 'f-inbox',
      onSelectMailbox: () => undefined,
      onSelectFolder: () => undefined,
      onCompose: () => undefined,
    };
    const plainListProps: MailThreadListProps = {
      folderTitle: 'Hộp thư đến',
      threads: SAMPLE_THREADS.slice(0, 2),
      selectedThreadId: 'th-1',
      searchQuery: '',
      quickFilter: 'all',
      onSearchChange: () => undefined,
      onQuickFilterChange: () => undefined,
      onSelectThread: () => undefined,
    };
    const gridListProps: MailThreadListProps = {
      ...plainListProps,
      onToggleBulkSelect: () => undefined,
      onToggleStar: () => undefined,
    };
    const readerProps: MailThreadReaderProps = {
      thread: SAMPLE_THREAD_DETAIL,
      canSend: false,
    };

    const railHtml = renderToStaticMarkup(<MailFolderRail {...railProps} />);
    const plainListHtml = renderToStaticMarkup(<MailThreadList {...plainListProps} />);
    const gridListHtml = renderToStaticMarkup(<MailThreadList {...gridListProps} />);
    const readerHtml = renderToStaticMarkup(<MailThreadReader {...readerProps} />);
    // Null thread with composerDraft but no onSendEmail renders Empty safely without throwing.
    const emptyReaderHtml = renderToStaticMarkup(
      <MailThreadReader thread={null} composerDraft={SAMPLE_DRAFT} />,
    );

    expect(railHtml).toContain('<nav');
    expect(railHtml).toContain('max-md:min-h-11');
    expect(plainListHtml).toContain('role="listbox"');
    expect(plainListHtml).toContain('role="option"');
    expect(gridListHtml).toContain('role="grid"');
    expect(gridListHtml).toContain('role="row"');
    expect(gridListHtml).toContain('role="gridcell"');
    expect(readerHtml).toContain('<main');
    expect(readerHtml).toContain('Chỉ xem');
    expect(readerHtml).toContain('sandbox="allow-popups allow-popups-to-escape-sandbox"');
    expect(emptyReaderHtml).toContain('mail-reader-empty');

    // Type-level reachability check so every exported contract type is verified by TypeScript & knip.
    const _typeCheck: {
      provider: MailProvider;
      scope: MailScope;
      accountStatus: MailAccountStatus;
      folderKind: MailFolderKind;
      memberRole: MailMemberRole;
      messageStatus: MailMessageStatus;
      draftVisibility: MailDraftVisibility;
      aiCategory: MailAiCategory;
      quickFilter: MailQuickFilter;
      composerMode: MailComposerMode;
      mobilePane: MailMobilePane;
      address: MailAddress;
      actionItem: MailAiActionItem;
      aiProposal: MailAiReplyDraftProposal;
      composerAttachment: MailComposerAttachment;
      syncStatus: MailSyncStatus;
    } = {
      provider: 'gmail',
      scope: 'private',
      accountStatus: 'active',
      folderKind: 'inbox',
      memberRole: 'manager',
      messageStatus: 'received',
      draftVisibility: 'author_only',
      aiCategory: 'invoice',
      quickFilter: 'all',
      composerMode: 'reply',
      mobilePane: 'list',
      address: { address: 'an@company.test' },
      actionItem: { id: 'a1', title: 'Xác nhận' },
      aiProposal: SAMPLE_THREAD_DETAIL.aiReplyDraft!,
      composerAttachment: SAMPLE_DRAFT.attachments[0]!,
      syncStatus: { state: 'synced', message: 'Đã đồng bộ' },
    };
    expect(_typeCheck.provider).toBe('gmail');
  });

  it('allows Bcc-only sending, remounts reply composer cleanly across threads, clears internal draft on prop mailbox switch, and replies to original recipients on outbound messages', async () => {
    // 1. Bcc-only send with empty To succeeds.
    const onSendBcc = vi.fn();
    const { container: bccContainer } = await mountNode(
      <MailComposer
        initialDraft={{ ...SAMPLE_DRAFT, to: [], cc: [], bcc: [] }}
        onSend={onSendBcc}
      />,
    );
    await act(async () => {
      clickNode(bccContainer.querySelector('button[data-testid="mail-composer-show-bcc-btn"]')!);
    });
    const bccInput = bccContainer.querySelector('[data-testid="mail-composer-bcc-input"]')!;
    await act(async () => {
      setInputValue(bccInput, 'khach@partner.example');
    });
    await act(async () => {
      clickNode(bccContainer.querySelector('button[data-testid="mail-composer-send-btn"]')!);
    });
    expect(onSendBcc).toHaveBeenCalledTimes(1);
    const bccPayload = onSendBcc.mock.calls[0]?.[0] as MailComposerSendPayload;
    expect(bccPayload.to).toEqual([]);
    expect(bccPayload.bcc).toEqual(['khach@partner.example']);

    // 2. Switching threads while replying resets MailComposer state cleanly (no stale recipients/subject).
    await domHarness.teardownScopedDom();
    const onSendThreadReply = vi.fn();
    const threadBDetail: MailThreadDetailView = {
      ...SAMPLE_THREADS[1]!,
      messages: [
        {
          id: 'msg-b-1',
          threadId: 'th-2',
          mailboxId: 'mb-personal',
          direction: 'inbound',
          status: 'received',
          from: { address: 'minh@company.test', name: 'Lê Minh' },
          to: [{ address: 'an@company.test', name: 'Nguyễn An' }],
          cc: [],
          subject: 'Lịch họp triển khai tuần này',
          sentAt: '2026-12-28T02:10:00.000Z',
          bodyText: 'Thứ Năm 10:00 họp nhé.',
          htmlPreviewUrl: null,
          htmlPreviewWithImagesUrl: null,
          hasRemoteImages: false,
          attachments: [],
        },
      ],
    };
    const { container: readerContainer, rerender: rerenderReader } = await mountNode(
      <MailThreadReader
        thread={SAMPLE_THREAD_DETAIL}
        composerDraft={{
          ...SAMPLE_DRAFT,
          draftId: null,
          mode: 'reply',
          replyToMessageId: 'msg-1',
          to: ['khach@partner.example'],
          subject: 'Re: Báo giá Q1 và hóa đơn điện tử',
          bodyText: 'Nháp của hội thoại A',
          draftVersion: 1,
        }}
        onSendEmail={onSendThreadReply}
      />,
    );
    expect(readerContainer.querySelector('[data-testid="mail-chip-to-khach@partner.example"]')).not.toBeNull();

    await rerenderReader(
      <MailThreadReader
        thread={threadBDetail}
        composerDraft={{
          ...SAMPLE_DRAFT,
          draftId: null,
          mode: 'reply',
          replyToMessageId: 'msg-b-1',
          to: ['minh@company.test'],
          subject: 'Re: Lịch họp triển khai tuần này',
          bodyText: '',
          draftVersion: 1,
        }}
        onSendEmail={onSendThreadReply}
      />,
    );
    expect(readerContainer.querySelector('[data-testid="mail-chip-to-khach@partner.example"]')).toBeNull();
    expect(readerContainer.querySelector('[data-testid="mail-chip-to-minh@company.test"]')).not.toBeNull();
    await act(async () => {
      clickNode(readerContainer.querySelector('button[data-testid="mail-composer-send-btn"]')!);
    });
    expect(onSendThreadReply).toHaveBeenCalledTimes(1);
    const replyPayload = onSendThreadReply.mock.calls[0]?.[0] as MailComposerSendPayload;
    expect(replyPayload.to).toEqual(['minh@company.test']);
    expect(replyPayload.replyToMessageId).toBe('msg-b-1');
    expect(replyPayload.bodyText).toBe('');

    // 3. Prop-driven selectedMailboxId switch immediately clears internalDraft even if target mailbox can send.
    await domHarness.teardownScopedDom();
    const editableMailboxes: MailAccountView[] = [
      SAMPLE_MAILBOXES[0]!,
      { ...SAMPLE_MAILBOXES[1]!, role: 'sender', status: 'active' },
    ];
    const { container: wsContainer, rerender: rerenderWs } = await mountNode(
      <MailWorkspace
        mailboxes={editableMailboxes}
        selectedMailboxId="mb-personal"
        folders={SAMPLE_FOLDERS}
        threads={SAMPLE_THREADS}
        activeThreadDetail={SAMPLE_THREAD_DETAIL}
      />,
    );
    await act(async () => {
      clickNode(wsContainer.querySelector('button[data-testid="mail-compose-btn"]')!);
    });
    expect(wsContainer.querySelector('[data-testid="mail-composer"]')).not.toBeNull();

    await rerenderWs(
      <MailWorkspace
        mailboxes={editableMailboxes}
        selectedMailboxId="mb-sales"
        folders={SAMPLE_FOLDERS}
        threads={SAMPLE_THREADS}
        activeThreadDetail={SAMPLE_THREAD_DETAIL}
      />,
    );
    expect(wsContainer.querySelector('[data-testid="mail-composer"]')).toBeNull();

    // 4. Replying and replying-all to an outbound self-sent message targets original recipients, not self.
    await domHarness.teardownScopedDom();
    const onSendOutboundReply = vi.fn();
    const outboundThreadDetail: MailThreadDetailView = {
      ...SAMPLE_THREADS[0]!,
      messages: [
        {
          id: 'msg-out-1',
          threadId: 'th-1',
          mailboxId: 'mb-personal',
          direction: 'outbound',
          status: 'sent',
          from: { address: 'an@company.test', name: 'Nguyễn An' },
          to: [{ address: 'khach@partner.example', name: 'Trần Bình' }],
          cc: [
            { address: 'ketoan@company.test', name: 'Kế toán' },
            { address: 'an@company.test', name: 'Nguyễn An' },
          ],
          subject: 'Báo giá Q1 và hóa đơn điện tử',
          sentAt: '2026-12-28T04:00:00.000Z',
          bodyText: 'Mình gửi lại báo giá cập nhật.',
          htmlPreviewUrl: null,
          htmlPreviewWithImagesUrl: null,
          hasRemoteImages: false,
          attachments: [],
        },
      ],
    };
    const { container: outContainer } = await mountNode(
      <MailWorkspace
        mailboxes={SAMPLE_MAILBOXES}
        folders={SAMPLE_FOLDERS}
        threads={SAMPLE_THREADS}
        activeThreadDetail={outboundThreadDetail}
        onSendEmail={onSendOutboundReply}
      />,
    );
    await act(async () => {
      clickNode(outContainer.querySelector('button[data-testid="mail-reader-reply-btn"]')!);
    });
    expect(outContainer.querySelector('[data-testid="mail-chip-to-khach@partner.example"]')).not.toBeNull();
    expect(outContainer.querySelector('[data-testid="mail-chip-to-an@company.test"]')).toBeNull();

    await act(async () => {
      clickNode(outContainer.querySelector('button[data-testid="mail-reader-reply-all-btn"]')!);
    });
    expect(outContainer.querySelector('[data-testid="mail-chip-to-khach@partner.example"]')).not.toBeNull();
    expect(outContainer.querySelector('[data-testid="mail-chip-to-an@company.test"]')).toBeNull();
    expect(outContainer.querySelector('[data-testid="mail-chip-cc-ketoan@company.test"]')).not.toBeNull();
    expect(outContainer.querySelector('[data-testid="mail-chip-cc-an@company.test"]')).toBeNull();

    // 5. Reply-all skips trailing saved drafts so original inbound Cc recipients are preserved.
    await domHarness.teardownScopedDom();
    const threadWithTrailingDraft: MailThreadDetailView = {
      ...SAMPLE_THREAD_DETAIL,
      messages: [
        SAMPLE_MESSAGE_HTML,
        {
          ...SAMPLE_MESSAGE_HTML,
          id: 'msg-vy-draft-last',
          direction: 'outbound',
          status: 'draft',
          from: { address: 'an@company.test', name: 'Nguyễn An' },
          to: [{ address: 'khach@partner.example', name: 'Trần Bình' }],
          cc: [],
          tainted: true,
          sentAt: '2026-12-28T05:00:00.000Z',
        },
      ],
    };
    const { container: draftSkipContainer } = await mountNode(
      <MailWorkspace
        mailboxes={SAMPLE_MAILBOXES}
        folders={SAMPLE_FOLDERS}
        threads={SAMPLE_THREADS}
        activeThreadDetail={threadWithTrailingDraft}
        onSendEmail={vi.fn()}
      />,
    );
    await act(async () => {
      clickNode(draftSkipContainer.querySelector('button[data-testid="mail-reader-reply-all-btn"]')!);
    });
    expect(draftSkipContainer.querySelector('[data-testid="mail-chip-to-khach@partner.example"]')).not.toBeNull();
    expect(draftSkipContainer.querySelector('[data-testid="mail-chip-cc-ketoan@company.test"]')).not.toBeNull();

    // 5b. An email with a Reply-To is answered there, and the open email says so before anything is sent (#13785).
    await domHarness.teardownScopedDom();
    const { container: replyToContainer } = await mountNode(
      <MailWorkspace
        mailboxes={SAMPLE_MAILBOXES}
        folders={SAMPLE_FOLDERS}
        threads={SAMPLE_THREADS}
        activeThreadDetail={{
          ...SAMPLE_THREAD_DETAIL,
          messages: [
            {
              ...SAMPLE_MESSAGE_HTML,
              from: { address: 'noreply@forms.example', name: 'Website' },
              replyTo: [{ address: 'lan@customer.example', name: 'Lan' }],
            },
          ],
        }}
        onSendEmail={vi.fn()}
      />,
    );
    expect(replyToContainer.querySelector('[data-testid="mail-message-reply-to-msg-1"]')?.textContent).toContain(
      'Lan <lan@customer.example>',
    );
    await act(async () => {
      clickNode(replyToContainer.querySelector('button[data-testid="mail-reader-reply-all-btn"]')!);
    });
    expect(replyToContainer.querySelector('[data-testid="mail-chip-to-lan@customer.example"]')).not.toBeNull();
    expect(replyToContainer.querySelector('[data-testid="mail-chip-to-noreply@forms.example"]')).toBeNull();
    expect(replyToContainer.querySelector('[data-testid="mail-chip-cc-ketoan@company.test"]')).not.toBeNull();
    // Shown only when it is where the answer really goes.
    const seen = (from: string, to: string, replyTo: string, direction: 'inbound' | 'outbound' = 'inbound') =>
      differentReplyTo(
        { direction, from: { address: from }, to: [{ address: to }], replyTo: [{ address: replyTo }] },
        'an@company.test',
      ).map((a) => a.address);
    expect(seen('a@x.test', 'an@company.test', 'A@x.test')).toEqual([]);
    expect(seen('a@x.test', 'an@company.test', 'an@company.test')).toEqual([]);
    expect(seen('an@company.test', 'buyer@x.test', 'support@company.test', 'outbound')).toEqual([]);
    expect(seen('an@company.test', 'an@company.test', 'lan@x.test')).toEqual(['lan@x.test']);

    // Older messages show a neutral Reply-To label; only the latest non-draft says where Reply sends.
    await domHarness.teardownScopedDom();
    const { container: multiReplyContainer } = await mountNode(
      <MailWorkspace
        mailboxes={SAMPLE_MAILBOXES}
        folders={SAMPLE_FOLDERS}
        threads={SAMPLE_THREADS}
        activeThreadDetail={{
          ...SAMPLE_THREAD_DETAIL,
          messages: [
            {
              ...SAMPLE_MESSAGE_HTML,
              id: 'msg-old',
              from: { address: 'noreply@forms.example', name: 'Website' },
              replyTo: [{ address: 'old@customer.example', name: 'Old' }],
            },
            {
              ...SAMPLE_MESSAGE_HTML,
              id: 'msg-new',
              from: { address: 'noreply@forms.example', name: 'Website' },
              replyTo: [{ address: 'new@customer.example', name: 'New' }],
            },
          ],
        }}
        onSendEmail={vi.fn()}
      />,
    );
    await act(async () => {
      clickNode(multiReplyContainer.querySelector('button[data-testid="mail-message-toggle-msg-old"]')!);
    });
    expect(multiReplyContainer.querySelector('[data-testid="mail-message-reply-to-msg-old"]')?.textContent).toBe(
      'Reply-To: Old <old@customer.example>',
    );
    expect(multiReplyContainer.querySelector('[data-testid="mail-message-reply-to-msg-new"]')?.textContent).toContain(
      'Trả lời sẽ gửi đến: New <new@customer.example>',
    );

    // Reply waits until thread messages load so it never falls back to summary participants without Reply-To.
    await domHarness.teardownScopedDom();
    const onLoadingReplyDraft = vi.fn();
    const { container: loadingReplyContainer } = await mountNode(
      <MailWorkspace
        mailboxes={SAMPLE_MAILBOXES}
        folders={SAMPLE_FOLDERS}
        threads={SAMPLE_THREADS}
        selectedThreadId="th-1"
        activeThreadDetail={null}
        onComposerDraftChange={onLoadingReplyDraft}
        onSendEmail={vi.fn()}
      />,
    );
    await act(async () => {
      clickNode(loadingReplyContainer.querySelector('button[data-testid="mail-reader-reply-btn"]')!);
    });
    expect(onLoadingReplyDraft).not.toHaveBeenCalled();

    // 6. Switching viewed thread keeps in-progress MailComposer edits intact for the same composer session (#13569).
    await domHarness.teardownScopedDom();
    const sharedSessionDraft: MailComposerDraft = {
      ...SAMPLE_DRAFT,
      draftId: null,
      threadId: SAMPLE_THREAD_DETAIL.id,
      mode: 'reply',
      replyToMessageId: 'msg-1',
      to: ['khach@partner.example'],
      subject: 'Re: Báo giá Q1 và hóa đơn điện tử',
      bodyText: 'Ban dau',
      draftVersion: 1,
      resetNonce: 42,
    };
    const { container: persistContainer, rerender: rerenderPersist } = await mountNode(
      <MailThreadReader
        thread={SAMPLE_THREAD_DETAIL}
        composerDraft={sharedSessionDraft}
        onSendEmail={vi.fn()}
      />,
    );
    const bodyInput = persistContainer.querySelector('textarea[data-testid="mail-composer-body-input"]')!;
    await act(async () => {
      setInputValue(bodyInput, 'Noi dung dang soan chua kip luu');
    });
    await rerenderPersist(
      <MailThreadReader
        thread={threadBDetail}
        composerDraft={sharedSessionDraft}
        onSendEmail={vi.fn()}
      />,
    );
    const bodyInputAfterSwitch = persistContainer.querySelector(
      'textarea[data-testid="mail-composer-body-input"]',
    ) as unknown as { value: string };
    expect(bodyInputAfterSwitch.value).toBe('Noi dung dang soan chua kip luu');

    // Transitioning thread -> null (e.g. search empties list) -> thread also keeps unsaved edits intact.
    await rerenderPersist(
      <MailThreadReader
        thread={null}
        composerDraft={sharedSessionDraft}
        onSendEmail={vi.fn()}
      />,
    );
    const bodyInputWhenNull = persistContainer.querySelector(
      'textarea[data-testid="mail-composer-body-input"]',
    ) as unknown as { value: string };
    expect(bodyInputWhenNull.value).toBe('Noi dung dang soan chua kip luu');

    await rerenderPersist(
      <MailThreadReader
        thread={SAMPLE_THREAD_DETAIL}
        composerDraft={sharedSessionDraft}
        onSendEmail={vi.fn()}
      />,
    );
    const bodyInputRestored = persistContainer.querySelector(
      'textarea[data-testid="mail-composer-body-input"]',
    ) as unknown as { value: string };
    expect(bodyInputRestored.value).toBe('Noi dung dang soan chua kip luu');

    // 7. Expanding a collapsed message invokes onMessageExpand so expired preview tickets can re-mint (#13569).
    await domHarness.teardownScopedDom();
    const onMessageExpand = vi.fn();
    const twoMsgThread: MailThreadDetailView = {
      ...SAMPLE_THREAD_DETAIL,
      messages: [
        SAMPLE_MESSAGE_HTML,
        {
          ...SAMPLE_MESSAGE_HTML,
          id: 'msg-2-latest',
          sentAt: '2026-12-28T06:00:00.000Z',
        },
      ],
    };
    const { container: expandContainer } = await mountNode(
      <MailThreadReader
        thread={twoMsgThread}
        onMessageExpand={onMessageExpand}
      />,
    );
    await act(async () => {
      clickNode(expandContainer.querySelector(`button[data-testid="mail-message-toggle-${SAMPLE_MESSAGE_HTML.id}"]`)!);
    });
    expect(onMessageExpand).toHaveBeenCalledTimes(1);
    expect(onMessageExpand).toHaveBeenCalledWith(SAMPLE_MESSAGE_HTML.id);
    // Collapsing again does not re-trigger onMessageExpand.
    await act(async () => {
      clickNode(expandContainer.querySelector(`button[data-testid="mail-message-toggle-${SAMPLE_MESSAGE_HTML.id}"]`)!);
    });
    expect(onMessageExpand).toHaveBeenCalledTimes(1);

    // 8. Before iframe onLoad (lazy offscreen or expired ticket re-mint), newer URLs are adopted;
    // once loaded, proactive background refreshes keep src stable without mid-read reload,
    // while pruning expired URLs or toggling remote images updates src immediately (#13569).
    await domHarness.teardownScopedDom();
    const { container: frameContainer, rerender: rerenderFrame } = await mountNode(
      <MailMessageFrame
        message={{
          ...SAMPLE_MESSAGE_HTML,
          htmlPreviewUrl: '/api/mail/message-preview?ticket=t1-expired',
          htmlPreviewWithImagesUrl: null,
        }}
      />,
    );
    const frameEl = frameContainer.querySelector('iframe[data-testid="mail-message-iframe"]')!;
    expect(frameEl.getAttribute('src')).toBe('/api/mail/message-preview?ticket=t1-expired');
    // Before load fires (lazy/expired), re-minted URL replaces the expired one immediately.
    await rerenderFrame(
      <MailMessageFrame
        message={{
          ...SAMPLE_MESSAGE_HTML,
          htmlPreviewUrl: '/api/mail/message-preview?ticket=t2-fresh',
          htmlPreviewWithImagesUrl: null,
        }}
      />,
    );
    expect(
      frameContainer.querySelector('iframe[data-testid="mail-message-iframe"]')?.getAttribute('src'),
    ).toBe('/api/mail/message-preview?ticket=t2-fresh');
    // Once iframe finishes loading, proactive background refresh keeps mounted src pinned.
    await act(async () => {
      frameContainer
        .querySelector('iframe[data-testid="mail-message-iframe"]')!
        .dispatchEvent({ type: 'load', bubbles: false, cancelable: false });
    });
    await rerenderFrame(
      <MailMessageFrame
        message={{
          ...SAMPLE_MESSAGE_HTML,
          htmlPreviewUrl: '/api/mail/message-preview?ticket=t3-bg-refresh',
          htmlPreviewWithImagesUrl: null,
        }}
      />,
    );
    expect(
      frameContainer.querySelector('iframe[data-testid="mail-message-iframe"]')?.getAttribute('src'),
    ).toBe('/api/mail/message-preview?ticket=t2-fresh');
    // Pruning an expired URL (null) and re-minting adopts the new ticket.
    await rerenderFrame(
      <MailMessageFrame
        message={{
          ...SAMPLE_MESSAGE_HTML,
          htmlPreviewUrl: null,
          htmlPreviewWithImagesUrl: null,
        }}
      />,
    );
    await rerenderFrame(
      <MailMessageFrame
        message={{
          ...SAMPLE_MESSAGE_HTML,
          htmlPreviewUrl: '/api/mail/message-preview?ticket=t4-reminted',
          htmlPreviewWithImagesUrl: null,
        }}
      />,
    );
    expect(
      frameContainer.querySelector('iframe[data-testid="mail-message-iframe"]')?.getAttribute('src'),
    ).toBe('/api/mail/message-preview?ticket=t4-reminted');
    await act(async () => {
      clickNode(frameContainer.querySelector('button[data-testid="mail-show-remote-images-btn"]')!);
    });
    await rerenderFrame(
      <MailMessageFrame
        message={{
          ...SAMPLE_MESSAGE_HTML,
          htmlPreviewUrl: '/api/mail/message-preview?ticket=t4-reminted',
          htmlPreviewWithImagesUrl: '/api/mail/message-preview?ticket=t4-img&allowRemoteImages=1',
        }}
      />,
    );
    expect(
      frameContainer.querySelector('iframe[data-testid="mail-message-iframe"]')?.getAttribute('src'),
    ).toBe('/api/mail/message-preview?ticket=t4-img&allowRemoteImages=1');
  });
});
