// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR and mounted FakeDomNode tests for Wave 35B Slice 2 (#10867):
// Projects Triage channel filter chips, SLA countdown badges, deep links, Ready-to-notify queue, and ?notify=pending landing.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectTriageItem, ProjectTriageListResult } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const PROJECT_1 = '00000000-0000-4000-8000-000000000011';
const CONV_ZALO = '00000000-0000-4000-8000-000000000601';
const CONV_EMAIL = '00000000-0000-4000-8000-000000000602';
const ITEM_ZALO = '00000000-0000-4000-8000-000000000101';
const ITEM_EMAIL = '00000000-0000-4000-8000-000000000102';
const ITEM_DONE_READY = '00000000-0000-4000-8000-000000000103';
const ITEM_WA = '00000000-0000-4000-8000-000000000104';
const TASK_DONE = '00000000-0000-4000-8000-000000000301';

const FIXED_NOW = Date.parse('2026-12-20T12:00:00.000Z');

function makeItem(overrides: Partial<ProjectTriageItem> = {}): ProjectTriageItem {
  return {
    id: ITEM_ZALO,
    projectId: PROJECT_1,
    projectName: 'Kho vận Q4',
    projectVisibility: 'org',
    sourceType: 'kernel.conversation',
    sourceId: CONV_ZALO,
    sourceChannel: 'zalo',
    sourceMessageId: null,
    sourceContactLabel: 'Anh Hùng (Zalo)',
    sourceLabel: null,
    slaDueAt: '2026-12-20T10:00:00.000Z',
    clientNotifiedAt: null,
    clientNotifiedBy: null,
    linkedTask: null,
    readyToNotifyClient: false,
    status: 'pending',
    priority: 'urgent',
    title: 'Hỗ trợ kiểm tra đơn giao trễ',
    description: 'Khách cần phản hồi trong ngày.',
    tainted: true,
    snoozedUntil: null,
    snoozeElapsed: false,
    acceptedTaskId: null,
    mergedIntoTaskId: null,
    declineReason: null,
    triagedBy: null,
    triagedByName: null,
    triagedAt: null,
    createdBy: '00000000-0000-4000-8000-000000000501',
    createdByName: 'Minh',
    createdAt: '2026-12-20T09:00:00.000Z',
    updatedAt: '2026-12-20T09:00:00.000Z',
    ...overrides,
  };
}

function makeListResult(items: ProjectTriageItem[]): ProjectTriageListResult {
  return {
    items,
    nextCursor: null,
    counts: {
      pending: items.filter((i) => i.status === 'pending').length,
      snoozed: items.filter((i) => i.status === 'snoozed').length,
      accepted: items.filter((i) => i.status === 'accepted').length,
      merged: items.filter((i) => i.status === 'merged').length,
      declined: items.filter((i) => i.status === 'declined').length,
      snoozeElapsed: 0,
    },
    projects: [{ id: PROJECT_1, name: 'Kho vận Q4', visibility: 'org', status: 'active', canWrite: true }],
    seats: [],
    columns: [],
    cycles: [],
    openTasks: [],
    aiStatus: { available: false, reason: 'off', resetOn: null },
  };
}

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  allItems: [] as ProjectTriageItem[],
  listCalls: [] as Array<Record<string, unknown>>,
  markNotifiedCalls: [] as Array<Record<string, unknown>>,
  invalidatedKeys: [] as unknown[][],
  toasts: [] as Array<{ message: string; kind: string | undefined }>,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, kind?: string) => {
    state.toasts.push({ message, kind });
  },
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'demo-org', id: PROJECT_1 }),
  useNavigate: () => () => Promise.resolve(),
  Link: ({
    children,
    to,
    params,
    search,
    ...rest
  }: {
    children?: ReactNode;
    to?: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
  } & Record<string, unknown>) => {
    let href = String(to ?? '#');
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, encodeURIComponent(v));
      }
    }
    if (search && Object.keys(search).length > 0) {
      const qs = new URLSearchParams(search).toString();
      if (qs) href = `${href}?${qs}`;
    }
    return createElement('a', { href, ...rest }, children);
  },
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? createElement('div', { 'data-slot': 'dialog' }, children) : null,
  DialogContent: ({ children, closeLabel: _c, ...rest }: { children?: ReactNode; closeLabel?: string } & Record<string, unknown>) =>
    createElement('div', rest, children),
  DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
  DialogDescription: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
  DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogClose: ({ children }: { children?: ReactNode }) => createElement('button', { type: 'button' }, children),
}));

vi.mock('../src/components/projects/project-triage-vy-panel.tsx', () => ({
  ProjectTriageVyPanel: () => null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  const origInvalidate = state.qc.invalidateQueries.bind(state.qc);
  state.qc.invalidateQueries = ((filters?: { queryKey?: unknown[] }) => {
    if (filters?.queryKey) state.invalidatedKeys.push(filters.queryKey);
    return origInvalidate(filters as never);
  }) as typeof state.qc.invalidateQueries;

  const orpcNode = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string | symbol) {
        if (typeof prop === 'symbol' || prop === 'then' || prop === 'catch' || prop === 'finally') {
          return undefined;
        }
        if (prop === 'key') return () => ['orpc', ...path];
        if (prop === 'queryOptions') {
          return ({ input }: { input?: Record<string, unknown> } = {}) => ({
            queryKey: ['orpc', ...path, input ?? {}],
            queryFn: async () => {
              if (path.join('.') === 'projects.triage.list') {
                state.listCalls.push(input ?? {});
                let filtered = [...state.allItems];
                if (Array.isArray(input?.statuses)) {
                  const allowed = new Set(input.statuses as string[]);
                  filtered = filtered.filter((item) => allowed.has(item.status));
                }
                if (Array.isArray(input?.sourceChannels)) {
                  const channels = new Set(input.sourceChannels as string[]);
                  filtered = filtered.filter((item) => channels.has(item.sourceChannel));
                }
                if (input?.clientNotifyPending === true) {
                  filtered = filtered.filter((item) => item.readyToNotifyClient);
                }
                return makeListResult(filtered);
              }
              return null;
            },
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: async (input: Record<string, unknown>) => {
              if (path.join('.') === 'projects.triage.markClientNotified') {
                state.markNotifiedCalls.push(input);
                state.allItems = state.allItems.map((it) =>
                  it.id === input.triageItemId
                    ? { ...it, readyToNotifyClient: false, clientNotifiedAt: '2026-12-20T12:10:00.000Z' }
                    : it,
                );
                return {
                  triageItemId: String(input.triageItemId),
                  projectId: PROJECT_1,
                  clientNotifiedAt: '2026-12-20T12:10:00.000Z',
                  clientNotifiedBy: '00000000-0000-4000-8000-000000000501',
                  alreadyNotified: false,
                };
              }
              return {};
            },
          });
        }
        return orpcNode([...path, prop]);
      },
    });

  return {
    client: orpcNode([]),
    orpc: orpcNode([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
  };
});

const { ProjectTriagePanel } = await import('../src/components/project-triage-panel.tsx');

function wrap(node: ReactElement, locale: 'vi' | 'en' = 'vi') {
  return (
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

describe('Wave 35B Slice 2: <ProjectTriagePanel> Channel Filters, SLA & Ready-to-Notify Queue (#10867)', () => {
  let domHarness: ReturnType<typeof createScopedDomHarness>;
  let container: FakeDomNode;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    state.allItems = [
      makeItem({
        id: ITEM_ZALO,
        sourceChannel: 'zalo',
        sourceId: CONV_ZALO,
        sourceContactLabel: 'Anh Hùng (Zalo)',
        slaDueAt: '2026-12-20T10:00:00.000Z', // overdue 2h
      }),
      makeItem({
        id: ITEM_EMAIL,
        sourceChannel: 'email',
        sourceId: CONV_EMAIL,
        sourceContactLabel: null,
        slaDueAt: '2026-12-20T14:00:00.000Z', // due soon 2h
        title: 'Yêu cầu xuất hóa đơn VAT',
      }),
      makeItem({
        id: ITEM_DONE_READY,
        sourceChannel: 'messenger',
        sourceId: CONV_ZALO,
        sourceContactLabel: 'Chị Mai (Messenger)',
        slaDueAt: '2026-12-20T10:00:00.000Z', // hidden because linked task is done
        status: 'accepted',
        acceptedTaskId: TASK_DONE,
        linkedTask: {
          id: TASK_DONE,
          title: 'Xử lý bảo hành sản phẩm',
          status: 'done',
          due: null,
          doneAt: '2026-12-20T11:30:00.000Z',
          assigneeName: 'Minh',
        },
        readyToNotifyClient: true,
        title: 'Bảo hành sản phẩm từ Messenger',
      }),
    ];
    state.listCalls = [];
    state.markNotifiedCalls = [];
    state.invalidatedKeys = [];
    state.toasts = [];
    state.qc.clear();
    domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders channel filter chips (including WhatsApp only when present), contact labels, SLA badges, and conversation deep links', async () => {
    await act(async () => {
      root.render(wrap(<ProjectTriagePanel orgSlug="demo-org" nowMs={FIXED_NOW} />, 'vi'));
      await flushAsync();
    });

    // Base chips present, WhatsApp hidden when no WhatsApp items
    for (const ch of ['all', 'zalo', 'messenger', 'email', 'portal', 'manual']) {
      const chip = container.querySelector(`[data-testid="triage-channel-filter-${ch}"]`);
      expect(chip, `missing chip ${ch}`).not.toBeNull();
      expect(chip!.className).toContain('min-h-11');
      expect(chip!.getAttribute('aria-pressed')).toBe(ch === 'all' ? 'true' : 'false');
    }
    expect(container.querySelector('[data-testid="triage-channel-filter-whatsapp"]')).toBeNull();
    expect(container.querySelector('[data-testid="triage-filter-notify-pending"]')).not.toBeNull();

    // Card renders channel badge, caller-scoped contact label (only when non-null), SLA badge, and conversation link
    expect(container.querySelector(`[data-testid="triage-channel-badge-${ITEM_ZALO}"]`)?.textContent).toBe('Zalo');
    expect(container.querySelector(`[data-testid="triage-contact-label-${ITEM_ZALO}"]`)?.textContent).toBe(
      'Anh Hùng (Zalo)',
    );
    expect(container.querySelector(`[data-testid="triage-contact-label-${ITEM_EMAIL}"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="triage-sla-badge-${ITEM_ZALO}"]`)?.textContent).toContain('quá hạn');
    expect(container.querySelector(`[data-testid="triage-sla-badge-${ITEM_EMAIL}"]`)?.textContent).toContain('còn');
    expect(
      container.querySelector(`[data-testid="triage-open-conversation-${ITEM_ZALO}"]`)?.getAttribute('href'),
    ).toBe(`/demo-org/social/inbox?c=${CONV_ZALO}`);

    // Clicking Zalo chip queries server with sourceChannels: ['zalo']
    const zaloChip = container.querySelector('[data-testid="triage-channel-filter-zalo"]')!;
    await act(async () => {
      clickNode(zaloChip);
      await flushAsync();
    });
    expect(zaloChip.getAttribute('aria-pressed')).toBe('true');
    expect(
      state.listCalls.some(
        (call) => Array.isArray(call.sourceChannels) && call.sourceChannels.length === 1 && call.sourceChannels[0] === 'zalo',
      ),
    ).toBe(true);
    expect(container.querySelector(`[data-testid="triage-item-row-${ITEM_ZALO}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="triage-item-row-${ITEM_EMAIL}"]`)).toBeNull();

    // WhatsApp chip appears dynamically when a WhatsApp item is present
    state.allItems = [makeItem({ id: ITEM_WA, sourceChannel: 'whatsapp', title: 'WhatsApp request' })];
    const qcWa = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qcWa.setQueryData(
      ['orpc', 'projects', 'triage', 'list', { statuses: ['pending'], limit: 100 }],
      makeListResult(state.allItems),
    );
    const waHtml = renderToStaticMarkup(
      <QueryClientProvider client={qcWa}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <ProjectTriagePanel orgSlug="demo-org" nowMs={FIXED_NOW} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(waHtml).toContain('data-testid="triage-channel-filter-whatsapp"');
    expect(waHtml).toContain(en.projects.triage.ticketLoop.channels.whatsapp);
  });

  it('lands directly on Ready-to-notify queue when initialNotifyPending=true (?tab=triage&notify=pending), hides done SLA, and marks notified without auto-sending', async () => {
    const onNotifyChange = vi.fn();
    await act(async () => {
      root.render(
        wrap(
          <ProjectTriagePanel
            orgSlug="demo-org"
            initialNotifyPending
            onNotifyPendingChange={onNotifyChange}
            nowMs={FIXED_NOW}
          />,
          'vi',
        ),
      );
      await flushAsync();
    });

    const notifyFilterBtn = container.querySelector('[data-testid="triage-filter-notify-pending"]');
    expect(notifyFilterBtn?.getAttribute('aria-pressed')).toBe('true');

    // Query passed clientNotifyPending: true and omitted statuses so accepted/merged done items are returned
    const notifyCall = state.listCalls.find((call) => call.clientNotifyPending === true);
    expect(notifyCall).toBeDefined();
    expect(notifyCall?.statuses).toBeUndefined();

    // Done ready-to-notify item renders live task status, hides SLA badge, shows reply link & 1-click mark notified
    expect(container.querySelector(`[data-testid="triage-item-row-${ITEM_DONE_READY}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="triage-sla-badge-${ITEM_DONE_READY}"]`)).toBeNull();
    expect(
      container.querySelector(`[data-testid="triage-linked-task-status-${ITEM_DONE_READY}"]`)?.textContent,
    ).toBe(viMessages.projects.triage.ticketLoop.taskStatuses.done);
    expect(
      container.querySelector(`[data-testid="triage-open-reply-${ITEM_DONE_READY}"]`)?.getAttribute('href'),
    ).toBe(`/demo-org/social/inbox?c=${CONV_ZALO}`);
    expect(
      container.querySelector(`[data-testid="triage-open-linked-task-${ITEM_DONE_READY}"]`)?.getAttribute('href'),
    ).toBe(`/demo-org/projects/${PROJECT_1}?task=${TASK_DONE}`);
    expect(container.querySelector('[data-testid="triage-detail-ready-notify-banner"]')).not.toBeNull();

    const markBtn = container.querySelector(`[data-testid="triage-mark-notified-${ITEM_DONE_READY}"]`);
    expect(markBtn).not.toBeNull();
    expect(markBtn!.className).toContain('min-h-11');

    await act(async () => {
      clickNode(markBtn!);
      await flushAsync();
    });

    expect(state.markNotifiedCalls).toHaveLength(1);
    expect(state.markNotifiedCalls[0]?.triageItemId).toBe(ITEM_DONE_READY);
    expect(state.invalidatedKeys.some((k) => k.includes('triage'))).toBe(true);
    expect(state.invalidatedKeys.some((k) => k.includes('today'))).toBe(true);
    expect(state.toasts.some((item) => item.message === viMessages.projects.triage.ticketLoop.toast.markedNotified)).toBe(true);
  });

  it('supports keyboard navigation on channel chips, exits notifyPending via Pending tab, and invokes onOpenTask for same-project task links', async () => {
    const openedTasks: string[] = [];
    const notifyChanges: boolean[] = [];
    await act(async () => {
      root.render(
        wrap(
          <ProjectTriagePanel
            orgSlug="demo-org"
            projectId={PROJECT_1}
            initialNotifyPending
            onNotifyPendingChange={(next) => notifyChanges.push(next)}
            onOpenTask={(taskId) => openedTasks.push(taskId)}
            nowMs={FIXED_NOW}
          />,
          'vi',
        ),
      );
      await flushAsync();
    });

    // Clicking same-project linked task delegates to onOpenTask instead of a same-route no-op
    const taskLink = container.querySelector(`[data-testid="triage-open-linked-task-${ITEM_DONE_READY}"]`);
    expect(taskLink).not.toBeNull();
    await act(async () => {
      clickNode(taskLink!);
      await flushAsync();
    });
    expect(openedTasks).toEqual([TASK_DONE]);

    // Clicking Pending tab exits notifyPending mode cleanly
    const pendingTab = container.querySelector('[data-testid="triage-tab-pending"]');
    expect(pendingTab).not.toBeNull();
    await act(async () => {
      clickNode(pendingTab!);
      await flushAsync();
    });
    expect(notifyChanges).toContain(false);
    expect(container.querySelector('[data-testid="triage-filter-notify-pending"]')?.getAttribute('aria-pressed')).toBe('false');

    // Keyboard ArrowRight / End / Home move focus across channel filter chips
    const allChip = container.querySelector('[data-testid="triage-channel-filter-all"]')!;
    const zaloChip = container.querySelector('[data-testid="triage-channel-filter-zalo"]')!;
    const notifyChip = container.querySelector('[data-testid="triage-filter-notify-pending"]')!;
    allChip.focus();
    await act(async () => {
      allChip.dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(zaloChip);

    await act(async () => {
      zaloChip.dispatchEvent({ type: 'keydown', key: 'End', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(notifyChip);

    await act(async () => {
      notifyChip.dispatchEvent({ type: 'keydown', key: 'Home', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(allChip);
  });
});
