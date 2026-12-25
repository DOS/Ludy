// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic pre-scan, row mapping, client-side validation (Decimal & MST), and batch_confirm payload builder for Wave 52B (#12961).
import { Decimal, money, toMoney } from '@ludy/l10n-vn';
import {
  SIGN_MAX_PAGES,
  SIGN_OBLIGATION_BATCH_CONFIRM_MAX,
  type SignObligationCitationContract,
  type SignObligationPendingProposalItem,
} from '@ludy/kernel-contract';
import {
  deriveContractTitleFromFilename,
  type BulkArchiveQueueItem,
  type BulkObligationProposalFields,
} from '../../lib/sign-bulk-archive.ts';

export const BULK_REVIEW_CURRENCIES = ['VND', 'USD', 'EUR', 'SGD', 'JPY'] as const;
const MAX_CONTRACT_DECIMAL = new Decimal('9999999999999999.9999');

export interface BulkReviewObligationItem {
  id?: string | undefined;
  title: string;
  dueDate: string | null;
  status: 'pending' | 'completed';
  pageNumber: number | null;
  quoteExcerpt: string | null;
  proposedByAi: boolean;
}

export type BulkReviewEditableField =
  | 'counterpartyName'
  | 'counterpartyTaxCode'
  | 'contractValue'
  | 'currency'
  | 'effectiveDate'
  | 'expiryDate'
  | 'renewalNoticeDays'
  | 'autoRenew'
  | 'obligations';

export interface BulkReviewDepositProposalSummary {
  amount: string | null;
  currency: string | null;
  dueDate: string | null;
  quoteExcerpt: string | null;
}

export interface BulkReviewRow {
  envelopeId: string;
  queueItemId?: string | undefined;
  title: string;
  fileName?: string | undefined;
  counterpartyName: string;
  counterpartyTaxCode: string;
  contractValue: string;
  currency: string;
  effectiveDate: string;
  expiryDate: string;
  renewalNoticeDays: string;
  autoRenew: boolean;
  selected: boolean;
  proposedByAi: boolean;
  deterministicPrefill: boolean;
  citations: readonly SignObligationCitationContract[];
  obligations: readonly BulkReviewObligationItem[];
  depositProposal?: BulkReviewDepositProposalSummary | null | undefined;
  confirmed: boolean;
  editedFields?: readonly BulkReviewEditableField[] | undefined;
  isImageOnlyScan?: boolean | undefined;
  visionFallbackUsed?: boolean | undefined;
}

export interface DeterministicPrescanResult {
  counterpartyName: string | null;
  counterpartyTaxCode: string | null;
  contractValue: string | null;
  currency: string;
  effectiveDate: string | null;
  expiryDate: string | null;
  renewalNoticeDays: number | null;
  autoRenew: boolean;
  matchedAny: boolean;
}

export interface BulkReviewRowErrors {
  counterpartyTaxCode?: 'invalid_mst' | undefined;
  contractValue?: 'invalid_value' | undefined;
  effectiveDate?: 'invalid_date' | undefined;
  expiryDate?: 'invalid_date' | 'expiry_before_effective' | undefined;
  renewalNoticeDays?: 'invalid_notice_days' | undefined;
}

export interface BatchConfirmPayloadItem {
  envelopeId: string;
  counterpartyName: string | null;
  counterpartyTaxCode: string | null;
  effectiveDate: string | null;
  expiryDate: string | null;
  renewalNoticeDays: number | null;
  autoRenew: boolean;
  contractValue: string | null;
  currency: string;
  obligations: Array<{
    id?: string;
    title: string;
    dueDate?: string | null;
    status?: 'pending' | 'completed';
    pageNumber?: number | null;
    quoteExcerpt?: string | null;
    proposedByAi?: boolean;
  }>;
}

export function normalizeTaxCodeDigits(raw: string): string {
  return raw.replace(/[\s.-]+/g, '').trim();
}

export function isValidMstDigits(raw: string): boolean {
  const digits = normalizeTaxCodeDigits(raw);
  return /^\d{10}(\d{3})?$/.test(digits);
}

export function isValidIsoCalendarDate(raw: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

export function parseDecimalMoneyInput(
  raw: string,
  options?: { allowDotThousands?: boolean | undefined },
): string | null {
  const trimmed = raw.trim().replace(/\s+/g, '');
  if (trimmed === '') return null;
  // Guard against dot-grouped thousands (e.g. "50.000" or "120.000") silently parsing as 50 or 120.
  if (!options?.allowDotThousands && /^\d{1,3}(\.\d{3})+$/.test(trimmed)) {
    return null;
  }
  if (!/^\d+(\.\d{1,4})?$/.test(trimmed)) return null;
  try {
    const dec = money(trimmed);
    if (!dec.isFinite() || dec.isNegative() || dec.greaterThan(MAX_CONTRACT_DECIMAL)) {
      return null;
    }
    return toMoney(dec);
  } catch {
    return null;
  }
}

function formatYmd(year: number, month: number, day: number): string | null {
  if (year < 1990 || year > 2100) return null;
  const ymd = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return isValidIsoCalendarDate(ymd) ? ymd : null;
}

function parseFirstDateInText(snippet: string): string | null {
  const iso = /\b(20\d{2}|19\d{2})[-/](0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])\b/.exec(snippet);
  if (iso?.[1] && iso[2] && iso[3]) {
    const parsed = formatYmd(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    if (parsed) return parsed;
  }
  const dmy = /\b(0?[1-9]|[12]\d|3[01])[/-](0?[1-9]|1[0-2])[/-](20\d{2}|19\d{2})\b/.exec(snippet);
  if (dmy?.[1] && dmy[2] && dmy[3]) {
    const parsed = formatYmd(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
    if (parsed) return parsed;
  }
  const vnDate = /(?:ngày\s+)?(0?[1-9]|[12]\d|3[01])\s+tháng\s+(0?[1-9]|1[0-2])\s+năm\s+(20\d{2}|19\d{2})/i.exec(snippet);
  if (vnDate?.[1] && vnDate[2] && vnDate[3]) {
    const parsed = formatYmd(Number(vnDate[3]), Number(vnDate[2]), Number(vnDate[1]));
    if (parsed) return parsed;
  }
  return null;
}

function normalizePrescannedAmount(rawNumber: string, unit: string | undefined): string | null {
  const cleaned = rawNumber.trim();
  if (!cleaned) return null;

  let canonical = cleaned;
  const hasDot = cleaned.includes('.');
  const hasComma = cleaned.includes(',');

  if (hasDot && hasComma) {
    const lastDot = cleaned.lastIndexOf('.');
    const lastComma = cleaned.lastIndexOf(',');
    if (lastComma > lastDot) {
      canonical = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      canonical = cleaned.replace(/,/g, '');
    }
  } else if (hasDot) {
    const parts = cleaned.split('.');
    const isThousands = parts.length > 2 || (parts.length === 2 && (parts[1]?.length ?? 0) === 3);
    canonical = isThousands ? cleaned.replace(/\./g, '') : cleaned;
  } else if (hasComma) {
    const parts = cleaned.split(',');
    const isThousands = parts.length > 2 || (parts.length === 2 && (parts[1]?.length ?? 0) === 3);
    canonical = isThousands ? cleaned.replace(/,/g, '') : cleaned.replace(',', '.');
  }

  if (!/^\d+(\.\d{1,4})?$/.test(canonical)) return null;
  try {
    let dec = money(canonical);
    const normalizedUnit = (unit ?? '').toLowerCase();
    if (normalizedUnit === 'triệu' || normalizedUnit === 'trieu') {
      dec = dec.times(new Decimal('1000000'));
    } else if (normalizedUnit === 'tỷ' || normalizedUnit === 'ty' || normalizedUnit === 'tỉ') {
      dec = dec.times(new Decimal('1000000000'));
    }
    if (!dec.isFinite() || dec.isNegative() || dec.isZero() || dec.greaterThan(MAX_CONTRACT_DECIMAL)) {
      return null;
    }
    return toMoney(dec);
  } catch {
    return null;
  }
}

/**
 * 100% deterministic client-side regex pre-scan of extracted PDF text pages (AI-off fallback).
 * Extracts labeled Vietnamese MST (10/13 digits), dates, VND/USD amounts, counterparty name, notice days, and auto-renew.
 */
export function prescanPdfPagesDeterministic(
  pages: ReadonlyArray<{ page: number; text: string }> | undefined,
): DeterministicPrescanResult {
  const empty: DeterministicPrescanResult = {
    counterpartyName: null,
    counterpartyTaxCode: null,
    contractValue: null,
    currency: 'VND',
    effectiveDate: null,
    expiryDate: null,
    renewalNoticeDays: null,
    autoRenew: false,
    matchedAny: false,
  };
  if (!pages || pages.length === 0) return empty;

  const fullText = pages
    .map((p) => p.text)
    .join('\n')
    .replace(/\r/g, '\n');
  if (!fullText.trim()) return empty;

  let counterpartyTaxCode: string | null = null;
  const mstEntries: Array<{ digits: string; index: number }> = [];
  const mstLabelRe =
    /(?<![\p{L}\p{N}])(?:mã\s*số\s*thuế|ma\s*so\s*thue|mst|tax\s*(?:code|id))(?![\p{L}\p{N}])\s*[:.#-]?\s*(\d{10}(?:-\d{3}|\d{3})?)(?!\d)/giu;
  const tinLabelRe = /(?<![\p{L}\p{N}])TIN(?![\p{L}\p{N}])\s*[:.#-]?\s*(\d{10}(?:-\d{3}|\d{3})?)(?!\d)/gu;
  for (const regex of [mstLabelRe, tinLabelRe]) {
    for (const match of fullText.matchAll(regex)) {
      const raw = match[1];
      if (!raw) continue;
      const digits = normalizeTaxCodeDigits(raw);
      if (/^\d{10}(\d{3})?$/.test(digits) && !mstEntries.some((e) => e.digits === digits)) {
        mstEntries.push({ digits, index: match.index ?? 0 });
      }
    }
  }
  mstEntries.sort((a, b) => a.index - b.index);
  const benAMatch = /(?<![\p{L}\p{N}])(?:bên\s*a|ben\s*a)(?![\p{L}\p{N}])/iu.exec(fullText);
  const benBMatch = /(?<![\p{L}\p{N}])(?:bên\s*b|ben\s*b|đối\s*tác|doi\s*tac|counterparty)(?![\p{L}\p{N}])/iu.exec(
    fullText,
  );
  if (mstEntries.length > 0) {
    if (benBMatch) {
      const afterBenB = mstEntries.find((e) => e.index >= benBMatch.index);
      counterpartyTaxCode = afterBenB?.digits ?? null;
    } else if (benAMatch) {
      // Only Bên A label exists: avoid assigning org's own MST to counterparty unless a second MST appears.
      counterpartyTaxCode = (mstEntries.length >= 2 ? mstEntries[1]?.digits : null) ?? null;
    } else {
      counterpartyTaxCode = (mstEntries.length >= 2 ? mstEntries[1]?.digits : mstEntries[0]?.digits) ?? null;
    }
  }

  let counterpartyName: string | null = null;
  const nextLabelStopCiRe =
    /(?:\s+(?:mã\s*số\s*thuế|ma\s*so\s*thue|mst|địa\s*chỉ|dia\s*chi|đại\s*diện|dai\s*dien|điện\s*thoại|dien\s*thoai|thông\s*tin|thong\s*tin|thanh\s*toán|thanh\s*toan|giá\s*trị|gia\s*tri|tổng\s*giá\s*trị|có\s*hiệu\s*lực|co\s*hieu\s*luc|ngày\s*hiệu\s*lực|ngày\s*hết\s*hạn|bên\s*[ab]|ben\s*[ab]|tax\s*(?:code|id)|address|contract\s*value|effective\s*date|expiry\s*date)(?![\p{L}\p{N}])|\s*[-|•]\s*(?:mst|mã\s*số\s*thuế|địa\s*chỉ))/iu;
  const nextLabelStopTinRe = /\s+TIN(?![\p{L}\p{N}])/u;
  const trimAtStopLabels = (segment: string): string => {
    const afterCi = segment.split(nextLabelStopCiRe)[0] ?? '';
    const afterTin = afterCi.split(nextLabelStopTinRe)[0] ?? '';
    return afterTin.replace(/[\s,.;:-]+$/g, '').replace(/\s+/g, ' ').trim();
  };
  const partyRe =
    /(?<![\p{L}\p{N}])(?:bên\s*b|ben\s*b|đối\s*tác|doi\s*tac|counterparty)(?![\p{L}\p{N}])\s*[:-]?\s*([^\n]{3,180})/iu;
  const partyMatch = partyRe.exec(fullText);
  if (partyMatch?.[1]) {
    const candidate = trimAtStopLabels(partyMatch[1]);
    if (candidate.length >= 3) {
      counterpartyName = candidate.slice(0, 300);
    }
  } else {
    const companyRe =
      /(?<![\p{L}\p{N}])((?:CÔNG\s*TY|CONG\s*TY)\s+(?:TNHH|CP|CỔ\s*PHẦN)[^\n,.;]{2,140})/iu;
    const companyMatch = companyRe.exec(fullText);
    if (companyMatch?.[1]) {
      const candidate = trimAtStopLabels(companyMatch[1]);
      if (candidate.length >= 3) {
        counterpartyName = candidate.slice(0, 300);
      }
    }
  }

  let effectiveDate: string | null = null;
  const effectiveRe =
    /(?:ngày\s*hiệu\s*lực|có\s*hiệu\s*lực\s*từ(?:\s*ngày)?|từ\s*ngày|effective\s*date|start\s*date)\s*[:-]?\s*([^\n]{4,50})/iu;
  const effMatch = effectiveRe.exec(fullText);
  if (effMatch?.[1]) {
    const beforeEndClause = effMatch[1].split(/(?<![\p{L}\p{N}])(?:đến|den|tới|toi|until|to)(?![\p{L}\p{N}])/iu)[0] ?? '';
    effectiveDate = parseFirstDateInText(beforeEndClause);
  }

  let expiryDate: string | null = null;
  const expiryRe =
    /(?:ngày\s*hết\s*hạn|hết\s*hạn(?:\s*ngày)?|đến\s*hết\s*ngày|đến\s*ngày|expiry\s*date|expires?\s*on|end\s*date)\s*[:-]?\s*([^\n]{6,40})/i;
  const expMatch = expiryRe.exec(fullText);
  if (expMatch?.[1]) {
    expiryDate = parseFirstDateInText(expMatch[1]);
  }

  let contractValue: string | null = null;
  let currency = 'VND';
  const labeledValueRe =
    /(?:giá\s*trị\s*hợp\s*đồng|tổng\s*giá\s*trị|tổng\s*cộng|số\s*tiền|contract\s*value|total\s*amount)\s*[:-]?\s*(US\$|USD|EUR|SGD|JPY|\$)?\s*([\d.,]*\d)(?![\d.,]*\d)\s*(triệu|trieu|tỷ|tỉ|ty)?(?:\s*(VND|VNĐ|đồng|đ|₫|US\$|\$|USD|EUR|SGD|JPY|đô\s*la(?:\s*mỹ)?|[A-Z]{3})(?![\p{L}\p{N}]))?/iu;
  const valMatch = labeledValueRe.exec(fullText);
  if (valMatch?.[2]) {
    const parsed = normalizePrescannedAmount(valMatch[2], valMatch[3]);
    if (parsed) {
      const prefixRaw = (valMatch[1] ?? '').trim().toUpperCase();
      const suffixRaw = (valMatch[4] ?? '').trim();
      const suffixUpper = suffixRaw.toUpperCase();
      let resolvedCurrency: string | null = null;
      if (prefixRaw === '$' || prefixRaw === 'US$' || prefixRaw === 'USD') {
        resolvedCurrency = 'USD';
      } else if (prefixRaw === 'EUR' || prefixRaw === 'SGD' || prefixRaw === 'JPY') {
        resolvedCurrency = prefixRaw;
      } else if (
        suffixUpper === '$' ||
        suffixUpper === 'US$' ||
        suffixUpper === 'USD' ||
        /^đô\s*la(?:\s*mỹ)?$/iu.test(suffixRaw)
      ) {
        resolvedCurrency = 'USD';
      } else if (suffixUpper === 'EUR' || suffixUpper === 'SGD' || suffixUpper === 'JPY') {
        resolvedCurrency = suffixUpper;
      } else if (
        suffixUpper === '' ||
        suffixUpper === 'VND' ||
        suffixUpper === 'VNĐ' ||
        suffixUpper === 'ĐỒNG' ||
        suffixUpper === 'Đ' ||
        suffixUpper === '₫'
      ) {
        resolvedCurrency = 'VND';
      } else {
        // Unsupported trailing currency code (e.g. AUD, GBP): leave blank instead of silently treating as VND.
        resolvedCurrency = null;
      }
      if (resolvedCurrency) {
        contractValue = parsed;
        currency = resolvedCurrency;
      }
    }
  } else {
    const inlineVndRe =
      /(?<![\p{L}\p{N}])(\d{1,3}(?:[.,]\d{3})+|\d+)(?![\d.,]*\d)\s*(triệu|trieu|tỷ|tỉ|ty)?\s*(VND|VNĐ|đồng|đ|₫)(?![\p{L}\p{N}])/iu;
    const inlineMatch = inlineVndRe.exec(fullText);
    if (inlineMatch?.[1]) {
      const parsed = normalizePrescannedAmount(inlineMatch[1], inlineMatch[2]);
      if (parsed) {
        contractValue = parsed;
        currency = 'VND';
      }
    }
  }

  let renewalNoticeDays: number | null = null;
  const noticeRe = /(?:thông\s*báo\s*trước|báo\s*trước|notice\s*(?:period|of)?)\s*[:-]?\s*(\d{1,3})\s*(?:ngày|days?)/i;
  const noticeMatch = noticeRe.exec(fullText);
  if (noticeMatch?.[1]) {
    const days = Number.parseInt(noticeMatch[1], 10);
    if (days >= 0 && days <= 365) {
      renewalNoticeDays = days;
    }
  }

  const hasAutoRenew =
    /(?:tự\s*động\s*gia\s*hạn|auto[\s-]?renew)/i.test(fullText) &&
    !/(?:không\s+(?:\p{L}+\s+){0,2}tự\s*động\s*gia\s*hạn|(?:not|never|no)\s+(?:\p{L}+\s+){0,2}auto[\s-]?renew)/iu.test(
      fullText,
    );

  const matchedAny = Boolean(
    counterpartyName ||
      counterpartyTaxCode ||
      contractValue ||
      effectiveDate ||
      expiryDate ||
      renewalNoticeDays !== null ||
      hasAutoRenew,
  );

  return {
    counterpartyName,
    counterpartyTaxCode,
    contractValue,
    currency,
    effectiveDate,
    expiryDate,
    renewalNoticeDays,
    autoRenew: hasAutoRenew,
    matchedAny,
  };
}

function normalizeObligationItems(
  rawItems: ReadonlyArray<unknown> | undefined,
  defaultProposedByAi: boolean,
): BulkReviewObligationItem[] {
  if (!rawItems || rawItems.length === 0) return [];
  const out: BulkReviewObligationItem[] = [];
  for (const entry of rawItems) {
    if (out.length >= 50) break;
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const title = typeof rec.title === 'string' ? rec.title.trim().slice(0, 300) : '';
    if (!title) continue;
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim().slice(0, 80) : undefined;
    const rawDue = typeof rec.dueDate === 'string' ? rec.dueDate.trim() : '';
    const dueDate = rawDue && isValidIsoCalendarDate(rawDue) ? rawDue : null;
    const status = rec.status === 'completed' ? 'completed' : 'pending';
    const pageNumber =
      typeof rec.pageNumber === 'number' &&
      Number.isInteger(rec.pageNumber) &&
      rec.pageNumber >= 1 &&
      rec.pageNumber <= SIGN_MAX_PAGES
        ? rec.pageNumber
        : null;
    const quoteExcerpt =
      typeof rec.quoteExcerpt === 'string' && rec.quoteExcerpt.trim()
        ? rec.quoteExcerpt.trim().slice(0, 1000)
        : null;
    const proposedByAi = typeof rec.proposedByAi === 'boolean' ? rec.proposedByAi : defaultProposedByAi;
    out.push({ id, title, dueDate, status, pageNumber, quoteExcerpt, proposedByAi });
  }
  return out;
}

function normalizeDepositProposal(raw: unknown): BulkReviewDepositProposalSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const amount = typeof rec.amount === 'string' && rec.amount.trim() ? rec.amount.trim() : null;
  const currency = typeof rec.currency === 'string' && rec.currency.trim() ? rec.currency.trim().toUpperCase() : null;
  const dueDate = typeof rec.dueDate === 'string' && rec.dueDate.trim() ? rec.dueDate.trim() : null;
  const quoteExcerpt =
    typeof rec.quoteExcerpt === 'string' && rec.quoteExcerpt.trim() ? rec.quoteExcerpt.trim().slice(0, 500) : null;
  if (!amount && !dueDate && !quoteExcerpt) return null;
  return { amount, currency, dueDate, quoteExcerpt };
}

export function buildBulkReviewRowFromProposal(
  item: SignObligationPendingProposalItem,
  index = 0,
): BulkReviewRow {
  const { envelope, obligation } = item;
  const proposal = obligation.proposal ?? null;
  const source = proposal ?? obligation;
  return {
    envelopeId: envelope.id,
    title: envelope.title,
    counterpartyName: source.counterpartyName ?? '',
    counterpartyTaxCode: source.counterpartyTaxCode ?? '',
    contractValue: source.contractValue ?? '',
    currency: source.currency || obligation.currency || 'VND',
    effectiveDate: source.effectiveDate ?? '',
    expiryDate: source.expiryDate ?? '',
    renewalNoticeDays: source.renewalNoticeDays !== null && source.renewalNoticeDays !== undefined
      ? String(source.renewalNoticeDays)
      : '',
    autoRenew: Boolean(source.autoRenew),
    selected: index < SIGN_OBLIGATION_BATCH_CONFIRM_MAX,
    proposedByAi: Boolean(proposal),
    deterministicPrefill: false,
    citations: proposal?.citations ?? [],
    obligations: normalizeObligationItems(source.obligations, Boolean(proposal)),
    depositProposal: normalizeDepositProposal(proposal?.depositProposal),
    confirmed: false,
    editedFields: [],
  };
}

export function buildBulkReviewRowFromArchiveItem(params: {
  item: BulkArchiveQueueItem;
  defaultSignedDate: string;
  prescan?: DeterministicPrescanResult | null | undefined;
  index?: number | undefined;
}): BulkReviewRow | null {
  const { item, defaultSignedDate, prescan, index = 0 } = params;
  if (item.status !== 'archived' || !item.envelopeId) return null;

  const proposal: BulkObligationProposalFields | null = item.extractedProposal ?? null;
  const usedAiProposal = Boolean(proposal && item.extractStatus === 'extracted');
  const fallbackEffective = item.signedDate?.trim() || defaultSignedDate.trim() || '';

  const manualCounterparty = item.manualCounterparty?.trim() || null;
  const manualExpiry = item.manualExpiryDate?.trim() || null;

  const counterpartyName =
    (usedAiProposal ? proposal?.counterpartyName : null) ??
    manualCounterparty ??
    prescan?.counterpartyName ??
    '';
  const counterpartyTaxCode =
    (usedAiProposal ? proposal?.counterpartyTaxCode : null) ??
    prescan?.counterpartyTaxCode ??
    '';
  const contractValue =
    (usedAiProposal ? proposal?.contractValue : null) ??
    prescan?.contractValue ??
    '';
  const currency =
    (usedAiProposal && proposal?.currency ? proposal.currency : null) ??
    prescan?.currency ??
    'VND';
  const effectiveDate =
    (usedAiProposal ? proposal?.effectiveDate : null) ??
    prescan?.effectiveDate ??
    fallbackEffective;
  const expiryDate =
    (usedAiProposal ? proposal?.expiryDate : null) ??
    item.extractedExpiryDate ??
    manualExpiry ??
    prescan?.expiryDate ??
    '';
  const noticeValue =
    usedAiProposal && proposal?.renewalNoticeDays !== null && proposal?.renewalNoticeDays !== undefined
      ? String(proposal.renewalNoticeDays)
      : prescan?.renewalNoticeDays !== null && prescan?.renewalNoticeDays !== undefined
        ? String(prescan.renewalNoticeDays)
        : '';
  const autoRenew = usedAiProposal ? Boolean(proposal?.autoRenew) : Boolean(prescan?.autoRenew);

  const isConfirmed = Boolean(item.confirmedOnServer || item.manualSaved);
  return {
    envelopeId: item.envelopeId,
    queueItemId: item.id,
    title: item.title.trim() || deriveContractTitleFromFilename(item.fileName),
    fileName: item.fileName,
    counterpartyName,
    counterpartyTaxCode,
    contractValue,
    currency,
    effectiveDate,
    expiryDate,
    renewalNoticeDays: noticeValue,
    autoRenew,
    selected: !isConfirmed && index < SIGN_OBLIGATION_BATCH_CONFIRM_MAX,
    proposedByAi: usedAiProposal,
    deterministicPrefill: !usedAiProposal,
    citations: usedAiProposal ? (proposal?.citations ?? []) : [],
    obligations: usedAiProposal ? normalizeObligationItems(proposal?.obligations, true) : [],
    depositProposal: usedAiProposal ? normalizeDepositProposal(proposal?.depositProposal) : null,
    confirmed: isConfirmed,
    editedFields: [],
    isImageOnlyScan: item.isImageOnlyScan,
    visionFallbackUsed: item.visionFallbackUsed,
  };
}

/**
 * Merges a newly extracted/rebuilt row into an existing row:
 * - Preserves already-confirmed rows; adopts server-confirmed incoming rows.
 * - Preserves user-edited fields and selection state while merging fresh AI obligations, citations, depositProposal, and untouched fields.
 */
export function mergeReviewRowWithIncoming(existing: BulkReviewRow, incoming: BulkReviewRow): BulkReviewRow {
  if (existing.confirmed) return existing;
  if (incoming.confirmed) return incoming;
  const edited = new Set<BulkReviewEditableField>(existing.editedFields ?? []);
  return {
    ...incoming,
    selected: existing.selected,
    counterpartyName: edited.has('counterpartyName') ? existing.counterpartyName : incoming.counterpartyName,
    counterpartyTaxCode: edited.has('counterpartyTaxCode') ? existing.counterpartyTaxCode : incoming.counterpartyTaxCode,
    contractValue: edited.has('contractValue') ? existing.contractValue : incoming.contractValue,
    currency: edited.has('currency') ? existing.currency : incoming.currency,
    effectiveDate: edited.has('effectiveDate') ? existing.effectiveDate : incoming.effectiveDate,
    expiryDate: edited.has('expiryDate') ? existing.expiryDate : incoming.expiryDate,
    renewalNoticeDays: edited.has('renewalNoticeDays') ? existing.renewalNoticeDays : incoming.renewalNoticeDays,
    autoRenew: edited.has('autoRenew') ? existing.autoRenew : incoming.autoRenew,
    obligations: edited.has('obligations') ? existing.obligations : incoming.obligations,
    editedFields: [...edited],
  };
}

export function validateBulkReviewRow(row: BulkReviewRow): BulkReviewRowErrors {
  const errors: BulkReviewRowErrors = {};

  if (row.counterpartyTaxCode.trim() !== '' && !isValidMstDigits(row.counterpartyTaxCode)) {
    errors.counterpartyTaxCode = 'invalid_mst';
  }

  const valueWasEdited = Boolean(row.editedFields?.includes('contractValue'));
  const allowDotThousands = !valueWasEdited && row.proposedByAi && row.currency.trim().toUpperCase() !== 'VND';
  if (row.contractValue.trim() !== '' && parseDecimalMoneyInput(row.contractValue, { allowDotThousands }) === null) {
    errors.contractValue = 'invalid_value';
  }

  const effTrim = row.effectiveDate.trim();
  const expTrim = row.expiryDate.trim();
  if (effTrim !== '' && !isValidIsoCalendarDate(effTrim)) {
    errors.effectiveDate = 'invalid_date';
  }
  if (expTrim !== '') {
    if (!isValidIsoCalendarDate(expTrim)) {
      errors.expiryDate = 'invalid_date';
    } else if (effTrim !== '' && isValidIsoCalendarDate(effTrim) && expTrim < effTrim) {
      errors.expiryDate = 'expiry_before_effective';
    }
  }

  const noticeTrim = row.renewalNoticeDays.trim();
  if (noticeTrim !== '') {
    if (!/^\d+$/.test(noticeTrim)) {
      errors.renewalNoticeDays = 'invalid_notice_days';
    } else {
      const parsed = Number.parseInt(noticeTrim, 10);
      if (parsed < 0 || parsed > 365) {
        errors.renewalNoticeDays = 'invalid_notice_days';
      }
    }
  }

  return errors;
}

export function hasBulkReviewRowErrors(errors: BulkReviewRowErrors): boolean {
  return Boolean(
    errors.counterpartyTaxCode ||
      errors.contractValue ||
      errors.effectiveDate ||
      errors.expiryDate ||
      errors.renewalNoticeDays,
  );
}

export function validateSelectedBulkReviewRows(
  rows: readonly BulkReviewRow[],
): {
  errorsByEnvelopeId: Record<string, BulkReviewRowErrors>;
  hasAnyError: boolean;
  selectedCount: number;
} {
  const errorsByEnvelopeId: Record<string, BulkReviewRowErrors> = {};
  let hasAnyError = false;
  let selectedCount = 0;

  for (const row of rows) {
    if (!row.selected || row.confirmed) continue;
    selectedCount += 1;
    const rowErrors = validateBulkReviewRow(row);
    if (hasBulkReviewRowErrors(rowErrors)) {
      errorsByEnvelopeId[row.envelopeId] = rowErrors;
      hasAnyError = true;
    }
  }

  return { errorsByEnvelopeId, hasAnyError, selectedCount };
}

export function buildBatchConfirmPayload(rows: readonly BulkReviewRow[]): BatchConfirmPayloadItem[] {
  const seen = new Set<string>();
  const items: BatchConfirmPayloadItem[] = [];

  for (const row of rows) {
    if (!row.selected || row.confirmed) continue;
    if (seen.has(row.envelopeId)) continue;
    if (items.length >= SIGN_OBLIGATION_BATCH_CONFIRM_MAX) break;
    seen.add(row.envelopeId);

    const normalizedCurrency = /^[A-Z]{3}$/.test(row.currency.trim().toUpperCase())
      ? row.currency.trim().toUpperCase()
      : 'VND';
    const normalizedTaxCode =
      row.counterpartyTaxCode.trim() === '' ? null : normalizeTaxCodeDigits(row.counterpartyTaxCode);
    const valueWasEdited = Boolean(row.editedFields?.includes('contractValue'));
    const allowDotThousands = !valueWasEdited && row.proposedByAi && normalizedCurrency !== 'VND';
    const normalizedValue =
      row.contractValue.trim() === ''
        ? null
        : parseDecimalMoneyInput(row.contractValue, { allowDotThousands });
    const noticeTrim = row.renewalNoticeDays.trim();
    const parsedNotice = noticeTrim === '' ? null : Number.parseInt(noticeTrim, 10);

    items.push({
      envelopeId: row.envelopeId,
      counterpartyName: row.counterpartyName.trim().slice(0, 300) || null,
      counterpartyTaxCode: normalizedTaxCode,
      effectiveDate: row.effectiveDate.trim() || null,
      expiryDate: row.expiryDate.trim() || null,
      renewalNoticeDays: parsedNotice !== null && !Number.isNaN(parsedNotice) ? parsedNotice : null,
      autoRenew: row.autoRenew,
      contractValue: normalizedValue,
      currency: normalizedCurrency,
      obligations: normalizeObligationItems(row.obligations, row.proposedByAi).map((o) => ({
        ...(o.id ? { id: o.id } : {}),
        title: o.title,
        dueDate: o.dueDate,
        status: o.status,
        pageNumber: o.pageNumber,
        quoteExcerpt: o.quoteExcerpt,
        proposedByAi: o.proposedByAi,
      })),
    });
  }

  return items;
}
