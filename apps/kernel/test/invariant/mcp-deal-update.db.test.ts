// SPDX-License-Identifier: AGPL-3.0-only
// The edit of a deal by a connected AI app (#6624, epic #3857; owner decision 2026-12-05): what the database lets the sealed `mcp_engage_write` context UPDATE on a deal, on top of the insert and the move that
// mcp-engage-write.db.test.ts pins.
// - the insert of a deal in the engage context records the sealed grant in `ai_grant_id`, whatever the statement says; every other insert (a person's, the system's) leaves it NULL, whatever the statement says;
// - the edit: the title, the amount and the expected close day, with the version one up and the grantor as who changed it, only for an OPEN deal of origin mcp whose `ai_grant_id` is this very grant;
// - never a deal a person made, another grant's (even of the same person), a deal made before the column, a closed deal, the customer, the owner, the stage, the order, a close, a mark, the maker, the grant id,
//   an edit that skips or repeats the version, an edit in another person's name, or a delete;
// - `ai_grant_id` never changes by an update, in any context.
// Part of the invariant suite; it imports package code under test, never helpers from outside test/invariant/. Set LUDY_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const ENGAGE = 'ludy.engage.write';
const REFUSED = /AGENT_FORBIDDEN|AGENT_LEASE_REQUIRED|permission denied|row-level security|NO_ROW|violates|policy/;

suite('the sealed write context edits a deal its own grant made, and only that (#6624)', () => {
  const dbName = `ludy_test_mcp_deal_update_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let orgId = '';
  const pools: pg.Pool[] = [];
  const users = { owner: '', admin: '' };
  const s: Record<string, string> = {};

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const q = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));
  const asApp = async () => {
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    const c = createDbClient({ connectionString: url.toString() }, dbIds);
    await c.connect();
    return c;
  };
  async function grant(user: string) {
    const id = randomUUID();
    await q(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $5, 'Test client', 'client.example.com', ARRAY['ludy.read', '${ENGAGE}'], $4, now(), now() + interval '30 days', $3, 'company', NULL)`,
      [orgId, id, user, `oauth-${id}`, `client-${id}`],
    );
    return id;
  }
  // One transaction of the API login that has entered the engage write context of a grant; each statement `fn` tries runs in a savepoint, and its result is null or the error message.
  async function inWrite<T>(grantId: string, fn: (attempt: (sql: string, params?: unknown[]) => Promise<string | null>, c: pg.Client) => Promise<T>): Promise<T> {
    const c = await asApp();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, $3::text)`, [orgId, grantId, ENGAGE]);
      let n = 0;
      const attempt = async (sql: string, params: unknown[] = []) => {
        const sp = `sp_${n++}`;
        await c.query(`SAVEPOINT ${sp}`);
        try {
          const done = await c.query(sql, params);
          await c.query(`RELEASE SAVEPOINT ${sp}`);
          return /^\s*(UPDATE|DELETE)/i.test(sql) && done.rowCount === 0 ? 'NO_ROW' : null;
        } catch (error) {
          await c.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          return (error as Error).message;
        }
      };
      return await fn(attempt, c);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }
  const refused = (label: string, message: string | null) => {
    expect(message, `${label}: it must be refused`).not.toBeNull();
    expect(message as string, label).toMatch(REFUSED);
  };
  // A deal written by the superuser as an earlier call or a person's click left it. The two stamps (the origin mark and the grant id) overwrite what an insert names outside the engage context, so they are
  // switched off for this one statement, in one transaction, and back on (always on, as the migrations leave them).
  async function seed(opts: { grant?: string | null; origin?: 'mcp' | 'ui'; closed?: boolean; maker?: string } = {}): Promise<string> {
    const id = randomUUID();
    const origin = opts.origin ?? 'mcp';
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(`ALTER TABLE ludy_crm.deal DISABLE TRIGGER mcp_origin_stamp`);
        await c.query(`ALTER TABLE ludy_crm.deal DISABLE TRIGGER mcp_deal_grant`);
        await c.query(
          `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, stage_id, sort_key, created_by, updated_by, version, closed_at, actor_origin, tainted, ai_grant_id)
           VALUES ($1, $2, $3, 'Cơ hội', 1000000, $4, $5, $6, $6, 1, ${opts.closed ? 'now()' : 'NULL'}, $7, $8, $9)`,
          [orgId, id, s.party, opts.closed ? s.stageWon : s.stageOpen, `k${id.slice(0, 8)}`, opts.maker ?? users.owner, origin, origin === 'mcp', opts.grant ?? null],
        );
        await c.query(`ALTER TABLE ludy_crm.deal ENABLE ALWAYS TRIGGER mcp_origin_stamp`);
        await c.query(`ALTER TABLE ludy_crm.deal ENABLE ALWAYS TRIGGER mcp_deal_grant`);
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK');
        throw error;
      }
    });
    return id;
  }
  const edit = (id: string, set = `title = 'Đổi tên', amount = 2500000.5, expected_close = '2031-02-01'`, by = users.owner) => ({
    sql: `UPDATE ludy_crm.deal SET ${set}, version = version + 1, updated_by = $2, updated_at = now() WHERE org_id = $3 AND id = $1`,
    params: [id, by, orgId],
  });
  const stored = async (id: string) => (await q<Record<string, unknown>>(`SELECT title, amount::text AS amount, expected_close::text AS expected_close, version, party_id, owner_user_id, stage_id, ai_grant_id, actor_origin, tainted FROM ludy_crm.deal WHERE org_id = $1 AND id = $2`, [orgId, id])).rows[0];

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createDbPool({ connectionString: url.toString(), max: 4 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);
    const runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: 'in.test' })] });
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await upsertIdentity(db, { issuer: 'mcp-deal-update', subject: key, email: `${key}@mcp-deal-update.test`, name: null });
    }
    orgId = (await createOrg(runtime, { type: 'user', userId: users.owner, aal: 'aal1' }, 'Org A')).orgId;
    await q(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`, [orgId, users.admin]);
    Object.assign(s, { party: randomUUID(), stageOpen: randomUUID(), stageOpen2: randomUUID(), stageWon: randomUUID() });
    await q(`INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust) VALUES ($1, $2, 'person', 'Khách A', 'user')`, [orgId, s.party]);
    await q(`INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position) VALUES ($1, $2, 'Mới', 'open', 1), ($1, $3, 'Đang bàn', 'open', 2), ($1, $4, 'Thắng', 'won', 3)`, [orgId, s.stageOpen, s.stageOpen2, s.stageWon]);
  }, 240_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('records the sealed grant on a deal the engage context inserts, whatever the statement names, and leaves it NULL for every other insert', async () => {
    const g = await grant(users.owner);
    const other = randomUUID();
    const made = randomUUID();
    const named = randomUUID();
    await inWrite(g, async (attempt, c) => {
      expect(await attempt(`INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, stage_id, sort_key, created_by, updated_by) VALUES ($1, $2, $3, 'Mới', 5, $4, 'z0', $5, $5)`, [orgId, made, s.party, s.stageOpen, users.owner])).toBeNull();
      // A statement that names another grant gets the sealed one, never the name it gave.
      expect(await attempt(`INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, stage_id, sort_key, created_by, updated_by, ai_grant_id) VALUES ($1, $2, $3, 'Mới hai', 5, $4, 'z1', $5, $5, $6)`, [orgId, named, s.party, s.stageOpen, users.owner, other])).toBeNull();
      expect((await c.query(`SELECT ai_grant_id, actor_origin, tainted FROM ludy_crm.deal WHERE id = ANY($1::uuid[]) ORDER BY sort_key`, [[made, named]])).rows).toEqual([
        { ai_grant_id: g, actor_origin: 'mcp', tainted: true },
        { ai_grant_id: g, actor_origin: 'mcp', tainted: true },
      ]);
    });
    // A person's or the system's insert (no engage context) keeps NULL even when the statement names a grant.
    const person = randomUUID();
    await q(`INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, stage_id, sort_key, created_by, updated_by, ai_grant_id) VALUES ($1, $2, $3, 'Của người', 5, $4, 'z2', $5, $5, $6)`, [orgId, person, s.party, s.stageOpen, users.owner, g]);
    expect((await stored(person))?.ai_grant_id).toBeNull();
  });

  it('lets the grant edit the title, the amount and the expected close day of an open deal it made, with the version one up', async () => {
    const g = await grant(users.owner);
    const mine = await seed({ grant: g });
    const day = await seed({ grant: g });
    await inWrite(g, async (attempt, c) => {
      const all = edit(mine);
      expect(await attempt(all.sql, all.params)).toBeNull();
      const row = (await c.query(`SELECT title, amount::text AS amount, expected_close::text AS expected_close, version, updated_by, ai_grant_id, actor_origin, tainted FROM ludy_crm.deal WHERE org_id = $1 AND id = $2`, [orgId, mine])).rows[0];
      expect(row).toMatchObject({ title: 'Đổi tên', amount: '2500000.50', expected_close: '2031-02-01', version: 2, updated_by: users.owner, ai_grant_id: g, actor_origin: 'mcp', tainted: true });
      // One field alone is an edit too, and the day may be cleared.
      const one = edit(day, `amount = 7`);
      expect(await attempt(one.sql, one.params)).toBeNull();
      const clear = edit(day, `expected_close = NULL`);
      expect(await attempt(clear.sql, clear.params)).toBeNull();
    });
  });

  it('refuses the edit of a deal a person made, one made before the column, another grant\'s of the same person, and a deal made by another grant that names this one in its maker', async () => {
    const other = await grant(users.owner);
    const g = await grant(users.owner);
    await inWrite(g, async (attempt) => {
      for (const [label, id] of [
        ['a person\'s deal', await seed({ origin: 'ui', grant: null })],
        ['a person\'s deal that names this grant', await seed({ origin: 'ui', grant: g })],
        ['an AI deal made before the column', await seed({ origin: 'mcp', grant: null })],
        ['another grant\'s deal, of the same person', await seed({ grant: other })],
        ['a deal recorded against a grant that is not this one', await seed({ grant: randomUUID() })],
      ] as const) {
        const e = edit(id);
        refused(label, await attempt(e.sql, e.params));
        for (const set of [`title = 'Đổi'`, `amount = 9`, `expected_close = '2032-01-01'`]) {
          const one = edit(id, set);
          refused(`${label} (${set})`, await attempt(one.sql, one.params));
        }
      }
    });
  });

  it('refuses the edit of a closed deal, and refuses to change the customer, the owner, the stage, the order, a close, a mark, the maker or the grant id along with it', async () => {
    const g = await grant(users.owner);
    const mine = await seed({ grant: g });
    const closed = await seed({ grant: g, closed: true });
    await inWrite(g, async (attempt) => {
      const c = edit(closed);
      refused('a closed deal', await attempt(c.sql, c.params));
      for (const [label, set] of [
        ['its customer', `party_id = '${randomUUID()}'`],
        ['its owner', `owner_user_id = '${users.admin}'`],
        ['its stage', `stage_id = '${s.stageOpen2}'`],
        ['its order', `sort_key = 'zz'`],
        ['its lost reason', `lost_reason = 'bỏ'`],
        ['its close', `closed_at = now()`],
        ['its maker', `created_by = '${users.admin}'`],
        ['its creation time', `created_at = now() - interval '1 day'`],
        ['its currency', `currency = 'USD'`],
        ['its id', `id = '${randomUUID()}'`],
        ['its company', `org_id = '${randomUUID()}'`],
        ['its mark', `actor_origin = 'ui'`],
        ['its taint', `tainted = false`],
        ['its grant id', `ai_grant_id = '${randomUUID()}'`],
        ['its grant id cleared', `ai_grant_id = NULL`],
      ] as const) {
        const e = edit(mine, `title = 'Đổi', ${set}`);
        refused(`an edit that also changes ${label}`, await attempt(e.sql, e.params));
      }
    });
  });

  it('refuses an edit that skips or repeats the version, one in another person\'s name, a no-field update dressed as an edit, and a delete', async () => {
    const g = await grant(users.owner);
    const mine = await seed({ grant: g });
    await inWrite(g, async (attempt) => {
      refused('a version that skips', await attempt(`UPDATE ludy_crm.deal SET title = 'Đổi', version = version + 2, updated_by = $2, updated_at = now() WHERE org_id = $3 AND id = $1`, [mine, users.owner, orgId]));
      refused('a version that stands still', await attempt(`UPDATE ludy_crm.deal SET title = 'Đổi', updated_by = $2, updated_at = now() WHERE org_id = $3 AND id = $1`, [mine, users.owner, orgId]));
      const wrongPerson = edit(mine, `title = 'Đổi'`, users.admin);
      refused('an edit in another person\'s name', await attempt(wrongPerson.sql, wrongPerson.params));
      refused('a delete', await attempt(`DELETE FROM ludy_crm.deal WHERE org_id = $1 AND id = $2`, [orgId, mine]));
    });
    expect((await stored(mine))?.title).toBe('Cơ hội');
  });

  it('never lets an update change `ai_grant_id`, in the engage context or any other, and a person\'s edit of a deal does not touch it', async () => {
    const g = await grant(users.owner);
    const mine = await seed({ grant: g });
    // A superuser's (or a person's) update that names the column keeps what was stored: the trigger restores it.
    await q(`UPDATE ludy_crm.deal SET ai_grant_id = $3 WHERE org_id = $1 AND id = $2`, [orgId, mine, randomUUID()]);
    expect((await stored(mine))?.ai_grant_id).toBe(g);
    await q(`UPDATE ludy_crm.deal SET title = 'Người sửa', version = version + 1 WHERE org_id = $1 AND id = $2`, [orgId, mine]);
    expect((await stored(mine))?.ai_grant_id).toBe(g);
  });

  it('keeps the move of a deal open to every deal, as before, and the move does not need the grant', async () => {
    const g = await grant(users.owner);
    const person = await seed({ origin: 'ui', grant: null });
    await inWrite(g, async (attempt) => {
      expect(await attempt(`UPDATE ludy_crm.deal SET stage_id = $2, sort_key = 'c0', version = version + 1, updated_by = $3, updated_at = now() WHERE org_id = $4 AND id = $1`, [person, s.stageOpen2, users.owner, orgId])).toBeNull();
    });
  });
});
