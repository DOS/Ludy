// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { STAGED_STATEMENTS_LIMIT, zFilesStagedInput, zStagedStatementCursor, zStagedStatementsPage } from '../src/index.ts';

const ID = '0190b1c2-0000-7000-8000-000000000001';

describe('files.staged cursor pagination contract (#2187)', () => {
  it('accepts omitted fields, valid limits up to STAGED_STATEMENTS_LIMIT, valid microsecond cursors, and countOnly', () => {
    expect(STAGED_STATEMENTS_LIMIT).toBe(100);
    expect(zFilesStagedInput.safeParse({}).success).toBe(true);
    expect(zFilesStagedInput.safeParse({ limit: 1 }).success).toBe(true);
    expect(zFilesStagedInput.safeParse({ limit: 100 }).success).toBe(true);
    expect(zFilesStagedInput.safeParse({ countOnly: true }).success).toBe(true);
    expect(zFilesStagedInput.safeParse({ countOnly: false }).success).toBe(true);
    expect(zFilesStagedInput.safeParse({ countOnly: false, limit: 10 }).success).toBe(true);
    expect(
      zFilesStagedInput.safeParse({
        cursor: { createdAt: '2026-11-29T05:00:00.123456Z', id: ID },
      }).success,
    ).toBe(true);
    expect(
      zFilesStagedInput.safeParse({
        cursor: { createdAt: '2026-11-29T12:00:00+07:00', id: ID },
        limit: 25,
      }).success,
    ).toBe(true);
  });

  it('rejects out-of-range limits, invalid cursor timestamps/ids, ambiguous countOnly combinations, and extra keys', () => {
    expect(zFilesStagedInput.safeParse({ limit: 0 }).success).toBe(false);
    expect(zFilesStagedInput.safeParse({ limit: -1 }).success).toBe(false);
    expect(zFilesStagedInput.safeParse({ limit: 101 }).success).toBe(false);
    expect(zFilesStagedInput.safeParse({ extra: true }).success).toBe(false);
    expect(zFilesStagedInput.safeParse({ countOnly: 'true' }).success).toBe(false);
    expect(zFilesStagedInput.safeParse({ countOnly: true, limit: 1 }).success).toBe(false);
    expect(
      zFilesStagedInput.safeParse({
        countOnly: true,
        cursor: { createdAt: '2026-11-29T05:00:00.123456Z', id: ID },
      }).success,
    ).toBe(false);
    expect(
      zFilesStagedInput.safeParse({
        countOnly: true,
        cursor: { createdAt: '2026-11-29T05:00:00.123456Z', id: ID },
        limit: 10,
      }).success,
    ).toBe(false);
    expect(zStagedStatementCursor.safeParse({ createdAt: 'not-a-date', id: ID }).success).toBe(false);
    expect(zStagedStatementCursor.safeParse({ createdAt: '0000-01-01T00:00:00Z', id: ID }).success).toBe(false);
    expect(zStagedStatementCursor.safeParse({ createdAt: '2026-11-29T03:00:00+16:00', id: ID }).success).toBe(false);
    expect(zStagedStatementCursor.safeParse({ createdAt: '2026-11-29T03:00:00-16:00', id: ID }).success).toBe(false);
    expect(zStagedStatementCursor.safeParse({ createdAt: `2026-11-29T03:00:00.${'0'.repeat(100)}Z`, id: ID }).success).toBe(false);
    expect(zStagedStatementCursor.safeParse({ createdAt: '2026-11-29T03:00:00Z', id: 'not-a-uuid' }).success).toBe(false);
    expect(zStagedStatementCursor.safeParse({ createdAt: '2026-11-29T03:00:00Z', id: ID, extra: 1 }).success).toBe(false);
  });

  it('validates staged statements page envelope', () => {
    expect(
      zStagedStatementsPage.safeParse({
        items: [],
        nextCursor: null,
        totalCount: 0,
      }).success,
    ).toBe(true);
    expect(
      zStagedStatementsPage.safeParse({
        items: [],
        nextCursor: { createdAt: '2026-11-29T05:00:00.123456Z', id: ID },
        totalCount: 105,
      }).success,
    ).toBe(true);
    expect(
      zStagedStatementsPage.safeParse({
        items: [],
        nextCursor: null,
        totalCount: -1,
      }).success,
    ).toBe(false);
  });
});
