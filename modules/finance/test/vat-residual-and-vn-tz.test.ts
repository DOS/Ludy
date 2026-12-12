// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Audit #8165 Section C (#8295):
// 1. Cross-helper VAT residual tie-breaking agreement between MISA export (`allocateVat`) and 01/GTGT (`documentVatByRate`).
// 2. Vietnam timezone (UTC+7 / Asia/Ho_Chi_Minh) midnight, month-end, leap-day, and year-end boundaries.
import { describe, expect, it } from 'vitest';
import { vietnamDate, vietnamMonth, vietnamToday } from '@ludy/kernel-contract';
import { sum } from '@ludy/l10n-vn';
import { portalDate } from '../src/domain/portal-api.ts';
import { documentVatByRate } from '../src/domain/vat-return.ts';
import { allocateVat, misaVatRate } from '../src/misa.ts';

describe('VAT residual tie-breaking consistency (#8295)', () => {
  const pct = (rate: string) => misaVatRate(rate).percent;

  it('agrees to the dong between MISA allocateVat and 01/GTGT documentVatByRate on mixed-rate ties regardless of line order', () => {
    const cases = [
      {
        label: '5% before 10%, positive residual +1',
        vatTotal: '3',
        lines: [
          { amount: '10', vatRate: '5%' },
          { amount: '10', vatRate: '10%' },
        ],
      },
      {
        label: '10% before 5%, positive residual +1',
        vatTotal: '3',
        lines: [
          { amount: '10', vatRate: '10%' },
          { amount: '10', vatRate: '5%' },
        ],
      },
      {
        label: '8% before 10%, negative residual -1',
        vatTotal: '17',
        lines: [
          { amount: '100', vatRate: '8%' },
          { amount: '100', vatRate: '10%' },
        ],
      },
      {
        label: 'negative adjusting invoice, 5% before 10%',
        vatTotal: '-3',
        lines: [
          { amount: '-10', vatRate: '5%' },
          { amount: '-10', vatRate: '10%' },
        ],
      },
      {
        label: 'two lines at 5% plus one line at 10%, total 2 VND',
        vatTotal: '2',
        lines: [
          { amount: '10', vatRate: '5%' },
          { amount: '10', vatRate: '5%' },
          { amount: '10', vatRate: '10%' },
        ],
      },
    ];

    for (const tc of cases) {
      const misaPerLine = allocateVat(
        tc.lines.map((l) => ({ amount: l.amount, percent: pct(l.vatRate) })),
        tc.vatTotal,
      );
      const misaByRate = new Map<string, string>();
      tc.lines.forEach((l, i) => {
        const key = l.vatRate.replace('%', '');
        misaByRate.set(key, sum([misaByRate.get(key) ?? '0', misaPerLine[i] ?? '0']).toFixed());
      });

      const vatReturn = documentVatByRate({ vatAmount: tc.vatTotal, lines: tc.lines });
      const returnByRate = new Map(vatReturn.rates.map((r) => [r.rate, r.vat]));

      expect(misaByRate, tc.label).toEqual(returnByRate);
      expect(sum(misaPerLine).toFixed(), tc.label).toBe(tc.vatTotal);
    }
  });
});

describe('Vietnam timezone (UTC+7) midnight boundaries (#8295)', () => {
  it('rolls over calendar date and month at 17:00:00.000Z (00:00:00+07:00), never at UTC midnight', () => {
    const boundaries = [
      // Month rollover: 2026-03-31 23:59:59.999+07:00 vs 2026-04-01 00:00:00.000+07:00
      { iso: '2026-03-31T16:59:59.999Z', day: '2026-03-31', month: '2026-03' },
      { iso: '2026-03-31T17:00:00.000Z', day: '2026-04-01', month: '2026-04' },
      // Non-leap February rollover
      { iso: '2026-02-28T16:59:59.999Z', day: '2026-02-28', month: '2026-02' },
      { iso: '2026-02-28T17:00:00.000Z', day: '2026-03-01', month: '2026-03' },
      // Leap February rollover
      { iso: '2028-02-28T17:00:00.000Z', day: '2028-02-29', month: '2028-02' },
      { iso: '2028-02-29T17:00:00.000Z', day: '2028-03-01', month: '2028-03' },
      // Year rollover (and 2027-01-01 8% VAT boundary)
      { iso: '2026-12-31T16:59:59.999Z', day: '2026-12-31', month: '2026-12' },
      { iso: '2026-12-31T17:00:00.000Z', day: '2027-01-01', month: '2027-01' },
      // Early morning Vietnam (00:30+07:00 = 17:30Z previous UTC day)
      { iso: '2026-07-15T17:30:00.000Z', day: '2026-07-16', month: '2026-07' },
      // Just before 07:00 Vietnam (06:59:59+07:00 = 23:59:59Z previous UTC day)
      { iso: '2026-07-15T23:59:59.999Z', day: '2026-07-16', month: '2026-07' },
    ];

    for (const b of boundaries) {
      const instant = new Date(b.iso);
      expect(vietnamToday(instant), b.iso).toBe(b.day);
      expect(vietnamDate(b.iso), b.iso).toBe(b.day);
      expect(vietnamDate(instant), b.iso).toBe(b.day);
      expect(vietnamMonth(instant), b.iso).toBe(b.month);
      expect(portalDate(b.iso), `portalDate ISO ${b.iso}`).toBe(b.day);
      expect(portalDate(instant.getTime()), `portalDate epoch ${b.iso}`).toBe(b.day);
    }
  });
});
