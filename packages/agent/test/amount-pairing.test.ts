// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { amountPairingGuard } from '../src/member-vy/amount-pairing.ts';

describe('amountPairingGuard', () => {
  const swapped = amountPairingGuard('Giá thiết bị 80 triệu, phí lắp đặt 50 triệu. Giao hàng trong 10 ngày.');

  it('flags an amount on the thing whose clause holds another amount', () => {
    expect(swapped('Giá thiết bị 50 triệu, phí lắp đặt 80 triệu.')).toBe(true);
    expect(swapped('Phí lắp đặt 80 triệu.')).toBe(true);
  });

  it('keeps an amount on its own thing, in any order, and joined with "và"', () => {
    expect(swapped('Giá thiết bị 80 triệu, phí lắp đặt 50 triệu.')).toBe(false);
    expect(swapped('Phí lắp đặt 50 triệu và giá thiết bị 80 triệu.')).toBe(false);
  });

  it('stays silent when the clause names no thing of the source clearly, or ties', () => {
    expect(swapped('Khách chốt 50 triệu.')).toBe(false);
    expect(swapped('Giá 50 triệu.')).toBe(false);
    expect(amountPairingGuard('Gói A giá 50 triệu; gói B giá 80 triệu.')('Gói giá 80 triệu.')).toBe(false);
  });

  it('stays silent for a text with no figure and for a source with none', () => {
    expect(swapped('Khách đồng ý giá thiết bị.')).toBe(false);
    expect(amountPairingGuard('Họp về giá thiết bị.')('Giá thiết bị 50 triệu.')).toBe(false);
  });

  it('does not cut "1,5 tỷ" or "2.000.000" at their separators', () => {
    const guard = amountPairingGuard('Giá thiết bị 1,5 tỷ. Phí lắp đặt 2.000.000 đồng.');
    expect(guard('Giá thiết bị 1,5 tỷ, phí lắp đặt 2.000.000 đồng.')).toBe(false);
    expect(guard('Giá thiết bị 2.000.000 đồng.')).toBe(true);
  });
});
