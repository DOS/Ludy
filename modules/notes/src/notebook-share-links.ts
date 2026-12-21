// SPDX-License-Identifier: AGPL-3.0-only
// Public Read-Only Multi-Page Notebook Wiki Share Links commands and queries (Wave 34D Slice 1, Refs #10619).
// Strictly limited to shared ('org') notebooks; private notebooks are refused at both command and DB trigger layers.
// Tokens are 256-bit random base64url strings stored only as SHA-256 token_hash and returned once at creation time.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  NOTEBOOK_SHARE_LINKS_MAX,
  zId,
  zNotebookShareLinkCreate,
  zNotebookShareLinkListInput,
  zNotebookShareLinkRevokeInput,
  type NotebookShareLinkCreated,
  type NotebookShareLinkItem,
  type NotebookShareLinkRevoked,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { lockNotebook } from './locks.ts';
import { hasWholeOrgScope } from './notes.ts';
import { sealNoteShareOtpCode } from './share-links-mail.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const NOTEBOOK_SHARE_OTP_TTL_MS = 10 * 60 * 1000;

export const newNotebookShareToken = () => randomBytes(32).toString('base64url');
export const notebookShareTokenHash = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

function requireHumanUser(ctx: CommandContext): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới quản lý được liên kết chia sẻ Wiki sổ tay');
  }
  return ctx.actor.userId;
}

interface NotebookShareLinkRow {
  id: string;
  notebook_id: string;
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

function mapNotebookShareLink(row: NotebookShareLinkRow, nowMs: number): NotebookShareLinkItem {
  const expiresAt = toIso(row.expires_at);
  const revokedAt = toIso(row.revoked_at);
  const expired = expiresAt !== null && Date.parse(expiresAt) <= nowMs;
  return {
    id: row.id,
    notebookId: row.notebook_id,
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

export const notebookShareLinkList = defineQuery({
  name: 'notes.notebook_share_link.list',
  input: zNotebookShareLinkListInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<NotebookShareLinkItem[]> => {
    if (ctx.actor.type !== 'user') return [];
    const notebook = await ctx.trx
      .selectFrom('ludy_notes.notebook')
      .select(['id', 'visibility'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.notebookId)
      .executeTakeFirst();
    if (!notebook) {
      throw new DomainError('NOTEBOOK_NOT_FOUND', 404, 'Không tìm thấy sổ tay này');
    }
    if (notebook.visibility !== 'org') {
      return [];
    }
    const rows = await ctx.trx
      .selectFrom('ludy_notes.notebook_share_link')
      .select([
        'id',
        'notebook_id',
        'require_otp',
        'allowed_emails',
        'expires_at',
        'revoked_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('notebook_id', '=', notebook.id)
      .orderBy(sql`revoked_at IS NULL AND (expires_at IS NULL OR expires_at > pg_catalog.now())`, 'desc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(50)
      .execute();
    const nowMs = Date.now();
    return rows.map((r) => mapNotebookShareLink(r, nowMs));
  },
});

export const notebookShareLinkCreate = defineCommand({
  name: 'notes.notebook_share_link.create',
  noIdempotency: true,
  input: zNotebookShareLinkCreate,
  risk: 'R2',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'notes.notebook', id: input.notebookId }),
  handler: async (ctx, input): Promise<NotebookShareLinkCreated> => {
    const userId = requireHumanUser(ctx);
    await lockNotebook(ctx, input.notebookId);

    const notebook = await ctx.trx
      .selectFrom('ludy_notes.notebook')
      .select(['id', 'author_user_id', 'visibility'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.notebookId)
      .executeTakeFirst();
    if (!notebook) {
      throw new DomainError('NOTEBOOK_NOT_FOUND', 404, 'Không tìm thấy sổ tay này');
    }
    if (notebook.visibility !== 'org') {
      throw new DomainError(
        'NOTEBOOK_SHARE_ORG_ONLY',
        422,
        'Chỉ sổ tay dùng chung với tổ chức mới tạo được liên kết chia sẻ Wiki công khai',
      );
    }

    const wholeOrg = await hasWholeOrgScope(ctx.trx);
    const isAuthor = notebook.author_user_id === userId;
    const isManager = ctx.role === 'owner' || ctx.role === 'admin';
    if (!wholeOrg || (!isAuthor && !isManager)) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ tác giả sổ tay hoặc quản trị viên toàn tổ chức mới tạo được liên kết chia sẻ Wiki',
      );
    }

    const activeCountRow = await ctx.trx
      .selectFrom('ludy_notes.notebook_share_link')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('org_id', '=', ctx.orgId)
      .where('notebook_id', '=', notebook.id)
      .where('revoked_at', 'is', null)
      .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', ctx.now)]))
      .executeTakeFirst();
    if ((activeCountRow?.count ?? 0) >= NOTEBOOK_SHARE_LINKS_MAX) {
      throw new DomainError(
        'NOTEBOOK_SHARE_LINK_LIMIT',
        422,
        'Sổ tay này đã đạt giới hạn tối đa 20 liên kết chia sẻ Wiki đang hoạt động',
      );
    }

    const allowedEmails = normalizeAllowedEmails(input.allowedEmails);
    const requireOtp = allowedEmails !== null ? true : Boolean(input.requireOtp);
    const expiresAt =
      input.expiresInDays !== undefined && input.expiresInDays !== null
        ? new Date(ctx.now.getTime() + input.expiresInDays * 24 * 60 * 60 * 1000)
        : null;

    const token = newNotebookShareToken();
    const inserted = await ctx.trx
      .insertInto('ludy_notes.notebook_share_link')
      .values({
        org_id: ctx.orgId,
        notebook_id: notebook.id,
        token_hash: notebookShareTokenHash(token),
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
        'notebook_id',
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
      notebookId: notebook.id,
      requireOtp: inserted.require_otp,
      hasAllowlist,
      hasExpiry,
    });
    await ctx.emit('notes.notebook_share_link.created', {
      shareLinkId: inserted.id,
      notebookId: notebook.id,
      requireOtp: inserted.require_otp,
    });

    return {
      link: mapNotebookShareLink(inserted, ctx.now.getTime()),
      token,
    };
  },
});

export const notebookShareLinkRevoke = defineCommand({
  name: 'notes.notebook_share_link.revoke',
  runsWhenOff: 'revokes a public multi-page Wiki share link, so an exposed link can still be killed while Notes is off',
  input: zNotebookShareLinkRevokeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'notes.notebook_share_link', id: input.shareLinkId }),
  handler: async (ctx, input): Promise<NotebookShareLinkRevoked> => {
    const userId = requireHumanUser(ctx);

    const existing = await ctx.trx
      .selectFrom('ludy_notes.notebook_share_link')
      .select(['id', 'notebook_id', 'revoked_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.shareLinkId)
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('NOTEBOOK_SHARE_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết chia sẻ Wiki này');
    }

    await lockNotebook(ctx, existing.notebook_id);

    const notebook = await ctx.trx
      .selectFrom('ludy_notes.notebook')
      .select(['id', 'author_user_id', 'visibility'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.notebook_id)
      .executeTakeFirst();
    if (!notebook || notebook.visibility !== 'org') {
      throw new DomainError('NOTEBOOK_SHARE_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết chia sẻ Wiki này');
    }

    const isAuthor = notebook.author_user_id === userId;
    const isWholeOrgManager =
      (ctx.role === 'owner' || ctx.role === 'admin') && (await hasWholeOrgScope(ctx.trx));
    if (!isAuthor && !isWholeOrgManager) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ tác giả sổ tay hoặc quản trị viên tổ chức mới thu hồi được liên kết chia sẻ Wiki',
      );
    }

    if (existing.revoked_at !== null) {
      ctx.audit({ shareLinkId: existing.id, notebookId: existing.notebook_id, alreadyRevoked: true });
      return {
        id: existing.id,
        notebookId: existing.notebook_id,
        revokedAt: new Date(existing.revoked_at).toISOString(),
      };
    }

    const updated = await ctx.trx
      .updateTable('ludy_notes.notebook_share_link')
      .set({ revoked_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning(['id', 'notebook_id', 'revoked_at'])
      .executeTakeFirstOrThrow();

    ctx.audit({ shareLinkId: updated.id, notebookId: updated.notebook_id, alreadyRevoked: false });
    await ctx.emit('notes.notebook_share_link.revoked', {
      shareLinkId: updated.id,
      notebookId: updated.notebook_id,
    });

    return {
      id: updated.id,
      notebookId: updated.notebook_id,
      revokedAt: new Date(updated.revoked_at ?? ctx.now).toISOString(),
    };
  },
});

export const notebookShareOtpMailData = defineCommand({
  name: 'notes.notebook_share_link.otp_mail_data',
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
      throw new DomainError('FORBIDDEN', 403, 'Chỉ worker hệ thống mới đọc được dữ liệu mã OTP chia sẻ Wiki');
    }
    const expiresAt = new Date(Math.max(ctx.now.getTime(), Date.now()) + NOTEBOOK_SHARE_OTP_TTL_MS);
    const { rows } = await sql<{
      data: {
        otpId: string;
        shareLinkId: string;
        email: string;
        code: string;
        expiresAt: string;
      } | null;
    }>`
      SELECT ludy_notes.notebook_share_otp_issue(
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

export const notebookShareLinkCommands = [
  notebookShareLinkCreate,
  notebookShareLinkRevoke,
  notebookShareOtpMailData,
] as const;
export const notebookShareLinkQueries = [notebookShareLinkList] as const;
