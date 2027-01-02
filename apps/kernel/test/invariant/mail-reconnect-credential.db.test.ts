// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for ludy_mail.mailbox_credential_open_for_reconnect(uuid) (#13946, ADR-0071):
// 1. Only ludy_app has EXECUTE privilege; ludy_worker, ludy_tenant, ludy_definer_tenant,
//    ludy_definer_einvoice, ludy_auth_reader, and public are ALL denied.
// 2. Enforces ctx_org_id, human user context (ctx_verified()->>'kind' IS NULL), active tenant,
//    org_app_on('mail'), provider = 'imap_smtp', status NOT IN ('disconnected', 'disconnecting'),
//    and active private owner or org owner/admin (shared).
// Part of the invariant suite: imports only package code under test and ./fixtures/*, never helpers from outside test/invariant/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { MailMailboxView } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey } from '@ludy/kernel-runtime';
import { mailCredentialBinding } from '@ludy/mail';
import { mailCommands, mailQueries } from '@ludy/mod-mail';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Mail reconnect credential definer security invariants (#13946)', () => {
  const dbName = `ludy_inv_mail_reconn_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let ids: DbIdentifiers;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let api: Runtime;
  let worker: Runtime;

  const vaultKey = parseVaultKey(randomBytes(32).toString('base64'));
  const vault = new CredentialVault([vaultKey]);
  const system = { type: 'system' as const, component: 'mail-reconn-inv' };
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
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

  async function openAsUser(userId: string, targetOrgId: string, mailboxId: string) {
    const c = createDbClient(appUrl);
    await c.connect();
    try {
      await c.query('BEGIN');
      try {
        await c.query(`SELECT ${ids.schema('kernel')}.enter_user_context($1::uuid, $2::text)`, [
          targetOrgId,
          contextToken(userId, targetOrgId),
        ]);
        const res = await c.query<{ key_id: string; envelope: Buffer }>(
          `SELECT key_id, envelope FROM ${ids.schema('mail')}.mailbox_credential_open_for_reconnect($1::uuid)`,
          [mailboxId],
        );
        await c.query('COMMIT');
        return res.rows;
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    } finally {
      await c.end();
    }
  }

  async function addMember(
    orgId: string,
    ownerId: string,
    email: string,
    userId: string,
    role: 'admin' | 'member' | 'viewer',
  ) {
    const { acceptPath } = await api.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email, role },
      { actor: asMfa(ownerId), orgId },
    );
    await api.executeOrgless('kernel.member.invite.accept', { token: acceptPath.split('#')[1] }, { actor: asUser(userId) });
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
    const loginUrl = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appUrl = loginUrl(ids.role('app'), 'test-app-pw');
    workerUrl = loginUrl(ids.role('worker'), 'test-worker-pw');
    appPool = createDbPool({ connectionString: appUrl, max: 4 });
    workerPool = createDbPool({ connectionString: workerUrl, max: 4 });
    const defs = {
      commands: [...kernelCommands, ...mailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...mailQueries],
    };
    api = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(defs);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(defs);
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

  it('grants EXECUTE exclusively to ludy_app and enforces tenant, human, role, provider, status, and app-on gates', async () => {
    const fn = `${ids.schema('mail')}.mailbox_credential_open_for_reconnect(uuid)`;
    const checkRoles = [
      ids.role('app'),
      ids.role('worker'),
      ids.role('tenant'),
      ids.role('definer_tenant'),
      ids.role('definer_einvoice'),
      ids.role('auth_reader'),
      'public',
    ];
    const executors = await withAdmin(async (c) => {
      const { rows } = await c.query<{ role: string }>(
        `SELECT r AS role FROM unnest($1::text[]) AS r WHERE has_function_privilege(r, $2, 'EXECUTE') ORDER BY r`,
        [checkRoles, fn],
      );
      return rows.map((r) => r.role);
    });
    expect(executors).toEqual([ids.role('app')]);

    const appDb = createDb(appPool);
    const makeUser = async (label: string) => {
      const tag = `${label}-${randomUUID().slice(0, 8)}`;
      const email = `${tag}@mail-reconn-inv.test`;
      const id = await upsertIdentity(appDb, { issuer: 'inv', subject: tag, email, name: label });
      return { id, email };
    };
    const owner = await makeUser('owner');
    const admin = await makeUser('admin');
    const manager = await makeUser('manager');
    const viewer = await makeUser('viewer');
    const outsider = await makeUser('outsider');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Mail Reconnect Inv Org');
    const { orgId: otherOrgId } = await createOrg(api, asUser(outsider.id), 'Other Inv Org');
    await addMember(orgId, owner.id, admin.email, admin.id, 'admin');
    await addMember(orgId, owner.id, manager.email, manager.id, 'member');
    await addMember(orgId, owner.id, viewer.email, viewer.id, 'viewer');

    const privateId = randomUUID();
    const privateSealed = vault.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'owner-login', password: 'old-password-1' }),
      mailCredentialBinding(orgId, privateId, 'imap_smtp'),
    );
    await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      {
        mailboxId: privateId,
        provider: 'imap_smtp',
        emailAddress: 'owner-priv@mail-reconn-inv.test',
        displayName: 'Owner Private',
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 465,
        credential: { keyId: privateSealed.keyId, envelope: privateSealed.envelope.toString('base64'), tokenExpiresAt: null },
      },
      { actor: asUser(owner.id), orgId },
    );

    const sharedId = randomUUID();
    const sharedSealed = vault.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'shared-login', password: 'old-password-2' }),
      mailCredentialBinding(orgId, sharedId, 'imap_smtp'),
    );
    await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      {
        mailboxId: sharedId,
        provider: 'imap_smtp',
        emailAddress: 'shared@mail-reconn-inv.test',
        displayName: 'Shared Team',
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 587,
        credential: { keyId: sharedSealed.keyId, envelope: sharedSealed.envelope.toString('base64'), tokenExpiresAt: null },
      },
      { actor: asUser(owner.id), orgId },
    );
    await api.execute(
      'mail.mailbox.member_set',
      { mailboxId: sharedId, userId: manager.id, role: 'manager' },
      { actor: asUser(owner.id), orgId },
    );

    const gmailId = randomUUID();
    const gmailSealed = vault.seal(
      JSON.stringify({ kind: 'oauth', accessToken: 'tok', refreshToken: 'ref', scopes: ['openid'], expiresAt: null }),
      mailCredentialBinding(orgId, gmailId, 'gmail'),
    );
    await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      {
        mailboxId: gmailId,
        provider: 'gmail',
        emailAddress: 'gmail@mail-reconn-inv.test',
        displayName: 'Shared Gmail',
        credential: { keyId: gmailSealed.keyId, envelope: gmailSealed.envelope.toString('base64'), tokenExpiresAt: null },
      },
      { actor: asUser(owner.id), orgId },
    );

    await withAdmin(async (c) => {
      await c.query(`UPDATE ${ids.schema('mail')}.mailbox_account SET status = 'needs_reauth' WHERE id IN ($1, $2)`, [privateId, sharedId]);
    });

    // Private owner and shared org owner/admin succeed in needs_reauth (and via Runtime query on ludy_app).
    expect(await openAsUser(owner.id, orgId, privateId)).toHaveLength(1);
    expect(await openAsUser(owner.id, orgId, sharedId)).toHaveLength(1);
    expect(await openAsUser(admin.id, orgId, sharedId)).toHaveLength(1);
    expect(
      await api.query('mail.mailbox.reconnect_credential_context', { mailboxId: sharedId }, { actor: asUser(owner.id), orgId }),
    ).not.toBeNull();

    // Non-owner admin on private, shared manager (plain member), org viewer, cross-org caller, and non-IMAP provider are denied.
    await expect(openAsUser(admin.id, orgId, privateId)).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);
    await expect(openAsUser(manager.id, orgId, sharedId)).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);
    await expect(openAsUser(viewer.id, orgId, sharedId)).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);
    await expect(openAsUser(viewer.id, orgId, privateId)).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);
    await expect(openAsUser(outsider.id, otherOrgId, sharedId)).rejects.toThrow(/MAILBOX_NOT_FOUND/);
    await expect(openAsUser(owner.id, orgId, gmailId)).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);

    // Worker role in system context cannot execute the function directly or via the query.
    await expect(
      worker.query('mail.mailbox.reconnect_credential_context', { mailboxId: sharedId }, { actor: system, orgId }),
    ).rejects.toThrow(/FORBIDDEN|Chỉ thành viên/);
    const workerDirect = createDbClient(workerUrl);
    await workerDirect.connect();
    try {
      await workerDirect.query('BEGIN');
      await expect(
        workerDirect.query(`SELECT key_id, envelope FROM ${ids.schema('mail')}.mailbox_credential_open_for_reconnect($1::uuid)`, [sharedId]),
      ).rejects.toMatchObject({ code: '42501' });
      await workerDirect.query('ROLLBACK').catch(() => undefined);
    } finally {
      await workerDirect.end();
    }

    // Any non-null ctx_verified()->>'kind' token is refused even when actor = 'user' and user = active owner.
    const openWithSealedKind = async (kind: string | null) => {
      const c = createDbClient(adminUrl);
      await c.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT ${ids.schema('kernel')}.ctx_write($1::jsonb)`, [
          JSON.stringify({
            v: 1,
            org: orgId,
            actor: 'user',
            user: owner.id,
            role: 'owner',
            agent: null,
            run: null,
            position: null,
            module: 'kernel',
            max_risk: 'R0',
            tainted: false,
            le_scope: ['*'],
            flags: [],
            ...(kind === null ? {} : { kind }),
          }),
        ]);
        await c.query(`SET LOCAL ROLE ${ids.role('app')}`);
        const res = await c.query<{ key_id: string; envelope: Buffer }>(
          `SELECT key_id, envelope FROM ${ids.schema('mail')}.mailbox_credential_open_for_reconnect($1::uuid)`,
          [sharedId],
        );
        await c.query('ROLLBACK');
        return res.rows;
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        await c.end();
      }
    };
    expect(await openWithSealedKind(null)).toHaveLength(1);
    await expect(openWithSealedKind('member_briefing')).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);
    await expect(openWithSealedKind('member_vy')).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);
    await expect(openWithSealedKind('mcp_company')).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);
    await expect(openWithSealedKind('synthetic_token')).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);

    // Disconnecting and disconnected mailboxes are refused.
    await withAdmin(async (c) => {
      await c.query(`UPDATE ${ids.schema('mail')}.mailbox_account SET status = 'disconnecting' WHERE id = $1`, [sharedId]);
    });
    await expect(openAsUser(owner.id, orgId, sharedId)).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);
    await withAdmin(async (c) => {
      await c.query(`UPDATE ${ids.schema('mail')}.mailbox_account SET status = 'disconnected' WHERE id = $1`, [sharedId]);
    });
    await expect(openAsUser(owner.id, orgId, sharedId)).rejects.toThrow(/MAILBOX_NOT_FOUND/);

    // Turning Mail off blocks reconnect credential reads.
    await api.execute('kernel.org.set_app', { module: 'mail', enabled: false }, { actor: asUser(owner.id), orgId });
    await expect(openAsUser(owner.id, orgId, privateId)).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);
    await api.execute('kernel.org.set_app', { module: 'mail', enabled: true }, { actor: asUser(owner.id), orgId });
  });
});
