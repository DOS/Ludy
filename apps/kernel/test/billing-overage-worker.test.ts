// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for open-core AiMeter commercial helpers and signed overage batch reporter
// (Slice 1B, Refs #12738, docs/plan/ludy-cloud-billing-entitlements.md Section 4.2).
import { describe, expect, it } from 'vitest';
import {
  buildBillingOverageCanonical,
  buildOverageIdempotencyKey,
  computeOverageBackoffSeconds,
} from '../src/billing-overage-worker.ts';
import { sha256Hex, signBillingCanonical } from '../src/billing-http.ts';

describe('billing overage batch reporter helpers (#12738 Slice 1B)', () => {
  it('builds deterministic idempotency keys regardless of event ordering', () => {
    const orgId = '00000000-0000-4000-8000-000000000001';
    const idA = '00000000-0000-4000-8000-000000000010';
    const idB = '00000000-0000-4000-8000-000000000020';
    expect(buildOverageIdempotencyKey(orgId, [idA, idB])).toBe(buildOverageIdempotencyKey(orgId, [idB, idA]));
    expect(buildOverageIdempotencyKey(orgId, [idA, idB])).toMatch(/^ai-overage-v1:00000000-0000-4000-8000-000000000001:[0-9a-f]{32}$/);
  });

  it('builds stable HMAC-SHA256 canonical signatures for POST overage batches', () => {
    const orgId = '00000000-0000-4000-8000-000000000001';
    const body = JSON.stringify({ schemaVersion: 1, orgId, events: [] });
    const canonical = buildBillingOverageCanonical('/v1/usage/ai-overage', orgId, '1798200000', sha256Hex(body));
    expect(canonical).toBe(`POST\n/v1/usage/ai-overage\n${orgId}\n1798200000\n${sha256Hex(body)}`);
    const sig = signBillingCanonical('test-secret', canonical);
    expect(sig).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(signBillingCanonical('test-secret', canonical)).toBe(sig);
    expect(signBillingCanonical('other-secret', canonical)).not.toBe(sig);
  });

  it('computes bounded exponential retry backoff seconds', () => {
    expect(computeOverageBackoffSeconds(0)).toBe(30);
    expect(computeOverageBackoffSeconds(1)).toBe(60);
    expect(computeOverageBackoffSeconds(2)).toBe(120);
    expect(computeOverageBackoffSeconds(5)).toBe(960);
    expect(computeOverageBackoffSeconds(7)).toBe(3600);
    expect(computeOverageBackoffSeconds(99)).toBe(3600);
    expect(computeOverageBackoffSeconds(-5)).toBe(30);
  });
});
