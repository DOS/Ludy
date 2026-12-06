// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for derived VAT payable and provisional CIT estimates in the 30/60/90-day cash forecast (#6773).
import { describe, expect, it } from 'vitest';
import type { CashForecastTaxEstimate } from '@ludy/kernel-contract';
import {
  buildCashForecast,
  citProvisionalDueDate,
  lastEndedQuarter,
  lastEndedVatPeriod,
  vatDueDate,
  type CashForecastInput,
  type EnteredForecastItem,
} from '../src/domain/cash-forecast.ts';

const TODAY = '2026-10-10';
const ENTITY = '0192f0aa-1111-7222-8333-944445555777';

function baseInput(over: Partial<CashForecastInput> = {}): CashForecastInput {
  return {
    legalEntityId: ENTITY,
    today: TODAY,
    openingCash: '100000000',
    empty: false,
    receivables: [],
    unlinkedReceivables: '0',
    payables: [],
    unlinkedPayables: '0',
    approvedPayments: [],
    taxMarkers: [],
    taxEstimates: [],
    includeTaxEstimates: true,
    entered: [],
    truncated: false,
    ...over,
  };
}

describe('derived tax period and due date helpers (#6773)', () => {
  it('computes the last ended monthly and quarterly VAT periods across year boundaries', () => {
    expect(lastEndedVatPeriod('2026-10-10', 'month')).toBe('2026-09');
    expect(lastEndedVatPeriod('2026-01-15', 'month')).toBe('2025-12');
    expect(lastEndedVatPeriod('2026-10-10', 'quarter')).toBe('2026-Q3');
    expect(lastEndedVatPeriod('2026-01-15', 'quarter')).toBe('2025-Q4');
    expect(lastEndedQuarter('2026-04-05')).toBe('2026-Q1');
  });

  it('resolves statutory VAT and provisional CIT due dates from the tax calendar with weekend shifts', () => {
    expect(vatDueDate('2026-09', 'month')).toBe('2026-10-20');
    // 2026-10-31 is Saturday -> shifted to Monday 2026-11-02.
    expect(vatDueDate('2026-Q3', 'quarter')).toBe('2026-11-02');
    expect(citProvisionalDueDate('2026-Q3')).toBe('2026-11-02');
    // Out of valid calendar bounds returns null rather than throwing.
    expect(vatDueDate('1999-12', 'month')).toBeNull();
    expect(citProvisionalDueDate('1999-Q4')).toBeNull();
  });
});

describe('buildCashForecast with derived tax estimates (#6773)', () => {
  const vatRow: CashForecastTaxEstimate = {
    kind: 'vat_payable',
    obligation: 'vat_return',
    period: '2026-09',
    dueDate: '2026-10-20',
    amount: '10000000',
    source: 'derived_tax',
  };
  const citRow: CashForecastTaxEstimate = {
    kind: 'cit_provisional',
    obligation: 'cit_provisional',
    period: '2026-Q3',
    dueDate: '2026-11-02',
    amount: '20000000',
    source: 'derived_tax',
  };
  const rent: EnteredForecastItem = {
    category: 'rent',
    direction: 'out',
    amount: '5000000',
    firstDate: '2026-10-15',
    recurrence: 'once',
    endDate: null,
  };

  it('includes VAT payable and provisional CIT on their statutory due dates when enabled', () => {
    const f = buildCashForecast(baseInput({ taxEstimates: [citRow, vatRow], entered: [rent], includeTaxEstimates: true }));
    expect(f.includeTaxEstimates).toBe(true);
    // Ordered by due date: VAT on 2026-10-20, then CIT on 2026-11-02.
    expect(f.taxEstimates).toEqual([vatRow, citRow]);
    const bal = (date: string) => f.series.find((d) => d.date === date)?.balance;
    expect(bal('2026-10-14')).toBe('100000000');
    expect(bal('2026-10-15')).toBe('95000000');
    expect(bal('2026-10-19')).toBe('95000000');
    expect(bal('2026-10-20')).toBe('85000000');
    expect(bal('2026-11-01')).toBe('85000000');
    expect(bal('2026-11-02')).toBe('65000000');
    expect(f.low).toEqual({ date: '2026-11-02', balance: '65000000' });
    expect(f.checkpoints[0]).toMatchObject({ days: 30, balance: '65000000', payments: '35000000' });
    expect(f.topItems).toEqual([
      { kind: 'derived_tax', date: '2026-11-02', amount: '20000000', estimated: true },
      { kind: 'derived_tax', date: '2026-10-20', amount: '10000000', estimated: true },
      { kind: 'entered_out', date: '2026-10-15', amount: '5000000' },
    ]);
  });

  it('excludes both derived tax rows when includeTaxEstimates is false without affecting manual items', () => {
    const f = buildCashForecast(baseInput({ taxEstimates: [vatRow, citRow], entered: [rent], includeTaxEstimates: false }));
    expect(f.includeTaxEstimates).toBe(false);
    expect(f.taxEstimates).toEqual([]);
    const bal = (date: string) => f.series.find((d) => d.date === date)?.balance;
    expect(bal('2026-10-15')).toBe('95000000');
    expect(bal('2026-10-20')).toBe('95000000');
    expect(bal('2026-11-02')).toBe('95000000');
    expect(f.low).toEqual({ date: '2026-10-15', balance: '95000000' });
    expect(f.checkpoints[0]).toMatchObject({ days: 30, balance: '95000000', payments: '5000000' });
    expect(f.topItems).toEqual([{ kind: 'entered_out', date: '2026-10-15', amount: '5000000' }]);
  });

  it('ignores non-positive amounts and due dates outside the 90-day forecast horizon', () => {
    const f = buildCashForecast(
      baseInput({
        taxEstimates: [
          { ...vatRow, amount: '0' },
          { ...citRow, dueDate: '2026-10-09' },
        ],
      }),
    );
    expect(f.taxEstimates).toEqual([]);
    expect(f.low).toEqual({ date: TODAY, balance: '100000000' });
  });
});
