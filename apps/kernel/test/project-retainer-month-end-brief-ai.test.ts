// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  metered,
  type AiMeter,
  type ProjectRetainerMonthEndBriefOutput,
} from '@ludy/agent';
import { zProjectRetainerMonthEndBriefResult } from '@ludy/kernel-contract';
import type { ProjectRetainerMonthEndBriefInputs } from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  ProjectRetainerMonthEndBriefCache,
  computeRetainerBriefFactsHash,
  prepareProjectRetainerMonthEndBrief,
  projectRetainerMonthEndBriefAi,
} from '../src/project-retainer-month-end-brief-ai.ts';

const ORG_ID = '10000000-0000-4000-8000-000000000001';
const USER_ID = '20000000-0000-4000-8000-000000000002';
const PROJ_ID = '11111111-1111-4111-8111-111111111111';
const MILE_ID = '22222222-2222-4222-8222-222222222222';

function makeSource(
  overrides: Partial<ProjectRetainerMonthEndBriefInputs> = {},
): ProjectRetainerMonthEndBriefInputs {
  return {
    asOfDate: '2026-12-20',
    billingMonth: '2026-12',
    counts: {
      totalProjects: 2,
      manageableProjects: 2,
      overServicedCount: 1,
      nearCapCount: 0,
      underUtilizedCount: 0,
      healthyCount: 1,
      unmaterializedCount: 0,
      billingPendingCount: 1,
      billingReadyToProposeCount: 1,
      sopPendingCount: 1,
      nextMonthUnrolledCount: 1,
      upcomingInflow30dItemCount: 1,
      excludedAlreadyInvoicedCount: 0,
      totalContractedHours: '80.00',
      totalLoggedHours: '52.00',
      totalOverageHours: '2.00',
    },
    currencyTotals: [
      {
        currency: 'VND',
        projectCount: 2,
        totalFeeAmount: '30000000',
        totalCostAmount: '25000000',
        totalNetMarginAmount: '5000000',
        netMarginPct: '16.7',
        billedAmount: '15000000',
        unbilledFeeAmount: '15000000',
        inflow30dTotal: '15000000',
        inflow30dHigh: '15000000',
        inflow30dMedium: '0',
        inflow30dProjected: '0',
        inflow60dTotal: '15000000',
        inflow90dTotal: '15000000',
      },
    ],
    overServicedRetainers: [
      {
        projectId: PROJ_ID,
        label: 'Vận hành SME',
        currency: 'VND',
        burnPct: '105.0',
        contractedHours: '40.00',
        loggedHours: '42.00',
        overageHours: '2.00',
        effectiveRate: '357143',
        marginPct: '-10.0',
        netMarginAmount: '-1500000',
        canManage: true,
      },
    ],
    underUtilizedChurnRisks: [],
    collectionBottlenecks: [
      {
        projectId: PROJ_ID,
        milestoneId: MILE_ID,
        label: 'Vận hành SME',
        milestoneLabel: 'Retainer 2026-12',
        kind: 'accepted_unbilled',
        currency: 'VND',
        amount: '15000000',
        dueOn: '2026-12-25',
        billingStatus: 'accepted',
        billingProposalId: null,
        billingReadyToPropose: true,
        milestoneMaterialized: true,
        nextMilestoneMaterialized: false,
        sopPendingCount: 1,
        canManage: true,
      },
    ],
    rolloverTargetByProject: {
      [PROJ_ID]: 'next_month',
    },
    includesPrivateProjects: false,
    aiAllowed: true,
    aiStopped: false,
    aiBudgetSpent: false,
    truncated: false,
    ...overrides,
  };
}

function makeAiOut(): ProjectRetainerMonthEndBriefOutput {
  return {
    summary: 'Kỳ 2026-12 có 2 dự án retainer: 1 vượt định mức và 15.000.000 VND chưa lập hóa đơn.',
    riskCategories: [
      {
        category: 'over_serviced',
        headline: '1 dự án vượt định mức giờ',
        detail: 'Vận hành SME đã dùng 42/40 giờ (105%).',
        affectedCount: 1,
      },
    ],
    recommendedActions: [
      {
        kind: 'propose_billing',
        projectId: PROJ_ID,
        milestoneId: MILE_ID,
        projectLabel: 'Vận hành SME',
        label: 'Đề xuất hóa đơn nháp',
        reason: 'Sẵn sàng gửi duyệt hóa đơn 15.000.000 VND.',
        canExecute: true,
      },
    ],
    source: 'ai',
    tainted: true,
    meta: { totalProjects: 2, currencyCount: 1, riskCategoryCount: 1, actionCount: 1 },
  };
}

describe('project-retainer-month-end-brief-ai (Wave 35D Slice 3)', () => {
  it('returns forbidden, empty, off, paused, budget_exhausted, and busy deterministically without calling AI', async () => {
    let calls = 0;
    const reader = {
      projectRetainerMonthEndBrief: async () => {
        calls += 1;
        return makeAiOut();
      },
    };
    const ai = projectRetainerMonthEndBriefAi(reader, new DraftBudget());

    const forbidden = await prepareProjectRetainerMonthEndBrief(
      ai,
      ORG_ID,
      USER_ID,
      makeSource({ aiAllowed: false }),
      'vi',
    );
    expect(zProjectRetainerMonthEndBriefResult.parse(forbidden).aiState).toBe('forbidden');
    expect(forbidden.source).toBe('deterministic');

    const empty = await prepareProjectRetainerMonthEndBrief(
      ai,
      ORG_ID,
      USER_ID,
      makeSource({ counts: { ...makeSource().counts, totalProjects: 0, manageableProjects: 0 } }),
      'vi',
    );
    expect(empty.aiState).toBe('empty');

    const off = await prepareProjectRetainerMonthEndBrief(
      projectRetainerMonthEndBriefAi(null, new DraftBudget()),
      ORG_ID,
      USER_ID,
      makeSource(),
      'vi',
    );
    expect(off.aiState).toBe('off');
    expect(off.overServicedRetainers).toHaveLength(1);
    expect(off.recommendedActions.length).toBeGreaterThan(0);

    const paused = await prepareProjectRetainerMonthEndBrief(
      ai,
      ORG_ID,
      USER_ID,
      makeSource({ aiStopped: true }),
      'vi',
    );
    expect(paused.aiState).toBe('paused');

    const budgeted = await prepareProjectRetainerMonthEndBrief(
      ai,
      ORG_ID,
      USER_ID,
      makeSource({ aiBudgetSpent: true }),
      'vi',
    );
    expect(budgeted.aiState).toBe('budget_exhausted');

    const busyBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const held = busyBudget.take(ORG_ID, USER_ID);
    const busy = await prepareProjectRetainerMonthEndBrief(
      projectRetainerMonthEndBriefAi(reader, busyBudget),
      ORG_ID,
      USER_ID,
      makeSource(),
      'vi',
    );
    if (held.allowed) held.release();
    expect(busy.aiState).toBe('busy');
    expect(calls).toBe(0);
  });

  it('caches verified AI briefs by (orgId, userId, billingMonth, lang, factsHash), honors refresh, TTL, and kill-switch bypass', async () => {
    let nowMs = 1_000_000;
    const cache = new ProjectRetainerMonthEndBriefCache({ ttlMs: 60_000, now: () => nowMs });
    let calls = 0;
    const meteredFeatures: string[] = [];
    const meter: AiMeter = {
      admit: async (call) => {
        meteredFeatures.push(call.feature);
      },
      record: async () => {},
    };
    const reader = {
      projectRetainerMonthEndBrief: async () => {
        const res = await metered('projects.retainer_month_end_brief', async () => {
          calls += 1;
          return {
            output: makeAiOut(),
            usage: { inputTokens: 100, outputTokens: 50 },
          };
        });
        return res.output;
      },
    };
    const ai = projectRetainerMonthEndBriefAi(reader, new DraftBudget(), cache);
    const src = makeSource();

    const first = await prepareProjectRetainerMonthEndBrief(ai, ORG_ID, USER_ID, src, 'vi', {
      meter,
    });
    expect(first.aiState).toBe('used');
    expect(first.cached).toBe(false);
    expect(calls).toBe(1);
    expect(meteredFeatures).toEqual(['projects.retainer_month_end_brief']);

    // Second call with identical facts hits cache (0 LLM calls).
    const second = await prepareProjectRetainerMonthEndBrief(ai, ORG_ID, USER_ID, src, 'vi', {
      meter,
    });
    expect(second.aiState).toBe('used');
    expect(second.cached).toBe(true);
    expect(calls).toBe(1);

    // Kill-switch engaged must NOT serve stale cached AI output.
    const pausedAfterCache = await prepareProjectRetainerMonthEndBrief(
      ai,
      ORG_ID,
      USER_ID,
      makeSource({ aiStopped: true }),
      'vi',
      { meter },
    );
    expect(pausedAfterCache.aiState).toBe('paused');
    expect(pausedAfterCache.cached).toBe(false);
    expect(calls).toBe(1);

    // Exhausted monthly AI budget must NOT serve stale cached AI output.
    const budgetSpentAfterCache = await prepareProjectRetainerMonthEndBrief(
      ai,
      ORG_ID,
      USER_ID,
      makeSource({ aiBudgetSpent: true }),
      'vi',
      { meter },
    );
    expect(budgetSpentAfterCache.aiState).toBe('budget_exhausted');
    expect(budgetSpentAfterCache.cached).toBe(false);
    expect(calls).toBe(1);

    // refresh: true bypasses cache and re-runs AI.
    const refreshed = await prepareProjectRetainerMonthEndBrief(ai, ORG_ID, USER_ID, src, 'vi', {
      meter,
      refresh: true,
    });
    expect(refreshed.cached).toBe(false);
    expect(calls).toBe(2);

    // Changed facts change the factsHash and miss cache.
    const changed = makeSource({
      counts: { ...src.counts, overServicedCount: 2 },
    });
    expect(
      computeRetainerBriefFactsHash({
        ...src,
        language: 'vi',
      }),
    ).not.toBe(
      computeRetainerBriefFactsHash({
        ...changed,
        language: 'vi',
      }),
    );
    const missAfterChange = await prepareProjectRetainerMonthEndBrief(
      ai,
      ORG_ID,
      USER_ID,
      changed,
      'vi',
      { meter },
    );
    expect(missAfterChange.cached).toBe(false);
    expect(calls).toBe(3);

    // TTL expiry causes cache miss.
    nowMs += 61_000;
    const afterExpiry = await prepareProjectRetainerMonthEndBrief(ai, ORG_ID, USER_ID, src, 'vi', {
      meter,
    });
    expect(afterExpiry.cached).toBe(false);
    expect(calls).toBe(4);
  });

  it('maps AiBudgetExhaustedError to budget_exhausted, runtime failures to failed, and rethrows AiMeterMissingError', async () => {
    const aiBudgetErr = projectRetainerMonthEndBriefAi(
      {
        projectRetainerMonthEndBrief: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      },
      new DraftBudget(),
    );
    const budgetRes = await prepareProjectRetainerMonthEndBrief(
      aiBudgetErr,
      ORG_ID,
      USER_ID,
      makeSource(),
      'vi',
    );
    expect(budgetRes.aiState).toBe('budget_exhausted');
    expect(budgetRes.source).toBe('deterministic');

    const aiBoom = projectRetainerMonthEndBriefAi(
      {
        projectRetainerMonthEndBrief: async () => {
          throw new Error('upstream timeout');
        },
      },
      new DraftBudget(),
    );
    const failRes = await prepareProjectRetainerMonthEndBrief(
      aiBoom,
      ORG_ID,
      USER_ID,
      makeSource(),
      'vi',
    );
    expect(failRes.aiState).toBe('failed');
    expect(failRes.source).toBe('deterministic');

    const aiNoMeter = projectRetainerMonthEndBriefAi(
      {
        projectRetainerMonthEndBrief: async () => {
          throw new AiMeterMissingError('projects.retainer_month_end_brief');
        },
      },
      new DraftBudget(),
    );
    await expect(
      prepareProjectRetainerMonthEndBrief(aiNoMeter, ORG_ID, USER_ID, makeSource(), 'vi'),
    ).rejects.toThrow(AiMeterMissingError);
  });

  it('forwards rolloverTargetByProject to result and invalidates factsHash when rollover targets change (#10975)', async () => {
    const PROJ_B = '33333333-3333-4333-8333-333333333333';
    const srcA = makeSource({
      rolloverTargetByProject: {
        [PROJ_ID]: 'next_month',
        [PROJ_B]: 'current_month',
      },
    });
    const srcAReordered = makeSource({
      rolloverTargetByProject: {
        [PROJ_B]: 'current_month',
        [PROJ_ID]: 'next_month',
      },
    });
    const srcChanged = makeSource({
      rolloverTargetByProject: {
        [PROJ_ID]: 'next_month',
        [PROJ_B]: 'next_month',
      },
    });

    expect(computeRetainerBriefFactsHash({ ...srcA, language: 'vi' })).toBe(
      computeRetainerBriefFactsHash({ ...srcAReordered, language: 'vi' }),
    );
    expect(computeRetainerBriefFactsHash({ ...srcA, language: 'vi' })).not.toBe(
      computeRetainerBriefFactsHash({ ...srcChanged, language: 'vi' }),
    );

    const res = await prepareProjectRetainerMonthEndBrief(
      projectRetainerMonthEndBriefAi(null, new DraftBudget()),
      ORG_ID,
      USER_ID,
      srcA,
      'vi',
    );
    const parsed = zProjectRetainerMonthEndBriefResult.parse(res);
    expect(parsed.rolloverTargetByProject).toEqual({
      [PROJ_ID]: 'next_month',
      [PROJ_B]: 'current_month',
    });
  });
});
