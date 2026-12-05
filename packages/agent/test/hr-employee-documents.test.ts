// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 12A Ly onboarding document checklist coworker (`hr.document_checklist_summary`, #6670).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  buildDeterministicEmployeeDocumentChecklist,
  metered,
  summarizeEmployeeDocumentChecklist,
  withAiScope,
  type AiCall,
  type AiMeter,
  type HrEmployeeDocumentChecklistInput,
} from '../src/index.ts';

function sampleInput(): HrEmployeeDocumentChecklistInput {
  return {
    language: 'vi',
    todayVn: '2026-12-05',
    totalEmployees: 8,
    completeEmployees: 5,
    missingAnyEmployees: 3,
    missingTax08Count: 2,
    missingHealthCheckCount: 1,
    missingCccdCount: 1,
    missingDegreeCount: 1,
    pendingReviewCount: 2,
    expiring30dCount: 1,
    expiring60dCount: 2,
    expiredCount: 1,
    kindBreakdown: [
      { documentKind: 'cccd_id', validCount: 7, pendingReviewCount: 1, expiring30dCount: 0, expiring60dCount: 0, expiredCount: 0 },
      { documentKind: 'health_check', validCount: 6, pendingReviewCount: 0, expiring30dCount: 1, expiring60dCount: 2, expiredCount: 1 },
      { documentKind: 'tax_commitment_08', validCount: 5, pendingReviewCount: 1, expiring30dCount: 0, expiring60dCount: 0, expiredCount: 0 },
    ],
    gapEmployees: [
      {
        alias: 'E1',
        missingKinds: ['tax_commitment_08', 'cccd_id'],
        expiredKinds: ['health_check'],
        pendingReviewKinds: [],
      },
      {
        alias: 'E2',
        missingKinds: ['tax_commitment_08'],
        expiredKinds: [],
        pendingReviewKinds: ['cccd_id'],
      },
    ],
    dueItems: [
      {
        alias: 'E1',
        documentKind: 'health_check',
        expiresOn: '2026-12-01',
        daysRemaining: -4,
        state: 'expired',
      },
      {
        alias: 'E3',
        documentKind: 'health_check',
        expiresOn: '2026-12-25',
        daysRemaining: 20,
        state: 'expiring_soon',
      },
    ],
  };
}

describe('Stage 12A Ly employee document checklist coworker (#6670)', () => {
  it('registers hr.document_checklist_summary under hr meter and builds deterministic fallbacks in vi and en', () => {
    expect(AI_FEATURES['hr.document_checklist_summary']).toBe('hr');

    const detVi = buildDeterministicEmployeeDocumentChecklist(sampleInput(), 'vi');
    expect(detVi.summary).toContain('5/8');
    expect(detVi.summary).toContain('3 nhân sự còn thiếu');
    expect(detVi.checklist.length).toBeGreaterThan(0);

    const detEn = buildDeterministicEmployeeDocumentChecklist(sampleInput(), 'en');
    expect(detEn.summary).toContain('5/8 active employee');
    expect(detEn.summary).toContain('3 have missing');
    expect(detEn.checklist.length).toBeGreaterThan(0);

    const detEmpty = buildDeterministicEmployeeDocumentChecklist(
      {
        ...sampleInput(),
        totalEmployees: 0,
        completeEmployees: 0,
        missingAnyEmployees: 0,
        missingTax08Count: 0,
        missingHealthCheckCount: 0,
        missingCccdCount: 0,
        missingDegreeCount: 0,
        pendingReviewCount: 0,
        expiring30dCount: 0,
        expiring60dCount: 0,
        expiredCount: 0,
      },
      'vi',
    );
    expect(detEmpty.summary).toContain('Chưa có nhân sự');
    expect(detEmpty.checklist).toHaveLength(1);
  });

  it('rejects real-name aliases via PayrollPromptLeakError and refuses hallucinated aliases or numbers', async () => {
    let called = false;
    await expect(
      summarizeEmployeeDocumentChecklist(
        {
          ...sampleInput(),
          gapEmployees: [
            {
              alias: 'Nguyễn Văn An',
              missingKinds: ['cccd_id'],
              expiredKinds: [],
              pendingReviewKinds: [],
            },
          ],
        },
        {
          forbidden: ['Nguyễn Văn An'],
          generate: async () => {
            called = true;
            return {
              output: { summary: 'E1 thiếu CCCD.', checklist: ['Bổ sung CCCD cho E1.'] },
            };
          },
        },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
    expect(called).toBe(false);

    const refusedAlias = await summarizeEmployeeDocumentChecklist(sampleInput(), {
      generate: async () => ({
        output: { summary: 'Cần nhắc E99 nộp hồ sơ.', checklist: ['Kiểm tra E99.'] },
      }),
    });
    expect(refusedAlias.ai).toEqual({ ok: false, reason: 'refused' });

    const refusedNumber = await summarizeEmployeeDocumentChecklist(sampleInput(), {
      generate: async () => ({
        output: { summary: 'Có 999 nhân sự thiếu tài liệu.', checklist: ['Kiểm tra lại.'] },
      }),
    });
    expect(refusedNumber.ai).toEqual({ ok: false, reason: 'refused' });
  });

  it('routes through metered(hr.document_checklist_summary), validates 08/CK-TNCN grounding, and surfaces AiBudgetExhaustedError', async () => {
    const calls: AiCall[] = [];
    const okMeter: AiMeter = {
      admit: async (call) => {
        calls.push(call);
      },
      record: async () => {},
    };

    const okRes = await withAiScope({ orgId: 'org-1', meter: okMeter }, () =>
      summarizeEmployeeDocumentChecklist(sampleInput(), {
        generate: async () => {
          const r = await metered('hr.document_checklist_summary', async () => ({
            output: {
              summary: 'Có 5/8 nhân sự đủ hồ sơ bắt buộc, 2 tài liệu chờ duyệt và 1 tài liệu quá hạn.',
              checklist: [
                'Nhắc E1 và E2 nộp bản cam kết thuế 08/CK-TNCN còn thiếu.',
                'Xác minh 2 tài liệu đang chờ duyệt trước khi chốt hồ sơ nhân sự.',
              ],
            },
            usage: { inputTokens: 110, outputTokens: 40 },
          }));
          return { output: r.output, usage: r.usage };
        },
      }),
    );
    expect(okRes.ai).toEqual({ ok: true, reason: 'ok' });
    expect(calls[0]?.feature).toBe('hr.document_checklist_summary');
    expect(calls[0]?.module).toBe('hr');

    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', 'monthly');
      },
      record: async () => {},
    };
    const budgetRes = await withAiScope({ orgId: 'org-1', meter: budgetMeter }, () =>
      summarizeEmployeeDocumentChecklist(sampleInput(), {
        generate: async () => {
          const r = await metered('hr.document_checklist_summary', async () => ({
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
