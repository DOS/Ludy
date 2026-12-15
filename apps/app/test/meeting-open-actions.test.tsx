// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM + SSR tests for MeetingOpenActions (#8773):
// summary counters, overdue highlights, owner/entity/overdue/text filters, LoadError recovery,
// full AI-off operation (hiding Vy toggle), and optional human-clicked Vy priority toggle opening MeetingAsk.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AskStatus, AssigneeAnswer, OpenActionItemsInput, OpenActionItemsResponse, OpenFocusAnswer } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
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
  orgRole: 'member' as 'owner' | 'admin' | 'member' | 'viewer',
  openCalls: [] as OpenActionItemsInput[],
  openHandler: null as null | ((input: OpenActionItemsInput) => Promise<OpenActionItemsResponse>),
  chartCalls: 0,
  chartPositions: [] as Array<{ id: string; title: string; status: string }>,
  acceptCalls: [] as Array<Record<string, unknown>>,
  acceptHandler: null as null | ((input: Record<string, unknown>) => Promise<{ itemId: string; taskId: string }>),
  assigneeStatus: { enabled: true } as { enabled: boolean } | null,
  assigneeSuggestCalls: [] as Array<{ itemId: string }>,
  assigneeSuggestHandler: null as null | ((input: { itemId: string }) => Promise<AssigneeAnswer>),
  askStatus: null as AskStatus | null,
  focusCalls: [] as Array<Record<string, unknown>>,
  focusHandler: null as null | (() => Promise<OpenFocusAnswer>),
  aiMeter: null as MockMeter | null,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'crm', 'projects', 'meetings'], aiEnabled: true }),
}));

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

const { MeetingOpenActions, EMPTY_OPEN_ACTIONS_FILTERS, canTurnNext, openActionsInput } = await import('../src/components/meeting-open-actions.tsx');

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
    state.assigneeStatus = { enabled: true };
    state.assigneeSuggestCalls = [];
    state.assigneeSuggestHandler = null;
    state.askStatus = ON_STATUS;
    state.aiMeter = OK_METER;
    state.focusCalls = [];
    state.focusHandler = null;
  });

  afterEach(async () => {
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

      for (const id of ['open-actions-owner', 'open-actions-party', 'open-actions-deal', 'open-actions-project']) {
        const select = container.querySelector(`#${id}`);
        expect(select).not.toBeNull();
        expect(select?.parentNode?.className).toContain('w-full');
      }
      await domHarness.teardownScopedDom();
    }
  });

  it('passes owner and entity filters to meetings.actionItems.openList and resets on clear', async () => {
    const container = await mountOpenActions('vi');
    await waitUntil(() => container.querySelectorAll('[data-testid="open-action-card"]').length === 2, 'initial cards');

    const ownerSelect = container.querySelector('#open-actions-owner');
    const partySelect = container.querySelector('#open-actions-party');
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
    await waitUntil(
      () => (container.querySelector(`#open-action-seat-${idMulti}`)?.querySelectorAll('option').length ?? 0) === 5,
      'chart seats hydrated in select',
    );
    expect(container.querySelector(`#open-action-title-${idMulti}`)).not.toBeNull();
    expect(container.querySelector(`#open-action-seat-${idMulti}`)).not.toBeNull();
    expect(container.querySelector(`#open-action-due-${idMulti}`)).not.toBeNull();
    expect(container.querySelector(`#open-action-title-${idUnmatched}`)).not.toBeNull();
    expect(container.querySelector(`#open-action-seat-${idUnmatched}`)).not.toBeNull();
    expect(container.querySelector(`#open-action-due-${idUnmatched}`)).not.toBeNull();

    const multiSeatSelect = container.querySelector(`#open-action-seat-${idMulti}`);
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

    const seatSelect = onContainer.querySelector(`#open-action-seat-${idUnmatched}`);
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
      () => onContainer.querySelector(`#open-action-title-${idUnmatched}`)?.value === 'Kiểm tra bảng giá [đã che]',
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
    expect(button?.getAttribute('aria-controls')).toBe(container.querySelector('[data-testid="open-focus-live"]')?.getAttribute('id'));
    expect(container.querySelector('[data-testid="open-focus-live"]')?.getAttribute('aria-live')).toBe('polite');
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
    const ownerSelect = container.querySelector('#open-actions-owner');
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
});
