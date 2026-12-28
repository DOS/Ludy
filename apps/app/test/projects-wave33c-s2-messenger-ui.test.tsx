// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33C Slice 2 (#10427): Unit, SSR, and interactive DOM tests for:
//   - Project/Task reference extraction (with same-org slug hygiene) & chunking (<= 20) + messengerMessageOf(sourceRef)
//   - Batched live Project & Task preview cards (zero N+1, uniform card: null fallback with zero oracle)
//   - Create Project Task from Message dialog (lazy projects.list, pre-select linked project, UUID idempotencyKey,
//     calm inline alreadyExisted: true recovery, org/cache-epoch fencing)
//   - Save Thread / Channel as Note dialog (ADR-0037 fail-closed visibility lock on private/DM channels and
//     private linked projects, clearing pre-selected project, notes.* invalidation, direct /$slug/notes link)
//   - 1-click empty object-filter CTA in MessengerPage + module-off gating across Projects/Tasks/Messenger/Notes
//   - 44 px phone touch targets (min-h-11 / max-md:min-h-11) and recursive VI/EN i18n parity.
import { readFileSync } from 'node:fs';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROJECTS_MESSENGER_CARD_PREVIEW_MAX,
  type MessengerChannelView,
  type MessengerMessageView,
  type ProjectMessengerCardPreviewCard,
  type ProjectMessengerCardPreviewEntry,
  type ProjectMessengerCardPreviewRequestItem,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { messengerMessageOf } from '../src/lib/agents.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import {
  cardPreviewKey,
  chunkCardPreviewRefs,
  extractProjectTaskRefsFromMessage,
  extractProjectTaskRefsFromMessages,
  messengerMessageThreadPath,
} from '../src/lib/messenger.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const CHANNEL_PUBLIC_ID = '01950000-0000-7000-8000-000000000001';
const CHANNEL_PRIVATE_ID = '01950000-0000-7000-8000-000000000002';
const CHANNEL_DM_ID = '01950000-0000-7000-8000-000000000003';
const CHANNEL_PROJECT_ID = '01950000-0000-7000-8000-000000000004';
const MSG_1_ID = '01950000-0000-7000-8000-000000000101';
const MSG_2_ID = '01950000-0000-7000-8000-000000000102';
const MSG_DELETED_ID = '01950000-0000-7000-8000-000000000103';
const PROJECT_PUBLIC_ID = '01950000-0000-7000-8000-000000000201';
const PROJECT_PRIVATE_ID = '01950000-0000-7000-8000-000000000202';
const TASK_1_ID = '01950000-0000-7000-8000-000000000301';
const TASK_2_ID = '01950000-0000-7000-8000-000000000302';
const NOTE_1_ID = '01950000-0000-7000-8000-000000000401';
const USER_1_ID = '01950000-0000-7000-8000-000000000501';

interface MockProjectSummary {
  id: string;
  name: string;
  status: 'active' | 'on_hold' | 'done' | 'archived';
  visibility: 'org' | 'private';
  canWrite: boolean;
}

const state = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  currentOrg: 'acme' as string | null,
  modules: ['messenger', 'projects', 'notes'] as string[],
  orgApps: [
    { id: 'messenger', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'projects', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'notes', deployment: true, entitled: true, enabled: true, effective: true },
  ] as Array<{ id: string; deployment: boolean; entitled: boolean; enabled: boolean; effective: boolean }>,
  search: {} as Record<string, string | undefined>,
  executedQueries: [] as Array<{ path: string; input: unknown }>,
  cardPreviewCalls: [] as Array<{ items: ProjectMessengerCardPreviewRequestItem[] }>,
  cardPreviewResponse: new Map<string, ProjectMessengerCardPreviewCard | null>(),
  cardPreviewPending: null as {
    promise: Promise<{ items: ProjectMessengerCardPreviewEntry[] }>;
    resolve: (v: { items: ProjectMessengerCardPreviewEntry[] }) => void;
  } | null,
  projectsList: [] as MockProjectSummary[],
  channelsList: [] as MessengerChannelView[],
  messagesList: [] as MessengerMessageView[],
  taskFromMessageCalls: [] as unknown[],
  taskFromMessageResponse: null as {
    projectId: string;
    taskId: string;
    projectTaskId: string;
    taskKey: string | null;
    channelId: string;
    messageId: string;
    threadPath: string;
    alreadyExisted: boolean;
  } | null,
  taskFromMessagePending: null as {
    promise: Promise<unknown>;
    resolve: (v: unknown) => void;
  } | null,
  fromMessengerThreadCalls: [] as unknown[],
  invalidatedKeys: [] as unknown[],
  toastCalls: [] as Array<{ kind: string; text: string }>,
  navigateCalls: [] as unknown[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false, modules: state.modules }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.modules,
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
        members: [
          {
            userId: USER_1_ID,
            displayName: 'Minh Tran',
            email: 'minh@example.com',
            role: 'owner',
          },
        ],
      },
    },
    role: 'owner',
    permissionsLoaded: true,
    canUseVy: true,
    canApproveFinance: true,
  }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (text: string, kind = 'info') => {
    state.toastCalls.push({ kind, text });
  },
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  useSearch: () => state.search,
  useLocation: () => ({ pathname: '/acme/messenger', searchStr: '' }),
  useNavigate: () => (opts: unknown) => {
    state.navigateCalls.push(opts);
    return Promise.resolve();
  },
  Link: ({
    children,
    to,
    params,
    search,
    ...rest
  }: {
    children?: ReactNode;
    to?: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
  } & Record<string, unknown>) => {
    let href = (to ?? '').replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? '');
    if (search && Object.keys(search).length > 0) {
      const qs = new URLSearchParams(search).toString();
      if (qs) href = `${href}?${qs}`;
    }
    return createElement('a', { href, ...rest }, children);
  },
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

vi.mock('@ludy/ui/components/dialog', () => {
  const pass = (tag: string) => (p: { children?: ReactNode; 'data-testid'?: string; className?: string }) =>
    createElement(
      tag,
      {
        ...(p['data-testid'] ? { 'data-testid': p['data-testid'] } : {}),
        ...(p.className ? { className: p.className } : {}),
      },
      p.children,
    );
  return {
    Dialog: (p: { open?: boolean; children?: ReactNode }) =>
      p.open === false ? null : createElement('div', { 'data-testid': 'mock-dialog-root' }, p.children),
    DialogContent: pass('div'),
    DialogHeader: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('div'),
    DialogClose: pass('span'),
    DialogTrigger: pass('button'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const origInvalidate = state.queryClient.invalidateQueries.bind(state.queryClient);
  state.queryClient.invalidateQueries = ((filters?: { queryKey?: unknown }) => {
    state.invalidatedKeys.push(filters?.queryKey ?? null);
    return origInvalidate(filters as Parameters<typeof origInvalidate>[0]);
  }) as typeof state.queryClient.invalidateQueries;

  const runRpc = async (joined: string, input: unknown): Promise<unknown> => {
    state.executedQueries.push({ path: joined, input });
    if (joined === 'org.apps') {
      return { apps: state.orgApps, version: 1, canChange: true };
    }
    if (joined === 'me.get') {
      return { userId: USER_1_ID, email: 'minh@example.com' };
    }
    if (joined === 'messenger.channelList') {
      return state.channelsList;
    }
    if (joined === 'messenger.messageList') {
      return { items: state.messagesList, nextCursor: null, hasMore: false };
    }
    if (joined === 'messenger.readMark') {
      return { ok: true };
    }
    if (joined === 'projects.list') {
      return { projects: state.projectsList, canWrite: true, goalsEnabled: false };
    }
    if (joined === 'projects.messenger.cardPreview') {
      const payload = input as { items: ProjectMessengerCardPreviewRequestItem[] };
      state.cardPreviewCalls.push(payload);
      if (state.cardPreviewPending) {
        const pending = state.cardPreviewPending;
        state.cardPreviewPending = null;
        return pending.promise;
      }
      return {
        items: payload.items.map((item) => ({
          kind: item.kind,
          id: item.id,
          card: state.cardPreviewResponse.get(cardPreviewKey(item.kind, item.id)) ?? null,
        })),
      };
    }
    if (joined === 'projects.messenger.taskFromMessage') {
      state.taskFromMessageCalls.push(input);
      if (state.taskFromMessagePending) {
        const pending = state.taskFromMessagePending;
        state.taskFromMessagePending = null;
        return pending.promise;
      }
      const payload = input as { projectId: string; channelId: string; messageId: string };
      return (
        state.taskFromMessageResponse ?? {
          projectId: payload.projectId,
          taskId: TASK_1_ID,
          projectTaskId: TASK_1_ID,
          taskKey: 'PRJ-12',
          channelId: payload.channelId,
          messageId: payload.messageId,
          threadPath: `/${state.currentOrg ?? 'acme'}/messenger?channel=${payload.channelId}&thread=${payload.messageId}`,
          alreadyExisted: false,
        }
      );
    }
    if (joined === 'notes.fromMessengerThread') {
      state.fromMessengerThreadCalls.push(input);
      const payload = input as { visibility?: 'private' | 'org'; projectId?: string | null };
      return {
        noteId: NOTE_1_ID,
        revision: 1,
        visibility: payload.visibility ?? 'private',
        capturedCount: 4,
        linkedProjectId: payload.projectId ?? null,
        linkedTaskId: null,
      };
    }
    return {};
  };

  const makeProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: args && 'input' in args ? [...path, args.input] : path,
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

import { MessengerMessageItem } from '../src/components/messenger/message-item.tsx';
import { MessengerRecordPreviewCard } from '../src/components/messenger/record-preview-card.tsx';
import { SaveMessengerThreadNoteDialog } from '../src/components/messenger/save-thread-note-dialog.tsx';
import { TaskFromMessengerMessageDialog } from '../src/components/messenger/task-from-message-dialog.tsx';
import { MessengerThreadPanel } from '../src/components/messenger/thread-panel.tsx';
import { MessengerPage } from '../src/routes/messenger.tsx';

function makeChannel(overrides: Partial<MessengerChannelView> = {}): MessengerChannelView {
  return {
    id: CHANNEL_PUBLIC_ID,
    kind: 'public',
    slug: 'general',
    name: 'general',
    description: 'Team updates',
    objectType: null,
    objectId: null,
    isDefault: true,
    createdBy: USER_1_ID,
    lastMessageAt: '2026-12-19T10:00:00.000Z',
    messageCount: 3,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-19T10:00:00.000Z',
    isMember: true,
    memberRole: 'owner',
    unreadCount: 0,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<MessengerMessageView> = {}): MessengerMessageView {
  return {
    id: MSG_1_ID,
    channelId: CHANNEL_PUBLIC_ID,
    parentMessageId: null,
    senderKind: 'user',
    authorUserId: USER_1_ID,
    body: 'Cần hoàn thiện bàn giao cho khách hàng trong tuần này.',
    mentions: [],
    mentionsVy: false,
    objectType: null,
    objectId: null,
    approvalId: null,
    approvalCard: null,
    reactions: [],
    replyCount: 0,
    editedAt: null,
    deletedAt: null,
    createdAt: '2026-12-19T10:00:00.000Z',
    updatedAt: '2026-12-19T10:00:00.000Z',
    ...overrides,
  };
}

const PROJECT_CARD: ProjectMessengerCardPreviewCard = {
  kind: 'project',
  id: PROJECT_PUBLIC_ID,
  name: 'Triển khai Website 2026',
  status: 'active',
  healthStatus: 'on_track',
  targetOn: '2026-12-31',
  openTaskCount: 3,
  doneTaskCount: 7,
  totalTaskCount: 10,
  ownerDisplayName: 'Minh Tran',
  href: `/projects/${PROJECT_PUBLIC_ID}`,
};

const TASK_CARD: ProjectMessengerCardPreviewCard = {
  kind: 'task',
  id: TASK_1_ID,
  taskKey: 'WEB-14',
  title: 'Hoàn thiện kiểm thử thanh toán',
  status: 'in_progress',
  priority: 'high',
  issueType: 'task',
  due: '2026-12-25',
  projectId: PROJECT_PUBLIC_ID,
  projectName: 'Triển khai Website 2026',
  assigneeDisplayName: 'Minh Tran',
  href: `/tasks/${TASK_1_ID}`,
};

const wrapI18n = (locale: 'vi' | 'en', node: ReactNode) => {
  setActiveLocale(locale);
  return (
    <QueryClientProvider client={state.queryClient}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>
  );
};

const wrapIntl = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={state.queryClient}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function collectLeafEntries(obj: unknown, prefix = ''): Array<[string, string]> {
  if (typeof obj === 'string') return [[prefix, obj]];
  if (!obj || typeof obj !== 'object') return [];
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>).toSorted(([a], [b]) => a.localeCompare(b))) {
    const nextPrefix = prefix ? `${prefix}.${k}` : k;
    entries.push(...collectLeafEntries(v, nextPrefix));
  }
  return entries;
}

const domHarness = createScopedDomHarness();

beforeEach(() => {
  setActiveLocale('vi');
  state.queryClient.clear();
  state.currentOrg = 'acme';
  state.modules = ['messenger', 'projects', 'notes'];
  state.orgApps = [
    { id: 'messenger', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'projects', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'notes', deployment: true, entitled: true, enabled: true, effective: true },
  ];
  state.search = {};
  state.executedQueries.length = 0;
  state.cardPreviewCalls.length = 0;
  state.cardPreviewResponse = new Map();
  state.cardPreviewPending = null;
  state.projectsList = [
    { id: PROJECT_PUBLIC_ID, name: 'Triển khai Website 2026', status: 'active', visibility: 'org', canWrite: true },
    { id: PROJECT_PRIVATE_ID, name: 'Dự án Nội bộ Mật', status: 'active', visibility: 'private', canWrite: true },
  ];
  state.channelsList = [makeChannel()];
  state.messagesList = [makeMessage()];
  state.taskFromMessageCalls.length = 0;
  state.taskFromMessageResponse = null;
  state.taskFromMessagePending = null;
  state.fromMessengerThreadCalls.length = 0;
  state.invalidatedKeys.length = 0;
  state.toastCalls.length = 0;
  state.navigateCalls.length = 0;
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
  setActiveLocale('vi');
});

describe('Wave 33C Slice 2 pure helpers (#10427)', () => {
  it('extracts project/task refs from object metadata and same-origin/same-org links, deduplicates, and ignores deleted, foreign-origin, or cross-org URLs', () => {
    const msg1 = makeMessage({
      id: MSG_1_ID,
      objectType: 'project',
      objectId: PROJECT_PUBLIC_ID,
      body: [
        `Xem /acme/projects/${PROJECT_PUBLIC_ID}?task=${TASK_1_ID}`,
        `Và https://app.ludy.vn/o/acme/tasks/${TASK_2_ID}`,
        `Bỏ qua https://evil.example.com/acme/tasks/${TASK_1_ID}`,
        `Bỏ qua //evil.example.com/acme/projects/${PROJECT_PRIVATE_ID}`,
        `Bỏ qua /other-org/projects/${PROJECT_PRIVATE_ID}`,
        `Bỏ qua https://app.ludy.vn/o/other-org/tasks/${TASK_1_ID}`,
      ].join(' '),
    });
    const deletedMsg = makeMessage({
      id: MSG_DELETED_ID,
      deletedAt: '2026-12-19T10:05:00.000Z',
      objectType: 'project',
      objectId: PROJECT_PRIVATE_ID,
      body: `/acme/projects/${PROJECT_PRIVATE_ID}`,
    });

    const singleRefs = extractProjectTaskRefsFromMessage(msg1, 'https://app.ludy.vn', 'acme');
    expect(singleRefs).toEqual([
      { kind: 'project', id: PROJECT_PUBLIC_ID },
      { kind: 'task', id: TASK_1_ID },
      { kind: 'task', id: TASK_2_ID },
    ]);
    expect(extractProjectTaskRefsFromMessage(deletedMsg, 'https://app.ludy.vn', 'acme')).toEqual([]);

    const linkedChannel = makeChannel({
      id: CHANNEL_PROJECT_ID,
      objectType: 'project',
      objectId: PROJECT_PRIVATE_ID,
    });
    const allRefs = extractProjectTaskRefsFromMessages([msg1, deletedMsg], linkedChannel, 'https://app.ludy.vn', 'acme');
    expect(allRefs).toEqual([
      { kind: 'project', id: PROJECT_PRIVATE_ID },
      { kind: 'project', id: PROJECT_PUBLIC_ID },
      { kind: 'task', id: TASK_1_ID },
      { kind: 'task', id: TASK_2_ID },
    ]);
  });

  it('chunks card preview refs to <= 20 items per request', () => {
    const refs: ProjectMessengerCardPreviewRequestItem[] = Array.from({ length: 45 }, (_v, index) => ({
      kind: index % 2 === 0 ? 'project' : 'task',
      id: `01950000-0000-7000-8000-${String(index + 1).padStart(12, '0')}`,
    }));
    const chunks = chunkCardPreviewRefs(refs);
    expect(chunks.map((c) => c.length)).toEqual([
      PROJECTS_MESSENGER_CARD_PREVIEW_MAX,
      PROJECTS_MESSENGER_CARD_PREVIEW_MAX,
      5,
    ]);
    expect(chunkCardPreviewRefs([])).toEqual([]);
  });

  it('parses messenger.message source_ref and builds direct thread paths', () => {
    expect(
      messengerMessageOf({
        type: 'messenger.message',
        id: MSG_1_ID.toUpperCase(),
        channelId: CHANNEL_PUBLIC_ID.toUpperCase(),
      }),
    ).toEqual({
      id: MSG_1_ID,
      channelId: CHANNEL_PUBLIC_ID,
    });

    expect(messengerMessageOf({ type: 'messenger.message', id: MSG_1_ID })).toEqual({
      id: MSG_1_ID,
      channelId: null,
    });

    expect(messengerMessageOf({ type: 'messenger.message', id: 'not-a-uuid' })).toBeNull();
    expect(messengerMessageOf({ type: 'crm.deal', id: MSG_1_ID })).toBeNull();
    expect(messengerMessageOf(null)).toBeNull();

    expect(messengerMessageThreadPath('acme', CHANNEL_PUBLIC_ID, MSG_1_ID)).toBe(
      `/acme/messenger?channel=${CHANNEL_PUBLIC_ID}&thread=${MSG_1_ID}`,
    );
    expect(messengerMessageThreadPath('acme', CHANNEL_PUBLIC_ID)).toBe(`/acme/messenger?channel=${CHANNEL_PUBLIC_ID}`);
  });
});

describe('Wave 33C Slice 2 MessengerRecordPreviewCard & fail-closed oracle invariant (#10427)', () => {
  it('renders live project and task cards with tabular-nums and 44px mobile touch targets', () => {
    const projectHtml = renderToStaticMarkup(
      wrapI18n('vi', <MessengerRecordPreviewCard slug="acme" kind="project" id={PROJECT_PUBLIC_ID} card={PROJECT_CARD} />),
    );
    expect(projectHtml).toContain(`data-testid="messenger-record-card-project-${PROJECT_PUBLIC_ID}"`);
    expect(projectHtml).toContain('Triển khai Website 2026');
    expect(projectHtml).toContain('7/10');
    expect(projectHtml).toContain('tabular-nums');
    expect(projectHtml).toContain('min-h-11');
    expect(projectHtml).toContain(`/acme/projects/${PROJECT_PUBLIC_ID}`);

    const taskHtml = renderToStaticMarkup(
      wrapI18n('vi', <MessengerRecordPreviewCard slug="acme" kind="task" id={TASK_1_ID} card={TASK_CARD} />),
    );
    expect(taskHtml).toContain(`data-testid="messenger-record-card-task-${TASK_1_ID}"`);
    expect(taskHtml).toContain('WEB-14');
    expect(taskHtml).toContain('Hoàn thiện kiểm thử thanh toán');
    expect(taskHtml).toContain('tabular-nums');
    expect(taskHtml).toContain('min-h-11');
    expect(taskHtml).toContain(`/acme/tasks/${TASK_1_ID}`);
  });

  it('renders byte-for-byte identical neutral fallback chips for card: null and card: undefined (zero existence oracle)', () => {
    const nullProjectHtml = renderToStaticMarkup(
      wrapI18n('vi', <MessengerRecordPreviewCard slug="acme" kind="project" id={PROJECT_PRIVATE_ID} card={null} />),
    );
    const undefinedProjectHtml = renderToStaticMarkup(
      wrapI18n('vi', <MessengerRecordPreviewCard slug="acme" kind="project" id={PROJECT_PRIVATE_ID} card={undefined} />),
    );
    expect(nullProjectHtml).toBe(undefinedProjectHtml);
    expect(nullProjectHtml).toContain(`data-testid="messenger-record-card-fallback-project-${PROJECT_PRIVATE_ID}"`);
    expect(nullProjectHtml).not.toContain('Nội bộ');

    const nullTaskHtml = renderToStaticMarkup(
      wrapI18n('vi', <MessengerRecordPreviewCard slug="acme" kind="task" id={TASK_2_ID} card={null} />),
    );
    const undefinedTaskHtml = renderToStaticMarkup(
      wrapI18n('vi', <MessengerRecordPreviewCard slug="acme" kind="task" id={TASK_2_ID} card={undefined} />),
    );
    expect(nullTaskHtml).toBe(undefinedTaskHtml);
    expect(nullTaskHtml).toContain(`data-testid="messenger-record-card-fallback-task-${TASK_2_ID}"`);
  });

  it('gates Create Task action & preview cards in MessengerMessageItem and Save Thread as Note in MessengerThreadPanel', () => {
    const msgWithRef = makeMessage({
      objectType: 'task',
      objectId: TASK_1_ID,
      body: `Kiểm tra /acme/tasks/${TASK_1_ID}`,
    });
    const cards = new Map<string, ProjectMessengerCardPreviewCard | null>([
      [cardPreviewKey('task', TASK_1_ID), TASK_CARD],
    ]);
    const members = new Map([[USER_1_ID, 'Minh Tran']]);

    const enabledHtml = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <MessengerMessageItem
          slug="acme"
          message={msgWithRef}
          currentUserId={USER_1_ID}
          memberNames={members}
          gmName="Vy"
          canApprove={false}
          projectsEnabled
          cardPreviews={cards}
          canCreateTask
          onToggleReaction={() => undefined}
          onCreateTask={() => undefined}
        />,
      ),
    );
    expect(enabledHtml).toContain(`data-testid="messenger-create-task-trigger-${MSG_1_ID}"`);
    expect(enabledHtml).toContain(`data-testid="messenger-record-card-task-${TASK_1_ID}"`);
    expect(enabledHtml).not.toContain(`data-testid="messenger-object-link-${MSG_1_ID}"`);

    const projectsOffHtml = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <MessengerMessageItem
          slug="acme"
          message={msgWithRef}
          currentUserId={USER_1_ID}
          memberNames={members}
          gmName="Vy"
          canApprove={false}
          projectsEnabled={false}
          cardPreviews={cards}
          canCreateTask={false}
          onToggleReaction={() => undefined}
          onCreateTask={() => undefined}
        />,
      ),
    );
    expect(projectsOffHtml).not.toContain(`data-testid="messenger-create-task-trigger-${MSG_1_ID}"`);
    expect(projectsOffHtml).not.toContain(`data-testid="messenger-record-card-task-${TASK_1_ID}"`);
    expect(projectsOffHtml).toContain(`data-testid="messenger-object-link-${MSG_1_ID}"`);

    const threadWithSaveHtml = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <MessengerThreadPanel
          slug="acme"
          channelId={CHANNEL_PUBLIC_ID}
          channelName="general"
          parentMessage={msgWithRef}
          currentUserId={USER_1_ID}
          memberNames={members}
          gmName="Vy"
          canApprove={false}
          canSend
          canUseVy={false}
          permissionsLoaded
          aiStatus="off"
          live
          projectsEnabled
          cardPreviews={cards}
          canCreateTask
          canSaveNote
          onClose={() => undefined}
          onToggleReaction={() => undefined}
          onSaveThreadNote={() => undefined}
          onEditMessage={() => undefined}
          onDeleteMessage={() => undefined}
          onApprovalDecided={() => undefined}
          onReplySent={() => undefined}
        />,
      ),
    );
    expect(threadWithSaveHtml).toContain('data-testid="messenger-thread-save-note-trigger"');

    const threadNotesOffHtml = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <MessengerThreadPanel
          slug="acme"
          channelId={CHANNEL_PUBLIC_ID}
          channelName="general"
          parentMessage={msgWithRef}
          currentUserId={USER_1_ID}
          memberNames={members}
          gmName="Vy"
          canApprove={false}
          canSend
          canUseVy={false}
          permissionsLoaded
          aiStatus="off"
          live
          projectsEnabled={false}
          canCreateTask={false}
          canSaveNote={false}
          onClose={() => undefined}
          onToggleReaction={() => undefined}
          onEditMessage={() => undefined}
          onDeleteMessage={() => undefined}
          onApprovalDecided={() => undefined}
          onReplySent={() => undefined}
        />,
      ),
    );
    expect(threadNotesOffHtml).not.toContain('data-testid="messenger-thread-save-note-trigger"');
  });
});

describe('Wave 33C Slice 2 TaskFromMessengerMessageDialog (#10427)', () => {
  it('fires 0 projects.list queries when closed, pre-selects linked project when open, and handles alreadyExisted: true calmly inline', async () => {
    const closedHtml = renderToStaticMarkup(
      wrapIntl(
        'vi',
        <TaskFromMessengerMessageDialog
          open={false}
          onOpenChange={() => undefined}
          slug="acme"
          channel={makeChannel()}
          message={makeMessage()}
        />,
      ),
    );
    expect(closedHtml).toBe('');
    expect(state.executedQueries.filter((q) => q.path === 'projects.list')).toEqual([]);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const projectChannel = makeChannel({
      id: CHANNEL_PROJECT_ID,
      objectType: 'project',
      objectId: PROJECT_PUBLIC_ID,
    });
    const msg = makeMessage({ channelId: CHANNEL_PROJECT_ID, body: 'Gửi hợp đồng bản cuối cho khách' });
    state.taskFromMessageResponse = {
      projectId: PROJECT_PUBLIC_ID,
      taskId: TASK_1_ID,
      projectTaskId: TASK_1_ID,
      taskKey: 'WEB-14',
      channelId: CHANNEL_PROJECT_ID,
      messageId: MSG_1_ID,
      threadPath: `/acme/messenger?channel=${CHANNEL_PROJECT_ID}&thread=${MSG_1_ID}`,
      alreadyExisted: true,
    };

    await act(async () => {
      root.render(
        wrapIntl(
          'vi',
          <TaskFromMessengerMessageDialog
            open
            onOpenChange={() => undefined}
            slug="acme"
            channel={projectChannel}
            message={msg}
          />,
        ),
      );
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector('[data-testid="messenger-task-project-select"]') !== null,
      'project select rendered',
    );
    const select = container.querySelector('[data-testid="messenger-task-project-select"]');
    expect(select?.value).toBe(PROJECT_PUBLIC_ID);

    const form = container.querySelector('[data-testid="messenger-task-from-message-form"]');
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });

    expect(state.taskFromMessageCalls).toHaveLength(1);
    const sent = state.taskFromMessageCalls[0] as {
      projectId: string;
      channelId: string;
      messageId: string;
      idempotencyKey: string;
    };
    expect(sent.projectId).toBe(PROJECT_PUBLIC_ID);
    expect(sent.channelId).toBe(CHANNEL_PROJECT_ID);
    expect(sent.messageId).toBe(MSG_1_ID);
    expect(sent.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);

    await waitUntil(
      () => container.querySelector('[data-testid="messenger-task-already-existed-notice"]') !== null,
      'alreadyExisted inline notice rendered',
    );
    const link = container.querySelector('[data-testid="messenger-task-created-link"]');
    expect(link?.getAttribute('href')).toBe(`/acme/tasks/${TASK_1_ID}`);
    expect(state.toastCalls.filter((t) => t.kind === 'error')).toEqual([]);
  });

  it('fences in-flight taskFromMessage response against org switches and cache-epoch bumps', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let resolveMutation!: (value: unknown) => void;
    state.taskFromMessagePending = {
      promise: new Promise((resolve) => {
        resolveMutation = resolve;
      }),
      resolve: (v) => resolveMutation(v),
    };

    const projectChannel = makeChannel({
      id: CHANNEL_PROJECT_ID,
      objectType: 'project',
      objectId: PROJECT_PUBLIC_ID,
    });
    await act(async () => {
      root.render(
        wrapIntl(
          'vi',
          <TaskFromMessengerMessageDialog
            open
            onOpenChange={() => undefined}
            slug="acme"
            channel={projectChannel}
            message={makeMessage({ channelId: CHANNEL_PROJECT_ID })}
          />,
        ),
      );
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector('[data-testid="messenger-task-project-select"]') !== null,
      'task dialog ready',
    );

    const form = container.querySelector('[data-testid="messenger-task-from-message-form"]');
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });

    // Switch org & bump cache epoch before mutation resolves.
    state.currentOrg = 'other-org';
    bumpCacheEpoch(state.queryClient);

    await act(async () => {
      resolveMutation({
        projectId: PROJECT_PUBLIC_ID,
        taskId: TASK_1_ID,
        projectTaskId: TASK_1_ID,
        taskKey: 'WEB-14',
        channelId: CHANNEL_PROJECT_ID,
        messageId: MSG_1_ID,
        threadPath: `/acme/messenger?channel=${CHANNEL_PROJECT_ID}&thread=${MSG_1_ID}`,
        alreadyExisted: false,
      });
      await flushAsync();
    });

    expect(container.querySelector('[data-testid="messenger-task-created-link"]')).toBeNull();
    expect(state.toastCalls).toEqual([]);
  });
});

describe('Wave 33C Slice 2 SaveMessengerThreadNoteDialog ADR-0037 fail-closed visibility (#10427)', () => {
  it('locks visibility to private and disables org on private and DM channels', async () => {
    for (const kind of ['private', 'dm'] as const) {
      state.fromMessengerThreadCalls.length = 0;
      const channel = makeChannel({
        id: kind === 'private' ? CHANNEL_PRIVATE_ID : CHANNEL_DM_ID,
        kind,
        name: kind === 'private' ? 'finance-private' : 'Lan Nguyen',
      });
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          wrapIntl(
            'vi',
            <SaveMessengerThreadNoteDialog
              open
              onOpenChange={() => undefined}
              slug="acme"
              channel={channel}
              rootMessageId={MSG_1_ID}
              projectsEnabled
            />,
          ),
        );
        await flushAsync();
      });

      const orgRadio = container.querySelector('[data-testid="save-thread-note-visibility-org"]');
      const lockInfo = container.querySelector('[data-testid="save-thread-note-privacy-lock-reason"]');
      expect(orgRadio?.disabled).toBe(true);
      expect(lockInfo).not.toBeNull();

      const form = container.querySelector('[data-testid="save-thread-note-form"]');
      expect(form).not.toBeNull();
      await act(async () => {
        form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
        await flushAsync();
      });

      expect(state.fromMessengerThreadCalls).toHaveLength(1);
      expect((state.fromMessengerThreadCalls[0] as { visibility: string }).visibility).toBe('private');
      await domHarness.teardownScopedDom();
    }
  });

  it('allows org on public channel, locks private when a private project is selected, allows clearing pre-selected project, invalidates notes, and links to /$slug/notes', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const linkedPublicChannel = makeChannel({
      kind: 'public',
      objectType: 'project',
      objectId: PROJECT_PUBLIC_ID,
    });

    await act(async () => {
      root.render(
        wrapIntl(
          'vi',
          <SaveMessengerThreadNoteDialog
            open
            onOpenChange={() => undefined}
            slug="acme"
            channel={linkedPublicChannel}
            projectsEnabled
          />,
        ),
      );
      await flushAsync();
    });

    await waitUntil(
      () =>
        container.querySelector('[data-testid="save-thread-note-project-select"]')?.value === PROJECT_PUBLIC_ID,
      'save note project pre-selected',
    );

    // Clearing the pre-selected project stays cleared (does not snap back).
    const projectSelect = container.querySelector('[data-testid="save-thread-note-project-select"]');
    await act(async () => {
      projectSelect!.value = '';
      for (const opt of projectSelect!.options) opt.selected = opt.value === '';
      projectSelect!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="save-thread-note-project-select"]')?.value).toBe('');

    const orgRadio = container.querySelector('[data-testid="save-thread-note-visibility-org"]');
    expect(orgRadio?.disabled).toBe(false);

    // Select 'org' visibility on public channel first.
    await act(async () => {
      orgRadio!.checked = true;
      orgRadio!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="save-thread-note-visibility-org"]')?.checked).toBe(true);

    // Now select the private project -> fail-closed forces private and disables org.
    await act(async () => {
      projectSelect!.value = PROJECT_PRIVATE_ID;
      for (const opt of projectSelect!.options) opt.selected = opt.value === PROJECT_PRIVATE_ID;
      projectSelect!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      await flushAsync();
    });

    expect(container.querySelector('[data-testid="save-thread-note-visibility-org"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="save-thread-note-visibility-private"]')?.checked).toBe(true);
    expect(container.querySelector('[data-testid="save-thread-note-privacy-lock-reason"]')).not.toBeNull();

    const form = container.querySelector('[data-testid="save-thread-note-form"]');
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });

    expect(state.fromMessengerThreadCalls).toHaveLength(1);
    const submitted = state.fromMessengerThreadCalls[0] as { visibility: string; projectId?: string };
    expect(submitted.visibility).toBe('private');
    expect(submitted.projectId).toBe(PROJECT_PRIVATE_ID);
    expect(state.invalidatedKeys.some((k) => Array.isArray(k) && k[0] === 'notes')).toBe(true);

    await waitUntil(
      () => container.querySelector('[data-testid="save-thread-note-open-link"]') !== null,
      'note result link rendered',
    );
    const noteLink = container.querySelector('[data-testid="save-thread-note-open-link"]');
    expect(noteLink?.getAttribute('href')).toBe(`/acme/notes?note=${NOTE_1_ID}`);
  });
});

describe('Wave 33C Slice 2 MessengerPage batching, empty object CTA & module-off gating (#10427)', () => {
  it('fires 1 batched cardPreview call across multiple messages (zero N+1) and renders live cards', async () => {
    state.channelsList = [makeChannel()];
    state.messagesList = [
      makeMessage({ id: MSG_1_ID, body: `Xem dự án /acme/projects/${PROJECT_PUBLIC_ID}` }),
      makeMessage({ id: MSG_2_ID, body: `Kiểm tra việc /acme/tasks/${TASK_1_ID}` }),
    ];
    state.cardPreviewResponse = new Map<string, ProjectMessengerCardPreviewCard | null>([
      [cardPreviewKey('project', PROJECT_PUBLIC_ID), PROJECT_CARD],
      [cardPreviewKey('task', TASK_1_ID), TASK_CARD],
    ]);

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
      () =>
        container.querySelector(`[data-testid="messenger-record-card-project-${PROJECT_PUBLIC_ID}"]`) !== null &&
        container.querySelector(`[data-testid="messenger-record-card-task-${TASK_1_ID}"]`) !== null,
      'batched live project and task cards rendered',
    );
    expect(state.cardPreviewCalls).toHaveLength(1);
    expect(state.cardPreviewCalls[0]?.items).toHaveLength(2);
    expect(container.querySelector('[data-testid="messenger-channel-actions-menu-trigger"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="messenger-channel-save-note-trigger"]')).not.toBeNull();
  });

  it('fires 0 cardPreview calls when Projects is OFF and hides Save Note trigger when Notes is OFF', async () => {
    state.modules = ['messenger'];
    state.orgApps = [
      { id: 'messenger', deployment: true, entitled: true, enabled: true, effective: true },
      { id: 'projects', deployment: false, entitled: true, enabled: false, effective: false },
      { id: 'notes', deployment: false, entitled: true, enabled: false, effective: false },
    ];
    state.channelsList = [makeChannel()];
    state.messagesList = [
      makeMessage({ id: MSG_1_ID, body: `Xem dự án /acme/projects/${PROJECT_PUBLIC_ID}` }),
    ];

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
      () => container.querySelector(`[data-testid="messenger-message-${MSG_1_ID}"]`) !== null,
      'message rendered with modules off',
    );
    expect(state.cardPreviewCalls).toEqual([]);
    expect(container.querySelector(`[data-testid="messenger-create-task-trigger-${MSG_1_ID}"]`)).toBeNull();
    expect(container.querySelector('[data-testid="messenger-channel-save-note-trigger"]')).toBeNull();
  });

  it('renders 1-click Create discussion channel CTA when ?objectType & ?objectId filter matches zero channels', async () => {
    state.search = { objectType: 'project', objectId: PROJECT_PUBLIC_ID };
    state.channelsList = [];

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
      () => container.querySelector('[data-testid="messenger-create-object-channel-cta"]') !== null,
      'empty object filter CTA rendered',
    );
    const cta = container.querySelector('[data-testid="messenger-create-object-channel-cta"]');
    expect(cta?.getAttribute('class') ?? '').toContain('min-h-11');
  });
});

describe('Wave 33C Slice 2 entry-point invariants & VI/EN i18n parity (#10427)', () => {
  it('wires 1-click Messenger entry points with useMessengerAppEnabled gating and 44px phone targets across Projects & Tasks', () => {
    const projectsSrc = readFileSync(new URL('../src/routes/projects.tsx', import.meta.url), 'utf8');
    expect(projectsSrc).toContain('useMessengerAppEnabled');
    expect(projectsSrc).toContain('project-discuss-messenger-link');
    expect(projectsSrc).toContain('min-h-11');

    const dialogSrc = readFileSync(new URL('../src/components/project-task-dialog.tsx', import.meta.url), 'utf8');
    expect(dialogSrc).toContain('useMessengerAppEnabled');
    expect(dialogSrc).toContain('edit-task-discuss-messenger-link');
    expect(dialogSrc).toContain('max-md:min-h-11');

    const workspaceSrc = readFileSync(
      new URL('../src/components/tasks/task-detail-workspace.tsx', import.meta.url),
      'utf8',
    );
    expect(workspaceSrc).toContain('useMessengerAppEnabled');
    expect(workspaceSrc).toContain('task-detail-discuss-messenger-link');
    expect(workspaceSrc).toContain('task-provenance-messenger-link');
    expect(workspaceSrc).toContain('messengerMessageOf');
    expect(workspaceSrc).toContain('max-md:min-h-11');
  });

  it('maintains recursive VI and EN i18n leaf key parity for all Wave 33C Slice 2 namespaces without em dashes', () => {
    const vi = catalog('vi') as Record<string, unknown>;
    const en = catalog('en') as Record<string, unknown>;
    const viMessenger = vi.messenger as Record<string, unknown>;
    const enMessenger = en.messenger as Record<string, unknown>;

    for (const section of ['recordCard', 'taskDialog', 'noteDialog'] as const) {
      const viEntries = collectLeafEntries(viMessenger[section]);
      const enEntries = collectLeafEntries(enMessenger[section]);
      expect(viEntries.map(([k]) => k)).toEqual(enEntries.map(([k]) => k));
      expect(viEntries.length).toBeGreaterThan(0);
      for (const [, val] of viEntries) {
        expect(val.length).toBeGreaterThan(0);
        expect(val).not.toMatch(/[\u2013\u2014]/);
      }
      for (const [, val] of enEntries) {
        expect(val.length).toBeGreaterThan(0);
        expect(val).not.toMatch(/[\u2013\u2014]/);
      }
    }
  });
});
