// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM + SSR tests for MeetingOpenActions (#8773):
// summary counters, overdue highlights, owner/entity/overdue/text filters, LoadError recovery,
// full AI-off operation (hiding Vy toggle), and optional human-clicked Vy priority toggle opening MeetingAsk.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AskStatus, OpenActionItemsInput, OpenActionItemsResponse } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const PARTY_ID = '00000000-0000-4000-8000-0000000000a1';
const DEAL_ID = '00000000-0000-4000-8000-0000000000d1';
const PROJECT_ID = '00000000-0000-4000-8000-0000000000b1';
const MEETING_ID_1 = '00000000-0000-4000-8000-0000000000c1';
const MEETING_ID_2 = '00000000-0000-4000-8000-0000000000c2';
const USER_LAN = '11111111-1111-4111-8111-111111111111';

type MockMeter = { aiOn: boolean; state: 'none' | 'ok' | 'warn' | 'stop'; percent: number | null; scope: string | null; resetAt: string };

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  openCalls: [] as OpenActionItemsInput[],
  openHandler: null as null | ((input: OpenActionItemsInput) => Promise<OpenActionItemsResponse>),
  askStatus: null as AskStatus | null,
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
                    role: 'member',
                    members: [{ userId: USER_LAN, displayName: 'Chị Lan', email: 'lan@example.com' }],
                  };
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
          return async () => null;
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

const { MeetingOpenActions, EMPTY_OPEN_ACTIONS_FILTERS, openActionsInput } = await import('../src/components/meeting-open-actions.tsx');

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
    state.openCalls = [];
    state.openHandler = async () => SAMPLE_RESPONSE;
    state.askStatus = ON_STATUS;
    state.aiMeter = OK_METER;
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
      expect(links[0]?.getAttribute('href')).toBe(`/o/acme/meetings/${MEETING_ID_1}`);
      expect(links[1]?.getAttribute('href')).toBe(`/o/acme/meetings/${MEETING_ID_2}`);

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
});
