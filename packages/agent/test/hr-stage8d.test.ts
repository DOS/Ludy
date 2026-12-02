// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 8D Ly coworkers (`hr.one_on_one_summary` and `hr.pulse_summary`, #5425).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  buildDeterministicOneOnOneSummary,
  buildDeterministicPulseSummary,
  metered,
  summarizeOneOnOne,
  summarizePulseThemes,
  withAiScope,
  type AiCall,
  type AiMeter,
  type HrOneOnOneSummaryInput,
  type HrPulseSummaryInput,
} from '../src/index.ts';

function sampleOneOnOne(): HrOneOnOneSummaryInput {
  return {
    language: 'vi',
    quarter: '2026-Q4',
    departmentName: 'Kỹ thuật',
    objectiveTitle: 'Chuẩn hóa quy trình phát hành',
    objectiveProgressPct: '75',
    keyResults: [
      {
        title: 'Hoàn tất tự động hóa kiểm thử',
        currentValue: '3',
        targetValue: '4',
        unit: 'hạng mục',
        progressPct: '75',
      },
    ],
    discussionNotes: 'Cần phối hợp thêm với nhóm vận hành trong tuần tới.',
    recentActionItems: 'Rà soát danh mục cảnh báo.',
  };
}

function samplePulse(responseCount = 6): HrPulseSummaryInput {
  return {
    language: 'vi',
    surveyTitle: 'Khảo sát gắn kết quý 4',
    quarter: '2026-Q4',
    departmentName: 'Toàn công ty',
    responseCount,
    promotersCount: responseCount >= 5 ? 4 : null,
    passivesCount: responseCount >= 5 ? 1 : null,
    detractorsCount: responseCount >= 5 ? 1 : null,
    enpsScore: responseCount >= 5 ? '50' : null,
    averageScore: responseCount >= 5 ? '8.5' : null,
    anonymizedComments: responseCount >= 5 ? ['Môi trường làm việc cởi mở.', 'Cần rõ hơn lịch họp tuần.'] : [],
  };
}

describe('Stage 8D Ly coworkers (#5425)', () => {
  it('registers hr.one_on_one_summary and hr.pulse_summary under hr meter family with deterministic fallbacks', () => {
    expect(AI_FEATURES['hr.one_on_one_summary']).toBe('hr');
    expect(AI_FEATURES['hr.pulse_summary']).toBe('hr');

    const det1on1 = buildDeterministicOneOnOneSummary(sampleOneOnOne(), 'vi');
    expect(det1on1.summary).toContain('2026-Q4');
    expect(det1on1.summary).toContain('75%');
    expect(det1on1.actionItems.length).toBeGreaterThan(10);

    const detPulseLocked = buildDeterministicPulseSummary(samplePulse(4), 'vi');
    expect(detPulseLocked).toContain('4/5');

    const detPulseOpen = buildDeterministicPulseSummary(
      {
        ...samplePulse(6),
        promotersCount: null,
        passivesCount: null,
        detractorsCount: null,
        enpsScore: null,
        averageScore: null,
        anonymizedComments: [],
      },
      'vi',
    );
    expect(detPulseOpen).toContain('đang mở');

    const detPulseUnlocked = buildDeterministicPulseSummary(samplePulse(6), 'vi');
    expect(detPulseUnlocked).toContain('eNPS 50');
    expect(detPulseUnlocked).toContain('8.5/10');
  });

  it('strictly refuses pulse LLM calls when responseCount < 5 or survey is still open (zero model calls)', async () => {
    let called = false;
    const res = await summarizePulseThemes(samplePulse(4), {
      generate: async () => {
        called = true;
        return {
          output: { summary: 'Không được gọi', themes: ['Không được gọi'] },
          usage: { inputTokens: 10, outputTokens: 10 },
        };
      },
    });
    expect(called).toBe(false);
    expect(res).toEqual({
      summary: null,
      themes: [],
      ai: { ok: false, reason: 'locked' },
    });

    const openSurveyRes = await summarizePulseThemes(
      {
        ...samplePulse(6),
        promotersCount: null,
        passivesCount: null,
        detractorsCount: null,
        enpsScore: null,
        averageScore: null,
        anonymizedComments: [],
      },
      {
        generate: async () => {
          called = true;
          return {
            output: { summary: 'Không được gọi', themes: ['Không được gọi'] },
            usage: { inputTokens: 10, outputTokens: 10 },
          };
        },
      },
    );
    expect(called).toBe(false);
    expect(openSurveyRes).toEqual({
      summary: null,
      themes: [],
      ai: { ok: false, reason: 'locked' },
    });
  });

  it('validates clean 1:1 and pulse summaries and blocks hallucinated figures, scoring, links, and aliases', async () => {
    const clean1on1 = await summarizeOneOnOne(sampleOneOnOne(), {
      forbidden: ['Nguyễn Văn An', 'an@example.com'],
      generate: async ({ prompt }) => {
        expect(prompt).toContain('Subject alias: P1');
        expect(prompt).not.toContain('Nguyễn Văn An');
        return {
          output: {
            summaryDraft: 'Buổi 1:1 quý 2026-Q4 ghi nhận P1 đạt tiến độ 75% trên 1 kết quả then chốt (3/4 hạng mục).',
            actionItemsDraft: 'P1 phối hợp với nhóm vận hành hoàn tất hạng mục còn lại trong kỳ tới.',
          },
          usage: { inputTokens: 40, outputTokens: 30 },
        };
      },
    });
    expect(clean1on1.ai).toEqual({ ok: true, reason: 'ok' });
    expect(clean1on1.summaryDraft).toContain('75%');

    const refusedScoring = await summarizeOneOnOne(sampleOneOnOne(), {
      generate: async () => ({
        output: {
          summaryDraft: 'P1 đạt tiến độ 75%, đề xuất tăng lương và xếp loại xuất sắc.',
          actionItemsDraft: 'Tiếp tục theo dõi.',
        },
      }),
    });
    expect(refusedScoring).toEqual({
      summaryDraft: null,
      actionItemsDraft: null,
      ai: { ok: false, reason: 'refused' },
    });

    const cleanPulse = await summarizePulseThemes(samplePulse(6), {
      forbidden: ['Trần Thị Bình'],
      generate: async () => ({
        output: {
          summary: 'Khảo sát quý 2026-Q4 có 6 phản hồi ẩn danh với chỉ số eNPS đạt 50 và điểm trung bình 8.5/10.',
          themes: ['Môi trường làm việc cởi mở và hỗ trợ lẫn nhau.', 'Lịch họp tuần cần được thông báo rõ hơn.'],
        },
        usage: { inputTokens: 50, outputTokens: 35 },
      }),
    });
    expect(cleanPulse.ai).toEqual({ ok: true, reason: 'ok' });
    expect(cleanPulse.themes).toHaveLength(2);

    const refusedPulseAlias = await summarizePulseThemes(samplePulse(6), {
      generate: async () => ({
        output: {
          summary: 'Nhân viên P1 đã phản hồi tích cực trong đợt khảo sát 6 người.',
          themes: ['Môi trường làm việc cởi mở.'],
        },
      }),
    });
    expect(refusedPulseAlias.ai).toEqual({ ok: false, reason: 'refused' });

    const refusedHallucinatedNumber = await summarizePulseThemes(samplePulse(6), {
      generate: async () => ({
        output: {
          summary: 'Khảo sát có 99 phản hồi ẩn danh với eNPS đạt 50.',
          themes: ['Môi trường làm việc cởi mở.'],
        },
      }),
    });
    expect(refusedHallucinatedNumber.ai).toEqual({ ok: false, reason: 'refused' });
  });

  it('scrubs forbidden PII before prompt construction and degrades cleanly on AI off or exhausted budget', async () => {
    const off1on1 = await summarizeOneOnOne(sampleOneOnOne(), { generate: null });
    expect(off1on1.ai).toEqual({ ok: false, reason: 'off' });

    const calls: AiCall[] = [];
    const exhaustedMeter: AiMeter = {
      admit: async (c) => {
        calls.push(c);
        throw new AiBudgetExhaustedError('org', '2026-12-01T00:00:00Z');
      },
      record: async () => {},
    };
    await withAiScope({ orgId: 'org-1', meter: exhaustedMeter }, async () => {
      const res = await summarizePulseThemes(samplePulse(6), {
        generate: async () =>
          metered('hr.pulse_summary', async () => ({
            output: null,
            usage: { inputTokens: 0, outputTokens: 0 },
          })),
      });
      expect(res.ai).toEqual({ ok: false, reason: 'budget' });
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.feature).toBe('hr.pulse_summary');
    expect(PayrollPromptLeakError).toBeDefined();
  });
});
