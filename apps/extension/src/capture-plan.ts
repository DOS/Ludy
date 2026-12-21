// SPDX-License-Identifier: AGPL-3.0-only
// What a recording captures, decided in one place. "Ghi cả video" is off by default; with it off no video track is ever
// requested, so none can be recorded, stored or uploaded (plan section 6: video only when the person ticks it).
import { pickRecorderMime, type RecordingKind } from '@ludy/meeting-recorder';

const AUDIO_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
] as const;

const VIDEO_MIME_CANDIDATES = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4',
] as const;

const MAX_STREAM_ID_LENGTH = 2048;
const MAX_MIME_TYPE_LENGTH = 256;
const MIME_SUBTYPE_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,126}$/;
const MIME_PARAM_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MIME_PARAM_VALUE_RE = /^[A-Za-z0-9._+/-]+(?:, ?[A-Za-z0-9._+/-]+)*$/;
// Catch remaining Unicode format characters (such as interlinear annotation anchors U+FFF9-U+FFFB) and
// variation selectors (such as Mongolian free variation selectors U+180B-U+180D, U+180F) (#10982).
const EXTRA_FORMAT_OR_VARIATION_RE = /[\p{Cf}\p{Variation_Selector}]/u;

function hasUnsafeControlOrInvisibleChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      const codePoint = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
      if (
        (codePoint >= 0xe0000 && codePoint <= 0xe007f) ||
        (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
      ) {
        return true;
      }
      i += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x00ad ||
      code === 0x034f ||
      code === 0x061c ||
      code === 0x115f ||
      code === 0x1160 ||
      code === 0x180e ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x2028 && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x206f) ||
      code === 0x2800 ||
      code === 0x3164 ||
      (code >= 0xfe00 && code <= 0xfe0f) ||
      code === 0xfeff ||
      code === 0xffa0
    ) {
      return true;
    }
  }
  return EXTRA_FORMAT_OR_VARIATION_RE.test(value);
}

function assertValidStreamId(streamId: unknown): string {
  if (
    typeof streamId !== 'string' ||
    streamId.length === 0 ||
    streamId.length > MAX_STREAM_ID_LENGTH ||
    streamId.trim().length === 0 ||
    hasUnsafeControlOrInvisibleChar(streamId)
  ) {
    throw new RangeError(
      'Invalid tab capture streamId: expected a non-empty bounded string without control or invisible characters',
    );
  }
  return streamId;
}

function isSafeMimeForKind(candidate: unknown, expectedPrefix: `${RecordingKind}/`): candidate is string {
  if (
    typeof candidate !== 'string' ||
    candidate.length === 0 ||
    candidate.length > MAX_MIME_TYPE_LENGTH ||
    !candidate.startsWith(expectedPrefix) ||
    candidate.endsWith(' ')
  ) {
    return false;
  }
  const segments = candidate.slice(expectedPrefix.length).split(';');
  const rawSubtype = segments[0] ?? '';
  const subtype = segments.length > 1 ? rawSubtype.replace(/ +$/, '') : rawSubtype;
  if (!MIME_SUBTYPE_RE.test(subtype)) {
    return false;
  }
  for (let i = 1; i < segments.length; i += 1) {
    const param = (segments[i] ?? '').replace(/^ +| +$/g, '');
    const eqIdx = param.indexOf('=');
    if (eqIdx <= 0) return false;
    const key = param.slice(0, eqIdx);
    const rawValue = param.slice(eqIdx + 1);
    if (!MIME_PARAM_NAME_RE.test(key)) return false;
    const innerValue =
      rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')
        ? rawValue.slice(1, -1)
        : rawValue;
    if (!MIME_PARAM_VALUE_RE.test(innerValue)) return false;
  }
  return true;
}

function readOwn(record: Record<string, unknown>, key: string): unknown {
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    // A throwing own getter or Proxy trap reads as missing: no streamId (RangeError) and no video.
    return undefined;
  }
}

function makeTabSource(streamId: string): { mandatory: { chromeMediaSource: 'tab'; chromeMediaSourceId: string } } {
  return { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } };
}

export function recorderMimeCandidates(
  isTypeSupported: (type: string) => boolean,
  kind: RecordingKind,
): Array<string | undefined> {
  const normalizedKind: RecordingKind = kind === 'video' ? 'video' : 'audio';
  const expectedPrefix: `${RecordingKind}/` = `${normalizedKind}/`;
  const pool = normalizedKind === 'video' ? VIDEO_MIME_CANDIDATES : AUDIO_MIME_CANDIDATES;

  const probeCache = new Map<string, boolean>();
  const safeSupports = (type: string): boolean => {
    if (typeof isTypeSupported !== 'function') return false;
    const cached = probeCache.get(type);
    if (cached !== undefined) return cached;
    let supported = false;
    try {
      supported = isTypeSupported(type) === true;
    } catch {
      supported = false;
    }
    probeCache.set(type, supported);
    return supported;
  };

  let rawPreferred: unknown;
  try {
    rawPreferred = pickRecorderMime(safeSupports, normalizedKind);
  } catch {
    rawPreferred = undefined;
  }
  const preferred = isSafeMimeForKind(rawPreferred, expectedPrefix) ? rawPreferred : undefined;

  const ordered: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (candidate: string): void => {
    if (!isSafeMimeForKind(candidate, expectedPrefix) || seen.has(candidate)) return;
    seen.add(candidate);
    ordered.push(candidate);
  };

  if (preferred !== undefined) {
    addCandidate(preferred);
  }
  for (const type of pool) {
    if (safeSupports(type)) {
      addCandidate(type);
    }
  }
  return [...ordered, undefined];
}

export interface CapturePlan {
  kind: RecordingKind;
  // The preferred type to ask MediaRecorder for (undefined: the browser's own).
  mimeType: string | undefined;
  // Ordered MIME candidates ending with undefined (browser default) for MediaRecorder fallback.
  mimeCandidates: Array<string | undefined>;
  // Constraints for the tab's stream: a video track only with the tick.
  tabConstraints: { audio: { mandatory: { chromeMediaSource: 'tab'; chromeMediaSourceId: string } }; video: false | { mandatory: { chromeMediaSource: 'tab'; chromeMediaSourceId: string } } };
}

export function capturePlan(input: { streamId: string; keepVideo: boolean; isTypeSupported: (type: string) => boolean }): CapturePlan {
  const rawInput: unknown = input;
  if (typeof rawInput !== 'object' || rawInput === null) {
    throw new RangeError('Invalid capturePlan input: expected an object with a valid streamId');
  }
  let isArrayInput = false;
  try {
    isArrayInput = Array.isArray(rawInput);
  } catch {
    throw new RangeError('Invalid capturePlan input: expected an object with a valid streamId');
  }
  if (isArrayInput) {
    throw new RangeError('Invalid capturePlan input: expected an object with a valid streamId');
  }
  const record = rawInput as Record<string, unknown>;
  const streamId = assertValidStreamId(readOwn(record, 'streamId'));
  const keepVideo = readOwn(record, 'keepVideo') === true;
  const kind: RecordingKind = keepVideo ? 'video' : 'audio';
  const mimeCandidates = recorderMimeCandidates(
    readOwn(record, 'isTypeSupported') as (type: string) => boolean,
    kind,
  );
  return {
    kind,
    mimeType: mimeCandidates[0],
    mimeCandidates,
    tabConstraints: { audio: makeTabSource(streamId), video: keepVideo ? makeTabSource(streamId) : false },
  };
}
