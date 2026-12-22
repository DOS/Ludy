// SPDX-License-Identifier: AGPL-3.0-only
// Accounting Partner Connect Slice 1 finance queries (#11699, Refs #11267, ADR-0070):
// Tenant-scoped read access to the immutable ludy_finance.partner_access_audit log for owners and admins.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
const PARTNER_AUDIT_SCOPES = [
  'finance:partner:read',
  'finance:partner:dossier',
  'finance:partner:doc-request',
  'finance:partner:propose',
] as const;

export interface PartnerAccessAuditEntry {
  id: string;
  grantId: string;
  clientId: string;
  scopeUsed: string | null;
  httpMethod: string;
  endpoint: string;
  httpStatus: number;
  requestRef: string | null;
  createdAt: string;
}

export const zFinancePartnerAuditList = z.strictObject({
  grantId: z.uuid().optional(),
  scopeUsed: z.enum(PARTNER_AUDIT_SCOPES).optional(),
  limit: z.number().int().min(1).max(200).default(50),
});

export const financePartnerAuditList = defineQuery({
  name: 'finance.partner.audit.list',
  input: zFinancePartnerAuditList,
  access: GRANTORS,
  handler: async (ctx, input): Promise<PartnerAccessAuditEntry[]> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới xem được nhật ký truy cập đối tác kế toán');
    }
    const grantId = input.grantId ?? null;
    const scopeUsed = input.scopeUsed ?? null;
    const { rows } = await sql<{
      id: string;
      grant_id: string;
      client_id: string;
      scope_used: string | null;
      http_method: string;
      endpoint: string;
      http_status: number;
      request_ref: string | null;
      created_at: Date;
    }>`
      SELECT id, grant_id, client_id, scope_used, http_method, endpoint, http_status, request_ref, created_at
      FROM ludy_finance.partner_access_audit
      WHERE org_id = ${ctx.orgId}::uuid
        AND (${grantId}::uuid IS NULL OR grant_id = ${grantId}::uuid)
        AND (${scopeUsed}::text IS NULL OR scope_used = ${scopeUsed}::text)
      ORDER BY created_at DESC, id DESC
      LIMIT ${input.limit}
    `.execute(ctx.trx);
    return rows.map((r) => ({
      id: r.id,
      grantId: r.grant_id,
      clientId: r.client_id,
      scopeUsed: r.scope_used,
      httpMethod: r.http_method,
      endpoint: r.endpoint,
      httpStatus: r.http_status,
      requestRef: r.request_ref,
      createdAt: r.created_at.toISOString(),
    }));
  },
});

export const financePartnerQueries = [financePartnerAuditList];
