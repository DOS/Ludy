// SPDX-License-Identifier: AGPL-3.0-only
// The inbox's side of rule 4 of Vy's cross-app alerts (#3124, docs/plan/vy.md, capability C4; contract in packages/kernel-contract/src/signals.ts):
// `kernel.conversation.signals_unanswered`, one small R0 read that answers, for the parties it is asked about (the parties of the open deals), the conversation
// that has waited longest for an answer and since when, so the kernel can join it with the CRM's open deals by the party id. It writes nothing, calls no model
// and reads only the thread and message tables of the inbox.
//
// What it returns, per party: the id of the thread and the moment its oldest unanswered customer message arrived. Never a message, a name, a subject, a channel or a
// link: the answer goes through the contract's strict schema before it leaves, so a field added by mistake fails here and not at a reader.
//
// Who sees which thread is the inbox's own rule and nothing here widens it: the query runs in the member's own transaction and role, and `conversation_access` (row-level
// security on the thread and its messages) hides a thread the member may not read (a private message without the permission, a channel they are limited away from).
// A hidden thread is simply not in the answer, which can only mean no item for it, never a false one.
//
// An AI app's grant (#7235, plan docs/plan/vy.md C4 rule 4; ADR-0051 decision 12): a COMPANY grant (an owner's or admin's, the whole-org scope) reads every thread of its org since #3858 slice b, so the
// read answers it with the same ids and instants, in its sealed read-only context. It still refuses where an empty answer could read as "nothing waits": a member-bound grant (its reads are per member and it
// gets no signals), and a company context whose scope is not the whole org (the policy would hide threads, so SIGNAL_PARTIAL_VIEW says the rule could not look). No text crosses, as for a person: two ids and
// an instant per contact. This is not Dy's wake (`kernel.wake.conversations`, per thread, the org's own N hours, no deal): the rule stays out of the wake-up rules and fires nothing by itself.
//
// "Unanswered" is the inbox's own state: status `new`, the customer wrote last and nobody has answered or resolved. The wait counts from the oldest customer message after the
// last message of the org's (any outbound message, whatever its delivery state: the thread is `pending` from the moment a reply is queued). A message the customer removed or the
// org hid does not wait. The instant is the time Ludy stored the message (`received_at`), never the sender's own clock: a mail whose Date header is years old, or one dated in the
// future, cannot make a thread look older than it is or hide it. Known limit: a person's "resolved" is not an answer, so a customer who writes again to a thread that was resolved
// without any reply in the inbox (answered by phone) makes it `new` again and the wait counts from the earlier message that was already handled.
import { SIGNAL_PARTIAL_VIEW_CODE, zConversationUnansweredSignals, zConversationUnansweredSignalsInput, type ConversationUnansweredSignal } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { sql } from 'kysely';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const conversationUnansweredSignals = defineQuery({
  name: 'kernel.conversation.signals_unanswered',
  input: zConversationUnansweredSignalsInput,
  access: ALL,
  // Run inside the rule (`kernel.signals.conversation_unanswered`), as a company grant's own sealed context or as the member (see above); a query run inside a query keeps the caller's identity.
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<ConversationUnansweredSignal[]> => {
    // A person's own session or a company grant's sealed context: no agent or system context, and no member-bound grant (see above).
    if (ctx.actor.type !== 'user' || ctx.actor.mcp?.kind === 'member') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng hoặc khách MCP của công ty mới thực hiện được việc này');
    if (ctx.actor.mcp !== undefined) {
      // The whole org or nothing, as the finance signals do: a context with a narrower scope reads fewer threads, and an empty answer must never read as "nothing waits".
      const { rows: scope } = await sql<{ whole: boolean }>`SELECT coalesce('*' = ANY (ludy_kernel.ctx_le_scope()::text[]), false) AS whole`.execute(ctx.trx);
      if (scope[0]?.whole !== true) throw new DomainError(SIGNAL_PARTIAL_VIEW_CODE, 403, 'Quyền kết nối này chỉ xem được một phần hộp thư nên chưa kiểm tra được hội thoại chưa trả lời');
    }
    // A party and the parties marked as its duplicates are one contact (#5264): the CRM answers the kept party of a deal, and a thread may still name the duplicate it
    // was opened on, so resolve the asked parties and their duplicates on ludy_kernel.party first (BitmapOr on party_pkey + party_duplicate_of_idx), then probe
    // ludy_kernel.conversation via conversation_party_idx.
    const { rows } = await sql<{ party_id: string; conversation_id: string; since: Date }>`
      WITH asked_party AS (
        SELECT p.org_id, p.id,
               CASE WHEN p.id = ANY(${input.partyIds}::uuid[]) THEN p.id ELSE p.duplicate_of END AS asked_id
        FROM ludy_kernel.party p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND (p.id = ANY(${input.partyIds}::uuid[]) OR p.duplicate_of = ANY(${input.partyIds}::uuid[]))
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
  },
});

export const conversationSignalsQueries = [conversationUnansweredSignals];
