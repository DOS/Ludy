// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave B Ludy Mail features (#13864):
// 1. Header-injection-safe RFC 5322 `.eml` export (CRLF/NUL stripping, RFC 2047 UTF-8 headers,
//    Base64 UTF-8 body wrapped at 76 chars, multi-message multipart/mixed with collision-free boundary,
//    honest summary note, filename sanitization, and blob URL revocation).
// 2. Search filter operator parser & composer (has:attachment, is:unread, is:flagged, is:important,
//    from:<value>, quoted Vietnamese names, preserving #13745 accent-free search, idempotent insert,
//    single-token removal, and client-side matching).
// 3. MailThreadList from: helper chip focus/insert and removable active filter chips without duplicating quick filters.
// 4. MailThreadReader Expand all / Collapse all toggle on multi-message threads (aria-expanded + onMessageExpand),
//    Print & .eml export buttons accessible to read-only viewers, and safe plain-text MailThreadPrintDialog.
import { act, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
  buildEmlFilename,
  buildMessageEml,
  buildThreadEml,
  downloadEmlFile,
  encodeBase64MimeBody,
  encodeRfc2047Header,
  formatRfc5322Mailbox,
  sanitizeMessageIdHeader,
  sanitizeRfc5322HeaderValue,
} from '../src/components/mail/mail-export.ts';
import {
  composeMailServerSearchQuery,
  composeMailServerSenderQuery,
  insertMailSearchToken,
  parseMailSearchQuery,
  removeMailSearchToken,
  resolveMailSearchScope,
  threadMatchesFromTerms,
  threadMatchesParsedSearch,
} from '../src/components/mail/mail-search-filters.ts';
import { MailThreadList } from '../src/components/mail/mail-thread-list.tsx';
import {
  MailThreadPrintDialog,
  formatMailPrintTimestamp,
} from '../src/components/mail/mail-thread-print-dialog.tsx';
import { MailThreadReader } from '../src/components/mail/mail-thread-reader.tsx';
import { mergeThreadPages } from '../src/components/mail/mail-mappers.ts';
import type {
  MailMessageView,
  MailThreadDetailView,
  MailThreadSummaryView,
} from '../src/components/mail/types.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function decodeBase64Utf8(b64: string): string {
  const clean = b64.replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

const MSG_1: MailMessageView = {
  id: 'msg-1',
  threadId: 'th-1',
  mailboxId: 'mb-1',
  direction: 'inbound',
  status: 'received',
  from: { address: 'ketoan@congty.test', name: 'Nguyễn Lan' },
  to: [{ address: 'sales@ludy.test', name: 'Phòng Kinh doanh' }],
  cc: [{ address: 'ceo@ludy.test', name: 'Trần Minh' }],
  replyTo: [{ address: 'reply@congty.test', name: 'Hỗ trợ' }],
  subject: 'Hóa đơn VAT tháng 12',
  sentAt: '2026-12-29T08:00:00.000Z',
  rfcMessageId: '<inv-12@congty.test>',
  inReplyTo: null,
  referencesIds: [],
  bodyText: 'Chào anh/chị,\nVui lòng kiểm tra hóa đơn đính kèm.\n<script>alert(1)</script>',
  hasRemoteImages: false,
  attachments: [
    {
      id: 'att-1',
      filename: 'hoa-don-12.pdf',
      contentType: 'application/pdf',
      sizeBytes: 24576,
      invoiceCandidate: true,
    },
  ],
};

const MSG_2: MailMessageView = {
  id: 'msg-2',
  threadId: 'th-1',
  mailboxId: 'mb-1',
  direction: 'outbound',
  status: 'sent',
  from: { address: 'sales@ludy.test', name: 'Ludy Sales' },
  to: [{ address: 'reply@congty.test', name: 'Hỗ trợ' }],
  cc: [],
  subject: 'Re: Hóa đơn VAT tháng 12',
  sentAt: '2026-12-29T09:15:00.000Z',
  rfcMessageId: '<re-inv-12@ludy.test>',
  inReplyTo: '<inv-12@congty.test>',
  referencesIds: ['<inv-12@congty.test>'],
  bodyText: 'Đã nhận được hóa đơn, cảm ơn chị Lan.',
  hasRemoteImages: false,
  attachments: [],
};

const THREAD_MULTI: MailThreadDetailView = {
  id: 'th-1',
  mailboxId: 'mb-1',
  subject: 'Hóa đơn VAT tháng 12',
  snippet: 'Đã nhận được hóa đơn',
  participants: [
    { address: 'ketoan@congty.test', name: 'Nguyễn Lan' },
    { address: 'sales@ludy.test', name: 'Ludy Sales' },
  ],
  lastMessageAt: '2026-12-29T09:15:00.000Z',
  messageCount: 2,
  unreadCount: 0,
  isFlagged: false,
  isImportant: false,
  hasAttachments: true,
  hasInvoiceCandidate: true,
  labels: [],
  messages: [MSG_1, MSG_2],
};

const THREAD_SINGLE: MailThreadDetailView = {
  ...THREAD_MULTI,
  id: 'th-single',
  messageCount: 1,
  messages: [MSG_1],
};

const SUMMARY_THREADS: MailThreadSummaryView[] = [
  {
    id: 't-1',
    mailboxId: 'mb-1',
    subject: 'Hóa đơn tháng 12',
    snippet: 'Đính kèm PDF VAT',
    participants: [{ address: 'lan@congty.test', name: 'Nguyễn Lan' }],
    lastMessageAt: '2026-12-29T08:00:00.000Z',
    messageCount: 2,
    unreadCount: 1,
    isFlagged: false,
    isImportant: true,
    hasAttachments: true,
    hasInvoiceCandidate: true,
    labels: [],
  },
  {
    id: 't-2',
    mailboxId: 'mb-1',
    subject: 'Lịch họp tuần',
    snippet: 'Cập nhật tiến độ',
    participants: [{ address: 'minh@partner.test', name: 'Trần Minh' }],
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

describe('Mail Wave B header-injection-safe .eml export (#13864)', () => {
  it('strips CR, LF, NUL, and control characters from header values and rejects injected addresses', () => {
    expect(sanitizeRfc5322HeaderValue('Hello\r\nBcc: evil@attacker.test\0\x07!')).toBe(
      'Hello Bcc: evil@attacker.test!',
    );
    expect(formatRfc5322Mailbox({ address: 'ok@example.com\r\nBcc: x@example.net', name: 'Bad' })).toBeNull();
    expect(formatRfc5322Mailbox({ address: 'ok\0@example.com', name: 'NullByte' })).toBeNull();
    expect(formatRfc5322Mailbox({ address: 'a@example.com, c@example.org', name: 'Multi' })).toBeNull();
    expect(
      formatRfc5322Mailbox({ address: 'user@example.com', name: 'Line1\r\nBcc: evil@example.test' }),
    ).toBe('"Line1 Bcc: evil@example.test" <user@example.com>');
    expect(sanitizeMessageIdHeader('<id-1\r\nX-Evil: 1@example.com>')).toBeNull();
    expect(sanitizeMessageIdHeader('<id\0-1@example.com>')).toBeNull();
    expect(sanitizeMessageIdHeader('<id-1@example.com>')).toBe('<id-1@example.com>');
  });

  it('encodes Vietnamese UTF-8 headers as RFC 2047 words (<= 75 chars) and bodies as 76-char Base64 CRLF', () => {
    const encoded = encodeRfc2047Header(
      'Hóa đơn giá trị gia tăng quý 4 năm 2026 từ Công ty TNHH Phát triển Phần mềm',
    );
    for (const part of encoded.split('\r\n ')) {
      expect(part.startsWith('=?UTF-8?B?')).toBe(true);
      expect(part.endsWith('?=')).toBe(true);
      expect(part.length).toBeLessThanOrEqual(75);
    }

    const longVietnameseBody = 'Báo giá chi tiết tháng 12\nDòng thứ hai\r\nDòng thứ ba\0sạch '.repeat(10);
    const encodedBody = encodeBase64MimeBody(longVietnameseBody);
    for (const line of encodedBody.split('\r\n')) {
      expect(line.length).toBeLessThanOrEqual(76);
    }
    const decoded = decodeBase64Utf8(encodedBody);
    expect(decoded).not.toContain('\0');
    expect(decoded).toContain('Báo giá chi tiết tháng 12\r\nDòng thứ hai\r\nDòng thứ ba');
  });

  it('forces RFC 2047 Base64 encoding when printable ASCII headers or display names contain literal =?', () => {
    const spoof = '=?UTF-8?B?RmFrZSBTdWJqZWN0?=';
    const encodedHeader = encodeRfc2047Header(spoof);
    expect(encodedHeader.startsWith('=?UTF-8?B?')).toBe(true);
    expect(encodedHeader.endsWith('?=')).toBe(true);
    const b64Payload = encodedHeader.slice('=?UTF-8?B?'.length, -2);
    expect(decodeBase64Utf8(b64Payload)).toBe(spoof);

    const encodedMailbox = formatRfc5322Mailbox({
      address: 'sender@example.test',
      name: 'Fake =?iso-8859-1?Q?Name?=',
    });
    expect(encodedMailbox).not.toBeNull();
    expect(encodedMailbox!.startsWith('=?UTF-8?B?')).toBe(true);
    expect(encodedMailbox!).toContain('<sender@example.test>');
    const nameWord = encodedMailbox!.slice(0, encodedMailbox!.indexOf(' <'));
    expect(decodeBase64Utf8(nameWord.slice('=?UTF-8?B?'.length, -2))).toBe(
      'Fake =?iso-8859-1?Q?Name?=',
    );

    expect(encodeRfc2047Header('Plain ASCII Subject')).toBe('Plain ASCII Subject');
    expect(formatRfc5322Mailbox({ address: 'a@example.test', name: 'Plain Name' })).toBe(
      'Plain Name <a@example.test>',
    );
  });

  it('sanitizes .eml filenames against path traversal, bidi overrides, and reserved characters', () => {
    expect(buildEmlFilename('../../invoice:12/2026*\u202e.txt', 'id-1')).toBe('invoice122026.txt.eml');
    expect(buildEmlFilename('   ', 'fallback-id')).toBe('fallback-id.eml');
    expect(buildEmlFilename('///', 'fallback-id')).toBe('fallback-id.eml');
    expect(buildEmlFilename('Bao gia thang 12', 'id-1')).toBe('Bao-gia-thang-12.eml');
    expect(buildEmlFilename('report.eml', 'id-1')).toBe('report.eml');
    expect(buildEmlFilename('CON', 'id-1')).toBe('_CON.eml');
    expect(buildEmlFilename('nul.txt', 'id-1')).toBe('_nul.txt.eml');

    // Codepoint-safe truncation keeps astral characters intact (no lone high surrogate).
    const emojiSubject = `${'a'.repeat(79)}🚀trailing`;
    const emojiFilename = buildEmlFilename(emojiSubject, 'id-1');
    expect(emojiFilename).toBe(`${'a'.repeat(79)}🚀.eml`);
    expect(Array.from(emojiFilename.replace(/\.eml$/, ''))).toHaveLength(80);

    // Trailing dots and hyphens introduced by truncation are trimmed afterward.
    expect(buildEmlFilename(`${'a'.repeat(79)}-rest`, 'id-1')).toBe(`${'a'.repeat(79)}.eml`);
    expect(buildEmlFilename(`${'a'.repeat(77)}...rest`, 'id-1')).toBe(`${'a'.repeat(77)}.eml`);
    expect(buildEmlFilename('', `${'b'.repeat(39)}-rest`)).toBe(`${'b'.repeat(39)}.eml`);
  });

  it('builds safe single-message and multi-message multipart/mixed .eml archives with honest summary notes', () => {
    const injectedMessage: MailMessageView = {
      ...MSG_1,
      subject: 'Invoice\r\nBcc: attacker@evil.example',
      from: { address: 'sender@congty.test', name: 'Sender\r\nInjected: yes' },
    };
    const singleEml = buildMessageEml(injectedMessage);
    const [rawHeaders, rawBody] = singleEml.split('\r\n\r\n');
    expect(rawHeaders).not.toMatch(/\r\nBcc:/i);
    expect(rawHeaders).not.toMatch(/\r\nInjected:/i);
    expect(rawHeaders).toContain('MIME-Version: 1.0');
    expect(rawHeaders).toContain('Content-Transfer-Encoding: base64');
    expect(rawHeaders).toContain('X-Ludy-Export-Format: summary-archive');
    expect(rawHeaders).toContain('Message-ID: <inv-12@congty.test>');
    expect(rawHeaders).toContain('Reply-To:');

    const decodedBody = decodeBase64Utf8(rawBody!);
    expect(decodedBody).toContain('hoa-don-12.pdf (application/pdf, 24 KB)');
    expect(decodedBody).toContain('binary bytes not embedded');

    const threadEml = buildThreadEml(THREAD_MULTI);
    expect(threadEml).toMatch(/Content-Type: multipart\/mixed; boundary="ludy-mail-[A-Za-z0-9]+-[0-9a-f]{24}"/);
    expect(threadEml).toContain('Content-Type: message/rfc822');
    expect(threadEml).toContain('In-Reply-To: <inv-12@congty.test>');
    expect(threadEml).toContain('References: <inv-12@congty.test>');

    // 55 recipients and long References chain fold across lines so no line exceeds RFC 5322's 998-char limit.
    const crowdedMessage: MailMessageView = {
      ...MSG_1,
      to: Array.from({ length: 55 }, (_, i) => ({
        address: `recipient-${i}@long-example-domain.test`,
        name: `Recipient ${i}`,
      })),
      referencesIds: Array.from({ length: 20 }, (_, i) => `<ref-${i}-${'a'.repeat(50)}@example.test>`),
      subject: `https://example.test/${'segment/'.repeat(18)}invoice`,
      status: 'draft',
    };
    const crowdedEml = buildMessageEml(crowdedMessage);
    const [crowdedHeaders, crowdedBody] = crowdedEml.split('\r\n\r\n');
    for (const line of crowdedHeaders!.split('\r\n')) {
      expect(line.length).toBeLessThanOrEqual(998);
    }
    expect(crowdedHeaders).toContain('X-Ludy-Message-Status: draft');
    // Long single-token URL subject is RFC-2047-encoded instead of hard-split with an injected space.
    expect(crowdedHeaders).toContain('Subject: =?UTF-8?B?');
    const decodedCrowdedBody = decodeBase64Utf8(crowdedBody!);
    expect(decodedCrowdedBody).toContain('[Message status: DRAFT]');
  });

  it('downloads .eml as message/rfc822 blob and revokes the blob URL cleanly', async () => {
    const harness = createScopedDomHarness();
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    const createSpy = vi.fn(() => 'blob:mock-eml-1');
    const revokeSpy = vi.fn();
    URL.createObjectURL = createSpy as unknown as typeof URL.createObjectURL;
    URL.revokeObjectURL = revokeSpy as unknown as typeof URL.revokeObjectURL;
    vi.useFakeTimers();

    try {
      harness.installScopedDom();
      const origCreateElement = document.createElement.bind(document);
      let clickedDownload = '';
      vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
        const el = origCreateElement(tagName) as unknown as FakeDomNode & {
          download?: string;
          click: () => void;
          remove: () => void;
        };
        if (tagName === 'a') {
          el.click = () => {
            clickedDownload = String(el.download ?? '');
          };
          el.remove = () => {
            el.parentNode?.removeChild(el);
          };
        }
        return el as unknown as HTMLElement;
      });

      downloadEmlFile('../hoa don/12', 'Subject: Test\r\n\r\nBody');
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(clickedDownload).toBe('hoa-don12.eml');
      expect(revokeSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1000);
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-eml-1');
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
      await harness.teardownScopedDom();
    }
  });
});

describe('Mail Wave B search filter chips & composition (#13864)', () => {
  it('parses operators cleanly while preserving Vietnamese accent-free free text and colons', () => {
    const parsed = parseMailSearchQuery(
      'hoa don has:attachment is:unread from:"Nguyễn Lan" luc 10:30 from:',
    );
    expect(parsed.attachmentsOnly).toBe(true);
    expect(parsed.unreadOnly).toBe(true);
    expect(parsed.flaggedOnly).toBe(false);
    expect(parsed.importantOnly).toBe(false);
    expect(parsed.fromTerms).toEqual(['Nguyễn Lan']);
    expect(parsed.freeText).toBe('hoa don luc 10:30');
    expect(parsed.tokens.map((t) => t.kind)).toEqual(['has_attachment', 'is_unread', 'from']);
    expect(composeMailServerSearchQuery(parsed)).toBe('hoa don luc 10:30');
    expect(composeMailServerSenderQuery(parsed)).toBe('Nguyễn Lan');

    // Space after `from:` consumes the next non-operator word or quoted phrase.
    const spaced = parseMailSearchQuery('hoa don from: lan is:unread');
    expect(spaced.fromTerms).toEqual(['lan']);
    expect(spaced.unreadOnly).toBe(true);
    expect(spaced.freeText).toBe('hoa don');
    expect(removeMailSearchToken('hoa don from: lan is:unread', spaced.tokens.find((t) => t.kind === 'from')!)).toBe(
      'hoa don is:unread',
    );

    const spacedQuoted = parseMailSearchQuery('from:   "Nguyễn Lan" bao gia');
    expect(spacedQuoted.fromTerms).toEqual(['Nguyễn Lan']);
    expect(spacedQuoted.freeText).toBe('bao gia');

    // Next token is a recognized operator: do not consume it as sender text.
    const beforeOperator = parseMailSearchQuery('from: is:unread has:attachment');
    expect(beforeOperator.fromTerms).toEqual([]);
    expect(beforeOperator.unreadOnly).toBe(true);
    expect(beforeOperator.attachmentsOnly).toBe(true);
    expect(beforeOperator.tokens.map((t) => t.kind)).toEqual(['is_unread', 'has_attachment']);

    // Removing an operator right after a bare `from:` must not promote trailing free text into a sender filter.
    const danglingFromQuery = 'hoa don from: is:unread lan';
    const danglingParsed = parseMailSearchQuery(danglingFromQuery);
    const unreadToken = danglingParsed.tokens.find((t) => t.kind === 'is_unread')!;
    const afterRemoveUnread = removeMailSearchToken(danglingFromQuery, unreadToken);
    expect(afterRemoveUnread).toBe('hoa don lan');
    expect(parseMailSearchQuery(afterRemoveUnread).fromTerms).toEqual([]);
    expect(parseMailSearchQuery(afterRemoveUnread).freeText).toBe('hoa don lan');

    const repeatedBareFrom = 'from: from: is:unread lan';
    const repeatedUnreadToken = parseMailSearchQuery(repeatedBareFrom).tokens.find((t) => t.kind === 'is_unread')!;
    expect(removeMailSearchToken(repeatedBareFrom, repeatedUnreadToken)).toBe('lan');

    const beforeFromOperator = parseMailSearchQuery('from: from: minh');
    expect(beforeFromOperator.fromTerms).toEqual(['minh']);
    expect(beforeFromOperator.freeText).toBe('');

    const trailingSpace = parseMailSearchQuery('from:   ');
    expect(trailingSpace.fromTerms).toEqual([]);
    expect(trailingSpace.tokens).toEqual([]);
  });

  it('inserts from: idempotently and removes a single chip without losing accent-free keywords', () => {
    expect(insertMailSearchToken('bao gia', 'from:')).toBe('bao gia from:');
    expect(insertMailSearchToken('bao gia from:', 'from:')).toBe('bao gia from:');
    expect(insertMailSearchToken('bao gia from:lan', 'from:')).toBe('bao gia from:lan');
    expect(insertMailSearchToken('', 'from:')).toBe('from:');

    const query = 'hoa don has:attachment from:lan@congty.test';
    const parsed = parseMailSearchQuery(query);
    const attachmentToken = parsed.tokens.find((t) => t.kind === 'has_attachment')!;
    expect(removeMailSearchToken(query, attachmentToken)).toBe('hoa don from:lan@congty.test');
  });

  it('matches Vietnamese sender names accent-free and composes with quickFilter pagination', () => {
    expect(threadMatchesFromTerms(SUMMARY_THREADS[0]!, ['nguyen lan'])).toBe(true);
    expect(threadMatchesFromTerms(SUMMARY_THREADS[0]!, ['congty.test'])).toBe(true);
    expect(threadMatchesFromTerms(SUMMARY_THREADS[0]!, ['minh'])).toBe(false);

    const parsed = parseMailSearchQuery('has:attachment from:"nguyen lan" hoa don');
    expect(threadMatchesParsedSearch(SUMMARY_THREADS[0]!, parsed, { unreadOnly: true })).toBe(true);
    expect(threadMatchesParsedSearch(SUMMARY_THREADS[1]!, parsed)).toBe(false);

    const merged = mergeThreadPages({
      firstPage: [],
      laterPages: [
        {
          id: 't-1',
          mailboxId: 'mb-1',
          providerThreadId: 'p-1',
          subject: 'Hóa đơn',
          snippet: 'PDF',
          participants: [{ email: 'lan@congty.test', name: 'Nguyễn Lan' }],
          lastMessageAt: '2026-12-29T08:00:00.000Z',
          messageCount: 1,
          unreadCount: 1,
          isFlagged: false,
          isImportant: false,
          hasAttachments: true,
          hasInvoiceCandidate: true,
          labels: [],
          privateDraftAuthorUserId: null,
          createdAt: '2026-12-29T08:00:00.000Z',
          updatedAt: '2026-12-29T08:00:00.000Z',
        },
        {
          id: 't-2',
          mailboxId: 'mb-1',
          providerThreadId: 'p-2',
          subject: 'Không tệp',
          snippet: 'Text',
          participants: [{ email: 'lan@congty.test', name: 'Nguyễn Lan' }],
          lastMessageAt: '2026-12-29T07:00:00.000Z',
          messageCount: 1,
          unreadCount: 1,
          isFlagged: false,
          isImportant: false,
          hasAttachments: false,
          hasInvoiceCandidate: false,
          labels: [],
          privateDraftAuthorUserId: null,
          createdAt: '2026-12-29T07:00:00.000Z',
          updatedAt: '2026-12-29T07:00:00.000Z',
        },
      ],
      quickFilter: 'unread',
      keptThreads: [],
      extraFlags: { attachmentsOnly: true },
    });
    expect(merged.map((t) => t.id)).toEqual(['t-1']);
  });
});

describe('Mail Wave B mounted DOM behavior (#13864)', () => {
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

  it('inserts from: on chip click, focuses search box, and removes active token chips cleanly', async () => {
    const onSearchChange = vi.fn();
    const { container, root } = createContainer();

    await act(async () => {
      root.render(
        <MailThreadList
          folderTitle="Hộp thư đến"
          threads={SUMMARY_THREADS}
          selectedThreadId={null}
          searchQuery="hoa don"
          quickFilter="unread"
          onSearchChange={onSearchChange}
          onQuickFilterChange={vi.fn()}
          onSelectThread={vi.fn()}
        />,
      );
    });

    // No duplicate unread/attachment buttons.
    expect(container.querySelectorAll('[data-testid="mail-filter-unread"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="mail-filter-attachments"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="mail-filter-from-btn"]')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="mail-filter-from-btn"]')!);
    });
    expect(onSearchChange).toHaveBeenCalledWith('hoa don from:');
    expect(document.activeElement).toBe(container.querySelector('[data-testid="mail-search-input"]'));

    await act(async () => {
      root.render(
        <MailThreadList
          folderTitle="Hộp thư đến"
          threads={SUMMARY_THREADS}
          selectedThreadId={null}
          searchQuery="hoa don has:attachment from:lan"
          quickFilter="unread"
          onSearchChange={onSearchChange}
          onQuickFilterChange={vi.fn()}
          onSelectThread={vi.fn()}
        />,
      );
    });

    const removeAttachment = container.querySelector('[data-testid="mail-active-search-chip-has_attachment"]');
    expect(removeAttachment).not.toBeNull();
    await act(async () => {
      clickNode(removeAttachment!);
    });
    expect(onSearchChange).toHaveBeenCalledWith('hoa don from:lan');
  });

  it('searches the whole mailbox by default, and starts in the folder in Spam and Trash (#13965)', () => {
    const scope = (query: string, folderKind: 'inbox' | 'spam' | 'trash' | undefined, chosen: 'mailbox' | 'folder' | null = null) =>
      resolveMailSearchScope({ parsed: parseMailSearchQuery(query), chosen, folderKind });
    expect(scope('bao gia', 'inbox')).toBe('mailbox');
    expect(scope('is:unread', 'inbox')).toBe('mailbox');
    expect(scope('from:lan', undefined)).toBe('mailbox');
    expect(scope('bao gia', 'spam')).toBe('folder');
    expect(scope('bao gia', 'trash')).toBe('folder');
    expect(scope('bao gia', 'inbox', 'folder')).toBe('folder');
    expect(scope('bao gia', 'trash', 'mailbox')).toBe('mailbox');
    // Nothing is searched yet, whatever was chosen before.
    for (const query of ['', '   ', 'from:']) expect(scope(query, 'inbox', 'folder')).toBeNull();
  });

  it('says where a search looks, switches it, and shows the folder of each result (#13965)', async () => {
    const onSearchScopeChange = vi.fn();
    const { container, root } = createContainer();
    const thread = { ...SUMMARY_THREADS[0]!, folderIds: ['f-archive', 'f-gone'], labels: ['Lưu trữ', 'Gấp'] };
    const chips = (name: string) => (container.textContent ?? '').split(name).length - 1;
    const show = (searchScope: 'mailbox' | 'folder' | null, threads: MailThreadSummaryView[]) =>
      act(async () => {
        root.render(
          <MailThreadList
            folderTitle="Hộp thư đến"
            threads={threads}
            selectedThreadId={null}
            searchQuery={searchScope ? 'hoa don' : ''}
            quickFilter="all"
            searchScope={searchScope}
            onSearchScopeChange={onSearchScopeChange}
            folderNames={{ 'f-archive': 'Lưu trữ', 'f-inbox': 'Hộp thư đến' }}
            onSearchChange={vi.fn()}
            onQuickFilterChange={vi.fn()}
            onSelectThread={vi.fn()}
          />,
        );
      });
    const pressed = (scope: string) =>
      container.querySelector(`[data-testid="mail-search-scope-${scope}"]`)!.getAttribute('aria-pressed');
    const badge = (folderId: string) =>
      container.querySelector(`[data-testid="mail-thread-folder-${thread.id}-${folderId}"]`);

    await show(null, [thread]);
    expect(container.querySelector('[data-testid="mail-search-scope"]')).toBeNull();
    expect(badge('f-archive')).toBeNull();

    await show('mailbox', [thread]);
    expect(container.querySelector('h1')!.textContent).toBe('Kết quả tìm kiếm');
    expect(pressed('mailbox')).toBe('true');
    expect(pressed('folder')).toBe('false');
    expect(badge('f-archive')!.textContent).toBe('Lưu trữ');
    // A label that is one of the folders shown is not repeated (#13992).
    expect(chips('Lưu trữ')).toBe(1);
    expect(chips('Gấp')).toBe(1);
    expect(badge('f-gone')).toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mail-search-scope-folder"]')!);
    });
    expect(onSearchScopeChange).toHaveBeenCalledWith('folder');

    // An empty result of one folder points to the whole mailbox.
    await show('folder', []);
    expect(container.querySelector('h1')!.textContent).toBe('Hộp thư đến');
    expect(container.querySelector('[data-testid="mail-thread-list-empty"]')!.textContent).toContain('Cả hộp thư');
  });

  it('shows Expand/Collapse all only on multi-message threads and notifies onMessageExpand', async () => {
    const onMessageExpand = vi.fn();
    const { container, root } = createContainer();

    await act(async () => {
      root.render(<MailThreadReader thread={THREAD_SINGLE} canSend={false} />);
    });
    expect(container.querySelector('[data-testid="mail-toggle-expand-all-btn"]')).toBeNull();
    // Read-only viewers can still print and export .eml for accounting archives.
    expect(container.querySelector('[data-testid="mail-reader-print-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mail-reader-export-eml-btn"]')).not.toBeNull();

    await act(async () => {
      root.render(
        <MailThreadReader
          thread={THREAD_MULTI}
          canSend={false}
          onMessageExpand={onMessageExpand}
        />,
      );
    });

    const toggleAll = container.querySelector('[data-testid="mail-toggle-expand-all-btn"]')!;
    expect(toggleAll.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="mail-message-toggle-msg-1"]')!.getAttribute('aria-expanded')).toBe(
      'false',
    );
    expect(container.querySelector('[data-testid="mail-message-toggle-msg-2"]')!.getAttribute('aria-expanded')).toBe(
      'true',
    );

    await act(async () => {
      clickNode(toggleAll);
    });
    expect(toggleAll.getAttribute('aria-expanded')).toBe('true');
    expect(onMessageExpand).toHaveBeenCalledWith('msg-1');
    expect(container.querySelector('[data-testid="mail-message-toggle-msg-1"]')!.getAttribute('aria-expanded')).toBe(
      'true',
    );

    await act(async () => {
      clickNode(toggleAll);
    });
    expect(toggleAll.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="mail-message-toggle-msg-1"]')!.getAttribute('aria-expanded')).toBe(
      'false',
    );
    expect(container.querySelector('[data-testid="mail-message-toggle-msg-2"]')!.getAttribute('aria-expanded')).toBe(
      'false',
    );
  });

  it('renders printable thread view safely as plain text without HTML injection and calls print', async () => {
    const onPrint = vi.fn();
    const { container, root } = createContainer();

    await act(async () => {
      root.render(
        <MailThreadPrintDialog
          open
          onOpenChange={vi.fn()}
          thread={THREAD_MULTI}
          mailboxEmail="sales@ludy.test"
          onPrint={onPrint}
        />,
      );
    });

    const sheet = container.querySelector('[data-testid="mail-print-sheet"]')!;
    expect(sheet.textContent).toContain('<script>alert(1)</script>');
    expect(sheet.textContent).toContain('hoa-don-12.pdf');
    expect(sheet.textContent).toContain('2026');
    expect(formatMailPrintTimestamp('2026-12-29T08:00:00.000Z')).toMatch(/\/12\/2026 /);
    expect(sheet.querySelector('script')).toBeNull();
    expect(sheet.querySelector('iframe')).toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="mail-print-trigger-btn"]')!);
    });
    expect(onPrint).toHaveBeenCalledTimes(1);
  });

  it('renders queued and sending status badges in printable thread view matching the reader', async () => {
    const { container, root } = createContainer();
    const statusThread: MailThreadDetailView = {
      ...THREAD_MULTI,
      id: 'th-statuses',
      messages: [
        { ...MSG_2, id: 'msg-queued', status: 'queued' },
        { ...MSG_2, id: 'msg-sending', status: 'sending' },
      ],
    };

    await act(async () => {
      root.render(
        <MailThreadPrintDialog
          open
          onOpenChange={vi.fn()}
          thread={statusThread}
        />,
      );
    });

    expect(container.querySelector('[data-testid="mail-print-message-msg-queued"]')!.textContent).toContain(
      'Đang chờ gửi',
    );
    expect(container.querySelector('[data-testid="mail-print-message-msg-sending"]')!.textContent).toContain(
      'Đang gửi',
    );
  });
});
