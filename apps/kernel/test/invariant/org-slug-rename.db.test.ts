// SPDX-License-Identifier: AGPL-3.0-only
// Reserved org-slug blocklist and owner-only audited slug rename on PostgreSQL (issue #8759, owner decision 2026-12-14).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; the run creates and drops its own database.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { isReservedOrgSlug, RESERVED_ORG_SLUGS } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { contextToken } from './fixtures/context-token.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const ROLES = ['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader'];
const suite = ADMIN ? describe : describe.skip;

type Actor = { type: 'user'; userId: string; aal: 'aal1' | 'aal2'; sessionId?: string; mfaAt?: number };

suite('org slug reserved blocklist and owner rename on PostgreSQL (#8759)', () => {
  const dbName = `ludy_test_org_slug_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  let pool: pg.Pool;
  let rt: Runtime;
  const clients: pg.Client[] = [];

  const asUser = (userId: string): Actor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): Actor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: '7e1c2b4a-5d6f-4a8b-9c0d-1e2f3a4b5c6d',
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function connect(url: string): Promise<pg.Client> {
    const client = createDbClient({ connectionString: url }, dbIds);
    await client.connect();
    clients.push(client);
    return client;
  }

  async function withAdmin<T>(fn: (admin: pg.Client) => Promise<T>): Promise<T> {
    const admin = createDbClient({ connectionString: adminUrl }, dbIds);
    await admin.connect();
    try {
      return await fn(admin);
    } finally {
      await admin.end();
    }
  }

  async function committedInContext(userId: string, orgId: string, fn: (c: pg.Client) => Promise<void>): Promise<void> {
    const app = await connect(appUrl);
    await app.query('BEGIN');
    try {
      await app.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      await fn(app);
      await app.query('COMMIT');
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  const person = (name: string) =>
    upsertIdentity(createDb(pool), {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@orgslug.test`,
      name: null,
    });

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
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    appUrl = url.toString();
    pool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    rt = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });
  }, 120_000);

  afterAll(async () => {
    for (const c of clients) await c.end().catch(() => {});
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pins SECURITY DEFINER, search_path, EXECUTE grants, and SQL/TS reserved-slug parity', async () => {
    const { defs, guardCallers, reservedResults } = await withAdmin(async (c) => ({
      defs: (
        await c.query<{ fn: string; secdef: boolean; config: string[] | null }>(
          `SELECT p.oid::regprocedure::text AS fn, p.prosecdef AS secdef, p.proconfig AS config
           FROM pg_catalog.pg_proc p
           WHERE p.oid IN (
             'ludy_kernel.is_reserved_org_slug(text)'::regprocedure,
             'ludy_kernel.tenant_slug_guard()'::regprocedure,
             'ludy_kernel.tenant_slug_requires_audit()'::regprocedure
           )
           ORDER BY 1`,
        )
      ).rows,
      guardCallers: (
        await c.query<{ fn: string; role: string }>(
          `SELECT f AS fn, r AS role
           FROM unnest(ARRAY['ludy_kernel.tenant_slug_guard()', 'ludy_kernel.tenant_slug_requires_audit()']) f,
                unnest($1::text[]) r
           WHERE has_function_privilege(r, f::regprocedure, 'EXECUTE')`,
          [ROLES],
        )
      ).rows,
      reservedResults: (
        await c.query<{ slug: string; reserved: boolean }>(
          `SELECT s AS slug, ludy_kernel.is_reserved_org_slug(s) AS reserved
           FROM unnest($1::text[]) s`,
          [[...RESERVED_ORG_SLUGS]],
        )
      ).rows,
    }));

    expect(defs).toEqual([
      { fn: 'ludy_kernel.is_reserved_org_slug(text)', secdef: false, config: ['search_path=pg_catalog, pg_temp'] },
      { fn: 'ludy_kernel.tenant_slug_guard()', secdef: true, config: ['search_path=pg_catalog, pg_temp'] },
      { fn: 'ludy_kernel.tenant_slug_requires_audit()', secdef: true, config: ['search_path=pg_catalog, pg_temp'] },
    ]);
    expect(guardCallers).toEqual([]);
    expect(reservedResults.every((r) => r.reserved === true)).toBe(true);
  });

  it('allows an owner with fresh MFA to rename org slug, audits { oldSlug, newSlug }, and blocks non-owners or missing MFA', async () => {
    const owner = await person('owner');
    const admin = await person('admin');
    const member = await person('member');
    const viewer = await person('viewer');
    const created = await createOrg(rt, asUser(owner), `Cong ty TNHH DOS ${randomUUID().slice(0, 6)}`);
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [created.orgId, admin, member, viewer],
      ),
    );

    // Transition (#8971, owner decision 2026-12-15): accept either current R3
    // (403 STEP_UP_REQUIRED) or new R2 owner-confirmed rename ({ orgId, slug }).
    let previousSlug = created.slug;
    const withoutMfa = await rt
      .execute<{ orgId: string; slug: string }>(
        'kernel.org.rename_slug',
        { slug: 'dos-mfa-test' },
        { actor: asUser(owner), orgId: created.orgId, idempotencyKey: randomUUID() },
      )
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    if (withoutMfa.ok) {
      expect(withoutMfa.value).toEqual({ orgId: created.orgId, slug: 'dos-mfa-test' });
      previousSlug = withoutMfa.value.slug;
    } else {
      expect(withoutMfa.error).toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });
    }

    // Non-owners with fresh MFA: refused 403 FORBIDDEN.
    for (const nonOwner of [admin, member, viewer]) {
      await expect(
        rt.execute('kernel.org.rename_slug', { slug: 'dos-denied' }, { actor: asMfa(nonOwner), orgId: created.orgId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    // Owner with fresh MFA succeeds (including 2-char slug).
    const renamed = await rt.execute<{ orgId: string; slug: string }>(
      'kernel.org.rename_slug',
      { slug: '  DOS  ' },
      { actor: asMfa(owner), orgId: created.orgId, idempotencyKey: randomUUID() },
    );
    expect(renamed).toEqual({ orgId: created.orgId, slug: 'dos' });

    const auditRow = await withAdmin(
      async (c) =>
        (
          await c.query<{ detail: Record<string, unknown> }>(
            `SELECT detail FROM ludy_kernel.audit_event
             WHERE org_id = $1 AND command = 'kernel.org.rename_slug' AND outcome = 'ok'
             ORDER BY occurred_at DESC, id DESC LIMIT 1`,
            [created.orgId],
          )
        ).rows[0]?.detail,
    );
    expect(auditRow).toMatchObject({ oldSlug: previousSlug, newSlug: 'dos' });

    // 2-char slug is valid.
    const twoChar = await rt.execute<{ orgId: string; slug: string }>(
      'kernel.org.rename_slug',
      { slug: 'vn' },
      { actor: asMfa(owner), orgId: created.orgId, idempotencyKey: randomUUID() },
    );
    expect(twoChar).toEqual({ orgId: created.orgId, slug: 'vn' });
  });

  it('rejects reserved slugs (400 ORG_SLUG_RESERVED), invalid formats (400 ORG_SLUG_INVALID), and duplicates (409 ORG_SLUG_TAKEN)', async () => {
    const ownerA = await person('owner-a');
    const ownerB = await person('owner-b');
    const orgA = await createOrg(rt, asUser(ownerA), `Alpha Corp ${randomUUID().slice(0, 6)}`);
    const orgB = await createOrg(rt, asUser(ownerB), `Beta Corp ${randomUUID().slice(0, 6)}`);

    for (const reserved of ['api', 'API', 'o', 'settings', 'favicon.svg', '.well-known', 'reset-password']) {
      await expect(
        rt.execute('kernel.org.rename_slug', { slug: reserved }, { actor: asMfa(ownerA), orgId: orgA.orgId }),
      ).rejects.toMatchObject({ code: 'ORG_SLUG_RESERVED', status: 400 });
    }

    for (const bad of ['a', 'bad--slug', '-lead', 'trail-', 'bad_slug']) {
      await expect(
        rt.execute('kernel.org.rename_slug', { slug: bad }, { actor: asMfa(ownerA), orgId: orgA.orgId }),
      ).rejects.toMatchObject({ code: 'ORG_SLUG_INVALID', status: 400 });
    }

    // Duplicate slug held by orgB -> 409 ORG_SLUG_TAKEN.
    await expect(
      rt.execute('kernel.org.rename_slug', { slug: orgB.slug }, { actor: asMfa(ownerA), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'ORG_SLUG_TAKEN', status: 409 });

    // Direct PostgreSQL UPDATE with reserved slug as ludy_app is refused by tenant_slug_guard.
    await expect(
      committedInContext(ownerA, orgA.orgId, async (c) => {
        await c.query(`UPDATE ludy_kernel.tenant SET slug = 'api' WHERE org_id = $1`, [orgA.orgId]);
      }),
    ).rejects.toMatchObject({ message: 'ORG_SLUG_RESERVED' });
  });

  it('enforces cross-org isolation, audit trigger, external sync lock, and slugify reserved fallback', async () => {
    const ownerA = await person('iso-a');
    const ownerB = await person('iso-b');
    const orgA = await createOrg(rt, asUser(ownerA), `Iso A ${randomUUID().slice(0, 6)}`);
    const orgB = await createOrg(rt, asUser(ownerB), `Iso B ${randomUUID().slice(0, 6)}`);

    // Cross-org: ownerB cannot rename orgA.
    await expect(
      rt.execute('kernel.org.rename_slug', { slug: 'hijacked-slug' }, { actor: asMfa(ownerB), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'NOT_A_MEMBER', status: 403 });

    // Direct SQL UPDATE of slug by owner without audit row is refused at commit.
    await expect(
      committedInContext(ownerA, orgA.orgId, async (c) => {
        await c.query('UPDATE ludy_kernel.tenant SET slug = $2 WHERE org_id = $1', [orgA.orgId, 'unaudited-slug']);
      }),
    ).rejects.toMatchObject({ message: 'ORG_SLUG_RENAME_UNAUDITED' });

    // Externally synced org cannot rename its slug.
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.org_external_link (org_id, external_issuer, external_org_id, external_slug, status)
         VALUES ($1, 'https://idp.example.test', $2, $3, 'active')`,
        [orgB.orgId, `ext-${randomUUID().slice(0, 8)}`, orgB.slug],
      ),
    );
    await expect(
      rt.execute('kernel.org.rename_slug', { slug: 'cannot-rename-ext' }, { actor: asMfa(ownerB), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'EXTERNAL_ORG_SLUG_LOCKED', status: 403 });

    // Creating an org with a reserved name never emits a reserved slug.
    const reservedNamed = await createOrg(rt, asUser(ownerA), 'Settings');
    expect(isReservedOrgSlug(reservedNamed.slug)).toBe(false);
    expect(reservedNamed.slug).toMatch(/^settings-org/);
  });
});
