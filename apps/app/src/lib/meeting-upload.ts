// SPDX-License-Identifier: AGPL-3.0-only
// A video file chosen in the audio field of the meeting form (a local Zoom or Teams MP4) keeps only its audio (#3337, hardened in #10949): the upload asks the server to
// extract it with `extract=audio`, and the video is never stored. Pure helpers, so the rule and the request's query are tested without a browser.
import { isRecordingStopReason, type RecordingStopReason } from '@ludy/meeting-recorder';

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
