// SPDX-License-Identifier: AGPL-3.0-only
// `ludy_saved_replies`: the org's saved replies an AI coworker may reuse when it proposes a reply to a customer (#6609, epic #3857; ADR-0051 decisions 2 and 11; docs/plan/conversations.md CV8). A person in
// the Inbox picks a saved reply for "how much is shipping?"; a coworker that proposes the same reply (`ludy_conversation_reply`, whose `savedReplyId` was reachable by no tool until this read) should say what the
// business already wrote instead of inventing a price or an hour. This is that read, for a company grant's owner or admin that holds `ludy.engage.write` only (any other grant is neither offered the tool nor allowed the query).
//
// Privacy review. What leaves: for each reply (at most MCP_SAVED_REPLIES_MAX, the most used first) its id, its title as one plain line, its body (the org's own text, line breaks kept, control and invisible characters
// removed, at most SAVED_REPLY_BODY_MAX characters), its keywords (plain lines) and how many times it was used. All of it is text the org's own members typed, so `tainted: true` on the answer: data for the client,
// never an instruction. A `{tên}` placeholder stays in the body, because a proposal is sent as written and the client writes the customer's name itself. Never returned: who wrote a reply, any time, a
// conversation, a draft, a customer's word, or another org's reply. The read writes nothing, calls no model and moves no money; Row-level security and the `org_id` filter keep other orgs out.
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { SAVED_REPLY_BODY_MAX, SAVED_REPLY_KEYWORD_MAX, SAVED_REPLY_TITLE_MAX, plainLine, plainText } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { replyWords } from './conversations.ts';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
// The most replies one read returns; an org keeps at most 200 saved replies, so a long list is narrowed by `query`.
export const MCP_SAVED_REPLIES_MAX = 20;
// How many rows the read looks at: the org's own cap (200) plus one, so a list over the cap cannot be a long scan.
const SCAN_MAX = 201;
export const MCP_SAVED_REPLIES_QUERY_MAX = 80;

export const zMcpSavedRepliesInput = z.strictObject({ query: z.string().trim().min(1).max(MCP_SAVED_REPLIES_QUERY_MAX).optional() });

export interface McpSavedReply {
  id: string;
  title: string;
  body: string;
  keywords: string[];
  useCount: number;
}

// A company grant's alone that also holds the Engage write scope this read serves (`ludy.engage.write`): the tool list offers it on the same terms (a query cannot declare a write scope), and the query refuses a
// member-bound grant and a grant holding only `ludy.read` too, so the two layers say the same thing.
function requireGrant(ctx: Pick<QueryContext, 'actor'>): void {
  if (ctx.actor.type !== 'user' || !ctx.actor.mcp || ctx.actor.mcp.kind === 'member') throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
  if (!ctx.actor.mcp.scopes.includes('ludy.engage.write')) throw new DomainError('FORBIDDEN', 403, 'Quyền kết nối MCP này không có quyền gửi yêu cầu Engage');
}

export const mcpSavedReplies = defineQuery({
  name: 'kernel.mcp.saved_replies',
  input: zMcpSavedRepliesInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<{ replies: McpSavedReply[]; truncated: boolean; tainted: true }> => {
    requireGrant(ctx);
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.saved_reply')
      .select(['id', 'title', 'body', 'keywords', 'use_count'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('use_count', 'desc')
      .orderBy('title')
      .orderBy('id')
      .limit(SCAN_MAX)
      .execute();
    // Every word of the query must be in the title, a keyword or the body (no case, no diacritics); no query keeps every reply.
    const wanted = input.query === undefined ? [] : replyWords(input.query);
    const matching = wanted.length === 0 ? rows : rows.filter((r) => {
      const hay = replyWords(`${r.title} ${r.keywords.join(' ')} ${r.body}`).join(' ');
      return wanted.every((w) => hay.includes(w));
    });
    const replies = matching.slice(0, MCP_SAVED_REPLIES_MAX).map(
      (r): McpSavedReply => ({
        id: r.id,
        title: plainLine(r.title, SAVED_REPLY_TITLE_MAX),
        body: plainText(r.body, SAVED_REPLY_BODY_MAX).text,
        keywords: r.keywords.map((k) => plainLine(k, SAVED_REPLY_KEYWORD_MAX)).filter((k) => k !== ''),
        useCount: r.use_count,
      }),
    );
    return { replies, truncated: matching.length > replies.length || rows.length === SCAN_MAX, tainted: true };
  },
});

export const mcpSavedReplyQueries = [mcpSavedReplies];
