// SPDX-License-Identifier: AGPL-3.0-only
// Recording consent notice and 409 CAPTURE_ALREADY_RUNNING wording for Ludy Desktop (#4516).
// Kept identically synchronized with packages/meeting-recorder/src/notice.ts (verified by apps/desktop/test/consent.test.ts).
import type { ConsentMethod } from '../server-api.ts';

export const RECORDING_NOTICE_LANGUAGES = ['vi', 'en'] as const;
export type RecordingNoticeLanguage = (typeof RECORDING_NOTICE_LANGUAGES)[number];

export interface RecordingNotice {
  readonly version: string;
  readonly reviewed: false;
  readonly reviewIssue: 2585;
  readonly text: Readonly<Record<RecordingNoticeLanguage, string>>;
}

export const RECORDING_NOTICE: RecordingNotice = Object.freeze({
  version: '2026-11-v1',
  reviewed: false,
  reviewIssue: 2585,
  text: Object.freeze({
    vi: 'Cuộc họp này đang được ghi âm để lập biên bản. Nếu ai không đồng ý, xin báo ngay để chúng tôi dừng ghi.',
    en: 'This meeting is being recorded to prepare the minutes. If anyone does not agree, please say so now and we will stop recording.',
  }),
});

export const CONSENT_METHODS: readonly ConsentMethod[] = Object.freeze([
  'told_at_start',
  'in_call_chat',
  'in_invite',
  'in_writing',
] as const);
const CONSENT_METHOD_SET: ReadonlySet<string> = new Set(CONSENT_METHODS);
const INVISIBLE_TITLE_CHARS_RE =
  /[\p{Cc}\p{Cf}\u00AD\u115F\u1160\u180E\u2028\u2029\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\u034F|[\u180B-\u180D]|[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}]/gu;
const NON_PRINTABLE_ASCII_RE = /[^ -~]/;
export const MAX_CONSENT_TITLE_SCAN_CHARS = 4096;
const ISO_TIMESTAMP_MAX_CHARS = 64;
const MINUTE_MS = 60_000;
const STRICT_ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

type OwnPropertyRead =
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: false; readonly present: false; readonly value: undefined };

function isRecordObject(value: unknown): value is object {
  if (value === null || typeof value !== 'object') return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

function readOwnProperty(obj: object, key: string): OwnPropertyRead {
  try {
    if (!Object.hasOwn(obj, key)) {
      return { ok: true, present: false, value: undefined };
    }
    return { ok: true, present: true, value: (obj as Record<string, unknown>)[key] };
  } catch {
    return { ok: false, present: false, value: undefined };
  }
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

function sliceUtf16Prefix(raw: string, maxUnits: number): string {
  if (raw.length <= maxUnits) return raw;
  let end = maxUnits;
  const lastCode = raw.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    const nextCode = raw.charCodeAt(end);
    if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      end -= 1;
    }
  }
  return raw.slice(0, end);
}

function stripInvisibleAndLoneSurrogates(text: string): string {
  return stripLoneSurrogates(text).replace(INVISIBLE_TITLE_CHARS_RE, '');
}

function parseStrictIsoDate(raw: string): Date | null {
  if (raw.length === 0 || raw.length > ISO_TIMESTAMP_MAX_CHARS) return null;
  if (NON_PRINTABLE_ASCII_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const match = STRICT_ISO_DATE_RE.exec(trimmed);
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
  if (!Number.isFinite(utcMs)) return null;
  const date = new Date(utcMs);
  return Number.isFinite(date.getTime()) ? date : null;
}

function isCaptureKind(value: unknown): value is CaptureKind {
  return value === 'extension' || value === 'app' || value === 'desktop';
}

function formatConflictTime(at: Date, lang: RecordingNoticeLanguage): string | null {
  try {
    const formatted = at.toLocaleTimeString(lang === 'en' ? 'en-US' : 'vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
    });
    return typeof formatted === 'string' && formatted.trim().length > 0 ? formatted : null;
  } catch {
    return null;
  }
}

export const BUILT_IN_SUMMARY_TEMPLATES = ['general', 'briefing', 'customer', 'supplier', 'one_on_one'] as const;
export type BuiltInSummaryTemplate = (typeof BUILT_IN_SUMMARY_TEMPLATES)[number];
export const DEFAULT_SUMMARY_TEMPLATE: BuiltInSummaryTemplate = 'general';

export function isBuiltInSummaryTemplate(value: unknown): value is BuiltInSummaryTemplate {
  return typeof value === 'string' && (BUILT_IN_SUMMARY_TEMPLATES as readonly string[]).includes(value);
}

export function normalizeSummaryTemplate(raw: unknown): BuiltInSummaryTemplate {
  return isBuiltInSummaryTemplate(raw) ? raw : DEFAULT_SUMMARY_TEMPLATE;
}

export const MEETING_LANGUAGES = ['vi', 'en'] as const;
export type MeetingLanguage = (typeof MEETING_LANGUAGES)[number];
export const DEFAULT_MEETING_LANGUAGE: MeetingLanguage = 'vi';

export function isMeetingLanguage(value: unknown): value is MeetingLanguage {
  return typeof value === 'string' && (MEETING_LANGUAGES as readonly string[]).includes(value);
}

export function normalizeMeetingLanguage(raw: unknown): MeetingLanguage {
  return isMeetingLanguage(raw) ? raw : DEFAULT_MEETING_LANGUAGE;
}

export const MEETING_VISIBILITIES = ['attendees', 'org'] as const;
export type MeetingVisibility = (typeof MEETING_VISIBILITIES)[number];
export const DEFAULT_MEETING_VISIBILITY: MeetingVisibility = 'attendees';

export function isMeetingVisibility(value: unknown): value is MeetingVisibility {
  return typeof value === 'string' && (MEETING_VISIBILITIES as readonly string[]).includes(value);
}

export function normalizeMeetingVisibility(raw: unknown): MeetingVisibility {
  return isMeetingVisibility(raw) ? raw : DEFAULT_MEETING_VISIBILITY;
}

export type ConsentBlocker = 'title' | 'consentMethod' | 'consentAgreed' | null;

export function consentBlocker(input: {
  title: string;
  consentMethod: string;
  consentAgreed: boolean;
  strictConsentPolicy?: boolean | undefined;
}): ConsentBlocker {
  if (!isRecordObject(input)) return 'title';
  const titleRead = readOwnProperty(input, 'title');
  if (!titleRead.ok || !titleRead.present || typeof titleRead.value !== 'string') return 'title';
  const boundedTitle = sliceUtf16Prefix(titleRead.value, MAX_CONSENT_TITLE_SCAN_CHARS);
  if (stripInvisibleAndLoneSurrogates(boundedTitle).trim().length === 0) return 'title';

  const methodRead = readOwnProperty(input, 'consentMethod');
  if (!methodRead.ok || !methodRead.present || typeof methodRead.value !== 'string' || !CONSENT_METHOD_SET.has(methodRead.value)) {
    return 'consentMethod';
  }

  // Own-property-only read is intentional: ignore prototype-inherited policy values, default to non-strict only when absent/undefined/false, and fail closed to strict on non-boolean or throwing getters.
  const strictRead = readOwnProperty(input, 'strictConsentPolicy');
  const strictPolicy = !strictRead.ok || (strictRead.present && strictRead.value !== undefined && strictRead.value !== false);
  if (strictPolicy && methodRead.value === 'told_at_start') return 'consentMethod';

  const agreedRead = readOwnProperty(input, 'consentAgreed');
  if (!agreedRead.ok || !agreedRead.present || agreedRead.value !== true) return 'consentAgreed';
  return null;
}

export function noticeToCopy(language: RecordingNoticeLanguage): { text: string; version: string } {
  const lang: RecordingNoticeLanguage = language === 'en' ? 'en' : 'vi';
  return { text: RECORDING_NOTICE.text[lang], version: RECORDING_NOTICE.version };
}

export type CaptureKind = 'extension' | 'app' | 'desktop';

export interface CaptureHeld {
  kind: CaptureKind;
  since: string;
  // The recorder's own live capture (any kind), not someone else's: one recorder, one call at a time (#5917).
  own?: true;
}

const CAPTURE_KIND_LABELS: Readonly<Record<RecordingNoticeLanguage, Readonly<Record<CaptureKind, string>>>> = Object.freeze({
  vi: Object.freeze({
    extension: 'Tiện ích Ludy',
    app: 'Ứng dụng Ludy',
    desktop: 'Ứng dụng Ludy Desktop',
  }),
  en: Object.freeze({
    extension: 'The Ludy extension',
    app: 'The Ludy app',
    desktop: 'Ludy Desktop',
  }),
});

// Formats 409 CAPTURE_ALREADY_RUNNING for both Vietnamese and English locales without leaking any person name.
export function formatCaptureAlreadyRunning(details: CaptureHeld | null, language: RecordingNoticeLanguage = 'vi'): string {
  const lang: RecordingNoticeLanguage = language === 'en' ? 'en' : 'vi';
  if (isRecordObject(details)) {
    const sinceRead = readOwnProperty(details, 'since');
    const kindRead = readOwnProperty(details, 'kind');
    if (
      sinceRead.ok &&
      sinceRead.present &&
      typeof sinceRead.value === 'string' &&
      kindRead.ok &&
      kindRead.present &&
      isCaptureKind(kindRead.value)
    ) {
      const at = parseStrictIsoDate(sinceRead.value);
      if (at !== null) {
        const ownRead = readOwnProperty(details, 'own');
        if (ownRead.ok) {
          const time = formatConflictTime(at, lang);
          if (time !== null) {
            const labels = CAPTURE_KIND_LABELS[lang];
            const kindKey = kindRead.value;
            const kind = labels[kindKey];
            // A desktop holder may be the person's own capture that stopped without a goodbye (a crash, a restart, a closed lid): the server ends it after 90 seconds without a heartbeat, so starting again then works.
            if (ownRead.present && ownRead.value === true) {
              const hint =
                kindKey === 'desktop'
                  ? lang === 'en'
                    ? ' If it stopped suddenly (a crash or a restart), it ends by itself after about 90 seconds: press Start again then.'
                    : ' Nếu bản ghi đó vừa bị dừng đột ngột (máy tắt hoặc ứng dụng bị đóng), nó tự kết thúc sau khoảng 90 giây: hãy bấm Bắt đầu lại sau đó.'
                  : '';
              return lang === 'en'
                ? `You are already recording a meeting (${kind}, since ${time}). Stop that recording before starting a new one.${hint}`
                : `Bạn đang ghi một cuộc họp bằng ${kind} từ ${time}. Hãy dừng bản ghi đó trước khi bắt đầu bản ghi mới.${hint}`;
            }
            if (lang === 'en') {
              return `${kind} has been recording this meeting since ${time}. Ask them to share the running meeting instead of recording twice.${kindKey === 'desktop' ? ' If it is your own recording that stopped suddenly (a crash or a restart), it ends by itself after about 90 seconds: press Start again then.' : ''}`;
            }
            return `${kind} đang ghi cuộc họp này từ ${time}. Hãy dùng hoặc xin chia sẻ cuộc họp đang ghi đó thay vì ghi thêm bản thứ hai.${kindKey === 'desktop' ? ' Nếu đó là bản ghi của chính bạn vừa bị dừng đột ngột (máy tắt hoặc ứng dụng bị đóng), nó tự kết thúc sau khoảng 90 giây: hãy bấm Bắt đầu lại sau đó.' : ''}`;
          }
        }
      }
    }
  }
  return lang === 'en'
    ? 'This meeting is already being recorded somewhere else. Use that recording, or stop it before recording again.'
    : 'Cuộc họp này đang được ghi ở một nơi khác. Hãy dùng bản ghi đó, hoặc dừng nó trước khi ghi lại.';
}
