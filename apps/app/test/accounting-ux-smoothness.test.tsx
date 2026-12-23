// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Accounting UI/UX smoothness, reduced-motion safety, offscreen containment,
// matched skeleton dimensions, and mobile 44px touch targets across the top 5 finance workbenches (#11957).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  takeOrgLeftNotice: () => null,
}));

const { RowsSkeleton, TableSkeleton } = await import('../src/components/ui.tsx');

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const APP_SRC = join(ROOT, 'apps', 'app', 'src');

function readAppFile(relPath: string): string {
  return readFileSync(join(APP_SRC, relPath), 'utf8');
}

describe('Accounting UI/UX smoothness and motion stylesheet (#11957)', () => {
  const css = readAppFile('styles/accounting-motion.css');

  it('gates micro-transitions under prefers-reduced-motion: no-preference and disables motion under reduce', () => {
    expect(css).toContain('@media (prefers-reduced-motion: no-preference)');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('@media (forced-colors: active)');
    expect(css).toContain('.accounting-card-hover');
    expect(css).toContain('.accounting-entry-reveal');
    expect(css).toContain('.accounting-panel-reveal');
    expect(css).toContain('.accounting-status-badge');
    expect(css).toContain('.accounting-shimmer [data-slot="skeleton"]');
  });

  it('uses content-visibility: auto with auto contain-intrinsic-block-size, print reset, and fallback', () => {
    expect(css).toContain('.accounting-below-fold');
    expect(css).toContain('.accounting-table-region');
    expect(css).toContain('.accounting-stacked-cv');
    expect(css).toContain('content-visibility: auto;');
    expect(css).toContain('contain-intrinsic-block-size: auto 480px;');
    expect(css).toContain('contain-intrinsic-block-size: auto 500px;');
    expect(css).toContain('@supports not (content-visibility: auto)');
    expect(css).toContain('@media print');
    expect(css).toContain('content-visibility: visible;');
  });

  it('gates hover lift to fine hover pointers so touch devices do not stick', () => {
    expect(css).toContain('@media (hover: hover) and (pointer: fine)');
  });

  it('uses theme tokens only without hardcoded hex or rgb colors', () => {
    const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(code).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(code).not.toMatch(/\brgba?\(/i);
  });
});

describe('Skeleton components match rendered row geometry and expose busy accessibility (#11957)', () => {
  it('renders TableSkeleton with default h-9 density and supports comfortable multi-line rowClassName', () => {
    const defaultHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <TableSkeleton columns={4} rows={3} />
      </IntlProvider>,
    );
    expect(defaultHtml).toContain('aria-busy="true"');
    expect(defaultHtml.match(/\bh-9\b/g)?.length).toBe(4);

    const comfortableHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <TableSkeleton columns={7} rows={6} rowClassName="min-h-11 py-2" />
      </IntlProvider>,
    );
    expect(comfortableHtml).toContain('min-h-11');
  });

  it('renders RowsSkeleton with aria-busy and >= 44px row height', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <RowsSkeleton rows={3} />
      </IntlProvider>,
    );
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('min-h-11');
  });
});

describe('Top 5 finance workbenches smoothness, containment, 44px mobile targets, and policy guardrails (#11957)', () => {
  const routes = [
    {
      file: 'routes/accounting-overview.tsx',
      mustContain: [
        'accounting-card-hover',
        'accounting-entry-reveal',
        'min-h-[156px]',
        'min-h-11',
        'role="status"',
        'focus-visible:ring-2',
      ],
    },
    {
      file: 'routes/vouchers.tsx',
      mustContain: [
        'accounting-panel-reveal',
        'accounting-table-region',
        'accounting-stacked-cv',
        'accounting-status-badge',
        '<TableSkeleton columns={7} rows={6} rowClassName="min-h-11 py-2" />',
        'min-h-11',
        'role="status"',
      ],
    },
    {
      file: 'routes/bank.tsx',
      mustContain: [
        'accounting-panel-reveal',
        'accounting-table-region',
        'accounting-stacked-cv',
        'accounting-status-badge',
        'columns={canImport ? 8 : 7}',
        'min-h-11',
        'role="status"',
      ],
    },
    {
      file: 'routes/accounting-advances.tsx',
      mustContain: [
        'accounting-card-hover',
        'accounting-entry-reveal',
        'accounting-panel-reveal',
        'accounting-table-region',
        'accounting-stacked-cv',
        'accounting-status-badge',
        '<TableSkeleton columns={6} rows={5} rowClassName="min-h-11 py-2" />',
        'min-h-11',
      ],
    },
    {
      file: 'routes/ledger.tsx',
      mustContain: [
        'accounting-below-fold',
        'accounting-entry-reveal',
        'accounting-table-region',
        'accounting-status-badge',
        '<TableSkeleton columns={8} rows={8} />',
        '<TableSkeleton columns={9} rows={6} />',
        'min-h-11',
        'role="status"',
      ],
    },
  ] as const;

  for (const route of routes) {
    it(`${route.file} includes smoothness, containment, matched skeletons, and 44px controls`, () => {
      const src = readAppFile(route.file);
      for (const token of route.mustContain) {
        expect(src, `${route.file} should contain ${token}`).toContain(token);
      }
      // Guardrail: zero coworker chat controls (DESIGN.md 1.1 / #1210) and zero vendor-specific branding.
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
      expect(src).not.toMatch(/\bAn\s+Nhân\b/i);
    });
  }
});
