// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 33D Slice 1 (#10397) timesheet matrix, decimal.js VND/FX math, and HR CTV payout helpers.
import { DomainError } from '@ludy/kernel-runtime';
import { describe, expect, it } from 'vitest';
import {
  assertMondayDate,
  buildContractorPayoutDescription,
  buildTimesheetInvoiceLineDescription,
  buildTimesheetWeekDays,
  computeContractorPayoutGrossVnd,
  computeEntryLaborCost,
  computeTimesheetInvoiceLineVnd,
  projectTimesheetBridgeCommands,
  projectTimesheetBridgeQueries,
  resolveContractorHourlyRate,
} from '../src/index.ts';

describe('Wave 33D Slice 1 timesheet bridge pure helpers (#10397)', () => {
  it('validates Monday weekStartOn strictly and generates exact Mon-Sun calendar days', () => {
    expect(() => assertMondayDate('2026-06-01')).not.toThrow(); // Monday
    expect(buildTimesheetWeekDays('2026-06-01')).toEqual([
      '2026-06-01',
      '2026-06-02',
      '2026-06-03',
      '2026-06-04',
      '2026-06-05',
      '2026-06-06',
      '2026-06-07',
    ]);
    // Cross-month & leap-year week boundary (Mon 2028-02-28 -> Sun 2028-03-05)
    expect(buildTimesheetWeekDays('2028-02-28')).toEqual([
      '2028-02-28',
      '2028-02-29',
      '2028-03-01',
      '2028-03-02',
      '2028-03-03',
      '2028-03-04',
      '2028-03-05',
    ]);

    for (const nonMonday of ['2026-06-02', '2026-06-03', '2026-06-07']) {
      try {
        assertMondayDate(nonMonday);
        expect.unreachable('should reject non-Monday date');
      } catch (err) {
        expect(err).toBeInstanceOf(DomainError);
        expect((err as DomainError).code).toBe('TIMESHEET_INVALID_WEEK_START');
        expect((err as DomainError).status).toBe(422);
      }
    }
  });

  it('computes exact decimal.js invoice line totals for VND and FX with ROUND_HALF_UP and strict FX guards', () => {
    // 90m @ 500,000 + 45m @ 500,000 = 2.25h * 500,000 = 1,125,000 VND
    const vnd = computeTimesheetInvoiceLineVnd(
      [
        { durationMinutes: 90, hourlyRate: '500000.00' },
        { durationMinutes: 45, hourlyRate: '500000.00' },
      ],
      'VND',
      null,
    );
    expect(vnd).toEqual({
      nativeAmount: '1125000.00',
      vndAmount: '1125000',
      appliedExchangeRate: null,
    });

    // 20m @ 100.00 VND/h = 33.3333... -> 33 VND; 40m @ 100.00 = 66.6666... -> 67 VND (ROUND_HALF_UP)
    expect(
      computeTimesheetInvoiceLineVnd([{ durationMinutes: 40, hourlyRate: '100.00' }], 'VND', undefined),
    ).toEqual({
      nativeAmount: '66.67',
      vndAmount: '67',
      appliedExchangeRate: null,
    });

    // Reject exchangeRate on VND projects
    expect(() =>
      computeTimesheetInvoiceLineVnd([{ durationMinutes: 60, hourlyRate: '500000' }], 'VND', '25000'),
    ).toThrow(expect.objectContaining({ code: 'TIME_ENTRY_UNEXPECTED_RATE', status: 422 }));

    // Require exchangeRate on USD projects
    expect(() =>
      computeTimesheetInvoiceLineVnd([{ durationMinutes: 60, hourlyRate: '80.00' }], 'USD', null),
    ).toThrow(expect.objectContaining({ code: 'TIME_ENTRY_RATE_REQUIRED', status: 422 }));

    // USD FX conversion: 150m (2.5h) @ 80 USD = 200.00 USD * 25450.5 = 5,090,100 VND
    const usd = computeTimesheetInvoiceLineVnd(
      [{ durationMinutes: 150, hourlyRate: '80.00' }],
      'USD',
      '25450.5',
    );
    expect(usd).toEqual({
      nativeAmount: '200.00',
      vndAmount: '5090100',
      appliedExchangeRate: '25450.5',
    });

    // Reject e-invoice unit price exceeding 12 integer digits
    expect(() =>
      computeTimesheetInvoiceLineVnd([{ durationMinutes: 60, hourlyRate: '9999999999999' }], 'VND', null),
    ).toThrow(expect.objectContaining({ code: 'TIME_ENTRY_INVALID_VND_AMOUNT', status: 422 }));
  });

  it('resolves HR contractor hourly rate precedence cleanly across cost_rate, hourly_rate, and override', () => {
    expect(
      resolveContractorHourlyRate({
        rateSource: 'cost_rate',
        entryCostRate: '220000',
        projectDefaultCostRate: '180000',
        entryHourlyRate: '500000',
        overrideHourlyRate: null,
      }),
    ).toBe('220000.0000');

    expect(
      resolveContractorHourlyRate({
        rateSource: 'cost_rate',
        entryCostRate: null,
        projectDefaultCostRate: '180000.5',
        entryHourlyRate: '500000',
        overrideHourlyRate: undefined,
      }),
    ).toBe('180000.5000');

    expect(
      resolveContractorHourlyRate({
        rateSource: 'hourly_rate',
        entryCostRate: '220000',
        projectDefaultCostRate: '180000',
        entryHourlyRate: '450000',
        overrideHourlyRate: null,
      }),
    ).toBe('450000.0000');

    expect(
      resolveContractorHourlyRate({
        rateSource: 'override',
        entryCostRate: null,
        projectDefaultCostRate: null,
        entryHourlyRate: null,
        overrideHourlyRate: '300000.25',
      }),
    ).toBe('300000.2500');

    // Missing rate fails cleanly with 422 TIME_ENTRY_MISSING_RATE
    expect(() =>
      resolveContractorHourlyRate({
        rateSource: 'cost_rate',
        entryCostRate: null,
        projectDefaultCostRate: null,
        entryHourlyRate: '500000',
        overrideHourlyRate: null,
      }),
    ).toThrow(expect.objectContaining({ code: 'TIME_ENTRY_MISSING_RATE', status: 422 }));

    // Unexpected override rate when rateSource != 'override'
    expect(() =>
      resolveContractorHourlyRate({
        rateSource: 'cost_rate',
        entryCostRate: '200000',
        projectDefaultCostRate: null,
        entryHourlyRate: null,
        overrideHourlyRate: '300000',
      }),
    ).toThrow(expect.objectContaining({ code: 'TIME_ENTRY_INVALID_RATE', status: 422 }));
  });

  it('computes exact CTV gross VND and labor cost without floating-point drift', () => {
    // 10h @ 250,000 VND = 2,500,000 VND
    const payoutVnd = computeContractorPayoutGrossVnd(
      [
        { durationMinutes: 360, hourlyRate: '250000.0000' },
        { durationMinutes: 240, hourlyRate: '250000.0000' },
      ],
      'VND',
      null,
    );
    expect(payoutVnd).toEqual({
      nativeAmount: '2500000.00',
      grossVnd: '2500000',
      appliedExchangeRate: null,
    });

    // USD FX CTV payout: 180m (3h) @ 40 USD * 25,000 = 3,000,000 VND
    const payoutUsd = computeContractorPayoutGrossVnd(
      [{ durationMinutes: 180, hourlyRate: '40.0000' }],
      'USD',
      '25000',
    );
    expect(payoutUsd).toEqual({
      nativeAmount: '120.00',
      grossVnd: '3000000',
      appliedExchangeRate: '25000',
    });

    expect(computeEntryLaborCost(90, '200000.0000')).toBe('300000.0000');
    expect(computeEntryLaborCost(null, '200000.0000')).toBeNull();
    expect(computeEntryLaborCost(90, null)).toBeNull();
  });

  it('formats invoice and payout descriptions with FX disclosure and safe length bounds', () => {
    const invDesc = buildTimesheetInvoiceLineDescription({
      projectName: 'Website Redesign',
      taskTitle: 'Frontend UI',
      entryCount: 3,
      totalHours: '6.50',
      currency: 'USD',
      nativeAmount: '520.00',
      appliedExchangeRate: '25400',
    });
    expect(invDesc).toContain('Website Redesign / Frontend UI');
    expect(invDesc).toContain('[FX 520 USD x 25400]');
    expect(invDesc.length).toBeLessThanOrEqual(500);

    const payoutDesc = buildContractorPayoutDescription({
      projectName: 'Mobile App '.repeat(40),
      entryCount: 5,
      totalHours: '12.00',
      currency: 'USD',
      nativeAmount: '480.00',
      appliedExchangeRate: '25500',
    });
    expect(payoutDesc).toContain('[FX 480 USD x 25500]');
    expect(payoutDesc.length).toBeLessThanOrEqual(300);
  });

  it('registers all Wave 33D S1 timesheet bridge commands and queries with expected writes and access', () => {
    const commandNames = projectTimesheetBridgeCommands.map((c) => c.name);
    expect(commandNames).toEqual([
      'projects.time.batch_submit',
      'projects.time.batch_approve',
      'projects.time.create_finance_invoice_draft',
      'projects.time.unmark_finance_draft',
      'projects.time.handoff_hr_contractor_payout',
      'projects.time.unmark_hr_payout',
    ]);
    expect(projectTimesheetBridgeQueries.map((q) => q.name)).toEqual(['projects.time.weekly_grid']);

    const unmarkHr = projectTimesheetBridgeCommands.find((c) => c.name === 'projects.time.unmark_hr_payout');
    expect(unmarkHr?.risk).toBe('R1');
    expect(unmarkHr?.writes?.length).toBeGreaterThan(0);
    expect(unmarkHr?.target).toBeDefined();
  });
});
