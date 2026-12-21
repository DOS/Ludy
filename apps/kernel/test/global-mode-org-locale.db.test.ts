// SPDX-License-Identifier: AGPL-3.0-only
// Global Mode v1 Slice 1 (#11155): org country_code, localization_pack, and base_currency onboarding,
// CHECK constraints, owner/admin RBAC guard, post-creation base_currency immutability, and audit enforcement.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { contextToken } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Global Mode v1 Slice 1: org country_code, localization_pack, base_currency (#11155)', () => {
  const dbName = `ludy_test_org_locale_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let runtime: Runtime;
  let ownerId = '';
  let adminId = '';
  let memberId = '';
  let viewerId = '';

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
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
    appUrl = app.toString();

    pool = createPool({ connectionString: appUrl, max: 2 });
    db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: kernelCommands,
      queries: kernelQueries({ inboundDomain: 'in.test' }),
    });

    ownerId = await upsertIdentity(db, { issuer: 'test', subject: 'locale-owner', email: 'owner@locale.test', name: 'Owner' });
    adminId = await upsertIdentity(db, { issuer: 'test', subject: 'locale-admin', email: 'admin@locale.test', name: 'Admin' });
    memberId = await upsertIdentity(db, { issuer: 'test', subject: 'locale-member', email: 'member@locale.test', name: 'Member' });
    viewerId = await upsertIdentity(db, { issuer: 'test', subject: 'locale-viewer', email: 'viewer@locale.test', name: 'Viewer' });
  });

  afterAll(async () => {
    await pool?.end().catch(() => {});
    if (adminUrl) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
      await root.end();
    }
  });

  it('defaults existing and newly created VN orgs to VN / vn / VND', async () => {
    const created = await createOrg(runtime, asUser(ownerId), 'Default VN Co', randomUUID());
    const detail = await runtime.query<{ countryCode: string; localizationPack: string; baseCurrency: string }>(
      'kernel.org.get',
      {},
      { actor: asUser(ownerId), orgId: created.orgId },
    );
    expect(detail).toMatchObject({
      countryCode: 'VN',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    });
  });

  it('creates Global orgs (US/USD and AU/AUD) and exposes locale in org.create and org.get', async () => {
    const usOrg = await createOrg(runtime, asUser(ownerId), 'Acme Global US', randomUUID(), 'team', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    expect(usOrg).toMatchObject({
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    const auOrg = await createOrg(runtime, asUser(ownerId), 'Sydney Studio', randomUUID(), 'solo', {
      countryCode: 'AU',
      localizationPack: 'global',
      baseCurrency: 'AUD',
    });
    expect(auOrg).toMatchObject({
      countryCode: 'AU',
      localizationPack: 'global',
      baseCurrency: 'AUD',
    });

    // Rejects unsupported currency at creation
    await expect(
      createOrg(runtime, asUser(ownerId), 'Bad Currency Co', randomUUID(), 'solo', {
        countryCode: 'US',
        localizationPack: 'global',
        baseCurrency: 'XXX',
      }),
    ).rejects.toBeInstanceOf(DomainError);

    const detail = await runtime.query<{ countryCode: string; localizationPack: string; baseCurrency: string; taxCode: string | null }>(
      'kernel.org.get',
      {},
      { actor: asUser(ownerId), orgId: usOrg.orgId },
    );
    expect(detail).toMatchObject({
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
      taxCode: null,
    });

    // Non-VND Global org starts with Finance enabled (#11185) and can switch it off and back on.
    const disabled = await runtime.execute<{ module: string; enabled: boolean }>(
      'kernel.org.set_app',
      { module: 'finance', enabled: false },
      { actor: asUser(ownerId), orgId: usOrg.orgId },
    );
    expect(disabled).toMatchObject({ module: 'finance', enabled: false });
    const reenabled = await runtime.execute<{ module: string; enabled: boolean }>(
      'kernel.org.set_app',
      { module: 'finance', enabled: true },
      { actor: asUser(ownerId), orgId: usOrg.orgId },
    );
    expect(reenabled).toMatchObject({ module: 'finance', enabled: true });
  });

  it('enforces CHECK constraints on country_code and localization_pack', async () => {
    const org = await createOrg(runtime, asUser(ownerId), 'Constraint Check Org', randomUUID());

    await expect(
      withAdmin((c) => c.query(`UPDATE ludy_kernel.tenant SET country_code = 'us' WHERE org_id = $1`, [org.orgId])),
    ).rejects.toThrow(/tenant_country_code_check/);

    await expect(
      withAdmin((c) => c.query(`UPDATE ludy_kernel.tenant SET country_code = 'USA' WHERE org_id = $1`, [org.orgId])),
    ).rejects.toThrow(/tenant_country_code_check/);

    await expect(
      withAdmin((c) => c.query(`UPDATE ludy_kernel.tenant SET localization_pack = 'eu' WHERE org_id = $1`, [org.orgId])),
    ).rejects.toThrow(/tenant_localization_pack_check/);
  });

  it('allows owner/admin to update org locale, refuses member/viewer, and enforces audit & base_currency immutability', async () => {
    const org = await createOrg(runtime, asUser(ownerId), 'RBAC Locale Org', randomUUID(), 'team', {
      countryCode: 'SG',
      localizationPack: 'global',
      baseCurrency: 'SGD',
    });
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [org.orgId, adminId, memberId, viewerId],
      );
    });

    // Owner updates to GB / global (baseCurrency stays SGD)
    const byOwner = await runtime.execute<{ countryCode: string; localizationPack: string; baseCurrency: string }>(
      'kernel.org.set_locale',
      { countryCode: 'GB', localizationPack: 'global' },
      { actor: asUser(ownerId), orgId: org.orgId },
    );
    expect(byOwner).toEqual({ countryCode: 'GB', localizationPack: 'global', baseCurrency: 'SGD' });

    // Admin updates country to US
    const byAdmin = await runtime.execute<{ countryCode: string; localizationPack: string; baseCurrency: string }>(
      'kernel.org.set_locale',
      { countryCode: 'US' },
      { actor: asUser(adminId), orgId: org.orgId },
    );
    expect(byAdmin).toEqual({ countryCode: 'US', localizationPack: 'global', baseCurrency: 'SGD' });

    // Switching a non-VND org to Vietnam pack is refused (422 VN_PACK_REQUIRES_VND)
    await expect(
      runtime.execute('kernel.org.set_locale', { localizationPack: 'vn' }, { actor: asUser(ownerId), orgId: org.orgId }),
    ).rejects.toMatchObject({ code: 'VN_PACK_REQUIRES_VND', status: 422 });

    // Member and viewer are refused
    await expect(
      runtime.execute('kernel.org.set_locale', { countryCode: 'VN' }, { actor: asUser(memberId), orgId: org.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      runtime.execute('kernel.org.set_locale', { countryCode: 'VN' }, { actor: asUser(viewerId), orgId: org.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Direct SQL update as member is refused by tenant_locale_guard
    const memberClient = new pg.Client({ connectionString: appUrl });
    await memberClient.connect();
    try {
      await memberClient.query('BEGIN');
      await memberClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [org.orgId, contextToken(memberId, org.orgId)]);
      await expect(
        memberClient.query(`UPDATE ludy_kernel.tenant SET country_code = 'VN' WHERE org_id = $1`, [org.orgId]),
      ).rejects.toThrow(/ORG_LOCALE_FORBIDDEN/);
      await memberClient.query('ROLLBACK');
    } finally {
      await memberClient.end();
    }

    // Direct SQL update of base_currency as owner after creation is refused by tenant_locale_guard
    const ownerClient = new pg.Client({ connectionString: appUrl });
    await ownerClient.connect();
    try {
      await ownerClient.query('BEGIN');
      await ownerClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [org.orgId, contextToken(ownerId, org.orgId)]);
      await expect(
        ownerClient.query(`UPDATE ludy_kernel.tenant SET base_currency = 'USD' WHERE org_id = $1`, [org.orgId]),
      ).rejects.toThrow(/BASE_CURRENCY_IMMUTABLE/);
      await ownerClient.query('ROLLBACK');

      // Two-statement bypass attempt (rewriting created_at = now() before base_currency) is refused
      await ownerClient.query('BEGIN');
      await ownerClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [org.orgId, contextToken(ownerId, org.orgId)]);
      await expect(
        ownerClient.query(`UPDATE ludy_kernel.tenant SET created_at = pg_catalog.now() WHERE org_id = $1`, [org.orgId]),
      ).rejects.toThrow(/TENANT_CREATED_AT_IMMUTABLE/);
      await ownerClient.query('ROLLBACK');

      // Direct SQL update of country_code as owner without audit row fails at COMMIT via tenant_locale_requires_audit
      await ownerClient.query('BEGIN');
      await ownerClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [org.orgId, contextToken(ownerId, org.orgId)]);
      await ownerClient.query(`UPDATE ludy_kernel.tenant SET country_code = 'VN' WHERE org_id = $1`, [org.orgId]);
      await expect(ownerClient.query('COMMIT')).rejects.toThrow(/ORG_LOCALE_AUDIT_REQUIRED/);
    } finally {
      await ownerClient.end();
    }
  });
});
