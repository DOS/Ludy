// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17D Slice 1 (Refs #8340): UI and helper unit tests for Comms Vietnamese FTS search bar,
// Cmd+K palette comms group integration, local-timezone schedule presets, and scheduled queue strip.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ProjectCommsChannelItem,
  ProjectCommsMessageItem,
  ProjectCommsScheduledItem,
  ProjectCommsThreadItem,
  ProjectMemberView,
} from '@ludy/kernel-contract';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { PALETTE_GROUPS, withFound, type PaletteEntry } from '../src/lib/palette.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const authState = vi.hoisted(() => ({ modules: ['projects', 'notes'] as string[] }));
vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: authState.modules }),
}));

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const queryKey = args && 'input' in args ? [...path, args.input] : path;
            return {
              queryKey,
              queryFn: () => {
                const cached = queryClientState.current.getQueryData(queryKey);
                return cached !== undefined
                  ? Promise.resolve(cached)
                  : Promise.reject(new Error('not fetched in unit test'));
              },
            };
          };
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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  ProjectCommsInboxPanel,
  ProjectCommsWorkspace,
  buildLocalDateTimeInputValue,
  computeNextMondayMorningAt830,
  computeTomorrowMorningAt830,
  isValidFutureScheduleIso,
  parseLocalDateTimeInputValue,
} = await import('../src/components/projects/project-comms-workspace.tsx');
const { CommandPalettePanel } = await import('../src/components/command-palette.tsx');

const domHarness = createScopedDomHarness();
afterEach(async () => {
  await domHarness.teardownScopedDom();
});

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const CHANNEL_ID = '00000000-0000-4000-8000-000000000010';
const THREAD_ID = '00000000-0000-4000-8000-000000000020';
const MESSAGE_ID = '00000000-0000-4000-8000-000000000030';
const SCHEDULED_ID = '00000000-0000-4000-8000-000000000040';
const USER_ID = '00000000-0000-4000-8000-000000000101';

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClientState.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('projects wave 17D slice 1 comms search & schedule UI (Refs #8340)', () => {
  it('computes local-timezone schedule presets and validates future bounds without UTC shifts', () => {
    const wednesdayEvening = new Date(2026, 11, 16, 21, 15, 0, 0); // Wed Dec 16, 2026 21:15 local
    const tomorrow = computeTomorrowMorningAt830(wednesdayEvening);
    expect(buildLocalDateTimeInputValue(tomorrow)).toBe('2026-12-17T08:30');

    const nextMonday = computeNextMondayMorningAt830(wednesdayEvening);
    expect(buildLocalDateTimeInputValue(nextMonday)).toBe('2026-12-21T08:30');

    // Monday before 08:30 stays on that same Monday 08:30; Monday after 08:30 advances 7 days
    const mondayEarly = new Date(2026, 11, 21, 7, 45, 0, 0);
    expect(buildLocalDateTimeInputValue(computeNextMondayMorningAt830(mondayEarly))).toBe('2026-12-21T08:30');

    const mondayLate = new Date(2026, 11, 21, 9, 0, 0, 0);
    expect(buildLocalDateTimeInputValue(computeNextMondayMorningAt830(mondayLate))).toBe('2026-12-28T08:30');

    // Round-trip parsing rejects invalid calendar dates and validates 90-day future window
    const parsedIso = parseLocalDateTimeInputValue('2026-12-17T08:30');
    expect(parsedIso).not.toBeNull();
    expect(buildLocalDateTimeInputValue(new Date(parsedIso!))).toBe('2026-12-17T08:30');
    expect(parseLocalDateTimeInputValue('2026-02-30T08:30')).toBeNull();
    expect(parseLocalDateTimeInputValue('invalid')).toBeNull();

    expect(isValidFutureScheduleIso(parsedIso, wednesdayEvening)).toBe(true);
    expect(isValidFutureScheduleIso(new Date(wednesdayEvening.getTime() - 60_000).toISOString(), wednesdayEvening)).toBe(false);
    expect(isValidFutureScheduleIso(new Date(wednesdayEvening.getTime() + 95 * 86_400_000).toISOString(), wednesdayEvening)).toBe(false);
  });

  it('orders comms search hits in Cmd+K palette and renders the Discussions group', () => {
    expect(PALETTE_GROUPS).toContain('comms');
    const found: PaletteEntry[] = [
      {
        id: `comms:${MESSAGE_ID}`,
        group: 'comms',
        label: 'Chốt hóa đơn tháng 12',
        detail: 'Triển khai ERP · #Thảo luận chung · Hóa đơn tháng 12 đã duyệt',
        run: () => undefined,
      },
    ];
    const merged = withFound([], found);
    expect(merged.map((e) => e.id)).toEqual([`comms:${MESSAGE_ID}`]);

    const html = renderWithIntl(
      <CommandPalettePanel
        entries={[]}
        found={found}
        query="hoa don"
        onQueryChange={() => undefined}
        active={0}
        onActiveChange={() => undefined}
        activeSubmenu={null}
        onExitSubmenu={() => undefined}
        onRun={() => undefined}
      />,
      'vi',
    );
    expect(html).toContain('Thảo luận dự án');
    expect(html).toContain('Chốt hóa đơn tháng 12');
    expect(html).toContain('Triển khai ERP');
  });

  it('renders search bar, compact + composer schedule trigger, and scheduled messages popover in ProjectCommsWorkspace and Inbox', async () => {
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
      createdBy: USER_ID,
      createdAt: '2026-12-12T08:00:00.000Z',
      updatedAt: '2026-12-12T08:00:00.000Z',
    };
    const thread: ProjectCommsThreadItem = {
      id: THREAD_ID,
      projectId: PROJECT_ID,
      channelId: CHANNEL_ID,
      channelSlug: 'chung',
      channelName: 'Thảo luận chung',
      title: 'Hóa đơn tháng 12',
      status: 'open',
      pinned: false,
      linkedTaskId: null,
      createdBy: USER_ID,
      lastMessageAt: '2026-12-12T09:00:00.000Z',
      messageCount: 1,
      unreadCount: 0,
      muted: false,
      archivedAt: null,
      createdAt: '2026-12-12T08:00:00.000Z',
      updatedAt: '2026-12-12T09:00:00.000Z',
    };
    const message: ProjectCommsMessageItem = {
      id: MESSAGE_ID,
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      authorUserId: USER_ID,
      body: 'Đã kiểm tra hóa đơn điện lực.',
      mentions: [],
      linkedTaskId: null,
      reactions: {},
      editedAt: null,
      deletedAt: null,
      scheduledFor: null,
      publishedAt: null,
      createdAt: '2026-12-12T09:00:00.000Z',
      updatedAt: '2026-12-12T09:00:00.000Z',
    };
    const scheduled: ProjectCommsScheduledItem = {
      id: SCHEDULED_ID,
      projectId: PROJECT_ID,
      projectName: 'Triển khai ERP',
      channelId: CHANNEL_ID,
      channelName: 'Thảo luận chung',
      threadId: THREAD_ID,
      threadTitle: 'Hóa đơn tháng 12',
      authorUserId: USER_ID,
      body: 'Nhắc sáng mai gửi biên bản nghiệm thu.',
      mentions: [],
      linkedTaskId: null,
      scheduledFor: '2026-12-17T01:30:00.000Z',
      createdAt: '2026-12-12T10:00:00.000Z',
      updatedAt: '2026-12-12T10:00:00.000Z',
    };
    const member: ProjectMemberView = {
      userId: USER_ID,
      role: 'owner',
      displayName: 'Minh Anh',
      email: 'minh@demo.test',
      onProject: true,
    };

    queryClientState.current.clear();
    queryClientState.current.setQueryData(['projects', 'comms', 'channels', 'list', { projectId: PROJECT_ID }], {
      projectId: PROJECT_ID,
      channels: [channel],
      unreadTotal: 0,
    });
    queryClientState.current.setQueryData(
      ['projects', 'comms', 'threads', 'list', { projectId: PROJECT_ID, status: 'open', limit: 100 }],
      { projectId: PROJECT_ID, threads: [thread] },
    );
    queryClientState.current.setQueryData(
      ['projects', 'comms', 'threads', 'get', { projectId: PROJECT_ID, threadId: THREAD_ID, limit: 200 }],
      { thread, messages: [message], readCursor: { lastReadAt: null, muted: false } },
    );
    queryClientState.current.setQueryData(['projects', 'comms', 'scheduled', 'list', { projectId: PROJECT_ID, limit: 50 }], {
      items: [scheduled],
    });
    queryClientState.current.setQueryData(['projects', 'comms', 'bookmarks', 'list', { projectId: PROJECT_ID, limit: 100 }], {
      items: [],
    });
    queryClientState.current.setQueryData(['projects', 'comms', 'inbox', 'list', { filter: 'unread', limit: 50 }], {
      items: [],
      unreadTotal: 0,
    });

    const workspaceNode = (
      <ProjectCommsWorkspace
        slug="demo-org"
        projectId={PROJECT_ID}
        projectName="Triển khai ERP"
        projectArchived={false}
        canWrite={true}
        isOrgAdmin={true}
        currentUserId={USER_ID}
        members={[member]}
        tasks={[]}
        initialThreadId={THREAD_ID}
      />
    );
    const workspaceHtml = renderWithIntl(workspaceNode, 'vi');
    expect(workspaceHtml).toContain('data-testid="comms-search-input"');
    expect(workspaceHtml).toContain('data-testid="comms-scheduled-popover-trigger"');
    expect(workspaceHtml).toContain('data-testid="comms-composer-plus-trigger"');
    expect(workspaceHtml).not.toContain('data-testid="comms-scheduled-strip"');

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClientState.current}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            {workspaceNode}
          </IntlProvider>
        </QueryClientProvider>,
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    const plusTrigger = container.querySelector('[data-testid="comms-composer-plus-trigger"]');
    expect(plusTrigger).not.toBeNull();
    await act(async () => {
      plusTrigger!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="comms-schedule-toggle"]')).not.toBeNull();

    const schedTrigger = container.querySelector('[data-testid="comms-scheduled-popover-trigger"]');
    expect(schedTrigger).not.toBeNull();
    await act(async () => {
      schedTrigger!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="comms-scheduled-strip"]')).not.toBeNull();
    expect(container.querySelector(`[data-testid="comms-scheduled-item-${SCHEDULED_ID}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="comms-scheduled-edit-${SCHEDULED_ID}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="comms-scheduled-send-now-${SCHEDULED_ID}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="comms-scheduled-cancel-${SCHEDULED_ID}"]`)).not.toBeNull();
    expect(container.textContent).toContain('Nhắc sáng mai gửi biên bản nghiệm thu.');

    const inboxHtml = renderWithIntl(<ProjectCommsInboxPanel orgSlug="demo-org" />, 'vi');
    expect(inboxHtml).toContain('data-testid="comms-inbox-search-input"');
  });
});
