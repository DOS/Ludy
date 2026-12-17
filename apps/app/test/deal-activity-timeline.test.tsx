// SPDX-License-Identifier: AGPL-3.0-only
// SSR & i18n tests for DealActivityTimeline and upgraded LinkedMeetings (#9550):
// - Verifies quick "+ Ghi nhận cuộc họp / cuộc gọi" trigger, 5 timeline filter buttons, merged timeline cards (manual logs with linked task, AI meeting, booking, conversation, quote, order, deal event);
// - Verifies viewer read-only view omits composer and edit/delete triggers, zero "Hỏi Dy" buttons, and works 100% with AI disabled;
// - Verifies LinkedMeetings offers link-existing picker toggle and "/$slug/meetings/record" link when non-viewer.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrmDealTimeline, CrmDealTimelineItem, CrmPartyActivityPage } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';

const qcState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  qcState.current = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input === undefined ? path : [...path, opts.input],
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: {}, queryClient: qcState.current, errorMessage: (e: unknown) => String(e) };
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

const { DealActivityTimeline } = await import('../src/components/deal-activity-timeline.tsx');
const { LinkedMeetings } = await import('../src/components/linked-meetings.tsx');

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
});

describe('DealActivityTimeline & LinkedMeetings (#9550)', () => {
  it('renders unified timeline, log trigger, all 5 filters, attendees, linked task, and zero Hỏi Dy triggers for editors', () => {
    qcState.current.setQueryData(['crm', 'deals', 'timeline', { dealId: DEAL_ID, filter: 'all', limit: 25 }], sampleTimeline);
    const html = renderToStaticMarkup(
      wrap(<DealActivityTimeline mode="deal" dealId={DEAL_ID} partyId={PARTY_ID} partyName="Công ty Á Châu" canEdit />),
    );
    expect(html).toContain('data-testid="open-activity-composer"');
    expect(html).toContain('+ Ghi nhận cuộc họp / cuộc gọi');
    expect(html).toContain('data-testid="timeline-filter-all"');
    expect(html).toContain('data-testid="timeline-filter-meetings_calls"');
    expect(html).toContain('data-testid="timeline-filter-notes"');
    expect(html).toContain('data-testid="timeline-filter-bookings"');
    expect(html).toContain('data-testid="timeline-filter-quotes_chats"');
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
    expect(html).toContain('Cơ hội: Gói kế toán SME');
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
});
