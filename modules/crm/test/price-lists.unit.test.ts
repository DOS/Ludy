// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for Wave G5 (#12509) deterministic Decimal price resolution,
// multi-line combo bundle expansion, and accent-insensitive bundle suggestion matching.
import { describe, expect, it } from 'vitest';
import {
  expandItemBundleLines,
  matchSuggestedBundles,
  normalizePriceItemKey,
  resolveCustomerUnitPrice,
  trimPriceDecimal,
  type PriceListRuleCandidate,
} from '../src/price-lists.ts';

describe('resolveCustomerUnitPrice', () => {
  const stockId = '0192c6a0-7b3e-7c1d-8a4f-2b9d3c5e6f11';
  const presetId = '0192c6a0-7b3e-7c1d-8a4f-2b9d3c5e6f22';

  const rules: PriceListRuleCandidate[] = [
    {
      targetKind: 'stock_item',
      stockItemId: stockId,
      quotePresetId: null,
      itemKey: stockId,
      minQuantity: '1',
      pricingMode: 'fixed',
      fixedUnitPrice: '100000',
      discountPercent: null,
      floorUnitPrice: '90000',
    },
    {
      targetKind: 'stock_item',
      stockItemId: stockId,
      quotePresetId: null,
      itemKey: stockId,
      minQuantity: '10',
      pricingMode: 'fixed',
      fixedUnitPrice: '85000',
      discountPercent: null,
      floorUnitPrice: '80000',
    },
    {
      targetKind: 'quote_preset',
      stockItemId: null,
      quotePresetId: presetId,
      itemKey: presetId,
      minQuantity: '1',
      pricingMode: 'percent_discount',
      fixedUnitPrice: null,
      discountPercent: '12.5',
      floorUnitPrice: '400000',
    },
    {
      targetKind: 'description',
      stockItemId: null,
      quotePresetId: null,
      itemKey: normalizePriceItemKey('Trà Ô Long 500g'),
      minQuantity: '5',
      pricingMode: 'fixed',
      fixedUnitPrice: '180000',
      discountPercent: null,
      floorUnitPrice: null,
    },
  ];

  it('picks highest min_quantity <= quantity and prioritizes stock_item > quote_preset > description > list default', () => {
    const qty3 = resolveCustomerUnitPrice({
      priceList: { defaultDiscountPercent: '5' },
      items: rules,
      minorUnits: 0,
      line: { stockItemId: stockId, quotePresetId: presetId, description: 'Trà Ô Long 500g', quantity: '3', baseUnitPrice: '120000' },
    });
    expect(qty3.appliedRule).toBe('item_fixed');
    expect(qty3.resolvedUnitPrice).toBe('100000');
    expect(qty3.matchedMinQuantity).toBe('1');
    expect(qty3.floorUnitPrice).toBe('90000');

    const qty10 = resolveCustomerUnitPrice({
      priceList: { defaultDiscountPercent: '5' },
      items: rules,
      minorUnits: 0,
      line: { stockItemId: stockId, quantity: '10', baseUnitPrice: '120000', manualUnitPrice: '79999' },
    });
    expect(qty10.resolvedUnitPrice).toBe('85000');
    expect(qty10.matchedMinQuantity).toBe('10');
    expect(qty10.floorUnitPrice).toBe('80000');
    expect(qty10.belowFloor).toBe(true);

    // Manual price equal to exact floor is NOT below floor.
    const atFloor = resolveCustomerUnitPrice({
      priceList: { defaultDiscountPercent: '5' },
      items: rules,
      minorUnits: 0,
      line: { stockItemId: stockId, quantity: '10', baseUnitPrice: '120000', manualUnitPrice: '80000' },
    });
    expect(atFloor.belowFloor).toBe(false);
  });

  it('applies Decimal percent_discount preserving 8-decimal unit precision and never invents a price when baseUnitPrice is missing', () => {
    const usdDiscount = resolveCustomerUnitPrice({
      priceList: { defaultDiscountPercent: '0' },
      items: rules,
      minorUnits: 2,
      line: { quotePresetId: presetId, quantity: '2', baseUnitPrice: '99.99' },
    });
    // 99.99 * (1 - 0.125) = 87.49125 (8-decimal unit precision preserved; line amounts round to minor units)
    expect(usdDiscount.appliedRule).toBe('item_percent_discount');
    expect(usdDiscount.resolvedUnitPrice).toBe('87.49125');

    // Sub-cent unit prices never round away to 0 or lose precision.
    const subCent = resolveCustomerUnitPrice({
      priceList: { defaultDiscountPercent: '10' },
      items: [],
      minorUnits: 2,
      line: { description: 'SMS unit', quantity: '10000', baseUnitPrice: '0.125' },
    });
    expect(subCent.resolvedUnitPrice).toBe('0.1125');

    const tinyUnit = resolveCustomerUnitPrice({
      priceList: { defaultDiscountPercent: '10' },
      items: [],
      minorUnits: 2,
      line: { description: 'Micro API call', quantity: '10000', baseUnitPrice: '0.004' },
    });
    expect(tinyUnit.resolvedUnitPrice).toBe('0.0036');

    const noBase = resolveCustomerUnitPrice({
      priceList: { defaultDiscountPercent: '15' },
      items: rules,
      minorUnits: 0,
      line: { description: 'Unpriced custom service', quantity: '1', baseUnitPrice: null },
    });
    expect(noBase.resolvedUnitPrice).toBeNull();
    expect(noBase.belowFloor).toBe(false);
  });
});

describe('expandItemBundleLines', () => {
  it('allocates fixed_bundle_price proportionally with exact Decimal remainder on the final line and positive unit prices', () => {
    const res = expandItemBundleLines({
      pricingMode: 'fixed_bundle_price',
      bundlePrice: '100000',
      discountPercent: null,
      currency: 'VND',
      multiplier: '1',
      priceList: null,
      priceListItems: [],
      lines: [
        { lineNo: 1, stockItemId: null, quotePresetId: null, description: 'A', unit: 'cái', quantity: '1', unitPrice: '50000', vatRate: '0%' },
        { lineNo: 2, stockItemId: null, quotePresetId: null, description: 'B', unit: 'cái', quantity: '1', unitPrice: '50000', vatRate: '0%' },
        { lineNo: 3, stockItemId: null, quotePresetId: null, description: 'C', unit: 'cái', quantity: '1', unitPrice: '50000', vatRate: '0%' },
      ],
    });
    expect(res.subtotal).toBe('100000');
    expect(res.lines.map((l) => l.unitPrice)).toEqual(['33333', '33333', '33334']);
    expect(res.lines.every((l) => l.appliedPriceSource === 'bundle_fixed')).toBe(true);
  });

  const fixedBundle = (
    currency: string,
    bundlePrice: string,
    lines: readonly { quantity: string; unitPrice: string; vatRate?: string }[],
    multiplier = '1',
  ) =>
    expandItemBundleLines({
      pricingMode: 'fixed_bundle_price',
      bundlePrice,
      discountPercent: null,
      currency,
      multiplier,
      priceList: null,
      priceListItems: [],
      lines: lines.map((l, i) => ({
        lineNo: i + 1,
        stockItemId: null,
        quotePresetId: null,
        description: `Line ${i + 1}`,
        unit: null,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        vatRate: l.vatRate ?? '0%',
      })),
    });

  it('never charges more than a fixed bundle price smaller than one minor unit per line', () => {
    const res = fixedBundle('USD', '0.02', Array.from({ length: 4 }, () => ({ quantity: '1', unitPrice: '10' })));
    expect(res.subtotal).toBe('0.02');
    expect(res.lines.map((l) => l.amount)).toEqual(['0.01', '0.01', '0', '0']);
    expect(res.lines.every((l) => Number(l.unitPrice) > 0)).toBe(true);
  });

  it('keeps the exact fixed bundle price over fractional quantities and an uneven multiplier', () => {
    const lines = [
      { quantity: '0.333333', unitPrice: '19.99', vatRate: '10%' },
      { quantity: '7.77', unitPrice: '3.1', vatRate: '8%' },
      { quantity: '1.000001', unitPrice: '0.07' },
    ];
    expect(fixedBundle('USD', '99.99', lines).subtotal).toBe('99.99');
    expect(fixedBundle('USD', '99.99', lines, '2.5').subtotal).toBe('249.98');
    expect(fixedBundle('VND', '1000001', lines, '3').subtotal).toBe('3000003');
  });

  it('moves the 8-decimal unit price rounding drift of a very large quantity to a line that can carry it', () => {
    // 3,000,000 units step by 0.03 USD, so the large line alone stops at 98.91 of its 98.92 share.
    const res = fixedBundle('USD', '100.02', [
      { quantity: '1', unitPrice: '1' },
      { quantity: '3000000', unitPrice: '0.00003' },
    ]);
    expect(res.subtotal).toBe('100.02');
    expect(res.lines.map((l) => l.amount)).toEqual(['1.11', '98.91']);
  });

  it('takes back what the smallest unit price forces onto a very large quantity', () => {
    // 700,000 units at 0.00000001 USD already charge 0.01.
    const res = fixedBundle('USD', '0.02', [
      { quantity: '1', unitPrice: '10' },
      { quantity: '1', unitPrice: '10' },
      { quantity: '700000', unitPrice: '0.00001' },
    ]);
    expect(res.subtotal).toBe('0.02');
  });

  it('refuses a fixed bundle price no unit price can reach instead of charging another amount', () => {
    expect(() => fixedBundle('USD', '100', [{ quantity: '3000000', unitPrice: '0.00003' }])).toThrow(
      expect.objectContaining({ code: 'ITEM_BUNDLE_PRICE_NOT_EXACT', status: 422 }),
    );
    expect(() => fixedBundle('USD', '10', [{ quantity: '0.000001', unitPrice: '1' }], '0.1')).toThrow(
      expect.objectContaining({ code: 'ITEM_BUNDLE_PRICE_NOT_EXACT' }),
    );
  });

  it('scales quantities by multiplier and computes percent_discount accurately in USD', () => {
    const res = expandItemBundleLines({
      pricingMode: 'percent_discount',
      bundlePrice: null,
      discountPercent: '15',
      currency: 'USD',
      multiplier: '2',
      priceList: null,
      priceListItems: [],
      lines: [
        { lineNo: 1, stockItemId: null, quotePresetId: null, description: 'License', unit: 'seat', quantity: '3', unitPrice: '10.00', vatRate: '0%' },
      ],
    });
    expect(res.lines[0]?.quantity).toBe('6');
    expect(res.lines[0]?.unitPrice).toBe('8.5');
    expect(res.subtotal).toBe('51');
  });
});

describe('matchSuggestedBundles & trimPriceDecimal', () => {
  it('matches exact code boundaries and accent-insensitive Vietnamese names without superstring false positives', () => {
    const bundles = [
      { bundleId: '0192c6a0-7b3e-7c1d-8a4f-2b9d3c5e6f01', code: 'COMBO1', name: 'Gói Quà Tết Cao Cấp', currency: 'VND' as const, pricingMode: 'fixed_bundle_price' as const, lineCount: 3, estimatedTotal: '1200000' },
      { bundleId: '0192c6a0-7b3e-7c1d-8a4f-2b9d3c5e6f02', code: 'COMBO10', name: 'Gói Văn Phòng', currency: 'VND' as const, pricingMode: 'sum_lines' as const, lineCount: 2, estimatedTotal: '500000' },
    ];
    // Superstring COMBO10 must NOT trigger COMBO1.
    expect(matchSuggestedBundles(['Báo giá giúp mình mã COMBO10 nhé'], bundles).map((b) => b.code)).toEqual(['COMBO10']);
    // Accent-insensitive Vietnamese match.
    expect(matchSuggestedBundles(['Cho chị 2 goi qua tet cao cap'], bundles).map((b) => b.code)).toEqual(['COMBO1']);
    expect(trimPriceDecimal('12000.50000000')).toBe('12000.5');
    expect(trimPriceDecimal('0.0000')).toBe('0');
  });

  it('respects unit compatibility on price list rules and avoids compounding when baseUnitPrice is null', () => {
    const caseRule = {
      targetKind: 'description' as const,
      stockItemId: null,
      quotePresetId: null,
      itemKey: 'sữa tươi',
      unit: 'thùng',
      minQuantity: '1',
      pricingMode: 'fixed' as const,
      fixedUnitPrice: '360000',
      discountPercent: null,
      floorUnitPrice: '340000',
    };
    const mismatchUnit = resolveCustomerUnitPrice({
      priceList: { defaultDiscountPercent: '10' },
      items: [caseRule],
      minorUnits: 0,
      line: { description: 'Sữa tươi', unit: 'cái', quantity: '2', baseUnitPrice: null },
    });
    expect(mismatchUnit.resolvedUnitPrice).toBeNull();
    expect(mismatchUnit.floorUnitPrice).toBeNull();

    const matchedUnit = resolveCustomerUnitPrice({
      priceList: { defaultDiscountPercent: '10' },
      items: [caseRule],
      minorUnits: 0,
      line: { description: 'Sữa tươi', unit: 'Thùng', quantity: '2', baseUnitPrice: null },
    });
    expect(matchedUnit.appliedRule).toBe('item_fixed');
    expect(matchedUnit.resolvedUnitPrice).toBe('360000');
    expect(matchedUnit.floorUnitPrice).toBe('340000');

    // Quantity break 1 -> 10 -> 1 with baseUnitPrice = null returns null below threshold so caller restores pre-rule price.
    const bulkRule = {
      ...caseRule,
      unit: null,
      minQuantity: '10',
      fixedUnitPrice: '320000',
      floorUnitPrice: '310000',
    };
    const atBulk = resolveCustomerUnitPrice({
      priceList: { defaultDiscountPercent: '10' },
      items: [bulkRule],
      minorUnits: 0,
      line: { description: 'Sữa tươi', quantity: '10', baseUnitPrice: null },
    });
    expect(atBulk.resolvedUnitPrice).toBe('320000');
    const droppedBack = resolveCustomerUnitPrice({
      priceList: { defaultDiscountPercent: '10' },
      items: [bulkRule],
      minorUnits: 0,
      line: { description: 'Sữa tươi', quantity: '1', baseUnitPrice: null },
    });
    expect(droppedBack.resolvedUnitPrice).toBeNull();
    expect(droppedBack.floorUnitPrice).toBeNull();
  });
});
