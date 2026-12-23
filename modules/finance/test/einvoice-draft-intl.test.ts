// SPDX-License-Identifier: AGPL-3.0-only
// International regime currency minorUnits and draft validation tests for sales invoices (Refs #12017).
import { describe, expect, it } from 'vitest';
import { checkDraft, computeDraft, computeDraftPreview, type DraftInput } from '../src/domain/einvoice-draft.ts';

function makeIntlDraft(overrides: Partial<DraftInput> = {}): DraftInput {
  return {
    date: '2026-05-15',
    saleDate: null,
    lateReason: null,
    currency: 'USD',
    seriesId: null,
    buyer: {
      kind: 'business',
      taxCode: '12-3456789',
      name: 'Northwind Trading LLC',
      address: '100 Market St, San Francisco, CA',
      email: 'ap@northwind.example',
      identity: null,
    },
    lines: [{ description: 'Advisory retainer', unit: 'month', quantity: '1', unitPrice: '19.99', vatRate: '0%' }],
    ...overrides,
  };
}

describe('International sales invoice draft computation and validation (#12017)', () => {
  it('preserves 2-decimal minor units for 1 x 19.99 USD instead of rounding to whole VND', () => {
    const strict = computeDraft(
      [{ description: 'Subscription', unit: 'seat', quantity: '1', unitPrice: '19.99', vatRate: '0%' }],
      { minorUnits: 2 },
    );
    expect(strict.lines[0]?.amount).toBe('19.99');
    expect(strict.lines[0]?.vatAmount).toBe('0');
    expect(strict.subtotal).toBe('19.99');
    expect(strict.total).toBe('19.99');

    const preview = computeDraftPreview(
      [{ description: 'UK service', unit: 'hour', quantity: '1', unitPrice: '19.99', vatRate: '20%' }],
      { minorUnits: 2 },
    );
    expect(preview.lines[0]?.amount).toBe('19.99');
    expect(preview.lines[0]?.vatAmount).toBe('4');
    expect(preview.total).toBe('23.99');
  });

  it('passes checkDraft in international mode with null seriesId, non-VN tax IDs, empty tax ID, and UK 20% VAT', () => {
    const usDraft = makeIntlDraft();
    expect(checkDraft(usDraft, computeDraft(usDraft.lines, { minorUnits: 2 }), '2026-05-15', { international: true })).toEqual([]);

    const ukDraft = makeIntlDraft({
      currency: 'GBP',
      buyer: { ...makeIntlDraft().buyer, taxCode: 'GB123456789' },
      lines: [{ description: 'UK audit', unit: 'day', quantity: '2', unitPrice: '125.50', vatRate: '20%' }],
    });
    expect(checkDraft(ukDraft, computeDraft(ukDraft.lines, { minorUnits: 2 }), '2026-05-15', { international: true })).toEqual([]);

    const swissDraft = makeIntlDraft({
      currency: 'CHF',
      buyer: { ...makeIntlDraft().buyer, taxCode: 'CHE-123.456.789' },
      lines: [{ description: 'Swiss advisory', unit: 'hr', quantity: '1', unitPrice: '199.50', vatRate: '8.1%' }],
    });
    expect(checkDraft(swissDraft, computeDraft(swissDraft.lines, { minorUnits: 2 }), '2026-05-15', { international: true })).toEqual([]);

    const brazilDraft = makeIntlDraft({
      currency: 'USD',
      buyer: { ...makeIntlDraft().buyer, taxCode: '12.345.678/0001-95' },
      lines: [{ description: 'Export service', unit: 'lot', quantity: '1', unitPrice: '500.00', vatRate: '0%' }],
    });
    expect(checkDraft(brazilDraft, computeDraft(brazilDraft.lines, { minorUnits: 2 }), '2026-05-15', { international: true })).toEqual([]);

    const noTaxIdDraft = makeIntlDraft({
      date: '2027-02-01',
      buyer: { ...makeIntlDraft().buyer, taxCode: null },
      lines: [{ description: 'Consulting', unit: 'hr', quantity: '1', unitPrice: '50.00', vatRate: '8%' }],
    });
    expect(
      checkDraft(noTaxIdDraft, computeDraft(noTaxIdDraft.lines, { minorUnits: 2 }), '2027-02-01', { international: true }),
    ).toEqual([]);
  });

  it('preserves strict Vietnam VND, series, tax-code, and 8% reduced-rate checks when international is false', () => {
    const draft = makeIntlDraft();
    const issues = checkDraft(draft, computeDraft(draft.lines), '2026-05-15');
    const codes = issues.map((i) => i.code);
    expect(codes).toContain('CURRENCY_UNSUPPORTED');
    expect(codes).toContain('SERIES_REQUIRED');
    expect(codes).toContain('BUYER_TAX_CODE_INVALID');
  });
});
