// SPDX-License-Identifier: AGPL-3.0-only
// The agent package does not import the contract package, so the project status (#9051) keeps its caps and the tokens one run is expected to use in both: this holds the two copies equal. What the meter is asked to
// admit is what the card shows as the estimate.
import { describe, expect, it } from 'vitest';
import { PROJECT_STATUS_LIMITS } from '@ludy/agent/member-vy';
import { PROJECT_STATUS_ESTIMATE, PROJECT_STATUS_FACTS_MAX, PROJECT_STATUS_POINTS_MAX, PROJECT_STATUS_POINT_CHARS_MAX } from '@ludy/kernel-contract';

describe('project status: the agent copy and the contract copy agree (#9051)', () => {
  it('has the same caps, and the meter is asked for the tokens the card shows', () => {
    expect(PROJECT_STATUS_LIMITS.facts).toBe(PROJECT_STATUS_FACTS_MAX);
    expect(PROJECT_STATUS_LIMITS.points).toBe(PROJECT_STATUS_POINTS_MAX);
    expect(PROJECT_STATUS_LIMITS.pointChars).toBe(PROJECT_STATUS_POINT_CHARS_MAX);
    expect(PROJECT_STATUS_LIMITS.expected).toEqual({ inputTokens: PROJECT_STATUS_ESTIMATE.inputTokens, outputTokens: PROJECT_STATUS_ESTIMATE.outputTokens });
  });
});
