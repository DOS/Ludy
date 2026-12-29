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
} from '../src/index.ts';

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
