// SPDX-License-Identifier: AGPL-3.0-only
// The 01/CNKD Excel layout has PIT lines (#6784): a sheet whose provisional PIT is held (the income method) is never written as a file, whatever else it holds.
import { describe, expect, it } from 'vitest';
import type { HouseholdCnkd } from '@ludy/kernel-contract';
import { buildCnkdWorkbook } from '../src/household-export.ts';

describe('buildCnkdWorkbook', () => {
  it('refuses a worksheet whose provisional PIT is held', async () => {
    await expect(buildCnkdWorkbook({ pitHeld: true } as HouseholdCnkd)).rejects.toThrow('provisional PIT held');
  });
});
