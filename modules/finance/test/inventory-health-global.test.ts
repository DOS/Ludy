// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 16-2 (#12438): Inventory Capital Health Global pack (us_gaap, uk_gaap, ifrs_sme)
// account mapping, GL/COGS tie-out, decimal currency provision lines (5000/1290), and VN TT133/TT99 zero-regression.
import { describe, expect, it } from 'vitest';
import {
  INTERNATIONAL_ACCOUNTING_REGIMES,
  VN_ACCOUNTING_REGIMES,
  zFinanceInventoryHealthOut,
  type AccountingRegime,
} from '@ludy/kernel-contract';
import {
  buildInventoryHealthWorkbench,
  buildInventoryProvisionLines,
  inventoryHealthAccountsFor,
  isMerchandiseStockAccount,
  type BuildInventoryHealthInput,
  type InventoryHealthSkuInput,
} from '../src/domain/inventory-health.ts';
import { MoneyError } from '../src/domain/money.ts';

const ENTITY_ID = '11111111-1111-4111-8111-111111111111';

function makeSku(
  overrides: Partial<InventoryHealthSkuInput> & { itemId: string; code: string },
): InventoryHealthSkuInput {
  return {
    name: `Item ${overrides.code}`,
    unit: 'pcs',
    stockAccount: '1200',
    active: true,
    closingQuantity: '10',
    closingValue: '1000.50',
    outQuantity: '0',
    unitCost: '100.05',
    unpricedMove: false,
    lastOutDate: '2026-11-15',
    lastInDate: '2026-11-01',
    lastReceiptUnitCost: '100.05',
    ...overrides,
  };
}

function makeInput(
  regime: AccountingRegime,
  overrides: Partial<BuildInventoryHealthInput> = {},
): BuildInventoryHealthInput {
  return {
    period: '2026-11',
    from: '2026-11-01',
    to: '2026-11-30',
    flowTo: '2026-11-30',
    asOf: '2026-11-30',
    periodDays: 30,
    legalEntityId: ENTITY_ID,
    regime,
    costingMethod: 'monthly_weighted_average',
    gl152: '250.25',
    gl153: '125.00',
    gl155: '500.75',
    gl156: '2000.50',
    existingProvision2294: '150.25',
    waitingShortage1381: '0',
    periodCogs: '1438.25',
    skus: [],
    lastClosedMonth: '2026-10',
    unclosedMonths: [],
    unpostedProvisionalCogsVnd: '0',
    lockedThrough: null,
    pendingProposalId: null,
    itemsScanned: 0,
    itemsTruncated: false,
    bookCurrency: 'USD',
    ...overrides,
  };
}

describe('Inventory Capital Health Global pack parity (#12438)', () => {
  it('maps canonical Global COA accounts (1200-1230, 1290, 5000, 8900, shortage null) and preserves VN TT133/TT99 accounts', () => {
    for (const regime of INTERNATIONAL_ACCOUNTING_REGIMES) {
      expect(inventoryHealthAccountsFor(regime)).toEqual({
        rawMaterials: '1210',
        toolsOrWip: '1220',
        finishedGoods: '1230',
        merchandise: '1200',
        provision: '1290',
        shortage: null,
        cogs: '5000',
        pnlSummary: '8900',
      });
      expect(isMerchandiseStockAccount('1200', regime)).toBe(true);
      expect(isMerchandiseStockAccount('12001', regime)).toBe(true);
      expect(isMerchandiseStockAccount('1210', regime)).toBe(false);
      expect(isMerchandiseStockAccount('156', regime)).toBe(false);
    }

    for (const regime of VN_ACCOUNTING_REGIMES) {
      expect(inventoryHealthAccountsFor(regime)).toEqual({
        rawMaterials: '152',
        toolsOrWip: '153',
        finishedGoods: '155',
        merchandise: '156',
        provision: '2294',
        shortage: '1381',
        cogs: '632',
        pnlSummary: '911',
      });
      expect(isMerchandiseStockAccount('156', regime)).toBe(true);
      expect(isMerchandiseStockAccount('1561', regime)).toBe(true);
      expect(isMerchandiseStockAccount('152', regime)).toBe(false);
      expect(isMerchandiseStockAccount('1200', regime)).toBe(false);
    }
  });

  it('builds Global GL/COGS tie-out across 1200, 1210, 1230 (and 1220 when WIP SKUs exist) without canceling opposite gaps', () => {
    const skus: InventoryHealthSkuInput[] = [
      makeSku({
        itemId: '00000000-0000-4000-8000-000000000001',
        code: 'US-MERCH-1',
        stockAccount: '1200',
        closingQuantity: '10',
        closingValue: '1200.25',
        lastOutDate: '2026-11-20',
      }),
      makeSku({
        itemId: '00000000-0000-4000-8000-000000000002',
        code: 'US-MERCH-DEAD',
        stockAccount: '1200',
        closingQuantity: '5',
        closingValue: '800.25',
        lastOutDate: null,
        lastInDate: '2026-04-01',
      }),
      makeSku({
        itemId: '00000000-0000-4000-8000-000000000003',
        code: 'US-RAW-1',
        stockAccount: '1210',
        closingQuantity: '20',
        closingValue: '250.25',
        lastOutDate: '2026-11-25',
      }),
      makeSku({
        itemId: '00000000-0000-4000-8000-000000000004',
        code: 'US-FG-1',
        stockAccount: '1230',
        closingQuantity: '5',
        closingValue: '500.75',
        lastOutDate: '2026-11-22',
      }),
    ];

    // Non-SKU WIP balance on 1220 (125.00) does NOT cause a false mismatch when no SKUs use 1220
    for (const regime of INTERNATIONAL_ACCOUNTING_REGIMES) {
      const out = buildInventoryHealthWorkbench(
        makeInput(regime, {
          bookCurrency: 'USD',
          gl152: '250.25', // matches 1210 SKU
          gl153: '125.00', // non-SKU WIP on 1220
          gl155: '500.75', // matches 1230 SKU
          gl156: '2000.50', // matches 1200 SKUs (1200.25 + 800.25)
          existingProvision2294: '150.25',
          periodCogs: '1438.25',
          skus,
          itemsScanned: skus.length,
        }),
      );

      expect(() => zFinanceInventoryHealthOut.parse(out)).not.toThrow();
      expect(out.regime).toBe(regime);
      // Gross = 250.25 + 125.00 + 500.75 + 2000.50 = 2876.5; Net = 2876.5 - 150.25 = 2726.25
      expect(out.gl.glInventoryGross).toBe('2876.5');
      expect(out.gl.glInventoryNet).toBe('2726.25');
      expect(out.gl.subledger156Value).toBe('2751.5');
      expect(out.gl.subledgerTotalValue).toBe('2751.5');
      expect(out.gl.reconciliationGap156).toBe('0');
      expect(out.gl.glSubledgerMismatch).toBe(false);
      // DIO = 2876.5 * 30 / 1438.25 = 60.0
      expect(out.gl.dioDays).toBe('60.0');
      expect(out.cogsHealth.status).toBe('healthy');
      expect(out.provisionHint.accounts).toEqual({ expense: '5000', provision: '1290' });
      expect(out.provisionHint.prerequisites.readyForProposal).toBe(true);
    }

    // Sub-cent gap (< 0.01 EUR) ties out; >= 0.01 GBP gap on 1200 flags mismatch
    const subCentOut = buildInventoryHealthWorkbench(
      makeInput('ifrs_sme', {
        bookCurrency: 'EUR',
        gl156: '2000.504',
        skus,
        itemsScanned: skus.length,
      }),
    );
    expect(subCentOut.gl.glSubledgerMismatch).toBe(false);
    expect(subCentOut.provisionHint.prerequisites.readyForProposal).toBe(true);

    const centGapOut = buildInventoryHealthWorkbench(
      makeInput('uk_gaap', {
        bookCurrency: 'GBP',
        gl156: '2000.51',
        skus,
        itemsScanned: skus.length,
      }),
    );
    expect(centGapOut.gl.glSubledgerMismatch).toBe(true);
    expect(centGapOut.cogsHealth.status).toBe('warning');
    expect(centGapOut.provisionHint.prerequisites.readyForProposal).toBe(false);

    // 1210-only raw materials gap MUST flag glSubledgerMismatch and block provision even when 1200 ties out!
    const rawGapOut = buildInventoryHealthWorkbench(
      makeInput('us_gaap', {
        bookCurrency: 'USD',
        gl152: '350.25', // +100.00 gap on 1210
        gl155: '500.75',
        gl156: '2000.50',
        skus,
        itemsScanned: skus.length,
      }),
    );
    expect(rawGapOut.gl.glSubledgerMismatch).toBe(true);
    expect(rawGapOut.gl.reconciliationGap156).toBe('100');
    expect(rawGapOut.cogsHealth.status).toBe('warning');
    expect(rawGapOut.provisionHint.prerequisites.readyForProposal).toBe(false);

    // 1230-only finished goods gap MUST flag glSubledgerMismatch and block provision
    const fgGapOut = buildInventoryHealthWorkbench(
      makeInput('ifrs_sme', {
        bookCurrency: 'EUR',
        gl152: '250.25',
        gl155: '550.75', // +50.00 gap on 1230
        gl156: '2000.50',
        skus,
        itemsScanned: skus.length,
      }),
    );
    expect(fgGapOut.gl.glSubledgerMismatch).toBe(true);
    expect(fgGapOut.gl.reconciliationGap156).toBe('50');
    expect(fgGapOut.provisionHint.prerequisites.readyForProposal).toBe(false);

    // Opposite-sign gaps (+100 on 1210 and -100 on 1230) MUST NOT cancel out!
    const cancelingGapsOut = buildInventoryHealthWorkbench(
      makeInput('us_gaap', {
        bookCurrency: 'USD',
        gl152: '350.25', // +100 on 1210
        gl155: '400.75', // -100 on 1230
        gl156: '2000.50',
        skus,
        itemsScanned: skus.length,
      }),
    );
    expect(cancelingGapsOut.gl.glSubledgerMismatch).toBe(true);
    expect(cancelingGapsOut.gl.reconciliationGap156).toBe('200');
    expect(cancelingGapsOut.cogsHealth.status).toBe('warning');
    expect(cancelingGapsOut.provisionHint.prerequisites.readyForProposal).toBe(false);

    // WIP 1220 gap IS flagged whenever SKUs are assigned to 1220
    const wipSkus: InventoryHealthSkuInput[] = [
      ...skus,
      makeSku({
        itemId: '00000000-0000-4000-8000-000000000005',
        code: 'US-WIP-1',
        stockAccount: '1220',
        closingQuantity: '4',
        closingValue: '100.00',
        lastOutDate: '2026-11-21',
      }),
    ];
    const wipGapOut = buildInventoryHealthWorkbench(
      makeInput('us_gaap', {
        bookCurrency: 'USD',
        gl152: '250.25',
        gl153: '125.00', // +25.00 gap vs 100.00 WIP SKU
        gl155: '500.75',
        gl156: '2000.50',
        skus: wipSkus,
        itemsScanned: wipSkus.length,
      }),
    );
    expect(wipGapOut.gl.glSubledgerMismatch).toBe(true);
    expect(wipGapOut.gl.reconciliationGap156).toBe('25');
    expect(wipGapOut.provisionHint.prerequisites.readyForProposal).toBe(false);
  });

  it('rounds negative-stock understated COGS and unposted provisional COGS to book-currency minor units', () => {
    const negSku = makeSku({
      itemId: '00000000-0000-4000-8000-000000000010',
      code: 'US-NEG-1',
      stockAccount: '1200',
      closingQuantity: '-3',
      closingValue: '0',
      lastReceiptUnitCost: '10.335',
    });

    const usdOut = buildInventoryHealthWorkbench(
      makeInput('us_gaap', {
        bookCurrency: 'USD',
        gl156: '0',
        skus: [negSku],
        itemsScanned: 1,
        unpostedProvisionalCogsVnd: '45.678',
      }),
    );
    // 3 * 10.335 = 31.005 -> rounds half-up to 31.01 USD
    expect(usdOut.negativeStockSkus[0]!.estimatedUnderstatedCogsVnd).toBe('31.01');
    expect(usdOut.cogsHealth.totalEstimatedUnderstatedCogsVnd).toBe('31.01');
    expect(usdOut.cogsHealth.unpostedProvisionalCogsVnd).toBe('45.68');
    expect(usdOut.cogsHealth.status).toBe('critical');
    expect(usdOut.provisionHint.prerequisites.readyForProposal).toBe(false);

    // Unrelated general 1120 Other Receivables balance MUST NOT block provision drafting on Global orgs
    const nonBlockingOtherReceivableOut = buildInventoryHealthWorkbench(
      makeInput('ifrs_sme', {
        bookCurrency: 'SGD',
        gl152: '0',
        gl153: '0',
        gl155: '0',
        gl156: '0',
        waitingShortage1381: '12.50',
        skus: [],
        itemsScanned: 0,
      }),
    );
    expect(nonBlockingOtherReceivableOut.gl.waitingShortage1381).toBe('0');
    expect(nonBlockingOtherReceivableOut.cogsHealth.status).toBe('healthy');
    expect(nonBlockingOtherReceivableOut.provisionHint.prerequisites.hasWaitingShortage1381).toBe(false);
    expect(nonBlockingOtherReceivableOut.provisionHint.prerequisites.readyForProposal).toBe(true);
  });

  it('builds balanced decimal USD/EUR/GBP/SGD provision lines on 5000/1290 and enforces currency minor units', () => {
    // Global USD top-up: existing 25.25 -> target 125.75 => Dr 5000 100.5 / Cr 1290 100.5
    const usdTopUp = buildInventoryProvisionLines({
      regime: 'us_gaap',
      existingProvision: '25.25',
      targetProvision: '125.75',
      bookCurrency: 'USD',
    });
    expect(usdTopUp).toEqual({
      direction: 'top_up',
      amount: '100.5',
      currency: 'USD',
      lines: [
        { account: '5000', debit: '100.5', credit: '0' },
        { account: '1290', debit: '0', credit: '100.5' },
      ],
    });

    // Global EUR reversal: existing 150.25 -> target 0 => Dr 1290 150.25 / Cr 5000 150.25
    const eurReversal = buildInventoryProvisionLines({
      regime: 'ifrs_sme',
      existingProvision: '150.25',
      targetProvision: '0',
      bookCurrency: 'EUR',
    });
    expect(eurReversal).toEqual({
      direction: 'reversal',
      amount: '150.25',
      currency: 'EUR',
      lines: [
        { account: '1290', debit: '150.25', credit: '0' },
        { account: '5000', debit: '0', credit: '150.25' },
      ],
    });

    // No change returns null
    expect(
      buildInventoryProvisionLines({
        regime: 'uk_gaap',
        existingProvision: '80.50',
        targetProvision: '80.5',
        bookCurrency: 'GBP',
      }),
    ).toBeNull();

    // Excess decimal precision for USD (3 decimals) is refused
    expect(() =>
      buildInventoryProvisionLines({
        regime: 'us_gaap',
        existingProvision: '0',
        targetProvision: '12.345',
        bookCurrency: 'USD',
      }),
    ).toThrow(MoneyError);

    // KWD allows 3 decimals
    const kwdTopUp = buildInventoryProvisionLines({
      regime: 'ifrs_sme',
      existingProvision: '1.000',
      targetProvision: '2.345',
      bookCurrency: 'KWD',
    });
    expect(kwdTopUp?.amount).toBe('1.345');

    // Vietnam TT133/TT99 + VND stays whole-dong on 632/2294 and refuses fractional VND
    const vnTopUp = buildInventoryProvisionLines({
      regime: 'tt99',
      existingProvision: '20000000',
      targetProvision: '35000000',
      bookCurrency: 'VND',
    });
    expect(vnTopUp).toEqual({
      direction: 'top_up',
      amount: '15000000',
      currency: 'VND',
      lines: [
        { account: '632', debit: '15000000', credit: '0' },
        { account: '2294', debit: '0', credit: '15000000' },
      ],
    });

    expect(() =>
      buildInventoryProvisionLines({
        regime: 'tt133',
        existingProvision: '0',
        targetProvision: '1000.5',
        bookCurrency: 'VND',
      }),
    ).toThrow(MoneyError);
  });

  it('preserves 100% Vietnam TT133/TT99 + VND zero-regression (152-156, 2294, 1381, 632, whole-VND tolerance)', () => {
    const vnSku = makeSku({
      itemId: '00000000-0000-4000-8000-000000000099',
      code: 'VN-SKU-1',
      stockAccount: '156',
      closingQuantity: '10',
      closingValue: '10000000',
      lastOutDate: '2026-11-20',
    });

    for (const regime of VN_ACCOUNTING_REGIMES) {
      const out = buildInventoryHealthWorkbench(
        makeInput(regime, {
          bookCurrency: 'VND',
          gl152: '2000000',
          gl153: '1000000',
          gl155: '3000000',
          gl156: '10000000.4', // < 1 VND tolerance -> matches!
          existingProvision2294: '1500000',
          waitingShortage1381: '0',
          periodCogs: '8000000',
          skus: [vnSku],
          itemsScanned: 1,
        }),
      );
      expect(() => zFinanceInventoryHealthOut.parse(out)).not.toThrow();
      expect(out.regime).toBe(regime);
      expect(out.gl.glSubledgerMismatch).toBe(false);
      expect(out.gl.subledger156Value).toBe('10000000');
      expect(out.provisionHint.accounts).toEqual({ expense: '632', provision: '2294' });
      expect(out.provisionHint.prerequisites.readyForProposal).toBe(true);
    }

    // Contract rejects unknown/unsupported provision account codes
    const invalidOut = {
      ...buildInventoryHealthWorkbench(makeInput('us_gaap', { gl156: '0' })),
      provisionHint: {
        ...buildInventoryHealthWorkbench(makeInput('us_gaap', { gl156: '0' })).provisionHint,
        accounts: { expense: '9999', provision: '1290' },
      },
    };
    expect(() => zFinanceInventoryHealthOut.parse(invalidOut)).toThrow();
  });
});
