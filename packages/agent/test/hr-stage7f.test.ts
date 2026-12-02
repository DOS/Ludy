// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for HR Stage 7F Ly JD drafting (`hr.job_description_draft`) and pseudonymized `C1`
// multi-interviewer scorecard synthesis (`hr.scorecard_summary`, #5383).
import { describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  aggregateScorecards,
  draftJobDescription,
  summarizeCandidateScorecards,
} from '../src/index.ts';

describe('HR Stage 7F Ly coworker (#5383)', () => {
  it('computes decimal-safe scorecard aggregates without JS float rounding drift', () => {
    const agg = aggregateScorecards([
      {
        recommendation: 'strong_yes',
        criteria: [
          { key: 'role_fit', label: 'Độ phù hợp', score: 5 },
          { key: 'technical', label: 'Chuyên môn', score: 4 },
          { key: 'communication', label: 'Giao tiếp', score: 4 },
        ],
      },
      {
        recommendation: 'yes',
        criteria: [
          { key: 'role_fit', label: 'Độ phù hợp', score: 4 },
          { key: 'technical', label: 'Chuyên môn', score: 3 },
          { key: 'communication', label: 'Giao tiếp', score: 4 },
        ],
      },
      {
        recommendation: 'neutral',
        criteria: [
          { key: 'role_fit', label: 'Độ phù hợp', score: 4 },
          { key: 'technical', label: 'Chuyên môn', score: 3 },
          { key: 'communication', label: 'Giao tiếp', score: 3 },
        ],
      },
    ]);

    expect(agg.scorecardCount).toBe(3);
    expect(agg.consensusSignal).toBe('mixed');
    expect(agg.recommendationCounts).toEqual({ strong_yes: 1, yes: 1, neutral: 1, no: 0 });
    expect(agg.overallAverageScore).toBe('3.78');
    expect(agg.criterionAverages).toEqual([
      { key: 'role_fit', label: 'Độ phù hợp', averageScore: '4.33', minScore: 4, maxScore: 5, count: 3 },
      { key: 'technical', label: 'Chuyên môn', averageScore: '3.33', minScore: 3, maxScore: 4, count: 3 },
      { key: 'communication', label: 'Giao tiếp', averageScore: '3.67', minScore: 3, maxScore: 4, count: 3 },
    ]);
  });

  it('drafts tainted JD when AI succeeds and falls back deterministically when AI is off or refuses ungrounded salary', async () => {
    const offRes = await draftJobDescription({
      language: 'vi',
      title: 'Chuyên viên Kế toán',
      departmentName: 'Tài chính',
      contractType: 'indefinite',
      region: 'I',
      workLocation: 'Quận 1, TP.HCM',
      requiredSkills: ['Excel', 'Thuế GTGT'],
    });
    expect(offRes.ai).toEqual({ ok: false, reason: 'off' });
    expect(offRes.tainted).toBe(true);
    expect(offRes.humanApprovalRequired).toBe(true);
    expect(offRes.fullText).toContain('Chuyên viên Kế toán');
    expect(offRes.fullText).not.toContain('undefined');

    const fixedTermRes = await draftJobDescription({
      language: 'en',
      title: 'HR Coordinator',
      contractType: 'fixed_term',
      region: 'I',
    });
    expect(fixedTermRes.summary).toContain('fixed-term contract');
    expect(fixedTermRes.fullText).not.toContain('undefined');

    const noneRes = await draftJobDescription({
      language: 'vi',
      title: 'Cộng tác viên Thiết kế',
      contractType: 'none',
      region: 'I',
    });
    expect(noneRes.summary).toContain('thỏa thuận làm việc hoặc cộng tác');
    expect(noneRes.fullText).not.toContain('undefined');

    const refusedRes = await draftJobDescription(
      {
        language: 'vi',
        title: 'Chuyên viên Kế toán',
        contractType: 'indefinite',
        region: 'I',
        requiredSkills: ['Excel'],
      },
      {
        generate: async () => ({
          output: {
            summary: 'Mức lương 25.000.000 VND mỗi tháng.',
            responsibilities: ['Lập báo cáo', 'Hạch toán chứng từ', 'Đối chiếu ngân hàng'],
            requirements: ['Biết Excel', 'Cẩn thận'],
            benefits: ['Thưởng 15 triệu đồng', 'Bảo hiểm đầy đủ'],
          },
        }),
      },
    );
    expect(refusedRes.ai).toEqual({ ok: false, reason: 'refused' });
    expect(refusedRes.fullText).not.toContain('25.000.000');

    const okRes = await draftJobDescription(
      {
        language: 'vi',
        title: 'Chuyên viên Kế toán',
        departmentName: 'Tài chính',
        contractType: 'indefinite',
        region: 'I',
        requiredSkills: ['Excel', 'Thuế GTGT'],
      },
      {
        generate: async () => ({
          output: {
            summary: 'Phụ trách hạch toán chứng từ và lập tờ khai thuế định kỳ tại bộ phận Tài chính.',
            responsibilities: [
              'Kiểm tra tính hợp lệ của hóa đơn đầu vào và đầu ra hằng ngày.',
              'Đối chiếu sao kê ngân hàng và sổ quỹ cuối kỳ.',
              'Lập tờ khai Thuế GTGT theo quy định hiện hành.',
            ],
            requirements: [
              'Sử dụng thành thạo Excel và nắm chắc nghiệp vụ Thuế GTGT.',
              'Cẩn thận, trung thực và phối hợp tốt với nội bộ.',
            ],
            benefits: [
              'Tham gia đầy đủ bảo hiểm xã hội, y tế, thất nghiệp theo quy định.',
              'Môi trường làm việc rõ ràng, hỗ trợ đào tạo chuyên môn.',
            ],
          },
        }),
      },
    );
    expect(okRes.ai).toEqual({ ok: true, reason: 'ok' });
    expect(okRes.tainted).toBe(true);
    expect(okRes.humanApprovalRequired).toBe(true);
  });

  it('summarizes scorecards strictly under alias C1, scrubs PII from notes, and refuses autonomous hire/reject directives', async () => {
    let seenPrompt = '';
    const ok = await summarizeCandidateScorecards(
      {
        language: 'vi',
        openingTitle: 'Nhân viên Kinh doanh',
        departmentName: 'Bán hàng',
        stage: 'interview',
        includeNotes: true,
        scorecards: [
          {
            recommendation: 'strong_yes',
            criteria: [
              { key: 'role_fit', label: 'Phù hợp', score: 5 },
              { key: 'comm', label: 'Giao tiếp', score: 4 },
              { key: 'exec', label: 'Chủ động', score: 4 },
            ],
            notes: 'Nguyễn Văn An (an.nguyen@example.com, 0901234567) trình bày mạch lạc.',
          },
        ],
      },
      {
        forbidden: ['Nguyễn Văn An', 'an.nguyen@example.com', '0901234567', 'Trần Thị Mai'],
        generate: async ({ prompt }) => {
          seenPrompt = prompt;
          return {
            output: {
              summary: 'Ứng viên C1 có 1 phiếu đánh giá đồng thuận tích cực với điểm trung bình 4.33 trên thang 5.',
              highlights: ['Tiêu chí Phù hợp đạt điểm 5 trên 1 phiếu đánh giá.'],
              concerns: [],
              followUpQuestions: ['Trao đổi thêm với C1 về kế hoạch làm quen sản phẩm trong giai đoạn đầu.'],
            },
          };
        },
      },
    );

    expect(seenPrompt).not.toContain('Nguyễn Văn An');
    expect(seenPrompt).not.toContain('an.nguyen@example.com');
    expect(seenPrompt).not.toContain('0901234567');
    expect(ok.ai).toEqual({ ok: true, reason: 'ok' });
    expect(ok.alias).toBe('C1');
    expect(ok.autoRejected).toBe(false);
    expect(ok.humanDecisionRequired).toBe(true);

    const refusedDecision = await summarizeCandidateScorecards(
      {
        language: 'vi',
        openingTitle: 'Nhân viên Kinh doanh',
        stage: 'interview',
        scorecards: [
          {
            recommendation: 'no',
            criteria: [
              { key: 'role_fit', label: 'Phù hợp', score: 2 },
              { key: 'comm', label: 'Giao tiếp', score: 2 },
              { key: 'exec', label: 'Chủ động', score: 2 },
            ],
          },
        ],
      },
      {
        generate: async () => ({
          output: {
            summary: 'Cần từ chối ngay ứng viên C1 vì điểm trung bình chỉ đạt 2.',
            highlights: [],
            concerns: [],
            followUpQuestions: ['Không cần hỏi thêm.'],
          },
        }),
      },
    );
    expect(refusedDecision.ai).toEqual({ ok: false, reason: 'refused' });
    expect(refusedDecision.autoRejected).toBe(false);

    const budgetRes = await summarizeCandidateScorecards(
      {
        language: 'en',
        openingTitle: 'Accountant',
        stage: 'interview',
        scorecards: [
          {
            recommendation: 'yes',
            criteria: [
              { key: 'role_fit', label: 'Role fit', score: 4 },
              { key: 'comm', label: 'Communication', score: 4 },
              { key: 'exec', label: 'Ownership', score: 4 },
            ],
          },
        ],
      },
      {
        generate: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      },
    );
    expect(budgetRes.ai).toEqual({ ok: false, reason: 'budget' });
    expect(budgetRes.autoRejected).toBe(false);
    expect(typeof PayrollPromptLeakError).toBe('function');
  });
});
