// SPDX-License-Identifier: AGPL-3.0-only
// UX-A (#9227): Shared @ludy/ui interactive primitives polish:
//   - Tabs: native Indicator across default/line variants, forced-colors system tokens, motion-safe spring timing
//   - Popover: crisp @starting-style opacity reveal preserving exact 44px mobile touch targets without subpixel shift
//   - Sheet & Dialog: spring entrance curves + SheetBody data-attribute scroll-fade-y & overscroll-contain
//   - DisclosureCard: interpolate-size + cross-browser grid-template-rows: 0fr -> 1fr fallback guarded on :not([hidden])
//   - SegmentedControl: data-animate spring pill transition + forced-colors visibility
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DisclosureCard } from '../src/components/disclosure-card.tsx';
import { SegmentedControl, SegmentedControlItem } from '../src/components/segmented-control.tsx';
import { SheetBody } from '../src/components/sheet.tsx';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../src/components/tabs.tsx';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('UX-A (#9227): Tabs, SegmentedControl, DisclosureCard, Sheet/Dialog, and Popover primitives', () => {
  it('renders Tabs with native Indicator, aria-selected, forced-colors visibility, and motion-safe after transitions', () => {
    const defaultTabs = renderToStaticMarkup(
      createElement(
        Tabs,
        { defaultValue: 'overview' },
        createElement(
          TabsList,
          null,
          createElement(TabsTrigger, { value: 'overview' }, 'Overview'),
          createElement(TabsTrigger, { value: 'audit' }, 'Audit'),
        ),
        createElement(TabsContent, { value: 'overview' }, 'Overview panel'),
      ),
    );
    expect(defaultTabs).toContain('data-slot="tabs-indicator"');
    expect(defaultTabs).toContain('aria-selected="true"');
    expect(defaultTabs).toContain('aria-selected="false"');
    expect(defaultTabs).toContain('forced-colors:border-[Highlight]');
    expect(defaultTabs).toContain('motion-safe:after:transition-opacity');

    const lineTabs = renderToStaticMarkup(
      createElement(
        Tabs,
        { defaultValue: 'overview' },
        createElement(
          TabsList,
          { variant: 'line' },
          createElement(TabsTrigger, { value: 'overview' }, 'Overview'),
          createElement(TabsTrigger, { value: 'audit' }, 'Audit'),
        ),
      ),
    );
    expect(lineTabs).toContain('data-slot="tabs-indicator"');
    expect(lineTabs).toContain('forced-colors:bg-[CanvasText]');
    expect(lineTabs).toContain('forced-colors:after:bg-[CanvasText]');
  });

  it('adds scroll-fade-y and overscroll-contain to SheetBody while avoiding perpetual ScrollTimeline animations', () => {
    const bodyHtml = renderToStaticMarkup(createElement(SheetBody, null, createElement('p', null, 'Fields')));
    expect(bodyHtml).toContain('data-slot="sheet-body"');
    expect(bodyHtml).toContain('scroll-fade-y');
    expect(bodyHtml).toContain('overscroll-contain');
    expect(bodyHtml).toContain('flex-1');
    expect(bodyHtml).toContain('overflow-y-auto');

    const sheetSrc = read('../src/components/sheet.tsx');
    expect(sheetSrc).toContain('data-scroll-top');
    expect(sheetSrc).toContain('data-scroll-bottom');

    const css = read('../src/styles/globals.css');
    expect(css).toContain("[data-slot='sheet-body'].scroll-fade-y");
    expect(css).toContain('animation: none;');
  });

  it('adds cross-browser DisclosureCard grid wrapper while preserving closed/keepMounted accessibility attributes', () => {
    const closedMountedHtml = renderToStaticMarkup(
      createElement(DisclosureCard, {
        title: 'Advanced options',
        keepMounted: true,
        children: createElement('p', null, 'Details'),
      }),
    );
    expect(closedMountedHtml).toContain('aria-expanded="false"');
    expect(closedMountedHtml).toContain('data-slot="disclosure-card-content"');
    expect(closedMountedHtml).toContain('ludy-disclosure-content');
    // Uses overflow-clip (not overflow-hidden) so opening height transitions never create a
    // programmatic scroll container that shifts inner controls between mousedown and mouseup (#12433),
    // and keeps min-w-0 so the Safari/Firefox grid fallback still lets inner overflow-x-auto regions shrink.
    expect(closedMountedHtml).toContain('min-h-0 min-w-0 overflow-clip');
    expect(closedMountedHtml).not.toContain('overflow-hidden');
    expect(closedMountedHtml).toContain('hidden=""');
    expect(closedMountedHtml).toContain('inert=""');

    const openHtml = renderToStaticMarkup(
      createElement(DisclosureCard, {
        title: 'Advanced options',
        defaultOpen: true,
        children: createElement('p', null, 'Visible details'),
      }),
    );
    expect(openHtml).toContain('aria-expanded="true"');
    expect(openHtml).toContain('role="region"');
    expect(openHtml).toContain('Visible details');
    expect(openHtml).not.toContain('inert=""');
  });

  it('adds forced-colors visibility and data-animate spring gating on SegmentedControl', () => {
    const html = renderToStaticMarkup(
      createElement(
        SegmentedControl,
        { value: 'list', onValueChange: () => undefined, 'aria-label': 'View mode' },
        createElement(SegmentedControlItem, { value: 'list' }, 'List'),
        createElement(SegmentedControlItem, { value: 'board' }, 'Board'),
      ),
    );
    expect(html).toContain('forced-colors:border-[Highlight]');

    const segSrc = read('../src/components/segmented-control.tsx');
    expect(segSrc).toContain('data-animate={indicator.animate ? "" : undefined}');
    expect(segSrc).toContain('forced-colors:border forced-colors:border-[Highlight]');
  });

  it('keeps Popover free of subpixel transforms while configuring sliding indicator springs and grid disclosure fallback', () => {
    const css = read('../src/styles/globals.css');

    // Popover keeps crisp @starting-style opacity reveal without scale/translate so 44px mobile touch targets
    // inside never dip to 43.9999px during transition frames (#9198, #9227).
    const popoverSectionStart = css.indexOf("[data-slot='popover-content'],");
    expect(popoverSectionStart).toBeGreaterThan(-1);
    const popoverSection = css.slice(popoverSectionStart, css.indexOf('/* Tooltip popups'));
    expect(popoverSection).toContain('transition-property: opacity, display, overlay;');
    expect(popoverSection).toContain('transition-duration: 0s;');
    expect(popoverSection).not.toContain('scale:');
    expect(popoverSection).not.toContain('translate:');

    // Sliding Tabs & SegmentedControl indicator spring timing under prefers-reduced-motion: no-preference.
    expect(css).toContain("[data-slot='tabs-indicator']:not([data-activation-direction='none'])");
    expect(css).toContain("[data-slot='segmented-control-indicator'][data-animate]");
    expect(css).toContain('linear(0, 0.45 15%, 1.03 40%, 0.995 68%, 1)');

    // Cross-browser DisclosureCard grid-template-rows: 0fr -> 1fr fallback guarded on :not([hidden]).
    expect(css).toContain('@supports not (interpolate-size: allow-keywords)');
    expect(css).toContain('.ludy-disclosure-content:not([hidden])');
    expect(css).toContain('grid-template-rows: 0fr;');
    expect(css).toContain('grid-template-rows: 1fr;');

    // Popover component keeps origin-(--transform-origin) and inert closing guard.
    const popoverSrc = read('../src/components/popover.tsx');
    expect(popoverSrc).toContain('origin-(--transform-origin)');
    expect(popoverSrc).toContain('render={renderInertWhenClosed}');
    expect(popoverSrc).toContain('data-closed:pointer-events-none');
  });
});
