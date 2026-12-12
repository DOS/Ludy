// SPDX-License-Identifier: AGPL-3.0-only
// Per-org switch to turn a campaign pack occasion wake off (#8318, follow-up of #8177):
//   - social.occasion.off_list  browser read of switched-off pack occasion words for Social settings, Calendar banner and Home line.
//   - social.occasion.set       owner/admin command to switch a pack occasion off (insert) or back on (delete); rows are never updated in place.
//   - social.wake.occasions     ids-only company-grant wake read (`ludy.read`, owner/admin only) used by the wake sweep to skip off occasions.
import { z } from 'zod';
import { zEngageWakeOccasions, zSocialPackOccasion, type EngageWakeOccasions, type SocialPackOccasion } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import type { Trx } from './variants.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

// The pack occasions the org switched off (sorted, ids only). Absence of a row means the occasion is on (default ON).
export async function readOffOccasions(trx: Trx, orgId: string): Promise<SocialPackOccasion[]> {
  const rows = await trx
    .selectFrom('ludy_social.occasion_off')
    .select('occasion')
    .where('org_id', '=', orgId)
    .orderBy('occasion', 'asc')
    .execute();
  return rows.map((r) => zSocialPackOccasion.parse(r.occasion));
}

const socialOccasionOffList = defineQuery({
  name: 'social.occasion.off_list',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<EngageWakeOccasions> => {
    return zEngageWakeOccasions.parse({ off: await readOffOccasions(ctx.trx, ctx.orgId) });
  },
});

const socialOccasionSet = defineCommand({
  name: 'social.occasion.set',
  input: z.strictObject({ occasion: zSocialPackOccasion, enabled: z.boolean() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<{ occasion: SocialPackOccasion; enabled: boolean }> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    if (!input.enabled) {
      await ctx.trx
        .insertInto('ludy_social.occasion_off')
        .values({ org_id: ctx.orgId, occasion: input.occasion, updated_by: ctx.actor.userId, created_at: ctx.now })
        .onConflict((oc) => oc.columns(['org_id', 'occasion']).doNothing())
        .execute();
    } else {
      await ctx.trx
        .deleteFrom('ludy_social.occasion_off')
        .where('org_id', '=', ctx.orgId)
        .where('occasion', '=', input.occasion)
        .execute();
    }
    ctx.audit({ occasion: input.occasion, enabled: input.enabled });
    return { occasion: input.occasion, enabled: input.enabled };
  },
});

const socialWakeOccasions = defineQuery({
  name: 'social.wake.occasions',
  input: z.strictObject({}),
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<EngageWakeOccasions> => {
    // A company grant's alone: the wake is the org's, and browser screens use social.occasion.off_list.
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    return zEngageWakeOccasions.parse({ off: await readOffOccasions(ctx.trx, ctx.orgId) });
  },
});

export const occasionCommands = [socialOccasionSet];
export const occasionQueries = [socialOccasionOffList, socialWakeOccasions];
