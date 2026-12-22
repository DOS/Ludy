// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 37D opt-in BYO PDF Document Sealing config (#11286):
//   - Tenant isolation & RLS (owner/admin writes, member read-only with masked admin metadata, agent reads none)
//   - Fresh MFA step-up requirement when enabling BYO seal, updating credentials, or disabling
//   - Expired certificate rejection on save
//   - CSC URL-change secret re-entry guard (including 2-step null -> URL sequence)
//   - Encrypted credential storage (ciphertext never returned in API responses)
//   - Disable command preserving mode when clearCredential: false and reverting to $0 self_signed when true
//   - org_purge deleting ludy_sign.org_seal_config rows
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, kernelQueries } from '@ludy/kernel';
import type { SignSealConfigView } from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  generateVaultKey,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { signCommands, signQueries, type SignSealConfigSystemRecord } from '@ludy/mod-sign';
import { AVAILABLE_MODULES } from '../src/config.ts';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { sealOrgSealCredential } from '../src/sign-seal-config.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();

  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }

  async get(key: string) {
    const found = this.blobs.get(key);
    if (!found) throw new Error(`missing blob: ${key}`);
    return found;
  }

  async delete(key: string) {
    this.blobs.delete(key);
  }
}

describe.skipIf(!ADMIN)('ludy_sign.org_seal_config DB integration (#11286)', () => {
  const dbName = `ludy_test_seal_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let testAdminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let tenantDb: Db;
  let workerDb: Db;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  beforeAll(async () => {
    adminPool = new pg.Pool({ connectionString: ADMIN });
    await adminPool.query(`CREATE DATABASE ${dbName}`);
    const baseUrl = new URL(ADMIN!);
    baseUrl.pathname = `/${dbName}`;
    testAdminUrl = baseUrl.toString();

    await migrate({ adminUrl: testAdminUrl, dir: MIGRATIONS });
    const passwords = {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    };
    await setRolePasswords(testAdminUrl, passwords);

    const login = (role: string, pw: string) => {
      const u = new URL(testAdminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };

    appPool = createPool({ connectionString: login('ludy_app', passwords.ludy_app), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', passwords.ludy_worker), max: 4 });
    tenantDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const store = new MemoryStore();
    const kernelCmds = [
      ...buildKernelCommands({ shippedModules: AVAILABLE_MODULES }),
      orgPurgeCommand({ store }),
    ];
    const kernelQrys = kernelQueries({
      inboundDomain: null,
      apps: {
        shipped: AVAILABLE_MODULES,
        deployment: AVAILABLE_MODULES,
        entitlements: async () => AVAILABLE_MODULES,
      },
    });

    runtime = new Runtime(tenantDb, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
    })
      .register({ commands: kernelCmds, queries: kernelQrys })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS })
      .register({ commands: kernelCmds, queries: kernelQrys })
      .register({ commands: signCommands, queries: signQueries });
  }, 120_000);

  afterAll(async () => {
    await tenantDb?.destroy();
    await workerDb?.destroy();
    if (adminPool) {
      await adminPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await adminPool.end();
    }
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: testAdminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function seedOrg(): Promise<{
    orgId: string;
    ownerId: string;
    adminId: string;
    memberId: string;
    viewerId: string;
  }> {
    const orgId = randomUUID();
    const tag = orgId.slice(0, 8);
    return admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      try {
        const ownerId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.user_account (issuer, subject, email)
             VALUES ('seal-test', $1, $2)
             RETURNING id`,
            [`owner-${tag}`, `owner-${tag}@example.com`],
          )
        ).rows[0]!.id;
        const adminId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.user_account (issuer, subject, email)
             VALUES ('seal-test', $1, $2)
             RETURNING id`,
            [`admin-${tag}`, `admin-${tag}@example.com`],
          )
        ).rows[0]!.id;
        const memberId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.user_account (issuer, subject, email)
             VALUES ('seal-test', $1, $2)
             RETURNING id`,
            [`member-${tag}`, `member-${tag}@example.com`],
          )
        ).rows[0]!.id;
        const viewerId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.user_account (issuer, subject, email)
             VALUES ('seal-test', $1, $2)
             RETURNING id`,
            [`viewer-${tag}`, `viewer-${tag}@example.com`],
          )
        ).rows[0]!.id;
        await c.query(
          `INSERT INTO ludy_kernel.tenant (org_id, slug, name, created_by)
           VALUES ($1::uuid, $2, 'Seal Org', $3::uuid)`,
          [orgId, `seal-${tag}`, ownerId],
        );
        await c.query(
          `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
           VALUES ($1::uuid, $2::uuid, 'owner'),
                  ($1::uuid, $3::uuid, 'admin'),
                  ($1::uuid, $4::uuid, 'member'),
                  ($1::uuid, $5::uuid, 'viewer')`,
          [orgId, ownerId, adminId, memberId, viewerId],
        );
        await c.query('COMMIT');
        return { orgId, ownerId, adminId, memberId, viewerId };
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
  }

  it('enforces MFA step-up, rejects expired certs, guards CSC URL rotation, masks member metadata, disables cleanly, and purges on org_purge', async () => {
    const { orgId, ownerId, memberId } = await seedOrg();
    const vault = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const ownerNoMfa: UserActor = {
      type: 'user',
      userId: ownerId,
      sessionId: randomUUID(),
      aal: 'aal1',
    };
    const ownerFreshMfa: UserActor = {
      type: 'user',
      userId: ownerId,
      sessionId: randomUUID(),
      aal: 'aal2',
      mfaAt: Math.floor(Date.now() / 1000),
    };
    const memberActor: UserActor = {
      type: 'user',
      userId: memberId,
      sessionId: randomUUID(),
      aal: 'aal1',
    };

    // Default state: $0 self-signed, disabled.
    const initial = await runtime.query<SignSealConfigView>('sign.seal_config.get', {}, { actor: ownerNoMfa, orgId });
    expect(initial.mode).toBe('self_signed');
    expect(initial.enabled).toBe(false);
    expect(initial.credentialConfigured).toBe(false);

    const sealed = sealOrgSealCredential(
      vault,
      orgId,
      'csc',
      { mode: 'csc', cscApiSecret: 'secret-token-1234' },
      '1234',
    );
    const futureExpiry = new Date(Date.now() + 20 * 86_400_000).toISOString();

    // Member cannot upsert.
    await expect(
      runtime.execute(
        'sign.seal_config.upsert',
        {
          mode: 'csc',
          enabled: true,
          label: 'Company AATL Seal',
          cscBaseUrl: 'https://cs-try.ssl.com',
          cscCredentialId: 'cred-1',
          credentialKeyId: sealed.keyId,
          credentialEnvelopeBase64: sealed.envelopeBase64,
          credentialHint: sealed.hint,
          certValidUntil: futureExpiry,
        },
        { actor: memberActor, orgId },
      ),
    ).rejects.toThrow();

    // Owner without fresh MFA is rejected with STEP_UP_REQUIRED.
    await expect(
      runtime.execute(
        'sign.seal_config.upsert',
        {
          mode: 'csc',
          enabled: true,
          label: 'Company AATL Seal',
          cscBaseUrl: 'https://cs-try.ssl.com',
          cscCredentialId: 'cred-1',
          credentialKeyId: sealed.keyId,
          credentialEnvelopeBase64: sealed.envelopeBase64,
          credentialHint: sealed.hint,
          certValidUntil: futureExpiry,
        },
        { actor: ownerNoMfa, orgId },
      ),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });

    // Expired certificate is rejected even with fresh MFA.
    await expect(
      runtime.execute(
        'sign.seal_config.upsert',
        {
          mode: 'csc',
          enabled: true,
          label: 'Expired Seal',
          cscBaseUrl: 'https://cs-try.ssl.com',
          cscCredentialId: 'cred-1',
          credentialKeyId: sealed.keyId,
          credentialEnvelopeBase64: sealed.envelopeBase64,
          credentialHint: sealed.hint,
          certValidUntil: '2020-01-01T00:00:00.000Z',
        },
        { actor: ownerFreshMfa, orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_SEAL_CERT_EXPIRED' });

    // Valid upsert with fresh MFA succeeds and never returns ciphertext.
    const saved = await runtime.execute<SignSealConfigView>(
      'sign.seal_config.upsert',
      {
        mode: 'csc',
        enabled: true,
        label: 'Company AATL Seal',
        cscBaseUrl: 'https://cs-try.ssl.com',
        cscCredentialId: 'cred-1',
        credentialKeyId: sealed.keyId,
        credentialEnvelopeBase64: sealed.envelopeBase64,
        credentialHint: sealed.hint,
        certSubject: 'CN=Company AATL Seal',
        certIssuer: 'CN=SSL.com AATL CA',
        certSerial: 'AABBCC1234',
        certValidUntil: futureExpiry,
      },
      { actor: ownerFreshMfa, orgId },
    );
    expect(saved.enabled).toBe(true);
    expect(saved.mode).toBe('csc');
    expect(saved.credentialConfigured).toBe(true);
    expect(saved.credentialHint).toBe('csc_****1234');
    expect(saved.expiryStatus).toBe('expiring_soon');
    expect(JSON.stringify(saved)).not.toContain('secret-token-1234');
    expect(JSON.stringify(saved)).not.toContain(sealed.envelopeBase64);

    // Non-admin member sees status & cert metadata but admin-only CSC URL & hint are masked.
    const memberView = await runtime.query<SignSealConfigView>('sign.seal_config.get', {}, { actor: memberActor, orgId });
    expect(memberView.enabled).toBe(true);
    expect(memberView.cscBaseUrl).toBeNull();
    expect(memberView.credentialHint).toBeNull();

    // Changing cscBaseUrl (including clearing to null) without supplying a new secret or clearing credential is rejected.
    await expect(
      runtime.execute(
        'sign.seal_config.upsert',
        {
          mode: 'csc',
          enabled: false,
          cscBaseUrl: null,
        },
        { actor: ownerFreshMfa, orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_SEAL_CSC_SECRET_REQUIRED_ON_URL_CHANGE' });

    await expect(
      runtime.execute(
        'sign.seal_config.upsert',
        {
          mode: 'csc',
          enabled: true,
          cscBaseUrl: 'https://other.example.test',
        },
        { actor: ownerFreshMfa, orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_SEAL_CSC_SECRET_REQUIRED_ON_URL_CHANGE' });

    // Disable without clearing preserves mode & stored credential while turning off BYO sealing.
    const paused = await runtime.execute<SignSealConfigView>(
      'sign.seal_config.disable',
      { clearCredential: false },
      { actor: ownerFreshMfa, orgId },
    );
    expect(paused.enabled).toBe(false);
    expect(paused.mode).toBe('csc');
    expect(paused.credentialConfigured).toBe(true);

    // Disable with clearCredential reverts to $0 self_signed default and wipes ciphertext.
    const disabled = await runtime.execute<SignSealConfigView>(
      'sign.seal_config.disable',
      { clearCredential: true },
      { actor: ownerFreshMfa, orgId },
    );
    expect(disabled.mode).toBe('self_signed');
    expect(disabled.enabled).toBe(false);
    expect(disabled.credentialConfigured).toBe(false);

    // org_purge deletes ludy_sign.org_seal_config.
    const dayMs = 24 * 60 * 60 * 1000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1::uuid", [orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, $2, 'user', $3::uuid, 'kernel.org.offboard', $4::uuid, 'ok', $5, '{}'::jsonb),
                ($1::uuid, $6, 'system', NULL, 'kernel.org.export.record', $7::uuid, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}'::jsonb)`,
        [
          orgId,
          new Date(Date.now() - 40 * dayMs),
          ownerId,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });
    const purgeResult = await workerRuntime.execute<{
      counts: { deleted: Record<string, number> };
    }>(
      'kernel.org.purge',
      { minDays: 30, reason: 'Owner offboarded sign seal config test org' },
      { actor: { type: 'system', component: 'operator' }, orgId },
    );
    expect(purgeResult.counts.deleted['ludy_sign.org_seal_config']).toBe(1);
    const leftRows = await admin(async (c) =>
      (await c.query('SELECT id FROM ludy_sign.org_seal_config WHERE org_id = $1::uuid', [orgId])).rows,
    );
    expect(leftRows).toEqual([]);
  });

  it('allows owner/admin on ludy_app to read sign.seal_config.admin_sealed_get while blocking non-admins, agents, system, ludy_app system_get, and cross-tenant callers (#11622)', async () => {
    const orgA = await seedOrg();
    const orgB = await seedOrg();
    const vault = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const ownerA: UserActor = {
      type: 'user',
      userId: orgA.ownerId,
      sessionId: randomUUID(),
      aal: 'aal2',
      mfaAt: Math.floor(Date.now() / 1000),
    };
    const adminA: UserActor = {
      type: 'user',
      userId: orgA.adminId,
      sessionId: randomUUID(),
      aal: 'aal1',
    };
    const memberA: UserActor = {
      type: 'user',
      userId: orgA.memberId,
      sessionId: randomUUID(),
      aal: 'aal1',
    };
    const viewerA: UserActor = {
      type: 'user',
      userId: orgA.viewerId,
      sessionId: randomUUID(),
      aal: 'aal1',
    };
    const ownerB: UserActor = {
      type: 'user',
      userId: orgB.ownerId,
      sessionId: randomUUID(),
      aal: 'aal1',
    };

    const sealed = sealOrgSealCredential(
      vault,
      orgA.orgId,
      'csc',
      { mode: 'csc', cscApiSecret: 'split-role-secret-9999' },
      '9999',
    );
    const futureExpiry = new Date(Date.now() + 30 * 86_400_000).toISOString();

    await runtime.execute<SignSealConfigView>(
      'sign.seal_config.upsert',
      {
        mode: 'csc',
        enabled: true,
        label: 'Split Role Seal',
        cscBaseUrl: 'https://cs-try.ssl.com',
        cscCredentialId: 'cred-split-1',
        credentialKeyId: sealed.keyId,
        credentialEnvelopeBase64: sealed.envelopeBase64,
        credentialHint: sealed.hint,
        certValidUntil: futureExpiry,
      },
      { actor: ownerA, orgId: orgA.orgId },
    );

    // 1. owner and admin succeed on ludy_app runtime and receive the sealed record.
    const ownerSealed = await runtime.query<SignSealConfigSystemRecord | null>(
      'sign.seal_config.admin_sealed_get',
      {},
      { actor: ownerA, orgId: orgA.orgId },
    );
    expect(ownerSealed).not.toBeNull();
    expect(ownerSealed?.mode).toBe('csc');
    expect(ownerSealed?.cscBaseUrl).toBe('https://cs-try.ssl.com');
    expect(ownerSealed?.credentialKeyId).toBe(sealed.keyId);
    expect(ownerSealed?.credentialEnvelopeBase64).toBe(sealed.envelopeBase64);

    const adminSealed = await runtime.query<SignSealConfigSystemRecord | null>(
      'sign.seal_config.admin_sealed_get',
      {},
      { actor: adminA, orgId: orgA.orgId },
    );
    expect(adminSealed?.credentialKeyId).toBe(sealed.keyId);
    expect(adminSealed?.credentialEnvelopeBase64).toBe(sealed.envelopeBase64);

    // 2. member, viewer, agent, and system actors are rejected with 403 FORBIDDEN on sign.seal_config.admin_sealed_get.
    await expect(
      runtime.query('sign.seal_config.admin_sealed_get', {}, { actor: memberA, orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      runtime.query('sign.seal_config.admin_sealed_get', {}, { actor: viewerA, orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const agentActor = { type: 'agent' as const, agentId: randomUUID(), runId: randomUUID() };
    await expect(
      runtime.query('sign.seal_config.admin_sealed_get', {}, { actor: agentActor, orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const systemActor = { type: 'system' as const, component: 'sign.seal_config.test' };
    await expect(
      runtime.query('sign.seal_config.admin_sealed_get', {}, { actor: systemActor, orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      workerRuntime.query('sign.seal_config.admin_sealed_get', {}, { actor: systemActor, orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 3. ludy_app calling sign.seal_config.system_get remains forbidden; ludy_worker system_get still works.
    await expect(
      runtime.query('sign.seal_config.system_get', {}, { actor: systemActor, orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      runtime.query('sign.seal_config.system_get', {}, { actor: ownerA, orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const workerSealed = await workerRuntime.query<SignSealConfigSystemRecord | null>(
      'sign.seal_config.system_get',
      {},
      { actor: systemActor, orgId: orgA.orgId },
    );
    expect(workerSealed?.credentialKeyId).toBe(sealed.keyId);
    expect(workerSealed?.credentialEnvelopeBase64).toBe(sealed.envelopeBase64);

    // 4. Cross-tenant isolation: org B owner cannot read org A's sealed config and sees null in org B.
    await expect(
      runtime.query('sign.seal_config.admin_sealed_get', {}, { actor: ownerB, orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'NOT_A_MEMBER', status: 403 });

    const orgBSealed = await runtime.query<SignSealConfigSystemRecord | null>(
      'sign.seal_config.admin_sealed_get',
      {},
      { actor: ownerB, orgId: orgB.orgId },
    );
    expect(orgBSealed).toBeNull();
  });
});
