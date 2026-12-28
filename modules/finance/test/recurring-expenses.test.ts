// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pure recurring fixed-expense domain helpers (Wave 65b; Refs #7892).
import { describe, expect, it } from 'vitest';
import { zFinanceRecurringExpenseTemplateSetInput, zRecurringExpenseTemplateView } from '@ludy/kernel-contract';
import {
  RECURRING_EXPENSE_BLOCKING_PROPOSAL_STATUSES,
  RECURRING_EXPENSE_COMPLETED_PROPOSAL_STATUSES,
  RECURRING_EXPENSE_CSV_UTF8_BOM,
  RECURRING_EXPENSE_PENDING_PROPOSAL_STATUSES,
  buildRecurringExpenseVarianceCsv,
  buildRecurringVoucherDescription,
  clampDayToMonth,
  daysInMonth,
  escapeRecurringCsvCell,
  evaluateRecurringExpenseVariance,
  mapProposalStatusToGenerationStatus,
  neutralizeRecurringCsvFormula,
  type RecurringExpenseVarianceTemplateInput,
} from '../src/domain/recurring-expenses.ts';

describe('recurring fixed-expense domain helpers', () => {
  it('computes calendar days in month including leap years', () => {
    expect(daysInMonth('2026-02')).toBe(28);
    expect(daysInMonth('2028-02')).toBe(29);
    expect(daysInMonth('2026-04')).toBe(30);
    expect(daysInMonth('2026-03')).toBe(31);
  });

  it('clamps day_of_month to the month end without drifting across months', () => {
    expect(clampDayToMonth('2026-01', 31)).toBe('2026-01-31');
    expect(clampDayToMonth('2026-02', 31)).toBe('2026-02-28');
    expect(clampDayToMonth('2028-02', 31)).toBe('2028-02-29');
    expect(clampDayToMonth('2026-03', 31)).toBe('2026-03-31');
    expect(clampDayToMonth('2026-04', 31)).toBe('2026-04-30');
    expect(clampDayToMonth('2026-05', 5)).toBe('2026-05-05');
  });

  it('maps proposal statuses to monthly generation statuses deterministically', () => {
    expect(mapProposalStatusToGenerationStatus(null)).toBe('not_generated');
    expect(mapProposalStatusToGenerationStatus(undefined)).toBe('not_generated');
    expect(mapProposalStatusToGenerationStatus('pending')).toBe('pending_approval');
    expect(mapProposalStatusToGenerationStatus('approved')).toBe('approved');
    expect(mapProposalStatusToGenerationStatus('executed')).toBe('approved');
    expect(mapProposalStatusToGenerationStatus('rejected')).toBe('rejected');
    expect(mapProposalStatusToGenerationStatus('failed')).toBe('rejected');
    expect(mapProposalStatusToGenerationStatus('expired')).toBe('rejected');
  });

  it('defines blocking, pending, and completed proposal status sets consistently', () => {
    const blocking = new Set<string>(RECURRING_EXPENSE_BLOCKING_PROPOSAL_STATUSES);
    expect(blocking.has('pending')).toBe(true);
    expect(blocking.has('approved')).toBe(true);
    expect(blocking.has('executed')).toBe(true);
    expect(blocking.has('rejected')).toBe(false);
    expect(blocking.has('failed')).toBe(false);
    expect(blocking.has('expired')).toBe(false);

    const pending = new Set<string>(RECURRING_EXPENSE_PENDING_PROPOSAL_STATUSES);
    expect(pending.has('pending')).toBe(true);
    expect(pending.has('approved')).toBe(true);
    expect(pending.has('executed')).toBe(false);
    expect(pending.has('rejected')).toBe(false);

    const completed = new Set<string>(RECURRING_EXPENSE_COMPLETED_PROPOSAL_STATUSES);
    expect(completed.has('executed')).toBe(true);
    expect(completed.has('pending')).toBe(false);
    expect(completed.has('approved')).toBe(false);
    expect(completed.has('rejected')).toBe(false);
    expect(completed.has('failed')).toBe(false);
    expect(completed.has('expired')).toBe(false);
  });

  it('builds a concise voucher description capped at 300 characters', () => {
    expect(buildRecurringVoucherDescription('  Thuê văn phòng Q1  ', '2026-10')).toBe('Thuê văn phòng Q1 (2026-10)');
    const longLabel = 'A'.repeat(350);
    const desc = buildRecurringVoucherDescription(longLabel, '2026-10');
    expect(desc.length).toBeLessThanOrEqual(300);
    expect(desc.endsWith(' (2026-10)')).toBe(true);
  });
});

const makeTemplate = (
  overrides: Partial<RecurringExpenseVarianceTemplateInput> & { id: string; label: string; amount: string },
): RecurringExpenseVarianceTemplateInput => ({
  category: 'office_other',
  voucherType: 'bank_debit',
  partyId: null,
  partyName: null,
  expenseAccount: '6422',
  cashAccount: '1121',
  dayOfMonth: 10,
  active: true,
  generationStatus: 'not_generated',
  proposalId: null,
  voucherDate: '2026-10-10',
  ...overrides,
});

describe('recurring operating expense variance detection & CSV export (Wave 28-5, #13051)', () => {
  it('flags missing bills, >20% price spikes (strict boundary via decimal.js), and on-track bills', () => {
    const rent = makeTemplate({
      id: '0195d000-0000-7000-8000-000000000001',
      label: 'Office rent',
      category: 'rent',
      amount: '15000000',
      partyId: '0195d000-0000-7000-8000-000000000101',
      partyName: 'Landlord Co',
      expenseAccount: '6422',
      dayOfMonth: 5,
    });
    const saas = makeTemplate({
      id: '0195d000-0000-7000-8000-000000000002',
      label: 'Cloud SaaS',
      category: 'saas_software',
      amount: '1000000',
      partyId: '0195d000-0000-7000-8000-000000000102',
      partyName: 'Cloud Inc',
      expenseAccount: '6427',
      dayOfMonth: 12,
    });
    const boundaryOk = makeTemplate({
      id: '0195d000-0000-7000-8000-000000000003',
      label: 'Accounting retainer (exact +20.0%)',
      category: 'office_other',
      amount: '5000000',
      partyId: '0195d000-0000-7000-8000-000000000103',
      partyName: 'Bookkeeping Partner',
      expenseAccount: '6427',
      dayOfMonth: 15,
    });
    const utilities = makeTemplate({
      id: '0195d000-0000-7000-8000-000000000004',
      label: 'Electricity & internet',
      category: 'utilities',
      amount: '2500000',
      partyId: null,
      expenseAccount: '6422',
      dayOfMonth: 20,
    });
    const paused = makeTemplate({
      id: '0195d000-0000-7000-8000-000000000005',
      label: 'Paused subscription',
      category: 'saas_software',
      amount: '900000',
      active: false,
      expenseAccount: '6428',
      dayOfMonth: 1,
    });

    const summary = evaluateRecurringExpenseVariance({
      month: '2026-10',
      templates: [rent, saas, boundaryOk, utilities, paused],
      postedLines: [
        // Rent paid on 6422 with landlord party -> on_track (and must NOT satisfy un-scoped utilities on 6422)
        { accountCode: '6422', partyId: rent.partyId, netAmount: '15000000' },
        // Cloud SaaS spiked +20.01% -> strictly >20% -> price_spike
        { accountCode: '6427', partyId: saas.partyId, netAmount: '1200100' },
        // Accounting retainer exact +20.0% -> NOT >20% -> on_track
        { accountCode: '6427', partyId: boundaryOk.partyId, netAmount: '6000000' },
      ],
    });

    expect(summary.activeCount).toBe(4);
    expect(summary.missingBillCount).toBe(1);
    expect(summary.priceSpikeCount).toBe(1);
    expect(summary.onTrackCount).toBe(2);
    expect(summary.actionableAccrualCount).toBe(1);
    expect(summary.totalExpectedAmount).toBe('23500000');
    expect(summary.totalPostedAmount).toBe('22200100');
    expect(summary.totalMissingAmount).toBe('2500000');
    expect(summary.totalSpikeExcessAmount).toBe('200100');

    // Ordered: missing_bill -> price_spike -> on_track -> inactive
    expect(summary.items.map((i) => i.status)).toEqual([
      'missing_bill',
      'price_spike',
      'on_track',
      'on_track',
      'inactive',
    ]);
    const missingItem = summary.items[0]!;
    expect(missingItem.templateId).toBe(utilities.id);
    expect(missingItem.postedAmount).toBe('0');
    expect(missingItem.varianceAmount).toBe('-2500000');
    expect(missingItem.variancePercent).toBe('-100.0');
    expect(missingItem.accrualNeeded).toBe(true);

    const spikeItem = summary.items[1]!;
    expect(spikeItem.templateId).toBe(saas.id);
    expect(spikeItem.varianceAmount).toBe('200100');
    expect(spikeItem.variancePercent).toBe('20.0');
    expect(spikeItem.accrualNeeded).toBe(false);
  });

  it('handles zero baseline safely without division by zero', () => {
    const zeroWithSpend = makeTemplate({
      id: '0195d000-0000-7000-8000-000000000010',
      label: 'Zero baseline with spend',
      amount: '0',
      expenseAccount: '6428',
    });
    const zeroNoSpend = makeTemplate({
      id: '0195d000-0000-7000-8000-000000000011',
      label: 'Zero baseline no spend',
      amount: '0',
      expenseAccount: '6429',
    });

    const summary = evaluateRecurringExpenseVariance({
      month: '2026-10',
      templates: [zeroWithSpend, zeroNoSpend],
      postedLines: [{ accountCode: '6428', partyId: null, netAmount: '500000' }],
    });

    const missing = summary.items.find((i) => i.templateId === zeroNoSpend.id);
    const spike = summary.items.find((i) => i.templateId === zeroWithSpend.id);
    expect(missing?.status).toBe('missing_bill');
    expect(missing?.variancePercent).toBeNull();
    expect(spike?.status).toBe('price_spike');
    expect(spike?.variancePercent).toBeNull();
    expect(spike?.varianceAmount).toBe('500000');
  });

  it('allocates shared (expenseAccount, partyId) posted totals once without double-counting or false price spikes', () => {
    const a = makeTemplate({
      id: '0195d000-0000-7000-8000-000000000030',
      label: 'Internet A',
      amount: '100',
      partyId: null,
      expenseAccount: '6422',
    });
    const b = makeTemplate({
      id: '0195d000-0000-7000-8000-000000000031',
      label: 'Water B',
      amount: '100',
      partyId: null,
      expenseAccount: '6422',
    });

    const summary = evaluateRecurringExpenseVariance({
      month: '2026-10',
      templates: [a, b],
      postedLines: [{ accountCode: '6422', partyId: null, netAmount: '200' }],
    });

    expect(summary.totalExpectedAmount).toBe('200');
    expect(summary.totalPostedAmount).toBe('200');
    expect(summary.priceSpikeCount).toBe(0);
    expect(summary.missingBillCount).toBe(0);
    expect(summary.onTrackCount).toBe(2);
    expect(summary.items.every((i) => i.postedAmount === '100' && i.status === 'on_track')).toBe(true);
  });

  it('preserves net credit/refund posted amounts instead of clamping to zero or flagging as missing bill', () => {
    const refunded = makeTemplate({
      id: '0195d000-0000-7000-8000-000000000040',
      label: 'Refunded SaaS',
      amount: '1000000',
      expenseAccount: '6427',
    });

    const summary = evaluateRecurringExpenseVariance({
      month: '2026-10',
      templates: [refunded],
      postedLines: [{ accountCode: '6427', partyId: null, netAmount: '-500000' }],
    });

    expect(summary.missingBillCount).toBe(0);
    expect(summary.onTrackCount).toBe(1);
    expect(summary.actionableAccrualCount).toBe(0);
    expect(summary.totalPostedAmount).toBe('-500000');
    expect(summary.items[0]?.postedAmount).toBe('-500000');
    expect(summary.items[0]?.status).toBe('on_track');
    expect(summary.items[0]?.accrualNeeded).toBe(false);
  });

  it('neutralizes spreadsheet formula injection and produces UTF-8 BOM RFC 4180 CRLF CSV', () => {
    expect(neutralizeRecurringCsvFormula('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(neutralizeRecurringCsvFormula('  +cmd|calc')).toBe("'  +cmd|calc");
    expect(neutralizeRecurringCsvFormula('\u200B@HYPERLINK("x")')).toBe("'\u200B@HYPERLINK(\"x\")");
    expect(neutralizeRecurringCsvFormula('-2500000')).toBe('-2500000');
    expect(neutralizeRecurringCsvFormula('-100.0')).toBe('-100.0');
    expect(escapeRecurringCsvCell('Rent, "Floor 2"')).toBe('"Rent, ""Floor 2"""');

    const summary = evaluateRecurringExpenseVariance({
      month: '2026-10',
      templates: [
        makeTemplate({
          id: '0195d000-0000-7000-8000-000000000020',
          label: '=1+1 Office, "HQ"',
          partyName: '+BadVendor',
          amount: '15000000',
        }),
      ],
      postedLines: [],
    });

    const csv = buildRecurringExpenseVarianceCsv({ summary, bookCurrency: 'VND' });
    expect(csv.startsWith(RECURRING_EXPENSE_CSV_UTF8_BOM)).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines[0]).toContain('Month,Recurring expense,Category');
    expect(lines[1]).toContain('"\'=1+1 Office, ""HQ"""');
    expect(lines[1]).toContain("'+BadVendor");
    expect(lines[1]).toContain(',-15000000,-100.0,missing_bill,not_generated,');
  });
});

describe('recurring expense template costObject contract (Wave 30-1, #13356)', () => {
  const baseInput = {
    label: 'Office rent',
    category: 'rent' as const,
    voucherType: 'bank_debit' as const,
    amount: '15000000',
    expenseAccount: '6422',
    cashAccount: '1121',
    dayOfMonth: 5,
  };

  it('accepts and normalizes optional costObject, allows null clear, and rejects invalid/reserved tags', () => {
    const tagged = zFinanceRecurringExpenseTemplateSetInput.parse({
      ...baseInput,
      costObject: { kind: 'project', code: '  prj-alpha ' },
    });
    expect(tagged.costObject).toEqual({ kind: 'project', code: 'PRJ-ALPHA' });

    const cleared = zFinanceRecurringExpenseTemplateSetInput.parse({
      ...baseInput,
      costObject: null,
    });
    expect(cleared.costObject).toBeNull();

    const untagged = zFinanceRecurringExpenseTemplateSetInput.parse(baseInput);
    expect('costObject' in untagged).toBe(false);

    expect(
      zFinanceRecurringExpenseTemplateSetInput.safeParse({
        ...baseInput,
        costObject: { kind: 'department', code: 'UNASSIGNED' },
      }).success,
    ).toBe(false);
    expect(
      zFinanceRecurringExpenseTemplateSetInput.safeParse({
        ...baseInput,
        costObject: { kind: 'contract', code: 'OTHER_ASSIGNED' },
      }).success,
    ).toBe(false);
    expect(
      zFinanceRecurringExpenseTemplateSetInput.safeParse({
        ...baseInput,
        costObject: { kind: 'region', code: 'NORTH' },
      }).success,
    ).toBe(false);
    expect(
      zFinanceRecurringExpenseTemplateSetInput.safeParse({
        ...baseInput,
        costObject: { kind: 'project', code: 'BAD\nCODE' },
      }).success,
    ).toBe(false);
    expect(
      zFinanceRecurringExpenseTemplateSetInput.safeParse({
        ...baseInput,
        costObject: { kind: 'project', code: 'PRJ-1', id: '0195d000-0000-7000-8000-000000000001' },
      }).success,
    ).toBe(false);
  });

  it('validates costObject on template view output', () => {
    const view = zRecurringExpenseTemplateView.parse({
      id: '0195d000-0000-7000-8000-000000000001',
      legalEntityId: '0195d000-0000-7000-8000-000000000002',
      label: 'SaaS retainer',
      category: 'saas_software',
      voucherType: 'bank_debit',
      amount: '2000000',
      partyId: null,
      partyName: null,
      expenseAccount: '6422',
      cashAccount: '1121',
      dayOfMonth: 10,
      active: true,
      costObject: { kind: 'contract', code: 'ctr-01' },
      generationStatus: 'not_generated',
      proposalId: null,
      voucherDate: '2026-10-10',
    });
    expect(view.costObject).toEqual({ kind: 'contract', code: 'CTR-01' });
  });
});
