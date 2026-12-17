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

export function recorderMimeCandidates(
  isTypeSupported: (type: string) => boolean,
  kind: RecordingKind,
): Array<string | undefined> {
  const pool = kind === 'video' ? VIDEO_MIME_CANDIDATES : AUDIO_MIME_CANDIDATES;
  const preferred = pickRecorderMime(isTypeSupported, kind);
  const supported = pool.filter((type) => isTypeSupported(type));
  const ordered = preferred ? [preferred, ...supported.filter((type) => type !== preferred)] : supported;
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
  const kind: RecordingKind = input.keepVideo ? 'video' : 'audio';
  const source = { mandatory: { chromeMediaSource: 'tab' as const, chromeMediaSourceId: input.streamId } };
  const mimeCandidates = recorderMimeCandidates(input.isTypeSupported, kind);
  return {
    kind,
    mimeType: mimeCandidates[0],
    mimeCandidates,
    tabConstraints: { audio: source, video: input.keepVideo ? source : false },
  };
}
