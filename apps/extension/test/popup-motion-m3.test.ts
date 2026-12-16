// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Extension M3 zero-bloat CSS smooth motion, tactile feedback, disclosures, scroll fades, and reduced-motion hygiene (#9285).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createPopupDisclosureController } from '../src/popup-disclosure.ts';

const popupCss = readFileSync(fileURLToPath(new URL('../src/popup.css', import.meta.url)), 'utf8');
const connectedCss = readFileSync(fileURLToPath(new URL('../src/connected.css', import.meta.url)), 'utf8');
const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as {
  dependencies?: Record<string, string>;
};

describe('Extension M3 CSS motion tokens, linear() fallbacks, and reduced-motion hygiene (#9285)', () => {
  it('defines motion tokens with zero added npm dependencies and no global 0.01ms reset', () => {
    for (const token of [
      '--motion-duration-press',
      '--motion-duration-fast',
      '--motion-duration-panel',
      '--motion-duration-disclosure',
      '--motion-duration-reduced',
    ]) {
      expect(popupCss).toContain(`${token}:`);
    }
    expect(popupCss).not.toContain('0.01ms');
    expect(connectedCss).not.toContain('0.01ms');
    expect(popupCss).toContain('@media (prefers-reduced-motion: no-preference)');
    expect(popupCss).toContain('@media (prefers-reduced-motion: reduce)');
    for (const lib of ['framer-motion', 'motion', 'gsap', 'lottie-web', 'react-spring', 'scroll-timeline-polyfill']) {
      expect(pkg.dependencies?.[lib]).toBeUndefined();
    }
  });

  it('writes inline linear() curves preceded by an ease-out fallback and never inside custom properties', () => {
    for (const stylesheet of [popupCss, connectedCss]) {
      const stripped = stylesheet.replace(/\/\*[\s\S]*?\*\//g, '');
      const lines = stripped.split('\n');
      const linearLines = lines
        .map((line, index) => ({ line, index }))
        .filter(({ line }) => line.includes('linear('));

      expect(linearLines.length).toBeGreaterThanOrEqual(1);
      for (const { line, index } of linearLines) {
        expect(line).not.toMatch(/^\s*--[\w-]+\s*:/);
        const lookback = lines.slice(Math.max(0, index - 8), index + 1).join('\n');
        expect(lookback).toContain('transition-timing-function: ease-out;');
      }
    }
  });

  it('provides tactile press scale without hover scale bloat and high-contrast focus-visible outlines', () => {
    expect(popupCss).toContain('scale: 0.97;');
    expect(popupCss).not.toMatch(/:hover[^{]*\{[^}]*scale\s*:/s);
    expect(popupCss).toContain(':where(a, button, input, select, textarea, summary, [tabindex]):focus-visible');
    expect(popupCss).toContain('outline: 2px solid var(--ring);');
  });

  it('implements @starting-style, separate allow-discrete, intrinsic/grid disclosures, scroll fades, and typography', () => {
    expect(popupCss).toContain('@starting-style');
    expect(connectedCss).toContain('@starting-style');
    expect(popupCss).toContain('transition-behavior: allow-discrete;');
    expect(popupCss).not.toMatch(/transition:\s*[^;]*allow-discrete/);
    expect(popupCss).toContain('interpolate-size: allow-keywords;');
    expect(popupCss).toContain('grid-template-rows: 1fr;');
    expect(popupCss).toContain('grid-template-rows: 0fr;');
    expect(popupCss).toContain('@supports ((animation-timeline: scroll()) and (animation-range: 0% 100%))');
    expect(popupCss).toContain('@property --fade-start');
    expect(popupCss).toContain('@property --fade-end');
    expect(popupCss).toContain('animation-timeline: scroll(self block);');
    expect(popupCss).toContain('scroll-padding-block: var(--fade-size);');
    expect(popupCss).toContain('font-variant-numeric: tabular-nums;');
    expect(popupCss).toContain('text-wrap: balance;');
    expect(connectedCss).toContain('text-wrap: balance;');
  });

  it('keeps popup.html, connected.html, and mic.html free of inline styles', () => {
    for (const htmlFile of ['popup.html', 'connected.html', 'mic.html'] as const) {
      const html = readFileSync(fileURLToPath(new URL(`../src/${htmlFile}`, import.meta.url)), 'utf8');
      expect(html).not.toMatch(/\sstyle=/);
    }
  });
});

describe('Extension createPopupDisclosureController helper (#9285)', () => {
  it('initializes and toggles aria-expanded, data-open, inert, and accessible labels cleanly', () => {
    const toggleAttrs: Record<string, string> = {};
    const bodyAttrs: Record<string, string> = {};
    const updates: boolean[] = [];

    const toggle = {
      textContent: null as string | null,
      setAttribute(name: string, value: string) {
        toggleAttrs[name] = value;
      },
    };
    const body = {
      setAttribute(name: string, value: string) {
        bodyAttrs[name] = value;
      },
      removeAttribute(name: string) {
        delete bodyAttrs[name];
      },
    };

    const ctrl = createPopupDisclosureController({
      toggle,
      body,
      collapseLabel: 'Thu gọn',
      expandLabel: 'Mở rộng',
      sectionLabel: 'Sắp họp',
      initialOpen: true,
      onToggle: (open) => updates.push(open),
    });

    expect(ctrl.isOpen()).toBe(true);
    expect(toggleAttrs['aria-expanded']).toBe('true');
    expect(toggle.textContent).toBe('Thu gọn');
    expect(toggleAttrs['aria-label']).toBe('Thu gọn: Sắp họp');
    expect(bodyAttrs['data-open']).toBe('true');
    expect('inert' in bodyAttrs).toBe(false);

    expect(ctrl.toggleOpen()).toBe(false);
    expect(ctrl.isOpen()).toBe(false);
    expect(toggleAttrs['aria-expanded']).toBe('false');
    expect(toggle.textContent).toBe('Mở rộng');
    expect(toggleAttrs['aria-label']).toBe('Mở rộng: Sắp họp');
    expect(bodyAttrs['data-open']).toBe('false');
    expect(bodyAttrs.inert).toBe('');

    expect(ctrl.toggleOpen()).toBe(true);
    expect(toggleAttrs['aria-expanded']).toBe('true');
    expect(bodyAttrs['data-open']).toBe('true');
    expect('inert' in bodyAttrs).toBe(false);
    expect(updates).toEqual([false, true]);
  });
});
