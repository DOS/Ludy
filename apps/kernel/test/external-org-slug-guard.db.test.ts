// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 DB test for the externally synced org slug read-only guard (ADR-0068 Step 3, #8039):
// verifies assertOrgSlugMutable refuses both active and suspended externally linked orgs with 403
// EXTERNAL_ORG_SLUG_LOCKED while allowing local self-host orgs, and org.get reports externallySynced.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  EXTERNAL_ORG_SLUG_LOCKED_CODE,
  assertOrgSlugMutable,
  createOrg,
  isOrgExternallySynced,
  kernelCommands,
  kernelQueries,
  suspendExternalOrg,
  syncExternalOrg,
  upsertIdentity,
} from '@ludy/kernel';
import { DomainError, Runtime, defineQuery, type UserActor } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

const slugGuardProbe = defineQuery({
  name: 'test.org.slug_guard_probe',
  input: z.object({ assertMutable: z.boolean().default(true) }),
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx, input) => {
    const synced = await isOrgExternallySynced(ctx.trx, ctx.orgId);
    if (input.assertMutable) await assertOrgSlugMutable(ctx.trx, ctx.orgId);
    return { synced };
  },
});

suite('external org slug read-only guard on PostgreSQL (ADR-0068 Step 3, #8039)', () => {
  const dbName = `ludy_test_extslug_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let runtime: Runtime;
  let worker: Runtime;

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

    const loginUrl = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    pool = createPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 5 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 'test-worker-pw'), max: 5 });
    const registry = { commands: kernelCommands, queries: [...kernelQueries({ inboundDomain: null }), slugGuardProbe] };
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

  it('refuses slug mutation for active and suspended externally synced orgs and allows local self-host orgs', async () => {
    const db = createDb(pool);
    const tag = randomUUID().slice(0, 8);
    const userId = await upsertIdentity(db, {
      issuer: 'https://idp.example.test',
      subject: `slug-guard-${tag}`,
      email: `slug-guard-${tag}@example.test`,
      name: 'Slug Guard User',
    });
    const actor = asUser(userId);

    // 1. Local self-host org: not externally synced, slug guard allows mutation.
    const localOrg = await createOrg(runtime, actor, `Local Self-Host ${tag}`);
    const localDetail = await runtime.query<{ externallySynced?: boolean }>('kernel.org.get', {}, { actor, orgId: localOrg.orgId });
    expect(localDetail.externallySynced).toBe(false);

    const localProbe = await runtime.query<{ synced: boolean }>(
      'test.org.slug_guard_probe',
      { assertMutable: true },
      { actor, orgId: localOrg.orgId },
    );
    expect(localProbe.synced).toBe(false);

    // 2. Externally synced org: org.get reports externallySynced=true, slug guard refuses with 403.
    const issuer = 'https://idp.example.test';
    const externalOrgId = `ext-slug-guard-${tag}`;
    const synced = await syncExternalOrg(runtime, db, {
      actor,
      trigger: 'jwt',
      externalIssuer: issuer,
      externalOrgId,
      name: `Synced Org ${tag}`,
      slug: `synced-org-${tag}`,
      externalRole: 'owner',
    });

    const syncedDetail = await runtime.query<{ externallySynced?: boolean }>('kernel.org.get', {}, { actor, orgId: synced.orgId });
    expect(syncedDetail.externallySynced).toBe(true);

    const syncedRead = await runtime.query<{ synced: boolean }>(
      'test.org.slug_guard_probe',
      { assertMutable: false },
      { actor, orgId: synced.orgId },
    );
    expect(syncedRead.synced).toBe(true);

    try {
      await runtime.query('test.org.slug_guard_probe', { assertMutable: true }, { actor, orgId: synced.orgId });
      expect.unreachable('expected EXTERNAL_ORG_SLUG_LOCKED');
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe(EXTERNAL_ORG_SLUG_LOCKED_CODE);
      expect((err as DomainError).status).toBe(403);
    }

    // 3. Suspended externally synced org remains read-only for slug mutation.
    await suspendExternalOrg(worker, db, {
      trigger: 'webhook',
      externalIssuer: issuer,
      externalOrgId,
    });
    await expect(
      runtime.query('test.org.slug_guard_probe', { assertMutable: true }, { actor, orgId: synced.orgId }),
    ).rejects.toMatchObject({
      code: EXTERNAL_ORG_SLUG_LOCKED_CODE,
      status: 403,
    });
  });
});
