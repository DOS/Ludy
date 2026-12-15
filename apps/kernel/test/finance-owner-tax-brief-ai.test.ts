// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the kernel Owner Tax Brief AI wrapper (#8734 BRIEF-3; Refs #8572):
// PII-free facts extraction, 30-min cache keyed by (orgId, entityId, period, ledgerFingerprint, language),
// and deterministic fallback for off / budget / busy / refused states.
import { describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, type OwnerTaxBriefNoteFacts } from '@ludy/agent';
import type { OwnerTaxBriefOut } from '@ludy/kernel-contract';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  OWNER_TAX_BRIEF_KEEP_MS,
  buildOwnerTaxBriefNoteFacts,
  draftOwnerTaxBriefNote,
  ownerTaxBriefAi,
  ownerTaxBriefCacheKey,
} from '../src/finance-owner-tax-brief-ai.ts';

const SAMPLE_BRIEF: OwnerTaxBriefOut = {
  period: '2026-03',
  legalEntityId: '11111111-1111-4111-8111-111111111111',
  entityKind: 'company',
  regime: 'tt133',
  vat: {
    outputVat: '15000000',
    inputVat: '5000000',
    carriedIn: '0',
    deductible: '5000000',
    ledger3331Balance: '10000000',
    ledger133Balance: '0',
    payable: '10000000',
  },
  cit: {
    householdExempt: false,
    quarter: '2026-Q1',
    ratePercent: '20',
    estimatedQuarter: '8000000',
    ledger3334Balance: '8000000',
    payable: '8000000',
  },
  pit: {
    ledger3335Balance: '0',
    payable: '0',
  },
  fct: {
    ledger33382Balance: '0',
    payable: '0',
  },
  totalTaxPayable: '18000000',
  risk: {
    score: 85,
    riskBand: 'needs_review',
    hardBlockers: 0,
    highCount: 1,
    mediumCount: 0,
    lowCount: 0,
    requiredRiskLevel: 'R2',
  },
  ledgerFingerprint: 'a'.repeat(64),
  briefSha256: 'b'.repeat(64),
  confirmationStatus: 'unconfirmed',
  invalidatedReason: null,
  latestConfirmation: null,
};

describe('finance-owner-tax-brief-ai', () => {
  it('extracts strictly PII-free booleans/bands/counts without raw VND amounts', () => {
    const facts = buildOwnerTaxBriefNoteFacts(SAMPLE_BRIEF, 'vi');
    expect(facts).toEqual({
      entityKind: 'company',
      regime: 'tt133',
      householdExemptCit: false,
      hasVatPayable: true,
      hasCitPayable: true,
      hasPitPayable: false,
      hasFctPayable: false,
      hasTotalPayable: true,
      riskBand: 'needs_review',
      hardBlockerCount: 0,
      highCount: 1,
      mediumCount: 0,
      lowCount: 0,
      confirmationStatus: 'unconfirmed',
      language: 'vi',
    });
    expect(JSON.stringify(facts)).not.toContain('18000000');
    expect(JSON.stringify(facts)).not.toContain('10000000');
  });

  it('falls back deterministically when AI reader is null (AI off)', async () => {
    const ai = ownerTaxBriefAi(null, new DraftBudget());
    const res = await draftOwnerTaxBriefNote(ai, 'org-1', 'user-1', SAMPLE_BRIEF, 'vi');
    expect(res.ai).toBe('off');
    expect(res.fallback).toBe(true);
    expect(res.note.length).toBeGreaterThan(20);
    expect(res.note.length).toBeLessThanOrEqual(350);
  });

  it('caches per (orgId, entityId, period, ledgerFingerprint, language) for 30 minutes', async () => {
    const noteFn = vi.fn(async (facts: OwnerTaxBriefNoteFacts) => ({
      kind: 'note' as const,
      note:
        facts.language === 'en'
          ? 'Please review the payable tax table before confirming this period.'
          : 'Vui lòng rà soát bảng thuế phải nộp trước khi xác nhận kỳ này.',
    }));
    const ai = ownerTaxBriefAi({ ownerTaxBriefNote: noteFn }, new DraftBudget());
    let clock = 1_000_000;

    const first = await draftOwnerTaxBriefNote(ai, 'org-1', 'user-1', SAMPLE_BRIEF, 'vi', () => clock);
    expect(first.ai).toBe('used');
    expect(first.fallback).toBe(false);
    expect(noteFn).toHaveBeenCalledTimes(1);

    // Cache hit within 30 minutes
    clock += 10 * 60 * 1000;
    const second = await draftOwnerTaxBriefNote(ai, 'org-1', 'user-1', SAMPLE_BRIEF, 'vi', () => clock);
    expect(second).toEqual(first);
    expect(noteFn).toHaveBeenCalledTimes(1);

    // Different language misses cache
    await draftOwnerTaxBriefNote(ai, 'org-1', 'user-1', SAMPLE_BRIEF, 'en', () => clock);
    expect(noteFn).toHaveBeenCalledTimes(2);

    // Different ledgerFingerprint misses cache
    await draftOwnerTaxBriefNote(
      ai,
      'org-1',
      'user-1',
      { ...SAMPLE_BRIEF, ledgerFingerprint: 'c'.repeat(64) },
      'vi',
      () => clock,
    );
    expect(noteFn).toHaveBeenCalledTimes(3);

    // Expired after 30 minutes misses cache
    clock += OWNER_TAX_BRIEF_KEEP_MS + 1;
    await draftOwnerTaxBriefNote(ai, 'org-1', 'user-1', SAMPLE_BRIEF, 'vi', () => clock);
    expect(noteFn).toHaveBeenCalledTimes(4);

    expect(ownerTaxBriefCacheKey('org-1', SAMPLE_BRIEF, 'vi')).toBe(
      `org-1\n${SAMPLE_BRIEF.legalEntityId}\n${SAMPLE_BRIEF.period}\n${SAMPLE_BRIEF.ledgerFingerprint}\n${SAMPLE_BRIEF.confirmationStatus}\nvi`,
    );
  });

  it('falls back deterministically on budget exhausted, refused output, or busy DraftBudget', async () => {
    const budgetAi = ownerTaxBriefAi(
      {
        ownerTaxBriefNote: async () => {
          throw new AiBudgetExhaustedError('module', 'monthly');
        },
      },
      new DraftBudget(),
    );
    const budgetRes = await draftOwnerTaxBriefNote(budgetAi, 'org-1', 'user-1', SAMPLE_BRIEF, 'vi');
    expect(budgetRes.ai).toBe('budget');
    expect(budgetRes.fallback).toBe(true);

    const refusedAi = ownerTaxBriefAi(
      {
        ownerTaxBriefNote: async () => ({ kind: 'none', code: 'DIGIT' }),
      },
      new DraftBudget(),
    );
    const refusedRes = await draftOwnerTaxBriefNote(refusedAi, 'org-1', 'user-1', SAMPLE_BRIEF, 'vi');
    expect(refusedRes.ai).toBe('failed');
    expect(refusedRes.fallback).toBe(true);

    const busyBudget = new DraftBudget({ perOrgPerMinute: 1, perUserPerMinute: 1 });
    const hold = busyBudget.take('org-1', 'user-1');
    expect(hold.allowed).toBe(true);
    const busyAi = ownerTaxBriefAi(
      {
        ownerTaxBriefNote: async () => ({ kind: 'none', code: 'EMPTY' }),
      },
      busyBudget,
    );
    const busyRes = await draftOwnerTaxBriefNote(busyAi, 'org-1', 'user-1', SAMPLE_BRIEF, 'vi');
    if (hold.allowed) hold.release();
    expect(busyRes.ai).toBe('busy');
    expect(busyRes.fallback).toBe(true);
  });
});
