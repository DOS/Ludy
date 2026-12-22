// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly finance agent currency awareness across USD and VND orgs (#11184, Refs #11177).
import { describe, expect, it } from 'vitest';
import {
  advanceSettlePrompt,
  checkInventoryHealthCommentaryOutput,
  checkStatementVarianceCommentaryOutput,
  checkSupplierPayableLineSentence,
  checkWorkingCapitalCommentaryOutput,
  decodeLyActionDraftText,
  deterministicInventoryHealthCommentaryFallback,
  deterministicStatementVarianceFallback,
  deterministicWorkingCapitalCommentaryFallback,
  InventoryHealthCommentaryCoworker,
  inventoryHealthCommentaryPrompt,
  normalizeAgentDecimalToken,
  normalizeCanonicalAgentDecimal,
  recurringSalesBriefFactsText,
  supplierPayableLineFactsText,
  validateAdvanceSettleProposal,
  type AiConfig,
  type InventoryHealthCommentaryFacts,
  type RecurringSalesBriefFacts,
  type StatementVarianceCommentaryFacts,
  type SupplierPayableLineFacts,
  type WorkingCapitalCommentaryFacts,
} from '../src/index.ts';

const WC_USD_FACTS: WorkingCapitalCommentaryFacts = {
  period: '2026-07',
  asOf: '2026-07-31',
  periodDays: 31,
  arTotalOpenVnd: '1250.50',
  arNotDueVnd: '750.25',
  arOverdue1To30Vnd: '500.25',
  arOverdue31To60Vnd: '0',
  arOverdue61To90Vnd: '0',
  arOverdueOver90Vnd: '0',
  arOverdueTotalVnd: '500.25',
  arOverdueSharePct: '40.00',
  apTotalOpenVnd: '600.00',
  apNotDueVnd: '600.00',
  apOverdue1To30Vnd: '0',
  apOverdue31To60Vnd: '0',
  apOverdue61To90Vnd: '0',
  apOverdueOver90Vnd: '0',
  apOverdueTotalVnd: '0',
  apOverdueSharePct: '0.00',
  dsoDays: '35.5',
  dpoDays: '20.0',
  netWorkingCapitalGapDays: '15.5',
  customerArTop1SharePct: '40.00',
  customerArTop3SharePct: '70.00',
  customerArHighConcentration: false,
  customerRevenueTop1SharePct: '30.00',
  customerRevenueTop3SharePct: '60.00',
  customerRevenueHighConcentration: false,
  supplierApTop1SharePct: '50.00',
  supplierApTop3SharePct: '80.00',
  supplierApHighConcentration: false,
  watchlistCount: 1,
  watchlistCriticalCount: 0,
  watchlistMarginPressureCount: 1,
  watchlistOverdueVnd: '500.25',
  truncated: false,
  currency: 'USD',
  language: 'en',
};

const VARIANCE_USD_FACTS: StatementVarianceCommentaryFacts = {
  period: '2026-07',
  compareB02Period: '2026-06',
  compareB01AsOf: '2026-01-01',
  regime: 'tt133',
  b01Balanced: true,
  movers: [
    {
      statement: 'b02',
      lineCode: '10',
      direction: 'up',
      deltaVnd: '1250.50',
      deltaPct: '12.5',
    },
  ],
  currency: 'USD',
  language: 'en',
};

const INVENTORY_USD_FACTS: InventoryHealthCommentaryFacts = {
  period: '2026-07',
  asOf: '2026-07-31',
  periodDays: 31,
  glInventoryGrossVnd: '1250.50',
  glInventoryNetVnd: '1200.50',
  gl156Vnd: '1250.50',
  subledger156Vnd: '1250.50',
  reconciliationGap156Vnd: '0',
  glSubledgerMismatch: false,
  existingProvision2294Vnd: '50.00',
  negative2294Anomaly: false,
  waitingShortage1381Vnd: '0',
  periodCogsVnd: '800.00',
  dioDays: '48.5',
  active0To59ValueVnd: '1000.00',
  slow60To89ValueVnd: '250.50',
  stagnant90To179ValueVnd: '0',
  dead180PlusValueVnd: '0',
  slowDeadTotalValueVnd: '250.50',
  stagnantAndDeadValueVnd: '0',
  stagnant90To179SharePct: '0.0',
  dead180PlusSharePct: '0.0',
  slowDeadSkuCount: 2,
  stagnantAndDeadSkuCount: 0,
  neverSoldSkuCount: 0,
  negativeStockSkuCount: 0,
  estimatedUnderstatedCogsVnd: '0',
  unpricedSkuCount: 0,
  unclosedMonthCount: 0,
  unpostedProvisionalCogsVnd: '0',
  cogsHealthStatus: 'healthy',
  provisionReadyForProposal: false,
  hasPendingProvisionProposal: false,
  itemsTruncated: false,
  currency: 'USD',
  language: 'en',
};

describe('Ly currency awareness (#11184)', () => {
  it('working-capital commentary formats USD fallback and grounds USD amounts while preserving VND parity', () => {
    const usdFallback = deterministicWorkingCapitalCommentaryFallback(WC_USD_FACTS);
    expect(usdFallback).toContain('1,250.50 USD');
    expect(usdFallback).not.toContain('VND');
    expect(checkWorkingCapitalCommentaryOutput(WC_USD_FACTS, { summary: usdFallback }).kind).toBe('summary');

    const dollarOk = checkWorkingCapitalCommentaryOutput(WC_USD_FACTS, {
      summary: 'For 2026-07, review open AR of $1,250.50 and open AP of $600.00.',
    });
    expect(dollarOk.kind).toBe('summary');

    const wrongCurrency = checkWorkingCapitalCommentaryOutput(WC_USD_FACTS, {
      summary: 'For 2026-07, review open AR of 1,250.50 EUR.',
    });
    expect(wrongCurrency).toEqual({ kind: 'none', code: 'CURRENCY' });

    const dongInUsd = checkWorkingCapitalCommentaryOutput(WC_USD_FACTS, {
      summary: 'For 2026-07, review open AR of 1,250.50 dong.',
    });
    expect(dongInUsd).toEqual({ kind: 'none', code: 'CURRENCY' });

    const ungroundedUsd = checkWorkingCapitalCommentaryOutput(WC_USD_FACTS, {
      summary: 'For 2026-07, review open AR of $9,999.99.',
    });
    expect(ungroundedUsd).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // VND parity: default without currency still formats VND and rejects USD.
    const vndFacts: WorkingCapitalCommentaryFacts = {
      ...WC_USD_FACTS,
      currency: undefined,
      arTotalOpenVnd: '150000000',
      apTotalOpenVnd: '60000000',
      watchlistOverdueVnd: '50000000',
      language: 'vi',
    };
    const vndFallback = deterministicWorkingCapitalCommentaryFallback(vndFacts);
    expect(vndFallback).toContain('150.000.000 VND');
    expect(
      checkWorkingCapitalCommentaryOutput(vndFacts, {
        summary: 'Cần rà soát phải thu mở $150,000,000.',
      }),
    ).toEqual({ kind: 'none', code: 'CURRENCY' });
  });

  it('statement-variance commentary formats USD fallback and grounds USD mover deltas', () => {
    const fallback = deterministicStatementVarianceFallback(VARIANCE_USD_FACTS);
    expect(fallback.highlights[0]).toContain('1,250.50 USD');
    expect(fallback.highlights[0]).not.toContain('VND');
    expect(checkStatementVarianceCommentaryOutput(VARIANCE_USD_FACTS, fallback).kind).toBe('commentary');

    const dollarHighlight = checkStatementVarianceCommentaryOutput(VARIANCE_USD_FACTS, {
      headline: 'Review key variances for 2026-07.',
      highlights: ['Consider reviewing B02 code 10: up $1,250.50 (12.5%).'],
    });
    expect(dollarHighlight.kind).toBe('commentary');

    const disallowedVnd = checkStatementVarianceCommentaryOutput(VARIANCE_USD_FACTS, {
      headline: 'Review key variances for 2026-07.',
      highlights: ['Consider reviewing B02 code 10: up 1,250.50 VND (12.5%).'],
    });
    expect(disallowedVnd).toEqual({ kind: 'none', code: 'CURRENCY' });
  });

  it('inventory-health commentary formats USD fallback and grounds USD decimal amounts', () => {
    const fallback = deterministicInventoryHealthCommentaryFallback(INVENTORY_USD_FACTS);
    expect(fallback).toContain('1,250.50 USD');
    expect(fallback).toContain('1,200.50 USD');
    expect(fallback).not.toContain('VND');
    expect(checkInventoryHealthCommentaryOutput(INVENTORY_USD_FACTS, { summary: fallback }).kind).toBe('summary');

    const dollarSummary = checkInventoryHealthCommentaryOutput(INVENTORY_USD_FACTS, {
      summary: 'For 2026-07, review gross inventory of $1,250.50 and net inventory of $1,200.50.',
    });
    expect(dollarSummary.kind).toBe('summary');
  });

  it('ly-action-draft AI decoder accepts USD decimal amounts and preserves VND whole-digit validation', () => {
    const usdRaw = JSON.stringify({
      matched: true,
      intent: 'prefill_cash_voucher',
      voucherType: 'cash_payment',
      amount: '1250.50',
      memo: 'Office supplies',
      summaryVi: 'Chuẩn bị bản nháp phiếu chi để bạn kiểm tra.',
      summaryEn: 'Prepared a cash payment voucher draft for review.',
      confidence: 'high',
    });
    const decodedUsd = decodeLyActionDraftText(usdRaw, '2026-07-31', undefined, 'USD');
    expect(decodedUsd.ok).toBe(true);
    if (decodedUsd.ok) {
      expect(decodedUsd.draft?.prefill.amount).toBe('1250.50');
      expect(decodedUsd.draft?.prefill.currency).toBe('USD');
    }

    // Same decimal amount is rejected under VND (whole dong only).
    expect(decodeLyActionDraftText(usdRaw, '2026-07-31', undefined, 'VND')).toEqual({ ok: false });

    // Sub-unit amounts exceeding currency minor units (e.g. 0.005 USD) are rejected.
    const tooManyDecimalsUsd = JSON.stringify({
      ...JSON.parse(usdRaw),
      amount: '0.005',
    });
    expect(decodeLyActionDraftText(tooManyDecimalsUsd, '2026-07-31', undefined, 'USD')).toEqual({ ok: false });
  });

  it('advance-settle prompt and validator preserve USD cents and VND whole amounts', () => {
    const prompt = advanceSettlePrompt({
      partyName: 'Alex Nguyen',
      openBalance: '1250.50',
      oldestDate: '2026-07-01',
      currency: 'USD',
      language: 'en',
      candidates: [],
    });
    expect(prompt).toContain('Open advance balance (USD): 1250.50');

    const usdValidated = validateAdvanceSettleProposal(
      [{ documentId: 'doc-1', total: '1250.50', invoiceNumber: 'INV-1', invoiceSeries: '' }],
      ['doc-1'],
      null,
      '1500.00',
      'USD',
    );
    expect(usdValidated.proposedTotal).toBe('1250.50');

    const vndValidated = validateAdvanceSettleProposal(
      [{ documentId: 'doc-1', total: '1250000', invoiceNumber: 'INV-1', invoiceSeries: '' }],
      ['doc-1'],
      null,
      '1500000',
    );
    expect(vndValidated.proposedTotal).toBe('1250000');
  });

  it('recurring-sales-brief and supplier-payable-line format USD cleanly while keeping VND unchanged', () => {
    const briefFacts: RecurringSalesBriefFacts = {
      language: 'en',
      asOfDate: '2026-07-31',
      horizonDays: 7,
      activeScheduleCount: 3,
      dueTodayCount: 1,
      dueWithinHorizonCount: 2,
      dueWithinHorizonTotal: '1250.50',
      unissuedDraftCount: 1,
      unissuedDraftTotal: '400.00',
      overdueUnissuedDraftCount: 0,
      failedRunCount: 0,
      currency: 'USD',
    };
    const briefText = recurringSalesBriefFactsText(briefFacts);
    expect(briefText).toContain('1,250.50 USD');
    expect(briefText).toContain('400.00 USD');
    expect(briefText).not.toContain('dong');

    const payableFacts: SupplierPayableLineFacts = {
      language: 'en',
      invoices: 2,
      total: '1250.50',
      oldestDate: '2026-07-01',
      onChangedAccount: 0,
      currency: 'USD',
    };
    expect(supplierPayableLineFactsText(payableFacts)).toContain('1,250.50 USD');
    const sentenceCheck = checkSupplierPayableLineSentence(payableFacts, {
      sentence: '2 invoices are waiting with a total of 1,250.50 USD, oldest from 01/07/2026.',
    });
    expect(sentenceCheck.kind).toBe('sentence');
  });

  it('normalizeCanonicalAgentDecimal and normalizeAgentDecimalToken preserve 3-decimal currencies without 1000x inflation (#11657)', () => {
    // Canonical fact strings never strip "." as a thousands separator.
    expect(normalizeCanonicalAgentDecimal('1.234')).toBe('1.234');
    expect(normalizeCanonicalAgentDecimal('12.345')).toBe('12.345');
    expect(normalizeCanonicalAgentDecimal('-1.234')).toBe('1.234');
    expect(normalizeCanonicalAgentDecimal('1.200')).toBe('1.2');
    expect(normalizeCanonicalAgentDecimal('1.000')).toBe('1');
    expect(normalizeCanonicalAgentDecimal('0.000')).toBe('0');
    expect(normalizeCanonicalAgentDecimal('1250.50')).toBe('1250.5');

    // All 3-decimal ISO 4217 currencies (KWD, BHD, OMR, JOD, TND) preserve 3-digit decimals per locale.
    for (const code of ['KWD', 'BHD', 'OMR', 'JOD', 'TND'] as const) {
      expect(normalizeAgentDecimalToken('1.234', { currency: code })).toBe('1.234');
      expect(normalizeAgentDecimalToken('1.234', { currency: code, language: 'en' })).toBe('1.234');
      expect(normalizeAgentDecimalToken('12.345', { currency: code, language: 'en' })).toBe('12.345');
      expect(normalizeAgentDecimalToken('1.234', { currency: code, language: 'en' })).not.toBe('1234');
      expect(normalizeAgentDecimalToken('1,234', { currency: code, language: 'vi' })).toBe('1.234');
      expect(normalizeAgentDecimalToken('12,345', { currency: code, language: 'vi' })).toBe('12.345');
      expect(normalizeAgentDecimalToken('1,234', { currency: code, language: 'vi' })).not.toBe('1234');

      // Opposite separator remains a thousands separator for grouped integers.
      expect(normalizeAgentDecimalToken('1,234', { currency: code, language: 'en' })).toBe('1234');
      expect(normalizeAgentDecimalToken('1.234', { currency: code, language: 'vi' })).toBe('1234');

      // Unambiguous grouped decimals and multi-group integers still normalize identically.
      expect(normalizeAgentDecimalToken('1,234.567', { currency: code, language: 'en' })).toBe('1234.567');
      expect(normalizeAgentDecimalToken('1.234,567', { currency: code, language: 'vi' })).toBe('1234.567');
      expect(normalizeAgentDecimalToken('1,000,000', { currency: code, language: 'en' })).toBe('1000000');
      expect(normalizeAgentDecimalToken('1.000.000', { currency: code, language: 'vi' })).toBe('1000000');
      expect(normalizeAgentDecimalToken('1.000', { currency: code, language: 'en' })).toBe('1');
      expect(normalizeAgentDecimalToken('1,000', { currency: code, language: 'vi' })).toBe('1');
    }

    // Existing VND, USD, and EUR grouped integer/decimal normalization remains 100% unchanged.
    expect(normalizeAgentDecimalToken('1.000.000', { currency: 'VND', language: 'vi' })).toBe('1000000');
    expect(normalizeAgentDecimalToken('1.000', { currency: 'VND', language: 'vi' })).toBe('1000');
    expect(normalizeAgentDecimalToken('1,000', { currency: 'USD', language: 'en' })).toBe('1000');
    expect(normalizeAgentDecimalToken('1,250.50', { currency: 'USD', language: 'en' })).toBe('1250.5');
    expect(normalizeAgentDecimalToken('1.250,50', { currency: 'EUR', language: 'vi' })).toBe('1250.5');
    expect(normalizeAgentDecimalToken('1,250.50', { currency: 'EUR', language: 'en' })).toBe('1250.5');
  });

  it('deterministic AI grounding rejects 1234 KWD against verified fact 1.234 KWD and accepts locale 1.234 / 1,234 KWD (#11657)', async () => {
    const wcKwdEn: WorkingCapitalCommentaryFacts = {
      ...WC_USD_FACTS,
      currency: 'KWD',
      language: 'en',
      arTotalOpenVnd: '1.234',
      arNotDueVnd: '1.000',
      arOverdue1To30Vnd: '0.234',
      arOverdueTotalVnd: '0.234',
      apTotalOpenVnd: '12.345',
      apNotDueVnd: '12.345',
      watchlistOverdueVnd: '0.234',
    };
    const wcFallbackEn = deterministicWorkingCapitalCommentaryFallback(wcKwdEn);
    expect(wcFallbackEn).toContain('1.234 KWD');
    expect(wcFallbackEn).toContain('12.345 KWD');
    expect(checkWorkingCapitalCommentaryOutput(wcKwdEn, { summary: wcFallbackEn }).kind).toBe('summary');
    expect(
      checkWorkingCapitalCommentaryOutput(wcKwdEn, {
        summary: 'For 2026-07, review open AR of 1.234 KWD and open AP of 12.345 KWD.',
      }).kind,
    ).toBe('summary');
    // 1000x inflated integer must be rejected.
    expect(
      checkWorkingCapitalCommentaryOutput(wcKwdEn, {
        summary: 'For 2026-07, review open AR of 1234 KWD and open AP of 12.345 KWD.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });
    // EN grouped integer "1,234 KWD" means 1234 KWD and must be rejected against 1.234 KWD.
    expect(
      checkWorkingCapitalCommentaryOutput(wcKwdEn, {
        summary: 'For 2026-07, review open AR of 1,234 KWD.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Vietnamese locale uses comma decimal separator ("1,234 KWD").
    const wcKwdVi: WorkingCapitalCommentaryFacts = { ...wcKwdEn, language: 'vi' };
    const wcFallbackVi = deterministicWorkingCapitalCommentaryFallback(wcKwdVi);
    expect(wcFallbackVi).toContain('1,234 KWD');
    expect(checkWorkingCapitalCommentaryOutput(wcKwdVi, { summary: wcFallbackVi }).kind).toBe('summary');
    expect(
      checkWorkingCapitalCommentaryOutput(wcKwdVi, {
        summary: 'Trong 2026-07, cần rà soát phải thu mở 1,234 KWD và phải trả mở 12,345 KWD.',
      }).kind,
    ).toBe('summary');
    expect(
      checkWorkingCapitalCommentaryOutput(wcKwdVi, {
        summary: 'Trong 2026-07, cần rà soát phải thu mở 1234 KWD.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });
    expect(
      checkWorkingCapitalCommentaryOutput(wcKwdVi, {
        summary: 'Trong 2026-07, cần rà soát phải thu mở 1.234 KWD.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Statement variance commentary: KWD mover delta "1.234".
    const varKwdEn: StatementVarianceCommentaryFacts = {
      ...VARIANCE_USD_FACTS,
      currency: 'KWD',
      language: 'en',
      movers: [
        {
          statement: 'b02',
          lineCode: '10',
          direction: 'up',
          deltaVnd: '1.234',
          deltaPct: '12.5',
        },
      ],
    };
    const varFallbackEn = deterministicStatementVarianceFallback(varKwdEn);
    expect(varFallbackEn.highlights[0]).toContain('1.234 KWD');
    expect(checkStatementVarianceCommentaryOutput(varKwdEn, varFallbackEn).kind).toBe('commentary');
    expect(
      checkStatementVarianceCommentaryOutput(varKwdEn, {
        headline: 'Review key variances for 2026-07.',
        highlights: ['Consider reviewing B02 code 10: up 1234 KWD (12.5%).'],
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    const varKwdVi: StatementVarianceCommentaryFacts = { ...varKwdEn, language: 'vi' };
    const varFallbackVi = deterministicStatementVarianceFallback(varKwdVi);
    expect(varFallbackVi.highlights[0]).toContain('1,234 KWD');
    expect(checkStatementVarianceCommentaryOutput(varKwdVi, varFallbackVi).kind).toBe('commentary');

    // Inventory health commentary: BHD gross/net inventory "1.234" / "1.000".
    const invBhdEn: InventoryHealthCommentaryFacts = {
      ...INVENTORY_USD_FACTS,
      currency: 'BHD',
      language: 'en',
      glInventoryGrossVnd: '1.234',
      glInventoryNetVnd: '1.000',
      gl156Vnd: '1.234',
      subledger156Vnd: '1.234',
      existingProvision2294Vnd: '0.234',
      periodCogsVnd: '0.500',
      active0To59ValueVnd: '1.000',
      slow60To89ValueVnd: '0.234',
      slowDeadTotalValueVnd: '0.234',
    };
    const invFallbackEn = deterministicInventoryHealthCommentaryFallback(invBhdEn);
    expect(invFallbackEn).toContain('1.234 BHD');
    expect(checkInventoryHealthCommentaryOutput(invBhdEn, { summary: invFallbackEn }).kind).toBe('summary');
    expect(
      checkInventoryHealthCommentaryOutput(invBhdEn, {
        summary: 'For 2026-07, review gross inventory of 1234 BHD.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Prompt builder must emit canonical 3-decimal amounts without 1000x inflation.
    const invPrompt = inventoryHealthCommentaryPrompt(invBhdEn);
    expect(invPrompt).toContain('glInventoryGrossVnd=1.234');
    expect(invPrompt).not.toContain('glInventoryGrossVnd=1234');

    const stubConfig: AiConfig = { baseURL: 'http://127.0.0.1:0', apiKey: 'test', model: 'test' };
    const acceptedCoworker = new InventoryHealthCommentaryCoworker(stubConfig, async () => ({
      output: { summary: 'For 2026-07, review gross inventory of 1.234 BHD and net inventory of 1.000 BHD.' },
    }));
    expect((await acceptedCoworker.draft(invBhdEn)).kind).toBe('summary');

    const rejectedCoworker = new InventoryHealthCommentaryCoworker(stubConfig, async () => ({
      output: { summary: 'For 2026-07, review gross inventory of 1234 BHD.' },
    }));
    expect(await rejectedCoworker.draft(invBhdEn)).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });
  });
});
