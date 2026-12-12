// SPDX-License-Identifier: AGPL-3.0-only
// Invariant pins for `social.wake.occasions` and `ludy_social.occasion_off` (#8318, follow-up of #8177):
// - exact ids-only projection (`{ off: SocialPackOccasion[] }`), closed enum values, zero tenant text / canary / ids leaked;
// - company grant holding only `['ludy.read']` of an owner or admin reads only its own org's switched-off occasions;
// - cross-org grant and demoted-to-member company grant rejected with 401 MCP_GRANT_INVALID;
// - member-bound grant (owner or member) and browser sessions (owner, admin, member, viewer) rejected with 403;
// - database refuses unknown occasion words (CHECK constraint) and UPDATE on ludy_social.occasion_off by ludy_tenant (REVOKE UPDATE).
// Part of the invariant suite: self-contained fixtures only, never imports helpers outside test/invariant/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { SOCIAL_PACK_OCCASIONS, type EngageWakeOccasions } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const CANARY = 'CanarySecretOccasion7777';

suite('social.wake.occasions and ludy_social.occasion_off invariants (#8318)', () => {
  const dbName = `ludy_test_wake_occasions_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let rt: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  const rows = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  async function makeOrg(tag: string) {
    const db = createDb(appPool);
    const owner = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${tag}-${randomUUID().slice(0, 8)}@occ.test`, name: CANARY })) as string;
    const adminUser = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `admin-${tag}-${randomUUID().slice(0, 8)}@occ.test`, name: CANARY })) as string;
    const member = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `member-${tag}-${randomUUID().slice(0, 8)}@occ.test`, name: CANARY })) as string;
    const viewer = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `viewer-${tag}-${randomUUID().slice(0, 8)}@occ.test`, name: CANARY })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${CANARY} ${tag}`);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [orgId, adminUser, member, viewer]);
    const grant = async (userId: string, scopes: string[], kind: 'company' | 'member' = 'company') => {
      const grantId = randomUUID();
      if (kind === 'member') await rows('UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1', [orgId]);
      await rows(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Uy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
        [orgId, grantId, userId, `oauth-${grantId}`, `client-${grantId}`, scopes, kind, kind === 'member' ? userId : null],
      );
      if (kind === 'company') {
        const made = makeWakeSecret(vault, orgId, grantId);
        await rt.execute('kernel.mcp.wake.set', { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true }, { actor: asUser(owner), orgId });
      }
      return grantId;
    };
    const actor = (userId: string, grantId: string, scopes: string[], kind?: 'member'): UserActor => ({
      type: 'user',
      userId,
      aal: 'aal1',
      mcp: { grantId, clientId: 'wake-up', clientName: 'Wake-up', scopes, ...(kind ? { kind } : {}) },
    });
    return { orgId, owner, adminUser, member, viewer, grant, actor };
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(user) : user;
      u.password = password;
      return u.toString();
    };
    appPool = createDbPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    const workerPool = createDbPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    pools.push(appPool, workerPool);
    const registered = { commands: [...kernelCommands, ...socialCommands], queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries] };
    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registered);
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('returns exact ids-only projection scoped to the grant org, allows owner/admin company grants with ludy.read only, and refuses cross-org, member-bound, non-admin and browser callers', async () => {
    const a = await makeOrg('A');
    const b = await makeOrg('B');

    await rt.execute('social.occasion.set', { occasion: 'tet', enabled: false }, { actor: asUser(a.owner), orgId: a.orgId });
    await rt.execute('social.occasion.set', { occasion: 'black_friday', enabled: false }, { actor: asUser(b.owner), orgId: b.orgId });
    await rt.execute('social.occasion.set', { occasion: 'women_day', enabled: false }, { actor: asUser(b.adminUser), orgId: b.orgId });

    // Owner and admin company grants holding ONLY `ludy.read` succeed and see only their own org's switched-off words.
    const ownerGrantA = await a.grant(a.owner, ['ludy.read']);
    const adminGrantA = await a.grant(a.adminUser, ['ludy.read']);
    const ownerActorA = a.actor(a.owner, ownerGrantA, ['ludy.read']);
    const adminActorA = a.actor(a.adminUser, adminGrantA, ['ludy.read']);

    const resOwner = await worker.query<EngageWakeOccasions>('social.wake.occasions', {}, { actor: ownerActorA, orgId: a.orgId });
    const resAdmin = await worker.query<EngageWakeOccasions>('social.wake.occasions', {}, { actor: adminActorA, orgId: a.orgId });
    expect(Object.keys(resOwner)).toEqual(['off']);
    expect(resOwner).toEqual({ off: ['tet'] });
    expect(resAdmin).toEqual({ off: ['tet'] });
    for (const id of resOwner.off) expect(SOCIAL_PACK_OCCASIONS).toContain(id);

    const serialized = JSON.stringify(resOwner);
    expect(serialized).not.toContain(CANARY);
    expect(serialized).not.toContain(a.orgId);
    expect(serialized).not.toContain(a.owner);
    expect(serialized).not.toContain('black_friday');
    expect(serialized).not.toContain('women_day');

    // Org A grant asked in org B is refused 401 MCP_GRANT_INVALID.
    await expect(worker.query('social.wake.occasions', {}, { actor: ownerActorA, orgId: b.orgId })).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });

    // Member-bound grants (owner or member) are refused 403.
    const memberBoundOwnerA = await a.grant(a.owner, ['ludy.read'], 'member');
    await expect(rt.query('social.wake.occasions', {}, { actor: a.actor(a.owner, memberBoundOwnerA, ['ludy.read'], 'member'), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    const memberBoundMemberA = await a.grant(a.member, ['ludy.read'], 'member');
    await expect(rt.query('social.wake.occasions', {}, { actor: a.actor(a.member, memberBoundMemberA, ['ludy.read'], 'member'), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });

    // Browser sessions of every role (owner, admin, member, viewer) are refused 403 (they use social.occasion.off_list instead).
    for (const userId of [a.owner, a.adminUser, a.member, a.viewer]) {
      await expect(rt.query('social.wake.occasions', {}, { actor: asUser(userId), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    }

    // Demoting the consenting admin of a company grant to member revokes standing (401 MCP_GRANT_INVALID).
    await rows("UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2", [a.orgId, a.adminUser]);
    await expect(worker.query('social.wake.occasions', {}, { actor: adminActorA, orgId: a.orgId })).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });
  });

  it('enforces closed occasion enum CHECK constraint and REVOKE UPDATE for ludy_tenant at the database layer', async () => {
    const o = await makeOrg('C');
    await rt.execute('social.occasion.set', { occasion: 'vietnam_women_day', enabled: false }, { actor: asUser(o.owner), orgId: o.orgId });

    // Unknown occasion word is rejected by the CHECK constraint (23514).
    await expect(
      rows('INSERT INTO ludy_social.occasion_off (org_id, occasion) VALUES ($1, $2)', [o.orgId, 'christmas']),
    ).rejects.toMatchObject({ code: '23514' });

    // UPDATE as ludy_app (ludy_tenant) is rejected with permission denied (42501) at privilege check before RLS.
    const c = await appPool.connect();
    try {
      await expect(c.query("UPDATE ludy_social.occasion_off SET occasion = 'tet' WHERE org_id = $1", [o.orgId])).rejects.toMatchObject({ code: '42501' });
    } finally {
      c.release();
    }
  });
});
