// SPDX-License-Identifier: AGPL-3.0-only
// The event a person's decision raises for the connected AI app that made the proposal (#6817, ADR-0051 decisions 10 and 13): approve, reject and expiry each call this once, in the transaction that records the decision,
// so the event exists exactly when the decision does. A proposal nobody connected an app for (an invoice, an org-chart agent's, a person's) has no grant and raises nothing. The payload is ids, one outcome word and a
// day, never the note or the title; the worker turns it into the wake `engage.proposal_decided` for that grant (apps/kernel/src/mcp-wake-proposal.ts) and the grant reads the note through `ludy_my_proposals`.
import { PROPOSAL_DECIDED_EVENT, vietnamDayOf, type ProposalDecidedOutcome } from '@ludy/kernel-contract';
import type { CommandContext } from '@ludy/kernel-runtime';

export async function emitProposalDecided(
  ctx: Pick<CommandContext, 'emit' | 'now'>,
  proposal: { id: string; requested_by_grant: string | null },
  outcome: ProposalDecidedOutcome,
): Promise<void> {
  if (proposal.requested_by_grant === null) return;
  await ctx.emit(PROPOSAL_DECIDED_EVENT, { proposalId: proposal.id, grantId: proposal.requested_by_grant, outcome, decidedOn: vietnamDayOf(ctx.now) });
}
