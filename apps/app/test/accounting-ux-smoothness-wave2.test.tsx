// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Accounting UI/UX smoothness Wave 2 (#12018):
// matched skeleton dimensions, safe offscreen table containment, reduced-motion-safe
// micro-transitions, >= 44px mobile touch targets, polite live status regions,
// and Vy-only / AGPL-neutral guardrails across Sales Invoices, Stock, Month-End Hub,
// Finance Reports, and Finance Budgets.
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

const { CardSkeleton, RowsSkeleton, TableSkeleton } = await import('../src/components/ui.tsx');

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const APP_SRC = join(ROOT, 'apps', 'app', 'src');

function readAppFile(relPath: string): string {
  return readFileSync(join(APP_SRC, relPath), 'utf8');
}

describe('Accounting Wave 2 skeleton parity and accessibility (#12018)', () => {
  it('renders matched TableSkeleton, RowsSkeleton, and CardSkeleton with aria-busy', () => {
    const tableHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <TableSkeleton columns={5} rows={6} rowClassName="min-h-11 py-2" />
      </IntlProvider>,
    );
    expect(tableHtml).toContain('aria-busy="true"');
    expect(tableHtml).toContain('min-h-11');

    const rowsHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <RowsSkeleton rows={7} />
      </IntlProvider>,
    );
    expect(rowsHtml).toContain('aria-busy="true"');
    expect(rowsHtml).toContain('min-h-11');

    const cardHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <CardSkeleton className="min-h-[196px]" />
      </IntlProvider>,
    );
    expect(cardHtml).toContain('aria-busy="true"');
    expect(cardHtml).toContain('min-h-[196px]');
  });

  it('keeps accounting-motion.css reduced-motion and print safe without hardcoded colors', () => {
    const css = readAppFile('styles/accounting-motion.css');
    expect(css).toContain('@media (prefers-reduced-motion: no-preference)');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('@media (hover: hover) and (pointer: fine)');
    expect(css).toContain('.accounting-table-region');
    expect(css).toContain('content-visibility: auto;');
    expect(css).toContain('@media print');
    const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(code).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(code).not.toMatch(/\brgba?\(/i);
  });
});

describe('Wave 2 finance routes smoothness, containment, 44px mobile targets, and policy guardrails (#12018)', () => {
  const routes = [
    {
      file: 'routes/sales-invoices.tsx',
      mustContain: [
        'accounting-panel-reveal',
        'accounting-table-region',
        'accounting-stacked-cv',
        'accounting-status-badge',
        '<TableSkeleton columns={5} rows={6} rowClassName="min-h-11 py-2" />',
        'min-h-11',
        'max-md:min-h-11',
        'aria-live="polite"',
        'focus-visible:ring-2',
      ],
    },
    {
      file: 'routes/stock.tsx',
      mustContain: [
        'accounting-entry-reveal',
        'accounting-panel-reveal',
        'accounting-below-fold',
        'accounting-table-region',
        'accounting-stacked-cv',
        'accounting-status-badge',
        '<TableSkeleton columns={5} rows={6} rowClassName="min-h-11 py-2" />',
        '<TableSkeleton columns={12} rows={6} />',
        '<TableSkeleton columns={4} rows={5} rowClassName="min-h-11 py-2" />',
        'min-h-11',
        'max-md:min-h-11',
        'aria-live="polite"',
        'focus-visible:ring-2',
      ],
    },
    {
      file: 'routes/month-end-hub.tsx',
      mustContain: [
        'accounting-card-hover',
        'accounting-entry-reveal',
        'accounting-panel-reveal',
        'accounting-table-region',
        'accounting-status-badge',
        '<RowsSkeleton rows={8} />',
        '<RowsSkeleton rows={7} className="mt-0" />',
        '<TableSkeleton columns={7} rows={6} />',
        'motion-safe:transition-transform motion-reduce:transition-none',
        'min-h-11',
        'aria-live="polite"',
        'focus-visible:ring-2',
      ],
    },
    {
      file: 'routes/finance-reports.tsx',
      mustContain: [
        'accounting-card-hover',
        'accounting-entry-reveal',
        'accounting-panel-reveal',
        'accounting-below-fold',
        'accounting-table-region',
        'accounting-status-badge',
        '<CardSkeleton className="min-h-[196px]" />',
        '<TableSkeleton rows={8} columns={3} />',
        'min-h-11',
        'aria-live="polite"',
        'focus-visible:ring-2',
      ],
    },
    {
      file: 'routes/finance-budgets.tsx',
      mustContain: [
        'accounting-card-hover',
        'accounting-entry-reveal',
        'accounting-panel-reveal',
        'accounting-table-region',
        'accounting-status-badge',
        '<TableSkeleton columns={canManage ? 7 : 6} rows={7} rowClassName="min-h-11 py-2" />',
        '<TableSkeleton columns={7 + (canGenerate ? 1 : 0) + (canManage ? 1 : 0)} rows={4} rowClassName="min-h-11 py-2" />',
        'motion-safe:transition-transform',
        'motion-reduce:transition-none',
        'max-md:min-h-11',
        'aria-live="polite"',
      ],
      mustNotContain: ['transition-all'],
    },
  ] as const;

  for (const route of routes) {
    it(`${route.file} includes Wave 2 smoothness, containment, matched skeletons, and 44px controls`, () => {
      const src = readAppFile(route.file);
      for (const token of route.mustContain) {
        expect(src, `${route.file} should contain ${token}`).toContain(token);
      }
      if ('mustNotContain' in route) {
        for (const forbidden of route.mustNotContain) {
          expect(src, `${route.file} should not contain ${forbidden}`).not.toContain(forbidden);
        }
      }
      // Guardrail: zero coworker chat controls (DESIGN.md 1.1 / #1210) and zero vendor-specific branding.
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
      expect(src).not.toMatch(/\bAsk\s+(Ly|Uy|Dy|My|Ty)\b/i);
      expect(src).not.toMatch(/\bAn\s+Nhân\b/i);
    });
  }
});
