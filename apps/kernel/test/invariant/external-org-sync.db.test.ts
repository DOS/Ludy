// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, ADR-0068 Step 1, #8036, Refs #8026):
// Verifies security, tenancy, fail-closed role mapping, finance isolation, idempotency, auditability,
// and 10-year retention-safe suspension for ludy_kernel.org_external_link, kernel.org.sync_external,
// and kernel.org.sync_external_system against a real PostgreSQL 17 database. Keep this directory self-contained.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  EXTERNAL_ORG_SYNC_ACTOR,
  createOrg,
  kernelCommands,
  kernelQueries,
  listUserExternalOrgs,
  lookupExternalOrg,
  mapExternalOrgRole,
  suspendExternalOrg,
  syncExternalOrg,
  syncUserExternalOrgs,
  upsertIdentity,
} from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

suite('external OIDC org sync invariants on PostgreSQL (ADR-0068 Step 1, #8036)', () => {
  const dbName = `ludy_test_extorgsync_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let runtime: Runtime;
  let worker: Runtime;

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function newUser(label: string): Promise<string> {
    const tag = randomUUID().slice(0, 8);
    return upsertIdentity(createDb(pool), {
      issuer: 'https://idp.example.test',
      subject: `${label}-${tag}`,
      email: `${label}-${tag}@extorg.test`,
      name: `User ${label}`,
    });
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
    const loginUrl = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(username) : username;
      u.password = password;
      return u.toString();
    };
    pool = createDbPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 5 }, dbIds);
    workerPool = createDbPool({ connectionString: loginUrl('ludy_worker', 'test-worker-pw'), max: 5 }, dbIds);
    const registry = { commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) };
    runtime = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register(registry);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('prevents slug-squatting takeover by binding strictly on immutable (external_issuer, external_org_id)', async () => {
    const db = createDb(pool);
    const localOwner = await newUser('local-owner');
    const externalOwner = await newUser('ext-owner');
    const issuer = 'https://idp-squat.example.test';
    const extId = `org-ext-${randomUUID().slice(0, 8)}`;

    // Pre-existing local org claims the target slug 'acme-corp'.
    const localOrg = await createOrg(runtime, asUser(localOwner), 'Acme Corp');
    expect(localOrg.slug).toBe('acme-corp');

    const synced = await syncExternalOrg(runtime, db, {
      actor: asUser(externalOwner),
      trigger: 'jwt',
      externalIssuer: issuer,
      externalOrgId: extId,
      name: 'Acme External',
      slug: 'acme-corp',
      externalRole: 'owner',
    });

    expect(synced.orgId).not.toBe(localOrg.orgId);
    expect(synced.orgCreated).toBe(true);
    const expectedHash = createHash('sha256').update(`${issuer}|${extId}`).digest('hex').slice(0, 8);
    expect(synced.slug).toBe(`acme-corp-${expectedHash}`);

    // The pre-existing local org must remain untouched and have no external link or external owner membership.
    const localState = await withAdmin(async (c) => {
      const links = await c.query('SELECT 1 FROM ludy_kernel.org_external_link WHERE org_id = $1', [localOrg.orgId]);
      const extMember = await c.query('SELECT 1 FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [localOrg.orgId, externalOwner]);
      return { linkCount: links.rowCount, extMemberCount: extMember.rowCount };
    });
    expect(localState).toEqual({ linkCount: 0, extMemberCount: 0 });
  });

  it('handles concurrent sync calls idempotently without creating duplicate orgs or memberships', async () => {
    const db = createDb(pool);
    const userId = await newUser('concurrent');
    const issuer = 'https://idp-concurrent.example.test';
    const extId = `org-conc-${randomUUID().slice(0, 8)}`;

    const results = await Promise.all(
      [1, 2, 3].map(() =>
        syncExternalOrg(runtime, db, {
          actor: asUser(userId),
          trigger: 'jwt',
          externalIssuer: issuer,
          externalOrgId: extId,
          name: 'Concurrent Org',
          slug: `conc-${extId.slice(-6)}`,
          externalRole: 'owner',
        }),
      ),
    );

    const orgIds = new Set(results.map((r) => r.orgId));
    expect(orgIds.size).toBe(1);
    const orgId = results[0]!.orgId;

    const counts = await withAdmin(async (c) => {
      const links = await c.query('SELECT count(*)::int AS n FROM ludy_kernel.org_external_link WHERE external_issuer = $1 AND external_org_id = $2', [issuer, extId]);
      const members = await c.query('SELECT count(*)::int AS n FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [orgId, userId]);
      const audits = await c.query(`SELECT count(*)::int AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.org.sync_external' AND outcome = 'ok'`, [orgId]);
      return { links: links.rows[0].n, members: members.rows[0].n, audits: audits.rows[0].n };
    });
    expect(counts.links).toBe(1);
    expect(counts.members).toBe(1);
    expect(counts.audits).toBe(3);
  });

  it('maps unknown external roles fail-closed to viewer and never mutates role_assignment', async () => {
    expect(mapExternalOrgRole('owner')).toBe('owner');
    expect(mapExternalOrgRole('admin')).toBe('admin');
    expect(mapExternalOrgRole('member')).toBe('member');
    expect(mapExternalOrgRole('viewer')).toBe('viewer');
    expect(mapExternalOrgRole('OWNER')).toBe('viewer');
    expect(mapExternalOrgRole('superadmin')).toBe('viewer');
    expect(mapExternalOrgRole('finance.chief_accountant')).toBe('viewer');
    expect(mapExternalOrgRole('')).toBe('viewer');
    expect(mapExternalOrgRole(null)).toBe('viewer');
    expect(mapExternalOrgRole(undefined)).toBe('viewer');

    const db = createDb(pool);
    const ownerId = await newUser('role-owner');
    const secondId = await newUser('role-second');
    const issuer = 'https://idp-roles.example.test';
    const extId = `org-roles-${randomUUID().slice(0, 8)}`;

    const first = await syncExternalOrg(runtime, db, {
      actor: asUser(ownerId),
      trigger: 'jwt',
      externalIssuer: issuer,
      externalOrgId: extId,
      name: 'Role Org',
      slug: `role-org-${extId.slice(-6)}`,
      externalRole: 'owner',
    });
    expect(first.role).toBe('owner');

    const second = await syncExternalOrg(runtime, db, {
      actor: asUser(secondId),
      trigger: 'jwt',
      externalIssuer: issuer,
      externalOrgId: extId,
      name: 'Role Org Renamed',
      slug: `role-org-${extId.slice(-6)}`,
      externalRole: 'finance.chief_accountant',
    });
    expect(second.orgId).toBe(first.orgId);
    expect(second.role).toBe('viewer');
    expect(second.renamed).toBe(true);

    // Promote second user to admin via sync; verify role_assignment remains empty.
    const promoted = await syncExternalOrg(runtime, db, {
      actor: asUser(secondId),
      trigger: 'jwt',
      externalIssuer: issuer,
      externalOrgId: extId,
      name: 'Role Org Renamed',
      slug: `role-org-${extId.slice(-6)}`,
      externalRole: 'admin',
    });
    expect(promoted.previousRole).toBe('viewer');
    expect(promoted.role).toBe('admin');
    expect(promoted.roleChanged).toBe(true);

    const roleAssignments = await withAdmin(async (c) => {
      const res = await c.query('SELECT count(*)::int AS n FROM ludy_kernel.role_assignment WHERE org_id = $1', [first.orgId]);
      return res.rows[0].n;
    });
    expect(roleAssignments).toBe(0);
  });

  it('revokes removed memberships and suspends deleted orgs without deleting tenant or audit rows', async () => {
    const db = createDb(pool);
    const ownerId = await newUser('ret-owner');
    const memberId = await newUser('ret-member');
    const issuer = 'https://idp-retention.example.test';
    const extId1 = `org-ret1-${randomUUID().slice(0, 8)}`;
    const extId2 = `org-ret2-${randomUUID().slice(0, 8)}`;

    // Provision two external orgs with ownerId as owner, and add memberId to both.
    const org1 = await syncExternalOrg(runtime, db, {
      actor: asUser(ownerId),
      trigger: 'jwt',
      externalIssuer: issuer,
      externalOrgId: extId1,
      name: 'Retention Org 1',
      slug: `ret1-${extId1.slice(-6)}`,
      externalRole: 'owner',
    });
    const org2 = await syncExternalOrg(runtime, db, {
      actor: asUser(ownerId),
      trigger: 'jwt',
      externalIssuer: issuer,
      externalOrgId: extId2,
      name: 'Retention Org 2',
      slug: `ret2-${extId2.slice(-6)}`,
      externalRole: 'owner',
    });

    await syncUserExternalOrgs(runtime, db, {
      actor: asUser(memberId),
      externalIssuer: issuer,
      claims: [
        { id: extId1, name: 'Retention Org 1', slug: `ret1-${extId1.slice(-6)}`, role: 'member' },
        { id: extId2, name: 'Retention Org 2', slug: `ret2-${extId2.slice(-6)}`, role: 'admin' },
      ],
      activeExternalOrgId: extId2,
    });
    expect((await listUserExternalOrgs(db, memberId, issuer)).length).toBe(2);

    // Next JWT for memberId drops extId2 -> membership in org2 is revoked, org1 remains active.
    const reconciled = await syncUserExternalOrgs(runtime, db, {
      actor: asUser(memberId),
      externalIssuer: issuer,
      claims: [{ id: extId1, name: 'Retention Org 1', slug: `ret1-${extId1.slice(-6)}`, role: 'member' }],
      activeExternalOrgId: extId1,
    });
    expect(reconciled.activeOrgId).toBe(org1.orgId);
    expect(reconciled.revoked).toHaveLength(1);
    expect(reconciled.revoked[0]).toMatchObject({ orgId: org2.orgId, userId: memberId, previousRole: 'admin', revoked: true });
    expect((await listUserExternalOrgs(db, memberId, issuer)).map((o) => o.orgId)).toEqual([org1.orgId]);

    // Webhook organization.deleted suspends org1 link and removes non-pinned memberships,
    // while keeping tenant row, last owner (for offboarding), and every audit_event row intact.
    const suspended = await suspendExternalOrg(worker, db, {
      trigger: 'webhook',
      externalIssuer: issuer,
      externalOrgId: extId1,
    });
    expect(suspended).toMatchObject({
      action: 'suspend_org',
      orgId: org1.orgId,
      linkStatus: 'suspended',
      suspendedMembers: 1,
      preservedOwners: 1,
    });

    const lookupAfter = await lookupExternalOrg(db, issuer, extId1);
    expect(lookupAfter?.status).toBe('suspended');

    const persisted = await withAdmin(async (c) => {
      const tenant = await c.query('SELECT status FROM ludy_kernel.tenant WHERE org_id = $1', [org1.orgId]);
      const audits = await c.query(
        `SELECT command, detail->>'action' AS action FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command IN ('kernel.org.sync_external', 'kernel.org.sync_external_system')
         ORDER BY occurred_at ASC`,
        [org1.orgId],
      );
      const members = await c.query('SELECT user_id, role FROM ludy_kernel.tenant_member WHERE org_id = $1', [org1.orgId]);
      return { tenantStatus: tenant.rows[0]?.status, actions: audits.rows.map((r) => r.action), members: members.rows };
    });
    expect(persisted.tenantStatus).toBe('active');
    expect(persisted.actions).toContain('upsert');
    expect(persisted.actions).toContain('suspend_org');
    expect(persisted.members).toEqual([{ user_id: ownerId, role: 'owner' }]);

    // A stale JWT for the revoked member MUST NOT reactivate the suspended org or re-add the revoked member.
    const staleJwtRes = await syncExternalOrg(runtime, db, {
      actor: asUser(memberId),
      trigger: 'jwt',
      externalIssuer: issuer,
      externalOrgId: extId1,
      name: 'Stale JWT Attempt',
      slug: `ret1-${extId1.slice(-6)}`,
      externalRole: 'admin',
    });
    expect(staleJwtRes).toMatchObject({
      orgId: org1.orgId,
      linkStatus: 'suspended',
      membershipCreated: false,
      renamed: false,
      role: null,
    });
    const afterStaleJwt = await withAdmin(async (c) => {
      const link = await c.query('SELECT status FROM ludy_kernel.org_external_link WHERE org_id = $1', [org1.orgId]);
      const members = await c.query('SELECT user_id, role FROM ludy_kernel.tenant_member WHERE org_id = $1', [org1.orgId]);
      return { linkStatus: link.rows[0]?.status, members: members.rows };
    });
    expect(afterStaleJwt.linkStatus).toBe('suspended');
    expect(afterStaleJwt.members).toEqual([{ user_id: ownerId, role: 'owner' }]);
  });

  it('enforces the 48-char tenant slug CHECK on long slugs and long colliding slugs', async () => {
    const db = createDb(pool);
    const localOwner = await newUser('longslug-local');
    const extOwner = await newUser('longslug-ext');
    const issuer = 'https://idp-longslug.example.test';
    const longSlug = 'very-long-external-organization-slug-exceeding-forty-eight-characters';
    const extId1 = `org-long1-${randomUUID().slice(0, 8)}`;
    const extId2 = `org-long2-${randomUUID().slice(0, 8)}`;

    const first = await syncExternalOrg(runtime, db, {
      actor: asUser(localOwner),
      trigger: 'jwt',
      externalIssuer: issuer,
      externalOrgId: extId1,
      name: 'Long Slug Org 1',
      slug: longSlug,
      externalRole: 'owner',
    });
    expect(first.slug.length).toBeLessThanOrEqual(48);

    // Second external org with the exact same long slug collides and must still fit within 48 chars.
    const second = await syncExternalOrg(runtime, db, {
      actor: asUser(extOwner),
      trigger: 'jwt',
      externalIssuer: issuer,
      externalOrgId: extId2,
      name: 'Long Slug Org 2',
      slug: longSlug,
      externalRole: 'owner',
    });
    expect(second.orgId).not.toBe(first.orgId);
    expect(second.slug.length).toBeLessThanOrEqual(48);
  });

  it('refuses non-system actors and mismatched external links fail-closed', async () => {
    const ownerId = await newUser('authz-owner');
    const localOrg = await createOrg(runtime, asUser(ownerId), 'Local Only Org');

    // User actor is refused by access: 'system' on kernel.org.sync_external_system.
    await expect(
      runtime.execute(
        'kernel.org.sync_external_system',
        {
          action: 'suspend_org',
          trigger: 'webhook',
          externalIssuer: 'https://idp.example.test',
          externalOrgId: 'non-existent',
        },
        { orgId: localOrg.orgId, actor: asUser(ownerId) },
      ),
    ).rejects.toThrow(DomainError);

    // System actor targeting an unlinked org is refused with EXTERNAL_LINK_NOT_FOUND.
    await expect(
      worker.execute(
        'kernel.org.sync_external_system',
        {
          action: 'suspend_org',
          trigger: 'webhook',
          externalIssuer: 'https://idp.example.test',
          externalOrgId: 'non-existent',
        },
        { orgId: localOrg.orgId, actor: EXTERNAL_ORG_SYNC_ACTOR },
      ),
    ).rejects.toMatchObject({ code: 'EXTERNAL_LINK_NOT_FOUND', status: 404 });
  });
});
