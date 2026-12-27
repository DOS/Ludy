// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for deterministic AR collection intelligence (#12688):
// - pure decimal.js exposure and weighted average days overdue across VND and non-VND decimal currencies
// - chronic late payer flag (>= 2 invoices >= 30d OR oldest >= 60d), priority tiers, cadence steps, queue ranking
// - Global-pack-aware reminder channel & VietQR gating and behavior-aware tone helpers in payment-reminder.ts
import { describe, expect, it } from 'vitest';
import {
  COLLECTION_CADENCE_STEPS,
  COLLECTION_PRIORITY_TIERS,
  classifyCollectionPriorityTier,
  recommendCollectionCadenceStep,
  scoreCollectionPriorityQueue,
  scoreCustomerCollection,
  summarizeCollectionQueue,
  type CollectionReceivableInvoice,
} from '../src/domain/ar-collection-intelligence.ts';
import {
  availableReminderChannels,
  behaviorAwareReminderTone,
  isVietnamReminderPack,
  normalizeReminderChannel,
  noticeLevel,
  reminderLang,
  supportsVietQrReminder,
  templateWords,
} from '../src/domain/payment-reminder.ts';
import { buildReceivableReview } from '../src/domain/receivable-review.ts';

describe('ar-collection-intelligence domain engine (#12688)', () => {
  it('computes exact decimal.js overdue exposure and weighted average days overdue with zero float drift', () => {
    // Classic IEEE-754 float trap: 0.10 + 0.20 = 0.30000000000000004 in JS numbers.
    const usdScore = scoreCustomerCollection(
      {
        partyId: 'party-usd',
        partyName: 'Northwind LLC',
        invoices: [
          { amountDue: '0.10', daysOverdue: 10, dueDate: '2026-12-21' },
          { amountDue: '0.20', daysOverdue: 40, dueDate: '2026-11-21' },
        ],
      },
      { localizationPack: 'us_gaap', bookCurrency: 'USD' },
    );

    expect(usdScore.totalOverdueExposure).toBe('0.3');
    // (0.10 * 10 + 0.20 * 40) / 0.30 = 9 / 0.3 = 30 exact.
    expect(usdScore.weightedAvgDaysOverdue).toBe('30');
    expect(usdScore.overdueInvoiceCount).toBe(2);
    expect(usdScore.oldestDaysOverdue).toBe(40);
    expect(usdScore.earliestDueDate).toBe('2026-11-21');
    expect(usdScore.chronicLatePayer).toBe(false);
    expect(usdScore.priorityTier).toBe('high');
    expect(usdScore.cadenceStep).toBe('final_3');
    expect(usdScore.availableChannels).toEqual(['email']);
    expect(usdScore.recommendedChannel).toBe('email');
    expect(usdScore.supportsVietQr).toBe(false);

    // Large VND amounts without precision loss.
    const vndScore = scoreCustomerCollection(
      {
        partyId: 'party-vnd',
        partyName: 'Cong ty TNHH An Phat',
        invoices: [
          { amountDue: '1500000000', daysOverdue: 15, dueDate: '2026-12-16' },
          { amountDue: '500000000', daysOverdue: 35, dueDate: '2026-11-26' },
        ],
      },
      { localizationPack: 'vn', bookCurrency: 'VND' },
    );

    expect(vndScore.totalOverdueExposure).toBe('2000000000');
    // (1.5e9 * 15 + 0.5e9 * 35) / 2e9 = (22.5 + 17.5) / 2 = 20 exact.
    expect(vndScore.weightedAvgDaysOverdue).toBe('20');
    expect(vndScore.availableChannels).toEqual(['email', 'zalo_oa']);
    expect(vndScore.supportsVietQr).toBe(true);
  });

  it('evaluates chronic late payer flag strictly (>= 2 invoices >= 30d OR oldest >= 60d)', () => {
    // 2 invoices at exactly 30d -> chronic = true.
    const twoAt30 = scoreCustomerCollection({
      partyId: 'p-1',
      partyName: 'Two Thirty Co',
      invoices: [
        { amountDue: '100.00', daysOverdue: 30 },
        { amountDue: '100.00', daysOverdue: 30 },
      ],
    });
    expect(twoAt30.invoicesOver30DaysCount).toBe(2);
    expect(twoAt30.chronicLatePayer).toBe(true);
    expect(twoAt30.priorityTier).toBe('high');
    expect(twoAt30.cadenceStep).toBe('final_3');

    // 1 invoice at 30d + 1 invoice at 29d -> chronic = false.
    const oneAt30OneAt29 = scoreCustomerCollection({
      partyId: 'p-2',
      partyName: 'Borderline Co',
      invoices: [
        { amountDue: '100.00', daysOverdue: 30 },
        { amountDue: '100.00', daysOverdue: 29 },
      ],
    });
    expect(oneAt30OneAt29.invoicesOver30DaysCount).toBe(1);
    expect(oneAt30OneAt29.chronicLatePayer).toBe(false);

    // 1 invoice at 59d -> chronic = false.
    const singleAt59 = scoreCustomerCollection({
      partyId: 'p-3',
      partyName: 'Fifty Nine Co',
      invoices: [{ amountDue: '500.00', daysOverdue: 59 }],
    });
    expect(singleAt59.chronicLatePayer).toBe(false);
    expect(singleAt59.priorityTier).toBe('high');

    // 1 invoice at 60d -> chronic = true, weightedAvg = 60 >= 45 -> critical + escalate_call.
    const singleAt60 = scoreCustomerCollection({
      partyId: 'p-4',
      partyName: 'Sixty Day Co',
      invoices: [{ amountDue: '500.00', daysOverdue: 60 }],
    });
    expect(singleAt60.chronicLatePayer).toBe(true);
    expect(singleAt60.priorityTier).toBe('critical');
    expect(singleAt60.cadenceStep).toBe('escalate_call');

    // 1 invoice at 60d (small) + 1 invoice at 5d (large) -> chronic = true, weightedAvg < 45 -> high + final_3.
    const mixedChronic = scoreCustomerCollection({
      partyId: 'p-5',
      partyName: 'Mixed Chronic Co',
      invoices: [
        { amountDue: '100.00', daysOverdue: 60 },
        { amountDue: '900.00', daysOverdue: 5 },
      ],
    });
    expect(mixedChronic.chronicLatePayer).toBe(true);
    expect(mixedChronic.weightedAvgDaysOverdue).toBe('10.5');
    expect(mixedChronic.priorityTier).toBe('high');
    expect(mixedChronic.cadenceStep).toBe('final_3');
  });

  it('covers all 4 priority tiers and all 5 follow-up cadence steps deterministically', () => {
    expect(COLLECTION_PRIORITY_TIERS).toEqual(['critical', 'high', 'standard', 'watch']);
    expect(COLLECTION_CADENCE_STEPS).toEqual(['pre_due_3d', 'gentle_1', 'firm_2', 'final_3', 'escalate_call']);

    const preDue = scoreCustomerCollection({
      partyId: 'p-pre',
      partyName: 'Pre Due Ltd',
      invoices: [{ amountDue: '400.00', daysOverdue: -2 }],
    });
    expect(preDue.priorityTier).toBe('watch');
    expect(preDue.cadenceStep).toBe('pre_due_3d');
    expect(preDue.preDueInvoiceCount).toBe(1);
    expect(preDue.totalOverdueExposure).toBe('0');
    expect(preDue.totalOpenExposure).toBe('400');

    const gentle = scoreCustomerCollection({
      partyId: 'p-gentle',
      partyName: 'Gentle Ltd',
      invoices: [{ amountDue: '250.50', daysOverdue: 7 }],
    });
    expect(gentle.priorityTier).toBe('standard');
    expect(gentle.cadenceStep).toBe('gentle_1');

    const firm = scoreCustomerCollection({
      partyId: 'p-firm',
      partyName: 'Firm Ltd',
      invoices: [{ amountDue: '250.50', daysOverdue: 20 }],
    });
    expect(firm.priorityTier).toBe('standard');
    expect(firm.cadenceStep).toBe('firm_2');

    const finalStep = scoreCustomerCollection({
      partyId: 'p-final',
      partyName: 'Final Ltd',
      invoices: [{ amountDue: '250.50', daysOverdue: 35 }],
    });
    expect(finalStep.priorityTier).toBe('high');
    expect(finalStep.cadenceStep).toBe('final_3');

    const escalate = scoreCustomerCollection({
      partyId: 'p-esc',
      partyName: 'Escalate Ltd',
      invoices: [{ amountDue: '250.50', daysOverdue: 95 }],
    });
    expect(escalate.priorityTier).toBe('critical');
    expect(escalate.cadenceStep).toBe('escalate_call');

    // Direct helper checks.
    expect(
      classifyCollectionPriorityTier({
        overdueInvoiceCount: 0,
        oldestDaysOverdue: 0,
        chronicLatePayer: false,
        weightedAvgDaysOverdue: { greaterThanOrEqualTo: () => false } as never,
      }),
    ).toBe('watch');
    expect(
      recommendCollectionCadenceStep({
        priorityTier: 'watch',
        overdueInvoiceCount: 0,
        dueTodayInvoiceCount: 1,
        oldestDaysOverdue: 0,
        chronicLatePayer: false,
      }),
    ).toBe('gentle_1');
  });

  it('ranks critical and high exposure first regardless of input order and summarizes queue via decimal.js', () => {
    const invoices: CollectionReceivableInvoice[] = [
      { partyId: 'p-watch', partyName: 'Watch Co', amountDue: '9000.00', daysOverdue: -1 },
      { partyId: 'p-std-sm', partyName: 'Standard Small', amountDue: '100.10', daysOverdue: 5 },
      { partyId: 'p-std-lg', partyName: 'Standard Large', amountDue: '500.20', daysOverdue: 16 },
      { partyId: 'p-high', partyName: 'High Co', amountDue: '800.30', daysOverdue: 40 },
      { partyId: 'p-crit-a', partyName: 'Critical Small', amountDue: '300.00', daysOverdue: 120 },
      { partyId: 'p-crit-b', partyName: 'Critical Large', amountDue: '1500.40', daysOverdue: 95 },
      // Dirty/non-positive rows ignored safely.
      { partyId: 'p-zero', partyName: 'Zero Co', amountDue: '0', daysOverdue: 100 },
      { partyId: 'p-neg', partyName: 'Credit Co', amountDue: '-50.00', daysOverdue: 100 },
      { partyId: 'p-bad', partyName: 'Bad Co', amountDue: 'not-a-number', daysOverdue: 100 },
    ];

    const forward = scoreCollectionPriorityQueue(invoices, { localizationPack: 'uk_gaap', bookCurrency: 'GBP' });
    const reversed = scoreCollectionPriorityQueue([...invoices].reverse(), {
      localizationPack: 'uk_gaap',
      bookCurrency: 'GBP',
    });

    expect(forward.map((r) => [r.partyId, r.priorityTier, r.totalOverdueExposure])).toEqual([
      ['p-crit-b', 'critical', '1500.4'],
      ['p-crit-a', 'critical', '300'],
      ['p-high', 'high', '800.3'],
      ['p-std-lg', 'standard', '500.2'],
      ['p-std-sm', 'standard', '100.1'],
      ['p-watch', 'watch', '0'],
    ]);
    expect(reversed).toEqual(forward);

    const summary = summarizeCollectionQueue(forward);
    expect(summary.customerCount).toBe(6);
    expect(summary.criticalCount).toBe(2);
    expect(summary.highCount).toBe(1);
    expect(summary.standardCount).toBe(2);
    expect(summary.watchCount).toBe(1);
    expect(summary.chronicLatePayerCount).toBe(2);
    // 1500.4 + 300 + 800.3 + 500.2 + 100.1 = 3201 exact.
    expect(summary.totalOverdueExposure).toBe('3201');
  });

  it('classifies tier on unrounded weighted avg days and avoids double-rounding in portfolio summary', () => {
    // 44.95 days exact: (45 * 99 + 40 * 1) = 4495 / 100 = 44.95 (< 45 unrounded -> stays high, NOT critical, even though display rounds to 45).
    const justBelow45 = scoreCustomerCollection({
      partyId: 'p-4495',
      partyName: 'Just Below 45 Co',
      invoices: [
        { amountDue: '99', daysOverdue: 45 },
        { amountDue: '1', daysOverdue: 40 },
      ],
    });
    expect(justBelow45.chronicLatePayer).toBe(true);
    expect(justBelow45.weightedDaysNumerator).toBe('4495');
    expect(justBelow45.weightedAvgDaysOverdue).toBe('45');
    expect(justBelow45.priorityTier).toBe('high');
    expect(justBelow45.cadenceStep).toBe('final_3');
    // behaviorAwareReminderTone agrees with scoreCustomerCollection on the unrounded 44.95d boundary.
    expect(behaviorAwareReminderTone(justBelow45)).toEqual({
      tone: 'final',
      noticeLevel: 3,
      escalateToHuman: true,
    });

    // Collection pause (agreed payment plan) demotes a 90+ day overdue customer out of urgent escalation and can exclude it from the queue.
    const pausedQueue = scoreCollectionPriorityQueue(
      [
        { partyId: 'p-paused', partyName: 'Paused Plan Co', amountDue: '5000.00', daysOverdue: 120, pausedUntil: '2027-01-15' },
        { partyId: 'p-active', partyName: 'Active Overdue Co', amountDue: '400.00', daysOverdue: 20 },
      ],
      { asOf: '2026-12-31', localizationPack: 'us_gaap', bookCurrency: 'USD' },
    );
    expect(pausedQueue.map((r) => [r.partyId, r.priorityTier, r.cadenceStep, r.collectionPaused])).toEqual([
      ['p-active', 'standard', 'firm_2', false],
      ['p-paused', 'watch', 'pre_due_3d', true],
    ]);
    // behaviorAwareReminderTone agrees with scoreCustomerCollection on paused 120d overdue customer.
    const pausedScore = pausedQueue.find((r) => r.partyId === 'p-paused')!;
    expect(behaviorAwareReminderTone(pausedScore)).toEqual({
      tone: 'heads_up',
      noticeLevel: null,
      escalateToHuman: false,
    });
    // buildReceivableReview carries pausedUntil when set and omits it when absent.
    const builtReview = buildReceivableReview(
      [
        {
          documentId: '00000000-0000-0000-0000-000000000001',
          partyId: 'p-paused',
          partyName: 'Paused Plan Co',
          series: 'INV',
          number: '1',
          date: '2026-08-01',
          dueDate: '2026-09-01',
          amountDue: '5000.00',
          daysOverdue: 121,
          pausedUntil: '2027-01-15',
        },
        {
          documentId: '00000000-0000-0000-0000-000000000002',
          partyId: 'p-active',
          partyName: 'Active Overdue Co',
          series: 'INV',
          number: '2',
          date: '2026-11-01',
          dueDate: '2026-12-01',
          amountDue: '400.00',
          daysOverdue: 30,
          pausedUntil: null,
        },
      ],
      '2026-12-31',
    );
    expect(builtReview.invoices.find((i) => i.partyId === 'p-paused')?.pausedUntil).toBe('2027-01-15');
    const activeRow = builtReview.invoices.find((i) => i.partyId === 'p-active');
    expect(activeRow && 'pausedUntil' in activeRow).toBe(false);
    const pausedExcluded = scoreCollectionPriorityQueue(
      [
        { partyId: 'p-paused', partyName: 'Paused Plan Co', amountDue: '5000.00', daysOverdue: 120, pausedUntil: '2027-01-15' },
        { partyId: 'p-active', partyName: 'Active Overdue Co', amountDue: '400.00', daysOverdue: 20 },
      ],
      { asOf: '2026-12-31', excludePaused: true, localizationPack: 'us_gaap', bookCurrency: 'USD' },
    );
    expect(pausedExcluded.map((r) => r.partyId)).toEqual(['p-active']);

    // Portfolio zero double-rounding: equal exposure 100 each at 10.25d and 10.20d -> exact avg 10.225 -> '10.2' (not '10.3' from rounding 10.25->10.3 first).
    const custA = scoreCustomerCollection({
      partyId: 'p-a',
      partyName: 'Alpha Co',
      invoices: [
        { amountDue: '75', daysOverdue: 10 },
        { amountDue: '25', daysOverdue: 11 },
      ],
    });
    const custB = scoreCustomerCollection({
      partyId: 'p-b',
      partyName: 'Beta Co',
      invoices: [
        { amountDue: '80', daysOverdue: 10 },
        { amountDue: '20', daysOverdue: 11 },
      ],
    });
    expect(custA.weightedAvgDaysOverdue).toBe('10.3');
    expect(custB.weightedAvgDaysOverdue).toBe('10.2');
    const summary = summarizeCollectionQueue([custA, custB]);
    expect(summary.portfolioWeightedAvgDaysOverdue).toBe('10.2');
  });
});

describe('payment-reminder Global-pack channel gating and behavior-aware tone (#12688)', () => {
  it('excludes VN-only Zalo OA and VietQR on Global packs while preserving VN TT133/TT99 + VND + Zalo OA parity', () => {
    expect(isVietnamReminderPack(undefined)).toBe(true);
    expect(isVietnamReminderPack(null)).toBe(true);
    expect(isVietnamReminderPack('vn')).toBe(true);
    expect(isVietnamReminderPack({ localizationPack: 'vn' })).toBe(true);
    expect(availableReminderChannels('vn')).toEqual(['email', 'zalo_oa']);
    expect(availableReminderChannels(undefined)).toEqual(['email', 'zalo_oa']);
    expect(supportsVietQrReminder('vn', 'VND')).toBe(true);
    expect(supportsVietQrReminder('vn', 'USD')).toBe(false);
    expect(normalizeReminderChannel('zalo_oa', 'vn')).toBe('zalo_oa');

    for (const pack of ['global', 'us_gaap', 'uk_gaap', 'ifrs_sme', { localizationPack: 'global' }] as const) {
      expect(isVietnamReminderPack(pack)).toBe(false);
      expect(availableReminderChannels(pack)).toEqual(['email']);
      expect(supportsVietQrReminder(pack, 'VND')).toBe(false);
      expect(supportsVietQrReminder(pack, 'USD')).toBe(false);
      expect(normalizeReminderChannel('zalo_oa', pack)).toBe('email');
      expect(normalizeReminderChannel('email', pack)).toBe('email');
    }

    // Existing VN helpers remain unchanged (zero regression).
    expect(noticeLevel([{ daysOverdue: 1 }])).toBe(1);
    expect(noticeLevel([{ daysOverdue: 15 }])).toBe(2);
    expect(noticeLevel([{ daysOverdue: 30 }])).toBe(3);
    expect(reminderLang([{ currency: 'VND' }], 'vn')).toBe('vi');
    expect(reminderLang([{ currency: 'USD' }], 'global')).toBe('en');
    const vnWords = templateWords({ level: 1, lang: 'vi', customer: 'Minh Anh', org: 'Cong ty A' });
    expect(vnWords.subject).toContain('Nhắc thanh toán');
  });

  it('computes deterministic behavior-aware reminder tone guidance', () => {
    expect(behaviorAwareReminderTone({ daysOverdue: -2, stage: 'pre_due_3d' })).toEqual({
      tone: 'heads_up',
      noticeLevel: null,
      escalateToHuman: false,
    });
    expect(behaviorAwareReminderTone({ daysOverdue: 0, stage: 'due' })).toEqual({
      tone: 'gentle',
      noticeLevel: 1,
      escalateToHuman: false,
    });
    expect(behaviorAwareReminderTone({ daysOverdue: 5 })).toEqual({
      tone: 'gentle',
      noticeLevel: 1,
      escalateToHuman: false,
    });
    expect(behaviorAwareReminderTone({ daysOverdue: 18 })).toEqual({
      tone: 'firm',
      noticeLevel: 2,
      escalateToHuman: false,
    });
    expect(behaviorAwareReminderTone({ daysOverdue: 35 })).toEqual({
      tone: 'final',
      noticeLevel: 3,
      escalateToHuman: false,
    });
    expect(behaviorAwareReminderTone({ oldestDaysOverdue: 35, invoicesOver30DaysCount: 2 })).toEqual({
      tone: 'final',
      noticeLevel: 3,
      escalateToHuman: true,
    });
    expect(
      behaviorAwareReminderTone({
        oldestDaysOverdue: 60,
        weightedAvgDaysOverdue: '52.5',
        chronicLatePayer: true,
      }),
    ).toEqual({
      tone: 'escalate',
      noticeLevel: 3,
      escalateToHuman: true,
    });
    expect(behaviorAwareReminderTone({ oldestDaysOverdue: 95 })).toEqual({
      tone: 'escalate',
      noticeLevel: 3,
      escalateToHuman: true,
    });
  });
});
