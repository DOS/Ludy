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
});
