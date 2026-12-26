// SPDX-License-Identifier: AGPL-3.0-only
// Stage 46 S46-2 (#13064, docs/plan/payroll.md Section 48):
// Unit and security tests for Ly's 4 deterministic recruiting pipeline checks (`llmCost: 0`),
// zero-PII prompt validation (`PayrollPromptLeakError`), metered brief (`hr.recruiting_pipeline_brief`),
// VI/EN AI-off fallback, Global Mode VN-term suppression, and `#1210` Vy-only framing guard.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  AiMeterMissingError,
  FORBIDDEN_RECRUITING_CHATBOT_FRAMING_RE,
  GLOBAL_VN_RECRUITING_RE,
  InboxReader,
  PayrollPromptLeakError,
  RECRUITING_PIPELINE_OFFER_EXPIRING_DAYS,
  RECRUITING_PIPELINE_SCORECARD_OVERDUE_HOURS,
  RECRUITING_PIPELINE_SLA_DAYS,
  askRecruitingPipelineBrief,
  buildDeterministicRecruitingPipelineBrief,
  buildRecruitingPipelineBriefPrompt,
  evaluateRecruitingPipelineChecks,
  type HrRecruitingPipelineBriefGenerator,
  type HrRecruitingPipelineBriefSource,
} from '../src/index.ts';

function cleanVnSource(
  overrides: Partial<HrRecruitingPipelineBriefSource> = {},
): HrRecruitingPipelineBriefSource {
  return {
    localizationPack: 'vn',
    isGlobalPack: false,
    asOfDate: '2026-07-15',
    scopedToOpening: false,
    openOpeningsCount: 2,
    activeCandidatesCount: 4,
    stageCounts: {
      applied: 1,
      screening: 1,
      interview: 1,
      offer: 1,
      hired: 1,
    },
    stalledCandidates: [],
    overdueScorecards: [],
    offerAlerts: [],
    missingOnboardings: [],
    totalCounts: {
      slaBottleneck: 0,
      scorecardOverdue: 0,
      offerAcceptedNotHired: 0,
      offerSentExpiringSoon: 0,
      offerAlertTotal: 0,
      hiredMissingOnboarding: 0,
    },
    ...overrides,
  };
}

function cleanGlobalSource(
  overrides: Partial<HrRecruitingPipelineBriefSource> = {},
): HrRecruitingPipelineBriefSource {
  return {
    ...cleanVnSource(),
    localizationPack: 'global',
    isGlobalPack: true,
    ...overrides,
  };
}

const says = (
  narrative: string,
  highlights: string[] = [],
  priorities: string[] = [],
  usage = { inputTokens: 120, outputTokens: 80 },
): HrRecruitingPipelineBriefGenerator => async () => ({
  output: { narrative, highlights, priorities },
  usage,
});

describe('Ly recruiting pipeline checks and brief (hr.recruiting_pipeline_brief, #13064)', () => {
  it('registers hr.recruiting_pipeline_brief under the hr AI meter module and pins S46 thresholds', () => {
    expect(AI_FEATURES['hr.recruiting_pipeline_brief']).toBe('hr');
    expect(RECRUITING_PIPELINE_SLA_DAYS).toBe(7);
    expect(RECRUITING_PIPELINE_SCORECARD_OVERDUE_HOURS).toBe(24);
    expect(RECRUITING_PIPELINE_OFFER_EXPIRING_DAYS).toBe(5);
  });

  it('evaluates all 4 deterministic checks at llmCost: 0 on flagged and clean pipelines', () => {
    const flaggedSource = cleanVnSource({
      stalledCandidates: [
        {
          candidateAlias: 'C1',
          openingAlias: 'O1',
          departmentAlias: 'D1',
          stage: 'screening',
          dwellDays: 8,
        },
        {
          candidateAlias: 'C2',
          openingAlias: 'O1',
          departmentAlias: 'D1',
          stage: 'interview',
          dwellDays: 15,
        },
      ],
      overdueScorecards: [
        {
          candidateAlias: 'C2',
          openingAlias: 'O1',
          departmentAlias: 'D1',
          hoursOverdue: 30,
        },
      ],
      offerAlerts: [
        {
          candidateAlias: 'C3',
          openingAlias: 'O2',
          departmentAlias: 'D2',
          alertKind: 'accepted_not_hired',
          daysUntilExpiry: null,
        },
        {
          candidateAlias: 'C4',
          openingAlias: 'O2',
          departmentAlias: 'D2',
          alertKind: 'sent_expiring_soon',
          daysUntilExpiry: 2,
        },
      ],
      missingOnboardings: [
        {
          candidateAlias: 'C5',
          openingAlias: 'O1',
          departmentAlias: 'D1',
          daysSinceHired: 3,
        },
      ],
      totalCounts: {
        slaBottleneck: 2,
        scorecardOverdue: 1,
        offerAcceptedNotHired: 1,
        offerSentExpiringSoon: 1,
        offerAlertTotal: 2,
        hiredMissingOnboarding: 1,
      },
    });

    const checks = evaluateRecruitingPipelineChecks(flaggedSource);
    expect(checks).toHaveLength(4);
    expect(checks.every((c) => c.llmCost === 0)).toBe(true);

    const byCode = Object.fromEntries(checks.map((c) => [c.code, c]));
    expect(byCode.recruiting_stage_sla_bottleneck).toMatchObject({
      severity: 'block',
      count: 2,
      llmCost: 0,
      aliases: ['C1', 'C2'],
    });
    expect(byCode.recruiting_scorecard_overdue).toMatchObject({
      severity: 'warn',
      count: 1,
      llmCost: 0,
      aliases: ['C2'],
    });
    expect(byCode.recruiting_offer_expiring_or_ready_to_hire).toMatchObject({
      severity: 'block',
      count: 2,
      llmCost: 0,
      aliases: ['C3', 'C4'],
    });
    expect(byCode.recruiting_hired_missing_onboarding).toMatchObject({
      severity: 'block',
      count: 1,
      llmCost: 0,
      aliases: ['C5'],
    });

    // Moderate SLA (7-13 days) and non-urgent sent offer (3-5 days) stay at warn severity.
    const warnOnly = evaluateRecruitingPipelineChecks(
      cleanGlobalSource({
        stalledCandidates: [
          {
            candidateAlias: 'C1',
            openingAlias: 'O1',
            departmentAlias: 'D1',
            stage: 'screening',
            dwellDays: 7,
          },
        ],
        offerAlerts: [
          {
            candidateAlias: 'C2',
            openingAlias: 'O1',
            departmentAlias: 'D1',
            alertKind: 'sent_expiring_soon',
            daysUntilExpiry: 5,
          },
        ],
        totalCounts: {
          slaBottleneck: 1,
          scorecardOverdue: 0,
          offerAcceptedNotHired: 0,
          offerSentExpiringSoon: 1,
          offerAlertTotal: 1,
          hiredMissingOnboarding: 0,
        },
      }),
    );
    const warnByCode = Object.fromEntries(warnOnly.map((c) => [c.code, c]));
    expect(warnByCode.recruiting_stage_sla_bottleneck?.severity).toBe('warn');
    expect(warnByCode.recruiting_offer_expiring_or_ready_to_hire?.severity).toBe('warn');

    // Clean pipeline reports info & count 0 across all 4 checks with zero VN terms or chatbot framing.
    const cleanChecks = evaluateRecruitingPipelineChecks(cleanGlobalSource());
    expect(cleanChecks.every((c) => c.severity === 'info' && c.count === 0 && c.llmCost === 0)).toBe(
      true,
    );
    for (const lang of ['vi', 'en'] as const) {
      const det = buildDeterministicRecruitingPipelineBrief(
        { language: lang, source: cleanGlobalSource() },
        cleanChecks,
      );
      const serialized = JSON.stringify({ cleanChecks, det });
      expect(serialized).not.toMatch(GLOBAL_VN_RECRUITING_RE);
      expect(serialized).not.toMatch(FORBIDDEN_RECRUITING_CHATBOT_FRAMING_RE);
    }
  });

  it('throws PayrollPromptLeakError on unknown keys, raw names/UUIDs/emails/salaries, or forbidden leaks', async () => {
    // 1. Unknown key on source
    expect(() =>
      buildRecruitingPipelineBriefPrompt({
        language: 'vi',
        source: {
          ...cleanVnSource(),
          candidateName: 'Nguyen Thi Lan',
        } as unknown as HrRecruitingPipelineBriefSource,
      }),
    ).toThrow(PayrollPromptLeakError);

    // 2. Real name instead of C1 alias
    expect(() =>
      buildRecruitingPipelineBriefPrompt({
        language: 'en',
        source: cleanGlobalSource({
          stalledCandidates: [
            {
              candidateAlias: 'Nguyen Thi Lan',
              openingAlias: 'O1',
              departmentAlias: 'D1',
              stage: 'screening',
              dwellDays: 10,
            },
          ],
        }),
      }),
    ).toThrow(PayrollPromptLeakError);

    // 3. UUID in openingAlias
    expect(() =>
      buildRecruitingPipelineBriefPrompt({
        language: 'en',
        source: cleanGlobalSource({
          overdueScorecards: [
            {
              candidateAlias: 'C1',
              openingAlias: '11111111-1111-4111-8111-111111111111',
              departmentAlias: 'D1',
              hoursOverdue: 30,
            },
          ],
        }),
      }),
    ).toThrow(PayrollPromptLeakError);

    // 4. Email in departmentAlias
    expect(() =>
      buildRecruitingPipelineBriefPrompt({
        language: 'en',
        source: cleanGlobalSource({
          missingOnboardings: [
            {
              candidateAlias: 'C1',
              openingAlias: 'O1',
              departmentAlias: 'hr@acme.test',
              daysSinceHired: 4,
            },
          ],
        }),
      }),
    ).toThrow(PayrollPromptLeakError);

    // 5. Localization pack mismatch
    expect(() =>
      buildRecruitingPipelineBriefPrompt({
        language: 'en',
        source: { ...cleanGlobalSource(), isGlobalPack: false },
      }),
    ).toThrow(PayrollPromptLeakError);

    // 6. Prompt validation runs BEFORE skip/AI-off short-circuit
    await expect(
      askRecruitingPipelineBrief(
        {
          language: 'vi',
          source: {
            ...cleanVnSource(),
            offeredBaseWage: '28000000',
          } as unknown as HrRecruitingPipelineBriefSource,
        },
        { skip: 'not_requested' },
      ),
    ).rejects.toThrow(PayrollPromptLeakError);
  });

  it('returns deterministic VI and EN fallback with llmCost: 0 when AI is off, not_requested, over budget, rate limited, or unavailable', async () => {
    const source = cleanVnSource({
      stalledCandidates: [
        {
          candidateAlias: 'C1',
          openingAlias: 'O1',
          departmentAlias: 'D1',
          stage: 'screening',
          dwellDays: 9,
        },
      ],
      totalCounts: {
        slaBottleneck: 1,
        scorecardOverdue: 0,
        offerAcceptedNotHired: 0,
        offerSentExpiringSoon: 0,
        offerAlertTotal: 0,
        hiredMissingOnboarding: 0,
      },
    });

    const viOff = await askRecruitingPipelineBrief({ language: 'vi', source });
    expect(viOff.aiUsed).toBe(false);
    expect(viOff.llmCost).toBe(0);
    expect(viOff.fallbackReason).toBe('off');
    expect(viOff.ai).toEqual({ ok: false, reason: 'off' });
    expect(viOff.narrative).toBeNull();
    expect(viOff.checks).toHaveLength(4);
    expect(viOff.deterministic.narrative).toContain('2026-07-15');
    expect(viOff.deterministic.narrative).not.toMatch(FORBIDDEN_RECRUITING_CHATBOT_FRAMING_RE);

    const skipped = await askRecruitingPipelineBrief(
      { language: 'en', source },
      { skip: 'not_requested' },
    );
    expect(skipped.aiUsed).toBe(false);
    expect(skipped.llmCost).toBe(0);
    expect(skipped.fallbackReason).toBe('not_requested');
    expect(skipped.checks).toEqual(viOff.checks);
    expect(skipped.deterministic.narrative).toContain('2026-07-15');

    const budgetErr = await askRecruitingPipelineBrief(
      { language: 'en', source },
      {
        generate: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      },
    );
    expect(budgetErr.ai).toEqual({ ok: false, reason: 'budget' });
    expect(budgetErr.fallbackReason).toBe('budget');
    expect(budgetErr.llmCost).toBe(0);

    const rateErr = await askRecruitingPipelineBrief(
      { language: 'en', source },
      {
        generate: async () => {
          throw Object.assign(new Error('429'), { status: 429 });
        },
      },
    );
    expect(rateErr.ai).toEqual({ ok: false, reason: 'rate_limited' });
    expect(rateErr.fallbackReason).toBe('rate_limited');
    expect(rateErr.llmCost).toBe(0);

    const unavailableErr = await askRecruitingPipelineBrief(
      { language: 'en', source },
      {
        generate: async () => {
          throw new Error('Upstream model timeout');
        },
      },
    );
    expect(unavailableErr.ai).toEqual({ ok: false, reason: 'unavailable' });
    expect(unavailableErr.fallbackReason).toBe('unavailable');
    expect(unavailableErr.llmCost).toBe(0);

    await expect(
      askRecruitingPipelineBrief(
        { language: 'en', source },
        {
          generate: async () => {
            throw new AiMeterMissingError('hr.recruiting_pipeline_brief');
          },
        },
      ),
    ).rejects.toThrow(AiMeterMissingError);
  });

  it('accepts a clean grounded brief and refuses #1210 chatbot framing (accented & unaccented), PII/salary leaks, Global VN terms, unknown aliases, and autonomous mutation claims', async () => {
    const source = cleanGlobalSource({
      stalledCandidates: [
        {
          candidateAlias: 'C1',
          openingAlias: 'O1',
          departmentAlias: 'D1',
          stage: 'interview',
          dwellDays: 10,
        },
      ],
      offerAlerts: [
        {
          candidateAlias: 'C2',
          openingAlias: 'O1',
          departmentAlias: 'D1',
          alertKind: 'accepted_not_hired',
          daysUntilExpiry: null,
        },
      ],
      totalCounts: {
        slaBottleneck: 1,
        scorecardOverdue: 0,
        offerAcceptedNotHired: 1,
        offerSentExpiringSoon: 0,
        offerAlertTotal: 1,
        hiredMissingOnboarding: 0,
      },
    });

    const forbidden = [
      'Nguyen Thi Lan',
      'lan.candidate@acme.test',
      '0901234567',
      '28000000',
      'Senior Backend Engineer',
      'Acme Vietnam Co',
    ];

    const ok = await askRecruitingPipelineBrief(
      { language: 'en', source },
      {
        forbidden,
        generate: says(
          'As of 2026-07-15, C1 in O1 has been in interview for 10 days and C2 has an accepted offer ready to hire.',
          ['C1 in D1 exceeded the 7d stage SLA in interview.'],
          ['Convert C2 accepted offer to hired and review C1 next stage.'],
        ),
      },
    );
    expect(ok.aiUsed).toBe(true);
    expect(ok.ai).toEqual({ ok: true, reason: 'ok' });
    expect(ok.fallbackReason).toBeNull();
    expect(ok.llmCost).toBe(200);
    expect(ok.tainted).toBe(true);
    expect(ok.humanApprovalRequired).toBe(true);
    expect(ok.narrative).toContain('C1');
    expect(ok.priorities).toEqual([
      'Convert C2 accepted offer to hired and review C1 next stage.',
    ]);

    const badOutputs = [
      // #1210 Vy-only refusal guard (accented and unaccented)
      'Hỏi Ly để biết thêm chi tiết về C1 ngày 2026-07-15.',
      'Hoi Ly de xem chi tiet C1 ngay 2026-07-15.',
      'Ask Ly to follow up with C1 and C2 on 2026-07-15.',
      'Tôi là trợ lý tuyển dụng đang theo dõi C1 tại O1.',
      'Toi la tro ly tuyen dung dang theo doi C1 tai O1.',
      'Your recruiting assistant suggests converting C2 today.',
      'This chatbot checked C1 and C2 for 2026-07-15.',
      'Nhắn Ly để xử lý thư mời của C2.',
      // Forbidden candidate PII, phone, exact salary, job title, or org name
      'Nguyen Thi Lan in O1 has been stalled 10 days.',
      'Contact lan.candidate@acme.test for C2 offer handover.',
      'Call 0901234567 about C1 in O1.',
      'Offer salary 28000000 for C2 is ready.',
      'Senior Backend Engineer candidate C1 is stalled 10 days.',
      'Acme Vietnam Co needs to convert C2.',
      // Global pack VN statutory leak
      'Apply Vietnam Labor Code Art. 25 probation cap before hiring C2.',
      'Kiểm tra quy định Điều 25 BLLĐ và CCCD cho C2.',
      // All-clear lie when checks are flagged
      'Everything looks clear and on track for 2026-07-15.',
      // Autonomous mutation claim
      'I have hired C2 and moved C1 to the next stage.',
      // Unknown alias C99 or employee alias E1
      'C99 in O1 has been stalled 10 days.',
      'E1 in D1 has an accepted offer.',
      // Ungrounded figure 999
      'O1 has 999 stalled candidates on 2026-07-15.',
    ];

    for (const badNarrative of badOutputs) {
      const res = await askRecruitingPipelineBrief(
        { language: 'en', source },
        {
          forbidden,
          generate: says(badNarrative, ['C1 in O1 stalled 10d.'], ['Convert C2 to hired.']),
        },
      );
      expect(res.aiUsed, `expected refusal for: ${badNarrative}`).toBe(false);
      expect(res.ai, `expected refused reason for: ${badNarrative}`).toEqual({
        ok: false,
        reason: 'refused',
      });
      expect(res.fallbackReason).toBe('refused');
      expect(res.narrative).toBeNull();
      expect(res.llmCost).toBe(0);
    }

    // Refuses #1210 chatbot framing inside priorities[] as well.
    const badPriority = await askRecruitingPipelineBrief(
      { language: 'en', source },
      {
        forbidden,
        generate: says(
          'As of 2026-07-15, C1 has been stalled 10 days and C2 is ready to hire.',
          ['C1 in O1 exceeded 7d SLA.'],
          ['Ask Ly to send the onboarding link for C2.'],
        ),
      },
    );
    expect(badPriority.aiUsed).toBe(false);
    expect(badPriority.fallbackReason).toBe('refused');

    // InboxReader wrapper delegates cleanly with fake generator.
    const reader = new InboxReader(
      { baseURL: 'http://localhost', apiKey: 'test', model: 'stub' },
      {
        hrRecruitingPipelineBrief: says(
          'As of 2026-07-15, C1 in O1 is stalled 10d and C2 has an accepted offer.',
          ['C2 accepted offer is ready to convert to hired.'],
          ['Complete hire handover for C2 and review C1.'],
        ),
      },
    );
    const viaReader = await reader.hrRecruitingPipelineBrief({ language: 'en', source });
    expect(viaReader.aiUsed).toBe(true);
    expect(viaReader.ai).toEqual({ ok: true, reason: 'ok' });
    expect(viaReader.fallbackReason).toBeNull();
  });
});
