// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for `/` slash quick-reply autocomplete in the Inbox reply composer (#13811).
import { act, type ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationDetail, SavedReplyView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  SLASH_IME_ESCAPE_GRACE_MS,
  filterSlashReplies,
  findActiveSlashReplyQuery,
  insertSlashReplyToken,
  isSlashImeEvent,
  resolveSlashPopoverEscape,
} from '../src/lib/conversation-slash-replies.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  savedReplies: [] as SavedReplyView[],
  replyCalls: [] as Array<{ conversationId: string; body: string; savedReplyId?: string }>,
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
            if (joined === 'conversations.savedReplies') {
              return { queryKey: key, queryFn: async () => ({ replies: testState.savedReplies }) };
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
        reply: async (input: { conversationId: string; body: string; savedReplyId?: string }) => {
          testState.replyCalls.push(input);
          return { seq: 2 };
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

const { ReplyBox } = await import('../src/components/conversation-inbox.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

const CONV_ID = '00000000-0000-4000-8000-000000000010';
const R_PRICE = '00000000-0000-4000-8000-000000000101';
const R_SHIP = '00000000-0000-4000-8000-000000000102';
const R_HELLO = '00000000-0000-4000-8000-000000000103';

const sampleReplies: SavedReplyView[] = [
  {
    id: R_HELLO,
    title: 'Chào khách',
    body: 'Chào {tên} từ {công_ty}, shop hỗ trợ ngay ạ.',
    keywords: ['chào', 'hi'],
    useCount: 12,
  },
  {
    id: R_PRICE,
    title: 'Báo giá sản phẩm',
    body: 'Dạ {tên} ơi, báo giá cho gói {cơ_hội} là 2.500.000đ ạ.',
    keywords: ['gia', 'price'],
    useCount: 8,
  },
  {
    id: R_SHIP,
    title: 'Phí giao hàng',
    body: 'Nội thành 25.000đ, miễn phí cho đơn từ 500.000đ.',
    keywords: ['ship', 'giao'],
    useCount: 5,
  },
];

const baseDetail: ConversationDetail = {
  conversation: {
    id: CONV_ID,
    kind: 'direct',
    status: 'new',
    channel: { connectionId: '00000000-0000-4000-8000-000000000020', provider: 'facebook_page', displayName: 'Ludy FB' },
    postId: null,
    contact: { identityId: '00000000-0000-4000-8000-000000000030', displayName: 'Mai Lan', idTail: '0030', partyId: '00000000-0000-4000-8000-000000000040', partyName: 'Chị Mai Lan' },
    assigneeUserId: null,
    lastSeq: 1,
    lastMessageAt: '2026-12-29T10:00:00.000Z',
    lastInboundAt: '2026-12-29T10:00:00.000Z',
    replyWindowUntil: null,
    preview: 'Cho mình hỏi giá nhé',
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
      authorName: 'Mai Lan',
      authorTail: '0030',
      body: 'Cho mình hỏi giá nhé',
      attachments: [],
      sentAt: '2026-12-29T10:00:00.000Z',
      sendState: null,
      sendErrorCode: null,
      hidden: false,
      hideRequest: null,
      hideErrorCode: null,
      removed: false,
    },
  ],
  notes: [],
  parentId: null,
  reply: { allowed: true, reason: null },
  hideAllowed: false,
  draft: null,
  suggestions: [],
  others: [],
  gap: null,
  savedReplyContext: {
    companyName: 'Công ty An Phát',
    nextBookingAt: null,
    openDealTitle: 'Gói năm',
    hasActivePortalLink: false,
    activePortalLinkId: null,
  },
};

describe('conversation-slash-replies pure helpers (#13811)', () => {
  it('triggers on / at start or after whitespace and ignores URLs, paths, dates, and mid-word slashes', () => {
    expect(findActiveSlashReplyQuery('/', 1)).toEqual({ start: 0, end: 1, query: '' });
    expect(findActiveSlashReplyQuery('/gia', 4)).toEqual({ start: 0, end: 4, query: 'gia' });
    expect(findActiveSlashReplyQuery('Chào anh, /ship', 15)).toEqual({ start: 10, end: 15, query: 'ship' });
    expect(findActiveSlashReplyQuery('Dòng 1\n/chao', 12)).toEqual({ start: 7, end: 12, query: 'chao' });

    // Non-triggers
    expect(findActiveSlashReplyQuery('https://example.com', 19)).toBeNull();
    expect(findActiveSlashReplyQuery('http://', 7)).toBeNull();
    expect(findActiveSlashReplyQuery('foo/bar', 7)).toBeNull();
    expect(findActiveSlashReplyQuery('12/05/2026', 10)).toBeNull();
    expect(findActiveSlashReplyQuery('//comment', 9)).toBeNull();
    expect(findActiveSlashReplyQuery('/api/v1', 7)).toBeNull();
    expect(findActiveSlashReplyQuery('/gia ', 5)).toBeNull();
  });

  it('filters and ranks replies diacritic-insensitively with useCount tie-breaks', () => {
    expect(filterSlashReplies(sampleReplies, '').map((r) => r.id)).toEqual([R_HELLO, R_PRICE, R_SHIP]);
    expect(filterSlashReplies(sampleReplies, 'chao').map((r) => r.id)).toEqual([R_HELLO]);
    expect(filterSlashReplies(sampleReplies, 'gia').map((r) => r.id)).toEqual([R_PRICE, R_SHIP]);
    expect(filterSlashReplies(sampleReplies, '2.500').map((r) => r.id)).toEqual([R_PRICE]);
    expect(filterSlashReplies(sampleReplies, 'khongtontai')).toEqual([]);
    expect(filterSlashReplies(sampleReplies, '', 2)).toHaveLength(2);
  });

  it('inserts resolved text at the /query token and enforces maxLength', () => {
    expect(insertSlashReplyToken('/gia', { start: 0, end: 4, query: 'gia' }, 'Báo giá 2tr', 100)).toEqual({
      fits: true,
      nextText: 'Báo giá 2tr',
      nextCursor: 11,
    });
    expect(insertSlashReplyToken('Alo /gia nhé', { start: 4, end: 8, query: 'gia' }, '2tr', 100)).toEqual({
      fits: true,
      nextText: 'Alo 2tr nhé',
      nextCursor: 7,
    });
    expect(insertSlashReplyToken('/gia', { start: 0, end: 4, query: 'gia' }, 'Quá dài rồi', 5)).toEqual({
      fits: false,
      nextText: '/gia',
      nextCursor: 4,
    });
  });

  it('guards Vietnamese IME composition and Safari post-compositionend Escape grace window', () => {
    expect(isSlashImeEvent({ nativeEvent: { isComposing: true } }, false)).toBe(true);
    expect(isSlashImeEvent({ keyCode: 229 }, false)).toBe(true);
    expect(isSlashImeEvent({ nativeEvent: { isComposing: false } }, true)).toBe(true);
    expect(isSlashImeEvent({ nativeEvent: { isComposing: false }, keyCode: 13 }, false)).toBe(false);

    expect(
      resolveSlashPopoverEscape({
        isComposing: false,
        composing: false,
        nowMs: 1050,
        lastCompositionEndMs: 1050 - SLASH_IME_ESCAPE_GRACE_MS + 10,
      }),
    ).toBe('ignore_ime');
    expect(
      resolveSlashPopoverEscape({
        isComposing: false,
        composing: false,
        nowMs: 1200,
        lastCompositionEndMs: 1000,
      }),
    ).toBe('close');
  });
});

describe('ReplyBox / slash quick-reply popover (#13811)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    testState.savedReplies = sampleReplies;
    testState.replyCalls = [];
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

  function typeInReply(textarea: FakeDomNode & { selectionStart?: number }, value: string, cursor = value.length) {
    valueSetter.call(textarea, value);
    textarea.selectionStart = cursor;
    textarea.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  }

  it('opens popover on /, filters replies, uses 44px mobile touch targets, inserts resolved placeholders without auto-send, and records savedReplyId on send', async () => {
    const container = await mount(<ReplyBox detail={baseDetail} seen={1} onMoved={() => undefined} />);
    const textarea = container.querySelector('[data-testid="conversation-reply-text"]') as unknown as FakeDomNode & {
      selectionStart?: number;
      value: string;
    };

    await act(async () => {
      typeInReply(textarea, '/');
    });

    const popover = container.querySelector('[data-testid="slash-reply-popover"]');
    expect(popover).not.toBeNull();
    expect(popover?.getAttribute('class')).toContain('overflow-x-hidden');

    const firstOpt = container.querySelector(`[data-testid="slash-reply-option-${R_HELLO}"]`);
    expect(firstOpt?.getAttribute('class')).toContain('max-sm:min-h-11');
    expect(firstOpt?.getAttribute('tabindex')).toBe('-1');
    expect(textarea.getAttribute('role')).toBe('combobox');
    expect(textarea.getAttribute('aria-haspopup')).toBe('listbox');

    // Filter with /gia
    await act(async () => {
      typeInReply(textarea, '/gia');
    });
    expect(container.querySelector(`[data-testid="slash-reply-option-${R_PRICE}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="slash-reply-option-${R_HELLO}"]`)).toBeNull();

    // Select via click: replaces token with resolved merge variables, never auto-sends
    await act(async () => {
      container.querySelector(`[data-testid="slash-reply-option-${R_PRICE}"]`)!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });

    expect(textarea.value).toBe('Dạ Chị Mai Lan ơi, báo giá cho gói Gói năm là 2.500.000đ ạ.');
    expect(container.querySelector('[data-testid="slash-reply-popover"]')).toBeNull();
    expect(testState.replyCalls).toEqual([]);

    // User manually submits
    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await Promise.resolve();
    });
    expect(testState.replyCalls).toHaveLength(1);
    expect(testState.replyCalls[0]).toMatchObject({
      conversationId: CONV_ID,
      body: 'Dạ Chị Mai Lan ơi, báo giá cho gói Gói năm là 2.500.000đ ạ.',
      savedReplyId: R_PRICE,
    });
  });

  it('supports ArrowDown/ArrowUp/Enter/Tab keyboard navigation, IME guard, Escape dismissal, and blocks Ctrl+Enter auto-send while open', async () => {
    const container = await mount(<ReplyBox detail={baseDetail} seen={1} onMoved={() => undefined} />);
    const textarea = container.querySelector('[data-testid="conversation-reply-text"]') as unknown as FakeDomNode & {
      selectionStart?: number;
      value: string;
    };

    await act(async () => {
      typeInReply(textarea, '/');
    });

    // Move highlight to second option (R_PRICE)
    await act(async () => {
      textarea.dispatchEvent({ type: 'keydown', key: 'ArrowDown', bubbles: true, cancelable: true });
    });
    expect(container.querySelector(`[data-testid="slash-reply-option-${R_PRICE}"]`)?.getAttribute('aria-selected')).toBe('true');

    // Guard Vietnamese IME: Enter while composing must NOT insert
    await act(async () => {
      textarea.dispatchEvent({ type: 'keydown', key: 'Enter', keyCode: 229, bubbles: true, cancelable: true });
    });
    expect(textarea.value).toBe('/');
    expect(container.querySelector('[data-testid="slash-reply-popover"]')).not.toBeNull();

    // Ctrl+Enter while popover open must NOT send raw "/"
    await act(async () => {
      textarea.dispatchEvent({ type: 'keydown', key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
    });
    expect(testState.replyCalls).toEqual([]);

    // Plain Enter inserts highlighted R_PRICE
    await act(async () => {
      textarea.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true, cancelable: true });
    });
    expect(textarea.value).toBe('Dạ Chị Mai Lan ơi, báo giá cho gói Gói năm là 2.500.000đ ạ.');

    // Re-open with /, dismiss with Escape
    await act(async () => {
      typeInReply(textarea, '/ship');
    });
    expect(container.querySelector('[data-testid="slash-reply-popover"]')).not.toBeNull();
    await act(async () => {
      textarea.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="slash-reply-popover"]')).toBeNull();

    // URL does NOT trigger popover
    await act(async () => {
      typeInReply(textarea, 'Xem tại https://ludy.vn/docs');
    });
    expect(container.querySelector('[data-testid="slash-reply-popover"]')).toBeNull();
  });

  it('shows empty/no-match feedback, does not trigger in note mode, and omits savedReplyId for optimistic IDs', async () => {
    const optimisticId = 'optimistic-1-12345';
    testState.savedReplies = [
      { id: optimisticId, title: 'Mẫu mới', body: 'Nội dung mới', keywords: ['moi'], useCount: 1 },
    ];
    const container = await mount(
      <ReplyBox detail={baseDetail} seen={1} enableNotes onMoved={() => undefined} />,
    );
    const textarea = container.querySelector('[data-testid="conversation-reply-text"]') as unknown as FakeDomNode & {
      selectionStart?: number;
      value: string;
    };

    await act(async () => {
      typeInReply(textarea, '/khongco');
    });
    expect(container.querySelector('[data-testid="slash-reply-empty"]')?.textContent).toContain('/khongco');

    // Selecting optimistic reply inserts text without attaching optimistic savedReplyId
    await act(async () => {
      typeInReply(textarea, '/moi');
    });
    await act(async () => {
      textarea.dispatchEvent({ type: 'keydown', key: 'Tab', bubbles: true, cancelable: true });
    });
    expect(textarea.value).toBe('Nội dung mới');
    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await Promise.resolve();
    });
    expect(testState.replyCalls[0]?.savedReplyId).toBeUndefined();

    // Switching to note mode never opens slash popover
    const noteTab = container.querySelector('[data-testid="conversation-composer-tab-note"]')!;
    await act(async () => {
      noteTab.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const noteTextarea = container.querySelector('[data-testid="conversation-note-text"]') as unknown as FakeDomNode & {
      selectionStart?: number;
    };
    await act(async () => {
      typeInReply(noteTextarea, '/moi');
    });
    expect(container.querySelector('[data-testid="slash-reply-popover"]')).toBeNull();
  });

  it('closes popover on blur and stays hidden when paused', async () => {
    const pausedContainer = await mount(
      <ReplyBox detail={baseDetail} seen={1} paused onMoved={() => undefined} />,
    );
    const pausedTextarea = pausedContainer.querySelector('[data-testid="conversation-reply-text"]') as unknown as FakeDomNode & {
      selectionStart?: number;
    };
    await act(async () => {
      typeInReply(pausedTextarea, '/gia');
    });
    expect(pausedContainer.querySelector('[data-testid="slash-reply-popover"]')).toBeNull();

    await domHarness.teardownScopedDom();
    const container = await mount(<ReplyBox detail={baseDetail} seen={1} onMoved={() => undefined} />);
    const textarea = container.querySelector('[data-testid="conversation-reply-text"]') as unknown as FakeDomNode & {
      selectionStart?: number;
    };
    await act(async () => {
      typeInReply(textarea, '/gia');
    });
    expect(container.querySelector('[data-testid="slash-reply-popover"]')).not.toBeNull();
    await act(async () => {
      textarea.dispatchEvent({ type: 'focusout', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="slash-reply-popover"]')).toBeNull();
  });

  it('filters live during Vietnamese/mobile IME composition while guarding arrow/enter keys until compositionend', async () => {
    const container = await mount(<ReplyBox detail={baseDetail} seen={1} onMoved={() => undefined} />);
    const textarea = container.querySelector('[data-testid="conversation-reply-text"]') as unknown as FakeDomNode & {
      selectionStart?: number;
      value: string;
    };

    await act(async () => {
      textarea.dispatchEvent({ type: 'compositionstart', bubbles: true, cancelable: true });
      typeInReply(textarea, '/gia');
    });

    // Filtered live BEFORE compositionend
    expect(container.querySelector(`[data-testid="slash-reply-option-${R_PRICE}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="slash-reply-option-${R_HELLO}"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="slash-reply-option-${R_PRICE}"]`)?.getAttribute('aria-selected')).toBe('true');

    // ArrowDown and Enter during composition must NOT move highlight or insert prematurely
    await act(async () => {
      textarea.dispatchEvent({ type: 'keydown', key: 'ArrowDown', bubbles: true, cancelable: true });
      textarea.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true, cancelable: true });
    });
    expect(container.querySelector(`[data-testid="slash-reply-option-${R_PRICE}"]`)?.getAttribute('aria-selected')).toBe('true');
    expect(textarea.value).toBe('/gia');

    // After compositionend, Enter inserts cleanly
    await act(async () => {
      textarea.dispatchEvent({ type: 'compositionend', bubbles: true, cancelable: true });
    });
    await act(async () => {
      textarea.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true, cancelable: true });
    });
    expect(textarea.value).toBe('Dạ Chị Mai Lan ơi, báo giá cho gói Gói năm là 2.500.000đ ạ.');
  });
});
