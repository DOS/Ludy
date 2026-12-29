// SPDX-License-Identifier: AGPL-3.0-only
// Focused unit and Node-safe SSR tests for wiring uploaded member avatars (#13783)
// into Messenger timeline, profile popover, and unified right sidebar (#13882).
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessengerChannelView, MessengerMessageView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { UserAvatar } from '../src/components/messenger/user-avatar.tsx';
import { MessengerMessageItem } from '../src/components/messenger/message-item.tsx';
import type { MessengerProfileSubject } from '../src/components/messenger/profile-popover.tsx';
import { MessengerChatRightPanel } from '../src/components/messenger/chat-right-panel.tsx';

interface RecordedBlobAvatarProps {
  userId?: string | null | undefined;
  orgSlug?: string | null | undefined;
  avatarFileId?: string | null | undefined;
  name: string;
  className?: string | undefined;
}

const memberBlobCalls: RecordedBlobAvatarProps[] = [];

vi.mock('../src/components/user-avatar.tsx', () => ({
  UserAvatar: (props: RecordedBlobAvatarProps) => {
    memberBlobCalls.push(props);
    return createElement(
      'span',
      {
        'data-slot': 'user-avatar',
        'data-mock-member-blob': 'true',
        'data-user-id': props.userId ?? '',
        'data-org-slug': props.orgSlug ?? '',
        'data-avatar-file-id': props.avatarFileId ?? '',
        className: props.className,
      },
      props.name,
    );
  },
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'acme',
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    hash,
    ...rest
  }: { children?: ReactNode; to?: string; hash?: string } & Record<string, unknown>) => {
    const { activeOptions: _a, activeProps: _ap, preload: _p, params: _pr, search: _s, ...anchor } = rest;
    const href = typeof to === 'string' ? (hash ? `${to}#${hash}` : to) : '#';
    return createElement('a', { href, ...anchor }, children);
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
const AVATAR_LINH = '01950000-0000-7000-8000-000000000099';
const AVATAR_STALE = '01950000-0000-7000-8000-000000000098';
const CHANNEL_ID = '01950000-0000-7000-8000-000000000010';
const MSG_LINH = '01950000-0000-7000-8000-000000000021';
const MSG_ME = '01950000-0000-7000-8000-000000000022';
const MSG_VY = '01950000-0000-7000-8000-000000000023';

const CHANNEL: MessengerChannelView = {
  id: CHANNEL_ID,
  kind: 'public',
  slug: 'general',
  name: 'general',
  description: 'General channel',
  objectType: null,
  objectId: null,
  isDefault: true,
  createdBy: USER_ME,
  lastMessageAt: '2026-12-29T10:00:00.000Z',
  messageCount: 3,
  archivedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-29T10:00:00.000Z',
  isMember: true,
  memberRole: 'owner',
  unreadCount: 0,
};

const BASE_MSG: MessengerMessageView = {
  id: MSG_LINH,
  channelId: CHANNEL_ID,
  parentMessageId: null,
  senderKind: 'user',
  authorUserId: USER_LINH,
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
};

const MEMBER_NAMES = new Map<string, string>([
  [USER_ME, 'Anh Le'],
  [USER_LINH, 'Linh Nguyen'],
]);

const MEMBER_PROFILES = new Map<string, MessengerProfileSubject>([
  [
    USER_ME.toLowerCase(),
    {
      kind: 'human',
      id: USER_ME,
      userId: USER_ME,
      displayName: 'Anh Le',
      subtitle: 'Owner',
      roleLabel: 'Owner',
      email: 'owner@example.com',
      avatarFileId: null,
      isMe: true,
      canDirectMessage: false,
    },
  ],
  [
    USER_LINH.toLowerCase(),
    {
      kind: 'human',
      id: USER_LINH,
      userId: USER_LINH,
      displayName: 'Linh Nguyen',
      subtitle: 'Member',
      roleLabel: 'Member',
      email: 'linh@example.com',
      avatarFileId: AVATAR_LINH,
      isMe: false,
      canDirectMessage: true,
    },
  ],
]);

beforeEach(() => {
  memberBlobCalls.length = 0;
});

describe('Messenger UserAvatar reuse (#13882)', () => {
  it('delegates directly to shared MemberBlobAvatar when orgSlug, userId, and avatarFileId are present', () => {
    const html = renderWithIntl(
      <UserAvatar
        name="Linh Nguyen"
        seed={USER_LINH}
        userId={USER_LINH}
        orgSlug="acme"
        avatarFileId={AVATAR_LINH}
        size="lg"
        rounded="xl"
      />,
    );
    expect(memberBlobCalls).toHaveLength(1);
    expect(memberBlobCalls[0]).toMatchObject({
      userId: USER_LINH,
      orgSlug: 'acme',
      avatarFileId: AVATAR_LINH,
      name: 'Linh Nguyen',
    });
    expect(memberBlobCalls[0]?.className).toContain('size-[52px]');
    expect(memberBlobCalls[0]?.className).toContain('rounded-xl');
    expect(html.match(/data-slot="user-avatar"/g)).toHaveLength(1);
  });

  it('keeps single data-slot and renders status dot when online boolean is provided', () => {
    const html = renderWithIntl(
      <UserAvatar
        name="Linh Nguyen"
        seed={USER_LINH}
        userId={USER_LINH}
        orgSlug="acme"
        avatarFileId={AVATAR_LINH}
        size="md"
        online
      />,
    );
    expect(memberBlobCalls).toHaveLength(1);
    expect(html.match(/data-slot="user-avatar"/g)).toHaveLength(1);
    expect(html).toContain('bg-success');
  });

  it('does not call MemberBlobAvatar when avatarFileId is absent, for AI/system/app, or when explicit avatarUrl wins', () => {
    renderWithIntl(
      <UserAvatar name="Anh Le" seed={USER_ME} userId={USER_ME} orgSlug="acme" avatarFileId={null} />,
    );
    renderWithIntl(
      <UserAvatar
        name="Vy"
        seed="coworker:gm"
        userId={USER_ME}
        orgSlug="acme"
        avatarFileId={AVATAR_LINH}
        isAi
        coworkerKey="gm"
      />,
    );
    renderWithIntl(
      <UserAvatar
        name="System"
        seed="system"
        userId={USER_ME}
        orgSlug="acme"
        avatarFileId={AVATAR_LINH}
        isSystem
      />,
    );
    renderWithIntl(
      <UserAvatar
        name="App"
        seed="app"
        userId={USER_ME}
        orgSlug="acme"
        avatarFileId={AVATAR_LINH}
        isApp
      />,
    );
    renderWithIntl(
      <UserAvatar
        name="Linh Nguyen"
        seed={USER_LINH}
        userId={USER_LINH}
        orgSlug="acme"
        avatarFileId={AVATAR_LINH}
        avatarUrl="https://cdn.example.com/override.png"
      />,
    );
    expect(memberBlobCalls).toHaveLength(0);
  });
});

describe('Messenger timeline and right sidebar avatar wiring (#13882)', () => {
  it('passes org-scoped avatar props for human messages with avatarFileId and skips AI/no-avatar senders', () => {
    const linhHtml = renderWithIntl(
      <MessengerMessageItem
        slug="acme"
        message={BASE_MSG}
        gmName="Vy"
        currentUserId={USER_ME}
        memberNames={MEMBER_NAMES}
        memberProfiles={MEMBER_PROFILES}
        canApprove={false}
        onToggleReaction={() => {}}
      />,
    );
    expect(linhHtml).toContain('data-mock-member-blob="true"');
    expect(memberBlobCalls).toHaveLength(1);
    expect(memberBlobCalls[0]).toMatchObject({
      orgSlug: 'acme',
      userId: USER_LINH,
      avatarFileId: AVATAR_LINH,
    });

    memberBlobCalls.length = 0;
    renderWithIntl(
      <MessengerMessageItem
        slug="acme"
        message={{ ...BASE_MSG, id: MSG_ME, authorUserId: USER_ME }}
        gmName="Vy"
        currentUserId={USER_ME}
        memberNames={MEMBER_NAMES}
        memberProfiles={MEMBER_PROFILES}
        canApprove={false}
        onToggleReaction={() => {}}
      />,
    );
    renderWithIntl(
      <MessengerMessageItem
        slug="acme"
        message={{ ...BASE_MSG, id: MSG_VY, senderKind: 'vy', authorUserId: null, coworkerKey: 'gm' }}
        gmName="Vy"
        currentUserId={USER_ME}
        memberNames={MEMBER_NAMES}
        memberProfiles={MEMBER_PROFILES}
        canApprove={false}
        onToggleReaction={() => {}}
      />,
    );
    expect(memberBlobCalls).toHaveLength(0);
  });

  it('shows Change photo link to settings/security#profile-avatar on viewer own profile panel', () => {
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
      modules: ['messenger'],
      canApprove: true,
      isOrgAdmin: true,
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
      onToggleReaction: () => {},
      onEditMessage: () => {},
      onDeleteMessage: () => {},
      onApprovalDecided: () => {},
      onReplySent: () => {},
    };

    const ownViHtml = renderWithIntl(
      <MessengerChatRightPanel
        {...commonProps}
        panel={{ kind: 'profile', subject: MEMBER_PROFILES.get(USER_ME.toLowerCase())! }}
      />,
      'vi',
    );
    expect(ownViHtml).toContain('data-testid="messenger-own-avatar-link"');
    expect(ownViHtml).toContain('href="/$slug/settings/security#profile-avatar"');
    expect(ownViHtml).toContain('min-h-11');
    expect(ownViHtml).toContain('Đổi ảnh đại diện');
    expect(ownViHtml).not.toContain('messenger-own-avatar-slot');

    const ownEnHtml = renderWithIntl(
      <MessengerChatRightPanel
        {...commonProps}
        panel={{ kind: 'profile', subject: MEMBER_PROFILES.get(USER_ME.toLowerCase())! }}
      />,
      'en',
    );
    expect(ownEnHtml).toContain('Change photo');

    // Member profile uses live avatarFileId from memberProfiles (stale subject id cleared to null skips fetch).
    const clearedProfiles = new Map(MEMBER_PROFILES);
    clearedProfiles.set(USER_LINH.toLowerCase(), {
      ...MEMBER_PROFILES.get(USER_LINH.toLowerCase())!,
      avatarFileId: null,
    });
    renderWithIntl(
      <MessengerChatRightPanel
        {...commonProps}
        memberProfiles={clearedProfiles}
        panel={{
          kind: 'profile',
          subject: { ...MEMBER_PROFILES.get(USER_LINH.toLowerCase())!, avatarFileId: AVATAR_STALE },
        }}
      />,
    );
    expect(memberBlobCalls).toHaveLength(0);

    // Live profile with avatarFileId passes it through to MemberBlobAvatar even if snapshot lacked it.
    renderWithIntl(
      <MessengerChatRightPanel
        {...commonProps}
        panel={{
          kind: 'profile',
          subject: { ...MEMBER_PROFILES.get(USER_LINH.toLowerCase())!, avatarFileId: null },
        }}
      />,
    );
    expect(memberBlobCalls).toHaveLength(1);
    expect(memberBlobCalls[0]).toMatchObject({
      orgSlug: 'acme',
      userId: USER_LINH,
      avatarFileId: AVATAR_LINH,
    });
    expect(memberBlobCalls[0]?.className).toContain('size-24');
    expect(memberBlobCalls[0]?.className).toContain('rounded-2xl');
  });

  it('reuses shared UserAvatar with zero duplicated blob logic and fences members to active org slug', () => {
    const avatarSrc = readFileSync(new URL('../src/components/messenger/user-avatar.tsx', import.meta.url), 'utf8');
    const popoverSrc = readFileSync(new URL('../src/components/messenger/profile-popover.tsx', import.meta.url), 'utf8');
    const panelSrc = readFileSync(new URL('../src/components/messenger/chat-right-panel.tsx', import.meta.url), 'utf8');
    const routeSrc = readFileSync(new URL('../src/routes/messenger.tsx', import.meta.url), 'utf8');

    expect(avatarSrc).toContain("from '../user-avatar.tsx'");
    expect(avatarSrc).not.toContain('fetchMemberAvatar');
    expect(avatarSrc).not.toContain('createObjectURL');
    expect(avatarSrc).not.toContain('revokeObjectURL');

    expect(popoverSrc).toContain('orgSlug={slug}');
    expect(popoverSrc).toContain('avatarFileId={subject.kind === \'human\' ? subject.avatarFileId : undefined}');

    expect(panelSrc).toContain('avatarFileId={m.avatarFileId}');
    expect(panelSrc).toContain('avatarFileId={subject.avatarFileId}');
    expect(panelSrc).toContain('avatarFileId={authorProfile?.avatarFileId}');
    // Reject native HTML title= attributes on intrinsic tags while allowing <PanelHeader title={...}>.
    expect(panelSrc).not.toMatch(/<[a-z][^>]*\btitle=/);

    expect(routeSrc).toContain('orgDetail.data?.slug === slug');
    expect(routeSrc).toContain('avatarFileId: member.avatarFileId ?? null');
    expect(routeSrc).toContain('!orgMembersMatchSlug');

    for (const src of [avatarSrc, popoverSrc, panelSrc]) {
      expect(src).not.toContain('\u2014');
    }
  });
});
