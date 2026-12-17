// General journal vouchers, NVK (issue #888), on PostgreSQL 17: a member asks for one through kernel.proposal.request,
// an owner approves it (R3, four-eyes, fresh MFA), and the approval numbers it NVK00001, NVK00002 ... without gaps and
// posts its entry, which shows in the journal. Refused: an unbalanced voucher, a line on both sides, an unknown or
// inactive account, a payable without its party, a month already locked, and the table written outside the posting.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { JournalVoucherRequest } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('general journal vouchers (#888)', () => {
  const dbName = `ludy_test_nvk_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string; member: string };
  let vendor = '';
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  let adInvoiceSourceMock: any = null;
  const mockAdsInvoicePostingSource = {
    name: 'ads.invoice.posting_source',
    input: z.any(),
    access: ['owner', 'admin', 'member'],
    risk: 'R0',
    handler: async () => {
      if (!adInvoiceSourceMock) throw new Error('Not found');
      return adInvoiceSourceMock;
    }
  } as any;

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@nvk.test`, name: null });

  const request = (input: JournalVoucherRequest, user = o.member) =>
    rt.execute<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.journal_voucher.record', input }, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });

  async function approve(proposalId: string, user = o.owner) {
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(user), orgId: o.orgId });
    return rt.execute<{ journalEntryId: string; voucherId: string; code: string }>(
      'kernel.proposal.approve',
      { id: proposalId, revision: detail.revision },
      { actor: asMfa(user), orgId: o.orgId },
    );
  }

  const accrual = (date = '2026-10-31'): JournalVoucherRequest => ({
    date,
    description: 'Trích trước chi phí điện tháng 10',
    lines: [
      { account: '6422', debit: '1500000', credit: '0', memo: 'Tiền điện văn phòng' },
      { account: '331', partyId: vendor, debit: '0', credit: '1500000' },
    ],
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
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, mockAdsInvoicePostingSource] });

    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    o = { orgId, owner, member: await person('member') };
    // A second approver, so the owner may approve what the member asked for (P10, four-eyes).
    const second = await person('admin');
    for (const [user, role] of [
      [o.member, 'member'],
      [second, 'admin'],
    ] as const) {
      await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, user, role]));
    }
    const { rows } = await admin((c) =>
      c.query<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, name, tax_code) VALUES ($1, 'Công ty Điện lực Mẫu', '0101234564') RETURNING id`, [orgId]),
    );
    vendor = String(rows[0]?.id);
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('posts an approved voucher as NVK00001, then NVK00002, and shows it in the journal', async () => {
    const { proposalId } = await request(accrual());
    const inbox = await rt.query<{ title: string; journalVoucher: unknown; total: string; issueDate: string }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(inbox).toMatchObject({
      title: 'Phiếu kế toán 1.500.000 đ: Trích trước chi phí điện tháng 10',
      total: '1500000',
      issueDate: '2026-10-31',
      journalVoucher: {
        date: '2026-10-31',
        total: '1500000',
        lines: [
          { account: '6422', party: null, debit: '1500000', credit: '0', memo: 'Tiền điện văn phòng' },
          { account: '331', party: { id: vendor, name: 'Công ty Điện lực Mẫu', taxCode: '0101234564' }, debit: '0', credit: '1500000' },
        ],
      },
    });
    // The member asked, so the member cannot approve it (four-eyes).
    await expect(approve(proposalId, o.member)).rejects.toMatchObject({ status: 403 });
    const first = await approve(proposalId);
    expect(first.code).toBe('NVK00001');
    const second = await approve((await request({ ...accrual(), description: 'Khấu hao tháng 10', lines: [
      { account: '6422', debit: '800000', credit: '0' },
      { account: '214', debit: '0', credit: '800000' },
    ] })).proposalId);
    expect(second.code).toBe('NVK00002');

    const journal = await rt.query<Array<{ id: string; description: string; lines: Array<{ accountCode: string; debit: string; credit: string; partyId?: string | null }> }>>(
      'finance.journal.list',
      {},
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const entry = journal.find((e) => e.id === first.journalEntryId);
    expect(entry?.description).toBe('NVK00001 Trích trước chi phí điện tháng 10');
    expect(entry?.lines.map((l) => [l.accountCode, Number(l.debit), Number(l.credit)])).toEqual([
      ['6422', 1500000, 0],
      ['331', 0, 1500000],
    ]);
    const lines = await admin(async (c) => (await c.query('SELECT account_code, party_id, memo FROM ludy_finance.journal_line WHERE entry_id = $1 ORDER BY line_no', [first.journalEntryId])).rows);
    expect(lines).toEqual([
      { account_code: '6422', party_id: null, memo: 'Tiền điện văn phòng' },
      { account_code: '331', party_id: vendor, memo: 'Trích trước chi phí điện tháng 10' },
    ]);
    const vouchers = await admin(async (c) => (await c.query('SELECT number, voucher_date::text AS date, proposal_id FROM ludy_finance.journal_voucher WHERE org_id = $1 ORDER BY number', [o.orgId])).rows);
    expect(vouchers).toEqual([
      { number: 1, date: '2026-10-31', proposal_id: proposalId },
      { number: 2, date: '2026-10-31', proposal_id: expect.any(String) },
    ]);
  });

  it('refuses a voucher that does not balance, has a line on both sides or none, or names no party on a payable', async () => {
    const invalid = (lines: JournalVoucherRequest['lines']) => request({ ...accrual(), lines });
    await expect(invalid([
      { account: '6422', debit: '100', credit: '0' },
      { account: '331', partyId: vendor, debit: '0', credit: '90' },
    ])).rejects.toMatchObject({ code: 'JOURNAL_VOUCHER_INVALID', details: { problems: ['UNBALANCED'] } });
    await expect(invalid([
      { account: '6422', debit: '100', credit: '100' },
      { account: '331', partyId: vendor, debit: '0', credit: '0' },
    ])).rejects.toMatchObject({ code: 'JOURNAL_VOUCHER_INVALID', details: { problems: ['LINE_SIDE'] } });
    await expect(invalid([
      { account: '6422', debit: '100', credit: '0' },
      { account: '331', debit: '0', credit: '100' },
    ])).rejects.toMatchObject({ code: 'JOURNAL_VOUCHER_INVALID', details: { problems: ['PARTY_REQUIRED'] } });
    await expect(invalid([
      { account: '6422', debit: '100', credit: '0' },
      { account: '999', debit: '0', credit: '100' },
    ])).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT' });
    await expect(invalid([
      { account: '6422', debit: '100', credit: '0' },
      { account: '331', partyId: randomUUID(), debit: '0', credit: '100' },
    ])).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND' });
  });

  it('refuses an account deactivated after the request when the proposal is approved', async () => {
    await rt.execute('finance.account.create', { parentCode: '6422', code: '6422.DV', name: 'Dịch vụ' }, { actor: asUser(o.owner), orgId: o.orgId });
    const { proposalId } = await request({ ...accrual(), lines: [
      { account: '6422.DV', debit: '200000', credit: '0' },
      { account: '331', partyId: vendor, debit: '0', credit: '200000' },
    ] });
    await rt.execute('finance.account.update', { code: '6422.DV', active: false }, { actor: asUser(o.owner), orgId: o.orgId });
    await expect(approve(proposalId)).rejects.toMatchObject({ code: 'ACCOUNT_INACTIVE' });
  });

  it('refuses a date in a locked month when asked for, and nothing is numbered for it', async () => {
    await rt.execute('finance.period.lock', { month: '2026-08' }, { actor: asMfa(o.owner), orgId: o.orgId });
    await expect(request(accrual('2026-08-20'))).rejects.toMatchObject({ code: 'PERIOD_LOCKED', status: 409, details: { lockedThrough: '2026-08-31', entryDate: '2026-08-20' } });
    const { rows } = await admin((c) => c.query('SELECT count(*)::int AS n FROM ludy_finance.journal_voucher WHERE org_id = $1', [o.orgId]));
    expect(rows).toEqual([{ n: 2 }]);
  });

  it('keeps the table append-only and posted only with its entry', async () => {
    // Even the owner of the table cannot change a voucher.
    await expect(admin((c) => c.query(`UPDATE ludy_finance.journal_voucher SET description = 'x' WHERE org_id = $1`, [o.orgId]))).rejects.toThrow();
    // A voucher without its journal entry is refused at commit, whoever writes it.
    await expect(
      admin(async (c) => {
        await c.query('BEGIN');
        await c.query(`INSERT INTO ludy_finance.journal_voucher (org_id, voucher_date, description) VALUES ($1, '2026-10-31', 'no entry')`, [o.orgId]);
        await c.query('COMMIT');
      }),
    ).rejects.toThrow(/must be posted as a journal entry dated 2026-10-31/);
  });
  it('requires explicit supplierPartyId, converts foreign currency via decimal string rate, and refuses duplicates (Refs #9174, #9521, #9564)', async () => {
    // Create a Meta party in the org; server must NEVER silently name-match it when supplierPartyId is omitted.
    const metaPartyId = randomUUID();
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'Meta Platforms')`, [o.orgId, metaPartyId]);
    });

    const adInvoiceId = randomUUID();
    adInvoiceSourceMock = {
      currency: 'VND',
      amount: '500000',
      legalEntityId: null,
      provider: 'meta_ads',
      expenseAccountCode: '6421',
      externalInvoiceId: 'INV-9174',
      month: '2026-10',
      issueDate: '2026-10-31',
      invoiceType: 'invoice',
    };

    // Omitting supplierPartyId must fail with PARTY_REQUIRED (422) rather than fuzzy-matching 'Meta Platforms'.
    await expect(request({ adInvoicePosting: { adInvoiceId } } as any)).rejects.toMatchObject({ code: 'PARTY_REQUIRED', status: 422 });

    // A supplierPartyId that does not belong to ctx.orgId must fail with PARTY_NOT_FOUND (404).
    await expect(request({ adInvoicePosting: { adInvoiceId, supplierPartyId: randomUUID() } } as any)).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    // Explicit supplierPartyId succeeds and posts TK 331 against the confirmed party.
    const req = await request({ adInvoicePosting: { adInvoiceId, supplierPartyId: metaPartyId } } as any);
    const approved = await approve(req.proposalId);
    expect(approved.code).toMatch(/^NVK00\d+$/);

    const linkRows = await admin(async (c) => (await c.query('SELECT journal_voucher_id FROM ludy_finance.ad_invoice_posting WHERE org_id = $1 AND ad_invoice_id = $2', [o.orgId, adInvoiceId])).rows);
    expect(linkRows[0]?.journal_voucher_id).toBe(approved.voucherId);

    const lines = await admin(async (c) => (await c.query('SELECT account_code, party_id, debit::text, credit::text FROM ludy_finance.journal_line WHERE entry_id = $1 ORDER BY debit DESC', [approved.journalEntryId])).rows);
    expect(lines).toEqual([
      { account_code: '6421', party_id: null, debit: '500000.0000', credit: '0.0000' },
      { account_code: '331', party_id: metaPartyId, debit: '0.0000', credit: '500000.0000' },
    ]);

    await expect(request({ adInvoicePosting: { adInvoiceId, supplierPartyId: metaPartyId } } as any)).rejects.toMatchObject({ code: 'AD_INVOICE_ALREADY_POSTED' });

    // Foreign-currency ad invoice converts amount * decimal-string rate with ROUND_HALF_UP.
    const fxInvoiceId = randomUUID();
    adInvoiceSourceMock = {
      currency: 'USD',
      amount: '100',
      legalEntityId: null,
      provider: 'meta_ads',
      expenseAccountCode: '6421',
      externalInvoiceId: 'INV-9564-USD',
      month: '2026-10',
      issueDate: '2026-10-31',
      invoiceType: 'invoice',
    };
    await expect(request({ adInvoicePosting: { adInvoiceId: fxInvoiceId, supplierPartyId: metaPartyId } } as any)).rejects.toMatchObject({ code: 'AD_INVOICE_RATE_REQUIRED', status: 422 });
    const fxReq = await request({ adInvoicePosting: { adInvoiceId: fxInvoiceId, supplierPartyId: metaPartyId, rate: '25400.5' } } as any);
    const fxApproved = await approve(fxReq.proposalId);
    const fxLines = await admin(async (c) => (await c.query('SELECT account_code, party_id, debit::text, credit::text FROM ludy_finance.journal_line WHERE entry_id = $1 ORDER BY debit DESC', [fxApproved.journalEntryId])).rows);
    expect(fxLines).toEqual([
      { account_code: '6421', party_id: null, debit: '2540050.0000', credit: '0.0000' },
      { account_code: '331', party_id: metaPartyId, debit: '0.0000', credit: '2540050.0000' },
    ]);
  });

  it('picks effective-dated default expense account (6421 under TT133 vs 6418 under TT99) via booksOn() (Refs #9671)', async () => {
    const switchOwner = await person('switch-owner');
    const { orgId: switchOrgId } = await createOrg(rt, asUser(switchOwner), `Switch Org ${randomUUID().slice(0, 6)}`);
    const supplierId = randomUUID();

    await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`, [switchOrgId]);
      const leId = rows[0]!.id;
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'Google Asia Pacific')`, [switchOrgId, supplierId]);
      await c.query(
        `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt133', '2026.1', '2026-01-01'), ($1, $2, 'tt99', '2026.1', '2027-01-01')`,
        [switchOrgId, leId],
      );
    });

    const requestInSwitchOrg = (adInvoiceId: string) =>
      rt.execute<{ proposalId: string }>(
        'kernel.proposal.request',
        { command: 'finance.journal_voucher.record', input: { adInvoicePosting: { adInvoiceId, supplierPartyId: supplierId } } },
        { actor: asUser(switchOwner), orgId: switchOrgId, idempotencyKey: randomUUID() },
      );

    const approveInSwitchOrg = async (proposalId: string) => {
      const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(switchOwner), orgId: switchOrgId });
      return rt.execute<{ journalEntryId: string; voucherId: string; code: string }>(
        'kernel.proposal.approve',
        { id: proposalId, revision: detail.revision },
        { actor: asMfa(switchOwner), orgId: switchOrgId },
      );
    };

    // Before 2027-01-01 switch: TT133 -> default expense account 6421
    const preSwitchInvoiceId = randomUUID();
    adInvoiceSourceMock = {
      currency: 'VND',
      amount: '400000',
      legalEntityId: null,
      provider: 'google_ads',
      expenseAccountCode: null,
      externalInvoiceId: 'INV-PRE-TT99',
      month: '2026-12',
      issueDate: '2026-12-15',
      invoiceType: 'invoice',
    };
    const preReq = await requestInSwitchOrg(preSwitchInvoiceId);
    const preApproved = await approveInSwitchOrg(preReq.proposalId);
    const preLines = await admin(async (c) => (await c.query('SELECT account_code, debit::text, credit::text FROM ludy_finance.journal_line WHERE entry_id = $1 ORDER BY debit DESC', [preApproved.journalEntryId])).rows);
    expect(preLines).toEqual([
      { account_code: '6421', debit: '400000.0000', credit: '0.0000' },
      { account_code: '331', debit: '0.0000', credit: '400000.0000' },
    ]);

    // On/after 2027-01-01 switch: TT99 -> default expense account 6418
    const postSwitchInvoiceId = randomUUID();
    adInvoiceSourceMock = {
      currency: 'VND',
      amount: '600000',
      legalEntityId: null,
      provider: 'google_ads',
      expenseAccountCode: null,
      externalInvoiceId: 'INV-POST-TT99',
      month: '2027-01',
      issueDate: '2027-01-15',
      invoiceType: 'invoice',
    };
    const postReq = await requestInSwitchOrg(postSwitchInvoiceId);
    const postApproved = await approveInSwitchOrg(postReq.proposalId);
    const postLines = await admin(async (c) => (await c.query('SELECT account_code, debit::text, credit::text FROM ludy_finance.journal_line WHERE entry_id = $1 ORDER BY debit DESC', [postApproved.journalEntryId])).rows);
    expect(postLines).toEqual([
      { account_code: '6418', debit: '600000.0000', credit: '0.0000' },
      { account_code: '331', debit: '0.0000', credit: '600000.0000' },
    ]);
  });
});
