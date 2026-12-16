// SPDX-License-Identifier: AGPL-3.0-only
// finance.advance.list (#6916) on PostgreSQL 17, from a real ledger: the staff advances (account 141) still open per person for one legal entity as of a day: the balance is debit minus credit under the kept party of a
// duplicate, a reversed advance nets out and never reads as the settlement of an older one (the oldest unsettled advance is found First In, First Out over the lines that stand), the balance of lines that name nobody and the
// persons the company owes are separate figures, another entity's 141 is not shown, every role reads, nothing is written. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday, type StaffAdvances } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { addDays, financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const TODAY = vietnamToday();
const day = (n: number) => addDays(TODAY, n);

suite('finance.advance.list (#6916)', () => {
  const dbName = `ludy_test_advance_list_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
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
  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@advance-list.test`, name: null });
  type Org = { orgId: string; owner: string; viewer: string; entity: string };
  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Tạm ứng ${randomUUID().slice(0, 6)}`);
    const viewer = await identity('viewer');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')", [orgId, viewer]));
    const entity = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);
    return { orgId, owner, viewer, entity };
  }
  const person = async (o: Org, name: string) => {
    const id = randomUUID();
    await admin((c) => c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', $3)", [o.orgId, id, name]));
    return id;
  };

  type Line = { account: string; debit?: string; credit?: string; party?: string | null };
  // One journal entry as the ledger holds it, with `reverses` for a reversal (mirror lines are the caller's); returns the entry id.
  async function post(o: Org, date: string, lines: Line[], over: { entity?: string; reverses?: string } = {}): Promise<string> {
    return admin(async (c) => {
      await c.query('BEGIN');
      const id = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id, reverses_entry_id) VALUES ($1, $2, 'advance test', 'finance.journal_voucher', $3, $4, $5) RETURNING id`,
          [o.orgId, date, randomUUID(), over.entity ?? o.entity, over.reverses ?? null],
        )
      ).rows[0]?.id as string;
      let n = 1;
      for (const l of lines) await c.query('INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)', [o.orgId, id, n++, l.account, l.debit ?? '0', l.credit ?? '0', l.party ?? null, over.entity ?? o.entity]);
      await c.query('COMMIT');
      return id;
    });
  }
  // An advance: Dr 141 naming the person, Cr 111. A settlement: Dr 6422 (the expense), Cr 141 naming the person. Money returned to the cash box is the same credit.
  const advance = (o: Org, p: string, date: string, amount: string, entity?: string) => post(o, date, [{ account: '141', debit: amount, party: p }, { account: '111', credit: amount }], entity ? { entity } : {});
  const settle = (o: Org, p: string, date: string, amount: string) => post(o, date, [{ account: '6422', debit: amount }, { account: '141', credit: amount, party: p }]);
  // The reversal of an entry: the same lines mirrored, naming the entry it reverses.
  async function reverse(o: Org, original: string, date: string): Promise<string> {
    const lines = await admin(async (c) => (await c.query<{ account_code: string; debit: string; credit: string; party_id: string | null }>('SELECT account_code, debit::text AS debit, credit::text AS credit, party_id FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY line_no', [o.orgId, original])).rows);
    return post(o, date, lines.map((l) => ({ account: l.account_code, debit: l.credit, credit: l.debit, party: l.party_id })), { reverses: original });
  }
  const advances = (o: Org, input: Record<string, unknown> = {}, user = o.owner) => rt.query<StaffAdvances>('finance.advance.list', input, { actor: asUser(user), orgId: o.orgId });
  const summary = (r: StaffAdvances) => r.persons.map((p) => [p.name, p.balance, p.oldestDate, p.isOverdue, p.daysOpen]);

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
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });


  it('is empty for an org with no advance, and every role can read it', async () => {
    const o = await org();
    const r = await advances(o);
    expect(r).toEqual({ asOf: TODAY, legalEntityId: o.entity, persons: [], total: '0', unnamed: '0', overSettled: { count: 0, total: '0' }, truncated: false });
    expect((await advances(o, {}, o.viewer)).asOf).toBe(TODAY);
  });

  it('lists each person with a balance, the oldest unsettled advance (First In, First Out) and the days open, oldest first', async () => {
    const o = await org();
    const an = await person(o, 'An');
    const binh = await person(o, 'Bình');
    await advance(o, an, day(-100), '500');
    await settle(o, an, day(-90), '200');
    await advance(o, an, day(-50), '300');
    await advance(o, binh, day(-30), '1000');
    expect(summary(await advances(o))).toEqual([
      ['An', '600', day(-100), true, 100],
      ['Bình', '1000', day(-30), false, 30],
    ]);
    expect((await advances(o)).total).toBe('1600');
    // A later settlement covers the first advance whole, so the oldest open one is the second, with what is left of it.
    await settle(o, an, day(-10), '500');
    expect(summary(await advances(o))).toEqual([
      ['An', '100', day(-50), true, 50],
      ['Bình', '1000', day(-30), false, 30],
    ]);
    // Read as of a past day: the later movements are not there yet.
    expect(summary(await advances(o, { asOf: day(-95) }))).toEqual([['An', '500', day(-100), false, 5]]);
  });

  it('finds the oldest advance a person credits do not cover whole, over all of their lines, however many persons and lines', async () => {
    const o = await org();
    const hoa = await person(o, 'Hoa');
    const khoa = await person(o, 'Khoa');
    // One credit spans two advances: 500 and 300 are covered by 900, so the third (200, left 100) is the oldest open.
    await advance(o, hoa, day(-80), '500');
    await advance(o, hoa, day(-70), '300');
    await advance(o, hoa, day(-60), '200');
    await settle(o, hoa, day(-50), '900');
    // Settled exactly: nothing open, not listed. Then one more advance, the only open one.
    await advance(o, khoa, day(-40), '100');
    await settle(o, khoa, day(-35), '100');
    await advance(o, khoa, day(-20), '60');
    expect(summary(await advances(o))).toEqual([
      ['Hoa', '100', day(-60), true, 60],
      ['Khoa', '60', day(-20), false, 20],
    ]);
  });

  it('nets out a reversed advance and never lets it read as the settlement of an older one', async () => {
    const o = await org();
    const cao = await person(o, 'Cao');
    const dung = await person(o, 'Dũng');
    const wrong = await advance(o, cao, day(-20), '400');
    await reverse(o, wrong, day(-19));
    await advance(o, dung, day(-60), '100');
    const mistaken = await advance(o, dung, day(-40), '150');
    await reverse(o, mistaken, day(-39));
    // Cao nets to nothing and is not listed; Dũng still holds the first advance, which is the oldest (the mistaken one's mirror credit does not settle it).
    expect(summary(await advances(o))).toEqual([['Dũng', '100', day(-60), true, 60]]);
  });

  it('counts a party marked as a duplicate under the kept party', async () => {
    const o = await org();
    const kept = await person(o, 'Em');
    const dup = await person(o, 'Em (trùng)');
    await admin((c) => c.query('UPDATE ludy_kernel.party SET duplicate_of = $2 WHERE org_id = $1 AND id = $3', [o.orgId, kept, dup]));
    await advance(o, dup, day(-40), '100');
    await settle(o, kept, day(-30), '40');
    expect(summary(await advances(o))).toEqual([['Em', '60', day(-40), true, 40]]);
  });

  it('keeps the balance of lines that name nobody and the persons the company owes as separate figures', async () => {
    const o = await org();
    const phuc = await person(o, 'Phúc');
    await post(o, day(-10), [{ account: '141', debit: '70' }, { account: '111', credit: '70' }]);
    await settle(o, phuc, day(-5), '30');
    const r = await advances(o);
    expect(r.persons).toEqual([]);
    expect(r.unnamed).toBe('70');
    expect(r.overSettled).toEqual({ count: 1, total: '30' });
  });

  it('reads one legal entity at a time and writes nothing', async () => {
    const o = await org();
    const giang = await person(o, 'Giang');
    const branch = await admin(async (c) => (await c.query<{ id: string }>("INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id", [o.orgId, o.owner])).rows[0]?.id as string);
    await advance(o, giang, day(-10), '100');
    await advance(o, giang, day(-10), '900', branch);
    const lines = async () => admin(async (c) => (await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_line WHERE org_id = $1', [o.orgId])).rows[0]?.n);
    const before = await lines();
    expect(summary(await advances(o))).toEqual([['Giang', '100', day(-10), false, 10]]);
    expect(summary(await advances(o, { legalEntityId: branch }))).toEqual([['Giang', '900', day(-10), false, 10]]);
    expect(await lines()).toBe(before);
  });
});
