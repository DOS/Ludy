// SPDX-License-Identifier: AGPL-3.0-only
// Wave 20 Slice 4 (#9021, Refs #9017): Unit & mounted DOM tests for decluttered Project Comms & Inbox:
//   - Viewport-locked 3-pane shell, independent pane scrolling, slim composer scheduled popover, Check-ins Blocker Summary slot
//   - Pane 2 status <select> + Unread/Saved tabs, single unread dot, 1-line snippet, relative time, channel hover ... menu
//   - Desktop (>= lg) auto-selection of first open thread, mobile (< lg) drilldown preserved, calm non-dashed empty state
//   - Calm thread header (Resolve visible, @Vy menu, ... menu for Pin/Mute), cardless messages with hover/focus actions
//   - Compact + composer (+ popover for Attach/Poll/Schedule + @ mention button, no static shortcut helper text)
//   - Lightweight Check-ins (unified summary strip, 2 selects + blocker toggle, cardless list)
//   - Flattened borderless Comms Inbox rows with 1-line snippet, relative time, and hover/focus Mark read
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ProjectCommsBookmarkItem,
  ProjectCommsChannelItem,
  ProjectCommsCheckinListItem,
  ProjectCommsInboxItem,
  ProjectCommsMessageItem,
  ProjectCommsScheduledItem,
  ProjectCommsThreadItem,
  ProjectMemberView,
  ProjectTaskCard,
} from '@ludy/kernel-contract';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  markReadCalls: [] as Array<Record<string, unknown>>,
  digestCalls: [] as Array<Record<string, unknown>>,
  decisionNoteCalls: [] as Array<Record<string, unknown>>,
  threadUpdateCalls: [] as Array<Record<string, unknown>>,
  isDesktopLg: true,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['projects', 'notes'] }),
}));

vi.mock('../src/lib/media.ts', () => ({
  SM_UP: '(min-width: 40rem)',
  SPLIT_UP: '(min-width: 84rem)',
  INBOX_SPLIT_UP: '(min-width: 80rem)',
  scrollBehavior: () => 'auto',
  useMediaQuery: (query: string) => (query === '(min-width: 64rem)' ? testState.isDesktopLg : false),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });

  const makeNode = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const queryKey = args && 'input' in args ? [...path, args.input] : path;
            return {
              queryKey,
              queryFn: () => Promise.resolve(testState.queryClient.getQueryData(queryKey) ?? {}),
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => {
            const route = path.join('.');
            return {
              ...opts,
              mutationFn: async (variables: Record<string, unknown>) => {
                if (route === 'projects.comms.threads.markRead') {
                  testState.markReadCalls.push(variables);
                  return { threadId: variables.threadId, lastReadAt: '2026-12-15T08:00:00.000Z', muted: false };
                }
                if (route === 'projects.comms.threads.digest') {
                  testState.digestCalls.push(variables);
                  return {
                    projectId: variables.projectId,
                    threadId: variables.threadId,
                    summary: 'Tóm tắt nhanh',
                    decisions: [],
                    openQuestions: [],
                    suggestedTasks: [],
                    source: 'deterministic',
                    fallbackReason: 'ai_off',
                    tainted: true,
                  };
                }
                if (route === 'projects.comms.threads.decisionNoteDraft') {
                  testState.decisionNoteCalls.push(variables);
                  return {
                    projectId: variables.projectId,
                    threadId: variables.threadId,
                    title: 'Quyết định',
                    bodyMarkdown: '## Quyết định',
                    tags: [],
                    tainted: true,
                    source: 'deterministic',
                    fallbackReason: 'ai_off',
                  };
                }
                if (route === 'projects.comms.threads.update') {
                  testState.threadUpdateCalls.push(variables);
                  return { thread: {} };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return (args?: { input?: unknown }) => (args && 'input' in args ? [...path, args.input] : path);
        return makeNode([...path, prop]);
      },
    });

  const api = makeNode([]);
  return {
    clientForOrg: () => api,
    orpc: api,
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

vi.mock('@ludy/ui/components/popover', async () => {
  const React = await import('react');
  const PopoverCtx = React.createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Popover: ({
      open: controlledOpen,
      defaultOpen = false,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      defaultOpen?: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) => {
      const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
      const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
      const setOpen = (next: boolean) => {
        setUncontrolledOpen(next);
        onOpenChange?.(next);
      };
      return React.createElement(PopoverCtx.Provider, { value: { open, setOpen } }, children);
    },
    PopoverTrigger: ({
      render,
      children,
      onClick,
      ...rest
    }: {
      render?: ReactElement<Record<string, unknown>>;
      children?: ReactNode;
      onClick?: (e: MouseEvent) => void;
    } & Record<string, unknown>) => {
      const { open, setOpen } = React.useContext(PopoverCtx);
      const handleClick = (e: MouseEvent) => {
        onClick?.(e);
        setOpen(!open);
      };
      if (render && React.isValidElement(render)) {
        return children !== undefined
          ? React.cloneElement(render, { ...rest, onClick: handleClick }, children)
          : React.cloneElement(render, { ...rest, onClick: handleClick });
      }
      return React.createElement('button', { type: 'button', ...rest, onClick: handleClick }, children);
    },
    PopoverContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const { open } = React.useContext(PopoverCtx);
      if (!open) return null;
      return React.createElement('div', { 'data-slot': 'popover-content', ...rest }, children);
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('div', rest, children),
  };
});

vi.mock('@ludy/ui/components/dropdown-menu', async () => {
  const React = await import('react');
  const MenuCtx = React.createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    DropdownMenu: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = React.useState(false);
      return React.createElement(MenuCtx.Provider, { value: { open, setOpen } }, children);
    },
    DropdownMenuTrigger: ({
      render,
      children,
      onClick,
      ...rest
    }: {
      render?: ReactElement<Record<string, unknown>>;
      children?: ReactNode;
      onClick?: (e: MouseEvent) => void;
    } & Record<string, unknown>) => {
      const { open, setOpen } = React.useContext(MenuCtx);
      const handleClick = (e: MouseEvent) => {
        onClick?.(e);
        setOpen(!open);
      };
      if (render && React.isValidElement(render)) {
        return children !== undefined
          ? React.cloneElement(render, { ...rest, onClick: handleClick }, children)
          : React.cloneElement(render, { ...rest, onClick: handleClick });
      }
      return React.createElement('button', { type: 'button', ...rest, onClick: handleClick }, children);
    },
    DropdownMenuContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const { open } = React.useContext(MenuCtx);
      if (!open) return null;
      return React.createElement('div', { role: 'menu', ...rest }, children);
    },
    DropdownMenuItem: ({
      children,
      onClick,
      ...rest
    }: {
      children?: ReactNode;
      onClick?: () => void;
    } & Record<string, unknown>) => {
      const { setOpen } = React.useContext(MenuCtx);
      return React.createElement(
        'button',
        {
          type: 'button',
          role: 'menuitem',
          ...rest,
          onClick: () => {
            onClick?.();
            setOpen(false);
          },
        },
        children,
      );
    },
    DropdownMenuLinkItem: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('a', rest, children),
    DropdownMenuRadioGroup: ({ children }: { children?: ReactNode }) => React.createElement('div', null, children),
    DropdownMenuRadioItem: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('button', { type: 'button', ...rest }, children),
    DropdownMenuSeparator: () => React.createElement('hr'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectCommsWorkspace, ProjectCommsInboxPanel } = await import(
  '../src/components/projects/project-comms-workspace.tsx'
);
const { ProjectCommsCheckinPanel } = await import('../src/components/projects/project-comms-checkin-panel.tsx');
const { ProjectCommsBlockerSummaryCard } = await import(
  '../src/components/projects/project-comms-blocker-summary-card.tsx'
);

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const CHANNEL_ID = '00000000-0000-4000-8000-000000000011';
const RESOLVED_THREAD_ID = '00000000-0000-4000-8000-000000000021';
const OPEN_THREAD_ID = '00000000-0000-4000-8000-000000000022';
const SECOND_UNREAD_THREAD_ID = '00000000-0000-4000-8000-000000000023';
const MESSAGE_ID = '00000000-0000-4000-8000-000000000031';
const SCHEDULED_ID = '00000000-0000-4000-8000-000000000041';
const CHECKIN_MSG_ID = '00000000-0000-4000-8000-000000000051';
const TASK_ID = '00000000-0000-4000-8000-000000000061';
const USER_ID = '00000000-0000-4000-8000-000000000101';

const channel: ProjectCommsChannelItem = {
  id: CHANNEL_ID,
  projectId: PROJECT_ID,
  slug: 'chung',
  name: 'Thảo luận chung',
  description: '',
  isDefault: true,
  archivedAt: null,
  threadCount: 2,
  unreadCount: 3,
  createdBy: USER_ID,
  createdAt: '2026-12-10T08:00:00.000Z',
  updatedAt: '2026-12-10T08:00:00.000Z',
};

const resolvedThread: ProjectCommsThreadItem = {
  id: RESOLVED_THREAD_ID,
  projectId: PROJECT_ID,
  channelId: CHANNEL_ID,
  channelSlug: 'chung',
  channelName: 'Thảo luận chung',
  title: 'Chủ đề đã chốt trước đó',
  status: 'resolved',
  pinned: false,
  linkedTaskId: null,
  createdBy: USER_ID,
  lastMessageAt: '2026-12-14T08:00:00.000Z',
  messageCount: 1,
  unreadCount: 0,
  muted: false,
  archivedAt: null,
  createdAt: '2026-12-10T08:00:00.000Z',
  updatedAt: '2026-12-14T08:00:00.000Z',
};

const openThread: ProjectCommsThreadItem = {
  id: OPEN_THREAD_ID,
  projectId: PROJECT_ID,
  channelId: CHANNEL_ID,
  channelSlug: 'chung',
  channelName: 'Thảo luận chung',
  title: 'Chốt tiến độ bàn giao Wave 20',
  status: 'open',
  pinned: true,
  linkedTaskId: TASK_ID,
  createdBy: USER_ID,
  lastMessageAt: '2026-12-15T07:30:00.000Z',
  messageCount: 2,
  unreadCount: 3,
  muted: false,
  archivedAt: null,
  createdAt: '2026-12-14T08:00:00.000Z',
  updatedAt: '2026-12-15T07:30:00.000Z',
};

const secondUnreadThread: ProjectCommsThreadItem = {
  id: SECOND_UNREAD_THREAD_ID,
  projectId: PROJECT_ID,
  channelId: CHANNEL_ID,
  channelSlug: 'chung',
  channelName: 'Thảo luận chung',
  title: 'Chủ đề chưa đọc thứ hai',
  status: 'open',
  pinned: false,
  linkedTaskId: null,
  createdBy: USER_ID,
  lastMessageAt: '2026-12-15T06:00:00.000Z',
  messageCount: 1,
  unreadCount: 2,
  muted: false,
  archivedAt: null,
  createdAt: '2026-12-14T07:00:00.000Z',
  updatedAt: '2026-12-15T06:00:00.000Z',
};

const message: ProjectCommsMessageItem = {
  id: MESSAGE_ID,
  projectId: PROJECT_ID,
  threadId: OPEN_THREAD_ID,
  authorUserId: USER_ID,
  body: 'Nhờ kiểm tra bản thiết kế mới trong hôm nay.',
  mentions: [],
  linkedTaskId: null,
  reactions: { '👍': [USER_ID] },
  editedAt: null,
  deletedAt: null,
  createdAt: '2026-12-15T07:30:00.000Z',
  updatedAt: '2026-12-15T07:30:00.000Z',
};

const scheduled: ProjectCommsScheduledItem = {
  id: SCHEDULED_ID,
  projectId: PROJECT_ID,
  projectName: 'Dự án A',
  channelId: CHANNEL_ID,
  channelName: 'Thảo luận chung',
  threadId: OPEN_THREAD_ID,
  threadTitle: openThread.title,
  authorUserId: USER_ID,
  body: 'Nhắc lại lúc 8h30 sáng mai',
  mentions: [],
  linkedTaskId: null,
  scheduledFor: '2026-12-16T01:30:00.000Z',
  createdAt: '2026-12-15T07:35:00.000Z',
  updatedAt: '2026-12-15T07:35:00.000Z',
};

const member: ProjectMemberView = {
  userId: USER_ID,
  role: 'owner',
  displayName: 'Minh Anh',
  email: 'minh@demo.test',
  onProject: true,
};

const task: ProjectTaskCard = {
  id: TASK_ID,
  taskKey: 'PRJ-20',
  title: 'Hoàn thiện Comms UI',
  description: null,
  status: 'todo',
  assigneePositionId: null,
  due: null,
  checklist: [],
  tainted: false,
  checkedOut: false,
  commentCount: 0,
  createdAt: '2026-12-10T08:00:00.000Z',
  addedAt: '2026-12-10T08:00:00.000Z',
};

function wrap(locale: 'vi' | 'en', node: ReactNode) {
  return (
    <QueryClientProvider client={testState.queryClient}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function seedWorkspaceQueries() {
  testState.queryClient.clear();
  testState.queryClient.setQueryData(['projects', 'comms', 'channels', 'list', { projectId: PROJECT_ID }], {
    projectId: PROJECT_ID,
    channels: [channel],
    unreadTotal: 3,
  });
  testState.queryClient.setQueryData(
    ['projects', 'comms', 'threads', 'list', { projectId: PROJECT_ID, status: 'open', limit: 100 }],
    { projectId: PROJECT_ID, threads: [resolvedThread, openThread, secondUnreadThread] },
  );
  testState.queryClient.setQueryData(
    ['projects', 'comms', 'threads', 'get', { projectId: PROJECT_ID, threadId: OPEN_THREAD_ID, limit: 200 }],
    {
      thread: openThread,
      messages: [message],
      readCursor: { lastReadAt: null, muted: false },
    },
  );
  testState.queryClient.setQueryData(['projects', 'comms', 'scheduled', 'list', { projectId: PROJECT_ID, limit: 50 }], {
    items: [scheduled],
  });
  testState.queryClient.setQueryData(['projects', 'comms', 'bookmarks', 'list', { projectId: PROJECT_ID, limit: 100 }], {
    items: [] as ProjectCommsBookmarkItem[],
  });
}

describe('Wave 20 Slice 4: Decluttered Project Comms & Inbox UX (#9021)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.markReadCalls = [];
    testState.digestCalls = [];
    testState.decisionNoteCalls = [];
    testState.threadUpdateCalls = [];
    testState.isDesktopLg = true;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('auto-selects first open thread on desktop (>= lg), keeps mobile (< lg) on list, and uses calm non-dashed empty state when 0 threads', async () => {
    seedWorkspaceQueries();
    const selections: Array<{ channelId: string | null; threadId: string | null }> = [];

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectCommsWorkspace
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectArchived={false}
            canWrite={true}
            isOrgAdmin={true}
            currentUserId={USER_ID}
            members={[member]}
            tasks={[task]}
            onSelectionChange={(sel) => selections.push({ channelId: sel.channelId, threadId: sel.threadId })}
          />,
        ),
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    // Desktop auto-selects OPEN_THREAD_ID (skipping RESOLVED_THREAD_ID), zero dashed Empty box
    expect(selections).toContainEqual({ channelId: null, threadId: OPEN_THREAD_ID });
    expect(container.querySelector('[data-testid="comms-thread-title"]')?.textContent).toBe(openThread.title);
    expect(container.querySelector('[data-testid="comms-detail-empty"]')).toBeNull();

    // Viewport-locked 3-pane classes and BlockerSummaryCard moved out of Discussions
    const shell = container.querySelector('[data-testid="comms-3pane-shell"]');
    expect(shell?.className).toContain('lg:h-[calc(100dvh-13rem)]');
    expect(shell?.className).toContain('min-h-[32rem]');
    expect(container.querySelector('[data-testid="comms-blocker-summary-card"]')).toBeNull();
    expect(container.querySelector('[data-testid="comms-scheduled-strip"]')).toBeNull();

    // Pane 2 status select + Unread/Saved tabs + single unread dot (no duplicate unread count badge) + 1-line snippet + hover channel menu
    expect(container.querySelector('[data-testid="comms-filter-status"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="comms-filter-unread"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="comms-filter-bookmarks"]')).not.toBeNull();
    expect(container.querySelector(`[data-testid="comms-thread-unread-dot-${OPEN_THREAD_ID}"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="comms-thread-unread-dot-${SECOND_UNREAD_THREAD_ID}"]`)).not.toBeNull();
    const threadSnippet = container.querySelector(`[data-testid="comms-thread-snippet-${OPEN_THREAD_ID}"]`);
    expect(threadSnippet?.textContent).toContain('Nhờ kiểm tra bản thiết kế mới trong hôm nay.');
    const channelMenu = container.querySelector(`[data-testid="comms-channel-menu-${CHANNEL_ID}"]`);
    expect(channelMenu?.className).toContain('md:opacity-0');
    expect(channelMenu?.className).toContain('md:group-hover:opacity-100');
    expect(channelMenu?.className).toContain('md:group-focus-within:opacity-100');

    // Calm thread header: Resolve visible, @Vy menu groups Digest & Decision Note, ... menu groups Pin & Mute
    expect(container.querySelector('[data-testid="comms-thread-toggle-status"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="comms-thread-digest-button"]')).toBeNull();
    expect(container.querySelector('[data-testid="comms-decision-note-button"]')).toBeNull();
    expect(container.querySelector('[data-testid="comms-thread-toggle-pin"]')).toBeNull();
    expect(container.querySelector('[data-testid="comms-thread-toggle-mute"]')).toBeNull();

    await act(async () => {
      container
        .querySelector('[data-testid="comms-vy-menu-trigger"]')!
        .dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="comms-thread-digest-button"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="comms-decision-note-button"]')).not.toBeNull();

    await act(async () => {
      container
        .querySelector('[data-testid="comms-thread-more-trigger"]')!
        .dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="comms-thread-toggle-pin"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="comms-thread-toggle-mute"]')).not.toBeNull();

    // Cardless message row + floating hover/focus action bar + compact + composer without shortcut helper text
    const msgEl = container.querySelector(`[data-testid="comms-message-${MESSAGE_ID}"]`);
    expect(msgEl?.className).toContain('hover:bg-muted/30');
    expect(msgEl?.className).not.toContain('bg-card');
    const actionBar = container.querySelector(`[data-testid="comms-message-actions-${MESSAGE_ID}"]`);
    expect(actionBar?.className).toContain('md:opacity-0');
    expect(actionBar?.className).toContain('md:group-hover:opacity-100');
    expect(actionBar?.className).toContain('md:group-focus-within:opacity-100');
    expect(container.textContent).not.toContain('Nhấn Ctrl/Cmd + Enter');

    await act(async () => {
      container
        .querySelector('[data-testid="comms-composer-plus-trigger"]')!
        .dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const plusPopover = container.querySelector('[data-testid="comms-composer-plus-popover"]');
    expect(plusPopover).not.toBeNull();
    expect(plusPopover!.querySelector('[role="group"]')).not.toBeNull();
    expect(plusPopover!.querySelector('[role="menu"]')).toBeNull();
    expect(container.querySelector('[data-testid="comms-reply-attach-button"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="comms-reply-poll-button"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="comms-schedule-toggle"]')).not.toBeNull();

    // Switch to Check-ins tab: BlockerSummaryCard lives in Check-ins headerSlot inside unified strip
    await act(async () => {
      container
        .querySelector('[data-testid="comms-tab-checkins"]')!
        .dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const vySlot = container.querySelector('[data-testid="comms-checkins-vy-slot"]');
    expect(vySlot).not.toBeNull();
    expect(vySlot!.querySelector('[data-testid="comms-blocker-summary-card"]')).not.toBeNull();

    // Mobile (< lg) does NOT auto-select thread, and 0 threads uses calm non-dashed empty state
    testState.isDesktopLg = false;
    testState.queryClient.setQueryData(
      ['projects', 'comms', 'threads', 'list', { projectId: PROJECT_ID, status: 'open', limit: 100 }],
      { projectId: PROJECT_ID, threads: [] },
    );
    const mobileHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectCommsWorkspace
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Dự án A"
          projectArchived={false}
          canWrite={true}
          isOrgAdmin={true}
          currentUserId={USER_ID}
          members={[member]}
          tasks={[]}
        />,
      ),
    );
    expect(mobileHtml).toContain('data-testid="comms-detail-empty"');
    expect(mobileHtml).not.toContain('data-testid="comms-thread-title"');
  });

  it('renders flattened Comms Inbox rows with 1-line snippet and hover/focus Mark read mutation', async () => {
    const inboxItem: ProjectCommsInboxItem = {
      threadId: OPEN_THREAD_ID,
      projectId: PROJECT_ID,
      projectName: 'Dự án A',
      channelId: CHANNEL_ID,
      channelSlug: 'chung',
      channelName: 'Thảo luận chung',
      title: openThread.title,
      status: 'open',
      pinned: true,
      lastMessageAt: openThread.lastMessageAt,
      messageCount: 2,
      unreadCount: 3,
      mentioned: true,
      muted: false,
    };
    testState.queryClient.setQueryData(['projects', 'comms', 'inbox', 'list', { filter: 'unread', limit: 50 }], {
      items: [inboxItem],
      unreadTotal: 3,
    });

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrap('vi', <ProjectCommsInboxPanel orgSlug="demo-org" />));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    const inboxList = container.querySelector('[data-testid="comms-inbox-list"]');
    expect(inboxList?.className).toContain('divide-y');
    expect(container.querySelector('[data-slot="card"]')).toBeNull();
    expect(container.querySelector(`[data-testid="comms-inbox-snippet-${OPEN_THREAD_ID}"]`)?.textContent).toContain(
      'Dự án A · #Thảo luận chung',
    );

    const markReadBtn = container.querySelector(`[data-testid="comms-inbox-mark-read-${OPEN_THREAD_ID}"]`);
    expect(markReadBtn).not.toBeNull();
    expect(markReadBtn?.className).toContain('md:opacity-0');
    expect(markReadBtn?.className).toContain('md:group-hover:opacity-100');
    expect(markReadBtn?.className).toContain('md:group-focus-within:opacity-100');

    await act(async () => {
      markReadBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    expect(testState.markReadCalls).toHaveLength(1);
    expect(testState.markReadCalls[0]).toMatchObject({ projectId: PROJECT_ID, threadId: OPEN_THREAD_ID });
  });

  it('renders lightweight Check-ins unified strip, 2 selects + blocker toggle, and flat divider rows', () => {
    const checkinItem: ProjectCommsCheckinListItem = {
      messageId: CHECKIN_MSG_ID,
      threadId: OPEN_THREAD_ID,
      threadTitle: 'Check-in tuần 50',
      channelId: CHANNEL_ID,
      channelSlug: 'chung',
      authorUserId: USER_ID,
      authorName: 'Minh Anh',
      checkin: {
        cadence: 'weekly',
        periodKey: '2026-W50',
        mood: 'blocked',
        doneText: 'Xong API',
        nextText: 'Test giao diện',
        blockerText: 'Chờ review',
      },
      linkedTaskId: null,
      createdAt: '2026-12-15T07:00:00.000Z',
    };
    testState.queryClient.setQueryData(
      ['projects', 'comms', 'checkins', 'list', { projectId: PROJECT_ID, sinceDays: 30, limit: 50 }],
      { items: [checkinItem], summary: { total: 1, onTrackCount: 0, needHelpCount: 0, blockedCount: 1 } },
    );

    const html = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectCommsCheckinPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          selectedChannelId={null}
          canWrite={true}
          tasks={[]}
          headerSlot={
            <ProjectCommsBlockerSummaryCard
              slug="demo-org"
              projectId={PROJECT_ID}
              channelId={null}
              canWrite={true}
              tasks={[]}
            />
          }
          onOpenCompose={() => undefined}
          onJumpToMessage={() => undefined}
        />,
      ),
    );

    expect(html).toContain('data-testid="comms-checkins-summary-strip"');
    expect(html).toContain('data-testid="comms-checkins-vy-slot"');
    expect(html).toContain('data-testid="comms-blocker-summary-card"');
    expect(html).toContain('data-testid="comms-checkins-filter-cadence"');
    expect(html).toContain('data-testid="comms-checkins-filter-mood"');
    expect(html).toContain('data-testid="comms-checkins-filter-blockers"');
    expect(html).not.toContain('data-slot="card"');
  });

  it('maintains VI/EN parity for Wave 20 Comms keys without em dashes or assistant wording', () => {
    for (const locale of ['vi', 'en'] as const) {
      const comms = catalog(locale).projects.comms;
      const serialized = JSON.stringify(comms);
      expect(serialized).not.toMatch(/[\u2013\u2014]/);
      expect(serialized.toLowerCase()).not.toMatch(/assistant|trợ lý/);
      expect(comms.vyMenuLabel).toContain('Vy');
      expect(comms.inboxMarkRead.trim().length).toBeGreaterThan(0);
    }
  });
});
