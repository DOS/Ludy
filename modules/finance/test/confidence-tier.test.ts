// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the pure deterministic 3-tier confidence engine (#8837):
// hard caps, historical override penalties, decimal.js scores, AI-off determinism, and contract parity.
import { describe, expect, it } from 'vitest';
import {
  CONFIDENCE_REASON_CODES as CONTRACT_REASON_CODES,
  CONFIDENCE_TIERS as CONTRACT_TIERS,
} from '@ludy/kernel-contract';
import {
  CONFIDENCE_REASON_CODES,
  CONFIDENCE_TIERS,
  HIGH_VALUE_THRESHOLD_VND,
  evaluateBankAccountSuggestionConfidence,
  evaluateBankMatchConfidence,
  evaluateProposalConfidence,
  type ProposalConfidenceInput,
} from '../src/domain/confidence-tier.ts';

const RULE_ID = '11111111-1111-4111-8111-111111111111';

const cleanXmlInput: ProposalConfidenceInput = {
  kind: 'finance.purchase',
  extractionMethod: 'einvoice_xml',
  signatureStatus: 'verified',
  total: '1500000',
  failedChecks: 0,
  warnChecks: 0,
  anomalyChecks: 0,
  unclassifiedLines: 0,
  duplicateOf: null,
  ruleSources: [{ source: 'learned', ruleId: RULE_ID, scope: 'vendor', matchKind: 'description' }],
  learnedRuleIds: [RULE_ID],
  otherRuleLines: 0,
  extracted: true,
};

describe('confidence-tier contract parity', () => {
  it('keeps CONFIDENCE_TIERS and CONFIDENCE_REASON_CODES identical between @ludy/l10n-vn and @ludy/kernel-contract', () => {
    expect([...CONFIDENCE_TIERS]).toEqual([...CONTRACT_TIERS]);
    expect([...CONFIDENCE_REASON_CODES]).toEqual([...CONTRACT_REASON_CODES]);
    expect(HIGH_VALUE_THRESHOLD_VND).toBe('20000000');
  });
});

describe('evaluateProposalConfidence', () => {
  it('awards high tier to a clean verified XML e-invoice with exact vendor description rule under 20M VND', () => {
    const res = evaluateProposalConfidence(cleanXmlInput);
    expect(res.tier).toBe('high');
    expect(res.score).toBe('0.98');
    expect(res.reasons).toEqual(['xml_signature_verified', 'rule_vendor_exact']);
  });

  it('is 100% deterministic with AI off and formats scores strictly as 0.00..0.99', () => {
    const first = evaluateProposalConfidence(cleanXmlInput);
    const second = evaluateProposalConfidence(cleanXmlInput);
    expect(first).toEqual(second);
    expect(first.score).toMatch(/^0\.\d{2}$/);
  });

  it('distinguishes rule provenance from vendor exact to keyword, vendor_default, builtin, and unclassified', () => {
    const keyword = evaluateProposalConfidence({
      ...cleanXmlInput,
      ruleSources: [{ source: 'learned', ruleId: RULE_ID, scope: 'org', matchKind: 'keyword' }],
    });
    expect(keyword.tier).toBe('high');
    expect(keyword.score).toBe('0.91');
    expect(keyword.reasons).toContain('rule_learned_keyword');

    const vendorDefault = evaluateProposalConfidence({
      ...cleanXmlInput,
      ruleSources: [{ source: 'vendor_default' }],
      learnedRuleIds: [],
    });
    expect(vendorDefault.tier).toBe('high');
    expect(vendorDefault.score).toBe('0.89');
    expect(vendorDefault.reasons).toContain('rule_vendor_default');

    const builtin = evaluateProposalConfidence({
      ...cleanXmlInput,
      ruleSources: [{ source: 'builtin' }],
      learnedRuleIds: [],
    });
    expect(builtin.tier).toBe('medium');
    expect(builtin.score).toBe('0.79');
    expect(builtin.reasons).toContain('rule_builtin');

    const unclassified = evaluateProposalConfidence({
      ...cleanXmlInput,
      unclassifiedLines: 1,
      ruleSources: [{ source: 'unclassified' }],
      learnedRuleIds: [],
    });
    expect(unclassified.tier).toBe('low');
    expect(unclassified.reasons).toContain('rule_unclassified');
  });

  it('caps high-value proposals (>= 20,000,000 VND) strictly below high while keeping 19,999,999.99 in high', () => {
    const justBelow = evaluateProposalConfidence({ ...cleanXmlInput, total: '19999999.99' });
    expect(justBelow.tier).toBe('high');
    expect(justBelow.reasons).not.toContain('high_value_amount');

    const exactBoundary = evaluateProposalConfidence({ ...cleanXmlInput, total: '20000000' });
    expect(exactBoundary.tier).toBe('medium');
    expect(exactBoundary.score).toBe('0.79');
    expect(exactBoundary.reasons).toContain('high_value_amount');

    const aboveBoundary = evaluateProposalConfidence({ ...cleanXmlInput, total: '45500000' });
    expect(aboveBoundary.tier).toBe('medium');
    expect(aboveBoundary.reasons).toContain('high_value_amount');
  });

  it('caps LLM-tainted PDF and image extractions strictly below high', () => {
    const pdf = evaluateProposalConfidence({
      ...cleanXmlInput,
      extractionMethod: 'pdf_text_ai',
      signatureStatus: null,
    });
    expect(pdf.tier).toBe('medium');
    expect(pdf.reasons).toContain('ai_extracted_pdf');

    const img = evaluateProposalConfidence({
      ...cleanXmlInput,
      extractionMethod: 'image_ai',
      signatureStatus: null,
    });
    expect(img.tier).toBe('medium');
    expect(img.reasons).toContain('ai_extracted_image');
  });

  it('enforces hard risk caps for unverified signature, warnings, failures, anomalies, duplicates, and non-invoice kinds', () => {
    const unverified = evaluateProposalConfidence({ ...cleanXmlInput, signatureStatus: 'unverified' });
    expect(unverified.tier).toBe('medium');
    expect(unverified.reasons).toContain('xml_signature_unverified');

    const warn = evaluateProposalConfidence({ ...cleanXmlInput, warnChecks: 1 });
    expect(warn.tier).toBe('medium');
    expect(warn.reasons).toContain('warn_checks');

    const fail = evaluateProposalConfidence({ ...cleanXmlInput, failedChecks: 1 });
    expect(fail.tier).toBe('low');
    expect(fail.reasons).toContain('failed_checks');

    const anomaly = evaluateProposalConfidence({ ...cleanXmlInput, anomalyChecks: 1 });
    expect(anomaly.tier).toBe('low');
    expect(anomaly.reasons).toContain('anomaly_checks');

    const dup = evaluateProposalConfidence({
      ...cleanXmlInput,
      duplicateOf: '22222222-2222-4222-8222-222222222222',
    });
    expect(dup.tier).toBe('low');
    expect(dup.reasons).toContain('possible_duplicate');

    const voucher = evaluateProposalConfidence({ kind: 'finance.voucher', total: '500000' });
    expect(voucher.tier).toBe('medium');
    expect(voucher.reasons).toContain('non_invoice_proposal');
  });

  it('applies decimal.js historical learned-rule override penalties and caps', () => {
    const mild = evaluateProposalConfidence({
      ...cleanXmlInput,
      ruleOverrideStats: { [RULE_ID]: { confirmed: 9, overridden: 1 } },
    });
    expect(mild.tier).toBe('high');
    expect(mild.score).toBe('0.94');
    expect(mild.reasons).toContain('rule_history_overridden');

    const moderate = evaluateProposalConfidence({
      ...cleanXmlInput,
      ruleOverrideStats: { [RULE_ID]: { confirmed: 3, overridden: 1 } },
    });
    expect(moderate.tier).toBe('medium');
    expect(moderate.score).toBe('0.79');
    expect(moderate.reasons).toContain('rule_history_overridden');

    const severe = evaluateProposalConfidence({
      ...cleanXmlInput,
      ruleOverrideStats: { [RULE_ID]: { confirmed: 1, overridden: 2 } },
    });
    expect(severe.tier).toBe('low');
    expect(severe.score).toBe('0.49');
    expect(severe.reasons).toContain('rule_history_overridden');
  });
});

describe('evaluateBankMatchConfidence', () => {
  it('returns low 0.00 when there is no match', () => {
    expect(evaluateBankMatchConfidence({ reason: null, candidateCount: 0 })).toEqual({
      tier: 'low',
      score: '0.00',
      reasons: ['bank_match_none'],
    });
  });

  it('awards high to a unique strong deterministic match under 20M VND', () => {
    const res = evaluateBankMatchConfidence({
      reason: 'tax_code',
      candidateCount: 1,
      amount: '5000000',
    });
    expect(res.tier).toBe('high');
    expect(res.score).toBe('0.94');
    expect(res.reasons).toEqual(['bank_match_strong']);
  });

  it('caps high-value, ambiguous, weak, and heavily overridden bank matches strictly below high', () => {
    const highVal = evaluateBankMatchConfidence({
      reason: 'invoice',
      candidateCount: 1,
      amount: '20000000',
    });
    expect(highVal.tier).toBe('medium');
    expect(highVal.reasons).toContain('high_value_amount');

    const ambiguous = evaluateBankMatchConfidence({
      reason: 'tax_code',
      candidateCount: 2,
      isAmbiguous: true,
      amount: '1000000',
    });
    expect(ambiguous.tier).toBe('low');
    expect(ambiguous.reasons).toContain('bank_match_ambiguous');

    const weakSum = evaluateBankMatchConfidence({
      reason: 'invoices_sum',
      candidateCount: 1,
      amount: '1000000',
    });
    expect(weakSum.tier).toBe('low');
    expect(weakSum.reasons).toContain('bank_match_weak');

    const overridden = evaluateBankMatchConfidence({
      reason: 'account',
      candidateCount: 1,
      amount: '1000000',
      ruleOverrideStats: { confirmed: 1, overridden: 2 },
    });
    expect(overridden.tier).toBe('low');
    expect(overridden.reasons).toContain('rule_history_overridden');
  });

  it('caps account, learned, name, and balance matches strictly at medium', () => {
    for (const reason of ['account', 'learned', 'name', 'balance'] as const) {
      const res = evaluateBankMatchConfidence({
        reason,
        candidateCount: 1,
        amount: '1500000',
      });
      expect(res.tier).toBe('medium');
      expect(res.score).toMatch(/^0\.\d{2}$/);
    }
  });
});

describe('evaluateBankAccountSuggestionConfidence', () => {
  it('tiers learned and keyword suggestions deterministically at medium with AI off', () => {
    const learned = evaluateBankAccountSuggestionConfidence({ source: 'learned', amount: '1500000' });
    expect(learned).toEqual({
      tier: 'medium',
      score: '0.78',
      reasons: ['bank_account_learned'],
    });

    const keyword = evaluateBankAccountSuggestionConfidence({ source: 'keyword', amount: '1500000' });
    expect(keyword).toEqual({
      tier: 'medium',
      score: '0.68',
      reasons: ['bank_account_keyword'],
    });
  });

  it('explicitly caps LLM picks below high and drops ambiguous lines to low', () => {
    const aiPick = evaluateBankAccountSuggestionConfidence({ source: 'ai', amount: '1500000' });
    expect(aiPick.tier).toBe('medium');
    expect(aiPick.tier).not.toBe('high');
    expect(aiPick.score).toBe('0.58');
    expect(aiPick.reasons).toEqual(['bank_account_ai_suggested']);

    const aiAmbiguous = evaluateBankAccountSuggestionConfidence({
      source: 'ai',
      amount: '1500000',
      isAmbiguous: true,
    });
    expect(aiAmbiguous.tier).toBe('low');
    expect(aiAmbiguous.reasons).toEqual(['bank_account_ai_suggested', 'bank_match_ambiguous']);

    const aiHighValue = evaluateBankAccountSuggestionConfidence({
      source: 'ai',
      amount: '25000000',
    });
    expect(aiHighValue.tier).toBe('medium');
    expect(aiHighValue.reasons).toEqual(['bank_account_ai_suggested', 'high_value_amount']);
  });
});
