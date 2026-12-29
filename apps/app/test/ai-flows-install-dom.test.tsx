// SPDX-License-Identifier: AGPL-3.0-only
// Mounted tests of the one-click template install on Ludy AI > Flows (#13613): what is sent to the server, what each answer does
// to the screen, and that a double click or a retry cannot add a template twice. The header, the tabs, the builder and the
// dialogs are stand-ins: the fake DOM draws no portals, and the builder has its own tests.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowTemplateView } from '@ludy/kernel-contract';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  slug: 'demo',
  currentOrg: 'demo' as string | null,
  orgId: '01900000-0000-7000-8000-00000000000a',
  templates: [] as unknown[],
  templatesError: null as Error | null,
  install: null as unknown as (input: Record<string, unknown>) => Promise<unknown>,
  installCalls: [] as Array<Record<string, unknown>>,
  getFlow: null as unknown as (input: { flowId: string }) => Promise<unknown>,
  getCalls: [] as Array<{ flowId: string }>,
  toasts: [] as Array<{ message: string; tone: string }>,
  flows: [] as unknown[],
}));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useParams: () => ({ slug: state.slug }),
  Link: ({ children }: { children?: ReactNode }) => <a href="/">{children}</a>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  state.queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const answers: Record<string, () => unknown> = {
    'org.get': () => ({ orgId: state.orgId, slug: state.slug, role: 'owner', members: [], permissions: [] }),
    'flows.list': () => state.flows,
    'flows.templatesList': () => {
      if (state.templatesError) throw state.templatesError;
      return state.templates;
    },
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: async () => answers[path.join('.')]?.() ?? [],
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      flows: {
        get: (input: { flowId: string }) => {
          state.getCalls.push(input);
          return state.getFlow(input);
        },
        installTemplate: (input: Record<string, unknown>) => {
          state.installCalls.push(input);
          return state.install(input);
        },
      },
    },
    queryClient: state.queryClient,
    getCurrentOrg: () => state.currentOrg,
    errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
    takeOrgLeftNotice: () => null,
  };
});

vi.mock('../src/lib/org-modules.ts', () => ({ installedModules: () => ['finance'], useModulesVersion: () => 0 }));
vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone = 'success') => void state.toasts.push({ message, tone }),
}));
vi.mock('../src/components/ui.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/components/ui.tsx')>()),
  PageCanvas: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
  PageHeader: ({ title, actions }: { title: string; actions?: ReactNode }) => (
    <div>
      <h1>{title}</h1>
      {actions}
    </div>
  ),
}));
vi.mock('../src/components/entity-switcher.tsx', () => ({ useLegalEntity: () => ({ entities: [], settled: true }) }));
vi.mock('../src/components/confirm-dialog.tsx', () => ({ ConfirmDialog: () => null }));
vi.mock('../src/components/flows/flow-runs-drawer.tsx', () => ({ FlowRunsDrawer: () => null }));
vi.mock('../src/components/flows/flow-list.tsx', () => ({ FlowList: () => <div data-testid="my-flows" /> }));
vi.mock('../src/components/flows/flow-builder-sheet.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/components/flows/flow-builder-sheet.tsx')>()),
  FlowBuilderSheet: ({ open, initial }: { open: boolean; initial: { mode: string; flowId?: string } }) =>
    open ? <div data-testid="builder" data-mode={initial.mode} data-flow={initial.flowId} /> : null,
}));
vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: () => null,
  SheetBody: () => null,
  SheetContent: () => null,
  SheetDescription: () => null,
  SheetFooter: () => null,
  SheetHeader: () => null,
  SheetTitle: () => null,
}));
vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, useContext } = await import('react');
  const Ctx = createContext<{ value: string; change: (next: string) => void }>({ value: '', change: () => undefined });
  return {
    Tabs: ({ value, onValueChange, children }: { value: string; onValueChange: (next: string) => void; children?: ReactNode }) => (
      <Ctx.Provider value={{ value, change: onValueChange }}>{children}</Ctx.Provider>
    ),
    TabsList: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    TabsTrigger: ({ value, children, ...rest }: { value: string; children?: ReactNode; 'data-testid'?: string }) => {
      const ctx = useContext(Ctx);
      return (
        <button type="button" data-testid={rest['data-testid']} onClick={() => ctx.change(value)}>
          {children}
        </button>
      );
    },
    TabsContent: ({ value, children }: { value: string; children?: ReactNode }) =>
      useContext(Ctx).value === value ? <div>{children}</div> : null,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { AiFlowsPage } = await import('../src/routes/ai-flows.tsx');

const FLOW_ID = '01900000-0000-7000-8000-000000000101';
const KEY = 'invoice_overdue_7d_reminder';
const toasts = viMessages.aiFlowsPage.toast;

const template = (over: Partial<FlowTemplateView> = {}): FlowTemplateView => ({
  templateKey: KEY,
  titleVi: 'Hóa đơn quá hạn',
  titleEn: 'Overdue invoice',
  descriptionVi: 'Ly soạn lời nhắc.',
  descriptionEn: 'Ly drafts a reminder.',
  category: 'finance_ar',
  triggerType: 'schedule',
  triggerEvent: 'finance.invoice.overdue',
  requiredModules: ['finance'],
  missingModules: [],
  readyForOrg: true,
  hasAiStep: true,
  maxRisk: 'R2',
  autoActionCount: 0,
  proposalActionCount: 1,
  installedFlowIds: [],
  ...over,
});

const flow = (status: 'enabled' | 'draft' | 'archived') => ({
  id: FLOW_ID,
  name: 'Hóa đơn quá hạn',
  description: null,
  templateKey: KEY,
  status,
  triggerType: 'schedule',
  triggerEvent: 'finance.invoice.overdue',
  triggerConfig: {},
  conditions: { combinator: 'and', rules: [] },
  steps: [{ id: 's1', kind: 'action', actionType: 'kernel.notification.dispatch', config: {} }],
  legalEntityId: null,
});

describe('one-click template install (#13613)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.slug = 'demo';
    state.currentOrg = 'demo';
    state.orgId = '01900000-0000-7000-8000-00000000000a';
    state.templates = [template()];
    state.templatesError = null;
    state.installCalls = [];
    state.getCalls = [];
    state.toasts = [];
    state.flows = [];
    state.install = () => Promise.resolve(flow('enabled'));
    state.getFlow = () => Promise.resolve(flow('enabled'));
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });

  const byId = (container: FakeDomNode, id: string) => container.querySelector(`[data-testid="${id}"]`);

  async function waitFor(container: FakeDomNode, id: string): Promise<FakeDomNode> {
    for (let i = 0; i < 60; i += 1) {
      const found = byId(container, id);
      if (found) return found;
      await settle();
    }
    throw new Error(`Timed out waiting for ${id}`);
  }

  async function click(node: FakeDomNode): Promise<void> {
    await act(async () => {
      node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await settle();
  }

  async function openTemplates(locale: 'vi' | 'en' = 'vi'): Promise<FakeDomNode> {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
            <AiFlowsPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await click(await waitFor(container, 'flows-tab-templates'));
    return container;
  }

  it('installs and enables a ready template, then shows My flows', async () => {
    const container = await openTemplates('vi');
    await click(await waitFor(container, `template-install-btn-${KEY}`));

    expect(state.installCalls).toEqual([
      { templateKey: KEY, name: 'Hóa đơn quá hạn', locale: 'vi', enable: true, idempotencyKey: expect.any(String) },
    ]);
    expect(state.toasts).toEqual([{ message: toasts.templateEnabled, tone: 'success' }]);
    expect(byId(container, 'my-flows')).not.toBeNull();
    expect(byId(container, 'builder')).toBeNull();
  });

  it('forwards the active English locale to flows.installTemplate (#13615)', async () => {
    const container = await openTemplates('en');
    await click(await waitFor(container, `template-install-btn-${KEY}`));

    expect(state.installCalls).toEqual([
      { templateKey: KEY, name: 'Overdue invoice', locale: 'en', enable: true, idempotencyKey: expect.any(String) },
    ]);
  });

  it('forwards the active English locale when customizing a new template (#13615)', async () => {
    state.install = () => Promise.resolve(flow('draft'));
    const container = await openTemplates('en');
    await click(await waitFor(container, `template-customize-btn-${KEY}`));

    expect(state.installCalls).toEqual([
      { templateKey: KEY, name: 'Overdue invoice', locale: 'en', enable: false, idempotencyKey: expect.any(String) },
    ]);
    expect(byId(container, 'builder')?.getAttribute('data-flow')).toBe(FLOW_ID);
  });

  it('opens the draft in the builder when the server found no target for a step', async () => {
    state.install = () => Promise.resolve(flow('draft'));
    const container = await openTemplates();
    await click(await waitFor(container, `template-install-btn-${KEY}`));

    expect(state.toasts).toEqual([{ message: toasts.templateNeedsTarget, tone: 'success' }]);
    const builder = byId(container, 'builder');
    expect(builder?.getAttribute('data-mode')).toBe('edit');
    expect(builder?.getAttribute('data-flow')).toBe(FLOW_ID);
  });

  it('asks for a draft only when an app is off or the person wants to customize', async () => {
    state.install = () => Promise.resolve(flow('draft'));
    state.templates = [template({ missingModules: ['finance'], readyForOrg: false })];
    const container = await openTemplates();
    await click(await waitFor(container, `template-install-btn-${KEY}`));
    expect(state.installCalls[0]?.enable).toBe(false);
    expect(state.toasts).toEqual([{ message: toasts.templateDraft, tone: 'success' }]);
    expect(byId(container, 'builder')).toBeNull();

  });

  it('customizes a new template as a draft opened in the builder', async () => {
    state.install = () => Promise.resolve(flow('draft'));
    const container = await openTemplates();
    await click(await waitFor(container, `template-customize-btn-${KEY}`));
    expect(state.installCalls[0]?.enable).toBe(false);
    expect(byId(container, 'builder')?.getAttribute('data-flow')).toBe(FLOW_ID);
  });

  it('opens the flow already added instead of adding a second copy', async () => {
    state.templates = [template({ installedFlowIds: [FLOW_ID] })];
    state.flows = [flow('enabled')];
    const container = await openTemplates();
    await click(await waitFor(container, `template-customize-btn-${KEY}`));
    expect(state.installCalls).toEqual([]);
    expect(state.getCalls).toEqual([]);
    expect(byId(container, 'builder')?.getAttribute('data-flow')).toBe(FLOW_ID);
  });

  it('fetches via flows.get and opens the builder when Customize targets a flow outside the cached list (#13615)', async () => {
    let resolveGet: (value: unknown) => void = () => undefined;
    state.templates = [template({ installedFlowIds: [FLOW_ID] })];
    state.flows = [];
    state.getFlow = () => new Promise((resolve) => (resolveGet = resolve));

    const container = await openTemplates();
    const customizeBtn = await waitFor(container, `template-customize-btn-${KEY}`);
    await act(async () => {
      customizeBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      customizeBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    // Deduplicated to a single flows.get call, stays on Templates tab with loading indicator until resolved.
    expect(state.installCalls).toEqual([]);
    expect(state.getCalls).toEqual([{ flowId: FLOW_ID }]);
    expect(byId(container, 'flow-templates-gallery')).not.toBeNull();
    expect(byId(container, 'builder')).toBeNull();
    expect(byId(container, `template-customize-btn-${KEY}`)?.getAttribute('aria-busy')).toBe('true');

    await act(async () => resolveGet(flow('enabled')));
    await settle();

    expect(byId(container, 'my-flows')).not.toBeNull();
    const builder = byId(container, 'builder');
    expect(builder?.getAttribute('data-mode')).toBe('edit');
    expect(builder?.getAttribute('data-flow')).toBe(FLOW_ID);
  });

  it('shows an error toast and stays on Templates when flows.get fallback fails (#13615)', async () => {
    state.templates = [template({ installedFlowIds: [FLOW_ID] })];
    state.flows = [];
    state.getFlow = () => Promise.reject(new Error('Flow not found'));

    const container = await openTemplates();
    await click(await waitFor(container, `template-customize-btn-${KEY}`));

    expect(state.getCalls).toEqual([{ flowId: FLOW_ID }]);
    expect(state.toasts).toEqual([{ message: 'Flow not found', tone: 'error' }]);
    expect(byId(container, 'flow-templates-gallery')).not.toBeNull();
    expect(byId(container, 'builder')).toBeNull();
    expect(byId(container, `template-customize-btn-${KEY}`)?.getAttribute('aria-busy')).toBeNull();
  });

  it('shows unavailable toast and does not open builder if flows.get returns an archived flow (#13615)', async () => {
    state.templates = [template({ installedFlowIds: [FLOW_ID] })];
    state.flows = [];
    state.getFlow = () => Promise.resolve(flow('archived'));

    const container = await openTemplates();
    await click(await waitFor(container, `template-customize-btn-${KEY}`));

    expect(state.getCalls).toEqual([{ flowId: FLOW_ID }]);
    expect(state.toasts).toEqual([{ message: toasts.templateFlowUnavailable, tone: 'error' }]);
    expect(byId(container, 'flow-templates-gallery')).not.toBeNull();
    expect(byId(container, 'builder')).toBeNull();
  });

  it('ignores a stale flows.get resolution after switching tabs (#13615)', async () => {
    let resolveGet: (value: unknown) => void = () => undefined;
    state.templates = [template({ installedFlowIds: [FLOW_ID] })];
    state.flows = [];
    state.getFlow = () => new Promise((resolve) => (resolveGet = resolve));

    const container = await openTemplates();
    const customizeBtn = await waitFor(container, `template-customize-btn-${KEY}`);
    await act(async () => {
      customizeBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.getCalls).toEqual([{ flowId: FLOW_ID }]);

    // Switch away to My flows before flows.get resolves.
    await click(await waitFor(container, 'flows-tab-my-flows'));
    expect(byId(container, 'my-flows')).not.toBeNull();

    await act(async () => resolveGet(flow('enabled')));
    await settle();

    expect(byId(container, 'builder')).toBeNull();
    expect(state.toasts).toEqual([]);
  });

  it('ignores a stale flows.get rejection after switching tabs (#13615)', async () => {
    let rejectGet: (error: Error) => void = () => undefined;
    state.templates = [template({ installedFlowIds: [FLOW_ID] })];
    state.flows = [];
    state.getFlow = () => new Promise((_resolve, reject) => (rejectGet = reject));

    const container = await openTemplates();
    const customizeBtn = await waitFor(container, `template-customize-btn-${KEY}`);
    await act(async () => {
      customizeBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.getCalls).toEqual([{ flowId: FLOW_ID }]);

    // Switch away to My flows before flows.get rejects.
    await click(await waitFor(container, 'flows-tab-my-flows'));
    await act(async () => rejectGet(new Error('network reset')));
    await settle();

    expect(byId(container, 'builder')).toBeNull();
    expect(state.toasts).toEqual([]);
  });

  it('ignores a stale flows.get rejection after unmount (#13615)', async () => {
    let rejectGet: (error: Error) => void = () => undefined;
    state.templates = [template({ installedFlowIds: [FLOW_ID] })];
    state.flows = [];
    state.getFlow = () => new Promise((_resolve, reject) => (rejectGet = reject));

    const container = await openTemplates();
    const customizeBtn = await waitFor(container, `template-customize-btn-${KEY}`);
    await act(async () => {
      customizeBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.getCalls).toEqual([{ flowId: FLOW_ID }]);

    // Unmount before flows.get rejects: no post-unmount state updates or toasts.
    await dom.teardownScopedDom();
    rejectGet(new Error('network reset'));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(state.toasts).toEqual([]);
  });

  it('does not clobber Create builder if opened while installTemplate is pending (#13615)', async () => {
    let resolveInstall: (value: unknown) => void = () => undefined;
    state.install = () => new Promise((resolve) => (resolveInstall = resolve));

    const container = await openTemplates();
    const customizeBtn = await waitFor(container, `template-customize-btn-${KEY}`);
    await act(async () => {
      customizeBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.installCalls).toHaveLength(1);

    // User opens the Create builder while the template draft install is still in flight.
    await click(await waitFor(container, 'flows-create-btn'));
    expect(byId(container, 'builder')?.getAttribute('data-mode')).toBe('create');

    await act(async () => resolveInstall(flow('draft')));
    await settle();

    // Builder stays in create mode without being overwritten, while the toast confirms the draft was saved.
    expect(byId(container, 'builder')?.getAttribute('data-mode')).toBe('create');
    expect(state.toasts).toEqual([{ message: toasts.templateDraft, tone: 'success' }]);
  });

  it('marks a template as added before the server list is read again', async () => {
    const container = await openTemplates();
    await click(await waitFor(container, `template-install-btn-${KEY}`));
    state.templatesError = new Error('server busy');
    await click(await waitFor(container, 'flows-tab-templates'));
    expect(byId(container, `template-install-btn-${KEY}`)).toBeNull();
    expect(byId(container, `template-show-btn-${KEY}`)).not.toBeNull();
  });

  it('sends one request for a double click and reuses its key when a failed install is retried', async () => {
    let fail: (error: Error) => void = () => undefined;
    state.install = () => new Promise((_resolve, reject) => (fail = reject));
    const container = await openTemplates();
    const button = await waitFor(container, `template-install-btn-${KEY}`);
    await act(async () => {
      button.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      button.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.installCalls).toHaveLength(1);

    await act(async () => fail(new Error('connection lost')));
    await settle();
    expect(state.toasts).toEqual([{ message: 'connection lost', tone: 'error' }]);

    state.install = () => Promise.resolve(flow('enabled'));
    await click(await waitFor(container, `template-install-btn-${KEY}`));
    expect(state.installCalls).toHaveLength(2);
    expect(state.installCalls[1]?.idempotencyKey).toBe(state.installCalls[0]?.idempotencyKey);
  });

  it('offers a retry when the templates cannot be loaded', async () => {
    state.templatesError = new Error('server busy');
    const container = await openTemplates();
    expect((await waitFor(container, 'load-error')).textContent).toContain('server busy');
    state.templatesError = null;
    await click(await waitFor(container, 'load-error-retry'));
    expect(await waitFor(container, `flow-template-${KEY}`)).not.toBeNull();
  });

  it('does not write Org A flow id into Org B templates cache when switching org mid-install (#13693)', async () => {
    let resolveInstall: (value: unknown) => void = () => undefined;
    state.install = () => new Promise((resolve) => (resolveInstall = resolve));
    const orgBTemplates = [template({ installedFlowIds: [] })];

    const container = await openTemplates();
    const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');
    try {
      const installBtn = await waitFor(container, `template-install-btn-${KEY}`);
      await act(async () => {
        installBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(state.installCalls).toHaveLength(1);
      invalidateSpy.mockClear();

      // Simulate switching from Org A to Org B mid-install: bump cache epoch, switch active org, and seed Org B's gallery cache.
      bumpCacheEpoch(state.queryClient);
      state.slug = 'org-b';
      state.currentOrg = 'org-b';
      state.orgId = '01900000-0000-7000-8000-00000000000b';
      const templatesKey = ['flows', 'templatesList', {}];
      state.queryClient.setQueryData(templatesKey, orgBTemplates);

      await act(async () => resolveInstall(flow('enabled')));
      await settle();

      const cached = state.queryClient.getQueryData<FlowTemplateView[]>(templatesKey);
      expect(cached?.[0]?.installedFlowIds).toEqual([]);
      expect(state.toasts).toEqual([]);
      expect(invalidateSpy).not.toHaveBeenCalled();
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  it('skips setQueryData and toast after unmount in the same org while still invalidating flows (#13693)', async () => {
    let resolveInstall: (value: unknown) => void = () => undefined;
    state.install = () => new Promise((resolve) => (resolveInstall = resolve));
    const templatesKey = ['flows', 'templatesList', {}];

    const container = await openTemplates();
    const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');
    try {
      const installBtn = await waitFor(container, `template-install-btn-${KEY}`);
      await act(async () => {
        installBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(state.installCalls).toHaveLength(1);
      invalidateSpy.mockClear();

      await dom.teardownScopedDom();
      state.queryClient.setQueryData(templatesKey, [template({ installedFlowIds: [] })]);
      resolveInstall(flow('enabled'));
      await new Promise((resolve) => setTimeout(resolve, 10));

      const cached = state.queryClient.getQueryData<FlowTemplateView[]>(templatesKey);
      expect(cached?.[0]?.installedFlowIds).toEqual([]);
      expect(state.toasts).toEqual([]);
      expect(invalidateSpy).toHaveBeenCalled();
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  it('skips cache mutation, invalidation, and toast after unmount plus org switch (#13693)', async () => {
    let resolveInstall: (value: unknown) => void = () => undefined;
    state.install = () => new Promise((resolve) => (resolveInstall = resolve));
    const templatesKey = ['flows', 'templatesList', {}];

    const container = await openTemplates();
    const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');
    try {
      const installBtn = await waitFor(container, `template-install-btn-${KEY}`);
      await act(async () => {
        installBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(state.installCalls).toHaveLength(1);
      invalidateSpy.mockClear();

      await dom.teardownScopedDom();
      bumpCacheEpoch(state.queryClient);
      state.slug = 'org-b';
      state.currentOrg = 'org-b';
      state.orgId = '01900000-0000-7000-8000-00000000000b';
      state.queryClient.setQueryData(templatesKey, [template({ installedFlowIds: [] })]);
      resolveInstall(flow('enabled'));
      await new Promise((resolve) => setTimeout(resolve, 10));

      const cached = state.queryClient.getQueryData<FlowTemplateView[]>(templatesKey);
      expect(cached?.[0]?.installedFlowIds).toEqual([]);
      expect(state.toasts).toEqual([]);
      expect(invalidateSpy).not.toHaveBeenCalled();
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  it('does not mutate or invalidate Org B cache when Org A install fails mid-switch (#13693)', async () => {
    let rejectInstall: (error: Error) => void = () => undefined;
    state.install = () => new Promise((_resolve, reject) => (rejectInstall = reject));
    const templatesKey = ['flows', 'templatesList', {}];

    const container = await openTemplates();
    const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');
    try {
      const installBtn = await waitFor(container, `template-install-btn-${KEY}`);
      await act(async () => {
        installBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(state.installCalls).toHaveLength(1);
      invalidateSpy.mockClear();

      bumpCacheEpoch(state.queryClient);
      state.slug = 'org-b';
      state.currentOrg = 'org-b';
      state.orgId = '01900000-0000-7000-8000-00000000000b';
      state.queryClient.setQueryData(templatesKey, [template({ installedFlowIds: [] })]);

      await act(async () => rejectInstall(new Error('Org A install failed')));
      await settle();

      expect(state.toasts).toEqual([]);
      expect(invalidateSpy).not.toHaveBeenCalled();
    } finally {
      invalidateSpy.mockRestore();
    }
  });
});
