// SPDX-License-Identifier: AGPL-3.0-only
// Unit & DOM tests for OrgCurrencyContext, useFormat().money default currency,
// and Finance UI book-currency formatting (#11184, Refs #11177).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import {
  I18nProvider,
  OrgCurrencyProvider,
  normalizeOrgCurrency,
  useFormat,
  useOrgCurrency,
} from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { formatMoney } from '../src/lib/format.ts';

afterEach(() => {
  setActiveLocale('vi');
});

function Probe({ value, explicitCurrency }: { value: string; explicitCurrency?: string }) {
  const orgCurrency = useOrgCurrency();
  const f = useFormat();
  return (
    <div>
      <span data-testid="org-currency">{orgCurrency}</span>
      <span data-testid="default-money">{f.money(value)}</span>
      <span data-testid="explicit-money">{f.money(value, explicitCurrency)}</span>
    </div>
  );
}

function readSpan(html: string, testId: string): string {
  const match = new RegExp(`data-testid="${testId}">([^<]*)<`).exec(html);
  return match?.[1] ?? '';
}

describe('OrgCurrencyContext (#11184)', () => {
  it('normalizes valid 3-letter ISO codes and falls back to VND on missing or malformed input', () => {
    expect(normalizeOrgCurrency('usd')).toBe('USD');
    expect(normalizeOrgCurrency(' eur ')).toBe('EUR');
    expect(normalizeOrgCurrency('VND')).toBe('VND');
    expect(normalizeOrgCurrency('')).toBe('VND');
    expect(normalizeOrgCurrency('US')).toBe('VND');
    expect(normalizeOrgCurrency('123')).toBe('VND');
    expect(normalizeOrgCurrency(null)).toBe('VND');
    expect(normalizeOrgCurrency(undefined)).toBe('VND');
  });

  it('defaults to VND outside OrgCurrencyProvider and preserves byte-identical Vietnam output', () => {
    setActiveLocale('vi');
    const html = renderToStaticMarkup(
      <I18nProvider>
        <Probe value="1250000" />
      </I18nProvider>,
    );
    expect(readSpan(html, 'org-currency')).toBe('VND');
    expect(readSpan(html, 'default-money')).toBe(formatMoney('1250000', 'vi', 'VND'));
  });

  it('formats useFormat().money() with USD when OrgCurrencyProvider supplies USD', () => {
    setActiveLocale('en');
    const html = renderToStaticMarkup(
      <I18nProvider>
        <OrgCurrencyProvider currency="USD">
          <Probe value="1250.50" explicitCurrency="EUR" />
        </OrgCurrencyProvider>
      </I18nProvider>,
    );
    expect(readSpan(html, 'org-currency')).toBe('USD');
    const rendered = readSpan(html, 'default-money');
    expect(rendered).toBe(formatMoney('1250.50', 'en', 'USD'));
    expect(rendered).toContain('$1,250.50');
    // Explicit currency argument always wins over OrgCurrencyContext.
    expect(readSpan(html, 'explicit-money')).toBe(formatMoney('1250.50', 'en', 'EUR'));
  });

  it('falls back to VND when OrgCurrencyProvider receives a malformed code', () => {
    setActiveLocale('vi');
    const html = renderToStaticMarkup(
      <I18nProvider>
        <OrgCurrencyProvider currency="invalid">
          <Probe value="500000" />
        </OrgCurrencyProvider>
      </I18nProvider>,
    );
    expect(readSpan(html, 'org-currency')).toBe('VND');
    expect(readSpan(html, 'default-money')).toBe(formatMoney('500000', 'vi', 'VND'));
  });

  it('pins zero hardcoded VND display literals across all 12 Finance screens and proposal-detail', () => {
    const appSrc = resolve(import.meta.dirname, '..', 'src');
    const files = [
      'components/finance/statement-drilldown-sheet.tsx',
      'components/finance/working-capital-workbench.tsx',
      'components/finance/inventory-health-workbench.tsx',
      'components/finance/capitalization-guard-panel.tsx',
      'components/finance/spot-check-dialog.tsx',
      'routes/ledger.tsx',
      'routes/month-end-hub.tsx',
      'routes/finance-costing.tsx',
      'routes/payment-reminders.tsx',
      'routes/recurring-sales-invoices.tsx',
      'routes/risk-control.tsx',
      'routes/stock.tsx',
      'components/proposal-detail.tsx',
    ];
    const pinnedVndCall = /(?:formatMoney|formatDeltaMoney|f\.money)\((?!activeThresholdVnd\b)[^)]*,\s*'VND'\)/;
    for (const rel of files) {
      const source = readFileSync(resolve(appSrc, rel), 'utf8');
      expect(pinnedVndCall.test(source), `${rel} should not pin 'VND' in money formatting`).toBe(false);
    }
  });
});
