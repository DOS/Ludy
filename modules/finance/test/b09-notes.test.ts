// SPDX-License-Identifier: AGPL-3.0-only
// DRAFT TT133 B09-DNN Notes worksheet unit tests (issue #967).
import { describe, expect, it } from 'vitest';
import { buildB09Notes, type B09PartyInfo, type B09RawRow } from '../src/domain/b09-notes.ts';

describe('buildB09Notes (TT133 B09-DNN draft)', () => {
  it('summarizes cash, party receivables/payables, inventories, fixed assets, and equity from opening and activity rows', () => {
    const parties = new Map<string, B09PartyInfo>([
      ['c1', { name: 'Cong ty Khach A', taxCode: '0101234564' }],
      ['c2', { name: 'Cong ty Ung truoc B', taxCode: '0301234567' }],
      ['v1', { name: 'Nha cung cap X', taxCode: '0311111112' }],
    ]);

    const opening: B09RawRow[] = [
      { accountCode: '1111', partyId: null, debit: '10000000', credit: '0' },
      { accountCode: '1121', partyId: null, debit: '90000000', credit: '0' },
      { accountCode: '131', partyId: 'c1', debit: '20000000', credit: '0' },
      { accountCode: '1561', partyId: null, debit: '30000000', credit: '0' },
      { accountCode: '2111', partyId: null, debit: '120000000', credit: '0' },
      { accountCode: '2141', partyId: null, debit: '0', credit: '20000000' },
      { accountCode: '331', partyId: 'v1', debit: '0', credit: '15000000' },
      { accountCode: '4111', partyId: null, debit: '0', credit: '200000000' },
      { accountCode: '4211', partyId: null, debit: '0', credit: '35000000' },
    ];

    const movements: B09RawRow[] = [
      { accountCode: '1121', partyId: null, debit: '50000000', credit: '10000000' },
      { accountCode: '131', partyId: 'c1', debit: '30000000', credit: '20000000' },
      { accountCode: '131', partyId: 'c2', debit: '0', credit: '5000000' },
      { accountCode: '1561', partyId: null, debit: '40000000', credit: '25000000' },
      { accountCode: '2141', partyId: null, debit: '0', credit: '12000000' },
      { accountCode: '331', partyId: 'v1', debit: '20000000', credit: '0' },
      { accountCode: '4212', partyId: null, debit: '0', credit: '18000000' },
    ];

    const b09 = buildB09Notes({ opening, movements, parties });

    expect(b09.cash.total).toEqual({
      opening: '100000000',
      increase: '50000000',
      decrease: '10000000',
      closing: '140000000',
    });

    expect(b09.receivables.rows).toEqual([
      {
        partyId: 'c1',
        partyName: 'Cong ty Khach A',
        partyTaxCode: '0101234564',
        openingDebit: '20000000',
        openingCredit: '0',
        debit: '30000000',
        credit: '20000000',
        closingDebit: '30000000',
        closingCredit: '0',
      },
      {
        partyId: 'c2',
        partyName: 'Cong ty Ung truoc B',
        partyTaxCode: '0301234567',
        openingDebit: '0',
        openingCredit: '0',
        debit: '0',
        credit: '5000000',
        closingDebit: '0',
        closingCredit: '5000000',
      },
    ]);
    expect(b09.receivables.total.closingDebit).toBe('30000000');
    expect(b09.receivables.total.closingCredit).toBe('5000000');

    expect(b09.inventories.rows.find((r) => r.accountCode === '156')).toMatchObject({
      opening: '30000000',
      increase: '40000000',
      decrease: '25000000',
      closing: '45000000',
    });

    expect(b09.fixedAssets.cost.closing).toBe('120000000');
    expect(b09.fixedAssets.accumulatedDepreciation).toMatchObject({
      opening: '20000000',
      increase: '12000000',
      decrease: '0',
      closing: '32000000',
    });
    expect(b09.fixedAssets.netBookValue).toEqual({ opening: '100000000', closing: '88000000' });

    // Vendor v1 was owed 15M, paid 20M -> 5M advance (closingDebit = 5M, closingCredit = 0)
    expect(b09.payables.total).toMatchObject({
      openingCredit: '15000000',
      closingDebit: '5000000',
      closingCredit: '0',
    });

    expect(b09.equity.total).toEqual({
      opening: '235000000',
      increase: '18000000',
      decrease: '0',
      closing: '253000000',
    });
  });

  it('includes direct 214 depreciation (excluding 2147) and avoids double-counting 911 closing transfers in equity', () => {
    const b09 = buildB09Notes({
      opening: [{ accountCode: '4111', partyId: null, debit: '0', credit: '50000000' }],
      movements: [
        { accountCode: '211', partyId: null, debit: '30000000', credit: '0' },
        { accountCode: '214', partyId: null, debit: '0', credit: '3000000' },
        { accountCode: '2147', partyId: null, debit: '0', credit: '1000000' },
        // Revenue 100M closed via 911 to 4212
        { accountCode: '5111', partyId: null, debit: '100000000', credit: '100000000' },
        { accountCode: '911', partyId: null, debit: '100000000', credit: '100000000' },
        { accountCode: '4212', partyId: null, debit: '0', credit: '100000000' },
      ],
      parties: new Map(),
    });

    expect(b09.fixedAssets.accumulatedDepreciation.closing).toBe('3000000');
    expect(b09.fixedAssets.netBookValue.closing).toBe('27000000');
    expect(b09.equity.rows.find((r) => r.accountCode === '5-9')).toBeUndefined();
    expect(b09.equity.total).toEqual({
      opening: '50000000',
      increase: '100000000',
      decrease: '0',
      closing: '150000000',
    });
  });
});
