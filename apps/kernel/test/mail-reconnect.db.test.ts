// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail reconnect guards (#13946, Refs #13945, ADR-0071):
// 1. OAuth reconnect carries expected mailboxId in attempt metadata, emits login_hint, and refuses a mismatched account without revoking it.
// 2. IMAP/SMTP reconnect preserves the sealed username via ludy_mail.mailbox_credential_open_for_reconnect when omitted.
// 3. IMAP/SMTP connect/reconnect verifies IMAP and SMTP logins before sealing or overwriting credentials.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { MailMailboxView } from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  EgressError,
  Runtime,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import {
  LudyMailSandboxConnector,
  mailCredentialBinding,
  zWebmailImapSmtpSecret,
  zWebmailOAuthSecret,
  type LudyMailGmailConnector,
  type LudyMailImapSmtpConnector,
  type LudyMailOutlookConnector,
  type WebmailImapSmtpConfig,
  type WebmailImapSmtpSecret,
  type WebmailOAuthAuthorizeArgs,
  type WebmailOAuthExchangeResult,
} from '@ludy/mail';
import { mailCommands, mailQueries } from '@ludy/mod-mail';
import {
  findChannelOAuthAttemptMeta,
  saveChannelOAuthAttemptMeta,
} from '../src/auth-oauth-attempt.ts';
import { createRpcHandler } from '../src/rpc.ts';
import { contextToken } from './invariant/fixtures/context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Mail reconnect guards on PostgreSQL (#13946)', () => {
  const dbName = `ludy_test_mail_reconnect_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const system = { type: 'system' as const, component: 'mail-reconnect-test' };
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
    const email = `${tag}@mail-reconnect.test`;
    const id = await upsertIdentity(appDb, { issuer: 'test', subject: tag, email, name: label });
    return { id, email };
  }

  async function addMember(
    orgId: string,
    ownerId: string,
    user: { id: string; email: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const { acceptPath } = await api.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId },
    );
    await api.executeOrgless(
      'kernel.member.invite.accept',
      { token: acceptPath.split('#')[1] },
      { actor: asUser(user.id) },
    );
  }

  async function callRpc(
    handler: ReturnType<typeof createRpcHandler>,
    path: string,
    input: unknown,
    ctx: { userId: string; email: string; orgSlug: string },
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await handler.handle(
      new Request(`https://app.ludy.test/api/rpc/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: input }),
      }),
      {
        prefix: '/api/rpc',
        context: {
          user: {
            userId: ctx.userId,
            email: ctx.email,
            name: null,
            aal: 'aal1',
            sessionId: randomUUID(),
            mfaAt: null,
          },
          orgSlug: ctx.orgSlug,
          requestOrigin: 'https://app.ludy.test',
        },
      },
    );
    expect(res.matched).toBe(true);
    const status = res.response?.status ?? 0;
    const body = (await res.response?.json().catch(() => ({}))) as Record<string, unknown>;
    return { status, body };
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

  it('locks ludy_mail.mailbox_credential_open_for_reconnect(uuid) to ludy_tenant human gates', async () => {
    const unauthorizedRoles = await withAdmin(async (c) => {
      const { rows } = await c.query<{ role: string }>(
        `SELECT r AS role
         FROM unnest(ARRAY['ludy_auth_reader', 'public']) AS r
         WHERE has_function_privilege(r, 'ludy_mail.mailbox_credential_open_for_reconnect(uuid)', 'EXECUTE')
         ORDER BY r`,
      );
      return rows.map((r) => r.role);
    });
    expect(unauthorizedRoles).toEqual([]);
    const tenantRoles = await withAdmin(async (c) => {
      const { rows } = await c.query<{ role: string }>(
        `SELECT r AS role
         FROM unnest(ARRAY['ludy_app', 'ludy_tenant']) AS r
         WHERE has_function_privilege(r, 'ludy_mail.mailbox_credential_open_for_reconnect(uuid)', 'EXECUTE')
         ORDER BY r`,
      );
      return rows.map((r) => r.role);
    });
    expect(tenantRoles).toEqual(['ludy_app', 'ludy_tenant']);

    const owner = await newUser('owner');
    const admin = await newUser('admin');
    const manager = await newUser('manager');
    const viewer = await newUser('viewer');
    const outsider = await newUser('outsider');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Mail Reconnect Gates Org');
    const { orgId: otherOrgId } = await createOrg(api, asUser(outsider.id), 'Other Org');
    await addMember(orgId, owner.id, admin, 'admin');
    await addMember(orgId, owner.id, manager, 'member');
    await addMember(orgId, owner.id, viewer, 'viewer');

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
        emailAddress: 'owner-priv@mail-reconnect.test',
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
        emailAddress: 'shared@mail-reconnect.test',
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
        emailAddress: 'gmail@mail-reconnect.test',
        displayName: 'Shared Gmail',
        credential: { keyId: gmailSealed.keyId, envelope: gmailSealed.envelope.toString('base64'), tokenExpiresAt: null },
      },
      { actor: asUser(owner.id), orgId },
    );

    // Move IMAP mailboxes into needs_reauth to verify reconnect works in that state.
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_mail.mailbox_account SET status = 'needs_reauth' WHERE id IN ($1, $2)`, [privateId, sharedId]);
    });

    const openAs = (userId: string, targetOrgId: string, mailboxId: string) =>
      withClient(appUrl, async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
            targetOrgId,
            contextToken(userId, targetOrgId),
          ]);
          const res = await c.query<{ key_id: string; envelope: Buffer }>(
            'SELECT key_id, envelope FROM ludy_mail.mailbox_credential_open_for_reconnect($1::uuid)',
            [mailboxId],
          );
          await c.query('COMMIT');
          return res.rows;
        } catch (err) {
          await c.query('ROLLBACK');
          throw err;
        }
      });

    // Private owner in needs_reauth succeeds.
    expect(await openAs(owner.id, orgId, privateId)).toHaveLength(1);
    // Shared org owner and admin in needs_reauth succeed.
    expect(await openAs(owner.id, orgId, sharedId)).toHaveLength(1);
    expect(await openAs(admin.id, orgId, sharedId)).toHaveLength(1);
    // Admin cannot open someone else's private mailbox.
    await expect(openAs(admin.id, orgId, privateId)).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);
    // Shared manager (plain member) cannot open shared credentials.
    await expect(openAs(manager.id, orgId, sharedId)).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);
    // Org viewer cannot open either mailbox.
    await expect(openAs(viewer.id, orgId, sharedId)).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);
    await expect(openAs(viewer.id, orgId, privateId)).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);
    // Cross-org caller sees MAILBOX_NOT_FOUND.
    await expect(openAs(outsider.id, otherOrgId, sharedId)).rejects.toThrow(/MAILBOX_NOT_FOUND/);
    // Non-IMAP provider is denied.
    await expect(openAs(owner.id, orgId, gmailId)).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);
    // Query rejects system actor cleanly.
    await expect(
      worker.query('mail.mailbox.reconnect_credential_context', { mailboxId: sharedId }, { actor: system, orgId }),
    ).rejects.toThrow(/FORBIDDEN|Chỉ thành viên/);

    // Disconnecting and disconnected mailboxes are refused.
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_mail.mailbox_account SET status = 'disconnecting' WHERE id = $1`, [sharedId]);
    });
    await expect(openAs(owner.id, orgId, sharedId)).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_mail.mailbox_account SET status = 'disconnected' WHERE id = $1`, [sharedId]);
    });
    await expect(openAs(owner.id, orgId, sharedId)).rejects.toThrow(/MAILBOX_NOT_FOUND/);

    // Turning Mail off blocks reconnect credential reads.
    await api.execute('kernel.org.set_app', { module: 'mail', enabled: false }, { actor: asUser(owner.id), orgId });
    await expect(openAs(owner.id, orgId, privateId)).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);
    await api.execute('kernel.org.set_app', { module: 'mail', enabled: true }, { actor: asUser(owner.id), orgId });
  });

  it('guards OAuth reconnect with expected mailboxId, login_hint, and wrong-account rejection + revoke', async () => {
    const owner = await newUser('oauth-owner');
    const { orgId, slug } = await createOrg(api, asUser(owner.id), 'Mail OAuth Reconnect Org');

    const authorizeCalls: WebmailOAuthAuthorizeArgs[] = [];
    const revokeCalls: string[] = [];
    let nextExchange: WebmailOAuthExchangeResult = {
      emailAddress: 'wrong@gmail.example',
      displayName: 'Wrong Account',
      scopes: ['openid', 'https://www.googleapis.com/auth/gmail.modify', 'https://www.googleapis.com/auth/gmail.send'],
      expiresAt: null,
      secret: zWebmailOAuthSecret.parse({
        kind: 'oauth',
        accessToken: 'wrong-access',
        refreshToken: 'wrong-refresh',
        scopes: ['openid'],
        expiresAt: null,
      }),
    };

    const gmailStub = {
      provider: 'gmail' as const,
      authorizeUrl: (args: WebmailOAuthAuthorizeArgs) => {
        authorizeCalls.push(args);
        const params = new URLSearchParams({ state: args.state });
        if (args.loginHint) params.set('login_hint', args.loginHint);
        return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
      },
      exchangeCode: async () => nextExchange,
      revokeOAuthToken: async (token: string) => {
        revokeCalls.push(token);
        return { revoked: true as const };
      },
    } as unknown as LudyMailGmailConnector;

    const outlookStub = {
      provider: 'outlook' as const,
      authorizeUrl: (args: WebmailOAuthAuthorizeArgs) =>
        `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?state=${encodeURIComponent(args.state)}`,
      exchangeCode: async () => nextExchange,
      revokeOAuthToken: async () => ({ revoked: false as const, permanent: true as const, reason: 'unsupported' }),
    } as unknown as LudyMailOutlookConnector;

    const handler = createRpcHandler(api, undefined, {
      sandbox: false,
      broker: vault,
      publicUrl: 'https://app.ludy.test',
      mailProviders: {
        gmail: gmailStub,
        outlook: outlookStub,
        imapSmtp: {} as unknown as LudyMailImapSmtpConnector,
        sandbox: new LudyMailSandboxConnector(),
      },
    });

    const boxId = randomUUID();
    const initialSealed = vault.seal(
      JSON.stringify({ kind: 'oauth', accessToken: 'old-acc', refreshToken: 'old-ref', scopes: ['openid'], expiresAt: null }),
      mailCredentialBinding(orgId, boxId, 'gmail'),
    );
    await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      {
        mailboxId: boxId,
        provider: 'gmail',
        emailAddress: 'sales@gmail.example',
        displayName: 'Sales Desk',
        credential: { keyId: initialSealed.keyId, envelope: initialSealed.envelope.toString('base64'), tokenExpiresAt: null },
      },
      { actor: asUser(owner.id), orgId },
    );
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_mail.mailbox_account SET status = 'needs_reauth' WHERE id = $1`, [boxId]);
    });

    // Reject non-UUID mailMailboxId on attempt meta write.
    const badState = `st-bad-${randomBytes(16).toString('hex')}`;
    await saveChannelOAuthAttemptMeta(api, {
      state: badState,
      provider: 'mail_gmail',
      orgId,
      userId: owner.id,
      returnOrigin: null,
      mailScope: 'shared',
      mailMailboxId: 'not-a-uuid',
    });
    expect((await findChannelOAuthAttemptMeta(api, badState))?.mailMailboxId).toBeUndefined();

    // Start OAuth reconnect with mailboxId: sends login_hint and binds mailMailboxId.
    const startedWrong = await callRpc(
      handler,
      'mail/mailboxStartOAuth',
      { provider: 'gmail', scope: 'shared', mailboxId: boxId },
      { userId: owner.id, email: owner.email, orgSlug: slug },
    );
    expect(startedWrong.status).toBe(200);
    const wrongState = String((startedWrong.body['json'] as Record<string, unknown>)['state']);
    const wrongAuthUrl = new URL(String((startedWrong.body['json'] as Record<string, unknown>)['authorizeUrl']));
    expect(wrongAuthUrl.searchParams.get('login_hint')).toBe('sales@gmail.example');
    expect(authorizeCalls.at(-1)?.loginHint).toBe('sales@gmail.example');
    expect((await findChannelOAuthAttemptMeta(api, wrongState))?.mailMailboxId).toBe(boxId);

    // Seed another active mailbox under the mismatched email to prove mismatch does NOT revoke/break it.
    const otherBoxId = randomUUID();
    const otherSealed = vault.seal(
      JSON.stringify({ kind: 'oauth', accessToken: 'other-acc', refreshToken: 'other-ref', scopes: ['openid'], expiresAt: null }),
      mailCredentialBinding(orgId, otherBoxId, 'gmail'),
    );
    await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      {
        mailboxId: otherBoxId,
        provider: 'gmail',
        emailAddress: 'wrong@gmail.example',
        displayName: 'Other Active Gmail',
        credential: { keyId: otherSealed.keyId, envelope: otherSealed.envelope.toString('base64'), tokenExpiresAt: null },
      },
      { actor: asUser(owner.id), orgId },
    );

    // Finishing with a different Google account refuses (409), does NOT revoke the wrong account's token,
    // and leaves both mailboxes intact.
    const finishedWrong = await callRpc(
      handler,
      'mail/mailboxFinishOAuth',
      { provider: 'gmail', scope: 'shared', state: wrongState, code: 'code-wrong' },
      { userId: owner.id, email: owner.email, orgSlug: slug },
    );
    expect(finishedWrong.status).toBe(409);
    expect(revokeCalls).toEqual([]);
    const afterWrong = await withAdmin(async (c) => {
      const { rows } = await c.query<{ id: string; status: string }>(
        `SELECT id, status FROM ludy_mail.mailbox_account WHERE org_id = $1 ORDER BY email_address`,
        [orgId],
      );
      return rows;
    });
    expect(afterWrong).toEqual([
      { id: boxId, status: 'needs_reauth' },
      { id: otherBoxId, status: 'active' },
    ]);

    // Finishing with the matching email (mixed case) reconnects the same mailbox and keeps displayName.
    nextExchange = {
      emailAddress: 'Sales@Gmail.Example',
      displayName: 'Provider Default Name',
      scopes: ['openid', 'https://www.googleapis.com/auth/gmail.modify', 'https://www.googleapis.com/auth/gmail.send'],
      expiresAt: null,
      secret: zWebmailOAuthSecret.parse({
        kind: 'oauth',
        accessToken: 'new-acc',
        refreshToken: 'new-ref',
        scopes: ['openid'],
        expiresAt: null,
      }),
    };
    const startedOk = await callRpc(
      handler,
      'mail/mailboxStartOAuth',
      { provider: 'gmail', scope: 'shared', mailboxId: boxId },
      { userId: owner.id, email: owner.email, orgSlug: slug },
    );
    const okState = String((startedOk.body['json'] as Record<string, unknown>)['state']);
    const finishedOk = await callRpc(
      handler,
      'mail/mailboxFinishOAuth',
      { provider: 'gmail', scope: 'shared', state: okState, code: 'code-ok' },
      { userId: owner.id, email: owner.email, orgSlug: slug },
    );
    expect(finishedOk.status).toBe(200);
    const reconnected = finishedOk.body['json'] as Record<string, unknown>;
    expect(reconnected['id']).toBe(boxId);
    expect(reconnected['status']).toBe('active');
    expect(reconnected['displayName']).toBe('Sales Desk');

    // Outlook path check: mismatched provider at start is rejected with 409 MAILBOX_ID_MISMATCH.
    const outlookMismatch = await callRpc(
      handler,
      'mail/mailboxStartOAuth',
      { provider: 'outlook', scope: 'shared', mailboxId: boxId },
      { userId: owner.id, email: owner.email, orgSlug: slug },
    );
    expect(outlookMismatch.status).toBe(409);
  });

  it('verifies IMAP/SMTP logins before saving and preserves the sealed username when omitted on reconnect', async () => {
    const owner = await newUser('imap-owner');
    const viewer = await newUser('imap-viewer');
    const member = await newUser('imap-member');
    const { orgId, slug } = await createOrg(api, asUser(owner.id), 'Mail IMAP Reconnect Org');
    await addMember(orgId, owner.id, viewer, 'viewer');
    await addMember(orgId, owner.id, member, 'member');

    const imapVerify = vi.fn(
      async (_cfg: WebmailImapSmtpConfig, _sec: WebmailImapSmtpSecret, _opts?: { deadlineMs?: number }) => [],
    );
    const smtpVerify = vi.fn(
      async (_cfg: WebmailImapSmtpConfig, _sec: WebmailImapSmtpSecret, _opts?: { deadlineMs?: number }) => undefined,
    );
    const imapStub = {
      provider: 'imap_smtp' as const,
      verifyAndListFolders: imapVerify,
      verifySmtp: smtpVerify,
    } as unknown as LudyMailImapSmtpConnector;

    const handler = createRpcHandler(api, undefined, {
      sandbox: false,
      broker: vault,
      publicUrl: 'https://app.ludy.test',
      mailProviders: {
        imapSmtp: imapStub,
        sandbox: new LudyMailSandboxConnector(),
      },
    });

    const baseInput = {
      scope: 'shared' as const,
      emailAddress: 'billing@imap.example',
      displayName: 'Billing',
      imapHost: 'imap.imap.example',
      imapPort: 993 as const,
      smtpHost: 'smtp.imap.example',
      smtpPort: 465 as const,
      password: 'new-strong-password',
    };

    // Viewer and non-admin shared callers are denied before probing external mail servers.
    const viewerRes = await callRpc(handler, 'mail/mailboxConnectImap', { ...baseInput, username: 'u' }, {
      userId: viewer.id,
      email: viewer.email,
      orgSlug: slug,
    });
    expect(viewerRes.status).toBe(403);
    const memberRes = await callRpc(handler, 'mail/mailboxConnectImap', { ...baseInput, username: 'u' }, {
      userId: member.id,
      email: member.email,
      orgSlug: slug,
    });
    expect(memberRes.status).toBe(403);
    expect(imapVerify).not.toHaveBeenCalled();
    expect(smtpVerify).not.toHaveBeenCalled();

    // New mailbox without username is rejected before probing.
    const missingUserRes = await callRpc(handler, 'mail/mailboxConnectImap', baseInput, {
      userId: owner.id,
      email: owner.email,
      orgSlug: slug,
    });
    expect(missingUserRes.status).toBe(422);
    expect(imapVerify).not.toHaveBeenCalled();

    // Seed an existing shared IMAP mailbox whose username differs from emailAddress.
    const boxId = randomUUID();
    const oldSealed = vault.seal(
      JSON.stringify({
        kind: 'imap_smtp',
        username: 'custom-imap-user',
        password: 'old-password',
        smtpUsername: 'custom-smtp-user',
      }),
      mailCredentialBinding(orgId, boxId, 'imap_smtp'),
    );
    await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      {
        mailboxId: boxId,
        provider: 'imap_smtp',
        emailAddress: 'billing@imap.example',
        displayName: 'Billing',
        imapHost: 'imap.imap.example',
        imapPort: 993,
        smtpHost: 'smtp.imap.example',
        smtpPort: 465,
        credential: { keyId: oldSealed.keyId, envelope: oldSealed.envelope.toString('base64'), tokenExpiresAt: null },
      },
      { actor: asUser(owner.id), orgId },
    );
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_mail.mailbox_account SET status = 'needs_reauth' WHERE id = $1`, [boxId]);
    });

    // Changing server host or port with omitted username is rejected (422) before probing so saved username never leaks to another host.
    const changedHost = await callRpc(
      handler,
      'mail/mailboxConnectImap',
      { ...baseInput, imapHost: 'attacker.example' },
      { userId: owner.id, email: owner.email, orgSlug: slug },
    );
    expect(changedHost.status).toBe(422);
    const changedPort = await callRpc(
      handler,
      'mail/mailboxConnectImap',
      { ...baseInput, smtpPort: 587 as const },
      { userId: owner.id, email: owner.email, orgSlug: slug },
    );
    expect(changedPort.status).toBe(422);
    expect(imapVerify).not.toHaveBeenCalled();

    // Wrong password rejected with 422 (never 401, so the app does not log the user out of Ludy); banner/secret not leaked; DB row and credential unchanged.
    imapVerify.mockRejectedValueOnce(new DomainError('MAILBOX_AUTH_FAILED', 401, 'BANNER-LEAK wrong secret-pw'));
    const badAuth = await callRpc(handler, 'mail/mailboxConnectImap', baseInput, {
      userId: owner.id,
      email: owner.email,
      orgSlug: slug,
    });
    expect(badAuth.status).toBe(422);
    expect(JSON.stringify(badAuth.body)).not.toContain('BANNER-LEAK');
    expect(JSON.stringify(badAuth.body)).not.toContain('new-strong-password');
    expect(imapVerify).toHaveBeenLastCalledWith(
      { imapHost: 'imap.imap.example', imapPort: 993, smtpHost: 'smtp.imap.example', smtpPort: 465 },
      { kind: 'imap_smtp', username: 'custom-imap-user', password: 'new-strong-password', smtpUsername: 'custom-smtp-user' },
      expect.objectContaining({ deadlineMs: expect.any(Number) }),
    );
    const unchanged = await withAdmin(async (c) => {
      const { rows } = await c.query<{ status: string }>(
        `SELECT status FROM ludy_mail.mailbox_account WHERE id = $1`,
        [boxId],
      );
      return rows[0]?.status;
    });
    expect(unchanged).toBe('needs_reauth');

    // SSRF / egress block maps cleanly to 422 MAILBOX_HOST_BLOCKED; non-block egress errors map to 502 MAILBOX_CONNECT_FAILED.
    imapVerify.mockRejectedValueOnce(new EgressError('blocked', 'private ip 10.0.0.1'));
    const blockedHost = await callRpc(handler, 'mail/mailboxConnectImap', baseInput, {
      userId: owner.id,
      email: owner.email,
      orgSlug: slug,
    });
    expect(blockedHost.status).toBe(422);
    expect(JSON.stringify(blockedHost.body)).not.toContain('10.0.0.1');

    // Valid reconnect with omitted username preserves custom-imap-user & custom-smtp-user and saves the new password.
    const okRes = await callRpc(handler, 'mail/mailboxConnectImap', baseInput, {
      userId: owner.id,
      email: owner.email,
      orgSlug: slug,
    });
    expect(okRes.status).toBe(200);
    expect(smtpVerify).toHaveBeenLastCalledWith(
      { imapHost: 'imap.imap.example', imapPort: 993, smtpHost: 'smtp.imap.example', smtpPort: 465 },
      { kind: 'imap_smtp', username: 'custom-imap-user', password: 'new-strong-password', smtpUsername: 'custom-smtp-user' },
      expect.objectContaining({ deadlineMs: expect.any(Number) }),
    );

    // 4th login attempt within the minute is rate-limited (429) without probing IMAP/SMTP.
    const callsBeforeRateLimit = imapVerify.mock.calls.length;
    const rateLimited = await callRpc(handler, 'mail/mailboxConnectImap', baseInput, {
      userId: owner.id,
      email: owner.email,
      orgSlug: slug,
    });
    expect(rateLimited.status).toBe(429);
    expect(imapVerify.mock.calls.length).toBe(callsBeforeRateLimit);
    const row = okRes.body['json'] as Record<string, unknown>;
    expect(row['id']).toBe(boxId);
    expect(row['status']).toBe('active');
    const saved = await withAdmin(async (c) => {
      const { rows } = await c.query<{ key_id: string; envelope: Buffer }>(
        `SELECT key_id, envelope FROM ludy_mail.mailbox_credential WHERE org_id = $1 AND mailbox_id = $2`,
        [orgId, boxId],
      );
      return rows[0];
    });
    expect(saved).toBeDefined();
    const reopened = zWebmailImapSmtpSecret.parse(
      JSON.parse(
        vault.open(
          { keyId: saved!.key_id, envelope: saved!.envelope },
          mailCredentialBinding(orgId, boxId, 'imap_smtp'),
        ),
      ),
    );
    expect(reopened).toEqual({
      kind: 'imap_smtp',
      username: 'custom-imap-user',
      password: 'new-strong-password',
      smtpUsername: 'custom-smtp-user',
    });
  });
});
