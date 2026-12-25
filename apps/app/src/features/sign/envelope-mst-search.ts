// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic client-side search helper for the eSign Envelopes list (#12810):
// Vietnamese diacritic-insensitive text normalization (including đ/Đ) and Vietnam 10/13-digit
// tax code (MST) normalization ignoring spaces, dots, and dashes. 100% AI-off, zero side effects.

export const VIETNAM_MST_ENTERPRISE_DIGITS = 10;
export const VIETNAM_MST_BRANCH_DIGITS = 13;

const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}]/gu;
const COMBINING_MARKS_RE = /[\u0300-\u036f]/g;
const UNICODE_DASH_RE = /[\u2013\u2014]/g;
const MST_PREFIX_RE = /^(?:mst|ma\s+so\s+thue)\s*[:#-]?\s*/i;
const MST_ONLY_CHARS_RE = /^[\d\s.-]+$/;
const MST_CANDIDATE_RE = /(?<!\d)\d(?:[\s.\-\u2013\u2014]{0,3}\d){9,12}(?!\d)/g;

export interface SearchableEnvelopeRecipient {
  readonly displayName?: string | null | undefined;
  readonly name?: string | null | undefined;
  readonly email?: string | null | undefined;
  readonly roleLabel?: string | null | undefined;
  readonly taxCode?: string | null | undefined;
  readonly mst?: string | null | undefined;
}

export interface SearchableEnvelopeMetadata {
  readonly contractCode?: string | null | undefined;
  readonly counterpartyName?: string | null | undefined;
  readonly counterpartyEmail?: string | null | undefined;
  readonly counterpartyTaxCode?: string | null | undefined;
  readonly counterpartyMst?: string | null | undefined;
}

export interface SearchableSignEnvelope extends SearchableEnvelopeMetadata {
  readonly id: string;
  readonly title?: string | null | undefined;
  readonly certificateCode?: string | null | undefined;
  readonly folderName?: string | null | undefined;
  readonly taxCode?: string | null | undefined;
  readonly mst?: string | null | undefined;
  readonly recipients?: readonly SearchableEnvelopeRecipient[] | undefined;
}

export interface NormalizedMstQuery {
  readonly digits: string;
  readonly formatted: string | null;
  readonly isMst: boolean;
  readonly kind: 'enterprise' | 'branch' | null;
}

export interface ClassifiedEnvelopeSearchQuery {
  readonly raw: string;
  readonly trimmed: string;
  readonly normalizedText: string;
  readonly isEmpty: boolean;
  readonly isMstQuery: boolean;
  readonly mstDigits: string | null;
  readonly normalizedMst: string | null;
  readonly mstKind: 'enterprise' | 'branch' | null;
  readonly tokens: readonly string[];
}

function stripControlChars(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(CONTROL_CHARS_RE, '').replace(UNICODE_DASH_RE, '-');
}

/**
 * Normalizes Vietnamese and Latin text for diacritic-insensitive search:
 * strips invisible control characters, decomposes Unicode accents, maps `đ`/`Đ` to `d`,
 * lowercases, collapses whitespace, and trims.
 */
export function normalizeVietnameseSearchText(raw: string | null | undefined): string {
  const cleaned = stripControlChars(raw);
  if (!cleaned) return '';
  return cleaned
    .normalize('NFD')
    .replace(COMBINING_MARKS_RE, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Formats a 10-digit enterprise MST as `0312345678` or a 13-digit branch MST as `0312345678-001`.
 * Returns `null` for any other digit length.
 */
export function formatNormalizedMstDigits(digits: string): string | null {
  if (digits.length === VIETNAM_MST_ENTERPRISE_DIGITS) {
    return digits;
  }
  if (digits.length === VIETNAM_MST_BRANCH_DIGITS) {
    return `${digits.slice(0, VIETNAM_MST_ENTERPRISE_DIGITS)}-${digits.slice(VIETNAM_MST_ENTERPRISE_DIGITS)}`;
  }
  return null;
}

/**
 * Normalizes a potential Vietnam Tax Code (MST) input ignoring spaces, dots, and dashes,
 * plus optional leading `MST` / `Ma so thue` prefixes.
 */
export function normalizeMstSearchInput(raw: string | null | undefined): NormalizedMstQuery {
  const normalized = normalizeVietnameseSearchText(raw);
  if (!normalized) {
    return { digits: '', formatted: null, isMst: false, kind: null };
  }
  const withoutPrefix = normalized.replace(MST_PREFIX_RE, '').trim();
  if (!withoutPrefix || !MST_ONLY_CHARS_RE.test(withoutPrefix)) {
    return { digits: '', formatted: null, isMst: false, kind: null };
  }
  const digits = withoutPrefix.replace(/\D/g, '');
  if (!digits) {
    return { digits: '', formatted: null, isMst: false, kind: null };
  }
  if (digits.length === VIETNAM_MST_ENTERPRISE_DIGITS) {
    return {
      digits,
      formatted: digits,
      isMst: true,
      kind: 'enterprise',
    };
  }
  if (digits.length === VIETNAM_MST_BRANCH_DIGITS) {
    return {
      digits,
      formatted: formatNormalizedMstDigits(digits),
      isMst: true,
      kind: 'branch',
    };
  }
  return {
    digits,
    formatted: null,
    isMst: false,
    kind: null,
  };
}

/**
 * Extracts normalized 10-digit or 13-digit MST digit strings from arbitrary text,
 * tolerating spaces, dots, and dashes between digits (for example `0312.345.678-001`).
 */
export function extractMstDigitsFromText(raw: string | null | undefined): string[] {
  const cleaned = stripControlChars(raw);
  if (!cleaned) return [];
  const matches = cleaned.match(MST_CANDIDATE_RE);
  if (!matches) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const candidate of matches) {
    const digits = candidate.replace(/\D/g, '');
    if (
      (digits.length === VIETNAM_MST_ENTERPRISE_DIGITS ||
        digits.length === VIETNAM_MST_BRANCH_DIGITS) &&
      !seen.has(digits)
    ) {
      seen.add(digits);
      result.push(digits);
    }
  }
  return result;
}

/**
 * Classifies a raw user search query into normalized text tokens and optional MST metadata.
 */
export function classifyEnvelopeSearchQuery(raw: string | null | undefined): ClassifiedEnvelopeSearchQuery {
  const safeRaw = typeof raw === 'string' ? raw : '';
  const trimmed = stripControlChars(safeRaw).trim();
  const normalizedText = normalizeVietnameseSearchText(trimmed);
  if (!normalizedText) {
    return {
      raw: safeRaw,
      trimmed: '',
      normalizedText: '',
      isEmpty: true,
      isMstQuery: false,
      mstDigits: null,
      normalizedMst: null,
      mstKind: null,
      tokens: [],
    };
  }

  const mstInfo = normalizeMstSearchInput(trimmed);
  const tokens = normalizedText.split(' ').filter(Boolean);

  return {
    raw: safeRaw,
    trimmed,
    normalizedText,
    isEmpty: false,
    isMstQuery: mstInfo.isMst,
    mstDigits: mstInfo.digits.length >= 4 ? mstInfo.digits : null,
    normalizedMst: mstInfo.formatted,
    mstKind: mstInfo.kind,
    tokens,
  };
}

function collectEnvelopeSearchStrings(
  item: SearchableSignEnvelope,
  extra?: SearchableEnvelopeMetadata | null | undefined,
): string[] {
  const values: string[] = [];
  const push = (val: string | null | undefined) => {
    if (typeof val === 'string' && val.trim().length > 0) {
      values.push(val);
    }
  };

  push(item.title);
  push(item.contractCode);
  push(item.certificateCode);
  push(item.folderName);
  push(item.counterpartyName);
  push(item.counterpartyEmail);
  push(item.counterpartyTaxCode);
  push(item.counterpartyMst);
  push(item.taxCode);
  push(item.mst);

  if (extra) {
    push(extra.contractCode);
    push(extra.counterpartyName);
    push(extra.counterpartyEmail);
    push(extra.counterpartyTaxCode);
    push(extra.counterpartyMst);
  }

  for (const recipient of item.recipients ?? []) {
    push(recipient.displayName);
    push(recipient.name);
    push(recipient.email);
    push(recipient.roleLabel);
    push(recipient.taxCode);
    push(recipient.mst);
  }

  return values;
}

function matchesMstDigits(candidateDigitsList: readonly string[], queryDigits: string): boolean {
  for (const candidate of candidateDigitsList) {
    if (queryDigits.length === VIETNAM_MST_BRANCH_DIGITS) {
      if (candidate === queryDigits) return true;
    } else if (queryDigits.length === VIETNAM_MST_ENTERPRISE_DIGITS) {
      if (candidate === queryDigits || candidate.startsWith(queryDigits)) return true;
    } else if (candidate.includes(queryDigits)) {
      return true;
    }
  }
  return false;
}

function matchesClassifiedQuery(
  item: SearchableSignEnvelope,
  classified: ClassifiedEnvelopeSearchQuery,
  extra?: SearchableEnvelopeMetadata | null | undefined,
): boolean {
  if (classified.isEmpty) return true;

  const rawStrings = collectEnvelopeSearchStrings(item, extra);
  if (rawStrings.length === 0) return false;

  const normalizedHaystack = rawStrings.map((value) => normalizeVietnameseSearchText(value)).join(' ');
  const mstCandidates: string[] = [];
  for (const value of rawStrings) {
    for (const digits of extractMstDigitsFromText(value)) {
      mstCandidates.push(digits);
    }
  }

  // Whole-query MST or separator-formatted digit search (e.g. "0312 345 678", "0312.345.678-001", "MST 0312345678")
  if (classified.mstDigits !== null) {
    if (matchesMstDigits(mstCandidates, classified.mstDigits)) {
      return true;
    }
    if (normalizedHaystack.includes(classified.mstDigits)) {
      return true;
    }
    if (classified.isMstQuery) {
      return false;
    }
  }

  // Full normalized phrase or multi-token AND match (including mixed text + formatted MST tokens)
  for (const token of classified.tokens) {
    if (normalizedHaystack.includes(token)) {
      continue;
    }
    const tokenMst = normalizeMstSearchInput(token);
    if (
      tokenMst.digits.length >= 4 &&
      (matchesMstDigits(mstCandidates, tokenMst.digits) || normalizedHaystack.includes(tokenMst.digits))
    ) {
      continue;
    }
    return false;
  }

  return true;
}

/**
 * Tests whether a single envelope matches a Vietnamese text / contract code / counterparty / MST query.
 */
export function matchesEnvelopeMstSearch(
  item: SearchableSignEnvelope,
  query: string | null | undefined,
  extra?: SearchableEnvelopeMetadata | null | undefined,
): boolean {
  const classified = classifyEnvelopeSearchQuery(query);
  return matchesClassifiedQuery(item, classified, extra);
}

/**
 * Filters a list of envelopes deterministically by Vietnamese text, contract code, counterparty
 * name/email, or normalized 10/13-digit MST. Returns a new array preserving input order.
 */
export function filterEnvelopesByMstSearch<T extends SearchableSignEnvelope>(
  envelopes: readonly T[],
  query: string | null | undefined,
  metadataById?: ReadonlyMap<string, SearchableEnvelopeMetadata> | null | undefined,
): T[] {
  const classified = classifyEnvelopeSearchQuery(query);
  if (classified.isEmpty) {
    return [...envelopes];
  }
  return envelopes.filter((item) =>
    matchesClassifiedQuery(item, classified, metadataById?.get(item.id)),
  );
}
