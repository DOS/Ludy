// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic tax/GL and MoM/YoY variance explanation memo composer (Wave 39-3, Refs #13831).
// Adapted from An Nhan's variance-memo pattern to Ludy's decimal.js conventions:
// - All monetary arithmetic goes through decimal.js via @ludy/l10n-vn (zero JS float math).
// - Respects #13707 empty-org `no_data` semantics (never fabricates variances on empty books).
// - Draft-only: produces structured items and bilingual (VI/EN) memo text; never writes to DB.
import { createHash } from 'node:crypto';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import { canonical } from './money.ts';

const VarianceDecimal = Decimal.clone({ precision: 36, rounding: Decimal.ROUND_HALF_UP });

export const DEFAULT_VARIANCE_MATERIAL_DELTA_VND = '5000000';
export const DEFAULT_VARIANCE_MATERIAL_PCT = '10';
export const DEFAULT_VARIANCE_MODERATE_DELTA_VND = '100000';
export const DEFAULT_VARIANCE_MAX_FLUX_ITEMS = 8;

export const VARIANCE_MEMO_CATEGORIES = [
  'vat_input',
  'vat_output',
  'revenue',
  'pit',
  'cit',
  'bank_cash',
  'flux_mom',
  'flux_yoy',
] as const;
export type VarianceMemoCategory = (typeof VARIANCE_MEMO_CATEGORIES)[number];

export const VARIANCE_MEMO_MATERIALITIES = [
  'material',
  'moderate',
  'aligned',
  'missing_source',
  'zero_baseline',
] as const;
export type VarianceMemoMateriality = (typeof VARIANCE_MEMO_MATERIALITIES)[number];

export const VARIANCE_MEMO_SOURCE_STATUSES = [
  'compared',
  'missing_source',
  'zero_baseline',
] as const;
export type VarianceMemoSourceStatus = (typeof VARIANCE_MEMO_SOURCE_STATUSES)[number];

export interface VarianceMemoSourcesPresent {
  readonly hasJournalEntries: boolean;
  readonly hasVatReturn: boolean;
  readonly hasBankStatement: boolean;
  readonly hasPitData: boolean;
  readonly hasCitData: boolean;
  readonly citApplicable?: boolean;
  readonly hasPriorMonth: boolean;
  readonly hasPriorYear: boolean;
}

export interface VarianceMemoBankAccountItem {
  readonly bankAccount: string;
  readonly statementBalance: string;
  readonly ledgerBalance: string;
}

export interface VarianceMemoTaxGlInput {
  readonly inputVatReturn: string | null;
  readonly inputVatLedger133: string | null;
  readonly outputVatReturn: string | null;
  readonly outputVatLedger3331: string | null;
  readonly revenueVatReturn: string | null;
  readonly revenueLedger511: string | null;
  readonly pitWithheldReturn: string | null;
  readonly pitLedger3335: string | null;
  readonly citEstimatedPayable: string | null;
  readonly citLedger3334: string | null;
  readonly bankStatementEnding: string | null;
  readonly bankLedger112Closing: string | null;
  readonly bankAccounts?: readonly VarianceMemoBankAccountItem[];
}

export interface VarianceMemoFluxInput {
  readonly key: string;
  readonly kind: 'mom' | 'yoy';
  readonly labelVi: string;
  readonly labelEn: string;
  readonly baselineAmount: string | null;
  readonly currentAmount: string | null;
}

export interface VarianceMemoThresholds {
  readonly materialDeltaAmount?: string;
  readonly materialDeltaPct?: string;
  readonly moderateDeltaAmount?: string;
}

export interface VarianceMemoItem {
  readonly id: string;
  readonly category: VarianceMemoCategory;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly taxOrBaselineAmount: string | null;
  readonly glOrCurrentAmount: string | null;
  readonly deltaAmount: string | null;
  readonly deltaPct: string | null;
  readonly materiality: VarianceMemoMateriality;
  readonly sourceStatus: VarianceMemoSourceStatus;
  readonly noteVi: string;
  readonly noteEn: string;
}

export interface VarianceMemoMissingSource {
  readonly key: string;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly reasonVi: string;
  readonly reasonEn: string;
}

export interface VarianceMemoCounts {
  readonly material: number;
  readonly moderate: number;
  readonly aligned: number;
  readonly zeroBaseline: number;
  readonly missingSource: number;
  readonly total: number;
}

export interface VarianceMemoResult {
  readonly period: string;
  readonly legalEntityId: string;
  readonly currency: string;
  readonly status: 'ok' | 'no_data';
  readonly hasData: boolean;
  readonly source: 'deterministic';
  readonly headlineVi: string;
  readonly headlineEn: string;
  readonly summaryVi: string;
  readonly summaryEn: string;
  readonly items: readonly VarianceMemoItem[];
  readonly taxGlItems: readonly VarianceMemoItem[];
  readonly fluxItems: readonly VarianceMemoItem[];
  readonly missingSources: readonly VarianceMemoMissingSource[];
  readonly counts: VarianceMemoCounts;
  readonly textVi: string;
  readonly textEn: string;
  readonly markdownVi: string;
  readonly markdownEn: string;
  readonly allowedNumericTokens: readonly string[];
  readonly payloadSha256: string;
}

export interface BuildVarianceMemoInput {
  readonly period: string;
  readonly legalEntityId: string;
  readonly currency?: string;
  readonly entityName?: string;
  readonly sourcesPresent: VarianceMemoSourcesPresent;
  readonly taxGl: VarianceMemoTaxGlInput;
  readonly flux?: readonly VarianceMemoFluxInput[];
  readonly thresholds?: VarianceMemoThresholds;
}

function toDec(value: string): DecimalValue {
  return new VarianceDecimal(money(value.trim()).toFixed());
}

function normOrNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return canonical(toDec(trimmed));
}

function sanitizeText(raw: string, maxLen = 200): string {
  return raw
    .replace(/\p{Cc}/gu, ' ')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function formatAmountPlain(raw: string, currency = 'VND', locale: 'vi' | 'en' = 'vi'): string {
  const code = currency.trim().toUpperCase() || 'VND';
  const canon = canonical(toDec(raw));
  const negative = canon.startsWith('-');
  const unsigned = negative ? canon.slice(1) : canon;
  const [intPart = '0', fracPart] = unsigned.split('.');
  const thousandsSep = locale === 'vi' ? '.' : ',';
  const decSep = locale === 'vi' ? ',' : '.';
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, thousandsSep);
  const signed = negative ? `-${grouped}` : grouped;
  return fracPart ? `${signed}${decSep}${fracPart} ${code}` : `${signed} ${code}`;
}

function formatSignedDelta(raw: string, currency: string, locale: 'vi' | 'en'): string {
  const d = toDec(raw);
  const formatted = formatAmountPlain(canonical(d), currency, locale);
  if (d.isPositive() && !d.isZero()) return `+${formatted}`;
  return formatted;
}

function formatSignedPct(raw: string | null, locale: 'vi' | 'en'): string {
  if (raw === null) return 'N/A';
  const d = toDec(raw);
  const abs = d.abs().toFixed(2).replace(/\.?0+$/, '');
  const display = locale === 'vi' ? abs.replace('.', ',') : abs;
  if (d.isZero()) return '0%';
  return d.isPositive() ? `+${display}%` : `-${display}%`;
}

function computeDeltaAndPct(
  baseline: string | null,
  current: string | null,
  materialDelta: DecimalValue | null,
  materialPct: DecimalValue,
  moderateDelta: DecimalValue | null,
): {
  deltaAmount: string | null;
  deltaPct: string | null;
  materiality: VarianceMemoMateriality;
  sourceStatus: VarianceMemoSourceStatus;
} {
  if (baseline === null || current === null) {
    return {
      deltaAmount: null,
      deltaPct: null,
      materiality: 'missing_source',
      sourceStatus: 'missing_source',
    };
  }
  const baseDec = toDec(baseline);
  const currDec = toDec(current);
  const deltaDec = currDec.minus(baseDec);
  const absDelta = deltaDec.abs();
  const deltaAmount = canonical(deltaDec);

  if (deltaDec.isZero()) {
    return {
      deltaAmount: '0',
      deltaPct: baseDec.isZero() ? null : '0',
      materiality: 'aligned',
      sourceStatus: 'compared',
    };
  }

  if (baseDec.isZero()) {
    return {
      deltaAmount,
      deltaPct: null,
      materiality: 'zero_baseline',
      sourceStatus: 'zero_baseline',
    };
  }

  const pctDec = deltaDec.div(baseDec.abs()).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const absPct = pctDec.abs();
  const deltaPct = canonical(pctDec);

  if ((materialDelta !== null && absDelta.greaterThanOrEqualTo(materialDelta)) || absPct.greaterThanOrEqualTo(materialPct)) {
    return {
      deltaAmount,
      deltaPct,
      materiality: 'material',
      sourceStatus: 'compared',
    };
  }
  if ((moderateDelta !== null && absDelta.greaterThanOrEqualTo(moderateDelta)) || absPct.greaterThanOrEqualTo(new VarianceDecimal(2))) {
    return {
      deltaAmount,
      deltaPct,
      materiality: 'moderate',
      sourceStatus: 'compared',
    };
  }
  return {
    deltaAmount,
    deltaPct,
    materiality: 'aligned',
    sourceStatus: 'compared',
  };
}

function buildItemNotes(
  category: VarianceMemoCategory,
  materiality: VarianceMemoMateriality,
  deltaAmount: string | null,
  deltaPct: string | null,
  currency: string,
): { noteVi: string; noteEn: string } {
  if (materiality === 'missing_source') {
    return {
      noteVi: 'Chưa đủ dữ liệu nguồn để đối chiếu chỉ tiêu này.',
      noteEn: 'Missing source data required to compare this line item.',
    };
  }
  if (materiality === 'aligned') {
    return {
      noteVi: 'Số liệu khớp hoặc lệch trong phạm vi sai số chấp nhận được.',
      noteEn: 'Amounts align or fall within immaterial rounding tolerance.',
    };
  }
  if (materiality === 'zero_baseline') {
    const deltaVi = deltaAmount !== null ? formatSignedDelta(deltaAmount, currency, 'vi') : 'N/A';
    const deltaEn = deltaAmount !== null ? formatSignedDelta(deltaAmount, currency, 'en') : 'N/A';
    return {
      noteVi: `Phát sinh mới so với gốc 0 (${deltaVi}). Kế toán cần xác minh chứng từ gốc.`,
      noteEn: `New balance against a zero baseline (${deltaEn}). Accountant review is recommended.`,
    };
  }
  const deltaVi = deltaAmount !== null ? formatSignedDelta(deltaAmount, currency, 'vi') : 'N/A';
  const deltaEn = deltaAmount !== null ? formatSignedDelta(deltaAmount, currency, 'en') : 'N/A';
  const pctSuffix = deltaPct !== null ? ` (${formatSignedPct(deltaPct, 'vi')})` : '';
  const pctSuffixEn = deltaPct !== null ? ` (${formatSignedPct(deltaPct, 'en')})` : '';
  const isTaxGl = !category.startsWith('flux_');
  if (materiality === 'material') {
    return {
      noteVi: isTaxGl
        ? `Chênh lệch trọng yếu ${deltaVi}${pctSuffix} giữa tờ khai/nguồn gốc và sổ cái. Cần rà soát và giải trình trước khi khóa sổ.`
        : `Biến động trọng yếu ${deltaVi}${pctSuffix}. Nên đối chiếu chứng từ phát sinh lớn trong kỳ.`,
      noteEn: isTaxGl
        ? `Material variance of ${deltaEn}${pctSuffixEn} between source/return and GL. Review and explain before closing.`
        : `Material period shift of ${deltaEn}${pctSuffixEn}. Review key underlying transactions.`,
    };
  }
  return {
    noteVi: `Chênh lệch trung bình ${deltaVi}${pctSuffix}. Nên kiểm tra đối chiếu nhanh khi soát xét.`,
    noteEn: `Moderate variance of ${deltaEn}${pctSuffixEn}. Recommended for routine close review.`,
  };
}

function materialityRank(m: VarianceMemoMateriality): number {
  switch (m) {
    case 'material':
      return 0;
    case 'zero_baseline':
      return 1;
    case 'moderate':
      return 2;
    case 'missing_source':
      return 3;
    case 'aligned':
      return 4;
  }
}

export function buildVarianceMemo(input: BuildVarianceMemoInput): VarianceMemoResult {
  const currency = (input.currency ?? 'VND').trim().toUpperCase() || 'VND';
  const entityLabel = sanitizeText(input.entityName?.trim() || '', 120);
  const isVnd = currency === 'VND';
  const materialDelta = input.thresholds?.materialDeltaAmount
    ? toDec(input.thresholds.materialDeltaAmount)
    : isVnd
      ? toDec(DEFAULT_VARIANCE_MATERIAL_DELTA_VND)
      : null;
  const materialPct = toDec(input.thresholds?.materialDeltaPct ?? DEFAULT_VARIANCE_MATERIAL_PCT);
  const moderateDelta = input.thresholds?.moderateDeltaAmount
    ? toDec(input.thresholds.moderateDeltaAmount)
    : isVnd
      ? toDec(DEFAULT_VARIANCE_MODERATE_DELTA_VND)
      : null;
  const sp = input.sourcesPresent;

  const hasAnyData =
    sp.hasJournalEntries ||
    sp.hasVatReturn ||
    sp.hasBankStatement ||
    sp.hasPitData ||
    sp.hasCitData;

  if (!hasAnyData) {
    const headlineVi = `Chưa có dữ liệu kế toán để lập giải trình chênh lệch kỳ ${input.period}`;
    const headlineEn = `No accounting data available to compose a variance memo for ${input.period}`;
    const summaryVi =
      'Tổ chức chưa phát sinh bút toán sổ cái, tờ khai thuế hoặc sao kê ngân hàng trong kỳ này. Không có chênh lệch nào được tính toán.';
    const summaryEn =
      'No ledger entries, tax returns, or bank statements exist for this period yet. No variances were calculated.';
    const emptyCounts: VarianceMemoCounts = {
      material: 0,
      moderate: 0,
      aligned: 0,
      zeroBaseline: 0,
      missingSource: 0,
      total: 0,
    };
    const payloadSha256 = createHash('sha256')
      .update(JSON.stringify({ period: input.period, legalEntityId: input.legalEntityId.toLowerCase(), status: 'no_data' }))
      .digest('hex');

    return {
      period: input.period,
      legalEntityId: input.legalEntityId,
      currency,
      status: 'no_data',
      hasData: false,
      source: 'deterministic',
      headlineVi,
      headlineEn,
      summaryVi,
      summaryEn,
      items: [],
      taxGlItems: [],
      fluxItems: [],
      missingSources: [],
      counts: emptyCounts,
      textVi: `${headlineVi}\n${summaryVi}`,
      textEn: `${headlineEn}\n${summaryEn}`,
      markdownVi: `${headlineVi}\n\n${summaryVi}`,
      markdownEn: `${headlineEn}\n\n${summaryEn}`,
      allowedNumericTokens: [],
      payloadSha256,
    };
  }

  const missingSources: VarianceMemoMissingSource[] = [];
  if (!sp.hasJournalEntries) {
    missingSources.push({
      key: 'journal_entries',
      labelVi: 'Sổ cái kế toán',
      labelEn: 'General ledger',
      reasonVi: 'Chưa có bút toán phát sinh trong kỳ.',
      reasonEn: 'No posted journal entries found in this period.',
    });
  }
  if (!sp.hasVatReturn) {
    missingSources.push({
      key: 'vat_return',
      labelVi: 'Tờ khai thuế GTGT',
      labelEn: 'VAT return',
      reasonVi: 'Chưa có dữ liệu hóa đơn/tờ khai GTGT trong kỳ.',
      reasonEn: 'No VAT return or invoice tax activity recorded for this period.',
    });
  }
  if (!sp.hasBankStatement) {
    missingSources.push({
      key: 'bank_statement',
      labelVi: 'Sao kê ngân hàng',
      labelEn: 'Bank statement',
      reasonVi: 'Chưa nhập sao kê ngân hàng có số dư cuối kỳ.',
      reasonEn: 'No bank statement with an ending balance imported for this period.',
    });
  }
  const citApplicable = sp.citApplicable !== false;
  if (citApplicable && !sp.hasCitData) {
    missingSources.push({
      key: 'cit_data',
      labelVi: 'Thuế TNDN tạm tính (3334)',
      labelEn: 'Provisional CIT (3334)',
      reasonVi: 'Chưa có ước tính thuế TNDN cho kỳ này.',
      reasonEn: 'No provisional CIT estimate available for this period.',
    });
  }
  if (!sp.hasPriorMonth) {
    missingSources.push({
      key: 'prior_month',
      labelVi: 'Số liệu tháng trước (MoM)',
      labelEn: 'Prior month data (MoM)',
      reasonVi: 'Chưa có dữ liệu kỳ liền trước để so sánh MoM.',
      reasonEn: 'No prior month postings available for MoM comparison.',
    });
  }
  if (!sp.hasPriorYear) {
    missingSources.push({
      key: 'prior_year',
      labelVi: 'Số liệu cùng kỳ năm trước (YoY)',
      labelEn: 'Prior year data (YoY)',
      reasonVi: 'Chưa có dữ liệu cùng kỳ năm trước để so sánh YoY.',
      reasonEn: 'No prior-year postings available for YoY comparison.',
    });
  }

  const taxGlSpecs: ReadonlyArray<{
    id: string;
    category: VarianceMemoCategory;
    labelVi: string;
    labelEn: string;
    baseline: string | null;
    current: string | null;
  }> = [
    {
      id: 'vat_input_133',
      category: 'vat_input',
      labelVi: 'Thuế GTGT đầu vào (Tờ khai vs TK 133)',
      labelEn: 'Input VAT (Return vs GL 133)',
      baseline: normOrNull(input.taxGl.inputVatReturn),
      current: normOrNull(input.taxGl.inputVatLedger133),
    },
    {
      id: 'vat_output_3331',
      category: 'vat_output',
      labelVi: 'Thuế GTGT đầu ra (Tờ khai vs TK 3331)',
      labelEn: 'Output VAT (Return vs GL 3331)',
      baseline: normOrNull(input.taxGl.outputVatReturn),
      current: normOrNull(input.taxGl.outputVatLedger3331),
    },
    {
      id: 'revenue_511',
      category: 'revenue',
      labelVi: 'Doanh thu chịu thuế GTGT vs TK 511',
      labelEn: 'VAT Taxable Revenue vs GL 511',
      baseline: normOrNull(input.taxGl.revenueVatReturn),
      current: normOrNull(input.taxGl.revenueLedger511),
    },
    ...(sp.hasPitData
      ? [
          {
            id: 'pit_3335',
            category: 'pit' as VarianceMemoCategory,
            labelVi: 'Thuế TNCN phải nộp (Tờ khai vs TK 3335)',
            labelEn: 'PIT Payable (Return vs GL 3335)',
            baseline: normOrNull(input.taxGl.pitWithheldReturn),
            current: normOrNull(input.taxGl.pitLedger3335),
          },
        ]
      : []),
    ...(citApplicable
      ? [
          {
            id: 'cit_3334',
            category: 'cit' as VarianceMemoCategory,
            labelVi: 'Thuế TNDN tạm tính vs TK 3334',
            labelEn: 'Provisional CIT vs GL 3334',
            baseline: normOrNull(input.taxGl.citEstimatedPayable),
            current: normOrNull(input.taxGl.citLedger3334),
          },
        ]
      : []),
    ...(input.taxGl.bankAccounts && input.taxGl.bankAccounts.length > 0
      ? input.taxGl.bankAccounts.map((ba) => ({
          id: `bank_cash_${sanitizeText(ba.bankAccount, 32)}`,
          category: 'bank_cash' as VarianceMemoCategory,
          labelVi: `Số dư ngân hàng TK ${sanitizeText(ba.bankAccount, 32)} (Sao kê vs Sổ cái)`,
          labelEn: `Bank Balance GL ${sanitizeText(ba.bankAccount, 32)} (Statement vs GL)`,
          baseline: normOrNull(ba.statementBalance),
          current: normOrNull(ba.ledgerBalance),
        }))
      : [
          {
            id: 'bank_cash_112',
            category: 'bank_cash' as VarianceMemoCategory,
            labelVi: 'Số dư ngân hàng (Sao kê vs TK 112)',
            labelEn: 'Bank Balance (Statement vs GL 112)',
            baseline: normOrNull(input.taxGl.bankStatementEnding),
            current: normOrNull(input.taxGl.bankLedger112Closing),
          },
        ]),
  ];

  const taxGlItems: VarianceMemoItem[] = taxGlSpecs.map((spec) => {
    const calc = computeDeltaAndPct(
      spec.baseline,
      spec.current,
      materialDelta,
      materialPct,
      moderateDelta,
    );
    const notes = buildItemNotes(spec.category, calc.materiality, calc.deltaAmount, calc.deltaPct, currency);
    return {
      id: spec.id,
      category: spec.category,
      labelVi: spec.labelVi,
      labelEn: spec.labelEn,
      taxOrBaselineAmount: spec.baseline,
      glOrCurrentAmount: spec.current,
      deltaAmount: calc.deltaAmount,
      deltaPct: calc.deltaPct,
      materiality: calc.materiality,
      sourceStatus: calc.sourceStatus,
      noteVi: notes.noteVi,
      noteEn: notes.noteEn,
    };
  });

  const fluxItems: VarianceMemoItem[] = (input.flux ?? [])
    .map((f) => {
      const category: VarianceMemoCategory = f.kind === 'yoy' ? 'flux_yoy' : 'flux_mom';
      const base = normOrNull(f.baselineAmount);
      const curr = normOrNull(f.currentAmount);
      const calc = computeDeltaAndPct(base, curr, materialDelta, materialPct, moderateDelta);
      const notes = buildItemNotes(category, calc.materiality, calc.deltaAmount, calc.deltaPct, currency);
      return {
        id: `flux_${f.kind}_${sanitizeText(f.key, 64)}`,
        category,
        labelVi: sanitizeText(f.labelVi, 160),
        labelEn: sanitizeText(f.labelEn, 160),
        taxOrBaselineAmount: base,
        glOrCurrentAmount: curr,
        deltaAmount: calc.deltaAmount,
        deltaPct: calc.deltaPct,
        materiality: calc.materiality,
        sourceStatus: calc.sourceStatus,
        noteVi: notes.noteVi,
        noteEn: notes.noteEn,
      };
    })
    .sort((a, b) => {
      const rankDiff = materialityRank(a.materiality) - materialityRank(b.materiality);
      if (rankDiff !== 0) return rankDiff;
      const absA = a.deltaAmount !== null ? toDec(a.deltaAmount).abs() : new VarianceDecimal(-1);
      const absB = b.deltaAmount !== null ? toDec(b.deltaAmount).abs() : new VarianceDecimal(-1);
      return absB.comparedTo(absA);
    })
    .slice(0, DEFAULT_VARIANCE_MAX_FLUX_ITEMS);

  const items = [...taxGlItems, ...fluxItems];
  const counts: VarianceMemoCounts = {
    material: items.filter((i) => i.materiality === 'material').length,
    moderate: items.filter((i) => i.materiality === 'moderate').length,
    aligned: items.filter((i) => i.materiality === 'aligned').length,
    zeroBaseline: items.filter((i) => i.materiality === 'zero_baseline').length,
    missingSource: items.filter((i) => i.materiality === 'missing_source').length,
    total: items.length,
  };

  const subjectSuffixVi = entityLabel ? ` của ${entityLabel}` : '';
  const subjectSuffixEn = entityLabel ? ` for ${entityLabel}` : '';

  let headlineVi: string;
  let headlineEn: string;
  let summaryVi: string;
  let summaryEn: string;

  if (counts.material > 0 || counts.moderate > 0) {
    headlineVi = `Ghi nhận ${counts.material} chênh lệch trọng yếu và ${counts.moderate} chênh lệch trung bình kỳ ${input.period}`;
    headlineEn = `Detected ${counts.material} material and ${counts.moderate} moderate variances for ${input.period}`;
    summaryVi = `Tổng hợp đối chiếu thuế - sổ cái và biến động kỳ${subjectSuffixVi} (${input.period}): ${counts.aligned} chỉ tiêu khớp, ${counts.material} trọng yếu, ${counts.moderate} trung bình, ${counts.zeroBaseline} gốc 0 và ${counts.missingSource} thiếu nguồn. Cần kế toán rà soát và giải trình trước khi khóa sổ.`;
    summaryEn = `Tax-to-GL and period flux summary${subjectSuffixEn} (${input.period}): ${counts.aligned} aligned, ${counts.material} material, ${counts.moderate} moderate, ${counts.zeroBaseline} zero-baseline, and ${counts.missingSource} missing sources. Accountant review is recommended before closing.`;
  } else if (counts.zeroBaseline > 0) {
    headlineVi = `Ghi nhận ${counts.zeroBaseline} chỉ tiêu phát sinh mới so với gốc 0 kỳ ${input.period}`;
    headlineEn = `Detected ${counts.zeroBaseline} new balances against a zero baseline for ${input.period}`;
    summaryVi = `Không có chênh lệch vượt ngưỡng trên các cặp đã có số gốc, nhưng có ${counts.zeroBaseline} chỉ tiêu phát sinh mới so với gốc 0 cần xác minh chứng từ gốc.`;
    summaryEn = `No variances exceeded thresholds on established baselines, but ${counts.zeroBaseline} items appeared against a zero baseline and need supporting review.`;
  } else if (counts.missingSource > 0) {
    headlineVi = `Chưa ghi nhận chênh lệch trên các chỉ tiêu đã đủ nguồn kỳ ${input.period}`;
    headlineEn = `No variances on compared lines for ${input.period} (some sources missing)`;
    summaryVi = `Các chỉ tiêu đủ dữ liệu${subjectSuffixVi} (${input.period}) hiện khớp (${counts.aligned} chỉ tiêu). Còn ${counts.missingSource} chỉ tiêu thiếu nguồn nên chưa thể kết luận toàn diện.`;
    summaryEn = `Compared lines${subjectSuffixEn} (${input.period}) currently align (${counts.aligned} items). ${counts.missingSource} items are missing source data so full coverage is pending.`;
  } else {
    headlineVi = `Số liệu thuế, sổ cái và biến động kỳ ${input.period} khớp đầy đủ`;
    headlineEn = `Tax, GL, and period variances align for ${input.period}`;
    summaryVi = `Đã đối chiếu ${counts.total} chỉ tiêu${subjectSuffixVi} (${input.period}) và không ghi nhận chênh lệch vượt ngưỡng.`;
    summaryEn = `Reviewed ${counts.total} line items${subjectSuffixEn} (${input.period}) with no variances exceeding materiality thresholds.`;
  }

  const linesVi = [headlineVi, summaryVi];
  const linesEn = [headlineEn, summaryEn];
  const highlighted = items.filter((i) => i.materiality === 'material' || i.materiality === 'zero_baseline' || i.materiality === 'moderate');
  if (highlighted.length > 0) {
    linesVi.push('Các điểm cần lưu ý:');
    linesEn.push('Key items to review:');
    for (const item of highlighted) {
      const dVi = item.deltaAmount !== null ? formatSignedDelta(item.deltaAmount, currency, 'vi') : 'N/A';
      const dEn = item.deltaAmount !== null ? formatSignedDelta(item.deltaAmount, currency, 'en') : 'N/A';
      const pVi = item.deltaPct !== null ? ` (${formatSignedPct(item.deltaPct, 'vi')})` : '';
      const pEn = item.deltaPct !== null ? ` (${formatSignedPct(item.deltaPct, 'en')})` : '';
      linesVi.push(`- ${item.labelVi}: lệch ${dVi}${pVi}`);
      linesEn.push(`- ${item.labelEn}: delta ${dEn}${pEn}`);
    }
  }
  if (missingSources.length > 0) {
    linesVi.push('Nguồn dữ liệu còn thiếu:');
    linesEn.push('Missing sources:');
    for (const ms of missingSources) {
      linesVi.push(`- ${ms.labelVi}: ${ms.reasonVi}`);
      linesEn.push(`- ${ms.labelEn}: ${ms.reasonEn}`);
    }
  }

  const numericSet = new Set<string>();
  const recordNum = (raw: string | null) => {
    if (raw === null) return;
    const d = toDec(raw);
    numericSet.add(canonical(d));
    numericSet.add(canonical(d.abs()));
  };
  for (const item of items) {
    recordNum(item.taxOrBaselineAmount);
    recordNum(item.glOrCurrentAmount);
    recordNum(item.deltaAmount);
    recordNum(item.deltaPct);
  }
  for (const n of [counts.material, counts.moderate, counts.aligned, counts.zeroBaseline, counts.missingSource, counts.total]) {
    numericSet.add(String(n));
  }
  const allowedNumericTokens = [...numericSet].sort();

  const mdVi = [
    `BẢN GIẢI TRÌNH CHÊNH LỆCH THUẾ VÀ SỔ CÁI (${input.period})`,
    '',
    headlineVi,
    summaryVi,
    '',
    '1. Đối chiếu thuế và sổ cái:',
    ...taxGlItems.map((i) => {
      const b = i.taxOrBaselineAmount !== null ? formatAmountPlain(i.taxOrBaselineAmount, currency, 'vi') : 'Chưa có';
      const c = i.glOrCurrentAmount !== null ? formatAmountPlain(i.glOrCurrentAmount, currency, 'vi') : 'Chưa có';
      const d = i.deltaAmount !== null ? formatSignedDelta(i.deltaAmount, currency, 'vi') : 'Chưa tính được';
      return `- ${i.labelVi}: Nguồn/Tờ khai ${b} | Sổ cái ${c} | Lệch ${d}`;
    }),
    ...(fluxItems.length > 0
      ? [
          '',
          '2. Biến động MoM/YoY:',
          ...fluxItems.map((i) => {
            const d = i.deltaAmount !== null ? formatSignedDelta(i.deltaAmount, currency, 'vi') : 'Chưa tính được';
            const p = i.deltaPct !== null ? formatSignedPct(i.deltaPct, 'vi') : 'N/A';
            return `- ${i.labelVi}: Lệch ${d} (${p})`;
          }),
        ]
      : []),
  ].join('\n');

  const mdEn = [
    `TAX AND GL VARIANCE EXPLANATION MEMO (${input.period})`,
    '',
    headlineEn,
    summaryEn,
    '',
    '1. Tax vs GL reconciliation:',
    ...taxGlItems.map((i) => {
      const b = i.taxOrBaselineAmount !== null ? formatAmountPlain(i.taxOrBaselineAmount, currency, 'en') : 'Missing';
      const c = i.glOrCurrentAmount !== null ? formatAmountPlain(i.glOrCurrentAmount, currency, 'en') : 'Missing';
      const d = i.deltaAmount !== null ? formatSignedDelta(i.deltaAmount, currency, 'en') : 'N/A';
      return `- ${i.labelEn}: Return/Source ${b} | GL ${c} | Delta ${d}`;
    }),
    ...(fluxItems.length > 0
      ? [
          '',
          '2. MoM/YoY flux:',
          ...fluxItems.map((i) => {
            const d = i.deltaAmount !== null ? formatSignedDelta(i.deltaAmount, currency, 'en') : 'N/A';
            const p = i.deltaPct !== null ? formatSignedPct(i.deltaPct, 'en') : 'N/A';
            return `- ${i.labelEn}: Delta ${d} (${p})`;
          }),
        ]
      : []),
  ].join('\n');

  const payloadSha256 = createHash('sha256')
    .update(
      JSON.stringify({
        period: input.period,
        legalEntityId: input.legalEntityId.toLowerCase(),
        currency,
        status: 'ok',
        counts,
        items: items.map((i) => ({
          id: i.id,
          taxOrBaselineAmount: i.taxOrBaselineAmount,
          glOrCurrentAmount: i.glOrCurrentAmount,
          deltaAmount: i.deltaAmount,
          deltaPct: i.deltaPct,
          materiality: i.materiality,
        })),
      }),
    )
    .digest('hex');

  return {
    period: input.period,
    legalEntityId: input.legalEntityId,
    currency,
    status: 'ok',
    hasData: true,
    source: 'deterministic',
    headlineVi,
    headlineEn,
    summaryVi,
    summaryEn,
    items,
    taxGlItems,
    fluxItems,
    missingSources,
    counts,
    textVi: linesVi.join('\n'),
    textEn: linesEn.join('\n'),
    markdownVi: mdVi,
    markdownEn: mdEn,
    allowedNumericTokens,
    payloadSha256,
  };
}
