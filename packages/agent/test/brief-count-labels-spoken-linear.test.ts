// SPDX-License-Identifier: AGPL-3.0-only
// One long clause of counts (#12036): the reading of the count labels is linear in its length. It was quadratic: every count that ended at a stop word ("còn", "nhưng", "but", "trong đó") read and normalised the whole rest of the clause to
// ask whether it is "hợp đồng đã ký xong". A timing row is no invariant (the invariant suite stays deterministic), so it is an ordinary test with a per-case bound far above the linear cost and far below the quadratic one.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../src/member-vy/brief-figure-pairing.ts';

const RECEIVABLE = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 5 open invoices; 2 overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30; last paid: 2026-09-15';
const SIGN = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (in progress; signed: 1 of 2; expires: 2026-12-05)';
const BOUND_MS = 3000;
const repeated = (unit: string, size: number): string => `${Array.from({ length: Math.floor(size / (unit.length + 1)) }, () => unit).join(' ')}.`;

describe('one long clause of counts in words is read in linear time', () => {
  it('reads a clause of 200,000 and 400,000 characters with a stop word after each count once, with a bound for every case', () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ['còn hai công nợ quá hạn', RECEIVABLE, 'customer_receivable'],
      ['còn hai hóa đơn quá hạn', RECEIVABLE, 'customer_receivable'],
      ['hai hóa đơn nhưng quá hạn', RECEIVABLE, 'customer_receivable'],
      ['hai hóa đơn mở trong đó ba quá hạn', RECEIVABLE, 'customer_receivable'],
      ['hai hóa đơn but quá hạn hợp đồng đã ký xong', RECEIVABLE, 'customer_receivable'],
      ['ba người nhưng đã ký', SIGN, 'sign_contract'],
      ['cả hai người đã ký', SIGN, 'sign_contract'],
    ];
    for (const size of [200_000, 400_000]) {
      for (const [unit, fact, kind] of cases) {
        const started = performance.now();
        briefFiguresPaired(repeated(unit, size), [fact], undefined, [kind]);
        expect(performance.now() - started, `${size} ${unit}`).toBeLessThan(BOUND_MS);
      }
    }
  }, 60_000);
});
