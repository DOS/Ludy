// SPDX-License-Identifier: AGPL-3.0-only
// Multi-invoice bank reconciliation (#9176, Wave 3-1) on PostgreSQL 17: finance.bank.multi_match_candidates suggests one
// money-in line over several open invoices of a party (1-N) and several lines over one invoice (N-1), refuses an
// allocation over a line or an invoice, and returns balanced báo Có requests that go through kernel.proposal.request like
// any voucher. Another org's lines and parties, and another legal entity's invoices, are never seen.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { normalizeStatementAmount, type BankMultiMatch, type BankStatementRow } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('bank lines matched with several invoices, or several lines with one invoice (#9176)', () => {
  const dbName = `ludy_test_bank_multi_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string; member: string };
  let other: { orgId: string; owner: string };
  let entity = '';
  let branch = '';
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });
  const parties: Record<'A' | 'B' | 'C', string> = { A: '', B: '', C: '' };
  let otherParty = '';
  const lines: Record<string, string> = {};
  const invoices: Record<string, string> = {};
  let ft1ProposalId = '';
  const nToOneProposalIds: string[] = [];

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@multi.test`, name: null });

  // A sales invoice of the party with its entry (Dr 131 / Cr 511), written by the database owner with triggers off.
  const invoice = (key: string, orgId: string, legalEntityId: string, partyId: string, date: string, total: string) =>
    admin(async (c) => {
      await c.query('SET session_replication_role = replica');
      const doc = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document (org_id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, direction)
           VALUES ($1, $2, $3, 'C26T', $4, $5::date, $6, 0, $6, 'sale') RETURNING id`,
          [orgId, legalEntityId, partyId, key, date, total],
        )
      ).rows[0]?.id as string;
      invoices[key] = doc;
      const entryId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2::date, 'Bán hàng', 'finance.purchase_document', $3, $4) RETURNING id`,
          [orgId, date, doc, legalEntityId],
        )
      ).rows[0]?.id as string;
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 1, '131', $3, 0, $4, $5), ($1, $2, 2, '511', 0, $3, NULL, $5)`,
        [orgId, entryId, total, partyId, legalEntityId],
      );
    });

  let rowNo = 1;
  const row = (moneyIn: string, reference: string): BankStatementRow => ({ rowNo: rowNo++, date: '05/10/2026', description: `CK ${reference}`, moneyIn: normalizeStatementAmount(moneyIn), moneyOut: '', balance: '', reference });
  const match = (
    bankLineIds: string[],
    partyId: string,
    allocations?: Array<{ bankLineId: string; invoiceId: string; amount: string }>,
    as: { orgId: string; owner: string; member?: string } = o,
  ) => rt.query<BankMultiMatch>('finance.bank.multi_match_candidates', { bankLineIds, partyId, ...(allocations ? { allocations } : {}) }, { actor: asUser(as.member ?? as.owner), orgId: as.orgId });
  const request = (input: unknown) =>
    rt.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.voucher.record', input }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() });
  const approve = async (proposalId: string) => {
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    return rt.execute('kernel.proposal.approve', { id: proposalId, revision: detail.revision }, { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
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
    entity = (await admin((c) => c.query<{ id: string }>('SELECT id::text AS id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))).rows[0]?.id as string;
    branch = (await admin((c) => c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id::text AS id`, [orgId, owner]))).rows[0]
      ?.id as string;
    for (const [key, name] of [['A', 'Khách A'], ['B', 'Khách B'], ['C', 'Khách C']] as const) {
      parties[key] = randomUUID();
      await admin((c) => c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, $3)`, [orgId, parties[key], name]));
    }
    // A owes 11 000 000 on three invoices; B owes 4 000 000 on one; C owes 4 000 000 on one. The branch also invoiced A, which the main entity's lines never see.
    await invoice('1', orgId, entity, parties.A, '2026-09-01', '2200000');
    await invoice('2', orgId, entity, parties.A, '2026-09-10', '3300000');
    await invoice('3', orgId, entity, parties.A, '2026-09-20', '5500000');
    await invoice('4', orgId, entity, parties.B, '2026-09-05', '4000000');
    await invoice('5', orgId, entity, parties.C, '2026-09-05', '4000000');
    await invoice('9', orgId, branch, parties.A, '2026-09-02', '7700000');

    await rt.execute(
      'finance.bank.import',
      {
        bankAccount: '1121',
        filename: 'sao-ke.xlsx',
        legalEntityId: entity,
        rows: [
          row('7.700.000', 'FT1'),
          row('1.500.000', 'FT3'),
          row('2.500.000', 'FT4'),
          row('3.000.000', 'FT5'),
          row('2.000.000', 'FT6'),
          row('4.000.000', 'FT7'),
          row('3.300.000', 'FT8'),
          row('4.000.000', 'FT9'),
          row('4.000.000', 'FT10'),
        ],
      },
      { actor: asUser(o.member), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute('finance.bank.import', { bankAccount: '1121', filename: 'chi-nhanh.xlsx', legalEntityId: branch, rows: [row('1.000.000', 'BR1')] }, { actor: asUser(o.member), orgId, idempotencyKey: randomUUID() });
    for (const r of await admin(async (c) => (await c.query<{ id: string; bank_ref: string }>('SELECT id, bank_ref FROM ludy_finance.bank_line WHERE org_id = $1', [orgId])).rows)) lines[r.bank_ref] = r.id;

    const otherOwner = await person('other');
    other = { orgId: (await createOrg(rt, asUser(otherOwner), `Other ${randomUUID().slice(0, 6)}`)).orgId, owner: otherOwner };
    otherParty = randomUUID();
    await admin((c) => c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Khách khác')`, [other.orgId, otherParty]));
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('1-N: suggests the exact set of whole invoices and a balanced báo Có that a person approves', async () => {
    const made = await match([lines.FT1!], parties.A);
    expect(made.mode).toBe('one_to_many');
    expect(made.fit).toBe('exact');
    // The branch's invoice of the same party is not in the main entity's books.
    expect(made.invoices.map((i) => [i.number, i.open])).toEqual([
      ['1', '2200000'],
      ['2', '3300000'],
      ['3', '5500000'],
    ]);
    expect(made.allocations.map((a) => [a.invoiceId, a.amount])).toEqual([
      [invoices['1'], '2200000'],
      [invoices['3'], '5500000'],
    ]);
    const draft = made.drafts[0]!.request;
    expect(draft).toMatchObject({ type: 'bank_credit', cashAccount: '1121', partyId: parties.A, bankLineId: lines.FT1, legalEntityId: entity, matchedBy: { kind: 'manual' } });
    expect(draft.lines).toEqual([
      { account: '131', amount: '2200000', memo: 'Thu tiền hóa đơn C26T1' },
      { account: '131', amount: '5500000', memo: 'Thu tiền hóa đơn C26T3' },
    ]);
    expect(draft.invoiceAllocations).toEqual([
      { documentId: invoices['1'], amount: '2200000' },
      { documentId: invoices['3'], amount: '5500000' },
    ]);
    const asked = await request(draft);
    ft1ProposalId = asked.proposalId;
    const [kept] = await admin(async (c) => (await c.query<{ status: string }>(`SELECT status FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`, [o.orgId, asked.proposalId])).rows);
    expect(kept?.status).toBe('pending');
    // The line is held by the pending proposal: a second match is refused until it is decided.
    await expect(match([lines.FT1!], parties.A)).rejects.toMatchObject({ code: 'BANK_LINE_PROPOSED', status: 409 });
  });

  it('N-1: two partial transfers close one invoice, one voucher each', async () => {
    const made = await match([lines.FT3!, lines.FT4!], parties.B);
    expect(made).toMatchObject({ mode: 'many_to_one', fit: 'exact' });
    expect(made.allocations).toEqual([
      { bankLineId: lines.FT3, invoiceId: invoices['4'], amount: '1500000' },
      { bankLineId: lines.FT4, invoiceId: invoices['4'], amount: '2500000' },
    ]);
    expect(made.drafts.map((d) => d.request.lines)).toEqual([[{ account: '131', amount: '1500000', memo: 'Thu tiền hóa đơn C26T4' }], [{ account: '131', amount: '2500000', memo: 'Thu tiền hóa đơn C26T4' }]]);
    for (const d of made.drafts) {
      const asked = await request(d.request);
      nToOneProposalIds.push(asked.proposalId);
    }
  });

  it('refuses an allocation over a line or over an invoice, with exact decimal sums', async () => {
    await expect(match([lines.FT7!], parties.B, [{ bankLineId: lines.FT7!, invoiceId: invoices['4']!, amount: '4000001' }])).rejects.toMatchObject({
      code: 'BANK_MULTI_MATCH_INVALID',
      status: 422,
      details: { problems: ['LINE_OVER_ALLOCATED', 'INVOICE_OVER_ALLOCATED'] },
    });
    // Two transfers of 3 000 000 and 2 000 000 cannot both go on B's invoice of 4 000 000.
    expect(await match([lines.FT5!, lines.FT6!], parties.B)).toMatchObject({ fit: 'none', drafts: [] });
    await expect(
      match([lines.FT5!, lines.FT6!], parties.B, [
        { bankLineId: lines.FT5!, invoiceId: invoices['4']!, amount: '3000000' },
        { bankLineId: lines.FT6!, invoiceId: invoices['4']!, amount: '1000001' },
      ]),
    ).rejects.toMatchObject({ code: 'BANK_MULTI_MATCH_INVALID', details: { problems: ['INVOICE_OVER_ALLOCATED'] } });
    // Within the open amount, the rest of a line is kept on 131 as an advance and the voucher still adds up to the line.
    const ok = await match([lines.FT5!, lines.FT6!], parties.B, [
      { bankLineId: lines.FT5!, invoiceId: invoices['4']!, amount: '3000000' },
      { bankLineId: lines.FT6!, invoiceId: invoices['4']!, amount: '1000000' },
    ]);
    expect(ok.fit).toBe('partial');
    expect(ok.unallocated).toEqual([
      { bankLineId: lines.FT5, amount: '0' },
      { bankLineId: lines.FT6, amount: '1000000' },
    ]);
    expect(ok.drafts[1]?.request.lines).toEqual([
      { account: '131', amount: '1000000', memo: 'Thu tiền hóa đơn C26T4' },
      { account: '131', amount: '1000000', memo: 'Khách hàng trả trước, chưa gắn hóa đơn' },
    ]);
  });

  it('refuses lines of two legal entities in one match', async () => {
    await expect(match([lines.FT7!, lines.BR1!], parties.A)).rejects.toMatchObject({ code: 'BANK_MULTI_MATCH_LINES', status: 422, details: { problems: ['MIXED_ENTITY'] } });
  });

  it('never reads another org: its lines and parties are not found', async () => {
    await expect(match([lines.FT7!], parties.A, undefined, other)).rejects.toMatchObject({ code: 'BANK_LINE_NOT_FOUND', status: 404 });
    await expect(match([lines.FT7!], otherParty)).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });
  });

  it('persists 1-N invoiceAllocations so namedReceiptsByDocument keeps invoice #2 open, and reversing restores #1 and #3 (#9193)', async () => {
    await approve(ft1ProposalId);
    // Invoices #1 (2.2M) and #3 (5.5M) were explicitly allocated by FT1: only #2 (3.3M) stays open (not #3 newest-first).
    const next = await match([lines.FT8!], parties.A);
    expect(next.fit).toBe('exact');
    expect(next.invoices.map((i) => [i.number, i.open])).toEqual([['2', '3300000']]);
    expect(next.allocations).toEqual([{ bankLineId: lines.FT8, invoiceId: invoices['2'], amount: '3300000' }]);

    // Reversing the approved voucher restores #1 and #3 as open.
    const [entry] = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT j.id::text AS id
               FROM ludy_finance.cash_voucher v
               JOIN ludy_finance.journal_entry j ON j.org_id = v.org_id AND j.source_type = 'finance.cash_voucher' AND j.source_id = v.id
              WHERE v.org_id = $1 AND v.proposal_id = $2`,
            [o.orgId, ft1ProposalId],
          )
        ).rows,
    );
    const revAsked = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.journal.reverse', input: { entryId: entry?.id, entryDate: '2026-10-05', reason: 'Ghi nhầm phân bổ' } },
      { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await approve(revAsked.proposalId);

    const restored = await match([lines.FT8!], parties.A);
    expect(restored.invoices.map((i) => [i.number, i.open])).toEqual([
      ['1', '2200000'],
      ['2', '3300000'],
      ['3', '5500000'],
    ]);
  });

  it('re-checks invoiceAllocations at approval so two pending proposals cannot double-allocate one invoice (#9193)', async () => {
    const m1 = await match([lines.FT9!], parties.C);
    const m2 = await match([lines.FT10!], parties.C);
    const p1 = await request(m1.drafts[0]!.request);
    const p2 = await request(m2.drafts[0]!.request);

    await approve(p1.proposalId);
    await expect(approve(p2.proposalId)).rejects.toMatchObject({ code: 'INVOICE_ALLOCATION_OVERSETTLED', status: 409 });
  });

  it('approves N-1 partial proposals sequentially when their allocations fit the invoice open amount (#9193)', async () => {
    for (const proposalId of nToOneProposalIds) await approve(proposalId);
    const after = await match([lines.FT7!], parties.B);
    expect(after.fit).toBe('none');
    expect(after.invoices).toEqual([]);
  });

  it('refuses invalid invoiceAllocations at prepare time (#9193)', async () => {
    // Duplicate documentId
    await expect(
      request({
        type: 'cash_receipt',
        date: '2026-10-05',
        cashAccount: '1111',
        partyId: parties.A,
        description: 'Thu trùng hóa đơn',
        lines: [{ account: '131', amount: '2200000' }],
        invoiceAllocations: [
          { documentId: invoices['1']!, amount: '1100000' },
          { documentId: invoices['1']!, amount: '1100000' },
        ],
        legalEntityId: entity,
      }),
    ).rejects.toMatchObject({ code: 'INVOICE_ALLOCATION_INVALID', status: 422, details: { problems: ['DUPLICATE_ALLOCATION'] } });

    // Allocation exceeds 131 control lines
    await expect(
      request({
        type: 'cash_receipt',
        date: '2026-10-05',
        cashAccount: '1111',
        partyId: parties.A,
        description: 'Phân bổ vượt dòng 131',
        lines: [{ account: '131', amount: '1000000' }],
        invoiceAllocations: [{ documentId: invoices['1']!, amount: '2200000' }],
        legalEntityId: entity,
      }),
    ).rejects.toMatchObject({ code: 'INVOICE_ALLOCATION_INVALID', status: 422, details: { problems: ['EXCEEDS_CONTROL_LINES'] } });

    // Invoice from another legal entity (branch)
    await expect(
      request({
        type: 'cash_receipt',
        date: '2026-10-05',
        cashAccount: '1111',
        partyId: parties.A,
        description: 'Phân bổ sai pháp nhân',
        lines: [{ account: '131', amount: '1000000' }],
        invoiceAllocations: [{ documentId: invoices['9']!, amount: '1000000' }],
        legalEntityId: entity,
      }),
    ).rejects.toMatchObject({ code: 'INVOICE_ALLOCATION_INVALID', status: 422, details: { problems: ['UNKNOWN_INVOICE'] } });
  });
});
