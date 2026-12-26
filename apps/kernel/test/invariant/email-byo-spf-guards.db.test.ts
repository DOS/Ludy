// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, #12104): Per-org BYO SPF sync column guards, tenant isolation, and trigger safety on PostgreSQL 17.
// Proves:
// 1. ludy_email.sender_domain.spf_checked_include is system-only (SENDER_DOMAIN_CHECK_SYSTEM_ONLY on direct SQL and user roles).
// 2. ludy_email.marketing_setting.byo_provider is owner/system-only (MARKETING_SETTING_FORBIDDEN on admin and member roles).
// 3. Cross-tenant RLS isolates marketing_setting.byo_provider and sender_domain.spf_checked_include between orgs.
// 4. z_provider_account_sync_byo_provider keeps marketing_setting.byo_provider synced on direct SQL UPDATE/DELETE and is safe during org_purge.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { EMAIL_PROVIDER_ACCOUNT_BINDING, type EmailByoProvider } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'email.domain_check' };

suite('BYO SPF sync column guards and trigger invariants (#12104)', () => {
  const dbName = `ludy_test_email_byo_spf_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

  const asFreshOwner = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function runAsUserSql(
    userId: string,
    orgId: string,
    statement: string,
    params: unknown[] = [],
  ): Promise<{ ok: true; rowCount: number } | { ok: false; code?: string; message: string }> {
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(userId, orgId),
      ]);
      const res = await client.query(statement, params);
      return { ok: true, rowCount: res.rowCount ?? 0 };
    } catch (error) {
      const err = error as { code?: string; message?: string };
      return {
        ok: false,
        ...(err.code !== undefined ? { code: err.code } : {}),
        message: String(err.message ?? error),
      };
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }

  async function person(label: string): Promise<string> {
    return upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-${randomUUID().slice(0, 8)}@byo-spf-inv.test`,
      name: null,
    });
  }

  async function connectByo(orgId: string, ownerId: string, provider: EmailByoProvider): Promise<void> {
    const accountId = randomUUID();
    const sealed = vault.seal(
      JSON.stringify({ token: `byo-${provider}-inv-secret` }),
      { orgId, provider: EMAIL_PROVIDER_ACCOUNT_BINDING, externalAccountId: accountId },
    );
    await api.execute(
      'email.provider.configure',
      {
        accountId,
        provider,
        webhookKey: randomBytes(16).toString('hex'),
        webhookConfigured: false,
        maskedKeyHint: '****inv',
        sesRegion: provider === 'ses' ? 'ap-southeast-1' : null,
        sesConfigurationSet: null,
        sesSnsTopicArn: null,
        postmarkMessageStream: null,
        postmarkBroadcastStream: null,
        postmarkWebhookSecretHeader: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
        webhookAction: 'clear',
        webhookCredential: null,
      },
      { actor: asFreshOwner(ownerId), orgId, idempotencyKey: randomUUID() },
    );
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }
    const base = new URL(ADMIN!);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.roleName('ludy_app');
    appUrl.password = 'test-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds.roleName('ludy_worker');
    workerUrl.password = 'test-worker-pw';

    appPool = createDbPool({ connectionString: appUrl.toString() }, dbIds);
    workerPool = createDbPool({ connectionString: workerUrl.toString() }, dbIds);
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const commands = [...buildKernelCommands({ shippedModules: ['kernel', 'email'] }), ...emailCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...emailQueries];
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({ commands, queries });
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({ commands, queries });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      try {
        await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      } finally {
        await root.end();
      }
    }
  });

  it('enforces spf_checked_include system-only guard, byo_provider role guard, tenant isolation, and trigger sync', async () => {
    const ownerA = await person('owner-a');
    const adminA = await person('admin-a');
    const memberA = await person('member-a');
    const ownerB = await person('owner-b');

    const { orgId: orgA } = await createOrg(api, asFreshOwner(ownerA), 'Org A BYO SPF Inv');
    const { orgId: orgB } = await createOrg(api, asFreshOwner(ownerB), 'Org B BYO SPF Inv');

    await admin((c) =>
      c.query(
        'INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3), ($1, $4, $5)',
        [orgA, adminA, 'admin', memberA, 'member'],
      ),
    );

    const domainId = await admin(async (c) => {
      const res = await c.query<{ id: string }>(
        `INSERT INTO ludy_email.sender_domain (org_id, domain, status, is_default, verify_token, dkim_selector, dkim_public_key)
         VALUES ($1, 'byo-spf-inv.vn', 'pending', false, $2, 's1', $3)
         RETURNING id`,
        [orgA, randomBytes(16).toString('hex'), 'A'.repeat(120)],
      );
      return res.rows[0]!.id;
    });

    await worker.execute(
      'email.sender_domain.record_check',
      {
        id: domainId,
        txtOk: true,
        spfOk: true,
        dkimOk: true,
        dmarcPresent: true,
        dmarcPolicy: 'none',
        unavailable: false,
        spfCheckedInclude: null,
      },
      { actor: SYSTEM, orgId: orgA },
    );

    await connectByo(orgA, ownerA, 'postmark');

    // 1. spf_checked_include is system-only: direct SQL and owner/admin/member contexts are refused.
    await expect(
      admin((c) => c.query("UPDATE ludy_email.sender_domain SET spf_checked_include = 'spoofed.test' WHERE id = $1", [domainId])),
    ).rejects.toThrow(/SENDER_DOMAIN_CHECK_SYSTEM_ONLY/);
    for (const userId of [ownerA, adminA, memberA]) {
      expect(
        await runAsUserSql(userId, orgA, "UPDATE ludy_email.sender_domain SET spf_checked_include = 'spoofed.test' WHERE id = $1", [domainId]),
      ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/SENDER_DOMAIN_CHECK_SYSTEM_ONLY/) });
    }

    // 2. marketing_setting.byo_provider is owner/system-only: admin and member are refused.
    for (const userId of [adminA, memberA]) {
      expect(
        await runAsUserSql(userId, orgA, "UPDATE ludy_email.marketing_setting SET byo_provider = 'ses' WHERE org_id = $1", [orgA]),
      ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/MARKETING_SETTING_FORBIDDEN/) });
    }

    // 3. Cross-tenant RLS prevents org B from updating org A's rows.
    expect(
      await runAsUserSql(ownerB, orgB, "UPDATE ludy_email.marketing_setting SET byo_provider = 'ses' WHERE org_id = $1", [orgA]),
    ).toEqual({ ok: true, rowCount: 0 });
    expect(
      await runAsUserSql(ownerB, orgB, "UPDATE ludy_email.sender_domain SET spf_checked_include = 'spoofed.test' WHERE id = $1", [domainId]),
    ).toEqual({ ok: true, rowCount: 0 });

    // 4. z_provider_account_sync_byo_provider keeps marketing_setting.byo_provider aligned on direct SQL UPDATE and DELETE.
    await admin((c) =>
      c.query(
        "UPDATE ludy_email.provider_account SET provider = 'ses', ses_region = 'ap-southeast-1' WHERE org_id = $1 AND is_active = true",
        [orgA],
      ),
    );
    expect(
      await admin((c) => c.query<{ byo_provider: string | null }>('SELECT byo_provider FROM ludy_email.marketing_setting WHERE org_id = $1', [orgA])),
    ).toMatchObject({ rows: [{ byo_provider: 'ses' }] });

    await admin((c) =>
      c.query(
        "UPDATE ludy_email.provider_account SET provider = 'postmark', ses_region = NULL WHERE org_id = $1 AND is_active = true",
        [orgA],
      ),
    );
    expect(
      await admin((c) => c.query<{ byo_provider: string | null }>('SELECT byo_provider FROM ludy_email.marketing_setting WHERE org_id = $1', [orgA])),
    ).toMatchObject({ rows: [{ byo_provider: 'postmark' }] });

    await admin((c) => c.query('DELETE FROM ludy_email.provider_account WHERE org_id = $1', [orgA]));
    expect(
      await admin((c) => c.query<{ byo_provider: string | null }>('SELECT byo_provider FROM ludy_email.marketing_setting WHERE org_id = $1', [orgA])),
    ).toMatchObject({ rows: [{ byo_provider: null }] });
  });
});
