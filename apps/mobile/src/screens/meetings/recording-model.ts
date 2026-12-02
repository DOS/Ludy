// SPDX-License-Identifier: AGPL-3.0-only
// Pure pre-audio consent gate validation, strict-org consent rules, and recorded audio asset validation for mobile Meetings (issue #4889, Slice 3b).

import type { MessageKey } from '../../i18n.ts';
import type { RecordedMeetingAudio } from '../../platform/audio-recorder.ts';
import { isSafeLocalReceiptUri } from '../../platform/media.ts';
import type { OrgRole } from '../conversations/model.ts';
import { type MeetingVisibility } from './model.ts';

export const MEETING_TITLE_MAX = 200;

/** Matches MAX_MEETING_AUDIO_BYTES (300 MiB) in packages/kernel-contract/src/index.ts. */
export const MAX_MEETING_AUDIO_BYTES = 300 * 1024 * 1024;
/** Matches DIRECT_UPLOAD_MAX_BYTES (4 MiB) in packages/kernel-contract/src/index.ts. */
export const DIRECT_MEETING_UPLOAD_MAX_BYTES = 4 * 1024 * 1024;
export const MAX_AUDIO_FILENAME_LENGTH = 180;

/** Matches CONSENT_NOTICE_VERSION in packages/kernel-contract/src/meetings.ts & packages/meeting-recorder/src/notice.ts. */
export const CONSENT_NOTICE_VERSION = '2026-11-v1';

export type MeetingLanguage = 'vi' | 'en';
export type MeetingConsentPolicy = 'standard' | 'strict';

export const LIVE_CONSENT_METHODS = ['told_at_start', 'in_invite', 'in_writing', 'in_call_chat'] as const;
export type LiveConsentMethod = (typeof LIVE_CONSENT_METHODS)[number];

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

export function consentMethodAllowedForPolicy(policy: MeetingConsentPolicy, method: unknown): method is LiveConsentMethod {
  if (!isLiveConsentMethod(method)) return false;
  return policy === 'standard' || WRITTEN_CONSENT_METHODS.includes(method);
}

export function normalizeMeetingTitle(raw: string): string {
  return raw.replaceAll('\u0000', '').replace(/[\r\n\t]+/g, ' ').trim();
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
 * Enforces ADR-0055 pre-audio consent rules before microphone capture can begin:
 * non-viewer role, valid meeting title (1..200 chars), live consent method allowed under org policy
 * (never `platform_notice`; never `told_at_start` under `strict` policy), and explicit confirmation.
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
