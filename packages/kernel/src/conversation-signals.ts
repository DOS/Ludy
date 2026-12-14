// SPDX-License-Identifier: AGPL-3.0-only
// The inbox's side of rule 4 of Vy's cross-app alerts (#3124, #7235, docs/plan/vy.md, capability C4; contract in packages/kernel-contract/src/signals.ts):
// - `kernel.conversation.signals_unanswered` (browser sessions only, no MCP scope): answers, for the parties it is asked about (the parties of the open deals), the conversation
//   that has waited longest for an answer and since when, so the kernel can join it with the CRM's open deals by the party id.
// - `kernel.mcp.signals_unanswered` (#7235, owner decision 2026-12-14 Option B; `mcp: { scope: 'ludy.read' }`, owner/admin company grants only): the dedicated read-only MCP twin that
//   runs in a whole-org company grant's sealed context (`mcp_company`, `'*'` in `ctx_le_scope()`), refusing member-bound grants and browser sessions (`FORBIDDEN`) and refusing any
//   narrower entity scope with `SIGNAL_PARTIAL_VIEW` so hidden threads can never read as "all clear". Keeping it under `kernel.mcp.*` leaves the `kernel.conversation.` MCP-scope prefix
//   ban 100% intact.
//
// Neither query writes anything, calls a model, or reads any audit table. What both return, per party: the id of the thread and the moment its oldest unanswered customer message arrived.
// Never a message, a name, a subject, a channel or a link: the answer goes through the contract's strict schema before it leaves, so a field added by mistake fails here and not at a reader.
//
// "Unanswered" is the inbox's own state: status `new`, the customer wrote last and nobody has answered or resolved. The wait counts from the oldest customer message after the
// last message of the org's (any outbound message, whatever its delivery state: the thread is `pending` from the moment a reply is queued). A message the customer removed or the
// org hid does not wait. The instant is the time Ludy stored the message (`received_at`), never the sender's own clock: a mail whose Date header is years old, or one dated in the
// future, cannot make a thread look older than it is or hide it. Known limit: a person's "resolved" is not an answer, so a customer who writes again to a thread that was resolved
// without any reply in the inbox (answered by phone) makes it `new` again and the wait counts from the earlier message that was already handled.
import { SIGNAL_PARTIAL_VIEW_CODE, zConversationUnansweredSignals, zConversationUnansweredSignalsInput, type ConversationUnansweredSignal } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { sql } from 'kysely';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const COMPANY_GRANT_ROLES: readonly MemberRole[] = ['owner', 'admin'];

export const MCP_CONVERSATION_UNANSWERED_SIGNALS_READ = 'kernel.mcp.signals_unanswered';

async function queryUnansweredSignals(ctx: QueryContext, partyIds: readonly string[]): Promise<ConversationUnansweredSignal[]> {
  // A party and the parties marked as its duplicates are one contact (#5264): the CRM answers the kept party of a deal, and a thread may still name the duplicate it
  // was opened on, so resolve the asked parties and their duplicates on ludy_kernel.party first (BitmapOr on party_pkey + party_duplicate_of_idx), then probe
  // ludy_kernel.conversation via conversation_party_idx.
  const { rows } = await sql<{ party_id: string; conversation_id: string; since: Date }>`
    WITH asked_party AS (
      SELECT p.org_id, p.id,
             CASE WHEN p.id = ANY(${partyIds}::uuid[]) THEN p.id ELSE p.duplicate_of END AS asked_id
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND (p.id = ANY(${partyIds}::uuid[]) OR p.duplicate_of = ANY(${partyIds}::uuid[]))
    )
    SELECT DISTINCT ON (t.party_id) t.party_id, t.conversation_id, t.since
    FROM (
      SELECT ap.asked_id AS party_id, c.id AS conversation_id, w.since
      FROM asked_party ap
      JOIN ludy_kernel.conversation c ON c.org_id = ap.org_id AND c.party_id = ap.id
      CROSS JOIN LATERAL (
        SELECT pg_catalog.min(m.received_at) AS since
        FROM ludy_kernel.conversation_message m
        WHERE m.org_id = c.org_id AND m.conversation_id = c.id AND m.direction = 'in'
          AND m.platform_removed_at IS NULL AND m.hidden_at IS NULL
          AND m.seq > COALESCE((SELECT pg_catalog.max(o.seq) FROM ludy_kernel.conversation_message o
                                WHERE o.org_id = c.org_id AND o.conversation_id = c.id AND o.direction = 'out' AND NOT o.is_auto_reply), 0)
      ) w
      WHERE c.org_id = ${ctx.orgId}::uuid AND c.status = 'new' AND w.since IS NOT NULL
    ) t
    ORDER BY t.party_id, t.since, t.conversation_id`.execute(ctx.trx);
  // The answer is held to the contract before it leaves: two ids and an instant per party and nothing else.
  return zConversationUnansweredSignals.parse(rows.map((r) => ({ partyId: r.party_id, conversationId: r.conversation_id, since: r.since.toISOString() })));
}

export const conversationUnansweredSignals = defineQuery({
  name: 'kernel.conversation.signals_unanswered',
  input: zConversationUnansweredSignalsInput,
  access: ALL,
  handler: async (ctx, input): Promise<ConversationUnansweredSignal[]> => {
    // A person's own session only: no agent or system context, and no AI app's grant (MCP grants use kernel.mcp.signals_unanswered).
    if (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined) throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    return queryUnansweredSignals(ctx, input.partyIds);
  },
});

export const mcpConversationUnansweredSignals = defineQuery({
  name: MCP_CONVERSATION_UNANSWERED_SIGNALS_READ,
  input: zConversationUnansweredSignalsInput,
  access: COMPANY_GRANT_ROLES,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<ConversationUnansweredSignal[]> => {
    // Company grant of an owner or admin only; refuse browser sessions and member-bound grants.
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    // Whole-org scope or nothing: conversation_scope_read hides all threads for a company grant without '*', so a narrower scope must refuse with SIGNAL_PARTIAL_VIEW rather than return an empty list.
    const { rows: scope } = await sql<{ whole: boolean }>`SELECT coalesce('*' = ANY (ludy_kernel.ctx_le_scope()::text[]), false) AS whole`.execute(ctx.trx);
    if (scope[0]?.whole !== true) {
      throw new DomainError(SIGNAL_PARTIAL_VIEW_CODE, 403, 'Bạn chỉ xem được một phần tổ chức nên chưa kiểm tra được hội thoại chờ trả lời');
    }
    return queryUnansweredSignals(ctx, input.partyIds);
  },
});

export const conversationSignalsQueries = [conversationUnansweredSignals, mcpConversationUnansweredSignals];
