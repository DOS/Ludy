// SPDX-License-Identifier: AGPL-3.0-only
// A video file chosen in the audio field of the meeting form (a local Zoom or Teams MP4) keeps only its audio (#3337, hardened in #10949): the upload asks the server to
// extract it with `extract=audio`, and the video is never stored. Pure helpers, so the rule and the request's query are tested without a browser.
import { MAX_MEETING_AUDIO_BYTES, MAX_MEETING_VIDEO_BYTES } from '@ludy/kernel-contract';
import { isRecordingStopReason, type RecordingStopReason } from '@ludy/meeting-recorder';

export const MEETING_AUDIO_ACCEPT = 'audio/*,video/*,.mp3,.m4a,.wav,.aac,.ogg,.webm,.opus,.mp4,.mov,.m4v';
export const MEETING_VIDEO_ACCEPT = 'video/*,.mp4,.mov,.webm,.m4v';

const AUDIO_FILE_EXT = /\.(?:mp3|m4a|wav|aac|ogg|webm|opus|mp4|mov|m4v)$/i;
const VIDEO_FILE_EXT = /\.(?:mp4|mov|webm|m4v)$/i;
const ANY_VIDEO_TYPE = /^video\/[\w.+-]+$/i;
const ANY_AUDIO_TYPE = /^audio\/[\w.+-]+$/i;

export interface MeetingUploadProgress {
  loaded: number;
  total: number;
  percent: number;
  retrying?: boolean | undefined;
}

export interface MeetingUploadOptions {
  onProgress?: ((progress: MeetingUploadProgress) => void) | undefined;
  signal?: AbortSignal | undefined;
  orgSlug?: string | null | undefined;
}

export type MeetingMediaValidationError = 'empty' | 'type' | 'tooLarge';

const VIDEO_NAME = /\.(?:mp4|mov|m4v)$/i;
// The video types of a local Zoom, Teams or phone recording. Not every video/* type: a browser may type an Ogg or WebM audio file as video/ogg or
// video/webm, and that file is uploaded as audio as it always was (the server's container check for a video accepts only MP4, QuickTime and Matroska).
const VIDEO_TYPE = /^video\/(?:mp4|quicktime|x-m4v)$/i;
const AUDIO_TYPE = /^audio\//i;
const INVISIBLE_OR_CONTROL = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]/gu;

function cleanMimeType(raw: string): string {
  const semi = raw.indexOf(';');
  const base = semi === -1 ? raw : raw.slice(0, semi);
  return base.replace(INVISIBLE_OR_CONTROL, '').trim();
}

function cleanFileName(raw: string): string {
  return raw.replace(INVISIBLE_OR_CONTROL, '').trim();
}

// A video by its type or its name. An audio type (audio/mp4, .m4a) is never one: its audio is uploaded as it is.
export function needsAudioExtraction(file: { type: string; name: string }): boolean {
  if (file === null || typeof file !== 'object') return false;
  const rawType: unknown = file.type;
  const rawName: unknown = file.name;
  if (typeof rawType !== 'string' || typeof rawName !== 'string') return false;
  const type = cleanMimeType(rawType);
  if (AUDIO_TYPE.test(type)) return false;
  if (VIDEO_TYPE.test(type)) return true;
  return VIDEO_NAME.test(cleanFileName(rawName));
}

// The query of the raw-body upload: the kind and the length go in it, because the body is only the file.
export function mediaUploadQuery(input: { kind: 'audio' | 'video'; lengthSeconds?: number; stopReason?: RecordingStopReason; extractAudio?: boolean }): string {
  if (input === null || typeof input !== 'object') {
    throw new TypeError('mediaUploadQuery input must be an object');
  }
  const kind: unknown = input.kind;
  if (kind !== 'audio' && kind !== 'video') {
    throw new RangeError('mediaUploadQuery kind must be "audio" or "video"');
  }
  const query = new URLSearchParams({ kind });
  const rawLength: unknown = input.lengthSeconds;
  if (typeof rawLength === 'number' && Number.isFinite(rawLength) && rawLength >= 0) {
    const seconds = Math.floor(rawLength);
    if (Number.isSafeInteger(seconds)) {
      query.set('lengthSeconds', String(seconds === 0 ? 0 : seconds));
    }
  }
  const rawStopReason: unknown = input.stopReason;
  if (isRecordingStopReason(rawStopReason)) {
    query.set('stopReason', rawStopReason);
  }
  if (kind === 'audio' && input.extractAudio === true) {
    query.set('extract', 'audio');
  }
  return query.toString();
}

export function computeUploadProgress(loaded: number, total: number): MeetingUploadProgress {
  const safeTotal = typeof total === 'number' && Number.isFinite(total) && total > 0 ? total : 0;
  const rawLoaded = typeof loaded === 'number' && Number.isFinite(loaded) && loaded > 0 ? loaded : 0;
  const clampedLoaded = safeTotal > 0 ? Math.min(safeTotal, rawLoaded) : 0;
  // Floor so 100% appears only once every byte has been sent (avoid locking Cancel early at 99.5%).
  const percent = safeTotal > 0 ? Math.min(100, Math.max(0, Math.floor((clampedLoaded / safeTotal) * 100))) : 0;
  return { loaded: clampedLoaded, total: safeTotal, percent };
}

export function isMeetingUploadAborted(error: unknown): boolean {
  if (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError') {
    return true;
  }
  if (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError') {
    return true;
  }
  return false;
}

export function isMediaAlreadyRecorded(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'MEDIA_ALREADY_RECORDED';
}

export function validateMeetingMediaFile(
  kind: 'audio' | 'video',
  file: { type: string; name: string; size: number },
  limits?: { maxAudioBytes?: number; maxVideoBytes?: number },
): MeetingMediaValidationError | null {
  if (file === null || typeof file !== 'object') return 'type';
  const rawSize: unknown = file.size;
  if (typeof rawSize !== 'number' || !Number.isFinite(rawSize) || rawSize <= 0) {
    return 'empty';
  }
  const rawType: unknown = file.type;
  const rawName: unknown = file.name;
  const type = typeof rawType === 'string' ? cleanMimeType(rawType).toLowerCase() : '';
  const name = typeof rawName === 'string' ? cleanFileName(rawName) : '';

  const typeAccepted =
    kind === 'audio'
      ? ANY_AUDIO_TYPE.test(type) || ANY_VIDEO_TYPE.test(type) || AUDIO_FILE_EXT.test(name)
      : ANY_VIDEO_TYPE.test(type) || VIDEO_FILE_EXT.test(name);
  if (!typeAccepted) {
    return 'type';
  }

  const maxAudioBytes = limits?.maxAudioBytes ?? MAX_MEETING_AUDIO_BYTES;
  const maxVideoBytes = limits?.maxVideoBytes ?? MAX_MEETING_VIDEO_BYTES;
  const extractAudio = kind === 'audio' && needsAudioExtraction({ type, name });
  const maxBytes = kind === 'audio' && !extractAudio ? maxAudioBytes : maxVideoBytes;
  if (rawSize > maxBytes) {
    return 'tooLarge';
  }
  return null;
}

export function formatUploadBytes(
  bytes: number,
  formatNumber: (value: number) => string = (value) => String(value),
): string {
  const safe = typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1024) return `${formatNumber(Math.round(safe))} B`;
  const units = ['KB', 'MB', 'GB'] as const;
  let value = safe / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${formatNumber(Math.round(value * 10) / 10)} ${units[unitIndex]}`;
}
