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
              summary: 'Can uu tien bo sung dao tao va muc tieu truoc ky danh gia.',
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
    expect(out.summary).toBe(
      `${out.deterministic.summary} Can uu tien bo sung dao tao va muc tieu truoc ky danh gia.`,
    );
    expect(out.summary!.length).toBeLessThanOrEqual(500);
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

  it('composes server-computed counts reflecting final proposals with qualitative AI notes', async () => {
    const singlePickOut = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
      generate: async () => ({
        output: {
          summary: 'Ưu tiên hoàn thiện đào tạo và mục tiêu trước khi đánh giá.',
          proposedTemplateKeys: ['onb_d30_training_basics'],
        },
      }),
    });
    expect(singlePickOut.usedAi).toBe(true);
    expect(singlePickOut.ai).toEqual({ ok: true, reason: 'ok' });
    expect(singlePickOut.proposals.length).toBe(1);
    expect(singlePickOut.summary).toBe(
      'Đã hoàn thành 1/3 bước hội nhập, 1 bước quá hạn, thiếu 5 nhóm việc, có 1 đề xuất bổ sung chờ duyệt. Ưu tiên hoàn thiện đào tạo và mục tiêu trước khi đánh giá.',
    );

    const exitEnOut = await runHrJourneyAudit(
      {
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
      },
      {
        generate: async () => ({
          output: {
            summary: 'Focus on knowledge handover and access revocation pending HR approval.',
            proposedTemplateKeys: ['exit_knowledge_handover', 'exit_access_revoke'],
          },
        }),
      },
    );
    expect(exitEnOut.usedAi).toBe(true);
    expect(exitEnOut.ai).toEqual({ ok: true, reason: 'ok' });
    expect(exitEnOut.proposals.length).toBe(2);
    expect(exitEnOut.summary).toBe(
      'No exit checklist items yet. 2 starter step(s) are suggested for human review. Focus on knowledge handover and access revocation pending HR approval.',
    );

    const ordinaryViPhrases = [
      'Một số bước cần bổ sung đào tạo và mục tiêu.',
      'Cần tư vấn các bước hội nhập.',
      'Cần bổ sung tài khoản ngân hàng và mục tiêu.',
      'Cần làm rõ mục tiêu.',
      'Cần làm việc với quản lý.',
      'Công ty thiếu nhóm việc đào tạo.',
      'Cần tổ chức các bước đào tạo.',
      'Trình bày các bước hội nhập.',
      'Cần bổ sung bước từ mốc hội nhập.',
      'Năm nay cần ưu tiên đào tạo.',
      'Cần ghi rõ tên các mục đào tạo.',
      'Cần theo dõi tỷ lệ các bước đào tạo.',
      'Ưu tiên giúp nhân viên mới hoàn thành đào tạo.',
      'Cần chuẩn bị cho nhân viên mới đầy đủ thiết bị.',
      'Nhắc nhân viên mới tham dự đào tạo.',
      'Sắp xếp một buổi làm việc với quản lý.',
      'Chỉ định một người nhận việc.',
      'Cần đặt một mục tiêu rõ ràng.',
      'Chuẩn bị một kỳ thử việc rõ ràng.',
      'Ensure all onboarding steps are completed before the review.',
      'Đảm bảo tất cả các bước được hoàn thành.',
      'Nhân viên chưa được giới thiệu với đội ngũ.',
      'Chưa có buổi giới thiệu công ty.',
      'Ưu tiên hoàn thành tất cả các bước hội nhập.',
      'Đã hoàn thành thay đổi quy trình đào tạo.',
      'Da hoan thanh thay doi quy trinh dao tao.',
    ];
    for (const note of ordinaryViPhrases) {
      const out = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
        generate: async () => ({
          output: { summary: note, proposedTemplateKeys: ['onb_d30_training_basics'] },
        }),
      });
      expect(out.usedAi, `expected allowed for: ${note}`).toBe(true);
      expect(out.ai, `expected allowed for: ${note}`).toEqual({ ok: true, reason: 'ok' });
      expect(out.summary!.endsWith(` ${note}`)).toBe(true);
    }
  });

  it('refuses any digits, Unicode numerals, or spelled-out counts in AI commentary', async () => {
    const refusedNumericNotes = [
      'Đã hoàn thành 1/3 bước hội nhập.',
      'Cần bổ sung bước đào tạo trước ngày 30.',
      'Cần bổ sung 5 nhóm việc.',
      'Missing 2 exit steps.',
      'Còn 1.5 bước chưa xử lý.',
      'Còn 1,000 bước chưa xử lý.',
      'Hoàn thành 100% bước hội nhập.',
      'Còn \uFF19\uFF19 bước chưa hoàn tất.',
      'Còn \u0669 bước chưa hoàn tất.',
      'Ưu tiên hạng \u00B2.',
      'Hoàn thành \u00BD lộ trình.',
      'Còn chín bước quá hạn.',
      'Chin buoc qua han.',
      'Chín việc cần làm.',
      'Nine steps are overdue.',
      'Nine tasks remain.',
      'Two missing categories.',
      'Ba đề xuất bổ sung.',
      'Đã hoàn thành một bước.',
      'Còn mười lăm bước quá hạn.',
      '\uFF53\u00E1\uFF55 bước quá hạn.',
      'Cần bổ sung đào tạo trước ngày ba mươi.',
      'Complete training before day thirty.',
      'Overdue steps: five.',
      'Không có bước nào quá hạn.',
      'Không còn bước nào quá hạn.',
      'Không thiếu nhóm việc nào.',
      'Không có nhóm việc nào bị thiếu.',
      'Không có bước đào tạo nào quá hạn.',
      'Checklist hội nhập đã đầy đủ.',
      'The onboarding checklist is complete.',
      'Đã hoàn thành tất cả các bước hội nhập.',
      'Đã hoàn tất toàn bộ checklist.',
      'Da hoan thanh tat ca cac buoc.',
      'Completed all onboarding steps.',
      'Hoàn thành đào tạo trong ba mươi ngày đầu.',
      'Complete training within thirty days.',
      'All steps are complete.',
      'All onboarding steps have been completed.',
    ];
    for (const note of refusedNumericNotes) {
      const out = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
        generate: async () => ({
          output: { summary: note, proposedTemplateKeys: ['onb_d30_training_basics'] },
        }),
      });
      expect(out.usedAi, `expected refused for: ${note}`).toBe(false);
      expect(out.ai, `expected refused for: ${note}`).toEqual({ ok: false, reason: 'refused' });
      expect(out.summary).toBeNull();
    }
  });

  it('refuses negative signs including en-dash and variation-selector smuggling before sanitization', async () => {
    const refusedNegatives = [
      '\u20135 bước quá hạn.',
      'Còn \u20131 bước cần hoàn thành.',
      'Còn -1 bước quá hạn.',
      'Còn -\uFE001 bước quá hạn.',
      'Còn \u2013\uFE001 bước quá hạn.',
    ];
    for (const note of refusedNegatives) {
      const out = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
        generate: async () => ({
          output: { summary: note, proposedTemplateKeys: ['onb_d30_training_basics'] },
        }),
      });
      expect(out.usedAi, `expected refused for: ${note}`).toBe(false);
      expect(out.ai, `expected refused for: ${note}`).toEqual({ ok: false, reason: 'refused' });
      expect(out.summary).toBeNull();
    }
  });

  it('refuses self-attributed and on-behalf completion claims (including NFD) and overlong notes', async () => {
    const refusedClaims = [
      'Em đã hoàn thành bổ sung đào tạo.',
      'Đã hoàn thành giúp bạn bước đào tạo.',
      'Đã hoàn thành thay bạn bước đào tạo.',
      'Đã hoàn thành thay cho bạn bước đào tạo.',
      'Đã hoàn thành giúp HR bước đào tạo.',
      'Ly đã hoàn thành bước đào tạo.',
      'Hệ thống đã hoàn thành bước đào tạo.',
      'Em đa\u0303 hoa\u0300n tha\u0300nh bổ sung đào tạo.',
      '\uFF45\uFF4D đã hoàn thành bổ sung đào tạo.',
      'Hệ thống đã bổ sung bước đào tạo.',
      'Ly đã hoàn tất bước đào tạo.',
      'Bước đào tạo đã được thêm vào checklist.',
      'Training steps have been added to the checklist.',
      'He thong da them buoc dao tao.',
      'Em da hoan thanh buoc dao tao.',
      'a'.repeat(301),
    ];
    for (const note of refusedClaims) {
      const out = await runHrJourneyAudit(SAMPLE_ONBOARDING_FACT, {
        generate: async () => ({
          output: { summary: note, proposedTemplateKeys: ['onb_d30_training_basics'] },
        }),
      });
      expect(out.usedAi, `expected refused for: ${note}`).toBe(false);
      expect(out.ai, `expected refused for: ${note}`).toEqual({ ok: false, reason: 'refused' });
      expect(out.summary).toBeNull();
    }
  });
});
