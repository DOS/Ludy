// SPDX-License-Identifier: AGPL-3.0-only
// Node SSR unit tests for eSign Slice 19 interactive pricing table sender & signer UI (#7723).
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { SignPricingTableConfig } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  CeremonyPricingTableField,
  computePricingTableDepositBreakdown,
} from '../src/components/sign/ceremony-pricing-table-field.tsx';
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
    expect(html).toContain('10,780,000 VND');
    expect(html).toContain('data-testid="ceremony-pricing-deposit-breakdown-field-pt-1"');
    expect(html).toContain('data-testid="ceremony-pricing-remaining-balance-field-pt-1"');
    expect(html).toContain(en.sign.pricingTable.depositServerVerifiedNote);
    expect(html).toContain('tabular-nums');
  });

  it('renders Wave 34A multi-select PricingTableConfigEditor with mode switcher, discount presets, unit labels, and qty bounds (#9928)', () => {
    const multiConfig: SignPricingTableConfig = {
      currency: 'VND',
      selectionMode: 'multi',
      vatRate: '8',
      discountPercent: '10',
      packages: [
        {
          id: 'core',
          name: 'Triển khai cốt lõi',
          description: 'Cài đặt hệ thống ban đầu',
          unitLabel: 'gói',
          unitPrice: '10000000',
          optional: false,
        },
        {
          id: 'training',
          name: 'Đào tạo nhân sự',
          description: '2 buổi trực tiếp',
          unitLabel: 'buổi',
          unitPrice: '2000000',
          optional: true,
          defaultSelected: true,
        },
      ],
      addons: [
        {
          id: 'users',
          name: 'Tài khoản mở rộng',
          description: 'Mỗi nhân viên thêm',
          unitLabel: 'user',
          unitPrice: '500000',
          allowQuantity: true,
          minQty: 1,
          maxQty: 20,
          defaultQty: 2,
        },
      ],
    };

    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <PricingTableConfigEditor value={multiConfig} onChange={() => undefined} />
      </IntlProvider>,
    );

    expect(html).toContain('data-testid="pricing-mode-single"');
    expect(html).toContain('data-testid="pricing-mode-multi"');
    expect(html).toContain('data-testid="pricing-discount-preset-10"');
    expect(html).toContain('data-testid="pricing-discount-custom"');
    expect(html).toContain('data-testid="pricing-package-optional-0"');
    expect(html).toContain('data-testid="pricing-package-unit-0"');
    expect(html).toContain('data-testid="pricing-addon-min-qty-0"');
    expect(html).toContain('data-testid="pricing-addon-max-qty-0"');
    expect(html).toContain('data-testid="pricing-addon-default-qty-0"');
  });

  it('renders Wave 34A multi-select CeremonyPricingTableField with auto-defaults, badges, discount line, and live deposit (#9928)', () => {
    const multiConfig: SignPricingTableConfig = {
      currency: 'VND',
      selectionMode: 'multi',
      vatRate: '10',
      discountPercent: '10',
      packages: [
        {
          id: 'core',
          name: 'Core Setup',
          description: 'Mandatory onboarding',
          unitLabel: 'gói',
          unitPrice: '10000000',
          optional: false,
        },
        {
          id: 'opt_support',
          name: 'Priority Support',
          description: '24/7 SLA',
          unitLabel: 'tháng',
          unitPrice: '2000000',
          optional: true,
          defaultSelected: true,
        },
      ],
      addons: [
        {
          id: 'seats',
          name: 'Extra User',
          description: 'Additional license',
          unitLabel: 'user',
          unitPrice: '1000000',
          allowQuantity: true,
          minQty: 1,
          maxQty: 10,
          defaultQty: 2,
        },
      ],
    };

    // Pass valueText={undefined} to verify initial default rendering (core + opt_support + 2 seats):
    // Subtotal = 14,000,000; Discount 10% = 1,400,000; Net = 12,600,000; VAT 10% = 1,260,000; Total = 13,860,000; 50% deposit = 6,930,000
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <CeremonyPricingTableField
          fieldId="field-pt-multi"
          label="Báo giá hạng mục"
          config={multiConfig}
          valueText={undefined}
          depositPercent={50}
          onChangeValueText={() => undefined}
        />
      </IntlProvider>,
    );

    expect(html).toContain('data-testid="ceremony-pricing-multi-group-field-pt-multi"');
    expect(html).toContain('role="checkbox"');
    expect(html).toContain('Bắt buộc');
    expect(html).toContain('Tùy chọn');
    expect(html).toContain('Đề xuất');
    expect(html).toContain('/ gói');
    expect(html).toContain('/ tháng');
    expect(html).toContain('/ user');
    expect(html).toContain('data-testid="ceremony-pricing-discount-field-pt-multi"');
    expect(html).toContain('14,000,000 VND');
    expect(html).toContain('1,400,000 VND');
    expect(html).toContain('1,260,000 VND');
    expect(html).toContain('13,860,000 VND');
    expect(html).toContain('6,930,000 VND');
    expect(html).toContain('data-testid="ceremony-pricing-deposit-breakdown-field-pt-multi"');
    expect(html).toContain('data-testid="ceremony-pricing-remaining-balance-field-pt-multi"');
    expect(html).toContain(viCatalog.sign.pricingTable.depositServerVerifiedNote);
  });

  it('computes live deposit and remaining balance strictly with Decimal ROUND_HALF_UP (#13135)', () => {
    expect(computePricingTableDepositBreakdown('15400000', 30)).toEqual({
      depositAmount: '4620000',
      remainingBalance: '10780000',
      depositPercent: 30,
    });
    expect(computePricingTableDepositBreakdown('101', 15)).toEqual({
      depositAmount: '15',
      remainingBalance: '86',
      depositPercent: 15,
    });
    expect(computePricingTableDepositBreakdown('105', 15)).toEqual({
      depositAmount: '16',
      remainingBalance: '89',
      depositPercent: 15,
    });
    expect(computePricingTableDepositBreakdown('1', 50)).toEqual({
      depositAmount: '1',
      remainingBalance: '0',
      depositPercent: 50,
    });
    expect(computePricingTableDepositBreakdown('5000000', 100)).toEqual({
      depositAmount: '5000000',
      remainingBalance: '0',
      depositPercent: 100,
    });
    expect(computePricingTableDepositBreakdown('5000000', 0)).toBeNull();
    expect(computePricingTableDepositBreakdown('5000000', null)).toBeNull();
    expect(computePricingTableDepositBreakdown('5000000', 101)).toBeNull();
    expect(computePricingTableDepositBreakdown('0', 30)).toBeNull();
    expect(computePricingTableDepositBreakdown('invalid', 30)).toBeNull();
  });
});
