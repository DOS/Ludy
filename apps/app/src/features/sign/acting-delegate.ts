// SPDX-License-Identifier: AGPL-3.0-only
// Pure helper for Vietnam administrative acting-signature conventions (KT. / TL.)
// per Decree 30/2020/ND-CP: formats role labels within the 100-char API limit,
// parses acting-delegate badges and optional authorization memos safely, and works 100% with AI off.

export const ACTING_DELEGATE_ROLE_LABEL_MAX_CHARS = 100;

export const ACTING_DELEGATE_MODES = ['kt', 'tl'] as const;
export type ActingDelegateMode = (typeof ACTING_DELEGATE_MODES)[number];

export type ActingDelegateLocale = 'vi' | 'en';

export interface ActingDelegatePreset {
  readonly id: string;
  readonly mode: ActingDelegateMode;
  readonly principalTitle: string;
  readonly delegateTitle: string;
}

export const ACTING_DELEGATE_PRESETS: readonly ActingDelegatePreset[] = [
  {
    id: 'kt_deputy_director',
    mode: 'kt',
    principalTitle: 'Giám đốc',
    delegateTitle: 'Phó Giám đốc',
  },
  {
    id: 'kt_general_director',
    mode: 'kt',
    principalTitle: 'Tổng Giám đốc',
    delegateTitle: 'Phó Tổng Giám đốc',
  },
  {
    id: 'tl_department_head',
    mode: 'tl',
    principalTitle: 'Giám đốc',
    delegateTitle: 'Trưởng phòng',
  },
  {
    id: 'tl_chief_accountant',
    mode: 'tl',
    principalTitle: 'Giám đốc',
    delegateTitle: 'Kế toán trưởng',
  },
] as const;

export const DEFAULT_ACTING_DELEGATE_PRESET: ActingDelegatePreset = ACTING_DELEGATE_PRESETS[0]!;

export interface ActingDelegateInput {
  readonly mode: ActingDelegateMode;
  readonly principalTitle: string;
  readonly delegateTitle?: string | null | undefined;
  readonly authorizationRef?: string | null | undefined;
  readonly validFrom?: string | null | undefined;
  readonly validUntil?: string | null | undefined;
}

export interface ParsedActingDelegate {
  readonly mode: ActingDelegateMode;
  readonly prefix: 'KT.' | 'TL.';
  readonly principalTitle: string;
  readonly delegateTitle: string | null;
  readonly authorizationRef: string | null;
  readonly validFrom: string | null;
  readonly validUntil: string | null;
  readonly formatted: string;
}

export interface ActingDelegateSummary {
  readonly count: number;
  readonly hasKt: boolean;
  readonly hasTl: boolean;
  readonly primary: ParsedActingDelegate | null;
}

const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}]/gu;
const UNICODE_DASH_RE = /[\u2013\u2014]/g;
const LEADING_PREFIX_RE = /^(?:KT|TL)\.\s*/i;
const PARSE_PREFIX_RE = /^(KT|TL)\.\s*(.+)$/i;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const VN_DATE_RE = /^(\d{2})\/(\d{2})\/(\d{4})$/;
const WINDOW_BOTH_RE = /^(\d{2}\/\d{2}\/\d{4})\s*-\s*(\d{2}\/\d{2}\/\d{4})$/;
const WINDOW_FROM_RE = /^(\d{2}\/\d{2}\/\d{4})\.\.$/;
const WINDOW_UNTIL_RE = /^\.\.(\d{2}\/\d{2}\/\d{4})$/;

function sanitizeText(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(UNICODE_DASH_RE, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeTitleFragment(raw: string | null | undefined): string {
  return sanitizeText(raw).replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
}

function sanitizeMemoFragment(raw: string | null | undefined): string {
  return sanitizeText(raw).replace(/[()]/g, '').replace(/;+/g, ',').trim();
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1900 || year > 2199 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/** Normalizes a YYYY-MM-DD or DD/MM/YYYY date string into canonical YYYY-MM-DD, or null if invalid. */
export function normalizeActingDelegateIsoDate(raw: string | null | undefined): string | null {
  const cleaned = sanitizeText(raw);
  if (!cleaned) return null;
  const isoMatch = ISO_DATE_RE.exec(cleaned);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    if (!isValidCalendarDate(year, month, day)) return null;
    return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  }
  const vnMatch = VN_DATE_RE.exec(cleaned);
  if (vnMatch) {
    const day = Number(vnMatch[1]);
    const month = Number(vnMatch[2]);
    const year = Number(vnMatch[3]);
    if (!isValidCalendarDate(year, month, day)) return null;
    return `${vnMatch[3]}-${vnMatch[2]}-${vnMatch[1]}`;
  }
  return null;
}

/** Formats a valid YYYY-MM-DD or DD/MM/YYYY date into DD/MM/YYYY for Vietnam administrative memos. */
export function formatActingDelegateDate(raw: string | null | undefined): string | null {
  const iso = normalizeActingDelegateIsoDate(raw);
  if (!iso) return null;
  const [yyyy, mm, dd] = iso.split('-');
  return `${dd}/${mm}/${yyyy}`;
}

/** Returns true when a non-empty date is invalid or when validFrom is strictly later than validUntil. */
export function isActingDelegateWindowInvalid(
  validFrom: string | null | undefined,
  validUntil: string | null | undefined,
): boolean {
  const rawFrom = sanitizeText(validFrom);
  const rawUntil = sanitizeText(validUntil);
  const fromIso = rawFrom ? normalizeActingDelegateIsoDate(rawFrom) : null;
  const untilIso = rawUntil ? normalizeActingDelegateIsoDate(rawUntil) : null;
  if (rawFrom && !fromIso) return true;
  if (rawUntil && !untilIso) return true;
  if (!fromIso || !untilIso) return false;
  return fromIso > untilIso;
}

function formatValidityWindow(
  validFrom: string | null | undefined,
  validUntil: string | null | undefined,
): string | null {
  const fromDisplay = formatActingDelegateDate(validFrom);
  const untilDisplay = formatActingDelegateDate(validUntil);
  if (fromDisplay && untilDisplay) {
    return `${fromDisplay}-${untilDisplay}`;
  }
  if (fromDisplay) {
    return `${fromDisplay}..`;
  }
  if (untilDisplay) {
    return `..${untilDisplay}`;
  }
  return null;
}

export interface FormattedActingDelegateResult {
  readonly formatted: string;
  readonly truncated: boolean;
}

/**
 * Formats a standard Vietnam administrative acting-signature role label (KT. / TL.)
 * with optional authorization document reference and validity window, strictly capped at 100 chars,
 * and reports whether any input had to be truncated to fit the API limit.
 */
export function formatActingDelegateRoleLabelWithMeta(
  input: ActingDelegateInput,
): FormattedActingDelegateResult {
  const prefix = input.mode === 'tl' ? 'TL.' : 'KT.';
  const principalTitle = sanitizeTitleFragment(input.principalTitle).replace(LEADING_PREFIX_RE, '').trim();
  if (!principalTitle) return { formatted: '', truncated: false };

  const delegateTitle = sanitizeTitleFragment(input.delegateTitle);
  const base = delegateTitle ? `${prefix} ${principalTitle} - ${delegateTitle}` : `${prefix} ${principalTitle}`;

  const authRef = sanitizeMemoFragment(input.authorizationRef);
  const windowStr = isActingDelegateWindowInvalid(input.validFrom, input.validUntil)
    ? null
    : formatValidityWindow(input.validFrom, input.validUntil);

  const memoParts: string[] = [];
  if (authRef) memoParts.push(authRef);
  if (windowStr) memoParts.push(windowStr);

  if (memoParts.length === 0) {
    if (base.length <= ACTING_DELEGATE_ROLE_LABEL_MAX_CHARS) {
      return { formatted: base, truncated: false };
    }
    return {
      formatted: base.slice(0, ACTING_DELEGATE_ROLE_LABEL_MAX_CHARS).trimEnd(),
      truncated: true,
    };
  }

  const full = `${base} (${memoParts.join('; ')})`;
  if (full.length <= ACTING_DELEGATE_ROLE_LABEL_MAX_CHARS) {
    return { formatted: full, truncated: false };
  }

  // Fit within 100 chars by trimming authorizationRef first, keeping the base and date window intact when possible.
  if (authRef && windowStr) {
    const fixedOverhead = base.length + ' (; )'.length + windowStr.length;
    const refBudget = ACTING_DELEGATE_ROLE_LABEL_MAX_CHARS - fixedOverhead;
    if (refBudget >= 4) {
      return {
        formatted: `${base} (${authRef.slice(0, refBudget).trimEnd()}; ${windowStr})`,
        truncated: true,
      };
    }
    const windowOnly = `${base} (${windowStr})`;
    if (windowOnly.length <= ACTING_DELEGATE_ROLE_LABEL_MAX_CHARS) {
      return { formatted: windowOnly, truncated: true };
    }
  } else if (authRef) {
    const refBudget = ACTING_DELEGATE_ROLE_LABEL_MAX_CHARS - base.length - ' ()'.length;
    if (refBudget >= 4) {
      return {
        formatted: `${base} (${authRef.slice(0, refBudget).trimEnd()})`,
        truncated: true,
      };
    }
  }

  return {
    formatted:
      base.length <= ACTING_DELEGATE_ROLE_LABEL_MAX_CHARS
        ? base
        : base.slice(0, ACTING_DELEGATE_ROLE_LABEL_MAX_CHARS).trimEnd(),
    truncated: true,
  };
}

/**
 * Formats a standard Vietnam administrative acting-signature role label (KT. / TL.)
 * with optional authorization document reference and validity window, strictly capped at 100 chars.
 */
export function formatActingDelegateRoleLabel(input: ActingDelegateInput): string {
  return formatActingDelegateRoleLabelWithMeta(input).formatted;
}

/**
 * Safely parses a signer's roleLabel into a structured acting-delegate record when it starts with
 * Vietnam administrative prefix "KT." or "TL.". Returns null for ordinary role labels.
 */
export function parseActingDelegateRoleLabel(
  roleLabel: string | null | undefined,
): ParsedActingDelegate | null {
  const cleaned = sanitizeText(roleLabel);
  if (!cleaned) return null;

  const prefixMatch = PARSE_PREFIX_RE.exec(cleaned);
  if (!prefixMatch) return null;

  const rawPrefix = prefixMatch[1]!.toUpperCase();
  const mode: ActingDelegateMode = rawPrefix === 'TL' ? 'tl' : 'kt';
  const prefix: 'KT.' | 'TL.' = mode === 'tl' ? 'TL.' : 'KT.';
  let body = prefixMatch[2]!.trim();
  if (!body) return null;

  let authorizationRef: string | null = null;
  let validFrom: string | null = null;
  let validUntil: string | null = null;

  // Extract trailing parenthetical authorization memo if present.
  const openParenIdx = body.lastIndexOf('(');
  if (openParenIdx > 0 && body.endsWith(')')) {
    const memoInner = body.slice(openParenIdx + 1, -1).trim();
    const candidateBody = body.slice(0, openParenIdx).trim();
    if (candidateBody && memoInner && /\d/.test(memoInner)) {
      body = candidateBody;
      const parts = memoInner
        .split(';')
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      const refParts: string[] = [];
      for (const part of parts) {
        const bothMatch = WINDOW_BOTH_RE.exec(part);
        if (bothMatch) {
          const fromOk = formatActingDelegateDate(bothMatch[1]);
          const untilOk = formatActingDelegateDate(bothMatch[2]);
          if (fromOk && untilOk) {
            validFrom = fromOk;
            validUntil = untilOk;
            continue;
          }
        }
        const fromMatch = WINDOW_FROM_RE.exec(part);
        if (fromMatch) {
          const fromOk = formatActingDelegateDate(fromMatch[1]);
          if (fromOk) {
            validFrom = fromOk;
            continue;
          }
        }
        const untilMatch = WINDOW_UNTIL_RE.exec(part);
        if (untilMatch) {
          const untilOk = formatActingDelegateDate(untilMatch[1]);
          if (untilOk) {
            validUntil = untilOk;
            continue;
          }
        }
        refParts.push(part);
      }
      if (refParts.length > 0) {
        authorizationRef = refParts.join('; ');
      }
    }
  }

  let principalTitle = body;
  let delegateTitle: string | null = null;
  const dashIdx = body.indexOf(' - ');
  if (dashIdx > 0) {
    const left = body.slice(0, dashIdx).trim();
    const right = body.slice(dashIdx + 3).trim();
    if (left) {
      principalTitle = left;
      delegateTitle = right || null;
    }
  }

  if (!principalTitle) return null;

  return {
    mode,
    prefix,
    principalTitle,
    delegateTitle,
    authorizationRef,
    validFrom,
    validUntil,
    formatted: cleaned,
  };
}

/** Summarizes acting-delegate signers on an envelope for header and cover-sheet badges. */
export function summarizeActingDelegateSigners(
  signers: readonly { readonly roleLabel?: string | null | undefined }[],
): ActingDelegateSummary {
  let count = 0;
  let hasKt = false;
  let hasTl = false;
  let primary: ParsedActingDelegate | null = null;

  for (const signer of signers) {
    const parsed = parseActingDelegateRoleLabel(signer.roleLabel);
    if (!parsed) continue;
    count += 1;
    if (parsed.mode === 'kt') hasKt = true;
    if (parsed.mode === 'tl') hasTl = true;
    if (!primary) primary = parsed;
  }

  return { count, hasKt, hasTl, primary };
}

/** Formats the optional authorization ref and validity window into a concise localized memo string. */
export function formatActingDelegateMemoSummary(
  parsed: ParsedActingDelegate,
  locale: ActingDelegateLocale,
): string | null {
  const segments: string[] = [];
  if (parsed.authorizationRef) {
    segments.push(locale === 'en' ? `Ref: ${parsed.authorizationRef}` : `Văn bản UQ: ${parsed.authorizationRef}`);
  }
  if (parsed.validFrom && parsed.validUntil) {
    segments.push(
      locale === 'en'
        ? `Valid ${parsed.validFrom} - ${parsed.validUntil}`
        : `Hiệu lực ${parsed.validFrom} - ${parsed.validUntil}`,
    );
  } else if (parsed.validFrom) {
    segments.push(locale === 'en' ? `From ${parsed.validFrom}` : `Từ ${parsed.validFrom}`);
  } else if (parsed.validUntil) {
    segments.push(locale === 'en' ? `Until ${parsed.validUntil}` : `Đến ${parsed.validUntil}`);
  }
  return segments.length > 0 ? segments.join(' · ') : null;
}

/** Formats the base acting-delegate title line without the parenthetical memo. */
export function formatActingDelegateBaseTitle(parsed: ParsedActingDelegate): string {
  return parsed.delegateTitle
    ? `${parsed.prefix} ${parsed.principalTitle} - ${parsed.delegateTitle}`
    : `${parsed.prefix} ${parsed.principalTitle}`;
}
