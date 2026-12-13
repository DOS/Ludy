// SPDX-License-Identifier: AGPL-3.0-only
// `ludy_party_timeline`: a bounded read of one contact or company's organization activity timeline for Dy (#6625, epic #3857; ADR-0051 decisions 2 and 11).
// Offered only to a company grant (owner or admin) holding `ludy.engage.write`: a member-bound grant or a read-only grant is neither offered the tool nor allowed the query.
//
// Privacy review. What leaves: for one party in the grant's org, at most `limit` (default 20, max 50) activity rows from `ludy_kernel.activity` matching `PARTY_TIMELINE_MCP_KINDS`,
// ordered oldest-first among the newest matching events, with `partyId`, `items`, `truncated` and `tainted: true`. Each item carries only `id`, `at` (ISO timestamp), `kind`,
// `summary` (scrubbed with `plainLine` at most 240 characters), `actorType` (`user` | `agent` | `system`) and `actorOrigin` (`ui` | `mcp`). Never returned: unlisted or custom/sensitive
// activity kinds, private notes or Notes module note bodies, `member_profiles()` / member names or emails, raw `actor_id` / `agent_id`, `recordType`, or another org's records.
// Row-level security (`org_id` and `le_scope`) and the explicit `org_id` filter keep other orgs and out-of-scope rows out. The read writes nothing, calls no model and moves no money.
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { DEAL_UPDATE_ACTIVITY_KIND, plainLine, REFERRAL_WON_ACTIVITY_KIND, REVIEW_ASK_ACTIVITY_KIND, zId, type PartyReferralCounts } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { resolvePartyReferralCounts, ZERO_REFERRAL_COUNTS } from './referral-counts.ts';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
export const MCP_PARTY_TIMELINE_DEFAULT = 20;
export const MCP_PARTY_TIMELINE_MAX = 50;
export const MCP_PARTY_TIMELINE_SUMMARY_MAX = 240;

export const PARTY_TIMELINE_MCP_KINDS = [
  'party.created',
  'party.updated',
  'party.marked_duplicate',
  'party.unmarked_duplicate',
  'party.company_set',
  'party.company_cleared',
  'party.person_linked',
  'party.person_unlinked',
  'party.entity_linked',
  'party.entity_unlinked',
  'party.imported',
  'party.import_filled',
  'crm.booking.confirmed',
  'crm.booking.cancelled',
  'crm.booking.moved',
  DEAL_UPDATE_ACTIVITY_KIND,
  'deal.created',
  'deal.stage_changed',
  'deal.won',
  REFERRAL_WON_ACTIVITY_KIND,
  'deal.lost',
  'deal.deleted',
  'quote.created',
  'quote.deleted',
  'quote.revised',
  'quote.sent',
  'quote.accepted',
  'quote.declined',
  'order.cancelled',
  'order.delivered',
  'order.delivery_reversed',
  REVIEW_ASK_ACTIVITY_KIND,
  'notes.note_linked',
] as const;

export const zMcpPartyTimelineInput = z.strictObject({
  partyId: zId,
  limit: z.number().int().min(1).max(MCP_PARTY_TIMELINE_MAX).optional(),
});

export interface McpPartyTimelineItem {
  id: string;
  at: string;
  kind: string;
  summary: string;
  actorType: 'user' | 'agent' | 'system';
  actorOrigin: 'ui' | 'mcp';
}

export interface McpPartyTimeline {
  partyId: string;
  items: McpPartyTimelineItem[];
  referrals: PartyReferralCounts;
  truncated: boolean;
  tainted: true;
}

// Company grant (owner or admin) holding `ludy.engage.write` only: matches the MCP tool list gate so both layers refuse read-only, member-bound, and non-MCP actors identically.
function requireGrant(ctx: Pick<QueryContext, 'actor'>): void {
  if (ctx.actor.type !== 'user' || !ctx.actor.mcp || ctx.actor.mcp.kind === 'member') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
  }
  if (!ctx.actor.mcp.scopes.includes('ludy.engage.write')) {
    throw new DomainError('FORBIDDEN', 403, 'Quyền kết nối MCP này không có quyền gửi yêu cầu Engage');
  }
}

export const mcpPartyTimeline = defineQuery({
  name: 'kernel.mcp.party_timeline',
  input: zMcpPartyTimelineInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpPartyTimeline> => {
    requireGrant(ctx);
    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.partyId)
      .executeTakeFirst();
    if (!party) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ');

    const limit = input.limit ?? MCP_PARTY_TIMELINE_DEFAULT;
    const [rows, referralCounts] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.activity')
        .select(['id', 'kind', 'summary', 'actor_id', 'agent_id', 'occurred_at', 'actor_origin'])
        .where('org_id', '=', ctx.orgId)
        .where('record_type', '=', 'kernel.party')
        .where('record_id', '=', party.id)
        .where('kind', 'in', [...PARTY_TIMELINE_MCP_KINDS])
        .orderBy('occurred_at', 'desc')
        .orderBy('id', 'desc')
        .limit(limit + 1)
        .execute(),
      resolvePartyReferralCounts(ctx, [party.id]),
    ]);

    const truncated = rows.length > limit;
    const shown = rows.slice(0, limit).reverse();
    const items = shown.map(
      (r): McpPartyTimelineItem => ({
        id: r.id,
        at: r.occurred_at.toISOString(),
        kind: r.kind,
        summary: plainLine(r.summary, MCP_PARTY_TIMELINE_SUMMARY_MAX),
        actorType: r.agent_id ? 'agent' : r.actor_id ? 'user' : 'system',
        actorOrigin: r.actor_origin === 'mcp' ? 'mcp' : 'ui',
      }),
    );

    return {
      partyId: party.id,
      items,
      referrals: referralCounts.get(party.id) ?? ZERO_REFERRAL_COUNTS,
      truncated,
      tainted: true,
    };
  },
});

export const mcpPartyTimelineQueries = [mcpPartyTimeline];
