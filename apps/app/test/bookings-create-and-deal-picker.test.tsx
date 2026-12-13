// SPDX-License-Identifier: AGPL-3.0-only
// Mounted React DOM tests for staff booking creation (#6613) and the BookingDeal manual org-deal picker:
// role visibility (hidden for viewer, member filtered to hostUserId, owner/admin sees all active types),
// contact picking with no-email hint, slot picking, crm.booking.create submission & error rendering,
// and BookingDeal lazy crm.deals.list + crm.bookings.linkDeal when dealSuggestions is empty.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookingItem, Contact, Deal, EventType } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ME = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  role: 'owner' as 'owner' | 'admin' | 'member' | 'viewer',
  types: [] as EventType[],
  contacts: [] as Contact[],
  deals: [] as Deal[],
  bookings: [] as BookingItem[],
  asked: [] as Array<{ path: string; input: unknown }>,
  mutated: [] as Array<{ path: string; input: unknown }>,
  invalidated: [] as string[],
  createError: null as unknown,
  slots: [
    { start: '2031-01-02T02:00:00.000Z', end: '2031-01-02T02:30:00.000Z' },
    { start: '2031-01-02T03:00:00.000Z', end: '2031-01-02T03:30:00.000Z' },
  ],
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  useSearch: () => ({}),
  Link: ({ children, to, hash, ...rest }: { children?: ReactNode; to?: string; hash?: string }) => (
    <a href={`${to ?? ''}${hash ? `#${hash}` : ''}`} {...(rest as object)}>
      {children}
    </a>
  ),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => [],
}));

vi.mock('../src/lib/use-debounced.ts', () => ({
  useDebounced: <T,>(value: T) => value,
}));

vi.mock('../src/components/form-dialog.tsx', () => ({
  FormDialog: (p: {
    title: string;
    testId?: string;
    submitTestId?: string;
    submitLabel: string;
    busy?: boolean;
    submitDisabled?: boolean;
    onClose: () => void;
    onSubmit: (e: unknown) => void;
    children: ReactNode;
  }) => (
    <form data-testid={p.testId} aria-label={p.title} onSubmit={p.onSubmit}>
      {p.children}
      <button type="button" data-testid="dialog-close" onClick={p.onClose}>
        Đóng
      </button>
      <button type="submit" disabled={p.busy || p.submitDisabled} data-testid={p.submitTestId}>
        {p.submitLabel}
      </button>
    </form>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const origInvalidate = state.qc.invalidateQueries.bind(state.qc);
  state.qc.invalidateQueries = ((filters?: { queryKey?: unknown[] }) => {
    if (Array.isArray(filters?.queryKey)) state.invalidated.push(filters.queryKey.join('.'));
    return origInvalidate(filters as never);
  }) as typeof state.qc.invalidateQueries;

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => {
            const key = path.join('.');
            return {
              queryKey: options?.input === undefined ? path : [...path, options.input],
              queryFn: async () => {
                state.asked.push({ path: key, input: options?.input });
                if (key === 'org.get') return { slug: 'acme', role: state.role, members: [{ userId: ME, email: 'me@example.test', displayName: 'Lan', role: state.role }] };
                if (key === 'me.get') return { userId: ME, orgs: [{ slug: 'acme', name: 'Acme' }] };
                if (key === 'crm.eventTypes.list') return state.types;
                if (key === 'crm.bookings.list') return state.bookings;
                if (key === 'crm.bookingFeed.get') return null;
                if (key === 'crm.contacts.list') {
                  const input = (options?.input ?? {}) as { filters?: { all?: Array<{ value?: string }> } };
                  const q = (input.filters?.all?.[0]?.value ?? '').toLowerCase();
                  const items = q ? state.contacts.filter((c) => c.name.toLowerCase().includes(q) || (c.email ?? '').toLowerCase().includes(q)) : state.contacts;
                  return { items, next: null };
                }
                if (key === 'crm.deals.list') {
                  const input = (options?.input ?? {}) as { filters?: { all?: Array<{ value?: string }> } };
                  const q = (input.filters?.all?.[0]?.value ?? '').toLowerCase();
                  const items = q ? state.deals.filter((d) => d.title.toLowerCase().includes(q) || d.partyName.toLowerCase().includes(q)) : state.deals;
                  return { items, next: null };
                }
                return null;
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: { onSuccess?: (data: unknown) => void } = {}) => ({
            mutationFn: async (input: unknown) => {
              const key = path.join('.');
              state.mutated.push({ path: key, input });
              if (key === 'crm.bookings.create') {
                if (state.createError) throw state.createError;
                return { bookingId: '00000000-0000-4000-8000-000000000099', status: 'confirmed', startsAt: state.slots[0]!.start, endsAt: state.slots[0]!.end };
              }
              if (key === 'crm.bookings.linkDeal') {
                const payload = input as { bookingId: string; dealId: string };
                return { bookingId: payload.bookingId, dealId: payload.dealId };
              }
              return {};
            },
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String((e as { message?: string })?.message ?? e)),
    takeOrgLeftNotice: () => null,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { BookingsPage } = await import('../src/routes/bookings.tsx');
const { BookingDeal } = await import('../src/components/booking-deal.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const at = '2026-10-24T00:00:00.000Z';
const makeType = (over: Partial<EventType>): EventType => ({
  id: '00000000-0000-4000-8000-0000000000a1',
  slug: 'tu-van',
  title: 'Tư vấn thuế',
  description: null,
  durationMin: 30,
  bufferBeforeMin: 0,
  bufferAfterMin: 0,
  minNoticeMin: 0,
  horizonDays: 60,
  dailyLimit: null,
  dueBackDays: null,
  locationKind: 'video',
  locationValue: null,
  hostUserId: ME,
  assignment: 'single',
  coHostUserIds: [],
  active: true,
  createdAt: at,
  updatedAt: at,
  ...over,
});

const makeContact = (over: Partial<Contact>): Contact => ({
  id: '00000000-0000-4000-8000-0000000000c1',
  kind: 'person',
  name: 'Nguyễn Văn An',
  taxCode: null,
  address: null,
  email: 'an@example.test',
  phone: '0901234567',
  jobTitle: null,
  website: null,
  version: 1,
  createdAt: at,
  company: null,
  peopleCount: 0,
  openDeals: 0,
  referrals: { customers: 0, won: 0 },
  actorOrigin: 'ui',
  tainted: false,
  ...over,
});

const makeDeal = (over: Partial<Deal>): Deal => ({
  id: '00000000-0000-4000-8000-0000000000d1',
  partyId: '00000000-0000-4000-8000-0000000000c1',
  partyName: 'Công ty An',
  title: 'Gói kế toán 2026',
  amount: '15000000',
  currency: 'VND',
  stageId: '00000000-0000-4000-8000-0000000000s1',
  stageKind: 'open',
  expectedClose: null,
  ownerUserId: ME,
  lostReason: null,
  closedAt: null,
  version: 1,
  canDelete: true,
  followUp: null,
  partyDuplicateOf: null,
  referredByPartyId: null,
  referredByPartyName: null,
  referredByOrigin: 'ui',
  referralWonAt: null,
  createdAt: at,
  updatedAt: at,
  actorOrigin: 'ui',
  tainted: false,
  ...over,
});

const makeBooking = (over: Partial<BookingItem> = {}): BookingItem => ({
  id: '00000000-0000-4000-8000-0000000000b1',
  eventType: { id: '00000000-0000-4000-8000-0000000000a1', slug: 'tu-van', title: 'Tư vấn thuế', active: true },
  hostUserId: ME,
  hostUserIds: [ME],
  status: 'confirmed',
  startsAt: '2031-01-02T02:00:00.000Z',
  endsAt: '2031-01-02T02:30:00.000Z',
  timeZone: 'Asia/Ho_Chi_Minh',
  visitor: { name: 'Nguyễn Văn An', email: 'an@example.test', phone: null, note: null },
  partyId: '00000000-0000-4000-8000-0000000000c1',
  partyUnverified: false,
  znsConsent: { recorded: false, proven: false, source: null },
  calendarEventId: '00000000-0000-4000-8000-0000000000e1',
  meeting: { state: 'none', url: null },
  deal: null,
  dealSuggestions: [],
  noShowAt: null,
  rebookInvitedAt: null,
  ...over,
});

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('Bookings staff create dialog & manual deal picker (#6613)', () => {
  const domHarness = createScopedDomHarness();
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    state.qc.clear();
    state.role = 'owner';
    state.types = [
      makeType({ id: '00000000-0000-4000-8000-0000000000a1', slug: 'tu-van', title: 'Tư vấn thuế', hostUserId: ME }),
      makeType({ id: '00000000-0000-4000-8000-0000000000a2', slug: 'doi-soat', title: 'Đối soát', hostUserId: OTHER, coHostUserIds: [ME], assignment: 'round_robin' }),
      makeType({ id: '00000000-0000-4000-8000-0000000000a3', slug: 'cu', title: 'Loại cũ', hostUserId: ME, active: false }),
    ];
    state.contacts = [
      makeContact({ id: '00000000-0000-4000-8000-0000000000c1', name: 'Nguyễn Văn An', email: 'an@example.test' }),
      makeContact({ id: '00000000-0000-4000-8000-0000000000c2', name: 'Trần Không Email', email: null }),
    ];
    state.deals = [
      makeDeal({ id: '00000000-0000-4000-8000-0000000000d1', title: 'Gói kế toán 2026', partyName: 'Công ty An' }),
      makeDeal({ id: '00000000-0000-4000-8000-0000000000d2', title: 'Tư vấn M&A', partyName: 'Công ty Bình' }),
    ];
    state.bookings = [];
    state.asked = [];
    state.mutated = [];
    state.invalidated = [];
    state.createError = null;
    setActiveLocale('vi');
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          orgName: 'Acme',
          eventType: { slug: 'tu-van', title: 'Tư vấn thuế', description: null, durationMin: 30, locationKind: 'video' },
          slots: state.slots,
        }),
      }) as Response) as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = origFetch;
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  async function mount(node: ReactNode): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>{node}</I18nProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
    await flush();
    return container;
  }

  it('hides "Tạo lịch hẹn" for viewer and restricts member selectable event types to hostUserId', async () => {
    state.role = 'viewer';
    const viewerDom = await mount(<BookingsPage />);
    expect(viewerDom.querySelector('[data-testid="booking-create-open"]')).toBeNull();
    await domHarness.teardownScopedDom();

    state.qc.clear();
    state.role = 'member';
    const memberDom = await mount(<BookingsPage />);
    const openBtn = memberDom.querySelector('button[data-testid="booking-create-open"]');
    expect(openBtn).not.toBeNull();
    await act(async () => {
      clickNode(openBtn!);
    });
    await flush();

    const select = memberDom.querySelector('select[data-testid="booking-create-type"]');
    expect(select).not.toBeNull();
    const optionValues = select!.options.map((o) => o.textContent);
    // Member only sees active types where hostUserId === ME (not co-host type Đối soát, not archived Loại cũ).
    expect(optionValues).toEqual(['Tư vấn thuế']);
  });

  it('creates a booking via crm.bookings.create, shows no-email hint, and surfaces server errors', async () => {
    state.role = 'owner';
    const dom = await mount(<BookingsPage />);
    const openBtn = dom.querySelector('button[data-testid="booking-create-open"]')!;
    await act(async () => {
      clickNode(openBtn);
    });
    await flush();

    // Owner sees both active types (Tư vấn thuế and Đối soát), not archived Loại cũ.
    const select = dom.querySelector('select[data-testid="booking-create-type"]')!;
    expect(select.options.map((o) => o.textContent)).toEqual(['Tư vấn thuế', 'Đối soát']);

    // Selecting contact without email displays hint.
    const contactButtons = dom.querySelectorAll('button[data-testid="booking-create-contact-item"]');
    expect(contactButtons).toHaveLength(2);
    await act(async () => {
      clickNode(contactButtons[1]!);
    });
    await flush();
    expect(dom.querySelector('[data-testid="booking-create-no-email-hint"]')).not.toBeNull();

    // Pick a free slot, submit with failing error to verify error rendering.
    const slotButtons = dom
      .querySelector('[data-testid="booking-create-slot-section"]')!
      .querySelectorAll('button')
      .filter((b) => /\d{2}:\d{2}/.test(b.textContent));
    expect(slotButtons.length).toBeGreaterThanOrEqual(1);
    await act(async () => {
      clickNode(slotButtons[0]!);
    });
    await flush();

    state.createError = new Error('Liên hệ này chưa có email hợp lệ; hãy cập nhật email trước khi đặt lịch');
    const form = dom.querySelector('form[data-testid="booking-create-dialog"]')!;
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();
    expect(dom.textContent).toContain('Liên hệ này chưa có email hợp lệ');
    expect(dom.querySelector('form[data-testid="booking-create-dialog"]')).not.toBeNull();

    // Switch to contact with email, add note, and submit cleanly.
    state.createError = null;
    await act(async () => {
      clickNode(dom.querySelector('button[data-testid="booking-create-contact-change"]')!);
    });
    await flush();
    const contactWithEmail = dom.querySelectorAll('button[data-testid="booking-create-contact-item"]')[0]!;
    await act(async () => {
      clickNode(contactWithEmail);
    });
    await flush();
    expect(dom.querySelector('[data-testid="booking-create-no-email-hint"]')).toBeNull();

    const noteInput = dom.querySelector('textarea[data-testid="booking-create-note"]')!;
    await act(async () => {
      setInputValue(noteInput, 'Trao đổi hợp đồng năm');
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();

    const createCalls = state.mutated.filter((m) => m.path === 'crm.bookings.create');
    expect(createCalls).toHaveLength(2);
    expect(createCalls[1]!.input).toMatchObject({
      eventTypeId: '00000000-0000-4000-8000-0000000000a1',
      partyId: '00000000-0000-4000-8000-0000000000c1',
      startsAt: state.slots[0]!.start,
      note: 'Trao đổi hợp đồng năm',
    });
    expect(state.invalidated).toContain('crm.bookings.list');
    expect(state.invalidated).toContain('crm.deals.bookings');
    expect(dom.querySelector('form[data-testid="booking-create-dialog"]')).toBeNull();
  });

  it('lazily fetches crm.deals.list on BookingDeal picker open, filters, and links via crm.bookings.linkDeal', async () => {
    const dom = await mount(<BookingDeal booking={makeBooking()} />);
    expect(state.asked.filter((a) => a.path === 'crm.deals.list')).toHaveLength(0);

    const trigger = dom.querySelector('button[data-testid="booking-deal-pick-open"]')!;
    await act(async () => {
      clickNode(trigger);
    });
    await flush();

    expect(state.asked.some((a) => a.path === 'crm.deals.list')).toBe(true);
    expect(dom.querySelectorAll('button[data-testid="booking-deal-pick-item"]')).toHaveLength(2);

    const search = dom.querySelector('input[data-testid="booking-deal-pick-search"]')!;
    await act(async () => {
      setInputValue(search, 'M&A');
    });
    await flush();

    const filteredItems = dom.querySelectorAll('button[data-testid="booking-deal-pick-item"]');
    expect(filteredItems).toHaveLength(1);
    expect(filteredItems[0]!.textContent).toContain('Tư vấn M&A');

    await act(async () => {
      clickNode(filteredItems[0]!);
    });
    await flush();

    expect(state.mutated.filter((m) => m.path === 'crm.bookings.linkDeal')).toEqual([
      {
        path: 'crm.bookings.linkDeal',
        input: {
          bookingId: '00000000-0000-4000-8000-0000000000b1',
          dealId: '00000000-0000-4000-8000-0000000000d2',
        },
      },
    ]);
    expect(dom.querySelector('[data-testid="booking-deal-picker"]')).toBeNull();
  });

  it('keeps deal suggestions intact alongside the manual deal picker and hides picker for viewer', async () => {
    const dom = await mount(
      <BookingDeal
        booking={makeBooking({
          dealSuggestions: [{ id: '00000000-0000-4000-8000-0000000000d1', title: 'Gói kế toán 2026', stage: 'Mới', match: 'contact' }],
        })}
      />,
    );
    expect(dom.querySelectorAll('[data-testid="booking-deal-suggestion"]')).toHaveLength(1);
    expect(dom.querySelector('button[data-testid="booking-deal-pick-open"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    const viewerDom = await mount(<BookingDeal booking={makeBooking()} canEdit={false} />);
    expect(viewerDom.textContent).toBe('');
  });
});
