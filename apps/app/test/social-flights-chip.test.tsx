// SPDX-License-Identifier: AGPL-3.0-only
// An ad flight chip on the Social calendar (ads W5, #6491) as a person reads it: the state in words, a plan dashed and a launch solid, the AI coworker's draft said to be
// the coworker's, the budget with its currency, a link to the Campaigns screen with the draft open. Rendered on the server.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import type { Flight } from '../src/lib/social-flights.ts';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, params: _params, search, ...rest }: { children?: ReactNode; to?: string; params?: unknown; search?: { draft?: string; start?: string; ask?: boolean } } & Record<string, unknown>) => (
    <a href={`${to}?draft=${search?.draft ?? ''}&start=${search?.start ?? ''}&ask=${search?.ask ?? ''}`} {...rest}>
      {children}
    </a>
  ),
}));

// The attribution header reads the coworkers' names through the API's queries, which stay unanswered here: the roster's names stand.
vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: {}, errorMessage: (e: unknown) => String(e) };
});

const { FlightChip, FlightDaySection } = await import('../src/components/social-calendar-flights.tsx');

const flight = (over: Partial<Flight> = {}): Flight => ({
  draftId: '11111111-1111-4111-8111-111111111111',
  launchId: null,
  state: 'draft',
  name: 'Khuyến mãi mùa thu',
  objective: 'traffic',
  startOn: '2027-03-10',
  endOn: '2027-03-12',
  dailyBudget: '150000',
  currency: 'VND',
  origin: 'human',
  sourcePostId: null,
  ...over,
});
const render = (fl: Flight) => {
  setActiveLocale('vi');
  return renderToStaticMarkup(
    <I18nProvider>
      <FlightChip slug="acme" flight={fl} />
    </I18nProvider>,
  );
};
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

describe('FlightChip', () => {
  it('names the campaign and says a draft is a draft, dashed, linking to the draft', () => {
    const html = render(flight());
    expect(text(html)).toBe('Khuyến mãi mùa thu · bản nháp');
    expect(html).toContain('border-dashed');
    expect(html).toContain('/o/$slug/ads/campaigns?draft=11111111-1111-4111-8111-111111111111');
    expect(html).toContain('data-state="draft"');
  });

  it('says a draft the AI coworker made is the coworker\'s, for the person to review', () => {
    expect(text(render(flight({ origin: 'ai' })))).toContain('chờ bạn xem');
  });

  it('says a request waits for approval, and shows a running launch solid with its state in words', () => {
    expect(text(render(flight({ state: 'waiting', origin: 'ai' })))).toContain('chờ duyệt');
    const live = render(flight({ state: 'live', launchId: '22222222-2222-4222-8222-222222222222' }));
    expect(text(live)).toContain('đang chạy');
    expect(live).not.toContain('border-dashed');
  });

  it('puts the dates and the budget with its currency in the tooltip and the accessible name', () => {
    const html = render(flight());
    expect(html).toMatch(/title="[^"]*150[.,]000[^"]*"/);
    expect(html).toMatch(/aria-label="[^"]*Quảng cáo: Khuyến mãi mùa thu[^"]*"/);
  });

  it('shows no budget when the draft has none yet', () => {
    expect(render(flight({ dailyBudget: null }))).not.toContain('mỗi ngày');
  });
});

// The mock's href joins its parts with "&", which the server render writes as "&amp;".
// The ads part of a day's dialog (W5 slice 2, #6575).
const section = (flights: Flight[], over: { past?: boolean; aiOn?: boolean } = {}) => {
  setActiveLocale('vi');
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider>
        <FlightDaySection slug="acme" day="2027-03-11" flights={flights} past={over.past ?? false} aiOn={over.aiOn ?? true} />
      </I18nProvider>
    </QueryClientProvider>,
  );
};

describe('FlightDaySection', () => {
  it('lists the day\'s flights with their state in words, dates and budget, each linking to its draft', () => {
    const html = section([flight(), flight({ draftId: '22222222-2222-4222-8222-222222222222', state: 'live', launchId: '33333333-3333-4333-8333-333333333333', name: 'Giảm giá cuối tuần' })]);
    expect(html.match(/data-testid="day-flight"/g)).toHaveLength(2);
    expect(text(html)).toContain('Khuyến mãi mùa thu');
    expect(text(html)).toContain('bản nháp');
    expect(text(html)).toContain('đang chạy');
    expect(text(html)).toMatch(/150[.,]000/);
    expect(html).toContain('/o/$slug/ads/campaigns?draft=11111111-1111-4111-8111-111111111111');
  });

  it('says the AI coworker\'s draft is the coworker\'s, for the person to review', () => {
    expect(text(section([flight({ origin: 'ai' })]))).toContain('chờ bạn xem');
  });

  it('names the coworker on a draft it made, as a proposal with the AI tag, and leaves a person\'s plan a solid card (DESIGN.md 5.6, #6747)', () => {
    const mine = section([flight({ origin: 'ai' })]);
    expect(mine).toContain('data-testid="coworker-attribution"');
    expect(mine).toMatch(/text-xs font-medium text-foreground[^>]*>Uy</);
    expect(mine).toContain('data-source-tag="ai"');
    expect(mine).toContain('border-dashed');
    const theirs = section([flight()]);
    expect(theirs).not.toContain('data-testid="coworker-attribution"');
    expect(theirs).not.toContain('border-dashed');
    // An AI draft already sent for approval is no longer the coworker's to review: it keeps its state in words and no header.
    expect(section([flight({ origin: 'ai', state: 'waiting' })])).not.toContain('data-testid="coworker-attribution"');
  });

  it('says plainly when no ad covers the day', () => {
    const html = section([]);
    expect(text(html)).toContain('Chưa có quảng cáo nào chạy ngày này.');
    expect(html).not.toContain('data-testid="day-flight"');
  });

  it('offers a new plan from the day and, with AI on, a draft from the coworker; both only open the Campaigns screen with that day', () => {
    const html = section([]);
    expect(html).toContain('/o/$slug/ads/campaigns?draft=&amp;start=2027-03-11&amp;ask="');
    expect(html).toContain('/o/$slug/ads/campaigns?draft=&amp;start=2027-03-11&amp;ask=true');
    expect(text(html)).toContain('Lên kế hoạch quảng cáo từ ngày này');
    expect(text(html)).toMatch(/Nhờ .+ soạn bản nháp cho ngày này/);
  });

  it('offers no coworker draft with AI off, and no plan at all for a past day, but still lists its flights', () => {
    expect(section([], { aiOn: false })).not.toContain('data-testid="day-flight-ask"');
    expect(section([], { aiOn: false })).toContain('data-testid="day-flight-new"');
    const past = section([flight()], { past: true });
    expect(past).not.toContain('data-testid="day-flight-new"');
    expect(past).not.toContain('data-testid="day-flight-ask"');
    expect(past).toContain('data-testid="day-flight"');
  });

  it('is a labelled region with a heading, and its actions are links a keyboard reaches', () => {
    const html = section([]);
    expect(html).toMatch(/<section aria-labelledby="([^"]+)"[^>]*>\s*<h4 id="\1"/);
    expect(html).toContain('<a ');
  });
});
