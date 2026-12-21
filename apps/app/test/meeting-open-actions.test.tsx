// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM + SSR tests for MeetingOpenActions (#8773, #8805, #8857, #8912):
// summary counters, overdue highlights, owner/entity/overdue/text filters, LoadError recovery,
// 1-click quick-accept, human-confirmed bulk accept of clean single-seat items with conflict resilience,
// 1-click personal Timebox on unassigned items when Notes is enabled (#8859),
// full AI-off operation (hiding Vy toggle), and optional human-clicked Vy priority toggle opening MeetingAsk.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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

const PARTY_ID = '00000000-0000-4000-8000-0000000000a1';
const DEAL_ID = '00000000-0000-4000-8000-0000000000d1';
const PROJECT_ID = '00000000-0000-4000-8000-0000000000b1';
const MEETING_ID_1 = '00000000-0000-4000-8000-0000000000c1';
const MEETING_ID_2 = '00000000-0000-4000-8000-0000000000c2';
const USER_LAN = '11111111-1111-4111-8111-111111111111';
const USER_NAM = '22222222-2222-4222-8222-222222222222';
const USER_MINH = '33333333-3333-4333-8333-333333333333';
const SEAT_LAN = { id: '44444444-4444-4444-8444-444444444401', title: 'Kế toán trưởng' };
const SEAT_NAM_1 = { id: '44444444-4444-4444-8444-444444444402', title: 'Trưởng nhóm Kinh doanh' };
const SEAT_NAM_2 = { id: '44444444-4444-4444-8444-444444444403', title: 'Phụ trách CSKH' };
const SEAT_MINH = { id: '44444444-4444-4444-8444-444444444404', title: 'Kỹ thuật viên' };
const SEAT_ARCHIVED = { id: '44444444-4444-4444-8444-444444444405', title: 'Vị trí cũ đã đóng' };

type MockMeter = { aiOn: boolean; state: 'none' | 'ok' | 'warn' | 'stop'; percent: number | null; scope: string | null; resetAt: string };

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  modules: ['kernel', 'crm', 'projects', 'meetings', 'notes'] as string[],
  orgRole: 'member' as 'owner' | 'admin' | 'member' | 'viewer',
  openCalls: [] as OpenActionItemsInput[],
  openHandler: null as null | ((input: OpenActionItemsInput) => Promise<OpenActionItemsResponse>),
  chartCalls: 0,
  chartPositions: [] as Array<{ id: string; title: string; status: string }>,
  acceptCalls: [] as Array<Record<string, unknown>>,
  acceptHandler: null as null | ((input: Record<string, unknown>) => Promise<{ itemId: string; taskId: string }>),
  dismissCalls: [] as Array<Record<string, unknown>>,
  dismissHandler: null as null | ((input: Record<string, unknown>) => Promise<{ itemId: string; dismissed: true }>),
  assigneeStatus: { enabled: true } as { enabled: boolean } | null,
  assigneeSuggestCalls: [] as Array<{ itemId: string }>,
  assigneeSuggestHandler: null as null | ((input: { itemId: string }) => Promise<AssigneeAnswer>),
  askStatus: null as AskStatus | null,
  focusCalls: [] as Array<Record<string, unknown>>,
  focusHandler: null as null | (() => Promise<OpenFocusAnswer>),
  aiMeter: null as MockMeter | null,
  nextStatusCalls: [] as Array<{ meetingId: string }>,
  nextStatusHandler: null as null | ((input: { meetingId: string }) => Promise<NextMeetingStatus>),
  nextConfirmCalls: [] as Array<Record<string, unknown>>,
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
                  state.chartCalls += 1;
                  return { root: [], positions: state.chartPositions };
                }
                if (route === 'meetings.assignee.status') {
                  return state.assigneeStatus;
                }
                if (route === 'meetings.ask.status') {
                  return state.askStatus;
                }
                if (route === 'ai.meter') {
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
                  if (state.nextStatusHandler) return state.nextStatusHandler(input);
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
            if (route === 'meetings.openFocus.pick') {
              state.focusCalls.push(input ?? {});
              if (state.focusHandler) return state.focusHandler();
              return null;
            }
            if (route === 'meetings.assignee.suggest') {
              const payload = (input ?? { itemId: '' }) as { itemId: string };
              state.assigneeSuggestCalls.push(payload);
              if (state.assigneeSuggestHandler) return state.assigneeSuggestHandler(payload);
              return { state: 'none', suggestion: null, errorCode: null } satisfies AssigneeAnswer;
            }
            if (route === 'meetings.next.confirm') {
              const payload = input ?? {};
              state.nextConfirmCalls.push(payload);
              return {
                eventId: '66666666-6666-4666-8666-666666666666',
                day: String(payload.day ?? '2026-12-20'),
                startMinute: Number(payload.startMinute ?? 540),
                lengthMinutes: Number(payload.lengthMinutes ?? 60),
                alreadyAdded: false,
              };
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
  EMPTY_OPEN_ACTIONS_FILTERS,
  canTurnNext,
  groupOpenActionsByMeeting,
  groupOpenActionsByOwner,
  isBulkDismissEligible,
  isSkippableBulkAcceptError,
  isSkippableBulkDismissError,
  meetingOpenAgendaTitles,
  openActionsInput,
} = await import('../src/components/meeting-open-actions.tsx');

const SAMPLE_RESPONSE: OpenActionItemsResponse = {
  rows: [
    {
      id: '00000000-0000-4000-8000-000000000101',
      meetingId: MEETING_ID_1,
      meetingTitle: 'Họp chốt báo giá Hoa Sen',
      heldAt: '2026-12-01T02:00:00.000Z',
      title: 'Gửi hợp đồng bản cuối cho khách hàng',
      who: 'Lan',
      whoUserId: USER_LAN,
      assigneeSeat: null,
      when: 'Thứ sáu',
      whenDate: '2026-12-05',
      overdue: true,
      assigned: true,
      flags: [],
      clean: false,
      taskStatus: 'in_progress',
      links: [
        { kind: 'party', id: PARTY_ID, name: 'Công ty Hoa Sen' },
        { kind: 'deal', id: DEAL_ID, name: 'Gói ERP Q4' },
      ],
      isRecorder: false,
    },
    {
      id: '00000000-0000-4000-8000-000000000102',
      meetingId: MEETING_ID_2,
      meetingTitle: 'Họp triển khai kỹ thuật',
      heldAt: '2026-12-10T02:00:00.000Z',
      title: 'Rà soát lịch bàn giao giai đoạn 2',
      who: '',
      whoUserId: null,
      assigneeSeat: null,
      when: '',
      whenDate: null,
      overdue: false,
      assigned: false,
      flags: [],
      clean: false,
      taskStatus: null,
      links: [{ kind: 'project', id: PROJECT_ID, name: 'Dự án ERP' }],
      isRecorder: false,
    },
  ],
  hasMore: false,
  totalOpen: 2,
  overdueCount: 1,
  partyOptions: [{ id: PARTY_ID, name: 'Công ty Hoa Sen' }],
  dealOptions: [{ id: DEAL_ID, name: 'Gói ERP Q4 (Công ty Hoa Sen)' }],
  projectOptions: [{ id: PROJECT_ID, name: 'Dự án ERP' }],
};

const ON_STATUS: AskStatus = { enabled: true, reason: null, estimate: { inputTokens: 3200, outputTokens: 400, cost: '0.012' } };
const OK_METER: MockMeter = { aiOn: true, state: 'ok', percent: 25, scope: null, resetAt: '2026-12-31T00:00:00.000Z' };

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

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('MeetingOpenActions (#8773)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.modules = ['kernel', 'crm', 'projects', 'meetings', 'notes'];
    setOrgModules(null);
    for (const item of currentToasts()) dismissToast(item.id);
    state.orgRole = 'member';
    state.openCalls = [];
    state.openHandler = async () => SAMPLE_RESPONSE;
    state.chartCalls = 0;
    state.chartPositions = [
      { ...SEAT_MINH, status: 'active' },
      { ...SEAT_LAN, status: 'active' },
      { ...SEAT_NAM_1, status: 'active' },
      { ...SEAT_NAM_2, status: 'active' },
      { ...SEAT_ARCHIVED, status: 'archived' },
    ];
    state.acceptCalls = [];
    state.acceptHandler = null;
    state.dismissCalls = [];
    state.dismissHandler = null;
    state.assigneeStatus = { enabled: true };
    state.assigneeSuggestCalls = [];
    state.assigneeSuggestHandler = null;
    state.askStatus = ON_STATUS;
    state.aiMeter = OK_METER;
    state.focusCalls = [];
    state.focusHandler = null;
    state.nextStatusCalls = [];
    state.nextStatusHandler = null;
    state.nextConfirmCalls = [];
  });

  afterEach(async () => {
    for (const item of currentToasts()) dismissToast(item.id);
    await domHarness.teardownScopedDom();
  });

  async function mountOpenActions(locale: 'vi' | 'en' = 'vi'): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
            <MeetingOpenActions slug="acme" />
          </IntlProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });
    return container;
  }

  // #8815: the screen keeps the previous page (`keepPreviousData`) while the next loads, and that page's `hasMore` is the old one.
  it('does not turn to the next page while the page on screen is the previous one still showing as a placeholder (#8815)', () => {
    expect(canTurnNext({ hasMore: true, isPlaceholderData: false })).toBe(true);
    expect(canTurnNext({ hasMore: true, isPlaceholderData: true })).toBe(false);
    expect(canTurnNext({ hasMore: false, isPlaceholderData: false })).toBe(false);
    expect(canTurnNext({ hasMore: false, isPlaceholderData: true })).toBe(false);
  });

  it('builds compact RPC inputs omitting unset filters', () => {
    expect(openActionsInput(EMPTY_OPEN_ACTIONS_FILTERS, 0)).toEqual({ limit: 30 });
    expect(
      openActionsInput(
        {
          ownerScope: 'mine',
          overdueOnly: true,
          partyId: PARTY_ID,
          dealId: DEAL_ID,
          projectId: PROJECT_ID,
          q: '  hop dong  ',
        },
        2,
      ),
    ).toEqual({
      ownerScope: 'mine',
      overdueOnly: true,
      partyId: PARTY_ID,
      dealId: DEAL_ID,
      projectId: PROJECT_ID,
      q: 'hop dong',
      limit: 30,
      offset: 60,
    });
  });

  it('renders summary counts, overdue badges, entity links, and direct meeting links in vi and en', async () => {
    for (const locale of ['vi', 'en'] as const) {
      state.queryClient.clear();
      const msgs = catalog(locale);
      const container = await mountOpenActions(locale);
      await waitUntil(() => container.querySelectorAll('[data-testid="open-action-card"]').length === 2, `cards (${locale})`);

      expect(container.textContent).toContain(msgs.meetings.openActions.title);
      expect(container.querySelector('[data-testid="open-actions-total-badge"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="open-actions-overdue-summary"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="open-action-overdue-badge"]')?.textContent).toBe(msgs.meetings.openActions.overdueBadge);
      expect(container.textContent).toContain('Chị Lan');
      expect(container.textContent).toContain('Công ty Hoa Sen');
      expect(container.textContent).toContain('Gói ERP Q4');
      expect(container.textContent).toContain('Dự án ERP');

      const links = container.querySelectorAll('[data-testid="open-action-meeting-link"]');
      expect(links).toHaveLength(2);
      expect(links[0]?.getAttribute('href')).toBe(`/acme/meetings/${MEETING_ID_1}`);
      expect(links[1]?.getAttribute('href')).toBe(`/acme/meetings/${MEETING_ID_2}`);

      for (const testId of [
        'open-actions-owner-select',
        'open-actions-party-select',
        'open-actions-deal-select',
        'open-actions-project-select',
      ]) {
        const select = container.querySelector(`[data-testid="${testId}"]`);
        expect(select).not.toBeNull();
        expect(select?.parentNode?.className).toContain('w-full');
      }
      await domHarness.teardownScopedDom();
    }
  });

  it('passes owner and entity filters to meetings.actionItems.openList and resets on clear', async () => {
    const container = await mountOpenActions('vi');
    await waitUntil(() => container.querySelectorAll('[data-testid="open-action-card"]').length === 2, 'initial cards');

    const ownerSelect = container.querySelector('[data-testid="open-actions-owner-select"]');
    const partySelect = container.querySelector('[data-testid="open-actions-party-select"]');
    expect(ownerSelect).not.toBeNull();
    expect(partySelect).not.toBeNull();

    await act(async () => {
      if (ownerSelect) setSelectValue(ownerSelect, 'mine');
      await flushAsync();
    });
    expect(state.openCalls.at(-1)).toMatchObject({ ownerScope: 'mine' });

    await act(async () => {
      if (partySelect) setSelectValue(partySelect, PARTY_ID);
      await flushAsync();
    });
    expect(state.openCalls.at(-1)).toMatchObject({ ownerScope: 'mine', partyId: PARTY_ID });

    const clearBtn = container.querySelector('[data-testid="open-actions-clear"]');
    expect(clearBtn).not.toBeNull();
    await act(async () => {
      state.queryClient.removeQueries({ queryKey: ['meetings', 'actionItems', 'openList', { limit: 30 }] });
      if (clearBtn) clickNode(clearBtn);
      await flushAsync();
    });
    expect(state.openCalls.at(-1)).toEqual({ limit: 30 });
    expect(container.querySelector('[data-testid="open-actions-clear"]')).toBeNull();
  });

  it('works cleanly with AI off (hides Vy toggle) and opens MeetingAsk only on explicit click when AI is on', async () => {
    // AI off: toggle is hidden, cards still render cleanly.
    state.aiMeter = { ...OK_METER, aiOn: false, state: 'none', percent: null };
    const offContainer = await mountOpenActions('vi');
    await waitUntil(() => offContainer.querySelectorAll('[data-testid="open-action-card"]').length === 2, 'cards with AI off');
    expect(offContainer.querySelector('[data-testid="open-actions-ask-toggle"]')).toBeNull();
    expect(offContainer.querySelector('[data-testid="open-actions-ask-panel"]')).toBeNull();
    await domHarness.teardownScopedDom();

    // AI on: toggle starts closed (panel unmounted) and opens MeetingAsk on human click.
    state.queryClient.clear();
    state.aiMeter = OK_METER;
    const onContainer = await mountOpenActions('vi');
    await waitUntil(() => onContainer.querySelector('[data-testid="open-actions-ask-toggle"]') !== null, 'ask toggle');
    expect(onContainer.querySelector('[data-testid="open-actions-ask-panel"]')).toBeNull();

    const toggle = onContainer.querySelector('[data-testid="open-actions-ask-toggle"]');
    expect(toggle?.textContent).toBe(catalog('vi').meetings.openActions.askToggle);
    await act(async () => {
      if (toggle) clickNode(toggle);
      await flushAsync();
    });
    await waitUntil(() => onContainer.querySelector('[data-testid="meeting-ask"]') !== null, 'meeting ask panel');
    expect(onContainer.querySelector('[data-testid="open-actions-ask-panel"]')).not.toBeNull();
  });

  it('renders LoadError on failure and supports SSR with pre-populated cache', async () => {
    state.openHandler = async () => {
      throw new Error('open actions failed');
    };
    const container = await mountOpenActions('en');
    await waitUntil(() => container.querySelector('[data-testid="load-error"]') !== null, 'load error');
    expect(container.querySelector('[data-testid="load-error"]')?.textContent).toContain('open actions failed');
    await domHarness.teardownScopedDom();

    state.queryClient.clear();
    state.queryClient.setQueryData(['meetings', 'actionItems', 'openList', { limit: 30 }], SAMPLE_RESPONSE);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.queryClient}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <MeetingOpenActions slug="acme" />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="meeting-open-actions"');
    expect(html).toContain('Gửi hợp đồng bản cuối cho khách hàng');
  });

  it('supports 1-click quick-accept for single-seat items, hides controls for viewers and assigned rows, and lazily loads chart (#8805)', async () => {
    const idAssigned = '00000000-0000-4000-8000-000000000201';
    const idSingle = '00000000-0000-4000-8000-000000000202';
    const idMulti = '00000000-0000-4000-8000-000000000203';
    const idUnmatched = '00000000-0000-4000-8000-000000000204';
    const acceptResponse: OpenActionItemsResponse = {
      ...SAMPLE_RESPONSE,
      rows: [
        {
          id: idAssigned,
          meetingId: MEETING_ID_1,
          meetingTitle: 'Họp chốt báo giá',
          heldAt: '2026-12-01T02:00:00.000Z',
          title: 'Việc đã tạo sẵn',
          who: 'Lan',
          whoUserId: USER_LAN,
          assigneeSeat: SEAT_LAN.title,
          when: '',
          whenDate: '2026-12-20',
          overdue: false,
          assigned: true,
          flags: [],
          clean: false,
          taskStatus: 'todo',
          links: [],
          updatedAt: '2026-12-01T02:00:00.000Z',
          isRecorder: false,
        },
        {
          id: idSingle,
          meetingId: MEETING_ID_1,
          meetingTitle: 'Họp chốt báo giá',
          heldAt: '2026-12-02T02:00:00.000Z',
          title: 'Gửi hợp đồng bản chính',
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
          updatedAt: '2026-12-02T03:00:00.000Z',
          positions: [SEAT_LAN],
          isRecorder: false,
        },
        {
          id: idMulti,
          meetingId: MEETING_ID_2,
          meetingTitle: 'Họp triển khai',
          heldAt: '2026-12-03T02:00:00.000Z',
          title: 'Chốt lịch đào tạo',
          who: 'Nam',
          whoUserId: USER_NAM,
          assigneeSeat: null,
          when: '',
          whenDate: null,
          overdue: false,
          assigned: false,
          flags: [],
          clean: false,
          taskStatus: null,
          links: [],
          updatedAt: '2026-12-03T04:00:00.000Z',
          positions: [SEAT_NAM_1, SEAT_NAM_2],
          isRecorder: false,
        },
        {
          id: idUnmatched,
          meetingId: MEETING_ID_2,
          meetingTitle: 'Họp triển khai',
          heldAt: '2026-12-04T02:00:00.000Z',
          title: 'Kiểm tra bảng giá',
          who: 'Anh Minh',
          whoUserId: null,
          assigneeSeat: null,
          when: '',
          whenDate: null,
          overdue: false,
          assigned: false,
          flags: [],
          clean: false,
          taskStatus: null,
          links: [],
          updatedAt: '2026-12-04T05:00:00.000Z',
          positions: [],
          isRecorder: false,
        },
      ],
      totalOpen: 4,
      overdueCount: 0,
    };

    state.openHandler = async () => acceptResponse;
    const container = await mountOpenActions('vi');
    await waitUntil(() => container.querySelectorAll('[data-testid="open-action-card"]').length === 4, '4 cards');
    await waitUntil(() => container.querySelectorAll('[data-testid="open-action-accept-controls"]').length === 3, 'accept controls');

    // Zero eager chart.get calls before expanding any inline form.
    expect(state.chartCalls).toBe(0);

    const cards = container.querySelectorAll('[data-testid="open-action-card"]');
    // Assigned card has no accept controls.
    expect(cards[0]?.querySelector('[data-testid="open-action-accept-controls"]')).toBeNull();
    // Single-seat unassigned card has 1-click quick-accept + customize toggle.
    const quickBtn = cards[1]?.querySelector('[data-testid="open-action-quick-accept"]');
    expect(quickBtn?.textContent).toBe(catalog('vi').meetings.openActions.accept.quickCreate);
    expect(cards[1]?.querySelector('[data-testid="open-action-accept-toggle"]')?.textContent).toBe(
      catalog('vi').meetings.openActions.accept.customize,
    );
    // Multi-seat and unmatched cards show only the create-task toggle.
    expect(cards[2]?.querySelector('[data-testid="open-action-quick-accept"]')).toBeNull();
    expect(cards[2]?.querySelector('[data-testid="open-action-accept-toggle"]')?.textContent).toBe(
      catalog('vi').meetings.openActions.accept.createTask,
    );
    expect(cards[3]?.querySelector('[data-testid="open-action-quick-accept"]')).toBeNull();

    // Clicking 1-click quick-accept calls meetings.actionItems.accept with exact basedOn stamp and invalidates openList.
    const openCallsBefore = state.openCalls.length;
    await act(async () => {
      if (quickBtn) clickNode(quickBtn);
      await flushAsync();
    });
    expect(state.acceptCalls).toEqual([
      {
        itemId: idSingle,
        confirmed: true,
        title: 'Gửi hợp đồng bản chính',
        due: '2026-12-20',
        positionId: SEAT_LAN.id,
        basedOn: '2026-12-02T03:00:00.000Z',
      },
    ]);
    await waitUntil(() => state.openCalls.length > openCallsBefore, 'openList refreshed after quick accept');

    // Expand both multi-seat and unmatched forms: chart loads lazily, DOM IDs stay unique, own seats sort first, archived excluded.
    const multiToggle = cards[2]?.querySelector('[data-testid="open-action-accept-toggle"]');
    const unmatchedToggle = cards[3]?.querySelector('[data-testid="open-action-accept-toggle"]');
    await act(async () => {
      if (multiToggle) clickNode(multiToggle);
      if (unmatchedToggle) clickNode(unmatchedToggle);
      await flushAsync();
    });
    await waitUntil(() => state.chartCalls >= 1, 'lazy chart.get on expand');
    const multiCard = () => container.querySelector(`[data-open-action-id="${idMulti}"]`);
    const unmatchedCard = () => container.querySelector(`[data-open-action-id="${idUnmatched}"]`);
    await waitUntil(
      () => (multiCard()?.querySelector('[data-testid="open-action-accept-seat"]')?.querySelectorAll('option').length ?? 0) === 5,
      'chart seats hydrated in select',
    );
    const multiTitle = multiCard()?.querySelector('[data-testid="open-action-accept-title"]');
    const multiSeatSelect = multiCard()?.querySelector('[data-testid="open-action-accept-seat"]');
    const multiDue = multiCard()?.querySelector('[data-testid="open-action-accept-due"]');
    const unmatchedTitle = unmatchedCard()?.querySelector('[data-testid="open-action-accept-title"]');
    const unmatchedSeat = unmatchedCard()?.querySelector('[data-testid="open-action-accept-seat"]');
    const unmatchedDue = unmatchedCard()?.querySelector('[data-testid="open-action-accept-due"]');
    expect(multiTitle).not.toBeNull();
    expect(multiSeatSelect).not.toBeNull();
    expect(multiDue).not.toBeNull();
    expect(unmatchedTitle).not.toBeNull();
    expect(unmatchedSeat).not.toBeNull();
    expect(unmatchedDue).not.toBeNull();
    expect(multiTitle?.id).not.toBe(unmatchedTitle?.id);
    expect(multiSeatSelect?.id).not.toBe(unmatchedSeat?.id);
    expect(multiDue?.id).not.toBe(unmatchedDue?.id);
    const optionValues = multiSeatSelect?.querySelectorAll('option').map((o) => o.value) ?? [];
    expect(optionValues).toEqual(['', SEAT_NAM_1.id, SEAT_NAM_2.id, SEAT_MINH.id, SEAT_LAN.id]);
    expect(optionValues).not.toContain(SEAT_ARCHIVED.id);
    expect(cards[2]?.querySelector('[data-testid="open-action-several-seats"]')).not.toBeNull();

    // Viewer role sees zero accept controls.
    await domHarness.teardownScopedDom();
    state.queryClient.clear();
    state.orgRole = 'viewer';
    const viewerContainer = await mountOpenActions('vi');
    await waitUntil(() => viewerContainer.querySelectorAll('[data-testid="open-action-card"]').length === 4, 'viewer cards');
    expect(viewerContainer.querySelector('[data-testid="open-action-accept-controls"]')).toBeNull();
    expect(viewerContainer.querySelector('[data-testid="open-action-quick-accept"]')).toBeNull();
    expect(viewerContainer.querySelector('[data-testid="open-action-accept-toggle"]')).toBeNull();
  });

  it('offers the 1-click task to a clean item only; a flagged or incomplete one shows its flags and goes through the form (#8857)', async () => {
    const idClean = '00000000-0000-4000-8000-000000000401';
    const idContact = '00000000-0000-4000-8000-000000000402';
    const idAsked = '00000000-0000-4000-8000-000000000403';
    const idUndated = '00000000-0000-4000-8000-000000000404';
    const flaggedResponse: OpenActionItemsResponse = {
      ...SAMPLE_RESPONSE,
      rows: [
        {
          id: idClean,
          meetingId: MEETING_ID_1,
          meetingTitle: 'Họp chốt báo giá',
          heldAt: '2026-12-02T02:00:00.000Z',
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
          updatedAt: '2026-12-02T03:00:00.000Z',
          positions: [SEAT_LAN],
          isRecorder: false,
        },
        {
          id: idContact,
          meetingId: MEETING_ID_1,
          meetingTitle: 'Họp chốt báo giá',
          heldAt: '2026-12-02T02:00:00.000Z',
          title: 'Gọi 0912345678 hỏi giá',
          who: 'Lan',
          whoUserId: USER_LAN,
          assigneeSeat: null,
          when: '20/12',
          whenDate: '2026-12-20',
          overdue: false,
          assigned: false,
          flags: ['contact_in_title'],
          clean: false,
          taskStatus: null,
          links: [],
          updatedAt: '2026-12-02T03:00:00.000Z',
          positions: [SEAT_LAN],
          isRecorder: false,
        },
        {
          id: idAsked,
          meetingId: MEETING_ID_1,
          meetingTitle: 'Họp chốt báo giá',
          heldAt: '2026-12-02T02:00:00.000Z',
          title: 'Hạn nộp báo cáo là khi nào',
          who: 'Lan',
          whoUserId: USER_LAN,
          assigneeSeat: null,
          when: '20/12',
          whenDate: '2026-12-20',
          overdue: false,
          assigned: false,
          flags: ['asked_aloud'],
          clean: false,
          taskStatus: null,
          links: [],
          updatedAt: '2026-12-02T03:00:00.000Z',
          positions: [SEAT_LAN],
          isRecorder: false,
        },
        {
          id: idUndated,
          meetingId: MEETING_ID_1,
          meetingTitle: 'Họp chốt báo giá',
          heldAt: '2026-12-02T02:00:00.000Z',
          title: 'Việc chưa có ngày',
          who: 'Lan',
          whoUserId: USER_LAN,
          assigneeSeat: null,
          when: '20/12',
          whenDate: null,
          overdue: false,
          assigned: false,
          flags: [],
          clean: false,
          taskStatus: null,
          links: [],
          updatedAt: '2026-12-02T03:00:00.000Z',
          positions: [SEAT_LAN],
          isRecorder: false,
        },
      ],
      totalOpen: 4,
      overdueCount: 0,
    };
    state.openHandler = async () => flaggedResponse;
    const container = await mountOpenActions('vi');
    await waitUntil(() => container.querySelectorAll('[data-testid="open-action-card"]').length === 4, '4 cards');
    const cards = container.querySelectorAll('[data-testid="open-action-card"]');
    const msgs = catalog('vi').meetings.openActions;

    // The clean item has the 1-click button; the others do not, and each asks for the form with the plain create-task label.
    expect(cards[0]?.querySelector('[data-testid="open-action-quick-accept"]')).not.toBeNull();
    for (const index of [1, 2, 3]) {
      expect(cards[index]?.querySelector('[data-testid="open-action-quick-accept"]'), `card ${index}`).toBeNull();
      expect(cards[index]?.querySelector('[data-testid="open-action-accept-toggle"]')?.textContent, `card ${index} toggle`).toBe(msgs.accept.createTask);
    }
    // The flags are shown as the meeting's own screen shows them.
    expect(cards[1]?.querySelector('[data-testid="open-action-flag-contact"]')?.textContent).toBe(msgs.flagContact);
    expect(cards[1]?.querySelector('[data-testid="open-action-flag-asked-aloud"]')).toBeNull();
    expect(cards[2]?.querySelector('[data-testid="open-action-flag-asked-aloud"]')?.textContent).toBe(msgs.flagAskedAloud);
    expect(cards[2]?.querySelector('[data-testid="open-action-flag-contact"]')).toBeNull();
    expect(cards[0]?.querySelector('[data-testid="open-action-flag-contact"]')).toBeNull();
    expect(cards[0]?.querySelector('[data-testid="open-action-flag-asked-aloud"]')).toBeNull();
    expect(cards[3]?.querySelector('[data-testid="open-action-flag-contact"]')).toBeNull();
  });

  it('handles inline form submit, AI-off/AI-on assignee suggestion, and stale accept error refresh (#8805)', async () => {
    const idUnmatched = '00000000-0000-4000-8000-000000000301';
    const singleUnmatchedResponse: OpenActionItemsResponse = {
      ...SAMPLE_RESPONSE,
      rows: [
        {
          id: idUnmatched,
          meetingId: MEETING_ID_2,
          meetingTitle: 'Họp triển khai',
          heldAt: '2026-12-04T02:00:00.000Z',
          title: 'Kiểm tra bảng giá',
          who: 'Anh Minh',
          whoUserId: null,
          assigneeSeat: null,
          when: '',
          whenDate: null,
          overdue: false,
          assigned: false,
          flags: [],
          clean: false,
          taskStatus: null,
          links: [],
          updatedAt: '2026-12-04T05:00:00.000Z',
          positions: [],
          isRecorder: false,
        },
      ],
      totalOpen: 1,
      overdueCount: 0,
    };

    // AI off: inline form works completely without showing the {gm} assignee suggestion button.
    state.openHandler = async () => singleUnmatchedResponse;
    state.aiMeter = { ...OK_METER, aiOn: false, state: 'none', percent: null };
    const offContainer = await mountOpenActions('en');
    await waitUntil(() => offContainer.querySelector('[data-testid="open-action-accept-toggle"]') !== null, 'ai-off toggle');
    await act(async () => {
      const toggle = offContainer.querySelector('[data-testid="open-action-accept-toggle"]');
      if (toggle) clickNode(toggle);
      await flushAsync();
    });
    expect(offContainer.querySelector('[data-testid="open-action-accept-form"]')).not.toBeNull();
    expect(offContainer.querySelector('[data-testid="open-action-ask-assignee"]')).toBeNull();
    await domHarness.teardownScopedDom();

    // AI on: clicking Ask {gm} preselects the single suggested seat, and DRAFT_STALE refreshes + resyncs the form title.
    state.queryClient.clear();
    state.aiMeter = OK_METER;
    let openVersion = 0;
    state.openHandler = async () => {
      if (openVersion === 0) return singleUnmatchedResponse;
      return {
        ...singleUnmatchedResponse,
        rows: [
          {
            ...singleUnmatchedResponse.rows[0]!,
            title: 'Kiểm tra bảng giá [đã che]',
            updatedAt: '2026-12-04T06:00:00.000Z',
          },
        ],
      };
    };
    state.assigneeSuggestHandler = async () => ({
      state: 'suggested',
      suggestion: { userId: USER_MINH, name: 'Anh Minh', source: 'member', positions: [SEAT_MINH] },
      errorCode: null,
    });
    state.acceptHandler = async () => {
      openVersion = 1;
      throw new Error('DRAFT_STALE');
    };
    const onContainer = await mountOpenActions('vi');
    await waitUntil(() => onContainer.querySelector('[data-testid="open-action-accept-toggle"]') !== null, 'ai-on toggle');
    await act(async () => {
      const toggle = onContainer.querySelector('[data-testid="open-action-accept-toggle"]');
      if (toggle) clickNode(toggle);
      await flushAsync();
    });
    await waitUntil(() => onContainer.querySelector('[data-testid="open-action-ask-assignee"]') !== null, 'ask assignee button');

    await act(async () => {
      const askBtn = onContainer.querySelector('[data-testid="open-action-ask-assignee"]');
      if (askBtn) clickNode(askBtn);
      await flushAsync();
    });
    await waitUntil(() => onContainer.querySelector('[data-testid="open-action-assignee-suggestion"]') !== null, 'suggestion shown');
    expect(state.assigneeSuggestCalls).toEqual([{ itemId: idUnmatched }]);

    const seatSelect = onContainer.querySelector('[data-testid="open-action-accept-seat"]');
    expect(seatSelect?.options.find((o) => o.value === SEAT_MINH.id)?.selected).toBe(true);

    const openCallsBeforeError = state.openCalls.length;
    const form = onContainer.querySelector('[data-testid="open-action-accept-form"]');
    await act(async () => {
      form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(state.acceptCalls).toEqual([
      {
        itemId: idUnmatched,
        confirmed: true,
        title: 'Kiểm tra bảng giá',
        due: null,
        positionId: SEAT_MINH.id,
        basedOn: '2026-12-04T05:00:00.000Z',
      },
    ]);
    await waitUntil(() => onContainer.querySelector('[data-testid="open-action-accept-error"]') !== null, 'error text shown');
    expect(onContainer.querySelector('[data-testid="open-action-accept-error"]')?.textContent).toContain('DRAFT_STALE');
    await waitUntil(() => state.openCalls.length > openCallsBeforeError, 'openList refreshed after stale error');
    await waitUntil(
      () => onContainer.querySelector('[data-testid="open-action-accept-title"]')?.value === 'Kiểm tra bảng giá [đã che]',
      'form title resynced to fresh redacted title',
    );
    expect(onContainer.querySelector('[data-testid="open-action-assignee-suggestion"]')).toBeNull();
  });
  // #8899: one button that works with AI off too, asks with the filters the tab shows, answers in a polite panel, and drops the answer when the filters change.
  it('has one "what to do first" button, with AI off too, that asks with the tab filters and shows the answer in a polite panel until the filters change (#8899)', async () => {
    const [first, second] = SAMPLE_RESPONSE.rows as [OpenActionItemsResponse['rows'][number], OpenActionItemsResponse['rows'][number]];
    const pickOf = (row: typeof first, reason: string | null) => ({
      id: row.id,
      meetingId: row.meetingId,
      meetingTitle: row.meetingTitle,
      heldAt: row.heldAt,
      title: row.title,
      whenDate: row.whenDate,
      overdue: row.overdue,
      assigned: row.assigned,
      reason,
    });
    state.focusHandler = async () => ({ by: 'vy', why: null, picks: [pickOf(first, 'Quá hạn.'), pickOf(second, 'Chưa giao cho ai.')], rows: 2, offered: 2, more: false, dropped: 0 });
    // AI off: the button is there all the same, and its answer is the code order.
    state.aiMeter = { ...OK_METER, aiOn: false, state: 'none', percent: null };
    const container = await mountOpenActions('vi');
    await waitUntil(() => container.querySelector('[data-testid="open-focus-run"]') !== null, 'focus button with AI off');
    expect(container.querySelectorAll('[data-testid="open-focus-run"]')).toHaveLength(1);
    const button = container.querySelector('[data-testid="open-focus-run"]');
    expect(button?.textContent).toContain(catalog('vi').meetings.openFocus.submit);
    expect(button?.getAttribute('type')).toBe('button');
    expect(button?.className).toContain('max-md:min-h-11');
    expect(button?.getAttribute('aria-controls')).toBe(container.querySelector('[data-testid="open-focus-region"]')?.getAttribute('id'));
    expect(button?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="open-focus-live"]')?.getAttribute('aria-live')).toBe('polite');
    expect(container.querySelector('[data-testid="open-focus-region"]')?.getAttribute('aria-live')).toBeNull();
    expect(container.querySelector('[data-testid="open-focus-panel"]')).toBeNull();
    expect(state.focusCalls).toEqual([]);

    await act(async () => {
      if (button) clickNode(button);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="open-focus-panel"]') !== null, 'focus panel');
    // The tab has no filter yet, so the ask is empty; the server reads the first rows of the same list.
    expect(state.focusCalls).toEqual([{}]);
    const picks = container.querySelectorAll('[data-testid="open-focus-pick"]');
    expect(picks).toHaveLength(2);
    expect(picks[0]?.textContent).toContain(first.title);
    expect(picks[0]?.textContent).toContain('Quá hạn.');
    expect(container.querySelectorAll('[data-testid="open-focus-meeting-link"]')[0]?.getAttribute('href')).toBe(`/acme/meetings/${first.meetingId}`);

    // A filter change drops the answer: it belongs to the filters it was made with. The next ask carries the new filter.
    const ownerSelect = container.querySelector('[data-testid="open-actions-owner-select"]');
    await act(async () => {
      if (ownerSelect) setSelectValue(ownerSelect, 'mine');
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="open-focus-panel"]') === null, 'panel dropped with the filters');
    await act(async () => {
      const again = container.querySelector('[data-testid="open-focus-run"]');
      if (again) clickNode(again);
      await flushAsync();
    });
    await waitUntil(() => state.focusCalls.length === 2, 'second ask');
    expect(state.focusCalls[1]).toEqual({ ownerScope: 'mine' });
  });

  it('shows no "what to do first" button when the list has no row', async () => {
    state.openHandler = async () => ({ ...SAMPLE_RESPONSE, rows: [], totalOpen: 0, overdueCount: 0 });
    const container = await mountOpenActions('vi');
    await waitUntil(() => container.querySelector('[data-testid="open-actions-region"]')?.textContent.includes(catalog('vi').meetings.openActions.none) === true, 'empty list');
    expect(container.querySelector('[data-testid="open-focus-run"]')).toBeNull();
  });

  it('shows bulk accept only for >= 2 clean single-seat items, requires ConfirmDialog, runs sequentially with basedOn, and guards double-submit (#8912)', async () => {
    const idClean1 = '00000000-0000-4000-8000-000000000501';
    const idClean2 = '00000000-0000-4000-8000-000000000502';
    const idFlagged = '00000000-0000-4000-8000-000000000503';
    const idMulti = '00000000-0000-4000-8000-000000000504';
    const idAssigned = '00000000-0000-4000-8000-000000000505';
    const idBlankTitle = '00000000-0000-4000-8000-000000000506';

    const mixedResponse: OpenActionItemsResponse = {
      ...SAMPLE_RESPONSE,
      rows: [
        {
          id: idClean1,
          meetingId: MEETING_ID_1,
          meetingTitle: 'Họp tuần 1',
          heldAt: '2026-12-01T02:00:00.000Z',
          title: 'Gửi hợp đồng bản chính',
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
          savedTodo: null,
          isRecorder: false,
        },
        {
          id: idClean2,
          meetingId: MEETING_ID_2,
          meetingTitle: 'Họp tuần 2',
          heldAt: '2026-12-02T02:00:00.000Z',
          title: 'Xác nhận lịch triển khai',
          who: 'Minh',
          whoUserId: USER_MINH,
          assigneeSeat: null,
          when: '22/12',
          whenDate: '2026-12-22',
          overdue: false,
          assigned: false,
          flags: [],
          clean: true,
          taskStatus: null,
          links: [],
          updatedAt: '2026-12-02T03:00:00.000Z',
          positions: [SEAT_MINH],
          savedTodo: null,
          isRecorder: false,
        },
        {
          id: idFlagged,
          meetingId: MEETING_ID_1,
          meetingTitle: 'Họp tuần 1',
          heldAt: '2026-12-01T02:00:00.000Z',
          title: 'Gọi 0912345678 chốt giá',
          who: 'Lan',
          whoUserId: USER_LAN,
          assigneeSeat: null,
          when: '20/12',
          whenDate: '2026-12-20',
          overdue: false,
          assigned: false,
          flags: ['contact_in_title'],
          clean: false,
          taskStatus: null,
          links: [],
          updatedAt: '2026-12-01T03:00:00.000Z',
          positions: [SEAT_LAN],
          savedTodo: null,
          isRecorder: false,
        },
        {
          id: idMulti,
          meetingId: MEETING_ID_2,
          meetingTitle: 'Họp tuần 2',
          heldAt: '2026-12-02T02:00:00.000Z',
          title: 'Chốt đào tạo đội kinh doanh',
          who: 'Nam',
          whoUserId: USER_NAM,
          assigneeSeat: null,
          when: '23/12',
          whenDate: '2026-12-23',
          overdue: false,
          assigned: false,
          flags: [],
          clean: false,
          taskStatus: null,
          links: [],
          updatedAt: '2026-12-02T03:00:00.000Z',
          positions: [SEAT_NAM_1, SEAT_NAM_2],
          savedTodo: null,
          isRecorder: false,
        },
        {
          id: idAssigned,
          meetingId: MEETING_ID_1,
          meetingTitle: 'Họp tuần 1',
          heldAt: '2026-12-01T02:00:00.000Z',
          title: 'Việc đã giao từ trước',
          who: 'Lan',
          whoUserId: USER_LAN,
          assigneeSeat: SEAT_LAN.title,
          when: '18/12',
          whenDate: '2026-12-18',
          overdue: false,
          assigned: true,
          flags: [],
          clean: false,
          taskStatus: 'todo',
          links: [],
          updatedAt: '2026-12-01T03:00:00.000Z',
          isRecorder: false,
        },
        {
          id: idBlankTitle,
          meetingId: MEETING_ID_2,
          meetingTitle: 'Họp tuần 2',
          heldAt: '2026-12-02T02:00:00.000Z',
          title: '   ',
          who: 'Lan',
          whoUserId: USER_LAN,
          assigneeSeat: null,
          when: '24/12',
          whenDate: '2026-12-24',
          overdue: false,
          assigned: false,
          flags: [],
          clean: true,
          taskStatus: null,
          links: [],
          updatedAt: '2026-12-02T03:00:00.000Z',
          positions: [SEAT_LAN],
          savedTodo: null,
          isRecorder: false,
        },
      ],
      totalOpen: 6,
      overdueCount: 0,
    };

    // Only 1 clean row: bulk button is hidden.
    state.openHandler = async () => ({ ...mixedResponse, rows: [mixedResponse.rows[0]!, mixedResponse.rows[2]!] });
    const oneCleanContainer = await mountOpenActions('vi');
    await waitUntil(() => oneCleanContainer.querySelectorAll('[data-testid="open-action-card"]').length === 2, '2 cards');
    expect(oneCleanContainer.querySelector('[data-testid="open-actions-bulk-accept"]')).toBeNull();
    await domHarness.teardownScopedDom();

    // Viewer role with >= 2 clean rows: bulk button is hidden.
    state.queryClient.clear();
    state.orgRole = 'viewer';
    state.openHandler = async () => mixedResponse;
    const viewerContainer = await mountOpenActions('vi');
    await waitUntil(() => viewerContainer.querySelectorAll('[data-testid="open-action-card"]').length === 6, 'viewer 6 cards');
    expect(viewerContainer.querySelector('[data-testid="open-actions-bulk-accept"]')).toBeNull();
    await domHarness.teardownScopedDom();

    // Member role with 2 clean rows out of 6: shows count 2, cancels cleanly, then runs sequentially on confirm.
    state.queryClient.clear();
    state.orgRole = 'member';
    const firstGate: { release: null | (() => void) } = { release: null };
    state.acceptHandler = async (payload) => {
      if (payload.itemId === idClean1) {
        await new Promise<void>((resolve) => {
          firstGate.release = resolve;
        });
      }
      return { itemId: String(payload.itemId), taskId: `task-${String(payload.itemId)}` };
    };
    const container = await mountOpenActions('vi');
    await waitUntil(() => container.querySelector('[data-testid="open-actions-bulk-accept"]') !== null, 'bulk accept button');
    const bulkBtn = container.querySelector('[data-testid="open-actions-bulk-accept"]');
    expect(bulkBtn?.textContent).toBe('Tạo đồng loạt 2 việc khớp sẵn');
    expect(container.querySelector('[data-testid="confirm-dialog-content"]')).toBeNull();

    // Open ConfirmDialog and click Cancel -> zero accept calls.
    await act(async () => {
      if (bulkBtn) clickNode(bulkBtn);
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="confirm-dialog-title"]')?.textContent).toBe('Tạo 2 nhiệm vụ từ việc khớp sẵn?');
    expect(container.querySelector('[data-testid="confirm-dialog-description"]')?.textContent).toContain('2');
    await act(async () => {
      const cancelBtn = container.querySelector('[data-testid="confirm-dialog-cancel"]');
      if (cancelBtn) clickNode(cancelBtn);
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="confirm-dialog-content"]')).toBeNull();
    expect(state.acceptCalls).toEqual([]);

    // Re-open ConfirmDialog and click Confirm -> item 1 starts, item 2 waits (strict sequential), button disabled while running.
    const openCallsBefore = state.openCalls.length;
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
    expect(state.acceptCalls).toHaveLength(1);
    expect(state.acceptCalls[0]?.itemId).toBe(idClean1);
    // Trigger is disabled during in-flight bulk run (double-submit guard).
    expect(container.querySelector('[data-testid="open-actions-bulk-accept"]')?.disabled).toBe(true);

    // Release item 1 -> item 2 runs next, toast appears, openList invalidates.
    await act(async () => {
      firstGate.release?.();
      await flushAsync();
    });
    expect(state.acceptCalls).toEqual([
      {
        itemId: idClean1,
        confirmed: true,
        title: 'Gửi hợp đồng bản chính',
        due: '2026-12-20',
        positionId: SEAT_LAN.id,
        basedOn: '2026-12-01T03:00:00.000Z',
      },
      {
        itemId: idClean2,
        confirmed: true,
        title: 'Xác nhận lịch triển khai',
        due: '2026-12-22',
        positionId: SEAT_MINH.id,
        basedOn: '2026-12-02T03:00:00.000Z',
      },
    ]);
    await waitUntil(() => state.openCalls.length > openCallsBefore, 'openList invalidated after bulk accept');
    expect(currentToasts().at(-1)).toMatchObject({
      tone: 'success',
      message: 'Đã tạo 2 nhiệm vụ từ việc khớp sẵn.',
    });
  });

  it('handles partial DRAFT_STALE and ACTION_ITEM_ACCEPTED conflicts in bulk accept without aborting remaining rows (#8912)', async () => {
    const idA = '00000000-0000-4000-8000-000000000601';
    const idB = '00000000-0000-4000-8000-000000000602';
    const idC = '00000000-0000-4000-8000-000000000603';
    const makeCleanRow = (id: string, title: string, updatedAt: string) => ({
      id,
      meetingId: MEETING_ID_1,
      meetingTitle: 'Họp giao ban',
      heldAt: '2026-12-03T02:00:00.000Z',
      title,
      who: 'Lan',
      whoUserId: USER_LAN,
      assigneeSeat: null,
      when: '20/12',
      whenDate: '2026-12-20',
      overdue: false,
      assigned: false,
      flags: [] as Array<'contact_in_title' | 'asked_aloud'>,
      clean: true,
      taskStatus: null,
      links: [],
      updatedAt,
      positions: [SEAT_LAN],
      savedTodo: null,
      isRecorder: false,
    });

    state.openHandler = async () => ({
      ...SAMPLE_RESPONSE,
      rows: [
        makeCleanRow(idA, 'Việc A bị sửa trước', '2026-12-03T03:00:00.000Z'),
        makeCleanRow(idB, 'Việc B hợp lệ', '2026-12-03T04:00:00.000Z'),
        makeCleanRow(idC, 'Việc C đã được nhận', '2026-12-03T05:00:00.000Z'),
      ],
      totalOpen: 3,
      overdueCount: 0,
    });
    state.acceptHandler = async (payload) => {
      if (payload.itemId === idA) throw Object.assign(new Error('stale'), { code: 'DRAFT_STALE' });
      if (payload.itemId === idC) throw Object.assign(new Error('accepted'), { code: 'ACTION_ITEM_ACCEPTED' });
      return { itemId: String(payload.itemId), taskId: '55555555-5555-4555-8555-555555555602' };
    };

    const container = await mountOpenActions('vi');
    await waitUntil(() => container.querySelector('[data-testid="open-actions-bulk-accept"]') !== null, 'bulk button for 3 rows');
    const openCallsBefore = state.openCalls.length;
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

    // All three were attempted sequentially; B succeeded despite A's DRAFT_STALE and C's ACTION_ITEM_ACCEPTED.
    expect(state.acceptCalls.map((c) => c.itemId)).toEqual([idA, idB, idC]);
    await waitUntil(() => state.openCalls.length > openCallsBefore, 'openList invalidated after partial bulk');
    expect(currentToasts().at(-1)).toMatchObject({
      tone: 'success',
      message: 'Đã tạo 1 nhiệm vụ, bỏ qua 2 việc đã thay đổi.',
    });
    await domHarness.teardownScopedDom();

    // All-skipped conflict case reports concise error toast in English.
    state.queryClient.clear();
    state.acceptCalls = [];
    for (const item of currentToasts()) dismissToast(item.id);
    state.openHandler = async () => ({
      ...SAMPLE_RESPONSE,
      rows: [
        makeCleanRow(idA, 'Action A', '2026-12-03T03:00:00.000Z'),
        makeCleanRow(idC, 'Action C', '2026-12-03T05:00:00.000Z'),
      ],
      totalOpen: 2,
      overdueCount: 0,
    });
    state.acceptHandler = async () => {
      throw Object.assign(new Error('stale'), { code: 'DRAFT_STALE' });
    };
    const enContainer = await mountOpenActions('en');
    await waitUntil(() => enContainer.querySelector('[data-testid="open-actions-bulk-accept"]') !== null, 'en bulk button');
    await act(async () => {
      const trigger = enContainer.querySelector('[data-testid="open-actions-bulk-accept"]');
      if (trigger) clickNode(trigger);
      await flushAsync();
    });
    await act(async () => {
      const confirmBtn = enContainer.querySelector('[data-testid="confirm-dialog-confirm"]');
      if (confirmBtn) clickNode(confirmBtn);
      await flushAsync();
    });
    expect(currentToasts().at(-1)).toMatchObject({
      tone: 'error',
      message: 'No tasks created (2 changed).',
    });
  });

  it('renders 1-click Timebox on unassigned rows when Notes is enabled (including AI off), and hides it for viewers, assigned rows, or Notes off (#8912, #8859)', async () => {
    const idAssigned = '00000000-0000-4000-8000-000000000701';
    const idUnscheduled = '00000000-0000-4000-8000-000000000702';
    const idScheduled = '00000000-0000-4000-8000-000000000703';
    const timeboxResponse: OpenActionItemsResponse = {
      ...SAMPLE_RESPONSE,
      rows: [
        {
          id: idAssigned,
          meetingId: MEETING_ID_1,
          meetingTitle: 'Họp chốt kế hoạch',
          heldAt: '2026-12-01T02:00:00.000Z',
          title: 'Việc đã thành nhiệm vụ nhóm',
          who: 'Lan',
          whoUserId: USER_LAN,
          assigneeSeat: SEAT_LAN.title,
          when: '20/12',
          whenDate: '2026-12-20',
          overdue: false,
          assigned: true,
          flags: [],
          clean: false,
          taskStatus: 'in_progress',
          links: [],
          updatedAt: '2026-12-01T02:00:00.000Z',
          isRecorder: false,
        },
        {
          id: idUnscheduled,
          meetingId: MEETING_ID_1,
          meetingTitle: 'Họp chốt kế hoạch',
          heldAt: '2026-12-02T02:00:00.000Z',
          title: 'Chuẩn bị tài liệu gửi khách',
          who: '',
          whoUserId: null,
          assigneeSeat: null,
          when: '22/12',
          whenDate: '2026-12-22',
          overdue: false,
          assigned: false,
          flags: [],
          clean: false,
          taskStatus: null,
          links: [],
          updatedAt: '2026-12-02T02:00:00.000Z',
          positions: [],
          savedTodo: null,
          isRecorder: false,
        },
        {
          id: idScheduled,
          meetingId: MEETING_ID_2,
          meetingTitle: 'Họp kỹ thuật',
          heldAt: '2026-12-03T02:00:00.000Z',
          title: 'Kiểm thử bản phát hành',
          who: 'Lan',
          whoUserId: USER_LAN,
          assigneeSeat: null,
          when: '08/06',
          whenDate: '2027-06-08',
          overdue: false,
          assigned: false,
          flags: [],
          clean: true,
          taskStatus: null,
          links: [],
          updatedAt: '2026-12-03T02:00:00.000Z',
          positions: [SEAT_LAN],
          isRecorder: false,
          savedTodo: {
            actionItemId: idScheduled,
            todoId: '33333333-3333-4333-8333-333333333333',
            revision: 2,
            status: 'open',
            dueOn: '2027-06-08',
            dueTime: '09:30',
            durationMinutes: 60,
            timeZone: 'Asia/Ho_Chi_Minh',
            calendarEventId: '44444444-4444-4444-8444-444444444444',
          },
        },
      ],
      totalOpen: 3,
      overdueCount: 0,
    };

    // Notes enabled + AI off: unassigned rows render Timebox (trigger + scheduled badge & calendar deep-link); assigned row NEVER renders Timebox.
    state.openHandler = async () => timeboxResponse;
    state.aiMeter = { ...OK_METER, aiOn: false, state: 'none', percent: null };
    const aiOffContainer = await mountOpenActions('vi');
    await waitUntil(() => aiOffContainer.querySelectorAll('[data-testid="open-action-card"]').length === 3, '3 cards (AI off)');
    await waitUntil(() => aiOffContainer.querySelector('[data-testid="timebox-action-item-trigger"]') !== null, 'timebox trigger');

    const cards = aiOffContainer.querySelectorAll('[data-testid="open-action-card"]');
    expect(aiOffContainer.querySelector('[data-testid="open-actions-ask-toggle"]')).toBeNull();
    // Assigned card: zero Timebox controls (#8859).
    expect(cards[0]?.querySelector('[data-testid="timebox-action-item-trigger"]')).toBeNull();
    expect(cards[0]?.querySelector('[data-testid="timebox-action-item-badge"]')).toBeNull();
    // Unassigned unscheduled card: Timebox trigger rendered.
    expect(cards[1]?.querySelector('[data-testid="timebox-action-item-trigger"]')).not.toBeNull();
    // Unassigned scheduled card: Timebox badge + My Work Calendar link rendered.
    expect(cards[2]?.querySelector('[data-testid="timebox-action-item-badge"]')?.textContent).toContain('09:30');
    expect(cards[2]?.querySelector('[data-testid="timebox-action-item-open-calendar"]')?.getAttribute('href')).toBe(
      '/acme/my-work?view=calendar&day=2027-06-08',
    );
    await domHarness.teardownScopedDom();

    // Viewer role: zero Timebox controls.
    state.queryClient.clear();
    state.orgRole = 'viewer';
    const viewerContainer = await mountOpenActions('vi');
    await waitUntil(() => viewerContainer.querySelectorAll('[data-testid="open-action-card"]').length === 3, '3 viewer cards');
    expect(viewerContainer.querySelector('[data-testid="timebox-action-item-trigger"]')).toBeNull();
    expect(viewerContainer.querySelector('[data-testid="timebox-action-item-badge"]')).toBeNull();
    await domHarness.teardownScopedDom();

    // Notes module disabled: zero Timebox controls, while accept controls still appear on unassigned rows.
    state.queryClient.clear();
    state.orgRole = 'member';
    state.modules = ['kernel', 'crm', 'projects', 'meetings'];
    setOrgModules(null);
    const notesOffContainer = await mountOpenActions('vi');
    await waitUntil(() => notesOffContainer.querySelectorAll('[data-testid="open-action-accept-controls"]').length === 2, '2 accept controls with notes off');
    expect(notesOffContainer.querySelector('[data-testid="timebox-action-item-trigger"]')).toBeNull();
    expect(notesOffContainer.querySelector('[data-testid="timebox-action-item-badge"]')).toBeNull();
  });

  it('groups loaded rows by meeting or owner deterministically and preserves pagination (#8981)', async () => {
    const baseRow = (over: Partial<OpenActionItemRow>): OpenActionItemRow => ({
      id: '00000000-0000-4000-8000-000000000801',
      meetingId: MEETING_ID_1,
      meetingTitle: 'Họp tuần 1',
      heldAt: '2026-12-01T02:00:00.000Z',
      title: 'Việc mẫu',
      who: '',
      whoUserId: null,
      assigneeSeat: null,
      when: '',
      whenDate: null,
      overdue: false,
      assigned: false,
      flags: [],
      clean: false,
      taskStatus: null,
      links: [],
      isRecorder: false,
      ...over,
    });
    const rows: OpenActionItemRow[] = [
      baseRow({
        id: '00000000-0000-4000-8000-000000000801',
        meetingId: MEETING_ID_1,
        meetingTitle: 'Họp chốt báo giá',
        heldAt: '2026-12-01T02:00:00.000Z',
        title: 'Gửi hợp đồng bản chính',
        who: 'Lan',
        whoUserId: USER_LAN,
        overdue: true,
        isRecorder: true,
      }),
      baseRow({
        id: '00000000-0000-4000-8000-000000000802',
        meetingId: MEETING_ID_2,
        meetingTitle: 'Họp triển khai',
        heldAt: '2026-12-03T02:00:00.000Z',
        title: 'Chốt lịch đào tạo',
        who: 'Anh Minh',
        isRecorder: false,
      }),
      baseRow({
        id: '00000000-0000-4000-8000-000000000803',
        meetingId: MEETING_ID_1,
        meetingTitle: 'Họp chốt báo giá',
        heldAt: '2026-12-01T02:00:00.000Z',
        title: 'Kiểm tra điều khoản thanh toán',
        isRecorder: true,
      }),
      baseRow({
        id: '00000000-0000-4000-8000-000000000804',
        meetingId: MEETING_ID_2,
        meetingTitle: 'Họp triển khai',
        heldAt: '2026-12-03T02:00:00.000Z',
        title: 'Bàn giao ghế trống',
        assigneeSeat: 'Kế toán kho',
        isRecorder: false,
      }),
    ];

    const byMeeting = groupOpenActionsByMeeting(rows);
    expect(byMeeting.map((g) => [g.meetingId, g.rows.length, g.isRecorder])).toEqual([
      [MEETING_ID_1, 2, true],
      [MEETING_ID_2, 2, false],
    ]);
    const byOwner = groupOpenActionsByOwner(
      rows,
      [{ userId: USER_LAN, displayName: 'Chị Lan', email: 'lan@example.com' }],
      'Chưa xác định người phụ trách',
    );
    expect(byOwner.map((g) => [g.label, g.rows.length, g.unassigned])).toEqual([
      ['Chị Lan', 1, false],
      ['Anh Minh', 1, false],
      ['Chưa xác định người phụ trách', 1, true],
      ['Kế toán kho', 1, false],
    ]);
    expect(meetingOpenAgendaTitles(rows, MEETING_ID_1)).toEqual([
      'Gửi hợp đồng bản chính',
      'Kiểm tra điều khoản thanh toán',
    ]);

    state.openHandler = async (input) => ({
      ...SAMPLE_RESPONSE,
      rows: input.offset === 30 ? [rows[1]!] : rows,
      hasMore: input.offset !== 30,
      totalOpen: 5,
      overdueCount: 1,
    });

    const container = await mountOpenActions('vi');
    await waitUntil(() => container.querySelectorAll('[data-testid="open-action-card"]').length === 4, '4 flat cards');
    const callsAfterLoad = state.openCalls.length;
    const groupSelect = container.querySelector('[data-testid="open-actions-group-select"]');
    expect(groupSelect).not.toBeNull();
    expect(groupSelect?.parentNode?.className).toContain('w-full');

    // Switch to meeting grouping without extra server queries.
    await act(async () => {
      if (groupSelect) setSelectValue(groupSelect, 'meeting');
      await flushAsync();
    });
    expect(state.openCalls).toHaveLength(callsAfterLoad);
    const meetingGroups = container.querySelectorAll('[data-testid="open-actions-meeting-group"]');
    expect(meetingGroups).toHaveLength(2);
    expect(meetingGroups[0]?.querySelector('[data-testid="open-actions-group-meeting-link"]')?.getAttribute('href')).toBe(
      `/acme/meetings/${MEETING_ID_1}`,
    );
    expect(meetingGroups[0]?.querySelector('[data-testid="open-actions-group-meeting-link"]')?.className).toContain('max-md:min-h-11');
    expect(meetingGroups[0]?.querySelector('[data-testid="open-actions-group-date"]')).not.toBeNull();
    expect(meetingGroups[0]?.querySelector('[data-testid="open-actions-group-count"]')?.textContent).toBe('2 việc mở');
    expect(meetingGroups[0]?.querySelector('[data-testid="open-actions-group-overdue"]')?.textContent).toBe('1 quá hạn');
    expect(meetingGroups[1]?.querySelector('[data-testid="open-actions-group-overdue"]')).toBeNull();

    // Pagination stays active while grouped and preserves grouping across page turns.
    const nextBtn = container.querySelectorAll('button').find((b) => b.textContent.trim() === catalog('vi').meetings.openActions.next);
    expect(nextBtn).toBeDefined();
    expect(nextBtn?.disabled).toBe(false);
    await act(async () => {
      if (nextBtn) clickNode(nextBtn);
      await flushAsync();
    });
    expect(state.openCalls.at(-1)).toMatchObject({ offset: 30 });
    expect(container.querySelector('[data-testid="open-actions-grouped-meeting"]')).not.toBeNull();

    // Switch to owner grouping on loaded page.
    const callsOnPage2 = state.openCalls.length;
    await act(async () => {
      if (groupSelect) setSelectValue(groupSelect, 'owner');
      await flushAsync();
    });
    expect(state.openCalls).toHaveLength(callsOnPage2);
    expect(container.querySelectorAll('[data-testid="open-actions-owner-group"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="open-actions-group-owner-name"]')?.textContent).toBe('Anh Minh');
  });

  it('gates 1-click follow-up scheduling to recorders, opens Dialog lazily, and copies open items on empty schedule (#8981)', async () => {
    const rows: OpenActionItemRow[] = [
      {
        id: '00000000-0000-4000-8000-000000000901',
        meetingId: MEETING_ID_1,
        meetingTitle: 'Họp giao ban tuần',
        heldAt: '2026-12-01T02:00:00.000Z',
        title: 'Gửi báo giá khách A',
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
        isRecorder: true,
      },
      {
        id: '00000000-0000-4000-8000-000000000902',
        meetingId: MEETING_ID_2,
        meetingTitle: 'Họp kỹ thuật',
        heldAt: '2026-12-03T02:00:00.000Z',
        title: 'Kiểm tra tải máy chủ',
        who: '',
        whoUserId: null,
        assigneeSeat: null,
        when: '',
        whenDate: null,
        overdue: false,
        assigned: false,
        flags: [],
        clean: false,
        taskStatus: null,
        links: [],
        positions: [],
        isRecorder: false,
      },
    ];
    state.aiMeter = { ...OK_METER, aiOn: false, state: 'none', percent: null };
    state.openHandler = async () => ({
      ...SAMPLE_RESPONSE,
      rows,
      totalOpen: 2,
      overdueCount: 0,
    });

    const container = await mountOpenActions('vi');
    await waitUntil(() => container.querySelectorAll('[data-testid="open-action-card"]').length === 2, '2 cards');
    // Zero eager sensitive meetings.next.status calls before explicit human click.
    expect(state.nextStatusCalls).toEqual([]);

    // In flat mode, only recorder row shows the 1-click follow-up trigger.
    const cardTriggers = container.querySelectorAll('[data-testid="open-action-schedule-followup"]');
    expect(cardTriggers).toHaveLength(1);
    expect(cardTriggers[0]?.getAttribute('data-meeting-id')).toBe(MEETING_ID_1);
    expect(cardTriggers[0]?.className).toContain('max-md:min-h-11');

    // Switch to meeting grouping: trigger moves cleanly to the recorder's meeting group header.
    const groupSelect = container.querySelector('[data-testid="open-actions-group-select"]');
    await act(async () => {
      if (groupSelect) setSelectValue(groupSelect, 'meeting');
      await flushAsync();
    });
    expect(container.querySelectorAll('[data-testid="open-action-schedule-followup"]')).toHaveLength(0);
    const headerTriggers = container.querySelectorAll('[data-testid="open-actions-schedule-followup"]');
    expect(headerTriggers).toHaveLength(1);
    expect(headerTriggers[0]?.getAttribute('data-meeting-id')).toBe(MEETING_ID_1);

    // Click follow-up trigger -> Dialog opens and loads MeetingNextMeeting.
    await act(async () => {
      if (headerTriggers[0]) clickNode(headerTriggers[0]);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="meeting-next"]') !== null, 'meeting-next inside dialog');
    expect(state.nextStatusCalls).toEqual([{ meetingId: MEETING_ID_1 }]);
    expect(container.querySelector('[data-testid="open-actions-followup-dialog"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="next-add"]')).not.toBeNull();

    // Close dialog via footer close button.
    await act(async () => {
      const closeBtn = container.querySelector('[data-testid="open-actions-followup-close"]');
      if (closeBtn) clickNode(closeBtn);
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="open-actions-followup-dialog"]')).toBeNull();

    // Empty candidates + suggestions: renders graceful fallback + copies plain open-items bullets.
    const copiedTexts: string[] = [];
    vi.stubGlobal('navigator', {
      clipboard: {
        writeText: async (text: string) => {
          copiedTexts.push(text);
        },
      },
    });
    try {
      state.nextStatusHandler = async ({ meetingId }) => ({
        meetingId,
        candidates: [],
        suggestions: [],
        startMinute: 540,
        lengthMinutes: 60,
        title: 'Họp tiếp: Họp giao ban tuần',
        agenda: [],
      });
      await act(async () => {
        const trigger = container.querySelector('[data-testid="open-actions-schedule-followup"]');
        if (trigger) clickNode(trigger);
        await flushAsync();
      });
      await waitUntil(() => container.querySelector('[data-testid="meeting-next-empty"]') !== null, 'empty schedule state');
      expect(container.querySelector('[data-testid="next-fallback-agenda"]')?.textContent).toContain('Gửi báo giá khách A');

      await act(async () => {
        const copyBtn = container.querySelector('[data-testid="next-copy-open-items"]');
        if (copyBtn) clickNode(copyBtn);
        await flushAsync();
      });
      expect(copiedTexts).toEqual([
        'Họp tiếp: Họp giao ban tuần\n\nChương trình: những việc còn dở\n- Gửi báo giá khách A',
      ]);
      expect(container.querySelector('[data-testid="next-fallback-state"]')?.textContent).toBe(catalog('vi').meetings.next.copied);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('gating & pure helpers restrict bulk dismiss to unaccepted recorder rows (#9022)', () => {
    const base: OpenActionItemRow = {
      id: '00000000-0000-4000-8000-000000000951',
      meetingId: MEETING_ID_1,
      meetingTitle: 'Họp giao ban',
      heldAt: '2026-12-01T02:00:00.000Z',
      title: 'Gửi biên bản',
      who: '',
      whoUserId: null,
      assigneeSeat: null,
      when: '',
      whenDate: null,
      overdue: false,
      assigned: false,
      flags: [],
      clean: false,
      taskStatus: null,
      links: [],
      isRecorder: true,
    };
    expect(isBulkDismissEligible(base)).toBe(true);
    expect(isBulkDismissEligible({ ...base, isRecorder: false })).toBe(false);
    expect(isBulkDismissEligible({ ...base, assigned: true })).toBe(false);
    expect(isBulkDismissEligible({ ...base, isRecorder: false, assigned: true })).toBe(false);

    expect(isSkippableBulkDismissError({ code: 'ACTION_ITEM_DISMISSED' })).toBe(true);
    expect(isSkippableBulkDismissError({ code: 'ACTION_ITEM_ACCEPTED' })).toBe(true);
    expect(isSkippableBulkDismissError({ code: 'ACTION_ITEM_NOT_FOUND' })).toBe(true);
    expect(isSkippableBulkDismissError({ code: 'DRAFT_STALE' })).toBe(true);
    expect(isSkippableBulkDismissError({ code: 'FORBIDDEN' })).toBe(false);
    expect(isSkippableBulkAcceptError({ code: 'ACTION_ITEM_DISMISSED' })).toBe(true);
  });

  it('supports non-destructive bulk dismiss for eligible recorder rows with ConfirmDialog, 44px touch targets, VI+EN i18n, partial-conflict handling, and AI off (#9022)', async () => {
    const idRecOpenClean1 = '00000000-0000-4000-8000-000000000a01';
    const idRecOpenClean2 = '00000000-0000-4000-8000-000000000a02';
    const idRecAssigned = '00000000-0000-4000-8000-000000000a03';
    const idOtherOpen = '00000000-0000-4000-8000-000000000a04';

    const makeRow = (over: Partial<OpenActionItemRow> & { id: string; title: string }): OpenActionItemRow => ({
      meetingId: MEETING_ID_1,
      meetingTitle: 'Họp tuần 4',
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
      isRecorder: true,
      ...over,
    });

    const rows: OpenActionItemRow[] = [
      makeRow({ id: idRecOpenClean1, title: 'Việc ghi 1' }),
      makeRow({ id: idRecOpenClean2, title: 'Việc ghi 2' }),
      makeRow({ id: idRecAssigned, title: 'Việc đã nhận', assigned: true, clean: false, taskStatus: 'todo', positions: [] }),
      makeRow({ id: idOtherOpen, title: 'Việc người khác ghi', isRecorder: false, meetingId: MEETING_ID_2 }),
    ];

    state.aiMeter = { ...OK_METER, aiOn: false, state: 'none', percent: null };
    state.openHandler = async () => ({
      ...SAMPLE_RESPONSE,
      rows,
      totalOpen: 4,
      overdueCount: 0,
    });

    const viContainer = await mountOpenActions('vi');
    await waitUntil(() => viContainer.querySelectorAll('[data-testid="open-action-select"]').length === 2, 'only 2 eligible checkboxes');

    // Only unaccepted recorder rows render checkboxes, never accepted or non-recorder rows.
    const boxes = viContainer.querySelectorAll('[data-testid="open-action-select"]');
    expect(boxes.map((b) => b.getAttribute('data-item-id'))).toEqual([idRecOpenClean1, idRecOpenClean2]);
    for (const box of boxes) {
      expect(box.parentNode?.className).toContain('max-md:min-h-11');
      expect(box.parentNode?.className).toContain('max-md:min-w-11');
    }

    // Both bulk-accept and select-all-dismiss appear; bulk-dismiss stays hidden until at least one item is ticked.
    expect(viContainer.querySelector('[data-testid="open-actions-bulk-accept"]')).not.toBeNull();
    expect(viContainer.querySelector('[data-testid="open-actions-select-all-dismiss"]')).not.toBeNull();
    expect(viContainer.querySelector('[data-testid="open-actions-bulk-dismiss"]')).toBeNull();

    // Tick the two eligible rows one by one.
    await act(async () => {
      if (boxes[0]) clickNode(boxes[0]);
      await flushAsync();
    });
    const bulkDismissBtn1 = viContainer.querySelector('[data-testid="open-actions-bulk-dismiss"]');
    expect(bulkDismissBtn1?.textContent).toBe('Bỏ qua 1 việc');
    expect(bulkDismissBtn1?.className).toContain('max-md:min-h-11');

    await act(async () => {
      if (boxes[1]) clickNode(boxes[1]);
      await flushAsync();
    });
    const bulkDismissBtn2 = viContainer.querySelector('[data-testid="open-actions-bulk-dismiss"]');
    expect(bulkDismissBtn2?.textContent).toBe('Bỏ qua 2 việc');

    // Open ConfirmDialog and cancel -> 0 RPC calls.
    await act(async () => {
      if (bulkDismissBtn2) clickNode(bulkDismissBtn2);
      await flushAsync();
    });
    expect(viContainer.querySelector('[data-testid="confirm-dialog-title"]')?.textContent).toBe('Bỏ qua 2 việc cần làm?');
    expect(viContainer.querySelector('[data-testid="confirm-dialog-description"]')?.textContent).toContain('Ẩn 2 việc khỏi Việc tồn đọng');
    expect(viContainer.querySelector('[data-testid="confirm-dialog-description"]')?.textContent).toContain('biên bản họp');
    await act(async () => {
      const cancelBtn = viContainer.querySelector('[data-testid="confirm-dialog-cancel"]');
      if (cancelBtn) clickNode(cancelBtn);
      await flushAsync();
    });
    expect(state.dismissCalls).toEqual([]);
    expect(viContainer.querySelector('[data-testid="confirm-dialog-content"]')).toBeNull();

    // Re-open ConfirmDialog and confirm -> sequential RPCs, toast, invalidation, selection cleared.
    const openCallsBefore = state.openCalls.length;
    await act(async () => {
      const trigger = viContainer.querySelector('[data-testid="open-actions-bulk-dismiss"]');
      if (trigger) clickNode(trigger);
      await flushAsync();
    });
    await act(async () => {
      const confirmBtn = viContainer.querySelector('[data-testid="confirm-dialog-confirm"]');
      if (confirmBtn) clickNode(confirmBtn);
      await flushAsync();
    });
    expect(state.dismissCalls).toEqual([
      { itemId: idRecOpenClean1, confirmed: true },
      { itemId: idRecOpenClean2, confirmed: true },
    ]);
    await waitUntil(() => state.openCalls.length > openCallsBefore, 'openList invalidated after dismiss');
    expect(currentToasts().at(-1)).toMatchObject({
      tone: 'success',
      message: 'Đã bỏ qua 2 việc khỏi Việc tồn đọng.',
    });
    expect(viContainer.querySelector('[data-testid="open-actions-bulk-dismiss"]')).toBeNull();
    await domHarness.teardownScopedDom();

    // Viewer role hides all dismiss checkboxes and buttons even when rows mock isRecorder: true.
    state.queryClient.clear();
    state.orgRole = 'viewer';
    const viewerContainer = await mountOpenActions('vi');
    await waitUntil(() => viewerContainer.querySelectorAll('[data-testid="open-action-card"]').length === 4, '4 viewer cards');
    expect(viewerContainer.querySelectorAll('[data-testid="open-action-select"]')).toHaveLength(0);
    expect(viewerContainer.querySelector('[data-testid="open-actions-select-all-dismiss"]')).toBeNull();
    expect(viewerContainer.querySelector('[data-testid="open-actions-bulk-dismiss"]')).toBeNull();
    await domHarness.teardownScopedDom();

    // English locale + select-all + partial conflict handling + fatal stop on error.
    state.queryClient.clear();
    state.orgRole = 'member';
    state.dismissCalls = [];
    for (const item of currentToasts()) dismissToast(item.id);
    const idC = '00000000-0000-4000-8000-000000000a05';
    state.openHandler = async () => ({
      ...SAMPLE_RESPONSE,
      rows: [
        makeRow({ id: idRecOpenClean1, title: 'Dismiss 1' }),
        makeRow({ id: idRecOpenClean2, title: 'Already handled 2' }),
        makeRow({ id: idC, title: 'Dismiss 3' }),
      ],
      totalOpen: 3,
      overdueCount: 0,
    });
    state.dismissHandler = async (payload) => {
      if (payload.itemId === idRecOpenClean2) {
        throw Object.assign(new Error('already accepted'), { code: 'ACTION_ITEM_ACCEPTED' });
      }
      return { itemId: String(payload.itemId), dismissed: true as const };
    };
    const enContainer = await mountOpenActions('en');
    await waitUntil(() => enContainer.querySelector('[data-testid="open-actions-select-all-dismiss"]') !== null, 'en select all');
    await act(async () => {
      const selAll = enContainer.querySelector('[data-testid="open-actions-select-all-dismiss"]');
      if (selAll) clickNode(selAll);
      await flushAsync();
    });
    expect(enContainer.querySelector('[data-testid="open-actions-bulk-dismiss"]')?.textContent).toBe('Dismiss 3 items');
    await act(async () => {
      const trigger = enContainer.querySelector('[data-testid="open-actions-bulk-dismiss"]');
      if (trigger) clickNode(trigger);
      await flushAsync();
    });
    expect(enContainer.querySelector('[data-testid="confirm-dialog-title"]')?.textContent).toBe('Dismiss 3 action items?');
    expect(enContainer.querySelector('[data-testid="confirm-dialog-description"]')?.textContent).toContain('Meeting minutes and created tasks stay');
    await act(async () => {
      const confirmBtn = enContainer.querySelector('[data-testid="confirm-dialog-confirm"]');
      if (confirmBtn) clickNode(confirmBtn);
      await flushAsync();
    });
    expect(state.dismissCalls.map((c) => c.itemId)).toEqual([idRecOpenClean1, idRecOpenClean2, idC]);
    expect(currentToasts().at(-1)).toMatchObject({
      tone: 'success',
      message: 'Dismissed 2, skipped 1 changed items.',
    });
    await domHarness.teardownScopedDom();

    // Fatal FORBIDDEN stops subsequent calls and exposes bulk error.
    state.queryClient.clear();
    state.dismissCalls = [];
    for (const item of currentToasts()) dismissToast(item.id);
    state.dismissHandler = async (payload) => {
      if (payload.itemId === idRecOpenClean2) {
        throw Object.assign(new Error('Only the meeting recorder can dismiss its action items'), { code: 'FORBIDDEN' });
      }
      return { itemId: String(payload.itemId), dismissed: true as const };
    };
    const fatalContainer = await mountOpenActions('en');
    await waitUntil(() => fatalContainer.querySelector('[data-testid="open-actions-select-all-dismiss"]') !== null, 'fatal select all');
    await act(async () => {
      const selAll = fatalContainer.querySelector('[data-testid="open-actions-select-all-dismiss"]');
      if (selAll) clickNode(selAll);
      await flushAsync();
    });
    await act(async () => {
      const trigger = fatalContainer.querySelector('[data-testid="open-actions-bulk-dismiss"]');
      if (trigger) clickNode(trigger);
      await flushAsync();
    });
    await act(async () => {
      const confirmBtn = fatalContainer.querySelector('[data-testid="confirm-dialog-confirm"]');
      if (confirmBtn) clickNode(confirmBtn);
      await flushAsync();
    });
    expect(state.dismissCalls.map((c) => c.itemId)).toEqual([idRecOpenClean1, idRecOpenClean2]);
    expect(fatalContainer.querySelector('[data-testid="open-actions-bulk-error"]')).not.toBeNull();
    expect(currentToasts().at(-1)).toMatchObject({
      tone: 'error',
      message: 'Dismissed 1; stopped on error.',
    });
  });
});
