// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 1 (#13414, Refs #13355, ADR-0071) isolation, RBAC, draft visibility,
// sealed-context closure, offboarding export, and org_purge verification on PostgreSQL 17.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import type { ExtractClient } from '@ludy/extract-contract';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, type ExportBatch } from '@ludy/kernel';
import type {
  MailAttachmentFinderItem,
  MailDraftDiscardResult,
  MailDraftSaveResult,
  MailFolderView,
  MailMailboxMemberView,
  MailMailboxView,
  MailSyncImapStateView,
  MailThreadDetailView,
  MailThreadListResult,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  LocalDiskStore,
  Runtime,
  generateVaultKey,
  mailKey,
  parseVaultKey,
  sha256Hex,
} from '@ludy/kernel-runtime';
import {
  LudyMailSandboxConnector,
  mailCredentialBinding,
  type LudyMailImapSmtpConnector,
  type WebmailSyncedRawMessage,
} from '@ludy/mail';
import { mailCommands, mailQueries } from '@ludy/mod-mail';
import { runMailSyncJob } from '../src/mail-worker.ts';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { TEST_MANIFESTS } from './manifests.ts';
import { contextToken } from './invariant/fixtures/context-token.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SEARCH_BACKFILL_MIGRATION = '20270613170000_ludy_mail_search_backfill.sql';
const suite = ADMIN ? describe : describe.skip;

const MAIL_TENANT_TABLES = [
  'ludy_mail.mailbox_account',
  'ludy_mail.mailbox_member',
  'ludy_mail.folder',
  'ludy_mail.thread',
  'ludy_mail.thread_folder',
  'ludy_mail.message',
  'ludy_mail.message_attachment',
  'ludy_mail.thread_link',
] as const;

suite('Ludy Mail Slice 1 isolation, shared RBAC, offboarding, and purge on PostgreSQL (#13414)', () => {
  const dbName = `ludy_test_mail_iso_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let api: Runtime;
  let worker: Runtime;
  let blobDir = '';
  let blobStore: LocalDiskStore;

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

  async function asTenantUser<T>(orgId: string, userId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    return withClient(appUrl, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
        return await fn(c);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
      }
    });
  }

  async function asTenantUserCommit<T>(orgId: string, userId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    return withClient(appUrl, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
        const out = await fn(c);
        await c.query('COMMIT');
        return out;
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    });
  }

  async function asSealed<T>(ctx: Record<string, unknown>, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    return withAdmin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SELECT ludy_kernel.ctx_write($1::jsonb)', [JSON.stringify(ctx)]);
        await c.query('SET LOCAL ROLE ludy_tenant');
        return await fn(c);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
      }
    });
  }

  async function newUser(label: string) {
    const tag = `${label}-${randomUUID().slice(0, 8)}`;
    const email = `${tag}@mail-iso.test`;
    const id = await upsertIdentity(appDb, { issuer: 'test', subject: tag, email, name: label });
    return { id, email };
  }

  async function addMember(orgId: string, ownerId: string, user: { id: string; email: string }, role: 'admin' | 'member' | 'viewer') {
    const { acceptPath } = await api.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId },
    );
    await api.executeOrgless('kernel.member.invite.accept', { token: acceptPath.split('#')[1] }, { actor: asUser(user.id) });
  }

  async function seedThreadAndMessage(
    orgId: string,
    mailboxId: string,
    opts: {
      subject: string;
      status?: 'received' | 'draft';
      draftVisibility?: 'author_only' | 'shared';
      draftAuthorUserId?: string | null;
      sanitizedHtmlKey?: string | null;
      attachmentStorageKey?: string | null;
    },
  ) {
    const folderId = randomUUID();
    const threadId = randomUUID();
    const messageId = randomUUID();
    const attachmentId = randomUUID();
    const linkId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_mail.folder (org_id, id, mailbox_id, kind, name, provider_folder_id, sort_order)
         VALUES ($1, $2, $3, 'inbox', 'Inbox', $4, 1)
         ON CONFLICT (org_id, mailbox_id, provider_folder_id) DO NOTHING`,
        [orgId, folderId, mailboxId, `seed-${folderId.slice(0, 8)}`],
      );
      await c.query(
        `INSERT INTO ludy_mail.thread (org_id, id, mailbox_id, provider_thread_id, subject, snippet, last_message_at)
         VALUES ($1, $2, $3, $4, $5, $6, now())`,
        [orgId, threadId, mailboxId, `thr-${threadId.slice(0, 8)}`, opts.subject, `snippet-${opts.subject}`],
      );
      await c.query(
        `INSERT INTO ludy_mail.thread_folder (org_id, mailbox_id, folder_id, thread_id, last_message_at)
         VALUES ($1, $2, $3, $4, now())`,
        [orgId, mailboxId, folderId, threadId],
      );
      await c.query(
        `INSERT INTO ludy_mail.message (
           org_id, id, mailbox_id, thread_id, folder_id, provider_message_id,
           direction, status, draft_visibility, draft_author_user_id,
           from_address, to_addresses, subject, body_text, sanitized_html_key, sent_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10,
           'sender@example.com', '["recipient@example.com"]'::jsonb, $11, $12, $13, now()
         )`,
        [
          orgId,
          messageId,
          mailboxId,
          threadId,
          folderId,
          `msg-${messageId.slice(0, 8)}`,
          opts.status === 'draft' ? 'outbound' : 'inbound',
          opts.status ?? 'received',
          opts.draftVisibility ?? 'author_only',
          opts.draftAuthorUserId ?? null,
          opts.subject,
          `Body for ${opts.subject}`,
          opts.sanitizedHtmlKey ?? null,
        ],
      );
      if (opts.attachmentStorageKey) {
        const sha = opts.attachmentStorageKey.split('/').at(-1) ?? sha256Hex(Buffer.from(opts.attachmentStorageKey));
        await c.query(
          `INSERT INTO ludy_mail.message_attachment (
             org_id, id, mailbox_id, message_id, filename, content_type, size_bytes, sha256, storage_key, is_inline
           ) VALUES ($1, $2, $3, $4, 'doc.pdf', 'application/pdf', 256, $5, $6, false)`,
          [orgId, attachmentId, mailboxId, messageId, sha, opts.attachmentStorageKey],
        );
      }
      await c.query(
        `INSERT INTO ludy_mail.thread_link (org_id, id, mailbox_id, thread_id, target_kind, target_id, created_by)
         VALUES ($1, $2, $3, $4, 'task', $5, $6)`,
        [orgId, linkId, mailboxId, threadId, randomUUID(), opts.draftAuthorUserId ?? randomUUID()],
      );
    });
    return { folderId, threadId, messageId, attachmentId, linkId };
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
    blobDir = await mkdtemp(join(tmpdir(), 'ludy-mail-iso-blobs-'));
    blobStore = new LocalDiskStore(blobDir);
    const defs = {
      commands: [...kernelCommands, ...mailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...mailQueries],
    };
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(defs);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...defs.commands, orgPurgeCommand({ store: blobStore })],
      queries: defs.queries,
    });
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (blobDir) await rm(blobDir, { recursive: true, force: true });
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces strict private mailbox isolation: owner, admin, and peers see 0 rows', async () => {
    const owner = await newUser('owner');
    const admin = await newUser('admin');
    const memberA = await newUser('member-a');
    const memberB = await newUser('member-b');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Mail Iso Org A');
    await addMember(orgId, owner.id, admin, 'admin');
    await addMember(orgId, owner.id, memberA, 'member');
    await addMember(orgId, owner.id, memberB, 'member');

    const privateBox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'member-a@example.com', displayName: 'Member A Inbox' },
      { actor: asUser(memberA.id), orgId },
    );
    expect(privateBox.scope).toBe('private');
    expect(privateBox.ownerUserId).toBe(memberA.id);
    expect(privateBox.callerRole).toBe('owner');

    const seeded = await seedThreadAndMessage(orgId, privateBox.id, { subject: 'Private salary discussion' });

    // Owner of the private mailbox sees their mailbox and seeded rows.
    const ownList = await api.query<{ mailboxes: MailMailboxView[] }>('mail.mailbox.list', {}, { actor: asUser(memberA.id), orgId });
    expect(ownList.mailboxes.map((m) => m.id)).toEqual([privateBox.id]);
    const ownMsgCount = await asTenantUser(orgId, memberA.id, async (c) => {
      const r = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_mail.message WHERE id = $1', [seeded.messageId]);
      return Number(r.rows[0]?.n ?? 0);
    });
    expect(ownMsgCount).toBe(1);

    // Org owner, org admin, and peer member B all read 0 rows across mailbox_account, folder, thread, message.
    for (const outsider of [owner, admin, memberB]) {
      const list = await api.query<{ mailboxes: MailMailboxView[] }>('mail.mailbox.list', {}, { actor: asUser(outsider.id), orgId });
      expect(list.mailboxes).toEqual([]);
      await expect(api.query('mail.mailbox.get', { mailboxId: privateBox.id }, { actor: asUser(outsider.id), orgId })).rejects.toMatchObject({ status: 404 });

      const directCounts = await asTenantUser(orgId, outsider.id, async (c) => {
        const res = await Promise.all([
          c.query('SELECT 1 FROM ludy_mail.mailbox_account WHERE id = $1', [privateBox.id]),
          c.query('SELECT 1 FROM ludy_mail.folder WHERE mailbox_id = $1', [privateBox.id]),
          c.query('SELECT 1 FROM ludy_mail.thread WHERE id = $1', [seeded.threadId]),
          c.query('SELECT 1 FROM ludy_mail.message WHERE id = $1', [seeded.messageId]),
        ]);
        return res.map((r) => r.rowCount);
      });
      expect(directCounts).toEqual([0, 0, 0, 0]);
    }
  });

  it('enforces shared mailbox RBAC, private-member trigger guard, last-manager guard, and author_only draft isolation', async () => {
    const owner = await newUser('owner-sh');
    const admin = await newUser('admin-sh');
    const manager = await newUser('mgr-sh');
    const sender = await newUser('sender-sh');
    const viewer = await newUser('viewer-sh');
    const nonMember = await newUser('outsider-sh');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Mail Shared Org');
    await addMember(orgId, owner.id, admin, 'admin');
    await addMember(orgId, owner.id, manager, 'member');
    await addMember(orgId, owner.id, sender, 'member');
    await addMember(orgId, owner.id, viewer, 'member');
    await addMember(orgId, owner.id, nonMember, 'member');

    // Non-admin cannot connect a shared mailbox.
    await expect(
      api.execute(
        'mail.mailbox.connect_shared',
        { provider: 'sandbox', emailAddress: 'support@example.com', displayName: 'Support' },
        { actor: asUser(sender.id), orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const sharedBox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'support@example.com', displayName: 'Support' },
      { actor: asUser(owner.id), orgId },
    );
    expect(sharedBox.scope).toBe('shared');
    expect(sharedBox.ownerUserId).toBeNull();
    expect(sharedBox.callerRole).toBe('manager');

    // Add manager, sender, and viewer.
    await api.execute('mail.mailbox.member_set', { mailboxId: sharedBox.id, userId: manager.id, role: 'manager' }, { actor: asUser(owner.id), orgId });
    await api.execute('mail.mailbox.member_set', { mailboxId: sharedBox.id, userId: sender.id, role: 'sender' }, { actor: asUser(owner.id), orgId });
    await api.execute('mail.mailbox.member_set', { mailboxId: sharedBox.id, userId: viewer.id, role: 'viewer' }, { actor: asUser(owner.id), orgId });

    // Remove owner from mailbox_member (allowed because owner is org admin) so manager is the sole manager.
    await api.execute('mail.mailbox.member_remove', { mailboxId: sharedBox.id, userId: owner.id }, { actor: asUser(owner.id), orgId });

    // Non-admin sole manager cannot demote or remove themselves (LAST_MANAGER 409).
    await expect(
      api.execute('mail.mailbox.member_set', { mailboxId: sharedBox.id, userId: manager.id, role: 'sender' }, { actor: asUser(manager.id), orgId }),
    ).rejects.toMatchObject({ status: 409, code: 'LAST_MANAGER' });
    await expect(
      api.execute('mail.mailbox.member_remove', { mailboxId: sharedBox.id, userId: manager.id }, { actor: asUser(manager.id), orgId }),
    ).rejects.toMatchObject({ status: 409, code: 'LAST_MANAGER' });

    // Sender cannot manage shared mailbox members.
    await expect(
      api.execute('mail.mailbox.member_set', { mailboxId: sharedBox.id, userId: nonMember.id, role: 'viewer' }, { actor: asUser(sender.id), orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Trigger rejects attaching a mailbox_member row to a private mailbox even at SQL level.
    const privateBox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'sender-priv@example.com', displayName: 'Sender Private' },
      { actor: asUser(sender.id), orgId },
    );
    await expect(
      withAdmin((c) =>
        c.query(
          `INSERT INTO ludy_mail.mailbox_member (org_id, mailbox_id, user_id, role, added_by)
           VALUES ($1, $2, $3, 'viewer', $3)`,
          [orgId, privateBox.id, viewer.id],
        ),
      ),
    ).rejects.toThrow(/MAILBOX_NOT_SHARED/);

    // Non-member sees 0 rows in shared mailbox; org admin sees mailbox metadata as org_admin.
    const outsiderList = await api.query<{ mailboxes: MailMailboxView[] }>('mail.mailbox.list', {}, { actor: asUser(nonMember.id), orgId });
    expect(outsiderList.mailboxes).toEqual([]);
    const adminView = await api.query<MailMailboxView>('mail.mailbox.get', { mailboxId: sharedBox.id }, { actor: asUser(admin.id), orgId });
    expect(adminView.callerRole).toBe('org_admin');
    const members = await api.query<{ members: MailMailboxMemberView[] }>('mail.mailbox.members', { mailboxId: sharedBox.id }, { actor: asUser(manager.id), orgId });
    expect(members.members.map((m) => [m.userId, m.role])).toEqual([
      [manager.id, 'manager'],
      [sender.id, 'sender'],
      [viewer.id, 'viewer'],
    ]);

    // Org viewer cannot be promoted to shared mailbox manager or sender.
    const orgViewer = await newUser('org-viewer-sh');
    await addMember(orgId, owner.id, orgViewer, 'viewer');
    await expect(
      api.execute('mail.mailbox.member_set', { mailboxId: sharedBox.id, userId: orgViewer.id, role: 'sender' }, { actor: asUser(owner.id), orgId }),
    ).rejects.toMatchObject({ status: 422, code: 'MAILBOX_ROLE_EXCEEDS_ORG_ROLE' });
    await api.execute('mail.mailbox.member_set', { mailboxId: sharedBox.id, userId: orgViewer.id, role: 'viewer' }, { actor: asUser(owner.id), orgId });

    // Author-only draft isolation (and draft attachment privacy) inside the shared mailbox.
    const draftAttKey = mailKey(orgId, sha256Hex(Buffer.from('secret-draft-attachment')));
    const draft = await seedThreadAndMessage(orgId, sharedBox.id, {
      subject: 'Private draft reply',
      status: 'draft',
      draftVisibility: 'author_only',
      draftAuthorUserId: sender.id,
      attachmentStorageKey: draftAttKey,
    });

    // Author sees their own author_only draft and attachment; viewer, manager, and nonMember see 0 rows.
    const readDraft = (uid: string) =>
      asTenantUser(orgId, uid, async (c) => ({
        msg: (await c.query('SELECT 1 FROM ludy_mail.message WHERE id = $1', [draft.messageId])).rowCount ?? 0,
        att: (await c.query('SELECT 1 FROM ludy_mail.message_attachment WHERE id = $1', [draft.attachmentId])).rowCount ?? 0,
      }));

    expect(await readDraft(sender.id)).toEqual({ msg: 1, att: 1 });
    expect(await readDraft(viewer.id)).toEqual({ msg: 0, att: 0 });
    expect(await readDraft(manager.id)).toEqual({ msg: 0, att: 0 });
    expect(await readDraft(nonMember.id)).toEqual({ msg: 0, att: 0 });

    // Promoting the draft to shared (committed!) makes both draft and attachment visible to shared members (still hidden from non-member).
    await asTenantUserCommit(orgId, sender.id, (c) =>
      c.query(`UPDATE ludy_mail.message SET draft_visibility = 'shared' WHERE org_id = $1 AND id = $2`, [orgId, draft.messageId]),
    );
    expect(await readDraft(viewer.id)).toEqual({ msg: 1, att: 1 });
    expect(await readDraft(manager.id)).toEqual({ msg: 1, att: 1 });
    expect(await readDraft(nonMember.id)).toEqual({ msg: 0, att: 0 });

    // RLS write guards: viewer cannot write/delete child rows or mailbox rows; sender cannot DELETE mailbox_account or hijack scope.
    await expect(
      asTenantUser(orgId, viewer.id, (c) =>
        c.query(
          `INSERT INTO ludy_mail.folder (org_id, mailbox_id, kind, name, provider_folder_id, sort_order)
           VALUES ($1, $2, 'custom', 'Rogue', 'rogue-1', 99)`,
          [orgId, sharedBox.id],
        ),
      ),
    ).rejects.toThrow();
    const viewerUpdated = await asTenantUser(orgId, viewer.id, (c) =>
      c.query(`UPDATE ludy_mail.message SET subject = 'tampered' WHERE org_id = $1 AND id = $2`, [orgId, draft.messageId]),
    );
    expect(viewerUpdated.rowCount).toBe(0);
    const senderDeletedAccount = await asTenantUser(orgId, sender.id, (c) =>
      c.query(`DELETE FROM ludy_mail.mailbox_account WHERE org_id = $1 AND id = $2`, [orgId, sharedBox.id]),
    );
    expect(senderDeletedAccount.rowCount).toBe(0);
    await expect(
      asTenantUser(orgId, manager.id, (c) =>
        c.query(`UPDATE ludy_mail.mailbox_account SET scope = 'private', owner_user_id = $3 WHERE org_id = $1 AND id = $2`, [orgId, sharedBox.id, manager.id]),
      ),
    ).rejects.toThrow(/MAILBOX_SCOPE_IMMUTABLE/);
  });

  it('lets only the owner of a private mailbox, or an admin or manager of a shared one, change its settings (#13645)', async () => {
    const owner = await newUser('owner-set');
    const manager = await newUser('mgr-set');
    const sender = await newUser('sender-set');
    const outsider = await newUser('outsider-set');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Mail Settings Org');
    await addMember(orgId, owner.id, manager, 'member');
    await addMember(orgId, owner.id, sender, 'member');
    await addMember(orgId, owner.id, outsider, 'member');
    const update = (userId: string, input: Record<string, unknown>) =>
      api.execute<MailMailboxView>('mail.mailbox.update', input, { actor: asUser(userId), orgId });

    // Private: a field left out keeps its value, and nobody else can change it, the org owner included.
    const connectPrivate = { provider: 'sandbox', emailAddress: 'sender-set@example.com', displayName: 'Sender' };
    const box = await api.execute<MailMailboxView>('mail.mailbox.connect', connectPrivate, { actor: asUser(sender.id), orgId });
    const signed = await update(sender.id, { mailboxId: box.id, signatureMarkdown: 'Best regards,\r\n  Sender\u0000' });
    expect(signed).toMatchObject({ displayName: 'Sender', signatureMarkdown: 'Best regards,\n  Sender', autoAiTriageEnabled: true, callerRole: 'owner' });
    expect(await update(sender.id, { mailboxId: box.id, autoAiTriageEnabled: false })).toMatchObject({
      signatureMarkdown: 'Best regards,\n  Sender',
      autoAiTriageEnabled: false,
    });
    await expect(update(owner.id, { mailboxId: box.id, displayName: 'Taken' })).rejects.toMatchObject({ status: 404 });
    await expect(update(sender.id, { mailboxId: box.id })).rejects.toThrow();

    // The audit row names the changed settings, never the signature itself.
    const audit = await withAdmin((c) =>
      c.query<{ row: string }>(`SELECT to_jsonb(a)::text AS row FROM ludy_kernel.audit_event a WHERE a.org_id = $1 AND a.command = 'mail.mailbox.update'`, [orgId]),
    );
    expect(audit.rows.length).toBeGreaterThanOrEqual(2);
    expect(audit.rows.some((r) => r.row.includes('Best regards'))).toBe(false);

    // Reconnecting without a signature keeps the saved one; an empty signature removes it.
    const again = await api.execute<MailMailboxView>('mail.mailbox.connect', connectPrivate, { actor: asUser(sender.id), orgId });
    expect(again).toMatchObject({ id: box.id, signatureMarkdown: 'Best regards,\n  Sender', autoAiTriageEnabled: false });
    expect((await update(sender.id, { mailboxId: box.id, signatureMarkdown: '' })).signatureMarkdown).toBe('');

    // Shared: a manager and an org admin may, a sender and an outsider may not.
    const shared = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'sales-set@example.com', displayName: 'Sales' },
      { actor: asUser(owner.id), orgId },
    );
    await api.execute('mail.mailbox.member_set', { mailboxId: shared.id, userId: manager.id, role: 'manager' }, { actor: asUser(owner.id), orgId });
    await api.execute('mail.mailbox.member_set', { mailboxId: shared.id, userId: sender.id, role: 'sender' }, { actor: asUser(owner.id), orgId });
    expect(await update(manager.id, { mailboxId: shared.id, displayName: 'Sales team' })).toMatchObject({ displayName: 'Sales team', callerRole: 'manager' });
    await expect(update(sender.id, { mailboxId: shared.id, displayName: 'Hijacked' })).rejects.toMatchObject({ status: 403 });
    await expect(update(outsider.id, { mailboxId: shared.id, displayName: 'Hijacked' })).rejects.toMatchObject({ status: 404 });
    await api.execute('mail.mailbox.member_remove', { mailboxId: shared.id, userId: owner.id }, { actor: asUser(owner.id), orgId });
    expect(await update(owner.id, { mailboxId: shared.id, signatureMarkdown: 'Sales' })).toMatchObject({
      displayName: 'Sales team',
      signatureMarkdown: 'Sales',
      callerRole: 'org_admin',
    });

    // A manager the org later made a viewer can no longer change it, and a disconnected mailbox is closed.
    await withAdmin((c) => c.query(`UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`, [orgId, manager.id]));
    await expect(update(manager.id, { mailboxId: shared.id, displayName: 'Late' })).rejects.toMatchObject({ status: 403 });
    await api.execute('mail.mailbox.disconnect', { mailboxId: shared.id }, { actor: asUser(owner.id), orgId });
    await expect(update(owner.id, { mailboxId: shared.id, displayName: 'Late' })).rejects.toMatchObject({ status: 404 });
  });

  it('discards one draft, keeps the conversation and never touches a draft the caller cannot see (#13741)', async () => {
    const owner = await newUser('owner-discard');
    const sender = await newUser('sender-discard');
    const reader = await newUser('reader-discard');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Discard Org');
    await addMember(orgId, owner.id, sender, 'member');
    await addMember(orgId, owner.id, reader, 'member');
    const shared = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'sales@example.com', displayName: 'Sales' },
      { actor: asUser(owner.id), orgId },
    );
    for (const [user, role] of [[sender, 'sender'], [reader, 'viewer']] as const) {
      await api.execute('mail.mailbox.member_set', { mailboxId: shared.id, userId: user.id, role }, { actor: asUser(owner.id), orgId });
    }
    const save = (userId: string, mailboxId: string, input: Record<string, unknown>) =>
      api.execute<MailDraftSaveResult>(
        'mail.draft.save',
        { mailboxId, toAddresses: [{ email: 'khach@partner.example' }], bodyText: 'Nội dung nháp', ...input },
        { actor: asUser(userId), orgId },
      );
    const discard = (userId: string, messageId: string, expectedDraftVersion = 1) =>
      api.execute<MailDraftDiscardResult>('mail.draft.discard', { messageId, expectedDraftVersion }, { actor: asUser(userId), orgId });
    const draftsOf = async (userId: string, mailboxId: string) => {
      const folders = await api.query<MailFolderView[]>('mail.folder.list', { mailboxId }, { actor: asUser(userId), orgId });
      const folderId = folders.find((f) => f.kind === 'drafts')!.id;
      const list = await api.query<MailThreadListResult>('mail.thread.list', { mailboxId, folderId }, { actor: asUser(userId), orgId });
      return list.items.map((item) => item.id);
    };
    const rows = (table: 'message' | 'thread', id: string) =>
      withAdmin(async (c) => (await c.query(`SELECT 1 FROM ludy_mail.${table} WHERE org_id = $1 AND id = $2`, [orgId, id])).rowCount);

    // Two members answer the same customer email. The Drafts folder shows the thread to each for their own draft.
    const seed = await seedThreadAndMessage(orgId, shared.id, { subject: 'Hỏi giá' });
    const mine = await save(owner.id, shared.id, { threadId: seed.threadId, subject: 'Re: Hỏi giá' });
    const theirs = await save(sender.id, shared.id, { threadId: seed.threadId, subject: 'Re: Hỏi giá' });
    expect(await draftsOf(owner.id, shared.id)).toEqual([seed.threadId]);
    expect(await draftsOf(reader.id, shared.id)).toEqual([]);

    // Not another member's private draft, not a received email, not a draft changed since.
    await expect(discard(owner.id, theirs.message.id)).rejects.toMatchObject({ code: 'MAIL_DRAFT_NOT_FOUND' });
    await expect(discard(owner.id, seed.messageId)).rejects.toMatchObject({ code: 'DRAFT_CONFLICT' });
    await expect(discard(owner.id, mine.message.id, 2)).rejects.toMatchObject({ code: 'DRAFT_CONFLICT' });
    expect(await rows('message', mine.message.id)).toBe(1);

    expect(await discard(owner.id, mine.message.id)).toEqual({
      messageId: mine.message.id,
      threadId: seed.threadId,
      threadEmptied: false,
      stillInDrafts: false,
    });
    const detail = await api.query<MailThreadDetailView>('mail.thread.get', { threadId: seed.threadId }, { actor: asUser(owner.id), orgId });
    expect(detail.messages.map((m) => m.id)).toEqual([seed.messageId]);
    expect(detail.thread).toMatchObject({ subject: 'Hỏi giá', messageCount: 1 });
    expect(detail.folderIds).toContain(seed.folderId);
    expect(await draftsOf(owner.id, shared.id)).toEqual([]);
    expect(await draftsOf(sender.id, shared.id)).toEqual([seed.threadId]);
    await expect(discard(owner.id, mine.message.id)).rejects.toMatchObject({ status: 404 });

    // A shared draft: a viewer of the mailbox cannot discard it. Once its author does, a colleague's hidden draft in
    // the same thread is still there and still theirs to open.
    const open = await save(owner.id, shared.id, { subject: 'Báo giá chung', draftVisibility: 'shared' });
    const hidden = await save(sender.id, shared.id, { threadId: open.threadId, subject: 'Ý kiến riêng' });
    await expect(discard(reader.id, open.message.id)).rejects.toMatchObject({ status: 404 });
    expect((await discard(owner.id, open.message.id)).threadEmptied).toBe(true);
    expect(await rows('message', hidden.message.id)).toBe(1);
    expect(await draftsOf(owner.id, shared.id)).toEqual([]);
    expect(await draftsOf(sender.id, shared.id)).toContain(open.threadId);
    // Underlying thread row is scrubbed in DB so discarded shared text never leaks (#13741, #13744).
    const rawScrubbed = await withAdmin(async (c) => {
      const r = await c.query(
        `SELECT subject, snippet, message_count, private_draft_author_user_id FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
        [orgId, open.threadId],
      );
      return r.rows[0] as { subject: string; snippet: string; message_count: number; private_draft_author_user_id: string | null };
    });
    expect(rawScrubbed).toEqual({ subject: '', snippet: '', message_count: 0, private_draft_author_user_id: null });
    // Caller with zero visible drafts sees a blank row; colleague with a surviving private draft sees their own metadata.
    const ownerBlank = await api.query<MailThreadDetailView>('mail.thread.get', { threadId: open.threadId }, { actor: asUser(owner.id), orgId });
    expect(ownerBlank.thread).toMatchObject({ subject: '', snippet: '', messageCount: 0, participants: [] });
    const scrubbed = await api.query<MailThreadDetailView>('mail.thread.get', { threadId: open.threadId }, { actor: asUser(sender.id), orgId });
    expect(scrubbed.thread).toMatchObject({ subject: 'Ý kiến riêng', snippet: 'Nội dung nháp', messageCount: 1 });
    // Neither a colleague's action on the blank thread nor a sync removes it while the hidden draft is there.
    const sync = () =>
      worker.execute('mail.sync.apply', { mailboxId: shared.id }, { actor: { type: 'system', component: 'mail.sync' }, orgId });
    await api.execute('mail.thread.mark_read', { threadId: open.threadId, read: true }, { actor: asUser(owner.id), orgId });
    await sync();
    expect(await rows('message', hidden.message.id)).toBe(1);
    // Sole surviving private draft is reconciled by sync so owner can no longer see the thread row (#13744).
    await expect(api.query<MailThreadDetailView>('mail.thread.get', { threadId: open.threadId }, { actor: asUser(owner.id), orgId })).rejects.toMatchObject({ status: 404 });
    expect((await discard(sender.id, hidden.message.id)).threadEmptied).toBe(true);
    expect(await draftsOf(sender.id, shared.id)).toEqual([seed.threadId]);
    await sync();
    expect(await rows('thread', open.threadId)).toBe(0);

    // Taking a shared draft back in a draft-only thread keeps it visible to a colleague with their own private draft,
    // without leaking the taken-back draft's text (#13989).
    const narrowed = await save(owner.id, shared.id, { subject: 'Nháp chung', bodyText: 'Nội dung chung ban đầu', draftVisibility: 'shared' });
    const inside = await save(sender.id, shared.id, { threadId: narrowed.threadId, subject: 'Góp ý', bodyText: 'Góp ý của đồng nghiệp' });
    const madePrivate = await save(owner.id, shared.id, {
      messageId: narrowed.message.id,
      subject: 'Nháp chung bí mật',
      bodyText: 'Nội dung bí mật riêng',
      draftVisibility: 'author_only',
    });
    const privateSha = sha256Hex(Buffer.from('private-draft-file'));
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_mail.message_attachment (org_id, mailbox_id, message_id, filename, content_type, size_bytes, sha256, storage_key, is_inline)
         VALUES ($1, $2, $3, 'mat.pdf', 'application/pdf', 128, $4, $5, false)`,
        [orgId, shared.id, madePrivate.message.id, privateSha, mailKey(orgId, privateSha)],
      ),
    );
    expect(await draftsOf(sender.id, shared.id)).toContain(narrowed.threadId);
    expect(await draftsOf(owner.id, shared.id)).toContain(narrowed.threadId);
    expect(await draftsOf(reader.id, shared.id)).not.toContain(narrowed.threadId);
    // mail.thread.list rebuilds subject/snippet/hasAttachments strictly from each viewer's visible drafts (#14074).
    const draftsFolderId = (await api.query<MailFolderView[]>('mail.folder.list', { mailboxId: shared.id }, { actor: asUser(owner.id), orgId })).find(
      (f) => f.kind === 'drafts',
    )!.id;
    const ownerDraftRow = (
      await api.query<MailThreadListResult>('mail.thread.list', { mailboxId: shared.id, folderId: draftsFolderId }, { actor: asUser(owner.id), orgId })
    ).items.find((item) => item.id === narrowed.threadId)!;
    expect(ownerDraftRow).toMatchObject({ subject: 'Nháp chung bí mật', snippet: 'Nội dung bí mật riêng', hasAttachments: true });
    const ownerAttDrafts = await api.query<MailThreadListResult>(
      'mail.thread.list',
      { mailboxId: shared.id, folderId: draftsFolderId, attachmentsOnly: true },
      { actor: asUser(owner.id), orgId },
    );
    expect(ownerAttDrafts.items.map((item) => item.id)).toContain(narrowed.threadId);
    const senderDraftRow = (
      await api.query<MailThreadListResult>('mail.thread.list', { mailboxId: shared.id, folderId: draftsFolderId }, { actor: asUser(sender.id), orgId })
    ).items.find((item) => item.id === narrowed.threadId)!;
    expect(senderDraftRow).toMatchObject({ subject: 'Góp ý', snippet: 'Góp ý của đồng nghiệp', hasAttachments: false });
    const senderAttDrafts = await api.query<MailThreadListResult>(
      'mail.thread.list',
      { mailboxId: shared.id, folderId: draftsFolderId, attachmentsOnly: true },
      { actor: asUser(sender.id), orgId },
    );
    expect(senderAttDrafts.items.map((item) => item.id)).not.toContain(narrowed.threadId);
    const readerAttDrafts = await api.query<MailThreadListResult>(
      'mail.thread.list',
      { mailboxId: shared.id, folderId: draftsFolderId, attachmentsOnly: true },
      { actor: asUser(reader.id), orgId },
    );
    expect(readerAttDrafts.items.map((item) => item.id)).not.toContain(narrowed.threadId);
    const hiddenView = await api.query<MailThreadDetailView>('mail.thread.get', { threadId: narrowed.threadId }, { actor: asUser(sender.id), orgId });
    expect(hiddenView.thread).toMatchObject({ subject: 'Góp ý', snippet: 'Góp ý của đồng nghiệp', messageCount: 1 });
    expect(hiddenView.messages.map((m) => m.id)).toEqual([inside.message.id]);
    const readerHiddenView = await api.query<MailThreadDetailView>('mail.thread.get', { threadId: narrowed.threadId }, { actor: asUser(reader.id), orgId });
    expect(readerHiddenView.thread).toMatchObject({ subject: '', snippet: '', messageCount: 0, participants: [] });
    // A follow-up autosave or mark_read by either member must keep the thread reachable and preserve a star set after take-back.
    await api.execute('mail.thread.set_flagged', { threadId: narrowed.threadId, flagged: true }, { actor: asUser(owner.id), orgId });
    const resaved = await save(owner.id, shared.id, {
      messageId: narrowed.message.id,
      subject: 'Nháp chung bí mật 2',
      draftVisibility: 'author_only',
      expectedDraftVersion: madePrivate.draftVersion,
    });
    expect(await draftsOf(sender.id, shared.id)).toContain(narrowed.threadId);
    expect(await draftsOf(owner.id, shared.id)).toContain(narrowed.threadId);
    const afterResave = await api.query<MailThreadDetailView>('mail.thread.get', { threadId: narrowed.threadId }, { actor: asUser(owner.id), orgId });
    expect(afterResave.thread.isFlagged).toBe(true);
    // A starred scrubbed draft-only thread must not appear as a blank row in a viewer's Starred list (#13989).
    const readerStarred = await api.query<MailThreadListResult>(
      'mail.thread.list',
      { mailboxId: shared.id, folder: 'starred' },
      { actor: asUser(reader.id), orgId },
    );
    expect(readerStarred.items.map((item) => item.id)).not.toContain(narrowed.threadId);
    const readerFlagged = await api.query<MailThreadListResult>(
      'mail.thread.list',
      { mailboxId: shared.id, flaggedOnly: true },
      { actor: asUser(reader.id), orgId },
    );
    expect(readerFlagged.items.map((item) => item.id)).not.toContain(narrowed.threadId);
    await api.execute('mail.thread.mark_read', { threadId: narrowed.threadId, read: true }, { actor: asUser(owner.id), orgId });
    await api.execute('mail.thread.mark_read', { threadId: narrowed.threadId, read: true }, { actor: asUser(sender.id), orgId });
    expect(await draftsOf(sender.id, shared.id)).toContain(narrowed.threadId);
    expect(await draftsOf(owner.id, shared.id)).toContain(narrowed.threadId);
    expect((await discard(owner.id, narrowed.message.id, resaved.draftVersion)).threadEmptied).toBe(true);
    expect(await rows('message', inside.message.id)).toBe(1);
    expect(await draftsOf(sender.id, shared.id)).toContain(narrowed.threadId);

    // The caller keeps a private draft of their own in the thread: it is not claimed as theirs alone.
    const both = await save(owner.id, shared.id, { subject: 'Bản chung', draftVisibility: 'shared' });
    const ownPrivate = await save(owner.id, shared.id, { threadId: both.threadId, subject: 'Bản riêng' });
    const colleague = await save(sender.id, shared.id, { threadId: both.threadId, subject: 'Bản của đồng nghiệp' });
    expect((await discard(owner.id, both.message.id)).threadEmptied).toBe(false);
    expect(await draftsOf(sender.id, shared.id)).toContain(both.threadId);
    await discard(owner.id, ownPrivate.message.id);
    expect(await rows('message', colleague.message.id)).toBe(1);
    expect(await draftsOf(sender.id, shared.id)).toContain(both.threadId);

    // A new email in a private mailbox goes with its empty conversation.
    const privateBox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'toi@example.com', displayName: 'Tôi' },
      { actor: asUser(owner.id), orgId },
    );
    const fresh = await save(owner.id, privateBox.id, { subject: 'Thư mới' });
    await expect(discard(sender.id, fresh.message.id)).rejects.toMatchObject({ status: 404 });
    expect((await discard(owner.id, fresh.message.id)).threadEmptied).toBe(true);
    expect(await rows('thread', fresh.threadId)).toBe(0);

    // An email already handed to the send queue is not a draft any more.
    const queued = await save(owner.id, privateBox.id, { subject: 'Gửi đi' });
    await api.execute(
      'mail.message.send',
      { messageId: queued.message.id, expectedDraftVersion: queued.draftVersion, expectedContentHash: queued.draftContentHash },
      { actor: asUser(owner.id), orgId },
    );
    await expect(discard(owner.id, queued.message.id)).rejects.toMatchObject({ code: 'DRAFT_CONFLICT' });
    expect(await rows('message', queued.message.id)).toBe(1);
  });

  it('preserves colleague private draft metadata and alternate Drafts folders on discard (#13744)', async () => {
    const owner = await newUser('owner-alt-drafts');
    const sender = await newUser('sender-alt-drafts');
    const colleague = await newUser('colleague-alt-drafts');
    const reader = await newUser('reader-alt-drafts');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Alt Drafts Org');
    await addMember(orgId, owner.id, sender, 'member');
    await addMember(orgId, owner.id, colleague, 'member');
    await addMember(orgId, owner.id, reader, 'member');
    const shared = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'alt@example.com', displayName: 'Alt Sales' },
      { actor: asUser(owner.id), orgId },
    );
    for (const [user, role] of [[sender, 'sender'], [colleague, 'sender'], [reader, 'viewer']] as const) {
      await api.execute('mail.mailbox.member_set', { mailboxId: shared.id, userId: user.id, role }, { actor: asUser(owner.id), orgId });
    }
    const foldersBefore = await api.query<MailFolderView[]>('mail.folder.list', { mailboxId: shared.id }, { actor: asUser(owner.id), orgId });
    const draftsA = foldersBefore.find((f) => f.kind === 'drafts')!.id;

    // Seed a second provider Drafts folder and a custom label folder.
    const { draftsB, labelC } = await withAdmin(async (c) => {
      const bRes = await c.query<{ id: string }>(
        `INSERT INTO ludy_mail.folder (org_id, mailbox_id, kind, name, provider_folder_id, sort_order)
         VALUES ($1, $2, 'drafts', 'Provider Drafts', '[Gmail]/Drafts', 35)
         RETURNING id`,
        [orgId, shared.id],
      );
      const lRes = await c.query<{ id: string }>(
        `INSERT INTO ludy_mail.folder (org_id, mailbox_id, kind, name, provider_folder_id, sort_order)
         VALUES ($1, $2, 'custom', 'VIP', 'Label_VIP', 50)
         RETURNING id`,
        [orgId, shared.id],
      );
      return { draftsB: bRes.rows[0]!.id, labelC: lRes.rows[0]!.id };
    });

    const save = (userId: string, input: Record<string, unknown>) =>
      api.execute<MailDraftSaveResult>(
        'mail.draft.save',
        { mailboxId: shared.id, toAddresses: [{ email: 'khach@partner.example' }], ...input },
        { actor: asUser(userId), orgId },
      );
    const discard = (userId: string, messageId: string, expectedDraftVersion = 1) =>
      api.execute<MailDraftDiscardResult>('mail.draft.discard', { messageId, expectedDraftVersion }, { actor: asUser(userId), orgId });
    const sync = () =>
      worker.execute('mail.sync.apply', { mailboxId: shared.id }, { actor: { type: 'system', component: 'mail.sync' }, orgId });
    const listFolder = (userId: string, folderId: string) =>
      api.query<MailThreadListResult>('mail.thread.list', { mailboxId: shared.id, folderId }, { actor: asUser(userId), orgId });
    const threadFolders = (threadId: string) =>
      withAdmin(async (c) =>
        (
          await c.query<{ folder_id: string }>(
            `SELECT folder_id FROM ludy_mail.thread_folder WHERE org_id = $1 AND mailbox_id = $2 AND thread_id = $3`,
            [orgId, shared.id, threadId],
          )
        ).rows.map((r) => r.folder_id),
      );

    // Owner creates a shared draft in draftsA (also tagged with custom labelC).
    // Two colleagues create author_only drafts in the same thread, housed in alternate draftsB.
    const sharedDraft = await save(owner.id, {
      subject: 'Báo giá A',
      bodyText: 'Nội dung chung A',
      draftVisibility: 'shared',
    });
    expect(sharedDraft.message.folderId).toBe(draftsA);
    const senderDraft = await save(sender.id, {
      threadId: sharedDraft.threadId,
      subject: 'Ghi chú B',
      bodyText: 'Riêng tư B',
      draftVisibility: 'author_only',
    });
    const colleagueDraft = await save(colleague.id, {
      threadId: sharedDraft.threadId,
      subject: 'Ghi chú C',
      bodyText: 'Riêng tư C',
      draftVisibility: 'author_only',
    });
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_mail.message SET folder_id = $1 WHERE org_id = $2 AND id = ANY($3::uuid[])`,
        [draftsB, orgId, [senderDraft.message.id, colleagueDraft.message.id]],
      );
      await c.query(
        `INSERT INTO ludy_mail.thread_folder (org_id, mailbox_id, folder_id, thread_id, last_message_at)
         VALUES ($1, $2, $3, $4, now()), ($1, $2, $5, $4, now())
         ON CONFLICT DO NOTHING`,
        [orgId, shared.id, draftsB, sharedDraft.threadId, labelC],
      );
    });

    // Discarding owner's shared draft in draftsA drops custom labelC but preserves both draftsA and draftsB.
    expect((await discard(owner.id, sharedDraft.message.id)).threadEmptied).toBe(true);
    const keptFolders = await threadFolders(sharedDraft.threadId);
    expect(keptFolders).toContain(draftsA);
    expect(keptFolders).toContain(draftsB);
    expect(keptFolders).not.toContain(labelC);

    // Underlying thread row is scrubbed (zero leaked text from shared draft A).
    const rawAfterDiscard = await withAdmin(async (c) => {
      const r = await c.query(
        `SELECT subject, snippet, message_count, private_draft_author_user_id FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
        [orgId, sharedDraft.threadId],
      );
      return r.rows[0] as { subject: string; snippet: string; message_count: number; private_draft_author_user_id: string | null };
    });
    expect(rawAfterDiscard).toEqual({ subject: '', snippet: '', message_count: 0, private_draft_author_user_id: null });

    // Both colleagues still see their thread in alternate draftsB with their own metadata only.
    const senderList = await listFolder(sender.id, draftsB);
    expect(senderList.items.find((i) => i.id === sharedDraft.threadId)).toMatchObject({
      subject: 'Ghi chú B',
      snippet: 'Riêng tư B',
      messageCount: 1,
    });
    const colleagueList = await listFolder(colleague.id, draftsB);
    expect(colleagueList.items.find((i) => i.id === sharedDraft.threadId)).toMatchObject({
      subject: 'Ghi chú C',
      snippet: 'Riêng tư C',
      messageCount: 1,
    });
    expect((await listFolder(owner.id, draftsA)).items.map((i) => i.id)).not.toContain(sharedDraft.threadId);
    expect((await listFolder(owner.id, draftsB)).items.map((i) => i.id)).not.toContain(sharedDraft.threadId);
    expect((await listFolder(reader.id, draftsB)).items.map((i) => i.id)).not.toContain(sharedDraft.threadId);

    // thread.get also rebuilds each author's own metadata and leaks nothing to owner.
    const senderDetail = await api.query<MailThreadDetailView>('mail.thread.get', { threadId: sharedDraft.threadId }, { actor: asUser(sender.id), orgId });
    expect(senderDetail.thread).toMatchObject({ subject: 'Ghi chú B', snippet: 'Riêng tư B', messageCount: 1 });
    const colleagueDetail = await api.query<MailThreadDetailView>('mail.thread.get', { threadId: sharedDraft.threadId }, { actor: asUser(colleague.id), orgId });
    expect(colleagueDetail.thread).toMatchObject({ subject: 'Ghi chú C', snippet: 'Riêng tư C', messageCount: 1 });
    const ownerDetail = await api.query<MailThreadDetailView>('mail.thread.get', { threadId: sharedDraft.threadId }, { actor: asUser(owner.id), orgId });
    expect(ownerDetail.thread).toMatchObject({ subject: '', snippet: '', messageCount: 0, participants: [] });

    // Sync with two surviving private-draft authors must keep private_draft_author_user_id NULL so neither author is hidden.
    await sync();
    const rawAfterMultiSync = await withAdmin(async (c) => {
      const r = await c.query(
        `SELECT subject, message_count, private_draft_author_user_id FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
        [orgId, sharedDraft.threadId],
      );
      return r.rows[0] as { subject: string; message_count: number; private_draft_author_user_id: string | null };
    });
    expect(rawAfterMultiSync).toEqual({ subject: '', message_count: 0, private_draft_author_user_id: null });
    expect((await listFolder(sender.id, draftsB)).items.find((i) => i.id === sharedDraft.threadId)).toMatchObject({
      subject: 'Ghi chú B',
      snippet: 'Riêng tư B',
      messageCount: 1,
    });
    expect((await listFolder(colleague.id, draftsB)).items.find((i) => i.id === sharedDraft.threadId)).toMatchObject({
      subject: 'Ghi chú C',
      snippet: 'Riêng tư C',
      messageCount: 1,
    });

    // Once only sender's private draft remains, sync reconciles the thread row to sender alone.
    expect((await discard(colleague.id, colleagueDraft.message.id)).threadEmptied).toBe(true);
    await sync();
    const rawAfterSingleSync = await withAdmin(async (c) => {
      const r = await c.query(
        `SELECT subject, snippet, message_count, private_draft_author_user_id FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
        [orgId, sharedDraft.threadId],
      );
      return r.rows[0] as { subject: string; snippet: string; message_count: number; private_draft_author_user_id: string | null };
    });
    expect(rawAfterSingleSync).toEqual({
      subject: 'Ghi chú B',
      snippet: 'Riêng tư B',
      message_count: 1,
      private_draft_author_user_id: sender.id,
    });
    expect((await listFolder(sender.id, draftsB)).items.map((i) => i.id)).toContain(sharedDraft.threadId);
    await expect(api.query<MailThreadDetailView>('mail.thread.get', { threadId: sharedDraft.threadId }, { actor: asUser(owner.id), orgId })).rejects.toMatchObject({ status: 404 });

    // Discarding the last private draft followed by sync cleans up the thread and all Drafts links.
    expect((await discard(sender.id, senderDraft.message.id)).threadEmptied).toBe(true);
    await sync();
    expect(
      await withAdmin(async (c) =>
        (await c.query(`SELECT 1 FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`, [orgId, sharedDraft.threadId])).rowCount,
      ),
    ).toBe(0);
    expect(await threadFolders(sharedDraft.threadId)).toEqual([]);
  });

  it('keeps a sent email in its conversation when its copy is synced from the Sent folder (#13942)', async () => {
    const owner = await newUser('owner-sent-copy');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Sent Copy Org');
    const box = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'toi@example.com', displayName: 'Tôi' },
      { actor: asUser(owner.id), orgId },
    );
    const draft = await api.execute<MailDraftSaveResult>(
      'mail.draft.save',
      { mailboxId: box.id, toAddresses: [{ email: 'khach@other.test' }], subject: 'Báo giá', bodyText: 'Chào anh' },
      { actor: asUser(owner.id), orgId },
    );
    await api.execute(
      'mail.message.send',
      { messageId: draft.message.id, expectedDraftVersion: draft.draftVersion, expectedContentHash: draft.draftContentHash },
      { actor: asUser(owner.id), orgId },
    );
    const system = { actor: { type: 'system' as const, component: 'mail.send' }, orgId };
    const plan = await worker.execute<{ rfcMessageId: string | null }>('mail.message.begin_send', { messageId: draft.message.id }, system);

    // The copy arrives with a conversation id Ludy does not know and with References to an email of another
    // conversation, before the outcome is recorded.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [{ providerFolderId: 'Sent', name: 'Sent', kind: 'sent', sortOrder: 20 }],
        messages: [
          {
            providerMessageId: 'imap:Sent:9:2',
            providerThreadId: 'imap-msg:older@example.com',
            providerFolderIds: ['Sent'],
            providerUid: 2,
            rfcMessageId: '<older@example.com>',
            direction: 'outbound',
            fromAddress: 'toi@example.com',
            fromName: null,
            toAddresses: [{ email: 'khach@other.test', name: null }],
            ccAddresses: [],
            bccAddresses: [],
            subject: 'Thư cũ',
            bodyText: 'Chào anh',
            isRead: true,
            isFlagged: false,
            labels: [],
            sentAt: new Date(Date.UTC(2026, 10, 1, 8)).toISOString(),
            attachments: [],
          },
          {
            providerMessageId: 'imap:Sent:9:3',
            providerThreadId: 'imap-msg:unknown@example.com',
            providerFolderIds: ['Sent'],
            providerUid: 3,
            rfcMessageId: plan.rfcMessageId,
            referencesIds: ['<older@example.com>'],
            direction: 'outbound',
            fromAddress: 'toi@example.com',
            fromName: null,
            toAddresses: [{ email: 'khach@other.test', name: null }],
            ccAddresses: [],
            bccAddresses: [],
            subject: 'Báo giá',
            bodyText: 'Chào anh',
            isRead: true,
            isFlagged: false,
            labels: [],
            sentAt: new Date(Date.UTC(2026, 11, 1, 8)).toISOString(),
            attachments: [],
          },
        ],
      },
      { actor: { type: 'system', component: 'mail.sync' }, orgId },
    );
    const stored = await withAdmin((c) =>
      c.query<{ id: string; thread_id: string; status: string }>(
        'SELECT id, thread_id, status FROM ludy_mail.message WHERE org_id = $1 AND mailbox_id = $2 AND rfc_message_id = $3',
        [orgId, box.id, plan.rfcMessageId],
      ),
    );
    expect(stored.rows).toEqual([{ id: draft.message.id, thread_id: draft.threadId, status: 'sent' }]);
  });

  it('dedupes Sent copies across folders and >250 UIDs, promotes aliases on kept delete without PDPL resurrection, and preserves stored HTML on headers-only sync (#13943)', async () => {
    const owner = await newUser('owner-sent-dedupe');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Sent Dedupe Org');
    const box = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'toi@example.com', displayName: 'Tôi' },
      { actor: asUser(owner.id), orgId },
    );
    const htmlKey = mailKey(orgId, sha256Hex(Buffer.from('<p>Báo giá chi tiết</p>', 'utf8')));
    const draft = await api.execute<MailDraftSaveResult>(
      'mail.draft.save',
      {
        mailboxId: box.id,
        toAddresses: [{ email: 'khach@other.test' }],
        subject: 'Báo giá lớn',
        bodyText: 'Chào anh',
      },
      { actor: asUser(owner.id), orgId },
    );
    await api.execute(
      'mail.message.send',
      { messageId: draft.message.id, expectedDraftVersion: draft.draftVersion, expectedContentHash: draft.draftContentHash },
      { actor: asUser(owner.id), orgId },
    );
    const sendSys = { actor: { type: 'system' as const, component: 'mail.send' }, orgId };
    const plan = await worker.execute<{ rfcMessageId: string | null; externalCallKey: string | null }>(
      'mail.message.begin_send',
      { messageId: draft.message.id },
      sendSys,
    );
    await worker.execute(
      'mail.message.record_send',
      {
        messageId: draft.message.id,
        externalCallKey: plan.externalCallKey!,
        outcome: 'sent',
        providerMessageId: 'smtp-msg-13943',
        providerThreadId: `imap-msg:${plan.rfcMessageId}`,
        sentAt: new Date(Date.UTC(2026, 11, 1, 8)).toISOString(),
      },
      sendSys,
    );
    await withAdmin((c) =>
      c.query(
        'UPDATE ludy_mail.message SET sanitized_html_key = $3, has_remote_images = true WHERE org_id = $1 AND id = $2',
        [orgId, draft.message.id, htmlKey],
      ),
    );

    const syncSys = { actor: { type: 'system' as const, component: 'mail.sync' }, orgId };
    const makeSentCopy = (
      folder: string,
      uidv: number,
      uid: number,
      sanitizedHtmlKey: string | null,
      hasRemoteImages: boolean,
    ) => ({
      providerMessageId: `imap:${folder}:${uidv}:${uid}`,
      providerThreadId: `imap-msg:${plan.rfcMessageId}`,
      providerFolderIds: [folder],
      providerUid: uid,
      rfcMessageId: plan.rfcMessageId,
      direction: 'outbound' as const,
      fromAddress: 'toi@example.com',
      fromName: null,
      toAddresses: [{ email: 'khach@other.test', name: null }],
      ccAddresses: [],
      bccAddresses: [],
      subject: 'Báo giá lớn',
      bodyText: '[Message body omitted: exceeded 25 MiB IMAP sync size limit (28000000 bytes)]',
      sanitizedHtmlKey,
      hasRemoteImages,
      isRead: true,
      isFlagged: false,
      labels: [],
      sentAt: new Date(Date.UTC(2026, 11, 1, 8)).toISOString(),
      attachments: [],
    });

    // Sync 1 receives UID 3 in Sent (headers-only stub, no HTML), duplicate UID 4 in Sent,
    // and cross-folder duplicate UID 7 in Sent Items.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [
          { providerFolderId: 'Sent', name: 'Sent', kind: 'sent', sortOrder: 20, imapUidvalidity: 9 },
          { providerFolderId: 'Sent Items', name: 'Sent Items', kind: 'sent', sortOrder: 21, imapUidvalidity: 12 },
        ],
        messages: [
          makeSentCopy('Sent', 9, 3, null, false),
          makeSentCopy('Sent', 9, 4, null, false),
          makeSentCopy('Sent Items', 12, 7, null, false),
        ],
      },
      syncSys,
    );

    const afterFirst = await withAdmin((c) =>
      c.query<{
        id: string;
        provider_message_id: string;
        provider_uid: string;
        sanitized_html_key: string | null;
        has_remote_images: boolean;
      }>(
        'SELECT id, provider_message_id, provider_uid, sanitized_html_key, has_remote_images FROM ludy_mail.message WHERE org_id = $1 AND mailbox_id = $2 AND rfc_message_id = $3',
        [orgId, box.id, plan.rfcMessageId],
      ),
    );
    expect(afterFirst.rows).toEqual([
      {
        id: draft.message.id,
        provider_message_id: 'imap:Sent:9:3',
        provider_uid: '3',
        sanitized_html_key: htmlKey,
        has_remote_images: true,
      },
    ]);

    // Both duplicate UIDs (same folder and cross-folder) are reported in mail.sync.imap_state knownUids.
    const state1 = await worker.query<{
      folders: Array<{ providerFolderId: string; knownUids: number[] }>;
    }>('mail.sync.imap_state', { mailboxId: box.id }, syncSys);
    expect(state1.folders.find((f) => f.providerFolderId === 'Sent')?.knownUids.sort((a, b) => a - b)).toEqual([3, 4]);
    expect(state1.folders.find((f) => f.providerFolderId === 'Sent Items')?.knownUids).toEqual([7]);

    // Over 250 duplicate UIDs in Sent stay in knownUids without cursor truncation.
    const sentFolderRow = await withAdmin((c) =>
      c.query<{ id: string }>('SELECT id FROM ludy_mail.folder WHERE org_id = $1 AND mailbox_id = $2 AND provider_folder_id = $3', [
        orgId,
        box.id,
        'Sent',
      ]),
    );
    const sentFolderId = sentFolderRow.rows[0]!.id;
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_mail.imap_duplicate_uid (org_id, mailbox_id, folder_id, duplicate_uid, kept_folder_id, kept_uid)
         SELECT $1, $2, $3, gs, $3, 3 FROM generate_series(101, 360) AS gs`,
        [orgId, box.id, sentFolderId],
      ),
    );
    const stateMany = await worker.query<{
      folders: Array<{ providerFolderId: string; knownUids: number[] }>;
    }>('mail.sync.imap_state', { mailboxId: box.id }, syncSys);
    const sentKnown = stateMany.folders.find((f) => f.providerFolderId === 'Sent')?.knownUids ?? [];
    expect(sentKnown.length).toBe(262);
    expect(sentKnown).toContain(101);
    expect(sentKnown).toContain(360);

    // Owner user context cannot delete duplicate alias rows directly (P2 hardening from #13943 Step 0 review).
    const ownerAttempt = await asTenantUser(orgId, owner.id, async (c) => {
      const res = await c.query('DELETE FROM ludy_mail.imap_duplicate_uid WHERE org_id = $1 AND mailbox_id = $2', [
        orgId,
        box.id,
      ]);
      return res.rowCount ?? 0;
    });
    expect(ownerAttempt).toBe(0);

    // Clean bulk test aliases so promotion tests stay deterministic.
    await withAdmin((c) =>
      c.query('DELETE FROM ludy_mail.imap_duplicate_uid WHERE org_id = $1 AND mailbox_id = $2 AND duplicate_uid >= 101', [
        orgId,
        box.id,
      ]),
    );

    // PDPL-erase the message, then delete kept UID 3 WITHOUT fetching UID 4:
    // mail.sync.apply must promote surviving alias UID 4 onto the existing row instead of deleting/resurrecting it.
    await withAdmin((c) =>
      c.query('UPDATE ludy_mail.message SET pii_erased_at = now(), sanitized_html_key = NULL, has_remote_images = false WHERE org_id = $1 AND id = $2', [
        orgId,
        draft.message.id,
      ]),
    );
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [],
        messages: [],
        deletedProviderUids: [{ providerFolderId: 'Sent', uid: 3 }],
      },
      syncSys,
    );
    const afterPromote = await withAdmin((c) =>
      c.query<{
        id: string;
        provider_message_id: string;
        provider_uid: string;
        pii_erased_at: Date | null;
        sanitized_html_key: string | null;
        has_remote_images: boolean;
      }>(
        'SELECT id, provider_message_id, provider_uid, pii_erased_at, sanitized_html_key, has_remote_images FROM ludy_mail.message WHERE org_id = $1 AND id = $2',
        [orgId, draft.message.id],
      ),
    );
    expect(afterPromote.rows).toHaveLength(1);
    expect(afterPromote.rows[0]!.id).toBe(draft.message.id);
    expect(afterPromote.rows[0]!.provider_message_id).toBe('imap:Sent:9:4');
    expect(afterPromote.rows[0]!.provider_uid).toBe('4');
    expect(afterPromote.rows[0]!.pii_erased_at).not.toBeNull();
    expect(afterPromote.rows[0]!.sanitized_html_key).toBeNull();
    expect(afterPromote.rows[0]!.has_remote_images).toBe(false);

    // Surviving cross-folder alias (Sent Items UID 7) must now point at promoted Sent UID 4.
    const stateAfterPromote = await worker.query<{
      folders: Array<{ providerFolderId: string; knownUids: number[] }>;
    }>('mail.sync.imap_state', { mailboxId: box.id }, syncSys);
    expect(stateAfterPromote.folders.find((f) => f.providerFolderId === 'Sent')?.knownUids).toEqual([4]);
    expect(stateAfterPromote.folders.find((f) => f.providerFolderId === 'Sent Items')?.knownUids).toEqual([7]);

    // Multi-flush replacement: UID 4 is hinted in pendingDeletedProviderUids while replacement UID 8 arrives
    // on an earlier flush, followed by the final flush deleting UID 4.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [],
        messages: [makeSentCopy('Sent', 9, 8, null, false)],
        deletedProviderUids: [],
        pendingDeletedProviderUids: [{ providerFolderId: 'Sent', uid: 4 }],
      },
      syncSys,
    );
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [],
        messages: [],
        deletedProviderUids: [{ providerFolderId: 'Sent', uid: 4 }],
      },
      syncSys,
    );
    const afterMultiFlush = await withAdmin((c) =>
      c.query<{ id: string; provider_message_id: string; provider_uid: string; pii_erased_at: Date | null }>(
        'SELECT id, provider_message_id, provider_uid, pii_erased_at FROM ludy_mail.message WHERE org_id = $1 AND id = $2',
        [orgId, draft.message.id],
      ),
    );
    expect(afterMultiFlush.rows).toHaveLength(1);
    expect(afterMultiFlush.rows[0]!.provider_message_id).toBe('imap:Sent:9:8');
    expect(afterMultiFlush.rows[0]!.provider_uid).toBe('8');
    expect(afterMultiFlush.rows[0]!.pii_erased_at).not.toBeNull();

    // Flag update targeting a duplicate UID (Sent Items UID 7) propagates true values to the kept message row
    // (Sent UID 8), while false values from a duplicate copy never clear flags set on the kept copy.
    await withAdmin((c) =>
      c.query('UPDATE ludy_mail.message SET is_read = false WHERE org_id = $1 AND id = $2', [orgId, draft.message.id]),
    );
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [],
        messages: [],
        flagUpdates: [
          { providerFolderId: 'Sent', providerUid: 8, isRead: true, isFlagged: true },
          { providerFolderId: 'Sent Items', providerUid: 7, isRead: false, isFlagged: false },
        ],
      },
      syncSys,
    );
    const afterFlag = await withAdmin((c) =>
      c.query<{ is_read: boolean; is_flagged: boolean }>(
        `SELECT m.is_read, t.is_flagged
           FROM ludy_mail.message m
           JOIN ludy_mail.thread t ON t.org_id = m.org_id AND t.id = m.thread_id
          WHERE m.org_id = $1 AND m.id = $2`,
        [orgId, draft.message.id],
      ),
    );
    expect(afterFlag.rows[0]).toEqual({ is_read: true, is_flagged: true });

    // UIDVALIDITY reset on Sent promotes the PDPL-erased row onto the surviving cross-folder alias
    // (Sent Items UID 7) before dropping old-epoch Sent UIDs, so erased data cannot resurrect.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [
          {
            providerFolderId: 'Sent',
            name: 'Sent',
            kind: 'sent',
            sortOrder: 20,
            imapUidvalidity: 99,
            uidvalidityReset: true,
          },
        ],
        messages: [],
      },
      syncSys,
    );
    const afterReset = await withAdmin((c) =>
      c.query<{ id: string; provider_message_id: string; provider_uid: string; pii_erased_at: Date | null }>(
        'SELECT id, provider_message_id, provider_uid, pii_erased_at FROM ludy_mail.message WHERE org_id = $1 AND id = $2',
        [orgId, draft.message.id],
      ),
    );
    expect(afterReset.rows).toHaveLength(1);
    expect(afterReset.rows[0]!.provider_message_id).toBe('imap:Sent Items:12:7');
    expect(afterReset.rows[0]!.provider_uid).toBe('7');
    expect(afterReset.rows[0]!.pii_erased_at).not.toBeNull();
  });

  it('finds email without accents, by word start, domain and recipient, and never what the caller cannot read (#13745)', async () => {
    const owner = await newUser('owner-search');
    const peer = await newUser('peer-search');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Search Org');
    await addMember(orgId, owner.id, peer, 'member');
    const shared = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'sales@example.com', displayName: 'Sales' },
      { actor: asUser(owner.id), orgId },
    );
    await api.execute('mail.mailbox.member_set', { mailboxId: shared.id, userId: peer.id, role: 'sender' }, { actor: asUser(owner.id), orgId });

    const mail = (key: string, over: Record<string, unknown>) => ({
      providerMessageId: key,
      providerThreadId: key,
      providerFolderIds: ['SEARCH'],
      direction: 'inbound',
      fromAddress: 'someone@other.test',
      fromName: null,
      toAddresses: [{ email: 'sales@example.com', name: null }],
      ccAddresses: [],
      bccAddresses: [],
      subject: key,
      bodyText: '',
      isRead: true,
      isFlagged: false,
      labels: [],
      sentAt: new Date(Date.UTC(2026, 11, 1, 8)).toISOString(),
      attachments: [],
      ...over,
    });
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: shared.id,
        folders: [{ providerFolderId: 'SEARCH', name: 'Search', kind: 'custom', sortOrder: 90 }],
        messages: [
          mail('quote', { subject: 'Báo giá tháng 12', fromAddress: 'nguyen.an@minhphat.test', fromName: 'Nguyễn Văn Ân' }),
          mail('contract', { subject: 'Re: dịch vụ', bodyText: 'Gửi anh hợp đồng đã ký.' }),
          mail('sent', {
            subject: 'Cảm ơn',
            direction: 'outbound',
            fromAddress: 'sales@example.com',
            toAddresses: [{ email: 'thu@hoasen.test', name: 'Trần Thị Thu' }],
            ccAddresses: [{ email: 'ketoan@hoasen.test', name: null }],
            bccAddresses: [{ email: 'giamdoc@kinmat.test', name: null }],
          }),
          mail('chinese', { subject: '报价单 invoice' }),
          mail('german', { subject: 'Rechnung fu\u0308r Februar' }),
          mail('long', { subject: 'mot hai ba bon nam sau bay tam chin' }),
        ],
      },
      { actor: { type: 'system', component: 'mail.sync' }, orgId },
    );
    const find = async (search: string, userId = owner.id) => {
      const list = await api.query<MailThreadListResult>('mail.thread.list', { mailboxId: shared.id, search }, { actor: asUser(userId), orgId });
      return list.items.map((item) => item.providerThreadId).sort();
    };

    for (const [search, keys] of [
      ['bao gia', ['quote']],
      ['BÁO GIÁ', ['quote']],
      ['bao gi', ['quote']],
      ['nguyen van an', ['quote']],
      ['nguyen.an@minhphat.test', ['quote']],
      ['minhphat', ['quote']],
      ['hop do', ['contract']],
      ['hợp đồng', ['contract']],
      ['tran thi thu', ['sent']],
      ['thu@hoasen.test', ['sent']],
      ['ketoan', ['sent']],
      ['kinmat', []],
      ['报价单', ['chinese']],
      // The Chinese word is not dropped: it does not match every email with an invoice, or a word start.
      ['合同 invoice', []],
      ['bao gia hoasen', []],
      // Folding would leave "f" and "r" of this word, which start words of other emails.
      ['für', ['german']],
      ['für rechn', []],
      // Every word counts, also after the eighth.
      ['một hai ba bốn năm sáu bảy tám chín', ['long']],
      ['một hai ba bốn năm sáu bảy tám mười', []],
      ['???', []],
    ] as const) {
      expect(await find(search), search).toEqual(keys);
    }

    // A private draft is found by its author only; a mailbox the caller is not in is never searched.
    const draft = await api.execute<MailDraftSaveResult>(
      'mail.draft.save',
      { mailboxId: shared.id, toAddresses: [{ email: 'moi@bimat.test' }], subject: 'Giảm giá đặc biệt', bodyText: 'Nháp' },
      { actor: asUser(owner.id), orgId },
    );
    for (const search of ['dac biet', 'bimat']) {
      const mine = await api.query<MailThreadListResult>('mail.thread.list', { mailboxId: shared.id, search }, { actor: asUser(owner.id), orgId });
      expect(mine.items.map((item) => item.id)).toEqual([draft.threadId]);
      expect(await find(search, peer.id)).toEqual([]);
    }

    // Once shared, a colleague can edit the draft, but only its author may take it back (#13987).
    const save = (userId: string, draftVisibility: 'shared' | 'author_only') =>
      api.execute<MailDraftSaveResult>(
        'mail.draft.save',
        { mailboxId: shared.id, messageId: draft.message.id, subject: 'Giảm giá đặc biệt', bodyText: 'Nháp', draftVisibility },
        { actor: asUser(userId), orgId },
      );
    await save(owner.id, 'shared');
    await expect(save(peer.id, 'author_only')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await save(peer.id, 'shared')).draftVisibility).toBe('shared');
    expect((await save(owner.id, 'author_only')).draftVisibility).toBe('author_only');

    const privateBox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'toi@example.com', displayName: 'Tôi' },
      { actor: asUser(owner.id), orgId },
    );
    await seedThreadAndMessage(orgId, privateBox.id, { subject: 'Lương thưởng' });
    const everywhere = (userId: string) =>
      api.query<MailThreadListResult>('mail.thread.list', { search: 'luong thuong' }, { actor: asUser(userId), orgId });
    expect((await everywhere(owner.id)).items).toHaveLength(1);
    expect((await everywhere(peer.id)).items).toHaveLength(0);

    // The attachment finder ignores accents too, and still matches inside a word.
    const quoteId = await withAdmin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'quote'`,
        [orgId],
      );
      const sha = sha256Hex(Buffer.from('search-file'));
      await c.query(
        `INSERT INTO ludy_mail.message_attachment (org_id, mailbox_id, message_id, filename, content_type, size_bytes, sha256, storage_key, is_inline)
         VALUES ($1, $2, $3, 'Hóa đơn-T12.pdf', 'application/pdf', 256, $4, $5, false)`,
        [orgId, shared.id, r.rows[0]!.id, sha, mailKey(orgId, sha)],
      );
      return r.rows[0]!.id;
    });
    const files = async (search: string) =>
      (
        await api.query<MailAttachmentFinderItem[]>('mail.attachment.list', { mailboxId: shared.id, search }, { actor: asUser(owner.id), orgId })
      ).map((item) => item.filename);
    for (const search of ['hoa don', 'bao gia', 'nguyen van', 'óa đơn', 'oa don']) expect(await files(search), search).toEqual(['Hóa đơn-T12.pdf']);
    for (const search of ['hop dong', '???', 'ü']) expect(await files(search), search).toEqual([]);

    // A recipient taken out of an email leaves the index (personal-data erasure rewrites this column).
    await withAdmin((c) =>
      c.query(`UPDATE ludy_mail.message SET to_addresses = '[]'::jsonb WHERE org_id = $1 AND provider_message_id = 'sent'`, [orgId]),
    );
    expect(await find('tran thi thu')).toEqual([]);
    expect(await find('ketoan')).toEqual(['sent']);

    // The backfill indexes the emails stored before it, and can run again.
    const migration = await readFile(join(MIGRATIONS, SEARCH_BACKFILL_MIGRATION), 'utf8');
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_mail.message SET search_tsv = pg_catalog.to_tsvector('simple', subject) WHERE org_id = $1 AND id = $2`, [orgId, quoteId]);
    });
    expect(await find('bao gia')).toEqual([]);
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query(migration);
      await c.query('COMMIT');
    });
    expect(await find('bao gia')).toEqual(['quote']);
  });

  it('searches every folder but Spam and Trash, and never shows a private draft placement (#13965)', async () => {
    const owner = await newUser('owner-allmail');
    const peer = await newUser('peer-allmail');
    const { orgId } = await createOrg(api, asUser(owner.id), 'All Mail Org');
    await addMember(orgId, owner.id, peer, 'member');
    const shared = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'sales@example.com', displayName: 'Sales' },
      { actor: asUser(owner.id), orgId },
    );
    await api.execute('mail.mailbox.member_set', { mailboxId: shared.id, userId: peer.id, role: 'sender' }, { actor: asUser(owner.id), orgId });

    const kinds = ['inbox', 'sent', 'archive', 'custom', 'spam', 'trash'] as const;
    const mail = (key: string, threadKey: string, folder: string) => ({
      providerMessageId: key,
      providerThreadId: threadKey,
      providerFolderIds: [folder],
      direction: 'inbound',
      fromAddress: 'an@minhphat.test',
      fromName: null,
      toAddresses: [{ email: 'sales@example.com', name: null }],
      ccAddresses: [],
      bccAddresses: [],
      subject: 'Báo giá',
      bodyText: '',
      isRead: true,
      isFlagged: false,
      labels: [],
      sentAt: new Date(Date.UTC(2026, 11, 1, 8)).toISOString(),
      attachments: [],
    });
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: shared.id,
        folders: kinds.map((kind, i) => ({ providerFolderId: `X-${kind}`, name: `X ${kind}`, kind, sortOrder: 200 + i })),
        messages: [
          ...kinds.map((kind) => mail(kind, kind, `X-${kind}`)),
          // One email of this conversation was deleted; the other is still in the inbox.
          mail('half-1', 'half', 'X-inbox'),
          mail('half-2', 'half', 'X-trash'),
        ],
      },
      { actor: { type: 'system', component: 'mail.sync' }, orgId },
    );

    const list = (userId: string, input: Record<string, unknown>) =>
      api.query<MailThreadListResult>('mail.thread.list', { mailboxId: shared.id, ...input }, { actor: asUser(userId), orgId });
    const keys = (result: MailThreadListResult) => result.items.map((item) => item.providerThreadId).sort();
    const folderKinds = async (item: MailThreadListResult['items'][number] | undefined) =>
      withAdmin(async (c) => {
        const r = await c.query<{ kind: string }>(
          'SELECT kind FROM ludy_mail.folder WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY kind',
          [orgId, item?.folderIds ?? []],
        );
        return r.rows.map((row) => row.kind);
      });

    const found = await list(owner.id, { folder: 'all_mail', search: 'bao gia' });
    expect(keys(found)).toEqual(['archive', 'custom', 'half', 'inbox', 'sent']);
    expect(await folderKinds(found.items.find((item) => item.providerThreadId === 'archive'))).toEqual(['archive']);
    expect(await folderKinds(found.items.find((item) => item.providerThreadId === 'half'))).toEqual(['inbox', 'trash']);
    expect(keys(await list(owner.id, { folder: 'all_mail', sender: 'minhphat' }))).toEqual(['archive', 'custom', 'half', 'inbox', 'sent']);

    // Pages follow each other without a gap or a repeat.
    const first = await list(owner.id, { folder: 'all_mail', search: 'bao gia', limit: 3 });
    const second = await list(owner.id, { folder: 'all_mail', search: 'bao gia', limit: 3, cursor: first.nextCursor! });
    expect([...keys(first), ...keys(second)].sort()).toEqual(['archive', 'custom', 'half', 'inbox', 'sent']);

    // A list of one folder keeps its shape.
    const inbox = await list(owner.id, { folder: 'inbox', search: 'bao gia' });
    expect(keys(inbox)).toEqual(['half', 'inbox']);
    expect(inbox.items.every((item) => item.folderIds === undefined)).toBe(true);

    // A conversation we answered stays in Sent when it is moved to Trash or Spam: it still leaves the results.
    const sent = found.items.find((item) => item.providerThreadId === 'sent')!;
    for (const targetFolderKind of ['trash', 'spam']) {
      await api.execute('mail.thread.move', { threadId: sent.id, targetFolderKind }, { actor: asUser(owner.id), orgId });
      expect(keys(await list(owner.id, { folder: 'all_mail', search: 'bao gia' }))).toEqual(['archive', 'custom', 'half', 'inbox']);
      expect(keys(await list(owner.id, { folder: 'sent', search: 'bao gia' }))).toEqual(['sent']);
    }

    // The owner's private reply puts the archived conversation in Drafts too: only the owner is shown that.
    const archived = found.items.find((item) => item.providerThreadId === 'archive')!;
    await api.execute(
      'mail.draft.save',
      { mailboxId: shared.id, threadId: archived.id, toAddresses: [{ email: 'an@minhphat.test' }], subject: 'Re: Báo giá', bodyText: 'Nháp riêng' },
      { actor: asUser(owner.id), orgId },
    );
    const seenBy = async (userId: string) =>
      folderKinds((await list(userId, { folder: 'all_mail', search: 'bao gia' })).items.find((item) => item.id === archived.id));
    expect(await seenBy(owner.id)).toEqual(['archive', 'drafts']);
    expect(await seenBy(peer.id)).toEqual(['archive']);
    expect((await list(peer.id, { folder: 'all_mail', search: 'nhap rieng' })).items).toEqual([]);
  });

  it('ignores words and senders that appear only in a deleted email of an inbox thread during all_mail search (#13972)', async () => {
    const owner = await newUser('owner-allmail-deleted-word');
    const { orgId } = await createOrg(api, asUser(owner.id), 'All Mail Deleted Word Org');
    const mailbox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'sales@example.com', displayName: 'Sales' },
      { actor: asUser(owner.id), orgId },
    );
    const mail = (key: string, folder: string, fromAddress: string, bodyText: string) => ({
      providerMessageId: key,
      providerThreadId: 'mixed-thread',
      providerFolderIds: [folder],
      direction: 'inbound',
      fromAddress,
      fromName: null,
      toAddresses: [{ email: 'sales@example.com', name: null }],
      ccAddresses: [],
      bccAddresses: [],
      subject: 'Trao đổi hợp đồng',
      bodyText,
      isRead: true,
      isFlagged: false,
      labels: [],
      sentAt: new Date(Date.UTC(2026, 11, 2, 8)).toISOString(),
      attachments: [],
    });
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: mailbox.id,
        folders: [
          { providerFolderId: 'X-inbox', name: 'X inbox', kind: 'inbox', sortOrder: 200 },
          { providerFolderId: 'X-trash', name: 'X trash', kind: 'trash', sortOrder: 201 },
        ],
        messages: [
          mail('live-msg', 'X-inbox', 'an@minhphat.test', 'Nội dung còn trong hộp thư'),
          mail('gone-msg', 'X-trash', 'rac@deleted.test', 'Từ khóa bí mật đã xóa'),
        ],
      },
      { actor: { type: 'system', component: 'mail.sync' }, orgId },
    );

    const list = (input: Record<string, unknown>) =>
      api.query<MailThreadListResult>('mail.thread.list', { mailboxId: mailbox.id, ...input }, { actor: asUser(owner.id), orgId });

    // Searching whole mailbox excludes the trashed message's text and sender.
    expect((await list({ folder: 'all_mail', search: 'bi mat da xoa' })).items).toEqual([]);
    expect((await list({ folder: 'all_mail', sender: 'rac@deleted.test' })).items).toEqual([]);
    // Live message in the same thread still matches, and Trash search still finds the deleted message.
    const liveHit = await list({ folder: 'all_mail', search: 'con trong hop thu' });
    expect(liveHit.items.map((item) => item.providerThreadId)).toEqual(['mixed-thread']);
    expect((await list({ folder: 'trash', search: 'bi mat da xoa' })).items.map((item) => item.providerThreadId)).toEqual(['mixed-thread']);

    // Restoring the conversation removes the Trash placement so the restored message is searchable again.
    await api.execute('mail.thread.move', { threadId: liveHit.items[0]!.id, targetFolderKind: 'inbox' }, { actor: asUser(owner.id), orgId });
    expect((await list({ folder: 'all_mail', search: 'bi mat da xoa' })).items.map((item) => item.providerThreadId)).toEqual(['mixed-thread']);
  });

  it('pages the attachment finder by email date and leaves out Spam and Trash (#14012)', async () => {
    const owner = await newUser('owner-finder');
    const peer = await newUser('peer-finder');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Finder Org');
    await addMember(orgId, owner.id, peer, 'member');
    const shared = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'sales@example.com', displayName: 'Sales' },
      { actor: asUser(owner.id), orgId },
    );
    await api.execute('mail.mailbox.member_set', { mailboxId: shared.id, userId: peer.id, role: 'sender' }, { actor: asUser(owner.id), orgId });

    const mail = (key: string, threadKey: string, folder: string, day: number) => ({
      providerMessageId: key,
      providerThreadId: threadKey,
      providerFolderIds: [`X-${folder}`],
      direction: 'inbound',
      fromAddress: 'an@minhphat.test',
      fromName: null,
      toAddresses: [{ email: 'sales@example.com', name: null }],
      ccAddresses: [],
      bccAddresses: [],
      subject: 'Hóa đơn',
      bodyText: '',
      isRead: true,
      isFlagged: false,
      labels: [],
      sentAt: new Date(Date.UTC(2026, 11, day, 8)).toISOString(),
      attachments: [],
    });
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: shared.id,
        folders: ['inbox', 'sent', 'spam', 'trash'].map((kind, i) => ({ providerFolderId: `X-${kind}`, name: `X ${kind}`, kind, sortOrder: 200 + i })),
        messages: [
          mail('newest', 'newest', 'inbox', 9),
          mail('same-1', 'same-1', 'inbox', 5),
          mail('same-2', 'same-2', 'inbox', 5),
          mail('oldest', 'oldest', 'inbox', 1),
          mail('answered', 'answered', 'sent', 3),
          mail('junk', 'junk', 'spam', 8),
          mail('deleted', 'deleted', 'trash', 7),
          // One email of this conversation was deleted; the other is still in the inbox.
          mail('half-1', 'half', 'inbox', 2),
          mail('half-2', 'half', 'trash', 2),
        ],
      },
      { actor: { type: 'system', component: 'mail.sync' }, orgId },
    );
    const draft = await api.execute<MailDraftSaveResult>(
      'mail.draft.save',
      { mailboxId: shared.id, toAddresses: [{ email: 'moi@bimat.test' }], subject: 'Riêng', bodyText: 'Nháp' },
      { actor: asUser(owner.id), orgId },
    );
    // Every file is stored at the same moment, the oldest email last: the order must come from the emails. The
    // microseconds check that a page break inside one millisecond loses nothing.
    const sha = sha256Hex(Buffer.from('finder-file'));
    const threadOf = await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_mail.message SET sent_at = sent_at + interval '400 microseconds' WHERE org_id = $1 AND provider_message_id = 'same-1'`,
        [orgId],
      );
      await c.query(
        `INSERT INTO ludy_mail.message_attachment (org_id, mailbox_id, message_id, filename, content_type, size_bytes, sha256, storage_key, is_inline)
         SELECT org_id, mailbox_id, id, CASE WHEN status = 'draft' THEN 'draft' ELSE provider_message_id END, 'application/pdf', 256, $2, $3, false
         FROM ludy_mail.message WHERE org_id = $1 ORDER BY sent_at DESC`,
        [orgId, sha, mailKey(orgId, sha)],
      );
      const r = await c.query<{ id: string; key: string }>(
        'SELECT id, provider_thread_id AS key FROM ludy_mail.thread WHERE org_id = $1',
        [orgId],
      );
      return new Map(r.rows.map((row) => [row.key, row.id]));
    });

    const walk = async (userId: string, limit: number) => {
      const names: string[] = [];
      let cursor: { at: string; id: string } | undefined;
      for (let page = 0; page < 20; page += 1) {
        const items = await api.query<MailAttachmentFinderItem[]>(
          'mail.attachment.list',
          { mailboxId: shared.id, limit, ...(cursor ? { cursor } : {}) },
          { actor: asUser(userId), orgId },
        );
        names.push(...items.map((item) => item.filename));
        const last = items.at(-1);
        if (!last || items.length < limit) break;
        cursor = { at: last.sentAt ?? last.createdAt, id: last.id };
      }
      return names;
    };

    const all = await walk(peer.id, 50);
    expect(all.map((name) => name.replace(/-[12]$/, ''))).toEqual(['newest', 'same', 'same', 'answered', 'half', 'oldest']);
    expect(all).toContain('half-1');
    expect(new Set(all).size).toBe(all.length);
    for (const limit of [1, 2, 3]) expect(await walk(peer.id, limit), `${limit} a page`).toEqual(all);

    // A private draft's file is listed for its author only.
    expect(draft.threadId).toBeTruthy();
    expect((await walk(owner.id, 2)).filter((name) => !all.includes(name))).toEqual(['draft']);

    // Deleting a conversation takes its files out, also one kept in Sent; restoring it brings them back.
    const move = (key: string, targetFolderKind: string) =>
      api.execute('mail.thread.move', { threadId: threadOf.get(key)!, targetFolderKind }, { actor: asUser(owner.id), orgId });
    await move('answered', 'trash');
    await move('newest', 'spam');
    expect(await walk(peer.id, 2)).toEqual(all.filter((name) => name !== 'answered' && name !== 'newest'));
    await move('newest', 'inbox');
    await move('deleted', 'inbox');
    await move('half', 'inbox');
    expect(await walk(peer.id, 50)).toContain('half-2');
    expect((await walk(peer.id, 2)).slice(0, 2)).toEqual(['newest', 'deleted']);
  });

  it('names the Gmail labels of a thread and never shows their ids (#13992)', async () => {
    const owner = await newUser('owner-labels');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Gmail Labels Org');
    const mailbox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'sales@example.com', displayName: 'Sales' },
      { actor: asUser(owner.id), orgId },
    );
    const setProvider = (provider: string) =>
      withAdmin((c) => c.query('UPDATE ludy_mail.mailbox_account SET provider = $3 WHERE org_id = $1 AND id = $2', [orgId, mailbox.id, provider]));
    await setProvider('gmail');

    const mail = (key: string, threadKey: string, labels: string[]) => ({
      providerMessageId: key,
      providerThreadId: threadKey,
      providerFolderIds: labels,
      direction: 'inbound',
      fromAddress: 'an@minhphat.test',
      fromName: null,
      toAddresses: [{ email: 'sales@example.com', name: null }],
      ccAddresses: [],
      bccAddresses: [],
      subject: 'Hỏi giá',
      bodyText: '',
      isRead: true,
      isFlagged: false,
      labels,
      sentAt: new Date(Date.UTC(2026, 11, 1, 8)).toISOString(),
      attachments: [],
    });
    const sync = (customerLabel: string, messages: ReturnType<typeof mail>[], flagUpdates: Record<string, unknown>[] = []) =>
      worker.execute(
        'mail.sync.apply',
        {
          mailboxId: mailbox.id,
          folders: [
            { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 },
            { providerFolderId: 'TRASH', name: 'Trash', kind: 'trash', sortOrder: 60 },
            { providerFolderId: 'Label_1', name: customerLabel, kind: 'custom', sortOrder: 100 },
            { providerFolderId: 'Label_2', name: 'Gấp', kind: 'custom', sortOrder: 101 },
          ],
          messages,
          flagUpdates,
        },
        { actor: { type: 'system', component: 'mail.sync' }, orgId },
      );
    // Label_9 is not in Gmail's label list, so its name is unknown.
    await sync('Khách hàng', [
      mail('a-1', 'labelled', ['INBOX', 'Label_2', 'Label_1', 'Label_9']),
      mail('b-1', 'plain', ['INBOX']),
    ]);

    const actor = { actor: asUser(owner.id), orgId };
    const list = async (input: Record<string, unknown> = {}) => {
      const result = await api.query<MailThreadListResult>('mail.thread.list', { mailboxId: mailbox.id, ...input }, actor);
      return new Map(result.items.map((item) => [item.providerThreadId, item]));
    };
    const first = await list();
    expect(first.get('labelled')!.labels).toEqual(['Khách hàng', 'Gấp']);
    expect(first.get('plain')!.labels).toEqual([]);
    const threadId = first.get('labelled')!.id;
    const labelsOf = async () =>
      (await api.query<MailThreadDetailView>('mail.thread.get', { threadId }, actor)).thread.labels;
    expect(await labelsOf()).toEqual(['Khách hàng', 'Gấp']);
    const flagged = await api.execute<MailThreadListResult['items'][number]>('mail.thread.set_flagged', { threadId, flagged: true }, actor);
    expect(flagged.labels).toEqual(['Khách hàng', 'Gấp']);

    // A reply without the labels keeps them, and a label renamed in Gmail shows its new name.
    await sync('Khách quen', [mail('a-2', 'labelled', ['INBOX'])]);
    expect(await labelsOf()).toEqual(['Khách quen', 'Gấp']);
    expect((await list({ folder: 'all_mail' })).get('labelled')!.labels).toEqual(['Khách quen', 'Gấp']);

    // Reading that reply in Gmail keeps them too; taking a label off the first email removes only that one.
    const update = (id: string, providerFolderIds: string[], removedProviderFolderIds: string[]) =>
      sync('Khách quen', [], [{ providerMessageId: id, isRead: true, labels: providerFolderIds, providerFolderIds, removedProviderFolderIds }]);
    await update('a-2', ['INBOX'], []);
    expect(await labelsOf()).toEqual(['Khách quen', 'Gấp']);
    await update('a-1', ['INBOX', 'Label_1'], ['Label_2']);
    expect(await labelsOf()).toEqual(['Khách quen']);

    // Trashing both messages drops custom label placements so the thread leaves All mail and its label folder,
    // and restoring one brings the label back (#13995).
    const folders = await api.query<MailFolderView[]>('mail.folder.list', { mailboxId: mailbox.id }, actor);
    const label1FolderId = folders.find((f) => f.name === 'Khách quen')!.id;
    await update('a-1', ['TRASH'], ['INBOX']);
    expect((await list({ folder: 'all_mail' })).has('labelled')).toBe(true);
    await update('a-2', ['TRASH'], ['INBOX']);
    expect((await list({ folder: 'all_mail' })).has('labelled')).toBe(false);
    expect((await list({ folderId: label1FolderId })).has('labelled')).toBe(false);
    expect((await list({ folder: 'trash' })).has('labelled')).toBe(true);
    await update('a-1', ['INBOX', 'Label_1'], ['TRASH']);
    expect((await list({ folder: 'all_mail' })).get('labelled')!.labels).toEqual(['Khách quen']);
    expect((await list({ folderId: label1FolderId })).has('labelled')).toBe(true);

    // Full re-sync upsert moving the last non-trash message to Trash also drops stale custom label placements (#13995).
    await sync('Khách quen', [mail('a-1', 'labelled', ['TRASH'])]);
    expect((await list({ folder: 'all_mail' })).has('labelled')).toBe(false);
    expect((await list({ folderId: label1FolderId })).has('labelled')).toBe(false);

    // Elsewhere a custom folder is a folder, not a label.
    await setProvider('outlook');
    expect(await labelsOf()).toEqual([]);
  });

  it('marks a conversation important by hand or from Gmail, and a repeated sync never brings a mark back (#14024)', async () => {
    const owner = await newUser('owner-important');
    const sender = await newUser('sender-important');
    const reader = await newUser('reader-important');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Important Org');
    await addMember(orgId, owner.id, sender, 'member');
    await addMember(orgId, owner.id, reader, 'member');
    const mailbox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'sales@example.com', displayName: 'Sales' },
      { actor: asUser(owner.id), orgId },
    );
    for (const [user, role] of [[sender, 'sender'], [reader, 'viewer']] as const) {
      await api.execute('mail.mailbox.member_set', { mailboxId: mailbox.id, userId: user.id, role }, { actor: asUser(owner.id), orgId });
    }
    const sync = (key: string, threadKey: string, isImportant: boolean, direction = 'inbound', rfcMessageId?: string) =>
      worker.execute(
        'mail.sync.apply',
        {
          mailboxId: mailbox.id,
          folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 }],
          messages: [
            {
              providerMessageId: key,
              providerThreadId: threadKey,
              providerFolderIds: ['INBOX'],
              direction,
              fromAddress: 'an@minhphat.test',
              toAddresses: [{ email: 'sales@example.com', name: null }],
              subject: threadKey,
              isImportant,
              ...(rfcMessageId ? { rfcMessageId } : {}),
              sentAt: new Date(Date.UTC(2026, 11, 1, 8)).toISOString(),
            },
          ],
        },
        { actor: { type: 'system', component: 'mail.sync' }, orgId },
      );
    const important = async (userId = owner.id) =>
      (
        await api.query<MailThreadListResult>(
          'mail.thread.list',
          { mailboxId: mailbox.id, importantOnly: true },
          { actor: asUser(userId), orgId },
        )
      ).items.map((item) => item.subject);
    const mark = (userId: string, threadId: string, value: boolean) =>
      api.execute<MailThreadListResult['items'][number]>(
        'mail.thread.set_important',
        { threadId, important: value },
        { actor: asUser(userId), orgId },
      );

    await sync('p-1', 'plain', false);
    await sync('s-1', 'sent', true, 'outbound');
    expect(await important()).toEqual([]);
    await sync('g-1', 'gmail', true, 'inbound', '<g-1@example.test>');
    expect(await important()).toEqual(['gmail']);

    const all = await api.query<MailThreadListResult>('mail.thread.list', { mailboxId: mailbox.id }, { actor: asUser(owner.id), orgId });
    const idOf = (subject: string) => all.items.find((item) => item.subject === subject)!.id;

    // A person takes the mark off; the same email synced again leaves it off, a new one sets it.
    expect((await mark(sender.id, idOf('gmail'), false)).isImportant).toBe(false);
    // In-flight or retried AI triage must not restore a manually cleared is_important flag (#14074).
    await withAdmin((c) =>
      c.query(`UPDATE ludy_mail.mailbox_account SET auto_ai_triage_enabled = true WHERE org_id = $1 AND id = $2`, [orgId, mailbox.id]),
    );
    const triageUrgent = (threadId: string) =>
      worker.execute(
        'mail.ai.triage_apply',
        {
          mailboxId: mailbox.id,
          threadId,
          priority: 'urgent',
          category: 'customer',
          intent: 'quote_request',
          reason: 'Urgent customer request',
          actionItems: [],
          invoiceAttachmentNames: [],
          mode: 'deterministic',
        },
        { actor: { type: 'system', component: 'mail.ai' }, orgId },
      );
    await triageUrgent(idOf('gmail'));
    expect(await important()).toEqual([]);
    await sync('g-1', 'gmail', true, 'inbound', '<g-1@example.test>');
    expect(await important()).toEqual([]);
    // A moved copy with a new providerMessageId but the same rfcMessageId (e.g. Outlook folder move) also keeps the clear (#14074).
    await sync('g-1-moved', 'gmail', true, 'inbound', '<g-1@example.test>');
    expect(await important()).toEqual([]);
    await triageUrgent(idOf('gmail'));
    expect(await important()).toEqual([]);
    await sync('g-2', 'gmail', true, 'inbound', '<g-2@example.test>');
    expect(await important()).toEqual(['gmail']);
    // A later email that is not important does not take it off, and a new inbound email resets a prior clear so AI urgent works again (#14074).
    await sync('g-3', 'gmail', false, 'inbound', '<g-3@example.test>');
    expect(await important()).toEqual(['gmail']);
    await mark(owner.id, idOf('gmail'), false);
    await triageUrgent(idOf('gmail'));
    expect(await important()).toEqual([]);
    await sync('g-4', 'gmail', false, 'inbound', '<g-4@example.test>');
    await triageUrgent(idOf('gmail'));
    expect(await important()).toEqual(['gmail']);
    await mark(owner.id, idOf('gmail'), false);

    // A viewer of the shared mailbox sees the mark but cannot change it, and another org cannot reach it.
    expect((await mark(sender.id, idOf('plain'), true)).isImportant).toBe(true);
    expect(await important(reader.id)).toEqual(['plain']);
    await expect(mark(reader.id, idOf('plain'), false)).rejects.toMatchObject({ status: 404 });
    const other = await createOrg(api, asUser(reader.id), 'Other Important Org');
    await expect(
      api.execute('mail.thread.set_important', { threadId: idOf('plain'), important: false }, { actor: asUser(reader.id), orgId: other.orgId }),
    ).rejects.toMatchObject({ code: 'MAIL_THREAD_NOT_FOUND' });
    expect(await important()).toEqual(['plain']);

    // The owner of the org cannot mark a member's private email.
    const own = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'rieng@example.com', displayName: 'Rieng' },
      { actor: asUser(sender.id), orgId },
    );
    const secret = await seedThreadAndMessage(orgId, own.id, { subject: 'Riêng tư' });
    await expect(mark(owner.id, secret.threadId, true)).rejects.toMatchObject({ code: 'MAIL_THREAD_NOT_FOUND' });
    expect((await mark(sender.id, secret.threadId, true)).isImportant).toBe(true);
  });

  it('batches rfcMessageId duplicate checks with exact intra-batch, move, case, and tenancy semantics (#14179)', async () => {
    const owner = await newUser('owner-rfc-batch');
    const otherOwner = await newUser('other-owner-rfc-batch');
    const { orgId } = await createOrg(api, asUser(owner.id), 'RFC Batch Org');
    const { orgId: otherOrgId } = await createOrg(api, asUser(otherOwner.id), 'Other RFC Batch Org');

    const mailbox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'sales@example.com', displayName: 'Sales' },
      { actor: asUser(owner.id), orgId },
    );
    const otherMailbox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'billing@example.com', displayName: 'Billing' },
      { actor: asUser(owner.id), orgId },
    );
    const otherOrgMailbox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'sales@other.example.com', displayName: 'Other Sales' },
      { actor: asUser(otherOwner.id), orgId: otherOrgId },
    );

    const makeMsg = (
      key: string,
      threadKey: string,
      over: { direction?: 'inbound' | 'outbound'; isImportant?: boolean; rfcMessageId?: string } = {},
    ) => ({
      providerMessageId: key,
      providerThreadId: threadKey,
      providerFolderIds: ['INBOX'],
      direction: over.direction ?? 'inbound',
      fromAddress: 'an@minhphat.test',
      toAddresses: [{ email: 'sales@example.com', name: null }],
      subject: threadKey,
      isImportant: over.isImportant ?? false,
      ...(over.rfcMessageId ? { rfcMessageId: over.rfcMessageId } : {}),
      sentAt: new Date(Date.UTC(2026, 11, 1, 8)).toISOString(),
    });
    const syncBatch = (
      targetOrgId: string,
      targetMailboxId: string,
      messages: ReturnType<typeof makeMsg>[],
    ) =>
      worker.execute<{ upserted: number }>(
        'mail.sync.apply',
        {
          mailboxId: targetMailboxId,
          folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 }],
          messages,
        },
        { actor: { type: 'system', component: 'mail.sync' }, orgId: targetOrgId },
      );

    await syncBatch(orgId, mailbox.id, [
      makeMsg('pre-1', 't-pre', { isImportant: true, rfcMessageId: '<pre@example.test>' }),
      makeMsg('eb-0', 't-existing-batch', { rfcMessageId: '<eb-0@example.test>' }),
      makeMsg('oi-0', 't-out-in', { isImportant: true, rfcMessageId: '<oi-0@example.test>' }),
      makeMsg('cs-1', 't-case', { rfcMessageId: '<CaseId@example.test>' }),
      makeMsg('mv-1', 't-move-from', { rfcMessageId: '<move@example.test>' }),
      makeMsg('mv-0', 't-move-to', { rfcMessageId: '<mv-0@example.test>' }),
      makeMsg('cm-0', 't-cross-mb', { rfcMessageId: '<cm-0@example.test>' }),
      makeMsg('co-0', 't-cross-org', { rfcMessageId: '<co-0@example.test>' }),
    ]);
    await syncBatch(orgId, otherMailbox.id, [
      makeMsg('omb-1', 't-cross-mb', { rfcMessageId: '<cross-mb@example.test>' }),
    ]);
    await syncBatch(otherOrgId, otherOrgMailbox.id, [
      makeMsg('oo-1', 't-cross-org', { rfcMessageId: '<cross-org@example.test>' }),
    ]);

    const allBefore = await api.query<MailThreadListResult>(
      'mail.thread.list',
      { mailboxId: mailbox.id },
      { actor: asUser(owner.id), orgId },
    );
    const idOf = (subject: string) => allBefore.items.find((item) => item.subject === subject)!.id;
    await api.execute('mail.thread.set_important', { threadId: idOf('t-pre'), important: false }, { actor: asUser(owner.id), orgId });
    await api.execute('mail.thread.set_important', { threadId: idOf('t-out-in'), important: false }, { actor: asUser(owner.id), orgId });

    const res = await syncBatch(orgId, mailbox.id, [
      makeMsg('pre-moved', 't-pre', { isImportant: true, rfcMessageId: '<pre@example.test>' }),
      makeMsg('eb-1', 't-existing-batch', { isImportant: false, rfcMessageId: '<eb-dup@example.test>' }),
      makeMsg('eb-2', 't-existing-batch', { isImportant: true, rfcMessageId: '<eb-dup@example.test>' }),
      makeMsg('nb-1', 't-new-batch', { isImportant: false, rfcMessageId: '<nb-dup@example.test>' }),
      makeMsg('nb-2', 't-new-batch', { isImportant: true, rfcMessageId: '<nb-dup@example.test>' }),
      makeMsg('oi-out', 't-out-in', { direction: 'outbound', isImportant: false, rfcMessageId: '<oi-dup@example.test>' }),
      makeMsg('oi-in', 't-out-in', { direction: 'inbound', isImportant: true, rfcMessageId: '<oi-dup@example.test>' }),
      makeMsg('cs-2', 't-case', { isImportant: true, rfcMessageId: '<caseid@example.test>' }),
      makeMsg('mv-1', 't-move-to', { isImportant: false, rfcMessageId: '<move@example.test>' }),
      makeMsg('mv-in-from', 't-move-from', { isImportant: true, rfcMessageId: '<move@example.test>' }),
      makeMsg('mv-in-to', 't-move-to', { isImportant: true, rfcMessageId: '<move@example.test>' }),
      makeMsg('cm-1', 't-cross-mb', { isImportant: true, rfcMessageId: '<cross-mb@example.test>' }),
      makeMsg('co-1', 't-cross-org', { isImportant: true, rfcMessageId: '<cross-org@example.test>' }),
    ]);
    expect(res.upserted).toBe(13);

    const important = (
      await api.query<MailThreadListResult>(
        'mail.thread.list',
        { mailboxId: mailbox.id, importantOnly: true },
        { actor: asUser(owner.id), orgId },
      )
    ).items
      .map((item) => item.subject)
      .sort();
    expect(important).toEqual(['t-case', 't-cross-mb', 't-cross-org', 't-move-from']);

    const clearedRows = await withAdmin((c) =>
      c.query<{ id: string; is_important_cleared_at: Date | null }>(
        `SELECT id, is_important_cleared_at FROM ludy_mail.thread WHERE org_id = $1 AND mailbox_id = $2 AND id = ANY($3::uuid[])`,
        [orgId, mailbox.id, [idOf('t-pre'), idOf('t-out-in')]],
      ),
    );
    expect(clearedRows.rows).toHaveLength(2);
    for (const row of clearedRows.rows) {
      expect(row.is_important_cleared_at).not.toBeNull();
    }
  });

  it('filters threads strictly by sender via mail.thread.list without matching To/Cc/body (#13864)', async () => {
    const owner = await newUser('owner-sender');
    const peer = await newUser('peer-sender');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Sender Filter Org');
    await addMember(orgId, owner.id, peer, 'member');
    const shared = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'sales@example.com', displayName: 'Sales' },
      { actor: asUser(owner.id), orgId },
    );
    await api.execute('mail.mailbox.member_set', { mailboxId: shared.id, userId: peer.id, role: 'sender' }, { actor: asUser(owner.id), orgId });

    const mail = (key: string, over: Record<string, unknown>) => ({
      providerMessageId: key,
      providerThreadId: key,
      providerFolderIds: ['SENDER'],
      direction: 'inbound',
      fromAddress: 'someone@other.test',
      fromName: null,
      toAddresses: [{ email: 'sales@example.com', name: null }],
      ccAddresses: [],
      bccAddresses: [],
      subject: key,
      bodyText: '',
      isRead: true,
      isFlagged: false,
      labels: [],
      sentAt: new Date(Date.UTC(2026, 11, 2, 8)).toISOString(),
      attachments: [],
      ...over,
    });
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: shared.id,
        folders: [{ providerFolderId: 'SENDER', name: 'Sender', kind: 'custom', sortOrder: 91 }],
        messages: [
          mail('from-lan', {
            subject: 'Hóa đơn tháng 12',
            fromAddress: 'lan@congty.test',
            fromName: 'Nguyễn Văn Lan',
          }),
          mail('to-lan-only', {
            subject: 'Hóa đơn gửi Lan',
            direction: 'outbound',
            fromAddress: 'sales@example.com',
            fromName: 'Sales Team',
            toAddresses: [{ email: 'lan@congty.test', name: 'Nguyễn Văn Lan' }],
          }),
          mail('cc-lan-only', {
            subject: 'Báo giá có CC',
            fromAddress: 'minh@partner.test',
            ccAddresses: [{ email: 'lan@congty.test', name: 'Nguyễn Văn Lan' }],
            bodyText: 'Hỏi chị Lan (lan@congty.test) kiểm tra.',
          }),
          mail('wild-card', {
            subject: 'Wildcard test',
            fromAddress: 'a_b%c@wild.test',
          }),
          mail('dotted-vn-name', {
            subject: 'Thông báo thuế',
            fromAddress: 'tax@gov.example',
            fromName: 'TP. Hồ Chí Minh',
          }),
        ],
      },
      { actor: { type: 'system', component: 'mail.sync' }, orgId },
    );

    const bySender = async (sender: string, search?: string, userId = owner.id) => {
      const list = await api.query<MailThreadListResult>(
        'mail.thread.list',
        { mailboxId: shared.id, sender, ...(search ? { search } : {}) },
        { actor: asUser(userId), orgId },
      );
      return list.items.map((item) => item.providerThreadId).sort();
    };

    expect(await bySender('lan@congty.test')).toEqual(['from-lan']);
    expect(await bySender('congty.test')).toEqual(['from-lan']);
    expect(await bySender('nguyen lan')).toEqual(['from-lan']);
    expect(await bySender('nguyen lan', 'hoa don')).toEqual(['from-lan']);
    expect(await bySender('nguyen lan', 'hop dong')).toEqual([]);
    expect(await bySender('tp. ho chi minh')).toEqual(['dotted-vn-name']);
    // LIKE wildcards must match literally, not every row.
    expect(await bySender('%')).toEqual(['wild-card']);
    expect(await bySender('a_b%c@wild.test')).toEqual(['wild-card']);
    // Peer cannot see private-mailbox messages through sender filter.
    const privateBox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'rieng@example.com', displayName: 'Riêng' },
      { actor: asUser(owner.id), orgId },
    );
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: privateBox.id,
        folders: [{ providerFolderId: 'PRIV', name: 'Private', kind: 'custom', sortOrder: 92 }],
        messages: [
          mail('private-secret', {
            providerFolderIds: ['PRIV'],
            subject: 'Private',
            fromAddress: 'secret@congty.test',
          }),
        ],
      },
      { actor: { type: 'system', component: 'mail.sync' }, orgId },
    );
    const ownerPrivate = await api.query<MailThreadListResult>(
      'mail.thread.list',
      { sender: 'secret@congty.test' },
      { actor: asUser(owner.id), orgId },
    );
    expect(ownerPrivate.items.map((item) => item.providerThreadId)).toEqual(['private-secret']);
    const crossList = await api.query<MailThreadListResult>(
      'mail.thread.list',
      { sender: 'secret@congty.test' },
      { actor: asUser(peer.id), orgId },
    );
    expect(crossList.items).toHaveLength(0);
  });

  it('closes all 8 ludy_mail tenant tables to MCP and member_vy sealed contexts and enforces cross-org isolation', async () => {
    const ownerA = await newUser('owner-seal-a');
    const ownerB = await newUser('owner-seal-b');
    const { orgId: orgA } = await createOrg(api, asUser(ownerA.id), 'Sealed Org A');
    const { orgId: orgB } = await createOrg(api, asUser(ownerB.id), 'Sealed Org B');

    const sharedA = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'sales@example.com', displayName: 'Sales A' },
      { actor: asUser(ownerA.id), orgId: orgA },
    );
    const htmlKey = mailKey(orgA, sha256Hex(Buffer.from('<p>hello</p>')));
    const attKey = mailKey(orgA, sha256Hex(Buffer.from('attachment-bytes')));
    await seedThreadAndMessage(orgA, sharedA.id, {
      subject: 'Confidential deal',
      sanitizedHtmlKey: htmlKey,
      attachmentStorageKey: attKey,
    });

    const sealedBase = {
      v: 1,
      org: orgA,
      actor: 'agent',
      user: null,
      role: 'admin',
      agent: randomUUID(),
      run: null,
      position: null,
      module: 'kernel',
      max_risk: 'R0',
      tainted: true,
      le_scope: ['*'],
      flags: [],
    };
    const sealedContexts = [
      { ...sealedBase, kind: 'mcp_company', grantor: ownerA.id },
      { ...sealedBase, role: 'member', kind: 'mcp_member', member: ownerA.id },
      { ...sealedBase, run: randomUUID(), module: 'notes', max_risk: 'R1', kind: 'member_vy', member: ownerA.id },
    ];

    for (const ctx of sealedContexts) {
      const counts = await asSealed(ctx, async (c) => {
        const out: Record<string, number> = {};
        for (const table of MAIL_TENANT_TABLES) {
          out[table] = (await c.query(`SELECT 1 FROM ${table}`)).rowCount ?? 0;
        }
        return out;
      });
      expect(counts).toEqual(Object.fromEntries(MAIL_TENANT_TABLES.map((t) => [t, 0])));
    }

    // Cross-org isolation: Org B user reads 0 rows from Org A across all 8 tenant tables.
    const orgBCounts = await asTenantUser(orgB, ownerB.id, async (c) => {
      const out: Record<string, number> = {};
      for (const table of MAIL_TENANT_TABLES) {
        out[table] = (await c.query(`SELECT 1 FROM ${table} WHERE org_id = $1`, [orgA])).rowCount ?? 0;
      }
      return out;
    });
    expect(orgBCounts).toEqual(Object.fromEntries(MAIL_TENANT_TABLES.map((t) => [t, 0])));
  });

  it('exports only shared mailboxes + private counts during offboarding and purges all 9 tables + mail/ blob keys', async () => {
    const owner = await newUser('owner-off');
    const member = await newUser('member-off');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Offboard Mail Org');
    await addMember(orgId, owner.id, member, 'member');

    const sharedBox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'billing@example.com', displayName: 'Billing Shared' },
      { actor: asUser(owner.id), orgId },
    );
    const privateBox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'secret-personal@example.com', displayName: 'Personal Box' },
      { actor: asUser(member.id), orgId },
    );

    const htmlBytes = Buffer.from('<div>invoice</div>');
    const attBytes = Buffer.from('invoice-pdf-bytes');
    const htmlKey = mailKey(orgId, sha256Hex(htmlBytes));
    const attKey = mailKey(orgId, sha256Hex(attBytes));
    await blobStore.put(htmlKey, htmlBytes);
    await blobStore.put(attKey, attBytes);

    const sharedSeed = await seedThreadAndMessage(orgId, sharedBox.id, {
      subject: 'Invoice #100',
      sanitizedHtmlKey: htmlKey,
      attachmentStorageKey: attKey,
    });
    // Also add an author_only draft inside the shared thread and taint the thread metadata to verify mixed-thread export sanitization.
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_mail.message (
           org_id, mailbox_id, thread_id, folder_id, direction, status,
           draft_author_user_id, draft_visibility, from_address, to_addresses, subject, body_text
         )
         VALUES ($1, $2, $3, $4, 'outbound', 'draft', $5, 'author_only',
                 'owner@example.com', '[{"address":"secret-recipient@example.com"}]'::jsonb,
                 'Mixed private draft secret', 'Confidential draft body')`,
        [orgId, sharedBox.id, sharedSeed.threadId, sharedSeed.folderId, owner.id],
      );
      await c.query(
        `UPDATE ludy_mail.thread
            SET snippet = 'Mixed private draft secret',
                ai_summary = 'Mixed private draft secret summary'
          WHERE org_id = $1 AND id = $2`,
        [orgId, sharedSeed.threadId],
      );
    });
    const privateDraftAttKey = mailKey(orgId, sha256Hex(Buffer.from('author-only-draft-pdf')));
    await seedThreadAndMessage(orgId, sharedBox.id, {
      subject: 'Unshared author draft',
      status: 'draft',
      draftVisibility: 'author_only',
      draftAuthorUserId: owner.id,
      attachmentStorageKey: privateDraftAttKey,
    });
    await seedThreadAndMessage(orgId, privateBox.id, {
      subject: 'Private medical receipt',
    });

    // Stream all 9 mail export streams through real kernel.org.export.snapshot: shared rows export, private mailboxes and author_only drafts/attachments never export.
    const mailExportTables = [
      'mail.shared_mailbox',
      'mail.shared_member',
      'mail.shared_folder',
      'mail.shared_thread',
      'mail.shared_thread_folder',
      'mail.shared_message',
      'mail.shared_attachment',
      'mail.shared_thread_link',
      'mail.private_count',
    ] as const;
    const exported: Record<string, Array<Record<string, unknown>>> = {};
    for (const table of mailExportTables) {
      const rows: Array<Record<string, unknown>> = [];
      await worker.stream(
        'kernel.org.export.snapshot',
        { table },
        { actor: { type: 'system', component: 'mail-export-test' }, orgId },
        async (batch) => {
          for (const line of (batch as ExportBatch).lines) rows.push(JSON.parse(line) as Record<string, unknown>);
        },
      );
      exported[table] = rows;
    }

    expect(exported['mail.shared_mailbox']).toHaveLength(1);
    expect(exported['mail.shared_mailbox']![0]).toMatchObject({ id: sharedBox.id, scope: 'shared', email_address: 'billing@example.com' });
    expect(exported['mail.shared_member']).toHaveLength(1);
    expect(exported['mail.shared_folder']!.length).toBeGreaterThanOrEqual(1);
    expect(exported['mail.shared_thread']).toHaveLength(1);
    expect(exported['mail.shared_thread']![0]).toMatchObject({ id: sharedSeed.threadId, subject: 'Invoice #100', message_count: 1, ai_summary: null });
    expect(exported['mail.shared_thread_folder']).toHaveLength(1);
    expect(exported['mail.shared_message']).toHaveLength(1);
    expect(exported['mail.shared_message']![0]).toMatchObject({ subject: 'Invoice #100', reply_to_addresses: [] });
    expect(exported['mail.shared_attachment']).toHaveLength(1);
    expect(exported['mail.shared_attachment']![0]).toMatchObject({ storage_key: attKey });
    expect(exported['mail.shared_thread_link']).toHaveLength(1);
    expect(exported['mail.private_count']).toEqual([{ org_id: orgId, owner_user_id: member.id, private_mailbox_count: 1 }]);
    expect(JSON.stringify(exported)).not.toContain('secret-personal@example.com');
    expect(JSON.stringify(exported)).not.toContain('Private medical receipt');
    expect(JSON.stringify(exported)).not.toContain('Unshared author draft');
    expect(JSON.stringify(exported)).not.toContain('Mixed private draft secret');
    expect(JSON.stringify(exported)).not.toContain('secret-recipient@example.com');
    expect(JSON.stringify(exported)).not.toContain(privateDraftAttKey);

    // Move org to offboarding with backdated offboard/export audits and execute real kernel.org.purge.
    const dayMs = 86_400_000;
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgId]);
      await c.query('COMMIT');
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":2}'::jsonb)`,
        [orgId, new Date(Date.now() - 40 * dayMs), owner.id, randomUUID(), '0'.repeat(64), new Date(Date.now() - 31 * dayMs), randomUUID()],
      );
    });

    const purge = await worker.execute<{ counts: Record<string, unknown>; blobs: { deleted: number; held: number } }>(
      'kernel.org.purge',
      { minDays: 30, reason: 'Owner offboarded in Mail Slice 1 test' },
      { actor: { type: 'system', component: 'mail-purge-test' }, orgId },
    );
    expect(purge.blobs.deleted).toBeGreaterThanOrEqual(2);
    await expect(blobStore.get(htmlKey)).rejects.toThrow(/blob not found/i);
    await expect(blobStore.get(attKey)).rejects.toThrow(/blob not found/i);

    const remaining = await withAdmin(async (c) => {
      const tables = [...MAIL_TENANT_TABLES, 'ludy_mail.mailbox_credential'] as const;
      const out: Record<string, number> = {};
      for (const t of tables) {
        out[t] = (await c.query(`SELECT 1 FROM ${t} WHERE org_id = $1`, [orgId])).rowCount ?? 0;
      }
      return out;
    });
    expect(remaining).toEqual(Object.fromEntries([...MAIL_TENANT_TABLES, 'ludy_mail.mailbox_credential'].map((t) => [t, 0])));
  });

  it('mail.shared_thread export ignores inline body pictures with and without a private draft (#13673)', async () => {
    const owner = await newUser('owner-inline-export');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Inline Export Org');
    const sharedBox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'support@example.com', displayName: 'Support Shared' },
      { actor: asUser(owner.id), orgId },
    );

    const inlineOnlyNoDraft = await seedThreadAndMessage(orgId, sharedBox.id, {
      subject: 'Inline image only (no draft)',
    });
    const inlineOnlyWithDraft = await seedThreadAndMessage(orgId, sharedBox.id, {
      subject: 'Inline image only (with private draft)',
    });
    const realFileWithDraft = await seedThreadAndMessage(orgId, sharedBox.id, {
      subject: 'Inline image plus PDF (with private draft)',
    });
    const inlineNoCidWithDraft = await seedThreadAndMessage(orgId, sharedBox.id, {
      subject: 'Inline image without Content-ID (with private draft)',
    });
    const inlinePdfWithDraft = await seedThreadAndMessage(orgId, sharedBox.id, {
      subject: 'Inline PDF with Content-ID (with private draft)',
    });

    await withAdmin(async (c) => {
      const insertAtt = async (
        messageId: string,
        opts: { filename: string; contentType: string; isInline: boolean; contentId: string | null; tag: string },
      ) => {
        const sha = sha256Hex(Buffer.from(opts.tag));
        await c.query(
          `INSERT INTO ludy_mail.message_attachment (
             org_id, mailbox_id, message_id, filename, content_type, size_bytes, sha256, storage_key, is_inline, content_id
           ) VALUES ($1, $2, $3, $4, $5, 128, $6, $7, $8, $9)`,
          [orgId, sharedBox.id, messageId, opts.filename, opts.contentType, sha, mailKey(orgId, sha), opts.isInline, opts.contentId],
        );
      };
      const insertPrivateDraft = async (threadId: string, folderId: string) => {
        await c.query(
          `INSERT INTO ludy_mail.message (
             org_id, mailbox_id, thread_id, folder_id, direction, status,
             draft_author_user_id, draft_visibility, from_address, to_addresses, subject, body_text
           ) VALUES (
             $1, $2, $3, $4, 'outbound', 'draft',
             $5, 'author_only', 'owner@example.com', '[{"address":"internal@example.com"}]'::jsonb,
             'Private draft', 'Private draft body'
           )`,
          [orgId, sharedBox.id, threadId, folderId, owner.id],
        );
      };

      // Thread 1: inline raster picture with Content-ID, no private draft.
      await insertAtt(inlineOnlyNoDraft.messageId, {
        filename: 'logo.png',
        contentType: 'image/PNG',
        isInline: true,
        contentId: 'logo-1@example.com',
        tag: 'inline-only-no-draft',
      });
      await c.query(`UPDATE ludy_mail.thread SET has_attachments = false WHERE org_id = $1 AND id = $2`, [
        orgId,
        inlineOnlyNoDraft.threadId,
      ]);

      // Thread 2: inline raster picture with Content-ID, plus an author_only draft.
      await insertAtt(inlineOnlyWithDraft.messageId, {
        filename: 'logo.png',
        contentType: 'image/PNG',
        isInline: true,
        contentId: 'logo-2@example.com',
        tag: 'inline-only-with-draft',
      });
      await insertPrivateDraft(inlineOnlyWithDraft.threadId, inlineOnlyWithDraft.folderId);
      await c.query(`UPDATE ludy_mail.thread SET has_attachments = false WHERE org_id = $1 AND id = $2`, [
        orgId,
        inlineOnlyWithDraft.threadId,
      ]);

      // Thread 3: inline raster picture plus a real non-inline PDF, plus an author_only draft.
      await insertAtt(realFileWithDraft.messageId, {
        filename: 'logo.png',
        contentType: 'image/png',
        isInline: true,
        contentId: 'logo-3@example.com',
        tag: 'real-file-inline-logo',
      });
      await insertAtt(realFileWithDraft.messageId, {
        filename: 'invoice.pdf',
        contentType: 'application/pdf',
        isInline: false,
        contentId: null,
        tag: 'real-file-pdf',
      });
      await insertPrivateDraft(realFileWithDraft.threadId, realFileWithDraft.folderId);
      await c.query(`UPDATE ludy_mail.thread SET has_attachments = true WHERE org_id = $1 AND id = $2`, [
        orgId,
        realFileWithDraft.threadId,
      ]);

      // Thread 4: inline raster picture with NULL Content-ID (still counts as a file), plus an author_only draft.
      await insertAtt(inlineNoCidWithDraft.messageId, {
        filename: 'photo.jpg',
        contentType: 'image/jpeg',
        isInline: true,
        contentId: null,
        tag: 'inline-no-cid',
      });
      await insertPrivateDraft(inlineNoCidWithDraft.threadId, inlineNoCidWithDraft.folderId);
      await c.query(`UPDATE ludy_mail.thread SET has_attachments = true WHERE org_id = $1 AND id = $2`, [
        orgId,
        inlineNoCidWithDraft.threadId,
      ]);

      // Thread 5: inline non-picture PDF with Content-ID (still counts as a file), plus an author_only draft.
      await insertAtt(inlinePdfWithDraft.messageId, {
        filename: 'contract.pdf',
        contentType: 'application/pdf',
        isInline: true,
        contentId: 'pdf-1@example.com',
        tag: 'inline-pdf',
      });
      await insertPrivateDraft(inlinePdfWithDraft.threadId, inlinePdfWithDraft.folderId);
      await c.query(`UPDATE ludy_mail.thread SET has_attachments = true WHERE org_id = $1 AND id = $2`, [
        orgId,
        inlinePdfWithDraft.threadId,
      ]);
    });

    const rows: Array<Record<string, unknown>> = [];
    await worker.stream(
      'kernel.org.export.snapshot',
      { table: 'mail.shared_thread' },
      { actor: { type: 'system', component: 'mail-export-inline-test' }, orgId },
      async (batch) => {
        for (const line of (batch as ExportBatch).lines) rows.push(JSON.parse(line) as Record<string, unknown>);
      },
    );

    const byId = new Map(rows.map((r) => [String(r.id), r]));
    expect(byId.get(inlineOnlyNoDraft.threadId)?.has_attachments).toBe(false);
    expect(byId.get(inlineOnlyWithDraft.threadId)?.has_attachments).toBe(false);
    expect(byId.get(realFileWithDraft.threadId)?.has_attachments).toBe(true);
    expect(byId.get(inlineNoCidWithDraft.threadId)?.has_attachments).toBe(true);
    expect(byId.get(inlinePdfWithDraft.threadId)?.has_attachments).toBe(true);
  });

  it('preserves conversation & links across Outlook moves, reconciles pending deletes in place, and prunes deleted custom folders only on complete listings (#13850)', async () => {
    const owner = await newUser('owner-outlook-13850');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Outlook Move Org');
    const box = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'sales@example.com', displayName: 'Sales Outlook' },
      { actor: asUser(owner.id), orgId },
    );
    const sysActor = { type: 'system' as const, component: 'mail.sync' };
    const sentAt = new Date(Date.UTC(2026, 11, 1, 8)).toISOString();
    const baseMsg = {
      direction: 'inbound' as const,
      fromAddress: 'client@partner.test',
      fromName: 'Client',
      toAddresses: [{ email: 'sales@example.com', name: null }],
      ccAddresses: [],
      bccAddresses: [],
      bodyText: 'Báo giá tháng 12',
      isRead: false,
      isFlagged: false,
      labels: [],
      sentAt,
      attachments: [],
    };

    // Seed inbox-1, projects-1, old-proj with one message each.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [
          { providerFolderId: 'inbox-1', name: 'Inbox', kind: 'inbox', sortOrder: 10 },
          { providerFolderId: 'projects-1', name: 'Projects', kind: 'custom', sortOrder: 100 },
          { providerFolderId: 'old-proj', name: 'Old Project', kind: 'custom', sortOrder: 101 },
        ],
        messages: [
          {
            ...baseMsg,
            providerMessageId: 'om-old-1',
            providerThreadId: 'conv-move-1',
            providerFolderIds: ['inbox-1'],
            rfcMessageId: '<move-1@example.com>',
            subject: 'Moved across passes',
          },
          {
            ...baseMsg,
            providerMessageId: 'om-old-2',
            providerThreadId: 'conv-move-2',
            providerFolderIds: ['inbox-1'],
            rfcMessageId: '<move-2@example.com>',
            subject: 'Moved in chunked pass',
          },
          {
            ...baseMsg,
            providerMessageId: 'om-gone-1',
            providerThreadId: 'conv-gone-1',
            providerFolderIds: ['old-proj'],
            rfcMessageId: '<gone-1@example.com>',
            subject: 'Deleted folder mail',
          },
        ],
      },
      { actor: sysActor, orgId },
    );

    const dealId = randomUUID();
    const seeded = await withAdmin(async (c) => {
      const m1 = (
        await c.query<{ id: string; thread_id: string }>(
          `SELECT id, thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'om-old-1'`,
          [orgId],
        )
      ).rows[0]!;
      const m2 = (
        await c.query<{ id: string; thread_id: string }>(
          `SELECT id, thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'om-old-2'`,
          [orgId],
        )
      ).rows[0]!;
      await c.query(
        `INSERT INTO ludy_mail.thread_link (org_id, mailbox_id, thread_id, target_kind, target_id, created_by)
         VALUES ($1, $2, $3, 'crm_deal', $4, $5)`,
        [orgId, box.id, m1.thread_id, dealId, owner.id],
      );
      await c.query(
        `UPDATE ludy_mail.thread
         SET ai_summary = 'Summary before move',
             ai_category = 'billing',
             ai_action_items = '[{"title":"Follow up","dueDate":null,"ownerHint":null}]'::jsonb,
             ai_tainted = true,
             ai_updated_at = now()
         WHERE org_id = $1 AND id = $2`,
        [orgId, m1.thread_id],
      );
      return { m1, m2 };
    });

    // 1) Cross-pass move: old folder delta deletes om-old-1 before destination folder is read.
    // Thread leaves every folder list (thread_folder deleted, content/AI fields cleared) but keeps thread & thread_link.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        deletedProviderMessageIds: ['om-old-1'],
      },
      { actor: sysActor, orgId },
    );

    const midState = await withAdmin(async (c) => {
      const t = (
        await c.query<{
          id: string;
          message_count: number;
          subject: string;
          snippet: string;
          participants: unknown;
          ai_summary: string | null;
          ai_category: string | null;
          ai_action_items: unknown;
          ai_tainted: boolean;
          ai_updated_at: string | null;
        }>(
          `SELECT id, message_count, subject, snippet, participants, ai_summary, ai_category, ai_action_items, ai_tainted, ai_updated_at
           FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
          [orgId, seeded.m1.thread_id],
        )
      ).rows;
      const tf = (
        await c.query(`SELECT id FROM ludy_mail.thread_folder WHERE org_id = $1 AND thread_id = $2`, [
          orgId,
          seeded.m1.thread_id,
        ])
      ).rows;
      const links = (
        await c.query(`SELECT target_id FROM ludy_mail.thread_link WHERE org_id = $1 AND thread_id = $2`, [
          orgId,
          seeded.m1.thread_id,
        ])
      ).rows;
      return { t, tf, links };
    });
    expect(midState.t).toEqual([
      {
        id: seeded.m1.thread_id,
        message_count: 0,
        subject: '',
        snippet: '',
        participants: [],
        ai_summary: null,
        ai_category: null,
        ai_action_items: null,
        ai_tainted: false,
        ai_updated_at: null,
      },
    ]);
    expect(midState.tf).toHaveLength(0);
    expect(midState.links).toEqual([{ target_id: dealId }]);
    const unfilteredMid = await api.query<MailThreadListResult>(
      'mail.thread.list',
      { mailboxId: box.id },
      { actor: asUser(owner.id), orgId },
    );
    expect(unfilteredMid.items.some((item) => item.id === seeded.m1.thread_id)).toBe(false);

    // Destination folder is read on a later pass with a new Outlook id -> re-attaches to same thread & links.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [
          {
            ...baseMsg,
            providerMessageId: 'om-new-1',
            providerThreadId: 'conv-move-1',
            providerFolderIds: ['projects-1'],
            rfcMessageId: '<move-1@example.com>',
            subject: 'Moved across passes',
          },
        ],
      },
      { actor: sysActor, orgId },
    );

    const afterCrossPass = await withAdmin(async (c) => {
      const m = (
        await c.query<{ thread_id: string; provider_folder_id: string }>(
          `SELECT m.thread_id, f.provider_folder_id
           FROM ludy_mail.message m
           JOIN ludy_mail.folder f ON f.org_id = m.org_id AND f.id = m.folder_id
           WHERE m.org_id = $1 AND m.provider_message_id = 'om-new-1'`,
          [orgId],
        )
      ).rows;
      const t = (
        await c.query<{ message_count: number }>(
          `SELECT message_count FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
          [orgId, seeded.m1.thread_id],
        )
      ).rows[0];
      const links = (
        await c.query(`SELECT target_id FROM ludy_mail.thread_link WHERE org_id = $1 AND thread_id = $2`, [
          orgId,
          seeded.m1.thread_id,
        ])
      ).rows;
      return { m, t, links };
    });
    expect(afterCrossPass.m).toEqual([{ thread_id: seeded.m1.thread_id, provider_folder_id: 'projects-1' }]);
    expect(afterCrossPass.t?.message_count).toBe(1);
    expect(afterCrossPass.links).toEqual([{ target_id: dealId }]);

    // 2) Same-pass / chunked move: flush 1 carries pendingDeletedProviderMessageIds, flush 2 carries deletedProviderMessageIds.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [
          {
            ...baseMsg,
            providerMessageId: 'om-new-2',
            providerThreadId: 'conv-move-2',
            providerFolderIds: ['projects-1'],
            rfcMessageId: '<move-2@example.com>',
            subject: 'Moved in chunked pass',
          },
        ],
        pendingDeletedProviderMessageIds: ['om-old-2'],
      },
      { actor: sysActor, orgId },
    );
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        deletedProviderMessageIds: ['om-old-2'],
      },
      { actor: sysActor, orgId },
    );

    const afterChunked = await withAdmin(async (c) =>
      (
        await c.query<{ id: string; thread_id: string; provider_message_id: string; provider_folder_id: string }>(
          `SELECT m.id, m.thread_id, m.provider_message_id, f.provider_folder_id
           FROM ludy_mail.message m
           JOIN ludy_mail.folder f ON f.org_id = m.org_id AND f.id = m.folder_id
           WHERE m.org_id = $1 AND m.thread_id = $2`,
          [orgId, seeded.m2.thread_id],
        )
      ).rows,
    );
    expect(afterChunked).toEqual([
      {
        id: seeded.m2.id,
        thread_id: seeded.m2.thread_id,
        provider_message_id: 'om-new-2',
        provider_folder_id: 'projects-1',
      },
    ]);

    // 3) Deleted folder pruning: incomplete listing (pruneMissingCustomFolders omitted) deletes nothing.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        presentProviderFolderIds: ['inbox-1', 'projects-1'],
      },
      { actor: sysActor, orgId },
    );
    const beforePrune = await withAdmin(async (c) =>
      (
        await c.query(`SELECT id FROM ludy_mail.folder WHERE org_id = $1 AND provider_folder_id = 'old-proj'`, [orgId])
      ).rows,
    );
    expect(beforePrune).toHaveLength(1);

    // Complete listing prunes old-proj, its message, and its unlinked empty thread while keeping inbox-1 & projects-1.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        pruneMissingCustomFolders: true,
        presentProviderFolderIds: ['inbox-1', 'projects-1'],
      },
      { actor: sysActor, orgId },
    );
    const afterPrune = await withAdmin(async (c) => {
      const folders = (
        await c.query<{ provider_folder_id: string }>(
          `SELECT provider_folder_id FROM ludy_mail.folder WHERE org_id = $1 AND mailbox_id = $2 ORDER BY provider_folder_id`,
          [orgId, box.id],
        )
      ).rows.map((r) => r.provider_folder_id);
      const goneMsg = (
        await c.query(`SELECT id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'om-gone-1'`, [
          orgId,
        ])
      ).rows;
      const goneThread = (
        await c.query(`SELECT id FROM ludy_mail.thread WHERE org_id = $1 AND provider_thread_id = 'conv-gone-1'`, [
          orgId,
        ])
      ).rows;
      return { folders, goneMsg, goneThread };
    });
    expect(afterPrune.folders).not.toContain('old-proj');
    expect(afterPrune.folders).toEqual(expect.arrayContaining(['inbox-1', 'projects-1']));
    expect(afterPrune.goneMsg).toHaveLength(0);
    expect(afterPrune.goneThread).toHaveLength(0);
  });

  it('aliases IMAP sent copies filed in custom folders instead of bouncing between Sent and custom (#13850)', async () => {
    const owner = await newUser('owner-imap-sent-custom-13850');
    const { orgId } = await createOrg(api, asUser(owner.id), 'IMAP Sent Custom Org');
    const box = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'me@example.com', displayName: 'IMAP Shared' },
      { actor: asUser(owner.id), orgId },
    );
    const sysActor = { type: 'system' as const, component: 'mail.sync' };
    const sentAt = new Date(Date.UTC(2026, 11, 2, 9)).toISOString();

    const makeOutbound = (
      folder: string,
      uid: number,
      rfcMessageId: string,
      isSentFolder: boolean,
    ) => ({
      providerMessageId: `imap:${folder}:7:${uid}`,
      // Real connector shape: Sent derives imap-msg:<id>, custom folders use imap:<folder>:<uv>:<uid>.
      providerThreadId: isSentFolder ? `imap-msg:${rfcMessageId.replace(/^<|>$/g, '')}` : `imap:${folder}:7:${uid}`,
      providerFolderIds: [folder],
      providerUid: uid,
      rfcMessageId,
      direction: 'outbound' as const,
      fromAddress: 'me@example.com',
      fromName: 'Me',
      toAddresses: [{ email: 'cust@example.com', name: null }],
      ccAddresses: [],
      bccAddresses: [],
      subject: 'Quote',
      bodyText: 'Sent quote',
      isRead: true,
      isFlagged: false,
      labels: [],
      sentAt,
      attachments: [],
    });

    // Case A: Sent synced first (UID 11), custom folder copy arrives second (UID 21).
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [
          { providerFolderId: 'Sent', name: 'Sent', kind: 'sent', sortOrder: 20, imapUidvalidity: 7 },
          { providerFolderId: 'Projects', name: 'Projects', kind: 'custom', sortOrder: 100, imapUidvalidity: 7 },
          { providerFolderId: 'Clients', name: 'Clients', kind: 'custom', sortOrder: 101, imapUidvalidity: 7 },
          { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10, imapUidvalidity: 7 },
        ],
        messages: [makeOutbound('Sent', 11, '<sent-first@example.com>', true)],
      },
      { actor: sysActor, orgId },
    );
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [makeOutbound('Projects', 21, '<sent-first@example.com>', false)],
      },
      { actor: sysActor, orgId },
    );

    // Case B: Custom folder synced first (UID 31) with a CRM link, Sent copy arrives second (UID 41) with imap-msg threadId.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [makeOutbound('Projects', 31, '<custom-first@example.com>', false)],
      },
      { actor: sysActor, orgId },
    );
    const customFirstDealId = randomUUID();
    const customFirstThreadId = await withAdmin(async (c) => {
      const tid = (
        await c.query<{ thread_id: string }>(
          `SELECT thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'imap:Projects:7:31'`,
          [orgId],
        )
      ).rows[0]!.thread_id;
      await c.query(
        `INSERT INTO ludy_mail.thread_link (org_id, mailbox_id, thread_id, target_kind, target_id, created_by)
         VALUES ($1, $2, $3, 'crm_deal', $4, $5)`,
        [orgId, box.id, tid, customFirstDealId, owner.id],
      );
      return tid;
    });
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [makeOutbound('Sent', 41, '<custom-first@example.com>', true)],
      },
      { actor: sysActor, orgId },
    );

    // Case C: Sent email filed in two custom folders with no Sent copy -> aliases second folder without bouncing.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [makeOutbound('Projects', 51, '<two-custom@example.com>', false)],
      },
      { actor: sysActor, orgId },
    );
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [makeOutbound('Clients', 61, '<two-custom@example.com>', false)],
      },
      { actor: sysActor, orgId },
    );

    // Case D: Inbound copy/label across INBOX + Projects deduplicates via imap_duplicate_uid.
    const makeInbound = (folder: string, uid: number, rfcMessageId: string) => ({
      providerMessageId: `imap:${folder}:7:${uid}`,
      providerThreadId: `imap:${folder}:7:${uid}`,
      providerFolderIds: [folder],
      providerUid: uid,
      rfcMessageId,
      direction: 'inbound' as const,
      fromAddress: 'vendor@partner.test',
      fromName: 'Vendor',
      toAddresses: [{ email: 'me@example.com', name: null }],
      ccAddresses: [],
      bccAddresses: [],
      subject: 'Invoice',
      bodyText: 'Inbound body',
      isRead: false,
      isFlagged: false,
      labels: [],
      sentAt,
      attachments: [],
    });
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [makeInbound('INBOX', 71, '<inbound-dup@example.com>')],
      },
      { actor: sysActor, orgId },
    );
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [makeInbound('Projects', 81, '<inbound-dup@example.com>')],
      },
      { actor: sysActor, orgId },
    );

    // Case E: Inbound IMAP move across passes (INBOX deleted before Projects read) keeps linked thread & link.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [makeInbound('INBOX', 91, '<inbound-move@example.com>')],
      },
      { actor: sysActor, orgId },
    );
    const inboundMoveDealId = randomUUID();
    const inboundMoveThreadId = await withAdmin(async (c) => {
      const tid = (
        await c.query<{ thread_id: string }>(
          `SELECT thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'imap:INBOX:7:91'`,
          [orgId],
        )
      ).rows[0]!.thread_id;
      await c.query(
        `INSERT INTO ludy_mail.thread_link (org_id, mailbox_id, thread_id, target_kind, target_id, created_by)
         VALUES ($1, $2, $3, 'crm_deal', $4, $5)`,
        [orgId, box.id, tid, inboundMoveDealId, owner.id],
      );
      return tid;
    });
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        deletedProviderUids: [{ providerFolderId: 'INBOX', uid: 91 }],
      },
      { actor: sysActor, orgId },
    );
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [makeInbound('Projects', 92, '<inbound-move@example.com>')],
      },
      { actor: sysActor, orgId },
    );

    const state = await withAdmin(async (c) => {
      const msgs = (
        await c.query<{ rfc_message_id: string; provider_folder_id: string; provider_uid: string; thread_id: string }>(
          `SELECT m.rfc_message_id, f.provider_folder_id, m.provider_uid, m.thread_id
           FROM ludy_mail.message m
           JOIN ludy_mail.folder f ON f.org_id = m.org_id AND f.id = m.folder_id
           WHERE m.org_id = $1 AND m.mailbox_id = $2
           ORDER BY m.rfc_message_id`,
          [orgId, box.id],
        )
      ).rows;
      const aliases = (
        await c.query<{
          dup_folder: string;
          dup_uid: string;
          kept_folder: string;
          kept_uid: string;
        }>(
          `SELECT df.provider_folder_id AS dup_folder, d.duplicate_uid::text AS dup_uid,
                  kf.provider_folder_id AS kept_folder, d.kept_uid::text AS kept_uid
           FROM ludy_mail.imap_duplicate_uid d
           JOIN ludy_mail.folder df ON df.org_id = d.org_id AND df.id = d.folder_id
           JOIN ludy_mail.folder kf ON kf.org_id = d.org_id AND kf.id = d.kept_folder_id
           WHERE d.org_id = $1 AND d.mailbox_id = $2
           ORDER BY d.duplicate_uid`,
          [orgId, box.id],
        )
      ).rows;
      const links = (
        await c.query<{ thread_id: string; target_id: string }>(
          `SELECT thread_id, target_id FROM ludy_mail.thread_link WHERE org_id = $1 AND mailbox_id = $2 ORDER BY thread_id`,
          [orgId, box.id],
        )
      ).rows;
      return { msgs, aliases, links };
    });

    expect(state.msgs.map((m) => [m.rfc_message_id, m.provider_folder_id, m.provider_uid])).toEqual([
      ['<custom-first@example.com>', 'Sent', '41'],
      ['<inbound-dup@example.com>', 'INBOX', '71'],
      ['<inbound-move@example.com>', 'Projects', '92'],
      ['<sent-first@example.com>', 'Sent', '11'],
      ['<two-custom@example.com>', 'Projects', '51'],
    ]);
    // Custom-first outbound kept its original thread_id and link; inbound move re-attached to its original thread_id and link.
    expect(state.msgs.find((m) => m.rfc_message_id === '<custom-first@example.com>')?.thread_id).toBe(
      customFirstThreadId,
    );
    expect(state.msgs.find((m) => m.rfc_message_id === '<inbound-move@example.com>')?.thread_id).toBe(
      inboundMoveThreadId,
    );
    expect(state.links).toEqual(
      [
        { thread_id: customFirstThreadId, target_id: customFirstDealId },
        { thread_id: inboundMoveThreadId, target_id: inboundMoveDealId },
      ].sort((a, b) => a.thread_id.localeCompare(b.thread_id)),
    );
    expect(state.aliases).toEqual([
      { dup_folder: 'Projects', dup_uid: '21', kept_folder: 'Sent', kept_uid: '11' },
      { dup_folder: 'Projects', dup_uid: '31', kept_folder: 'Sent', kept_uid: '41' },
      { dup_folder: 'Clients', dup_uid: '61', kept_folder: 'Projects', kept_uid: '51' },
      { dup_folder: 'Projects', dup_uid: '81', kept_folder: 'INBOX', kept_uid: '71' },
    ]);

    // Case F: Inbound copy synced in custom folder first (UID 101), then INBOX arrives (UID 102) -> promotes to INBOX.
    await worker.execute(
      'mail.sync.apply',
      { mailboxId: box.id, messages: [makeInbound('Projects', 101, '<custom-first-in@example.com>')] },
      { actor: sysActor, orgId },
    );
    await worker.execute(
      'mail.sync.apply',
      { mailboxId: box.id, messages: [makeInbound('INBOX', 102, '<custom-first-in@example.com>')] },
      { actor: sysActor, orgId },
    );
    const caseF = await withAdmin(async (c) => {
      const m = (
        await c.query<{ provider_folder_id: string; provider_uid: string }>(
          `SELECT f.provider_folder_id, m.provider_uid
           FROM ludy_mail.message m
           JOIN ludy_mail.folder f ON f.org_id = m.org_id AND f.id = m.folder_id
           WHERE m.org_id = $1 AND m.mailbox_id = $2 AND m.rfc_message_id = '<custom-first-in@example.com>'`,
          [orgId, box.id],
        )
      ).rows;
      const a = (
        await c.query<{ dup_folder: string; dup_uid: string; kept_folder: string; kept_uid: string }>(
          `SELECT df.provider_folder_id AS dup_folder, d.duplicate_uid::text AS dup_uid,
                  kf.provider_folder_id AS kept_folder, d.kept_uid::text AS kept_uid
           FROM ludy_mail.imap_duplicate_uid d
           JOIN ludy_mail.folder df ON df.org_id = d.org_id AND df.id = d.folder_id
           JOIN ludy_mail.folder kf ON kf.org_id = d.org_id AND kf.id = d.kept_folder_id
           WHERE d.org_id = $1 AND d.mailbox_id = $2 AND d.duplicate_uid = 101`,
          [orgId, box.id],
        )
      ).rows;
      return { m, a };
    });
    expect(caseF.m).toEqual([{ provider_folder_id: 'INBOX', provider_uid: '102' }]);
    expect(caseF.a).toEqual([{ dup_folder: 'Projects', dup_uid: '101', kept_folder: 'INBOX', kept_uid: '102' }]);

    // Case G: Linked Sent email (imap-msg:<id>) deleted from Sent, then arrives in custom folder -> keeps thread & link.
    await worker.execute(
      'mail.sync.apply',
      { mailboxId: box.id, messages: [makeOutbound('Sent', 111, '<sent-to-custom@example.com>', true)] },
      { actor: sysActor, orgId },
    );
    const sentMoveDealId = randomUUID();
    const sentMoveThreadId = await withAdmin(async (c) => {
      const tid = (
        await c.query<{ thread_id: string }>(
          `SELECT thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'imap:Sent:7:111'`,
          [orgId],
        )
      ).rows[0]!.thread_id;
      await c.query(
        `INSERT INTO ludy_mail.thread_link (org_id, mailbox_id, thread_id, target_kind, target_id, created_by)
         VALUES ($1, $2, $3, 'crm_deal', $4, $5)`,
        [orgId, box.id, tid, sentMoveDealId, owner.id],
      );
      return tid;
    });
    await worker.execute(
      'mail.sync.apply',
      { mailboxId: box.id, deletedProviderUids: [{ providerFolderId: 'Sent', uid: 111 }] },
      { actor: sysActor, orgId },
    );
    await worker.execute(
      'mail.sync.apply',
      { mailboxId: box.id, messages: [makeOutbound('Projects', 112, '<sent-to-custom@example.com>', false)] },
      { actor: sysActor, orgId },
    );
    const caseG = await withAdmin(async (c) =>
      (
        await c.query<{ thread_id: string }>(
          `SELECT thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'imap:Projects:7:112'`,
          [orgId],
        )
      ).rows,
    );
    expect(caseG).toEqual([{ thread_id: sentMoveThreadId }]);

    // Case H: IMAP custom folder rename OldName -> NewName prunes OldName before NewName syncs, preserving linked thread.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [{ providerFolderId: 'OldName', name: 'OldName', kind: 'custom', sortOrder: 102, imapUidvalidity: 7 }],
        messages: [makeInbound('OldName', 121, '<renamed-folder@example.com>')],
      },
      { actor: sysActor, orgId },
    );
    const renameDealId = randomUUID();
    const renameThreadId = await withAdmin(async (c) => {
      const tid = (
        await c.query<{ thread_id: string }>(
          `SELECT thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'imap:OldName:7:121'`,
          [orgId],
        )
      ).rows[0]!.thread_id;
      await c.query(
        `INSERT INTO ludy_mail.thread_link (org_id, mailbox_id, thread_id, target_kind, target_id, created_by)
         VALUES ($1, $2, $3, 'crm_deal', $4, $5)`,
        [orgId, box.id, tid, renameDealId, owner.id],
      );
      return tid;
    });
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        pruneMissingCustomFolders: true,
        presentProviderFolderIds: ['INBOX', 'Sent', 'Projects', 'Clients', 'NewName'],
      },
      { actor: sysActor, orgId },
    );
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [{ providerFolderId: 'NewName', name: 'NewName', kind: 'custom', sortOrder: 103, imapUidvalidity: 7 }],
        messages: [makeInbound('NewName', 122, '<renamed-folder@example.com>')],
      },
      { actor: sysActor, orgId },
    );
    const caseH = await withAdmin(async (c) => {
      const oldFolder = (
        await c.query(`SELECT id FROM ludy_mail.folder WHERE org_id = $1 AND provider_folder_id = 'OldName'`, [orgId])
      ).rows;
      const msg = (
        await c.query<{ thread_id: string; provider_folder_id: string }>(
          `SELECT m.thread_id, f.provider_folder_id
           FROM ludy_mail.message m
           JOIN ludy_mail.folder f ON f.org_id = m.org_id AND f.id = m.folder_id
           WHERE m.org_id = $1 AND m.provider_message_id = 'imap:NewName:7:122'`,
          [orgId],
        )
      ).rows;
      return { oldFolder, msg };
    });
    expect(caseH.oldFolder).toHaveLength(0);
    expect(caseH.msg).toEqual([{ thread_id: renameThreadId, provider_folder_id: 'NewName' }]);

    // Case I: Multi-message linked IMAP thread (root m1 + reply m2) deleted root-first in INBOX, then synced in Projects.
    // Must rekey by earliest message (m1) so both m1 and m2 stay in the original linked thread.
    const tRoot = new Date(Date.UTC(2026, 11, 3, 8)).toISOString();
    const tReply = new Date(Date.UTC(2026, 11, 3, 9)).toISOString();
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [
          { ...makeInbound('INBOX', 131, '<multi-root@example.com>'), sentAt: tRoot, subject: 'Multi root' },
          {
            ...makeInbound('INBOX', 132, '<multi-reply@example.com>'),
            sentAt: tReply,
            inReplyTo: '<multi-root@example.com>',
            referencesIds: ['<multi-root@example.com>'],
            subject: 'Re: Multi root',
          },
        ],
      },
      { actor: sysActor, orgId },
    );
    const multiDealId = randomUUID();
    const multiThreadId = await withAdmin(async (c) => {
      const tid = (
        await c.query<{ thread_id: string }>(
          `SELECT thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'imap:INBOX:7:131'`,
          [orgId],
        )
      ).rows[0]!.thread_id;
      await c.query(
        `INSERT INTO ludy_mail.thread_link (org_id, mailbox_id, thread_id, target_kind, target_id, created_by)
         VALUES ($1, $2, $3, 'crm_deal', $4, $5)`,
        [orgId, box.id, tid, multiDealId, owner.id],
      );
      return tid;
    });
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        deletedProviderUids: [
          { providerFolderId: 'INBOX', uid: 131 },
          { providerFolderId: 'INBOX', uid: 132 },
        ],
      },
      { actor: sysActor, orgId },
    );
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [
          { ...makeInbound('Projects', 141, '<multi-root@example.com>'), sentAt: tRoot, subject: 'Multi root' },
          {
            ...makeInbound('Projects', 142, '<multi-reply@example.com>'),
            sentAt: tReply,
            inReplyTo: '<multi-root@example.com>',
            referencesIds: ['<multi-root@example.com>'],
            subject: 'Re: Multi root',
          },
        ],
      },
      { actor: sysActor, orgId },
    );
    const caseI = await withAdmin(async (c) =>
      (
        await c.query<{ rfc_message_id: string; thread_id: string }>(
          `SELECT rfc_message_id, thread_id FROM ludy_mail.message
           WHERE org_id = $1 AND rfc_message_id IN ('<multi-root@example.com>', '<multi-reply@example.com>')
           ORDER BY rfc_message_id`,
          [orgId],
        )
      ).rows,
    );
    expect(caseI).toEqual([
      { rfc_message_id: '<multi-reply@example.com>', thread_id: multiThreadId },
      { rfc_message_id: '<multi-root@example.com>', thread_id: multiThreadId },
    ]);

    // Case J: Alias keeps thread_folder placement in the custom folder (visible in both Inbox and Projects).
    const caseJFolders = await withAdmin(async (c) =>
      (
        await c.query<{ provider_folder_id: string }>(
          `SELECT f.provider_folder_id
           FROM ludy_mail.message m
           JOIN ludy_mail.thread_folder tf ON tf.org_id = m.org_id AND tf.mailbox_id = m.mailbox_id AND tf.thread_id = m.thread_id
           JOIN ludy_mail.folder f ON f.org_id = tf.org_id AND f.id = tf.folder_id
           WHERE m.org_id = $1 AND m.rfc_message_id = '<inbound-dup@example.com>'
           ORDER BY f.provider_folder_id`,
          [orgId],
        )
      ).rows.map((r) => r.provider_folder_id),
    );
    expect(caseJFolders).toEqual(['INBOX', 'Projects']);

    // Case K: Thread with INBOX + Sent reply moved via mail.thread.move(targetFolderId) to a custom folder;
    // when that custom folder is pruned, INBOX placement is restored despite the Sent placement staying.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [{ providerFolderId: 'MoveTarget', name: 'MoveTarget', kind: 'custom', sortOrder: 104, imapUidvalidity: 7 }],
        messages: [
          { ...makeInbound('INBOX', 151, '<replied-move@example.com>'), sentAt: tRoot, subject: 'Replied thread' },
          {
            ...makeOutbound('Sent', 152, '<replied-move-reply@example.com>', true),
            sentAt: tReply,
            inReplyTo: '<replied-move@example.com>',
            referencesIds: ['<replied-move@example.com>'],
            subject: 'Re: Replied thread',
          },
        ],
      },
      { actor: sysActor, orgId },
    );
    const caseKMeta = await withAdmin(async (c) => {
      const tid = (
        await c.query<{ thread_id: string }>(
          `SELECT thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'imap:INBOX:7:151'`,
          [orgId],
        )
      ).rows[0]!.thread_id;
      const moveFolderId = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_mail.folder WHERE org_id = $1 AND mailbox_id = $2 AND provider_folder_id = 'MoveTarget'`,
          [orgId, box.id],
        )
      ).rows[0]!.id;
      return { tid, moveFolderId };
    });
    await api.execute(
      'mail.thread.move',
      { threadId: caseKMeta.tid, targetFolderId: caseKMeta.moveFolderId },
      { actor: asUser(owner.id), orgId },
    );
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        pruneMissingCustomFolders: true,
        presentProviderFolderIds: ['INBOX', 'Sent', 'Projects', 'Clients', 'NewName'],
      },
      { actor: sysActor, orgId },
    );
    const caseKFolders = await withAdmin(async (c) =>
      (
        await c.query<{ provider_folder_id: string }>(
          `SELECT f.provider_folder_id
           FROM ludy_mail.thread_folder tf
           JOIN ludy_mail.folder f ON f.org_id = tf.org_id AND f.id = tf.folder_id
           WHERE tf.org_id = $1 AND tf.thread_id = $2
           ORDER BY f.provider_folder_id`,
          [orgId, caseKMeta.tid],
        )
      ).rows.map((r) => r.provider_folder_id),
    );
    expect(caseKFolders).toEqual(['INBOX', 'Sent']);

    // Case L: UIDVALIDITY reset + re-downloaded message in the SAME mail.sync.apply keeps thread_id and link.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [{ providerFolderId: 'ResetFolder', name: 'ResetFolder', kind: 'custom', sortOrder: 105, imapUidvalidity: 7 }],
        messages: [makeInbound('ResetFolder', 161, '<reset-linked@example.com>')],
      },
      { actor: sysActor, orgId },
    );
    const resetDealId = randomUUID();
    const resetThreadId = await withAdmin(async (c) => {
      const tid = (
        await c.query<{ thread_id: string }>(
          `SELECT thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'imap:ResetFolder:7:161'`,
          [orgId],
        )
      ).rows[0]!.thread_id;
      await c.query(
        `INSERT INTO ludy_mail.thread_link (org_id, mailbox_id, thread_id, target_kind, target_id, created_by)
         VALUES ($1, $2, $3, 'crm_deal', $4, $5)`,
        [orgId, box.id, tid, resetDealId, owner.id],
      );
      return tid;
    });
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [
          {
            providerFolderId: 'ResetFolder',
            name: 'ResetFolder',
            kind: 'custom',
            sortOrder: 105,
            imapUidvalidity: 8,
            uidvalidityReset: true,
          },
        ],
        messages: [
          {
            ...makeInbound('ResetFolder', 1, '<reset-linked@example.com>'),
            providerMessageId: 'imap:ResetFolder:8:1',
            providerThreadId: 'imap:ResetFolder:8:1',
          },
        ],
      },
      { actor: sysActor, orgId },
    );
    const caseL = await withAdmin(async (c) =>
      (
        await c.query<{ thread_id: string }>(
          `SELECT thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'imap:ResetFolder:8:1'`,
          [orgId],
        )
      ).rows,
    );
    expect(caseL).toEqual([{ thread_id: resetThreadId }]);

    // Case M: Inbound message removed & returned to INBOX with a new UID in the same batch updates in place,
    // keeping message.id, thread_id, thread_link, and pii_erased_at (without aliasing the deleted UID).
    await worker.execute(
      'mail.sync.apply',
      { mailboxId: box.id, messages: [makeInbound('INBOX', 171, '<returned-uid@example.com>')] },
      { actor: sysActor, orgId },
    );
    const caseMSeed = await withAdmin(async (c) => {
      const row = (
        await c.query<{ id: string; thread_id: string }>(
          `UPDATE ludy_mail.message
           SET pii_erased_at = now(), from_address = 'redacted@erased.invalid'
           WHERE org_id = $1 AND provider_message_id = 'imap:INBOX:7:171'
           RETURNING id, thread_id`,
          [orgId],
        )
      ).rows[0]!;
      return row;
    });
    // A copy of the erased INBOX message in a custom folder must alias the erased row without re-importing PII.
    await worker.execute(
      'mail.sync.apply',
      { mailboxId: box.id, messages: [makeInbound('Projects', 173, '<returned-uid@example.com>')] },
      { actor: sysActor, orgId },
    );
    const erasedCustomCheck = await withAdmin(async (c) =>
      (
        await c.query<{ id: string; from_address: string; pii_erased_at: string | null }>(
          `SELECT id, from_address, pii_erased_at::text
           FROM ludy_mail.message
           WHERE org_id = $1 AND rfc_message_id = '<returned-uid@example.com>'`,
          [orgId],
        )
      ).rows,
    );
    expect(erasedCustomCheck).toHaveLength(1);
    expect(erasedCustomCheck[0]?.from_address).toBe('redacted@erased.invalid');
    expect(erasedCustomCheck[0]?.pii_erased_at).not.toBeNull();
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [makeInbound('INBOX', 172, '<returned-uid@example.com>')],
        deletedProviderUids: [
          { providerFolderId: 'INBOX', uid: 171 },
          { providerFolderId: 'Projects', uid: 173 },
        ],
      },
      { actor: sysActor, orgId },
    );
    const caseM = await withAdmin(async (c) => {
      const msgs = (
        await c.query<{ id: string; thread_id: string; provider_uid: string; pii_erased_at: string | null }>(
          `SELECT id, thread_id, provider_uid, pii_erased_at::text
           FROM ludy_mail.message
           WHERE org_id = $1 AND rfc_message_id = '<returned-uid@example.com>'`,
          [orgId],
        )
      ).rows;
      const aliases = (
        await c.query(
          `SELECT id FROM ludy_mail.imap_duplicate_uid WHERE org_id = $1 AND duplicate_uid = 171`,
          [orgId],
        )
      ).rows;
      return { msgs, aliases };
    });
    expect(caseM.msgs).toHaveLength(1);
    expect(caseM.msgs[0]?.id).toBe(caseMSeed.id);
    expect(caseM.msgs[0]?.thread_id).toBe(caseMSeed.thread_id);
    expect(caseM.msgs[0]?.provider_uid).toBe('172');
    expect(caseM.msgs[0]?.pii_erased_at).not.toBeNull();
    expect(caseM.aliases).toHaveLength(0);

    // Case O: Outbound custom-folder email removed & returned with a new UID keeps message.id and thread_id.
    await worker.execute(
      'mail.sync.apply',
      { mailboxId: box.id, messages: [makeOutbound('Projects', 191, '<out-returned-uid@example.com>', false)] },
      { actor: sysActor, orgId },
    );
    const caseOSeed = await withAdmin(async (c) =>
      (
        await c.query<{ id: string; thread_id: string }>(
          `SELECT id, thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'imap:Projects:7:191'`,
          [orgId],
        )
      ).rows[0]!,
    );
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [makeOutbound('Projects', 192, '<out-returned-uid@example.com>', false)],
        deletedProviderUids: [{ providerFolderId: 'Projects', uid: 191 }],
      },
      { actor: sysActor, orgId },
    );
    const caseO = await withAdmin(async (c) =>
      (
        await c.query<{ id: string; thread_id: string; provider_uid: string }>(
          `SELECT id, thread_id, provider_uid FROM ludy_mail.message WHERE org_id = $1 AND rfc_message_id = '<out-returned-uid@example.com>'`,
          [orgId],
        )
      ).rows,
    );
    expect(caseO).toEqual([{ id: caseOSeed.id, thread_id: caseOSeed.thread_id, provider_uid: '192' }]);

    // Case P: Trashed thread whose custom copy arrives later records the alias but does NOT add a custom placement.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [{ providerFolderId: 'Trash', name: 'Trash', kind: 'trash', sortOrder: 60, imapUidvalidity: 7 }],
        messages: [makeInbound('INBOX', 201, '<trashed-with-copy@example.com>')],
      },
      { actor: sysActor, orgId },
    );
    const casePThreadId = await withAdmin(async (c) =>
      (
        await c.query<{ thread_id: string }>(
          `SELECT thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'imap:INBOX:7:201'`,
          [orgId],
        )
      ).rows[0]!.thread_id,
    );
    await api.execute(
      'mail.thread.move',
      { threadId: casePThreadId, targetFolderKind: 'trash' },
      { actor: asUser(owner.id), orgId },
    );
    await worker.execute(
      'mail.sync.apply',
      { mailboxId: box.id, messages: [makeInbound('Projects', 202, '<trashed-with-copy@example.com>')] },
      { actor: sysActor, orgId },
    );
    const casePFolders = await withAdmin(async (c) =>
      (
        await c.query<{ provider_folder_id: string }>(
          `SELECT f.provider_folder_id
           FROM ludy_mail.thread_folder tf
           JOIN ludy_mail.folder f ON f.org_id = tf.org_id AND f.id = tf.folder_id
           WHERE tf.org_id = $1 AND tf.thread_id = $2
           ORDER BY f.provider_folder_id`,
          [orgId, casePThreadId],
        )
      ).rows.map((r) => r.provider_folder_id),
    );
    expect(casePFolders).toEqual(['TRASH']);

    // Promoting a trashed thread's alias when the INBOX copy is deleted must NOT re-add a Projects placement.
    await worker.execute(
      'mail.sync.apply',
      { mailboxId: box.id, deletedProviderUids: [{ providerFolderId: 'INBOX', uid: 201 }] },
      { actor: sysActor, orgId },
    );
    const casePAfterPromote = await withAdmin(async (c) =>
      (
        await c.query<{ provider_folder_id: string }>(
          `SELECT f.provider_folder_id
           FROM ludy_mail.thread_folder tf
           JOIN ludy_mail.folder f ON f.org_id = tf.org_id AND f.id = tf.folder_id
           WHERE tf.org_id = $1 AND tf.thread_id = $2
           ORDER BY f.provider_folder_id`,
          [orgId, casePThreadId],
        )
      ).rows.map((r) => r.provider_folder_id),
    );
    expect(casePAfterPromote).toEqual(['TRASH']);

    // Custom-first counterpart: custom copy synced first, user trashed it in Ludy, then INBOX promotes
    // the row to INBOX without adding an Inbox placement back.
    await worker.execute(
      'mail.sync.apply',
      { mailboxId: box.id, messages: [makeInbound('Projects', 211, '<custom-trashed-promote@example.com>')] },
      { actor: sysActor, orgId },
    );
    const caseP2ThreadId = await withAdmin(async (c) =>
      (
        await c.query<{ thread_id: string }>(
          `SELECT thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'imap:Projects:7:211'`,
          [orgId],
        )
      ).rows[0]!.thread_id,
    );
    await api.execute(
      'mail.thread.move',
      { threadId: caseP2ThreadId, targetFolderKind: 'trash' },
      { actor: asUser(owner.id), orgId },
    );
    await worker.execute(
      'mail.sync.apply',
      { mailboxId: box.id, messages: [makeInbound('INBOX', 212, '<custom-trashed-promote@example.com>')] },
      { actor: sysActor, orgId },
    );
    const caseP2Folders = await withAdmin(async (c) =>
      (
        await c.query<{ provider_folder_id: string }>(
          `SELECT f.provider_folder_id
           FROM ludy_mail.thread_folder tf
           JOIN ludy_mail.folder f ON f.org_id = tf.org_id AND f.id = tf.folder_id
           WHERE tf.org_id = $1 AND tf.thread_id = $2
           ORDER BY f.provider_folder_id`,
          [orgId, caseP2ThreadId],
        )
      ).rows.map((r) => r.provider_folder_id),
    );
    expect(caseP2Folders).toEqual(['TRASH']);

    // Case Q: Linked thread with INBOX root + Sent reply; delete the INBOX root UID and sync it in Projects.
    // Rekeying the root row by movedKey keeps both messages and the link on the exact same thread (O(1) lookup).
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [
          { ...makeInbound('INBOX', 221, '<root-with-reply@example.com>'), sentAt: tRoot, subject: 'Root with reply' },
          {
            ...makeOutbound('Sent', 222, '<reply-to-moved-root@example.com>', true),
            sentAt: tReply,
            inReplyTo: '<root-with-reply@example.com>',
            referencesIds: ['<root-with-reply@example.com>'],
            subject: 'Re: Root with reply',
          },
        ],
      },
      { actor: sysActor, orgId },
    );
    const caseQDealId = randomUUID();
    const caseQThreadId = await withAdmin(async (c) => {
      const tid = (
        await c.query<{ thread_id: string }>(
          `SELECT thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'imap:INBOX:7:221'`,
          [orgId],
        )
      ).rows[0]!.thread_id;
      await c.query(
        `INSERT INTO ludy_mail.thread_link (org_id, mailbox_id, thread_id, target_kind, target_id, created_by)
         VALUES ($1, $2, $3, 'crm_deal', $4, $5)`,
        [orgId, box.id, tid, caseQDealId, owner.id],
      );
      return tid;
    });
    await worker.execute(
      'mail.sync.apply',
      { mailboxId: box.id, deletedProviderUids: [{ providerFolderId: 'INBOX', uid: 221 }] },
      { actor: sysActor, orgId },
    );
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [{ ...makeInbound('Projects', 223, '<root-with-reply@example.com>'), sentAt: tRoot, subject: 'Root with reply' }],
      },
      { actor: sysActor, orgId },
    );
    const caseQ = await withAdmin(async (c) => {
      const msgs = (
        await c.query<{ thread_id: string }>(
          `SELECT thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'imap:Projects:7:223'`,
          [orgId],
        )
      ).rows;
      const links = (
        await c.query<{ target_id: string }>(
          `SELECT target_id FROM ludy_mail.thread_link WHERE org_id = $1 AND thread_id = $2`,
          [orgId, caseQThreadId],
        )
      ).rows;
      return { msgs, links };
    });
    expect(caseQ.msgs).toEqual([{ thread_id: caseQThreadId }]);
    expect(caseQ.links).toEqual([{ target_id: caseQDealId }]);
  });

  it('preserves detached PDPL erasure tombstones across folder prunes, deletes, moves, and uidvalidity resets (#13850)', async () => {
    const owner = await newUser('owner-pdpl-tombstone');
    const { orgId } = await createOrg(api, asUser(owner.id), 'PDPL Tombstone Org');
    const box = await api.execute<MailMailboxView>(
      'mail.mailbox.connect_shared',
      { provider: 'sandbox', emailAddress: 'me@example.com', displayName: 'PDPL Shared' },
      { actor: asUser(owner.id), orgId },
    );
    const sysActor = { type: 'system' as const, component: 'mail.sync' };
    const sentAt = new Date(Date.UTC(2026, 11, 5, 10)).toISOString();
    const htmlSha = sha256Hex(Buffer.from('<p>SECRET UNREDACTED HTML</p>', 'utf8'));
    const htmlKey = mailKey(orgId, htmlSha);
    const attSha = sha256Hex(Buffer.from('secret-pdf-bytes', 'utf8'));
    const attKey = mailKey(orgId, attSha);

    const makeFullInbound = (folder: string, uidv: number, uid: number, rfcMessageId: string, subject: string) => ({
      providerMessageId: `imap:${folder}:${uidv}:${uid}`,
      providerThreadId: `imap:${folder}:${uidv}:${uid}`,
      providerFolderIds: [folder],
      providerUid: uid,
      rfcMessageId,
      direction: 'inbound' as const,
      fromAddress: 'victim@customer.test',
      fromName: 'Secret Victim',
      toAddresses: [{ email: 'me@example.com', name: 'Me' }],
      ccAddresses: [],
      bccAddresses: [],
      subject,
      bodyText: 'Sensitive personal body text',
      sanitizedHtmlKey: htmlKey,
      hasRemoteImages: true,
      isRead: false,
      isFlagged: false,
      labels: [],
      sentAt,
      attachments: [
        {
          filename: 'id-card.pdf',
          contentType: 'application/pdf',
          sizeBytes: 16,
          sha256: attSha,
          storageKey: attKey,
          isInline: false,
          invoiceCandidate: false,
        },
      ],
    });

    const eraseMessage = async (providerMessageId: string) =>
      withAdmin(async (c) => {
        const row = (
          await c.query<{ id: string; thread_id: string }>(
            `UPDATE ludy_mail.message
             SET pii_erased_at = now(),
                 from_address = 'redacted@erased.invalid',
                 from_name = NULL,
                 to_addresses = '[]'::jsonb,
                 cc_addresses = '[]'::jsonb,
                 bcc_addresses = '[]'::jsonb,
                 subject = '[đã xóa]',
                 body_text = '[đã xóa]',
                 sanitized_html_key = NULL,
                 has_remote_images = false
             WHERE org_id = $1 AND provider_message_id = $2
             RETURNING id, thread_id`,
            [orgId, providerMessageId],
          )
        ).rows[0]!;
        await c.query(`DELETE FROM ludy_mail.message_attachment WHERE org_id = $1 AND message_id = $2`, [
          orgId,
          row.id,
        ]);
        await c.query(
          `UPDATE ludy_mail.thread
           SET subject = '[đã xóa]', snippet = '[đã xóa]', participants = '[]'::jsonb, has_attachments = false
           WHERE org_id = $1 AND id = $2`,
          [orgId, row.thread_id],
        );
        return row;
      });

    // Seed folders.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [
          { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10, imapUidvalidity: 7 },
          { providerFolderId: 'Trash', name: 'Trash', kind: 'trash', sortOrder: 60, imapUidvalidity: 7 },
          { providerFolderId: 'OldName', name: 'OldName', kind: 'custom', sortOrder: 100, imapUidvalidity: 7 },
          { providerFolderId: 'Projects', name: 'Projects', kind: 'custom', sortOrder: 101, imapUidvalidity: 7 },
        ],
        messages: [
          makeFullInbound('OldName', 7, 10, '<erased-rename@example.com>', 'Secret rename subject'),
          makeFullInbound('INBOX', 7, 30, '<erased-move@example.com>', 'Secret move subject'),
          makeFullInbound('Trash', 7, 40, '<erased-trash-reset@example.com>', 'Secret trash subject'),
        ],
      },
      { actor: sysActor, orgId },
    );

    const renameRow = await eraseMessage('imap:OldName:7:10');
    const moveRow = await eraseMessage('imap:INBOX:7:30');
    const trashRow = await eraseMessage('imap:Trash:7:40');

    // 1. Custom folder rename across separate applies: OldName is pruned cleanly, tombstone stays detached
    // without a Trash thread_folder placement, and thread is scrubbed instead of cascade-deleted.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [{ providerFolderId: 'NewName', name: 'NewName', kind: 'custom', sortOrder: 102, imapUidvalidity: 7 }],
        messages: [],
        pruneMissingCustomFolders: true,
        presentProviderFolderIds: ['INBOX', 'Trash', 'Projects', 'NewName'],
      },
      { actor: sysActor, orgId },
    );
    const afterFolderPrune = await withAdmin(async (c) => {
      const oldFolder = await c.query(
        `SELECT id FROM ludy_mail.folder WHERE org_id = $1 AND provider_folder_id = 'OldName'`,
        [orgId],
      );
      const msg = (
        await c.query<{
          id: string;
          provider_uid: string | null;
          provider_message_id: string | null;
          pii_erased_at: Date | null;
          folder_kind: string;
        }>(
          `SELECT m.id, m.provider_uid, m.provider_message_id, m.pii_erased_at, f.kind AS folder_kind
           FROM ludy_mail.message m
           JOIN ludy_mail.folder f ON f.org_id = m.org_id AND f.id = m.folder_id
           WHERE m.org_id = $1 AND m.id = $2`,
          [orgId, renameRow.id],
        )
      ).rows[0];
      const thread = (
        await c.query<{ message_count: number; unread_count: number; subject: string; snippet: string }>(
          `SELECT message_count, unread_count, subject, snippet FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
          [orgId, renameRow.thread_id],
        )
      ).rows[0];
      const tfs = await c.query(
        `SELECT folder_id FROM ludy_mail.thread_folder WHERE org_id = $1 AND thread_id = $2`,
        [orgId, renameRow.thread_id],
      );
      return { oldFolderCount: oldFolder.rowCount ?? 0, msg, thread, tfCount: tfs.rowCount ?? 0 };
    });
    expect(afterFolderPrune.oldFolderCount).toBe(0);
    expect(afterFolderPrune.msg?.provider_uid).toBeNull();
    expect(afterFolderPrune.msg?.provider_message_id).toBeNull();
    expect(afterFolderPrune.msg?.pii_erased_at).not.toBeNull();
    expect(afterFolderPrune.msg?.folder_kind).toBe('trash');
    expect(afterFolderPrune.thread).toEqual({ message_count: 0, unread_count: 0, subject: '', snippet: '' });
    expect(afterFolderPrune.tfCount).toBe(0);

    // Detached tombstone is hidden from user list & detail queries.
    const listBeforeReattach = await api.query<MailThreadListResult>(
      'mail.thread.list',
      { mailboxId: box.id },
      { actor: asUser(owner.id), orgId },
    );
    expect(listBeforeReattach.items.map((t) => t.id)).not.toContain(renameRow.thread_id);
    const detailBeforeReattach = await api.query<MailThreadDetailView>(
      'mail.thread.get',
      { threadId: renameRow.thread_id },
      { actor: asUser(owner.id), orgId },
    );
    expect(detailBeforeReattach.messages).toHaveLength(0);

    // Next sync discovers renamed folder message with full unredacted body/HTML/attachments.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [makeFullInbound('NewName', 7, 20, '<erased-rename@example.com>', 'Secret rename subject')],
      },
      { actor: sysActor, orgId },
    );
    const afterRenameSync = await withAdmin(async (c) => {
      const msgs = (
        await c.query<{
          id: string;
          thread_id: string;
          provider_uid: string | null;
          provider_message_id: string | null;
          from_address: string;
          subject: string;
          body_text: string;
          sanitized_html_key: string | null;
          has_remote_images: boolean;
          pii_erased_at: Date | null;
        }>(
          `SELECT id, thread_id, provider_uid, provider_message_id, from_address, subject, body_text,
                  sanitized_html_key, has_remote_images, pii_erased_at
           FROM ludy_mail.message
           WHERE org_id = $1 AND rfc_message_id = '<erased-rename@example.com>'`,
          [orgId],
        )
      ).rows;
      const atts = await c.query(
        `SELECT id FROM ludy_mail.message_attachment WHERE org_id = $1 AND message_id = $2`,
        [orgId, renameRow.id],
      );
      const thread = (
        await c.query<{ subject: string; snippet: string }>(
          `SELECT subject, snippet FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
          [orgId, renameRow.thread_id],
        )
      ).rows[0];
      return { msgs, attCount: atts.rowCount ?? 0, thread };
    });
    expect(afterRenameSync.msgs).toHaveLength(1);
    expect(afterRenameSync.msgs[0]).toMatchObject({
      id: renameRow.id,
      thread_id: renameRow.thread_id,
      provider_uid: '20',
      provider_message_id: 'imap:NewName:7:20',
      from_address: 'redacted@erased.invalid',
      subject: '',
      body_text: '',
      sanitized_html_key: null,
      has_remote_images: false,
    });
    expect(afterRenameSync.msgs[0]?.pii_erased_at).not.toBeNull();
    expect(afterRenameSync.attCount).toBe(0);
    expect(afterRenameSync.thread).toEqual({ subject: '', snippet: '' });

    // 2. Erased INBOX-to-custom move across separate applies: delete INBOX UID first, sync Projects later.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        deletedProviderUids: [{ providerFolderId: 'INBOX', uid: 30 }],
      },
      { actor: sysActor, orgId },
    );
    const afterInboxDelete = await withAdmin(async (c) => {
      const msg = (
        await c.query<{ provider_uid: string | null; provider_message_id: string | null; pii_erased_at: Date | null }>(
          `SELECT provider_uid, provider_message_id, pii_erased_at FROM ludy_mail.message WHERE org_id = $1 AND id = $2`,
          [orgId, moveRow.id],
        )
      ).rows[0];
      const tfs = await c.query(
        `SELECT folder_id FROM ludy_mail.thread_folder WHERE org_id = $1 AND thread_id = $2`,
        [orgId, moveRow.thread_id],
      );
      return { msg, tfCount: tfs.rowCount ?? 0 };
    });
    expect(afterInboxDelete.msg?.provider_uid).toBeNull();
    expect(afterInboxDelete.msg?.provider_message_id).toBeNull();
    expect(afterInboxDelete.msg?.pii_erased_at).not.toBeNull();
    expect(afterInboxDelete.tfCount).toBe(0);

    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [makeFullInbound('Projects', 7, 31, '<erased-move@example.com>', 'Secret move subject')],
      },
      { actor: sysActor, orgId },
    );
    const afterMoveSync = await withAdmin(async (c) => {
      const msgs = (
        await c.query<{
          id: string;
          thread_id: string;
          subject: string;
          body_text: string;
          sanitized_html_key: string | null;
          has_remote_images: boolean;
          pii_erased_at: Date | null;
        }>(
          `SELECT id, thread_id, subject, body_text, sanitized_html_key, has_remote_images, pii_erased_at
           FROM ludy_mail.message
           WHERE org_id = $1 AND rfc_message_id = '<erased-move@example.com>'`,
          [orgId],
        )
      ).rows;
      const atts = await c.query(
        `SELECT id FROM ludy_mail.message_attachment WHERE org_id = $1 AND message_id = $2`,
        [orgId, moveRow.id],
      );
      return { msgs, attCount: atts.rowCount ?? 0 };
    });
    expect(afterMoveSync.msgs).toHaveLength(1);
    expect(afterMoveSync.msgs[0]).toMatchObject({
      id: moveRow.id,
      thread_id: moveRow.thread_id,
      subject: '',
      body_text: '',
      sanitized_html_key: null,
      has_remote_images: false,
    });
    expect(afterMoveSync.msgs[0]?.pii_erased_at).not.toBeNull();
    expect(afterMoveSync.attCount).toBe(0);

    // 3. Trash UIDVALIDITY reset across separate applies preserves tombstone and prevents PII restoration.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [
          {
            providerFolderId: 'Trash',
            name: 'Trash',
            kind: 'trash',
            sortOrder: 60,
            imapUidvalidity: 8,
            uidvalidityReset: true,
          },
        ],
        messages: [],
      },
      { actor: sysActor, orgId },
    );
    const afterTrashReset = await withAdmin(
      async (c) =>
        (
          await c.query<{ provider_uid: string | null; provider_message_id: string | null; pii_erased_at: Date | null }>(
            `SELECT provider_uid, provider_message_id, pii_erased_at FROM ludy_mail.message WHERE org_id = $1 AND id = $2`,
            [orgId, trashRow.id],
          )
        ).rows[0],
    );
    expect(afterTrashReset?.provider_uid).toBeNull();
    expect(afterTrashReset?.provider_message_id).toBeNull();
    expect(afterTrashReset?.pii_erased_at).not.toBeNull();

    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [makeFullInbound('Trash', 8, 1, '<erased-trash-reset@example.com>', 'Secret trash subject')],
      },
      { actor: sysActor, orgId },
    );
    const afterTrashResync = await withAdmin(async (c) => {
      const msgs = (
        await c.query<{
          id: string;
          thread_id: string;
          subject: string;
          body_text: string;
          sanitized_html_key: string | null;
          has_remote_images: boolean;
          pii_erased_at: Date | null;
        }>(
          `SELECT id, thread_id, subject, body_text, sanitized_html_key, has_remote_images, pii_erased_at
           FROM ludy_mail.message
           WHERE org_id = $1 AND rfc_message_id = '<erased-trash-reset@example.com>'`,
          [orgId],
        )
      ).rows;
      const atts = await c.query(
        `SELECT id FROM ludy_mail.message_attachment WHERE org_id = $1 AND message_id = $2`,
        [orgId, trashRow.id],
      );
      return { msgs, attCount: atts.rowCount ?? 0 };
    });
    expect(afterTrashResync.msgs).toHaveLength(1);
    expect(afterTrashResync.msgs[0]).toMatchObject({
      id: trashRow.id,
      thread_id: trashRow.thread_id,
      subject: '',
      body_text: '',
      sanitized_html_key: null,
      has_remote_images: false,
    });
    expect(afterTrashResync.msgs[0]?.pii_erased_at).not.toBeNull();
    expect(afterTrashResync.attCount).toBe(0);

    // 4. deletedProviderMessageIds detaches erased message while recomputeThreadMetadata excludes it
    // from live message_count/unread_count/subject/snippet when a live sibling remains in the thread.
    const tReply = new Date(Date.UTC(2026, 11, 5, 11)).toISOString();
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [
          {
            ...makeFullInbound('INBOX', 7, 50, '<sibling-root@example.com>', 'Erased root'),
            providerMessageId: 'om-sibling-root',
            providerThreadId: 'om-sibling-thread',
            providerUid: null,
          },
          {
            ...makeFullInbound('INBOX', 7, 51, '<sibling-reply@example.com>', 'Live reply'),
            providerMessageId: 'om-sibling-reply',
            providerThreadId: 'om-sibling-thread',
            providerUid: null,
            bodyText: 'Live reply body',
            sentAt: tReply,
            attachments: [],
          },
        ],
      },
      { actor: sysActor, orgId },
    );
    const siblingRoot = await eraseMessage('om-sibling-root');
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        deletedProviderMessageIds: ['om-sibling-root'],
      },
      { actor: sysActor, orgId },
    );
    const afterSiblingDelete = await withAdmin(async (c) => {
      const root = (
        await c.query<{ provider_uid: string | null; provider_message_id: string | null; pii_erased_at: Date | null }>(
          `SELECT provider_uid, provider_message_id, pii_erased_at FROM ludy_mail.message WHERE org_id = $1 AND id = $2`,
          [orgId, siblingRoot.id],
        )
      ).rows[0];
      const thread = (
        await c.query<{ message_count: number; unread_count: number; subject: string; snippet: string }>(
          `SELECT message_count, unread_count, subject, snippet FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
          [orgId, siblingRoot.thread_id],
        )
      ).rows[0];
      return { root, thread };
    });
    expect(afterSiblingDelete.root?.provider_uid).toBeNull();
    expect(afterSiblingDelete.root?.provider_message_id).toBeNull();
    expect(afterSiblingDelete.root?.pii_erased_at).not.toBeNull();
    expect(afterSiblingDelete.thread).toEqual({
      message_count: 1,
      unread_count: 1,
      subject: 'Live reply',
      snippet: 'Live reply body',
    });
    const siblingDetail = await api.query<MailThreadDetailView>(
      'mail.thread.get',
      { threadId: siblingRoot.thread_id },
      { actor: asUser(owner.id), orgId },
    );
    expect(siblingDetail.messages).toHaveLength(1);
    expect(siblingDetail.messages[0]?.subject).toBe('Live reply');

    // 5. mail.thread.list sender and text search ignore detached tombstones even inside live threads.
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_mail.message SET subject = 'unique-tombstone-word', body_text = 'unique-tombstone-body' WHERE org_id = $1 AND id = $2`,
        [orgId, siblingRoot.id],
      ),
    );
    const byErasedSender = await api.query<MailThreadListResult>(
      'mail.thread.list',
      { mailboxId: box.id, sender: 'redacted@erased.invalid' },
      { actor: asUser(owner.id), orgId },
    );
    expect(byErasedSender.items.map((t) => t.id)).not.toContain(siblingRoot.thread_id);
    const byErasedText = await api.query<MailThreadListResult>(
      'mail.thread.list',
      { mailboxId: box.id, search: 'unique-tombstone-word' },
      { actor: asUser(owner.id), orgId },
    );
    expect(byErasedText.items.map((t) => t.id)).not.toContain(siblingRoot.thread_id);

    // 6. Erased local draft, queued, and ambiguous rows (no provider_uid/provider_message_id) remain
    // visible and keep their folder placements when system sync recomputes their thread.
    for (const localStatus of ['draft', 'queued', 'ambiguous'] as const) {
      const seedId = `om-local-seed-${localStatus}`;
      await worker.execute(
        'mail.sync.apply',
        {
          mailboxId: box.id,
          messages: [
            {
              ...makeFullInbound('INBOX', 7, 60, `<local-seed-${localStatus}@example.com>`, `Seed ${localStatus}`),
              providerMessageId: seedId,
              providerThreadId: `thread-local-${localStatus}`,
              providerUid: null,
              attachments: [],
            },
          ],
        },
        { actor: sysActor, orgId },
      );
      const seedThreadId = await withAdmin(
        async (c) =>
          (
            await c.query<{ thread_id: string }>(
              `SELECT thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = $2`,
              [orgId, seedId],
            )
          ).rows[0]!.thread_id,
      );
      const localDraft = await api.execute<MailDraftSaveResult>(
        'mail.draft.save',
        {
          mailboxId: box.id,
          threadId: seedThreadId,
          toAddresses: [{ email: 'cust@example.com' }],
          subject: `Erased ${localStatus}`,
          bodyText: `Keep visible ${localStatus}`,
        },
        { actor: asUser(owner.id), orgId },
      );
      await withAdmin((c) =>
        c.query(
          `UPDATE ludy_mail.message
           SET pii_erased_at = now(),
               status = $3,
               provider_uid = NULL,
               provider_message_id = NULL,
               sanitized_html_key = NULL,
               has_remote_images = false
           WHERE org_id = $1 AND id = $2`,
          [orgId, localDraft.message.id, localStatus],
        ),
      );
      // Delete the synced seed so recomputeThreadMetadata runs as system with only the erased local row left.
      await worker.execute(
        'mail.sync.apply',
        { mailboxId: box.id, deletedProviderMessageIds: [seedId] },
        { actor: sysActor, orgId },
      );
      const localDetail = await api.query<MailThreadDetailView>(
        'mail.thread.get',
        { threadId: seedThreadId },
        { actor: asUser(owner.id), orgId },
      );
      expect(localDetail.messages.map((m) => m.id)).toContain(localDraft.message.id);
      const localTfCount = await withAdmin(
        async (c) =>
          (
            await c.query(`SELECT 1 FROM ludy_mail.thread_folder WHERE org_id = $1 AND thread_id = $2`, [
              orgId,
              seedThreadId,
            ])
          ).rowCount ?? 0,
      );
      expect(localTfCount).toBeGreaterThan(0);
    }

    // 7. Discarding the last reply draft in a thread holding a detached tombstone scrubs the thread
    // without leaking discarded draft text or cascade-deleting the tombstone (shared and private mailboxes).
    const privateBox = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'owner-pdpl-priv@example.com', displayName: 'PDPL Private' },
      { actor: asUser(owner.id), orgId },
    );
    for (const targetBox of [box, privateBox]) {
      const seedProvId = `om-discard-seed-${targetBox.scope}`;
      await worker.execute(
        'mail.sync.apply',
        {
          mailboxId: targetBox.id,
          folders: [{ providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10, imapUidvalidity: 7 }],
          messages: [
            {
              ...makeFullInbound('INBOX', 7, 70, `<discard-tomb-${targetBox.scope}@example.com>`, 'Erased before discard'),
              providerMessageId: seedProvId,
              providerThreadId: `thread-discard-${targetBox.scope}`,
              providerUid: null,
              attachments: [],
            },
          ],
        },
        { actor: sysActor, orgId },
      );
      const erasedParent = await eraseMessage(seedProvId);
      const replyDraft = await api.execute<MailDraftSaveResult>(
        'mail.draft.save',
        {
          mailboxId: targetBox.id,
          threadId: erasedParent.thread_id,
          toAddresses: [{ email: 'cust@example.com' }],
          subject: 'Discarded reply subject',
          bodyText: 'Discarded reply body',
        },
        { actor: asUser(owner.id), orgId },
      );
      await worker.execute(
        'mail.sync.apply',
        { mailboxId: targetBox.id, deletedProviderMessageIds: [seedProvId] },
        { actor: sysActor, orgId },
      );
      const discardRes = await api.execute<MailDraftDiscardResult>(
        'mail.draft.discard',
        { messageId: replyDraft.message.id, expectedDraftVersion: replyDraft.draftVersion },
        { actor: asUser(owner.id), orgId },
      );
      expect(discardRes.threadEmptied).toBe(true);
      const afterDiscard = await withAdmin(async (c) => {
        const tomb = (
          await c.query<{
            id: string;
            provider_uid: string | null;
            provider_message_id: string | null;
            pii_erased_at: Date | null;
          }>(
            `SELECT id, provider_uid, provider_message_id, pii_erased_at FROM ludy_mail.message WHERE org_id = $1 AND id = $2`,
            [orgId, erasedParent.id],
          )
        ).rows[0];
        const thread = (
          await c.query<{ message_count: number; unread_count: number; subject: string; snippet: string }>(
            `SELECT message_count, unread_count, subject, snippet FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
            [orgId, erasedParent.thread_id],
          )
        ).rows[0];
        const tfCount =
          (
            await c.query(`SELECT 1 FROM ludy_mail.thread_folder WHERE org_id = $1 AND thread_id = $2`, [
              orgId,
              erasedParent.thread_id,
            ])
          ).rowCount ?? 0;
        return { tomb, thread, tfCount };
      });
      expect(afterDiscard.tomb?.id).toBe(erasedParent.id);
      expect(afterDiscard.tomb?.provider_uid).toBeNull();
      expect(afterDiscard.tomb?.provider_message_id).toBeNull();
      expect(afterDiscard.tomb?.pii_erased_at).not.toBeNull();
      expect(afterDiscard.thread).toEqual({
        message_count: 0,
        unread_count: 0,
        subject: '',
        snippet: '',
      });
      if (targetBox.scope === 'private') {
        expect(afterDiscard.tfCount).toBe(0);
      }
    }

    // 8. Mirror production Cc-only erasure (residual PII and message_attachment rows remain until delete):
    // detaching wipes all residual PII and deletes attachment rows; even if a pre-existing tombstone still
    // had an attachment row, list omits it and get / preview_source return 404.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [{ providerFolderId: 'EraseAttDir', name: 'EraseAttDir', kind: 'custom', sortOrder: 105, imapUidvalidity: 7 }],
        messages: [
          {
            ...makeFullInbound('EraseAttDir', 7, 80, '<erased-keep-att@example.com>', 'Residual subject'),
            ccAddresses: [{ email: 'redacted@erased.invalid', name: null }],
            bodyText: 'Residual body text from another person',
          },
        ],
      },
      { actor: sysActor, orgId },
    );
    const keepAttInfo = await withAdmin(async (c) => {
      const msg = (
        await c.query<{ id: string; thread_id: string }>(
          `UPDATE ludy_mail.message
           SET pii_erased_at = now(),
               sanitized_html_key = NULL,
               has_remote_images = false
           WHERE org_id = $1 AND provider_message_id = 'imap:EraseAttDir:7:80'
           RETURNING id, thread_id`,
          [orgId],
        )
      ).rows[0]!;
      return { messageId: msg.id, threadId: msg.thread_id };
    });
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        pruneMissingCustomFolders: true,
        presentProviderFolderIds: ['INBOX', 'Trash', 'Projects', 'NewName'],
      },
      { actor: sysActor, orgId },
    );
    const detachedWiped = await withAdmin(async (c) => {
      const msg = (
        await c.query<{
          from_address: string;
          from_name: string | null;
          to_addresses: unknown[];
          cc_addresses: unknown[];
          subject: string;
          body_text: string;
          sanitized_html_key: string | null;
        }>(
          `SELECT from_address, from_name, to_addresses, cc_addresses, subject, body_text, sanitized_html_key
           FROM ludy_mail.message WHERE org_id = $1 AND id = $2`,
          [orgId, keepAttInfo.messageId],
        )
      ).rows[0];
      const attCount =
        (
          await c.query(`SELECT 1 FROM ludy_mail.message_attachment WHERE org_id = $1 AND message_id = $2`, [
            orgId,
            keepAttInfo.messageId,
          ])
        ).rowCount ?? 0;
      return { msg, attCount };
    });
    expect(detachedWiped.msg).toEqual({
      from_address: 'redacted@erased.invalid',
      from_name: null,
      to_addresses: [],
      cc_addresses: [],
      subject: '',
      body_text: '',
      sanitized_html_key: null,
    });
    expect(detachedWiped.attCount).toBe(0);

    // Defense-in-depth check: even if a legacy detached tombstone still has an attachment row, reads hide it.
    const orphanAttId = await withAdmin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_mail.message_attachment (
               org_id, mailbox_id, message_id, filename, content_type, size_bytes, sha256, storage_key, is_inline
             ) VALUES ($1, $2, $3, 'legacy.pdf', 'application/pdf', 16, $4, $5, false)
             RETURNING id`,
            [orgId, box.id, keepAttInfo.messageId, attSha, attKey],
          )
        ).rows[0]!.id,
    );
    const attListAfterDetach = await api.query<MailAttachmentFinderItem[]>(
      'mail.attachment.list',
      { mailboxId: box.id },
      { actor: asUser(owner.id), orgId },
    );
    expect(attListAfterDetach.map((a) => a.id)).not.toContain(orphanAttId);
    await expect(
      api.query('mail.attachment.get', { attachmentId: orphanAttId }, { actor: asUser(owner.id), orgId }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      api.query('mail.message.preview_source', { messageId: keepAttInfo.messageId }, { actor: asUser(owner.id), orgId }),
    ).rejects.toMatchObject({ status: 404 });

    // 9. An erased failed outbound row reconciled when it appears in Sent transitions to status='sent',
    // so a subsequent provider delete treats it as a hidden detached tombstone.
    const failedDraft = await api.execute<MailDraftSaveResult>(
      'mail.draft.save',
      {
        mailboxId: box.id,
        toAddresses: [{ email: 'cust@example.com' }],
        subject: 'Failed send',
        bodyText: 'Failed send body',
      },
      { actor: asUser(owner.id), orgId },
    );
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_mail.message
         SET status = 'failed',
             direction = 'outbound',
             rfc_message_id = '<erased-failed@example.com>',
             sent_at = $3::timestamptz,
             pii_erased_at = now(),
             error_code = 'SMTP_TEMP'
         WHERE org_id = $1 AND id = $2`,
        [orgId, failedDraft.message.id, sentAt],
      ),
    );
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [
          {
            ...makeFullInbound('INBOX', 7, 90, '<erased-failed@example.com>', 'Unredacted sent subject'),
            providerMessageId: 'om-erased-failed-sent',
            providerThreadId: 'om-erased-failed-thread',
            providerUid: null,
            direction: 'outbound',
            attachments: [],
          },
        ],
      },
      { actor: sysActor, orgId },
    );
    await worker.execute(
      'mail.sync.apply',
      { mailboxId: box.id, deletedProviderMessageIds: ['om-erased-failed-sent'] },
      { actor: sysActor, orgId },
    );
    const failedAfterDelete = await withAdmin(
      async (c) =>
        (
          await c.query<{ status: string; provider_message_id: string | null; error_code: string | null }>(
            `SELECT status, provider_message_id, error_code FROM ludy_mail.message WHERE org_id = $1 AND id = $2`,
            [orgId, failedDraft.message.id],
          )
        ).rows[0],
    );
    expect(failedAfterDelete).toEqual({ status: 'sent', provider_message_id: null, error_code: null });
    const failedDetail = await api.query<MailThreadDetailView>(
      'mail.thread.get',
      { threadId: failedDraft.threadId },
      { actor: asUser(owner.id), orgId },
    );
    expect(failedDetail.messages).toHaveLength(0);

    // 10. Non-IMAP move where the new ID arrives before the old @removed stores a redacted copy bound to
    // the new provider_message_id, so deleting the old ID later keeps the redacted email visible.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [
          {
            ...makeFullInbound('INBOX', 7, 91, '<nonimap-dup@example.com>', 'Dup A'),
            providerMessageId: 'om-erased-dup-a',
            providerThreadId: 'om-erased-dup-thread',
            providerUid: null,
            attachments: [],
          },
        ],
      },
      { actor: sysActor, orgId },
    );
    const dupA = await eraseMessage('om-erased-dup-a');
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [
          {
            ...makeFullInbound('INBOX', 7, 92, '<nonimap-dup@example.com>', 'Dup B unredacted'),
            providerMessageId: 'om-erased-dup-b',
            providerThreadId: 'om-erased-dup-thread',
            providerUid: null,
            attachments: [],
          },
        ],
      },
      { actor: sysActor, orgId },
    );
    await worker.execute(
      'mail.sync.apply',
      { mailboxId: box.id, deletedProviderMessageIds: ['om-erased-dup-a'] },
      { actor: sysActor, orgId },
    );
    const dupAfterOldRemoved = await withAdmin(async (c) => {
      const rows = (
        await c.query<{
          id: string;
          provider_message_id: string | null;
          subject: string;
          sanitized_html_key: string | null;
          pii_erased_at: Date | null;
        }>(
          `SELECT id, provider_message_id, subject, sanitized_html_key, pii_erased_at
           FROM ludy_mail.message
           WHERE org_id = $1 AND rfc_message_id = '<nonimap-dup@example.com>'
           ORDER BY provider_message_id NULLS LAST`,
          [orgId],
        )
      ).rows;
      return rows;
    });
    expect(dupAfterOldRemoved).toHaveLength(2);
    expect(dupAfterOldRemoved[0]).toMatchObject({
      provider_message_id: 'om-erased-dup-b',
      subject: '[đã xóa]',
      sanitized_html_key: null,
    });
    expect(dupAfterOldRemoved[0]?.pii_erased_at).not.toBeNull();
    expect(dupAfterOldRemoved[1]).toMatchObject({
      id: dupA.id,
      provider_message_id: null,
      subject: '',
      sanitized_html_key: null,
    });
    const dupDetail = await api.query<MailThreadDetailView>(
      'mail.thread.get',
      { threadId: dupA.thread_id },
      { actor: asUser(owner.id), orgId },
    );
    expect(dupDetail.messages).toHaveLength(1);
    expect(dupDetail.messages[0]?.providerMessageId).toBe('om-erased-dup-b');

    // 11. Erased outbound Sent email deleted from Sent and later synced from Trash as direction='inbound'
    // (with a different sent_at than the RFC Date header, as mail.message.record_send writes post-send time)
    // still matches the detached outbound tombstone and never restores PII.
    const postSendAt = new Date(Date.UTC(2026, 11, 5, 10, 0, 5)).toISOString();
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [{ providerFolderId: 'Sent', name: 'Sent', kind: 'sent', sortOrder: 20, imapUidvalidity: 7 }],
        messages: [
          {
            ...makeFullInbound('Sent', 7, 101, '<sent-to-trash-imap@example.com>', 'Secret sent IMAP'),
            direction: 'outbound',
            sentAt: postSendAt,
          },
          {
            ...makeFullInbound('Sent', 7, 102, '<sent-to-trash-om@example.com>', 'Secret sent Outlook'),
            providerMessageId: 'om-sent-erased-1',
            providerThreadId: 'om-sent-erased-thread',
            providerUid: null,
            direction: 'outbound',
            sentAt: postSendAt,
          },
        ],
      },
      { actor: sysActor, orgId },
    );
    const sentImapErased = await eraseMessage('imap:Sent:7:101');
    const sentOmErased = await eraseMessage('om-sent-erased-1');
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        deletedProviderUids: [{ providerFolderId: 'Sent', uid: 101 }],
        deletedProviderMessageIds: ['om-sent-erased-1'],
      },
      { actor: sysActor, orgId },
    );
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [
          {
            ...makeFullInbound('Trash', 8, 50, '<sent-to-trash-imap@example.com>', 'Secret sent IMAP'),
            direction: 'inbound',
            sentAt,
          },
          {
            ...makeFullInbound('Trash', 8, 51, '<sent-to-trash-om@example.com>', 'Secret sent Outlook'),
            providerMessageId: 'om-sent-erased-trash-1',
            providerThreadId: 'om-sent-erased-thread',
            providerUid: null,
            direction: 'inbound',
            sentAt,
          },
        ],
      },
      { actor: sysActor, orgId },
    );
    const sentTrashCheck = await withAdmin(
      async (c) =>
        (
          await c.query<{
            id: string;
            rfc_message_id: string;
            from_address: string;
            subject: string;
            body_text: string;
            sanitized_html_key: string | null;
            pii_erased_at: Date | null;
          }>(
            `SELECT id, rfc_message_id, from_address, subject, body_text, sanitized_html_key, pii_erased_at
             FROM ludy_mail.message
             WHERE org_id = $1 AND rfc_message_id IN ('<sent-to-trash-imap@example.com>', '<sent-to-trash-om@example.com>')
             ORDER BY rfc_message_id`,
            [orgId],
          )
        ).rows,
    );
    expect(sentTrashCheck).toHaveLength(2);
    expect(sentTrashCheck[0]).toMatchObject({
      id: sentImapErased.id,
      from_address: 'redacted@erased.invalid',
      subject: '',
      body_text: '',
      sanitized_html_key: null,
    });
    expect(sentTrashCheck[1]).toMatchObject({
      id: sentOmErased.id,
      from_address: 'redacted@erased.invalid',
      subject: '',
      body_text: '',
      sanitized_html_key: null,
    });
    expect(sentTrashCheck[0]?.pii_erased_at).not.toBeNull();
    expect(sentTrashCheck[1]?.pii_erased_at).not.toBeNull();
  });

  it('writes at most 1 mail.sync.apply audit row on idle IMAP sync and skips redundant folder/unread updates (#14295)', async () => {
    const owner = await newUser('owner-imap-noop-audit');
    const { orgId } = await createOrg(api, asUser(owner.id), 'IMAP No-op Audit Org');
    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const mailboxId = randomUUID();
    const sealed = broker.seal(
      JSON.stringify({ kind: 'imap_smtp', username: 'idle@example.com', password: 'secret' }),
      mailCredentialBinding(orgId, mailboxId, 'imap_smtp'),
    );
    await api.execute(
      'mail.mailbox.connect',
      {
        mailboxId,
        provider: 'imap_smtp',
        emailAddress: 'idle@example.com',
        displayName: 'Idle IMAP',
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 587,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(owner.id), orgId },
    );

    const sysFolders = [
      { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox' as const, sortOrder: 10 },
      { providerFolderId: 'Sent', name: 'Sent', kind: 'sent' as const, sortOrder: 20 },
      { providerFolderId: 'Archive', name: 'Archive', kind: 'archive' as const, sortOrder: 30 },
      { providerFolderId: 'Trash', name: 'Trash', kind: 'trash' as const, sortOrder: 40 },
      { providerFolderId: 'Spam', name: 'Spam', kind: 'spam' as const, sortOrder: 50 },
    ];
    const customFolders = Array.from({ length: 10 }, (_, i) => ({
      providerFolderId: `Projects/P${i}`,
      name: `P${i}`,
      kind: 'custom' as const,
      sortOrder: 100 + i,
    }));
    const allFolders = [...sysFolders, ...customFolders];
    let inboxUidnext = 2;
    let inboxHighestmodseq = '100';
    let inboxUpserts: WebmailSyncedRawMessage[] = [];

    const imapStub = {
      provider: 'imap_smtp' as const,
      async verifyAndListFolders() {
        return allFolders;
      },
      async syncFolder(_cfg: unknown, _sec: unknown, folderName: string) {
        return {
          state: {
            providerFolderId: folderName,
            uidvalidity: 10,
            uidnext: folderName === 'INBOX' ? inboxUidnext : 2,
            highestmodseq: folderName === 'INBOX' ? inboxHighestmodseq : '100',
            uidvalidityReset: false,
          },
          upserts: folderName === 'INBOX' ? inboxUpserts : [],
          deletedUids: [],
          flagUpdates: [],
          nextFlagSweepOffset: 0,
          nextCondstoreAfterUid: 0,
          nextCondstoreTargetModseq: null,
          hasMore: false,
        };
      },
    } as unknown as LudyMailImapSmtpConnector;

    const extractStub: ExtractClient = {
      async extract(kind) {
        expect(kind).toBe('mail_mime');
        return {
          ok: true,
          kind: 'mail_mime',
          message: {
            from: { address: 'sender@partner.test', name: 'Sender' },
            to: [{ address: 'idle@example.com', name: null }],
            cc: [],
            bcc: [],
            replyTo: [],
            subject: 'Real new mail',
            messageId: '<noop-audit-1@partner.test>',
            inReplyTo: null,
            references: [],
            sentAt: new Date(Date.UTC(2026, 11, 10, 9)).toISOString(),
            bodyText: 'New message body',
            sanitizedHtml: null,
            hasRemoteImages: false,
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

    const deps = {
      workerDb: createDb(workerPool),
      runtime: worker,
      store: blobStore,
      extract: extractStub,
      broker,
      mailProviders: { imapSmtp: imapStub, sandbox: new LudyMailSandboxConnector() },
    };
    const countSyncAudit = async () =>
      withAdmin(
        async (c) =>
          Number(
            (
              await c.query<{ cnt: string }>(
                `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event
                 WHERE org_id = $1 AND command = 'mail.sync.apply'`,
                [orgId],
              )
            ).rows[0]?.cnt ?? '0',
          ),
      );
    const folderTimestamps = async () =>
      withAdmin(
        async (c) =>
          (
            await c.query<{ provider_folder_id: string; updated_at: Date; unread_count: number }>(
              `SELECT provider_folder_id, updated_at, unread_count
               FROM ludy_mail.folder
               WHERE org_id = $1 AND mailbox_id = $2
               ORDER BY provider_folder_id`,
              [orgId, mailboxId],
            )
          ).rows.map((r) => ({
            provider_folder_id: r.provider_folder_id,
            updated_at: r.updated_at.toISOString(),
            unread_count: r.unread_count,
          })),
      );
    const lastSyncedAt = async () =>
      withAdmin(
        async (c) =>
          (
            await c.query<{ last_synced_at: Date | null }>(
              `SELECT last_synced_at FROM ludy_mail.mailbox_account WHERE org_id = $1 AND id = $2`,
              [orgId, mailboxId],
            )
          ).rows[0]?.last_synced_at ?? null,
      );

    // Pass 1: creates 5 system + 10 custom folders (15 mail.sync.apply audit rows).
    await runMailSyncJob(deps, { orgId, mailboxId });
    const afterPass1Count = await countSyncAudit();
    expect(afterPass1Count).toBe(15);
    const stateAfterPass1 = await worker.query<MailSyncImapStateView>(
      'mail.sync.imap_state',
      { mailboxId },
      { actor: { type: 'system', component: 'mail.sync' }, orgId },
    );
    expect(stateAfterPass1.folders.find((f) => f.providerFolderId === 'Projects/P0')).toMatchObject({
      name: 'P0',
      sortOrder: 100,
    });
    const tsAfterPass1 = await folderTimestamps();
    const syncedAfterPass1 = await lastSyncedAt();
    expect(syncedAfterPass1).not.toBeNull();

    // Pass 2: no server change -> at most 1 mail.sync.apply audit row (not 15), last_synced_at moves forward,
    // and zero ludy_mail.folder rows are touched (no redundant folder UPDATE or refreshFolderUnreadCounts).
    await new Promise((resolve) => setTimeout(resolve, 15));
    await runMailSyncJob(deps, { orgId, mailboxId });
    expect((await countSyncAudit()) - afterPass1Count).toBeLessThanOrEqual(1);
    expect(await folderTimestamps()).toEqual(tsAfterPass1);
    const syncedAfterPass2 = await lastSyncedAt();
    expect(syncedAfterPass2 && syncedAfterPass1 ? syncedAfterPass2.getTime() > syncedAfterPass1.getTime() : false).toBe(true);

    // Direct mail.sync.apply with unchanged folder metadata also skips folder updates & refreshFolderUnreadCounts.
    await new Promise((resolve) => setTimeout(resolve, 15));
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId,
        folders: allFolders.map((f) => ({
          ...f,
          imapUidvalidity: 10,
          imapUidnext: 2,
          imapHighestmodseq: '100',
        })),
      },
      { actor: { type: 'system', component: 'mail.sync' }, orgId },
    );
    expect(await folderTimestamps()).toEqual(tsAfterPass1);

    // Pass 3: 1 new email in INBOX is stored, audited with upserted: 1, and updates INBOX unread_count.
    const beforePass3Count = await countSyncAudit();
    inboxUidnext = 3;
    inboxHighestmodseq = '101';
    inboxUpserts = [
      {
        providerMessageId: 'imap:INBOX:10:2',
        providerThreadId: 'imap:INBOX:10:2',
        providerFolderIds: ['INBOX'],
        providerUid: 2,
        isRead: false,
        isFlagged: false,
        rawRfc822: Buffer.from(
          'From: Sender <sender@partner.test>\r\nTo: idle@example.com\r\nSubject: Real new mail\r\nMessage-ID: <noop-audit-1@partner.test>\r\n\r\nNew message body',
          'utf8',
        ),
      },
    ];
    await runMailSyncJob(deps, { orgId, mailboxId });
    expect((await countSyncAudit()) - beforePass3Count).toBe(1);
    const latestAudit = await withAdmin(
      async (c) =>
        (
          await c.query<{ detail: { upserted?: number; deleted?: number; flagUpdated?: number } | null }>(
            `SELECT detail FROM ludy_kernel.audit_event
             WHERE org_id = $1 AND command = 'mail.sync.apply'
             ORDER BY occurred_at DESC, id DESC LIMIT 1`,
            [orgId],
          )
        ).rows[0]?.detail ?? null,
    );
    expect(latestAudit).toMatchObject({ upserted: 1, deleted: 0, flagUpdated: 0 });
    const inboxAfterPass3 = (await folderTimestamps()).find((f) => f.provider_folder_id === 'INBOX');
    expect(inboxAfterPass3?.unread_count).toBe(1);
  });

  it('batches deletedProviderUids alias deletes and promotions without per-UID query amplification while preserving PDPL tombstones and stale-flush guards (#14304)', async () => {
    const owner = await newUser('owner-14304');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Mail Batch Delete Org');
    const sysActor = { type: 'system' as const, component: 'mail.sync' };
    const box = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'batch14304@example.com', displayName: 'Batch 14304 Box' },
      { actor: asUser(owner.id), orgId },
    );

    let inboxFolderId = '';
    let projectsFolderId = '';
    const bulkThreadId = randomUUID();
    await withAdmin(async (c) => {
      const upsertedFolders = (
        await c.query<{ id: string; provider_folder_id: string }>(
          `INSERT INTO ludy_mail.folder (org_id, id, mailbox_id, kind, name, provider_folder_id, imap_uidvalidity, sort_order)
           VALUES
             ($1, $2, $4, 'inbox', 'Inbox', 'INBOX', 7, 10),
             ($1, $3, $4, 'custom', 'Projects', 'Projects', 7, 100)
           ON CONFLICT (org_id, mailbox_id, provider_folder_id)
           DO UPDATE SET imap_uidvalidity = EXCLUDED.imap_uidvalidity
           RETURNING id, provider_folder_id`,
          [orgId, randomUUID(), randomUUID(), box.id],
        )
      ).rows;
      inboxFolderId = upsertedFolders.find((f) => f.provider_folder_id === 'INBOX')!.id;
      projectsFolderId = upsertedFolders.find((f) => f.provider_folder_id === 'Projects')!.id;
      await c.query(
        `INSERT INTO ludy_mail.thread (org_id, id, mailbox_id, provider_thread_id, subject, snippet, last_message_at, message_count, unread_count)
         VALUES ($1, $2, $3, 'imap:bulk-14304', 'Bulk delete thread', 'bulk', now(), 500, 0)`,
        [orgId, bulkThreadId, box.id],
      );
      await c.query(
        `INSERT INTO ludy_mail.thread_folder (org_id, mailbox_id, folder_id, thread_id, last_message_at)
         VALUES ($1, $2, $3, $4, now())`,
        [orgId, box.id, inboxFolderId, bulkThreadId],
      );
      await c.query(
        `INSERT INTO ludy_mail.message (
           org_id, mailbox_id, thread_id, folder_id, provider_message_id, provider_uid,
           rfc_message_id, direction, status, from_address, to_addresses, subject, body_text, is_read, sent_at
         )
         SELECT
           $1, $2, $3, $4, 'imap:INBOX:7:' || g, g,
           '<bulk-' || g || '@example.com>', 'inbound', 'received',
           'sender@example.com', '[]'::jsonb, 'Bulk ' || g, 'Body ' || g, true, now()
         FROM generate_series(1001, 1500) AS g`,
        [orgId, box.id, bulkThreadId, inboxFolderId],
      );
    });

    // 1. Delete 500 UIDs with zero duplicates and confirm O(1) batched alias queries (not 1,500+).
    const origConnect = workerPool.connect.bind(workerPool);
    let totalQueries = 0;
    let aliasTableQueries = 0;
    const countQuery = (sqlArg: unknown) => {
      totalQueries += 1;
      const text = typeof sqlArg === 'string' ? sqlArg : String((sqlArg as { text?: unknown } | null)?.text ?? '');
      if (text.includes('imap_duplicate_uid')) aliasTableQueries += 1;
    };
    (workerPool as unknown as { connect: unknown }).connect = async () => {
      const client = await origConnect();
      const origQuery = client.query.bind(client) as (...args: unknown[]) => unknown;
      (client as unknown as { query: unknown }).query = (...args: unknown[]) => {
        countQuery(args[0]);
        return origQuery(...args);
      };
      const origRelease = client.release.bind(client);
      client.release = (err?: Error | boolean) => {
        (client as unknown as { query: unknown }).query = origQuery;
        client.release = origRelease;
        origRelease(err);
      };
      return client;
    };
    let bulkDeleteResult: { deleted: number };
    try {
      bulkDeleteResult = await worker.execute<{ deleted: number }>(
        'mail.sync.apply',
        {
          mailboxId: box.id,
          deletedProviderUids: Array.from({ length: 500 }, (_, i) => ({
            providerFolderId: 'INBOX',
            uid: 1001 + i,
          })),
        },
        { actor: sysActor, orgId },
      );
    } finally {
      (workerPool as unknown as { connect: unknown }).connect = origConnect;
    }
    expect(bulkDeleteResult.deleted).toBe(500);
    expect(aliasTableQueries).toBeLessThanOrEqual(4);
    expect(totalQueries).toBeLessThan(60);

    // 2. Mixed batch: promotion (including PDPL-erased), erased detach without alias,
    // kept message whose only alias is also deleted in the same batch, and standalone alias delete.
    const msgPromotedErased = randomUUID();
    const msgDetachedErased = randomUUID();
    const msgBothDeleted = randomUUID();
    const msgSurvivingKept = randomUUID();
    const msgPendingAliasDel = randomUUID();
    const thrPromotedErased = randomUUID();
    const thrDetachedErased = randomUUID();
    const thrBothDeleted = randomUUID();
    const thrSurvivingKept = randomUUID();
    const thrPendingAliasDel = randomUUID();
    const attSha = sha256Hex(Buffer.from('residual-att-14304'));
    const attKey = mailKey(orgId, attSha);
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_mail.thread (org_id, id, mailbox_id, provider_thread_id, subject, snippet, last_message_at, message_count, unread_count)
         VALUES
           ($1, $2, $7, 'imap:INBOX:7:10', '[đã xóa]', '', now(), 1, 0),
           ($1, $3, $7, 'imap:INBOX:7:11', 'Residual', 'Residual', now(), 1, 0),
           ($1, $4, $7, 'imap:INBOX:7:12', 'Both deleted', 'Both', now(), 1, 0),
           ($1, $5, $7, 'imap:INBOX:7:13', 'Surviving', 'Surviving', now(), 1, 0),
           ($1, $6, $7, 'imap:INBOX:7:14', 'Pending alias', 'Pending', now(), 1, 0)`,
        [orgId, thrPromotedErased, thrDetachedErased, thrBothDeleted, thrSurvivingKept, thrPendingAliasDel, box.id],
      );
      await c.query(
        `INSERT INTO ludy_mail.thread_folder (org_id, mailbox_id, folder_id, thread_id, last_message_at)
         VALUES
           ($1, $7, $8, $2, now()),
           ($1, $7, $9, $2, now()),
           ($1, $7, $8, $3, now()),
           ($1, $7, $8, $4, now()),
           ($1, $7, $9, $4, now()),
           ($1, $7, $8, $5, now()),
           ($1, $7, $9, $5, now()),
           ($1, $7, $8, $6, now()),
           ($1, $7, $9, $6, now())`,
        [orgId, thrPromotedErased, thrDetachedErased, thrBothDeleted, thrSurvivingKept, thrPendingAliasDel, box.id, inboxFolderId, projectsFolderId],
      );
      await c.query(
        `INSERT INTO ludy_mail.message (
           org_id, id, mailbox_id, thread_id, folder_id, provider_message_id, provider_uid,
           rfc_message_id, direction, status, from_address, to_addresses, subject, body_text, is_read, pii_erased_at, sent_at
         ) VALUES
           ($1, $2, $7, $9, $8, 'imap:INBOX:7:10', 10, '<promo-erased@example.com>', 'inbound', 'received', 'redacted@erased.invalid', '[]'::jsonb, '[đã xóa]', '', true, now(), now()),
           ($1, $3, $7, $10, $8, 'imap:INBOX:7:11', 11, '<detach-erased@example.com>', 'inbound', 'received', 'sender@example.com', '[]'::jsonb, 'Residual', 'Residual body', true, now(), now()),
           ($1, $4, $7, $11, $8, 'imap:INBOX:7:12', 12, '<both-del@example.com>', 'inbound', 'received', 'sender@example.com', '[]'::jsonb, 'Both deleted', 'Both', true, NULL, now()),
           ($1, $5, $7, $12, $8, 'imap:INBOX:7:13', 13, '<surv-kept@example.com>', 'inbound', 'received', 'sender@example.com', '[]'::jsonb, 'Surviving', 'Surviving', true, NULL, now()),
           ($1, $6, $7, $13, $8, 'imap:INBOX:7:14', 14, '<pending-alias@example.com>', 'inbound', 'received', 'sender@example.com', '[]'::jsonb, 'Pending alias', 'Pending', true, NULL, now())`,
        [
          orgId,
          msgPromotedErased,
          msgDetachedErased,
          msgBothDeleted,
          msgSurvivingKept,
          msgPendingAliasDel,
          box.id,
          inboxFolderId,
          thrPromotedErased,
          thrDetachedErased,
          thrBothDeleted,
          thrSurvivingKept,
          thrPendingAliasDel,
        ],
      );
      await c.query(
        `INSERT INTO ludy_mail.message_attachment (
           org_id, mailbox_id, message_id, filename, content_type, size_bytes, sha256, storage_key, is_inline
         ) VALUES ($1, $2, $3, 'residual.pdf', 'application/pdf', 12, $4, $5, false)`,
        [orgId, box.id, msgDetachedErased, attSha, attKey],
      );
      await c.query(
        `INSERT INTO ludy_mail.imap_duplicate_uid (
           org_id, mailbox_id, folder_id, duplicate_uid, kept_folder_id, kept_uid
         ) VALUES
           ($1, $2, $4, 20, $3, 10),
           ($1, $2, $4, 22, $3, 12),
           ($1, $2, $4, 23, $3, 13),
           ($1, $2, $4, 24, $3, 14)`,
        [orgId, box.id, inboxFolderId, projectsFolderId],
      );
    });

    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        deletedProviderUids: [
          { providerFolderId: 'INBOX', uid: 10 },
          { providerFolderId: 'INBOX', uid: 11 },
          { providerFolderId: 'INBOX', uid: 12 },
          { providerFolderId: 'INBOX', uid: 14 },
          { providerFolderId: 'Projects', uid: 22 },
          { providerFolderId: 'Projects', uid: 23 },
        ],
        pendingDeletedProviderUids: [{ providerFolderId: 'Projects', uid: 24 }],
      },
      { actor: sysActor, orgId },
    );

    const mixedState = await withAdmin(async (c) => {
      const msgs = (
        await c.query<{
          id: string;
          folder_id: string;
          provider_uid: string | null;
          provider_message_id: string | null;
          from_address: string;
          subject: string;
          body_text: string;
          pii_erased_at: Date | null;
        }>(
          `SELECT id, folder_id, provider_uid::text AS provider_uid, provider_message_id,
                  from_address, subject, body_text, pii_erased_at
           FROM ludy_mail.message
           WHERE org_id = $1 AND id = ANY($2::uuid[])`,
          [orgId, [msgPromotedErased, msgDetachedErased, msgBothDeleted, msgSurvivingKept, msgPendingAliasDel]],
        )
      ).rows;
      const dupCount =
        (await c.query(`SELECT 1 FROM ludy_mail.imap_duplicate_uid WHERE org_id = $1 AND mailbox_id = $2`, [orgId, box.id]))
          .rowCount ?? 0;
      const attCount =
        (await c.query(`SELECT 1 FROM ludy_mail.message_attachment WHERE org_id = $1 AND message_id = $2`, [orgId, msgDetachedErased]))
          .rowCount ?? 0;
      const survAliasPruned =
        (
          await c.query(
            `SELECT 1 FROM ludy_mail.thread_folder WHERE org_id = $1 AND thread_id = $2 AND folder_id = $3`,
            [orgId, thrSurvivingKept, projectsFolderId],
          )
        ).rowCount ?? 0;
      return { msgs: new Map(msgs.map((m) => [m.id, m])), dupCount, attCount, survAliasPruned };
    });

    expect(mixedState.msgs.get(msgPromotedErased)).toMatchObject({
      folder_id: projectsFolderId,
      provider_uid: '20',
      provider_message_id: 'imap:Projects:7:20',
    });
    expect(mixedState.msgs.get(msgPromotedErased)?.pii_erased_at).not.toBeNull();
    expect(mixedState.msgs.get(msgDetachedErased)).toMatchObject({
      provider_uid: null,
      provider_message_id: null,
      from_address: 'redacted@erased.invalid',
      subject: '',
      body_text: '',
    });
    expect(mixedState.msgs.get(msgDetachedErased)?.pii_erased_at).not.toBeNull();
    expect(mixedState.msgs.has(msgBothDeleted)).toBe(false);
    expect(mixedState.msgs.has(msgPendingAliasDel)).toBe(false);
    expect(mixedState.msgs.get(msgSurvivingKept)).toMatchObject({
      folder_id: inboxFolderId,
      provider_uid: '13',
      provider_message_id: 'imap:INBOX:7:13',
    });
    expect(mixedState.dupCount).toBe(0);
    expect(mixedState.attCount).toBe(0);
    expect(mixedState.survAliasPruned).toBe(0);

    // 3. Stale extraction-failure flush is rejected and matching flush without nextCursor preserves last_synced_at.
    const baselineSyncAt = new Date(Date.UTC(2026, 11, 20, 12, 0, 0));
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_mail.mailbox_account
         SET sync_cursor = '{"v":1,"cursor":"fresh"}',
             last_synced_at = $2::timestamptz
         WHERE org_id = $1 AND id = $3`,
        [orgId, baselineSyncAt.toISOString(), box.id],
      ),
    );
    const staleRes = await worker.execute<{ upserted: number }>(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        expectedSyncCursor: '{"v":1,"cursor":"stale"}',
        expectedLastSyncedAt: new Date(Date.UTC(2026, 11, 20, 11, 0, 0)).toISOString(),
        messages: [
          {
            providerMessageId: 'stale-om-msg-1',
            providerThreadId: 'stale-om-thr-1',
            providerFolderIds: ['INBOX'],
            providerUid: null,
            direction: 'inbound',
            fromAddress: 'stale@example.com',
            fromName: null,
            toAddresses: [],
            ccAddresses: [],
            bccAddresses: [],
            replyToAddresses: [],
            subject: 'Stale',
            bodyText: 'Should be rejected',
            sanitizedHtmlKey: null,
            hasRemoteImages: false,
            isRead: false,
            isFlagged: false,
            labels: [],
            sentAt: baselineSyncAt.toISOString(),
            attachments: [],
          },
        ],
      },
      { actor: sysActor, orgId },
    );
    expect(staleRes.upserted).toBe(0);
    const staleMsgCount = await withAdmin(
      async (c) =>
        (await c.query(`SELECT 1 FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'stale-om-msg-1'`, [orgId]))
          .rowCount ?? 0,
    );
    expect(staleMsgCount).toBe(0);
    const guardedNoCursor = await worker.execute<{ upserted: number }>(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        expectedSyncCursor: '{"v":1,"cursor":"fresh"}',
        expectedLastSyncedAt: baselineSyncAt.toISOString(),
        messages: [],
      },
      { actor: sysActor, orgId },
    );
    expect(guardedNoCursor.upserted).toBe(0);
    const afterGuarded = await withAdmin(
      async (c) =>
        (
          await c.query<{ sync_cursor: string; last_synced_at: Date }>(
            `SELECT sync_cursor, last_synced_at FROM ludy_mail.mailbox_account WHERE org_id = $1 AND id = $2`,
            [orgId, box.id],
          )
        ).rows[0]!,
    );
    expect(afterGuarded.sync_cursor).toBe('{"v":1,"cursor":"fresh"}');
    expect(afterGuarded.last_synced_at.toISOString()).toBe(baselineSyncAt.toISOString());
  });

  it('merges true isRead/isFlagged flags from duplicate Sent UID aliases immediately without breaking PDPL tombstones (#14329)', async () => {
    const owner = await newUser('owner-14329');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Mail Dup Sent Flags Org');
    const sysActor = { type: 'system' as const, component: 'mail.sync' };
    const box = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      { provider: 'sandbox', emailAddress: 'sentflags14329@example.com', displayName: 'Sent Flags 14329 Box' },
      { actor: asUser(owner.id), orgId },
    );

    const makeSent = (
      uid: number,
      rfcMessageId: string,
      flags: { isRead: boolean; isFlagged: boolean },
      subject = 'Duplicate Sent Copy',
      bodyText = 'Original outbound body',
    ) => ({
      providerMessageId: `imap:Sent:7:${uid}`,
      providerThreadId: `imap-msg:${rfcMessageId.replace(/^<|>$/g, '')}`,
      providerFolderIds: ['Sent'],
      providerUid: uid,
      rfcMessageId,
      direction: 'outbound' as const,
      fromAddress: 'sentflags14329@example.com',
      fromName: 'Sender',
      toAddresses: [{ email: 'cust@example.com', name: null }],
      ccAddresses: [],
      bccAddresses: [],
      replyToAddresses: [],
      subject,
      bodyText,
      sanitizedHtmlKey: null,
      hasRemoteImages: false,
      isRead: flags.isRead,
      isFlagged: flags.isFlagged,
      labels: [],
      sentAt: '2027-01-10T08:00:00.000Z',
      attachments: [],
    });

    // Sync Sent UID 901 unread and unflagged first.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [{ providerFolderId: 'Sent', kind: 'sent', name: 'Sent', sortOrder: 20, imapUidvalidity: 7 }],
        messages: [makeSent(901, '<sent-dup-flags@example.com>', { isRead: false, isFlagged: false })],
      },
      { actor: sysActor, orgId },
    );

    // Sync duplicate Sent UID 902 with isRead=true, isFlagged=true -> aliases 902 -> 901 and merges true flags immediately.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [makeSent(902, '<sent-dup-flags@example.com>', { isRead: true, isFlagged: true })],
      },
      { actor: sysActor, orgId },
    );

    const afterTrueMerge = await withAdmin(async (c) => {
      const msg = (
        await c.query<{ id: string; thread_id: string; provider_uid: string; is_read: boolean }>(
          `SELECT id, thread_id, provider_uid::text AS provider_uid, is_read
           FROM ludy_mail.message
           WHERE org_id = $1 AND mailbox_id = $2 AND rfc_message_id = '<sent-dup-flags@example.com>'`,
          [orgId, box.id],
        )
      ).rows;
      const thread = (
        await c.query<{ is_flagged: boolean; unread_count: number }>(
          `SELECT is_flagged, unread_count FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
          [orgId, msg[0]!.thread_id],
        )
      ).rows[0]!;
      const alias = (
        await c.query<{ duplicate_uid: string; kept_uid: string }>(
          `SELECT duplicate_uid::text AS duplicate_uid, kept_uid::text AS kept_uid
           FROM ludy_mail.imap_duplicate_uid
           WHERE org_id = $1 AND mailbox_id = $2 AND duplicate_uid = 902`,
          [orgId, box.id],
        )
      ).rows;
      return { msg, thread, alias };
    });
    expect(afterTrueMerge.msg).toHaveLength(1);
    expect(afterTrueMerge.msg[0]!.provider_uid).toBe('901');
    expect(afterTrueMerge.msg[0]!.is_read).toBe(true);
    expect(afterTrueMerge.thread).toEqual({ is_flagged: true, unread_count: 0 });
    expect(afterTrueMerge.alias).toEqual([{ duplicate_uid: '902', kept_uid: '901' }]);

    // Sync a third duplicate Sent UID 903 with false flags -> must NOT clear true flags on the kept row/thread.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [makeSent(903, '<sent-dup-flags@example.com>', { isRead: false, isFlagged: false })],
      },
      { actor: sysActor, orgId },
    );
    const afterFalseDup = await withAdmin(async (c) => {
      const msg = (
        await c.query<{ is_read: boolean; thread_id: string }>(
          `SELECT is_read, thread_id FROM ludy_mail.message
           WHERE org_id = $1 AND mailbox_id = $2 AND rfc_message_id = '<sent-dup-flags@example.com>'`,
          [orgId, box.id],
        )
      ).rows[0]!;
      const thread = (
        await c.query<{ is_flagged: boolean; unread_count: number }>(
          `SELECT is_flagged, unread_count FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
          [orgId, msg.thread_id],
        )
      ).rows[0]!;
      return { msg, thread };
    });
    expect(afterFalseDup.msg.is_read).toBe(true);
    expect(afterFalseDup.thread).toEqual({ is_flagged: true, unread_count: 0 });

    // PDPL erasure: erase Sent UID 911, then sync duplicate Sent UID 912 with unredacted PII and true flags.
    // Flags merge without restoring PII or overwriting pii_erased_at.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [makeSent(911, '<sent-erased-dup@example.com>', { isRead: false, isFlagged: false })],
      },
      { actor: sysActor, orgId },
    );
    const erasedBefore = await withAdmin(async (c) => {
      const row = (
        await c.query<{ id: string; thread_id: string; pii_erased_at: Date }>(
          `UPDATE ludy_mail.message
           SET pii_erased_at = now(),
               from_address = 'redacted@erased.invalid',
               from_name = NULL,
               to_addresses = '[]'::jsonb,
               subject = '',
               body_text = '',
               sanitized_html_key = NULL,
               has_remote_images = false
           WHERE org_id = $1 AND mailbox_id = $2 AND rfc_message_id = '<sent-erased-dup@example.com>'
           RETURNING id, thread_id, pii_erased_at`,
          [orgId, box.id],
        )
      ).rows[0]!;
      return row;
    });

    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        messages: [
          makeSent(
            912,
            '<sent-erased-dup@example.com>',
            { isRead: true, isFlagged: true },
            'SECRET UNREDACTED SUBJECT',
            'SECRET UNREDACTED BODY',
          ),
        ],
      },
      { actor: sysActor, orgId },
    );

    const erasedAfter = await withAdmin(async (c) => {
      const msg = (
        await c.query<{
          provider_uid: string;
          is_read: boolean;
          subject: string;
          body_text: string;
          from_address: string;
          sanitized_html_key: string | null;
          pii_erased_at: Date | null;
        }>(
          `SELECT provider_uid::text AS provider_uid, is_read, subject, body_text, from_address, sanitized_html_key, pii_erased_at
           FROM ludy_mail.message
           WHERE org_id = $1 AND id = $2`,
          [orgId, erasedBefore.id],
        )
      ).rows[0]!;
      const thread = (
        await c.query<{ is_flagged: boolean; unread_count: number }>(
          `SELECT is_flagged, unread_count FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
          [orgId, erasedBefore.thread_id],
        )
      ).rows[0]!;
      return { msg, thread };
    });
    expect(erasedAfter.msg.provider_uid).toBe('911');
    expect(erasedAfter.msg.is_read).toBe(true);
    expect(erasedAfter.thread).toEqual({ is_flagged: true, unread_count: 0 });
    expect(erasedAfter.msg.pii_erased_at?.toISOString()).toBe(erasedBefore.pii_erased_at.toISOString());
    expect(erasedAfter.msg.subject).toBe('');
    expect(erasedAfter.msg.body_text).toBe('');
    expect(erasedAfter.msg.from_address).toBe('redacted@erased.invalid');
    expect(erasedAfter.msg.sanitized_html_key).toBeNull();
  });

  it('queues move, read, and star writebacks, protects them from stale syncs, retries safely, and keeps message.folder_id aligned (#13642)', async () => {
    const owner = await newUser('owner-writeback');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Mail Writeback Org');
    const sysActor = { type: 'system' as const, component: 'mail.sync' };
    const box = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      {
        provider: 'sandbox',
        emailAddress: 'wb@example.com',
        displayName: 'Writeback Box',
      },
      { actor: asUser(owner.id), orgId },
    );

    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [
          { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 },
          { providerFolderId: 'ARCHIVE', name: 'Archive', kind: 'archive', sortOrder: 40 },
          { providerFolderId: 'TRASH', name: 'Trash', kind: 'trash', sortOrder: 60 },
        ],
        messages: [
          {
            providerMessageId: 'wb-msg-1',
            providerThreadId: 'wb-thr-1',
            providerFolderIds: ['INBOX'],
            direction: 'inbound',
            fromAddress: 'sender@example.com',
            fromName: 'Sender',
            toAddresses: [{ email: 'wb@example.com', name: null }],
            ccAddresses: [],
            bccAddresses: [],
            replyToAddresses: [],
            subject: 'Writeback test',
            bodyText: 'Hello writeback',
            isRead: false,
            isFlagged: false,
            labels: [],
            sentAt: new Date(Date.UTC(2026, 11, 22, 9, 0, 0)).toISOString(),
            attachments: [],
          },
          {
            providerMessageId: 'wb-msg-2',
            providerThreadId: 'wb-thr-1',
            providerFolderIds: ['INBOX'],
            direction: 'inbound',
            fromAddress: 'sender@example.com',
            fromName: 'Sender',
            toAddresses: [{ email: 'wb@example.com', name: null }],
            ccAddresses: [],
            bccAddresses: [],
            replyToAddresses: [],
            subject: 'Re: Writeback test',
            bodyText: 'Follow up',
            isRead: false,
            isFlagged: false,
            labels: [],
            sentAt: new Date(Date.UTC(2026, 11, 22, 9, 5, 0)).toISOString(),
            attachments: [],
          },
        ],
      },
      { actor: sysActor, orgId },
    );

    const { threadId, msg1Id, msg2Id, archiveFolderId } = await withAdmin(async (c) => {
      const m1 = (
        await c.query<{ id: string; thread_id: string }>(
          `SELECT id, thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'wb-msg-1'`,
          [orgId],
        )
      ).rows[0]!;
      const m2 = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'wb-msg-2'`,
          [orgId],
        )
      ).rows[0]!;
      const arch = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_mail.folder WHERE org_id = $1 AND mailbox_id = $2 AND kind = 'archive'`,
          [orgId, box.id],
        )
      ).rows[0]!;
      return { threadId: m1.thread_id, msg1Id: m1.id, msg2Id: m2.id, archiveFolderId: arch.id };
    });

    await api.execute('mail.thread.mark_read', { threadId, read: true }, { actor: asUser(owner.id), orgId });
    await api.execute('mail.thread.set_flagged', { threadId, flagged: true }, { actor: asUser(owner.id), orgId });
    await api.execute('mail.thread.move', { threadId, targetFolderKind: 'archive' }, { actor: asUser(owner.id), orgId });

    // Verify outbox emitted mail.mailbox.writeback_requested.
    const outboxCount = await withAdmin(
      async (c) =>
        (
          await c.query(
            `SELECT 1 FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'mail.mailbox.writeback_requested' AND payload->>'mailboxId' = $2`,
            [orgId, box.id],
          )
        ).rowCount ?? 0,
    );
    expect(outboxCount).toBeGreaterThanOrEqual(3);

    // While writebacks are pending, a stale sync flagUpdate MUST NOT undo move, read, or star.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        flagUpdates: [
          {
            providerMessageId: 'wb-msg-1',
            isRead: false,
            isFlagged: false,
            providerFolderIds: ['INBOX'],
          },
        ],
      },
      { actor: sysActor, orgId },
    );

    const midState = await withAdmin(async (c) => {
      const thr = (
        await c.query<{ is_flagged: boolean; unread_count: number }>(
          `SELECT is_flagged, unread_count FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
          [orgId, threadId],
        )
      ).rows[0]!;
      const folders = (
        await c.query<{ kind: string }>(
          `SELECT f.kind FROM ludy_mail.thread_folder tf JOIN ludy_mail.folder f ON f.org_id = tf.org_id AND f.id = tf.folder_id WHERE tf.org_id = $1 AND tf.thread_id = $2`,
          [orgId, threadId],
        )
      ).rows.map((r) => r.kind);
      return { thr, folders };
    });
    expect(midState.thr.is_flagged).toBe(true);
    expect(midState.thr.unread_count).toBe(0);
    expect(midState.folders).toEqual(['archive']);

    // Worker atomically claims pending writebacks (with lease + generation numbers).
    const pending1 = await worker.execute<{
      items: Array<{
        threadId: string;
        pendingMoveFolderId: string | null;
        pendingMoveGen: number | null;
        pendingRead: boolean | null;
        pendingReadGen: number | null;
        pendingFlag: boolean | null;
        pendingFlagGen: number | null;
        messages: Array<{ messageId: string }>;
      }>;
    }>('mail.sync.writeback_claim', { mailboxId: box.id }, { actor: sysActor, orgId });
    expect(pending1.items).toHaveLength(1);
    const item = pending1.items[0]!;
    expect(item.pendingMoveFolderId).toBe(archiveFolderId);
    expect(item.pendingRead).toBe(true);
    expect(item.pendingFlag).toBe(true);

    // While leased, a second concurrent worker claim returns empty.
    const leasedAgain = await worker.execute<{ items: unknown[] }>(
      'mail.sync.writeback_claim',
      { mailboxId: box.id },
      { actor: sysActor, orgId },
    );
    expect(leasedAgain.items).toHaveLength(0);

    // Transient failure releases lease, schedules exponential backoff, and keeps pending guards active.
    const failRes = await worker.execute<{ attempts: number; gaveUp: boolean; nextAttemptAt: string | null }>(
      'mail.sync.writeback_fail',
      {
        mailboxId: box.id,
        threadId,
        errorCode: 'HTTP_503',
        appliedMoveGen: item.pendingMoveGen,
        appliedReadGen: item.pendingReadGen,
        appliedFlagGen: item.pendingFlagGen,
      },
      { actor: sysActor, orgId },
    );
    expect(failRes.attempts).toBe(1);
    expect(failRes.gaveUp).toBe(false);
    expect(failRes.nextAttemptAt).not.toBeNull();

    // While backed off, writeback_claim hides it until nextAttemptAt arrives.
    const pendingDuringBackoff = await worker.execute<{ items: unknown[] }>(
      'mail.sync.writeback_claim',
      { mailboxId: box.id },
      { actor: sysActor, orgId },
    );
    expect(pendingDuringBackoff.items).toHaveLength(0);

    // Simulate a newer user read toggle while the earlier writeback was in flight.
    await api.execute('mail.thread.mark_read', { threadId, read: false }, { actor: asUser(owner.id), orgId });

    // ACK with the OLD read gen must clear move and flag, update message.folder_id,
    // and preserve the newer pending_read = false!
    const ackRes = await worker.execute<{
      clearedMove: boolean;
      clearedRead: boolean;
      clearedFlag: boolean;
      updatedMessages: number;
    }>(
      'mail.sync.writeback_ack',
      {
        mailboxId: box.id,
        threadId,
        appliedMoveGen: item.pendingMoveGen,
        movedFolderId: archiveFolderId,
        movedMessages: [{ messageId: msg1Id }, { messageId: msg2Id }],
        appliedReadGen: item.pendingReadGen,
        appliedFlagGen: item.pendingFlagGen,
      },
      { actor: sysActor, orgId },
    );
    expect(ackRes.clearedMove).toBe(true);
    expect(ackRes.clearedFlag).toBe(true);
    expect(ackRes.clearedRead).toBe(false);
    expect(ackRes.updatedMessages).toBe(2);

    // Confirm BOTH messages now point to archiveFolderId so a later sibling flagUpdate cannot undo the move!
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        flagUpdates: [
          {
            providerMessageId: 'wb-msg-1',
            providerFolderIds: ['ARCHIVE'],
          },
        ],
      },
      { actor: sysActor, orgId },
    );

    const afterState = await withAdmin(async (c) => {
      const msgFolders = (
        await c.query<{ folder_id: string }>(
          `SELECT folder_id FROM ludy_mail.message WHERE org_id = $1 AND thread_id = $2 ORDER BY provider_message_id`,
          [orgId, threadId],
        )
      ).rows.map((r) => r.folder_id);
      const threadFolders = (
        await c.query<{ kind: string }>(
          `SELECT f.kind FROM ludy_mail.thread_folder tf JOIN ludy_mail.folder f ON f.org_id = tf.org_id AND f.id = tf.folder_id WHERE tf.org_id = $1 AND tf.thread_id = $2`,
          [orgId, threadId],
        )
      ).rows.map((r) => r.kind);
      const thr = (
        await c.query<{ pending_read: boolean | null; pending_move_folder_id: string | null; pending_flag: boolean | null }>(
          `SELECT pending_read, pending_move_folder_id, pending_flag FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
          [orgId, threadId],
        )
      ).rows[0]!;
      return { msgFolders, threadFolders, thr };
    });
    expect(afterState.msgFolders).toEqual([archiveFolderId, archiveFolderId]);
    expect(afterState.threadFolders).toEqual(['archive']);
    expect(afterState.thr.pending_move_folder_id).toBeNull();
    expect(afterState.thr.pending_flag).toBeNull();
    expect(afterState.thr.pending_read).toBe(false);
  });

  it('clears writeback_lease_until on stale ack without advancing cursor, skips unchanged batch flag updates, locks threads deterministically, and clears leases on needs_reauth (#14339)', async () => {
    const owner = await newUser('owner-mail-14339');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Mail 14339 Org');
    const sysActor = { type: 'system' as const, component: 'mail.sync' };
    const box = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      {
        provider: 'sandbox',
        emailAddress: 'm14339@example.com',
        displayName: 'Mail 14339 Box',
      },
      { actor: asUser(owner.id), orgId },
    );

    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [
          { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 },
          { providerFolderId: 'ARCHIVE', name: 'Archive', kind: 'archive', sortOrder: 40 },
          { providerFolderId: 'TRASH', name: 'Trash', kind: 'trash', sortOrder: 60 },
        ],
        messages: [
          {
            providerMessageId: 'p14339-msg-1',
            providerThreadId: 'p14339-thr-1',
            providerFolderIds: ['INBOX'],
            providerUid: 101,
            direction: 'inbound',
            fromAddress: 'sender@example.com',
            fromName: 'Sender',
            toAddresses: [{ email: 'm14339@example.com', name: null }],
            ccAddresses: [],
            bccAddresses: [],
            replyToAddresses: [],
            subject: 'Thread 1',
            bodyText: 'Body 1',
            isRead: true,
            isFlagged: true,
            labels: ['vip'],
            sentAt: new Date(Date.UTC(2026, 11, 23, 9, 0, 0)).toISOString(),
            attachments: [],
          },
          {
            providerMessageId: 'p14339-msg-2',
            providerThreadId: 'p14339-thr-2',
            providerFolderIds: ['INBOX'],
            providerUid: 102,
            direction: 'inbound',
            fromAddress: 'sender@example.com',
            fromName: 'Sender',
            toAddresses: [{ email: 'm14339@example.com', name: null }],
            ccAddresses: [],
            bccAddresses: [],
            replyToAddresses: [],
            subject: 'Thread 2',
            bodyText: 'Body 2',
            isRead: false,
            isFlagged: false,
            labels: [],
            sentAt: new Date(Date.UTC(2026, 11, 23, 9, 5, 0)).toISOString(),
            attachments: [],
          },
        ],
      },
      { actor: sysActor, orgId },
    );

    const { thread1Id, thread2Id, msg1Id, msg2CreatedAt } = await withAdmin(async (c) => {
      const m1 = (
        await c.query<{ id: string; thread_id: string }>(
          `SELECT id, thread_id FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'p14339-msg-1'`,
          [orgId],
        )
      ).rows[0]!;
      const m2 = (
        await c.query<{ thread_id: string; created_at: Date }>(
          `SELECT thread_id, created_at FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'p14339-msg-2'`,
          [orgId],
        )
      ).rows[0]!;
      return {
        thread1Id: m1.thread_id,
        thread2Id: m2.thread_id,
        msg1Id: m1.id,
        msg2CreatedAt: m2.created_at,
      };
    });

    // (c) Unchanged flags are skipped in batch sync without redundant writes or thread recomputes.
    const sentinelTs = new Date('2026-01-01T00:00:00.000Z');
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_mail.message SET updated_at = $3 WHERE org_id = $1 AND mailbox_id = $2`,
        [orgId, box.id, sentinelTs],
      );
      await c.query(
        `UPDATE ludy_mail.thread SET updated_at = $3 WHERE org_id = $1 AND mailbox_id = $2`,
        [orgId, box.id, sentinelTs],
      );
    });

    const noopSync = await worker.execute<{ flagUpdated: number }>(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        flagUpdates: [
          { providerMessageId: 'p14339-msg-1', isRead: true, isFlagged: true, labels: ['vip'] },
          { providerFolderId: 'INBOX', providerUid: 102, isRead: false, isFlagged: false, labels: [] },
        ],
      },
      { actor: sysActor, orgId },
    );
    expect(noopSync.flagUpdated).toBe(0);

    const afterNoop = await withAdmin(async (c) => {
      const msgTs = (
        await c.query<{ updated_at: Date }>(
          `SELECT updated_at FROM ludy_mail.message WHERE org_id = $1 AND mailbox_id = $2 ORDER BY provider_uid`,
          [orgId, box.id],
        )
      ).rows.map((r) => r.updated_at.toISOString());
      const thrTs = (
        await c.query<{ updated_at: Date }>(
          `SELECT updated_at FROM ludy_mail.thread WHERE org_id = $1 AND mailbox_id = $2 ORDER BY provider_thread_id`,
          [orgId, box.id],
        )
      ).rows.map((r) => r.updated_at.toISOString());
      return { msgTs, thrTs };
    });
    expect(afterNoop.msgTs).toEqual([sentinelTs.toISOString(), sentinelTs.toISOString()]);
    expect(afterNoop.thrTs).toEqual([sentinelTs.toISOString(), sentinelTs.toISOString()]);

    // Mixed batch: only msg 2 changes; msg 1 stays untouched.
    const mixedSync = await worker.execute<{ flagUpdated: number }>(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        flagUpdates: [
          { providerMessageId: 'p14339-msg-1', isRead: true, isFlagged: true, labels: ['vip'] },
          { providerFolderId: 'INBOX', providerUid: 102, isRead: true },
        ],
      },
      { actor: sysActor, orgId },
    );
    expect(mixedSync.flagUpdated).toBe(1);

    const afterMixed = await withAdmin(async (c) => {
      const m1 = (
        await c.query<{ updated_at: Date }>(
          `SELECT updated_at FROM ludy_mail.message WHERE org_id = $1 AND id = $2`,
          [orgId, msg1Id],
        )
      ).rows[0]!;
      const t2 = (
        await c.query<{ unread_count: number }>(
          `SELECT unread_count FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
          [orgId, thread2Id],
        )
      ).rows[0]!;
      return { m1UpdatedAt: m1.updated_at.toISOString(), t2Unread: t2.unread_count };
    });
    expect(afterMixed.m1UpdatedAt).toBe(sentinelTs.toISOString());
    expect(afterMixed.t2Unread).toBe(0);

    // (a) Stale ack after a newer queued op clears writeback_lease_until without advancing cursor.
    await api.execute('mail.thread.move', { threadId: thread1Id, targetFolderKind: 'archive' }, { actor: asUser(owner.id), orgId });
    const claim1 = await worker.execute<{
      items: Array<{
        threadId: string;
        writebackGen: number;
        claimedLeaseUntil?: string | null;
        pendingMoveGen: number | null;
      }>;
    }>('mail.sync.writeback_claim', { mailboxId: box.id }, { actor: sysActor, orgId });
    expect(claim1.items).toHaveLength(1);
    const firstItem = claim1.items[0]!;
    expect(firstItem.claimedLeaseUntil).toBeTruthy();

    // Queue a newer move on the same thread while writeback 1 is in flight (supersedes gen & pendingMoveGen).
    await api.execute('mail.thread.move', { threadId: thread1Id, targetFolderKind: 'trash' }, { actor: asUser(owner.id), orgId });

    // Ack with the stale gen, matching claimedLeaseUntil, and a cursor patch:
    // lease MUST clear (no second worker claimed yet), cursor MUST stay null, newer move MUST remain pending.
    const staleAck = await worker.execute<{
      clearedMove: boolean;
      clearedRead: boolean;
      clearedFlag: boolean;
    }>(
      'mail.sync.writeback_ack',
      {
        mailboxId: box.id,
        threadId: thread1Id,
        expectedWritebackGen: firstItem.writebackGen,
        claimedLeaseUntil: firstItem.claimedLeaseUntil,
        appliedMoveGen: firstItem.pendingMoveGen,
        nextMessageCursor: { createdAt: msg2CreatedAt.toISOString(), id: msg1Id },
      },
      { actor: sysActor, orgId },
    );
    expect(staleAck.clearedMove).toBe(false);
    expect(staleAck.clearedRead).toBe(false);
    expect(staleAck.clearedFlag).toBe(false);

    const afterStaleAck = await withAdmin(async (c) => {
      return (
        await c.query<{
          writeback_lease_until: Date | null;
          writeback_cursor_at: Date | null;
          writeback_cursor_id: string | null;
          pending_move_folder_id: string | null;
        }>(
          `SELECT writeback_lease_until, writeback_cursor_at, writeback_cursor_id, pending_move_folder_id
           FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
          [orgId, thread1Id],
        )
      ).rows[0]!;
    });
    expect(afterStaleAck.writeback_lease_until).toBeNull();
    expect(afterStaleAck.writeback_cursor_at).toBeNull();
    expect(afterStaleAck.writeback_cursor_id).toBeNull();
    expect(afterStaleAck.pending_move_folder_id).not.toBeNull();

    // Immediate re-claim succeeds without waiting for the 300s lease expiry.
    const claim2 = await worker.execute<{
      items: Array<{ threadId: string; targetFolderKind: string | null; claimedLeaseUntil?: string | null }>;
    }>('mail.sync.writeback_claim', { mailboxId: box.id }, { actor: sysActor, orgId });
    expect(claim2.items).toHaveLength(1);
    expect(claim2.items[0]!.targetFolderKind).toBe('trash');
    const secondLeaseUntil = claim2.items[0]!.claimedLeaseUntil!;

    // A late ack or fail carrying worker 1's superseded claimedLeaseUntil MUST NOT clear worker 2's live lease.
    await worker.execute(
      'mail.sync.writeback_ack',
      {
        mailboxId: box.id,
        threadId: thread1Id,
        expectedWritebackGen: firstItem.writebackGen,
        claimedLeaseUntil: firstItem.claimedLeaseUntil,
        appliedMoveGen: firstItem.pendingMoveGen,
      },
      { actor: sysActor, orgId },
    );
    await worker.execute(
      'mail.sync.writeback_fail',
      {
        mailboxId: box.id,
        threadId: thread1Id,
        claimedLeaseUntil: firstItem.claimedLeaseUntil,
        errorCode: 'HTTP_503',
        appliedMoveGen: firstItem.pendingMoveGen,
      },
      { actor: sysActor, orgId },
    );
    const afterLateFromFirst = await withAdmin(async (c) => {
      return (
        await c.query<{ writeback_lease_until: Date | null; writeback_attempts: number }>(
          `SELECT writeback_lease_until, writeback_attempts
           FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
          [orgId, thread1Id],
        )
      ).rows[0]!;
    });
    expect(afterLateFromFirst.writeback_lease_until?.toISOString()).toBe(secondLeaseUntil);
    expect(afterLateFromFirst.writeback_attempts).toBe(0);

    // (b) Concurrent mark_read and reverse-ordered batch flagUpdates complete without deadlock.
    await Promise.all([
      api.execute('mail.thread.mark_read', { threadId: thread1Id, read: false }, { actor: asUser(owner.id), orgId }),
      api.execute('mail.thread.mark_read', { threadId: thread2Id, read: false }, { actor: asUser(owner.id), orgId }),
      worker.execute(
        'mail.sync.apply',
        {
          mailboxId: box.id,
          flagUpdates: [
            { providerMessageId: 'p14339-msg-2', isRead: true },
            { providerMessageId: 'p14339-msg-1', isRead: true },
          ],
        },
        { actor: sysActor, orgId },
      ),
    ]);

    // (d) Transitioning mailbox status to needs_reauth clears held writeback_lease_until while keeping pending ops.
    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        mailboxStatus: 'needs_reauth',
      },
      { actor: sysActor, orgId },
    );

    const afterReauth = await withAdmin(async (c) => {
      const mbox = (
        await c.query<{ status: string }>(
          `SELECT status FROM ludy_mail.mailbox_account WHERE org_id = $1 AND id = $2`,
          [orgId, box.id],
        )
      ).rows[0]!;
      const thr = (
        await c.query<{
          writeback_lease_until: Date | null;
          pending_move_folder_id: string | null;
        }>(
          `SELECT writeback_lease_until, pending_move_folder_id
           FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
          [orgId, thread1Id],
        )
      ).rows[0]!;
      return { mbox, thr };
    });
    expect(afterReauth.mbox.status).toBe('needs_reauth');
    expect(afterReauth.thr.writeback_lease_until).toBeNull();
    expect(afterReauth.thr.pending_move_folder_id).not.toBeNull();
  });

  it('persists unlocated-move pagination marker across writeback claims and atomically rewinds cursor on fail or new move (#14447)', async () => {
    const owner = await newUser('owner-mail-14447');
    const { orgId } = await createOrg(api, asUser(owner.id), 'Mail 14447 Org');
    const sysActor = { type: 'system' as const, component: 'mail.sync' };
    const box = await api.execute<MailMailboxView>(
      'mail.mailbox.connect',
      {
        provider: 'sandbox',
        emailAddress: 'm14447@example.com',
        displayName: 'Mail 14447 Box',
      },
      { actor: asUser(owner.id), orgId },
    );

    await worker.execute(
      'mail.sync.apply',
      {
        mailboxId: box.id,
        folders: [
          { providerFolderId: 'INBOX', name: 'Inbox', kind: 'inbox', sortOrder: 10 },
          { providerFolderId: 'ARCHIVE', name: 'Archive', kind: 'archive', sortOrder: 40 },
          { providerFolderId: 'TRASH', name: 'Trash', kind: 'trash', sortOrder: 60 },
        ],
        messages: [
          {
            providerMessageId: 'p14447-msg-1',
            providerThreadId: 'p14447-thr-1',
            providerFolderIds: ['INBOX'],
            providerUid: 201,
            direction: 'inbound',
            fromAddress: 'sender@example.com',
            fromName: 'Sender',
            toAddresses: [{ email: 'm14447@example.com', name: null }],
            ccAddresses: [],
            bccAddresses: [],
            replyToAddresses: [],
            subject: 'Thread 14447',
            bodyText: 'Page 1 message',
            isRead: false,
            isFlagged: false,
            labels: [],
            sentAt: new Date(Date.UTC(2026, 11, 24, 9, 0, 0)).toISOString(),
            attachments: [],
          },
          {
            providerMessageId: 'p14447-msg-2',
            providerThreadId: 'p14447-thr-1',
            providerFolderIds: ['INBOX'],
            providerUid: 202,
            direction: 'inbound',
            fromAddress: 'sender@example.com',
            fromName: 'Sender',
            toAddresses: [{ email: 'm14447@example.com', name: null }],
            ccAddresses: [],
            bccAddresses: [],
            replyToAddresses: [],
            subject: 'Thread 14447',
            bodyText: 'Page 2 message',
            isRead: false,
            isFlagged: false,
            labels: [],
            sentAt: new Date(Date.UTC(2026, 11, 24, 9, 5, 0)).toISOString(),
            attachments: [],
          },
        ],
      },
      { actor: sysActor, orgId },
    );

    const { threadId, msg1Id, msg1CreatedAt } = await withAdmin(async (c) => {
      const m1 = (
        await c.query<{ id: string; thread_id: string; created_at: Date }>(
          `SELECT id, thread_id, created_at FROM ludy_mail.message WHERE org_id = $1 AND provider_message_id = 'p14447-msg-1'`,
          [orgId],
        )
      ).rows[0]!;
      return { threadId: m1.thread_id, msg1Id: m1.id, msg1CreatedAt: m1.created_at };
    });

    await api.execute('mail.thread.move', { threadId, targetFolderKind: 'archive' }, { actor: asUser(owner.id), orgId });

    // Page 1 claim: no prior unlocated move.
    const claim1 = await worker.execute<{
      items: Array<{
        threadId: string;
        writebackGen: number;
        claimedLeaseUntil?: string | null;
        pendingMoveGen: number | null;
        hasPriorUnlocatedMove?: boolean;
      }>;
    }>('mail.sync.writeback_claim', { mailboxId: box.id, limit: 1 }, { actor: sysActor, orgId });
    expect(claim1.items).toHaveLength(1);
    const page1 = claim1.items[0]!;
    expect(page1.hasPriorUnlocatedMove).toBeUndefined();
    expect(page1.pendingMoveGen).toBeGreaterThan(0);

    // Intermediate ack advances cursor and records unlocatedMoveGen in the same transaction.
    await worker.execute(
      'mail.sync.writeback_ack',
      {
        mailboxId: box.id,
        threadId,
        expectedWritebackGen: page1.writebackGen,
        claimedLeaseUntil: page1.claimedLeaseUntil,
        appliedMoveGen: null,
        appliedReadGen: null,
        appliedFlagGen: null,
        nextMessageCursor: { createdAt: msg1CreatedAt.toISOString(), id: msg1Id },
        unlocatedMoveGen: page1.pendingMoveGen,
      },
      { actor: sysActor, orgId },
    );

    // Page 2 claim (as if from another worker or subsequent pass): sees hasPriorUnlocatedMove: true.
    const claim2 = await worker.execute<{
      items: Array<{
        threadId: string;
        writebackGen: number;
        claimedLeaseUntil?: string | null;
        pendingMoveGen: number | null;
        hasPriorUnlocatedMove?: boolean;
      }>;
    }>('mail.sync.writeback_claim', { mailboxId: box.id, limit: 1 }, { actor: sysActor, orgId });
    expect(claim2.items).toHaveLength(1);
    const page2 = claim2.items[0]!;
    expect(page2.hasPriorUnlocatedMove).toBe(true);

    // Calling writeback_fail directly (even if catch-path writeback_ack failed) atomically rewinds cursor
    // and sanitizes any forged internal page-marker prefix.
    await worker.execute(
      'mail.sync.writeback_fail',
      {
        mailboxId: box.id,
        threadId,
        claimedLeaseUntil: page2.claimedLeaseUntil,
        errorCode: `MAILBOX_WRITEBACK_UNLOCATED_MOVE_PAGE:${page2.pendingMoveGen}`,
        permanent: false,
        appliedMoveGen: page2.pendingMoveGen,
      },
      { actor: sysActor, orgId },
    );

    const afterFail = await withAdmin(async (c) => {
      return (
        await c.query<{
          writeback_cursor_at: Date | null;
          writeback_cursor_id: string | null;
          writeback_last_error: string | null;
        }>(
          `SELECT writeback_cursor_at, writeback_cursor_id, writeback_last_error
           FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
          [orgId, threadId],
        )
      ).rows[0]!;
    });
    expect(afterFail.writeback_cursor_at).toBeNull();
    expect(afterFail.writeback_cursor_id).toBeNull();
    expect(afterFail.writeback_last_error).toBe('MAILBOX_WRITEBACK_UNLOCATED_MOVE');

    // A newer move clears cursor and marker cleanly so stale page-1 state never leaks to the new generation.
    await api.execute('mail.thread.move', { threadId, targetFolderKind: 'trash' }, { actor: asUser(owner.id), orgId });
    const claim3 = await worker.execute<{
      items: Array<{
        writebackGen: number;
        claimedLeaseUntil?: string | null;
        pendingMoveGen: number | null;
        hasPriorUnlocatedMove?: boolean;
        targetFolderKind: string | null;
      }>;
    }>('mail.sync.writeback_claim', { mailboxId: box.id, limit: 1 }, { actor: sysActor, orgId });
    expect(claim3.items).toHaveLength(1);
    const page3 = claim3.items[0]!;
    expect(page3.targetFolderKind).toBe('trash');
    expect(page3.hasPriorUnlocatedMove).toBeUndefined();

    // Rewinding cursor via writeback_ack (nextMessageCursor: null) clears both cursor and page marker.
    await worker.execute(
      'mail.sync.writeback_ack',
      {
        mailboxId: box.id,
        threadId,
        expectedWritebackGen: page3.writebackGen,
        claimedLeaseUntil: page3.claimedLeaseUntil,
        appliedMoveGen: null,
        nextMessageCursor: { createdAt: msg1CreatedAt.toISOString(), id: msg1Id },
        unlocatedMoveGen: page3.pendingMoveGen,
      },
      { actor: sysActor, orgId },
    );
    const claim4 = await worker.execute<{
      items: Array<{
        writebackGen: number;
        claimedLeaseUntil?: string | null;
        hasPriorUnlocatedMove?: boolean;
      }>;
    }>('mail.sync.writeback_claim', { mailboxId: box.id, limit: 1 }, { actor: sysActor, orgId });
    expect(claim4.items[0]!.hasPriorUnlocatedMove).toBe(true);
    await worker.execute(
      'mail.sync.writeback_ack',
      {
        mailboxId: box.id,
        threadId,
        expectedWritebackGen: claim4.items[0]!.writebackGen,
        claimedLeaseUntil: claim4.items[0]!.claimedLeaseUntil,
        appliedMoveGen: null,
        nextMessageCursor: null,
      },
      { actor: sysActor, orgId },
    );
    const afterRewindAck = await withAdmin(async (c) => {
      return (
        await c.query<{
          writeback_cursor_at: Date | null;
          writeback_cursor_id: string | null;
          writeback_last_error: string | null;
        }>(
          `SELECT writeback_cursor_at, writeback_cursor_id, writeback_last_error
           FROM ludy_mail.thread WHERE org_id = $1 AND id = $2`,
          [orgId, threadId],
        )
      ).rows[0]!;
    });
    expect(afterRewindAck.writeback_cursor_at).toBeNull();
    expect(afterRewindAck.writeback_cursor_id).toBeNull();
    expect(afterRewindAck.writeback_last_error).toBeNull();
  });
});
