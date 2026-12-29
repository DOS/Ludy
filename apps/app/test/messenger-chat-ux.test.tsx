// SPDX-License-Identifier: AGPL-3.0-only
// Unit and Node-safe SSR tests for Ludy Chat UX Part 1 (#13782):
// real sender names & avatars (removing "Bạn"), consecutive message grouping,
// floating hover pill toolbar & overflow menu, clickable profile popover,
// safe avatar URL sanitization, link extraction, and unified adaptive right sidebar.
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { MessengerChannelView, MessengerMessageView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildMessengerMessagePermalink,
  extractLinksFromMessages,
  isSameMessageSenderGroup,
} from '../src/lib/messenger.ts';
import { sanitizeAvatarSrc, UserAvatar } from '../src/components/messenger/user-avatar.tsx';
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
const USER_LINH = '01950000-0000-7000-8000-000000000002';
const CHANNEL_ID = '01950000-0000-7000-8000-000000000010';
const MSG_1 = '01950000-0000-7000-8000-000000000021';
const MSG_2 = '01950000-0000-7000-8000-000000000022';

const CHANNEL: MessengerChannelView = {
  id: CHANNEL_ID,
  kind: 'public',
  slug: 'bd',
  name: 'BD',
  description: 'Kênh kinh doanh',
  objectType: null,
  objectId: null,
  isDefault: false,
  createdBy: USER_ME,
  lastMessageAt: '2026-12-29T10:00:00.000Z',
  messageCount: 2,
  archivedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-29T10:00:00.000Z',
  isMember: true,
  memberRole: 'owner',
  unreadCount: 0,
};

const BASE_MSG: MessengerMessageView = {
  id: MSG_1,
  channelId: CHANNEL_ID,
  parentMessageId: null,
  senderKind: 'user',
  authorUserId: USER_ME,
  coworkerKey: null,
  appName: null,
  appCard: null,
  body: 'Chốt báo giá hôm nay nhé https://ludy.vn/docs/bao-gia',
  mentions: [],
  mentionsVy: false,
  objectType: null,
  objectId: null,
  approvalId: null,
  approvalCard: null,
  replyCount: 2,
  reactions: [{ emoji: '👍', count: 1, reactedByMe: true }],
  editedAt: null,
  deletedAt: null,
  createdAt: '2026-12-29T10:00:00.000Z',
  updatedAt: '2026-12-29T10:00:00.000Z',
};

const MEMBER_NAMES = new Map<string, string>([
  [USER_ME, 'Anh Le'],
  [USER_LINH, 'Linh Nguyễn'],
]);

const MEMBER_PROFILES = new Map<string, MessengerProfileSubject>([
  [
    USER_ME.toLowerCase(),
    {
      kind: 'human',
      id: USER_ME,
      displayName: 'Anh Le',
      subtitle: 'Chủ sở hữu',
      roleLabel: 'Chủ sở hữu',
      email: 'owner@example.com',
      isMe: true,
      canDirectMessage: false,
    },
  ],
  [
    USER_LINH.toLowerCase(),
    {
      kind: 'human',
      id: USER_LINH,
      displayName: 'Linh Nguyễn',
      subtitle: 'Thành viên',
      roleLabel: 'Thành viên',
      email: 'member@example.com',
      isMe: false,
      canDirectMessage: true,
    },
  ],
]);

describe('Chat UX Part 1 helpers (#13782)', () => {
  it('sanitizes avatar image URLs strictly (allows https/http/relative/raster base64 only)', () => {
    expect(sanitizeAvatarSrc('https://cdn.example.com/a.png')).toBe('https://cdn.example.com/a.png');
    expect(sanitizeAvatarSrc('/api/avatar/1')).toBe('/api/avatar/1');
    expect(sanitizeAvatarSrc('data:image/png;base64,iVBORw0KGgo=')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(sanitizeAvatarSrc('data:image/svg+xml;base64,PHN2Zz4=')).toBeNull();
    expect(sanitizeAvatarSrc('javascript:alert(1)')).toBeNull();
    expect(sanitizeAvatarSrc('//evil.example.com/x.png')).toBeNull();
    expect(sanitizeAvatarSrc('  ')).toBeNull();
  });

  it('groups consecutive same-sender messages within 5 minutes and breaks on cards/deletions/different senders', () => {
    const m2 = { ...BASE_MSG, id: MSG_2, createdAt: '2026-12-29T10:03:00.000Z' };
    const mLate = { ...BASE_MSG, id: MSG_2, createdAt: '2026-12-29T10:12:00.000Z' };
    const mOther = { ...BASE_MSG, id: MSG_2, authorUserId: USER_LINH, createdAt: '2026-12-29T10:01:00.000Z' };
    const mDeleted = { ...BASE_MSG, id: MSG_2, deletedAt: '2026-12-29T10:01:00.000Z' };

    expect(isSameMessageSenderGroup(BASE_MSG, m2)).toBe(true);
    expect(isSameMessageSenderGroup(BASE_MSG, mLate)).toBe(false);
    expect(isSameMessageSenderGroup(BASE_MSG, mOther)).toBe(false);
    expect(isSameMessageSenderGroup(BASE_MSG, mDeleted)).toBe(false);
  });

  it('extracts deduplicated http(s) links from non-deleted messages and builds permalinks', () => {
    const links = extractLinksFromMessages([
      BASE_MSG,
      {
        ...BASE_MSG,
        id: MSG_2,
        body: 'Xem lại https://ludy.vn/docs/bao-gia, hoặc https://example.com/spec.',
        createdAt: '2026-12-29T10:05:00.000Z',
      },
      {
        ...BASE_MSG,
        id: '01950000-0000-7000-8000-000000000023',
        body: 'https://deleted.example.com/hidden',
        deletedAt: '2026-12-29T10:06:00.000Z',
      },
      {
        ...BASE_MSG,
        id: '01950000-0000-7000-8000-000000000024',
        body: 'Xem (https://en.wikipedia.org/wiki/Business_(disambiguation)) và https://example.com/report?filter[status]=paid.',
        createdAt: '2026-12-29T10:07:00.000Z',
      },
      {
        ...BASE_MSG,
        id: '01950000-0000-7000-8000-000000000025',
        body: '**[Báo cáo](https://example.com/bold-report)**, **_[Chi tiết](https://example.com/nested-link)_** và ***https://example.com/plain-bold***',
        createdAt: '2026-12-29T10:08:00.000Z',
      },
    ]);
    expect(links.map((l) => l.url)).toEqual([
      'https://example.com/bold-report',
      'https://example.com/nested-link',
      'https://example.com/plain-bold',
      'https://en.wikipedia.org/wiki/Business_(disambiguation)',
      'https://example.com/report?filter[status]=paid',
      'https://ludy.vn/docs/bao-gia',
      'https://example.com/spec',
    ]);
    expect(buildMessengerMessagePermalink('https://app.ludy.vn', 'acme', CHANNEL_ID, MSG_1)).toBe(
      `https://app.ludy.vn/acme/messenger?channel=${CHANNEL_ID}&message=${MSG_1}`,
    );
  });
});

describe('Chat UX Part 1 components (#13782)', () => {
  it('renders real display name (never "Bạn"), avatar, clickable triggers, and floating pill toolbar', () => {
    const html = renderWithIntl(
      <MessengerMessageItem
        slug="acme"
        message={BASE_MSG}
        gmName="Vy"
        currentUserId={USER_ME}
        currentUserDisplayName="Anh Le"
        memberNames={MEMBER_NAMES}
        memberProfiles={MEMBER_PROFILES}
        canApprove={false}
        canCreateTask
        onToggleReaction={() => {}}
        onOpenThread={() => {}}
        onCreateTask={() => {}}
        onEditMessage={() => {}}
        onDeleteMessage={() => {}}
        onOpenProfile={() => {}}
        onStartDm={() => {}}
      />,
      'vi',
    );
    expect(html).toContain('Anh Le');
    expect(html).not.toContain('>Bạn<');
    expect(html).toContain('data-slot="user-avatar"');
    expect(html).toContain(`data-testid="messenger-avatar-trigger-${MSG_1}"`);
    expect(html).toContain(`data-testid="messenger-sender-trigger-${MSG_1}"`);
    expect(html).toContain(`data-testid="messenger-hover-toolbar-${MSG_1}"`);
    expect(html).toContain(`data-testid="messenger-more-trigger-${MSG_1}"`);
    expect(html).toContain(`data-testid="messenger-replies-chip-${MSG_1}"`);
    expect(html).toContain('min-h-11');
  });

  it('collapses consecutive message header cleanly and renders image avatar when provided', () => {
    const compactHtml = renderWithIntl(
      <MessengerMessageItem
        slug="acme"
        message={{ ...BASE_MSG, id: MSG_2 }}
        gmName="Vy"
        currentUserId={USER_ME}
        memberNames={MEMBER_NAMES}
        memberProfiles={MEMBER_PROFILES}
        compact
        canApprove={false}
        onToggleReaction={() => {}}
      />,
    );
    expect(compactHtml).toContain('data-compact="true"');
    expect(compactHtml).not.toContain(`data-testid="messenger-avatar-trigger-${MSG_2}"`);

    const imgHtml = renderWithIntl(
      <UserAvatar name="Anh Le" seed={USER_ME} avatarUrl="https://cdn.example.com/joy.png" size="md" />,
    );
    expect(imgHtml).toContain('<img src="https://cdn.example.com/joy.png"');
  });

  it('renders unified adaptive right panel in overlay mode by default (SSR < 1440px) with profile/files/pins', () => {
    const commonProps = {
      slug: 'acme',
      channel: CHANNEL,
      messages: [BASE_MSG],
      gmName: 'Vy',
      currentUserId: USER_ME,
      members: [],
      memberNames: MEMBER_NAMES,
      memberProfiles: MEMBER_PROFILES,
      role: 'owner' as const,
      modules: ['messenger', 'notes'],
      canApprove: true,
      isOrgAdmin: true,
      canParticipate: true,
      canSend: true,
      canUseVy: true,
      permissionsLoaded: true,
      aiStatus: 'ready' as const,
      canCreateTask: false,
      canSaveNote: true,
      canPackageThread: false,
      projectsEnabled: false,
      live: true,
      onClose: () => {},
      onOpenProfile: () => {},
      onStartDm: () => {},
      onLeftChannel: () => {},
      onToggleReaction: () => {},
      onEditMessage: () => {},
      onDeleteMessage: () => {},
      onApprovalDecided: () => {},
      onReplySent: () => {},
    };

    const profileHtml = renderWithIntl(
      <MessengerChatRightPanel
        {...commonProps}
        panel={{ kind: 'profile', subject: MEMBER_PROFILES.get(USER_LINH.toLowerCase())! }}
      />,
    );
    expect(profileHtml).toContain('data-testid="messenger-right-panel"');
    expect(profileHtml).toContain('data-panel-kind="profile"');
    expect(profileHtml).toContain('data-panel-mode="overlay"');
    expect(profileHtml).toContain('data-testid="messenger-right-panel-backdrop"');
    expect(profileHtml).toContain('member@example.com');
    expect(profileHtml).toContain(`data-testid="messenger-profile-panel-dm-${USER_LINH}"`);

    const viewerProfileHtml = renderWithIntl(
      <MessengerChatRightPanel
        {...commonProps}
        canParticipate={false}
        panel={{
          kind: 'profile',
          subject: { ...MEMBER_PROFILES.get(USER_LINH.toLowerCase())!, canDirectMessage: false },
        }}
      />,
    );
    expect(viewerProfileHtml).not.toContain(`data-testid="messenger-profile-panel-dm-${USER_LINH}"`);

    const filesHtml = renderWithIntl(
      <MessengerChatRightPanel {...commonProps} panel={{ kind: 'files' }} />,
    );
    expect(filesHtml).toContain('data-testid="messenger-files-panel"');
    expect(filesHtml).toContain('https://ludy.vn/docs/bao-gia');

    const pinsHtml = renderWithIntl(
      <MessengerChatRightPanel {...commonProps} panel={{ kind: 'pins' }} />,
    );
    expect(pinsHtml).toContain('data-testid="messenger-pins-panel"');
    expect(pinsHtml).toContain('Kênh kinh doanh');
  });

  it('keeps single right panel slot, 48px header alignment, and zero native title= in message-item', () => {
    const routeSrc = readFileSync(new URL('../src/routes/messenger.tsx', import.meta.url), 'utf8');
    const panelSrc = readFileSync(new URL('../src/components/messenger/chat-right-panel.tsx', import.meta.url), 'utf8');
    const itemSrc = readFileSync(new URL('../src/components/messenger/message-item.tsx', import.meta.url), 'utf8');
    expect(routeSrc).toContain('messenger-header-settings-btn');
    expect(routeSrc).toContain('messenger-header-files-btn');
    expect(routeSrc).toContain('messenger-header-pins-btn');
    expect(routeSrc).toContain('messenger-header-vy-btn');
    expect(routeSrc).toContain('<MessengerChatRightPanel');
    expect(panelSrc).toContain('(min-width: 1440px)');
    expect(panelSrc).toContain('flex h-12 shrink-0');
    expect(panelSrc).toContain('flex min-h-0 flex-1 flex-col overflow-hidden');
    expect(itemSrc).not.toMatch(/\btitle=/);
    expect(routeSrc).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
  });
});
