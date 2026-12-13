// SPDX-License-Identifier: AGPL-3.0-only
// Wave 18D Slice 3 (Refs #8657, #8654): Unit & SSR DOM tests for Quick Polls and
// 3-Question Async Check-ins helpers, cards, dialog validation, and panel rendering.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ProjectCommsChannelItem,
  ProjectCommsCheckin,
  ProjectCommsCheckinListItem,
  ProjectCommsMessageItem,
  ProjectCommsPoll,
  ProjectCommsThreadItem,
  ProjectMemberView,
} from '@ludy/kernel-contract';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: args && 'input' in args ? [...path, args.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return (args?: { input?: unknown }) => (args && 'input' in args ? [...path, args.input] : path);
        return node([...path, prop]);
      },
    });
  return {
    clientForOrg: () => node([]),
    orpc: node([]),
    queryClient: queryClientState.current,
    errorMessage: String,
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    dateTime: (v: string) => v.slice(0, 16),
    time: (v: string) => v.slice(11, 16),
    weekdayShort: () => 'T2',
    number: (v: number | bigint | string) => String(v),
    money: (v: string) => `${v} VND`,
    aiAmount: (v: string) => v,
  }),
  useLocaleSetting: () => ({ locale: 'vi', setLocale: () => undefined }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'demo-org', id: '00000000-0000-4000-8000-000000000001' }),
    useNavigate: () => () => Promise.resolve(),
    useSearch: () => ({}),
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      'data-testid'?: string;
      className?: string;
    }) => {
      let href = to.replace('$slug', params?.slug ?? '');
      if (params?.id) href = href.replace('$id', params.id);
      return createElement('a', { href, 'data-testid': rest['data-testid'], className: rest.className }, children);
    },
  };
});

const {
  ProjectCommsPollCard,
  canTogglePollClosed,
  computeNextPollVoteOptionIds,
  computePollTotals,
} = await import('../src/components/projects/project-comms-poll-card.tsx');
const { validatePollDraft } = await import('../src/components/projects/project-comms-poll-dialog.tsx');
const {
  ProjectCommsCheckinMessageCard,
  ProjectCommsCheckinPanel,
  checkinMoodBadgeVariant,
  defaultCheckinPeriodKey,
  formatIsoWeekPeriodKey,
  formatLocalDailyPeriodKey,
  isValidCheckinPeriodKey,
} = await import('../src/components/projects/project-comms-checkin-panel.tsx');
const { ProjectCommsWorkspace } = await import('../src/components/projects/project-comms-workspace.tsx');

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const CHANNEL_ID = '00000000-0000-4000-8000-000000000010';
const THREAD_ID = '00000000-0000-4000-8000-000000000020';
const POLL_MSG_ID = '00000000-0000-4000-8000-000000000031';
const CHECKIN_MSG_ID = '00000000-0000-4000-8000-000000000032';
const AUTHOR_ID = '00000000-0000-4000-8000-000000000101';
const OTHER_USER_ID = '00000000-0000-4000-8000-000000000102';

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClientState.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Wave 18D Slice 3 Comms Quick Polls & Async Check-ins UI (Refs #8657)', () => {
  it('computes poll vote totals, single/multi vote toggles, and close permissions accurately', () => {
    const singlePoll: ProjectCommsPoll = {
      question: 'Chốt giờ họp tuần này?',
      allowMultiple: false,
      options: [
        { id: 'opt-1', label: 'Thứ Năm 09:00', voterIds: [AUTHOR_ID] },
        { id: 'opt-2', label: 'Thứ Sáu 14:00', voterIds: [OTHER_USER_ID] },
      ],
      closedAt: null,
      closedBy: null,
    };

    const totals = computePollTotals(singlePoll, AUTHOR_ID);
    expect(totals.uniqueVoters).toBe(2);
    expect(totals.totalVotes).toBe(2);
    expect(totals.optionStats[0]).toMatchObject({ id: 'opt-1', votes: 1, pct: 50, votedByUser: true });
    expect(totals.optionStats[1]).toMatchObject({ id: 'opt-2', votes: 1, pct: 50, votedByUser: false });

    // Single-choice: clicking selected option clears vote; clicking another switches instantly
    expect(computeNextPollVoteOptionIds(singlePoll, AUTHOR_ID, 'opt-1')).toEqual([]);
    expect(computeNextPollVoteOptionIds(singlePoll, AUTHOR_ID, 'opt-2')).toEqual(['opt-2']);

    // Multi-choice: toggles independently while preserving option order
    const multiPoll: ProjectCommsPoll = {
      ...singlePoll,
      allowMultiple: true,
      options: [
        { id: 'opt-1', label: 'A', voterIds: [AUTHOR_ID] },
        { id: 'opt-2', label: 'B', voterIds: [] },
        { id: 'opt-3', label: 'C', voterIds: [AUTHOR_ID] },
      ],
    };
    expect(computeNextPollVoteOptionIds(multiPoll, AUTHOR_ID, 'opt-2')).toEqual(['opt-1', 'opt-2', 'opt-3']);
    expect(computeNextPollVoteOptionIds(multiPoll, AUTHOR_ID, 'opt-1')).toEqual(['opt-3']);

    const multiTotals = computePollTotals(multiPoll, AUTHOR_ID);
    expect(multiTotals.uniqueVoters).toBe(1);
    expect(multiTotals.totalVotes).toBe(2);
    expect(multiTotals.optionStats[0]).toMatchObject({ id: 'opt-1', votes: 1, pct: 50, votedByUser: true });
    expect(multiTotals.optionStats[2]).toMatchObject({ id: 'opt-3', votes: 1, pct: 50, votedByUser: true });

    // Close/Reopen permission: author OR project manager
    expect(canTogglePollClosed(AUTHOR_ID, AUTHOR_ID, false)).toBe(true);
    expect(canTogglePollClosed(AUTHOR_ID, OTHER_USER_ID, false)).toBe(false);
    expect(canTogglePollClosed(AUTHOR_ID, OTHER_USER_ID, true)).toBe(true);
    expect(canTogglePollClosed(null, OTHER_USER_ID, false)).toBe(false);
  });

  it('validates Quick Poll drafts for empty question, minimum options, and case-insensitive duplicates', () => {
    expect(validatePollDraft('   ', ['A', 'B'])).toEqual({ ok: false, reason: 'empty_question' });
    expect(validatePollDraft('Chọn phương án', ['Chỉ 1 mục', '   '])).toEqual({
      ok: false,
      reason: 'too_few_options',
    });
    expect(validatePollDraft('Chọn phương án', ['Phương án A', 'phương án a'])).toEqual({
      ok: false,
      reason: 'duplicate_options',
    });
    expect(validatePollDraft('  Chốt lịch?  ', ['  Sáng  ', '', '  Chiều  '])).toEqual({
      ok: true,
      cleanQuestion: 'Chốt lịch?',
      cleanOptions: ['Sáng', 'Chiều'],
    });
  });

  it('formats daily and ISO week period keys accurately across year boundaries', () => {
    const midDec = new Date(2026, 11, 13, 10, 0, 0); // Sun Dec 13, 2026
    expect(formatLocalDailyPeriodKey(midDec)).toBe('2026-12-13');
    expect(formatIsoWeekPeriodKey(midDec)).toBe('2026-W50');
    expect(defaultCheckinPeriodKey('daily', midDec)).toBe('2026-12-13');
    expect(defaultCheckinPeriodKey('weekly', midDec)).toBe('2026-W50');

    // Thu Jan 1, 2026 is ISO 2026-W01; Thu Dec 31, 2026 is ISO 2026-W53
    expect(formatIsoWeekPeriodKey(new Date(2026, 0, 1, 9, 0, 0))).toBe('2026-W01');
    expect(formatIsoWeekPeriodKey(new Date(2026, 11, 31, 9, 0, 0))).toBe('2026-W53');
    // Fri Jan 1, 2027 belongs to ISO week 2026-W53
    expect(formatIsoWeekPeriodKey(new Date(2027, 0, 1, 9, 0, 0))).toBe('2026-W53');

    expect(isValidCheckinPeriodKey('daily', '2026-12-13')).toBe(true);
    expect(isValidCheckinPeriodKey('daily', '2026-02-30')).toBe(false);
    expect(isValidCheckinPeriodKey('daily', '2026-W50')).toBe(false);
    expect(isValidCheckinPeriodKey('weekly', '2026-W50')).toBe(true);
    expect(isValidCheckinPeriodKey('weekly', '2026-W00')).toBe(false);
    expect(isValidCheckinPeriodKey('weekly', '2026-W54')).toBe(false);

    expect(checkinMoodBadgeVariant('on_track')).toBe('success');
    expect(checkinMoodBadgeVariant('need_help')).toBe('warning');
    expect(checkinMoodBadgeVariant('blocked')).toBe('destructive');
  });

  it('renders ProjectCommsPollCard states for open, closed, author, and non-author views', () => {
    const openPoll: ProjectCommsPoll = {
      question: 'Chốt giao diện trang báo giá?',
      allowMultiple: false,
      options: [
        { id: 'opt-1', label: 'Phương án 1', voterIds: [AUTHOR_ID] },
        { id: 'opt-2', label: 'Phương án 2', voterIds: [] },
      ],
      closedAt: null,
      closedBy: null,
    };

    const authorHtml = renderWithIntl(
      <ProjectCommsPollCard
        projectId={PROJECT_ID}
        threadId={THREAD_ID}
        messageId={POLL_MSG_ID}
        authorUserId={AUTHOR_ID}
        poll={openPoll}
        currentUserId={AUTHOR_ID}
        canWrite={true}
        canManageProject={false}
      />,
    );
    expect(authorHtml).toContain(`data-testid="comms-poll-card-${POLL_MSG_ID}"`);
    expect(authorHtml).toContain('Chốt giao diện trang báo giá?');
    expect(authorHtml).toContain('aria-pressed="true"');
    expect(authorHtml).toContain('1 phiếu (100%)');
    expect(authorHtml).toContain(`data-testid="comms-poll-close-toggle-${POLL_MSG_ID}"`);
    expect(authorHtml).toContain('Đóng bình chọn');

    // Non-author non-manager does NOT see Close button
    const memberHtml = renderWithIntl(
      <ProjectCommsPollCard
        projectId={PROJECT_ID}
        threadId={THREAD_ID}
        messageId={POLL_MSG_ID}
        authorUserId={AUTHOR_ID}
        poll={openPoll}
        currentUserId={OTHER_USER_ID}
        canWrite={true}
        canManageProject={false}
      />,
    );
    expect(memberHtml).not.toContain(`data-testid="comms-poll-close-toggle-${POLL_MSG_ID}"`);

    // Closed poll renders closed badge, disables option buttons, and shows Reopen to manager
    const closedPoll: ProjectCommsPoll = {
      ...openPoll,
      closedAt: '2026-12-13T12:00:00.000Z',
      closedBy: AUTHOR_ID,
    };
    const closedHtml = renderWithIntl(
      <ProjectCommsPollCard
        projectId={PROJECT_ID}
        threadId={THREAD_ID}
        messageId={POLL_MSG_ID}
        authorUserId={AUTHOR_ID}
        poll={closedPoll}
        currentUserId={OTHER_USER_ID}
        canWrite={true}
        canManageProject={true}
      />,
    );
    expect(closedHtml).toContain(`data-testid="comms-poll-closed-badge-${POLL_MSG_ID}"`);
    expect(closedHtml).toContain('Đã đóng');
    expect(closedHtml).toContain('Mở lại');
    expect(closedHtml).toContain('disabled=""');
  });

  it('renders Check-in cards, summary strip, filters, and hides Edit on structured messages in ProjectCommsWorkspace', () => {
    const checkin: ProjectCommsCheckin = {
      cadence: 'daily',
      periodKey: '2026-12-13',
      mood: 'blocked',
      doneText: 'Hoàn tất đối chiếu đơn hàng tháng 12',
      nextText: 'Gửi file xác nhận cho khách hàng',
      blockerText: 'Chờ duyệt chiết khấu từ quản lý',
    };

    const cardHtml = renderWithIntl(
      <ProjectCommsCheckinMessageCard messageId={CHECKIN_MSG_ID} checkin={checkin} />,
    );
    expect(cardHtml).toContain(`data-testid="comms-checkin-card-${CHECKIN_MSG_ID}"`);
    expect(cardHtml).toContain('2026-12-13');
    expect(cardHtml).toContain('Đang tắc');
    expect(cardHtml).toContain('Chờ duyệt chiết khấu từ quản lý');

    const checkinItem: ProjectCommsCheckinListItem = {
      messageId: CHECKIN_MSG_ID,
      threadId: THREAD_ID,
      threadTitle: 'Check-in ngày 2026-12-13',
      channelId: CHANNEL_ID,
      channelSlug: 'chung',
      authorUserId: AUTHOR_ID,
      authorName: 'Minh Anh',
      checkin,
      linkedTaskId: null,
      createdAt: '2026-12-13T09:00:00.000Z',
    };

    queryClientState.current.setQueryData(
      ['projects', 'comms', 'checkins', 'list', { projectId: PROJECT_ID, sinceDays: 30, limit: 50 }],
      {
        items: [checkinItem],
        summary: { total: 1, onTrackCount: 0, needHelpCount: 0, blockedCount: 1 },
      },
    );

    const panelHtml = renderWithIntl(
      <ProjectCommsCheckinPanel
        slug="demo-org"
        projectId={PROJECT_ID}
        selectedChannelId={null}
        canWrite={true}
        tasks={[]}
        onOpenCompose={() => undefined}
        onJumpToMessage={() => undefined}
        onConvertToTask={() => undefined}
      />,
    );
    expect(panelHtml).toContain('data-testid="comms-checkins-panel"');
    expect(panelHtml).toContain('data-testid="comms-checkins-summary"');
    expect(panelHtml).toContain('data-testid="comms-checkins-filter-blockers"');
    expect(panelHtml).toContain(`data-testid="comms-checkin-list-item-${CHECKIN_MSG_ID}"`);
    expect(panelHtml).toContain(`data-testid="comms-checkin-jump-${CHECKIN_MSG_ID}"`);
    expect(panelHtml).toContain('Minh Anh');

    // Seed ProjectCommsWorkspace queries with a Poll message and a Check-in message
    const channel: ProjectCommsChannelItem = {
      id: CHANNEL_ID,
      projectId: PROJECT_ID,
      slug: 'chung',
      name: 'Thảo luận chung',
      description: '',
      isDefault: true,
      archivedAt: null,
      threadCount: 1,
      unreadCount: 0,
      createdBy: AUTHOR_ID,
      createdAt: '2026-12-13T08:00:00.000Z',
      updatedAt: '2026-12-13T08:00:00.000Z',
    };
    const thread: ProjectCommsThreadItem = {
      id: THREAD_ID,
      projectId: PROJECT_ID,
      channelId: CHANNEL_ID,
      channelSlug: 'chung',
      channelName: 'Thảo luận chung',
      title: 'Cập nhật tiến độ tuần 50',
      status: 'open',
      pinned: false,
      linkedTaskId: null,
      createdBy: AUTHOR_ID,
      lastMessageAt: '2026-12-13T09:00:00.000Z',
      messageCount: 2,
      unreadCount: 0,
      muted: false,
      archivedAt: null,
      createdAt: '2026-12-13T08:00:00.000Z',
      updatedAt: '2026-12-13T09:00:00.000Z',
    };
    const pollMessage: ProjectCommsMessageItem = {
      id: POLL_MSG_ID,
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      authorUserId: AUTHOR_ID,
      body: 'Bình chọn: Chốt giờ họp?',
      mentions: [],
      linkedTaskId: null,
      reactions: {},
      editedAt: null,
      deletedAt: null,
      poll: {
        question: 'Chốt giờ họp?',
        allowMultiple: false,
        options: [
          { id: 'opt-1', label: '09:00', voterIds: [] },
          { id: 'opt-2', label: '14:00', voterIds: [] },
        ],
        closedAt: null,
        closedBy: null,
      },
      checkin: null,
      createdAt: '2026-12-13T08:30:00.000Z',
      updatedAt: '2026-12-13T08:30:00.000Z',
    };
    const checkinMessage: ProjectCommsMessageItem = {
      id: CHECKIN_MSG_ID,
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      authorUserId: AUTHOR_ID,
      body: 'Check-in',
      mentions: [],
      linkedTaskId: null,
      reactions: {},
      editedAt: null,
      deletedAt: null,
      poll: null,
      checkin,
      createdAt: '2026-12-13T09:00:00.000Z',
      updatedAt: '2026-12-13T09:00:00.000Z',
    };
    const members: ProjectMemberView[] = [
      {
        userId: AUTHOR_ID,
        name: 'Minh Anh',
        email: 'minhanh@example.com',
        role: 'owner',
        addedAt: '2026-12-01T00:00:00.000Z',
      },
    ];

    queryClientState.current.setQueryData(
      ['projects', 'comms', 'channels', 'list', { projectId: PROJECT_ID }],
      { projectId: PROJECT_ID, channels: [channel], unreadTotal: 0 },
    );
    queryClientState.current.setQueryData(
      ['projects', 'comms', 'threads', 'list', { projectId: PROJECT_ID, status: 'open', limit: 100 }],
      { projectId: PROJECT_ID, threads: [thread] },
    );
    queryClientState.current.setQueryData(
      ['projects', 'comms', 'threads', 'get', { projectId: PROJECT_ID, threadId: THREAD_ID, limit: 200 }],
      {
        thread,
        messages: [pollMessage, checkinMessage],
        readCursor: { lastReadAt: '2026-12-13T09:00:00.000Z', muted: false },
      },
    );
    queryClientState.current.setQueryData(
      ['projects', 'comms', 'scheduled', 'list', { projectId: PROJECT_ID, limit: 50 }],
      { items: [] },
    );
    queryClientState.current.setQueryData(
      ['projects', 'comms', 'bookmarks', 'list', { projectId: PROJECT_ID, limit: 100 }],
      { items: [] },
    );

    const workspaceHtml = renderWithIntl(
      <ProjectCommsWorkspace
        slug="demo-org"
        projectId={PROJECT_ID}
        projectName="Dự án A"
        projectArchived={false}
        canWrite={true}
        isOrgAdmin={true}
        canManageProject={true}
        currentUserId={AUTHOR_ID}
        members={members}
        tasks={[]}
        initialThreadId={THREAD_ID}
      />,
    );

    expect(workspaceHtml).toContain('data-testid="comms-tab-checkins"');
    expect(workspaceHtml).toContain('data-testid="comms-new-poll-button"');
    expect(workspaceHtml).toContain('data-testid="comms-new-checkin-button"');
    expect(workspaceHtml).toContain(`data-testid="comms-poll-card-${POLL_MSG_ID}"`);
    expect(workspaceHtml).toContain(`data-testid="comms-checkin-card-${CHECKIN_MSG_ID}"`);
    // Structured Poll & Check-in messages are immutable in text: Edit button MUST be hidden while Delete stays
    expect(workspaceHtml).not.toContain(`data-testid="comms-message-edit-${POLL_MSG_ID}"`);
    expect(workspaceHtml).not.toContain(`data-testid="comms-message-edit-${CHECKIN_MSG_ID}"`);
    expect(workspaceHtml).toContain(`data-testid="comms-message-delete-${POLL_MSG_ID}"`);
    expect(workspaceHtml).toContain(`data-testid="comms-message-delete-${CHECKIN_MSG_ID}"`);
  });
});
