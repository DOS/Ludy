// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 16-3 (#12439): Bad Debt Provision Global pack (US GAAP, UK GAAP, IFRS for SMEs)
// account parity (1110 allowance / 6200 expense vs VN 2293 / 642), duplicate-provision guard on 1110,
// decimal non-VND currency rounding (USD/EUR/GBP/SGD/KWD/BHD), and Vietnam TT133/TT99 + VND zero-regression.
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  type Transaction,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import {
  badDebtKey,
  zBadDebtProvision,
  type AccountingRegime,
  type ReceivableReview,
} from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import { badDebtProvision, provisionBalance } from '../src/bad-debt-provision.ts';
import {
  refuseSecondBadDebtProvision,
  standingBadDebtEntries,
} from '../src/bad-debt-provision-entry.ts';
import { accountFor } from '../src/domain/account-map.ts';
import {
  BAD_DEBT_RATE_RULE,
  INTERNATIONAL_BAD_DEBT_RATE_RULES,
  VN_BAD_DEBT_EXPENSE_ACCOUNT,
  VN_BAD_DEBT_PROVISION_ACCOUNT,
  badDebtAccountsFor,
  buildBadDebtProvision,
  ruleFor,
} from '../src/domain/bad-debt-provision.ts';

type Invoice = ReceivableReview['invoices'][number];

const ORG_ID = '00000000-0000-4000-8000-0000000000a1';
const ENTITY_ID = '00000000-0000-4000-8000-0000000000e1';
const INTERNATIONAL_REGIMES: readonly AccountingRegime[] = ['us_gaap', 'uk_gaap', 'ifrs_sme'];
const VN_REGIMES: readonly AccountingRegime[] = ['tt133', 'tt99'];

const inv = (n: string, amountDue: string, monthsOverdue: number, band: Invoice['band']): Invoice => ({
  documentId: `00000000-0000-0000-0000-${n.padStart(12, '0')}`,
  partyId: '00000000-0000-0000-0000-0000000000aa',
  partyName: 'Northwind LLC',
  series: 'INV',
  number: n,
  date: '2026-01-01',
  dueDate: '2026-01-31',
  amountDue,
  daysOverdue: monthsOverdue * 30,
  monthsOverdue,
  band,
});

interface FakeQueryOpts {
  regime: AccountingRegime;
  baseCurrency?: string;
  today?: string;
  provisionBalanceRow?: string | null;
  standingEntries?: Array<{ id: string; entry_date: string; reversed_on: string | null }>;
  pendingProposalId?: string | null;
  arBalances?: Array<{ party_id: string; balance: string }>;
}

function makeFakeContext(opts: FakeQueryOpts): {
  ctx: QueryContext;
  queries: Array<{ sql: string; parameters: readonly unknown[] }>;
} {
  const queries: Array<{ sql: string; parameters: readonly unknown[] }> = [];
  const baseCurrency = opts.baseCurrency ?? (opts.regime === 'tt133' || opts.regime === 'tt99' ? 'VND' : 'USD');
  const today = opts.today ?? '2026-12-31';

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      const text = compiled.sql;
      queries.push({ sql: text, parameters: compiled.parameters });
      const lower = text.toLowerCase();

      if (lower.includes('ludy_finance.effective_books')) {
        return { rows: [{ regime: opts.regime, chart_version: '2026.1' }] as R[] };
      }
      if (lower.includes('as today')) {
        return { rows: [{ today }] as R[] };
      }
      if (lower.includes('from "ludy_kernel"."legal_entity"') || lower.includes('from ludy_kernel.legal_entity')) {
        return { rows: [{ id: ENTITY_ID, is_default: true, kind: 'company' }] as R[] };
      }
      if (lower.includes('from "ludy_kernel"."tenant"')) {
        return { rows: [{ base_currency: baseCurrency }] as R[] };
      }
      if (lower.includes('pg_advisory_xact_lock')) {
        return { rows: [{ pg_advisory_xact_lock: '' }] as R[] };
      }
      if (lower.includes('sum(l.credit - l.debit) as balance')) {
        return { rows: [{ balance: opts.provisionBalanceRow ?? '0' }] as R[] };
      }
      if (lower.includes('sum(l.debit - l.credit) as "balance"') || lower.includes('sum(l.debit - l.credit) as balance')) {
        return { rows: (opts.arBalances ?? []) as R[] };
      }
      if (lower.includes('from "ludy_kernel"."proposal"')) {
        return {
          rows: (opts.pendingProposalId ? [{ id: opts.pendingProposalId }] : []) as R[],
        };
      }
      if (lower.includes('from "ludy_finance"."journal_line" as "l"')) {
        return { rows: (opts.standingEntries ?? []) as R[] };
      }
      return { rows: [] as R[] };
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
    }) as DatabaseConnection['streamQuery'],
  };

  const driver: Driver = {
    init: async () => undefined,
    acquireConnection: async () => conn,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  };

  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => driver,
    },
  });

  const ctx = {
    orgId: ORG_ID,
    actor: { type: 'user', userId: '00000000-0000-4000-8000-0000000000u1', aal: 'aal1' },
    trx: db as unknown as Transaction<Database>,
  } as unknown as QueryContext;

  return { ctx, queries };
}

describe('Bad Debt Provision Global COA account & rule resolution (#12439)', () => {
  it('maps US GAAP, UK GAAP, and IFRS for SMEs to 1110 allowance and 6200 expense via accountFor', () => {
    for (const regime of INTERNATIONAL_REGIMES) {
      expect(badDebtAccountsFor(regime)).toEqual({
        expense: accountFor(regime, 'admin_expense'),
        provision: accountFor(regime, 'allowance_doubtful_accounts'),
      });
      expect(badDebtAccountsFor(regime)).toEqual({
        expense: '6200',
        provision: '1110',
      });
    }
  });

  it('preserves Vietnam TT133 and TT99 642 expense and 2293 provision accounts without regression', () => {
    for (const regime of VN_REGIMES) {
      expect(badDebtAccountsFor(regime)).toEqual({
        expense: VN_BAD_DEBT_EXPENSE_ACCOUNT,
        provision: VN_BAD_DEBT_PROVISION_ACCOUNT,
      });
      expect(badDebtAccountsFor(regime)).toEqual({
        expense: '642',
        provision: '2293',
      });
    }
  });

  it('returns non-expiring international standard rules for Global regimes while preserving Circular 48 validity for VN', () => {
    expect(ruleFor('2027-06-30', 'us_gaap')).toEqual({
      ...INTERNATIONAL_BAD_DEBT_RATE_RULES.us_gaap,
      expired: false,
    });
    expect(ruleFor('2027-06-30', 'uk_gaap')).toEqual({
      ...INTERNATIONAL_BAD_DEBT_RATE_RULES.uk_gaap,
      expired: false,
    });
    expect(ruleFor('2027-06-30', 'ifrs_sme')).toEqual({
      ...INTERNATIONAL_BAD_DEBT_RATE_RULES.ifrs_sme,
      expired: false,
    });

    expect(ruleFor('2026-12-31', 'tt133')).toEqual({
      ...BAD_DEBT_RATE_RULE,
      expired: false,
    });
    expect(ruleFor('2027-01-01', 'tt133')).toEqual({
      ...BAD_DEBT_RATE_RULE,
      expired: true,
    });
    expect(ruleFor('2027-01-01', 'tt99')).toEqual({
      ...BAD_DEBT_RATE_RULE,
      expired: true,
    });
  });
});

describe('Bad Debt Provision decimal currency precision (#12439)', () => {
  it('computes exact 2-decimal top-up, release, and override differences for USD/EUR/GBP/SGD using decimal.js', () => {
    const invoices = [
      inv('101', '418.33', 9, 'months_6_to_12'), // 418.33 * 30% = 125.499 -> 125.5
      inv('102', '200.50', 14, 'years_1_to_2'), // 200.50 * 50% = 100.25
    ];

    const topUp = buildBadDebtProvision(invoices, [], '100.25', 'USD');
    expect(topUp.rows.map((r) => r.provision)).toEqual(['125.5', '100.25']);
    expect(topUp.required).toBe('225.75');
    expect(topUp.existing).toBe('100.25');
    expect(topUp.difference).toBe('125.5');
    expect(topUp.kind).toBe('top_up');

    const release = buildBadDebtProvision(invoices, [], '300.00', 'EUR');
    expect(release.difference).toBe('-74.25');
    expect(release.kind).toBe('release');

    const equal = buildBadDebtProvision(invoices, [], '225.75', 'GBP');
    expect(equal.difference).toBe('0');
    expect(equal.kind).toBe('none');

    const overridden = buildBadDebtProvision(
      [inv('103', '100.05', 3, 'under_6_months')],
      [{ documentId: inv('103', '100.05', 3, 'under_6_months').documentId, percent: '50' }],
      '0',
      'SGD',
    );
    // 100.05 * 50% = 50.025 -> 50.03 (ROUND_HALF_UP)
    expect(overridden.rows[0]?.provision).toBe('50.03');
    expect(overridden.difference).toBe('50.03');
  });

  it('supports 3-decimal currencies (KWD/BHD) and preserves whole-unit rounding for VND/JPY', () => {
    const kwd = buildBadDebtProvision([inv('201', '10.005', 6, 'months_6_to_12')], [], '1.002', 'KWD');
    // 10.005 * 30% = 3.0015 -> 3.002
    expect(kwd.rows[0]?.provision).toBe('3.002');
    expect(kwd.difference).toBe('2');
    expect(kwd.kind).toBe('top_up');

    const vnd = buildBadDebtProvision([inv('202', '333.33', 6, 'months_6_to_12')], [], '0', 'VND');
    expect(vnd.rows[0]?.provision).toBe('100');
    expect(vnd.required).toBe('100');
  });
});

describe('Bad Debt Provision ledger balance and duplicate-provision guard on 1110 vs 2293 (#12439)', () => {
  it('queries allowance balance on 1110 prefix for Global regimes and 2293 for Vietnam with org_id and legal_entity_id scope', async () => {
    const globalFake = makeFakeContext({ regime: 'us_gaap', provisionBalanceRow: '125.5000' });
    const globalBal = await provisionBalance(globalFake.ctx, ENTITY_ID, '2026-12-31', '1110');
    expect(globalBal).toBe('125.5');
    const globalSql = globalFake.queries.find((q) => q.sql.includes('sum(l.credit - l.debit)'));
    expect(globalSql?.sql).toContain("'1110'");
    expect(globalSql?.sql).toContain("'1111'");
    expect(globalSql?.sql).not.toContain("'2293'");
    expect(globalSql?.parameters).toContain(ORG_ID);
    expect(globalSql?.parameters).toContain(ENTITY_ID);

    const vnFake = makeFakeContext({ regime: 'tt133', provisionBalanceRow: '2000000.0000' });
    const vnBal = await provisionBalance(vnFake.ctx, ENTITY_ID, '2026-12-31', '2293');
    expect(vnBal).toBe('2000000');
    const vnSql = vnFake.queries.find((q) => q.sql.includes('sum(l.credit - l.debit)'));
    expect(vnSql?.sql).toContain("'2293'");
    expect(vnSql?.sql).toContain("'2294'");
    expect(vnSql?.sql).not.toContain("'1110'");
  });

  it('checks standing entries and refuses duplicate provisions on 1110 for all international regimes', async () => {
    for (const regime of INTERNATIONAL_REGIMES) {
      const fake = makeFakeContext({
        regime,
        standingEntries: [{ id: 'entry-1110', entry_date: '2026-12-31', reversed_on: null }],
      });
      const standing = await standingBadDebtEntries(fake.ctx, ENTITY_ID, '2026-12-31');
      expect(standing).toEqual([{ entryId: 'entry-1110', entryDate: '2026-12-31', reversedOn: null }]);
      const lineQuery = fake.queries.find((q) => q.sql.includes('"ludy_finance"."journal_line"'));
      expect(lineQuery?.sql).toContain("'1110'");
      expect(lineQuery?.sql).toContain("'1111'");
      expect(lineQuery?.sql).not.toContain("'2293'");

      const guardFake = makeFakeContext({
        regime,
        standingEntries: [{ id: 'entry-1110', entry_date: '2026-12-31', reversed_on: null }],
      });
      await expect(
        refuseSecondBadDebtProvision(guardFake.ctx, ENTITY_ID, `${badDebtKey('2026-12-31')} Allowance top-up`),
      ).rejects.toMatchObject({ code: 'BAD_DEBT_EXISTS', status: 409 });
      const guardLineQuery = guardFake.queries.find((q) => q.sql.includes('"ludy_finance"."journal_line"'));
      expect(guardLineQuery?.sql).toContain("'1110'");
      expect(guardLineQuery?.sql).not.toContain("'2293'");
    }
  });

  it('reads receivables from 1100 and allowance from 1110 in badDebtProvision for Global regimes, and 131 / 2293 for VN', async () => {
    const globalFake = makeFakeContext({ regime: 'us_gaap', baseCurrency: 'USD', provisionBalanceRow: '100.2500' });
    const globalResult = await badDebtProvision(globalFake.ctx, { legalEntityId: ENTITY_ID, asOf: '2026-12-31', overrides: [] });
    expect(globalResult.regime).toBe('us_gaap');
    expect(globalResult.bookCurrency).toBe('USD');
    expect(globalResult.accounts).toEqual({ expense: '6200', provision: '1110' });
    expect(globalResult.existing).toBe('100.25');
    const globalArSql = globalFake.queries.find((q) => q.sql.includes('sum(l.debit - l.credit)'));
    expect(globalArSql?.sql).toContain("'1100'");
    expect(globalArSql?.sql).not.toContain("'131'");
    const globalAllowSql = globalFake.queries.find((q) => q.sql.includes('sum(l.credit - l.debit)'));
    expect(globalAllowSql?.sql).toContain("'1110'");
    expect(globalAllowSql?.sql).not.toContain("'2293'");

    const vnFake = makeFakeContext({ regime: 'tt133', baseCurrency: 'VND', provisionBalanceRow: '500000' });
    const vnResult = await badDebtProvision(vnFake.ctx, { legalEntityId: ENTITY_ID, asOf: '2026-12-31', overrides: [] });
    expect(vnResult.regime).toBe('tt133');
    expect(vnResult.bookCurrency).toBe('VND');
    expect(vnResult.accounts).toEqual({ expense: '642', provision: '2293' });
    const vnArSql = vnFake.queries.find((q) => q.sql.includes('sum(l.debit - l.credit)'));
    expect(vnArSql?.sql).toContain("'131'");
    expect(vnArSql?.sql).not.toContain("'1100'");
    const vnAllowSql = vnFake.queries.find((q) => q.sql.includes('sum(l.credit - l.debit)'));
    expect(vnAllowSql?.sql).toContain("'2293'");
    expect(vnAllowSql?.sql).not.toContain("'1110'");
  });

  it('preserves 2293 duplicate-provision guard on Vietnam TT133/TT99 and ignores descriptions without a key', async () => {
    for (const regime of VN_REGIMES) {
      const fake = makeFakeContext({
        regime,
        standingEntries: [{ id: 'entry-2293', entry_date: '2026-12-31', reversed_on: null }],
      });
      await expect(
        refuseSecondBadDebtProvision(fake.ctx, ENTITY_ID, `${badDebtKey('2026-12-31')} Trích lập dự phòng`),
      ).rejects.toMatchObject({ code: 'BAD_DEBT_EXISTS', status: 409 });
      const lineQuery = fake.queries.find((q) => q.sql.includes('"ludy_finance"."journal_line"'));
      expect(lineQuery?.sql).toContain("'2293'");
      expect(lineQuery?.sql).not.toContain("'1110'");
    }

    const noKeyFake = makeFakeContext({ regime: 'us_gaap' });
    await expect(refuseSecondBadDebtProvision(noKeyFake.ctx, ENTITY_ID, 'Regular adjustment entry')).resolves.toBeUndefined();
    expect(noKeyFake.queries).toHaveLength(0);
  });
});

describe('zBadDebtProvision contract metadata (#12439)', () => {
  const basePayload = {
    asOf: '2026-12-31',
    legalEntityId: ENTITY_ID,
    rule: { source: 'US GAAP ASC 326 (CECL)', validFrom: '2020-01-01', validTo: '2099-12-31', expired: false },
    rows: [],
    required: '225.75',
    existing: '100.25',
    difference: '125.5',
    kind: 'top_up' as const,
    overrideCount: 0,
    undated: '0',
    truncated: false,
    provisional: true as const,
  };

  it('accepts full Global metadata (regime, bookCurrency, accounts) and remains backward-compatible without them', () => {
    const parsedGlobal = zBadDebtProvision.parse({
      ...basePayload,
      regime: 'us_gaap',
      bookCurrency: 'USD',
      accounts: { expense: '6200', provision: '1110' },
    });
    expect(parsedGlobal.regime).toBe('us_gaap');
    expect(parsedGlobal.bookCurrency).toBe('USD');
    expect(parsedGlobal.accounts).toEqual({ expense: '6200', provision: '1110' });

    const parsedLegacy = zBadDebtProvision.parse(basePayload);
    expect(parsedLegacy.regime).toBeUndefined();
    expect(parsedLegacy.bookCurrency).toBeUndefined();
    expect(parsedLegacy.accounts).toBeUndefined();
  });
});
