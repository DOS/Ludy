// SPDX-License-Identifier: AGPL-3.0-only
// The occasion campaign pack's "Tạo bộ bài" command (#8177) on PostgreSQL 17: the label, the calendar mark and three draft outlines, found again when pressed twice, only on the occasion's real day,
// members and above only. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own
// database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('social occasion pack on PostgreSQL (#8177)', () => {
  const dbName = `ludy_test_social_pack_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@social.test`, name: null });

  async function org() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const member = await person('member');
    const viewer = await person('viewer');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')", [orgId, member, viewer]));
    return { orgId, owner, member, viewer };
  }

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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...socialCommands], queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries] });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function channel(orgId: string, owner: string) {
    const id = randomUUID();
    await admin((c) =>
      c.query('INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)', [orgId, id, 'sandbox', `acct-${id.slice(0, 8)}`, 'Kênh thử', owner]),
    );
    return id;
  }

  it('sets up the label, the mark and three labelled drafts once, and finds them again when pressed twice', async () => {
    const o = await org();
    await channel(o.orgId, o.owner);
    const exec = <T>(user: string, name: string, input: unknown) => rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId });
    const first = await exec<{ labelId: string; noteId: string; postIds: string[]; labelName: string }>(o.member, 'social.occasion.pack_create', { occasion: 'tet', on: '2027-02-06' });
    expect(first.labelName).toBe('Tết 2027');
    expect(first.postIds).toHaveLength(3);
    const second = await exec<{ labelId: string; noteId: string; postIds: string[] }>(o.owner, 'social.occasion.pack_create', { occasion: 'tet', on: '2027-02-06' });
    expect(second).toMatchObject({ labelId: first.labelId, noteId: first.noteId, postIds: [] });
    const counts = await admin(async (c) => ({
      labels: (await c.query('SELECT count(*)::int AS n FROM ludy_social.label WHERE org_id = $1 AND name = $2', [o.orgId, 'Tết 2027'])).rows[0].n,
      notes: (await c.query("SELECT count(*)::int AS n FROM ludy_social.calendar_note WHERE org_id = $1 AND title = 'Tết 2027' AND starts_on = '2027-02-06'", [o.orgId])).rows[0].n,
      labelled: (await c.query('SELECT count(*)::int AS n FROM ludy_social.post_label WHERE org_id = $1 AND label_id = $2', [o.orgId, first.labelId])).rows[0].n,
      drafts: (await c.query("SELECT count(*)::int AS n FROM ludy_social.post_variant WHERE org_id = $1 AND status = 'draft'", [o.orgId])).rows[0].n,
    }));
    expect(counts).toEqual({ labels: 1, notes: 1, labelled: 3, drafts: 3 });
  });

  it('makes the label and the mark but no draft when the org has no usable channel', async () => {
    const o = await org();
    const out = await rt.execute<{ postIds: string[]; labelName: string }>('social.occasion.pack_create', { occasion: 'black_friday', on: '2027-11-26' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(out).toMatchObject({ postIds: [], labelName: 'Black Friday 2027' });
  });

  it('refuses a day that is not the occasion\'s own, an unknown occasion and a viewer', async () => {
    const o = await org();
    const run = (user: string, input: unknown) => rt.execute('social.occasion.pack_create', input, { actor: asUser(user), orgId: o.orgId });
    await expect(run(o.owner, { occasion: 'tet', on: '2027-02-07' })).rejects.toMatchObject({ code: 'OCCASION_DATE_INVALID' });
    await expect(run(o.owner, { occasion: 'women_day', on: '2027-03-09' })).rejects.toMatchObject({ code: 'OCCASION_DATE_INVALID' });
    await expect(run(o.owner, { occasion: 'valentine', on: '2027-02-14' })).rejects.toBeDefined();
    await expect(run(o.viewer, { occasion: 'tet', on: '2027-02-06' })).rejects.toMatchObject({ status: 403 });
  });
});
