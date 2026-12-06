// SPDX-License-Identifier: AGPL-3.0-only
// The tax calendar of a household business (#6784 slice 1), on PostgreSQL 17: the notices up to the threshold, the quarterly return from the quarter the year's revenue passes it, the 02/CNKD-TNCN-QTT of the income
// method, revenue read from account 511 of the household's own entity (the days before its first profile included, another entity's lines left out), the thresholds read from household_threshold, and the cases the query
// refuses. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser connection to run it.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { HouseholdProfileView, HouseholdTaxCalendar } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the tax calendar of a household business (#6784 slice 1)', () => {
  const dbName = `ludy_test_household_calendar_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@household.test`, name: null });
  type Org = { orgId: string; owner: string; viewer: string; company: string; household: string };
  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Hộ Kinh Doanh ${randomUUID().slice(0, 6)}`);
    const viewer = await identity('viewer');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')", [orgId, viewer]));
    const company = (await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))).rows[0]?.id as string;
    const household = randomUUID();
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Hộ kinh doanh Nguyễn Văn A', 'household', $3)", [orgId, household, owner]),
    );
    return { orgId, owner, viewer, company, household };
  }
  const execute = <T>(o: Org, name: string, input: unknown, user = o.owner) => rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  const query = <T>(o: Org, name: string, input: unknown, user = o.owner) => rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });
  const setProfile = (o: Org, over: Record<string, unknown> = {}) =>
    execute<HouseholdProfileView>(o, 'finance.household.profile_set', {
      legalEntityId: o.household,
      effectiveFrom: '2026-01-01',
      taxGroup: 3,
      pitMethod: 'income',
      trades: ['goods'],
      einvoiceRegistered: false,
      representativeName: 'Nguyễn Văn A',
      ...over,
    });
  const calendar = (o: Org, year: number, entity = o.household, user = o.owner) => query<HouseholdTaxCalendar>(o, 'finance.household.tax_calendar', { legalEntityId: entity, year }, user);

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

  // An entry of the household's ledger written by the database owner (the triggers fire as for any writer). With `invoice`, the entry is posted from a purchase document of the entity carrying that invoice
  // number, so the ledger gives the entry a document reference.
  async function entry(o: Org, date: string, description: string, lines: Array<[string, number, number]>, over: { invoice?: { series: string; number: string; total: number }; entity?: string } = {}): Promise<string> {
    const entity = over.entity ?? o.household;
    return admin(async (a) => {
      await a.query('BEGIN');
      try {
        let document: string | null = null;
        if (over.invoice) {
          const party = (await a.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name) VALUES ($1, 'Nhà cung cấp') RETURNING id", [o.orgId])).rows[0]?.id;
          document = (
            await a.query<{ id: string }>(
              "INSERT INTO ludy_finance.purchase_document (org_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, direction, legal_entity_id) VALUES ($1, $2, $3, $4, $5, $6, 0, $6, 'purchase', $7) RETURNING id",
              [o.orgId, party, over.invoice.series, over.invoice.number, date, over.invoice.total, entity],
            )
          ).rows[0]?.id as string;
        }
        const id = (
          await a.query<{ id: string }>(
            'INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
            [o.orgId, date, description, document ? 'finance.purchase_document' : 'finance.journal_voucher', document ?? randomUUID(), entity],
          )
        ).rows[0]?.id as string;
        let no = 1;
        for (const [account, debit, credit] of lines) await a.query('INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, $3, $4, $5, $6)', [o.orgId, id, no++, account, debit, credit]);
        await a.query('COMMIT');
        return id;
      } catch (error) {
        await a.query('ROLLBACK');
        throw error;
      }
    });
  }
  const brief = (c: HouseholdTaxCalendar) => c.dues.map((d) => `${d.kind}|${d.period}|${d.dueDate}`);

  it('gives a household up to the threshold the yearly notice, and the income method its 02/CNKD-TNCN-QTT, from revenue of its own entity', async () => {
    const o = await org();
    await setProfile(o);
    await entry(o, '2026-03-10', 'Bán hàng', [['111', 300000000, 0], ['511', 0, 300000000]]);
    // Not this household: left out of the revenue.
    await entry(o, '2026-03-11', 'Của công ty', [['111', 9000000000, 0], ['511', 0, 9000000000]], { entity: o.company });
    const c = await calendar(o, 2026);
    expect(c).toMatchObject({ year: 2026, hasProfile: true, method: 'income', revenueToDate: '300000000', mode: 'notice_only', commentary: true });
    expect(c.thresholds).toEqual({ noTax: '1000000000', incomeMethod: '3000000000', monthlyAbove: '50000000000' });
    expect(brief(c)).toEqual(['notice_year|2026|2027-02-01', 'finalization|2026|2027-03-31']);
    expect(c.dues.every((d) => !d.confirmed && d.legalBasis.includes('Nghị định 68/2026/NĐ-CP'))).toBe(true);
    expect(c.dues.map((d) => d.form)).toEqual(['01/TKN-CNKD', '02/CNKD-TNCN-QTT']);
    // A viewer reads the calendar too.
    expect((await calendar(o, 2026, o.household, o.viewer)).revenueToDate).toBe('300000000');
  });

  it('files each quarter from the quarter the year revenue passes the threshold, counting sales before the first profile', async () => {
    const o = await org();
    // The profile starts on 1 April; the January sale is before it but counts toward the yearly threshold.
    await setProfile(o, { taxGroup: 2, pitMethod: 'percentage', effectiveFrom: '2026-04-01' });
    await entry(o, '2026-01-15', 'Bán hàng', [['111', 600000000, 0], ['511', 0, 600000000]]);
    await entry(o, '2026-05-15', 'Bán hàng', [['111', 700000000, 0], ['511', 0, 700000000]]);
    // A return lowers it: net of the reversal.
    await entry(o, '2026-05-20', 'Hàng trả lại', [['511', 100000000, 0], ['111', 0, 100000000]]);
    const c = await calendar(o, 2026);
    expect(c).toMatchObject({ revenueToDate: '1200000000', mode: 'quarterly', method: 'percentage' });
    // Q1 ended at 600 million, Q2 at 1.2 billion: Q2, Q3 and Q4 (31 October 2026 is a Saturday, 31 January 2027 a Sunday).
    expect(brief(c)).toEqual(['periodic_quarter|2026-Q2|2026-07-31', 'periodic_quarter|2026-Q3|2026-11-02', 'periodic_quarter|2026-Q4|2027-02-01']);
    expect(c.dues.every((d) => d.form === '01/CNKD')).toBe(true);
  });

  it('shows no rows for a household with no profile, and refuses an entity that is not a household', async () => {
    const o = await org();
    const none = await calendar(o, 2026);
    expect(none).toMatchObject({ hasProfile: false, method: null, dues: [], revenueToDate: '0' });
    await expect(calendar(o, 2026, o.company)).rejects.toMatchObject({ code: 'HOUSEHOLD_NOT_HOUSEHOLD' });
    await expect(query(o, 'finance.household.tax_calendar', { legalEntityId: o.household, year: 2025 })).rejects.toBeDefined();
  });

  it('keeps the income method for two years: alerts while it lasts, refuses the way back to the percentage method, and does not hold a household that began long ago', async () => {
    const year = Math.max(2026, new Date().getFullYear());
    const o = await org();
    await setProfile(o, { effectiveFrom: `${year}-01-01` });
    const c = await calendar(o, year);
    expect(c.alerts).toEqual([expect.objectContaining({ kind: 'income_method_locked', until: `${year + 1}-12-31` })]);
    await expect(setProfile(o, { effectiveFrom: `${year + 1}-06-01`, taxGroup: 2, pitMethod: 'percentage' })).rejects.toMatchObject({ code: 'HOUSEHOLD_INCOME_METHOD_LOCKED', message: expect.stringContaining('Điều 4 khoản 5 điểm đ') });
    // Group 1 names no method and is not held back; going through it does not open the way to the percentage method.
    await setProfile(o, { effectiveFrom: `${year}-07-01`, taxGroup: 1, pitMethod: null });
    await expect(setProfile(o, { effectiveFrom: `${year + 1}-06-01`, taxGroup: 2, pitMethod: 'percentage' })).rejects.toMatchObject({ code: 'HOUSEHOLD_INCOME_METHOD_LOCKED' });
    // Staying on the income method is not a change.
    await setProfile(o, { effectiveFrom: `${year + 1}-06-01`, taxGroup: 3, pitMethod: 'income' });

    // On the income method since 2024: the lock ended in 2025, so the household may change in 2026.
    const old = await org();
    await setProfile(old, { effectiveFrom: '2024-01-01' });
    await setProfile(old, { effectiveFrom: '2026-07-01', taxGroup: 2, pitMethod: 'percentage' });
    expect((await query<HouseholdProfileView>(old, 'finance.household.profile_get', { legalEntityId: old.household, date: '2026-12-31' })).profile?.pitMethod).toBe('percentage');
  });

  it('alerts when the year revenue passes the no-tax threshold and the income-method threshold', async () => {
    const o = await org();
    await setProfile(o, { taxGroup: 2, pitMethod: 'percentage' });
    expect((await calendar(o, 2026)).alerts).toEqual([]);
    await entry(o, '2026-02-10', 'Bán hàng', [['111', 1500000000, 0], ['511', 0, 1500000000]]);
    expect((await calendar(o, 2026)).alerts).toEqual([expect.objectContaining({ kind: 'passed_no_tax', quarter: 1 })]);
    await entry(o, '2026-08-10', 'Bán hàng', [['111', 2000000000, 0], ['511', 0, 2000000000]]);
    const c = await calendar(o, 2026);
    expect(c.alerts.map((a) => a.kind)).toEqual(['passed_no_tax', 'passed_income_method']);
    expect(c.alerts.every((a) => a.legalBasis.includes('Nghị định 68/2026/NĐ-CP'))).toBe(true);
  });
});
