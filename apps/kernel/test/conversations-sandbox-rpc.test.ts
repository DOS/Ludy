// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for per-org sandboxStamps pruning (#2331 item 3).
import { describe, expect, it } from 'vitest';
import { takeSandboxStamp } from '../src/rpc.ts';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

describe('sandboxStamps per-org pruning (#2331 item 3)', () => {
  it('prunes expired org buckets from sandboxStamps so inactive orgs do not leak memory', () => {
    const stamps = new Map<string, number[]>();
    expect(takeSandboxStamp(stamps, ORG_A, 1_000, 2)).toBe(true);
    expect(takeSandboxStamp(stamps, ORG_B, 2_000, 2)).toBe(true);
    expect(stamps.size).toBe(2);
    // Max org cap reached while both are active.
    expect(takeSandboxStamp(stamps, 'org-c', 3_000, 2)).toBe(false);
    // Once ORG_A and ORG_B expire (>60s), they are pruned on the next call.
    expect(takeSandboxStamp(stamps, 'org-c', 62_001, 2)).toBe(true);
    expect([...stamps.keys()]).toEqual(['org-c']);
    // After org-c expires, a new call prunes org-c too.
    expect(takeSandboxStamp(stamps, ORG_A, 122_002, 2)).toBe(true);
    expect([...stamps.keys()]).toEqual([ORG_A]);
  });
});
