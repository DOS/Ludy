// SPDX-License-Identifier: AGPL-3.0-only
// Pure Hermes-safe domain model for the 30-Second Post-Record Wrap-Up & Offline
// PII-Scrubbed Follow-Up Sheet (Initiative 4M-3, issue #13105).
// Zero kernel-contract imports, zero ES2018 Unicode property escapes,
// zero regex lookbehinds, zero em dashes, 100% offline and AI-off.

import type { Locale } from '../approvals/format.ts';
import { isValidUuid, type OrgRole } from '../conversations/model.ts';
import {
  hasLoneSurrogate,
  isUnicodeControlOrFormat,
  sanitizeHermesDisplayLine,
} from './hermes-unicode.ts';
import type { MeetingLinkTargetOption } from './model.ts';
import {
  formatNoteTimestamp,
  formatRecordingClock,
  MEETING_TITLE_MAX,
  sanitizePendingRecordingNotes,
  type PendingRecordingNote,
} from './recording-model.ts';
import type { QueuedMeetingRecording } from './recording-queue.ts';

export const WRAPUP_ZALO_MAX_CHARS = 2000;
export const WRAPUP_EMAIL_SUBJECT_MAX_CHARS = 160;
export const WRAPUP_NEXT_STEP_MAX_CHARS = 300;
export const WRAPUP_TITLE_MAX_CHARS = MEETING_TITLE_MAX;
export const WRAPUP_TARGET_LABEL_MAX_CHARS = 120;
export const WRAPUP_NOTE_TEXT_MAX_CHARS = 400;
export const WRAPUP_MAX_NOTES = 100;

export const WRAPUP_CHANNELS = ['zalo', 'email'] as const;
export type WrapupFollowupChannel = (typeof WRAPUP_CHANNELS)[number];

export const WRAPUP_STATUSES = ['in_progress', 'completed'] as const;
export type WrapupStatus = (typeof WRAPUP_STATUSES)[number];

export const WRAPUP_PII_CATEGORIES = [
  'email',
  'phone',
  'cccd',
  'mst',
  'bank_account',
  'url',
  'uuid',
  'invisible',
] as const;
export type WrapupPiiCategory = (typeof WRAPUP_PII_CATEGORIES)[number];

export interface WrapupCapturedNoteSnapshot {
  readonly id: string;
  readonly elapsedSeconds: number;
  readonly text: string;
}

export interface WrapupCapturedNote {
  readonly id: string;
  readonly key: string;
  readonly index: number;
  readonly elapsedSeconds: number;
  readonly timestampLabel: string;
  readonly text: string;
  readonly isBookmarkOnly: boolean;
}

export interface PostRecordWrapupState {
  readonly recordingId: string;
  readonly serverMeetingId: string | null;
  readonly partyId: string | null;
  readonly projectId: string | null;
  readonly customerName: string | null;
  readonly projectName: string | null;
  readonly initialPartyId: string | null;
  readonly initialProjectId: string | null;
  readonly syncedPartyId: string | null;
  readonly syncedProjectId: string | null;
  readonly linksReconciled: boolean;
  readonly candidatePartyIds?: readonly string[];
  readonly candidateProjectIds?: readonly string[];
  readonly capturedNotes: readonly WrapupCapturedNoteSnapshot[];
  readonly excludedNoteIds: readonly string[];
  readonly nextStepText: string;
  readonly channel: WrapupFollowupChannel;
  readonly status: WrapupStatus;
  readonly updatedAtMs: number;
  readonly completedAtMs: number | null;
}

export interface WrapupPiiScrubResult {
  readonly text: string;
  readonly scrubbed: boolean;
  readonly categories: readonly WrapupPiiCategory[];
  readonly redactionCount: number;
}

export interface BuildFollowupDraftInput {
  readonly title: string;
  readonly lengthSeconds: number | null;
  readonly customerName: string | null;
  readonly projectName: string | null;
  readonly notes: readonly WrapupCapturedNote[];
  readonly excludedNoteIds: readonly string[];
  readonly nextStepText: string;
  readonly channel: WrapupFollowupChannel;
  readonly locale: Locale;
}

export interface BuiltPostRecordFollowupDraft {
  readonly channel: WrapupFollowupChannel;
  readonly shareTitle: string;
  readonly subject: string | null;
  readonly body: string;
  readonly shareText: string;
  readonly charCount: number;
  readonly clamped: boolean;
  readonly piiScrubbed: boolean;
  readonly scrubbedCategories: readonly WrapupPiiCategory[];
  readonly redactionCount: number;
  readonly includedNotesCount: number;
}

export type WrapupLinkSyncAction = 'add' | 'replace' | 'remove';

export interface PendingWrapupLinkSync {
  readonly kind: 'party' | 'project';
  readonly action: WrapupLinkSyncAction;
  readonly targetId: string | null;
  readonly previousTargetId: string | null;
}

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const SECRET_TOKEN_RE =
  /\b(?:Bearer[ \t]+[A-Za-z0-9._~+/-]{12,}|(?:sk|pk|rk|ghp|gho|ghu|ghs|glpat|xoxb|xoxp|ludy)_[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{16,})\b/gi;
const SCHEME_URL_RE = /\b(?:https?:\/\/|ftp:\/\/|mailto:|tel:|zalo:\/\/|www\.)[^\s<>()"']+/gi;
const API_PATH_RE = /\/api\/[^\s<>()"']*/gi;
const EMAIL_RE =
  /[A-Za-z0-9\u00c0-\u024f\u1e00-\u1eff._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:(?::\d+)?(?:[/#?][^\s<>()"']*)?)?/g;

const LABELED_CCCD_RE =
  /\b((?:CCCD|CMND|căn[ \t]+cước(?:[ \t]+công[ \t]+dân)?|chứng[ \t]+minh(?:[ \t]+nhân[ \t]+dân)?)[ \t]*[:#-]?[ \t]*)(\d(?:[ \t.-]?\d){8,11})\b/gi;
const LABELED_MST_RE =
  /\b((?:MST|mã[ \t]+số[ \t]+thuế|tax[ \t]*id)[ \t]*[:#-]?[ \t]*)(\d{10}(?:[ \t.-]?\d{3})?)\b/gi;
const LABELED_BANK_RE =
  /\b((?:STK|số[ \t]+tài[ \t]+khoản|tài[ \t]+khoản|TK|IBAN|bank[ \t]+account)[ \t]*[:#-]?[ \t]*)([A-Z]{0,2}\d(?:[ \t.-]?\d){7,19})\b/gi;

const HYPHEN_MST_13_RE = /\b\d{10}-\d{3}\b/g;
const VN_84_PHONE_RE =
  /(^|[^0-9])((?:\(\+?84\)|\+84|0084|84)(?:[ \t.-]?\(0\))?(?:[ \t.-]?[35789](?:[ \t.-]?\d){8}|[ \t.-]?2(?:[ \t.-]?\d){8,9}))(?![0-9])/g;
const INTL_PHONE_RE =
  /(^|[^0-9])((?:\(\+\d{1,3}\)|\+\d{1,3})(?:[ \t.-]?\(0?\d{0,3}\))?(?:[ \t.-]?\d){7,12})(?![0-9])/g;
const LOCAL_PHONE_RE =
  /(^|[^0-9])(\(0\d{1,3}\)[ \t.-]?\d(?:[ \t.-]?\d){6,9}|0(?:[ \t.-]?[35789](?:[ \t.-]?\d){8}|[ \t.-]?2(?:[ \t.-]?\d){8,9}|[ \t.-]?1(?:[ \t.-]?\d){9}))(?![0-9])/g;
const GROUPED_BANK_CARD_RE = /\b\d{4}(?:[ \t-]\d{4}){2,3}(?:[ \t-]\d{1,3})?\b/g;
const GROUPED_TRIPLE_ID_RE = /\b\d{3}(?:[ \t-]\d{3}){2,3}\b/g;
const CONTIGUOUS_LONG_DIGITS_RE = /\b\d{9,20}\b/g;

const UNSIGNED_THOUSANDS_RE = /^\d{1,3}(?:\.\d{3}){2,}$/;
const SIGNED_THOUSANDS_RE = /^\+\d{1,3}(?:\.\d{3}){2,}$/;
const VN_PHONE_DIGITS_RE = /^0(?:[35789]\d{8}|2\d{8,9})$/;
const DATE_DMY_RE = /^(?:0[1-9]|[12]\d|3[01])([./-])(?:0[1-9]|1[0-2])\1(?:19|20)\d{2}(?:$|[\s.-])/;
const DATE_YMD_RE = /^(?:19|20)\d{2}([./-])(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])(?:$|[\s.-])/;
const CURRENCY_AFTER_RE =
  /^[ \t]*(?:đ(?![a-z0-9\u00c0-\u024f\u1e00-\u1eff/]|(?:\.[a-z\u00c0-\u024f\u1e00-\u1eff]))|(?:đồng|triệu|tỷ|vnđ)(?![a-z0-9\u00c0-\u024f\u1e00-\u1eff])|₫|vnd\b|usd\b|eur\b|%)/i;
const NON_CURRENCY_DONG_RE =
  /^[ \t]*đồng[ \t]+(?:ý|thời|nghiệp|hành|bộ|tình|thuận|loạt|hương|đội|môn|nhất|đều|cấp|quyền|chủ|sáng|phục|hồ|hóa|hội|minh|tâm|bào|cảm|dạng|giá|dư|bằng|tính|âm|nghĩa|vị)(?![a-z0-9\u00c0-\u024f\u1e00-\u1eff])/i;

export function isWrapupFollowupChannel(value: unknown): value is WrapupFollowupChannel {
  return value === 'zalo' || value === 'email';
}

export function isWrapupStatus(value: unknown): value is WrapupStatus {
  return value === 'in_progress' || value === 'completed';
}

export function normalizeWrapupUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return isValidUuid(trimmed) ? trimmed.toLowerCase() : null;
}

export function countWrapupCodePoints(raw: string): number {
  let count = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < raw.length) {
      const next = raw.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      }
    }
    count += 1;
  }
  return count;
}

/**
 * Truncates a string so BOTH its UTF-16 length and Unicode code-point count stay <= `maxUnits`,
 * without ever splitting a UTF-16 surrogate pair.
 */
export function truncateWrapupSafe(raw: string, maxUnits: number): string {
  if (maxUnits <= 0 || raw.length === 0) return '';
  if (raw.length <= maxUnits) return raw;
  let end = 0;
  while (end < raw.length) {
    const code = raw.charCodeAt(end);
    const isPair =
      code >= 0xd800 &&
      code <= 0xdbff &&
      end + 1 < raw.length &&
      raw.charCodeAt(end + 1) >= 0xdc00 &&
      raw.charCodeAt(end + 1) <= 0xdfff;
    const step = isPair ? 2 : 1;
    if (end + step > maxUnits) break;
    end += step;
  }
  return raw.slice(0, end);
}

function foldUnicodeDashes(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if ((code >= 0x2010 && code <= 0x2015) || code === 0x2212) {
      out += '-';
    } else {
      out += raw.charAt(i);
    }
  }
  return out;
}

/**
 * Detects whether a raw string contains invisible, BiDi, tag, C0/C1 control (excluding
 * standard newline/carriage-return/tab), or lone surrogate code points.
 */
export function hasInvisibleOrBidiControls(raw: string): boolean {
  if (typeof raw !== 'string' || raw.length === 0) return false;
  if (hasLoneSurrogate(raw)) return true;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < raw.length) {
      const next = raw.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        if (isUnicodeControlOrFormat(cp)) return true;
        i += 1;
        continue;
      }
    }
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (isUnicodeControlOrFormat(code) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function sanitizeMultilinePreservingNewlines(raw: string): {
  text: string;
  strippedInvisible: boolean;
} {
  let out = '';
  let strippedInvisible = false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (isUnicodeControlOrFormat(cp)) {
            strippedInvisible = true;
          } else {
            out += raw.slice(i, i + 2);
          }
          i += 1;
          continue;
        }
      }
      strippedInvisible = true;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      strippedInvisible = true;
      continue;
    }
    if (code === 0x0a) {
      out += '\n';
      continue;
    }
    if (code === 0x0d) {
      if (i + 1 < raw.length && raw.charCodeAt(i + 1) === 0x0a) i += 1;
      out += '\n';
      continue;
    }
    if (code === 0x2028 || code === 0x2029) {
      strippedInvisible = true;
      out += '\n';
      continue;
    }
    if (
      code === 0x09 ||
      code === 0x00a0 ||
      (code >= 0x2000 && code <= 0x200a) ||
      code === 0x202f ||
      code === 0x205f ||
      code === 0x3000
    ) {
      out += ' ';
      continue;
    }
    if (isUnicodeControlOrFormat(code)) {
      strippedInvisible = true;
      continue;
    }
    if ((code >= 0x2010 && code <= 0x2015) || code === 0x2212) {
      out += '-';
      continue;
    }
    out += raw.charAt(i);
  }
  return { text: out.normalize('NFC'), strippedInvisible };
}

function isAsciiDigitCode(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isContinuationOfGroupedNumber(prefix: string, offset: number, full: string): boolean {
  if ((prefix === '.' || prefix === ',') && offset > 0) {
    return isAsciiDigitCode(full.charCodeAt(offset - 1));
  }
  return false;
}

function isCurrencyAfter(after: string): boolean {
  if (!CURRENCY_AFTER_RE.test(after)) return false;
  if (NON_CURRENCY_DONG_RE.test(after)) return false;
  return true;
}

function isDateToken(token: string): boolean {
  return DATE_DMY_RE.test(token) || DATE_YMD_RE.test(token);
}

function isGroupedCurrencyAmount(match: string, after: string): boolean {
  if (UNSIGNED_THOUSANDS_RE.test(match)) {
    return isCurrencyAfter(after) || match.endsWith('.000');
  }
  if (SIGNED_THOUSANDS_RE.test(match)) {
    if (isCurrencyAfter(after)) return true;
    if (match.startsWith('+84.')) return false;
    return match.endsWith('.000');
  }
  return false;
}

function piiMaskForLocale(locale: Locale): string {
  return locale === 'en' ? '[redacted]' : '[đã ẩn]';
}

/**
 * Deterministic, linear-time, 100% Hermes-safe PII scrubber for post-record wrap-up text.
 * Strips/masks emails, Vietnamese/international phone numbers (8-13 digits with separators),
 * 9/12-digit CCCD/CMND, 10/13-digit MST, long bank-account digit runs, URLs, UUIDs,
 * tokens, and invisible/BiDi controls while preserving legitimate VND amounts, dates,
 * and [mm:ss] timestamps.
 */
export function scrubWrapupPiiText(
  raw: unknown,
  locale: Locale = 'vi',
): WrapupPiiScrubResult {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { text: '', scrubbed: false, categories: [], redactionCount: 0 };
  }

  const mask = piiMaskForLocale(locale);
  const categories = new Set<WrapupPiiCategory>();
  let redactionCount = 0;

  const mark = (category: WrapupPiiCategory) => {
    categories.add(category);
    redactionCount += 1;
  };

  const pre = sanitizeMultilinePreservingNewlines(raw);
  if (pre.strippedInvisible) {
    mark('invisible');
  }

  let current = pre.text
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' '))
    .join('\n');

  // 1. Secret tokens, URLs, API paths, UUIDs, emails
  current = current.replace(JWT_TOKEN_RE, () => {
    mark('uuid');
    return mask;
  });
  current = current.replace(SECRET_TOKEN_RE, () => {
    mark('uuid');
    return mask;
  });
  current = current.replace(SCHEME_URL_RE, () => {
    mark('url');
    return mask;
  });
  current = current.replace(API_PATH_RE, () => {
    mark('url');
    return mask;
  });
  current = current.replace(UUID_RE, () => {
    mark('uuid');
    return mask;
  });
  current = current.replace(EMAIL_RE, () => {
    mark('email');
    return mask;
  });

  // 2. Explicitly labeled CCCD / CMND, MST, and bank accounts
  current = current.replace(
    LABELED_CCCD_RE,
    (match, prefix: string, num: string, offset: number, full: string) => {
      const after = full.slice(offset + match.length);
      if (isDateToken(num) || isGroupedCurrencyAmount(num, after)) return match;
      const digits = num.replace(/\D/g, '');
      if (digits.length < 9 || digits.length > 12) return match;
      mark('cccd');
      return `${prefix}${mask}`;
    },
  );
  current = current.replace(
    LABELED_MST_RE,
    (match, prefix: string, num: string, offset: number, full: string) => {
      const after = full.slice(offset + match.length);
      if (isDateToken(num) || isGroupedCurrencyAmount(num, after)) return match;
      const digits = num.replace(/\D/g, '');
      if (digits.length !== 10 && digits.length !== 13) return match;
      mark('mst');
      return `${prefix}${mask}`;
    },
  );
  current = current.replace(
    LABELED_BANK_RE,
    (match, prefix: string, num: string, offset: number, full: string) => {
      const after = full.slice(offset + match.length);
      if (isDateToken(num) || isGroupedCurrencyAmount(num, after)) return match;
      const digits = num.replace(/\D/g, '');
      if (digits.length < 8 || digits.length > 20) return match;
      mark('bank_account');
      return `${prefix}${mask}`;
    },
  );

  // 3. Hyphenated 13-digit MST (e.g. 0312345678-001)
  current = current.replace(HYPHEN_MST_13_RE, (match, offset: number, full: string) => {
    const after = full.slice(offset + match.length);
    if (isCurrencyAfter(after)) return match;
    mark('mst');
    return mask;
  });

  // 4. Vietnamese (+84 / 84 / 0084), international (+CC), and local phone numbers (8-13 digits)
  current = current.replace(
    VN_84_PHONE_RE,
    (match, prefix: string, phone: string, offset: number, full: string) => {
      if (isContinuationOfGroupedNumber(prefix, offset, full)) return match;
      const after = full.slice(offset + match.length);
      if (isGroupedCurrencyAmount(phone, after) || isDateToken(phone)) {
        return match;
      }
      const digits = phone.replace(/\D/g, '');
      if (digits.length < 8 || digits.length > 13) return match;
      mark('phone');
      return `${prefix}${mask}`;
    },
  );
  current = current.replace(
    INTL_PHONE_RE,
    (match, prefix: string, phone: string, offset: number, full: string) => {
      if (isContinuationOfGroupedNumber(prefix, offset, full)) return match;
      const after = full.slice(offset + match.length);
      if (isGroupedCurrencyAmount(phone, after) || isDateToken(phone)) {
        return match;
      }
      const digits = phone.replace(/\D/g, '');
      if (digits.length < 8 || digits.length > 13) return match;
      mark('phone');
      return `${prefix}${mask}`;
    },
  );
  current = current.replace(
    LOCAL_PHONE_RE,
    (match, prefix: string, phone: string, offset: number, full: string) => {
      if (isContinuationOfGroupedNumber(prefix, offset, full)) return match;
      if (isDateToken(phone)) return match;
      const digits = phone.replace(/\D/g, '');
      if (digits.length < 8 || digits.length > 13) return match;
      mark('phone');
      return `${prefix}${mask}`;
    },
  );

  // 5. Unlabeled grouped bank/card runs and 9/10/12/13+ digit identifiers
  current = current.replace(GROUPED_BANK_CARD_RE, (match, offset: number, full: string) => {
    const after = full.slice(offset + match.length);
    if (isCurrencyAfter(after) || isDateToken(match)) return match;
    mark('bank_account');
    return mask;
  });
  current = current.replace(GROUPED_TRIPLE_ID_RE, (match, offset: number, full: string) => {
    const after = full.slice(offset + match.length);
    if (isCurrencyAfter(after) || isDateToken(match)) return match;
    const digits = match.replace(/\D/g, '');
    mark(digits.length === 9 || digits.length === 12 ? 'cccd' : 'bank_account');
    return mask;
  });
  current = current.replace(CONTIGUOUS_LONG_DIGITS_RE, (match, offset: number, full: string) => {
    const after = full.slice(offset + match.length);
    if (!VN_PHONE_DIGITS_RE.test(match) && isCurrencyAfter(after)) return match;
    const len = match.length;
    if (VN_PHONE_DIGITS_RE.test(match)) {
      mark('phone');
    } else if (len === 9 || len === 12) {
      mark('cccd');
    } else if (len === 10 || len === 13) {
      mark('mst');
    } else {
      mark('bank_account');
    }
    return mask;
  });

  const cleaned = current
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    text: cleaned,
    scrubbed: redactionCount > 0,
    categories: WRAPUP_PII_CATEGORIES.filter((c) => categories.has(c)),
    redactionCount,
  };
}

export function scrubWrapupPiiLine(
  raw: unknown,
  locale: Locale = 'vi',
  maxLen = 200,
): WrapupPiiScrubResult {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { text: '', scrubbed: false, categories: [], redactionCount: 0 };
  }
  const hadInvisible = hasInvisibleOrBidiControls(raw);
  const singleLine = foldUnicodeDashes(sanitizeHermesDisplayLine(raw));
  const result = scrubWrapupPiiText(singleLine, locale);
  const categories = new Set<WrapupPiiCategory>(result.categories);
  let redactionCount = result.redactionCount;
  if (hadInvisible && !categories.has('invisible')) {
    categories.add('invisible');
    redactionCount += 1;
  }
  let text = result.text.replace(/\n+/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
  if (text.length > maxLen) {
    const cut = truncateWrapupSafe(text, maxLen <= 3 ? maxLen : maxLen - 3).trimEnd();
    text = maxLen <= 3 ? cut : `${cut}...`;
  }
  return {
    text,
    scrubbed: redactionCount > 0,
    categories: WRAPUP_PII_CATEGORIES.filter((c) => categories.has(c)),
    redactionCount,
  };
}

export function sanitizeWrapupNextStepInput(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const cleaned = foldUnicodeDashes(sanitizeHermesDisplayLine(raw));
  return truncateWrapupSafe(cleaned, WRAPUP_NEXT_STEP_MAX_CHARS).trim();
}

export function sanitizeWrapupTargetLabel(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const cleaned = foldUnicodeDashes(sanitizeHermesDisplayLine(raw));
  const trimmed = truncateWrapupSafe(cleaned, WRAPUP_TARGET_LABEL_MAX_CHARS).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeNoteSnapshotId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = truncateWrapupSafe(sanitizeHermesDisplayLine(raw), 64).trim();
  return cleaned;
}

export function snapshotWrapupCapturedNotes(
  pendingNotes: readonly PendingRecordingNote[] | undefined,
): WrapupCapturedNoteSnapshot[] {
  const sanitized = sanitizePendingRecordingNotes(pendingNotes).slice(0, WRAPUP_MAX_NOTES);
  return sanitized.map((note, index) => {
    const cleanedText =
      typeof note.text === 'string'
        ? truncateWrapupSafe(
            foldUnicodeDashes(sanitizeHermesDisplayLine(note.text)),
            WRAPUP_NOTE_TEXT_MAX_CHARS,
          ).trim()
        : '';
    return {
      id: `n-${index}-${note.elapsedSeconds}`,
      elapsedSeconds: note.elapsedSeconds,
      text: cleanedText,
    };
  });
}

export function sanitizeWrapupCapturedNoteSnapshots(raw: unknown): WrapupCapturedNoteSnapshot[] {
  if (!Array.isArray(raw)) return [];
  const out: WrapupCapturedNoteSnapshot[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < raw.length && out.length < WRAPUP_MAX_NOTES; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const rawElapsed = rec['elapsedSeconds'];
    if (typeof rawElapsed !== 'number' || !Number.isFinite(rawElapsed) || rawElapsed < 0) {
      continue;
    }
    const elapsedSeconds = Math.floor(rawElapsed);
    let id = sanitizeNoteSnapshotId(rec['id']);
    if (!id) id = `n-${out.length}-${elapsedSeconds}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const rawText = rec['text'];
    const text =
      typeof rawText === 'string'
        ? truncateWrapupSafe(
            foldUnicodeDashes(sanitizeHermesDisplayLine(rawText)),
            WRAPUP_NOTE_TEXT_MAX_CHARS,
          ).trim()
        : '';
    out.push({ id, elapsedSeconds, text });
  }
  return out;
}

export function sanitizeExcludedNoteIds(
  raw: unknown,
  allowedIds?: ReadonlySet<string>,
): string[] {
  if (!Array.isArray(raw)) return [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (unique.length >= WRAPUP_MAX_NOTES) break;
    const id = sanitizeNoteSnapshotId(entry);
    if (!id || seen.has(id)) continue;
    if (allowedIds && !allowedIds.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  return unique;
}

export function toggleExcludedNoteId(
  excludedIds: readonly string[],
  noteId: string,
  validIds?: readonly string[],
): string[] {
  const allowed = validIds ? new Set(validIds) : undefined;
  const clean = sanitizeExcludedNoteIds(excludedIds, allowed);
  const cleanTarget = sanitizeNoteSnapshotId(noteId);
  if (!cleanTarget || (allowed && !allowed.has(cleanTarget))) return clean;
  if (clean.includes(cleanTarget)) {
    return clean.filter((id) => id !== cleanTarget);
  }
  return [...clean, cleanTarget];
}

export function buildWrapupDisplayNotes(
  snapshots: readonly WrapupCapturedNoteSnapshot[] | undefined,
  locale: Locale,
): WrapupCapturedNote[] {
  const clean = sanitizeWrapupCapturedNoteSnapshots(snapshots);
  const bookmarkFallback = locale === 'en' ? 'Timestamp marker' : 'Dấu mốc ghi chú';
  return clean.map((note, index) => {
    const timestampLabel = formatNoteTimestamp(note.elapsedSeconds);
    const isBookmarkOnly = note.text.length === 0;
    return {
      id: note.id,
      key: note.id,
      index,
      elapsedSeconds: note.elapsedSeconds,
      timestampLabel,
      text: isBookmarkOnly ? bookmarkFallback : note.text,
      isBookmarkOnly,
    };
  });
}

export function normalizeWrapupCapturedNotes(
  pendingNotes: readonly PendingRecordingNote[] | undefined,
  locale: Locale,
): WrapupCapturedNote[] {
  return buildWrapupDisplayNotes(snapshotWrapupCapturedNotes(pendingNotes), locale);
}

export function resolveWrapupTargetLabel(
  id: string | null | undefined,
  targets: readonly MeetingLinkTargetOption[],
  fallbackName?: string | null,
): string | null {
  const cleanId = normalizeWrapupUuid(id);
  if (!cleanId) return null;
  const found = targets.find((opt) => normalizeWrapupUuid(opt.id) === cleanId);
  if (found) {
    const label = sanitizeWrapupTargetLabel(found.name);
    if (label) return label;
  }
  return sanitizeWrapupTargetLabel(fallbackName);
}

export function createInitialWrapupState(
  recording: Pick<
    QueuedMeetingRecording,
    'id' | 'serverMeetingId' | 'partyId' | 'projectId'
  > & { pendingNotes?: readonly PendingRecordingNote[] },
  options?: {
    nowMs?: number;
    partyTargets?: readonly MeetingLinkTargetOption[];
    projectTargets?: readonly MeetingLinkTargetOption[];
  },
): PostRecordWrapupState {
  const nowMs = options?.nowMs ?? Date.now();
  const partyId = normalizeWrapupUuid(recording.partyId);
  const projectId = normalizeWrapupUuid(recording.projectId);
  return {
    recordingId: recording.id,
    serverMeetingId: normalizeWrapupUuid(recording.serverMeetingId),
    partyId,
    projectId,
    customerName: resolveWrapupTargetLabel(partyId, options?.partyTargets ?? []),
    projectName: resolveWrapupTargetLabel(projectId, options?.projectTargets ?? []),
    initialPartyId: partyId,
    initialProjectId: projectId,
    syncedPartyId: null,
    syncedProjectId: null,
    linksReconciled: false,
    capturedNotes: snapshotWrapupCapturedNotes(recording.pendingNotes),
    excludedNoteIds: [],
    nextStepText: '',
    channel: 'zalo',
    status: 'in_progress',
    updatedAtMs: Number.isFinite(nowMs) && nowMs >= 0 ? nowMs : 0,
    completedAtMs: null,
  };
}

/**
 * Lifts the uploaded recording's attached partyId/projectId into the link baseline
 * when `serverMeetingId` first becomes available (or changes to a new server meeting)
 * before server links are reconciled, so clearing or switching a target selected while
 * offline emits remove/replace sync actions instead of silently dropping them (#13131).
 */
export function liftWrapupLinkBaselineOnServerMeeting(
  state: PostRecordWrapupState,
  recording: Pick<QueuedMeetingRecording, 'serverMeetingId' | 'partyId' | 'projectId'>,
): PostRecordWrapupState {
  const liveServerId = normalizeWrapupUuid(recording.serverMeetingId);
  if (!liveServerId) return state;

  const prevServerId = normalizeWrapupUuid(state.serverMeetingId);
  const serverIdChanged = prevServerId !== liveServerId;
  if (prevServerId !== null && !serverIdChanged) {
    return state;
  }

  if (prevServerId === null && state.linksReconciled) {
    return { ...state, serverMeetingId: liveServerId };
  }

  const recordingPartyId = normalizeWrapupUuid(recording.partyId);
  const recordingProjectId = normalizeWrapupUuid(recording.projectId);
  if (prevServerId !== null && serverIdChanged) {
    return {
      ...state,
      serverMeetingId: liveServerId,
      initialPartyId: recordingPartyId,
      initialProjectId: recordingProjectId,
      syncedPartyId: null,
      syncedProjectId: null,
      linksReconciled: false,
    };
  }

  return {
    ...state,
    serverMeetingId: liveServerId,
    initialPartyId:
      state.syncedPartyId === null ? (state.initialPartyId ?? recordingPartyId) : state.initialPartyId,
    initialProjectId:
      state.syncedProjectId === null
        ? (state.initialProjectId ?? recordingProjectId)
        : state.initialProjectId,
  };
}

export function mergeWrapupStateWithRecording(
  persisted: PostRecordWrapupState | null,
  recording: Pick<
    QueuedMeetingRecording,
    'id' | 'serverMeetingId' | 'partyId' | 'projectId' | 'pendingNotes'
  >,
  options?: {
    nowMs?: number;
    partyTargets?: readonly MeetingLinkTargetOption[];
    projectTargets?: readonly MeetingLinkTargetOption[];
  },
): PostRecordWrapupState {
  const base = createInitialWrapupState(recording, options);
  if (!persisted || persisted.recordingId !== recording.id) {
    return base;
  }
  // Preserve the snapshotted notes captured at enqueue time so background uploader flushing
  // (which shrinks and clears recording.pendingNotes) never removes notes from the wrap-up.
  const capturedNotes =
    persisted.capturedNotes.length > 0 ? persisted.capturedNotes : base.capturedNotes;
  const allowedIds = new Set(capturedNotes.map((n) => n.id));
  const partyId = persisted.partyId;
  const projectId = persisted.projectId;
  const withBaseline = liftWrapupLinkBaselineOnServerMeeting(persisted, recording);
  return {
    ...withBaseline,
    customerName: resolveWrapupTargetLabel(
      partyId,
      options?.partyTargets ?? [],
      persisted.customerName,
    ),
    projectName: resolveWrapupTargetLabel(
      projectId,
      options?.projectTargets ?? [],
      persisted.projectName,
    ),
    capturedNotes,
    excludedNoteIds: sanitizeExcludedNoteIds(persisted.excludedNoteIds, allowedIds),
  };
}

export function shouldAutoOpenPostRecordWrapup(input: {
  role: OrgRole;
  hasActiveScope: boolean;
  recording: Pick<QueuedMeetingRecording, 'id'> | null | undefined;
}): boolean {
  return (
    input.role !== 'viewer' &&
    input.hasActiveScope &&
    Boolean(input.recording && typeof input.recording.id === 'string' && input.recording.id.trim().length > 0)
  );
}

export function computePendingWrapupLinkSyncs(input: {
  serverMeetingId: string | null;
  partyId: string | null;
  projectId: string | null;
  initialPartyId?: string | null;
  initialProjectId?: string | null;
  syncedPartyId: string | null;
  syncedProjectId: string | null;
  linksReconciled?: boolean;
}): PendingWrapupLinkSync[] {
  const meetingId = normalizeWrapupUuid(input.serverMeetingId);
  if (!meetingId) return [];
  const pending: PendingWrapupLinkSync[] = [];
  const reconciled = Boolean(input.linksReconciled);

  const partyId = normalizeWrapupUuid(input.partyId);
  const syncedPartyId = normalizeWrapupUuid(input.syncedPartyId);
  const initialPartyId = normalizeWrapupUuid(input.initialPartyId);
  const prevPartyId = reconciled ? syncedPartyId : (syncedPartyId ?? initialPartyId);

  if (partyId) {
    const alreadySynced = reconciled ? partyId === prevPartyId : partyId === syncedPartyId;
    if (!alreadySynced) {
      pending.push({
        kind: 'party',
        action: prevPartyId && prevPartyId !== partyId ? 'replace' : 'add',
        targetId: partyId,
        previousTargetId: prevPartyId,
      });
    }
  } else if (prevPartyId) {
    pending.push({
      kind: 'party',
      action: 'remove',
      targetId: null,
      previousTargetId: prevPartyId,
    });
  }

  const projectId = normalizeWrapupUuid(input.projectId);
  const syncedProjectId = normalizeWrapupUuid(input.syncedProjectId);
  const initialProjectId = normalizeWrapupUuid(input.initialProjectId);
  const prevProjectId = reconciled ? syncedProjectId : (syncedProjectId ?? initialProjectId);

  if (projectId) {
    const alreadySynced = reconciled ? projectId === prevProjectId : projectId === syncedProjectId;
    if (!alreadySynced) {
      pending.push({
        kind: 'project',
        action: prevProjectId && prevProjectId !== projectId ? 'replace' : 'add',
        targetId: projectId,
        previousTargetId: prevProjectId,
      });
    }
  } else if (prevProjectId) {
    pending.push({
      kind: 'project',
      action: 'remove',
      targetId: null,
      previousTargetId: prevProjectId,
    });
  }

  return pending;
}

function fitsZaloBudget(text: string): boolean {
  return text.length <= WRAPUP_ZALO_MAX_CHARS && countWrapupCodePoints(text) <= WRAPUP_ZALO_MAX_CHARS;
}

export function buildPostRecordFollowupDraft(
  input: BuildFollowupDraftInput,
): BuiltPostRecordFollowupDraft {
  const { locale, channel } = input;
  const allCategories = new Set<WrapupPiiCategory>();
  let totalRedactions = 0;

  const absorb = (res: WrapupPiiScrubResult): string => {
    for (const c of res.categories) allCategories.add(c);
    totalRedactions += res.redactionCount;
    return res.text;
  };

  const fallbackTitle = locale === 'en' ? 'Meeting' : 'Cuộc họp';
  const cleanTitle =
    absorb(scrubWrapupPiiLine(input.title, locale, WRAPUP_TITLE_MAX_CHARS)) || fallbackTitle;
  const cleanCustomer = input.customerName
    ? absorb(scrubWrapupPiiLine(input.customerName, locale, WRAPUP_TARGET_LABEL_MAX_CHARS))
    : '';
  const cleanProject = input.projectName
    ? absorb(scrubWrapupPiiLine(input.projectName, locale, WRAPUP_TARGET_LABEL_MAX_CHARS))
    : '';
  const cleanNextStep = input.nextStepText
    ? absorb(scrubWrapupPiiLine(input.nextStepText, locale, WRAPUP_NEXT_STEP_MAX_CHARS))
    : '';

  const excludedSet = new Set<string>(sanitizeExcludedNoteIds(input.excludedNoteIds));
  const checkedNotes: Array<{ timestampLabel: string; text: string }> = [];
  for (const note of input.notes) {
    if (excludedSet.has(note.id)) continue;
    const scrubbedNoteText = absorb(scrubWrapupPiiLine(note.text, locale, WRAPUP_NOTE_TEXT_MAX_CHARS));
    if (scrubbedNoteText.length > 0) {
      checkedNotes.push({
        timestampLabel: note.timestampLabel,
        text: scrubbedNoteText,
      });
    }
  }

  const durationText =
    typeof input.lengthSeconds === 'number' &&
    Number.isFinite(input.lengthSeconds) &&
    input.lengthSeconds > 0
      ? formatRecordingClock(Math.round(input.lengthSeconds) * 1000)
      : null;

  const contextParts: string[] = [];
  if (cleanCustomer) {
    contextParts.push(
      locale === 'en' ? `Customer: ${cleanCustomer}` : `Khách hàng: ${cleanCustomer}`,
    );
  }
  if (cleanProject) {
    contextParts.push(locale === 'en' ? `Project: ${cleanProject}` : `Dự án: ${cleanProject}`);
  }
  if (durationText) {
    contextParts.push(
      locale === 'en' ? `Duration: ${durationText}` : `Thời lượng: ${durationText}`,
    );
  }

  if (channel === 'zalo') {
    const headerLines: string[] = [
      locale === 'en'
        ? `Thank you for joining "${cleanTitle}".`
        : `Cảm ơn anh/chị đã tham gia cuộc họp "${cleanTitle}".`,
    ];
    if (contextParts.length > 0) {
      headerLines.push(contextParts.join(' · '));
    }

    // Reserve space for the next step and closing first so long notes never truncate them.
    const footerLines: string[] = [];
    if (cleanNextStep) {
      footerLines.push('');
      footerLines.push(
        locale === 'en' ? `Next step: ${cleanNextStep}` : `Bước tiếp theo: ${cleanNextStep}`,
      );
    }
    footerLines.push('');
    footerLines.push(
      locale === 'en'
        ? 'Please reply if anything needs adjustment.'
        : 'Anh/chị phản hồi giúp nếu cần bổ sung hoặc điều chỉnh nhé.',
    );

    const assembleZalo = (keptNoteLines: string[], omittedCount: number): string => {
      const parts: string[] = [...headerLines];
      if (keptNoteLines.length > 0) {
        parts.push('');
        parts.push(locale === 'en' ? 'Key points noted:' : 'Các điểm đã ghi nhận:');
        parts.push(...keptNoteLines);
        if (omittedCount > 0) {
          parts.push(
            locale === 'en'
              ? `... (+${omittedCount} more note(s) omitted to fit Zalo limit)`
              : `... (+${omittedCount} ghi chú khác đã rút gọn theo giới hạn Zalo)`,
          );
        }
      }
      parts.push(...footerLines);
      return parts.join('\n').trim();
    };

    const allNoteLines = checkedNotes.map((note) => `- ${note.timestampLabel} ${note.text}`);
    const fullCandidate = assembleZalo(allNoteLines, 0);

    if (fitsZaloBudget(fullCandidate)) {
      return {
        channel: 'zalo',
        shareTitle: cleanTitle,
        subject: null,
        body: fullCandidate,
        shareText: fullCandidate,
        charCount: countWrapupCodePoints(fullCandidate),
        clamped: false,
        piiScrubbed: totalRedactions > 0,
        scrubbedCategories: WRAPUP_PII_CATEGORIES.filter((c) => allCategories.has(c)),
        redactionCount: totalRedactions,
        includedNotesCount: checkedNotes.length,
      };
    }

    // Whole-note trimming while preserving next step and closing.
    const keptLines: string[] = [];
    for (let i = 0; i < allNoteLines.length; i += 1) {
      const nextKept = [...keptLines, allNoteLines[i]!];
      const remainingOmitted = allNoteLines.length - nextKept.length;
      const candidate = assembleZalo(nextKept, remainingOmitted);
      if (fitsZaloBudget(candidate)) {
        keptLines.push(allNoteLines[i]!);
      } else {
        break;
      }
    }

    const omittedCount = allNoteLines.length - keptLines.length;
    let body = assembleZalo(keptLines, omittedCount);
    if (!fitsZaloBudget(body) && keptLines.length > 0) {
      // Drop the omission marker if needed while keeping keptLines + footer intact.
      const withoutOmissionMarker = assembleZalo(keptLines, 0);
      if (fitsZaloBudget(withoutOmissionMarker)) {
        body = withoutOmissionMarker;
      }
    }
    let includedNotesCount = keptLines.length;
    if (!fitsZaloBudget(body)) {
      const withoutNotes = assembleZalo([], 0);
      includedNotesCount = 0;
      body = fitsZaloBudget(withoutNotes)
        ? withoutNotes
        : `${truncateWrapupSafe(withoutNotes, WRAPUP_ZALO_MAX_CHARS - 3).trimEnd()}...`;
    }

    return {
      channel: 'zalo',
      shareTitle: cleanTitle,
      subject: null,
      body,
      shareText: body,
      charCount: countWrapupCodePoints(body),
      clamped: true,
      piiScrubbed: totalRedactions > 0,
      scrubbedCategories: WRAPUP_PII_CATEGORIES.filter((c) => allCategories.has(c)),
      redactionCount: totalRedactions,
      includedNotesCount,
    };
  }

  // Email format
  const lines: string[] = [];
  const rawSubject =
    locale === 'en'
      ? `Thank you & follow-up notes: ${cleanTitle}`
      : `Cảm ơn & tóm tắt sau cuộc họp: ${cleanTitle}`;
  const subject =
    rawSubject.length > WRAPUP_EMAIL_SUBJECT_MAX_CHARS
      ? `${truncateWrapupSafe(rawSubject, WRAPUP_EMAIL_SUBJECT_MAX_CHARS - 3).trimEnd()}...`
      : rawSubject;

  lines.push(
    locale === 'en'
      ? cleanCustomer
        ? `Hi ${cleanCustomer} team,`
        : 'Hi,'
      : cleanCustomer
        ? `Kính gửi anh/chị ${cleanCustomer},`
        : 'Kính gửi anh/chị,',
  );
  lines.push('');
  lines.push(
    locale === 'en'
      ? `Thank you for your time in "${cleanTitle}". Here is a quick wrap-up of what we noted:`
      : `Cảm ơn anh/chị đã dành thời gian trao đổi trong cuộc họp "${cleanTitle}". Dưới đây là phần tóm tắt nhanh các nội dung đã ghi nhận:`,
  );
  if (contextParts.length > 0) {
    lines.push(contextParts.join(' · '));
  }
  if (checkedNotes.length > 0) {
    lines.push('');
    lines.push(locale === 'en' ? 'Captured notes:' : 'Nội dung chính đã ghi nhận:');
    for (const note of checkedNotes) {
      lines.push(`- ${note.timestampLabel} ${note.text}`);
    }
  }
  if (cleanNextStep) {
    lines.push('');
    lines.push(
      locale === 'en' ? `Next step: ${cleanNextStep}` : `Bước tiếp theo: ${cleanNextStep}`,
    );
  }
  lines.push('');
  lines.push(
    locale === 'en'
      ? 'Please let us know if you would like to adjust any point.\n\nBest regards,'
      : 'Rất mong nhận phản hồi của anh/chị nếu có nội dung cần điều chỉnh.\n\nTrân trọng,',
  );

  const body = lines.join('\n').trim();
  const shareText =
    locale === 'en' ? `Subject: ${subject}\n\n${body}` : `Tiêu đề: ${subject}\n\n${body}`;
  return {
    channel: 'email',
    shareTitle: subject,
    subject,
    body,
    shareText,
    charCount: countWrapupCodePoints(shareText),
    clamped: false,
    piiScrubbed: totalRedactions > 0,
    scrubbedCategories: WRAPUP_PII_CATEGORIES.filter((c) => allCategories.has(c)),
    redactionCount: totalRedactions,
    includedNotesCount: checkedNotes.length,
  };
}

export function wrapupPiiCategoryLabel(category: WrapupPiiCategory, locale: Locale): string {
  if (locale === 'en') {
    switch (category) {
      case 'email':
        return 'Email';
      case 'phone':
        return 'Phone';
      case 'cccd':
        return 'ID number';
      case 'mst':
        return 'Tax ID';
      case 'bank_account':
        return 'Bank account';
      case 'url':
        return 'URL';
      case 'uuid':
        return 'Internal ID';
      case 'invisible':
        return 'Hidden characters';
    }
  }
  switch (category) {
    case 'email':
      return 'Email';
    case 'phone':
      return 'SĐT';
    case 'cccd':
      return 'CCCD/CMND';
    case 'mst':
      return 'MST';
    case 'bank_account':
      return 'Số tài khoản';
    case 'url':
      return 'Liên kết';
    case 'uuid':
      return 'Mã nội bộ';
    case 'invisible':
      return 'Ký tự ẩn';
  }
}
