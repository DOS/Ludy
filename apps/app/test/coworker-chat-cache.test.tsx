// SPDX-License-Identifier: AGPL-3.0-only
// Focused unit and mounted DOM tests for instant Vy chat loading (#13507):
// (1) (orgId, userId)-scoped cache isolation, zero PII/secrets in storage, logout/user-switch/org-revoked wipe,
//     quota/private-mode graceful fallback, and ceremony isolation;
// (2) Parallel coworkers + threads (+ remembered events) query kickoff without 3-hop serial waterfall,
//     while keeping mutations & composer fail-closed on coworkers entitlement;
// (3) Zero-skeleton instant thread switching, controlled sidebar switching, optimistic post-send cache,
//     and clean SWR reconciliation without flicker.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AiMeter } from '@ludy/kernel-contract';
import type { VyStorageLike } from '../src/lib/coworker-chat-cache.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const apiState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
}));

vi.mock('../src/lib/auth.ts', () => ({
  accessToken: async () => 'test-access-token',
  getConfig: () => ({ modules: ['kernel', 'finance'], supportUrl: 'mailto:support@example.com' }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  apiUrl: (path: string) => `https://api.ludy.test${path}`,
  serverOrigin: () => 'https://app.ludy.test',
}));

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
  useParams: () => ({ slug: 'acme' }),
  useLocation: () => ({ pathname: '/acme/vy' }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { ClientError, describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  apiState.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => {
              const route = path.join('.');
              if (route === 'chart.get') return Promise.resolve({ agents: [] });
              if (route === 'chart.templates') return Promise.resolve([]);
              return Promise.reject(new Error(`Unexpected query ${route}`));
            },
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: apiState.queryClient,
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
    ClientError,
  };
});

// Install a scoped DOM with `oninput` before loading react-dom/client so React 19 tracks input/change events.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  VY_ACTIVE_THREADS_STORAGE_KEY,
  areCoworkerChatStatesEquivalent,
  clearLastActiveVyThreadIds,
  fingerprintVyScopeSegment,
  purgeOtherUsersLastActiveVyThreadIds,
  readLastActiveVyThreadId,
  writeLastActiveVyThreadId,
} = await import('../src/lib/coworker-chat-cache.ts');
const { clearShellChromeCache } = await import('../src/lib/shell-cache.ts');
const { replayEventsToChatState } = await import('../src/lib/coworker-chat.ts');
const { CoworkerChatPanel } = await import('../src/components/coworker-chat-drawer.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

class MemoryStorage implements VyStorageLike {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
}

function makeAuthStorage(userId: string | null, token = 'secret.jwt.token'): MemoryStorage {
  const storage = new MemoryStorage();
  if (userId) {
    storage.setItem(
      'ludy-auth',
      JSON.stringify({
        access_token: token,
        user: { id: userId },
      }),
    );
  }
  return storage;
}

const ORG_ID = '00000000-0000-7000-8000-000000000010';
const ORG_B_ID = '00000000-0000-7000-8000-000000000020';
const THREAD_A_ID = '00000000-0000-7000-8000-000000000101';
const THREAD_B_ID = '00000000-0000-7000-8000-000000000102';
const METER_OK: AiMeter = { aiOn: true, percent: 20, state: 'ok', scope: 'org', resetAt: '2026-12-31T00:00:00Z' };

const GM_ENTITLEMENT = {
  id: 'ent-gm-1',
  coworkerKey: 'gm',
  status: 'active',
  externalAgentId: 'ext-gm',
  externalGrantId: 'grant-gm',
  updatedAt: '2026-12-01T00:00:00Z',
  updatedBy: null,
} as const;

const THREAD_A = {
  id: THREAD_A_ID,
  coworkerKey: 'gm' as const,
  externalAgentId: 'ext-gm',
  externalSessionId: 'sess-a',
  title: 'Thread Alpha',
  archivedAt: null,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T01:00:00Z',
};

const THREAD_B = {
  id: THREAD_B_ID,
  coworkerKey: 'gm' as const,
  externalAgentId: 'ext-gm',
  externalSessionId: 'sess-b',
  title: 'Thread Beta',
  archivedAt: null,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:30:00Z',
};

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | undefined {
  if (root.attrs.get('data-testid') === testId) return root;
  for (const child of root.childNodes) {
    const match = findByTestId(child, testId);
    if (match) return match;
  }
  return undefined;
}

function textContentOf(node: FakeDomNode): string {
  if (node.nodeType === 3) return node.nodeValue;
  return node.childNodes.map((child) => textContentOf(child)).join('');
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
}

function typeInput(node: FakeDomNode, value: string): void {
  valueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string, attempts = 60): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('coworker-chat-cache scoped isolation and lifecycle (#13507)', () => {
  afterEach(() => {
    clearLastActiveVyThreadIds();
  });

  it('strictly scopes last active thread by (userId, orgId), stores zero raw IDs/tokens, and wipes on logout/org-revoke/user-switch', () => {
    const storage = new MemoryStorage();
    const authUserA = makeAuthStorage('user-alpha-secret', 'eyJ.secret.tokenA');
    const authUserB = makeAuthStorage('user-beta-secret', 'eyJ.secret.tokenB');
    const authSignedOut = makeAuthStorage(null);
    const common = { storage, isIsolated: () => false, pathname: () => '/acme/vy' };

    writeLastActiveVyThreadId(ORG_ID, THREAD_A_ID, { ...common, authStorage: authUserA });
    writeLastActiveVyThreadId(ORG_B_ID, THREAD_B_ID, { ...common, authStorage: authUserA });
    writeLastActiveVyThreadId(ORG_ID, 'thread-user-b', { ...common, authStorage: authUserB });

    // Strict isolation across userId and orgId.
    expect(readLastActiveVyThreadId(ORG_ID, { ...common, authStorage: authUserA })).toBe(THREAD_A_ID);
    expect(readLastActiveVyThreadId(ORG_B_ID, { ...common, authStorage: authUserA })).toBe(THREAD_B_ID);
    expect(readLastActiveVyThreadId(ORG_ID, { ...common, authStorage: authUserB })).toBe('thread-user-b');
    expect(readLastActiveVyThreadId(ORG_B_ID, { ...common, authStorage: authUserB })).toBeNull();
    expect(readLastActiveVyThreadId(ORG_ID, { ...common, authStorage: authSignedOut })).toBeNull();

    // Never leaks raw user IDs, org IDs, or bearer tokens into storage.
    const serialized = storage.getItem(VY_ACTIVE_THREADS_STORAGE_KEY) ?? '';
    expect(serialized).not.toContain('user-alpha-secret');
    expect(serialized).not.toContain('user-beta-secret');
    expect(serialized).not.toContain(ORG_ID);
    expect(serialized).not.toContain(ORG_B_ID);
    expect(serialized).not.toContain('secret.jwt.token');

    // Ceremony isolation fails closed.
    expect(
      readLastActiveVyThreadId(ORG_ID, {
        storage,
        authStorage: authUserA,
        isIsolated: () => true,
        pathname: () => '/acme/vy',
      }),
    ).toBeNull();
    expect(
      readLastActiveVyThreadId(ORG_ID, {
        storage,
        authStorage: authUserA,
        isIsolated: () => false,
        pathname: () => '/-/sign',
      }),
    ).toBeNull();

    // Explicit raw userId normalizes to the same 16-hex fingerprint as authStorage and hashed inputs.
    expect(readLastActiveVyThreadId(ORG_ID, { ...common, userFingerprint: 'user-alpha-secret' })).toBe(THREAD_A_ID);

    // Org revocation wipes only the revoked org for that user (accepting either raw userId or 16-hex fingerprint).
    clearLastActiveVyThreadIds({ orgId: ORG_ID, userFingerprint: 'user-alpha-secret', storage });
    expect(readLastActiveVyThreadId(ORG_ID, { ...common, authStorage: authUserA })).toBeNull();
    expect(readLastActiveVyThreadId(ORG_B_ID, { ...common, authStorage: authUserA })).toBe(THREAD_B_ID);
    expect(readLastActiveVyThreadId(ORG_ID, { ...common, authStorage: authUserB })).toBe('thread-user-b');

    // User switch purges every other user's entries.
    purgeOtherUsersLastActiveVyThreadIds({
      keepUserFingerprint: fingerprintVyScopeSegment('user-beta-secret'),
      storage,
    });
    expect(readLastActiveVyThreadId(ORG_B_ID, { ...common, authStorage: authUserA })).toBeNull();
    expect(readLastActiveVyThreadId(ORG_ID, { ...common, authStorage: authUserB })).toBe('thread-user-b');

    // Sign-out wipes everything.
    clearLastActiveVyThreadIds({ storage });
    expect(storage.getItem(VY_ACTIVE_THREADS_STORAGE_KEY)).toBeNull();
    expect(readLastActiveVyThreadId(ORG_ID, { ...common, authStorage: authUserB })).toBeNull();
  });

  it('degrades silently to in-memory cache on storage quota errors and clears via clearShellChromeCache()', () => {
    const authUser = makeAuthStorage('user-quota');
    const throwingStorage: VyStorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };

    expect(() =>
      writeLastActiveVyThreadId(ORG_ID, THREAD_A_ID, {
        authStorage: authUser,
        storage: throwingStorage,
        isIsolated: () => false,
        pathname: () => '/acme/vy',
      }),
    ).not.toThrow();

    // In-memory fallback (storage: null) still works and clears cleanly on clearShellChromeCache().
    writeLastActiveVyThreadId(ORG_ID, THREAD_A_ID, {
      authStorage: authUser,
      storage: null,
      isIsolated: () => false,
      pathname: () => '/acme/vy',
    });
    expect(
      readLastActiveVyThreadId(ORG_ID, {
        authStorage: authUser,
        storage: null,
        isIsolated: () => false,
        pathname: () => '/acme/vy',
      }),
    ).toBe(THREAD_A_ID);

    clearShellChromeCache();
    expect(
      readLastActiveVyThreadId(ORG_ID, {
        authStorage: authUser,
        storage: null,
        isIsolated: () => false,
        pathname: () => '/acme/vy',
      }),
    ).toBeNull();
  });

  it('compares CoworkerChatState structurally so identical SWR refreshes avoid redundant re-renders', () => {
    const events = [
      { type: 'agent.message' as const, sessionId: 's1', messageId: 'u1', role: 'user' as const, text: 'Xin chao Vy' },
      { type: 'agent.message' as const, sessionId: 's1', messageId: 'a1', role: 'coworker' as const, text: 'Chao anh!' },
    ];
    const s1 = replayEventsToChatState(events);
    const s2 = replayEventsToChatState(events);
    const s3 = replayEventsToChatState([
      ...events,
      { type: 'agent.message' as const, sessionId: 's1', messageId: 'a2', role: 'coworker' as const, text: 'Tin nhan moi' },
    ]);

    expect(areCoworkerChatStatesEquivalent(s1, s2)).toBe(true);
    expect(areCoworkerChatStatesEquivalent(s1, s3)).toBe(false);
  });
});

describe('CoworkerChatPanel parallel queries and zero-skeleton instant thread switching (#13507)', () => {
  const domHarness = createScopedDomHarness();
  const originalFetch = globalThis.fetch;
  let originalLocalStorage: Storage | undefined;
  let originalSessionStorage: Storage | undefined;

  function installWindowStorages(userId: string): { local: MemoryStorage; session: MemoryStorage } {
    const local = makeAuthStorage(userId);
    const session = new MemoryStorage();
    const win = globalThis.window as unknown as Record<string, unknown>;
    originalLocalStorage = win['localStorage'] as Storage | undefined;
    originalSessionStorage = win['sessionStorage'] as Storage | undefined;
    win['localStorage'] = local;
    win['sessionStorage'] = session;
    return { local, session };
  }

  beforeEach(() => {
    setActiveLocale('vi');
    apiState.queryClient.clear();
    clearLastActiveVyThreadIds();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    if (globalThis.window) {
      const win = globalThis.window as unknown as Record<string, unknown>;
      if (originalLocalStorage !== undefined) win['localStorage'] = originalLocalStorage;
      if (originalSessionStorage !== undefined) win['sessionStorage'] = originalSessionStorage;
    }
    originalLocalStorage = undefined;
    originalSessionStorage = undefined;
    globalThis.fetch = originalFetch;
    apiState.queryClient.clear();
    clearLastActiveVyThreadIds();
  });

  function mountIntoBody(container: FakeDomNode) {
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return root;
  }

  it('kicks off coworkers, threads, and remembered thread events in parallel while gating composer until coworkers resolves', async () => {
    const body = domHarness.installScopedDom();
    installWindowStorages('user-parallel');
    writeLastActiveVyThreadId(ORG_ID, THREAD_B_ID);

    let resolveCoworkers!: (res: Response) => void;
    const requestedUrls: string[] = [];

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      requestedUrls.push(`${method} ${url}`);
      if (url.endsWith('/coworkers')) {
        return new Promise<Response>((resolve) => {
          resolveCoworkers = resolve;
        });
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return Promise.resolve(new Response(JSON.stringify({ threads: [THREAD_A, THREAD_B] }), { status: 200 }));
      }
      if (url.includes(`/coworkers/gm/threads/${THREAD_B_ID}/events`)) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              events: [
                { type: 'agent.message', sessionId: 'sess-b', messageId: 'b-1', role: 'coworker', text: 'Tin nhan song song Beta' },
              ],
              nextCursor: null,
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ attachments: [] }), { status: 200 }));
    }) as typeof fetch;

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel orgId={ORG_ID} slug="acme" open canUseVy permissionsLoaded aiMeter={METER_OK} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    // While GET /coworkers is still pending, BOTH /threads and remembered /events must already be in flight!
    await waitUntil(
      () =>
        requestedUrls.some((u) => u.endsWith('/coworkers')) &&
        requestedUrls.some((u) => u.includes('/coworkers/gm/threads?')) &&
        requestedUrls.some((u) => u.includes(`/coworkers/gm/threads/${THREAD_B_ID}/events`)),
      'coworkers, threads, and remembered thread events started in parallel',
    );
    // Mutations & composer stay fail-closed until GET /coworkers confirms active entitlement.
    expect(findByTestId(container, 'coworker-chat-loading')).toBeDefined();
    expect(findByTestId(container, 'coworker-chat-input')).toBeUndefined();

    // Once GET /coworkers resolves ready, the pre-fetched Beta transcript appears immediately without skeleton.
    await act(async () => {
      resolveCoworkers(new Response(JSON.stringify({ enabled: true, coworkers: [GM_ENTITLEMENT] }), { status: 200 }));
    });
    await waitUntil(
      () => textContentOf(container).includes('Tin nhan song song Beta') && Boolean(findByTestId(container, 'coworker-chat-input')),
      'remembered thread rendered immediately once coworkers resolved',
    );
    expect(findByTestId(container, 'coworker-chat-history-loading')).toBeUndefined();
  });

  it('switches between cached threads instantaneously with zero skeleton and zero redundant /events fetch within staleTime', async () => {
    const body = domHarness.installScopedDom();
    installWindowStorages('user-switch');

    const eventsCalls: Record<string, number> = { [THREAD_A_ID]: 0, [THREAD_B_ID]: 0 };
    let resolveThreadBEvents!: (res: Response) => void;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return Promise.resolve(new Response(JSON.stringify({ enabled: true, coworkers: [GM_ENTITLEMENT] }), { status: 200 }));
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return Promise.resolve(new Response(JSON.stringify({ threads: [THREAD_A, THREAD_B] }), { status: 200 }));
      }
      if (url.includes(`/coworkers/gm/threads/${THREAD_A_ID}/events`)) {
        eventsCalls[THREAD_A_ID] = (eventsCalls[THREAD_A_ID] ?? 0) + 1;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              events: [
                { type: 'agent.message', sessionId: 'sess-a', messageId: 'a-1', role: 'user', text: 'Cau hoi Alpha' },
                { type: 'agent.message', sessionId: 'sess-a', messageId: 'a-2', role: 'coworker', text: 'Tra loi Alpha' },
              ],
              nextCursor: null,
            }),
            { status: 200 },
          ),
        );
      }
      if (url.includes(`/coworkers/gm/threads/${THREAD_B_ID}/events`)) {
        eventsCalls[THREAD_B_ID] = (eventsCalls[THREAD_B_ID] ?? 0) + 1;
        if (eventsCalls[THREAD_B_ID] === 1) {
          return new Promise<Response>((resolve) => {
            resolveThreadBEvents = resolve;
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              events: [
                { type: 'agent.message', sessionId: 'sess-b', messageId: 'b-1', role: 'coworker', text: 'Tra loi Beta' },
              ],
              nextCursor: null,
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ attachments: [] }), { status: 200 }));
    }) as typeof fetch;

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel orgId={ORG_ID} slug="acme" open canUseVy permissionsLoaded aiMeter={METER_OK} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => textContentOf(container).includes('Tra loi Alpha'), 'Thread A loaded');
    expect(eventsCalls[THREAD_A_ID]).toBe(1);

    // Switch to cold uncached Thread B: clean loading skeleton shows while /events is in flight.
    await act(async () => {
      clickNode(findByTestId(container, `coworker-thread-${THREAD_B_ID}`)!);
    });
    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-history-loading')), 'cold Thread B shows skeleton');

    await act(async () => {
      resolveThreadBEvents(
        new Response(
          JSON.stringify({
            events: [
              { type: 'agent.message', sessionId: 'sess-b', messageId: 'b-1', role: 'coworker', text: 'Tra loi Beta' },
            ],
            nextCursor: null,
          }),
          { status: 200 },
        ),
      );
    });
    await waitUntil(() => textContentOf(container).includes('Tra loi Beta'), 'Thread B loaded');
    expect(eventsCalls[THREAD_B_ID]).toBe(1);

    // Switch back to Thread A (cached & fresh within 60s staleTime): instant 0ms render, zero skeleton, zero extra /events call!
    await act(async () => {
      clickNode(findByTestId(container, `coworker-thread-${THREAD_A_ID}`)!);
    });
    expect(textContentOf(container)).toContain('Tra loi Alpha');
    expect(findByTestId(container, 'coworker-chat-history-loading')).toBeUndefined();
    expect(eventsCalls[THREAD_A_ID]).toBe(1);
    expect(readLastActiveVyThreadId(ORG_ID)).toBe(THREAD_A_ID);

    // Switch back to Thread B: also instant 0ms render, zero skeleton, zero extra /events call!
    await act(async () => {
      clickNode(findByTestId(container, `coworker-thread-${THREAD_B_ID}`)!);
    });
    expect(textContentOf(container)).toContain('Tra loi Beta');
    expect(findByTestId(container, 'coworker-chat-history-loading')).toBeUndefined();
    expect(eventsCalls[THREAD_B_ID]).toBe(1);
    expect(readLastActiveVyThreadId(ORG_ID)).toBe(THREAD_B_ID);
  });

  it('renders stale/invalidated cached threads immediately without skeleton on controlled switch and reconciles SWR updates cleanly', async () => {
    const body = domHarness.installScopedDom();
    installWindowStorages('user-swr');

    // Pre-seed cached data for both threads (as after IndexedDB boot hydration) and mark Thread B invalidated for SWR.
    apiState.queryClient.setQueryData(['coworker-chat', 'coworkers', ORG_ID], {
      enabled: true,
      coworkers: [GM_ENTITLEMENT],
    });
    apiState.queryClient.setQueryData(['coworker-chat', 'threads', ORG_ID, 'gm'], {
      threads: [THREAD_A, THREAD_B],
    });
    apiState.queryClient.setQueryData(['coworker-chat', 'events', ORG_ID, 'gm', THREAD_A_ID], {
      events: [{ type: 'agent.message', sessionId: 'sess-a', messageId: 'a-1', role: 'coworker', text: 'Cache Alpha' }],
      nextCursor: null,
    });
    apiState.queryClient.setQueryData(['coworker-chat', 'events', ORG_ID, 'gm', THREAD_B_ID], {
      events: [{ type: 'agent.message', sessionId: 'sess-b', messageId: 'b-1', role: 'coworker', text: 'Cache Beta cu' }],
      nextCursor: null,
    });
    await apiState.queryClient.invalidateQueries({
      queryKey: ['coworker-chat', 'events', ORG_ID, 'gm', THREAD_B_ID],
      exact: true,
      refetchType: 'none',
    });

    let resolveBetaReval!: (res: Response) => void;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return Promise.resolve(new Response(JSON.stringify({ enabled: true, coworkers: [GM_ENTITLEMENT] }), { status: 200 }));
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return Promise.resolve(new Response(JSON.stringify({ threads: [THREAD_A, THREAD_B] }), { status: 200 }));
      }
      if (url.includes(`/coworkers/gm/threads/${THREAD_B_ID}/events`)) {
        return new Promise<Response>((resolve) => {
          resolveBetaReval = resolve;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ attachments: [] }), { status: 200 }));
    }) as typeof fetch;

    function ControlledHost() {
      const [selectedId, setSelectedId] = useState<string | null>(THREAD_A_ID);
      return (
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <button type="button" data-testid="switch-to-b" onClick={() => setSelectedId(THREAD_B_ID)}>
              Switch B
            </button>
            <CoworkerChatPanel
              orgId={ORG_ID}
              slug="acme"
              open
              canUseVy
              permissionsLoaded
              aiMeter={METER_OK}
              activeThreadId={selectedId}
              draftNewThread={false}
              onSelectThread={setSelectedId}
              hideThreadBar
            />
          </I18nProvider>
        </QueryClientProvider>
      );
    }

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    await act(async () => {
      root.render(<ControlledHost />);
    });

    // Frame 1 shows cached Alpha immediately without skeleton.
    expect(textContentOf(container)).toContain('Cache Alpha');
    expect(findByTestId(container, 'coworker-chat-history-loading')).toBeUndefined();

    // Controlled switch to stale/invalidated Thread B: cached Beta renders immediately (0ms, zero skeleton)
    // while subtle non-blocking syncing indicator shows during background SWR fetch.
    await act(async () => {
      clickNode(findByTestId(container, 'switch-to-b')!);
    });
    expect(textContentOf(container)).toContain('Cache Beta cu');
    expect(findByTestId(container, 'coworker-chat-history-loading')).toBeUndefined();
    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-syncing')), 'non-blocking syncing status visible');

    // Background SWR completes with an extra server message: reconciled cleanly without duplicates, syncing indicator clears.
    await act(async () => {
      resolveBetaReval(
        new Response(
          JSON.stringify({
            events: [
              { type: 'agent.message', sessionId: 'sess-b', messageId: 'b-1', role: 'coworker', text: 'Cache Beta cu' },
              { type: 'agent.message', sessionId: 'sess-b', messageId: 'b-2', role: 'coworker', text: 'Tin nhan Beta moi tu server' },
            ],
            nextCursor: null,
          }),
          { status: 200 },
        ),
      );
    });

    await waitUntil(
      () =>
        textContentOf(container).includes('Tin nhan Beta moi tu server') &&
        findByTestId(container, 'coworker-chat-syncing') === undefined,
      'SWR update reconciled and syncing indicator cleared',
    );
    expect(textContentOf(container)).toContain('Cache Beta cu');
  });

  it('keeps a just-sent turn immediately visible in cache when switching threads and back while revalidating canonical events', async () => {
    const body = domHarness.installScopedDom();
    installWindowStorages('user-post-send');

    const threadAEvents: Array<Record<string, unknown>> = [
      { type: 'agent.message', sessionId: 'sess-a', messageId: 'a-1', role: 'coworker', text: 'Luot 1 Alpha' },
    ];
    let resolveRevalA!: (res: Response) => void;
    let threadAFetchCount = 0;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return Promise.resolve(new Response(JSON.stringify({ enabled: true, coworkers: [GM_ENTITLEMENT] }), { status: 200 }));
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return Promise.resolve(new Response(JSON.stringify({ threads: [THREAD_A, THREAD_B] }), { status: 200 }));
      }
      if (url.includes(`/coworkers/gm/threads/${THREAD_A_ID}/events`)) {
        threadAFetchCount += 1;
        if (threadAFetchCount === 1) {
          return Promise.resolve(new Response(JSON.stringify({ events: [...threadAEvents], nextCursor: null }), { status: 200 }));
        }
        return new Promise<Response>((resolve) => {
          resolveRevalA = resolve;
        });
      }
      if (url.includes(`/coworkers/gm/threads/${THREAD_B_ID}/events`)) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              events: [{ type: 'agent.message', sessionId: 'sess-b', messageId: 'b-1', role: 'coworker', text: 'Luot 1 Beta' }],
              nextCursor: null,
            }),
            { status: 200 },
          ),
        );
      }
      if (url.endsWith(`/threads/${THREAD_A_ID}/messages`) && method === 'POST') {
        threadAEvents.push(
          { type: 'agent.message', sessionId: 'sess-a', messageId: 'a-u2', role: 'user', text: 'Tin nhan vua gui' },
          { type: 'agent.message', sessionId: 'sess-a', messageId: 'a-2', role: 'coworker', text: 'Vy da tra loi xong' },
        );
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'event: agent.message\ndata: {"type":"agent.message","sessionId":"sess-a","messageId":"a-2","role":"coworker","text":"Vy da tra loi xong"}\n\n',
              ),
            );
            controller.enqueue(
              encoder.encode('event: session.status_idle\ndata: {"type":"session.status_idle","sessionId":"sess-a"}\n\n'),
            );
            controller.close();
          },
        });
        return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
      }
      return Promise.resolve(new Response(JSON.stringify({ attachments: [] }), { status: 200 }));
    }) as typeof fetch;

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel orgId={ORG_ID} slug="acme" open canUseVy permissionsLoaded aiMeter={METER_OK} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => textContentOf(container).includes('Luot 1 Alpha'), 'Thread A hydrated');

    // Send a turn on Thread A.
    await act(async () => {
      typeInput(findByTestId(container, 'coworker-chat-input')!, 'Tin nhan vua gui');
    });
    await act(async () => {
      findByTestId(container, 'coworker-chat-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(() => textContentOf(container).includes('Vy da tra loi xong'), 'live reply rendered');

    // Switch away to Thread B, then immediately back to Thread A while Thread A's canonical revalidation is pending.
    await act(async () => {
      clickNode(findByTestId(container, `coworker-thread-${THREAD_B_ID}`)!);
    });
    await waitUntil(() => textContentOf(container).includes('Luot 1 Beta'), 'switched to Thread B');

    await act(async () => {
      clickNode(findByTestId(container, `coworker-thread-${THREAD_A_ID}`)!);
    });
    // Both the user message and Vy's just-sent reply render at 0ms from optimistic cache with zero skeleton!
    expect(textContentOf(container)).toContain('Tin nhan vua gui');
    expect(textContentOf(container)).toContain('Vy da tra loi xong');
    expect(findByTestId(container, 'coworker-chat-history-loading')).toBeUndefined();

    await waitUntil(() => threadAFetchCount === 2, 'canonical SWR revalidation started in background');
    await act(async () => {
      resolveRevalA(new Response(JSON.stringify({ events: [...threadAEvents], nextCursor: null }), { status: 200 }));
    });
    await waitUntil(() => findByTestId(container, 'coworker-chat-syncing') === undefined, 'revalidation settled');
    expect(textContentOf(container)).toContain('Vy da tra loi xong');
  });

  it('fails closed in onThreadsChange when parallel threadsQuery errors or returns cached threads under blocked coworkers status', async () => {
    const body = domHarness.installScopedDom();
    installWindowStorages('user-fail-closed');

    const latestSnapshot: { current: { threads: readonly unknown[]; isError: boolean; canCreate: boolean } | null } = {
      current: null,
    };
    let resolveCoworkers!: (res: Response) => void;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return new Promise<Response>((resolve) => {
          resolveCoworkers = resolve;
        });
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return Promise.resolve(
          new Response(JSON.stringify({ code: 'EXTERNAL_AGENT_NOT_CONFIGURED', message: 'Disabled' }), { status: 503 }),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ attachments: [] }), { status: 200 }));
    }) as typeof fetch;

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel
              orgId={ORG_ID}
              slug="acme"
              open
              canUseVy
              permissionsLoaded
              aiMeter={METER_OK}
              onThreadsChange={(snap) => {
                latestSnapshot.current = snap;
              }}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-loading')), 'loading while coworkers pending');
    // Parallel 503 error on /threads must NOT leak into sidebar while coworkers is still loading.
    expect(latestSnapshot.current?.isError).toBe(false);

    await act(async () => {
      resolveCoworkers(new Response(JSON.stringify({ enabled: false, coworkers: [] }), { status: 200 }));
    });
    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-status')), 'unconfigured state rendered');
    expect(latestSnapshot.current?.threads).toEqual([]);
    expect(latestSnapshot.current?.isError).toBe(false);
    expect(latestSnapshot.current?.canCreate).toBe(false);
  });

  it('preserves remembered active thread when mounted closed (open=false) and restores it upon opening', async () => {
    const body = domHarness.installScopedDom();
    installWindowStorages('user-drawer-closed');
    writeLastActiveVyThreadId(ORG_ID, THREAD_B_ID);

    apiState.queryClient.setQueryData(['coworker-chat', 'coworkers', ORG_ID], {
      enabled: true,
      coworkers: [GM_ENTITLEMENT],
    });
    apiState.queryClient.setQueryData(['coworker-chat', 'threads', ORG_ID, 'gm'], {
      threads: [THREAD_A, THREAD_B],
    });
    apiState.queryClient.setQueryData(['coworker-chat', 'events', ORG_ID, 'gm', THREAD_B_ID], {
      events: [{ type: 'agent.message', sessionId: 'sess-b', messageId: 'b-1', role: 'coworker', text: 'Tin nhan Beta duoc nho' }],
      nextCursor: null,
    });

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return Promise.resolve(new Response(JSON.stringify({ enabled: true, coworkers: [GM_ENTITLEMENT] }), { status: 200 }));
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return Promise.resolve(new Response(JSON.stringify({ threads: [THREAD_A, THREAD_B] }), { status: 200 }));
      }
      if (url.includes(`/coworkers/gm/threads/${THREAD_B_ID}/events`)) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              events: [{ type: 'agent.message', sessionId: 'sess-b', messageId: 'b-1', role: 'coworker', text: 'Tin nhan Beta duoc nho' }],
              nextCursor: null,
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ attachments: [] }), { status: 200 }));
    }) as typeof fetch;

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    // Mount closed first: must NOT clobber THREAD_B_ID with THREAD_A_ID.
    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel orgId={ORG_ID} slug="acme" open={false} canUseVy permissionsLoaded aiMeter={METER_OK} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    expect(readLastActiveVyThreadId(ORG_ID)).toBe(THREAD_B_ID);

    // Now open the drawer: must restore THREAD_B_ID immediately from cache.
    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel orgId={ORG_ID} slug="acme" open canUseVy permissionsLoaded aiMeter={METER_OK} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(() => textContentOf(container).includes('Tin nhan Beta duoc nho'), 'remembered Thread B restored on open');
    expect(readLastActiveVyThreadId(ORG_ID)).toBe(THREAD_B_ID);
  });

  it('revalidates /events when returning within 60s after switching away mid-stream (#13507)', async () => {
    const body = domHarness.installScopedDom();
    installWindowStorages('user-midstream-abort');

    const threadAEvents: Array<Record<string, unknown>> = [
      { type: 'agent.message', sessionId: 'sess-a', messageId: 'a-1', role: 'coworker', text: 'Luot 1 Alpha' },
    ];
    let threadAFetchCount = 0;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return Promise.resolve(new Response(JSON.stringify({ enabled: true, coworkers: [GM_ENTITLEMENT] }), { status: 200 }));
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return Promise.resolve(new Response(JSON.stringify({ threads: [THREAD_A, THREAD_B] }), { status: 200 }));
      }
      if (url.includes(`/coworkers/gm/threads/${THREAD_A_ID}/events`)) {
        threadAFetchCount += 1;
        return Promise.resolve(new Response(JSON.stringify({ events: [...threadAEvents], nextCursor: null }), { status: 200 }));
      }
      if (url.includes(`/coworkers/gm/threads/${THREAD_B_ID}/events`)) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              events: [{ type: 'agent.message', sessionId: 'sess-b', messageId: 'b-1', role: 'coworker', text: 'Luot 1 Beta' }],
              nextCursor: null,
            }),
            { status: 200 },
          ),
        );
      }
      if (url.endsWith(`/threads/${THREAD_A_ID}/messages`) && method === 'POST') {
        // Server persists the user turn and partial reply while the SSE stream remains open until aborted.
        threadAEvents.push(
          { type: 'agent.message', sessionId: 'sess-a', messageId: 'a-u-abort', role: 'user', text: 'Tin nhan bi chuyen tab giua chung' },
          { type: 'agent.message', sessionId: 'sess-a', messageId: 'a-r-abort', role: 'coworker', text: 'Phan hoi duoc phuc hoi tu server' },
        );
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'event: session.status_running\ndata: {"type":"session.status_running","sessionId":"sess-a","runId":"run-abort"}\n\n',
              ),
            );
            controller.enqueue(
              encoder.encode(
                'event: agent.message_delta\ndata: {"type":"agent.message_delta","sessionId":"sess-a","messageId":"a-r-abort","delta":"Dang xu ly..."}\n\n',
              ),
            );
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.error(new DOMException('Aborted', 'AbortError'));
              } catch {
                // Already closed.
              }
            });
          },
        });
        return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
      }
      return Promise.resolve(new Response(JSON.stringify({ attachments: [] }), { status: 200 }));
    }) as typeof fetch;

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mountIntoBody(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.queryClient}>
          <I18nProvider>
            <CoworkerChatPanel orgId={ORG_ID} slug="acme" open canUseVy permissionsLoaded aiMeter={METER_OK} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => textContentOf(container).includes('Luot 1 Alpha'), 'Thread A initially hydrated');
    expect(threadAFetchCount).toBe(1);

    // Start streaming a turn in Thread A, then switch away to Thread B mid-stream (aborting the SSE stream).
    await act(async () => {
      typeInput(findByTestId(container, 'coworker-chat-input')!, 'Tin nhan bi chuyen tab giua chung');
    });
    await act(async () => {
      findByTestId(container, 'coworker-chat-form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(() => Boolean(findByTestId(container, 'coworker-chat-interrupt')), 'stream running in Thread A');

    await act(async () => {
      clickNode(findByTestId(container, `coworker-thread-${THREAD_B_ID}`)!);
    });
    await waitUntil(() => textContentOf(container).includes('Luot 1 Beta'), 'switched to Thread B mid-stream');

    // Return to Thread A immediately (well within 60s staleTime): must NOT stay latched on stale pre-send cache.
    await act(async () => {
      clickNode(findByTestId(container, `coworker-thread-${THREAD_A_ID}`)!);
    });
    await waitUntil(
      () =>
        threadAFetchCount >= 2 &&
        textContentOf(container).includes('Tin nhan bi chuyen tab giua chung') &&
        textContentOf(container).includes('Phan hoi duoc phuc hoi tu server'),
      'second /events fetch ran and restored sent message after mid-stream abort',
    );
  });
});
