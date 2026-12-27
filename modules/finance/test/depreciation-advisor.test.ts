// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 28-2 (#13048): deterministic monthly prepaid expense (242/1300) and fixed asset
// depreciation (214/1510) schedule advisor, anomaly pre-flight, exact decimal.js NBV roll-forwards,
// and formula-safe workpaper CSV export.
import { describe, expect, it } from 'vitest';
import {
  buildDepreciationPreflight,
  buildDepreciationWorkpaperCsv,
  escapeWorkpaperCsvCell,
  neutralizeWorkpaperCsvText,
  type DepreciationPreflightAssetInput,
} from '../src/domain/depreciation.ts';

function makeAsset(overrides: Partial<DepreciationPreflightAssetInput> = {}): DepreciationPreflightAssetInput {
  return {
    id: '0190a000-0000-7000-8000-000000000001',
    kind: 'fixed_asset',
    name: 'Industrial Printer',
    cost: '36000000',
    assetAccount: '2111',
    accumulatedAccount: '2141',
    expenseAccount: '6422',
    startMonth: '2026-01-01',
    months: 36,
    endedMonth: null,
    broughtForwardAmount: '0',
    broughtForwardMonths: 0,
    livePostedMonths: [],
    ...overrides,
  };
}

describe('monthly depreciation and prepaid schedule advisor (#13048)', () => {
  it('computes exact decimal.js NBV roll-forward across fixed assets (214) and prepaid costs (242)', () => {
    const summary = buildDepreciationPreflight({
      month: '2026-03',
      currency: 'VND',
      assets: [
        makeAsset({
          id: '0190a000-0000-7000-8000-000000000001',
          kind: 'fixed_asset',
          name: 'CNC Machine',
          cost: '10000000',
          months: 3,
          startMonth: '2026-01-01',
          livePostedMonths: [
            { month: '2026-01-01', amount: '3333333' },
            { month: '2026-02-01', amount: '3333333' },
          ],
        }),
        makeAsset({
          id: '0190a000-0000-7000-8000-000000000002',
          kind: 'prepaid_cost',
          name: 'Annual Office Insurance',
          cost: '12000000',
          assetAccount: '242',
          accumulatedAccount: null,
          expenseAccount: '6422',
          months: 12,
          startMonth: '2026-01-01',
          livePostedMonths: [
            { month: '2026-01-01', amount: '1000000' },
            { month: '2026-02-01', amount: '1000000' },
          ],
        }),
      ],
    });

    expect(summary.month).toBe('2026-03');
    expect(summary.dueCount).toBe(2);
    expect(summary.canPrepareProposal).toBe(true);
    expect(summary.anomalies).toEqual([]);

    // Last month of CNC Machine takes the 1-dong remainder (3,333,334), closing NBV is exactly 0.
    expect(summary.fixedAssets.dueMonthlyCharge).toBe('3333334');
    expect(summary.fixedAssets.openingAccumulated).toBe('6666666');
    expect(summary.fixedAssets.openingNbv).toBe('3333334');
    expect(summary.fixedAssets.closingAccumulated).toBe('10000000');
    expect(summary.fixedAssets.closingNbv).toBe('0');

    // Prepaid expense 242 takes exact 1,000,000 for month 3.
    expect(summary.prepaidCosts.dueMonthlyCharge).toBe('1000000');
    expect(summary.prepaidCosts.openingNbv).toBe('10000000');
    expect(summary.prepaidCosts.closingNbv).toBe('9000000');

    // Combined totals reconcile exactly.
    expect(summary.totalCost).toBe('22000000');
    expect(summary.openingAccumulated).toBe('8666666');
    expect(summary.openingNbv).toBe('13333334');
    expect(summary.dueMonthlyCharge).toBe('4333334');
    expect(summary.closingAccumulated).toBe('13000000');
    expect(summary.closingNbv).toBe('9000000');
  });

  it('supports Global 2-decimal book currencies (USD) with exact decimal.js remainder handling', () => {
    const summary = buildDepreciationPreflight({
      month: '2026-03',
      currency: 'USD',
      assets: [
        makeAsset({
          id: '0190a000-0000-7000-8000-000000000010',
          kind: 'fixed_asset',
          name: 'US Server Rack',
          cost: '100',
          assetAccount: '1500',
          accumulatedAccount: '1510',
          expenseAccount: '6200',
          startMonth: '2026-01-01',
          months: 3,
          livePostedMonths: [
            { month: '2026-01-01', amount: '33.33' },
            { month: '2026-02-01', amount: '33.33' },
          ],
        }),
      ],
    });

    expect(summary.currency).toBe('USD');
    expect(summary.dueMonthlyCharge).toBe('33.34');
    expect(summary.openingNbv).toBe('33.34');
    expect(summary.closingNbv).toBe('0');
  });

  it('flags all four pre-flight anomalies accurately', () => {
    const summary = buildDepreciationPreflight({
      month: '2026-04',
      currency: 'VND',
      assets: [
        // 1. Missing useful life (blocking)
        makeAsset({
          id: '0190a000-0000-7000-8000-000000000021',
          name: 'Corrupt Life Asset',
          months: 0,
        }),
        // 2. Already fully amortized (info)
        makeAsset({
          id: '0190a000-0000-7000-8000-000000000022',
          kind: 'prepaid_cost',
          name: 'Finished Software License',
          assetAccount: '242',
          accumulatedAccount: null,
          cost: '3000000',
          startMonth: '2026-01-01',
          months: 3,
          livePostedMonths: [
            { month: '2026-01-01', amount: '1000000' },
            { month: '2026-02-01', amount: '1000000' },
            { month: '2026-03-01', amount: '1000000' },
          ],
        }),
        // 3. Unposted prior-month gap (warning: 2026-02 and 2026-03 missing)
        makeAsset({
          id: '0190a000-0000-7000-8000-000000000023',
          name: 'Delivery Van',
          cost: '60000000',
          startMonth: '2026-01-01',
          months: 60,
          livePostedMonths: [{ month: '2026-01-01', amount: '1000000' }],
        }),
        // 4. Mid-month disposal proration (warning: ended in target month 2026-04)
        makeAsset({
          id: '0190a000-0000-7000-8000-000000000024',
          name: 'Disposed Laptop',
          cost: '24000000',
          startMonth: '2026-01-01',
          months: 24,
          endedMonth: '2026-04-01',
          livePostedMonths: [
            { month: '2026-01-01', amount: '1000000' },
            { month: '2026-02-01', amount: '1000000' },
            { month: '2026-03-01', amount: '1000000' },
          ],
        }),
      ],
    });

    // Blocking anomaly prevents proposal preparation even though other assets are due.
    expect(summary.canPrepareProposal).toBe(false);
    expect(summary.dueCount).toBe(2);
    expect(summary.fullyAmortizedCount).toBe(1);

    const byCode = new Map(summary.anomalies.map((a) => [a.code, a]));
    expect(byCode.get('missing_useful_life')?.severity).toBe('blocking');
    expect(byCode.get('already_fully_amortized')?.severity).toBe('info');
    expect(byCode.get('unposted_prior_month_gap')).toMatchObject({
      severity: 'warning',
      assetName: 'Delivery Van',
      missingMonths: ['2026-02', '2026-03'],
    });
    expect(byCode.get('mid_month_disposal_proration')).toMatchObject({
      severity: 'warning',
      assetName: 'Disposed Laptop',
    });
  });

  it('respects brought-forward months so pre-book months are not flagged as unposted gaps', () => {
    const summary = buildDepreciationPreflight({
      month: '2026-02',
      currency: 'VND',
      assets: [
        makeAsset({
          id: '0190a000-0000-7000-8000-000000000031',
          name: 'Carried Over Lathe',
          cost: '120000000',
          startMonth: '2024-01-01',
          months: 60,
          broughtForwardAmount: '48000000',
          broughtForwardMonths: 24,
          livePostedMonths: [{ month: '2026-01-01', amount: '2000000' }],
        }),
      ],
    });

    expect(summary.anomalies).toEqual([]);
    expect(summary.openingAccumulated).toBe('50000000');
    expect(summary.openingNbv).toBe('70000000');
    expect(summary.dueMonthlyCharge).toBe('2000000');
    expect(summary.closingNbv).toBe('68000000');
    expect(summary.canPrepareProposal).toBe(true);
  });

  it('marks ended assets with reversed target month as held_back and tracks already-posted assets', () => {
    const summary = buildDepreciationPreflight({
      month: '2026-02',
      currency: 'VND',
      assets: [
        makeAsset({
          id: '0190a000-0000-7000-8000-000000000041',
          name: 'Reversed Ended Asset',
          cost: '12000000',
          startMonth: '2026-01-01',
          months: 12,
          endedMonth: '2026-02-01',
          livePostedMonths: [{ month: '2026-01-01', amount: '1000000' }],
          targetMonthReversed: true,
        }),
        makeAsset({
          id: '0190a000-0000-7000-8000-000000000042',
          name: 'Already Posted Asset',
          cost: '12000000',
          startMonth: '2026-01-01',
          months: 12,
          livePostedMonths: [
            { month: '2026-01-01', amount: '1000000' },
            { month: '2026-02-01', amount: '1000000' },
          ],
        }),
      ],
    });

    expect(summary.dueCount).toBe(0);
    expect(summary.heldBackCount).toBe(1);
    expect(summary.postedCount).toBe(1);
    expect(summary.postedThisMonthTotal).toBe('1000000');
    expect(summary.canPrepareProposal).toBe(false);
  });

  it('exports formula-safe UTF-8 BOM CRLF workpaper CSV neutralizing =, +, -, @, tab, CR, and invisible prefixes', () => {
    expect(neutralizeWorkpaperCsvText('=HYPERLINK("http://evil")')).toBe('\'=HYPERLINK("http://evil")');
    expect(neutralizeWorkpaperCsvText('+1+2')).toBe("'+1+2");
    expect(neutralizeWorkpaperCsvText('-CMD()')).toBe("'-CMD()");
    expect(neutralizeWorkpaperCsvText('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)");
    expect(neutralizeWorkpaperCsvText('\t=1+1')).toBe("'\t=1+1");
    expect(neutralizeWorkpaperCsvText('\r=1+1')).toBe("'\r=1+1");
    expect(neutralizeWorkpaperCsvText('\u200B=1+1')).toBe("'\u200B=1+1");
    expect(escapeWorkpaperCsvCell('=1+1, "quoted"')).toBe('"\'=1+1, ""quoted"""');

    const summary = buildDepreciationPreflight({
      month: '2026-02',
      currency: 'VND',
      assets: [
        makeAsset({
          id: '0190a000-0000-7000-8000-000000000051',
          name: '=CMD|\' /C calc\'!A0',
          cost: '12000000',
          startMonth: '2026-01-01',
          months: 12,
          livePostedMonths: [{ month: '2026-01-01', amount: '1000000' }],
        }),
      ],
    });

    const csv = buildDepreciationWorkpaperCsv(summary);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const rows = csv.slice(1).trimEnd().split('\r\n');
    expect(rows).toHaveLength(3);
    expect(rows[1]).toContain("'=CMD|' /C calc'!A0");
    expect(rows[1]).toContain(',12000000,1000000,11000000,1000000,0,2000000,10000000,VND,');
    expect(rows[2]).toContain('2026-02,TOTAL,,,,,,,,,12000000,1000000,11000000,1000000,0,2000000,10000000,VND,');
  });

  it('excludes derecognized disposed assets (endedMonth < targetMonth) and future-start assets from active NBV totals and CSV', () => {
    const summary = buildDepreciationPreflight({
      month: '2026-03',
      currency: 'VND',
      assets: [
        // Active asset in service
        makeAsset({
          id: '0190a000-0000-7000-8000-000000000061',
          name: 'Active Printer',
          cost: '12000000',
          startMonth: '2026-01-01',
          months: 12,
          livePostedMonths: [
            { month: '2026-01-01', amount: '1000000' },
            { month: '2026-02-01', amount: '1000000' },
          ],
        }),
        // Disposed in 2026-02 with executed disposal voucher -> derecognized on GL, excluded in 2026-03
        makeAsset({
          id: '0190a000-0000-7000-8000-000000000062',
          name: 'Disposed Truck',
          cost: '12000000',
          startMonth: '2026-01-01',
          months: 12,
          endedMonth: '2026-02-01',
          disposalExecuted: true,
          livePostedMonths: [
            { month: '2026-01-01', amount: '1000000' },
            { month: '2026-02-01', amount: '1000000' },
          ],
        }),
        // Future-start asset (starts 2026-05) -> not in service in 2026-03
        makeAsset({
          id: '0190a000-0000-7000-8000-000000000063',
          name: 'Future Server',
          cost: '50000000',
          startMonth: '2026-05-01',
          months: 36,
          livePostedMonths: [],
        }),
      ],
    });

    expect(summary.items).toHaveLength(1);
    expect(summary.items[0]?.name).toBe('Active Printer');
    expect(summary.totalCost).toBe('12000000');
    expect(summary.openingNbv).toBe('10000000');
    expect(summary.dueMonthlyCharge).toBe('1000000');
    expect(summary.closingNbv).toBe('9000000');

    const csv = buildDepreciationWorkpaperCsv(summary);
    expect(csv).not.toContain('Disposed Truck');
    expect(csv).not.toContain('Future Server');
    expect(csv).toContain('2026-03,TOTAL,,,,,,,,,12000000,2000000,10000000,1000000,0,3000000,9000000,VND,');
  });

  it('keeps past-useful-life assets with positive opening NBV as not_due with unposted_prior_month_gap instead of fully_amortized', () => {
    const summary = buildDepreciationPreflight({
      month: '2026-04',
      currency: 'VND',
      assets: [
        makeAsset({
          id: '0190a000-0000-7000-8000-000000000071',
          kind: 'prepaid_cost',
          name: 'Unposted Q1 Subscription',
          assetAccount: '242',
          accumulatedAccount: null,
          cost: '3000000',
          startMonth: '2026-01-01',
          months: 3,
          livePostedMonths: [],
        }),
      ],
    });

    expect(summary.fullyAmortizedCount).toBe(0);
    expect(summary.items[0]?.status).toBe('not_due');
    expect(summary.items[0]?.openingNbv).toBe('3000000');
    expect(summary.items[0]?.anomalyCodes).toEqual(['unposted_prior_month_gap']);
    expect(summary.anomalies).toEqual([
      expect.objectContaining({
        code: 'unposted_prior_month_gap',
        missingMonths: ['2026-01', '2026-02', '2026-03'],
      }),
    ]);
  });
});
