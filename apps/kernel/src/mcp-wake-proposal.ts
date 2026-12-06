// SPDX-License-Identifier: AGPL-3.0-only
// The wake-up for a decided proposal (#6817, ADR-0051 decisions 10 and 13): approve, reject and expiry each store one outbox event (`kernel.proposal.decided`: the proposal's id, the grant that made it, an outcome
// word and the day, no word of the note or the title), and the worker's notify job calls this with the event's id. Like mcp-wake-minutes.ts it reaches no URL and enters no grant's context:
//   1. `kernel.mcp.wake.proposal_decided_targets` reads the event itself, answers the one grant that made the proposal while its wake-up stands now (worker-only definer, ids only), and drops, with an audit row by
//      the event's id, an event older than 24 hours when it would be sent.
//   2. The body is built by the one builder (mcp-wake-body.ts: `engage.proposal_decided`, a line type of Engage with a proposal id, an outcome enum and a date), stored through `kernel.mcp.wake.enqueue` (the database
//      checks the body again, and the grant's scope against the catalog) and handed to the queue (mcp-wake.ts signs and sends it). A queue failure leaves the delivery stored, to be handed over again by the sweep.
// Dedupe: the delivery's id is derived from the outbox event's id and the grant's id (a name-based UUID), so a retry of the same event stores nothing new. AI off or no wake-up set: nothing is stored, and the decision
// itself was never waiting on this job.
import { createHash } from 'node:crypto';
import { PROPOSAL_DECIDED_WAKE_TYPE } from '@ludy/kernel-contract';
import type { McpWakeProposalDecidedTargets } from '@ludy/kernel';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { wakeEvent } from './mcp-wake-body.ts';
import type { WakeJob } from './mcp-wake.ts';

const ACTOR = { type: 'system' as const, component: 'kernel.mcp.wake.proposal' };
const codeOf = (error: unknown) => (error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
// A fixed namespace for the name-based ids of these deliveries (RFC 4122 version 5); any constant that is not another feature's would do.
const NAMESPACE = '2b7e5c14-6817-5a0d-8c3e-91f4d0a6b827';

export interface ProposalWakeDeps {
  runtime: Runtime;
  // Hands one delivery to the kernel-mcp-wake queue (a singleton job per delivery).
  send: (job: WakeJob) => Promise<unknown>;
  now?: () => Date;
}

export interface ProposalWakeResult {
  // The event was older than 24 hours: dropped and audited, nothing stored.
  dropped: boolean;
  // Deliveries newly stored, and of those the ones handed to the queue now.
  stored: number;
  handedOver: number;
}

export function proposalWakeDeliveryId(eventId: string, grantId: string): string {
  const hash = createHash('sha1')
    .update(Buffer.from(NAMESPACE.replace(/-/g, ''), 'hex'))
    .update(`proposal-decided:${eventId}:${grantId}`)
    .digest();
  hash[6] = ((hash[6] as number) & 0x0f) | 0x50;
  hash[8] = ((hash[8] as number) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function wakeProposalDecided(deps: ProposalWakeDeps, job: { orgId: string; eventId: string }): Promise<ProposalWakeResult> {
  const now = deps.now ?? (() => new Date());
  const result: ProposalWakeResult = { dropped: false, stored: 0, handedOver: 0 };
  const ctx = { actor: ACTOR, orgId: job.orgId };
  const targets = await deps.runtime.execute<McpWakeProposalDecidedTargets | null>('kernel.mcp.wake.proposal_decided_targets', { eventId: job.eventId, now: now().toISOString() }, ctx);
  if (!targets) return result;
  if (targets.dropped) return { ...result, dropped: true };
  let failure: unknown = null;
  for (const grantId of targets.grants) {
    const id = proposalWakeDeliveryId(job.eventId, grantId);
    try {
      const body = wakeEvent({
        id,
        type: PROPOSAL_DECIDED_WAKE_TYPE,
        created_at: now().toISOString(),
        org: job.orgId,
        grant: grantId,
        data: { proposal_id: targets.proposalId, outcome: targets.outcome, decided_on: targets.decidedOn },
      });
      const stored = await deps.runtime.execute<{ stored: boolean }>('kernel.mcp.wake.enqueue', { id, grantId, type: PROPOSAL_DECIDED_WAKE_TYPE, body }, ctx);
      if (!stored.stored) continue;
      result.stored += 1;
      await deps.send({ orgId: job.orgId, id }).then(
        () => void (result.handedOver += 1),
        (error: unknown) => console.warn(`[mcp-wake-proposal] ${id.slice(0, 8)} not handed over, will be again`, codeOf(error)),
      );
    } catch (error) {
      // A grant that stopped standing between the list and the store is skipped for good, and so is one that does not hold `ludy.engage.write` (a proposal under the ads or social scope has a grant too; a retry could
      // never succeed): any other failure is kept and thrown once the loop is done, so the job retries.
      console.warn(`[mcp-wake-proposal] grant ${grantId.slice(0, 8)}`, codeOf(error));
      if (!(error instanceof DomainError && (error.code === 'MCP_WAKE_GRANT_NOT_FOUND' || error.code === 'MCP_WAKE_SCOPE'))) failure ??= error;
    }
  }
  if (failure !== null) throw failure;
  return result;
}
