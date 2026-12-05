// SPDX-License-Identifier: AGPL-3.0-only
// The two weakest reasons a bank line names its party (#6649), on PostgreSQL 17: the amount is the total of exactly one invoice the org still has open (`invoice_amount`), or of two to four of one party's oldest open
// invoices (`invoices_sum`), whether or not an invoice number is written. "Open" is the party's 131 balance laid over its invoices newest first, whole invoices only. They are read for the one line a person opens
// (finance.bank.line_voucher) and rank below the open balance; a voucher that claims one is checked against the matcher again, and a wrong claim is kept as the person's own choice.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { normalizeStatementAmount, type BankLineVoucher, type BankStatementRow } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('bank lines named by one open invoice or by several of one party (#6649)', () => {
  const dbName = `ludy_test_bank_amount_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string; member: string };
  let entity = '';
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const parties: Record<'A' | 'B' | 'E', string> = { A: '', B: '', E: '' };
  const lines: Record<string, string> = {};

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@amount.test`, name: null });

  // A sales invoice of the party on a day, with its entry on 131 (Dr 131, Cr 511), written by the database owner with triggers off (the books insist a document is posted with its entry, which this read does not look at).
  const invoice = (partyId: string, number: string, date: string, total: string) =>
    admin(async (c) => {
      await c.query('SET session_replication_role = replica');
      const doc = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document (org_id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, direction)
           VALUES ($1, $2, $3, 'C26', $4, $5::date, $6, 0, $6, 'sale') RETURNING id`,
          [o.orgId, entity, partyId, number, date, total],
        )
      ).rows[0];
      await entry(c, date, 'Bán hàng', doc?.id as string, [
        { account: '131', debit: total, credit: '0', party: partyId },
        { account: '511', debit: '0', credit: total, party: null },
      ]);
    });
  async function entry(c: pg.Client, date: string, description: string, sourceId: string, legs: Array<{ account: string; debit: string; credit: string; party: string | null }>) {
    const id = (
      await c.query<{ id: string }>(
        `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2::date, $3, 'finance.purchase_document', $4, $5) RETURNING id`,
        [o.orgId, date, description, sourceId, entity],
      )
    ).rows[0]?.id as string;
    let no = 0;
    for (const leg of legs) {
      no += 1;
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [o.orgId, id, no, leg.account, leg.debit, leg.credit, leg.party, entity],
      );
    }
  }
  // A payment that took 500 000 off the party's balance, with no link to an invoice (the books keep none).
  const payment = (partyId: string, date: string, amount: string) =>
    admin(async (c) => {
      await c.query('SET session_replication_role = replica');
      await entry(c, date, 'Thu tiền', randomUUID(), [
        { account: '1121', debit: amount, credit: '0', party: null },
        { account: '131', debit: '0', credit: amount, party: partyId },
      ]);
    });

  let rowNo = 1;
  const row = (date: string, moneyIn: string, reference: string, description: string): BankStatementRow => ({ rowNo: rowNo++, date, description, moneyIn: normalizeStatementAmount(moneyIn), moneyOut: '', balance: '', reference });
  const suggestion = (line: string) => rt.query<BankLineVoucher>('finance.bank.line_voucher', { bankLineId: lines[line] }, { actor: asUser(o.member), orgId: o.orgId });
  // The báo Có asked for from a line, as the voucher form sends it, claiming how the party was found; the proposal keeps what the server verified.
  async function ask(line: string, partyId: string, amount: string, matchedBy: Record<string, unknown>) {
    const asked = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: { type: 'bank_credit', date: '2026-10-05', cashAccount: '1121', partyId, description: 'Thu tiền khách', lines: [{ account: '131', amount }], bankLineId: lines[line], matchedBy },
      },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const [kept] = await admin(async (c) => (await c.query<{ matched: unknown }>(`SELECT payload -> 'matchedBy' AS matched FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`, [o.orgId, asked.proposalId])).rows);
    return kept?.matched;
  }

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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] });

    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    o = { orgId, owner, member: await person('member') };
    await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, o.member, 'member']));
    entity = (await admin((c) => c.query<{ id: string }>('SELECT id::text AS id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default ORDER BY created_at LIMIT 1', [orgId]))).rows[0]?.id as string;
    for (const [key, name] of [['A', 'Khách A'], ['B', 'Khách B'], ['E', 'Khách E']] as const) {
      parties[key] = randomUUID();
      await admin((c) => c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, $3)`, [orgId, parties[key], name]));
    }
    // A owes 11 000 000 on three open invoices of 2.2, 3.3 and 5.5 million; B owes 4 000 000 on one; E was invoiced 1 000 000 and then 2 000 000 and paid 500 000 since, so only the newer invoice is wholly open.
    await invoice(parties.A, '1', '2026-09-01', '2200000');
    await invoice(parties.A, '2', '2026-09-10', '3300000');
    await invoice(parties.A, '3', '2026-09-20', '5500000');
    await invoice(parties.B, '4', '2026-09-05', '4000000');
    await invoice(parties.E, '5', '2026-08-01', '1000000');
    await invoice(parties.E, '6', '2026-09-01', '2000000');
    await payment(parties.E, '2026-09-15', '500000');

    const imported = await rt.execute<{ imported?: number }>(
      'finance.bank.import',
      {
        bankAccount: '1121',
        filename: 'sao-ke-10.xlsx',
        rows: [
          row('05/10/2026', '5.500.000', 'FT1', 'A chuyen tien'),
          row('05/10/2026', '7.700.000', 'FT2', 'A chuyen tien'),
          row('05/10/2026', '4.000.000', 'FT3', 'CK'),
          row('05/10/2026', '1.000.000', 'FT4', 'CK'),
          row('05/10/2026', '2.000.000', 'FT5', 'CK'),
        ],
      },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(imported).toBeDefined();
    for (const r of await admin(async (c) => (await c.query<{ id: string; bank_ref: string }>('SELECT id, bank_ref FROM ludy_finance.bank_line WHERE org_id = $1', [o.orgId])).rows)) lines[r.bank_ref] = r.id;
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('names the party of the one open invoice of the amount, though the text writes no number', async () => {
    const made = await suggestion('FT1');
    expect(made.suggested).toEqual({ party: { id: parties.A, name: 'Khách A', taxCode: null }, reason: 'invoice_amount', invoice: { series: 'C26', number: '3' } });
    expect(made.candidates).toHaveLength(1);
    // The same for E: its older invoice of 1 000 000 is partly paid, its newer one of 2 000 000 is wholly open.
    expect((await suggestion('FT5')).suggested).toMatchObject({ party: { id: parties.E }, reason: 'invoice_amount', invoice: { number: '6' } });
    expect(Object.keys((await suggestion('FT5')).suggested ?? {})).toContain('invoice');
  });

  it('names the party whose open invoices add up to the amount, and leaves out an invoice that is only partly open', async () => {
    const made = await suggestion('FT2');
    expect(made.suggested).toEqual({ party: { id: parties.A, name: 'Khách A', taxCode: null }, reason: 'invoices_sum' });
    // 1 000 000 is E's older invoice, which the 500 000 payment left partly open: nobody is suggested.
    expect(await suggestion('FT4')).toMatchObject({ suggested: null, candidates: [] });
  });

  it('keeps the open balance above them', async () => {
    // B's one invoice is 4 000 000 and so is its whole balance: the balance is the reason.
    expect((await suggestion('FT3')).suggested).toMatchObject({ party: { id: parties.B }, reason: 'balance' });
  });

  it('keeps what a voucher claims when the matcher says the same, and the person\'s own choice when it does not', async () => {
    expect(await ask('FT1', parties.A, '5500000', { kind: 'suggested', reason: 'invoice_amount', invoice: { series: 'C26', number: '3' } })).toEqual({
      kind: 'suggested',
      reason: 'invoice_amount',
      invoice: { series: 'C26', number: '3' },
    });
    expect(await ask('FT2', parties.A, '7700000', { kind: 'suggested', reason: 'invoices_sum' })).toEqual({ kind: 'suggested', reason: 'invoices_sum' });
    // A claim of another reason than the one the matcher finds is not kept as a suggestion.
    expect(await ask('FT5', parties.E, '2000000', { kind: 'suggested', reason: 'invoices_sum' })).toEqual({ kind: 'manual' });
  });
});
