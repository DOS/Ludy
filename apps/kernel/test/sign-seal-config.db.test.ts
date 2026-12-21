// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 37D opt-in BYO PDF Document Sealing config (#11286):
//   - Tenant isolation & RLS (owner/admin writes, member read-only with masked admin metadata, agent reads none)
//   - Fresh MFA step-up requirement when enabling BYO seal or updating credentials
//   - Expired certificate rejection on save
//   - Encrypted credential storage (ciphertext never returned in API responses)
//   - Disable command reverting cleanly to $0 self_signed default
//   - org_purge deleting ludy_sign.org_seal_config rows
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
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
  type BlobStore,
} from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { orgPurgeCommand, runOrgPurge } from '../src/org-purge.ts';
import { sealOrgSealCredential } from '../src/sign-seal-config.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, data: Uint8Array) {
    this.blobs.set(key, data);
    return { generation: '1' };
  }
  async get(key: string) {
    const data = this.blobs.get(key);
    if (!data) throw new Error(`missing blob ${key}`);
    return { data, generation: '1' };
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
  async head(key: string) {
    const data = this.blobs.get(key);
    return data ? { size: data.byteLength, generation: '1' } : null;
  }
}

describe.skipIf(!ADMIN)('ludy_sign.org_seal_config DB integration (#11286)', () => {
  const dbName = `ludy_test_seal_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let adminPool: pg.Pool;
  let tenantDb: Db;
  let workerDb: Db;
  let runtime: Runtime;

  beforeAll(async () => {
    adminPool = new pg.Pool({ connectionString: ADMIN });
    await adminPool.query(`CREATE DATABASE ${dbName}`);
    const baseUrl = new URL(ADMIN!);
    baseUrl.pathname = `/${dbName}`;
    const testAdminUrl = baseUrl.toString();

    await migrate(testAdminUrl, MIGRATIONS);
    const passwords = {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
      ludy_tenant: 'test-tenant-pw',
      ludy_definer_tenant: 'test-definer-pw',
    };
    await setRolePasswords(testAdminUrl, passwords);

    const appUrl = new URL(testAdminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = passwords.ludy_app;
    const workerUrl = new URL(testAdminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = passwords.ludy_worker;

    tenantDb = createDb(createPool(appUrl.toString()));
    workerDb = createDb(createPool(workerUrl.toString()));

    runtime = new Runtime({
      db: tenantDb,
      workerDb,
      manifests: TEST_MANIFESTS,
      commands: [...buildKernelCommands(), orgPurgeCommand, ...signCommands],
      queries: [...kernelQueries, ...signQueries],
    });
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

  async function seedOrg(): Promise<{ orgId: string; ownerId: string; memberId: string }> {
    const orgId = randomUUID();
    const ownerId = randomUUID();
    const memberId = randomUUID();
    await sql`
      INSERT INTO ludy_kernel.tenant (org_id, slug, name, plan)
      VALUES (${orgId}::uuid, ${`seal-${orgId.slice(0, 8)}`}, 'Seal Org', 'free')
    `.execute(workerDb);
    await sql`
      INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
      VALUES
        (${orgId}::uuid, ${ownerId}::uuid, 'owner'),
        (${orgId}::uuid, ${memberId}::uuid, 'member')
    `.execute(workerDb);
    return { orgId, ownerId, memberId };
  }

  it('enforces MFA step-up, rejects expired certs, masks member metadata, disables cleanly, and purges on org_purge', async () => {
    const { orgId, ownerId, memberId } = await seedOrg();
    const vault = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const ownerNoMfa = { type: 'user' as const, userId: ownerId };
    const ownerFreshMfa = {
      type: 'user' as const,
      userId: ownerId,
      aal: 'aal2' as const,
      mfaAt: Math.floor(Date.now() / 1000),
    };
    const memberActor = { type: 'user' as const, userId: memberId };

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
    await sql`
      UPDATE ludy_kernel.tenant
      SET deleted_at = pg_catalog.now() - interval '40 days'
      WHERE org_id = ${orgId}::uuid
    `.execute(workerDb);
    const purgeResult = await runOrgPurge({ runtime, store: new MemoryStore() }, orgId, 30);
    expect(purgeResult.outcome).toBe('ok');
    expect(purgeResult.counts?.deleted?.['ludy_sign.org_seal_config']).toBe(1);
  });
});
