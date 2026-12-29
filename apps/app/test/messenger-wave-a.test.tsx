// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Ludy Messenger Wave A Slice 1 (#13802):
// - channel management permissions (rename/description/archive, zero fake mute switch, Undo toast)
// - in-channel search panel (channel-scoped, archived guard, safe plain text)
// - reading ergonomics (auto-scroll helper, cursor-based unread divider ignoring unread replies,
//   floating pill, cached-channel deep link effect order, thread-reply deep link highlight)
import { QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessengerChannelView, MessengerMessageView } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import {
  MESSENGER_NEAR_BOTTOM_THRESHOLD_PX,
  findFirstUnreadMessageId,
  findLatestMessage,
  isNearTimelineBottom,
} from '../src/lib/messenger.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const USER_ME = '01950000-0000-7000-8000-000000000001';
const USER_OTHER = '01950000-0000-7000-8000-000000000002';
const CHANNEL_ID = '01950000-0000-7000-8000-000000000010';
const MSG_1 = '01950000-0000-7000-8000-000000000021';
const MSG_2 = '01950000-0000-7000-8000-000000000022';
const MSG_3 = '01950000-0000-7000-8000-000000000023';
const MSG_4 = '01950000-0000-7000-8000-000000000024';
const REPLY_1 = '01950000-0000-7000-8000-000000000031';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  currentOrg: 'acme' as string | null,
  search: {} as Record<string, string | undefined>,
  channelsList: [] as MessengerChannelView[],
  messagesList: [] as MessengerMessageView[],
  messagesByChannel: new Map<string, MessengerMessageView[]>(),
  threadReplies: [] as MessengerMessageView[],
  searchHits: [] as Array<{
    messageId: string;
    channelId: string;
    channelName: string;
    channelKind: 'public' | 'private' | 'dm';
    parentMessageId: string | null;
    senderKind: 'user' | 'vy' | 'system' | 'app';
    authorUserId: string | null;
    excerpt: string;
    createdAt: string;
  }>,
  searchCalls: [] as unknown[],
  pendingMessageList: null as {
    promise: Promise<{ items: MessengerMessageView[]; nextCursor: string | null; hasMore: boolean }>;
    resolve: (v: { items: MessengerMessageView[]; nextCursor: string | null; hasMore: boolean }) => void;
  } | null,
  scrolledTestIds: [] as string[],
  readMarkCalls: [] as unknown[],
  toastCalls: [] as Array<{ text: string; tone: string; hasAction: boolean }>,
  navigateCalls: [] as unknown[],
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => state.currentOrg,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false, modules: ['messenger'] }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['messenger'],
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  SAFETY_POLL_MS: 60_000,
  pollEvery: () => false,
  useStreamLive: () => true,
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'off', loading: false }),
}));

vi.mock('../src/lib/permissions.ts', () => ({
  useOrgPermissions: () => ({
    orgDetail: {
      data: {
        orgId: '01950000-0000-7000-8000-000000000099',
        members: [
          {
            userId: USER_ME,
            displayName: 'Anh Le',
            email: 'owner@example.com',
            role: 'owner',
          },
          {
            userId: USER_OTHER,
            displayName: 'Linh Nguyen',
            email: 'member@example.com',
            role: 'member',
          },
        ],
      },
    },
    role: 'owner',
    permissionsLoaded: true,
    canUseVy: true,
    canApproveFinance: false,
  }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (text: string, tone = 'success', options?: { action?: { label: string; run: () => void } }) => {
    state.toastCalls.push({ text, tone, hasAction: Boolean(options?.action) });
    return state.toastCalls.length;
  },
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) => {
    const { activeOptions: _a, activeProps: _ap, preload: _p, params: _pr, search: _s, ...anchor } = rest;
    return createElement('a', { href: typeof to === 'string' ? to : '#', ...anchor }, children);
  },
  useParams: () => ({ slug: 'acme' }),
  useLocation: () => ({ pathname: '/acme/messenger', searchStr: '' }),
  useNavigate: () => (opts: unknown) => {
    state.navigateCalls.push(opts);
    return Promise.resolve();
  },
  useSearch: () => state.search,
}));

vi.mock('@ludy/ui/components/dropdown-menu', () => {
  const pass = (tag: string) => (p: {
    children?: ReactNode;
    'data-testid'?: string;
    className?: string;
    onClick?: () => void;
    render?: React.ReactElement;
  }) => {
    if (p.render) {
      return createElement(
        p.render.type as string,
        {
          ...(p.render.props as Record<string, unknown>),
          ...(p['data-testid'] ? { 'data-testid': p['data-testid'] } : {}),
        },
        p.children,
      );
    }
    return createElement(
      tag,
      {
        ...(p['data-testid'] ? { 'data-testid': p['data-testid'] } : {}),
        ...(p.className ? { className: p.className } : {}),
        ...(p.onClick ? { onClick: p.onClick } : {}),
      },
      p.children,
    );
  };
  return {
    DropdownMenu: pass('div'),
    DropdownMenuTrigger: pass('span'),
    DropdownMenuContent: pass('div'),
    DropdownMenuItem: pass('button'),
    DropdownMenuRadioGroup: pass('div'),
    DropdownMenuRadioItem: pass('button'),
    DropdownMenuSeparator: () => createElement('hr'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const runRpc = async (joined: string, input: unknown): Promise<unknown> => {
    if (joined === 'org.apps') {
      return {
        apps: [{ id: 'messenger', deployment: true, entitled: true, enabled: true, effective: true }],
        version: 1,
        canChange: true,
      };
    }
    if (joined === 'me.get') {
      return { userId: USER_ME, displayName: 'Anh Le', email: 'owner@example.com' };
    }
    if (joined === 'messenger.channelList') {
      return state.channelsList;
    }
    if (joined === 'messenger.channelGet') {
      const payload = input as { channelId?: string } | undefined;
      return state.channelsList.find((c) => c.id === payload?.channelId) ?? null;
    }
    if (joined === 'messenger.mentionCandidates') {
      return { humans: [], coworkers: [] };
    }
    if (joined === 'messenger.messageList') {
      const payload = input as { channelId?: string; parentMessageId?: string } | undefined;
      if (payload?.parentMessageId) {
        return { items: state.threadReplies, nextCursor: null, hasMore: false };
      }
      if (state.pendingMessageList) {
        const pending = state.pendingMessageList;
        state.pendingMessageList = null;
        return pending.promise;
      }
      const items =
        (payload?.channelId ? state.messagesByChannel.get(payload.channelId) : undefined) ??
        state.messagesList;
      return { items, nextCursor: null, hasMore: false };
    }
    if (joined === 'messenger.messageGet') {
      const payload = input as { messageId?: string } | undefined;
      return state.messagesList.find((m) => m.id === payload?.messageId) ?? null;
    }
    if (joined === 'messenger.readMark') {
      state.readMarkCalls.push(input);
      return { ok: true };
    }
    if (joined === 'messenger.messageSearch') {
      state.searchCalls.push(input);
      return { hits: state.searchHits };
    }
    return {};
  };

  const makeProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: args && 'input' in args ? [path, { input: args.input }] : [path],
            queryFn: () => runRpc(path.join('.'), args?.input),
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            ...opts,
            mutationFn: (input: unknown) => runRpc(path.join('.'), input),
          });
        }
        if (prop === 'call') {
          return (input: unknown) => runRpc(path.join('.'), input);
        }
        if (prop === 'key') {
          return () => path;
        }
        return makeProxy([...path, prop]);
      },
      apply: (_t, _thisArg, args: unknown[]) => runRpc(path.join('.'), args[0]),
    });

  return {
    orpc: makeProxy([]),
    client: makeProxy([]),
    queryClient: state.queryClient,
    errorMessage: (e: unknown) =>
      typeof (e as { message?: unknown } | null)?.message === 'string'
        ? (e as { message: string }).message
        : String(e),
    apiFetch: vi.fn(),
    getCurrentOrg: () => state.currentOrg,
  };
});

import { MessengerChatRightPanel } from '../src/components/messenger/chat-right-panel.tsx';
import { MessengerMessageItem } from '../src/components/messenger/message-item.tsx';
import type { MessengerProfileSubject } from '../src/components/messenger/profile-popover.tsx';
import { MessengerPage } from '../src/routes/messenger.tsx';

function makeChannel(overrides: Partial<MessengerChannelView> = {}): MessengerChannelView {
  return {
    id: CHANNEL_ID,
    kind: 'public',
    slug: 'bd',
    name: 'BD',
    description: 'Kênh kinh doanh',
    objectType: null,
    objectId: null,
    isDefault: true,
    createdBy: USER_ME,
    lastMessageAt: '2026-12-29T10:05:00.000Z',
    messageCount: 3,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-29T10:05:00.000Z',
    isMember: true,
    memberRole: 'member',
    unreadCount: 0,
    lastReadAt: null,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<MessengerMessageView> = {}): MessengerMessageView {
  return {
    id: MSG_1,
    channelId: CHANNEL_ID,
    parentMessageId: null,
    senderKind: 'user',
    authorUserId: USER_OTHER,
    coworkerKey: null,
    appName: null,
    appCard: null,
    body: 'Hello team',
    mentions: [],
    mentionsVy: false,
    objectType: null,
    objectId: null,
    approvalId: null,
    approvalCard: null,
    replyCount: 0,
    reactions: [],
    editedAt: null,
    deletedAt: null,
    createdAt: '2026-12-29T10:00:00.000Z',
    updatedAt: '2026-12-29T10:00:00.000Z',
    ...overrides,
  };
}

const MEMBER_NAMES = new Map<string, string>([
  [USER_ME, 'Anh Le'],
  [USER_OTHER, 'Linh Nguyen'],
]);

const MEMBER_PROFILES = new Map<string, MessengerProfileSubject>([
  [
    USER_ME.toLowerCase(),
    {
      kind: 'human',
      id: USER_ME,
      displayName: 'Anh Le',
      subtitle: 'Member',
      roleLabel: 'Member',
      isMe: true,
      canDirectMessage: false,
    },
  ],
]);

function wrapI18n(locale: 'vi' | 'en', node: ReactNode): ReactNode {
  setActiveLocale(locale);
  return (
    <QueryClientProvider client={state.queryClient}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>
  );
}

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(wrapI18n(locale, node));
}

function makeCommonPanelProps(overrides: Partial<Parameters<typeof MessengerChatRightPanel>[0]> = {}) {
  return {
    slug: 'acme',
    channel: makeChannel(),
    messages: [makeMessage()],
    gmName: 'Vy',
    currentUserId: USER_ME,
    members: [],
    memberNames: MEMBER_NAMES,
    memberProfiles: MEMBER_PROFILES,
    role: 'member' as const,
    modules: ['messenger'],
    canApprove: false,
    isOrgAdmin: false,
    canParticipate: true,
    canSend: true,
    canUseVy: true,
    permissionsLoaded: true,
    aiStatus: 'ready' as const,
    canCreateTask: false,
    canSaveNote: false,
    canPackageThread: false,
    projectsEnabled: false,
    live: true,
    onClose: () => {},
    onOpenProfile: () => {},
    onStartDm: () => {},
    onLeftChannel: () => {},
    onChannelArchived: () => {},
    onSelectSearchHit: () => {},
    onToggleReaction: () => {},
    onEditMessage: () => {},
    onDeleteMessage: () => {},
    onApprovalDecided: () => {},
    onReplySent: () => {},
    ...overrides,
  };
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function waitUntil(predicate: () => boolean, label: string | (() => string)): Promise<void> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await act(async () => {
      await flushAsync();
    });
  }
  const msg = typeof label === 'function' ? label() : label;
  throw new Error(`Timed out waiting for: ${msg}`);
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(node: FakeDomNode | null | undefined, value: string): void {
  if (!node) throw new Error('Expected input DOM node');
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'search';
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

const domHarness = createScopedDomHarness();

beforeEach(() => {
  setActiveLocale('vi');
  state.queryClient.clear();
  state.currentOrg = 'acme';
  state.search = {};
  state.channelsList = [];
  state.messagesList = [];
  state.messagesByChannel = new Map<string, MessengerMessageView[]>();
  state.threadReplies = [];
  state.searchHits = [];
  state.searchCalls = [];
  state.pendingMessageList = null;
  state.scrolledTestIds = [];
  state.readMarkCalls = [];
  state.toastCalls = [];
  state.navigateCalls = [];
  (FakeDomNode.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView = function (this: FakeDomNode) {
    const testId = this.getAttribute('data-testid');
    if (testId) state.scrolledTestIds.push(testId);
  };
});

afterEach(async () => {
  delete (FakeDomNode.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView;
  await domHarness.teardownScopedDom();
});

describe('Messenger reading ergonomics helpers (#13802)', () => {
  it('detects whether the timeline is near the bottom using the threshold', () => {
    expect(MESSENGER_NEAR_BOTTOM_THRESHOLD_PX).toBe(120);
    expect(isNearTimelineBottom(880, 500, 1500)).toBe(true);
    expect(isNearTimelineBottom(1000, 500, 1500)).toBe(true);
    expect(isNearTimelineBottom(879, 500, 1500)).toBe(false);
    expect(isNearTimelineBottom(0, 500, 400)).toBe(true);
  });

  it('finds the chronologically latest message regardless of input order', () => {
    expect(findLatestMessage([])).toBeNull();
    const m1 = makeMessage({ id: MSG_1, createdAt: '2026-12-29T10:00:00.000Z' });
    const m2 = makeMessage({ id: MSG_2, createdAt: '2026-12-29T10:02:00.000Z' });
    const m3 = makeMessage({ id: MSG_3, createdAt: '2026-12-29T10:02:00.000Z' });
    expect(findLatestMessage([m2, m1, m3])?.id).toBe(MSG_3);
  });

  it('uses lastReadAt cursor so unread thread replies never place divider above already-read roots', () => {
    const m1 = makeMessage({ id: MSG_1, authorUserId: USER_OTHER, createdAt: '2026-12-29T10:00:00.000Z' });
    const m2 = makeMessage({ id: MSG_2, authorUserId: USER_ME, createdAt: '2026-12-29T10:01:00.000Z' });
    const m3 = makeMessage({ id: MSG_3, authorUserId: USER_OTHER, createdAt: '2026-12-29T10:02:00.000Z' });
    const m4 = makeMessage({ id: MSG_4, authorUserId: USER_OTHER, createdAt: '2026-12-29T10:03:00.000Z' });
    const deleted = makeMessage({
      id: '01950000-0000-7000-8000-000000000025',
      authorUserId: USER_OTHER,
      createdAt: '2026-12-29T10:04:00.000Z',
      deletedAt: '2026-12-29T10:04:30.000Z',
    });
    const optimistic = makeMessage({
      id: 'optimistic-123',
      authorUserId: USER_OTHER,
      createdAt: '2026-12-29T10:05:00.000Z',
    });
    const list = [optimistic, deleted, m4, m3, m2, m1];

    // 5 unread replies exist, but cursor is already at latest root message m4 -> NO false divider!
    expect(findFirstUnreadMessageId(list, 5, USER_ME, '2026-12-29T10:03:00.000Z')).toBeNull();
    // Cursor is at m1 -> m2 is self-authored so divider lands on m3.
    expect(findFirstUnreadMessageId(list, 3, USER_ME, '2026-12-29T10:00:00.000Z')).toBe(MSG_3);
    // Never read channel (lastReadAt === null) with unreadCount > 0 -> oldest eligible message (unless older pages exist).
    expect(findFirstUnreadMessageId(list, 2, USER_ME, null)).toBe(MSG_1);
    expect(findFirstUnreadMessageId(list, 2, USER_ME, null, true)).toBeNull();
    // All loaded messages newer than cursor while older pages exist -> wait until boundary loads.
    expect(findFirstUnreadMessageId(list, 2, USER_ME, '2026-12-29T09:00:00.000Z', true)).toBeNull();
    // Backwards-compatible fallback when lastReadAt is omitted.
    expect(findFirstUnreadMessageId(list, 0, USER_ME)).toBeNull();
    expect(findFirstUnreadMessageId(list, 2, USER_ME)).toBe(MSG_3);
    expect(findFirstUnreadMessageId(list, 99, USER_ME)).toBe(MSG_1);
    expect(findFirstUnreadMessageId([], 5, USER_ME)).toBeNull();
  });
});

describe('Channel management UI permission gating (#13802)', () => {
  it('shows edit and archive controls to channel owner and public org admin only (matches backend)', () => {
    const publicOwnerHtml = renderWithIntl(
      <MessengerChatRightPanel
        {...makeCommonPanelProps({ channel: makeChannel({ kind: 'public', memberRole: 'owner' }) })}
        panel={{ kind: 'settings' }}
      />,
    );
    expect(publicOwnerHtml).toContain('data-testid="messenger-settings-edit-btn"');
    expect(publicOwnerHtml).toContain('data-testid="messenger-settings-archive-btn"');
    expect(publicOwnerHtml).not.toContain('messenger-settings-mute');

    const publicAdminHtml = renderWithIntl(
      <MessengerChatRightPanel
        {...makeCommonPanelProps({
          channel: makeChannel({ kind: 'public', memberRole: 'member' }),
          isOrgAdmin: true,
          role: 'admin',
        })}
        panel={{ kind: 'settings' }}
      />,
    );
    expect(publicAdminHtml).toContain('data-testid="messenger-settings-edit-btn"');
    expect(publicAdminHtml).toContain('data-testid="messenger-settings-archive-btn"');

    const privateOwnerHtml = renderWithIntl(
      <MessengerChatRightPanel
        {...makeCommonPanelProps({ channel: makeChannel({ kind: 'private', memberRole: 'owner' }) })}
        panel={{ kind: 'settings' }}
      />,
    );
    expect(privateOwnerHtml).toContain('data-testid="messenger-settings-edit-btn"');
    expect(privateOwnerHtml).toContain('data-testid="messenger-settings-archive-btn"');
  });

  it('hides edit and archive controls for regular members, private non-owner org admins, DMs, and viewers', () => {
    const memberHtml = renderWithIntl(
      <MessengerChatRightPanel
        {...makeCommonPanelProps({ channel: makeChannel({ kind: 'public', memberRole: 'member' }) })}
        panel={{ kind: 'settings' }}
      />,
    );
    expect(memberHtml).not.toContain('data-testid="messenger-settings-edit-btn"');
    expect(memberHtml).not.toContain('data-testid="messenger-settings-archive-btn"');

    const privateAdminNonOwnerHtml = renderWithIntl(
      <MessengerChatRightPanel
        {...makeCommonPanelProps({
          channel: makeChannel({ kind: 'private', memberRole: 'member' }),
          isOrgAdmin: true,
          role: 'admin',
        })}
        panel={{ kind: 'settings' }}
      />,
    );
    expect(privateAdminNonOwnerHtml).not.toContain('data-testid="messenger-settings-edit-btn"');
    expect(privateAdminNonOwnerHtml).not.toContain('data-testid="messenger-settings-archive-btn"');

    const dmHtml = renderWithIntl(
      <MessengerChatRightPanel
        {...makeCommonPanelProps({ channel: makeChannel({ kind: 'dm', memberRole: 'owner' }) })}
        panel={{ kind: 'settings' }}
      />,
    );
    expect(dmHtml).not.toContain('data-testid="messenger-settings-edit-btn"');
    expect(dmHtml).not.toContain('data-testid="messenger-settings-archive-btn"');

    const viewerHtml = renderWithIntl(
      <MessengerChatRightPanel
        {...makeCommonPanelProps({
          channel: makeChannel({ kind: 'public', memberRole: 'owner' }),
          canParticipate: false,
          role: 'viewer',
        })}
        panel={{ kind: 'settings' }}
      />,
    );
    expect(viewerHtml).not.toContain('data-testid="messenger-settings-edit-btn"');
    expect(viewerHtml).not.toContain('data-testid="messenger-settings-archive-btn"');
  });

  it('shows unarchive button when an authorized manager views an archived channel', () => {
    const html = renderWithIntl(
      <MessengerChatRightPanel
        {...makeCommonPanelProps({
          channel: makeChannel({
            kind: 'public',
            memberRole: 'owner',
            archivedAt: '2026-12-28T00:00:00.000Z',
          }),
        })}
        panel={{ kind: 'settings' }}
      />,
    );
    expect(html).toContain('data-testid="messenger-settings-unarchive-btn"');
    expect(html).not.toContain('data-testid="messenger-settings-archive-btn"');
  });
});

describe('In-channel search panel and message highlight (#13802)', () => {
  it('renders channel search input and min-chars hint for active channels and archived notice for archived channels', () => {
    const activeHtml = renderWithIntl(
      <MessengerChatRightPanel {...makeCommonPanelProps()} panel={{ kind: 'search' }} />,
      'vi',
    );
    expect(activeHtml).toContain('data-testid="messenger-search-panel"');
    expect(activeHtml).toContain('data-testid="messenger-search-input"');
    expect(activeHtml).toContain('data-testid="messenger-search-hint"');

    const archivedHtml = renderWithIntl(
      <MessengerChatRightPanel
        {...makeCommonPanelProps({
          channel: makeChannel({ archivedAt: '2026-12-28T00:00:00.000Z' }),
        })}
        panel={{ kind: 'search' }}
      />,
      'en',
    );
    expect(archivedHtml).toContain('data-testid="messenger-search-archived"');
    expect(archivedHtml).not.toContain('data-testid="messenger-search-input"');
  });

  it('renders semantic highlight classes when a message is jumped to from search', () => {
    const highlightedHtml = renderWithIntl(
      <MessengerMessageItem
        slug="acme"
        message={makeMessage()}
        gmName="Vy"
        currentUserId={USER_ME}
        memberNames={MEMBER_NAMES}
        highlighted
        canApprove={false}
        onToggleReaction={() => {}}
      />,
    );
    expect(highlightedHtml).toContain('data-highlighted="true"');
    expect(highlightedHtml).toContain('ring-primary/50');

    const normalHtml = renderWithIntl(
      <MessengerMessageItem
        slug="acme"
        message={makeMessage()}
        gmName="Vy"
        currentUserId={USER_ME}
        memberNames={MEMBER_NAMES}
        canApprove={false}
        onToggleReaction={() => {}}
      />,
    );
    expect(normalHtml).not.toContain('data-highlighted="true"');
  });
});

describe('Mounted MessengerPage deep links and unread divider (#13802)', () => {
  it('keeps highlight and scrolls once when deep-linking into a cached channel', async () => {
    const m1 = makeMessage({ id: MSG_1, body: 'Old hit', createdAt: '2026-12-29T10:00:00.000Z' });
    const m2 = makeMessage({ id: MSG_2, body: 'Latest msg', createdAt: '2026-12-29T10:05:00.000Z' });
    state.channelsList = [makeChannel()];
    state.messagesList = [m2, m1];
    state.search = { channel: CHANNEL_ID, message: MSG_1 };

    // Pre-seed cache so channel messages are present on the very first render.
    state.queryClient.setQueryData(
      [['messenger', 'messageList'], { type: 'infinite', input: { channelId: CHANNEL_ID, limit: 50 } }],
      {
        pages: [{ items: [m2, m1], nextCursor: null, hasMore: false }],
        pageParams: [undefined],
      },
    );

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapI18n('vi', <MessengerPage />));
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector(`[data-testid="messenger-message-${MSG_1}"]`) !== null,
      'cached target message mounted',
    );
    const targetEl = container.querySelector(`[data-testid="messenger-message-${MSG_1}"]`);
    expect(targetEl?.getAttribute('data-highlighted')).toBe('true');
    expect(state.scrolledTestIds.filter((id) => id === `messenger-message-${MSG_1}`).length).toBe(1);
  });

  it('opens thread and highlights target reply for ?thread=...&message=... deep link', async () => {
    const parent = makeMessage({ id: MSG_1, body: 'Thread root', replyCount: 1, createdAt: '2026-12-29T10:00:00.000Z' });
    const reply = makeMessage({
      id: REPLY_1,
      parentMessageId: MSG_1,
      body: 'Matched reply',
      createdAt: '2026-12-29T10:02:00.000Z',
    });
    state.channelsList = [makeChannel()];
    state.messagesList = [parent];
    state.threadReplies = [reply];
    state.search = { channel: CHANNEL_ID, thread: MSG_1, message: REPLY_1 };

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapI18n('vi', <MessengerPage />));
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector(`[data-testid="messenger-message-${REPLY_1}"]`)?.getAttribute('data-highlighted') === 'true',
      'thread reply deep link highlighted',
    );
    expect(container.querySelector('[data-testid="messenger-thread-panel"]')).not.toBeNull();
    expect(state.scrolledTestIds).toContain(`messenger-message-${REPLY_1}`);
  });

  it('renders unread divider above first unread root message', async () => {
    const m1 = makeMessage({ id: MSG_1, body: 'Read message', createdAt: '2026-12-29T10:00:00.000Z' });
    const m2 = makeMessage({ id: MSG_2, body: 'Unread root', createdAt: '2026-12-29T10:05:00.000Z' });

    state.channelsList = [makeChannel({ unreadCount: 1, lastReadAt: '2026-12-29T10:00:00.000Z' })];
    state.messagesList = [m2, m1];

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapI18n('vi', <MessengerPage />));
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector('[data-testid="messenger-unread-divider"]') !== null,
      'unread divider rendered for unread root message',
    );
  });

  it('hides unread divider when only thread replies are unread', async () => {
    const m1 = makeMessage({ id: MSG_1, body: 'Read message', createdAt: '2026-12-29T10:00:00.000Z' });
    const m2 = makeMessage({ id: MSG_2, body: 'Unread reply-only root', createdAt: '2026-12-29T10:05:00.000Z' });

    state.channelsList = [makeChannel({ unreadCount: 3, lastReadAt: '2026-12-29T10:05:00.000Z' })];
    state.messagesList = [m2, m1];

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapI18n('vi', <MessengerPage />));
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector(`[data-testid="messenger-message-${MSG_2}"]`) !== null,
      'messages rendered with reply-only unreads',
    );
    expect(container.querySelector('[data-testid="messenger-unread-divider"]')).toBeNull();
  });

  it('switches A -> B by URL with A fully loaded without firing a false messageTooOld toast', async () => {
    const CHANNEL_B = '01950000-0000-7000-8000-000000000011';
    const MSG_B1 = '01950000-0000-7000-8000-000000000041';
    const chA = makeChannel({ id: CHANNEL_ID, name: 'alpha', isDefault: true });
    const chB = makeChannel({ id: CHANNEL_B, name: 'beta', isDefault: false });
    const msgA = makeMessage({ id: MSG_1, channelId: CHANNEL_ID, body: 'Alpha msg' });
    const msgB = makeMessage({ id: MSG_B1, channelId: CHANNEL_B, body: 'Beta target' });

    state.channelsList = [chA, chB];
    state.messagesByChannel.set(CHANNEL_ID, [msgA]);
    state.messagesByChannel.set(CHANNEL_B, [msgB]);
    state.search = { channel: CHANNEL_ID };

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapI18n('vi', <MessengerPage />));
      await flushAsync();
    });
    await waitUntil(
      () => container.querySelector(`[data-testid="messenger-message-${MSG_1}"]`) !== null,
      'channel A mounted and fully loaded',
    );

    // URL navigates to a message in channel B while A is still active on the first commit.
    state.search = { channel: CHANNEL_B, message: MSG_B1 };
    await act(async () => {
      root.render(wrapI18n('vi', <MessengerPage />));
      await flushAsync();
    });
    await waitUntil(
      () => container.querySelector(`[data-testid="messenger-message-${MSG_B1}"]`)?.getAttribute('data-highlighted') === 'true',
      'channel B target highlighted after URL switch',
    );
    expect(state.toastCalls.filter((t) => t.tone === 'error')).toEqual([]);
    expect(state.scrolledTestIds).toContain(`messenger-message-${MSG_B1}`);
  });

  it('sidebar switch to cached channel B with stale ?message= scrolls B to bottom with zero error toast', async () => {
    const CHANNEL_B = '01950000-0000-7000-8000-000000000011';
    const MSG_B1 = '01950000-0000-7000-8000-000000000041';
    const chA = makeChannel({ id: CHANNEL_ID, name: 'alpha', isDefault: true });
    const chB = makeChannel({ id: CHANNEL_B, name: 'beta', isDefault: false });
    const msgA = makeMessage({ id: MSG_1, channelId: CHANNEL_ID, body: 'Alpha hit' });
    const msgB = makeMessage({ id: MSG_B1, channelId: CHANNEL_B, body: 'Beta msg' });

    state.channelsList = [chA, chB];
    state.messagesByChannel.set(CHANNEL_ID, [msgA]);
    state.messagesByChannel.set(CHANNEL_B, [msgB]);
    state.search = { channel: CHANNEL_ID, message: MSG_1 };

    // Pre-seed cached channel B.
    state.queryClient.setQueryData(
      [['messenger', 'messageList'], { type: 'infinite', input: { channelId: CHANNEL_B, limit: 50 } }],
      {
        pages: [{ items: [msgB], nextCursor: null, hasMore: false }],
        pageParams: [undefined],
      },
    );

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapI18n('vi', <MessengerPage />));
      await flushAsync();
    });
    await waitUntil(
      () => container.querySelector(`[data-testid="messenger-message-${MSG_1}"]`) !== null,
      'channel A mounted with ?message=',
    );

    const timeline = container.querySelector('[data-testid="messenger-timeline"]') as FakeDomNode | null;
    if (timeline) {
      timeline.scrollHeight = 1200;
      timeline.scrollTop = 0;
    }

    const chBBtn = container.querySelector(`[data-testid="messenger-channel-item-${CHANNEL_B}"]`);
    expect(chBBtn).not.toBeNull();
    // Simulate sidebar click while URL still holds stale ?channel=A&message=MSG_1.
    await act(async () => {
      clickNode(chBBtn);
      await flushAsync();
    });
    await waitUntil(
      () => container.querySelector(`[data-testid="messenger-message-${MSG_B1}"]`) !== null,
      'cached channel B mounted after sidebar switch',
    );
    expect(state.toastCalls.filter((t) => t.tone === 'error')).toEqual([]);
    expect(timeline?.scrollTop).toBe(1200);
  });

  it('re-scrolls when clicking the same root search hit twice and does not snap back on a new message', async () => {
    const m1 = makeMessage({ id: MSG_1, body: 'Alpha hit target', createdAt: '2026-12-29T10:00:00.000Z' });
    const m2 = makeMessage({ id: MSG_2, body: 'Later message', createdAt: '2026-12-29T10:05:00.000Z' });
    const m3 = makeMessage({ id: MSG_3, body: 'Brand new incoming message', createdAt: '2026-12-29T10:10:00.000Z' });
    state.channelsList = [makeChannel()];
    state.messagesList = [m2, m1];
    state.searchHits = [
      {
        messageId: MSG_1,
        channelId: CHANNEL_ID,
        channelName: 'BD',
        channelKind: 'public',
        parentMessageId: null,
        senderKind: 'user',
        authorUserId: USER_OTHER,
        excerpt: 'Alpha hit target',
        createdAt: m1.createdAt,
      },
    ];

    const body = domHarness.installScopedDom();
    const prevMatchMedia = (globalThis.window as { matchMedia?: unknown } | undefined)?.matchMedia;
    if (globalThis.window) {
      (globalThis.window as unknown as { matchMedia: (q: string) => unknown }).matchMedia = (q: string) => ({
        matches: q.includes('1440px'),
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      });
    }
    try {
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapI18n('vi', <MessengerPage />));
      await flushAsync();
    });

    const searchBtn = container.querySelector('[data-testid="messenger-header-search-btn"]');
    await act(async () => {
      clickNode(searchBtn);
      await flushAsync();
    });

    const input = container.querySelector('[data-testid="messenger-search-input"]');
    expect(input).not.toBeNull();
    await act(async () => {
      setInputValue(input, 'Alpha');
      await flushAsync();
    });
    expect(input?.value).toBe('Alpha');
    // Wait past the 250ms debounce timer in ChannelSearchPanelBody.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector(`[data-testid="messenger-search-hit-${MSG_1}"]`) !== null,
      () =>
        `search hit rendered (calls=${state.searchCalls.length}, hint=${Boolean(container.querySelector('[data-testid="messenger-search-hint"]'))}, empty=${Boolean(container.querySelector('[data-testid="messenger-search-empty"]'))}, busy=${Boolean(container.querySelector('[aria-busy="true"]'))}, val=${input?.value ?? ''}, panel=${container.querySelector('[data-testid="messenger-search-panel"]')?.textContent ?? ''})`,
    );
    const hitBtn = container.querySelector(`[data-testid="messenger-search-hit-${MSG_1}"]`);
    expect(hitBtn).not.toBeNull();

    // First click
    await act(async () => {
      clickNode(hitBtn);
      await flushAsync();
    });
    expect(state.scrolledTestIds.filter((id) => id === `messenger-message-${MSG_1}`).length).toBe(1);

    // Second click on the same hit (panel stays open on >= 1440px wide desktop) must scroll again immediately.
    const hitBtnAgain = container.querySelector(`[data-testid="messenger-search-hit-${MSG_1}"]`);
    expect(hitBtnAgain).not.toBeNull();
    await act(async () => {
      clickNode(hitBtnAgain);
      await flushAsync();
    });
    expect(state.scrolledTestIds.filter((id) => id === `messenger-message-${MSG_1}`).length).toBe(2);

    // Delivering a new message afterwards must NOT snap back to MSG_1.
    state.messagesList = [m3, m2, m1];
    await act(async () => {
      await state.queryClient.invalidateQueries({
        predicate: (q) => Array.isArray(q.queryKey[0]) && q.queryKey[0].join('.') === 'messenger.messageList',
      });
      await flushAsync();
    });
    await waitUntil(
      () => container.querySelector(`[data-testid="messenger-message-${MSG_3}"]`) !== null,
      'new incoming message rendered',
    );
    expect(state.scrolledTestIds.filter((id) => id === `messenger-message-${MSG_1}`).length).toBe(2);
    } finally {
      if (globalThis.window) {
        if (prevMatchMedia === undefined) {
          delete (globalThis.window as unknown as { matchMedia?: unknown }).matchMedia;
        } else {
          (globalThis.window as unknown as { matchMedia?: unknown }).matchMedia = prevMatchMedia;
        }
      }
    }
  });

  it('waits for stale-cache refetch before jumping or raising messageTooOld', async () => {
    const m1 = makeMessage({ id: MSG_1, body: 'Cached old message', createdAt: '2026-12-29T10:00:00.000Z' });
    const m2 = makeMessage({ id: MSG_2, body: 'Fresh message from refetch', createdAt: '2026-12-29T10:05:00.000Z' });
    state.channelsList = [makeChannel()];
    state.messagesList = [m1];
    state.search = { channel: CHANNEL_ID, message: MSG_2 };

    // Pre-seed stale cache missing MSG_2.
    state.queryClient.setQueryData(
      [['messenger', 'messageList'], { type: 'infinite', input: { channelId: CHANNEL_ID, limit: 50 } }],
      {
        pages: [{ items: [m1], nextCursor: null, hasMore: false }],
        pageParams: [undefined],
      },
    );

    let resolveRefetch!: (v: { items: MessengerMessageView[]; nextCursor: string | null; hasMore: boolean }) => void;
    state.pendingMessageList = {
      promise: new Promise((resolve) => {
        resolveRefetch = resolve;
      }),
      resolve: (v) => resolveRefetch(v),
    };

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapI18n('vi', <MessengerPage />));
      await flushAsync();
    });

    // While refetch is still in flight, NO false messageTooOld error toast may fire.
    expect(state.toastCalls.filter((t) => t.tone === 'error')).toEqual([]);

    // Now the refetch completes with MSG_2 -> jumps and highlights cleanly!
    state.messagesList = [m2, m1];
    await act(async () => {
      resolveRefetch({ items: [m2, m1], nextCursor: null, hasMore: false });
      await flushAsync();
    });
    await waitUntil(
      () => container.querySelector(`[data-testid="messenger-message-${MSG_2}"]`)?.getAttribute('data-highlighted') === 'true',
      'refetched deep-link target highlighted',
    );
    expect(state.toastCalls.filter((t) => t.tone === 'error')).toEqual([]);
    expect(state.scrolledTestIds).toContain(`messenger-message-${MSG_2}`);
  });

  it('defers initial mobile scroll until the chat pane becomes visible', async () => {
    const m1 = makeMessage({ id: MSG_1, body: 'Old msg', createdAt: '2026-12-29T10:00:00.000Z' });
    const m2 = makeMessage({ id: MSG_2, body: 'Newest msg', createdAt: '2026-12-29T10:05:00.000Z' });
    state.channelsList = [makeChannel()];
    state.messagesList = [m2, m1];
    state.search = {};

    let resolveMessages!: (v: { items: MessengerMessageView[]; nextCursor: string | null; hasMore: boolean }) => void;
    state.pendingMessageList = {
      promise: new Promise((resolve) => {
        resolveMessages = resolve;
      }),
      resolve: (v) => resolveMessages(v),
    };

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapI18n('vi', <MessengerPage />));
      await flushAsync();
    });
    await waitUntil(
      () => container.querySelector('[data-testid="messenger-timeline"]') !== null,
      'timeline mounted while messages load',
    );

    const timeline = container.querySelector('[data-testid="messenger-timeline"]') as FakeDomNode;
    // Simulate phone hidden pane (display:none -> 0x0) while messages finish loading.
    timeline.scrollHeight = 0;
    timeline.clientHeight = 0;
    timeline.scrollTop = 0;

    await act(async () => {
      resolveMessages({ items: [m2, m1], nextCursor: null, hasMore: false });
      await flushAsync();
    });
    await waitUntil(
      () => container.querySelector(`[data-testid="messenger-message-${MSG_2}"]`) !== null,
      'messages loaded while chat pane is hidden',
    );
    expect(timeline.scrollTop).toBe(0);

    // Now simulate tapping the channel on mobile so the chat pane becomes visible.
    timeline.scrollHeight = 900;
    timeline.clientHeight = 500;
    const chBtn = container.querySelector(`[data-testid="messenger-channel-item-${CHANNEL_ID}"]`);
    expect(chBtn).not.toBeNull();
    await act(async () => {
      clickNode(chBtn);
      await flushAsync();
    });
    expect(timeline.scrollTop).toBe(900);
  });

  it('defers same-channel mobile jump scroll until hidden 0x0 chat pane becomes visible', async () => {
    const m1 = makeMessage({ id: MSG_1, body: 'Jump target', createdAt: '2026-12-29T10:00:00.000Z' });
    const m2 = makeMessage({ id: MSG_2, body: 'Newest msg', createdAt: '2026-12-29T10:05:00.000Z' });
    state.channelsList = [makeChannel()];
    state.messagesList = [m2, m1];
    state.search = {};

    let resolveMessages!: (v: { items: MessengerMessageView[]; nextCursor: string | null; hasMore: boolean }) => void;
    state.pendingMessageList = {
      promise: new Promise((resolve) => {
        resolveMessages = resolve;
      }),
      resolve: (v) => resolveMessages(v),
    };

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrapI18n('vi', <MessengerPage />));
      await flushAsync();
    });
    await waitUntil(
      () => container.querySelector('[data-testid="messenger-timeline"]') !== null,
      'timeline mounted while hidden on mobile',
    );

    const timeline = container.querySelector('[data-testid="messenger-timeline"]') as FakeDomNode;
    timeline.scrollHeight = 0;
    timeline.clientHeight = 0;
    timeline.scrollTop = 0;

    await act(async () => {
      resolveMessages({ items: [m2, m1], nextCursor: null, hasMore: false });
      await flushAsync();
    });
    await waitUntil(
      () => container.querySelector(`[data-testid="messenger-message-${MSG_1}"]`) !== null,
      'messages loaded while chat pane is 0x0',
    );

    // Verify nothing scrolled while the chat pane remained hidden (0x0).
    expect(state.scrolledTestIds.filter((id) => id === `messenger-message-${MSG_1}`).length).toBe(0);
    expect(timeline.scrollTop).toBe(0);

    // Same-channel deep link arrives AND switches mobilePane to 'chat' (making timeline visible 900x500).
    timeline.scrollHeight = 900;
    timeline.clientHeight = 500;
    state.search = { channel: CHANNEL_ID, message: MSG_1 };
    await act(async () => {
      root.render(wrapI18n('vi', <MessengerPage />));
      await flushAsync();
    });
    expect(state.scrolledTestIds.filter((id) => id === `messenger-message-${MSG_1}`).length).toBe(1);
    expect(
      container.querySelector(`[data-testid="messenger-message-${MSG_1}"]`)?.getAttribute('data-highlighted'),
    ).toBe('true');
  });
});
