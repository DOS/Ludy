// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Slice 25 (#7787): serializeSignPricingTableComputed preserves compact add-ons
// within the 1200-char storage budget and parseSignPricingTableComputed round-trips them cleanly
// while maintaining full backward compatibility with pre-Slice-25 envelopes.
import { describe, expect, it } from 'vitest';
import {
  parseSignPricingTableComputed,
  serializeSignPricingTableComputed,
  zSignPricingTableConfig,
  type SignPricingTableComputed,
} from '../src/sign-field-logic.ts';

describe('serializeSignPricingTableComputed & parseSignPricingTableComputed (#7787)', () => {
  it('preserves compact add-ons and round-trips cleanly within the 1200-char budget', () => {
    const computed: SignPricingTableComputed = {
      packageId: 'pro',
      packageName: 'Goi Chuyen nghiep',
      packagePrice: '10000000',
      addons: [
        {
          id: 'addon_onboarding',
          name: 'Dao tao truc tiep tai van phong',
          qty: 2,
          unitPrice: '1500000',
          lineTotal: '3000000',
        },
        {
          id: 'addon_sla',
          name: 'Ho tro ky thuat uu tien 24/7',
          qty: 1,
          unitPrice: '2000000',
          lineTotal: '2000000',
        },
      ],
      currency: 'VND',
      subtotal: '15000000',
      vatRate: '10',
      vatAmount: '1500000',
      grandTotal: '16500000',
      summaryText:
        'Goi Chuyen nghiep: 10,000,000 VND | + Dao tao truc tiep tai van phong x2 (3,000,000 VND), Ho tro ky thuat uu tien 24/7 (2,000,000 VND) | Subtotal: 15,000,000 VND | VAT 10%: 1,500,000 VND | Total: 16,500,000 VND',
    };

    const serialized = serializeSignPricingTableComputed(computed);
    expect(serialized.length).toBeLessThanOrEqual(1200);

    const parsed = parseSignPricingTableComputed(serialized);
    expect(parsed).not.toBeNull();
    expect(parsed?.packageId).toBe('pro');
    expect(parsed?.packageName).toBe('Goi Chuyen nghiep');
    expect(parsed?.packagePrice).toBe('10000000');
    expect(parsed?.subtotal).toBe('15000000');
    expect(parsed?.vatRate).toBe('10');
    expect(parsed?.vatAmount).toBe('1500000');
    expect(parsed?.grandTotal).toBe('16500000');
    expect(parsed?.addons).toEqual(computed.addons);
  });

  it('trims summaryText before shortening or dropping add-ons when payload approaches 1200 chars', () => {
    const addons = Array.from({ length: 6 }, (_, idx) => ({
      id: `addon_${idx + 1}`,
      name: `Dich vu bo sung so ${idx + 1} danh cho doanh nghiep SME`,
      qty: idx + 1,
      unitPrice: '500000',
      lineTotal: String((idx + 1) * 500000),
    }));
    const computed: SignPricingTableComputed = {
      packageId: 'enterprise',
      packageName: 'Goi Doanh nghiep Toan dien',
      packagePrice: '25000000',
      addons,
      currency: 'VND',
      subtotal: '35500000',
      vatRate: '8',
      vatAmount: '2840000',
      grandTotal: '38340000',
      summaryText: 'A'.repeat(600),
    };

    const serialized = serializeSignPricingTableComputed(computed);
    expect(serialized.length).toBeLessThanOrEqual(1200);

    const parsed = parseSignPricingTableComputed(serialized);
    expect(parsed).not.toBeNull();
    expect(parsed?.addons).toHaveLength(6);
    expect(parsed?.addons.map((a) => a.id)).toEqual(addons.map((a) => a.id));
    expect(parsed?.summaryText.length).toBeLessThan(600);
  });

  it('caps serialized output at 1200 chars even for 15 max-length add-ons', () => {
    const addons = Array.from({ length: 15 }, (_, idx) => ({
      id: `addon_very_long_identifier_${String(idx + 1).padStart(2, '0')}_${'x'.repeat(20)}`,
      name: `Ten tien ich bo sung cuc ky dai so ${idx + 1} ${'m'.repeat(80)}`,
      qty: 2,
      unitPrice: '1000000',
      lineTotal: '2000000',
    }));
    const computed: SignPricingTableComputed = {
      packageId: 'pkg_max',
      packageName: `Goi toi da ${'p'.repeat(100)}`,
      packagePrice: '50000000',
      addons,
      currency: 'VND',
      subtotal: '80000000',
      vatRate: '10',
      vatAmount: '8000000',
      grandTotal: '88000000',
      summaryText: 'S'.repeat(600),
    };

    const serialized = serializeSignPricingTableComputed(computed);
    expect(serialized.length).toBeLessThanOrEqual(1200);

    const parsed = parseSignPricingTableComputed(serialized);
    expect(parsed).not.toBeNull();
    expect(parsed?.addons.length).toBeGreaterThan(0);
    expect(parsed?.grandTotal).toBe('88000000');
  });

  it('stays backward compatible with pre-Slice-25 serialized JSON omitting addons', () => {
    const legacyJson = JSON.stringify({
      packageId: 'basic',
      packageName: 'Goi Co ban',
      packagePrice: '5000000',
      currency: 'VND',
      subtotal: '6000000',
      vatRate: '10',
      vatAmount: '600000',
      grandTotal: '6600000',
      summaryText: 'Goi Co ban: 5,000,000 VND | Total: 6,600,000 VND',
    });

    const parsed = parseSignPricingTableComputed(legacyJson);
    expect(parsed).not.toBeNull();
    expect(parsed?.packageName).toBe('Goi Co ban');
    expect(parsed?.packagePrice).toBe('5000000');
    expect(parsed?.subtotal).toBe('6000000');
    expect(parsed?.addons).toEqual([]);
  });

  it('round-trips Wave 34A multi-select packages, unit labels, and discount within 1200 chars (#9928)', () => {
    const computed: SignPricingTableComputed = {
      selectionMode: 'multi',
      packageId: 'core',
      packageName: 'Core + CRM',
      packagePrice: '14000000',
      packages: [
        { id: 'core', name: 'Core', unitPrice: '10000000', unitLabel: 'thang' },
        { id: 'crm', name: 'CRM', unitPrice: '4000000', unitLabel: 'thang', optional: true },
      ],
      addons: [
        { id: 'seats', name: 'Extra Seat', unitLabel: 'user', qty: 2, unitPrice: '500000', lineTotal: '1000000' },
      ],
      currency: 'VND',
      subtotal: '15000000',
      discountPercent: '10',
      discountAmount: '1500000',
      netSubtotal: '13500000',
      vatRate: '8',
      vatAmount: '1080000',
      grandTotal: '14580000',
      summaryText:
        'Core (10,000,000 VND), CRM (4,000,000 VND) | + Extra Seat x2 (1,000,000 VND) | Subtotal: 15,000,000 VND | Discount 10%: -1,500,000 VND | Net: 13,500,000 VND | VAT 8%: 1,080,000 VND | Total: 14,580,000 VND',
    };

    const serialized = serializeSignPricingTableComputed(computed);
    expect(serialized.length).toBeLessThanOrEqual(1200);

    const parsed = parseSignPricingTableComputed(serialized);
    expect(parsed).not.toBeNull();
    expect(parsed?.selectionMode).toBe('multi');
    expect(parsed?.packages).toEqual(computed.packages);
    expect(parsed?.addons).toEqual(computed.addons);
    expect(parsed?.discountPercent).toBe('10');
    expect(parsed?.discountAmount).toBe('1500000');
    expect(parsed?.netSubtotal).toBe('13500000');
    expect(parsed?.grandTotal).toBe('14580000');

    // Validate discountPercent bounds and unitLabel/description limits
    expect(
      zSignPricingTableConfig.safeParse({
        currency: 'VND',
        selectionMode: 'multi',
        vatRate: '10',
        discountPercent: '100.0001',
        packages: [{ id: 'p1', name: 'P1', unitPrice: '1000' }],
        addons: [],
      }).success,
    ).toBe(false);
    expect(
      zSignPricingTableConfig.safeParse({
        currency: 'VND',
        vatRate: '10',
        packages: [{ id: 'p1', name: 'P1', unitLabel: 'u'.repeat(33), unitPrice: '1000' }],
        addons: [],
      }).success,
    ).toBe(false);
    expect(
      zSignPricingTableConfig.safeParse({
        currency: 'VND',
        vatRate: '10',
        packages: [{ id: 'p1', name: 'P1', unitPrice: '1000' }],
        addons: [{ id: 'a1', name: 'A1', unitPrice: '100', allowQuantity: false, minQty: 2 }],
      }).success,
    ).toBe(false);
  });
});
