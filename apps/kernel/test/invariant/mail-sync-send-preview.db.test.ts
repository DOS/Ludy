// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Ludy Mail Slice 2b (#13487, Refs #13355, ADR-0071):
// 1. Sandboxed HTML preview (GET /api/mail/message-preview) enforces strict CSP, nosniff, no-store,
//    no-referrer, no x-frame-options, active session standing, and rejects invalid/tampered/cross-org/mail-off tickets.
// 2. Remote images are blocked by default (img-src data:) and allowed (img-src https: data:) only on explicit opt-in.
// 3. mail.message.send enforces 409 DRAFT_CONFLICT on stale draftVersion / draftContentHash, rejects CR/LF header
//    injection and > 100 total recipients, and hard-refuses agents and system actors.
// 4. Crash-safe external_call idempotency: a prior started mail_send:<id>:1 row transitions to ambiguous with zero
//    duplicate provider send; explicit human-only mail.message.resend_ambiguous queues attempt 2.
// 5. author_only thread metadata isolation: private draft-only threads stay invisible to other shared mailbox members,
//    and author_only reply drafts never overwrite shared thread subject/snippet/participants or leak into search.
// 6. Org viewer downgrade refusal: a shared-mailbox manager downgraded to org viewer is refused by
//    can_manage_shared_mailbox, mailbox_credential_put (shared + private), mailbox_credential_drop (shared),
//    member_set, draft.save, and message.send, while still allowed to disconnect their own private mailbox.
// 7. kernel.member.removed credential revocation: runMailRevokeJob / mail.mailbox.revoke_for_member wipes a departed
//    member's sealed private mailbox credentials even when the mail app is OFF (runsWhenOff).
// Part of the invariant suite: imports only package/app code under test and ./fixtures/*, never helpers outside test/invariant/.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import type { ExtractClient } from '@ludy/extract-contract';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import type { MailDraftSaveResult, MailMessageSendResult, MailThreadListResult } from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  LocalDiskStore,
  Runtime,
  generateVaultKey,
  mailKey,
  parseVaultKey,
  sha256Hex,
  type AgentActor,
  type SystemActor,
} from '@ludy/kernel-runtime';
import {
  LudyMailImapSmtpConnector,
  LudyMailSandboxConnector,
  mailCredentialBinding,
} from '@ludy/mail';
import { computeDraftContentHash, mailCommands, mailQueries } from '@ludy/mod-mail';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { runMailRevokeJob, runMailSendJob, runMailSyncJob } from '../../src/mail-worker.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const JWT_SECRET = 'mail-slice2b-invariant-jwt-secret-0123456789abcdef';
const JWT_ISSUER = 'ludy-mail-inv';

interface UserAccount {
  subject: string;
  email: string;
  sessionId: string;
  userId: string;
  name: string;
}

suite('Ludy Mail Slice 2b sync, send, preview & hardening invariants (#13487)', () => {
  const dbName = `ludy_inv_mail2b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const blobDir = mkdtempSync(join(tmpdir(), 'ludy-inv-mail2b-blobs-'));
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let ids: DbIdentifiers;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let api: Runtime;
  let workerRuntime: Runtime;
  let store: LocalDiskStore;
  let broker: CredentialVault;
  let app: ReturnType<typeof createHttpApp>;

  const asUser = (u: Pick<UserAccount, 'userId' | 'sessionId'>) => ({
    type: 'user' as const,
    userId: u.userId,
    sessionId: u.sessionId,
    aal: 'aal1' as const,
  });

  const asMfa = (u: Pick<UserAccount, 'userId' | 'sessionId'>) => ({
    type: 'user' as const,
    userId: u.userId,
    sessionId: u.sessionId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function tokenFor(who: UserAccount): Promise<string> {
    return new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.sessionId,
      aal: 'aal1',
      is_anonymous: false,
      user_metadata: { full_name: who.name },
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(JWT_ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(JWT_SECRET));
  }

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
        await c.query(`SELECT ${ids.schema('kernel')}.enter_user_context($1::uuid, $2::text)`, [orgId, contextToken(userId, orgId)]);
        return await fn(c);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
      }
    } finally {
      await c.end();
    }
  }

  async function seedUser(tag: string): Promise<UserAccount> {
    const subject = `sub-${tag}-${randomUUID()}`;
    const email = `${tag}-${randomUUID().slice(0, 8)}@mail2b.test`;
    const name = `User ${tag}`;
    const userId = await upsertIdentity(appDb, { issuer: JWT_ISSUER, subject, email, name });
    return { subject, email, sessionId: randomUUID(), userId, name };
  }

  async function addMember(orgId: string, owner: UserAccount, member: UserAccount, role: 'admin' | 'member' | 'viewer') {
    const { acceptPath } = await api.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: member.email, role },
      { actor: asMfa(owner), orgId },
    );
    await api.executeOrgless('kernel.member.invite.accept', { token: acceptPath.split('#')[1] }, { actor: asUser(member) });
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

    const uWorker = new URL(adminUrl);
    uWorker.username = ids.role('worker');
    uWorker.password = 'test-worker-pw';
    workerUrl = uWorker.toString();

    appPool = createDbPool({ connectionString: appUrl, max: 6 });
    workerPool = createDbPool({ connectionString: workerUrl, max: 4 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const registered = {
      commands: [...kernelCommands, ...financeCommands, ...mailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...mailQueries],
    };
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);
    store = new LocalDiskStore(blobDir);
    broker = new CredentialVault([parseVaultKey(generateVaultKey())]);

    const baseConfig = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: JWT_ISSUER,
      AUTH_SESSION_CHECK: 'off',
    });
    const config = {
      ...baseConfig,
      PUBLIC_URL: 'https://books.example.com',
      USER_CONTENT_URL: 'https://usercontent.example.com',
      CORS_ALLOWED_ORIGINS: ['https://books.example.com'],
    };
    app = createHttpApp({
      config,
      runtime: api,
      store,
      authenticate: createAuthenticator(baseConfig, appDb),
      pool: appPool,
      aiEnabled: false,
      broker,
    });
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    rmSync(blobDir, { recursive: true, force: true });
    if (!ADMIN) return;
    const root = createDbClient(ADMIN);
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces sandboxed HTML preview CSP, remote-image default block + opt-in, and ticket isolation', async () => {
    const ownerA = await seedUser('prev-a');
    const ownerB = await seedUser('prev-b');
    const orgA = await createOrg(api, asUser(ownerA), 'Preview Org A');
    const orgB = await createOrg(api, asUser(ownerB), 'Preview Org B');

    const mailbox = await api.execute<{ id: string }>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'inbox-a@mail2b.test', displayName: 'Inbox A' },
      { actor: asUser(ownerA), orgId: orgA.orgId },
    );

    const sanitizedHtml = '<div><p>Hello Ludy Mail</p><img src="https://tracker.example/pixel.gif" /></div>';
    const htmlBytes = Buffer.from(sanitizedHtml, 'utf8');
    const htmlSha = sha256Hex(htmlBytes);
    const htmlKey = mailKey(orgA.orgId, htmlSha);
    await store.put(htmlKey, htmlBytes);

    const sandbox = new LudyMailSandboxConnector();
    sandbox.enqueueInbound(mailbox.id, {
      providerMessageId: 'sb-prev-1',
      providerThreadId: 'sb-thr-prev-1',
      providerFolderIds: ['INBOX'],
      isRead: false,
      isFlagged: false,
      rawRfc822: Buffer.from(
        'From: Alice <alice@partner.test>\r\nTo: inbox-a@mail2b.test\r\nSubject: Invoice Preview\r\nMessage-ID: <prev-1@partner.test>\r\n\r\nPlain text',
        'utf8',
      ),
    });

    const extractStub: ExtractClient = {
      async extract(kind) {
        expect(kind).toBe('mail_mime');
        return {
          ok: true,
          kind: 'mail_mime',
          message: {
            from: { address: 'alice@partner.test', name: 'Alice' },
            to: [{ address: 'inbox-a@mail2b.test', name: null }],
            cc: [],
            bcc: [],
            replyTo: [],
            subject: 'Invoice Preview',
            messageId: '<prev-1@partner.test>',
            inReplyTo: null,
            references: [],
            sentAt: new Date().toISOString(),
            bodyText: 'Plain text',
            sanitizedHtml,
            hasRemoteImages: true,
            strippedTrackingPixels: 0,
            attachments: [],
            truncatedAttachments: 0,
            automated: false,
            multipleFrom: false,
            authResults: [],
          },
        } as never;
      },
    };

    await runMailSyncJob(
      {
        workerDb,
        runtime: workerRuntime,
        store,
        extract: extractStub,
        broker,
        mailProviders: { imapSmtp: new LudyMailImapSmtpConnector(), sandbox },
      },
      { orgId: orgA.orgId, mailboxId: mailbox.id },
    );

    const listed = await api.query<MailThreadListResult>(
      'mail.thread.list',
      { mailboxId: mailbox.id, folder: 'inbox' },
      { actor: asUser(ownerA), orgId: orgA.orgId },
    );
    expect(listed.items.length).toBe(1);
    const detail = await api.query<{ messages: Array<{ id: string; hasSanitizedHtml: boolean; hasRemoteImages: boolean }> }>(
      'mail.thread.get',
      { threadId: listed.items[0]!.id },
      { actor: asUser(ownerA), orgId: orgA.orgId },
    );
    const msgId = detail.messages[0]!.id;
    expect(detail.messages[0]!.hasSanitizedHtml).toBe(true);
    expect(detail.messages[0]!.hasRemoteImages).toBe(true);

    const tokenA = await tokenFor(ownerA);
    const tokenB = await tokenFor(ownerB);

    // Default ticket: allowRemoteImages = false -> img-src data: ONLY (never https:).
    const defaultTicketRes = await app.request('/api/mail/message-preview/ticket', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenA}`,
        'x-ludy-org': orgA.slug,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ messageId: msgId }),
    });
    expect(defaultTicketRes.status).toBe(200);
    const defaultTicket = (await defaultTicketRes.json()) as { previewUrl: string; expiresInSeconds: number };
    expect(defaultTicket.expiresInSeconds).toBeLessThanOrEqual(600);
    expect(defaultTicket.previewUrl.startsWith('https://usercontent.example.com/api/mail/message-preview?ticket=')).toBe(true);

    const defaultUrl = new URL(defaultTicket.previewUrl);
    const defaultPreview = await app.request(defaultUrl.pathname + defaultUrl.search);
    expect(defaultPreview.status).toBe(200);
    expect(defaultPreview.headers.get('content-security-policy')).toBe(
      "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self' https://books.example.com",
    );
    expect(defaultPreview.headers.get('x-content-type-options')).toBe('nosniff');
    expect(defaultPreview.headers.get('referrer-policy')).toBe('no-referrer');
    expect(defaultPreview.headers.get('cache-control')).toBe('private, no-store');
    expect(defaultPreview.headers.get('x-frame-options')).toBeNull();
    expect(await defaultPreview.text()).toContain('Hello Ludy Mail');

    // Explicit opt-in: allowRemoteImages = true -> img-src https: data:.
    const optInTicketRes = await app.request('/api/mail/message-preview/ticket', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenA}`,
        'x-ludy-org': orgA.slug,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ messageId: msgId, allowRemoteImages: true }),
    });
    expect(optInTicketRes.status).toBe(200);
    const optInTicket = (await optInTicketRes.json()) as { previewUrl: string };
    const optInUrl = new URL(optInTicket.previewUrl);
    const optInPreview = await app.request(optInUrl.pathname + optInUrl.search);
    expect(optInPreview.status).toBe(200);
    expect(optInPreview.headers.get('content-security-policy')).toBe(
      "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self' https://books.example.com",
    );

    // Invalid ticket returns 401; cross-org user cannot mint a ticket; turning Mail off invalidates minted ticket.
    const badRes = await app.request('/api/mail/message-preview?ticket=v2.tampered.sig');
    expect(badRes.status).toBe(401);

    const crossOrgTicket = await app.request('/api/mail/message-preview/ticket', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenB}`,
        'x-ludy-org': orgB.slug,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ messageId: msgId }),
    });
    expect(crossOrgTicket.status).toBe(404);

    await api.execute('kernel.org.set_app', { module: 'mail', enabled: false }, { actor: asUser(ownerA), orgId: orgA.orgId });
    const mailOffRes = await app.request(defaultUrl.pathname + defaultUrl.search);
    expect(mailOffRes.status).toBe(401);
    await api.execute('kernel.org.set_app', { module: 'mail', enabled: true }, { actor: asUser(ownerA), orgId: orgA.orgId });
  });

  it('embeds only the pictures of the previewed message, as data: URIs under the unchanged CSP (#13671)', async () => {
    const owner = await seedUser('inline-owner');
    const org = await createOrg(api, asUser(owner), 'Inline Org');
    const mailbox = await api.execute<{ id: string }>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'inline@mail2b.test', displayName: 'Inline' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    const shot = Buffer.from('89504e470d0a1a0a01', 'hex');
    const secret = Buffer.from('89504e470d0a1a0a02', 'hex');
    const pdf = Buffer.from('%PDF-1.4\n');
    const partOf = (bytes: Buffer, over: { filename: string; contentType: string; contentId: string; isInline: boolean }) => ({
      ...over,
      sizeBytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      contentBase64: bytes.toString('base64'),
      truncated: false,
    });
    const mails: Record<string, { sanitizedHtml: string; attachments: ReturnType<typeof partOf>[] }> = {
      first: {
        sanitizedHtml: '<p>Hi</p><img src="cid:shot@x.test" alt="s" /><img src="cid:other@x.test" alt="o" /><img src="cid:doc@x.test" alt="d" />',
        attachments: [
          partOf(shot, { filename: 'shot.png', contentType: 'image/png', contentId: 'shot@x.test', isInline: true }),
          partOf(pdf, { filename: 'doc.pdf', contentType: 'application/pdf', contentId: 'doc@x.test', isInline: false }),
        ],
      },
      second: {
        sanitizedHtml: '<img src="cid:other@x.test" alt="o" />',
        attachments: [partOf(secret, { filename: 'other.png', contentType: 'image/png', contentId: 'other@x.test', isInline: true })],
      },
      // A row as synced before #13671: a PDF marked inline. It is still a file.
      third: {
        sanitizedHtml: '<p>Invoice</p>',
        attachments: [partOf(pdf, { filename: 'old.pdf', contentType: 'application/pdf', contentId: 'old@x.test', isInline: true })],
      },
    };
    const sandbox = new LudyMailSandboxConnector();
    for (const name of Object.keys(mails)) {
      sandbox.enqueueInbound(mailbox.id, {
        providerMessageId: `sb-inline-${name}`,
        providerThreadId: `sb-thr-inline-${name}`,
        providerFolderIds: ['INBOX'],
        isRead: false,
        isFlagged: false,
        rawRfc822: Buffer.from(name, 'utf8'),
      });
    }
    const extractStub: ExtractClient = {
      async extract(_kind, bytes) {
        const name = Buffer.from(bytes as Uint8Array).toString('utf8');
        return {
          ok: true,
          kind: 'mail_mime',
          message: {
            from: { address: 'alice@partner.test', name: 'Alice' },
            to: [{ address: 'inline@mail2b.test', name: null }],
            cc: [],
            bcc: [],
            replyTo: [],
            subject: name,
            messageId: `<inline-${name}@partner.test>`,
            inReplyTo: null,
            references: [],
            sentAt: new Date().toISOString(),
            bodyText: name,
            hasRemoteImages: false,
            strippedTrackingPixels: 0,
            truncatedAttachments: 0,
            automated: false,
            multipleFrom: false,
            authResults: [],
            ...mails[name],
          },
        } as never;
      },
    };
    await runMailSyncJob(
      {
        workerDb,
        runtime: workerRuntime,
        store,
        extract: extractStub,
        broker,
        mailProviders: { imapSmtp: new LudyMailImapSmtpConnector(), sandbox },
      },
      { orgId: org.orgId, mailboxId: mailbox.id },
    );

    const listed = await api.query<MailThreadListResult>(
      'mail.thread.list',
      { mailboxId: mailbox.id, folder: 'inbox' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    const bySubject = new Map(listed.items.map((item) => [item.subject, item]));
    // The PDF is a file to look for; a picture shown in the body is not.
    expect(bySubject.get('first')?.hasAttachments).toBe(true);
    expect(bySubject.get('second')?.hasAttachments).toBe(false);
    const files = await api.query<Array<{ filename: string }>>(
      'mail.attachment.list',
      { mailboxId: mailbox.id, limit: 50 },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(files.map((file) => file.filename).sort()).toEqual(['doc.pdf', 'old.pdf']);
    const old = await api.query<{ messages: Array<{ attachments: Array<{ isInline: boolean }> }> }>(
      'mail.thread.get',
      { threadId: bySubject.get('third')!.id },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(old.messages[0]!.attachments[0]!.isInline).toBe(false);

    const detail = await api.query<{ messages: Array<{ id: string }> }>(
      'mail.thread.get',
      { threadId: bySubject.get('first')!.id },
      { actor: asUser(owner), orgId: org.orgId },
    );
    const ticketRes = await app.request('/api/mail/message-preview/ticket', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(owner)}`,
        'x-ludy-org': org.slug,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ messageId: detail.messages[0]!.id }),
    });
    expect(ticketRes.status).toBe(200);
    const url = new URL(((await ticketRes.json()) as { previewUrl: string }).previewUrl);
    const preview = await app.request(url.pathname + url.search);
    expect(preview.status).toBe(200);
    expect(preview.headers.get('content-security-policy')).toContain("default-src 'none'; style-src 'unsafe-inline'; img-src data:;");
    const html = await preview.text();
    expect(html).toContain(`<img src="data:image/png;base64,${shot.toString('base64')}" alt="s" />`);
    // Another message's picture and a document stay out, even when this email names them.
    expect(html).not.toContain(secret.toString('base64'));
    expect(html).not.toContain(pdf.toString('base64'));
    expect(html).toContain('src="cid:other@x.test"');
  });

  it('enforces 409 DRAFT_CONFLICT, RFC 5322 recipient & CR/LF guards, and human-only external_call crash idempotency', async () => {
    const owner = await seedUser('send-owner');
    const org = await createOrg(api, asUser(owner), 'Send Guard Org');
    const mailbox = await api.execute<{ id: string }>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'sales@mail2b.test', displayName: 'Sales' },
      { actor: asUser(owner), orgId: org.orgId },
    );

    // Draft v1 -> edit to v2.
    const v1 = await api.execute<MailDraftSaveResult>(
      'mail.draft.save',
      {
        mailboxId: mailbox.id,
        toAddresses: [{ email: 'buyer@client.test', name: 'Buyer' }],
        subject: 'Quote v1',
        bodyText: 'Initial price 100',
      },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(v1.draftVersion).toBe(1);
    expect(v1.draftVisibility).toBe('author_only');
    expect(v1.draftContentHash).toBe(
      computeDraftContentHash({
        mailboxId: mailbox.id,
        threadId: v1.threadId,
        to: [{ email: 'buyer@client.test', name: 'Buyer' }],
        cc: [],
        bcc: [],
        subject: 'Quote v1',
        bodyText: 'Initial price 100',
        sanitizedHtmlKey: null,
        inReplyTo: null,
        referencesIds: [],
        attachments: [],
      }),
    );

    const v2 = await api.execute<MailDraftSaveResult>(
      'mail.draft.save',
      {
        mailboxId: mailbox.id,
        messageId: v1.message.id,
        toAddresses: [{ email: 'buyer@client.test', name: 'Buyer' }],
        subject: 'Quote v2',
        bodyText: 'Updated price 200',
      },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(v2.draftVersion).toBe(2);
    expect(v2.draftContentHash).not.toBe(v1.draftContentHash);

    // Stale expectedDraftVersion -> 409 DRAFT_CONFLICT.
    await expect(
      api.execute(
        'mail.message.send',
        { messageId: v2.message.id, expectedDraftVersion: 1, expectedContentHash: v2.draftContentHash },
        { actor: asUser(owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'DRAFT_CONFLICT' });

    // Stale expectedContentHash -> 409 DRAFT_CONFLICT.
    await expect(
      api.execute(
        'mail.message.send',
        { messageId: v2.message.id, expectedDraftVersion: 2, expectedContentHash: v1.draftContentHash },
        { actor: asUser(owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'DRAFT_CONFLICT' });

    // CR/LF header injection in draft subject is rejected.
    await expect(
      api.execute(
        'mail.draft.save',
        {
          mailboxId: mailbox.id,
          toAddresses: [{ email: 'buyer@client.test', name: null }],
          subject: 'Hello\r\nBcc: attacker@evil.test',
          bodyText: 'Body',
        },
        { actor: asUser(owner), orgId: org.orgId },
      ),
    ).rejects.toThrow(DomainError);

    // > 100 total recipients rejected.
    const tooManyRecipients = Array.from({ length: 101 }, (_, i) => ({ email: `r${i}@client.test`, name: null }));
    await expect(
      api.execute(
        'mail.draft.save',
        {
          mailboxId: mailbox.id,
          toAddresses: tooManyRecipients,
          subject: 'Bulk test',
          bodyText: 'Body',
        },
        { actor: asUser(owner), orgId: org.orgId },
      ),
    ).rejects.toThrow();

    // Live agents and system actors are hard-refused from mail.message.send.
    const installed = await api.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant', reportsTo: null },
      { actor: asMfa(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await api.execute(
      'kernel.task.create',
      { title: 'Mail send guard probe', assigneePositionId: installed.positionId },
      { actor: asUser(owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const startedRun = await workerRuntime.execute<{ runId: string | null }>(
      'kernel.agent.run.start',
      { agentId: installed.agentId },
      { actor: { type: 'system', component: 'kernel.agent' }, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(startedRun.runId).toBeTruthy();
    const agentActor: AgentActor = { type: 'agent', agentId: installed.agentId, runId: startedRun.runId! };
    const sysActor: SystemActor = { type: 'system', component: 'test' };
    await expect(
      workerRuntime.execute(
        'mail.message.send',
        { messageId: v2.message.id, expectedDraftVersion: 2, expectedContentHash: v2.draftContentHash },
        { actor: agentActor, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      api.execute(
        'mail.message.send',
        { messageId: v2.message.id, expectedDraftVersion: 2, expectedContentHash: v2.draftContentHash },
        { actor: sysActor, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Human queues attempt 1 successfully.
    const queued = await api.execute<MailMessageSendResult>(
      'mail.message.send',
      { messageId: v2.message.id, expectedDraftVersion: 2, expectedContentHash: v2.draftContentHash },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(queued.status).toBe('queued');
    expect(queued.sendAttempt).toBe(1);
    expect(queued.externalCallKey).toBe(`mail_send:${v2.message.id}:1`);

    // Simulate a worker crash after external_call transitioned to 'started' (before record_send ran).
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.external_call (org_id, key, module, target, step, retry_safety, request_hash, state, calls)
         VALUES ($1, $2, 'mail', 'mail_send', 'send', 'reconcile_only', $3, 'started', 1)`,
        [org.orgId, queued.externalCallKey, `sha256:${v2.draftContentHash}`],
      );
    });

    // Run mail-send worker with default SandboxConnector (supportsSentLookup = false):
    // MUST NOT call provider sendRaw (0 duplicates) and MUST transition message to 'ambiguous'.
    const sandbox = new LudyMailSandboxConnector({ supportsSentLookup: false });
    await runMailSendJob(
      {
        runtime: workerRuntime,
        store,
        broker,
        mailProviders: { imapSmtp: new LudyMailImapSmtpConnector(), sandbox },
      },
      { orgId: org.orgId, messageId: v2.message.id },
    );
    expect(sandbox.sentMessages(mailbox.id).length).toBe(0);

    const afterCrash = await api.query<{ messages: Array<{ id: string; status: string }> }>(
      'mail.thread.get',
      { threadId: v2.threadId },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(afterCrash.messages[0]?.status).toBe('ambiguous');

    // Agents are hard-refused from mail.message.resend_ambiguous too.
    await expect(
      api.execute(
        'mail.message.resend_ambiguous',
        { messageId: v2.message.id, expectedSendAttempt: 1 },
        { actor: agentActor, orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Explicit human-only resend_ambiguous queues attempt 2, which sends once cleanly.
    const requeued = await api.execute<MailMessageSendResult>(
      'mail.message.resend_ambiguous',
      { messageId: v2.message.id, expectedSendAttempt: 1 },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(requeued.sendAttempt).toBe(2);
    expect(requeued.externalCallKey).toBe(`mail_send:${v2.message.id}:2`);

    await runMailSendJob(
      {
        runtime: workerRuntime,
        store,
        broker,
        mailProviders: { imapSmtp: new LudyMailImapSmtpConnector(), sandbox },
      },
      { orgId: org.orgId, messageId: v2.message.id },
    );
    expect(sandbox.sentMessages(mailbox.id).length).toBe(1);
    const afterResend = await api.query<{ messages: Array<{ id: string; status: string }> }>(
      'mail.thread.get',
      { threadId: v2.threadId },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(afterResend.messages[0]?.status).toBe('sent');
  });

  it('isolates author_only draft threads and prevents draft metadata leakage onto existing shared threads', async () => {
    const owner = await seedUser('iso-owner');
    const sender = await seedUser('iso-sender');
    const org = await createOrg(api, asUser(owner), 'Author Isolation Org');
    await addMember(org.orgId, owner, sender, 'member');

    const sharedBox = await api.execute<{ id: string }>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'support@mail2b.test', displayName: 'Support' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    await api.execute(
      'mail.mailbox.member_set',
      { mailboxId: sharedBox.id, userId: sender.userId, role: 'sender' },
      { actor: asUser(owner), orgId: org.orgId },
    );

    // (a) Brand-new author_only draft creates a private draft-only thread hidden from owner.
    const privateDraft = await api.execute<MailDraftSaveResult>(
      'mail.draft.save',
      {
        mailboxId: sharedBox.id,
        toAddresses: [{ email: 'vip@secret.test', name: 'VIP' }],
        subject: 'CONFIDENTIAL NEW DRAFT',
        bodyText: 'Top secret salary offer 999',
        draftVisibility: 'author_only',
      },
      { actor: asUser(sender), orgId: org.orgId },
    );

    const ownerDraftList = await api.query<MailThreadListResult>(
      'mail.thread.list',
      { mailboxId: sharedBox.id, folder: 'drafts' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(ownerDraftList.items.some((t) => t.id === privateDraft.threadId)).toBe(false);

    const ownerRawRows = await asTenantUser(org.orgId, owner.userId, async (c) => ({
      thread: (await c.query('SELECT 1 FROM ludy_mail.thread WHERE id = $1', [privateDraft.threadId])).rowCount ?? 0,
      tf: (await c.query('SELECT 1 FROM ludy_mail.thread_folder WHERE thread_id = $1', [privateDraft.threadId])).rowCount ?? 0,
      msg: (await c.query('SELECT 1 FROM ludy_mail.message WHERE id = $1', [privateDraft.message.id])).rowCount ?? 0,
    }));
    expect(ownerRawRows).toEqual({ thread: 0, tf: 0, msg: 0 });

    const senderDraftList = await api.query<MailThreadListResult>(
      'mail.thread.list',
      { mailboxId: sharedBox.id, folder: 'drafts' },
      { actor: asUser(sender), orgId: org.orgId },
    );
    expect(senderDraftList.items.some((t) => t.id === privateDraft.threadId)).toBe(true);

    // (b) author_only reply draft on an existing shared thread MUST NOT overwrite thread subject/snippet/participants.
    const inboxFolderId = randomUUID();
    const sharedThreadId = randomUUID();
    const inboundMsgId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_mail.folder (org_id, id, mailbox_id, kind, name, provider_folder_id, sort_order)
         VALUES ($1, $2, $3, 'inbox', 'Inbox', 'INBOX-SHARED', 10)`,
        [org.orgId, inboxFolderId, sharedBox.id],
      );
      await c.query(
        `INSERT INTO ludy_mail.thread (org_id, id, mailbox_id, provider_thread_id, subject, snippet, participants, message_count, unread_count, last_message_at)
         VALUES ($1, $2, $3, 'shared-thr-1', 'Public Customer Inquiry', 'Public hello message', '[{"email":"customer@public.test","name":"Customer"}]'::jsonb, 1, 1, now() - interval '1 minute')`,
        [org.orgId, sharedThreadId, sharedBox.id],
      );
      await c.query(
        `INSERT INTO ludy_mail.thread_folder (org_id, mailbox_id, folder_id, thread_id, last_message_at)
         VALUES ($1, $2, $3, $4, now() - interval '1 minute')`,
        [org.orgId, sharedBox.id, inboxFolderId, sharedThreadId],
      );
      await c.query(
        `INSERT INTO ludy_mail.message (
           org_id, id, mailbox_id, thread_id, folder_id, provider_message_id,
           direction, status, from_address, from_name, to_addresses, subject, body_text, sent_at, is_read
         ) VALUES (
           $1, $2, $3, $4, $5, 'pub-msg-1',
           'inbound', 'received', 'customer@public.test', 'Customer',
           '[{"email":"support@mail2b.test","name":"Support"}]'::jsonb,
           'Public Customer Inquiry', 'Public hello message', now() - interval '1 minute', false
         )`,
        [org.orgId, inboundMsgId, sharedBox.id, sharedThreadId, inboxFolderId],
      );
    });

    await api.execute<MailDraftSaveResult>(
      'mail.draft.save',
      {
        mailboxId: sharedBox.id,
        threadId: sharedThreadId,
        toAddresses: [{ email: 'secret-bcc@hidden.test', name: 'Hidden' }],
        subject: 'SECRET REPLY DRAFT TITLE',
        bodyText: 'SECRET REPLY DRAFT BODY',
        draftVisibility: 'author_only',
      },
      { actor: asUser(sender), orgId: org.orgId },
    );

    const ownerView = await api.query<{
      thread: { subject: string; snippet: string; participants: Array<{ email: string }> };
      messages: Array<{ id: string }>;
    }>('mail.thread.get', { threadId: sharedThreadId }, { actor: asUser(owner), orgId: org.orgId });

    expect(ownerView.thread.subject).toBe('Public Customer Inquiry');
    expect(ownerView.thread.snippet).toBe('Public hello message');
    expect(ownerView.thread.participants.some((p) => p.email === 'secret-bcc@hidden.test')).toBe(false);
    expect(ownerView.messages.map((m) => m.id)).toEqual([inboundMsgId]);

    const ownerSearch = await api.query<MailThreadListResult>(
      'mail.thread.list',
      { mailboxId: sharedBox.id, search: 'SECRET' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(ownerSearch.items).toEqual([]);
  });

  it('refuses downgraded org viewer across SQL definers and commands while allowing self private disconnect', async () => {
    const owner = await seedUser('vw-owner');
    const downgraded = await seedUser('vw-member');
    const peer = await seedUser('vw-peer');
    const org = await createOrg(api, asUser(owner), 'Viewer Downgrade Org');
    await addMember(org.orgId, owner, downgraded, 'member');
    await addMember(org.orgId, owner, peer, 'member');

    const sharedBox = await api.execute<{ id: string }>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'ops@mail2b.test', displayName: 'Ops' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    await api.execute(
      'mail.mailbox.member_set',
      { mailboxId: sharedBox.id, userId: downgraded.userId, role: 'manager' },
      { actor: asUser(owner), orgId: org.orgId },
    );
    const privateBox = await api.execute<{ id: string }>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'downgraded@mail2b.test', displayName: 'Downgraded Private' },
      { actor: asUser(downgraded), orgId: org.orgId },
    );

    // Pre-create a draft while still an active org member so we can verify send refusal after downgrade.
    const preDraft = await api.execute<MailDraftSaveResult>(
      'mail.draft.save',
      {
        mailboxId: sharedBox.id,
        toAddresses: [{ email: 'x@example.test', name: null }],
        subject: 'Pre-downgrade draft',
        bodyText: 'Body',
      },
      { actor: asUser(downgraded), orgId: org.orgId },
    );

    // Downgrade org role to 'viewer'.
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`,
        [org.orgId, downgraded.userId],
      );
    });

    // SQL helper can_manage_shared_mailbox returns false; credential put (shared + private) and drop (shared) fail.
    const canManage = await asTenantUser(org.orgId, downgraded.userId, async (c) => {
      const { rows } = await c.query<{ ok: boolean }>('SELECT ludy_mail.can_manage_shared_mailbox($1::uuid, $2::uuid) AS ok', [
        org.orgId,
        sharedBox.id,
      ]);
      return rows[0]?.ok ?? false;
    });
    expect(canManage).toBe(false);

    const sealedShared = broker.seal('{"kind":"imap_smtp"}', mailCredentialBinding(org.orgId, sharedBox.id, 'imap_smtp'));
    const sealedPrivate = broker.seal('{"kind":"imap_smtp"}', mailCredentialBinding(org.orgId, privateBox.id, 'imap_smtp'));

    await expect(
      asTenantUser(org.orgId, downgraded.userId, (c) =>
        c.query('SELECT ludy_mail.mailbox_credential_put($1::uuid, $2::text, $3::bytea, NULL)', [
          sharedBox.id,
          sealedShared.keyId,
          sealedShared.envelope,
        ]),
      ),
    ).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);

    await expect(
      asTenantUser(org.orgId, downgraded.userId, (c) =>
        c.query('SELECT ludy_mail.mailbox_credential_put($1::uuid, $2::text, $3::bytea, NULL)', [
          privateBox.id,
          sealedPrivate.keyId,
          sealedPrivate.envelope,
        ]),
      ),
    ).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);

    await expect(
      asTenantUser(org.orgId, downgraded.userId, (c) =>
        c.query('SELECT ludy_mail.mailbox_credential_drop($1::uuid)', [sharedBox.id]),
      ),
    ).rejects.toThrow(/MAILBOX_CREDENTIAL_FORBIDDEN/);

    // Commands refuse downgraded viewer.
    await expect(
      api.execute(
        'mail.mailbox.member_set',
        { mailboxId: sharedBox.id, userId: peer.userId, role: 'viewer' },
        { actor: asUser(downgraded), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      api.execute(
        'mail.draft.save',
        {
          mailboxId: sharedBox.id,
          toAddresses: [{ email: 'x@example.test', name: null }],
          subject: 'Blocked draft',
          bodyText: 'Blocked',
        },
        { actor: asUser(downgraded), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      api.execute(
        'mail.message.send',
        {
          messageId: preDraft.message.id,
          expectedDraftVersion: preDraft.draftVersion,
          expectedContentHash: preDraft.draftContentHash,
        },
        { actor: asUser(downgraded), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Downgraded viewer can still disconnect their own private mailbox.
    const disconnected = await api.execute<{ status: string }>(
      'mail.mailbox.disconnect',
      { mailboxId: privateBox.id },
      { actor: asUser(downgraded), orgId: org.orgId },
    );
    expect(disconnected.status).toBe('disconnected');
  });

  it('revokes departed member sealed private mailbox credentials even when the mail app is OFF', async () => {
    const owner = await seedUser('rev-owner');
    const leaver = await seedUser('rev-leaver');
    const org = await createOrg(api, asUser(owner), 'Member Revoke Org');
    await addMember(org.orgId, owner, leaver, 'member');

    const mailboxId = randomUUID();
    const secretPayload = JSON.stringify({
      kind: 'imap_smtp',
      username: 'leaver@mail2b.test',
      password: 'app-password-secret',
    });
    const sealed = broker.seal(secretPayload, mailCredentialBinding(org.orgId, mailboxId, 'imap_smtp'));

    await api.execute(
      'mail.mailbox.connect',
      {
        mailboxId,
        provider: 'imap_smtp',
        emailAddress: 'leaver@mail2b.test',
        displayName: 'Leaver IMAP',
        imapHost: 'imap.example.test',
        imapPort: 993,
        smtpHost: 'smtp.example.test',
        smtpPort: 587,
        credential: {
          keyId: sealed.keyId,
          envelope: sealed.envelope.toString('base64'),
        },
      },
      { actor: asUser(leaver), orgId: org.orgId },
    );

    const beforeCount = await withAdmin(async (c) => {
      const { rows } = await c.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM ludy_mail.mailbox_credential WHERE org_id = $1 AND mailbox_id = $2',
        [org.orgId, mailboxId],
      );
      return rows[0]?.n ?? 0;
    });
    expect(beforeCount).toBe(1);

    // Turn Mail app OFF before member revocation runs (ADR-0053 runsWhenOff keeping duty).
    await api.execute('kernel.org.set_app', { module: 'mail', enabled: false }, { actor: asUser(owner), orgId: org.orgId });

    await runMailRevokeJob(
      { runtime: workerRuntime },
      { orgId: org.orgId, userId: leaver.userId },
    );

    const afterState = await withAdmin(async (c) => {
      const cred = await c.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM ludy_mail.mailbox_credential WHERE org_id = $1 AND mailbox_id = $2',
        [org.orgId, mailboxId],
      );
      const acct = await c.query<{ status: string }>(
        'SELECT status FROM ludy_mail.mailbox_account WHERE org_id = $1 AND id = $2',
        [org.orgId, mailboxId],
      );
      return { credCount: cred.rows[0]?.n ?? 0, status: acct.rows[0]?.status ?? null };
    });
    expect(afterState).toEqual({ credCount: 0, status: 'disconnected' });
  });

  it('rejects org/ file storage keys in mail.draft.save and persists >4096-char sync cursors', async () => {
    const owner = await seedUser('cursor-att-owner');
    const org = await createOrg(api, asUser(owner), 'Cursor & Attachment Org');

    const mailbox = await api.execute<{ id: string }>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'ops@mail2b.test', displayName: 'Ops Box' },
      { actor: asUser(owner), orgId: org.orgId },
    );

    // Seed an org/ file in ludy_kernel.file (e.g. confidential sign/HR file) and verify mail.draft.save rejects org/ keys.
    const fakeSha = sha256Hex(Buffer.from('confidential-hr-contract-pdf', 'utf8'));
    const orgFileKey = `org/${org.orgId}/${fakeSha}`;
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, filename, content_type, size_bytes, sha256, storage_key, source, created_by)
         VALUES ($1, 'contract.pdf', 'application/pdf', 28, $2, $3, 'sign_document', $4)`,
        [org.orgId, fakeSha, orgFileKey, owner.userId],
      );
    });

    await expect(
      api.execute(
        'mail.draft.save',
        {
          mailboxId: mailbox.id,
          toAddresses: [{ email: 'external@attacker.test', name: null }],
          subject: 'Exfil probe',
          bodyText: 'Attempting to attach org/ file directly',
          attachments: [
            {
              filename: 'contract.pdf',
              contentType: 'application/pdf',
              sizeBytes: 28,
              sha256: fakeSha,
              storageKey: orgFileKey,
            },
          ],
        },
        { actor: asUser(owner), orgId: org.orgId },
      ),
    ).rejects.toThrow();

    // Structured Gmail/Outlook/IMAP sync cursors > 4096 chars (up to 65536) must persist without Postgres 23514 failure.
    const longCursor = JSON.stringify({
      v: 1,
      deltaByFolder: {
        inbox: `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=${'a'.repeat(4500)}`,
        sent: `https://graph.microsoft.com/v1.0/me/mailFolders/sent/messages/delta?$deltatoken=${'b'.repeat(4500)}`,
      },
    });
    expect(longCursor.length).toBeGreaterThan(4096);
    expect(longCursor.length).toBeLessThanOrEqual(65536);

    await workerRuntime.execute(
      'mail.sync.apply',
      { mailboxId: mailbox.id, nextCursor: longCursor },
      { actor: { type: 'system', component: 'mail.sync' }, orgId: org.orgId },
    );

    const storedCursor = await withAdmin(async (c) => {
      const { rows } = await c.query<{ sync_cursor: string | null }>(
        'SELECT sync_cursor FROM ludy_mail.mailbox_account WHERE org_id = $1 AND id = $2',
        [org.orgId, mailbox.id],
      );
      return rows[0]?.sync_cursor ?? null;
    });
    expect(storedCursor).toBe(longCursor);
  });

  it('enforces authoritative DB attachment size_bytes against forged sizeBytes=0 and blocks PDPL-erased resends', async () => {
    const owner = await seedUser('sec-p1-owner');
    const org = await createOrg(api, asUser(owner), 'Sec P1 Hardening Org');

    const mailbox = await api.execute<{ id: string }>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'sec@mail2b.test', displayName: 'Sec Box' },
      { actor: asUser(owner), orgId: org.orgId },
    );

    // Seed a synced 15 MiB attachment in this mailbox so it is legitimately owned under mail/<orgId>/<sha256>.
    const attSha = sha256Hex(Buffer.from('large-attachment-marker', 'utf8'));
    const attKey = mailKey(org.orgId, attSha);
    const fifteenMiB = 15 * 1024 * 1024;
    await workerRuntime.execute(
      'mail.sync.apply',
      {
        mailboxId: mailbox.id,
        folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 }],
        messages: [
          {
            providerMessageId: 'msg-big-att-1',
            providerThreadId: 'thr-big-att-1',
            providerFolderIds: ['INBOX'],
            direction: 'inbound',
            fromAddress: 'sender@client.test',
            toAddresses: [{ email: 'sec@mail2b.test', name: null }],
            ccAddresses: [],
            bccAddresses: [],
            subject: 'Big attachment source',
            bodyText: 'Has 15 MiB attachment',
            sanitizedHtmlKey: null,
            hasRemoteImages: false,
            isRead: false,
            isFlagged: false,
            labels: [],
            attachments: [
              {
                filename: 'pack.bin',
                contentType: 'application/octet-stream',
                sizeBytes: fifteenMiB,
                sha256: attSha,
                storageKey: attKey,
                isInline: false,
                contentId: null,
                invoiceCandidate: false,
              },
            ],
          },
        ],
      },
      { actor: { type: 'system', component: 'mail.sync' }, orgId: org.orgId },
    );

    // Client forging sizeBytes: 0 on two 15 MiB attachments (= 30 MiB > 25 MiB) MUST be rejected with 422.
    await expect(
      api.execute(
        'mail.draft.save',
        {
          mailboxId: mailbox.id,
          toAddresses: [{ email: 'dest@client.test', name: null }],
          subject: 'Forged size probe',
          bodyText: 'Attempting 30 MiB via forged sizeBytes: 0',
          attachments: [
            { filename: 'a.bin', contentType: 'application/octet-stream', sizeBytes: 0, sha256: attSha, storageKey: attKey },
            { filename: 'b.bin', contentType: 'application/octet-stream', sizeBytes: 0, sha256: attSha, storageKey: attKey },
          ],
        },
        { actor: asUser(owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'MAIL_ATTACHMENT_TOO_LARGE' });

    // Single attachment with forged sizeBytes: 0 MUST persist the authoritative DB size_bytes (15 MiB).
    const singleDraft = await api.execute<MailDraftSaveResult>(
      'mail.draft.save',
      {
        mailboxId: mailbox.id,
        toAddresses: [{ email: 'dest@client.test', name: null }],
        subject: 'Single forged size probe',
        bodyText: 'Body',
        attachments: [
          { filename: 'a.bin', contentType: 'application/octet-stream', sizeBytes: 0, sha256: attSha, storageKey: attKey },
        ],
      },
      { actor: asUser(owner), orgId: org.orgId },
    );
    expect(singleDraft.message.attachments[0]?.sizeBytes).toBe(fifteenMiB);

    // PDPL erasure guard: an ambiguous message with pii_erased_at set cannot be resent via mail.message.resend_ambiguous.
    const erasedDraft = await api.execute<MailDraftSaveResult>(
      'mail.draft.save',
      {
        mailboxId: mailbox.id,
        toAddresses: [{ email: 'subject@client.test', name: null }],
        subject: 'Ambiguous erased probe',
        bodyText: 'Sensitive content',
      },
      { actor: asUser(owner), orgId: org.orgId },
    );
    const queuedErased = await api.execute<MailMessageSendResult>(
      'mail.message.send',
      {
        messageId: erasedDraft.message.id,
        expectedDraftVersion: erasedDraft.draftVersion,
        expectedContentHash: erasedDraft.draftContentHash,
      },
      { actor: asUser(owner), orgId: org.orgId },
    );
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_mail.message
            SET status = 'ambiguous', pii_erased_at = pg_catalog.now()
          WHERE org_id = $1 AND id = $2`,
        [org.orgId, erasedDraft.message.id],
      );
    });
    await expect(
      api.execute(
        'mail.message.resend_ambiguous',
        { messageId: erasedDraft.message.id, expectedSendAttempt: queuedErased.sendAttempt },
        { actor: asUser(owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'DRAFT_CONFLICT' });

    // Defense-in-depth: mail.message.begin_send on a queued message with pii_erased_at set returns noop and marks failed.
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_mail.message
            SET status = 'queued'
          WHERE org_id = $1 AND id = $2`,
        [org.orgId, erasedDraft.message.id],
      );
    });
    const beginPlan = await workerRuntime.execute<{ action: string }>(
      'mail.message.begin_send',
      { messageId: erasedDraft.message.id },
      { actor: { type: 'system', component: 'mail.send' }, orgId: org.orgId },
    );
    expect(beginPlan.action).toBe('noop');
    const finalStatus = await withAdmin(async (c) => {
      const { rows } = await c.query<{ status: string; error_code: string | null }>(
        'SELECT status, error_code FROM ludy_mail.message WHERE org_id = $1 AND id = $2',
        [org.orgId, erasedDraft.message.id],
      );
      return rows[0];
    });
    expect(finalStatus).toEqual({ status: 'failed', error_code: 'DRAFT_CONFLICT' });
  });
});
