// SPDX-License-Identifier: AGPL-3.0-only
// The campaign pack's occasion read (#8177, owner decision 2026-12-12; docs/plan/social.md section 3.8): `social.mcp.occasions` lists the pack's occasions (Tết, 8/3, 20/10, Black Friday) that fall in the next
// `daysAhead` days (at most 90) as an id from a closed list, a day, the days to go, whether the wake is open and the name of the pack's label, from the pure date rules of `occasions.ts`.
// - a company grant holding `ludy.social.draft` reads it; a `ludy.read`-only company grant, a member-bound grant, a person's own session and a grant of another org are refused (as `social.mcp.brand_context`);
// - the answer has exactly the keys `today` and `occasions`, and each occasion exactly `id`, `date`, `daysAway`, `wakeOpen` and `labelName`: it reads no tenant row and holds no text a person wrote, so org A's
//   brand voice, banned words and ideas never ride in it and two orgs get the same answer.
// Part of the invariant suite; imports package code under test, never helpers from outside test/invariant/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries, zMcpOccasionsInput } from '@ludy/mod-social';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface Occasions {
  today: string;
  occasions: Array<{ id: string; date: string; daysAway: number; wakeOpen: boolean; labelName: string }>;
}

suite('Social MCP occasion read for the campaign pack (#8177)', () => {
  const dbName = `ludy_test_mcp_social_occasions_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let orgA = '';
  let orgB = '';
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  const users = { ownerA: '', ownerB: '' };
  const grants = { draftA: '', readOnlyA: '', memberA: '', draftB: '' };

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
    users.ownerA = await upsertIdentity(db, { issuer: 'mcp-occasions', subject: 'ownerA', email: 'ownerA@mcp-occasions.test', name: 'Owner A' });
    users.ownerB = await upsertIdentity(db, { issuer: 'mcp-occasions', subject: 'ownerB', email: 'ownerB@mcp-occasions.test', name: 'Owner B' });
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
      // Tenant text that must never ride in the answer.
      await c.query(
        `INSERT INTO ludy_social.brand_voice (org_id, channel_connection_id, description, use_words, avoid_words, emoji, updated_by) VALUES ($1, NULL, 'OccasionCanary voice', ARRAY['OccasionCanary'], ARRAY[]::text[], true, $2)`,
        [orgA, users.ownerA],
      );
    } finally {
      await c.end();
    }
  }, 180_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('refuses a ludy.read-only company grant, a member-bound grant and a person\'s own session, and a grant used in another org', async () => {
    const readOnly = mcpActor(users.ownerA, grants.readOnlyA, ['ludy.read'], 'company');
    const member = mcpActor(users.ownerA, grants.memberA, ['ludy.read'], 'member');
    const browser: UserActor = { type: 'user', userId: users.ownerA, aal: 'aal1' };
    for (const actor of [readOnly, member, browser]) {
      await expect(runtime.query('social.mcp.occasions', {}, { actor, orgId: orgA })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    const draftA = mcpActor(users.ownerA, grants.draftA, ['ludy.read', 'ludy.social.draft'], 'company');
    await expect(runtime.query('social.mcp.occasions', {}, { actor: draftA, orgId: orgB })).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });
  });

  it('answers the pack\'s occasions with exactly the pinned keys, in order, inside the window, from the date rules', async () => {
    const draftA = mcpActor(users.ownerA, grants.draftA, ['ludy.read', 'ludy.social.draft'], 'company');
    const out = await runtime.query<Occasions>('social.mcp.occasions', {}, { actor: draftA, orgId: orgA });
    expect(Object.keys(out).sort()).toEqual(['occasions', 'today']);
    expect(out.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const o of out.occasions) {
      expect(Object.keys(o).sort()).toEqual(['date', 'daysAway', 'id', 'labelName', 'wakeOpen']);
      expect(['tet', 'women_day', 'vietnam_women_day', 'black_friday']).toContain(o.id);
      expect(o.daysAway).toBeGreaterThanOrEqual(0);
      expect(o.daysAway).toBeLessThanOrEqual(90);
      expect(o.labelName.endsWith(` ${o.date.slice(0, 4)}`)).toBe(true);
      expect(o.labelName.length).toBeLessThanOrEqual(50);
      expect(o.wakeOpen).toBe(o.daysAway <= 21 && o.daysAway >= 14);
    }
    expect(out.occasions.map((o) => o.date)).toEqual(out.occasions.map((o) => o.date).sort());
    // A shorter window is a prefix of the longer one.
    const short = await runtime.query<Occasions>('social.mcp.occasions', { daysAhead: 30 }, { actor: draftA, orgId: orgA });
    expect(short.occasions.every((o) => o.daysAway <= 30)).toBe(true);
    expect(out.occasions.slice(0, short.occasions.length)).toEqual(short.occasions);
  });

  it('holds no tenant text and answers two orgs the same, and refuses a window beyond 90 days or an unknown key', async () => {
    const draftA = mcpActor(users.ownerA, grants.draftA, ['ludy.read', 'ludy.social.draft'], 'company');
    const draftB = mcpActor(users.ownerB, grants.draftB, ['ludy.read', 'ludy.social.draft'], 'company');
    const a = await runtime.query<Occasions>('social.mcp.occasions', {}, { actor: draftA, orgId: orgA });
    const b = await runtime.query<Occasions>('social.mcp.occasions', {}, { actor: draftB, orgId: orgB });
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).not.toContain('OccasionCanary');
    expect(zMcpOccasionsInput.safeParse({ daysAhead: 91 }).success).toBe(false);
    expect(zMcpOccasionsInput.safeParse({ daysAhead: 0 }).success).toBe(false);
    expect(zMcpOccasionsInput.safeParse({ smuggled: 1 }).success).toBe(false);
    expect(zMcpOccasionsInput.safeParse({}).data).toEqual({ daysAhead: 90 });
  });
});
