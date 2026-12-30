// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #13908: cash forecast and tax calendar hub degrade to truncated: true
// instead of failing with 422 when loadVatReport throws PERIOD_TOO_LARGE.
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';

const ORG = '0192a000-0000-7000-8000-0000000000aa';
const ENTITY = '0192a000-0000-7000-8000-0000000000bb';
const USER = '0192a000-0000-7000-8000-0000000000cc';
const TODAY = '2026-10-10';

const mockState = vi.hoisted(() => ({
  vatError: null as unknown,
  vatCalls: [] as string[],
}));

vi.mock('../src/vat.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/vat.ts')>();
  return {
    ...actual,
    loadVatReport: async (_ctx: unknown, period: string) => {
      mockState.vatCalls.push(period);
      if (mockState.vatError !== null) throw mockState.vatError;
      throw new Error(`unexpected loadVatReport call for ${period}`);
    },
  };
});

vi.mock('@ludy/kernel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ludy/kernel')>();
  return {
    ...actual,
    taxDuesOf: async () => [],
  };
});

vi.mock('../src/books.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/books.ts')>();
  return {
    ...actual,
    entityBooksRows: async () => [],
  };
});

vi.mock('../src/open-payables.ts', () => ({
  payableParties: async () => [],
  partylessPayables: async () => '0',
  purchaseDocuments: async () => [],
}));

vi.mock('../src/payment-reminders.ts', () => ({
  loadCustomers: async () => [],
}));

vi.mock('../src/statements.ts', () => ({
  balances: () => ({
    execute: async () => [{ account_code: '1121', debit: '50000000', credit: '0' }],
  }),
}));

vi.mock('../src/statements-regime.ts', () => ({
  effectiveBooksRegime: async () => ({ regime: 'tt133', chartVersion: '2026.1' }),
}));

const { isVatPeriodTooLarge } = await import('../src/vat.ts');
const { financeCashForecast } = await import('../src/cash-forecast.ts');
const { financeTaxCalendarHub } = await import('../src/tax-calendar-hub.ts');

const sampleFctRow = {
  id: '0192f0aa-2222-7222-8333-944445555001',
  period: '2026-10',
  status: 'posted',
  contract_mode: 'net',
  cit_amount_vnd: '5000000',
  vat_amount_vnd: '5000000',
  created_at: '2026-10-01T00:00:00.000Z',
  journal_entry_date: '2026-10-04',
  invoice_date: '2026-10-01',
  supplier_payment_date: '2026-10-05',
};

function rowsForQuery(compiledQuery: CompiledQuery): unknown[] {
  const q = compiledQuery.sql.replace(/"/g, '').toLowerCase();
  if (q.includes('pg_catalog.now()') && q.includes('as today')) {
    return [{ today: TODAY }];
  }
  if (q.includes('ctx_permission_entities')) {
    return [{ entities: ['*'] }];
  }
  if (q.includes('with entry_net as')) {
    return [{ accrued: '0', settled_after: '0' }];
  }
  if (q.includes('with payroll_entries as')) {
    return [];
  }
  if (q.includes('accrued_payable')) {
    return [{ ym: '2026-09', accrued_payable: '3000000' }];
  }
  if (q.includes('from ludy_finance.fct_assessment')) {
    return [sampleFctRow];
  }
  if (q.includes('from ludy_kernel.legal_entity')) {
    return [{ id: ENTITY, kind: 'company', is_default: true, created_at: '2026-01-01T00:00:00.000Z' }];
  }
  if (q.includes('from ludy_kernel.tenant')) {
    return [{ base_currency: 'VND', localization_pack: 'vn', country_code: 'VN', vat_filing_period: 'month' }];
  }
  if (q.includes('from ludy_kernel.tax_profile')) {
    return [
      {
        obligations: ['pit_withholding'],
        pit_filing_period: 'month',
        fiscal_year_end_month: 6,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ];
  }
  if (q.includes('from ludy_finance.journal_entry')) {
    return [{ id: 'je-1' }];
  }
  return [];
}

function makeCtx(): QueryContext {
  const baseDriver = new DummyDriver();
  const trx = new Kysely<never>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => ({
        init: () => baseDriver.init(),
        acquireConnection: async () => ({
          executeQuery: async <R>(compiledQuery: CompiledQuery) => ({
            rows: rowsForQuery(compiledQuery) as R[],
          }),
          streamQuery: async function* <R>(): AsyncIterableIterator<{ rows: R[] }> {
            yield { rows: [] };
          },
        }),
        beginTransaction: () => baseDriver.beginTransaction(),
        commitTransaction: () => baseDriver.commitTransaction(),
        rollbackTransaction: () => baseDriver.rollbackTransaction(),
        releaseConnection: () => baseDriver.releaseConnection(),
        destroy: () => baseDriver.destroy(),
      }),
    },
  });
  return {
    orgId: ORG,
    trx,
    actor: { type: 'user', userId: USER, aal: 'aal2', mfaAt: 1 },
    role: 'owner',
  } as unknown as QueryContext;
}

describe('isVatPeriodTooLarge (#13908)', () => {
  beforeEach(() => {
    mockState.vatError = null;
    mockState.vatCalls = [];
  });

  it('matches only DomainError with code PERIOD_TOO_LARGE', () => {
    expect(isVatPeriodTooLarge(new DomainError('PERIOD_TOO_LARGE', 422, 'too large'))).toBe(true);
    expect(isVatPeriodTooLarge(new DomainError('VAT_PERIOD_LIMIT', 422, 'wrong code'))).toBe(false);
    expect(isVatPeriodTooLarge(new DomainError('FORBIDDEN', 403, 'forbidden'))).toBe(false);
    expect(isVatPeriodTooLarge(new Error('PERIOD_TOO_LARGE'))).toBe(false);
    expect(isVatPeriodTooLarge(null)).toBe(false);
  });

  it('returns other cash forecast rows with truncated: true when loadVatReport throws PERIOD_TOO_LARGE', async () => {
    mockState.vatError = new DomainError('PERIOD_TOO_LARGE', 422, 'too large');

    const result = await financeCashForecast(makeCtx(), { legalEntityId: ENTITY, asOf: TODAY });

    expect(mockState.vatCalls).toEqual(['2026-09']);
    expect(result.truncated).toBe(true);
    expect(result.openingCash).toBe('50000000');
    expect(result.taxEstimates).toEqual([
      {
        kind: 'fct_payable',
        obligation: 'fct_withholding',
        period: '2026-10',
        dueDate: '2026-10-15',
        amount: '10000000',
        source: 'derived_tax',
      },
    ]);
    expect(result.taxMarkers).toEqual([
      {
        obligation: 'fct_withholding',
        period: '2026-10',
        dueDate: '2026-10-15',
      },
    ]);
  });

  it('returns other tax calendar hub rows with truncated: true when loadVatReport throws PERIOD_TOO_LARGE', async () => {
    mockState.vatError = new DomainError('PERIOD_TOO_LARGE', 422, 'too large');

    const result = await financeTaxCalendarHub(makeCtx(), { legalEntityId: ENTITY, horizon: '90d' });

    expect(mockState.vatCalls.length).toBeGreaterThan(0);
    expect(mockState.vatCalls).toContain('2026-09');
    expect(result.truncated).toBe(true);
    expect(result.items.find((i) => i.obligation === 'vat_return' && i.period === '2026-09')).toMatchObject({
      estimatedAmountVnd: null,
    });
    expect(result.items.find((i) => i.obligation === 'pit_withholding' && i.period === '2026-09')).toMatchObject({
      estimatedAmountVnd: '3000000',
    });
    expect(result.items.find((i) => i.obligation === 'fct_withholding' && i.period === '2026-10')).toMatchObject({
      dueDate: '2026-10-15',
      estimatedAmountVnd: '10000000',
    });
  });

  it('still rethrows non-PERIOD_TOO_LARGE errors from loadVatReport', async () => {
    mockState.vatError = new Error('connection reset');

    await expect(financeCashForecast(makeCtx(), { legalEntityId: ENTITY, asOf: TODAY })).rejects.toThrow('connection reset');
    await expect(financeTaxCalendarHub(makeCtx(), { legalEntityId: ENTITY, horizon: '90d' })).rejects.toThrow('connection reset');
  });
});
