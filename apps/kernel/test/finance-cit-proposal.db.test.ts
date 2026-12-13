// SPDX-License-Identifier: AGPL-3.0-only
// The year-end CIT entry (#6710, slice 2) on PostgreSQL 17: a member asks for it through kernel.proposal.request with the voucher command and {cit: {year}}, the server builds Dr the CIT expense account of the books (821
// under Circular 133, 82111 under Circular 99) / Cr 3334 dated 31 December from the year's estimate less the credits already on 3334 (entries a reversal undid do not count), an owner approves it (R3, four-eyes, fresh MFA)
// and the approval posts one general journal voucher. Refused: a second entry or request for an entity and year, a year not ended, a year closed to 911, a year with nothing to book, a locked period, a household, a stale
// amount and a voucher made by hand with the key. Nothing changes in the database: the command is the voucher's own. The rules are unit-tested in modules/finance/test/cit-proposal.test.ts.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database (CI only: a run without it is skipped, not passed).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { FinanceCitEstimate } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const VOUCHER = 'finance.journal_voucher.record';

suite('the year-end CIT entry (#6710 slice 2)', () => {
  const dbName = `ludy_test_cit_proposal_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let orgId = '';
  let owner = '';
  let member = '';
  let main = '';
  const ids: Record<string, string> = {};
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

  // A balanced entry of one entity, written by the database owner (the triggers fire as for any writer); returns its id.
  async function entry(entity: string, date: string, lines: Array<[string, number, number]>, description = 'Bút toán thử', source = 'finance.journal_voucher'): Promise<string> {
    return admin(async (a) => {
      await a.query('BEGIN');
      try {
        const id = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $5, $6, $3, $4) RETURNING id`,
            [orgId, date, randomUUID(), entity, description, source],
          )
        ).rows[0]?.id as string;
        let no = 1;
        for (const [account, debit, credit] of lines) {
          await a.query('INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, $3, $4, $5, $6)', [orgId, id, no++, account, debit, credit]);
        }
        await a.query('COMMIT');
        return id;
      } catch (error) {
        await a.query('ROLLBACK');
        throw error;
      }
    });
  }
  // A year of 2025: sales of 1,000,000,000 and a cost of 400,000,000, a profit of 600,000,000 (20% when the prior year is not known: 120,000,000).
  async function profitableYear(entity: string, sales = '5111', cost = '6422') {
    await entry(entity, '2025-03-10', [['131', 1000000000, 0], [sales, 0, 1000000000]]);
    await entry(entity, '2025-04-10', [[cost, 400000000, 0], ['331', 0, 400000000]]);
  }

  const ask = (input: unknown, user = member) => rt.execute<{ proposalId: string }>('kernel.proposal.request', { command: VOUCHER, input }, { actor: asUser(user), orgId, idempotencyKey: randomUUID() });
  const askCit = (entity: string, year = 2025, user = member) => ask({ cit: { year, legalEntityId: entity } }, user);
  const detail = (proposalId: string) =>
    rt.query<{ revision: number; title: string; journalVoucher: { date: string; description: string; total: string; lines: Array<{ account: string; party: unknown; debit: string; credit: string }> } }>(
      'kernel.inbox.get',
      { id: proposalId },
      { actor: asUser(owner), orgId },
    );
  async function approve(proposalId: string, user = owner) {
    const d = await detail(proposalId);
    return rt.execute<{ journalEntryId: string; voucherId: string; code: string }>('kernel.proposal.approve', { id: proposalId, revision: d.revision }, { actor: asMfa(user), orgId });
  }
  const reject = (proposalId: string) => rt.execute('kernel.proposal.reject', { id: proposalId }, { actor: asUser(owner), orgId });
  const estimate = (entity: string, quarter = '2025-Q4') => rt.query<FinanceCitEstimate>('finance.cit.estimate', { quarter, legalEntityId: entity }, { actor: asUser(owner), orgId });
  const net = async (entity: string, account: string) =>
    admin(async (a) =>
      Number(
        (
          await a.query<{ n: string | null }>(
            `SELECT (sum(l.debit) - sum(l.credit))::text AS n FROM ludy_finance.journal_line l WHERE l.org_id = $1 AND l.legal_entity_id = $2 AND l.account_code = $3`,
            [orgId, entity, account],
          )
        ).rows[0]?.n ?? '0',
      ),
    );
  const countsOfTables = () =>
    admin(async (a) => ({
      vouchers: (await a.query<{ n: string }>('SELECT count(*) AS n FROM ludy_finance.journal_voucher')).rows[0]?.n,
      proposals: (await a.query<{ n: string }>('SELECT count(*) AS n FROM ludy_kernel.proposal')).rows[0]?.n,
    }));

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
    const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@cit-proposal.test`, name: null });
    owner = await person('owner');
    member = await person('member');
    const second = await person('admin');
    ({ orgId } = await createOrg(rt, asUser(owner), 'Đề xuất thuế TNDN'));
    await admin(async (a) => {
      main = (await a.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string;
      const entity = async (name: string, kind = 'company') =>
        (await a.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, $2, $3, $4) RETURNING id`, [orgId, name, kind, owner])).rows[0]?.id as string;
      for (const name of ['tt99', 'pending', 'stale', 'forged', 'closed', 'loss', 'part', 'locked', 'trueup', 'tagcash', 'raceCit', 'priorClosed', 'racePrior']) {
        ids[name] = await entity(`Công ty ${name}`);
      }
      ids.home = await entity('Hộ kinh doanh', 'household');
      // Two approvers besides the member who asks, so the owner may approve what the member asked for (four-eyes).
      await a.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'admin')`, [orgId, member, second]);
      // The TT99 company keeps its books under TT99 from the start of 2025, set before it has any entry.
      await a.query(`INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt99', '2026.1', '2025-01-01')`, [orgId, ids.tt99]);
    });
    await profitableYear(main);
    await profitableYear(ids.tt99!, '511', '6421');
    for (const name of ['pending', 'stale', 'forged', 'closed', 'part', 'raceCit', 'priorClosed', 'racePrior']) await profitableYear(ids[name]!);
    // A loss: 100,000,000 of sales against 400,000,000 of cost.
    await entry(ids.loss!, '2025-03-10', [['131', 100000000, 0], ['5111', 0, 100000000]]);
    await entry(ids.loss!, '2025-04-10', [['6422', 400000000, 0], ['331', 0, 400000000]]);
    // 100,000,000 already credited to 3334 in 2025 (a CIT expense booked by hand, with no key): 20,000,000 is left to book.
    await entry(ids.part!, '2025-12-31', [['821', 100000000, 0], ['3334', 0, 100000000]]);
    // The locked company's books begin in December 2025, and December is locked.
    await entry(ids.locked!, '2025-12-05', [['131', 1000000000, 0], ['5111', 0, 1000000000]]);
    await entry(ids.locked!, '2025-12-10', [['6422', 400000000, 0], ['331', 0, 400000000]]);
    await rt.execute('finance.period.lock', { month: '2025-12', legalEntityId: ids.locked }, { actor: asMfa(owner), orgId });
    // The company that corrects a prior year's tax: 1,000,000,000 of sales in the first quarter of 2026 and no books before (the standard 20% applies: 200,000,000 estimated).
    await entry(ids.trueup!, '2026-02-10', [['131', 1000000000, 0], ['5111', 0, 1000000000]]);
    // A company with a 3334 credit on a cash voucher whose description holds the tag by chance: it is no true-up, so the year's estimate still counts it as accrued.
    await entry(ids.tagcash!, '2026-02-10', [['131', 1000000000, 0], ['5111', 0, 1000000000]]);
    await entry(ids.tagcash!, '2026-03-10', [['1111', 5000000, 0], ['3334', 0, 5000000]], 'NTM00001 Hoàn thuế [cit-prior:2025]', 'finance.cash_voucher');
    await entry(ids.home!, '2025-04-10', [['111', 600000, 0], ['511', 0, 600000]]);
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('builds Dr 821 / Cr 3334 dated 31 December from the estimate, which the owner approves and the ledger holds', async () => {
    const before = await estimate(main);
    expect(before).toMatchObject({ profitYtd: '600000000', estimateYtd: '120000000', toBook: '120000000', quarterEnded: true });
    const { proposalId } = await askCit(main);
    const d = await detail(proposalId);
    expect(d.title).toBe('Phiếu kế toán 120.000.000 đ: Chi phí thuế TNDN năm 2025, ước tính [cit:2025]');
    expect(d.journalVoucher).toMatchObject({
      date: '2025-12-31',
      description: 'Chi phí thuế TNDN năm 2025, ước tính [cit:2025]',
      total: '120000000',
      lines: [
        { account: '821', party: null, debit: '120000000', credit: '0' },
        { account: '3334', party: null, debit: '0', credit: '120000000' },
      ],
    });
    // Four-eyes: the member who asked cannot approve it.
    await expect(approve(proposalId, member)).rejects.toMatchObject({ status: 403 });
    const posted = await approve(proposalId);
    expect(posted.code).toMatch(/^NVK\d{5}$/);
    expect(await net(main, '821')).toBe(120000000);
    expect(await net(main, '3334')).toBe(-120000000);
    // The CIT expense is not part of the profit before tax, and the credit now covers the estimate: nothing is left to book.
    const after = await estimate(main);
    expect(after).toMatchObject({ profitYtd: '600000000', estimateYtd: '120000000', toBook: '0', booked: { debit: '0', credit: '120000000', balance: '120000000', priorYearTrueUps: '0' } });
  });

  it('refuses a second request while the entry stands, and lets a corrected one be proposed once it is reversed', async () => {
    await expect(askCit(main)).rejects.toMatchObject({ code: 'CIT_ENTRY_STANDS', status: 409 });
    const standing = await admin(async (a) =>
      (await a.query<{ id: string }>(`SELECT id FROM ludy_finance.journal_entry WHERE org_id = $1 AND legal_entity_id = $2 AND description LIKE '%[cit:2025]%' AND reverses_entry_id IS NULL`, [orgId, main])).rows[0]?.id as string,
    );
    const reversal = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.journal.reverse', input: { entryId: standing, entryDate: '2026-01-05', reason: 'Lập lại bút toán thuế TNDN' } },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );
    await approve(reversal.proposalId);
    // The reversal is dated in 2026, but the entry it undoes is no longer an accrual: the year has 120,000,000 to book again.
    expect((await estimate(main)).toBook).toBe('120000000');
    const again = await askCit(main);
    expect((await detail(again.proposalId)).journalVoucher.total).toBe('120000000');
    await approve(again.proposalId);
    expect(await net(main, '3334')).toBe(-120000000);
  });

  it('refuses a second request while one waits for approval, and takes a rejected one as none', async () => {
    const first = await askCit(ids.pending!);
    await expect(askCit(ids.pending!)).rejects.toMatchObject({ code: 'CIT_PROPOSAL_PENDING', status: 409 });
    await reject(first.proposalId);
    const second = await askCit(ids.pending!);
    expect(second.proposalId).not.toBe(first.proposalId);
  });

  it('books 82111 under Circular 99 and 821 under Circular 133', async () => {
    const { proposalId } = await askCit(ids.tt99!);
    const d = await detail(proposalId);
    expect(d.journalVoucher.lines.map((l) => l.account)).toEqual(['82111', '3334']);
    expect(d.journalVoucher.total).toBe('120000000');
    await approve(proposalId);
    expect(await net(ids.tt99!, '82111')).toBe(120000000);
  });

  it('books only what 3334 does not already hold as credits of the year', async () => {
    const { proposalId } = await askCit(ids.part!);
    const d = await detail(proposalId);
    expect(d.journalVoucher.total).toBe('20000000');
    expect(d.journalVoucher.lines).toMatchObject([
      { account: '821', debit: '20000000', credit: '0' },
      { account: '3334', debit: '0', credit: '20000000' },
    ]);
  });

  it('refuses a year with nothing to book (a loss), a year not ended, a year before the table and a household', async () => {
    await expect(askCit(ids.loss!)).rejects.toMatchObject({ code: 'CIT_NOTHING_TO_BOOK', status: 422 });
    await expect(askCit(main, 2099)).rejects.toMatchObject({ code: 'CIT_YEAR_NOT_ENDED', status: 422 });
    await expect(askCit(main, 2024)).rejects.toMatchObject({ status: 422 });
    await expect(askCit(ids.home!)).rejects.toMatchObject({ code: 'CIT_NOT_FOR_COMPANY', status: 422 });
  });

  it('builds the correction of a prior year from the form request, which the year\'s estimate leaves out, and refuses a tag typed by hand', async () => {
    const entity = ids.trueup!;
    const { proposalId } = await ask({ citTrueUp: { year: 2025, amount: '7000000', date: '2026-03-15', legalEntityId: entity } });
    const d = await detail(proposalId);
    expect(d.journalVoucher).toMatchObject({
      date: '2026-03-15',
      description: 'Điều chỉnh thuế TNDN của năm 2025, ghi bổ sung [cit-prior:2025]',
      total: '7000000',
      lines: [
        { account: '821', party: null, debit: '7000000', credit: '0' },
        { account: '3334', party: null, debit: '0', credit: '7000000' },
      ],
    });
    await approve(proposalId);
    expect(await net(entity, '3334')).toBe(-7000000);
    // 3334 holds the credit, but the year's estimate (200,000,000) does not count it as accrued: nothing of it is taken off what is to book.
    const q1 = await estimate(entity, '2026-Q1');
    expect(q1).toMatchObject({ estimateYtd: '200000000', toBook: '200000000', booked: { credit: '7000000', priorYearTrueUps: '7000000' } });
    // A tag typed on a voucher of one's own would take its credit out of the accrual: it is refused, at the request.
    const typed = { date: '2026-03-16', description: 'Điều chỉnh gõ tay [cit-prior:2025]', legalEntityId: entity, lines: [{ account: '821', debit: '1000', credit: '0' }, { account: '3334', debit: '0', credit: '1000' }] };
    await expect(ask(typed)).rejects.toMatchObject({ code: 'CIT_PRIOR_TAG_RESERVED', status: 422 });
    // The same description with the amount as built still needs the year after the tag's year: a tag of the year of the date is refused too.
    await expect(ask({ ...typed, date: '2025-12-20', description: 'Điều chỉnh thuế TNDN của năm 2025, ghi bổ sung [cit-prior:2025]' })).rejects.toMatchObject({ code: 'CIT_PRIOR_TAG_RESERVED' });
  });

  it('counts the tag only on a general journal voucher: a cash voucher that holds the text is still an accrual of the year', async () => {
    const q1 = await estimate(ids.tagcash!, '2026-Q1');
    expect(q1.booked).toMatchObject({ credit: '5000000', priorYearTrueUps: '0' });
    expect(q1.toBook).toBe('195000000');
  });

  it('refuses a correction dated in the year it corrects, in a household and with an amount that is not a whole amount above zero', async () => {
    await expect(ask({ citTrueUp: { year: 2026, amount: '1000', date: '2026-03-15', legalEntityId: ids.trueup } })).rejects.toMatchObject({ code: 'CIT_TRUE_UP_YEAR', status: 422 });
    await expect(ask({ citTrueUp: { year: 2025, amount: '1000', legalEntityId: ids.home } })).rejects.toMatchObject({ code: 'CIT_NOT_FOR_COMPANY', status: 422 });
    await expect(ask({ citTrueUp: { year: 2025, amount: '0', legalEntityId: ids.trueup } })).rejects.toMatchObject({ status: 422 });
    await expect(ask({ citTrueUp: { year: 2025, amount: '10.5', legalEntityId: ids.trueup } })).rejects.toMatchObject({ status: 422 });
  });

  it('refuses a locked period', async () => {
    await expect(askCit(ids.locked!)).rejects.toMatchObject({ code: 'PERIOD_LOCKED', status: 409 });
  });

  it('refuses a year already closed to 911, since an entry made after the closing would never reach it', async () => {
    const closing = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.closing.record', input: { year: 2025, legalEntityId: ids.closed } },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );
    await approve(closing.proposalId);
    await expect(askCit(ids.closed!)).rejects.toMatchObject({ code: 'CIT_YEAR_CLOSED', status: 409 });
    // A correction of an earlier year dated in the closed year would never reach the closing either.
    await expect(ask({ citTrueUp: { year: 2024, amount: '1000', date: '2025-12-20', legalEntityId: ids.closed } })).rejects.toMatchObject({ code: 'CIT_YEAR_CLOSED', status: 409 });
  });

  it('refuses at approval an amount the books moved past since the proposal was made', async () => {
    const { proposalId } = await askCit(ids.stale!);
    // 100,000,000 more of sales in 2025 after the proposal: the estimate is now 140,000,000.
    await entry(ids.stale!, '2025-06-10', [['131', 100000000, 0], ['5111', 0, 100000000]]);
    await expect(approve(proposalId)).rejects.toMatchObject({ code: 'CIT_STALE', status: 409 });
    expect(await net(ids.stale!, '821')).toBe(0);
  });

  it('refuses at approval a voucher made by hand with the key and another amount', async () => {
    const { proposalId } = await ask({
      date: '2025-12-31',
      description: 'Chi phí thuế TNDN năm 2025, ước tính [cit:2025]',
      legalEntityId: ids.forged,
      lines: [
        { account: '821', debit: '100000000', credit: '0' },
        { account: '3334', debit: '0', credit: '100000000' },
      ],
    });
    await expect(approve(proposalId)).rejects.toMatchObject({ code: 'CIT_STALE', status: 409 });
    expect(await net(ids.forged!, '821')).toBe(0);
  });

  it('refuses the entry of an entity whose fiscal year does not end on 31 December, and says the worksheet reads calendar years', async () => {
    // Its own org: an org that keeps Circular 99 books cannot change the month its fiscal year ends (the tax profile's guard), and this file's main org has a TT99 company.
    const { orgId: fy } = await createOrg(rt, asUser(owner), `Năm tài chính ${randomUUID().slice(0, 6)}`);
    const entity = (await admin(async (a) => (await a.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [fy])).rows[0]?.id)) as string;
    const asked = (year: number) => rt.execute('kernel.proposal.request', { command: VOUCHER, input: { cit: { year, legalEntityId: entity } } }, { actor: asUser(owner), orgId: fy, idempotencyKey: randomUUID() });
    const read = () => rt.query<FinanceCitEstimate>('finance.cit.estimate', { quarter: '2025-Q4', legalEntityId: entity }, { actor: asUser(owner), orgId: fy });
    expect((await read()).calendarYear).toBe(true);
    await rt.execute('kernel.tax_profile.save', { obligations: ['financial_statements'], pitFilingPeriod: null, fiscalYearEndMonth: 3 }, { actor: asUser(owner), orgId: fy, idempotencyKey: randomUUID() });
    expect((await read()).calendarYear).toBe(false);
    // Refused before anything else is read, so an entity with no books at all gets the fiscal-year refusal.
    await expect(asked(2025)).rejects.toMatchObject({ code: 'CIT_FISCAL_YEAR', status: 422 });
  });

  it('serializes concurrent [cit:<year>] approval with finance.closing.record so TK 821 cannot post into a closed year (#8547)', async () => {
    const entity = ids.raceCit!;
    const cit = await askCit(entity, 2025);
    const closing = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.closing.record', input: { year: 2025, legalEntityId: entity } },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );
    const [citRes, closeRes] = await Promise.allSettled([approve(cit.proposalId), approve(closing.proposalId)]);
    const outcomes = [citRes.status, closeRes.status];
    expect(outcomes.filter((s) => s === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((s) => s === 'rejected')).toHaveLength(1);
    if (citRes.status === 'rejected') {
      expect(citRes.reason).toMatchObject({ code: 'CIT_YEAR_CLOSED', status: 409 });
      expect(await net(entity, '821')).toBe(0);
    } else {
      expect(closeRes.status).toBe('rejected');
      expect((closeRes as PromiseRejectedResult).reason).toMatchObject({ code: 'CLOSING_STALE', status: 409 });
      expect(await net(entity, '821')).toBe(120000000);
    }
  });

  it('refuses [cit-prior:<year>] approval after year close and serializes concurrent [cit-prior:<year>] with finance.closing.record (#8547)', async () => {
    // 1. Prepared before close, approved after close -> 409 CIT_YEAR_CLOSED.
    const entity = ids.priorClosed!;
    const prior = await ask({ citTrueUp: { year: 2024, amount: '5000000', date: '2025-12-20', legalEntityId: entity } });
    const closing = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.closing.record', input: { year: 2025, legalEntityId: entity } },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );
    await approve(closing.proposalId);
    await expect(approve(prior.proposalId)).rejects.toMatchObject({ code: 'CIT_YEAR_CLOSED', status: 409 });
    expect(await net(entity, '821')).toBe(0);

    // 2. Concurrent [cit-prior:2024] approval vs finance.closing.record for 2025 -> exactly one succeeds.
    const raceEntity = ids.racePrior!;
    const racePrior = await ask({ citTrueUp: { year: 2024, amount: '5000000', date: '2025-12-20', legalEntityId: raceEntity } });
    const raceClose = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.closing.record', input: { year: 2025, legalEntityId: raceEntity } },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );
    const [priorRes, closeRes] = await Promise.allSettled([approve(racePrior.proposalId), approve(raceClose.proposalId)]);
    expect([priorRes.status, closeRes.status].filter((s) => s === 'fulfilled')).toHaveLength(1);
    if (priorRes.status === 'rejected') {
      expect(priorRes.reason).toMatchObject({ code: 'CIT_YEAR_CLOSED', status: 409 });
      expect(await net(raceEntity, '821')).toBe(0);
    } else {
      expect(closeRes.status).toBe('rejected');
      expect((closeRes as PromiseRejectedResult).reason).toMatchObject({ code: 'CLOSING_STALE', status: 409 });
      expect(await net(raceEntity, '821')).toBe(5000000);
    }
  });

  it('re-checks isClosed using the entity fiscal year end month for [cit-prior:<year>] on non-calendar fiscal years (#8547)', async () => {
    const { orgId: fyOrg } = await createOrg(rt, asUser(owner), `Năm tài chính T3 ${randomUUID().slice(0, 6)}`);
    const fyEntity = (await admin(async (a) => {
      await a.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [fyOrg, member]);
      return (await a.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [fyOrg])).rows[0]?.id;
    })) as string;
    await rt.execute('kernel.tax_profile.save', { obligations: ['financial_statements'], pitFilingPeriod: null, fiscalYearEndMonth: 3 }, { actor: asUser(owner), orgId: fyOrg, idempotencyKey: randomUUID() });
    // Post revenue in FY 2025 (2024-04-01 .. 2025-03-31) on 2024-06-10.
    await admin(async (a) => {
      await a.query('BEGIN');
      try {
        const eid = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, '2024-06-10', 'Doanh thu FY25', 'finance.journal_voucher', $2, $3) RETURNING id`,
            [fyOrg, randomUUID(), fyEntity],
          )
        ).rows[0]?.id as string;
        await a.query('INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, 1, $3, 100000000, 0), ($1, $2, 2, $4, 0, 100000000)', [fyOrg, eid, '131', '5111']);
        await a.query('COMMIT');
      } catch (err) {
        await a.query('ROLLBACK');
        throw err;
      }
    });
    // Prepare [cit-prior:2023] dated 2024-06-15 (calendar year 2024, but fiscal year 2025 under endMonth=3) while FY 2025 is still open.
    const prior = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: VOUCHER, input: { citTrueUp: { year: 2023, amount: '3000000', date: '2024-06-15', legalEntityId: fyEntity } } },
      { actor: asUser(member), orgId: fyOrg, idempotencyKey: randomUUID() },
    );
    // Close FY 2025 (ending 2025-03-31).
    const closing = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.closing.record', input: { year: 2025, legalEntityId: fyEntity } },
      { actor: asUser(member), orgId: fyOrg, idempotencyKey: randomUUID() },
    );
    const closingDetail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: closing.proposalId }, { actor: asUser(owner), orgId: fyOrg });
    await rt.execute('kernel.proposal.approve', { id: closing.proposalId, revision: closingDetail.revision }, { actor: asMfa(owner), orgId: fyOrg });

    // Approving the earlier [cit-prior:2023] dated 2024-06-15 must fail with CIT_YEAR_CLOSED (FY 2025 is closed).
    const priorDetail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: prior.proposalId }, { actor: asUser(owner), orgId: fyOrg });
    await expect(
      rt.execute('kernel.proposal.approve', { id: prior.proposalId, revision: priorDetail.revision }, { actor: asMfa(owner), orgId: fyOrg }),
    ).rejects.toMatchObject({ code: 'CIT_YEAR_CLOSED', status: 409 });

    // Requesting a new [cit-prior:2023] dated 2024-06-15 must also fail with CIT_YEAR_CLOSED.
    await expect(
      rt.execute(
        'kernel.proposal.request',
        { command: VOUCHER, input: { citTrueUp: { year: 2023, amount: '3000000', date: '2024-06-15', legalEntityId: fyEntity } } },
        { actor: asUser(member), orgId: fyOrg, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'CIT_YEAR_CLOSED', status: 409 });
  });

  it('is the voucher\'s own command: no new command, table or row kind, and a refusal writes nothing', async () => {
    const before = await countsOfTables();
    await expect(askCit(ids.loss!)).rejects.toMatchObject({ code: 'CIT_NOTHING_TO_BOOK' });
    await expect(askCit(main, 2099)).rejects.toMatchObject({ code: 'CIT_YEAR_NOT_ENDED' });
    expect(await countsOfTables()).toEqual(before);
    const kinds = await admin(async (a) => (await a.query<{ command: string }>('SELECT DISTINCT command FROM ludy_kernel.proposal WHERE org_id = $1', [orgId])).rows.map((r) => r.command).sort());
    expect(kinds).toEqual(['finance.closing.record', 'finance.journal.reverse', VOUCHER]);
  });
});
