// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for deterministic monthly/quarterly PIT withholding (TK 3335) estimates in finance.cash_forecast (#13683):
// - Open TK 3335 credit balance appears on its statutory due date (monthly 20th / quarterly last day of next month shifted past weekends);
// - Uses tax_profile.pit_filing_period when set, otherwise falls back to vat_filing_period;
// - Clears once settled (Dr 3335) or marked done in tax_obligation_done;
// - Skips household entities and hides when includeTaxEstimates is false.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { CashForecast } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';
import { syncPeriodBalanceDelta } from './finance-period-delta-sync.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const AS_OF = '2026-10-10';
const PIT_DUE_MONTH = '2026-10-20';
// 2026-10-31 is Saturday -> shifted to Monday 2026-11-02.
const PIT_DUE_QUARTER = '2026-11-02';

suite('cash-flow forecast derived PIT withholding TK 3335 (#13683)', () => {
  const dbName = `ludy_test_cash_forecast_pit_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@forecast-pit.test`,
      name: null,
    });

  type Org = { orgId: string; owner: string; entity: string };

  async function setupOrg(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty TNCN ${randomUUID().slice(0, 6)}`);
    const entity = await admin(
      async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string,
    );
    return { orgId, owner, entity };
  }

  async function addHouseholdEntity(o: Org): Promise<string> {
    return admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Hộ kinh doanh TNCN', 'household', $2) RETURNING id",
            [o.orgId, o.owner],
          )
        ).rows[0]?.id as string,
    );
  }

  async function seedOpeningCash(o: Org, entity: string, date: string, amount: string): Promise<void> {
    const entryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'Số dư tiền đầu kỳ', 'finance.opening_balance', $2, $4)`,
        [o.orgId, entryId, date, entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '112', $3, 0, $4), ($1, $2, 2, '411', 0, $3, $4)`,
        [o.orgId, entryId, amount, entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, entryId);
      await c.query('COMMIT');
    });
  }

  async function seedReversal(o: Org, entity: string, date: string, reversesEntryId: string): Promise<void> {
    const entryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      const origLines = await c.query<{ line_no: number; account_code: string; debit: string; credit: string }>(
        `SELECT line_no, account_code, debit::text, credit::text
         FROM ludy_finance.journal_line
         WHERE org_id = $1 AND entry_id = $2
         ORDER BY line_no ASC`,
        [o.orgId, reversesEntryId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id)
         VALUES ($1, $2, $3, 'Đảo bút toán TNCN', 'finance.manual_journal', $2, $4, $5)`,
        [o.orgId, entryId, date, reversesEntryId, entity],
      );
      for (const line of origLines.rows) {
        // Mirror every original line exactly (swap debit/credit) to satisfy the DB reversal-mirror trigger.
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [o.orgId, entryId, line.line_no, line.account_code, line.credit, line.debit, entity],
        );
      }
      await syncPeriodBalanceDelta(c, o.orgId, entryId);
      await c.query('COMMIT');
    });
  }

  async function seedPitWithholding(o: Org, entity: string, date: string, amount: string): Promise<string> {
    const entryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'Khấu trừ thuế TNCN', 'finance.manual_journal', $2, $4)`,
        [o.orgId, entryId, date, entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '334', $3, 0, $4), ($1, $2, 2, '3335', 0, $3, $4)`,
        [o.orgId, entryId, amount, entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, entryId);
      await c.query('COMMIT');
    });
    return entryId;
  }

  async function seedPitPayment(o: Org, entity: string, date: string, amount: string): Promise<string> {
    const entryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'Nộp thuế TNCN', 'finance.manual_journal', $2, $4)`,
        [o.orgId, entryId, date, entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '3335', $3, 0, $4), ($1, $2, 2, '112', 0, $3, $4)`,
        [o.orgId, entryId, amount, entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, entryId);
      await c.query('COMMIT');
    });
    return entryId;
  }

  const forecast = (o: Org, input: Record<string, unknown> = {}) =>
    rt.query<CashForecast>('finance.cash_forecast', { asOf: AS_OF, ...input }, { actor: asUser(o.owner), orgId: o.orgId });
  const balanceOn = (f: CashForecast, date: string) => f.series.find((d) => d.date === date)?.balance;

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('derives monthly TK 3335 payable using vat_filing_period fallback, honors tax_profile quarterly override, and clears when settled or marked done', async () => {
    const o = await setupOrg();
    await rt.execute('kernel.org.set_vat_filing_period', { vatFilingPeriod: 'month' }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    await seedOpeningCash(o, o.entity, '2026-09-01', '50000000');
    await seedPitWithholding(o, o.entity, '2026-09-28', '6000000');
    // Current-period (October) withholding must NOT bleed into September's 2026-10-20 payment estimate.
    await seedPitWithholding(o, o.entity, '2026-10-08', '5000000');

    // Default fallback to monthly vat_filing_period -> due 2026-10-20, amount 6M (excludes October's 5M).
    const monthly = await forecast(o);
    expect(monthly.taxEstimates).toContainEqual({
      kind: 'pit_withholding',
      obligation: 'pit_withholding',
      period: '2026-09',
      dueDate: PIT_DUE_MONTH,
      amount: '6000000',
      source: 'derived_tax',
    });
    expect(balanceOn(monthly, PIT_DUE_MONTH)).toBe('44000000');

    // Explicit tax_profile pit_filing_period = 'quarter' overrides monthly fallback -> due 2026-11-02 (Q3 = 6M, excludes October's 5M).
    await rt.execute(
      'kernel.tax_profile.save',
      { obligations: ['pit_withholding'], pitFilingPeriod: 'quarter', fiscalYearEndMonth: 12 },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const quarterly = await forecast(o);
    expect(quarterly.taxEstimates).toContainEqual({
      kind: 'pit_withholding',
      obligation: 'pit_withholding',
      period: '2026-Q3',
      dueDate: PIT_DUE_QUARTER,
      amount: '6000000',
      source: 'derived_tax',
    });
    expect(balanceOn(quarterly, PIT_DUE_QUARTER)).toBe('44000000');

    // Hidden when includeTaxEstimates is false.
    const hidden = await forecast(o, { includeTaxEstimates: false });
    expect(hidden.taxEstimates).toEqual([]);
    expect(balanceOn(hidden, PIT_DUE_QUARTER)).toBe('50000000');

    // Marking pit_withholding done removes the estimate row.
    await rt.execute(
      'kernel.tax_obligation.done',
      { obligation: 'pit_withholding', period: '2026-Q3', legalEntityId: o.entity },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const afterDone = await forecast(o);
    expect(afterDone.taxEstimates.some((e) => e.kind === 'pit_withholding')).toBe(false);
    expect(balanceOn(afterDone, PIT_DUE_QUARTER)).toBe('50000000');

    // Paying down TK 3335 clears the open balance completely on another org/period.
    const o2 = await setupOrg();
    await rt.execute('kernel.org.set_vat_filing_period', { vatFilingPeriod: 'month' }, { actor: asUser(o2.owner), orgId: o2.orgId, idempotencyKey: randomUUID() });
    await seedOpeningCash(o2, o2.entity, '2026-09-01', '50000000');
    await seedPitWithholding(o2, o2.entity, '2026-09-28', '4000000');
    await seedPitPayment(o2, o2.entity, '2026-10-08', '4000000');
    const settled = await forecast(o2);
    expect(settled.taxEstimates.some((e) => e.kind === 'pit_withholding')).toBe(false);
  });

  it('handles reversals accurately: reversed post-period payment restores liability, prior-period accrual reversal reduces it, current-period accrual reversal leaves prior period unchanged', async () => {
    const o = await setupOrg();
    await rt.execute('kernel.org.set_vat_filing_period', { vatFilingPeriod: 'month' }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    await seedOpeningCash(o, o.entity, '2026-09-01', '80000000');

    const sepAccrualA = await seedPitWithholding(o, o.entity, '2026-09-20', '6000000');
    const sepAccrualB = await seedPitWithholding(o, o.entity, '2026-09-25', '2000000');
    const octAccrual = await seedPitWithholding(o, o.entity, '2026-10-05', '5000000');
    const octPayment = await seedPitPayment(o, o.entity, '2026-10-06', '4000000');

    // Reversal of October accrual (effective date in Oct) must NOT reduce September.
    await seedReversal(o, o.entity, '2026-10-07', octAccrual);
    // Reversal of October payment restores the 4M liability.
    await seedReversal(o, o.entity, '2026-10-08', octPayment);
    // Reversal of September 2M accrual posted in October (effective date in Sep) reduces September from 8M to 6M.
    await seedReversal(o, o.entity, '2026-10-09', sepAccrualB);
    expect(sepAccrualA).toBeTruthy();

    const res = await forecast(o);
    expect(res.taxEstimates).toContainEqual({
      kind: 'pit_withholding',
      obligation: 'pit_withholding',
      period: '2026-09',
      dueDate: PIT_DUE_MONTH,
      amount: '6000000',
      source: 'derived_tax',
    });
  });

  it('skips TK 3335 PIT withholding estimate on household entities', async () => {
    const o = await setupOrg();
    await rt.execute('kernel.org.set_vat_filing_period', { vatFilingPeriod: 'month' }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    const household = await addHouseholdEntity(o);
    await seedOpeningCash(o, household, '2026-09-01', '30000000');
    await seedPitWithholding(o, household, '2026-09-28', '2500000');

    const res = await forecast(o, { legalEntityId: household });
    expect(res.taxEstimates.some((e) => e.kind === 'pit_withholding')).toBe(false);
  });
});
