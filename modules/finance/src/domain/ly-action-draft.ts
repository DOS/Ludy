// SPDX-License-Identifier: AGPL-3.0-only
// Closed intent catalog and Tier 1 deterministic Vietnamese/English parser for Ly Action Drafts
// (Wave 68a, issue #8065). Pure, side-effect-free, works 100% with AI OFF.
// All VND amount normalization uses decimal.js via @ludy/l10n-vn (zero JS float arithmetic).
// ZERO write tools: only returns a validated LyActionDraft for human review on existing screens.
import { CURRENCY_MINOR_UNITS, vietnamToday } from '@ludy/kernel-contract';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';

export const LY_ACTION_INTENTS = [
  'prefill_cash_voucher',
  'prefill_payment_reminder',
  'open_vat_report',
  'open_month_end_hub',
  'open_expense_budgets',
  'open_intake_dropzone',
] as const;

export type LyActionIntent = (typeof LY_ACTION_INTENTS)[number];

export const LY_ACTION_TARGET_PATHS = [
  '/vouchers',
  '/payment-reminders',
  '/vat',
  '/accounting/month-end',
  '/budgets',
  '/intake',
] as const;

export type LyActionTargetPath = (typeof LY_ACTION_TARGET_PATHS)[number];

export type LyActionVoucherType = 'cash_receipt' | 'cash_payment' | 'bank_credit' | 'bank_debit';

export interface LyActionDraftPrefill {
  readonly voucherType?: LyActionVoucherType | undefined;
  readonly amount?: string | undefined;
  readonly currency?: string | undefined;
  readonly memo?: string | undefined;
  readonly date?: string | undefined;
  readonly partyQuery?: string | undefined;
  readonly partyId?: string | undefined;
  readonly partyName?: string | undefined;
  readonly period?: string | undefined;
  readonly month?: string | undefined;
}

export interface LyActionDraft {
  readonly intent: LyActionIntent;
  readonly targetPath: LyActionTargetPath;
  readonly prefill: LyActionDraftPrefill;
  readonly summaryVi: string;
  readonly summaryEn: string;
  readonly confidence: 'high' | 'medium';
  readonly source: 'deterministic' | 'ai';
}

const TARGET_PATH_BY_INTENT: Readonly<Record<LyActionIntent, LyActionTargetPath>> = Object.freeze({
  prefill_cash_voucher: '/vouchers',
  prefill_payment_reminder: '/payment-reminders',
  open_vat_report: '/vat',
  open_month_end_hub: '/accounting/month-end',
  open_expense_budgets: '/budgets',
  open_intake_dropzone: '/intake',
});

export function targetPathForLyActionIntent(intent: LyActionIntent): LyActionTargetPath {
  return TARGET_PATH_BY_INTENT[intent];
}

const MAX_PROMPT_CHARS = 600;
const MAX_MEMO_CHARS = 200;
const MAX_PARTY_QUERY_CHARS = 120;
const MAX_SUMMARY_CHARS = 240;
const MAX_VND_DIGITS = 15;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;

function normalizeDraftCurrency(currency?: string): string {
  const trimmed = currency?.trim().toUpperCase();
  return trimmed && ISO_CURRENCY_RE.test(trimmed) ? trimmed : 'VND';
}

function currencyMinorUnitsForDraft(currency: string): number {
  return CURRENCY_MINOR_UNITS[currency] ?? 2;
}

function parseNonVndNumericToken(raw: string, minor: number): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Unambiguous EN grouped decimal: "1,250.50", "1,250,000.125"
  if (/^[1-9]\d{0,2}(?:,\d{3})+\.\d+$/.test(trimmed)) {
    return trimmed.replace(/,/g, '');
  }
  // Unambiguous VI grouped decimal: "1.250,50", "1.250.000,125"
  if (/^[1-9]\d{0,2}(?:\.\d{3})+,\d+$/.test(trimmed)) {
    return trimmed.replace(/\./g, '').replace(',', '.');
  }
  // Unambiguous multi-group thousands integer (2+ groups): "1,250,000", "1.250.000"
  if (/^[1-9]\d{0,2}(?:,\d{3}){2,}$/.test(trimmed) || /^[1-9]\d{0,2}(?:\.\d{3}){2,}$/.test(trimmed)) {
    return trimmed.replace(/[.,]/g, '');
  }
  // Single separator "<whole><sep><frac>"
  const single = /^(0|[1-9]\d*)([.,])(\d+)$/.exec(trimmed);
  if (single?.[1] && single[3]) {
    const whole = single[1];
    const frac = single[3];
    if (whole === '0') {
      return `0.${frac}`;
    }
    if (frac.length === 3 && whole.length <= 3) {
      // On 3- or 4-decimal currencies (KWD, BHD, CLF), "1.250" / "1,250" is 1000x ambiguous between
      // thousands grouping and a 3-decimal fraction; fail closed rather than silently multiplying by 1000.
      if (minor >= 3) return null;
      return `${whole}${frac}`;
    }
    return `${whole}.${frac}`;
  }
  if (/^(?:0|[1-9]\d*)$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function formatDecimalAmount(value: DecimalValue, minorUnits: number): string | null {
  if (!value.isFinite() || value.lte(0) || value.gt(TEN_THOUSAND_BILLION)) {
    return null;
  }
  const rounded = value.toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP).toFixed(minorUnits);
  const wholeLen = (rounded.split('.')[0] ?? '').length;
  if (wholeLen > MAX_VND_DIGITS) return null;
  if (new Decimal(rounded).lte(0)) return null;
  return rounded;
}

function extractNonVndAmountFromPrompt(prompt: string, currency: string): ExtractedAmountResult {
  const minor = currencyMinorUnitsForDraft(currency);
  const symbolPrefix =
    currency === 'USD' ? '\\$' : currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : currency === 'JPY' ? '¥' : '';
  const codeEsc = currency.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const numPattern =
    minor === 0
      ? '(?:\\d{1,3}(?:[.,]\\d{3})+|\\d+)'
      : `(?:\\d{1,3}(?:,\\d{3})+\\.\\d{1,${minor}}|\\d{1,3}(?:\\.\\d{3})+,\\d{1,${minor}}|\\d{1,3}(?:[.,]\\d{3})+|\\d+(?:[.,]\\d{1,${minor}})?)`;
  const patterns: RegExp[] = [];
  if (symbolPrefix) {
    patterns.push(new RegExp(`(?<![\\p{L}\\p{N}.,-])(-?)${symbolPrefix}\\s*(${numPattern})(?![\\p{L}\\p{N}.,])`, 'giu'));
  }
  patterns.push(
    new RegExp(`(?<![\\p{L}\\p{N}.,-])(-?)(${numPattern})\\s*${codeEsc}(?![\\p{L}\\p{N}])`, 'giu'),
    new RegExp(`(?<![\\p{L}\\p{N}.,-])(-?)${codeEsc}\\s*(${numPattern})(?![\\p{L}\\p{N}.,])`, 'giu'),
  );
  for (const re of patterns) {
    for (const match of prompt.matchAll(re)) {
      const matchedText = match[0];
      const neg = match[1] === '-';
      const rawNum = match[2];
      if (!matchedText || !rawNum) continue;
      if (neg) return { kind: 'ambiguous_or_invalid', matchedText };
      const parsedDecimal = parseNonVndNumericToken(rawNum, minor);
      if (!parsedDecimal) return { kind: 'ambiguous_or_invalid', matchedText };
      const formatted = formatDecimalAmount(money(parsedDecimal), minor);
      return formatted
        ? { kind: 'parsed', amount: formatted, matchedText }
        : { kind: 'ambiguous_or_invalid', matchedText };
    }
  }
  // Never fall back to the VND scaled-unit parser for non-VND books (prevents "5 triệu" becoming 5,000,000 USD).
  const vndCandidate = extractAmountFromPrompt(prompt);
  if (vndCandidate.kind !== 'none') {
    return { kind: 'ambiguous_or_invalid', matchedText: vndCandidate.matchedText };
  }
  return { kind: 'none' };
}

const TEN_THOUSAND_BILLION = money('999999999999999');
const THOUSAND = money('1000');
const MILLION = money('1000000');
const BILLION = money('1000000000');

function stripDiacritics(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, (ch) => (ch === 'đ' ? 'd' : 'D'));
}

function cleanText(text: string, maxLen: number): string {
  return text
    .normalize('NFC')
    .replace(/\p{Cc}|[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu, ' ')
    .replace(/[\u2014\u2013]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
    .trim();
}

function parseReferenceDate(todayIso?: string): { iso: string; year: number; month: number } {
  const fallback = vietnamToday();
  const candidate = todayIso && /^\d{4}-\d{2}-\d{2}$/.test(todayIso) ? todayIso : fallback;
  const year = Number(candidate.slice(0, 4));
  const month = Number(candidate.slice(5, 7));
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    return { iso: fallback, year: Number(fallback.slice(0, 4)), month: Number(fallback.slice(5, 7)) };
  }
  return { iso: candidate, year, month };
}

function formatWholeVnd(value: DecimalValue): string | null {
  if (!value.isFinite() || value.lte(0) || value.gt(TEN_THOUSAND_BILLION)) {
    return null;
  }
  const rounded = value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
  if (rounded.length > MAX_VND_DIGITS || !/^[1-9]\d*$/.test(rounded)) {
    return null;
  }
  return rounded;
}

type ScaledUnitKind = 'thousand' | 'million' | 'billion';

function resolveScaledUnitKind(unit: string): ScaledUnitKind {
  if (unit === 'ty' || unit === 'ti' || unit === 'bn' || unit === 'billion') {
    return 'billion';
  }
  if (unit === 'trieu' || unit === 'tr' || unit === 'million' || unit === 'm') {
    return 'million';
  }
  return 'thousand';
}

function parseScaledCoefficient(rawNum: string, scale: ScaledUnitKind): DecimalValue | null {
  // Plain integer: "500", "1200", "5"
  if (/^(?:0|[1-9]\d*)$/.test(rawNum)) {
    return money(rawNum);
  }

  // Explicit Vietnamese thousands grouping with comma decimal: "1.200,5", "1.200.000,25"
  if (/^[1-9]\d{0,2}(?:\.\d{3})+,\d{1,3}$/.test(rawNum)) {
    return money(rawNum.replace(/\./g, '').replace(',', '.'));
  }

  // Explicit English thousands grouping with dot decimal: "1,200.5", "1,200,000.25"
  if (/^[1-9]\d{0,2}(?:,\d{3})+\.\d{1,3}$/.test(rawNum)) {
    return money(rawNum.replace(/,/g, ''));
  }

  // Multi-group thousands with consistent separator (2+ groups): "1.200.000", "1,200,000"
  if (/^[1-9]\d{0,2}(?:\.\d{3}){2,}$/.test(rawNum) || /^[1-9]\d{0,2}(?:,\d{3}){2,}$/.test(rawNum)) {
    return money(rawNum.replace(/[.,]/g, ''));
  }

  // Single separator: "<whole><sep><frac>"
  const single = /^(0|[1-9]\d*)([.,])(\d+)$/.exec(rawNum);
  if (!single?.[1] || !single[3]) return null;
  const whole = single[1];
  const frac = single[3];

  // 1 or 2 digits after a single separator is unambiguously a decimal fraction
  // ("1,5tr", "1.5tr", "1,2tr", "2,5 triệu", "1.25tr", "1.5k").
  if (frac.length === 1 || frac.length === 2) {
    return money(`${whole}.${frac}`);
  }

  // Exactly 3 digits after a single separator:
  // - Leading zero ("0.500k", "0.125 triệu") cannot be a thousands group, so it is a decimal fraction.
  // - On thousand-scale units ("1.200k", "1,200k", "1.500 nghìn", "12.500k"), VND has no sub-dong
  //   precision, so 1-3 leading digits + separator + 3 digits is Vietnamese thousands grouping.
  // - On million/billion-scale units ("1.200 triệu", "12.345 triệu", "1.200 tỷ"), a single separator
  //   followed by 3 digits is 1000x ambiguous between VN thousands grouping and EN 3-place decimal,
  //   so fail cleanly instead of silently producing a wrong amount.
  if (frac.length === 3) {
    if (whole === '0') {
      return money(`0.${frac}`);
    }
    if (scale === 'thousand' && whole.length <= 3) {
      return money(`${whole}${frac}`);
    }
    return null;
  }

  // 4-6 digits after a single separator cannot be a thousands group; allow it only for
  // million/billion scales where the scaled value is an exact whole VND (e.g. "0,0005 tỷ" -> "500000").
  if (frac.length >= 4 && frac.length <= 6 && scale !== 'thousand') {
    const candidate = money(`${whole}.${frac}`);
    const multiplier = scale === 'billion' ? BILLION : MILLION;
    if (candidate.times(multiplier).isInteger()) {
      return candidate;
    }
  }

  return null;
}

/**
 * Parses a Vietnamese or English VND amount expression strictly with decimal.js.
 * Examples:
 * - "5 triệu" / "5tr" -> "5000000"
 * - "2.5tr" / "2,5 triệu" / "1,5tr" / "2tr5" -> "2500000" / "1500000"
 * - "500k" / "500 nghìn" / "500 ngàn" -> "500000"
 * - "1.200k" / "1,200k" / "1.500 nghìn" -> "1200000" / "1500000"
 * - "1.2 tỷ" -> "1200000000"
 * - "1.200.000" / "5.000.000" / "5,000,000đ" / "500000đ" -> "1200000" / "5000000" / "500000"
 */
export function parseVndAmountToken(raw: string): string | null {
  const cleaned = raw.trim().replace(/\s+/g, ' ');
  if (!cleaned || cleaned.startsWith('-')) return null;

  const folded = stripDiacritics(cleaned).toLowerCase();

  // Vietnamese colloquial compact shorthand: "2tr5" => 2.5 million, "1ty2" => 1.2 billion.
  const compactTr = /^(0|[1-9]\d{0,5})\s*tr(?:ieu)?\s*(\d{1,3})$/.exec(folded);
  if (compactTr?.[1] && compactTr[2]) {
    const decimalStr = `${compactTr[1]}.${compactTr[2]}`;
    return formatWholeVnd(money(decimalStr).times(MILLION));
  }

  const compactTy = /^(0|[1-9]\d{0,3})\s*t[yi]\s*(\d{1,3})$/.exec(folded);
  if (compactTy?.[1] && compactTy[2]) {
    const decimalStr = `${compactTy[1]}.${compactTy[2]}`;
    return formatWholeVnd(money(decimalStr).times(BILLION));
  }

  // Scaled units: tỷ/ty/bn/billion, triệu/tr/m/million, nghìn/ngàn/k/thousand.
  const scaled =
    /^([0-9][0-9.,]*)\s*(ty|ti|bn|billion|trieu|tr|million|m|nghin|ngan|thousand|k)(?:\s*(?:dong|vnd|d|₫))?$/.exec(
      folded,
    );
  if (scaled?.[1] && scaled[2]) {
    const scale = resolveScaledUnitKind(scaled[2]);
    const base = parseScaledCoefficient(scaled[1], scale);
    if (!base) return null;
    if (scale === 'billion') {
      return formatWholeVnd(base.times(BILLION));
    }
    if (scale === 'million') {
      return formatWholeVnd(base.times(MILLION));
    }
    return formatWholeVnd(base.times(THOUSAND));
  }

  // Grouped whole numbers with consistent separator ("1.200.000", "5,000,000") or plain digits with optional VND suffix.
  const plainMatch =
    /^([1-9]\d{0,2}(?:\.\d{3})+|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d{3,14})(?:\s*(?:dong|vnd|d|₫))?$/.exec(folded);
  if (plainMatch?.[1]) {
    const digitsOnly = plainMatch[1].replace(/[.,]/g, '');
    return formatWholeVnd(money(digitsOnly));
  }

  return null;
}

type ExtractedAmountResult =
  | { readonly kind: 'parsed'; readonly amount: string; readonly matchedText: string }
  | { readonly kind: 'ambiguous_or_invalid'; readonly matchedText: string }
  | { readonly kind: 'none' };

const SCALED_UNIT_PATTERN =
  '(?:t[yỷỉi]|bn|billion|tri[eệ]u|tr|million|ngh[iì]n|ng[aà]n|thousand|[km])';
const CURRENCY_SUFFIX_PATTERN = '(?:đ[oồ]ng|dong|vn[dđ]|đ|₫)';

// Captures each complete numeric expression (sign, separators, unit, currency suffix) atomically so
// malformed or ambiguous tokens ("-500k", "1.2.3k", "1.200 triệu", "1.200,000") are never partially
// matched as a smaller substring or silently downgraded to a wrong 1000x amount.
const AMOUNT_CANDIDATE_RE = new RegExp(
  `(?<![\\p{L}\\p{N}.,-])(?:` +
    `(?<compact>-?\\d+\\s*(?:tr(?:i[eệ]u)?|t[yỷỉi])\\s*\\d+)(?![\\p{L}\\p{N}/])(?![.,]\\d)(?![.,]{2})` +
    `|` +
    `(?<num>-?\\d+(?:[.,]\\d+)*)(?:\\s*(?<unit>${SCALED_UNIT_PATTERN}))?(?:\\s*(?<currency>${CURRENCY_SUFFIX_PATTERN}))?(?![\\p{L}\\p{N}])(?![.,]\\d)(?![.,]{2})` +
    `)`,
  'giu',
);

function extractAmountFromPrompt(prompt: string): ExtractedAmountResult {
  const scaledCandidates: string[] = [];
  const currencyCandidates: string[] = [];
  const groupedCandidates: string[] = [];

  for (const match of prompt.matchAll(AMOUNT_CANDIDATE_RE)) {
    const matchedText = match[0];
    const groups = match.groups;
    if (!matchedText || !groups) continue;

    if (groups.compact || groups.unit) {
      scaledCandidates.push(matchedText);
      continue;
    }
    if (groups.currency) {
      currencyCandidates.push(matchedText);
      continue;
    }
    if (groups.num && /[.,]/.test(groups.num)) {
      groupedCandidates.push(matchedText);
    }
  }

  // Evaluate only the primary scaled candidate: if it is ambiguous or malformed (e.g.
  // "1.200 triệu, đã cọc 500k"), fail cleanly instead of substituting a secondary amount.
  if (scaledCandidates.length > 0) {
    const primary = scaledCandidates[0]!;
    const parsed = parseVndAmountToken(primary);
    return parsed
      ? { kind: 'parsed', amount: parsed, matchedText: primary }
      : { kind: 'ambiguous_or_invalid', matchedText: primary };
  }

  // Same fail-closed guard for explicit currency-suffixed candidates (e.g. "-500.000đ hóa đơn 1.200").
  if (currencyCandidates.length > 0) {
    const primary = currencyCandidates[0]!;
    const parsed = parseVndAmountToken(primary);
    return parsed
      ? { kind: 'parsed', amount: parsed, matchedText: primary }
      : { kind: 'ambiguous_or_invalid', matchedText: primary };
  }

  for (const candidate of groupedCandidates) {
    const parsed = parseVndAmountToken(candidate);
    if (parsed) {
      return { kind: 'parsed', amount: parsed, matchedText: candidate };
    }
  }

  return { kind: 'none' };
}

function parseMonthOrQuarter(
  folded: string,
  ref: { year: number; month: number },
): { period?: string; month?: string } {
  // Explicit YYYY-Qn
  const isoQuarter = /\b(20\d{2})-q([1-4])\b/i.exec(folded);
  if (isoQuarter?.[1] && isoQuarter[2]) {
    return { period: `${isoQuarter[1]}-Q${isoQuarter[2]}` };
  }

  // Explicit YYYY-MM
  const isoMonth = /\b(20\d{2})-(0[1-9]|1[0-2])\b/.exec(folded);
  if (isoMonth?.[1] && isoMonth[2]) {
    const m = `${isoMonth[1]}-${isoMonth[2]}`;
    return { period: m, month: m };
  }

  // "quý 4", "quy 4 nam 2026", "q4 2026", "q4/2026"
  const quarterMatch = /\b(?:quy|q)\s*([1-4])(?:\s*(?:nam|\/|-)?\s*(20\d{2}))?\b/i.exec(folded);
  if (quarterMatch?.[1]) {
    const year = quarterMatch[2] ? Number(quarterMatch[2]) : ref.year;
    return { period: `${year}-Q${quarterMatch[1]}` };
  }

  // "quý trước" / "last quarter"
  if (/\b(?:quy\s+truoc|last\s+quarter|previous\s+quarter)\b/.test(folded)) {
    const currentQuarter = Math.ceil(ref.month / 3);
    const prevQuarter = currentQuarter === 1 ? 4 : currentQuarter - 1;
    const prevYear = currentQuarter === 1 ? ref.year - 1 : ref.year;
    return { period: `${prevYear}-Q${prevQuarter}` };
  }

  // "tháng 11", "thang 11/2026", "thang 11 nam 2026", "month 11"
  const monthMatch = /\b(?:thang|month)\s*(0?[1-9]|1[0-2])(?:\s*(?:nam|\/|-)?\s*(20\d{2}))?\b/i.exec(folded);
  if (monthMatch?.[1]) {
    const mNum = Number(monthMatch[1]);
    const year = monthMatch[2] ? Number(monthMatch[2]) : ref.year;
    const m = `${year}-${String(mNum).padStart(2, '0')}`;
    return { period: m, month: m };
  }

  // "tháng trước" / "last month"
  if (/\b(?:thang\s+truoc|last\s+month|previous\s+month)\b/.test(folded)) {
    const prevMonth = ref.month === 1 ? 12 : ref.month - 1;
    const prevYear = ref.month === 1 ? ref.year - 1 : ref.year;
    const m = `${prevYear}-${String(prevMonth).padStart(2, '0')}`;
    return { period: m, month: m };
  }

  // "tháng này" / "this month"
  if (/\b(?:thang\s+nay|this\s+month)\b/.test(folded)) {
    const m = `${ref.year}-${String(ref.month).padStart(2, '0')}`;
    return { period: m, month: m };
  }

  return {};
}

function extractVoucherMemo(rawPrompt: string, matchedAmountText?: string): string | undefined {
  let working = rawPrompt;
  if (matchedAmountText) {
    working = working.replace(matchedAmountText, ' ');
  }
  working = working
    .replace(
      /^(?:hãy\s+|hay\s+|giúp\s+(?:tôi\s+|mình\s+)?|giup\s+(?:toi\s+|minh\s+)?|vui\s+lòng\s+|vui\s+long\s+|please\s+|ly\s+)?(?:tạo|tao|lập|lap|viết|viet|ghi|mở|mo|create|draft|prepare|new|make|record)?\s*(?:phiếu\s+chi|phieu\s+chi|phiếu\s+thu|phieu\s+thu|báo\s+nợ|bao\s+no|báo\s+có|bao\s+co|ủy\s+nhiệm\s+chi|uy\s+nhiem\s+chi|cash\s+payment(?:\s+voucher)?|cash\s+receipt(?:\s+voucher)?|payment\s+voucher|receipt\s+voucher|bank\s+debit|bank\s+credit|chi\s+tiền\s+mặt|chi\s+tien\s+mat|thu\s+tiền\s+mặt|thu\s+tien\s+mat|chi|thu)(?=$|[\s,:;!?.-])/iu,
      ' ',
    )
    .replace(/^\s*(?:số\s+tiền|so\s+tien|với\s+số\s+tiền|voi\s+so\s+tien|amount|for|of)(?=$|[\s,:;!?.-])/iu, ' ')
    .replace(/^[\s,:;-]+/, '')
    .replace(/[\s.?!]+$/, '');

  const memo = cleanText(working, MAX_MEMO_CHARS);
  return memo.length >= 2 ? memo : undefined;
}

function extractReminderPartyQuery(rawPrompt: string): string | undefined {
  const stripped = rawPrompt
    .replace(
      /^(?:hãy\s+|hay\s+|giúp\s+(?:tôi\s+|mình\s+)?|giup\s+(?:toi\s+|minh\s+)?|please\s+|ly\s+)?(?:gửi|gui|soạn|soan|tạo|tao|lập|lap|send|draft|prepare|create)?\s*(?:nhắc\s+nợ|nhac\s+no|nhắc\s+thanh\s+toán|nhac\s+thanh\s+toan|đòi\s+nợ|doi\s+no|payment\s+reminder|overdue\s+reminder|remind\s+customer|remind)(?=$|[\s,:;!?.-])/iu,
      ' ',
    )
    .replace(/^\s*(?:cho|khách\s+hàng|khach\s+hang|khách|khach|to|for|customer)(?=$|[\s,:;!?.-])/iu, ' ')
    .replace(/^[\s,:;-]+/, '')
    .replace(/[\s.?!]+$/, '');

  const partyQuery = cleanText(stripped, MAX_PARTY_QUERY_CHARS);
  return partyQuery.length >= 2 ? partyQuery : undefined;
}

function clampSummary(text: string): string {
  const cleaned = text.trim();
  if (cleaned.length <= MAX_SUMMARY_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_SUMMARY_CHARS - 3).trimEnd()}...`;
}

export function buildLyActionDraftSummaries(
  intent: LyActionIntent,
  prefill: LyActionDraftPrefill,
): { readonly summaryVi: string; readonly summaryEn: string } {
  switch (intent) {
    case 'prefill_cash_voucher': {
      const viType =
        prefill.voucherType === 'cash_receipt'
          ? 'Phiếu thu tiền mặt'
          : prefill.voucherType === 'bank_credit'
            ? 'Báo Có ngân hàng'
            : prefill.voucherType === 'bank_debit'
              ? 'Báo Nợ ngân hàng'
              : 'Phiếu chi tiền mặt';
      const enType =
        prefill.voucherType === 'cash_receipt'
          ? 'Cash receipt voucher'
          : prefill.voucherType === 'bank_credit'
            ? 'Bank credit voucher'
            : prefill.voucherType === 'bank_debit'
              ? 'Bank debit voucher'
              : 'Cash payment voucher';
      const memoSnippet = prefill.memo ? prefill.memo.slice(0, 120).trim() : '';
      const memoPartVi = memoSnippet ? ` (${memoSnippet})` : '';
      const memoPartEn = memoSnippet ? ` (${memoSnippet})` : '';
      return {
        summaryVi: clampSummary(`Chuẩn bị bản nháp ${viType}${memoPartVi} để bạn kiểm tra và gửi duyệt.`),
        summaryEn: clampSummary(`Prepared a draft ${enType}${memoPartEn} for your review and confirmation.`),
      };
    }
    case 'prefill_payment_reminder': {
      const target = (prefill.partyName ?? prefill.partyQuery)?.slice(0, 120).trim();
      return {
        summaryVi: clampSummary(
          target
            ? `Mở màn hình nhắc thu nợ cho ${target} để bạn kiểm tra nội dung trước khi gửi.`
            : 'Mở màn hình nhắc thu nợ để bạn chọn khách hàng và kiểm tra trước khi gửi.',
        ),
        summaryEn: clampSummary(
          target
            ? `Open payment reminders for ${target} so you can review the message before sending.`
            : 'Open payment reminders to review overdue customers before sending.',
        ),
      };
    }
    case 'open_vat_report': {
      const period = prefill.period;
      return {
        summaryVi: period
          ? `Mở bảng kê và tờ khai thuế GTGT (VAT) kỳ ${period} để kiểm tra đối chiếu.`
          : 'Mở màn hình bảng kê và tờ khai thuế GTGT (VAT) để kiểm tra đối chiếu.',
        summaryEn: period
          ? `Open the VAT report and return worksheet for period ${period}.`
          : 'Open the VAT report and return worksheet.',
      };
    }
    case 'open_month_end_hub': {
      const month = prefill.month;
      return {
        summaryVi: month
          ? `Mở trung tâm chốt sổ tháng ${month} để rà soát danh sách công việc khóa sổ.`
          : 'Mở trung tâm chốt sổ tháng để rà soát danh sách công việc khóa sổ.',
        summaryEn: month
          ? `Open the Month-End Close Hub for ${month} to review close tasks.`
          : 'Open the Month-End Close Hub to review close tasks.',
      };
    }
    case 'open_expense_budgets': {
      const month = prefill.month;
      return {
        summaryVi: month
          ? `Mở ngân sách chi phí tháng ${month} để theo dõi hạn mức và chênh lệch.`
          : 'Mở màn hình ngân sách chi phí để theo dõi hạn mức và chênh lệch.',
        summaryEn: month
          ? `Open expense budgets for ${month} to review limits and variance.`
          : 'Open expense budgets to review limits and variance.',
      };
    }
    case 'open_intake_dropzone':
      return {
        summaryVi: 'Mở khu vực tải lên và phân loại chứng từ để bạn thả hóa đơn, sao kê hoặc biên lai.',
        summaryEn: 'Open the document intake dropzone to upload invoices, statements, or receipts.',
      };
  }
}

function isAnalyticalQuestion(prompt: string, folded: string): boolean {
  if (prompt.endsWith('?')) return true;
  return /\b(?:bao\s+nhieu|muc\s+nao|tai\s+sao|vi\s+sao|nhu\s+the\s+nao|how\s+much|how\s+many|what\s+is|what\s+are|which\s+|why\s+)\b/.test(
    folded,
  );
}

/**
 * Tier 1 deterministic natural-language action draft parser (Vietnamese & English).
 * Works 100% with AI OFF. Returns null when the prompt is not a recognized quick action
 * (allowing Tier 2 metered AI fallback or normal Ly Ops read-only Q&A).
 */
export function parseLyActionDraftDeterministic(
  rawPrompt: string,
  todayIso?: string,
  currency: string = 'VND',
): LyActionDraft | null {
  const prompt = cleanText(rawPrompt, MAX_PROMPT_CHARS);
  if (prompt.length < 3) return null;

  const bookCurrency = normalizeDraftCurrency(currency);
  const folded = stripDiacritics(prompt).toLowerCase();
  if (isAnalyticalQuestion(prompt, folded)) return null;
  const ref = parseReferenceDate(todayIso);

  // 1. Cash / bank voucher draft: "tạo phiếu chi 5 triệu trả tiền điện", "phiếu thu 2.5tr tiền hàng", "chi 500k ...", "cash payment $1,250.50 ..."
  const isBankDebit = /\b(?:bao\s+no|uy\s+nhiem\s+chi|bank\s+debit)\b/.test(folded);
  const isBankCredit = /\b(?:bao\s+co|bank\s+credit)\b/.test(folded);
  const isExplicitCashReceipt = /\b(?:phieu\s+thu|thu\s+tien\s+mat|cash\s+receipt|receipt\s+voucher)\b/.test(folded);
  const isExplicitCashPayment = /\b(?:phieu\s+chi|chi\s+tien\s+mat|cash\s+payment|payment\s+voucher|expense\s+voucher)\b/.test(folded);
  const amountResult =
    bookCurrency === 'VND'
      ? extractAmountFromPrompt(prompt)
      : extractNonVndAmountFromPrompt(prompt, bookCurrency);
  const extractedAmount = amountResult.kind === 'parsed' ? amountResult : null;
  const hasExplicitAmountCandidate = amountResult.kind !== 'none';
  const isVerbCashPayment = !isExplicitCashReceipt && !isBankCredit && /^(?:chi|tra)\s+-?\d/.test(folded);
  const isVerbCashReceipt = !isExplicitCashPayment && !isBankDebit && /^thu\s+-?\d/.test(folded);

  if (
    isBankDebit ||
    isBankCredit ||
    isExplicitCashReceipt ||
    isExplicitCashPayment ||
    (hasExplicitAmountCandidate && (isVerbCashPayment || isVerbCashReceipt))
  ) {
    const voucherType: LyActionVoucherType = isBankDebit
      ? 'bank_debit'
      : isBankCredit
        ? 'bank_credit'
        : isExplicitCashReceipt || isVerbCashReceipt
          ? 'cash_receipt'
          : 'cash_payment';
    const memo = extractVoucherMemo(prompt, extractedAmount?.matchedText);
    const prefill: LyActionDraftPrefill = {
      voucherType,
      ...(extractedAmount ? { amount: extractedAmount.amount, currency: bookCurrency } : {}),
      ...(memo ? { memo } : {}),
      date: ref.iso,
    };
    const summaries = buildLyActionDraftSummaries('prefill_cash_voucher', prefill);
    return {
      intent: 'prefill_cash_voucher',
      targetPath: targetPathForLyActionIntent('prefill_cash_voucher'),
      prefill,
      summaryVi: summaries.summaryVi,
      summaryEn: summaries.summaryEn,
      confidence:
        extractedAmount ||
        (amountResult.kind !== 'ambiguous_or_invalid' &&
          (isExplicitCashPayment || isExplicitCashReceipt || isBankDebit || isBankCredit))
          ? 'high'
          : 'medium',
      source: 'deterministic',
    };
  }

  // 2. Payment reminder draft: "nhắc nợ công ty ABC", "gửi nhắc thanh toán"
  if (
    /\b(?:nhac\s+no|nhac\s+thanh\s+toan|doi\s+no|payment\s+reminder|overdue\s+reminder|remind\s+customer)\b/.test(folded)
  ) {
    const partyQuery = extractReminderPartyQuery(prompt);
    const prefill: LyActionDraftPrefill = partyQuery ? { partyQuery } : {};
    const summaries = buildLyActionDraftSummaries('prefill_payment_reminder', prefill);
    return {
      intent: 'prefill_payment_reminder',
      targetPath: targetPathForLyActionIntent('prefill_payment_reminder'),
      prefill,
      summaryVi: summaries.summaryVi,
      summaryEn: summaries.summaryEn,
      confidence: 'high',
      source: 'deterministic',
    };
  }

  // 3. VAT report / return: "bảng kê VAT quý 4", "tờ khai thuế GTGT tháng 11"
  if (
    /\b(?:bang\s+ke\s+vat|bang\s+ke\s+thue|to\s+khai\s+(?:thue\s+)?(?:gtgt|vat)|bao\s+cao\s+(?:thue\s+)?(?:gtgt|vat)|vat\s+report|vat\s+return|thue\s+gtgt)\b/.test(
      folded,
    )
  ) {
    const parsedTime = parseMonthOrQuarter(folded, ref);
    const prefill: LyActionDraftPrefill = parsedTime.period ? { period: parsedTime.period } : {};
    const summaries = buildLyActionDraftSummaries('open_vat_report', prefill);
    return {
      intent: 'open_vat_report',
      targetPath: targetPathForLyActionIntent('open_vat_report'),
      prefill,
      summaryVi: summaries.summaryVi,
      summaryEn: summaries.summaryEn,
      confidence: 'high',
      source: 'deterministic',
    };
  }

  // 4. Month-end close hub: "chốt sổ tháng 11", "khóa sổ"
  if (/\b(?:chot\s+so|khoa\s+so|dong\s+so|month[- ]?end|month\s+close|close\s+month)\b/.test(folded)) {
    const parsedTime = parseMonthOrQuarter(folded, ref);
    const prefill: LyActionDraftPrefill = parsedTime.month ? { month: parsedTime.month } : {};
    const summaries = buildLyActionDraftSummaries('open_month_end_hub', prefill);
    return {
      intent: 'open_month_end_hub',
      targetPath: targetPathForLyActionIntent('open_month_end_hub'),
      prefill,
      summaryVi: summaries.summaryVi,
      summaryEn: summaries.summaryEn,
      confidence: 'high',
      source: 'deterministic',
    };
  }

  // 5. Expense budgets: "ngân sách chi phí", "expense budgets"
  if (/\b(?:ngan\s+sach(?:\s+chi\s+phi)?|dinh\s+muc\s+chi\s+phi|expense\s+budgets?|budgets?)\b/.test(folded)) {
    const parsedTime = parseMonthOrQuarter(folded, ref);
    const prefill: LyActionDraftPrefill = parsedTime.month ? { month: parsedTime.month } : {};
    const summaries = buildLyActionDraftSummaries('open_expense_budgets', prefill);
    return {
      intent: 'open_expense_budgets',
      targetPath: targetPathForLyActionIntent('open_expense_budgets'),
      prefill,
      summaryVi: summaries.summaryVi,
      summaryEn: summaries.summaryEn,
      confidence: 'high',
      source: 'deterministic',
    };
  }

  // 6. Intake dropzone: "tải hóa đơn", "nhập chứng từ", "upload invoice"
  if (
    /\b(?:tai\s+hoa\s+don|nhap\s+chung\s+tu|tai\s+chung\s+tu|upload\s+(?:invoice|invoices|document|documents|receipt|receipts)|intake\s+dropzone|dropzone)\b/.test(
      folded,
    )
  ) {
    const prefill: LyActionDraftPrefill = {};
    const summaries = buildLyActionDraftSummaries('open_intake_dropzone', prefill);
    return {
      intent: 'open_intake_dropzone',
      targetPath: targetPathForLyActionIntent('open_intake_dropzone'),
      prefill,
      summaryVi: summaries.summaryVi,
      summaryEn: summaries.summaryEn,
      confidence: 'high',
      source: 'deterministic',
    };
  }

  return null;
}
