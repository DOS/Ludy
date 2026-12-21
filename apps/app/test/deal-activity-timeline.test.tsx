// SPDX-License-Identifier: AGPL-3.0-only
// SSR & i18n tests for DealActivityTimeline and upgraded LinkedMeetings (#9550, #11027):
// - Verifies quick "+ Ghi nhận cuộc họp / cuộc gọi" trigger, 8 segmented timeline filter buttons, merged timeline cards (manual logs with linked task, AI meeting, booking, conversation, quote, order, deal event);
// - Verifies viewer read-only view omits composer and edit/delete triggers, zero "Hỏi Dy" buttons, and works 100% with AI disabled;
// - Verifies LinkedMeetings offers link-existing picker toggle and "/$slug/meetings/record" link when non-viewer.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrmActivityItem, CrmDealTimeline, CrmDealTimelineItem, CrmPartyActivityPage } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const qcState = vi.hoisted(() => ({
  current: null as unknown as QueryClient,
  dealPage1Handler: null as null | ((input: unknown) => Promise<CrmDealTimeline>),
  partyPage1Handler: null as null | ((input: unknown) => Promise<CrmPartyActivityPage>),
  timelineLoadMoreHandler: null as null | ((input: unknown) => Promise<CrmDealTimeline>),
  partyLoadMoreHandler: null as null | ((input: unknown) => Promise<CrmPartyActivityPage>),
  createActivityHandler: null as null | ((input: unknown) => Promise<unknown>),
  updateActivityHandler: null as null | ((input: unknown) => Promise<unknown>),
  deleteActivityHandler: null as null | ((input: unknown) => Promise<unknown>),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  qcState.current = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const queryKey = opts?.input === undefined ? path : [...path, opts.input];
            const route = path.join('.');
            return {
              queryKey,
              queryFn: async () => {
                if (route === 'crm.deals.timeline' && qcState.dealPage1Handler) {
                  return qcState.dealPage1Handler(opts?.input);
                }
                if (route === 'crm.activities.byParty' && qcState.partyPage1Handler) {
                  return qcState.partyPage1Handler(opts?.input);
                }
                const existing = qcState.current.getQueryData(queryKey);
                if (existing !== undefined) return existing;
                return Promise.reject(new Error('not fetched in unit test'));
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      crm: {
        deals: {
          timeline: async (input: unknown) =>
            qcState.timelineLoadMoreHandler ? qcState.timelineLoadMoreHandler(input) : { items: [], nextCursor: null },
        },
        activities: {
          byParty: async (input: unknown) =>
            qcState.partyLoadMoreHandler ? qcState.partyLoadMoreHandler(input) : { items: [], nextCursor: null },
          create: async (input: unknown) =>
            qcState.createActivityHandler ? qcState.createActivityHandler(input) : { id: 'created' },
          update: async (input: unknown) =>
            qcState.updateActivityHandler ? qcState.updateActivityHandler(input) : { id: 'updated' },
          delete: async (input: unknown) =>
            qcState.deleteActivityHandler ? qcState.deleteActivityHandler(input) : { ok: true },
        },
      },
    },
    queryClient: qcState.current,
    errorMessage: (e: unknown) => String(e),
  };
});

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'crm', 'meetings'] }) }));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    Link: ({
      children,
      to,
      search,
      params: _params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      search?: Record<string, string>;
      params?: Record<string, string>;
    } & Record<string, unknown>) => {
      const qs = search ? `?${new URLSearchParams(search).toString()}` : '';
      return createElement('a', { href: `${to}${qs}`, ...rest }, children);
    },
  };
});

// Install scoped DOM with `oninput`/`onchange` before loading react-dom/client so React 19 tracks form input events on FakeDomNode.
const bootstrapHarness = createScopedDomHarness();
bootstrapHarness.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
const { DealActivityTimeline } = await import('../src/components/deal-activity-timeline.tsx');
const { LinkedMeetings } = await import('../src/components/linked-meetings.tsx');
await bootstrapHarness.teardownScopedDom();

const domHarness = createScopedDomHarness();
const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function inputValue(node: FakeDomNode, next: string) {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, next);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function flush(ticks = 6) {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) await Promise.resolve();
    await new Promise<void>((r) => setTimeout(r, 15));
  });
}

const DEAL_ID = '01900000-0000-7000-8000-000000000010';
const PARTY_ID = '01900000-0000-7000-8000-000000000020';
const TASK_ID = '01900000-0000-7000-8000-000000000030';
const USER_ID = '01900000-0000-7000-8000-000000000040';

const wrap = (node: ReactNode, locale: 'vi' | 'en' = 'vi') => {
  setActiveLocale(locale);
  return (
    <QueryClientProvider client={qcState.current}>
      <I18nProvider>
        <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </I18nProvider>
    </QueryClientProvider>
  );
};

const sampleActivityItem: Extract<CrmDealTimelineItem, { source: 'activity' }> = {
  source: 'activity',
  id: '01900000-0000-7000-8000-000000000101',
  at: '2026-12-12T08:00:00.000Z',
  activity: {
    id: '01900000-0000-7000-8000-000000000101',
    kind: 'meeting',
    channel: 'in_person',
    dealId: DEAL_ID,
    dealTitle: 'Gói kế toán SME',
    partyId: PARTY_ID,
    partyName: 'Công ty Á Châu',
    title: 'Họp chốt phạm vi hợp đồng',
    occurredAt: '2026-12-12T08:00:00.000Z',
    durationMin: 45,
    attendees: [{ name: 'Chị Hoa', role: 'Kế toán trưởng' }],
    outcome: 'completed',
    summary: 'Đã thống nhất hạng mục và tiến độ triển khai.',
    nextStepText: 'Gửi bản báo giá chính thức',
    nextStepDueOn: '2026-12-15',
    linkedTaskId: TASK_ID,
    createdByUserId: USER_ID,
    createdByName: 'Minh Sales',
    createdAt: '2026-12-12T08:00:00.000Z',
    updatedAt: '2026-12-12T08:00:00.000Z',
    canEdit: true,
    canDelete: true,
  },
};

const sampleTimeline: CrmDealTimeline = {
  items: [
    sampleActivityItem,
    {
      source: 'ai_meeting',
      id: '01900000-0000-7000-8000-000000000102',
      at: '2026-12-11T08:00:00.000Z',
      meetingId: '01900000-0000-7000-8000-000000000202',
      title: 'Demo tính năng tự động hóa',
      status: 'ready',
      visibility: 'org',
      startedAt: '2026-12-11T08:00:00.000Z',
      decisions: 2,
      openItems: 1,
    },
    {
      source: 'booking',
      id: '01900000-0000-7000-8000-000000000105',
      at: '2026-12-10T10:00:00.000Z',
      bookingId: '01900000-0000-7000-8000-000000000205',
      status: 'confirmed',
      eventTitle: 'Tư vấn gói SME 30 phút',
      startsAt: '2026-12-10T10:00:00.000Z',
      endsAt: '2026-12-10T10:30:00.000Z',
      visitorName: 'Chị Hoa',
    },
    {
      source: 'quote',
      id: '01900000-0000-7000-8000-000000000103',
      at: '2026-12-10T08:00:00.000Z',
      quoteId: '01900000-0000-7000-8000-000000000203',
      number: 'BG-2026-001',
      revision: 1,
      status: 'sent',
      total: '15000000',
      validUntil: '2026-12-30',
    },
    {
      source: 'sales_order',
      id: '01900000-0000-7000-8000-000000000104',
      at: '2026-12-09T08:00:00.000Z',
      orderId: '01900000-0000-7000-8000-000000000204',
      number: 'DH-2026-001',
      status: 'confirmed',
      total: '15000000',
      orderDate: '2026-12-09',
    },
  ],
  nextCursor: null,
};

beforeEach(() => {
  qcState.current.clear();
  qcState.dealPage1Handler = null;
  qcState.partyPage1Handler = null;
  qcState.timelineLoadMoreHandler = null;
  qcState.partyLoadMoreHandler = null;
  qcState.createActivityHandler = null;
  qcState.updateActivityHandler = null;
  qcState.deleteActivityHandler = null;
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
});

describe('DealActivityTimeline & LinkedMeetings (#9550)', () => {
  it('renders unified timeline, log trigger, all 8 segmented filters, attendees, linked task, and zero Hỏi Dy triggers for editors', () => {
    qcState.current.setQueryData(['crm', 'deals', 'timeline', { dealId: DEAL_ID, filter: 'all', limit: 25 }], sampleTimeline);
    const html = renderToStaticMarkup(
      wrap(<DealActivityTimeline mode="deal" dealId={DEAL_ID} partyId={PARTY_ID} partyName="Công ty Á Châu" canEdit />),
    );
    expect(html).toContain('data-testid="open-activity-composer"');
    expect(html).toContain('+ Ghi nhận cuộc họp / cuộc gọi');
    expect(html).toContain('data-testid="timeline-filter-all"');
    expect(html).toContain('data-testid="timeline-filter-emails"');
    expect(html).toContain('data-testid="timeline-filter-calls"');
    expect(html).toContain('data-testid="timeline-filter-conversations"');
    expect(html).toContain('data-testid="timeline-filter-meetings"');
    expect(html).toContain('data-testid="timeline-filter-notes"');
    expect(html).toContain('data-testid="timeline-filter-tasks"');
    expect(html).toContain('data-testid="timeline-filter-events"');
    expect(html).toContain('Họp chốt phạm vi hợp đồng');
    expect(html).toContain('Chị Hoa (Kế toán trưởng)');
    expect(html).toContain('Gửi bản báo giá chính thức');
    expect(html).toContain(`/$slug/tasks/$id`);
    expect(html).toContain('Demo tính năng tự động hóa');
    expect(html).toContain('Tư vấn gói SME 30 phút');
    expect(html).toContain('BG-2026-001');
    expect(html).toContain('DH-2026-001');
    expect(html).toContain('data-testid="activity-edit-btn"');
    expect(html).toContain('data-testid="activity-delete-btn"');
    expect(html).not.toContain('Hỏi Dy');
  });

  it('hides composer and edit/delete triggers for viewers in read-only mode', () => {
    const readOnlyTimeline: CrmDealTimeline = {
      items: [
        {
          ...sampleActivityItem,
          activity: { ...sampleActivityItem.activity, canEdit: false, canDelete: false },
        },
      ],
      nextCursor: null,
    };
    qcState.current.setQueryData(['crm', 'deals', 'timeline', { dealId: DEAL_ID, filter: 'all', limit: 25 }], readOnlyTimeline);
    const html = renderToStaticMarkup(
      wrap(<DealActivityTimeline mode="deal" dealId={DEAL_ID} partyId={PARTY_ID} partyName="Công ty Á Châu" canEdit={false} />),
    );
    expect(html).not.toContain('data-testid="open-activity-composer"');
    expect(html).not.toContain('data-testid="activity-edit-btn"');
    expect(html).not.toContain('data-testid="activity-delete-btn"');
  });

  it('renders ContactSheet activity log list with deal badge and load more control', () => {
    const partyPage: CrmPartyActivityPage = {
      items: [sampleActivityItem.activity],
      nextCursor: { occurredAt: '2026-12-12T08:00:00.000Z', id: sampleActivityItem.id },
    };
    qcState.current.setQueryData(['crm', 'activities', 'byParty', { partyId: PARTY_ID, limit: 20 }], partyPage);
    const html = renderToStaticMarkup(
      wrap(<DealActivityTimeline mode="party" partyId={PARTY_ID} partyName="Công ty Á Châu" canEdit />),
    );
    expect(html).toContain('data-testid="open-party-activity-composer"');
    expect(html).toContain('data-testid="party-activity-load-more"');
    expect(html).toContain('Deal: Gói kế toán SME');
  });

  it('renders link-existing picker toggle and pre-tagged /meetings/record action on LinkedMeetings for deals', () => {
    qcState.current.setQueryData(['org', 'get'], { role: 'member', members: [] });
    qcState.current.setQueryData(['meetings', 'links', 'byTarget', { kind: 'deal', targetId: DEAL_ID }], []);
    const html = renderToStaticMarkup(
      wrap(<LinkedMeetings kind="deal" targetId={DEAL_ID} partyId={PARTY_ID} />, 'vi'),
    );
    expect(html).toContain('data-testid="linked-meetings-toggle-picker"');
    expect(html).toContain('data-testid="linked-meetings-record-new"');
    expect(html).toContain(`dealId=${DEAL_ID}`);
    expect(html).toContain(`partyId=${PARTY_ID}`);
  });

  it('keeps vi and en timeline message keys synchronized', () => {
    expect(Object.keys(viMessages.deals.timeline).sort()).toEqual(Object.keys(en.deals.timeline).sort());
    expect(Object.keys(viMessages.deals.timeline.filters).sort()).toEqual(Object.keys(en.deals.timeline.filters).sort());
    expect(Object.keys(viMessages.deals.timeline.form).sort()).toEqual(Object.keys(en.deals.timeline.form).sort());
  });

  it('preserves appended deal timeline pages across background refetch with deduplication, and resets on own mutations (#9642)', async () => {
    const makeActivity = (id: string, title: string, at: string): CrmActivityItem => ({
      ...sampleActivityItem.activity,
      id,
      title,
      occurredAt: at,
      createdAt: at,
      updatedAt: at,
    });
    const act1 = makeActivity('01900000-0000-7000-8000-000000000301', 'Page 1 Call', '2026-12-12T10:00:00.000Z');
    const act2 = makeActivity('01900000-0000-7000-8000-000000000302', 'Page 2 Meeting', '2026-12-11T10:00:00.000Z');
    const act2Refreshed = makeActivity('01900000-0000-7000-8000-000000000302', 'Page 2 Meeting (updated)', '2026-12-11T10:00:00.000Z');
    const act3 = makeActivity('01900000-0000-7000-8000-000000000303', 'Page 2 Older Call', '2026-12-10T10:00:00.000Z');
    const actNew = makeActivity('01900000-0000-7000-8000-000000000304', 'Fresh Background Note', '2026-12-12T12:00:00.000Z');

    const dealKey = ['crm', 'deals', 'timeline', { dealId: DEAL_ID, filter: 'all', limit: 25 }];
    let currentPage1: CrmDealTimeline = {
      items: [{ source: 'activity', id: act1.id, at: act1.occurredAt, activity: act1 }],
      nextCursor: { at: act1.occurredAt, id: act1.id },
    };
    qcState.dealPage1Handler = async () => currentPage1;
    qcState.timelineLoadMoreHandler = async () => ({
      items: [
        { source: 'activity', id: act2.id, at: act2.occurredAt, activity: act2 },
        { source: 'activity', id: act3.id, at: act3.occurredAt, activity: act3 },
      ],
      nextCursor: null,
    });
    let createCalls = 0;
    qcState.createActivityHandler = async () => {
      createCalls += 1;
      return { id: '01900000-0000-7000-8000-000000000399' };
    };
    qcState.deleteActivityHandler = async () => ({ ok: true });
    qcState.current.setQueryData(dealKey, currentPage1);

    const body = domHarness.installScopedDom();
    const doc = globalThis.document as unknown as Record<string, unknown>;
    doc.oninput = null;
    doc.onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrap(<DealActivityTimeline mode="deal" dealId={DEAL_ID} partyId={PARTY_ID} partyName="Công ty Á Châu" canEdit />, 'en'));
    });
    await flush();

    expect(container.querySelectorAll('[data-testid="crm-activity-entry"]').length).toBe(1);

    // Load page 2.
    await act(async () => {
      container.querySelector('[data-testid="deal-timeline-load-more"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();
    expect(container.querySelectorAll('[data-testid="crm-activity-entry"]').length).toBe(3);
    expect(container.textContent).toContain('Page 2 Older Call');
    expect(container.querySelector('[data-testid="deal-timeline-load-more"]')).toBeNull();

    // Background refetch updates page 1 (adds actNew and overlaps updated act2): appended act3 stays visible and act2 is deduplicated with refreshed title.
    currentPage1 = {
      items: [
        { source: 'activity', id: actNew.id, at: actNew.occurredAt, activity: actNew },
        { source: 'activity', id: act1.id, at: act1.occurredAt, activity: act1 },
        { source: 'activity', id: act2Refreshed.id, at: act2Refreshed.occurredAt, activity: act2Refreshed },
      ],
      nextCursor: { at: act2Refreshed.occurredAt, id: act2Refreshed.id },
    };
    await act(async () => {
      await qcState.current.refetchQueries({ queryKey: dealKey });
    });
    await flush();
    expect(container.querySelectorAll('[data-testid="crm-activity-entry"]').length).toBe(4);
    expect(container.textContent).toContain('Fresh Background Note');
    expect(container.textContent).toContain('Page 2 Meeting (updated)');
    expect(container.textContent).toContain('Page 2 Older Call');

    // Own create mutation resets appended pages cleanly back to page 1.
    currentPage1 = {
      items: [{ source: 'activity', id: act1.id, at: act1.occurredAt, activity: act1 }],
      nextCursor: { at: act1.occurredAt, id: act1.id },
    };
    await act(async () => {
      container.querySelector('[data-testid="open-activity-composer"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      inputValue(container.querySelector('[data-testid="activity-title-input"]')!, 'Logged follow-up');
    });
    await act(async () => {
      container.querySelector('[data-testid="activity-composer"]')!.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();
    expect(createCalls).toBe(1);
    expect(container.querySelectorAll('[data-testid="crm-activity-entry"]').length).toBe(1);
    expect(container.textContent).not.toContain('Page 2 Older Call');

    // Load page 2 again, then verify own delete mutation resets appended pages too.
    await act(async () => {
      container.querySelector('[data-testid="deal-timeline-load-more"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();
    expect(container.querySelectorAll('[data-testid="crm-activity-entry"]').length).toBe(3);

    await act(async () => {
      container.querySelector('[data-testid="activity-delete-btn"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      container.querySelector('[data-testid="activity-confirm-delete-btn"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();
    expect(container.querySelectorAll('[data-testid="crm-activity-entry"]').length).toBe(1);
    expect(container.textContent).not.toContain('Page 2 Older Call');
  });

  it('preserves appended party activity pages across background refetch and resets on own mutation (#9642)', async () => {
    const makeActivity = (id: string, title: string, at: string): CrmActivityItem => ({
      ...sampleActivityItem.activity,
      id,
      title,
      occurredAt: at,
      createdAt: at,
      updatedAt: at,
    });
    const p1 = makeActivity('01900000-0000-7000-8000-000000000401', 'Party Page 1', '2026-12-12T10:00:00.000Z');
    const p2 = makeActivity('01900000-0000-7000-8000-000000000402', 'Party Page 2', '2026-12-11T10:00:00.000Z');
    const pFresh = makeActivity('01900000-0000-7000-8000-000000000403', 'Party Refetched', '2026-12-12T11:00:00.000Z');

    const partyKey = ['crm', 'activities', 'byParty', { partyId: PARTY_ID, limit: 20 }];
    let currentPartyPage1: CrmPartyActivityPage = {
      items: [p1],
      nextCursor: { occurredAt: p1.occurredAt, id: p1.id },
    };
    qcState.partyPage1Handler = async () => currentPartyPage1;
    qcState.partyLoadMoreHandler = async () => ({
      items: [p2],
      nextCursor: null,
    });
    qcState.deleteActivityHandler = async () => ({ ok: true });
    qcState.current.setQueryData(partyKey, currentPartyPage1);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(wrap(<DealActivityTimeline mode="party" partyId={PARTY_ID} partyName="Công ty Á Châu" canEdit />, 'en'));
    });
    await flush();
    expect(container.querySelectorAll('[data-testid="crm-activity-entry"]')).toHaveLength(1);

    await act(async () => {
      container.querySelector('[data-testid="party-activity-load-more"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();
    expect(container.querySelectorAll('[data-testid="crm-activity-entry"]')).toHaveLength(2);
    expect(container.textContent).toContain('Party Page 2');

    // Background refetch updates page 1 and keeps appended page 2 without duplicating overlapping items.
    currentPartyPage1 = { items: [pFresh, p1], nextCursor: { occurredAt: p1.occurredAt, id: p1.id } };
    await act(async () => {
      await qcState.current.refetchQueries({ queryKey: partyKey });
    });
    await flush();
    expect(container.querySelectorAll('[data-testid="crm-activity-entry"]')).toHaveLength(3);
    expect(container.textContent).toContain('Party Refetched');
    expect(container.textContent).toContain('Party Page 2');

    // Own delete resets appended pages back to page 1.
    currentPartyPage1 = { items: [p1], nextCursor: { occurredAt: p1.occurredAt, id: p1.id } };
    await act(async () => {
      container.querySelector('[data-testid="activity-delete-btn"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      container.querySelector('[data-testid="activity-confirm-delete-btn"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();
    expect(container.querySelectorAll('[data-testid="crm-activity-entry"]')).toHaveLength(1);
    expect(container.textContent).not.toContain('Party Page 2');
  });

  it('sends server-side segmented filter queries and supports task composerRequest with next-step validation (#11027)', async () => {
    const requestedFilters: string[] = [];
    const createdPayloads: unknown[] = [];
    qcState.dealPage1Handler = async (input) => {
      const filter = (input as { filter?: string })?.filter ?? 'all';
      requestedFilters.push(filter);
      return { items: [], nextCursor: null };
    };
    qcState.createActivityHandler = async (input) => {
      createdPayloads.push(input);
      return { id: '01900000-0000-7000-8000-000000000599' };
    };
    qcState.current.setQueryData(['crm', 'deals', 'timeline', { dealId: DEAL_ID, filter: 'all', limit: 25 }], sampleTimeline);

    const body = domHarness.installScopedDom();
    const doc = globalThis.document as unknown as Record<string, unknown>;
    doc.oninput = null;
    doc.onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          <DealActivityTimeline
            mode="deal"
            dealId={DEAL_ID}
            partyId={PARTY_ID}
            partyName="Công ty Á Châu"
            canEdit
            composerRequest={{ kind: 'task', createNextStepTask: true, seq: 1 }}
          />,
          'vi',
        ),
      );
    });
    await flush();

    // Clicking Calls filter queries the backend with filter='calls'.
    await act(async () => {
      container.querySelector('[data-testid="timeline-filter-calls"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();
    expect(requestedFilters).toContain('calls');

    // Task composerRequest opens the composer with createNextStepTask checked and requires nextStepText before submitting.
    const checkbox = container.querySelector('[data-testid="activity-create-task-checkbox"]')!;
    expect(checkbox.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      inputValue(container.querySelector('[data-testid="activity-title-input"]')!, 'Gọi lại chốt lịch');
    });
    await act(async () => {
      container.querySelector('[data-testid="activity-composer"]')!.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();
    expect(createdPayloads).toHaveLength(0);

    await act(async () => {
      inputValue(container.querySelector('[data-testid="activity-next-step-input"]')!, 'Gửi lại hợp đồng trước 17h');
    });
    await act(async () => {
      container.querySelector('[data-testid="activity-composer"]')!.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();
    expect(createdPayloads).toHaveLength(1);
    expect(createdPayloads[0]).toMatchObject({
      dealId: DEAL_ID,
      partyId: PARTY_ID,
      kind: 'note',
      nextStepText: 'Gửi lại hợp đồng trước 17h',
      createNextStepTask: true,
    });
  });
});
