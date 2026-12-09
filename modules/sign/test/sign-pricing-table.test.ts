// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for eSign Slice 19 interactive pricing table Decimal math, validation,
// tamper resistance, bounded value_text serialization, and downstream formula/condition integration (#7723).
import { describe, expect, it } from 'vitest';
import {
  evaluateSignFieldLogic,
  evaluateSignPricingTable,
  parseSignPricingTableComputed,
  serializeSignPricingTableComputed,
  zSignPricingTableConfig,
  type SignPricingTableConfig,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';

const SAMPLE_CONFIG: SignPricingTableConfig = {
  currency: 'VND',
  vatRate: '10',
  packages: [
    { id: 'basic', name: 'Basic', description: 'Starter plan', unitPrice: '5000000', defaultSelected: true },
    { id: 'pro', name: 'Pro', description: 'Growth plan', unitPrice: '10000000' },
  ],
  addons: [
    { id: 'onboarding', name: 'Priority Onboarding', unitPrice: '1500000', allowQuantity: false, minQty: 0, maxQty: 1 },
    { id: 'seats', name: 'Extra Seat', unitPrice: '500000', allowQuantity: true, minQty: 0, maxQty: 5 },
  ],
};

describe('sign pricing table config & Decimal evaluation (#7723)', () => {
  it('validates config bounds and rejects invalid vatRate or duplicate IDs', () => {
    expect(zSignPricingTableConfig.safeParse(SAMPLE_CONFIG).success).toBe(true);
    expect(zSignPricingTableConfig.safeParse({ ...SAMPLE_CONFIG, vatRate: '101' }).success).toBe(false);
    expect(zSignPricingTableConfig.safeParse({ ...SAMPLE_CONFIG, vatRate: '-5' }).success).toBe(false);
    expect(zSignPricingTableConfig.safeParse({ ...SAMPLE_CONFIG, packages: [] }).success).toBe(false);
    expect(
      zSignPricingTableConfig.safeParse({
        ...SAMPLE_CONFIG,
        packages: [
          { id: 'dup', name: 'A', unitPrice: '1000' },
          { id: 'dup', name: 'B', unitPrice: '2000' },
        ],
      }).success,
    ).toBe(false);
  });

  it('computes Subtotal, VAT (0%, 8%, 10%), and Grand Total with Decimal ROUND_HALF_UP for VND', () => {
    const res10 = evaluateSignPricingTable(
      SAMPLE_CONFIG,
      { packageId: 'pro', addons: { onboarding: 1, seats: 2 } },
      Decimal,
    );
    expect(res10.ok).toBe(true);
    if (!res10.ok) return;
    // 10,000,000 + 1,500,000 + 2 * 500,000 = 12,500,000; VAT 10% = 1,250,000; Grand Total = 13,750,000
    expect(res10.result.subtotal).toBe('12500000');
    expect(res10.result.vatAmount).toBe('1250000');
    expect(res10.result.grandTotal).toBe('13750000');
    expect(res10.result.summaryText).toContain('Pro');
    expect(res10.result.summaryText).toContain('13,750,000 VND');

    // VAT 0%
    const res0 = evaluateSignPricingTable(
      { ...SAMPLE_CONFIG, vatRate: '0' },
      { packageId: 'basic', addons: {} },
      Decimal,
    );
    expect(res0.ok).toBe(true);
    if (res0.ok) {
      expect(res0.result.subtotal).toBe('5000000');
      expect(res0.result.vatAmount).toBe('0');
      expect(res0.result.grandTotal).toBe('5000000');
    }

    // VAT 8% with HALF_UP rounding: 1,234,567 * 8% = 98,765.36 -> 98,765; 1,234,565 * 10% = 123,456.5 -> 123,457
    const res8 = evaluateSignPricingTable(
      {
        currency: 'VND',
        vatRate: '8',
        packages: [{ id: 'odd', name: 'Odd', unitPrice: '1234567' }],
        addons: [],
      },
      { packageId: 'odd', addons: {} },
      Decimal,
    );
    expect(res8.ok).toBe(true);
    if (res8.ok) {
      expect(res8.result.vatAmount).toBe('98765');
      expect(res8.result.grandTotal).toBe('1333332');
    }

    const resHalfUp = evaluateSignPricingTable(
      {
        currency: 'VND',
        vatRate: '10',
        packages: [{ id: 'half', name: 'Half', unitPrice: '1234565' }],
        addons: [],
      },
      { packageId: 'half', addons: {} },
      Decimal,
    );
    expect(resHalfUp.ok).toBe(true);
    if (resHalfUp.ok) {
      expect(resHalfUp.result.vatAmount).toBe('123457');
      expect(resHalfUp.result.grandTotal).toBe('1358022');
    }
  });

  it('ignores client-tampered prices/totals and rejects invalid packageId or out-of-range addon quantities', () => {
    const tampered = {
      packageId: 'pro',
      addons: { seats: 2 },
      unitPrice: '1',
      subtotal: '1',
      vatRate: '0',
      grandTotal: '1',
    };
    const res = evaluateSignPricingTable(SAMPLE_CONFIG, tampered, Decimal);
    expect(res.ok).toBe(true);
    if (res.ok) {
      // Strictly recomputed from server config: (10,000,000 + 1,000,000) * 1.10 = 12,100,000
      expect(res.result.subtotal).toBe('11000000');
      expect(res.result.vatAmount).toBe('1100000');
      expect(res.result.grandTotal).toBe('12100000');
    }

    expect(evaluateSignPricingTable(SAMPLE_CONFIG, { packageId: 'nonexistent', addons: {} }, Decimal).ok).toBe(false);
    expect(evaluateSignPricingTable(SAMPLE_CONFIG, { packageId: 'basic', addons: { fake: 1 } }, Decimal).ok).toBe(false);
    expect(evaluateSignPricingTable(SAMPLE_CONFIG, { packageId: 'basic', addons: { onboarding: 2 } }, Decimal).ok).toBe(false);
    expect(evaluateSignPricingTable(SAMPLE_CONFIG, { packageId: 'basic', addons: { seats: 6 } }, Decimal).ok).toBe(false);
    expect(evaluateSignPricingTable(SAMPLE_CONFIG, { packageId: 'basic', addons: { seats: -1 } }, Decimal).ok).toBe(false);
  });

  it('feeds pricing_table grandTotal into downstream formula and conditional fields via evaluateSignFieldLogic', () => {
    const evalRes = evaluateSignFieldLogic({
      fields: [
        {
          id: 'f-pricing',
          fieldKey: 'pkg_quote',
          fieldType: 'pricing_table',
          required: true,
          options: SAMPLE_CONFIG,
        },
        {
          id: 'f-deposit',
          fieldKey: 'deposit_30',
          fieldType: 'formula',
          required: false,
          formula: { expression: 'ROUND(pkg_quote * 0.3, 0)', decimals: 0, currency: 'VND' },
        },
        {
          id: 'f-high-value-note',
          fieldKey: 'high_value_note',
          fieldType: 'text',
          required: true,
          condition: {
            mode: 'all',
            rules: [{ fieldKey: 'pkg_quote', op: 'gt', value: '10000000' }],
          },
        },
      ],
      answers: {
        'f-pricing': { valueText: JSON.stringify({ packageId: 'pro', addons: { seats: 2 } }) },
      },
      Decimal,
    });

    expect(evalRes.pricingTableErrors).toEqual({});
    expect(evalRes.formulaErrors).toEqual({});
    expect(evalRes.computedPricingTables['f-pricing']?.grandTotal).toBe('12100000');
    expect(evalRes.computedFormulas['f-deposit']).toBe('3630000');
    expect(evalRes.visibleByFieldId['f-high-value-note']).toBe(true);

    const parsed = parseSignPricingTableComputed(
      serializeSignPricingTableComputed(evalRes.computedPricingTables['f-pricing']!),
    );
    expect(parsed?.grandTotal).toBe('12100000');
  });

  it('bounds serialized value_text strictly <= 1200 chars even with 15 max-length add-ons', () => {
    const heavyConfig: SignPricingTableConfig = {
      currency: 'VND',
      vatRate: '10',
      packages: [{ id: 'pkg_max', name: 'P'.repeat(120), unitPrice: '10000000' }],
      addons: Array.from({ length: 15 }, (_, idx) => ({
        id: `addon_${idx + 1}`,
        name: `Addon_${idx + 1}_${'A'.repeat(110)}`,
        unitPrice: '500000',
        allowQuantity: true,
        minQty: 0,
        maxQty: 10,
      })),
    };
    const addonsSelection: Record<string, number> = {};
    for (let i = 1; i <= 15; i += 1) {
      addonsSelection[`addon_${i}`] = 2;
    }
    const evaluated = evaluateSignPricingTable(
      heavyConfig,
      { packageId: 'pkg_max', addons: addonsSelection },
      Decimal,
    );
    expect(evaluated.ok).toBe(true);
    if (!evaluated.ok) return;
    const serialized = serializeSignPricingTableComputed(evaluated.result);
    expect(serialized.length).toBeLessThanOrEqual(1200);
    const parsed = parseSignPricingTableComputed(serialized);
    expect(parsed?.grandTotal).toBe('27500000');
    expect(parsed?.summaryText.length).toBeGreaterThan(0);
  });
});
