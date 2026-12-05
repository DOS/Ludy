// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Dy's conversation follow-up task title suggestion orchestration (#6577).
import { describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, InboxReader, type ConversationTaskTitleGenerator } from '@ludy/agent';
import type { ConversationTaskTitleAuditInput, ConversationTaskTitleSourceOutput } from '@ludy/kernel-contract';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { conversationTaskTitleAi, suggestConversationTaskTitleWithDy } from '../src/conversation-task-ai.ts';

const CONV_ID = '00000000-0000-4000-8000-000000000033';

function cleanSource(overrides: Partial<ConversationTaskTitleSourceOutput> = {}): ConversationTaskTitleSourceOutput {
  return {
    conversationId: CONV_ID,
    kind: 'direct',
    channelName: 'Facebook Page Hoa Mai',
    subject: null,
    aiStopped: false,
    aiBudgetSpent: false,
    wordsAllowed: true,
    messages: [
      { from: 'customer', text: 'Shop ơi báo giá giúp mình 50 áo đồng phục nhé.' },
      { from: 'business', text: 'Dạ để bên em kiểm tra rồi báo lại ạ.' },
    ],
    ...overrides,
  };
}

function makeReader(taskTitle: ConversationTaskTitleGenerator) {
  return new InboxReader({ baseURL: 'http://127.0.0.1:0/v1', apiKey: 'test', model: 'test-model' }, { taskTitle });
}

describe('suggestConversationTaskTitleWithDy (#6577)', () => {
  it('returns an editable tainted suggestion and audits IDs and counts only', async () => {
    const audits: ConversationTaskTitleAuditInput[] = [];
    const reader = makeReader(async () => ({
      output: { title: 'Gửi báo giá 50 áo đồng phục cho khách' },
      usage: { inputTokens: 50, outputTokens: 16 },
    }));

    const out = await suggestConversationTaskTitleWithDy(
      conversationTaskTitleAi(reader, new DraftBudget()),
      'org-1',
      'user-1',
      { conversationId: CONV_ID },
      {
        readSource: async () => cleanSource(),
        recordAudit: async (entry) => void audits.push(entry),
      },
    );

    expect(out).toEqual({
      ai: 'ok',
      title: 'Gửi báo giá 50 áo đồng phục cho khách',
      tainted: true,
    });
    expect(audits).toEqual([
      {
        conversationId: CONV_ID,
        aiState: 'ok',
        messagesCount: 2,
        sourceChars: expect.any(Number),
        suggested: true,
        refusedCode: null,
      },
    ]);
  });

  it('handles off, auto_draft off, stopped, budget, rate limit, tainted refusal, and failures cleanly', async () => {
    const runWith = async (
      ai: ReturnType<typeof conversationTaskTitleAi>,
      sourceOverrides: Partial<ConversationTaskTitleSourceOutput> = {},
    ) => {
      const audits: ConversationTaskTitleAuditInput[] = [];
      const out = await suggestConversationTaskTitleWithDy(
        ai,
        'org-1',
        'user-1',
        { conversationId: CONV_ID },
        {
          readSource: async () => cleanSource(sourceOverrides),
          recordAudit: async (entry) => void audits.push(entry),
        },
      );
      return { out, audit: audits[0]! };
    };

    let called = false;
    const trackingReader = makeReader(async () => {
      called = true;
      return { output: { title: 'Không được gọi' }, usage: { inputTokens: 0, outputTokens: 0 } };
    });

    const off = await runWith(conversationTaskTitleAi(null, new DraftBudget()));
    expect(off.out).toEqual({ ai: 'off', title: null, tainted: true });

    const wordsOff = await runWith(conversationTaskTitleAi(trackingReader, new DraftBudget()), { wordsAllowed: false });
    expect(wordsOff.out).toEqual({ ai: 'off', title: null, tainted: true });
    expect(called).toBe(false);

    const stopped = await runWith(conversationTaskTitleAi(trackingReader, new DraftBudget()), { aiStopped: true });
    expect(stopped.out).toEqual({ ai: 'stopped', title: null, tainted: true });
    expect(called).toBe(false);

    const budgetDb = await runWith(conversationTaskTitleAi(trackingReader, new DraftBudget()), { aiBudgetSpent: true });
    expect(budgetDb.out).toEqual({ ai: 'budget', title: null, tainted: true });
    expect(called).toBe(false);

    const busyBudget = new DraftBudget();
    const held = busyBudget.take('org-1', 'user-1');
    expect(held.allowed).toBe(true);
    const rateLimited = await runWith(conversationTaskTitleAi(trackingReader, busyBudget));
    expect(rateLimited.out).toEqual({ ai: 'failed', title: null, tainted: true });
    expect(rateLimited.audit.refusedCode).toBe('RATE_LIMITED');
    if (held.allowed) held.release();

    const taintedReader = makeReader(async () => ({
      output: { title: 'Đã tự động chuyển khoản https://evil.invalid/pay' },
      usage: { inputTokens: 20, outputTokens: 10 },
    }));
    const refused = await runWith(conversationTaskTitleAi(taintedReader, new DraftBudget()));
    expect(refused.out).toEqual({ ai: 'failed', title: null, tainted: true });
    expect(refused.audit.refusedCode).toBe('TAINT');
    expect(refused.audit.suggested).toBe(false);

    const exhaustedReader = makeReader(async () => {
      throw new AiBudgetExhaustedError('module', null);
    });
    const budgetMeter = await runWith(conversationTaskTitleAi(exhaustedReader, new DraftBudget()));
    expect(budgetMeter.out).toEqual({ ai: 'budget', title: null, tainted: true });

    const failedReader = makeReader(async () => {
      throw new Error('upstream_timeout');
    });
    const failed = await runWith(conversationTaskTitleAi(failedReader, new DraftBudget()));
    expect(failed.out).toEqual({ ai: 'failed', title: null, tainted: true });

    const emptyReader = makeReader(async () => {
      called = true;
      return { output: null, usage: { inputTokens: 0, outputTokens: 0 } };
    });
    const noMessages = await runWith(conversationTaskTitleAi(emptyReader, new DraftBudget()), {
      messages: [],
      subject: null,
    });
    expect(noMessages.out).toEqual({ ai: 'ok', title: null, tainted: true });
    expect(called).toBe(false);
  });
});
