// SPDX-License-Identifier: AGPL-3.0-only
// DOM interaction and SSR checks for #9225 CRM UX overhaul:
// DealBoard Lost reason modal Dialog + cancel/submit, DealSheet keepMounted tabs + Empty activity state,
// QuotePresetsDialog Empty state + optimistic archive/restore with rollback, and ContactAttention optimistic dismiss/rollback.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QUOTE_PRESET_PAGE_SIZE, type Board, type Deal, type PartyAttentionItem, type PipelineStage, type QuotePreset } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const testState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  board: null as Board | null,
  stages: [] as PipelineStage[],
  dealGet: null as Deal | null,
  presetsAll: [] as QuotePreset[],
  attention: { items: [] as PartyAttentionItem[] },
  moveCalls: [] as Array<Record<string, unknown>>,
  archiveCalls: [] as Array<{ presetId: string; active: boolean }>,
  archivePending: null as { promise: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void } | null,
  markSeenCalls: [] as Array<Record<string, unknown>>,
  markSeenPending: null as { promise: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void } | null,
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  Link: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <a {...rest}>{children}</a>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false, modules: ['crm'] }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => [],
}));

vi.mock('../src/components/deal-form.tsx', () => ({
  DealForm: () => 'stub:deal-form',
  DealPartyDuplicate: () => null,
  refreshDeals: () => Promise.resolve(),
}));
vi.mock('../src/components/deal-quotes.tsx', () => ({
  DealQuotes: () => <div data-testid="stub-deal-quotes">stub:quotes</div>,
}));
vi.mock('../src/components/booking-deal.tsx', () => ({
  DealBookings: () => <div data-testid="stub-deal-bookings">stub:bookings</div>,
}));
vi.mock('../src/components/linked-meetings.tsx', () => ({
  LinkedMeetings: () => null,
  meetingsInstalled: () => false,
}));
vi.mock('../src/components/notes-panel.tsx', () => ({
  RecordNotesPanel: () => null,
  notesInstalled: () => false,
}));
vi.mock('../src/components/deal-project-kickoff-modal.tsx', () => ({
  DealProjectKickoffModal: () => null,
}));
vi.mock('../src/components/roadmap-signal-modal.tsx', () => ({
  RoadmapSignalModal: () => null,
}));
vi.mock('../src/components/followup-draft.tsx', () => ({
  FollowupDraftAction: () => null,
}));

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) => (open ? h('div', { 'data-slot': 'sheet' }, children) : null),
    SheetContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel: string; [k: string]: unknown }) =>
      h('section', { role: 'dialog', 'data-close-label': closeLabel, ...rest }, children),
    SheetHeader: ({ children }: { children?: ReactNode }) => h('header', null, children),
    SheetTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    SheetDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    SheetBody: ({ children }: { children?: ReactNode }) => h('div', null, children),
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
    DialogContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel: string; [k: string]: unknown }) =>
      h('section', { role: 'dialog', 'data-close-label': closeLabel, ...rest }, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => h('header', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('footer', null, children),
  };
});

vi.mock('@ludy/ui/components/dropdown-menu', async () => {
  const { cloneElement, createContext, createElement: h, isValidElement, useContext } = await import('react');
  const RadioCtx = createContext<{ value: string | undefined; onValueChange: ((v: string) => void) | undefined }>({
    value: undefined,
    onValueChange: undefined,
  });
  const renderAs = (renderProp: unknown, props: Record<string, unknown>, children?: ReactNode) =>
    isValidElement(renderProp)
      ? cloneElement(renderProp as ReactElement<Record<string, unknown>>, props, children)
      : h('button', { type: 'button', ...props }, children);
  return {
    DropdownMenu: ({ children }: { children?: ReactNode }) => h('div', { 'data-slot': 'dropdown-menu' }, children),
    DropdownMenuTrigger: ({ render: r, children }: { render?: unknown; children?: ReactNode }) => renderAs(r, {}, children),
    DropdownMenuContent: ({ children }: { children?: ReactNode }) => h('div', { role: 'menu' }, children),
    DropdownMenuItem: ({ onClick, children, ...rest }: { onClick?: () => void; children?: ReactNode; [k: string]: unknown }) =>
      h('button', { type: 'button', role: 'menuitem', onClick, ...rest }, children),
    DropdownMenuSeparator: () => h('hr'),
    DropdownMenuRadioGroup: ({ value, onValueChange, children }: { value?: string; onValueChange?: (v: string) => void; children?: ReactNode }) =>
      h(RadioCtx.Provider, { value: { value, onValueChange } }, h('div', { role: 'group' }, children)),
    DropdownMenuRadioItem: ({ value, children, ...rest }: { value: string; children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(RadioCtx);
      return h(
        'button',
        { type: 'button', role: 'menuitemradio', 'aria-checked': ctx.value === value, onClick: () => ctx.onValueChange?.(value), ...rest },
        children,
      );
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.client = new QC({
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
                if (route === 'crm.deals.board') return testState.board;
                if (route === 'crm.pipeline.stages') return testState.stages;
                if (route === 'crm.deals.get') return testState.dealGet;
                if (route === 'crm.contacts.hygieneBatch') return { items: [] };
                if (route === 'crm.contacts.hygiene') return null;
                if (route === 'crm.quotes.presets.list') return testState.presetsAll;
                if (route === 'crm.contacts.attention') return testState.attention;
                return {};
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => {
            const route = path.join('.');
            return {
              mutationFn: async (input: Record<string, unknown>) => {
                if (route === 'crm.deals.move') {
                  testState.moveCalls.push(input);
                  return {};
                }
                if (route === 'crm.contacts.markAttentionSeen') {
                  testState.markSeenCalls.push(input);
                  if (testState.markSeenPending) return testState.markSeenPending.promise;
                  return { ok: true };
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
    client: {
      crm: {
        quotes: {
          presets: {
            create: async () => ({}),
            update: async () => ({}),
            archive: async (input: { presetId: string; active: boolean }) => {
              testState.archiveCalls.push(input);
              if (testState.archivePending) return testState.archivePending.promise;
              return {};
            },
          },
        },
      },
    },
    queryClient: testState.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { DealBoard } = await import('../src/components/deal-board.tsx');
const { DealSheet } = await import('../src/components/deal-sheet.tsx');
const { QuotePresetsDialog } = await import('../src/components/quote-presets-dialog.tsx');
const { ContactAttention } = await import('../src/components/contact-attention.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

const DEAL_ID = '00000000-0000-4000-8000-000000000001';
const PARTY_ID = '00000000-0000-4000-8000-000000000010';
const QUOTE_ID = '00000000-0000-4000-8000-000000000020';
const PRESET_ID = '0192c6a0-7b3e-7c1d-8a4f-2b9d3c5e6f71';

const sampleDeal: Deal = {
  id: DEAL_ID,
  actorOrigin: 'ui',
  tainted: false,
  partyId: PARTY_ID,
  partyName: 'Công ty ABC',
  title: 'Gói kế toán năm',
  amount: '15000000.00',
  currency: 'VND',
  stageId: 'new',
  stageKind: 'open',
  expectedClose: null,
  ownerUserId: null,
  lostReason: null,
  closedAt: null,
  version: 2,
  canDelete: true,
  followUp: null,
  partyDuplicateOf: null,
  referredByPartyId: null,
  referredByPartyName: null,
  referredByOrigin: 'ui',
  referralWonAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
};

const samplePreset: QuotePreset = {
  id: PRESET_ID,
  name: 'Gói kế toán tháng SME',
  description: 'Kê khai thuế hàng tháng',
  unit: 'tháng',
  unitPrice: '2500000',
  vatRate: '10%',
  reorderCycleDays: null,
  active: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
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

describe('CRM UX overhaul (#9225)', () => {
  const domHarness = createScopedDomHarness();
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    setActiveLocale('vi');
    testState.stages = [
      { id: 'new', name: 'Mới', kind: 'open', position: 1, winProbability: 0 },
      { id: 'won', name: 'Thắng', kind: 'won', position: 2, winProbability: 100 },
      { id: 'lost', name: 'Thua', kind: 'lost', position: 3, winProbability: 0 },
    ];
    testState.board = {
      columns: [
        { stage: testState.stages[0]!, count: 1, total: '15000000.00', truncated: false, cards: [sampleDeal] },
        { stage: testState.stages[1]!, count: 0, total: '0', truncated: false, cards: [] },
        { stage: testState.stages[2]!, count: 0, total: '0', truncated: false, cards: [] },
      ],
    };
    testState.dealGet = sampleDeal;
    testState.presetsAll = [samplePreset];
    testState.attention = {
      items: [
        {
          kind: 'quote_viewed',
          targetId: QUOTE_ID,
          eventAt: '2026-12-10T10:00:00.000Z',
          partyId: PARTY_ID,
          dealId: DEAL_ID,
          quoteId: QUOTE_ID,
          nextStepId: null,
          conversationId: null,
        },
      ],
    };
    testState.moveCalls = [];
    testState.archiveCalls = [];
    testState.archivePending = null;
    testState.markSeenCalls = [];
    testState.markSeenPending = null;
    testState.client.clear();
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

  it('opens Lost-reason Dialog instead of inline board banner and submits lostReason (#9225)', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={testState.client}>
          <I18nProvider>
            <DealBoard members={[]} canEdit onAdd={() => undefined} onOpen={() => undefined} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const root = container as unknown as FakeDomNode;
    await waitUntil(() => Boolean(root.querySelector('[data-testid="deal-card-actions"]')), 'deal board loaded');

    const lostOption = root.querySelector('[data-testid="deal-stage-option"][data-stage-id="lost"]') as FakeDomNode;
    expect(lostOption).not.toBeNull();
    await act(async () => {
      clickNode(lostOption);
    });

    const dialog = root.querySelector('[data-testid="deal-lost-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Gói kế toán năm');

    const input = dialog!.querySelector('input') as FakeDomNode;
    await act(async () => {
      if (input.tagName === 'INPUT' && input.type === '') input.type = 'text';
      valueSetter.call(input, 'Khách hoãn quý sau');
      input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    });

    const form = dialog!.querySelector('form') as FakeDomNode;
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });

    await waitUntil(() => testState.moveCalls.length === 1, 'deal moved to lost');
    expect(testState.moveCalls[0]).toEqual({
      dealId: DEAL_ID,
      version: 2,
      stageId: 'lost',
      lostReason: 'Khách hoãn quý sau',
    });
    expect(root.querySelector('[data-testid="deal-lost-dialog"]')).toBeNull();
  });

  it('mounts DealSheet tabs with keepMounted, horizontal scroll fade, and Empty activity state for viewers (#9225)', () => {
    testState.client.setQueryData(['crm', 'pipeline', 'stages', {}], testState.stages);
    testState.client.setQueryData(['crm', 'deals', 'timeline', { dealId: DEAL_ID, filter: 'all', limit: 25 }], { items: [], nextCursor: null });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.client}>
        <I18nProvider>
          <DealSheet target={{ kind: 'deal', deal: sampleDeal }} members={[]} canEdit={false} onClose={() => undefined} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('scroll-fade-x');
    expect(html).toContain('data-testid="stub-deal-quotes"');
    expect(html).toContain('data-slot="empty"');
  });

  it('renders Empty in QuotePresetsDialog and updates preset caches optimistically with rollback on error (#9225)', async () => {
    testState.client.setQueryData(['crm', 'quotes', 'presets', 'list', { includeArchived: true, limit: QUOTE_PRESET_PAGE_SIZE + 1, offset: 0 }], []);
    const emptyHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.client}>
        <I18nProvider>
          <QuotePresetsDialog open onOpenChange={() => undefined} canEdit />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(emptyHtml).toContain('data-slot="empty"');

    testState.client.clear();
    const activeKey = ['crm', 'quotes', 'presets', 'list', { includeArchived: false }];
    const allKey = ['crm', 'quotes', 'presets', 'list', { includeArchived: true, limit: QUOTE_PRESET_PAGE_SIZE + 1, offset: 0 }];
    testState.client.setQueryData(activeKey, [samplePreset]);
    testState.client.setQueryData(allKey, [samplePreset]);
    testState.archivePending = deferred();

    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={testState.client}>
          <I18nProvider>
            <QuotePresetsDialog open onOpenChange={() => undefined} canEdit />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const root = container as unknown as FakeDomNode;
    await waitUntil(() => Boolean(root.querySelector('[data-testid="quote-preset-row"]')), 'preset row rendered');
    const buttons = root.querySelector('[data-testid="quote-preset-row"]')!.querySelectorAll('button');
    const archiveBtn = buttons[buttons.length - 1]!;

    await act(async () => {
      clickNode(archiveBtn);
    });

    await waitUntil(() => testState.archiveCalls.length === 1, 'archive RPC invoked');
    expect(testState.client.getQueryData(activeKey)).toEqual([]);
    expect((testState.client.getQueryData(allKey) as QuotePreset[])[0]?.active).toBe(false);

    // Rejecting rolls both active and archived caches back cleanly.
    await act(async () => {
      testState.archivePending!.reject(new Error('archive failed'));
      await Promise.resolve();
    });
    await waitUntil(() => (testState.client.getQueryData(activeKey) as QuotePreset[]).length === 1, 'active cache rolled back');
    expect((testState.client.getQueryData(allKey) as QuotePreset[])[0]?.active).toBe(true);
  });

  it('shows dismissing fade while markSeen is in flight, restores on error, and removes immediately on success (#9225)', async () => {
    const attentionKey = ['crm', 'contacts', 'attention', { partyId: PARTY_ID }];
    testState.markSeenPending = deferred();

    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={testState.client}>
          <I18nProvider>
            <ContactAttention partyId={PARTY_ID} canEdit />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const root = container as unknown as FakeDomNode;
    await waitUntil(() => Boolean(root.querySelector('[data-testid="attention-mark-seen"]')), 'attention item loaded');

    await act(async () => {
      clickNode(root.querySelector('[data-testid="attention-mark-seen"]') as FakeDomNode);
    });

    await waitUntil(() => testState.markSeenCalls.length === 1, 'markAttentionSeen called');
    const pendingRow = root.querySelector('[data-testid="contact-attention-item"]');
    expect(pendingRow?.getAttribute('data-dismissing')).toBe('true');
    expect(pendingRow?.className).toContain('opacity-40');
    expect(root.querySelector('[data-testid="attention-mark-seen"]')?.hasAttribute('data-loading')).toBe(true);

    // Rejection restores full opacity without losing the row and shows error alert.
    await act(async () => {
      testState.markSeenPending!.reject(new Error('mark seen failed'));
      await Promise.resolve();
    });
    await waitUntil(() => Boolean(root.querySelector('[data-slot="alert"]')), 'error alert visible');
    expect(root.querySelector('[data-slot="alert"]')?.textContent).toContain('mark seen failed');
    expect(root.querySelector('[data-testid="contact-attention-item"]')?.getAttribute('data-dismissing')).toBeNull();
    expect((testState.client.getQueryData(attentionKey) as { items: PartyAttentionItem[] })?.items.length).toBe(1);

    // Retry succeeding filters the item out of cache immediately before background refetch completes.
    const nextDeferred = deferred();
    testState.markSeenPending = nextDeferred;
    await act(async () => {
      clickNode(root.querySelector('[data-testid="attention-mark-seen"]') as FakeDomNode);
    });
    await waitUntil(() => testState.markSeenCalls.length === 2, 'retry called');
    await act(async () => {
      testState.attention = { items: [] };
      nextDeferred.resolve({ ok: true });
      await Promise.resolve();
    });
    await waitUntil(
      () => (testState.client.getQueryData(attentionKey) as { items: PartyAttentionItem[] })?.items.length === 0,
      'attention item removed cleanly on success',
    );
  });
});
