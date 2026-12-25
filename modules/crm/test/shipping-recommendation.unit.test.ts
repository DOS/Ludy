// SPDX-License-Identifier: AGPL-3.0-only
// The deterministic carrier recommendation calls another carrier faster only on proof (#12424).
import { describe, expect, it } from 'vitest';
import { buildOrderShipmentRecommendation, type ShippingQuoteCandidateRow } from '../src/shipping.ts';

const NOW = new Date('2026-12-24T03:00:00.000Z');
const quote = (carrier: ShippingQuoteCandidateRow['carrier'], quotedFeeVnd: string, expectedDeliveryAt: string | null): ShippingQuoteCandidateRow => ({
  id: `${carrier}-quote`,
  carrier,
  status: 'quoted',
  quotedFeeVnd,
  expectedDeliveryAt,
  quotedAt: NOW.toISOString(),
  createdAt: NOW.toISOString(),
});

describe('buildOrderShipmentRecommendation speed comparison (#12424)', () => {
  const ghn = quote('ghn', '32000.00', '2026-12-25T09:00:00.000Z');

  it('names the faster carrier when both delivery times are known and one is strictly earlier', () => {
    const rec = buildOrderShipmentRecommendation([ghn, quote('ghtk', '24000.00', '2026-12-27T09:00:00.000Z')], NOW);
    expect(rec.recommendedCarrier).toBe('ghtk');
    expect(rec.summaryVi).toContain('GHN giao nhanh hơn');
    expect(rec.summaryEn).toContain('GHN is faster');
  });

  it.each([
    ['no delivery time', null],
    ['an unreadable delivery time', 'not a date'],
    ['the same delivery time', ghn.expectedDeliveryAt],
    ['a later time on the same Vietnam day', '2026-12-25T12:00:00.000Z'],
  ])('makes no speed claim when the cheapest carrier has %s', (_label, eta) => {
    const rec = buildOrderShipmentRecommendation([ghn, quote('ghtk', '24000.00', eta)], NOW);
    expect(rec.recommendedCarrier).toBe('ghtk');
    expect(rec.summaryVi).not.toContain('nhanh hơn');
    expect(rec.summaryEn).not.toContain('faster');
  });
});
