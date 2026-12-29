// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Ludy Mail Phase 2 Slice 5b (#13551, Refs #13355, ADR-0071):
// 1. ludy_mail.hosted_dkim_key has zero direct grants to runtime roles or public; worker sweep
//    and reseal definers are executable exclusively by ludy_worker.
// 2. ludy_mail.hosted_domain enforces tenant isolation, owner/admin-only writes, system-only
//    verification status transitions (b_hosted_domain_guard), and mcp_sealed_closed /
//    member_vy_sealed_closed policies.
// 3. CredentialVault AAD binding (mailHostedDkimBinding) rejects cross-org and wrong-domain opens.
// 4. mail.hosted_mailbox.transfer requires R3 fresh 5-minute MFA (STEP_UP_REQUIRED) and refuses
//    private personal mailboxes (HOSTED_MAILBOX_REQUIRED); non-admin/agent actors are refused.
// Part of the invariant suite: imports only workspace packages and ./fixtures/*, never helpers from outside test/invariant/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { mailHostedDkimBinding } from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, parseVaultKey } from '@ludy/kernel-runtime';
import { generateHostedDkimMaterial, mailCommands, mailQueries } from '@ludy/mod-mail';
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
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'mail.hosted_domain.invariant' };

suite('Ludy Mail Phase 2 Slice 5b hosted domain & mailbox security invariants (#13551)', () => {
  const dbName = `ludy_inv_mail_hosted_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let ids: DbIdentifiers;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let api: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string, ageSeconds = 0) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000) - ageSeconds,
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient(adminUrl);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function asTenantUser<T>(orgId: string, userId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient(appUrl);
    await c.connect();
    try {
      await c.query('BEGIN');
      try {
        await c.query(`SELECT ${ids.schema('kernel')}.enter_user_context($1::uuid, $2::text)`, [
          orgId,
          contextToken(userId, orgId),
        ]);
        return await fn(c);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
      }
    } finally {
      await c.end();
    }
  }

  async function addMember(orgId: string, ownerId: string, email: string, userId: string, role: 'admin' | 'member' | 'viewer') {
    const { acceptPath } = await api.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email, role },
      { actor: asMfa(ownerId), orgId },
    );
    await api.executeOrgless(
      'kernel.member.invite.accept',
      { token: acceptPath.split('#')[1] },
      { actor: asUser(userId) },
    );
  }

  beforeAll(async () => {
    const root = createDbClient(ADMIN as string);
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, ids);

    const uApp = new URL(adminUrl);
    uApp.username = ids.role('app');
    uApp.password = 'test-app-pw';
    appUrl = uApp.toString();
    appPool = createDbPool({ connectionString: appUrl, max: 4 });

    const uWorker = new URL(adminUrl);
    uWorker.username = ids.role('worker');
    uWorker.password = 'test-worker-pw';
    workerUrl = uWorker.toString();
    workerPool = createDbPool({ connectionString: workerUrl, max: 4 });

    const reg = {
      commands: [...kernelCommands, ...mailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...mailQueries],
    };
    api = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(reg);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(reg);
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = createDbClient(ADMIN);
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('locks ludy_mail.hosted_dkim_key to zero direct grants and worker-only sweep/reseal definers', async () => {
    const direct = await withAdmin(async (c) => {
      const { rows } = await c.query<{ role: string }>(
        `SELECT r AS role
         FROM unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader', 'public']) AS r
         WHERE has_table_privilege(r, 'ludy_mail.hosted_dkim_key', 'SELECT')
            OR has_table_privilege(r, 'ludy_mail.hosted_dkim_key', 'INSERT')
            OR has_table_privilege(r, 'ludy_mail.hosted_dkim_key', 'UPDATE')
            OR has_table_privilege(r, 'ludy_mail.hosted_dkim_key', 'DELETE')`,
      );
      return rows.map((r) => r.role);
    });
    expect(direct).toEqual([]);

    const executors = await withAdmin(async (c) => {
      const { rows } = await c.query<{ role: string }>(
        `SELECT r AS role
         FROM unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader', 'public']) AS r
         WHERE has_function_privilege(r, 'ludy_mail.hosted_domain_checks_claim(integer)', 'EXECUTE')
            OR has_function_privilege(r, 'ludy_mail.hosted_domain_checks_defer_off(integer)', 'EXECUTE')
            OR has_function_privilege(r, 'ludy_mail.hosted_dkim_key_reseal_due(text, integer, timestamptz, uuid)', 'EXECUTE')
            OR has_function_privilege(r, 'ludy_mail.hosted_dkim_key_key_counts()', 'EXECUTE')
            OR has_function_privilege(r, 'ludy_mail.hosted_dkim_key_reseal_get(uuid, uuid)', 'EXECUTE')
            OR has_function_privilege(r, 'ludy_mail.hosted_dkim_key_reseal(uuid, uuid, text, text, text, bytea)', 'EXECUTE')
            OR has_function_privilege(r, 'ludy_mail.hosted_mailboxes_for_revoke(uuid, uuid, uuid[], uuid)', 'EXECUTE')
            OR has_function_privilege(r, 'ludy_mail.hosted_domain_external_aliases(uuid, uuid, uuid, text, uuid)', 'EXECUTE')`,
      );
      return rows.map((r) => r.role);
    });
    expect(executors).toEqual(['ludy_worker']);
  });

  it('enforces tenant isolation, owner/admin-only writes, system-only status guard, and AAD binding', async () => {
    const appDb = createDb(appPool);
    const ownerA = await upsertIdentity(appDb, {
      issuer: 'inv-hosted',
      subject: 'owner-a',
      email: 'owner-a@hosted-inv.test',
      name: 'Owner A',
    });
    const memberA = await upsertIdentity(appDb, {
      issuer: 'inv-hosted',
      subject: 'member-a',
      email: 'member-a@hosted-inv.test',
      name: 'Member A',
    });
    const ownerB = await upsertIdentity(appDb, {
      issuer: 'inv-hosted',
      subject: 'owner-b',
      email: 'owner-b@hosted-inv.test',
      name: 'Owner B',
    });
    const { orgId: orgA } = await createOrg(api, asUser(ownerA), 'Hosted Inv Org A');
    const { orgId: orgB } = await createOrg(api, asUser(ownerB), 'Hosted Inv Org B');
    await addMember(orgA, ownerA, 'member-a@hosted-inv.test', memberA, 'member');

    const hostedDomainId = randomUUID();
    const material = await generateHostedDkimMaterial();
    const binding = mailHostedDkimBinding(orgA, hostedDomainId);
    const sealed = vault.seal(material.privateKeyPem, binding);

    // Cross-org or wrong-domain AAD open must fail cleanly.
    expect(() => vault.open(sealed, mailHostedDkimBinding(orgB, hostedDomainId))).toThrow();
    expect(() => vault.open(sealed, mailHostedDkimBinding(orgA, randomUUID()))).toThrow();
    expect(vault.open(sealed, binding)).toBe(material.privateKeyPem);

    // Non-admin member cannot register a hosted domain.
    await expect(
      api.execute(
        'mail.hosted_domain.register',
        {
          hostedDomainId,
          domain: 'acme-inv.vn',
          provisioningProvider: 'sandbox',
          dkimSelector: material.dkimSelector,
          dkimPublicKey: material.dkimPublicKey,
          credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
        },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Owner registers domain -> starts pending & unchecked.
    const registered = await api.execute<{ id: string; status: string }>(
      'mail.hosted_domain.register',
      {
        hostedDomainId,
        domain: 'acme-inv.vn',
        provisioningProvider: 'sandbox',
        dkimSelector: material.dkimSelector,
        dkimPublicKey: material.dkimPublicKey,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(registered.id).toBe(hostedDomainId);
    expect(registered.status).toBe('pending');

    // Org B cannot see Org A's hosted domain via RLS.
    const seenByB = await asTenantUser(orgB, ownerB, async (c) => {
      const { rows } = await c.query<{ id: string }>('SELECT id FROM ludy_mail.hosted_domain');
      return rows.map((r) => r.id);
    });
    expect(seenByB).toEqual([]);

    // Plain member in Org A cannot SELECT ludy_mail.hosted_domain (hosted_domain_admin_select).
    const seenByMemberA = await asTenantUser(orgA, memberA, async (c) => {
      const { rows } = await c.query<{ id: string }>('SELECT id FROM ludy_mail.hosted_domain');
      return rows.map((r) => r.id);
    });
    expect(seenByMemberA).toEqual([]);

    // Non-system user cannot force status = 'verified' via direct SQL (b_hosted_domain_guard).
    await expect(
      asTenantUser(orgA, ownerA, (c) =>
        c.query(
          `UPDATE ludy_mail.hosted_domain SET status = 'verified', verified_at = now() WHERE id = $1`,
          [hostedDomainId],
        ),
      ),
    ).rejects.toThrow(/HOSTED_DOMAIN_CHECK_SYSTEM_ONLY/);

    // Plain member cannot delete hosted_domain or drop DKIM key.
    await asTenantUser(orgA, memberA, async (c) => {
      const res = await c.query('DELETE FROM ludy_mail.hosted_domain WHERE id = $1', [hostedDomainId]);
      expect(res.rowCount).toBe(0);
    });
    await expect(
      asTenantUser(orgA, memberA, (c) =>
        c.query('SELECT ludy_mail.hosted_dkim_key_drop($1::uuid)', [hostedDomainId]),
      ),
    ).rejects.toThrow(/HOSTED_DKIM_KEY_FORBIDDEN/);

    // User context cannot call hosted_domain_held_elsewhere (system-only).
    await expect(
      asTenantUser(orgA, ownerA, (c) =>
        c.query('SELECT ludy_mail.hosted_domain_held_elsewhere($1)', ['acme-inv.vn']),
      ),
    ).rejects.toThrow(/NO_CONTEXT/);
  });

  it('enforces R3 fresh-MFA step-up on hosted mailbox transfer and refuses personal private mailboxes', async () => {
    const appDb = createDb(appPool);
    const ownerId = await upsertIdentity(appDb, {
      issuer: 'inv-transfer',
      subject: 'owner',
      email: 'owner@transfer-inv.test',
      name: 'Transfer Owner',
    });
    const { orgId } = await createOrg(api, asUser(ownerId), 'Transfer Inv Org');

    const hostedDomainId = randomUUID();
    const material = await generateHostedDkimMaterial();
    const sealed = vault.seal(material.privateKeyPem, mailHostedDkimBinding(orgId, hostedDomainId));

    await api.execute(
      'mail.hosted_domain.register',
      {
        hostedDomainId,
        domain: 'transfer-inv.vn',
        provisioningProvider: 'sandbox',
        dkimSelector: material.dkimSelector,
        dkimPublicKey: material.dkimPublicKey,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(ownerId), orgId },
    );

    // System DNS worker verifies the domain.
    const verified = await worker.execute<{ status: string }>(
      'mail.hosted_domain.record_check',
      {
        id: hostedDomainId,
        mxVerified: true,
        spfVerified: true,
        dkimVerified: true,
        dmarcVerified: true,
        dmarcPolicy: 'quarantine',
        mxDiagnostic: 'OK',
        spfDiagnostic: 'OK',
        dkimDiagnostic: 'OK',
        dmarcDiagnostic: 'OK',
        unavailable: false,
      },
      { actor: SYSTEM, orgId },
    );
    expect(verified.status).toBe('verified');

    const sourceBox = await api.execute<{ id: string }>(
      'mail.hosted_mailbox.create',
      { hostedDomainId, localPart: 'departing', displayName: 'Departing Staff', memberRole: 'manager' },
      { actor: asUser(ownerId), orgId },
    );
    const targetBox = await api.execute<{ id: string }>(
      'mail.hosted_mailbox.create',
      { hostedDomainId, localPart: 'manager', displayName: 'Team Manager', memberRole: 'manager' },
      { actor: asUser(ownerId), orgId },
    );
    const privateBox = await api.execute<{ id: string }>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'personal@example.com', displayName: 'Personal Mail' },
      { actor: asUser(ownerId), orgId },
    );

    // Transfer without fresh MFA (aal1 or stale mfaAt > 5 minutes) must fail with STEP_UP_REQUIRED.
    await expect(
      api.execute(
        'mail.hosted_mailbox.transfer',
        { sourceMailboxId: sourceBox.id, targetMailboxId: targetBox.id },
        { actor: asUser(ownerId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });

    await expect(
      api.execute(
        'mail.hosted_mailbox.transfer',
        { sourceMailboxId: sourceBox.id, targetMailboxId: targetBox.id },
        { actor: asMfa(ownerId, 600), orgId },
      ),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });

    // Even with fresh MFA, transferring a private personal mailbox must be refused.
    await expect(
      api.execute(
        'mail.hosted_mailbox.transfer',
        { sourceMailboxId: privateBox.id, targetMailboxId: targetBox.id },
        { actor: asMfa(ownerId, 0), orgId },
      ),
    ).rejects.toBeInstanceOf(DomainError);

    // With fresh MFA, company mailbox transfer succeeds, suspends source, and adds source as alias on target.
    const transferred = await api.execute<{
      sourceSuspended: boolean;
      aliasAdded: boolean;
      archiveFolderName: string;
    }>(
      'mail.hosted_mailbox.transfer',
      {
        sourceMailboxId: sourceBox.id,
        targetMailboxId: targetBox.id,
        mode: 'alias_and_suspend',
        suspendSource: true,
        addSourceAsAlias: true,
      },
      { actor: asMfa(ownerId, 0), orgId },
    );
    expect(transferred.sourceSuspended).toBe(true);
    expect(transferred.aliasAdded).toBe(true);
    expect(transferred.archiveFolderName).toBe('Archive/departing');

    // Non-member org admin can INSERT a folder on a shared hosted mailbox (archive_copy #13566)
    // but is still strictly refused from inserting a folder into another user's private mailbox.
    const adminId = await upsertIdentity(appDb, {
      issuer: 'inv-transfer',
      subject: 'admin-non-member',
      email: 'admin-nm@transfer-inv.test',
      name: 'Admin Non-Member',
    });
    const memberId = await upsertIdentity(appDb, {
      issuer: 'inv-transfer',
      subject: 'plain-member',
      email: 'plain-member@transfer-inv.test',
      name: 'Plain Member',
    });
    const viewerId = await upsertIdentity(appDb, {
      issuer: 'inv-transfer',
      subject: 'org-viewer',
      email: 'viewer@transfer-inv.test',
      name: 'Org Viewer',
    });
    await addMember(orgId, ownerId, 'admin-nm@transfer-inv.test', adminId, 'admin');
    await addMember(orgId, ownerId, 'plain-member@transfer-inv.test', memberId, 'member');
    await addMember(orgId, ownerId, 'viewer@transfer-inv.test', viewerId, 'viewer');

    await asTenantUser(orgId, adminId, async (c) => {
      await c.query(
        `INSERT INTO ludy_mail.folder (org_id, mailbox_id, kind, name, provider_folder_id, sort_order)
         VALUES ($1, $2, 'archive', 'Archive/admin-test', 'Archive/admin-test', 45)`,
        [orgId, targetBox.id],
      );
    });
    await expect(
      asTenantUser(orgId, adminId, (c) =>
        c.query(
          `INSERT INTO ludy_mail.folder (org_id, mailbox_id, kind, name, provider_folder_id, sort_order)
           VALUES ($1, $2, 'custom', 'Sneaky', 'sneaky-folder', 99)`,
          [orgId, privateBox.id],
        ),
      ),
    ).rejects.toThrow();
    await expect(
      asTenantUser(orgId, memberId, (c) =>
        c.query(
          `INSERT INTO ludy_mail.folder (org_id, mailbox_id, kind, name, provider_folder_id, sort_order)
           VALUES ($1, $2, 'archive', 'Archive/member-bad', 'Archive/member-bad', 45)`,
          [orgId, targetBox.id],
        ),
      ),
    ).rejects.toThrow();
    await expect(
      asTenantUser(orgId, viewerId, (c) =>
        c.query(
          `INSERT INTO ludy_mail.folder (org_id, mailbox_id, kind, name, provider_folder_id, sort_order)
           VALUES ($1, $2, 'archive', 'Archive/viewer-bad', 'Archive/viewer-bad', 45)`,
          [orgId, targetBox.id],
        ),
      ),
    ).rejects.toThrow();
  });
});
