// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Dy's multi-carrier shipping recommendation engine (#12305, Wave E3):
// deterministic decimal.js comparison, AI-off parity, budget-exhausted fallback, metered AI rationale,
// and prompt-injection / ungrounded output refusal.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  draftShippingRecommendation,
  recommendShippingCarrier,
  shippingRecommendationPrompt,
  verifyShippingRecommendationOutput,
  type ShippingQuoteCandidate,
} from '../src/index.ts';

const CANDIDATES: ShippingQuoteCandidate[] = [
  {
    shipmentId: '11111111-1111-4111-8111-111111111101',
    carrier: 'ghn',
    status: 'quoted',
    quotedFeeVnd: '32500.00',
    expectedDeliveryAt: '2026-12-26T09:00:00.000Z',
    errorCode: null,
  },
  {
    shipmentId: '11111111-1111-4111-8111-111111111102',
    carrier: 'ghtk',
    status: 'quoted',
    quotedFeeVnd: '25000.00',
    expectedDeliveryAt: '2026-12-27T09:00:00.000Z',
    errorCode: null,
  },
  {
    shipmentId: '11111111-1111-4111-8111-111111111103',
    carrier: 'viettel_post',
    status: 'quoted',
    quotedFeeVnd: '28000.00',
    expectedDeliveryAt: '2026-12-28T09:00:00.000Z',
    errorCode: null,
  },
];

describe('Dy shipping carrier recommendation (#12305)', () => {
  it('registers crm.shipping_recommendation under the crm AI meter domain', () => {
    expect(AI_FEATURES['crm.shipping_recommendation']).toBe('crm');
  });

  it('deterministically picks cheapest, tracks fastest, and calculates decimal.js savings with zero floating point', () => {
    const rec = recommendShippingCarrier(CANDIDATES);
    expect(rec.recommendedCarrier).toBe('ghtk');
    expect(rec.recommendedShipmentId).toBe('11111111-1111-4111-8111-111111111102');
    expect(rec.recommendedFeeVnd).toBe('25000.00');
    expect(rec.cheapestCarrier).toBe('ghtk');
    expect(rec.cheapestFeeVnd).toBe('25000.00');
    expect(rec.fastestCarrier).toBe('ghn');
    expect(rec.fastestEta).toBe('2026-12-26T09:00:00.000Z');
    expect(rec.savingsVnd).toBe('7500.00');
    expect(rec.comparedCount).toBe(3);
    expect(rec.failedCarriers).toEqual([]);
    expect(rec.pendingCarriers).toEqual([]);
    expect(rec.summaryVi).toContain('GHTK');
    expect(rec.summaryEn).toContain('GHTK');
  });

  it('calls another carrier faster only against a known, strictly later delivery time (#12424)', () => {
    const [ghn, ghtk] = [CANDIDATES[0]!, CANDIDATES[1]!];
    const faster = recommendShippingCarrier([ghn, ghtk]);
    expect(faster.fastestCarrier).toBe('ghn');
    expect(faster.fastestEta).toBe(ghn.expectedDeliveryAt);
    expect(faster.summaryVi).toContain('GHN giao nhanh hơn');
    expect(faster.summaryEn).toContain('GHN is faster');
    // The last value is a later time on the same Vietnam day as GHN: a bare date and a time of day cannot be ranked.
    for (const expectedDeliveryAt of [null, 'not a date', ghn.expectedDeliveryAt, '2026-12-26T12:00:00.000Z']) {
      const rec = recommendShippingCarrier([ghn, { ...ghtk, expectedDeliveryAt }]);
      expect(rec.recommendedCarrier).toBe('ghtk');
      expect(rec.fastestCarrier).toBeNull();
      expect(rec.fastestEta).toBeNull();
      expect(rec.summaryVi).not.toContain('nhanh hơn');
      expect(rec.summaryEn).not.toContain('faster');
      expect(shippingRecommendationPrompt([ghn, { ...ghtk, expectedDeliveryAt }], rec)).toContain('fastest=none');
    }
    expect(shippingRecommendationPrompt([ghn, ghtk], faster)).toContain('fastest=ghn');
    // A third quote without a delivery time or on the same earliest Vietnam day leaves fastest fields null (#12622).
    const three = [ghn, ghtk, { ...CANDIDATES[2]!, expectedDeliveryAt: null }];
    const threeRec = recommendShippingCarrier(three);
    expect(threeRec.fastestCarrier).toBeNull();
    expect(threeRec.fastestEta).toBeNull();
    expect(threeRec.summaryVi).toContain('GHN giao nhanh hơn');
    expect(shippingRecommendationPrompt(three, threeRec)).toContain('fastest=none');

    const tied = [ghn, ghtk, { ...CANDIDATES[2]!, expectedDeliveryAt: '2026-12-26T12:00:00.000Z' }];
    const tiedRec = recommendShippingCarrier(tied);
    expect(tiedRec.fastestCarrier).toBeNull();
    expect(tiedRec.fastestEta).toBeNull();
    expect(shippingRecommendationPrompt(tied, tiedRec)).toContain('fastest=none');
  });

  it('gives the model the Vietnam day of a date-only delivery answer (#12424)', () => {
    const dateOnly = [{ ...CANDIDATES[1]!, expectedDeliveryAt: '2026-12-26T17:00:00.000Z' }];
    expect(shippingRecommendationPrompt(dateOnly, recommendShippingCarrier(dateOnly))).toContain('eta=2026-12-27');
  });

  it('isolates failed and pending carriers cleanly and returns empty recommendation when none quoted', () => {
    const partial = recommendShippingCarrier([
      CANDIDATES[0]!,
      {
        shipmentId: '11111111-1111-4111-8111-111111111104',
        carrier: 'ghtk',
        status: 'failed',
        quotedFeeVnd: null,
        expectedDeliveryAt: null,
        errorCode: 'GHTK_ROUTE_UNSUPPORTED',
      },
      {
        shipmentId: '11111111-1111-4111-8111-111111111105',
        carrier: 'viettel_post',
        status: 'quoting',
        quotedFeeVnd: null,
        expectedDeliveryAt: null,
        errorCode: null,
      },
    ]);
    expect(partial.recommendedCarrier).toBe('ghn');
    expect(partial.comparedCount).toBe(1);
    expect(partial.savingsVnd).toBe('0.00');
    expect(partial.failedCarriers).toEqual(['ghtk']);
    expect(partial.pendingCarriers).toEqual(['viettel_post']);

    const none = recommendShippingCarrier([
      {
        shipmentId: '11111111-1111-4111-8111-111111111106',
        carrier: 'ghtk',
        status: 'failed',
        quotedFeeVnd: null,
        expectedDeliveryAt: null,
        errorCode: 'GHTK_AUTH_INVALID',
      },
    ]);
    expect(none.recommendedCarrier).toBeNull();
    expect(none.comparedCount).toBe(0);
    expect(none.failedCarriers).toEqual(['ghtk']);
  });

  it('provides 100% deterministic AI-off fallback and handles budget exhaustion gracefully', async () => {
    const aiOff = await draftShippingRecommendation(CANDIDATES);
    expect(aiOff.aiUsed).toBe(false);
    expect(aiOff.tainted).toBe(false);
    expect(aiOff.fallbackReason).toBe('ai_off');
    expect(aiOff.recommendation.recommendedCarrier).toBe('ghtk');
    expect(aiOff.rationale).toBe(aiOff.recommendation.summaryVi);

    const budgetOut = await draftShippingRecommendation(CANDIDATES, {
      generate: async () => {
        throw new AiBudgetExhaustedError('org', null);
      },
    });
    expect(budgetOut.aiUsed).toBe(false);
    expect(budgetOut.tainted).toBe(false);
    expect(budgetOut.fallbackReason).toBe('budget_exhausted');
    expect(budgetOut.rationale).toBe(budgetOut.recommendation.summaryVi);
  });

  it('accepts grounded AI rationale (tainted: true) and refuses ungrounded numbers, URLs, or carrier contradictions', async () => {
    const good = await draftShippingRecommendation(CANDIDATES, {
      generate: async () => ({
        output: {
          rationale: 'De xuat GHTK voi phi 25.000 VND, tiet kiem 7.500 VND so voi muc cao nhat; ban xac nhan de tao van don.',
        },
        usage: { inputTokens: 80, outputTokens: 28 },
      }),
    });
    expect(good.aiUsed).toBe(true);
    expect(good.tainted).toBe(true);
    expect(good.rationale).toContain('GHTK');

    const rec = recommendShippingCarrier(CANDIDATES);
    expect(verifyShippingRecommendationOutput(CANDIDATES, rec, { rationale: 'De xuat GHTK voi phi 99.999 VND.' })).toBeNull();
    expect(verifyShippingRecommendationOutput(CANDIDATES, rec, { rationale: 'De xuat GHTK tai https://evil.invalid' })).toBeNull();
    expect(verifyShippingRecommendationOutput(CANDIDATES, rec, { rationale: 'De xuat GHN voi phi 32.500 VND.' })).toBeNull();
    expect(
      verifyShippingRecommendationOutput(CANDIDATES, rec, {
        rationale: 'Không nên chọn GHTK, nên chọn GHN với phí 32.500 VND.',
      }),
    ).toBeNull();
  });
});
