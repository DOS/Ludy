// SPDX-License-Identifier: AGPL-3.0-only
// Accounting Partner Connect Slice 1 kernel commands and queries (#11699, Refs #11267, ADR-0070).
//
// - kernel.partner.grant.approve: records a legal-entity-scoped OAuth 2.1 partner_grant for an active
//   owner/admin (with fresh MFA step-up when aal2), revoking any prior live grant for the same (org, client).
// - kernel.partner.grant.revoke: 1-click instant revoke setting revoked_at/revoked_by and destroying all
//   associated oauth_record refresh tokens and authorization codes.
// - kernel.partner.grant.list: lists active and recently revoked/expired partner grants for owners/admins.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, hasFreshMfa, type CommandContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];

export const PARTNER_CONNECT_SCOPES = [
  'finance:partner:read',
  'finance:partner:dossier',
  'finance:partner:doc-request',
  'finance:partner:propose',
] as const;

export type PartnerConnectScope = (typeof PARTNER_CONNECT_SCOPES)[number];

export interface PartnerGrantView {
  id: string;
  consentedBy: string;
  clientId: string;
  clientName: string;
  directoryPartnerId: string | null;
  scopes: PartnerConnectScope[];
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
}

export const zPartnerGrantApprove = z.strictObject({
  clientId: z.string().min(1).max(512),
  clientName: z.string().trim().min(1).max(120),
  directoryPartnerId: z.string().trim().min(1).max(120).nullable().optional(),
  scopes: z.array(z.enum(PARTNER_CONNECT_SCOPES)).min(1).max(PARTNER_CONNECT_SCOPES.length),
  oauthGrantId: z.string().min(1).max(200),
  duration: z.enum(['30d', 'continuous']).default('30d'),
});

export const zPartnerGrantRevoke = z.strictObject({
  grantId: z.uuid(),
});

function partnerError(error: unknown): never {
  const message = (error as { message?: unknown } | null)?.message;
  switch (message) {
    case 'PARTNER_FORBIDDEN':
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới quản lý được kết nối đối tác kế toán');
    case 'PARTNER_INVALID':
      throw new DomainError('INVALID', 422, 'Yêu cầu cấp quyền kết nối đối tác kế toán không hợp lệ');
    default:
      throw error;
  }
}

function requireUser(ctx: CommandContext): void {
  if (ctx.actor.type !== 'user' || ctx.actor.mcp) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới quản lý được kết nối đối tác kế toán');
  }
}

export const partnerGrantApprove = defineCommand({
  name: 'kernel.partner.grant.approve',
  input: zPartnerGrantApprove,
  risk: 'R2',
  sideEffect: 'internal',
  access: GRANTORS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    const actor = ctx.actor;
    if (actor.type === 'user' && actor.aal === 'aal2' && !hasFreshMfa(actor)) {
      throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để cấp quyền kết nối đối tác kế toán');
    }
    if (!input.scopes.includes('finance:partner:read')) {
      throw new DomainError('INVALID', 422, 'Quyền đọc cơ bản finance:partner:read là bắt buộc');
    }
    const financeCheck = await sql<{ enabled: boolean }>`
      SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled
    `.execute(ctx.trx);
    if (financeCheck.rows[0]?.enabled !== true) {
      throw new DomainError('FORBIDDEN', 403, 'Ứng dụng Tài chính chưa được bật cho tổ chức này');
    }
    const expires =
      input.duration === '30d'
        ? sql`pg_catalog.clock_timestamp() + interval '30 days'`
        : sql`NULL::timestamptz`;
    const directoryPartnerId = input.directoryPartnerId ?? null;
    const { rows } = await sql<{ id: string }>`
      SELECT ludy_kernel.partner_grant_approve(
        ${input.clientId}::text,
        ${input.clientName}::text,
        ${directoryPartnerId}::text,
        ${input.scopes}::text[],
        ${input.oauthGrantId}::text,
        ${expires}
      ) AS id
    `
      .execute(ctx.trx)
      .catch(partnerError);
    const grantId = rows[0]?.id;
    if (!grantId) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
    ctx.audit({
      grantId,
      clientId: input.clientId,
      clientName: input.clientName,
      ...(directoryPartnerId !== null ? { directoryPartnerId } : {}),
      scopes: [...input.scopes].sort(),
      duration: input.duration,
    });
    return { grantId };
  },
});

export const partnerGrantRevoke = defineCommand({
  name: 'kernel.partner.grant.revoke',
  input: zPartnerGrantRevoke,
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL,
  handler: async (ctx, input) => {
    requireUser(ctx);
    const { rows } = await sql<{ revoked: boolean }>`
      SELECT ludy_kernel.partner_grant_revoke(${input.grantId}::uuid) AS revoked
    `
      .execute(ctx.trx)
      .catch(partnerError);
    if (rows[0]?.revoked !== true) {
      throw new DomainError('PARTNER_GRANT_NOT_FOUND', 404, 'Không tìm thấy kết nối đối tác kế toán này, hoặc đã được thu hồi');
    }
    ctx.audit({ grantId: input.grantId });
    return { grantId: input.grantId, revoked: true as const };
  },
});

export const partnerGrantList = defineQuery({
  name: 'kernel.partner.grant.list',
  input: z.strictObject({}),
  access: GRANTORS,
  handler: async (ctx): Promise<PartnerGrantView[]> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới xem được kết nối đối tác kế toán');
    }
    const { rows } = await sql<{
      id: string;
      consented_by: string;
      client_id: string;
      client_name: string;
      directory_partner_id: string | null;
      scopes: string[];
      created_at: Date;
      expires_at: Date | null;
      last_used_at: Date | null;
      revoked_at: Date | null;
      revoked_by: string | null;
    }>`
      SELECT id, consented_by, client_id, client_name, directory_partner_id,
             scopes, created_at, expires_at, last_used_at, revoked_at, revoked_by
      FROM ludy_kernel.partner_grant_list()
    `
      .execute(ctx.trx)
      .catch(partnerError);
    return rows.map((r) => ({
      id: r.id,
      consentedBy: r.consented_by,
      clientId: r.client_id,
      clientName: r.client_name,
      directoryPartnerId: r.directory_partner_id,
      scopes: r.scopes.filter((s): s is PartnerConnectScope => (PARTNER_CONNECT_SCOPES as readonly string[]).includes(s)),
      createdAt: r.created_at.toISOString(),
      expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
      lastUsedAt: r.last_used_at ? r.last_used_at.toISOString() : null,
      revokedAt: r.revoked_at ? r.revoked_at.toISOString() : null,
      revokedBy: r.revoked_by,
    }));
  },
});

export const partnerConnectCommands = [partnerGrantApprove, partnerGrantRevoke];
export const partnerConnectQueries = [partnerGrantList];
