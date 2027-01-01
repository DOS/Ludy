// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM route tests verifying InboxPage hover/focus-intent prefetching and top-2 idle warming (#14226).
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const P1_ID = '11111111-1111-4111-8111-111111111111';
const P2_ID = '22222222-2222-4222-8222-222222222222';
const P3_ID = '33333333-3333-4333-8333-333333333333';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  slug: 'acme',
  currentOrg: 'acme' as string | null,
  search: {} as { status?: 'pending' | 'approved' | 'rejected' | 'expired'; flow?: string },
  rowsByStatus: {} as Record<string, Array<Record<string, unknown>>>,
  inboxGetCalls: [] as Array<Record<string, unknown>>,
  revisionsById: {} as Record<string, number>,
  statusById: {} as Record<string, string>,
  viewport: 'wide' as 'mobile' | 'wide' | 'split',
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false, modules: ['kernel', 'finance'] }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['kernel', 'finance'],
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  SAFETY_POLL_MS: 60_000,
  pollEvery: () => false,
  useStreamLive: () => false,
}));

vi.mock('../src/lib/media.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/media.ts')>();
  return {
    ...real,
    useMediaQuery: (query: string) => {
      if (testState.viewport === 'mobile') return false;
      if (query === real.SM_UP) return true;
      if (query === real.INBOX_SPLIT_UP) return testState.viewport === 'split';
      return false;
    },
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  UploadEntityPicker: () => null,
  useChosenEntity: () => ({ ready: true, legalEntityId: null }),
  useLegalEntity: () => ({ entities: [{ id: 'le1', name: 'Cty Demo', isDefault: true }], settled: true }),
}));

vi.mock('../src/lib/review-shortcuts.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/review-shortcuts.ts')>();
  return { ...real, useReviewShortcuts: () => undefined };
});

vi.mock('../src/components/ai-meter.tsx', () => ({ AiMeter: () => null }));
vi.mock('../src/components/two-factor.tsx', () => ({
  TwoFactorOffer: () => null,
  StepUpPrompt: () => null,
  StepUpDialog: () => null,
}));
vi.mock('../src/components/proposal-detail.tsx', () => ({
  ProposalDetail: ({ id }: { id: string }) => <div data-testid="stub-proposal-detail">{id}</div>,
}));
vi.mock('../src/components/intake.tsx', () => ({
  IntakePanel: () => null,
  useIntake: () => ({ uploading: false, start: () => undefined }),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: testState.slug }),
    useSearch: () => testState.search,
    useNavigate: () => () => undefined,
    Link: ({
      children,
      to,
      params,
      preload: _preload,
      ...rest
    }: {
      children?: ReactNode;
      to?: string;
      params?: Record<string, string>;
      preload?: unknown;
    } & Record<string, unknown>) => {
      let href = to ?? '#';
      if (params) {
        for (const [key, value] of Object.entries(params)) {
          href = href.replace(`$${key}`, encodeURIComponent(value));
        }
      }
      return h('a', { href, ...rest }, children);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const input = opts?.input;
            return {
              queryKey: input === undefined ? path : [...path, { input, type: 'query' }],
              queryFn: async () => {
                if (route === 'org.get') {
                  return { slug: testState.slug, role: 'owner', permissions: [], inboundAddress: 'hd@example.com' };
                }
                if (route === 'files.recent') return [];
                if (route === 'files.staged') return { items: [], nextCursor: null, totalCount: 0 };
                if (route === 'inbox.hidden') return { count: 0 };
                if (route === 'inbox.raised') return { items: [], total: 0 };
                if (route === 'inbox.originals') return { items: [], total: 0 };
                if (route === 'marketplace.staged') return [];
                if (route === 'marketplace.columnsFiles') return [];
                if (route === 'marketplace.incomeStaged') return [];
                if (route === 'bank.openLines') return { accounts: [] };
                if (route === 'social.attentionInbox') return { total: 0 };
                if (route === 'inbound.recent') return [];
                if (route === 'accountRules.list') return [];
                if (route === 'inbox.list') {
                  const status = String(input?.status ?? 'pending');
                  return testState.rowsByStatus[status] ?? [];
                }
                if (route === 'inbox.get') {
                  testState.inboxGetCalls.push(input ?? {});
                  const id = String(input?.id ?? '').toLowerCase();
                  return {
                    id,
                    revision: testState.revisionsById[id] ?? 1,
                    status: testState.statusById[id] ?? 'pending',
                  };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: async () => ({}) });
        if (prop === 'key' || prop === 'queryKey') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: testState.queryClient,
    getCurrentOrg: () => testState.currentOrg,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    fetchFile: () => Promise.reject(new Error('not fetched')),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { InboxPage } = await import('../src/routes/inbox.tsx');

function makeRow(id: string, sellerName: string, over: Record<string, unknown> = {}) {
  return {
    id,
    status: 'pending',
    kind: 'finance.purchase',
    direction: 'purchase',
    revision: 1,
    title: `Hoa don ${sellerName}`,
    sellerName,
    buyerName: null,
    total: '1100000',
    issueDate: '2026-11-20',
    createdAt: '2026-11-23T01:00:00Z',
    legalEntityId: null,
    duplicateOf: null,
    signatureStatus: 'verified',
    failedChecks: 0,
    warnChecks: 0,
    unclassifiedLines: 0,
    learnedRuleIds: [],
    otherRuleLines: 0,
    requestedByAgent: null,
    requestedByMcp: null,
    extracted: true,
    voided: false,
    expiredAfterDays: null,
    supersededBy: null,
    ...over,
  };
}

function mountIntoScopedDom(harness: ReturnType<typeof createScopedDomHarness>): {
  container: FakeDomNode;
  root: ReturnType<typeof createRoot>;
} {
  const body = harness.installScopedDom();
  (globalThis.document as unknown as Record<string, unknown>).oninput = null;
  (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  harness.setMountedRoot(root);
  return { container, root };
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

const reactProps = (node: FakeDomNode): Record<string, unknown> => {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  return key ? ((node as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {};
};

describe('InboxPage hover/focus-intent and idle top-2 prefetch wiring (#14226)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('vi');
    testState.queryClient.clear();
    testState.slug = 'acme';
    testState.currentOrg = 'acme';
    testState.search = {};
    testState.rowsByStatus = {};
    testState.inboxGetCalls = [];
    testState.revisionsById = {};
    testState.statusById = {};
    testState.viewport = 'wide';
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('warms top-2 proposals on idle, normalizes UUID links, handles hover/focus intent, and refetches invalidated entries', async () => {
    testState.rowsByStatus = {
      pending: [
        makeRow(P1_ID, 'NCC Mot'),
        makeRow(P2_ID, 'NCC Hai'),
        makeRow(P3_ID.toUpperCase(), 'NCC Ba'),
      ],
    };
    const mounted = mountIntoScopedDom(domHarness);
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).visibilityState = 'visible';
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).hidden = false;

    await act(async () => {
      mounted.root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <InboxPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => mounted.container.querySelectorAll('[data-proposal-link]').length === 3,
      '3 proposal links rendered',
    );

    const links = mounted.container.querySelectorAll('[data-proposal-link]');
    expect(links[2]?.getAttribute('href')).toBe(`/acme/inbox/${P3_ID}`);

    // Wait for setTimeout(300) idle warming fallback.
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 380));
    });
    await waitUntil(() => testState.inboxGetCalls.length >= 2, 'idle warm top 2 proposals');
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
    });
    expect(testState.inboxGetCalls).toEqual([{ id: P1_ID }, { id: P2_ID }]);

    // Touch pointerEnter is ignored and pointer leave before 120ms cancels hover prefetch.
    const onEnter3 = reactProps(links[2]!).onPointerEnter as ((e: { pointerType: string }) => void) | undefined;
    const onLeave3 = reactProps(links[2]!).onPointerLeave as (() => void) | undefined;
    const onFocus3 = reactProps(links[2]!).onFocus as ((e: { currentTarget: FakeDomNode; relatedTarget: FakeDomNode | null }) => void) | undefined;
    const onBlur3 = reactProps(links[2]!).onBlur as ((e: { currentTarget: FakeDomNode; relatedTarget: FakeDomNode | null }) => void) | undefined;
    expect(typeof onEnter3).toBe('function');
    expect(typeof onLeave3).toBe('function');
    expect(typeof onFocus3).toBe('function');
    expect(typeof onBlur3).toBe('function');

    await act(async () => {
      onEnter3?.({ pointerType: 'touch' });
      await new Promise<void>((resolve) => setTimeout(resolve, 160));
    });
    expect(testState.inboxGetCalls).toHaveLength(2);

    await act(async () => {
      onEnter3?.({ pointerType: 'mouse' });
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      onLeave3?.();
      await new Promise<void>((resolve) => setTimeout(resolve, 160));
    });
    expect(testState.inboxGetCalls).toHaveLength(2);

    // Sustained hover past 120ms warms normalized P3.
    await act(async () => {
      onEnter3?.({ pointerType: 'mouse' });
      await new Promise<void>((resolve) => setTimeout(resolve, 140));
    });
    await waitUntil(() => testState.inboxGetCalls.length >= 3, 'sustained hover warms P3');
    expect(testState.inboxGetCalls).toEqual([
      { id: P1_ID },
      { id: P2_ID },
      { id: P3_ID },
    ]);

    // Hovering already-warmed P1 makes zero duplicate requests.
    const onEnter1 = reactProps(links[0]!).onPointerEnter as ((e: { pointerType: string }) => void) | undefined;
    await act(async () => {
      onEnter1?.({ pointerType: 'mouse' });
      await new Promise<void>((resolve) => setTimeout(resolve, 160));
    });
    expect(testState.inboxGetCalls).toHaveLength(3);

    // Invalidated approval entry IS refetched on hover so stale decisions never linger.
    await testState.queryClient.invalidateQueries({
      queryKey: ['inbox', 'get', { input: { id: P1_ID }, type: 'query' }],
      exact: true,
    });
    await act(async () => {
      onEnter1?.({ pointerType: 'mouse' });
      await new Promise<void>((resolve) => setTimeout(resolve, 140));
    });
    await waitUntil(() => testState.inboxGetCalls.length >= 4, 'hover refetches invalidated P1');
    expect(testState.inboxGetCalls).toHaveLength(4);
    expect(testState.inboxGetCalls[3]).toEqual({ id: P1_ID });

    // Early blur cancels focus-intent prefetch; sustained focus warms after invalidation.
    await testState.queryClient.invalidateQueries({
      queryKey: ['inbox', 'get', { input: { id: P3_ID }, type: 'query' }],
      exact: true,
    });
    await act(async () => {
      onFocus3?.({ currentTarget: links[2]!, relatedTarget: null });
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      onBlur3?.({ currentTarget: links[2]!, relatedTarget: null });
      await new Promise<void>((resolve) => setTimeout(resolve, 160));
    });
    expect(testState.inboxGetCalls).toHaveLength(4);

    await act(async () => {
      onFocus3?.({ currentTarget: links[2]!, relatedTarget: null });
      await new Promise<void>((resolve) => setTimeout(resolve, 140));
    });
    await waitUntil(() => testState.inboxGetCalls.length >= 5, 'sustained focus refetches invalidated P3');
    expect(testState.inboxGetCalls).toHaveLength(5);
    expect(testState.inboxGetCalls[4]).toEqual({ id: P3_ID });
  });

  it('cancels idle warming on hidden tab, status filter change, org switch, and epoch bump', async () => {
    testState.rowsByStatus = {
      pending: [makeRow(P1_ID, 'NCC Mot'), makeRow(P2_ID, 'NCC Hai')],
      approved: [makeRow(P3_ID, 'NCC Ba', { status: 'approved' })],
    };
    const mounted = mountIntoScopedDom(domHarness);
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).visibilityState = 'hidden';
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).hidden = true;

    await act(async () => {
      mounted.root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <InboxPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => mounted.container.querySelectorAll('[data-proposal-link]').length === 2,
      '2 proposal links rendered while hidden',
    );
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 380));
    });
    expect(testState.inboxGetCalls).toEqual([]);

    // Become visible while switching to approved tab; only approved item P3 should warm.
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).visibilityState = 'visible';
    (globalThis.document as unknown as { visibilityState: string; hidden: boolean }).hidden = false;
    testState.search = { status: 'approved' };
    await act(async () => {
      mounted.root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <InboxPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => mounted.container.querySelectorAll('[data-proposal-link]').length === 1,
      'approved tab rendered',
    );
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 340));
    });
    await waitUntil(() => testState.inboxGetCalls.length >= 1, 'idle warm approved P3');
    expect(testState.inboxGetCalls).toEqual([{ id: P3_ID }]);

    // Epoch bump / org mismatch suppresses idle warm on newly rendered items.
    testState.inboxGetCalls = [];
    testState.currentOrg = 'other';
    bumpCacheEpoch(testState.queryClient);
    testState.search = { status: 'pending' };
    await act(async () => {
      mounted.root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <InboxPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 380));
    });
    expect(testState.inboxGetCalls).toEqual([]);
  });
});
