// SPDX-License-Identifier: AGPL-3.0-only
// The year-end bad-debt provision entry (#8159, slice 1) on PostgreSQL 17: a person fills the general journal voucher from the worksheet with the key `[bad-debt:<date>]` in its description, and the server lets one
// entry per legal entity and reporting date stand or wait at a time, as it does for the FX revaluation (#6934). Asked when the voucher is requested and again when it is approved; once the standing entry is reversed on or
// before the reporting date the date can be provided for again. The key is read from the description anywhere, and only a voucher with a line on 2293 counts as a provision entry. No new command, table or row kind: the
// entry goes through the existing finance.journal_voucher.record proposal and approval. The lines are built by apps/app/src/lib/bad-debt-provision-voucher.ts (unit tests in apps/app/test/bad-debt-provision-voucher.test.ts);
// the server only keeps the same date from being booked twice.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database (CI only: a run without it is skipped, not passed).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { badDebtKey } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const VOUCHER = 'finance.journal_voucher.record';
const DATE = '2025-12-31';

suite('the year-end bad-debt provision entry (#8159)', () => {
  const dbName = `ludy_test_bad_debt_entry_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  async function entry(entity: string, date: string, lines: Array<[string, number, number]>, description: string, source = 'finance.journal_voucher'): Promise<string> {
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

  // The voucher as the card pre-fills it: a top-up, Dr 642 / Cr 2293, with the key in the description.
  const voucher = (entity: string, asOf = DATE, over: Record<string, unknown> = {}) => ({
    date: asOf,
    description: `${badDebtKey(asOf)} Trích lập dự phòng phải thu khó đòi cuối năm`,
    legalEntityId: entity,
    lines: [
      { account: '642', debit: '2000000', credit: '0' },
      { account: '2293', debit: '0', credit: '2000000' },
    ],
    ...over,
  });
  const ask = (input: unknown, user = member) => rt.execute<{ proposalId: string }>('kernel.proposal.request', { command: VOUCHER, input }, { actor: asUser(user), orgId, idempotencyKey: randomUUID() });
  const detail = (proposalId: string) => rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(owner), orgId });
  async function approve(proposalId: string, user = owner) {
    const d = await detail(proposalId);
    return rt.execute<{ journalEntryId: string; voucherId: string; code: string }>('kernel.proposal.approve', { id: proposalId, revision: d.revision }, { actor: asMfa(user), orgId });
  }
  const reject = (proposalId: string) => rt.execute('kernel.proposal.reject', { id: proposalId }, { actor: asUser(owner), orgId });
  const standingId = (entity: string, asOf = DATE) =>
    admin(async (a) =>
      (
        await a.query<{ id: string }>(`SELECT id FROM ludy_finance.journal_entry WHERE org_id = $1 AND legal_entity_id = $2 AND strpos(description, $3) > 0 AND reverses_entry_id IS NULL AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = journal_entry.org_id AND r.reverses_entry_id = journal_entry.id)`, [orgId, entity, badDebtKey(asOf)])
      ).rows[0]?.id as string,
    );
  const reverse = async (entryId: string, entryDate = DATE) => {
    const { proposalId } = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.journal.reverse', input: { entryId, entryDate, reason: 'Lập lại bút toán dự phòng' } },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );
    await approve(proposalId);
  };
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
    const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@bad-debt-entry.test`, name: null });
    owner = await person('owner');
    member = await person('member');
    const second = await person('admin');
    ({ orgId } = await createOrg(rt, asUser(owner), 'Bút toán dự phòng phải thu khó đòi'));
    await admin(async (a) => {
      main = (await a.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string;
      const entity = async (name: string) =>
        (await a.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, $2, 'company', $3) RETURNING id`, [orgId, name, owner])).rows[0]?.id as string;
      for (const name of ['other', 'rejected', 'approval', 'tag', 'hidden', 'late']) ids[name] = await entity(`Công ty ${name}`);
      // Two approvers besides the member who asks, so the owner may approve what the member asked for (four-eyes).
      await a.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'admin')`, [orgId, member, second]);
    });
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('refuses a second request for the same entity and date while one waits for approval, and lets another date and another entity be asked', async () => {
    const first = await ask(voucher(main));
    await expect(ask(voucher(main))).rejects.toMatchObject({ code: 'BAD_DEBT_PENDING', status: 409 });
    // The key is read anywhere in the description: another wording of the same entry is the same entry.
    await expect(ask(voucher(main, DATE, { description: `Dự phòng ${badDebtKey(DATE)}` }))).rejects.toMatchObject({ code: 'BAD_DEBT_PENDING', status: 409 });
    // Another reporting date, another entity: not the same entry.
    await ask(voucher(main, '2025-06-30'));
    await ask(voucher(ids.other!));
    expect(first.proposalId).toBeTruthy();
  });

  it('posts the approved entry, and then refuses a second request while it stands', async () => {
    const mine = await ask(voucher(ids.approval!));
    const posted = await approve(mine.proposalId);
    expect(posted.code).toMatch(/^NVK\d{5}$/);
    expect(await standingId(ids.approval!)).toBeTruthy();
    await expect(ask(voucher(ids.approval!))).rejects.toMatchObject({ code: 'BAD_DEBT_EXISTS', status: 409 });
    // The same date of another entity is unaffected.
    await ask(voucher(ids.hidden!));
  });

  it('lets the date be provided for again once the standing entry is reversed on the reporting date', async () => {
    await reverse(await standingId(ids.approval!));
    const again = await ask(voucher(ids.approval!));
    await approve(again.proposalId);
    expect(await standingId(ids.approval!)).toBeTruthy();
    await expect(ask(voucher(ids.approval!))).rejects.toMatchObject({ code: 'BAD_DEBT_EXISTS', status: 409 });
  });

  it('keeps the date taken when the entry is reversed after the reporting date: it still stands in the books of that date', async () => {
    const mine = await ask(voucher(ids.late!));
    await approve(mine.proposalId);
    // Reversed on 5 January 2026: the books of 31 December 2025 still hold the entry, so a second one would carry the difference twice.
    await reverse(await standingId(ids.late!), '2026-01-05');
    await expect(ask(voucher(ids.late!))).rejects.toMatchObject({ code: 'BAD_DEBT_EXISTS', status: 409 });
  });

  it('takes a rejected proposal as none', async () => {
    const first = await ask(voucher(ids.rejected!));
    await expect(ask(voucher(ids.rejected!))).rejects.toMatchObject({ code: 'BAD_DEBT_PENDING', status: 409 });
    await reject(first.proposalId);
    const second = await ask(voucher(ids.rejected!));
    expect(second.proposalId).not.toBe(first.proposalId);
  });

  it('asks again at the approval: an entry posted since the request refuses the proposal, which posts nothing', async () => {
    const waiting = await ask(voucher(ids.tag!, '2025-09-30'));
    // An entry with the key and a 2293 line posted by another way after the request.
    await entry(ids.tag!, '2025-09-30', [['642', 5000000, 0], ['2293', 0, 5000000]], `${badDebtKey('2025-09-30')} Trích lập`);
    await expect(approve(waiting.proposalId)).rejects.toMatchObject({ code: 'BAD_DEBT_EXISTS', status: 409 });
  });

  it('counts only a voucher with a line on 2293: the key on any other voucher is no provision entry', async () => {
    // A standing journal voucher that holds the text of the key but moves cash against sales: not a provision entry.
    await entry(ids.hidden!, '2025-03-31', [['1111', 100000, 0], ['5111', 0, 100000]], `Thu tiền ${badDebtKey('2025-03-31')}`);
    await ask(voucher(ids.hidden!, '2025-03-31'));
    // Nor does a cash voucher count, whatever its lines.
    await entry(ids.hidden!, '2025-01-31', [['642', 100000, 0], ['2293', 0, 100000]], `NTM00001 ${badDebtKey('2025-01-31')}`, 'finance.cash_voucher');
    await ask(voucher(ids.hidden!, '2025-01-31'));
  });

  it('is the voucher\'s own command: a description without the key is untouched, and a refusal writes nothing', async () => {
    // A voucher with no key is none of the guard's business, however many are asked.
    const plain = { date: DATE, description: 'Phiếu kế toán thường', legalEntityId: main, lines: [{ account: '642', debit: '1000', credit: '0' }, { account: '2293', debit: '0', credit: '1000' }] };
    await ask(plain);
    await ask(plain);
    const before = await countsOfTables();
    await expect(ask(voucher(main))).rejects.toMatchObject({ code: 'BAD_DEBT_PENDING' });
    expect(await countsOfTables()).toEqual(before);
  });
});
