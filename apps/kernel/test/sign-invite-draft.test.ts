// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestration tests for Vy invite copy draft (sign.ai.draft_invite, #6410):
// AI-off deterministic fallback, budget/busy/failed handling, and confidential envelope refusal before model calls.
import { describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, SignAiReader, type AiMeter } from '@ludy/agent';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { draftSignInviteMessage, type SignAi } from '../src/sign-ai.ts';

const ORG_ID = '0198f3a2-7b1c-7d2e-8f3a-123456789001';
const USER_ID = '0198f3a2-7b1c-7d2e-8f3a-123456789002';
const ENVELOPE_ID = '0198f3a2-7b1c-7d2e-8f3a-123456789003';
const ACTOR: UserActor = { type: 'user', userId: USER_ID, aal: 'aal1' };

const STUB_CONFIG = { baseURL: 'http://model.invalid/v1', apiKey: null, model: 'test', maxRetries: 0 };

const NOOP_METER: AiMeter = {
  async admit() {},
  async record() {},
};

function makeRuntime(options: {
  aiStopped?: boolean;
  denyConfidential?: boolean;
  denyViewer?: boolean;
  confidentialKind?: 'hr_contract' | 'meeting_minutes';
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
        if (options.confidentialKind) {
          // What sign.ai.invite_draft_source answers for an HR contract or meeting minutes envelope (#8552).
          throw new DomainError(
            'SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN',
            403,
            'Vy invite drafts are not permitted on HR contract or meeting minutes envelopes',
          );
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
    const aiOff: SignAi = { reader: null, budget: new DraftBudget() };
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
      ai: { reader, budget: new DraftBudget() },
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
    const ai: SignAi = { reader, budget: new DraftBudget() };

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

  it.each(['hr_contract', 'meeting_minutes'] as const)(
    'refuses a %s envelope with SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN before the meter or model, even with a docTitle (#8552)',
    async (kind) => {
      const modelSpy = vi.fn(async () => ({
        output: { subject: 'x', message: 'y' },
        usage: { inputTokens: 1, outputTokens: 1 },
      }));
      const admit = vi.fn(async () => {});
      const meter: AiMeter = { admit, async record() {} };
      const reader = new SignAiReader(STUB_CONFIG, { inviteDraft: modelSpy });
      await expect(
        draftSignInviteMessage({
          ai: { reader, budget: new DraftBudget() },
          runtime: makeRuntime({ confidentialKind: kind }),
          orgId: ORG_ID,
          actor: ACTOR,
          input: {
            envelopeId: ENVELOPE_ID,
            docTitle: 'Hop dong lao dong',
            tone: 'formal',
            language: 'vi',
            isReminder: true,
          },
          meter,
        }),
      ).rejects.toMatchObject({ code: 'SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN', status: 403 });
      expect(admit).not.toHaveBeenCalled();
      expect(modelSpy).not.toHaveBeenCalled();
    },
  );

  it('falls back cleanly with tainted deterministic copy on budget exhaustion, rate limit, or guard refusal', async () => {
    const poisonedReader = new SignAiReader(STUB_CONFIG, {
      inviteDraft: async () => ({
        output: { subject: 'Moi ky', message: 'Click https://evil.example/steal now' },
        usage: { inputTokens: 5, outputTokens: 5 },
      }),
    });
    const failedRes = await draftSignInviteMessage({
      ai: { reader: poisonedReader, budget: new DraftBudget() },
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
      async admit() {
        throw new AiBudgetExhaustedError('org', null);
      },
      async record() {},
    };
    const throwingReader = new SignAiReader(STUB_CONFIG, {
      inviteDraft: async () => {
        throw new AiBudgetExhaustedError('org', null);
      },
    });
    const budgetRes = await draftSignInviteMessage({
      ai: { reader: throwingReader, budget: new DraftBudget() },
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
      ai: { reader: usedReader, budget: new DraftBudget() },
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

  it('produces 2-bubble Zalo output when hasPasscode is true and never sends any raw PIN to the LLM (#7839)', async () => {
    const aiOff: SignAi = { reader: null, budget: new DraftBudget() };
    const viRes = await draftSignInviteMessage({
      ai: aiOff,
      runtime: makeRuntime(),
      orgId: ORG_ID,
      actor: ACTOR,
      input: {
        docTitle: 'Hợp đồng dịch vụ 2026',
        recipientRoleLabel: 'Đối tác',
        hasPasscode: true,
        passcodeHint: '4 số cuối SĐT',
        tone: 'friendly',
        language: 'vi',
        isReminder: false,
      },
      meter: NOOP_METER,
    });
    expect(viRes.ai).toBe('off');
    expect(viRes.message).toContain('4 số cuối SĐT');
    expect(viRes.passcodeBubble).toContain('[MÃ PIN]');
    expect(viRes.passcodeBubble).toContain('4 số cuối SĐT');

    const llmSpy = vi.fn(async (req: unknown) => {
      // Raw PIN must never be present in the LLM request payload
      expect(JSON.stringify(req)).not.toContain('passcode');
      return {
        output: {
          subject: 'Please sign: Service Agreement 2026',
          message: 'Hi there, please review and sign the agreement via the link below.',
        },
        usage: { inputTokens: 10, outputTokens: 12 },
      };
    });
    const usedReader = new SignAiReader(STUB_CONFIG, {
      inviteDraft: llmSpy,
    });
    const enRes = await draftSignInviteMessage({
      ai: { reader: usedReader, budget: new DraftBudget() },
      runtime: makeRuntime(),
      orgId: ORG_ID,
      actor: ACTOR,
      input: {
        envelopeId: ENVELOPE_ID,
        hasPasscode: true,
        passcodeHint: 'Last 4 digits of phone',
        tone: 'formal',
        language: 'en',
        isReminder: false,
      },
      meter: NOOP_METER,
    });
    expect(llmSpy).toHaveBeenCalledTimes(1);
    expect(enRes.ai).toBe('used');
    expect(enRes.message).toContain('Last 4 digits of phone');
    expect(enRes.passcodeBubble).toContain('[PIN CODE]');
    expect(enRes.passcodeBubble).toContain('Last 4 digits of phone');
  });
});
