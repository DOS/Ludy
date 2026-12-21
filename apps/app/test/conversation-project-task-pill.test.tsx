// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR, pure helper, and mounted FakeDomNode tests for Wave 35B Slice 2 (#10867):
// Engage/Email thread header Live Status Pill (<ConversationProjectTaskPill>) and enhanced <SendToTriageDialog>.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectTriageItem } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  computeSlaPresetIso,
  computeTriageSlaCountdown,
  findLatestInboundMessageId,
  mapChannelProviderToTriageChannel,
  resolveTriagePillStatus,
  selectPrimaryConversationTriageItem,
} from '../src/lib/project-triage-ticket-loop.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const PROJECT_1 = '00000000-0000-4000-8000-000000000011';
const CONV_1 = '00000000-0000-4000-8000-000000000601';
const MSG_IN_1 = '00000000-0000-4000-8000-000000000701';
const MSG_OUT_1 = '00000000-0000-4000-8000-000000000702';
const ITEM_1 = '00000000-0000-4000-8000-000000000101';
const ITEM_2 = '00000000-0000-4000-8000-000000000102';
const TASK_1 = '00000000-0000-4000-8000-000000000301';

const FIXED_NOW = Date.parse('2026-12-20T12:00:00.000Z');

function makeItem(overrides: Partial<ProjectTriageItem> = {}): ProjectTriageItem {
  return {
    id: ITEM_1,
    projectId: PROJECT_1,
    projectName: 'Kho vận Q4',
    projectVisibility: 'org',
    sourceType: 'kernel.conversation',
    sourceId: CONV_1,
    sourceChannel: 'zalo',
    sourceMessageId: MSG_IN_1,
    sourceContactLabel: 'Chị Lan',
    sourceLabel: null,
    slaDueAt: '2026-12-20T14:00:00.000Z',
    clientNotifiedAt: null,
    clientNotifiedBy: null,
    linkedTask: null,
    readyToNotifyClient: false,
    status: 'pending',
    priority: 'high',
    title: 'Khách hỏi tiến độ giao hàng',
    description: null,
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

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  modules: ['kernel', 'social', 'projects'] as string[],
  byConversationItems: [] as ProjectTriageItem[],
  projectsList: [{ id: '00000000-0000-4000-8000-000000000011', name: 'Kho vận Q4', status: 'active' }],
  createCalls: [] as Array<Record<string, unknown>>,
  markNotifiedCalls: [] as Array<Record<string, unknown>>,
  invalidatedKeys: [] as unknown[][],
  toasts: [] as Array<{ message: string; kind: string | undefined }>,
  conversationReplyCalls: 0,
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.modules,
  subscribeOrgModules: () => () => undefined,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, kind?: string) => {
    state.toasts.push({ message, kind });
  },
}));

vi.mock('@tanstack/react-router', () => ({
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
          return ({ input }: { input?: unknown } = {}) => ({
            queryKey: ['orpc', ...path, input ?? {}],
            queryFn: async () => {
              const joined = path.join('.');
              if (joined === 'projects.triage.byConversation') {
                return { items: state.byConversationItems };
              }
              if (joined === 'projects.list') {
                return { canWrite: true, projects: state.projectsList };
              }
              return null;
            },
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: async (input: Record<string, unknown>) => {
              const joined = path.join('.');
              if (joined === 'projects.triage.create') {
                state.createCalls.push(input);
                const acceptImmediately = input.acceptImmediately === true;
                const created = makeItem({
                  projectId: String(input.projectId),
                  title: String(input.title),
                  slaDueAt: typeof input.slaDueAt === 'string' ? input.slaDueAt : null,
                  sourceMessageId: typeof input.sourceMessageId === 'string' ? input.sourceMessageId : null,
                  status: acceptImmediately ? 'accepted' : 'pending',
                  acceptedTaskId: acceptImmediately ? TASK_1 : null,
                  linkedTask: acceptImmediately
                    ? { id: TASK_1, title: String(input.title), status: 'todo', due: null, doneAt: null, assigneeName: null }
                    : null,
                });
                state.byConversationItems = [created, ...state.byConversationItems];
                return { item: created };
              }
              if (joined === 'projects.triage.markClientNotified') {
                state.markNotifiedCalls.push(input);
                state.byConversationItems = state.byConversationItems.map((it) =>
                  it.id === input.triageItemId
                    ? { ...it, readyToNotifyClient: false, clientNotifiedAt: '2026-12-20T12:05:00.000Z' }
                    : it,
                );
                return {
                  triageItemId: String(input.triageItemId),
                  projectId: PROJECT_1,
                  clientNotifiedAt: '2026-12-20T12:05:00.000Z',
                  clientNotifiedBy: '00000000-0000-4000-8000-000000000501',
                  alreadyNotified: false,
                };
              }
              if (joined.startsWith('conversations.reply')) {
                state.conversationReplyCalls += 1;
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

const { ConversationProjectTaskPill } = await import(
  '../src/components/projects/conversation-project-task-pill.tsx'
);

function flattenStrings(obj: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof obj === 'string') {
    out[prefix] = obj;
    return out;
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      Object.assign(out, flattenStrings(v, prefix ? `${prefix}.${k}` : k));
    }
  }
  return out;
}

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

describe('Wave 35B Slice 2: i18n parity, branding & pure ticket-loop helpers (#10867)', () => {
  it('enforces exact VI/EN key parity under projects.triage.ticketLoop.*, zero em dashes, and Vy-only branding', () => {
    const viFlat = flattenStrings(viMessages.projects.triage.ticketLoop);
    const enFlat = flattenStrings(en.projects.triage.ticketLoop);
    expect(Object.keys(viFlat).sort()).toEqual(Object.keys(enFlat).sort());
    expect(Object.keys(viFlat).length).toBeGreaterThanOrEqual(45);

    for (const [key, val] of [...Object.entries(viFlat), ...Object.entries(enFlat)]) {
      expect(val.trim().length, `empty i18n value for ${key}`).toBeGreaterThan(0);
      expect(val, `em dash in ${key}`).not.toContain('\u2014');
      expect(val, `forbidden coworker ask in ${key}`).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
      expect(val, `forbidden assistant wording in ${key}`).not.toMatch(/trợ lý|assistant/i);
    }
  });

  it('maps channel providers, computes SLA presets & deterministic countdown states, and picks primary item & inbound message', () => {
    expect(mapChannelProviderToTriageChannel('zalo_oa')).toBe('zalo');
    expect(mapChannelProviderToTriageChannel('facebook_page')).toBe('messenger');
    expect(mapChannelProviderToTriageChannel('email')).toBe('email');
    expect(mapChannelProviderToTriageChannel('whatsapp')).toBe('whatsapp');
    expect(mapChannelProviderToTriageChannel('unknown_channel')).toBe('other');

    expect(computeSlaPresetIso('4h', FIXED_NOW)).toBe('2026-12-20T16:00:00.000Z');
    expect(computeSlaPresetIso('24h', FIXED_NOW)).toBe('2026-12-21T12:00:00.000Z');
    expect(computeSlaPresetIso('48h', FIXED_NOW)).toBe('2026-12-22T12:00:00.000Z');

    // Overdue
    expect(
      computeTriageSlaCountdown(
        makeItem({ slaDueAt: '2026-12-20T10:00:00.000Z' }),
        FIXED_NOW,
      ),
    ).toEqual({ state: 'overdue', unit: 'hours', value: 2 });

    // Due soon (< 4h)
    expect(
      computeTriageSlaCountdown(
        makeItem({ slaDueAt: '2026-12-20T14:00:00.000Z' }),
        FIXED_NOW,
      ),
    ).toEqual({ state: 'due_soon', unit: 'hours', value: 2 });

    // On track (>= 4h)
    expect(
      computeTriageSlaCountdown(
        makeItem({ slaDueAt: '2026-12-21T12:00:00.000Z' }),
        FIXED_NOW,
      ),
    ).toEqual({ state: 'on_track', unit: 'hours', value: 24 });

    // Hidden when linked task is done or item is declined
    expect(
      computeTriageSlaCountdown(
        makeItem({
          slaDueAt: '2026-12-20T10:00:00.000Z',
          status: 'accepted',
          linkedTask: { id: TASK_1, title: 'T', status: 'done', due: null, doneAt: '2026-12-20T11:00:00.000Z', assigneeName: null },
        }),
        FIXED_NOW,
      ),
    ).toBeNull();
    expect(
      computeTriageSlaCountdown(
        makeItem({ slaDueAt: '2026-12-20T10:00:00.000Z', status: 'declined' }),
        FIXED_NOW,
      ),
    ).toBeNull();

    expect(resolveTriagePillStatus(makeItem({ status: 'pending', linkedTask: null }))).toEqual({
      key: 'pending',
      variant: 'outline',
    });
    expect(
      resolveTriagePillStatus(
        makeItem({
          status: 'accepted',
          linkedTask: { id: TASK_1, title: 'T', status: 'in_progress', due: null, doneAt: null, assigneeName: null },
        }),
      ),
    ).toEqual({ key: 'in_progress', variant: 'brand' });

    const readyItem = makeItem({ id: ITEM_2, readyToNotifyClient: true });
    expect(selectPrimaryConversationTriageItem([makeItem({ id: ITEM_1 }), readyItem])?.id).toBe(ITEM_2);

    expect(
      findLatestInboundMessageId([
        { id: MSG_IN_1, direction: 'in' },
        { id: MSG_OUT_1, direction: 'out' },
      ]),
    ).toBe(MSG_IN_1);
    expect(findLatestInboundMessageId([{ id: MSG_OUT_1, direction: 'out' }])).toBeUndefined();
  });
});

describe('Wave 35B Slice 2: <ConversationProjectTaskPill> & <SendToTriageDialog> (#10867)', () => {
  let domHarness: ReturnType<typeof createScopedDomHarness>;
  let container: FakeDomNode;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    state.modules = ['kernel', 'social', 'projects'];
    state.byConversationItems = [];
    state.createCalls = [];
    state.markNotifiedCalls = [];
    state.invalidatedKeys = [];
    state.toasts = [];
    state.conversationReplyCalls = 0;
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

  it('hides completely when projects module is disabled', () => {
    state.modules = ['kernel', 'social'];
    const html = renderToStaticMarkup(
      wrap(
        <ConversationProjectTaskPill
          slug="demo-org"
          conversationId={CONV_1}
          channelProvider="zalo_oa"
          defaultTitle="Khách hỏi báo giá"
          sourceMessageId={MSG_IN_1}
          canWrite
        />,
      ),
    );
    expect(html).toBe('');
  });

  it('renders Convert to task button (>= 44px) when unlinked and opens dialog with channel badge, SLA preset & direct task mode', async () => {
    await act(async () => {
      root.render(
        wrap(
          <ConversationProjectTaskPill
            slug="demo-org"
            conversationId={CONV_1}
            channelProvider="zalo_oa"
            defaultTitle="Khách hỏi báo giá"
            sourceMessageId={MSG_IN_1}
            canWrite
            nowMs={FIXED_NOW}
          />,
          'vi',
        ),
      );
      await flushAsync();
    });

    const convertBtn = container.querySelector('[data-testid="conversation-project-convert-btn"]');
    expect(convertBtn).not.toBeNull();
    expect(convertBtn!.className).toContain('min-h-11');
    expect(convertBtn!.textContent).toContain(viMessages.projects.triage.ticketLoop.header.convertBtn);

    // Open dialog
    await act(async () => {
      clickNode(convertBtn!);
      await flushAsync();
    });

    const dialog = container.querySelector('[data-testid="send-to-triage-dialog"]');
    expect(dialog).not.toBeNull();
    // Read-only channel badge shows Zalo
    const channelBadge = container.querySelector('[data-testid="send-to-triage-channel-badge"]');
    expect(channelBadge?.textContent).toContain('Zalo');

    // Select 24h SLA preset and Direct Task mode
    const sla24hBtn = container.querySelector('[data-testid="send-to-triage-sla-24h"]');
    const directModeBtn = container.querySelector('[data-testid="send-to-triage-mode-direct"]');
    expect(sla24hBtn).not.toBeNull();
    expect(directModeBtn).not.toBeNull();
    await act(async () => {
      clickNode(sla24hBtn!);
      clickNode(directModeBtn!);
      await flushAsync();
    });

    expect(sla24hBtn!.getAttribute('aria-pressed')).toBe('true');
    expect(directModeBtn!.getAttribute('aria-pressed')).toBe('true');

    // Submit form
    const form = dialog!.querySelector('form');
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });

    expect(state.createCalls).toHaveLength(1);
    const payload = state.createCalls[0]!;
    expect(payload.projectId).toBe(PROJECT_1);
    expect(payload.sourceType).toBe('kernel.conversation');
    expect(payload.sourceId).toBe(CONV_1);
    expect(payload.sourceMessageId).toBe(MSG_IN_1);
    expect(payload.acceptImmediately).toBe(true);
    expect(typeof payload.slaDueAt).toBe('string');
    expect(Date.parse(String(payload.slaDueAt))).toBeGreaterThan(Date.now() + 23 * 3_600_000);

    // Invalidates triage + today queries immediately
    expect(state.invalidatedKeys.some((k) => k.includes('triage'))).toBe(true);
    expect(state.invalidatedKeys.some((k) => k.includes('today'))).toBe(true);
  });

  it('renders live status pill, deep link, SLA badge, and 1-click Mark client notified without auto-sending any customer message', async () => {
    const doneReadyItem = makeItem({
      id: ITEM_1,
      status: 'accepted',
      acceptedTaskId: TASK_1,
      slaDueAt: '2026-12-20T10:00:00.000Z',
      linkedTask: {
        id: TASK_1,
        title: 'Gửi hợp đồng bản cuối',
        status: 'done',
        due: null,
        doneAt: '2026-12-20T11:30:00.000Z',
        assigneeName: 'Minh',
      },
      readyToNotifyClient: true,
    });
    const pendingSecond = makeItem({
      id: ITEM_2,
      status: 'pending',
      title: 'Khách hỏi thêm phụ lục',
    });
    state.byConversationItems = [pendingSecond, doneReadyItem];

    await act(async () => {
      root.render(
        wrap(
          <ConversationProjectTaskPill
            slug="demo-org"
            conversationId={CONV_1}
            channelProvider="zalo_oa"
            defaultTitle="Khách hỏi báo giá"
            sourceMessageId={MSG_IN_1}
            canWrite
            nowMs={FIXED_NOW}
          />,
          'vi',
        ),
      );
      await flushAsync();
    });

    const pill = container.querySelector('[data-testid="conversation-project-task-pill"]');
    expect(pill).not.toBeNull();
    const link = container.querySelector('[data-testid="conversation-project-task-link"]');
    expect(link?.getAttribute('href')).toBe(`/demo-org/projects/${PROJECT_1}?task=${TASK_1}`);
    expect(container.querySelector('[data-testid="conversation-project-task-status"]')?.textContent).toBe(
      viMessages.projects.triage.ticketLoop.taskStatuses.done,
    );
    expect(container.querySelector('[data-testid="conversation-project-task-extra"]')?.textContent).toBe('+1');
    // SLA badge is hidden because linked task is done
    expect(container.querySelector('[data-testid="conversation-project-task-sla"]')).toBeNull();

    const notifyBtn = container.querySelector('[data-testid="conversation-mark-client-notified-btn"]');
    expect(notifyBtn).not.toBeNull();
    expect(notifyBtn!.className).toContain('min-h-11');

    await act(async () => {
      clickNode(notifyBtn!);
      await flushAsync();
    });

    expect(state.markNotifiedCalls).toHaveLength(1);
    expect(state.markNotifiedCalls[0]?.triageItemId).toBe(ITEM_1);
    expect(typeof state.markNotifiedCalls[0]?.idempotencyKey).toBe('string');
    expect(state.conversationReplyCalls).toBe(0);
    expect(state.invalidatedKeys.some((k) => k.includes('triage'))).toBe(true);
    expect(state.invalidatedKeys.some((k) => k.includes('today'))).toBe(true);
    expect(state.toasts.some((item) => item.message === viMessages.projects.triage.ticketLoop.toast.markedNotified)).toBe(true);
  });
});
