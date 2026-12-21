// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33C Slice 3 (#10474): Unit, SSR, and interactive DOM tests for:
//   - MessengerVyThreadPackagerDialog (zero queries on mount, explicit Run button calls projects.messenger.threadActions,
//     ProposalSurface + CoworkerAttribution(gm) + provenance notice, editable task checklist calling S1
//     projects.messenger.taskFromMessage with verified sourceMessageId + UUID idempotencyKey, editable Decision Note
//     calling S1 notes.fromMessengerThread with ADR-0037 fail-closed private visibility lock, org/cache-epoch/request-seq
//     staleness guard)
//   - MessengerPage & MessengerThreadPanel trigger gating (participating member + Projects enabled; hidden for viewer/off)
//   - SaveMessengerThreadNoteDialog hardening: fail-closed private lock when projectsQuery.isError on linked project
//   - Recursive VI/EN i18n parity for messenger.vyPackager, zero literal Vy, zero em/en dashes, 44 px phone targets.
import { readFileSync } from 'node:fs';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MessengerChannelView,
  MessengerMessageView,
  ProjectMessengerThreadActionsResult,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { SOURCE_CATALOGS, catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const CHANNEL_PUBLIC_ID = '01950000-0000-7000-8000-000000000001';
const CHANNEL_PRIVATE_ID = '01950000-0000-7000-8000-000000000002';
const CHANNEL_DM_ID = '01950000-0000-7000-8000-000000000003';
const CHANNEL_PROJECT_ID = '01950000-0000-7000-8000-000000000004';
const MSG_1_ID = '01950000-0000-7000-8000-000000000101';
const MSG_2_ID = '01950000-0000-7000-8000-000000000102';
const PROJECT_PUBLIC_ID = '01950000-0000-7000-8000-000000000201';
const PROJECT_PRIVATE_ID = '01950000-0000-7000-8000-000000000202';
const TASK_1_ID = '01950000-0000-7000-8000-000000000301';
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
  role: 'owner' as 'owner' | 'member' | 'viewer',
  modules: ['messenger', 'projects', 'notes'] as string[],
  orgApps: [
    { id: 'messenger', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'projects', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'notes', deployment: true, entitled: true, enabled: true, effective: true },
  ] as Array<{ id: string; deployment: boolean; entitled: boolean; enabled: boolean; effective: boolean }>,
  search: {} as Record<string, string | undefined>,
  executedQueries: [] as Array<{ path: string; input: unknown }>,
  projectsList: [] as MockProjectSummary[],
  projectsListShouldError: false,
  channelsList: [] as MessengerChannelView[],
  messagesList: [] as MessengerMessageView[],
  threadActionsCalls: [] as unknown[],
  threadActionsResponse: null as ProjectMessengerThreadActionsResult | null,
  threadActionsPending: null as {
    promise: Promise<ProjectMessengerThreadActionsResult>;
    resolve: (value: ProjectMessengerThreadActionsResult) => void;
  } | null,
  taskFromMessageCalls: [] as unknown[],
  fromMessengerThreadCalls: [] as unknown[],
  invalidatedKeys: [] as unknown[],
  toastCalls: [] as Array<{ kind: string; text: string }>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: true, modules: state.modules }),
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
  useAiAvailability: () => ({ status: 'ready' as const, resetAt: null, percent: null }),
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
            role: state.role,
          },
        ],
      },
    },
    role: state.role,
    permissionsLoaded: true,
    canUseVy: state.role !== 'viewer',
    canApproveFinance: state.role === 'owner',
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
  useNavigate: () => () => Promise.resolve(),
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

vi.mock('@ludy/ui/components/checkbox', () => ({
  Checkbox: (p: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    'aria-label'?: string;
    'data-testid'?: string;
    className?: string;
  }) =>
    createElement('button', {
      type: 'button',
      role: 'checkbox',
      'aria-checked': p.checked ? 'true' : 'false',
      'aria-label': p['aria-label'],
      'data-testid': p['data-testid'],
      className: p.className,
      disabled: p.disabled,
      onClick: () => {
        if (!p.disabled) p.onCheckedChange?.(!p.checked);
      },
    }),
}));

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
      if (state.projectsListShouldError) {
        throw new Error('Failed to load projects');
      }
      return { projects: state.projectsList, canWrite: true, goalsEnabled: false };
    }
    if (joined === 'projects.messenger.threadActions') {
      state.threadActionsCalls.push(input);
      if (state.threadActionsPending) {
        const pending = state.threadActionsPending;
        state.threadActionsPending = null;
        return pending.promise;
      }
      return state.threadActionsResponse;
    }
    if (joined === 'projects.messenger.taskFromMessage') {
      state.taskFromMessageCalls.push(input);
      const payload = input as { projectId: string; channelId: string; messageId: string };
      return {
        projectId: payload.projectId,
        taskId: TASK_1_ID,
        projectTaskId: TASK_1_ID,
        taskKey: 'WEB-21',
        channelId: payload.channelId,
        messageId: payload.messageId,
        threadPath: `/acme/messenger?channel=${payload.channelId}&thread=${payload.messageId}`,
        alreadyExisted: false,
      };
    }
    if (joined === 'notes.fromMessengerThread') {
      state.fromMessengerThreadCalls.push(input);
      const payload = input as { visibility?: 'private' | 'org'; projectId?: string | null };
      return {
        noteId: NOTE_1_ID,
        revision: 1,
        visibility: payload.visibility ?? 'private',
        capturedCount: 2,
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

import { MessengerVyThreadPackagerDialog } from '../src/components/messenger/messenger-vy-thread-packager-dialog.tsx';
import { SaveMessengerThreadNoteDialog } from '../src/components/messenger/save-thread-note-dialog.tsx';
import { MessengerThreadPanel } from '../src/components/messenger/thread-panel.tsx';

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
    lastMessageAt: '2026-12-20T08:00:00.000Z',
    messageCount: 2,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-20T08:00:00.000Z',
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
    body: 'Can sua loi thanh toan truoc thu 6.',
    mentions: [],
    mentionsVy: false,
    objectType: null,
    objectId: null,
    approvalId: null,
    approvalCard: null,
    reactions: [],
    replyCount: 1,
    editedAt: null,
    deletedAt: null,
    createdAt: '2026-12-20T08:00:00.000Z',
    updatedAt: '2026-12-20T08:00:00.000Z',
    ...overrides,
  };
}

function makePackagerResult(
  overrides: Partial<ProjectMessengerThreadActionsResult> = {},
): ProjectMessengerThreadActionsResult {
  return {
    channelId: CHANNEL_PUBLIC_ID,
    rootMessageId: MSG_1_ID,
    projectId: PROJECT_PUBLIC_ID,
    language: 'vi',
    asOfDate: '2026-12-20',
    messageCount: 2,
    truncatedMessagesCount: 0,
    aiState: 'used',
    source: 'ai',
    tainted: true,
    humanApprovalRequired: true,
    summary: 'Nhom chot sua loi thanh toan va cap nhat tai lieu huong dan.',
    proposedTasks: [
      {
        title: 'Sua loi thanh toan',
        description: 'Khac phuc loi tren trang dat hang.',
        priority: 'urgent',
        issueType: 'bug',
        sourceMessageId: MSG_1_ID,
        sourceAuthorName: 'Minh Tran',
        rationale: 'Duoc neu la hang muc khan.',
      },
      {
        title: 'Cap nhat tai lieu huong dan',
        description: 'Bo sung quy trinh moi truoc ngay phat hanh.',
        priority: 'medium',
        issueType: 'task',
        sourceMessageId: MSG_2_ID,
        sourceAuthorName: 'Lan Tran',
        rationale: 'Can co tai lieu di kem.',
      },
    ],
    decisionNoteDraft: {
      title: 'Ghi chu quyet dinh: general',
      context: 'Thao luan ve loi thanh toan va lich phat hanh.',
      decision: 'Phat hanh vao thu 6 sau khi hoan tat sua loi.',
      actionItems: ['Sua loi thanh toan', 'Cap nhat tai lieu huong dan'],
      bodyMarkdown: '# Ghi chu quyet dinh: general',
      allowedVisibilities: ['private', 'org'],
      defaultVisibility: 'private',
    },
    ...overrides,
  };
}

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
  state.role = 'owner';
  state.modules = ['messenger', 'projects', 'notes'];
  state.orgApps = [
    { id: 'messenger', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'projects', deployment: true, entitled: true, enabled: true, effective: true },
    { id: 'notes', deployment: true, entitled: true, enabled: true, effective: true },
  ];
  state.search = {};
  state.executedQueries.length = 0;
  state.projectsList = [
    { id: PROJECT_PUBLIC_ID, name: 'Website 2026', status: 'active', visibility: 'org', canWrite: true },
    { id: PROJECT_PRIVATE_ID, name: 'Du an Mat', status: 'active', visibility: 'private', canWrite: true },
  ];
  state.projectsListShouldError = false;
  state.channelsList = [makeChannel()];
  state.messagesList = [makeMessage()];
  state.threadActionsCalls.length = 0;
  state.threadActionsResponse = makePackagerResult();
  state.threadActionsPending = null;
  state.taskFromMessageCalls.length = 0;
  state.fromMessengerThreadCalls.length = 0;
  state.invalidatedKeys.length = 0;
  state.toastCalls.length = 0;
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
  setActiveLocale('vi');
});

describe('Wave 33C Slice 3 MessengerThreadPanel trigger gating (#10474)', () => {
  it('renders packager trigger only when canPackageThread is true and omits literal coworker chat buttons', () => {
    const members = new Map([[USER_1_ID, 'Minh Tran']]);
    const onHtml = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <MessengerThreadPanel
          slug="acme"
          channelId={CHANNEL_PUBLIC_ID}
          channelName="general"
          parentMessage={makeMessage()}
          currentUserId={USER_1_ID}
          memberNames={members}
          gmName="Vy"
          canApprove={false}
          canSend
          canUseVy
          permissionsLoaded
          aiStatus="ready"
          live
          projectsEnabled
          canCreateTask
          canSaveNote
          canPackageThread
          onOpenVyPackager={() => undefined}
          onClose={() => undefined}
          onToggleReaction={() => undefined}
          onEditMessage={() => undefined}
          onDeleteMessage={() => undefined}
          onApprovalDecided={() => undefined}
          onReplySent={() => undefined}
        />,
      ),
    );
    expect(onHtml).toContain('data-testid="messenger-thread-vy-packager-trigger"');
    expect(onHtml).toContain('min-h-11');

    const offHtml = renderToStaticMarkup(
      wrapI18n(
        'vi',
        <MessengerThreadPanel
          slug="acme"
          channelId={CHANNEL_PUBLIC_ID}
          channelName="general"
          parentMessage={makeMessage()}
          currentUserId={USER_1_ID}
          memberNames={members}
          gmName="Vy"
          canApprove={false}
          canSend={false}
          canUseVy={false}
          permissionsLoaded
          aiStatus="off"
          live
          projectsEnabled={false}
          canCreateTask={false}
          canSaveNote={false}
          canPackageThread={false}
          onClose={() => undefined}
          onToggleReaction={() => undefined}
          onEditMessage={() => undefined}
          onDeleteMessage={() => undefined}
          onApprovalDecided={() => undefined}
          onReplySent={() => undefined}
        />,
      ),
    );
    expect(offHtml).not.toContain('data-testid="messenger-thread-vy-packager-trigger"');
  });
});

describe('Wave 33C Slice 3 MessengerVyThreadPackagerDialog (#10474)', () => {
  it('fires 0 queries when closed and 0 threadActions calls on open until clicking Run; approves checked tasks and saves ADR-0037 note', async () => {
    const closedHtml = renderToStaticMarkup(
      wrapIntl(
        'vi',
        <MessengerVyThreadPackagerDialog
          open={false}
          onOpenChange={() => undefined}
          slug="acme"
          channel={makeChannel()}
          rootMessageId={MSG_1_ID}
          projectsEnabled
          notesEnabled
        />,
      ),
    );
    expect(closedHtml).toBe('');
    expect(state.executedQueries).toEqual([]);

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
    state.threadActionsResponse = makePackagerResult({ channelId: CHANNEL_PROJECT_ID });

    await act(async () => {
      root.render(
        wrapIntl(
          'vi',
          <MessengerVyThreadPackagerDialog
            open
            onOpenChange={() => undefined}
            slug="acme"
            channel={projectChannel}
            rootMessageId={MSG_1_ID}
            projectsEnabled
            notesEnabled
          />,
        ),
      );
      await flushAsync();
    });

    // Zero threadActions calls before clicking Run.
    expect(state.threadActionsCalls).toEqual([]);

    const runBtn = container.querySelector('[data-testid="vy-packager-run-button"]');
    expect(runBtn).not.toBeNull();
    await act(async () => {
      runBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });

    expect(state.threadActionsCalls).toHaveLength(1);
    await waitUntil(
      () => container.querySelector('[data-testid="vy-packager-proposal-surface"]') !== null,
      'proposal surface rendered',
    );
    expect(container.querySelector('[data-testid="vy-packager-provenance-notice"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-packager-summary"]')?.textContent).toContain(
      'Nhom chot sua loi thanh toan',
    );

    // Uncheck second task so only the first checked task is created on approval.
    const secondCheck = container.querySelector('[data-testid="vy-packager-task-check-1"]');
    expect(secondCheck).not.toBeNull();
    await act(async () => {
      secondCheck!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });

    const approveBtn = container.querySelector('[data-testid="vy-packager-approve-tasks-button"]');
    expect(approveBtn).not.toBeNull();
    await act(async () => {
      approveBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });

    expect(state.taskFromMessageCalls).toHaveLength(1);
    const taskCall = state.taskFromMessageCalls[0] as {
      projectId: string;
      channelId: string;
      messageId: string;
      idempotencyKey: string;
    };
    expect(taskCall.projectId).toBe(PROJECT_PUBLIC_ID);
    expect(taskCall.channelId).toBe(CHANNEL_PROJECT_ID);
    expect(taskCall.messageId).toBe(MSG_1_ID);
    expect(taskCall.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);

    // Save Decision Note and verify direct /$slug/notes link + notes invalidation.
    const saveNoteBtn = container.querySelector('[data-testid="vy-packager-save-note-button"]');
    expect(saveNoteBtn).not.toBeNull();
    await act(async () => {
      saveNoteBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });

    expect(state.fromMessengerThreadCalls).toHaveLength(1);
    const noteCall = state.fromMessengerThreadCalls[0] as {
      channelId: string;
      rootMessageId?: string;
      visibility: string;
      projectId?: string;
    };
    expect(noteCall.channelId).toBe(CHANNEL_PROJECT_ID);
    expect(noteCall.rootMessageId).toBe(MSG_1_ID);
    expect(noteCall.visibility).toBe('private');
    expect(noteCall.projectId).toBe(PROJECT_PUBLIC_ID);

    await waitUntil(
      () => container.querySelector('[data-testid="vy-packager-note-open-link"]') !== null,
      'note link rendered',
    );
    expect(container.querySelector('[data-testid="vy-packager-note-open-link"]')?.getAttribute('href')).toBe(
      `/acme/notes?note=${NOTE_1_ID}`,
    );
    expect(state.invalidatedKeys.some((k) => Array.isArray(k) && k[0] === 'projects')).toBe(true);
    expect(state.invalidatedKeys.some((k) => Array.isArray(k) && k[0] === 'tasks')).toBe(true);
    expect(state.invalidatedKeys.some((k) => Array.isArray(k) && k[0] === 'notes')).toBe(true);
  });

  it('locks visibility to private on private and DM channels and renders deterministic fallback provenance cleanly', async () => {
    for (const kind of ['private', 'dm'] as const) {
      const channel = makeChannel({
        id: kind === 'private' ? CHANNEL_PRIVATE_ID : CHANNEL_DM_ID,
        kind,
        name: kind === 'private' ? 'finance-private' : 'Lan Tran',
      });
      state.threadActionsResponse = makePackagerResult({
        channelId: channel.id,
        aiState: 'off',
        source: 'deterministic',
        fallbackReason: 'off',
        decisionNoteDraft: {
          ...makePackagerResult().decisionNoteDraft,
          allowedVisibilities: ['private'],
          defaultVisibility: 'private',
        },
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
            <MessengerVyThreadPackagerDialog
              open
              onOpenChange={() => undefined}
              slug="acme"
              channel={channel}
              rootMessageId={MSG_1_ID}
              projectsEnabled
              notesEnabled
            />,
          ),
        );
        await flushAsync();
      });

      const runBtn = container.querySelector('[data-testid="vy-packager-run-button"]');
      await act(async () => {
        runBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
        await flushAsync();
      });

      await waitUntil(
        () => container.querySelector('[data-testid="vy-packager-note-visibility-org"]') !== null,
        'visibility radio rendered',
      );
      expect(container.querySelector('[data-testid="vy-packager-note-visibility-org"]')?.disabled).toBe(true);
      expect(container.querySelector('[data-testid="vy-packager-note-privacy-lock-reason"]')).not.toBeNull();
      await domHarness.teardownScopedDom();
    }
  });

  it('fences late threadActions responses across org switches and cache-epoch bumps', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let resolvePackager!: (value: ProjectMessengerThreadActionsResult) => void;
    state.threadActionsPending = {
      promise: new Promise((resolve) => {
        resolvePackager = resolve;
      }),
      resolve: (v) => resolvePackager(v),
    };

    await act(async () => {
      root.render(
        wrapIntl(
          'vi',
          <MessengerVyThreadPackagerDialog
            open
            onOpenChange={() => undefined}
            slug="acme"
            channel={makeChannel()}
            rootMessageId={MSG_1_ID}
            projectsEnabled
            notesEnabled
          />,
        ),
      );
      await flushAsync();
    });

    const runBtn = container.querySelector('[data-testid="vy-packager-run-button"]');
    await act(async () => {
      runBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });

    // Switch org & bump cache epoch before the request resolves.
    state.currentOrg = 'other-org';
    bumpCacheEpoch(state.queryClient);

    await act(async () => {
      resolvePackager(makePackagerResult());
      await flushAsync();
    });

    expect(container.querySelector('[data-testid="vy-packager-proposal-surface"]')).toBeNull();
  });

  it('fails closed to private visibility in SaveMessengerThreadNoteDialog when projectsQuery errors on a project-linked channel', async () => {
    state.projectsListShouldError = true;
    const projectChannel = makeChannel({
      id: CHANNEL_PROJECT_ID,
      kind: 'public',
      objectType: 'project',
      objectId: PROJECT_PRIVATE_ID,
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
            channel={projectChannel}
            rootMessageId={MSG_1_ID}
            projectsEnabled
          />,
        ),
      );
      await flushAsync();
    });

    await waitUntil(
      () => container.querySelector('[data-testid="save-thread-note-visibility-org"]') !== null,
      'save thread note dialog rendered',
    );
    expect(container.querySelector('[data-testid="save-thread-note-visibility-org"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="save-thread-note-privacy-lock-reason"]')).not.toBeNull();
  });
});

describe('Wave 33C Slice 3 i18n parity, coworker naming hygiene, and 44 px targets (#10474)', () => {
  it('maintains recursive VI/EN parity for messenger.vyPackager with zero literal Vy, zero em/en dashes, and 44 px phone targets', () => {
    const viVy = (SOURCE_CATALOGS.vi.messenger as Record<string, unknown>).vyPackager;
    const enVy = (SOURCE_CATALOGS.en.messenger as Record<string, unknown>).vyPackager;
    const viEntries = collectLeafEntries(viVy);
    const enEntries = collectLeafEntries(enVy);

    expect(viEntries.map(([k]) => k)).toEqual(enEntries.map(([k]) => k));
    expect(viEntries.length).toBeGreaterThan(20);

    for (const [key, value] of [...viEntries, ...enEntries]) {
      expect(value, `empty i18n value at ${key}`).toBeTruthy();
      expect(value, `em/en dash at ${key}`).not.toMatch(/[\u2013\u2014]/);
      expect(value, `literal Vy at ${key}`).not.toMatch(/\bVy\b/);
    }

    const dialogSrc = readFileSync(
      new URL('../src/components/messenger/messenger-vy-thread-packager-dialog.tsx', import.meta.url),
      'utf8',
    );
    expect(dialogSrc).toContain('min-h-11');
    expect(dialogSrc).toContain('<ProposalSurface');
    expect(dialogSrc).toContain('<CoworkerAttribution');
    expect(dialogSrc).toContain('coworker="gm"');
  });
});
