// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for MonthEndReportCache (#8356): verifies in-flight coalescing, short-lived TTL reuse,
// strict (kind, orgId, userId, legalEntityId, month) isolation, error non-caching, and bounded eviction.
import { describe, expect, it, vi } from 'vitest';
import { MonthEndReportCache } from '../src/finance-month-end-cache.ts';

describe('MonthEndReportCache', () => {
  it('coalesces concurrent in-flight requests and reuses result within TTL', async () => {
    let clock = 1_000;
    const cache = new MonthEndReportCache({ ttlMs: 15_000, now: () => clock });
    let resolveCompute: (v: { score: number }) => void = () => {};
    const compute = vi.fn(
      () =>
        new Promise<{ score: number }>((resolve) => {
          resolveCompute = resolve;
        }),
    );

    const key = { kind: 'tax_risk_audit' as const, orgId: 'org-1', userId: 'u-1', legalEntityId: 'e-1', month: '2026-10' };
    const p1 = cache.getOrCompute(key, compute);
    const p2 = cache.getOrCompute(key, compute);
    expect(compute).toHaveBeenCalledTimes(1);

    resolveCompute({ score: 92 });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ score: 92 });
    expect(r2).toEqual({ score: 92 });

    // Within TTL: hits cache without recomputing.
    clock += 10_000;
    const r3 = await cache.getOrCompute(key, compute);
    expect(r3).toEqual({ score: 92 });
    expect(compute).toHaveBeenCalledTimes(1);

    // After TTL expires: recomputes fresh result.
    clock += 6_000;
    const compute2 = vi.fn(async () => ({ score: 95 }));
    const r4 = await cache.getOrCompute(key, compute2);
    expect(r4).toEqual({ score: 95 });
    expect(compute2).toHaveBeenCalledTimes(1);
  });

  it('isolates entries across org, user, legal entity, month, and report kind', async () => {
    const cache = new MonthEndReportCache({ ttlMs: 15_000 });
    const compute = vi.fn(async (tag: string) => ({ tag }));

    const base = { kind: 'tax_risk_audit' as const, orgId: 'org-1', userId: 'u-1', legalEntityId: 'e-1', month: '2026-10' };
    expect(await cache.getOrCompute(base, () => compute('base'))).toEqual({ tag: 'base' });
    expect(await cache.getOrCompute({ ...base, orgId: 'org-2' }, () => compute('org-2'))).toEqual({ tag: 'org-2' });
    expect(await cache.getOrCompute({ ...base, userId: 'u-2' }, () => compute('u-2'))).toEqual({ tag: 'u-2' });
    expect(await cache.getOrCompute({ ...base, legalEntityId: 'e-2' }, () => compute('e-2'))).toEqual({ tag: 'e-2' });
    expect(await cache.getOrCompute({ ...base, legalEntityId: undefined }, () => compute('default-e'))).toEqual({ tag: 'default-e' });
    expect(await cache.getOrCompute({ ...base, month: '2026-11' }, () => compute('nov'))).toEqual({ tag: 'nov' });
    expect(await cache.getOrCompute({ ...base, kind: 'managerial_pnl' }, () => compute('pnl'))).toEqual({ tag: 'pnl' });
    expect(compute).toHaveBeenCalledTimes(7);
  });

  it('does not cache rejected promises so retries succeed', async () => {
    const cache = new MonthEndReportCache({ ttlMs: 15_000 });
    const key = { kind: 'managerial_pnl' as const, orgId: 'org-1', userId: 'u-1', legalEntityId: undefined, month: '2026-10' };

    await expect(
      cache.getOrCompute(key, async () => {
        throw new Error('transient db error');
      }),
    ).rejects.toThrow('transient db error');

    const recovered = await cache.getOrCompute(key, async () => ({ netRevenue: '1000' }));
    expect(recovered).toEqual({ netRevenue: '1000' });
  });

  it('evicts oldest entry when maxEntries capacity is reached', async () => {
    const cache = new MonthEndReportCache({ ttlMs: 60_000, maxEntries: 2 });
    const k1 = { kind: 'tax_risk_audit' as const, orgId: 'org-1', userId: 'u-1', legalEntityId: undefined, month: '2026-08' };
    const k2 = { kind: 'tax_risk_audit' as const, orgId: 'org-1', userId: 'u-1', legalEntityId: undefined, month: '2026-09' };
    const k3 = { kind: 'tax_risk_audit' as const, orgId: 'org-1', userId: 'u-1', legalEntityId: undefined, month: '2026-10' };

    await cache.getOrCompute(k1, async () => 'aug');
    await cache.getOrCompute(k2, async () => 'sep');
    await cache.getOrCompute(k3, async () => 'oct');

    const recomputeK1 = vi.fn(async () => 'aug-recomputed');
    expect(await cache.getOrCompute(k1, recomputeK1)).toBe('aug-recomputed');
    expect(recomputeK1).toHaveBeenCalledTimes(1);
  });

  it('separates managerial_pnl entries by topLimit and re-checks access before returning a cached hit', async () => {
    const cache = new MonthEndReportCache({ ttlMs: 15_000 });
    const compute = vi.fn(async (limit: number) => ({ limit }));
    const base = { kind: 'managerial_pnl' as const, orgId: 'org-1', userId: 'u-1', legalEntityId: 'e-1', month: '2026-10' };

    expect(await cache.getOrCompute({ ...base, topLimit: 5 }, () => compute(5))).toEqual({ limit: 5 });
    expect(await cache.getOrCompute({ ...base, topLimit: 25 }, () => compute(25))).toEqual({ limit: 25 });
    expect(compute).toHaveBeenCalledTimes(2);

    const denyAccess = vi.fn(async () => {
      throw Object.assign(new Error('refused'), { code: 'LEGAL_ENTITY_NOT_ALLOWED' });
    });
    await expect(cache.getOrCompute({ ...base, topLimit: 5 }, () => compute(5), denyAccess)).rejects.toMatchObject({
      code: 'LEGAL_ENTITY_NOT_ALLOWED',
    });
    expect(denyAccess).toHaveBeenCalledTimes(1);
  });

  it('caches tax_calendar_hub entries by scope and invalidates them scoped by org and legalEntityId (#9985)', async () => {
    const cache = new MonthEndReportCache({ ttlMs: 15_000 });
    const computeOrg1 = vi.fn(async (tag: string) => ({ tag }));
    const computeOrg2 = vi.fn(async () => ({ tag: 'org-2' }));

    const org1E1Hub90d = { kind: 'tax_calendar_hub' as const, orgId: 'org-1', userId: 'u-1', legalEntityId: 'e-1', month: '90d::per_occurrence' };
    const org1E2Hub90d = { kind: 'tax_calendar_hub' as const, orgId: 'org-1', userId: 'u-1', legalEntityId: 'e-2', month: '90d::per_occurrence' };
    const org1DefaultHub = { kind: 'tax_calendar_hub' as const, orgId: 'org-1', userId: 'u-1', legalEntityId: undefined, month: 'year:2026:monthly' };
    const org2Hub90d = { kind: 'tax_calendar_hub' as const, orgId: 'org-2', userId: 'u-2', legalEntityId: 'e-1', month: '90d::per_occurrence' };

    expect(await cache.getOrCompute(org1E1Hub90d, () => computeOrg1('e1'))).toEqual({ tag: 'e1' });
    expect(await cache.getOrCompute(org1E1Hub90d, () => computeOrg1('e1-again'))).toEqual({ tag: 'e1' });
    expect(await cache.getOrCompute(org1E2Hub90d, () => computeOrg1('e2'))).toEqual({ tag: 'e2' });
    expect(await cache.getOrCompute(org1DefaultHub, () => computeOrg1('default'))).toEqual({ tag: 'default' });
    expect(await cache.getOrCompute(org2Hub90d, computeOrg2)).toEqual({ tag: 'org-2' });
    expect(computeOrg1).toHaveBeenCalledTimes(3);
    expect(computeOrg2).toHaveBeenCalledTimes(1);

    // Entity-scoped invalidation for (org-1, 2026-10, e-1) evicts e-1 and default ('') entries, while preserving e-2 and org-2.
    cache.invalidate('org-1', '2026-10', 'e-1');
    expect(await cache.getOrCompute(org1E1Hub90d, () => computeOrg1('e1-refreshed'))).toEqual({ tag: 'e1-refreshed' });
    expect(await cache.getOrCompute(org1DefaultHub, () => computeOrg1('default-refreshed'))).toEqual({ tag: 'default-refreshed' });
    expect(await cache.getOrCompute(org1E2Hub90d, () => computeOrg1('e2-should-not-run'))).toEqual({ tag: 'e2' });
    expect(await cache.getOrCompute(org2Hub90d, computeOrg2)).toEqual({ tag: 'org-2' });
    expect(computeOrg1).toHaveBeenCalledTimes(5);
    expect(computeOrg2).toHaveBeenCalledTimes(1);
  });
});
