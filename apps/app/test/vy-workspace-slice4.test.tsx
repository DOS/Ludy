// SPDX-License-Identifier: AGPL-3.0-only
// UI & integration tests for Vy Workspace v2 Slice 4 Step 2 (#13588, Refs #13271):
// - Personal topic channels in Left Vy Sidebar (list, create, rename, archive, thread assign, active highlight, Xem tat ca reset)
// - Channel filtering across listThreads, new thread creation, vy.activity.list, and vy.outputs.list
// - Right-panel Activity / Outputs segmented switch on 1440px desktop & 375px mobile sheet
// - Outputs tab rendering attachments & proposal drafts, safe deepLink validation, AI-off support, and zero coworker chatbots
// - Org-switch state isolation (selectedChannelId & rightPanelTab reset synchronously)
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  VyActivityItem,
  VyActivityListInput,
  VyChannelView,
  VyOutputItem,
  VyOutputsListInput,
} from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const CHANNEL_FINANCE_ID = '01950000-0000-7000-8000-00000000c101';
const CHANNEL_SALES_ID = '01950000-0000-7000-8000-00000000c102';
const PROJECT_ALPHA_ID = '01950000-0000-7000-8000-00000000p101';
const PROPOSAL_ID = '01950000-0000-7000-8000-00000000a201';
const THREAD_FINANCE_ID = '01950000-0000-7000-8000-00000000f301';
const THREAD_GENERAL_ID = '01950000-0000-7000-8000-00000000f302';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  slug: 'org-alpha',
  canUseVy: true,
  aiOn: true,
  // The legacy AI meter, when it says something other than the relay (`aiOn`); null follows `aiOn`.
  meterAiOn: null as boolean | null,
  orgRole: 'owner' as 'owner' | 'admin' | 'member' | 'viewer',
  installedModules: ['finance', 'projects'] as string[],
  channels: [] as VyChannelView[],
  threads: [] as Array<{
    id: string;
    coworkerKey: 'gm';
    externalAgentId: string;
    externalSessionId: string;
    title: string;
    archivedAt: null;
    pinnedAt: string | null;
    taskId: string | null;
    proposalId: string | null;
    channelId: string | null;
    createdAt: string;
    updatedAt: string;
  }>,
  activityItems: [] as VyActivityItem[],
  outputItems: [] as VyOutputItem[],
  projects: [{ id: '01950000-0000-7000-8000-00000000p101', name: 'Project Alpha' }],
  listThreadsCalls: [] as Array<{ channelId?: string | undefined }>,
  createThreadCalls: [] as Array<{ title?: string | null | undefined; channelId?: string | null | undefined }>,
  activityListCalls: [] as Array<VyActivityListInput | undefined>,
  outputsListCalls: [] as Array<VyOutputsListInput | undefined>,
  channelCreateCalls: [] as unknown[],
  channelUpdateCalls: [] as unknown[],
  channelArchiveCalls: [] as unknown[],
  channelAssignThreadCalls: [] as unknown[],
  streamMessageCalls: [] as Array<{ threadId: string; text: string; aborted: boolean }>,
  activityDetailLinkedThreadId: null as string | null,
}));

vi.mock('../src/lib/permissions.ts', () => ({
  useOrgPermissions: () => ({
    orgDetail: { isSuccess: true, data: { baseCurrency: 'VND', wholeOrgScope: true } },
    role: state.orgRole,
    canUseVy: state.canUseVy,
  }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.installedModules,
  useModulesVersion: () => 1,
}));

vi.mock('../src/lib/auth.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/auth.ts')>();
  return {
    ...actual,
    getConfig: () => ({
      authUrl: 'https://auth.example.test',
      authAnonKey: null,
      aiEnabled: true,
      inboundEnabled: false,
      mailEnabled: false,
      modules: state.installedModules,
      mcpEnabled: true,
    }),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  return {
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? h('div', { 'data-mock-dialog': 'true' }, children) : null,
    DialogContent: ({
      children,
      closeLabel: _c,
      showCloseButton: _s,
      variant: _v,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string;
      showCloseButton?: boolean;
      variant?: string;
      [k: string]: unknown;
    }) => h('div', rest, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('div', null, children),
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? h('div', { 'data-mock-sheet': 'true' }, children) : null,
    SheetContent: ({
      children,
      closeLabel: _c,
      showCloseButton: _s,
      side: _side,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string;
      showCloseButton?: boolean;
      side?: string;
      [k: string]: unknown;
    }) => h('div', rest, children),
    SheetHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    SheetTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    SheetDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children?: ReactNode;
    [key: string]: unknown;
  }) => {
    const { activeOptions: _a, search: _s, hash: _h, ...anchor } = rest;
    const href = to.replace(/\$(\w+)/g, (_m, key: string) => params?.[key] ?? '');
    return (
      <a href={href} {...anchor}>
        {children}
      </a>
    );
  },
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: state.slug }),
}));

vi.mock('../src/lib/coworker-chat.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/coworker-chat.ts')>();
  return {
    ...actual,
    listCoworkers: vi.fn(async () => ({
      enabled: state.aiOn,
      coworkers: [
        {
          id: 'ent-gm',
          coworkerKey: 'gm' as const,
          status: 'active' as const,
          externalAgentId: 'ext-gm',
          externalGrantId: 'grant-gm',
          updatedAt: '2026-12-28T00:00:00Z',
          updatedBy: null,
        },
      ],
    })),
    listThreads: vi.fn(async (opts: { channelId?: string | undefined }) => {
      state.listThreadsCalls.push({ channelId: opts.channelId });
      const filtered = opts.channelId
        ? state.threads.filter((th) => th.channelId === opts.channelId)
        : state.threads;
      return { threads: filtered };
    }),
    listEvents: vi.fn(async () => ({ events: [], nextCursor: null })),
    listCoworkerAttachments: vi.fn(async () => ({ attachments: [] })),
    createThread: vi.fn(async (opts: { title?: string | null; channelId?: string | null }) => {
      state.createThreadCalls.push({ title: opts.title, channelId: opts.channelId });
      const created = {
        id: '01950000-0000-7000-8000-00000000f399',
        coworkerKey: 'gm' as const,
        externalAgentId: 'ext-gm',
        externalSessionId: 'sess-new',
        title: opts.title ?? 'New thread',
        pinnedAt: null,
        taskId: null,
        proposalId: null,
        channelId: opts.channelId ?? null,
        archivedAt: null,
        createdAt: '2026-12-29T00:00:00Z',
        updatedAt: '2026-12-29T00:00:00Z',
      };
      state.threads = [created, ...state.threads];
      return { thread: created };
    }),
    updateThread: vi.fn(async (opts: { threadId: string; pinned?: boolean }) => ({
      thread: {
        id: opts.threadId,
        coworkerKey: 'gm' as const,
        externalAgentId: 'ext-gm',
        externalSessionId: 'sess-updated',
        title: 'Updated',
        pinnedAt: opts.pinned ? '2026-12-29T00:00:00Z' : null,
        taskId: null,
        proposalId: null,
        channelId: null,
        archivedAt: null,
        createdAt: '2026-12-29T00:00:00Z',
        updatedAt: '2026-12-29T00:00:00Z',
      },
    })),
    streamMessage: vi.fn(async function* (opts: { threadId: string; text: string; signal?: AbortSignal }) {
      const record = { threadId: opts.threadId, text: opts.text, aborted: false };
      state.streamMessageCalls.push(record);
      opts.signal?.addEventListener('abort', () => {
        record.aborted = true;
      });
      await Promise.resolve();
      if (opts.signal?.aborted) {
        record.aborted = true;
        throw new DOMException('Aborted', 'AbortError');
      }
      yield {
        type: 'agent.message' as const,
        sessionId: 'sess-new',
        messageId: 'm-1',
        role: 'coworker' as const,
        text: 'Vy reply',
      };
      yield {
        type: 'session.status_idle' as const,
        sessionId: 'sess-new',
      };
    }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'key' || prop === 'queryKey') return () => path;
        if (prop === 'call') {
          return (input: unknown) => {
            if (path[0] === 'vy' && path[1] === 'channels' && path[2] === 'create') {
              state.channelCreateCalls.push(input);
              const payload = input as { name: string; scopeApp?: VyChannelView['scopeApp']; scopeProjectId?: string | null };
              const created: VyChannelView = {
                id: '01950000-0000-7000-8000-00000000c199',
                name: payload.name,
                scopeApp: payload.scopeApp ?? null,
                scopeProjectId: payload.scopeProjectId ?? null,
                archivedAt: null,
                threadCount: 0,
                createdAt: '2026-12-29T01:00:00Z',
                updatedAt: '2026-12-29T01:00:00Z',
              };
              state.channels = [created, ...state.channels];
              return Promise.resolve(created);
            }
            if (path[0] === 'vy' && path[1] === 'channels' && path[2] === 'update') {
              state.channelUpdateCalls.push(input);
              const payload = input as {
                channelId: string;
                name?: string;
                scopeApp?: VyChannelView['scopeApp'];
                scopeProjectId?: string | null;
              };
              state.channels = state.channels.map((ch) =>
                ch.id === payload.channelId
                  ? {
                      ...ch,
                      name: payload.name ?? ch.name,
                      scopeApp: payload.scopeApp !== undefined ? payload.scopeApp : ch.scopeApp,
                      scopeProjectId: payload.scopeProjectId !== undefined ? payload.scopeProjectId : ch.scopeProjectId,
                    }
                  : ch,
              );
              return Promise.resolve(state.channels.find((ch) => ch.id === payload.channelId));
            }
            if (path[0] === 'vy' && path[1] === 'channels' && path[2] === 'archive') {
              state.channelArchiveCalls.push(input);
              const payload = input as { channelId: string };
              const target = state.channels.find((ch) => ch.id === payload.channelId);
              state.channels = state.channels.filter((ch) => ch.id !== payload.channelId);
              return Promise.resolve({ ...target, archivedAt: '2026-12-29T02:00:00Z' });
            }
            if (path[0] === 'vy' && path[1] === 'channels' && path[2] === 'assignThread') {
              state.channelAssignThreadCalls.push(input);
              const payload = input as { threadId: string; channelId: string | null };
              state.threads = state.threads.map((th) =>
                th.id === payload.threadId ? { ...th, channelId: payload.channelId } : th,
              );
              return Promise.resolve(payload);
            }
            return Promise.resolve({});
          };
        }
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const input = opts?.input;
            if (path[0] === 'me' && path[1] === 'get') {
              return {
                queryKey: [...path, state.slug],
                queryFn: () =>
                  Promise.resolve({
                    displayName: 'Lan',
                    orgs: [
                      { slug: 'org-alpha', orgId: 'org-1', name: 'Org Alpha', role: state.orgRole },
                      { slug: 'org-beta', orgId: 'org-2', name: 'Org Beta', role: state.orgRole },
                    ],
                  }),
              };
            }
            if (path[0] === 'vy' && path[1] === 'channels' && path[2] === 'list') {
              return {
                queryKey: [...path, input ?? {}],
                queryFn: () => Promise.resolve({ channels: state.channels, hasMore: false }),
              };
            }
            if (path[0] === 'vy' && path[1] === 'activity' && path[2] === 'list') {
              const req = input as VyActivityListInput | undefined;
              return {
                queryKey: [...path, req ?? {}],
                queryFn: () => {
                  state.activityListCalls.push(req);
                  const filtered = req?.channelId
                    ? state.activityItems.filter((item) => item.id.includes(req.channelId!))
                    : state.activityItems;
                  return Promise.resolve({
                    items: filtered,
                    counts: { all: filtered.length, active: filtered.length, suggested: 0, completed: 0 },
                  });
                },
              };
            }
            if (path[0] === 'vy' && path[1] === 'activity' && path[2] === 'detail') {
              const req = input as { subjectType: string; subjectId: string };
              return {
                queryKey: [...path, req],
                queryFn: () =>
                  Promise.resolve({
                    subjectType: req.subjectType,
                    subjectId: req.subjectId,
                    title: 'Proposal Draft Detail',
                    description: 'Check before human approval',
                    lifecycleStatus: 'ready_for_review',
                    coworkerKey: 'finance',
                    coworkerName: 'Ly',
                    dueAt: null,
                    createdAt: '2026-12-29T00:00:00Z',
                    updatedAt: '2026-12-29T00:00:00Z',
                    taskId: req.subjectType === 'task' ? req.subjectId : null,
                    taskStatus: req.subjectType === 'task' ? 'in_progress' : null,
                    proposalId: req.subjectType === 'proposal' ? req.subjectId : null,
                    linkedThreadId: state.activityDetailLinkedThreadId,
                    deepLink: `/inbox/${req.subjectId}`,
                    steps: [],
                    embeddedProposal: null,
                    externalMcpProposal: null,
                    sourceRecords: [],
                  }),
              };
            }
            if (path[0] === 'vy' && path[1] === 'outputs' && path[2] === 'list') {
              const req = input as VyOutputsListInput | undefined;
              return {
                queryKey: [...path, req ?? {}],
                queryFn: () => {
                  state.outputsListCalls.push(req);
                  const byChannel = req?.channelId
                    ? state.outputItems.filter((it) => it.channelId === req.channelId)
                    : state.outputItems;
                  const byKind =
                    req?.kind && req.kind !== 'all'
                      ? byChannel.filter((it) => it.kind === req.kind)
                      : byChannel;
                  const attCount = byChannel.filter((it) => it.kind === 'attachment').length;
                  const propCount = byChannel.filter((it) => it.kind === 'proposal_draft').length;
                  return Promise.resolve({
                    items: byKind,
                    counts: { all: byChannel.length, attachment: attCount, proposal_draft: propCount },
                  });
                },
              };
            }
            if (path[0] === 'projects' && path[1] === 'list') {
              return {
                queryKey: [...path, input ?? {}],
                queryFn: () => Promise.resolve({ projects: state.projects }),
              };
            }
            if (path[0] === 'today' && path[1] === 'list') {
              return {
                queryKey: path,
                queryFn: () =>
                  Promise.resolve({
                    items: [],
                    coworkers: { gm: 'Vy', finance: 'Ly', sales: 'Dy', marketing: 'Uy' },
                    dropped: 0,
                    truncated: 0,
                    failed: 0,
                  }),
              };
            }
            if (path[0] === 'ai' && path[1] === 'meter') {
              return {
                queryKey: path,
                queryFn: () =>
                  Promise.resolve({
                    aiOn: state.meterAiOn ?? state.aiOn,
                    percent: (state.meterAiOn ?? state.aiOn) ? 20 : null,
                    state: (state.meterAiOn ?? state.aiOn) ? 'ok' : 'none',
                    scope: (state.meterAiOn ?? state.aiOn) ? 'org' : null,
                    resetAt: '2026-12-31T00:00:00Z',
                  }),
              };
            }
            if (path[0] === 'tasks' && path[1] === 'list') {
              return { queryKey: path, queryFn: () => Promise.resolve([]) };
            }
            if (path[0] === 'inbox' && path[1] === 'list') {
              return { queryKey: path, queryFn: () => Promise.resolve([]) };
            }
            if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'list') {
              return { queryKey: path, queryFn: () => Promise.resolve([]) };
            }
            return { queryKey: path, queryFn: () => Promise.resolve({}) };
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    fetchStreamTicket: vi.fn(async () => 'ticket'),
  };
});

// Install scoped DOM before loading react-dom/client so React 19 tracks input/change events.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { VyWorkspacePage } = await import('../src/routes/vy-workspace.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { clearShellChromeCache } = await import('../src/lib/shell-cache.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function changeSelect(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function makeDefaultChannels(): VyChannelView[] {
  return [
    {
      id: CHANNEL_FINANCE_ID,
      name: 'Chot so thang',
      scopeApp: 'finance',
      scopeProjectId: null,
      archivedAt: null,
      threadCount: 1,
      createdAt: '2026-12-28T08:00:00Z',
      updatedAt: '2026-12-28T08:00:00Z',
    },
    {
      id: CHANNEL_SALES_ID,
      name: 'Khach hang lon',
      scopeApp: null,
      scopeProjectId: PROJECT_ALPHA_ID,
      archivedAt: null,
      threadCount: 0,
      createdAt: '2026-12-28T09:00:00Z',
      updatedAt: '2026-12-28T09:00:00Z',
    },
  ];
}

function makeDefaultThreads() {
  return [
    {
      id: THREAD_FINANCE_ID,
      coworkerKey: 'gm' as const,
      externalAgentId: 'ext-gm',
      externalSessionId: 'sess-fin',
      title: 'Kiem tra hoa don T12',
      archivedAt: null,
      pinnedAt: null,
      taskId: null,
      proposalId: null,
      channelId: CHANNEL_FINANCE_ID,
      createdAt: '2026-12-28T08:00:00Z',
      updatedAt: '2026-12-28T08:30:00Z',
    },
    {
      id: THREAD_GENERAL_ID,
      coworkerKey: 'gm' as const,
      externalAgentId: 'ext-gm',
      externalSessionId: 'sess-gen',
      title: 'Hoi dap chung',
      archivedAt: null,
      pinnedAt: null,
      taskId: null,
      proposalId: null,
      channelId: null,
      createdAt: '2026-12-28T07:00:00Z',
      updatedAt: '2026-12-28T07:30:00Z',
    },
  ];
}

function makeDefaultActivities(): VyActivityItem[] {
  return [
    {
      id: `task:${CHANNEL_FINANCE_ID}:1`,
      subjectType: 'task',
      subjectId: '01950000-0000-7000-8000-00000000e101',
      group: 'active',
      lifecycleStatus: 'working',
      title: 'Doi chieu so cai T12',
      coworkerKey: 'finance',
      coworkerName: 'Ly',
      updatedAt: '2026-12-29T01:00:00Z',
      hasProposal: false,
      inspectable: true,
    },
    {
      id: 'task:general:2',
      subjectType: 'task',
      subjectId: '01950000-0000-7000-8000-00000000e102',
      group: 'active',
      lifecycleStatus: 'started',
      title: 'Chuan bi hop giao ban',
      coworkerKey: 'gm',
      coworkerName: 'Vy',
      updatedAt: '2026-12-29T00:30:00Z',
      hasProposal: false,
      inspectable: true,
    },
  ];
}

function makeDefaultOutputs(): VyOutputItem[] {
  return [
    {
      id: 'attachment:att-1',
      kind: 'attachment',
      title: 'hoa-don-ncc.pdf',
      subtitle: 'application/pdf',
      contentType: 'application/pdf',
      sizeBytes: 245760,
      status: 'attached',
      extractionStatus: 'ready',
      suggestedWorkflows: ['finance_inbox'],
      threadId: THREAD_FINANCE_ID,
      channelId: CHANNEL_FINANCE_ID,
      proposalId: null,
      proposalKind: null,
      coworkerKey: 'gm',
      coworkerName: 'Vy',
      deepLink: null,
      aiGenerated: false,
      createdAt: '2026-12-29T01:00:00Z',
      updatedAt: '2026-12-29T01:00:00Z',
    },
    {
      id: `proposal:${PROPOSAL_ID}`,
      kind: 'proposal_draft',
      title: 'But toan nhap kho ABC',
      subtitle: 'finance.journal.post',
      contentType: null,
      sizeBytes: null,
      status: 'pending',
      extractionStatus: null,
      suggestedWorkflows: [],
      threadId: THREAD_FINANCE_ID,
      channelId: CHANNEL_FINANCE_ID,
      proposalId: PROPOSAL_ID,
      proposalKind: 'finance.journal.post',
      coworkerKey: 'finance',
      coworkerName: 'Ly',
      deepLink: `/inbox/${PROPOSAL_ID}`,
      aiGenerated: true,
      createdAt: '2026-12-29T01:10:00Z',
      updatedAt: '2026-12-29T01:10:00Z',
    },
    {
      id: 'proposal:unsafe-link-draft',
      kind: 'proposal_draft',
      title: 'Tai lieu ngoai kenh',
      subtitle: 'crm.quote.create',
      contentType: null,
      sizeBytes: null,
      status: 'approved',
      extractionStatus: null,
      suggestedWorkflows: [],
      threadId: null,
      channelId: null,
      proposalId: null,
      proposalKind: 'crm.quote.create',
      coworkerKey: 'sales',
      coworkerName: 'Dy',
      deepLink: 'https://evil.example/phish',
      aiGenerated: false,
      createdAt: '2026-12-29T00:00:00Z',
      updatedAt: '2026-12-29T00:00:00Z',
    },
  ];
}

describe('VyWorkspacePage Slice 4 - Topic Channels & Outputs Tab (#13588)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.slug = 'org-alpha';
    state.canUseVy = true;
    state.aiOn = true;
    state.meterAiOn = null;
    state.orgRole = 'owner';
    state.installedModules = ['finance', 'projects'];
    state.channels = makeDefaultChannels();
    state.threads = makeDefaultThreads();
    state.activityItems = makeDefaultActivities();
    state.outputItems = makeDefaultOutputs();
    state.listThreadsCalls = [];
    state.createThreadCalls = [];
    state.activityListCalls = [];
    state.outputsListCalls = [];
    state.channelCreateCalls = [];
    state.channelUpdateCalls = [];
    state.channelArchiveCalls = [];
    state.channelAssignThreadCalls = [];
    state.streamMessageCalls = [];
    state.activityDetailLinkedThreadId = null;
    clearShellChromeCache();
    setActiveLocale('vi');
  });

  afterEach(async () => {
    clearShellChromeCache();
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  async function flushTicks(count = 15): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  async function mountPage(
    locale: 'vi' | 'en' = 'vi',
    viewportWidth = 1440,
  ): Promise<{ body: FakeDomNode; container: FakeDomNode; rerender: () => Promise<void> }> {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.window as unknown as { innerWidth: number }).innerWidth = viewportWidth;
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const renderNode = () => (
      <QueryClientProvider client={state.qc}>
        <I18nProvider>
          <VyWorkspacePage />
        </I18nProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(renderNode());
    });
    await flushTicks(25);
    return {
      body,
      container,
      rerender: async () => {
        await act(async () => {
          root.render(renderNode());
        });
        await flushTicks(20);
      },
    };
  }

  it('lists channels with scope badges, filters threads/activity/outputs by channelId, passes channelId on new thread, and resets via Xem tat ca', async () => {
    const { container } = await mountPage('vi', 1440);

    // Both channels render with their scope badges (app + project).
    const financeChannelBtn = container.querySelector(`[data-testid="vy-sidebar-channel-${CHANNEL_FINANCE_ID}"]`)!;
    const salesChannelBtn = container.querySelector(`[data-testid="vy-sidebar-channel-${CHANNEL_SALES_ID}"]`)!;
    expect(financeChannelBtn).not.toBeNull();
    expect(salesChannelBtn).not.toBeNull();
    expect(financeChannelBtn.getAttribute('aria-pressed')).toBe('false');
    expect(container.querySelector(`[data-testid="vy-channel-scope-${CHANNEL_FINANCE_ID}"]`)?.textContent).toBe('Kế toán');
    expect(container.querySelector(`[data-testid="vy-channel-scope-${CHANNEL_SALES_ID}"]`)?.textContent).toBe('Project Alpha');

    // Initially unfiltered: both threads and both activities visible.
    expect(container.querySelector(`[data-testid="vy-sidebar-thread-${THREAD_FINANCE_ID}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="vy-sidebar-thread-${THREAD_GENERAL_ID}"]`)).not.toBeNull();
    expect(container.textContent).toContain('Chuan bi hop giao ban');

    // Select Finance channel.
    await act(async () => {
      clickNode(financeChannelBtn);
    });
    await flushTicks(20);

    expect(container.querySelector(`[data-testid="vy-sidebar-channel-${CHANNEL_FINANCE_ID}"]`)?.getAttribute('aria-pressed')).toBe('true');
    expect(state.listThreadsCalls.some((c) => c.channelId === CHANNEL_FINANCE_ID)).toBe(true);
    expect(state.activityListCalls.some((c) => c?.channelId === CHANNEL_FINANCE_ID)).toBe(true);
    expect(state.outputsListCalls.some((c) => c?.channelId === CHANNEL_FINANCE_ID)).toBe(true);

    // Filtered thread list shows only the channel's thread; right rail shows active channel banner & scoped activity.
    expect(container.querySelector(`[data-testid="vy-sidebar-thread-${THREAD_FINANCE_ID}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="vy-sidebar-thread-${THREAD_GENERAL_ID}"]`)).toBeNull();
    expect(container.querySelector('[data-testid="vy-rail-channel-banner"]')?.textContent).toContain('Chot so thang');
    expect(container.textContent).toContain('Doi chieu so cai T12');
    expect(container.textContent).not.toContain('Chuan bi hop giao ban');

    // Starting a new thread while channel is active passes channelId to createThread.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-sidebar-new-thread"]')!);
    });
    await flushTicks(10);
    const composer = container.querySelector('[data-testid="coworker-chat-input"]')!;
    await act(async () => {
      typeInput(composer, 'Tong hop hoa don dau vao');
    });
    await act(async () => {
      composer.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        shiftKey: false,
        isComposing: false,
        keyCode: 13,
        bubbles: true,
        cancelable: true,
      });
    });
    await flushTicks(20);
    expect(state.createThreadCalls.some((c) => c.channelId === CHANNEL_FINANCE_ID)).toBe(true);

    // One-click "Xem tat ca" clears channel filter across threads, activity, and outputs.
    const resetCallsBefore = {
      threads: state.listThreadsCalls.length,
      outputs: state.outputsListCalls.length,
    };
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-channel-reset-all"]')!);
    });
    await flushTicks(20);

    expect(container.querySelector('[data-testid="vy-channel-reset-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="vy-rail-channel-banner"]')).toBeNull();
    expect(container.querySelector(`[data-testid="vy-sidebar-thread-${THREAD_GENERAL_ID}"]`)).not.toBeNull();
    // Unfiltered activity and outputs are restored cleanly (served from fresh unfiltered cache or refetched).
    expect(container.textContent).toContain('Chuan bi hop giao ban');
    expect(container.textContent).toContain('Doi chieu so cai T12');
    expect(state.outputsListCalls.slice(resetCallsBefore.outputs).some((c) => c?.channelId === undefined)).toBe(true);
    expect(state.listThreadsCalls.length).toBeGreaterThanOrEqual(resetCallsBefore.threads);
  });

  it('creates, renames, archives channels and assigns/unassigns a thread to a channel', async () => {
    const { body, container } = await mountPage('vi', 1440);

    // 1. Create a channel via dialog.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-sidebar-create-channel"]')!);
    });
    await flushTicks(10);
    const createDialog = body.querySelector('[data-testid="vy-channel-create-dialog"]')!;
    expect(createDialog).not.toBeNull();
    const nameInput = createDialog.querySelector('[data-testid="vy-channel-name-input"]')!;
    const appSelect = createDialog.querySelector('[data-testid="vy-channel-scope-app-select"]')!;
    await act(async () => {
      typeInput(nameInput, 'Tuyen dung Q1');
      changeSelect(appSelect, 'hr');
    });
    await act(async () => {
      createDialog.querySelector('[data-testid="vy-channel-form"]')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
    });
    await flushTicks(20);
    expect(state.channelCreateCalls).toHaveLength(1);
    expect(state.channelCreateCalls[0]).toEqual({
      name: 'Tuyen dung Q1',
      scopeApp: 'hr',
      scopeProjectId: null,
    });
    expect(container.textContent).toContain('Tuyen dung Q1');

    // 2. Rename an existing channel.
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-channel-rename-${CHANNEL_FINANCE_ID}"]`)!);
    });
    await flushTicks(10);
    const editDialog = body.querySelector('[data-testid="vy-channel-edit-dialog"]')!;
    expect(editDialog).not.toBeNull();
    await act(async () => {
      typeInput(editDialog.querySelector('[data-testid="vy-channel-name-input"]')!, 'Chot so quy 4');
    });
    await act(async () => {
      editDialog.querySelector('[data-testid="vy-channel-form"]')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
    });
    await flushTicks(20);
    expect(state.channelUpdateCalls).toHaveLength(1);
    expect(state.channelUpdateCalls[0]).toMatchObject({
      channelId: CHANNEL_FINANCE_ID,
      name: 'Chot so quy 4',
    });

    // 3. Assign an existing general thread into a channel, then unassign it.
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-sidebar-assign-channel-${THREAD_GENERAL_ID}"]`)!);
    });
    await flushTicks(5);
    const assignSelect = container.querySelector(`[data-testid="vy-thread-channel-select-${THREAD_GENERAL_ID}"]`)!;
    expect(assignSelect).not.toBeNull();
    await act(async () => {
      changeSelect(assignSelect, CHANNEL_SALES_ID);
    });
    await flushTicks(15);
    expect(state.channelAssignThreadCalls[0]).toEqual({
      threadId: THREAD_GENERAL_ID,
      channelId: CHANNEL_SALES_ID,
    });

    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-sidebar-assign-channel-${THREAD_GENERAL_ID}"]`)!);
    });
    await flushTicks(5);
    const unassignSelect = container.querySelector(`[data-testid="vy-thread-channel-select-${THREAD_GENERAL_ID}"]`)!;
    expect(unassignSelect).not.toBeNull();
    await act(async () => {
      changeSelect(unassignSelect, '');
    });
    await flushTicks(15);
    expect(state.channelAssignThreadCalls[1]).toEqual({
      threadId: THREAD_GENERAL_ID,
      channelId: null,
    });

    // 4. Select Finance channel, then archive it -> clears active channel selection cleanly.
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-sidebar-channel-${CHANNEL_FINANCE_ID}"]`)!);
    });
    await flushTicks(10);
    expect(container.querySelector('[data-testid="vy-rail-channel-banner"]')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-channel-archive-${CHANNEL_FINANCE_ID}"]`)!);
    });
    await flushTicks(10);
    expect(body.querySelector('[data-testid="vy-channel-archive-dialog"]')).not.toBeNull();
    await act(async () => {
      clickNode(body.querySelector('[data-testid="vy-channel-archive-confirm"]')!);
    });
    await flushTicks(20);
    expect(state.channelArchiveCalls).toEqual([{ channelId: CHANNEL_FINANCE_ID }]);
    expect(container.querySelector(`[data-testid="vy-sidebar-channel-${CHANNEL_FINANCE_ID}"]`)).toBeNull();
    expect(container.querySelector('[data-testid="vy-rail-channel-banner"]')).toBeNull();
  });

  it('switches right panel between Activity and Outputs, renders attachments & drafts with safe links, opens proposal drawer, and works with AI off', async () => {
    const { container } = await mountPage('vi', 1440);

    // Switch right panel to Outputs tab.
    const outputsTabBtn = container.querySelector('[data-testid="vy-right-panel-tab-outputs"]')!;
    expect(outputsTabBtn).not.toBeNull();
    expect(outputsTabBtn.textContent).toContain('Đầu ra');
    await act(async () => {
      clickNode(outputsTabBtn);
    });
    await flushTicks(15);

    expect(container.querySelector('[data-testid="vy-outputs-tab"]')).not.toBeNull();
    const text = container.textContent ?? '';
    expect(text).toContain('hoa-don-ncc.pdf');
    expect(text).toContain('240 KB');
    expect(text).toContain('But toan nhap kho ABC');
    // Read-only coworker attribution only; never any "Hoi <name>" coworker chatbot button.
    expect(text).not.toContain('Hỏi Ly');
    expect(text).not.toContain('Hỏi Dy');
    expect(text).not.toContain('Hỏi Uy');

    // Validated deepLink renders a router Link; unsafe external URL is dropped cleanly.
    const safeLink = container.querySelector(`[data-testid="vy-output-link-proposal:${PROPOSAL_ID}"]`);
    expect(safeLink).not.toBeNull();
    expect(safeLink?.getAttribute('href')).toBe(`/org-alpha/inbox/${PROPOSAL_ID}`);
    expect(container.querySelector('[data-testid="vy-output-link-proposal:unsafe-link-draft"]')).toBeNull();

    // Filter outputs to attachments only.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-outputs-filter-attachment"]')!);
    });
    await flushTicks(15);
    expect(state.outputsListCalls.some((c) => c?.kind === 'attachment')).toBe(true);
    expect(container.querySelectorAll('[data-testid="vy-output-item-attachment"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="vy-output-item-proposal_draft"]')).toHaveLength(0);

    // Switch back to all and inspect proposal in Mode B drawer (human approval gate, no auto-approve).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-outputs-filter-all"]')!);
    });
    await flushTicks(15);
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-output-inspect-${PROPOSAL_ID}"]`)!);
    });
    await flushTicks(20);
    expect(container.querySelector('[data-testid="vy-activity-drawer"]')).not.toBeNull();

    // Back returns to right panel on Outputs tab.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-activity-drawer-back"]')!);
    });
    await flushTicks(10);
    expect(container.querySelector('[data-testid="vy-outputs-tab"]')).not.toBeNull();

    // Works cleanly with AI off for non-AI attachments and documents.
    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.aiOn = false;
    state.canUseVy = false;
    state.outputItems = [makeDefaultOutputs()[0]!];
    const aiOffMount = await mountPage('en', 1440);
    const enOutputsTab = aiOffMount.container.querySelector('[data-testid="vy-right-panel-tab-outputs"]')!;
    expect(enOutputsTab.textContent).toContain('Outputs');
    await act(async () => {
      clickNode(enOutputsTab);
    });
    await flushTicks(15);
    expect(aiOffMount.container.querySelector('[data-testid="vy-outputs-tab"]')).not.toBeNull();
    expect(aiOffMount.container.textContent).toContain('hoa-don-ncc.pdf');
  });

  it('supports Activity/Outputs switch inside mobile sheet at 375px with 44px touch targets and resets channel & tab on org switch', async () => {
    const { body, container, rerender } = await mountPage('vi', 375);

    // Open right mobile sheet and switch to Outputs tab.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-mobile-rail-trigger"]')!);
    });
    await flushTicks(15);
    const mobileOutputsTab = body.querySelector('[data-testid="vy-right-panel-tab-outputs"]')!;
    expect(mobileOutputsTab).not.toBeNull();
    expect(mobileOutputsTab.getAttribute('class')).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(mobileOutputsTab);
    });
    await flushTicks(15);
    expect(body.querySelector('[data-testid="vy-outputs-tab"]')).not.toBeNull();

    // Switch back to desktop to verify org-switch resets selectedChannelId and rightPanelTab cleanly.
    await domHarness.teardownScopedDom();
    state.qc.clear();
    const desktop = await mountPage('vi', 1440);
    await act(async () => {
      clickNode(desktop.container.querySelector(`[data-testid="vy-sidebar-channel-${CHANNEL_FINANCE_ID}"]`)!);
      clickNode(desktop.container.querySelector('[data-testid="vy-right-panel-tab-outputs"]')!);
    });
    await flushTicks(15);
    expect(desktop.container.querySelector('[data-testid="vy-outputs-channel-banner"]')).not.toBeNull();

    // Simulate navigating to another organization (org-beta).
    state.slug = 'org-beta';
    await desktop.rerender();

    // Active channel banner and Outputs tab are reset cleanly with zero cross-org stale state.
    expect(desktop.container.querySelector('[data-testid="vy-outputs-tab"]')).toBeNull();
    expect(desktop.container.querySelector('[data-testid="vy-rail-channel-banner"]')).toBeNull();
    expect(desktop.container.querySelector('[data-testid="vy-right-panel-tab-activity"]')?.getAttribute('aria-checked')).toBe('true');
    // Keep unused rerender reference clean for mobile mount.
    expect(typeof rerender).toBe('function');
  });

  it('clears active channel filter before streaming when replying to a linked thread outside the selected channel', async () => {
    state.activityDetailLinkedThreadId = THREAD_GENERAL_ID;
    const { container } = await mountPage('vi', 1440);

    // Select Finance channel (whose thread list only contains THREAD_FINANCE_ID, not THREAD_GENERAL_ID).
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-sidebar-channel-${CHANNEL_FINANCE_ID}"]`)!);
    });
    await flushTicks(20);
    expect(container.querySelector(`[data-testid="vy-sidebar-channel-${CHANNEL_FINANCE_ID}"]`)?.getAttribute('aria-pressed')).toBe('true');

    // Open the Finance-scoped activity item whose linkedThreadId is THREAD_GENERAL_ID (outside the channel).
    const taskBtn = container.querySelector(`[data-vy-rail-item-id="task:${CHANNEL_FINANCE_ID}:1"]`)!;
    expect(taskBtn).not.toBeNull();
    await act(async () => {
      clickNode(taskBtn);
    });
    await flushTicks(20);
    expect(container.querySelector('[data-testid="vy-activity-drawer"]')).not.toBeNull();

    // Submit a Reply-to-task message via Vy.
    const replyInput = container.querySelector('[data-testid="vy-activity-reply-input"]')!;
    expect(replyInput).not.toBeNull();
    await act(async () => {
      typeInput(replyInput, 'Kiem tra lai chung tu giup anh');
    });
    await act(async () => {
      container.querySelector('[data-testid="vy-activity-reply-form"]')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
    });
    await flushTicks(25);

    // Channel filter cleared cleanly before streaming, stream completed without abort, and no error shown.
    expect(state.streamMessageCalls).toHaveLength(1);
    expect(state.streamMessageCalls[0]).toMatchObject({
      threadId: THREAD_GENERAL_ID,
      aborted: false,
    });
    expect(container.querySelector('[data-testid="vy-activity-reply-error"]')).toBeNull();
    expect(container.querySelector('[data-testid="vy-channel-reset-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector(`[data-testid="vy-sidebar-thread-${THREAD_GENERAL_ID}"]`)?.getAttribute('aria-current')).toBe('true');
  });

  it('replies to a task through Vy on a phone when the relay is on and the legacy meter is off, as on desktop (#13623)', async () => {
    state.meterAiOn = false;
    state.activityDetailLinkedThreadId = THREAD_GENERAL_ID;
    const { body, container } = await mountPage('vi', 375);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-mobile-rail-trigger"]')!);
    });
    await flushTicks(15);
    await act(async () => {
      clickNode(body.querySelector(`[data-vy-rail-item-id="task:${CHANNEL_FINANCE_ID}:1"]`)!);
    });
    await flushTicks(20);

    await act(async () => {
      typeInput(body.querySelector('[data-testid="vy-activity-reply-input"]')!, 'Kiem tra lai chung tu');
    });
    await act(async () => {
      body.querySelector('[data-testid="vy-activity-reply-form"]')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
    });
    await flushTicks(25);
    expect(state.streamMessageCalls).toHaveLength(1);
    expect(state.streamMessageCalls[0]).toMatchObject({ threadId: THREAD_GENERAL_ID, aborted: false });
  });

  it('omits unchanged scopeProjectId when renaming a channel whose linked project is not in projects.list', async () => {
    const HIDDEN_PROJECT_ID = '01950000-0000-7000-8000-00000000p999';
    state.channels = [
      {
        id: CHANNEL_SALES_ID,
        name: 'Du an cu',
        scopeApp: null,
        scopeProjectId: HIDDEN_PROJECT_ID,
        archivedAt: null,
        threadCount: 0,
        createdAt: '2026-12-28T09:00:00Z',
        updatedAt: '2026-12-28T09:00:00Z',
      },
    ];
    const { body, container } = await mountPage('vi', 1440);

    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-channel-rename-${CHANNEL_SALES_ID}"]`)!);
    });
    await flushTicks(10);
    const editDialog = body.querySelector('[data-testid="vy-channel-edit-dialog"]')!;
    expect(editDialog).not.toBeNull();
    await act(async () => {
      typeInput(editDialog.querySelector('[data-testid="vy-channel-name-input"]')!, 'Du an doi ten');
    });
    await act(async () => {
      editDialog.querySelector('[data-testid="vy-channel-form"]')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
    });
    await flushTicks(15);

    expect(state.channelUpdateCalls).toHaveLength(1);
    expect(state.channelUpdateCalls[0]).toEqual({
      channelId: CHANNEL_SALES_ID,
      name: 'Du an doi ten',
    });
    expect('scopeProjectId' in (state.channelUpdateCalls[0] as Record<string, unknown>)).toBe(false);
  });
});
