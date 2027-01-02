// SPDX-License-Identifier: AGPL-3.0-only
// Unit and Node-safe DOM tests for Ludy Messenger Phase 2B (#9639, Refs #9274):
// channel partitioning, unread aggregation, @Vy inline composer gating (Vy-only DESIGN.md 1.1),
// 1-click inline Approval Card authorization & read-only state, object-linked record paths,
// and WCAG 2.2 AA mobile touch targets + polite live region.
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { MessengerApprovalCardView, MessengerChannelView, MessengerMessageView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildOptimisticMessage,
  computeSidebarFilterCounts,
  detectVyMentionClient,
  filterChannelsBySidebarFilter,
  groupMessagesByDate,
  insertVyMention,
  isOptimisticMessageId,
  normalizeChannelNameKey,
  normalizeChannelSearchText,
  objectRecordPath,
  partitionChannels,
  resolveMessengerVyStatus,
  totalMessengerUnread,
} from '../src/lib/messenger.ts';
import { MessengerApprovalCard } from '../src/components/messenger/approval-card.tsx';
import { MessengerChannelSidebar } from '../src/components/messenger/channel-sidebar.tsx';
import { MessengerComposer } from '../src/components/messenger/message-composer.tsx';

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

const CHANNEL_GENERAL: MessengerChannelView = {
  id: '01950000-0000-7000-8000-000000000001',
  kind: 'public',
  slug: 'general',
  name: 'general',
  description: 'Company-wide updates',
  objectType: null,
  objectId: null,
  isDefault: true,
  createdBy: null,
  lastMessageAt: '2026-12-17T09:00:00.000Z',
  messageCount: 12,
  archivedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-17T09:00:00.000Z',
  isMember: true,
  memberRole: 'owner',
  unreadCount: 3,
};

const CHANNEL_DM: MessengerChannelView = {
  ...CHANNEL_GENERAL,
  id: '01950000-0000-7000-8000-000000000002',
  kind: 'dm',
  slug: null,
  name: 'Lan Nguyen',
  description: '',
  isDefault: false,
  unreadCount: 2,
};

const CHANNEL_OBJECT: MessengerChannelView = {
  ...CHANNEL_GENERAL,
  id: '01950000-0000-7000-8000-000000000003',
  kind: 'private',
  slug: 'invoice-42',
  name: 'HD-0042',
  description: 'Invoice review',
  objectType: 'invoice',
  objectId: '01950000-0000-7000-8000-000000000099',
  isDefault: false,
  unreadCount: 1,
};

const PENDING_CARD: MessengerApprovalCardView = {
  id: '01950000-0000-7000-8000-000000000050',
  kind: 'finance.purchase.record',
  title: 'Purchase invoice #INV-2026-12',
  status: 'pending',
  revision: 1,
};

describe('messenger pure helpers (#9639)', () => {
  it('detects @Vy mentions and inserts @Vy cleanly without duplicating', () => {
    expect(detectVyMentionClient('@Vy summarize today')).toBe(true);
    expect(detectVyMentionClient('Can @vy check this?')).toBe(true);
    expect(detectVyMentionClient('email@vy.example.com')).toBe(false);
    expect(detectVyMentionClient('Hello team')).toBe(false);

    expect(insertVyMention('')).toBe('@Vy ');
    expect(insertVyMention('check cashflow')).toBe('@Vy check cashflow');
    expect(insertVyMention('@Vy already here')).toBe('@Vy already here');
  });

  it('resolves @Vy availability from real permission and AI meter states', () => {
    expect(resolveMessengerVyStatus({ canUseVy: true, permissionsLoaded: true, aiStatus: 'ready' })).toBe('ready');
    expect(resolveMessengerVyStatus({ canUseVy: false, permissionsLoaded: true, aiStatus: 'ready' })).toBe('noPermission');
    expect(resolveMessengerVyStatus({ canUseVy: true, permissionsLoaded: true, aiStatus: 'off' })).toBe('aiOff');
    expect(resolveMessengerVyStatus({ canUseVy: true, permissionsLoaded: true, aiStatus: 'budgetStop' })).toBe('budgetStop');
  });

  it('partitions channels into team channels, DMs, and object threads and aggregates unread', () => {
    const all = [CHANNEL_DM, CHANNEL_OBJECT, CHANNEL_GENERAL];
    expect(totalMessengerUnread(all)).toBe(6);

    const archived: MessengerChannelView = { ...CHANNEL_DM, archivedAt: '2026-12-17T10:00:00.000Z', unreadCount: 10 };
    expect(totalMessengerUnread([...all, archived])).toBe(6);

    const parts = partitionChannels(all);
    expect(parts.channels.map((c) => c.id)).toEqual([CHANNEL_GENERAL.id]);
    expect(parts.dms.map((c) => c.id)).toEqual([CHANNEL_DM.id]);
    expect(parts.objectThreads.map((c) => c.id)).toEqual([CHANNEL_OBJECT.id]);

    const filtered = partitionChannels(all, 'lan');
    expect(filtered.channels).toHaveLength(0);
    expect(filtered.dms.map((c) => c.id)).toEqual([CHANNEL_DM.id]);
  });

  it('supports accent-insensitive Vietnamese channel search and case-insensitive trimmed duplicate keys (#13119)', () => {
    const chKeToan: MessengerChannelView = {
      ...CHANNEL_GENERAL,
      id: '01950000-0000-7000-8000-000000000011',
      name: 'Kế toán',
      slug: null,
      description: 'Báo cáo tài chính',
      isDefault: false,
    };
    const chDonHang: MessengerChannelView = {
      ...CHANNEL_GENERAL,
      id: '01950000-0000-7000-8000-000000000012',
      name: 'Đơn hàng',
      slug: null,
      description: 'Xử lý giao nhận',
      isDefault: false,
    };
    const chBd: MessengerChannelView = {
      ...CHANNEL_GENERAL,
      id: '01950000-0000-7000-8000-000000000013',
      name: 'BD',
      slug: null,
      description: 'Business development',
      isDefault: false,
    };
    const chDuAnA: MessengerChannelView = {
      ...CHANNEL_GENERAL,
      id: '01950000-0000-7000-8000-000000000014',
      name: 'Dự án A',
      slug: null,
      description: '',
      isDefault: false,
    };
    const channels = [chKeToan, chDonHang, chBd, chDuAnA];

    expect(normalizeChannelSearchText('Kế toán')).toBe('ke toan');
    expect(normalizeChannelSearchText('Đơn hàng')).toBe('don hang');
    expect(partitionChannels(channels, 'ke toan').channels.map((c) => c.name)).toEqual(['Kế toán']);
    expect(partitionChannels(channels, 'don hang').channels.map((c) => c.name)).toEqual(['Đơn hàng']);
    expect(partitionChannels(channels, 'du an a').channels.map((c) => c.name)).toEqual(['Dự án A']);
    expect(partitionChannels(channels, 'bd').channels.map((c) => c.name)).toEqual(['BD']);

    expect(normalizeChannelNameKey('BD')).toBe(normalizeChannelNameKey('  bd  '));
    expect(normalizeChannelNameKey('Kế toán')).toBe(normalizeChannelNameKey('  kế   toán '));
  });

  it('builds optimistic messages and groups chronologically by date', () => {
    const opt = buildOptimisticMessage({
      tempId: 'optimistic-1',
      channelId: CHANNEL_GENERAL.id,
      body: '@Vy check this invoice',
      authorUserId: '01950000-0000-7000-8000-000000000010',
    });
    expect(isOptimisticMessageId(opt.id)).toBe(true);
    expect(opt.mentionsVy).toBe(true);

    const m1: MessengerMessageView = { ...opt, id: 'm1', createdAt: '2026-12-16T08:00:00.000Z' };
    const m2: MessengerMessageView = { ...opt, id: 'm2', createdAt: '2026-12-17T08:00:00.000Z' };
    const groups = groupMessagesByDate([m2, m1]);
    expect(groups.map((g) => g.dateKey)).toEqual(['2026-12-16', '2026-12-17']);
  });

  it('filters channels cleanly across all 6 DingTalk/Lark sidebar filters and computes unread counts (#13395)', () => {
    const readChannel: MessengerChannelView = {
      ...CHANNEL_GENERAL,
      id: '01950000-0000-7000-8000-000000000020',
      name: 'announcements',
      isDefault: false,
      unreadCount: 0,
      unreadMentionCount: 0,
    };
    const mentionedGroup: MessengerChannelView = {
      ...CHANNEL_GENERAL,
      unreadCount: 3,
      unreadMentionCount: 2,
    };
    const all = [mentionedGroup, CHANNEL_DM, CHANNEL_OBJECT, readChannel];

    expect(filterChannelsBySidebarFilter(all, 'all')).toHaveLength(4);
    expect(filterChannelsBySidebarFilter(all, 'unread').map((c) => c.id)).toEqual([
      mentionedGroup.id,
      CHANNEL_DM.id,
      CHANNEL_OBJECT.id,
    ]);
    expect(filterChannelsBySidebarFilter(all, 'dm').map((c) => c.id)).toEqual([CHANNEL_DM.id]);
    expect(filterChannelsBySidebarFilter(all, 'group').map((c) => c.id)).toEqual([
      mentionedGroup.id,
      readChannel.id,
    ]);
    expect(filterChannelsBySidebarFilter(all, 'mentions').map((c) => c.id)).toEqual([mentionedGroup.id]);
    expect(filterChannelsBySidebarFilter(all, 'object').map((c) => c.id)).toEqual([CHANNEL_OBJECT.id]);

    expect(computeSidebarFilterCounts(all)).toEqual({
      allUnread: 6,
      unreadChannels: 3,
      dmUnread: 2,
      groupUnread: 3,
      mentionUnread: 2,
      objectUnread: 1,
    });
  });

  it('resolves deep links for every supported MessengerObjectType', () => {
    expect(objectRecordPath('acme', 'proposal', 'abc')).toBe('/acme/inbox/abc');
    expect(objectRecordPath('acme', 'task', 'abc')).toBe('/acme/tasks/abc');
    expect(objectRecordPath('acme', 'project', 'abc')).toBe('/acme/projects/abc');
    expect(objectRecordPath('acme', 'contract', 'abc')).toBe('/acme/sign/envelopes/abc');
    expect(objectRecordPath('acme', 'deal', 'abc')).toBe('/acme/deals');
    expect(objectRecordPath('acme', 'invoice', 'abc')).toBe('/acme/documents');
    expect(objectRecordPath('acme', 'voucher', 'abc')).toBe('/acme/vouchers');
  });
});

describe('messenger UI components & WCAG 2.2 AA / Vy-only invariants (#9639)', () => {
  it('renders DingTalk/Lark Chat filter header without duplicate search input, plus unread badges and 44px mobile targets (#9639, #13395)', () => {
    const mentionedGeneral: MessengerChannelView = { ...CHANNEL_GENERAL, unreadMentionCount: 1 };
    const html = renderWithIntl(
      createElement(MessengerChannelSidebar, {
        channels: [mentionedGeneral, CHANNEL_DM, CHANNEL_OBJECT],
        selectedChannelId: mentionedGeneral.id,
        onSelectChannel: () => {},
        onOpenCreateChannel: () => {},
        onOpenStartDm: () => {},
        canCreateChannel: true,
      }),
    );
    expect(html).not.toContain('data-testid="messenger-channel-search"');
    expect(html).toContain('data-testid="messenger-chat-filter-trigger"');
    expect(html).toContain('data-testid="messenger-new-chat-btn"');
    expect(html).toContain('data-testid="messenger-filter-header-unread"');
    expect(html).toContain(`data-testid="messenger-mention-${mentionedGeneral.id}"`);
    expect(html).toContain('general');
    expect(html).toContain('Lan Nguyen');
    expect(html).toContain('HD-0042');
    expect(html).toContain(`data-testid="messenger-unread-${mentionedGeneral.id}"`);
    expect(html).toContain('min-h-11');
    expect(html).toContain('motion-reduce:transition-none');

    const dmOnlyHtml = renderWithIntl(
      createElement(MessengerChannelSidebar, {
        channels: [mentionedGeneral, CHANNEL_DM, CHANNEL_OBJECT],
        selectedChannelId: CHANNEL_DM.id,
        activeFilter: 'dm',
        onSelectChannel: () => {},
        onOpenCreateChannel: () => {},
        onOpenStartDm: () => {},
        canCreateChannel: true,
      }),
    );
    expect(dmOnlyHtml).toContain('Lan Nguyen');
    expect(dmOnlyHtml).not.toContain(`data-testid="messenger-channel-item-${mentionedGeneral.id}"`);
    expect(dmOnlyHtml).not.toContain(`data-testid="messenger-channel-item-${CHANNEL_OBJECT.id}"`);

    const emptyMentionsHtml = renderWithIntl(
      createElement(MessengerChannelSidebar, {
        channels: [CHANNEL_GENERAL, CHANNEL_DM],
        selectedChannelId: CHANNEL_GENERAL.id,
        activeFilter: 'mentions',
        onSelectChannel: () => {},
        onOpenCreateChannel: () => {},
        onOpenStartDm: () => {},
        canCreateChannel: true,
      }),
    );
    expect(emptyMentionsHtml).toContain('data-testid="messenger-filter-empty"');
    expect(emptyMentionsHtml).toContain('data-testid="messenger-filter-reset-btn"');
  });

  it('renders 1-click Approval Card with Approve/Reject for authorized users and read-only for viewers', () => {
    const authorizedHtml = renderWithIntl(
      createElement(MessengerApprovalCard, {
        slug: 'acme',
        card: PENDING_CARD,
        canApprove: true,
      }),
      'en',
    );
    expect(authorizedHtml).toContain(`data-testid="messenger-approval-approve-${PENDING_CARD.id}"`);
    expect(authorizedHtml).toContain(`data-testid="messenger-approval-reject-${PENDING_CARD.id}"`);
    expect(authorizedHtml).not.toContain(`data-testid="messenger-approval-readonly-${PENDING_CARD.id}"`);

    const viewerHtml = renderWithIntl(
      createElement(MessengerApprovalCard, {
        slug: 'acme',
        card: PENDING_CARD,
        canApprove: false,
      }),
      'en',
    );
    expect(viewerHtml).not.toContain(`data-testid="messenger-approval-approve-${PENDING_CARD.id}"`);
    expect(viewerHtml).not.toContain(`data-testid="messenger-approval-reject-${PENDING_CARD.id}"`);
    expect(viewerHtml).toContain(`data-testid="messenger-approval-readonly-${PENDING_CARD.id}"`);

    const executedHtml = renderWithIntl(
      createElement(MessengerApprovalCard, {
        slug: 'acme',
        card: { ...PENDING_CARD, status: 'executed' },
        canApprove: true,
      }),
      'en',
    );
    expect(executedHtml).not.toContain(`data-testid="messenger-approval-approve-${PENDING_CARD.id}"`);
  });

  it('renders unified inside-box composer without duplicate @Vy button while surfacing real AI/permission status hints (#9639, #13701)', () => {
    const readyHtml = renderWithIntl(
      createElement(MessengerComposer, {
        channelName: 'general',
        gmName: 'Vy',
        canUseVy: true,
        permissionsLoaded: true,
        aiStatus: 'ready',
        onSend: () => {},
      }),
      'vi',
    );
    expect(readyHtml).toContain('data-testid="messenger-composer-box"');
    expect(readyHtml).toContain('data-testid="messenger-composer-toolbar"');
    expect(readyHtml).toContain('data-testid="messenger-composer-mention-btn"');
    expect(readyHtml).toContain('data-testid="messenger-composer-format-toggle"');
    expect(readyHtml).toContain('data-testid="messenger-composer-emoji-btn"');
    expect(readyHtml).toContain('data-testid="messenger-composer-expand-btn"');
    expect(readyHtml).toContain('data-testid="messenger-composer-send"');
    expect(readyHtml).not.toContain('data-testid="messenger-composer-vy-btn"');
    expect(readyHtml).not.toContain('data-testid="messenger-composer-format-bar"');
    expect(readyHtml).not.toContain('data-testid="messenger-composer-vy-status"');

    const aiOffHtml = renderWithIntl(
      createElement(MessengerComposer, {
        channelName: 'general',
        gmName: 'Vy',
        canUseVy: true,
        permissionsLoaded: true,
        aiStatus: 'off',
        onSend: () => {},
      }),
      'vi',
    );
    expect(aiOffHtml).toContain('AI đang tắt');
    expect(aiOffHtml).toContain('data-testid="messenger-composer-vy-status"');
    expect(aiOffHtml).not.toMatch(/data-testid="messenger-composer-input"[^>]*disabled=/);

    const noPermHtml = renderWithIntl(
      createElement(MessengerComposer, {
        channelName: 'general',
        gmName: 'Vy',
        canUseVy: false,
        permissionsLoaded: true,
        aiStatus: 'ready',
        onSend: () => {},
      }),
      'en',
    );
    expect(noPermHtml).toContain('does not have permission');
  });

  it('enforces DESIGN.md 1.1 Vy-only invariant and real permission/meter wiring in Messenger route', () => {
    const routeSrc = readFileSync(new URL('../src/routes/messenger.tsx', import.meta.url), 'utf8');
    const composerSrc = readFileSync(new URL('../src/components/messenger/message-composer.tsx', import.meta.url), 'utf8');
    for (const src of [routeSrc, composerSrc]) {
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
      expect(src).not.toContain('canUseVy={true}');
      expect(src).not.toContain('aiMeter={undefined}');
    }
    expect(routeSrc).toContain('useOrgPermissions');
    expect(routeSrc).toContain("useAiAvailability('messenger')");
    expect(routeSrc).toContain('aria-live="polite"');
    expect(routeSrc).toContain('messenger-mobile-back-channels');
    expect(routeSrc).toContain('messenger-channel-actions-menu-trigger');
    expect(routeSrc).toContain('<DropdownMenu>');

    const viMessenger = catalog('vi').messenger;
    expect(viMessenger.vyPackager.trigger).toBe('Tóm tắt thành công việc');
    expect(viMessenger.vyPackager.titleChannel).toBe('Tóm tắt tin nhắn thành công việc');

    const globalsCss = readFileSync(
      new URL('../../../packages/ui/src/styles/globals.css', import.meta.url),
      'utf8',
    );
    expect(globalsCss).toContain('scrollbar-gutter: stable;');
    expect(globalsCss).not.toContain('scrollbar-gutter: auto;');

    // Messenger is the only app retaining a desktop collapse toggle, `[` shortcut, and focus restoration (#14472).
    expect(routeSrc).toContain('messenger-sidebar-expand');
    expect(routeSrc).toContain('isSidebarToggleShortcut');
    expect(routeSrc).toContain('expandDesktopSidebar');
    expect(routeSrc).toContain('collapseSidebarBtnRef.current?.focus');
    expect(routeSrc).toContain('expandSidebarBtnRef.current?.focus');
    const withCollapseHtml = renderWithIntl(
      <MessengerChannelSidebar
        channels={[CHANNEL_GENERAL]}
        selectedChannelId={CHANNEL_GENERAL.id}
        onSelectChannel={() => undefined}
        onOpenCreateChannel={() => undefined}
        onOpenStartDm={() => undefined}
        canCreateChannel
        onCollapseDesktop={() => undefined}
      />,
      'en',
    );
    expect(withCollapseHtml).toContain('data-testid="messenger-sidebar-collapse"');
    expect(withCollapseHtml).toContain('Collapse chat list ([)');
    const withoutCollapseHtml = renderWithIntl(
      <MessengerChannelSidebar
        channels={[CHANNEL_GENERAL]}
        selectedChannelId={CHANNEL_GENERAL.id}
        onSelectChannel={() => undefined}
        onOpenCreateChannel={() => undefined}
        onOpenStartDm={() => undefined}
        canCreateChannel
      />,
      'en',
    );
    expect(withoutCollapseHtml).not.toContain('data-testid="messenger-sidebar-collapse"');
  });
});
