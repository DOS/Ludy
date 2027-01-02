// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 2b (#13487, Refs #13355, ADR-0071):
// On-demand sync trigger (mail.mailbox.sync_now), IMAP state reader, and system sync batch writer (mail.sync.apply).
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  zMailMailboxSyncNowInput,
  zMailSyncApplyInput,
  zMailSyncImapStateInput,
  zMailSyncImapStateView,
  zMailSyncOutlookStateInput,
  zMailSyncOutlookStateView,
  zMailSyncWritebackAckInput,
  zMailSyncWritebackAckResult,
  zMailSyncWritebackFailInput,
  zMailSyncWritebackFailResult,
  zMailSyncWritebackPendingInput,
  zMailSyncWritebackPendingView,
  type MailFolderKind,
  type MailSyncImapStateView,
  type MailSyncOutlookStateView,
  type MailSyncWritebackAckResult,
  type MailSyncWritebackFailResult,
  type MailSyncWritebackPendingView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { isValidRfc5322Email } from './drafts-send.ts';
import {
  NOT_DETACHED_TOMBSTONE,
  NOT_DETACHED_TOMBSTONE_M,
  recomputeThreadMetadata,
  refreshFolderUnreadCounts,
  requireMailboxAccess,
  requireSystemMailActor,
} from './threads.ts';

const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

export const MAIL_MAILBOX_SYNC_REQUESTED_EVENT = 'mail.mailbox.sync_requested';
export const MAIL_THREAD_TRIAGE_REQUESTED_EVENT = 'mail.thread.triage_requested';
const MAX_TRIAGE_EMITS_PER_SYNC = 50;
// Mail filed long ago in the user's own folders is history: triaging it on first sync would only spend AI budget.
const CUSTOM_FOLDER_TRIAGE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export function normalizeImapProviderMessageId(
  providerFolderId: string,
  uidvalidity: string | null | undefined,
  uid: string,
): string {
  const raw = `imap:${providerFolderId}:${uidvalidity ?? '0'}:${uid}`.toWellFormed();
  if (raw.length <= 256) return raw;
  const digest = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 32);
  let cut = raw.slice(0, 223);
  while (cut.length > 0 && cut.charCodeAt(cut.length - 1) >= 0xd800 && cut.charCodeAt(cut.length - 1) <= 0xdbff) {
    cut = cut.slice(0, -1);
  }
  return `${cut}:${digest}`;
}

function imapMovedThreadKey(rfcMessageId: string, fromAddress: string): string {
  const digest = createHash('sha256')
    .update(`${rfcMessageId}\0${fromAddress.trim().toLowerCase()}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `imap-moved:${digest}`;
}

function isSpamOrTrashKind(kind: string | undefined): boolean {
  return kind === 'spam' || kind === 'trash';
}

export function resolveRemovedFolderIds(
  removedProviderFolderIds: readonly string[],
  folderIdByProvider: ReadonlyMap<string, string>,
): Set<string> {
  const removedIds = new Set<string>();
  for (const pfid of removedProviderFolderIds) {
    const fid = folderIdByProvider.get(pfid);
    if (fid !== undefined) removedIds.add(fid);
  }
  return removedIds;
}

function assertOrgMailKey(orgId: string, key: string, expectedSha256?: string): void {
  const prefix = `mail/${orgId.toLowerCase()}/`;
  const lower = key.toLowerCase();
  if (!lower.startsWith(prefix)) {
    throw new DomainError('MAIL_STORAGE_KEY_FORBIDDEN', 403, 'Khóa lưu trữ mail không thuộc tổ chức hiện tại');
  }
  const digest = lower.slice(prefix.length);
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new DomainError('MAIL_STORAGE_KEY_INVALID', 422, 'Khóa lưu trữ mail không hợp lệ');
  }
  if (expectedSha256 && digest !== expectedSha256.toLowerCase()) {
    throw new DomainError('MAIL_STORAGE_KEY_MISMATCH', 422, 'Khóa lưu trữ không khớp mã băm tệp');
  }
}

export const mailMailboxSyncNow = defineCommand({
  name: 'mail.mailbox.sync_now',
  input: zMailMailboxSyncNowInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MEMBERS,
  handler: async (ctx, input): Promise<{ mailboxId: string; queued: boolean }> => {
    const { mailbox } = await requireMailboxAccess(ctx, input.mailboxId, 'write');
    if (mailbox.status !== 'active') {
      throw new DomainError('MAILBOX_INACTIVE', 409, 'Hộp thư hiện không ở trạng thái hoạt động để đồng bộ');
    }
    await ctx.emit(MAIL_MAILBOX_SYNC_REQUESTED_EVENT, {
      mailboxId: mailbox.id,
    });
    ctx.audit({ mailboxId: mailbox.id, queued: true });
    return { mailboxId: mailbox.id, queued: true };
  },
});

export const mailSyncImapState = defineQuery({
  name: 'mail.sync.imap_state',
  input: zMailSyncImapStateInput,
  access: 'system',
  handler: async (ctx, input): Promise<MailSyncImapStateView> => {
    requireSystemMailActor(ctx);

    const folders = await ctx.trx
      .selectFrom('ludy_mail.folder')
      .select(['id', 'provider_folder_id', 'kind', 'name', 'sort_order', 'imap_uidvalidity', 'imap_uidnext', 'imap_highestmodseq'])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', input.mailboxId)
      .orderBy('sort_order', 'asc')
      .execute();

    const uidRows = await ctx.trx
      .selectFrom('ludy_mail.message')
      .select(['folder_id', 'provider_uid'])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', input.mailboxId)
      .where('provider_uid', 'is not', null)
      .execute();

    const uidsByFolder = new Map<string, Set<number>>();
    const liveUidKeys = new Set<string>();
    for (const row of uidRows) {
      if (row.provider_uid == null) continue;
      let set = uidsByFolder.get(row.folder_id);
      if (!set) {
        set = new Set<number>();
        uidsByFolder.set(row.folder_id, set);
      }
      set.add(Number(row.provider_uid));
      liveUidKeys.add(`${row.folder_id}:${row.provider_uid}`);
    }

    // Include stored duplicate UID aliases whose kept message row still exists so syncFolder
    // never re-downloads duplicates across syncs (#13943).
    const dupRows = await ctx.trx
      .selectFrom('ludy_mail.imap_duplicate_uid')
      .select(['folder_id', 'duplicate_uid', 'kept_folder_id', 'kept_uid'])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', input.mailboxId)
      .execute();
    for (const dup of dupRows) {
      if (!liveUidKeys.has(`${dup.kept_folder_id}:${dup.kept_uid}`)) continue;
      let set = uidsByFolder.get(dup.folder_id);
      if (!set) {
        set = new Set<number>();
        uidsByFolder.set(dup.folder_id, set);
      }
      set.add(Number(dup.duplicate_uid));
    }

    return zMailSyncImapStateView.parse({
      folders: folders.map((f) => ({
        folderId: f.id,
        providerFolderId: f.provider_folder_id,
        kind: f.kind,
        name: f.name,
        sortOrder: f.sort_order,
        imapUidvalidity: f.imap_uidvalidity != null ? Number(f.imap_uidvalidity) : null,
        imapUidnext: f.imap_uidnext != null ? Number(f.imap_uidnext) : null,
        imapHighestmodseq: f.imap_highestmodseq != null ? String(f.imap_highestmodseq) : null,
        knownUids: [...(uidsByFolder.get(f.id) ?? [])],
      })),
    });
  },
});

export const mailSyncOutlookState = defineQuery({
  name: 'mail.sync.outlook_state',
  input: zMailSyncOutlookStateInput,
  access: 'system',
  handler: async (ctx, input): Promise<MailSyncOutlookStateView> => {
    requireSystemMailActor(ctx);

    const mailbox = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['sync_cursor', 'last_synced_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .executeTakeFirst();

    const folders = await ctx.trx
      .selectFrom('ludy_mail.folder')
      .select(['provider_folder_id', 'delta_link'])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', input.mailboxId)
      .where('delta_link', 'is not', null)
      .execute();

    return zMailSyncOutlookStateView.parse({
      syncCursor: mailbox?.sync_cursor ?? null,
      lastSyncedAt: mailbox?.last_synced_at ? mailbox.last_synced_at.toISOString() : null,
      folders: folders
        .filter((f): f is { provider_folder_id: string; delta_link: string } => typeof f.delta_link === 'string')
        .map((f) => ({
          providerFolderId: f.provider_folder_id,
          deltaLink: f.delta_link,
        })),
    });
  },
});

export const mailSyncApply = defineCommand({
  name: 'mail.sync.apply',
  input: zMailSyncApplyInput,
  // Emits mail.thread.triage_requested -> QUEUES.mailAiTriage (['provider:ai']) for newly synced non-spam inbound threads.
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  handler: async (ctx, input): Promise<{ mailboxId: string; upserted: number; deleted: number; flagUpdated: number }> => {
    requireSystemMailActor(ctx);

    const mailbox = await ctx.trx
      .selectFrom('ludy_mail.mailbox_account')
      .select(['id', 'status', 'auto_ai_triage_enabled', 'sync_cursor', 'last_synced_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailboxId)
      .forNoKeyUpdate()
      .executeTakeFirst();

    if (!mailbox || mailbox.status === 'disconnected' || mailbox.status === 'disconnecting') {
      return { mailboxId: input.mailboxId, upserted: 0, deleted: 0, flagUpdated: 0 };
    }

    if (input.refreshedCredential) {
      const tokenExpiresAt = input.refreshedCredential.tokenExpiresAt
        ? new Date(input.refreshedCredential.tokenExpiresAt)
        : null;
      await sql`
        SELECT ludy_mail.mailbox_credential_put(
          ${mailbox.id}::uuid,
          ${input.refreshedCredential.keyId}::text,
          pg_catalog.decode(${input.refreshedCredential.envelope}, 'base64'),
          ${tokenExpiresAt}::timestamptz
        )`.execute(ctx.trx);
    }

    const cursorMismatch =
      input.expectedSyncCursor !== undefined && (mailbox.sync_cursor ?? null) !== input.expectedSyncCursor;
    const currentLastSyncedMs = mailbox.last_synced_at ? mailbox.last_synced_at.getTime() : null;
    const expectedLastSyncedMs = input.expectedLastSyncedAt ? Date.parse(input.expectedLastSyncedAt) : null;
    const lastSyncedMismatch =
      input.expectedLastSyncedAt !== undefined && currentLastSyncedMs !== expectedLastSyncedMs;
    if (cursorMismatch || lastSyncedMismatch) {
      ctx.audit({
        mailboxId: mailbox.id,
        skippedReason: 'sync_state_conflict',
      });
      return { mailboxId: input.mailboxId, upserted: 0, deleted: 0, flagUpdated: 0 };
    }

    const folderIdByProvider = new Map<string, string>();
    const folderProviderById = new Map<string, string>();
    const folderKindById = new Map<string, string>();
    const folderUidvalidityById = new Map<string, string | null>();
    const existingFolders = await ctx.trx
      .selectFrom('ludy_mail.folder')
      .select([
        'id',
        'provider_folder_id',
        'kind',
        'name',
        'sort_order',
        'imap_uidvalidity',
        'imap_uidnext',
        'imap_highestmodseq',
        'delta_link',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailbox.id)
      .execute();
    const existingFolderByProvider = new Map<string, (typeof existingFolders)[number]>();
    for (const f of existingFolders) {
      folderIdByProvider.set(f.provider_folder_id, f.id);
      folderProviderById.set(f.id, f.provider_folder_id);
      folderKindById.set(f.id, f.kind);
      folderUidvalidityById.set(f.id, f.imap_uidvalidity != null ? String(f.imap_uidvalidity) : null);
      existingFolderByProvider.set(f.provider_folder_id, f);
    }
    let folderStructureChanged = false;

    const affectedThreads = new Set<string>();
    const newlySyncedInboundThreads = new Set<string>();
    const candidatePruneFolders = new Map<string, { threadId: string; folderId: string }>();
    const markPruneCandidate = (threadId: string, folderId: string) => {
      candidatePruneFolders.set(`${threadId}:${folderId}`, { threadId, folderId });
    };
    const detachErasedMessages = async (ids: readonly string[], fallbackFolderId?: string | null): Promise<void> => {
      if (ids.length === 0) return;
      // Production PDPL erasure only redacts matched fields and keeps message_attachment rows; once the
      // email is deleted at the provider, wipe residual PII and attachment metadata/storage_keys so the
      // hidden tombstone retains only the non-PII matching fields needed to block re-import.
      await ctx.trx
        .deleteFrom('ludy_mail.message_attachment')
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('message_id', 'in', [...ids])
        .execute();
      await ctx.trx
        .updateTable('ludy_mail.message')
        .set({
          ...(fallbackFolderId ? { folder_id: fallbackFolderId } : {}),
          provider_uid: null,
          provider_message_id: null,
          from_address: 'redacted@erased.invalid',
          from_name: null,
          to_addresses: JSON.stringify([]),
          cc_addresses: JSON.stringify([]),
          bcc_addresses: JSON.stringify([]),
          reply_to_addresses: JSON.stringify([]),
          subject: '',
          body_text: '',
          sanitized_html_key: null,
          has_remote_images: false,
          in_reply_to: null,
          references_ids: [],
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('id', 'in', [...ids])
        .execute();
    };
    const deletedUidByFolder = new Map<string, Set<string>>();
    for (const delUid of [...input.deletedProviderUids, ...input.pendingDeletedProviderUids]) {
      let set = deletedUidByFolder.get(delUid.providerFolderId);
      if (!set) {
        set = new Set<string>();
        deletedUidByFolder.set(delUid.providerFolderId, set);
      }
      set.add(String(delUid.uid));
    }
    const deletedProviderIdSet = new Set<string>([
      ...input.deletedProviderMessageIds,
      ...input.pendingDeletedProviderMessageIds,
    ]);

    const rekeyMovedImapLinkedThread = async (row: {
      thread_id: string;
      provider_message_id: string | null;
      rfc_message_id: string | null;
      from_address: string | null;
    }): Promise<void> => {
      if (!row.rfc_message_id || !row.from_address) return;
      const movedKey = imapMovedThreadKey(row.rfc_message_id, row.from_address);
      const isRootMessage = row.provider_message_id != null;
      await sql`
        UPDATE ludy_mail.thread t
        SET provider_thread_id = ${movedKey},
            updated_at = ${ctx.now}
        WHERE t.org_id = ${ctx.orgId}::uuid
          AND t.mailbox_id = ${mailbox.id}::uuid
          AND t.id = ${row.thread_id}::uuid
          AND pg_catalog.left(t.provider_thread_id, 5) = 'imap:'
          AND (
            (${isRootMessage} AND t.provider_thread_id = ${row.provider_message_id})
            OR (
              NOT EXISTS (
                SELECT 1 FROM ludy_mail.message m
                WHERE m.org_id = t.org_id AND m.mailbox_id = t.mailbox_id AND m.thread_id = t.id
                  AND ${NOT_DETACHED_TOMBSTONE_M}
              )
              AND EXISTS (
                SELECT 1 FROM ludy_mail.thread_link tl
                WHERE tl.org_id = t.org_id AND tl.mailbox_id = t.mailbox_id AND tl.thread_id = t.id
              )
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM ludy_mail.thread t2
            WHERE t2.org_id = t.org_id AND t2.mailbox_id = t.mailbox_id AND t2.provider_thread_id = ${movedKey}
          )`.execute(ctx.trx);
    };

    type RemovedImapRow = {
      thread_id: string;
      provider_message_id: string | null;
      rfc_message_id: string | null;
      from_address: string | null;
      sent_at: Date | null;
      provider_uid: string | null;
    };
    const removedImapRowsByThread = new Map<string, RemovedImapRow[]>();
    const recordRemovedImapRow = (row: RemovedImapRow): void => {
      if (!row.rfc_message_id || !row.from_address) return;
      let list = removedImapRowsByThread.get(row.thread_id);
      if (!list) {
        list = [];
        removedImapRowsByThread.set(row.thread_id, list);
      }
      list.push(row);
    };
    const flushRemovedImapThreadKeys = async (): Promise<void> => {
      for (const rows of removedImapRowsByThread.values()) {
        rows.sort((a, b) => {
          const aTime = a.sent_at ? a.sent_at.getTime() : Number.POSITIVE_INFINITY;
          const bTime = b.sent_at ? b.sent_at.getTime() : Number.POSITIVE_INFINITY;
          if (aTime !== bTime) return aTime - bTime;
          const aUid = a.provider_uid ? BigInt(a.provider_uid) : BigInt(Number.MAX_SAFE_INTEGER);
          const bUid = b.provider_uid ? BigInt(b.provider_uid) : BigInt(Number.MAX_SAFE_INTEGER);
          if (aUid < bUid) return -1;
          if (aUid > bUid) return 1;
          return 0;
        });
        await rekeyMovedImapLinkedThread(rows[0]!);
      }
      removedImapRowsByThread.clear();
    };

    const isThreadOnlyInSpamOrTrash = async (threadId: string): Promise<boolean> => {
      const res = await sql<{ in_trash_only: boolean }>`
        SELECT (
          EXISTS (
            SELECT 1
            FROM ludy_mail.thread_folder tf
            JOIN ludy_mail.folder f
              ON f.org_id = tf.org_id AND f.mailbox_id = tf.mailbox_id AND f.id = tf.folder_id
            WHERE tf.org_id = ${ctx.orgId}::uuid
              AND tf.mailbox_id = ${mailbox.id}::uuid
              AND tf.thread_id = ${threadId}::uuid
              AND f.kind IN ('spam', 'trash')
          )
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_mail.thread_folder tf
            JOIN ludy_mail.folder f
              ON f.org_id = tf.org_id AND f.mailbox_id = tf.mailbox_id AND f.id = tf.folder_id
            WHERE tf.org_id = ${ctx.orgId}::uuid
              AND tf.mailbox_id = ${mailbox.id}::uuid
              AND tf.thread_id = ${threadId}::uuid
              AND f.kind NOT IN ('spam', 'trash', 'sent', 'drafts')
          )
        ) AS in_trash_only`.execute(ctx.trx);
      return res.rows[0]?.in_trash_only === true;
    };

    const restoreOrphanedThreadPlacements = async (threadIds: readonly string[]): Promise<void> => {
      if (threadIds.length === 0) return;
      // Restore placements for live threads moved into a deleted/renamed folder (or whose last alias was removed)
      // while message.folder_id still points to a surviving folder. Ignore sent/drafts placements because
      // mail.thread.move keeps them when moving an INBOX thread into a custom folder (#13850).
      await sql`
        INSERT INTO ludy_mail.thread_folder (org_id, mailbox_id, folder_id, thread_id, last_message_at)
        SELECT m.org_id, m.mailbox_id, m.folder_id, m.thread_id, MAX(COALESCE(m.sent_at, m.created_at))
        FROM ludy_mail.message m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.mailbox_id = ${mailbox.id}::uuid
          AND m.thread_id = ANY(${[...threadIds]}::uuid[])
          AND ${NOT_DETACHED_TOMBSTONE_M}
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_mail.thread_folder tf
            JOIN ludy_mail.folder f
              ON f.org_id = tf.org_id
             AND f.mailbox_id = tf.mailbox_id
             AND f.id = tf.folder_id
            WHERE tf.org_id = m.org_id
              AND tf.mailbox_id = m.mailbox_id
              AND tf.thread_id = m.thread_id
              AND f.kind NOT IN ('sent', 'drafts')
          )
        GROUP BY m.org_id, m.mailbox_id, m.folder_id, m.thread_id
        ON CONFLICT (org_id, mailbox_id, folder_id, thread_id) DO NOTHING`.execute(ctx.trx);
    };

    const promoteKeptUidToAlias = async (args: {
      keptFolderId: string;
      keptUidStr: string;
      crossFolderOnly?: boolean;
      excludeFolderIds?: ReadonlySet<string>;
    }): Promise<boolean> => {
      const { keptFolderId, keptUidStr, crossFolderOnly = false, excludeFolderIds } = args;
      const rawAliases = await ctx.trx
        .selectFrom('ludy_mail.imap_duplicate_uid')
        .select(['id', 'folder_id', 'duplicate_uid'])
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('kept_folder_id', '=', keptFolderId)
        .where('kept_uid', '=', keptUidStr)
        .execute();

      const survivingAliases = rawAliases
        .filter((alias) => {
          if (crossFolderOnly && alias.folder_id === keptFolderId) return false;
          if (excludeFolderIds?.has(alias.folder_id)) return false;
          const aliasPfid = folderProviderById.get(alias.folder_id);
          if (!aliasPfid) return false;
          return !deletedUidByFolder.get(aliasPfid)?.has(alias.duplicate_uid);
        })
        .sort((a, b) => {
          // Prefer same-folder copies first, then lowest UID, then folder id for deterministic promotion (#13943).
          const aSame = a.folder_id === keptFolderId ? 0 : 1;
          const bSame = b.folder_id === keptFolderId ? 0 : 1;
          if (aSame !== bSame) return aSame - bSame;
          const aUid = BigInt(a.duplicate_uid);
          const bUid = BigInt(b.duplicate_uid);
          if (aUid < bUid) return -1;
          if (aUid > bUid) return 1;
          return a.folder_id.localeCompare(b.folder_id);
        });

      if (survivingAliases.length === 0) return false;

      // Lock parent thread once before updating the message row so lock order matches
      // mail.thread.mark_read and writeback_ack (thread -> message).
      const keptThreadRow = await ctx.trx
        .selectFrom('ludy_mail.message')
        .select('thread_id')
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('folder_id', '=', keptFolderId)
        .where('provider_uid', '=', keptUidStr)
        .where('status', '<>', 'draft')
        .executeTakeFirst();
      if (!keptThreadRow) return false;
      await ctx.trx
        .selectFrom('ludy_mail.thread')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('id', '=', keptThreadRow.thread_id)
        .forNoKeyUpdate()
        .executeTakeFirst();

      let promotedAlias: { id: string; folder_id: string; duplicate_uid: string } | null = null;
      for (const alias of survivingAliases) {
        const aliasPfid = folderProviderById.get(alias.folder_id);
        if (!aliasPfid) continue;
        const nextProviderMsgId = normalizeImapProviderMessageId(
          aliasPfid,
          folderUidvalidityById.get(alias.folder_id),
          alias.duplicate_uid,
        );
        const conflict = await ctx.trx
          .selectFrom('ludy_mail.message')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where((eb) =>
            eb.or([
              eb('provider_message_id', '=', nextProviderMsgId),
              eb.and([
                eb('folder_id', '=', alias.folder_id),
                eb('provider_uid', '=', alias.duplicate_uid),
              ]),
            ]),
          )
          .executeTakeFirst();
        if (conflict) continue;

        const promoted = await ctx.trx
          .updateTable('ludy_mail.message')
          .set({
            folder_id: alias.folder_id,
            provider_uid: alias.duplicate_uid,
            provider_message_id: nextProviderMsgId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('folder_id', '=', keptFolderId)
          .where('provider_uid', '=', keptUidStr)
          .where('status', '<>', 'draft')
          .returning(['thread_id', 'sent_at'])
          .executeTakeFirst();

        if (!promoted) break;
        promotedAlias = alias;
        if (alias.folder_id !== keptFolderId) {
          if (!(await isThreadOnlyInSpamOrTrash(promoted.thread_id))) {
            await ctx.trx
              .insertInto('ludy_mail.thread_folder')
              .values({
                org_id: ctx.orgId,
                mailbox_id: mailbox.id,
                folder_id: alias.folder_id,
                thread_id: promoted.thread_id,
                last_message_at: promoted.sent_at ?? ctx.now,
              })
              .onConflict((oc) =>
                oc.columns(['org_id', 'mailbox_id', 'folder_id', 'thread_id']).doUpdateSet({
                  last_message_at: sql`GREATEST(ludy_mail.thread_folder.last_message_at, EXCLUDED.last_message_at)`,
                }),
              )
              .execute();
          }
          markPruneCandidate(promoted.thread_id, keptFolderId);
          affectedThreads.add(promoted.thread_id);
        }
        break;
      }

      if (!promotedAlias) return false;

      await ctx.trx
        .deleteFrom('ludy_mail.imap_duplicate_uid')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', promotedAlias.id)
        .execute();
      await ctx.trx
        .updateTable('ludy_mail.imap_duplicate_uid')
        .set({
          kept_folder_id: promotedAlias.folder_id,
          kept_uid: promotedAlias.duplicate_uid,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('kept_folder_id', '=', keptFolderId)
        .where('kept_uid', '=', keptUidStr)
        .execute();
      return true;
    };

    for (const folder of input.folders) {
      const normalizedProviderId = folder.providerFolderId.slice(0, 256);
      const normalizedName = folder.name.slice(0, 200);
      const nextUidvalidity =
        folder.imapUidvalidity !== undefined
          ? folder.imapUidvalidity != null
            ? String(folder.imapUidvalidity)
            : null
          : undefined;
      const nextUidnext =
        folder.imapUidnext !== undefined
          ? folder.imapUidnext != null
            ? String(folder.imapUidnext)
            : null
          : undefined;
      const nextHighestmodseq = folder.imapHighestmodseq;
      const nextDeltaLink = folder.deltaLink;
      const existing = existingFolderByProvider.get(normalizedProviderId);
      const existingUidvalidity =
        existing?.imap_uidvalidity != null ? String(existing.imap_uidvalidity) : null;
      const existingUidnext =
        existing?.imap_uidnext != null ? String(existing.imap_uidnext) : null;
      const metadataChanged =
        !existing ||
        existing.kind !== folder.kind ||
        existing.name !== normalizedName ||
        existing.sort_order !== folder.sortOrder ||
        folder.uidvalidityReset === true;
      const watermarkChanged =
        !existing ||
        (nextUidvalidity !== undefined && existingUidvalidity !== nextUidvalidity) ||
        (nextUidnext !== undefined && existingUidnext !== nextUidnext) ||
        (nextHighestmodseq !== undefined && existing.imap_highestmodseq !== nextHighestmodseq) ||
        (nextDeltaLink !== undefined && existing.delta_link !== nextDeltaLink);

      if (metadataChanged) {
        folderStructureChanged = true;
      }
      if (existing && !metadataChanged && !watermarkChanged) {
        folderIdByProvider.set(folder.providerFolderId, existing.id);
        continue;
      }

      const upsertedFolder = await ctx.trx
        .insertInto('ludy_mail.folder')
        .values({
          org_id: ctx.orgId,
          mailbox_id: mailbox.id,
          kind: folder.kind,
          name: normalizedName,
          provider_folder_id: normalizedProviderId,
          imap_uidvalidity: nextUidvalidity ?? null,
          imap_uidnext: nextUidnext ?? null,
          imap_highestmodseq: nextHighestmodseq ?? null,
          delta_link: nextDeltaLink ?? null,
          sort_order: folder.sortOrder,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) =>
          oc.columns(['org_id', 'mailbox_id', 'provider_folder_id']).doUpdateSet({
            kind: folder.kind,
            name: normalizedName,
            sort_order: folder.sortOrder,
            ...(nextUidvalidity !== undefined ? { imap_uidvalidity: nextUidvalidity } : {}),
            ...(nextUidnext !== undefined ? { imap_uidnext: nextUidnext } : {}),
            ...(nextHighestmodseq !== undefined ? { imap_highestmodseq: nextHighestmodseq } : {}),
            ...(nextDeltaLink !== undefined ? { delta_link: nextDeltaLink } : {}),
            updated_at: ctx.now,
          }),
        )
        .returning('id')
        .executeTakeFirstOrThrow();

      folderIdByProvider.set(folder.providerFolderId, upsertedFolder.id);
      folderProviderById.set(upsertedFolder.id, folder.providerFolderId);
      folderKindById.set(upsertedFolder.id, folder.kind);
      if (nextUidvalidity !== undefined) {
        folderUidvalidityById.set(upsertedFolder.id, nextUidvalidity);
      }
      existingFolderByProvider.set(normalizedProviderId, {
        id: upsertedFolder.id,
        provider_folder_id: normalizedProviderId,
        kind: folder.kind,
        name: normalizedName,
        sort_order: folder.sortOrder,
        imap_uidvalidity: nextUidvalidity !== undefined ? nextUidvalidity : (existing?.imap_uidvalidity ?? null),
        imap_uidnext: nextUidnext !== undefined ? nextUidnext : (existing?.imap_uidnext ?? null),
        imap_highestmodseq: nextHighestmodseq !== undefined ? nextHighestmodseq : (existing?.imap_highestmodseq ?? null),
        delta_link: nextDeltaLink !== undefined ? nextDeltaLink : (existing?.delta_link ?? null),
      });

      // On IMAP UIDVALIDITY reset, first promote kept messages that still have a surviving alias in another
      // folder so PDPL erasure flags, stored HTML, and links survive; then drop remaining old-epoch aliases and UIDs.
      if (folder.uidvalidityReset) {
        const crossFolderKept = await ctx.trx
          .selectFrom('ludy_mail.imap_duplicate_uid')
          .select('kept_uid')
          .distinct()
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('kept_folder_id', '=', upsertedFolder.id)
          .where('folder_id', '<>', upsertedFolder.id)
          .execute();
        for (const kept of crossFolderKept) {
          await promoteKeptUidToAlias({
            keptFolderId: upsertedFolder.id,
            keptUidStr: kept.kept_uid,
            crossFolderOnly: true,
          });
        }
        await ctx.trx
          .deleteFrom('ludy_mail.imap_duplicate_uid')
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where((eb) =>
            eb.or([
              eb('folder_id', '=', upsertedFolder.id),
              eb('kept_folder_id', '=', upsertedFolder.id),
            ]),
          )
          .execute();
        const erasedToDetach = await ctx.trx
          .selectFrom('ludy_mail.message')
          .select([
            'id',
            'thread_id',
            'folder_id',
            'provider_message_id',
            'rfc_message_id',
            'from_address',
            'sent_at',
            'provider_uid',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('folder_id', '=', upsertedFolder.id)
          .where('provider_uid', 'is not', null)
          .where('pii_erased_at', 'is not', null)
          .execute();
        if (erasedToDetach.length > 0) {
          await detachErasedMessages(erasedToDetach.map((r) => r.id));
          for (const row of erasedToDetach) {
            affectedThreads.add(row.thread_id);
            markPruneCandidate(row.thread_id, row.folder_id);
            recordRemovedImapRow(row);
          }
        }
        const dropped = await ctx.trx
          .deleteFrom('ludy_mail.message')
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('folder_id', '=', upsertedFolder.id)
          .where('provider_uid', 'is not', null)
          .where('pii_erased_at', 'is', null)
          .returning(['thread_id', 'folder_id', 'provider_message_id', 'rfc_message_id', 'from_address', 'sent_at', 'provider_uid'])
          .execute();
        for (const row of dropped) {
          affectedThreads.add(row.thread_id);
          markPruneCandidate(row.thread_id, row.folder_id);
          recordRemovedImapRow(row);
        }
      }
    }
    // Flush UIDVALIDITY-reset rekeys before processing the message loop so re-downloaded messages in the same
    // apply batch immediately re-attach to their preserved linked threads (#13850).
    await flushRemovedImapThreadKeys();

    if (input.clearedDeltaFolderIds.length > 0) {
      await ctx.trx
        .updateTable('ludy_mail.folder')
        .set({ delta_link: null, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('provider_folder_id', 'in', input.clearedDeltaFolderIds)
        .execute();
    }

    const resolveOrCreateFolderId = async (providerFolderId: string): Promise<string> => {
      const existing = folderIdByProvider.get(providerFolderId);
      if (existing) return existing;
      const inserted = await ctx.trx
        .insertInto('ludy_mail.folder')
        .values({
          org_id: ctx.orgId,
          mailbox_id: mailbox.id,
          kind: providerFolderId.toUpperCase() === 'INBOX' ? 'inbox' : 'custom',
          name: providerFolderId.slice(0, 200),
          provider_folder_id: providerFolderId.slice(0, 256),
          sort_order: 100,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.columns(['org_id', 'mailbox_id', 'provider_folder_id']).doUpdateSet({ updated_at: ctx.now }))
        .returning('id')
        .executeTakeFirstOrThrow();
      folderIdByProvider.set(providerFolderId, inserted.id);
      folderProviderById.set(inserted.id, providerFolderId);
      folderKindById.set(inserted.id, providerFolderId.toUpperCase() === 'INBOX' ? 'inbox' : 'custom');
      if (!folderUidvalidityById.has(inserted.id)) folderUidvalidityById.set(inserted.id, null);
      return inserted.id;
    };

    // Threads where a message moved into Spam/Trash or was deleted; if every remaining message is in
    // Spam/Trash, stale custom label placements are pruned so labelled spam/deleted mail stays out of All mail (#13995).
    const pruneCustomIfAllGoneThreads = new Set<string>();
    const threadsToMarkImportant = new Set<string>();
    const threadsToResetImportantClear = new Set<string>();
    const threadPendingCache = new Map<
      string,
      { move: boolean; moveAt: Date | null; read: boolean; readAt: Date | null; flag: boolean }
    >();
    const getThreadPending = async (
      threadId: string,
    ): Promise<{ move: boolean; moveAt: Date | null; read: boolean; readAt: Date | null; flag: boolean }> => {
      const cached = threadPendingCache.get(threadId);
      if (cached) return cached;
      const row = await ctx.trx
        .selectFrom('ludy_mail.thread')
        .select(['pending_move_folder_id', 'pending_move_at', 'pending_read', 'pending_read_at', 'pending_flag'])
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('id', '=', threadId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      const state = {
        move: row?.pending_move_folder_id != null,
        moveAt: row?.pending_move_at ?? null,
        read: row?.pending_read != null,
        readAt: row?.pending_read_at ?? null,
        flag: row?.pending_flag != null,
      };
      threadPendingCache.set(threadId, state);
      return state;
    };

    // Pre-fetch existing (thread_id, rfc_message_id) counts once for the batch so inbound duplicate checks
    // avoid N+1 lookups inside the message loop while keeping intra-batch inserts and thread moves exact (#14179).
    const batchInboundRfcIds = new Set<string>();
    for (const msg of input.messages) {
      if (msg.direction === 'inbound' && msg.rfcMessageId) {
        batchInboundRfcIds.add(msg.rfcMessageId);
      }
    }
    const rfcCountByThread = new Map<string, Map<string, number>>();
    const adjustThreadRfcCount = (threadId: string, rfcMessageId: string | null | undefined, delta: number): void => {
      if (!rfcMessageId || !batchInboundRfcIds.has(rfcMessageId) || delta === 0) return;
      let byRfc = rfcCountByThread.get(threadId);
      if (!byRfc) {
        if (delta < 0) return;
        byRfc = new Map<string, number>();
        rfcCountByThread.set(threadId, byRfc);
      }
      const next = (byRfc.get(rfcMessageId) ?? 0) + delta;
      if (next <= 0) {
        byRfc.delete(rfcMessageId);
        if (byRfc.size === 0) rfcCountByThread.delete(threadId);
      } else {
        byRfc.set(rfcMessageId, next);
      }
    };
    const hasThreadRfcMessage = (threadId: string, rfcMessageId: string): boolean =>
      (rfcCountByThread.get(threadId)?.get(rfcMessageId) ?? 0) > 0;
    if (batchInboundRfcIds.size > 0) {
      const existingRfcRows = await ctx.trx
        .selectFrom('ludy_mail.message')
        .select(['thread_id', 'rfc_message_id', sql<number>`pg_catalog.count(*)::int`.as('cnt')])
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('rfc_message_id', 'is not', null)
        .where('rfc_message_id', 'in', [...batchInboundRfcIds])
        .groupBy(['thread_id', 'rfc_message_id'])
        .execute();
      for (const row of existingRfcRows) {
        if (row.rfc_message_id && row.cnt > 0) {
          adjustThreadRfcCount(row.thread_id, row.rfc_message_id, row.cnt);
        }
      }
    }

    let upserted = 0;
    for (const msg of input.messages) {
      if (msg.sanitizedHtmlKey) {
        assertOrgMailKey(ctx.orgId, msg.sanitizedHtmlKey);
      }
      for (const att of msg.attachments) {
        assertOrgMailKey(ctx.orgId, att.storageKey, att.sha256);
      }

      const folderIds: string[] = [];
      for (const pfid of msg.providerFolderIds) {
        folderIds.push(await resolveOrCreateFolderId(pfid));
      }
      const primaryFolderId = folderIds[0]!;
      const sentAt = msg.sentAt ? new Date(msg.sentAt) : ctx.now;

      let existingMsg = await ctx.trx
        .selectFrom('ludy_mail.message')
        .select(['id', 'thread_id', 'folder_id', 'status', 'sent_at', 'created_at', 'external_call_key', 'pii_erased_at', 'provider_uid', 'rfc_message_id'])
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('provider_message_id', '=', msg.providerMessageId)
        .executeTakeFirst();

      let matchedByRfcMessageId = false;
      // Reconcile outbound rows (including in-flight/ambiguous sends after worker crash or lost response)
      // when Sent folder sync imports the provider's native message ID, preventing duplicate rows and collisions.
      if (!existingMsg && msg.direction === 'outbound' && msg.rfcMessageId) {
        existingMsg = await ctx.trx
          .selectFrom('ludy_mail.message')
          .select(['id', 'thread_id', 'folder_id', 'status', 'sent_at', 'created_at', 'external_call_key', 'pii_erased_at', 'provider_uid', 'rfc_message_id'])
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('status', 'in', ['queued', 'sending', 'ambiguous', 'sent'])
          .where('rfc_message_id', '=', msg.rfcMessageId)
          .executeTakeFirst();
        if (existingMsg) matchedByRfcMessageId = true;
      }

      let matchedMovedCandidate = false;
      // Reconcile a moved message whose provider assigned a new id (e.g. Outlook moving across folders):
      // when the old id is being deleted in the same sync batch (or a pending chunk of it) and both live
      // in the same conversation, update the existing row in place so message id, thread id, attachments,
      // links, and PDPL erasure survive (#13850).
      if (!existingMsg && msg.rfcMessageId && deletedProviderIdSet.size > 0) {
        const movedCandidates = await ctx.trx
          .selectFrom('ludy_mail.message as m')
          .innerJoin('ludy_mail.thread as t', (join) =>
            join
              .onRef('t.org_id', '=', 'm.org_id')
              .onRef('t.mailbox_id', '=', 'm.mailbox_id')
              .onRef('t.id', '=', 'm.thread_id'),
          )
          .select([
            'm.id',
            'm.thread_id',
            'm.folder_id',
            'm.status',
            'm.sent_at',
            'm.created_at',
            'm.external_call_key',
            'm.pii_erased_at',
            'm.provider_uid',
            'm.rfc_message_id',
          ])
          .where('m.org_id', '=', ctx.orgId)
          .where('m.mailbox_id', '=', mailbox.id)
          .where('m.status', '<>', 'draft')
          .where('m.rfc_message_id', '=', msg.rfcMessageId)
          .where('m.provider_message_id', 'in', [...deletedProviderIdSet])
          .where('t.provider_thread_id', '=', msg.providerThreadId)
          .limit(2)
          .execute();
        if (movedCandidates.length === 1) {
          existingMsg = movedCandidates[0];
          matchedMovedCandidate = true;
        }
      }

      // Keep the row pointed at its first synced copy when a server files a second copy with the same Message-ID
      // in the same folder, across Sent folders (Sent, Sent Items, Sent Messages), in a custom folder after Sent,
      // or across two custom folders (#13943, #13850), so every sync does not bounce and re-download the copies
      // in turn. Real moves (Drafts/Inbox -> Sent, custom -> Sent, or deleting the kept UID) still update cleanly.
      const existingKind = existingMsg ? folderKindById.get(existingMsg.folder_id) : undefined;
      const primaryKind = folderKindById.get(primaryFolderId);
      if (
        existingMsg &&
        matchedByRfcMessageId &&
        existingMsg.status === 'sent' &&
        existingMsg.provider_uid != null &&
        msg.providerUid != null &&
        (existingMsg.folder_id === primaryFolderId ||
          (existingKind === 'sent' && (primaryKind === 'sent' || primaryKind === 'custom')) ||
          (existingKind === 'custom' && primaryKind === 'custom')) &&
        !(existingMsg.folder_id === primaryFolderId && existingMsg.provider_uid === String(msg.providerUid))
      ) {
        const keptUidStr = existingMsg.provider_uid;
        const keptProviderFolderId = folderProviderById.get(existingMsg.folder_id);
        const keptWasDeleted =
          keptProviderFolderId !== undefined &&
          deletedUidByFolder.get(keptProviderFolderId)?.has(keptUidStr) === true;
        const keptUidNum = Number(keptUidStr);
        if (
          !keptWasDeleted &&
          Number.isSafeInteger(keptUidNum) &&
          keptUidNum > 0 &&
          Number.isSafeInteger(msg.providerUid) &&
          msg.providerUid > 0
        ) {
          const keptFolderId = existingMsg.folder_id;
          const keptThreadId = existingMsg.thread_id;
          const keptSentAt = existingMsg.sent_at;
          await ctx.trx
            .insertInto('ludy_mail.imap_duplicate_uid')
            .values({
              org_id: ctx.orgId,
              mailbox_id: mailbox.id,
              folder_id: primaryFolderId,
              duplicate_uid: String(msg.providerUid),
              kept_folder_id: keptFolderId,
              kept_uid: keptUidStr,
              created_at: ctx.now,
              updated_at: ctx.now,
            })
            .onConflict((oc) =>
              oc.columns(['org_id', 'mailbox_id', 'folder_id', 'duplicate_uid']).doUpdateSet({
                kept_folder_id: keptFolderId,
                kept_uid: keptUidStr,
                updated_at: ctx.now,
              }),
            )
            .execute();
          // Merge true flags from the duplicate Sent copy onto the kept message/thread immediately
          // so CONDSTORE servers that do not bump highestmodseq never lose read/starred state (#14329).
          // Keep PDPL erasure fields untouched and guard with NOT_DETACHED_TOMBSTONE (#14289).
          // Lock parent thread before updating message/thread flags (thread -> message lock order).
          if (msg.isRead === true || msg.isFlagged === true) {
            await getThreadPending(keptThreadId);
          }
          if (msg.isRead === true) {
            const readRes = await ctx.trx
              .updateTable('ludy_mail.message')
              .set({ is_read: true, updated_at: ctx.now })
              .where('org_id', '=', ctx.orgId)
              .where('mailbox_id', '=', mailbox.id)
              .where('id', '=', existingMsg.id)
              .where('is_read', '=', false)
              .where(NOT_DETACHED_TOMBSTONE)
              .executeTakeFirst();
            if (readRes.numUpdatedRows > 0n) {
              affectedThreads.add(keptThreadId);
            }
          }
          if (msg.isFlagged === true) {
            await ctx.trx
              .updateTable('ludy_mail.thread')
              .set({ is_flagged: true, updated_at: ctx.now })
              .where('org_id', '=', ctx.orgId)
              .where('mailbox_id', '=', mailbox.id)
              .where('id', '=', keptThreadId)
              .where('is_flagged', '=', false)
              .execute();
          }
          if (
            (existingKind === 'custom' || primaryKind === 'custom') &&
            !(await isThreadOnlyInSpamOrTrash(keptThreadId))
          ) {
            await ctx.trx
              .insertInto('ludy_mail.thread_folder')
              .values({
                org_id: ctx.orgId,
                mailbox_id: mailbox.id,
                folder_id: primaryFolderId,
                thread_id: keptThreadId,
                last_message_at: keptSentAt ?? sentAt,
              })
              .onConflict((oc) =>
                oc.columns(['org_id', 'mailbox_id', 'folder_id', 'thread_id']).doUpdateSet({
                  last_message_at: sql`GREATEST(ludy_mail.thread_folder.last_message_at, EXCLUDED.last_message_at)`,
                }),
              )
              .execute();
            affectedThreads.add(keptThreadId);
          }
          continue;
        }
      }

      // Dedupe inbound IMAP copies of the same message across folders (e.g. Gmail IMAP labels or server rules
      // copying mail into a custom folder). Require matching sender and sent_at so a spoofed Message-ID cannot
      // hide an unrelated email, and skip Spam/Trash so user spam/delete moves still apply. If the stored copy
      // lives in a custom folder and the incoming copy lives in a system folder (e.g. INBOX/Archive), promote
      // the row to the system folder and alias the old custom UID so Inbox never misses mail (#13850).
      let matchedInboundSystemPromotion = false;
      if (
        !existingMsg &&
        msg.direction === 'inbound' &&
        msg.providerUid != null &&
        msg.rfcMessageId &&
        msg.sentAt &&
        !isSpamOrTrashKind(primaryKind)
      ) {
        const dupCandidates = await ctx.trx
          .selectFrom('ludy_mail.message')
          .select([
            'id',
            'thread_id',
            'folder_id',
            'status',
            'sent_at',
            'created_at',
            'external_call_key',
            'pii_erased_at',
            'provider_uid',
            'rfc_message_id',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('direction', '=', 'inbound')
          .where('status', '=', 'received')
          .where('rfc_message_id', '=', msg.rfcMessageId)
          .where((eb) =>
            eb.or([
              eb('from_address', '=', msg.fromAddress.toLowerCase()),
              eb('pii_erased_at', 'is not', null),
            ]),
          )
          .where('sent_at', '=', sentAt)
          .where('provider_uid', 'is not', null)
          .limit(2)
          .execute();
        if (dupCandidates.length === 1) {
          const kept = dupCandidates[0]!;
          const keptKind = folderKindById.get(kept.folder_id);
          const keptUidStr = kept.provider_uid!;
          const keptPfid = folderProviderById.get(kept.folder_id);
          const keptWasDeleted =
            keptPfid !== undefined && deletedUidByFolder.get(keptPfid)?.has(keptUidStr) === true;
          const keptUidNum = Number(keptUidStr);
          if (
            !(kept.folder_id === primaryFolderId && keptUidStr === String(msg.providerUid)) &&
            Number.isSafeInteger(keptUidNum) &&
            keptUidNum > 0 &&
            Number.isSafeInteger(msg.providerUid) &&
            msg.providerUid > 0
          ) {
            if (keptWasDeleted) {
              // Message left and returned with a new UID between syncs: update the existing row in place
              // (without aliasing the deleted UID) so message id, thread id, links, and pii_erased_at survive (#13850).
              existingMsg = kept;
              matchedInboundSystemPromotion = true;
            } else if (!isSpamOrTrashKind(keptKind) && (keptKind === 'custom' || primaryKind === 'custom')) {
              if (keptKind === 'custom' && primaryKind !== 'custom') {
                existingMsg = kept;
                matchedInboundSystemPromotion = true;
              } else {
                await ctx.trx
                  .insertInto('ludy_mail.imap_duplicate_uid')
                  .values({
                    org_id: ctx.orgId,
                    mailbox_id: mailbox.id,
                    folder_id: primaryFolderId,
                    duplicate_uid: String(msg.providerUid),
                    kept_folder_id: kept.folder_id,
                    kept_uid: keptUidStr,
                    created_at: ctx.now,
                    updated_at: ctx.now,
                  })
                  .onConflict((oc) =>
                    oc.columns(['org_id', 'mailbox_id', 'folder_id', 'duplicate_uid']).doUpdateSet({
                      kept_folder_id: kept.folder_id,
                      kept_uid: keptUidStr,
                      updated_at: ctx.now,
                    }),
                  )
                  .execute();
                if (!(await isThreadOnlyInSpamOrTrash(kept.thread_id))) {
                  await ctx.trx
                    .insertInto('ludy_mail.thread_folder')
                    .values({
                      org_id: ctx.orgId,
                      mailbox_id: mailbox.id,
                      folder_id: primaryFolderId,
                      thread_id: kept.thread_id,
                      last_message_at: sentAt,
                    })
                    .onConflict((oc) =>
                      oc.columns(['org_id', 'mailbox_id', 'folder_id', 'thread_id']).doUpdateSet({
                        last_message_at: sql`GREATEST(ludy_mail.thread_folder.last_message_at, EXCLUDED.last_message_at)`,
                      }),
                    )
                    .execute();
                  affectedThreads.add(kept.thread_id);
                }
                continue;
              }
            }
          }
        }
      }

      let matchedErasedTombstone = false;
      // Match PDPL erasure tombstones before inserting any new message (inbound or outbound,
      // any folder including Spam/Trash, any provider) so a detached or moved erased email
      // never re-imports unredacted subject, snippet, body, HTML, or attachments.
      if (!existingMsg && msg.rfcMessageId) {
        // Do not filter on direction (IMAP/Outlook mark Sent mail moved to Trash as inbound), and do not
        // require equal sent_at for outbound erased rows (mail.message.record_send records post-send time,
        // not the RFC Date header).
        let erasedQuery = ctx.trx
          .selectFrom('ludy_mail.message')
          .select([
            'id',
            'thread_id',
            'folder_id',
            'status',
            'direction',
            'rfc_message_id',
            'in_reply_to',
            'references_ids',
            'from_address',
            'from_name',
            'to_addresses',
            'cc_addresses',
            'bcc_addresses',
            'reply_to_addresses',
            'subject',
            'body_text',
            'sent_at',
            'created_at',
            'external_call_key',
            'pii_erased_at',
            'provider_uid',
            'provider_message_id',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('status', '<>', 'draft')
          .where('rfc_message_id', '=', msg.rfcMessageId)
          .where('pii_erased_at', 'is not', null);
        // Only filter on sent_at for inbound rows when the incoming message supplied one (otherwise sentAt defaults to ctx.now).
        if (msg.sentAt) {
          erasedQuery = erasedQuery.where((eb) =>
            eb.or([eb('direction', '=', 'outbound'), eb('sent_at', '=', sentAt), eb('sent_at', 'is', null)]),
          );
        }
        const erasedCandidates = await erasedQuery
          .orderBy(
            sql`(provider_uid IS NULL AND provider_message_id IS NULL AND status IN ('received', 'sent'))`,
            'desc',
          )
          .orderBy('pii_erased_at', 'desc')
          .orderBy('id', 'asc')
          .limit(5)
          .execute();
        if (erasedCandidates.length > 0) {
          const detached = erasedCandidates.find(
            (r) =>
              r.provider_uid === null &&
              r.provider_message_id === null &&
              (r.status === 'received' || r.status === 'sent'),
          );
          if (detached) {
            existingMsg = detached;
            matchedErasedTombstone = true;
          } else {
            const kept = erasedCandidates[0]!;
            const keptUidStr = kept.provider_uid;
            const keptUidNum = keptUidStr != null ? Number(keptUidStr) : NaN;
            const keptPfid = folderProviderById.get(kept.folder_id);
            const keptWasDeleted =
              keptUidStr != null &&
              keptPfid !== undefined &&
              deletedUidByFolder.get(keptPfid)?.has(keptUidStr) === true;
            const keptIdWasDeleted =
              kept.provider_message_id != null && deletedProviderIdSet.has(kept.provider_message_id);
            if (
              !keptWasDeleted &&
              !keptIdWasDeleted &&
              kept.provider_message_id !== null &&
              kept.provider_message_id !== msg.providerMessageId &&
              msg.providerUid == null
            ) {
              // Non-IMAP duplicate copy (e.g. Outlook moving across folders without immutable IDs where the
              // new ID arrives before the old @removed): insert a redacted copy bound to the new provider id
              // so deleting either copy never hides the surviving one or re-imports unredacted PII.
              await ctx.trx
                .insertInto('ludy_mail.message')
                .values({
                  org_id: ctx.orgId,
                  mailbox_id: mailbox.id,
                  thread_id: kept.thread_id,
                  folder_id: primaryFolderId,
                  provider_message_id: msg.providerMessageId,
                  provider_uid: null,
                  rfc_message_id: kept.rfc_message_id,
                  in_reply_to: kept.in_reply_to,
                  references_ids: kept.references_ids,
                  direction: kept.direction,
                  status:
                    kept.status === 'received' || kept.status === 'sent'
                      ? kept.status
                      : msg.direction === 'outbound'
                        ? 'sent'
                        : 'received',
                  draft_author_user_id: null,
                  draft_visibility: 'shared',
                  draft_version: 1,
                  draft_content_hash: null,
                  from_address: kept.from_address,
                  from_name: kept.from_name,
                  to_addresses: JSON.stringify(kept.to_addresses),
                  cc_addresses: JSON.stringify(kept.cc_addresses),
                  bcc_addresses: JSON.stringify(kept.bcc_addresses),
                  reply_to_addresses: JSON.stringify(kept.reply_to_addresses),
                  subject: kept.subject,
                  body_text: kept.body_text,
                  sanitized_html_key: null,
                  has_remote_images: false,
                  is_read: msg.isRead,
                  send_attempt: 0,
                  sent_at: kept.sent_at ?? sentAt,
                  pii_erased_at: kept.pii_erased_at,
                  tainted: true,
                  external_call_key: null,
                  error_code: null,
                  created_at: ctx.now,
                  updated_at: ctx.now,
                })
                .execute();
              adjustThreadRfcCount(kept.thread_id, kept.rfc_message_id, 1);
              for (const fid of folderIds) {
                await ctx.trx
                  .insertInto('ludy_mail.thread_folder')
                  .values({
                    org_id: ctx.orgId,
                    mailbox_id: mailbox.id,
                    folder_id: fid,
                    thread_id: kept.thread_id,
                    last_message_at: kept.sent_at ?? sentAt,
                  })
                  .onConflict((oc) =>
                    oc.columns(['org_id', 'mailbox_id', 'folder_id', 'thread_id']).doUpdateSet({
                      last_message_at: sql`GREATEST(ludy_mail.thread_folder.last_message_at, EXCLUDED.last_message_at)`,
                    }),
                  )
                  .execute();
              }
              if (isSpamOrTrashKind(primaryKind)) {
                pruneCustomIfAllGoneThreads.add(kept.thread_id);
              }
              affectedThreads.add(kept.thread_id);
              upserted += 1;
              continue;
            }
            if (
              !keptWasDeleted &&
              kept.provider_message_id !== msg.providerMessageId &&
              msg.providerUid != null &&
              Number.isSafeInteger(msg.providerUid) &&
              msg.providerUid > 0 &&
              keptUidStr != null &&
              Number.isSafeInteger(keptUidNum) &&
              keptUidNum > 0 &&
              !(kept.folder_id === primaryFolderId && keptUidStr === String(msg.providerUid))
            ) {
              await ctx.trx
                .insertInto('ludy_mail.imap_duplicate_uid')
                .values({
                  org_id: ctx.orgId,
                  mailbox_id: mailbox.id,
                  folder_id: primaryFolderId,
                  duplicate_uid: String(msg.providerUid),
                  kept_folder_id: kept.folder_id,
                  kept_uid: keptUidStr,
                  created_at: ctx.now,
                  updated_at: ctx.now,
                })
                .onConflict((oc) =>
                  oc.columns(['org_id', 'mailbox_id', 'folder_id', 'duplicate_uid']).doUpdateSet({
                    kept_folder_id: kept.folder_id,
                    kept_uid: keptUidStr,
                    updated_at: ctx.now,
                  }),
                )
                .execute();
              if (!isSpamOrTrashKind(primaryKind) && !(await isThreadOnlyInSpamOrTrash(kept.thread_id))) {
                await ctx.trx
                  .insertInto('ludy_mail.thread_folder')
                  .values({
                    org_id: ctx.orgId,
                    mailbox_id: mailbox.id,
                    folder_id: primaryFolderId,
                    thread_id: kept.thread_id,
                    last_message_at: kept.sent_at ?? sentAt,
                  })
                  .onConflict((oc) =>
                    oc.columns(['org_id', 'mailbox_id', 'folder_id', 'thread_id']).doUpdateSet({
                      last_message_at: sql`GREATEST(ludy_mail.thread_folder.last_message_at, EXCLUDED.last_message_at)`,
                    }),
                  )
                  .execute();
                affectedThreads.add(kept.thread_id);
              }
              continue;
            }
            existingMsg = kept;
            matchedErasedTombstone = true;
          }
        }
      }

      // Resolve thread: keep the existing conversation when matching a PDPL erasure tombstone, promoting
      // custom -> Sent (outbound) or custom -> system folder (inbound) so replies and thread_link rows stay
      // intact (#13850); then check provider_thread_id, emptied IMAP moved thread key, outbound sentHere, and References.
      const effectiveExistingKind = existingMsg ? folderKindById.get(existingMsg.folder_id) : undefined;
      const keptWasDeletedForExisting =
        existingMsg?.provider_uid != null &&
        deletedUidByFolder
          .get(folderProviderById.get(existingMsg.folder_id) ?? '')
          ?.has(existingMsg.provider_uid) === true;
      let threadRow: { id: string } | undefined;
      if (
        existingMsg &&
        (matchedErasedTombstone ||
          existingMsg.pii_erased_at != null ||
          (matchedByRfcMessageId &&
            ((effectiveExistingKind === 'custom' && primaryKind === 'sent') || keptWasDeletedForExisting)) ||
          matchedInboundSystemPromotion)
      ) {
        threadRow = { id: existingMsg.thread_id };
      }
      if (!threadRow) {
        threadRow = await ctx.trx
          .selectFrom('ludy_mail.thread')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('provider_thread_id', '=', msg.providerThreadId)
          .executeTakeFirst();
      }

      // Re-attach an IMAP email moved across folders to its rekeyed thread (even when replies survived in
      // another folder, e.g. root moved INBOX -> Projects while reply remained in Sent) (#13850).
      if (
        !threadRow &&
        msg.providerUid != null &&
        msg.rfcMessageId &&
        (msg.providerThreadId.startsWith('imap:') || msg.providerThreadId.startsWith('imap-msg:'))
      ) {
        const movedKey = imapMovedThreadKey(msg.rfcMessageId, msg.fromAddress);
        const candidateKeys = [movedKey];
        if (msg.direction === 'outbound') {
          const bareMsgId = msg.rfcMessageId.replace(/^<|>$/g, '');
          if (bareMsgId.length > 0 && bareMsgId.length <= 240) {
            candidateKeys.push(`imap-msg:${bareMsgId}`);
          }
        }
        threadRow = await ctx.trx
          .selectFrom('ludy_mail.thread as t')
          .select('t.id')
          .where('t.org_id', '=', ctx.orgId)
          .where('t.mailbox_id', '=', mailbox.id)
          .where('t.provider_thread_id', 'in', candidateKeys)
          .executeTakeFirst();
      }

      // An email Ludy sent stays in the conversation it was written in when its copy comes back from the Sent folder,
      // also when its References point at another one (#13942).
      if (!threadRow && msg.direction === 'outbound' && msg.rfcMessageId) {
        const sentHere = await ctx.trx
          .selectFrom('ludy_mail.message')
          .select('thread_id')
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('status', 'in', ['queued', 'sending', 'ambiguous', 'sent'])
          .where('rfc_message_id', '=', msg.rfcMessageId)
          .where('external_call_key', 'is not', null)
          .executeTakeFirst();
        if (sentHere) threadRow = { id: sentHere.thread_id };
      }

      if (!threadRow) {
        const refCandidates = [
          ...(msg.inReplyTo ? [msg.inReplyTo] : []),
          ...msg.referencesIds,
        ].filter(Boolean);
        if (refCandidates.length > 0) {
          const parentMsg = await ctx.trx
            .selectFrom('ludy_mail.message')
            .select('thread_id')
            .where('org_id', '=', ctx.orgId)
            .where('mailbox_id', '=', mailbox.id)
            .where('rfc_message_id', 'in', refCandidates)
            .executeTakeFirst();
          if (parentMsg) {
            threadRow = { id: parentMsg.thread_id };
          }
        }
      }

      const isExistingThread = Boolean(threadRow);
      if (!threadRow) {
        threadRow = await ctx.trx
          .insertInto('ludy_mail.thread')
          .values({
            org_id: ctx.orgId,
            mailbox_id: mailbox.id,
            provider_thread_id: msg.providerThreadId.slice(0, 256),
            subject: msg.subject.slice(0, 1000),
            snippet: msg.bodyText.replace(/\s+/g, ' ').trim().slice(0, 600),
            participants: JSON.stringify([{ email: msg.fromAddress.toLowerCase(), name: msg.fromName ?? null }]),
            last_message_at: sentAt,
            message_count: 1,
            unread_count: msg.isRead ? 0 : 1,
            is_flagged: msg.isFlagged,
            is_important: false,
            is_important_cleared_at: null,
            has_attachments: msg.attachments.some((a) => !a.isInline),
            has_invoice_candidate: msg.attachments.some((a) => a.invoiceCandidate),
            labels: msg.labels.slice(0, 50),
            private_draft_author_user_id: null,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .onConflict((oc) => oc.columns(['org_id', 'mailbox_id', 'provider_thread_id']).doUpdateSet({ updated_at: ctx.now }))
          .returning('id')
          .executeTakeFirstOrThrow();
      }
      const pendingState = isExistingThread
        ? await getThreadPending(threadRow.id)
        : { move: false, moveAt: null, read: false, readAt: null, flag: false };
      if (!isExistingThread) {
        threadPendingCache.set(threadRow.id, pendingState);
      } else if ((msg.isFlagged && !pendingState.flag) || msg.labels.length > 0) {
        await ctx.trx
          .updateTable('ludy_mail.thread')
          .set({
            ...(msg.isFlagged && !pendingState.flag ? { is_flagged: true } : {}),
            ...(msg.labels.length > 0 ? { labels: msg.labels.slice(0, 50) } : {}),
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', threadRow.id)
          .execute();
      }

      let messageId: string;
      let effectiveThreadId = threadRow.id;
      if (existingMsg) {
        messageId = existingMsg.id;
        if (existingMsg.thread_id !== threadRow.id) {
          affectedThreads.add(existingMsg.thread_id);
          markPruneCandidate(existingMsg.thread_id, existingMsg.folder_id);
        } else if (existingMsg.folder_id !== primaryFolderId && !folderIds.includes(existingMsg.folder_id)) {
          markPruneCandidate(existingMsg.thread_id, existingMsg.folder_id);
        }
        const reconciledPendingSend =
          existingMsg.status === 'queued' ||
          existingMsg.status === 'sending' ||
          existingMsg.status === 'ambiguous' ||
          (matchedErasedTombstone && existingMsg.status === 'failed');
        const wasPiiErased = existingMsg.pii_erased_at != null;
        const suppressReadForUpsert =
          pendingState.read && (pendingState.readAt === null || existingMsg.created_at <= pendingState.readAt);
        const suppressFolderForUpsert =
          !matchedMovedCandidate &&
          pendingState.move &&
          (pendingState.moveAt === null || existingMsg.created_at <= pendingState.moveAt);
        const suppressProviderIdForUpsert =
          !reconciledPendingSend && suppressFolderForUpsert && existingMsg.folder_id !== primaryFolderId;
        await ctx.trx
          .updateTable('ludy_mail.message')
          .set({
            thread_id: threadRow.id,
            ...(suppressFolderForUpsert ? {} : { folder_id: primaryFolderId }),
            ...(suppressProviderIdForUpsert ? {} : { provider_message_id: msg.providerMessageId }),
            ...(suppressReadForUpsert ? {} : { is_read: msg.isRead }),
            ...(suppressProviderIdForUpsert
              ? {}
              : { provider_uid: msg.providerUid != null ? String(msg.providerUid) : null }),
            // Never restore sanitized_html_key or remote-image flags on a PDPL-erased message.
            // Never clear stored HTML when a headers-only stub (e.g. > 25 MiB) or placeholder arrives without HTML (#13943).
            ...(wasPiiErased
              ? {
                  sanitized_html_key: null,
                  has_remote_images: false,
                }
              : msg.sanitizedHtmlKey != null
                ? {
                    sanitized_html_key: msg.sanitizedHtmlKey,
                    has_remote_images: msg.hasRemoteImages,
                  }
                : {}),
            ...(reconciledPendingSend
              ? {
                  status: 'sent' as const,
                  sent_at: existingMsg.sent_at ?? sentAt,
                  error_code: null,
                }
              : {}),
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existingMsg.id)
          .execute();
        if (existingMsg.thread_id !== threadRow.id) {
          adjustThreadRfcCount(existingMsg.thread_id, existingMsg.rfc_message_id, -1);
          adjustThreadRfcCount(threadRow.id, existingMsg.rfc_message_id, 1);
        }

        if (
          existingMsg.provider_uid != null &&
          msg.providerUid != null &&
          (existingMsg.folder_id !== primaryFolderId || existingMsg.provider_uid !== String(msg.providerUid))
        ) {
          const nextUidStr = String(msg.providerUid);
          await ctx.trx
            .deleteFrom('ludy_mail.imap_duplicate_uid')
            .where('org_id', '=', ctx.orgId)
            .where('mailbox_id', '=', mailbox.id)
            .where('folder_id', '=', primaryFolderId)
            .where('duplicate_uid', '=', nextUidStr)
            .execute();
          await ctx.trx
            .updateTable('ludy_mail.imap_duplicate_uid')
            .set({
              kept_folder_id: primaryFolderId,
              kept_uid: nextUidStr,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('mailbox_id', '=', mailbox.id)
            .where('kept_folder_id', '=', existingMsg.folder_id)
            .where('kept_uid', '=', existingMsg.provider_uid)
            .execute();

          // When a custom folder synced a copy before a system folder did (outbound custom -> Sent or inbound
          // custom -> Inbox/Archive), keep the row in the system folder and alias the old custom UID so the
          // next pass never bounces the message back to the custom folder (#13850).
          const oldProviderFolderId = folderProviderById.get(existingMsg.folder_id);
          const oldWasDeleted =
            oldProviderFolderId !== undefined &&
            deletedUidByFolder.get(oldProviderFolderId)?.has(existingMsg.provider_uid) === true;
          const oldUidNum = Number(existingMsg.provider_uid);
          if (
            ((matchedByRfcMessageId &&
              existingMsg.status === 'sent' &&
              existingKind === 'custom' &&
              primaryKind === 'sent') ||
              matchedInboundSystemPromotion) &&
            !oldWasDeleted &&
            Number.isSafeInteger(oldUidNum) &&
            oldUidNum > 0 &&
            Number.isSafeInteger(msg.providerUid) &&
            msg.providerUid > 0
          ) {
            await ctx.trx
              .insertInto('ludy_mail.imap_duplicate_uid')
              .values({
                org_id: ctx.orgId,
                mailbox_id: mailbox.id,
                folder_id: existingMsg.folder_id,
                duplicate_uid: existingMsg.provider_uid,
                kept_folder_id: primaryFolderId,
                kept_uid: nextUidStr,
                created_at: ctx.now,
                updated_at: ctx.now,
              })
              .onConflict((oc) =>
                oc.columns(['org_id', 'mailbox_id', 'folder_id', 'duplicate_uid']).doUpdateSet({
                  kept_folder_id: primaryFolderId,
                  kept_uid: nextUidStr,
                  updated_at: ctx.now,
                }),
              )
              .execute();
          }
        }

        if (reconciledPendingSend && existingMsg.external_call_key) {
          await ctx.trx
            .updateTable('ludy_kernel.external_call')
            .set({
              state: 'succeeded',
              external_ref: msg.providerMessageId,
              error_code: null,
              finished_at: ctx.now,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('key', '=', existingMsg.external_call_key)
            .where('state', 'in', ['started', 'ambiguous'])
            .execute();
        }
      } else {
        const insertedMsg = await ctx.trx
          .insertInto('ludy_mail.message')
          .values({
            org_id: ctx.orgId,
            mailbox_id: mailbox.id,
            thread_id: threadRow.id,
            folder_id: primaryFolderId,
            provider_message_id: msg.providerMessageId,
            provider_uid: msg.providerUid != null ? String(msg.providerUid) : null,
            rfc_message_id: msg.rfcMessageId ?? null,
            in_reply_to: msg.inReplyTo ?? null,
            references_ids: msg.referencesIds,
            direction: msg.direction,
            status: msg.direction === 'outbound' ? 'sent' : 'received',
            draft_author_user_id: null,
            draft_visibility: 'shared',
            draft_version: 1,
            draft_content_hash: null,
            from_address: msg.fromAddress.toLowerCase(),
            from_name: msg.fromName ?? null,
            to_addresses: JSON.stringify(msg.toAddresses),
            cc_addresses: JSON.stringify(msg.ccAddresses),
            bcc_addresses: JSON.stringify(msg.bccAddresses),
            // Only addresses a send accepts, so an unusable Reply-To falls back to the sender (#13785).
            reply_to_addresses: JSON.stringify(msg.replyToAddresses.filter((a) => isValidRfc5322Email(a.email))),
            subject: msg.subject.slice(0, 1000),
            body_text: msg.bodyText.slice(0, 200_000),
            sanitized_html_key: msg.sanitizedHtmlKey ?? null,
            has_remote_images: msg.hasRemoteImages,
            is_read: msg.isRead,
            send_attempt: 0,
            sent_at: sentAt,
            pii_erased_at: null,
            tainted: true,
            external_call_key: null,
            error_code: null,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        messageId = insertedMsg.id;

        // Only a new email marks its conversation: an email synced again never brings back a mark a person took off (#14024).
        // Skip moved copies (e.g. Outlook changing provider_message_id on folder move) that share rfc_message_id in the
        // same thread, using the pre-fetched batch counts to avoid N+1 lookups (#14074, #14179).
        let isMovedDuplicate = false;
        if (msg.direction === 'inbound' && isExistingThread && msg.rfcMessageId) {
          isMovedDuplicate = hasThreadRfcMessage(effectiveThreadId, msg.rfcMessageId);
        }
        adjustThreadRfcCount(effectiveThreadId, msg.rfcMessageId, 1);
        if (msg.direction === 'inbound' && !isMovedDuplicate) {
          if (msg.isImportant) {
            threadsToMarkImportant.add(effectiveThreadId);
          } else if (isExistingThread) {
            threadsToResetImportantClear.add(effectiveThreadId);
          }
        }

        for (const att of msg.attachments) {
          await ctx.trx
            .insertInto('ludy_mail.message_attachment')
            .values({
              org_id: ctx.orgId,
              mailbox_id: mailbox.id,
              message_id: messageId,
              filename: att.filename.slice(0, 512),
              content_type: att.contentType.slice(0, 255),
              size_bytes: String(att.sizeBytes),
              sha256: att.sha256.toLowerCase(),
              storage_key: att.storageKey.toLowerCase(),
              is_inline: att.isInline,
              content_id: att.contentId ?? null,
              invoice_candidate: att.invoiceCandidate,
              created_at: ctx.now,
            })
            .execute();
        }
        if (
          mailbox.auto_ai_triage_enabled &&
          msg.direction === 'inbound' &&
          !folderIds.some((fid) => {
            const kind = folderKindById.get(fid);
            return kind === 'spam' || kind === 'trash';
          }) &&
          !(
            ctx.now.getTime() - sentAt.getTime() > CUSTOM_FOLDER_TRIAGE_MAX_AGE_MS &&
            folderIds.every((fid) => folderKindById.get(fid) === 'custom')
          )
        ) {
          newlySyncedInboundThreads.add(effectiveThreadId);
        }
      }

      const skipPromotedPlacement =
        (pendingState.move && existingMsg !== undefined) ||
        (matchedInboundSystemPromotion && (await isThreadOnlyInSpamOrTrash(effectiveThreadId)));
      if (!skipPromotedPlacement) {
        for (const fid of folderIds) {
          await ctx.trx
            .insertInto('ludy_mail.thread_folder')
            .values({
              org_id: ctx.orgId,
              mailbox_id: mailbox.id,
              folder_id: fid,
              thread_id: effectiveThreadId,
              last_message_at: sentAt,
            })
            .onConflict((oc) =>
              oc.columns(['org_id', 'mailbox_id', 'folder_id', 'thread_id']).doUpdateSet({
                last_message_at: sql`GREATEST(ludy_mail.thread_folder.last_message_at, EXCLUDED.last_message_at)`,
              }),
            )
            .execute();
        }
      }

      if (isSpamOrTrashKind(folderKindById.get(primaryFolderId))) {
        pruneCustomIfAllGoneThreads.add(effectiveThreadId);
      }

      affectedThreads.add(effectiveThreadId);
      if (effectiveThreadId !== threadRow.id) {
        affectedThreads.add(threadRow.id);
      }
      upserted += 1;
    }

    if (threadsToMarkImportant.size > 0) {
      await ctx.trx
        .updateTable('ludy_mail.thread')
        .set({ is_important: true, is_important_cleared_at: null, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('id', 'in', [...threadsToMarkImportant])
        .execute();
    }
    const resetClearIds = [...threadsToResetImportantClear].filter((id) => !threadsToMarkImportant.has(id));
    if (resetClearIds.length > 0) {
      await ctx.trx
        .updateTable('ludy_mail.thread')
        .set({ is_important_cleared_at: null, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('id', 'in', resetClearIds)
        .where('is_important_cleared_at', 'is not', null)
        .execute();
    }

    let deleted = 0;
    if (input.deletedProviderMessageIds.length > 0) {
      const erasedToDetach = await ctx.trx
        .selectFrom('ludy_mail.message')
        .select(['id', 'thread_id', 'folder_id'])
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('provider_message_id', 'in', input.deletedProviderMessageIds)
        .where('status', '<>', 'draft')
        .where('pii_erased_at', 'is not', null)
        .execute();
      if (erasedToDetach.length > 0) {
        await detachErasedMessages(erasedToDetach.map((r) => r.id));
        deleted += erasedToDetach.length;
        for (const row of erasedToDetach) {
          affectedThreads.add(row.thread_id);
          markPruneCandidate(row.thread_id, row.folder_id);
          pruneCustomIfAllGoneThreads.add(row.thread_id);
        }
      }
      const removed = await ctx.trx
        .deleteFrom('ludy_mail.message')
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('provider_message_id', 'in', input.deletedProviderMessageIds)
        .where('status', '<>', 'draft')
        .where('pii_erased_at', 'is', null)
        .returning(['thread_id', 'folder_id'])
        .execute();
      deleted += removed.length;
      for (const row of removed) {
        affectedThreads.add(row.thread_id);
        markPruneCandidate(row.thread_id, row.folder_id);
        pruneCustomIfAllGoneThreads.add(row.thread_id);
      }
    }

    if (input.deletedProviderUids.length > 0) {
      const deletedUidPairs = new Map<string, { folderId: string; uidStr: string }>();
      for (const delUid of input.deletedProviderUids) {
        const fid = folderIdByProvider.get(delUid.providerFolderId);
        if (!fid) continue;
        const uidStr = String(delUid.uid);
        deletedUidPairs.set(`${fid}:${uidStr}`, { folderId: fid, uidStr });
      }
      if (deletedUidPairs.size > 0) {
        const allDelFolderIds: string[] = [];
        const allDelUids: string[] = [];
        for (const pair of deletedUidPairs.values()) {
          allDelFolderIds.push(pair.folderId);
          allDelUids.push(pair.uidStr);
        }

        // Drop deleted UIDs that are themselves duplicate aliases in one set-based CTE and mark their
        // folders for pruning if no other message or alias remains there (#13850).
        const deletedAliases = await sql<{ folder_id: string; thread_id: string }>`
          WITH deleted_alias AS (
            DELETE FROM ludy_mail.imap_duplicate_uid d
            USING ROWS FROM (pg_catalog.unnest(${allDelFolderIds}::uuid[]), pg_catalog.unnest(${allDelUids}::bigint[])) AS del(folder_id, uid)
            WHERE d.org_id = ${ctx.orgId}::uuid
              AND d.mailbox_id = ${mailbox.id}::uuid
              AND d.folder_id = del.folder_id
              AND d.duplicate_uid = del.uid
            RETURNING d.org_id, d.mailbox_id, d.folder_id, d.kept_folder_id, d.kept_uid
          )
          SELECT DISTINCT da.folder_id, km.thread_id
          FROM deleted_alias da
          JOIN ludy_mail.message km
            ON km.org_id = da.org_id
           AND km.mailbox_id = da.mailbox_id
           AND km.folder_id = da.kept_folder_id
           AND km.provider_uid = da.kept_uid`.execute(ctx.trx);
        for (const row of deletedAliases.rows) {
          markPruneCandidate(row.thread_id, row.folder_id);
          affectedThreads.add(row.thread_id);
        }

        // Query only deleted (folder_id, uid) pairs that actually have surviving duplicate aliases and run
        // deterministic promotion strictly for those kept messages (#13943).
        const keptWithAliases = await sql<{
          kept_folder_id: string;
          kept_uid: string;
        }>`
          SELECT DISTINCT d.kept_folder_id, d.kept_uid
          FROM ludy_mail.imap_duplicate_uid d
          JOIN ROWS FROM (pg_catalog.unnest(${allDelFolderIds}::uuid[]), pg_catalog.unnest(${allDelUids}::bigint[])) AS del(folder_id, uid)
            ON d.kept_folder_id = del.folder_id
           AND d.kept_uid = del.uid
          WHERE d.org_id = ${ctx.orgId}::uuid
            AND d.mailbox_id = ${mailbox.id}::uuid
          ORDER BY d.kept_folder_id, d.kept_uid`.execute(ctx.trx);

        const promotedKeys = new Set<string>();
        for (const kept of keptWithAliases.rows) {
          const keptUidStr = String(kept.kept_uid);
          if (
            await promoteKeptUidToAlias({
              keptFolderId: kept.kept_folder_id,
              keptUidStr,
            })
          ) {
            promotedKeys.add(`${kept.kept_folder_id}:${keptUidStr}`);
          }
        }

        // For non-promoted deleted pairs, drop any dangling kept-side alias rows, detach PDPL-erased
        // tombstones (preserving non-PII match fields), and delete non-erased rows in batched statements.
        const nonPromotedFolderIds: string[] = [];
        const nonPromotedUids: string[] = [];
        for (const [key, pair] of deletedUidPairs) {
          if (promotedKeys.has(key)) continue;
          nonPromotedFolderIds.push(pair.folderId);
          nonPromotedUids.push(pair.uidStr);
        }

        if (nonPromotedFolderIds.length > 0) {
          if (keptWithAliases.rows.length > promotedKeys.size) {
            const unpromotedFolderIds: string[] = [];
            const unpromotedUids: string[] = [];
            for (const kept of keptWithAliases.rows) {
              const keptUidStr = String(kept.kept_uid);
              const key = `${kept.kept_folder_id}:${keptUidStr}`;
              if (!promotedKeys.has(key)) {
                unpromotedFolderIds.push(kept.kept_folder_id);
                unpromotedUids.push(keptUidStr);
              }
            }
            await sql`
              DELETE FROM ludy_mail.imap_duplicate_uid d
              USING ROWS FROM (pg_catalog.unnest(${unpromotedFolderIds}::uuid[]), pg_catalog.unnest(${unpromotedUids}::bigint[])) AS del(folder_id, uid)
              WHERE d.org_id = ${ctx.orgId}::uuid
                AND d.mailbox_id = ${mailbox.id}::uuid
                AND d.kept_folder_id = del.folder_id
                AND d.kept_uid = del.uid`.execute(ctx.trx);
          }

          const erasedToDetach = await sql<{
            id: string;
            thread_id: string;
            folder_id: string;
            provider_message_id: string | null;
            rfc_message_id: string | null;
            from_address: string | null;
            sent_at: Date | null;
            provider_uid: string | null;
          }>`
            SELECT m.id, m.thread_id, m.folder_id, m.provider_message_id, m.rfc_message_id,
                   m.from_address, m.sent_at, m.provider_uid::text AS provider_uid
            FROM ludy_mail.message m
            JOIN ROWS FROM (pg_catalog.unnest(${nonPromotedFolderIds}::uuid[]), pg_catalog.unnest(${nonPromotedUids}::bigint[])) AS del(folder_id, uid)
              ON m.folder_id = del.folder_id
             AND m.provider_uid = del.uid
            WHERE m.org_id = ${ctx.orgId}::uuid
              AND m.mailbox_id = ${mailbox.id}::uuid
              AND m.status <> 'draft'
              AND m.pii_erased_at IS NOT NULL`.execute(ctx.trx);
          if (erasedToDetach.rows.length > 0) {
            await detachErasedMessages(erasedToDetach.rows.map((r) => r.id));
            deleted += erasedToDetach.rows.length;
            for (const row of erasedToDetach.rows) {
              affectedThreads.add(row.thread_id);
              markPruneCandidate(row.thread_id, row.folder_id);
              pruneCustomIfAllGoneThreads.add(row.thread_id);
              recordRemovedImapRow(row);
            }
          }

          const removed = await sql<{
            thread_id: string;
            folder_id: string;
            provider_message_id: string | null;
            rfc_message_id: string | null;
            from_address: string | null;
            sent_at: Date | null;
            provider_uid: string | null;
          }>`
            DELETE FROM ludy_mail.message m
            USING ROWS FROM (pg_catalog.unnest(${nonPromotedFolderIds}::uuid[]), pg_catalog.unnest(${nonPromotedUids}::bigint[])) AS del(folder_id, uid)
            WHERE m.org_id = ${ctx.orgId}::uuid
              AND m.mailbox_id = ${mailbox.id}::uuid
              AND m.folder_id = del.folder_id
              AND m.provider_uid = del.uid
              AND m.status <> 'draft'
              AND m.pii_erased_at IS NULL
            RETURNING m.thread_id, m.folder_id, m.provider_message_id, m.rfc_message_id,
                      m.from_address, m.sent_at, m.provider_uid::text AS provider_uid`.execute(ctx.trx);
          deleted += removed.rows.length;
          for (const row of removed.rows) {
            affectedThreads.add(row.thread_id);
            markPruneCandidate(row.thread_id, row.folder_id);
            pruneCustomIfAllGoneThreads.add(row.thread_id);
            recordRemovedImapRow(row);
          }
        }
      }
    }

    // Remove custom folders (and their non-draft/non-in-flight messages) that disappeared from a complete
    // provider folder listing, e.g. a folder deleted or renamed in Outlook or IMAP (#13850).
    let prunedFolderCount = 0;
    if (input.pruneMissingCustomFolders === true && input.presentProviderFolderIds.length > 0) {
      const keepProviderIds = new Set<string>(input.presentProviderFolderIds);
      for (const f of input.folders) keepProviderIds.add(f.providerFolderId);
      for (const m of input.messages) {
        for (const pfid of m.providerFolderIds) keepProviderIds.add(pfid);
      }
      const missingFolders = await ctx.trx
        .selectFrom('ludy_mail.folder')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('kind', '=', 'custom')
        .where('provider_folder_id', 'not in', [...keepProviderIds])
        .execute();
      if (missingFolders.length > 0) {
        const missingFolderIds = missingFolders.map((f) => f.id);
        const missingFolderIdSet = new Set(missingFolderIds);
        // Promote kept messages that still have a surviving alias in a non-missing folder before deleting
        // the missing folder's rows, so renamed/deleted folders never lose surviving copies or PDPL flags.
        const crossFolderKept = await ctx.trx
          .selectFrom('ludy_mail.imap_duplicate_uid')
          .select(['kept_folder_id', 'kept_uid'])
          .distinct()
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('kept_folder_id', 'in', missingFolderIds)
          .where('folder_id', 'not in', missingFolderIds)
          .execute();
        for (const kept of crossFolderKept) {
          await promoteKeptUidToAlias({
            keptFolderId: kept.kept_folder_id,
            keptUidStr: kept.kept_uid,
            crossFolderOnly: true,
            excludeFolderIds: missingFolderIdSet,
          });
        }
        await ctx.trx
          .deleteFrom('ludy_mail.imap_duplicate_uid')
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where((eb) =>
            eb.or([
              eb('folder_id', 'in', missingFolderIds),
              eb('kept_folder_id', 'in', missingFolderIds),
            ]),
          )
          .execute();
        // Park detached PDPL erasure tombstones on a surviving mailbox folder (without inserting a
        // thread_folder placement) so deleting the empty custom folder never cascades away the tombstone.
        const fallbackFolderRes = await sql<{ id: string }>`
          SELECT f.id
          FROM ludy_mail.folder f
          WHERE f.org_id = ${ctx.orgId}::uuid
            AND f.mailbox_id = ${mailbox.id}::uuid
            AND f.id <> ALL(${missingFolderIds}::uuid[])
          ORDER BY
            CASE f.kind
              WHEN 'trash' THEN 1
              WHEN 'archive' THEN 2
              WHEN 'inbox' THEN 3
              WHEN 'sent' THEN 4
              ELSE 5
            END,
            f.sort_order ASC,
            f.id ASC
          LIMIT 1`.execute(ctx.trx);
        const fallbackFolderId = fallbackFolderRes.rows[0]?.id ?? null;

        const erasedInMissing = await ctx.trx
          .selectFrom('ludy_mail.message')
          .select([
            'id',
            'thread_id',
            'folder_id',
            'provider_message_id',
            'rfc_message_id',
            'from_address',
            'sent_at',
            'provider_uid',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('folder_id', 'in', missingFolderIds)
          .where('status', 'not in', ['draft', 'queued', 'sending', 'ambiguous'])
          .where('pii_erased_at', 'is not', null)
          .execute();
        if (erasedInMissing.length > 0) {
          await detachErasedMessages(
            erasedInMissing.map((r) => r.id),
            fallbackFolderId,
          );
          for (const row of erasedInMissing) {
            affectedThreads.add(row.thread_id);
            markPruneCandidate(row.thread_id, row.folder_id);
            pruneCustomIfAllGoneThreads.add(row.thread_id);
            if (row.provider_uid !== null || row.provider_message_id !== null) {
              deleted += 1;
              recordRemovedImapRow(row);
            }
          }
        }
        const removedFromFolders = await ctx.trx
          .deleteFrom('ludy_mail.message')
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('folder_id', 'in', missingFolderIds)
          .where('status', 'not in', ['draft', 'queued', 'sending', 'ambiguous'])
          .where('pii_erased_at', 'is', null)
          .returning(['thread_id', 'folder_id', 'provider_message_id', 'rfc_message_id', 'from_address', 'sent_at', 'provider_uid'])
          .execute();
        deleted += removedFromFolders.length;
        for (const row of removedFromFolders) {
          affectedThreads.add(row.thread_id);
          markPruneCandidate(row.thread_id, row.folder_id);
          pruneCustomIfAllGoneThreads.add(row.thread_id);
          recordRemovedImapRow(row);
        }
        const droppedTf = await sql<{ thread_id: string }>`
          DELETE FROM ludy_mail.thread_folder tf
          WHERE tf.org_id = ${ctx.orgId}::uuid
            AND tf.mailbox_id = ${mailbox.id}::uuid
            AND tf.folder_id = ANY(${missingFolderIds}::uuid[])
            AND NOT EXISTS (
              SELECT 1 FROM ludy_mail.message m
              WHERE m.org_id = tf.org_id
                AND m.mailbox_id = tf.mailbox_id
                AND m.folder_id = tf.folder_id
                AND m.thread_id = tf.thread_id
                AND ${NOT_DETACHED_TOMBSTONE_M}
            )
          RETURNING tf.thread_id`.execute(ctx.trx);
        const droppedTfThreadIds = [...new Set(droppedTf.rows.map((r) => r.thread_id))];
        if (droppedTfThreadIds.length > 0) {
          await restoreOrphanedThreadPlacements(droppedTfThreadIds);
          for (const tid of droppedTfThreadIds) affectedThreads.add(tid);
        }
        const deletedFolders = await sql<{ id: string }>`
          DELETE FROM ludy_mail.folder f
          WHERE f.org_id = ${ctx.orgId}::uuid
            AND f.mailbox_id = ${mailbox.id}::uuid
            AND f.id = ANY(${missingFolderIds}::uuid[])
            AND f.kind = 'custom'
            AND NOT EXISTS (
              SELECT 1 FROM ludy_mail.message m
              WHERE m.org_id = f.org_id
                AND m.mailbox_id = f.mailbox_id
                AND m.folder_id = f.id
            )
          RETURNING f.id`.execute(ctx.trx);
        prunedFolderCount = deletedFolders.rows.length;
        if (prunedFolderCount > 0) {
          const prunedIds = deletedFolders.rows.map((r) => r.id);
          const clearedPending = await sql<{ id: string }>`
            UPDATE ludy_mail.thread
            SET pending_move_folder_id = NULL,
                pending_move_gen = NULL,
                pending_move_at = NULL,
                pending_move_remove_labels = '{}'::text[],
                writeback_cursor_at = CASE WHEN pending_read IS NULL AND pending_flag IS NULL THEN NULL ELSE writeback_cursor_at END,
                writeback_cursor_id = CASE WHEN pending_read IS NULL AND pending_flag IS NULL THEN NULL ELSE writeback_cursor_id END,
                writeback_attempts = CASE WHEN pending_read IS NULL AND pending_flag IS NULL THEN 0 ELSE writeback_attempts END,
                writeback_next_attempt_at = CASE WHEN pending_read IS NULL AND pending_flag IS NULL THEN NULL ELSE writeback_next_attempt_at END,
                writeback_last_error = CASE WHEN (pending_read IS NULL AND pending_flag IS NULL) OR pg_catalog.starts_with(writeback_last_error, 'MAILBOX_WRITEBACK_UNLOCATED_MOVE_PAGE:') THEN NULL ELSE writeback_last_error END,
                updated_at = ${ctx.now}
            WHERE org_id = ${ctx.orgId}::uuid
              AND mailbox_id = ${mailbox.id}::uuid
              AND pending_move_folder_id = ANY(${prunedIds}::uuid[])
            RETURNING id`.execute(ctx.trx);
          for (const row of clearedPending.rows) {
            threadPendingCache.delete(row.id);
          }
        }
      }
    }

    let flagUpdated = 0;
    type ResolvedFlagTarget = { id: string; thread_id: string; created_at: Date; is_read: boolean };
    const toDate = (value: Date | string): Date => (value instanceof Date ? value : new Date(value));
    const uniqueProviderMsgIds = new Set<string>();
    const folderUidLookupKeys = new Map<string, { folderId: string; uidStr: string }>();
    for (const upd of input.flagUpdates) {
      if (upd.providerMessageId) {
        uniqueProviderMsgIds.add(upd.providerMessageId);
      } else if (
        upd.providerUid !== undefined &&
        upd.providerFolderId &&
        Number.isSafeInteger(upd.providerUid)
      ) {
        const fid = folderIdByProvider.get(upd.providerFolderId);
        if (fid) {
          const uidStr = String(upd.providerUid);
          folderUidLookupKeys.set(`${fid}:${uidStr}`, { folderId: fid, uidStr });
        }
      }
    }

    const msgByProviderMsgId = new Map<string, ResolvedFlagTarget>();
    if (uniqueProviderMsgIds.size > 0) {
      const rows = await ctx.trx
        .selectFrom('ludy_mail.message')
        .select(['id', 'thread_id', 'created_at', 'is_read', 'provider_message_id'])
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('provider_message_id', 'in', [...uniqueProviderMsgIds])
        .execute();
      for (const row of rows) {
        if (row.provider_message_id) {
          msgByProviderMsgId.set(row.provider_message_id, {
            id: row.id,
            thread_id: row.thread_id,
            created_at: toDate(row.created_at),
            is_read: row.is_read,
          });
        }
      }
    }

    const msgByFolderUid = new Map<string, ResolvedFlagTarget>();
    const aliasMsgByFolderUid = new Map<string, ResolvedFlagTarget>();
    if (folderUidLookupKeys.size > 0) {
      const allPairs = [...folderUidLookupKeys.values()];
      const pairFolderIds = allPairs.map((p) => p.folderId);
      const pairUids = allPairs.map((p) => p.uidStr);
      const directRows = await sql<{
        id: string;
        thread_id: string;
        created_at: Date | string;
        is_read: boolean;
        folder_id: string;
        provider_uid: string;
      }>`
        SELECT m.id,
               m.thread_id,
               m.created_at,
               m.is_read,
               m.folder_id,
               m.provider_uid::text AS provider_uid
        FROM ludy_mail.message m
        JOIN ROWS FROM (
          pg_catalog.unnest(${pairFolderIds}::uuid[]),
          pg_catalog.unnest(${pairUids}::bigint[])
        ) AS q(folder_id, uid)
          ON m.folder_id = q.folder_id
         AND m.provider_uid = q.uid
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.mailbox_id = ${mailbox.id}::uuid`.execute(ctx.trx);
      for (const row of directRows.rows) {
        msgByFolderUid.set(`${row.folder_id}:${row.provider_uid}`, {
          id: row.id,
          thread_id: row.thread_id,
          created_at: toDate(row.created_at),
          is_read: row.is_read,
        });
      }

      const missingPairs = allPairs.filter((p) => !msgByFolderUid.has(`${p.folderId}:${p.uidStr}`));
      if (missingPairs.length > 0) {
        const missFolderIds = missingPairs.map((p) => p.folderId);
        const missUids = missingPairs.map((p) => p.uidStr);
        const aliasRows = await sql<{
          alias_folder_id: string;
          alias_uid: string;
          id: string;
          thread_id: string;
          created_at: Date | string;
          is_read: boolean;
        }>`
          SELECT d.folder_id AS alias_folder_id,
                 d.duplicate_uid::text AS alias_uid,
                 m.id,
                 m.thread_id,
                 m.created_at,
                 m.is_read
          FROM ludy_mail.imap_duplicate_uid d
          JOIN ROWS FROM (
            pg_catalog.unnest(${missFolderIds}::uuid[]),
            pg_catalog.unnest(${missUids}::bigint[])
          ) AS q(folder_id, uid)
            ON d.folder_id = q.folder_id
           AND d.duplicate_uid = q.uid
          JOIN ludy_mail.message m
            ON m.org_id = d.org_id
           AND m.mailbox_id = d.mailbox_id
           AND m.folder_id = d.kept_folder_id
           AND m.provider_uid = d.kept_uid
          WHERE d.org_id = ${ctx.orgId}::uuid
            AND d.mailbox_id = ${mailbox.id}::uuid`.execute(ctx.trx);
        for (const row of aliasRows.rows) {
          aliasMsgByFolderUid.set(`${row.alias_folder_id}:${row.alias_uid}`, {
            id: row.id,
            thread_id: row.thread_id,
            created_at: toDate(row.created_at),
            is_read: row.is_read,
          });
        }
      }
    }

    const resolvedFlagUpdates: Array<{
      upd: (typeof input.flagUpdates)[number];
      target: ResolvedFlagTarget;
      resolvedViaDuplicateAlias: boolean;
    }> = [];
    for (const upd of input.flagUpdates) {
      let target: ResolvedFlagTarget | undefined;
      let resolvedViaDuplicateAlias = false;
      if (upd.providerMessageId) {
        target = msgByProviderMsgId.get(upd.providerMessageId);
      } else if (upd.providerUid !== undefined && upd.providerFolderId) {
        const fid = folderIdByProvider.get(upd.providerFolderId);
        if (fid) {
          const key = `${fid}:${upd.providerUid}`;
          target = msgByFolderUid.get(key);
          if (!target) {
            target = aliasMsgByFolderUid.get(key);
            if (target) resolvedViaDuplicateAlias = true;
          }
        }
      }
      if (!target) continue;
      resolvedFlagUpdates.push({ upd, target, resolvedViaDuplicateAlias });
    }

    // Batch-lock and load pending writeback flags plus current thread flags/labels in ascending ID order
    // (no N+1 reads, deterministic lock order, and skip no-op flag updates on baseline upgrade sweeps).
    const flagThreadIds = [...new Set(resolvedFlagUpdates.map((item) => item.target.thread_id))].sort();
    const threadFlagState = new Map<
      string,
      {
        initialIsFlagged: boolean;
        isFlagged: boolean;
        initialLabels: string[];
        labels: string[];
      }
    >();
    if (flagThreadIds.length > 0) {
      const lockedThreads = await ctx.trx
        .selectFrom('ludy_mail.thread')
        .select([
          'id',
          'pending_move_folder_id',
          'pending_move_at',
          'pending_read',
          'pending_read_at',
          'pending_flag',
          'is_flagged',
          'labels',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('id', 'in', flagThreadIds)
        .orderBy('id', 'asc')
        .forNoKeyUpdate()
        .execute();
      for (const row of lockedThreads) {
        threadPendingCache.set(row.id, {
          move: row.pending_move_folder_id != null,
          moveAt: row.pending_move_at ?? null,
          read: row.pending_read != null,
          readAt: row.pending_read_at ?? null,
          flag: row.pending_flag != null,
        });
        const rowLabels = row.labels ?? [];
        threadFlagState.set(row.id, {
          initialIsFlagged: row.is_flagged,
          isFlagged: row.is_flagged,
          initialLabels: rowLabels,
          labels: rowLabels,
        });
      }
    }

    const stringArraysEqual = (a: readonly string[], b: readonly string[]): boolean =>
      a.length === b.length && a.every((v, i) => v === b[i]);
    const initialMsgIsRead = new Map<string, boolean>();
    const desiredMsgIsRead = new Map<string, boolean>();

    for (const { upd, target, resolvedViaDuplicateAlias } of resolvedFlagUpdates) {
      const pendingState = threadPendingCache.get(target.thread_id) ?? {
        move: false,
        moveAt: null,
        read: false,
        readAt: null,
        flag: false,
      };
      const suppressReadForPending =
        pendingState.read && (pendingState.readAt === null || target.created_at <= pendingState.readAt);

      // On non-CONDSTORE servers, sweeps send absolute false values for untouched duplicate copies;
      // let only the kept UID clear is_read or is_flagged while allowing duplicates to set true (#13943).
      // Also preserve local pending writebacks so a stale sync never undoes an in-flight read/star/move (#13642).
      const nextIsRead =
        !suppressReadForPending && upd.isRead !== undefined && (!resolvedViaDuplicateAlias || upd.isRead)
          ? upd.isRead
          : undefined;
      const nextIsFlagged =
        !pendingState.flag && upd.isFlagged !== undefined && (!resolvedViaDuplicateAlias || upd.isFlagged)
          ? upd.isFlagged
          : undefined;

      if (!initialMsgIsRead.has(target.id)) {
        initialMsgIsRead.set(target.id, target.is_read);
      }

      let changed = false;
      if (nextIsRead !== undefined) {
        const currentIsRead = desiredMsgIsRead.get(target.id) ?? target.is_read;
        if (nextIsRead !== currentIsRead) {
          desiredMsgIsRead.set(target.id, nextIsRead);
          changed = true;
        }
      }

      const threadState = threadFlagState.get(target.thread_id);
      if (nextIsFlagged !== undefined && threadState && nextIsFlagged !== threadState.isFlagged) {
        threadState.isFlagged = nextIsFlagged;
        changed = true;
      }
      if (upd.labels !== undefined && threadState) {
        const nextLabels = upd.labels.slice(0, 50);
        if (!stringArraysEqual(nextLabels, threadState.labels)) {
          threadState.labels = nextLabels;
          changed = true;
        }
      }
      if (!pendingState.move && upd.providerFolderIds && upd.providerFolderIds.length > 0) {
        const newFolderIds: string[] = [];
        for (const pfid of upd.providerFolderIds) {
          newFolderIds.push(await resolveOrCreateFolderId(pfid));
        }
        // Update this message's primary folder, then compute the thread's folder union across sibling messages
        // so changing one message's labels never drops another message's folder (e.g. Sent or Drafts).
        await ctx.trx
          .updateTable('ludy_mail.message')
          .set({ folder_id: newFolderIds[0]!, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', target.id)
          .execute();

        const siblingFolders = await ctx.trx
          .selectFrom('ludy_mail.message')
          .select('folder_id')
          .distinct()
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('thread_id', '=', target.thread_id)
          .where('id', '<>', target.id)
          .where(NOT_DETACHED_TOMBSTONE)
          .execute();

        // A message keeps one folder only, so the other Gmail labels of its siblings are known from the thread alone:
        // they stay unless Gmail says they were taken off (#13992). Once every message in the thread is in Spam or
        // Trash, drop custom label placements so deleted/spam mail stays out of All mail and label folders (#13995).
        const allInSpamOrTrash =
          isSpamOrTrashKind(folderKindById.get(newFolderIds[0]!)) &&
          siblingFolders.every((r) => isSpamOrTrashKind(folderKindById.get(r.folder_id)));
        const keptLabelIds: string[] = [];
        if (upd.removedProviderFolderIds && siblingFolders.length > 0 && !allInSpamOrTrash) {
          const removedIds = resolveRemovedFolderIds(upd.removedProviderFolderIds, folderIdByProvider);
          const placements = await ctx.trx
            .selectFrom('ludy_mail.thread_folder')
            .select('folder_id')
            .where('org_id', '=', ctx.orgId)
            .where('mailbox_id', '=', mailbox.id)
            .where('thread_id', '=', target.thread_id)
            .execute();
          for (const { folder_id: fid } of placements) {
            if (folderKindById.get(fid) === 'custom' && !removedIds.has(fid)) keptLabelIds.push(fid);
          }
        }

        const unionFolderIds = [...new Set([...siblingFolders.map((r) => r.folder_id), ...newFolderIds, ...keptLabelIds])];
        const threadRowForTs = await ctx.trx
          .selectFrom('ludy_mail.thread')
          .select('last_message_at')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', target.thread_id)
          .executeTakeFirst();
        const threadTs = threadRowForTs?.last_message_at ?? ctx.now;

        await ctx.trx
          .deleteFrom('ludy_mail.thread_folder')
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('thread_id', '=', target.thread_id)
          .where('folder_id', 'not in', unionFolderIds)
          .execute();
        for (const fid of unionFolderIds) {
          await ctx.trx
            .insertInto('ludy_mail.thread_folder')
            .values({
              org_id: ctx.orgId,
              mailbox_id: mailbox.id,
              folder_id: fid,
              thread_id: target.thread_id,
              last_message_at: threadTs,
            })
            .onConflict((oc) => oc.columns(['org_id', 'mailbox_id', 'folder_id', 'thread_id']).doNothing())
            .execute();
        }
        changed = true;
      }
      if (changed) {
        affectedThreads.add(target.thread_id);
        flagUpdated += 1;
      }
    }

    const readTrueIds: string[] = [];
    const readFalseIds: string[] = [];
    for (const [msgId, desiredRead] of desiredMsgIsRead) {
      if (desiredRead === initialMsgIsRead.get(msgId)) continue;
      if (desiredRead) readTrueIds.push(msgId);
      else readFalseIds.push(msgId);
    }
    if (readTrueIds.length > 0) {
      readTrueIds.sort();
      await ctx.trx
        .updateTable('ludy_mail.message')
        .set({ is_read: true, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('id', 'in', readTrueIds)
        .execute();
    }
    if (readFalseIds.length > 0) {
      readFalseIds.sort();
      await ctx.trx
        .updateTable('ludy_mail.message')
        .set({ is_read: false, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', mailbox.id)
        .where('id', 'in', readFalseIds)
        .execute();
    }
    for (const [tid, st] of threadFlagState) {
      const flaggedDiff = st.isFlagged !== st.initialIsFlagged;
      const labelsDiff = !stringArraysEqual(st.labels, st.initialLabels);
      if (!flaggedDiff && !labelsDiff) continue;
      await ctx.trx
        .updateTable('ludy_mail.thread')
        .set({
          ...(flaggedDiff ? { is_flagged: st.isFlagged } : {}),
          ...(labelsDiff ? { labels: st.labels } : {}),
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', tid)
        .execute();
    }

    await flushRemovedImapThreadKeys();

    for (const { threadId, folderId } of candidatePruneFolders.values()) {
      const stillPresent = await sql<{ present: number }>`
        SELECT 1 AS present
        FROM ludy_mail.message m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.mailbox_id = ${mailbox.id}::uuid
          AND m.thread_id = ${threadId}::uuid
          AND m.folder_id = ${folderId}::uuid
          AND ${NOT_DETACHED_TOMBSTONE_M}
        UNION ALL
        SELECT 1 AS present
        FROM ludy_mail.imap_duplicate_uid d
        JOIN ludy_mail.message km
          ON km.org_id = d.org_id
         AND km.mailbox_id = d.mailbox_id
         AND km.folder_id = d.kept_folder_id
         AND km.provider_uid = d.kept_uid
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.mailbox_id = ${mailbox.id}::uuid
          AND d.folder_id = ${folderId}::uuid
          AND km.thread_id = ${threadId}::uuid
        LIMIT 1`.execute(ctx.trx);
      if (stillPresent.rows.length === 0) {
        await ctx.trx
          .deleteFrom('ludy_mail.thread_folder')
          .where('org_id', '=', ctx.orgId)
          .where('mailbox_id', '=', mailbox.id)
          .where('thread_id', '=', threadId)
          .where('folder_id', '=', folderId)
          .execute();
      }
    }
    if (candidatePruneFolders.size > 0) {
      const prunedThreadIds = [...new Set([...candidatePruneFolders.values()].map((c) => c.threadId))];
      await restoreOrphanedThreadPlacements(prunedThreadIds);
    }

    if (pruneCustomIfAllGoneThreads.size > 0) {
      await sql`
        DELETE FROM ludy_mail.thread_folder tf
        USING ludy_mail.folder f
        WHERE tf.org_id = ${ctx.orgId}::uuid
          AND tf.mailbox_id = ${mailbox.id}::uuid
          AND tf.thread_id = ANY(${[...pruneCustomIfAllGoneThreads]}::uuid[])
          AND f.org_id = tf.org_id
          AND f.mailbox_id = tf.mailbox_id
          AND f.id = tf.folder_id
          AND f.kind = 'custom'
          AND EXISTS (
            SELECT 1 FROM ludy_mail.message m
            WHERE m.org_id = tf.org_id
              AND m.mailbox_id = tf.mailbox_id
              AND m.thread_id = tf.thread_id
              AND ${NOT_DETACHED_TOMBSTONE_M}
          )
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_mail.message m
            JOIN ludy_mail.folder mf
              ON mf.org_id = m.org_id
             AND mf.mailbox_id = m.mailbox_id
             AND mf.id = m.folder_id
            WHERE m.org_id = tf.org_id
              AND m.mailbox_id = tf.mailbox_id
              AND m.thread_id = tf.thread_id
              AND ${NOT_DETACHED_TOMBSTONE_M}
              AND mf.kind NOT IN ('spam', 'trash')
          )`.execute(ctx.trx);
    }

    // A draft discarded in a shared mailbox can leave its thread behind (mail.draft.discard). Only the system sees every
    // draft, so it removes the ones that are really empty and reconciles any scrubbed thread whose sole remaining author
    // holds private draft(s) (or that still has non-private messages). Multi-author private-draft threads stay scrubbed
    // so RLS keeps every author's draft reachable without leaking metadata (#13741, #13744).
    const emptied = await sql<{ id: string }>`
      SELECT t.id
      FROM ludy_mail.folder f
      JOIN ludy_mail.thread_folder tf
        ON tf.org_id = f.org_id AND tf.mailbox_id = f.mailbox_id AND tf.folder_id = f.id
      JOIN ludy_mail.thread t
        ON t.org_id = tf.org_id AND t.mailbox_id = tf.mailbox_id AND t.id = tf.thread_id
      WHERE f.org_id = ${ctx.orgId}::uuid
        AND f.mailbox_id = ${mailbox.id}::uuid
        AND f.kind = 'drafts'
        AND t.message_count = 0
        AND (
          NOT EXISTS (
            SELECT 1 FROM ludy_mail.message m
            WHERE m.org_id = t.org_id AND m.mailbox_id = t.mailbox_id AND m.thread_id = t.id
              AND ${NOT_DETACHED_TOMBSTONE_M}
          )
          OR EXISTS (
            SELECT 1 FROM ludy_mail.message m
            WHERE m.org_id = t.org_id AND m.mailbox_id = t.mailbox_id AND m.thread_id = t.id
              AND ${NOT_DETACHED_TOMBSTONE_M}
              AND (m.status <> 'draft' OR m.draft_visibility = 'shared')
          )
          OR (
            (
              SELECT pg_catalog.count(DISTINCT m.draft_author_user_id)
              FROM ludy_mail.message m
              WHERE m.org_id = t.org_id AND m.mailbox_id = t.mailbox_id AND m.thread_id = t.id
                AND ${NOT_DETACHED_TOMBSTONE_M}
            ) = 1
            AND NOT EXISTS (
              SELECT 1 FROM ludy_mail.message m
              WHERE m.org_id = t.org_id AND m.mailbox_id = t.mailbox_id AND m.thread_id = t.id
                AND ${NOT_DETACHED_TOMBSTONE_M}
                AND m.draft_author_user_id IS NULL
            )
          )
        )
      LIMIT 50
      FOR UPDATE OF t SKIP LOCKED`.execute(ctx.trx);
    for (const row of emptied.rows) affectedThreads.add(row.id);

    for (const threadId of [...affectedThreads].sort()) {
      await recomputeThreadMetadata(ctx, mailbox.id, threadId);
    }
    if (affectedThreads.size > 0 || folderStructureChanged || prunedFolderCount > 0) {
      await refreshFolderUnreadCounts(ctx, mailbox.id);
    }

    // Preserve last_synced_at when mail.sync.apply is invoked solely to persist a rotated OAuth credential
    // (e.g. before rethrowing a transient sync failure or during mail-send), so failed mailboxes stay due
    // for sync instead of being pushed to the back of the sweep queue.
    const isCredentialOnlySave =
      input.refreshedCredential !== undefined &&
      input.folders.length === 0 &&
      input.messages.length === 0 &&
      input.deletedProviderMessageIds.length === 0 &&
      input.deletedProviderUids.length === 0 &&
      input.flagUpdates.length === 0 &&
      input.clearedDeltaFolderIds.length === 0 &&
      input.pruneMissingCustomFolders !== true &&
      input.nextCursor === undefined &&
      input.mailboxStatus === undefined;

    // Defer last_synced_at advancement on intermediate guarded flushes so the final chunk still matches
    // expectedLastSyncedAt and atomically advances cursor, folder delta links, and last_synced_at together.
    const isIntermediateGuardedFlush =
      input.expectedLastSyncedAt !== undefined && input.nextCursor === undefined && input.mailboxStatus === undefined;

    await ctx.trx
      .updateTable('ludy_mail.mailbox_account')
      .set({
        ...(input.nextCursor !== undefined ? { sync_cursor: input.nextCursor } : {}),
        ...(input.mailboxStatus !== undefined ? { status: input.mailboxStatus } : {}),
        ...(isCredentialOnlySave || isIntermediateGuardedFlush ? {} : { last_synced_at: ctx.now }),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', mailbox.id)
      .execute();

    // Release any held writeback leases atomically when transitioning a mailbox to needs_reauth
    // so pending changes flush immediately once the user reconnects instead of waiting up to 300s.
    if (input.mailboxStatus === 'needs_reauth') {
      await sql`
        WITH leased AS (
          SELECT id
          FROM ludy_mail.thread
          WHERE org_id = ${ctx.orgId}::uuid
            AND mailbox_id = ${mailbox.id}::uuid
            AND (
              pending_move_folder_id IS NOT NULL
              OR pending_read IS NOT NULL
              OR pending_flag IS NOT NULL
            )
            AND writeback_lease_until IS NOT NULL
          ORDER BY id ASC
          FOR NO KEY UPDATE
        )
        UPDATE ludy_mail.thread t
        SET writeback_lease_until = NULL,
            updated_at = ${ctx.now}
        FROM leased
        WHERE t.org_id = ${ctx.orgId}::uuid
          AND t.id = leased.id`.execute(ctx.trx);
    }

    const effectiveStatus = input.mailboxStatus ?? mailbox.status;
    if (mailbox.auto_ai_triage_enabled && effectiveStatus === 'active' && newlySyncedInboundThreads.size > 0) {
      let emitted = 0;
      for (const threadId of newlySyncedInboundThreads) {
        if (emitted >= MAX_TRIAGE_EMITS_PER_SYNC) break;
        await ctx.emit(MAIL_THREAD_TRIAGE_REQUESTED_EVENT, {
          mailboxId: mailbox.id,
          threadId,
        });
        emitted += 1;
      }
    }

    ctx.audit({
      mailboxId: mailbox.id,
      upserted,
      deleted,
      flagUpdated,
      status: effectiveStatus,
    });

    return { mailboxId: mailbox.id, upserted, deleted, flagUpdated };
  },
});

const MAX_WRITEBACK_ATTEMPTS = 12;
const WRITEBACK_LEASE_SECONDS = 300;
const WRITEBACK_MAX_MESSAGES_PER_THREAD = 500;
const UNLOCATED_MOVE_PAGE_MARKER_PREFIX = 'MAILBOX_WRITEBACK_UNLOCATED_MOVE_PAGE:';

function formatUnlocatedMovePageMarker(moveGen: number | string): string {
  return `${UNLOCATED_MOVE_PAGE_MARKER_PREFIX}${moveGen}`;
}

function hasUnlocatedMovePageMarker(lastError: string | null, moveGen: string | number | null): boolean {
  return moveGen != null && lastError === formatUnlocatedMovePageMarker(moveGen);
}

function sanitizeWritebackErrorCode(raw: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 128);
  if (cleaned.startsWith(UNLOCATED_MOVE_PAGE_MARKER_PREFIX)) {
    return 'MAILBOX_WRITEBACK_UNLOCATED_MOVE';
  }
  return cleaned.length > 0 ? cleaned : 'MAILBOX_WRITEBACK_FAILED';
}

type ClaimedWritebackThreadRow = {
  id: string;
  writeback_gen: string;
  provider_thread_id: string;
  pending_move_folder_id: string | null;
  pending_move_gen: string | null;
  pending_move_at: Date | null;
  pending_move_remove_labels: string[];
  target_folder_kind: string | null;
  target_provider_folder_id: string | null;
  pending_read: boolean | null;
  pending_read_gen: string | null;
  pending_read_at: Date | null;
  pending_flag: boolean | null;
  pending_flag_gen: string | null;
  writeback_cursor_at: Date | null;
  writeback_cursor_id: string | null;
  writeback_lease_until: Date | null;
  writeback_attempts: number;
  writeback_last_error: string | null;
};

export const mailSyncWritebackClaim = defineCommand({
  name: 'mail.sync.writeback_claim',
  input: zMailSyncWritebackPendingInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<MailSyncWritebackPendingView> => {
    requireSystemMailActor(ctx);
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
    const leaseUntil = new Date(ctx.now.getTime() + WRITEBACK_LEASE_SECONDS * 1000);

    const threads = await sql<ClaimedWritebackThreadRow>`
      WITH due AS (
        SELECT t.id
        FROM ludy_mail.thread t
        WHERE t.org_id = ${ctx.orgId}::uuid
          AND t.mailbox_id = ${input.mailboxId}::uuid
          AND (
            t.pending_move_folder_id IS NOT NULL
            OR t.pending_read IS NOT NULL
            OR t.pending_flag IS NOT NULL
          )
          AND (
            t.writeback_next_attempt_at IS NULL
            OR t.writeback_next_attempt_at <= ${ctx.now}::timestamptz
          )
          AND (
            t.writeback_lease_until IS NULL
            OR t.writeback_lease_until <= ${ctx.now}::timestamptz
          )
        ORDER BY t.writeback_next_attempt_at ASC NULLS FIRST, t.updated_at ASC, t.id ASC
        LIMIT ${limit}
        FOR NO KEY UPDATE SKIP LOCKED
      ),
      claimed AS (
        UPDATE ludy_mail.thread t
        SET writeback_lease_until = ${leaseUntil}::timestamptz
        FROM due
        WHERE t.org_id = ${ctx.orgId}::uuid
          AND t.mailbox_id = ${input.mailboxId}::uuid
          AND t.id = due.id
        RETURNING t.id,
                  t.writeback_gen::text AS writeback_gen,
                  t.provider_thread_id,
                  t.pending_move_folder_id,
                  t.pending_move_gen::text AS pending_move_gen,
                  t.pending_move_at,
                  t.pending_move_remove_labels,
                  t.pending_read,
                  t.pending_read_gen::text AS pending_read_gen,
                  t.pending_read_at,
                  t.pending_flag,
                  t.pending_flag_gen::text AS pending_flag_gen,
                  t.writeback_cursor_at,
                  t.writeback_cursor_id,
                  t.writeback_lease_until,
                  t.writeback_attempts,
                  t.writeback_last_error
      )
      SELECT c.*,
             f.kind AS target_folder_kind,
             f.provider_folder_id AS target_provider_folder_id
      FROM claimed c
      LEFT JOIN ludy_mail.folder f
        ON f.org_id = ${ctx.orgId}::uuid
       AND f.mailbox_id = ${input.mailboxId}::uuid
       AND f.id = c.pending_move_folder_id`.execute(ctx.trx);

    if (threads.rows.length === 0) {
      return zMailSyncWritebackPendingView.parse({ items: [] });
    }

    const items: MailSyncWritebackPendingView['items'] = [];
    for (const t of threads.rows) {
      let msgQuery = ctx.trx
        .selectFrom('ludy_mail.message as m')
        .innerJoin('ludy_mail.folder as f', (join) =>
          join
            .onRef('f.org_id', '=', 'm.org_id')
            .onRef('f.mailbox_id', '=', 'm.mailbox_id')
            .onRef('f.id', '=', 'm.folder_id'),
        )
        .select([
          'm.id',
          'm.folder_id',
          'f.kind as folder_kind',
          'f.provider_folder_id',
          'f.imap_uidvalidity',
          'm.provider_message_id',
          'm.provider_uid',
          'm.rfc_message_id',
          'm.created_at',
        ])
        .where('m.org_id', '=', ctx.orgId)
        .where('m.mailbox_id', '=', input.mailboxId)
        .where('m.thread_id', '=', t.id)
        .where('m.status', 'in', ['received', 'sent'])
        .where(NOT_DETACHED_TOMBSTONE_M);

      if (t.writeback_cursor_at !== null && t.writeback_cursor_id !== null) {
        msgQuery = msgQuery.where(
          sql<boolean>`(m.created_at, m.id) > (${t.writeback_cursor_at}::timestamptz, ${t.writeback_cursor_id}::uuid)`,
        );
      }

      const msgRows = await msgQuery
        .orderBy('m.created_at', 'asc')
        .orderBy('m.id', 'asc')
        .limit(WRITEBACK_MAX_MESSAGES_PER_THREAD + 1)
        .execute();

      const hasMoreMessages = msgRows.length > WRITEBACK_MAX_MESSAGES_PER_THREAD;
      const pageRows = hasMoreMessages ? msgRows.slice(0, WRITEBACK_MAX_MESSAGES_PER_THREAD) : msgRows;
      const lastPageRow = hasMoreMessages ? pageRows[pageRows.length - 1] : undefined;
      const nextMessageCursor = lastPageRow
        ? { createdAt: lastPageRow.created_at.toISOString(), id: lastPageRow.id }
        : null;

      // Load IMAP duplicate UID aliases for messages in this thread so read/flag writebacks
      // update duplicate copies too and non-CONDSTORE sweeps never re-enable stale flags.
      const uidPairs = pageRows
        .filter((m) => m.provider_uid != null)
        .map((m) => ({ folderId: m.folder_id, uid: String(m.provider_uid) }));
      const dupMap = new Map<string, Array<{ providerFolderId: string; uid: number; expectedUidvalidity: number | null }>>();
      if (uidPairs.length > 0 && (t.pending_read !== null || t.pending_flag !== null)) {
        const dupRows = await sql<{
          kept_folder_id: string;
          kept_uid: string;
          provider_folder_id: string;
          duplicate_uid: string;
          imap_uidvalidity: string | null;
        }>`
          SELECT d.kept_folder_id,
                 d.kept_uid::text AS kept_uid,
                 df.provider_folder_id,
                 d.duplicate_uid::text AS duplicate_uid,
                 df.imap_uidvalidity::text AS imap_uidvalidity
          FROM ludy_mail.imap_duplicate_uid d
          JOIN ROWS FROM (
            pg_catalog.unnest(${uidPairs.map((p) => p.folderId)}::uuid[]),
            pg_catalog.unnest(${uidPairs.map((p) => p.uid)}::bigint[])
          ) AS k(folder_id, uid)
            ON d.kept_folder_id = k.folder_id
           AND d.kept_uid = k.uid
          JOIN ludy_mail.folder df
            ON df.org_id = d.org_id
           AND df.mailbox_id = d.mailbox_id
           AND df.id = d.folder_id
          WHERE d.org_id = ${ctx.orgId}::uuid
            AND d.mailbox_id = ${input.mailboxId}::uuid`.execute(ctx.trx);
        for (const dup of dupRows.rows) {
          const dupUid = Number(dup.duplicate_uid);
          if (!Number.isSafeInteger(dupUid) || dupUid <= 0) continue;
          const dupUv = dup.imap_uidvalidity != null ? Number(dup.imap_uidvalidity) : null;
          const key = `${dup.kept_folder_id}:${dup.kept_uid}`;
          const list = dupMap.get(key) ?? [];
          if (list.length < 20) {
            list.push({
              providerFolderId: dup.provider_folder_id,
              uid: dupUid,
              expectedUidvalidity: dupUv !== null && Number.isSafeInteger(dupUv) ? dupUv : null,
            });
            dupMap.set(key, list);
          }
        }
      }

      const messages: MailSyncWritebackPendingView['items'][number]['messages'] = [];
      for (const m of pageRows) {
        const parsedUid = m.provider_uid != null ? Number(m.provider_uid) : null;
        const safeUid = parsedUid !== null && Number.isSafeInteger(parsedUid) && parsedUid > 0 ? parsedUid : null;
        if (m.provider_message_id === null && safeUid === null) continue;
        const parsedUv = m.imap_uidvalidity != null ? Number(m.imap_uidvalidity) : null;
        const eligibleForMove = t.pending_move_at === null || m.created_at <= t.pending_move_at;
        const eligibleForRead = t.pending_read_at === null || m.created_at <= t.pending_read_at;
        messages.push({
          messageId: m.id,
          folderId: m.folder_id,
          folderKind: m.folder_kind as MailFolderKind,
          providerFolderId: m.provider_folder_id,
          providerMessageId: m.provider_message_id,
          providerUid: safeUid,
          expectedUidvalidity: parsedUv !== null && Number.isSafeInteger(parsedUv) ? parsedUv : null,
          rfcMessageId: m.rfc_message_id ?? null,
          eligibleForMove,
          eligibleForRead,
          duplicateUids: safeUid !== null ? (dupMap.get(`${m.folder_id}:${safeUid}`) ?? []) : [],
        });
      }

      const hasPriorUnlocatedMove =
        t.writeback_cursor_at !== null &&
        t.writeback_cursor_id !== null &&
        hasUnlocatedMovePageMarker(t.writeback_last_error, t.pending_move_gen);

      items.push({
        threadId: t.id,
        writebackGen: Number(t.writeback_gen),
        claimedLeaseUntil: (t.writeback_lease_until instanceof Date ? t.writeback_lease_until : leaseUntil).toISOString(),
        providerThreadId: t.provider_thread_id,
        pendingMoveFolderId: t.pending_move_folder_id,
        pendingMoveGen: t.pending_move_gen != null ? Number(t.pending_move_gen) : null,
        targetFolderKind: (t.target_folder_kind as MailFolderKind | null) ?? null,
        targetProviderFolderId: t.target_provider_folder_id,
        targetFolderMissing: t.pending_move_folder_id !== null && t.target_provider_folder_id === null,
        removeProviderFolderIds: (t.pending_move_remove_labels ?? []).slice(0, 50),
        pendingRead: t.pending_read,
        pendingReadGen: t.pending_read_gen != null ? Number(t.pending_read_gen) : null,
        pendingFlag: t.pending_flag,
        pendingFlagGen: t.pending_flag_gen != null ? Number(t.pending_flag_gen) : null,
        attempts: t.writeback_attempts,
        hasMoreMessages,
        nextMessageCursor,
        ...(hasPriorUnlocatedMove ? { hasPriorUnlocatedMove: true } : {}),
        messages,
      });
    }

    return zMailSyncWritebackPendingView.parse({ items });
  },
});

export const mailSyncWritebackAck = defineCommand({
  name: 'mail.sync.writeback_ack',
  input: zMailSyncWritebackAckInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<MailSyncWritebackAckResult> => {
    requireSystemMailActor(ctx);

    if (input.refreshedCredential) {
      const tokenExpiresAt = input.refreshedCredential.tokenExpiresAt
        ? new Date(input.refreshedCredential.tokenExpiresAt)
        : null;
      await sql`
        SELECT ludy_mail.mailbox_credential_put(
          ${input.mailboxId}::uuid,
          ${input.refreshedCredential.keyId}::text,
          pg_catalog.decode(${input.refreshedCredential.envelope}, 'base64'),
          ${tokenExpiresAt}::timestamptz
        )`.execute(ctx.trx);
    }

    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select([
        'id',
        'provider_thread_id',
        'writeback_gen',
        'writeback_lease_until',
        'pending_move_folder_id',
        'pending_move_gen',
        'pending_read',
        'pending_read_gen',
        'pending_flag',
        'pending_flag_gen',
        'writeback_last_error',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', input.mailboxId)
      .where('id', '=', input.threadId)
      .forNoKeyUpdate()
      .executeTakeFirst();

    if (!thread) {
      return zMailSyncWritebackAckResult.parse({
        mailboxId: input.mailboxId,
        threadId: input.threadId,
        clearedMove: false,
        clearedRead: false,
        clearedFlag: false,
        updatedMessages: 0,
      });
    }

    const moveMatches =
      input.appliedMoveGen != null &&
      thread.pending_move_gen != null &&
      Number(thread.pending_move_gen) === input.appliedMoveGen;
    const readMatches =
      input.appliedReadGen != null &&
      thread.pending_read_gen != null &&
      Number(thread.pending_read_gen) === input.appliedReadGen;
    const flagMatches =
      input.appliedFlagGen != null &&
      thread.pending_flag_gen != null &&
      Number(thread.pending_flag_gen) === input.appliedFlagGen;

    let updatedMessages = 0;
    let threadProviderId = thread.provider_thread_id;
    // Always persist provider-confirmed message folder/ID/UID changes even if a newer user move superseded
    // appliedMoveGen, so the follow-up move uses the provider's current message ID and folder (#13642).
    if (input.movedFolderId && input.movedMessages.length > 0) {
      const targetFolder = await ctx.trx
        .selectFrom('ludy_mail.folder')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('mailbox_id', '=', input.mailboxId)
        .where('id', '=', input.movedFolderId)
        .executeTakeFirst();

      if (targetFolder) {
        for (const moved of input.movedMessages) {
          const existing = await ctx.trx
            .selectFrom('ludy_mail.message')
            .select(['id', 'folder_id', 'provider_message_id', 'provider_uid', 'rfc_message_id', 'from_address'])
            .where('org_id', '=', ctx.orgId)
            .where('mailbox_id', '=', input.mailboxId)
            .where('thread_id', '=', input.threadId)
            .where('id', '=', moved.messageId)
            .executeTakeFirst();
          if (!existing) continue;

          // Never pair a stale IMAP source UID with a different folder's UIDVALIDITY (#13642).
          if (
            existing.provider_uid != null &&
            existing.folder_id !== targetFolder.id &&
            (moved.providerUid === undefined || moved.providerUid === null)
          ) {
            continue;
          }

          const patch: {
            folder_id: string;
            provider_message_id?: string;
            provider_uid?: string | null;
            updated_at: Date;
          } = {
            folder_id: targetFolder.id,
            updated_at: ctx.now,
          };

          if (moved.providerMessageId !== undefined && moved.providerMessageId !== existing.provider_message_id) {
            const conflict = await ctx.trx
              .selectFrom('ludy_mail.message')
              .select('id')
              .where('org_id', '=', ctx.orgId)
              .where('mailbox_id', '=', input.mailboxId)
              .where('provider_message_id', '=', moved.providerMessageId)
              .where('id', '<>', existing.id)
              .executeTakeFirst();
            if (!conflict) {
              patch.provider_message_id = moved.providerMessageId;
            }
          }

          if (moved.providerUid !== undefined) {
            if (moved.providerUid === null) {
              patch.provider_uid = null;
            } else {
              const nextUidStr = String(moved.providerUid);
              const conflict = await ctx.trx
                .selectFrom('ludy_mail.message')
                .select('id')
                .where('org_id', '=', ctx.orgId)
                .where('mailbox_id', '=', input.mailboxId)
                .where('folder_id', '=', targetFolder.id)
                .where('provider_uid', '=', nextUidStr)
                .where('id', '<>', existing.id)
                .executeTakeFirst();
              // Another worker's sync already imported the moved message at the destination UID:
              // skip mutating this row to avoid creating a NULL-UID duplicate; next sync reconciles (#13642).
              if (conflict) continue;
              patch.provider_uid = nextUidStr;
            }
          }

          await ctx.trx
            .updateTable('ludy_mail.message')
            .set(patch)
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existing.id)
            .execute();

          // Rekey single-root IMAP threads when the root message moves so the next folder sync keeps
          // the moved message attached to the same thread (preserving CRM/task links and AI data) (#13642).
          if (
            patch.provider_message_id &&
            existing.provider_message_id &&
            threadProviderId.startsWith('imap:') &&
            threadProviderId === existing.provider_message_id
          ) {
            const nextThreadKey =
              existing.rfc_message_id && existing.from_address
                ? imapMovedThreadKey(existing.rfc_message_id, existing.from_address)
                : patch.provider_message_id.slice(0, 256);
            if (nextThreadKey !== threadProviderId) {
              const rekeyed = await sql<{ id: string }>`
                UPDATE ludy_mail.thread t
                SET provider_thread_id = ${nextThreadKey},
                    updated_at = ${ctx.now}
                WHERE t.org_id = ${ctx.orgId}::uuid
                  AND t.mailbox_id = ${input.mailboxId}::uuid
                  AND t.id = ${input.threadId}::uuid
                  AND t.provider_thread_id = ${threadProviderId}
                  AND NOT EXISTS (
                    SELECT 1 FROM ludy_mail.thread t2
                    WHERE t2.org_id = t.org_id
                      AND t2.mailbox_id = t.mailbox_id
                      AND t2.provider_thread_id = ${nextThreadKey}
                  )
                RETURNING t.id`.execute(ctx.trx);
              if (rekeyed.rows.length > 0) {
                threadProviderId = nextThreadKey;
              }
            }
          }

          if (
            existing.provider_uid != null &&
            patch.provider_uid != null &&
            (existing.folder_id !== targetFolder.id || existing.provider_uid !== patch.provider_uid)
          ) {
            await ctx.trx
              .deleteFrom('ludy_mail.imap_duplicate_uid')
              .where('org_id', '=', ctx.orgId)
              .where('mailbox_id', '=', input.mailboxId)
              .where('folder_id', '=', targetFolder.id)
              .where('duplicate_uid', '=', patch.provider_uid)
              .execute();
            await ctx.trx
              .updateTable('ludy_mail.imap_duplicate_uid')
              .set({
                kept_folder_id: targetFolder.id,
                kept_uid: patch.provider_uid,
                updated_at: ctx.now,
              })
              .where('org_id', '=', ctx.orgId)
              .where('mailbox_id', '=', input.mailboxId)
              .where('kept_folder_id', '=', existing.folder_id)
              .where('kept_uid', '=', existing.provider_uid)
              .execute();
          }

          updatedMessages += 1;
        }
      }
    }

    const nextPendingMove = moveMatches ? null : thread.pending_move_folder_id;
    const nextPendingRead = readMatches ? null : thread.pending_read;
    const nextPendingFlag = flagMatches ? null : thread.pending_flag;
    const allCleared = nextPendingMove === null && nextPendingRead === null && nextPendingFlag === null;

    const genStillCurrent =
      input.expectedWritebackGen == null || Number(thread.writeback_gen) === input.expectedWritebackGen;
    const leaseStillOwned =
      input.claimedLeaseUntil != null && thread.writeback_lease_until != null
        ? thread.writeback_lease_until.getTime() === Date.parse(input.claimedLeaseUntil)
        : genStillCurrent;
    const canMutatePagination = genStillCurrent && leaseStillOwned;
    const nextCursorPatch =
      canMutatePagination && input.nextMessageCursor !== undefined
        ? {
            writeback_cursor_at: input.nextMessageCursor ? new Date(input.nextMessageCursor.createdAt) : null,
            writeback_cursor_id: input.nextMessageCursor ? input.nextMessageCursor.id : null,
          }
        : {};
    const unlocatedMoveGenToPersist =
      canMutatePagination &&
      !moveMatches &&
      input.nextMessageCursor != null &&
      input.unlocatedMoveGen != null &&
      thread.pending_move_gen != null &&
      Number(thread.pending_move_gen) === input.unlocatedMoveGen
        ? input.unlocatedMoveGen
        : null;
    const hasExistingPageMarker =
      thread.writeback_last_error != null &&
      thread.writeback_last_error.startsWith(UNLOCATED_MOVE_PAGE_MARKER_PREFIX);
    const nextUnlocatedMarkerPatch =
      unlocatedMoveGenToPersist !== null
        ? { writeback_last_error: formatUnlocatedMovePageMarker(unlocatedMoveGenToPersist) }
        : (canMutatePagination &&
              (input.nextMessageCursor === null || input.unlocatedMoveGen === null) &&
              hasExistingPageMarker) ||
            (moveMatches && hasExistingPageMarker)
          ? { writeback_last_error: null }
          : {};

    if (moveMatches || readMatches || flagMatches) {
      await ctx.trx
        .updateTable('ludy_mail.thread')
        .set({
          ...(moveMatches
            ? {
                pending_move_folder_id: null,
                pending_move_gen: null,
                pending_move_at: null,
                pending_move_remove_labels: [],
              }
            : {}),
          ...(readMatches ? { pending_read: null, pending_read_gen: null, pending_read_at: null } : {}),
          ...(flagMatches ? { pending_flag: null, pending_flag_gen: null } : {}),
          ...nextCursorPatch,
          ...nextUnlocatedMarkerPatch,
          ...(leaseStillOwned ? { writeback_lease_until: null } : {}),
          ...(allCleared
            ? {
                writeback_cursor_at: null,
                writeback_cursor_id: null,
                writeback_attempts: 0,
                writeback_next_attempt_at: null,
                writeback_last_error: null,
              }
            : {}),
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.threadId)
        .execute();
    } else if (leaseStillOwned) {
      await ctx.trx
        .updateTable('ludy_mail.thread')
        .set({
          ...nextCursorPatch,
          ...nextUnlocatedMarkerPatch,
          ...(leaseStillOwned ? { writeback_lease_until: null } : {}),
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.threadId)
        .execute();
    }

    return zMailSyncWritebackAckResult.parse({
      mailboxId: input.mailboxId,
      threadId: input.threadId,
      clearedMove: moveMatches,
      clearedRead: readMatches,
      clearedFlag: flagMatches,
      updatedMessages,
    });
  },
});

export const mailSyncWritebackFail = defineCommand({
  name: 'mail.sync.writeback_fail',
  input: zMailSyncWritebackFailInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<MailSyncWritebackFailResult> => {
    requireSystemMailActor(ctx);

    if (input.refreshedCredential) {
      const tokenExpiresAt = input.refreshedCredential.tokenExpiresAt
        ? new Date(input.refreshedCredential.tokenExpiresAt)
        : null;
      await sql`
        SELECT ludy_mail.mailbox_credential_put(
          ${input.mailboxId}::uuid,
          ${input.refreshedCredential.keyId}::text,
          pg_catalog.decode(${input.refreshedCredential.envelope}, 'base64'),
          ${tokenExpiresAt}::timestamptz
        )`.execute(ctx.trx);
    }

    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select([
        'id',
        'writeback_gen',
        'writeback_lease_until',
        'pending_move_folder_id',
        'pending_move_gen',
        'pending_read',
        'pending_read_gen',
        'pending_flag',
        'pending_flag_gen',
        'writeback_attempts',
        'writeback_cursor_at',
        'writeback_cursor_id',
        'writeback_last_error',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', input.mailboxId)
      .where('id', '=', input.threadId)
      .forNoKeyUpdate()
      .executeTakeFirst();

    if (!thread) {
      return zMailSyncWritebackFailResult.parse({
        mailboxId: input.mailboxId,
        threadId: input.threadId,
        attempts: 0,
        gaveUp: false,
        nextAttemptAt: null,
      });
    }

    // Never let a late failure from an expired claim wipe another worker's active lease or backoff state.
    if (
      input.claimedLeaseUntil != null &&
      thread.writeback_lease_until != null &&
      thread.writeback_lease_until.getTime() !== Date.parse(input.claimedLeaseUntil)
    ) {
      return zMailSyncWritebackFailResult.parse({
        mailboxId: input.mailboxId,
        threadId: input.threadId,
        attempts: thread.writeback_attempts,
        gaveUp: false,
        nextAttemptAt: null,
      });
    }

    const attempts = thread.writeback_attempts + 1;
    const errorCode = sanitizeWritebackErrorCode(input.errorCode);
    const giveUp = input.permanent === true || attempts >= MAX_WRITEBACK_ATTEMPTS;

    const clearMove =
      giveUp &&
      input.appliedMoveGen != null &&
      thread.pending_move_gen != null &&
      Number(thread.pending_move_gen) === input.appliedMoveGen;
    const clearRead =
      giveUp &&
      input.appliedReadGen != null &&
      thread.pending_read_gen != null &&
      Number(thread.pending_read_gen) === input.appliedReadGen;
    const clearFlag =
      giveUp &&
      input.appliedFlagGen != null &&
      thread.pending_flag_gen != null &&
      Number(thread.pending_flag_gen) === input.appliedFlagGen;

    const stillPending =
      (clearMove ? null : thread.pending_move_folder_id) !== null ||
      (clearRead ? null : thread.pending_read) !== null ||
      (clearFlag ? null : thread.pending_flag) !== null;

    const clearedAny = clearMove || clearRead || clearFlag;
    const nextAttempts = (giveUp && !stillPending) || clearedAny ? 0 : attempts;
    const backoffSeconds = Math.min(30 * 2 ** Math.min(attempts - 1, 10), 3600);
    const nextAttemptAt =
      stillPending && !giveUp
        ? new Date(ctx.now.getTime() + backoffSeconds * 1000)
        : stillPending
          ? new Date(ctx.now.getTime() + (clearedAny ? 60_000 : backoffSeconds * 1000))
          : null;

    // If an earlier page recorded an unlocated move marker and a later page now fails (or the move gives up
    // with nothing else pending), rewind the pagination cursor atomically so retries re-verify earlier pages
    // instead of resuming past page 1 once writeback_last_error is overwritten (#14447).
    const rewindCursorForPriorUnlocated =
      (thread.writeback_cursor_at !== null || thread.writeback_cursor_id !== null) &&
      (hasUnlocatedMovePageMarker(thread.writeback_last_error, thread.pending_move_gen) ||
        (clearMove && !stillPending));

    await ctx.trx
      .updateTable('ludy_mail.thread')
      .set({
        ...(clearMove
          ? {
              pending_move_folder_id: null,
              pending_move_gen: null,
              pending_move_at: null,
              pending_move_remove_labels: [],
            }
          : {}),
        ...(clearRead ? { pending_read: null, pending_read_gen: null, pending_read_at: null } : {}),
        ...(clearFlag ? { pending_flag: null, pending_flag_gen: null } : {}),
        ...(rewindCursorForPriorUnlocated
          ? { writeback_cursor_at: null, writeback_cursor_id: null }
          : {}),
        writeback_lease_until: null,
        writeback_attempts: nextAttempts,
        writeback_next_attempt_at: nextAttemptAt,
        writeback_last_error: errorCode,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .execute();

    return zMailSyncWritebackFailResult.parse({
      mailboxId: input.mailboxId,
      threadId: input.threadId,
      attempts: nextAttempts,
      gaveUp: giveUp,
      nextAttemptAt: nextAttemptAt ? nextAttemptAt.toISOString() : null,
    });
  },
});

export const syncQueries = [mailSyncImapState, mailSyncOutlookState] as const;
export const syncCommands = [
  mailMailboxSyncNow,
  mailSyncApply,
  mailSyncWritebackClaim,
  mailSyncWritebackAck,
  mailSyncWritebackFail,
] as const;
