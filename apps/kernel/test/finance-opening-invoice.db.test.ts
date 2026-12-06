// SPDX-License-Identifier: AGPL-3.0-only
// The open invoices behind an opening balance (#6898), on PostgreSQL 17: finance.opening_invoice.list and .replace, and the rules the database holds for a writer that skips the command. Checked here:
// - the list shows the lines that take invoices (a debit line on 131, a credit line on 331, with a party) and no other, with what the invoices add up to and what they leave;
// - replace swaps the whole breakdown of one party's line (a second call replaces the first, an empty list clears it), owners and admins only, humans only, and refuses in words what a person can fix
//   (more than the line, a number twice, a due date before the issue date, an issue date after the opening date, a zero amount, a line that is not there or on the wrong side, no opening entry);
// - the database itself refuses the same things for a raw insert: a line of an entry that is not an opening entry, the wrong side, no party, the wrong account, the sum over the line (and an update that raises
//   an amount over it), an entity that is not the entry's, and an issue date after the opening date; an insert that leaves the entity out takes the entry's;
// - two inserts that together exceed a line: exactly one wins (the advisory lock the trigger takes before it reads the sum);
// - row security: a viewer or a member cannot write or delete, reads see the rows, another org's owner can neither read nor write them, and a member limited to another entity sees none;
// - rows of a reversed opening entry count for nothing and are counted as `inertInvoices`, the database adds no row to such an entry and changes none on it, and a new opening entry starts with an empty breakdown.
// The table is kept with the books at an org's purge (KEPT in org-purge-coverage.ts, covered by org-purge.db.test.ts); the readers that lay a balance over these invoices come in the next change.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { OpeningInvoiceListResult, OpeningInvoiceReplace, OpeningInvoiceReplaceResult } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { contextToken } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const OPENING_DATE = '2022-12-31';

suite('the open invoices behind an opening balance (#6898)', () => {
  const dbName = `ludy_test_opening_invoice_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string; admin: string; member: string; viewer: string; scoped: string };
  let other: { orgId: string; owner: string };
  let defaultEntity = '';
  let branch = '';
  let openingId = '';
  const parties: Record<'a' | 'b' | 'c' | 's', string> = { a: '', b: '', c: '', s: '' };
  // Line numbers of the opening entry: 1 A 131 debit 1,000,000; 2 B 131 debit 500,000; 3 C 131 CREDIT 200,000 (a customer's advance); 4 S 331 credit 800,000; 5 421 credit 600,000 (with a party, so the account is what refuses it); 6 131 debit 100,000 with no party.
  const LINE = { a: 1, b: 2, c: 3, s: 4, equity: 5, partyless: 6 } as const;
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
  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@opening-invoice.test`, name: null });
  const party = (name: string, orgId = o.orgId) => {
    const id = randomUUID();
    return admin((c) => c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', $3)", [orgId, id, name])).then(() => id);
  };

  type Line = { account: string; debit?: string; credit?: string; party?: string | null };
  // One balanced entry of the branch, as the commands write one; `source` makes it an opening entry (or not), `reverses` makes it the reversal of another.
  async function entry(source: string, date: string, lines: Line[], reverses: string | null = null): Promise<string> {
    return admin(async (c) => {
      await c.query('BEGIN');
      const id = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id, reverses_entry_id) VALUES ($1, $2, $3, 'opening invoice test', $4, $5, $6, $7)`,
        [o.orgId, id, date, source, randomUUID(), branch, reverses],
      );
      let n = 1;
      for (const l of lines) {
        await c.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [
          o.orgId,
          id,
          n++,
          l.account,
          l.debit ?? '0',
          l.credit ?? '0',
          l.party ?? null,
          branch,
        ]);
      }
      await c.query('COMMIT');
      return id;
    });
  }
  const openingLines = (): Line[] => [
    { account: '131', debit: '1000000', party: parties.a },
    { account: '131', debit: '500000', party: parties.b },
    { account: '131', credit: '200000', party: parties.c },
    { account: '331', credit: '800000', party: parties.s },
    { account: '421', credit: '600000', party: parties.a },
    { account: '131', debit: '100000' },
  ];

  const list = (legalEntityId = branch, actor = o.owner, orgId = o.orgId) => rt.query<OpeningInvoiceListResult>('finance.opening_invoice.list', { legalEntityId }, { actor: asUser(actor), orgId });
  const replace = async (input: Partial<OpeningInvoiceReplace> & Pick<OpeningInvoiceReplace, 'invoices'>, actor = o.owner, orgId = o.orgId) =>
    (await rt.execute(
      'finance.opening_invoice.replace',
      { legalEntityId: branch, partyId: parties.a, accountCode: '131', ...input },
      { actor: asUser(actor), orgId, idempotencyKey: randomUUID() },
    )) as OpeningInvoiceReplaceResult;
  const invoice = (invoiceNumber: string, amount: string, issueDate = '2022-06-30', dueDate: string | null = null) => ({ invoiceNumber, issueDate, dueDate, amount });
  const rowsOf = (line: number, entryId = openingId) =>
    admin((c) => c.query<{ invoice_number: string; amount: string; legal_entity_id: string; created_by: string | null }>('SELECT invoice_number, pg_catalog.trim_scale(amount)::text AS amount, legal_entity_id, created_by FROM ludy_finance.opening_invoice WHERE org_id = $1 AND entry_id = $2 AND line_no = $3 ORDER BY invoice_number', [o.orgId, entryId, line])).then((r) => r.rows);
  const clear = (line: number, entryId = openingId) => admin((c) => c.query('DELETE FROM ludy_finance.opening_invoice WHERE org_id = $1 AND entry_id = $2 AND line_no = $3', [o.orgId, entryId, line]));

  // A raw insert as the database owner (row security off, triggers on): the error message, or null when it went in.
  async function rawInsert(row: { entry?: string; line: number; number: string; issue?: string; due?: string | null; amount: string; entity?: string | null | undefined }): Promise<string | null> {
    return admin(async (c) => {
      try {
        await c.query('BEGIN');
        const withEntity = row.entity !== undefined;
        await c.query(
          `INSERT INTO ludy_finance.opening_invoice (org_id, entry_id, line_no, invoice_number, issue_date, due_date, amount${withEntity ? ', legal_entity_id' : ''}) VALUES ($1, $2, $3, $4, $5, $6, $7${withEntity ? ', $8' : ''})`,
          [o.orgId, row.entry ?? openingId, row.line, row.number, row.issue ?? '2022-06-30', row.due ?? null, row.amount, ...(withEntity ? [row.entity] : [])],
        );
        await c.query('COMMIT');
        return null;
      } catch (error) {
        await c.query('ROLLBACK').catch(() => {});
        return (error as Error).message;
      }
    });
  }

  // SQL as a member of an org through the app login (the context a command runs in), for the row security checks.
  async function asTenant<T>(userId: string, orgId: string, fn: (c: pg.Client) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; message: string }> {
    const c = new pg.Client({ connectionString: appUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      const value = await fn(c);
      await c.query('COMMIT');
      return { ok: true, value };
    } catch (error) {
      await c.query('ROLLBACK').catch(() => {});
      return { ok: false, message: (error as Error).message };
    } finally {
      await c.end();
    }
  }
  const insertSql = (orgId: string, line: number, number: string, amount: string) => ({
    text: `INSERT INTO ludy_finance.opening_invoice (org_id, entry_id, line_no, invoice_number, issue_date, amount) VALUES ($1, $2, $3, $4, '2022-06-30', $5)`,
    values: [orgId, openingId, line, number, amount],
  });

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
    appUrl = app.toString();
    pool = createPool({ connectionString: appUrl, max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] });

    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    o = { orgId, owner, admin: await person('admin'), member: await person('member'), viewer: await person('viewer'), scoped: await person('scoped') };
    for (const [user, role] of [[o.admin, 'admin'], [o.member, 'member'], [o.scoped, 'member'], [o.viewer, 'viewer']] as const) {
      await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, user, role]));
    }
    defaultEntity = String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))).rows[0]?.id);
    branch = String((await admin((c) => c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id`, [orgId, owner]))).rows[0]?.id);
    // A member limited to the default entity (an external accountant's assignment) reaches the branch no way.
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [orgId, o.scoped, defaultEntity, owner]),
    );
    parties.a = await party('Khách A');
    parties.b = await party('Khách B');
    parties.c = await party('Khách C trả trước');
    parties.s = await party('Nhà cung cấp S');
    openingId = await entry('finance.opening_balance', OPENING_DATE, openingLines());
    const lone = await person('lone');
    other = { orgId: (await createOrg(rt, asUser(lone), `Org ${randomUUID().slice(0, 6)}`)).orgId, owner: lone };
  }, 120_000);
  // The default entity of the other org, for the calls that name an entity of their own org.
  const otherEntity = async () => String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [other.orgId]))).rows[0]?.id);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('lists the lines that can take invoices, and no other', async () => {
    const view = await list();
    expect(view).toMatchObject({ legalEntityId: branch, openingEntry: { id: openingId, entryDate: OPENING_DATE }, inertInvoices: 0, truncated: false });
    // A 131 debit line, a 131 debit line, a 331 credit line: in account order, then by name. Not the advance (a 131 credit), the equity line or the line with no party.
    expect(view.lines.map((l) => [l.partyId, l.accountCode, l.side, l.amount, l.invoicedAmount, l.remainingAmount, l.invoices.length])).toEqual([
      [parties.a, '131', 'receivable', '1000000', '0', '1000000', 0],
      [parties.b, '131', 'receivable', '500000', '0', '500000', 0],
      [parties.s, '331', 'payable', '800000', '0', '800000', 0],
    ]);
    expect(view.lines.map((l) => l.lineNo)).toEqual([LINE.a, LINE.b, LINE.s]);
    // Every member who reads the books reads it; the default entity has no opening entry.
    expect((await list(branch, o.viewer)).lines).toHaveLength(3);
    expect(await list(defaultEntity)).toMatchObject({ openingEntry: null, lines: [], inertInvoices: 0 });
  });

  it('replaces the breakdown of one line, swaps it on a second call and clears it with an empty list', async () => {
    const first = await replace({ invoices: [invoice('HD-001', '600000', '2022-05-10', '2022-06-09'), invoice('HD-002', '300000', '2022-09-01')] });
    expect(first).toEqual({ legalEntityId: branch, entryId: openingId, lineNo: LINE.a, partyId: parties.a, accountCode: '131', count: 2, invoicedAmount: '900000', remainingAmount: '100000' });
    const rows = await rowsOf(LINE.a);
    expect(rows.map((r) => [r.invoice_number, r.amount, r.legal_entity_id, r.created_by])).toEqual([
      ['HD-001', '600000', branch, o.owner],
      ['HD-002', '300000', branch, o.owner],
    ]);
    const shown = (await list()).lines[0];
    expect(shown?.invoicedAmount).toBe('900000');
    expect(shown?.remainingAmount).toBe('100000');
    expect(shown?.invoices.map((i) => [i.invoiceNumber, i.issueDate, i.dueDate, i.amount])).toEqual([
      ['HD-001', '2022-05-10', '2022-06-09', '600000'],
      ['HD-002', '2022-09-01', null, '300000'],
    ]);
    // An admin may write too; the second call replaces the first.
    const second = await replace({ invoices: [invoice('HD-003', '1000000')] }, o.admin);
    expect(second).toMatchObject({ count: 1, invoicedAmount: '1000000', remainingAmount: '0' });
    expect((await rowsOf(LINE.a)).map((r) => r.invoice_number)).toEqual(['HD-003']);
    // The payable side takes invoices on 331.
    expect(await replace({ partyId: parties.s, accountCode: '331', invoices: [invoice('NCC-9', '800000')] })).toMatchObject({ lineNo: LINE.s, count: 1, remainingAmount: '0' });
    // An empty list clears a line and touches no other.
    expect(await replace({ invoices: [] })).toMatchObject({ count: 0, invoicedAmount: '0', remainingAmount: '1000000' });
    expect(await rowsOf(LINE.a)).toEqual([]);
    expect(await rowsOf(LINE.s)).toHaveLength(1);
    await clear(LINE.s);
  });

  it('refuses in words what a person can fix, and changes nothing', async () => {
    await replace({ invoices: [invoice('KEEP-1', '400000')] });
    const refuses = (input: Parameters<typeof replace>[0], code: string, status = 422) => expect(replace(input)).rejects.toMatchObject({ code, status });
    await refuses({ invoices: [invoice('X-1', '600000'), invoice('X-2', '400001')] }, 'OPENING_INVOICE_EXCEEDS_LINE');
    await refuses({ invoices: [invoice('INV-1', '100'), invoice(' inv-1 ', '100')] }, 'OPENING_INVOICE_DUPLICATE_NUMBER');
    await refuses({ invoices: [invoice('X-1', '100', '2022-06-30', '2022-06-29')] }, 'OPENING_INVOICE_DUE_BEFORE_ISSUE');
    await refuses({ invoices: [invoice('X-1', '100', '2023-01-01')] }, 'OPENING_INVOICE_ISSUE_AFTER_OPENING');
    await refuses({ invoices: [invoice('X-1', '0')] }, 'OPENING_INVOICE_AMOUNT_INVALID');
    // A line that is not there or is on the wrong side: the customer's advance (a 131 credit), an unknown party, an account that takes no invoice, the supplier on 131.
    await refuses({ partyId: parties.c, invoices: [invoice('X-1', '100')] }, 'OPENING_INVOICE_NO_OPENING_LINE', 404);
    await refuses({ partyId: randomUUID(), invoices: [invoice('X-1', '100')] }, 'OPENING_INVOICE_NO_OPENING_LINE', 404);
    await refuses({ accountCode: '511', invoices: [invoice('X-1', '100')] }, 'OPENING_INVOICE_NO_OPENING_LINE', 404);
    await refuses({ partyId: parties.s, invoices: [invoice('X-1', '100')] }, 'OPENING_INVOICE_NO_OPENING_LINE', 404);
    // No opening entry on the default entity; another org's owner has none either, and another org's party is nothing to it.
    await refuses({ legalEntityId: defaultEntity, invoices: [invoice('X-1', '100')] }, 'OPENING_INVOICE_NO_OPENING_ENTRY', 409);
    const lone = await party('Khách của tổ chức khác', other.orgId);
    const theirs = await otherEntity();
    await expect(replace({ legalEntityId: theirs, partyId: lone, invoices: [invoice('X-1', '100')] }, other.owner, other.orgId)).rejects.toMatchObject({ code: 'OPENING_INVOICE_NO_OPENING_ENTRY' });
    await expect(replace({ legalEntityId: theirs, partyId: parties.a, invoices: [invoice('X-1', '100')] }, other.owner, other.orgId)).rejects.toMatchObject({ code: 'OPENING_INVOICE_NO_OPENING_ENTRY' });
    expect((await list(theirs, other.owner, other.orgId)).lines).toEqual([]);
    // Another org's entity is not an entity of this org.
    await expect(list(branch, other.owner, other.orgId)).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });
    // Members and viewers read, they do not write.
    await expect(replace({ invoices: [invoice('X-1', '100')] }, o.member)).rejects.toMatchObject({ status: 403 });
    await expect(replace({ invoices: [invoice('X-1', '100')] }, o.viewer)).rejects.toMatchObject({ status: 403 });
    // None of it touched the breakdown.
    expect((await rowsOf(LINE.a)).map((r) => r.invoice_number)).toEqual(['KEEP-1']);
    await clear(LINE.a);
  });

  it('holds the same rules in the database for a writer that skips the command', async () => {
    // The sum: up to the line is fine, one more is not; an update that raises an amount over the line is refused too.
    expect(await rawInsert({ line: LINE.b, number: 'R-1', amount: '300000' })).toBeNull();
    expect(await rawInsert({ line: LINE.b, number: 'R-2', amount: '200001' })).toMatch(/OPENING_INVOICE_EXCEEDS_LINE/);
    expect(await rawInsert({ line: LINE.b, number: 'R-2', amount: '200000' })).toBeNull();
    expect(await admin((c) => c.query(`UPDATE ludy_finance.opening_invoice SET amount = 200001 WHERE org_id = $1 AND entry_id = $2 AND invoice_number = 'R-2'`, [o.orgId, openingId]).then(() => null, (e: Error) => e.message))).toMatch(/OPENING_INVOICE_EXCEEDS_LINE/);
    expect(await admin((c) => c.query(`UPDATE ludy_finance.opening_invoice SET amount = 100000 WHERE org_id = $1 AND entry_id = $2 AND invoice_number = 'R-2'`, [o.orgId, openingId]).then(() => null, (e: Error) => e.message))).toBeNull();
    expect(await rawInsert({ line: LINE.b, number: 'R-1', amount: '1' })).toMatch(/opening_invoice_number_uq/);
    await clear(LINE.b);
    // The line: not an opening entry's, the wrong side, no party, the wrong account.
    const plain = await entry('finance.journal_voucher', '2023-02-01', [{ account: '131', debit: '500', party: parties.a }, { account: '511', credit: '500' }]);
    expect(await rawInsert({ entry: plain, line: 1, number: 'P-1', amount: '100', issue: '2023-01-15' })).toMatch(/OPENING_INVOICE_NO_OPENING_LINE/);
    expect(await rawInsert({ line: 99, number: 'P-1', amount: '100' })).toMatch(/OPENING_INVOICE_NO_OPENING_LINE/);
    expect(await rawInsert({ line: LINE.c, number: 'P-1', amount: '100' })).toMatch(/OPENING_INVOICE_WRONG_SIDE/);
    expect(await rawInsert({ line: LINE.equity, number: 'P-1', amount: '100' })).toMatch(/OPENING_INVOICE_WRONG_SIDE/);
    expect(await rawInsert({ line: LINE.partyless, number: 'P-1', amount: '100' })).toMatch(/OPENING_INVOICE_NO_PARTY/);
    // The dates and the entity.
    expect(await rawInsert({ line: LINE.b, number: 'D-1', amount: '100', issue: '2023-01-01' })).toMatch(/OPENING_INVOICE_ISSUE_AFTER_OPENING/);
    expect(await rawInsert({ line: LINE.b, number: 'D-1', amount: '100', issue: OPENING_DATE })).toBeNull();
    expect(await rawInsert({ line: LINE.b, number: 'D-2', amount: '100', issue: '2022-06-30', due: '2022-06-29' })).toMatch(/opening_invoice_due_ck/);
    expect(await rawInsert({ line: LINE.b, number: 'E-1', amount: '100', entity: defaultEntity })).toMatch(/OPENING_INVOICE_ENTITY/);
    // An insert that leaves the entity out takes the entry's.
    expect(await rawInsert({ line: LINE.b, number: 'E-2', amount: '100' })).toBeNull();
    expect((await rowsOf(LINE.b)).map((r) => [r.invoice_number, r.legal_entity_id])).toEqual([
      ['D-1', branch],
      ['E-2', branch],
    ]);
    await clear(LINE.b);
  });

  it('lets exactly one of two inserts that together exceed a line win', async () => {
    const insert = (c: pg.Client, number: string) =>
      c.query(`INSERT INTO ludy_finance.opening_invoice (org_id, entry_id, line_no, invoice_number, issue_date, amount) VALUES ($1, $2, $3, $4, '2022-06-30', 300000)`, [o.orgId, openingId, LINE.b, number]);
    const c1 = new pg.Client({ connectionString: adminUrl });
    const c2 = new pg.Client({ connectionString: adminUrl });
    await Promise.all([c1.connect(), c2.connect()]);
    try {
      await c1.query('BEGIN');
      await insert(c1, 'RACE-1');
      await c2.query('BEGIN');
      // The second waits on the line's lock until the first commits, then reads the first's row and is refused (300000 + 300000 > 500000).
      const second = insert(c2, 'RACE-2').then(
        () => null,
        (error: Error) => error.message,
      );
      await new Promise((resolve) => setTimeout(resolve, 400));
      await c1.query('COMMIT');
      expect(await second).toMatch(/OPENING_INVOICE_EXCEEDS_LINE/);
      await c2.query('ROLLBACK');
    } finally {
      await Promise.all([c1.end(), c2.end()]);
    }
    expect((await rowsOf(LINE.b)).map((r) => r.invoice_number)).toEqual(['RACE-1']);
    await clear(LINE.b);
  });

  it('keeps row security: read-only for members and viewers, nothing across orgs, nothing across entities', async () => {
    await replace({ invoices: [invoice('RLS-1', '100000')] });
    const count = (userId: string, orgId: string) => asTenant(userId, orgId, (c) => c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_finance.opening_invoice').then((r) => Number(r.rows[0]?.n)));
    // Every member of the org reads the row; another org's owner and a member limited to the default entity read none.
    expect(await count(o.viewer, o.orgId)).toEqual({ ok: true, value: 1 });
    expect(await count(o.member, o.orgId)).toEqual({ ok: true, value: 1 });
    expect(await count(other.owner, other.orgId)).toEqual({ ok: true, value: 0 });
    expect(await count(o.scoped, o.orgId)).toEqual({ ok: true, value: 0 });
    await expect(list(branch, o.scoped)).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });
    // A viewer and a member cannot insert, update or delete; an owner can (each of them also tried on a row that is valid for the trigger).
    for (const who of [o.viewer, o.member]) {
      const q = insertSql(o.orgId, LINE.a, `W-${who.slice(0, 4)}`, '100');
      const wrote = await asTenant(who, o.orgId, (c) => c.query(q));
      expect(wrote).toMatchObject({ ok: false, message: expect.stringMatching(/row-level security/) });
      const updated = await asTenant(who, o.orgId, (c) => c.query(`UPDATE ludy_finance.opening_invoice SET amount = 1 WHERE org_id = $1`, [o.orgId]));
      expect(updated.ok ? updated.value.rowCount : -1).toBe(0);
      const deleted = await asTenant(who, o.orgId, (c) => c.query(`DELETE FROM ludy_finance.opening_invoice WHERE org_id = $1`, [o.orgId]));
      expect(deleted.ok ? deleted.value.rowCount : -1).toBe(0);
    }
    expect((await rowsOf(LINE.a)).map((r) => [r.invoice_number, r.amount])).toEqual([['RLS-1', '100000']]);
    // Another org's owner cannot write a row for this org's line, whatever org_id the row names.
    const foreign = await asTenant(other.owner, other.orgId, (c) => c.query(insertSql(o.orgId, LINE.a, 'FOREIGN', '100')));
    expect(foreign.ok).toBe(false);
    const own = await asTenant(other.owner, other.orgId, (c) => c.query(insertSql(other.orgId, LINE.a, 'FOREIGN', '100')));
    expect(own.ok).toBe(false);
    expect(await admin((c) => c.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_finance.opening_invoice WHERE invoice_number = 'FOREIGN'`)).then((r) => r.rows[0]?.n)).toBe('0');
    // The owner's own SQL goes through (what the command does), and a row can be deleted by an owner.
    const mine = await asTenant(o.owner, o.orgId, (c) => c.query(insertSql(o.orgId, LINE.a, 'OWNER-1', '100')));
    expect(mine.ok).toBe(true);
    const gone = await asTenant(o.owner, o.orgId, (c) => c.query(`DELETE FROM ludy_finance.opening_invoice WHERE org_id = $1`, [o.orgId]));
    expect(gone.ok ? gone.value.rowCount : -1).toBe(2);
  });

  it('counts the rows of a reversed opening entry for nothing, and a new opening entry starts empty', async () => {
    await replace({ invoices: [invoice('OLD-1', '700000'), invoice('OLD-2', '300000')] });
    await replace({ partyId: parties.s, accountCode: '331', invoices: [invoice('OLD-S', '800000')] });
    expect((await list()).lines[0]?.invoices).toHaveLength(2);
    // Reversed on its own date, as the reversal command dates it: the opening entry is no longer in force.
    await entry('kernel.proposal', OPENING_DATE, openingLines().map((l) => ({ account: l.account, ...(l.credit ? { debit: l.credit } : {}), ...(l.debit ? { credit: l.debit } : {}), party: l.party ?? null })), openingId);
    expect(await list()).toMatchObject({ openingEntry: null, lines: [], inertInvoices: 3 });
    // The database adds no row to an opening entry that was reversed, and changes none on it.
    expect(await rawInsert({ line: LINE.b, number: 'LATE-1', amount: '100' })).toMatch(/OPENING_INVOICE_ENTRY_REVERSED/);
    expect(await admin((c) => c.query(`UPDATE ludy_finance.opening_invoice SET amount = 1 WHERE org_id = $1 AND entry_id = $2 AND invoice_number = 'OLD-1'`, [o.orgId, openingId]).then(() => null, (e: Error) => e.message))).toMatch(/OPENING_INVOICE_ENTRY_REVERSED/);
    await expect(replace({ invoices: [invoice('X-1', '100')] })).rejects.toMatchObject({ code: 'OPENING_INVOICE_NO_OPENING_ENTRY' });
    // A new opening entry: its lines show with no invoices, the old rows stay inert (and counted), and the same party can be broken down again.
    const newer = await entry('finance.opening_balance', OPENING_DATE, openingLines());
    const view = await list();
    expect(view.openingEntry?.id).toBe(newer);
    expect(view.lines.map((l) => [l.lineNo, l.accountCode, l.partyId, l.invoices.length])).toEqual([
      [LINE.a, '131', parties.a, 0],
      [LINE.b, '131', parties.b, 0],
      [LINE.s, '331', parties.s, 0],
    ]);
    expect(view.inertInvoices).toBe(3);
    expect(await replace({ invoices: [invoice('NEW-1', '1000000')] })).toMatchObject({ entryId: newer, count: 1 });
    expect((await list()).lines[0]?.invoices.map((i) => i.invoiceNumber)).toEqual(['NEW-1']);
  });
});
