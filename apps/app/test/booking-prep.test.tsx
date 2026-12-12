// SPDX-License-Identifier: AGPL-3.0-only
// Dy's brief before a customer booking (#6512), rendered on the server: with the switch off nothing shows; before the worker prepares it one waiting line shows; once prepared the facts always show
// (counts and links, the exact amounts) and Dy's words only in the proposal style when it wrote them; the card asks only for a confirmed booking with a known contact that is about to start.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { BookingItem, BookingPrep } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  Link: ({ children, ...rest }: { children?: unknown }) => <a {...(rest as object)}>{children as never}</a>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), queryClient: client.current, errorMessage: (e: unknown) => String(e), apiFetch: () => Promise.reject(new Error('not fetched')) };
});

const { BookingPrepBody, BookingPrepCard } = await import('../src/components/booking-prep.tsx');

const ID = '00000000-0000-4000-8000-0000000000';
const prep = (over: Partial<BookingPrep> = {}): BookingPrep => ({
  bookingId: `${ID}71`,
  state: 'ai',
  preparedAt: '2099-01-01T20:00:00.000Z',
  contact: { id: `${ID}30`, name: 'Nguyễn Văn Khách' },
  openDeals: { count: 1, items: [{ id: `${ID}40`, title: 'Gói kế toán năm', stage: 'Báo giá', status: 'open', amount: '25000000.00', expectedClose: '2099-01-31' }] },
  quote: { id: `${ID}50`, dealId: `${ID}40`, label: 'BG-2026-0042', total: '48250000.00', status: 'sent', validUntil: '2099-01-20', expired: false },
  pastBookings: { count: 2, lastOn: '2098-12-01' },
  conversations: { count: 3, lastOn: '2098-12-20' },
  summary: 'Cơ hội đang ở giai đoạn Báo giá.',
  points: ['Hỏi khách đã xem báo giá chưa.', 'Xác nhận số tài khoản.'],
  ...over,
});
const booking = (over: Partial<BookingItem> = {}): BookingItem =>
  ({
    id: `${ID}71`,
    status: 'confirmed',
    startsAt: new Date(Date.now() + 3_600_000).toISOString(),
    endsAt: new Date(Date.now() + 5_400_000).toISOString(),
    partyId: `${ID}30`,
    partyUnverified: false,
    znsConsent: { recorded: false, proven: false, source: null },
    ...over,
  }) as BookingItem;

function render(node: React.ReactNode): string {
  setActiveLocale('vi');
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe("Dy's brief before a customer booking (#6512)", () => {
  it('shows nothing while the org has it off, and one waiting line before the worker has prepared it', () => {
    expect(render(<BookingPrepBody prep={prep({ state: 'off', summary: null, points: [] })} slug="acme" />)).toBe('');
    const waiting = render(<BookingPrepBody prep={prep({ state: 'waiting', preparedAt: null, summary: null, points: [] })} slug="acme" />);
    expect(waiting).toContain('data-testid="booking-prep-waiting"');
    expect(waiting).not.toContain('data-testid="booking-prep-facts"');
  });

  it("shows Dy's words in the proposal style with the facts, the exact amounts and links", () => {
    const html = render(<BookingPrepBody prep={prep()} slug="acme" />);
    expect(html).toContain('data-state="ai"');
    expect(html).toContain('data-testid="booking-prep-words"');
    expect(html).toContain('Cơ hội đang ở giai đoạn Báo giá.');
    expect(html).toContain('Hỏi khách đã xem báo giá chưa.');
    const facts = html.slice(html.indexOf('data-testid="booking-prep-facts"'));
    expect(facts).toContain('Gói kế toán năm');
    expect(facts).toContain('BG-2026-0042');
    expect(html.replace(/\s| /g, '')).toMatch(/25\.000\.000/);
    expect(html.replace(/\s| /g, '')).toMatch(/48\.250\.000/);
    expect(html).toContain('data-testid="booking-prep-past"');
    expect(html).toContain('data-testid="booking-prep-conversations"');
    expect(html).toContain('data-testid="booking-prep-open-deal"');
    expect(html).toContain('data-testid="booking-prep-open-quote"');
    expect(html).toContain('data-testid="booking-prep-open-inbox"');
    // Nothing in it addresses the customer: no contact detail is in the markup.
    expect(html).not.toMatch(/@|0901/);
  });

  it('with AI off, spent or refused the facts stand alone, and the state line says so; no inbox link when the reader sees no conversation', () => {
    const html = render(<BookingPrepBody prep={prep({ state: 'plain', summary: null, points: [], conversations: { count: 0, lastOn: null }, quote: null, openDeals: { count: 0, items: [] } })} slug="acme" />);
    expect(html).toContain('data-state="plain"');
    expect(html).not.toContain('data-testid="booking-prep-words"');
    expect(html).toContain('data-testid="booking-prep-facts"');
    expect(html).not.toContain('data-testid="booking-prep-open-inbox"');
    expect(html).not.toContain('data-testid="booking-prep-open-deal"');
    expect(html).not.toContain('data-testid="booking-prep-open-quote"');
  });

  it.each([
    ['a cancelled booking', booking({ status: 'cancelled' })],
    ['a booking with no known contact', booking({ partyId: null })],
    ['a booking that has ended', booking({ startsAt: '2020-01-02T02:00:00.000Z', endsAt: '2020-01-02T02:30:00.000Z' })],
    ['a booking more than a day away', booking({ startsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), endsAt: new Date(Date.now() + 3 * 86_400_000 + 1_800_000).toISOString() })],
  ])('the card asks for nothing for %s', (_what, b) => {
    expect(render(<BookingPrepCard booking={b} slug="acme" />)).toBe('');
  });
});
