// SPDX-License-Identifier: AGPL-3.0-only
// Port wiring tests for DraftBudget refund on .start failure (#6543): verifies that runMeetingPayPromise
// and runMeetingFollowupReply unconditionally refund their DraftBudget slot when .start throws any error.
import { describe, expect, it, vi } from 'vitest';
import type { AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import type { FollowupReplyFacts, PayPromiseFacts } from '@ludy/kernel-contract';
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
