// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain model, BigInt decimal-string money arithmetic (zero JS float math),
// QR / Warranty code lookup parser, snag photo validation, RBAC guards, single-flight action lock,
// scoped idempotency store, @Vy staleness fencing, StepUpGate R2 retention wrappers,
// and strongly-typed LudyClient RPC helpers for Mobile Project Snags & Warranty (Wave 38B Slice 1, issue #12052).

import {
  isMfaRequired,
  isOrgAccessRevoked,
  isStepUpRequired,
  isUnauthenticated,
  type LudyClient,
} from '@ludy/client';
import type { StepUpGate } from '../../auth/step-up.ts';
import type { MessageKey } from '../../i18n.ts';
import {
  isSafeLocalReceiptUri,
  type CapturedReceiptAsset,
} from '../../platform/media.ts';
import { createIdempotencyKey, type Locale, type RandomBytesPort } from '../approvals/format.ts';
import { isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  normalizeReceiptMimeType,
  sanitizeReceiptFilename,
  sniffReceiptBytes,
} from '../capture/validation.ts';
import { isValidUuid } from '../conversations/model.ts';
import type { TeamworkErrorKind } from './model.ts';
import {
  PORTAL_SHARE_PAGE_PATH,
  SHARE_CAPABILITY_TOKEN_PATTERN,
  resolveValidatedShareWebOrigin,
} from './share-links-model.ts';
import {
  type CachedProjectSnagsWarrantySnapshot,
  type CachedSnagCoverageVerdict,
  type CachedSnagItem,
  type CachedSnagPhotoMime,
  type CachedSnagSeverity,
  type CachedSnagStatus,
  type CachedSnagWarrantyCurrency,
  type CachedWarrantyItem,
  type CachedWarrantyMaintenanceCadence,
  type CachedWarrantyRetentionStatus,
  type CachedWarrantyStatus,
  type TeamworkSnagsWarrantyCache,
} from './snags-warranty-cache.ts';

export const SNAGS_WARRANTY_TABS = ['snags', 'warranties', 'advisor'] as const;
export type SnagsWarrantyTab = (typeof SNAGS_WARRANTY_TABS)[number];

export const SNAG_PHASES = ['all', 'pre_handover', 'post_handover'] as const;
export type SnagPhaseFilter = (typeof SNAG_PHASES)[number];
export type SnagPhase = 'pre_handover' | 'post_handover';

export const SNAG_SEVERITIES: readonly CachedSnagSeverity[] = ['critical', 'major', 'minor'];
export const SNAG_STATUSES: readonly CachedSnagStatus[] = [
  'open',
  'in_progress',
  'fixed',
  'verified',
  'wont_fix',
];
export const SNAG_WO_VAT_RATES = ['KCT', '0%', '5%', '8%', '10%'] as const;
export type SnagWorkOrderVatRate = (typeof SNAG_WO_VAT_RATES)[number];
export type SnagWorkOrderVendorKind = 'person' | 'company';
export const WARRANTY_CURRENCIES: readonly CachedSnagWarrantyCurrency[] = ['VND', 'USD', 'EUR'];
export const WARRANTY_RETENTION_MARK_TARGETS = ['held', 'released', 'forfeited'] as const;
export type WarrantyRetentionMarkTarget = (typeof WARRANTY_RETENTION_MARK_TARGETS)[number];

export const SNAG_LIST_LIMIT = 100;
export const SNAG_MAX_LIVE_PAGES = 5;
export const WARRANTY_EXPIRING_SOON_DAYS = 30;
export const MAX_SNAG_TITLE_LEN = 200;
export const MAX_SNAG_DESC_LEN = 4000;
export const MAX_SNAG_LOCATION_LEN = 200;
export const MAX_SNAG_RESOLUTION_NOTE_LEN = 2000;
export const MAX_WARRANTY_TITLE_LEN = 200;
export const MAX_WARRANTY_SCOPE_LEN = 8000;
export const MAX_WARRANTY_NOTE_LEN = 2000;
export const MAX_VENDOR_NAME_LEN = 120;
export const MAX_SNAG_PHOTO_BYTES = 10 * 1024 * 1024;
export const SLA_RESPONSE_HOURS_MIN = 1;
export const SLA_RESPONSE_HOURS_MAX = 720;
export const SLA_RESOLUTION_HOURS_MIN = 1;
export const SLA_RESOLUTION_HOURS_MAX = 2160;

export type SnagListApiResult = Awaited<ReturnType<LudyClient['projects']['snags']['list']>>;
export type SnagMutateApiResult = Awaited<ReturnType<LudyClient['projects']['snags']['create']>>;
export type SnagDeleteApiResult = Awaited<ReturnType<LudyClient['projects']['snags']['delete']>>;
export type SnagLinkTaskApiResult = Awaited<
  ReturnType<LudyClient['projects']['snags']['linkTask']>
>;
export type SnagDispatchWorkOrderApiResult = Awaited<
  ReturnType<LudyClient['projects']['snags']['dispatchWorkOrder']>
>;
export type WarrantyListApiResult = Awaited<
  ReturnType<LudyClient['projects']['warranties']['list']>
>;
export type WarrantySummaryApiResult = Awaited<
  ReturnType<LudyClient['projects']['warranties']['summary']>
>;
export type WarrantyMutateApiResult = Awaited<
  ReturnType<LudyClient['projects']['warranties']['create']>
>;
export type WarrantyRetentionReleaseApiResult = Awaited<
  ReturnType<LudyClient['projects']['warranties']['requestRetentionRelease']>
>;
export type WarrantySpawnMaintenanceApiResult = Awaited<
  ReturnType<LudyClient['projects']['warranties']['spawnMaintenanceTask']>
>;
export type WarrantyAdvisorApiResult = Awaited<
  ReturnType<LudyClient['projects']['warranties']['advise']>
>;
export type WarrantyAdvisorDispatchRecommendation =
  WarrantyAdvisorApiResult['dispatchRecommendations'][number];
export type WarrantyAdvisorQuoteLine = WarrantyAdvisorApiResult['outOfWarrantyQuoteLines'][number];
export type WarrantyAdvisorFlagCode = WarrantyAdvisorApiResult['verifiedFlagCodes'][number];
export type WarrantyAdvisorVerdict = WarrantyAdvisorApiResult['coverageVerdict'];
export type ChangeOrderCreateApiResult = Awaited<
  ReturnType<LudyClient['projects']['changeOrders']['create']>
>;

export interface SnagsWarrantyClient {
  projects: {
    get?: LudyClient['projects']['get'] | undefined;
    snags: Pick<
      LudyClient['projects']['snags'],
      | 'list'
      | 'get'
      | 'create'
      | 'update'
      | 'transition'
      | 'delete'
      | 'linkTask'
      | 'dispatchWorkOrder'
    >;
    warranties: Pick<
      LudyClient['projects']['warranties'],
      | 'list'
      | 'summary'
      | 'create'
      | 'update'
      | 'delete'
      | 'requestRetentionRelease'
      | 'markRetentionStatus'
      | 'spawnMaintenanceTask'
      | 'advise'
    >;
    changeOrders?: Pick<LudyClient['projects']['changeOrders'], 'create'> | undefined;
    portal?: Pick<LudyClient['projects']['portal'], 'linkList'> | undefined;
  };
}

export type SnagsWarrantyErrorKind =
  | TeamworkErrorKind
  | 'step-up-cancelled'
  | 'step-up-account-mismatch'
  | 'step-up-failed'
  | 'validation';

export type SnagsWarrantyActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      kind: SnagsWarrantyErrorKind;
      code: string | null;
      message: string | null;
      module?: string | null;
    };

export interface SnagsWarrantySectionErrors {
  snags: boolean;
  warranties: boolean;
  summary: boolean;
}

export type SnagsWarrantyLoadOutcome =
  | {
      ok: true;
      value: CachedProjectSnagsWarrantySnapshot;
      partial: boolean;
      sectionErrors: SnagsWarrantySectionErrors;
    }
  | {
      ok: false;
      kind: TeamworkErrorKind;
      code: string | null;
      message: string | null;
      module?: string | null;
    };

// ============================================================================
// Pure BigInt decimal-string money arithmetic (ZERO JS float math)
// ============================================================================

const DECIMAL_SIGNED_RE = /^([+-])?(\d+)(?:\.(\d+))?$/;
const POSITIVE_MONEY_4_RE =
  /^(?:0\.(?:[1-9]\d{0,3}|0[1-9]\d{0,2}|00[1-9]\d?|000[1-9])|[1-9]\d{0,13}(?:\.\d{1,4})?)$/;
const NON_NEGATIVE_MONEY_4_RE = /^(?:0|[1-9]\d{0,13})(?:\.\d{1,4})?$/;
const VND_DOT_GROUPED_RE = /^[1-9]\d{0,2}(?:\.\d{3})+$/;
const VND_COMMA_GROUPED_RE = /^[1-9]\d{0,2}(?:,\d{3})+$/;
const VND_INT_ZERO_FRAC_RE = /^(\d{1,14})(?:\.0{1,4})?$/;
const POSITIVE_FX_RATE_6_RE =
  /^(?:0\.(?:[1-9]\d{0,5}|0[1-9]\d{0,4}|00[1-9]\d{0,3}|000[1-9]\d{0,2}|0000[1-9]\d?|00000[1-9])|[1-9]\d{0,9}(?:\.\d{1,6})?)$/;
const ACCOUNT_CODE_RE = /^[0-9A-Za-z.]{3,12}$/;
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

function pow10BigInt(digits: number): bigint {
  let factor = 1n;
  for (let i = 0; i < digits; i += 1) {
    factor *= 10n;
  }
  return factor;
}

export function parseDecimalToScaledBigInt(raw: string, scaleDigits = 4): bigint | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = DECIMAL_SIGNED_RE.exec(trimmed);
  if (!match) return null;
  const sign = match[1] === '-' ? -1n : 1n;
  const intPart = match[2] ?? '0';
  const fracPart = match[3] ?? '';
  const factor = pow10BigInt(scaleDigits);

  let scaledFrac = 0n;
  if (fracPart.length === 0) {
    scaledFrac = 0n;
  } else if (fracPart.length <= scaleDigits) {
    scaledFrac = BigInt(fracPart.padEnd(scaleDigits, '0'));
  } else {
    const head = fracPart.slice(0, scaleDigits);
    const nextDigit = fracPart.charCodeAt(scaleDigits) - 48;
    scaledFrac = BigInt(head) + (nextDigit >= 5 ? 1n : 0n);
  }
  return sign * (BigInt(intPart) * factor + scaledFrac);
}

export function formatScaledBigInt(scaled: bigint, scaleDigits = 4): string {
  if (scaled === 0n) return '0';
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const factor = pow10BigInt(scaleDigits);
  const intPart = abs / factor;
  const fracPart = abs % factor;
  const sign = negative ? '-' : '';
  if (fracPart === 0n) {
    return `${sign}${intPart.toString()}`;
  }
  const fracText = fracPart.toString().padStart(scaleDigits, '0').replace(/0+$/, '');
  return `${sign}${intPart.toString()}.${fracText}`;
}

export function compareDecimalStrings(a: string, b: string, scaleDigits = 4): -1 | 0 | 1 | null {
  const left = parseDecimalToScaledBigInt(a, scaleDigits);
  const right = parseDecimalToScaledBigInt(b, scaleDigits);
  if (left === null || right === null) return null;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function sumDecimalMoneyStrings(values: readonly string[]): string {
  let total = 0n;
  for (const raw of values) {
    const parsed = parseDecimalToScaledBigInt(raw, 4);
    if (parsed !== null) total += parsed;
  }
  return formatScaledBigInt(total, 4);
}

export function sumAdvisorQuoteLinesDecimal(lines: readonly WarrantyAdvisorQuoteLine[]): string {
  let total = 0n;
  for (const line of lines) {
    const parsed = parseDecimalToScaledBigInt(line.estimatedTotal, 2);
    if (parsed !== null) total += parsed;
  }
  const negative = total < 0n;
  const abs = negative ? -total : total;
  const intPart = abs / 100n;
  const fracPart = abs % 100n;
  return `${negative ? '-' : ''}${intPart.toString()}.${fracPart.toString().padStart(2, '0')}`;
}

export function formatAdvisorQuoteAmountPrefill(
  lines: readonly WarrantyAdvisorQuoteLine[],
  currency: CachedSnagWarrantyCurrency,
): string {
  let total = 0n;
  for (const line of lines) {
    const parsed = parseDecimalToScaledBigInt(line.estimatedTotal, 2);
    if (parsed !== null) total += parsed;
  }
  if (total <= 0n) return '';
  if (currency === 'VND') {
    const roundedDong = (total + 50n) / 100n;
    return roundedDong > 0n ? roundedDong.toString() : '';
  }
  const intPart = total / 100n;
  const fracPart = total % 100n;
  return `${intPart.toString()}.${fracPart.toString().padStart(2, '0')}`;
}

function hasDisallowedControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateRequiredText(
  raw: string,
  maxLen: number,
): { ok: true; value: string } | { ok: false; reason: 'empty' | 'too_long' | 'control_chars' } {
  if (hasDisallowedControlChars(raw)) return { ok: false, reason: 'control_chars' };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: false, reason: 'empty' };
  if (trimmed.length > maxLen) return { ok: false, reason: 'too_long' };
  return { ok: true, value: trimmed };
}

export function validateOptionalText(
  raw: string,
  maxLen: number,
): { ok: true; value: string | undefined } | { ok: false; reason: 'too_long' | 'control_chars' } {
  if (hasDisallowedControlChars(raw)) return { ok: false, reason: 'control_chars' };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: true, value: undefined };
  if (trimmed.length > maxLen) return { ok: false, reason: 'too_long' };
  return { ok: true, value: trimmed };
}

function normalizeLocaleDecimalString(raw: string, locale: Locale, re: RegExp): string | null {
  const cleaned = raw.trim().replace(/\s+/g, '');
  if (!cleaned) return null;
  if (locale === 'vi' && VND_DOT_GROUPED_RE.test(cleaned)) return null;
  if (cleaned.includes('.') && cleaned.includes(',')) return null;
  if (locale === 'en' && cleaned.includes(',')) return null;

  let normalized = cleaned;
  if (locale === 'vi' && cleaned.includes(',')) {
    const parts = cleaned.split(',');
    if (parts.length !== 2) return null;
    normalized = `${parts[0]}.${parts[1]}`;
  }
  return re.test(normalized) ? normalized : null;
}

function normalizeMoneyInput(
  raw: string,
  currency: CachedSnagWarrantyCurrency | null | undefined,
  allowZero: boolean,
  locale: Locale = 'vi',
): string | null {
  const cleaned = raw.trim().replace(/\s+/g, '');
  if (!cleaned) return null;
  if (currency === 'VND') {
    let digits: string | null = null;
    if (VND_DOT_GROUPED_RE.test(cleaned)) {
      if (locale !== 'vi') return null;
      digits = cleaned.replace(/\./g, '');
    } else if (VND_COMMA_GROUPED_RE.test(cleaned)) {
      if (locale !== 'en') return null;
      digits = cleaned.replace(/,/g, '');
    } else {
      const m = VND_INT_ZERO_FRAC_RE.exec(cleaned);
      if (m?.[1]) {
        digits = m[1].replace(/^0+(?=\d)/, '');
      }
    }
    if (!digits || digits.length > 14) return null;
    if (!allowZero && digits === '0') return null;
    return digits;
  }
  const re = allowZero ? NON_NEGATIVE_MONEY_4_RE : POSITIVE_MONEY_4_RE;
  return normalizeLocaleDecimalString(cleaned, locale, re);
}

export function validatePositiveMoneyInput(
  raw: string,
  currency?: CachedSnagWarrantyCurrency | null,
  locale: Locale = 'vi',
): { ok: true; value: string } | { ok: false; reason: 'invalid' } {
  const normalized = normalizeMoneyInput(raw, currency, false, locale);
  return normalized ? { ok: true, value: normalized } : { ok: false, reason: 'invalid' };
}

export function validateRetentionAmountInput(
  raw: string,
  currency: CachedSnagWarrantyCurrency = 'VND',
  locale: Locale = 'vi',
): { ok: true; value: string } | { ok: false; reason: 'invalid' } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: '0' };
  const normalized = normalizeMoneyInput(trimmed, currency, true, locale);
  return normalized ? { ok: true, value: normalized } : { ok: false, reason: 'invalid' };
}

export function validateFxRateInput(
  raw: string,
  locale: Locale = 'vi',
): { ok: true; value: string } | { ok: false; reason: 'invalid' } {
  const normalized = normalizeLocaleDecimalString(raw, locale, POSITIVE_FX_RATE_6_RE);
  return normalized ? { ok: true, value: normalized } : { ok: false, reason: 'invalid' };
}

export function validateAccountCodeInput(
  raw: string,
): { ok: true; value: string } | { ok: false; reason: 'invalid' } {
  const trimmed = raw.trim();
  return ACCOUNT_CODE_RE.test(trimmed)
    ? { ok: true, value: trimmed }
    : { ok: false, reason: 'invalid' };
}

export function validateLocalDateYmd(
  raw: string,
): { ok: true; value: string } | { ok: false; reason: 'invalid' } {
  const trimmed = raw.trim();
  const match = YMD_RE.exec(trimmed);
  if (!match) return { ok: false, reason: 'invalid' };
  const year = parseInt(match[1] ?? '0', 10);
  const month = parseInt(match[2] ?? '0', 10);
  const day = parseInt(match[3] ?? '0', 10);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) {
    return { ok: false, reason: 'invalid' };
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(probe.getTime()) ||
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day
  ) {
    return { ok: false, reason: 'invalid' };
  }
  return { ok: true, value: trimmed };
}

export function validatePositiveIntInRange(
  raw: string,
  min: number,
  max: number,
): { ok: true; value: number } | { ok: false; reason: 'invalid' } {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { ok: false, reason: 'invalid' };
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return { ok: false, reason: 'invalid' };
  }
  return { ok: true, value: parsed };
}

// ============================================================================
// Snag phase, filters, pre-handover warning, RBAC, and warranty countdown
// ============================================================================

export function deriveSnagPhase(
  snag: Pick<CachedSnagItem, 'warrantyId' | 'origin'>,
): SnagPhase {
  if (snag.warrantyId !== null || snag.origin === 'portal_defect') {
    return 'post_handover';
  }
  return 'pre_handover';
}

export function filterSnags(
  items: readonly CachedSnagItem[],
  filters: {
    phase: SnagPhaseFilter;
    status: CachedSnagStatus | 'all';
    severity: CachedSnagSeverity | 'all';
  },
): CachedSnagItem[] {
  return items.filter((item) => {
    if (filters.phase !== 'all' && deriveSnagPhase(item) !== filters.phase) return false;
    if (filters.status !== 'all' && item.status !== filters.status) return false;
    if (filters.severity !== 'all' && item.severity !== filters.severity) return false;
    return true;
  });
}

export function computePreHandoverOpenSnags(
  items: readonly CachedSnagItem[],
  projectStatus: CachedProjectSnagsWarrantySnapshot['projectStatus'],
): { openCount: number; criticalCount: number; showBanner: boolean } {
  let openCount = 0;
  let criticalCount = 0;
  for (const item of items) {
    if (deriveSnagPhase(item) !== 'pre_handover') continue;
    if (item.status === 'open' || item.status === 'in_progress') {
      openCount += 1;
      if (item.severity === 'critical') criticalCount += 1;
    }
  }
  const activeOrHold = projectStatus === 'active' || projectStatus === 'on_hold';
  return {
    openCount,
    criticalCount,
    showBanner: activeOrHold && openCount > 0,
  };
}

export function canTransitionSnagStatus(
  targetStatus: CachedSnagStatus,
  canManage: boolean,
): boolean {
  if (targetStatus === 'verified' || targetStatus === 'wont_fix') {
    return canManage;
  }
  return true;
}

export function canDeleteSnagItem(
  snag: Pick<CachedSnagItem, 'severity' | 'createdBy'>,
  canWrite: boolean,
  canManage: boolean,
  currentUserId: string | null | undefined,
): boolean {
  if (!canWrite) return false;
  if (canManage) return true;
  if (snag.severity === 'critical') return false;
  return Boolean(currentUserId && snag.createdBy && snag.createdBy === currentUserId);
}

export type WarrantyDisplayState = 'active' | 'expiring_soon' | 'expired' | 'closed' | 'voided';

function parseIsoDayUtcMs(iso: string): number | null {
  const checked = validateLocalDateYmd(iso);
  if (!checked.ok) return null;
  const parts = checked.value.split('-');
  return Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
}

export function deriveWarrantyDisplayState(
  warranty: { status: CachedWarrantyStatus; warrantyEndOn: string },
  todayIso: string,
): { state: WarrantyDisplayState; daysRemaining: number | null } {
  if (warranty.status === 'voided') return { state: 'voided', daysRemaining: null };
  if (warranty.status === 'closed') return { state: 'closed', daysRemaining: null };
  const endMs = parseIsoDayUtcMs(warranty.warrantyEndOn);
  const todayMs = parseIsoDayUtcMs(todayIso);
  if (endMs === null || todayMs === null) {
    return { state: warranty.status === 'expired' ? 'expired' : 'active', daysRemaining: null };
  }
  const diffDays = Math.round((endMs - todayMs) / MS_PER_DAY);
  if (warranty.status === 'expired' || diffDays < 0) {
    return { state: 'expired', daysRemaining: diffDays < 0 ? diffDays : null };
  }
  if (diffDays <= WARRANTY_EXPIRING_SOON_DAYS) {
    return { state: 'expiring_soon', daysRemaining: diffDays };
  }
  return { state: 'active', daysRemaining: diffDays };
}

export function plainWarrantyCoveragePreview(
  scopeMd: string | null | undefined,
  maxLen = 220,
): string {
  if (!scopeMd) return '';
  const cleaned = scopeMd
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*+]|>)\s+/gm, '')
    .replace(/(\*\*|__|~~)/g, '')
    .replace(/(^|\s)[*_]([^*_\n]+)[*_](?=\s|$|[.,;:!?])/g, '$1$2')
    .replace(/[*~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 3).trimEnd()}...`;
}

// ============================================================================
// Quick Warranty QR / Code Lookup Parser & Safe Portal Card URL Validator
// ============================================================================

const WARRANTY_CODE_RE = /\b(WAR-\d{3,})\b/i;

export type WarrantyQrLookupResult =
  | {
      ok: true;
      kind: 'code' | 'id' | 'portal_url';
      code: string | null;
      warrantyId: string | null;
      portalUrl: string | null;
    }
  | {
      ok: false;
      reason: 'empty' | 'unsafe_url' | 'invalid_format';
    };

export function validatePortalCardUrl(rawUrl: string, serverUrl?: string | null): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (hasDisallowedControlChars(trimmed)) return null;

  let candidate = trimmed;
  if (
    trimmed.startsWith(`${PORTAL_SHARE_PAGE_PATH}#`) ||
    trimmed.startsWith(`${PORTAL_SHARE_PAGE_PATH}/`)
  ) {
    const webOrigin = serverUrl ? resolveValidatedShareWebOrigin(serverUrl) : null;
    if (!webOrigin) return null;
    candidate = `${webOrigin}${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.username !== '' || parsed.password !== '') return null;
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]');
  if (parsed.protocol !== 'https:' && !isLocalHttp) return null;

  if (serverUrl) {
    const allowedOrigin = resolveValidatedShareWebOrigin(serverUrl);
    if (!allowedOrigin || parsed.origin !== allowedOrigin) {
      return null;
    }
  }

  let token: string | null = null;
  if (parsed.pathname === PORTAL_SHARE_PAGE_PATH) {
    const rawHash = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : '';
    const hashToken = rawHash.split(/[&?]/, 1)[0] ?? '';
    if (SHARE_CAPABILITY_TOKEN_PATTERN.test(hashToken)) {
      token = hashToken;
    }
  } else if (parsed.pathname.startsWith(`${PORTAL_SHARE_PAGE_PATH}/`)) {
    const rest = parsed.pathname.slice(`${PORTAL_SHARE_PAGE_PATH}/`.length).replace(/\/$/, '');
    if (!rest.includes('/') && SHARE_CAPABILITY_TOKEN_PATTERN.test(rest)) {
      token = rest;
    }
  }

  if (!token) return null;
  return parsed.toString();
}

/**
 * Safely parses a scanned QR payload, pasted warranty portal link, warranty code (WAR-001),
 * or warranty UUID without ever trusting arbitrary URLs or dangerous schemes.
 */
export function parseWarrantyQrOrCodeLookup(
  rawInput: string,
  serverUrl?: string | null,
): WarrantyQrLookupResult {
  if (typeof rawInput !== 'string') return { ok: false, reason: 'empty' };
  const trimmed = rawInput.trim();
  if (!trimmed) return { ok: false, reason: 'empty' };
  if (hasDisallowedControlChars(trimmed)) return { ok: false, reason: 'unsafe_url' };

  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('file:')
  ) {
    return { ok: false, reason: 'unsafe_url' };
  }

  // Portal URL (absolute or relative /-/portal)
  if (
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    trimmed.startsWith(`${PORTAL_SHARE_PAGE_PATH}#`) ||
    trimmed.startsWith(`${PORTAL_SHARE_PAGE_PATH}/`)
  ) {
    const safeUrl = validatePortalCardUrl(trimmed, serverUrl);
    if (!safeUrl) return { ok: false, reason: 'unsafe_url' };

    let extractedCode: string | null = null;
    let extractedId: string | null = null;
    try {
      const parsed = new URL(safeUrl);
      const queryCode =
        parsed.searchParams.get('warranty') ??
        parsed.searchParams.get('code') ??
        parsed.searchParams.get('w');
      if (queryCode) {
        const codeMatch = WARRANTY_CODE_RE.exec(queryCode.trim());
        if (codeMatch?.[1]) extractedCode = codeMatch[1].toUpperCase();
        else if (isValidUuid(queryCode.trim())) extractedId = queryCode.trim().toLowerCase();
      }
      if (!extractedCode && !extractedId && parsed.hash) {
        const hashParams = parsed.hash.slice(1).split('&').slice(1);
        for (const pair of hashParams) {
          const [k, v] = pair.split('=');
          if (!k || !v) continue;
          const decoded = decodeURIComponent(v).trim();
          if (k === 'warranty' || k === 'code' || k === 'w') {
            const codeMatch = WARRANTY_CODE_RE.exec(decoded);
            if (codeMatch?.[1]) extractedCode = codeMatch[1].toUpperCase();
            else if (isValidUuid(decoded)) extractedId = decoded.toLowerCase();
          }
        }
      }
    } catch {
      // Safe URL already validated above.
    }

    return {
      ok: true,
      kind: 'portal_url',
      code: extractedCode,
      warrantyId: extractedId,
      portalUrl: safeUrl,
    };
  }

  // Exact UUID warranty ID
  if (isValidUuid(trimmed)) {
    return {
      ok: true,
      kind: 'id',
      code: null,
      warrantyId: trimmed.toLowerCase(),
      portalUrl: null,
    };
  }

  // Direct WAR-xxx code (or QR sticker text containing WAR-xxx)
  const codeMatch = WARRANTY_CODE_RE.exec(trimmed);
  if (codeMatch?.[1]) {
    return {
      ok: true,
      kind: 'code',
      code: codeMatch[1].toUpperCase(),
      warrantyId: null,
      portalUrl: null,
    };
  }

  return { ok: false, reason: 'invalid_format' };
}

export function findMatchingWarranty(
  warranties: readonly CachedWarrantyItem[],
  lookup: Extract<WarrantyQrLookupResult, { ok: true }>,
): CachedWarrantyItem | null {
  if (lookup.warrantyId) {
    const byId = warranties.find((w) => w.id.toLowerCase() === lookup.warrantyId?.toLowerCase());
    if (byId) return byId;
  }
  if (lookup.code) {
    const byCode = warranties.find((w) => w.code.toUpperCase() === lookup.code?.toUpperCase());
    if (byCode) return byCode;
  }
  // Never guess or fall back to an unrelated active warranty when a lookup carries
  // no matching warranty ID or WAR-xxx code (prevents cross-project portal link mis-attribution).
  return null;
}

export interface AdvisorSubcontractorWoPrefill {
  vendorPartyId: null;
  vendorName: string;
  vendorKind: SnagWorkOrderVendorKind;
  agreedAmount: '';
  currency: CachedSnagWarrantyCurrency;
  vatRate: SnagWorkOrderVatRate;
  dueOn: '';
  scopeMd: string;
}

/**
 * Builds a clean work-order prefill from a subcontractor advisor recommendation.
 * Always leaves vendorPartyId null because subcontractor recommendation targetId
 * refers to a prior work order ID, not a CRM party ID; resets all prior form fields.
 */
export function buildAdvisorSubcontractorWoPrefill(
  rec: WarrantyAdvisorDispatchRecommendation,
  advisorCurrency: CachedSnagWarrantyCurrency,
): AdvisorSubcontractorWoPrefill {
  return {
    vendorPartyId: null,
    vendorName: rec.vendorName ?? rec.label,
    vendorKind: 'person',
    agreedAmount: '',
    currency: advisorCurrency,
    vatRate: 'KCT',
    dueOn: '',
    scopeMd: rec.rationale,
  };
}

/**
 * Formats client-safe warranty summary text for external Share/Copy.
 * Strictly omits internal retention holdback figures and arbitrary pasted portal capability URLs.
 */
export function buildClientSafeWarrantyShareText(input: {
  projectName: string;
  warranty: Pick<CachedWarrantyItem, 'code' | 'title' | 'scopePreview'>;
  periodLine: string;
  slaLine: string;
}): string {
  const lines = [
    `${input.projectName} - ${input.warranty.code}: ${input.warranty.title}`,
    input.periodLine,
    input.slaLine,
    ...(input.warranty.scopePreview ? [input.warranty.scopePreview] : []),
  ];
  return lines.join('\n');
}

// ============================================================================
// Snag Field Photo Asset Validation (matching PROJECT_SNAG_PHOTO_MAX_BYTES & MIME policy)
// ============================================================================

export type SnagPhotoValidationResult =
  | {
      ok: true;
      asset: {
        uri: string | null;
        bytes: Uint8Array | null;
        filename: string;
        mimeType: CachedSnagPhotoMime;
        sizeBytes: number;
      };
    }
  | { ok: false; reason: 'invalid_source' | 'empty' | 'too_large' | 'unsupported_type' };

export function validateSnagPhotoAsset(asset: CapturedReceiptAsset): SnagPhotoValidationResult {
  const hasBytes = asset.bytes instanceof Uint8Array && asset.bytes.byteLength > 0;
  const validUri = asset.uri !== null && isSafeLocalReceiptUri(asset.uri);
  if (!hasBytes && !validUri) {
    return { ok: false, reason: 'invalid_source' };
  }
  const sizeBytes = hasBytes && asset.bytes ? asset.bytes.byteLength : asset.sizeBytes;
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return { ok: false, reason: 'empty' };
  }
  if (sizeBytes > MAX_SNAG_PHOTO_BYTES) {
    return { ok: false, reason: 'too_large' };
  }

  let mime = normalizeReceiptMimeType(asset.mimeType);
  if (hasBytes && asset.bytes) {
    const sniffed = sniffReceiptBytes(asset.bytes);
    if (!sniffed) {
      return { ok: false, reason: 'unsupported_type' };
    }
    if (mime && mime !== sniffed) {
      return { ok: false, reason: 'unsupported_type' };
    }
    mime = sniffed;
  }
  if (!mime) {
    return { ok: false, reason: 'unsupported_type' };
  }

  const filename = sanitizeReceiptFilename(asset.filename, mime);
  return {
    ok: true,
    asset: {
      uri: validUri ? asset.uri : null,
      bytes: hasBytes && asset.bytes ? asset.bytes : null,
      filename,
      mimeType: mime,
      sizeBytes,
    },
  };
}

// ============================================================================
// Staleness Fencing, Action Lock, Scoped Idempotency & Error Normalization
// ============================================================================

export interface AdvisorRequestFenceState {
  orgId: string | null;
  projectId: string;
  snagId: string;
  seq: number;
}

export interface AdvisorRequestFence {
  begin(ctx: { orgId: string | null; projectId: string; snagId: string }): AdvisorRequestFenceState;
  invalidate(ctx: { orgId: string | null; projectId: string; snagId?: string }): void;
  isCurrent(
    token: AdvisorRequestFenceState,
    live: { orgId: string | null; projectId: string; snagId: string },
  ): boolean;
}

export function createAdvisorRequestFence(): AdvisorRequestFence {
  let seq = 0;
  let current: AdvisorRequestFenceState = {
    orgId: null,
    projectId: '',
    snagId: '',
    seq: 0,
  };
  return {
    begin(ctx) {
      seq += 1;
      current = {
        orgId: ctx.orgId,
        projectId: ctx.projectId,
        snagId: ctx.snagId,
        seq,
      };
      return { ...current };
    },
    invalidate(ctx) {
      seq += 1;
      current = {
        orgId: ctx.orgId,
        projectId: ctx.projectId,
        snagId: ctx.snagId ?? '',
        seq,
      };
    },
    isCurrent(token, live) {
      return (
        token.seq === current.seq &&
        token.orgId === live.orgId &&
        token.projectId === live.projectId &&
        token.snagId === live.snagId
      );
    },
  };
}

export interface SnagsWarrantyActionLock {
  isBusy(key: string): boolean;
  tryAcquire(key: string): boolean;
  release(key: string): void;
  hasAnyBusy(): boolean;
  lockedKeys(): ReadonlySet<string>;
}

export function createSnagsWarrantyActionLock(): SnagsWarrantyActionLock {
  const active = new Set<string>();
  return {
    isBusy(key) {
      return active.has(key);
    },
    tryAcquire(key) {
      const k = key.trim();
      if (!k || active.has(k)) return false;
      active.add(k);
      return true;
    },
    release(key) {
      active.delete(key.trim());
    },
    hasAnyBusy() {
      return active.size > 0;
    },
    lockedKeys() {
      return new Set(active);
    },
  };
}

export interface ScopedSnagsWarrantyIdempotencyStore {
  getOrCreate(
    scopeKey: string,
    slotKey: string,
    payloadFingerprint: string,
    crypto: RandomBytesPort,
  ): string;
  clear(scopeKey: string, slotKey: string): void;
  clearScope(scopeKey: string): void;
  clearAll(): void;
}

export function createScopedSnagsWarrantyIdempotencyStore(): ScopedSnagsWarrantyIdempotencyStore {
  const entries = new Map<string, { fingerprint: string; key: string }>();
  const makeKey = (scopeKey: string, slotKey: string) => `${scopeKey}::${slotKey}`;
  return {
    getOrCreate(scopeKey, slotKey, payloadFingerprint, crypto) {
      const composite = makeKey(scopeKey, slotKey);
      const existing = entries.get(composite);
      if (existing && existing.fingerprint === payloadFingerprint) {
        return existing.key;
      }
      const key = createIdempotencyKey(crypto);
      entries.set(composite, { fingerprint: payloadFingerprint, key });
      return key;
    },
    clear(scopeKey, slotKey) {
      entries.delete(makeKey(scopeKey, slotKey));
    },
    clearScope(scopeKey) {
      const prefix = `${scopeKey}::`;
      for (const k of Array.from(entries.keys())) {
        if (k.startsWith(prefix)) entries.delete(k);
      }
    },
    clearAll() {
      entries.clear();
    },
  };
}

export const sharedSnagsWarrantyIdempotencyStore: ScopedSnagsWarrantyIdempotencyStore =
  createScopedSnagsWarrantyIdempotencyStore();

export function shouldRetainIdempotencyKeyAfterError(
  kind: SnagsWarrantyErrorKind,
  code?: string | null,
): boolean {
  if (code === 'IDEMPOTENCY_MISMATCH') return false;
  return (
    kind === 'offline' ||
    kind === 'generic' ||
    kind === 'mfa' ||
    kind === 'step-up-cancelled' ||
    kind === 'step-up-account-mismatch' ||
    kind === 'step-up-failed'
  );
}

function readErrorModule(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const obj = error as Record<string, unknown>;
  const direct = obj.module;
  if (typeof direct === 'string' && direct.trim().length > 0) {
    return direct.trim().toLowerCase();
  }
  const data = obj.data;
  if (data && typeof data === 'object') {
    const mod = (data as Record<string, unknown>).module;
    if (typeof mod === 'string' && mod.trim().length > 0) {
      return mod.trim().toLowerCase();
    }
  }
  const details = obj.details;
  if (details && typeof details === 'object') {
    const mod = (details as Record<string, unknown>).module;
    if (typeof mod === 'string' && mod.trim().length > 0) {
      return mod.trim().toLowerCase();
    }
  }
  return null;
}

/**
 * Determines whether a failed mutation should wipe the local project cache and clear the sheet.
 * Secondary module-off errors (for example, `finance` disabled when requesting retention release)
 * MUST NOT wipe the Projects sheet.
 */
export function shouldPurgeCacheForActionError(outcome: {
  kind: SnagsWarrantyErrorKind;
  module?: string | null;
}): boolean {
  if (outcome.kind === 'auth') return true;
  if (outcome.kind === 'module-disabled') {
    return outcome.module === 'projects';
  }
  return false;
}

/**
 * Formats 409 conflict feedback: surfaces actionable server guidance for domain `PROJECT_*`
 * business codes (for example `PROJECT_WARRANTY_RETENTION_PROPOSAL_REQUIRED` or
 * `PROJECT_SNAG_WORK_ORDER_ALREADY_LINKED`), keeping generic conflict text for stale revisions.
 */
export function formatConflictActionFeedback(
  outcome: { code: string | null; message: string | null },
  genericConflictText: string,
): string {
  if (outcome.code?.startsWith('PROJECT_') && outcome.message && outcome.message.trim().length > 0) {
    return outcome.message.trim();
  }
  return genericConflictText;
}

export function normalizeSnagsWarrantyError(
  error: unknown,
  onKernelError?: (err: unknown) => void,
): {
  ok: false;
  kind: TeamworkErrorKind;
  code: string | null;
  message: string | null;
  module: string | null;
} {
  const { code, status, message } = readErrorCodeAndStatus(error);
  const module = readErrorModule(error);
  if (isMfaRequired(error) || isStepUpRequired(error)) {
    return { ok: false, kind: 'mfa', code, message, module };
  }
  if (isUnauthenticated(error) || isOrgAccessRevoked(error)) {
    onKernelError?.(error);
    return { ok: false, kind: 'auth', code, message, module };
  }
  if (
    code === 'MODULE_OFF' ||
    code === 'MODULE_DISABLED' ||
    (status === 404 && (code === 'NOT_ENABLED' || code === 'APP_DISABLED'))
  ) {
    return { ok: false, kind: 'module-disabled', code, message, module };
  }
  if (status === 403 || code === 'FORBIDDEN' || code === 'ROLE_FORBIDDEN' || code === 'NOT_ELIGIBLE') {
    return { ok: false, kind: 'forbidden', code, message, module };
  }
  if (status === 404 || code === 'NOT_FOUND') {
    return { ok: false, kind: 'not-found', code, message, module };
  }
  if (
    status === 409 ||
    code === 'CONFLICT' ||
    code === 'STALE_REVISION' ||
    code === 'REVISION_MISMATCH' ||
    code === 'INVALID_STATE'
  ) {
    return { ok: false, kind: 'conflict', code, message, module };
  }
  if (isLikelyNetworkError(error)) {
    return { ok: false, kind: 'offline', code, message, module };
  }
  return { ok: false, kind: 'generic', code, message, module };
}

export async function purgeSnagsWarrantyCacheOnError(input: {
  kind: TeamworkErrorKind;
  cache: Pick<TeamworkSnagsWarrantyCache, 'removeProject' | 'clearScope'>;
  scope: { serverUrl: string; orgId: string; userId: string } | null;
  projectId: string;
}): Promise<'project' | 'scope' | 'none'> {
  if (!input.scope) return 'none';
  try {
    if (input.kind === 'forbidden' || input.kind === 'not-found') {
      await input.cache.removeProject(input.scope, input.projectId);
      return 'project';
    }
    if (input.kind === 'auth' || input.kind === 'module-disabled') {
      await input.cache.clearScope(input.scope);
      return 'scope';
    }
  } catch {
    // Best-effort purge: never propagate SecureStore rejection to callers.
  }
  return 'none';
}

async function runWithStepUp<T>(input: {
  stepUp: StepUpGate;
  prompt: string;
  action: () => Promise<T>;
  isOffline?: boolean;
  onKernelError?: (err: unknown) => void;
}): Promise<SnagsWarrantyActionOutcome<T>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const stepped = await input.stepUp.run(input.prompt, input.action);
    if (!stepped.ok) {
      if (stepped.reason === 'biometric' || stepped.reason === 'server-mfa-cancelled') {
        return { ok: false, kind: 'step-up-cancelled', code: stepped.reason, message: null };
      }
      if (stepped.reason === 'server-mfa-account-mismatch') {
        return {
          ok: false,
          kind: 'step-up-account-mismatch',
          code: stepped.reason,
          message: null,
        };
      }
      if (stepped.reason === 'server-mfa-failed') {
        return { ok: false, kind: 'step-up-failed', code: stepped.reason, message: null };
      }
      return { ok: false, kind: 'mfa', code: 'STEP_UP_REQUIRED', message: null };
    }
    return { ok: true, value: stepped.value };
  } catch (error) {
    return normalizeSnagsWarrantyError(error, input.onKernelError);
  }
}

// ============================================================================
// Label & Tone Helpers
// ============================================================================

export function snagSeverityLabelKey(severity: CachedSnagSeverity): MessageKey {
  switch (severity) {
    case 'critical':
      return 'teamwork.snagsWarranty.snag.severity.critical';
    case 'major':
      return 'teamwork.snagsWarranty.snag.severity.major';
    case 'minor':
      return 'teamwork.snagsWarranty.snag.severity.minor';
  }
}

export function snagSeverityTone(
  severity: CachedSnagSeverity,
): 'danger' | 'warn' | 'info' {
  if (severity === 'critical') return 'danger';
  if (severity === 'major') return 'warn';
  return 'info';
}

export function snagStatusLabelKey(status: CachedSnagStatus): MessageKey {
  switch (status) {
    case 'open':
      return 'teamwork.snagsWarranty.snag.status.open';
    case 'in_progress':
      return 'teamwork.snagsWarranty.snag.status.in_progress';
    case 'fixed':
      return 'teamwork.snagsWarranty.snag.status.fixed';
    case 'verified':
      return 'teamwork.snagsWarranty.snag.status.verified';
    case 'wont_fix':
      return 'teamwork.snagsWarranty.snag.status.wont_fix';
  }
}

export function snagStatusTone(
  status: CachedSnagStatus,
): 'warn' | 'info' | 'success' {
  if (status === 'verified') return 'success';
  if (status === 'open') return 'warn';
  return 'info';
}

export function snagVerdictLabelKey(verdict: CachedSnagCoverageVerdict): MessageKey {
  switch (verdict) {
    case 'covered':
      return 'teamwork.snagsWarranty.snag.verdict.covered';
    case 'out_of_scope':
      return 'teamwork.snagsWarranty.snag.verdict.out_of_scope';
    case 'billable_change':
      return 'teamwork.snagsWarranty.snag.verdict.billable_change';
    case 'unassessed':
      return 'teamwork.snagsWarranty.snag.verdict.unassessed';
  }
}

export function snagVerdictTone(
  verdict: CachedSnagCoverageVerdict,
): 'success' | 'warn' | 'danger' | 'info' {
  if (verdict === 'covered') return 'success';
  if (verdict === 'billable_change') return 'warn';
  if (verdict === 'out_of_scope') return 'danger';
  return 'info';
}

export function warrantyDisplayStateLabelKey(state: WarrantyDisplayState): MessageKey {
  switch (state) {
    case 'active':
      return 'teamwork.snagsWarranty.warranty.state.active';
    case 'expiring_soon':
      return 'teamwork.snagsWarranty.warranty.state.expiring_soon';
    case 'expired':
      return 'teamwork.snagsWarranty.warranty.state.expired';
    case 'closed':
      return 'teamwork.snagsWarranty.warranty.state.closed';
    case 'voided':
      return 'teamwork.snagsWarranty.warranty.state.voided';
  }
}

export function warrantyDisplayStateTone(
  state: WarrantyDisplayState,
): 'success' | 'warn' | 'danger' | 'info' {
  if (state === 'active') return 'success';
  if (state === 'expiring_soon') return 'warn';
  if (state === 'expired') return 'danger';
  return 'info';
}

export function retentionStatusLabelKey(status: CachedWarrantyRetentionStatus): MessageKey {
  switch (status) {
    case 'none':
      return 'teamwork.snagsWarranty.warranty.retentionStatus.none';
    case 'held':
      return 'teamwork.snagsWarranty.warranty.retentionStatus.held';
    case 'release_proposed':
      return 'teamwork.snagsWarranty.warranty.retentionStatus.release_proposed';
    case 'released':
      return 'teamwork.snagsWarranty.warranty.retentionStatus.released';
    case 'forfeited':
      return 'teamwork.snagsWarranty.warranty.retentionStatus.forfeited';
  }
}

export function retentionStatusTone(
  status: CachedWarrantyRetentionStatus,
): 'info' | 'warn' | 'success' | 'danger' {
  if (status === 'released') return 'success';
  if (status === 'held') return 'warn';
  if (status === 'forfeited') return 'danger';
  return 'info';
}

export function advisorFlagLabelKey(code: WarrantyAdvisorFlagCode): MessageKey {
  switch (code) {
    case 'WITHIN_WARRANTY_WINDOW':
      return 'teamwork.snagsWarranty.advisor.flag.WITHIN_WARRANTY_WINDOW';
    case 'WARRANTY_EXPIRED':
      return 'teamwork.snagsWarranty.advisor.flag.WARRANTY_EXPIRED';
    case 'WARRANTY_VOIDED_OR_CLOSED':
      return 'teamwork.snagsWarranty.advisor.flag.WARRANTY_VOIDED_OR_CLOSED';
    case 'NO_ACTIVE_WARRANTY':
      return 'teamwork.snagsWarranty.advisor.flag.NO_ACTIVE_WARRANTY';
    case 'OUT_OF_SCOPE_SIGNAL':
      return 'teamwork.snagsWarranty.advisor.flag.OUT_OF_SCOPE_SIGNAL';
    case 'SLA_BREACHED':
      return 'teamwork.snagsWarranty.advisor.flag.SLA_BREACHED';
    case 'CRITICAL_DEFECT':
      return 'teamwork.snagsWarranty.advisor.flag.CRITICAL_DEFECT';
    case 'PORTAL_TAINTED_DEFECT':
      return 'teamwork.snagsWarranty.advisor.flag.PORTAL_TAINTED_DEFECT';
  }
}

export function mapAdvisorVerdictToSnagVerdict(
  result: Pick<WarrantyAdvisorApiResult, 'coverageVerdict' | 'outOfWarrantyQuoteLines'>,
): CachedSnagCoverageVerdict | null {
  if (result.coverageVerdict === 'in_warranty') return 'covered';
  if (result.coverageVerdict === 'out_of_warranty') {
    return result.outOfWarrantyQuoteLines.length > 0 ? 'billable_change' : 'out_of_scope';
  }
  return null;
}

/**
 * Client-safe scope summary for out-of-warranty Change Order drafts (portal-visible):
 * strictly omits internal hourly cost rates, unit prices, and internal rationale.
 */
export function buildClientSafeChangeOrderDescription(
  result: Pick<WarrantyAdvisorApiResult, 'snagCode' | 'outOfWarrantyQuoteLines'>,
  snagTitle: string | undefined,
): string {
  const header = snagTitle ? `${result.snagCode}: ${snagTitle}` : result.snagCode;
  const lineSummary = result.outOfWarrantyQuoteLines
    .map((line, idx) => `${idx + 1}. ${line.description} (${line.quantity} ${line.unit})`)
    .join('\n');
  return [header, lineSummary].filter(Boolean).join('\n\n').slice(0, 3800);
}

// ============================================================================
// Server Loader (strictly read-only; ZERO AI auto-spend on mount)
// ============================================================================

export async function loadProjectSnagsWarrantyFromServer(input: {
  client: SnagsWarrantyClient;
  projectId: string;
  projectName: string;
  projectStatus?: CachedProjectSnagsWarrantySnapshot['projectStatus'];
  projectCurrency?: CachedSnagWarrantyCurrency;
  canManageFallback?: boolean;
  canWriteFallback?: boolean;
  savedAt?: number;
  onKernelError?: (err: unknown) => void;
}): Promise<SnagsWarrantyLoadOutcome> {
  const savedAt = input.savedAt ?? Date.now();

  async function fetchAllSnags(): Promise<SnagListApiResult> {
    const first = await input.client.projects.snags.list({
      projectId: input.projectId,
      limit: SNAG_LIST_LIMIT,
      offset: 0,
    });
    const seenIds = new Set<string>();
    const allItems: SnagListApiResult['items'] = [];
    for (const item of first.items) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        allItems.push(item);
      }
    }
    let offset = first.items.length;
    let page = 1;
    while (offset < first.total && page < SNAG_MAX_LIVE_PAGES) {
      const next = await input.client.projects.snags.list({
        projectId: input.projectId,
        limit: SNAG_LIST_LIMIT,
        offset,
      });
      if (next.items.length === 0) break;
      for (const item of next.items) {
        if (!seenIds.has(item.id)) {
          seenIds.add(item.id);
          allItems.push(item);
        }
      }
      offset += next.items.length;
      page += 1;
    }
    return { ...first, items: allItems };
  }

  const [snagsRes, warrantiesRes, summaryRes, portalRes, projectRes] = await Promise.allSettled([
    fetchAllSnags(),
    input.client.projects.warranties.list({
      projectId: input.projectId,
      includeVoided: false,
    }),
    input.client.projects.warranties.summary({
      projectId: input.projectId,
    }),
    input.client.projects.portal
      ? input.client.projects.portal.linkList({ projectId: input.projectId })
      : Promise.resolve(null),
    input.client.projects.get
      ? input.client.projects.get({ id: input.projectId })
      : Promise.resolve(null),
  ]);

  const failures: Array<{
    ok: false;
    kind: TeamworkErrorKind;
    code: string | null;
    message: string | null;
  }> = [];
  if (snagsRes.status === 'rejected') {
    failures.push(normalizeSnagsWarrantyError(snagsRes.reason, input.onKernelError));
  }
  if (warrantiesRes.status === 'rejected') {
    failures.push(normalizeSnagsWarrantyError(warrantiesRes.reason, input.onKernelError));
  }
  if (summaryRes.status === 'rejected') {
    failures.push(normalizeSnagsWarrantyError(summaryRes.reason, input.onKernelError));
  }

  const authOrMfa = failures.find((f) => f.kind === 'auth' || f.kind === 'mfa');
  if (authOrMfa) return authOrMfa;
  if (failures.length === 3) {
    return failures[0] ?? { ok: false, kind: 'generic', code: null, message: null };
  }

  const snagsData = snagsRes.status === 'fulfilled' ? snagsRes.value : null;
  const warrantiesData = warrantiesRes.status === 'fulfilled' ? warrantiesRes.value : null;
  const summaryData = summaryRes.status === 'fulfilled' ? summaryRes.value : null;
  const portalData = portalRes.status === 'fulfilled' ? portalRes.value : null;
  const projectDetail = projectRes.status === 'fulfilled' ? projectRes.value : null;

  const liveWarrantyPortalLinkCount =
    portalData && Array.isArray(portalData.links)
      ? portalData.links.filter(
          (link) =>
            link.state === 'live' &&
            (link as { showWarrantyCard?: boolean }).showWarrantyCard === true,
        ).length
      : 0;

  const snags: CachedSnagItem[] = (snagsData?.items ?? []).map((item) => ({
    id: item.id,
    projectId: item.projectId,
    warrantyId: item.warrantyId,
    seqNo: item.seqNo,
    code: item.code,
    title: item.title,
    description: item.description,
    location: item.location,
    severity: item.severity,
    status: item.status,
    origin: item.origin,
    tainted: item.tainted,
    coverageVerdict: item.coverageVerdict,
    assigneeUserId: item.assigneeUserId,
    assigneeName: item.assigneeName,
    linkedTaskId: item.linkedTaskId,
    linkedWorkOrderId: item.linkedWorkOrderId,
    dueOn: item.dueOn,
    slaDueAt: item.slaDueAt,
    slaBreached: item.slaBreached,
    hasPhoto: item.hasPhoto,
    photoFilename: item.photoFilename,
    photoContentType: item.photoContentType,
    photoSizeBytes: item.photoSizeBytes,
    hasResolvedPhoto: item.hasResolvedPhoto,
    resolutionNote: item.resolutionNote,
    createdBy: item.createdBy,
    updatedAt: item.updatedAt,
  }));

  const warranties: CachedWarrantyItem[] = (warrantiesData?.items ?? []).map((w) => ({
    id: w.id,
    projectId: w.projectId,
    seqNo: w.seqNo,
    code: w.code,
    title: w.title,
    scopePreview: w.scopeMd ? plainWarrantyCoveragePreview(w.scopeMd, 260) : null,
    warrantyStartOn: w.warrantyStartOn,
    warrantyEndOn: w.warrantyEndOn,
    slaResponseHours: w.slaResponseHours,
    slaResolutionHours: w.slaResolutionHours,
    retentionAmount: w.retentionAmount,
    retentionCurrency: w.retentionCurrency,
    retentionReleaseDueOn: w.retentionReleaseDueOn,
    retentionStatus: w.retentionStatus,
    retentionReleasedAt: w.retentionReleasedAt,
    retentionFinanceProposalId: w.retentionFinanceProposalId,
    maintenanceCadence: w.maintenanceCadence,
    maintenanceNextDueOn: w.maintenanceNextDueOn,
    status: w.status,
    openSnagCount: w.openSnagCount,
    updatedAt: w.updatedAt,
  }));

  const resolvedBudgetCurrency: CachedSnagWarrantyCurrency | null =
    input.projectCurrency ?? projectDetail?.budgetCurrency ?? null;

  const snapshot: CachedProjectSnagsWarrantySnapshot = {
    projectId: input.projectId,
    projectName: projectDetail?.name ?? input.projectName,
    projectStatus: projectDetail?.status ?? input.projectStatus ?? 'active',
    projectCurrency: resolvedBudgetCurrency,
    savedAt,
    canManage:
      projectDetail?.canManage ??
      warrantiesData?.canManage ??
      summaryData?.canManage ??
      input.canManageFallback ??
      false,
    canWrite:
      projectDetail?.canWrite ??
      input.canWriteFallback ??
      Boolean(warrantiesData?.canManage ?? summaryData?.canManage),
    liveWarrantyPortalLinkCount,
    snags,
    snagsTotal: snagsData?.total ?? snags.length,
    snagsSummary: snagsData?.summary ?? {
      total: snags.length,
      open: snags.filter((s) => s.status === 'open').length,
      inProgress: snags.filter((s) => s.status === 'in_progress').length,
      fixed: snags.filter((s) => s.status === 'fixed').length,
      verified: snags.filter((s) => s.status === 'verified').length,
      wontFix: snags.filter((s) => s.status === 'wont_fix').length,
      openCritical: snags.filter(
        (s) => (s.status === 'open' || s.status === 'in_progress') && s.severity === 'critical',
      ).length,
      portalDefectCount: snags.filter((s) => s.origin === 'portal_defect').length,
      slaBreachedCount: snags.filter((s) => s.slaBreached).length,
    },
    snagsTruncated: Boolean(snagsData && snags.length < snagsData.total),
    warranties,
    warrantiesTruncated: false,
    warrantySummary: {
      totalCount: summaryData?.totalCount ?? warranties.length,
      activeCount: summaryData?.activeCount ?? 0,
      expiringSoonCount: summaryData?.expiringSoonCount ?? 0,
      expiredCount: summaryData?.expiredCount ?? 0,
      retentionHeldByCurrency: summaryData?.retentionHeldByCurrency ?? {},
      retentionProposedByCurrency: summaryData?.retentionProposedByCurrency ?? {},
      retentionReleasedByCurrency: summaryData?.retentionReleasedByCurrency ?? {},
      openSnagCount: summaryData?.openSnagCount ?? 0,
      openCriticalSnagCount: summaryData?.openCriticalSnagCount ?? 0,
      slaBreachedSnagCount: summaryData?.slaBreachedSnagCount ?? 0,
      nextRetentionDueOn: summaryData?.nextRetentionDueOn ?? null,
      nextMaintenanceDueOn: summaryData?.nextMaintenanceDueOn ?? null,
    },
  };

  const sectionErrors: SnagsWarrantySectionErrors = {
    snags: snagsRes.status === 'rejected',
    warranties: warrantiesRes.status === 'rejected',
    summary: summaryRes.status === 'rejected',
  };

  return {
    ok: true,
    value: snapshot,
    partial: sectionErrors.snags || sectionErrors.warranties || sectionErrors.summary,
    sectionErrors,
  };
}

export function mergePartialSnagsWarrantySnapshot(
  fresh: CachedProjectSnagsWarrantySnapshot,
  baseline: CachedProjectSnagsWarrantySnapshot | null,
  sectionErrors: SnagsWarrantySectionErrors,
): CachedProjectSnagsWarrantySnapshot {
  if (!baseline || baseline.projectId !== fresh.projectId) return fresh;
  return {
    ...fresh,
    ...(sectionErrors.snags
      ? {
          snags: baseline.snags,
          snagsTotal: baseline.snagsTotal,
          snagsSummary: baseline.snagsSummary,
          snagsTruncated: baseline.snagsTruncated,
        }
      : {}),
    ...(sectionErrors.warranties
      ? {
          warranties: baseline.warranties,
          warrantiesTruncated: baseline.warrantiesTruncated,
        }
      : {}),
    projectCurrency: fresh.projectCurrency ?? baseline.projectCurrency,
    ...(sectionErrors.summary
      ? {
          warrantySummary: baseline.warrantySummary,
        }
      : {}),
  };
}

// ============================================================================
// Snag Mutations (all block offline writes and enforce idempotencyKey)
// ============================================================================

export async function createSnagOnServer(input: {
  client: Pick<SnagsWarrantyClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  title: string;
  severity: CachedSnagSeverity;
  location?: string;
  description?: string;
  warrantyId?: string | null;
  dueOn?: string;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<SnagsWarrantyActionOutcome<SnagMutateApiResult>> {
  if (input.isOffline) return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  const titleCheck = validateRequiredText(input.title, MAX_SNAG_TITLE_LEN);
  if (!titleCheck.ok) return { ok: false, kind: 'validation', code: 'INVALID_TITLE', message: null };
  const locCheck = validateOptionalText(input.location ?? '', MAX_SNAG_LOCATION_LEN);
  if (!locCheck.ok) return { ok: false, kind: 'validation', code: 'INVALID_LOCATION', message: null };
  const descCheck = validateOptionalText(input.description ?? '', MAX_SNAG_DESC_LEN);
  if (!descCheck.ok) return { ok: false, kind: 'validation', code: 'INVALID_DESCRIPTION', message: null };

  let validDue: string | null = null;
  if (input.dueOn && input.dueOn.trim().length > 0) {
    const dueCheck = validateLocalDateYmd(input.dueOn);
    if (!dueCheck.ok) return { ok: false, kind: 'validation', code: 'INVALID_DATE', message: null };
    validDue = dueCheck.value;
  }

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.snags.create({
      projectId: input.projectId,
      title: titleCheck.value,
      severity: input.severity,
      location: locCheck.value ?? null,
      description: descCheck.value ?? null,
      warrantyId: input.warrantyId || null,
      coverageVerdict: 'unassessed',
      dueOn: validDue,
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeSnagsWarrantyError(error, input.onKernelError);
  }
}

export async function updateSnagOnServer(input: {
  client: Pick<SnagsWarrantyClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  snagId: string;
  coverageVerdict?: CachedSnagCoverageVerdict;
  warrantyId?: string | null;
  assigneeUserId?: string | null;
  resolutionNote?: string | null;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<SnagsWarrantyActionOutcome<SnagMutateApiResult>> {
  if (input.isOffline) return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  let normalizedResolutionNote: string | null | undefined = input.resolutionNote;
  if (input.resolutionNote !== undefined && input.resolutionNote !== null) {
    const noteCheck = validateOptionalText(input.resolutionNote, MAX_SNAG_RESOLUTION_NOTE_LEN);
    if (!noteCheck.ok) return { ok: false, kind: 'validation', code: 'INVALID_NOTE', message: null };
    normalizedResolutionNote = noteCheck.value ?? null;
  }
  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.snags.update({
      projectId: input.projectId,
      snagId: input.snagId,
      ...(input.coverageVerdict !== undefined ? { coverageVerdict: input.coverageVerdict } : {}),
      ...(input.warrantyId !== undefined ? { warrantyId: input.warrantyId } : {}),
      ...(input.assigneeUserId !== undefined ? { assigneeUserId: input.assigneeUserId } : {}),
      ...(normalizedResolutionNote !== undefined
        ? { resolutionNote: normalizedResolutionNote }
        : {}),
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeSnagsWarrantyError(error, input.onKernelError);
  }
}

export async function transitionSnagOnServer(input: {
  client: Pick<SnagsWarrantyClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  snagId: string;
  status: CachedSnagStatus;
  canManage: boolean;
  resolutionNote?: string | null;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<SnagsWarrantyActionOutcome<SnagMutateApiResult>> {
  if (input.isOffline) return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  if (!canTransitionSnagStatus(input.status, input.canManage)) {
    return { ok: false, kind: 'forbidden', code: 'MANAGER_ONLY', message: null };
  }
  let resolvedNote: string | null | undefined = input.resolutionNote;
  if (typeof input.resolutionNote === 'string') {
    const noteCheck = validateOptionalText(input.resolutionNote, MAX_SNAG_RESOLUTION_NOTE_LEN);
    if (!noteCheck.ok) return { ok: false, kind: 'validation', code: 'INVALID_NOTE', message: null };
    resolvedNote = noteCheck.value ?? null;
  }

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.snags.transition({
      projectId: input.projectId,
      snagId: input.snagId,
      status: input.status,
      ...(resolvedNote !== undefined ? { resolutionNote: resolvedNote } : {}),
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeSnagsWarrantyError(error, input.onKernelError);
  }
}

export async function linkSnagTaskOnServer(input: {
  client: Pick<SnagsWarrantyClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  snagId: string;
  taskId?: string;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<SnagsWarrantyActionOutcome<SnagLinkTaskApiResult>> {
  if (input.isOffline) return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.snags.linkTask({
      projectId: input.projectId,
      snagId: input.snagId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeSnagsWarrantyError(error, input.onKernelError);
  }
}

export async function dispatchSnagWorkOrderOnServer(input: {
  client: Pick<SnagsWarrantyClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  snagId: string;
  canManage: boolean;
  vendorPartyId?: string | null;
  vendorName: string;
  vendorKind: SnagWorkOrderVendorKind;
  agreedAmount: string;
  currency?: CachedSnagWarrantyCurrency | null;
  vatRate: SnagWorkOrderVatRate;
  dueOn?: string;
  scopeMd?: string;
  locale?: Locale;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<SnagsWarrantyActionOutcome<SnagDispatchWorkOrderApiResult>> {
  if (input.isOffline) return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  if (!input.canManage) return { ok: false, kind: 'forbidden', code: 'MANAGER_ONLY', message: null };

  const vendorCheck = validateRequiredText(input.vendorName, MAX_VENDOR_NAME_LEN);
  if (!vendorCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_VENDOR', message: null };
  }
  const amountCheck = validatePositiveMoneyInput(
    input.agreedAmount,
    input.currency ?? null,
    input.locale ?? 'vi',
  );
  if (!amountCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_AMOUNT', message: null };
  }
  let validDue: string | null = null;
  if (input.dueOn && input.dueOn.trim().length > 0) {
    const dueCheck = validateLocalDateYmd(input.dueOn);
    if (!dueCheck.ok) return { ok: false, kind: 'validation', code: 'INVALID_DATE', message: null };
    validDue = dueCheck.value;
  }
  const scopeCheck = validateOptionalText(input.scopeMd ?? '', MAX_WARRANTY_SCOPE_LEN);
  if (!scopeCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_SCOPE', message: null };
  }

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.snags.dispatchWorkOrder({
      projectId: input.projectId,
      snagId: input.snagId,
      ...(input.vendorPartyId ? { vendorPartyId: input.vendorPartyId } : {}),
      vendorName: vendorCheck.value,
      vendorKind: input.vendorKind,
      agreedAmount: amountCheck.value,
      ...(input.currency ? { currency: input.currency } : {}),
      vatRate: input.vatRate,
      dueOn: validDue,
      scopeMd: scopeCheck.value ?? null,
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeSnagsWarrantyError(error, input.onKernelError);
  }
}

// ============================================================================
// Warranty & Retention Mutations (R2 StepUpGate on retention release & status)
// ============================================================================

export async function createWarrantyOnServer(input: {
  client: Pick<SnagsWarrantyClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  canManage: boolean;
  title: string;
  scopeMd?: string;
  warrantyStartOn: string;
  warrantyEndOn: string;
  slaResponseHours: string;
  retentionAmount: string;
  retentionCurrency: CachedSnagWarrantyCurrency;
  retentionReleaseDueOn?: string;
  maintenanceCadence?: CachedWarrantyMaintenanceCadence;
  locale?: Locale;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<SnagsWarrantyActionOutcome<WarrantyMutateApiResult>> {
  if (input.isOffline) return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  if (!input.canManage) return { ok: false, kind: 'forbidden', code: 'MANAGER_ONLY', message: null };

  const titleCheck = validateRequiredText(input.title, MAX_WARRANTY_TITLE_LEN);
  if (!titleCheck.ok) return { ok: false, kind: 'validation', code: 'INVALID_TITLE', message: null };
  const startCheck = validateLocalDateYmd(input.warrantyStartOn);
  const endCheck = validateLocalDateYmd(input.warrantyEndOn);
  if (!startCheck.ok || !endCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_DATE', message: null };
  }
  if (endCheck.value < startCheck.value) {
    return { ok: false, kind: 'validation', code: 'INVALID_DATE_RANGE', message: null };
  }
  const slaCheck = validatePositiveIntInRange(
    input.slaResponseHours,
    SLA_RESPONSE_HOURS_MIN,
    SLA_RESPONSE_HOURS_MAX,
  );
  if (!slaCheck.ok) return { ok: false, kind: 'validation', code: 'INVALID_SLA', message: null };

  const retCheck = validateRetentionAmountInput(
    input.retentionAmount,
    input.retentionCurrency,
    input.locale ?? 'vi',
  );
  if (!retCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_RETENTION_AMOUNT', message: null };
  }
  let validDue: string | null = null;
  if (input.retentionReleaseDueOn && input.retentionReleaseDueOn.trim().length > 0) {
    const dueCheck = validateLocalDateYmd(input.retentionReleaseDueOn);
    if (!dueCheck.ok) return { ok: false, kind: 'validation', code: 'INVALID_DATE', message: null };
    validDue = dueCheck.value;
  }
  const scopeCheck = validateOptionalText(input.scopeMd ?? '', MAX_WARRANTY_SCOPE_LEN);
  if (!scopeCheck.ok) return { ok: false, kind: 'validation', code: 'INVALID_SCOPE', message: null };

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.warranties.create({
      projectId: input.projectId,
      title: titleCheck.value,
      scopeMd: scopeCheck.value ?? null,
      warrantyStartOn: startCheck.value,
      warrantyEndOn: endCheck.value,
      slaResponseHours: slaCheck.value,
      retentionAmount: retCheck.value,
      retentionCurrency: input.retentionCurrency,
      retentionReleaseDueOn: validDue,
      maintenanceCadence: input.maintenanceCadence ?? 'none',
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeSnagsWarrantyError(error, input.onKernelError);
  }
}

/**
 * R2 StepUpGate-protected retention holdback release proposal to Finance.
 */
export async function requestWarrantyRetentionReleaseOnServer(input: {
  client: Pick<SnagsWarrantyClient, 'projects'>;
  stepUp: StepUpGate;
  crypto: RandomBytesPort;
  projectId: string;
  warrantyId: string;
  canManage: boolean;
  currency: CachedSnagWarrantyCurrency;
  exchangeRate?: string;
  voucherDate?: string;
  description?: string;
  debitAccount?: string;
  creditAccount?: string;
  locale?: Locale;
  stepUpPrompt: string;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<SnagsWarrantyActionOutcome<WarrantyRetentionReleaseApiResult>> {
  if (input.isOffline) return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  if (!input.canManage) return { ok: false, kind: 'forbidden', code: 'MANAGER_ONLY', message: null };

  let validFxRate: string | undefined;
  if (input.currency !== 'VND') {
    const fxCheck = validateFxRateInput(input.exchangeRate ?? '', input.locale ?? 'vi');
    if (!fxCheck.ok) {
      return { ok: false, kind: 'validation', code: 'INVALID_FX_RATE', message: null };
    }
    validFxRate = fxCheck.value;
  } else if (input.exchangeRate && input.exchangeRate.trim().length > 0) {
    const fxCheck = validateFxRateInput(input.exchangeRate, input.locale ?? 'vi');
    if (!fxCheck.ok) {
      return { ok: false, kind: 'validation', code: 'INVALID_FX_RATE', message: null };
    }
    validFxRate = fxCheck.value;
  }

  let validDate: string | undefined;
  if (input.voucherDate && input.voucherDate.trim().length > 0) {
    const dateCheck = validateLocalDateYmd(input.voucherDate);
    if (!dateCheck.ok) return { ok: false, kind: 'validation', code: 'INVALID_DATE', message: null };
    validDate = dateCheck.value;
  }

  let validDebit: string | undefined;
  if (input.debitAccount && input.debitAccount.trim().length > 0) {
    const acct = validateAccountCodeInput(input.debitAccount);
    if (!acct.ok) return { ok: false, kind: 'validation', code: 'INVALID_ACCOUNT', message: null };
    validDebit = acct.value;
  }

  let validCredit: string | undefined;
  if (input.creditAccount && input.creditAccount.trim().length > 0) {
    const acct = validateAccountCodeInput(input.creditAccount);
    if (!acct.ok) return { ok: false, kind: 'validation', code: 'INVALID_ACCOUNT', message: null };
    validCredit = acct.value;
  }

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  return runWithStepUp({
    stepUp: input.stepUp,
    prompt: input.stepUpPrompt,
    isOffline: input.isOffline,
    onKernelError: input.onKernelError,
    action: () =>
      input.client.projects.warranties.requestRetentionRelease({
        projectId: input.projectId,
        warrantyId: input.warrantyId,
        ...(validFxRate ? { exchangeRate: validFxRate } : {}),
        ...(validDate ? { voucherDate: validDate } : {}),
        ...(input.description?.trim() ? { description: input.description.trim().slice(0, 300) } : {}),
        ...(validDebit ? { debitAccount: validDebit } : {}),
        ...(validCredit ? { creditAccount: validCredit } : {}),
        idempotencyKey,
      }),
  });
}

/**
 * R2 StepUpGate-protected retention holdback status update (`held` | `released` | `forfeited`).
 */
export async function markWarrantyRetentionStatusOnServer(input: {
  client: Pick<SnagsWarrantyClient, 'projects'>;
  stepUp: StepUpGate;
  crypto: RandomBytesPort;
  projectId: string;
  warrantyId: string;
  canManage: boolean;
  retentionStatus: WarrantyRetentionMarkTarget;
  note?: string;
  stepUpPrompt: string;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<SnagsWarrantyActionOutcome<WarrantyMutateApiResult>> {
  if (input.isOffline) return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  if (!input.canManage) return { ok: false, kind: 'forbidden', code: 'MANAGER_ONLY', message: null };
  const noteCheck = validateOptionalText(input.note ?? '', MAX_WARRANTY_NOTE_LEN);
  if (!noteCheck.ok) return { ok: false, kind: 'validation', code: 'INVALID_NOTE', message: null };

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  return runWithStepUp({
    stepUp: input.stepUp,
    prompt: input.stepUpPrompt,
    isOffline: input.isOffline,
    onKernelError: input.onKernelError,
    action: () =>
      input.client.projects.warranties.markRetentionStatus({
        projectId: input.projectId,
        warrantyId: input.warrantyId,
        retentionStatus: input.retentionStatus,
        ...(noteCheck.value !== undefined ? { note: noteCheck.value } : {}),
        idempotencyKey,
      }),
  });
}

export async function spawnWarrantyMaintenanceTaskOnServer(input: {
  client: Pick<SnagsWarrantyClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  warrantyId: string;
  canManage: boolean;
  dueOn?: string;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<SnagsWarrantyActionOutcome<WarrantySpawnMaintenanceApiResult>> {
  if (input.isOffline) return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  if (!input.canManage) return { ok: false, kind: 'forbidden', code: 'MANAGER_ONLY', message: null };
  let validDue: string | undefined;
  if (input.dueOn && input.dueOn.trim().length > 0) {
    const dueCheck = validateLocalDateYmd(input.dueOn);
    if (!dueCheck.ok) return { ok: false, kind: 'validation', code: 'INVALID_DATE', message: null };
    validDue = dueCheck.value;
  }
  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.warranties.spawnMaintenanceTask({
      projectId: input.projectId,
      warrantyId: input.warrantyId,
      runPlaybook: true,
      ...(validDue ? { dueOn: validDue } : {}),
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeSnagsWarrantyError(error, input.onKernelError);
  }
}

// ============================================================================
// Click-Only Metered @Vy (gm) Warranty Advisor & Confirmed Out-of-Warranty CO
// ============================================================================

/**
 * Click-only metered @Vy (gm) warranty advisor.
 * MUST ONLY be called from an explicit manager button press (NEVER in useEffect / mount).
 * Works 100% when AI is off, paused, or over budget (server returns mode: 'deterministic').
 */
export async function adviseWarrantyOnServer(input: {
  client: Pick<SnagsWarrantyClient, 'projects'>;
  projectId: string;
  snagId: string;
  canManage: boolean;
  locale: Locale;
  isOffline?: boolean;
  onKernelError?: (err: unknown) => void;
}): Promise<SnagsWarrantyActionOutcome<WarrantyAdvisorApiResult>> {
  if (input.isOffline) return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  if (!input.canManage) return { ok: false, kind: 'forbidden', code: 'MANAGER_ONLY', message: null };
  try {
    const value = await input.client.projects.warranties.advise({
      projectId: input.projectId,
      snagId: input.snagId,
      locale: input.locale,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeSnagsWarrantyError(error, input.onKernelError);
  }
}

export async function createOutOfWarrantyChangeOrderOnServer(input: {
  client: Pick<SnagsWarrantyClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  canManage: boolean;
  title: string;
  advisorResult: Pick<WarrantyAdvisorApiResult, 'snagCode' | 'outOfWarrantyQuoteLines' | 'currency'>;
  snagTitle?: string;
  billableAmount: string;
  locale?: Locale;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<SnagsWarrantyActionOutcome<ChangeOrderCreateApiResult>> {
  if (input.isOffline) return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  if (!input.canManage) return { ok: false, kind: 'forbidden', code: 'MANAGER_ONLY', message: null };
  if (!input.client.projects.changeOrders) {
    return { ok: false, kind: 'generic', code: 'CHANGE_ORDERS_UNAVAILABLE', message: null };
  }

  const titleCheck = validateRequiredText(input.title, 180);
  if (!titleCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_TITLE', message: null };
  }
  const amountCheck = validatePositiveMoneyInput(
    input.billableAmount,
    input.advisorResult.currency,
    input.locale ?? 'vi',
  );
  if (!amountCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_AMOUNT', message: null };
  }
  const scaled = parseDecimalToScaledBigInt(amountCheck.value, 2);
  if (scaled === null || scaled <= 0n) {
    return { ok: false, kind: 'validation', code: 'INVALID_AMOUNT', message: null };
  }
  const intPart = scaled / 100n;
  const fracPart = scaled % 100n;
  const normalizedTwoDecimals = `${intPart.toString()}.${fracPart.toString().padStart(2, '0')}`;

  const description = buildClientSafeChangeOrderDescription(input.advisorResult, input.snagTitle);
  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.changeOrders.create({
      projectId: input.projectId,
      title: titleCheck.value,
      description,
      amountDelta: normalizedTwoDecimals,
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeSnagsWarrantyError(error, input.onKernelError);
  }
}
