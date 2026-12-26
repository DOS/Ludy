// SPDX-License-Identifier: AGPL-3.0-only
// Pure pre-audio consent gate validation, strict-org consent rules, and recorded audio asset validation for mobile Meetings (issue #4889, Slice 3b).

import type { MessageKey } from '../../i18n.ts';
import type { AudioRecorderStatus, RecordedMeetingAudio } from '../../platform/audio-recorder.ts';
import { isSafeLocalReceiptUri } from '../../platform/media.ts';
import { isValidUuid, type OrgRole } from '../conversations/model.ts';
import {
  cleanMeetingTitleText,
  MEETING_TITLE_MAX,
  type MeetingVisibility,
  type RecordMeetingPrefill,
} from './model.ts';

export { MEETING_TITLE_MAX };
/** Matches NOTES_BODY_MAX and NOTES_APPEND_TEXT_MAX in packages/kernel-contract/src/meetings.ts. */
export const NOTES_BODY_MAX = 6000;
export const NOTES_APPEND_TEXT_MAX = 500;
export const MAX_NOTE_ELAPSED_SECONDS = 86_400;
/** Matches max meeting audio duration (24 hours) enforced by server schema. */
export const MAX_RECORDING_DURATION_SECONDS = 86_400;

export interface PendingRecordingNote {
  elapsedSeconds: number;
  text?: string;
}

/** Matches MAX_MEETING_AUDIO_BYTES (300 MiB) in packages/kernel-contract/src/index.ts. */
export const MAX_MEETING_AUDIO_BYTES = 300 * 1024 * 1024;
/** Matches DIRECT_UPLOAD_MAX_BYTES (4 MiB) in packages/kernel-contract/src/index.ts. */
export const DIRECT_MEETING_UPLOAD_MAX_BYTES = 4 * 1024 * 1024;
export const MAX_AUDIO_FILENAME_LENGTH = 180;

/** Matches CONSENT_NOTICE_VERSION in packages/kernel-contract/src/meetings.ts & packages/meeting-recorder/src/notice.ts. */
export const CONSENT_NOTICE_VERSION = '2026-11-v1';

export const MEETING_LANGUAGES = ['vi', 'en'] as const;
export type MeetingLanguage = (typeof MEETING_LANGUAGES)[number];
export const MEETING_VISIBILITIES = ['attendees', 'org'] as const;
export type MeetingConsentPolicy = 'standard' | 'strict';

const MEETING_LANGUAGE_SET = new Set<string>(MEETING_LANGUAGES);
const MEETING_VISIBILITY_SET = new Set<string>(MEETING_VISIBILITIES);
const RECORDING_ALLOWED_ROLES = new Set<string>(['owner', 'admin', 'member']);

export function isMeetingLanguage(value: unknown): value is MeetingLanguage {
  return typeof value === 'string' && MEETING_LANGUAGE_SET.has(value);
}

export function isMeetingVisibility(value: unknown): value is MeetingVisibility {
  return typeof value === 'string' && MEETING_VISIBILITY_SET.has(value);
}

function isAllowedRecordingRole(role: unknown): boolean {
  return typeof role === 'string' && RECORDING_ALLOWED_ROLES.has(role);
}

/** Built-in Vietnamese minutes templates (matches MEETING_SUMMARY_TEMPLATES in packages/kernel-contract/src/meeting-templates.ts). */
export const MEETING_SUMMARY_TEMPLATES = ['general', 'briefing', 'customer', 'supplier', 'one_on_one'] as const;
export type BuiltInSummaryTemplate = (typeof MEETING_SUMMARY_TEMPLATES)[number];
export const DEFAULT_SUMMARY_TEMPLATE: BuiltInSummaryTemplate = 'general';

const SUMMARY_TEMPLATE_SET = new Set<string>(MEETING_SUMMARY_TEMPLATES);

export function isBuiltInSummaryTemplate(value: unknown): value is BuiltInSummaryTemplate {
  return typeof value === 'string' && SUMMARY_TEMPLATE_SET.has(value);
}

export function normalizeSummaryTemplate(value: unknown): BuiltInSummaryTemplate {
  return isBuiltInSummaryTemplate(value) ? value : DEFAULT_SUMMARY_TEMPLATE;
}

export const LIVE_CONSENT_METHODS = ['told_at_start', 'in_invite', 'in_writing', 'in_call_chat'] as const;
export type LiveConsentMethod = (typeof LIVE_CONSENT_METHODS)[number];

export const DEFAULT_STANDARD_CONSENT_METHOD: LiveConsentMethod = 'told_at_start';
export const WRITTEN_CONSENT_METHODS: readonly LiveConsentMethod[] = ['in_invite', 'in_writing', 'in_call_chat'];

export const RECORDING_NOTICE_TEXT: Record<MeetingLanguage, string> = {
  vi: 'Cuộc họp này đang được ghi âm để lập biên bản. Nếu ai không đồng ý, xin báo ngay để chúng tôi dừng ghi.',
  en: 'This meeting is being recorded to prepare the minutes. If anyone does not agree, please say so now and we will stop recording.',
};

export const ACCEPTED_MEETING_AUDIO_MIME_TYPES = [
  'audio/mp4',
  'audio/x-m4a',
  'audio/mpeg',
  'audio/ogg',
  'audio/webm',
  'audio/wav',
  'audio/aac',
] as const;

export type AcceptedMeetingAudioMimeType = (typeof ACCEPTED_MEETING_AUDIO_MIME_TYPES)[number];

const AUDIO_EXTENSIONS = new Map<AcceptedMeetingAudioMimeType, string>([
  ['audio/mp4', 'm4a'],
  ['audio/x-m4a', 'm4a'],
  ['audio/mpeg', 'mp3'],
  ['audio/ogg', 'ogg'],
  ['audio/webm', 'webm'],
  ['audio/wav', 'wav'],
  ['audio/aac', 'aac'],
]);

const AUDIO_MIME_ALIASES = new Map<string, AcceptedMeetingAudioMimeType>([
  ['audio/mp4', 'audio/mp4'],
  ['audio/m4a', 'audio/mp4'],
  ['audio/x-m4a', 'audio/x-m4a'],
  ['audio/mpeg', 'audio/mpeg'],
  ['audio/mp3', 'audio/mpeg'],
  ['audio/ogg', 'audio/ogg'],
  ['audio/webm', 'audio/webm'],
  ['audio/wav', 'audio/wav'],
  ['audio/x-wav', 'audio/wav'],
  ['audio/aac', 'audio/aac'],
]);

const LIVE_CONSENT_SET = new Set<string>(LIVE_CONSENT_METHODS);

function isWhitespaceControlCode(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x85 ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function isStrippedBmpInvisibleOrControlCode(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x00ad ||
    code === 0x034f ||
    (code >= 0x0600 && code <= 0x0605) ||
    code === 0x061c ||
    code === 0x06dd ||
    code === 0x070f ||
    code === 0x0890 ||
    code === 0x0891 ||
    code === 0x08e2 ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    (code >= 0x200b && code <= 0x200f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb)
  );
}

function isStrippedSupplementaryCodePoint(cp: number): boolean {
  return (
    cp === 0x110bd ||
    cp === 0x110cd ||
    (cp >= 0x13430 && cp <= 0x1343f) ||
    (cp >= 0x1bca0 && cp <= 0x1bca3) ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    (cp >= 0xe0000 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

/**
 * Strips lone UTF-16 surrogates, C0/C1 controls, Unicode format/BiDi/tag controls, variation selectors,
 * and invisible fillers via a Hermes-safe UTF-16 loop (no Unicode property escapes or regex lookbehinds),
 * optionally turning whitespace/line-separator controls into spaces.
 */
function scrubUnsafeUnicodeText(value: string, replaceWhitespaceControls: boolean): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (!isStrippedSupplementaryCodePoint(cp)) {
            out += value.slice(i, i + 2);
          }
          i += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (replaceWhitespaceControls && isWhitespaceControlCode(code)) {
      out += ' ';
      continue;
    }
    if (isStrippedBmpInvisibleOrControlCode(code)) {
      continue;
    }
    out += value.charAt(i);
  }
  return out;
}

function sanitizeInlineText(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  return scrubUnsafeUnicodeText(raw, true)
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
}

function sanitizeFilenameSource(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  return scrubUnsafeUnicodeText(raw, false).normalize('NFC');
}

function truncateUtf16Safe(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  let end = maxLength;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return value.slice(0, end);
}

export function isLiveConsentMethod(value: unknown): value is LiveConsentMethod {
  return typeof value === 'string' && LIVE_CONSENT_SET.has(value);
}

export function allowedConsentMethodsForPolicy(policy: MeetingConsentPolicy): readonly LiveConsentMethod[] {
  return policy === 'standard' ? LIVE_CONSENT_METHODS : WRITTEN_CONSENT_METHODS;
}

export function requiresPreRecordingConsentBox(policy: MeetingConsentPolicy): boolean {
  return policy !== 'standard';
}

/**
 * Resolves the effective recording consent policy fail-closed:
 * - Always `'strict'` when `strictFallbackAfterReject` is not explicitly `false`.
 * - Returns `'standard'` only when server policy is explicitly `'standard'`,
 *   or when offline (`isReadOnly === true`) with no policy loaded and no query error.
 * - Fails closed to `'strict'` for any unknown/corrupted policy value or online query error/missing policy.
 */
export function resolveEffectiveConsentPolicy(input: {
  policy: MeetingConsentPolicy | null | undefined;
  isReadOnly: boolean;
  policyQueryError: boolean;
  strictFallbackAfterReject: boolean;
}): MeetingConsentPolicy {
  if (!input || typeof input !== 'object') return 'strict';
  if (input.strictFallbackAfterReject !== false) return 'strict';
  if (input.policy === 'standard') return 'standard';
  if (
    (input.policy === null || input.policy === undefined) &&
    input.isReadOnly === true &&
    input.policyQueryError === false
  ) {
    return 'standard';
  }
  return 'strict';
}

export function consentMethodAllowedForPolicy(policy: MeetingConsentPolicy, method: unknown): method is LiveConsentMethod {
  if (!isLiveConsentMethod(method)) return false;
  return policy === 'standard' || WRITTEN_CONSENT_METHODS.includes(method);
}

export function normalizeMeetingTitle(raw: string): string {
  return sanitizeInlineText(raw);
}

export function normalizePrefillTitle(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const cleaned = sanitizeInlineText(cleanMeetingTitleText(raw));
  return truncateUtf16Safe(cleaned, MEETING_TITLE_MAX).trim();
}

/**
 * Resolves one-tap prefill `{ title, agendaId }` onto RecordMeetingScreen while guaranteeing
 * that an active or busy recording session can never be overwritten or corrupted.
 */
export function resolveRecordPrefillDraft(input: {
  hasActiveRecording: boolean;
  isRecorderBusy: boolean;
  currentTitle: string;
  currentAgendaId: string | null;
  prefill: RecordMeetingPrefill | null | undefined;
}): {
  applied: boolean;
  title: string;
  agendaId: string | null;
} {
  if (!input || typeof input !== 'object') {
    return { applied: false, title: '', agendaId: null };
  }
  const currentTitle = typeof input.currentTitle === 'string' ? input.currentTitle : '';
  const currentAgendaId = typeof input.currentAgendaId === 'string' ? input.currentAgendaId : null;
  if (
    input.hasActiveRecording ||
    input.isRecorderBusy ||
    !input.prefill ||
    typeof input.prefill !== 'object' ||
    normalizeMeetingTitle(currentTitle).length > 0 ||
    currentAgendaId !== null
  ) {
    return {
      applied: false,
      title: currentTitle,
      agendaId: currentAgendaId,
    };
  }
  const title = normalizePrefillTitle(input.prefill.title);
  const agendaId = isValidUuid(input.prefill.agendaId) ? input.prefill.agendaId.toLowerCase() : null;
  if (title === '' && agendaId === null) {
    return {
      applied: false,
      title: currentTitle,
      agendaId: currentAgendaId,
    };
  }
  return {
    applied: true,
    title,
    agendaId,
  };
}

export type ConsentGateErrorReason =
  | 'viewer_forbidden'
  | 'empty_title'
  | 'title_too_long'
  | 'invalid_language'
  | 'invalid_visibility'
  | 'invalid_consent_method'
  | 'strict_policy_requires_written'
  | 'consent_not_confirmed';

export interface ValidatedConsentGate {
  title: string;
  language: MeetingLanguage;
  visibility: MeetingVisibility;
  consentMethod: LiveConsentMethod;
  consentNoticeVersion: string;
  consentConfirmed: true;
}

export type ConsentGateValidationResult =
  | { ok: true; value: ValidatedConsentGate }
  | { ok: false; reason: ConsentGateErrorReason };

/**
 * Enforces pre-audio recording validation before microphone capture can begin:
 * - Always requires an allowlisted non-viewer role (`owner`, `admin`, `member`),
 *   a valid meeting title (1..200 UTF-16 code units, matching server `zMeetingCreate`),
 *   and allowlisted language/visibility.
 * - Under explicit `standard` org policy, allows 1-click start covered by Terms of Service,
 *   defaulting `consentMethod` to `'told_at_start'` and `consentNoticeVersion` to `CONSENT_NOTICE_VERSION`
 *   without requiring per-meeting consent checkbox interaction (still rejects `platform_notice` or unknown methods).
 * - Under `strict` or any unknown/non-standard org policy (fail closed), requires an explicit written consent
 *   method (`in_invite`, `in_writing`, `in_call_chat`) and explicit confirmation (`consentConfirmed === true`).
 */
export function validatePreRecordingConsent(input: {
  title: string;
  language: MeetingLanguage;
  visibility: MeetingVisibility;
  consentMethod: string | null | undefined;
  consentConfirmed: boolean;
  consentPolicy: MeetingConsentPolicy;
  role: OrgRole;
}): ConsentGateValidationResult {
  if (!input || typeof input !== 'object' || !isAllowedRecordingRole(input.role)) {
    return { ok: false, reason: 'viewer_forbidden' };
  }
  const title = normalizeMeetingTitle(input.title);
  if (title.length === 0) {
    return { ok: false, reason: 'empty_title' };
  }
  // Matches server `zMeetingCreate.title` (`z.string().trim().min(1).max(200)`) and queue rehydration
  // (`recording-queue.ts` UTF-16 slice) so a captured recording is never rejected post-capture.
  if (title.length > MEETING_TITLE_MAX) {
    return { ok: false, reason: 'title_too_long' };
  }
  if (!isMeetingLanguage(input.language)) {
    return { ok: false, reason: 'invalid_language' };
  }
  if (!isMeetingVisibility(input.visibility)) {
    return { ok: false, reason: 'invalid_visibility' };
  }
  if (input.consentPolicy === 'standard') {
    if (input.consentMethod !== null && input.consentMethod !== undefined && !isLiveConsentMethod(input.consentMethod)) {
      return { ok: false, reason: 'invalid_consent_method' };
    }
    const resolvedMethod: LiveConsentMethod = isLiveConsentMethod(input.consentMethod)
      ? input.consentMethod
      : DEFAULT_STANDARD_CONSENT_METHOD;
    return {
      ok: true,
      value: {
        title,
        language: input.language,
        visibility: input.visibility,
        consentMethod: resolvedMethod,
        consentNoticeVersion: CONSENT_NOTICE_VERSION,
        consentConfirmed: true,
      },
    };
  }
  if (!isLiveConsentMethod(input.consentMethod)) {
    return { ok: false, reason: 'invalid_consent_method' };
  }
  if (!consentMethodAllowedForPolicy('strict', input.consentMethod)) {
    return { ok: false, reason: 'strict_policy_requires_written' };
  }
  if (input.consentConfirmed !== true) {
    return { ok: false, reason: 'consent_not_confirmed' };
  }
  return {
    ok: true,
    value: {
      title,
      language: input.language,
      visibility: input.visibility,
      consentMethod: input.consentMethod,
      consentNoticeVersion: CONSENT_NOTICE_VERSION,
      consentConfirmed: true,
    },
  };
}

export function normalizeMeetingAudioMimeType(raw: string | null | undefined): AcceptedMeetingAudioMimeType | null {
  if (typeof raw !== 'string') return null;
  const base = (raw.split(';')[0] ?? '').trim().toLowerCase();
  return AUDIO_MIME_ALIASES.get(base) ?? null;
}

export function sanitizeAudioFilename(
  raw: string | null | undefined,
  mimeType: AcceptedMeetingAudioMimeType,
): string {
  const cleaned = sanitizeFilenameSource(raw)
    .replace(/(?:^|[\\/])\.\.(?=[\\/]|$)/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/^[._]+/, '')
    .trim();
  const withoutExt = cleaned.replace(/\.[a-z0-9]{1,8}$/i, '').replace(/^[._]+/, '').trim();
  const base = truncateUtf16Safe(withoutExt || 'ghi-am-cuoc-hop', MAX_AUDIO_FILENAME_LENGTH).trim() || 'ghi-am-cuoc-hop';
  const ext = AUDIO_EXTENSIONS.get(mimeType) ?? 'm4a';
  return `${base}.${ext}`;
}

export type AudioAssetValidationReason = 'empty' | 'too_large' | 'unsupported_type' | 'invalid_source';

export interface ValidatedRecordedAudio {
  uri: string | null;
  bytes: Uint8Array | null;
  filename: string;
  mimeType: AcceptedMeetingAudioMimeType;
  sizeBytes: number;
  lengthSeconds: number | null;
}

export type AudioAssetValidationResult =
  | { ok: true; value: ValidatedRecordedAudio }
  | { ok: false; reason: AudioAssetValidationReason };

export function validateRecordedAudioAsset(asset: RecordedMeetingAudio): AudioAssetValidationResult {
  if (!asset || typeof asset !== 'object') {
    return { ok: false, reason: 'invalid_source' };
  }
  if (asset.bytes !== undefined && asset.bytes !== null && !(asset.bytes instanceof Uint8Array)) {
    return { ok: false, reason: 'invalid_source' };
  }
  if (asset.uri !== undefined && asset.uri !== null && typeof asset.uri !== 'string') {
    return { ok: false, reason: 'invalid_source' };
  }

  const bytes = asset.bytes instanceof Uint8Array ? asset.bytes : null;
  const uri = typeof asset.uri === 'string' && asset.uri.length > 0 ? asset.uri.trim() : null;

  if (!bytes && !isSafeLocalReceiptUri(uri)) {
    return { ok: false, reason: 'invalid_source' };
  }
  if (uri !== null && !isSafeLocalReceiptUri(uri)) {
    return { ok: false, reason: 'invalid_source' };
  }

  const rawSize = bytes ? bytes.byteLength : asset.sizeBytes;
  if (typeof rawSize !== 'number' || !Number.isFinite(rawSize)) {
    return { ok: false, reason: 'empty' };
  }
  if (rawSize > MAX_MEETING_AUDIO_BYTES) {
    return { ok: false, reason: 'too_large' };
  }
  const sizeBytes = Math.trunc(rawSize);
  if (sizeBytes <= 0) {
    return { ok: false, reason: 'empty' };
  }

  const mimeType = normalizeMeetingAudioMimeType(asset.mimeType);
  if (!mimeType) {
    return { ok: false, reason: 'unsupported_type' };
  }

  const lengthSeconds =
    typeof asset.durationMs === 'number' && Number.isFinite(asset.durationMs) && asset.durationMs > 0
      ? Math.min(MAX_RECORDING_DURATION_SECONDS, Math.max(1, Math.round(asset.durationMs / 1000)))
      : null;

  return {
    ok: true,
    value: {
      uri,
      bytes,
      filename: sanitizeAudioFilename(asset.filename, mimeType),
      mimeType,
      sizeBytes,
      lengthSeconds,
    },
  };
}

export function formatRecordingClock(durationMs: number): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return '00:00';
  const totalSeconds = Math.min(MAX_RECORDING_DURATION_SECONDS, Math.floor(durationMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function elapsedSecondsFromDurationMs(durationMs: number): number {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) return 0;
  return Math.min(MAX_NOTE_ELAPSED_SECONDS, Math.floor(durationMs / 1000));
}

/** Formats elapsed seconds as `[mm:ss]` (or `[h:mm:ss]` when >= 3600s), matching modules/meetings/src/notes.ts. */
export function formatNoteTimestamp(elapsedSeconds: number): string {
  const clamped =
    typeof elapsedSeconds === 'number' && Number.isFinite(elapsedSeconds)
      ? Math.min(MAX_NOTE_ELAPSED_SECONDS, Math.max(0, Math.floor(elapsedSeconds)))
      : 0;
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `[${hours}:${mm}:${ss}]` : `[${mm}:${ss}]`;
}

/** Sanitizes a quick note line to match server `notesAppend` normalization and NOTES_APPEND_TEXT_MAX UTF-16 bound. */
export function sanitizeQuickNoteText(raw: string): string {
  const normalized = sanitizeInlineText(raw);
  if (normalized.length <= NOTES_APPEND_TEXT_MAX) return normalized;
  return truncateUtf16Safe(normalized, NOTES_APPEND_TEXT_MAX).trim();
}

export function formatQuickNoteLine(elapsedSeconds: number, text?: string): string {
  const stamp = formatNoteTimestamp(elapsedSeconds);
  const cleanText = typeof text === 'string' ? sanitizeQuickNoteText(text) : '';
  return `${stamp} ${cleanText || '★'}`;
}

/** Counts Unicode code points of the combined note body, matching server NOTES_BODY_MAX enforcement. */
export function countNotesBodyPoints(notes: readonly PendingRecordingNote[]): number {
  if (!Array.isArray(notes) || notes.length === 0) return 0;
  let total = 0;
  for (let i = 0; i < notes.length; i += 1) {
    const note = notes[i];
    if (!note || typeof note !== 'object') continue;
    if (total > 0) total += 1;
    total += Array.from(formatQuickNoteLine(note.elapsedSeconds, note.text)).length;
  }
  return total;
}

export function sanitizePendingRecordingNotes(raw: unknown): PendingRecordingNote[] {
  if (!Array.isArray(raw)) return [];
  const valid: PendingRecordingNote[] = [];
  let runningPoints = 0;
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const sec = obj['elapsedSeconds'];
    if (typeof sec !== 'number' || !Number.isInteger(sec) || sec < 0 || sec > MAX_NOTE_ELAPSED_SECONDS) {
      continue;
    }
    const cleanText = typeof obj['text'] === 'string' ? sanitizeQuickNoteText(obj['text']) : '';
    const candidate: PendingRecordingNote = cleanText ? { elapsedSeconds: sec, text: cleanText } : { elapsedSeconds: sec };
    const linePoints = Array.from(formatQuickNoteLine(candidate.elapsedSeconds, candidate.text)).length;
    const nextPoints = valid.length === 0 ? linePoints : runningPoints + 1 + linePoints;
    if (nextPoints > NOTES_BODY_MAX) {
      break;
    }
    runningPoints = nextPoints;
    valid.push(candidate);
  }
  return valid;
}

export function appendPendingRecordingNote(
  notes: readonly PendingRecordingNote[],
  input: { durationMs: number; text?: string },
):
  | { ok: true; notes: PendingRecordingNote[]; note: PendingRecordingNote; totalPoints: number }
  | { ok: false; reason: 'empty_text' | 'too_long' } {
  const safeNotes = Array.isArray(notes) ? notes : [];
  const durationMs = input && typeof input === 'object' ? input.durationMs : 0;
  const elapsedSeconds = elapsedSecondsFromDurationMs(durationMs);
  let note: PendingRecordingNote;
  if (input && typeof input === 'object' && input.text !== undefined) {
    const cleanText = sanitizeQuickNoteText(input.text);
    if (cleanText.length === 0) {
      return { ok: false, reason: 'empty_text' };
    }
    note = { elapsedSeconds, text: cleanText };
  } else {
    note = { elapsedSeconds };
  }
  const next = [...safeNotes, note];
  const totalPoints = countNotesBodyPoints(next);
  if (totalPoints > NOTES_BODY_MAX) {
    return { ok: false, reason: 'too_long' };
  }
  return { ok: true, notes: next, note, totalPoints };
}

export const MOBILE_MOMENT_TAGS = ['important', 'action', 'decision', 'pricing'] as const;
export type MobileMomentTag = (typeof MOBILE_MOMENT_TAGS)[number];

const MOBILE_MOMENT_TAG_SET = new Set<string>(MOBILE_MOMENT_TAGS);

const MOMENT_TAG_PREFIX_LABELS: Record<'vi' | 'en', Record<MobileMomentTag, string>> = {
  vi: {
    important: 'Quan trọng',
    action: 'Việc cần làm',
    decision: 'Quyết định',
    pricing: 'Giá/Chốt',
  },
  en: {
    important: 'Important',
    action: 'Action',
    decision: 'Decision',
    pricing: 'Pricing/Deal',
  },
};

const KNOWN_LEADING_MOMENT_TAG_LABELS = new Set<string>([
  'quan trọng',
  'việc cần làm',
  'quyết định',
  'giá/chốt',
  'câu hỏi',
  'important',
  'action',
  'action item',
  'decision',
  'pricing/deal',
  'pricing',
  'deal',
  'question',
]);

const ENGLISH_LOCALE_RE = /^en(?:[-_][a-z0-9]{1,8})*$/i;

export function isMobileMomentTag(value: unknown): value is MobileMomentTag {
  return typeof value === 'string' && MOBILE_MOMENT_TAG_SET.has(value);
}

export function momentTagLabelKey(tag: MobileMomentTag): `meetings.record.momentTag.${MobileMomentTag}` {
  switch (tag) {
    case 'important':
      return 'meetings.record.momentTag.important';
    case 'action':
      return 'meetings.record.momentTag.action';
    case 'decision':
      return 'meetings.record.momentTag.decision';
    case 'pricing':
      return 'meetings.record.momentTag.pricing';
  }
}

function resolveMomentLocale(locale: unknown): 'vi' | 'en' {
  if (typeof locale !== 'string') return 'vi';
  const cleaned = sanitizeInlineText(locale);
  return ENGLISH_LOCALE_RE.test(cleaned) ? 'en' : 'vi';
}

export function formatMomentTagPrefix(tag: MobileMomentTag, locale: MeetingLanguage = 'vi'): string {
  if (!isMobileMomentTag(tag)) return '';
  const lang = resolveMomentLocale(locale);
  return `[${MOMENT_TAG_PREFIX_LABELS[lang][tag]}]`;
}

function stripLeadingMomentTags(cleanedText: string): string {
  let rest = cleanedText;
  while (rest.startsWith('[')) {
    const closeIdx = rest.indexOf(']');
    if (closeIdx <= 1 || closeIdx > 40) break;
    const inner = rest.slice(1, closeIdx).trim().toLowerCase().replace(/\s*\/\s*/g, '/');
    if (!KNOWN_LEADING_MOMENT_TAG_LABELS.has(inner)) break;
    const nextChar = rest.charAt(closeIdx + 1);
    if (nextChar !== '' && nextChar !== ' ') break;
    rest = rest.slice(closeIdx + 1).trim();
  }
  return rest;
}

export type AppendPendingMomentNoteResult =
  | {
      ok: true;
      notes: PendingRecordingNote[];
      note: PendingRecordingNote;
      totalPoints: number;
      includedDraft: boolean;
    }
  | { ok: false; reason: 'invalid_tag' | 'too_long' };

export function appendPendingMomentNote(
  notes: readonly PendingRecordingNote[],
  input: {
    durationMs: number;
    tag: MobileMomentTag;
    locale?: MeetingLanguage;
    draftText?: string;
  },
): AppendPendingMomentNoteResult {
  if (!input || typeof input !== 'object' || !isMobileMomentTag(input.tag)) {
    return { ok: false, reason: 'invalid_tag' };
  }
  const prefix = formatMomentTagPrefix(input.tag, input.locale ?? 'vi');
  const cleanDraft = typeof input.draftText === 'string' ? sanitizeInlineText(input.draftText) : '';
  const body = cleanDraft.length > 0 ? stripLeadingMomentTags(cleanDraft) : '';
  const combined = body.length > 0 ? sanitizeQuickNoteText(`${prefix} ${body}`) : prefix;
  const result = appendPendingRecordingNote(notes, {
    durationMs: input.durationMs,
    text: combined,
  });
  if (!result.ok) {
    return { ok: false, reason: 'too_long' };
  }
  return {
    ok: true,
    notes: result.notes,
    note: result.note,
    totalPoints: result.totalPoints,
    includedDraft: cleanDraft.length > 0,
  };
}

export function consentMethodLabelKey(method: LiveConsentMethod): MessageKey {
  switch (method) {
    case 'told_at_start':
      return 'meetings.record.consentMethod.toldAtStart';
    case 'in_invite':
      return 'meetings.record.consentMethod.inInvite';
    case 'in_writing':
      return 'meetings.record.consentMethod.inWriting';
    case 'in_call_chat':
      return 'meetings.record.consentMethod.inCallChat';
  }
}

export function summaryTemplateLabelKey(
  template: BuiltInSummaryTemplate,
): `meetings.record.template.${BuiltInSummaryTemplate}` {
  return `meetings.record.template.${template}`;
}

/**
 * Formats held-recording metadata safely: when a held recording belongs to another org or user,
 * never expose its confidential meeting title on the active org's screen (show file size only).
 */
export function formatHeldRecordingMetaLine(input: {
  belongsToActiveScope: boolean;
  title: string;
  sizeLabel: string;
}): string {
  if (!input || typeof input !== 'object') return '';
  const cleanSizeLabel = sanitizeInlineText(input.sizeLabel);
  if (input.belongsToActiveScope !== true) return cleanSizeLabel;
  const cleanTitle = sanitizeInlineText(input.title);
  if (cleanTitle.length > 0 && cleanSizeLabel.length > 0) {
    return `${cleanTitle} · ${cleanSizeLabel}`;
  }
  return cleanTitle || cleanSizeLabel;
}

export interface RetryableQueueItemLike {
  id: string;
  status: 'queued' | 'uploading' | 'uploaded' | 'failed';
  retryable: boolean;
}

export const MIN_RETRY_ALL_FAILED_COUNT = 2;

export function selectRetryableFailedIds(items: readonly RetryableQueueItemLike[]): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.status !== 'failed' || item.retryable !== true) continue;
    if (typeof item.id !== 'string' || item.id.trim().length === 0) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    ids.push(item.id);
  }
  return ids;
}

export function shouldShowRetryAllFailed(items: readonly RetryableQueueItemLike[]): boolean {
  return selectRetryableFailedIds(items).length >= MIN_RETRY_ALL_FAILED_COUNT;
}

export interface OpenableQueueItemLike {
  status: 'queued' | 'uploading' | 'uploaded' | 'failed';
  serverMeetingId: string | null;
}

export function resolveOpenableUploadedMeetingId(item: OpenableQueueItemLike): string | null {
  if (!item || typeof item !== 'object' || item.status !== 'uploaded') return null;
  return isValidUuid(item.serverMeetingId) ? item.serverMeetingId.toLowerCase() : null;
}

export type QueueItemBusyAction = 'retry' | 'discard';

function isQueueItemBusyAction(value: unknown): value is QueueItemBusyAction {
  return value === 'retry' || value === 'discard';
}

function cloneQueueLocks(
  locks: Readonly<Record<string, QueueItemBusyAction>> | null | undefined,
): Record<string, QueueItemBusyAction> {
  const copy: Record<string, QueueItemBusyAction> = {};
  if (!locks || typeof locks !== 'object' || Array.isArray(locks)) return copy;
  for (const key of Object.keys(locks)) {
    const value = locks[key];
    if (isQueueItemBusyAction(value)) {
      Object.defineProperty(copy, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return copy;
}

export function acquireQueueItemLock(
  locks: Readonly<Record<string, QueueItemBusyAction>>,
  itemId: string,
  action: QueueItemBusyAction,
): { acquired: boolean; next: Record<string, QueueItemBusyAction> } {
  const next = cloneQueueLocks(locks);
  if (typeof itemId !== 'string' || itemId.trim().length === 0 || !isQueueItemBusyAction(action)) {
    return { acquired: false, next };
  }
  if (Object.hasOwn(next, itemId)) {
    return { acquired: false, next };
  }
  Object.defineProperty(next, itemId, {
    value: action,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return { acquired: true, next };
}

export function releaseQueueItemLock(
  locks: Readonly<Record<string, QueueItemBusyAction>>,
  itemId: string,
): Record<string, QueueItemBusyAction> {
  const next = cloneQueueLocks(locks);
  if (typeof itemId !== 'string' || itemId.trim().length === 0) {
    return next;
  }
  if (Object.hasOwn(next, itemId)) {
    delete next[itemId];
  }
  return next;
}

export interface ConsentRejectionQueueItemLike {
  id: string;
  status: 'queued' | 'uploading' | 'uploaded' | 'failed';
  lastErrorCode: string | null;
}

export function collectNewConsentRejectionIds(
  items: readonly ConsentRejectionQueueItemLike[],
  seenIds: ReadonlySet<string>,
): string[] {
  if (!Array.isArray(items)) return [];
  const hasSeen = (id: string): boolean => Boolean(seenIds && typeof seenIds.has === 'function' && seenIds.has(id));
  const added = new Set<string>();
  const newlyRejected: string[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.status !== 'failed' || item.lastErrorCode !== 'CONSENT_METHOD_NOT_ALLOWED') continue;
    if (typeof item.id !== 'string' || item.id.trim().length === 0) continue;
    if (hasSeen(item.id) || added.has(item.id)) continue;
    added.add(item.id);
    newlyRejected.push(item.id);
  }
  return newlyRejected;
}

/**
 * Returns true only when the native recorder has reconciled to `'idle'`,
 * `activeRecordingStore` still holds an entry, and no start/stop/pause/discard lock is held.
 */
export function shouldClearOrphanedActiveRecording(input: {
  recorderState: AudioRecorderStatus['state'];
  hasActiveRecording: boolean;
  startLockActive: boolean;
  actionLockActive: boolean;
}): boolean {
  if (!input || typeof input !== 'object') return false;
  return (
    input.recorderState === 'idle' &&
    input.hasActiveRecording === true &&
    input.startLockActive === false &&
    input.actionLockActive === false
  );
}

/**
 * Flushes an unsaved `noteDraft` into `pendingNotes` at the recorded `durationMs` on Stop & Save.
 * Ignores whitespace-only or invisible-only drafts and preserves existing notes untouched if appending would exceed `NOTES_BODY_MAX`.
 */
export function flushDraftIntoPendingNotes(
  pendingNotes: readonly PendingRecordingNote[] | null | undefined,
  noteDraft: string,
  durationMs: number,
): PendingRecordingNote[] {
  const existing = Array.isArray(pendingNotes) ? [...pendingNotes] : [];
  if (typeof noteDraft !== 'string' || sanitizeQuickNoteText(noteDraft).length === 0) {
    return existing;
  }
  const appended = appendPendingRecordingNote(existing, {
    durationMs,
    text: noteDraft,
  });
  return appended.ok ? appended.notes : existing;
}
