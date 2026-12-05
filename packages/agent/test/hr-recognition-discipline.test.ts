// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 11D Ly recognition & discipline helper (`hr.recognition_discipline_summary`, #6516).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  buildDeterministicRecognitionDisciplineSummary,
  metered,
  summarizeRecognitionDiscipline,
  withAiScope,
  type AiCall,
  type AiMeter,
  type HrRecognitionDisciplineSummaryInput,
} from '../src/index.ts';

function sampleDisciplineInput(): HrRecognitionDisciplineSummaryInput {
  return {
    language: 'vi',
    todayVn: '2026-12-04',
    mode: 'discipline_checklist',
    departmentName: 'Vận hành',
    jobTitle: 'Kỹ thuật viên kho',
    employeeStatus: 'active',
    disciplineForm: 'khien_trach',
    issuedOn: '2026-10-01',
    hearingHeldOn: '2026-09-28',
    expungedAfterOn: '2027-01-01',
    recognitionCount: 1,
    kudosCount: 2,
    activeDisciplineCount: 1,
    expungedDisciplineCount: 0,
    recentPositiveTitles: [
      { kind: 'kudos', title: 'Hỗ trợ kiểm kê cuối tháng', issuedOn: '2026-09-15' },
    ],
    recentDisciplineForms: [
      { form: 'khien_trach', issuedOn: '2026-10-01', status: 'active' },
    ],
  };
}

function sampleRecognitionInput(): HrRecognitionDisciplineSummaryInput {
  return {
    ...sampleDisciplineInput(),
    mode: 'recognition_note',
    disciplineForm: null,
    hearingHeldOn: null,
    expungedAfterOn: null,
    activeDisciplineCount: 0,
    recentDisciplineForms: [],
  };
}

describe('Stage 11D Ly recognition & discipline coworker (#6516)', () => {
  it('registers hr.recognition_discipline_summary under hr meter and builds deterministic fallbacks in vi and en', () => {
    expect(AI_FEATURES['hr.recognition_discipline_summary']).toBe('hr');

    const discVi = buildDeterministicRecognitionDisciplineSummary(sampleDisciplineInput(), 'vi');
    expect(discVi.summary).toContain('P1');
    expect(discVi.summary).toContain('2027-01-01');
    expect(discVi.checklist.length).toBeGreaterThanOrEqual(4);

    const discEn = buildDeterministicRecognitionDisciplineSummary(sampleDisciplineInput(), 'en');
    expect(discEn.summary).toContain('P1');
    expect(discEn.summary).toContain('2027-01-01');
    expect(discEn.checklist.some((line) => line.includes('Art. 122'))).toBe(true);

    const recVi = buildDeterministicRecognitionDisciplineSummary(sampleRecognitionInput(), 'vi');
    expect(recVi.summary).toContain('P1');
    expect(recVi.summary).toContain('1 ghi nhận khen thưởng');
    expect(recVi.checklist.length).toBeGreaterThanOrEqual(2);

    const recEn = buildDeterministicRecognitionDisciplineSummary(sampleRecognitionInput(), 'en');
    expect(recEn.summary).toContain('P1');
    expect(recEn.summary).toContain('1 formal recognition');
    expect(recEn.checklist.length).toBeGreaterThanOrEqual(2);
  });

  it('scrubs personal names inside untrusted titles, throws PayrollPromptLeakError on leaked names, and refuses punishment or bonus recommendations', async () => {
    let capturedPrompt = '';
    const scrubbedOut = await summarizeRecognitionDiscipline(
      {
        ...sampleRecognitionInput(),
        departmentName: 'Phòng của Nguyễn Văn An',
        recentPositiveTitles: [
          { kind: 'kudos', title: 'Cảm ơn Nguyễn Văn An hỗ trợ kiểm kê', issuedOn: '2026-09-15' },
        ],
      },
      {
        forbidden: ['Nguyễn Văn An'],
        generate: async ({ prompt }) => {
          capturedPrompt = prompt;
          return {
            output: {
              summary: 'P1 có 1 khen thưởng chính thức và 2 kudos ghi nhận đóng góp tại bộ phận Vận hành.',
              checklist: [
                'Kiểm tra câu chữ trung tính trước khi chia sẻ ghi nhận với P1.',
                'Giữ quyền duyệt thưởng nóng thuộc về quản lý hoặc chủ doanh nghiệp.',
              ],
            },
          };
        },
      },
    );
    expect(scrubbedOut.ai).toEqual({ ok: true, reason: 'ok' });
    expect(capturedPrompt).not.toContain('Nguyễn Văn An');
    expect(capturedPrompt).toContain('[UNTRUSTED_RECORD_DATA]');

    let modelCalled = false;
    await expect(
      summarizeRecognitionDiscipline(
        {
          ...sampleDisciplineInput(),
          recentDisciplineForms: [
            { form: 'khien_trach', issuedOn: 'Nguyễn Văn An', status: 'active' },
          ],
        },
        {
          forbidden: ['Nguyễn Văn An'],
          generate: async () => {
            modelCalled = true;
            return {
              output: { summary: 'unused', checklist: ['unused'] },
            };
          },
        },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
    expect(modelCalled).toBe(false);

    const refusedPunishmentVi = await summarizeRecognitionDiscipline(sampleDisciplineInput(), {
      generate: async () => ({
        output: {
          summary: 'Đề xuất sa thải P1 ngay do vi phạm nội quy.',
          checklist: ['Kiểm tra biên bản ngày 2026-09-28.'],
        },
      }),
    });
    expect(refusedPunishmentVi.ai).toEqual({ ok: false, reason: 'refused' });

    const refusedPunishmentEn = await summarizeRecognitionDiscipline(
      { ...sampleDisciplineInput(), language: 'en' },
      {
        generate: async () => ({
          output: {
            summary: 'Recommend firing P1 immediately after review.',
            checklist: ['Verify hearing minutes on 2026-09-28.'],
          },
        }),
      },
    );
    expect(refusedPunishmentEn.ai).toEqual({ ok: false, reason: 'refused' });

    const refusedBonus = await summarizeRecognitionDiscipline(sampleRecognitionInput(), {
      generate: async () => ({
        output: {
          summary: 'Đề xuất thưởng 2000000 cho P1 trong kỳ lương tới.',
          checklist: ['Xác nhận ghi nhận cho P1.'],
        },
      }),
    });
    expect(refusedBonus.ai).toEqual({ ok: false, reason: 'refused' });

    const refusedAlias = await summarizeRecognitionDiscipline(sampleRecognitionInput(), {
      generate: async () => ({
        output: {
          summary: 'P2 có thành tích tốt trong tháng.',
          checklist: ['Xác nhận ghi nhận.'],
        },
      }),
    });
    expect(refusedAlias.ai).toEqual({ ok: false, reason: 'refused' });
  });

  it('routes through metered(hr.recognition_discipline_summary) and surfaces AiBudgetExhaustedError cleanly', async () => {
    const calls: AiCall[] = [];
    const okMeter: AiMeter = {
      admit: async (call) => {
        calls.push(call);
      },
      record: async () => {},
    };

    const okRes = await withAiScope({ orgId: 'org-1', meter: okMeter }, () =>
      summarizeRecognitionDiscipline(sampleDisciplineInput(), {
        generate: async () => {
          const r = await metered('hr.recognition_discipline_summary', async () => ({
            output: {
              summary: 'P1 có quyết định khiển trách ban hành ngày 2026-10-01 và mốc xóa kỷ luật 2027-01-01.',
              checklist: ['Đối chiếu biên bản họp ngày 2026-09-28 theo Điều 122.'],
            },
            usage: { inputTokens: 110, outputTokens: 42 },
          }));
          return { output: r.output, usage: r.usage };
        },
      }),
    );
    expect(okRes.ai).toEqual({ ok: true, reason: 'ok' });
    expect(calls[0]?.feature).toBe('hr.recognition_discipline_summary');
    expect(calls[0]?.module).toBe('hr');

    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', 'monthly');
      },
      record: async () => {},
    };
    const budgetRes = await withAiScope({ orgId: 'org-1', meter: budgetMeter }, () =>
      summarizeRecognitionDiscipline(sampleDisciplineInput(), {
        generate: async () => {
          const r = await metered('hr.recognition_discipline_summary', async () => ({
            output: { summary: 'unused', checklist: ['unused'] },
            usage: { inputTokens: 10, outputTokens: 10 },
          }));
          return { output: r.output, usage: r.usage };
        },
      }),
    );
    expect(budgetRes.ai).toEqual({ ok: false, reason: 'budget' });
  });
});
