// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pure Ly self-learning expense categorization & costObject rules domain engine (Wave 31-2, Refs #13375).
import { describe, expect, it } from 'vitest';
import {
  applyExpenseRulesToDraftLines,
  detectCandidateExpenseRules,
  matchExpenseCategorizationRule,
  normalizeExpenseKeyword,
  normalizePayeeName,
  reconcileExpenseRuleEvidence,
  type MatchableExpenseRule,
} from '../src/domain/expense-categorization-rules.ts';

const VENDOR_A = '11111111-1111-4111-8111-111111111111';
const VENDOR_B = '22222222-2222-4222-8222-222222222222';

function makeRule(over: Partial<MatchableExpenseRule> = {}): MatchableExpenseRule {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    vendorPartyId: null,
    normalizedPayee: null,
    keyword: null,
    regime: 'tt133',
    expenseAccountCode: '6422',
    vatRateCode: '10',
    costObject: null,
    status: 'active',
    priority: 100,
    evidenceCount: 2,
    approvedAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

describe('normalizeExpenseKeyword and normalizePayeeName', () => {
  it('folds Vietnamese diacritics and strips digits, emails, URLs, and transfer noise words', () => {
    expect(normalizeExpenseKeyword('CK TT hóa đơn tiền điện lực T12 2026 contact@example.com https://evn.vn/hd/123 <script>')).toBe('dien luc');
    expect(normalizeExpenseKeyword('123456 7890')).toBeNull();
    expect(normalizePayeeName('  Công Ty TNHH  Điện Lực  HCM ')).toBe('cong ty tnhh dien luc hcm');
    expect(normalizePayeeName(' ')).toBeNull();
  });
});

describe('detectCandidateExpenseRules', () => {
  it('emits candidates when repeated corrections meet threshold with consistent targets', () => {
    const result = detectCandidateExpenseRules([
      {
        vendorPartyId: VENDOR_A,
        payee: 'EVN HCMC',
        description: 'TT tiền điện lực tháng 10 2026',
        expenseAccountCode: '6422',
        vatRateCode: '10',
        costObject: { kind: 'department', code: 'ops' },
        sourceRef: 'bill-1',
        correctedAt: '2026-10-20T00:00:00.000Z',
      },
      {
        vendorPartyId: VENDOR_A,
        payee: 'EVN HCMC',
        description: 'TT tiền điện lực tháng 11 2026',
        expenseAccountCode: '6422',
        vatRateCode: '10',
        costObject: { kind: 'department', code: 'OPS' },
        sourceRef: 'bill-2',
        correctedAt: '2026-11-20T00:00:00.000Z',
      },
    ]);
    expect(result.skipped).toEqual([]);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({
      vendorPartyId: VENDOR_A,
      normalizedPayee: 'evn hcmc',
      keyword: 'dien luc',
      expenseAccountCode: '6422',
      vatRateCode: '10',
      costObject: { kind: 'department', code: 'OPS' },
      evidenceCount: 2,
      sourceRefs: ['bill-1', 'bill-2'],
    });
  });

  it('skips groups below threshold and skips groups with conflicting overrides', () => {
    const result = detectCandidateExpenseRules(
      [
        { vendorPartyId: VENDOR_A, description: 'Phi internet thang 10', expenseAccountCode: '6422', vatRateCode: '10' },
        { vendorPartyId: VENDOR_B, description: 'Dich vu cloud T10', expenseAccountCode: '6422', vatRateCode: '10' },
        { vendorPartyId: VENDOR_B, description: 'Dich vu cloud T11', expenseAccountCode: '6421', vatRateCode: '10' },
        { vendorPartyId: VENDOR_B, description: 'Dich vu cloud T12', expenseAccountCode: '6422', vatRateCode: '10' },
      ],
      { minOccurrences: 2 },
    );
    expect(result.candidates).toEqual([]);
    expect(result.skipped).toHaveLength(2);
    expect(result.skipped.map((s) => s.reason).sort()).toEqual(['below_threshold', 'conflicting_override']);

    // Duplicate events sharing the same sourceRef count as one piece of evidence.
    const dup = detectCandidateExpenseRules([
      { vendorPartyId: VENDOR_A, description: 'Phi internet thang 10', expenseAccountCode: '6422', vatRateCode: '10', sourceRef: 'bill-dup' },
      { vendorPartyId: VENDOR_A, description: 'Phi internet thang 10', expenseAccountCode: '6422', vatRateCode: '10', sourceRef: 'bill-dup' },
    ]);
    expect(dup.candidates).toEqual([]);
    expect(dup.skipped[0]).toMatchObject({ reason: 'below_threshold', count: 1 });
  });
});

describe('matchExpenseCategorizationRule', () => {
  it('applies strict specificity order: vendor+keyword > vendor only > keyword only', () => {
    const kwOnly = makeRule({ id: '1', keyword: 'dien luc', priority: 1, expenseAccountCode: '6421' });
    const vendorOnly = makeRule({ id: '2', vendorPartyId: VENDOR_A, priority: 10, expenseAccountCode: '6422' });
    const vendorAndKw = makeRule({ id: '3', vendorPartyId: VENDOR_A, keyword: 'dien luc', priority: 500, expenseAccountCode: '154' });

    const matched = matchExpenseCategorizationRule([kwOnly, vendorOnly, vendorAndKw], 'tt133', {
      vendorPartyId: VENDOR_A,
      description: 'Hoa don tien dien luc',
    });
    expect(matched?.rule.id).toBe('3');
    expect(matched?.specificity).toBe('vendor_and_keyword');

    const vendorFallback = matchExpenseCategorizationRule([kwOnly, vendorOnly, vendorAndKw], 'tt133', {
      vendorPartyId: VENDOR_A,
      description: 'Phi bao tri thang',
    });
    expect(vendorFallback?.rule.id).toBe('2');
    expect(vendorFallback?.specificity).toBe('vendor_only');

    const kwFallback = matchExpenseCategorizationRule([kwOnly, vendorOnly, vendorAndKw], 'tt133', {
      vendorPartyId: VENDOR_B,
      description: 'Hoa don tien dien luc',
    });
    expect(kwFallback?.rule.id).toBe('1');
    expect(kwFallback?.specificity).toBe('keyword_only');
  });

  it('breaks ties deterministically by lowest priority then highest evidenceCount', () => {
    const lowPriority = makeRule({ id: 'b', keyword: 'hosting', priority: 200, evidenceCount: 10 });
    const highPriority = makeRule({ id: 'a', keyword: 'hosting', priority: 50, evidenceCount: 2 });
    const match = matchExpenseCategorizationRule([lowPriority, highPriority], 'tt133', { description: 'AWS hosting invoice' });
    expect(match?.rule.id).toBe('a');
  });

  it('ignores pending_approval, disabled, rejected, and cross-regime rules', () => {
    const rules: MatchableExpenseRule[] = [
      makeRule({ id: 'p', keyword: 'dien luc', status: 'pending_approval' }),
      makeRule({ id: 'd', keyword: 'dien luc', status: 'disabled' }),
      makeRule({ id: 'r', keyword: 'dien luc', status: 'rejected' }),
      makeRule({ id: 'x', keyword: 'dien luc', status: 'active', regime: 'us_gaap', expenseAccountCode: '6200' }),
    ];
    expect(matchExpenseCategorizationRule(rules, 'tt133', { description: 'Tien dien luc' })).toBeNull();
  });
  it('folds legacy unfolded rule keywords with Vietnamese diacritics and uppercase', () => {
    const legacyRule = makeRule({ id: 'legacy', keyword: 'Điện   Lực', expenseAccountCode: '6422' });
    const match = matchExpenseCategorizationRule([legacyRule], 'tt133', { description: 'Hoa don tien dien luc T12' });
    expect(match?.rule.id).toBe('legacy');
  });
});

describe('reconcileExpenseRuleEvidence', () => {
  it('counts newly retained distinct refs cleanly without inflating on duplicate reruns or overlap', () => {
    expect(
      reconcileExpenseRuleEvidence(
        { evidenceCount: 2, sourceRefs: ['b1', 'b2'] },
        { evidenceCount: 2, sourceRefs: ['b1', 'b2'] },
      ),
    ).toEqual({ evidenceCount: 2, sourceRefs: ['b1', 'b2'] });

    expect(
      reconcileExpenseRuleEvidence(
        { evidenceCount: 2, sourceRefs: ['b1', 'b2'] },
        { evidenceCount: 2, sourceRefs: ['b3', 'b4'] },
      ),
    ).toEqual({ evidenceCount: 4, sourceRefs: ['b1', 'b2', 'b3', 'b4'] });

    expect(
      reconcileExpenseRuleEvidence(
        { evidenceCount: 3, sourceRefs: ['b1', 'b2', 'b3'] },
        { evidenceCount: 2, sourceRefs: ['b3', 'b4'] },
      ),
    ).toEqual({ evidenceCount: 4, sourceRefs: ['b1', 'b2', 'b3', 'b4'] });
  });

  it('never inflates evidenceCount from mergedRefs.length, saturation at 20, or oversized candidate refs', () => {
    const fullRefs = Array.from({ length: 20 }, (_, i) => `r${i + 1}`);

    // Malformed candidate with more refs than evidenceCount is clamped to candidate.evidenceCount.
    expect(
      reconcileExpenseRuleEvidence(
        { evidenceCount: 1, sourceRefs: ['x'] },
        { evidenceCount: 1, sourceRefs: ['x', 'y', 'z'] },
      ),
    ).toEqual({ evidenceCount: 2, sourceRefs: ['x', 'y', 'z'] });

    // Existing row holding 20 refs with lower evidenceCount never jumps straight to 20.
    expect(
      reconcileExpenseRuleEvidence(
        { evidenceCount: 2, sourceRefs: fullRefs },
        { evidenceCount: 2, sourceRefs: ['r21', 'r22'] },
      ),
    ).toEqual({ evidenceCount: 2, sourceRefs: fullRefs });

    // Saturated window stops incrementing on unretained refs so retries cannot inflate tie-breaking scores.
    expect(
      reconcileExpenseRuleEvidence(
        { evidenceCount: 20, sourceRefs: fullRefs },
        { evidenceCount: 2, sourceRefs: ['r21', 'r22'] },
      ),
    ).toEqual({ evidenceCount: 20, sourceRefs: fullRefs });

    // Single run exceeding 20 preserves its full candidate.evidenceCount and stays idempotent on rerun.
    const batch25 = Array.from({ length: 20 }, (_, i) => `n${i + 1}`);
    const afterBatch25 = reconcileExpenseRuleEvidence(
      { evidenceCount: 2, sourceRefs: ['a', 'b'] },
      { evidenceCount: 25, sourceRefs: batch25 },
    );
    expect(afterBatch25.evidenceCount).toBe(25);
    expect(afterBatch25.sourceRefs).toHaveLength(20);
    expect(afterBatch25.sourceRefs.slice(0, 2)).toEqual(['a', 'b']);

    const rerun25 = reconcileExpenseRuleEvidence(afterBatch25, { evidenceCount: 25, sourceRefs: batch25 });
    expect(rerun25.evidenceCount).toBe(25);
    expect(rerun25.sourceRefs).toHaveLength(20);

    // Legacy row with >20 refs never produces a negative delta.
    const overCap = Array.from({ length: 22 }, (_, i) => `o${i + 1}`);
    expect(
      reconcileExpenseRuleEvidence(
        { evidenceCount: 5, sourceRefs: overCap },
        { evidenceCount: 2, sourceRefs: ['o23', 'o24'] },
      ),
    ).toEqual({ evidenceCount: 5, sourceRefs: overCap.slice(0, 20) });

    // Non-string and whitespace-only entries are ignored safely.
    expect(
      reconcileExpenseRuleEvidence(
        { evidenceCount: 2, sourceRefs: ['b1', '  ', 123 as unknown as string] },
        { evidenceCount: 2, sourceRefs: ['', 'b2', null as unknown as string] },
      ),
    ).toEqual({ evidenceCount: 3, sourceRefs: ['b1', 'b2'] });
  });
});

describe('applyExpenseRulesToDraftLines', () => {
  it('pre-fills missing draft fields without overwriting human choices unless requested', () => {
    const rule = makeRule({
      id: 'rule-1',
      vendorPartyId: VENDOR_A,
      keyword: 'cloud',
      expenseAccountCode: '6422',
      vatRateCode: '10',
      costObject: { kind: 'project', code: 'PRJ-WEB' },
    });

    const kept = applyExpenseRulesToDraftLines([rule], 'tt133', [
      { lineNo: 1, vendorPartyId: VENDOR_A, description: 'Cloud hosting monthly', expenseAccountCode: '6421' },
      { lineNo: 2, vendorPartyId: VENDOR_A, description: 'Cloud hosting monthly' },
    ]);

    expect(kept[0]).toMatchObject({
      lineNo: 1,
      matched: true,
      expenseAccountCode: '6421',
      vatRateCode: '10',
      costObject: { kind: 'project', code: 'PRJ-WEB' },
      appliedFields: ['vatRateCode', 'costObject'],
    });
    expect(kept[1]).toMatchObject({
      lineNo: 2,
      matched: true,
      expenseAccountCode: '6422',
      vatRateCode: '10',
      costObject: { kind: 'project', code: 'PRJ-WEB' },
      appliedFields: ['expenseAccountCode', 'vatRateCode', 'costObject'],
    });
  });
});
