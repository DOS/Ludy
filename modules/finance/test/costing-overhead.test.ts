// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  CostingOverheadError,
  allocatePoolExact,
  buildOverheadAllocationPreview,
  monthDateBounds,
  parseOverheadAllocationKey,
} from '../src/domain/costing-overhead.ts';
import { money } from '@ludy/l10n-vn';

const ENTITY = '00000000-0000-4000-8000-000000000001';

describe('domain/costing-overhead', () => {
  it('computes monthDateBounds including leap-year February', () => {
    expect(monthDateBounds('2026-10')).toEqual({ from: '2026-10-01', to: '2026-10-31' });
    expect(monthDateBounds('2024-02')).toEqual({ from: '2024-02-01', to: '2024-02-29' });
    expect(monthDateBounds('2026-02')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
  });

  it('allocates VND by revenue_share with exact last-line rounding (tie-out diff 0)', () => {
    const out = buildOverheadAllocationPreview({
      month: '2026-10',
      from: '2026-10-01',
      to: '2026-10-31',
      legalEntityId: ENTITY,
      regime: 'tt99',
      currency: 'VND',
      method: 'revenue_share',
      sourceAccounts: [{ accountCode: '6422', amount: '100' }],
      targets: [
        { kind: 'project', code: 'prj-a', basisAmount: '1000' },
        { kind: 'project', code: 'prj-b', basisAmount: '1000' },
        { kind: 'project', code: 'prj-c', basisAmount: '1000' },
      ],
    });

    expect(out.reconciled).toBe(true);
    expect(out.tieOutDiff).toBe('0');
    expect(out.totalOverhead).toBe('100');
    expect(out.totalAllocated).toBe('100');
    expect(out.allocations.map((a) => ({ code: a.costObjectCode, amt: a.totalAllocated, pct: a.weightPct }))).toEqual([
      { code: 'PRJ-A', amt: '33', pct: '33.33' },
      { code: 'PRJ-B', amt: '33', pct: '33.33' },
      { code: 'PRJ-C', amt: '34', pct: '33.33' },
    ]);
    expect(out.journalLines).toHaveLength(4);
    expect(out.journalLines[0]).toMatchObject({ account: '6422', debit: '0', credit: '100', costObject: null });
    const parsed = parseOverheadAllocationKey(out.voucherDescription);
    expect(parsed).toEqual({ month: '2026-10', digest: out.digest });
  });

  it('allocates USD multi-pool (6100/6200/6300) by direct_cost_share with 0.01 exact tie-out', () => {
    const out = buildOverheadAllocationPreview({
      month: '2026-11',
      from: '2026-11-01',
      to: '2026-11-30',
      legalEntityId: ENTITY,
      regime: 'us_gaap',
      currency: 'USD',
      method: 'direct_cost_share',
      sourceAccounts: [
        { accountCode: '6100', amount: '100.00' },
        { accountCode: '6200', amount: '200.00' },
        { accountCode: '6300', amount: '50.00' },
      ],
      targets: [
        { kind: 'project', code: 'ALPHA', basisAmount: '300.00' },
        { kind: 'project', code: 'BETA', basisAmount: '300.00' },
        { kind: 'project', code: 'GAMMA', basisAmount: '300.00' },
      ],
    });

    expect(out.reconciled).toBe(true);
    expect(out.tieOutDiff).toBe('0');
    expect(out.totalOverhead).toBe('350');
    expect(out.totalAllocated).toBe('350');
    // Each pool splits 1/3, 1/3, remainder so last project gets the cent rounding plugs.
    const alpha = out.allocations.find((a) => a.costObjectCode === 'ALPHA')!;
    const beta = out.allocations.find((a) => a.costObjectCode === 'BETA')!;
    const gamma = out.allocations.find((a) => a.costObjectCode === 'GAMMA')!;
    expect(alpha.byAccount.map((b) => b.amount)).toEqual(['33.33', '66.67', '16.67']);
    expect(beta.byAccount.map((b) => b.amount)).toEqual(['33.33', '66.67', '16.67']);
    expect(gamma.byAccount.map((b) => b.amount)).toEqual(['33.34', '66.66', '16.66']);
    expect(out.journalLines).toHaveLength(12);
    expect(out.voucherDescription).toContain('Overhead allocation 2026-11');
  });

  it('allocates by manual_pct when sum equals 100% exactly and rejects sums != 100%', () => {
    const ok = buildOverheadAllocationPreview({
      month: '2026-10',
      from: '2026-10-01',
      to: '2026-10-31',
      legalEntityId: ENTITY,
      regime: 'tt133',
      currency: 'VND',
      method: 'manual_pct',
      sourceAccounts: [{ accountCode: '6421', amount: '1000000' }],
      targets: [
        { kind: 'contract', code: 'HD-01', manualPct: '33.3333' },
        { kind: 'contract', code: 'HD-02', manualPct: '66.6667' },
      ],
    });
    expect(ok.reconciled).toBe(true);
    expect(ok.totalAllocated).toBe('1000000');

    expect(() =>
      buildOverheadAllocationPreview({
        month: '2026-10',
        from: '2026-10-01',
        to: '2026-10-31',
        legalEntityId: ENTITY,
        regime: 'tt133',
        currency: 'VND',
        method: 'manual_pct',
        sourceAccounts: [{ accountCode: '6421', amount: '1000000' }],
        targets: [
          { kind: 'contract', code: 'HD-01', manualPct: '40' },
          { kind: 'contract', code: 'HD-02', manualPct: '59.99' },
        ],
      }),
    ).toThrowError(CostingOverheadError);
  });

  it('handles degenerate tiny-pool rounding via non-negative Hamilton fallback', () => {
    const shares = allocatePoolExact(
      money('0.03'),
      [money('20'), money('20'), money('20'), money('20'), money('20')],
      money('100'),
      'USD',
    );
    expect(shares.every((s) => !s.isNegative())).toBe(true);
    const total = shares.reduce((acc, s) => acc.plus(s), money('0'));
    expect(total.toFixed()).toBe('0.03');
  });

  it('rejects empty targets, zero basis, negative overhead, negative basis, duplicates, reserved codes, and >50 lines', () => {
    const base = {
      month: '2026-10',
      from: '2026-10-01',
      to: '2026-10-31',
      legalEntityId: ENTITY,
      regime: 'tt99' as const,
      currency: 'VND',
      method: 'revenue_share' as const,
      sourceAccounts: [{ accountCode: '6422', amount: '100000' }],
    };

    expect(() => buildOverheadAllocationPreview({ ...base, targets: [] })).toThrowError(
      expect.objectContaining({ name: 'CostingOverheadError', code: 'EMPTY_TARGETS' }),
    );
    expect(() =>
      buildOverheadAllocationPreview({
        ...base,
        note: 'bad [OHA:2026-11:000000000000]',
        targets: [{ kind: 'project', code: 'P1', basisAmount: '100' }],
      }),
    ).toThrowError(CostingOverheadError);
    expect(() =>
      buildOverheadAllocationPreview({
        ...base,
        sourceAccounts: [{ accountCode: '6422', amount: '0' }],
        targets: [{ kind: 'project', code: 'P1', basisAmount: '100' }],
      }),
    ).toThrowError(CostingOverheadError);
    expect(() =>
      buildOverheadAllocationPreview({
        ...base,
        sourceAccounts: [{ accountCode: '6422', amount: '-5000' }],
        targets: [{ kind: 'project', code: 'P1', basisAmount: '100' }],
      }),
    ).toThrowError(CostingOverheadError);
    expect(() =>
      buildOverheadAllocationPreview({
        ...base,
        targets: [{ kind: 'project', code: 'P1', basisAmount: '0' }],
      }),
    ).toThrowError(CostingOverheadError);
    expect(() =>
      buildOverheadAllocationPreview({
        ...base,
        targets: [{ kind: 'project', code: 'P1', basisAmount: '-10' }],
      }),
    ).toThrowError(CostingOverheadError);
    expect(() =>
      buildOverheadAllocationPreview({
        ...base,
        targets: [
          { kind: 'project', code: 'P1', basisAmount: '50' },
          { kind: 'project', code: 'p1', basisAmount: '50' },
        ],
      }),
    ).toThrowError(CostingOverheadError);
    expect(() =>
      buildOverheadAllocationPreview({
        ...base,
        targets: [{ kind: 'project', code: 'UNASSIGNED', basisAmount: '100' }],
      }),
    ).toThrowError(CostingOverheadError);

    // 2 source accounts * (30 targets + 1 credit) = 62 lines > 50 max.
    const manyTargets = Array.from({ length: 30 }, (_, i) => ({
      kind: 'project' as const,
      code: `P${i + 1}`,
      basisAmount: '100',
    }));
    expect(() =>
      buildOverheadAllocationPreview({
        ...base,
        sourceAccounts: [
          { accountCode: '6418', amount: '100000' },
          { accountCode: '6422', amount: '100000' },
        ],
        targets: manyTargets,
      }),
    ).toThrowError(CostingOverheadError);
  });

  it('produces identical deterministic digest for identical inputs regardless of target input order', () => {
    const a = buildOverheadAllocationPreview({
      month: '2026-10',
      from: '2026-10-01',
      to: '2026-10-31',
      legalEntityId: ENTITY,
      regime: 'tt99',
      currency: 'VND',
      method: 'revenue_share',
      sourceAccounts: [
        { accountCode: '6422', amount: '500000' },
        { accountCode: '6418', amount: '300000' },
      ],
      targets: [
        { kind: 'project', code: 'B', basisAmount: '400' },
        { kind: 'project', code: 'A', basisAmount: '600' },
      ],
    });
    const b = buildOverheadAllocationPreview({
      month: '2026-10',
      from: '2026-10-01',
      to: '2026-10-31',
      legalEntityId: ENTITY,
      regime: 'tt99',
      currency: 'VND',
      method: 'revenue_share',
      sourceAccounts: [
        { accountCode: '6418', amount: '300000' },
        { accountCode: '6422', amount: '500000' },
      ],
      targets: [
        { kind: 'project', code: 'A', basisAmount: '600' },
        { kind: 'project', code: 'B', basisAmount: '400' },
      ],
    });
    expect(a.digest).toBe(b.digest);
    expect(a.idempotencyTag).toBe(b.idempotencyTag);

    // Changing a target's id must change the digest so replay never returns a mismatched proposal.
    const c = buildOverheadAllocationPreview({
      month: '2026-10',
      from: '2026-10-01',
      to: '2026-10-31',
      legalEntityId: ENTITY,
      regime: 'tt99',
      currency: 'VND',
      method: 'revenue_share',
      sourceAccounts: [
        { accountCode: '6418', amount: '300000' },
        { accountCode: '6422', amount: '500000' },
      ],
      targets: [
        { kind: 'project', code: 'A', id: '00000000-0000-4000-8000-000000000099', basisAmount: '600' },
        { kind: 'project', code: 'B', basisAmount: '400' },
      ],
    });
    expect(c.digest).not.toBe(a.digest);
  });
});
