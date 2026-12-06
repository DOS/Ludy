// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 13A Ly qualitative performance appraisal draft assistant (`hr.review_draft`, #6740).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  buildDeterministicReviewDraft,
  draftPerformanceReview,
  metered,
  withAiScope,
  type AiCall,
  type AiMeter,
  type HrReviewDraftInput,
} from '../src/index.ts';

const SAMPLE_INPUT: HrReviewDraftInput = {
  language: 'vi',
  periodLabel: '2026-Q4',
  okrQuarter: '2026-Q4',
  employeeAlias: 'E1',
  departmentLabel: 'Kỹ thuật',
  jobTitle: 'Kỹ sư phần mềm',
  selfRatingBand: 'meets',
  selfSummary: 'Hoàn thành 2 mục tiêu OKR chính và bàn giao đúng hạn.',
  selfHighlights: 'Tối ưu tốc độ API và hỗ trợ đồng đội.',
  selfChallenges: 'Cần thêm thời gian kiểm thử tích hợp.',
  okrItems: [
    { label: 'P1', title: 'Giảm thời gian phản hồi API', progressPct: '90' },
  ],
  recognitionCount: 1,
  kudosCount: 2,
  activeDisciplineCount: 0,
  completedProjectTasks: [
    { label: 'P2', title: 'Hoàn thiện tích hợp thanh toán', projectName: 'Core' },
  ],
};

describe('HR Stage 13A performance review draft assistant (hr.review_draft, #6740)', () => {
  it('registers hr.review_draft under hr meter and builds qualitative deterministic fallbacks in vi and en', () => {
    expect(AI_FEATURES['hr.review_draft']).toBe('hr');

    const viOut = buildDeterministicReviewDraft(SAMPLE_INPUT);
    expect(viOut.managerSummary).toContain('E1');
    expect(viOut.managerSummary).toContain('1 mục tiêu OKR');
    expect(viOut.managerStrengths).toContain('P1 (90%)');
    expect(viOut.managerStrengths).toContain('P2');
    expect(viOut.managerGrowth).toContain('khó khăn');

    const enOut = buildDeterministicReviewDraft({ ...SAMPLE_INPUT, language: 'en' });
    expect(enOut.managerSummary).toContain('E1');
    expect(enOut.managerStrengths).toContain('P1 (90%)');
    expect(enOut.managerGrowth).toContain('self-review');
  });

  it('accepts clean E1 + P1..Pn qualitative output and refuses rating bands, scores, raises, promotions, or leaks', async () => {
    const ok = await draftPerformanceReview(SAMPLE_INPUT, {
      forbidden: ['Nguyễn Văn Minh'],
      generate: async () => ({
        output: {
          managerSummary: 'Trong kỳ 2026-Q4, E1 đạt 90% tiến độ P1 và hoàn thành P2 đúng kế hoạch.',
          managerStrengths: 'E1 có 1 ghi nhận chính thức, 2 kudos đồng nghiệp và hoàn tất tốt P2.',
          managerGrowth: 'E1 nên dành thêm thời gian kiểm thử tích hợp trong kỳ tiếp theo.',
        },
        usage: { inputTokens: 80, outputTokens: 50 },
      }),
    });
    expect(ok.ai).toEqual({ ok: true, reason: 'ok' });
    expect(ok.managerSummary).toContain('E1');

    const ratingLeak = await draftPerformanceReview(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          managerSummary: 'E1 đạt mức vượt kỳ vọng trong kỳ 2026-Q4 và nên tăng lương ngay.',
          managerStrengths: 'Tốt ở P1.',
          managerGrowth: 'Không có.',
        },
      }),
    });
    expect(ratingLeak.ai).toEqual({ ok: false, reason: 'refused' });
    expect(ratingLeak.managerSummary).toBeNull();

    const piiLeak = await draftPerformanceReview(SAMPLE_INPUT, {
      forbidden: ['Nguyễn Văn Minh'],
      generate: async () => ({
        output: {
          managerSummary: 'Nhân viên Nguyễn Văn Minh hoàn thành P1.',
          managerStrengths: 'Tốt ở P1.',
          managerGrowth: 'Tiếp tục phát huy.',
        },
      }),
    });
    expect(piiLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const unknownAlias = await draftPerformanceReview(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          managerSummary: 'E2 hoàn thành P99.',
          managerStrengths: 'Tốt.',
          managerGrowth: 'Tiếp tục.',
        },
      }),
    });
    expect(unknownAlias.ai).toEqual({ ok: false, reason: 'refused' });
  });

  it('scrubs forbidden PII from untrusted text and throws PayrollPromptLeakError if forbidden data leaks into prompt', async () => {
    let seenPrompt = '';
    const scrubbed = await draftPerformanceReview(
      {
        ...SAMPLE_INPUT,
        selfSummary: 'Nguyễn Văn Minh (0901234567, minh@example.com) đã làm xong P1.',
      },
      {
        forbidden: ['Nguyễn Văn Minh'],
        generate: async ({ prompt }) => {
          seenPrompt = prompt;
          return {
            output: {
              managerSummary: 'Trong kỳ 2026-Q4, E1 hoàn thành tốt P1.',
              managerStrengths: 'Tập trung triển khai P1 hiệu quả.',
              managerGrowth: 'Tiếp tục duy trì kiểm thử.',
            },
          };
        },
      },
    );
    expect(scrubbed.ai).toEqual({ ok: true, reason: 'ok' });
    expect(seenPrompt).not.toContain('Nguyễn Văn Minh');
    expect(seenPrompt).not.toContain('0901234567');
    expect(seenPrompt).not.toContain('minh@example.com');

    let called = false;
    await expect(
      draftPerformanceReview(
        {
          ...SAMPLE_INPUT,
          okrQuarter: 'Nguyễn Văn Minh 2026-Q4',
        },
        {
          forbidden: ['Nguyễn Văn Minh'],
          generate: async () => {
            called = true;
            return { output: null };
          },
        },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
    expect(called).toBe(false);
  });

  it('routes through metered(hr.review_draft) and surfaces AiBudgetExhaustedError cleanly', async () => {
    const calls: AiCall[] = [];
    const okMeter: AiMeter = {
      admit: async (call) => {
        calls.push(call);
        return 'res-13a';
      },
      record: async () => {},
    };
    const res = await withAiScope({ orgId: 'org-1', meter: okMeter }, () =>
      draftPerformanceReview(SAMPLE_INPUT, {
        generate: async () =>
          metered('hr.review_draft', async () => ({
            output: {
              managerSummary: 'Trong kỳ 2026-Q4, E1 đạt tiến độ P1 là 90% và hoàn tất P2.',
              managerStrengths: 'E1 duy trì tinh thần phối hợp tốt với 2 kudos.',
              managerGrowth: 'E1 cần tăng cường rà soát kiểm thử tích hợp.',
            },
            usage: { inputTokens: 60, outputTokens: 30 },
          })),
      }),
    );
    expect(res.ai).toEqual({ ok: true, reason: 'ok' });
    expect(calls[0]?.feature).toBe('hr.review_draft');

    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('org', '2026-12-31T00:00:00Z');
      },
      record: async () => {},
    };
    const blocked = await withAiScope({ orgId: 'org-1', meter: exhaustedMeter }, () =>
      draftPerformanceReview(SAMPLE_INPUT, {
        generate: async () =>
          metered('hr.review_draft', async () => ({
            output: {
              managerSummary: 'unused',
              managerStrengths: 'unused',
              managerGrowth: 'unused',
            },
            usage: { inputTokens: 0, outputTokens: 0 },
          })),
      }),
    );
    expect(blocked.ai).toEqual({ ok: false, reason: 'budget' });
  });
});
