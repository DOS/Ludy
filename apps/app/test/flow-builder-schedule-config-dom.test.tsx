// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for FlowBuilderSheet schedule trigger configuration (#14102):
//   - Owner can view and edit the overdue threshold on an installed invoice overdue flow (syncing matching condition)
//   - Switching triggerEvent to schedule.cron defaults to 08:00 daily, resets stale config, and lets owner pick weekly/monthly/hour
//   - Saving a schedule.cron flow with no hour selected is blocked with a clear Vietnamese validation message
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowUpdateInput, FlowView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { client } from '../src/lib/api.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: async () => [],
          });
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: { flows: { dryRun: vi.fn() } },
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['kernel', 'finance', 'crm'],
  useModulesVersion: () => 0,
}));

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement } = await import('react');
  return {
    Sheet: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
      open === false ? null : createElement('div', { 'data-mock-sheet': 'true' }, children),
    SheetContent: ({
      children,
      closeLabel: _closeLabel,
      side: _side,
      showCloseButton: _showCloseButton,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string;
      side?: string;
      showCloseButton?: boolean;
      [k: string]: unknown;
    }) => createElement('div', rest, children),
    SheetHeader: ({ children, ...rest }: { children?: ReactNode }) => createElement('header', rest, children),
    SheetTitle: ({ children, ...rest }: { children?: ReactNode }) => createElement('h2', rest, children),
    SheetDescription: ({ children, ...rest }: { children?: ReactNode }) => createElement('p', rest, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode }) => createElement('div', rest, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode }) => createElement('footer', rest, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { FlowBuilderSheet, buildInitialStateFromFlow } = await import(
  '../src/components/flows/flow-builder-sheet.tsx'
);

const FLOW_ID = '01900000-0000-7000-8000-000000000901';
const USER_ID = '01900000-0000-7000-8000-000000000902';

function makeInvoiceOverdueFlow(over: Partial<FlowView> = {}): FlowView {
  return {
    id: FLOW_ID,
    name: 'Hóa đơn quá hạn > 7 ngày',
    description: null,
    templateKey: 'invoice_overdue_7d_reminder',
    status: 'draft',
    triggerType: 'schedule',
    triggerEvent: 'finance.invoice.overdue',
    triggerConfig: { minOverdueDays: 7 },
    conditions: {
      combinator: 'and',
      rules: [{ kind: 'rule', field: 'invoice.overdueDays', op: 'gte', value: 7 }],
    },
    steps: [
      {
        id: 'notify',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: { kind: 'kernel.flow_notice' },
      },
    ],
    requiredModules: ['finance'],
    maxRisk: 'R1',
    legalEntityId: null,
    pausedReason: null,
    consecutiveFails: 0,
    version: 1,
    createdBy: USER_ID,
    updatedBy: USER_ID,
    enabledBy: null,
    enabledAt: null,
    createdAt: '2026-12-28T07:00:00Z',
    updatedAt: '2026-12-28T07:00:00Z',
    ...over,
  };
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function click(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInput(node: FakeDomNode | null | undefined, val: string): void {
  if (!node) throw new Error('Expected input node');
  valueSetter.call(node, val);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelect(node: FakeDomNode | null | undefined, val: string): void {
  if (!node) throw new Error('Expected select node');
  valueSetter.call(node, val);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

describe('FlowBuilderSheet schedule triggerConfig UI (#14102)', () => {
  const dom = createScopedDomHarness();
  let root: ReturnType<typeof createRoot> | null = null;
  let container: FakeDomNode;
  let qc: QueryClient;

  beforeEach(() => {
    vi.mocked(client.flows.dryRun).mockReset();
    dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(container as unknown as Element);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    await dom.teardownScopedDom();
  });

  async function renderBuilder(
    flow: FlowView,
    onSaveUpdate: (patch: FlowUpdateInput) => void,
    locale: 'vi' | 'en' = 'vi',
  ) {
    await act(async () => {
      root!.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
            <FlowBuilderSheet
              open
              initial={buildInitialStateFromFlow(flow)}
              entities={[]}
              saving={false}
              saveError={null}
              onOpenChange={vi.fn()}
              onSaveCreate={vi.fn()}
              onSaveUpdate={onSaveUpdate}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
  }

  it('prefills and edits the overdue threshold on an installed invoice overdue flow and syncs its matching condition', async () => {
    const saved: FlowUpdateInput[] = [];
    await renderBuilder(makeInvoiceOverdueFlow(), (patch) => saved.push(patch));

    const input = container.querySelector('[data-testid="builder-trigger-config-minOverdueDays"]') as FakeDomNode | null;
    expect(input).not.toBeNull();
    expect(input!.value).toBe('7');

    await act(async () => {
      setInput(input, '');
    });
    await act(async () => {
      setInput(input, '3');
    });
    await act(async () => {
      click(container.querySelector('[data-testid="builder-save-btn"]') as FakeDomNode | null);
    });

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      flowId: FLOW_ID,
      triggerConfig: { minOverdueDays: 3 },
      conditions: {
        combinator: 'and',
        rules: [{ kind: 'rule', field: 'invoice.overdueDays', op: 'gte', value: 3 }],
      },
    });
  });

  it('resets stale triggerConfig when switching to schedule.cron and sends hour/weekday or hour/dayOfMonth', async () => {
    const saved: FlowUpdateInput[] = [];
    await renderBuilder(makeInvoiceOverdueFlow(), (patch) => saved.push(patch));

    const eventSelect = container.querySelector('#flow-trigger-event') as FakeDomNode | null;
    expect(eventSelect).not.toBeNull();

    await act(async () => {
      setSelect(eventSelect, 'schedule.cron');
    });

    const hourSelect = container.querySelector('[data-testid="builder-cron-hour"]') as FakeDomNode | null;
    const freqSelect = container.querySelector('[data-testid="builder-cron-frequency"]') as FakeDomNode | null;
    expect(hourSelect).not.toBeNull();
    expect(freqSelect).not.toBeNull();
    expect(hourSelect!.value).toBe('8');
    expect(freqSelect!.value).toBe('daily');

    await act(async () => {
      setSelect(freqSelect, 'monthly');
    });
    const daySelect = container.querySelector('[data-testid="builder-cron-day"]') as FakeDomNode | null;
    expect(daySelect).not.toBeNull();
    await act(async () => {
      setSelect(daySelect, '31');
    });
    expect(container.querySelector('[data-testid="builder-cron-short-month-hint"]')).not.toBeNull();

    await act(async () => {
      setSelect(hourSelect, '9');
    });
    await act(async () => {
      click(container.querySelector('[data-testid="builder-save-btn"]') as FakeDomNode | null);
    });

    expect(saved).toHaveLength(1);
    expect(saved[0]?.triggerEvent).toBe('schedule.cron');
    expect(saved[0]?.triggerConfig).toEqual({ dayOfMonth: 31, hour: 9 });
    expect(
      (saved[0]?.triggerConfig as Record<string, unknown> | undefined)?.minOverdueDays,
    ).toBeUndefined();
  });

  it('blocks saving a legacy schedule.cron flow with no hour selected', async () => {
    const saved: FlowUpdateInput[] = [];
    await renderBuilder(
      makeInvoiceOverdueFlow({
        triggerEvent: 'schedule.cron',
        triggerConfig: {},
        conditions: { combinator: 'and', rules: [] },
      }),
      (patch) => saved.push(patch),
    );

    const hourSelect = container.querySelector('[data-testid="builder-cron-hour"]') as FakeDomNode | null;
    expect(hourSelect?.value).toBe('');

    await act(async () => {
      click(container.querySelector('[data-testid="builder-save-btn"]') as FakeDomNode | null);
    });

    expect(saved).toHaveLength(0);
    expect(container.textContent).toMatch(/giờ chạy hợp lệ/);
  });

  it('shows localized English validation copy when locale is en', async () => {
    const saved: FlowUpdateInput[] = [];
    await renderBuilder(
      makeInvoiceOverdueFlow({
        triggerEvent: 'schedule.cron',
        triggerConfig: {},
        conditions: { combinator: 'and', rules: [] },
      }),
      (patch) => saved.push(patch),
      'en',
    );

    await act(async () => {
      click(container.querySelector('[data-testid="builder-save-btn"]') as FakeDomNode | null);
    });

    expect(saved).toHaveLength(0);
    expect(container.textContent).toContain('Recurring schedule requires a valid run hour (0 to 23).');
  });

  it('passes unsaved draft triggerConfig in dryRun preview and blocks invalid cron drafts (#14178)', async () => {
    vi.mocked(client.flows.dryRun).mockResolvedValue({
      triggerEvent: 'finance.invoice.overdue',
      checked: 0,
      matched: 0,
      samples: [],
    });

    await renderBuilder(makeInvoiceOverdueFlow(), vi.fn());

    const input = container.querySelector('[data-testid="builder-trigger-config-minOverdueDays"]') as FakeDomNode | null;
    expect(input).not.toBeNull();

    await act(async () => {
      setInput(input, '3');
    });
    await act(async () => {
      click(container.querySelector('[data-testid="builder-dry-run-btn"]') as FakeDomNode | null);
    });

    expect(client.flows.dryRun).toHaveBeenCalledTimes(1);
    expect(vi.mocked(client.flows.dryRun).mock.calls[0]?.[0]).toMatchObject({
      triggerType: 'schedule',
      triggerEvent: 'finance.invoice.overdue',
      triggerConfig: { minOverdueDays: 3 },
      limit: 10,
    });

    vi.mocked(client.flows.dryRun).mockReset();
    await renderBuilder(
      makeInvoiceOverdueFlow({
        triggerEvent: 'schedule.cron',
        triggerConfig: {},
        conditions: { combinator: 'and', rules: [] },
      }),
      vi.fn(),
    );
    await act(async () => {
      click(container.querySelector('[data-testid="builder-dry-run-btn"]') as FakeDomNode | null);
    });
    expect(client.flows.dryRun).not.toHaveBeenCalled();
    expect(container.textContent).toMatch(/giờ chạy hợp lệ/);
  });
});
