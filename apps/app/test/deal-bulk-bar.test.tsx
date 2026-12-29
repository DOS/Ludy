// SPDX-License-Identifier: AGPL-3.0-only
// Component & DealsPage List View tests for Wave 3 S4 multi-select bulk actions (#11030):
// bounded select-all (DEAL_BULK_MAX = 50), viewer CSV-only guard, human confirmation modal
// (Move Stage + Lost reason, Reassign Owner, Set/Clear Close Date), skipped feedback,
// reset on view/org change, EN/VI i18n parity, and zero coworker chat buttons.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEAL_BULK_MAX,
  type Deal,
  type DealBulkUpdate,
  type DealBulkUpdateResult,
  type PipelineStage,
  type SalesPipeline,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const USER_OWNER = '01900000-0000-7000-8000-000000000040';
const USER_MEMBER = '01900000-0000-7000-8000-000000000041';
const STAGE_OPEN = '01900000-0000-7000-8000-000000000101';
const STAGE_QUOTE = '01900000-0000-7000-8000-000000000102';
const STAGE_LOST = '01900000-0000-7000-8000-000000000103';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  slug: 'acme',
  role: 'owner' as 'owner' | 'admin' | 'member' | 'viewer',
  pipelines: [] as SalesPipeline[],
  stages: [] as PipelineStage[],
  deals: [] as Deal[],
  hasNextPage: false,
  bulkCalls: [] as DealBulkUpdate[],
  bulkResponse: null as DealBulkUpdateResult | null,
  downloadedCsv: [] as { filename: string; content: string }[],
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: state.slug }),
  useSearch: () => ({ tab: 'list' }),
  useNavigate: () => () => Promise.resolve(),
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) => (
    <a href={to ?? '#'} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false, modules: ['kernel', 'crm'] }),
}));

vi.mock('../src/lib/deal-csv-export.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/deal-csv-export.ts')>();
  return {
    ...actual,
    downloadDealsCsv: (filename: string, content: string) => {
      state.downloadedCsv.push({ filename, content });
    },
  };
});

vi.mock('../src/components/sales-week-card.tsx', () => ({
  SalesWeekCard: () => <div data-testid="stub-sales-week" />,
}));

vi.mock('../src/components/deal-next-steps.tsx', () => ({
  DealNextSteps: () => <div data-testid="stub-next-steps" />,
  useNextStepCount: () => 0,
}));

vi.mock('../src/components/view-tabs.tsx', () => ({
  ViewTabs: () => <div data-testid="stub-view-tabs" />,
}));

vi.mock('../src/components/deal-board.tsx', () => ({
  DealBoard: () => <div data-testid="stub-deal-board" />,
  DealsEmpty: () => <div data-testid="stub-deals-empty" />,
}));

vi.mock('../src/components/deal-create-dialog.tsx', () => ({
  CreateDealDialog: () => null,
}));

vi.mock('../src/components/pipeline-stages-dialog.tsx', () => ({
  PipelineStagesDialog: () => null,
}));

vi.mock('@ludy/ui/components/dropdown-menu', async () => {
  const { cloneElement, createElement: h, isValidElement } = await import('react');
  const renderAs = (renderProp: unknown, props: Record<string, unknown>, children?: ReactNode) =>
    isValidElement(renderProp)
      ? cloneElement(renderProp as ReactElement<Record<string, unknown>>, props, children)
      : h('button', { type: 'button', ...props }, children);
  return {
    DropdownMenu: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DropdownMenuTrigger: ({ render: r, children }: { render?: unknown; children?: ReactNode }) => renderAs(r, {}, children),
    DropdownMenuContent: ({ children }: { children?: ReactNode }) => h('div', { role: 'menu' }, children),
    DropdownMenuItem: ({ onClick, children }: { onClick?: () => void; children?: ReactNode }) => h('button', { type: 'button', onClick }, children),
    DropdownMenuSeparator: () => h('hr'),
    DropdownMenuRadioGroup: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DropdownMenuRadioItem: ({ children }: { children?: ReactNode }) => h('button', { type: 'button' }, children),
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      checked,
      indeterminate,
      disabled,
      onCheckedChange,
      ...rest
    }: {
      checked?: boolean;
      indeterminate?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
      [k: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': indeterminate ? 'mixed' : Boolean(checked),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { cloneElement, createElement: h, isValidElement } = await import('react');
  const renderAs = (renderProp: unknown, props: Record<string, unknown>, children?: ReactNode) =>
    isValidElement(renderProp)
      ? cloneElement(renderProp as ReactElement<Record<string, unknown>>, props, children)
      : h('button', { type: 'button', ...props }, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? h('div', { 'data-slot': 'dialog' }, children) : null),
    DialogTrigger: ({ render: r, disabled, children }: { render?: unknown; disabled?: boolean; children?: ReactNode }) =>
      renderAs(r, { disabled }, children),
    DialogClose: ({ render: r, onClick, children }: { render?: unknown; onClick?: () => void; children?: ReactNode }) =>
      renderAs(r, { onClick }, children),
    DialogContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel?: string; [k: string]: unknown }) =>
      h('section', { role: 'dialog', 'data-close-label': closeLabel, ...rest }, children),
    DialogHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('header', rest, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('footer', rest, children),
  };
});

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: ((v: string) => void) | undefined }>({ value: '' });
  return {
    Tabs: ({
      value,
      onValueChange,
      children,
      ...rest
    }: {
      value: string;
      onValueChange?: ((v: string) => void) | undefined;
      children?: ReactNode;
      [k: string]: unknown;
    }) => h(TabsCtx.Provider, { value: { value, onValueChange } }, h('div', rest, children)),
    TabsList: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', { role: 'tablist', ...rest }, children),
    TabsTrigger: ({ value, children, ...rest }: { value: string; children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(TabsCtx);
      return h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'data-tab-value': value,
          'aria-selected': ctx.value === value,
          onClick: () => ctx.onValueChange?.(value),
          ...rest,
        },
        children,
      );
    },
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
              queryFn: async () => {
                if (route === 'org.get') {
                  return {
                    role: state.role,
                    members: [
                      { userId: USER_OWNER, displayName: 'Nguyễn Chủ', email: 'owner@example.com' },
                      { userId: USER_MEMBER, displayName: 'Trần Sales', email: 'sales@example.com' },
                    ],
                  };
                }
                if (route === 'crm.pipeline.list') return state.pipelines;
                if (route === 'crm.pipeline.stages') {
                  const input = opts?.input as { pipelineId?: string | null } | undefined;
                  if (input?.pipelineId) {
                    return state.stages.filter((s) => s.pipelineId === input.pipelineId);
                  }
                  return state.stages;
                }
                if (route === 'crm.deals.board') {
                  return {
                    columns: state.stages.map((s) => ({
                      stage: s,
                      count: state.deals.filter((d) => d.stageId === s.id).length,
                      total: '15000000',
                      cards: state.deals.filter((d) => d.stageId === s.id),
                      truncated: false,
                    })),
                  };
                }
                if (route === 'crm.contacts.hygieneBatch') return { items: [] };
                return {};
              },
            };
          };
        }
        if (prop === 'infiniteOptions') {
          return (opts?: Record<string, unknown>) => ({
            queryKey: path,
            queryFn: async () => ({
              items: state.deals,
              next: state.hasNextPage
                ? { createdAt: '2026-12-01T00:00:00.000Z', id: '01900000-0000-7000-8000-000000009999' }
                : null,
            }),
            ...opts,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => {
            const route = path.join('.');
            return {
              mutationFn: async (input: unknown) => {
                if (route === 'crm.deals.bulkUpdate') {
                  state.bulkCalls.push(input as DealBulkUpdate);
                  return state.bulkResponse ?? { updatedIds: (input as DealBulkUpdate).dealIds, skippedIds: [] };
                }
                return {};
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
    clientForOrg: () => node([]),
    queryClient: state.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

// Install scoped DOM before loading react-dom/client so React 19 binds handlers cleanly on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { DealBulkBar } = await import('../src/components/deal-bulk-bar.tsx');
const { DealsPage } = await import('../src/routes/deals.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

const DEFAULT_STAGES: PipelineStage[] = [
  { id: STAGE_OPEN, name: 'Mới', kind: 'open', position: 1, winProbability: 10 },
  { id: STAGE_QUOTE, name: 'Báo giá', kind: 'open', position: 2, winProbability: 50 },
  { id: STAGE_LOST, name: 'Thua', kind: 'lost', position: 3, winProbability: 0 },
];

function makeDeal(index: number, overrides: Partial<Deal> = {}): Deal {
  const hex = String(index).padStart(12, '0');
  return {
    id: `01900000-0000-7000-8000-${hex}`,
    partyId: '01900000-0000-7000-8000-000000000010',
    partyName: `Công ty ${index}`,
    title: `Cơ hội ${index}`,
    amount: '15000000.00',
    currency: 'VND',
    stageId: STAGE_OPEN,
    stageKind: 'open',
    expectedClose: '2026-12-31',
    ownerUserId: USER_OWNER,
    lostReason: null,
    closedAt: null,
    version: 1,
    canDelete: true,
    followUp: null,
    partyDuplicateOf: null,
    createdAt: '2026-12-01T09:00:00.000Z',
    updatedAt: '2026-12-01T09:00:00.000Z',
    actorOrigin: 'ui',
    tainted: false,
    referredByPartyId: null,
    referredByPartyName: null,
    referredByOrigin: 'ui',
    referralWonAt: null,
    ...overrides,
  };
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return root.querySelector(`[data-testid="${testId}"]`);
}

function findAllByTestId(root: FakeDomNode, testId: string): FakeDomNode[] {
  return root.querySelectorAll(`[data-testid="${testId}"]`);
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function typeInput(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function submitForm(container: FakeDomNode): void {
  const form = container.querySelector('form');
  if (!form) throw new Error('Form not found');
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
  });
}

describe('DealBulkBar and DealsPage bulk actions (#11030)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('vi');
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    state.slug = 'acme';
    state.role = 'owner';
    state.pipelines = [];
    state.stages = DEFAULT_STAGES;
    state.deals = [makeDeal(1), makeDeal(2), makeDeal(3)];
    state.hasNextPage = false;
    state.bulkCalls = [];
    state.bulkResponse = null;
    state.downloadedCsv = [];
    state.client.clear();
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  it('keeps EN and VI deals.bulk i18n keys in exact parity', () => {
    const keys = (obj: unknown, prefix = ''): string[] => {
      if (typeof obj !== 'object' || obj === null) return [prefix];
      return Object.entries(obj as Record<string, unknown>)
        .flatMap(([k, v]) => keys(v, prefix ? `${prefix}.${k}` : k))
        .sort();
    };
    const viBulk = (viMessages.deals as Record<string, unknown>).bulk;
    const enBulk = (en.deals as Record<string, unknown>).bulk;
    expect(viBulk).toBeDefined();
    expect(enBulk).toBeDefined();
    expect(keys(viBulk)).toEqual(keys(enBulk));
  });

  it('caps select-all at DEAL_BULK_MAX (50), shows cap indicator, and resets selection on view switch', async () => {
    state.deals = Array.from({ length: 55 }, (_, i) => makeDeal(i + 1));
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <DealsPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const selectAll = findByTestId(container, 'deals-select-all-checkbox');
    expect(selectAll).not.toBeNull();

    await act(async () => {
      clickNode(selectAll!);
    });
    await flush();

    const bar = findByTestId(container, 'deal-bulk-bar');
    expect(bar).not.toBeNull();
    expect(findByTestId(container, 'deal-bulk-selected-count')!.textContent).toContain(String(DEAL_BULK_MAX));
    expect(findByTestId(container, 'deal-bulk-cap-indicator')).not.toBeNull();

    // 51st row checkbox is disabled once cap is reached.
    const rowBoxes = findAllByTestId(container, 'deal-row-checkbox');
    expect(rowBoxes).toHaveLength(55);
    expect(rowBoxes[0]!.getAttribute('aria-checked')).toBe('true');
    expect(rowBoxes[50]!.getAttribute('aria-checked')).toBe('false');
    expect(Boolean(rowBoxes[50]!.disabled)).toBe(true);

    // Zero coworker chat buttons ("Hỏi Dy").
    expect(container.textContent).not.toContain('Hỏi Dy');

    // Switching view to board and back to list proves selection was cleared.
    const boardTab = container.querySelector('[role="tab"][data-tab-value="board"]');
    expect(boardTab).not.toBeNull();
    await act(async () => {
      clickNode(boardTab!);
    });
    await flush();
    expect(findByTestId(container, 'stub-deal-board')).not.toBeNull();
    expect(findByTestId(container, 'deal-bulk-bar')).toBeNull();

    const listTab = container.querySelector('[role="tab"][data-tab-value="list"]');
    expect(listTab).not.toBeNull();
    await act(async () => {
      clickNode(listTab!);
    });
    await flush();
    expect(findByTestId(container, 'deal-bulk-bar')).toBeNull();
    const rowBoxesAfter = findAllByTestId(container, 'deal-row-checkbox');
    expect(rowBoxesAfter[0]!.getAttribute('aria-checked')).toBe('false');
  });

  it('allows viewer to select rows and export formula-safe CSV while hiding write bulk buttons', async () => {
    state.role = 'viewer';
    state.deals = [makeDeal(1, { title: '=EVIL()' }), makeDeal(2)];
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <DealsPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const rowBoxes = findAllByTestId(container, 'deal-row-checkbox');
    expect(rowBoxes).toHaveLength(2);
    await act(async () => {
      clickNode(rowBoxes[0]!);
    });
    await flush();

    expect(findByTestId(container, 'deal-bulk-bar')).not.toBeNull();
    expect(findByTestId(container, 'deal-bulk-move-stage-btn')).toBeNull();
    expect(findByTestId(container, 'deal-bulk-reassign-owner-btn')).toBeNull();
    expect(findByTestId(container, 'deal-bulk-set-close-date-btn')).toBeNull();

    const exportBtn = findByTestId(container, 'deal-bulk-export-csv-btn');
    expect(exportBtn).not.toBeNull();
    await act(async () => {
      clickNode(exportBtn!);
    });
    await flush();

    expect(state.downloadedCsv).toHaveLength(1);
    expect(state.downloadedCsv[0]!.content.startsWith('\uFEFF')).toBe(true);
    expect(state.downloadedCsv[0]!.content).toContain("'=EVIL()");
  });

  it('requires human confirmation modal for Move Stage (with Lost reason), Reassign Owner, and Set/Clear Close Date, and shows skipped feedback', async () => {
    const selected = [makeDeal(1), makeDeal(2)];
    state.bulkResponse = { updatedIds: [selected[0]!.id], skippedIds: [selected[1]!.id] };
    const onClear = vi.fn();

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const renderBar = (dealsArg: Deal[], orgSlug = 'acme') =>
      root.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <DealBulkBar
              selectedDeals={dealsArg}
              cappedAtMax={false}
              canEdit={true}
              stages={DEFAULT_STAGES}
              members={[
                { userId: USER_OWNER, displayName: 'Nguyễn Chủ', email: 'owner@example.com' },
                { userId: USER_MEMBER, displayName: 'Trần Sales', email: 'sales@example.com' },
              ]}
              orgSlug={orgSlug}
              onClearSelection={onClear}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );

    await act(async () => {
      renderBar(selected);
    });
    await flush();

    // Open Move Stage modal, pick Lost stage -> lostReason input appears.
    await act(async () => {
      clickNode(findByTestId(container, 'deal-bulk-move-stage-btn')!);
    });
    await flush();

    expect(findByTestId(container, 'deal-bulk-confirm-dialog')).not.toBeNull();
    expect(findByTestId(container, 'deal-bulk-lost-reason-input')).toBeNull();

    await act(async () => {
      setSelectValue(findByTestId(container, 'deal-bulk-stage-select')!, STAGE_LOST);
    });
    await flush();

    const reasonInput = findByTestId(container, 'deal-bulk-lost-reason-input');
    expect(reasonInput).not.toBeNull();
    expect(findByTestId(container, 'deal-bulk-confirm-summary')!.textContent).toContain('2');
    expect(findByTestId(container, 'deal-bulk-confirm-summary')!.textContent).toContain('Thua');

    await act(async () => {
      typeInput(reasonInput!, 'Giá cao');
    });
    await flush();

    await act(async () => {
      submitForm(container);
    });
    await flush();

    expect(state.bulkCalls).toHaveLength(1);
    expect(state.bulkCalls[0]).toEqual({
      action: 'move_stage',
      dealIds: [selected[0]!.id, selected[1]!.id],
      stageId: STAGE_LOST,
      lostReason: 'Giá cao',
    });
    expect(onClear).toHaveBeenCalledTimes(1);

    // Notice shows skipped feedback (1 updated, 1 skipped).
    const notice = findByTestId(container, 'deal-bulk-notice');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain('1');

    // Test Reassign Owner modal.
    await act(async () => {
      clickNode(findByTestId(container, 'deal-bulk-reassign-owner-btn')!);
    });
    await flush();
    await act(async () => {
      setSelectValue(findByTestId(container, 'deal-bulk-owner-select')!, USER_MEMBER);
    });
    await flush();
    await act(async () => {
      submitForm(container);
    });
    await flush();
    expect(state.bulkCalls[1]).toEqual({
      action: 'reassign_owner',
      dealIds: [selected[0]!.id, selected[1]!.id],
      ownerUserId: USER_MEMBER,
    });

    // Test Set Close Date with concrete date (dd/mm/yyyy -> ISO yyyy-mm-dd).
    await act(async () => {
      clickNode(findByTestId(container, 'deal-bulk-set-close-date-btn')!);
    });
    await flush();
    await act(async () => {
      typeInput(findByTestId(container, 'deal-bulk-close-date-input')!, '31/01/2027');
    });
    await flush();
    await act(async () => {
      submitForm(container);
    });
    await flush();
    expect(state.bulkCalls[2]).toEqual({
      action: 'set_close_date',
      dealIds: [selected[0]!.id, selected[1]!.id],
      expectedClose: '2027-01-31',
    });

    // Test Set Close Date with clear option.
    await act(async () => {
      clickNode(findByTestId(container, 'deal-bulk-set-close-date-btn')!);
    });
    await flush();
    await act(async () => {
      clickNode(findByTestId(container, 'deal-bulk-clear-date-checkbox')!);
    });
    await flush();
    await act(async () => {
      submitForm(container);
    });
    await flush();
    expect(state.bulkCalls[3]).toEqual({
      action: 'set_close_date',
      dealIds: [selected[0]!.id, selected[1]!.id],
      expectedClose: null,
    });

    // Org switch clears notice cleanly.
    expect(findByTestId(container, 'deal-bulk-notice')).not.toBeNull();
    await act(async () => {
      renderBar([], 'other-org');
    });
    await flush();
    expect(findByTestId(container, 'deal-bulk-notice')).toBeNull();
  });

  it('loads all active pipelines stages grouped by pipeline for DealBulkBar even when Deals list is filtered to one pipeline (#12026)', async () => {
    const PL_RETAIL = '01900000-0000-7000-8000-000000000201';
    const PL_B2B = '01900000-0000-7000-8000-000000000202';
    const PL_ARCHIVED = '01900000-0000-7000-8000-000000000203';
    const ST_RETAIL_NEW = '01900000-0000-7000-8000-000000000301';
    const ST_RETAIL_WON = '01900000-0000-7000-8000-000000000302';
    const ST_B2B_QUOTE = '01900000-0000-7000-8000-000000000303';
    const ST_B2B_WON = '01900000-0000-7000-8000-000000000304';
    const ST_ARCHIVED_WON = '01900000-0000-7000-8000-000000000305';

    const pipelines: SalesPipeline[] = [
      { id: PL_RETAIL, name: 'Bán lẻ', isDefault: true, position: 1, archivedAt: null, openDealCount: 1, stageCount: 2, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' },
      { id: PL_B2B, name: 'Bán sỉ B2B', isDefault: false, position: 2, archivedAt: null, openDealCount: 0, stageCount: 2, createdAt: '2026-12-02T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z' },
      { id: PL_ARCHIVED, name: 'Quy trình cũ', isDefault: false, position: 3, archivedAt: '2026-12-10T00:00:00Z', openDealCount: 0, stageCount: 1, createdAt: '2026-12-03T00:00:00Z', updatedAt: '2026-12-10T00:00:00Z' },
    ];
    state.pipelines = pipelines;
    state.stages = [
      { id: ST_RETAIL_NEW, pipelineId: PL_RETAIL, name: 'Mới', kind: 'open', position: 1, winProbability: 10 },
      { id: ST_RETAIL_WON, pipelineId: PL_RETAIL, name: 'Thắng', kind: 'won', position: 2, winProbability: 100 },
      { id: ST_B2B_QUOTE, pipelineId: PL_B2B, name: 'Báo giá B2B', kind: 'open', position: 1, winProbability: 50 },
      { id: ST_B2B_WON, pipelineId: PL_B2B, name: 'Chốt B2B', kind: 'won', position: 2, winProbability: 100 },
      { id: ST_ARCHIVED_WON, pipelineId: PL_ARCHIVED, name: 'Thắng cũ', kind: 'won', position: 1, winProbability: 100 },
    ];
    state.deals = [makeDeal(1, { pipelineId: PL_RETAIL, pipelineName: 'Bán lẻ', stageId: ST_RETAIL_NEW })];

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <DealsPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    // Filter the Deals list to a single pipeline (Bán lẻ).
    const switcher = findByTestId(container, 'deals-pipeline-switcher');
    expect(switcher).not.toBeNull();
    await act(async () => {
      setSelectValue(switcher!, PL_RETAIL);
    });
    await flush();

    // Select deal and open bulk Move Stage dialog.
    const rowBoxes = findAllByTestId(container, 'deal-row-checkbox');
    expect(rowBoxes).toHaveLength(1);
    await act(async () => {
      clickNode(rowBoxes[0]!);
    });
    await flush();

    await act(async () => {
      clickNode(findByTestId(container, 'deal-bulk-move-stage-btn')!);
    });
    await flush();

    // Bulk stage select must include optgroups for BOTH active pipelines and exclude the archived pipeline.
    const bulkSelect = findByTestId(container, 'deal-bulk-stage-select')!;
    const optgroups = bulkSelect.querySelectorAll('optgroup');
    expect(optgroups.map((g) => g.getAttribute('label'))).toEqual(['Bán lẻ', 'Bán sỉ B2B']);
    const optionValues = bulkSelect.querySelectorAll('option').map((o) => o.value);
    expect(optionValues).toContain(ST_RETAIL_NEW);
    expect(optionValues).toContain(ST_RETAIL_WON);
    expect(optionValues).toContain(ST_B2B_QUOTE);
    expect(optionValues).toContain(ST_B2B_WON);
    expect(optionValues).not.toContain(ST_ARCHIVED_WON);

    // Pick cross-pipeline B2B stage, verify summary names pipeline + stage, and submit.
    await act(async () => {
      setSelectValue(bulkSelect, ST_B2B_QUOTE);
    });
    await flush();
    expect(findByTestId(container, 'deal-bulk-confirm-summary')!.textContent).toContain('Bán sỉ B2B · Báo giá B2B');

    await act(async () => {
      submitForm(container);
    });
    await flush();

    expect(state.bulkCalls).toEqual([
      {
        action: 'move_stage',
        dealIds: [state.deals[0]!.id],
        stageId: ST_B2B_QUOTE,
      },
    ]);
  });

  it('keeps single-pipeline DealBulkBar stage select flat without optgroups or pipeline prefix (#12026)', async () => {
    const PL_ONLY = '01900000-0000-7000-8000-000000000211';
    const onlyPipeline: SalesPipeline = {
      id: PL_ONLY,
      name: 'Quy trình bán hàng',
      isDefault: true,
      position: 1,
      archivedAt: null,
      openDealCount: 1,
      stageCount: 3,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    };
    const singleStages = DEFAULT_STAGES.map((s) => ({ ...s, pipelineId: PL_ONLY }));
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <DealBulkBar
              selectedDeals={[makeDeal(1, { pipelineId: PL_ONLY })]}
              cappedAtMax={false}
              canEdit={true}
              stages={singleStages}
              pipelines={[onlyPipeline]}
              members={[]}
              orgSlug="acme"
              onClearSelection={() => undefined}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    await act(async () => {
      clickNode(findByTestId(container, 'deal-bulk-move-stage-btn')!);
    });
    await flush();

    const bulkSelect = findByTestId(container, 'deal-bulk-stage-select')!;
    expect(bulkSelect.querySelectorAll('optgroup')).toHaveLength(0);
    await act(async () => {
      setSelectValue(bulkSelect, STAGE_QUOTE);
    });
    await flush();
    const summaryText = findByTestId(container, 'deal-bulk-confirm-summary')!.textContent ?? '';
    expect(summaryText).toContain('Báo giá');
    expect(summaryText).not.toContain('Quy trình bán hàng ·');
  });
});
