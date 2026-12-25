// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for Vietnam tax code (MST) validation/auto-formatting,
// Vietnamese/English signer role presets, and top frequent/recent signer ranking (#12611).
// Builds on @ludy/l10n-vn parseTaxCode (10-digit enterprise, 13-digit branch, 12-digit individual CCCD).
// 100% AI-off, zero runtime side effects.
import { parseTaxCode, type TaxCodeKind } from '@ludy/l10n-vn';

export const VIETNAM_MST_BASE_DIGITS = 10;
export const VIETNAM_MST_INDIVIDUAL_DIGITS = 12;
export const VIETNAM_MST_BRANCH_DIGITS = 3;
export const VIETNAM_MST_MAX_DIGITS = 13;
export const MAX_FREQUENT_SIGNERS = 5;
export const SIGNER_ROLE_LABEL_MAX_CHARS = 100;

export type VietnamMstKind = Exclude<TaxCodeKind, 'individual'>;

export type VietnamMstErrorCode =
  | 'empty'
  | 'invalid_characters'
  | 'invalid_length'
  | 'invalid_branch_suffix'
  | 'individual_not_allowed';

export type VietnamMstValidationResult =
  | {
      readonly valid: true;
      readonly normalized: string;
      readonly digits: string;
      readonly kind: VietnamMstKind;
      readonly checksumValid: boolean | null;
      readonly errorCode: null;
    }
  | {
      readonly valid: false;
      readonly normalized: string;
      readonly digits: string;
      readonly kind: null;
      readonly checksumValid: null;
      readonly errorCode: VietnamMstErrorCode;
    };

export interface SignerRolePreset {
  readonly id: 'director' | 'chief_accountant' | 'hr' | 'customer_rep';
  readonly vi: string;
  readonly en: string;
}

export const SIGNER_ROLE_PRESETS: readonly SignerRolePreset[] = [
  { id: 'director', vi: 'Giám đốc', en: 'Director' },
  { id: 'chief_accountant', vi: 'Kế toán trưởng', en: 'Chief Accountant' },
  { id: 'hr', vi: 'Nhân sự', en: 'HR' },
  { id: 'customer_rep', vi: 'Đại diện khách hàng', en: 'Customer Representative' },
] as const;

export function getSignerRolePresetLabel(preset: SignerRolePreset, locale: 'vi' | 'en'): string {
  return locale === 'en' ? preset.en : preset.vi;
}

const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}]/gu;
const UNICODE_DASH_RE = /[\u2013\u2014]/g;
const ALLOWED_MST_CHARS_RE = /^[\d\s.-]+$/;

function sanitizeMstRaw(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(CONTROL_CHARS_RE, '')
    .replace(UNICODE_DASH_RE, '-')
    .trim();
}

/**
 * Formats a Vietnam tax code (MST) cleanly without silently truncating overlong input:
 * - up to 10 digits -> `0123456787`
 * - 12 digits (individual CCCD, Circular 86/2024) -> `012345678901`
 * - 13 digits (branch) -> `0123456787-001`
 * - overlong inputs preserve all digits so validation rejects them as `invalid_length`.
 */
export function formatVietnamMst(raw: string | null | undefined): string {
  const cleaned = sanitizeMstRaw(raw);
  if (!cleaned) return '';
  const digits = cleaned.replace(/\D/g, '');
  if (digits.length <= VIETNAM_MST_BASE_DIGITS || digits.length === VIETNAM_MST_INDIVIDUAL_DIGITS) {
    return digits;
  }
  return `${digits.slice(0, VIETNAM_MST_BASE_DIGITS)}-${digits.slice(VIETNAM_MST_BASE_DIGITS)}`;
}

/**
 * Validates and normalizes an enterprise or branch Vietnam tax code (MST) using `@ludy/l10n-vn`:
 * - 10-digit enterprise (`0123456787`) with mod-11 check digit (`checksumValid`)
 * - 13-digit branch (`0123456787-001`) with mod-11 check digit and non-`000` branch suffix
 * - 12-digit individual CCCD (`individual`) is rejected here to avoid writing personal national IDs into public `role_label`.
 * Per `@ludy/l10n-vn`, a failed check digit is reported as a non-blocking warning (`valid: true, checksumValid: false`).
 */
export function validateVietnamMst(raw: string | null | undefined): VietnamMstValidationResult {
  const cleaned = sanitizeMstRaw(raw);
  if (!cleaned) {
    return {
      valid: false,
      normalized: '',
      digits: '',
      kind: null,
      checksumValid: null,
      errorCode: 'empty',
    };
  }

  if (!ALLOWED_MST_CHARS_RE.test(cleaned)) {
    const digits = cleaned.replace(/\D/g, '');
    return {
      valid: false,
      normalized: formatVietnamMst(digits),
      digits,
      kind: null,
      checksumValid: null,
      errorCode: 'invalid_characters',
    };
  }

  const digits = cleaned.replace(/\D/g, '');
  const formatted = formatVietnamMst(digits);

  if (digits.length === VIETNAM_MST_MAX_DIGITS && digits.slice(VIETNAM_MST_BASE_DIGITS) === '000') {
    return {
      valid: false,
      normalized: formatted,
      digits,
      kind: null,
      checksumValid: null,
      errorCode: 'invalid_branch_suffix',
    };
  }

  const parsed = parseTaxCode(formatted);
  if (!parsed) {
    return {
      valid: false,
      normalized: formatted,
      digits,
      kind: null,
      checksumValid: null,
      errorCode: 'invalid_length',
    };
  }

  if (parsed.kind === 'individual') {
    return {
      valid: false,
      normalized: parsed.normalized,
      digits,
      kind: null,
      checksumValid: null,
      errorCode: 'individual_not_allowed',
    };
  }

  return {
    valid: true,
    normalized: parsed.normalized,
    digits,
    kind: parsed.kind,
    checksumValid: parsed.checksumValid,
    errorCode: null,
  };
}

function containsExactMstToken(text: string, normalizedMst: string): boolean {
  const escaped = normalizedMst.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![\\d-])${escaped}(?![\\d-])`);
  return pattern.test(text);
}

/**
 * Appends a validated MST cleanly to a signer role label without duplicating it
 * and while staying within the 100-character API limit.
 */
export function appendMstToRoleLabel(
  roleLabel: string | null | undefined,
  mstRaw: string | null | undefined,
): string {
  const baseLabel = (roleLabel ?? '').trim();
  const validation = validateVietnamMst(mstRaw);
  if (!validation.valid) {
    return baseLabel.slice(0, SIGNER_ROLE_LABEL_MAX_CHARS);
  }
  const mstTag = `MST ${validation.normalized}`;
  if (!baseLabel) {
    return mstTag;
  }
  if (containsExactMstToken(baseLabel, validation.normalized)) {
    return baseLabel.slice(0, SIGNER_ROLE_LABEL_MAX_CHARS);
  }
  const suffix = ` (${mstTag})`;
  const maxBaseLength = SIGNER_ROLE_LABEL_MAX_CHARS - suffix.length;
  if (maxBaseLength <= 0) {
    return mstTag.slice(0, SIGNER_ROLE_LABEL_MAX_CHARS);
  }
  const trimmedBase =
    baseLabel.length > maxBaseLength ? baseLabel.slice(0, maxBaseLength).trimEnd() : baseLabel;
  return `${trimmedBase}${suffix}`;
}

const TRAILING_MST_PAREN_RE = /\s*\(MST\s+\d{10}(?:-\d{3})?\)\s*$/i;
const BARE_MST_LABEL_RE = /^MST\s+\d{10}(?:-\d{3})?$/i;

/**
 * Strips an appended `(MST ...)` suffix or bare `MST ...` tag from a signer role label
 * so contact-preset title prefills receive only the job title.
 */
export function stripMstFromRoleLabel(roleLabel: string | null | undefined): string {
  const trimmed = (roleLabel ?? '').trim();
  if (!trimmed) return '';
  if (BARE_MST_LABEL_RE.test(trimmed)) return '';
  return trimmed.replace(TRAILING_MST_PAREN_RE, '').trim();
}

export type FrequentSignerSource = 'past' | 'crm' | 'team';

export interface FrequentSignerCandidate {
  readonly key: string;
  readonly name: string;
  readonly email?: string | null | undefined;
  readonly phone?: string | null | undefined;
  readonly source?: FrequentSignerSource | undefined;
  readonly useCount?: number | null | undefined;
  readonly lastUsedAt?: string | null | undefined;
}

const SOURCE_PRIORITY: Record<FrequentSignerSource, number> = {
  past: 2,
  team: 1,
  crm: 0,
};

function parseTimestampMs(raw: string | null | undefined): number {
  if (!raw || typeof raw !== 'string') return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeCandidateIdentity(candidate: FrequentSignerCandidate): string {
  const email = candidate.email?.trim().toLowerCase() ?? '';
  if (email) return `email:${email}`;
  const phone = candidate.phone?.trim() ?? '';
  const name = candidate.name.trim().toLowerCase();
  return `name:${phone}|${name}`;
}

/**
 * Ranks and returns up to `limit` (capped at 5) recent/frequent signers.
 * Excludes contacts that have never signed (useCount === 0 and no valid lastUsedAt).
 * Deduplicates by identity without inflating counts across variant rows.
 * Ordering is 100% deterministic:
 * 1. Higher useCount (past signers default to 1, others to 0 when omitted)
 * 2. More recent valid `lastUsedAt` timestamp
 * 3. Source priority: past > team > crm
 * 4. Alphabetical by normalized name
 */
export function rankFrequentSigners<T extends FrequentSignerCandidate>(
  candidates: readonly T[],
  limit: number = MAX_FREQUENT_SIGNERS,
): T[] {
  const normalizedLimit = Number.isFinite(limit) ? Math.floor(limit) : MAX_FREQUENT_SIGNERS;
  const cappedLimit = Math.max(0, Math.min(normalizedLimit, MAX_FREQUENT_SIGNERS));
  if (cappedLimit === 0 || candidates.length === 0) return [];

  const merged = new Map<
    string,
    {
      item: T;
      useCount: number;
      lastUsedMs: number;
      sourceRank: number;
      sortName: string;
    }
  >();

  for (const candidate of candidates) {
    const trimmedName = candidate.name.trim();
    if (!trimmedName) continue;

    const identity = normalizeCandidateIdentity(candidate);
    const sourceRank = candidate.source ? SOURCE_PRIORITY[candidate.source] : 0;
    const explicitCount =
      typeof candidate.useCount === 'number' && Number.isFinite(candidate.useCount) && candidate.useCount > 0
        ? Math.floor(candidate.useCount)
        : null;
    const baseCount = explicitCount ?? (candidate.source === 'past' ? 1 : 0);
    const lastUsedMs = parseTimestampMs(candidate.lastUsedAt);

    if (baseCount === 0 && lastUsedMs === 0) {
      continue;
    }

    const existing = merged.get(identity);
    if (!existing) {
      merged.set(identity, {
        item: candidate,
        useCount: baseCount,
        lastUsedMs,
        sourceRank,
        sortName: trimmedName.toLowerCase(),
      });
      continue;
    }

    const nextCount = Math.max(existing.useCount, baseCount);
    const nextLastUsedMs = Math.max(existing.lastUsedMs, lastUsedMs);
    const nextSourceRank = Math.max(existing.sourceRank, sourceRank);
    const preferredItem =
      baseCount > existing.useCount ||
      (baseCount === existing.useCount && lastUsedMs > existing.lastUsedMs) ||
      (baseCount === existing.useCount && lastUsedMs === existing.lastUsedMs && sourceRank > existing.sourceRank)
        ? candidate
        : existing.item;

    merged.set(identity, {
      item: preferredItem,
      useCount: nextCount,
      lastUsedMs: nextLastUsedMs,
      sourceRank: nextSourceRank,
      sortName: preferredItem.name.trim().toLowerCase(),
    });
  }

  return Array.from(merged.values())
    .sort((a, b) => {
      if (b.useCount !== a.useCount) return b.useCount - a.useCount;
      if (b.lastUsedMs !== a.lastUsedMs) return b.lastUsedMs - a.lastUsedMs;
      if (b.sourceRank !== a.sourceRank) return b.sourceRank - a.sourceRank;
      return a.sortName.localeCompare(b.sortName);
    })
    .slice(0, cappedLimit)
    .map((entry) => entry.item);
}
