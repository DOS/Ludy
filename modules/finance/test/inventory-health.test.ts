// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pure Inventory Capital Health domain engine (Wave 8C-1, issue #11094):
// verifies 60/90/180d+ aging, neverSold & unknown_age, deterministic top-50 sorting/truncation,
// negative-stock understated COGS, unpriced moves, unclosed prior periods, DIO, GL 152-156 tie-out,
// negative TK 2294 anomaly, and TT 48/2019/TT-BTC Art. 4 prerequisites.
import { describe, expect, it } from 'vitest';
import {
  INVENTORY_PROVISION_LEGAL_CITATION_ID,
  INVENTORY_PROVISION_TAG_PREFIX,
  inventoryProvisionKey,
  zFinanceInventoryHealthOut,
} from '@ludy/kernel-contract';
import { resolveLegalCitation } from '@ludy/l10n-vn';
import {
  buildInventoryHealthWorkbench,
  classifyInventoryAgingBucket,
  computeDaysIdle,
  computeDioDays,
  evaluateCogsHealthStatus,
  resolveInventoryAgingReferenceDate,
  selectUnclosedMonths,
  type BuildInventoryHealthInput,
  type InventoryHealthSkuInput,
} from '../src/domain/inventory-health.ts';

const ENTITY_ID = '11111111-1111-4111-8111-111111111111';
const PROP_ID = '22222222-2222-4222-8222-222222222222';

function makeSku(overrides: Partial<InventoryHealthSkuInput> & { itemId: string; code: string }): InventoryHealthSkuInput {
  return {
    name: `San pham ${overrides.code}`,
    unit: 'cai',
    stockAccount: '156',
    active: true,
    closingQuantity: '10',
    closingValue: '10000000',
    outQuantity: '0',
    unitCost: '1000000',
    unpricedMove: false,
    lastOutDate: '2026-07-15',
    lastInDate: '2026-07-01',
    lastReceiptUnitCost: null,
    ...overrides,
  };
}

function makeBaseInput(overrides: Partial<BuildInventoryHealthInput> = {}): BuildInventoryHealthInput {
  return {
    period: '2026-07',
    from: '2026-07-01',
    to: '2026-07-31',
    flowTo: '2026-07-31',
    asOf: '2026-07-31',
    periodDays: 31,
    legalEntityId: ENTITY_ID,
    regime: 'tt133',
    costingMethod: 'monthly_weighted_average',
    gl152: '10000000',
    gl153: '5000000',
    gl155: '15000000',
    gl156: '100000000',
    existingProvision2294: '10000000',
    waitingShortage1381: '0',
    periodCogs: '65000000',
    skus: [],
    lastClosedMonth: '2026-06',
    unclosedMonths: [],
    unpostedProvisionalCogsVnd: '0',
    lockedThrough: null,
    pendingProposalId: null,
    itemsScanned: 0,
    itemsTruncated: false,
    ...overrides,
  };
}

describe('inventory-health domain engine (#11094)', () => {
  it('classifies exact 60/90/180d+ aging boundaries and unknown_age', () => {
    expect(classifyInventoryAgingBucket(null)).toBe('unknown_age');
    expect(classifyInventoryAgingBucket(0)).toBe('active_0_59');
    expect(classifyInventoryAgingBucket(59)).toBe('active_0_59');
    expect(classifyInventoryAgingBucket(60)).toBe('slow_60_89');
    expect(classifyInventoryAgingBucket(89)).toBe('slow_60_89');
    expect(classifyInventoryAgingBucket(90)).toBe('stagnant_90_179');
    expect(classifyInventoryAgingBucket(179)).toBe('stagnant_90_179');
    expect(classifyInventoryAgingBucket(180)).toBe('dead_180_plus');
    expect(classifyInventoryAgingBucket(365)).toBe('dead_180_plus');

    expect(computeDaysIdle(null, '2026-07-31')).toBeNull();
    expect(computeDaysIdle('2026-07-31', '2026-07-31')).toBe(0);
    expect(computeDaysIdle('2026-06-01', '2026-07-31')).toBe(60);
    expect(computeDaysIdle('2026-05-02', '2026-07-31')).toBe(90);
    expect(computeDaysIdle('2026-02-01', '2026-07-31')).toBe(180);
  });

  it('computes DIO to 1 decimal using decimal.js and returns null for non-positive COGS or negative gross inventory', () => {
    // 130,000,000 * 31 / 65,000,000 = 62.0
    expect(computeDioDays('130000000', '65000000', 31)).toBe('62.0');
    // 100,000,000 * 30 / 70,000,000 = 42.857... -> 42.9
    expect(computeDioDays('100000000', '70000000', 30)).toBe('42.9');
    expect(computeDioDays('0', '65000000', 31)).toBe('0.0');
    expect(computeDioDays('130000000', '0', 31)).toBeNull();
    expect(computeDioDays('130000000', '-1000000', 31)).toBeNull();
    expect(computeDioDays('-1000000', '65000000', 31)).toBeNull();
  });

  it('selects unclosed months strictly after lastClosedMonth through min(previousMonth(today), asOfMonth)', () => {
    // Today 2026-08-15 -> prevMonth 2026-07; asOf 2026-08-15 -> min(2026-07, 2026-08) = 2026-07
    expect(
      selectUnclosedMonths(
        ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08'],
        '2026-05',
        '2026-08-15',
        '2026-08-15',
      ),
    ).toEqual(['2026-06', '2026-07']);

    // Historical asOf 2026-06-30 -> min(2026-07, 2026-06) = 2026-06
    expect(
      selectUnclosedMonths(
        ['2026-05', '2026-06', '2026-07'],
        null,
        '2026-08-15',
        '2026-06-30',
      ),
    ).toEqual(['2026-05', '2026-06']);

    // Historical mid-month asOf 2026-06-15 -> partial June is excluded -> min(2026-07, 2026-05) = 2026-05
    expect(
      selectUnclosedMonths(
        ['2026-05', '2026-06', '2026-07'],
        null,
        '2026-08-15',
        '2026-06-15',
      ),
    ).toEqual(['2026-05']);

    // Already closed through upper bound -> empty
    expect(
      selectUnclosedMonths(['2026-07', '2026-08'], '2026-07', '2026-08-15', '2026-08-15'),
    ).toEqual([]);
  });

  it('builds complete aging buckets, neverSold, unknown_age, GL 152-156 tie-out, and TT48 provision hint', () => {
    const skus: InventoryHealthSkuInput[] = [
      // Active 0-59d (16d idle)
      makeSku({
        itemId: '00000000-0000-4000-8000-000000000001',
        code: 'SKU-ACT',
        closingQuantity: '10',
        closingValue: '30000000',
        lastOutDate: '2026-07-15',
        lastInDate: '2026-06-01',
      }),
      // Slow 60-89d (60d idle)
      makeSku({
        itemId: '00000000-0000-4000-8000-000000000002',
        code: 'SKU-SLOW',
        closingQuantity: '5',
        closingValue: '20000000',
        lastOutDate: '2026-06-01',
        lastInDate: '2026-05-01',
      }),
      // Stagnant 90-179d, neverSold fallback to lastInDate (100d idle)
      makeSku({
        itemId: '00000000-0000-4000-8000-000000000003',
        code: 'SKU-STAG',
        closingQuantity: '8',
        closingValue: '25000000',
        lastOutDate: null,
        lastInDate: '2026-04-22',
      }),
      // Dead 180d+ (200d idle)
      makeSku({
        itemId: '00000000-0000-4000-8000-000000000004',
        code: 'SKU-DEAD',
        closingQuantity: '4',
        closingValue: '20000000',
        lastOutDate: '2026-01-12',
        lastInDate: '2025-12-01',
      }),
      // Unknown age (no lastOutDate and no lastInDate)
      makeSku({
        itemId: '00000000-0000-4000-8000-000000000005',
        code: 'SKU-UNK',
        closingQuantity: '2',
        closingValue: '5000000',
        lastOutDate: null,
        lastInDate: null,
      }),
    ];

    const out = buildInventoryHealthWorkbench(
      makeBaseInput({
        gl156: '100000000.5', // 0.5 VND diff (< 1 VND tolerance -> no mismatch!)
        skus,
        itemsScanned: skus.length,
      }),
    );

    expect(() => zFinanceInventoryHealthOut.parse(out)).not.toThrow();

    // GL breakdown: 10M + 5M + 15M + 100M.5 = 130,000,000.5 gross; -10M provision = 120,000,000.5 net
    expect(out.gl.glInventoryGross).toBe('130000000.5');
    expect(out.gl.glInventoryNet).toBe('120000000.5');
    expect(out.gl.negative2294Anomaly).toBe(false);
    expect(out.gl.subledger156Value).toBe('100000000');
    expect(out.gl.reconciliationGap156).toBe('0.5');
    expect(out.gl.glSubledgerMismatch).toBe(false);
    expect(out.gl.dioDays).toBe('62.0');

    // Buckets sum to exact positive stock value (100M)
    expect(out.aging.positiveSkuCount).toBe(5);
    expect(out.aging.positiveStockValue).toBe('100000000');
    expect(out.aging.buckets.active_0_59).toEqual({
      skuCount: 1,
      closingValue: '30000000',
      sharePct: '30.00',
    });
    expect(out.aging.buckets.slow_60_89).toEqual({
      skuCount: 1,
      closingValue: '20000000',
      sharePct: '20.00',
    });
    expect(out.aging.buckets.stagnant_90_179).toEqual({
      skuCount: 1,
      closingValue: '25000000',
      sharePct: '25.00',
    });
    expect(out.aging.buckets.dead_180_plus).toEqual({
      skuCount: 1,
      closingValue: '20000000',
      sharePct: '20.00',
    });
    expect(out.aging.buckets.unknown_age).toEqual({
      skuCount: 1,
      closingValue: '5000000',
      sharePct: '5.00',
    });
    expect(out.aging.neverSoldCount).toBe(2);
    expect(out.aging.neverSoldValue).toBe('30000000');

    // Slow/dead sorted by closingValue DESC, daysIdle DESC, code ASC
    expect(out.slowDeadSkus.map((s) => s.code)).toEqual(['SKU-STAG', 'SKU-DEAD', 'SKU-SLOW']);
    expect(out.slowDeadSkus[0]!.neverSold).toBe(true);
    expect(out.slowDeadSkus[0]!.daysIdle).toBe(100);
    expect(out.slowDeadSkus[1]!.daysIdle).toBe(200);
    expect(out.aging.stagnantAndDeadValue).toBe('45000000');
    expect(out.aging.dead180PlusValue).toBe('20000000');

    // COGS health healthy, TT48 provision ready
    expect(out.cogsHealth.status).toBe('healthy');
    expect(out.provisionHint.legalCitationId).toBe(INVENTORY_PROVISION_LEGAL_CITATION_ID);
    expect(resolveLegalCitation(out.provisionHint.legalCitationId, out.asOf)?.status).toBe('amended');
    expect(out.provisionHint.proposalTag).toBe(inventoryProvisionKey('2026-07-31'));
    expect(out.provisionHint.proposalTag.startsWith(INVENTORY_PROVISION_TAG_PREFIX)).toBe(true);
    expect(out.provisionHint.accounts).toEqual({ expense: '632', provision: '2294' });
    expect(out.provisionHint.requiresHumanApproval).toBe(true);
    expect(out.provisionHint.prerequisites.readyForProposal).toBe(true);

    // Truncated SKU scan blocks readyForProposal even when scanned SKUs have no negative/unpriced hits
    const truncatedOut = buildInventoryHealthWorkbench(
      makeBaseInput({
        gl156: '100000000',
        skus,
        itemsScanned: skus.length,
        itemsTruncated: true,
      }),
    );
    expect(truncatedOut.provisionHint.prerequisites.readyForProposal).toBe(false);
  });

  it('flags negative-stock SKUs, unpriced SKUs, unclosed periods, 156 mismatch, negative 2294, and TT48 blockers', () => {
    const skus: InventoryHealthSkuInput[] = [
      makeSku({
        itemId: '00000000-0000-4000-8000-000000000010',
        code: 'SKU-NEG',
        closingQuantity: '-3.5',
        closingValue: '0',
        outQuantity: '3.5',
        unitCost: null,
        unpricedMove: true,
        lastOutDate: '2026-07-20',
        lastInDate: '2026-06-10',
        lastReceiptUnitCost: '200000',
      }),
    ];

    const out = buildInventoryHealthWorkbench(
      makeBaseInput({
        gl156: '5000000',
        existingProvision2294: '-250000', // debit-side negative anomaly!
        waitingShortage1381: '1200000',
        skus,
        unclosedMonths: ['2026-07'],
        unpostedProvisionalCogsVnd: '4500000',
        lockedThrough: '2026-07-31',
        pendingProposalId: PROP_ID,
        itemsScanned: 1,
      }),
    );

    expect(() => zFinanceInventoryHealthOut.parse(out)).not.toThrow();

    expect(out.gl.glSubledgerMismatch).toBe(true);
    expect(out.gl.negative2294Anomaly).toBe(true);
    expect(out.cogsHealth.status).toBe('critical');
    expect(out.negativeStockSkus).toHaveLength(1);
    expect(out.negativeStockSkus[0]!.shortfallQuantity).toBe('3.5');
    expect(out.negativeStockSkus[0]!.estimatedUnitCost).toBe('200000');
    expect(out.negativeStockSkus[0]!.estimatedUnderstatedCogsVnd).toBe('700000');
    expect(out.negativeStockSkus[0]!.blocksStockClose).toBe(true);
    expect(out.cogsHealth.totalEstimatedUnderstatedCogsVnd).toBe('700000');

    expect(out.unpricedSkus).toHaveLength(1);
    expect(out.unpricedSkus[0]!.blocksStockClose).toBe(true);

    expect(out.provisionHint.prerequisites).toEqual({
      hasNegativeStock: true,
      hasUnpricedMoves: true,
      hasUnclosedPriorPeriods: true,
      waitingShortage1381: '1200000',
      hasWaitingShortage1381: true,
      periodLockedForAsOf: true,
      negative2294Anomaly: true,
      readyForProposal: false,
    });
    expect(out.provisionHint.pendingProposalId).toBe(PROP_ID);
  });

  it('caps slowDeadSkus at 50 and reports truncation accurately', () => {
    const skus: InventoryHealthSkuInput[] = Array.from({ length: 55 }, (_, i) =>
      makeSku({
        itemId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        code: `SKU-${String(i + 1).padStart(3, '0')}`,
        closingValue: String((i + 1) * 1000000),
        lastOutDate: '2026-01-01',
      }),
    );

    const out = buildInventoryHealthWorkbench(makeBaseInput({ skus, itemsScanned: 55 }));
    expect(out.slowDeadSkus).toHaveLength(50);
    expect(out.aging.slowDeadTotalCount).toBe(55);
    expect(out.aging.slowDeadReturnedCount).toBe(50);
    expect(out.aging.slowDeadTruncated).toBe(true);
    expect(out.slowDeadSkus[0]!.code).toBe('SKU-055');
    expect(out.slowDeadSkus[49]!.code).toBe('SKU-006');
  });

  it('evaluates composite cogsHealthStatus priority (critical > warning > healthy)', () => {
    expect(
      evaluateCogsHealthStatus({
        negativeStockCount: 1,
        unpricedCount: 0,
        unclosedMonthsCount: 0,
        glSubledgerMismatch: false,
        waitingShortage1381: '0',
      }),
    ).toBe('critical');

    expect(
      evaluateCogsHealthStatus({
        negativeStockCount: 0,
        unpricedCount: 1,
        unclosedMonthsCount: 0,
        glSubledgerMismatch: false,
        waitingShortage1381: '0',
      }),
    ).toBe('critical');

    expect(
      evaluateCogsHealthStatus({
        negativeStockCount: 0,
        unpricedCount: 0,
        unclosedMonthsCount: 1,
        glSubledgerMismatch: false,
        waitingShortage1381: '0',
      }),
    ).toBe('warning');

    expect(
      evaluateCogsHealthStatus({
        negativeStockCount: 0,
        unpricedCount: 0,
        unclosedMonthsCount: 0,
        glSubledgerMismatch: true,
        waitingShortage1381: '0',
      }),
    ).toBe('warning');

    expect(
      evaluateCogsHealthStatus({
        negativeStockCount: 0,
        unpricedCount: 0,
        unclosedMonthsCount: 0,
        glSubledgerMismatch: false,
        waitingShortage1381: '500000',
      }),
    ).toBe('warning');

    expect(
      evaluateCogsHealthStatus({
        negativeStockCount: 0,
        unpricedCount: 0,
        unclosedMonthsCount: 0,
        glSubledgerMismatch: false,
        waitingShortage1381: '0',
      }),
    ).toBe('healthy');
  });

  it('gates TT 48 readyForProposal on !glSubledgerMismatch and avoids dead_180_plus on freshly restocked SKUs after stockout (Audit R13-1 #7)', () => {
    const freshRestockSku = makeSku({
      itemId: '00000000-0000-4000-8000-000000000091',
      code: 'SKU-RESTOCK',
      closingQuantity: '5',
      closingValue: '50000000',
      // Sold out on 2025-12-01 (242d ago), then restocked on 2026-07-20 (11d ago)
      lastOutDate: '2025-12-01',
      lastInDate: '2026-07-20',
      currentStockAgeDate: '2026-07-20',
    });
    const staleTopUpSku = makeSku({
      itemId: '00000000-0000-4000-8000-000000000092',
      code: 'SKU-STALE-TOPUP',
      closingQuantity: '50',
      closingValue: '50000000',
      // Never stocked out: oldest remaining lot from 2025-11-01, last sold 2025-12-01, tiny top-up 2026-07-20
      lastOutDate: '2025-12-01',
      lastInDate: '2026-07-20',
      currentStockAgeDate: '2025-11-01',
    });

    expect(resolveInventoryAgingReferenceDate(freshRestockSku)).toBe('2026-07-20');
    expect(resolveInventoryAgingReferenceDate(staleTopUpSku)).toBe('2025-12-01');

    // Clean GL tie-out -> readyForProposal = true
    const cleanOut = buildInventoryHealthWorkbench(
      makeBaseInput({
        gl156: '100000000',
        skus: [freshRestockSku, staleTopUpSku],
        itemsScanned: 2,
      }),
    );
    expect(cleanOut.aging.buckets.active_0_59.skuCount).toBe(1);
    expect(cleanOut.aging.buckets.active_0_59.closingValue).toBe('50000000');
    expect(cleanOut.aging.buckets.dead_180_plus.skuCount).toBe(1);
    expect(cleanOut.aging.buckets.dead_180_plus.closingValue).toBe('50000000');
    expect(cleanOut.slowDeadSkus.map((s) => s.code)).toEqual(['SKU-STALE-TOPUP']);
    expect(cleanOut.gl.glSubledgerMismatch).toBe(false);
    expect(cleanOut.provisionHint.prerequisites.readyForProposal).toBe(true);

    // GL 156 mismatch alone (all other prerequisites clean) MUST block readyForProposal
    const mismatchOut = buildInventoryHealthWorkbench(
      makeBaseInput({
        gl156: '105000000',
        skus: [freshRestockSku, staleTopUpSku],
        itemsScanned: 2,
      }),
    );
    expect(mismatchOut.gl.glSubledgerMismatch).toBe(true);
    expect(mismatchOut.provisionHint.prerequisites.readyForProposal).toBe(false);
  });
});
