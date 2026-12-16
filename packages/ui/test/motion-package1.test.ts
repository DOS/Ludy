// SPDX-License-Identifier: AGPL-3.0-only
// Package 1 (#9198): zero-bloat physics motion tokens, inline linear() spring easing with ease-out fallback,
// @starting-style + transition-behavior: allow-discrete top-layer/overlay transitions, tactile controls with
// high-contrast :focus-visible rings, and per-rule reduced-motion hygiene (no global 0.01ms !important reset).
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Button } from '../src/components/button.tsx';
import { Checkbox } from '../src/components/checkbox.tsx';
import { Input } from '../src/components/input.tsx';
import { NativeSelect } from '../src/components/native-select.tsx';
import { SegmentedControl, SegmentedControlItem } from '../src/components/segmented-control.tsx';
import { Switch } from '../src/components/switch.tsx';
import { Tabs, TabsList, TabsTrigger } from '../src/components/tabs.tsx';
import { Textarea } from '../src/components/textarea.tsx';

const css = readFileSync(fileURLToPath(new URL('../src/styles/globals.css', import.meta.url)), 'utf8');
const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as {
  dependencies?: Record<string, string>;
};

describe('Package 1 motion tokens and reduced-motion hygiene (#9198)', () => {
  it('defines GPU-compositor motion duration tokens in globals.css without adding npm dependencies', () => {
    for (const token of [
      '--motion-duration-press',
      '--motion-duration-fast',
      '--motion-duration-overlay',
      '--motion-duration-sheet',
      '--motion-duration-reduced',
    ]) {
      expect(css).toContain(`${token}:`);
    }
    expect(pkg.dependencies?.['framer-motion']).toBeUndefined();
    expect(pkg.dependencies?.motion).toBeUndefined();
  });

  it('writes linear() spring curves inline preceded by an ease-out fallback declaration', () => {
    const linearLines = css
      .split('\n')
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => line.includes('linear(') && !line.trim().startsWith('/*') && !line.trim().startsWith('*'));

    expect(linearLines.length).toBeGreaterThanOrEqual(5);

    // Every linear() declaration must NOT be stored inside a CSS custom property.
    for (const { line } of linearLines) {
      expect(line).not.toMatch(/^\s*--[\w-]+\s*:/);
    }

    // Every block containing linear() must precede it with a transition-timing-function: ease-out fallback.
    const lines = css.split('\n');
    for (const { index } of linearLines) {
      const lookback = lines.slice(Math.max(0, index - 8), index + 1).join('\n');
      expect(lookback).toContain('transition-timing-function: ease-out;');
    }
  });

  it('does not use a global 0.01ms reduced-motion reset and guards spatial motion with no-preference', () => {
    expect(css).not.toContain('animation-duration: 0.01ms');
    expect(css).not.toContain('transition-duration: 0.01ms');
    expect(css).toContain('@media (prefers-reduced-motion: no-preference)');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('uses @starting-style, separate transition-behavior: allow-discrete, and overlay transitions for overlays', () => {
    expect(css).toContain('@starting-style');
    expect(css).toContain('transition-behavior: allow-discrete;');
    // Never place allow-discrete inside a transition: shorthand declaration.
    expect(css).not.toMatch(/transition:\s*[^;]*allow-discrete/);

    for (const slot of [
      "[data-slot='dialog-overlay']",
      "[data-slot='dialog-content']",
      "[data-slot='sheet-overlay']",
      "[data-slot='sheet-content']",
      "[data-slot='vy-drawer-panel']",
      "[data-slot='popover-content']",
      "[data-slot='dropdown-menu-content']",
      "[data-slot='menu-content']",
      "[data-slot='tooltip-content']",
      '[data-toast]',
      'dialog.ludy-top-layer',
      '[popover].ludy-top-layer',
    ]) {
      expect(css).toContain(slot);
    }
    expect(css).toMatch(/transition-property:\s*[^;]*overlay/);
  });
});

describe('Package 1 tactile controls and high-contrast focus-visible rings (#9198)', () => {
  it('gives Button tactile press scale, ludy-tactile transition, and high-contrast focus-visible outline', () => {
    const html = renderToStaticMarkup(createElement(Button, null, 'Save'));
    expect(html).toContain('ludy-tactile');
    expect(html).toContain('motion-safe:active:not-aria-[haspopup]:scale-[0.97]');
    expect(html).toContain('focus-visible:outline-2');
    expect(html).toContain('focus-visible:outline-ring');
    expect(html).not.toContain('transition-all');
  });

  it('gives core interactive controls high-contrast focus-visible outlines and tactile feedback', () => {
    const checkboxHtml = renderToStaticMarkup(createElement(Checkbox, { 'aria-label': 'Agree' }));
    expect(checkboxHtml).toContain('ludy-tactile');
    expect(checkboxHtml).toContain('focus-visible:outline-ring');

    const switchHtml = renderToStaticMarkup(createElement(Switch, { 'aria-label': 'Enable' }));
    expect(switchHtml).toContain('ludy-tactile');
    expect(switchHtml).toContain('ludy-spring-transform');
    expect(switchHtml).toContain('group-focus-visible/switch:outline-ring');

    const tabsHtml = renderToStaticMarkup(
      createElement(
        Tabs,
        { defaultValue: 'a' },
        createElement(TabsList, null, createElement(TabsTrigger, { value: 'a' }, 'Tab A')),
      ),
    );
    expect(tabsHtml).toContain('ludy-tactile');
    expect(tabsHtml).toContain('focus-visible:outline-ring');

    const segHtml = renderToStaticMarkup(
      createElement(
        SegmentedControl,
        { value: 'a', onValueChange: () => undefined },
        createElement(SegmentedControlItem, { value: 'a' }, 'Option A'),
      ),
    );
    expect(segHtml).toContain('ludy-tactile');
    expect(segHtml).toContain('focus-visible:outline-ring');

    const inputHtml = renderToStaticMarkup(createElement(Input, { 'aria-label': 'Name' }));
    expect(inputHtml).toContain('focus-visible:outline-ring');

    const textareaHtml = renderToStaticMarkup(createElement(Textarea, { 'aria-label': 'Notes' }));
    expect(textareaHtml).toContain('focus-visible:outline-ring');

    const selectHtml = renderToStaticMarkup(createElement(NativeSelect, { 'aria-label': 'Type' }));
    expect(selectHtml).toContain('focus-visible:outline-ring');
  });
});
