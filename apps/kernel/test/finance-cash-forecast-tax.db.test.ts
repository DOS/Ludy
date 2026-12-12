// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for derived VAT payable and provisional CIT estimates in finance.cash_forecast (#6773):
// - VAT payable of the last ended period appears on its statutory due date and disappears once marked done/paid;
// - Provisional CIT of the last ended quarter appears for an enterprise entity and is skipped for a household entity;
// - includeTaxEstimates: false hides both derived tax rows without affecting the owner's manual items.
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

// Fixed as-of date in Q4 2026:
// - Last ended monthly VAT period: 2026-09 (due 2026-10-20)
// - Last ended quarterly VAT period & provisional CIT quarter: 2026-Q3 (2026-10-31 is Saturday -> due 2026-11-02)
const AS_OF = '2026-10-10';
const VAT_DUE_MONTH = '2026-10-20';
const CIT_DUE_Q3 = '2026-11-02';

suite('cash-flow forecast derived VAT payable and provisional CIT (#6773)', () => {
  const dbName = `ludy_test_cash_forecast_tax_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@forecast-tax.test`, name: null });

  type Org = { orgId: string; owner: string; viewer: string; entity: string };

  async function setupOrg(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Thuế ${randomUUID().slice(0, 6)}`);
    const viewer = await identity('viewer');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')", [orgId, viewer]));
    const entity = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);
    return { orgId, owner, viewer, entity };
  }

  async function addHouseholdEntity(o: Org): Promise<string> {
    return admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Hộ kinh doanh', 'household', $2) RETURNING id",
            [o.orgId, o.owner],
          )
        ).rows[0]?.id as string,
    );
  }

  async function seedTaxableSale(o: Org, entity: string, date: string, subtotal: string, vat: string, total: string): Promise<void> {
    const partyId = randomUUID();
    const docId = randomUUID();
    const entryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'Khách hàng A')", [o.orgId, partyId]);
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
          (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1, $2, $3, 'C26TAA', $4, $5, 'VND', $6, $7, $8, 'sale', $9)`,
        [o.orgId, docId, partyId, `S-${docId.slice(0, 6)}`, date, subtotal, vat, total, entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_tax_rate (org_id, document_id, row_no, vat_rate, taxable_amount, vat_amount)
         VALUES ($1, $2, 1, '10', $3, $4)`,
        [o.orgId, docId, subtotal, vat],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'Bán hàng có VAT', 'finance.purchase_document', $4, $5)`,
        [o.orgId, entryId, date, docId, entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '112', $3, 0, $6), ($1, $2, 2, '511', 0, $4, $6), ($1, $2, 3, '33311', 0, $5, $6)`,
        [o.orgId, entryId, total, subtotal, vat, entity],
      );
      await syncPeriodBalanceDelta(c, o.orgId, entryId);
      await c.query('COMMIT');
    });
  }

  const forecast = (o: Org, input: Record<string, unknown> = {}, user = o.owner) =>
    rt.query<CashForecast>('finance.cash_forecast', { asOf: AS_OF, ...input }, { actor: asUser(user), orgId: o.orgId });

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

  it('places VAT payable and provisional CIT on their due dates, removes each when marked done, and hides both when includeTaxEstimates is false without affecting manual items', async () => {
    const o = await setupOrg();
    await rt.execute('kernel.org.set_vat_filing_period', { vatFilingPeriod: 'month' }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });

    // 100M revenue + 10M output VAT in 2026-09 (Q3): opening cash 110M, VAT payable 10M on 2026-10-20, provisional CIT 20% = 20M on 2026-11-02.
    await seedTaxableSale(o, o.entity, '2026-09-15', '100000000', '10000000', '110000000');

    // Add a manual expected item (rent 5M on 2026-10-15) to verify separation from derived tax rows.
    await rt.execute(
      'finance.cash_forecast_item_set',
      { label: 'Thuê văn phòng', category: 'rent', direction: 'out', amount: '5000000', firstDate: '2026-10-15', recurrence: 'once' },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    const withTax = await forecast(o);
    expect(withTax.includeTaxEstimates).toBe(true);
    expect(withTax.taxEstimates).toEqual([
      { kind: 'vat_payable', obligation: 'vat_return', period: '2026-09', dueDate: VAT_DUE_MONTH, amount: '10000000', source: 'derived_tax' },
      { kind: 'cit_provisional', obligation: 'cit_provisional', period: '2026-Q3', dueDate: CIT_DUE_Q3, amount: '20000000', source: 'derived_tax' },
    ]);
    expect(balanceOn(withTax, '2026-10-14')).toBe('110000000');
    expect(balanceOn(withTax, '2026-10-15')).toBe('105000000');
    expect(balanceOn(withTax, VAT_DUE_MONTH)).toBe('95000000');
    expect(balanceOn(withTax, CIT_DUE_Q3)).toBe('75000000');
    expect(withTax.low).toEqual({ date: CIT_DUE_Q3, balance: '75000000' });

    // Toggling includeTaxEstimates off hides both derived rows while keeping the owner's manual rent item intact.
    const withoutTax = await forecast(o, { includeTaxEstimates: false });
    expect(withoutTax.includeTaxEstimates).toBe(false);
    expect(withoutTax.taxEstimates).toEqual([]);
    expect(balanceOn(withoutTax, '2026-10-15')).toBe('105000000');
    expect(balanceOn(withoutTax, VAT_DUE_MONTH)).toBe('105000000');
    expect(balanceOn(withoutTax, CIT_DUE_Q3)).toBe('105000000');
    expect(withoutTax.low).toEqual({ date: '2026-10-15', balance: '105000000' });

    // Marking the 2026-09 VAT return done removes only the VAT payable row; provisional CIT stays.
    await rt.execute(
      'kernel.tax_obligation.done',
      { obligation: 'vat_return', period: '2026-09', legalEntityId: o.entity },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const afterVatDone = await forecast(o);
    expect(afterVatDone.taxEstimates).toEqual([
      { kind: 'cit_provisional', obligation: 'cit_provisional', period: '2026-Q3', dueDate: CIT_DUE_Q3, amount: '20000000', source: 'derived_tax' },
    ]);
    expect(balanceOn(afterVatDone, VAT_DUE_MONTH)).toBe('105000000');
    expect(balanceOn(afterVatDone, CIT_DUE_Q3)).toBe('85000000');

    // Marking 2026-Q3 provisional CIT done removes the CIT row as well.
    await rt.execute(
      'kernel.tax_obligation.done',
      { obligation: 'cit_provisional', period: '2026-Q3', legalEntityId: o.entity },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const afterAllDone = await forecast(o);
    expect(afterAllDone.taxEstimates).toEqual([]);
    expect(balanceOn(afterAllDone, CIT_DUE_Q3)).toBe('105000000');

    // Viewer role reads the same forecast cleanly.
    expect(await forecast(o, {}, o.viewer)).toEqual(afterAllDone);
  });

  it('skips provisional CIT for a household entity while still showing VAT payable when applicable', async () => {
    const o = await setupOrg();
    await rt.execute('kernel.org.set_vat_filing_period', { vatFilingPeriod: 'month' }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    const household = await addHouseholdEntity(o);

    // Seed identical sale on the household entity: VAT payable applies, provisional CIT is skipped.
    await seedTaxableSale(o, household, '2026-09-15', '100000000', '10000000', '110000000');

    const f = await forecast(o, { legalEntityId: household });
    expect(f.taxEstimates).toEqual([
      { kind: 'vat_payable', obligation: 'vat_return', period: '2026-09', dueDate: VAT_DUE_MONTH, amount: '10000000', source: 'derived_tax' },
    ]);
    expect(balanceOn(f, VAT_DUE_MONTH)).toBe('100000000');
    expect(balanceOn(f, CIT_DUE_Q3)).toBe('100000000');
  });
});
