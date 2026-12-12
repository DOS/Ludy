// SPDX-License-Identifier: AGPL-3.0-only
// The campaign pack's label and queue slot reads (#8177, owner decision 2026-12-12; docs/plan/social.md section 3.8): `social.mcp.labels` lists the org's Social labels and `social.mcp.queue_slots` the open
// queue slots of one channel, both for Uy.
// - a company grant holding `ludy.social.draft` reads them; a `ludy.read`-only company grant, a member-bound grant and a person's own session are refused, and a grant used in another org is refused (401);
// - the labels answer has exactly the keys `labels` and `tainted`, each label exactly `id`, `name`, `color`, `startsOn`, `endsOn` and `postCount` (never who created it or its UTM fields), only the grant's own org's labels
//   ride in it, and it is marked tainted (a label's name is typed by a member);
// - the queue slots answer has exactly the keys `connectionId`, `timeZone`, `paused`, `slots`, `capped` and `tainted`, each slot exactly `at` and `label`; a channel of another org answers no slots, and the window is bounded (1 to 31 days).
// Part of the invariant suite; imports package code under test, never helpers from outside test/invariant/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries, zMcpLabelsInput, zMcpQueueSlotsInput } from '@ludy/mod-social';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface Labels {
  labels: Array<{ id: string; name: string; color: string | null; startsOn: string | null; endsOn: string | null; postCount: number }>;
  tainted: boolean;
}
interface Slots {
  connectionId: string;
  timeZone: string | null;
  paused: boolean;
  slots: Array<{ at: string; label: string | null }>;
  capped: boolean;
  tainted: boolean;
}

suite('Social MCP label and queue slot reads for the campaign pack (#8177)', () => {
  const dbName = `ludy_test_mcp_social_pack_reads_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let orgA = '';
  let orgB = '';
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  const users = { ownerA: '', ownerB: '' };
  const grants = { draftA: '', readOnlyA: '', memberA: '', draftB: '' };
  let channelB = '';

  const mcpActor = (userId: string, grantId: string, scopes: string[], kind: 'company' | 'member' = 'company'): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Uy Test', scopes, kind },
  });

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
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...socialQueries],
    });
    users.ownerA = await upsertIdentity(db, { issuer: 'mcp-pack-reads', subject: 'ownerA', email: 'ownerA@mcp-pack-reads.test', name: 'Owner A' });
    users.ownerB = await upsertIdentity(db, { issuer: 'mcp-pack-reads', subject: 'ownerB', email: 'ownerB@mcp-pack-reads.test', name: 'Owner B' });
    orgA = (await createOrg(runtime, { type: 'user', userId: users.ownerA, aal: 'aal1' }, 'Org A')).orgId;
    orgB = (await createOrg(runtime, { type: 'user', userId: users.ownerB, aal: 'aal1' }, 'Org B')).orgId;

    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      for (const [key, org, user, scopes, kind, memberId] of [
        ['draftA', orgA, users.ownerA, ['ludy.read', 'ludy.social.draft'], 'company', null],
        ['readOnlyA', orgA, users.ownerA, ['ludy.read'], 'company', null],
        ['memberA', orgA, users.ownerA, ['ludy.read'], 'member', users.ownerA],
        ['draftB', orgB, users.ownerB, ['ludy.read', 'ludy.social.draft'], 'company', null],
      ] as const) {
        const id = randomUUID();
        grants[key] = id;
        await c.query(
          `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
           VALUES ($1, $2, $3, $4, 'Uy Test', 'client.example.com', $5::text[], $6, now(), now() + interval '30 days', $3, $7, $8)`,
          [org, id, user, `client-${id}`, scopes, `oauth-${id}`, kind, memberId],
        );
      }
    } finally {
      await c.end();
    }
    const ownerA: UserActor = { type: 'user', userId: users.ownerA, aal: 'aal1' };
    const ownerB: UserActor = { type: 'user', userId: users.ownerB, aal: 'aal1' };
    await runtime.execute('social.label.create', { name: 'PackLabelA' }, { actor: ownerA, orgId: orgA });
    await runtime.execute('social.label.create', { name: 'PackLabelCanaryB' }, { actor: ownerB, orgId: orgB });
    // A channel of org B with a queue of open slots every day, so the read has something real to leak.
    channelB = randomUUID();
    const c2 = createDbClient({ connectionString: adminUrl }, dbIds);
    await c2.connect();
    try {
      await c2.query('INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)', [orgB, channelB, 'sandbox', `acct-${channelB.slice(0, 8)}`, 'Kênh B', users.ownerB]);
    } finally {
      await c2.end();
    }
    await runtime.execute('social.queue.set', { connectionId: channelB, timeZone: 'Asia/Ho_Chi_Minh', slots: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, minute: 540 })), lowDays: 2 }, { actor: ownerB, orgId: orgB });
  }, 180_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  const refused = async (name: string, input: Record<string, unknown>) => {
    const readOnly = mcpActor(users.ownerA, grants.readOnlyA, ['ludy.read'], 'company');
    const member = mcpActor(users.ownerA, grants.memberA, ['ludy.read'], 'member');
    const browser: UserActor = { type: 'user', userId: users.ownerA, aal: 'aal1' };
    for (const actor of [readOnly, member, browser]) {
      await expect(runtime.query(name, input, { actor, orgId: orgA })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    const draftA = mcpActor(users.ownerA, grants.draftA, ['ludy.read', 'ludy.social.draft'], 'company');
    await expect(runtime.query(name, input, { actor: draftA, orgId: orgB })).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });
  };

  it('refuses a ludy.read-only company grant, a member-bound grant, a person\'s own session and a grant used in another org', async () => {
    await refused('social.mcp.labels', {});
    await refused('social.mcp.queue_slots', { connectionId: randomUUID() });
  });

  it('answers the labels with exactly the pinned keys, only the grant\'s own org and marked tainted', async () => {
    const draftA = mcpActor(users.ownerA, grants.draftA, ['ludy.read', 'ludy.social.draft'], 'company');
    const out = await runtime.query<Labels>('social.mcp.labels', {}, { actor: draftA, orgId: orgA });
    expect(Object.keys(out).sort()).toEqual(['labels', 'tainted']);
    expect(out.tainted).toBe(true);
    expect(out.labels.map((l) => l.name)).toEqual(['PackLabelA']);
    for (const l of out.labels) expect(Object.keys(l).sort()).toEqual(['color', 'endsOn', 'id', 'name', 'postCount', 'startsOn']);
    expect(JSON.stringify(out)).not.toContain('PackLabelCanaryB');
    expect(zMcpLabelsInput.safeParse({ smuggled: 1 }).success).toBe(false);
  });

  it('answers the queue slots with exactly the pinned keys, nothing for a channel of another org, and a bounded window', async () => {
    const draftA = mcpActor(users.ownerA, grants.draftA, ['ludy.read', 'ludy.social.draft'], 'company');
    const out = await runtime.query<Slots>('social.mcp.queue_slots', { connectionId: randomUUID() }, { actor: draftA, orgId: orgA });
    expect(Object.keys(out).sort()).toEqual(['capped', 'connectionId', 'paused', 'slots', 'tainted', 'timeZone']);
    expect(out.slots).toEqual([]);
    expect(out.tainted).toBe(true);
    // Org B's own grant reads its channel's slots with exactly the pinned keys; org A's grant, asking for the same channel id, gets nothing.
    const draftB = mcpActor(users.ownerB, grants.draftB, ['ludy.read', 'ludy.social.draft'], 'company');
    const own = await runtime.query<Slots>('social.mcp.queue_slots', { connectionId: channelB, days: 7 }, { actor: draftB, orgId: orgB });
    expect(own.slots.length).toBeGreaterThan(0);
    for (const slot of own.slots) expect(Object.keys(slot).sort()).toEqual(['at', 'label']);
    const foreign = await runtime.query<Slots>('social.mcp.queue_slots', { connectionId: channelB, days: 7 }, { actor: draftA, orgId: orgA });
    expect(foreign.slots).toEqual([]);
    expect(foreign.timeZone).toBeNull();
    expect(zMcpQueueSlotsInput.safeParse({ connectionId: randomUUID(), days: 32 }).success).toBe(false);
    expect(zMcpQueueSlotsInput.safeParse({ connectionId: randomUUID(), days: 0 }).success).toBe(false);
    expect(zMcpQueueSlotsInput.safeParse({ connectionId: randomUUID(), smuggled: 1 }).success).toBe(false);
    expect(zMcpQueueSlotsInput.safeParse({ connectionId: randomUUID() }).data).toMatchObject({ days: 14 });
  });
});
