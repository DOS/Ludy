// SPDX-License-Identifier: AGPL-3.0-only
// Wave 4A-1 UI primitives (#7904): Stepper, StickyActionBar, CollapsibleAlertBar,
// embedded FilterBar, and compact/clickable StatCard.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CollapsibleAlertBar } from '../src/components/collapsible-alert-bar.tsx';
import { FilterBar } from '../src/components/filter-bar.tsx';
import { StatCard } from '../src/components/stat-card.tsx';
import { Stepper } from '../src/components/stepper.tsx';
import { StickyActionBar } from '../src/components/sticky-action-bar.tsx';

describe('Stepper', () => {
  const steps = [
    { id: 'draft', label: 'Draft' },
    { id: 'review', label: 'Review', description: 'Check details' },
    { id: 'approve', label: 'Approve' },
    { id: 'done', label: 'Done', disabled: true },
  ] as const;

  it('renders semantic nav/ol, aria-current="step", and completed/current/upcoming states', () => {
    const html = renderToStaticMarkup(
      createElement(Stepper, { steps, currentStep: 1, ariaLabel: 'Payroll steps' }),
    );
    expect(html).toContain('<nav');
    expect(html).toContain('aria-label="Payroll steps"');
    expect(html).toContain('<ol');
    expect(html).toContain('overflow-x-auto');
    expect(html).toContain('data-status="completed"');
    expect(html).toContain('data-status="current"');
    expect(html).toContain('data-status="upcoming"');
    expect(html).toContain('aria-current="step"');
    expect(html).toContain('bg-primary text-primary-foreground');
    expect(html).toContain('border-2 border-primary bg-card text-primary');
    expect(html).toContain('>2<');
    expect(html).toContain('>3<');
  });

  it('renders interactive buttons with 44px mobile touch targets when onStepClick is set', () => {
    const html = renderToStaticMarkup(
      createElement(Stepper, {
        steps,
        currentStep: 1,
        onStepClick: () => undefined,
      }),
    );
    expect(html.match(/data-slot="stepper-trigger"/g)?.length).toBe(3);
    expect(html).toContain('max-md:min-h-11');
    expect(html).toContain('focus-visible:ring-ring/50');
    expect(html).toMatch(/<button[^>]*aria-current="step"/);
  });
});

describe('StickyActionBar', () => {
  it('defaults to sticky placement with polite live region and mobile touch targets', () => {
    const html = renderToStaticMarkup(
      createElement(StickyActionBar, {
        status: '3 selected',
        actions: createElement('button', { type: 'button' }, 'Approve'),
      }),
    );
    expect(html).toContain('data-slot="sticky-action-bar"');
    expect(html).toContain('data-placement="sticky"');
    expect(html).toContain('sticky bottom-0');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('3 selected');
    expect(html).toContain('[&amp;_button]:max-md:min-h-11');
  });

  it('supports card-footer placement without sticky positioning', () => {
    const html = renderToStaticMarkup(
      createElement(StickyActionBar, {
        placement: 'card-footer',
        status: 'Ready',
      }),
    );
    expect(html).toContain('data-placement="card-footer"');
    expect(html).toContain('rounded-b-xl');
    expect(html).toContain('bg-muted/50');
    expect(html).not.toContain('sticky bottom-0');
  });
});

describe('CollapsibleAlertBar', () => {
  it('renders collapsed non-blocking warning strip without role="alert"', () => {
    const html = renderToStaticMarkup(
      createElement(
        CollapsibleAlertBar,
        { title: '2 invoices missing tax ID', count: 2 },
        createElement('p', null, 'Details here'),
      ),
    );
    expect(html).toContain('data-slot="collapsible-alert-bar"');
    expect(html).toContain('data-tone="warning"');
    expect(html).not.toContain('role="alert"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('max-md:min-h-11');
    expect(html).toContain('border-warning/30');
    expect(html).toContain('bg-warning/10');
    expect(html).toContain('>2<');
    expect(html).not.toContain('Details here');
  });

  it('expands into a labelled region when open and supports info tone', () => {
    const html = renderToStaticMarkup(
      createElement(
        CollapsibleAlertBar,
        {
          title: 'Sync notice',
          tone: 'info',
          defaultOpen: true,
          actions: createElement('button', { type: 'button' }, 'Retry'),
        },
        createElement('p', null, 'Queued for next run'),
      ),
    );
    expect(html).toContain('data-tone="info"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('role="region"');
    expect(html).toContain('Queued for next run');
    expect(html).toContain('data-slot="collapsible-alert-bar-actions"');
  });
});

describe('FilterBar', () => {
  it('preserves standalone default and hides clear button when no active filters', () => {
    const html = renderToStaticMarkup(
      createElement(FilterBar, {
        search: createElement('input', { type: 'search' }),
        hasActiveFilters: false,
        onClearAll: () => undefined,
      }),
    );
    expect(html).toContain('data-variant="standalone"');
    expect(html).not.toContain('bg-muted/40');
    expect(html).not.toContain('data-slot="filter-bar-clear"');
  });

  it('renders embedded muted strip and conditional ml-auto clear button', () => {
    const html = renderToStaticMarkup(
      createElement(FilterBar, {
        variant: 'embedded',
        hasActiveFilters: true,
        onClearAll: () => undefined,
        clearLabel: 'Reset filters',
      }),
    );
    expect(html).toContain('data-variant="embedded"');
    expect(html).toContain('bg-muted/40');
    expect(html).toContain('border-b border-border');
    expect(html).toContain('px-4 py-2.5');
    expect(html).toContain('data-slot="filter-bar-clear"');
    expect(html).toContain('ml-auto');
    expect(html).toContain('Reset filters');
  });
});

describe('StatCard', () => {
  it('supports compact density and tabular-nums whitespace-nowrap values', () => {
    const html = renderToStaticMarkup(
      createElement(StatCard, {
        label: 'Overdue',
        value: '12.500.000 d',
        density: 'compact',
      }),
    );
    expect(html).toContain('data-density="compact"');
    expect(html).toContain('px-3 py-2.5');
    expect(html).toContain('text-lg');
    expect(html).toContain('tabular-nums whitespace-nowrap');
  });

  it('renders as a button with aria-pressed and 44px mobile target when clickable', () => {
    const html = renderToStaticMarkup(
      createElement(StatCard, {
        label: 'Pending approval',
        value: '8',
        density: 'compact',
        active: true,
        onClick: () => undefined,
      }),
    );
    expect(html).toMatch(/^<button[^>]*type="button"/);
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('data-active=""');
    expect(html).toContain('border-primary bg-primary/5');
    expect(html).toContain('max-md:min-h-11');
  });
});
