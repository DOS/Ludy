// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for MeetingOpenActions UX polish (#9220):
// 0ms optimistic cache removal + exact rollback across openList caches, non-negative count math,
// progressive View Transition helper + reduced-motion/unsupported fallbacks, sanitized unique
// view-transition-name generation, keyboard focus preservation, and disclosure/containment CSS rules.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AskStatus,
  AssigneeAnswer,
  NextMeetingStatus,
  OpenActionItemRow,
  OpenActionItemsInput,
  OpenActionItemsResponse,
  OpenFocusAnswer,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { setOrgModules } from '../src/lib/org-modules.ts';
import { currentToasts, dismissToast } from '../src/lib/toast.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID_1 = '00000000-0000-4000-8000-0000000000c1';
const USER_LAN = '11111111-1111-4111-8111-111111111111';
const USER_NAM = '22222222-2222-4222-8222-222222222222';
const SEAT_LAN = { id: '44444444-4444-4444-8444-444444444401', title: 'Kế toán trưởng' };
const SEAT_NAM = { id: '44444444-4444-4444-8444-444444444402', title: 'Trưởng nhóm Kinh doanh' };

type MockMeter = { aiOn: boolean; state: 'none' | 'ok' | 'warn' | 'stop'; percent: number | null; scope: string | null; resetAt: string };

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  modules: ['kernel', 'crm', 'projects', 'meetings', 'notes'] as string[],
  orgRole: 'member' as 'owner' | 'admin' | 'member' | 'viewer',
  openCalls: [] as OpenActionItemsInput[],
  openHandler: null as null | ((input: OpenActionItemsInput) => Promise<OpenActionItemsResponse>),
  acceptCalls: [] as Array<Record<string, unknown>>,
  acceptHandler: null as null | ((input: Record<string, unknown>) => Promise<{ itemId: string; taskId: string }>),
  dismissCalls: [] as Array<Record<string, unknown>>,
  dismissHandler: null as null | ((input: Record<string, unknown>) => Promise<{ itemId: string; dismissed: true }>),
  askStatus: { enabled: true, reason: null, estimate: { inputTokens: 1000, outputTokens: 200, cost: '0.004' } } as AskStatus,
  aiMeter: { aiOn: true, state: 'ok', percent: 15, scope: null, resetAt: '2026-12-31T00:00:00.000Z' } as MockMeter,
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
            'data-testid': (props['data-testid'] as string | undefined) ?? (onClick ? 'confirm-dialog-confirm' : 'confirm-dialog-cancel'),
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
                  return {
                    root: [],
                    positions: [
                      {
                        ...SEAT_LAN,
                        status: 'active',
                        holder: { type: 'user', userId: USER_LAN, email: 'lan@example.com', displayName: 'Chị Lan', ai: false },
                      },
                      {
                        ...SEAT_NAM,
                        status: 'active',
                        holder: { type: 'user', userId: USER_NAM, email: 'nam@example.com', displayName: 'Anh Nam', ai: false },
                      },
                    ],
                  };
                }
                if (route === 'meetings.assignee.status') return { enabled: false };
                if (route === 'meetings.ask.status') return state.askStatus;
                if (route === 'ai.meter') return state.aiMeter;
                if (route === 'calendar.get' || route === 'meetings.agenda.list') return { events: [] };
                if (route === 'notes.todos.list') return [];
                if (route === 'meetings.next.status') {
                  return {
                    meetingId: MEETING_ID_1,
                    candidates: [],
                    suggestions: [],
                    startMinute: 540,
                    lengthMinutes: 60,
                    title: 'Họp tiếp',
                    agenda: [],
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
            if (route === 'meetings.openFocus.pick') {
              return { by: 'vy', why: null, picks: [], rows: 0, offered: 0, more: false, dropped: 0 } satisfies OpenFocusAnswer;
            }
            if (route === 'meetings.assignee.suggest') {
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
  applyOptimisticOpenActionsToCache,
  findOpenActionsFocusTarget,
  openActionViewTransitionName,
  prefersReducedMotion,
  removeActionItemsFromCache,
  restoreOpenActionCaches,
  runOpenActionsTransition,
  snapshotMatchesLiveCache,
  snapshotOpenActionCaches,
} = await import('../src/components/meeting-open-actions.tsx');

function makeRow(over: Partial<OpenActionItemRow> & { id: string; title: string }): OpenActionItemRow {
  return {
    meetingId: MEETING_ID_1,
    meetingTitle: 'Họp giao ban tuần',
    heldAt: '2026-12-01T02:00:00.000Z',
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
    positions: [SEAT_LAN],
    updatedAt: '2026-12-01T02:00:00.000Z',
    savedTodo: null,
    isRecorder: true,
    ...over,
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

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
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

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter?.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('MeetingOpenActions UX Overhaul M2a (#9220)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.modules = ['kernel', 'crm', 'projects', 'meetings', 'notes'];
    setOrgModules(null);
    for (const item of currentToasts()) dismissToast(item.id);
    state.orgRole = 'member';
    state.openCalls = [];
    state.openHandler = null;
    state.acceptCalls = [];
    state.acceptHandler = null;
    state.dismissCalls = [];
    state.dismissHandler = null;
  });

  afterEach(async () => {
    for (const item of currentToasts()) dismissToast(item.id);
    await domHarness.teardownScopedDom();
  });

  async function mountOpenActionsSession(locale: 'vi' | 'en' = 'vi'): Promise<{
    container: FakeDomNode;
    rerender: () => void;
  }> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const renderTree = () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
            <MeetingOpenActions slug="acme" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    };
    await act(async () => {
      renderTree();
      await flushAsync();
    });
    return { container, rerender: renderTree };
  }

  async function mountOpenActions(locale: 'vi' | 'en' = 'vi'): Promise<FakeDomNode> {
    return (await mountOpenActionsSession(locale)).container;
  }

  it('computes optimistic cache updates cleanly and clamps counts without negative values', () => {
    const id1 = '00000000-0000-4000-8000-000000000001';
    const id2 = '00000000-0000-4000-8000-000000000002';
    const id3 = '00000000-0000-4000-8000-000000000003';
    const rows = [
      makeRow({ id: id1, title: 'Việc 1', overdue: true }),
      makeRow({ id: id2, title: 'Việc 2', overdue: false }),
      makeRow({ id: id3, title: 'Việc 3', overdue: true }),
    ];
    const base = makeResponse(rows, { totalOpen: 5, overdueCount: 2 });

    expect(removeActionItemsFromCache(undefined, [id1])).toBeUndefined();
    expect(removeActionItemsFromCache(base, [])).toBe(base);
    expect(removeActionItemsFromCache(base, ['non-existent'])).toBe(base);

    const afterSingle = removeActionItemsFromCache(base, [id1]);
    expect(afterSingle?.rows.map((r) => r.id)).toEqual([id2, id3]);
    expect(afterSingle?.totalOpen).toBe(4);
    expect(afterSingle?.overdueCount).toBe(1);
    expect(base.rows).toHaveLength(3);

    const afterBulk = removeActionItemsFromCache(base, new Set([id1, id2]));
    expect(afterBulk?.rows.map((r) => r.id)).toEqual([id3]);
    expect(afterBulk?.totalOpen).toBe(3);
    expect(afterBulk?.overdueCount).toBe(1);

    const staleLow = makeResponse(rows, { totalOpen: 1, overdueCount: 0 });
    const clamped = removeActionItemsFromCache(staleLow, [id1, id3]);
    expect(clamped?.totalOpen).toBe(0);
    expect(clamped?.overdueCount).toBe(0);

    // Cross-page & cross-filter count updates decrement page-1 totals even when the removed row lives on page 2,
    // including overdueOnly: true queries for totalOpen (since backend counts use baseFilterSql without overdueOnly)
    // while leaving overdueCount untouched for non-overdue removals and ignoring distinct entity filters.
    const page1Base = makeResponse([makeRow({ id: id1, title: 'Trang 1', overdue: true })], { totalOpen: 31, overdueCount: 2 });
    const page2Row = makeRow({ id: '00000000-0000-4000-8000-000000000099', title: 'Trang 2', overdue: true });
    const nonOverduePage2Row = makeRow({ id: '00000000-0000-4000-8000-000000000098', title: 'Trang 2 thường', overdue: false });

    const page1Updated = removeActionItemsFromCache(page1Base, [page2Row.id], {
      removedRows: [page2Row],
      queryInput: { limit: 30 },
    });
    expect(page1Updated?.rows).toHaveLength(1);
    expect(page1Updated?.totalOpen).toBe(30);
    expect(page1Updated?.overdueCount).toBe(1);

    const overdueFilterUpdated = removeActionItemsFromCache(page1Base, [nonOverduePage2Row.id], {
      removedRows: [nonOverduePage2Row],
      queryInput: { limit: 30, overdueOnly: true },
    });
    expect(overdueFilterUpdated?.rows).toEqual(page1Base.rows);
    expect(overdueFilterUpdated?.totalOpen).toBe(30);
    expect(overdueFilterUpdated?.overdueCount).toBe(2);

    const distinctPartyUntouched = removeActionItemsFromCache(page1Base, [nonOverduePage2Row.id], {
      removedRows: [nonOverduePage2Row],
      queryInput: { limit: 30, partyId: '99999999-9999-4999-8999-999999999999' },
    });
    expect(distinctPartyUntouched).toBe(page1Base);
  });

  it('updates accepted rows in place for all/mine scopes and removes them only from unassigned/reassigned/non-overdue scopes (#9220, #9290)', () => {
    const id1 = '00000000-0000-4000-8000-0000000000a1';
    const id2 = '00000000-0000-4000-8000-0000000000a2';
    const idUnassigned = '00000000-0000-4000-8000-0000000000a3';

    const row1 = makeRow({ id: id1, title: 'Việc 1 quá hạn', overdue: true });
    const row2 = makeRow({ id: id2, title: 'Việc 2 bình thường', overdue: false });
    const rowUnassigned = makeRow({
      id: idUnassigned,
      title: 'Việc chưa có người',
      who: 'Chưa rõ',
      whoUserId: null,
      overdue: true,
      clean: false,
      positions: [],
    });

    const allBase = makeResponse([row1, row2, rowUnassigned], { totalOpen: 5, overdueCount: 2 });
    const unassignedBase = makeResponse([rowUnassigned], { totalOpen: 2, overdueCount: 1 });
    const mineBase = makeResponse([row1, row2], { totalOpen: 2, overdueCount: 1 });

    // 1. Accepting row1 in `all` keeps row visible with assigned=true, taskStatus='todo', strips positions/savedTodo, and preserves counts.
    const acceptSameDue = new Map([
      [
        id1,
        {
          row: row1,
          due: row1.whenDate,
          assigneeSeat: SEAT_LAN.title,
          whoUserId: USER_LAN,
          overdue: true,
          reassignedToOtherUser: false,
        },
      ],
    ]);
    const allAccepted = applyOptimisticOpenActionsToCache(allBase, {
      acceptById: acceptSameDue,
      queryInput: { limit: 30 },
    });
    expect(allAccepted?.rows.map((r) => r.id)).toEqual([id1, id2, idUnassigned]);
    expect(allAccepted?.rows[0]).toMatchObject({
      id: id1,
      assigned: true,
      taskStatus: 'todo',
      clean: false,
      assigneeSeat: SEAT_LAN.title,
      whoUserId: USER_LAN,
      overdue: true,
    });
    expect('positions' in (allAccepted?.rows[0] ?? {})).toBe(false);
    expect('savedTodo' in (allAccepted?.rows[0] ?? {})).toBe(false);
    expect(allAccepted?.totalOpen).toBe(5);
    expect(allAccepted?.overdueCount).toBe(2);

    // 2. Accepting rowUnassigned removes it from `unassigned` and decrements totalOpen/overdueCount, while keeping it in `all`.
    const acceptUnassigned = new Map([
      [
        idUnassigned,
        {
          row: rowUnassigned,
          due: rowUnassigned.whenDate,
          assigneeSeat: SEAT_NAM.title,
          whoUserId: USER_NAM,
          overdue: true,
          reassignedToOtherUser: false,
        },
      ],
    ]);
    const unassignedAfter = applyOptimisticOpenActionsToCache(unassignedBase, {
      acceptById: acceptUnassigned,
      queryInput: { ownerScope: 'unassigned', limit: 30 },
    });
    expect(unassignedAfter?.rows).toEqual([]);
    expect(unassignedAfter?.totalOpen).toBe(1);
    expect(unassignedAfter?.overdueCount).toBe(0);

    // Cross-page unassigned cache (where row1 has whoUserId != null, and rowUnassigned has whoUserId == null) only decrements for rowUnassigned.
    const unassignedCrossPage = applyOptimisticOpenActionsToCache(
      makeResponse([], { totalOpen: 3, overdueCount: 2 }),
      {
        acceptById: new Map([...acceptSameDue, ...acceptUnassigned]),
        queryInput: { ownerScope: 'unassigned', limit: 30, offset: 30 },
      },
    );
    expect(unassignedCrossPage?.totalOpen).toBe(2);
    expect(unassignedCrossPage?.overdueCount).toBe(1);

    // 3. `mine` keeps rows when seat belongs to same user, and removes + decrements when reassigned to another user.
    const mineSameUser = applyOptimisticOpenActionsToCache(mineBase, {
      acceptById: acceptSameDue,
      queryInput: { ownerScope: 'mine', limit: 30 },
    });
    expect(mineSameUser?.rows.map((r) => r.id)).toEqual([id1, id2]);
    expect(mineSameUser?.rows[0]?.assigned).toBe(true);
    expect(mineSameUser?.rows[0]?.taskStatus).toBe('todo');
    expect(mineSameUser?.totalOpen).toBe(2);
    expect(mineSameUser?.overdueCount).toBe(1);

    const mineReassigned = applyOptimisticOpenActionsToCache(mineBase, {
      acceptById: new Map([
        [
          id1,
          {
            row: row1,
            due: row1.whenDate,
            assigneeSeat: SEAT_NAM.title,
            whoUserId: USER_NAM,
            overdue: true,
            reassignedToOtherUser: true,
          },
        ],
      ]),
      queryInput: { ownerScope: 'mine', limit: 30 },
    });
    expect(mineReassigned?.rows.map((r) => r.id)).toEqual([id2]);
    expect(mineReassigned?.totalOpen).toBe(1);
    expect(mineReassigned?.overdueCount).toBe(0);

    // 4. Clearing overdue due date via form removes row from overdueOnly view and decrements overdueCount without changing totalOpen.
    const overdueOnlyBase = makeResponse([row1], { totalOpen: 5, overdueCount: 2 });
    const overdueCleared = applyOptimisticOpenActionsToCache(overdueOnlyBase, {
      acceptById: new Map([
        [
          id1,
          {
            row: row1,
            due: null,
            assigneeSeat: SEAT_LAN.title,
            whoUserId: USER_LAN,
            overdue: false,
            reassignedToOtherUser: false,
          },
        ],
      ]),
      queryInput: { overdueOnly: true, limit: 30 },
    });
    expect(overdueCleared?.rows).toEqual([]);
    expect(overdueCleared?.totalOpen).toBe(5);
    expect(overdueCleared?.overdueCount).toBe(1);
  });

  it('snapshots and rolls back matching openList caches while ignoring unrelated query keys', () => {
    const id1 = '00000000-0000-4000-8000-000000000011';
    const id2 = '00000000-0000-4000-8000-000000000012';
    const mainKey = ['meetings', 'actionItems', 'openList', { limit: 30 }] as const;
    const filteredKey = ['meetings', 'actionItems', 'openList', { ownerScope: 'mine', limit: 30 }] as const;
    const otherKey = ['meetings', 'list'] as const;

    const mainResp = makeResponse([
      makeRow({ id: id1, title: 'Việc A', overdue: true }),
      makeRow({ id: id2, title: 'Việc B', overdue: false }),
    ]);
    const filteredResp = makeResponse([makeRow({ id: id1, title: 'Việc A', overdue: true })]);
    const otherResp = { rows: [{ id: 'm1' }] };

    state.queryClient.setQueryData(mainKey, mainResp);
    state.queryClient.setQueryData(filteredKey, filteredResp);
    state.queryClient.setQueryData(otherKey, otherResp);

    const snapshot = snapshotOpenActionCaches(state.queryClient);
    expect(snapshot).toHaveLength(2);

    state.queryClient.setQueriesData<OpenActionItemsResponse>(
      { queryKey: ['meetings', 'actionItems', 'openList'] },
      (old) => removeActionItemsFromCache(old, [id1]),
    );
    expect(state.queryClient.getQueryData<OpenActionItemsResponse>(mainKey)?.rows.map((r) => r.id)).toEqual([id2]);
    expect(state.queryClient.getQueryData<OpenActionItemsResponse>(filteredKey)?.rows).toEqual([]);
    expect(state.queryClient.getQueryData(otherKey)).toEqual(otherResp);

    // Partial keepRemovedIds retains confirmed item id2 while restoring failed id1.
    restoreOpenActionCaches(snapshot, new Set([id2]), state.queryClient);
    expect(state.queryClient.getQueryData<OpenActionItemsResponse>(mainKey)?.rows.map((r) => r.id)).toEqual([id1]);
    expect(state.queryClient.getQueryData<OpenActionItemsResponse>(mainKey)?.totalOpen).toBe(1);

    // Full rollback restores original snapshot verbatim.
    restoreOpenActionCaches(snapshot, undefined, state.queryClient);
    expect(state.queryClient.getQueryData<OpenActionItemsResponse>(mainKey)).toEqual(mainResp);
    expect(state.queryClient.getQueryData<OpenActionItemsResponse>(filteredKey)).toEqual(filteredResp);
    expect(state.queryClient.getQueryData(otherKey)).toEqual(otherResp);

    // GC of an inactive query (filteredKey removed without replacement) must keep the wave alive
    // while active mainKey stays intact and restoreOpenActionCaches avoids resurrecting the GC'd query.
    const gcSnapshot = snapshotOpenActionCaches(state.queryClient);
    state.queryClient.removeQueries({ queryKey: filteredKey, exact: true });
    expect(snapshotMatchesLiveCache(gcSnapshot, state.queryClient)).toBe(true);
    state.queryClient.setQueryData(mainKey, removeActionItemsFromCache(mainResp, [id1]));
    restoreOpenActionCaches(gcSnapshot, undefined, state.queryClient);
    expect(state.queryClient.getQueryData<OpenActionItemsResponse>(mainKey)).toEqual(mainResp);
    expect(state.queryClient.getQueryData(filteredKey)).toBeUndefined();
    state.queryClient.setQueryData(filteredKey, filteredResp);

    // Partial replacement guard: if even one captured query instance (mainKey) is replaced while filteredKey remains,
    // snapshotMatchesLiveCache must return false rather than returning true on the remaining key.
    const replaceSnapshot = snapshotOpenActionCaches(state.queryClient);
    expect(snapshotMatchesLiveCache(replaceSnapshot, state.queryClient)).toBe(true);
    state.queryClient.removeQueries({ queryKey: mainKey, exact: true });
    state.queryClient.setQueryData(mainKey, makeResponse([makeRow({ id: '00000000-0000-4000-8000-0000000000aa', title: 'Replaced' })]));
    expect(snapshotMatchesLiveCache(replaceSnapshot, state.queryClient)).toBe(false);

    // Cross-org cache clear guard: if queryClient.clear() runs (enterOrg) and another org writes
    // the exact same openList key, restoring org A's snapshot skips the replaced Query instance.
    state.queryClient.clear();
    const orgBResp = makeResponse([makeRow({ id: '00000000-0000-4000-8000-0000000000bb', title: 'Org B item' })]);
    state.queryClient.setQueryData(mainKey, orgBResp);
    expect(snapshotMatchesLiveCache(replaceSnapshot, state.queryClient)).toBe(false);
    restoreOpenActionCaches(replaceSnapshot, undefined, state.queryClient);
    expect(state.queryClient.getQueryData<OpenActionItemsResponse>(mainKey)).toEqual(orgBResp);
  });

  it('generates valid, sanitized, collision-free CSS view-transition-names per row', () => {
    const uuidName = openActionViewTransitionName('00000000-0000-4000-8000-000000000101');
    expect(uuidName).toBe('open-action-00000000-0000-4000-8000-000000000101');
    expect(uuidName).toMatch(/^open-action-[a-zA-Z0-9_-]+$/);

    const colonName = openActionViewTransitionName('123:foo/bar baz!');
    const slashName = openActionViewTransitionName('123/foo:bar baz!');
    const emptyName = openActionViewTransitionName('');
    const reservedNone = openActionViewTransitionName('none');

    for (const name of [colonName, slashName, emptyName, reservedNone]) {
      expect(name).toMatch(/^open-action-[a-zA-Z0-9_-]+$/);
      expect(name).not.toBe('none');
      expect(name).not.toBe('auto');
    }
    expect(colonName).not.toBe(slashName);
  });

  it('handles startViewTransition progressively with reduced-motion and unsupported-browser fallbacks', async () => {
    const body = domHarness.installScopedDom();
    expect(body).toBeDefined();

    const win = globalThis.window as unknown as {
      matchMedia?: ((query: string) => { matches: boolean }) | undefined;
    };
    const hadMatchMedia = 'matchMedia' in win;
    const prevMatchMedia = win.matchMedia;
    try {
      // 1. Unsupported browser (no document.startViewTransition): runs update synchronously.
      let runs = 0;
      runOpenActionsTransition(() => {
        runs += 1;
      });
      expect(runs).toBe(1);

      // 2. Supported browser with reduced-motion off: calls startViewTransition and swallows ready rejection.
      const doc = globalThis.document as unknown as {
        startViewTransition?: ((cb: () => void) => { ready: Promise<void> }) | undefined;
      };
      const transitionsStarted: number[] = [];
      let rejectedReadyHandled = false;
      doc.startViewTransition = (cb) => {
        transitionsStarted.push(1);
        cb();
        const ready = Promise.reject(new Error('aborted'));
        ready.catch(() => {
          rejectedReadyHandled = true;
        });
        return { ready };
      };
      win.matchMedia = () => ({ matches: false });
      expect(prefersReducedMotion()).toBe(false);

      runOpenActionsTransition(() => {
        runs += 1;
      });
      await flushAsync();
      expect(transitionsStarted).toHaveLength(1);
      expect(runs).toBe(2);
      expect(rejectedReadyHandled).toBe(true);

      // 3. Reduced motion active: skips startViewTransition and runs update directly.
      win.matchMedia = (q) => ({ matches: q === '(prefers-reduced-motion: reduce)' });
      expect(prefersReducedMotion()).toBe(true);
      runOpenActionsTransition(() => {
        runs += 1;
      });
      expect(transitionsStarted).toHaveLength(1);
      expect(runs).toBe(3);

      // 4. Throwing startViewTransition before invoking callback falls back cleanly.
      win.matchMedia = () => ({ matches: false });
      doc.startViewTransition = () => {
        throw new Error('transition failed');
      };
      runOpenActionsTransition(() => {
        runs += 1;
      });
      expect(runs).toBe(4);
    } finally {
      if (hadMatchMedia) win.matchMedia = prevMatchMedia;
      else delete win.matchMedia;
    }
  });

  it('updates openList status optimistically in 0ms on single quick-accept and inline form accept in all view, prevents flicker, and rolls back cleanly with toast on error', async () => {
    const idQuick = '00000000-0000-4000-8000-000000000b01';
    const idForm = '00000000-0000-4000-8000-000000000b02';
    const rowQuick = makeRow({ id: idQuick, title: 'Việc tạo nhanh quá hạn', overdue: true });
    const rowForm = makeRow({ id: idForm, title: 'Việc sửa qua form', clean: false, positions: [SEAT_LAN, SEAT_NAM] });
    const initial = makeResponse([rowQuick, rowForm], { totalOpen: 2, overdueCount: 1 });

    const quickGate: { reject: null | ((err: Error) => void) } = { reject: null };
    state.openHandler = async () => initial;
    state.acceptHandler = () =>
      new Promise((_resolve, reject) => {
        quickGate.reject = reject;
      });

    // Seed an extra matching query (mirroring meetings.tsx tab badge cache) AND a cached unassigned view.
    const tabBadgeKey = ['meetings', 'actionItems', 'openList', { limit: 30, pageMirror: true }];
    state.queryClient.setQueryData(tabBadgeKey, initial);

    const container = await mountOpenActions('vi');
    await waitUntil(
      () =>
        container.querySelectorAll('[data-testid="open-action-card"]').length === 2 &&
        container.querySelector('[data-testid="open-action-quick-accept"]') !== null,
      '2 initial cards',
    );

    // Verify per-row CSS class & viewTransitionName style.
    const cards = container.querySelectorAll('[data-testid="open-action-card"]');
    expect(cards[0]?.className).toContain('meeting-open-action-row');
    expect((cards[0]?.style as Record<string, unknown> | undefined)?.viewTransitionName).toBe(`open-action-${idQuick}`);
    expect((cards[1]?.style as Record<string, unknown> | undefined)?.viewTransitionName).toBe(`open-action-${idForm}`);

    // Focus quick-accept on row 1, then click it -> 0ms status update (row stays visible in `all` with todo badge, counts stay 2/1, focus moves to surviving control on card 1).
    const quickBtn = cards[0]?.querySelector('[data-testid="open-action-quick-accept"]');
    expect(quickBtn).not.toBeNull();
    quickBtn?.focus();
    await act(async () => {
      if (quickBtn) clickNode(quickBtn);
      await flushAsync();
    });

    const cardsAfterQuick = container.querySelectorAll('[data-testid="open-action-card"]');
    expect(cardsAfterQuick).toHaveLength(2);
    expect(cardsAfterQuick[0]?.querySelector('[data-testid="open-action-task-status"]')?.textContent).toBe(
      catalog('vi').meetings.series.status.todo,
    );
    expect(cardsAfterQuick[0]?.querySelector('[data-testid="open-action-unassigned"]')).toBeNull();
    expect(cardsAfterQuick[0]?.querySelector('[data-testid="open-action-accept-controls"]')).toBeNull();
    expect(container.querySelector('[data-testid="open-actions-total-badge"]')?.textContent).toContain('2');
    expect(container.querySelector('[data-testid="open-actions-overdue-summary"]')?.textContent).toContain('1');
    expect(state.queryClient.getQueryData<OpenActionItemsResponse>(tabBadgeKey)?.totalOpen).toBe(2);
    expect(state.queryClient.getQueryData<OpenActionItemsResponse>(tabBadgeKey)?.overdueCount).toBe(1);
    expect(state.queryClient.getQueryData<OpenActionItemsResponse>(tabBadgeKey)?.rows[0]).toMatchObject({
      id: idQuick,
      assigned: true,
      taskStatus: 'todo',
    });
    // Focus shifted to surviving control inside card 1 (meeting link), not lost to body.
    const activeEl = (globalThis.document as unknown as { activeElement: FakeDomNode | null }).activeElement;
    expect(activeEl).not.toBeNull();
    expect(cardsAfterQuick[0]?.contains(activeEl)).toBe(true);

    // Reject RPC -> exact rollback to unassigned + error toast + inline error.
    await act(async () => {
      quickGate.reject?.(new Error('SERVER_DOWN'));
      await flushAsync();
    });

    const cardsAfterRollback = container.querySelectorAll('[data-testid="open-action-card"]');
    expect(cardsAfterRollback).toHaveLength(2);
    expect(cardsAfterRollback[0]?.querySelector('[data-testid="open-action-unassigned"]')).not.toBeNull();
    expect(cardsAfterRollback[0]?.querySelector('[data-testid="open-action-quick-accept"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="open-actions-total-badge"]')?.textContent).toContain('2');
    expect(container.querySelector('[data-testid="open-actions-overdue-summary"]')?.textContent).toContain('1');
    expect(state.queryClient.getQueryData<OpenActionItemsResponse>(tabBadgeKey)?.rows[0]?.assigned).toBe(false);
    expect(container.querySelector('[data-testid="open-action-accept-error"]')?.textContent).toContain('SERVER_DOWN');
    expect(currentToasts().at(-1)).toMatchObject({ tone: 'error', message: 'SERVER_DOWN' });

    // Inline form 0ms optimistic status update + rollback + draft preservation on error.
    for (const t of currentToasts()) dismissToast(t.id);
    const formGate: { reject: null | ((err: Error) => void) } = { reject: null };
    state.acceptHandler = () =>
      new Promise((_resolve, reject) => {
        formGate.reject = reject;
      });
    const formCard = container.querySelectorAll('[data-testid="open-action-card"]')[1];
    const toggleBtn = formCard?.querySelector('[data-testid="open-action-accept-toggle"]');
    await act(async () => {
      if (toggleBtn) clickNode(toggleBtn);
      await flushAsync();
    });
    const formCardById = () => container.querySelector(`[data-open-action-id="${idForm}"]`);
    const titleInput = formCardById()?.querySelector('[data-testid="open-action-accept-title"]');
    expect(titleInput).not.toBeNull();
    await act(async () => {
      if (titleInput) setInputValue(titleInput, 'Tiêu đề đã chỉnh tay');
      const seatSelect = formCardById()?.querySelector('[data-testid="open-action-accept-seat"]');
      if (seatSelect) {
        for (const opt of seatSelect.querySelectorAll('option')) {
          opt.selected = opt.value === SEAT_NAM.id;
        }
        seatSelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      }
      await flushAsync();
    });
    const formEl = formCardById()?.querySelector('[data-testid="open-action-accept-form"]');
    await act(async () => {
      formEl?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });

    // 0ms status updated in `all` while form RPC is in flight (row stays visible with todo badge & new assignee, form closes).
    const cardsDuringFormFlight = container.querySelectorAll('[data-testid="open-action-card"]');
    expect(cardsDuringFormFlight).toHaveLength(2);
    expect(cardsDuringFormFlight[1]?.querySelector('[data-testid="open-action-task-status"]')?.textContent).toBe(
      catalog('vi').meetings.series.status.todo,
    );
    expect(cardsDuringFormFlight[1]?.querySelector('[data-testid="open-action-owner"]')?.textContent).toBe('Anh Nam');
    expect(formCardById()?.querySelector('[data-testid="open-action-accept-form"]')).toBeNull();
    expect(container.querySelector('[data-testid="open-actions-total-badge"]')?.textContent).toContain('2');

    // Reject -> rolled back to unassigned, form reopened with inline error, toast surfaced, and user's edited title preserved.
    await act(async () => {
      formGate.reject?.(new Error('ACCEPT_FAILED'));
      await flushAsync();
    });

    expect(container.querySelectorAll('[data-testid="open-action-card"]')).toHaveLength(2);
    expect(formCardById()?.querySelector('[data-testid="open-action-accept-form"]')).not.toBeNull();
    expect(formCardById()?.querySelector('[data-testid="open-action-accept-title"]')?.value).toBe('Tiêu đề đã chỉnh tay');
    const secondCard = container.querySelectorAll('[data-testid="open-action-card"]')[1];
    expect(secondCard?.querySelector('[data-testid="open-action-accept-error"]')?.textContent).toContain('ACCEPT_FAILED');
    expect(currentToasts().at(-1)).toMatchObject({ tone: 'error', message: 'ACCEPT_FAILED' });

    // On success, even if post-accept refetch fails, the accepted row stays visible in `all` with todo badge (zero missing row).
    state.acceptHandler = async () => ({ itemId: idQuick, taskId: 'task-quick-ok' });
    state.openHandler = async () => {
      throw new Error('REFETCH_FAILED');
    };
    const quickBtnRetry = container.querySelectorAll('[data-testid="open-action-card"]')[0]?.querySelector('[data-testid="open-action-quick-accept"]');
    await act(async () => {
      if (quickBtnRetry) clickNode(quickBtnRetry);
      await flushAsync();
    });
    const afterSuccessRefetchFail = container.querySelectorAll('[data-testid="open-action-card"]');
    expect(afterSuccessRefetchFail).toHaveLength(2);
    expect(afterSuccessRefetchFail[0]?.querySelector('[data-testid="open-action-task-status"]')?.textContent).toBe(
      catalog('vi').meetings.series.status.todo,
    );
  });

  it('preserves all rolled-back rows when overlapping concurrent optimistic accepts fail sequentially in all view', async () => {
    const idA = '00000000-0000-4000-8000-000000000b11';
    const idB = '00000000-0000-4000-8000-000000000b12';
    const idC = '00000000-0000-4000-8000-000000000b13';
    const initial = makeResponse(
      [
        makeRow({ id: idA, title: 'Việc đồng thời A', overdue: true }),
        makeRow({ id: idB, title: 'Việc đồng thời B', overdue: false }),
        makeRow({ id: idC, title: 'Việc giữ lại C', overdue: false }),
      ],
      { totalOpen: 3, overdueCount: 1 },
    );

    const gates = new Map<string, { reject: (err: Error) => void }>();
    let rejectNextRefetch = false;
    state.openHandler = async () => {
      if (rejectNextRefetch) throw new Error('OFFLINE');
      return initial;
    };
    state.acceptHandler = (payload) =>
      new Promise((_resolve, reject) => {
        gates.set(String(payload.itemId), { reject });
      });

    const container = await mountOpenActions('vi');
    await waitUntil(() => container.querySelectorAll('[data-testid="open-action-quick-accept"]').length === 3, '3 initial cards');

    const btnA = container.querySelectorAll('[data-testid="open-action-card"]')[0]?.querySelector('[data-testid="open-action-quick-accept"]');
    const btnB = container.querySelectorAll('[data-testid="open-action-card"]')[1]?.querySelector('[data-testid="open-action-quick-accept"]');
    expect(btnA).not.toBeNull();
    expect(btnB).not.toBeNull();

    // Launch A and B concurrently before either settles -> A & B show todo badge while C remains unassigned (all 3 rows stay in DOM).
    await act(async () => {
      if (btnA) clickNode(btnA);
      await flushAsync();
    });
    await act(async () => {
      if (btnB) clickNode(btnB);
      await flushAsync();
    });
    expect(container.querySelectorAll('[data-testid="open-action-card"]')).toHaveLength(3);
    expect(container.querySelectorAll('[data-testid="open-action-task-status"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-testid="open-action-unassigned"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="open-actions-total-badge"]')?.textContent).toContain('3');

    // Keep refetch failing so cache state proves rollback accuracy without relying on server refetch.
    rejectNextRefetch = true;

    // A fails first -> A restores to unassigned while B stays accepted; C stays unassigned.
    await act(async () => {
      gates.get(idA)?.reject(new Error('FAIL_A'));
      await flushAsync();
    });
    const cardsAfterA = container.querySelectorAll('[data-testid="open-action-card"]');
    expect(cardsAfterA[0]?.querySelector('[data-testid="open-action-unassigned"]')).not.toBeNull();
    expect(cardsAfterA[1]?.querySelector('[data-testid="open-action-task-status"]')).not.toBeNull();
    expect(cardsAfterA[2]?.querySelector('[data-testid="open-action-unassigned"]')).not.toBeNull();

    // B fails second -> B restores to unassigned WITHOUT wiping out previously restored A!
    await act(async () => {
      gates.get(idB)?.reject(new Error('FAIL_B'));
      await flushAsync();
    });
    expect(container.querySelectorAll('[data-testid="open-action-unassigned"]')).toHaveLength(3);
    expect(container.querySelectorAll('[data-testid="open-action-task-status"]')).toHaveLength(0);
    expect(container.querySelector('[data-testid="open-actions-total-badge"]')?.textContent).toContain('3');
    expect(container.querySelector('[data-testid="open-actions-overdue-summary"]')?.textContent).toContain('1');
  });

  it('coordinates optimistic waves across component unmount and remount on the same QueryClient', async () => {
    const idA = '00000000-0000-4000-8000-000000000b41';
    const idB = '00000000-0000-4000-8000-000000000b42';
    const idC = '00000000-0000-4000-8000-000000000b43';
    const initial = makeResponse(
      [
        makeRow({ id: idA, title: 'Việc mount 1', overdue: true }),
        makeRow({ id: idB, title: 'Việc mount 2', overdue: false }),
        makeRow({ id: idC, title: 'Việc giữ lại', overdue: false }),
      ],
      { totalOpen: 3, overdueCount: 1 },
    );

    const gates = new Map<string, { reject: (err: Error) => void }>();
    let rejectNextRefetch = false;
    state.openHandler = async () => {
      if (rejectNextRefetch) throw new Error('OFFLINE');
      return initial;
    };
    state.acceptHandler = (payload) =>
      new Promise((_resolve, reject) => {
        gates.set(String(payload.itemId), { reject });
      });

    // Mount #1: accept A (0ms status update), then unmount while A is still in flight.
    const mount1 = await mountOpenActions('vi');
    await waitUntil(() => mount1.querySelectorAll('[data-testid="open-action-quick-accept"]').length === 3, 'mount1 initial');
    const btnA = mount1.querySelector(`[data-open-action-id="${idA}"]`)?.querySelector('[data-testid="open-action-quick-accept"]');
    expect(btnA).not.toBeNull();
    await act(async () => {
      if (btnA) clickNode(btnA);
      await flushAsync();
    });
    expect(mount1.querySelectorAll('[data-testid="open-action-task-status"]')).toHaveLength(1);
    expect(mount1.querySelectorAll('[data-testid="open-action-unassigned"]')).toHaveLength(2);

    await domHarness.teardownScopedDom();

    // Mount #2 (same org, same QueryClient without clear): reads cached [A(accepted), B, C], accepts B before A settles.
    const mount2 = await mountOpenActions('vi');
    await waitUntil(() => mount2.querySelectorAll('[data-testid="open-action-quick-accept"]').length === 2, 'mount2 cached');
    const btnB = mount2.querySelector(`[data-open-action-id="${idB}"]`)?.querySelector('[data-testid="open-action-quick-accept"]');
    expect(btnB).not.toBeNull();
    await act(async () => {
      if (btnB) clickNode(btnB);
      await flushAsync();
    });
    expect(mount2.querySelectorAll('[data-testid="open-action-card"]')).toHaveLength(3);
    expect(mount2.querySelectorAll('[data-testid="open-action-task-status"]')).toHaveLength(2);
    expect(mount2.querySelector('[data-testid="open-actions-total-badge"]')?.textContent).toContain('3');

    // Keep refetch failing so only wave coordination restores rows cleanly.
    rejectNextRefetch = true;

    // A fails on unmounted Mount #1 -> A restores to unassigned while B (still in flight on Mount #2) stays accepted.
    await act(async () => {
      gates.get(idA)?.reject(new Error('FAIL_MOUNT1_A'));
      await flushAsync();
    });
    expect(mount2.querySelector(`[data-open-action-id="${idA}"]`)?.querySelector('[data-testid="open-action-unassigned"]')).not.toBeNull();
    expect(mount2.querySelector(`[data-open-action-id="${idB}"]`)?.querySelector('[data-testid="open-action-task-status"]')).not.toBeNull();

    // B fails on Mount #2 -> B restores to unassigned WITHOUT wiping out A restored from Mount #1!
    await act(async () => {
      gates.get(idB)?.reject(new Error('FAIL_MOUNT2_B'));
      await flushAsync();
    });
    expect(mount2.querySelectorAll('[data-testid="open-action-unassigned"]')).toHaveLength(3);
    expect(mount2.querySelectorAll('[data-testid="open-action-task-status"]')).toHaveLength(0);
    expect(mount2.querySelector('[data-testid="open-actions-total-badge"]')?.textContent).toContain('3');
    expect(mount2.querySelector('[data-testid="open-actions-overdue-summary"]')?.textContent).toContain('1');
  });

  it('ignores stale rollback and error toast when org context changes before mutation settles', async () => {
    const idOrgA = '00000000-0000-4000-8000-000000000b21';
    const idOrgB = '00000000-0000-4000-8000-000000000b22';
    const orgAKey = ['meetings', 'actionItems', 'openList', { limit: 30 }] as const;
    const orgAResp = makeResponse([makeRow({ id: idOrgA, title: 'Việc tổ chức A' })]);
    const orgBResp = makeResponse([makeRow({ id: idOrgB, title: 'Việc tổ chức B' })]);

    const gateA: { reject: null | ((err: Error) => void) } = { reject: null };
    state.openHandler = async () => orgAResp;
    state.acceptHandler = () =>
      new Promise((_resolve, reject) => {
        gateA.reject = reject;
      });

    const container = await mountOpenActions('vi');
    await waitUntil(() => container.querySelector('[data-testid="open-action-quick-accept"]') !== null, 'org A card');

    const quickBtn = container.querySelector('[data-testid="open-action-quick-accept"]');
    expect(quickBtn).not.toBeNull();
    await act(async () => {
      if (quickBtn) clickNode(quickBtn);
      await flushAsync();
    });
    expect(container.querySelectorAll('[data-testid="open-action-task-status"]')).toHaveLength(1);

    // Simulate enterOrg('org-b'): unmount/clear cache and seed Org B's openList under the same query key.
    await domHarness.teardownScopedDom();
    state.queryClient.clear();
    state.queryClient.setQueryData(orgAKey, orgBResp);

    await act(async () => {
      gateA.reject?.(new Error('ORG_A_FAIL'));
      await flushAsync();
    });

    // Org B's cache must stay untouched and no Org A error toast should surface.
    expect(state.queryClient.getQueryData<OpenActionItemsResponse>(orgAKey)).toEqual(orgBResp);
    expect(currentToasts()).toHaveLength(0);

    // Same-slug cache wipe while mounted (without changing slug): stale wave must NOT pollute a new wave on the replaced cache.
    const oldId = '00000000-0000-4000-8000-000000000b23';
    const freshId = '00000000-0000-4000-8000-000000000b24';
    const oldResp = makeResponse([makeRow({ id: oldId, title: 'Phiên cũ' })]);
    const freshResp = makeResponse([makeRow({ id: freshId, title: 'Phiên mới' })]);
    const gates = new Map<string, { reject: (err: Error) => void }>();
    let useFresh = false;
    state.queryClient.clear();
    state.openHandler = async () => (useFresh ? freshResp : oldResp);
    state.acceptHandler = (payload) =>
      new Promise((_resolve, reject) => {
        gates.set(String(payload.itemId), { reject });
      });

    const liveSession = await mountOpenActionsSession('vi');
    const liveContainer = liveSession.container;
    await waitUntil(() => liveContainer.querySelector('[data-testid="open-action-quick-accept"]') !== null, 'old cache card');
    const oldBtn = liveContainer.querySelector('[data-testid="open-action-quick-accept"]');
    expect(oldBtn).not.toBeNull();
    await act(async () => {
      if (oldBtn) clickNode(oldBtn);
      await flushAsync();
    });

    // Clear query cache under the same mounted component, re-render to mount fresh queries, and start a fresh mutation.
    useFresh = true;
    state.queryClient.clear();
    await act(async () => {
      liveSession.rerender();
      await flushAsync();
    });
    await waitUntil(
      () => {
        const freshCard = liveContainer.querySelector(`[data-open-action-id="${freshId}"]`);
        return Boolean(freshCard?.querySelector('[data-testid="open-action-quick-accept"]'));
      },
      'fresh cache card',
    );
    const freshBtn = liveContainer.querySelector(`[data-open-action-id="${freshId}"]`)?.querySelector('[data-testid="open-action-quick-accept"]');
    expect(freshBtn).not.toBeNull();
    await act(async () => {
      if (freshBtn) clickNode(freshBtn);
      await flushAsync();
    });
    expect(liveContainer.querySelectorAll('[data-testid="open-action-task-status"]')).toHaveLength(1);

    // Stale failure from old wave must be ignored; fresh wave still rolls back cleanly on its own error.
    await act(async () => {
      gates.get(oldId)?.reject(new Error('OLD_WAVE_FAIL'));
      await flushAsync();
    });
    expect(liveContainer.querySelectorAll('[data-testid="open-action-task-status"]')).toHaveLength(1);
    expect(currentToasts()).toHaveLength(0);

    await act(async () => {
      gates.get(freshId)?.reject(new Error('FRESH_WAVE_FAIL'));
      await flushAsync();
    });
    expect(liveContainer.querySelectorAll('[data-testid="open-action-unassigned"]')).toHaveLength(1);
    expect(currentToasts().at(-1)).toMatchObject({ tone: 'error', message: 'FRESH_WAVE_FAIL' });

    // Deferred startViewTransition callback guard: if enterOrg() clears & seeds Org B before
    // the browser invokes document.startViewTransition's callback, the deferred write aborts cleanly.
    await domHarness.teardownScopedDom();
    state.queryClient.clear();
    for (const item of currentToasts()) dismissToast(item.id);
    const idDeferredA = '00000000-0000-4000-8000-000000000b25';
    const deferredOrgAResp = makeResponse([makeRow({ id: idDeferredA, title: 'Việc Org A', overdue: true })], {
      totalOpen: 1,
      overdueCount: 1,
    });
    const deferredOrgBResp = makeResponse(
      [makeRow({ id: '00000000-0000-4000-8000-000000000b26', title: 'Việc Org B', overdue: false })],
      { totalOpen: 4, overdueCount: 1 },
    );
    state.openHandler = async () => deferredOrgAResp;
    state.acceptHandler = () => new Promise(() => undefined);

    const deferredContainer = await mountOpenActions('vi');
    await waitUntil(() => deferredContainer.querySelector('[data-testid="open-action-quick-accept"]') !== null, 'deferred org A');

    const doc = globalThis.document as unknown as {
      startViewTransition?: ((cb: () => void) => { ready: Promise<void> }) | undefined;
    };
    const hadStart = 'startViewTransition' in doc;
    const prevStart = doc.startViewTransition;
    const transitionGate: { cb: null | (() => void) } = { cb: null };
    try {
      doc.startViewTransition = (cb) => {
        transitionGate.cb = cb;
        return { ready: Promise.resolve() };
      };
      const deferredBtn = deferredContainer.querySelector('[data-testid="open-action-quick-accept"]');
      expect(deferredBtn).not.toBeNull();
      await act(async () => {
        if (deferredBtn) clickNode(deferredBtn);
        await flushAsync();
      });
      expect(transitionGate.cb).not.toBeNull();

      // Switch org cache before browser executes the async startViewTransition callback.
      state.queryClient.clear();
      state.queryClient.setQueryData(orgAKey, deferredOrgBResp);

      await act(async () => {
        transitionGate.cb?.();
        await flushAsync();
      });
      expect(state.queryClient.getQueryData<OpenActionItemsResponse>(orgAKey)).toEqual(deferredOrgBResp);
    } finally {
      if (hadStart) doc.startViewTransition = prevStart;
      else delete doc.startViewTransition;
    }
  });

  it('restores failed rows cleanly when document.startViewTransition executes rollback asynchronously after onSettled', async () => {
    const idAsync = '00000000-0000-4000-8000-000000000b27';
    const initial = makeResponse([makeRow({ id: idAsync, title: 'Việc async transition', overdue: true })], {
      totalOpen: 1,
      overdueCount: 1,
    });
    let rejectNextRefetch = false;
    const acceptGate: { reject: null | ((err: Error) => void) } = { reject: null };
    state.openHandler = async () => {
      if (rejectNextRefetch) throw new Error('OFFLINE_AFTER_ROLLBACK');
      return initial;
    };
    state.acceptHandler = () =>
      new Promise((_resolve, reject) => {
        acceptGate.reject = reject;
      });

    const container = await mountOpenActions('vi');
    await waitUntil(() => container.querySelector('[data-testid="open-action-quick-accept"]') !== null, 'async card');

    const doc = globalThis.document as unknown as {
      startViewTransition?: ((cb: () => void) => { ready: Promise<void> }) | undefined;
    };
    const hadStart = 'startViewTransition' in doc;
    const prevStart = doc.startViewTransition;
    const queuedCallbacks: Array<() => void> = [];
    try {
      doc.startViewTransition = (cb) => {
        queuedCallbacks.push(cb);
        return { ready: Promise.resolve() };
      };

      const btn = container.querySelector('[data-testid="open-action-quick-accept"]');
      expect(btn).not.toBeNull();
      await act(async () => {
        if (btn) clickNode(btn);
        await flushAsync();
      });
      expect(queuedCallbacks).toHaveLength(1);
      await act(async () => {
        queuedCallbacks.shift()?.();
        await flushAsync();
      });
      expect(container.querySelectorAll('[data-testid="open-action-task-status"]')).toHaveLength(1);
      expect(container.querySelectorAll('[data-testid="open-action-unassigned"]')).toHaveLength(0);

      // Fail mutation and force refetch failure BEFORE invoking the queued rollback View Transition callback.
      rejectNextRefetch = true;
      await act(async () => {
        acceptGate.reject?.(new Error('ASYNC_VT_FAIL'));
        await flushAsync();
      });
      expect(queuedCallbacks).toHaveLength(1);
      expect(container.querySelectorAll('[data-testid="open-action-task-status"]')).toHaveLength(1);

      // Even though onSettled / completeOptimisticBatch already ran, executing the deferred callback must restore the unassigned state.
      await act(async () => {
        queuedCallbacks.shift()?.();
        await flushAsync();
      });
      expect(container.querySelectorAll('[data-testid="open-action-unassigned"]')).toHaveLength(1);
      expect(container.querySelectorAll('[data-testid="open-action-quick-accept"]')).toHaveLength(1);
      expect(container.querySelector('[data-testid="open-actions-total-badge"]')?.textContent).toContain('1');
      expect(container.querySelector('[data-testid="open-actions-overdue-summary"]')?.textContent).toContain('1');
      expect(currentToasts().at(-1)).toMatchObject({ tone: 'error', message: 'ASYNC_VT_FAIL' });
    } finally {
      if (hadStart) doc.startViewTransition = prevStart;
      else delete doc.startViewTransition;
    }
  });

  it('restores skipped DRAFT_STALE items during partial bulk accept success while keeping created items accepted in all view', async () => {
    const idOk = '00000000-0000-4000-8000-000000000b31';
    const idStale = '00000000-0000-4000-8000-000000000b32';
    const initial = makeResponse([
      makeRow({ id: idOk, title: 'Việc tạo thành công' }),
      makeRow({ id: idStale, title: 'Việc bị sửa trước' }),
    ]);

    let failRefetch = false;
    state.openHandler = async () => {
      if (failRefetch) throw new Error('TEMP_OFFLINE');
      return initial;
    };
    state.acceptHandler = async (payload) => {
      if (payload.itemId === idStale) {
        failRefetch = true;
        throw Object.assign(new Error('DRAFT_STALE'), { code: 'DRAFT_STALE' });
      }
      return { itemId: String(payload.itemId), taskId: 'task-ok' };
    };

    const container = await mountOpenActions('vi');
    await waitUntil(() => container.querySelector('[data-testid="open-actions-bulk-accept"]') !== null, 'bulk accept');
    await act(async () => {
      const trigger = container.querySelector('[data-testid="open-actions-bulk-accept"]');
      if (trigger) clickNode(trigger);
      await flushAsync();
    });
    await act(async () => {
      const confirmBtn = container.querySelector('[data-testid="confirm-dialog-confirm"]');
      if (confirmBtn) clickNode(confirmBtn);
      await flushAsync();
    });

    // Even with refetch failing, idOk stays accepted (todo) and idStale rolls back to unassigned.
    expect(container.querySelectorAll('[data-testid="open-action-card"]')).toHaveLength(2);
    expect(container.querySelector(`[data-open-action-id="${idOk}"]`)?.querySelector('[data-testid="open-action-task-status"]')).not.toBeNull();
    expect(container.querySelector(`[data-open-action-id="${idStale}"]`)?.querySelector('[data-testid="open-action-unassigned"]')).not.toBeNull();
    expect(container.querySelector(`[data-open-action-id="${idStale}"]`)?.querySelector('[data-testid="open-action-quick-accept"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="open-actions-total-badge"]')?.textContent).toContain('2');
  });

  it('applies 0ms optimistic removal on single/bulk dismiss and 0ms optimistic accept + partial-failure rollback in all view', async () => {
    const id1 = '00000000-0000-4000-8000-000000000c01';
    const id2 = '00000000-0000-4000-8000-000000000c02';
    const id3 = '00000000-0000-4000-8000-000000000c03';
    const initial = makeResponse([
      makeRow({ id: id1, title: 'Việc 1', overdue: true }),
      makeRow({ id: id2, title: 'Việc 2', overdue: false }),
      makeRow({ id: id3, title: 'Việc 3', overdue: false }),
    ]);

    // 1. Single dismiss (1 selected row) optimistic removal + fatal rollback.
    state.openHandler = async () => initial;
    const singleDismissGate: { reject: null | ((err: Error) => void) } = { reject: null };
    state.dismissHandler = () =>
      new Promise((_resolve, reject) => {
        singleDismissGate.reject = reject;
      });
    const container = await mountOpenActions('en');
    await waitUntil(() => container.querySelectorAll('[data-testid="open-action-select"]').length === 3, '3 checkboxes');

    const firstBox = container.querySelectorAll('[data-testid="open-action-select"]')[0];
    await act(async () => {
      if (firstBox) clickNode(firstBox);
      await flushAsync();
    });
    const dismissTrigger = container.querySelector('[data-testid="open-actions-bulk-dismiss"]');
    expect(dismissTrigger?.textContent).toBe('Dismiss 1 item');
    await act(async () => {
      if (dismissTrigger) clickNode(dismissTrigger);
      await flushAsync();
    });
    await act(async () => {
      const confirmBtn = container.querySelector('[data-testid="confirm-dialog-confirm"]');
      if (confirmBtn) clickNode(confirmBtn);
      await flushAsync();
    });

    // 0ms removed before dismiss resolves, button stays disabled during flight.
    expect(container.querySelectorAll('[data-testid="open-action-card"]')).toHaveLength(2);
    expect(container.querySelector('[data-testid="open-actions-bulk-dismiss"]')?.disabled).toBe(true);

    await act(async () => {
      singleDismissGate.reject?.(Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' }));
      await flushAsync();
    });
    expect(container.querySelectorAll('[data-testid="open-action-card"]')).toHaveLength(3);
    expect(container.querySelector('[data-testid="open-actions-bulk-error"]')).not.toBeNull();
    expect(currentToasts().at(-1)).toMatchObject({ tone: 'error', message: 'FORBIDDEN' });

    // 2. Bulk accept in `all`: all 3 become todo at 0ms; item 1 succeeds, item 2 fails fatally -> item 1 stays accepted while items 2 & 3 roll back.
    await domHarness.teardownScopedDom();
    state.queryClient.clear();
    for (const t of currentToasts()) dismissToast(t.id);
    const bulkGate: { release: null | (() => void) } = { release: null };
    state.openHandler = async () => initial;
    state.acceptHandler = async (payload) => {
      if (payload.itemId === id1) {
        await new Promise<void>((resolve) => {
          bulkGate.release = resolve;
        });
        return { itemId: id1, taskId: 'task-1' };
      }
      throw Object.assign(new Error('PERMISSION_DENIED'), { code: 'PERMISSION_DENIED' });
    };

    const bulkContainer = await mountOpenActions('en');
    await waitUntil(() => bulkContainer.querySelector('[data-testid="open-actions-bulk-accept"]') !== null, 'bulk accept ready');
    await act(async () => {
      const trigger = bulkContainer.querySelector('[data-testid="open-actions-bulk-accept"]');
      if (trigger) clickNode(trigger);
      await flushAsync();
    });
    await act(async () => {
      const confirmBtn = bulkContainer.querySelector('[data-testid="confirm-dialog-confirm"]');
      if (confirmBtn) clickNode(confirmBtn);
      await flushAsync();
    });

    // 0ms optimistic update of all 3 rows while item 1 is still in flight; totalOpen remains 3.
    expect(bulkContainer.querySelectorAll('[data-testid="open-action-card"]')).toHaveLength(3);
    expect(bulkContainer.querySelectorAll('[data-testid="open-action-task-status"]')).toHaveLength(3);
    expect(bulkContainer.querySelector('[data-testid="open-actions-total-badge"]')?.textContent).toContain('3');
    expect(bulkContainer.querySelector('[data-testid="open-actions-bulk-accept"]')?.disabled).toBe(true);

    // Override openHandler for settle refetch to reflect server truth (item 1 accepted with todo, items 2 & 3 unassigned).
    state.openHandler = async () =>
      makeResponse([
        {
          ...initial.rows[0]!,
          assigned: true,
          taskStatus: 'todo',
          clean: false,
          assigneeSeat: SEAT_LAN.title,
        },
        initial.rows[1]!,
        initial.rows[2]!,
      ]);
    await act(async () => {
      bulkGate.release?.();
      await flushAsync();
    });

    expect(bulkContainer.querySelectorAll('[data-testid="open-action-card"]')).toHaveLength(3);
    expect(bulkContainer.querySelector(`[data-open-action-id="${id1}"]`)?.querySelector('[data-testid="open-action-task-status"]')?.textContent).toBe('To do');
    expect(bulkContainer.querySelector(`[data-open-action-id="${id2}"]`)?.querySelector('[data-testid="open-action-unassigned"]')).not.toBeNull();
    expect(bulkContainer.querySelector(`[data-open-action-id="${id3}"]`)?.querySelector('[data-testid="open-action-unassigned"]')).not.toBeNull();
    expect(bulkContainer.querySelector('[data-testid="open-actions-total-badge"]')?.textContent).toContain('3');
    expect(bulkContainer.querySelector('[data-testid="open-actions-bulk-error"]')).not.toBeNull();
    expect(currentToasts().at(-1)).toMatchObject({ tone: 'error', message: 'Created 1 tasks; stopped on error.' });
  });

  it('removes accepted rows optimistically in unassigned view and when reassigning out of mine view, with clean rollback', async () => {
    const idUn1 = '00000000-0000-4000-8000-000000000f01';
    const idUn2 = '00000000-0000-4000-8000-000000000f02';
    const idMine1 = '00000000-0000-4000-8000-000000000f03';
    const idMine2 = '00000000-0000-4000-8000-000000000f04';

    const rowUn1 = makeRow({
      id: idUn1,
      title: 'Việc chưa giao 1',
      who: '',
      whoUserId: null,
      overdue: true,
      clean: false,
      positions: [],
    });
    const rowUn2 = makeRow({
      id: idUn2,
      title: 'Việc chưa giao 2',
      who: '',
      whoUserId: null,
      overdue: false,
      clean: false,
      positions: [],
    });
    const rowMine1 = makeRow({ id: idMine1, title: 'Việc của tôi 1', overdue: true });
    const rowMine2 = makeRow({ id: idMine2, title: 'Việc của tôi 2', overdue: false });

    const allResp = makeResponse([rowUn1, rowUn2, rowMine1, rowMine2], { totalOpen: 4, overdueCount: 2 });
    const unassignedResp = makeResponse([rowUn1, rowUn2], { totalOpen: 2, overdueCount: 1 });
    const mineResp = makeResponse([rowMine1, rowMine2], { totalOpen: 2, overdueCount: 1 });

    let rejectRefetch = false;
    state.openHandler = async (input) => {
      if (rejectRefetch) throw new Error('OFFLINE');
      if (input.ownerScope === 'unassigned') return unassignedResp;
      if (input.ownerScope === 'mine') return mineResp;
      return allResp;
    };

    const unGate: { reject: null | ((err: Error) => void) } = { reject: null };
    state.acceptHandler = () =>
      new Promise((_resolve, reject) => {
        unGate.reject = reject;
      });

    const container = await mountOpenActions('en');
    await waitUntil(() => container.querySelectorAll('[data-testid="open-action-card"]').length === 4, 'initial all view');

    // Switch to `unassigned` view.
    const ownerSelect = container.querySelector('[data-testid="open-actions-owner-select"]');
    expect(ownerSelect).not.toBeNull();
    await act(async () => {
      if (ownerSelect) {
        for (const opt of ownerSelect.querySelectorAll('option')) {
          opt.selected = opt.value === 'unassigned';
        }
        ownerSelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      }
      await flushAsync();
    });
    await waitUntil(() => container.querySelectorAll('[data-testid="open-action-card"]').length === 2, '2 unassigned cards');

    // Open form on rowUn1, pick SEAT_NAM, submit -> 0ms removed from `unassigned` (totalOpen 2->1, overdue 1->0) while `all` cache keeps rowUn1 as todo!
    const toggleBtn = container.querySelector(`[data-open-action-id="${idUn1}"]`)?.querySelector('[data-testid="open-action-accept-toggle"]');
    await act(async () => {
      if (toggleBtn) clickNode(toggleBtn);
      await flushAsync();
    });
    const un1Card = () => container.querySelector(`[data-open-action-id="${idUn1}"]`);
    await waitUntil(
      () => (un1Card()?.querySelector('[data-testid="open-action-accept-seat"]')?.querySelectorAll('option').length ?? 0) >= 3,
      'chart seats loaded',
    );
    await act(async () => {
      const seatSelect = un1Card()?.querySelector('[data-testid="open-action-accept-seat"]');
      if (seatSelect) {
        for (const opt of seatSelect.querySelectorAll('option')) {
          opt.selected = opt.value === SEAT_NAM.id;
        }
        seatSelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      }
      await flushAsync();
    });
    await act(async () => {
      un1Card()?.querySelector('[data-testid="open-action-accept-form"]')?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });

    expect(container.querySelectorAll('[data-testid="open-action-card"]').map((c) => c.getAttribute('data-open-action-id'))).toEqual([idUn2]);
    expect(container.querySelector('[data-testid="open-actions-total-badge"]')?.textContent).toContain('1');
    expect(container.querySelector('[data-testid="open-actions-overdue-summary"]')).toBeNull();
    const allKey = ['meetings', 'actionItems', 'openList', { limit: 30 }] as const;
    expect(state.queryClient.getQueryData<OpenActionItemsResponse>(allKey)?.totalOpen).toBe(4);
    expect(state.queryClient.getQueryData<OpenActionItemsResponse>(allKey)?.rows[0]).toMatchObject({
      id: idUn1,
      assigned: true,
      taskStatus: 'todo',
      whoUserId: USER_NAM,
    });

    // Reject with refetch failing -> both `unassigned` and `all` caches roll back cleanly.
    rejectRefetch = true;
    await act(async () => {
      unGate.reject?.(new Error('UNASSIGNED_ACCEPT_FAIL'));
      await flushAsync();
    });
    expect(container.querySelectorAll('[data-testid="open-action-card"]').map((c) => c.getAttribute('data-open-action-id'))).toEqual([idUn1, idUn2]);
    expect(container.querySelector('[data-testid="open-actions-total-badge"]')?.textContent).toContain('2');
    expect(container.querySelector('[data-testid="open-actions-overdue-summary"]')?.textContent).toContain('1');
    expect(state.queryClient.getQueryData<OpenActionItemsResponse>(allKey)?.rows[0]?.assigned).toBe(false);

    // Switch to `mine` view: quick-accept keeps rowMine1 visible with To do; reassigning rowMine2 to SEAT_NAM removes it from `mine`.
    rejectRefetch = false;
    await act(async () => {
      if (ownerSelect) {
        for (const opt of ownerSelect.querySelectorAll('option')) {
          opt.selected = opt.value === 'mine';
        }
        ownerSelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      }
      await flushAsync();
    });
    await waitUntil(() => container.querySelectorAll('[data-testid="open-action-card"]').length === 2, '2 mine cards');

    state.acceptHandler = async (payload) => ({ itemId: String(payload.itemId), taskId: 'task-mine-ok' });
    rejectRefetch = true;
    const mineQuickBtn = container.querySelector(`[data-open-action-id="${idMine1}"]`)?.querySelector('[data-testid="open-action-quick-accept"]');
    await act(async () => {
      if (mineQuickBtn) clickNode(mineQuickBtn);
      await flushAsync();
    });
    expect(container.querySelectorAll('[data-testid="open-action-card"]')).toHaveLength(2);
    expect(container.querySelector(`[data-open-action-id="${idMine1}"]`)?.querySelector('[data-testid="open-action-task-status"]')?.textContent).toBe('To do');
    expect(container.querySelector('[data-testid="open-actions-total-badge"]')?.textContent).toContain('2');

    // Reassign rowMine2 to USER_NAM via form -> leaves `mine` immediately (1 card left, totalOpen 2->1).
    const mine2Toggle = container.querySelector(`[data-open-action-id="${idMine2}"]`)?.querySelector('[data-testid="open-action-accept-toggle"]');
    await act(async () => {
      if (mine2Toggle) clickNode(mine2Toggle);
      await flushAsync();
    });
    const mine2Card = () => container.querySelector(`[data-open-action-id="${idMine2}"]`);
    await act(async () => {
      const seatSelect = mine2Card()?.querySelector('[data-testid="open-action-accept-seat"]');
      if (seatSelect) {
        for (const opt of seatSelect.querySelectorAll('option')) {
          opt.selected = opt.value === SEAT_NAM.id;
        }
        seatSelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      }
      await flushAsync();
    });
    await act(async () => {
      mine2Card()?.querySelector('[data-testid="open-action-accept-form"]')?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(container.querySelectorAll('[data-testid="open-action-card"]').map((c) => c.getAttribute('data-open-action-id'))).toEqual([idMine1]);
    expect(container.querySelector('[data-testid="open-actions-total-badge"]')?.textContent).toContain('1');

    // Dismiss rowMine2 would also remove in `mine`; test dismiss removal on `mine` via remaining unassigned row? Reset to unassigned & dismiss rowUn2!
    rejectRefetch = false;
    state.dismissHandler = async (payload) => ({ itemId: String(payload.itemId), dismissed: true });
    await act(async () => {
      if (ownerSelect) {
        for (const opt of ownerSelect.querySelectorAll('option')) {
          opt.selected = opt.value === 'unassigned';
        }
        ownerSelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      }
      await flushAsync();
    });
    await waitUntil(() => container.querySelectorAll('[data-testid="open-action-select"]').length === 2, '2 unassigned dismiss checkboxes');
    const unBox = container.querySelector(`[data-open-action-id="${idUn2}"]`)?.querySelector('[data-testid="open-action-select"]');
    await act(async () => {
      if (unBox) clickNode(unBox);
      await flushAsync();
    });
    await act(async () => {
      const trigger = container.querySelector('[data-testid="open-actions-bulk-dismiss"]');
      if (trigger) clickNode(trigger);
      await flushAsync();
    });
    rejectRefetch = true;
    await act(async () => {
      const confirmBtn = container.querySelector('[data-testid="confirm-dialog-confirm"]');
      if (confirmBtn) clickNode(confirmBtn);
      await flushAsync();
    });
    expect(container.querySelectorAll('[data-testid="open-action-card"]').map((c) => c.getAttribute('data-open-action-id'))).toEqual([idUn1]);
    expect(container.querySelector('[data-testid="open-actions-total-badge"]')?.textContent).toContain('1');

    // Bulk accept in `mine` view keeps all clean mine items visible with To do status and unchanged counts even when refetch fails.
    await domHarness.teardownScopedDom();
    state.queryClient.clear();
    rejectRefetch = false;
    state.openHandler = async (input) => {
      if (rejectRefetch) throw new Error('OFFLINE');
      if (input.ownerScope === 'mine') return mineResp;
      return allResp;
    };
    state.acceptHandler = async (payload) => ({ itemId: String(payload.itemId), taskId: `task-${String(payload.itemId)}` });
    const mineBulkContainer = await mountOpenActions('en');
    await waitUntil(() => mineBulkContainer.querySelectorAll('[data-testid="open-action-card"]').length === 4, 'initial all for mine bulk');
    const mineBulkSelect = mineBulkContainer.querySelector('[data-testid="open-actions-owner-select"]');
    await act(async () => {
      if (mineBulkSelect) {
        for (const opt of mineBulkSelect.querySelectorAll('option')) {
          opt.selected = opt.value === 'mine';
        }
        mineBulkSelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      }
      await flushAsync();
    });
    await waitUntil(() => mineBulkContainer.querySelector('[data-testid="open-actions-bulk-accept"]') !== null, 'mine bulk accept');
    await act(async () => {
      const trigger = mineBulkContainer.querySelector('[data-testid="open-actions-bulk-accept"]');
      if (trigger) clickNode(trigger);
      await flushAsync();
    });
    rejectRefetch = true;
    await act(async () => {
      const confirmBtn = mineBulkContainer.querySelector('[data-testid="confirm-dialog-confirm"]');
      if (confirmBtn) clickNode(confirmBtn);
      await flushAsync();
    });
    expect(mineBulkContainer.querySelectorAll('[data-testid="open-action-card"]')).toHaveLength(2);
    expect(mineBulkContainer.querySelectorAll('[data-testid="open-action-task-status"]')).toHaveLength(2);
    expect(mineBulkContainer.querySelector('[data-testid="open-actions-total-badge"]')?.textContent).toContain('2');
  });

  it('finds adjacent row or section focus targets before removing a focused row', () => {
    const id1 = '00000000-0000-4000-8000-000000000d01';
    const id2 = '00000000-0000-4000-8000-000000000d02';

    const section = new FakeDomNode(1, 'section');
    const groupSelect = new FakeDomNode(1, 'select');
    groupSelect.id = 'open-actions-group-by';
    const list = new FakeDomNode(1, 'div');
    const card1 = new FakeDomNode(1, 'li');
    card1.setAttribute('data-testid', 'open-action-card');
    card1.setAttribute('data-open-action-id', id1);
    const btn1 = new FakeDomNode(1, 'button');
    card1.appendChild(btn1);

    const card2 = new FakeDomNode(1, 'li');
    card2.setAttribute('data-testid', 'open-action-card');
    card2.setAttribute('data-open-action-id', id2);
    const skippedBtn = new FakeDomNode(1, 'button');
    skippedBtn.tabIndex = -1;
    const btn2 = new FakeDomNode(1, 'button');
    card2.appendChild(skippedBtn);
    card2.appendChild(btn2);

    list.appendChild(card1);
    list.appendChild(card2);
    section.appendChild(groupSelect);
    section.appendChild(list);

    // Removing card 1 focuses card 2's first tabbable button (skipping tabIndex=-1).
    expect(findOpenActionsFocusTarget(section, list, btn1, new Set([id1]))).toBe(btn2);
    // Removing card 2 (last row) focuses card 1's button.
    expect(findOpenActionsFocusTarget(section, list, btn2, new Set([id2]))).toBe(btn1);
    // Removing all rows falls back to section control.
    expect(findOpenActionsFocusTarget(section, list, btn1, new Set([id1, id2]))).toBe(groupSelect);
    // Unrelated focus outside removed rows returns null.
    expect(findOpenActionsFocusTarget(section, list, btn1, new Set([id2]))).toBeNull();

    // Accepting a card in place moves focus from disappearing accept controls to a surviving card link, or next card if none.
    const cardWithLink = new FakeDomNode(1, 'li');
    cardWithLink.setAttribute('data-testid', 'open-action-card');
    cardWithLink.setAttribute('data-open-action-id', id1);
    const link1 = new FakeDomNode(1, 'a');
    link1.setAttribute('href', '/acme/meetings/m1');
    const acceptControls = new FakeDomNode(1, 'div');
    acceptControls.setAttribute('data-testid', 'open-action-accept-controls');
    const quickAcceptBtn = new FakeDomNode(1, 'button');
    acceptControls.appendChild(quickAcceptBtn);
    cardWithLink.appendChild(link1);
    cardWithLink.appendChild(acceptControls);

    const listInPlace = new FakeDomNode(1, 'div');
    listInPlace.appendChild(cardWithLink);
    listInPlace.appendChild(card2);
    expect(findOpenActionsFocusTarget(section, listInPlace, quickAcceptBtn, new Set(), new Set([id1]))).toBe(link1);
    expect(findOpenActionsFocusTarget(section, listInPlace, link1, new Set(), new Set([id1]))).toBeNull();
  });

  it('toggles smooth disclosure wrappers cleanly for ask panel and inline accept form', async () => {
    const id1 = '00000000-0000-4000-8000-000000000e01';
    state.openHandler = async () => makeResponse([makeRow({ id: id1, title: 'Việc thử disclosure' })]);

    const container = await mountOpenActions('vi');
    await waitUntil(() => container.querySelector('[data-testid="open-actions-ask-toggle"]') !== null, 'ask toggle');
    expect(container.querySelector('[data-testid="open-actions-ask-panel"]')).toBeNull();
    expect(container.querySelector('[data-testid="open-action-accept-form"]')).toBeNull();

    const askToggle = container.querySelector('[data-testid="open-actions-ask-toggle"]');
    await act(async () => {
      if (askToggle) clickNode(askToggle);
      await flushAsync();
    });
    const askDisclosure = container.querySelector('.meeting-open-action-disclosure');
    expect(askDisclosure).not.toBeNull();
    expect(askDisclosure?.getAttribute('data-open')).toBe('true');
    expect(container.querySelector('[data-testid="open-actions-ask-panel"]')).not.toBeNull();

    // Closing collapses and unmounts cleanly under non-animated/test DOM.
    await act(async () => {
      if (askToggle) clickNode(askToggle);
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="open-actions-ask-panel"]')).toBeNull();

    // Inline accept form also uses SmoothDisclosure on expand and unmounts cleanly on cancel.
    const formToggle = container.querySelector('[data-testid="open-action-accept-toggle"]');
    await act(async () => {
      if (formToggle) clickNode(formToggle);
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="open-action-accept-form"]')).not.toBeNull();
    expect(container.querySelector('.meeting-open-action-disclosure')?.getAttribute('data-open')).toBe('true');

    await act(async () => {
      if (formToggle) clickNode(formToggle);
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="open-action-accept-form"]')).toBeNull();
  });

  it('ships compliant CSS rules for View Transitions, disclosures, containment, and reduced motion', () => {
    const cssPath = join(fileURLToPath(new URL('..', import.meta.url)), 'src/styles/meetings-open-actions-ux.css');
    const css = readFileSync(cssPath, 'utf8');
    expect(css.startsWith('/* SPDX-License-Identifier: AGPL-3.0-only */')).toBe(true);
    expect(css).toContain('::view-transition');
    expect(css).toContain('pointer-events: none');
    expect(css).toContain('view-transition-class: meeting-action-row');
    expect(css).toContain('::view-transition-group(.meeting-action-row)');
    expect(css).toContain('ease-out');
    expect(css).toContain('linear(');
    expect(css).toContain('interpolate-size: allow-keywords');
    expect(css).toContain('grid-template-rows: 0fr');
    expect(css).toContain('grid-template-rows: 1fr');
    expect(css).toContain('@starting-style');
    expect(css).toContain('content-visibility: auto');
    expect(css).toContain('contain-intrinsic-block-size');
    expect(css).toContain('@supports not (content-visibility: auto)');
    expect(css).toContain('contain: layout style paint');
    expect(css).toContain('@media (prefers-reduced-motion: no-preference)');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(cssWithoutComments).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(cssWithoutComments).not.toMatch(/\b(?:rgb|rgba|hsl|hsla|oklch|oklab)\(/);
  });
});
