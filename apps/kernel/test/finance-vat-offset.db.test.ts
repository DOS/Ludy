// SPDX-License-Identifier: AGPL-3.0-only
// The period-end offset of the input VAT against the output VAT on PostgreSQL 17 (#6766 step 2): Dr 3331 / Cr 133 for the smaller of the two balances at the period's last day, asked for through the journal
// voucher proposal with {vatOffset: {period}}. A month or a quarter; refused before the period ends, before its return is filed (and after the mark is withdrawn), and when a side has nothing; 33312 and entries
// after the period are left out; one standing or pending offset per entity and period, allowed again after a reversal (whatever its date); a balance that moved since the request is refused at approval, and a
// hand-made voucher carrying the tag is refused when asked for; sub-accounts are read with their parents; another org cannot ask. Nothing posts until a person approves.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const VOUCHER = 'finance.journal_voucher.record';
const REVERSE = 'finance.journal.reverse';

suite('period-end VAT offset (#6766)', () => {
  const dbName = `ludy_test_vat_offset_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let orgId = '';
  let otherOrgId = '';
  let owner = '';
  let member = '';
  let otherOwner = '';
  let entityA = '';
  const entities: Record<'zero' | 'inputOnly' | 'stale' | 'handMade' | 'quarter' | 'withdrawn' | 'order' | 'laterReversal' | 'earlier' | 'sub', string> = {
    zero: '',
    inputOnly: '',
    stale: '',
    handMade: '',
    quarter: '',
    withdrawn: '',
    order: '',
    laterReversal: '',
    earlier: '',
    sub: '',
  };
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

  async function postSeedEntry(entity: string, date: string, lines: Array<[string, number, number]>): Promise<string> {
    return admin(async (a) => {
      await a.query('BEGIN');
      try {
        const id = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, 'Bút toán thử', 'finance.journal_voucher', $3, $4) RETURNING id`,
            [orgId, date, randomUUID(), entity],
          )
        ).rows[0]?.id as string;
        let no = 1;
        for (const [account, debit, credit] of lines) {
          await a.query(
            'INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id) VALUES ($1, $2, $3, $4, $5, $6, $7)',
            [orgId, id, no++, account, debit, credit, entity],
          );
        }
        await a.query('COMMIT');
        return id;
      } catch (error) {
        await a.query('ROLLBACK');
        throw error;
      }
    });
  }

  const detail = (proposalId: string, actor = owner, org = orgId) =>
    rt.query<{
      revision: number;
      title: string;
      journalVoucher: { date: string; description: string; total: string; lines: Array<{ account: string; party: unknown; debit: string; credit: string }> };
    }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(actor), orgId: org });

  async function approve(proposalId: string, actor = owner, org = orgId) {
    const d = await detail(proposalId, actor, org);
    return rt.execute<{ journalEntryId: string; voucherId: string; code: string }>(
      'kernel.proposal.approve',
      { id: proposalId, revision: d.revision },
      { actor: asMfa(actor), orgId: org },
    );
  }

  const markFiled = (entity: string, period: string, done = true, carriedOut = '0') =>
    rt.execute(
      'finance.vat.return_mark',
      { period, done, ...(done ? { figures: { carriedIn: '0', deductible: '0', carriedOut } } : {}), legalEntityId: entity },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

  const askOffset = (entity: string, period: string, actor = member, org = orgId) =>
    rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: VOUCHER, input: { vatOffset: { period, legalEntityId: entity } } },
      { actor: asUser(actor), orgId: org, idempotencyKey: randomUUID() },
    );

  const offsetCheck = (entity: string, period: string) =>
    rt.query<{ period: string; filed: boolean; offset: string; inputAfter: string; carriedOut: string | null; differs: boolean }>(
      'finance.vat.offset_check',
      { period, legalEntityId: entity },
      { actor: asUser(member), orgId },
    );

  const netDebit = async (entity: string, account: string) =>
    admin(async (a) =>
      Number(
        (
          await a.query<{ n: string | null }>(
            `SELECT (COALESCE(sum(l.debit), 0) - COALESCE(sum(l.credit), 0))::text AS n FROM ludy_finance.journal_line l WHERE l.org_id = $1 AND l.legal_entity_id = $2 AND l.account_code = $3`,
            [orgId, entity, account],
          )
        ).rows[0]?.n ?? '0',
      ),
    );

  // A balanced entry: `amount` on `account` against 331 (input VAT, 33312) or 131 (output VAT), on `side`.
  const vatEntry = (entity: string, date: string, account: string, side: 'debit' | 'credit', amount: number) =>
    postSeedEntry(entity, date, side === 'debit' ? [[account, amount, 0], ['331', 0, amount]] : [['131', amount, 0], [account, 0, amount]]);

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

    const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@vat-offset.test`, name: null });
    owner = await person('owner');
    member = await person('member');
    otherOwner = await person('other');
    orgId = (await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`)).orgId;
    otherOrgId = (await createOrg(rt, asUser(otherOwner), `Other ${randomUUID().slice(0, 6)}`)).orgId;
    await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, member, 'member']));

    entityA = String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))).rows[0]?.id);
    const makeBranch = (name: string) =>
      admin((c) =>
        c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, $2, 'branch', $3) RETURNING id`, [orgId, name, owner]),
      ).then((r) => String(r.rows[0]?.id));
    entities.zero = await makeBranch('Chi nhánh không số dư');
    entities.inputOnly = await makeBranch('Chi nhánh chỉ có thuế đầu vào');
    entities.stale = await makeBranch('Chi nhánh số dư đổi');
    entities.handMade = await makeBranch('Chi nhánh phiếu tay');
    entities.quarter = await makeBranch('Chi nhánh khai theo quý');
    entities.withdrawn = await makeBranch('Chi nhánh rút đánh dấu');
    entities.order = await makeBranch('Chi nhánh bù trừ sai thứ tự');
    entities.laterReversal = await makeBranch('Chi nhánh đảo bút toán muộn');
    entities.earlier = await makeBranch('Chi nhánh đảo bút toán kỳ trước');
    entities.sub = await makeBranch('Chi nhánh tài khoản con');
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('offsets the smaller side at the last day of a filed month, leaves out 33312 and later entries, and refuses a second offset until the first is reversed', async () => {
    await vatEntry(entityA, '2025-09-05', '1331', 'debit', 500000);
    await vatEntry(entityA, '2025-09-06', '1332', 'debit', 200000);
    await vatEntry(entityA, '2025-09-10', '3331', 'credit', 450000);
    await vatEntry(entityA, '2025-09-11', '33311', 'credit', 100000);
    // The VAT on imports is not output VAT of a sale, and an entry after the period is not in the period's balances.
    await postSeedEntry(entityA, '2025-09-12', [['331', 999999, 0], ['33312', 0, 999999]]);
    await vatEntry(entityA, '2025-10-05', '1331', 'debit', 111111);

    await expect(askOffset(entityA, '2025-09')).rejects.toMatchObject({ code: 'VAT_OFFSET_NOT_FILED' });
    await expect(askOffset(entityA, '2099-03')).rejects.toMatchObject({ code: 'VAT_OFFSET_PERIOD_OPEN' });
    await markFiled(entityA, '2025-09');

    // 133 would hold 150000 after the offset, the return carries out 0: a warning, whatever the proposal says.
    expect(await offsetCheck(entityA, '2025-09')).toEqual({ period: '2025-09', filed: true, offset: '550000', inputAfter: '150000', carriedOut: '0', differs: true });
    const { proposalId } = await askOffset(entityA, '2025-09');
    const d = await detail(proposalId);
    expect(d.journalVoucher.date).toBe('2025-09-30');
    expect(d.journalVoucher.total).toBe('550000');
    expect(d.journalVoucher.description).toContain('[vat-offset:2025-09]');
    const lines = [
      { account: '3331', party: null, debit: '450000', credit: '0' },
      { account: '33311', party: null, debit: '100000', credit: '0' },
      { account: '1331', party: null, debit: '0', credit: '500000' },
      { account: '1332', party: null, debit: '0', credit: '50000' },
    ];
    expect(d.journalVoucher.lines).toEqual(lines);
    // Nothing posted yet, and a second request waits for the first.
    expect(await netDebit(entityA, '3331')).toBe(-450000);
    await expect(askOffset(entityA, '2025-09')).rejects.toMatchObject({ code: 'VAT_OFFSET_PENDING' });

    const posted = await approve(proposalId);
    expect(await netDebit(entityA, '3331')).toBe(0);
    expect(await netDebit(entityA, '33311')).toBe(0);
    // 1331 keeps what was booked after the period, 1332 what the offset did not take, 33312 is untouched.
    expect(await netDebit(entityA, '1331')).toBe(111111);
    expect(await netDebit(entityA, '1332')).toBe(150000);
    expect(await netDebit(entityA, '33312')).toBe(-999999);
    // Once posted, the balances already hold the offset: nothing more to offset, and 133 holds the same 150000.
    expect(await offsetCheck(entityA, '2025-09')).toMatchObject({ offset: '0', inputAfter: '150000', differs: true });
    await expect(askOffset(entityA, '2025-09')).rejects.toMatchObject({ code: 'VAT_OFFSET_EXISTS' });

    // Reversed, the offset can be asked for again, and it is the same voucher.
    const revReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: REVERSE, input: { entryId: posted.journalEntryId, reason: 'Đảo bút toán bù trừ để lập lại', entryDate: '2025-09-30' } },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );
    await approve(revReq.proposalId);
    const again = await askOffset(entityA, '2025-09');
    expect((await detail(again.proposalId)).journalVoucher.lines).toEqual(lines);
  });

  it('offers nothing when a side has no balance, and nothing after the filed mark is withdrawn', async () => {
    await markFiled(entities.zero, '2025-09');
    await expect(askOffset(entities.zero, '2025-09')).rejects.toMatchObject({ code: 'VAT_OFFSET_ZERO' });
    // 133 holds 0 and the return carries out 0: the two agree.
    expect(await offsetCheck(entities.zero, '2025-09')).toEqual({ period: '2025-09', filed: true, offset: '0', inputAfter: '0', carriedOut: '0', differs: false });

    await vatEntry(entities.inputOnly, '2025-09-05', '1331', 'debit', 100000);
    await markFiled(entities.inputOnly, '2025-09');
    await expect(askOffset(entities.inputOnly, '2025-09')).rejects.toMatchObject({ code: 'VAT_OFFSET_ZERO' });

    await vatEntry(entities.withdrawn, '2025-09-05', '1331', 'debit', 100000);
    await vatEntry(entities.withdrawn, '2025-09-10', '3331', 'credit', 100000);
    await markFiled(entities.withdrawn, '2025-09');
    await markFiled(entities.withdrawn, '2025-09', false);
    await expect(askOffset(entities.withdrawn, '2025-09')).rejects.toMatchObject({ code: 'VAT_OFFSET_NOT_FILED' });
    expect(await offsetCheck(entities.withdrawn, '2025-09')).toMatchObject({ filed: false, carriedOut: null, differs: false });
  });

  it('refuses at approval a balance that moved since the request, and refuses a hand-made voucher that carries the key when it is asked for', async () => {
    await vatEntry(entities.stale, '2025-09-05', '1331', 'debit', 300000);
    await vatEntry(entities.stale, '2025-09-10', '3331', 'credit', 500000);
    await markFiled(entities.stale, '2025-09');
    const { proposalId } = await askOffset(entities.stale, '2025-09');
    expect((await detail(proposalId)).journalVoucher.total).toBe('300000');
    await vatEntry(entities.stale, '2025-09-20', '1331', 'debit', 100000);
    await expect(approve(proposalId)).rejects.toMatchObject({ code: 'VAT_OFFSET_STALE' });
    expect(await netDebit(entities.stale, '3331')).toBe(-500000);

    await vatEntry(entities.handMade, '2025-09-05', '1331', 'debit', 300000);
    await vatEntry(entities.handMade, '2025-09-10', '3331', 'credit', 500000);
    await markFiled(entities.handMade, '2025-09');
    // The tag is the proposal's own: a voucher typed with it is refused when it is asked for, so it cannot wait in the Inbox and block the real request.
    await expect(
      rt.execute(
      'kernel.proposal.request',
      {
        command: VOUCHER,
        input: {
          date: '2025-09-30',
          description: 'Bù trừ tay [vat-offset:2025-09]',
          legalEntityId: entities.handMade,
          lines: [
            { account: '3331', partyId: null, debit: '100000', credit: '0' },
            { account: '1331', partyId: null, debit: '0', credit: '100000' },
          ],
        },
      },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'VAT_OFFSET_KEY_RESERVED' });
    // The real request still goes through: nothing waits on the typed one.
    expect((await detail((await askOffset(entities.handMade, '2025-09')).proposalId)).journalVoucher.total).toBe('300000');
  });

  it('refuses to offset an earlier period while the offset of a later one stands, because balances are cumulative', async () => {
    // At the end of August 133 holds 100000 against 50000 of 3331; by the end of September 3331 holds 130000.
    await vatEntry(entities.order, '2025-08-05', '1331', 'debit', 100000);
    await vatEntry(entities.order, '2025-08-10', '3331', 'credit', 50000);
    await vatEntry(entities.order, '2025-09-10', '3331', 'credit', 80000);
    await markFiled(entities.order, '2025-08');
    await markFiled(entities.order, '2025-09');
    const september = await askOffset(entities.order, '2025-09');
    expect((await detail(september.proposalId)).journalVoucher.total).toBe('100000');
    const posted = await approve(september.proposalId);
    expect(await netDebit(entities.order, '1331')).toBe(0);
    // Offsetting August now would take 1331 to -50000: refused until September's offset is reversed.
    await expect(askOffset(entities.order, '2025-08')).rejects.toMatchObject({ code: 'VAT_OFFSET_LATER_EXISTS' });
    const revReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: REVERSE, input: { entryId: posted.journalEntryId, reason: 'Đảo bút toán bù trừ tháng 9', entryDate: '2025-09-30' } },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );
    await approve(revReq.proposalId);
    // In order: August first (50000), then September takes what is left: 50000 of 133 against 80000 of 3331.
    const august = await askOffset(entities.order, '2025-08');
    expect((await detail(august.proposalId)).journalVoucher.total).toBe('50000');
    await approve(august.proposalId);
    const again = await askOffset(entities.order, '2025-09');
    expect((await detail(again.proposalId)).journalVoucher.total).toBe('50000');
  });

  it('counts a reversal of the offset with the offset whatever its date, so the offset can be asked for again', async () => {
    await vatEntry(entities.laterReversal, '2025-09-05', '1331', 'debit', 100000);
    await vatEntry(entities.laterReversal, '2025-09-10', '3331', 'credit', 100000);
    await markFiled(entities.laterReversal, '2025-09');
    const first = await askOffset(entities.laterReversal, '2025-09');
    const posted = await approve(first.proposalId);
    const revReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: REVERSE, input: { entryId: posted.journalEntryId, reason: 'Đảo bút toán bù trừ vào tháng sau', entryDate: '2025-10-15' } },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );
    await approve(revReq.proposalId);
    // The reversal is dated in October, after the period: the books through 30 September are still as if the offset were never made.
    const again = await askOffset(entities.laterReversal, '2025-09');
    const d = await detail(again.proposalId);
    expect(d.journalVoucher.total).toBe('100000');
    expect(d.journalVoucher.lines).toEqual([
      { account: '3331', party: null, debit: '100000', credit: '0' },
      { account: '1331', party: null, debit: '0', credit: '100000' },
    ]);
  });

  it("does not let a late reversal of an earlier period's offset change the balances of a later period", async () => {
    await vatEntry(entities.earlier, '2025-08-05', '1331', 'debit', 100000);
    await vatEntry(entities.earlier, '2025-08-10', '3331', 'credit', 100000);
    await vatEntry(entities.earlier, '2025-09-05', '1331', 'debit', 40000);
    await vatEntry(entities.earlier, '2025-09-10', '3331', 'credit', 30000);
    await markFiled(entities.earlier, '2025-08');
    await markFiled(entities.earlier, '2025-09');
    const august = await askOffset(entities.earlier, '2025-08');
    const posted = await approve(august.proposalId);
    const revReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: REVERSE, input: { entryId: posted.journalEntryId, reason: 'Đảo bút toán bù trừ tháng 8 vào tháng 10', entryDate: '2025-10-15' } },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );
    await approve(revReq.proposalId);
    // The August offset stands in the books until 15 October: September's balances still hold it, so September offsets only its own 30000, not August's 100000 as well.
    const september = await askOffset(entities.earlier, '2025-09');
    expect((await detail(september.proposalId)).journalVoucher.total).toBe('30000');
  });

  it("reads an organisation's sub-accounts of 133 and 3331 with their parents and takes from them in code order", async () => {
    for (const [parentCode, code, name] of [
      ['1331', '1331.HN', 'Thuế GTGT đầu vào Hà Nội'],
      ['3331', '3331.HN', 'Thuế GTGT đầu ra Hà Nội'],
    ] as const) {
      await rt.execute('finance.account.create', { parentCode, code, name }, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
    }
    await vatEntry(entities.sub, '2025-09-05', '1331', 'debit', 30000);
    await postSeedEntry(entities.sub, '2025-09-06', [['1331.HN', 70000, 0], ['331', 0, 70000]]);
    await postSeedEntry(entities.sub, '2025-09-10', [['131', 90000, 0], ['3331.HN', 0, 90000]]);
    await markFiled(entities.sub, '2025-09');
    const { proposalId } = await askOffset(entities.sub, '2025-09');
    const d = await detail(proposalId);
    expect(d.journalVoucher.total).toBe('90000');
    expect(d.journalVoucher.lines).toEqual([
      { account: '3331.HN', party: null, debit: '90000', credit: '0' },
      { account: '1331', party: null, debit: '0', credit: '30000' },
      { account: '1331.HN', party: null, debit: '0', credit: '60000' },
    ]);
    await approve(proposalId);
    expect(await netDebit(entities.sub, '3331.HN')).toBe(0);
    expect(await netDebit(entities.sub, '1331')).toBe(0);
    expect(await netDebit(entities.sub, '1331.HN')).toBe(10000);
  });

  it('offsets a filed quarter at the quarter end, and another org cannot ask', async () => {
    await vatEntry(entities.quarter, '2025-07-10', '1331', 'debit', 80000);
    await vatEntry(entities.quarter, '2025-08-10', '3331', 'credit', 120000);
    await markFiled(entities.quarter, '2025-Q3');
    const { proposalId } = await askOffset(entities.quarter, '2025-Q3');
    const d = await detail(proposalId);
    expect(d.journalVoucher.date).toBe('2025-09-30');
    expect(d.journalVoucher.lines).toEqual([
      { account: '3331', party: null, debit: '80000', credit: '0' },
      { account: '1331', party: null, debit: '0', credit: '80000' },
    ]);
    await approve(proposalId);
    expect(await netDebit(entities.quarter, '3331')).toBe(-40000);
    expect(await netDebit(entities.quarter, '1331')).toBe(0);

    await expect(askOffset(entityA, '2025-09', otherOwner, otherOrgId)).rejects.toBeDefined();
  });
});
