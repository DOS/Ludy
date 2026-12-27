// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic matching & reminder draft helpers for Finance Document Requests (Wave 6A-1 / Wave 19-4; Refs #10430, #10429, #12643).
// Zero DB or network calls. All monetary comparisons use decimal.js (money()) - never JS floating-point numbers.
import { Decimal, money } from '@ludy/l10n-vn';
import type { DocumentRequestChannel, DocumentRequestMatchCandidate } from '@ludy/kernel-contract';
import { daysBetweenIsoDates } from './bank-match.ts';
import { CURRENCY_MINOR_UNITS } from './money.ts';

export const DOCUMENT_REQUEST_DATE_WINDOW_DAYS = 5;
export const DOCUMENT_REQUEST_EXTENDED_DATE_DAYS = 14;
export const DOCUMENT_REQUEST_NEAR_AMOUNT_VND = '50000';
export const DOCUMENT_REQUEST_NEAR_AMOUNT_PCT = '1'; // 1%
export const DOCUMENT_REQUEST_CANDIDATES_MAX = 10;

export type DocumentRequestLocale = 'vi' | 'en';

export interface RankDocumentRequestCandidatesOptions {
  bookCurrency?: string | undefined;
  locale?: DocumentRequestLocale | undefined;
  isGlobalPack?: boolean | undefined;
  limit?: number | undefined;
}

export interface BuildDeterministicReasonInput {
  fileSource: DocumentRequestMatchCandidate['fileSource'];
  amountMatch: DocumentRequestMatchCandidate['amountMatch'];
  amountVariance: string;
  daysDiff: number;
  dateMatch: boolean;
  taxCodeMatch: boolean;
  invoiceNumberMatch: boolean;
  bookCurrency?: string | undefined;
  locale?: DocumentRequestLocale | undefined;
  isGlobalPack?: boolean | undefined;
}

export interface BuildDocumentRequestReminderDraftInput {
  openItemCount: number;
  dueDate: string;
  overdue: boolean;
  channel: DocumentRequestChannel;
  locale?: DocumentRequestLocale | undefined;
  isGlobalPack?: boolean | undefined;
  bookCurrency?: string | undefined;
}

export interface DocumentRequestBankLineFact {
  id: string;
  date: string;
  amount: string;
  description: string;
  reference: string | null;
}

export interface DocumentRequestCandidateDoc {
  id: string;
  partyId: string;
  partyName: string;
  partyTaxCode: string | null;
  invoiceSeries: string;
  invoiceNumber: string;
  invoiceDate: string;
  total: string;
  currency: string;
  sourceFileId: string | null;
}

function normalizeCurrencyCode(currency?: string | null): string {
  const code = (currency ?? 'VND').trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : 'VND';
}

/**
 * Currency-scaled absolute near-amount threshold for minor bank/wire fee variance.
 * Preserves 50,000 VND for VND and scales equivalently (~$2) across ISO 4217 currencies;
 * always combined with the 1% relative tolerance (`DOCUMENT_REQUEST_NEAR_AMOUNT_PCT`).
 */
export function documentRequestNearAmountThreshold(bookCurrency = 'VND'): string {
  const code = normalizeCurrencyCode(bookCurrency);
  if (code === 'VND') return DOCUMENT_REQUEST_NEAR_AMOUNT_VND;
  if (code === 'JPY') return '300';
  if (code === 'KRW') return '3000';
  if (code === 'INR') return '200';
  if (code === 'THB') return '70';
  if (code === 'CNY' || code === 'HKD') return '15';
  if (code === 'AED') return '10';
  if (code === 'KWD' || code === 'BHD') return '1';
  if (code === 'CLF') return '0.05';
  const units = CURRENCY_MINOR_UNITS[code];
  if (units === 0) return '300';
  if (units === 3) return '1';
  if (units === 4) return '0.05';
  return '2';
}

function formatVarianceForReason(amountVariance: string, bookCurrency: string): string {
  const code = normalizeCurrencyCode(bookCurrency);
  if (code === 'VND') {
    return `${amountVariance} VND`;
  }
  const units = CURRENCY_MINOR_UNITS[code] ?? 2;
  const dec = money(amountVariance);
  const formatted = units > 0 ? dec.toFixed(units) : dec.toFixed(0);
  return `${formatted} ${code}`;
}

function normalizeDigits(value: string): string {
  return value.replace(/[^0-9]/g, '');
}

function normalizeAlnum(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function containsTaxCode(haystack: string, taxCode: string | null, isGlobalPack = false): boolean {
  if (!taxCode) return false;
  if (isGlobalPack) {
    const clean = normalizeAlnum(taxCode);
    if (clean.length < 9) return false;
    return normalizeAlnum(haystack).includes(clean);
  }
  const digits = normalizeDigits(taxCode);
  if (digits.length < 10) return false;
  return normalizeDigits(haystack).includes(digits);
}

function containsInvoiceNumber(haystack: string, invoiceNumber: string): boolean {
  const clean = normalizeAlnum(invoiceNumber);
  if (clean.length < 3) return false;
  const strippedLeadingZeros = clean.replace(/^0+/, '');
  const hay = normalizeAlnum(haystack);
  if (hay.includes(clean)) return true;
  if (strippedLeadingZeros.length >= 3 && hay.includes(strippedLeadingZeros)) return true;
  return false;
}

/**
 * Deterministic bilingual (`vi`/`en`) and Global-pack-aware match explanation.
 * Formats variance in the active `bookCurrency` and never leaks "VND" on non-VND books.
 */
export function buildDeterministicReason(input: BuildDeterministicReasonInput): string {
  const isGlobal = input.isGlobalPack === true;
  const locale: DocumentRequestLocale = input.locale ?? (isGlobal ? 'en' : 'vi');
  const bookCurrency = normalizeCurrencyCode(input.bookCurrency);
  const parts: string[] = [];

  if (locale === 'en') {
    if (input.fileSource === 'item_upload') {
      parts.push('uploaded directly for this bank line');
    } else if (input.fileSource === 'general_upload') {
      parts.push('from general uploaded files');
    }
    if (input.amountMatch === 'exact') {
      parts.push('exact amount match');
    } else if (input.amountMatch === 'near') {
      const varianceLabel = formatVarianceForReason(input.amountVariance, bookCurrency);
      parts.push(`amount variance of ${varianceLabel} (possible bank/wire fee)`);
    }
    if (input.dateMatch) {
      const absDays = Math.abs(input.daysDiff);
      parts.push(absDays === 0 ? 'same date' : absDays === 1 ? '1 day apart' : `${absDays} days apart`);
    }
    if (input.invoiceNumberMatch) {
      parts.push('invoice number matches');
    }
    if (input.taxCodeMatch) {
      parts.push(isGlobal ? 'tax ID matches' : 'tax code matches');
    }
    if (parts.length === 0) {
      return 'Manual accountant review needed';
    }
    const first = parts[0]!;
    return `${first.charAt(0).toUpperCase()}${first.slice(1)}${parts.length > 1 ? `, ${parts.slice(1).join(', ')}` : ''}.`;
  }

  if (input.fileSource === 'item_upload') {
    parts.push('Chứng từ tải lên trực tiếp cho dòng sao kê');
  } else if (input.fileSource === 'general_upload') {
    parts.push('Chứng từ từ thư mục tải lên chung');
  }
  if (input.amountMatch === 'exact') {
    parts.push('khớp chính xác số tiền');
  } else if (input.amountMatch === 'near') {
    const varianceLabel = formatVarianceForReason(input.amountVariance, bookCurrency);
    parts.push(`lệch số tiền ${varianceLabel} (có thể là phí chuyển khoản)`);
  }
  if (input.dateMatch) {
    const absDays = Math.abs(input.daysDiff);
    parts.push(absDays === 0 ? 'cùng ngày' : `cách ${absDays} ngày`);
  }
  if (input.invoiceNumberMatch) {
    parts.push('trùng số hóa đơn');
  }
  if (input.taxCodeMatch) {
    parts.push('trùng mã số thuế');
  }
  if (parts.length === 0) {
    return 'Cần kế toán kiểm tra thủ công';
  }
  const first = parts[0]!;
  return `${first.charAt(0).toUpperCase()}${first.slice(1)}${parts.length > 1 ? `, ${parts.slice(1).join(', ')}` : ''}.`;
}

/**
 * Deterministically ranks extracted purchase/sales documents against a document_request_item's bank line.
 * Scores by uploaded-file link (`received_file_ids` / `general_file_ids`), book-currency-aware exact/near amount (`decimal.js`),
 * date proximity (+/- 5 days), and tax code / invoice number mentions in the bank line description or reference.
 */
export function rankDocumentRequestCandidates(
  line: DocumentRequestBankLineFact,
  documents: readonly DocumentRequestCandidateDoc[],
  itemFileIds: ReadonlySet<string>,
  generalFileIds: ReadonlySet<string>,
  limitOrOptions: number | RankDocumentRequestCandidatesOptions = DOCUMENT_REQUEST_CANDIDATES_MAX,
): DocumentRequestMatchCandidate[] {
  const opts: RankDocumentRequestCandidatesOptions =
    typeof limitOrOptions === 'number' ? { limit: limitOrOptions } : limitOrOptions;
  const limit = opts.limit ?? DOCUMENT_REQUEST_CANDIDATES_MAX;
  const bookCurrency = normalizeCurrencyCode(opts.bookCurrency);
  const isGlobalPack = opts.isGlobalPack === true;
  const locale: DocumentRequestLocale = opts.locale ?? (isGlobalPack ? 'en' : 'vi');

  const lineAbs = money(line.amount).abs();
  const nearAbsThreshold = new Decimal(documentRequestNearAmountThreshold(bookCurrency));
  const nearPctMultiplier = new Decimal(DOCUMENT_REQUEST_NEAR_AMOUNT_PCT).dividedBy(100);
  const haystack = `${line.description} ${line.reference ?? ''}`;

  const ranked: DocumentRequestMatchCandidate[] = [];

  for (const doc of documents) {
    const sourceKey = doc.sourceFileId ? doc.sourceFileId.toLowerCase() : null;
    const fileSource: DocumentRequestMatchCandidate['fileSource'] =
      sourceKey && itemFileIds.has(sourceKey)
        ? 'item_upload'
        : sourceKey && generalFileIds.has(sourceKey)
          ? 'general_upload'
          : 'extracted_books';

    const docTotal = money(doc.total).abs();
    const docCurrency = doc.currency.trim().toUpperCase();
    const sameCurrency = docCurrency === bookCurrency;
    const diff = sameCurrency ? lineAbs.minus(docTotal).abs() : lineAbs;
    const pctThreshold = lineAbs.times(nearPctMultiplier);

    let amountMatch: DocumentRequestMatchCandidate['amountMatch'] = 'none';
    let score = 0;

    if (fileSource === 'item_upload') score += 25;
    else if (fileSource === 'general_upload') score += 15;

    if (sameCurrency && diff.isZero() && !lineAbs.isZero()) {
      amountMatch = 'exact';
      score += 45;
    } else if (
      sameCurrency &&
      !lineAbs.isZero() &&
      (diff.lessThanOrEqualTo(nearAbsThreshold) || diff.lessThanOrEqualTo(pctThreshold))
    ) {
      amountMatch = 'near';
      score += 25;
    }

    const daysDiff = daysBetweenIsoDates(doc.invoiceDate, line.date);
    const absDays = Math.abs(daysDiff);
    const dateMatch = absDays <= DOCUMENT_REQUEST_DATE_WINDOW_DAYS;
    if (dateMatch) {
      score += 20;
    } else if (absDays <= DOCUMENT_REQUEST_EXTENDED_DATE_DAYS) {
      score += 8;
    }

    const taxCodeMatch = containsTaxCode(haystack, doc.partyTaxCode, isGlobalPack);
    if (taxCodeMatch) score += 20;

    const invoiceNumberMatch = containsInvoiceNumber(haystack, doc.invoiceNumber);
    if (invoiceNumberMatch) score += 20;

    // Exclude completely unrelated documents unless they came directly from the request's uploaded files.
    if (fileSource === 'extracted_books' && amountMatch === 'none' && !taxCodeMatch && !invoiceNumberMatch) {
      continue;
    }

    const clampedScore = Math.max(0, Math.min(100, score));
    if (clampedScore === 0 && fileSource === 'extracted_books') continue;

    const confidence: DocumentRequestMatchCandidate['confidence'] =
      clampedScore >= 70 ? 'high' : clampedScore >= 40 ? 'medium' : 'low';
    const amountVariance = diff.toFixed();

    ranked.push({
      documentId: doc.id,
      partyId: doc.partyId,
      partyName: doc.partyName,
      partyTaxCode: doc.partyTaxCode,
      invoiceSeries: doc.invoiceSeries,
      invoiceNumber: doc.invoiceNumber,
      invoiceDate: doc.invoiceDate,
      total: docTotal.toFixed(),
      currency: docCurrency,
      sourceFileId: doc.sourceFileId,
      fileSource,
      score: clampedScore,
      confidence,
      amountMatch,
      amountVariance,
      daysDiff,
      dateMatch,
      taxCodeMatch,
      invoiceNumberMatch,
      reason: buildDeterministicReason({
        fileSource,
        amountMatch,
        amountVariance,
        daysDiff,
        dateMatch,
        taxCodeMatch,
        invoiceNumberMatch,
        bookCurrency,
        locale,
        isGlobalPack,
      }),
    });
  }

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const varCmp = new Decimal(a.amountVariance).comparedTo(new Decimal(b.amountVariance));
    if (varCmp !== 0) return varCmp;
    const dayCmp = Math.abs(a.daysDiff) - Math.abs(b.daysDiff);
    if (dayCmp !== 0) return dayCmp;
    return a.documentId.localeCompare(b.documentId);
  });

  return ranked.slice(0, Math.max(1, limit));
}

/**
 * Deterministic bilingual (`vi`/`en`) and Global-pack-aware reminder draft for missing-document requests
 * (works 100% with AI off). Never leaks "Zalo" or "VND" on Global/English orgs; humans review and approve before sending.
 */
export function buildDocumentRequestReminderDraft(input: BuildDocumentRequestReminderDraftInput): string {
  const count = Math.max(1, input.openItemCount);
  const isGlobal = input.isGlobalPack === true;
  const locale: DocumentRequestLocale = input.locale ?? (isGlobal ? 'en' : 'vi');

  if (locale === 'en') {
    const channelNote =
      input.channel === 'link'
        ? 'via the shared upload link'
        : input.channel === 'zalo_copy'
          ? 'via chat or the upload link'
          : 'by replying to this email';
    const txVerb = count === 1 ? 'bank transaction is' : 'bank transactions are';
    const txNeed = count === 1 ? 'bank transaction needs' : 'bank transactions need';
    if (input.overdue) {
      return `Document reminder (overdue since ${input.dueDate}): ${count} ${txVerb} still missing supporting invoices or receipts. Please upload them ${channelNote} so accounting can reconcile and close the books.`;
    }
    return `Document reminder (due ${input.dueDate}): ${count} ${txNeed} supporting invoices or receipts. Please share them ${channelNote} so accounting can reconcile on time.`;
  }

  const channelNote =
    input.channel === 'link'
      ? 'qua liên kết tải lên đã gửi'
      : input.channel === 'zalo_copy'
        ? isGlobal
          ? 'qua tin nhắn hoặc liên kết tải lên'
          : 'qua Zalo hoặc liên kết tải lên'
        : 'bằng cách phản hồi email này';
  if (input.overdue) {
    return `Nhắc bổ sung chứng từ (quá hạn ${input.dueDate}): hiện còn ${count} khoản giao dịch ngân hàng chưa đủ hóa đơn/chứng từ gốc. Vui lòng gửi bổ sung ${channelNote} để bộ phận kế toán đối chiếu và hoàn tất sổ sách.`;
  }
  return `Nhắc bổ sung chứng từ (hạn ${input.dueDate}): hiện còn ${count} khoản giao dịch ngân hàng cần bổ sung hóa đơn/chứng từ. Vui lòng gửi ${channelNote} để bộ phận kế toán đối chiếu kịp kỳ.`;
}
