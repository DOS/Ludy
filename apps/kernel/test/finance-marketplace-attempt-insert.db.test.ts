// SPDX-License-Identifier: AGPL-3.0-only
// Marketplace order line initial attempt guard (Refs #5454, follow-up of #2633 / #2635) on PostgreSQL 17:
// direct INSERT into ludy_finance.channel_order_line must start at attempt = 1 (explicit 1 or omitted default);
// any INSERT supplying attempt <> 1 (such as 2 or 0) is rejected by channel_order_line_insert_guard() with
// ERRCODE 23514 (CHANNEL_ORDER_ATTEMPT). Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('channel_order_line insert attempt guard (Refs #5454)', () => {
  const dbName = `ludy_test_mkt_ins_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@market.test`, name: null });

  async function seedOrder(): Promise<{ orgId: string; member: string; orderId: string }> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Sàn ${randomUUID().slice(0, 6)}`);
    const member = await identity('member');
    const orderId = randomUUID();
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]);
      await c.query("INSERT INTO ludy_finance.channel_order (org_id, id, platform, order_no) VALUES ($1, $2, 'shopee', $3)", [orgId, orderId, `ORD-${randomUUID().slice(0, 8)}`]);
    });
    return { orgId, member, orderId };
  }

  async function inUserTx<T>(userId: string, orgId: string, commit: boolean, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    let open = false;
    try {
      await c.query('BEGIN');
      open = true;
      await enterUser(c, userId, orgId);
      const out = await fn(c);
      if (commit) {
        await c.query('COMMIT');
        open = false;
      }
      return out;
    } finally {
      if (open) await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }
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
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('rejects direct INSERT with attempt <> 1 with 23514 CHANNEL_ORDER_ATTEMPT and accepts attempt = 1 or omitted default', async () => {
    const o = await seedOrder();

    for (const badAttempt of [2, 0, -1]) {
      await inUserTx(o.member, o.orgId, false, async (c) => {
        await expect(
          c.query(
            "INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, quantity, stage, attempt) VALUES ($1, $2, $3, 1, 'placed', $4)",
            [o.orgId, o.orderId, `BAD-APP-${badAttempt}`, badAttempt],
          ),
        ).rejects.toMatchObject({ code: '23514', message: expect.stringContaining('CHANNEL_ORDER_ATTEMPT') });
      });

      await expect(
        admin((c) =>
          c.query(
            "INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, quantity, stage, attempt) VALUES ($1, $2, $3, 1, 'placed', $4)",
            [o.orgId, o.orderId, `BAD-ADM-${badAttempt}`, badAttempt],
          ),
        ),
      ).rejects.toMatchObject({ code: '23514', message: expect.stringContaining('CHANNEL_ORDER_ATTEMPT') });
    }

    const countBefore = await admin(async (c) => (await c.query<{ n: number }>('SELECT count(*)::int AS n FROM ludy_finance.channel_order_line WHERE org_id = $1', [o.orgId])).rows[0]?.n);
    expect(countBefore).toBe(0);

    const insertedDefault = await inUserTx(o.member, o.orgId, true, async (c) =>
      (await c.query<{ attempt: number }>("INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, quantity, stage) VALUES ($1, $2, 'OK-DEFAULT', 1, 'placed') RETURNING attempt", [o.orgId, o.orderId])).rows[0]?.attempt,
    );
    expect(insertedDefault).toBe(1);

    const insertedExplicit = await inUserTx(o.member, o.orgId, true, async (c) =>
      (await c.query<{ attempt: number }>("INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, quantity, stage, attempt) VALUES ($1, $2, 'OK-EXPLICIT', 1, 'placed', 1) RETURNING attempt", [o.orgId, o.orderId])).rows[0]?.attempt,
    );
    expect(insertedExplicit).toBe(1);

    const saved = await admin(async (c) =>
      (await c.query<{ line_key: string; attempt: number }>('SELECT line_key, attempt FROM ludy_finance.channel_order_line WHERE org_id = $1 ORDER BY line_key', [o.orgId])).rows,
    );
    expect(saved).toEqual([
      { line_key: 'OK-DEFAULT', attempt: 1 },
      { line_key: 'OK-EXPLICIT', attempt: 1 },
    ]);
  });
});
