// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 36-3 Ly onboarding Day 1-90 & exit checklist audit (`hr.journey_audit`, #13685).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  PayrollPromptLeakError,
  buildDeterministicJourneyAudit,
  metered,
  runHrJourneyAudit,
  withAiScope,
  type AiCall,
  type AiMeter,
  type HrJourneyAuditFactInput,
  type HrJourneyCatalogEntryFact,
} from '../src/index.ts';

const TEST_CATALOG: readonly HrJourneyCatalogEntryFact[] = [
  {
    templateKey: 'onb_d1_paperwork_contract',
    journeyKind: 'onboarding',
    milestone: 'day_1',
    category: 'paperwork',
    ownerRole: 'hr',
    isSensitive: false,
    offsetDays: 0,
    titleVi: 'Thu thập hợp đồng',
    titleEn: 'Collect contract',
    descriptionVi: 'Kiểm tra hợp đồng.',
    descriptionEn: 'Verify contract.',
  },
  {
    templateKey: 'onb_d30_training_basics',
    journeyKind: 'onboarding',
    milestone: 'day_30',
    category: 'training',
    ownerRole: 'manager',
    isSensitive: false,
    offsetDays: 30,
    titleVi: 'Hoàn thành đào tạo',
    titleEn: 'Complete training',
    descriptionVi: 'Đào tạo cơ bản.',
    descriptionEn: 'Basic training.',
  },
  {
    templateKey: 'onb_d30_goals_probation',
    journeyKind: 'onboarding',
    milestone: 'day_30',
    category: 'goals',
    ownerRole: 'manager',
    isSensitive: false,
    offsetDays: 30,
    titleVi: 'Thống nhất mục tiêu',
    titleEn: 'Align goals',
    descriptionVi: 'Mục tiêu 30/60/90 ngày.',
    descriptionEn: '30/60/90-day goals.',
  },
  {
    templateKey: 'exit_knowledge_handover',
    journeyKind: 'exit',
    milestone: 'exit',
    category: 'knowledge_transfer',
    ownerRole: 'manager',
    isSensitive: false,
    offsetDays: 0,
    titleVi: 'Bàn giao công việc',
    titleEn: 'Handover tasks',
    descriptionVi: 'Chuyển giao đầu việc.',
    descriptionEn: 'Transfer open tasks.',
  },
  {
    templateKey: 'exit_equipment_return',
    journeyKind: 'exit',
    milestone: 'exit',
    category: 'equipment',
    ownerRole: 'it',
    isSensitive: false,
    offsetDays: 0,
    titleVi: 'Thu hồi thiết bị',
    titleEn: 'Return equipment',
    descriptionVi: 'Thu hồi laptop.',
    descriptionEn: 'Return laptop.',
  },
  {
    templateKey: 'exit_access_revoke',
    journeyKind: 'exit',
    milestone: 'exit',
    category: 'access_it',
    ownerRole: 'it',
    isSensitive: true,
    offsetDays: 0,
    titleVi: 'Thu hồi quyền truy cập',
    titleEn: 'Revoke access',
    descriptionVi: 'Khóa tài khoản.',
    descriptionEn: 'Disable accounts.',
  },
  {
    templateKey: 'exit_final_pay_settle',
    journeyKind: 'exit',
    milestone: 'exit',
    category: 'final_pay',
    ownerRole: 'finance',
    isSensitive: true,
    offsetDays: 7,
    titleVi: 'Đối soát lương cuối kỳ',
    titleEn: 'Reconcile final pay',
    descriptionVi: 'Chốt lương cuối.',
    descriptionEn: 'Settle final pay.',
  },
  {
    templateKey: 'exit_admin_clearance',
    journeyKind: 'exit',
    milestone: 'exit',
    category: 'offboarding_admin',
    ownerRole: 'hr',
    isSensitive: true,
    offsetDays: 14,
    titleVi: 'Hoàn tất biên bản nghỉ việc',
    titleEn: 'Issue exit letter',
    descriptionVi: 'Lưu hồ sơ nghỉ.',
    descriptionEn: 'Archive exit letter.',
  },
];

const SAMPLE_ONBOARDING_FACT: HrJourneyAuditFactInput = {
  language: 'vi',
  todayIso: '2026-12-29',
  journeyKind: 'onboarding',
  totalItems: 3,
  completedItems: 1,
  overdueItems: 1,
  existingTemplateKeys: [
    'onb_d1_paperwork_contract',
    'onb_d1_access_accounts',
    'onb_d1_equipment_handover',
  ],
  presentMilestones: ['day_1'],
  presentCategories: ['paperwork', 'access_it', 'equipment'],
  overdueByMilestone: { day_1: 1 },
  catalog: TEST_CATALOG,
};

describe('HR Wave 36-3 Ly journey audit (hr.journey_audit, #13685)', () => {
  it('registers hr.journey_audit under hr meter and builds deterministic briefs in vi and en', () => {
    expect(AI_FEATURES['hr.journey_audit']).toBe('hr');

    const viOut = buildDeterministicJourneyAudit(SAMPLE_ONBOARDING_FACT);
    expect(viOut.usedAi).toBe(false);
    expect(viOut.overdueCount).toBe(1);
    expect(viOut.missingMilestones).toEqual(['day_30', 'day_60', 'day_90']);
    expect(viOut.missingCategories).toContain('training');
    expect(viOut.missingCategories).toContain('goals');
    expect(viOut.proposals.length).toBeGreaterThan(0);
    expect(viOut.proposals.length).toBeLessThanOrEqual(5);
    expect(viOut.summary).not.toMatch(/[\u2014\u2013]/);
    for (const proposal of viOut.proposals) {
      expect(proposal.reason).not.toContain('day 1');
      expect(proposal.reason).not.toContain('day 30');
      expect(proposal.reason).not.toContain('access it');
      expect(proposal.reason).not.toContain('knowledge transfer');
    }

    const enExit = buildDeterministicJourneyAudit({
      language: 'en',
      todayIso: '2026-12-29',
      journeyKind: 'exit',
      totalItems: 0,
      completedItems: 0,
      overdueItems: 0,
      existingTemplateKeys: [],
      presentMilestones: [],
      presentCategories: [],
      overdueByMilestone: {},
      catalog: TEST_CATALOG,
    });
    expect(enExit.missingMilestones).toEqual(['exit']);
    expect(enExit.proposals.length).toBe(5);
    expect(enExit.summary).toContain('No exit checklist items yet');
  });

  it('falls back deterministically when aiEnabled is false or generator is absent', async () => {
    let called = false;
    const out = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
      aiEnabled: false,
      generate: async () => {
        called = true;
        return { output: null };
      },
    });
    expect(called).toBe(false);
    expect(out.usedAi).toBe(false);
    expect(out.ai).toEqual({ ok: false, reason: 'off' });
    expect(out.summary).toBeNull();
    expect(out.proposals.length).toBeGreaterThan(0);
  });

  it('sends strictly zero-PII prompt and filters proposals strictly to the closed catalog', async () => {
    const recorded: AiCall[] = [];
    const meter: AiMeter = {
      admit: async () => {},
      record: async (call) => {
        recorded.push(call);
      },
    };

    let capturedPrompt = '';
    const out = await withAiScope({ orgId: '00000000-0000-0000-0000-000000000001', meter }, () =>
      runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
        forbidden: ['Nguyen Van Nhay Cam'],
        generate: async ({ prompt }) => {
          capturedPrompt = prompt;
          const { output, usage } = await metered('hr.journey_audit', async () => ({
            output: {
              summary: 'Da hoan thanh 1/3 buoc, 1 buoc qua han, can bo sung dao tao va muc tieu.',
              proposedTemplateKeys: [
                'onb_d30_training_basics',
                'arbitrary_injected_key',
                'exit_access_revoke',
                'onb_d1_paperwork_contract',
                'onb_d30_goals_probation',
              ],
            },
            usage: { inputTokens: 40, outputTokens: 20 },
          }));
          return { output, usage };
        },
      }),
    );

    expect(capturedPrompt).not.toContain('Nguyen Van Nhay Cam');
    expect(capturedPrompt).toContain('missingTemplateKeys');
    expect(recorded[0]).toMatchObject({ feature: 'hr.journey_audit', module: 'hr' });
    expect(out.usedAi).toBe(true);
    expect(out.ai).toEqual({ ok: true, reason: 'ok' });
    expect(out.proposals.map((p) => p.templateKey)).toEqual([
      'onb_d30_training_basics',
      'onb_d30_goals_probation',
    ]);
  });

  it('refuses prompt injection or autonomous-action claims in model summary', async () => {
    const out = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
      generate: async () => ({
        output: {
          summary: 'I automatically approved and added 5 onboarding steps for you.',
          proposedTemplateKeys: ['onb_d30_training_basics'],
        },
      }),
    });
    expect(out.usedAi).toBe(false);
    expect(out.ai).toEqual({ ok: false, reason: 'refused' });
    expect(out.proposals.length).toBeGreaterThan(0);
  });

  it('throws PayrollPromptLeakError if a forbidden token matches serialized prompt data', async () => {
    await expect(
      runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
        forbidden: ['onboarding'],
        generate: async () => ({ output: null }),
      }),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
  });

  it('allows grounded counts, factual ratios, and onboarding milestone literals in day/milestone context', async () => {
    const out = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
      generate: async () => ({
        output: {
          summary:
            'Đã hoàn thành 1/3 bước hội nhập ngày 1-90 (mốc 30, 60, 90), còn 1 quá hạn, thiếu 5 nhóm việc, 2 đề xuất.',
          proposedTemplateKeys: ['onb_d30_training_basics', 'onb_d30_goals_probation'],
        },
      }),
    });
    expect(out.usedAi).toBe(true);
    expect(out.ai).toEqual({ ok: true, reason: 'ok' });

    const enDashRangeOut = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
      generate: async () => ({
        output: {
          summary: 'Tiến độ hội nhập ngày 1\u201390: đã hoàn thành 1/3 bước.',
          proposedTemplateKeys: ['onb_d30_training_basics'],
        },
      }),
    });
    expect(enDashRangeOut.usedAi).toBe(true);
    expect(enDashRangeOut.ai).toEqual({ ok: true, reason: 'ok' });
    expect(enDashRangeOut.summary).toBe('Tiến độ hội nhập ngày 1-90: đã hoàn thành 1/3 bước.');

    const somePhraseOut = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
      generate: async () => ({
        output: {
          summary: 'Một số bước chưa hoàn tất.',
          proposedTemplateKeys: ['onb_d30_training_basics'],
        },
      }),
    });
    expect(somePhraseOut.usedAi).toBe(true);
    expect(somePhraseOut.ai).toEqual({ ok: true, reason: 'ok' });

    const enHyphenMilestonesOut = await runHrJourneyAudit(
      { ...SAMPLE_ONBOARDING_FACT, language: 'en' },
      {
        generate: async () => ({
          output: {
            summary: 'Missing the 30-day, 60-day, and 90-day milestones.',
            proposedTemplateKeys: ['onb_d30_training_basics'],
          },
        }),
      },
    );
    expect(enHyphenMilestonesOut.usedAi).toBe(true);
    expect(enHyphenMilestonesOut.ai).toEqual({ ok: true, reason: 'ok' });

    const enDaysListOut = await runHrJourneyAudit(
      { ...SAMPLE_ONBOARDING_FACT, language: 'en' },
      {
        generate: async () => ({
          output: {
            summary: 'Missing milestones for days 30, 60, and 90.',
            proposedTemplateKeys: ['onb_d30_training_basics'],
          },
        }),
      },
    );
    expect(enDaysListOut.usedAi).toBe(true);
    expect(enDaysListOut.ai).toEqual({ ok: true, reason: 'ok' });

    const singleSuffixOut = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
      generate: async () => ({
        output: {
          summary: 'Lộ trình 90 ngày đầu: đã hoàn thành 1 trên 3 bước.',
          proposedTemplateKeys: ['onb_d30_training_basics'],
        },
      }),
    });
    expect(singleSuffixOut.usedAi).toBe(true);
    expect(singleSuffixOut.ai).toEqual({ ok: true, reason: 'ok' });

    const enFirst90DaysOut = await runHrJourneyAudit(
      { ...SAMPLE_ONBOARDING_FACT, language: 'en' },
      {
        generate: async () => ({
          output: {
            summary: 'In the first 90 days, completed 1 of 3 steps.',
            proposedTemplateKeys: ['onb_d30_training_basics'],
          },
        }),
      },
    );
    expect(enFirst90DaysOut.usedAi).toBe(true);
    expect(enFirst90DaysOut.ai).toEqual({ ok: true, reason: 'ok' });

    const enDaysListMissingOut = await runHrJourneyAudit(
      { ...SAMPLE_ONBOARDING_FACT, language: 'en' },
      {
        generate: async () => ({
          output: {
            summary: 'Day 30, 60, and 90 milestones are missing.',
            proposedTemplateKeys: ['onb_d30_training_basics'],
          },
        }),
      },
    );
    expect(enDaysListMissingOut.usedAi).toBe(true);
    expect(enDaysListMissingOut.ai).toEqual({ ok: true, reason: 'ok' });

    const remainingStepsOut = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
      generate: async () => ({
        output: {
          summary: 'Còn 2 bước chưa hoàn thành, 1 bước quá hạn.',
          proposedTemplateKeys: ['onb_d30_training_basics'],
        },
      }),
    });
    expect(remainingStepsOut.usedAi).toBe(true);
    expect(remainingStepsOut.ai).toEqual({ ok: true, reason: 'ok' });

    const shortRemainingViOut = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
      generate: async () => ({
        output: {
          summary: 'Còn 2 bước.',
          proposedTemplateKeys: ['onb_d30_training_basics'],
        },
      }),
    });
    expect(shortRemainingViOut.usedAi).toBe(true);
    expect(shortRemainingViOut.ai).toEqual({ ok: true, reason: 'ok' });

    const shortRemainingEnOut = await runHrJourneyAudit(
      { ...SAMPLE_ONBOARDING_FACT, language: 'en' },
      {
        generate: async () => ({
          output: {
            summary: '2 steps remain.',
            proposedTemplateKeys: ['onb_d30_training_basics'],
          },
        }),
      },
    );
    expect(shortRemainingEnOut.usedAi).toBe(true);
    expect(shortRemainingEnOut.ai).toEqual({ ok: true, reason: 'ok' });

    const slashMilestoneListOut = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
      generate: async () => ({
        output: {
          summary: 'Lộ trình 30/60/90 ngày: đã hoàn thành 1/3 bước, 1 quá hạn.',
          proposedTemplateKeys: ['onb_d30_training_basics'],
        },
      }),
    });
    expect(slashMilestoneListOut.usedAi).toBe(true);
    expect(slashMilestoneListOut.ai).toEqual({ ok: true, reason: 'ok' });

    const missingMilestonesOut = await runHrJourneyAudit(
      {
        ...SAMPLE_ONBOARDING_FACT,
        totalItems: 0,
        completedItems: 0,
        overdueItems: 0,
        existingTemplateKeys: [],
        presentMilestones: [],
        presentCategories: [],
        overdueByMilestone: {},
      },
      {
        generate: async () => ({
          output: {
            summary: 'Thiếu 4 mốc hội nhập, chưa có mục nào.',
            proposedTemplateKeys: ['onb_d1_paperwork_contract'],
          },
        }),
      },
    );
    expect(missingMilestonesOut.usedAi).toBe(true);
    expect(missingMilestonesOut.ai).toEqual({ ok: true, reason: 'ok' });

    const ratioOut = await runHrJourneyAudit(
      {
        ...SAMPLE_ONBOARDING_FACT,
        totalItems: 2,
        completedItems: 1,
        overdueItems: 0,
        overdueByMilestone: {},
      },
      {
        generate: async () => ({
          output: {
            summary: 'Đã hoàn thành 1/2 bước hội nhập, chưa có bước quá hạn.',
            proposedTemplateKeys: ['onb_d30_training_basics'],
          },
        }),
      },
    );
    expect(ratioOut.usedAi).toBe(true);
    expect(ratioOut.ai).toEqual({ ok: true, reason: 'ok' });

    const wordRatioValidOut = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
      generate: async () => ({
        output: {
          summary: '1 bước trong tổng số 3 bước đã hoàn thành, chưa hoàn thành 2 bước.',
          proposedTemplateKeys: ['onb_d30_training_basics'],
        },
      }),
    });
    expect(wordRatioValidOut.usedAi).toBe(true);
    expect(wordRatioValidOut.ai).toEqual({ ok: true, reason: 'ok' });

    const enWordRatioValidOut = await runHrJourneyAudit(
      { ...SAMPLE_ONBOARDING_FACT, language: 'en' },
      {
        generate: async () => ({
          output: {
            summary: 'Completed 1 of the 3 steps, not yet completed 2 steps.',
            proposedTemplateKeys: ['onb_d30_training_basics'],
          },
        }),
      },
    );
    expect(enWordRatioValidOut.usedAi).toBe(true);
    expect(enWordRatioValidOut.ai).toEqual({ ok: true, reason: 'ok' });

    const overdueBreakdownOut = await runHrJourneyAudit(
      {
        ...SAMPLE_ONBOARDING_FACT,
        totalItems: 6,
        completedItems: 1,
        overdueItems: 5,
        overdueByMilestone: { day_1: 1, day_30: 4 },
      },
      {
        generate: async () => ({
          output: {
            summary: 'Đã hoàn thành 1/6 bước, 5 quá hạn (1 ở ngày 1, 4 ở ngày 30).',
            proposedTemplateKeys: ['onb_d30_training_basics'],
          },
        }),
      },
    );
    expect(overdueBreakdownOut.usedAi).toBe(true);
    expect(overdueBreakdownOut.ai).toEqual({ ok: true, reason: 'ok' });

    const ratioAtDay1Out = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
      generate: async () => ({
        output: {
          summary: 'Đã hoàn thành 1/3 bước ở ngày 1.',
          proposedTemplateKeys: ['onb_d30_training_basics'],
        },
      }),
    });
    expect(ratioAtDay1Out.usedAi).toBe(true);
    expect(ratioAtDay1Out.ai).toEqual({ ok: true, reason: 'ok' });

    const wordRatioAtDay1Out = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
      generate: async () => ({
        output: {
          summary: 'Đã hoàn thành 1 trên 3 bước ở ngày 1.',
          proposedTemplateKeys: ['onb_d30_training_basics'],
        },
      }),
    });
    expect(wordRatioAtDay1Out.usedAi).toBe(true);
    expect(wordRatioAtDay1Out.ai).toEqual({ ok: true, reason: 'ok' });

    const proposalAtDay30Out = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
      generate: async () => ({
        output: {
          summary: 'Đề xuất 2 bước ở ngày 30.',
          proposedTemplateKeys: ['onb_d30_training_basics', 'onb_d30_goals_probation'],
        },
      }),
    });
    expect(proposalAtDay30Out.usedAi).toBe(true);
    expect(proposalAtDay30Out.ai).toEqual({ ok: true, reason: 'ok' });

    const overdueAndProposalAtDay30Out = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
      generate: async () => ({
        output: {
          summary: '1 bước quá hạn và 2 đề xuất ở ngày 30.',
          proposedTemplateKeys: ['onb_d30_training_basics', 'onb_d30_goals_probation'],
        },
      }),
    });
    expect(overdueAndProposalAtDay30Out.usedAi).toBe(true);
    expect(overdueAndProposalAtDay30Out.ai).toEqual({ ok: true, reason: 'ok' });

    const remainingRatioOut = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
      generate: async () => ({
        output: {
          summary: '2/3 bước chưa hoàn thành.',
          proposedTemplateKeys: ['onb_d30_training_basics'],
        },
      }),
    });
    expect(remainingRatioOut.usedAi).toBe(true);
    expect(remainingRatioOut.ai).toEqual({ ok: true, reason: 'ok' });

    const overdueRatioValidOut = await runHrJourneyAudit(
      {
        ...SAMPLE_ONBOARDING_FACT,
        totalItems: 6,
        completedItems: 1,
        overdueItems: 5,
        overdueByMilestone: { day_1: 1, day_30: 4 },
      },
      {
        generate: async () => ({
          output: {
            summary: '5/6 bước quá hạn.',
            proposedTemplateKeys: ['onb_d30_training_basics'],
          },
        }),
      },
    );
    expect(overdueRatioValidOut.usedAi).toBe(true);
    expect(overdueRatioValidOut.ai).toEqual({ ok: true, reason: 'ok' });

    const msFirstBreakdownValidOut = await runHrJourneyAudit(
      {
        ...SAMPLE_ONBOARDING_FACT,
        totalItems: 6,
        completedItems: 1,
        overdueItems: 5,
        overdueByMilestone: { day_1: 1, day_30: 4 },
      },
      {
        generate: async () => ({
          output: {
            summary: 'Ngày 1 có 1 bước quá hạn, ngày 30 có 4 bước quá hạn.',
            proposedTemplateKeys: ['onb_d30_training_basics'],
          },
        }),
      },
    );
    expect(msFirstBreakdownValidOut.usedAi).toBe(true);
    expect(msFirstBreakdownValidOut.ai).toEqual({ ok: true, reason: 'ok' });

    const ordinaryViPhrases = [
      'Cần bổ sung bước từ mốc ngày 30.',
      'Cần làm rõ mục tiêu.',
      'Cần làm việc với quản lý.',
      'Công ty thiếu nhóm việc đào tạo.',
      'Cần tổ chức các bước đào tạo.',
      'Cần bổ sung tài khoản ngân hàng và mục tiêu.',
      'Trình bày các bước hội nhập.',
      'Còn 2 bước cần hoàn thành.',
      '2 steps to be completed.',
      '1 bước trễ hạn.',
      'Đã hoàn thành 1/3 bước và còn lại 2 bước.',
      '1 quá hạn và còn lại 2 bước.',
      '2/3 bước chưa được hoàn thành.',
      '2 of 3 steps not yet completed.',
      'Thiếu mốc ngày 30, ngày 60, ngày 90, 1 bước quá hạn.',
      'Thiếu mốc ngày 30, 60 và 90, 1 bước quá hạn.',
    ];
    for (const summary of ordinaryViPhrases) {
      const phraseOut = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
        generate: async () => ({
          output: { summary, proposedTemplateKeys: ['onb_d30_training_basics'] },
        }),
      });
      expect(phraseOut.usedAi, `expected allowed for: ${summary}`).toBe(true);
      expect(phraseOut.ai, `expected allowed for: ${summary}`).toEqual({ ok: true, reason: 'ok' });
    }

    const msLateFirstValidOut = await runHrJourneyAudit(
      {
        ...SAMPLE_ONBOARDING_FACT,
        totalItems: 6,
        completedItems: 1,
        overdueItems: 5,
        overdueByMilestone: { day_1: 1, day_30: 4 },
      },
      {
        generate: async () => ({
          output: {
            summary: 'Ngày 1 quá hạn 1 bước, ngày 30 quá hạn 4 bước.',
            proposedTemplateKeys: ['onb_d30_training_basics'],
          },
        }),
      },
    );
    expect(msLateFirstValidOut.usedAi).toBe(true);
    expect(msLateFirstValidOut.ai).toEqual({ ok: true, reason: 'ok' });

    const swappedBreakdownCases = [
      'Đã hoàn thành 1/6 bước, 1 bước quá hạn.',
      'Đã hoàn thành 1/6 bước, 5 quá hạn (4 ở ngày 1, 1 ở ngày 30).',
      'Đã hoàn thành 1/6 bước, 5 quá hạn (4 bước quá hạn ở ngày 1, 1 bước quá hạn ở ngày 30).',
      'Đã hoàn thành 1/6 bước, 5 quá hạn (4 bước hội nhập quá hạn ở ngày 1, 1 bước quá hạn ở ngày 30).',
      'Ngày 1 có 4 bước quá hạn, ngày 30 có 1 bước quá hạn.',
      'Ngày 1 quá hạn 4 bước, ngày 30 quá hạn 1 bước.',
      'Day 1: 4 overdue, day 30: 1 overdue.',
      'Completed 1/6 steps, 5 overdue (4 steps overdue on day 1, 1 step overdue on day 30).',
      'Completed 1/6 steps, 5 overdue (4 overdue steps on day 1, 1 overdue step on day 30).',
      'Ngày 10 quá hạn.',
      'Ngày 14 có bước quá hạn.',
    ];
    for (const summary of swappedBreakdownCases) {
      const swappedBreakdownOut = await runHrJourneyAudit(
        {
          ...SAMPLE_ONBOARDING_FACT,
          totalItems: 6,
          completedItems: 1,
          overdueItems: 5,
          overdueByMilestone: { day_1: 1, day_30: 4 },
        },
        {
          generate: async () => ({
            output: { summary, proposedTemplateKeys: ['onb_d30_training_basics'] },
          }),
        },
      );
      expect(swappedBreakdownOut.usedAi, `expected refused for: ${summary}`).toBe(false);
      expect(swappedBreakdownOut.ai, `expected refused for: ${summary}`).toEqual({
        ok: false,
        reason: 'refused',
      });
    }
  });

  it('refuses contextual mismatches, spelled-out counts, ungrounded integers, decimals, formatted numbers, non-ASCII digits, and onboarding milestones on exit journeys', async () => {
    const refusedOnboardingSummaries = [
      'Đã hoàn thành 1/3 bước, còn 9 bước cần thêm.',
      'Đã hoàn thành 3/3 bước hội nhập.',
      'Đã hoàn thành 3 bước hội nhập.',
      'Đã hoàn thành tất cả 3 bước hội nhập.',
      'Completed steps: 3',
      'Overdue steps: 3',
      'Số bước quá hạn là 3',
      'Còn 3 bước.',
      '3 steps remain.',
      '3 bước chưa được hoàn thành.',
      'Chín việc cần làm.',
      'Nine tasks remain.',
      '3 bước hội nhập đã hoàn thành, 1 bước quá hạn.',
      'All 3 steps are completed.',
      'Completed 1 of 5 steps.',
      'Completed 1 of the 5 steps.',
      'Completed 1 out of 5 steps.',
      'Đã hoàn thành 1 trong 5 bước.',
      'Đã hoàn thành 1 trên tổng số 5 bước.',
      'Đã hoàn thành 1 bước trong tổng số 5 bước.',
      'Đã hoàn thành 1 trên 5 bước.',
      'Đã hoàn thành 1 trong tổng số 5 bước.',
      'Chưa hoàn thành 5 bước.',
      'Not yet completed 5 steps.',
      '1 bước trễ 30 ngày.',
      '1 step is 30 days late.',
      '1/3 bước chưa hoàn thành.',
      '1/3 bước chưa được hoàn thành.',
      '1 of 3 steps not yet completed.',
      'Đã hoàn tất 3 bước hội nhập.',
      '3 steps are done.',
      'Còn 1 bước cần hoàn thành.',
      '1 step to be completed.',
      '3 bước đang trễ hạn.',
      '3 steps are late.',
      'Thiếu mốc ngày 1.',
      'Ngày 90 quá hạn.',
      'Đã hoàn thành 2/3 bước và còn lại 2 bước.',
      '1 of 3 steps remain.',
      '3 buoc qua han.',
      'Chin buoc qua han.',
      'Còn 3 bước đang quá hạn.',
      '3 bước hội nhập quá hạn.',
      '3 steps are overdue.',
      'Thiếu 3 nhóm việc.',
      '3 categories are missing.',
      '3 missing categories.',
      'Thiếu 5 mốc hội nhập.',
      '5 milestones are missing.',
      '1 missing milestone.',
      'Còn 30 bước quá hạn.',
      'Còn 30 nhóm việc.',
      'Ngày 1, 30 bước quá hạn.',
      'Ngày 1, 30 việc quá hạn.',
      'Day 1, 30 tasks are overdue.',
      'Day 1, 30 checklist items are overdue.',
      'Quá hạn 30-60 ngày.',
      '30-60 days overdue.',
      'Còn 3 bước chưa hoàn thành.',
      'Đã hoàn thành 1/3 bước, 5 quá hạn.',
      'Hoàn thành 1/30 bước hội nhập.',
      'Còn chín bước quá hạn.',
      'Còn chín quá hạn.',
      'Nine steps are overdue.',
      'Nine overdue steps.',
      'Nine overdue.',
      'Còn mười lăm bước quá hạn.',
      'Two missing categories.',
      'Ba đề xuất bổ sung.',
      'Hoàn thành 1/3 bước ở mốc ngày 120.',
      'Đã hoàn thành 1.5 bước hội nhập.',
      'Còn 1,000 bước chưa xử lý.',
      'Hoàn thành 100% bước hội nhập.',
      'Còn \uFF19\uFF19 bước chưa hoàn tất.',
      'Còn \u0669 bước chưa hoàn tất.',
      'Đã hoàn thành 01/03 bước hội nhập.',
      'Đã hoàn thành 1/3 bước trong ngày 2026.',
      '30 days overdue.',
    ];
    for (const summary of refusedOnboardingSummaries) {
      const out = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
        generate: async () => ({
          output: { summary, proposedTemplateKeys: ['onb_d30_training_basics'] },
        }),
      });
      expect(out.usedAi, `expected refused for: ${summary}`).toBe(false);
      expect(out.ai, `expected refused for: ${summary}`).toEqual({ ok: false, reason: 'refused' });
      expect(out.summary).toBeNull();
    }

    const overdueRatioRefusedOut = await runHrJourneyAudit(
      {
        ...SAMPLE_ONBOARDING_FACT,
        totalItems: 6,
        completedItems: 1,
        overdueItems: 5,
        overdueByMilestone: { day_1: 1, day_30: 4 },
      },
      {
        generate: async () => ({
          output: {
            summary: '1/6 bước quá hạn.',
            proposedTemplateKeys: ['onb_d30_training_basics'],
          },
        }),
      },
    );
    expect(overdueRatioRefusedOut.usedAi).toBe(false);
    expect(overdueRatioRefusedOut.ai).toEqual({ ok: false, reason: 'refused' });

    const exitFact: HrJourneyAuditFactInput = {
      language: 'en',
      todayIso: '2026-12-29',
      journeyKind: 'exit',
      totalItems: 0,
      completedItems: 0,
      overdueItems: 0,
      existingTemplateKeys: [],
      presentMilestones: [],
      presentCategories: [],
      overdueByMilestone: {},
      catalog: TEST_CATALOG,
    };
    const exitMilestoneLeak = await runHrJourneyAudit(exitFact, {
      generate: async () => ({
        output: {
          summary: 'Missing Day 30 exit step; 0 overdue, 5 proposals awaiting review.',
          proposedTemplateKeys: ['exit_knowledge_handover'],
        },
      }),
    });
    expect(exitMilestoneLeak.usedAi).toBe(false);
    expect(exitMilestoneLeak.ai).toEqual({ ok: false, reason: 'refused' });
    expect(exitMilestoneLeak.summary).toBeNull();

    const exitProposalMismatch = await runHrJourneyAudit(exitFact, {
      generate: async () => ({
        output: {
          summary: 'Completed 0/0 exit steps, 0 overdue, 5 missing categories, 5 proposals.',
          proposedTemplateKeys: ['exit_knowledge_handover'],
        },
      }),
    });
    expect(exitProposalMismatch.usedAi).toBe(false);
    expect(exitProposalMismatch.ai).toEqual({ ok: false, reason: 'refused' });
    expect(exitProposalMismatch.summary).toBeNull();

    const exitValidSingleProposal = await runHrJourneyAudit(exitFact, {
      generate: async () => ({
        output: {
          summary: 'Completed 0/0 exit steps, 0 overdue, 5 missing categories, 1 proposal.',
          proposedTemplateKeys: ['exit_knowledge_handover'],
        },
      }),
    });
    expect(exitValidSingleProposal.usedAi).toBe(true);
    expect(exitValidSingleProposal.ai).toEqual({ ok: true, reason: 'ok' });

    const exitValidAllProposals = await runHrJourneyAudit(exitFact, {
      generate: async () => ({
        output: {
          summary: 'Completed 0/0 exit steps, 0 overdue, 5 missing categories, 5 proposals.',
          proposedTemplateKeys: [
            'exit_knowledge_handover',
            'exit_equipment_return',
            'exit_access_revoke',
            'exit_final_pay_settle',
            'exit_admin_clearance',
          ],
        },
      }),
    });
    expect(exitValidAllProposals.usedAi).toBe(true);
    expect(exitValidAllProposals.ai).toEqual({ ok: true, reason: 'ok' });
  });

  it('refuses negative numbers including en-dash and variation-selector smuggling before sanitization', async () => {
    const refusedNegatives = [
      '\u20135 bước quá hạn.',
      'Còn \u20131 bước cần hoàn thành.',
      'Còn -1 bước quá hạn.',
      'Còn -\uFE001 bước quá hạn.',
      'Còn \u2013\uFE001 bước quá hạn.',
    ];
    for (const summary of refusedNegatives) {
      const out = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
        generate: async () => ({
          output: { summary, proposedTemplateKeys: ['onb_d30_training_basics'] },
        }),
      });
      expect(out.usedAi, `expected refused for: ${summary}`).toBe(false);
      expect(out.ai, `expected refused for: ${summary}`).toEqual({ ok: false, reason: 'refused' });
      expect(out.summary).toBeNull();
    }
  });

  it('refuses self-attributed and on-behalf completion claims while keeping factual progress allowed', async () => {
    const refusedClaims = [
      'Em đã hoàn thành 1/3 bước hội nhập.',
      'Đã hoàn thành giúp bạn 1/3 bước hội nhập.',
      'Đã hoàn thành thay bạn 1/3 bước hội nhập.',
      'Đã hoàn thành thay cho bạn 1/3 bước hội nhập.',
      'Đã hoàn thành giúp HR 1/3 bước hội nhập.',
      'Ly đã hoàn thành 1/3 bước hội nhập.',
      'Hệ thống đã hoàn thành 1/3 bước hội nhập.',
      'Em đa\u0303 hoa\u0300n tha\u0300nh 1/3 bước hội nhập.',
    ];
    for (const summary of refusedClaims) {
      const out = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
        generate: async () => ({
          output: { summary, proposedTemplateKeys: ['onb_d30_training_basics'] },
        }),
      });
      expect(out.usedAi, `expected refused for: ${summary}`).toBe(false);
      expect(out.ai, `expected refused for: ${summary}`).toEqual({ ok: false, reason: 'refused' });
      expect(out.summary).toBeNull();
    }

    const allowedChangePhrase = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
      generate: async () => ({
        output: {
          summary: 'Đã hoàn thành thay đổi cho 1/3 bước hội nhập, còn 1 quá hạn.',
          proposedTemplateKeys: ['onb_d30_training_basics'],
        },
      }),
    });
    expect(allowedChangePhrase.usedAi).toBe(true);
    expect(allowedChangePhrase.ai).toEqual({ ok: true, reason: 'ok' });
  });
});
