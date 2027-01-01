// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for pre-#13671 unused-CID inline raster attachment reclassification (#14231).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { MailInlineImageReclassifyResult, MailThreadDetailView } from '@ludy/kernel-contract';
import { LocalDiskStore, Runtime, mailKey, sha256Hex } from '@ludy/kernel-runtime';
import { mailCommands, mailQueries } from '@ludy/mod-mail';
import {
  reclassifyUnusedMailInlineImages,
  type MailInlineReclassifyState,
} from '../src/mail-inline-reclassify.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

suite('Ludy Mail unused-CID inline image reclassification on PostgreSQL (#14231)', () => {
  const dbName = `ludy_test_mail_reclassify_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let api: Runtime;
  let workerRt: Runtime;
  let blobDir = '';
  let store: LocalDiskStore;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = { type: 'system' as const, component: 'mail.inline_reclassify' };

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function putHtml(orgId: string, html: string): Promise<string> {
    const buf = Buffer.from(html, 'utf8');
    const key = mailKey(orgId, sha256Hex(buf));
    await store.put(key, buf);
    return key;
  }

  async function seedMailbox(orgId: string, memberUserId?: string): Promise<{ mailboxId: string; folderId: string }> {
    const mailboxId = randomUUID();
    const folderId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_mail.mailbox_account (
           org_id, id, scope, provider, email_address, display_name, status
         ) VALUES ($1, $2, 'shared', 'sandbox', $3, 'Shared', 'active')`,
        [orgId, mailboxId, `shared-${mailboxId.slice(0, 8)}@mail-reclassify.test`],
      );
      if (memberUserId) {
        await c.query(
          `INSERT INTO ludy_mail.mailbox_member (
             org_id, mailbox_id, user_id, role, added_by
           ) VALUES ($1, $2, $3, 'manager', $3)`,
          [orgId, mailboxId, memberUserId],
        );
      }
      await c.query(
        `INSERT INTO ludy_mail.folder (org_id, id, mailbox_id, kind, name, provider_folder_id, sort_order)
         VALUES ($1, $2, $3, 'inbox', 'Inbox', $4, 1)`,
        [orgId, folderId, mailboxId, `inbox-${folderId.slice(0, 8)}`],
      );
    });
    return { mailboxId, folderId };
  }

  async function seedMessageWithInline(opts: {
    orgId: string;
    mailboxId: string;
    folderId: string;
    sanitizedHtmlKey: string | null;
    status?: 'received' | 'sent' | 'draft' | 'queued';
    piiErased?: boolean;
    authorId?: string | null;
    attachments: Array<{
      filename: string;
      contentType: string;
      contentId: string;
      isInline: boolean;
      sizeBytes?: number;
    }>;
  }) {
    const threadId = randomUUID();
    const messageId = randomUUID();
    const attachmentIds: string[] = [];

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_mail.thread (
           org_id, id, mailbox_id, provider_thread_id, last_message_at, message_count,
           unread_count, has_attachments, subject, snippet
         ) VALUES ($1, $2, $3, $4, now(), 1, 0, false, 'Inline test', 'Snippet')`,
        [opts.orgId, threadId, opts.mailboxId, `th-${threadId.slice(0, 8)}`],
      );
      await c.query(
        `INSERT INTO ludy_mail.thread_folder (org_id, mailbox_id, folder_id, thread_id, last_message_at)
         VALUES ($1, $2, $3, $4, now())`,
        [opts.orgId, opts.mailboxId, opts.folderId, threadId],
      );
      await c.query(
        `INSERT INTO ludy_mail.message (
           org_id, id, mailbox_id, thread_id, folder_id, provider_message_id,
           direction, status, draft_visibility, draft_author_user_id,
           from_address, to_addresses, subject, body_text, sanitized_html_key,
           sent_at, pii_erased_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, 'author_only', $9,
           'sender@example.com', '["recipient@example.com"]'::jsonb, 'Subject', 'Body', $10,
           now(), $11
         )`,
        [
          opts.orgId,
          messageId,
          opts.mailboxId,
          threadId,
          opts.folderId,
          `msg-${messageId.slice(0, 8)}`,
          opts.status === 'draft' ? 'outbound' : 'inbound',
          opts.status ?? 'received',
          opts.authorId ?? null,
          opts.sanitizedHtmlKey,
          opts.piiErased ? new Date() : null,
        ],
      );

      for (const att of opts.attachments) {
        const id = randomUUID();
        attachmentIds.push(id);
        const sha = sha256Hex(Buffer.concat([PNG, Buffer.from(id)]));
        await c.query(
          `INSERT INTO ludy_mail.message_attachment (
             org_id, id, mailbox_id, message_id, filename, content_type, size_bytes, sha256,
             storage_key, is_inline, content_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            opts.orgId,
            id,
            opts.mailboxId,
            messageId,
            att.filename,
            att.contentType,
            att.sizeBytes ?? 128,
            sha,
            mailKey(opts.orgId, sha),
            att.isInline,
            att.contentId,
          ],
        );
      }
    });

    return { threadId, messageId, attachmentIds };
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
    appPool = createPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 'test-worker-pw'), max: 4 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);
    blobDir = await mkdtemp(join(tmpdir(), 'ludy-mail-reclassify-'));
    store = new LocalDiskStore(blobDir);

    const defs = {
      commands: [...kernelCommands, ...mailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...mailQueries],
    };
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(defs);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(defs);
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (blobDir) await rm(blobDir, { recursive: true, force: true }).catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('reclassifies only unused inline raster CIDs, skips drafts/erased/missing-blob/off-app orgs, enforces worker-only privileges, and is idempotent', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const owner = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: `owner-${randomUUID().slice(0, 8)}`,
      email: `owner-${randomUUID().slice(0, 8)}@mail-reclassify.test`,
      name: 'Owner',
    });
    const { orgId } = await createOrg(api, asUser(owner), 'Mail Reclassify Org');
    const { mailboxId, folderId } = await seedMailbox(orgId, owner);

    // Org with mail turned off must be ignored by inline_images_reclassify_due.
    const { orgId: offOrgId } = await createOrg(api, asUser(owner), 'Mail Off Org');
    const offBox = await seedMailbox(offOrgId, owner);
    await api.execute('kernel.org.set_app', { module: 'mail', enabled: false }, { actor: asMfa(owner), orgId: offOrgId });
    const offMsg = await seedMessageWithInline({
      orgId: offOrgId,
      mailboxId: offBox.mailboxId,
      folderId: offBox.folderId,
      sanitizedHtmlKey: await putHtml(offOrgId, '<p>plain html</p>'),
      attachments: [{ filename: 'off.png', contentType: 'image/png', contentId: 'off@test', isInline: true }],
    });

    // Mixed message: embedded CID logo, unused CID screenshot, duplicate of logo@test, and oversized (>5 MiB) referenced CID.
    const mixedHtmlKey = await putHtml(orgId, '<p>Hi</p><img src="cid:logo@test" alt="logo" /><img src="cid:huge@test" />');
    const mixedMsg = await seedMessageWithInline({
      orgId,
      mailboxId,
      folderId,
      sanitizedHtmlKey: mixedHtmlKey,
      attachments: [
        { filename: 'logo.png', contentType: 'image/png', contentId: 'logo@test', isInline: true },
        { filename: 'shot.png', contentType: 'image/PNG', contentId: 'shot@test', isInline: true },
        { filename: 'logo-dup.png', contentType: 'image/png', contentId: 'LOGO@TEST', isInline: true },
        { filename: 'huge.png', contentType: 'image/png', contentId: 'huge@test', isInline: true, sizeBytes: 6 * 1024 * 1024 },
      ],
    });

    // Used-only message: stays inline, thread.has_attachments remains false.
    const usedOnlyMsg = await seedMessageWithInline({
      orgId,
      mailboxId,
      folderId,
      sanitizedHtmlKey: await putHtml(orgId, '<p><img src="cid:only%40test" /></p>'),
      attachments: [{ filename: 'only.png', contentType: 'image/png', contentId: 'only@test', isInline: true }],
    });

    // Missing HTML blob: must NOT be blindly flipped.
    const missingKey = mailKey(orgId, sha256Hex(Buffer.from(`missing-${randomUUID()}`)));
    const missingMsg = await seedMessageWithInline({
      orgId,
      mailboxId,
      folderId,
      sanitizedHtmlKey: missingKey,
      attachments: [{ filename: 'missing.png', contentType: 'image/png', contentId: 'miss@test', isInline: true }],
    });

    // Plain-text-only received message (sanitized_html_key IS NULL): never renders cid:, so it flips to a file.
    const plainMsg = await seedMessageWithInline({
      orgId,
      mailboxId,
      folderId,
      sanitizedHtmlKey: null,
      attachments: [{ filename: 'plain.png', contentType: 'image/png', contentId: 'plain@test', isInline: true }],
    });

    // Draft, queued, and PDPL-erased messages: must be excluded from scan and untouched by command.
    const draftMsg = await seedMessageWithInline({
      orgId,
      mailboxId,
      folderId,
      sanitizedHtmlKey: null,
      status: 'draft',
      authorId: owner,
      attachments: [{ filename: 'draft.png', contentType: 'image/png', contentId: 'draft@test', isInline: true }],
    });
    const queuedMsg = await seedMessageWithInline({
      orgId,
      mailboxId,
      folderId,
      sanitizedHtmlKey: null,
      status: 'queued',
      authorId: owner,
      attachments: [{ filename: 'queued.png', contentType: 'image/png', contentId: 'queued@test', isInline: true }],
    });
    const erasedMsg = await seedMessageWithInline({
      orgId,
      mailboxId,
      folderId,
      sanitizedHtmlKey: null,
      piiErased: true,
      attachments: [{ filename: 'erased.png', contentType: 'image/png', contentId: 'erased@test', isInline: true }],
    });

    // Security: ludy_app cannot execute the worker-only scan function, and human users cannot execute the system command.
    await expect(appPool.query('SELECT * FROM ludy_mail.inline_images_reclassify_due(NULL, 50)')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(
      api.execute(
        'mail.attachment.reclassify_inline',
        {
          mailboxId,
          messageId: mixedMsg.messageId,
          expectedSanitizedHtmlKey: mixedHtmlKey,
          attachmentIds: [mixedMsg.attachmentIds[1]!],
        },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Run backfill sweep.
    const state: MailInlineReclassifyState = { afterMessageId: null, pausedUntil: 0, failures: new Map() };
    const pass1 = await reclassifyUnusedMailInlineImages({ runtime: workerRt, workerDb, store }, state);
    expect(pass1).toEqual({ reclassified: 4, messages: 2, skipped: 1 });
    expect(state.pausedUntil).toBeGreaterThan(Date.now());

    // Verify DB states.
    const attRows = await withAdmin(async (c) => {
      const res = await c.query<{ id: string; is_inline: boolean }>(
        `SELECT id, is_inline FROM ludy_mail.message_attachment WHERE id = ANY($1::uuid[])`,
        [[
          ...mixedMsg.attachmentIds,
          ...usedOnlyMsg.attachmentIds,
          ...missingMsg.attachmentIds,
          ...plainMsg.attachmentIds,
          ...draftMsg.attachmentIds,
          ...queuedMsg.attachmentIds,
          ...erasedMsg.attachmentIds,
          ...offMsg.attachmentIds,
        ]],
      );
      return new Map(res.rows.map((r) => [r.id, r.is_inline]));
    });
    expect(attRows.get(mixedMsg.attachmentIds[0]!)).toBe(true); // first logo kept inline
    expect(attRows.get(mixedMsg.attachmentIds[1]!)).toBe(false); // unused screenshot flipped to file
    expect(attRows.get(mixedMsg.attachmentIds[2]!)).toBe(false); // duplicate logo CID flipped to file
    expect(attRows.get(mixedMsg.attachmentIds[3]!)).toBe(false); // oversized (>5 MiB) referenced CID flipped to file
    expect(attRows.get(usedOnlyMsg.attachmentIds[0]!)).toBe(true);
    expect(attRows.get(missingMsg.attachmentIds[0]!)).toBe(true); // unreadable HTML never blindly flipped
    expect(attRows.get(plainMsg.attachmentIds[0]!)).toBe(false); // plain-text-only flipped to file
    expect(attRows.get(draftMsg.attachmentIds[0]!)).toBe(true);
    expect(attRows.get(queuedMsg.attachmentIds[0]!)).toBe(true);
    expect(attRows.get(erasedMsg.attachmentIds[0]!)).toBe(true);
    expect(attRows.get(offMsg.attachmentIds[0]!)).toBe(true);

    // Thread metadata recomputed.
    const mixedThread = await api.query<MailThreadDetailView>(
      'mail.thread.get',
      { threadId: mixedMsg.threadId },
      { actor: asUser(owner), orgId },
    );
    expect(mixedThread.thread.hasAttachments).toBe(true);
    const plainThread = await api.query<MailThreadDetailView>(
      'mail.thread.get',
      { threadId: plainMsg.threadId },
      { actor: asUser(owner), orgId },
    );
    expect(plainThread.thread.hasAttachments).toBe(true);
    const usedOnlyThread = await api.query<MailThreadDetailView>(
      'mail.thread.get',
      { threadId: usedOnlyMsg.threadId },
      { actor: asUser(owner), orgId },
    );
    expect(usedOnlyThread.thread.hasAttachments).toBe(false);

    // Draft, queued, and PDPL-erased messages stay untouched even if the command is invoked directly.
    for (const untouched of [draftMsg, queuedMsg, erasedMsg]) {
      const res = await workerRt.execute<MailInlineImageReclassifyResult>(
        'mail.attachment.reclassify_inline',
        {
          mailboxId,
          messageId: untouched.messageId,
          expectedSanitizedHtmlKey: null,
          attachmentIds: untouched.attachmentIds,
        },
        { actor: asSystem, orgId },
      );
      expect(res).toEqual({ updatedCount: 0, threadId: null });
    }

    // Stale expectedSanitizedHtmlKey does not flip even a still-inline row.
    const staleRes = await workerRt.execute<MailInlineImageReclassifyResult>(
      'mail.attachment.reclassify_inline',
      {
        mailboxId,
        messageId: mixedMsg.messageId,
        expectedSanitizedHtmlKey: null,
        attachmentIds: [mixedMsg.attachmentIds[0]!],
      },
      { actor: asSystem, orgId },
    );
    expect(staleRes).toEqual({ updatedCount: 0, threadId: mixedMsg.threadId });

    // Concurrent mark_read + reclassify_inline must share lock order (mailbox -> thread -> message) without deadlock.
    await Promise.all([
      api.execute('mail.thread.mark_read', { threadId: mixedMsg.threadId, read: true }, { actor: asUser(owner), orgId }),
      workerRt.execute<MailInlineImageReclassifyResult>(
        'mail.attachment.reclassify_inline',
        {
          mailboxId,
          messageId: mixedMsg.messageId,
          expectedSanitizedHtmlKey: mixedHtmlKey,
          attachmentIds: [mixedMsg.attachmentIds[1]!],
        },
        { actor: asSystem, orgId },
      ),
    ]);

    // Idempotent direct re-run and second sweep pass.
    const rerun = await workerRt.execute<MailInlineImageReclassifyResult>(
      'mail.attachment.reclassify_inline',
      {
        mailboxId,
        messageId: mixedMsg.messageId,
        expectedSanitizedHtmlKey: mixedHtmlKey,
        attachmentIds: [mixedMsg.attachmentIds[1]!],
      },
      { actor: asSystem, orgId },
    );
    expect(rerun).toEqual({ updatedCount: 0, threadId: mixedMsg.threadId });
    state.pausedUntil = 0;
    const pass2 = await reclassifyUnusedMailInlineImages({ runtime: workerRt, workerDb, store }, state);
    expect(pass2).toEqual({ reclassified: 0, messages: 0, skipped: 1 });
  });
});
