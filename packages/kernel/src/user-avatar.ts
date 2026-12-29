// SPDX-License-Identifier: AGPL-3.0-only
// Self-only user profile avatar commands and org-scoped member avatar query (#13783).
// Avatars are stored as isolated 'user_avatar' rows in ludy_kernel.file (never raw bytes in user_account,
// never sent to Finance extraction) and referenced from ludy_kernel.tenant_member.avatar_file_id with a
// composite FK (org_id, avatar_file_id) -> ludy_kernel.file (org_id, id).
import { z } from 'zod';
import { MAX_USER_AVATAR_BYTES, USER_AVATAR_TYPES, zId } from '@ludy/kernel-contract';
import {
  DomainError,
  GENERATION_PATTERN,
  contentGeneration,
  defineCommand,
  defineQuery,
  fileKey,
} from '@ludy/kernel-runtime';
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
        .executeTakeFirstOrThrow();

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

    ctx.audit({ target_user: userId, previous_file_id: member.avatar_file_id, file_id: fileId });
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

    if (member.avatar_file_id !== null) {
      await ctx.trx
        .updateTable('ludy_kernel.tenant_member')
        .set({ avatar_file_id: null })
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', userId)
        .execute();
    }

    ctx.audit({
      target_user: userId,
      previous_file_id: member.avatar_file_id,
      changed: member.avatar_file_id !== null,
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
