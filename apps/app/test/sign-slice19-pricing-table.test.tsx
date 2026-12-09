// SPDX-License-Identifier: AGPL-3.0-only
// Node SSR unit tests for eSign Slice 19 interactive pricing table sender & signer UI (#7723).
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { SignPricingTableConfig } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { CeremonyPricingTableField } from '../src/components/sign/ceremony-pricing-table-field.tsx';
import { PricingTableConfigEditor } from '../src/components/sign/pricing-table-config-editor.tsx';

vi.mock('../src/lib/api.ts', () => ({
  api: {},
  orpc: {},
}));

const SAMPLE_CONFIG: SignPricingTableConfig = {
  currency: 'VND',
  vatRate: '10',
  packages: [
    { id: 'standard', name: 'Standard', description: 'Core setup', unitPrice: '5000000', defaultSelected: true },
    { id: 'pro', name: 'Pro', description: 'Full rollout', unitPrice: '10000000' },
  ],
  addons: [
    { id: 'seo', name: 'SEO Audit', unitPrice: '2000000', allowQuantity: true, minQty: 0, maxQty: 5 },
  ],
};

describe('eSign Slice 19 pricing table UI SSR (#7723)', () => {
  it('exposes pricing_table field type labels in both EN and VI i18n catalogs', () => {
    expect(en.sign.fields.types.pricing_table).toBe('Pricing Table');
    expect(viCatalog.sign.fields.types.pricing_table).toBe('Bảng giá chọn gói');
    expect(en.sign.pricingTable.grandTotalLabel).toBeTruthy();
    expect(viCatalog.sign.pricingTable.grandTotalLabel).toBeTruthy();
  });

  it('renders sender PricingTableConfigEditor with packages, add-ons, and VAT presets', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <PricingTableConfigEditor value={SAMPLE_CONFIG} onChange={() => undefined} />
      </IntlProvider>,
    );
    expect(html).toContain('data-testid="pricing-table-config-editor"');
    expect(html).toContain('data-testid="pricing-vat-preset-10"');
    expect(html).toContain('Standard');
    expect(html).toContain('Pro');
    expect(html).toContain('SEO Audit');
  });

  it('renders signer CeremonyPricingTableField with live Decimal Subtotal, VAT, Grand Total, and VietQR deposit preview', () => {
    const selectionJson = JSON.stringify({ packageId: 'pro', addons: { seo: 2 } });
    const html = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        <CeremonyPricingTableField
          fieldId="field-pt-1"
          label="Service Package"
          config={SAMPLE_CONFIG}
          valueText={selectionJson}
          depositPercent={30}
          onChangeValueText={() => undefined}
        />
      </IntlProvider>,
    );

    expect(html).toContain('data-testid="ceremony-pricing-table-field-pt-1"');
    expect(html).toContain('data-testid="ceremony-pricing-pkg-pro"');
    expect(html).toContain('data-testid="ceremony-pricing-addon-inc-seo"');
    // Subtotal: 14,000,000 VND; VAT 10%: 1,400,000 VND; Grand Total: 15,400,000 VND; 30% Deposit: 4,620,000 VND
    expect(html).toContain('14,000,000 VND');
    expect(html).toContain('1,400,000 VND');
    expect(html).toContain('15,400,000 VND');
    expect(html).toContain('4,620,000 VND');
    expect(html).toContain('tabular-nums');
  });
});
