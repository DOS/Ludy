// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for deterministic monthly/quarterly PIT withholding (TK 3335) estimates in cash-flow forecasting (#13683).
import { describe, expect, it } from 'vitest';
import { CASH_FORECAST_TAX_ESTIMATES_MAX, type CashForecastTaxEstimate } from '@ludy/kernel-contract';
import {
  buildCashForecast,
  derivePitWithholdingEstimate,
  lastEndedPitPeriod,
  pitWithholdingDueDate,
  type CashForecastInput,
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

describe('PIT withholding (TK 3335) period and statutory due date helpers (#13683)', () => {
  it('computes the last ended monthly and quarterly PIT periods across year boundaries', () => {
    expect(lastEndedPitPeriod('2026-10-10', 'month')).toBe('2026-09');
    expect(lastEndedPitPeriod('2026-01-15', 'month')).toBe('2025-12');
    expect(lastEndedPitPeriod('2026-10-10', 'quarter')).toBe('2026-Q3');
    expect(lastEndedPitPeriod('2026-01-15', 'quarter')).toBe('2025-Q4');
  });

  it('resolves statutory PIT withholding due dates from the tax calendar with weekend shifts', () => {
    expect(pitWithholdingDueDate('2026-09', 'month')).toBe('2026-10-20');
    // 2026-10-31 is Saturday -> shifted to Monday 2026-11-02.
    expect(pitWithholdingDueDate('2026-Q3', 'quarter')).toBe('2026-11-02');
    // Out-of-bounds years return null without throwing.
    expect(pitWithholdingDueDate('1999-12', 'month')).toBeNull();
    expect(pitWithholdingDueDate('2101-Q1', 'quarter')).toBeNull();
  });

  it('derives open TK 3335 payable only when positive, in horizon, not marked done, and without a 05/KK-TNCN receipt', () => {
    expect(
      derivePitWithholdingEstimate({
        today: TODAY,
        pitFilingPeriod: 'month',
        openBalance3335: '7500000.00',
        done: false,
        hasReceipt: false,
      }),
    ).toEqual({
      kind: 'pit_withholding',
      obligation: 'pit_withholding',
      period: '2026-09',
      dueDate: '2026-10-20',
      amount: '7500000',
      source: 'derived_tax',
    });

    expect(
      derivePitWithholdingEstimate({
        today: TODAY,
        pitFilingPeriod: 'quarter',
        openBalance3335: '12345678',
        done: false,
        hasReceipt: false,
      }),
    ).toEqual({
      kind: 'pit_withholding',
      obligation: 'pit_withholding',
      period: '2026-Q3',
      dueDate: '2026-11-02',
      amount: '12345678',
      source: 'derived_tax',
    });

    expect(derivePitWithholdingEstimate({ today: TODAY, pitFilingPeriod: null, openBalance3335: '5000000', done: false, hasReceipt: false })).toBeNull();
    expect(derivePitWithholdingEstimate({ today: TODAY, pitFilingPeriod: 'month', openBalance3335: '0', done: false, hasReceipt: false })).toBeNull();
    expect(derivePitWithholdingEstimate({ today: TODAY, pitFilingPeriod: 'month', openBalance3335: '-1000', done: false, hasReceipt: false })).toBeNull();
    expect(derivePitWithholdingEstimate({ today: TODAY, pitFilingPeriod: 'month', openBalance3335: '5000000', done: true, hasReceipt: false })).toBeNull();
    expect(derivePitWithholdingEstimate({ today: TODAY, pitFilingPeriod: 'month', openBalance3335: '5000000', done: false, hasReceipt: true })).toBeNull();
    // 2026-10-25 is after the 2026-10-20 monthly deadline -> outside [today, today+90].
    expect(derivePitWithholdingEstimate({ today: '2026-10-25', pitFilingPeriod: 'month', openBalance3335: '5000000', done: false, hasReceipt: false })).toBeNull();
  });
});

describe('buildCashForecast with PIT withholding alongside VAT/CIT/FCT (#13683)', () => {
  it('retains up to 7 derived tax rows (VAT + CIT + PIT + 4 FCT) and drops all when includeTaxEstimates is false', () => {
    const estimates: CashForecastTaxEstimate[] = [
      { kind: 'vat_payable', obligation: 'vat_return', period: '2026-09', dueDate: '2026-10-20', amount: '10000000', source: 'derived_tax' },
      { kind: 'pit_withholding', obligation: 'pit_withholding', period: '2026-09', dueDate: '2026-10-20', amount: '4000000', source: 'derived_tax' },
      { kind: 'cit_provisional', obligation: 'cit_provisional', period: '2026-Q3', dueDate: '2026-11-02', amount: '20000000', source: 'derived_tax' },
      { kind: 'fct_payable', obligation: 'fct_withholding', period: '2026-10-A', dueDate: '2026-10-22', amount: '1000000', source: 'derived_tax' },
      { kind: 'fct_payable', obligation: 'fct_withholding', period: '2026-10-B', dueDate: '2026-10-25', amount: '1000000', source: 'derived_tax' },
      { kind: 'fct_payable', obligation: 'fct_withholding', period: '2026-10-C', dueDate: '2026-10-28', amount: '1000000', source: 'derived_tax' },
      { kind: 'fct_payable', obligation: 'fct_withholding', period: '2026-10-D', dueDate: '2026-10-30', amount: '1000000', source: 'derived_tax' },
    ];
    expect(CASH_FORECAST_TAX_ESTIMATES_MAX).toBe(7);

    const included = buildCashForecast(baseInput({ taxEstimates: estimates, includeTaxEstimates: true }));
    expect(included.taxEstimates).toHaveLength(7);
    expect(included.taxEstimates.some((e) => e.kind === 'pit_withholding')).toBe(true);
    // 100M - (10M + 4M + 20M + 4M) = 62M
    expect(included.low).toEqual({ date: '2026-11-02', balance: '62000000' });

    const excluded = buildCashForecast(baseInput({ taxEstimates: estimates, includeTaxEstimates: false }));
    expect(excluded.taxEstimates).toEqual([]);
    expect(excluded.low).toEqual({ date: TODAY, balance: '100000000' });
  });
});
