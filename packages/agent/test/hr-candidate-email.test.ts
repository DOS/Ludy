// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for HR Stage 12C Ly candidate email draft (`hr.candidate_email_draft`, #6672).
import { describe, expect, it, vi } from 'vitest';
import { metered } from '../src/meter.ts';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  InboxReader,
  PayrollPromptLeakError,
  deterministicCandidateEmailDraft,
  draftCandidateEmail,
  withAiScope,
  type AiConfig,
  type AiMeter,
} from '../src/index.ts';

const CONFIG: AiConfig = {
  baseURL: 'https://ai.example/v1',
  apiKey: 'test-key',
  model: 'test-model',
};

describe('hr.candidate_email_draft (#6672 Stage 12C)', () => {
  it('registers hr.candidate_email_draft under hr module in AI_FEATURES', () => {
    expect(AI_FEATURES['hr.candidate_email_draft']).toBe('hr');
  });

  it('produces deterministic VI/EN fallback templates for all 3 template kinds with AI off', async () => {
    for (const language of ['vi', 'en'] as const) {
      for (const templateKind of ['interview_invite', 'rejection_thankyou', 'offer_letter'] as const) {
        const includeBookingLink = templateKind === 'interview_invite';
        const res = await draftCandidateEmail(
          { language, templateKind, includeBookingLink },
          { generate: null, aiDisabledReason: 'off' },
        );
        const expected = deterministicCandidateEmailDraft({
          language,
          templateKind,
          includeBookingLink,
        });
        expect(res.ai).toEqual({ ok: false, reason: 'off' });
        expect(res.autoRejected).toBe(false);
        expect(res.autoSent).toBe(false);
        expect(res.humanApprovalRequired).toBe(true);
        expect(res.tainted).toBe(true);
        expect(res.subject).toBe(expected.subject);
        expect(res.body).toBe(expected.body);
        expect(res.subject).not.toMatch(/[\u2013\u2014]/u);
        expect(res.body).not.toMatch(/[\u2013\u2014]/u);
        expect(res.body).toContain('{{candidate_name}}');
        expect(res.body).toContain('{{company_name}}');
        if (includeBookingLink) {
          expect(res.body).toContain('{{booking_link}}');
        } else {
          expect(res.body).not.toContain('{{booking_link}}');
        }
      }
    }
  });

  it('throws PayrollPromptLeakError if forbidden candidate PII enters the prompt', async () => {
    await expect(
      draftCandidateEmail(
        {
          language: 'vi',
          templateKind: 'interview_invite',
          includeBookingLink: true,
          contextNote: 'Ứng viên Nguyễn Văn An',
        },
        {
          forbidden: ['Nguyễn Văn An', 'an@example.com'],
          generate: async () => ({
            output: {
              subject: '[{{company_name}}] Mời phỏng vấn {{role_title}}',
              body: 'Chào {{candidate_name}}, mời bạn tham dự tại {{booking_link}}.',
            },
          }),
        },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
  });

  it('refuses LLM output that leaks forbidden names, unknown placeholders, URLs, or autonomous actions', async () => {
    const refusedForbidden = await draftCandidateEmail(
      { language: 'vi', templateKind: 'interview_invite', includeBookingLink: true },
      {
        forbidden: ['Nguyễn Văn An'],
        generate: async () => ({
          output: {
            subject: '[{{company_name}}] Mời phỏng vấn',
            body: 'Chào Nguyễn Văn An, vui lòng chọn giờ tại {{booking_link}}.',
          },
        }),
      },
    );
    expect(refusedForbidden.ai).toEqual({ ok: false, reason: 'refused' });

    const refusedUnknownPlaceholder = await draftCandidateEmail(
      { language: 'en', templateKind: 'offer_letter', includeBookingLink: false },
      {
        generate: async () => ({
          output: {
            subject: '[{{company_name}}] Offer {{role_title}}',
            body: 'Dear {{candidate_name}}, salary is {{salary_amount}} at {{company_name}}.',
          },
        }),
      },
    );
    expect(refusedUnknownPlaceholder.ai).toEqual({ ok: false, reason: 'refused' });

    const refusedLink = await draftCandidateEmail(
      { language: 'en', templateKind: 'rejection_thankyou', includeBookingLink: false },
      {
        generate: async () => ({
          output: {
            subject: '[{{company_name}}] Update on {{role_title}}',
            body: 'Dear {{candidate_name}}, visit https://evil.example for feedback.',
          },
        }),
      },
    );
    expect(refusedLink.ai).toEqual({ ok: false, reason: 'refused' });

    const budgetFallback = await draftCandidateEmail(
      { language: 'vi', templateKind: 'rejection_thankyou', includeBookingLink: false },
      {
        generate: async () => {
          throw new AiBudgetExhaustedError('module', 'monthly');
        },
      },
    );
    expect(budgetFallback.ai).toEqual({ ok: false, reason: 'budget' });
    expect(budgetFallback.autoRejected).toBe(false);
  });

  it('meters hr.candidate_email_draft through InboxReader with zero real PII in prompt', async () => {
    const admit = vi.fn(async () => 'resv-12c');
    const record = vi.fn(async () => undefined);
    const meter: AiMeter = { admit, record, release: vi.fn(async () => undefined) };

    const reader = new InboxReader(CONFIG, {
      hrCandidateEmailDraft: async ({ prompt }) => {
        expect(prompt).toContain('{{candidate_name}}');
        expect(prompt).toContain('{{booking_link}}');
        expect(prompt).not.toContain('Nguyễn Thị Mai');
        expect(prompt).not.toContain('mai@example.com');
        return metered('hr.candidate_email_draft', async () => ({
          output: {
            subject: '[{{company_name}}] Mời phỏng vấn {{role_title}}',
            body: 'Chào {{candidate_name}}, mời bạn ứng tuyển {{role_title}} tại {{company_name}} chọn lịch tại {{booking_link}}.',
          },
          usage: { inputTokens: 60, outputTokens: 35 },
        }));
      },
    });

    const res = await withAiScope({ orgId: 'org-12c', meter }, () =>
      reader.hrCandidateEmailDraft(
        { language: 'vi', templateKind: 'interview_invite', includeBookingLink: true },
        { forbidden: ['Nguyễn Thị Mai', 'mai@example.com'] },
      ),
    );
    expect(res.ai).toEqual({ ok: true, reason: 'ok' });
    expect(res.autoRejected).toBe(false);
    expect(res.autoSent).toBe(false);
    expect(res.body).toContain('{{booking_link}}');
    expect(admit).toHaveBeenCalledWith(expect.objectContaining({ feature: 'hr.candidate_email_draft', orgId: 'org-12c' }));
    expect(record).toHaveBeenCalledTimes(1);
  });
});
