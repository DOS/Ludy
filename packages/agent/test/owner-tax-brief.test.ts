// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly's in-screen Owner Tax Confirmation Brief readiness note (#8734 BRIEF-3; Refs #8572).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  OWNER_TAX_BRIEF_NOTE_MAX,
  OwnerTaxBriefCoworker,
  checkOwnerTaxBriefNoteOutput,
  deterministicOwnerTaxBriefFallback,
  ownerTaxBriefPrompt,
  type AiConfig,
  type OwnerTaxBriefNoteFacts,
} from '../src/index.ts';

const STUB_CONFIG: AiConfig = {
  baseURL: 'http://127.0.0.1:0/v1',
  apiKey: null,
  model: 'stub',
};

const BASE_FACTS: OwnerTaxBriefNoteFacts = {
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
  mediumCount: 2,
  lowCount: 0,
  confirmationStatus: 'unconfirmed',
  language: 'vi',
};

describe('finance.owner_tax_brief', () => {
  it('registers finance.owner_tax_brief under finance budget in AI_FEATURES', () => {
    expect(AI_FEATURES['finance.owner_tax_brief']).toBe('finance');
  });

  it('produces PII-free prompt with closed bands only and zero raw counts or amounts', () => {
    const prompt = ownerTaxBriefPrompt(BASE_FACTS);
    expect(prompt).toContain('entityKind=company');
    expect(prompt).toContain('regime=tt133');
    expect(prompt).toContain('hardBlockers=none');
    expect(prompt).toContain('highFindings=one');
    expect(prompt).toContain('mediumFindings=several');
    expect(prompt).not.toContain('mediumFindings=2');
  });

  it('produces valid <= 350-char deterministic fallbacks in both vi and en across states', () => {
    const scenarios: OwnerTaxBriefNoteFacts[] = [
      BASE_FACTS,
      { ...BASE_FACTS, language: 'en' },
      { ...BASE_FACTS, confirmationStatus: 'invalidated', hardBlockerCount: 2, riskBand: 'high_risk' },
      { ...BASE_FACTS, language: 'en', confirmationStatus: 'invalidated', hardBlockerCount: 2, riskBand: 'high_risk' },
      {
        ...BASE_FACTS,
        entityKind: 'household',
        householdExemptCit: true,
        hasCitPayable: false,
        hasVatPayable: false,
        hasTotalPayable: false,
        highCount: 0,
        mediumCount: 0,
        riskBand: 'low_risk',
        confirmationStatus: 'confirmed',
      },
      {
        ...BASE_FACTS,
        language: 'en',
        entityKind: 'household',
        householdExemptCit: true,
        hasCitPayable: false,
        hasVatPayable: false,
        hasTotalPayable: false,
        highCount: 0,
        mediumCount: 0,
        riskBand: 'low_risk',
        confirmationStatus: 'confirmed',
      },
    ];

    for (const scenario of scenarios) {
      const fallback = deterministicOwnerTaxBriefFallback(scenario);
      expect(fallback.length).toBeGreaterThan(20);
      expect(fallback.length).toBeLessThanOrEqual(OWNER_TAX_BRIEF_NOTE_MAX);
      const checked = checkOwnerTaxBriefNoteOutput(scenario, { note: fallback });
      expect(checked.kind).toBe('note');
    }
  });

  it('accepts valid digit-free hedged output from OwnerTaxBriefCoworker', async () => {
    const coworker = new OwnerTaxBriefCoworker(STUB_CONFIG, async () => ({
      output: {
        note: 'Vui lòng rà soát bảng thuế phải nộp và kiểm tra phát hiện đối chiếu mức cao trước khi xác nhận kỳ này.',
      },
      usage: { inputTokens: 80, outputTokens: 28 },
    }));
    const res = await coworker.draft(BASE_FACTS);
    expect(res.kind).toBe('note');
    if (res.kind === 'note') {
      expect(res.note.length).toBeLessThanOrEqual(OWNER_TAX_BRIEF_NOTE_MAX);
    }
  });

  it('rejects digits, currency symbols, URLs, HTML, promises, overly long, or unhedged outputs', () => {
    expect(checkOwnerTaxBriefNoteOutput(BASE_FACTS, { note: 'Vui lòng rà soát số thuế 1500000 trước khi xác nhận.' })).toEqual({
      kind: 'none',
      code: 'DIGIT',
    });
    expect(checkOwnerTaxBriefNoteOutput(BASE_FACTS, { note: 'Vui lòng rà soát số thuế VND trước khi xác nhận.' })).toEqual({
      kind: 'none',
      code: 'CURRENCY',
    });
    expect(checkOwnerTaxBriefNoteOutput(BASE_FACTS, { note: 'Vui lòng xem https://evil.example trước khi xác nhận.' })).toEqual({
      kind: 'none',
      code: 'LINK',
    });
    expect(checkOwnerTaxBriefNoteOutput(BASE_FACTS, { note: '<b>Vui lòng rà soát</b> trước khi xác nhận.' })).toEqual({
      kind: 'none',
      code: 'HTML',
    });
    expect(
      checkOwnerTaxBriefNoteOutput(BASE_FACTS, { note: 'Vui lòng yên tâm, hệ thống đã tự động xác nhận và đã nộp thuế.' }),
    ).toEqual({
      kind: 'none',
      code: 'PROMISE',
    });
    expect(checkOwnerTaxBriefNoteOutput(BASE_FACTS, { note: 'Sổ sách ổn định trong kỳ.' })).toEqual({
      kind: 'none',
      code: 'UNHEDGED',
    });
    expect(
      checkOwnerTaxBriefNoteOutput(BASE_FACTS, {
        note: `Vui lòng rà soát ${'kỹ lưỡng '.repeat(50)}`,
      }),
    ).toEqual({
      kind: 'none',
      code: 'TOO_LONG',
    });
  });
});
