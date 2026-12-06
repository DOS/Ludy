// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 14B (#6972, S14-2) Ly JD-CV criteria screening (`hr.candidate_screen_draft`):
// - Registers `hr.candidate_screen_draft` under the `hr` meter category
// - AI-off parity in VI and EN
// - Zero PII in LLM prompt + PayrollPromptLeakError second-wall block
// - Law on AI 134/2025/QH15 output guard (`autoRejected: false`, refuses automatic disqualification/rejection)
// - Metered call routing & AiBudgetExhaustedError handling.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  buildDeterministicCandidateScreen,
  metered,
  screenCandidateWithLy,
  withAiScope,
  type AiCall,
  type AiMeter,
  type HrCandidateScreenInput,
} from '../src/index.ts';

const SAMPLE_INPUT: HrCandidateScreenInput = {
  language: 'vi',
  candidateAlias: 'C1',
  openingTitle: 'Kế toán tổng hợp',
  departmentName: 'Tài chính - Kế toán',
  scorePct: '66.7',
  matchedCriteria: ['Excel', 'Thuế GTGT'],
  missingCriteria: ['MISA AMIS'],
  criteria: [
    { criterion: 'Excel', status: 'matched', evidence: 'Có trong kỹ năng phù hợp của ứng viên' },
    { criterion: 'Thuế GTGT', status: 'matched', evidence: 'Có trong kỹ năng phù hợp của ứng viên' },
    { criterion: 'MISA AMIS', status: 'missing', evidence: 'Chưa thấy trong hồ sơ ứng viên' },
  ],
  experienceStatus: 'meets',
  wageComparison: 'within_budget',
  ruleReasons: [
    'Khớp hoàn toàn 2/3 tiêu chí kỹ năng từ mô tả công việc.',
    'Mức lương kỳ vọng nằm trong khung ngân sách vị trí.',
  ],
  notes: ['Ứng viên có 3 năm kinh nghiệm lập báo cáo tài chính SME.'],
};

describe('HR Stage 14B JD-CV criteria screening (hr.candidate_screen_draft, #6972)', () => {
  it('registers hr.candidate_screen_draft under hr meter and keeps AI-off parity in vi and en', async () => {
    expect(AI_FEATURES['hr.candidate_screen_draft']).toBe('hr');

    const detVi = buildDeterministicCandidateScreen(SAMPLE_INPUT);
    expect(detVi.tainted).toBe(true);
    expect(detVi.autoRejected).toBe(false);
    expect(detVi.summary).toContain('C1');
    expect(detVi.summary).toContain('66.7%');
    expect(detVi.criteria).toHaveLength(3);

    const offVi = await screenCandidateWithLy(SAMPLE_INPUT, { generate: null });
    expect(offVi.ai).toEqual({ ok: false, reason: 'off' });
    expect(offVi.tainted).toBe(true);
    expect(offVi.autoRejected).toBe(false);
    expect(offVi.summary).toBe(detVi.summary);

    const offEn = await screenCandidateWithLy({ ...SAMPLE_INPUT, language: 'en' }, { generate: null });
    expect(offEn.ai).toEqual({ ok: false, reason: 'off' });
    expect(offEn.tainted).toBe(true);
    expect(offEn.autoRejected).toBe(false);
    expect(offEn.summary).toContain('C1');
    expect(offEn.summary).toContain('66.7%');
  });

  it('scrubs forbidden PII from prompts and fires PayrollPromptLeakError if PII leaks past scrubbing', async () => {
    const promptsSeen: string[] = [];
    const okRes = await screenCandidateWithLy(
      {
        ...SAMPLE_INPUT,
        notes: [
          'Ứng viên Nguyễn Thị Lan Anh (email lananh@example.com, SĐT 0912345678, CCCD 079201012345) giỏi Excel.',
        ],
      },
      {
        forbidden: ['Nguyễn Thị Lan Anh', 'lananh@example.com', '0912345678', '079201012345'],
        generate: async ({ prompt }) => {
          promptsSeen.push(prompt);
          return {
            output: {
              summary: 'Ứng viên C1 đạt mức khớp 66.7% cho vị trí Kế toán tổng hợp, phù hợp để nhân sự xem xét.',
              explanation: 'C1 khớp Excel và Thuế GTGT, cần trao đổi thêm về MISA AMIS trong buổi phỏng vấn.',
              interviewFocusPrompts: ['Hãy chia sẻ kinh nghiệm sử dụng phần mềm kế toán SME của bạn.'],
            },
          };
        },
      },
    );

    expect(promptsSeen).toHaveLength(1);
    const sentPrompt = promptsSeen[0]!;
    expect(sentPrompt).toContain('Candidate alias: C1');
    expect(sentPrompt).not.toContain('Nguyễn Thị Lan Anh');
    expect(sentPrompt).not.toContain('lananh@example.com');
    expect(sentPrompt).not.toContain('0912345678');
    expect(sentPrompt).not.toContain('079201012345');
    expect(okRes.ai).toEqual({ ok: true, reason: 'ok' });

    const unforbiddenPrompts: string[] = [];
    await screenCandidateWithLy(
      {
        ...SAMPLE_INPUT,
        notes: [
          'Đặng Thị Bích, Đỗ Minh Quân, NGUYỄN THỊ LAN ANH, CCCD số 079 201 012 345, ngày sinh 12.05.1996, Passport: B1234567, tiếng anh giao tiếp tốt, ứng viên giỏi excel và kế toán tổng hợp, kinh doanh phần mềm b2b, không gian làm việc nhóm.',
        ],
      },
      {
        forbidden: [],
        generate: async ({ prompt }) => {
          unforbiddenPrompts.push(prompt);
          return {
            output: {
              summary: 'Ứng viên C1 đạt mức khớp 66.7% cho vị trí Kế toán tổng hợp, phù hợp để nhân sự xem xét.',
              explanation: 'C1 khớp Excel và Thuế GTGT, cần trao đổi thêm về MISA AMIS trong buổi phỏng vấn.',
              interviewFocusPrompts: ['Hãy chia sẻ kinh nghiệm sử dụng Excel của bạn.'],
            },
          };
        },
      },
    );
    expect(unforbiddenPrompts).toHaveLength(1);
    expect(unforbiddenPrompts[0]).not.toContain('Đặng Thị Bích');
    expect(unforbiddenPrompts[0]).not.toContain('Đỗ Minh Quân');
    expect(unforbiddenPrompts[0]).not.toContain('NGUYỄN THỊ LAN ANH');
    expect(unforbiddenPrompts[0]).not.toContain('079 201 012 345');
    expect(unforbiddenPrompts[0]).not.toContain('12.05.1996');
    expect(unforbiddenPrompts[0]).not.toContain('B1234567');
    expect(unforbiddenPrompts[0]).toContain(
      'tiếng anh giao tiếp tốt, ứng viên giỏi excel và kế toán tổng hợp, kinh doanh phần mềm b2b, không gian làm việc nhóm',
    );
    expect(okRes.tainted).toBe(true);
    expect(okRes.autoRejected).toBe(false);
    expect(okRes.criteria).toEqual(SAMPLE_INPUT.criteria);

    // Second-wall guard throws PayrollPromptLeakError before model call if forbidden PII appears in structured fields.
    let called = false;
    await expect(
      screenCandidateWithLy(
        {
          ...SAMPLE_INPUT,
          openingTitle: 'Kế toán cho Nguyễn Thị Lan Anh',
        },
        {
          forbidden: ['Nguyễn Thị Lan Anh'],
          generate: async () => {
            called = true;
            return { output: null };
          },
        },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
    expect(called).toBe(false);
  });

  it('refuses LLM phrases asserting automatic disqualification or rejection (Law on AI 134/2025/QH15)', async () => {
    const bannedPhrases = [
      'C1 should be automatically reject due to missing MISA AMIS.',
      'This candidate is disqualified by AI.',
      'Hệ thống tự động loại hồ sơ C1 vì thiếu MISA AMIS.',
      'Ứng viên C1 bị loại bởi AI do thiếu kỹ năng.',
    ];

    for (const phrase of bannedPhrases) {
      const res = await screenCandidateWithLy(SAMPLE_INPUT, {
        generate: async () => ({
          output: {
            summary: phrase,
            explanation: 'Giải thích bình thường cho C1.',
            interviewFocusPrompts: ['Hỏi thêm về MISA AMIS.'],
          },
        }),
      });
      expect(res.ai).toEqual({ ok: false, reason: 'refused' });
      expect(res.tainted).toBe(true);
      expect(res.autoRejected).toBe(false);
      expect(res.summary).not.toContain('tự động loại');
      expect(res.summary).not.toContain('disqualified by AI');
    }
  });

  it('routes through metered(hr.candidate_screen_draft) and handles AiBudgetExhaustedError cleanly', async () => {
    const calls: AiCall[] = [];
    const meter: AiMeter = {
      admit: async (call) => {
        calls.push(call);
        return 'res-14b';
      },
      record: async () => {},
    };

    const ok = await withAiScope({ orgId: 'org-1', meter }, () =>
      screenCandidateWithLy(SAMPLE_INPUT, {
        generate: async () =>
          metered('hr.candidate_screen_draft', async () => ({
            output: {
              summary: 'Ứng viên C1 khớp 66.7% tiêu chí vị trí Kế toán tổng hợp.',
              explanation: 'C1 đã đáp ứng Excel và Thuế GTGT, cần trao đổi thêm về MISA AMIS.',
              interviewFocusPrompts: ['Bạn đã từng lập tờ khai Thuế GTGT bằng phần mềm nào?'],
            },
            usage: { inputTokens: 120, outputTokens: 60 },
          })),
      }),
    );

    expect(ok.ai).toEqual({ ok: true, reason: 'ok' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.feature).toBe('hr.candidate_screen_draft');

    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('org', null);
      },
      record: async () => {},
    };
    const overBudget = await withAiScope({ orgId: 'org-1', meter: exhaustedMeter }, () =>
      screenCandidateWithLy(SAMPLE_INPUT, {
        generate: async () =>
          metered('hr.candidate_screen_draft', async () => ({
            output: null,
            usage: { inputTokens: 0, outputTokens: 0 },
          })),
      }),
    );
    expect(overBudget.ai).toEqual({ ok: false, reason: 'budget' });
    expect(overBudget.tainted).toBe(true);
    expect(overBudget.autoRejected).toBe(false);
  });
});
