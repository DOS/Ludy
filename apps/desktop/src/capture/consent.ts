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
const INVISIBLE_TITLE_CHARS_RE = /[\p{Cc}\p{Cf}\u00AD]/gu;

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
  strictConsentPolicy?: boolean;
}): ConsentBlocker {
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.title !== 'string') return 'title';
  if (input.title.replace(INVISIBLE_TITLE_CHARS_RE, '').trim().length === 0) return 'title';
  if (typeof input.consentMethod !== 'string' || !CONSENT_METHOD_SET.has(input.consentMethod)) return 'consentMethod';
  const strictPolicy = input.strictConsentPolicy !== undefined && input.strictConsentPolicy !== false;
  if (strictPolicy && input.consentMethod === 'told_at_start') return 'consentMethod';
  if (input.consentAgreed !== true) return 'consentAgreed';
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
  if (details && typeof details === 'object' && !Array.isArray(details) && typeof details.since === 'string' && details.since.trim().length > 0) {
    const labels = CAPTURE_KIND_LABELS[lang];
    if (typeof details.kind === 'string' && Object.hasOwn(labels, details.kind)) {
      const at = new Date(details.since);
      if (Number.isFinite(at.getTime())) {
        const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const kind = labels[details.kind];
        // A desktop holder may be the person's own capture that stopped without a goodbye (a crash, a restart, a closed lid): the server ends it after 90 seconds without a heartbeat, so starting again then works.
        if (details.own === true) {
          const hint =
            details.kind === 'desktop'
              ? lang === 'en'
                ? ' If it stopped suddenly (a crash or a restart), it ends by itself after about 90 seconds: press Start again then.'
                : ' Nếu bản ghi đó vừa bị dừng đột ngột (máy tắt hoặc ứng dụng bị đóng), nó tự kết thúc sau khoảng 90 giây: hãy bấm Bắt đầu lại sau đó.'
              : '';
          return lang === 'en'
            ? `You are already recording a meeting (${kind}, since ${time}). Stop that recording before starting a new one.${hint}`
            : `Bạn đang ghi một cuộc họp bằng ${kind} từ ${time}. Hãy dừng bản ghi đó trước khi bắt đầu bản ghi mới.${hint}`;
        }
        if (lang === 'en') {
          return `${kind} has been recording this meeting since ${time}. Ask them to share the running meeting instead of recording twice.${details.kind === 'desktop' ? ' If it is your own recording that stopped suddenly (a crash or a restart), it ends by itself after about 90 seconds: press Start again then.' : ''}`;
        }
        return `${kind} đang ghi cuộc họp này từ ${time}. Hãy dùng hoặc xin chia sẻ cuộc họp đang ghi đó thay vì ghi thêm bản thứ hai.${details.kind === 'desktop' ? ' Nếu đó là bản ghi của chính bạn vừa bị dừng đột ngột (máy tắt hoặc ứng dụng bị đóng), nó tự kết thúc sau khoảng 90 giây: hãy bấm Bắt đầu lại sau đó.' : ''}`;
      }
    }
  }
  return lang === 'en'
    ? 'This meeting is already being recorded somewhere else. Use that recording, or stop it before recording again.'
    : 'Cuộc họp này đang được ghi ở một nơi khác. Hãy dùng bản ghi đó, hoặc dừng nó trước khi ghi lại.';
}
