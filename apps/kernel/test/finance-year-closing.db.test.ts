// Year-end closing (issue #889), on PostgreSQL 17: a member asks for the closing of a year through
// kernel.proposal.request, an owner approves it (R3, four-eyes, fresh MFA), and the approval posts one general journal
// voucher dated 31/12 that moves classes 5 to 8 to 911 and the result to 4212. Refused: a year closed, not ended or
// with nothing to close, and a proposal the ledger moved past since it was made.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday, type JournalVoucherRequest, type YearEnd } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, type FinancialStatements } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('year-end closing (#889)', () => {
  const dbName = `ludy_test_closing_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string; member: string };
  let customer = '';
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@closing.test`, name: null });

  const ask = (command: string, input: unknown, user = o.member) =>
    rt.execute<{ proposalId: string }>('kernel.proposal.request', { command, input }, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  const close = (year: number) => ask('finance.closing.record', { year });
  // A general journal voucher, asked for and approved at once.
  const post = async (date: string, description: string, lines: JournalVoucherRequest['lines']) =>
    approve((await ask('finance.journal_voucher.record', { date, description, lines })).proposalId);

  async function approve(proposalId: string, user = o.owner) {
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(user), orgId: o.orgId });
    return rt.execute<{ journalEntryId: string; voucherId: string; code: string }>(
      'kernel.proposal.approve',
      { id: proposalId, revision: detail.revision },
      { actor: asMfa(user), orgId: o.orgId },
    );
  }

  // Each account's net balance (debit minus credit) through a day, as the ledger holds it.
  async function balances(to: string) {
    const { rows } = await admin((c) =>
      c.query<{ account_code: string; net: string }>(
        `SELECT l.account_code, (sum(l.debit) - sum(l.credit))::text AS net
           FROM ludy_finance.journal_line l JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
          WHERE l.org_id = $1 AND e.entry_date <= $2 GROUP BY l.account_code`,
        [o.orgId, to],
      ),
    );
    return Object.fromEntries(rows.map((r) => [r.account_code, Number(r.net)]));
  }
  const statements = (period: string) => rt.query<FinancialStatements>('finance.statements.period', { period }, { actor: asUser(o.owner), orgId: o.orgId });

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
    // A second approver, so the owner may approve what the member asked for (P10, four-eyes).
    const second = await person('admin');
    for (const [user, role] of [
      [o.member, 'member'],
      [second, 'admin'],
    ] as const) {
      await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, user, role]));
    }
    const { rows } = await admin((c) =>
      c.query<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, name, tax_code) VALUES ($1, 'Công ty Khách Hàng Mẫu', '0309876546') RETURNING id`, [orgId]),
    );
    customer = String(rows[0]?.id);
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('closes 2025: classes 5 to 8 to 911, the profit to 4212, statements unchanged', async () => {
    await post('2025-03-31', 'Doanh thu bán hàng quý 1', [
      { account: '131', partyId: customer, debit: '10000000', credit: '0' },
      { account: '511', debit: '0', credit: '10000000' },
    ]);
    await post('2025-06-30', 'Lương tháng 6', [
      { account: '6422', debit: '3000000', credit: '0' },
      { account: '334', debit: '0', credit: '3000000' },
    ]);
    await post('2025-07-31', 'Giá vốn hàng bán tháng 7', [
      { account: '632', debit: '2000000', credit: '0' },
      { account: '156', debit: '0', credit: '2000000' },
    ]);
    const before = await statements('2025');

    const { proposalId } = await close(2025);
    const inbox = await rt.query<{ title: string; kind: string; journalVoucher: { date: string; lines: unknown[] } }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(inbox.kind).toBe('finance.journal_voucher');
    expect(inbox.title).toBe('Phiếu kế toán 20.000.000 đ: Kết chuyển xác định kết quả kinh doanh năm 2025');
    expect(inbox.journalVoucher).toMatchObject({
      date: '2025-12-31',
      lines: [
        { account: '511', party: null, debit: '10000000', credit: '0' },
        { account: '911', party: null, debit: '0', credit: '10000000' },
        { account: '911', party: null, debit: '5000000', credit: '0' },
        { account: '632', party: null, debit: '0', credit: '2000000' },
        { account: '6422', party: null, debit: '0', credit: '3000000' },
        { account: '911', party: null, debit: '5000000', credit: '0' },
        { account: '4212', party: null, debit: '0', credit: '5000000' },
      ],
    });
    // Four-eyes: the member who asked cannot approve it.
    await expect(approve(proposalId, o.member)).rejects.toMatchObject({ status: 403 });
    const closed = await approve(proposalId);
    expect(closed.code).toBe('NVK00004');

    const after = await balances('2025-12-31');
    for (const code of ['511', '632', '6422', '911']) expect(after[code]).toBe(0);
    expect(after['4212']).toBe(-5000000);
    const { rows } = await admin((c) => c.query<{ closing_year: number }>('SELECT closing_year FROM ludy_finance.journal_voucher WHERE org_id = $1 AND id = $2', [o.orgId, closed.voucherId]));
    expect(rows).toEqual([{ closing_year: 2025 }]);
    const afterStatements = await statements('2025');
    // B02 leaves the closing entry out and B01 counts 4212 with the unclosed result: neither moves, nor does B03.
    const { b09: beforeB09, ...beforeCore } = before;
    const { b09: afterB09, ...afterCore } = afterStatements;
    expect(afterCore).toEqual(beforeCore);
    // In B09-DNN, closing moves the 5,000,000 profit from unclosed '5-9' into '4212' while equity total stays 5,000,000.
    expect(beforeB09?.equity.rows.find((r) => r.accountCode === '5-9')?.closing).toBe('5000000');
    expect(afterB09?.equity.rows.find((r) => r.accountCode === '5-9')).toBeUndefined();
    expect(afterB09?.equity.rows.find((r) => r.accountCode === '4212')?.closing).toBe('5000000');
    expect(afterB09?.equity.total.closing).toBe('5000000');
  });

  it('refuses a year closed, not ended or with nothing to close', async () => {
    await expect(close(2025)).rejects.toMatchObject({ code: 'YEAR_CLOSED', status: 409 });
    await expect(close(Number(vietnamToday().slice(0, 4)))).rejects.toMatchObject({ code: 'YEAR_NOT_ENDED' });
    await expect(close(2024)).rejects.toMatchObject({ code: 'CLOSING_EMPTY' });
  });

  const closingEntry = async (year: number) =>
    (
      await admin((c) =>
        c.query<{ id: string }>(
          `SELECT e.id FROM ludy_finance.journal_entry e JOIN ludy_finance.journal_voucher v ON v.org_id = e.org_id AND v.id = e.source_id
            WHERE e.org_id = $1 AND e.source_type = 'finance.journal_voucher' AND e.reverses_entry_id IS NULL AND v.closing_year = $2`,
          [o.orgId, year],
        ),
      )
    ).rows.map((r) => r.id);
  const reverse = async (entryId: string | undefined, entryDate: string) => approve((await ask('finance.journal.reverse', { entryId, entryDate, reason: 'Kết chuyển lại' })).proposalId);

  it('refuses a proposal the ledger moved past since it was made', async () => {
    await post('2024-05-31', 'Doanh thu tháng 5', [
      { account: '131', partyId: customer, debit: '1000000', credit: '0' },
      { account: '511', debit: '0', credit: '1000000' },
    ]);
    const stale = await close(2024);
    await post('2024-08-31', 'Chi phí tháng 8', [
      { account: '6422', debit: '400000', credit: '0' },
      { account: '334', debit: '0', credit: '400000' },
    ]);
    await expect(approve(stale.proposalId)).rejects.toMatchObject({ code: 'CLOSING_STALE', status: 409 });
    await approve((await close(2024)).proposalId);
    const after = await balances('2024-12-31');
    expect([after['511'], after['6422'], after['911'], after['4212']]).toEqual([0, 0, 0, -600000]);
  });

  it('keeps a year closed when its closing is reversed later, and opens it when reversed on its last day', async () => {
    const [entry2024] = await closingEntry(2024);
    await reverse(entry2024, '2025-01-05');
    await expect(close(2024)).rejects.toMatchObject({ code: 'YEAR_CLOSED' });

    const [entry2025] = await closingEntry(2025);
    await reverse(entry2025, '2025-12-31');
    // The reversal of the 2024 closing in 2025 brought last year's result back into 2025's balances: it closes with
    // the rest.
    const again = await approve((await close(2025)).proposalId);
    expect(again.code).toMatch(/^NVK\d{5}$/);
    const after = await balances('2025-12-31');
    for (const code of ['511', '632', '6422', '911']) expect(after[code]).toBe(0);
    expect(after['4212']).toBe(-5600000);
  });

  it('closes a non-calendar fiscal year on its last day, honors period locks, and reverses on that day (#1404)', async () => {
    const { orgId } = await createOrg(rt, asUser(o.owner), `Org FY3 ${randomUUID().slice(0, 6)}`);
    for (const [user, role] of [
      [o.member, 'member'],
    ] as const) {
      await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, user, role]));
    }
    const { rows: partyRows } = await admin((c) =>
      c.query<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, name, tax_code) VALUES ($1, 'Khách FY3', '0309876546') RETURNING id`, [orgId]),
    );
    const fyCustomer = String(partyRows[0]?.id);
    await rt.execute(
      'kernel.tax_profile.save',
      { obligations: ['financial_statements', 'cit_finalization'], pitFilingPeriod: null, fiscalYearEndMonth: 3 },
      { actor: asUser(o.owner), orgId, idempotencyKey: randomUUID() },
    );

    const fyAsk = (command: string, input: unknown, user = o.member) =>
      rt.execute<{ proposalId: string }>('kernel.proposal.request', { command, input }, { actor: asUser(user), orgId, idempotencyKey: randomUUID() });
    const fyApprove = async (proposalId: string, user = o.owner) => {
      const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(user), orgId });
      return rt.execute<{ journalEntryId: string; voucherId: string; code: string }>(
        'kernel.proposal.approve',
        { id: proposalId, revision: detail.revision },
        { actor: asMfa(user), orgId },
      );
    };
    const fyPost = async (date: string, description: string, lines: JournalVoucherRequest['lines']) =>
      fyApprove((await fyAsk('finance.journal_voucher.record', { date, description, lines })).proposalId);

    // FY 2026 (2025-04-01..2026-03-31): revenue in June 2025, expense in Feb 2026; April 2026 belongs to FY 2027.
    await fyPost('2025-06-15', 'Doanh thu Q1 NĐ2026', [
      { account: '131', partyId: fyCustomer, debit: '8000000', credit: '0' },
      { account: '511', debit: '0', credit: '8000000' },
    ]);
    await fyPost('2026-02-20', 'Chi phí tháng 2/2026', [
      { account: '6422', debit: '2000000', credit: '0' },
      { account: '334', debit: '0', credit: '2000000' },
    ]);
    await fyPost('2026-04-05', 'Chi phí năm tài chính 2027', [
      { account: '6422', debit: '500000', credit: '0' },
      { account: '334', debit: '0', credit: '500000' },
    ]);

    // Locking through 2025-12-31 still allows closing FY 2026 (dated 2026-03-31).
    await rt.execute('finance.period.lock', { month: '2025-12' }, { actor: asMfa(o.owner), orgId });
    const { proposalId } = await fyAsk('finance.closing.record', { year: 2026 });
    const inbox = await rt.query<{ journalVoucher: { date: string; lines: Array<{ account: string; debit: string; credit: string }> } }>(
      'kernel.inbox.get',
      { id: proposalId },
      { actor: asUser(o.owner), orgId },
    );
    expect(inbox.journalVoucher.date).toBe('2026-03-31');
    expect(inbox.journalVoucher.lines).toEqual([
      { account: '511', party: null, debit: '8000000', credit: '0' },
      { account: '911', party: null, debit: '0', credit: '8000000' },
      { account: '911', party: null, debit: '2000000', credit: '0' },
      { account: '6422', party: null, debit: '0', credit: '2000000' },
      { account: '911', party: null, debit: '6000000', credit: '0' },
      { account: '4212', party: null, debit: '0', credit: '6000000' },
    ]);

    const closed = await fyApprove(proposalId);
    const { rows: closingVoucher } = await admin((c) =>
      c.query<{ closing_year: number; voucher_date: string }>(`SELECT closing_year, voucher_date::text FROM ludy_finance.journal_voucher WHERE org_id = $1 AND id = $2`, [
        orgId,
        closed.voucherId,
      ]),
    );
    expect(closingVoucher).toEqual([{ closing_year: 2026, voucher_date: '2026-03-31' }]);

    // Reversing on 2026-03-31 reopens FY 2026; re-closing succeeds, then reversing on 2026-04-01 leaves FY 2026 closed.
    await fyApprove((await fyAsk('finance.journal.reverse', { entryId: closed.journalEntryId, entryDate: '2026-03-31', reason: 'Đảo ngày cuối năm' })).proposalId);
    const reopened = await fyApprove((await fyAsk('finance.closing.record', { year: 2026 })).proposalId);
    await fyApprove((await fyAsk('finance.journal.reverse', { entryId: reopened.journalEntryId, entryDate: '2026-04-01', reason: 'Đảo kỳ sau' })).proposalId);
    await expect(fyAsk('finance.closing.record', { year: 2026 })).rejects.toMatchObject({ code: 'YEAR_CLOSED', status: 409 });

    // Locking through 2026-03-31 blocks posting a new closing entry for FY 2026.
    await rt.execute('finance.period.lock', { month: '2026-01' }, { actor: asMfa(o.owner), orgId });
    await rt.execute('finance.period.lock', { month: '2026-02' }, { actor: asMfa(o.owner), orgId });
    await rt.execute('finance.period.lock', { month: '2026-03' }, { actor: asMfa(o.owner), orgId });
    await expect(fyAsk('finance.closing.record', { year: 2026 })).rejects.toMatchObject({ code: 'PERIOD_LOCKED', status: 409 });
  });

  it('does not treat a prior calendar-year closing as closing a changed non-calendar fiscal year end (#1404)', async () => {
    const { orgId } = await createOrg(rt, asUser(o.owner), `Org FY Switch ${randomUUID().slice(0, 6)}`);
    await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, o.member, 'member']));
    const { rows: partyRows } = await admin((c) =>
      c.query<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, name, tax_code) VALUES ($1, 'Khách Đổi NĐ', '0309876546') RETURNING id`, [orgId]),
    );
    const pId = String(partyRows[0]?.id);
    const runAsk = (command: string, input: unknown, user = o.member) =>
      rt.execute<{ proposalId: string }>('kernel.proposal.request', { command, input }, { actor: asUser(user), orgId, idempotencyKey: randomUUID() });
    const runApprove = async (proposalId: string, user = o.owner) => {
      const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(user), orgId });
      return rt.execute<{ journalEntryId: string; voucherId: string; code: string }>(
        'kernel.proposal.approve',
        { id: proposalId, revision: detail.revision },
        { actor: asMfa(user), orgId },
      );
    };

    await runApprove(
      (
        await runAsk('finance.journal_voucher.record', {
          date: '2025-02-15',
          description: 'Doanh thu tháng 2/2025',
          lines: [
            { account: '131', partyId: pId, debit: '3000000', credit: '0' },
            { account: '511', debit: '0', credit: '3000000' },
          ],
        })
      ).proposalId,
    );

    // Close 2025 on 2025-12-31 under default calendar fiscal year.
    const calendarClose = await runApprove((await runAsk('finance.closing.record', { year: 2025 })).proposalId);

    // Switch fiscalYearEndMonth to 3: FY 2025 now ends on 2025-03-31, so 2025-12-31 did not close that boundary,
    // and closing 2025-03-31 is refused while the later 2025-12-31 closing remains unreversed (prevents double-closing 4212).
    await rt.execute(
      'kernel.tax_profile.save',
      { obligations: ['financial_statements'], pitFilingPeriod: null, fiscalYearEndMonth: 3 },
      { actor: asUser(o.owner), orgId, idempotencyKey: randomUUID() },
    );
    const checkBefore = await rt.query<{ warnings: string[] }>('finance.statements.htkk_check', { year: 2025 }, { actor: asUser(o.owner), orgId });
    expect(checkBefore.warnings).toContain('YEAR_NOT_CLOSED');
    await expect(runAsk('finance.closing.record', { year: 2025 })).rejects.toMatchObject({ code: 'LATER_YEAR_CLOSED', status: 409, details: { blockingDate: '2025-12-31' } });

    // Reverse the 2025-12-31 closing, then close FY 2025 on 2025-03-31 cleanly with a single 4212 credit of 3,000,000.
    await runApprove((await runAsk('finance.journal.reverse', { entryId: calendarClose.journalEntryId, entryDate: '2025-12-31', reason: 'Đảo để kết chuyển theo niên độ tháng 3' })).proposalId);

    const fyProposal = await runAsk('finance.closing.record', { year: 2025 });
    const fyInbox = await rt.query<{ journalVoucher: { date: string } }>('kernel.inbox.get', { id: fyProposal.proposalId }, { actor: asUser(o.owner), orgId });
    expect(fyInbox.journalVoucher.date).toBe('2025-03-31');
    await runApprove(fyProposal.proposalId);

    const checkAfter = await rt.query<{ warnings: string[] }>('finance.statements.htkk_check', { year: 2025 }, { actor: asUser(o.owner), orgId });
    expect(checkAfter.warnings).not.toContain('YEAR_NOT_CLOSED');
    await expect(runAsk('finance.closing.record', { year: 2025 })).rejects.toMatchObject({ code: 'YEAR_CLOSED', status: 409 });

    const { rows: profitRows } = await admin((c) =>
      c.query<{ net: string }>(
        `SELECT (sum(l.debit) - sum(l.credit))::text AS net
         FROM ludy_finance.journal_line l
         JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
         WHERE l.org_id = $1 AND e.entry_date <= '2025-12-31' AND l.account_code = '4212'`,
        [orgId],
      ),
    );
    expect(new Decimal(profitRows[0]?.net ?? '0').toFixed()).toBe('-3000000');
  });
  it('tells when a closing no longer covers the books: an entry posted into the year after it is not refused, and the checklist and the HTKK check say so until the year is closed again (#6761)', async () => {
    const { orgId } = await createOrg(rt, asUser(o.owner), `Org Stale ${randomUUID().slice(0, 6)}`);
    await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, o.member, 'member']));
    const { rows: partyRows } = await admin((c) =>
      c.query<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, name, tax_code) VALUES ($1, 'Khách Kết Chuyển Muộn', '0309876546') RETURNING id`, [orgId]),
    );
    const staleCustomer = String(partyRows[0]?.id);
    const sAsk = (command: string, input: unknown) =>
      rt.execute<{ proposalId: string }>('kernel.proposal.request', { command, input }, { actor: asUser(o.member), orgId, idempotencyKey: randomUUID() });
    const sApprove = async (proposalId: string) => {
      const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(o.owner), orgId });
      return rt.execute<{ journalEntryId: string; voucherId: string; code: string }>('kernel.proposal.approve', { id: proposalId, revision: detail.revision }, { actor: asMfa(o.owner), orgId });
    };
    const sPost = async (date: string, description: string, lines: JournalVoucherRequest['lines']) => sApprove((await sAsk('finance.journal_voucher.record', { date, description, lines })).proposalId);
    const closingItem = async () => (await rt.query<YearEnd>('finance.year_end', { year: 2025 }, { actor: asUser(o.owner), orgId })).items.find((i) => i.key === 'closing_entry');
    const warnings = async () => (await rt.query<{ warnings: string[] }>('finance.statements.htkk_check', { year: 2025 }, { actor: asUser(o.owner), orgId })).warnings;

    await sPost('2025-03-31', 'Doanh thu quý 1', [
      { account: '131', partyId: staleCustomer, debit: '10000000', credit: '0' },
      { account: '511', debit: '0', credit: '10000000' },
    ]);
    await sPost('2025-06-30', 'Lương tháng 6', [
      { account: '6422', debit: '3000000', credit: '0' },
      { account: '334', debit: '0', credit: '3000000' },
    ]);
    // No closing yet: open, no reason, and the file warns that the year is not closed.
    expect(await closingItem()).toEqual({ key: 'closing_entry', state: 'open', waiting: false, count: 1, due: null });
    expect(await warnings()).toContain('YEAR_NOT_CLOSED');

    // Closed and nothing posted since: done, and neither warning.
    const closed = await sApprove((await sAsk('finance.closing.record', { year: 2025 })).proposalId);
    expect(await closingItem()).toEqual({ key: 'closing_entry', state: 'done', waiting: false, count: 0, due: null });
    const fresh = await warnings();
    expect(fresh).not.toContain('YEAR_NOT_CLOSED');
    expect(fresh).not.toContain('YEAR_CLOSING_STALE');

    // A supplier's December invoice arrives after the closing: it is posted (a late entry is legitimate, nothing is refused), and the closing no longer covers the books.
    await sPost('2025-12-28', 'Chi phí tháng 12 đến muộn', [
      { account: '6422', debit: '400000', credit: '0' },
      { account: '334', debit: '0', credit: '400000' },
    ]);
    expect(await closingItem()).toEqual({ key: 'closing_entry', state: 'open', waiting: false, count: 1, stale: true, due: null });
    const late = await warnings();
    expect(late).toContain('YEAR_CLOSING_STALE');
    expect(late).not.toContain('YEAR_NOT_CLOSED');
    // The year is still closed, so a second closing is refused until the first is reversed.
    await expect(sAsk('finance.closing.record', { year: 2025 })).rejects.toMatchObject({ code: 'YEAR_CLOSED', status: 409 });

    // The two steps: reverse the closing on the year's last day (the year reads as not closed, not stale), then close again from the ledger as it is now.
    await sApprove((await sAsk('finance.journal.reverse', { entryId: closed.journalEntryId, entryDate: '2025-12-31', reason: 'Kết chuyển lại sau bút toán muộn' })).proposalId);
    expect(await closingItem()).toEqual({ key: 'closing_entry', state: 'open', waiting: false, count: 1, due: null });
    const reopened = await warnings();
    expect(reopened).toContain('YEAR_NOT_CLOSED');
    expect(reopened).not.toContain('YEAR_CLOSING_STALE');
    await sApprove((await sAsk('finance.closing.record', { year: 2025 })).proposalId);
    expect(await closingItem()).toEqual({ key: 'closing_entry', state: 'done', waiting: false, count: 0, due: null });
    const current = await warnings();
    expect(current).not.toContain('YEAR_NOT_CLOSED');
    expect(current).not.toContain('YEAR_CLOSING_STALE');
  });
});
