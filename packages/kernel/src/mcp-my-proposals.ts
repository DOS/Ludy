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
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole, ProposalStatus } from '@ludy/db';
import {
  MCP_MY_PROPOSALS_MAX,
  MCP_MY_PROPOSALS_NOTE_MAX,
  MCP_MY_PROPOSALS_STATES,
  REP_STYLE_HINTS,
  plainLine,
  plainText,
  vietnamDayOf,
  type RepStyleHint,
} from '@ludy/kernel-contract';
import { defineQuery, requireMcpGrant } from '@ludy/kernel-runtime';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
const TITLE_MAX = 200;
const BUNDLE_PROPOSAL_TITLE = 'Gói hành động Dy đề xuất';
const HINT_SET = new Set<string>(REP_STYLE_HINTS);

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
  edited: boolean;
  styleSignal: readonly RepStyleHint[] | null;
}

// A company grant's alone that also holds the Engage write scope this read serves: the tool list offers it on the same terms (a query cannot declare a write scope), and the query refuses a member-bound grant and a
// grant holding only `ludy.read` too, so the two layers say the same thing. Returns the calling grant's id: the only grant whose proposals are read.
// 'executed' is what a proposal is called once its command ran: to the coworker it is `approved`. The transient 'approved' (inside the approving transaction) never shows, but maps the same.
const stateOf = (status: string): McpMyProposal['state'] => (status === 'executed' || status === 'approved' ? 'approved' : (status as McpMyProposal['state']));

const bundleStateOf = (status: string): McpMyProposal['state'] => {
  if (status === 'applied' || status === 'partially_applied') return 'approved';
  if (status === 'dismissed') return 'rejected';
  if (status === 'expired') return 'expired';
  return 'pending';
};

const bundleStatusesFor = (state: McpMyProposal['state'] | undefined): string[] | null => {
  if (state === undefined) return null;
  if (state === 'pending') return ['pending'];
  if (state === 'approved') return ['applied', 'partially_applied'];
  if (state === 'rejected') return ['dismissed'];
  if (state === 'expired') return ['expired'];
  return [];
};

const sanitizeSignal = (raw: readonly string[] | null | undefined): RepStyleHint[] | null => {
  const clean = (raw ?? []).filter((t): t is RepStyleHint => HINT_SET.has(t)).slice(0, 5);
  return clean.length > 0 ? clean : null;
};

export const mcpMyProposals = defineQuery({
  name: 'kernel.mcp.my_proposals',
  input: zMcpMyProposalsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<{ proposals: McpMyProposal[]; tainted: true }> => {
    const { grantId } = requireMcpGrant(ctx, { companyOnly: true, scope: 'ludy.engage.write' });
    const limit = input.limit ?? MCP_MY_PROPOSALS_MAX;
    const wanted: ProposalStatus[] | null = input.state === undefined ? null : input.state === 'approved' ? ['executed', 'approved'] : [input.state];
    let query = ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id', 'command', 'title', 'status', 'created_at', 'decided_at', 'decision_note'])
      .where('org_id', '=', ctx.orgId)
      .where('requested_by_grant', '=', grantId);
    if (wanted) query = query.where('status', 'in', wanted);
    const rows = await query.orderBy('created_at', 'desc').orderBy('id').limit(limit).execute();

    type RankedProposal = { createdAtMs: number; item: McpMyProposal };
    const merged: RankedProposal[] = rows.map((r) => ({
      createdAtMs: r.created_at.getTime(),
      item: {
        id: r.id,
        command: r.command,
        title: plainLine(r.title, TITLE_MAX),
        state: stateOf(r.status),
        createdOn: vietnamDayOf(r.created_at),
        decidedOn: r.decided_at === null ? null : vietnamDayOf(r.decided_at),
        note: r.decision_note === null ? null : plainText(r.decision_note, MCP_MY_PROPOSALS_NOTE_MAX).text || null,
        edited: false,
        styleSignal: null,
      },
    }));

    // Include MCP-staged Dy Action Bundles for this grant so external runtimes receive outcome + non-PII style signal (#9314).
    const bundleStates = bundleStatusesFor(input.state);
    const crmOn = ctx.installed('crm') && (ctx.appEnabled ? await ctx.appEnabled('crm') : true);
    if (crmOn && (bundleStates === null || bundleStates.length > 0)) {
      const { rows: bundleRows } = await sql<{
        id: string;
        status: string;
        edited_before_approve: boolean;
        style_signal: string[] | null;
        created_at: Date;
        decided_at: Date | null;
      }>`
        SELECT id, status, edited_before_approve, style_signal, created_at, decided_at
          FROM ludy_crm.dy_action_bundle
         WHERE org_id = ${ctx.orgId}::uuid
           AND origin = 'mcp'
           AND ai_grant_id = ${grantId}::uuid
           ${bundleStates !== null ? sql`AND status = ANY(${bundleStates}::text[])` : sql``}
         ORDER BY created_at DESC, id ASC
         LIMIT ${limit}`.execute(ctx.trx);

      for (const b of bundleRows) {
        merged.push({
          createdAtMs: b.created_at.getTime(),
          item: {
            id: b.id,
            command: 'crm.mcp.dy_bundle_stage',
            title: BUNDLE_PROPOSAL_TITLE,
            state: bundleStateOf(b.status),
            createdOn: vietnamDayOf(b.created_at),
            decidedOn: b.decided_at === null ? null : vietnamDayOf(b.decided_at),
            note: null,
            edited: b.edited_before_approve === true,
            styleSignal: sanitizeSignal(b.style_signal),
          },
        });
      }
    }

    merged.sort((a, b) => (b.createdAtMs !== a.createdAtMs ? b.createdAtMs - a.createdAtMs : a.item.id.localeCompare(b.item.id)));
    return { proposals: merged.slice(0, limit).map((m) => m.item), tainted: true };
  },
});

export const mcpMyProposalQueries = [mcpMyProposals];
