// SPDX-License-Identifier: AGPL-3.0-only
// finance.bank.reconciliation_summary (#14426) on PostgreSQL 17: clean and look rates, overridden, rejected and reversed
// suggestions, memo quality, the AI cost's visibility, the window, the line bound, and the org and legal-entity limits.
// Vouchers go through kernel.proposal.request and approve, as a person's do. AI is off throughout.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { zBankReconciliationSummary, type BankMatchedBy, type BankMatchGroups, type BankReconciliationSummary } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { BANK_RECONCILIATION_LINE_LIMIT, financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('finance.bank.reconciliation_summary (#14426)', () => {
  const dbName = `ludy_test_bank_recon_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string; member: string };
  let entity = '';
  const parties: Record<string, string> = {};
  const lines: Record<string, string> = {};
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
  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@recon.test`, name: null });
  const defaultEntity = async (orgId: string) =>
    (await admin((c) => c.query<{ id: string }>('SELECT id::text AS id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))).rows[0]!.id;

  // A sales invoice of the party with its entry (Dr 131 / Cr 511), written by the database owner with triggers off.
  const invoice = (number: string, partyId: string, total: string) =>
    admin(async (c) => {
      await c.query('SET session_replication_role = replica');
      const doc = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document (org_id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, direction)
           VALUES ($1, $2, $3, 'C26T', $4, '2026-09-01'::date, $5, 0, $5, 'sale') RETURNING id`,
          [o.orgId, entity, partyId, number, total],
        )
      ).rows[0]!.id;
      const entry = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, '2026-09-01'::date, 'Bán hàng', 'finance.purchase_document', $2, $3) RETURNING id`,
          [o.orgId, doc, entity],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 1, '131', $3, 0, $4, $5), ($1, $2, 2, '511', 0, $3, NULL, $5)`,
        [o.orgId, entry, total, partyId, entity],
      );
    });

  const read = (input: { legalEntityId?: string; windowDays?: 30 | 60 | 90 } = {}, as: { orgId: string; userId: string } = { orgId: o.orgId, userId: o.owner }) =>
    rt.query<BankReconciliationSummary>('finance.bank.reconciliation_summary', input, { actor: asUser(as.userId), orgId: as.orgId });
  const ask = (command: string, input: unknown) =>
    rt.execute<{ proposalId: string }>('kernel.proposal.request', { command, input }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() });
  const voucher = (ref: string, amount: string, partyId: string, matchedBy: BankMatchedBy) =>
    ask('finance.voucher.record', {
      type: 'bank_credit',
      date: '2026-10-05',
      cashAccount: '1121',
      description: `Thu tiền ${ref}`,
      partyId,
      lines: [{ account: '131', amount }],
      bankLineId: lines[ref],
      legalEntityId: entity,
      matchedBy,
    });
  const approve = async (id: string) => {
    const { revision } = await rt.query<{ revision: number }>('kernel.inbox.get', { id }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('kernel.proposal.approve', { id, revision }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
  };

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
    entity = await defaultEntity(orgId);
    for (const [key, name, taxCode] of [
      ['A', 'Khách An Bình', '0100109106'],
      ['B', 'Khách Bảo Long', null],
      ['C', 'Khách Cát Tường', null],
      ['D', 'Công ty TNHH Sao Mai', null],
    ] as const) {
      parties[key] = randomUUID();
      await admin((c) => c.query('INSERT INTO ludy_kernel.party (org_id, id, name, tax_code) VALUES ($1, $2, $3, $4)', [orgId, parties[key], name, taxCode]));
    }
    await invoice('123', parties.A!, '2000000');
    await invoice('124', parties.A!, '2500000');
    await invoice('200', parties.B!, '4000000');
    await invoice('300', parties.C!, '4000000');

    const importId = randomUUID();
    const rows: Array<[string, string, string]> = [
      ['CLEAN', 'CK HD 123', '2000000'],
      ['NONE', 'chuyen tien', '4000000'],
      ['NO_INVOICE', 'MST 0100109106 thanh toan', '999000'],
      ['WEAK', 'sao mai tra tien', '700000'],
      ['OVERRIDDEN', 'Nguyen Thi Hoa tra HD 300', '4000000'],
      ['ACCEPTED', 'Le Van Tam tra HD 124', '2500000'],
    ];
    for (const [i, [ref, description, amount]] of rows.entries()) {
      lines[ref] = (
        await admin((c) =>
          c.query<{ id: string }>(
            `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref)
             VALUES ($1, $2, '1121', $3, $4, '2026-10-05'::date, $5, $6, $7) RETURNING id::text AS id`,
            [orgId, entity, importId, i + 1, description, amount, ref],
          ),
        )
      ).rows[0]!.id;
    }
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('sorts open lines as the match groups do, and reads the memo quality', async () => {
    const s = await read();
    expect(zBankReconciliationSummary.parse(s)).toEqual(s);
    expect(s).toMatchObject({ legalEntityId: entity, windowDays: 30, totalLines: 6, openCount: 6, reconciledCount: 0, zeroAiMatchRatePct: null, falseMatchRatePct: null, truncated: false });
    // CLEAN, OVERRIDDEN and ACCEPTED each name an open invoice of the amount.
    expect(s).toMatchObject({ cleanCount: 3, autoMatchRatePct: 50, lookCount: 2, look: { several: 0, weak: 1, no_invoice: 1, duplicate: 0 }, noCandidateCount: 1 });
    // "chuyen tien" and "sao mai tra tien" name neither an invoice nor a tax code: two of the three exceptions.
    expect(s.memo).toEqual({ missingReferenceCount: 2, missingReferencePct: 33.3, exceptionsMissingReferenceCount: 2, guidance: 'add_reference' });
    const groups = await rt.query<BankMatchGroups>('finance.bank.match_groups', { bankAccount: '1121', period: '2026-10' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(groups.clean).toHaveLength(s.cleanCount);
    expect(groups.look.map((l) => l.why).sort()).toEqual(['no_invoice', 'weak']);
  });

  it('counts a taken, an overridden and a rejected suggestion, and the cost for an owner only', async () => {
    await approve((await voucher('ACCEPTED', '2500000', parties.A!, { kind: 'suggested', reason: 'invoice', invoice: { series: 'C26T', number: '124' } })).proposalId);
    // The memo names C's invoice; the person settles it with B.
    await approve((await voucher('OVERRIDDEN', '4000000', parties.B!, { kind: 'manual' })).proposalId);
    const waiting = await voucher('WEAK', '700000', parties.D!, { kind: 'suggested', reason: 'name' });
    expect(await read()).toMatchObject({ openCount: 3, proposedCount: 1, reconciledCount: 2 });
    await rt.execute('kernel.proposal.reject', { id: waiting.proposalId, reason: 'Sai đối tượng' }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.org_usage (org_id, metric, amount, feature, module, input_tokens, output_tokens)
         VALUES ($1, 'ai_cost', 0.02, 'finance.bank_match_explain', 'finance', 10, 5), ($1, 'ai_cost', 9, 'finance.stock_match', 'finance', 10, 5)`,
        [o.orgId],
      ),
    );

    const s = await read();
    expect(s).toMatchObject({
      openCount: 4,
      proposedCount: 0,
      reconciledCount: 2,
      cleanCount: 2,
      autoMatchRatePct: 33.3,
      suggestionDecidedCount: 3,
      overriddenCount: 1,
      rejectedCount: 1,
      reversedCount: 0,
      falseMatchRatePct: 66.7,
      exceptionsHandledCount: 1,
      zeroAiMatchedCount: 1,
      zeroAiMatchRatePct: 50,
      aiCost: { visible: true, calls: 1, total: '0.02', perReconciledLine: '0.01' },
    });
    expect(s.medianExceptionSeconds).toBeGreaterThanOrEqual(0);
    expect((await read({}, { orgId: o.orgId, userId: o.member })).aiCost).toEqual({ visible: false, calls: null, total: null, perReconciledLine: null });
  });

  it('counts a taken suggestion whose voucher was reversed, and opens its line again', async () => {
    const entryId = (
      await admin((c) =>
        c.query<{ id: string }>(
          `SELECT e.id::text AS id FROM ludy_finance.cash_voucher v JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_id = v.id AND e.source_type = 'finance.cash_voucher'
            WHERE v.org_id = $1 AND v.bank_line_id = $2`,
          [o.orgId, lines.ACCEPTED],
        ),
      )
    ).rows[0]!.id;
    await approve((await ask('finance.journal.reverse', { entryId, entryDate: '2026-10-15', reason: 'Khớp nhầm khách hàng' })).proposalId);
    expect(await read()).toMatchObject({ openCount: 5, reconciledCount: 1, reversedCount: 1, overriddenCount: 1, rejectedCount: 1, suggestionDecidedCount: 3, falseMatchRatePct: 100 });
  });

  // Approving a hand match teaches a rule for that very text, which must not hide the name the memo gave.
  it('counts a name suggestion settled with another party, though the choice taught a rule', async () => {
    await approve((await voucher('WEAK', '700000', parties.B!, { kind: 'manual' })).proposalId);
    expect(await read()).toMatchObject({ openCount: 4, reconciledCount: 2, overriddenCount: 2, rejectedCount: 0, reversedCount: 1, suggestionDecidedCount: 3 });
  });

  it('keeps to the legal entity, the window and the line bound', async () => {
    const branch = (
      await admin((c) => c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id::text AS id`, [o.orgId, o.owner]))
    ).rows[0]!.id;
    const add = (count: number, daysAgo: number) =>
      admin((c) =>
        c.query(
          `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, created_at)
           SELECT $1, $2, '1121', $3, g, '2026-10-06'::date, 'chuyen tien', 1000, now() - make_interval(days => $5::int) FROM generate_series(1, $4::int) g`,
          [o.orgId, branch, randomUUID(), count, daysAgo],
        ),
      );
    await add(1, 45);
    await add(2, 100);
    expect(await read({ legalEntityId: branch })).toMatchObject({ totalLines: 0, autoMatchRatePct: null });
    expect(await read({ legalEntityId: branch, windowDays: 60 })).toMatchObject({ totalLines: 1, windowDays: 60 });
    expect(await read({ legalEntityId: branch, windowDays: 90 })).toMatchObject({ totalLines: 1 });
    // The branch's lines stay out of the main entity's figures, and the org's AI cost is no single entity's now.
    expect(await read({ legalEntityId: entity, windowDays: 90 })).toMatchObject({ totalLines: 6, aiCost: { visible: false, total: null } });

    await add(BANK_RECONCILIATION_LINE_LIMIT + 1, 1);
    expect(await read({ legalEntityId: branch })).toMatchObject({ totalLines: BANK_RECONCILIATION_LINE_LIMIT, truncated: true });
  });

  it("never shows another org's lines", async () => {
    const stranger = await person('stranger');
    const other = { orgId: (await createOrg(rt, asUser(stranger), `Other ${randomUUID().slice(0, 6)}`)).orgId, userId: stranger };
    expect(await read({ windowDays: 90 }, other)).toMatchObject({ totalLines: 0, suggestionDecidedCount: 0, aiCost: { calls: 0, total: '0', perReconciledLine: null } });
    await expect(read({ legalEntityId: entity }, other)).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });
    await expect(read({}, { orgId: o.orgId, userId: stranger })).rejects.toBeTruthy();
  });
});
