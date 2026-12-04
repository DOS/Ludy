// SPDX-License-Identifier: AGPL-3.0-only
// Private-reply permission gate and visible label tests (#2658, follow-ups from PR #2655).
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { CONVERSATION_DIRECT_READ_PERMISSION, CONVERSATION_DIRECT_WRITE_PERMISSION, type ConversationDetail, type ConversationMessage } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  client: {},
  orpc: { conversations: { key: () => ['conversations'], get: { queryOptions: () => ({ queryKey: ['get'] }) } } },
  queryClient: { invalidateQueries: () => undefined },
  errorMessage: (e: unknown) => String(e),
  isStepUpRequired: () => false,
  fetchConversationImage: () => Promise.reject(new Error('not called')),
}));
vi.mock('../src/lib/auth.ts', async (original) => ({
  ...(await original<typeof import('../src/lib/auth.ts')>()),
  getConfig: () => ({ aiEnabled: false, channels: { sandbox: false } }),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined, isError: false, isLoading: false }),
  useInfiniteQuery: () => ({ data: undefined }),
  useMutation: () => ({ mutate: () => undefined, isPending: false, error: null, reset: () => undefined }),
}));

const {
  MessageRow,
  PrivateReplyForm,
  canWriteDirectConversations,
} = await import('../src/components/conversation-inbox.tsx');

const detailOf = (provider: string = 'facebook_page', kind: 'comment_thread' | 'direct' | 'email' = 'comment_thread'): ConversationDetail =>
  ({
    conversation: {
      id: 'c1',
      kind,
      status: 'new',
      lastSeq: 1,
      intent: null,
      channel: { connectionId: 'k1', provider, displayName: 'Tiệm Trà Sữa' },
      contact: { displayName: 'Phạm Minh', partyName: null, identityId: null, idTail: '0001', partyId: null },
    },
    reply: { allowed: true, reason: null },
    messages: [],
    notes: [],
    draft: null,
    suggestions: [],
    others: [],
  }) as unknown as ConversationDetail;

const comment = (over: Partial<ConversationMessage> = {}): ConversationMessage => ({
  id: 'm1',
  seq: 1,
  direction: 'in',
  authorKind: 'contact',
  authorUserId: null,
  authorName: 'Phạm Minh',
  authorTail: null,
  body: 'Cho mình xin giá sỉ nhé',
  attachments: [],
  sentAt: new Date().toISOString(),
  sendState: null,
  sendErrorCode: null,
  hidden: false,
  hideRequest: null,
  hideErrorCode: null,
  removed: false,
  privateReplyConversationId: null,
  ...over,
});

const renderRow = (over: { canWrite?: boolean; canWriteDirect?: boolean; message?: Partial<ConversationMessage>; provider?: string; kind?: 'comment_thread' | 'direct' | 'email' } = {}) =>
  renderToStaticMarkup(
    <IntlProvider locale="vi" messages={catalog('vi')}>
      <MessageRow
        message={comment(over.message)}
        detail={detailOf(over.provider, over.kind)}
        members={[]}
        userId="u1"
        canWrite={over.canWrite ?? true}
        canWriteDirect={over.canWriteDirect ?? false}
        contact="Phạm Minh"
      />
    </IntlProvider>,
  );

describe('Private reply permission gate and visible label (#2658)', () => {
  it('matches server-side direct-message write permission across roles', () => {
    expect(canWriteDirectConversations('owner', [])).toBe(true);
    expect(canWriteDirectConversations('admin', [])).toBe(true);
    expect(canWriteDirectConversations('member', [CONVERSATION_DIRECT_READ_PERMISSION, CONVERSATION_DIRECT_WRITE_PERMISSION])).toBe(true);
    expect(canWriteDirectConversations('member', [CONVERSATION_DIRECT_READ_PERMISSION])).toBe(false);
    expect(canWriteDirectConversations('member', [CONVERSATION_DIRECT_WRITE_PERMISSION])).toBe(false);
    expect(canWriteDirectConversations('member', [])).toBe(false);
    expect(canWriteDirectConversations('viewer', [CONVERSATION_DIRECT_READ_PERMISSION, CONVERSATION_DIRECT_WRITE_PERMISSION])).toBe(false);
    expect(canWriteDirectConversations(undefined, [CONVERSATION_DIRECT_READ_PERMISSION, CONVERSATION_DIRECT_WRITE_PERMISSION])).toBe(false);
  });

  it('hides the private-reply button from members who lack direct-message permission', () => {
    expect(renderRow({ canWrite: true, canWriteDirect: false })).not.toContain('conversation-private-reply-button');
    expect(renderRow({ canWrite: true, canWriteDirect: true })).toContain('conversation-private-reply-button');
  });

  it('keeps existing private-reply eligibility checks (window and already replied)', () => {
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3_600_000).toISOString();
    expect(renderRow({ canWriteDirect: true, message: { sentAt: eightDaysAgo } })).not.toContain('conversation-private-reply-button');
    expect(renderRow({ canWriteDirect: true, message: { privateReplyConversationId: 'c-priv' } })).not.toContain('conversation-private-reply-button');
    expect(renderRow({ canWriteDirect: true, message: { privateReplyConversationId: 'c-priv' } })).toContain('conversation-private-reply-badge');
  });

  it('renders a visible label above the private-reply textarea in both vi and en', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderToStaticMarkup(
        <IntlProvider locale={locale} messages={catalog(locale)}>
          <PrivateReplyForm messageId="m1" provider="facebook_page" onClose={() => undefined} />
        </IntlProvider>,
      );
      const expectedLabel = catalog(locale).conversations.privateReplyLabel;
      expect(html).toContain('<label');
      expect(html).toContain(expectedLabel);
      expect(html).toContain('data-testid="conversation-private-reply-text"');
      expect(html).not.toContain(`aria-label="${expectedLabel}"`);
    }
  });

  it('hides reply-settle controls on direct and email threads when direct-message write permission is absent (#2331)', () => {
    const unknownOut: Partial<ConversationMessage> = { direction: 'out', authorKind: 'member', authorUserId: 'u1', sendState: 'unknown' };
    for (const [kind, provider] of [
      ['direct', 'facebook_page'],
      ['email', 'email'],
    ] as const) {
      const readOnly = renderRow({ kind, provider, canWrite: true, canWriteDirect: false, message: unknownOut });
      expect(readOnly).not.toContain(catalog('vi').conversations.wasSent);
      expect(readOnly).not.toContain(catalog('vi').conversations.sendAgainUnknown);
      const writable = renderRow({ kind, provider, canWrite: true, canWriteDirect: true, message: unknownOut });
      expect(writable).toContain(catalog('vi').conversations.wasSent);
    }
    // Comment threads stay settleable without direct-message write permission.
    expect(renderRow({ kind: 'comment_thread', provider: 'facebook_page', canWrite: true, canWriteDirect: false, message: unknownOut })).toContain(catalog('vi').conversations.wasSent);
  });
});
