// SPDX-License-Identifier: AGPL-3.0-only
// The org's book currency (#11184): OrgCurrencyProvider hands tenant.base_currency to useFormat().money, a Vietnam org
// (and anything outside an org) keeps VND, and the finance screens no longer pin 'VND' in their money calls.
import { readFileSync } from 'node:fs';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { I18nProvider, OrgCurrencyProvider, useFormat, useOrgCurrency } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

function Probe({ amount, currency }: { amount: string; currency?: string }) {
  const f = useFormat();
  const book = useOrgCurrency();
  return (
    <span data-book={book}>{currency === undefined ? f.money(amount) : f.money(amount, currency)}</span>
  );
}

function render(node: ReactNode): string {
  return renderToStaticMarkup(<I18nProvider>{node}</I18nProvider>);
}

describe('OrgCurrencyProvider', () => {
  it('defaults to VND outside an org', () => {
    setActiveLocale('en');
    const html = render(<Probe amount="1250000" />);
    expect(html).toContain('data-book="VND"');
    expect(html).toContain('₫');
  });

  it('formats money in a Global org book currency with its minor units', () => {
    setActiveLocale('en');
    const html = render(
      <OrgCurrencyProvider currency="USD">
        <Probe amount="1250.5" />
      </OrgCurrencyProvider>,
    );
    expect(html).toContain('data-book="USD"');
    expect(html).toContain('$1,250.50');
  });

  it('keeps a Vietnam org output unchanged', () => {
    setActiveLocale('vi');
    const inOrg = render(
      <OrgCurrencyProvider currency="VND">
        <Probe amount="1250000" />
      </OrgCurrencyProvider>,
    );
    const outside = render(<Probe amount="1250000" />);
    expect(inOrg).toBe(outside);
  });

  it('an explicit currency still wins over the book currency', () => {
    setActiveLocale('en');
    const html = render(
      <OrgCurrencyProvider currency="USD">
        <Probe amount="10" currency="EUR" />
      </OrgCurrencyProvider>,
    );
    expect(html).toContain('€10.00');
  });

  it('falls back to VND for a missing or malformed code', () => {
    setActiveLocale('en');
    for (const code of [undefined, null, '', 'us', 'USDX', ' usd ']) {
      const html = render(
        <OrgCurrencyProvider currency={code}>
          <Probe amount="1" />
        </OrgCurrencyProvider>,
      );
      expect(html).toContain(code === ' usd ' ? 'data-book="USD"' : 'data-book="VND"');
    }
  });
});

describe('finance screens read the book currency', () => {
  const files = [
    'src/components/finance/statement-drilldown-sheet.tsx',
    'src/components/finance/working-capital-workbench.tsx',
    'src/components/finance/capitalization-guard-panel.tsx',
    'src/components/finance/spot-check-dialog.tsx',
    'src/routes/ledger.tsx',
    'src/routes/finance-costing.tsx',
    'src/routes/payment-reminders.tsx',
    'src/routes/recurring-sales-invoices.tsx',
  ];
  for (const file of files) {
    it(`${file} pins no 'VND' literal`, () => {
      const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
      expect(source).not.toContain("'VND'");
      expect(source).toContain('useOrgCurrency()');
    });
  }
});
