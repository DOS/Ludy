// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic builder for the printable 1-page A4 Envelope Filing Cover Sheet
// for Vietnam OPC/SME accounting and tax binders (Wave 42B, Slice 128).
// Zero React imports, zero network calls, works 100% with AI off, uses decimal.js (@ludy/l10n-vn)
// for all money formatting/arithmetic, enforces hr_contract/meeting_minutes boundaries,
// and strictly redacts signing links, tokens, OTPs, PINs, and secrets.
import { Decimal } from '@ludy/l10n-vn';
import { extractSignedPricingTable, type SignPricingFieldLike } from '../../lib/sign-pricing-invoice.ts';
import { isConfidentialSignSourceKind } from '../../lib/sign-zalo-handoff.ts';
import {
  VERIFY_QR_PATH,
  buildVerifyQrUrl,
  formatShortSha256,
  normalizeVerifySha256,
} from './verify-fragment.ts';
import {
  parseActingDelegateRoleLabel,
  type ParsedActingDelegate,
} from './acting-delegate.ts';

export type CoverSheetLocale = 'vi' | 'en';

export const COVER_SHEET_MAX_SIGNER_ROWS = 10;
export const COVER_SHEET_MAX_SUMMARY_LINES = 3;
export const COVER_SHEET_MAX_SUMMARY_TERMS = 3;

/** Computes the signer row budget for a single portrait A4 page based on optional sections rendered. */
export function resolveCoverSheetMaxSignerRows(
  hasFinancials: boolean,
  hasApprovedSummary: boolean,
): number {
  let cap = COVER_SHEET_MAX_SIGNER_ROWS;
  if (hasFinancials) cap -= 2;
  if (hasApprovedSummary) cap -= 2;
  return cap;
}

const TITLE_MAX_CHARS = 240;
const ORG_MAX_CHARS = 160;
const NAME_MAX_CHARS = 90;
const ROLE_MAX_CHARS = 100;
const SUMMARY_LINE_MAX_CHARS = 160;
const SUMMARY_SINGLE_LINE_MAX_CHARS = 380;
const TERM_LABEL_MAX_CHARS = 60;
const TERM_VALUE_MAX_CHARS = 120;

const VN_TIME_ZONE = 'Asia/Ho_Chi_Minh';
const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}]/gu;
const CERTIFICATE_CODE_RE = /^[A-Z0-9][A-Z0-9-]{3,63}$/;
const CURRENCY_CODE_RE = /^[A-Z]{3,5}$/;
const DECIMAL_STRING_RE = /^[+-]?\d+(?:\.\d+)?$/;

// Defensive secret/token redaction patterns so accidental pastes in titles or summaries never print.
const SIGNING_URL_SECRET_RE = /(?:https?:\/\/[^\s"'<>]*)?\/-\/sign(?:\/d)?(?:[?#][^\s"'<>]+)/gi;
const QUERY_SECRET_PARAM_RE =
  /([?&#](?:token|access_token|refresh_token|secret|otp|passcode|pin|code|api_key|apikey|sig)=)([^&#\s"'<>]+)/gi;
const BEARER_SECRET_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g;
const PREFIXED_API_SECRET_RE =
  /\b(?:ludy_sk|ludy_tok|ludy_key|sk_live|sk_test|pk_live|pk_test|whsec|ghp|gho|ghs|xoxb|xoxp)_[A-Za-z0-9_-]{6,}\b/g;
const LABELED_OTP_OR_SECRET_RE =
  /\b(?:otp|passcode|mã\s*xác\s*thực|mã\s*otp|mã\s*pin|secret|password|mật\s*khẩu)\s*[:=]\s*[^\s,;)]{3,64}/giu;
const BARE_NUMERIC_PIN_RE = /\bpin\s*[:=]\s*\d{4,12}\b/gi;

const REDACTED_MARKER = '[REDACTED]';

export interface CoverSheetSharedKeyTermLike {
  readonly label: string;
  readonly value: string;
  readonly pageNumber?: number | null | undefined;
  readonly quoteExcerpt?: string | null | undefined;
}

export interface CoverSheetSharedSummaryLike {
  readonly summaryText?: string | null | undefined;
  readonly keyTerms?: readonly CoverSheetSharedKeyTermLike[] | null | undefined;
}

export interface CoverSheetEnvelopeLike {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly sourceKind: string;
  readonly routingMode?: string | null | undefined;
  readonly sealStatus?: string | null | undefined;
  readonly pageCount?: number | null | undefined;
  readonly certificateCode?: string | null | undefined;
  readonly sourceSha256?: string | null | undefined;
  readonly sealedSha256?: string | null | undefined;
  readonly certificateSha256?: string | null | undefined;
  readonly createdAt?: string | null | undefined;
  readonly sentAt?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly declinedAt?: string | null | undefined;
  readonly voidedAt?: string | null | undefined;
  readonly expiredAt?: string | null | undefined;
  readonly sharedSummary?: CoverSheetSharedSummaryLike | null | undefined;
}

export interface CoverSheetSignerLike {
  readonly id: string;
  readonly name: string;
  readonly roleLabel?: string | null | undefined;
  readonly signerRole: string;
  readonly routingOrder?: number | null | undefined;
  readonly status: string;
  readonly signedAt?: string | null | undefined;
  readonly viewedAt?: string | null | undefined;
  readonly declinedAt?: string | null | undefined;
  readonly otpVerifiedAt?: string | null | undefined;
  readonly delegatedFromName?: string | null | undefined;
}

export interface CoverSheetDepositLike {
  readonly amountMode?: string | null | undefined;
  readonly amount?: string | null | undefined;
  readonly formulaFieldKey?: string | null | undefined;
  readonly depositPercent?: number | null | undefined;
  readonly currency?: string | null | undefined;
  readonly dueDays?: number | null | undefined;
  readonly signerNoticeAt?: string | null | undefined;
  readonly signerProofFilename?: string | null | undefined;
}

export interface CoverSheetMoneyOverride {
  readonly amount: string;
  readonly currency?: string | null | undefined;
}

export interface CoverSheetFieldLike extends SignPricingFieldLike {
  readonly formula?: { readonly currency?: string | null | undefined } | null | undefined;
}

export interface CoverSheetDocumentLike {
  readonly sourceSha256?: string | null | undefined;
  readonly docIndex?: number | null | undefined;
}

export interface EnvelopeCoverSheetInput {
  readonly envelope: CoverSheetEnvelopeLike;
  readonly signers: readonly CoverSheetSignerLike[];
  readonly documents?: readonly CoverSheetDocumentLike[] | null | undefined;
  readonly fields?: readonly CoverSheetFieldLike[] | null | undefined;
  readonly deposit?: CoverSheetDepositLike | null | undefined;
  readonly contractValue?: CoverSheetMoneyOverride | null | undefined;
  readonly orgName?: string | null | undefined;
  readonly origin?: string | null | undefined;
  readonly locale: CoverSheetLocale;
  readonly generatedAtIso?: string | null | undefined;
}

export interface CoverSheetSignerRow {
  readonly id: string;
  readonly order: number;
  readonly name: string;
  readonly roleLabel: string | null;
  readonly signerRole: 'signer' | 'approver' | 'cc';
  readonly status: string;
  readonly signedAtLabel: string | null;
  readonly viewedAtLabel: string | null;
  readonly otpVerified: boolean;
  readonly delegatedFromName: string | null;
  readonly actingDelegate: ParsedActingDelegate | null;
}

export interface CoverSheetFinancials {
  readonly contractValueFormatted: string | null;
  readonly contractValueDecimal: string | null;
  readonly contractCurrency: string;
  readonly depositAmountFormatted: string | null;
  readonly depositAmountDecimal: string | null;
  readonly depositCurrency: string;
  readonly depositPercent: number | null;
  readonly depositProofRecorded: boolean;
  readonly depositNoticeRecorded: boolean;
}

export interface CoverSheetApprovedSummary {
  readonly lines: readonly string[];
  readonly keyTerms: ReadonlyArray<{ readonly label: string; readonly value: string }>;
}

export interface EnvelopeCoverSheetModel {
  readonly envelopeId: string;
  readonly title: string;
  readonly orgName: string | null;
  readonly status: string;
  readonly sealStatus: string | null;
  readonly sourceKind: string;
  readonly isConfidential: boolean;
  readonly routingMode: 'parallel' | 'sequential' | null;
  readonly pageCount: number | null;
  readonly certificateCode: string | null;
  readonly documentSha256: string | null;
  readonly shortSha256: string | null;
  readonly sha256Source: 'sealed' | 'source' | null;
  readonly certificateSha256Short: string | null;
  readonly verifyQrUrl: string | null;
  readonly verifyPath: string | null;
  readonly timestamps: {
    readonly createdAt: string | null;
    readonly sentAt: string | null;
    readonly completedAt: string | null;
    readonly expiresAt: string | null;
    readonly generatedAt: string | null;
  };
  readonly signers: readonly CoverSheetSignerRow[];
  readonly actingDelegateCount: number;
  readonly totalRecipients: number;
  readonly omittedSignersCount: number;
  readonly signerCounts: {
    readonly totalSigners: number;
    readonly signedSigners: number;
    readonly totalApprovers: number;
    readonly approvedApprovers: number;
    readonly ccCount: number;
  };
  readonly financials: CoverSheetFinancials | null;
  readonly approvedSummary: CoverSheetApprovedSummary | null;
}

/** Strips invisible format characters and redacts signing links, tokens, OTPs, PINs, and secrets from free text. */
export function redactCoverSheetText(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\p{Cf}/gu, '')
    .replace(SIGNING_URL_SECRET_RE, REDACTED_MARKER)
    .replace(QUERY_SECRET_PARAM_RE, `$1${REDACTED_MARKER}`)
    .replace(BEARER_SECRET_RE, `Bearer ${REDACTED_MARKER}`)
    .replace(JWT_TOKEN_RE, REDACTED_MARKER)
    .replace(PREFIXED_API_SECRET_RE, REDACTED_MARKER)
    .replace(LABELED_OTP_OR_SECRET_RE, REDACTED_MARKER)
    .replace(BARE_NUMERIC_PIN_RE, REDACTED_MARKER);
}

/** Cleans a single-line display string, strips control chars, redacts secrets, and caps length. */
export function cleanCoverSheetLine(
  value: string | null | undefined,
  maxLength = TITLE_MAX_CHARS,
): string {
  const redacted = redactCoverSheetText(value);
  const cleaned = redacted.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

/** Formats an ISO timestamp in Vietnam timezone (Asia/Ho_Chi_Minh, GMT+7) for VI or EN binder sheets. */
export function formatCoverSheetTimestamp(
  iso: string | null | undefined,
  locale: CoverSheetLocale,
): string | null {
  if (typeof iso !== 'string' || !iso.trim()) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'vi-VN', {
    timeZone: VN_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(parsed);
}

function normalizeCurrencyCode(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return 'VND';
  const upper = raw.trim().toUpperCase();
  return CURRENCY_CODE_RE.test(upper) ? upper : 'VND';
}

function parseNonNegativeDecimal(raw: string | null | undefined): InstanceType<typeof Decimal> | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/\s+/g, '');
  if (!cleaned || !DECIMAL_STRING_RE.test(cleaned)) return null;
  try {
    const dec = new Decimal(cleaned);
    if (!dec.isFinite() || dec.isNegative()) return null;
    return dec;
  } catch {
    return null;
  }
}

/**
 * Formats a non-negative decimal money string via decimal.js (@ludy/l10n-vn) without JS float conversion.
 * Uses Vietnam grouping (`.`) for `vi` and international grouping (`,`) for `en`.
 */
export function formatCoverSheetMoney(
  rawAmount: string | null | undefined,
  currency: string | null | undefined,
  locale: CoverSheetLocale,
): string | null {
  const dec = parseNonNegativeDecimal(rawAmount);
  if (!dec) return null;
  const normalizedCurrency = normalizeCurrencyCode(currency);
  const fixed = dec.toFixed();
  const [intPart = '0', rawFrac = ''] = fixed.split('.');
  const trimmedFrac = rawFrac.replace(/0+$/, '');
  const groupSep = locale === 'en' ? ',' : '.';
  const decSep = locale === 'en' ? '.' : ',';
  const groupedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, groupSep);
  const formattedNumber = trimmedFrac ? `${groupedInt}${decSep}${trimmedFrac}` : groupedInt;
  return `${formattedNumber} ${normalizedCurrency}`;
}

function normalizeCertificateCode(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  return CERTIFICATE_CODE_RE.test(upper) ? upper : null;
}

function normalizeSignerRole(raw: string | null | undefined): 'signer' | 'approver' | 'cc' {
  if (raw === 'approver') return 'approver';
  if (raw === 'cc') return 'cc';
  return 'signer';
}

interface ExtractedFieldAmount {
  readonly amount: InstanceType<typeof Decimal>;
  readonly currency: string | null;
}

function normalizeFormulaCurrency(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (!upper || upper === 'NONE') return null;
  return CURRENCY_CODE_RE.test(upper) ? upper : null;
}

function extractFieldDecimalByKey(
  fields: readonly CoverSheetFieldLike[] | null | undefined,
  fieldKey: string | null | undefined,
): ExtractedFieldAmount | null {
  if (!fields || fields.length === 0 || typeof fieldKey !== 'string') return null;
  const target = fieldKey.trim();
  if (!target) return null;
  for (const field of fields) {
    if ((field.fieldKey ?? '').trim() !== target) continue;
    const formulaCurrency = normalizeFormulaCurrency(field.formula?.currency);
    if (field.fieldType === 'pricing_table') {
      const pricing = extractSignedPricingTable([field]);
      const parsedPricing = parseNonNegativeDecimal(pricing?.grandTotal);
      if (parsedPricing) return { amount: parsedPricing, currency: 'VND' };
    }
    const direct = parseNonNegativeDecimal(field.valueText);
    if (direct) return { amount: direct, currency: formulaCurrency };
  }
  return null;
}

function buildFinancials(
  input: EnvelopeCoverSheetInput,
  isConfidential: boolean,
): CoverSheetFinancials | null {
  if (isConfidential) return null;

  const depositCurrency = normalizeCurrencyCode(input.deposit?.currency ?? 'VND');
  let contractCurrency = normalizeCurrencyCode(
    input.contractValue?.currency ?? input.deposit?.currency ?? 'VND',
  );
  let contractDec = parseNonNegativeDecimal(input.contractValue?.amount);

  if (!contractDec && input.fields && input.fields.length > 0) {
    const pricing = extractSignedPricingTable(input.fields);
    if (pricing?.grandTotal) {
      contractDec = parseNonNegativeDecimal(pricing.grandTotal);
      contractCurrency = 'VND';
    }
  }

  const hasFormulaFieldKey = Boolean(input.deposit?.formulaFieldKey?.trim());
  const formulaField = hasFormulaFieldKey
    ? extractFieldDecimalByKey(input.fields, input.deposit?.formulaFieldKey)
    : null;
  const isUnsupportedFormulaCurrency =
    formulaField !== null &&
    formulaField.currency !== null &&
    formulaField.currency !== depositCurrency;

  if (!contractDec && formulaField && !isUnsupportedFormulaCurrency) {
    contractDec = formulaField.amount;
    contractCurrency = formulaField.currency ?? depositCurrency;
  }

  const depositPercent =
    typeof input.deposit?.depositPercent === 'number' &&
    Number.isInteger(input.deposit.depositPercent) &&
    input.deposit.depositPercent >= 1 &&
    input.deposit.depositPercent <= 100
      ? input.deposit.depositPercent
      : null;

  let depositDec = parseNonNegativeDecimal(input.deposit?.amount);
  if (!depositDec && input.deposit?.amountMode === 'formula' && depositPercent !== null) {
    let formulaBase: InstanceType<typeof Decimal> | null = null;
    if (hasFormulaFieldKey) {
      formulaBase = formulaField && !isUnsupportedFormulaCurrency ? formulaField.amount : null;
    } else if (contractCurrency === depositCurrency) {
      formulaBase = contractDec;
    }
    if (formulaBase) {
      const scale = depositCurrency === 'VND' ? 0 : 2;
      depositDec = formulaBase
        .times(depositPercent)
        .div(100)
        .toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
    }
  }

  const depositProofRecorded = Boolean(input.deposit?.signerProofFilename?.trim());
  const depositNoticeRecorded = Boolean(input.deposit?.signerNoticeAt?.trim());

  if (!contractDec && !depositDec && depositPercent === null) {
    return null;
  }

  const contractDecimalStr = contractDec ? contractDec.toFixed() : null;
  const depositDecimalStr = depositDec ? depositDec.toFixed() : null;

  return {
    contractValueFormatted: contractDecimalStr
      ? formatCoverSheetMoney(contractDecimalStr, contractCurrency, input.locale)
      : null,
    contractValueDecimal: contractDecimalStr,
    contractCurrency,
    depositAmountFormatted: depositDecimalStr
      ? formatCoverSheetMoney(depositDecimalStr, depositCurrency, input.locale)
      : null,
    depositAmountDecimal: depositDecimalStr,
    depositCurrency,
    depositPercent,
    depositProofRecorded,
    depositNoticeRecorded,
  };
}

function buildApprovedSummary(
  sharedSummary: CoverSheetSharedSummaryLike | null | undefined,
  isConfidential: boolean,
): CoverSheetApprovedSummary | null {
  if (isConfidential || !sharedSummary) return null;

  const lines: string[] = [];
  if (typeof sharedSummary.summaryText === 'string' && sharedSummary.summaryText.trim()) {
    const normalizedText = redactCoverSheetText(sharedSummary.summaryText)
      .replace(/\r\n?/g, '\n')
      .trim();
    const rawLines = normalizedText
      .split('\n')
      .map((line) => line.replace(CONTROL_CHARS_RE, ' ').replace(/[ \t]+/g, ' ').trim())
      .filter((line) => line.length > 0);
    if (rawLines.length === 1) {
      const single = rawLines[0] ?? '';
      lines.push(
        single.length <= SUMMARY_SINGLE_LINE_MAX_CHARS
          ? single
          : `${single.slice(0, SUMMARY_SINGLE_LINE_MAX_CHARS - 3).trimEnd()}...`,
      );
    } else {
      for (const line of rawLines.slice(0, COVER_SHEET_MAX_SUMMARY_LINES)) {
        lines.push(
          line.length <= SUMMARY_LINE_MAX_CHARS
            ? line
            : `${line.slice(0, SUMMARY_LINE_MAX_CHARS - 3).trimEnd()}...`,
        );
      }
    }
  }

  const keyTerms: Array<{ readonly label: string; readonly value: string }> = [];
  if (Array.isArray(sharedSummary.keyTerms)) {
    for (const term of sharedSummary.keyTerms) {
      if (keyTerms.length >= COVER_SHEET_MAX_SUMMARY_TERMS) break;
      const label = cleanCoverSheetLine(term.label, TERM_LABEL_MAX_CHARS);
      const value = cleanCoverSheetLine(term.value, TERM_VALUE_MAX_CHARS);
      if (label && value) {
        keyTerms.push({ label, value });
      }
    }
  }

  if (lines.length === 0 && keyTerms.length === 0) return null;
  return { lines, keyTerms };
}

function resolvePrimaryDocumentSha256(
  documents: readonly CoverSheetDocumentLike[] | null | undefined,
): string | null {
  if (!documents || documents.length === 0) return null;
  let primaryDoc: CoverSheetDocumentLike | null = null;
  let bestIndex = Number.MAX_SAFE_INTEGER;
  for (const doc of documents) {
    const idx =
      typeof doc.docIndex === 'number' && Number.isFinite(doc.docIndex)
        ? doc.docIndex
        : Number.MAX_SAFE_INTEGER;
    if (primaryDoc === null || idx < bestIndex) {
      primaryDoc = doc;
      bestIndex = idx;
    }
  }
  return normalizeVerifySha256(primaryDoc?.sourceSha256);
}

/**
 * Builds the deterministic, secret-free 1-page A4 binder cover sheet view model.
 * Strictly enforces hr_contract/meeting_minutes boundaries, decimal.js money formatting,
 * offline #sha256= verification QR URL construction, and AI-off parity.
 */
export function buildEnvelopeCoverSheet(input: EnvelopeCoverSheetInput): EnvelopeCoverSheetModel {
  const { envelope, locale } = input;
  const sourceKind = cleanCoverSheetLine(envelope.sourceKind, 48) || 'standalone';
  const isConfidential = isConfidentialSignSourceKind(sourceKind);

  const sealedSha256 = normalizeVerifySha256(envelope.sealedSha256);
  const primaryDocSha256 = resolvePrimaryDocumentSha256(input.documents);
  const sourceSha256 = primaryDocSha256 ?? normalizeVerifySha256(envelope.sourceSha256);
  const documentSha256 = sealedSha256 ?? sourceSha256;
  const sha256Source: 'sealed' | 'source' | null = sealedSha256
    ? 'sealed'
    : sourceSha256
      ? 'source'
      : null;

  const resolvedOrigin =
    input.origin !== undefined
      ? input.origin
      : typeof window !== 'undefined'
        ? (window.location?.origin ?? null)
        : null;

  const verifyQrUrl = buildVerifyQrUrl(resolvedOrigin, documentSha256);
  const verifyPath = documentSha256 ? `${VERIFY_QR_PATH}#sha256=${documentSha256}` : null;

  const sortedSigners = [...input.signers]
    .map((signer, originalIndex) => ({ signer, originalIndex }))
    .sort((a, b) => {
      const orderA =
        typeof a.signer.routingOrder === 'number' && Number.isFinite(a.signer.routingOrder)
          ? a.signer.routingOrder
          : Number.MAX_SAFE_INTEGER;
      const orderB =
        typeof b.signer.routingOrder === 'number' && Number.isFinite(b.signer.routingOrder)
          ? b.signer.routingOrder
          : Number.MAX_SAFE_INTEGER;
      if (orderA !== orderB) return orderA - orderB;
      return a.originalIndex - b.originalIndex;
    });

  const allSignerRows: CoverSheetSignerRow[] = sortedSigners.map(({ signer }, idx) => {
    const role = normalizeSignerRole(signer.signerRole);
    const order =
      typeof signer.routingOrder === 'number' && Number.isInteger(signer.routingOrder) && signer.routingOrder > 0
        ? signer.routingOrder
        : idx + 1;
    const roleLabel = cleanCoverSheetLine(signer.roleLabel, ROLE_MAX_CHARS) || null;
    const delegatedFromName = cleanCoverSheetLine(signer.delegatedFromName, NAME_MAX_CHARS) || null;
    const actingDelegate = parseActingDelegateRoleLabel(roleLabel);
    return {
      id: cleanCoverSheetLine(signer.id, 64) || `signer-${idx + 1}`,
      order,
      name: cleanCoverSheetLine(signer.name, NAME_MAX_CHARS) || '-',
      roleLabel,
      signerRole: role,
      status: cleanCoverSheetLine(signer.status, 32) || 'pending',
      signedAtLabel: formatCoverSheetTimestamp(signer.signedAt, locale),
      viewedAtLabel: formatCoverSheetTimestamp(signer.viewedAt, locale),
      otpVerified: Boolean(signer.otpVerifiedAt),
      delegatedFromName,
      actingDelegate,
    };
  });

  const financials = buildFinancials(input, isConfidential);
  const approvedSummary = buildApprovedSummary(envelope.sharedSummary, isConfidential);
  const maxSignerRows = resolveCoverSheetMaxSignerRows(
    financials !== null,
    approvedSummary !== null,
  );
  const visibleSigners = allSignerRows.slice(0, maxSignerRows);
  const omittedSignersCount = Math.max(0, allSignerRows.length - visibleSigners.length);

  const signerEntries = allSignerRows.filter((row) => row.signerRole === 'signer');
  const approverEntries = allSignerRows.filter((row) => row.signerRole === 'approver');
  const ccEntries = allSignerRows.filter((row) => row.signerRole === 'cc');

  const generatedIso =
    input.generatedAtIso !== undefined ? input.generatedAtIso : new Date().toISOString();

  const pageCount =
    typeof envelope.pageCount === 'number' && Number.isInteger(envelope.pageCount) && envelope.pageCount > 0
      ? envelope.pageCount
      : null;

  const routingMode: 'parallel' | 'sequential' | null =
    envelope.routingMode === 'sequential'
      ? 'sequential'
      : envelope.routingMode === 'parallel'
        ? 'parallel'
        : null;

  const certificateSha256 = normalizeVerifySha256(envelope.certificateSha256);

  const actingDelegateCount = allSignerRows.filter((row) => row.actingDelegate !== null).length;

  return {
    envelopeId: cleanCoverSheetLine(envelope.id, 64),
    title:
      cleanCoverSheetLine(envelope.title, TITLE_MAX_CHARS) ||
      (locale === 'en' ? 'Untitled envelope' : 'Hồ sơ ký'),
    orgName: cleanCoverSheetLine(input.orgName, ORG_MAX_CHARS) || null,
    status: cleanCoverSheetLine(envelope.status, 32) || 'draft',
    sealStatus: cleanCoverSheetLine(envelope.sealStatus, 32) || null,
    sourceKind,
    isConfidential,
    routingMode,
    pageCount,
    certificateCode: normalizeCertificateCode(envelope.certificateCode),
    documentSha256,
    shortSha256: documentSha256 ? formatShortSha256(documentSha256, 12) : null,
    sha256Source,
    certificateSha256Short: certificateSha256 ? formatShortSha256(certificateSha256, 12) : null,
    verifyQrUrl,
    verifyPath,
    timestamps: {
      createdAt: formatCoverSheetTimestamp(envelope.createdAt, locale),
      sentAt: formatCoverSheetTimestamp(envelope.sentAt, locale),
      completedAt: formatCoverSheetTimestamp(envelope.completedAt, locale),
      expiresAt: formatCoverSheetTimestamp(envelope.expiresAt, locale),
      generatedAt: formatCoverSheetTimestamp(generatedIso, locale),
    },
    signers: visibleSigners,
    actingDelegateCount,
    totalRecipients: allSignerRows.length,
    omittedSignersCount,
    signerCounts: {
      totalSigners: signerEntries.length,
      signedSigners: signerEntries.filter((row) => row.status === 'signed' || row.signedAtLabel !== null).length,
      totalApprovers: approverEntries.length,
      approvedApprovers: approverEntries.filter((row) => row.status === 'signed' || row.signedAtLabel !== null).length,
      ccCount: ccEntries.length,
    },
    financials,
    approvedSummary,
  };
}
