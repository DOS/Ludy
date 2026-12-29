// SPDX-License-Identifier: AGPL-3.0-only
// A product as the start of an autopilot brief (#13676): the price a customer pays, the text written, what stays of the person's own words, and the picker.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { ADS_REQUEST_BRIEF_MAX } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  queryClient: {},
  client: {},
  errorMessage: (e: unknown) => String(e),
  isStepUpRequired: () => false,
  fetchFile: () => Promise.resolve(new Blob()),
}));
vi.mock('../src/components/two-factor.tsx', () => ({ StepUpDialog: () => null }));

const { adPrice, briefWithProduct, customerPrice, productBrief } = await import('../src/lib/ads-autopilot-product.ts');
const { AutopilotProductPicker } = await import('../src/components/ads-autopilot-draft-builder.tsx');

describe('customerPrice', () => {
  it('adds the VAT of the product, rounded to the currency', () => {
    expect(customerPrice({ unitPrice: '199000', vatRate: '10%' }, 'VND')).toEqual({ amount: '218900', withVat: true });
    expect(customerPrice({ unitPrice: '12345', vatRate: '8%' }, 'VND')).toEqual({ amount: '13333', withVat: true });
    expect(customerPrice({ unitPrice: '19.99', vatRate: '10%' }, 'USD')).toEqual({ amount: '21.99', withVat: true });
  });

  it('keeps the price of a product without VAT, and does not say VAT is included', () => {
    for (const vatRate of ['0%', 'KCT', 'KKKNT']) {
      expect(customerPrice({ unitPrice: '50000', vatRate }, 'VND')).toEqual({ amount: '50000', withVat: false });
    }
  });

  it('gives no price when the VAT rate or the price cannot be read', () => {
    expect(customerPrice({ unitPrice: '50000', vatRate: 'KHAC' }, 'VND')).toBeNull();
    expect(customerPrice({ unitPrice: '50000', vatRate: 'abc' }, 'VND')).toBeNull();
    expect(customerPrice({ unitPrice: 'abc', vatRate: '10%' }, 'VND')).toBeNull();
    expect(customerPrice({ unitPrice: '0', vatRate: '10%' }, 'VND')).toBeNull();
  });
});

describe('adPrice', () => {
  it('spells dong the way ads do, in both languages, and leaves other currencies', () => {
    expect(adPrice('218.900\u00a0₫', 'VND')).toBe('218.900đ');
    expect(adPrice('218.900\u00a0₫', ' vnd ')).toBe('218.900đ');
    expect(adPrice('₫218,900', 'VND')).toBe('218,900đ');
    expect(adPrice('$21.99', 'USD')).toBe('$21.99');
  });
});

describe('productBrief', () => {
  it('writes the name, the price and the description as sentences on one line', () => {
    expect(productBrief({ name: 'Cà phê mộc', description: 'Rang mộc,\n gói 500g.' }, 'Giá 218.900đ/gói')).toBe('Cà phê mộc. Giá 218.900đ/gói. Rang mộc, gói 500g');
  });

  it('does not repeat a description that is the name, and leaves out a missing price', () => {
    expect(productBrief({ name: 'Cà phê mộc', description: 'cà phê mộc' }, null)).toBe('Cà phê mộc');
  });
});

describe('briefWithProduct', () => {
  it('fills an empty brief and goes after what the person typed', () => {
    expect(briefWithProduct('', '', 'Cà phê.')).toBe('Cà phê.');
    expect(briefWithProduct('Khuyến mãi cuối tuần', '', 'Cà phê.')).toBe('Khuyến mãi cuối tuần\nCà phê.');
  });

  it('replaces or removes only the text the picker wrote', () => {
    expect(briefWithProduct('Khuyến mãi\nCà phê.\nGiao nhanh', 'Cà phê.', 'Trà $& sen.')).toBe('Khuyến mãi\nTrà $& sen.\nGiao nhanh');
    expect(briefWithProduct('Khuyến mãi\nCà phê.', 'Cà phê.', '')).toBe('Khuyến mãi');
  });

  it('replaces its own text, not the same words typed before it', () => {
    expect(briefWithProduct('Giảm giá Cà phê\nCà phê', 'Cà phê', 'Trà sen')).toBe('Giảm giá Cà phê\nTrà sen');
  });

  it('keeps a product text the person has edited', () => {
    expect(briefWithProduct('Cà phê ngon.', 'Cà phê.', 'Trà sen.')).toBe('Cà phê ngon.\nTrà sen.');
  });

  it('refuses a text that does not fit instead of cutting it', () => {
    expect(briefWithProduct('a'.repeat(ADS_REQUEST_BRIEF_MAX - 8), '', 'Cà phê.')).toHaveLength(ADS_REQUEST_BRIEF_MAX);
    expect(briefWithProduct('a'.repeat(ADS_REQUEST_BRIEF_MAX - 7), '', 'Cà phê.')).toBeNull();
  });
});

describe('AutopilotProductPicker', () => {
  const render = (node: ReactNode) =>
    renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        {node}
      </IntlProvider>,
    );
  const products = [{ id: 'p1', name: 'Cà phê mộc' }];

  it('is not shown without products', () => {
    expect(render(<AutopilotProductPicker products={[]} productId="" full={false} onPick={() => undefined} />)).toBe('');
  });

  it('offers each product and no product, and says when the brief is full', () => {
    const html = render(<AutopilotProductPicker products={products} productId="p1" full={false} onPick={() => undefined} />);
    expect(html).toContain('Không chọn sản phẩm');
    expect(html).toContain('Cà phê mộc');
    expect(html).not.toContain('không đủ chỗ');
    expect(render(<AutopilotProductPicker products={products} productId="" full onPick={() => undefined} />)).toContain('không đủ chỗ');
  });
});
