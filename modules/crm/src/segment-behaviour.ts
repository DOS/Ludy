// SPDX-License-Identifier: AGPL-3.0-only
// Internal CRM read port for Email preset behaviour segments (#6824, epic #3857, ADR-0051).
// Returns only deduplicated org-scoped party IDs matching bought, quoted, or booked within the last N days.
// Never returns names, emails, phones, notes, or amounts, and is never exposed as a public MCP tool.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  zCrmSegmentBehaviourPartiesInput,
  zCrmSegmentBehaviourPartiesResult,
  type CrmSegmentBehaviourPartiesResult,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
const CRM_BEHAVIOUR_PARTIES_MAX = 10_000;
const MS_PER_DAY = 86_400_000;

export const crmSegmentBehaviourParties = defineQuery({
  name: 'crm.segment.behaviour_parties',
  input: zCrmSegmentBehaviourPartiesInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<CrmSegmentBehaviourPartiesResult> => {
    if (ctx.actor.type === 'user' && ctx.actor.mcp && ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }

    const now = new Date();
    const cutoff = new Date(now.getTime() - input.withinDays * MS_PER_DAY);
    let rows: Array<{ party_id: string }> = [];

    if (input.preset === 'bought') {
      const result = await sql<{ party_id: string }>`
        SELECT DISTINCT party_id
          FROM (
            SELECT d.party_id
              FROM ludy_crm.deal d
              JOIN ludy_crm.pipeline_stage s
                ON s.org_id = d.org_id AND s.id = d.stage_id
             WHERE d.org_id = ${ctx.orgId}::uuid
               AND s.kind = 'won'
               AND d.closed_at IS NOT NULL
               AND d.closed_at >= ${cutoff}
            UNION
            SELECT so.party_id
              FROM ludy_crm.sales_order so
             WHERE so.org_id = ${ctx.orgId}::uuid
               AND so.status = 'confirmed'
               AND so.cancelled_at IS NULL
               AND so.confirmed_at >= ${cutoff}
          ) AS matched
         ORDER BY party_id
         LIMIT ${CRM_BEHAVIOUR_PARTIES_MAX}
      `.execute(ctx.trx);
      rows = result.rows;
    } else if (input.preset === 'quoted') {
      const result = await sql<{ party_id: string }>`
        SELECT DISTINCT q.party_id
          FROM ludy_crm.quote q
         WHERE q.org_id = ${ctx.orgId}::uuid
           AND q.status IN ('sent', 'accepted')
           AND COALESCE(q.sent_at, q.decided_at, q.updated_at) >= ${cutoff}
         ORDER BY q.party_id
         LIMIT ${CRM_BEHAVIOUR_PARTIES_MAX}
      `.execute(ctx.trx);
      rows = result.rows;
    } else {
      const result = await sql<{ party_id: string }>`
        SELECT DISTINCT b.party_id
          FROM ludy_crm.booking b
         WHERE b.org_id = ${ctx.orgId}::uuid
           AND b.party_id IS NOT NULL
           AND b.party_unverified = false
           AND b.status IN ('pending', 'confirmed')
           AND b.cancelled_at IS NULL
           AND b.created_at >= ${cutoff}
         ORDER BY b.party_id
         LIMIT ${CRM_BEHAVIOUR_PARTIES_MAX}
      `.execute(ctx.trx);
      rows = result.rows;
    }

    return zCrmSegmentBehaviourPartiesResult.parse({
      partyIds: rows.map((r) => r.party_id),
    });
  },
});

export const segmentBehaviourQueries = [crmSegmentBehaviourParties];
