// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for the 3-column Customer Inbox layout, live channel facet counts,
// and toggleable right-side CRM Customer/Deal drawer persisted in localStorage (#12162).
import { act, type ReactElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationInboxFacets, ConversationSummary } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  INBOX_CRM_DRAWER_STORAGE_KEY,
  readCrmDrawerPreference,
  resolveCrmDrawerOpen,
  writeCrmDrawerPreference,
} from '../src/lib/inbox-crm-drawer.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  split: true,
  wide2xl: false,
  items: [] as ConversationSummary[],
  facetsImpl: null as ((input: unknown) => Promise<ConversationInboxFacets>) | null,
  facets: {
    byAssignee: { me: 3, unassigned: 4 },
    byStatus: { new: 5, pending: 2, resolved: 9 },
    byKind: { comment_thread: 4, direct: 3, email: 0, lead: 0 },
    byChannel: [
      { connectionId: 'ch-fb', provider: 'facebook_page', displayName: 'Ludy Shop FB', openCount: 5, unreadCount: 2 },
      { connectionId: 'ch-zalo', provider: 'zalo_oa', displayName: 'Ludy Zalo OA', openCount: 2, unreadCount: 0 },
    ],
  } as ConversationInboxFacets,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'shop' }),
    Link: ({ children, to, className, ...rest }: { children?: ReactNode; to: string; className?: string } & Record<string, unknown>) =>
      createElement('a', { href: to, className, ...rest }, children),
  };
});

vi.mock('../src/lib/media.ts', () => ({
  INBOX_SPLIT_UP: '(min-width: 80rem)',
  useMediaQuery: (query: string) => (query.includes('96rem') ? testState.wide2xl : testState.split),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    aiEnabled: false,
    modules: ['kernel', 'social', 'crm'],
    channels: { oauth: [], sandbox: false },
  }),
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => true,
}));

vi.mock('../src/components/conversation-contact-panel.tsx', () => ({
  ContactPanel: ({ conversationId }: { conversationId: string }) => (
    <div data-testid="contact-panel-stub" data-conversation-id={conversationId}>
      CRM Contact Panel
    </div>
  ),
}));

vi.mock('../src/components/conversation-inbox.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/conversation-inbox.tsx')>();
  return {
    ...actual,
    useMe: () => ({
      userId: 'u1',
      orgSlug: 'shop',
      members: [{ userId: 'u1', displayName: 'Minh', email: 'minh@example.com' }],
      canWrite: true,
      canWriteDirect: true,
      isAdmin: true,
    }),
    ConversationThread: ({
      conversationId,
      headerActions,
    }: {
      conversationId: string;
      headerActions?: ReactNode;
    }) => (
      <div data-testid="conversation-thread-stub" data-conversation-id={conversationId}>
        <div data-testid="thread-header-actions">{headerActions}</div>
      </div>
    ),
  };
});

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const key = [...path, opts?.input ?? {}];
            const joined = path.join('.');
            if (joined === 'conversations.inboxFacets') {
              return {
                queryKey: key,
                queryFn: async () => (testState.facetsImpl ? testState.facetsImpl(opts?.input) : testState.facets),
              };
            }
            if (joined === 'conversations.counts') {
              return { queryKey: key, queryFn: async () => ({ new: 5, pending: 2, resolved: 9, unread: 2 }) };
            }
            if (joined === 'channels.list') {
              return {
                queryKey: key,
                queryFn: async () => [
                  { id: 'ch-fb', provider: 'facebook_page', displayName: 'Ludy Shop FB', status: 'active' },
                  { id: 'ch-zalo', provider: 'zalo_oa', displayName: 'Ludy Zalo OA', status: 'active' },
                ],
              };
            }
            return { queryKey: key, queryFn: async () => ({}) };
          };
        }
        if (prop === 'infiniteOptions') {
          return (opts?: { input?: unknown; getNextPageParam?: unknown }) => ({
            queryKey: [...path, typeof opts?.input === 'function' ? (opts.input as (cursor: undefined) => unknown)(undefined) : (opts?.input ?? {})],
            initialPageParam: undefined,
            getNextPageParam: () => undefined,
            queryFn: async () => ({ conversations: testState.items, more: false }),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: new Proxy(
      {},
      {
        get: (_t, prop: string) => {
          const target = testState.qc as unknown as Record<string, unknown>;
          const val = target?.[prop];
          return typeof val === 'function' ? val.bind(target) : val;
        },
      },
    ),
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    fetchConversationImage: () => Promise.reject(new Error('not called')),
  };
});

const { InboxScreen } = await import('../src/components/conversation-inbox-screen.tsx');

function makeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => map.clear(),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  } as Storage;
}

const sampleConversation: ConversationSummary = {
  id: '00000000-0000-4000-8000-000000000001',
  kind: 'direct',
  status: 'new',
  channel: { connectionId: 'ch-fb', provider: 'facebook_page', displayName: 'Ludy Shop FB' },
  postId: null,
  contact: {
    identityId: '00000000-0000-4000-8000-000000000010',
    displayName: 'Lan Anh',
    idTail: '0010',
    partyId: null,
    partyName: null,
  },
  assigneeUserId: null,
  lastSeq: 1,
  lastMessageAt: '2026-12-23T10:00:00.000Z',
  lastInboundAt: '2026-12-23T10:00:00.000Z',
  replyWindowUntil: null,
  preview: 'Shop oi con hang khong',
  unread: true,
  composing: [],
  intent: null,
};

describe('inbox-crm-drawer preference helpers (#12162)', () => {
  const prevWindow = globalThis.window;

  afterEach(() => {
    (globalThis as unknown as { window: unknown }).window = prevWindow;
  });

  it('auto-opens on 2xl when unset, collapses on narrower xl laptops, and persists explicit choice', () => {
    const storage = makeStorage();
    (globalThis as unknown as { window: unknown }).window = { localStorage: storage };

    expect(readCrmDrawerPreference()).toBeNull();
    expect(resolveCrmDrawerOpen(null, true)).toBe(true);
    expect(resolveCrmDrawerOpen(null, false)).toBe(false);

    writeCrmDrawerPreference(true);
    expect(storage.getItem(INBOX_CRM_DRAWER_STORAGE_KEY)).toBe('1');
    expect(readCrmDrawerPreference()).toBe(true);
    expect(resolveCrmDrawerOpen(readCrmDrawerPreference(), false)).toBe(true);

    writeCrmDrawerPreference(false);
    expect(storage.getItem(INBOX_CRM_DRAWER_STORAGE_KEY)).toBe('0');
    expect(readCrmDrawerPreference()).toBe(false);
    expect(resolveCrmDrawerOpen(readCrmDrawerPreference(), true)).toBe(false);
  });
});

describe('3-column InboxScreen + toggleable CRM drawer (#12162)', () => {
  const domHarness = createScopedDomHarness();
  let storage: Storage;

  beforeEach(() => {
    testState.qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    testState.split = true;
    testState.wide2xl = false;
    testState.items = [sampleConversation];
    testState.facetsImpl = null;
    storage = makeStorage();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mount(element: ReactElement) {
    const body = domHarness.installScopedDom();
    (globalThis.window as unknown as { localStorage: Storage }).localStorage = storage;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            {element}
          </IntlProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    return container;
  }

  it('renders Col 1 facets with live unread/open counts, collapses CRM drawer by default on xl, and toggles + persists in localStorage', async () => {
    const changes: unknown[] = [];
    const container = await mount(
      <InboxScreen search={{ c: sampleConversation.id }} onSearch={(next) => changes.push(next)} />,
    );

    // Col 1 facets present with live counts (All matches active status 'new' = 5)
    const facetsEl = container.querySelector('[data-testid="inbox-facets"]')!;
    expect(facetsEl).not.toBeNull();
    // Buried bottom CRM footer links are removed from InboxFacetRail (#13245); CRM navigation lives in the top header.
    expect(facetsEl.querySelector('a[href="/$slug/contacts"]')).toBeNull();
    expect(facetsEl.querySelector('a[href="/$slug/deals"]')).toBeNull();
    expect(facetsEl.querySelector('a[href="/$slug/bookings"]')).toBeNull();
    expect(container.querySelector('[data-testid="inbox-facet-view-all-count"]')?.textContent).toBe('5');
    expect(container.querySelector('[data-testid="inbox-facet-view-me-count"]')?.textContent).toBe('3');
    expect(container.querySelector('[data-testid="inbox-facet-view-unassigned-count"]')?.textContent).toBe('4');
    expect(container.querySelector('[data-testid="inbox-facet-status-new-count"]')?.textContent).toBe('5');
    expect(container.querySelector('[data-testid="inbox-facet-status-pending-count"]')?.textContent).toBe('2');
    expect(container.querySelector('[data-testid="inbox-facet-status-resolved-count"]')?.textContent).toBe('9');
    expect(container.querySelector('[data-testid="inbox-facet-channel-ch-fb-unread"]')?.textContent).toBe('2');
    expect(container.querySelector('[data-testid="inbox-facet-channel-ch-zalo-open"]')?.textContent).toBe('2');

    // CRM drawer collapsed by default on xl (wide2xl = false)
    const toggle = container.querySelector('[data-testid="inbox-crm-drawer-toggle"]')!;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('Hồ sơ CRM');
    expect(container.querySelector('[data-testid="inbox-crm-drawer"]')).toBeNull();

    // Click "Hồ sơ CRM" to open drawer and persist preference
    await act(async () => {
      toggle.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-testid="inbox-crm-drawer"]')).not.toBeNull();
    expect(storage.getItem(INBOX_CRM_DRAWER_STORAGE_KEY)).toBe('1');

    // Click channel facet updates search
    const fbBtn = container.querySelector('[data-testid="inbox-facet-channel-ch-fb"]')!;
    await act(async () => {
      fbBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(changes.at(-1)).toMatchObject({ channel: 'ch-fb' });
  });

  it('auto-opens CRM drawer on 2xl wide screens when no preference is stored', async () => {
    testState.wide2xl = true;
    const container = await mount(
      <InboxScreen search={{ c: sampleConversation.id }} onSearch={() => undefined} />,
    );
    const toggle = container.querySelector('[data-testid="inbox-crm-drawer-toggle"]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-testid="inbox-crm-drawer"]')).not.toBeNull();
  });

  it('keeps channel buttons mounted with placeholderData while filtered facets load, hides stale counts, and shows retry on error', async () => {
    let releasePending!: (value: ConversationInboxFacets) => void;
    testState.facetsImpl = (input) => {
      const inp = (input ?? {}) as { connectionId?: string };
      if (inp.connectionId === 'ch-fb') {
        return new Promise<ConversationInboxFacets>((resolve) => {
          releasePending = resolve;
        });
      }
      return Promise.resolve(testState.facets);
    };

    const body = domHarness.installScopedDom();
    (globalThis.window as unknown as { localStorage: Storage }).localStorage = storage;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    domHarness.setMountedRoot(root);

    const renderWith = async (search: { c?: string; channel?: string }) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <InboxScreen search={search} onSearch={() => undefined} />
            </IntlProvider>
          </QueryClientProvider>,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await renderWith({ c: sampleConversation.id });
    expect(container.querySelector('[data-testid="inbox-facet-channel-ch-fb"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="inbox-facet-view-all-count"]')?.textContent).toBe('5');

    // Switch to ch-fb while facets request is pending: channel buttons stay mounted, stale counts are hidden, no false connect link.
    await renderWith({ c: sampleConversation.id, channel: 'ch-fb' });
    expect(container.querySelector('[data-testid="inbox-facet-channel-ch-fb"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="inbox-facet-view-all-count"]')).toBeNull();
    expect(container.querySelector('[data-testid="inbox-facets-connect-channel"]')).toBeNull();

    // Resolve pending facets: updated counts appear.
    await act(async () => {
      releasePending({ ...testState.facets, byStatus: { new: 2, pending: 0, resolved: 0 } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="inbox-facet-view-all-count"]')?.textContent).toBe('2');

    // Error state with empty cache: shows retry button, never false "Connect channel" link.
    testState.qc.clear();
    testState.facetsImpl = () => Promise.reject(new Error('network down'));
    await renderWith({ c: sampleConversation.id, channel: 'ch-zalo' });
    expect(container.querySelector('[data-testid="inbox-facets-retry"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="inbox-facets-connect-channel"]')).toBeNull();
  });
});
