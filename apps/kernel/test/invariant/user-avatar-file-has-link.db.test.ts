// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, #14406 item 1):
// Direct SQL security boundaries and pg_proc hardening for ludy_notes.file_has_link(uuid).
// Keep this directory self-contained: import only fixtures in test/invariant/ and workspace packages under test.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { enterUser } from './fixtures/context-token.ts';
import { resolveDbIdentifiers, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function sha256Hex(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

suite('invariant: ludy_notes.file_has_link(uuid) security boundaries (#14406)', () => {
  const dbName = `ludy_inv_avatar_link_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let dbIds: DbIdentifiers;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });

  async function seedFile(
    orgId: string,
    seed: string,
    source: 'user_avatar' | 'upload',
    createdBy: string | null,
    erased = false,
  ): Promise<string> {
    const digest = sha256Hex(seed);
    const { rows } = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_kernel.file (org_id, sha256, storage_key, filename, content_type, size_bytes, source, created_by)
       VALUES ($1, $2, $3, $4, $5, 64, $6, $7)
       RETURNING id`,
      [
        orgId,
        digest,
        `org/${orgId}/${digest}`,
        source === 'user_avatar' ? 'avatar.png' : 'doc.pdf',
        source === 'user_avatar' ? 'image/png' : 'application/pdf',
        source,
        createdBy,
      ],
    );
    const fileId = rows[0]!.id;
    if (erased) {
      await adminPool.query('ALTER TABLE ludy_kernel.file DISABLE TRIGGER file_erased_guard');
      try {
        await adminPool.query(
          'UPDATE ludy_kernel.file SET erased_at = pg_catalog.now() WHERE org_id = $1 AND id = $2',
          [orgId, fileId],
        );
      } finally {
        await adminPool.query('ALTER TABLE ludy_kernel.file ENABLE ALWAYS TRIGGER file_erased_guard');
      }
    }
    return fileId;
  }

  async function asSealedUser<T>(orgId: string, userId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, userId, orgId);
      const result = await fn(c);
      await c.query('COMMIT');
      return result;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    dbIds = await resolveDbIdentifiers(adminPool);

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      stepUp: 'off',
    }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });
  });

  afterAll(async () => {
    await appPool?.end().catch(() => undefined);
    await workerPool?.end().catch(() => undefined);
    await adminPool?.end().catch(() => undefined);
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('pins SECURITY DEFINER, STABLE, search_path, and direct EXECUTE grant solely to ludy_tenant', async () => {
    const fnSig = 'ludy_notes.file_has_link(uuid)';
    const fnProc = (
      await adminPool.query<{
        prosecdef: boolean;
        provolatile: string;
        proconfig: string[] | null;
        result_type: string;
        pub_exec: boolean;
        auth_reader_exec: boolean;
        prober_exec: boolean;
        reporter_exec: boolean;
        tenant_exec: boolean;
        app_exec: boolean;
        worker_exec: boolean;
      }>(
        `SELECT p.prosecdef,
                p.provolatile,
                p.proconfig,
                pg_catalog.pg_get_function_result(p.oid) AS result_type,
                pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
                pg_catalog.has_function_privilege($2, p.oid, 'EXECUTE') AS auth_reader_exec,
                pg_catalog.has_function_privilege($3, p.oid, 'EXECUTE') AS prober_exec,
                pg_catalog.has_function_privilege($4, p.oid, 'EXECUTE') AS reporter_exec,
                pg_catalog.has_function_privilege($5, p.oid, 'EXECUTE') AS tenant_exec,
                pg_catalog.has_function_privilege($6, p.oid, 'EXECUTE') AS app_exec,
                pg_catalog.has_function_privilege($7, p.oid, 'EXECUTE') AS worker_exec
           FROM pg_catalog.pg_proc p
          WHERE p.oid = pg_catalog.to_regprocedure($1::text)::oid`,
        [
          fnSig,
          dbIds.role('auth_reader'),
          dbIds.role('prober'),
          dbIds.role('reporter'),
          dbIds.role('tenant'),
          dbIds.role('app'),
          dbIds.role('worker'),
        ],
      )
    ).rows[0];

    expect(fnProc).toEqual({
      prosecdef: true,
      provolatile: 's',
      proconfig: ['search_path=pg_catalog, pg_temp'],
      result_type: 'boolean',
      pub_exec: false,
      auth_reader_exec: false,
      prober_exec: false,
      reporter_exec: false,
      tenant_exec: true,
      app_exec: true, // inherited via GRANT ludy_tenant TO ludy_app
      worker_exec: true, // inherited via GRANT ludy_tenant TO ludy_worker
    });

    // Direct ACL grantees: solely ludy_tenant (never PUBLIC, ludy_app, ludy_worker, or other roles).
    const directAcl = await adminPool.query<{ grantee: string; grantable: boolean }>(
      `SELECT COALESCE(r.rolname, 'PUBLIC') AS grantee, a.is_grantable AS grantable
         FROM pg_catalog.pg_proc p
         CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
         LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE p.oid = pg_catalog.to_regprocedure($1::text)::oid
          AND a.privilege_type = 'EXECUTE'
          AND a.grantee <> p.proowner
        ORDER BY 1`,
      [fnSig],
    );
    expect(directAcl.rows.map((r) => [r.grantee, r.grantable])).toEqual([[dbIds.role('tenant'), false]]);
  });

  it('enforces sealed user context, membership, org isolation, avatar ownership, and NULL fail-closed semantics', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const ownerA = await upsertIdentity(db, {
      issuer: 'inv-avatar-link',
      subject: `owner-a-${tag}`,
      email: `owner-a-${tag}@avatar-link.test`,
      name: 'Owner A',
    });
    const viewerA = await upsertIdentity(db, {
      issuer: 'inv-avatar-link',
      subject: `viewer-a-${tag}`,
      email: `viewer-a-${tag}@avatar-link.test`,
      name: 'Viewer A',
    });
    const ownerB = await upsertIdentity(db, {
      issuer: 'inv-avatar-link',
      subject: `owner-b-${tag}`,
      email: `owner-b-${tag}@avatar-link.test`,
      name: 'Owner B',
    });

    const { orgId: orgA } = await createOrg(rt, asUser(ownerA), `Org A ${tag}`);
    const { orgId: orgB } = await createOrg(rt, asUser(ownerB), `Org B ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`,
      [orgA, viewerA],
    );

    const ownerAAvatar = await seedFile(orgA, `avatar-a-${tag}`, 'user_avatar', ownerA);
    const viewerAAvatar = await seedFile(orgA, `avatar-v-${tag}`, 'user_avatar', viewerA);
    const nonAvatarFile = await seedFile(orgA, `upload-a-${tag}`, 'upload', ownerA);
    const erasedAvatar = await seedFile(orgA, `erased-a-${tag}`, 'user_avatar', ownerA, true);
    const nullOwnerAvatar = await seedFile(orgA, `null-owner-${tag}`, 'user_avatar', null);

    // Calling outside a sealed user context is refused.
    await expect(
      appPool.query('SELECT ludy_notes.file_has_link($1::uuid)', [ownerAAvatar]),
    ).rejects.toMatchObject({ code: '42501' });

    // Worker system context is refused by ctx_actor_type() = 'user' guard even though ludy_worker inherits ludy_tenant.
    const wc = await workerPool.connect();
    try {
      await wc.query('BEGIN');
      await wc.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA]);
      await expect(
        wc.query('SELECT ludy_notes.file_has_link($1::uuid)', [ownerAAvatar]),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await wc.query('ROLLBACK').catch(() => undefined);
      wc.release();
    }

    // Own unlinked avatar returns false; once linked from viewerA's private note (invisible under RLS), returns true.
    const unlinked = await asSealedUser(orgA, ownerA, (c) =>
      c.query<{ has_link: boolean }>('SELECT ludy_notes.file_has_link($1::uuid) AS has_link', [ownerAAvatar]),
    );
    expect(unlinked.rows[0]?.has_link).toBe(false);

    const noteRes = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title)
       VALUES ($1, $2, 'private', 'Private ref')
       RETURNING id`,
      [orgA, viewerA],
    );
    await adminPool.query(
      `INSERT INTO ludy_notes.link (org_id, note_id, target_type, target_id, file_id, created_by)
       VALUES ($1, $2, 'kernel.file', $3, $3, $4)`,
      [orgA, noteRes.rows[0]!.id, ownerAAvatar, viewerA],
    );
    const linked = await asSealedUser(orgA, ownerA, (c) =>
      c.query<{ has_link: boolean }>('SELECT ludy_notes.file_has_link($1::uuid) AS has_link', [ownerAAvatar]),
    );
    expect(linked.rows[0]?.has_link).toBe(true);

    // NULL fails closed returning true.
    const nullRes = await asSealedUser(orgA, ownerA, (c) =>
      c.query<{ has_link: boolean }>('SELECT ludy_notes.file_has_link(NULL::uuid) AS has_link'),
    );
    expect(nullRes.rows[0]?.has_link).toBe(true);

    // Probing another member's avatar, non-avatar file, erased avatar, legacy NULL-owner avatar, or cross-org avatar fails closed.
    for (const [orgId, userId, fileId] of [
      [orgA, ownerA, viewerAAvatar],
      [orgA, ownerA, nonAvatarFile],
      [orgA, ownerA, erasedAvatar],
      [orgA, ownerA, nullOwnerAvatar],
      [orgB, ownerB, ownerAAvatar],
    ] as const) {
      await expect(
        asSealedUser(orgId, userId, (c) => c.query('SELECT ludy_notes.file_has_link($1::uuid)', [fileId])),
      ).rejects.toMatchObject({ code: '42501' });
    }
  });
});
