// SPDX-License-Identifier: AGPL-3.0-only
// Port wiring tests for meeting quote check (#6366): verifies that runMeetingQuoteCheck generates a single
// 16-hex-char nonce for both preflight sizing and checkQuoteAgainstMinutes, eliminating the gap where a
// payload in the 59,969..60,000 byte preflight window used to pass preflight and fail without refunding DraftBudget.
import { describe, expect, it, vi } from 'vitest';
import type { AiMeter } from '@ludy/agent';
import { QUOTE_CHECK_LIMITS, serializeQuoteCheckSubject, type ModelPort } from '@ludy/agent/member-vy';
import type { QuoteCheckFacts } from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { runMeetingQuoteCheck } from '../src/member-vy-ports.ts';

const ORG_ID = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a01';
const QUOTE_ID = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a02';
const DEAL_ID = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a03';
const MEETING_ID = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a04';
const RUN_ID = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a05';
const SELLER: UserActor = { type: 'user', userId: '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a06', aal: 'aal1' };
const METER: AiMeter = { admit: async () => undefined, record: async () => undefined };

function makeFacts(notes: string): QuoteCheckFacts {
  return {
    quoteId: QUOTE_ID,
    dealId: DEAL_ID,
    language: 'vi',
    quote: {
      validUntil: '2026-12-31',
      subtotal: '10000000',
      vatAmount: '1000000',
      total: '11000000',
      notes,
      terms: 'Thanh toan 100% sau nghiem thu.',
      lines: [
        {
          lineNo: 1,
          kind: 'item',
          description: 'Goi CRM tieu chuan',
          unit: 'goi',
          quantity: '1',
          unitPrice: '10000000',
          discountPercent: '0',
          vatRate: '10',
          amount: '10000000',
        },
      ],
    },
    meetings: [
      {
        meetingId: MEETING_ID,
        heldOn: '2026-11-20',
        decisions: [{ index: 1, text: 'Chot giam gia 10% cho Goi CRM tieu chuan.' }],
        items: [],
      },
    ],
  };
}

function makeRuntime(getFacts: () => QuoteCheckFacts) {
  const stored: Array<{ status: string; errorCode?: string | undefined }> = [];
  const runtime = {
    query: async (name: string) => {
      if (name === 'meetings.quote_check.status') {
        return {
          quoteId: QUOTE_ID,
          available: true,
          enabled: true,
          reason: null,
          meetingCount: 1,
          estimate: { inputTokens: 100, outputTokens: 50, cost: null },
        };
      }
      if (name === 'meetings.quote_check.facts') return getFacts();
      throw new Error(`Unexpected query: ${name}`);
    },
    execute: async (name: string, input: { outcome?: { status: string; errorCode?: string } }) => {
      if (name === 'meetings.quote_check.start') return { quoteId: QUOTE_ID, runId: RUN_ID };
      if (name === 'kernel.member_vy.result.store') {
        if (input.outcome) stored.push(input.outcome);
        return { stored: true, status: input.outcome?.status === 'failed' ? 'failed' : 'ready' };
      }
      throw new Error(`Unexpected command: ${name}`);
    },
  } as unknown as Runtime;
  return { runtime, stored };
}

describe('runMeetingQuoteCheck preflight nonce alignment (#6366)', () => {
  it('rejects boundary payloads over the 16-char nonce cap in preflight, refunds DraftBudget, and passes exact 60,000-byte payloads', async () => {
    const sampleNonce = '0123456789abcdef';
    const baseBytes = new TextEncoder().encode(serializeQuoteCheckSubject(makeFacts('x'), sampleNonce)).length;
    const exactNotesLen = 1 + (QUOTE_CHECK_LIMITS.sourceBytes - baseBytes);

    const exactFacts = makeFacts('x'.repeat(exactNotesLen));
    const overByOneFacts = makeFacts('x'.repeat(exactNotesLen + 1));
    const overAtPreflightCapFacts = makeFacts('x'.repeat(exactNotesLen + 28));

    expect(new TextEncoder().encode(serializeQuoteCheckSubject(exactFacts, sampleNonce)).length).toBe(QUOTE_CHECK_LIMITS.sourceBytes);
    // Both boundary payloads would have passed the legacy 9-char 'preflight' nonce (<= 60,000 bytes).
    expect(new TextEncoder().encode(serializeQuoteCheckSubject(overByOneFacts, 'preflight')).length).toBeLessThanOrEqual(QUOTE_CHECK_LIMITS.sourceBytes);
    expect(new TextEncoder().encode(serializeQuoteCheckSubject(overAtPreflightCapFacts, 'preflight')).length).toBe(QUOTE_CHECK_LIMITS.sourceBytes);

    let currentFacts = overByOneFacts;
    const { runtime, stored } = makeRuntime(() => currentFacts);
    const seenPrompts: string[] = [];
    const model: ModelPort = {
      generate: async (_who, prompt) => {
        seenPrompts.push(prompt.user);
        return { text: '{"discrepancies":[]}', usage: { inputTokens: 100, outputTokens: 20 } };
      },
    };
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
      const deps = { runtime, model, meter: () => METER, budget, timeoutMs: 2000 };

      const r1 = await runMeetingQuoteCheck(deps, ORG_ID, SELLER, QUOTE_ID);
      expect(r1).toEqual({ state: 'failed', errorCode: 'QUOTE_CHECK_TOO_LONG', discrepancies: [], dropped: 0 });
      expect(seenPrompts).toHaveLength(0);

      // Budget slot was refunded, so a second boundary call is still evaluated (never QUOTE_CHECK_BUSY).
      currentFacts = overAtPreflightCapFacts;
      const r2 = await runMeetingQuoteCheck(deps, ORG_ID, SELLER, QUOTE_ID);
      expect(r2).toEqual({ state: 'failed', errorCode: 'QUOTE_CHECK_TOO_LONG', discrepancies: [], dropped: 0 });
      expect(seenPrompts).toHaveLength(0);
      expect(stored).toEqual([
        { status: 'failed', errorCode: 'QUOTE_CHECK_TOO_LONG' },
        { status: 'failed', errorCode: 'QUOTE_CHECK_TOO_LONG' },
      ]);

      // Exact 60,000-byte payload with the 16-hex-char nonce passes both preflight and checkQuoteAgainstMinutes.
      currentFacts = exactFacts;
      const r3 = await runMeetingQuoteCheck(deps, ORG_ID, SELLER, QUOTE_ID);
      expect(r3).toEqual({ state: 'none', errorCode: null, discrepancies: [], dropped: 0 });
      expect(seenPrompts).toHaveLength(1);
      const match = /<quote-([0-9a-f]{16})>/.exec(seenPrompts[0] ?? '');
      expect(match?.[1]).toMatch(/^[0-9a-f]{16}$/);
      expect(seenPrompts[0]).toContain(`<subject-${match?.[1]}>`);
      expect(seenPrompts[0]).toContain(`<minutes-${match?.[1]}>`);
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe('the answer carries what the per-meeting caps left unread (#7623)', () => {
  it('passes the cut count of the facts to the answer, and nothing when nothing was cut', async () => {
    const model: ModelPort = { generate: async () => ({ text: '{"discrepancies":[]}', usage: { inputTokens: 100, outputTokens: 20 } }) };
    for (const [cut, expected] of [[4, { cut: 4 }], [undefined, {}]] as const) {
      const facts: QuoteCheckFacts = { ...makeFacts('Ghi chú'), ...(cut !== undefined ? { cut } : {}) };
      const { runtime } = makeRuntime(() => facts);
      const budget = new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 5 });
      const answer = await runMeetingQuoteCheck({ runtime, model, meter: () => METER, budget, timeoutMs: 2000 }, ORG_ID, SELLER, QUOTE_ID);
      expect(answer).toEqual({ state: 'none', errorCode: null, discrepancies: [], dropped: 0, ...expected });
    }
  });
});
