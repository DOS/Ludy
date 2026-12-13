// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15G Slice 2 (#7718, Refs #7715): UI and helper unit tests for Async Project Comms workspace,
// cross-project Comms Inbox, linked task threads, mention highlighter, and view=comms query parser.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ProjectCommsChannelItem,
  ProjectCommsInboxItem,
  ProjectCommsMessageItem,
  ProjectCommsOriginMessageItem,
  ProjectCommsThreadItem,
  ProjectMemberView,
  ProjectTaskCard,
} from '@ludy/kernel-contract';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { CommsTextSegment, CommsThreadStatusFilter } from '../src/components/projects/project-comms-workspace.tsx';
import { parseProjectViewParam } from '../src/lib/projects.ts';

const authState = vi.hoisted(() => ({ modules: ['projects', 'notes'] as string[] }));
vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: authState.modules }),
}));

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
  COMMS_QUICK_REACTIONS,
  ProjectCommsInboxPanel,
  ProjectCommsWorkspace,
  ProjectTaskLinkedThreadsSection,
  buildProjectCommsHref,
  clearCommsReplyDraft,
  filterDeduplicatedLinkedThreads,
  getCommsReplyDraft,
  setCommsReplyDraft,
  splitCommsMentions,
} = await import('../src/components/projects/project-comms-workspace.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const CHANNEL_ID = '00000000-0000-4000-8000-000000000011';
const THREAD_ID = '00000000-0000-4000-8000-000000000022';
const MESSAGE_ID = '00000000-0000-4000-8000-000000000033';
const TASK_ID = '00000000-0000-4000-8000-000000000044';
const USER_ID = '00000000-0000-4000-8000-000000000055';

const sampleChannel: ProjectCommsChannelItem = {
  id: CHANNEL_ID,
  projectId: PROJECT_ID,
  slug: 'general',
  name: 'Thảo luận chung',
  description: 'Kênh mặc định của dự án',
  isDefault: true,
  archivedAt: null,
  createdBy: USER_ID,
  threadCount: 1,
  unreadCount: 1,
  createdAt: '2026-12-09T01:00:00.000Z',
  updatedAt: '2026-12-09T01:00:00.000Z',
};

const sampleThread: ProjectCommsThreadItem = {
  id: THREAD_ID,
  projectId: PROJECT_ID,
  channelId: CHANNEL_ID,
  channelSlug: 'general',
  channelName: 'Thảo luận chung',
  title: 'Chốt tiến độ bàn giao tuần này',
  status: 'open',
  pinned: true,
  linkedTaskId: TASK_ID,
  createdBy: USER_ID,
  lastMessageAt: '2026-12-09T02:00:00.000Z',
  messageCount: 1,
  unreadCount: 1,
  muted: false,
  archivedAt: null,
  createdAt: '2026-12-09T01:30:00.000Z',
  updatedAt: '2026-12-09T02:00:00.000Z',
};

const sampleMessage: ProjectCommsMessageItem = {
  id: MESSAGE_ID,
  projectId: PROJECT_ID,
  threadId: THREAD_ID,
  authorUserId: USER_ID,
  body: 'Chào @Anh (JOY), nhờ kiểm tra lại bản nháp trước thứ 6 nhé.',
  mentions: [USER_ID],
  linkedTaskId: null,
  reactions: { '👍': [USER_ID] },
  editedAt: null,
  deletedAt: null,
  createdAt: '2026-12-09T02:00:00.000Z',
  updatedAt: '2026-12-09T02:00:00.000Z',
};

const sampleMember: ProjectMemberView = {
  userId: USER_ID,
  role: 'owner',
  displayName: 'Anh (JOY)',
  email: 'joy@example.com',
  onProject: true,
};

const sampleTask: ProjectTaskCard = {
  id: TASK_ID,
  title: 'Rà soát bản nháp',
  description: null,
  status: 'todo',
  assigneePositionId: null,
  due: null,
  checklist: [],
  tainted: false,
  checkedOut: false,
  commentCount: 0,
  createdAt: '2026-12-09T01:00:00.000Z',
  addedAt: '2026-12-09T01:00:00.000Z',
};

describe('Wave 15G Slice 2: Project Comms helpers & UI', () => {
  it('parses comms view param and builds deep links cleanly', () => {
    const filter: CommsThreadStatusFilter = 'open';
    expect(filter).toBe('open');
    expect(parseProjectViewParam('comms')).toBe('comms');
    expect(COMMS_QUICK_REACTIONS).toContain('👍');
    expect(buildProjectCommsHref('acme', PROJECT_ID)).toBe(`/o/acme/projects/${PROJECT_ID}?view=comms`);
    expect(buildProjectCommsHref('acme', PROJECT_ID, { channelId: CHANNEL_ID, threadId: THREAD_ID })).toBe(
      `/o/acme/projects/${PROJECT_ID}?view=comms&channelId=${CHANNEL_ID}&threadId=${THREAD_ID}`,
    );
    expect(
      buildProjectCommsHref('acme', PROJECT_ID, {
        channelId: CHANNEL_ID,
        threadId: THREAD_ID,
        messageId: MESSAGE_ID,
      }),
    ).toBe(
      `/o/acme/projects/${PROJECT_ID}?view=comms&channelId=${CHANNEL_ID}&threadId=${THREAD_ID}&messageId=${MESSAGE_ID}`,
    );
  });

  it('splits @mentions in linear time including names with spaces and parentheses', () => {
    const segments: CommsTextSegment[] = splitCommsMentions(
      'Chào @Anh (JOY) và @minh_le, gửi team@example.com hoặc @ không hợp lệ.',
      ['Anh (JOY)'],
    );
    expect(segments).toEqual([
      { text: 'Chào ', isMention: false },
      { text: '@Anh (JOY)', isMention: true },
      { text: ' và ', isMention: false },
      { text: '@minh_le', isMention: true },
      { text: ', gửi team@example.com hoặc @ không hợp lệ.', isMention: false },
    ]);
  });

  it('renders 3-pane ProjectCommsWorkspace with channels, threads, messages, reactions, and 1-click task button', () => {
    queryClientState.current.clear();
    queryClientState.current.setQueryData(
      ['projects', 'comms', 'channels', 'list', { projectId: PROJECT_ID }],
      { projectId: PROJECT_ID, channels: [sampleChannel], unreadTotal: 1 },
    );
    queryClientState.current.setQueryData(
      ['projects', 'comms', 'threads', 'list', { projectId: PROJECT_ID, channelId: CHANNEL_ID, status: 'open', limit: 100 }],
      { projectId: PROJECT_ID, threads: [sampleThread] },
    );
    queryClientState.current.setQueryData(
      ['projects', 'comms', 'threads', 'get', { projectId: PROJECT_ID, threadId: THREAD_ID, limit: 200 }],
      { thread: sampleThread, messages: [sampleMessage], readCursor: { lastReadAt: null, muted: false } },
    );

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectCommsWorkspace
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Dự án mẫu"
          projectArchived={false}
          canWrite={true}
          isOrgAdmin={true}
          currentUserId={USER_ID}
          members={[sampleMember]}
          tasks={[sampleTask]}
          initialChannelId={CHANNEL_ID}
          initialThreadId={THREAD_ID}
        />,
      ),
    );
    expect(html).toContain('Thảo luận chung');
    expect(html).toContain('Chốt tiến độ bàn giao tuần này');
    expect(html).toContain('Biến thành việc');
    expect(html).toContain(`data-comms-message-id="${MESSAGE_ID}"`);
    expect(html).toContain('@Anh (JOY)');
  });

  it('renders cross-project ProjectCommsInboxPanel and ProjectTaskLinkedThreadsSection', () => {
    queryClientState.current.clear();
    const inboxItem: ProjectCommsInboxItem = {
      threadId: THREAD_ID,
      projectId: PROJECT_ID,
      projectName: 'Dự án mẫu',
      channelId: CHANNEL_ID,
      channelSlug: 'general',
      channelName: 'Thảo luận chung',
      title: sampleThread.title,
      status: 'open',
      pinned: true,
      lastMessageAt: sampleThread.lastMessageAt,
      messageCount: 1,
      unreadCount: 1,
      mentioned: true,
      muted: false,
    };
    queryClientState.current.setQueryData(
      ['projects', 'comms', 'inbox', 'list', { filter: 'unread', limit: 50 }],
      { items: [inboxItem], unreadTotal: 1 },
    );
    queryClientState.current.setQueryData(
      ['projects', 'comms', 'threads', 'list', { projectId: PROJECT_ID, status: 'all', limit: 100 }],
      { projectId: PROJECT_ID, threads: [sampleThread] },
    );

    const inboxHtml = renderToStaticMarkup(wrap('vi', <ProjectCommsInboxPanel orgSlug="demo-org" />));
    expect(inboxHtml).toContain('Chốt tiến độ bàn giao tuần này');
    expect(inboxHtml).toContain('Dự án mẫu');

    const linkedHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectTaskLinkedThreadsSection slug="demo-org" projectId={PROJECT_ID} taskId={TASK_ID} />,
      ),
    );
    expect(linkedHtml).toContain('Chốt tiến độ bàn giao tuần này');
  });

  it('preserves per-thread reply drafts across thread switches and clears only the submitted thread (#7769)', () => {
    const threadA = '00000000-0000-4000-8000-000000000101';
    const threadB = '00000000-0000-4000-8000-000000000102';
    let drafts = setCommsReplyDraft({}, threadA, () => ({ body: 'Draft A', mentions: [USER_ID] }));
    drafts = setCommsReplyDraft(drafts, threadB, () => ({ body: 'Draft B', mentions: [] }));

    expect(getCommsReplyDraft(drafts, threadA)).toEqual({ body: 'Draft A', mentions: [USER_ID] });
    expect(getCommsReplyDraft(drafts, threadB)).toEqual({ body: 'Draft B', mentions: [] });
    expect(getCommsReplyDraft(drafts, null)).toEqual({ body: '', mentions: [] });

    // Clearing thread A after send leaves thread B's draft intact
    const afterSendA = clearCommsReplyDraft(drafts, threadA);
    expect(getCommsReplyDraft(afterSendA, threadA)).toEqual({ body: '', mentions: [] });
    expect(getCommsReplyDraft(afterSendA, threadB)).toEqual({ body: 'Draft B', mentions: [] });

    // Emptying a draft removes the key cleanly
    const emptiedB = setCommsReplyDraft(afterSendA, threadB, () => ({ body: '', mentions: [] }));
    expect(emptiedB).toEqual({});
  });

  it('deduplicates linked threads against origin messages and renders exact origin message backlink cards (#8656)', () => {
    const secondThreadId = '00000000-0000-4000-8000-000000000023';
    const secondThread: ProjectCommsThreadItem = {
      ...sampleThread,
      id: secondThreadId,
      title: 'Trao đổi bổ sung ngoài tin nhắn gốc',
      linkedTaskId: TASK_ID,
    };
    const originMsg: ProjectCommsOriginMessageItem = {
      messageId: MESSAGE_ID,
      threadId: THREAD_ID,
      threadTitle: sampleThread.title,
      channelId: CHANNEL_ID,
      channelSlug: 'general',
      channelName: 'Thảo luận chung',
      authorUserId: USER_ID,
      authorName: 'Anh (JOY)',
      bodyPreview: 'Chào @Anh (JOY), nhờ kiểm tra lại bản nháp trước thứ 6 nhé.',
      createdAt: '2026-12-09T02:00:00.000Z',
    };

    const deduped = filterDeduplicatedLinkedThreads([sampleThread, secondThread], TASK_ID, [originMsg]);
    expect(deduped.map((th) => th.id)).toEqual([secondThreadId]);

    queryClientState.current.clear();
    queryClientState.current.setQueryData(
      ['projects', 'comms', 'messages', 'originForTask', { projectId: PROJECT_ID, taskId: TASK_ID }],
      { messages: [originMsg] },
    );
    queryClientState.current.setQueryData(
      ['projects', 'comms', 'threads', 'list', { projectId: PROJECT_ID, status: 'all', limit: 100 }],
      { projectId: PROJECT_ID, threads: [sampleThread, secondThread] },
    );

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectTaskLinkedThreadsSection slug="demo-org" projectId={PROJECT_ID} taskId={TASK_ID} />,
      ),
    );
    expect(html).toContain('data-testid="task-origin-comms-messages"');
    expect(html).toContain('Nguồn tin nhắn thảo luận');
    expect(html).toContain(`data-testid="task-origin-message-${MESSAGE_ID}"`);
    expect(html).toContain(`messageId=${MESSAGE_ID}`);
    expect(html).toContain('#general');
    expect(html).toContain('Anh (JOY)');
    // Thread 1 is deduplicated from generic linked threads while Thread 2 remains shown
    expect(html).not.toContain(`data-testid="task-linked-thread-${THREAD_ID}"`);
    expect(html).toContain(`data-testid="task-linked-thread-${secondThreadId}"`);
  });

  it('shows linked task key badge on converted messages (#8656)', () => {
    const taskWithKey: ProjectTaskCard = { ...sampleTask, taskKey: 'PRJ-12' };
    const convertedMsg: ProjectCommsMessageItem = { ...sampleMessage, linkedTaskId: TASK_ID };

    queryClientState.current.clear();
    queryClientState.current.setQueryData(
      ['projects', 'comms', 'channels', 'list', { projectId: PROJECT_ID }],
      { projectId: PROJECT_ID, channels: [sampleChannel], unreadTotal: 0 },
    );
    queryClientState.current.setQueryData(
      ['projects', 'comms', 'threads', 'list', { projectId: PROJECT_ID, channelId: CHANNEL_ID, status: 'open', limit: 100 }],
      { projectId: PROJECT_ID, threads: [sampleThread] },
    );
    queryClientState.current.setQueryData(
      ['projects', 'comms', 'threads', 'get', { projectId: PROJECT_ID, threadId: THREAD_ID, limit: 200 }],
      { thread: sampleThread, messages: [convertedMsg], readCursor: { lastReadAt: null, muted: false } },
    );

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectCommsWorkspace
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Dự án mẫu"
          projectArchived={false}
          canWrite={true}
          isOrgAdmin={true}
          currentUserId={USER_ID}
          members={[sampleMember]}
          tasks={[taskWithKey]}
          initialChannelId={CHANNEL_ID}
          initialThreadId={THREAD_ID}
          onOpenTask={() => undefined}
        />,
      ),
    );
    expect(html).toContain(`data-testid="comms-message-linked-task-${MESSAGE_ID}"`);
    expect(html).toContain('PRJ-12');
    expect(html).toContain('Rà soát bản nháp');
  });
});
