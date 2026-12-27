// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Capitalization Guard Global pack and currency-aware threshold parity (#12440).
// Verifies US GAAP, UK GAAP, and IFRS for SMEs expense/asset prefixes (6100/6200/6300/1220 -> 1500/1600/1300),
// deterministic currency-aware SME thresholds across all CURRENCY_MINOR_UNITS codes, scale-aware decimal.js
// reclassification proposals (zero whole-VND truncation), and 100% Vietnam TT133/TT99 + 30M/10M VND zero-regression.
import { describe, expect, it } from 'vitest';
import {
  CAPITALIZATION_EXPENSE_PREFIXES,
  CAPITALIZATION_GUARD_REGIMES,
  CAPITALIZATION_THRESHOLDS_BY_CURRENCY,
  CURRENCY_MINOR_UNITS,
  JOURNAL_VOUCHER_COMMAND,
  JOURNAL_VOUCHER_KIND,
  capitalizationGuardThresholds,
  zCapitalizationGuardRegime,
  zCapitalizationGuardReport,
  zJournalVoucherRequest,
} from '@ludy/kernel-contract';
import { Decimal, money, sum } from '@ludy/l10n-vn';
import {
  CAPITALIZATION_PREPAID_MIN_VND,
  CAPITALIZATION_TSCD_THRESHOLD_VND,
  buildReclassificationProposal,
  buildReclassificationTag,
  capitalizationAssetPrefixes,
  capitalizationClosingAccount,
  capitalizationDepreciationCreditPrefixes,
  capitalizationExpensePrefixes,
  classifyCapitalizationAmountBand,
  detectCapitalizationCandidates,
  isExcludedByPriorReclassification,
  resolveCapitalizationExpensePrefix,
  resolveCrossRegimeCreditAccount,
  suggestCapitalizationAssetAccount,
  type RawExpenseDebitLine,
} from '../src/domain/capitalization-guard.ts';

const LE_ID = '11111111-1111-4111-8111-111111111111';
const ENTRY_A = '22222222-2222-4222-8222-222222222221';
const ENTRY_B = '22222222-2222-4222-8222-222222222222';
const ENTRY_C = '22222222-2222-4222-8222-222222222223';
const ENTRY_D = '22222222-2222-4222-8222-222222222224';
const ENTRY_E = '22222222-2222-4222-8222-222222222225';
const ENTRY_RECLASS = '33333333-3333-4333-8333-333333333331';
const DOC_A = '44444444-4444-4444-8444-444444444441';
const PARTY_A = '55555555-5555-4555-8555-555555555551';

function makeGlobalLine(overrides: Partial<RawExpenseDebitLine> = {}): RawExpenseDebitLine {
  return {
    entryId: ENTRY_A,
    lineNo: 1,
    entryDate: '2026-06-15',
    sourceType: 'finance.purchase_document',
    sourceId: DOC_A,
    invoiceNumber: 'INV-2026-0042',
    invoiceSeries: null,
    partyId: PARTY_A,
    partyName: 'Acme Hardware Corp.',
    partyTaxCode: null,
    accountCode: '6200',
    debitAmount: '3250.75',
    creditAmount: '0',
    description: 'Dell PowerEdge rack server',
    ...overrides,
  };
}

describe('Capitalization Guard contract regimes and currency-aware thresholds (#12440)', () => {
  it('accepts all 5 AccountingRegime values and both VN and Global expense prefixes', () => {
    expect(CAPITALIZATION_GUARD_REGIMES).toEqual(['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme']);
    for (const regime of ['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      expect(zCapitalizationGuardRegime.safeParse(regime).success, regime).toBe(true);
    }
    expect(zCapitalizationGuardRegime.safeParse('unknown').success).toBe(false);

    expect(CAPITALIZATION_EXPENSE_PREFIXES).toEqual([
      '641',
      '642',
      '627',
      '154',
      '6100',
      '6200',
      '6300',
      '1220',
    ]);
  });

  it('keeps exact 30M/10M VND for Vietnam and scales thresholds sensibly across all CURRENCY_MINOR_UNITS codes', () => {
    expect(capitalizationGuardThresholds()).toEqual({
      tscdMin: '30000000',
      prepaidMin: '10000000',
      prepaidMax: '29999999',
    });
    expect(capitalizationGuardThresholds('VND')).toEqual({
      tscdMin: '30000000',
      prepaidMin: '10000000',
      prepaidMax: '29999999',
    });
    expect(capitalizationGuardThresholds(' vnd ')).toEqual({
      tscdMin: '30000000',
      prepaidMin: '10000000',
      prepaidMax: '29999999',
    });

    expect(capitalizationGuardThresholds('USD')).toEqual({
      tscdMin: '2500',
      prepaidMin: '1000',
      prepaidMax: '2499.99',
    });
    expect(capitalizationGuardThresholds('EUR')).toEqual({
      tscdMin: '2500',
      prepaidMin: '1000',
      prepaidMax: '2499.99',
    });
    expect(capitalizationGuardThresholds('GBP')).toEqual({
      tscdMin: '2000',
      prepaidMin: '750',
      prepaidMax: '1999.99',
    });
    expect(capitalizationGuardThresholds('JPY')).toEqual({
      tscdMin: '300000',
      prepaidMin: '100000',
      prepaidMax: '299999',
    });
    expect(capitalizationGuardThresholds('KWD')).toEqual({
      tscdMin: '750',
      prepaidMin: '300',
      prepaidMax: '749.999',
    });
    expect(capitalizationGuardThresholds('CLF')).toEqual({
      tscdMin: '60',
      prepaidMin: '25',
      prepaidMax: '59.9999',
    });
    expect(capitalizationGuardThresholds('ZZZ')).toEqual({
      tscdMin: '2500',
      prepaidMin: '1000',
      prepaidMax: '2499.99',
    });

    for (const code of Object.keys(CURRENCY_MINOR_UNITS)) {
      expect(Object.hasOwn(CAPITALIZATION_THRESHOLDS_BY_CURRENCY, code), code).toBe(true);
      const t = capitalizationGuardThresholds(code);
      const units = CURRENCY_MINOR_UNITS[code]!;
      const tscdMin = new Decimal(t.tscdMin);
      const prepaidMin = new Decimal(t.prepaidMin);
      const prepaidMax = new Decimal(t.prepaidMax);
      const step = new Decimal(10).pow(-units);

      expect(prepaidMin.isPositive(), code).toBe(true);
      expect(prepaidMin.lessThan(prepaidMax), code).toBe(true);
      expect(prepaidMax.lessThan(tscdMin), code).toBe(true);
      expect(tscdMin.minus(prepaidMax).equals(step), code).toBe(true);
      expect(tscdMin.decimalPlaces(), code).toBeLessThanOrEqual(units);
      expect(prepaidMin.decimalPlaces(), code).toBeLessThanOrEqual(units);
      expect(prepaidMax.decimalPlaces(), code).toBeLessThanOrEqual(units);
    }
  });
});

describe('Capitalization Guard Global COA prefix and account resolution (#12440)', () => {
  it('resolves Global expense, asset, closing, and depreciation credit prefixes via accountFor', () => {
    for (const regime of ['us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      expect(capitalizationExpensePrefixes(regime)).toEqual(['6100', '6200', '6300', '1220']);
      expect(capitalizationAssetPrefixes(regime)).toEqual(['1500', '1600', '1300']);
      expect(capitalizationClosingAccount(regime)).toBe('8900');
      expect(capitalizationDepreciationCreditPrefixes(regime)).toEqual(['1510', '1610', '1300']);

      expect(resolveCapitalizationExpensePrefix('6100', regime)).toBe('6100');
      expect(resolveCapitalizationExpensePrefix('6100.1', regime)).toBe('6100');
      expect(resolveCapitalizationExpensePrefix('6200', regime)).toBe('6200');
      expect(resolveCapitalizationExpensePrefix('6300', regime)).toBe('6300');
      expect(resolveCapitalizationExpensePrefix('1220', regime)).toBe('1220');
      expect(resolveCapitalizationExpensePrefix('5000', regime)).toBeNull();
      expect(resolveCapitalizationExpensePrefix('1500', regime)).toBeNull();
      expect(resolveCapitalizationExpensePrefix('641', regime)).toBeNull();
      expect(resolveCapitalizationExpensePrefix('6422', regime)).toBeNull();

      expect(suggestCapitalizationAssetAccount('tscd_candidate', regime, 'Industrial CNC machine')).toBe('1500');
      expect(suggestCapitalizationAssetAccount('tscd_candidate', regime, 'Annual ERP software license')).toBe('1600');
      expect(suggestCapitalizationAssetAccount('prepaid_candidate', regime, 'Office insurance 12 months')).toBe('1300');
    }

    // VN TT133 / TT99 zero-regression
    for (const regime of ['tt133', 'tt99'] as const) {
      expect(capitalizationExpensePrefixes(regime)).toEqual(['641', '642', '627', '154']);
      expect(capitalizationAssetPrefixes(regime)).toEqual(['211', '213', '242']);
      expect(capitalizationClosingAccount(regime)).toBe('911');
      expect(capitalizationDepreciationCreditPrefixes(regime)).toEqual(['214', '242']);
      expect(resolveCapitalizationExpensePrefix('6422', regime)).toBe('642');
      expect(resolveCapitalizationExpensePrefix('6100', regime)).toBeNull();
    }
    expect(suggestCapitalizationAssetAccount('tscd_candidate', 'tt133', 'CNC machine')).toBe('2111');
    expect(suggestCapitalizationAssetAccount('tscd_candidate', 'tt133', 'ERP software license')).toBe('2113');
    expect(suggestCapitalizationAssetAccount('tscd_candidate', 'tt99', 'CNC machine')).toBe('211');
    expect(suggestCapitalizationAssetAccount('tscd_candidate', 'tt99', 'ERP software license')).toBe('213');
    expect(suggestCapitalizationAssetAccount('prepaid_candidate', 'tt133', 'Prepaid rent')).toBe('242');
    expect(suggestCapitalizationAssetAccount('prepaid_candidate', 'tt99', 'Prepaid rent')).toBe('242');

    // Cross-regime mapping preserves Global codes across Global standards and maps VN -> Global when switching.
    expect(resolveCrossRegimeCreditAccount('6100', 'us_gaap', 'ifrs_sme')).toBe('6100');
    expect(resolveCrossRegimeCreditAccount('6421', 'tt133', 'us_gaap')).toBe('6100');
    expect(resolveCrossRegimeCreditAccount('6422', 'tt133', 'us_gaap')).toBe('6200');
    expect(resolveCrossRegimeCreditAccount('627', 'tt99', 'ifrs_sme')).toBe('6300');
    expect(resolveCrossRegimeCreditAccount('154', 'tt133', 'uk_gaap')).toBe('1220');
  });
});

describe('Capitalization Guard Global detection and decimal reclassification proposals (#12440)', () => {
  it('flags US GAAP USD purchases at $2,500 / $1,000 boundaries with exact decimal proposals (never whole-VND truncated)', () => {
    const report = detectCapitalizationCandidates({
      legalEntityId: LE_ID,
      regime: 'us_gaap',
      chartVersion: '2026.1',
      bookCurrency: 'USD',
      fromDate: '2026-06-01',
      toDate: '2026-06-30',
      lockedThrough: null,
      openFallbackDate: '2026-06-30',
      language: 'en',
      lines: [
        // >= $2,500 tangible on 6200 -> tscd_candidate Dr 1500 / Cr 6200
        makeGlobalLine({
          entryId: ENTRY_A,
          accountCode: '6200',
          debitAmount: '2500.00',
          description: 'General vendor charge without equipment keywords',
        }),
        // >= $2,500 intangible software on 6300 with cents -> tscd_candidate Dr 1600 / Cr 6300 preserving .75
        makeGlobalLine({
          entryId: ENTRY_B,
          accountCode: '6300',
          debitAmount: '3250.75',
          description: 'Enterprise ERP software license perpetual',
        }),
        // $2,499.99 laptop on 6100 -> prepaid_candidate Dr 1300 / Cr 6100 preserving .99
        makeGlobalLine({
          entryId: ENTRY_C,
          accountCode: '6100',
          debitAmount: '2499.99',
          description: 'MacBook Pro laptop for sales team',
        }),
        // $2,499.99 non-asset expense on 6200 -> NOT flagged
        makeGlobalLine({
          entryId: ENTRY_D,
          accountCode: '6200',
          debitAmount: '2499.99',
          description: 'Quarterly team dinner and travel catering',
        }),
        // $999.99 laptop on 1220 -> below $1,000 prepaid min, NOT flagged
        makeGlobalLine({
          entryId: ENTRY_E,
          accountCode: '1220',
          debitAmount: '999.99',
          description: 'Office laptop replacement',
        }),
      ],
      priorReclassifications: [],
    });

    expect(() => zCapitalizationGuardReport.parse(report)).not.toThrow();
    expect(report.regime).toBe('us_gaap');
    expect(report.thresholds).toEqual({
      tscdMinVnd: '2500',
      prepaidMinVnd: '1000',
      prepaidMaxVnd: '2499.99',
    });
    expect(report.candidates).toHaveLength(3);

    const intangible = report.candidates[0]!;
    expect(intangible.entryId).toBe(ENTRY_B);
    expect(intangible.kind).toBe('tscd_candidate');
    expect(intangible.severity).toBe('high');
    expect(intangible.accountPrefix).toBe('6300');
    expect(intangible.netAmount).toBe('3250.75');
    expect(intangible.amountBand).toBe('30m_to_100m');
    expect(intangible.classification.reason).toContain('1500/1600');
    expect(intangible.classification.reason).not.toMatch(/Circular 45|TT 45|211\/213/);
    expect(intangible.reclassificationProposal.suggestedAssetAccount).toBe('1600');
    expect(intangible.reclassificationProposal.originalExpenseAccount).toBe('6300');
    expect(intangible.reclassificationProposal.amount).toBe('3250.75');
    expect(intangible.reclassificationProposal.roundedToWholeVnd).toBe(false);
    expect(intangible.reclassificationProposal.input.description).toContain('account 1600');
    expect(intangible.reclassificationProposal.input.description).not.toMatch(/TT 45|HĐ/);
    expect(zJournalVoucherRequest.safeParse(intangible.reclassificationProposal.input).success).toBe(true);

    const boundaryTangible = report.candidates[1]!;
    expect(boundaryTangible.entryId).toBe(ENTRY_A);
    expect(boundaryTangible.kind).toBe('tscd_candidate');
    expect(boundaryTangible.reclassificationProposal.suggestedAssetAccount).toBe('1500');
    expect(boundaryTangible.reclassificationProposal.amount).toBe('2500');
    expect(boundaryTangible.reclassificationProposal.roundedToWholeVnd).toBe(false);

    const prepaid = report.candidates[2]!;
    expect(prepaid.entryId).toBe(ENTRY_C);
    expect(prepaid.kind).toBe('prepaid_candidate');
    expect(prepaid.severity).toBe('medium');
    expect(prepaid.accountPrefix).toBe('6100');
    expect(prepaid.amountBand).toBe('15m_to_30m');
    expect(prepaid.classification.reason).toContain('1300');
    expect(prepaid.classification.reason).not.toMatch(/Circular 96|242/);
    expect(prepaid.reclassificationProposal.suggestedAssetAccount).toBe('1300');
    expect(prepaid.reclassificationProposal.originalExpenseAccount).toBe('6100');
    expect(prepaid.reclassificationProposal.amount).toBe('2499.99');
    expect(prepaid.reclassificationProposal.roundedToWholeVnd).toBe(false);

    // Exact decimal.js summary totals
    expect(report.summary.tscdCount).toBe(2);
    expect(report.summary.prepaidCount).toBe(1);
    expect(report.summary.tscdExposureVnd).toBe('5750.75');
    expect(report.summary.prepaidExposureVnd).toBe('2499.99');
    expect(report.summary.totalAtRiskVnd).toBe('8250.74');

    // Strips foreign currency amounts ($/US$/A$/S$/HK$/€/£/USD/EUR/GBP) from fallback sanitizedDescription
    // and matches plural English equipment/furniture nouns in prepaid heuristics and useful-life estimates.
    const piiReport = detectCapitalizationCandidates({
      legalEntityId: LE_ID,
      regime: 'us_gaap',
      chartVersion: '2026.1',
      bookCurrency: 'USD',
      fromDate: '2026-06-01',
      toDate: '2026-06-30',
      lockedThrough: null,
      openFallbackDate: '2026-06-30',
      language: 'en',
      lines: [
        makeGlobalLine({
          entryId: ENTRY_A,
          debitAmount: '3250.75',
          description: 'Dell laptops x2 US$3250.75 A$2500 S$1800 HK$9500 €1800 £2000.50',
        }),
        makeGlobalLine({
          entryId: ENTRY_B,
          debitAmount: '1800.00',
          description: 'Standing desks and ergonomic chairs for office',
        }),
        makeGlobalLine({
          entryId: ENTRY_C,
          debitAmount: '5000.00',
          description: 'CNC milling machine, 2 pcs 3250.75',
        }),
      ],
      priorReclassifications: [],
    });
    expect(piiReport.candidates).toHaveLength(3);
    const cncCand = piiReport.candidates.find((c) => c.entryId === ENTRY_C)!;
    // Unit abbreviation "pcs" (pieces) must NOT trigger IT 36-month classification; stays 60 months.
    expect(cncCand.classification.usefulLifeMonths).toBe(60);
    expect(cncCand.sanitizedDescription).not.toContain('3250.75');
    const laptopsCand = piiReport.candidates.find((c) => c.entryId === ENTRY_A)!;
    expect(laptopsCand.classification.usefulLifeMonths).toBe(36);
    expect(laptopsCand.sanitizedDescription).toContain('Dell laptops');
    expect(laptopsCand.sanitizedDescription).not.toContain('3250.75');
    expect(laptopsCand.sanitizedDescription).not.toContain('2500');
    expect(laptopsCand.sanitizedDescription).not.toContain('1800');
    expect(laptopsCand.sanitizedDescription).not.toContain('9500');
    expect(laptopsCand.sanitizedDescription).not.toContain('2000.50');
    const furnitureCand = piiReport.candidates.find((c) => c.entryId === ENTRY_B)!;
    expect(furnitureCand.kind).toBe('prepaid_candidate');
    expect(furnitureCand.matchedKeywords).toContain('office_furniture_appliance');
  });

  it('supports GBP (UK GAAP), EUR and JPY (IFRS for SMEs), 1220 WIP lines, and 3-decimal KWD precision', () => {
    // UK GAAP + GBP (£2,000 fixed asset / £750 prepaid) on 1220 WIP
    const uk = detectCapitalizationCandidates({
      legalEntityId: LE_ID,
      regime: 'uk_gaap',
      chartVersion: '2026.1',
      bookCurrency: 'GBP',
      fromDate: '2026-06-01',
      toDate: '2026-06-30',
      lockedThrough: null,
      openFallbackDate: '2026-06-30',
      language: 'en',
      lines: [
        makeGlobalLine({
          entryId: ENTRY_A,
          accountCode: '1220',
          debitAmount: '2000.50',
          description: 'Workshop milling machinery',
        }),
        makeGlobalLine({
          entryId: ENTRY_B,
          accountCode: '6200',
          debitAmount: '850.25',
          description: 'Annual business insurance policy 12 months',
        }),
      ],
      priorReclassifications: [],
    });
    expect(uk.regime).toBe('uk_gaap');
    expect(uk.candidates).toHaveLength(2);
    expect(uk.candidates[0]?.accountPrefix).toBe('1220');
    expect(uk.candidates[0]?.reclassificationProposal.suggestedAssetAccount).toBe('1500');
    expect(uk.candidates[0]?.reclassificationProposal.amount).toBe('2000.5');
    expect(uk.candidates[1]?.reclassificationProposal.suggestedAssetAccount).toBe('1300');
    expect(uk.candidates[1]?.reclassificationProposal.amount).toBe('850.25');

    // IFRS for SMEs + JPY (¥300,000 fixed asset / ¥100,000 prepaid, 0 minor units)
    const jpy = detectCapitalizationCandidates({
      legalEntityId: LE_ID,
      regime: 'ifrs_sme',
      chartVersion: '2026.1',
      bookCurrency: 'JPY',
      fromDate: '2026-06-01',
      toDate: '2026-06-30',
      lockedThrough: null,
      openFallbackDate: '2026-06-30',
      language: 'en',
      lines: [
        makeGlobalLine({
          entryId: ENTRY_A,
          accountCode: '6200',
          debitAmount: '300000',
          description: 'Office server rack',
        }),
        makeGlobalLine({
          entryId: ENTRY_B,
          accountCode: '6200',
          debitAmount: '299999',
          description: 'Laptop workstation',
        }),
      ],
      priorReclassifications: [],
    });
    expect(jpy.regime).toBe('ifrs_sme');
    expect(jpy.candidates.map((c) => c.kind)).toEqual(['tscd_candidate', 'prepaid_candidate']);
    expect(jpy.candidates[0]?.reclassificationProposal.amount).toBe('300000');

    // 3-decimal KWD proposal preserves 3 decimals without truncating; sub-minor-unit USD rounds half-up cleanly.
    const kwdProposal = buildReclassificationProposal({
      entryId: ENTRY_A,
      lineNo: 1,
      entryDate: '2026-06-15',
      legalEntityId: LE_ID,
      regime: 'ifrs_sme',
      bookCurrency: 'KWD',
      kind: 'tscd_candidate',
      originalExpenseAccount: '6200',
      netAmount: '850.125',
      description: 'Server hardware',
      invoiceNumber: 'INV-88',
      lockedThrough: null,
      openFallbackDate: '2026-06-30',
    });
    expect(kwdProposal.command).toBe(JOURNAL_VOUCHER_COMMAND);
    expect(kwdProposal.kind).toBe(JOURNAL_VOUCHER_KIND);
    expect(kwdProposal.requiresHumanApproval).toBe(true);
    expect(kwdProposal.amount).toBe('850.125');
    expect(kwdProposal.roundedToWholeVnd).toBe(false);
    expect(zJournalVoucherRequest.safeParse(kwdProposal.input).success).toBe(true);

    const usdSubCentProposal = buildReclassificationProposal({
      entryId: ENTRY_B,
      lineNo: 1,
      entryDate: '2026-06-15',
      legalEntityId: LE_ID,
      regime: 'us_gaap',
      bookCurrency: 'USD',
      kind: 'tscd_candidate',
      originalExpenseAccount: '6200',
      netAmount: '3250.756',
      description: 'Rack server',
      invoiceNumber: null,
      lockedThrough: null,
      openFallbackDate: '2026-06-30',
    });
    expect(usdSubCentProposal.amount).toBe('3250.76');
    expect(usdSubCentProposal.roundedToWholeVnd).toBe(true);
    const totalDebit = sum(usdSubCentProposal.input.lines.map((l) => l.debit));
    const totalCredit = sum(usdSubCentProposal.input.lines.map((l) => l.credit));
    expect(totalDebit.equals(totalCredit)).toBe(true);
    expect(totalDebit.toFixed()).toBe('3250.76');

    // Prior reclassification matching for USD respects 2-decimal precision (never falsely matches whole-dollar 3251).
    expect(
      isExcludedByPriorReclassification(
        {
          entryId: ENTRY_A,
          lineNo: 1,
          entryDate: '2026-06-15',
          accountCode: '6200',
          sourceId: DOC_A,
          invoiceNumber: 'INV-2026-0042',
          netAmount: money('3250.75'),
          bookCurrency: 'USD',
        },
        [
          {
            entryId: ENTRY_RECLASS,
            entryDate: '2026-06-20',
            creditAccountCode: '6200',
            creditAmount: '3251',
            hasAssetDebit: true,
            description: `Reclassify fixed asset ${buildReclassificationTag(ENTRY_A, 1)}`,
            memo: null,
          },
        ],
      ),
    ).toBe(false);

    expect(
      isExcludedByPriorReclassification(
        {
          entryId: ENTRY_A,
          lineNo: 1,
          entryDate: '2026-06-15',
          accountCode: '6200',
          sourceId: DOC_A,
          invoiceNumber: 'INV-2026-0042',
          netAmount: money('3250.75'),
          bookCurrency: 'USD',
        },
        [
          {
            entryId: ENTRY_RECLASS,
            entryDate: '2026-06-20',
            creditAccountCode: '6200',
            creditAmount: '3250.75',
            hasAssetDebit: true,
            description: `Reclassify fixed asset ${buildReclassificationTag(ENTRY_A, 1)}`,
            memo: null,
          },
        ],
      ),
    ).toBe(true);
  });

  it('scales amount bands cleanly for non-VND currencies while preserving exact VND bands', () => {
    expect(classifyCapitalizationAmountBand('1200', 'USD')).toBe('10m_to_15m');
    expect(classifyCapitalizationAmountBand('2499.99', 'USD')).toBe('15m_to_30m');
    expect(classifyCapitalizationAmountBand('2500', 'USD')).toBe('30m_to_100m');
    expect(classifyCapitalizationAmountBand('15000', 'USD')).toBe('100m_to_500m');
    expect(classifyCapitalizationAmountBand('50000', 'USD')).toBe('over_500m');

    // Exact VND zero-regression
    expect(classifyCapitalizationAmountBand('10000000', 'VND')).toBe('10m_to_15m');
    expect(classifyCapitalizationAmountBand('29999999', 'VND')).toBe('15m_to_30m');
    expect(classifyCapitalizationAmountBand('30000000', 'VND')).toBe('30m_to_100m');
    expect(classifyCapitalizationAmountBand('250000000', 'VND')).toBe('100m_to_500m');
    expect(classifyCapitalizationAmountBand('500000000', 'VND')).toBe('over_500m');
  });

  it('preserves 100% Vietnam TT133/TT99 + Circular 45 30M/10M VND zero-regression', () => {
    const report = detectCapitalizationCandidates({
      legalEntityId: LE_ID,
      regime: 'tt133',
      chartVersion: '2026.1',
      bookCurrency: 'VND',
      fromDate: '2026-06-01',
      toDate: '2026-06-30',
      lockedThrough: null,
      openFallbackDate: '2026-06-30',
      lines: [
        {
          entryId: ENTRY_A,
          lineNo: 1,
          entryDate: '2026-06-15',
          sourceType: 'finance.purchase_document',
          sourceId: DOC_A,
          invoiceNumber: '0000123',
          invoiceSeries: '1C26TAA',
          partyId: PARTY_A,
          partyName: 'Công ty TNHH Thiết Bị Việt',
          partyTaxCode: '0100000000',
          accountCode: '6422',
          debitAmount: '30000000',
          creditAmount: '0',
          description: 'Mua máy chủ văn phòng',
        },
        {
          entryId: ENTRY_B,
          lineNo: 1,
          entryDate: '2026-06-16',
          sourceType: 'finance.purchase_document',
          sourceId: DOC_A,
          invoiceNumber: '0000124',
          invoiceSeries: '1C26TAA',
          partyId: PARTY_A,
          partyName: 'Công ty TNHH Thiết Bị Việt',
          partyTaxCode: '0100000000',
          accountCode: '6421',
          debitAmount: '10000000',
          creditAmount: '0',
          description: 'Mua laptop nhân viên',
        },
      ],
      priorReclassifications: [],
    });

    expect(report.thresholds).toEqual({
      tscdMinVnd: CAPITALIZATION_TSCD_THRESHOLD_VND,
      prepaidMinVnd: CAPITALIZATION_PREPAID_MIN_VND,
      prepaidMaxVnd: '29999999',
    });
    expect(report.candidates).toHaveLength(2);
    expect(report.candidates[0]?.reclassificationProposal.suggestedAssetAccount).toBe('2111');
    expect(report.candidates[0]?.reclassificationProposal.input.description).toContain('TT 45/2013');
    expect(report.candidates[1]?.reclassificationProposal.suggestedAssetAccount).toBe('242');
    expect(report.candidates[1]?.reclassificationProposal.input.description).toContain('TT 96/2015');
  });

  it('keeps international policy copy while targeting active TT133 accounts for a Global USD org on fallback books', () => {
    const report = detectCapitalizationCandidates({
      legalEntityId: LE_ID,
      regime: 'tt133',
      chartVersion: '2026.1',
      bookCurrency: 'USD',
      localizationPack: 'global',
      fromDate: '2026-06-01',
      toDate: '2026-06-30',
      lockedThrough: null,
      openFallbackDate: '2026-06-30',
      language: 'en',
      lines: [
        makeGlobalLine({
          entryId: ENTRY_A,
          accountCode: '6422',
          debitAmount: '2500.50',
          description: 'Marketing consulting retainer',
        }),
        makeGlobalLine({
          entryId: ENTRY_B,
          accountCode: '6421',
          debitAmount: '1500.25',
          description: 'Annual cloud subscription 12 months',
        }),
      ],
      priorReclassifications: [],
    });

    expect(report.regime).toBe('tt133');
    expect(report.thresholds).toEqual({
      tscdMinVnd: '2500',
      prepaidMinVnd: '1000',
      prepaidMaxVnd: '2499.99',
    });
    expect(report.candidates).toHaveLength(2);

    const fixedCand = report.candidates[0]!;
    // Accounts match active TT133 chart (2111 / 6422), while copy & amounts stay international USD.
    expect(fixedCand.reclassificationProposal.suggestedAssetAccount).toBe('2111');
    expect(fixedCand.reclassificationProposal.originalExpenseAccount).toBe('6422');
    expect(fixedCand.reclassificationProposal.amount).toBe('2500.5');
    expect(fixedCand.reclassificationProposal.input.description).toContain('Reclassify fixed asset to account 2111');
    expect(fixedCand.reclassificationProposal.input.description).not.toMatch(/TT 45|Circular 45|HĐ/);
    expect(fixedCand.classification.reason).toContain('211/213');
    expect(fixedCand.classification.reason).not.toMatch(/Circular 45|30M VND|TT 45/);

    const prepaidCand = report.candidates[1]!;
    expect(prepaidCand.reclassificationProposal.suggestedAssetAccount).toBe('242');
    expect(prepaidCand.reclassificationProposal.amount).toBe('1500.25');
    expect(prepaidCand.reclassificationProposal.input.description).not.toMatch(/TT 96|Circular 96|HĐ/);
    expect(prepaidCand.classification.reason).toContain('242');
    expect(prepaidCand.classification.reason).not.toMatch(/Circular 96|TT 96/);
  });
});
