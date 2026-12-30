// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants of POST /api/mail/drafts/:messageId/attachments (#14033, Refs #13355): only someone who can write in
// the mailbox and edit the draft adds a file, nothing is stored for a refused one, the 25 MB total holds, and the bytes
// never become a ludy_kernel.file row.
// Part of the invariant suite: imports only package/app code under test and ./fixtures/*, never helpers outside test/invariant/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { MailDraftAttachResult, MailDraftSaveResult } from '@ludy/kernel-contract';
import { Runtime, mailKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { mailCommands, mailQueries } from '@ludy/mod-mail';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const JWT_SECRET = 'mail-draft-files-invariant-jwt-secret-0123456789';
const JWT_ISSUER = 'ludy-mail-files-inv';
const MB = 1024 * 1024;

interface UserAccount {
  subject: string;
  email: string;
  sessionId: string;
  userId: string;
  name: string;
}

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const bytes = this.blobs.get(key);
    if (!bytes) throw new Error('missing blob');
    return bytes;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('files of an email draft over HTTP (#14033)', () => {
  const dbName = `ludy_inv_mail_files_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const store = new MemoryStore();
  let adminUrl = '';
  let appPool: pg.Pool;
  let appDb: Db;
  let api: Runtime;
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

  async function seedUser(tag: string): Promise<UserAccount> {
    const subject = `sub-${tag}-${randomUUID()}`;
    const email = `${tag}-${randomUUID().slice(0, 8)}@mail-files.test`;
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

  const saveDraft = (orgId: string, who: UserAccount, mailboxId: string) =>
    api.execute<MailDraftSaveResult>(
      'mail.draft.save',
      { mailboxId, toAddresses: [{ email: 'khach@partner.example' }], subject: 'Báo giá', bodyText: 'Gửi anh' },
      { actor: asUser(who), orgId },
    );

  async function upload(
    slug: string,
    who: UserAccount,
    messageId: string,
    bytes: Uint8Array,
    opts: { version?: number | string; name?: string; headers?: Record<string, string> } = {},
  ) {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), opts.name ?? 'báo giá.pdf');
    const query = opts.version === undefined ? '' : `?draftVersion=${opts.version}`;
    const res = await app.request(`/api/mail/drafts/${messageId}/attachments${query}`, {
      method: 'POST',
      body: form,
      headers: { authorization: `Bearer ${await tokenFor(who)}`, 'x-ludy-org': slug, ...opts.headers },
    });
    const body = (await res.json().catch(() => null)) as { attachment?: MailDraftAttachResult; code?: string } | null;
    return { status: res.status, code: body?.code, result: body?.attachment };
  }

  const slugOf = (orgId: string) =>
    withAdmin(async (c) => (await c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId])).rows[0]!.slug);

  beforeAll(async () => {
    const root = createDbClient(ADMIN as string);
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    const ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, ids);
    const appUrl = new URL(adminUrl);
    appUrl.username = ids.role('app');
    appUrl.password = 'test-app-pw';
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 6 });
    appDb = createDb(appPool);
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register({
      commands: [...kernelCommands, ...mailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...mailQueries],
    });
    const config = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: JWT_ISSUER,
      AUTH_SESSION_CHECK: 'off',
    });
    app = createHttpApp({ config, runtime: api, store, authenticate: createAuthenticator(config, appDb), pool: appPool, aiEnabled: false });
  }, 300_000);

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const root = createDbClient(ADMIN);
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('attaches a 5 MB file, keeps the 25 MB total, and stores nothing for a refused file', async () => {
    const owner = await seedUser('files-owner');
    const { orgId } = await createOrg(api, asUser(owner), 'Mail Files');
    const slug = await slugOf(orgId);
    const mailbox = await api.execute<{ id: string }>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'files@mail-files.test', displayName: 'Files' },
      { actor: asUser(owner), orgId },
    );
    const draft = await saveDraft(orgId, owner, mailbox.id);
    const bytes = new Uint8Array(5 * MB).fill(7);

    const ok = await upload(slug, owner, draft.message.id, bytes, { version: draft.draftVersion });
    expect(ok.status, ok.code).toBe(201);
    expect(ok.result?.draftVersion).toBe(draft.draftVersion + 1);
    expect(ok.result?.attachment).toMatchObject({
      messageId: draft.message.id,
      filename: 'báo giá.pdf',
      contentType: 'application/pdf',
      sizeBytes: 5 * MB,
      sha256: sha256Hex(bytes),
      storageKey: mailKey(orgId, sha256Hex(bytes)),
    });
    expect([...store.blobs.keys()]).toEqual([mailKey(orgId, sha256Hex(bytes))]);
    const files = await withAdmin(async (c) => (await c.query('SELECT 1 FROM ludy_kernel.file WHERE org_id = $1', [orgId])).rowCount);
    expect(files).toBe(0);

    const small = new Uint8Array(100).fill(1);
    // The version before the first file, and one that is no number.
    expect(await upload(slug, owner, draft.message.id, small, { version: draft.draftVersion })).toMatchObject({ status: 409, code: 'DRAFT_CONFLICT' });
    expect(await upload(slug, owner, draft.message.id, small, { version: 'x' })).toMatchObject({ status: 422 });
    expect(await upload(slug, owner, 'not-an-id', small)).toMatchObject({ status: 422 });
    expect(await upload(slug, owner, randomUUID(), small)).toMatchObject({ status: 404 });
    expect(await upload(slug, owner, draft.message.id, small, { headers: { origin: 'https://evil.example' } })).toMatchObject({ status: 403 });

    // 21 MB on top of 5 MB goes over the total although the file alone is under the limit.
    expect(await upload(slug, owner, draft.message.id, new Uint8Array(21 * MB))).toMatchObject({ status: 413, code: 'MAIL_ATTACHMENT_TOO_LARGE' });
    expect(store.blobs.size).toBe(1);

    await api.execute('kernel.org.set_app', { module: 'mail', enabled: false }, { actor: asUser(owner), orgId });
    expect(await upload(slug, owner, draft.message.id, small)).toMatchObject({ status: 404 });
    expect(store.blobs.size).toBe(1);
  });

  it('refuses a viewer, a member without the mailbox, another org and the private draft of a colleague', async () => {
    const owner = await seedUser('acl-owner');
    const sender = await seedUser('acl-sender');
    const reader = await seedUser('acl-reader');
    const outsider = await seedUser('acl-outsider');
    const orgViewer = await seedUser('acl-viewer');
    const stranger = await seedUser('acl-stranger');
    const { orgId } = await createOrg(api, asUser(owner), 'Mail Files ACL');
    const other = await createOrg(api, asUser(stranger), 'Mail Files Other');
    const slug = await slugOf(orgId);
    for (const who of [sender, reader, outsider]) await addMember(orgId, owner, who, 'member');
    await addMember(orgId, owner, orgViewer, 'viewer');
    const shared = await api.execute<{ id: string }>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'sales@mail-files.test', displayName: 'Sales' },
      { actor: asUser(owner), orgId },
    );
    for (const [who, role] of [[sender, 'sender'], [reader, 'viewer']] as const) {
      await api.execute('mail.mailbox.member_set', { mailboxId: shared.id, userId: who.userId, role }, { actor: asUser(owner), orgId });
    }
    const draft = await saveDraft(orgId, sender, shared.id);
    const before = store.blobs.size;
    const bytes = new Uint8Array(64).fill(9);

    // A private draft of the sender: hidden from everybody else, the org owner included.
    for (const who of [owner, reader, outsider]) {
      expect(await upload(slug, who, draft.message.id, bytes), who.name).toMatchObject({ status: 404 });
    }
    expect(await upload(slug, orgViewer, draft.message.id, bytes)).toMatchObject({ status: 403 });
    expect(await upload(slug, stranger, draft.message.id, bytes)).not.toMatchObject({ status: 201 });
    expect(await upload(await slugOf(other.orgId), stranger, draft.message.id, bytes)).toMatchObject({ status: 404 });

    // Shared with the mailbox: a member who may only read it still cannot change it.
    await api.execute(
      'mail.draft.save',
      {
        mailboxId: shared.id,
        messageId: draft.message.id,
        expectedDraftVersion: draft.draftVersion,
        toAddresses: [{ email: 'khach@partner.example' }],
        subject: 'Báo giá',
        bodyText: 'Gửi anh',
        draftVisibility: 'shared',
      },
      { actor: asUser(sender), orgId },
    );
    expect(await upload(slug, reader, draft.message.id, bytes)).toMatchObject({ status: 403 });
    expect(await upload(slug, outsider, draft.message.id, bytes)).toMatchObject({ status: 404 });
    expect(store.blobs.size).toBe(before);
    expect(await upload(slug, sender, draft.message.id, bytes)).toMatchObject({ status: 201 });
  });
});
