// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for MeetingOpenActions (#11149):
// cross-org synchronous state/timer reset, synchronous Vy assignee submit lock + fencing + AI status invalidation,
// synchronous single-item accept Set<string> lock, Previous pagination placeholder guard,
// useId()-scoped DOM IDs across multi-instance mounts, and safe malformed date rendering.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, StrictMode, type ReactElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AskStatus,
  AssigneeAnswer,
  NextMeetingStatus,
  OpenActionItemRow,
  OpenActionItemsInput,
  OpenActionItemsResponse,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { setOrgModules } from '../src/lib/org-modules.ts';
import { currentToasts, dismissToast } from '../src/lib/toast.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_ID_2 = '00000000-0000-4000-8000-000000000102';
const USER_LAN = '11111111-1111-4111-8111-111111111111';
const USER_NAM = '22222222-2222-4222-8222-222222222222';
const SEAT_LAN = { id: '44444444-4444-4444-8444-444444444401', title: 'Kế toán trưởng' };
const SEAT_NAM = { id: '44444444-4444-4444-8444-444444444402', title: 'Trưởng nhóm Kinh doanh' };

type MockMeter = {
  aiOn: boolean;
  state: 'none' | 'ok' | 'warn' | 'stop';
  percent: number | null;
  scope: string | null;
  resetAt: string;
};

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  modules: ['kernel', 'crm', 'projects', 'meetings', 'notes'] as string[],
  orgRole: 'member' as 'owner' | 'admin' | 'member' | 'viewer',
  openCalls: [] as OpenActionItemsInput[],
  openHandler: null as null | ((input: OpenActionItemsInput) => Promise<OpenActionItemsResponse>),
  chartPositions: [] as Array<{ id: string; title: string; status: string }>,
  acceptCalls: [] as Array<Record<string, unknown>>,
  acceptHandler: null as null | ((input: Record<string, unknown>) => Promise<{ itemId: string; taskId: string }>),
  dismissCalls: [] as Array<Record<string, unknown>>,
  dismissHandler: null as null | ((input: Record<string, unknown>) => Promise<{ itemId: string; dismissed: true }>),
  assigneeStatusCalls: 0,
  assigneeStatus: { enabled: true } as { enabled: boolean } | null,
  assigneeSuggestCalls: [] as Array<{ itemId: string }>,
  assigneeSuggestHandler: null as null | ((input: { itemId: string }) => Promise<AssigneeAnswer>),
  aiMeterCalls: 0,
  aiMeter: { aiOn: true, state: 'ok', percent: 15, scope: null, resetAt: '2026-12-31T00:00:00.000Z' } as MockMeter,
  askStatus: { enabled: true, reason: null, estimate: { inputTokens: 800, outputTokens: 200, cost: '0.004' } } as AskStatus,
  nextStatusCalls: [] as Array<{ meetingId: string }>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules, aiEnabled: true }),
}));

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement } = await import('react');
  return {
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: Record<string, unknown> & {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
    }) =>
      createElement('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': String(Boolean(checked)),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { cloneElement, createContext, createElement, isValidElement, useContext, useState } = await import('react');
  const DialogCtx = createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Dialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) => {
      const [internalOpen, setInternalOpen] = useState(false);
      const isOpen = open === undefined ? internalOpen : Boolean(open);
      const setOpen = (next: boolean) => {
        if (open === undefined) setInternalOpen(next);
        onOpenChange?.(next);
      };
      return createElement(DialogCtx.Provider, { value: { open: isOpen, setOpen } }, children);
    },
    DialogTrigger: ({
      render,
      disabled,
      children,
    }: {
      render?: ReactElement;
      disabled?: boolean;
      children?: ReactNode;
    }) => {
      const ctx = useContext(DialogCtx);
      const handleClick = () => {
        if (!disabled) ctx.setOpen(true);
      };
      if (render && isValidElement(render)) {
        const props = render.props as Record<string, unknown>;
        return cloneElement(
          render as ReactElement<Record<string, unknown>>,
          {
            ...props,
            disabled: Boolean(disabled || props.disabled),
            'aria-haspopup': 'dialog',
            'aria-expanded': ctx.open,
            onClick: handleClick,
          },
          children,
        );
      }
      return createElement('button', { type: 'button', disabled, onClick: handleClick }, children);
    },
    DialogContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(DialogCtx);
      if (!ctx.open) return null;
      return createElement(
        'div',
        { role: 'dialog', 'data-testid': (rest['data-testid'] as string | undefined) ?? 'confirm-dialog-content' },
        children,
      );
    },
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) =>
      createElement('h2', { 'data-testid': 'confirm-dialog-title' }, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', { 'data-testid': 'confirm-dialog-description' }, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogClose: ({
      render,
      onClick,
      children,
    }: {
      render?: ReactElement;
      onClick?: () => void;
      children?: ReactNode;
    }) => {
      const ctx = useContext(DialogCtx);
      const handleClick = () => {
        onClick?.();
        ctx.setOpen(false);
      };
      if (render && isValidElement(render)) {
        const props = render.props as Record<string, unknown>;
        return cloneElement(
          render as ReactElement<Record<string, unknown>>,
          {
            ...props,
            onClick: handleClick,
            'data-testid':
              (props['data-testid'] as string | undefined) ?? (onClick ? 'confirm-dialog-confirm' : 'confirm-dialog-cancel'),
          },
          children,
        );
      }
      return createElement('button', { type: 'button', onClick: handleClick }, children);
    },
  };
});

vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createContext, createElement, isValidElement, useContext, useState } = await import('react');
  const PopoverCtx = createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Popover: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (next: boolean) => void;
      children?: ReactNode;
    }) => {
      const [internalOpen, setInternalOpen] = useState(false);
      const isOpen = open === undefined ? internalOpen : Boolean(open);
      const setOpen = (next: boolean) => {
        if (open === undefined) setInternalOpen(next);
        onOpenChange?.(next);
      };
      return createElement(PopoverCtx.Provider, { value: { open: isOpen, setOpen } }, children);
    },
    PopoverTrigger: ({
      render,
      children,
      ...rest
    }: {
      render?: ReactElement;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (render && isValidElement(render)) {
        return cloneElement(render as ReactElement<Record<string, unknown>>, { ...rest, onClick }, children);
      }
      return createElement('button', { type: 'button', ...rest, onClick }, children);
    },
    PopoverContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(PopoverCtx);
      if (!ctx.open) return null;
      return createElement('div', { 'data-slot': 'popover-content', ...rest }, children);
    },
  };
});

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
    } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const key = opts?.input === undefined ? path : [...path, opts.input];
            return {
              queryKey: key,
              queryFn: async () => {
                if (route === 'meetings.actionItems.openList') {
                  const input = (opts?.input ?? {}) as OpenActionItemsInput;
                  state.openCalls.push(input);
                  if (!state.openHandler) throw new Error('missing openHandler');
                  return state.openHandler(input);
                }
                if (route === 'org.get') {
                  return {
                    role: state.orgRole,
                    members: [
                      { userId: USER_LAN, displayName: 'Chị Lan', email: 'lan@example.com' },
                      { userId: USER_NAM, displayName: 'Anh Nam', email: 'nam@example.com' },
                    ],
                  };
                }
                if (route === 'chart.get') {
                  return { root: [], positions: state.chartPositions };
                }
                if (route === 'meetings.assignee.status') {
                  state.assigneeStatusCalls += 1;
                  return state.assigneeStatus;
                }
                if (route === 'meetings.ask.status') {
                  return state.askStatus;
                }
                if (route === 'ai.meter') {
                  state.aiMeterCalls += 1;
                  return state.aiMeter;
                }
                if (route === 'calendar.get' || route === 'meetings.agenda.list') {
                  return { events: [] };
                }
                if (route === 'notes.todos.list') {
                  return [];
                }
                if (route === 'meetings.next.status') {
                  const input = (opts?.input ?? { meetingId: '' }) as { meetingId: string };
                  state.nextStatusCalls.push(input);
                  return {
                    meetingId: input.meetingId,
                    candidates: [{ day: '2026-12-20', itemTitle: 'Chốt lịch', added: false }],
                    suggestions: [],
                    startMinute: 540,
                    lengthMinutes: 60,
                    title: 'Họp tiếp: Giao ban',
                    agenda: ['Việc mở 1'],
                  } satisfies NextMeetingStatus;
                }
                return null;
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input?: Record<string, unknown>) => {
            const route = path.join('.');
            if (route === 'meetings.actionItems.accept') {
              const payload = input ?? {};
              state.acceptCalls.push(payload);
              if (state.acceptHandler) return state.acceptHandler(payload);
              return { itemId: String(payload.itemId ?? ''), taskId: '55555555-5555-4555-8555-555555555555' };
            }
            if (route === 'meetings.actionItems.dismiss') {
              const payload = input ?? {};
              state.dismissCalls.push(payload);
              if (state.dismissHandler) return state.dismissHandler(payload);
              return { itemId: String(payload.itemId ?? ''), dismissed: true as const };
            }
            if (route === 'meetings.assignee.suggest') {
              const payload = (input ?? { itemId: '' }) as { itemId: string };
              state.assigneeSuggestCalls.push(payload);
              if (state.assigneeSuggestHandler) return state.assigneeSuggestHandler(payload);
              return { state: 'none', suggestion: null, errorCode: null } satisfies AssigneeAnswer;
            }
            return null;
          };
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
    });
  return {
    orpc: makeApi([]),
    queryClient: state.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  MeetingOpenActions,
  OpenActionAskAssignee,
  canTurnPrevious,
  safeFormatOpenActionDate,
} = await import('../src/components/meeting-open-actions.tsx');

const domHarness = createScopedDomHarness();

function makeRow(overrides: Partial<OpenActionItemRow> = {}): OpenActionItemRow {
  return {
    id: '00000000-0000-4000-8000-000000000201',
    meetingId: MEETING_ID_1,
    meetingTitle: 'Họp giao ban tuần',
    heldAt: '2026-12-01T02:00:00.000Z',
    title: 'Gửi báo giá cho khách',
    who: 'Lan',
    whoUserId: USER_LAN,
    assigneeSeat: null,
    when: '20/12',
    whenDate: '2026-12-20',
    overdue: false,
    assigned: false,
    flags: [],
    clean: true,
    taskStatus: null,
    links: [],
    updatedAt: '2026-12-01T03:00:00.000Z',
    positions: [SEAT_LAN],
    isRecorder: true,
    ...overrides,
  };
}

function makeResponse(rows: OpenActionItemRow[], overrides: Partial<OpenActionItemsResponse> = {}): OpenActionItemsResponse {
  return {
    rows,
    hasMore: false,
    totalOpen: rows.length,
    overdueCount: rows.filter((r) => r.overdue).length,
    partyOptions: [],
    dealOptions: [],
    projectOptions: [],
    ...overrides,
  };
}

async function flushAsync(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

async function waitUntil(pred: () => boolean, label: string, maxTurns = 80): Promise<void> {
  for (let i = 0; i < maxTurns; i += 1) {
    if (pred()) return;
    await act(async () => {
      await flushAsync(4);
    });
    if (pred()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function clickNode(node: FakeDomNode): void {
  if (node.disabled) return;
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, button: 0 });
}

function setInputValue(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'text';
  }
  const proto = Object.getPrototypeOf(node) as { value?: unknown };
  const desc = Object.getOwnPropertyDescriptor(proto, 'value');
  if (desc?.set) desc.set.call(node, value);
  else node.value = value;
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, value: string): void {
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === value;
  }
  node.value = value;
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function collectAllIds(root: FakeDomNode): string[] {
  const out: string[] = [];
  const walk = (node: FakeDomNode) => {
    if (node.nodeType === 1 && node.id !== '') out.push(node.id);
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return out;
}

describe('MeetingOpenActions hardening (#11149)', () => {
  beforeEach(() => {
    state.queryClient.clear();
    state.modules = ['kernel', 'crm', 'projects', 'meetings', 'notes'];
    setOrgModules(state.modules);
    state.orgRole = 'member';
    state.openCalls = [];
    state.openHandler = async () => makeResponse([makeRow()]);
    state.chartPositions = [
      { id: SEAT_LAN.id, title: SEAT_LAN.title, status: 'active' },
      { id: SEAT_NAM.id, title: SEAT_NAM.title, status: 'active' },
    ];
    state.acceptCalls = [];
    state.acceptHandler = null;
    state.dismissCalls = [];
    state.dismissHandler = null;
    state.assigneeStatusCalls = 0;
    state.assigneeStatus = { enabled: true };
    state.assigneeSuggestCalls = [];
    state.assigneeSuggestHandler = null;
    state.aiMeterCalls = 0;
    state.aiMeter = { aiOn: true, state: 'ok', percent: 15, scope: null, resetAt: '2026-12-31T00:00:00.000Z' };
    state.askStatus = { enabled: true, reason: null, estimate: { inputTokens: 800, outputTokens: 200, cost: '0.004' } };
    state.nextStatusCalls = [];
    for (const toastItem of currentToasts()) dismissToast(toastItem.id);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await domHarness.teardownScopedDom();
    for (const toastItem of currentToasts()) dismissToast(toastItem.id);
  });

  it('guards canTurnPrevious against page 0 and placeholder loads', () => {
    expect(canTurnPrevious({ page: 0, isPlaceholderData: false })).toBe(false);
    expect(canTurnPrevious({ page: 0, isPlaceholderData: true })).toBe(false);
    expect(canTurnPrevious({ page: 1, isPlaceholderData: true })).toBe(false);
    expect(canTurnPrevious({ page: 2, isPlaceholderData: false })).toBe(true);
  });

  it('guards safeFormatOpenActionDate against impossible, malformed, and throwing dates', () => {
    const formatter = (value: string) => `fmt:${value}`;
    expect(safeFormatOpenActionDate(formatter, '2026-12-20')).toBe('fmt:2026-12-20');
    expect(safeFormatOpenActionDate(formatter, '2026-12-01T02:00:00.000Z')).toBe('fmt:2026-12-01T02:00:00.000Z');
    expect(safeFormatOpenActionDate(formatter, '2026-02-30')).toBeNull();
    expect(safeFormatOpenActionDate(formatter, '2026-02-29')).toBeNull();
    expect(safeFormatOpenActionDate(formatter, '0026-12-20')).toBeNull();
    expect(safeFormatOpenActionDate(formatter, '2026-02-30T10:00:00Z')).toBeNull();
    expect(safeFormatOpenActionDate(formatter, 'not-a-date')).toBeNull();
    expect(safeFormatOpenActionDate(formatter, '')).toBeNull();
    expect(safeFormatOpenActionDate(formatter, '   ')).toBeNull();
    expect(safeFormatOpenActionDate(formatter, null)).toBeNull();
    expect(safeFormatOpenActionDate(formatter, undefined)).toBeNull();
    expect(safeFormatOpenActionDate(() => 'Invalid Date', '2026-12-20')).toBeNull();
    expect(
      safeFormatOpenActionDate(() => {
        throw new RangeError('boom');
      }, '2026-12-20'),
    ).toBeNull();
  });

  it('synchronously resets all org-scoped UI state, dialogs, drafts, sets, and pending search timer on slug switch', async () => {
    const body = domHarness.installScopedDom();
    const savedHistory = (globalThis as { history?: unknown }).history;
    const savedLocation = (globalThis as { location?: unknown }).location;
    const loc = { pathname: '/org-a/meetings', search: '', hash: '' };
    (globalThis as unknown as { location: typeof loc }).location = loc;
    (globalThis as unknown as { history: { state: unknown; replaceState: (_s: unknown, _t: string, u: string) => void } }).history = {
      state: null,
      replaceState: (_s, _t, u) => {
        const q = u.indexOf('?');
        loc.search = q >= 0 ? u.slice(q) : '';
      },
    };

    try {
      const idClean1 = '00000000-0000-4000-8000-000000000301';
      const idClean2 = '00000000-0000-4000-8000-000000000302';
      const idFormErr = '00000000-0000-4000-8000-000000000303';
      const idAccepted = '00000000-0000-4000-8000-000000000304';
      const rows = [
        makeRow({ id: idClean1, title: 'Việc sạch 1', clean: true, positions: [SEAT_LAN], isRecorder: true }),
        makeRow({ id: idClean2, title: 'Việc sạch 2', clean: true, positions: [SEAT_LAN], isRecorder: true }),
        makeRow({ id: idFormErr, title: 'Việc cần mở form', clean: false, positions: [], whoUserId: null, isRecorder: true }),
        makeRow({ id: idAccepted, title: 'Việc duyệt Org A', clean: true, positions: [SEAT_LAN], isRecorder: true }),
      ];
      state.openHandler = async () => makeResponse(rows);
      state.acceptHandler = async (payload) => {
        if (payload.itemId === idFormErr) throw new Error('ORG_A_ACCEPT_ERROR');
        return { itemId: String(payload.itemId), taskId: 'task-org-a' };
      };

      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      let currentSlug = 'org-a';
      const renderTree = () => (
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingOpenActions slug={currentSlug} />
          </IntlProvider>
        </QueryClientProvider>
      );

      await act(async () => {
        root.render(renderTree());
      });
      await waitUntil(() => container.querySelectorAll('[data-testid="open-action-card"]').length === 4, '4 org-a cards');

      // 0. Quick-accept idAccepted so acceptedIds contains idAccepted in Org A.
      const acceptedCard = () => container.querySelector(`[data-open-action-id="${idAccepted}"]`);
      await act(async () => {
        const quickBtn = acceptedCard()?.querySelector('[data-testid="open-action-quick-accept"]');
        if (quickBtn) clickNode(quickBtn);
        await flushAsync();
      });
      await waitUntil(
        () =>
          state.acceptCalls.length === 1 &&
          acceptedCard() !== null &&
          acceptedCard()?.querySelector('[data-testid="open-action-quick-accept"]') === null,
        'accepted row marked closed via acceptedIds in org-a',
      );

      // 1. Open Ask Vy drawer, Follow-up scheduling dialog, Bulk Accept Confirm dialog, select a row, and open Bulk Dismiss Confirm dialog.
      await act(async () => {
        const askToggle = container.querySelector('[data-testid="open-actions-ask-toggle"]');
        if (askToggle) clickNode(askToggle);
        const scheduleBtn = container.querySelector('[data-testid="open-action-schedule-followup"]');
        if (scheduleBtn) clickNode(scheduleBtn);
        const bulkTrigger = container.querySelector('[data-testid="open-actions-bulk-accept"]');
        if (bulkTrigger) clickNode(bulkTrigger);
        const selectClean1 = container
          .querySelector(`[data-open-action-id="${idClean1}"]`)
          ?.querySelector('[data-testid="open-action-select"]');
        if (selectClean1) clickNode(selectClean1);
        await flushAsync();
      });
      await act(async () => {
        const dismissTrigger = container.querySelector('[data-testid="open-actions-bulk-dismiss"]');
        if (dismissTrigger) clickNode(dismissTrigger);
        await flushAsync();
      });
      expect(container.querySelector('[data-testid="open-actions-ask-panel"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="open-actions-followup-dialog"]')).not.toBeNull();
      expect(container.querySelectorAll('[data-testid="confirm-dialog-content"]').length).toBe(2);
      expect(
        container
          .querySelector(`[data-open-action-id="${idClean1}"]`)
          ?.querySelector('[data-testid="open-action-select"]')
          ?.getAttribute('aria-checked'),
      ).toBe('true');

      // 2. Open inline form on idFormErr, edit draft title, submit and trigger error.
      const formCard = () => container.querySelector(`[data-open-action-id="${idFormErr}"]`);
      await act(async () => {
        const toggle = formCard()?.querySelector('[data-testid="open-action-accept-toggle"]');
        if (toggle) clickNode(toggle);
        await flushAsync();
      });
      await waitUntil(
        () => (formCard()?.querySelector('[data-testid="open-action-accept-seat"]')?.querySelectorAll('option').length ?? 0) >= 3,
        'form seats loaded',
      );
      await act(async () => {
        const titleInput = formCard()?.querySelector('[data-testid="open-action-accept-title"]');
        if (titleInput) setInputValue(titleInput, 'Bản nháp mật của Org A');
        const seatSelect = formCard()?.querySelector('[data-testid="open-action-accept-seat"]');
        if (seatSelect) setSelectValue(seatSelect, SEAT_LAN.id);
        await flushAsync();
      });
      await act(async () => {
        formCard()?.querySelector('[data-testid="open-action-accept-form"]')?.dispatchEvent({
          type: 'submit',
          bubbles: true,
          cancelable: true,
        });
        await flushAsync();
      });
      await waitUntil(
        () => formCard()?.querySelector('[data-testid="open-action-accept-error"]') !== null,
        'org-a form accept error',
      );
      // Verify Org A's edited draft genuinely persisted into itemDraftsRef before switching orgs.
      await act(async () => {
        const toggle = formCard()?.querySelector('[data-testid="open-action-accept-toggle"]');
        if (toggle) clickNode(toggle);
        await flushAsync();
      });
      await act(async () => {
        const toggle = formCard()?.querySelector('[data-testid="open-action-accept-toggle"]');
        if (toggle) clickNode(toggle);
        await flushAsync();
      });
      expect(formCard()?.querySelector('[data-testid="open-action-accept-title"]')?.value).toBe('Bản nháp mật của Org A');

      // 3. Type secret search query in Org A (starts 150ms searchSyncTimerRef debounce without flushing yet).
      const searchInput = container.querySelector('[data-testid="open-actions-search-input"]');
      expect(searchInput).not.toBeNull();
      await act(async () => {
        if (searchInput) setInputValue(searchInput, 'bí mật org A');
      });
      expect(searchInput?.value).toBe('bí mật org A');

      // 4. Switch org from org-a to org-b immediately before the 150ms timer fires!
      state.openCalls = [];
      currentSlug = 'org-b';
      loc.pathname = '/org-b/meetings';
      await act(async () => {
        root.render(renderTree());
      });
      await flushAsync();

      // All org-scoped UI state cleared synchronously on switch.
      expect(container.querySelector('[data-testid="open-actions-followup-dialog"]')).toBeNull();
      expect(container.querySelector('[data-testid="open-actions-ask-panel"]')).toBeNull();
      expect(container.querySelectorAll('[data-testid="confirm-dialog-content"]').length).toBe(0);
      expect(container.querySelector('[data-testid="open-action-accept-form"]')).toBeNull();
      expect(container.querySelector('[data-testid="open-action-accept-error"]')).toBeNull();
      expect(container.querySelector('[data-testid="open-actions-search-input"]')?.value).toBe('');
      expect(
        container
          .querySelector(`[data-open-action-id="${idClean1}"]`)
          ?.querySelector('[data-testid="open-action-select"]')
          ?.getAttribute('aria-checked'),
      ).toBe('false');
      expect(
        container
          .querySelector(`[data-open-action-id="${idAccepted}"]`)
          ?.querySelector('[data-testid="open-action-quick-accept"]'),
      ).not.toBeNull();

      // Wait longer than 150ms debounce to prove Org A's pending timer was cancelled and never leaks into Org B!
      await new Promise((resolve) => setTimeout(resolve, 200));
      await act(async () => {
        await flushAsync();
      });
      expect(loc.search).not.toContain('oaQ=');
      expect(state.openCalls.every((call) => call.q === undefined)).toBe(true);

      // Re-opening form for idFormErr in Org B shows fresh server title (no Org A draft leaked).
      await act(async () => {
        const toggle = formCard()?.querySelector('[data-testid="open-action-accept-toggle"]');
        if (toggle) clickNode(toggle);
        await flushAsync();
      });
      expect(formCard()?.querySelector('[data-testid="open-action-accept-title"]')?.value).toBe('Việc cần mở form');
      expect(formCard()?.querySelector('[data-testid="open-action-accept-error"]')).toBeNull();
    } finally {
      if (savedHistory !== undefined) (globalThis as { history?: unknown }).history = savedHistory;
      else delete (globalThis as { history?: unknown }).history;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });

  it('locks Vy assignee suggestion against rapid double-click, fences stale item/org/unmount responses, and invalidates status on AI_BUDGET_EXHAUSTED / AI_STOPPED', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const itemA = '00000000-0000-4000-8000-000000000401';
    const itemB = '00000000-0000-4000-8000-000000000402';
    const answers: AssigneeAnswer[] = [];
    let resolveSuggest: ((ans: AssigneeAnswer) => void) | null = null;
    let rejectSuggest: ((err: unknown) => void) | null = null;

    state.assigneeSuggestHandler = () =>
      new Promise<AssigneeAnswer>((resolve, reject) => {
        resolveSuggest = resolve;
        rejectSuggest = reject;
      });

    let currentSlug = 'org-a';
    let currentItemId = itemA;
    let currentAnswer: AssigneeAnswer | null = null;
    const renderAsk = () => (
      <StrictMode>
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <OpenActionAskAssignee
              slug={currentSlug}
              itemId={currentItemId}
              answer={currentAnswer}
              onAnswer={(ans) => {
                currentAnswer = ans;
                answers.push(ans);
              }}
            />
          </IntlProvider>
        </QueryClientProvider>
      </StrictMode>
    );

    await act(async () => {
      root.render(renderAsk());
    });
    await waitUntil(() => container.querySelector('[data-testid="open-action-ask-assignee"]') !== null, 'ask Vy button');

    // Rapid synchronous double-click fires at most 1 metered suggest RPC.
    const askBtn = container.querySelector('[data-testid="open-action-ask-assignee"]');
    await act(async () => {
      if (askBtn) {
        clickNode(askBtn);
        clickNode(askBtn);
      }
      await flushAsync();
    });
    expect(state.assigneeSuggestCalls).toEqual([{ itemId: itemA }]);

    // Switching itemId mid-flight discards stale response for itemA.
    currentItemId = itemB;
    await act(async () => {
      root.render(renderAsk());
      await flushAsync();
    });
    await act(async () => {
      resolveSuggest?.({
        state: 'suggested',
        suggestion: { userId: USER_NAM, name: 'Anh Nam', source: 'member', positions: [SEAT_NAM] },
        errorCode: null,
      });
      await flushAsync();
    });
    expect(answers).toHaveLength(0);

    // Clicking on itemB, then returning AI_BUDGET_EXHAUSTED invalidates assignee.status and ai.meter.
    const statusBeforeBudget = state.assigneeStatusCalls;
    const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');
    const askBtnB = container.querySelector('[data-testid="open-action-ask-assignee"]');
    await act(async () => {
      if (askBtnB) clickNode(askBtnB);
      await flushAsync();
    });
    expect(state.assigneeSuggestCalls).toEqual([{ itemId: itemA }, { itemId: itemB }]);
    await act(async () => {
      resolveSuggest?.({ state: 'failed', suggestion: null, errorCode: 'AI_BUDGET_EXHAUSTED' });
      await flushAsync();
    });
    expect(answers).toHaveLength(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'assignee', 'status'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ai', 'meter'] });
    await waitUntil(() => state.assigneeStatusCalls > statusBeforeBudget, 'assignee status refetched after AI_BUDGET_EXHAUSTED');

    // Returning AI_STOPPED (as thrown error) also invalidates assignee.status and ai.meter.
    invalidateSpy.mockClear();
    await act(async () => {
      const btn = container.querySelector('[data-testid="open-action-ask-assignee"]');
      if (btn) clickNode(btn);
      await flushAsync();
    });
    await act(async () => {
      rejectSuggest?.(Object.assign(new Error('AI_STOPPED'), { code: 'AI_STOPPED' }));
      await flushAsync();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'assignee', 'status'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ai', 'meter'] });

    // Switching slug mid-flight discards stale response AND does not invalidate Org B status.
    invalidateSpy.mockClear();
    await act(async () => {
      const btn = container.querySelector('[data-testid="open-action-ask-assignee"]');
      if (btn) clickNode(btn);
      await flushAsync();
    });
    currentSlug = 'org-b';
    await act(async () => {
      root.render(renderAsk());
      await flushAsync();
    });
    await act(async () => {
      resolveSuggest?.({ state: 'failed', suggestion: null, errorCode: 'AI_STOPPED' });
      await flushAsync();
    });
    expect(answers).toHaveLength(1);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Unmounting mid-flight discards stale response cleanly.
    await act(async () => {
      const btn = container.querySelector('[data-testid="open-action-ask-assignee"]');
      if (btn) clickNode(btn);
      await flushAsync();
    });
    await act(async () => {
      root.unmount();
      await flushAsync();
    });
    domHarness.setMountedRoot(null);
    await act(async () => {
      resolveSuggest?.({
        state: 'suggested',
        suggestion: { userId: USER_LAN, name: 'Chị Lan', source: 'member', positions: [SEAT_LAN] },
        errorCode: null,
      });
      await flushAsync();
    });
    expect(answers).toHaveLength(1);
    invalidateSpy.mockRestore();
  });

  it('prevents duplicate single-item accept mutations on rapid quick-accept and form double-submit, releasing lock on settle', async () => {
    const body = domHarness.installScopedDom();
    const idQuick = '00000000-0000-4000-8000-000000000501';
    const idForm = '00000000-0000-4000-8000-000000000502';
    state.openHandler = async () =>
      makeResponse([
        makeRow({ id: idQuick, title: 'Việc bấm nhanh', clean: true, positions: [SEAT_LAN] }),
        makeRow({ id: idForm, title: 'Việc nhập form', clean: false, positions: [SEAT_NAM], whoUserId: USER_NAM }),
      ]);

    const gates: Array<{ resolve: (v: { itemId: string; taskId: string }) => void; reject: (e: unknown) => void }> = [];
    state.acceptHandler = () =>
      new Promise((resolve, reject) => {
        gates.push({ resolve, reject });
      });

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingOpenActions slug="acme" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(() => container.querySelectorAll('[data-testid="open-action-card"]').length === 2, '2 cards');

    // Synchronous double-click on quick-accept fires at most 1 accept RPC.
    const quickBtn = container
      .querySelector(`[data-open-action-id="${idQuick}"]`)
      ?.querySelector('[data-testid="open-action-quick-accept"]');
    expect(quickBtn).not.toBeNull();
    await act(async () => {
      if (quickBtn) {
        clickNode(quickBtn);
        clickNode(quickBtn);
      }
      await flushAsync();
    });
    expect(state.acceptCalls).toHaveLength(1);
    expect(state.acceptCalls[0]?.itemId).toBe(idQuick);

    // Resolve first accept.
    await act(async () => {
      gates[0]?.resolve({ itemId: idQuick, taskId: 'task-1' });
      await flushAsync();
    });

    // Open form for idForm and dispatch two synchronous submit events before onMutate runs.
    const formCard = () => container.querySelector(`[data-open-action-id="${idForm}"]`);
    await act(async () => {
      const toggle = formCard()?.querySelector('[data-testid="open-action-accept-toggle"]');
      if (toggle) clickNode(toggle);
      await flushAsync();
    });
    const formEl = formCard()?.querySelector('[data-testid="open-action-accept-form"]');
    expect(formEl).not.toBeNull();
    await act(async () => {
      formEl?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      formEl?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(state.acceptCalls).toHaveLength(2);
    expect(state.acceptCalls[1]?.itemId).toBe(idForm);

    // Reject form accept -> lock releases on settle so retry submits cleanly.
    await act(async () => {
      gates[1]?.reject(new Error('TEMP_FAIL'));
      await flushAsync();
    });
    await waitUntil(() => formCard()?.querySelector('[data-testid="open-action-accept-form"]') !== null, 'form reopened');
    await act(async () => {
      formCard()?.querySelector('[data-testid="open-action-accept-form"]')?.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(state.acceptCalls).toHaveLength(3);
    expect(state.acceptCalls[2]?.itemId).toBe(idForm);
  });

  it('disables Previous pagination button during query.isPlaceholderData matching Next', async () => {
    const body = domHarness.installScopedDom();
    let resolvePage2: ((resp: OpenActionItemsResponse) => void) | null = null;
    state.openHandler = (input) => {
      const offset = input.offset ?? 0;
      if (offset === 0) {
        return Promise.resolve(makeResponse([makeRow({ id: '00000000-0000-4000-8000-000000000601', title: 'Trang 1' })], { hasMore: true, totalOpen: 90 }));
      }
      if (offset === 30) {
        return Promise.resolve(makeResponse([makeRow({ id: '00000000-0000-4000-8000-000000000602', title: 'Trang 2' })], { hasMore: true, totalOpen: 90 }));
      }
      return new Promise<OpenActionItemsResponse>((resolve) => {
        resolvePage2 = resolve;
      });
    };

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingOpenActions slug="acme" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(() => container.querySelector('[data-testid="open-actions-next"]')?.disabled === false, 'page 1 ready');

    // Turn to page 2 (offset 30): Previous becomes enabled.
    await act(async () => {
      const nextBtn = container.querySelector('[data-testid="open-actions-next"]');
      if (nextBtn) clickNode(nextBtn);
      await flushAsync();
    });
    await waitUntil(() => container.textContent.includes('Trang 2'), 'page 2 loaded');
    expect(container.querySelector('[data-testid="open-actions-prev"]')?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="open-actions-next"]')?.disabled).toBe(false);

    // Turn to page 3 (offset 60, deferred): placeholder data is shown -> BOTH Previous and Next MUST be disabled!
    await act(async () => {
      const nextBtn = container.querySelector('[data-testid="open-actions-next"]');
      if (nextBtn) clickNode(nextBtn);
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="open-actions-prev"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="open-actions-next"]')?.disabled).toBe(true);

    // Resolve page 3 -> Previous re-enables.
    await act(async () => {
      resolvePage2?.(makeResponse([makeRow({ id: '00000000-0000-4000-8000-000000000603', title: 'Trang 3' })], { hasMore: false, totalOpen: 90 }));
      await flushAsync();
    });
    await waitUntil(() => container.textContent.includes('Trang 3'), 'page 3 loaded');
    expect(container.querySelector('[data-testid="open-actions-prev"]')?.disabled).toBe(false);
    expect(container.querySelector('[data-testid="open-actions-next"]')?.disabled).toBe(true);
  });

  it('scopes all DOM IDs with useId() across dual mounts and safely renders corrupt dates without crashing', async () => {
    const body = domHarness.installScopedDom();
    const corruptRow1 = makeRow({
      id: '00000000-0000-4000-8000-000000000701',
      meetingId: MEETING_ID_1,
      title: 'Việc ngày lỗi có chữ dự phòng',
      heldAt: 'corrupt-timestamp',
      whenDate: '2026-02-31',
      when: 'cuối tuần sau',
      clean: false,
    });
    const corruptRow2 = makeRow({
      id: '00000000-0000-4000-8000-000000000702',
      meetingId: MEETING_ID_2,
      title: 'Việc ngày lỗi không chữ dự phòng',
      heldAt: '2026-02-30T99:99:99Z',
      whenDate: 'not-a-date',
      when: '',
      clean: false,
    });
    state.openHandler = async () => makeResponse([corruptRow1, corruptRow2]);

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    // Mount two instances simultaneously to verify zero duplicate global DOM IDs.
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <div>
              <MeetingOpenActions slug="acme" />
              <MeetingOpenActions slug="acme" />
            </div>
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(() => container.querySelectorAll('[data-testid="meeting-open-actions"]').length === 2, '2 instances');
    await waitUntil(() => container.querySelectorAll('[data-testid="open-action-card"]').length === 4, '4 cards total');

    // Open Ask panel and inline form in both instances, and switch first instance to meeting grouping.
    const sections = container.querySelectorAll('[data-testid="meeting-open-actions"]');
    await act(async () => {
      for (const sec of sections) {
        const askToggle = sec.querySelector('[data-testid="open-actions-ask-toggle"]');
        if (askToggle) clickNode(askToggle);
        const formToggle = sec.querySelector('[data-testid="open-action-accept-toggle"]');
        if (formToggle) clickNode(formToggle);
      }
      const groupSelect = sections[0]?.querySelector('[data-testid="open-actions-group-select"]');
      if (groupSelect) setSelectValue(groupSelect, 'meeting');
      await flushAsync();
    });

    // Verify all IDs across both mounted instances are globally unique and properly linked.
    const allIds = collectAllIds(container);
    expect(allIds.length).toBeGreaterThan(10);
    expect(new Set(allIds).size).toBe(allIds.length);
    for (const sec of sections) {
      const labelledBy = sec.getAttribute('aria-labelledby');
      expect(labelledBy).toBeTruthy();
      expect(sec.querySelector('h2')?.id).toBe(labelledBy);
      const askToggle = sec.querySelector('[data-testid="open-actions-ask-toggle"]');
      const askPanel = sec.querySelector('[data-testid="open-actions-ask-panel"]');
      expect(askToggle?.getAttribute('aria-controls')).toBe(askPanel?.id);
    }

    // Corrupt dates rendered safely without throwing: fallback text shown for row 1, omitted for row 2, no <time> rendered for corrupt heldAt.
    expect(sections[0]?.querySelectorAll('[data-testid="open-actions-group-date"]')).toHaveLength(0);
    const secondInstanceCards = sections[1]?.querySelectorAll('[data-testid="open-action-card"]') ?? [];
    expect(secondInstanceCards[0]?.querySelector('[data-testid="open-action-due"]')?.textContent).toContain('cuối tuần sau');
    expect(secondInstanceCards[1]?.querySelector('[data-testid="open-action-due"]')).toBeNull();
    expect(secondInstanceCards[0]?.querySelectorAll('time')).toHaveLength(0);
    expect(secondInstanceCards[1]?.querySelectorAll('time')).toHaveLength(0);
  });
});
