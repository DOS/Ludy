// SPDX-License-Identifier: AGPL-3.0-only
// Wave 51A (Slice 174, #12914): Pure deterministic helpers for Quarterly Accountant Pack
// Preview & Printable Index Sheet (A4). Computes ICT quarter date ranges, per-currency
// Decimal totals via decimal.js (@ludy/l10n-vn), missing-MST row flags, and XSS-escaped
// printable A4 index HTML. 100% deterministic / AI-off, zero React imports, zero network calls.
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import type { SignEnvelopeSummary, SignObligationRenewalListItem } from '../../lib/sign-api.ts';
import { getVietnamTodayYmd } from '../../lib/sign-archive-organizer.ts';
import { formatIctDateTime } from '../../lib/sign-business-hours.ts';
import { extractMstDigitsFromText, formatNormalizedMstDigits } from './envelope-mst-search.ts';
import {
  extractEnvelopeParties,
  formatMonthlyRegisterHashKind,
  formatMonthlyRegisterHashStatus,
  pad2,
  type MonthlyRegisterHashInfo,
  type MonthlyRegisterHashKind,
  type MonthlyRegisterHashStatus,
  type MonthlyRegisterPeriod,
} from './monthly-contract-register.ts';
import { validateVietnamMst } from './vietnam-mst.ts';

export type QuarterlyPackLocale = 'vi' | 'en';
export type QuarterlyPackQuarter = 1 | 2 | 3 | 4;
export type QuarterlyPackValuesStatus = 'ready' | 'loading' | 'error' | 'partial';
export type QuarterlyPackMstStatus = 'found' | 'missing' | 'not_checked';

export interface QuarterlyPackPeriod {
  readonly year: number;
  readonly quarter: QuarterlyPackQuarter;
}

export interface QuarterlyPackPeriodRange {
  readonly year: number;
  readonly quarter: QuarterlyPackQuarter;
  readonly startMonth: number;
  readonly endMonth: number;
  readonly key: string;
  readonly label: string;
  readonly dateFrom: string;
  readonly dateTo: string;
}

export interface QuarterlyPackValueMeta {
  readonly contractValue?: string | null | undefined;
  readonly currency?: string | null | undefined;
  readonly counterpartyName?: string | null | undefined;
  readonly counterpartyTaxCode?: string | null | undefined;
  readonly obligationStatus?: string | null | undefined;
  readonly supersededByEnvelopeId?: string | null | undefined;
}

export interface QuarterlyPackRow {
  readonly envelopeId: string;
  readonly title: string;
  readonly parties: string;
  readonly counterpartyName: string | null;
  readonly mst: string | null;
  readonly mstStatus: QuarterlyPackMstStatus;
  readonly missingMst: boolean;
  readonly completedAt: string | null;
  readonly completedYmd: string;
  readonly certificateCode: string | null;
  readonly contractValue: string | null;
  readonly currency: string | null;
  readonly formattedValue: string | null;
  readonly sha256: string | null;
  readonly hashKind: MonthlyRegisterHashKind;
  readonly hashStatus: MonthlyRegisterHashStatus;
}

export interface QuarterlyPackCurrencyTotal {
  readonly currency: string;
  readonly total: string;
  readonly formatted: string;
  readonly documentCount: number;
}

export interface QuarterlyPackSummary {
  readonly period: QuarterlyPackPeriodRange;
  readonly totalDocuments: number;
  readonly valuedDocuments: number;
  readonly unvaluedDocuments: number;
  readonly verifiedHashCount: number;
  readonly missingMstCount: number;
  readonly uncheckedMstCount: number;
  readonly excludedHrCount: number;
  readonly orgTaxCodeUnknown: boolean;
  readonly missingMstRows: readonly QuarterlyPackRow[];
  readonly uncheckedMstRows: readonly QuarterlyPackRow[];
  readonly currencyTotals: readonly QuarterlyPackCurrencyTotal[];
  readonly rows: readonly QuarterlyPackRow[];
}

export interface QuarterlyPackSignerLike {
  readonly roleLabel?: string | null | undefined;
  readonly name?: string | null | undefined;
  readonly signerRole?: string | null | undefined;
}

export interface BuildQuarterlyPackInput {
  readonly envelopes: readonly SignEnvelopeSummary[];
  readonly year: number;
  readonly quarter: QuarterlyPackQuarter;
  readonly locale: QuarterlyPackLocale;
  readonly hashMap?: Readonly<Record<string, MonthlyRegisterHashInfo>> | undefined;
  readonly valueByEnvelopeId?: Readonly<Record<string, QuarterlyPackValueMeta>> | undefined;
  readonly renewals?: readonly SignObligationRenewalListItem[] | undefined;
  readonly mstByEnvelopeId?: Readonly<Record<string, string | null | undefined>> | undefined;
  readonly uncheckedMstIds?: readonly string[] | undefined;
  readonly orgTaxCode?: string | null | undefined;
  readonly orgTaxCodeUnknown?: boolean | undefined;
  readonly includeHrContracts?: boolean | undefined;
}

export interface BuildQuarterlyPackHtmlInput {
  readonly summary: QuarterlyPackSummary;
  readonly locale: QuarterlyPackLocale;
  readonly orgName?: string | null | undefined;
  readonly generatedAtLabel: string;
  readonly truncated?: boolean | undefined;
  readonly valuesStatus?: QuarterlyPackValuesStatus | undefined;
}

const STRICT_DECIMAL_RE = /^[+-]?\d+(?:\.\d+)?$/;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const LABELED_MST_RE = /(?:mst|ma\s+so\s+thue|tax\s*code)\s*[:#-]?\s*(\d(?:[\s.-]?\d){9}(?:\s?[-.]\s?\d{3})?)(?!\d)/gi;
export const QUARTERLY_PACK_MST_CONCURRENCY = 4;
const MST_RATE_LIMIT_MAX_RETRIES = 2;

const CURRENCY_PRIORITY: Readonly<Record<string, number>> = {
  VND: 0,
  USD: 1,
  EUR: 2,
};

const ICT_DATE_PARTS_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

interface IctYmdParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly ymd: string;
}

function getIctParts(date: Date): IctYmdParts | null {
  if (!Number.isFinite(date.getTime())) return null;
  const parts = ICT_DATE_PARTS_FORMATTER.formatToParts(date);
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const d = parts.find((p) => p.type === 'day')?.value;
  if (!y || !m || !d) return null;
  const year = Number.parseInt(y, 10);
  const month = Number.parseInt(m, 10);
  const day = Number.parseInt(d, 10);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  return { year, month, day, ymd: `${y}-${m}-${d}` };
}

function parseIsoToIctParts(iso: string | null | undefined): IctYmdParts | null {
  if (!iso || typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return getIctParts(new Date(ms));
}

export function getCurrentVietnamQuarter(now: Date = new Date()): QuarterlyPackPeriod {
  const validNow = Number.isFinite(now.getTime()) ? now : new Date();
  const parts = getIctParts(validNow);
  const year = parts?.year ?? validNow.getUTCFullYear();
  const month = parts?.month ?? validNow.getUTCMonth() + 1;
  const quarter = (Math.floor((month - 1) / 3) + 1) as QuarterlyPackQuarter;
  return { year, quarter };
}

export function resolveQuarterFromRegisterPeriod(
  period: Pick<MonthlyRegisterPeriod, 'mode' | 'year' | 'month' | 'quarter'>,
): QuarterlyPackPeriod {
  const safeYear = Math.trunc(period.year);
  if (period.mode === 'quarter') {
    const safeQ = Math.min(4, Math.max(1, Math.trunc(period.quarter))) as QuarterlyPackQuarter;
    return { year: safeYear, quarter: safeQ };
  }
  const safeMonth = Math.min(12, Math.max(1, Math.trunc(period.month)));
  const derivedQ = (Math.floor((safeMonth - 1) / 3) + 1) as QuarterlyPackQuarter;
  return { year: safeYear, quarter: derivedQ };
}

/**
 * Computes the inclusive ICT date range (`YYYY-MM-DD`) and display labels for a calendar quarter.
 */
export function getQuarterlyPackDateRange(
  year: number,
  quarter: QuarterlyPackQuarter,
  locale: QuarterlyPackLocale,
): QuarterlyPackPeriodRange {
  const safeYear = Math.trunc(year);
  const safeQuarter = Math.min(4, Math.max(1, Math.trunc(quarter))) as QuarterlyPackQuarter;
  const startMonth = (safeQuarter - 1) * 3 + 1;
  const endMonth = startMonth + 2;
  const lastDay = new Date(Date.UTC(safeYear, endMonth, 0)).getUTCDate();
  const key = `${safeYear}-Q${safeQuarter}`;
  const label = locale === 'en' ? `Q${safeQuarter} ${safeYear}` : `Quý ${safeQuarter}/${safeYear}`;
  return {
    year: safeYear,
    quarter: safeQuarter,
    startMonth,
    endMonth,
    key,
    label,
    dateFrom: `${safeYear}-${pad2(startMonth)}-01`,
    dateTo: `${safeYear}-${pad2(endMonth)}-${pad2(lastDay)}`,
  };
}

export function normalizeQuarterlyPackCurrency(raw: string | null | undefined): string {
  const upper = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  return ISO_CURRENCY_RE.test(upper) ? upper : 'VND';
}

function parsePositiveDecimal(raw: string | null | undefined): DecimalValue | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/\s+/g, '');
  if (!cleaned || !STRICT_DECIMAL_RE.test(cleaned)) return null;
  try {
    const dec = new Decimal(cleaned);
    if (!dec.isFinite() || dec.lte(0)) return null;
    return dec;
  } catch {
    return null;
  }
}

function formatCanonicalDecimal(dec: DecimalValue): string {
  const fixed = dec.toFixed();
  if (!fixed.includes('.')) return fixed;
  const trimmed = fixed.replace(/\.?0+$/, '');
  return trimmed === '' || trimmed === '-0' ? '0' : trimmed;
}

/**
 * Formats a canonical decimal money string using `decimal.js` without JS Number conversion.
 * Uses `.` thousand grouping / `,` decimal for `vi`, and `,` / `.` for `en`.
 */
export function formatQuarterlyPackMoney(
  rawAmount: string | null | undefined,
  currency: string | null | undefined,
  locale: QuarterlyPackLocale,
): string | null {
  const dec = parsePositiveDecimal(rawAmount);
  if (!dec) return null;
  const normalizedCurrency = normalizeQuarterlyPackCurrency(currency);
  const canonical = formatCanonicalDecimal(dec);
  const [intPart = '0', fracPart = ''] = canonical.split('.');
  const groupSep = locale === 'en' ? ',' : '.';
  const decSep = locale === 'en' ? '.' : ',';
  const groupedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, groupSep);
  const formattedNumber = fracPart ? `${groupedInt}${decSep}${fracPart}` : groupedInt;
  return `${formattedNumber} ${normalizedCurrency}`;
}

function normalizeOwnOrgMst(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const check = validateVietnamMst(raw);
  return check.valid ? check.normalized : null;
}

function stripDiacriticsForMstLabel(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/\u0110/g, 'd');
}

function extractLabeledMstFromText(
  raw: string,
  ownOrgMst: string | null,
  options?: { readonly requireChecksum?: boolean | undefined },
): string | null {
  const requireChecksum = options?.requireChecksum ?? true;
  const normalized = stripDiacriticsForMstLabel(raw);
  LABELED_MST_RE.lastIndex = 0;
  let match: RegExpExecArray | null = LABELED_MST_RE.exec(normalized);
  while (match !== null) {
    const token = match[1];
    if (token) {
      const digits = token.replace(/\D/g, '');
      const formatted = formatNormalizedMstDigits(digits);
      if (formatted) {
        const check = validateVietnamMst(formatted);
        const checksumOk = !requireChecksum || check.checksumValid === true;
        if (check.valid && checksumOk && check.normalized !== ownOrgMst) {
          return check.normalized;
        }
      }
    }
    match = LABELED_MST_RE.exec(normalized);
  }
  return null;
}

function extractExplicitMst(raw: string, ownOrgMst: string | null): string | null {
  const direct = validateVietnamMst(raw);
  if (direct.valid && direct.normalized !== ownOrgMst) {
    return direct.normalized;
  }
  const extracted = extractMstDigitsFromText(raw);
  for (const digits of extracted) {
    const formatted = formatNormalizedMstDigits(digits);
    if (!formatted) continue;
    const check = validateVietnamMst(formatted);
    if (check.valid && check.normalized !== ownOrgMst) {
      return check.normalized;
    }
  }
  return null;
}

function extractFirstValidMst(
  explicitCandidates: readonly (string | null | undefined)[],
  freeTextCandidates: readonly (string | null | undefined)[],
  ownOrgMst: string | null,
): string | null {
  for (const candidate of explicitCandidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const found = extractExplicitMst(candidate, ownOrgMst);
    if (found) return found;
  }
  // Free-text fields (title, folder, recipient displayName) require an explicit MST / Ma so thue
  // label AND a passing mod-11 check digit so 10-digit phone numbers (e.g. 0901234564) never
  // pass as tax codes.
  for (const candidate of freeTextCandidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const found = extractLabeledMstFromText(candidate, ownOrgMst);
    if (found) return found;
  }
  return null;
}

/**
 * Extracts a counterparty Vietnam tax code (MST) from an envelope's signer records
 * (specifically `roleLabel`, where Ludy stores `(MST ...)` via `appendMstToRoleLabel`),
 * skipping the organization's own tax code when provided.
 */
export function extractCounterpartyMstFromSigners(
  signers: readonly QuarterlyPackSignerLike[] | null | undefined,
  orgTaxCode?: string | null | undefined,
): string | null {
  if (!signers || signers.length === 0) return null;
  const ownOrgMst = normalizeOwnOrgMst(orgTaxCode);
  const ordered = [
    ...signers.filter((s) => s.signerRole === 'signer' || !s.signerRole),
    ...signers.filter((s) => s.signerRole && s.signerRole !== 'signer'),
  ];
  for (const signer of ordered) {
    if (signer.roleLabel) {
      // `appendMstToRoleLabel` always prefixes with `MST `; requiring the label prevents
      // phone numbers inside free-text role labels (e.g. "Giam doc 0912345678") from matching.
      const fromLabel = extractLabeledMstFromText(signer.roleLabel, ownOrgMst, {
        requireChecksum: false,
      });
      if (fromLabel) return fromLabel;
    }
    if (signer.name) {
      const fromName = extractLabeledMstFromText(signer.name, ownOrgMst);
      if (fromName) return fromName;
    }
  }
  return null;
}

function extractMstRateLimitDelayMs(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const obj = err as { status?: unknown; code?: unknown; retryAfterSeconds?: unknown; data?: unknown };
  const data =
    obj.data && typeof obj.data === 'object'
      ? (obj.data as { code?: unknown; retryAfterSeconds?: unknown })
      : null;
  const isRateLimited =
    obj.status === 429 || obj.code === 'RATE_LIMITED' || data?.code === 'RATE_LIMITED';
  if (!isRateLimited) return null;
  const rawSec =
    typeof obj.retryAfterSeconds === 'number'
      ? obj.retryAfterSeconds
      : typeof data?.retryAfterSeconds === 'number'
        ? data.retryAfterSeconds
        : 2;
  const boundedSec = Math.min(60, Math.max(1, Number.isFinite(rawSec) ? rawSec : 2));
  return boundedSec * 1000;
}

/**
 * Loads signer `roleLabel` MSTs for every completed commercial envelope in the quarter
 * with bounded concurrency (`concurrency = 4`) and HTTP 429 / RATE_LIMITED retry.
 * Any envelope whose lookup fails is returned in `failedEnvelopeIds` so it is shown as
 * "MST not checked" rather than falsely flagged as "Missing MST".
 */
export async function fetchQuarterEnvelopeMsts(
  envelopeIds: readonly string[],
  loadEnvelope: (envelopeId: string) => Promise<{ signers?: readonly QuarterlyPackSignerLike[] | undefined }>,
  options?: {
    readonly orgTaxCode?: string | null | undefined;
    readonly concurrency?: number | undefined;
    readonly sleep?: ((ms: number) => Promise<void>) | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<{
  readonly mstByEnvelopeId: Record<string, string | null>;
  readonly failedEnvelopeIds: string[];
}> {
  const concurrency = Math.max(1, options?.concurrency ?? QUARTERLY_PACK_MST_CONCURRENCY);
  const sleepFn =
    options?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const signal = options?.signal;
  const mstByEnvelopeId: Record<string, string | null> = {};
  const failedEnvelopeIds: string[] = [];

  const loadWithRetry = async (
    id: string,
  ): Promise<{ readonly id: string; readonly ok: true; readonly mst: string | null } | { readonly id: string; readonly ok: false }> => {
    for (let attempt = 0; attempt <= MST_RATE_LIMIT_MAX_RETRIES; attempt += 1) {
      if (signal?.aborted) return { id, ok: false };
      try {
        const detail = await loadEnvelope(id);
        return {
          id,
          ok: true,
          mst: extractCounterpartyMstFromSigners(detail.signers, options?.orgTaxCode),
        };
      } catch (err) {
        if (signal?.aborted) return { id, ok: false };
        const delayMs = extractMstRateLimitDelayMs(err);
        if (delayMs !== null && attempt < MST_RATE_LIMIT_MAX_RETRIES) {
          await sleepFn(delayMs);
          continue;
        }
        return { id, ok: false };
      }
    }
    return { id, ok: false };
  };

  for (let i = 0; i < envelopeIds.length; i += concurrency) {
    if (signal?.aborted) {
      for (let j = i; j < envelopeIds.length; j += 1) {
        const skippedId = envelopeIds[j];
        if (skippedId) failedEnvelopeIds.push(skippedId);
      }
      break;
    }
    const chunk = envelopeIds.slice(i, i + concurrency);
    const results = await Promise.all(chunk.map((id) => loadWithRetry(id)));
    for (const entry of results) {
      if (entry.ok) {
        mstByEnvelopeId[entry.id] = entry.mst;
      } else {
        failedEnvelopeIds.push(entry.id);
      }
    }
  }

  return { mstByEnvelopeId, failedEnvelopeIds };
}

function buildValueLookup(
  renewals: readonly SignObligationRenewalListItem[] | undefined,
  explicitMap: Readonly<Record<string, QuarterlyPackValueMeta>> | undefined,
): Map<string, QuarterlyPackValueMeta> {
  const map = new Map<string, QuarterlyPackValueMeta>();
  for (const item of renewals ?? []) {
    const envId = item.envelope.id;
    map.set(envId, {
      contractValue: item.obligation.contractValue,
      currency: item.obligation.currency,
      counterpartyName: item.obligation.counterpartyName,
      obligationStatus: item.obligation.status,
    });
  }
  if (explicitMap) {
    for (const [envId, meta] of Object.entries(explicitMap)) {
      const existing = map.get(envId);
      map.set(envId, existing ? { ...existing, ...meta } : meta);
    }
  }
  return map;
}

function isInactiveObligation(meta: QuarterlyPackValueMeta | undefined): boolean {
  if (!meta) return false;
  if (meta.obligationStatus === 'dismissed') return true;
  if (typeof meta.supersededByEnvelopeId === 'string' && meta.supersededByEnvelopeId.trim().length > 0) {
    return true;
  }
  return false;
}

/**
 * Builds the deterministic Quarterly Accountant Pack summary:
 * filters completed envelopes in the target ICT quarter, computes per-currency Decimal totals,
 * and flags rows missing a valid Vietnam enterprise/branch tax code (MST).
 */
export function buildQuarterlyPackSummary(input: BuildQuarterlyPackInput): QuarterlyPackSummary {
  const period = getQuarterlyPackDateRange(input.year, input.quarter, input.locale);
  const valueLookup = buildValueLookup(input.renewals, input.valueByEnvelopeId);
  const hashMap = input.hashMap ?? {};
  const mstMap = input.mstByEnvelopeId ?? {};
  const uncheckedMstSet = new Set(input.uncheckedMstIds ?? []);

  const seenIds = new Set<string>();
  const rows: QuarterlyPackRow[] = [];
  const currencyBuckets = new Map<string, { sum: DecimalValue; count: number }>();

  const includeHr = input.includeHrContracts === true;
  const ownOrgMst = normalizeOwnOrgMst(input.orgTaxCode);
  const orgTaxCodeUnknown = input.orgTaxCodeUnknown === true && ownOrgMst === null;

  let valuedDocuments = 0;
  let verifiedHashCount = 0;
  let excludedHrCount = 0;

  for (const env of input.envelopes) {
    if (env.status !== 'completed') continue;
    if (seenIds.has(env.id)) continue;
    seenIds.add(env.id);

    const completionIso = env.completedAt ?? env.updatedAt;
    const parts = parseIsoToIctParts(completionIso);
    if (!parts) continue;
    if (parts.ymd < period.dateFrom || parts.ymd > period.dateTo) continue;

    if (!includeHr && env.sourceKind === 'hr_contract') {
      excludedHrCount += 1;
      continue;
    }

    const meta = valueLookup.get(env.id);
    const activeMeta = isInactiveObligation(meta) ? undefined : meta;

    const partyList = extractEnvelopeParties(env, input.locale);
    const parties = partyList.join('; ');
    const counterpartyName = activeMeta?.counterpartyName?.trim() || partyList[0] || null;

    // When the organization's own MST is unknown (unset or failed to load), do not mark
    // signer or free-text MST matches as confirmed counterparty MSTs to avoid printing the
    // org's own tax code as the counterparty's.
    const rawMst = orgTaxCodeUnknown
      ? null
      : extractFirstValidMst(
          [mstMap[env.id], activeMeta?.counterpartyTaxCode],
          [
            activeMeta?.counterpartyName,
            env.title,
            env.folderName,
            ...(env.recipients ?? []).map((r) => r.displayName),
          ],
          ownOrgMst,
        );
    const mst = rawMst;
    const mstStatus: QuarterlyPackMstStatus = orgTaxCodeUnknown
      ? 'not_checked'
      : mst !== null
        ? 'found'
        : uncheckedMstSet.has(env.id)
          ? 'not_checked'
          : 'missing';
    const missingMst = mstStatus === 'missing';

    const parsedAmount = parsePositiveDecimal(activeMeta?.contractValue);
    let contractValue: string | null = null;
    let currency: string | null = null;
    let formattedValue: string | null = null;

    if (parsedAmount) {
      currency = normalizeQuarterlyPackCurrency(activeMeta?.currency);
      contractValue = formatCanonicalDecimal(parsedAmount);
      formattedValue = formatQuarterlyPackMoney(contractValue, currency, input.locale);
      valuedDocuments += 1;

      const existing = currencyBuckets.get(currency);
      if (existing) {
        existing.sum = existing.sum.plus(parsedAmount);
        existing.count += 1;
      } else {
        currencyBuckets.set(currency, { sum: parsedAmount, count: 1 });
      }
    }

    const hashInfo = hashMap[env.id];
    const sha256 = hashInfo?.sha256 ?? null;
    const hashKind: MonthlyRegisterHashKind = hashInfo?.hashKind ?? 'none';
    const hashStatus: MonthlyRegisterHashStatus = hashInfo ? hashInfo.status : 'pending';
    if (hashStatus === 'verified' && Boolean(sha256)) {
      verifiedHashCount += 1;
    }

    rows.push({
      envelopeId: env.id,
      title: env.title,
      parties,
      counterpartyName,
      mst,
      mstStatus,
      missingMst,
      completedAt: completionIso,
      completedYmd: parts.ymd,
      certificateCode: env.certificateCode,
      contractValue,
      currency,
      formattedValue,
      sha256,
      hashKind,
      hashStatus,
    });
  }

  rows.sort((a, b) => {
    const aMs = a.completedAt ? Date.parse(a.completedAt) : 0;
    const bMs = b.completedAt ? Date.parse(b.completedAt) : 0;
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && bMs !== aMs) {
      return bMs - aMs;
    }
    return a.title.localeCompare(b.title, input.locale === 'en' ? 'en' : 'vi');
  });

  const currencyTotals: QuarterlyPackCurrencyTotal[] = [...currencyBuckets.entries()]
    .sort(([a], [b]) => {
      const pa = CURRENCY_PRIORITY[a] ?? 99;
      const pb = CURRENCY_PRIORITY[b] ?? 99;
      if (pa !== pb) return pa - pb;
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .map(([currency, bucket]) => {
      const total = formatCanonicalDecimal(bucket.sum);
      const formatted = formatQuarterlyPackMoney(total, currency, input.locale) ?? `${total} ${currency}`;
      return {
        currency,
        total,
        formatted,
        documentCount: bucket.count,
      };
    });

  const missingMstRows = rows.filter((r) => r.mstStatus === 'missing');
  const uncheckedMstRows = rows.filter((r) => r.mstStatus === 'not_checked');

  return {
    period,
    totalDocuments: rows.length,
    valuedDocuments,
    unvaluedDocuments: rows.length - valuedDocuments,
    verifiedHashCount,
    missingMstCount: missingMstRows.length,
    uncheckedMstCount: uncheckedMstRows.length,
    excludedHrCount,
    orgTaxCodeUnknown,
    missingMstRows,
    uncheckedMstRows,
    currencyTotals,
    rows,
  };
}

/**
 * Strictly escapes HTML special characters (`&`, `<`, `>`, `"`, `'`, `` ` ``) to prevent XSS
 * when generating standalone printable A4 HTML index sheets.
 */
export function escapeQuarterlyPackHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;');
}

export function quarterlyPackHtmlFilename(
  periodKey: string,
  todayYmd?: string,
  truncated = false,
): string {
  const safePeriod = periodKey.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 24) || 'quarter';
  const datePart = todayYmd && /^\d{4}-\d{2}-\d{2}$/.test(todayYmd) ? todayYmd : getVietnamTodayYmd();
  const suffix = truncated ? '-partial' : '';
  return `ludy-quarterly-pack-index-${safePeriod}${suffix}-${datePart}.html`;
}

function formatCompletedDisplay(iso: string | null, locale: QuarterlyPackLocale): string {
  if (!iso) return '-';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '-';
  return formatIctDateTime(ms, locale);
}

/**
 * Generates an XSS-escaped, standalone printable A4 Quarterly Accountant Pack Index Sheet HTML.
 */
export function buildQuarterlyPackIndexHtml(input: BuildQuarterlyPackHtmlInput): string {
  const { summary, locale } = input;
  const isEn = locale === 'en';
  const lang = isEn ? 'en' : 'vi';

  const heading = isEn
    ? 'Quarterly Accountant Pack Index Sheet (A4)'
    : 'Bản kê chứng từ hợp đồng quý (A4)';

  const labels = isEn
    ? {
        org: 'Organization',
        quarter: 'Quarter',
        dateRange: 'Date range (ICT)',
        generatedAt: 'Generated',
        totalDocs: 'Completed documents',
        verifiedHashes: 'Verified SHA-256',
        missingMst: 'Missing tax code (MST)',
        currencyHeading: 'Contract value totals by currency',
        currencyNone: 'No contract values recorded for this quarter.',
        currencyUnavailable: 'Contract value totals are unavailable because obligation data failed to load.',
        currencyPartialEmpty:
          'No contract values found in the 100 loaded obligation records; quarterly totals may be incomplete.',
        currencyCol: 'Currency',
        docsCol: 'Documents',
        totalCol: 'Total value',
        missingMstBanner: `${summary.missingMstCount} document(s) are missing a counterparty Vietnam tax code (MST). Review before quarterly tax filing.`,
        uncheckedMstBanner: summary.orgTaxCodeUnknown
          ? 'Organization tax code (MST) is unset or failed to load. Set your org MST in Settings or reload to verify counterparty MSTs.'
          : `${summary.uncheckedMstCount} document(s) could not be checked for signer tax code (MST) due to a loading error.`,
        truncatedBanner:
          'Partial pack: loaded the newest 10,100 completed contracts (API limit). Older contracts may be omitted.',
        valuesPartialBanner:
          'Partial contract values: loaded at most 100 confirmed obligation records. Currency totals may be understated.',
        valuesErrorBanner:
          'Contract values could not be loaded. Currency totals are unavailable in this export.',
        excludedHrBanner: `Excluded ${summary.excludedHrCount} confidential HR employment contract(s) from commercial totals and MST checks.`,
        tableHeading: 'Quarterly contract index',
        colIdx: '#',
        colTitle: 'Document title',
        colCounterparty: 'Counterparty / Parties',
        colMst: 'Tax code (MST)',
        colCompleted: 'Completed (ICT)',
        colValue: 'Contract value',
        colVerify: 'Certificate / SHA-256',
        missingMstCell: 'Missing MST',
        uncheckedMstCell: 'MST not checked',
        empty: 'No completed contracts found in this quarter.',
        sigAccountant: 'Prepared by (Accountant)',
        sigDirector: 'Approved by (Chief Accountant / Director)',
        sigHint: '(Sign and print full name)',
      }
    : {
        org: 'Doanh nghiệp',
        quarter: 'Kỳ kế toán',
        dateRange: 'Khoảng ngày (giờ VN)',
        generatedAt: 'Xuất lúc',
        totalDocs: 'Chứng từ hoàn tất',
        verifiedHashes: 'Mã SHA-256 đã xác thực',
        missingMst: 'Thiếu mã số thuế (MST)',
        currencyHeading: 'Tổng giá trị hợp đồng theo loại tiền tệ',
        currencyNone: 'Chưa có hợp đồng ghi nhận giá trị trong quý này.',
        currencyUnavailable: 'Chưa có tổng giá trị theo loại tiền do không tải được dữ liệu nghĩa vụ hợp đồng.',
        currencyPartialEmpty:
          'Không tìm thấy giá trị hợp đồng trong 100 hồ sơ nghĩa vụ đã tải; tổng tiền quý có thể chưa đầy đủ.',
        currencyCol: 'Loại tiền',
        docsCol: 'Số chứng từ',
        totalCol: 'Tổng giá trị',
        missingMstBanner: `Có ${summary.missingMstCount} chứng từ chưa ghi nhận mã số thuế (MST) đối tác. Kế toán cần bổ sung trước khi khóa sổ quý.`,
        uncheckedMstBanner: summary.orgTaxCodeUnknown
          ? 'Chưa có hoặc chưa tải được mã số thuế (MST) doanh nghiệp của bạn. Hãy cập nhật MST trong Cài đặt hoặc tải lại để xác nhận MST đối tác.'
          : `Có ${summary.uncheckedMstCount} chứng từ chưa kiểm tra được mã số thuế (MST) do lỗi tải dữ liệu.`,
        truncatedBanner:
          'Lưu ý bản kê một phần: chỉ tải tối đa 10.100 hợp đồng hoàn tất gần nhất theo giới hạn API; hợp đồng cũ hơn có thể thiếu.',
        valuesPartialBanner:
          'Lưu ý tổng giá trị một phần: chỉ tải tối đa 100 hồ sơ nghĩa vụ hợp đồng; tổng theo loại tiền có thể chưa đầy đủ.',
        valuesErrorBanner:
          'Không tải được dữ liệu giá trị hợp đồng; tổng theo loại tiền hiện chưa có trong bản kê này.',
        excludedHrBanner: `Đã loại trừ ${summary.excludedHrCount} hợp đồng lao động nhân sự bảo mật khỏi tổng giá trị thương mại và cảnh báo MST.`,
        tableHeading: 'Danh mục chứng từ hợp đồng trong quý',
        colIdx: 'STT',
        colTitle: 'Tên hợp đồng / chứng từ',
        colCounterparty: 'Đối tác / Các bên ký',
        colMst: 'Mã số thuế (MST)',
        colCompleted: 'Ngày hoàn tất (giờ VN)',
        colValue: 'Giá trị hợp đồng',
        colVerify: 'Chứng thư / SHA-256',
        missingMstCell: 'Thiếu MST',
        uncheckedMstCell: 'Chưa kiểm tra MST',
        empty: 'Không có hợp đồng hoàn tất nào trong quý đã chọn.',
        sigAccountant: 'Người lập bảng kê (Kế toán)',
        sigDirector: 'Kế toán trưởng / Giám đốc duyệt',
        sigHint: '(Ký và ghi rõ họ tên)',
      };

  const currencyRowsHtml =
    input.valuesStatus === 'error' && summary.currencyTotals.length === 0
      ? `<p class="muted">${escapeQuarterlyPackHtml(labels.currencyUnavailable)}</p>`
      : input.valuesStatus === 'partial' && summary.currencyTotals.length === 0
        ? `<p class="muted">${escapeQuarterlyPackHtml(labels.currencyPartialEmpty)}</p>`
        : summary.currencyTotals.length === 0
          ? `<p class="muted">${escapeQuarterlyPackHtml(labels.currencyNone)}</p>`
          : `<table class="currency-table">
<thead>
<tr>
  <th>${escapeQuarterlyPackHtml(labels.currencyCol)}</th>
  <th class="num">${escapeQuarterlyPackHtml(labels.docsCol)}</th>
  <th class="num">${escapeQuarterlyPackHtml(labels.totalCol)}</th>
</tr>
</thead>
<tbody>
${summary.currencyTotals
  .map(
    (bucket) => `<tr>
  <td><strong>${escapeQuarterlyPackHtml(bucket.currency)}</strong></td>
  <td class="num">${escapeQuarterlyPackHtml(String(bucket.documentCount))}</td>
  <td class="num"><strong>${escapeQuarterlyPackHtml(bucket.formatted)}</strong></td>
</tr>`,
  )
  .join('\n')}
</tbody>
</table>`;

  const indexRowsHtml =
    summary.rows.length === 0
      ? `<tr><td colspan="7" class="empty">${escapeQuarterlyPackHtml(labels.empty)}</td></tr>`
      : summary.rows
          .map((row, idx) => {
            const completedText = formatCompletedDisplay(row.completedAt, locale);
            const counterpartyText = row.parties || row.counterpartyName || '-';
            const mstCellHtml =
              row.mstStatus === 'missing'
                ? `<span class="mst-missing">${escapeQuarterlyPackHtml(labels.missingMstCell)}</span>`
                : row.mstStatus === 'not_checked'
                  ? `<span class="muted">${escapeQuarterlyPackHtml(labels.uncheckedMstCell)}</span>`
                  : `<span class="mono">${escapeQuarterlyPackHtml(row.mst ?? '')}</span>`;
            const valueText = row.formattedValue ?? '-';
            const statusText = `${formatMonthlyRegisterHashStatus(row.hashStatus, locale)} (${formatMonthlyRegisterHashKind(row.hashKind, locale)})`;
            const certLine = row.certificateCode
              ? `<div class="mono">${escapeQuarterlyPackHtml(row.certificateCode)}</div>`
              : '';
            const hashLine = row.sha256
              ? `<div class="mono hash">${escapeQuarterlyPackHtml(row.sha256)}</div>`
              : '';
            return `<tr>
  <td class="num">${escapeQuarterlyPackHtml(String(idx + 1))}</td>
  <td><strong>${escapeQuarterlyPackHtml(row.title)}</strong></td>
  <td>${escapeQuarterlyPackHtml(counterpartyText)}</td>
  <td>${mstCellHtml}</td>
  <td class="num">${escapeQuarterlyPackHtml(completedText)}</td>
  <td class="num">${escapeQuarterlyPackHtml(valueText)}</td>
  <td>${certLine}${hashLine}<div class="muted">${escapeQuarterlyPackHtml(statusText)}</div></td>
</tr>`;
          })
          .join('\n');

  const orgLineHtml = input.orgName?.trim()
    ? `<div class="sub">${escapeQuarterlyPackHtml(labels.org)}: ${escapeQuarterlyPackHtml(input.orgName.trim())}</div>`
    : '';

  const truncatedHtml = input.truncated
    ? `<div class="warn-box">${escapeQuarterlyPackHtml(labels.truncatedBanner)}</div>`
    : '';

  const valuesNoticeHtml =
    input.valuesStatus === 'error'
      ? `<div class="warn-box">${escapeQuarterlyPackHtml(labels.valuesErrorBanner)}</div>`
      : input.valuesStatus === 'partial'
        ? `<div class="warn-box">${escapeQuarterlyPackHtml(labels.valuesPartialBanner)}</div>`
        : '';

  const excludedHrHtml =
    summary.excludedHrCount > 0
      ? `<div class="muted" style="margin-bottom:8px;">${escapeQuarterlyPackHtml(labels.excludedHrBanner)}</div>`
      : '';

  const missingMstHtml =
    summary.missingMstCount > 0
      ? `<div class="warn-box">${escapeQuarterlyPackHtml(labels.missingMstBanner)}</div>`
      : '';

  const uncheckedMstHtml =
    summary.uncheckedMstCount > 0
      ? `<div class="warn-box">${escapeQuarterlyPackHtml(labels.uncheckedMstBanner)}</div>`
      : '';

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<title>${escapeQuarterlyPackHtml(`${heading} - ${summary.period.label}`)}</title>
<style>
@page { size: A4 landscape; margin: 10mm; }
* { box-sizing: border-box; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: CanvasText; background: Canvas; margin: 0; padding: 14px; font-size: 11px; line-height: 1.38; }
.header { display: flex; justify-content: space-between; align-items: flex-start; gap: 14px; border-bottom: 2px solid currentColor; padding-bottom: 8px; margin-bottom: 10px; }
h1 { margin: 0 0 3px; font-size: 15px; font-weight: 700; }
h2 { margin: 12px 0 6px; font-size: 12px; font-weight: 700; }
.sub { font-size: 11px; opacity: 0.85; }
.meta { text-align: right; font-size: 10.5px; opacity: 0.85; }
.muted { opacity: 0.72; font-size: 10px; }
.warn-box { border: 1px solid currentColor; border-radius: 6px; padding: 6px 8px; margin-bottom: 8px; font-weight: 600; }
.kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-bottom: 10px; }
.kpi { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 6px; padding: 6px 8px; }
.kpi-label { font-size: 10px; opacity: 0.72; }
.kpi-value { font-size: 13.5px; font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
table { width: 100%; border-collapse: collapse; margin-top: 4px; }
.currency-table { max-width: 460px; margin-bottom: 8px; }
th, td { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); padding: 4px 6px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
th { background: color-mix(in srgb, currentColor 6%, transparent); font-weight: 600; font-size: 10.5px; }
.num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 9.5px; }
.hash { word-break: break-all; max-width: 210px; }
.mst-missing { font-weight: 700; text-decoration: underline; }
td.empty { text-align: center; opacity: 0.7; padding: 12px; }
.signatures { display: grid; grid-template-columns: repeat(2, 1fr); gap: 20px; margin-top: 18px; text-align: center; page-break-inside: avoid; }
.sig-title { font-weight: 700; font-size: 11px; }
.sig-hint { font-size: 10px; opacity: 0.72; margin-top: 2px; margin-bottom: 38px; }
@media print { body { padding: 0; } }
</style>
</head>
<body>
<div class="header">
  <div>
    <h1>${escapeQuarterlyPackHtml(heading)}</h1>
    <div class="sub"><strong>${escapeQuarterlyPackHtml(labels.quarter)}: ${escapeQuarterlyPackHtml(summary.period.label)}</strong></div>
    ${orgLineHtml}
  </div>
  <div class="meta">
    <div>${escapeQuarterlyPackHtml(labels.dateRange)}: ${escapeQuarterlyPackHtml(summary.period.dateFrom)} .. ${escapeQuarterlyPackHtml(summary.period.dateTo)}</div>
    <div>${escapeQuarterlyPackHtml(labels.generatedAt)}: ${escapeQuarterlyPackHtml(input.generatedAtLabel)}</div>
  </div>
</div>

${truncatedHtml}
${valuesNoticeHtml}
${missingMstHtml}
${uncheckedMstHtml}
${excludedHrHtml}

<div class="kpis">
  <div class="kpi"><div class="kpi-label">${escapeQuarterlyPackHtml(labels.totalDocs)}</div><div class="kpi-value">${escapeQuarterlyPackHtml(String(summary.totalDocuments))}</div></div>
  <div class="kpi"><div class="kpi-label">${escapeQuarterlyPackHtml(labels.verifiedHashes)}</div><div class="kpi-value">${escapeQuarterlyPackHtml(String(summary.verifiedHashCount))}/${escapeQuarterlyPackHtml(String(summary.totalDocuments))}</div></div>
  <div class="kpi"><div class="kpi-label">${escapeQuarterlyPackHtml(labels.missingMst)}</div><div class="kpi-value">${escapeQuarterlyPackHtml(String(summary.missingMstCount))}</div></div>
</div>

<h2>${escapeQuarterlyPackHtml(labels.currencyHeading)}</h2>
${currencyRowsHtml}

<h2>${escapeQuarterlyPackHtml(labels.tableHeading)}</h2>
<table>
<thead>
<tr>
  <th class="num">${escapeQuarterlyPackHtml(labels.colIdx)}</th>
  <th>${escapeQuarterlyPackHtml(labels.colTitle)}</th>
  <th>${escapeQuarterlyPackHtml(labels.colCounterparty)}</th>
  <th>${escapeQuarterlyPackHtml(labels.colMst)}</th>
  <th class="num">${escapeQuarterlyPackHtml(labels.colCompleted)}</th>
  <th class="num">${escapeQuarterlyPackHtml(labels.colValue)}</th>
  <th>${escapeQuarterlyPackHtml(labels.colVerify)}</th>
</tr>
</thead>
<tbody>
${indexRowsHtml}
</tbody>
</table>

<div class="signatures">
  <div>
    <div class="sig-title">${escapeQuarterlyPackHtml(labels.sigAccountant)}</div>
    <div class="sig-hint">${escapeQuarterlyPackHtml(labels.sigHint)}</div>
  </div>
  <div>
    <div class="sig-title">${escapeQuarterlyPackHtml(labels.sigDirector)}</div>
    <div class="sig-hint">${escapeQuarterlyPackHtml(labels.sigHint)}</div>
  </div>
</div>
</body>
</html>`;
}
