// SPDX-License-Identifier: AGPL-3.0-only
// Self-only user profile avatar commands and org-scoped member avatar query (#13783).
// Avatars are stored as isolated 'user_avatar' rows in ludy_kernel.file (never raw bytes in user_account,
// never sent to Finance extraction) and referenced from ludy_kernel.tenant_member.avatar_file_id with a
// composite FK (org_id, avatar_file_id) -> ludy_kernel.file (org_id, id).
import { sql } from 'kysely';
import { z } from 'zod';
import { MAX_USER_AVATAR_BYTES, USER_AVATAR_TYPES, zId } from '@ludy/kernel-contract';
import {
  DomainError,
  GENERATION_PATTERN,
  contentGeneration,
  defineCommand,
  defineQuery,
  fileKey,
  type CommandContext,
} from '@ludy/kernel-runtime';
import { acquireAdvisoryXactLock, advisoryLockKey } from './advisory-lock.ts';
import { releaseOrgStorageReservation } from './billing-quotas.ts';
import {
  DEFAULT_UPLOAD_BYTES_PER_DAY,
  admitOrgUploadBytes,
  type AdmitUploadOptions,
} from './usage-limits.ts';

const ALL_ROLES = ['owner', 'admin', 'member', 'viewer'] as const;

export const zSetMyAvatarInput = z.strictObject({
  filename: z.string().min(1).max(255),
  contentType: z.enum(USER_AVATAR_TYPES),
  sizeBytes: z.number().int().min(1).max(MAX_USER_AVATAR_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  storageKey: z.string().min(1),
  generation: z.string().regex(GENERATION_PATTERN),
  imageWidth: z.number().int().min(1).max(100_000).optional(),
  imageHeight: z.number().int().min(1).max(100_000).optional(),
});
export type SetMyAvatarInput = z.infer<typeof zSetMyAvatarInput>;

export interface MemberAvatarFile {
  userId: string;
  fileId: string;
  filename: string;
  contentType: string;
  storageKey: string;
  generation: string | null;
  sha256: string;
  sizeBytes: string;
}

export function admitAvatarUploadCommand(
  limitBytes: string = DEFAULT_UPLOAD_BYTES_PER_DAY,
  options?: AdmitUploadOptions,
) {
  if (!/^[1-9]\d{0,13}$/.test(limitBytes)) {
    throw new Error('the upload limit must be a whole number of bytes of at most 14 digits');
  }
  return defineCommand({
    name: 'kernel.member.avatar.admit',
    input: z.strictObject({
      sizeBytes: z.number().int().min(1).max(MAX_USER_AVATAR_BYTES),
      sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    }),
    risk: 'R1',
    sideEffect: 'internal',
    access: [...ALL_ROLES],
    handler: async (ctx, input): Promise<{ counted: boolean }> => {
      if (ctx.actor.type !== 'user') {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới tải lên ảnh đại diện cá nhân');
      }
      if (ctx.actor.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
          rule: 'extension_scope',
        });
      }
      return admitOrgUploadBytes(ctx, input, limitBytes, options);
    },
  });
}

export const admitAvatarUpload = admitAvatarUploadCommand();

// Deletes a superseded user_avatar row from ludy_kernel.file once no longer referenced, matching the
// zero-migration unlinkPosPreviewFileIfUnreferenced pattern (packages/kernel/src/channels.ts).
// Deleting the row frees org_active_storage_bytes() immediately and lets sweepOrgOrphanBlobs remove
// the unreferenced org/<org_id>/<sha256> blob after ORG_ORPHAN_MAX_AGE_HOURS via org_referenced_blobs.
// (original_deleted_at is worker/system-only under file_original_guard.)
async function reclaimSupersededAvatarFile(
  trx: CommandContext['trx'],
  orgId: string,
  userId: string,
  previousFileId: string,
): Promise<boolean> {
  await sql`SAVEPOINT avatar_file_reclaim`.execute(trx);
  try {
    const locked = await sql<{ id: string }>`
      SELECT f.id
        FROM ludy_kernel.file f
       WHERE f.org_id = ${orgId}::uuid
         AND f.id = ${previousFileId}::uuid
         AND f.source = 'user_avatar'
         AND f.created_by = ${userId}::uuid
         AND f.held_until IS NULL
         AND f.erased_at IS NULL
         AND f.inbound_message_id IS NULL
         AND f.promoted_at IS NULL
         AND f.upload_entity_id IS NULL
         AND NOT EXISTS (
           SELECT 1
             FROM ludy_kernel.tenant_member m
            WHERE m.org_id = f.org_id
              AND m.avatar_file_id = f.id
         )
         AND NOT EXISTS (
           SELECT 1
             FROM ludy_kernel.extraction x
            WHERE x.org_id = f.org_id
              AND x.file_id = f.id
         )
         FOR UPDATE OF f SKIP LOCKED
    `.execute(trx);
    const row = locked.rows[0];
    if (!row) {
      await sql`RELEASE SAVEPOINT avatar_file_reclaim`.execute(trx);
      return false;
    }
    // Check ludy_notes.link via SECURITY DEFINER helper after holding FOR UPDATE on ludy_kernel.file
    // so concurrent FK checks (FOR KEY SHARE) serialize and legacy note/todo links (including private
    // notes/todos and shared notes invisible to viewers or limited-LE members) are never cascade-deleted (#14406).
    const linked = await sql<{ has_link: boolean }>`
      SELECT ludy_notes.file_has_link(${row.id}::uuid) AS has_link
    `.execute(trx);
    if (linked.rows[0]?.has_link !== false) {
      await sql`RELEASE SAVEPOINT avatar_file_reclaim`.execute(trx);
      return false;
    }
    const deleted = await sql<{ id: string }>`
      DELETE FROM ludy_kernel.file f
       WHERE f.org_id = ${orgId}::uuid
         AND f.id = ${row.id}::uuid
         AND f.source = 'user_avatar'
         AND f.created_by = ${userId}::uuid
         AND f.held_until IS NULL
         AND f.erased_at IS NULL
         AND f.inbound_message_id IS NULL
         AND f.promoted_at IS NULL
         AND f.upload_entity_id IS NULL
         AND NOT EXISTS (
           SELECT 1
             FROM ludy_kernel.tenant_member m
            WHERE m.org_id = f.org_id
              AND m.avatar_file_id = f.id
         )
         AND NOT EXISTS (
           SELECT 1
             FROM ludy_kernel.extraction x
            WHERE x.org_id = f.org_id
              AND x.file_id = f.id
         )
       RETURNING f.id
    `.execute(trx);
    await sql`RELEASE SAVEPOINT avatar_file_reclaim`.execute(trx);
    return deleted.rows.length > 0;
  } catch (error) {
    try {
      await sql`ROLLBACK TO SAVEPOINT avatar_file_reclaim`.execute(trx);
      await sql`RELEASE SAVEPOINT avatar_file_reclaim`.execute(trx);
    } catch {
      // Ignore savepoint cleanup errors so fatal connection errors are never masked.
    }
    // Keep the row intact if another table still holds a RESTRICT/NO ACTION FK to it.
    if ((error as { code?: string } | null)?.code === '23503') {
      return false;
    }
    throw error;
  }
}

export const setMyAvatar = defineCommand({
  name: 'kernel.member.avatar.set',
  input: zSetMyAvatarInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: [...ALL_ROLES],
  handler: async (ctx, input): Promise<{ userId: string; avatarFileId: string }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới cập nhật được ảnh đại diện cá nhân');
    }
    if (ctx.actor.extension) {
      throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
        rule: 'extension_scope',
      });
    }
    if (input.storageKey !== fileKey(ctx.orgId, input.sha256)) {
      throw new DomainError('INVALID_STORAGE_KEY', 400, 'Khóa lưu trữ không hợp lệ');
    }
    if (input.generation.startsWith('content:') && input.generation !== contentGeneration(input.sha256)) {
      throw new DomainError('INVALID_GENERATION', 400, 'Phiên bản lưu trữ không khớp nội dung tệp');
    }

    const userId = ctx.actor.userId;
    await acquireAdvisoryXactLock(
      ctx.trx,
      advisoryLockKey('ludy.user_avatar', ctx.orgId.toLowerCase(), userId.toLowerCase()),
    );
    const inserted = await ctx.trx
      .insertInto('ludy_kernel.file')
      .values({
        org_id: ctx.orgId,
        sha256: input.sha256,
        storage_key: input.storageKey,
        generation: input.generation,
        filename: input.filename,
        content_type: input.contentType,
        size_bytes: String(input.sizeBytes),
        source: 'user_avatar',
        ...(input.imageWidth !== undefined && input.imageHeight !== undefined
          ? { image_width: input.imageWidth, image_height: input.imageHeight }
          : {}),
        created_by: userId,
      })
      .onConflict((oc) => oc.columns(['org_id', 'sha256']).doNothing())
      .returning('id')
      .executeTakeFirst();

    await releaseOrgStorageReservation(ctx.trx, ctx.orgId, input.sha256);

    let fileId: string;
    if (inserted) {
      fileId = inserted.id;
    } else {
      const existing = await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select(['id', 'source', 'created_by', 'content_type', 'size_bytes', 'erased_at'])
        .where('org_id', '=', ctx.orgId)
        .where('sha256', '=', input.sha256)
        .forUpdate()
        .executeTakeFirst();

      if (!existing) {
        throw new DomainError(
          'CONFLICT',
          409,
          'Tệp ảnh vừa được thay đổi; hãy thử tải lại ảnh đại diện',
        );
      }

      if (existing.source !== 'user_avatar' || existing.erased_at !== null || existing.created_by !== userId) {
        throw new DomainError(
          'FILE_SOURCE_CONFLICT',
          409,
          'Tệp này đã tồn tại với mục đích khác hoặc thuộc tài khoản khác; hãy chọn ảnh khác',
        );
      }
      if (!(USER_AVATAR_TYPES as readonly string[]).includes(existing.content_type)) {
        throw new DomainError('AVATAR_INVALID_TYPE', 415, 'Ảnh đại diện chỉ nhận tệp JPG, PNG hoặc WebP');
      }
      const existingSize = Number(existing.size_bytes);
      if (!Number.isSafeInteger(existingSize) || existingSize < 1 || existingSize > MAX_USER_AVATAR_BYTES) {
        throw new DomainError('AVATAR_TOO_LARGE', 413, 'Ảnh đại diện vượt quá 2 MB');
      }
      fileId = existing.id;
    }

    const member = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['avatar_file_id'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .forUpdate()
      .executeTakeFirst();

    if (!member) {
      throw new DomainError('NOT_A_MEMBER', 403, 'Bạn không phải thành viên của tổ chức này');
    }

    await ctx.trx
      .updateTable('ludy_kernel.tenant_member')
      .set({ avatar_file_id: fileId })
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .execute();

    const previousFileId = member.avatar_file_id;
    let previousFileReclaimed = false;
    if (previousFileId !== null && previousFileId !== fileId) {
      previousFileReclaimed = await reclaimSupersededAvatarFile(ctx.trx, ctx.orgId, userId, previousFileId);
    }

    ctx.audit({
      target_user: userId,
      previous_file_id: previousFileId,
      file_id: fileId,
      ...(previousFileId !== null && previousFileId !== fileId
        ? { previous_file_reclaimed: previousFileReclaimed }
        : {}),
    });
    return { userId, avatarFileId: fileId };
  },
});

export const clearMyAvatar = defineCommand({
  name: 'kernel.member.avatar.clear',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: [...ALL_ROLES],
  handler: async (ctx): Promise<{ userId: string; avatarFileId: null }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới gỡ được ảnh đại diện cá nhân');
    }
    if (ctx.actor.extension) {
      throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
        rule: 'extension_scope',
      });
    }

    const userId = ctx.actor.userId;
    await acquireAdvisoryXactLock(
      ctx.trx,
      advisoryLockKey('ludy.user_avatar', ctx.orgId.toLowerCase(), userId.toLowerCase()),
    );
    const member = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['avatar_file_id'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .forUpdate()
      .executeTakeFirst();

    if (!member) {
      throw new DomainError('NOT_A_MEMBER', 403, 'Bạn không phải thành viên của tổ chức này');
    }

    const previousFileId = member.avatar_file_id;
    let previousFileReclaimed = false;
    if (previousFileId !== null) {
      await ctx.trx
        .updateTable('ludy_kernel.tenant_member')
        .set({ avatar_file_id: null })
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', userId)
        .execute();
      previousFileReclaimed = await reclaimSupersededAvatarFile(ctx.trx, ctx.orgId, userId, previousFileId);
    }

    ctx.audit({
      target_user: userId,
      previous_file_id: previousFileId,
      changed: previousFileId !== null,
      ...(previousFileId !== null ? { previous_file_reclaimed: previousFileReclaimed } : {}),
    });
    return { userId, avatarFileId: null };
  },
});

export const memberAvatarGet = defineQuery({
  name: 'kernel.member.avatar.get',
  input: z.strictObject({ userId: zId }),
  access: [...ALL_ROLES],
  handler: async (ctx, input): Promise<MemberAvatarFile> => {
    const member = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['user_id', 'avatar_file_id'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', input.userId)
      .executeTakeFirst();

    if (!member || !member.avatar_file_id) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy ảnh đại diện');
    }

    const file = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'filename', 'content_type', 'storage_key', 'generation', 'sha256', 'size_bytes', 'source', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', member.avatar_file_id)
      .executeTakeFirst();

    if (!file || file.source !== 'user_avatar' || file.erased_at !== null) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy ảnh đại diện');
    }

    return {
      userId: member.user_id,
      fileId: file.id,
      filename: file.filename,
      contentType: file.content_type,
      storageKey: file.storage_key,
      generation: file.generation,
      sha256: file.sha256,
      sizeBytes: file.size_bytes,
    };
  },
});

export const userAvatarCommands = [setMyAvatar, clearMyAvatar];
export const userAvatarQueries = [memberAvatarGet];
