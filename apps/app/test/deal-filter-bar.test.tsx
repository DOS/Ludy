// SPDX-License-Identifier: AGPL-3.0-only
// The Clarify-style deal filter bar (#3647, #7072, #11028): inline quick-filter pills (My deals, Closing this month,
// No next step / Stale), compact Owner / Close date / Stage controls, More filters popover (Status, Follow-up, Amount
// range), top-level Sort by on both Board and List, and Board-only Card Fields toggle popover.
import type { ReactElement, ReactNode } from 'react';
import { cloneElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { SavedViewSort } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { DEFAULT_DEAL_DISPLAY_PREFS, type DealCardField } from '../src/lib/deal-display-prefs.ts';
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

function render(
  view: 'board' | 'list',
  bar: DealFilterState = EMPTY_DEAL_FILTER,
  locale: 'vi' | 'en' = 'vi',
  sort: SavedViewSort | null = null,
  cardFields: Readonly<Record<DealCardField, boolean>> = DEFAULT_DEAL_DISPLAY_PREFS.cardFields,
): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      <DealFilterBar
        bar={bar}
        setBar={() => undefined}
        sort={sort}
        setSort={() => undefined}
        stages={[{ id: 's1', name: 'Mới', kind: 'open', position: 1, winProbability: 10 }]}
        members={[{ userId: 'u1', email: 'lan@example.test', displayName: 'Lan' }]}
        view={view}
        cardFields={cardFields}
        onToggleCardField={() => undefined}
      />
    </IntlProvider>,
  );
}

describe('DealFilterBar (#11028)', () => {
  it('renders search, quick-filter pills, compact Owner/Close/Stage, More filters, and top-level Sort on both Board and List', () => {
    for (const view of ['board', 'list'] as const) {
      const html = render(view);
      expect(html).toContain('data-slot="filter-bar"');
      expect(html).toContain('data-variant="embedded"');
      expect(html).toContain('id="deal-search"');
      expect(html).toContain('data-testid="deal-quick-mine"');
      expect(html).toContain('data-testid="deal-quick-this-month"');
      expect(html).toContain('data-testid="deal-quick-stale"');
      expect(html).toContain('id="deal-owner"');
      expect(html).toContain('id="deal-close"');
      expect(html).toContain('value="this_month"');
      expect(html).toContain('id="deal-stage"');
      expect(html).toContain('id="deal-sort"');
      expect(html).toContain('data-testid="deal-filter-button"');
      expect(html).toContain('Thêm bộ lọc');
      expect(html).not.toContain('data-testid="deal-filter-count"');
      // Never renders any coworker chat trigger.
      expect(html).not.toContain('Hỏi Dy');
    }
  });

  it('marks active quick-filter pills with aria-pressed="true" across Board and List', () => {
    const html = render('board', { ...EMPTY_DEAL_FILTER, owner: 'me', close: 'this_month', needsFollowUp: 'yes' });
    expect(html).toMatch(/aria-pressed="true"[^>]*data-testid="deal-quick-mine"|data-testid="deal-quick-mine"[^>]*aria-pressed="true"/);
    expect(html).toMatch(/aria-pressed="true"[^>]*data-testid="deal-quick-this-month"|data-testid="deal-quick-this-month"[^>]*aria-pressed="true"/);
    expect(html).toMatch(/aria-pressed="true"[^>]*data-testid="deal-quick-stale"|data-testid="deal-quick-stale"[^>]*aria-pressed="true"/);
  });

  it('counts active secondary controls inside More filters popover (status, follow-up, amount range)', () => {
    const html = render('list', { ...EMPTY_DEAL_FILTER, status: 'won', needsFollowUp: 'yes', amountMin: '1000000' }, 'vi', {
      field: 'amount',
      dir: 'desc',
    });
    expect(html).toContain('data-testid="deal-filter-count"');
    expect(html).toContain('>3 điều kiện đang dùng<');
    for (const id of ['deal-status', 'deal-followup', 'deal-amountMin', 'deal-amountMax']) {
      expect(html).toContain(`id="${id}"`);
    }
  });

  it('renders the Board-only Fields popover with all 6 card field toggles and hidden count badge', () => {
    const boardDefault = render('board');
    expect(boardDefault).toContain('data-testid="deal-fields-button"');
    expect(boardDefault).toContain('data-testid="deal-fields-popover"');
    expect(boardDefault).not.toContain('data-testid="deal-fields-count"');
    for (const field of ['party', 'amount', 'closeDate', 'owner', 'nextStep', 'hygiene']) {
      expect(boardDefault).toContain(`data-testid="deal-field-toggle-${field}"`);
    }

    const boardCustom = render('board', EMPTY_DEAL_FILTER, 'vi', null, {
      ...DEFAULT_DEAL_DISPLAY_PREFS.cardFields,
      hygiene: false,
      owner: false,
    });
    expect(boardCustom).toContain('data-testid="deal-fields-count"');
    expect(boardCustom).toContain('>4/6<');
    expect(boardCustom).toContain('data-testid="deal-fields-reset"');

    const listHtml = render('list');
    expect(listHtml).not.toContain('data-testid="deal-fields-button"');
    expect(listHtml).not.toContain('data-testid="deal-fields-popover"');
  });

  it('renders English labels cleanly', () => {
    const html = render('board', { ...EMPTY_DEAL_FILTER, status: 'lost' }, 'en');
    expect(html).toContain('My deals');
    expect(html).toContain('Closing this month');
    expect(html).toContain('No next step / Stale');
    expect(html).toContain('More filters');
    expect(html).toContain('>1 in use<');
    expect(html).toContain('Fields');
    expect(html).toContain('Card fields');
  });
});
