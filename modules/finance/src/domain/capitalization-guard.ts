// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain detector for the Circular 45/2013/TT-BTC Capitalization Guard (issue #10815).
// Evaluates non-voided debit lines posted to expense prefixes 641, 642, 627, 154 (TT133 and TT99),
// flags >= 30,000,000 VND lines as tscd_candidate (high severity, zero false negatives) and
// 10,000,000..29,999,999 VND lines matching tangible-tool or multi-period heuristics as
// prepaid_candidate (medium severity), excludes reversed/fixed-asset-linked/already-reclassified
// lines, and builds balanced human-approved journal_voucher proposal drafts using decimal.js.
// Pure domain module: imports only @ludy/kernel-contract and @ludy/l10n-vn (passes depcruise domain-pure).
import {
  CAPITALIZATION_EXPENSE_PREFIXES,
  CAPITALIZATION_GUARD_LIMIT_DEFAULT,
  CAPITALIZATION_GUARD_LIMIT_MAX,
  JOURNAL_VOUCHER_COMMAND,
  JOURNAL_VOUCHER_KIND,
  LEGAL_REF_TT45_ART3,
  LEGAL_REF_TT96_ART4,
  type CapitalizationAmountBand,
  type CapitalizationCandidateKind,
  type CapitalizationConfidence,
  type CapitalizationExpensePrefix,
  type CapitalizationGuardCandidate,
  type CapitalizationGuardClassification,
  type CapitalizationGuardReport,
  type CapitalizationLegalRefId,
  type CapitalizationReclassificationProposal,
  type CapitalizationSeverity,
} from '@ludy/kernel-contract';
import { Decimal, money, sum, toMoney, type DecimalValue } from '@ludy/l10n-vn';

export const CAPITALIZATION_TSCD_THRESHOLD_VND = '30000000';
export const CAPITALIZATION_PREPAID_MIN_VND = '10000000';
export const CAPITALIZATION_PREPAID_MAX_VND = '29999999';
export const CAPITALIZATION_BAND_15M_VND = '15000000';
export const CAPITALIZATION_BAND_100M_VND = '100000000';
export const CAPITALIZATION_BAND_500M_VND = '500000000';
export const CAPITALIZATION_RECLASS_TAG_PREFIX = '[cap-reclass:';

const MAX_VOUCHER_DESC_LEN = 300;
const MAX_VOUCHER_MEMO_LEN = 300;
const MAX_SANITIZED_DESC_LEN = 160;

export interface CapitalizationBooksRow {
  regime: string;
  version: string;
  effectiveFrom: string;
}

export interface RawExpenseDebitLine {
  entryId: string;
  lineNo: number;
  entryDate: string;
  sourceType: string;
  sourceId: string | null;
  invoiceNumber: string | null;
  invoiceSeries: string | null;
  partyId: string | null;
  partyName: string | null;
  partyTaxCode: string | null;
  accountCode: string;
  debitAmount: string;
  creditAmount?: string | undefined;
  description: string;
  /** Pure item description (e.g. purchase_line.description) without vendor-bearing journal memo. */
  aiDescription?: string | undefined;
  /** Single highest-amount item description on a multi-line purchase invoice for tangible vs intangible classification. */
  dominantItemDescription?: string | undefined;
  /** Pre-sanitized description produced via PiiShield in the query/agent layer when available. */
  sanitizedDescription?: string | undefined;
  isReversed?: boolean | undefined;
  isReversal?: boolean | undefined;
  isVoided?: boolean | undefined;
  isDepreciationOrClosing?: boolean | undefined;
  hasActiveFixedAsset?: boolean | undefined;
}

export interface PriorReclassificationCredit {
  entryId: string;
  entryDate: string;
  creditAccountCode: string;
  creditAmount: string;
  hasAssetDebit: boolean;
  description: string;
  memo: string | null;
}

export interface PendingReclassificationProposal {
  id: string;
  description: string;
}

export interface DetectCapitalizationGuardInput {
  legalEntityId: string;
  regime: 'tt133' | 'tt99';
  chartVersion: string;
  fromDate: string;
  toDate: string;
  lockedThrough: string | null;
  openFallbackDate: string;
  /** Entity books rows so each proposal picks the chart in force on its actual date. */
  booksRows?: readonly CapitalizationBooksRow[] | undefined;
  /** True when the underlying bounded SQL scan hit its safety cap before domain filtering. */
  scanCapped?: boolean | undefined;
  lines: readonly RawExpenseDebitLine[];
  priorReclassifications: readonly PriorReclassificationCredit[];
  /** Bounded pending finance.journal_voucher.record proposals for deduplicating in-flight requests. */
  pendingProposals?: readonly PendingReclassificationProposal[] | undefined;
  limit?: number | undefined;
  language?: 'vi' | 'en' | undefined;
}

interface HeuristicRule {
  readonly label: string;
  readonly pattern: RegExp;
}

// Diacritic-insensitive tangible-tool (CCDC) and multi-period prepaid heuristics (VI + EN).
// Matched against normalized ASCII text (lowercase, NFD marks stripped, đ -> d).
const PREPAID_HEURISTIC_RULES: readonly HeuristicRule[] = [
  { label: 'ccdc_tool', pattern: /\b(?:cong cu dung cu|cong cu|dung cu|ccdc|tools?|equipment|thiet bi)\b/i },
  {
    label: 'it_hardware',
    pattern:
      /\b(?:laptop|macbook|may tinh|workstation|server|may chu|man hinh|monitor|may in|printer|may chieu|projector|may photocopy|photocopier|may scan|scanner|may cham cong|camera|router|switch|nas|ups|ipad|tablet)\b/i,
  },
  {
    label: 'office_furniture_appliance',
    pattern:
      /\b(?:dieu hoa|may lanh|air conditioner|tu lanh|ban ghe|tu ke|noi that|furniture|desk|chair|cabinet|machinery|may moc)\b/i,
  },
  {
    label: 'software_subscription',
    pattern:
      /\b(?:phan mem|software|ban quyen|license|licence|subscription|goi nam|gia han nam|annual|yearly|saas|cloud|hosting|ten mien|domain)\b/i,
  },
  {
    label: 'insurance_rent_prepaid',
    pattern:
      /\b(?:bao hiem(?!\s+(?:xa hoi|y te|that nghiep))|insurance|thue van phong|thue nha|thue mat bang|thue kho|office rent|warehouse rent|rent|lease|tien thue|chi phi tra truoc|tra truoc|prepaid|phan bo|amortiz[a-z]*)\b/i,
  },
  {
    label: 'multi_period_term',
    pattern:
      /(?:\b(?:6 thang|12 thang|18 thang|24 thang|36 thang|6 months|12 months|18 months|24 months|36 months|1 year|2 years|3 years|multi period|nhieu ky|bao tri nam|annual maintenance)\b|(?<!\b(?:thang|quy)\s)\b(?:1 nam|2 nam|3 nam)\b(?!\s+\d{4}))/i,
  },
];

const INTANGIBLE_ASSET_RE =
  /\b(?:phan mem|software|ban quyen|license|licence|erp|crm license|quyen su dung dat|thuong hieu|trademark|sang che|patent|copyright|website|source code|ma nguon|ung dung|app development)\b/i;

const IT_OR_SOFTWARE_RE =
  /\b(?:laptop|macbook|may tinh|pc|server|may chu|workstation|phan mem|software|ban quyen|license|licence|erp|website|app)\b/i;
const VEHICLE_RE = /\b(?:o to|xe tai|xe hoi|xe ban tai|vehicle|truck|van|car)\b/i;
const ANNUAL_SERVICE_PREPAID_RE =
  /\b(?:bao hiem(?!\s+(?:xa hoi|y te|that nghiep))|insurance|thue van phong|office rent|rent|lease|subscription|gia han|annual|yearly|12 thang|1 nam|domain|ten mien|hosting|cloud|saas)\b/i;
const PERIOD_SERVICE_HINT_RE =
  /\b(?:marketing|quang cao|ads|facebook ads|google ads|tiktok ads|truyen thong|pr|event|su kien|tu van|consulting|outsourcing|gia cong|dich vu|service fee|audit|kiem toan|luat su|legal fee)\b/i;

const FALLBACK_COMPANY_RE =
  /(?<![\p{L}\p{N}])(?:công\s+ty\s+(?:tnhh|cổ\s+phần|cp|mtv|tư\s+nhân|hợp\s+danh)|cong\s+ty\s+(?:tnhh|co\s+phan|cp|mtv|tu\s+nhan|hop\s+danh)|cty\s+(?:tnhh|cp)|ctcp|doanh\s+nghiệp\s+tư\s+nhân|doanh\s+nghiep\s+tu\s+nhan|dntn|hộ\s+kinh\s+doanh|ho\s+kinh\s+doanh|hkd)\b[^,;|\n-]*/giu;
const FALLBACK_INVOICE_RE =
  /(?<![\p{L}\p{N}])(?:hđ|hd|hóa\s+đơn|hoa\s+don|invoice|inv|số\s+hđ|so\s+hd)\s*(?:số|so|no\.?|#|:)?\s*[a-z0-9/-]{3,24}\b/giu;
const FALLBACK_EMAIL_RE =
  /(?<![\p{L}\p{N}_.%+-])[\p{L}\p{N}_%+-]+(?:\.[\p{L}\p{N}_%+-]+)*@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?![\p{L}\p{N}-])/giu;
const FALLBACK_FORMATTED_MONEY_RE =
  /(?<![\p{L}\p{N}])\d{1,3}(?:[.,\s]\d{3})+(?:[.,]\d{1,4})?(?:\s*(?:đ|₫|vnđ|vnd|đồng|dong))?(?![\p{L}\p{N}])/giu;
const FALLBACK_LONG_DIGITS_RE = /(?<![\p{L}\p{N}])\d{7,20}(?:-\d{3})?(?![\p{L}\p{N}])/gu;
const FALLBACK_LABEL_RE =
  /(?<![\p{L}\p{N}])(?:mst|mã\s+số\s+thuế|ma\s+so\s+thue|stk|tknh|số\s+tài\s+khoản|so\s+tai\s+khoan|lh|liên\s+hệ)\s*[:#.-]?\s*/giu;

export function normalizeCapitalizationText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function resolveCapitalizationExpensePrefix(
  accountCode: string,
): CapitalizationExpensePrefix | null {
  const trimmed = accountCode.trim();
  for (const prefix of CAPITALIZATION_EXPENSE_PREFIXES) {
    if (trimmed.startsWith(prefix)) return prefix;
  }
  return null;
}

export function classifyCapitalizationAmountBand(
  amountVnd: string | DecimalValue,
): CapitalizationAmountBand {
  const amt = typeof amountVnd === 'string' ? money(amountVnd) : amountVnd;
  if (amt.lessThan(CAPITALIZATION_BAND_15M_VND)) return '10m_to_15m';
  if (amt.lessThan(CAPITALIZATION_TSCD_THRESHOLD_VND)) return '15m_to_30m';
  if (amt.lessThan(CAPITALIZATION_BAND_100M_VND)) return '30m_to_100m';
  if (amt.lessThan(CAPITALIZATION_BAND_500M_VND)) return '100m_to_500m';
  return 'over_500m';
}

export function matchPrepaidHeuristics(description: string): string[] {
  const normalized = normalizeCapitalizationText(description);
  if (!normalized) return [];
  const matched: string[] = [];
  for (const rule of PREPAID_HEURISTIC_RULES) {
    if (rule.pattern.test(normalized)) {
      matched.push(rule.label);
    }
  }
  return matched;
}

export function isIntangibleAssetDescription(description: string): boolean {
  const normalized = normalizeCapitalizationText(description);
  return normalized.length > 0 && INTANGIBLE_ASSET_RE.test(normalized);
}

export function suggestCapitalizationAssetAccount(
  kind: CapitalizationCandidateKind,
  regime: 'tt133' | 'tt99',
  description: string,
): string {
  if (kind === 'prepaid_candidate') return '242';
  const intangible = isIntangibleAssetDescription(description);
  if (regime === 'tt99') {
    return intangible ? '213' : '211';
  }
  // Under Circular 133/2016, account 213 does not exist; intangible fixed assets use 2113 and tangible use 2111.
  return intangible ? '2113' : '2111';
}

export function buildReclassificationTag(entryId: string, lineNo: number): string {
  return `${CAPITALIZATION_RECLASS_TAG_PREFIX}${entryId.toLowerCase()}:${lineNo}]`;
}

/**
 * Maps an expense account across TT133 <-> TT99 chart switches when a reclassification voucher
 * posts into a different regime than the original expense entry (e.g. locked TT133 year -> open TT99 year).
 * Under TT133, 6421 is selling expense and 6422 is admin expense; under TT99, 6421/6422 mean
 * management staff/materials, while 641 is selling expense and 642 is admin expense.
 */
export function resolveCrossRegimeCreditAccount(
  originalAccount: string,
  entryRegime: 'tt133' | 'tt99',
  proposalRegime: 'tt133' | 'tt99',
): string {
  const trimmed = originalAccount.trim();
  if (entryRegime === proposalRegime) return trimmed;
  if (entryRegime === 'tt133' && proposalRegime === 'tt99') {
    if (trimmed.startsWith('6421')) return '641';
    if (trimmed.startsWith('6422')) return '642';
    return trimmed;
  }
  if (entryRegime === 'tt99' && proposalRegime === 'tt133') {
    if (trimmed.startsWith('641')) return '6421';
    if (trimmed.startsWith('642')) return '6422';
    if (trimmed.startsWith('627')) return '154';
    return trimmed;
  }
  return trimmed;
}

function resolveBooksRegimeOnDate(
  booksRows: readonly CapitalizationBooksRow[] | undefined,
  date: string,
  fallbackRegime: 'tt133' | 'tt99',
): 'tt133' | 'tt99' {
  if (!booksRows || booksRows.length === 0) return fallbackRegime;
  let best: CapitalizationBooksRow | null = null;
  for (const row of booksRows) {
    if (row.effectiveFrom <= date && (best === null || row.effectiveFrom > best.effectiveFrom)) {
      best = row;
    }
  }
  if (!best) return 'tt133';
  return best.regime === 'tt99' ? 'tt99' : 'tt133';
}

function fallbackSanitizeDescription(
  raw: string,
  partyName: string | null,
  partyTaxCode: string | null,
): string {
  let out = raw.normalize('NFC');
  if (partyName && partyName.trim() !== '') {
    out = out.replace(new RegExp(escapeRegExp(partyName.trim()), 'giu'), ' ');
  }
  if (partyTaxCode && partyTaxCode.trim() !== '') {
    out = out.replace(new RegExp(escapeRegExp(partyTaxCode.trim()), 'giu'), ' ');
  }
  const cleaned = out
    .replace(/\p{Cc}+/gu, ' ')
    .replace(FALLBACK_EMAIL_RE, ' ')
    .replace(FALLBACK_COMPANY_RE, ' ')
    .replace(FALLBACK_INVOICE_RE, ' ')
    .replace(FALLBACK_LABEL_RE, ' ')
    .replace(FALLBACK_FORMATTED_MONEY_RE, ' ')
    .replace(FALLBACK_LONG_DIGITS_RE, ' ')
    .replace(/[\s,;|/-]+/g, ' ')
    .trim();
  if (cleaned === '') return 'expense line item';
  return cleaned.slice(0, MAX_SANITIZED_DESC_LEN).trim();
}

function normalizeInvoiceRef(value: string | null): string | null {
  if (!value) return null;
  const squeezed = value.trim().replace(/\s+/g, '');
  if (squeezed.length < 3) return null;
  if (/^\d+$/.test(squeezed)) {
    const stripped = squeezed.replace(/^0+(?=\d)/, '');
    return stripped.length >= 3 ? stripped : squeezed;
  }
  return squeezed.toLowerCase();
}

const ANY_RECLASS_TAG_RE = /\[cap-reclass:[0-9a-f-]+:\d+\]/i;
const ANY_RECLASS_TAG_GLOBAL_RE = /\[cap-reclass:[0-9a-f-]+:\d+\]/gi;
const INVOICE_CONTEXT_MARKER_RE = /(?<![\p{L}\p{N}])(?:hđ|hd|hóa\s+đơn|hoa\s+don|invoice|inv)(?![\p{L}\p{N}])/iu;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesInvoiceReference(
  text: string,
  invoiceRef: string,
  invoiceSeries: string | null,
  requireSeriesMatch: boolean,
): boolean {
  if (!INVOICE_CONTEXT_MARKER_RE.test(text)) return false;
  if (requireSeriesMatch) {
    if (!invoiceSeries || invoiceSeries.trim() === '') return false;
    const seriesRe = new RegExp(`(?<![a-z0-9])${escapeRegExp(invoiceSeries.trim())}(?![a-z0-9])`, 'i');
    if (!seriesRe.test(text)) return false;
  }
  if (/^\d+$/.test(invoiceRef)) {
    const re = new RegExp(`(?<!\\d)0*${escapeRegExp(invoiceRef)}(?!\\d)`);
    return re.test(text);
  }
  const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(invoiceRef)}(?![a-z0-9])`, 'i');
  return re.test(text);
}

export function isExcludedByPriorReclassification(
  line: Pick<
    RawExpenseDebitLine,
    'entryId' | 'lineNo' | 'entryDate' | 'accountCode' | 'sourceId' | 'invoiceNumber'
  > & {
    invoiceSeries?: string | null | undefined;
    netAmount: DecimalValue;
    ambiguousInvoiceNumber?: boolean | undefined;
    mappedCreditAccount?: string | undefined;
    entryRegime?: 'tt133' | 'tt99' | undefined;
    booksRows?: readonly CapitalizationBooksRow[] | undefined;
    fallbackRegime?: 'tt133' | 'tt99' | undefined;
  },
  priorReclassifications: readonly PriorReclassificationCredit[],
): boolean {
  if (priorReclassifications.length === 0) return false;
  const tag = buildReclassificationTag(line.entryId, line.lineNo).toLowerCase();
  const entryIdLower = line.entryId.toLowerCase();
  const sourceIdLower = line.sourceId ? line.sourceId.toLowerCase() : null;
  const invoiceRef = normalizeInvoiceRef(line.invoiceNumber);
  const lineWholeNet = line.netAmount.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);

  for (const prior of priorReclassifications) {
    if (prior.entryId.toLowerCase() === entryIdLower) continue;
    if (!prior.hasAssetDebit) continue;
    if (prior.entryDate < line.entryDate) continue;
    const priorMapped =
      line.entryRegime !== undefined && line.booksRows && line.booksRows.length > 0
        ? resolveCrossRegimeCreditAccount(
            line.accountCode,
            line.entryRegime,
            resolveBooksRegimeOnDate(line.booksRows, prior.entryDate, line.fallbackRegime ?? line.entryRegime),
          )
        : line.mappedCreditAccount;
    const creditMatches =
      prior.creditAccountCode === line.accountCode ||
      (priorMapped !== undefined &&
        priorMapped !== line.accountCode &&
        (prior.creditAccountCode === priorMapped || prior.creditAccountCode.startsWith(priorMapped))) ||
      (line.mappedCreditAccount !== undefined &&
        line.mappedCreditAccount !== line.accountCode &&
        (prior.creditAccountCode === line.mappedCreditAccount ||
          prior.creditAccountCode.startsWith(line.mappedCreditAccount)));
    if (!creditMatches) continue;
    const priorCredit = money(prior.creditAmount);
    if (!priorCredit.equals(line.netAmount) && !priorCredit.equals(lineWholeNet)) continue;

    const combined = `${prior.description} ${prior.memo ?? ''}`;
    const combinedLower = combined.toLowerCase();
    // When a reclassification carries a canonical [cap-reclass:<entryId>:<lineNo>] tag, match strictly
    // by exact (entryId, lineNo) tag so reclassifying line 1 never hides a sibling line 2 on the same entry.
    if (ANY_RECLASS_TAG_RE.test(combinedLower)) {
      if (combinedLower.includes(tag)) return true;
      continue;
    }

    if (combinedLower.includes(entryIdLower)) return true;
    if (sourceIdLower && combinedLower.includes(sourceIdLower)) return true;
    if (
      invoiceRef !== null &&
      matchesInvoiceReference(
        combined,
        invoiceRef,
        line.invoiceSeries ?? null,
        Boolean(line.ambiguousInvoiceNumber),
      )
    ) {
      return true;
    }
  }
  return false;
}

function resolveReclassificationDate(
  entryDate: string,
  lockedThrough: string | null,
  openFallbackDate: string,
): string {
  if (lockedThrough !== null && entryDate <= lockedThrough) {
    return openFallbackDate;
  }
  return entryDate;
}

function clampWithSuffix(prefix: string, suffix: string, maxLen: number): string {
  const cleanPrefix = prefix.replace(/\s+/g, ' ').trim();
  const full = `${cleanPrefix} ${suffix}`.trim();
  if (full.length <= maxLen) return full;
  const room = Math.max(0, maxLen - suffix.length - 1);
  if (room === 0) return suffix.slice(0, maxLen);
  return `${cleanPrefix.slice(0, room).trimEnd()} ${suffix}`;
}

export function deterministicCapitalizationClassification(
  kind: CapitalizationCandidateKind,
  sanitizedDescription: string,
  language: 'vi' | 'en',
): CapitalizationGuardClassification {
  const normalized = normalizeCapitalizationText(sanitizedDescription);
  if (kind === 'tscd_candidate') {
    const months = IT_OR_SOFTWARE_RE.test(normalized) ? 36 : VEHICLE_RE.test(normalized) ? 72 : 60;
    const looksLikeService =
      PERIOD_SERVICE_HINT_RE.test(normalized) && !IT_OR_SOFTWARE_RE.test(normalized);
    const confidence: CapitalizationConfidence = looksLikeService ? 'low' : 'medium';
    const reason =
      language === 'en'
        ? looksLikeService
          ? 'Suggested review under Circular 45 (value >= 30M VND): verify whether this is a fixed asset (211/213) or a valid period service.'
          : `Suggested fixed asset capitalization (211/213, indicative ${months} months) under Circular 45/2013/TT-BTC; please review invoice scope.`
        : looksLikeService
          ? 'Gợi ý kiểm tra theo TT 45 (giá trị >= 30 triệu): cần xác nhận đây là TSCĐ (211/213) hay dịch vụ trong kỳ hợp lệ.'
          : `Gợi ý ghi nhận TSCĐ (211/213, dự kiến ${months} tháng) theo TT 45/2013/TT-BTC; cần kiểm tra chứng từ gốc.`;
    return {
      verdict: 'tscd_211_213',
      usefulLifeMonths: months,
      confidence,
      reason,
      source: 'deterministic',
    };
  }

  const months = ANNUAL_SERVICE_PREPAID_RE.test(normalized) ? 12 : 24;
  const reason =
    language === 'en'
      ? `Suggested prepaid/CCDC allocation via 242 (indicative ${months} months) under Circular 96/2015/TT-BTC; please review benefit period.`
      : `Gợi ý phân bổ CCDC/chi phí trả trước qua 242 (dự kiến ${months} tháng) theo TT 96/2015/TT-BTC; cần kiểm tra thời gian sử dụng.`;
  return {
    verdict: 'prepaid_242',
    usefulLifeMonths: months,
    confidence: 'medium',
    reason,
    source: 'deterministic',
  };
}

export interface BuildReclassificationProposalInput {
  entryId: string;
  lineNo: number;
  entryDate: string;
  legalEntityId: string;
  regime: 'tt133' | 'tt99';
  /** Regime of the original expense entry when different from the proposal date's regime. */
  entryRegime?: 'tt133' | 'tt99' | undefined;
  kind: CapitalizationCandidateKind;
  originalExpenseAccount: string;
  netAmount: string;
  description: string;
  /** Optional item-level description (dominant item on mixed purchase invoices) used to pick tangible vs intangible account. */
  assetClassificationDescription?: string | undefined;
  invoiceNumber: string | null;
  lockedThrough: string | null;
  openFallbackDate: string;
}

/**
 * Builds a balanced, strictly human-approved journal_voucher proposal payload
 * (Dr 211/2111/2113/213/242, Cr original or cross-regime mapped 641/642/627/154 account) using decimal.js.
 * Never posts directly to the ledger: submitted via kernel.proposal.request (finance.journal_voucher.record).
 */
export function buildReclassificationProposal(
  params: BuildReclassificationProposalInput,
): CapitalizationReclassificationProposal {
  const exact = money(params.netAmount);
  if (!exact.greaterThan(0)) {
    throw new Error('Reclassification amount must be positive');
  }
  const roundedToWholeVnd = !exact.isInteger();
  const wholeAmount = roundedToWholeVnd
    ? exact.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0)
    : exact.toFixed(0);
  if (!money(wholeAmount).greaterThan(0)) {
    throw new Error('Whole VND reclassification amount must be positive');
  }

  const accountBasisDesc =
    params.assetClassificationDescription && params.assetClassificationDescription.trim() !== ''
      ? params.assetClassificationDescription
      : params.description;
  const suggestedAssetAccount = suggestCapitalizationAssetAccount(
    params.kind,
    params.regime,
    accountBasisDesc,
  );
  const creditExpenseAccount = resolveCrossRegimeCreditAccount(
    params.originalExpenseAccount,
    params.entryRegime ?? params.regime,
    params.regime,
  );
  const reclassificationTag = buildReclassificationTag(params.entryId, params.lineNo);
  const date = resolveReclassificationDate(
    params.entryDate,
    params.lockedThrough,
    params.openFallbackDate,
  );

  const label =
    params.kind === 'tscd_candidate'
      ? `Kết chuyển TSCĐ sang TK ${suggestedAssetAccount} (TT 45/2013)`
      : `Kết chuyển CCDC/chi phí trả trước sang TK ${suggestedAssetAccount} (TT 96/2015)`;
  const safeDescSnippet = params.description.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  const refPart = params.invoiceNumber ? `HĐ ${params.invoiceNumber}` : safeDescSnippet || 'chứng từ gốc';
  const voucherDescription = clampWithSuffix(`${label} - ${refPart}`, reclassificationTag, MAX_VOUCHER_DESC_LEN);

  const debitMemoText =
    creditExpenseAccount !== params.originalExpenseAccount
      ? `Ghi tăng TK ${suggestedAssetAccount} từ TK ${creditExpenseAccount} (gốc TK ${params.originalExpenseAccount})`
      : `Ghi tăng TK ${suggestedAssetAccount} từ TK ${creditExpenseAccount}`;
  const debitMemo = clampWithSuffix(debitMemoText, reclassificationTag, MAX_VOUCHER_MEMO_LEN);
  const creditMemo = clampWithSuffix(
    `Giảm chi phí hạch toán thẳng TK ${creditExpenseAccount}`,
    reclassificationTag,
    MAX_VOUCHER_MEMO_LEN,
  );

  const lines = [
    {
      account: suggestedAssetAccount,
      partyId: null,
      debit: wholeAmount,
      credit: '0',
      memo: debitMemo,
    },
    {
      account: creditExpenseAccount,
      partyId: null,
      debit: '0',
      credit: wholeAmount,
      memo: creditMemo,
    },
  ];

  // Deterministic double-check via decimal.js that total debits equal total credits.
  const totalDebit = sum(lines.map((l) => l.debit));
  const totalCredit = sum(lines.map((l) => l.credit));
  if (!totalDebit.equals(totalCredit) || !totalDebit.equals(money(wholeAmount))) {
    throw new Error('Reclassification voucher draft is unbalanced');
  }

  return {
    command: JOURNAL_VOUCHER_COMMAND,
    kind: JOURNAL_VOUCHER_KIND,
    requiresHumanApproval: true,
    reclassificationTag,
    suggestedAssetAccount,
    originalExpenseAccount: creditExpenseAccount,
    amount: wholeAmount,
    roundedToWholeVnd,
    input: {
      date,
      description: voucherDescription,
      legalEntityId: params.legalEntityId,
      lines,
    },
  };
}

export function detectCapitalizationCandidates(
  input: DetectCapitalizationGuardInput,
): CapitalizationGuardReport {
  const language = input.language ?? 'vi';
  const limit = Math.min(
    Math.max(1, Math.trunc(input.limit ?? CAPITALIZATION_GUARD_LIMIT_DEFAULT)),
    CAPITALIZATION_GUARD_LIMIT_MAX,
  );

  // Detect duplicate bare invoice numbers across distinct entries/suppliers with the same account
  // (or cross-regime mapped account group) & amount so an untagged manual reclassification naming
  // only the bare invoice number cannot exclude two suppliers' bills.
  const invoiceCollisionCounts = new Map<string, number>();
  const lineCollisionKeys = (line: RawExpenseDebitLine, netWhole: string, ref: string): string[] => {
    const keys = new Set<string>([`${line.accountCode}|${netWhole}|${ref}`]);
    const tt99Mapped = resolveCrossRegimeCreditAccount(line.accountCode, 'tt133', 'tt99');
    const tt133Mapped = resolveCrossRegimeCreditAccount(line.accountCode, 'tt99', 'tt133');
    if (tt99Mapped !== line.accountCode) keys.add(`map:${tt99Mapped}|${netWhole}|${ref}`);
    if (tt133Mapped !== line.accountCode) keys.add(`map:${tt133Mapped}|${netWhole}|${ref}`);
    return [...keys];
  };
  for (const line of input.lines) {
    const ref = normalizeInvoiceRef(line.invoiceNumber);
    if (!ref) continue;
    const net = money(line.debitAmount).minus(line.creditAmount ? money(line.creditAmount) : money(0));
    const netWhole = net.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
    for (const key of lineCollisionKeys(line, netWhole, ref)) {
      invoiceCollisionCounts.set(key, (invoiceCollisionCounts.get(key) ?? 0) + 1);
    }
  }

  const pendingByTag = new Map<string, string>();
  for (const proposal of input.pendingProposals ?? []) {
    const tags = proposal.description.match(ANY_RECLASS_TAG_GLOBAL_RE);
    if (!tags) continue;
    for (const rawTag of tags) {
      const key = rawTag.toLowerCase();
      if (!pendingByTag.has(key)) {
        pendingByTag.set(key, proposal.id);
      }
    }
  }

  const matched: Array<{
    candidate: CapitalizationGuardCandidate;
    netDecimal: DecimalValue;
  }> = [];

  for (const line of input.lines) {
    if (
      line.isReversed ||
      line.isReversal ||
      line.isVoided ||
      line.isDepreciationOrClosing ||
      line.hasActiveFixedAsset
    ) {
      continue;
    }

    const accountPrefix = resolveCapitalizationExpensePrefix(line.accountCode);
    if (accountPrefix === null) continue;

    const debit = money(line.debitAmount);
    const credit = line.creditAmount ? money(line.creditAmount) : money(0);
    const netDecimal = debit.minus(credit);
    if (!netDecimal.greaterThanOrEqualTo(CAPITALIZATION_PREPAID_MIN_VND)) continue;

    const proposalDate = resolveReclassificationDate(
      line.entryDate,
      input.lockedThrough,
      input.openFallbackDate,
    );
    const entryRegime = resolveBooksRegimeOnDate(input.booksRows, line.entryDate, input.regime);
    const proposalRegime = resolveBooksRegimeOnDate(input.booksRows, proposalDate, input.regime);
    const mappedCreditAccount = resolveCrossRegimeCreditAccount(
      line.accountCode,
      entryRegime,
      proposalRegime,
    );

    const ref = normalizeInvoiceRef(line.invoiceNumber);
    const netWhole = netDecimal.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
    const ambiguousInvoiceNumber =
      ref !== null &&
      lineCollisionKeys(line, netWhole, ref).some((key) => (invoiceCollisionCounts.get(key) ?? 0) > 1);

    if (
      isExcludedByPriorReclassification(
        {
          entryId: line.entryId,
          lineNo: line.lineNo,
          entryDate: line.entryDate,
          accountCode: line.accountCode,
          sourceId: line.sourceId,
          invoiceNumber: line.invoiceNumber,
          invoiceSeries: line.invoiceSeries,
          netAmount: netDecimal,
          ambiguousInvoiceNumber,
          mappedCreditAccount: mappedCreditAccount !== line.accountCode ? mappedCreditAccount : undefined,
          entryRegime,
          booksRows: input.booksRows,
          fallbackRegime: input.regime,
        },
        input.priorReclassifications,
      )
    ) {
      continue;
    }

    const itemText =
      line.aiDescription && line.aiDescription.trim() !== '' ? line.aiDescription : line.description;
    const isTscd = netDecimal.greaterThanOrEqualTo(CAPITALIZATION_TSCD_THRESHOLD_VND);
    const matchedKeywords = matchPrepaidHeuristics(itemText);
    if (!isTscd && matchedKeywords.length === 0) {
      continue;
    }

    const kind: CapitalizationCandidateKind = isTscd ? 'tscd_candidate' : 'prepaid_candidate';
    const severity: CapitalizationSeverity = isTscd ? 'high' : 'medium';
    const legalRefId: CapitalizationLegalRefId = isTscd ? LEGAL_REF_TT45_ART3 : LEGAL_REF_TT96_ART4;
    const netAmount = toMoney(netDecimal);
    const amountBand = classifyCapitalizationAmountBand(netDecimal);

    const sanitizedDescription =
      line.sanitizedDescription && line.sanitizedDescription.trim() !== ''
        ? line.sanitizedDescription.trim().slice(0, MAX_SANITIZED_DESC_LEN)
        : fallbackSanitizeDescription(itemText, line.partyName, line.partyTaxCode);

    const assetBasisDesc =
      line.dominantItemDescription && line.dominantItemDescription.trim() !== ''
        ? line.dominantItemDescription
        : itemText;

    const reclassificationProposal = buildReclassificationProposal({
      entryId: line.entryId,
      lineNo: line.lineNo,
      entryDate: line.entryDate,
      legalEntityId: input.legalEntityId,
      regime: proposalRegime,
      entryRegime,
      kind,
      originalExpenseAccount: line.accountCode,
      netAmount,
      description: line.description,
      assetClassificationDescription: assetBasisDesc,
      invoiceNumber: line.invoiceNumber,
      lockedThrough: input.lockedThrough,
      openFallbackDate: input.openFallbackDate,
    });

    const classification = deterministicCapitalizationClassification(
      kind,
      sanitizedDescription,
      language,
    );
    const pendingProposalId =
      pendingByTag.get(reclassificationProposal.reclassificationTag.toLowerCase()) ?? null;

    matched.push({
      netDecimal,
      candidate: {
        candidateKey: `${line.entryId}:${line.lineNo}`,
        entryId: line.entryId,
        lineNo: line.lineNo,
        entryDate: line.entryDate,
        sourceType: line.sourceType,
        sourceId: line.sourceId,
        invoiceNumber: line.invoiceNumber,
        invoiceSeries: line.invoiceSeries,
        partyId: line.partyId,
        partyName: line.partyName,
        accountCode: line.accountCode,
        accountPrefix,
        description: line.description,
        sanitizedDescription,
        netAmount,
        amountBand,
        kind,
        severity,
        legalRefId,
        matchedKeywords,
        classification,
        reclassificationProposal,
        pendingProposalId,
      },
    });
  }

  // Deterministic ordering: high severity (TSCD) first, largest netAmount first, newest date first.
  matched.sort((a, b) => {
    if (a.candidate.kind !== b.candidate.kind) {
      return a.candidate.kind === 'tscd_candidate' ? -1 : 1;
    }
    const amtCmp = b.netDecimal.comparedTo(a.netDecimal);
    if (amtCmp !== 0) return amtCmp;
    if (a.candidate.entryDate !== b.candidate.entryDate) {
      return b.candidate.entryDate.localeCompare(a.candidate.entryDate);
    }
    const idCmp = a.candidate.entryId.localeCompare(b.candidate.entryId);
    if (idCmp !== 0) return idCmp;
    return a.candidate.lineNo - b.candidate.lineNo;
  });

  const tscdItems = matched.filter((m) => m.candidate.kind === 'tscd_candidate');
  const prepaidItems = matched.filter((m) => m.candidate.kind === 'prepaid_candidate');
  const tscdExposureVnd = toMoney(sum(tscdItems.map((m) => m.netDecimal)));
  const prepaidExposureVnd = toMoney(sum(prepaidItems.map((m) => m.netDecimal)));
  const totalAtRiskVnd = toMoney(sum(matched.map((m) => m.netDecimal)));

  const truncated = matched.length > limit || Boolean(input.scanCapped);
  const candidates = matched.slice(0, limit).map((item) => item.candidate);

  return {
    legalEntityId: input.legalEntityId,
    regime: input.regime,
    chartVersion: input.chartVersion,
    fromDate: input.fromDate,
    toDate: input.toDate,
    thresholds: {
      tscdMinVnd: CAPITALIZATION_TSCD_THRESHOLD_VND,
      prepaidMinVnd: CAPITALIZATION_PREPAID_MIN_VND,
      prepaidMaxVnd: CAPITALIZATION_PREPAID_MAX_VND,
    },
    summary: {
      totalCandidates: matched.length,
      tscdCount: tscdItems.length,
      prepaidCount: prepaidItems.length,
      totalAtRiskVnd,
      tscdExposureVnd,
      prepaidExposureVnd,
      truncated,
    },
    ai: 'off',
    fallback: true,
    candidates,
  };
}
