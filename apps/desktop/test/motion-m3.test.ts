// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Desktop M3 zero-bloat CSS smooth motion, tactile feedback, disclosures, scroll fades, and reduced-motion hygiene (#9285).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { bindDisclosureToggle } from '../src/capture/ui/home-ui.ts';

const css = readFileSync(fileURLToPath(new URL('../src/capture/ui/styles.css', import.meta.url)), 'utf8');
const homeHtml = readFileSync(fileURLToPath(new URL('../src/capture/ui/home.html', import.meta.url)), 'utf8');
const consentHtml = readFileSync(fileURLToPath(new URL('../src/capture/ui/consent.html', import.meta.url)), 'utf8');
const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as {
  dependencies?: Record<string, string>;
};

describe('Desktop M3 CSS motion tokens, linear() fallbacks, and reduced-motion hygiene (#9285)', () => {
  it('defines motion tokens with zero added npm animation dependencies and no global 0.01ms reset', () => {
    for (const token of [
      '--motion-duration-press',
      '--motion-duration-fast',
      '--motion-duration-panel',
      '--motion-duration-disclosure',
      '--motion-duration-reduced',
    ]) {
      expect(css).toContain(`${token}:`);
    }
    expect(css).not.toContain('0.01ms');
    expect(css).toContain('@media (prefers-reduced-motion: no-preference)');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    for (const lib of ['framer-motion', 'motion', 'gsap', 'lottie-web', 'react-spring', 'scroll-timeline-polyfill']) {
      expect(pkg.dependencies?.[lib]).toBeUndefined();
    }
  });

  it('writes inline linear() curves preceded by an ease-out fallback and never inside custom properties', () => {
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const lines = stripped.split('\n');
    const linearLines = lines
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => line.includes('linear('));

    expect(linearLines.length).toBeGreaterThanOrEqual(4);
    for (const { line, index } of linearLines) {
      expect(line).not.toMatch(/^\s*--[\w-]+\s*:/);
      const lookback = lines.slice(Math.max(0, index - 8), index + 1).join('\n');
      expect(lookback).toContain('transition-timing-function: ease-out;');
    }
  });

  it('provides tactile press scale without hover scale bloat and keeps high-contrast focus-visible outlines', () => {
    expect(css).toContain('scale: 0.97;');
    expect(css).not.toMatch(/:hover[^{]*\{[^}]*scale\s*:/s);
    expect(css).toContain(':where(a, button, input, select, textarea, summary, [tabindex]):focus-visible');
    expect(css).toContain('outline: 2px solid var(--focus-ring);');
  });

  it('implements @starting-style, separate allow-discrete, intrinsic/grid disclosures, scroll fades, and typography', () => {
    expect(css).toContain('@starting-style');
    expect(css).toContain('transition-behavior: allow-discrete;');
    expect(css).not.toMatch(/transition:\s*[^;]*allow-discrete/);
    expect(css).toContain('interpolate-size: allow-keywords;');
    expect(css).toContain('grid-template-rows: 1fr;');
    expect(css).toContain('grid-template-rows: 0fr;');
    expect(css).toContain('@supports ((animation-timeline: scroll()) and (animation-range: 0% 100%))');
    expect(css).toContain('@property --fade-start');
    expect(css).toContain('@property --fade-end');
    expect(css).toContain('animation-timeline: scroll(self block);');
    expect(css).toContain('scroll-padding-block: var(--fade-size);');
    expect(css).toContain('font-variant-numeric: tabular-nums;');
    expect(css).toContain('text-wrap: balance;');
  });

  it('wires disclosure markup in home.html and consent.html without inline styles', () => {
    for (const htmlFile of ['home.html', 'consent.html', 'pill.html', 'quick-add.html', 'settings.html'] as const) {
      const html = readFileSync(fileURLToPath(new URL(`../src/capture/ui/${htmlFile}`, import.meta.url)), 'utf8');
      expect(html).not.toMatch(/\sstyle=/);
    }
    expect(homeHtml).toContain('id="home-upcoming-toggle"');
    expect(homeHtml).toContain('id="home-upcoming-body" class="home-disclosure-grid"');
    expect(homeHtml).toContain('id="home-recent-toggle"');
    expect(homeHtml).toContain('id="home-recent-body" class="home-disclosure-grid"');
    expect(homeHtml).toContain('id="home-perms-toggle"');
    expect(homeHtml).toContain('id="home-mac-perms-body" class="home-disclosure-grid"');
    expect(consentHtml).toContain('class="template-disclosure"');
    expect(consentHtml).toContain('class="notice-disclosure"');
  });
});

describe('Desktop bindDisclosureToggle helper (#9285)', () => {
  it('syncs aria-expanded, data-open, inert, and accessible toggle labels across clicks', () => {
    const toggleAttrs: Record<string, string> = { 'aria-expanded': 'true' };
    const bodyAttrs: Record<string, string> = { 'data-open': 'true' };
    const bodyDataset: Record<string, string | undefined> = { open: 'true' };
    const listeners: Array<() => void> = [];

    const toggle = {
      textContent: 'Thu gọn',
      setAttribute(name: string, value: string) {
        toggleAttrs[name] = value;
      },
      getAttribute(name: string) {
        return toggleAttrs[name] ?? null;
      },
      addEventListener(type: string, cb: () => void) {
        if (type === 'click') listeners.push(cb);
      },
    };
    const body = {
      dataset: bodyDataset,
      setAttribute(name: string, value: string) {
        bodyAttrs[name] = value;
      },
      removeAttribute(name: string) {
        delete bodyAttrs[name];
      },
    };

    bindDisclosureToggle({ toggle, body, label: 'Cuộc họp sắp tới' });

    expect(toggleAttrs['aria-expanded']).toBe('true');
    expect(toggleAttrs['aria-label']).toBe('Thu gọn Cuộc họp sắp tới');
    expect(bodyDataset.open).toBe('true');
    expect('inert' in bodyAttrs).toBe(false);

    listeners[0]?.();
    expect(toggleAttrs['aria-expanded']).toBe('false');
    expect(toggleAttrs['aria-label']).toBe('Mở rộng Cuộc họp sắp tới');
    expect(toggle.textContent).toBe('Mở rộng');
    expect(bodyDataset.open).toBe('false');
    expect(bodyAttrs.inert).toBe('');

    listeners[0]?.();
    expect(toggleAttrs['aria-expanded']).toBe('true');
    expect(toggleAttrs['aria-label']).toBe('Thu gọn Cuộc họp sắp tới');
    expect(toggle.textContent).toBe('Thu gọn');
    expect(bodyDataset.open).toBe('true');
    expect('inert' in bodyAttrs).toBe(false);
  });
});
