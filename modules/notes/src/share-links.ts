// SPDX-License-Identifier: AGPL-3.0-only
// Public Read-Only Share-to-Web Note Links commands and queries (Wave 17A Slice 2, Refs #8344, Refs #8337).
// Strictly limited to shared ('org'), non-trashed notes; private notes are refused at both command and DB trigger layers.
// Tokens are 256-bit random base64url strings stored only as SHA-256 token_hash and returned once at creation time.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  NOTE_SHARE_LINKS_MAX,
  zId,
  zNoteShareLinkCreate,
  zNoteShareLinkListInput,
  zNoteShareLinkRevokeInput,
  type NoteShareLinkCreated,
  type NoteShareLinkItem,
  type NoteShareLinkRevoked,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { lockNote } from './locks.ts';
import { hasWholeOrgScope } from './notes.ts';
import { sealNoteShareOtpCode } from './share-links-mail.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const NOTE_SHARE_OTP_TTL_MS = 10 * 60 * 1000;

export const newNoteShareToken = () => randomBytes(32).toString('base64url');
export const noteShareTokenHash = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

function requireHumanUser(ctx: CommandContext): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới quản lý được liên kết chia sẻ ghi chú');
  }
  return ctx.actor.userId;
}

interface ShareLinkRow {
  id: string;
  note_id: string;
  require_otp: boolean;
  allowed_emails: string[] | null;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function toIso(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function mapShareLink(row: ShareLinkRow, nowMs: number): NoteShareLinkItem {
  const expiresAt = toIso(row.expires_at);
  const revokedAt = toIso(row.revoked_at);
  const expired = expiresAt !== null && Date.parse(expiresAt) <= nowMs;
  return {
    id: row.id,
    noteId: row.note_id,
    requireOtp: row.require_otp,
    allowedEmails: row.allowed_emails ? [...row.allowed_emails] : null,
    expiresAt,
    revokedAt,
    createdBy: row.created_by,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    active: revokedAt === null && !expired,
  };
}

function normalizeAllowedEmails(emails: readonly string[] | null | undefined): string[] | null {
  if (!emails || emails.length === 0) return null;
  const deduped = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  return deduped.length > 0 ? deduped : null;
}

export const noteShareLinkList = defineQuery({
  name: 'notes.share_link.list',
  input: zNoteShareLinkListInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<NoteShareLinkItem[]> => {
    if (ctx.actor.type !== 'user') return [];
    const note = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select(['id', 'visibility', 'deleted_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.noteId)
      .executeTakeFirst();
    if (!note) {
      throw new DomainError('NOTE_NOT_FOUND', 404, 'Không tìm thấy ghi chú này');
    }
    if (note.visibility !== 'org' || note.deleted_at !== null) {
      return [];
    }
    const rows = await ctx.trx
      .selectFrom('ludy_notes.note_share_link')
      .select([
        'id',
        'note_id',
        'require_otp',
        'allowed_emails',
        'expires_at',
        'revoked_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('note_id', '=', note.id)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(50)
      .execute();
    const nowMs = Date.now();
    return rows.map((r) => mapShareLink(r, nowMs));
  },
});

export const noteShareLinkCreate = defineCommand({
  name: 'notes.share_link.create',
  noIdempotency: true,
  input: zNoteShareLinkCreate,
  risk: 'R2',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'notes.note', id: input.noteId }),
  handler: async (ctx, input): Promise<NoteShareLinkCreated> => {
    const userId = requireHumanUser(ctx);
    await lockNote(ctx, input.noteId);

    const note = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select(['id', 'author_user_id', 'visibility', 'deleted_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.noteId)
      .executeTakeFirst();
    if (!note) {
      throw new DomainError('NOTE_NOT_FOUND', 404, 'Không tìm thấy ghi chú này');
    }
    if (note.deleted_at !== null) {
      throw new DomainError('NOTE_SHARE_ORG_ONLY', 422, 'Không thể tạo liên kết công khai cho ghi chú đang ở thùng rác');
    }
    if (note.visibility !== 'org') {
      throw new DomainError('NOTE_SHARE_ORG_ONLY', 422, 'Chỉ ghi chú dùng chung với tổ chức mới tạo được liên kết chia sẻ công khai');
    }

    const isAuthor = note.author_user_id === userId;
    const isWholeOrgManager =
      (ctx.role === 'owner' || ctx.role === 'admin') && (await hasWholeOrgScope(ctx.trx));
    if (!isAuthor && !isWholeOrgManager) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác giả hoặc quản trị viên tổ chức mới tạo được liên kết chia sẻ ghi chú');
    }

    const activeCountRow = await ctx.trx
      .selectFrom('ludy_notes.note_share_link')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('org_id', '=', ctx.orgId)
      .where('note_id', '=', note.id)
      .where('revoked_at', 'is', null)
      .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', ctx.now)]))
      .executeTakeFirst();
    if ((activeCountRow?.count ?? 0) >= NOTE_SHARE_LINKS_MAX) {
      throw new DomainError('NOTE_SHARE_LINK_LIMIT', 422, 'Ghi chú này đã đạt giới hạn tối đa 20 liên kết chia sẻ đang hoạt động');
    }

    const allowedEmails = normalizeAllowedEmails(input.allowedEmails);
    const requireOtp = allowedEmails !== null ? true : Boolean(input.requireOtp);
    const expiresAt =
      input.expiresInDays !== undefined && input.expiresInDays !== null
        ? new Date(ctx.now.getTime() + input.expiresInDays * 24 * 60 * 60 * 1000)
        : null;

    const token = newNoteShareToken();
    const inserted = await ctx.trx
      .insertInto('ludy_notes.note_share_link')
      .values({
        org_id: ctx.orgId,
        note_id: note.id,
        token_hash: noteShareTokenHash(token),
        require_otp: requireOtp,
        allowed_emails: allowedEmails,
        expires_at: expiresAt,
        revoked_at: null,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning([
        'id',
        'note_id',
        'require_otp',
        'allowed_emails',
        'expires_at',
        'revoked_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    const hasAllowlist = allowedEmails !== null;
    const hasExpiry = expiresAt !== null;
    ctx.audit({
      shareLinkId: inserted.id,
      noteId: note.id,
      requireOtp: inserted.require_otp,
      hasAllowlist,
      hasExpiry,
    });
    await ctx.emit('notes.share_link.created', {
      shareLinkId: inserted.id,
      noteId: note.id,
      requireOtp: inserted.require_otp,
    });

    return {
      link: mapShareLink(inserted, ctx.now.getTime()),
      token,
    };
  },
});

export const noteShareLinkRevoke = defineCommand({
  name: 'notes.share_link.revoke',
  runsWhenOff: 'revokes a public note share link, so an exposed link can still be killed while Notes is off',
  input: zNoteShareLinkRevokeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'notes.share_link', id: input.shareLinkId }),
  handler: async (ctx, input): Promise<NoteShareLinkRevoked> => {
    const userId = requireHumanUser(ctx);

    const existing = await ctx.trx
      .selectFrom('ludy_notes.note_share_link')
      .select(['id', 'note_id', 'revoked_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.shareLinkId)
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('NOTE_SHARE_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết chia sẻ ghi chú này');
    }

    await lockNote(ctx, existing.note_id);

    const note = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select(['id', 'author_user_id', 'visibility'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.note_id)
      .executeTakeFirst();
    if (!note || note.visibility !== 'org') {
      throw new DomainError('NOTE_SHARE_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết chia sẻ ghi chú này');
    }

    const isAuthor = note.author_user_id === userId;
    const isWholeOrgManager =
      (ctx.role === 'owner' || ctx.role === 'admin') && (await hasWholeOrgScope(ctx.trx));
    if (!isAuthor && !isWholeOrgManager) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác giả hoặc quản trị viên tổ chức mới thu hồi được liên kết chia sẻ');
    }

    if (existing.revoked_at !== null) {
      ctx.audit({ shareLinkId: existing.id, noteId: existing.note_id, alreadyRevoked: true });
      return {
        id: existing.id,
        noteId: existing.note_id,
        revokedAt: new Date(existing.revoked_at).toISOString(),
      };
    }

    const updated = await ctx.trx
      .updateTable('ludy_notes.note_share_link')
      .set({ revoked_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning(['id', 'note_id', 'revoked_at'])
      .executeTakeFirstOrThrow();

    ctx.audit({ shareLinkId: updated.id, noteId: updated.note_id, alreadyRevoked: false });
    await ctx.emit('notes.share_link.revoked', {
      shareLinkId: updated.id,
      noteId: updated.note_id,
    });

    return {
      id: updated.id,
      noteId: updated.note_id,
      revokedAt: new Date(updated.revoked_at ?? ctx.now).toISOString(),
    };
  },
});

export const noteShareOtpMailData = defineCommand({
  name: 'notes.share_link.otp_mail_data',
  input: z.strictObject({
    otpId: zId,
    wrapKey: z.string().regex(/^[a-p]{64}$/),
  }),
  sealedInput: ['wrapKey'],
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (
    ctx,
    input,
  ): Promise<{
    sealedCode: string;
    expiresAt: string;
  } | null> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ worker hệ thống mới đọc được dữ liệu mã OTP chia sẻ ghi chú');
    }
    const expiresAt = new Date(Math.max(ctx.now.getTime(), Date.now()) + NOTE_SHARE_OTP_TTL_MS);
    const { rows } = await sql<{
      data: {
        otpId: string;
        shareLinkId: string;
        email: string;
        code: string;
        expiresAt: string;
      } | null;
    }>`
      SELECT ludy_notes.note_share_otp_issue(
        ${input.otpId}::uuid,
        ${expiresAt}::timestamptz,
        ${ctx.now}::timestamptz
      ) AS data`.execute(ctx.trx);
    const issued = rows[0]?.data ?? null;
    if (!issued) return null;
    ctx.audit({ otpId: issued.otpId, shareLinkId: issued.shareLinkId });
    return {
      sealedCode: sealNoteShareOtpCode(issued.code, input.wrapKey, `${issued.shareLinkId}:${issued.otpId}`),
      expiresAt: issued.expiresAt,
    };
  },
});

export const shareLinkCommands = [noteShareLinkCreate, noteShareLinkRevoke, noteShareOtpMailData] as const;
export const shareLinkQueries = [noteShareLinkList] as const;
