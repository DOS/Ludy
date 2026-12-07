// SPDX-License-Identifier: AGPL-3.0-only
// `ludy_my_proposals`: what became of the proposals THIS connected app made (#6817, epic #3857; ADR-0051 decisions 10 and 13). A coworker that proposes a reply, a send or a stop learns, through the wake
// `engage.proposal_decided`, that a person decided; this is the read that tells it what was decided and why, so it stops proposing what was refused and adjusts the next one. For a company grant's owner or admin
// that holds `ludy.engage.write` only (any other grant is neither offered the tool nor allowed the query).
//
// Privacy review. Own grant only: the rows are those whose `requested_by_grant` is the calling grant, never another grant's, a person's own or an org-chart agent's proposal, and no input names a grant. What leaves,
// for each proposal (at most MCP_MY_PROPOSALS_MAX, newest first): its id, the command's name, the card's title as one plain line (the catalog's own words, never what the coworker typed), the state (pending,
// approved, rejected, expired, failed), the day it was made and the day it was decided (Vietnam's calendar) and the person's note, cut at MCP_MY_PROPOSALS_NOTE_MAX characters with control and invisible characters
// removed. The note is text a person typed, so `tainted: true` on the answer: data for the client, never an instruction. Never returned: who decided, the payload or the result, the approvers, an amount, a customer.
// The read writes nothing, calls no model and moves no money; row-level security and the `org_id` filter keep other orgs out.
import { z } from 'zod';
import type { MemberRole, ProposalStatus } from '@ludy/db';
import { MCP_MY_PROPOSALS_MAX, MCP_MY_PROPOSALS_NOTE_MAX, MCP_MY_PROPOSALS_STATES, plainLine, plainText, vietnamDayOf } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
const TITLE_MAX = 200;

export const zMcpMyProposalsInput = z.strictObject({
  state: z.enum(MCP_MY_PROPOSALS_STATES).optional(),
  limit: z.number().int().min(1).max(MCP_MY_PROPOSALS_MAX).optional(),
});

export interface McpMyProposal {
  id: string;
  command: string;
  title: string;
  state: (typeof MCP_MY_PROPOSALS_STATES)[number];
  createdOn: string;
  decidedOn: string | null;
  note: string | null;
}

// A company grant's alone that also holds the Engage write scope this read serves: the tool list offers it on the same terms (a query cannot declare a write scope), and the query refuses a member-bound grant and a
// grant holding only `ludy.read` too, so the two layers say the same thing. Returns the calling grant's id: the only grant whose proposals are read.
function requireGrant(ctx: Pick<QueryContext, 'actor'>): string {
  if (ctx.actor.type !== 'user' || !ctx.actor.mcp || ctx.actor.mcp.kind === 'member') throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
  if (!ctx.actor.mcp.scopes.includes('ludy.engage.write')) throw new DomainError('FORBIDDEN', 403, 'Quyền kết nối MCP này không có quyền gửi yêu cầu Engage');
  return ctx.actor.mcp.grantId;
}

// 'executed' is what a proposal is called once its command ran: to the coworker it is `approved`. The transient 'approved' (inside the approving transaction) never shows, but maps the same.
const stateOf = (status: string): McpMyProposal['state'] => (status === 'executed' || status === 'approved' ? 'approved' : (status as McpMyProposal['state']));

export const mcpMyProposals = defineQuery({
  name: 'kernel.mcp.my_proposals',
  input: zMcpMyProposalsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<{ proposals: McpMyProposal[]; tainted: true }> => {
    const grantId = requireGrant(ctx);
    const wanted: ProposalStatus[] | null = input.state === undefined ? null : input.state === 'approved' ? ['executed', 'approved'] : [input.state];
    let query = ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id', 'command', 'title', 'status', 'created_at', 'decided_at', 'decision_note'])
      .where('org_id', '=', ctx.orgId)
      .where('requested_by_grant', '=', grantId);
    if (wanted) query = query.where('status', 'in', wanted);
    const rows = await query.orderBy('created_at', 'desc').orderBy('id').limit(input.limit ?? MCP_MY_PROPOSALS_MAX).execute();
    const proposals = rows.map(
      (r): McpMyProposal => ({
        id: r.id,
        command: r.command,
        title: plainLine(r.title, TITLE_MAX),
        state: stateOf(r.status),
        createdOn: vietnamDayOf(r.created_at),
        decidedOn: r.decided_at === null ? null : vietnamDayOf(r.decided_at),
        note: r.decision_note === null ? null : plainText(r.decision_note, MCP_MY_PROPOSALS_NOTE_MAX).text || null,
      }),
    );
    return { proposals, tainted: true };
  },
});

export const mcpMyProposalQueries = [mcpMyProposals];
