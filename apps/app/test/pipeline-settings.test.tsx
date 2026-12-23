// SPDX-License-Identifier: AGPL-3.0-only
// Component and logic tests for refactored PipelineSettings and in-place PipelineStagesDialog (#10660):
// semantic color dots, open vs closed section split, drag/arrow reorder, unified Name + % save form,
// read-only 100%/0% badges, deal-count delete protection, capacity counter (N / 12), and dialog footer link.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PipelineStage, SalesPipeline } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  pipelines: [] as SalesPipeline[],
  stages: [] as PipelineStage[],
  renameCalls: [] as Array<{ stageId: string; name: string }>,
  probCalls: [] as Array<{ stageId: string; winProbability: number }>,
  reorderCalls: [] as Array<{ stageIds: string[] }>,
  removeCalls: [] as Array<{ stageId: string }>,
  addCalls: [] as Array<{ name: string }>,
  pipelineCreateCalls: [] as Array<{ name: string; copyFromPipelineId?: string | null }>,
  pipelineUpdateCalls: [] as Array<{ pipelineId: string; name?: string }>,
  pipelineArchiveCalls: [] as Array<{ pipelineId: string }>,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, params, hash, ...rest }: { children?: ReactNode; to?: string; params?: Record<string, string>; hash?: string } & Record<string, unknown>) => {
    const href = `${(to ?? '').replace('$slug', params?.slug ?? '')}${hash ? `#${hash}` : ''}`;
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { cloneElement, createContext, createElement: h, isValidElement, useContext } = await import('react');
  const OpenCtx = createContext(false);
  const renderAs = (renderProp: unknown, props: Record<string, unknown>, children?: ReactNode) =>
    isValidElement(renderProp)
      ? cloneElement(renderProp as ReactElement<Record<string, unknown>>, props, children)
      : h('button', { type: 'button', ...props }, children);
  return {
    Dialog: ({ open = false, children }: { open?: boolean; children?: ReactNode }) => h(OpenCtx.Provider, { value: open }, children),
    DialogTrigger: ({ render: r, disabled, children }: { render?: unknown; disabled?: boolean; children?: ReactNode }) => renderAs(r, { disabled }, children),
    DialogClose: ({ render: r, onClick, children }: { render?: unknown; onClick?: () => void; children?: ReactNode }) => renderAs(r, { onClick }, children),
    DialogContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel?: string; [k: string]: unknown }) => {
      const open = useContext(OpenCtx);
      return open ? h('section', { role: 'dialog', 'data-close-label': closeLabel, ...rest }, children) : null;
    },
    DialogHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('header', rest, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('footer', rest, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input === undefined ? path : [...path, opts.input],
              queryFn: async () => (route === 'crm.pipeline.list' ? state.pipelines : state.stages),
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => {
            const route = path.join('.');
            return {
              mutationFn: async (input: Record<string, unknown>) => {
                if (route === 'crm.pipeline.create') {
                  state.pipelineCreateCalls.push(input as { name: string; copyFromPipelineId?: string | null });
                  const created: SalesPipeline = {
                    id: `pl-${state.pipelines.length + 1}`,
                    name: String(input.name),
                    isDefault: false,
                    position: state.pipelines.length + 1,
                    archivedAt: null,
                    openDealCount: 0,
                    stageCount: 6,
                    createdAt: '2026-12-23T00:00:00Z',
                    updatedAt: '2026-12-23T00:00:00Z',
                  };
                  state.pipelines = [...state.pipelines, created];
                  return created;
                }
                if (route === 'crm.pipeline.update') {
                  state.pipelineUpdateCalls.push(input as { pipelineId: string; name?: string });
                  state.pipelines = state.pipelines.map((p) => (p.id === input.pipelineId ? { ...p, name: String(input.name ?? p.name) } : p));
                  return state.pipelines.find((p) => p.id === input.pipelineId) ?? null;
                }
                if (route === 'crm.pipeline.archive') {
                  state.pipelineArchiveCalls.push(input as { pipelineId: string });
                  state.pipelines = state.pipelines.map((p) => (p.id === input.pipelineId ? { ...p, archivedAt: '2026-12-23T00:00:00Z' } : p));
                  return state.pipelines.find((p) => p.id === input.pipelineId) ?? null;
                }
                if (route === 'crm.pipeline.renameStage') {
                  state.renameCalls.push(input as { stageId: string; name: string });
                  state.stages = state.stages.map((s) => (s.id === input.stageId ? { ...s, name: String(input.name) } : s));
                  return state.stages;
                }
                if (route === 'crm.pipeline.setStageProbability') {
                  state.probCalls.push(input as { stageId: string; winProbability: number });
                  state.stages = state.stages.map((s) => (s.id === input.stageId ? { ...s, winProbability: Number(input.winProbability) } : s));
                  return state.stages;
                }
                if (route === 'crm.pipeline.reorderStages') {
                  state.reorderCalls.push(input as { stageIds: string[] });
                  return state.stages;
                }
                if (route === 'crm.pipeline.removeStage') {
                  state.removeCalls.push(input as { stageId: string });
                  state.stages = state.stages.filter((s) => s.id !== input.stageId);
                  return state.stages;
                }
                if (route === 'crm.pipeline.addStage') {
                  state.addCalls.push(input as { name: string });
                  return state.stages;
                }
                return state.stages;
              },
              ...opts,
            };
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input === undefined ? path : [...path, opts.input]);
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { PipelineSettings, reorderStageIds } = await import('../src/components/pipeline-settings.tsx');
const { PipelineStagesDialog } = await import('../src/components/pipeline-stages-dialog.tsx');

const SAMPLE_STAGES: PipelineStage[] = [
  { id: 's-new', name: 'Mới', kind: 'open', position: 1, winProbability: 10 },
  { id: 's-quote', name: 'Báo giá', kind: 'open', position: 2, winProbability: 50 },
  { id: 's-neg', name: 'Thương lượng', kind: 'open', position: 3, winProbability: 80 },
  { id: 's-won', name: 'Thắng', kind: 'won', position: 4, winProbability: 100 },
  { id: 's-lost', name: 'Thua', kind: 'lost', position: 5, winProbability: 0 },
];

describe('PipelineSettings & PipelineStagesDialog (#10660)', () => {
  const domHarness = createScopedDomHarness();
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    setActiveLocale('vi');
    state.pipelines = [];
    state.stages = SAMPLE_STAGES.map((s) => ({ ...s }));
    state.renameCalls = [];
    state.probCalls = [];
    state.reorderCalls = [];
    state.removeCalls = [];
    state.addCalls = [];
    state.pipelineCreateCalls = [];
    state.pipelineUpdateCalls = [];
    state.pipelineArchiveCalls = [];
    state.client.clear();
    state.client.setQueryData(['crm', 'pipeline', 'stages', {}], state.stages);
  });

  afterEach(async () => {
    if (activeRoot) {
      const root = activeRoot;
      activeRoot = null;
      await act(async () => {
        root.unmount();
      });
    }
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  it('reorders open stage IDs cleanly on drag-and-drop and ignores no-op drops', () => {
    expect(reorderStageIds(['s-new', 's-quote', 's-neg'], 's-neg', 's-new')).toEqual(['s-neg', 's-new', 's-quote']);
    expect(reorderStageIds(['s-new', 's-quote', 's-neg'], 's-new', 's-neg')).toEqual(['s-quote', 's-neg', 's-new']);
    expect(reorderStageIds(['s-new', 's-quote'], 's-new', 's-new')).toBeNull();
    expect(reorderStageIds(['s-new', 's-quote'], 's-missing', 's-new')).toBeNull();
  });

  it('renders open vs closed section split, color dots, drag handles, read-only 100%/0% badges, capacity counter, and deal-count delete protection', () => {
    const counts = new Map<string, number>([
      ['s-new', 3],
      ['s-quote', 0],
      ['s-neg', 1],
      ['s-won', 2],
      ['s-lost', 0],
    ]);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <PipelineSettings dealCountsByStage={counts} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="pipeline-open-stages"');
    expect(html).toContain('data-testid="pipeline-closed-stages"');
    expect(html).toContain(viMessages.deals.pipeline.openSection);
    expect(html).toContain(viMessages.deals.pipeline.closedSection);
    expect(html).toContain('data-testid="stage-capacity"');
    expect(html).toContain('5 / 12');

    // 5 semantic color dots (3 open + won + lost) and 3 drag handles (open stages only).
    expect(html.split('data-testid="stage-color-dot"')).toHaveLength(6);
    expect(html.split('data-testid="stage-drag-handle"')).toHaveLength(4);

    // Read-only 100% / 0% badges for Won and Lost.
    expect(html).toContain('data-testid="stage-fixed-probability-won"');
    expect(html).toContain('>100%<');
    expect(html).toContain('data-testid="stage-fixed-probability-lost"');
    expect(html).toContain('>0%<');

    // Deal counts shown and delete disabled with inline hint for open stages holding deals (s-new, s-neg), not s-quote (0).
    expect(html).toContain('3 deal');
    expect(html.split('data-testid="stage-delete-disabled"')).toHaveLength(3);
    expect(html.split('data-testid="stage-delete-blocked-hint"')).toHaveLength(3);
  });

  it('disables Add Stage and shows capacity notice when at 12 stages', () => {
    const fullStages: PipelineStage[] = [
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: `s-open-${idx}`,
        name: `Giai đoạn ${idx + 1}`,
        kind: 'open' as const,
        position: idx + 1,
        winProbability: 20,
      })),
      { id: 's-won', name: 'Thắng', kind: 'won', position: 11, winProbability: 100 },
      { id: 's-lost', name: 'Thua', kind: 'lost', position: 12, winProbability: 0 },
    ];
    state.client.setQueryData(['crm', 'pipeline', 'stages', {}], fullStages);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <PipelineSettings />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('12 / 12');
    expect(html).toContain('Đã đạt tối đa 12 giai đoạn.');
  });

  it('reorders open stages with arrow buttons cleanly', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <PipelineSettings />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const root = container as unknown as FakeDomNode;
    // Click moveDown on first open stage ("Mới").
    const moveDownBtn = root.querySelectorAll('button').find((b) => b.getAttribute('aria-label') === 'Đưa giai đoạn Mới xuống sau')!;
    expect(moveDownBtn).toBeDefined();
    await act(async () => {
      moveDownBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.reorderCalls).toEqual([{ stageIds: ['s-quote', 's-new', 's-neg'] }]);
  });

  it('disables deleting the last open stage via ConfirmDialog trigger disabled prop', () => {
    const singleOpenStages: PipelineStage[] = [
      { id: 's-only', name: 'Mới', kind: 'open', position: 1, winProbability: 20 },
      { id: 's-won', name: 'Thắng', kind: 'won', position: 2, winProbability: 100 },
      { id: 's-lost', name: 'Thua', kind: 'lost', position: 3, winProbability: 0 },
    ];
    state.client.setQueryData(['crm', 'pipeline', 'stages', {}], singleOpenStages);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <PipelineSettings />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('aria-label="Xóa giai đoạn Mới"');
    expect(html).toMatch(/disabled=""[^>]*aria-label="Xóa giai đoạn Mới"|aria-label="Xóa giai đoạn Mới"[^>]*disabled=""/);
  });

  it('renders PipelineStagesDialog with PipelineSettings and footer link to /$slug/settings/sales#sales-process', () => {
    const counts = new Map<string, number>([['s-new', 4]]);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <PipelineStagesDialog open onOpenChange={() => undefined} slug="acme" dealCountsByStage={counts} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="pipeline-stages-dialog"');
    expect(html).toContain(viMessages.deals.pipeline.dialogTitle);
    expect(html).toContain('data-testid="pipeline-open-stages"');
    expect(html).toContain('4 deal');
    expect(html).toContain('data-testid="pipeline-stages-settings-link"');
    expect(html).toContain('href="/acme/settings/sales#sales-process"');
  });

  it('renders multi-pipeline selector, active pipeline capacity (N / 5), rename/archive controls, and read-only archived notice (#11938)', () => {
    const samplePipelines: SalesPipeline[] = [
      {
        id: 'pl-default',
        name: 'Quy trình bán hàng',
        isDefault: true,
        position: 1,
        archivedAt: null,
        openDealCount: 2,
        stageCount: 5,
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
      },
      {
        id: 'pl-b2b',
        name: 'Bán sỉ B2B',
        isDefault: false,
        position: 2,
        archivedAt: null,
        openDealCount: 0,
        stageCount: 5,
        createdAt: '2026-12-02T00:00:00Z',
        updatedAt: '2026-12-02T00:00:00Z',
      },
      {
        id: 'pl-old',
        name: 'Quy trình cũ',
        isDefault: false,
        position: 3,
        archivedAt: '2026-12-10T00:00:00Z',
        openDealCount: 0,
        stageCount: 5,
        createdAt: '2026-12-03T00:00:00Z',
        updatedAt: '2026-12-10T00:00:00Z',
      },
    ];
    state.pipelines = samplePipelines;
    state.client.setQueryData(['crm', 'pipeline', 'list', { includeArchived: true }], samplePipelines);
    state.client.setQueryData(['crm', 'pipeline', 'stages', { pipelineId: 'pl-b2b' }], SAMPLE_STAGES.map((s) => ({ ...s, pipelineId: 'pl-b2b' })));
    state.client.setQueryData(['crm', 'pipeline', 'stages', { pipelineId: 'pl-old' }], SAMPLE_STAGES.map((s) => ({ ...s, pipelineId: 'pl-old' })));

    const activeHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <PipelineSettings initialPipelineId="pl-b2b" />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(activeHtml).toContain('data-testid="pipeline-manager-bar"');
    expect(activeHtml).toContain('data-testid="pipelines-capacity"');
    expect(activeHtml).toContain('2 / 5');
    expect(activeHtml).toContain('Bán sỉ B2B');
    expect(activeHtml).toContain('data-testid="pipeline-archive-btn"');

    const archivedHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <PipelineSettings initialPipelineId="pl-old" />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(archivedHtml).toContain('data-testid="pipeline-archived-notice"');
    expect(archivedHtml).toContain(viMessages.deals.pipeline.archivedReadOnly);
  });
});
