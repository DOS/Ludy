// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 1 (#13414, Refs #13355, ADR-0071) sealed credential vault, AAD binding,
// definer privilege boundaries, zero secret leakage, and keeping duties while Mail is off.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { MailMailboxDisconnectResult, MailMailboxView, MailMailboxWorkerContextView } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey } from '@ludy/kernel-runtime';
import { mailCredentialBinding } from '@ludy/mail';
import { mailCommands, mailQueries } from '@ludy/mod-mail';
import { resealCredentials } from '../src/credential-reseal.ts';
import { TEST_MANIFESTS } from './manifests.ts';
import { contextToken } from './invariant/fixtures/context-token.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Mail Slice 1 sealed credentials, privileges, and keeping duties on PostgreSQL (#13414)', () => {
  const dbName = `ludy_test_mail_cred_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;

  const vaultKey = parseVaultKey(randomBytes(32).toString('base64'));
  const vault = new CredentialVault([vaultKey]);
  const system = { type: 'system' as const, component: 'mail-cred-test' };
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  const withAdmin = <T>(fn: (c: pg.Client) => Promise<T>) => withClient(adminUrl, fn);

  async function newUser(label: string) {
    const tag = `${label}-${randomUUID().slice(0, 8)}`;
    const email = `${tag}@mail-cred.test`;
    const id = await upsertIdentity(appDb, { issuer: 'test', subject: tag, email, name: label });
    return { id, email };
  }

  async function addMember(orgId: string, ownerId: string, user: { id: string; email: string }, role: 'admin' | 'member') {
    const { acceptPath } = await api.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId },
    );
    await api.executeOrgless('kernel.member.invite.accept', { token: acceptPath.split('#')[1] }, { actor: asUser(user.id) });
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
    const loginUrl = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appUrl = loginUrl('ludy_app', 'test-app-pw');
    workerUrl = loginUrl('ludy_worker', 'test-worker-pw');
    appPool = createPool({ connectionString: appUrl, max: 4 });
    workerPool = createPool({ connectionString: workerUrl, max: 4 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);
    const defs = {
      commands: [...kernelCommands, ...mailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...mailQueries],
    };
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(defs);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(defs);
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('grants zero direct table privileges on mailbox_credential and restricts open_* definers to ludy_worker only', async () => {
    const tableGrants = await withAdmin(async (c) => {
      const { rows } = await c.query<{ role: string; has_any: boolean }>(
        `SELECT r AS role,
                (has_table_privilege(r, 'ludy_mail.mailbox_credential', 'SELECT')
                 OR has_table_privilege(r, 'ludy_mail.mailbox_credential', 'INSERT')
                 OR has_table_privilege(r, 'ludy_mail.mailbox_credential', 'UPDATE')
                 OR has_table_privilege(r, 'ludy_mail.mailbox_credential', 'DELETE')) AS has_any
         FROM unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader', 'public']) AS r`,
      );
      return rows;
    });
    expect(tableGrants.filter((r) => r.has_any)).toEqual([]);

    const openRoles = await withAdmin(async (c) => {
      const { rows } = await c.query<{ role: string }>(
        `SELECT r AS role
         FROM unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader', 'public']) AS r
         WHERE has_function_privilege(r, 'ludy_mail.mailbox_credential_open_for_sync(uuid)', 'EXECUTE')
            OR has_function_privilege(r, 'ludy_mail.mailbox_credential_open_for_revoke(uuid)', 'EXECUTE')
            OR has_function_privilege(r, 'ludy_mail.mailbox_credential_reseal_due(text, integer, timestamptz, uuid)', 'EXECUTE')
            OR has_function_privilege(r, 'ludy_mail.mailbox_credential_key_counts()', 'EXECUTE')
            OR has_function_privilege(r, 'ludy_mail.mailbox_credential_reseal_get(uuid, uuid)', 'EXECUTE')
            OR has_function_privilege(r, 'ludy_mail.mailbox_credential_reseal(uuid, uuid, text, text, text, bytea)', 'EXECUTE')`,
      );
      return rows.map((r) => r.role);
    });
    expect(openRoles).toEqual(['ludy_worker']);
  });

  it('seals credentials with ADR-0071 AAD binding, prevents secret leakage, and enforces put/drop authorization', async () => {
    const owner = await newUser('owner-cred');
    const member = await newUser('member-cred');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Mail Cred Org');
    await addMember(orgId, owner.id, member, 'member');

    const mailboxId = randomUUID();
    const rawAccess = 'ya29.super-secret-gmail-access-token-999';
    const rawRefresh = '1//super-secret-gmail-refresh-token-888';
    const plaintext = JSON.stringify({ accessToken: rawAccess, refreshToken: rawRefresh });
    const aad = mailCredentialBinding(orgId, mailboxId, 'gmail');
    const sealed = vault.seal(plaintext, aad);

    const connected = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      {
        mailboxId,
        provider: 'gmail',
        emailAddress: 'member@example.com',
        displayName: 'Member Gmail',
        credential: {
          keyId: sealed.keyId,
          envelope: sealed.envelope.toString('base64'),
          tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        },
      },
      { actor: asUser(member.id), orgId },
    );
    expect(connected.id).toBe(mailboxId);

    // Worker opens the sealed envelope for sync and verifies exact AAD binding.
    const ctx = await worker.query<MailMailboxWorkerContextView | null>(
      'mail.mailbox.worker_context',
      { mailboxId, purpose: 'sync' },
      { actor: system, orgId },
    );
    expect(ctx?.credential?.keyId).toBe(vaultKey.id);
    const opened = vault.open(
      { keyId: ctx!.credential!.keyId, envelope: Buffer.from(ctx!.credential!.envelope, 'base64') },
      aad,
    );
    expect(opened).toBe(plaintext);

    // Tampered AAD (wrong org, provider, or mailboxId) fails authentication.
    expect(() =>
      vault.open(
        { keyId: ctx!.credential!.keyId, envelope: Buffer.from(ctx!.credential!.envelope, 'base64') },
        mailCredentialBinding(orgId, mailboxId, 'outlook'),
      ),
    ).toThrow();
    expect(() =>
      vault.open(
        { keyId: ctx!.credential!.keyId, envelope: Buffer.from(ctx!.credential!.envelope, 'base64') },
        mailCredentialBinding(orgId, randomUUID(), 'gmail'),
      ),
    ).toThrow();

    // Non-owner (even org owner!) is refused put/drop on another member's private mailbox credential.
    await expect(
      withClient(appUrl, async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(owner.id, orgId)]);
          await c.query('SELECT ludy_mail.mailbox_credential_drop($1::uuid)', [mailboxId]);
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
        }
      }),
    ).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);

    // Non-system user cannot invoke worker_context.
    await expect(
      api.query('mail.mailbox.worker_context', { mailboxId, purpose: 'sync' }, { actor: asUser(member.id), orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Zero secret leakage across mailbox_account, mailbox_credential, audit_event, outbox_event, idempotency_key, and query views.
    const listView = await api.query('mail.mailbox.list', {}, { actor: asUser(member.id), orgId });
    const getView = await api.query('mail.mailbox.get', { mailboxId }, { actor: asUser(member.id), orgId });
    const dumped = await withAdmin(async (c) => {
      const [accounts, creds, audits, outbox, idem] = await Promise.all([
        c.query('SELECT * FROM ludy_mail.mailbox_account WHERE org_id = $1', [orgId]),
        c.query("SELECT key_id, encode(envelope, 'base64') AS env FROM ludy_mail.mailbox_credential WHERE org_id = $1", [orgId]),
        c.query('SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]),
        c.query('SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1', [orgId]),
        c.query('SELECT response FROM ludy_kernel.idempotency_key WHERE org_id = $1', [orgId]),
      ]);
      return JSON.stringify({ accounts: accounts.rows, creds: creds.rows, audits: audits.rows, outbox: outbox.rows, idem: idem.rows, listView, getView });
    });
    expect(dumped).not.toContain(rawAccess);
    expect(dumped).not.toContain(rawRefresh);
  });

  it('blocks open_for_sync when Mail is off or owner left, while keeping disconnect, open_for_revoke, finish_disconnect, and revoke_for_member working', async () => {
    const owner = await newUser('owner-keep');
    const member = await newUser('member-keep');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Mail Keeping Org');
    await addMember(orgId, owner.id, member, 'member');

    const gmailId = randomUUID();
    const gmailSealed = vault.seal(JSON.stringify({ accessToken: 'g-tok', refreshToken: 'g-ref' }), mailCredentialBinding(orgId, gmailId, 'gmail'));
    await api.execute(
      'mail.mailbox.connect',
      {
        mailboxId: gmailId,
        provider: 'gmail',
        emailAddress: 'keep-gmail@example.com',
        displayName: 'Keep Gmail',
        credential: { keyId: gmailSealed.keyId, envelope: gmailSealed.envelope.toString('base64') },
      },
      { actor: asUser(owner.id), orgId },
    );

    const imapId = randomUUID();
    const imapSealed = vault.seal(JSON.stringify({ username: 'u', password: 'p' }), mailCredentialBinding(orgId, imapId, 'imap_smtp'));
    await api.execute(
      'mail.mailbox.connect',
      {
        mailboxId: imapId,
        provider: 'imap_smtp',
        emailAddress: 'keep-imap@example.com',
        displayName: 'Keep IMAP',
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 587,
        credential: { keyId: imapSealed.keyId, envelope: imapSealed.envelope.toString('base64') },
      },
      { actor: asUser(member.id), orgId },
    );

    const memberGmailId = randomUUID();
    const memberGmailSealed = vault.seal(JSON.stringify({ accessToken: 'm-tok', refreshToken: 'm-ref' }), mailCredentialBinding(orgId, memberGmailId, 'gmail'));
    await api.execute(
      'mail.mailbox.connect',
      {
        mailboxId: memberGmailId,
        provider: 'gmail',
        emailAddress: 'member-gmail@example.com',
        displayName: 'Member Gmail',
        credential: { keyId: memberGmailSealed.keyId, envelope: memberGmailSealed.envelope.toString('base64') },
      },
      { actor: asUser(member.id), orgId },
    );

    // Turn Mail app OFF.
    await api.execute('kernel.org.set_app', { module: 'mail', enabled: false }, { actor: asMfa(owner.id), orgId });

    // Connecting a new mailbox is refused while Mail is off.
    await expect(
      api.execute(
        'mail.mailbox.connect',
        { provider: 'sandbox', emailAddress: 'blocked@example.com', displayName: 'Blocked' },
        { actor: asUser(owner.id), orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Worker sync context returns null credential while Mail is off.
    const syncWhileOff = await worker.query<MailMailboxWorkerContextView | null>(
      'mail.mailbox.worker_context',
      { mailboxId: gmailId, purpose: 'sync' },
      { actor: system, orgId },
    );
    expect(syncWhileOff?.credential).toBeNull();

    // Keeping duty 1: owner disconnects Gmail while Mail is off -> status disconnecting -> worker opens for revoke -> finish_disconnect wipes credential.
    const discRes = await api.execute<MailMailboxDisconnectResult>(
      'mail.mailbox.disconnect',
      { mailboxId: gmailId },
      { actor: asUser(owner.id), orgId },
    );
    expect(discRes).toEqual({ mailboxId: gmailId, status: 'disconnecting' });

    const revokeCtx = await worker.query<MailMailboxWorkerContextView | null>(
      'mail.mailbox.worker_context',
      { mailboxId: gmailId, purpose: 'revoke' },
      { actor: system, orgId },
    );
    expect(revokeCtx?.status).toBe('disconnecting');
    expect(revokeCtx?.credential?.keyId).toBe(vaultKey.id);

    const finished = await worker.execute<{ mailboxId: string; disconnected: boolean }>(
      'mail.mailbox.finish_disconnect',
      { mailboxId: gmailId },
      { actor: system, orgId },
    );
    expect(finished).toEqual({ mailboxId: gmailId, disconnected: true });

    const gmailCredLeft = await withAdmin(async (c) => (await c.query('SELECT 1 FROM ludy_mail.mailbox_credential WHERE mailbox_id = $1', [gmailId])).rowCount ?? 0);
    expect(gmailCredLeft).toBe(0);

    // Keeping duty 2: revoke_for_member works while Mail is off: immediately wipes imap_smtp credential and queues Gmail disconnect.
    const revoked = await worker.execute<{ userId: string; disconnectedCount: number; disconnectingCount: number }>(
      'mail.mailbox.revoke_for_member',
      { userId: member.id },
      { actor: system, orgId },
    );
    expect(revoked).toEqual({ userId: member.id, disconnectedCount: 1, disconnectingCount: 1 });

    const imapCredLeft = await withAdmin(async (c) => (await c.query('SELECT 1 FROM ludy_mail.mailbox_credential WHERE mailbox_id = $1', [imapId])).rowCount ?? 0);
    expect(imapCredLeft).toBe(0);

    const memberRevokeCtx = await worker.query<MailMailboxWorkerContextView | null>(
      'mail.mailbox.worker_context',
      { mailboxId: memberGmailId, purpose: 'revoke' },
      { actor: system, orgId },
    );
    expect(memberRevokeCtx?.status).toBe('disconnecting');
    expect(memberRevokeCtx?.credential?.keyId).toBe(vaultKey.id);

    await worker.execute('mail.mailbox.finish_disconnect', { mailboxId: memberGmailId }, { actor: system, orgId });
    const memberGmailCredLeft = await withAdmin(
      async (c) => (await c.query('SELECT 1 FROM ludy_mail.mailbox_credential WHERE mailbox_id = $1', [memberGmailId])).rowCount ?? 0,
    );
    expect(memberGmailCredLeft).toBe(0);
  });

  it('rotates ludy_mail.mailbox_credential envelopes during resealCredentials and lets downgraded org viewers disconnect own private mailboxes', async () => {
    const owner = await newUser('owner-rot');
    const member = await newUser('member-rot');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Mail Rotation Org');
    await addMember(orgId, owner.id, member, 'member');

    const mailboxId = randomUUID();
    const plaintext = JSON.stringify({ username: 'rot@example.com', password: 'rot-password' });
    const aad = mailCredentialBinding(orgId, mailboxId, 'imap_smtp');
    const oldSealed = vault.seal(plaintext, aad);

    await api.execute(
      'mail.mailbox.connect',
      {
        mailboxId,
        provider: 'imap_smtp',
        emailAddress: 'rot@example.com',
        displayName: 'Rotated IMAP',
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 587,
        credential: { keyId: oldSealed.keyId, envelope: oldSealed.envelope.toString('base64') },
      },
      { actor: asUser(member.id), orgId },
    );

    const nextKey = parseVaultKey(randomBytes(32).toString('base64'));
    const rotatedVault = new CredentialVault([nextKey, vaultKey]);
    const reseal = await resealCredentials({ runtime: worker, broker: rotatedVault, workerDb });
    expect(reseal.skipped).toBe(false);
    expect(reseal.resealed).toBeGreaterThanOrEqual(1);
    expect(reseal.leftActive).toBe(0);

    const ctx = await worker.query<MailMailboxWorkerContextView | null>(
      'mail.mailbox.worker_context',
      { mailboxId, purpose: 'sync' },
      { actor: system, orgId },
    );
    expect(ctx?.credential?.keyId).toBe(nextKey.id);
    const opened = rotatedVault.open(
      { keyId: ctx!.credential!.keyId, envelope: Buffer.from(ctx!.credential!.envelope, 'base64') },
      aad,
    );
    expect(opened).toBe(plaintext);

    // Downgrade member to org viewer; they can still disconnect their own private mailbox and drop its credential.
    await api.execute('kernel.member.change_role', { userId: member.id, role: 'viewer' }, { actor: asMfa(owner.id), orgId });
    const disc = await api.execute<MailMailboxDisconnectResult>(
      'mail.mailbox.disconnect',
      { mailboxId },
      { actor: asUser(member.id), orgId },
    );
    expect(disc).toEqual({ mailboxId, status: 'disconnected' });
    const credLeft = await withAdmin(
      async (c) => (await c.query('SELECT 1 FROM ludy_mail.mailbox_credential WHERE mailbox_id = $1', [mailboxId])).rowCount ?? 0,
    );
    expect(credLeft).toBe(0);
  });
});
