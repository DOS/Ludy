// SPDX-License-Identifier: AGPL-3.0-only
// Live acting-user privilege and entity-scope verification for Ludy Flows SystemActor commands (#13408).
// Uses ludy_kernel.automation_actor_context(uuid) (SECURITY DEFINER) so tenant TS code never touches
// control-plane tables like user_account directly.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { DomainError, type CommandContext } from '@ludy/kernel-runtime';

export interface AutomationActorContext {
  readonly userId: string;
  readonly activeMember: boolean;
  readonly role: MemberRole;
  readonly accountActive: boolean;
  readonly wholeOrg: boolean;
  readonly legalEntityIds: readonly string[];
}

export async function loadAutomationActorContext(
  ctx: Pick<CommandContext, 'trx' | 'actor'>,
  actingUserId: string,
): Promise<AutomationActorContext | null> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực thi hành động quy trình tự động');
  }
  const { rows } = await sql<{
    active_member: boolean;
    role: MemberRole | null;
    account_active: boolean;
    whole_org: boolean;
    legal_entity_ids: string[] | null;
  }>`
    SELECT active_member, role, account_active, whole_org, legal_entity_ids
    FROM ludy_kernel.automation_actor_context(${actingUserId}::uuid)
  `.execute(ctx.trx);
  const row = rows[0];
  if (!row || !row.active_member || row.role === null) return null;
  return {
    userId: actingUserId,
    activeMember: row.active_member === true,
    role: row.role,
    accountActive: row.account_active === true,
    wholeOrg: row.whole_org === true,
    legalEntityIds: Array.isArray(row.legal_entity_ids) ? row.legal_entity_ids : [],
  };
}

export function actorHasEntityAccess(
  actorCtx: Pick<AutomationActorContext, 'role' | 'wholeOrg' | 'legalEntityIds'>,
  legalEntityId: string | null | undefined,
): boolean {
  if (!legalEntityId) return true;
  if (actorCtx.wholeOrg || actorCtx.role === 'owner' || actorCtx.role === 'admin') return true;
  return actorCtx.legalEntityIds.includes(legalEntityId);
}

export async function assertAutomationActor(
  ctx: Pick<CommandContext, 'trx' | 'actor'>,
  actingUserId: string,
  allowedRoles: readonly MemberRole[] = ['owner', 'admin', 'member'],
  legalEntityId?: string | null,
): Promise<AutomationActorContext> {
  const actorCtx = await loadAutomationActorContext(ctx, actingUserId);
  if (!actorCtx || !actorCtx.activeMember || !actorCtx.accountActive || !allowedRoles.includes(actorCtx.role)) {
    throw new DomainError('ACTOR_REVOKED', 403, 'Người kích hoạt quy trình không còn quyền hợp lệ');
  }
  if (legalEntityId && !actorHasEntityAccess(actorCtx, legalEntityId)) {
    throw new DomainError('FORBIDDEN', 403, 'Người kích hoạt quy trình không có quyền trên pháp nhân này');
  }
  return actorCtx;
}
