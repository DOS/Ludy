// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { dispatchMessengerVyMention } from '../src/messenger-vy.ts';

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
  it('degrades cleanly to disabled when AI is off without calling model or runtime', async () => {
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
      model: null,
      budget: new DraftBudget({ perUserPerMinute: 6, perOrgPerMinute: 30 }),
    });
    expect(res).toEqual({
      status: 'disabled',
      replyMessageId: null,
      note: 'AI is disabled for this deployment',
    });
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('returns not_allowed when member lacks vy.use access without calling model', async () => {
    const runtime = makeRuntime({ allowed: false });
    const model: ModelPort = {
      generate: vi.fn(async () => ({ text: 'Should not run', usage: { inputTokens: 1, outputTokens: 1 } })),
    };
    const res = await dispatchMessengerVyMention({
      runtime,
      orgId: ORG_ID,
      actor: ACTOR,
      channelId: CHANNEL_ID,
      parentMessageId: null,
      triggerMessageId: MESSAGE_ID,
      body: '@Vy check status',
      aiEnabled: true,
      model,
      budget: new DraftBudget({ perUserPerMinute: 6, perOrgPerMinute: 30 }),
    });
    expect(res.status).toBe('not_allowed');
    expect(model.generate).not.toHaveBeenCalled();
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('skips model call on idempotent replay when Vy reply already exists', async () => {
    const runtime = makeRuntime({ allowed: true, existingReplyId: REPLY_ID });
    const model: ModelPort = {
      generate: vi.fn(async () => ({ text: 'Should not run', usage: { inputTokens: 1, outputTokens: 1 } })),
    };
    const res = await dispatchMessengerVyMention({
      runtime,
      orgId: ORG_ID,
      actor: ACTOR,
      channelId: CHANNEL_ID,
      parentMessageId: null,
      triggerMessageId: MESSAGE_ID,
      body: '@Vy check status',
      aiEnabled: true,
      model,
      budget: new DraftBudget({ perUserPerMinute: 6, perOrgPerMinute: 30 }),
    });
    expect(res).toEqual({ status: 'replied', replyMessageId: REPLY_ID, note: null });
    expect(model.generate).not.toHaveBeenCalled();
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('returns kill_switched when gm kill switch is active', async () => {
    const runtime = makeRuntime({ stopped: true });
    const model: ModelPort = {
      generate: vi.fn(async () => ({ text: 'Should not run', usage: { inputTokens: 1, outputTokens: 1 } })),
    };
    const res = await dispatchMessengerVyMention({
      runtime,
      orgId: ORG_ID,
      actor: ACTOR,
      channelId: CHANNEL_ID,
      parentMessageId: null,
      triggerMessageId: MESSAGE_ID,
      body: '@Vy check status',
      aiEnabled: true,
      model,
      budget: new DraftBudget({ perUserPerMinute: 6, perOrgPerMinute: 30 }),
    });
    expect(res.status).toBe('kill_switched');
    expect(model.generate).not.toHaveBeenCalled();
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('calls ModelPort with messenger.vy_mention feature and persists reply via messenger.message.vy_reply', async () => {
    const runtime = makeRuntime();
    const model: ModelPort = {
      generate: vi.fn(async () => ({
        text: 'Cashflow looks healthy this week.',
        usage: { inputTokens: 42, outputTokens: 18 },
      })),
    };

    const res = await dispatchMessengerVyMention({
      runtime,
      orgId: ORG_ID,
      actor: ACTOR,
      channelId: CHANNEL_ID,
      parentMessageId: null,
      triggerMessageId: MESSAGE_ID,
      body: '@Vy how is cashflow?',
      aiEnabled: true,
      model,
      budget: new DraftBudget({ perUserPerMinute: 6, perOrgPerMinute: 30 }),
    });

    expect(res).toEqual({ status: 'replied', replyMessageId: REPLY_ID, note: null });
    expect(model.generate).toHaveBeenCalledWith(
      { orgId: ORG_ID, memberUserId: USER_ID },
      expect.objectContaining({
        feature: 'messenger.vy_mention',
        user: 'how is cashflow?',
      }),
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
    const model: ModelPort = {
      generate: vi.fn(async () => {
        throw new AiBudgetExhaustedError('org', null);
      }),
    };

    const res = await dispatchMessengerVyMention({
      runtime,
      orgId: ORG_ID,
      actor: ACTOR,
      channelId: CHANNEL_ID,
      parentMessageId: null,
      triggerMessageId: MESSAGE_ID,
      body: '@Vy summarize',
      aiEnabled: true,
      model,
      budget: new DraftBudget({ perUserPerMinute: 6, perOrgPerMinute: 30 }),
    });

    expect(res.status).toBe('budget_exhausted');
    expect(runtime.execute).not.toHaveBeenCalled();
  });
});
