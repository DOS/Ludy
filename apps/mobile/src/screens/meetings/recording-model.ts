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

export type MeetingLanguage = 'vi' | 'en';
export type MeetingConsentPolicy = 'standard' | 'strict';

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

const AUDIO_EXTENSIONS: Record<AcceptedMeetingAudioMimeType, string> = {
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
  'audio/wav': 'wav',
  'audio/aac': 'aac',
};

const AUDIO_MIME_ALIASES: Record<string, AcceptedMeetingAudioMimeType> = {
  'audio/mp4': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/x-m4a',
  'audio/mpeg': 'audio/mpeg',
  'audio/mp3': 'audio/mpeg',
  'audio/ogg': 'audio/ogg',
  'audio/webm': 'audio/webm',
  'audio/wav': 'audio/wav',
  'audio/x-wav': 'audio/wav',
  'audio/aac': 'audio/aac',
};

// oxlint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/g;
const LIVE_CONSENT_SET = new Set<string>(LIVE_CONSENT_METHODS);

export function isLiveConsentMethod(value: unknown): value is LiveConsentMethod {
  return typeof value === 'string' && LIVE_CONSENT_SET.has(value);
}

export function allowedConsentMethodsForPolicy(policy: MeetingConsentPolicy): readonly LiveConsentMethod[] {
  return policy === 'strict' ? WRITTEN_CONSENT_METHODS : LIVE_CONSENT_METHODS;
}

export function requiresPreRecordingConsentBox(policy: MeetingConsentPolicy): boolean {
  return policy === 'strict';
}

/**
 * Resolves the effective recording consent policy fail-closed:
 * - Always `'strict'` when server policy is `'strict'`.
 * - Fails closed to `'strict'` after observing `CONSENT_METHOD_NOT_ALLOWED` until a newer server response succeeds.
 * - Fails closed to `'strict'` when online and `consentPolicy.get` failed with no cached policy.
 * - Defaults to `'standard'` otherwise (online standard org or offline recording).
 */
export function resolveEffectiveConsentPolicy(input: {
  policy: MeetingConsentPolicy | null | undefined;
  isReadOnly: boolean;
  policyQueryError: boolean;
  strictFallbackAfterReject: boolean;
}): MeetingConsentPolicy {
  if (input.policy === 'strict') return 'strict';
  if (input.strictFallbackAfterReject) return 'strict';
  if (!input.isReadOnly && input.policyQueryError && !input.policy) return 'strict';
  return 'standard';
}

export function consentMethodAllowedForPolicy(policy: MeetingConsentPolicy, method: unknown): method is LiveConsentMethod {
  if (!isLiveConsentMethod(method)) return false;
  return policy === 'standard' || WRITTEN_CONSENT_METHODS.includes(method);
}

export function normalizeMeetingTitle(raw: string): string {
  return raw.replaceAll('\u0000', '').replace(/[\r\n\t]+/g, ' ').trim();
}

export function normalizePrefillTitle(raw: string | null | undefined): string {
  const cleaned = cleanMeetingTitleText(raw).replaceAll('\u0000', '');
  if (cleaned.length <= MEETING_TITLE_MAX) return cleaned;
  let end = MEETING_TITLE_MAX;
  const code = cleaned.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return cleaned.slice(0, end).trim();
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
  if (
    input.hasActiveRecording ||
    input.isRecorderBusy ||
    !input.prefill ||
    input.currentTitle.trim().length > 0 ||
    input.currentAgendaId !== null
  ) {
    return {
      applied: false,
      title: input.currentTitle,
      agendaId: input.currentAgendaId,
    };
  }
  const title = normalizePrefillTitle(input.prefill.title);
  const agendaId = isValidUuid(input.prefill.agendaId) ? input.prefill.agendaId.toLowerCase() : null;
  if (title === '' && agendaId === null) {
    return {
      applied: false,
      title: input.currentTitle,
      agendaId: input.currentAgendaId,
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
 * - Always requires a non-viewer role and a valid meeting title (1..200 chars).
 * - Under default `standard` org policy, allows 1-click start covered by Terms of Service,
 *   defaulting `consentMethod` to `'told_at_start'` and `consentNoticeVersion` to `CONSENT_NOTICE_VERSION`
 *   without requiring per-meeting consent checkbox interaction (still rejects `platform_notice` or unknown methods).
 * - Under `strict` org policy, requires an explicit written consent method (`in_invite`, `in_writing`, `in_call_chat`)
 *   and explicit confirmation (`consentConfirmed === true`).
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
  if (input.role === 'viewer') {
    return { ok: false, reason: 'viewer_forbidden' };
  }
  const title = normalizeMeetingTitle(input.title);
  if (title.length === 0) {
    return { ok: false, reason: 'empty_title' };
  }
  if (title.length > MEETING_TITLE_MAX) {
    return { ok: false, reason: 'title_too_long' };
  }
  if (input.consentPolicy !== 'strict') {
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
  if (!consentMethodAllowedForPolicy(input.consentPolicy, input.consentMethod)) {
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
  return AUDIO_MIME_ALIASES[base] ?? null;
}

export function sanitizeAudioFilename(
  raw: string | null | undefined,
  mimeType: AcceptedMeetingAudioMimeType,
): string {
  const cleaned = (typeof raw === 'string' ? raw : '')
    .replace(CONTROL_CHAR_RE, '')
    .replace(/(?:^|[\\/])\.\.(?=[\\/]|$)/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/^[._]+/, '')
    .trim();
  const withoutExt = cleaned.replace(/\.[a-z0-9]{1,8}$/i, '').replace(/^[._]+/, '').trim();
  const base = (withoutExt || 'ghi-am-cuoc-hop').slice(0, MAX_AUDIO_FILENAME_LENGTH);
  return `${base}.${AUDIO_EXTENSIONS[mimeType]}`;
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
  const bytes = asset.bytes ?? null;
  const uri = asset.uri ? asset.uri.trim() : null;

  if (!bytes && !isSafeLocalReceiptUri(uri)) {
    return { ok: false, reason: 'invalid_source' };
  }
  if (uri !== null && !isSafeLocalReceiptUri(uri)) {
    return { ok: false, reason: 'invalid_source' };
  }

  const effectiveSize = bytes ? bytes.byteLength : asset.sizeBytes;
  if (!Number.isFinite(effectiveSize) || effectiveSize <= 0) {
    return { ok: false, reason: 'empty' };
  }
  if (effectiveSize > MAX_MEETING_AUDIO_BYTES) {
    return { ok: false, reason: 'too_large' };
  }

  const mimeType = normalizeMeetingAudioMimeType(asset.mimeType);
  if (!mimeType) {
    return { ok: false, reason: 'unsupported_type' };
  }

  const lengthSeconds =
    typeof asset.durationMs === 'number' && Number.isFinite(asset.durationMs) && asset.durationMs > 0
      ? Math.max(1, Math.round(asset.durationMs / 1000))
      : null;

  return {
    ok: true,
    value: {
      uri,
      bytes,
      filename: sanitizeAudioFilename(asset.filename, mimeType),
      mimeType,
      sizeBytes: Math.trunc(effectiveSize),
      lengthSeconds,
    },
  };
}

export function formatRecordingClock(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '00:00';
  const totalSeconds = Math.floor(durationMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function elapsedSecondsFromDurationMs(durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  return Math.min(MAX_NOTE_ELAPSED_SECONDS, Math.floor(durationMs / 1000));
}

// oxlint-disable-next-line no-control-regex
const NOTE_WHITESPACE_RUN_RE = /[\s\u0085]+/g;
// oxlint-disable-next-line no-control-regex
const NOTE_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** Formats elapsed seconds as `[mm:ss]` (or `[h:mm:ss]` when >= 3600s), matching modules/meetings/src/notes.ts. */
export function formatNoteTimestamp(elapsedSeconds: number): string {
  const clamped = Number.isFinite(elapsedSeconds)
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
  const normalized = raw
    .replace(NOTE_WHITESPACE_RUN_RE, ' ')
    .replace(NOTE_CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length <= NOTES_APPEND_TEXT_MAX) return normalized;
  let end = NOTES_APPEND_TEXT_MAX;
  const code = normalized.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return normalized.slice(0, end).trim();
}

export function formatQuickNoteLine(elapsedSeconds: number, text?: string): string {
  const stamp = formatNoteTimestamp(elapsedSeconds);
  const cleanText = text ? sanitizeQuickNoteText(text) : '';
  return `${stamp} ${cleanText || '★'}`;
}

/** Counts Unicode code points of the combined note body, matching server NOTES_BODY_MAX enforcement. */
export function countNotesBodyPoints(notes: readonly PendingRecordingNote[]): number {
  if (notes.length === 0) return 0;
  const joined = notes.map((note) => formatQuickNoteLine(note.elapsedSeconds, note.text)).join('\n');
  return Array.from(joined).length;
}

export function sanitizePendingRecordingNotes(raw: unknown): PendingRecordingNote[] {
  if (!Array.isArray(raw)) return [];
  const valid: PendingRecordingNote[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const sec = obj['elapsedSeconds'];
    if (typeof sec !== 'number' || !Number.isInteger(sec) || sec < 0 || sec > MAX_NOTE_ELAPSED_SECONDS) {
      continue;
    }
    const cleanText = typeof obj['text'] === 'string' ? sanitizeQuickNoteText(obj['text']) : '';
    const candidate: PendingRecordingNote = cleanText ? { elapsedSeconds: sec, text: cleanText } : { elapsedSeconds: sec };
    if (countNotesBodyPoints([...valid, candidate]) > NOTES_BODY_MAX) {
      break;
    }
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
  const elapsedSeconds = elapsedSecondsFromDurationMs(input.durationMs);
  let note: PendingRecordingNote;
  if (input.text !== undefined) {
    const cleanText = sanitizeQuickNoteText(input.text);
    if (cleanText.length === 0) {
      return { ok: false, reason: 'empty_text' };
    }
    note = { elapsedSeconds, text: cleanText };
  } else {
    note = { elapsedSeconds };
  }
  const next = [...notes, note];
  const totalPoints = countNotesBodyPoints(next);
  if (totalPoints > NOTES_BODY_MAX) {
    return { ok: false, reason: 'too_long' };
  }
  return { ok: true, notes: next, note, totalPoints };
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
  if (!input.belongsToActiveScope) return input.sizeLabel;
  const trimmedTitle = input.title.trim();
  return trimmedTitle.length > 0 ? `${trimmedTitle} · ${input.sizeLabel}` : input.sizeLabel;
}

export interface RetryableQueueItemLike {
  id: string;
  status: 'queued' | 'uploading' | 'uploaded' | 'failed';
  retryable: boolean;
}

export const MIN_RETRY_ALL_FAILED_COUNT = 2;

export function selectRetryableFailedIds(items: readonly RetryableQueueItemLike[]): string[] {
  const ids: string[] = [];
  for (const item of items) {
    if (item.status === 'failed' && item.retryable) {
      ids.push(item.id);
    }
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
  if (item.status !== 'uploaded') return null;
  return isValidUuid(item.serverMeetingId) ? item.serverMeetingId.toLowerCase() : null;
}

export type QueueItemBusyAction = 'retry' | 'discard';

export function acquireQueueItemLock(
  locks: Readonly<Record<string, QueueItemBusyAction>>,
  itemId: string,
  action: QueueItemBusyAction,
): { acquired: boolean; next: Record<string, QueueItemBusyAction> } {
  if (!itemId || locks[itemId] !== undefined) {
    return { acquired: false, next: { ...locks } };
  }
  return { acquired: true, next: { ...locks, [itemId]: action } };
}

export function releaseQueueItemLock(
  locks: Readonly<Record<string, QueueItemBusyAction>>,
  itemId: string,
): Record<string, QueueItemBusyAction> {
  if (locks[itemId] === undefined) return { ...locks };
  const next = { ...locks };
  delete next[itemId];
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
  const newlyRejected: string[] = [];
  for (const item of items) {
    if (
      item.status === 'failed' &&
      item.lastErrorCode === 'CONSENT_METHOD_NOT_ALLOWED' &&
      !seenIds.has(item.id)
    ) {
      newlyRejected.push(item.id);
    }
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
  return (
    input.recorderState === 'idle' &&
    input.hasActiveRecording &&
    !input.startLockActive &&
    !input.actionLockActive
  );
}

/**
 * Flushes an unsaved `noteDraft` into `pendingNotes` at the recorded `durationMs` on Stop & Save.
 * Ignores whitespace-only drafts and preserves existing notes untouched if appending would exceed `NOTES_BODY_MAX`.
 */
export function flushDraftIntoPendingNotes(
  pendingNotes: readonly PendingRecordingNote[] | null | undefined,
  noteDraft: string,
  durationMs: number,
): PendingRecordingNote[] {
  const existing = pendingNotes ? [...pendingNotes] : [];
  if (noteDraft.trim().length === 0) {
    return existing;
  }
  const appended = appendPendingRecordingNote(existing, {
    durationMs,
    text: noteDraft,
  });
  return appended.ok ? appended.notes : existing;
}
