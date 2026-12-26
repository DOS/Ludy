// SPDX-License-Identifier: AGPL-3.0-only
// Per-member, per-org pinned AppRail sub-apps (#12196, Phase A2).
// Stores each member's pinned canonical NavItem.to paths in ludy_kernel.member_nav_prefs
// under a restrictive own-member RLS policy; non-user actors (agents, system) are always refused.
import { z } from 'zod';
import {
  zMemberNavPrefsSetInput,
  type MemberNavPrefsView,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

function requireUser(ctx: Pick<QueryContext, 'actor' | 'role'>): { userId: string; role: MemberRole } {
  if (ctx.actor.type !== 'user' || ctx.role === null) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  }
  return { userId: ctx.actor.userId, role: ctx.role };
}

export const memberNavPrefsGetQuery = defineQuery({
  name: 'kernel.member_nav_prefs.get',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx: QueryContext): Promise<MemberNavPrefsView> => {
    const { userId } = requireUser(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.member_nav_prefs')
      .select(['pinned_paths', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .executeTakeFirst();

    return {
      pinnedPaths: row?.pinned_paths ?? [],
      updatedAt: row?.updated_at ? row.updated_at.toISOString() : null,
    };
  },
});

export const memberNavPrefsSetCommand = defineCommand({
  name: 'kernel.member_nav_prefs.set',
  input: zMemberNavPrefsSetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL,
  handler: async (ctx: CommandContext, input): Promise<MemberNavPrefsView> => {
    const { userId } = requireUser(ctx);
    await ctx.trx
      .insertInto('ludy_kernel.member_nav_prefs')
      .values({
        org_id: ctx.orgId,
        user_id: userId,
        pinned_paths: input.pinnedPaths,
        updated_at: ctx.now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'user_id']).doUpdateSet({
          pinned_paths: input.pinnedPaths,
          updated_at: ctx.now,
        }),
      )
      .execute();

    ctx.audit({ pinnedCount: input.pinnedPaths.length });
    await ctx.emit('kernel.member_nav_prefs.updated', {
      userId,
      pinnedCount: input.pinnedPaths.length,
    });
    return {
      pinnedPaths: input.pinnedPaths,
      updatedAt: ctx.now.toISOString(),
    };
  },
});

export const memberNavPrefsQueries = [memberNavPrefsGetQuery];
export const memberNavPrefsCommands = [memberNavPrefsSetCommand];
