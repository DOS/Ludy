// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM route tests verifying MailPage hover/focus-intent prefetching, top-2 idle warming,
// privacy boundaries, invalidation on mutations/mailbox switch, and MailThreadList accessibility (#14292).
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MailFolderView,
  MailMailboxView,
  MailThreadDetailView,
  MailThreadListResult,
  MailThreadSummaryView,
} from '@ludy/kernel-contract';
import type { MailWorkspaceProps } from '../src/components/mail/mail-workspace.tsx';
import { MailThreadList } from '../src/components/mail/mail-thread-list.tsx';
import { invalidateAllMailPrefetch, MAIL_PREFETCH_TTL_MS } from '../src/lib/mail-prefetch.ts';
import { ROUTE_PREFETCH_DELAY_MS } from '../src/lib/route-prefetch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MB_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MB_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const F_INBOX_1 = 'f1111111-1111-4111-8111-111111111111';
const F_INBOX_2 = 'f2222222-2222-4222-8222-222222222222';
const T_1 = '11111111-1111-4111-8111-111111111111';
const T_2 = '22222222-2222-4222-8222-222222222222';
const T_3 = '33333333-3333-4333-8333-333333333333';
const T_4 = '44444444-4444-4444-8444-444444444444';

const routeMockState = vi.hoisted(() => ({
  slug: 'acme',
  search: {} as Record<string, unknown>,
  navigate: vi.fn<(opts: { search?: Record<string, unknown>; replace?: boolean }) => void>(),
  back: vi.fn(),
}));

const apiMockState = vi.hoisted(() => ({
  mailboxes: [] as MailMailboxView[],
  foldersByMailbox: {} as Record<string, MailFolderView[]>,
  threadsByMailbox: {} as Record<string, MailThreadSummaryView[]>,
  threadGetCalls: [] as string[],
  failThreadIds: new Set<string>(),
  previewTicketCalls: [] as string[],
  attachmentDownloadCalls: [] as string[],
  deferThreadList: false,
  pendingThreadListResolvers: [] as Array<() => void>,
}));

const workspaceCapture = vi.hoisted(() => ({
  latest: null as MailWorkspaceProps | null,
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: routeMockState.slug }),
  useSearch: () => routeMockState.search,
  useNavigate: () => (opts: { search?: Record<string, unknown>; replace?: boolean }) => {
    routeMockState.navigate(opts);
    if (opts.search) {
      routeMockState.search = { ...opts.search };
    }
  },
  useRouter: () => ({ history: { back: routeMockState.back } }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: MockQueryClient } = await import('@tanstack/react-query');
  const qc = new MockQueryClient({ defaultOptions: { queries: { retry: false } } });
  const makeQuery = <TInput, TResult>(name: string, fn: (input: TInput) => Promise<TResult>) => ({
    key: () => ['mail', name] as const,
    queryOptions: (opts: { input: TInput }) => ({
      queryKey: ['mail', name, opts.input] as const,
      queryFn: () => fn(opts.input),
    }),
  });
  return {
    queryClient: qc,
    getCurrentOrg: () => routeMockState.slug,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    isTrustedMailPreviewUrl: () => true,
    clientForOrg: () => ({}),
    client: {
      mail: {
        threadList: () => Promise.resolve({ items: [], nextCursor: null }),
        threadGet: ({ threadId }: { threadId: string }) => {
          apiMockState.threadGetCalls.push(threadId);
          return Promise.resolve({
            thread: makeThread(threadId, MB_1),
            messages: [],
          });
        },
        threadMove: ({ threadId }: { threadId: string }) =>
          Promise.resolve(makeThread(threadId, MB_1)),
        draftDiscard: () => Promise.resolve(null),
        threadMarkRead: ({ threadId }: { threadId: string }) =>
          Promise.resolve(makeThread(threadId, MB_1, { unreadCount: 0 })),
        threadSetFlagged: ({ threadId, flagged }: { threadId: string; flagged: boolean }) =>
          Promise.resolve(makeThread(threadId, MB_1, { isFlagged: flagged })),
        threadSetImportant: ({ threadId, important }: { threadId: string; important: boolean }) =>
          Promise.resolve(makeThread(threadId, MB_1, { isImportant: important })),
        mailboxSyncNow: () => Promise.resolve({ mailboxId: MB_1, queued: true }),
        mailboxConnectSandbox: () => Promise.reject(new Error('unused')),
        messagePreviewTicket: ({ messageId }: { messageId: string }) => {
          apiMockState.previewTicketCalls.push(messageId);
          return Promise.reject(new Error('must not be called during prefetch'));
        },
        draftSave: () => Promise.reject(new Error('unused')),
        messageSend: () => Promise.reject(new Error('unused')),
        messageResendAmbiguous: () => Promise.reject(new Error('unused')),
        aiSummarizeThread: () => Promise.reject(new Error('unused')),
        aiDraftReply: () => Promise.reject(new Error('unused')),
        attachmentDownload: ({ attachmentId }: { attachmentId: string }) => {
          apiMockState.attachmentDownloadCalls.push(attachmentId);
          return Promise.reject(new Error('must not be called during prefetch'));
        },
        crossAppSendAttachmentToFinance: () => Promise.reject(new Error('unused')),
        crossAppListThreadLinks: () => Promise.resolve([]),
      },
    },
    orpc: {
      me: {
        get: {
          queryOptions: () => ({
            queryKey: ['me', 'get'] as const,
            queryFn: () =>
              Promise.resolve({
                userId: 'user-1',
                email: 'owner@acme.test',
                displayName: 'Owner',
                orgs: [{ slug: 'acme', role: 'owner' }],
              }),
          }),
        },
      },
      org: {
        get: {
          queryOptions: () => ({
            queryKey: ['org', 'get'] as const,
            queryFn: () => Promise.resolve({ role: 'owner', members: [] }),
          }),
        },
      },
      crm: {
        contacts: {
          list: {
            queryOptions: (opts: { input: unknown }) => ({
              queryKey: ['crm', 'contacts', 'list', opts.input] as const,
              queryFn: () => Promise.resolve({ items: [] }),
            }),
          },
        },
      },
      mail: {
        providerStatus: makeQuery('providerStatus', async () => ({ sandboxAvailable: true })),
        mailboxList: makeQuery('mailboxList', async () => apiMockState.mailboxes),
        folderList: makeQuery<{ mailboxId: string }, MailFolderView[]>(
          'folderList',
          async ({ mailboxId }) => apiMockState.foldersByMailbox[mailboxId] ?? [],
        ),
        threadList: makeQuery<{ mailboxId?: string }, MailThreadListResult>(
          'threadList',
          async (input) => {
            if (apiMockState.deferThreadList) {
              await new Promise<void>((resolve) => {
                apiMockState.pendingThreadListResolvers.push(resolve);
              });
            }
            return {
              items: apiMockState.threadsByMailbox[input.mailboxId ?? MB_1] ?? [],
              nextCursor: null,
            };
          },
        ),
        threadGet: makeQuery<{ threadId: string }, MailThreadDetailView>(
          'threadGet',
          async ({ threadId }) => {
            apiMockState.threadGetCalls.push(threadId);
            if (apiMockState.failThreadIds.has(threadId)) {
              throw new Error('TEMPORARY_NETWORK_ERROR');
            }
            const mb = apiMockState.threadsByMailbox[MB_2]?.some((t) => t.id === threadId) ? MB_2 : MB_1;
            return {
              thread: makeThread(threadId, mb),
              messages: [],
            };
          },
        ),
        threadLinks: makeQuery('threadLinks', async () => []),
        attachmentList: {
          key: () => ['mail', 'attachmentList'] as const,
          infiniteOptions: (opts: {
            initialPageParam: unknown;
            getNextPageParam: (page: unknown[]) => unknown;
          }) => ({
            queryKey: ['mail', 'attachmentList'] as const,
            queryFn: () => Promise.resolve([]),
            initialPageParam: opts.initialPageParam,
            getNextPageParam: opts.getNextPageParam,
          }),
        },
      },
    },
  };
});

vi.mock('../src/lib/ai-availability.ts', () => ({ useAiAvailability: () => ({ status: 'off' }) }));
vi.mock('../src/lib/app-rail-prefs.ts', () => ({
  useAppRailHidden: () => ({ hiddenSet: new Set<string>(), toggle: vi.fn() }),
}));
vi.mock('../src/lib/app-rail-pins-context.tsx', () => ({
  useAppRailPinControl: () => ({ unpinItem: vi.fn() }),
}));
vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ aiEnabled: false }) }));
vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));
vi.mock('../src/lib/attachments.ts', () => ({ uploadMailDraftAttachment: vi.fn() }));
vi.mock('../src/lib/cross-app-modules.ts', () => ({
  useCrmAppEnabled: () => false,
  useFinanceAppEnabled: () => false,
  useMessengerAppEnabled: () => false,
  useProjectsAppEnabled: () => false,
}));
vi.mock('../src/components/mail/mail-workspace.tsx', () => ({
  MailWorkspace: (props: MailWorkspaceProps) => {
    workspaceCapture.latest = props;
    return null;
  },
}));
vi.mock('../src/components/mail/mail-settings-dialog.tsx', () => ({ MailSettingsDialog: () => null }));
vi.mock('../src/components/mail-hosted-domains.tsx', () => ({ MailHostedDomainsCard: () => null }));
vi.mock('../src/components/mail/mail-cross-app-dialogs.tsx', () => ({
  MailCreateTaskDialog: () => null,
  MailForwardToChatDialog: () => null,
  MailLinkCrmDialog: () => null,
  MailThreadLinksStrip: () => null,
}));
vi.mock('../src/components/mail/mail-attachment-preview.tsx', () => ({
  MailAttachmentPreviewDialog: () => null,
  base64ToBytes: () => new Uint8Array(),
  classifyAttachmentPreview: () => 'download_only',
  verifyAttachmentMagicBytes: () => true,
}));
vi.mock('../src/components/mail/mail-recipient-search.tsx', () => ({
  MailRecipientSearchProvider: ({ children }: { children?: ReactNode }) => children ?? null,
}));
vi.mock('../src/components/ui.tsx', () => ({
  PageSkeleton: () => null,
  ScreenTitle: () => null,
}));
vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, closeLabel: _closeLabel, ...rest }: Props) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? h('div', null, children) : null),
    DialogContent: pass('div'),
    DialogHeader: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('div'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MailPage } = await import('../src/routes/mail.tsx');
const { queryClient: mockQueryClient } = await import('../src/lib/api.ts');

function makeMailbox(id: string, email: string): MailMailboxView {
  return {
    id,
    scope: 'private',
    ownerUserId: 'user-1',
    provider: 'sandbox',
    emailAddress: email,
    displayName: email,
    signatureMarkdown: '',
    autoAiTriageEnabled: false,
    imapHost: null,
    imapPort: null,
    smtpHost: null,
    smtpPort: null,
    status: 'active',
    lastSyncedAt: '2026-12-20T10:00:00.000Z',
    callerRole: 'owner',
    createdAt: '2026-12-20T09:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z',
  };
}

function makeFolder(id: string, mailboxId: string): MailFolderView {
  return {
    id,
    mailboxId,
    providerFolderId: 'INBOX',
    kind: 'inbox',
    name: 'Inbox',
    unreadCount: 2,
    sortOrder: 0,
    createdAt: '2026-12-20T09:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z',
  };
}

function makeThread(
  id: string,
  mailboxId: string,
  overrides: Partial<MailThreadSummaryView> = {},
): MailThreadSummaryView {
  return {
    id,
    mailboxId,
    providerThreadId: `prov-${id}`,
    subject: `Subject ${id.slice(0, 4)}`,
    snippet: 'Snippet text',
    participants: [{ email: 'sender@example.com', name: 'Sender' }],
    lastMessageAt: '2026-12-20T10:00:00.000Z',
    messageCount: 1,
    unreadCount: 1,
    isFlagged: false,
    isImportant: false,
    hasAttachments: false,
    hasInvoiceCandidate: false,
    labels: [],
    privateDraftAuthorUserId: null,
    createdAt: '2026-12-20T09:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z',
    ...overrides,
  };
}

async function flush() {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
}

describe('MailPage prefetch wiring and MailThreadList handlers (#14292)', () => {
  let dom: ReturnType<typeof createScopedDomHarness>;
  let root: ReturnType<typeof createRoot> | null = null;
  let idleCallbacks: Array<() => void> = [];

  beforeEach(() => {
    vi.useFakeTimers();
    idleCallbacks = [];
    dom = createScopedDomHarness();
    dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).visibilityState = 'visible';
    (globalThis.window as unknown as Record<string, unknown>).requestIdleCallback = (cb: () => void) => {
      idleCallbacks.push(cb);
      return idleCallbacks.length;
    };
    (globalThis.window as unknown as Record<string, unknown>).cancelIdleCallback = () => undefined;
    vi.stubGlobal('navigator', { connection: { saveData: false, effectiveType: '4g' } });

    mockQueryClient.clear();
    invalidateAllMailPrefetch();
    routeMockState.slug = 'acme';
    routeMockState.search = { mailbox: MB_1, thread: T_1 };
    routeMockState.navigate.mockClear();
    apiMockState.threadGetCalls = [];
    apiMockState.failThreadIds.clear();
    apiMockState.previewTicketCalls = [];
    apiMockState.attachmentDownloadCalls = [];
    apiMockState.deferThreadList = false;
    apiMockState.pendingThreadListResolvers = [];
    apiMockState.mailboxes = [makeMailbox(MB_1, 'a@acme.test'), makeMailbox(MB_2, 'b@acme.test')];
    apiMockState.foldersByMailbox = {
      [MB_1]: [makeFolder(F_INBOX_1, MB_1)],
      [MB_2]: [makeFolder(F_INBOX_2, MB_2)],
    };
    apiMockState.threadsByMailbox = {
      [MB_1]: [
        makeThread(T_1, MB_1),
        makeThread(T_2, MB_1),
        makeThread(T_3, MB_1),
        makeThread(T_4, MB_1),
      ],
      [MB_2]: [],
    };
    workspaceCapture.latest = null;
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    invalidateAllMailPrefetch();
    mockQueryClient.clear();
    await dom.teardownScopedDom();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function mountMailPage() {
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <IntlProvider locale="vi" messages={{ ludyMail: {} }}>
          <QueryClientProvider client={mockQueryClient}>
            <MailPage />
          </QueryClientProvider>
        </IntlProvider>,
      );
      await flush();
    });
    await act(async () => {
      await flush();
    });
  }

  it('idle-warms top 2 unopened threads, debounces hover intent, and never calls preview tickets or downloads', async () => {
    await mountMailPage();
    expect(workspaceCapture.latest).not.toBeNull();

    // T_1 is already open; idle warming should warm T_2 and T_3 only (not T_4).
    const initialCalls = [...apiMockState.threadGetCalls];
    expect(initialCalls).toContain(T_1);

    await act(async () => {
      for (const cb of idleCallbacks.splice(0)) cb();
      await flush();
    });

    expect(apiMockState.threadGetCalls).toContain(T_2);
    expect(apiMockState.threadGetCalls).toContain(T_3);
    expect(apiMockState.threadGetCalls).not.toContain(T_4);

    // Hovering T_4 and leaving before delay cancels prefetch.
    const beforeHover = apiMockState.threadGetCalls.length;
    await act(async () => {
      workspaceCapture.latest!.onThreadPrefetchStart?.(T_4);
      vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS - 1);
      workspaceCapture.latest!.onThreadPrefetchCancel?.(T_4);
      vi.advanceTimersByTime(20);
      await flush();
    });
    expect(apiMockState.threadGetCalls.length).toBe(beforeHover);

    // Holding hover on T_4 past delay prefetches T_4.
    await act(async () => {
      workspaceCapture.latest!.onThreadPrefetchStart?.(T_4);
      vi.advanceTimersByTime(ROUTE_PREFETCH_DELAY_MS);
      await flush();
    });
    expect(apiMockState.threadGetCalls).toContain(T_4);

    // Privacy boundary: zero preview tickets or attachment downloads triggered.
    expect(apiMockState.previewTicketCalls).toEqual([]);
    expect(apiMockState.attachmentDownloadCalls).toEqual([]);
  });

  it('skips idle warming on save-data connections', async () => {
    vi.stubGlobal('navigator', { connection: { saveData: true, effectiveType: '4g' } });
    await mountMailPage();

    await act(async () => {
      for (const cb of idleCallbacks.splice(0)) cb();
      await flush();
    });

    expect(apiMockState.threadGetCalls).not.toContain(T_2);
    expect(apiMockState.threadGetCalls).not.toContain(T_3);
  });

  it('invalidates cached thread prefetch when toggling star', async () => {
    await mountMailPage();
    await act(async () => {
      for (const cb of idleCallbacks.splice(0)) cb();
      await flush();
    });

    const t2Key = ['mail', 'threadGet', { threadId: T_2 }] as const;
    expect(mockQueryClient.getQueryState(t2Key)?.status).toBe('success');

    await act(async () => {
      workspaceCapture.latest!.onToggleStar?.(T_2, true);
      await flush();
    });
    expect(mockQueryClient.getQueryState(t2Key)?.isInvalidated).toBe(true);
  });

  it('invalidates cached mailbox thread prefetch when switching mailbox', async () => {
    await mountMailPage();
    await act(async () => {
      for (const cb of idleCallbacks.splice(0)) cb();
      await flush();
    });

    const t3Key = ['mail', 'threadGet', { threadId: T_3 }] as const;
    expect(mockQueryClient.getQueryState(t3Key)?.status).toBe('success');
    expect(mockQueryClient.getQueryState(t3Key)?.isInvalidated).toBe(false);

    await act(async () => {
      workspaceCapture.latest!.onSelectMailbox?.(MB_2);
      await flush();
    });
    expect(routeMockState.navigate).toHaveBeenCalled();
    expect(mockQueryClient.getQueryState(t3Key)?.isInvalidated).toBe(true);
  });

  it('does not re-warm unchanged top-2 threads on 10s background polls after TTL, but re-warms when metadata changes', async () => {
    await mountMailPage();
    await act(async () => {
      for (const cb of idleCallbacks.splice(0)) cb();
      await flush();
    });

    const countCalls = (threadId: string) =>
      apiMockState.threadGetCalls.filter((id) => id === threadId).length;
    expect(countCalls(T_2)).toBe(1);
    expect(countCalls(T_3)).toBe(1);

    // Defer threadList polls so isFetching: true and isFetching: false commit in separate acts.
    // Because @tanstack/react-query is imported before fake DOM installation in this Node test
    // file, module-level isServer is true and refetchInterval timers do not auto-start; drive
    // each 10s poll explicitly with refetchQueries while advancing fake timers past TTL.
    apiMockState.deferThreadList = true;
    const pollTicks = Math.ceil(MAIL_PREFETCH_TTL_MS / 10_000) + 1;
    for (let i = 0; i < pollTicks; i += 1) {
      await act(async () => {
        vi.advanceTimersByTime(10_000);
        void mockQueryClient.refetchQueries({ queryKey: ['mail', 'threadList'] });
        await flush();
      });
      await act(async () => {
        const resolvers = apiMockState.pendingThreadListResolvers.splice(0);
        expect(resolvers.length).toBeGreaterThan(0);
        for (const resolve of resolvers) resolve();
        await flush();
      });
      expect(idleCallbacks).toHaveLength(0);
    }

    expect(countCalls(T_2)).toBe(1);
    expect(countCalls(T_3)).toBe(1);

    // When a poll returns updated metadata for T_2, idle warming should re-warm T_2.
    apiMockState.threadsByMailbox[MB_1] = [
      makeThread(T_1, MB_1),
      makeThread(T_2, MB_1, { updatedAt: '2026-12-20T10:05:00.000Z', unreadCount: 2 }),
      makeThread(T_3, MB_1),
      makeThread(T_4, MB_1),
    ];
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      void mockQueryClient.refetchQueries({ queryKey: ['mail', 'threadList'] });
      await flush();
    });
    await act(async () => {
      const resolvers = apiMockState.pendingThreadListResolvers.splice(0);
      expect(resolvers.length).toBeGreaterThan(0);
      for (const resolve of resolvers) resolve();
      await flush();
    });
    expect(idleCallbacks.length).toBeGreaterThan(0);
    await act(async () => {
      for (const cb of idleCallbacks.splice(0)) cb();
      await flush();
    });

    expect(countCalls(T_2)).toBe(2);
    // T_3 is also past MAIL_PREFETCH_TTL_MS when the idleWarmKey change re-runs the effect.
    expect(countCalls(T_3)).toBe(2);
  });

  it('re-warms top-2 threads after mark-read invalidates mail queries even when idleWarmKey is unchanged', async () => {
    await mountMailPage();
    await act(async () => {
      for (const cb of idleCallbacks.splice(0)) cb();
      await flush();
    });

    const countCalls = (threadId: string) =>
      apiMockState.threadGetCalls.filter((id) => id === threadId).length;
    expect(countCalls(T_2)).toBe(1);
    expect(countCalls(T_3)).toBe(1);

    // Mark the already-open T_1 as read (T_1 is excluded from idleWarmKey, so the key stays identical).
    await act(async () => {
      workspaceCapture.latest!.onMarkThreadsRead?.([T_1]);
      await flush();
    });

    const t2Key = ['mail', 'threadGet', { threadId: T_2 }] as const;
    expect(mockQueryClient.getQueryState(t2Key)?.isInvalidated).toBe(true);
    expect(idleCallbacks.length).toBeGreaterThan(0);

    await act(async () => {
      for (const cb of idleCallbacks.splice(0)) cb();
      await flush();
    });

    expect(countCalls(T_2)).toBe(2);
    expect(countCalls(T_3)).toBe(2);
  });

  it('clears failed background prefetch so opening the thread later starts clean', async () => {
    apiMockState.failThreadIds.add(T_2);
    await mountMailPage();

    await act(async () => {
      for (const cb of idleCallbacks.splice(0)) cb();
      await flush();
    });

    const t2Key = ['mail', 'threadGet', { threadId: T_2 }] as const;
    expect(apiMockState.threadGetCalls).toContain(T_2);
    expect(mockQueryClient.getQueryState(t2Key)).toBeUndefined();

    apiMockState.failThreadIds.delete(T_2);
    await act(async () => {
      workspaceCapture.latest!.onSelectThread?.(T_2);
      await flush();
    });
    expect(routeMockState.navigate).toHaveBeenCalled();
  });

  it('wires MailThreadList pointer/focus handlers in grid and listbox modes without breaking mobile targets', async () => {
    const started: string[] = [];
    const cancelled: Array<string | undefined> = [];
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const thread = {
      id: T_2,
      mailboxId: MB_1,
      subject: 'Hello',
      snippet: 'Preview',
      participants: [{ address: 'a@example.com', name: 'Alice' }],
      lastMessageAt: '2026-12-20T10:00:00.000Z',
      messageCount: 1,
      unreadCount: 1,
      isFlagged: false,
      isImportant: false,
      hasAttachments: false,
      hasInvoiceCandidate: false,
      labels: [],
    };

    await act(async () => {
      root!.render(
        <MailThreadList
          folderTitle="Inbox"
          threads={[thread]}
          selectedThreadId={null}
          searchQuery=""
          quickFilter="all"
          onSearchChange={() => undefined}
          onQuickFilterChange={() => undefined}
          onSelectThread={() => undefined}
          onToggleStar={() => undefined}
          onThreadPrefetchStart={(id) => started.push(id)}
          onThreadPrefetchCancel={(id) => cancelled.push(id)}
        />,
      );
      await flush();
    });

    const selectBtn = container.querySelector(`[data-testid="mail-thread-select-${T_2}"]`) as FakeDomNode | null;
    expect(selectBtn).not.toBeNull();
    expect(selectBtn!.getAttribute('class') ?? '').toContain('max-md:min-h-11');

    // Touch pointer enter must be ignored; mouse enter starts prefetch.
    const reactPropsKey = Object.keys(selectBtn!).find((k) => k.startsWith('__reactProps'));
    expect(reactPropsKey).toBeDefined();
    const props = (selectBtn as unknown as Record<string, Record<string, (e?: unknown) => void>>)[reactPropsKey!]!;
    props.onPointerEnter?.({ pointerType: 'touch' });
    expect(started).toEqual([]);
    props.onPointerEnter?.({ pointerType: 'mouse' });
    expect(started).toEqual([T_2]);
    props.onPointerLeave?.();
    expect(cancelled).toEqual([T_2]);
    props.onFocus?.({ relatedTarget: null, currentTarget: selectBtn });
    expect(started).toEqual([T_2, T_2]);
    props.onBlur?.({ relatedTarget: null, currentTarget: selectBtn });
    expect(cancelled).toEqual([T_2, T_2]);
  });
});
