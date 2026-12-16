// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { Decimal } from '@ludy/l10n-vn';
import { canonical } from '../src/domain/money.ts';

describe('debt-offset limit', () => {
  it('cap enforcement and canonical formatting', () => {
    const raw131 = new Decimal('1000000');
    const raw331 = new Decimal('400000');
    const maxOffsetable = raw131.lessThan(raw331) ? raw131 : raw331;
    expect(canonical(maxOffsetable)).toBe('400000');
    
    // Simulate invalid amount over max
    const amount = new Decimal('500000');
    expect(amount.greaterThan(maxOffsetable)).toBe(true);
  });
});
