// SPDX-License-Identifier: AGPL-3.0-only
// Port wiring tests for DraftBudget refund on .start failure (#6543): verifies that runMeetingPayPromise
// and runMeetingFollowupReply unconditionally refund their DraftBudget slot when .start throws any error.
import { describe, expect, it, vi } from 'vitest';
import type { AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { FOLLOWUP_REPLY_MESSAGE_CHARS_MAX, type FollowupReplyFacts, type PayPromiseFacts } from '@ludy/kernel-contract';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { runMeetingFollowupReply, runMeetingPayPromise } from '../src/member-vy-ports.ts';

const ORG_ID = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a01';
const MEETING_ID = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a02';
const ITEM_ID = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a03';
const PARTY_ID = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a04';
const CONV_ID = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a05';
const MSG_ID = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a06';
const RUN_ID = '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a07';
const RECORDER: UserActor = { type: 'user', userId: '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a08', aal: 'aal1' };
const METER: AiMeter = { admit: async () => undefined, record: async () => undefined };

const PAY_PROMISE_FACTS: PayPromiseFacts = {
  meetingDay: '2026-12-01',
  today: '2026-12-01',
  maxDay: '2028-11-30',
  language: 'vi',
  overdueInvoiceCount: 1,
  lines: [{ sourceKind: 'decision', sourceIndex: 0, itemId: null, text: 'Khách hẹn thứ Sáu tuần sau chuyển khoản.' }],
  parties: [{ partyId: PARTY_ID, name: 'Công ty A', pausedUntil: null }],
};

const FOLLOWUP_REPLY_FACTS: FollowupReplyFacts = {
  meetingId: MEETING_ID,
  language: 'vi',
  inboxAccess: true,
  items: [{ id: ITEM_ID, title: 'Gửi báo giá', who: 'Khách', when: '2026-12-05' }],
  replies: [{ id: MSG_ID, conversationId: CONV_ID, address: 'khach@example.com', receivedAt: '2026-12-02T03:00:00Z', text: 'Ok em' }],
};

describe('DraftBudget refund on .start failure (#6543)', () => {
  it('runMeetingPayPromise refunds DraftBudget slot on non-exhausted .start errors', async () => {
    let startAttempts = 0;
    const runtime = {
      query: async (name: string) => {
        if (name === 'meetings.pay_promise.status') return { meetingId: MEETING_ID, enabled: true, reason: null };
        if (name === 'meetings.pay_promise.facts') return PAY_PROMISE_FACTS;
        throw new Error(`Unexpected query: ${name}`);
      },
      execute: async (name: string) => {
        if (name === 'meetings.pay_promise.start') {
          startAttempts += 1;
          if (startAttempts === 1) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
          if (startAttempts === 2) throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Budget exhausted');
          return { meetingId: MEETING_ID, runId: RUN_ID };
        }
        if (name === 'kernel.member_vy.result.store') return { stored: true, status: 'ready' };
        throw new Error(`Unexpected command: ${name}`);
      },
    } as unknown as Runtime;
    const model: ModelPort = {
      generate: async () => ({ text: '{"proposal":null}', usage: { inputTokens: 10, outputTokens: 5 } }),
    };

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
      const deps = { runtime, model, meter: () => METER, budget, timeoutMs: 2000 };

      // 1. Non-exhausted error from .start rethrows and refunds the single budget slot.
      await expect(runMeetingPayPromise(deps, ORG_ID, RECORDER, MEETING_ID)).rejects.toMatchObject({ code: 'SUMMARY_OFF' });

      // 2. Slot is still free (never PAY_PROMISE_BUSY); AI_BUDGET_EXHAUSTED also refunds.
      const r2 = await runMeetingPayPromise(deps, ORG_ID, RECORDER, MEETING_ID);
      expect(r2).toEqual({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED', proposal: null, parties: PAY_PROMISE_FACTS.parties, dropped: 0 });

      // 3. Slot is still free for the third attempt.
      const r3 = await runMeetingPayPromise(deps, ORG_ID, RECORDER, MEETING_ID);
      expect(r3).toEqual({ state: 'none', errorCode: null, proposal: null, parties: PAY_PROMISE_FACTS.parties, dropped: 0 });
      expect(startAttempts).toBe(3);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('runMeetingFollowupReply refunds DraftBudget slot on non-exhausted .start errors', async () => {
    let startAttempts = 0;
    const runtime = {
      query: async (name: string) => {
        if (name === 'meetings.followup.reply_status') return { meetingId: MEETING_ID, enabled: true, reason: null };
        if (name === 'meetings.followup.reply_facts') return FOLLOWUP_REPLY_FACTS;
        throw new Error(`Unexpected query: ${name}`);
      },
      execute: async (name: string) => {
        if (name === 'meetings.followup.reply_start') {
          startAttempts += 1;
          if (startAttempts === 1) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
          if (startAttempts === 2) throw new DomainError('VY_RUN_BUSY', 429, 'Run already active');
          return { meetingId: MEETING_ID, runId: RUN_ID };
        }
        if (name === 'kernel.member_vy.result.store') return { stored: true, status: 'ready' };
        throw new Error(`Unexpected command: ${name}`);
      },
    } as unknown as Runtime;
    const model: ModelPort = {
      generate: async () => ({ text: JSON.stringify({ items: [{ n: 1, status: 'no_word', r: null, quote: null }] }), usage: { inputTokens: 10, outputTokens: 5 } }),
    };

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
      const deps = { runtime, model, meter: () => METER, budget, timeoutMs: 2000 };

      // 1. Non-exhausted error from .start rethrows and refunds the single budget slot.
      await expect(runMeetingFollowupReply(deps, ORG_ID, RECORDER, MEETING_ID)).rejects.toMatchObject({ code: 'SUMMARY_OFF' });

      // 2. Slot is still free (never 429 FOLLOWUP_REPLY_BUSY from DraftBudget); VY_RUN_BUSY also refunds.
      const r2 = await runMeetingFollowupReply(deps, ORG_ID, RECORDER, MEETING_ID);
      expect(r2).toEqual({ state: 'failed', errorCode: 'FOLLOWUP_REPLY_BUSY', items: [], dropped: 0 });

      // 3. Slot is still free for the third attempt.
      const r3 = await runMeetingFollowupReply(deps, ORG_ID, RECORDER, MEETING_ID);
      expect(r3.state).toBe('checked');
      expect(startAttempts).toBe(3);
    } finally {
      errSpy.mockRestore();
    }
  });
});

// A reply cut at FOLLOWUP_REPLY_MESSAGE_CHARS_MAX may hide a retraction past the cut, so the port must hand the checker the `clipped` mark the facts carry (#7623).
describe('runMeetingFollowupReply carries the clipped mark of a reply to the checker (#7623)', () => {
  const OK_LINE = 'Mục hợp đồng bản cuối OK rồi, gửi qua để ký nhé.';
  // The facts hold the reply as the module cut it: the first characters only. The retraction that follows in the real mail is not in them.
  const CUT_TEXT = `${OK_LINE} ${'Cảm ơn anh đã gửi. '.repeat(100)}`.slice(0, FOLLOWUP_REPLY_MESSAGE_CHARS_MAX);

  const answerFor = async (clipped: boolean, withItem = true) => {
    const facts: FollowupReplyFacts = {
      meetingId: MEETING_ID,
      language: 'vi',
      inboxAccess: true,
      items: withItem ? [{ id: ITEM_ID, title: 'Gửi hợp đồng bản cuối', who: 'Lan', when: 'thứ Sáu' }] : [],
      replies: [
        {
          id: MSG_ID,
          conversationId: CONV_ID,
          address: 'khach@example.test',
          receivedAt: '2026-12-02T03:00:00Z',
          text: CUT_TEXT,
          ...(clipped ? { clipped: true as const } : {}),
        },
      ],
    };
    const runtime = {
      query: async (name: string) => {
        if (name === 'meetings.followup.reply_status') return { meetingId: MEETING_ID, enabled: true, reason: null };
        if (name === 'meetings.followup.reply_facts') return facts;
        throw new Error(`Unexpected query: ${name}`);
      },
      execute: async (name: string) => {
        if (name === 'meetings.followup.reply_start') return { meetingId: MEETING_ID, runId: RUN_ID };
        if (name === 'kernel.member_vy.result.store') return { stored: true, status: 'ready' };
        throw new Error(`Unexpected command: ${name}`);
      },
    } as unknown as Runtime;
    const model: ModelPort = {
      generate: async () => ({
        text: JSON.stringify({ items: [{ n: 1, status: 'confirmed', r: 1, quote: OK_LINE }] }),
        usage: { inputTokens: 10, outputTokens: 5 },
      }),
    };
    const budget = new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 5 });
    return runMeetingFollowupReply({ runtime, model, meter: () => METER, budget, timeoutMs: 2000 }, ORG_ID, RECORDER, MEETING_ID);
  };

  it('keeps the confirmation of a whole reply, and drops it to no_word when the reply was cut', async () => {
    expect(CUT_TEXT).toHaveLength(FOLLOWUP_REPLY_MESSAGE_CHARS_MAX);
    const whole = await answerFor(false);
    expect(whole.items).toMatchObject([{ status: 'confirmed', quote: OK_LINE }]);
    expect(whole.dropped).toBe(0);
    expect(whole.repliesClipped).toBeUndefined();

    const cut = await answerFor(true);
    expect(cut.items).toMatchObject([{ status: 'no_word', quote: null, address: null }]);
    expect(cut.dropped).toBe(1);
    // The answer says how many replies were cut, so the panel can say a retraction after the cut is not seen (#7634).
    expect(cut.repliesClipped).toBe(1);
  });

  // The early "nothing to check" return (no action item to judge) still says a reply was read in part, so the panel does not hide it behind the empty answer.
  it('keeps the clipped count on the nothing-to-check answer, and nothing when no reply was cut', async () => {
    const cut = await answerFor(true, false);
    expect(cut).toEqual({ state: 'none', errorCode: null, items: [], dropped: 0, repliesClipped: 1 });
    const whole = await answerFor(false, false);
    expect(whole).toEqual({ state: 'none', errorCode: null, items: [], dropped: 0 });
  });
});
