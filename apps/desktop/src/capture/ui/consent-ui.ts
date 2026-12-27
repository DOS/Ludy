// SPDX-License-Identifier: AGPL-3.0-only
// Consent window DOM controller (ludy-desktop://ui/consent.html). Talks strictly via preload bridge with zero network/token access.
import type { BuiltInSummaryTemplate, MeetingLanguage, MeetingVisibility } from '../consent.ts';

interface OfferedWindowView {
  hwnd: string;
  pid: number;
  client: string;
  appName: string;
  title: string;
}

interface AgendaEventView {
  id?: string;
  title: string;
  startsAt: string;
  endsAt: string;
  joinHost: string | null;
}

interface LinkTargetOptionView {
  id: string;
  name: string;
}

export interface ConsentViewState {
  busy: boolean;
  error: string | null;
  systemFallbackRequired: boolean;
  windows: readonly OfferedWindowView[];
  agendaEnabled: boolean;
  agendaEvents: readonly AgendaEventView[];
  /** The one event the window may ASK about; never attached without the person's answer. */
  suggestedEventId?: string | null;
  /** Optional event preselected when launched from Home's upcoming list (still requires explicit consent). */
  preselectedEventId?: string | null;
  /** Optional detected active-call PID preselected when launched from a detected-meeting quick-start (#12818). */
  preselectedPid?: number | null;
  /** Optional sanitized detected call label for banner feedback in Consent (#12818). */
  detectedMeetingLabel?: string | null;
  /** Set when the server refused the chosen event: the drop-down goes back to none. */
  clearEventSelection?: boolean;
  /** Optional active projects and recently linked customers (#8723). */
  linkTargets?: {
    projects: readonly LinkTargetOptionView[];
    parties: readonly LinkTargetOptionView[];
  };
  /** Set when the server refused the selected project/customer: pickers reset to none. */
  clearLinkSelection?: boolean;
  strictConsentPolicy?: boolean;
  macAudioSettingsAvailable?: boolean;
  summaryTemplate?: BuiltInSummaryTemplate;
  noticeVersion: string;
  noticeText: { vi: string; en: string };
}

type ConsentView = ConsentViewState & { strictConsentPolicy?: boolean };

interface DesktopBridge {
  consentInit(): Promise<ConsentView>;
  consentRefreshWindows(): Promise<OfferedWindowView[]>;
  consentRefreshAgenda(): Promise<{ events: AgendaEventView[]; suggestedId: string | null }>;
  consentRefreshLinkTargets?: () => Promise<{ projects: LinkTargetOptionView[]; parties: LinkTargetOptionView[] }>;
  consentCopyNotice(language: 'vi' | 'en'): Promise<void>;
  consentStart(draft: Record<string, unknown>): Promise<{ ok: boolean; error?: string; systemFallbackRequired?: boolean; macAudioSettingsAvailable?: boolean }>;
  consentCancel(): Promise<void>;
  openMacAudioSettings?: () => Promise<void>;
  onConsentState(cb: (state: ConsentView) => void): () => void;
}

/** Methods a strict org accepts: written notice only, never `told_at_start` (#9907). */
const WRITTEN_CONSENT_METHODS = ['in_call_chat', 'in_invite', 'in_writing'] as const;
/** What a standard (default) org sends on a 1-click start: the Terms of Service cover the participant notice (#9907). */
export const STANDARD_CONSENT_METHOD = 'told_at_start';
const BUILT_IN_SUMMARY_TEMPLATES = ['general', 'briefing', 'customer', 'supplier', 'one_on_one'] as const;
const DEFAULT_SUMMARY_TEMPLATE: BuiltInSummaryTemplate = 'general';
const ALLOWED_MEETING_LANGUAGES = ['vi', 'en'] as const;
const DEFAULT_MEETING_LANGUAGE: MeetingLanguage = 'vi';
const ALLOWED_MEETING_VISIBILITIES = ['attendees', 'org'] as const;
const DEFAULT_MEETING_VISIBILITY: MeetingVisibility = 'attendees';
const TITLE_REQUIRED_ERROR = 'Vui lòng nhập tên cuộc họp trước khi ghi.';
const SYSTEM_FALLBACK_REQUIRED_ERROR =
  'Vui lòng đánh dấu xác nhận ghi toàn bộ âm thanh máy tính (hoặc chọn Ghi âm trực tiếp).';
const REFRESH_PARTIAL_ERROR =
  'Không thể làm mới toàn bộ danh sách lúc này; các mục đã tải vẫn được giữ nguyên.';
const INIT_FAILED_ERROR =
  'Không thể tải trạng thái cửa sổ ghi âm, hãy bấm Làm mới hoặc thử lại.';
const MAC_SETTINGS_OPEN_ERROR =
  'Không thể mở Cài đặt âm thanh macOS. Hãy mở thủ công trong Cài đặt hệ thống > Quyền riêng tư & Bảo mật.';
const CONSENT_TITLE_MAX_CHARS = 200;
const CONSENT_OPTION_NAME_MAX_CHARS = 80;
const CONSENT_ERROR_MAX_CHARS = 400;
const CONSENT_NOTICE_MAX_CHARS = 4000;
const CONSENT_JOIN_URL_MAX_CHARS = 2048;
export const MAX_CONSENT_WINDOWS = 64;
export const MAX_CONSENT_AGENDA_EVENTS = 100;
export const MAX_CONSENT_LINK_TARGETS = 200;
const ISO_TIMESTAMP_MAX_CHARS = 64;
const MINUTE_MS = 60_000;
const IMMINENT_BEFORE_MS = 5 * 60_000;
const MAX_COUNTDOWN_UPCOMING_MS = 7 * 24 * 60 * MINUTE_MS;
const CONTROL_WHITESPACE_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/g;
const NOTICE_LINEBREAK_RE = /\r\n|\r|\u0085|\u2028|\u2029/g;
const NOTICE_TAB_RE = /[\t\v\f]+/g;
const CONTROL_AND_BIDI_RE =
  /(?:[\p{Cc}\p{Cf}\u00AD\u061C\u115F\u1160\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\u2800\u3164\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\u034F|\u17B4|\u17B5)+/gu;
const JOIN_URL_DISALLOWED_RE =
  /[\s\p{Cc}\p{Cf}\p{Cs}\u00AD\u061C\u115F\u1160\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\u2800\u3164\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\u034F|\u17B4|\u17B5/u;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2}):?(\d{2}))$/;

type OwnPropertyRead =
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: false; readonly present: false; readonly value: undefined };

const graphemeSegmenter: Intl.Segmenter | null = (() => {
  try {
    return typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
      : null;
  } catch {
    return null;
  }
})();

const activeDisposersByWindow = new WeakMap<object, () => void>();
const activeDisposersByDocument = new WeakMap<object, () => void>();

const GENERIC_WINDOW_TITLES: ReadonlySet<string> = new Set([
  'zoom',
  'zoom workplace',
  'zoom meeting',
  'microsoft teams',
  'teams',
  'zalo',
  'zalo pc',
  'slack',
  'meeting',
  'huddle',
]);

const KNOWN_APP_TITLE_LABELS = [
  'Zoom Workplace',
  'Zoom Meeting',
  'Zoom',
  'Microsoft Teams',
  'Teams',
  'Zalo PC',
  'Zalo',
  'Slack',
] as const;

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripLoneSurrogates(raw: string): string {
  let out = '';
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      if (i > start) out += raw.slice(start, i);
      start = i + 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      if (i > start) out += raw.slice(start, i);
      start = i + 1;
    }
  }
  if (start === 0) return raw;
  return start < raw.length ? out + raw.slice(start) : out;
}

function countCodePoints(raw: string): number {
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

function capCodePoints(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0 || text.length === 0) return '';
  const limit = Math.floor(maxChars);
  let count = 0;
  let endIndex = 0;
  while (endIndex < text.length && count < limit) {
    const code = text.charCodeAt(endIndex);
    if (code >= 0xd800 && code <= 0xdbff && endIndex + 1 < text.length) {
      const next = text.charCodeAt(endIndex + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        endIndex += 2;
        count += 1;
        continue;
      }
    }
    endIndex += 1;
    count += 1;
  }
  return endIndex >= text.length ? text : text.slice(0, endIndex);
}

function capGraphemes(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0 || text.length === 0) return '';
  const limit = Math.floor(maxChars);
  if (!graphemeSegmenter) {
    return capCodePoints(text, limit);
  }
  try {
    let usedCodePoints = 0;
    let endIndex = 0;
    for (const seg of graphemeSegmenter.segment(text)) {
      const segCodePoints = countCodePoints(seg.segment);
      if (usedCodePoints + segCodePoints > limit) {
        break;
      }
      usedCodePoints += segCodePoints;
      endIndex = seg.index + seg.segment.length;
      if (usedCodePoints >= limit) {
        break;
      }
    }
    return endIndex >= text.length ? text : text.slice(0, endIndex);
  } catch {
    return capCodePoints(text, limit);
  }
}

function trimAsciiSpaces(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) === 0x20) start += 1;
  while (end > start && raw.charCodeAt(end - 1) === 0x20) end -= 1;
  return start === 0 && end === raw.length ? raw : raw.slice(start, end);
}

function cleanMultilineNotice(raw: string): string {
  const cleaned = stripLoneSurrogates(raw)
    .replace(NOTICE_LINEBREAK_RE, '\n')
    .split('\n')
    .map((line) => line.replace(NOTICE_TAB_RE, ' ').replace(CONTROL_AND_BIDI_RE, '').normalize('NFC'))
    .join('\n');
  return capGraphemes(cleaned, CONSENT_NOTICE_MAX_CHARS);
}

function parseStrictIsoMs(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > ISO_TIMESTAMP_MAX_CHARS) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  const ms = match[7] === undefined ? 0 : Number(match[7].slice(0, 3).padEnd(3, '0'));
  const baseUtcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  if (!Number.isFinite(baseUtcMs)) return null;
  const check = new Date(baseUtcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }

  let offsetMs = 0;
  if (match[8] !== undefined && match[9] !== undefined && match[10] !== undefined) {
    const tzHour = Number(match[9]);
    const tzMinute = Number(match[10]);
    if (tzHour > 23 || tzMinute > 59) return null;
    const sign = match[8] === '+' ? 1 : -1;
    offsetMs = sign * (tzHour * 60 + tzMinute) * MINUTE_MS;
  }

  const utcMs = baseUtcMs - offsetMs;
  return Number.isFinite(utcMs) ? utcMs : null;
}

export function formatConsentClock(iso: string): string {
  const ms = parseStrictIsoMs(iso);
  if (ms === null) return '';
  const d = new Date(ms);
  try {
    const formatted = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (typeof formatted === 'string' && formatted.trim().length > 0) {
      return formatted;
    }
  } catch {
    // Fall back to deterministic local HH:mm if locale formatting fails.
  }
  return `${twoDigits(d.getHours())}:${twoDigits(d.getMinutes())}`;
}

/**
 * Strips generic app-name suffixes/prefixes from a detected meeting window title so users can fill
 * a clean meeting title in 1 click without importing any runtime module (#9717).
 */
export function cleanOfferedWindowTitle(
  win: Pick<OfferedWindowView, 'appName' | 'title'> | null | undefined,
): string | null {
  if (!isRecord(win)) return null;
  const titleRead = readOwnSafe(win, 'title');
  if (!titleRead.ok || !titleRead.present || typeof titleRead.value !== 'string') return null;
  let cleaned = cleanSingleLine(titleRead.value);
  if (!cleaned) return null;

  const appLabels = new Set<string>(KNOWN_APP_TITLE_LABELS);
  const appNameRead = readOwnSafe(win, 'appName');
  const sanitizedAppName =
    appNameRead.ok && appNameRead.present && typeof appNameRead.value === 'string'
      ? cleanSingleLine(appNameRead.value, CONSENT_TITLE_MAX_CHARS)
      : '';
  if (sanitizedAppName.length > 0) {
    appLabels.add(sanitizedAppName);
  }
  const sortedLabels = [...appLabels].sort((a, b) => b.length - a.length);

  for (let pass = 0; pass < 2; pass += 1) {
    let changed = false;
    for (const label of sortedLabels) {
      const escaped = escapeRegExp(label);
      const suffixRe = new RegExp(`\\s*(?:-|\\u2013|\\||:)\\s*${escaped}$`, 'i');
      const prefixRe = new RegExp(`^${escaped}\\s*(?:-|\\u2013|\\||:)\\s*`, 'i');
      const withoutSuffix = cleaned.replace(suffixRe, '').trim();
      if (withoutSuffix !== cleaned) {
        cleaned = withoutSuffix;
        changed = true;
      }
      const withoutPrefix = cleaned.replace(prefixRe, '').trim();
      if (withoutPrefix !== cleaned) {
        cleaned = withoutPrefix;
        changed = true;
      }
    }
    if (!changed) break;
  }

  cleaned = capGraphemes(cleaned, CONSENT_TITLE_MAX_CHARS).trim();
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (GENERIC_WINDOW_TITLES.has(lower)) return null;
  if (sanitizedAppName.length > 0 && lower === sanitizedAppName.toLowerCase()) return null;
  return cleaned;
}

/**
 * Formats a deterministic countdown label for Consent's upcoming agenda suggestion & dropdown items
 * (mirrors home-model.ts without adding any runtime import under ludy-desktop://ui/, #9717).
 */
export function formatConsentAgendaCountdown(
  startsAt: string,
  endsAt: string,
  nowMs: number = Date.now(),
): { readonly kind: 'in-progress' | 'imminent' | 'upcoming'; readonly label: string } | null {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return null;
  const startsAtMs = parseStrictIsoMs(startsAt);
  if (startsAtMs === null) return null;
  const endsAtMs = parseStrictIsoMs(endsAt);
  const hasValidEnd = endsAtMs !== null && endsAtMs > startsAtMs;

  if (nowMs >= startsAtMs) {
    if (hasValidEnd && nowMs < endsAtMs) {
      return { kind: 'in-progress', label: 'Đang diễn ra' };
    }
    return null;
  }

  const deltaMs = startsAtMs - nowMs;
  if (deltaMs > MAX_COUNTDOWN_UPCOMING_MS) {
    return null;
  }
  if (deltaMs < MINUTE_MS) {
    return { kind: 'imminent', label: 'Sắp bắt đầu' };
  }

  const minutes = Math.ceil(deltaMs / MINUTE_MS);
  const label =
    minutes < 60
      ? `Còn ${minutes} phút`
      : minutes % 60 === 0
        ? `Còn ${Math.floor(minutes / 60)} giờ`
        : `Còn ${Math.floor(minutes / 60)} giờ ${minutes % 60} phút`;

  if (deltaMs <= IMMINENT_BEFORE_MS) {
    return { kind: 'imminent', label };
  }
  return { kind: 'upcoming', label };
}

/**
 * Reports the single remaining required prerequisite blocking #submit-btn before recording starts (#9717).
 * Order matches the form's top-to-bottom validation rules cleanly with zero AI calls.
 */
export function consentStartBlocker(input: {
  title: string;
  joinUrl?: string;
  consentMethod: string;
  consentAgreed: boolean;
  strictConsentPolicy?: boolean;
  systemFallbackRequired?: boolean;
  fallbackConfirmed?: boolean;
  isMicOnly?: boolean;
}): {
  readonly kind: 'title' | 'joinUrl' | 'consentMethod' | 'consentAgreed' | 'systemFallback';
  readonly message: string;
} | null {
  if (!isRecord(input)) {
    return {
      kind: 'title',
      message: 'Còn thiếu: nhập tên cuộc họp trước khi bắt đầu ghi.',
    };
  }
  const titleRead = readOwnSafe(input, 'title');
  const rawTitle = titleRead.ok && titleRead.present && typeof titleRead.value === 'string' ? titleRead.value : '';
  if (cleanSingleLine(rawTitle).length === 0) {
    return {
      kind: 'title',
      message: 'Còn thiếu: nhập tên cuộc họp trước khi bắt đầu ghi.',
    };
  }
  const joinUrlRead = readOwnSafe(input, 'joinUrl');
  if (!joinUrlRead.ok) {
    return {
      kind: 'joinUrl',
      message: 'Còn thiếu: liên kết cuộc họp phải bắt đầu bằng https:// hoặc để trống.',
    };
  }
  const rawJoinUrl =
    joinUrlRead.present && typeof joinUrlRead.value === 'string' ? trimAsciiSpaces(joinUrlRead.value) : '';
  if (
    (joinUrlRead.present &&
      joinUrlRead.value !== undefined &&
      joinUrlRead.value !== null &&
      typeof joinUrlRead.value !== 'string') ||
    (rawJoinUrl.length > 0 && !isValidHttpsJoinUrl(rawJoinUrl))
  ) {
    return {
      kind: 'joinUrl',
      message: 'Còn thiếu: liên kết cuộc họp phải bắt đầu bằng https:// hoặc để trống.',
    };
  }
  // Standard org policy (the default, 2026-12-18 owner decision, #9907): the Terms of Service cover the notice, so the
  // hidden method picker and checkbox never block a 1-click start. Only a strict org (known after the server's
  // fail-closed 422 CONSENT_METHOD_NOT_ALLOWED) needs a written method and an explicit confirmation.
  const strictRead = readOwnSafe(input, 'strictConsentPolicy');
  const strictPolicy =
    !strictRead.ok || (strictRead.present && strictRead.value !== undefined && strictRead.value !== false);
  if (strictPolicy) {
    const methodRead = readOwnSafe(input, 'consentMethod');
    const method = methodRead.ok && methodRead.present && typeof methodRead.value === 'string' ? methodRead.value : '';
    if (!(WRITTEN_CONSENT_METHODS as readonly string[]).includes(method)) {
      return {
        kind: 'consentMethod',
        message: 'Còn thiếu: chọn cách báo trước bằng khung chat, thư mời hoặc văn bản.',
      };
    }
    const agreedRead = readOwnSafe(input, 'consentAgreed');
    if (!agreedRead.ok || !agreedRead.present || agreedRead.value !== true) {
      return {
        kind: 'consentAgreed',
        message: 'Còn thiếu: đánh dấu xác nhận đã thông báo và người tham gia đồng ý ghi âm.',
      };
    }
  }
  const fallbackReqRead = readOwnSafe(input, 'systemFallbackRequired');
  const fallbackRequired =
    !fallbackReqRead.ok ||
    (fallbackReqRead.present && fallbackReqRead.value !== undefined && fallbackReqRead.value !== false);
  if (fallbackRequired) {
    const micOnlyRead = readOwnSafe(input, 'isMicOnly');
    const isMicOnly = micOnlyRead.ok && micOnlyRead.present && micOnlyRead.value === true;
    const fallbackConfirmedRead = readOwnSafe(input, 'fallbackConfirmed');
    const fallbackConfirmed =
      fallbackConfirmedRead.ok && fallbackConfirmedRead.present && fallbackConfirmedRead.value === true;
    if (!isMicOnly && !fallbackConfirmed) {
      return {
        kind: 'systemFallback',
        message: 'Còn thiếu: đánh dấu xác nhận ghi toàn bộ âm thanh máy tính (hoặc chọn Ghi âm trực tiếp).',
      };
    }
  }
  return null;
}

export const QUICK_TITLE_COPY: Record<MeetingLanguage, { label: string; ariaLabel: string }> = {
  vi: {
    label: 'Điền nhanh theo giờ',
    ariaLabel: 'Điền nhanh theo giờ cho tên cuộc họp',
  },
  en: {
    label: 'Use current time',
    ariaLabel: 'Use current time for meeting title',
  },
};

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}

/** Formats local `HH:mm DD/MM` timestamp matching Chrome Extension's `formatMeetingStamp` (#9486). */
export function formatMeetingStamp(now: Date = new Date()): string {
  const valid = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  return `${twoDigits(valid.getHours())}:${twoDigits(valid.getMinutes())} ${twoDigits(valid.getDate())}/${twoDigits(valid.getMonth() + 1)}`;
}

/** Formats a deterministic localized quick meeting title (`vi`/`en`) with zero AI calls (#9486). */
export function quickMeetingTitle(now: Date = new Date(), lang: MeetingLanguage = DEFAULT_MEETING_LANGUAGE): string {
  const stamp = formatMeetingStamp(now);
  return normalizeMeetingLanguage(lang) === 'en' ? `Meeting ${stamp}` : `Cuộc họp ${stamp}`;
}

/** Resolves `vi` or `en` for quick title generation from meeting language radios or document lang (#9486). */
export function resolveQuickTitleLanguage(options?: {
  meetingLangEnChecked?: boolean;
  meetingLangViChecked?: boolean;
  documentLang?: string | null;
}): MeetingLanguage {
  const enRead = readOwnSafe(options, 'meetingLangEnChecked');
  if (enRead.ok && enRead.present && Boolean(enRead.value)) return 'en';
  const viRead = readOwnSafe(options, 'meetingLangViChecked');
  if (viRead.ok && viRead.present && Boolean(viRead.value)) return 'vi';
  const docLangRead = readOwnSafe(options, 'documentLang');
  const docLang = docLangRead.ok && docLangRead.present && typeof docLangRead.value === 'string' ? docLangRead.value.trim() : '';
  if (docLang && /^en(-|_|$)/i.test(docLang)) return 'en';
  return DEFAULT_MEETING_LANGUAGE;
}

function normalizeSummaryTemplate(raw: unknown): BuiltInSummaryTemplate {
  return typeof raw === 'string' && (BUILT_IN_SUMMARY_TEMPLATES as readonly string[]).includes(raw)
    ? (raw as BuiltInSummaryTemplate)
    : DEFAULT_SUMMARY_TEMPLATE;
}

function normalizeMeetingLanguage(raw: unknown): MeetingLanguage {
  return typeof raw === 'string' && (ALLOWED_MEETING_LANGUAGES as readonly string[]).includes(raw)
    ? (raw as MeetingLanguage)
    : DEFAULT_MEETING_LANGUAGE;
}

function normalizeMeetingVisibility(raw: unknown): MeetingVisibility {
  return typeof raw === 'string' && (ALLOWED_MEETING_VISIBILITIES as readonly string[]).includes(raw)
    ? (raw as MeetingVisibility)
    : DEFAULT_MEETING_VISIBILITY;
}

export function isValidHttpsJoinUrl(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  if (raw.length === 0 || raw.length > CONSENT_JOIN_URL_MAX_CHARS) return false;
  if (JOIN_URL_DISALLOWED_RE.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname.length > 0 &&
      parsed.username === '' &&
      parsed.password === ''
    );
  } catch {
    return false;
  }
}

const SUMMARY_TEMPLATE_LABELS: Record<BuiltInSummaryTemplate, string> = {
  general: 'Tóm tắt chung',
  briefing: 'Họp giao ban',
  customer: 'Họp khách hàng',
  supplier: 'Họp với nhà cung cấp',
  one_on_one: 'Họp 1:1',
};

const MEETING_LANGUAGE_LABELS: Record<MeetingLanguage, string> = {
  vi: 'Tiếng Việt',
  en: 'English',
};

const MEETING_VISIBILITY_LABELS: Record<MeetingVisibility, string> = {
  attendees: 'Người dự họp',
  org: 'Toàn công ty',
};

export function cleanSingleLine(raw: string | null | undefined, maxChars?: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripLoneSurrogates(raw)
    .replace(CONTROL_WHITESPACE_RE, ' ')
    .replace(CONTROL_AND_BIDI_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned.length === 0) return '';
  if (maxChars !== undefined) {
    return capGraphemes(cleaned, maxChars).trim();
  }
  return cleaned;
}

function isArraySafe(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

function readOwnSafe(obj: unknown, key: string): OwnPropertyRead {
  if (!isRecord(obj)) {
    return { ok: false, present: false, value: undefined };
  }
  try {
    if (!Object.hasOwn(obj, key)) {
      return { ok: true, present: false, value: undefined };
    }
    return { ok: true, present: true, value: obj[key] };
  } catch {
    return { ok: false, present: false, value: undefined };
  }
}

function forEachArrayItemSafe(arr: unknown, visit: (item: unknown) => boolean | void): void {
  if (!isArraySafe(arr)) return;
  let len = 0;
  try {
    len = arr.length;
  } catch {
    return;
  }
  if (typeof len !== 'number' || !Number.isFinite(len) || len <= 0) return;
  const count = Math.floor(len);
  for (let i = 0; i < count; i += 1) {
    let item: unknown;
    try {
      if (!Object.hasOwn(arr, i)) continue;
      item = arr[i];
    } catch {
      continue;
    }
    if (visit(item) === false) break;
  }
}

function isValidConsentView(raw: unknown): raw is ConsentView {
  if (!isRecord(raw)) return false;
  const windowsRead = readOwnSafe(raw, 'windows');
  if (!windowsRead.ok || !windowsRead.present || !isArraySafe(windowsRead.value)) return false;
  const noticeRead = readOwnSafe(raw, 'noticeText');
  if (!noticeRead.ok || !noticeRead.present || !isRecord(noticeRead.value)) return false;
  const viRead = readOwnSafe(noticeRead.value, 'vi');
  const enRead = readOwnSafe(noticeRead.value, 'en');
  if (
    !viRead.ok ||
    !viRead.present ||
    typeof viRead.value !== 'string' ||
    !enRead.ok ||
    !enRead.present ||
    typeof enRead.value !== 'string'
  ) {
    return false;
  }
  return true;
}

function isValidPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0;
}

function parseTargetPid(chosen: string): number | undefined {
  if (!chosen.startsWith('pid:')) return undefined;
  const raw = chosen.slice(4);
  if (!/^[1-9]\d*$/.test(raw)) return undefined;
  const pid = Number(raw);
  return isValidPid(pid) ? pid : undefined;
}

function clearSelectOptions(select: HTMLSelectElement): void {
  if (typeof select.replaceChildren === 'function') {
    select.replaceChildren();
  } else {
    const opts: unknown = select.options;
    if (Array.isArray(opts)) {
      opts.length = 0;
    }
    select.textContent = '';
  }
  select.value = '';
}

/**
 * Formats the live collapsed options summary shown in Consent's <details class="template-disclosure"> summary (#9839).
 */
export function formatConsentOptionsSummary(input: {
  summaryTemplate: BuiltInSummaryTemplate | string;
  language: MeetingLanguage | string;
  visibility: MeetingVisibility | string;
  projectName?: string | null;
  partyName?: string | null;
}): string {
  const templateRead = readOwnSafe(input, 'summaryTemplate');
  const languageRead = readOwnSafe(input, 'language');
  const visibilityRead = readOwnSafe(input, 'visibility');
  const projectRead = readOwnSafe(input, 'projectName');
  const partyRead = readOwnSafe(input, 'partyName');
  const parts = [
    SUMMARY_TEMPLATE_LABELS[normalizeSummaryTemplate(templateRead.ok && templateRead.present ? templateRead.value : undefined)],
    MEETING_LANGUAGE_LABELS[normalizeMeetingLanguage(languageRead.ok && languageRead.present ? languageRead.value : undefined)],
    MEETING_VISIBILITY_LABELS[normalizeMeetingVisibility(visibilityRead.ok && visibilityRead.present ? visibilityRead.value : undefined)],
    cleanSingleLine(
      projectRead.ok && projectRead.present && typeof projectRead.value === 'string' ? projectRead.value : null,
      CONSENT_OPTION_NAME_MAX_CHARS,
    ),
    cleanSingleLine(
      partyRead.ok && partyRead.present && typeof partyRead.value === 'string' ? partyRead.value : null,
      CONSENT_OPTION_NAME_MAX_CHARS,
    ),
  ].filter((part) => part !== '');
  return parts.join(' · ');
}

function isImeComposing(ev: KeyboardEvent): boolean {
  return Boolean(ev.isComposing) || ev.keyCode === 229;
}

function callBridgePromise<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (err) {
    return Promise.reject(err);
  }
}

export const CONSENT_UI_ORIGIN = 'ludy-desktop://ui';

export function bootConsentUi(): () => void {
  const noop = () => undefined;
  if (typeof window === 'undefined' || typeof document === 'undefined') return noop;
  const win = window;
  const doc = document;
  const bridge = (win as unknown as { ludyDesktopBridge?: DesktopBridge }).ludyDesktopBridge;
  if (!bridge || typeof bridge !== 'object') return noop;

  const heading = doc.getElementById('heading');
  const form = doc.getElementById('consent-form') as HTMLFormElement | null;
  const detectedCallBanner = doc.getElementById('detected-call-banner');
  const windowSelect = doc.getElementById('window-select') as HTMLSelectElement | null;
  const agendaWrap = doc.getElementById('agenda-wrap');
  const agendaSelect = doc.getElementById('agenda-select') as HTMLSelectElement | null;
  const suggestBox = doc.getElementById('suggest-box');
  const suggestTitle = doc.getElementById('suggest-title');
  const suggestDetail = doc.getElementById('suggest-detail');
  const suggestYes = doc.getElementById('suggest-yes') as HTMLButtonElement | null;
  const suggestNo = doc.getElementById('suggest-no') as HTMLButtonElement | null;
  const agendaHint = doc.getElementById('agenda-hint');
  const titleInput = doc.getElementById('title-input') as HTMLInputElement | null;
  const quickTitleBtn = doc.getElementById('quick-title') as HTMLButtonElement | null;
  const windowTitleFillWrap = doc.getElementById('window-title-fill-wrap');
  const windowTitleFillBtn = doc.getElementById('window-title-fill') as HTMLButtonElement | null;
  const windowTitlePreview = doc.getElementById('window-title-preview');
  const summaryTemplateSelect = doc.getElementById('summary-template-select') as HTMLSelectElement | null;
  const optionsSummaryEl = doc.getElementById('consent-options-summary');
  const meetingLangVi = doc.getElementById('meeting-lang-vi') as HTMLInputElement | null;
  const meetingLangEn = doc.getElementById('meeting-lang-en') as HTMLInputElement | null;
  const meetingVisAttendees = doc.getElementById('meeting-vis-attendees') as HTMLInputElement | null;
  const meetingVisOrg = doc.getElementById('meeting-vis-org') as HTMLInputElement | null;
  const linkTargetsWrap = doc.getElementById('link-targets-wrap');
  const projectWrap = doc.getElementById('project-wrap');
  const projectSelect = doc.getElementById('project-select') as HTMLSelectElement | null;
  const partyWrap = doc.getElementById('party-wrap');
  const partySelect = doc.getElementById('party-select') as HTMLSelectElement | null;
  const joinUrlInput = doc.getElementById('join-url-input') as HTMLInputElement | null;
  const consentMethod = doc.getElementById('consent-method') as HTMLSelectElement | null;
  const noticeText = doc.getElementById('notice-text');
  const langToggle = doc.getElementById('lang-toggle') as HTMLButtonElement | null;
  const copyBtn = doc.getElementById('copy-notice') as HTMLButtonElement | null;
  const copyStatus = doc.getElementById('copy-status');
  const consentAgreed = doc.getElementById('consent-agreed') as HTMLInputElement | null;
  const consentStrictWrap = doc.getElementById('consent-strict-wrap') as HTMLElement | null;
  const liveNotes = doc.getElementById('live-notes') as HTMLInputElement | null;
  const fallbackBox = doc.getElementById('fallback-box');
  const fallbackText = doc.getElementById('fallback-text');
  const fallbackConfirm = doc.getElementById('fallback-confirm') as HTMLInputElement | null;
  const errorBox = doc.getElementById('error-box');
  const macSettingsBtn = doc.getElementById('mac-settings-btn') as HTMLButtonElement | null;
  const startReadinessHint = doc.getElementById('start-readiness-hint');
  const refreshBtn = doc.getElementById('refresh-btn') as HTMLButtonElement | null;
  const cancelBtn = doc.getElementById('cancel-btn') as HTMLButtonElement | null;
  const submitBtn = doc.getElementById('submit-btn') as HTMLButtonElement | null;

  if (
    !form ||
    !windowSelect ||
    !agendaWrap ||
    !agendaSelect ||
    !suggestBox ||
    !suggestTitle ||
    !suggestDetail ||
    !suggestYes ||
    !suggestNo ||
    !agendaHint ||
    !titleInput ||
    !joinUrlInput ||
    !consentMethod ||
    !noticeText ||
    !langToggle ||
    !copyBtn ||
    !copyStatus ||
    !consentAgreed ||
    !liveNotes ||
    !fallbackBox ||
    !fallbackText ||
    !fallbackConfirm ||
    !errorBox ||
    !refreshBtn ||
    !cancelBtn ||
    !submitBtn
  ) {
    return noop;
  }

  const winObj = win as unknown as object;
  const docObj = doc as unknown as object;
  const prevWinDispose = activeDisposersByWindow.get(winObj);
  if (prevWinDispose) {
    try {
      prevWinDispose();
    } catch {
      // Ignore teardown errors from any prior instance.
    }
  }
  const prevDocDispose = activeDisposersByDocument.get(docObj);
  if (prevDocDispose && prevDocDispose !== prevWinDispose) {
    try {
      prevDocDispose();
    } catch {
      // Ignore teardown errors from any prior instance.
    }
  }

  let disposed = false;
  let unsubscribeConsentState: (() => void) | null = null;
  let current: ConsentView | null = null;
  let noticeLang: 'vi' | 'en' = 'vi';
  let lastAudioSource = '';
  let appliedPreselectId: string | null = null;
  let appliedPreselectedPid: number | null = null;
  let lastAutoFilledTitle: string | null = null;
  let summaryTemplateUserChanged = false;
  let submitting = false;
  let submitSeq = 0;
  let cancelling = false;
  let cancelSeq = 0;
  let refreshSeq = 0;
  let refreshing = false;
  let copySeq = 0;
  let copying = false;
  let openingMacSettings = false;
  let macSettingsSeq = 0;
  let receivedPushedState = false;
  let strictRevealed = false;
  // Event ids the person already answered "Không phải" or "Đúng" for: the question is not asked again for them.
  const answeredSuggestions = new Set<string>();
  const priorDescribedBy = new WeakMap<HTMLElement, string | null>();

  const toldAtStartOption = Array.from(consentMethod.options ?? []).find((o) => o.value === 'told_at_start') ?? null;
  const errorBoxId =
    typeof errorBox.id === 'string' && errorBox.id.trim().length > 0 ? errorBox.id.trim() : 'error-box';

  const setFieldInvalid = (el: HTMLElement, invalid: boolean) => {
    if (invalid) {
      el.setAttribute?.('aria-invalid', 'true');
      const existing = typeof el.getAttribute === 'function' ? el.getAttribute('aria-describedby') : null;
      if (!priorDescribedBy.has(el)) {
        priorDescribedBy.set(el, existing);
      }
      const tokens = typeof existing === 'string' ? existing.trim().split(/\s+/).filter(Boolean) : [];
      if (!tokens.includes(errorBoxId)) {
        tokens.push(errorBoxId);
      }
      el.setAttribute?.('aria-describedby', tokens.join(' '));
    } else {
      el.removeAttribute?.('aria-invalid');
      if (priorDescribedBy.has(el)) {
        const prior = priorDescribedBy.get(el) ?? null;
        priorDescribedBy.delete(el);
        if (typeof prior === 'string' && prior.trim().length > 0) {
          el.setAttribute?.('aria-describedby', prior);
        } else {
          el.removeAttribute?.('aria-describedby');
        }
      }
    }
  };

  const clearValidationState = () => {
    setFieldInvalid(titleInput, false);
    setFieldInvalid(joinUrlInput, false);
    setFieldInvalid(consentMethod, false);
    setFieldInvalid(consentAgreed, false);
    setFieldInvalid(fallbackConfirm, false);
  };

  const showError = (msg: string | null) => {
    if (msg) {
      errorBox.textContent = msg;
      errorBox.classList.remove('hidden');
    } else {
      errorBox.textContent = '';
      errorBox.classList.add('hidden');
    }
  };

  const uiLang = resolveQuickTitleLanguage({ documentLang: doc.documentElement?.lang ?? null });
  if (quickTitleBtn) {
    const copy = QUICK_TITLE_COPY[uiLang];
    quickTitleBtn.textContent = copy.label;
    quickTitleBtn.setAttribute?.('aria-label', copy.ariaLabel);
  }

  const hideWithFocusRescue = (container: HTMLElement | null, preferredTarget?: HTMLElement | null) => {
    if (!container) return;
    let shouldRescue = false;
    try {
      const active = (doc as { activeElement?: unknown }).activeElement ?? null;
      if (active && typeof active === 'object') {
        shouldRescue =
          active === container ||
          (typeof container.contains === 'function' && container.contains(active as Node));
      }
    } catch {
      shouldRescue = false;
    }
    container.classList.add('hidden');
    if (!shouldRescue) return;
    const preferredDisabled =
      preferredTarget && 'disabled' in preferredTarget ? Boolean((preferredTarget as { disabled?: unknown }).disabled) : false;
    if (preferredTarget && typeof preferredTarget.focus === 'function' && !preferredDisabled) {
      preferredTarget.focus();
    } else if (typeof titleInput.focus === 'function' && !titleInput.disabled) {
      titleInput.focus();
    } else {
      heading?.focus?.();
    }
  };

  const renderNotice = () => {
    const noticeObjRead = readOwnSafe(current, 'noticeText');
    if (!noticeObjRead.ok || !noticeObjRead.present || !isRecord(noticeObjRead.value)) return;
    const textRead = readOwnSafe(noticeObjRead.value, noticeLang);
    const text = textRead.ok && textRead.present && typeof textRead.value === 'string' ? textRead.value : '';
    noticeText.textContent = cleanMultilineNotice(text);
    noticeText.setAttribute?.('lang', noticeLang);
    langToggle.textContent = noticeLang === 'vi' ? 'English' : 'Tiếng Việt';
  };

  const clockOf = (iso: string): string => formatConsentClock(iso);

  const chosenAgendaId = (): string | undefined => {
    const raw = agendaSelect.selectedOptions[0]?.dataset.agendaId;
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };

  const selectedOfferedWindow = (): OfferedWindowView | null => {
    if (!current) return null;
    const pid = parseTargetPid(windowSelect.value);
    if (pid === undefined) return null;
    const windowsRead = readOwnSafe(current, 'windows');
    if (!windowsRead.ok || !windowsRead.present) return null;
    let matched: OfferedWindowView | null = null;
    forEachArrayItemSafe(windowsRead.value, (w) => {
      const pidRead = readOwnSafe(w, 'pid');
      if (!pidRead.ok || !pidRead.present || !isValidPid(pidRead.value) || pidRead.value !== pid) return;
      const appNameRead = readOwnSafe(w, 'appName');
      const titleRead = readOwnSafe(w, 'title');
      if (!appNameRead.ok || !titleRead.ok) return;
      const rawAppName = appNameRead.present && typeof appNameRead.value === 'string' ? appNameRead.value : '';
      const rawTitle = titleRead.present && typeof titleRead.value === 'string' ? titleRead.value : '';
      const appName = cleanSingleLine(rawAppName, CONSENT_TITLE_MAX_CHARS);
      const title = cleanSingleLine(rawTitle, CONSENT_TITLE_MAX_CHARS);
      if (appName.length === 0 && title.length === 0) return;
      const hwndRead = readOwnSafe(w, 'hwnd');
      const clientRead = readOwnSafe(w, 'client');
      if (!hwndRead.ok || !clientRead.ok) return;
      matched = {
        hwnd: hwndRead.present && typeof hwndRead.value === 'string' ? hwndRead.value : '',
        pid: pidRead.value,
        client: clientRead.present && typeof clientRead.value === 'string' ? clientRead.value : '',
        appName: rawAppName,
        title: rawTitle,
      };
      return false;
    });
    return matched;
  };

  let pendingWindowTitle: string | null = null;

  const clearWindowTitleFill = () => {
    pendingWindowTitle = null;
    windowTitleFillBtn?.removeAttribute?.('aria-label');
    if (windowTitlePreview) windowTitlePreview.textContent = '';
    hideWithFocusRescue(windowTitleFillWrap);
  };

  const syncWindowTitleFill = () => {
    const cleaned = cleanOfferedWindowTitle(selectedOfferedWindow());
    const currentTitle = cleanSingleLine(titleInput.value);
    const differs = cleaned !== null && cleaned !== currentTitle;
    pendingWindowTitle = differs ? cleaned : null;
    if (!windowTitleFillWrap || !windowTitleFillBtn) return;
    if (pendingWindowTitle) {
      windowTitleFillBtn.textContent = 'Dùng tên cửa sổ họp';
      windowTitleFillBtn.setAttribute?.('aria-label', `Dùng tên cửa sổ họp: ${pendingWindowTitle}`);
      if (windowTitlePreview) windowTitlePreview.textContent = pendingWindowTitle;
      windowTitleFillWrap.classList.remove('hidden');
    } else {
      clearWindowTitleFill();
    }
  };

  const syncStartReadiness = () => {
    if (disposed) return;
    const unloaded = current === null;
    const busy = submitting || Boolean(current?.busy);
    const blocker = unloaded
      ? null
      : consentStartBlocker({
          title: titleInput.value,
          joinUrl: joinUrlInput.value,
          consentMethod: consentMethod.value,
          consentAgreed: consentAgreed.checked,
          strictConsentPolicy: Boolean(current?.strictConsentPolicy),
          systemFallbackRequired: Boolean(current?.systemFallbackRequired),
          fallbackConfirmed: fallbackConfirm.checked,
          isMicOnly: windowSelect.value === 'mic-only',
        });
    submitBtn.disabled = unloaded || busy || cancelling || blocker !== null;
    submitBtn.textContent = busy ? 'Đang chuẩn bị...' : 'Bắt đầu ghi âm';
    if (busy) {
      form.setAttribute?.('aria-busy', 'true');
      submitBtn.setAttribute?.('aria-busy', 'true');
    } else {
      form.removeAttribute?.('aria-busy');
      submitBtn.removeAttribute?.('aria-busy');
    }
    cancelBtn.disabled = busy || cancelling;
    refreshBtn.disabled = busy || cancelling || refreshing;
    langToggle.disabled = unloaded || busy || cancelling;
    copyBtn.disabled = unloaded || busy || cancelling || copying;
    if (quickTitleBtn) quickTitleBtn.disabled = busy || cancelling;
    if (windowTitleFillBtn) windowTitleFillBtn.disabled = busy || cancelling;
    suggestYes.disabled = busy || cancelling;
    suggestNo.disabled = busy || cancelling;
    if (!startReadinessHint) return;
    if (!unloaded && !busy && !cancelling && blocker) {
      if (startReadinessHint.textContent !== blocker.message) {
        startReadinessHint.textContent = blocker.message;
      }
      startReadinessHint.dataset.blocker = blocker.kind;
      startReadinessHint.classList.remove('hidden');
      submitBtn.setAttribute?.('aria-describedby', 'start-readiness-hint');
    } else {
      if (startReadinessHint.textContent !== '') {
        startReadinessHint.textContent = '';
      }
      delete startReadinessHint.dataset.blocker;
      startReadinessHint.classList.add('hidden');
      submitBtn.removeAttribute?.('aria-describedby');
    }
  };

  // Question block and hint under the drop-down. Nothing is attached here: only the drop-down value is ever sent.
  const renderSuggestion = (rescueTarget?: HTMLElement | null) => {
    const state = current;
    if (!state?.agendaEnabled) {
      suggestTitle.textContent = '';
      suggestDetail.textContent = '';
      hideWithFocusRescue(suggestBox, rescueTarget);
      agendaHint.classList.add('hidden');
      return;
    }
    const eventsRead = readOwnSafe(state, 'agendaEvents');
    const events = eventsRead.ok && eventsRead.present && isArraySafe(eventsRead.value) ? eventsRead.value : [];
    const nothingChosen = agendaSelect.value === '';
    const suggestedIdRead = readOwnSafe(state, 'suggestedEventId');
    const rawSuggestedId =
      suggestedIdRead.ok && suggestedIdRead.present && typeof suggestedIdRead.value === 'string'
        ? suggestedIdRead.value.trim()
        : '';
    const suggestedId = rawSuggestedId.length > 0 ? rawSuggestedId : null;
    const hasSuggestedOption =
      suggestedId !== null && Array.from(agendaSelect.options).some((o) => o.dataset.agendaId === suggestedId);
    let suggested: { title: string; startsAt: string; endsAt: string; joinHost: string } | undefined;
    if (hasSuggestedOption && suggestedId) {
      forEachArrayItemSafe(events, (e) => {
        const idRead = readOwnSafe(e, 'id');
        const titleRead = readOwnSafe(e, 'title');
        const startsAtRead = readOwnSafe(e, 'startsAt');
        const endsAtRead = readOwnSafe(e, 'endsAt');
        const joinHostRead = readOwnSafe(e, 'joinHost');
        if (!idRead.ok || !titleRead.ok || !startsAtRead.ok || !endsAtRead.ok || !joinHostRead.ok) return;
        if (!idRead.present || typeof idRead.value !== 'string' || idRead.value.trim() !== suggestedId) return;
        const cleanedTitle =
          titleRead.present && typeof titleRead.value === 'string'
            ? cleanSingleLine(titleRead.value, CONSENT_TITLE_MAX_CHARS)
            : '';
        if (cleanedTitle.length === 0) return;
        suggested = {
          title: cleanedTitle,
          startsAt: startsAtRead.present && typeof startsAtRead.value === 'string' ? startsAtRead.value : '',
          endsAt: endsAtRead.present && typeof endsAtRead.value === 'string' ? endsAtRead.value : '',
          joinHost:
            joinHostRead.present && typeof joinHostRead.value === 'string'
              ? cleanSingleLine(joinHostRead.value, CONSENT_OPTION_NAME_MAX_CHARS)
              : '',
        };
        return false;
      });
    }
    const ask = Boolean(suggested && suggestedId && nothingChosen && !answeredSuggestions.has(suggestedId));
    if (ask && suggested) {
      suggestTitle.textContent = suggested.title;
      const countdown = formatConsentAgendaCountdown(suggested.startsAt, suggested.endsAt);
      const startClock = clockOf(suggested.startsAt);
      const endClock = clockOf(suggested.endsAt);
      const timeRange =
        startClock && endClock
          ? `${startClock} đến ${endClock}`
          : startClock
            ? startClock
            : endClock
              ? `đến ${endClock}`
              : '';
      const baseDetail = [timeRange, suggested.joinHost].filter((part) => part !== '').join(', ');
      suggestDetail.textContent = countdown
        ? baseDetail
          ? `${baseDetail} · ${countdown.label}`
          : countdown.label
        : baseDetail;
      suggestBox.classList.remove('hidden');
    } else {
      hideWithFocusRescue(suggestBox, rescueTarget);
    }
    if (agendaSelect.options.length > 1 && nothingChosen && !ask) agendaHint.classList.remove('hidden');
    else agendaHint.classList.add('hidden');
  };

  const selectedMeetingLanguage = (): MeetingLanguage =>
    normalizeMeetingLanguage(meetingLangEn?.checked ? 'en' : meetingLangVi?.checked ? 'vi' : DEFAULT_MEETING_LANGUAGE);

  const selectedMeetingVisibility = (): MeetingVisibility =>
    normalizeMeetingVisibility(meetingVisOrg?.checked ? 'org' : meetingVisAttendees?.checked ? 'attendees' : DEFAULT_MEETING_VISIBILITY);

  const selectedLinkTargetName = (
    select: HTMLSelectElement | null,
    items: readonly LinkTargetOptionView[] | undefined,
  ): string | null => {
    if (!select) return null;
    const chosenId = select.value.trim();
    if (chosenId === '') return null;
    let matchedName: string | null = null;
    forEachArrayItemSafe(items, (item) => {
      const idRead = readOwnSafe(item, 'id');
      const nameRead = readOwnSafe(item, 'name');
      if (
        !idRead.ok ||
        !idRead.present ||
        typeof idRead.value !== 'string' ||
        !nameRead.ok ||
        !nameRead.present ||
        typeof nameRead.value !== 'string'
      ) {
        return;
      }
      if (idRead.value.trim() !== chosenId) return;
      const cleaned = cleanSingleLine(nameRead.value, CONSENT_OPTION_NAME_MAX_CHARS);
      if (cleaned.length > 0) {
        matchedName = cleaned;
        return false;
      }
    });
    if (matchedName !== null) return matchedName;
    const fromDomRaw = select.selectedOptions?.[0]?.textContent;
    const cleanedFromDom =
      typeof fromDomRaw === 'string' ? cleanSingleLine(fromDomRaw, CONSENT_OPTION_NAME_MAX_CHARS) : '';
    return cleanedFromDom.length > 0 && cleanedFromDom !== 'Không chọn' ? cleanedFromDom : null;
  };

  const syncOptionsSummary = () => {
    if (disposed || !optionsSummaryEl) return;
    const linkTargetsRead = readOwnSafe(current, 'linkTargets');
    const targetsObj = linkTargetsRead.ok && linkTargetsRead.present && isRecord(linkTargetsRead.value) ? linkTargetsRead.value : null;
    const projectsRead = targetsObj ? readOwnSafe(targetsObj, 'projects') : null;
    const partiesRead = targetsObj ? readOwnSafe(targetsObj, 'parties') : null;
    const summaryText = formatConsentOptionsSummary({
      summaryTemplate: summaryTemplateSelect ? summaryTemplateSelect.value : DEFAULT_SUMMARY_TEMPLATE,
      language: selectedMeetingLanguage(),
      visibility: selectedMeetingVisibility(),
      projectName: selectedLinkTargetName(
        projectSelect,
        projectsRead && projectsRead.ok && projectsRead.present && isArraySafe(projectsRead.value)
          ? (projectsRead.value as readonly LinkTargetOptionView[])
          : undefined,
      ),
      partyName: selectedLinkTargetName(
        partySelect,
        partiesRead && partiesRead.ok && partiesRead.present && isArraySafe(partiesRead.value)
          ? (partiesRead.value as readonly LinkTargetOptionView[])
          : undefined,
      ),
    });
    if (optionsSummaryEl.textContent !== summaryText) {
      optionsSummaryEl.textContent = summaryText;
      optionsSummaryEl.setAttribute?.('title', summaryText);
    }
  };

  const applyAgendaChoice = (rescueTarget?: HTMLElement | null) => {
    if (disposed) return;
    appliedPreselectId = null;
    const selected = agendaSelect.selectedOptions[0];
    if (selected?.dataset.title && cleanSingleLine(titleInput.value) === '') {
      titleInput.value = selected.dataset.title;
      lastAutoFilledTitle = selected.dataset.title;
    }
    renderSuggestion(rescueTarget);
    syncWindowTitleFill();
    syncOptionsSummary();
    syncStartReadiness();
  };

  const renderState = (state: ConsentView) => {
    if (disposed || !isValidConsentView(state)) return;
    const clearEventRead = readOwnSafe(state, 'clearEventSelection');
    const clearEventSelection = clearEventRead.ok && clearEventRead.present && clearEventRead.value === true;
    const clearLinkRead = readOwnSafe(state, 'clearLinkSelection');
    const clearLinkSelection = clearLinkRead.ok && clearLinkRead.present && clearLinkRead.value === true;
    const busyRead = readOwnSafe(state, 'busy');
    const stateBusy = !busyRead.ok || (busyRead.present && Boolean(busyRead.value));
    const strictRead = readOwnSafe(state, 'strictConsentPolicy');
    const strict = !strictRead.ok || (strictRead.present && strictRead.value !== undefined && strictRead.value !== false);
    const fallbackReqRead = readOwnSafe(state, 'systemFallbackRequired');
    const systemFallbackRequired =
      !fallbackReqRead.ok ||
      (fallbackReqRead.present && fallbackReqRead.value !== undefined && fallbackReqRead.value !== false);
    const agendaEnabledRead = readOwnSafe(state, 'agendaEnabled');
    const agendaEnabled = agendaEnabledRead.ok && agendaEnabledRead.present && agendaEnabledRead.value === true;
    const macSettingsRead = readOwnSafe(state, 'macAudioSettingsAvailable');
    const macAudioSettingsAvailable =
      macSettingsRead.ok && macSettingsRead.present && macSettingsRead.value === true;
    const suggestedIdRead = readOwnSafe(state, 'suggestedEventId');
    const suggestedEventId =
      suggestedIdRead.ok && suggestedIdRead.present && typeof suggestedIdRead.value === 'string'
        ? suggestedIdRead.value
        : null;
    const preselectRead = readOwnSafe(state, 'preselectedEventId');
    const preselectedEventId =
      preselectRead.ok && preselectRead.present && typeof preselectRead.value === 'string'
        ? preselectRead.value
        : null;
    const preselectedPidRead = readOwnSafe(state, 'preselectedPid');
    const preselectedPid =
      preselectedPidRead.ok && preselectedPidRead.present && isValidPid(preselectedPidRead.value)
        ? preselectedPidRead.value
        : null;
    const detectedLabelRead = readOwnSafe(state, 'detectedMeetingLabel');
    const detectedMeetingLabel =
      detectedLabelRead.ok && detectedLabelRead.present && typeof detectedLabelRead.value === 'string'
        ? cleanSingleLine(detectedLabelRead.value, CONSENT_TITLE_MAX_CHARS) || null
        : null;
    const summaryTemplateRead = readOwnSafe(state, 'summaryTemplate');
    const stateSummaryTemplate = normalizeSummaryTemplate(
      summaryTemplateRead.ok && summaryTemplateRead.present ? summaryTemplateRead.value : undefined,
    );
    const errorRead = readOwnSafe(state, 'error');
    const rawStateError = errorRead.ok && errorRead.present && typeof errorRead.value === 'string' ? errorRead.value : null;
    const noticeVersionRead = readOwnSafe(state, 'noticeVersion');
    const noticeVersion =
      noticeVersionRead.ok && noticeVersionRead.present && typeof noticeVersionRead.value === 'string'
        ? noticeVersionRead.value
        : '';
    const noticeTextRead = readOwnSafe(state, 'noticeText');
    const safeNoticeText = (noticeTextRead.ok && noticeTextRead.present && isRecord(noticeTextRead.value)
      ? noticeTextRead.value
      : { vi: '', en: '' }) as { vi: string; en: string };
    const windowsRead = readOwnSafe(state, 'windows');
    const rawWindows = windowsRead.ok && windowsRead.present ? windowsRead.value : [];
    const agendaEventsRead = readOwnSafe(state, 'agendaEvents');
    const rawAgendaEvents = agendaEventsRead.ok && agendaEventsRead.present ? agendaEventsRead.value : [];
    const linkTargetsRead = readOwnSafe(state, 'linkTargets');
    const rawLinkTargets =
      linkTargetsRead.ok && linkTargetsRead.present && isRecord(linkTargetsRead.value) ? linkTargetsRead.value : undefined;

    const prevAgendaId = clearEventSelection ? undefined : chosenAgendaId();
    if (clearEventSelection) {
      answeredSuggestions.clear();
      appliedPreselectId = null;
      appliedPreselectedPid = null;
      lastAutoFilledTitle = null;
      copySeq += 1;
      copying = false;
      copyStatus.textContent = '';
      copyStatus.classList.remove('is-error');
      copyBtn.removeAttribute?.('aria-busy');
      summaryTemplateUserChanged = false;
      agendaSelect.value = '';
      clearValidationState();
    }

    const prevWin = windowSelect.value;
    clearSelectOptions(windowSelect);
    const seenPids = new Set<number>();
    const normalizedWindows: OfferedWindowView[] = [];
    forEachArrayItemSafe(rawWindows, (w) => {
      if (normalizedWindows.length >= MAX_CONSENT_WINDOWS) return false;
      const pidRead = readOwnSafe(w, 'pid');
      if (!pidRead.ok || !pidRead.present || !isValidPid(pidRead.value)) return;
      if (seenPids.has(pidRead.value)) return;
      const appNameRead = readOwnSafe(w, 'appName');
      const titleRead = readOwnSafe(w, 'title');
      const hwndRead = readOwnSafe(w, 'hwnd');
      const clientRead = readOwnSafe(w, 'client');
      if (!appNameRead.ok || !titleRead.ok || !hwndRead.ok || !clientRead.ok) return;
      const rawAppName = appNameRead.present && typeof appNameRead.value === 'string' ? appNameRead.value : '';
      const rawTitle = titleRead.present && typeof titleRead.value === 'string' ? titleRead.value : '';
      const appName = cleanSingleLine(rawAppName, CONSENT_TITLE_MAX_CHARS);
      const title = cleanSingleLine(rawTitle, CONSENT_TITLE_MAX_CHARS);
      const clientKind = clientRead.present && typeof clientRead.value === 'string' ? clientRead.value : '';
      const baseLabel = appName && title && title !== appName ? `${appName}: ${title}` : appName || title;
      const label =
        clientKind === 'browser' && baseLabel.length > 0
          ? `${baseLabel} (toàn bộ âm thanh trình duyệt)`
          : baseLabel;
      if (label.length === 0) return;
      seenPids.add(pidRead.value);
      normalizedWindows.push({
        hwnd: hwndRead.present && typeof hwndRead.value === 'string' ? hwndRead.value : '',
        pid: pidRead.value,
        client: clientKind,
        appName: rawAppName,
        title: rawTitle,
      });
      const opt = doc.createElement('option');
      opt.value = `pid:${pidRead.value}`;
      opt.textContent = label;
      windowSelect.appendChild(opt);
    });
    const micOpt = doc.createElement('option');
    micOpt.value = 'mic-only';
    micOpt.textContent = 'Ghi âm trực tiếp (Micro)';
    windowSelect.appendChild(micOpt);
    const preselectWinValue =
      preselectedPid !== null && preselectedPid !== appliedPreselectedPid ? `pid:${preselectedPid}` : null;
    if (preselectWinValue && Array.from(windowSelect.options).some((o) => o.value === preselectWinValue)) {
      windowSelect.value = preselectWinValue;
      appliedPreselectedPid = preselectedPid;
    } else if (prevWin && Array.from(windowSelect.options).some((o) => o.value === prevWin)) {
      windowSelect.value = prevWin;
    } else if (windowSelect.options.length > 0) {
      const firstOption = windowSelect.options[0];
      if (firstOption) {
        windowSelect.value = firstOption.value;
      }
    }
    const syncDetectedBanner = (
      windowsList: readonly OfferedWindowView[],
      prePid: number | null,
      detectedLabel: string | null,
    ) => {
      if (!detectedCallBanner) return;
      const selectedWin = windowsList.find((w) => `pid:${w.pid}` === windowSelect.value) ?? null;
      const isBrowser = selectedWin?.client === 'browser';
      const isDetectedPreselected = detectedLabel !== null && prePid !== null && windowSelect.value === `pid:${prePid}`;
      if (isDetectedPreselected) {
        detectedCallBanner.textContent = isBrowser
          ? `Đã phát hiện cuộc họp đang diễn ra: ${detectedLabel}. Lưu ý: chọn trình duyệt sẽ ghi toàn bộ âm thanh phát ra từ trình duyệt này (gồm các tab khác).`
          : `Đã phát hiện cuộc họp đang diễn ra: ${detectedLabel}`;
        detectedCallBanner.classList.remove('hidden');
      } else if (isBrowser) {
        detectedCallBanner.textContent =
          'Lưu ý: chọn trình duyệt sẽ ghi toàn bộ âm thanh phát ra từ trình duyệt này (gồm các tab khác). Hãy tắt âm các tab không liên quan trước khi bắt đầu.';
        detectedCallBanner.classList.remove('hidden');
      } else {
        detectedCallBanner.textContent = '';
        detectedCallBanner.classList.add('hidden');
      }
    };
    syncDetectedBanner(normalizedWindows, preselectedPid, detectedMeetingLabel);
    if (lastAudioSource !== '' && windowSelect.value !== lastAudioSource) {
      fallbackConfirm.checked = false;
    }
    lastAudioSource = windowSelect.value;

    const normalizedAgendaEvents: AgendaEventView[] = [];
    if (agendaEnabled) {
      agendaWrap.classList.remove('hidden');
      clearSelectOptions(agendaSelect);
      const noneOpt = doc.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = 'Không chọn sự kiện lịch';
      agendaSelect.appendChild(noneOpt);
      const seenAgendaIds = new Set<string>();
      forEachArrayItemSafe(rawAgendaEvents, (ev) => {
        if (normalizedAgendaEvents.length >= MAX_CONSENT_AGENDA_EVENTS) return false;
        const titleRead = readOwnSafe(ev, 'title');
        const idRead = readOwnSafe(ev, 'id');
        const startsAtRead = readOwnSafe(ev, 'startsAt');
        const endsAtRead = readOwnSafe(ev, 'endsAt');
        const joinHostRead = readOwnSafe(ev, 'joinHost');
        if (!titleRead.ok || !idRead.ok || !startsAtRead.ok || !endsAtRead.ok || !joinHostRead.ok) return;
        const evTitle =
          titleRead.present && typeof titleRead.value === 'string'
            ? cleanSingleLine(titleRead.value, CONSENT_TITLE_MAX_CHARS)
            : '';
        if (evTitle.length === 0) return;
        let trimmedId: string | undefined;
        if (idRead.present && idRead.value !== undefined) {
          if (typeof idRead.value !== 'string') return;
          const cleanedId = idRead.value.trim();
          if (cleanedId.length === 0 || seenAgendaIds.has(cleanedId)) return;
          seenAgendaIds.add(cleanedId);
          trimmedId = cleanedId;
        }
        const evStartsAt = startsAtRead.present && typeof startsAtRead.value === 'string' ? startsAtRead.value : '';
        const evEndsAt = endsAtRead.present && typeof endsAtRead.value === 'string' ? endsAtRead.value : '';
        const evJoinHost = joinHostRead.present && typeof joinHostRead.value === 'string' ? joinHostRead.value : null;
        const opt = doc.createElement('option');
        opt.value = String(normalizedAgendaEvents.length);
        const countdown = formatConsentAgendaCountdown(evStartsAt, evEndsAt);
        const startClock = clockOf(evStartsAt);
        const baseLabel = startClock ? `${startClock} - ${evTitle}` : evTitle;
        opt.textContent = countdown ? `${baseLabel} (${countdown.label})` : baseLabel;
        opt.dataset.title = evTitle;
        if (trimmedId) opt.dataset.agendaId = trimmedId;
        agendaSelect.appendChild(opt);
        normalizedAgendaEvents.push({
          ...(trimmedId !== undefined ? { id: trimmedId } : {}),
          title: evTitle,
          startsAt: evStartsAt,
          endsAt: evEndsAt,
          joinHost: evJoinHost,
        });
      });
    } else {
      clearSelectOptions(agendaSelect);
      agendaSelect.value = '';
      hideWithFocusRescue(suggestBox);
      hideWithFocusRescue(agendaWrap);
    }

    const extractLinkTargets = (rawItems: unknown): LinkTargetOptionView[] => {
      const seenIds = new Set<string>();
      const out: LinkTargetOptionView[] = [];
      forEachArrayItemSafe(rawItems, (item) => {
        if (out.length >= MAX_CONSENT_LINK_TARGETS) return false;
        const idRead = readOwnSafe(item, 'id');
        const nameRead = readOwnSafe(item, 'name');
        if (
          !idRead.ok ||
          !idRead.present ||
          typeof idRead.value !== 'string' ||
          !nameRead.ok ||
          !nameRead.present ||
          typeof nameRead.value !== 'string'
        ) {
          return;
        }
        const trimmedId = idRead.value.trim();
        if (trimmedId.length === 0 || seenIds.has(trimmedId)) return;
        const cleanedLabel = cleanSingleLine(nameRead.value, CONSENT_OPTION_NAME_MAX_CHARS);
        if (cleanedLabel.length === 0) return;
        seenIds.add(trimmedId);
        out.push({ id: trimmedId, name: cleanedLabel });
      });
      return out;
    };

    const rawProjectsRead = rawLinkTargets ? readOwnSafe(rawLinkTargets, 'projects') : null;
    const rawPartiesRead = rawLinkTargets ? readOwnSafe(rawLinkTargets, 'parties') : null;
    const normalizedProjects =
      rawProjectsRead && rawProjectsRead.ok && rawProjectsRead.present ? extractLinkTargets(rawProjectsRead.value) : [];
    const normalizedParties =
      rawPartiesRead && rawPartiesRead.ok && rawPartiesRead.present ? extractLinkTargets(rawPartiesRead.value) : [];
    const normalizedLinkTargets =
      rawLinkTargets !== undefined
        ? { projects: normalizedProjects, parties: normalizedParties }
        : undefined;

    current = {
      busy: stateBusy,
      error: rawStateError,
      systemFallbackRequired,
      windows: normalizedWindows,
      agendaEnabled,
      agendaEvents: normalizedAgendaEvents,
      suggestedEventId,
      preselectedEventId,
      ...(preselectedPid !== null ? { preselectedPid } : {}),
      ...(detectedMeetingLabel !== null ? { detectedMeetingLabel } : {}),
      clearEventSelection,
      ...(normalizedLinkTargets !== undefined ? { linkTargets: normalizedLinkTargets } : {}),
      clearLinkSelection,
      strictConsentPolicy: strict,
      macAudioSettingsAvailable,
      summaryTemplate: stateSummaryTemplate,
      noticeVersion,
      noticeText: safeNoticeText,
    };

    if (consentStrictWrap) {
      if (strict) consentStrictWrap.classList.remove('hidden');
      else hideWithFocusRescue(consentStrictWrap);
    }
    const justRevealed = strict && !strictRevealed;
    strictRevealed = strict;
    if (justRevealed) {
      // A strict org needs a fresh, explicit confirmation of a written notice: never carry a tick over.
      consentAgreed.checked = false;
    }
    if (toldAtStartOption) {
      if (strict) {
        toldAtStartOption.hidden = true;
        toldAtStartOption.disabled = true;
        if (typeof (toldAtStartOption as { remove?: () => void }).remove === 'function') {
          toldAtStartOption.remove();
        }
        if (consentMethod.value === 'told_at_start') {
          const fallbackOpt = Array.from(consentMethod.options ?? []).find((o) => o.value !== 'told_at_start' && !o.disabled);
          consentMethod.value = fallbackOpt?.value ?? '';
        }
      } else {
        toldAtStartOption.hidden = false;
        toldAtStartOption.disabled = false;
        const alreadyPresent = Array.from(consentMethod.options ?? []).some((o) => o.value === 'told_at_start');
        if (!alreadyPresent && typeof consentMethod.insertBefore === 'function') {
          consentMethod.insertBefore(toldAtStartOption, consentMethod.firstChild ?? null);
        }
      }
    } else if (strict && consentMethod.value === 'told_at_start') {
      consentMethod.value = '';
    }
    if (justRevealed) {
      // Move keyboard focus to the newly shown written-consent picker so the next step is obvious.
      consentMethod.focus?.();
    }

    if (agendaEnabled) {
      // Apply a Home-selected upcoming event once per id, else keep the person's pick across refreshes by event id.
      const rawPreselect = preselectedEventId ? preselectedEventId.trim() : '';
      const preselectId = rawPreselect.length > 0 && rawPreselect !== appliedPreselectId ? rawPreselect : undefined;
      const targetAgendaId = preselectId ?? prevAgendaId;
      const kept = targetAgendaId ? Array.from(agendaSelect.options).find((o) => o.dataset.agendaId === targetAgendaId) : undefined;
      if (kept) {
        agendaSelect.value = kept.value;
        if (preselectId) {
          appliedPreselectId = preselectId;
          answeredSuggestions.add(preselectId);
          const currentSanitizedTitle = cleanSingleLine(titleInput.value);
          if (
            kept.dataset.title &&
            (currentSanitizedTitle === '' || (lastAutoFilledTitle !== null && currentSanitizedTitle === lastAutoFilledTitle))
          ) {
            titleInput.value = kept.dataset.title;
            lastAutoFilledTitle = kept.dataset.title;
          }
        }
      }
    }
    renderSuggestion();

    if (linkTargetsWrap && projectWrap && projectSelect && partyWrap && partySelect) {
      const renderTargetSelect = (
        wrap: HTMLElement,
        select: HTMLSelectElement,
        items: readonly LinkTargetOptionView[],
      ): boolean => {
        const prev = clearLinkSelection ? '' : select.value.trim();
        clearSelectOptions(select);
        if (items.length === 0) {
          select.value = '';
          hideWithFocusRescue(wrap);
          return false;
        }
        const seenIds = new Set<string>();
        wrap.classList.remove('hidden');
        const noneOpt = doc.createElement('option');
        noneOpt.value = '';
        noneOpt.textContent = 'Không chọn';
        select.appendChild(noneOpt);
        for (const item of items) {
          seenIds.add(item.id);
          const opt = doc.createElement('option');
          opt.value = item.id;
          opt.textContent = item.name;
          select.appendChild(opt);
        }
        select.value = prev && seenIds.has(prev) ? prev : '';
        return true;
      };
      const hasProjects = renderTargetSelect(projectWrap, projectSelect, normalizedProjects);
      const hasParties = renderTargetSelect(partyWrap, partySelect, normalizedParties);
      if (hasProjects || hasParties) {
        linkTargetsWrap.classList.remove('hidden');
      } else {
        hideWithFocusRescue(linkTargetsWrap);
      }
    }

    if (summaryTemplateSelect && !summaryTemplateUserChanged) {
      summaryTemplateSelect.value = stateSummaryTemplate;
    }

    renderNotice();
    const cleanedStateError = rawStateError !== null ? cleanSingleLine(rawStateError, CONSENT_ERROR_MAX_CHARS) : '';
    const stateError = cleanedStateError.length > 0 ? cleanedStateError : null;
    if (systemFallbackRequired) {
      fallbackBox.classList.remove('hidden');
      fallbackText.textContent = stateError ?? '';
      showError(null);
    } else {
      hideWithFocusRescue(fallbackBox);
      fallbackText.textContent = '';
      showError(stateError);
    }
    if (macSettingsBtn) {
      if (macAudioSettingsAvailable) {
        macSettingsBtn.classList.remove('hidden');
      } else {
        hideWithFocusRescue(macSettingsBtn);
      }
    }
    syncWindowTitleFill();
    syncOptionsSummary();
    syncStartReadiness();
  };

  const onWindowSelectChange = () => {
    if (disposed) return;
    if (windowSelect.value !== lastAudioSource) {
      fallbackConfirm.checked = false;
      lastAudioSource = windowSelect.value;
      if (detectedCallBanner) {
        const selectedWin = current?.windows.find((w) => `pid:${w.pid}` === windowSelect.value) ?? null;
        const isBrowser = selectedWin?.client === 'browser';
        const isDetectedPreselected =
          Boolean(current?.detectedMeetingLabel) &&
          typeof current?.preselectedPid === 'number' &&
          windowSelect.value === `pid:${current.preselectedPid}`;
        if (isDetectedPreselected) {
          detectedCallBanner.textContent = isBrowser
            ? `Đã phát hiện cuộc họp đang diễn ra: ${current!.detectedMeetingLabel}. Lưu ý: chọn trình duyệt sẽ ghi toàn bộ âm thanh phát ra từ trình duyệt này (gồm các tab khác).`
            : `Đã phát hiện cuộc họp đang diễn ra: ${current!.detectedMeetingLabel}`;
          detectedCallBanner.classList.remove('hidden');
        } else if (isBrowser) {
          detectedCallBanner.textContent =
            'Lưu ý: chọn trình duyệt sẽ ghi toàn bộ âm thanh phát ra từ trình duyệt này (gồm các tab khác). Hãy tắt âm các tab không liên quan trước khi bắt đầu.';
          detectedCallBanner.classList.remove('hidden');
        } else {
          detectedCallBanner.textContent = '';
          detectedCallBanner.classList.add('hidden');
        }
      }
    }
    setFieldInvalid(fallbackConfirm, false);
    if (errorBox.textContent === SYSTEM_FALLBACK_REQUIRED_ERROR) {
      showError(null);
    }
    syncWindowTitleFill();
    syncStartReadiness();
  };

  const handleTitleInput = () => {
    if (disposed) return;
    lastAutoFilledTitle = null;
    setFieldInvalid(titleInput, false);
    if (errorBox.textContent === TITLE_REQUIRED_ERROR) {
      showError(null);
    }
    syncWindowTitleFill();
    syncOptionsSummary();
    syncStartReadiness();
  };

  const onQuickTitleClick = () => {
    if (disposed || submitting || cancelling || current?.busy) return;
    const lang = resolveQuickTitleLanguage({
      meetingLangEnChecked: meetingLangEn?.checked === true,
      meetingLangViChecked: meetingLangVi?.checked === true,
      documentLang: doc.documentElement?.lang ?? null,
    });
    titleInput.value = quickMeetingTitle(new Date(), lang);
    handleTitleInput();
    if (typeof Event === 'function' && typeof titleInput.dispatchEvent === 'function') {
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    titleInput.focus?.();
  };

  const onWindowTitleFillClick = () => {
    if (disposed || submitting || cancelling || current?.busy) return;
    if (!pendingWindowTitle) return;
    titleInput.value = pendingWindowTitle;
    handleTitleInput();
    if (typeof Event === 'function' && typeof titleInput.dispatchEvent === 'function') {
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    titleInput.focus?.();
  };

  const onSummaryTemplateChange = () => {
    if (disposed) return;
    summaryTemplateUserChanged = true;
    syncOptionsSummary();
  };

  const onJoinUrlInput = () => {
    if (disposed) return;
    setFieldInvalid(joinUrlInput, false);
    syncStartReadiness();
  };

  const onConsentMethodChange = () => {
    if (disposed) return;
    setFieldInvalid(consentMethod, false);
    syncStartReadiness();
  };

  const onConsentAgreedChange = () => {
    if (disposed) return;
    setFieldInvalid(consentAgreed, false);
    syncStartReadiness();
  };

  const onFallbackConfirmChange = () => {
    if (disposed) return;
    setFieldInvalid(fallbackConfirm, false);
    if (errorBox.textContent === SYSTEM_FALLBACK_REQUIRED_ERROR) {
      showError(null);
    }
    syncStartReadiness();
  };

  const onSuggestYesClick = () => {
    if (disposed || submitting || cancelling || current?.busy || !current?.agendaEnabled) return;
    const rawId = typeof current.suggestedEventId === 'string' ? current.suggestedEventId.trim() : '';
    const id = rawId.length > 0 ? rawId : null;
    const option = id ? Array.from(agendaSelect.options).find((o) => o.dataset.agendaId === id) : undefined;
    if (id) answeredSuggestions.add(id);
    if (option) {
      agendaSelect.value = option.value;
      applyAgendaChoice(agendaSelect);
    } else {
      renderSuggestion(agendaSelect);
    }
    // The box that held the focused button is hidden: keyboard focus goes to the drop-down that now holds the choice.
    agendaSelect.focus?.();
  };

  const onSuggestNoClick = () => {
    if (disposed || submitting || cancelling || current?.busy || !current?.agendaEnabled) return;
    const rawId = typeof current.suggestedEventId === 'string' ? current.suggestedEventId.trim() : '';
    if (rawId.length > 0) answeredSuggestions.add(rawId);
    renderSuggestion(agendaSelect);
    agendaSelect.focus?.();
  };

  const onLangToggleClick = () => {
    if (disposed || current === null || submitting || cancelling || current.busy) return;
    noticeLang = noticeLang === 'vi' ? 'en' : 'vi';
    copySeq += 1;
    copying = false;
    copyStatus.textContent = '';
    copyStatus.classList.remove('is-error');
    copyBtn.removeAttribute?.('aria-busy');
    renderNotice();
    syncStartReadiness();
  };

  const onCopyClick = () => {
    if (disposed || current === null || copying || submitting || cancelling || current.busy) return;
    const seq = ++copySeq;
    copying = true;
    copyBtn.setAttribute?.('aria-busy', 'true');
    syncStartReadiness();
    void callBridgePromise(() => bridge.consentCopyNotice(noticeLang))
      .then(() => {
        if (disposed || seq !== copySeq) return;
        copyStatus.classList.remove('is-error');
        copyStatus.textContent =
          consentMethod.value === 'in_call_chat'
            ? 'Đã sao chép thông báo vào bộ nhớ tạm.'
            : 'Đã sao chép thông báo. Sau khi dán vào khung chat, hãy chọn "Đã dán thông báo vào khung chat cuộc họp".';
      })
      .catch(() => {
        if (disposed || seq !== copySeq) return;
        copyStatus.classList.add('is-error');
        copyStatus.textContent = 'Không sao chép được thông báo. Hãy thử lại hoặc tự chọn nội dung bên trên.';
      })
      .finally(() => {
        if (disposed || seq !== copySeq) return;
        copying = false;
        copyBtn.removeAttribute?.('aria-busy');
        syncStartReadiness();
      });
  };

  const onRefreshClick = () => {
    if (disposed || refreshing || submitting || cancelling || current?.busy) return;
    const seq = ++refreshSeq;
    refreshing = true;
    refreshBtn.setAttribute?.('aria-busy', 'true');
    syncStartReadiness();
    if (!current) {
      void callBridgePromise(() => bridge.consentInit())
        .then((initial) => {
          if (disposed || seq !== refreshSeq) return;
          refreshing = false;
          refreshBtn.removeAttribute?.('aria-busy');
          if (receivedPushedState || submitting || cancelling) {
            syncStartReadiness();
            return;
          }
          if (!isValidConsentView(initial)) {
            showError(INIT_FAILED_ERROR);
            syncStartReadiness();
            return;
          }
          renderState(initial);
        })
        .catch(() => {
          if (disposed || seq !== refreshSeq) return;
          refreshing = false;
          refreshBtn.removeAttribute?.('aria-busy');
          if (!receivedPushedState) {
            showError(INIT_FAILED_ERROR);
          }
          syncStartReadiness();
        });
      return;
    }
    const windowsPromise = callBridgePromise(() => bridge.consentRefreshWindows());
    const agendaPromise = callBridgePromise(() => bridge.consentRefreshAgenda());
    let refreshLinkTargets: DesktopBridge['consentRefreshLinkTargets'];
    try {
      refreshLinkTargets = bridge.consentRefreshLinkTargets;
    } catch {
      refreshLinkTargets = undefined;
    }
    const linkTargetsPromise =
      typeof refreshLinkTargets === 'function'
        ? callBridgePromise(() => refreshLinkTargets.call(bridge))
        : Promise.resolve(undefined);

    void Promise.allSettled([windowsPromise, agendaPromise, linkTargetsPromise]).then(
      ([winsResult, agendaResult, targetsResult]) => {
        if (disposed || seq !== refreshSeq) return;
        refreshing = false;
        refreshBtn.removeAttribute?.('aria-busy');
        if (!current || submitting || cancelling || current.busy) {
          syncStartReadiness();
          return;
        }

        const validWindowsPayload =
          winsResult.status === 'fulfilled' && isArraySafe(winsResult.value) ? winsResult.value : null;
        const agendaPayload =
          agendaResult.status === 'fulfilled' && isRecord(agendaResult.value) ? agendaResult.value : null;
        const agendaEventsRead = agendaPayload ? readOwnSafe(agendaPayload, 'events') : null;
        const agendaSuggestedRead = agendaPayload ? readOwnSafe(agendaPayload, 'suggestedId') : null;
        const validAgendaPayload =
          agendaEventsRead !== null &&
          agendaEventsRead.ok &&
          agendaEventsRead.present &&
          isArraySafe(agendaEventsRead.value) &&
          agendaSuggestedRead !== null &&
          agendaSuggestedRead.ok &&
          agendaSuggestedRead.present &&
          (agendaSuggestedRead.value === null || typeof agendaSuggestedRead.value === 'string')
            ? {
                events: agendaEventsRead.value as AgendaEventView[],
                suggestedId: agendaSuggestedRead.value as string | null,
              }
            : null;
        const targetsPayload =
          typeof refreshLinkTargets === 'function' &&
          targetsResult.status === 'fulfilled' &&
          isRecord(targetsResult.value)
            ? targetsResult.value
            : null;
        const targetsProjectsRead = targetsPayload ? readOwnSafe(targetsPayload, 'projects') : null;
        const targetsPartiesRead = targetsPayload ? readOwnSafe(targetsPayload, 'parties') : null;
        const validTargetsPayload =
          targetsProjectsRead !== null &&
          targetsProjectsRead.ok &&
          targetsProjectsRead.present &&
          isArraySafe(targetsProjectsRead.value) &&
          targetsPartiesRead !== null &&
          targetsPartiesRead.ok &&
          targetsPartiesRead.present &&
          isArraySafe(targetsPartiesRead.value)
            ? ({
                projects: targetsProjectsRead.value as LinkTargetOptionView[],
                parties: targetsPartiesRead.value as LinkTargetOptionView[],
              } satisfies NonNullable<ConsentView['linkTargets']>)
            : null;
        const validTargets = typeof refreshLinkTargets !== 'function' || validTargetsPayload !== null;

        const failedCount =
          (validWindowsPayload !== null ? 0 : 1) +
          (validAgendaPayload !== null ? 0 : 1) +
          (validTargets ? 0 : 1);

        const nextWindows = validWindowsPayload !== null ? validWindowsPayload : current.windows;
        const nextAgendaEvents = validAgendaPayload !== null ? validAgendaPayload.events : current.agendaEvents;
        const nextSuggestedId: string | null =
          validAgendaPayload !== null ? validAgendaPayload.suggestedId : (current.suggestedEventId ?? null);
        const nextLinkTargets = validTargetsPayload !== null ? validTargetsPayload : current.linkTargets;

        const fallbackActive = Boolean(current.systemFallbackRequired);
        const hadSystemFallbackValidationError = errorBox.textContent === SYSTEM_FALLBACK_REQUIRED_ERROR;

        renderState({
          ...current,
          windows: nextWindows,
          agendaEvents: nextAgendaEvents,
          suggestedEventId: nextSuggestedId,
          preselectedEventId: null,
          clearEventSelection: false,
          ...(nextLinkTargets !== undefined ? { linkTargets: nextLinkTargets } : {}),
          clearLinkSelection: false,
          error: current.error,
        });
        if (failedCount > 0) {
          clearValidationState();
          showError(REFRESH_PARTIAL_ERROR);
        } else if (
          fallbackActive &&
          hadSystemFallbackValidationError &&
          windowSelect.value !== 'mic-only' &&
          !fallbackConfirm.checked
        ) {
          showError(SYSTEM_FALLBACK_REQUIRED_ERROR);
        } else {
          clearValidationState();
        }
      },
    );
  };

  const resetPickers = () => {
    submitSeq += 1;
    submitting = false;
    refreshSeq += 1;
    refreshing = false;
    copySeq += 1;
    copying = false;
    copyBtn.removeAttribute?.('aria-busy');
    macSettingsSeq += 1;
    openingMacSettings = false;
    if (macSettingsBtn) {
      macSettingsBtn.disabled = false;
      macSettingsBtn.removeAttribute?.('aria-busy');
    }
    refreshBtn.removeAttribute?.('aria-busy');
    titleInput.value = '';
    joinUrlInput.value = '';
    lastAudioSource = '';
    lastAutoFilledTitle = null;
    appliedPreselectId = null;
    answeredSuggestions.clear();
    agendaSelect.value = '';
    if (projectSelect) projectSelect.value = '';
    if (partySelect) partySelect.value = '';
    summaryTemplateUserChanged = false;
    // Each meeting needs its own confirmation under a strict policy: never carry the tick to the next start (#9907).
    consentAgreed.checked = false;
    fallbackConfirm.checked = false;
    if (meetingLangVi) meetingLangVi.checked = true;
    if (meetingLangEn) meetingLangEn.checked = false;
    if (meetingVisAttendees) meetingVisAttendees.checked = true;
    if (meetingVisOrg) meetingVisOrg.checked = false;
    copyStatus.textContent = '';
    copyStatus.classList.remove('is-error');
    clearValidationState();
    showError(null);
    renderSuggestion();
    clearWindowTitleFill();
    syncOptionsSummary();
    syncStartReadiness();
  };

  const cancelConsent = () => {
    if (disposed || cancelling || submitting || current?.busy) return;
    cancelling = true;
    const seq = ++cancelSeq;
    resetPickers();
    void callBridgePromise(() => bridge.consentCancel())
      .catch(() => undefined)
      .finally(() => {
        if (disposed || seq !== cancelSeq) return;
        cancelling = false;
        syncStartReadiness();
      });
  };

  const onMacSettingsClick = () => {
    if (disposed || !macSettingsBtn) return;
    const openSettings = bridge.openMacAudioSettings;
    if (openingMacSettings || typeof openSettings !== 'function') return;
    openingMacSettings = true;
    const seq = ++macSettingsSeq;
    macSettingsBtn.disabled = true;
    macSettingsBtn.setAttribute?.('aria-busy', 'true');
    void callBridgePromise(() => openSettings.call(bridge))
      .then(() => {
        if (disposed || seq !== macSettingsSeq) return;
        if (errorBox.textContent === MAC_SETTINGS_OPEN_ERROR) {
          showError(null);
        }
      })
      .catch(() => {
        if (disposed || seq !== macSettingsSeq) return;
        showError(MAC_SETTINGS_OPEN_ERROR);
      })
      .finally(() => {
        if (disposed || seq !== macSettingsSeq) return;
        openingMacSettings = false;
        macSettingsBtn.disabled = false;
        macSettingsBtn.removeAttribute?.('aria-busy');
      });
  };

  const onWindowKeydown = (e: KeyboardEvent) => {
    if (disposed || e.key !== 'Escape') return;
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (isImeComposing(e) || submitting || cancelling || current?.busy) return;
    e.preventDefault?.();
    cancelConsent();
  };

  const onFormSubmit = async (e: Event) => {
    e.preventDefault();
    if (disposed || current === null || submitting || cancelling || current.busy) return;
    clearValidationState();
    showError(null);

    const sanitizedTitle = cleanSingleLine(titleInput.value, CONSENT_TITLE_MAX_CHARS);
    if (sanitizedTitle.length === 0) {
      setFieldInvalid(titleInput, true);
      showError(TITLE_REQUIRED_ERROR);
      titleInput.focus?.();
      return;
    }

    const rawJoinUrl = typeof joinUrlInput.value === 'string' ? trimAsciiSpaces(joinUrlInput.value) : '';
    if (rawJoinUrl.length > 0 && !isValidHttpsJoinUrl(rawJoinUrl)) {
      setFieldInvalid(joinUrlInput, true);
      showError('Liên kết cuộc họp phải bắt đầu bằng https:// (ví dụ: https://meet.google.com/... hoặc https://zoom.us/j/...).');
      joinUrlInput.focus?.();
      return;
    }

    // Standard org (default): 1-click start with `told_at_start`, the hidden controls are ignored (#9907).
    // Strict org: a written method and an explicit tick are required; the server stays the fail-closed authority.
    const strict = Boolean(current.strictConsentPolicy);
    if (strict && !(WRITTEN_CONSENT_METHODS as readonly string[]).includes(consentMethod.value)) {
      setFieldInvalid(consentMethod, true);
      showError('Vui lòng chọn cách bạn đã báo cho người tham gia.');
      consentMethod.focus?.();
      return;
    }

    if (strict && !consentAgreed.checked) {
      setFieldInvalid(consentAgreed, true);
      showError('Bạn cần xác nhận đã thông báo và người tham gia đồng ý ghi âm.');
      consentAgreed.focus?.();
      return;
    }

    const chosen = windowSelect.value;
    const isMicOnly = chosen === 'mic-only';
    if (current.systemFallbackRequired && !isMicOnly && !fallbackConfirm.checked) {
      setFieldInvalid(fallbackConfirm, true);
      showError(SYSTEM_FALLBACK_REQUIRED_ERROR);
      fallbackConfirm.focus?.();
      return;
    }

    const submittedConsentMethod = strict ? consentMethod.value : STANDARD_CONSENT_METHOD;
    const submittedConsentAgreed = strict ? consentAgreed.checked : true;
    const targetPid = !isMicOnly ? parseTargetPid(chosen) : undefined;
    // Only an event the person picked (or confirmed with "Đúng") in the drop-down is sent; the suggestion alone never is.
    const agendaId = current.agendaEnabled ? chosenAgendaId() : undefined;
    const allowSystemFallback = Boolean(current.systemFallbackRequired) && !isMicOnly && fallbackConfirm.checked;
    const summaryTemplate = summaryTemplateSelect ? normalizeSummaryTemplate(summaryTemplateSelect.value) : DEFAULT_SUMMARY_TEMPLATE;
    const rawProjectId = projectSelect ? projectSelect.value.trim() : '';
    const projectId = rawProjectId.length > 0 ? rawProjectId : undefined;
    const rawPartyId = partySelect ? partySelect.value.trim() : '';
    const partyId = rawPartyId.length > 0 ? rawPartyId : undefined;

    const seq = ++submitSeq;
    submitting = true;
    refreshSeq += 1;
    refreshing = false;
    refreshBtn.removeAttribute?.('aria-busy');
    syncStartReadiness();
    try {
      const res = await callBridgePromise(() =>
        bridge.consentStart({
          title: sanitizedTitle,
          language: selectedMeetingLanguage(),
          visibility: selectedMeetingVisibility(),
          consentMethod: submittedConsentMethod,
          consentAgreed: submittedConsentAgreed,
          noticeLanguage: noticeLang,
          liveNotes: liveNotes.checked,
          summaryTemplate,
          source: isMicOnly ? 'microphone' : 'system-audio-and-microphone',
          ...(targetPid !== undefined ? { targetPid } : {}),
          ...(agendaId ? { agendaId } : {}),
          ...(rawJoinUrl ? { joinUrl: rawJoinUrl } : {}),
          ...(projectId ? { projectId } : {}),
          ...(partyId ? { partyId } : {}),
          ...(allowSystemFallback ? { allowSystemFallback: true } : {}),
        }),
      );
      if (disposed || seq !== submitSeq) return;
      const okRead = readOwnSafe(res, 'ok');
      const fallbackReqRead = readOwnSafe(res, 'systemFallbackRequired');
      const errRead = readOwnSafe(res, 'error');
      if (okRead.ok && okRead.present && okRead.value === true) {
        resetPickers();
      } else if (!(fallbackReqRead.ok && fallbackReqRead.present && Boolean(fallbackReqRead.value))) {
        const errText =
          errRead.ok && errRead.present && typeof errRead.value === 'string'
            ? cleanSingleLine(errRead.value, CONSENT_ERROR_MAX_CHARS)
            : '';
        showError(errText.length > 0 ? errText : 'Không thể bắt đầu ghi cuộc họp.');
      }
    } catch {
      if (disposed || seq !== submitSeq) return;
      showError('Không thể bắt đầu ghi cuộc họp, hãy thử lại.');
    } finally {
      if (!disposed && seq === submitSeq) {
        submitting = false;
        syncStartReadiness();
      }
    }
  };

  const onAgendaSelectChange = () => {
    applyAgendaChoice();
  };

  windowSelect.addEventListener('change', onWindowSelectChange);
  titleInput.addEventListener('input', handleTitleInput);
  quickTitleBtn?.addEventListener('click', onQuickTitleClick);
  windowTitleFillBtn?.addEventListener('click', onWindowTitleFillClick);
  summaryTemplateSelect?.addEventListener('change', onSummaryTemplateChange);
  meetingLangVi?.addEventListener('change', syncOptionsSummary);
  meetingLangEn?.addEventListener('change', syncOptionsSummary);
  meetingVisAttendees?.addEventListener('change', syncOptionsSummary);
  meetingVisOrg?.addEventListener('change', syncOptionsSummary);
  projectSelect?.addEventListener('change', syncOptionsSummary);
  partySelect?.addEventListener('change', syncOptionsSummary);
  joinUrlInput.addEventListener('input', onJoinUrlInput);
  consentMethod.addEventListener('change', onConsentMethodChange);
  consentAgreed.addEventListener('change', onConsentAgreedChange);
  fallbackConfirm.addEventListener('change', onFallbackConfirmChange);
  agendaSelect.addEventListener('change', onAgendaSelectChange);
  suggestYes.addEventListener('click', onSuggestYesClick);
  suggestNo.addEventListener('click', onSuggestNoClick);
  langToggle.addEventListener('click', onLangToggleClick);
  copyBtn.addEventListener('click', onCopyClick);
  refreshBtn.addEventListener('click', onRefreshClick);
  cancelBtn.addEventListener('click', cancelConsent);
  macSettingsBtn?.addEventListener('click', onMacSettingsClick);
  form.addEventListener('submit', onFormSubmit);

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    refreshSeq += 1;
    refreshing = false;
    copySeq += 1;
    copying = false;
    macSettingsSeq += 1;
    openingMacSettings = false;
    cancelSeq += 1;
    cancelling = false;
    submitSeq += 1;
    submitting = false;
    if (activeDisposersByWindow.get(winObj) === dispose) {
      activeDisposersByWindow.delete(winObj);
    }
    if (activeDisposersByDocument.get(docObj) === dispose) {
      activeDisposersByDocument.delete(docObj);
    }
    if (typeof unsubscribeConsentState === 'function') {
      const unsub = unsubscribeConsentState;
      unsubscribeConsentState = null;
      try {
        unsub();
      } catch {
        // Ensure a throwing unsubscribe never prevents DOM/window listener cleanup.
      }
    }
    win.removeEventListener?.('keydown', onWindowKeydown);
    win.removeEventListener?.('pagehide', dispose);
    win.removeEventListener?.('beforeunload', dispose);
    windowSelect.removeEventListener?.('change', onWindowSelectChange);
    titleInput.removeEventListener?.('input', handleTitleInput);
    quickTitleBtn?.removeEventListener?.('click', onQuickTitleClick);
    windowTitleFillBtn?.removeEventListener?.('click', onWindowTitleFillClick);
    summaryTemplateSelect?.removeEventListener?.('change', onSummaryTemplateChange);
    meetingLangVi?.removeEventListener?.('change', syncOptionsSummary);
    meetingLangEn?.removeEventListener?.('change', syncOptionsSummary);
    meetingVisAttendees?.removeEventListener?.('change', syncOptionsSummary);
    meetingVisOrg?.removeEventListener?.('change', syncOptionsSummary);
    projectSelect?.removeEventListener?.('change', syncOptionsSummary);
    partySelect?.removeEventListener?.('change', syncOptionsSummary);
    joinUrlInput.removeEventListener?.('input', onJoinUrlInput);
    consentMethod.removeEventListener?.('change', onConsentMethodChange);
    consentAgreed.removeEventListener?.('change', onConsentAgreedChange);
    fallbackConfirm.removeEventListener?.('change', onFallbackConfirmChange);
    agendaSelect.removeEventListener?.('change', onAgendaSelectChange);
    suggestYes.removeEventListener?.('click', onSuggestYesClick);
    suggestNo.removeEventListener?.('click', onSuggestNoClick);
    langToggle.removeEventListener?.('click', onLangToggleClick);
    copyBtn.removeEventListener?.('click', onCopyClick);
    refreshBtn.removeEventListener?.('click', onRefreshClick);
    cancelBtn.removeEventListener?.('click', cancelConsent);
    macSettingsBtn?.removeEventListener?.('click', onMacSettingsClick);
    form.removeEventListener?.('submit', onFormSubmit);
  };

  activeDisposersByWindow.set(winObj, dispose);
  activeDisposersByDocument.set(docObj, dispose);
  win.addEventListener?.('keydown', onWindowKeydown);
  win.addEventListener?.('pagehide', dispose);
  win.addEventListener?.('beforeunload', dispose);

  // Fail closed before consentInit() resolves so strict policy cannot be bypassed on early submit.
  syncStartReadiness();

  if (typeof bridge.onConsentState === 'function') {
    try {
      const unsub = bridge.onConsentState((state) => {
        if (disposed) return;
        if (!isValidConsentView(state)) {
          if (current === null) {
            showError(INIT_FAILED_ERROR);
            syncStartReadiness();
          }
          return;
        }
        receivedPushedState = true;
        refreshSeq += 1;
        refreshing = false;
        cancelSeq += 1;
        cancelling = false;
        const clearEventRead = readOwnSafe(state, 'clearEventSelection');
        if (clearEventRead.ok && clearEventRead.present && clearEventRead.value === true) {
          submitSeq += 1;
          submitting = false;
        }
        refreshBtn.removeAttribute?.('aria-busy');
        renderState(state);
      });
      if (typeof unsub === 'function') {
        if (disposed) {
          try {
            unsub();
          } catch {
            // Ignore teardown errors if disposed synchronously during subscribe.
          }
        } else {
          unsubscribeConsentState = unsub;
        }
      }
    } catch {
      // Keep UI boot resilient if preload subscription throws synchronously.
    }
  }

  if (!disposed) {
    if (typeof bridge.consentInit === 'function') {
      void callBridgePromise(() => bridge.consentInit())
        .then((initial) => {
          if (disposed || receivedPushedState) return;
          if (!isValidConsentView(initial)) {
            showError(INIT_FAILED_ERROR);
            syncStartReadiness();
            return;
          }
          renderState(initial);
          heading?.focus?.();
        })
        .catch(() => {
          if (disposed || receivedPushedState) return;
          showError(INIT_FAILED_ERROR);
          syncStartReadiness();
        });
    } else {
      showError(INIT_FAILED_ERROR);
      syncStartReadiness();
    }
  }

  return dispose;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  bootConsentUi();
}
