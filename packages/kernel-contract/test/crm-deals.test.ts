// SPDX-License-Identifier: AGPL-3.0-only
// Contract boundary checks for CRM deals (#2243): cursor ISO datetimes, real calendar dates, and delete version checks.
import { describe, expect, it } from 'vitest';
import {
  contract,
  zDealCreate,
  zDealCursor,
  zDealDelete,
  zDealListQuery,
  zDealUpdate,
  zNextStepCursor,
} from '../src/index.ts';

const id = () => crypto.randomUUID();

describe('CRM deal contract validation (#2243)', () => {
  it('requires an ISO datetime for zDealCursor.createdAt', () => {
    expect(zDealCursor.safeParse({ createdAt: '2026-12-02T01:46:33.123Z', id: id() }).success).toBe(true);
    expect(zDealCursor.safeParse({ createdAt: '2026-12-02T08:46:33+07:00', id: id() }).success).toBe(true);
    expect(zDealListQuery.safeParse({ cursor: { createdAt: 'not-a-date', id: id() } }).success).toBe(false);
    expect(zDealListQuery.safeParse({ cursor: { createdAt: '2026-02-30T00:00:00Z', id: id() } }).success).toBe(false);
    expect(zDealListQuery.safeParse({ cursor: { createdAt: '2026-12-02', id: id() } }).success).toBe(false);
  });

  it('validates real calendar dates for expectedClose and next-step cursor sinceOn', () => {
    const dealId = id();
    const partyId = id();
    expect(zDealCreate.safeParse({ partyId, title: 'Gói năm', amount: '1000', expectedClose: '2028-02-29' }).success).toBe(true);
    expect(zDealCreate.safeParse({ partyId, title: 'Gói năm', amount: '1000', expectedClose: null }).success).toBe(true);
    for (const bad of ['2026-02-30', '2026-02-29', '2026-13-01', '0000-01-01', '2026-12-32']) {
      expect(zDealCreate.safeParse({ partyId, title: 'Gói năm', amount: '1000', expectedClose: bad }).success, bad).toBe(false);
      expect(zDealUpdate.safeParse({ dealId, version: 1, partyId, title: 'Gói năm', amount: '1000', expectedClose: bad, ownerUserId: null }).success, bad).toBe(false);
      expect(zNextStepCursor.safeParse({ sinceOn: bad, id: id() }).success, bad).toBe(false);
    }
    expect(zNextStepCursor.safeParse({ sinceOn: '2026-12-31', id: id() }).success).toBe(true);
  });

  it('requires a positive integer version on zDealDelete and crm.deals.delete', () => {
    const dealId = id();
    expect(zDealDelete.safeParse({ dealId, version: 1 }).success).toBe(true);
    expect(zDealDelete.safeParse({ dealId }).success).toBe(false);
    expect(zDealDelete.safeParse({ dealId, version: 0 }).success).toBe(false);
    expect(zDealDelete.safeParse({ dealId, version: 1.5 }).success).toBe(false);

    const input = contract.crm.deals.delete['~orpc'].inputSchema;
    expect(input?.['~standard'].validate({ dealId })).toHaveProperty('issues');
    expect(input?.['~standard'].validate({ dealId, version: 1 })).not.toHaveProperty('issues');
  });
});
