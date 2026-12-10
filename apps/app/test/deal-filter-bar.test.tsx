// SPDX-License-Identifier: AGPL-3.0-only
// The deal filter bar (#3647, #7072): search stays in the unified toolbar; secondary filters sit inside the Filters popover
// with an active-filter count badge, and the board hides stage, status and sort (the columns say them) unless a view has set one.
import type { ReactElement, ReactNode } from 'react';
import { cloneElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { EMPTY_DEAL_FILTER, type DealFilterState } from '../src/lib/deal-filter.ts';

vi.mock('@ludy/ui/components/popover', async () => {
  const { createElement: h } = await import('react');
  return {
    Popover: ({ children }: { children?: ReactNode }) => h('div', { 'data-slot': 'popover' }, children),
    PopoverTrigger: ({
      render,
      children,
      ...rest
    }: {
      render?: ReactElement;
      children?: ReactNode;
      [k: string]: unknown;
    }) => (render ? cloneElement(render, rest, children) : h('button', rest, children)),
    PopoverContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('div', { 'data-slot': 'popover-content', ...rest }, children),
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('div', { 'data-slot': 'popover-title', ...rest }, children),
  };
});

const { DealFilterBar } = await import('../src/components/deal-filter-bar.tsx');

function render(view: 'board' | 'list', bar: DealFilterState = EMPTY_DEAL_FILTER, locale: 'vi' | 'en' = 'vi', sort: { field: 'amount'; dir: 'desc' } | null = null): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      <DealFilterBar bar={bar} setBar={() => undefined} sort={sort} setSort={() => undefined} stages={[]} members={[]} view={view} />
    </IntlProvider>,
  );
}

describe('DealFilterBar', () => {
  it('shows search and the Filters popover button with no active count badge when empty', () => {
    for (const view of ['board', 'list'] as const) {
      const html = render(view);
      expect(html).toContain('data-slot="filter-bar"');
      expect(html).toContain('data-variant="embedded"');
      expect(html).toContain('id="deal-search"');
      expect(html).toContain('data-testid="deal-filter-button"');
      expect(html).toContain('Bộ lọc');
      expect(html).not.toContain('data-testid="deal-filter-count"');
    }
  });

  it('shows the active filter count badge and includes stage, status and sort in the list popover', () => {
    const html = render('list', { ...EMPTY_DEAL_FILTER, status: 'won', amountMin: '1000000' }, 'vi', { field: 'amount', dir: 'desc' });
    expect(html).toContain('data-testid="deal-filter-count"');
    expect(html).toContain('>3 điều kiện đang dùng<');
    for (const id of ['deal-owner', 'deal-stage', 'deal-status', 'deal-close', 'deal-amountMin', 'deal-amountMax', 'deal-sort']) expect(html).toContain(`id="${id}"`);
  });

  it('on the board leaves out stage, status and sort the columns already say, and keeps owner, close date and amounts', () => {
    const html = render('board', { ...EMPTY_DEAL_FILTER, close: 'overdue' });
    expect(html).toContain('>1 điều kiện đang dùng<');
    expect(html).toContain('id="deal-owner"');
    expect(html).toContain('id="deal-close"');
    expect(html).toContain('id="deal-amountMin"');
    for (const id of ['deal-stage', 'deal-status', 'deal-sort']) expect(html).not.toContain(`id="${id}"`);
  });

  it('on the board still shows a status a saved view has set, so the person can see why cards are missing', () => {
    expect(render('board', { ...EMPTY_DEAL_FILTER, status: 'open' })).toContain('id="deal-status"');
  });

  it('says it in English', () => {
    const html = render('list', { ...EMPTY_DEAL_FILTER, status: 'lost' }, 'en');
    expect(html).toContain('Filters');
    expect(html).toContain('>1 in use<');
  });
});
