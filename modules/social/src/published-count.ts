// SPDX-License-Identifier: AGPL-3.0-only
// Narrow R0 member-context read of posts published in [from, to] across the channels the member may open (#3262).
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { SOCIAL_PUBLISHED_COUNT_READ, zSocialPublishedCount, zSocialPublishedCountInput, type SocialPublishedCount } from '@ludy/kernel-contract';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { channelScope, connectionInScope } from './channel-access.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const socialPublishedCount = defineQuery({
  name: SOCIAL_PUBLISHED_COUNT_READ,
  input: zSocialPublishedCountInput,
  access: ALL,
  handler: async (ctx, input): Promise<SocialPublishedCount> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    if (input.from > input.to) throw new DomainError('INVALID_RANGE', 422, 'Ngày bắt đầu không được sau ngày kết thúc');
    const scope = await channelScope(ctx);
    const { rows } = await sql<{ count: string }>`
      SELECT pg_catalog.count(DISTINCT v.post_id)::text AS count
      FROM ludy_social.post_variant v
      WHERE v.org_id = ${ctx.orgId}
        AND v.status IN ('published', 'removed')
        AND v.published_at IS NOT NULL
        AND v.published_at >= (${input.from}::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
        AND v.published_at < ((${input.to}::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
        AND ${connectionInScope(scope, 'v.channel_connection_id')}`.execute(ctx.trx);
    return zSocialPublishedCount.parse({ count: Number(rows[0]?.count ?? '0') });
  },
});

export const publishedCountQueries = [socialPublishedCount];
