// SPDX-License-Identifier: AGPL-3.0-only
// Mounted React DOM tests for #2157: clicking a portal notification CTA updates the shell's kept entity immediately,
// and opening PortalListPage with ?legalEntityId= reconciles that entity, syncs the shell switcher, and strips the transient param.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_A = '00000000-0000-4000-8000-0000000000a1';
const ENTITY_B = '00000000-0000-4000-8000-0000000000b2';
const ENTITY_UNAUTH = '00000000-0000-4000-8000-0000000000e9';
const LIST_ID = '00000000-0000-4000-8000-0000000000c3';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  search: {} as Record<string, unknown>,
  navigated: [] as Array<Record<string, unknown>>,
  reconcileInputs: [] as Array<Record<string, unknown>>,
  reconcileFetchedInputs: [] as Array<Record<string, unknown>>,
  bookEntitiesLoader: null as null | (() => Promise<unknown>),
  keepCalls: [] as Array<{ slug: string; id: string }>,
  readIds: [] as string[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            if (route === 'portalList.reconcile' && opts?.input) {
              state.reconcileInputs.push(opts.input);
            }
            const key = opts?.input === undefined ? path : [...path, opts.input];
            return {
              queryKey: key,
              queryFn: async () => {
                if (route === 'bookEntities.list' && state.bookEntitiesLoader) {
                  return state.bookEntitiesLoader();
                }
                if (route === 'portalList.reconcile' && opts?.input) {
                  state.reconcileFetchedInputs.push(opts.input);
                }
                return state.qc.getQueryData(key) ?? null;
              },
            };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: async () => ({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      notifications: { read: vi.fn(async () => ({ read: 1 })) },
      portalList: { import: vi.fn() },
    },
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
    uploadFiles: vi.fn(),
  };
});

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['kernel', 'finance'],
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'finance'], mailEnabled: true, taxPortalSync: false }),
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => false,
  pollEvery: () => false,
  SAFETY_POLL_MS: 60_000,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  const navigate = (opts: Record<string, unknown>) => {
    state.navigated.push(opts);
  };
  return {
    useParams: () => ({ slug: 'hoa-mai' }),
    useSearch: () => state.search,
    useNavigate: () => navigate,
    useLocation: () => ({ pathname: '/o/hoa-mai/portal-invoices' }),
    Link: ({
      children,
      to,
      params,
      search,
      onClick,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      onClick?: () => void;
      [k: string]: unknown;
    }) => {
      const base = to.replace(/\$(\w+)/g, (_m, name: string) => params?.[name] ?? '');
      const entries = search ? Object.entries(search).filter(([, v]) => v !== undefined && v !== '') : [];
      const query = entries.length > 0 ? `?${new URLSearchParams(entries).toString()}` : '';
      return createElement(
        'a',
        {
          href: `${base}${query}`,
          onClick: (e: { preventDefault?: () => void }) => {
            e.preventDefault?.();
            onClick?.();
          },
          ...rest,
        },
        children,
      );
    },
  };
});

vi.mock('../src/lib/legal-entity-choice.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/legal-entity-choice.ts')>();
  return {
    ...actual,
    keepEntity: (slug: string, id: string) => {
      state.keepCalls.push({ slug, id });
      actual.keepEntity(slug, id);
    },
  };
});

// Install scoped DOM with `oninput`/`onchange` before loading react-dom/client.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { NotificationDetailActions } = await import('../src/components/notification-detail.tsx');
const { PortalListPage } = await import('../src/routes/portal-list.tsx');
const { keepEntity, keptEntity } = await import('../src/lib/legal-entity-choice.ts');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('portal notification legalEntityId DOM lifecycle (#2157)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.search = {};
    state.navigated = [];
    state.reconcileInputs = [];
    state.reconcileFetchedInputs = [];
    state.bookEntitiesLoader = null;
    state.readIds = [];
    keepEntity('hoa-mai', ENTITY_A);
    state.keepCalls = [];
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('switches the kept shell entity immediately when clicking a portal notification CTA link', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <NotificationDetailActions
              slug="hoa-mai"
              row={{
                type: 'one',
                item: {
                  id: '00000000-0000-4000-8000-000000000111',
                  kind: 'finance.portal_attention',
                  subjectType: 'finance.portal_list',
                  subjectId: LIST_ID,
                  legalEntityId: ENTITY_B,
                  detail: { period: '2024-05', missing: '1' },
                  createdAt: '2026-09-30T10:00:00.000Z',
                  read: false,
                },
              }}
              onMarkSingleRead={(id) => state.readIds.push(id)}
              onMarkGroupRead={() => undefined}
              markPending={false}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const link = body.querySelector('[data-testid="notification-primary-cta"]');
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toBe(`/o/hoa-mai/portal-invoices?period=2024-05&legalEntityId=${ENTITY_B}`);
    expect(keptEntity('hoa-mai')).toBe(ENTITY_A);

    await act(async () => {
      clickNode(link!);
    });

    expect(keptEntity('hoa-mai')).toBe(ENTITY_B);
    expect(state.readIds).toEqual(['00000000-0000-4000-8000-000000000111']);
  });

  const emptyReconcileData = {
    direction: 'purchase',
    period: { period: '2024-05', kind: 'month', from: '2024-05-01', to: '2024-05-31' },
    lists: [],
    summary: { portalInvoices: 0, matched: 0, unvaluedCount: 0, inInbox: 0, amountMismatch: 0, missing: 0, voidInLudy: 0, void: 0, notOnPortal: 0, declaredLate: 0, duplicateRows: 0 },
    items: [],
    truncated: false,
  };

  async function mountPortalList(): Promise<void> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <PortalListPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
  }

  it('queries the URL legalEntityId, syncs the shell entity choice, and removes the transient search param', async () => {
    state.search = { period: '2024-05', legalEntityId: ENTITY_B };
    state.qc.setQueryData(['org', 'get'], { role: 'owner' });
    state.qc.setQueryData(['bookEntities', 'list'], [
      { id: ENTITY_A, name: 'Trụ sở chính', isDefault: true },
      { id: ENTITY_B, name: 'Chi nhánh B', isDefault: false },
    ]);
    state.qc.setQueryData(['missingInvoices', 'status'], { contactEmail: null, reminderDay: null, mails: [] });
    state.qc.setQueryData(
      ['portalList', 'reconcile', { period: '2024-05', legalEntityId: ENTITY_B, direction: 'purchase' }],
      emptyReconcileData,
    );

    await mountPortalList();

    expect(state.reconcileInputs).toContainEqual({ period: '2024-05', legalEntityId: ENTITY_B, direction: 'purchase' });
    expect(state.reconcileInputs.some((i) => i.legalEntityId === ENTITY_A)).toBe(false);
    expect(state.keepCalls).toEqual([{ slug: 'hoa-mai', id: ENTITY_B }]);
    expect(keptEntity('hoa-mai')).toBe(ENTITY_B);
    expect(state.navigated).toContainEqual({
      to: '/o/$slug/portal-invoices',
      params: { slug: 'hoa-mai' },
      search: { period: '2024-05' },
      replace: true,
    });
  });

  it('ignores an invalid or unauthorized URL legalEntityId without calling keepEntity while stripping the query param', async () => {
    state.search = { period: '2024-05', legalEntityId: ENTITY_UNAUTH };
    state.qc.setQueryData(['org', 'get'], { role: 'owner' });
    state.qc.setQueryData(['bookEntities', 'list'], [
      { id: ENTITY_A, name: 'Trụ sở chính', isDefault: true },
      { id: ENTITY_B, name: 'Chi nhánh B', isDefault: false },
    ]);
    state.qc.setQueryData(['missingInvoices', 'status'], { contactEmail: null, reminderDay: null, mails: [] });
    state.qc.setQueryData(
      ['portalList', 'reconcile', { period: '2024-05', legalEntityId: ENTITY_A, direction: 'purchase' }],
      emptyReconcileData,
    );

    await mountPortalList();

    expect(state.reconcileInputs).toContainEqual({ period: '2024-05', legalEntityId: ENTITY_A, direction: 'purchase' });
    expect(state.reconcileInputs.some((i) => i.legalEntityId === ENTITY_UNAUTH)).toBe(false);
    expect(state.reconcileFetchedInputs.some((i) => i.legalEntityId === ENTITY_UNAUTH)).toBe(false);
    expect(state.keepCalls).toEqual([]);
    expect(keptEntity('hoa-mai')).toBe(ENTITY_A);
    expect(state.navigated).toContainEqual({
      to: '/o/$slug/portal-invoices',
      params: { slug: 'hoa-mai' },
      search: { period: '2024-05' },
      replace: true,
    });
  });

  it('waits until visible entities settle and never issues an unauthorized entity query while replacing', async () => {
    state.search = { period: '2024-05', legalEntityId: ENTITY_UNAUTH };
    state.qc.setQueryData(['org', 'get'], { role: 'owner' });
    state.qc.setQueryData(['missingInvoices', 'status'], { contactEmail: null, reminderDay: null, mails: [] });
    let resolveEntities!: (rows: Array<{ id: string; name: string; isDefault: boolean }>) => void;
    state.bookEntitiesLoader = () =>
      new Promise((resolve) => {
        resolveEntities = resolve;
      });

    await mountPortalList();

    expect(state.reconcileFetchedInputs).toEqual([]);
    expect(state.reconcileInputs.some((i) => i.legalEntityId === ENTITY_UNAUTH)).toBe(false);
    expect(state.keepCalls).toEqual([]);
    expect(state.navigated).toEqual([]);

    await act(async () => {
      resolveEntities([
        { id: ENTITY_A, name: 'Trụ sở chính', isDefault: true },
        { id: ENTITY_B, name: 'Chi nhánh B', isDefault: false },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(state.reconcileFetchedInputs).toEqual([{ period: '2024-05', legalEntityId: ENTITY_A, direction: 'purchase' }]);
    expect(state.reconcileInputs.some((i) => i.legalEntityId === ENTITY_UNAUTH)).toBe(false);
    expect(state.keepCalls).toEqual([]);
    expect(keptEntity('hoa-mai')).toBe(ENTITY_A);
    expect(state.navigated).toContainEqual({
      to: '/o/$slug/portal-invoices',
      params: { slug: 'hoa-mai' },
      search: { period: '2024-05' },
      replace: true,
    });
  });
});
