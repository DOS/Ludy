// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { createOrg } from '@ludy/kernel/test/fixtures';
import { runtime } from '@ludy/kernel-runtime';

describe('finance.books_health.summary', () => {
  it('returns healthy summary for new org', async () => {
    const { orgId, defaultUserId } = await createOrg();
    
    const result = await runtime.query('finance.books_health.summary', {
      month: '2026-10',
    }, { orgId, userId: defaultUserId });

    expect(result.score).toBe(100);
    expect(result.band).toBe('healthy');
    expect(result.priorityHint.topKey).toBeNull();
    expect(result.month).toBe('2026-10');
  });
});
