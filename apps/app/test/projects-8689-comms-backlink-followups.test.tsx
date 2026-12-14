// SPDX-License-Identifier: AGPL-3.0-only
// #8689 Comms backlink follow-ups: unit and mounted DOM regression tests for:
// 1) Board-filter fallback on linked task chips (renders standalone /o/$slug/tasks/$id Link when absent from taskById).
// 2) Convert-to-task toast "Open task" action falls back to standalone task route when excluded from taskById.
// 3) Windowed >200-old message bar ("Back to latest") and dismissible unavailable target message notice (VI & EN).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ProjectCommsChannelItem,
  ProjectCommsMessageItem,
  ProjectCommsThreadGetResult,
  ProjectCommsThreadItem,
  ProjectMemberView,
  ProjectTaskCard,
} from '@ludy/kernel-contract';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { currentToasts, dismissToast, runToastAction } from '../src/lib/toast.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  navigateCalls: [] as Array<Record<string, unknown>>,
  convertTaskId: '00000000-0000-4000-8000-000000000099',
  threadResponsesByAround: new Map<string, ProjectCommsThreadGetResult>(),
  threadGetCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['projects', 'notes'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const route = path.join('.');
            const input = (args?.input ?? {}) as Record<string, unknown>;
            return {
              queryKey: args && 'input' in args ? [...path, args.input] : path,
              queryFn: async () => {
                if (route === 'projects.comms.threads.get') {
                  testState.threadGetCalls.push(input);
                  const key = typeof input.aroundMessageId === 'string' ? input.aroundMessageId : '__latest__';
                  const res = testState.threadResponsesByAround.get(key);
                  if (res) return res;
                }
                if (route === 'projects.comms.channels.list') return { projectId: input.projectId, channels: [], unreadTotal: 0 };
                if (route === 'projects.comms.threads.list') return { projectId: input.projectId, threads: [] };
                if (route === 'projects.comms.scheduled.list') return { items: [] };
                if (route === 'projects.comms.bookmarks.list') return { items: [] };
                return {};
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => {
            const route = path.join('.');
            return {
              ...opts,
              mutationFn: async (variables: Record<string, unknown>) => {
                if (route === 'projects.comms.messages.convertToTask') {
                  return {
                    taskId: testState.convertTaskId,
                    projectTaskId: '00000000-0000-4000-8000-000000000098',
                    message: {
                      id: String(variables.messageId),
                      projectId: String(variables.projectId),
                      threadId: String(variables.threadId),
                      authorUserId: '00000000-0000-4000-8000-000000000055',
                      body: 'Chuyển tin nhắn này thành công việc',
                      mentions: [],
                      linkedTaskId: testState.convertTaskId,
                      reactions: {},
                      editedAt: null,
                      deletedAt: null,
                      createdAt: '2026-12-09T02:00:00.000Z',
                      updatedAt: '2026-12-09T02:00:00.000Z',
                    },
                    thread: {
                      id: String(variables.threadId),
                      projectId: String(variables.projectId),
                      channelId: '00000000-0000-4000-8000-000000000011',
                      channelSlug: 'chung',
                      channelName: 'Thảo luận chung',
                      title: 'Chốt tiến độ',
                      status: 'open',
                      pinned: false,
                      linkedTaskId: testState.convertTaskId,
                      createdBy: '00000000-0000-4000-8000-000000000055',
                      lastMessageAt: '2026-12-09T02:00:00.000Z',
                      messageCount: 1,
                      unreadCount: 0,
                      muted: false,
                      archivedAt: null,
                      createdAt: '2026-12-09T01:30:00.000Z',
                      updatedAt: '2026-12-09T02:00:00.000Z',
                    },
                  };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') {
          return (args?: { input?: unknown }) => (args && 'input' in args ? [...path, args.input] : path);
        }
        return makeApi([...path, prop]);
      },
    });

  const apiRoot = makeApi([]);
  return {
    clientForOrg: () => apiRoot,
    orpc: apiRoot,
    queryClient: testState.queryClient,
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
    useNavigate: () => (opts: Record<string, unknown>) => {
      testState.navigateCalls.push(opts);
      return Promise.resolve();
    },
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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectCommsWorkspace } = await import('../src/components/projects/project-comms-workspace.tsx');

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const CHANNEL_ID = '00000000-0000-4000-8000-000000000011';
const THREAD_ID = '00000000-0000-4000-8000-000000000022';
const OLD_MESSAGE_ID = '00000000-0000-4000-8000-000000000031';
const LATEST_MESSAGE_ID = '00000000-0000-4000-8000-000000000033';
const MISSING_MESSAGE_ID = '00000000-0000-4000-8000-000000000039';
const VISIBLE_TASK_ID = '00000000-0000-4000-8000-000000000044';
const FILTERED_TASK_ID = '00000000-0000-4000-8000-000000000045';
const USER_ID = '00000000-0000-4000-8000-000000000055';

const sampleChannel: ProjectCommsChannelItem = {
  id: CHANNEL_ID,
  projectId: PROJECT_ID,
  slug: 'chung',
  name: 'Thảo luận chung',
  description: 'Kênh mặc định',
  isDefault: true,
  archivedAt: null,
  createdBy: USER_ID,
  threadCount: 1,
  unreadCount: 0,
  createdAt: '2026-12-09T01:00:00.000Z',
  updatedAt: '2026-12-09T01:00:00.000Z',
};

const sampleThread: ProjectCommsThreadItem = {
  id: THREAD_ID,
  projectId: PROJECT_ID,
  channelId: CHANNEL_ID,
  channelSlug: 'chung',
  channelName: 'Thảo luận chung',
  title: 'Chốt tiến độ giao hàng',
  status: 'open',
  pinned: false,
  linkedTaskId: FILTERED_TASK_ID,
  createdBy: USER_ID,
  lastMessageAt: '2026-12-09T02:00:00.000Z',
  messageCount: 215,
  unreadCount: 0,
  muted: false,
  archivedAt: null,
  createdAt: '2026-12-09T01:00:00.000Z',
  updatedAt: '2026-12-09T02:00:00.000Z',
};

const sampleMember: ProjectMemberView = {
  userId: USER_ID,
  role: 'owner',
  displayName: 'Anh (JOY)',
  email: 'joy@example.com',
  onProject: true,
};

const visibleTask: ProjectTaskCard = {
  id: VISIBLE_TASK_ID,
  taskKey: 'PRJ-10',
  title: 'Việc đang hiện trên bảng',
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

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={testState.queryClient}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

function seedBaseQueries() {
  testState.queryClient.setQueryData(
    ['projects', 'comms', 'channels', 'list', { projectId: PROJECT_ID }],
    { projectId: PROJECT_ID, channels: [sampleChannel], unreadTotal: 0 },
  );
  testState.queryClient.setQueryData(
    ['projects', 'comms', 'threads', 'list', { projectId: PROJECT_ID, channelId: CHANNEL_ID, status: 'open', limit: 100 }],
    { projectId: PROJECT_ID, threads: [sampleThread] },
  );
  testState.queryClient.setQueryData(
    ['projects', 'comms', 'scheduled', 'list', { projectId: PROJECT_ID, limit: 50 }],
    { items: [] },
  );
  testState.queryClient.setQueryData(
    ['projects', 'comms', 'bookmarks', 'list', { projectId: PROJECT_ID, limit: 100 }],
    { items: [] },
  );
}

describe('#8689 ProjectCommsWorkspace window read & board-filter task fallback', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.navigateCalls = [];
    testState.threadGetCalls = [];
    testState.threadResponsesByAround.clear();
    for (const item of currentToasts()) {
      dismissToast(item.id);
    }
  });

  afterEach(async () => {
    for (const item of currentToasts()) {
      dismissToast(item.id);
    }
    await domHarness.teardownScopedDom();
  });

  it('renders button for linked task present in taskById and standalone Link when excluded by board filters', () => {
    seedBaseQueries();
    const visibleMsg: ProjectCommsMessageItem = {
      id: OLD_MESSAGE_ID,
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      authorUserId: USER_ID,
      body: 'Tin nhắn gắn việc đang hiển thị',
      mentions: [],
      linkedTaskId: VISIBLE_TASK_ID,
      reactions: {},
      editedAt: null,
      deletedAt: null,
      createdAt: '2026-12-09T01:10:00.000Z',
      updatedAt: '2026-12-09T01:10:00.000Z',
    };
    const filteredMsg: ProjectCommsMessageItem = {
      id: LATEST_MESSAGE_ID,
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      authorUserId: USER_ID,
      body: 'Tin nhắn gắn việc bị ẩn bởi bộ lọc bảng',
      mentions: [],
      linkedTaskId: FILTERED_TASK_ID,
      reactions: {},
      editedAt: null,
      deletedAt: null,
      createdAt: '2026-12-09T02:00:00.000Z',
      updatedAt: '2026-12-09T02:00:00.000Z',
    };
    testState.queryClient.setQueryData(
      ['projects', 'comms', 'threads', 'get', { projectId: PROJECT_ID, threadId: THREAD_ID, limit: 200 }],
      {
        thread: sampleThread,
        messages: [visibleMsg, filteredMsg],
        readCursor: { lastReadAt: null, muted: false },
        windowedAroundMessageId: null,
        targetMessageMissing: false,
      } satisfies ProjectCommsThreadGetResult,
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
          tasks={[visibleTask]}
          initialChannelId={CHANNEL_ID}
          initialThreadId={THREAD_ID}
          onOpenTask={() => undefined}
        />,
      ),
    );

    // Task present in taskById stays an in-place <button>
    expect(html).toContain(`<button type="button" data-testid="comms-message-linked-task-${OLD_MESSAGE_ID}"`);
    expect(html).toContain('PRJ-10');

    // Task absent from taskById falls back to standalone <a href="/o/demo-org/tasks/...">
    expect(html).toContain(
      `<a href="/o/demo-org/tasks/${FILTERED_TASK_ID}" data-testid="comms-message-linked-task-${LATEST_MESSAGE_ID}"`,
    );
    expect(html).toContain(
      `<a href="/o/demo-org/tasks/${FILTERED_TASK_ID}" data-testid="comms-thread-linked-task"`,
    );
  });

  it('renders accessible windowed bar and missing-message notice in VI and EN', () => {
    seedBaseQueries();
    const oldMsg: ProjectCommsMessageItem = {
      id: OLD_MESSAGE_ID,
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      authorUserId: USER_ID,
      body: 'Tin nhắn cũ số 5',
      mentions: [],
      linkedTaskId: null,
      reactions: {},
      editedAt: null,
      deletedAt: null,
      createdAt: '2026-12-01T00:00:05.000Z',
      updatedAt: '2026-12-01T00:00:05.000Z',
    };

    testState.queryClient.setQueryData(
      [
        'projects',
        'comms',
        'threads',
        'get',
        { projectId: PROJECT_ID, threadId: THREAD_ID, limit: 200, aroundMessageId: OLD_MESSAGE_ID },
      ],
      {
        thread: sampleThread,
        messages: [oldMsg],
        readCursor: { lastReadAt: null, muted: false },
        windowedAroundMessageId: OLD_MESSAGE_ID,
        targetMessageMissing: false,
      } satisfies ProjectCommsThreadGetResult,
    );

    const windowedVi = renderToStaticMarkup(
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
          tasks={[visibleTask]}
          initialChannelId={CHANNEL_ID}
          initialThreadId={THREAD_ID}
          initialMessageId={OLD_MESSAGE_ID}
        />,
      ),
    );
    expect(windowedVi).toContain('data-testid="comms-windowed-banner"');
    expect(windowedVi).toContain('role="status"');
    expect(windowedVi).toContain('Về tin mới nhất');
    expect(windowedVi).toContain('data-testid="comms-window-back-to-latest"');
    expect(windowedVi).not.toContain('data-testid="comms-target-message-missing-banner"');

    const windowedEn = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectCommsWorkspace
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Demo Project"
          projectArchived={false}
          canWrite={true}
          isOrgAdmin={true}
          currentUserId={USER_ID}
          members={[sampleMember]}
          tasks={[visibleTask]}
          initialChannelId={CHANNEL_ID}
          initialThreadId={THREAD_ID}
          initialMessageId={OLD_MESSAGE_ID}
        />,
      ),
    );
    expect(windowedEn).toContain('Viewing older messages in this thread.');
    expect(windowedEn).toContain('Back to latest');

    testState.queryClient.setQueryData(
      [
        'projects',
        'comms',
        'threads',
        'get',
        { projectId: PROJECT_ID, threadId: THREAD_ID, limit: 200, aroundMessageId: MISSING_MESSAGE_ID },
      ],
      {
        thread: sampleThread,
        messages: [oldMsg],
        readCursor: { lastReadAt: null, muted: false },
        windowedAroundMessageId: null,
        targetMessageMissing: true,
      } satisfies ProjectCommsThreadGetResult,
    );

    const missingVi = renderToStaticMarkup(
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
          tasks={[visibleTask]}
          initialChannelId={CHANNEL_ID}
          initialThreadId={THREAD_ID}
          initialMessageId={MISSING_MESSAGE_ID}
        />,
      ),
    );
    expect(missingVi).toContain('data-testid="comms-target-message-missing-banner"');
    expect(missingVi).toContain('role="status"');
    expect(missingVi).toContain('Tin nhắn được liên kết không còn khả dụng hoặc đã bị xóa.');
    expect(missingVi).toContain('data-testid="comms-target-message-missing-dismiss"');

    const missingEn = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectCommsWorkspace
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Demo Project"
          projectArchived={false}
          canWrite={true}
          isOrgAdmin={true}
          currentUserId={USER_ID}
          members={[sampleMember]}
          tasks={[visibleTask]}
          initialChannelId={CHANNEL_ID}
          initialThreadId={THREAD_ID}
          initialMessageId={MISSING_MESSAGE_ID}
        />,
      ),
    );
    expect(missingEn).toContain('The linked message is no longer available or was deleted.');
    expect(missingEn).toContain('Dismiss');
  });

  it('supports clicking Back to latest, dismissing missing notice, and toast fallback when converted task is filtered out', async () => {
    seedBaseQueries();
    const oldMsg: ProjectCommsMessageItem = {
      id: OLD_MESSAGE_ID,
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      authorUserId: USER_ID,
      body: 'Tin nhắn cũ cần biến thành việc',
      mentions: [],
      linkedTaskId: null,
      reactions: {},
      editedAt: null,
      deletedAt: null,
      createdAt: '2026-12-01T00:00:05.000Z',
      updatedAt: '2026-12-01T00:00:05.000Z',
    };
    const latestMsg: ProjectCommsMessageItem = {
      id: LATEST_MESSAGE_ID,
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      authorUserId: USER_ID,
      body: 'Tin nhắn mới nhất #215',
      mentions: [],
      linkedTaskId: null,
      reactions: {},
      editedAt: null,
      deletedAt: null,
      createdAt: '2026-12-09T02:00:00.000Z',
      updatedAt: '2026-12-09T02:00:00.000Z',
    };

    const windowedRes: ProjectCommsThreadGetResult = {
      thread: sampleThread,
      messages: [oldMsg],
      readCursor: { lastReadAt: null, muted: false },
      windowedAroundMessageId: OLD_MESSAGE_ID,
      targetMessageMissing: false,
    };
    const latestRes: ProjectCommsThreadGetResult = {
      thread: sampleThread,
      messages: [latestMsg],
      readCursor: { lastReadAt: null, muted: false },
      windowedAroundMessageId: null,
      targetMessageMissing: false,
    };

    testState.threadResponsesByAround.set(OLD_MESSAGE_ID, windowedRes);
    testState.threadResponsesByAround.set('__latest__', latestRes);

    testState.queryClient.setQueryData(
      [
        'projects',
        'comms',
        'threads',
        'get',
        { projectId: PROJECT_ID, threadId: THREAD_ID, limit: 200, aroundMessageId: OLD_MESSAGE_ID },
      ],
      windowedRes,
    );
    testState.queryClient.setQueryData(
      ['projects', 'comms', 'threads', 'get', { projectId: PROJECT_ID, threadId: THREAD_ID, limit: 200 }],
      latestRes,
    );

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const selectionCalls: Array<{ channelId: string | null; threadId: string | null; messageId?: string | null | undefined }> = [];
    const openTaskCalls: string[] = [];

    await act(async () => {
      root.render(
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
            tasks={[]}
            initialChannelId={CHANNEL_ID}
            initialThreadId={THREAD_ID}
            initialMessageId={OLD_MESSAGE_ID}
            onSelectionChange={(sel) => selectionCalls.push(sel)}
            onOpenTask={(taskId) => openTaskCalls.push(taskId)}
          />,
        ),
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    // 1. Windowed bar is visible and Back to latest switches cleanly back to latest-200 view
    const backToLatestBtn = container.querySelector('[data-testid="comms-window-back-to-latest"]');
    expect(backToLatestBtn).not.toBeNull();

    await act(async () => {
      backToLatestBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(selectionCalls).toContainEqual({
      channelId: CHANNEL_ID,
      threadId: THREAD_ID,
      messageId: null,
    });
    expect(container.querySelector('[data-testid="comms-windowed-banner"]')).toBeNull();
    expect(container.querySelector(`[data-testid="comms-message-${LATEST_MESSAGE_ID}"]`)).not.toBeNull();

    // 2. Converting a message when board filters exclude the newly created task:
    //    toast "Mở việc" action falls back to standalone /o/$slug/tasks/$id navigation instead of dead onOpenTask.
    const convertBtn = container.querySelector(`[data-testid="comms-convert-task-${LATEST_MESSAGE_ID}"]`);
    expect(convertBtn).not.toBeNull();

    await act(async () => {
      convertBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    const activeToast = currentToasts().find((item) => item.action?.label === 'Mở việc');
    expect(activeToast).toBeDefined();
    runToastAction(activeToast!.id);

    expect(openTaskCalls).toEqual([]);
    expect(testState.navigateCalls).toContainEqual({
      to: '/o/$slug/tasks/$id',
      params: { slug: 'demo-org', id: testState.convertTaskId },
    });

    // 3. Re-rendering with a missing target message shows the banner, and clicking Dismiss hides it cleanly.
    const missingRes: ProjectCommsThreadGetResult = {
      thread: sampleThread,
      messages: [latestMsg],
      readCursor: { lastReadAt: null, muted: false },
      windowedAroundMessageId: null,
      targetMessageMissing: true,
    };
    testState.threadResponsesByAround.set(MISSING_MESSAGE_ID, missingRes);
    testState.queryClient.setQueryData(
      [
        'projects',
        'comms',
        'threads',
        'get',
        { projectId: PROJECT_ID, threadId: THREAD_ID, limit: 200, aroundMessageId: MISSING_MESSAGE_ID },
      ],
      missingRes,
    );

    await act(async () => {
      root.render(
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
            tasks={[]}
            initialChannelId={CHANNEL_ID}
            initialThreadId={THREAD_ID}
            initialMessageId={MISSING_MESSAGE_ID}
            onSelectionChange={(sel) => selectionCalls.push(sel)}
            onOpenTask={(taskId) => openTaskCalls.push(taskId)}
          />,
        ),
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector('[data-testid="comms-target-message-missing-banner"]')).not.toBeNull();
    const dismissBtn = container.querySelector('[data-testid="comms-target-message-missing-dismiss"]');
    expect(dismissBtn).not.toBeNull();

    await act(async () => {
      dismissBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector('[data-testid="comms-target-message-missing-banner"]')).toBeNull();
  });
});
