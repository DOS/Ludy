// SPDX-License-Identifier: AGPL-3.0-only
// Carry-forward of last year's retained earnings from 4212 to 4211 on PostgreSQL 17 (#6765):
// profit carry (Dr 4212 / Cr 4211), loss carry (Dr 4211 / Cr 4212), zero balance refused,
// duplicate carry and pending proposal refused, re-propose after reversal allowed,
// result_carried checklist status, and strict org_id + legal_entity_id scoping.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { YearEnd, YearEndKey } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const VOUCHER = 'finance.journal_voucher.record';
const CLOSING = 'finance.closing.record';
const REVERSE = 'finance.journal.reverse';

suite('carry retained earnings 4212 to 4211 (#6765)', () => {
  const dbName = `ludy_test_carry_4212_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let orgId = '';
  let otherOrgId = '';
  let owner = '';
  let member = '';
  let otherOwner = '';
  let profitEntity = '';
  let lossEntity = '';
  let zeroEntity = '';
  let unclosedEntity = '';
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

  async function closeYear(entity: string, year: number) {
    const req = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: CLOSING, input: { year, legalEntityId: entity } },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );
    return approve(req.proposalId);
  }

  const askCarry = (entity: string, year: number, actor = member, org = orgId) =>
    rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: VOUCHER, input: { carryResult: { year, legalEntityId: entity } } },
      { actor: asUser(actor), orgId: org, idempotencyKey: randomUUID() },
    );

  const yearEndItem = async (entity: string, year: number, key: YearEndKey, actor = owner, org = orgId) => {
    const view = await rt.query<YearEnd>('finance.year_end', { year, legalEntityId: entity }, { actor: asUser(actor), orgId: org });
    return view.items.find((i) => i.key === key);
  };

  const netCredit = async (entity: string, account: string) =>
    admin(async (a) =>
      String(
        (
          await a.query<{ n: string | null }>(
            `SELECT (COALESCE(sum(l.credit), 0) - COALESCE(sum(l.debit), 0))::text AS n FROM ludy_finance.journal_line l WHERE l.org_id = $1 AND l.legal_entity_id = $2 AND l.account_code = $3`,
            [orgId, entity, account],
          )
        ).rows[0]?.n ?? '0',
      ),
    );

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

    const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@carry.test`, name: null });
    owner = await person('owner');
    member = await person('member');
    otherOwner = await person('other');
    orgId = (await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`)).orgId;
    otherOrgId = (await createOrg(rt, asUser(otherOwner), `Other ${randomUUID().slice(0, 6)}`)).orgId;
    await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, member, 'member']));

    profitEntity = String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))).rows[0]?.id);
    const makeBranch = (name: string) =>
      admin((c) =>
        c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, $2, 'branch', $3) RETURNING id`, [orgId, name, owner]),
      ).then((r) => String(r.rows[0]?.id));
    lossEntity = await makeBranch('Chi nhánh lỗ');
    zeroEntity = await makeBranch('Chi nhánh hòa vốn');
    unclosedEntity = await makeBranch('Chi nhánh chưa kết chuyển');
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('carries profit from 4212 to 4211 on YYYY-01-01, refuses duplicate/pending, and allows re-propose after reversal', async () => {
    await postSeedEntry(profitEntity, '2025-05-10', [['112', 900000, 0], ['511', 0, 900000]]);
    await postSeedEntry(profitEntity, '2025-06-10', [['6422', 350000, 0], ['112', 0, 350000]]);
    // Before closing: checklist item waits and carry request is refused.
    expect(await yearEndItem(profitEntity, 2025, 'result_carried')).toMatchObject({ state: 'open', waiting: true });
    await expect(askCarry(profitEntity, 2025)).rejects.toMatchObject({ code: 'CARRY_RESULT_YEAR_NOT_CLOSED' });

    await closeYear(profitEntity, 2025);
    expect(await netCredit(profitEntity, '4212')).toBe('550000.00');
    expect(await yearEndItem(profitEntity, 2025, 'result_carried')).toEqual({ key: 'result_carried', state: 'open', waiting: false, count: 1, due: null });

    const { proposalId } = await askCarry(profitEntity, 2025);
    const d = await detail(proposalId);
    expect(d.journalVoucher.date).toBe('2026-01-01');
    expect(d.journalVoucher.total).toBe('550000');
    expect(d.journalVoucher.lines).toEqual([
      { account: '4212', party: null, debit: '550000', credit: '0' },
      { account: '4211', party: null, debit: '0', credit: '550000' },
    ]);

    // Pending proposal blocks a second request.
    await expect(askCarry(profitEntity, 2025)).rejects.toMatchObject({ code: 'CARRY_RESULT_PENDING' });

    const posted = await approve(proposalId);
    expect(await netCredit(profitEntity, '4212')).toBe('0.00');
    expect(await netCredit(profitEntity, '4211')).toBe('550000.00');
    expect(await yearEndItem(profitEntity, 2025, 'result_carried')).toEqual({ key: 'result_carried', state: 'done', waiting: false, count: 0, due: null });

    // Duplicate carry while standing is refused.
    await expect(askCarry(profitEntity, 2025)).rejects.toMatchObject({ code: 'CARRY_RESULT_EXISTS' });

    // Reverse the carry entry on 2026-01-01; checklist returns to open and re-proposing succeeds.
    const revReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: REVERSE, input: { entryId: posted.journalEntryId, reason: 'Đảo bút toán chuyển 4212 để lập lại', entryDate: '2026-01-01' } },
      { actor: asUser(member), orgId, idempotencyKey: randomUUID() },
    );
    await approve(revReq.proposalId);
    expect(await yearEndItem(profitEntity, 2025, 'result_carried')).toEqual({ key: 'result_carried', state: 'open', waiting: false, count: 1, due: null });

    const second = await askCarry(profitEntity, 2025);
    await approve(second.proposalId);
    expect(await netCredit(profitEntity, '4212')).toBe('0.00');
    expect(await netCredit(profitEntity, '4211')).toBe('550000.00');
    expect(await yearEndItem(profitEntity, 2025, 'result_carried')).toEqual({ key: 'result_carried', state: 'done', waiting: false, count: 0, due: null });
  });

  it('carries a loss (debit balance on 4212) as Dr 4211 / Cr 4212', async () => {
    await postSeedEntry(lossEntity, '2025-04-10', [['112', 200000, 0], ['511', 0, 200000]]);
    await postSeedEntry(lossEntity, '2025-07-10', [['6422', 500000, 0], ['112', 0, 500000]]);
    await closeYear(lossEntity, 2025);
    expect(await netCredit(lossEntity, '4212')).toBe('-300000.00');

    const { proposalId } = await askCarry(lossEntity, 2025);
    const d = await detail(proposalId);
    expect(d.journalVoucher.date).toBe('2026-01-01');
    expect(d.journalVoucher.lines).toEqual([
      { account: '4211', party: null, debit: '300000', credit: '0' },
      { account: '4212', party: null, debit: '0', credit: '300000' },
    ]);
    await approve(proposalId);
    expect(await netCredit(lossEntity, '4212')).toBe('0.00');
    expect(await netCredit(lossEntity, '4211')).toBe('-300000.00');
  });

  it('refuses zero 4212 balance and marks result_carried na, refuses future years, and enforces org_id + legal_entity_id scoping', async () => {
    await postSeedEntry(zeroEntity, '2025-05-10', [['112', 400000, 0], ['511', 0, 400000]]);
    await postSeedEntry(zeroEntity, '2025-06-10', [['6422', 400000, 0], ['112', 0, 400000]]);
    await closeYear(zeroEntity, 2025);
    expect((await yearEndItem(zeroEntity, 2025, 'result_carried'))?.state).toBe('na');
    await expect(askCarry(zeroEntity, 2025)).rejects.toMatchObject({ code: 'CARRY_RESULT_ZERO' });

    // Future year is refused.
    await expect(askCarry(profitEntity, 2099)).rejects.toMatchObject({ code: 'CARRY_RESULT_YEAR_NOT_ENDED' });

    // Legal entity isolation: profitEntity's carry does not mark unclosedEntity as carried.
    expect(await yearEndItem(unclosedEntity, 2025, 'result_carried')).toMatchObject({ state: 'open', waiting: true });

    // Org isolation: another org cannot request carry for profitEntity.
    await expect(askCarry(profitEntity, 2025, otherOwner, otherOrgId)).rejects.toBeDefined();
  });
});
