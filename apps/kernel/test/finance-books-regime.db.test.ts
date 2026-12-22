// The accounting regime of each legal entity's books (issue #1403, phase A) on a real PostgreSQL 17: the TT99 chart is
// seeded and read-only, an entity without a books row keeps TT133 books, a journal line of an entity under TT99 must
// name a TT99 account (and no TT133-only account or sub-account), a regime starts on the first day of a fiscal year and
// never changes for a year that has entries (also against a posting in flight), and the rows follow le_scope.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; the run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';
import { contextToken } from './context-token.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const PRIVILEGE_DENIED = /permission denied for table/;

const suite = ADMIN ? describe : describe.skip;

suite('finance books regime per legal entity (#1403)', () => {
  const dbName = `ludy_test_books_regime_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let kyselyPool: pg.Pool;
  let orgId = '';
  let owner = '';
  let member = '';
  let defaultEntity = '';
  let branch = '';
  // Kept for the tests that need an org of their own.
  let db: ReturnType<typeof createDb>;
  let runtime: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const login = (user: string, password: string) => {
    const url = new URL(adminUrl);
    url.username = user;
    url.password = password;
    return url.toString();
  };

  // One transaction as ludy_app in userId's context; committed when commit is set, else rolled back.
  async function asApp<T>(userId: string, fn: (c: pg.PoolClient) => Promise<T>, commit = false): Promise<T> {
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      const result = await fn(c);
      await c.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }

  // A balanced entry on two accounts, posted through the 8-argument posting path.
  const post = (c: pg.PoolClient, a: { entity: string; date: string; debit: string; credit: string }) =>
    c
      .query<{ id: string }>(`SELECT ludy_finance.post_journal_entry($1::date, 'books regime', 'test.regime', $2::uuid, $3::jsonb, NULL, 1, $4::uuid) AS id`, [
        a.date,
        randomUUID(),
        JSON.stringify([
          { line_no: 1, account_code: a.debit, debit: '100000', credit: '0' },
          { line_no: 2, account_code: a.credit, debit: '0', credit: '100000' },
        ]),
        a.entity,
      ])
      .then((r) => r.rows[0]?.id as string);
  const postAsOwner = (a: { entity: string; date: string; debit: string; credit: string }) => asApp(owner, (c) => post(c, a), true);
  const refusal = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as { code?: string; message?: string });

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
    appPool = new pg.Pool({ connectionString: login('ludy_app', 'test-app-pw'), max: 3 });
    kyselyPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 2 });
    db = createDb(kyselyPool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: 'owner@books-regime.test', name: null });
    member = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: 'member@books-regime.test', name: null });
    ({ orgId } = await createOrg(runtime, asUser(owner), 'Hai chế độ kế toán'));
    await admin(async (a) => {
      defaultEntity = (await a.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string;
      branch = (
        await a.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Công ty con TT99', 'company', $2) RETURNING id`, [orgId, owner])
      ).rows[0]?.id as string;
      await a.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, member]);
      await a.query(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [
        orgId,
        member,
        branch,
        owner,
      ]);
      // A sub-account of the org's (TT133) chart.
      await a.query(`INSERT INTO ludy_finance.org_account (org_id, code, name, parent_code) VALUES ($1, '331.A', 'Nhà cung cấp A', '331')`, [orgId]);
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await kyselyPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('seeds the TT99 chart, which every org reads and none writes, and whose codes never change', async () => {
    const shape = await admin(async (a) =>
      (
        await a.query<{ total: string; roots: string; orphans: string }>(
          `SELECT count(*) AS total, count(*) FILTER (WHERE parent_code IS NULL) AS roots,
                  count(*) FILTER (WHERE parent_code IS NOT NULL AND NOT starts_with(code, parent_code)) AS orphans
           FROM ludy_finance.chart_account WHERE regime = 'tt99' AND version = '2026.1'`,
        )
      ).rows[0],
    );
    expect(shape).toEqual({ total: '184', roots: '71', orphans: '0' });
    // TT133 2026.1 stays ludy_finance.account; no second copy of it.
    await expect(
      admin((a) => a.query(`INSERT INTO ludy_finance.chart_account (regime, version, code, name) VALUES ('tt133', '2026.1', '999', 'x')`)),
    ).rejects.toMatchObject({ code: '23514' });
    // Names may be corrected; codes are never deleted or renumbered.
    await admin((a) => a.query(`UPDATE ludy_finance.chart_account SET name = name WHERE regime = 'tt99' AND code = '1283'`));
    await expect(admin((a) => a.query(`UPDATE ludy_finance.chart_account SET code = '1284' WHERE regime = 'tt99' AND code = '1283'`))).rejects.toMatchObject({
      code: '42501',
    });
    await expect(admin((a) => a.query(`DELETE FROM ludy_finance.chart_account WHERE regime = 'tt99' AND code = '1283'`))).rejects.toMatchObject({ code: '42501' });

    const read = await asApp(member, async (c) => ({
      charts: (await c.query<{ regime: string }>('SELECT regime FROM ludy_finance.chart ORDER BY regime')).rows.map((r) => r.regime),
      accounts: (await c.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_finance.chart_account WHERE regime = 'tt99'`)).rows[0]?.n,
    }));
    expect(read).toEqual({ charts: ['ifrs_sme', 'tt133', 'tt99', 'uk_gaap', 'us_gaap'], accounts: '184' });
    expect(
      await refusal(asApp(owner, (c) => c.query(`INSERT INTO ludy_finance.chart_account (regime, version, code, name) VALUES ('tt99', '2026.1', '999', 'x')`))),
    ).toMatchObject({ code: '42501', message: expect.stringMatching(PRIVILEGE_DENIED) });
    expect(await refusal(asApp(owner, (c) => c.query(`UPDATE ludy_finance.chart SET name = 'x'`)))).toMatchObject({
      code: '42501',
      message: expect.stringMatching(PRIVILEGE_DENIED),
    });
  });

  it('keeps TT133 books for an entity without a books row, as before', async () => {
    await postAsOwner({ entity: branch, date: '2026-03-10', debit: '1111', credit: '5111' });
    await postAsOwner({ entity: branch, date: '2026-03-11', debit: '6422', credit: '331.A' });
    // 1283 is a TT99 account only.
    expect(await refusal(postAsOwner({ entity: branch, date: '2026-03-12', debit: '1283', credit: '1111' }))).toMatchObject({ code: '23503' });
  });

  it('starts a regime on the first day of a fiscal year with no entries yet', async () => {
    const books = (entity: string, from: string) =>
      admin((a) =>
        a.query(`INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt99', '2026.1', $3)`, [
          orgId,
          entity,
          from,
        ]),
      );
    // The branch has entries in 2026 (the test above), so its 2026 books keep their regime.
    expect(await refusal(books(branch, '2026-01-01'))).toMatchObject({ code: '23514', message: 'BOOKS_REGIME_IN_USE' });
    // Not the start of a fiscal year (the org has no tax profile: years end in December).
    expect(await refusal(books(branch, '2027-02-01'))).toMatchObject({ code: '23514', message: 'BOOKS_NOT_FISCAL_YEAR_START' });
    expect(await refusal(books(branch, '2027-01-15'))).toMatchObject({ code: '23514' });
    await books(branch, '2027-01-01');
    // An unknown chart.
    expect(
      await refusal(
        admin((a) =>
          a.query(`INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt99', '2025.1', '2029-01-01')`, [
            orgId,
            branch,
          ]),
        ),
      ),
    ).toMatchObject({ code: '23503' });
    // The row with no entity named belongs to the default entity.
    await books(defaultEntity, '2030-01-01');
    await admin((a) => a.query(`DELETE FROM ludy_finance.legal_entity_books WHERE org_id = $1 AND effective_from = '2030-01-01'`, [orgId]));
  });

  it('posts a TT99 entity only on TT99 accounts from its first TT99 year', async () => {
    // Under TT99 from 2027: TT99 accounts only.
    await postAsOwner({ entity: branch, date: '2027-02-01', debit: '1283', credit: '331' });
    for (const [debit, credit] of [
      ['1111', '331'], // TT133 only
      ['6422', '5111'], // TT133 only on one side
      ['6422', '331.A'], // the org's sub-account, rooted in TT133
    ] as const) {
      expect(await refusal(postAsOwner({ entity: branch, date: '2027-02-02', debit, credit })), `${debit}/${credit}`).toMatchObject({
        code: '23503',
        message: expect.stringContaining('tt99 2026.1 chart of accounts'),
      });
    }
    // Its 2026 books stay TT133, and the default entity is untouched.
    await postAsOwner({ entity: branch, date: '2026-12-31', debit: '1111', credit: '5111' });
    await postAsOwner({ entity: defaultEntity, date: '2027-02-01', debit: '1111', credit: '331.A' });
    expect(await refusal(postAsOwner({ entity: defaultEntity, date: '2027-02-01', debit: '1283', credit: '331' }))).toMatchObject({ code: '23503' });
  });

  it('checks the lines of a document against the chart of its entity on the invoice date (#1403)', async () => {
    const partyId = (await admin((a) => a.query<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, kind, name) VALUES ($1, 'organization', 'Nhà cung cấp hai chế độ') RETURNING id`, [orgId]))).rows[0]
      ?.id as string;
    let number = 0;
    // A purchase document with one line per account, written as the superuser: only the database's own checks apply.
    const document = (entity: string, date: string, accounts: string[]) =>
      refusal(
        admin(async (a) => {
          await a.query('BEGIN');
          try {
            const id = randomUUID();
            await a.query(
              `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
               VALUES ($1, $2, $3, 'C27TAA', $4, $5, 'VND', 1000000, 0, 1000000, 'purchase', $6)`,
              [orgId, id, partyId, String(++number), date, entity],
            );
            for (const [i, account] of accounts.entries()) {
              await a.query(`INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, amount, debit_account) VALUES ($1, $2, $3, 'Dòng', 1000, $4)`, [orgId, id, i + 1, account]);
            }
            // The document's journal entry, in the same transaction (a purchase document cannot commit without it): one debit per
            // line and the payable. A line the chart refuses has already failed above.
            const entryId = (
              await a.query<{ id: string }>(
                `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id)
                 VALUES ($1, $2, 'Mua hàng', 'finance.purchase_document', $3, $4) RETURNING id`,
                [orgId, date, id, entity],
              )
            ).rows[0]?.id as string;
            for (const [i, account] of accounts.entries()) {
              await a.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, $3, $4, 1000, 0)`, [orgId, entryId, i + 1, account]);
            }
            await a.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, $3, '331', 0, $4)`, [orgId, entryId, accounts.length + 1, accounts.length * 1000]);
            await a.query('COMMIT');
          } catch (error) {
            await a.query('ROLLBACK');
            throw error;
          }
        }),
      );
    // The branch keeps TT99 books from 2027: its documents of that year name TT99 accounts only (the same rule as its journal lines).
    expect(await document(branch, '2027-02-01', ['6427', '156'])).toBeNull();
    expect(await document(branch, '2027-02-01', ['611'])).toMatchObject({ code: '23503', message: expect.stringContaining('tt99 2026.1 chart of accounts') });
    expect(await document(branch, '2027-02-01', ['331.A'])).toMatchObject({ code: '23503' });
    // Its 2026 documents are TT133 ones, and the default entity keeps TT133 whatever the date.
    expect(await document(branch, '2026-12-31', ['611'])).toBeNull();
    expect(await document(branch, '2026-12-31', ['6427'])).toMatchObject({ code: '23503' });
    expect(await document(defaultEntity, '2027-02-01', ['611'])).toBeNull();
    expect(await document(defaultEntity, '2027-02-01', ['6427'])).toMatchObject({ code: '23503' });
  });

  it('never changes the regime of a year with entries', async () => {
    const edit = (sql: string) => refusal(admin((a) => a.query(sql, [orgId, branch])));
    expect(await edit(`UPDATE ludy_finance.legal_entity_books SET effective_from = '2028-01-01' WHERE org_id = $1 AND legal_entity_id = $2`)).toMatchObject({
      message: 'BOOKS_REGIME_IN_USE',
    });
    expect(await edit(`UPDATE ludy_finance.legal_entity_books SET regime = 'tt133' WHERE org_id = $1 AND legal_entity_id = $2`)).toMatchObject({
      message: 'BOOKS_REGIME_IN_USE',
    });
    expect(await edit(`DELETE FROM ludy_finance.legal_entity_books WHERE org_id = $1 AND legal_entity_id = $2`)).toMatchObject({ message: 'BOOKS_REGIME_IN_USE' });
    // The entity never changes either.
    expect(
      await refusal(
        admin((a) => a.query(`UPDATE ludy_finance.legal_entity_books SET legal_entity_id = $3 WHERE org_id = $1 AND legal_entity_id = $2`, [orgId, branch, defaultEntity])),
      ),
    ).toMatchObject({ message: 'LEGAL_ENTITY_IMMUTABLE' });
    // A row that repeats the chart in force changes nothing, over booked years too.
    await admin((a) =>
      a.query(`INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt133', '2026.1', '2026-01-01')`, [
        orgId,
        branch,
      ]),
    );
    await admin((a) => a.query(`DELETE FROM ludy_finance.legal_entity_books WHERE org_id = $1 AND legal_entity_id = $2 AND effective_from = '2026-01-01'`, [orgId, branch]));
  });

  it('follows the fiscal year of the org', async () => {
    // An org of its own: the org of the other tests keeps Circular 99 books by now, and the month its fiscal year ends cannot change then (#5311).
    const march = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: 'march@books-regime.test', name: null });
    const { orgId: marchOrg } = await createOrg(runtime, asUser(march), 'Năm tài chính kết thúc tháng 3');
    const marchEntity = await admin(async (a) => (await a.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [marchOrg])).rows[0]?.id as string);
    await admin((a) => a.query(`INSERT INTO ludy_kernel.tax_profile (org_id, fiscal_year_end_month, updated_by) VALUES ($1, 3, $2)`, [marchOrg, march]));
    const books = (from: string) =>
      refusal(
        admin((a) =>
          a.query(`INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt133', '2026.1', $3)`, [
            marchOrg,
            marchEntity,
            from,
          ]),
        ),
      );
    expect(await books('2031-01-01')).toMatchObject({ message: 'BOOKS_NOT_FISCAL_YEAR_START' });
    expect(await books('2031-04-01')).toBeNull();
    // Household legal entities always follow calendar month 12 even when the org's tax_profile ends in March.
    const householdEntity = await admin(
      async (a) => (await a.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Hộ kinh doanh tháng 12', 'household', $2) RETURNING id`, [marchOrg, march])).rows[0]?.id as string,
    );
    const householdBooks = (from: string) =>
      refusal(
        admin((a) =>
          a.query(`INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt133', '2026.1', $3)`, [
            marchOrg,
            householdEntity,
            from,
          ]),
        ),
      );
    expect(await householdBooks('2031-04-01')).toMatchObject({ message: 'BOOKS_NOT_FISCAL_YEAR_START' });
    expect(await householdBooks('2031-01-01')).toBeNull();
    await admin((a) => a.query(`DELETE FROM ludy_kernel.tax_profile WHERE org_id = $1`, [marchOrg]));
  });

  it('waits for a posting in flight and then refuses the year it booked', async () => {
    const poster = await appPool.connect();
    try {
      await poster.query('BEGIN');
      await poster.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(owner, orgId)]);
      await post(poster, { entity: defaultEntity, date: '2032-05-05', debit: '1111', credit: '5111' });
      let settled = false;
      const books = refusal(
        admin((a) =>
          a.query(`INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt99', '2026.1', '2032-01-01')`, [
            orgId,
            defaultEntity,
          ]),
        ),
      ).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(settled).toBe(false);
      await poster.query('COMMIT');
      expect(await books).toMatchObject({ message: 'BOOKS_REGIME_IN_USE' });
    } finally {
      poster.release();
    }
  });

  it('shows each actor the books rows of its own entities only, and lets no runtime role write them', async () => {
    // The default entity needs a row of its own to be seen: a TT133 row from a 1 January (the fiscal year ends in December), after the branch's TT99 row of 2027.
    await admin((a) =>
      a.query(`INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt133', '2026.1', '2031-01-01')`, [orgId, defaultEntity]),
    );
    const seen = (userId: string) =>
      asApp(userId, async (c) => (await c.query<{ e: string }>('SELECT legal_entity_id AS e FROM ludy_finance.legal_entity_books ORDER BY effective_from')).rows.map((r) => r.e));
    expect(await seen(owner)).toEqual([branch, defaultEntity]);
    expect(await seen(member)).toEqual([branch]);
    for (const sql of [
      `INSERT INTO ludy_finance.legal_entity_books (org_id, regime, chart_version, effective_from) VALUES ('${orgId}', 'tt99', '2026.1', '2040-01-01')`,
      `UPDATE ludy_finance.legal_entity_books SET created_by = NULL`,
      `DELETE FROM ludy_finance.legal_entity_books`,
    ]) {
      expect(await refusal(asApp(owner, (c) => c.query(sql))), sql).toMatchObject({ code: '42501', message: expect.stringMatching(PRIVILEGE_DENIED) });
    }
  });

  it('checks an update on every date whose chart it may change, and on no other', async () => {
    const books = (from: string, regime: string) =>
      admin((a) =>
        a.query(`INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, $3, '2026.1', $4)`, [
          orgId,
          defaultEntity,
          regime,
          from,
        ]),
      );
    const update = (set: string) =>
      refusal(admin((a) => a.query(`UPDATE ludy_finance.legal_entity_books SET ${set} WHERE org_id = $1 AND legal_entity_id = $2 AND effective_from = '2041-01-01'`, [orgId, defaultEntity])));
    await books('2041-01-01', 'tt99');
    await books('2042-01-01', 'tt133');
    await postAsOwner({ entity: defaultEntity, date: '2042-06-01', debit: '1111', credit: '5111' });
    // 2041 has no entry, and the 2042 row keeps the chart of 2042 on: the 2041 row may change.
    expect(await update(`regime = 'tt133'`)).toBeNull();
    expect(await update(`regime = 'tt99'`)).toBeNull();
    // Moved past the 2042 row, it would put the 2042 entry under TT99.
    expect(await update(`effective_from = '2043-01-01'`)).toMatchObject({ message: 'BOOKS_REGIME_IN_USE' });
  });
});
