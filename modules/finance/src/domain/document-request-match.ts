// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic matching & reminder draft helpers for Finance Document Requests (Wave 6A-1; Refs #10430, #10429).
// Zero DB or network calls. All monetary comparisons use decimal.js (money()) - never JS floating-point numbers.
import { Decimal, money } from '@ludy/l10n-vn';
import type { DocumentRequestChannel, DocumentRequestMatchCandidate } from '@ludy/kernel-contract';
import { daysBetweenIsoDates } from './bank-match.ts';

export const DOCUMENT_REQUEST_DATE_WINDOW_DAYS = 5;
export const DOCUMENT_REQUEST_EXTENDED_DATE_DAYS = 14;
export const DOCUMENT_REQUEST_NEAR_AMOUNT_VND = '50000';
export const DOCUMENT_REQUEST_NEAR_AMOUNT_PCT = '1'; // 1%
export const DOCUMENT_REQUEST_CANDIDATES_MAX = 10;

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

function normalizeDigits(value: string): string {
  return value.replace(/[^0-9]/g, '');
}

function normalizeAlnum(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function containsTaxCode(haystack: string, taxCode: string | null): boolean {
  if (!taxCode) return false;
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

function buildDeterministicReason(input: {
  fileSource: DocumentRequestMatchCandidate['fileSource'];
  amountMatch: DocumentRequestMatchCandidate['amountMatch'];
  amountVariance: string;
  daysDiff: number;
  dateMatch: boolean;
  taxCodeMatch: boolean;
  invoiceNumberMatch: boolean;
}): string {
  const parts: string[] = [];
  if (input.fileSource === 'item_upload') {
    parts.push('Chứng từ tải lên trực tiếp cho dòng sao kê');
  } else if (input.fileSource === 'general_upload') {
    parts.push('Chứng từ từ thư mục tải lên chung');
  }
  if (input.amountMatch === 'exact') {
    parts.push('khớp chính xác số tiền');
  } else if (input.amountMatch === 'near') {
    parts.push(`lệch số tiền ${input.amountVariance} VND (có thể là phí chuyển khoản)`);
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
 * Scores by uploaded-file link (`received_file_ids` / `general_file_ids`), exact/near amount (`decimal.js`),
 * date proximity (+/- 5 days), and tax code / invoice number mentions in the bank line description or reference.
 */
export function rankDocumentRequestCandidates(
  line: DocumentRequestBankLineFact,
  documents: readonly DocumentRequestCandidateDoc[],
  itemFileIds: ReadonlySet<string>,
  generalFileIds: ReadonlySet<string>,
  limit = DOCUMENT_REQUEST_CANDIDATES_MAX,
): DocumentRequestMatchCandidate[] {
  const lineAbs = money(line.amount).abs();
  const nearAbsThreshold = new Decimal(DOCUMENT_REQUEST_NEAR_AMOUNT_VND);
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
    const isVnd = doc.currency.trim().toUpperCase() === 'VND';
    const diff = isVnd ? lineAbs.minus(docTotal).abs() : lineAbs;
    const pctThreshold = lineAbs.times(nearPctMultiplier);

    let amountMatch: DocumentRequestMatchCandidate['amountMatch'] = 'none';
    let score = 0;

    if (fileSource === 'item_upload') score += 25;
    else if (fileSource === 'general_upload') score += 15;

    if (isVnd && diff.isZero() && !lineAbs.isZero()) {
      amountMatch = 'exact';
      score += 45;
    } else if (isVnd && !lineAbs.isZero() && (diff.lessThanOrEqualTo(nearAbsThreshold) || diff.lessThanOrEqualTo(pctThreshold))) {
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

    const taxCodeMatch = containsTaxCode(haystack, doc.partyTaxCode);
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
      currency: doc.currency.trim().toUpperCase(),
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
 * Deterministic Vietnamese reminder draft for missing-document requests (works 100% with AI off).
 * Uses only structured counts, due date, and channel; humans review and approve before sending.
 */
export function buildDocumentRequestReminderDraft(input: {
  openItemCount: number;
  dueDate: string;
  overdue: boolean;
  channel: DocumentRequestChannel;
}): string {
  const count = Math.max(1, input.openItemCount);
  const channelNote =
    input.channel === 'link'
      ? 'qua liên kết tải lên đã gửi'
      : input.channel === 'zalo_copy'
        ? 'qua Zalo hoặc liên kết tải lên'
        : 'bằng cách phản hồi email này';
  if (input.overdue) {
    return `Nhắc bổ sung chứng từ (quá hạn ${input.dueDate}): hiện còn ${count} khoản giao dịch ngân hàng chưa đủ hóa đơn/chứng từ gốc. Vui lòng gửi bổ sung ${channelNote} để bộ phận kế toán đối chiếu và hoàn tất sổ sách.`;
  }
  return `Nhắc bổ sung chứng từ (hạn ${input.dueDate}): hiện còn ${count} khoản giao dịch ngân hàng cần bổ sung hóa đơn/chứng từ. Vui lòng gửi ${channelNote} để bộ phận kế toán đối chiếu kịp kỳ.`;
}
