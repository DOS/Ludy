// SPDX-License-Identifier: AGPL-3.0-only
// CRM UX Wave 2 Slice 2 (#10658): full-bleed Bookings workspace, embedded FilterBar,
// in-app Event-Types tab, 2-column BookingDetailSheet (?booking=<uuid>) with valid <dl>,
// deterministic AI-off fallback, zero "Hỏi Dy" chat buttons, 2-column BookingCreateDialog &
// EventTypeForm, direct /$slug/deals/$dealId links, and EN/VI i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createContext, createElement, useContext, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookingItem, BookingPrep, EventType } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import {
  EMPTY_BOOKING_FILTER,
  EMPTY_EVENT_TYPE_FILTER,
  bookingNeedsReview,
  countPopoverBookingFilters,
  filterBookings,
  filterEventTypes,
  hasActiveBookingFilters,
  withBookingsSearchParams,
} from '../src/lib/booking-filter.ts';
import { isFullBleedWorkspacePath } from '../src/lib/project-nav-prefs.ts';

const qcState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
const searchState = vi.hoisted(() => ({ current: {} as { period?: 'upcoming' | 'past'; tab?: 'bookings' | 'event-types'; booking?: string } }));
const configState = vi.hoisted(() => ({
  current: {
    aiEnabled: false,
    modules: ['crm', 'notes', 'meetings'],
    channels: { oauth: [], sandbox: false },
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  qcState.current = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: qcState.current,
    errorMessage: (e: unknown) => String(e),
    apiFetch: () => Promise.reject(new Error('not fetched')),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => configState.current,
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['crm', 'notes', 'meetings'],
  useModulesVersion: () => 0,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => searchState.current,
    Link: ({
      children,
      to,
      params,
      hash,
      search,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: { slug?: string; contactId?: string; dealId?: string };
      hash?: string;
      search?: Record<string, unknown>;
      className?: string;
      [k: string]: unknown;
    }) => {
      let href = to
        .replace('$slug', params?.slug ?? 'acme')
        .replace('$contactId', params?.contactId ?? '')
        .replace('$dealId', params?.dealId ?? '');
      if (search && Object.keys(search).length > 0) {
        const qs = new URLSearchParams(
          Object.entries(search)
            .filter(([, v]) => v !== undefined && v !== null)
            .map(([k, v]) => [k, String(v)]),
        ).toString();
        if (qs) href += `?${qs}`;
      }
      if (hash) href += `#${hash}`;
      return h('a', { href, className, ...rest }, children);
    },
  };
});

vi.mock('@ludy/ui/components/sheet', () => {
  const SheetCtx = createContext(false);
  return {
    Sheet: ({ open = false, children }: { open?: boolean; children?: ReactNode }) =>
      createElement(SheetCtx.Provider, { value: open }, children),
    SheetContent: ({ children, closeLabel: _closeLabel, ...rest }: { children?: ReactNode; closeLabel?: string; [k: string]: unknown }) => {
      const open = useContext(SheetCtx);
      return open ? createElement('div', rest, children) : null;
    },
    SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => createElement('div', rest, children),
    SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => createElement('h2', rest, children),
    SheetDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => createElement('p', rest, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => createElement('div', rest, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => createElement('div', rest, children),
  };
});

vi.mock('../src/components/form-dialog.tsx', () => ({
  FormDialog: ({
    title,
    testId,
    children,
  }: {
    title: string;
    testId?: string;
    children: ReactNode;
  }) => createElement('div', { 'data-testid': testId ?? 'form-dialog' }, createElement('h2', null, title), children),
}));

const { BookingsPage } = await import('../src/routes/bookings.tsx');
const { EventTypeForm, EventTypesCard } = await import('../src/routes/event-types.tsx');
const { BookingDetailSheet } = await import('../src/components/booking-detail-sheet.tsx');
const { BookingCreateDialog } = await import('../src/components/booking-create-dialog.tsx');
const { BookingDeal } = await import('../src/components/booking-deal.tsx');
const { BookingPrepBody } = await import('../src/components/booking-prep.tsx');

const ID = '00000000-0000-4000-8000-0000000000';
const HOST_ID = `${ID}01`;
const COHOST_ID = `${ID}02`;
const TYPE_1_ID = `${ID}51`;
const TYPE_2_ID = `${ID}52`;
const BOOKING_1_ID = `${ID}71`;
const BOOKING_2_ID = `${ID}72`;
const CONTACT_ID = `${ID}30`;
const DEAL_ID = `${ID}40`;
const QUOTE_ID = `${ID}45`;

const makeEventType = (id: string, over: Partial<EventType> = {}): EventType => ({
  id,
  slug: 'tu-van-thue',
  title: 'Tư vấn thuế 30 phút',
  description: 'Trao đổi nhanh về thuế hộ kinh doanh',
  durationMin: 30,
  bufferBeforeMin: 0,
  bufferAfterMin: 0,
  minNoticeMin: 120,
  horizonDays: 30,
  dailyLimit: null,
  dueBackDays: null,
  locationKind: 'phone',
  locationValue: '0901234567',
  hostUserId: HOST_ID,
  assignment: 'single',
  coHostUserIds: [],
  active: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

const makeBooking = (id: string, over: Partial<BookingItem> = {}): BookingItem => ({
  id,
  eventType: { id: TYPE_1_ID, slug: 'tu-van-thue', title: 'Tư vấn thuế 30 phút', active: true },
  hostUserId: HOST_ID,
  hostUserIds: [HOST_ID],
  status: 'confirmed',
  startsAt: new Date(Date.now() + 3_600_000).toISOString(),
  endsAt: new Date(Date.now() + 5_400_000).toISOString(),
  timeZone: 'Asia/Ho_Chi_Minh',
  visitor: {
    name: 'Nguyễn Văn Khách',
    email: 'khach@example.test',
    phone: '0901234567',
    note: 'Hỏi về gói kế toán trọn gói',
  },
  partyId: CONTACT_ID,
  partyUnverified: false,
  znsConsent: { recorded: false, proven: false, source: null },
  calendarEventId: `${ID}60`,
  meeting: { state: 'ready', url: 'https://meet.google.com/abc-defg-hij' },
  deal: { id: DEAL_ID, title: 'Gói kế toán năm', stage: 'Báo giá', status: 'open', source: 'manual' },
  dealSuggestions: [],
  noShowAt: null,
  rebookInvitedAt: null,
  ...over,
});

const MEMBERS = [
  { userId: HOST_ID, displayName: 'Trần Minh An', email: 'an@acme.test', role: 'owner' as const },
  { userId: COHOST_ID, displayName: 'Lê Thu Hà', email: 'ha@acme.test', role: 'member' as const },
];

function render(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={qcState.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

function seedBookingsWorkspace(bookings: BookingItem[], eventTypes: EventType[], role: 'owner' | 'member' | 'viewer' = 'owner') {
  qcState.current.setQueryData(['me', 'get'], { userId: HOST_ID, orgs: [{ slug: 'acme', role }] });
  qcState.current.setQueryData(['org', 'get'], { name: 'Acme', slug: 'acme', role, members: MEMBERS });
  qcState.current.setQueryData(['crm', 'bookings', 'list'], bookings);
  qcState.current.setQueryData(['crm', 'eventTypes', 'list'], eventTypes);
}

function collectLeaves(obj: unknown, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  if (typeof obj === 'string') {
    out.set(prefix, obj);
    return out;
  }
  if (obj && typeof obj === 'object') {
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      const next = prefix ? `${prefix}.${key}` : key;
      for (const [k, v] of collectLeaves(value, next)) out.set(k, v);
    }
  }
  return out;
}

describe('CRM UX Wave 2 Slice 2 (#10658): Bookings & Event-Types modernization', () => {
  beforeEach(() => {
    qcState.current.clear();
    searchState.current = {};
    configState.current = { aiEnabled: false, modules: ['crm', 'notes', 'meetings'], channels: { oauth: [], sandbox: false } };
  });

  it('opts /$slug/bookings into full-bleed workspace layout without matching unrelated paths', () => {
    expect(isFullBleedWorkspacePath('/acme/bookings')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/bookings/')).toBe(true);
    expect(isFullBleedWorkspacePath('/o/acme/bookings')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/bookings/sub')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/bookings-legacy')).toBe(false);
  });

  it('filters bookings with Vietnamese accent-insensitive search, status, event type, deal state, and needs-review', () => {
    const b1 = makeBooking(BOOKING_1_ID);
    const b2 = makeBooking(BOOKING_2_ID, {
      eventType: { id: TYPE_2_ID, slug: 'demo-nhanh', title: 'Demo sản phẩm', active: true },
      hostUserId: COHOST_ID,
      hostUserIds: [COHOST_ID],
      status: 'cancelled',
      visitor: { name: 'Phạm Thị Bình', email: 'binh@example.test', phone: '0987654321', note: null },
      partyUnverified: true,
      deal: null,
      dealSuggestions: [{ id: `${ID}41`, title: 'Đề xuất CRM', stage: 'Mới', match: 'email' }],
    });
    const nameOf = (id: string) => MEMBERS.find((m) => m.userId === id)?.displayName ?? null;

    expect(filterBookings([b1, b2], { ...EMPTY_BOOKING_FILTER, search: 'nguyen van khach' }, nameOf).map((b) => b.id)).toEqual([BOOKING_1_ID]);
    expect(filterBookings([b1, b2], { ...EMPTY_BOOKING_FILTER, search: 'le thu ha' }, nameOf).map((b) => b.id)).toEqual([BOOKING_2_ID]);
    expect(filterBookings([b1, b2], { ...EMPTY_BOOKING_FILTER, search: 'goi ke toan' }, nameOf).map((b) => b.id)).toEqual([BOOKING_1_ID]);
    expect(filterBookings([b1, b2], { ...EMPTY_BOOKING_FILTER, status: 'cancelled' }, nameOf).map((b) => b.id)).toEqual([BOOKING_2_ID]);
    expect(filterBookings([b1, b2], { ...EMPTY_BOOKING_FILTER, eventTypeId: TYPE_1_ID }, nameOf).map((b) => b.id)).toEqual([BOOKING_1_ID]);
    expect(filterBookings([b1, b2], { ...EMPTY_BOOKING_FILTER, deal: 'linked' }, nameOf).map((b) => b.id)).toEqual([BOOKING_1_ID]);
    expect(filterBookings([b1, b2], { ...EMPTY_BOOKING_FILTER, deal: 'suggested' }, nameOf).map((b) => b.id)).toEqual([BOOKING_2_ID]);
    expect(filterBookings([b1, b2], { ...EMPTY_BOOKING_FILTER, deal: 'unlinked' }, nameOf).map((b) => b.id)).toEqual([BOOKING_2_ID]);
    expect(filterBookings([b1, b2], { ...EMPTY_BOOKING_FILTER, review: 'needs_review' }, nameOf).map((b) => b.id)).toEqual([BOOKING_2_ID]);

    expect(bookingNeedsReview(b1)).toBe(false);
    expect(bookingNeedsReview(b2)).toBe(true);
    expect(bookingNeedsReview(makeBooking(BOOKING_1_ID, { znsConsent: { recorded: true, proven: false, source: 'page' } }))).toBe(true);

    expect(countPopoverBookingFilters(EMPTY_BOOKING_FILTER)).toBe(0);
    expect(hasActiveBookingFilters(EMPTY_BOOKING_FILTER)).toBe(false);
    expect(countPopoverBookingFilters({ ...EMPTY_BOOKING_FILTER, status: 'confirmed', deal: 'linked' })).toBe(2);
    expect(hasActiveBookingFilters({ ...EMPTY_BOOKING_FILTER, search: 'an' })).toBe(true);
  });

  it('filters event types by accent-insensitive search and active/archived status', () => {
    const t1 = makeEventType(TYPE_1_ID, { active: true });
    const t2 = makeEventType(TYPE_2_ID, { slug: 'demo-nhanh', title: 'Demo nhanh', hostUserId: COHOST_ID, active: false });
    const nameOf = (id: string) => MEMBERS.find((m) => m.userId === id)?.displayName ?? null;

    expect(filterEventTypes([t1, t2], EMPTY_EVENT_TYPE_FILTER, nameOf).map((t) => t.id)).toEqual([TYPE_1_ID, TYPE_2_ID]);
    expect(filterEventTypes([t1, t2], { search: '', active: 'active' }, nameOf).map((t) => t.id)).toEqual([TYPE_1_ID]);
    expect(filterEventTypes([t1, t2], { search: '', active: 'archived' }, nameOf).map((t) => t.id)).toEqual([TYPE_2_ID]);
    expect(filterEventTypes([t1, t2], { search: 'tu van thue', active: 'all' }, nameOf).map((t) => t.id)).toEqual([TYPE_1_ID]);
    expect(filterEventTypes([t1, t2], { search: 'le thu ha', active: 'all' }, nameOf).map((t) => t.id)).toEqual([TYPE_2_ID]);
  });

  it('keeps default bookings URL clean and deep-links tab, period, and booking UUID cleanly', () => {
    expect(withBookingsSearchParams('', { tab: 'bookings', period: 'upcoming', booking: null })).toBe('');
    expect(withBookingsSearchParams('', { tab: 'event-types' })).toBe('?tab=event-types');
    expect(withBookingsSearchParams('?tab=event-types', { tab: 'bookings' })).toBe('');
    expect(withBookingsSearchParams('', { period: 'past', booking: BOOKING_1_ID.toUpperCase() })).toBe(
      `?period=past&booking=${BOOKING_1_ID}`,
    );
    expect(withBookingsSearchParams(`?booking=${BOOKING_1_ID}`, { booking: 'not-a-uuid' })).toBe('');
  });

  it('renders full-bleed Bookings workspace with inline tabs, embedded FilterBar, zero <select> in default SSR, and slim rows', () => {
    seedBookingsWorkspace([], [makeEventType(TYPE_1_ID)]);
    const emptyHtml = render(<BookingsPage />);
    expect(emptyHtml).toContain('data-testid="bookings-workspace"');
    expect(emptyHtml).toContain('data-testid="bookings-tab-bookings"');
    expect(emptyHtml).toContain('data-testid="bookings-tab-event-types"');
    expect(emptyHtml).toContain('data-testid="booking-create-open"');
    expect(emptyHtml).toContain('data-testid="booking-suggest-open"');
    expect(emptyHtml).toContain('data-testid="booking-share-open"');
    expect(emptyHtml).toContain('data-testid="booking-search-input"');
    expect(emptyHtml).toContain('data-testid="booking-filter-button"');
    expect(emptyHtml).toContain('data-testid="booking-timezone-note"');
    expect(emptyHtml).toMatch(/<div class="[^"]*w-full basis-full[^"]*"><input[^>]*data-testid="booking-search-input"/);
    const timezoneNote = /<p\b[^>]*data-testid="booking-timezone-note"[^>]*>/.exec(emptyHtml)?.[0] ?? '';
    expect(timezoneNote).toContain('w-full');
    expect(timezoneNote).toContain('basis-full');
    expect(timezoneNote).toContain('pt-1');
    expect(timezoneNote).toContain('sm:ml-auto');
    const filterBtn = /<button\b[^>]*data-testid="booking-filter-button"[^>]*>/.exec(emptyHtml)?.[0] ?? '';
    expect(filterBtn).toContain('max-md:min-w-11');
    expect(filterBtn).toContain('max-md:min-h-11');
    // Popover filter controls stay unmounted until opened so single-type empty SSR has zero <select>.
    expect(emptyHtml).not.toContain('<select');

    seedBookingsWorkspace([makeBooking(BOOKING_1_ID)], [makeEventType(TYPE_1_ID)]);
    const listHtml = render(<BookingsPage />);
    expect(listHtml).toContain('data-testid="booking-row"');
    expect(listHtml).toContain('data-testid="booking-detail-open"');
    expect(listHtml).toContain(`href="/acme/deals/${DEAL_ID}"`);
    expect(listHtml).not.toContain('/deals?deal=');
  });

  it('mounts upgraded EventTypesCard workspace inside ?tab=event-types', () => {
    searchState.current = { tab: 'event-types' };
    seedBookingsWorkspace([], [makeEventType(TYPE_1_ID), makeEventType(TYPE_2_ID, { slug: 'demo', title: 'Demo nhanh', active: false })]);
    const html = render(<BookingsPage />);
    expect(html).toContain('data-testid="event-types-workspace"');
    expect(html).toContain('data-testid="event-type-search-input"');
    expect(html).toContain('data-testid="event-type-filter-all"');
    expect(html).toContain('data-testid="event-type-filter-active"');
    expect(html).toContain('data-testid="event-type-filter-archived"');
    expect(html).toContain('data-testid="event-type-workspace-add"');
    expect(html).toContain('Tư vấn thuế 30 phút');
    expect(html).toContain('Demo nhanh');

    const settingsHtml = render(
      <EventTypesCard slug="acme" orgName="Acme" members={MEMBERS} me={HOST_ID} role="owner" variant="settings" />,
    );
    expect(settingsHtml).toContain('id="booking-event-types"');
    expect(settingsHtml).not.toContain('data-testid="event-types-workspace"');
  });

  it('opens 2-column BookingDetailSheet via ?booking=<uuid> with valid <dl>, AI-off fallback, zero Hỏi Dy buttons, and direct deal links', () => {
    const b = makeBooking(BOOKING_1_ID, {
      partyUnverified: true,
      znsConsent: { recorded: true, proven: false, source: 'page' },
    });
    searchState.current = { booking: BOOKING_1_ID };
    seedBookingsWorkspace([b], [makeEventType(TYPE_1_ID)]);

    const html = render(<BookingsPage />);
    expect(html).toContain('data-testid="booking-detail-sheet"');
    expect(html).toContain('sm:max-w-3xl');
    expect(html).toContain('lg:w-[280px]');
    expect(html).toContain('data-testid="booking-detail-sidebar"');
    expect(html).toContain('data-testid="booking-detail-main"');
    expect(html).toContain('data-testid="booking-detail-meta"');
    expect(html).toContain('data-testid="booking-detail-security"');
    expect(html).toContain('data-testid="booking-detail-confirm-contact"');
    expect(html).toContain('data-testid="booking-detail-confirm-zns"');
    expect(html).toContain('data-testid="booking-detail-deal"');
    expect(html).toContain(`href="/acme/deals/${DEAL_ID}"`);
    expect(html).toContain('data-testid="booking-detail-ai-off-fallback"');
    expect(html).toContain('data-testid="booking-detail-prep-context"');
    expect(html).toContain('data-testid="booking-detail-tab-prep"');
    expect(html).toContain('data-testid="booking-detail-tab-notes"');

    // When AI is enabled and no brief data is loaded yet, prep tab still renders deterministic context.
    configState.current = { ...configState.current, aiEnabled: true };
    const aiOnHtml = render(<BookingsPage />);
    expect(aiOnHtml).not.toContain('data-testid="booking-detail-ai-off-fallback"');
    expect(aiOnHtml).toContain('data-testid="booking-detail-prep-context"');

    // Strictly valid HTML <dl>: direct children must be <div> wrapping <dt>/<dd>, never bare <p> or <button>.
    const dlMatch = html.match(/<dl[^>]*data-testid="booking-detail-meta"[^>]*>([\s\S]*?)<\/dl>/);
    expect(dlMatch).not.toBeNull();
    const dlInner = dlMatch?.[1] ?? '';
    expect(dlInner).toMatch(/^<div\b/);
    expect(dlInner).not.toMatch(/<\/div>\s*<(?!div\b)/);
    expect(dlInner).toContain('<dt');
    expect(dlInner).toContain('<dd');

    // Vy-only policy: zero coworker chat triggers anywhere in the detail sheet.
    expect(html).not.toMatch(/Hỏi\s+Dy|Ask\s+Dy/i);

    // Notes tab mounts RecordNotesPanel cleanly.
    const notesHtml = render(
      <BookingDetailSheet
        open
        booking={b}
        slug="acme"
        zone="Asia/Ho_Chi_Minh"
        userId={HOST_ID}
        editor
        nameOf={(id) => MEMBERS.find((m) => m.userId === id)?.displayName ?? null}
        initialTab="notes"
        onClose={() => undefined}
      />,
    );
    expect(notesHtml).toContain('data-testid="booking-detail-notes-panel"');
  });

  it('renders 2-column grids in BookingCreateDialog and EventTypeForm, and direct /$slug/deals/$dealId links in BookingDeal & BookingPrepBody', () => {
    qcState.current.setQueryData(['crm', 'contacts', 'list'], { items: [] });
    const createHtml = render(
      <BookingCreateDialog
        slug="acme"
        zone="Asia/Ho_Chi_Minh"
        eventTypes={[makeEventType(TYPE_1_ID)]}
        typesLoaded
        manager
        onClose={() => undefined}
      />,
    );
    expect(createHtml).toContain('data-testid="booking-create-dialog"');
    expect(createHtml).toContain('data-testid="booking-create-grid"');
    expect(createHtml).toContain('sm:grid-cols-2');

    const eventTypeFormHtml = render(
      <EventTypeForm
        slug="acme"
        type={null}
        members={MEMBERS}
        me={HOST_ID}
        manager
        pending={false}
        failed={null}
        submitLabel="Thêm"
        onSubmit={() => undefined}
        onCancel={() => undefined}
      />,
    );
    expect(eventTypeFormHtml).toContain('data-testid="event-type-form-grid"');
    expect(eventTypeFormHtml).toContain('sm:grid-cols-2');

    const dealHtml = render(<BookingDeal booking={makeBooking(BOOKING_1_ID)} slug="acme" />);
    expect(dealHtml).toContain('data-testid="booking-deal-detail-link"');
    expect(dealHtml).toContain(`href="/acme/deals/${DEAL_ID}"`);

    const prep: BookingPrep = {
      bookingId: BOOKING_1_ID,
      state: 'ai',
      preparedAt: '2099-01-01T20:00:00.000Z',
      contact: { id: CONTACT_ID, name: 'Nguyễn Văn Khách' },
      openDeals: {
        count: 1,
        items: [{ id: DEAL_ID, title: 'Gói kế toán năm', stage: 'Báo giá', status: 'open', amount: '25000000.00', expectedClose: '2099-01-31' }],
      },
      quote: { id: QUOTE_ID, dealId: DEAL_ID, label: 'BG-2026-0042', total: '48250000.00', status: 'sent', validUntil: '2099-01-20', expired: false },
      pastBookings: { count: 1, lastOn: '2098-12-01' },
      conversations: { count: 1, lastOn: '2098-12-20' },
      summary: 'Cơ hội đang ở giai đoạn Báo giá.',
      points: ['Hỏi khách đã xem báo giá chưa.'],
    };
    const prepHtml = render(<BookingPrepBody prep={prep} slug="acme" />);
    expect(prepHtml).toContain(`href="/acme/deals/${DEAL_ID}"`);
    expect(prepHtml).toContain(`href="/acme/deals/${DEAL_ID}?quote=${QUOTE_ID}&amp;tab=quotes"`);
    expect(prepHtml).not.toContain('/deals?deal=');
  });

  it('maintains EN/VI i18n parity with zero em dashes, en dashes, or technical jargon in new bookings & eventTypes keys', () => {
    const sections = [
      ['bookings.workspace', viMessages.bookings.workspace, en.bookings.workspace],
      ['bookings.filters', viMessages.bookings.filters, en.bookings.filters],
      ['bookings.detail', viMessages.bookings.detail, en.bookings.detail],
      ['eventTypes.workspace', viMessages.eventTypes.workspace, en.eventTypes.workspace],
    ] as const;

    for (const [name, viSec, enSec] of sections) {
      const viLeaves = collectLeaves(viSec, name);
      const enLeaves = collectLeaves(enSec, name);
      expect([...viLeaves.keys()].sort()).toEqual([...enLeaves.keys()].sort());
      for (const [key, value] of [...viLeaves.entries(), ...enLeaves.entries()]) {
        expect(value, `${key} should not contain em/en dashes`).not.toMatch(/[\u2014\u2013]/);
        expect(value, `${key} should not contain technical jargon`).not.toMatch(/\b(máy chủ|hàng đợi|server|queued)\b/i);
        expect(value, `${key} should not contain Hỏi Dy / Ask Dy`).not.toMatch(/Hỏi\s+Dy|Ask\s+Dy/i);
      }
    }
    expect(viMessages.bookings.suggest.openShort).toBeTruthy();
    expect(en.bookings.suggest.openShort).toBeTruthy();
    expect(viMessages.bookings.suggest.sheetDesc).toBeTruthy();
    expect(en.bookings.suggest.sheetDesc).toBeTruthy();
  });
});
