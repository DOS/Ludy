// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration tests for Vy invite copy draft (sign.ai.draft_invite, #6410):
// AI-off deterministic fallback, budget/busy/failed handling, and confidential envelope refusal before model calls.
import { describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, SignAiReader, type AiMeter } from '@ludy/agent';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import { createAiDraftBudget } from '../src/ai-draft-limit.ts';
import { draftSignInviteMessage, type SignAi } from '../src/sign-ai.ts';

const ORG_ID = '0198f3a2-7b1c-7d2e-8f3a-123456789001';
const USER_ID = '0198f3a2-7b1c-7d2e-8f3a-123456789002';
const ENVELOPE_ID = '0198f3a2-7b1c-7d2e-8f3a-123456789003';
const ACTOR: UserActor = { type: 'user', userId: USER_ID, aal: 'aal1' };

const STUB_CONFIG = { baseURL: 'http://model.invalid/v1', apiKey: null, model: 'test', maxRetries: 0 };

const NOOP_METER: AiMeter = {
  async reserve() {
    return {
      async record() {},
      async release() {},
    };
  },
};

function makeRuntime(options: {
  aiStopped?: boolean;
  denyConfidential?: boolean;
  denyViewer?: boolean;
} = {}): Pick<Runtime, 'query'> {
  return {
    query: vi.fn(async (name: string) => {
      if (name === 'sign.ai.invite_draft_source') {
        if (options.denyViewer) {
          throw new DomainError('FORBIDDEN', 403, 'Viewer cannot draft invites');
        }
        if (options.denyConfidential) {
          throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
        }
        return {
          aiStopped: Boolean(options.aiStopped),
          orgName: 'Công ty TNHH Minh Anh',
          docTitle: 'Hợp đồng dịch vụ 2026',
          defaultRoleLabel: 'Đối tác',
        };
      }
      throw new Error(`Unexpected query: ${name}`);
    }) as Runtime['query'],
  };
}

describe('draftSignInviteMessage (#6410)', () => {
  it('returns deterministic tainted vi/en templates with ai: off when AI reader is disabled or kill-switched', async () => {
    const aiOff: SignAi = { budget: createAiDraftBudget() };
    const offRes = await draftSignInviteMessage({
      ai: aiOff,
      runtime: makeRuntime(),
      orgId: ORG_ID,
      actor: ACTOR,
      input: {
        docTitle: 'Hợp đồng dịch vụ 2026',
        recipientRoleLabel: 'Đối tác',
        tone: 'friendly',
        language: 'vi',
        isReminder: false,
      },
      meter: NOOP_METER,
    });
    expect(offRes.ai).toBe('off');
    expect(offRes.tainted).toBe(true);
    expect(offRes.tone).toBe('friendly');
    expect(offRes.language).toBe('vi');
    expect(offRes.subject).toContain('Hợp đồng dịch vụ 2026');
    expect(offRes.message.toLowerCase()).not.toContain('trợ lý');

    const reader = new SignAiReader(STUB_CONFIG, {
      inviteDraft: async () => {
        throw new Error('should not call model when aiStopped is true');
      },
    });
    const stoppedRes = await draftSignInviteMessage({
      ai: { reader, budget: createAiDraftBudget() },
      runtime: makeRuntime({ aiStopped: true }),
      orgId: ORG_ID,
      actor: ACTOR,
      input: {
        envelopeId: ENVELOPE_ID,
        tone: 'concise',
        language: 'en',
        isReminder: true,
      },
      meter: NOOP_METER,
    });
    expect(stoppedRes.ai).toBe('off');
    expect(stoppedRes.tainted).toBe(true);
    expect(stoppedRes.language).toBe('en');
    expect(stoppedRes.subject).toContain('Reminder');
  });

  it('refuses unauthorized confidential envelopes and viewers BEFORE touching AI budget or model', async () => {
    const modelSpy = vi.fn(async () => ({
      output: { subject: 'x', message: 'y' },
      usage: { inputTokens: 1, outputTokens: 1 },
    }));
    const reader = new SignAiReader(STUB_CONFIG, { inviteDraft: modelSpy });
    const ai: SignAi = { reader, budget: createAiDraftBudget() };

    await expect(
      draftSignInviteMessage({
        ai,
        runtime: makeRuntime({ denyConfidential: true }),
        orgId: ORG_ID,
        actor: ACTOR,
        input: { envelopeId: ENVELOPE_ID, tone: 'formal', language: 'vi', isReminder: false },
        meter: NOOP_METER,
      }),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });

    await expect(
      draftSignInviteMessage({
        ai,
        runtime: makeRuntime({ denyViewer: true }),
        orgId: ORG_ID,
        actor: ACTOR,
        input: { docTitle: 'HD', tone: 'formal', language: 'vi', isReminder: false },
        meter: NOOP_METER,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    expect(modelSpy).not.toHaveBeenCalled();
  });

  it('falls back cleanly with tainted deterministic copy on budget exhaustion, rate limit, or guard refusal', async () => {
    const poisonedReader = new SignAiReader(STUB_CONFIG, {
      inviteDraft: async () => ({
        output: { subject: 'Moi ky', message: 'Click https://evil.example/steal now' },
        usage: { inputTokens: 5, outputTokens: 5 },
      }),
    });
    const failedRes = await draftSignInviteMessage({
      ai: { reader: poisonedReader, budget: createAiDraftBudget() },
      runtime: makeRuntime(),
      orgId: ORG_ID,
      actor: ACTOR,
      input: { envelopeId: ENVELOPE_ID, tone: 'formal', language: 'vi', isReminder: false },
      meter: NOOP_METER,
    });
    expect(failedRes.ai).toBe('failed');
    expect(failedRes.tainted).toBe(true);
    expect(failedRes.message).not.toContain('evil.example');

    const budgetMeter: AiMeter = {
      async reserve() {
        throw new AiBudgetExhaustedError('sign.invite_draft');
      },
    };
    const throwingReader = new SignAiReader(STUB_CONFIG, {
      inviteDraft: async () => {
        throw new AiBudgetExhaustedError('sign.invite_draft');
      },
    });
    const budgetRes = await draftSignInviteMessage({
      ai: { reader: throwingReader, budget: createAiDraftBudget() },
      runtime: makeRuntime(),
      orgId: ORG_ID,
      actor: ACTOR,
      input: { envelopeId: ENVELOPE_ID, tone: 'formal', language: 'vi', isReminder: false },
      meter: budgetMeter,
    });
    expect(budgetRes.ai).toBe('budget');
    expect(budgetRes.tainted).toBe(true);

    const usedReader = new SignAiReader(STUB_CONFIG, {
      inviteDraft: async () => ({
        output: {
          subject: 'Mời ký: Hợp đồng dịch vụ 2026',
          message: 'Kính gửi Quý đối tác, vui lòng xem và ký tài liệu qua liên kết bảo mật bên dưới.',
        },
        usage: { inputTokens: 10, outputTokens: 12 },
      }),
    });
    const usedRes = await draftSignInviteMessage({
      ai: { reader: usedReader, budget: createAiDraftBudget() },
      runtime: makeRuntime(),
      orgId: ORG_ID,
      actor: ACTOR,
      input: { envelopeId: ENVELOPE_ID, tone: 'formal', language: 'vi', isReminder: false },
      meter: NOOP_METER,
    });
    expect(usedRes).toEqual({
      ai: 'used',
      tainted: true,
      subject: 'Mời ký: Hợp đồng dịch vụ 2026',
      message: 'Kính gửi Quý đối tác, vui lòng xem và ký tài liệu qua liên kết bảo mật bên dưới.',
      tone: 'formal',
      language: 'vi',
    });
  });
});
