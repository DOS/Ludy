// SPDX-License-Identifier: AGPL-3.0-only
// An ad flight chip on the Social calendar (ads W5, #6491) as a person reads it: the state in words, a plan dashed and a launch solid, the AI coworker's draft said to be
// the coworker's, the budget with its currency, a link to the Campaigns screen with the draft open. Rendered on the server.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import type { Flight } from '../src/lib/social-flights.ts';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, params: _params, search, ...rest }: { children?: ReactNode; to?: string; params?: unknown; search?: { draft?: string } } & Record<string, unknown>) => (
    <a href={`${to}?draft=${search?.draft ?? ''}`} {...rest}>
      {children}
    </a>
  ),
}));

const { FlightChip } = await import('../src/components/social-calendar-flights.tsx');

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
