// SPDX-License-Identifier: AGPL-3.0-only
// The agent package does not import the contract package, so the check of published minutes (#9049) keeps its categories and its cap there too: this holds the two copies equal.
import { describe, expect, it } from 'vitest';
import { SHARE_CHECK_MODEL_CATEGORIES, SHARE_CHECK_MODEL_FLAGS_MAX } from '@ludy/agent/member-vy';
import { SHARE_CHECK_CATEGORIES, SHARE_CHECK_FLAGS_MAX } from '@ludy/kernel-contract';

describe('share check: the agent copy and the contract copy agree (#9049)', () => {
  it('has the same categories, in the same order, and the same cap', () => {
    expect([...SHARE_CHECK_MODEL_CATEGORIES]).toEqual([...SHARE_CHECK_CATEGORIES]);
    expect(SHARE_CHECK_MODEL_FLAGS_MAX).toBe(SHARE_CHECK_FLAGS_MAX);
  });
});
