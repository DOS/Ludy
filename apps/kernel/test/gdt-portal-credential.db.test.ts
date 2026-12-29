// SPDX-License-Identifier: AGPL-3.0-only
// Database integration tests for opt-in GDT portal credential save/status/clear (Wave 36-2, #13684):
// verifies role gating (member/viewer 403), cross-org & cross-entity isolation, ludy_kernel.credential
// encryption storage, clear wiping ciphertext, and zero plaintext in audit_event.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { CredentialVault, DomainError, Runtime, generateVaultKey, parseVaultKey } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createPortalSync } from '../src/portal-sync.ts';
import { GDT_PORTAL_CREDENTIAL_PROVIDER, openGdtPortalPassword } from '../src/credentials.ts';
import type { TaxPortalClient } from '../src/tax-portal.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('opt-in GDT portal credential vault in Postgres (Wave 36-2, #13684)', () => {
  const dbName = `ludy_test_gdt_cred_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let vault: CredentialVault;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function seedOrg() {
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@gdt.test`, name: null });
    const member = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `member-${randomUUID().slice(0, 8)}@gdt.test`, name: null });
    const viewer = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `viewer-${randomUUID().slice(0, 8)}@gdt.test`, name: null });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
        [orgId, member, viewer],
      );
    });
    const entities = await rt.query<Array<{ id: string }>>('finance.legal_entities.list', {}, { actor: asUser(owner), orgId });
    const entityId = entities[0]!.id;
    return { orgId, owner, member, viewer, entityId };
  }

  beforeAll(async () => {
    const url = new URL(ADMIN!);
    url.pathname = '/postgres';
    const root = new pg.Client({ connectionString: url.toString() });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    const pw = `test_${randomUUID().replaceAll('-', '')}`;
    await setRolePasswords(adminUrl, { ludy_app: pw, ludy_worker: pw });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = pw;
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    vault = new CredentialVault([parseVaultKey(generateVaultKey())]);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const url = new URL(ADMIN);
    url.pathname = '/postgres';
    const root = new pg.Client({ connectionString: url.toString() });
    await root.connect();
    await root.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('stores ciphertext only, denies member/viewer, isolates orgs/entities, avoids audit leakage, and clears cleanly', async () => {
    const a = await seedOrg();
    const b = await seedOrg();
    const secret = 'Gdt#DbTest2026!';
    const sync = createPortalSync({ runtime: rt, store: {} as never, broker: vault, client: {} as TaxPortalClient });

    // Member and viewer are forbidden from reading status, saving, or clearing
    for (const actorId of [a.member, a.viewer]) {
      await expect(sync.credentialStatus(a.orgId, asUser(actorId), { legalEntityId: a.entityId })).rejects.toMatchObject({ status: 403 });
      await expect(sync.saveCredential(a.orgId, asUser(actorId), { legalEntityId: a.entityId, password: secret, consent: true })).rejects.toMatchObject({ status: 403 });
      await expect(sync.clearCredential(a.orgId, asUser(actorId), { legalEntityId: a.entityId })).rejects.toMatchObject({ status: 403 });
    }

    // Save as owner
    const saved = await sync.saveCredential(a.orgId, asUser(a.owner), { legalEntityId: a.entityId, password: secret, consent: true });
    expect(saved.configured).toBe(true);
    expect(saved.legalEntityId).toBe(a.entityId);
    expect(saved.captchaAlwaysRequired).toBe(true);
    expect(JSON.stringify(saved)).not.toContain(secret);

    // Cross-org and cross-entity isolation
    const bStatus = await sync.credentialStatus(b.orgId, asUser(b.owner), { legalEntityId: b.entityId });
    expect(bStatus.configured).toBe(false);
    await expect(sync.credentialStatus(b.orgId, asUser(b.owner), { legalEntityId: a.entityId })).rejects.toBeInstanceOf(DomainError);

    // Verify encrypted row in ludy_kernel.credential and zero plaintext in audit_event
    const credRows = await admin((c) =>
      c.query<{ key_id: string; envelope: Buffer }>(
        `SELECT k.key_id, k.envelope FROM ludy_kernel.credential k JOIN ludy_kernel.channel_connection ch ON ch.org_id = k.org_id AND ch.id = k.connection_id WHERE ch.org_id = $1 AND ch.provider = $2 AND ch.external_account_id = $3 AND ch.status <> 'revoked'`,
        [a.orgId, GDT_PORTAL_CREDENTIAL_PROVIDER, a.entityId],
      ),
    );
    expect(credRows.rows).toHaveLength(1);
    const stored = credRows.rows[0]!;
    expect(stored.envelope.toString('utf8')).not.toContain(secret);
    expect(openGdtPortalPassword(vault, { keyId: stored.key_id, envelope: stored.envelope }, a.orgId, a.entityId)).toBe(secret);

    const auditRows = await admin((c) =>
      c.query<{ text: string }>(`SELECT detail::text AS text FROM ludy_kernel.audit_event WHERE org_id = $1`, [a.orgId]),
    );
    expect(auditRows.rows.some((r) => r.text.includes(secret))).toBe(false);

    // Clear removes ciphertext row
    const cleared = await sync.clearCredential(a.orgId, asUser(a.owner), { legalEntityId: a.entityId });
    expect(cleared.configured).toBe(false);
    expect(cleared.cleared).toBe(true);
    const afterRows = await admin((c) =>
      c.query(
        `SELECT 1 FROM ludy_kernel.credential k JOIN ludy_kernel.channel_connection ch ON ch.org_id = k.org_id AND ch.id = k.connection_id WHERE ch.org_id = $1 AND ch.provider = $2`,
        [a.orgId, GDT_PORTAL_CREDENTIAL_PROVIDER],
      ),
    );
    expect(afterRows.rows).toHaveLength(0);
  });
});
