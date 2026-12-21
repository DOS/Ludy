// SPDX-License-Identifier: AGPL-3.0-only
// Web UpcomingAgenda pre-meeting prep integration tests (#9487):
// verifies real @orpc/tanstack-query key deduplication, invalidation parity with meeting-open-actions,
// zero-N+1 batched fetching, SmoothDisclosure toggling, and graceful degradation when disabled/errored.
import { readFileSync } from 'node:fs';
import { createORPCClient } from '@orpc/client';
import { RPCLink } from '@orpc/client/fetch';
import type { ContractRouterClient } from '@orpc/contract';
import { createTanstackQueryUtils } from '@orpc/tanstack-query';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgendaEvent, AgendaPrep, contract } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  calls: [] as string[],
  agendaList: { enabled: true, events: [] as AgendaEvent[] },
  prepResponse: { enabled: true, items: [] } as AgendaPrep,
  prepError: null as Error | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { createTanstackQueryUtils: makeUtils } = await import('@orpc/tanstack-query');
  state.client = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false } } });

  const makeProxy = (path: string[]): unknown =>
    new Proxy(
      async () => {
        const route = path.join('.');
        state.calls.push(route);
        if (route === 'meetings.agenda.list') return state.agendaList;
        if (route === 'calendar.providers') return ['google_calendar'];
        if (route === 'org.get') return { role: 'member', members: [] };
        if (route === 'meetings.agenda.prep') {
          if (state.prepError) throw state.prepError;
          return state.prepResponse;
        }
        return {};
      },
      {
        get: (_target, prop) => {
          if (typeof prop !== 'string' || prop === 'then' || prop === 'toJSON') return undefined;
          return makeProxy([...path, prop]);
        },
      },
    );

  return {
    orpc: makeUtils(makeProxy([]) as ContractRouterClient<typeof contract>),
    queryClient: state.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'crm', 'meetings'] }) }));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
    } & Record<string, unknown>) =>
      createElement(
        'a',
        {
          href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''),
          'data-params': JSON.stringify(params ?? {}),
          'data-search': JSON.stringify(search ?? {}),
          ...rest,
        },
        children,
      ),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { UpcomingAgenda } = await import('../src/components/meeting-agenda.tsx');

const makeEvent = (over: Partial<AgendaEvent> = {}): AgendaEvent => ({
  id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a10',
  title: 'Họp giao ban tuần',
  startsAt: '2026-12-17T03:00:00.000Z',
  endsAt: '2026-12-17T04:00:00.000Z',
  timeZone: 'Asia/Ho_Chi_Minh',
  joinUrl: 'https://meet.google.com/abc-defg-hij',
  invitees: 3,
  meetingId: null,
  ...over,
});

async function flushQueries(predicate?: () => boolean): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    if (predicate && predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
}

describe('UpcomingAgenda prep query key invalidation parity (#9487)', () => {
  it('shares the exact @orpc/tanstack-query key prefix invalidated by meeting-open-actions and refreshAgenda', async () => {
    const realClient: ContractRouterClient<typeof contract> = createORPCClient(
      new RPCLink({ url: 'http://localhost/api/rpc' }),
    );
    const realOrpc = createTanstackQueryUtils(realClient);
    const qc = new QueryClient();

    const prepQueryKey = realOrpc.meetings.agenda.prep.queryOptions({ input: {} }).queryKey;
    const listQueryKey = realOrpc.meetings.agenda.list.queryOptions({ input: { range: 'upcoming' } }).queryKey;
    qc.setQueryData([...prepQueryKey], { enabled: true, items: [] });
    qc.setQueryData([...listQueryKey], { enabled: true, events: [] });

    await qc.invalidateQueries({ queryKey: realOrpc.meetings.agenda.prep.key() });
    expect(qc.getQueryState(prepQueryKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(listQueryKey)?.isInvalidated).toBe(false);

    qc.setQueryData([...prepQueryKey], { enabled: true, items: [] });
    await qc.invalidateQueries({ queryKey: realOrpc.meetings.agenda.key() });
    expect(qc.getQueryState(prepQueryKey)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(listQueryKey)?.isInvalidated).toBe(true);

    const openActionsSource = readFileSync(new URL('../src/components/meeting-open-actions.tsx', import.meta.url), 'utf8');
    const agendaSource = readFileSync(new URL('../src/components/meeting-agenda.tsx', import.meta.url), 'utf8');
    expect(openActionsSource).toContain('orpc.meetings.agenda.prep.key()');
    expect(agendaSource).toContain('orpc.meetings.agenda.prep.queryOptions({ input: {} })');
    expect(agendaSource).toContain('orpc.meetings.agenda.prep.key()');
  });
});

describe('UpcomingAgenda prep DOM lifecycle, deduplication, and disclosure (#9487)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.client.clear();
    state.calls.length = 0;
    state.agendaList = { enabled: true, events: [] };
    state.prepResponse = { enabled: true, items: [] };
    state.prepError = null;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('fetches meetings.agenda.prep once across multiple events/mounts, toggles disclosure, and refetches on prep.key() invalidation', async () => {
    state.client.clear();
    state.calls.length = 0;
    state.prepError = null;
    const ev1 = makeEvent({ id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a11', title: 'Họp tuần 1' });
    const ev2 = makeEvent({ id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a12', title: 'Họp tuần 2' });
    const ev3 = makeEvent({ id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a13', title: 'Họp đã ghi', meetingId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a99' });
    state.agendaList = { enabled: true, events: [ev1, ev2, ev3] };
    state.prepResponse = {
      enabled: true,
      items: [
        {
          agendaId: ev1.id,
          previousMeetingId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d',
          previousMeetingTitle: 'Giao ban trước',
          previousMeetingDate: '2026-12-10T02:00:00.000Z',
          decisions: ['Giữ nguyên mốc giao hàng'],
          openActions: [{ title: 'Gửi hợp đồng', dueDate: '2026-12-18' }],
        },
      ],
    };

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <div>
              <UpcomingAgenda slug="acme" />
              <UpcomingAgenda slug="acme" />
            </div>
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    await flushQueries(() => Boolean(container.querySelector('[data-testid="meeting-upcoming-prep"]')));

    // Single batched RPC call shared across 3 upcoming events and 2 mounted UpcomingAgenda instances.
    expect(state.calls.filter((route) => route === 'meetings.agenda.prep')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="meeting-upcoming-prep"]')).toHaveLength(2);

    const toggle = container.querySelector('[data-testid="meeting-upcoming-prep-toggle"]');
    const panel = container.querySelector('[data-testid="meeting-upcoming-prep-panel"]');
    const isInert = (node: FakeDomNode | null) =>
      Boolean(node && (node.hasAttribute('inert') || (node as unknown as { inert?: boolean }).inert === true));

    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    const describedId = toggle?.getAttribute('aria-describedby') ?? '';
    expect(describedId).toBeTruthy();
    expect(describedId).not.toMatch(/\s/);
    expect(container.querySelector(`[id="${describedId}"]`)?.textContent).toBe(ev1.title);
    expect(panel?.getAttribute('aria-hidden')).toBeNull();
    expect(isInert(panel)).toBe(false);

    await act(async () => {
      toggle?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(panel?.getAttribute('aria-hidden')).toBe('true');
    expect(isInert(panel)).toBe(true);

    // Invalidating orpc.meetings.agenda.prep.key() (as meeting-open-actions does) refetches and updates the card.
    state.prepResponse = {
      enabled: true,
      items: [
        {
          agendaId: ev1.id,
          previousMeetingId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d',
          previousMeetingTitle: 'Giao ban trước',
          previousMeetingDate: '2026-12-10T02:00:00.000Z',
          decisions: ['Giữ nguyên mốc giao hàng'],
          openActions: [],
        },
      ],
    };
    const { orpc } = await import('../src/lib/api.ts');
    await act(async () => {
      await state.client.invalidateQueries({ queryKey: orpc.meetings.agenda.prep.key() });
    });
    await flushQueries(() => state.calls.filter((route) => route === 'meetings.agenda.prep').length >= 2);

    expect(state.calls.filter((route) => route === 'meetings.agenda.prep')).toHaveLength(2);
    expect(container.querySelector('[data-testid="meeting-upcoming-prep-actions"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-upcoming-prep-decisions"]')).not.toBeNull();
  });

  it('skips meetings.agenda.prep when calendar is disabled, empty, or all events are recorded', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    // 1. Calendar disabled -> zero agenda.prep calls.
    state.agendaList = { enabled: false, events: [] };
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <UpcomingAgenda slug="acme" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushQueries(() => Boolean(container.querySelector('[data-testid="meeting-upcoming-off"]')));
    expect(state.calls.filter((route) => route === 'meetings.agenda.prep')).toHaveLength(0);

    // 2. Calendar enabled with empty events -> zero agenda.prep calls.
    state.calls.length = 0;
    state.agendaList = { enabled: true, events: [] };
    await act(async () => {
      await state.client.invalidateQueries();
    });
    await flushQueries(() => Boolean(container.querySelector('[data-testid="meeting-upcoming-empty"]')));
    expect(state.calls.filter((route) => route === 'meetings.agenda.prep')).toHaveLength(0);

    // 3. Only already-recorded events -> zero agenda.prep calls.
    state.calls.length = 0;
    state.agendaList = { enabled: true, events: [makeEvent({ meetingId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a88' })] };
    await act(async () => {
      await state.client.invalidateQueries();
    });
    await flushQueries(() => Boolean(container.querySelector('[data-testid="meeting-upcoming-event"]')));
    expect(state.calls.filter((route) => route === 'meetings.agenda.prep')).toHaveLength(0);
    expect(container.querySelector('[data-testid="meeting-upcoming-prep"]')).toBeNull();
  });

  it('degrades gracefully without an error alert when meetings.agenda.prep rejects', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    state.agendaList = { enabled: true, events: [makeEvent({ meetingId: null })] };
    state.prepError = new Error('FORBIDDEN');

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <UpcomingAgenda slug="acme" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushQueries(() => state.calls.filter((route) => route === 'meetings.agenda.prep').length >= 1);
    await flushQueries();
    expect(state.calls.filter((route) => route === 'meetings.agenda.prep')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="meeting-upcoming-event"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="meeting-upcoming-prep"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
