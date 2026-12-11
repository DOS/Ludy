// SPDX-License-Identifier: AGPL-3.0-only
// Closed intent catalog and Tier 1 deterministic Vietnamese/English parser for Ly Action Drafts
// (Wave 68a, issue #8065). Pure, side-effect-free, works 100% with AI OFF.
// All VND amount normalization uses decimal.js via @ludy/l10n-vn (zero JS float arithmetic).
// ZERO write tools: only returns a validated LyActionDraft for human review on existing screens.
import { Decimal } from '@ludy/l10n-vn';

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

const TEN_THOUSAND_BILLION = new Decimal('999999999999999');
const THOUSAND = new Decimal('1000');
const MILLION = new Decimal('1000000');
const BILLION = new Decimal('1000000000');

function stripDiacritics(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, (ch) => (ch === 'đ' ? 'd' : 'D'));
}

function cleanText(text: string, maxLen: number): string {
  return text
    .replace(/\p{Cc}|[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu, ' ')
    .replace(/[\u2014\u2013]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
    .trim();
}

function parseReferenceDate(todayIso?: string): { iso: string; year: number; month: number } {
  const fallback = new Date().toISOString().slice(0, 10);
  const candidate = todayIso && /^\d{4}-\d{2}-\d{2}$/.test(todayIso) ? todayIso : fallback;
  const year = Number(candidate.slice(0, 4));
  const month = Number(candidate.slice(5, 7));
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    return { iso: fallback, year: Number(fallback.slice(0, 4)), month: Number(fallback.slice(5, 7)) };
  }
  return { iso: candidate, year, month };
}

function formatWholeVnd(value: InstanceType<typeof Decimal>): string | null {
  if (!value.isFinite() || value.lte(0) || value.gt(TEN_THOUSAND_BILLION)) {
    return null;
  }
  const rounded = value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
  if (rounded.length > MAX_VND_DIGITS || !/^[1-9]\d*$/.test(rounded)) {
    return null;
  }
  return rounded;
}

/**
 * Parses a Vietnamese or English VND amount expression strictly with decimal.js.
 * Examples:
 * - "5 triệu" / "5tr" -> "5000000"
 * - "2.5tr" / "2,5 triệu" / "2tr5" -> "2500000"
 * - "500k" / "500 nghìn" / "500 ngàn" -> "500000"
 * - "1.2 tỷ" -> "1200000000"
 * - "5.000.000" / "5,000,000" / "500000đ" -> "5000000" / "500000"
 */
export function parseVndAmountToken(raw: string): string | null {
  const cleaned = raw.trim().replace(/\s+/g, ' ');
  if (!cleaned || cleaned.startsWith('-')) return null;

  const folded = stripDiacritics(cleaned).toLowerCase();

  // Vietnamese colloquial compact shorthand: "2tr5" => 2.5 million, "1ty2" => 1.2 billion.
  const compactTr = /^(\d{1,6})\s*tr(?:ieu)?\s*(\d{1,3})$/.exec(folded);
  if (compactTr?.[1] && compactTr[2]) {
    const decimalStr = `${compactTr[1]}.${compactTr[2]}`;
    return formatWholeVnd(new Decimal(decimalStr).times(MILLION));
  }

  const compactTy = /^(\d{1,4})\s*t[yi]\s*(\d{1,3})$/.exec(folded);
  if (compactTy?.[1] && compactTy[2]) {
    const decimalStr = `${compactTy[1]}.${compactTy[2]}`;
    return formatWholeVnd(new Decimal(decimalStr).times(BILLION));
  }

  // Scaled units: tỷ/ty/bn/billion, triệu/tr/m/million, nghìn/ngàn/k/thousand.
  const scaled =
    /^(\d+(?:[.,]\d{1,4})?)\s*(ty|ti|bn|billion|trieu|tr|million|m|nghin|ngan|thousand|k)(?:\s*(?:dong|vnd|d))?$/.exec(
      folded,
    );
  if (scaled?.[1] && scaled[2]) {
    const normalizedNum = scaled[1].replace(',', '.');
    const unit = scaled[2];
    const base = new Decimal(normalizedNum);
    if (unit === 'ty' || unit === 'ti' || unit === 'bn' || unit === 'billion') {
      return formatWholeVnd(base.times(BILLION));
    }
    if (unit === 'trieu' || unit === 'tr' || unit === 'million' || unit === 'm') {
      return formatWholeVnd(base.times(MILLION));
    }
    return formatWholeVnd(base.times(THOUSAND));
  }

  // Grouped whole numbers ("5.000.000", "5,000,000") or plain digits with optional VND suffix.
  const plainMatch = /^(\d{1,3}(?:[.,]\d{3})+|\d{4,15})(?:\s*(?:dong|vnd|d|₫))?$/.exec(folded);
  if (plainMatch?.[1]) {
    const digitsOnly = plainMatch[1].replace(/[.,]/g, '');
    return formatWholeVnd(new Decimal(digitsOnly));
  }

  return null;
}

interface ExtractedAmount {
  readonly amount: string;
  readonly matchedText: string;
}

const AMOUNT_SEARCH_PATTERNS: readonly RegExp[] = [
  // Colloquial compact: "2tr5", "1ty2"
  /(?<![\p{L}\p{N}])\d{1,6}\s*(?:tr(?:i[eệ]u)?|t[yỷỉ])\s*\d{1,3}(?![\p{L}\p{N}])/iu,
  // Scaled units: "5 triệu", "2.5tr", "500k", "500 nghìn", "1.2 tỷ", "2.5m"
  /(?<![\p{L}\p{N}])\d+(?:[.,]\d{1,4})?\s*(?:t[yỷỉ]|bn|billion|tri[eệ]u|tr|million|ngh[iì]n|ng[aà]n|thousand|[km])(?:\s*(?:đ[oồ]ng|dong|vn[dđ]|đ|₫))?(?![\p{L}\p{N}])/iu,
  // Grouped thousands: "5.000.000", "5,000,000đ"
  /(?<![\p{L}\p{N}])\d{1,3}(?:[.,]\d{3})+(?:\s*(?:đ[oồ]ng|dong|vn[dđ]|đ|₫))?(?![\p{L}\p{N}])/iu,
  // Plain >= 4 digits with optional currency suffix: "500000đ", "500000 vnd", "500000"
  /(?<![\p{L}\p{N}])\d{4,15}(?:\s*(?:đ[oồ]ng|dong|vn[dđ]|đ|₫))(?![\p{L}\p{N}])/iu,
];

function extractAmountFromPrompt(prompt: string): ExtractedAmount | null {
  for (const pattern of AMOUNT_SEARCH_PATTERNS) {
    const match = pattern.exec(prompt);
    if (!match?.[0]) continue;
    const parsed = parseVndAmountToken(match[0]);
    if (parsed) {
      return { amount: parsed, matchedText: match[0] };
    }
  }
  return null;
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
): LyActionDraft | null {
  const prompt = cleanText(rawPrompt, MAX_PROMPT_CHARS);
  if (prompt.length < 3) return null;

  const folded = stripDiacritics(prompt).toLowerCase();
  if (isAnalyticalQuestion(prompt, folded)) return null;
  const ref = parseReferenceDate(todayIso);

  // 1. Cash / bank voucher draft: "tạo phiếu chi 5 triệu trả tiền điện", "phiếu thu 2.5tr tiền hàng", "chi 500k ..."
  const isBankDebit = /\b(?:bao\s+no|uy\s+nhiem\s+chi|bank\s+debit)\b/.test(folded);
  const isBankCredit = /\b(?:bao\s+co|bank\s+credit)\b/.test(folded);
  const isExplicitCashReceipt = /\b(?:phieu\s+thu|thu\s+tien\s+mat|cash\s+receipt|receipt\s+voucher)\b/.test(folded);
  const isExplicitCashPayment = /\b(?:phieu\s+chi|chi\s+tien\s+mat|cash\s+payment|payment\s+voucher|expense\s+voucher)\b/.test(folded);
  const extractedAmount = extractAmountFromPrompt(prompt);
  const isVerbCashPayment = !isExplicitCashReceipt && !isBankCredit && /^(?:chi|tra)\s+\d/.test(folded);
  const isVerbCashReceipt = !isExplicitCashPayment && !isBankDebit && /^thu\s+\d/.test(folded);

  if (
    isBankDebit ||
    isBankCredit ||
    isExplicitCashReceipt ||
    isExplicitCashPayment ||
    (extractedAmount !== null && (isVerbCashPayment || isVerbCashReceipt))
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
      ...(extractedAmount ? { amount: extractedAmount.amount, currency: 'VND' } : {}),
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
      confidence: extractedAmount || isExplicitCashPayment || isExplicitCashReceipt || isBankDebit || isBankCredit ? 'high' : 'medium',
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
