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

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function assertValidStreamId(streamId: unknown): string {
  if (typeof streamId !== 'string' || streamId.trim().length === 0 || hasAsciiControlChar(streamId)) {
    throw new RangeError('Invalid tab capture streamId: expected a non-empty string without ASCII control characters');
  }
  return streamId;
}

function isSafeMimeForKind(candidate: unknown, expectedPrefix: `${RecordingKind}/`): candidate is string {
  if (typeof candidate !== 'string' || !candidate.startsWith(expectedPrefix) || hasAsciiControlChar(candidate)) {
    return false;
  }
  const subtype = (candidate.slice(expectedPrefix.length).split(';', 1)[0] ?? '').trim();
  return subtype.length > 0;
}

function readOwn(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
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
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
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
