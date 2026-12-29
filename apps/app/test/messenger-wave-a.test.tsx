// SPDX-License-Identifier: AGPL-3.0-only
// Unit and Node-safe SSR tests for Ludy Messenger Wave A Slice 1 (#13802):
// channel management permissions (rename/description/archive, zero fake mute switch),
// in-channel search panel (channel-scoped, archived guard, safe plain text),
// and reading ergonomics (auto-scroll helper, unread divider snapshot, floating pill, message highlight).
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { MessengerChannelView, MessengerMessageView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  MESSENGER_NEAR_BOTTOM_THRESHOLD_PX,
  findFirstUnreadMessageId,
  findLatestMessage,
  isNearTimelineBottom,
} from '../src/lib/messenger.ts';
import { MessengerMessageItem } from '../src/components/messenger/message-item.tsx';
import type { MessengerProfileSubject } from '../src/components/messenger/profile-popover.tsx';
import { MessengerChatRightPanel } from '../src/components/messenger/chat-right-panel.tsx';

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'acme',
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) => {
    const { activeOptions: _a, activeProps: _ap, preload: _p, params: _pr, search: _s, ...anchor } = rest;
    return createElement('a', { href: typeof to === 'string' ? to : '#', ...anchor }, children);
  },
  useParams: () => ({ slug: 'acme' }),
  useLocation: () => ({ pathname: '/acme/messenger', searchStr: '' }),
  useNavigate: () => vi.fn(),
  useSearch: () => ({}),
}));

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const USER_ME = '01950000-0000-7000-8000-000000000001';
const USER_OTHER = '01950000-0000-7000-8000-000000000002';
const CHANNEL_ID = '01950000-0000-7000-8000-000000000010';
const MSG_1 = '01950000-0000-7000-8000-000000000021';
const MSG_2 = '01950000-0000-7000-8000-000000000022';
const MSG_3 = '01950000-0000-7000-8000-000000000023';
const MSG_4 = '01950000-0000-7000-8000-000000000024';

function makeChannel(overrides: Partial<MessengerChannelView> = {}): MessengerChannelView {
  return {
    id: CHANNEL_ID,
    kind: 'public',
    slug: 'bd',
    name: 'BD',
    description: 'Kênh kinh doanh',
    objectType: null,
    objectId: null,
    isDefault: false,
    createdBy: USER_ME,
    lastMessageAt: '2026-12-29T10:05:00.000Z',
    messageCount: 3,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-29T10:05:00.000Z',
    isMember: true,
    memberRole: 'member',
    unreadCount: 0,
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

  it('resolves the first unread message matching backend unread rules', () => {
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

    expect(findFirstUnreadMessageId(list, 0, USER_ME)).toBeNull();
    expect(findFirstUnreadMessageId(list, 2, USER_ME)).toBe(MSG_3);
    expect(findFirstUnreadMessageId(list, 1, USER_ME)).toBe(MSG_4);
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

  it('preserves org/epoch mutation guards, Cancel focus, channel-scoped search, unread snapshot, and clean styling', () => {
    const panelSrc = readFileSync(new URL('../src/components/messenger/chat-right-panel.tsx', import.meta.url), 'utf8');
    const threadSrc = readFileSync(new URL('../src/components/messenger/thread-panel.tsx', import.meta.url), 'utf8');
    const routeSrc = readFileSync(new URL('../src/routes/messenger.tsx', import.meta.url), 'utf8');

    expect(panelSrc).toContain('orpc.messenger.channelUpdate.mutationOptions');
    expect(panelSrc).toContain('orpc.messenger.channelArchive.mutationOptions');
    expect(panelSrc).toContain('cancelArchiveRef.current?.focus');
    expect(panelSrc).toContain('aria-describedby={archiveConfirmDescId}');
    expect(panelSrc).toContain('event.nativeEvent.isComposing');
    expect(panelSrc).toContain('orpc.messenger.messageSearch.queryOptions');
    expect(panelSrc).toContain('channelId: channel.id');
    expect(panelSrc).toContain('captureCurrentOrg()');
    expect(panelSrc).toContain('getCacheEpoch(queryClient)');
    expect(panelSrc).not.toContain('dangerouslySetInnerHTML');
    expect(panelSrc).not.toMatch(/\btitle=/);
    expect(panelSrc).not.toContain('\u2014');

    expect(threadSrc).toContain('threadScrollRef');
    expect(threadSrc).toContain('handledHighlightKeyRef');

    expect(routeSrc).toContain('messenger-header-search-btn');
    expect(routeSrc).toContain('messenger-unread-divider');
    expect(routeSrc).toContain('messenger-new-messages-pill');
    expect(routeSrc).toContain('findFirstUnreadMessageId');
    expect(routeSrc).toContain('isNearTimelineBottom');
    expect(routeSrc).toContain('handledJumpKeyRef');
    expect(routeSrc).toContain('unreadSnapshot.captured');
    expect(routeSrc).toContain('messagesQuery.isFetching && !messagesQuery.isFetchingNextPage');
    expect(routeSrc).toContain('prefers-reduced-motion: reduce');
    expect(routeSrc).not.toMatch(/\btitle=/);
    expect(routeSrc).not.toContain('\u2014');
  });
});
