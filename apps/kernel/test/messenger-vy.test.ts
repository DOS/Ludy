// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError } from '@ludy/agent';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { dispatchMessengerVyMention, type MessengerVyResponder } from '../src/messenger-vy.ts';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const USER_ID = '00000000-0000-4000-8000-000000000002';
const CHANNEL_ID = '00000000-0000-4000-8000-000000000003';
const MESSAGE_ID = '00000000-0000-4000-8000-000000000004';
const REPLY_ID = '00000000-0000-4000-8000-000000000005';
const ACTOR: UserActor = { type: 'user', userId: USER_ID, aal: 'aal1' };

function makeRuntime(opts?: { allowed?: boolean; existingReplyId?: string | null; stopped?: boolean }): Runtime {
  return {
    query: vi.fn(async (name: string) => {
      if (name === 'messenger.message.vy_reply_status') {
        return { allowed: opts?.allowed ?? true, existingReplyId: opts?.existingReplyId ?? null };
      }
      return { stopped: opts?.stopped ?? false };
    }),
    execute: vi.fn(async () => ({ id: REPLY_ID })),
  } as unknown as Runtime;
}

describe('dispatchMessengerVyMention (#9580)', () => {
  it('degrades cleanly to disabled when AI is off without calling responder or runtime', async () => {
    const runtime = makeRuntime();
    const res = await dispatchMessengerVyMention({
      runtime,
      orgId: ORG_ID,
      actor: ACTOR,
      channelId: CHANNEL_ID,
      parentMessageId: null,
      triggerMessageId: MESSAGE_ID,
      body: '@Vy summarize cashflow',
      aiEnabled: false,
      responder: null,
      budget: new DraftBudget({ perUserPerMinute: 6, perOrgPerMinute: 30 }),
    });
    expect(res).toEqual({
      status: 'disabled',
      replyMessageId: null,
      note: 'AI is disabled for this deployment',
    });
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('returns not_allowed when member lacks vy.use access without calling responder', async () => {
    const runtime = makeRuntime({ allowed: false });
    const responder: MessengerVyResponder = vi.fn(async () => ({ text: 'Should not run' }));
    const res = await dispatchMessengerVyMention({
      runtime,
      orgId: ORG_ID,
      actor: ACTOR,
      channelId: CHANNEL_ID,
      parentMessageId: null,
      triggerMessageId: MESSAGE_ID,
      body: '@Vy check status',
      aiEnabled: true,
      responder,
      budget: new DraftBudget({ perUserPerMinute: 6, perOrgPerMinute: 30 }),
    });
    expect(res.status).toBe('not_allowed');
    expect(responder).not.toHaveBeenCalled();
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('skips responder on idempotent replay when Vy reply already exists', async () => {
    const runtime = makeRuntime({ allowed: true, existingReplyId: REPLY_ID });
    const responder: MessengerVyResponder = vi.fn(async () => ({ text: 'Should not run' }));
    const res = await dispatchMessengerVyMention({
      runtime,
      orgId: ORG_ID,
      actor: ACTOR,
      channelId: CHANNEL_ID,
      parentMessageId: null,
      triggerMessageId: MESSAGE_ID,
      body: '@Vy check status',
      aiEnabled: true,
      responder,
      budget: new DraftBudget({ perUserPerMinute: 6, perOrgPerMinute: 30 }),
    });
    expect(res).toEqual({ status: 'replied', replyMessageId: REPLY_ID, note: null });
    expect(responder).not.toHaveBeenCalled();
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('returns kill_switched when gm kill switch is active', async () => {
    const runtime = makeRuntime({ stopped: true });
    const responder: MessengerVyResponder = vi.fn(async () => ({ text: 'Should not run' }));
    const res = await dispatchMessengerVyMention({
      runtime,
      orgId: ORG_ID,
      actor: ACTOR,
      channelId: CHANNEL_ID,
      parentMessageId: null,
      triggerMessageId: MESSAGE_ID,
      body: '@Vy check status',
      aiEnabled: true,
      responder,
      budget: new DraftBudget({ perUserPerMinute: 6, perOrgPerMinute: 30 }),
    });
    expect(res.status).toBe('kill_switched');
    expect(responder).not.toHaveBeenCalled();
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('calls responder and persists validated reply via messenger.message.vy_reply', async () => {
    const runtime = makeRuntime();
    const responder: MessengerVyResponder = vi.fn(async () => ({
      text: 'Cashflow looks healthy this week.',
    }));

    const res = await dispatchMessengerVyMention({
      runtime,
      orgId: ORG_ID,
      actor: ACTOR,
      channelId: CHANNEL_ID,
      parentMessageId: null,
      triggerMessageId: MESSAGE_ID,
      body: '@Vy how is cashflow?',
      aiEnabled: true,
      responder,
      budget: new DraftBudget({ perUserPerMinute: 6, perOrgPerMinute: 30 }),
    });

    expect(res).toEqual({ status: 'replied', replyMessageId: REPLY_ID, note: null });
    expect(responder).toHaveBeenCalledWith(
      expect.objectContaining({
        user: 'how is cashflow?',
      }),
      expect.any(AbortSignal),
    );
    expect(runtime.execute).toHaveBeenCalledWith(
      'messenger.message.vy_reply',
      expect.objectContaining({
        channelId: CHANNEL_ID,
        body: 'Cashflow looks healthy this week.',
        clientIdempotencyKey: `vy-reply:${MESSAGE_ID}`,
      }),
      expect.objectContaining({
        orgId: ORG_ID,
        idempotencyKey: `vy-reply:${MESSAGE_ID}`,
      }),
    );
  });

  it('returns budget_exhausted when AI budget meter refuses the call', async () => {
    const runtime = makeRuntime();
    const responder: MessengerVyResponder = vi.fn(async () => {
      throw new AiBudgetExhaustedError('org', null);
    });

    const res = await dispatchMessengerVyMention({
      runtime,
      orgId: ORG_ID,
      actor: ACTOR,
      channelId: CHANNEL_ID,
      parentMessageId: null,
      triggerMessageId: MESSAGE_ID,
      body: '@Vy summarize',
      aiEnabled: true,
      responder,
      budget: new DraftBudget({ perUserPerMinute: 6, perOrgPerMinute: 30 }),
    });

    expect(res.status).toBe('budget_exhausted');
    expect(runtime.execute).not.toHaveBeenCalled();
  });
});
