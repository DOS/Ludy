// SPDX-License-Identifier: AGPL-3.0-only
// Runtime commands and queries for external agent connectors (DOS Claw Connectors bridge, #11756).
// Enforces owner/admin authorization, org_id tenancy, and audit logging through Runtime.execute().
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

const ADMIN_ROLES: readonly MemberRole[] = ['owner', 'admin'];

export const EXTERNAL_CONNECTOR_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const zExternalConnectorId = z
  .string()
  .trim()
  .regex(EXTERNAL_CONNECTOR_ID_RE, 'invalid external connector id');

export interface ExternalConnectorPreflightResult {
  vyActive: boolean;
  externalAgentId: string | null;
}

function requireUser(ctx: Pick<CommandContext | QueryContext, 'actor'>): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên mới quản lý được kết nối này');
  }
  return ctx.actor.userId;
}

export const externalConnectorPreflight = defineQuery({
  name: 'kernel.external_connector.preflight',
  input: z.strictObject({}),
  access: ADMIN_ROLES,
  handler: async (ctx): Promise<ExternalConnectorPreflightResult> => {
    requireUser(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.org_coworker_entitlement')
      .select(['status', 'external_agent_id', 'external_grant_id'])
      .where('org_id', '=', ctx.orgId)
      .where('coworker_key', '=', 'gm')
      .executeTakeFirst();
    return {
      vyActive: row?.status === 'active' && Boolean(row.external_agent_id) && Boolean(row.external_grant_id),
      externalAgentId: row?.external_agent_id ?? null,
    };
  },
});

export const externalConnectorConnectStart = defineCommand({
  name: 'kernel.external_connector.connect_start',
  input: z.strictObject({ connectorId: zExternalConnectorId }),
  risk: 'R2',
  sideEffect: 'external',
  access: ADMIN_ROLES,
  writes: [],
  handler: async (ctx, input): Promise<{ connectorId: string; recorded: true }> => {
    requireUser(ctx);
    ctx.audit({ connectorId: input.connectorId, action: 'connect_start' });
    return { connectorId: input.connectorId, recorded: true as const };
  },
});

export const externalConnectorDisconnect = defineCommand({
  name: 'kernel.external_connector.disconnect',
  input: z.strictObject({
    connectorId: zExternalConnectorId,
    phase: z.enum(['requested', 'completed', 'failed', 'unknown']).optional(),
  }),
  risk: 'R2',
  sideEffect: 'external',
  access: ADMIN_ROLES,
  writes: [],
  handler: async (ctx, input): Promise<{ connectorId: string; recorded: true }> => {
    requireUser(ctx);
    ctx.audit({ connectorId: input.connectorId, action: 'disconnect', phase: input.phase ?? 'requested' });
    return { connectorId: input.connectorId, recorded: true as const };
  },
});

export const externalConnectorQueries = [externalConnectorPreflight] as const;
export const externalConnectorCommands = [externalConnectorConnectStart, externalConnectorDisconnect] as const;
