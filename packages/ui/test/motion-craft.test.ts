// SPDX-License-Identifier: AGPL-3.0-only
/// <reference types="node" />
// Stage 30 (S30-1) UI motion craft & polish tests (#9202): verifies compositor-only skeleton shimmer,
// content-visibility containment utility, oklab secondary hover mix, modal backdrop-blur, and table scrollFade focus framing.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Button } from '../src/components/button.tsx';
import { Skeleton } from '../src/components/skeleton.tsx';
import { Table, TableBody, TableCell, TableRow } from '../src/components/table.tsx';

const readSrc = (relPath: string): string =>
  readFileSync(fileURLToPath(new URL(`../src/${relPath}`, import.meta.url)), 'utf8');

const globalsCss = readSrc('styles/globals.css');

describe('globals.css shimmer and content-visibility utilities (#9202)', () => {
  it('provides ludy-cv-auto and compositor-only ludy-skeleton-shimmer with reduced-motion and forced-colors fallbacks', () => {
    expect(globalsCss).toContain('@utility ludy-cv-auto');
    expect(globalsCss).toContain('content-visibility: auto;');
    expect(globalsCss).toContain('contain-intrinsic-size: auto 320px;');
    expect(globalsCss).toContain('contain: layout style paint;');
    expect(globalsCss).toContain('content-visibility: visible;');
    expect(globalsCss).toContain('@utility ludy-skeleton-shimmer');
    expect(globalsCss).toContain('transform: translateX(-100%);');
    expect(globalsCss).toContain('transform: translateX(100%);');
    expect(globalsCss).toContain('color-mix(in oklab, var(--foreground) 6%, transparent)');
    expect(globalsCss).toContain('@media (forced-colors: active)');
  });
});

describe('Button oklab hover & modal overlay backdrop blur (#9202)', () => {
  it('uses oklab color-mix on secondary hover and subtle backdrop-blur-[2px] on Dialog/Sheet overlays', () => {
    const html = renderToStaticMarkup(createElement(Button, { variant: 'secondary' }, 'Save'));
    expect(html).toContain('ludy-tactile');
    expect(html).toContain('color-mix(in_oklab,var(--secondary),var(--foreground)_5%)');
    expect(html).not.toContain('in_oklch');

    expect(readSrc('components/dialog.tsx')).toContain('backdrop-blur-[2px]');
    expect(readSrc('components/sheet.tsx')).toContain('backdrop-blur-[2px]');
  });
});

describe('Skeleton & Table craft (#9202)', () => {
  it('upgrades Skeleton to compositor shimmer with reduced-motion and forced-colors safety', () => {
    const html = renderToStaticMarkup(createElement(Skeleton, { className: 'h-4 w-24' }));
    expect(html).toContain('data-slot="skeleton"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('motion-safe:ludy-skeleton-shimmer');
    expect(html).toContain('motion-reduce:animate-none');
    expect(html).not.toContain('animate-pulse');
  });

  it('adds row hover transition, tabular numerals, and optional scrollFade wrapper keeping focus ring unclipped', () => {
    const basic = renderToStaticMarkup(
      createElement(
        Table,
        { container: { tabIndex: 0 } },
        createElement(TableBody, null, createElement(TableRow, null, createElement(TableCell, null, '100'))),
      ),
    );
    expect(basic).toContain('transition-colors duration-100');
    expect(basic).toContain('tabular-nums');
    expect(basic).toContain('focus-visible:outline-ring');
    expect(basic).toContain('focus-visible:ring-3');
    expect(basic).not.toContain('focus-visible:outline-none');
    expect(basic).not.toContain('scroll-fade-x');
    expect(basic).not.toContain('table-scroll-frame');

    const faded = renderToStaticMarkup(
      createElement(
        Table,
        { scrollFade: true, container: { tabIndex: 0 } },
        createElement(TableBody, null, createElement(TableRow, null, createElement(TableCell, null, '200'))),
      ),
    );
    expect(faded).toContain('data-slot="table-scroll-frame"');
    expect(faded).toContain('has-[[data-slot=table-container]:focus-visible]:outline-ring');
    expect(faded).toContain('has-[[data-slot=table-container]:focus-visible]:ring-3');
    expect(faded).toContain('scroll-fade-x');
    expect(faded).not.toMatch(/<div[^>]*data-slot="table-container"[^>]*focus-visible:ring-/);
  });
});
