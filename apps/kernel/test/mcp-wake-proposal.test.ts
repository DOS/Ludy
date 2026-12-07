// SPDX-License-Identifier: AGPL-3.0-only
// The wake for a decided proposal (#6817): the worker's handler stores one body with a proposal id, an outcome word and a day for the one grant the targets command names, derives the delivery id from the
// event and the grant (a retry stores nothing new), drops a stale event, skips a grant that stopped standing and retries after any other failure; and the event the decision raises carries ids and words only.
import { describe, expect, it } from 'vitest';
import { PROPOSAL_DECIDED_EVENT, PROPOSAL_DECIDED_WAKE_TYPE } from '@ludy/kernel-contract';
import { emitProposalDecided } from '@ludy/kernel';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { proposalWakeDeliveryId, wakeProposalDecided } from '../src/mcp-wake-proposal.ts';

const ORG = '11111111-1111-4111-8111-111111111111';
const EVENT = '22222222-2222-4222-8222-222222222222';
const GRANT = '33333333-3333-4333-8333-333333333333';
const PROPOSAL = '44444444-4444-4444-8444-444444444444';
const NOW = new Date('2026-12-06T03:00:00.000Z');

function harness(targets: unknown, enqueue: (input: { id: string; grantId: string; type: string; body: Record<string, unknown> }) => Promise<{ stored: boolean }> = async () => ({ stored: true })) {
  const calls: Array<[string, unknown]> = [];
  const sent: Array<{ orgId: string; id: string }> = [];
  const runtime = {
    execute: async (name: string, input: unknown) => {
      calls.push([name, input]);
      return name === 'kernel.mcp.wake.proposal_decided_targets' ? targets : enqueue(input as never);
    },
  } as unknown as Runtime;
  return { calls, sent, deps: { runtime, send: async (job: { orgId: string; id: string }) => void sent.push(job), now: () => NOW } };
}
const decided = { proposalId: PROPOSAL, outcome: 'rejected', decidedOn: '2026-12-06', grants: [GRANT], dropped: false };

describe('the decided-proposal wake handler (#6817)', () => {
  it('stores one body of ids, the outcome and the day for the grant, and hands it to the queue', async () => {
    const h = harness(decided);
    expect(await wakeProposalDecided(h.deps, { orgId: ORG, eventId: EVENT })).toEqual({ dropped: false, stored: 1, handedOver: 1 });
    const enqueue = h.calls.find(([name]) => name === 'kernel.mcp.wake.enqueue')?.[1] as { id: string; grantId: string; type: string; body: { type: string; data: Record<string, string>; grant: string } };
    expect(enqueue.grantId).toBe(GRANT);
    expect(enqueue.type).toBe(PROPOSAL_DECIDED_WAKE_TYPE);
    expect(enqueue.id).toBe(proposalWakeDeliveryId(EVENT, GRANT));
    expect(enqueue.body.data).toEqual({ proposal_id: PROPOSAL, outcome: 'rejected', decided_on: '2026-12-06' });
    expect(enqueue.body.grant).toBe(GRANT);
    expect(h.sent).toEqual([{ orgId: ORG, id: enqueue.id }]);
  });

  it('derives the delivery id from the event and the grant: stable, and different for another event or grant', () => {
    expect(proposalWakeDeliveryId(EVENT, GRANT)).toBe(proposalWakeDeliveryId(EVENT, GRANT));
    expect(proposalWakeDeliveryId(EVENT, GRANT)).not.toBe(proposalWakeDeliveryId(EVENT, PROPOSAL));
    expect(proposalWakeDeliveryId(EVENT, GRANT)).not.toBe(proposalWakeDeliveryId(PROPOSAL, GRANT));
    expect(proposalWakeDeliveryId(EVENT, GRANT)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('stores nothing for a missing event, a stale one, or a grant whose wake-up does not stand; sends nothing when the store answers it already has it', async () => {
    expect(await wakeProposalDecided(harness(null).deps, { orgId: ORG, eventId: EVENT })).toEqual({ dropped: false, stored: 0, handedOver: 0 });
    const stale = harness({ ...decided, grants: [], dropped: true });
    expect(await wakeProposalDecided(stale.deps, { orgId: ORG, eventId: EVENT })).toEqual({ dropped: true, stored: 0, handedOver: 0 });
    expect(stale.calls.map(([n]) => n)).toEqual(['kernel.mcp.wake.proposal_decided_targets']);
    const none = harness({ ...decided, grants: [] });
    expect(await wakeProposalDecided(none.deps, { orgId: ORG, eventId: EVENT })).toEqual({ dropped: false, stored: 0, handedOver: 0 });
    const again = harness(decided, async () => ({ stored: false }));
    expect(await wakeProposalDecided(again.deps, { orgId: ORG, eventId: EVENT })).toEqual({ dropped: false, stored: 0, handedOver: 0 });
    expect(again.sent).toEqual([]);
  });

  it('skips a grant that stopped standing and throws any other failure so the job retries; a queue failure leaves the delivery stored', async () => {
    const gone = harness(decided, async () => {
      throw new DomainError('MCP_WAKE_GRANT_NOT_FOUND', 404, 'gone');
    });
    expect(await wakeProposalDecided(gone.deps, { orgId: ORG, eventId: EVENT })).toEqual({ dropped: false, stored: 0, handedOver: 0 });
    // A grant that does not hold the Engage write scope (an ads or social proposal's grant) is refused for good by the database: skipped, never retried.
    const wrongScope = harness(decided, async () => {
      throw new DomainError('MCP_WAKE_SCOPE', 403, 'scope');
    });
    expect(await wakeProposalDecided(wrongScope.deps, { orgId: ORG, eventId: EVENT })).toEqual({ dropped: false, stored: 0, handedOver: 0 });
    const broken = harness(decided, async () => {
      throw new Error('deadlock');
    });
    await expect(wakeProposalDecided(broken.deps, { orgId: ORG, eventId: EVENT })).rejects.toThrow('deadlock');
    const queue = harness(decided);
    queue.deps.send = async () => {
      throw new Error('queue down');
    };
    expect(await wakeProposalDecided(queue.deps, { orgId: ORG, eventId: EVENT })).toEqual({ dropped: false, stored: 1, handedOver: 0 });
  });
});

describe('the event a decision raises (#6817)', () => {
  const ctx = () => {
    const emitted: Array<[string, unknown]> = [];
    return { emitted, ctx: { now: NOW, emit: async (type: string, payload: unknown) => void emitted.push([type, payload]) } as never };
  };

  it('carries the proposal id, the grant, the outcome word and the day in Vietnam, and nothing else', async () => {
    for (const outcome of ['approved', 'rejected', 'expired'] as const) {
      const c = ctx();
      await emitProposalDecided(c.ctx, { id: PROPOSAL, requested_by_grant: GRANT }, outcome);
      expect(c.emitted).toEqual([[PROPOSAL_DECIDED_EVENT, { proposalId: PROPOSAL, grantId: GRANT, outcome, decidedOn: '2026-12-06' }]]);
    }
    // 18:00 UTC is already the next day in Vietnam.
    const late = { emitted: [] as Array<[string, unknown]> };
    await emitProposalDecided({ now: new Date('2026-12-06T18:00:00.000Z'), emit: async (type: string, payload: unknown) => void late.emitted.push([type, payload]) } as never, { id: PROPOSAL, requested_by_grant: GRANT }, 'approved');
    expect(late.emitted[0]).toEqual([PROPOSAL_DECIDED_EVENT, { proposalId: PROPOSAL, grantId: GRANT, outcome: 'approved', decidedOn: '2026-12-07' }]);
  });

  it('raises nothing for a proposal that no connected app made', async () => {
    const c = ctx();
    await emitProposalDecided(c.ctx, { id: PROPOSAL, requested_by_grant: null }, 'rejected');
    expect(c.emitted).toEqual([]);
  });
});
