// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pure deterministic Uy Autopilot rules (#13209, Wave K4):
// 100% decimal.js, zero AI, zero network, strict netDelta <= 0 for all autonomous decisions.
import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';
import {
  autopilotPolicyHash,
  evaluateAutopilotAccount,
  platformMinDailyBudget,
  type AutopilotLaunchMetric,
  type AutopilotPolicyConfig,
} from '../src/autopilot-rules.ts';
import { computeLivePreservedLoserSavings, isLoserStillDelivering } from '../src/autopilot-safety.ts';
import type { ChangeRecord, ManagedObject } from '../src/manage-state.ts';

const ACC_ID = '00000000-0000-4000-8000-000000000101';
const POL_ID = '00000000-0000-4000-8000-000000000201';

const basePolicy = (over: Partial<AutopilotPolicyConfig> = {}): AutopilotPolicyConfig => ({
  id: POL_ID,
  adAccountId: ACC_ID,
  currency: 'VND',
  resultKind: 'purchase',
  weeklyCap: '5000000',
  monthlyCap: '15000000',
  targetCpa: '100000',
  targetRoas: null,
  maxZeroResultSpend: '300000',
  autoPauseEnabled: true,
  autoRebalanceEnabled: true,
  maxShiftPct: '20',
  expiresAt: null,
  ...over,
});

const baseLaunch = (over: Partial<AutopilotLaunchMetric> = {}): AutopilotLaunchMetric => ({
  launchId: '00000000-0000-4000-8000-000000000301',
  campaignObjectId: 'camp_1',
  adSetObjectId: 'adset_1',
  campaignName: 'Campaign Alpha',
  dailyBudget: '200000',
  spend: '200000',
  results: '2',
  revenue: null,
  impressions: 2000,
  clicks: 40,
  reach: 1500,
  campaignStatus: 'active',
  hasOpenPauseChange: false,
  hasOpenBudgetChange: false,
  ...over,
});

describe('Uy Autopilot pure deterministic rules (#13209, Wave K4)', () => {
  it('computes a canonical SHA-256 policy hash stable across decimal formatting and UUID case', () => {
    const h1 = autopilotPolicyHash({
      adAccountId: ACC_ID.toUpperCase(),
      currency: 'VND',
      resultKind: 'purchase',
      weeklyCap: '5000000',
      monthlyCap: '15000000',
      targetCpa: '100000',
      targetRoas: null,
      maxZeroResultSpend: '300000',
      autoPauseEnabled: true,
      autoRebalanceEnabled: false,
      maxShiftPct: '20',
      expiresAt: null,
    });
    const h2 = autopilotPolicyHash({
      adAccountId: ACC_ID.toLowerCase(),
      currency: 'VND',
      resultKind: 'purchase',
      weeklyCap: '5000000.00',
      monthlyCap: '15000000.00',
      targetCpa: '100000.00',
      targetRoas: null,
      maxZeroResultSpend: '300000.00',
      autoPauseEnabled: true,
      autoRebalanceEnabled: false,
      maxShiftPct: '20.00',
      expiresAt: null,
    });
    const h3 = autopilotPolicyHash({
      adAccountId: ACC_ID,
      currency: 'VND',
      resultKind: 'purchase',
      weeklyCap: '5000001',
      monthlyCap: '15000000',
      targetCpa: '100000',
      targetRoas: null,
      maxZeroResultSpend: '300000',
      autoPauseEnabled: true,
      autoRebalanceEnabled: false,
      maxShiftPct: '20',
      expiresAt: null,
    });
    const h4 = autopilotPolicyHash({
      adAccountId: ACC_ID,
      currency: 'VND',
      resultKind: 'lead',
      weeklyCap: '5000000',
      monthlyCap: '15000000',
      targetCpa: '100000',
      targetRoas: null,
      maxZeroResultSpend: '300000',
      autoPauseEnabled: true,
      autoRebalanceEnabled: false,
      maxShiftPct: '20',
      expiresAt: null,
    });
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1).not.toBe(h4);
  });

  it('resolves conservative platform minimum daily budgets by currency', () => {
    expect(platformMinDailyBudget('VND')).toBe('25000');
    expect(platformMinDailyBudget('vnd')).toBe('25000');
    expect(platformMinDailyBudget('USD')).toBe('1');
    expect(platformMinDailyBudget('JPY')).toBe('150');
  });

  it('auto-pauses zero-conversion bleeders at or above maxZeroResultSpend', () => {
    const decisions = evaluateAutopilotAccount({
      policy: basePolicy(),
      windowDay: '2027-06-15',
      weeklySpend: '1000000',
      monthlySpend: '3000000',
      launches: [
        baseLaunch({ spend: '300000', results: '0', dailyBudget: '200000' }),
        baseLaunch({
          launchId: '00000000-0000-4000-8000-000000000302',
          campaignObjectId: 'camp_2',
          adSetObjectId: 'adset_2',
          spend: '299999',
          results: '0',
          dailyBudget: '200000',
        }),
      ],
    });
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      actionKind: 'auto_pause',
      reasonCode: 'zero_result_bleeder',
      launchId: '00000000-0000-4000-8000-000000000301',
      spendDelta: '-200000.00',
      targetObjectIds: ['camp_1'],
    });
  });

  it('auto-pauses severe CPA/ROAS breaches and lowers budget on moderate breaches', () => {
    const cpaDecisions = evaluateAutopilotAccount({
      policy: basePolicy({ targetCpa: '100000', autoRebalanceEnabled: false }),
      windowDay: '2027-06-15',
      weeklySpend: '1000000',
      monthlySpend: '3000000',
      launches: [
        // CPA = 160,000 (>= 1.5x target 100,000) -> auto_pause
        baseLaunch({ launchId: '00000000-0000-4000-8000-000000000301', spend: '320000', results: '2', dailyBudget: '200000' }),
        // CPA = 130,000 (>= 1.25x and < 1.5x) -> auto_budget_lower by 20% = 40,000
        baseLaunch({
          launchId: '00000000-0000-4000-8000-000000000302',
          campaignObjectId: 'camp_2',
          adSetObjectId: 'adset_2',
          spend: '260000',
          results: '2',
          dailyBudget: '200000',
        }),
      ],
    });
    expect(cpaDecisions).toHaveLength(2);
    expect(cpaDecisions[0]).toMatchObject({ actionKind: 'auto_pause', reasonCode: 'cpa_stop_loss', spendDelta: '-200000.00' });
    expect(cpaDecisions[1]).toMatchObject({
      actionKind: 'auto_budget_lower',
      reasonCode: 'cpa_stop_loss',
      fromBudget: '200000',
      toBudget: '160000',
      spendDelta: '-40000.00',
    });

    const roasDecisions = evaluateAutopilotAccount({
      policy: basePolicy({ targetCpa: null, targetRoas: '2.0000', autoRebalanceEnabled: false }),
      windowDay: '2027-06-15',
      weeklySpend: '1000000',
      monthlySpend: '3000000',
      launches: [
        // ROAS = 0.8 (<= 0.5 * 2.0) -> auto_pause
        baseLaunch({ launchId: '00000000-0000-4000-8000-000000000301', spend: '200000', results: '2', revenue: '160000' }),
        // ROAS = 1.4 (<= 0.75 * 2.0) -> auto_budget_lower
        baseLaunch({
          launchId: '00000000-0000-4000-8000-000000000302',
          campaignObjectId: 'camp_2',
          adSetObjectId: 'adset_2',
          spend: '200000',
          results: '2',
          revenue: '280000',
        }),
      ],
    });
    expect(roasDecisions[0]).toMatchObject({ actionKind: 'auto_pause', reasonCode: 'roas_stop_loss' });
    expect(roasDecisions[1]).toMatchObject({ actionKind: 'auto_budget_lower', reasonCode: 'roas_stop_loss', fromBudget: '200000', toBudget: '160000' });
  });

  it('pairs loser-to-winner rebalance capped by maxShiftPct and platform floor with strict netDelta <= 0', () => {
    const decisions = evaluateAutopilotAccount({
      policy: basePolicy({ targetCpa: '100000', maxShiftPct: '25' }),
      windowDay: '2027-06-15',
      weeklySpend: '1000000',
      monthlySpend: '3000000',
      launches: [
        // Loser: CPA = 140,000 (> target 100k, < 1.5x pause threshold), dailyBudget 100,000 -> 25% = 25,000 (floor 25,000 allows up to 75,000)
        baseLaunch({
          launchId: '00000000-0000-4000-8000-000000000301',
          campaignObjectId: 'camp_loser',
          adSetObjectId: 'adset_loser',
          dailyBudget: '100000',
          spend: '280000',
          results: '2',
        }),
        // Winner: CPA = 60,000 (<= target 100k)
        baseLaunch({
          launchId: '00000000-0000-4000-8000-000000000302',
          campaignObjectId: 'camp_winner',
          adSetObjectId: 'adset_winner',
          dailyBudget: '150000',
          spend: '240000',
          results: '4',
        }),
      ],
    });
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      actionKind: 'auto_rebalance',
      reasonCode: 'loser_to_winner_rebalance',
      loserLaunchId: '00000000-0000-4000-8000-000000000301',
      winnerLaunchId: '00000000-0000-4000-8000-000000000302',
      loserFromBudget: '100000',
      loserToBudget: '75000',
      winnerFromBudget: '150000',
      winnerToBudget: '175000',
      shiftAmount: '25000',
      spendDelta: '0.00',
    });
    expect(new Decimal(decisions[0]!.spendDelta).lte(0)).toBe(true);
  });

  it('respects platform minimum daily budget floor and decimal precision in USD', () => {
    const decisions = evaluateAutopilotAccount({
      policy: basePolicy({
        currency: 'USD',
        weeklyCap: '500.00',
        monthlyCap: '1500.00',
        targetCpa: '10.00',
        maxZeroResultSpend: '30.00',
        maxShiftPct: '50',
      }),
      windowDay: '2027-06-15',
      weeklySpend: '100.00',
      monthlySpend: '300.00',
      platformMinDaily: '5.00',
      launches: [
        // Loser budget 6.10, floor 5.00 -> max shift above floor is 1.10 (less than 50% = 3.05)
        baseLaunch({
          launchId: '00000000-0000-4000-8000-000000000301',
          dailyBudget: '6.10',
          spend: '24.00',
          results: '2',
        }),
        baseLaunch({
          launchId: '00000000-0000-4000-8000-000000000302',
          campaignObjectId: 'camp_2',
          adSetObjectId: 'adset_2',
          dailyBudget: '10.20',
          spend: '20.00',
          results: '4',
        }),
      ],
    });
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      actionKind: 'auto_rebalance',
      loserFromBudget: '6.10',
      loserToBudget: '5.00',
      winnerFromBudget: '10.20',
      winnerToBudget: '11.30',
      shiftAmount: '1.10',
      spendDelta: '0.00',
    });
  });

  it('emits cap-constrained winner and creative-fatigue escalations with zero autonomous spend delta', () => {
    const decisions = evaluateAutopilotAccount({
      policy: basePolicy({ weeklyCap: '1000000', monthlyCap: '4000000', targetCpa: '100000' }),
      windowDay: '2027-06-15',
      weeklySpend: '900000', // 90% >= 85% cap pressure threshold
      monthlySpend: '1500000',
      launches: [
        baseLaunch({
          spend: '200000',
          results: '4', // CPA 50k <= 100k target -> strong winner
          impressions: 8000,
          reach: 2000, // frequency 4.0 >= 3.5 -> fatigue
          clicks: 30, // CTR 0.375% < 0.6% -> fatigue
        }),
      ],
    });
    expect(decisions.map((d) => d.actionKind)).toEqual(['escalate_cap_raise', 'escalate_fatigue']);
    for (const d of decisions) {
      expect(d.spendDelta).toBe('0.00');
    }

    // Sustained multi-day daily repetition (e.g. 2.0/day for 7 days) also triggers creative_fatigue
    // without summing daily reach across days.
    const sustained = evaluateAutopilotAccount({
      policy: basePolicy({ weeklyCap: '5000000', monthlyCap: '15000000', targetCpa: '100000' }),
      windowDay: '2027-06-15',
      weeklySpend: '500000',
      monthlySpend: '1000000',
      launches: [
        baseLaunch({
          spend: '200000',
          results: '4',
          impressions: 14000,
          reach: 1000,
          peakDailyFrequency: '2.00',
          highFreqDays: 7,
          clicks: 280, // healthy 2% CTR
        }),
      ],
    });
    expect(sustained.map((d) => d.actionKind)).toEqual(['escalate_fatigue']);
    expect(sustained[0]?.metricsSnapshot).toMatchObject({ frequency: '2.00', highFreqDays: 7 });
  });

  it('skips paused campaigns and respects separate pause vs budget open-change flags', () => {
    const decisions = evaluateAutopilotAccount({
      policy: basePolicy(),
      windowDay: '2027-06-15',
      weeklySpend: '500000',
      monthlySpend: '1000000',
      launches: [
        baseLaunch({ spend: '500000', results: '0', campaignStatus: 'paused' }),
        baseLaunch({
          launchId: '00000000-0000-4000-8000-000000000302',
          spend: '500000',
          results: '0',
          hasOpenPauseChange: true,
        }),
        // An open/unclear budget change blocks budget actions but NEVER blocks an emergency stop-loss pause.
        baseLaunch({
          launchId: '00000000-0000-4000-8000-000000000303',
          campaignObjectId: 'camp_3',
          adSetObjectId: 'adset_3',
          spend: '500000',
          results: '0',
          hasOpenPauseChange: false,
          hasOpenBudgetChange: true,
        }),
        // Moderate CPA breach with open budget change is skipped for budget lower/rebalance.
        baseLaunch({
          launchId: '00000000-0000-4000-8000-000000000304',
          campaignObjectId: 'camp_4',
          adSetObjectId: 'adset_4',
          spend: '260000',
          results: '2',
          hasOpenPauseChange: false,
          hasOpenBudgetChange: true,
        }),
      ],
    });
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      actionKind: 'auto_pause',
      reasonCode: 'zero_result_bleeder',
      launchId: '00000000-0000-4000-8000-000000000303',
    });
  });

  it('auto-pauses active campaigns and suppresses rebalances when weekly or monthly cap is reached', () => {
    const decisions = evaluateAutopilotAccount({
      policy: basePolicy({ weeklyCap: '1000000', monthlyCap: '4000000', autoPauseEnabled: true, autoRebalanceEnabled: true }),
      windowDay: '2027-06-15',
      weeklySpend: '1000000',
      monthlySpend: '1500000',
      launches: [
        baseLaunch({ launchId: '00000000-0000-4000-8000-000000000301', spend: '280000', results: '2' }),
        baseLaunch({
          launchId: '00000000-0000-4000-8000-000000000302',
          campaignObjectId: 'camp_2',
          adSetObjectId: 'adset_2',
          spend: '200000',
          results: '4',
        }),
      ],
    });
    expect(decisions).toHaveLength(2);
    expect(decisions.every((d) => d.actionKind === 'auto_pause' && d.reasonCode === 'budget_cap_reached')).toBe(true);
    expect(decisions.every((d) => new Decimal(d.spendDelta).lte(0))).toBe(true);
  });

  describe('computeLivePreservedLoserSavings (#13261)', () => {
    const makeChange = (over: Partial<ChangeRecord> & Pick<ChangeRecord, 'seq' | 'kind' | 'state'>): ChangeRecord => ({
      id: `00000000-0000-4000-8000-0000000000${String(over.seq).padStart(2, '0')}`,
      slot: 'ad_set',
      level: 'ad_set',
      fromBudget: null,
      toBudget: null,
      fromEndOn: null,
      toEndOn: null,
      code: null,
      createdAt: new Date('2027-06-15T00:00:00Z'),
      settledAt: new Date('2027-06-15T00:05:00Z'),
      ...over,
    });

    it('preserves full confirmed savings when loser budget is unchanged and remaining days match', () => {
      const result = computeLivePreservedLoserSavings({
        loserLedger: { dailyBudget: '200000', endOn: '2027-06-25' },
        loserChanges: [
          makeChange({ seq: 1, kind: 'budget_lower', state: 'applied', fromBudget: '200000', toBudget: '160000' }),
        ],
        loserChangeSeq: 1,
        loserFromBudget: '200000',
        loserToBudget: '160000',
        winnerEndOn: '2027-06-25',
        today: '2027-06-15',
      });
      expect(result.confirmedLowered.toFixed()).toBe('40000');
      expect(result.livePreservedDailySavings.toFixed()).toBe('40000');
      expect(result.maxAllowedWinnerRaise.toFixed()).toBe('40000');
    });

    it('returns zero preserved savings when loser budget was restored (applied, queued, or unclear)', () => {
      for (const state of ['applied', 'queued', 'unclear'] as const) {
        const result = computeLivePreservedLoserSavings({
          loserLedger: { dailyBudget: '200000', endOn: '2027-06-25' },
          loserChanges: [
            makeChange({ seq: 1, kind: 'budget_lower', state: 'applied', fromBudget: '200000', toBudget: '160000' }),
            makeChange({ seq: 2, kind: 'budget_raise', state, fromBudget: '160000', toBudget: '200000' }),
          ],
          loserChangeSeq: 1,
          loserFromBudget: '200000',
          loserToBudget: '160000',
          winnerEndOn: '2027-06-25',
          today: '2027-06-15',
        });
        expect(result.livePreservedDailySavings.toFixed(), state).toBe('0');
        expect(result.maxAllowedWinnerRaise.toFixed(), state).toBe('0');
      }
    });

    it('caps preserved savings strictly to remaining reduction on partial restoration and prevents double-counting after restore + re-lower', () => {
      const partial = computeLivePreservedLoserSavings({
        loserLedger: { dailyBudget: '200000', endOn: '2027-06-25' },
        loserChanges: [
          makeChange({ seq: 1, kind: 'budget_lower', state: 'applied', fromBudget: '200000', toBudget: '160000' }),
          makeChange({ seq: 2, kind: 'budget_raise', state: 'applied', fromBudget: '160000', toBudget: '185000' }),
        ],
        loserChangeSeq: 1,
        loserFromBudget: '200000',
        loserToBudget: '160000',
        winnerEndOn: '2027-06-25',
        today: '2027-06-15',
      });
      expect(partial.livePreservedDailySavings.toFixed()).toBe('15000');
      expect(partial.maxAllowedWinnerRaise.toFixed()).toBe('15000');

      // If loser was restored at seq 2 and lowered again by a newer action at seq 3, seq 1 cannot steal seq 3's savings.
      const doubleCount = computeLivePreservedLoserSavings({
        loserLedger: { dailyBudget: '200000', endOn: '2027-06-25' },
        loserChanges: [
          makeChange({ seq: 1, kind: 'budget_lower', state: 'applied', fromBudget: '200000', toBudget: '160000' }),
          makeChange({ seq: 2, kind: 'budget_raise', state: 'applied', fromBudget: '160000', toBudget: '200000' }),
          makeChange({ seq: 3, kind: 'budget_lower', state: 'applied', fromBudget: '200000', toBudget: '160000' }),
        ],
        loserChangeSeq: 1,
        loserFromBudget: '200000',
        loserToBudget: '160000',
        winnerEndOn: '2027-06-25',
        today: '2027-06-15',
      });
      expect(doubleCount.livePreservedDailySavings.toFixed()).toBe('0');
      expect(doubleCount.maxAllowedWinnerRaise.toFixed()).toBe('0');
    });

    it('conserves remaining-days commitment using confirmed loser end date clamped by queued shorten', () => {
      // Loser has 2 remaining days (queued shorten to 2027-06-16); winner has 8 remaining days (2027-06-22).
      // 40000 * 2 / 8 = 10000 max daily raise on winner.
      const shortened = computeLivePreservedLoserSavings({
        loserLedger: { dailyBudget: '200000', endOn: '2027-06-25' },
        loserChanges: [
          makeChange({ seq: 1, kind: 'budget_lower', state: 'applied', fromBudget: '200000', toBudget: '160000' }),
          makeChange({ seq: 2, kind: 'schedule_shorten', state: 'queued', fromEndOn: '2027-06-25', toEndOn: '2027-06-16' }),
        ],
        loserChangeSeq: 1,
        loserFromBudget: '200000',
        loserToBudget: '160000',
        winnerEndOn: '2027-06-22',
        today: '2027-06-15',
      });
      expect(shortened.loserDays).toBe(2);
      expect(shortened.winnerDays).toBe(8);
      expect(shortened.maxAllowedWinnerRaise.toFixed()).toBe('10000');

      // Unconfirmed queued schedule_extend on loser must NOT inflate loserDays.
      const unconfirmedExtend = computeLivePreservedLoserSavings({
        loserLedger: { dailyBudget: '200000', endOn: '2027-06-16' },
        loserChanges: [
          makeChange({ seq: 1, kind: 'budget_lower', state: 'applied', fromBudget: '200000', toBudget: '160000' }),
          makeChange({ seq: 2, kind: 'schedule_extend', state: 'queued', fromEndOn: '2027-06-16', toEndOn: '2027-06-30' }),
        ],
        loserChangeSeq: 1,
        loserFromBudget: '200000',
        loserToBudget: '160000',
        winnerEndOn: '2027-06-22',
        today: '2027-06-15',
      });
      expect(unconfirmedExtend.loserDays).toBe(2);
      expect(unconfirmedExtend.maxAllowedWinnerRaise.toFixed()).toBe('10000');

      // An unclear schedule_shorten may already have landed on the platform, so it MUST clamp loserDays too.
      const unclearShorten = computeLivePreservedLoserSavings({
        loserLedger: { dailyBudget: '200000', endOn: '2027-06-25' },
        loserChanges: [
          makeChange({ seq: 1, kind: 'budget_lower', state: 'applied', fromBudget: '200000', toBudget: '160000' }),
          makeChange({ seq: 2, kind: 'schedule_shorten', state: 'unclear', fromEndOn: '2027-06-25', toEndOn: '2027-06-16' }),
        ],
        loserChangeSeq: 1,
        loserFromBudget: '200000',
        loserToBudget: '160000',
        winnerEndOn: '2027-06-22',
        today: '2027-06-15',
      });
      expect(unclearShorten.loserDays).toBe(2);
      expect(unclearShorten.maxAllowedWinnerRaise.toFixed()).toBe('10000');

      // An older unclear schedule_shorten superseded by a newer applied schedule_extend does NOT clamp loserDays.
      const supersededUnclear = computeLivePreservedLoserSavings({
        loserLedger: { dailyBudget: '200000', endOn: '2027-06-25' },
        loserChanges: [
          makeChange({ seq: 1, kind: 'budget_lower', state: 'applied', fromBudget: '200000', toBudget: '160000' }),
          makeChange({ seq: 2, kind: 'schedule_shorten', state: 'unclear', fromEndOn: '2027-06-25', toEndOn: '2027-06-16' }),
          makeChange({ seq: 3, kind: 'schedule_extend', state: 'applied', fromEndOn: '2027-06-16', toEndOn: '2027-06-22' }),
        ],
        loserChangeSeq: 1,
        loserFromBudget: '200000',
        loserToBudget: '160000',
        winnerEndOn: '2027-06-22',
        today: '2027-06-15',
      });
      expect(supersededUnclear.loserDays).toBe(8);
      expect(supersededUnclear.maxAllowedWinnerRaise.toFixed()).toBe('40000');
    });

    it('treats applied, queued, or unclear pause/archive on loser as non-delivering until confirmed resume', () => {
      const objs: ManagedObject[] = [
        { slot: 'campaign', level: 'campaign', externalId: 'camp_1', name: 'Camp' },
        { slot: 'ad_set', level: 'ad_set', externalId: 'adset_1', name: 'AdSet' },
        { slot: 'ad_1', level: 'ad', externalId: 'ad_1', name: 'Ad 1' },
      ];
      expect(isLoserStillDelivering(objs, [])).toBe(true);
      for (const state of ['applied', 'queued', 'unclear'] as const) {
        expect(isLoserStillDelivering(objs, [makeChange({ seq: 1, slot: 'campaign', kind: 'pause', state })]), `pause:${state}`).toBe(false);
        expect(isLoserStillDelivering(objs, [makeChange({ seq: 1, slot: 'ad_set', kind: 'archive', state })]), `archive:${state}`).toBe(false);
      }
      // Queued/unclear resume does not restore loser commitment, but applied resume does.
      expect(
        isLoserStillDelivering(objs, [
          makeChange({ seq: 1, slot: 'campaign', kind: 'pause', state: 'applied' }),
          makeChange({ seq: 2, slot: 'campaign', kind: 'resume', state: 'queued' }),
        ]),
      ).toBe(false);
      expect(
        isLoserStillDelivering(objs, [
          makeChange({ seq: 1, slot: 'campaign', kind: 'pause', state: 'applied' }),
          makeChange({ seq: 2, slot: 'campaign', kind: 'resume', state: 'applied' }),
        ]),
      ).toBe(true);
    });
  });
});
