// SPDX-License-Identifier: AGPL-3.0-only
// The guard every finance read of an MCP grant shares (#3849): the figures it returns are the whole organization's or it answers nothing. A grant whose legal-entity scope is
// narrower than the org gets SIGNAL_PARTIAL_VIEW (as the signals reads), and so does an org with more than one legal entity, because the books are read per entity and one entity's
// figures must never read as the org's. It returns the one entity the figures are read from.
import { sql } from 'kysely';
import { SIGNAL_PARTIAL_VIEW_CODE } from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { legalEntityNotAllowed } from './legal-entity.ts';

// The finance reads that are for a company grant only (#5346): a member-bound grant (kind 'member') of an owner or admin passes the role check and, in a one-entity org, the whole-org guard
// below, so it is refused here, in the handler, as the design and docs say. A grant with no kind is a company grant.
export function companyGrantOnly(ctx: QueryContext): void {
  if (ctx.actor.type !== 'user' || !ctx.actor.mcp) throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP mới dùng được truy vấn này');
  if (ctx.actor.mcp.kind === 'member') throw new DomainError('FORBIDDEN', 403, 'Chỉ kết nối của công ty mới đọc được số liệu này', { rule: 'mcp_company_grant_only' });
}

export async function wholeOrgEntity(ctx: QueryContext): Promise<string> {
  if (ctx.actor.type !== 'user' || !ctx.actor.mcp) throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP mới dùng được truy vấn này');
  const { rows: scope } = await sql<{ whole: boolean }>`SELECT coalesce('*' = ANY (ludy_kernel.ctx_le_scope()::text[]), false) AS whole`.execute(ctx.trx);
  if (scope[0]?.whole !== true) throw new DomainError(SIGNAL_PARTIAL_VIEW_CODE, 403, 'Bạn chỉ xem được một phần sổ sách nên chưa đọc được số liệu tài chính của cả tổ chức');
  const { rows: entities } = await sql<{ id: string }>`
    SELECT id::text AS id
      FROM ludy_kernel.legal_entity
     WHERE org_id = ${ctx.orgId}::uuid
     ORDER BY is_default DESC, created_at ASC, id ASC
     LIMIT 2
  `.execute(ctx.trx);
  if (entities.length > 1) throw new DomainError(SIGNAL_PARTIAL_VIEW_CODE, 403, 'Tổ chức có nhiều pháp nhân nên số liệu của một pháp nhân không phải của cả tổ chức');
  const entityId = entities[0]?.id;
  if (!entityId) throw legalEntityNotAllowed();
  return entityId;
}
