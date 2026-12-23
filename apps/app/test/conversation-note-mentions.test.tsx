// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for Front-style internal note @mentions, amber note cards,
// "Chỉ ghi chú nội bộ" timeline filter, and N / R keyboard shortcuts (#12218).
import { act, type ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationDetail } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  addMentionedUserId,
  filterMentionMembers,
  findActiveMentionQuery,
  insertMentionToken,
} from '../src/lib/conversation-note-mentions.ts';
import { notificationTarget } from '../src/lib/notifications.ts';
import { resolveInboxShortcut } from '../src/components/conversation-inbox-screen.tsx';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  detail: null as unknown as ConversationDetail,
  noteCalls: [] as Array<{ conversationId: string; body: string; mentionedUserIds?: string[] }>,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'shop' }),
    Link: ({ children, to, className }: { children?: React.ReactNode; to: string; className?: string }) =>
      createElement('a', { href: to, className }, children),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    aiEnabled: false,
    modules: ['kernel', 'social', 'crm'],
    channels: { oauth: [], sandbox: false },
  }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['kernel', 'social', 'crm'],
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => true,
}));

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const key = [...path, opts?.input ?? {}];
            const joined = path.join('.');
            if (joined === 'conversations.get') {
              return { queryKey: key, queryFn: async () => testState.detail };
            }
            if (joined === 'org.get') {
              return {
                queryKey: key,
                queryFn: async () => ({
                  role: 'owner',
                  userId: '00000000-0000-4000-8000-000000000001',
                  slug: 'shop',
                  permissions: [],
                  members: [
                    { userId: '00000000-0000-4000-8000-000000000001', displayName: 'Minh Chủ', email: 'minh@example.com' },
                    { userId: '00000000-0000-4000-8000-000000000002', displayName: 'Lan Anh', email: 'lan@example.com' },
                    { userId: '00000000-0000-4000-8000-000000000003', displayName: 'Đức Kế Toán', email: 'duc@example.com' },
                  ],
                }),
              };
            }
            return { queryKey: key, queryFn: async () => ({}) };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      conversations: {
        get: async () => testState.detail,
        markRead: async ({ conversationId }: { conversationId: string }) => ({ conversationId }),
        note: async (input: { conversationId: string; body: string; mentionedUserIds?: string[] }) => {
          testState.noteCalls.push(input);
          return { noteId: '00000000-0000-4000-8000-000000000099' };
        },
        composing: async () => ({ marked: false }),
      },
    },
    queryClient: new Proxy(
      {},
      {
        get: (_t, prop: string) => {
          const target = testState.qc as unknown as Record<string, unknown>;
          const val = target?.[prop];
          return typeof val === 'function' ? val.bind(target) : val;
        },
      },
    ),
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    fetchConversationImage: () => Promise.reject(new Error('not called')),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ConversationThread, ReplyBox } = await import('../src/components/conversation-inbox.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

const CONV_ID = '00000000-0000-4000-8000-000000000010';
const U1 = '00000000-0000-4000-8000-000000000001';
const U2 = '00000000-0000-4000-8000-000000000002';
const U3 = '00000000-0000-4000-8000-000000000003';

const baseDetail: ConversationDetail = {
  conversation: {
    id: CONV_ID,
    kind: 'direct',
    status: 'new',
    channel: { connectionId: '00000000-0000-4000-8000-000000000020', provider: 'facebook_page', displayName: 'Ludy FB' },
    postId: null,
    contact: { identityId: '00000000-0000-4000-8000-000000000030', displayName: 'Khách Mai', idTail: '0030', partyId: null, partyName: null },
    assigneeUserId: null,
    lastSeq: 1,
    lastMessageAt: '2026-12-23T10:00:00.000Z',
    lastInboundAt: '2026-12-23T10:00:00.000Z',
    replyWindowUntil: null,
    preview: 'Shop ơi còn hàng không?',
    unread: false,
    composing: [],
    intent: null,
  },
  messages: [
    {
      id: '00000000-0000-4000-8000-000000000041',
      seq: 1,
      direction: 'in',
      authorKind: 'contact',
      authorUserId: null,
      authorName: 'Khách Mai',
      authorTail: '0030',
      body: 'Shop ơi còn hàng không?',
      attachments: [],
      sentAt: '2026-12-23T10:00:00.000Z',
      sendState: null,
      sendErrorCode: null,
      hidden: false,
      hideRequest: null,
      hideErrorCode: null,
      removed: false,
    },
  ],
  notes: [
    {
      id: '00000000-0000-4000-8000-000000000051',
      authorUserId: U1,
      body: 'Nhờ @Lan Anh kiểm tra tồn kho giúp nhé',
      createdAt: '2026-12-23T10:05:00.000Z',
      actorOrigin: 'ui',
      tainted: false,
      mentionedUserIds: [U2],
    },
  ],
  parentId: null,
  reply: { allowed: true, reason: null },
  hideAllowed: false,
  draft: null,
  suggestions: [],
  others: [],
  gap: null,
};

describe('conversation-note-mentions pure helpers (#12218)', () => {
  const members = [
    { userId: U1, displayName: 'Minh Chủ', email: 'minh@example.com' },
    { userId: U2, displayName: 'Lan Anh', email: 'lan@example.com' },
    { userId: U3, displayName: 'Đức Kế Toán', email: 'duc@example.com' },
  ];

  it('detects active @mention query and filters members diacritic-insensitively', () => {
    expect(findActiveMentionQuery('Nhờ @duc', 8)).toEqual({ start: 4, end: 8, query: 'duc' });
    expect(findActiveMentionQuery('email@example.com', 17)).toBeNull();
    expect(findActiveMentionQuery('Nhờ @duc kiểm tra', 17)).toBeNull();

    expect(filterMentionMembers(members, 'duc', U1).map((m) => m.userId)).toEqual([U3]);
    expect(filterMentionMembers(members, '', U1).map((m) => m.userId)).toEqual([U2, U3]);
  });

  it('inserts mention token and deduplicates mentioned user IDs', () => {
    const res = insertMentionToken('Nhờ @lan', { start: 4, end: 8, query: 'lan' }, members[1]!);
    expect(res).toEqual({ nextText: 'Nhờ @Lan Anh ', nextCursor: 13 });
    expect(addMentionedUserId([U2], U2)).toEqual([U2]);
    expect(addMentionedUserId([U2], U3)).toEqual([U2, U3]);
  });

  it('maps kernel.conversation_note_mention notification to conversation target', () => {
    expect(notificationTarget({ kind: 'kernel.conversation_note_mention', subjectId: CONV_ID, detail: {} })).toEqual({
      to: 'conversation',
      id: CONV_ID,
    });
  });

  it('resolves N and R composer shortcuts only when writable and outside editable fields/overlays', () => {
    const base = {
      covered: false,
      activated: true,
      editable: false,
      hasBlockingOverlay: false,
      canWrite: true,
      itemIds: [CONV_ID],
      openId: CONV_ID,
      activeCanResolve: true,
    };
    expect(resolveInboxShortcut({ ...base, key: 'n' })).toEqual({ type: 'composer', mode: 'note' });
    expect(resolveInboxShortcut({ ...base, key: 'R' })).toEqual({ type: 'composer', mode: 'reply' });
    expect(resolveInboxShortcut({ ...base, key: 'n', editable: true })).toBeNull();
    expect(resolveInboxShortcut({ ...base, key: 'r', hasBlockingOverlay: true })).toBeNull();
    expect(resolveInboxShortcut({ ...base, key: 'n', canWrite: false })).toBeNull();
    expect(resolveInboxShortcut({ ...base, key: 'n', readingVisible: false })).toBeNull();
    expect(resolveInboxShortcut({ ...base, key: 'r', readingVisible: false })).toBeNull();
  });
});

describe('ConversationThread timeline filter, amber note mention chips & Note @mention composer (#12218)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    testState.detail = baseDetail;
    testState.noteCalls = [];
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mount(element: ReactElement) {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            {element}
          </IntlProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    return container;
  }

  it('renders mention chips on amber note cards and filters timeline with "Chỉ ghi chú nội bộ"', async () => {
    const container = await mount(<ConversationThread conversationId={CONV_ID} onGone={() => undefined} />);

    // Mention chip rendered inside amber note card
    const chips = container.querySelectorAll('[data-testid="conversation-note-mention-chip"]');
    expect(chips).toHaveLength(1);
    expect(chips[0]?.textContent).toBe('@Lan Anh');

    // Both customer message and note visible under "Tất cả"
    expect(container.textContent).toContain('Shop ơi còn hàng không?');
    expect(container.querySelectorAll('[data-testid="conversation-note"]')).toHaveLength(1);

    // Switch to "Chỉ ghi chú nội bộ": customer message hidden, internal note remains
    const notesFilterBtn = container.querySelector('[data-testid="conversation-timeline-filter-notes"]')!;
    await act(async () => {
      notesFilterBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.textContent).not.toContain('Shop ơi còn hàng không?');
    expect(container.querySelectorAll('[data-testid="conversation-note"]')).toHaveLength(1);
  });

  it('autocompletes @mention in Note composer and submits mentionedUserIds', async () => {
    const members = [
      { userId: U1, displayName: 'Minh Chủ', email: 'minh@example.com' },
      { userId: U2, displayName: 'Lan Anh', email: 'lan@example.com' },
      { userId: U3, displayName: 'Đức Kế Toán', email: 'duc@example.com' },
    ];
    const container = await mount(
      <ReplyBox
        detail={baseDetail}
        seen={1}
        enableNotes
        members={members}
        userId={U1}
        composerSignal={{ mode: 'note', seq: 1 }}
        onMoved={() => undefined}
      />,
    );

    const noteTab = container.querySelector('[data-testid="conversation-composer-tab-note"]')!;
    await act(async () => {
      noteTab.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    const textarea = container.querySelector('[data-testid="conversation-note-text"]') as unknown as FakeDomNode & {
      selectionStart?: number;
    };
    expect(textarea).not.toBeNull();

    // Type "@duc" to open mention popover
    await act(async () => {
      valueSetter.call(textarea, 'Nhờ @duc');
      textarea.selectionStart = 8;
      textarea.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    });

    const popover = container.querySelector('[data-testid="note-mention-popover"]');
    expect(popover).not.toBeNull();
    const option = container.querySelector(`[data-testid="note-mention-option-${U3}"]`)!;
    expect(option).not.toBeNull();

    await act(async () => {
      option.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(container.querySelector('[data-testid="note-mention-selected"]')?.textContent).toContain('@Đức Kế Toán');

    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await Promise.resolve();
    });

    expect(testState.noteCalls).toEqual([
      {
        conversationId: CONV_ID,
        body: 'Nhờ @Đức Kế Toán',
        mentionedUserIds: [U3],
      },
    ]);
  });
});
