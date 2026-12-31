// SPDX-License-Identifier: AGPL-3.0-only
// Wave 22 Slice 1 (#9214, #9213): GPU-composited motion tokens, 3-tier dark elevation,
// View Transitions + reduced-motion resets, Collapsible height reveal, sliding Tabs/SegmentedControl,
// TableCell tabular numerals, tactile Button, and unified overlay springs.
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Button } from '../src/components/button.tsx';
import { Checkbox } from '../src/components/checkbox.tsx';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../src/components/collapsible.tsx';
import { DisclosureCard } from '../src/components/disclosure-card.tsx';
import { SegmentedControl, SegmentedControlItem } from '../src/components/segmented-control.tsx';
import { Table, TableBody, TableCell, TableRow } from '../src/components/table.tsx';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../src/components/tabs.tsx';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('Wave 22 CSS motion tokens, View Transitions, and dark mode elevation', () => {
  it('defines 3-tier dark elevation and Modern Web Guidance motion tokens in packages/ui globals.css', () => {
    const css = read('../src/styles/globals.css');

    // Light surface polarity: calm cool-gray outer L-frame (--sidebar) behind pure-white workspace sheet (--background) (#13449).
    expect(css).toContain('--background: oklch(1 0 0);');
    expect(css).toContain('--sidebar: oklch(0.955 0.004 290);');
    expect(css).toContain('--sidebar-accent: oklch(0.915 0.006 290);');

    // Dark surface elevation steps cleanly along the neutral graphite ramp from outer L-frame sidebar (0.205) -> workspace background (0.238) -> card (0.268) -> popover (0.298) (#13449, #14099).
    expect(css).toContain('--sidebar: oklch(0.205 0.002 260);');
    expect(css).toContain('--background: oklch(0.238 0.003 260);');
    expect(css).toContain('--card: oklch(0.268 0.003 260);');
    expect(css).toContain('--popover: oklch(0.298 0.004 260);');
    expect(css).toContain('--muted: oklch(0.278 0.003 260);');
    expect(css).toContain('--accent: oklch(0.31 0.004 260);');

    // GPU motion tokens and inline springs (inline linear() curves live on component rules in @layer components).
    expect(css).toContain('interpolate-size: allow-keywords;');
    expect(css).toContain('--ease-out-expo: cubic-bezier(0.16, 1, 0.3, 1);');
    expect(css).toContain('--motion-duration-press: 120ms;');
    expect(css).toContain('--motion-duration-fast: 100ms;');
    expect(css).toContain('--motion-duration-overlay: 120ms;');
    expect(css).toContain('--motion-duration-sheet: 140ms;');
    expect(css).toContain('--motion-duration-reduced: 80ms;');
    expect(css).toContain('--dur-fast: 130ms;');
    expect(css).toContain('--dur-med: 200ms;');
    expect(css).toContain('--dur-spring: 260ms;');
    expect(css).toContain('--specular-top: inset 0 1px 0 oklch(1 0 0 / 0.72);');
    expect(css).toContain('--specular-top: inset 0 1px 0 oklch(1 0 0 / 0.08);');
    expect(css).toContain('@keyframes ludy-check-draw');
    expect(css).toContain('@keyframes ludy-check-pop');

    // Selective typography wrapping (never `*`).
    expect(css).toMatch(/h1,\s*h2,\s*h3\s*\{\s*text-wrap:\s*balance;\s*\}/);
    expect(css).toMatch(/p\s*\{\s*text-wrap:\s*pretty;\s*\}/);
    expect(css).not.toMatch(/\*\s*\{[^}]*text-wrap/);

    // View Transitions and strict reduced-motion coverage.
    expect(css).toContain('::view-transition {\n  pointer-events: none;\n}');
    expect(css).toContain('::view-transition-group(.vt-card)');
    expect(css).toContain('::view-transition-old(.vt-card),');
    expect(css).toContain('::view-transition-new(.vt-card)');
    const reduceBlockStart = css.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(reduceBlockStart).toBeGreaterThan(-1);
    const reduceBlock = css.slice(reduceBlockStart);
    expect(reduceBlock).toContain('::view-transition-group(*),');
    expect(reduceBlock).toContain('::view-transition-old(*),');
    expect(reduceBlock).toContain('::view-transition-new(*)');
    expect(reduceBlock).toContain('animation: none !important;');
  });

  it('mirrors motion tokens, View Transitions, and reduced-motion resets in apps/web globals.css', () => {
    const webCss = read('../../../apps/web/src/app/globals.css');
    expect(webCss).toContain('interpolate-size: allow-keywords;');
    expect(webCss).toContain('--ease-out-expo: cubic-bezier(0.16, 1, 0.3, 1);');
    expect(webCss).toContain('--dur-fast: 130ms;');
    expect(webCss).toContain('--dur-med: 200ms;');
    expect(webCss).toContain('--dur-spring: 260ms;');
    expect(webCss).toMatch(/p\s*\{\s*text-wrap:\s*pretty;\s*\}/);
    expect(webCss).toContain('::view-transition-group(.vt-card)');
    expect(webCss).toContain('::view-transition-group(*)');
  });
});

describe('Wave 22 Collapsible and DisclosureCard primitives', () => {
  it('links trigger and panel with aria-expanded, omits closed non-keepMounted content, and marks keepMounted closed content inert', () => {
    const closedHtml = renderToStaticMarkup(
      createElement(
        Collapsible,
        { open: false },
        createElement(CollapsibleTrigger, null, 'Details'),
        createElement(CollapsibleContent, null, createElement('p', null, 'Hidden body')),
      ),
    );
    expect(closedHtml).toContain('data-slot="collapsible"');
    expect(closedHtml).toContain('data-slot="collapsible-trigger"');
    expect(closedHtml).toContain('aria-expanded="false"');
    expect(closedHtml).not.toContain('Hidden body');

    const keepMountedClosedHtml = renderToStaticMarkup(
      createElement(
        Collapsible,
        { open: false },
        createElement(CollapsibleTrigger, null, 'Details'),
        createElement(CollapsibleContent, { keepMounted: true }, createElement('button', { type: 'button' }, 'Focusable inside')),
      ),
    );
    expect(keepMountedClosedHtml).toContain('aria-expanded="false"');
    expect(keepMountedClosedHtml).toContain('data-slot="collapsible-content"');
    expect(keepMountedClosedHtml).toContain('hidden=""');
    expect(keepMountedClosedHtml).toContain('inert=""');
    expect(keepMountedClosedHtml).toContain('h-auto');
    expect(keepMountedClosedHtml).toContain('overflow-clip');
    expect(keepMountedClosedHtml).not.toContain('overflow-hidden');
    expect(keepMountedClosedHtml).toContain('data-closed:h-0');
    expect(keepMountedClosedHtml).toContain('data-starting-style:h-0');
    expect(keepMountedClosedHtml).toContain('data-ending-style:h-0');
    expect(keepMountedClosedHtml).toContain('data-closed:pointer-events-none');

    const openHtml = renderToStaticMarkup(
      createElement(
        Collapsible,
        { open: true },
        createElement(CollapsibleTrigger, null, 'Details'),
        createElement(CollapsibleContent, null, createElement('p', null, 'Visible body')),
      ),
    );
    expect(openHtml).toContain('aria-expanded="true"');
    expect(openHtml).toContain('Visible body');
    expect(openHtml).not.toContain('inert=""');
    const ariaControlsMatch = /aria-controls="([^"]+)"/.exec(openHtml);
    expect(ariaControlsMatch?.[1]).toBeTruthy();
    expect(openHtml).toContain(`id="${ariaControlsMatch?.[1]}"`);
  });

  it('keeps DisclosureCard closed SSR contract, region labelling, and open rotation', () => {
    const closedCard = renderToStaticMarkup(
      createElement(DisclosureCard, {
        title: 'Advanced regime',
        summary: 'Optional settings',
        children: createElement('p', null, 'Secret text'),
      }),
    );
    expect(closedCard).toContain('data-slot="disclosure-card"');
    expect(closedCard).toContain('aria-expanded="false"');
    expect(closedCard).not.toContain('data-open=');
    expect(closedCard).not.toContain('Secret text');
    expect(closedCard).not.toContain('rotate-90');

    const openCard = renderToStaticMarkup(
      createElement(DisclosureCard, {
        title: 'Advanced regime',
        defaultOpen: true,
        children: createElement('p', null, 'Visible text'),
      }),
    );
    expect(openCard).toContain('aria-expanded="true"');
    expect(openCard).toContain('data-open=""');
    expect(openCard).toContain('role="region"');
    expect(openCard).toContain('rotate-90');
    expect(openCard).toContain('Visible text');
  });
});

describe('Wave 22 UI primitives (Button, Checkbox, Table, SegmentedControl, Tabs, Overlays)', () => {
  it('renders tactile Button active scale, TableCell tabular-nums, and animated Checkbox indicator', () => {
    const buttonHtml = renderToStaticMarkup(createElement(Button, null, 'Save'));
    expect(buttonHtml).toContain('ludy-tactile');
    expect(buttonHtml).toContain('motion-safe:active:not-aria-[haspopup]:scale-[0.97]');
    expect(buttonHtml).toContain('focus-visible:outline-ring');
    expect(buttonHtml).not.toContain('transition-all');

    const tableHtml = renderToStaticMarkup(
      createElement(
        Table,
        null,
        createElement(
          TableBody,
          null,
          createElement(TableRow, null, createElement(TableCell, null, '1.250.000')),
        ),
      ),
    );
    expect(tableHtml).toMatch(/<td[^>]*data-slot="table-cell"[^>]*\btabular-nums\b/);

    const checkboxHtml = renderToStaticMarkup(createElement(Checkbox, { defaultChecked: true, 'aria-label': 'Approve' }));
    expect(checkboxHtml).toContain('data-slot="checkbox-indicator"');
    expect(checkboxHtml).not.toContain('transition-none');
    expect(checkboxHtml).toContain('ludy-check-pop');
    expect(checkboxHtml).toContain('ludy-check-draw');
  });

  it('renders SSR-safe SegmentedControl fallback and TabsIndicator in TabsList', () => {
    const segHtml = renderToStaticMarkup(
      createElement(
        SegmentedControl,
        { value: 'day', onValueChange: () => undefined, 'aria-label': 'Granularity' },
        createElement(SegmentedControlItem, { value: 'day' }, 'Day'),
        createElement(SegmentedControlItem, { value: 'week' }, 'Week'),
      ),
    );
    expect(segHtml).toContain('bg-background text-foreground shadow-xs');

    const defaultTabsHtml = renderToStaticMarkup(
      createElement(
        Tabs,
        { defaultValue: 'all' },
        createElement(
          TabsList,
          null,
          createElement(TabsTrigger, { value: 'all' }, 'All'),
          createElement(TabsTrigger, { value: 'open' }, 'Open'),
        ),
        createElement(TabsContent, { value: 'all' }, 'Panel A'),
      ),
    );
    expect(defaultTabsHtml).toContain('data-slot="tabs-indicator"');
    expect(defaultTabsHtml).toContain('not-data-[activation-direction=none]:motion-safe:transition-[translate,width,height]');

    const lineTabsHtml = renderToStaticMarkup(
      createElement(
        Tabs,
        { defaultValue: 'all' },
        createElement(
          TabsList,
          { variant: 'line' },
          createElement(TabsTrigger, { value: 'all' }, 'All'),
        ),
      ),
    );
    expect(lineTabsHtml).toContain('data-slot="tabs-indicator"');
    expect(lineTabsHtml).toContain('w-(--active-tab-width)');
    expect(lineTabsHtml).not.toContain('overflow-x-clip');
    expect(lineTabsHtml).not.toContain('max-w-full');
  });

  it('uses unified origin-(--transform-origin), inert closing guards, and overlay compositor polish without shadow/border clashes', () => {
    const css = read('../src/styles/globals.css');
    expect(css).toContain('@starting-style');
    expect(css).toContain('transition-behavior: allow-discrete;');
    expect(css).toContain("[data-slot='popover-content']");
    expect(css).toContain('transition-duration: 0s;');

    const popupMotionSrc = read('../src/components/popup-motion.ts');
    expect(popupMotionSrc).toContain('renderInertWhenClosed');

    for (const file of ['popover', 'dropdown-menu', 'tooltip', 'menu']) {
      const src = read(`../src/components/${file}.tsx`);
      expect(src, file).toContain('origin-(--transform-origin)');
      expect(src, file).toContain('data-closed:pointer-events-none');
      expect(src, file).toContain('render={renderInertWhenClosed}');
      expect(src, file).not.toContain('shadow-md');
      expect(src, file).not.toContain('shadow-lg');
    }

    for (const file of ['popover', 'dropdown-menu', 'menu']) {
      const src = read(`../src/components/${file}.tsx`);
      expect(src, file).toContain('[--tw-inset-shadow:var(--specular-top)]');
    }

    const segSrc = read('../src/components/segmented-control.tsx');
    expect(segSrc).toContain('MutationObserver');
    expect(segSrc).toContain('[value, size, measure]');
    expect(segSrc).toContain('ludy-tactile');

    const dialogSrc = read('../src/components/dialog.tsx');
    expect(dialogSrc).toContain('data-closed:pointer-events-none');
    expect(dialogSrc).toContain('overscroll-contain');
    expect(dialogSrc).toContain('[--tw-inset-shadow:var(--specular-top)]');

    const sheetSrc = read('../src/components/sheet.tsx');
    expect(sheetSrc).toContain('data-closed:pointer-events-none');
    expect(sheetSrc).toContain('data-side={side}');
    expect(sheetSrc).toContain('overscroll-contain');
    expect(sheetSrc).toContain('[--tw-inset-shadow:var(--specular-top)]');
  });
});
