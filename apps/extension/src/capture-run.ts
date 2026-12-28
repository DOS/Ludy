// SPDX-License-Identifier: AGPL-3.0-only
// One recording in the offscreen document: the meeting tab's sound mixed with the microphone (and the tab's picture only
// with the tick), written chunk by chunk to the device through the app recorder's chunk store, and uploaded on stop.
// The order and the cleanup are the app recorder's `prepareCapture` (devices, then the meeting with its consent, then the
// recorder), so a refused device leaves no meeting behind. Nothing here calls a model: AI off still records.
import {
  assembleRecording,
  beginRecording,
  createClock,
  createBrowserLiveRecorder,
  createIndexedDbChunkStore,
  isRecordingStopReason,
  prepareCapture,
  RECORDING_NOTICE,
  stopReasonForUpload,
  type RecordingStopReason,
  startLiveCapture,
  uploadAfterLive,
  type ChunkStore,
  type RecordingKind,
  type RecordingMeta,
  type RecordingWriter,
} from '@ludy/meeting-recorder';
import { capturePlan, recorderMimeCandidates } from './capture-plan.ts';
import {
  createClient,
  isAbortError,
  isAuthUploadError,
  isTransientUploadError,
  LudyError,
  retryAfterMsFromError,
  type Client,
} from './api.ts';
import { consentBlocker, type BuiltInSummaryTemplate, type ConsentMethod, type MeetingLanguage, type MeetingVisibility } from './consent.ts';
import type { CaptureHeld } from './messages.ts';

// How often a running capture tells the server it is alive (ADR-0055 slice 1, #4123; the server ends one it has not heard from for 90 seconds). The same 30 seconds as CAPTURE_HEARTBEAT_SECONDS of the contract, which
// the extension does not import.
const HEARTBEAT_MS = 30_000;
const AUDIO_BITS_PER_SECOND = 64_000;
const VIDEO_BITS_PER_SECOND = 1_500_000;
const AUDIO_CONTEXT_RESUME_TIMEOUT_MS = 1_500;
const STOP_EVENT_TIMEOUT_MS = 5_000;
const MAX_STOP_EVENT_TIMEOUT_MS = 60_000;
const MAX_HELD_SINCE_LENGTH = 64;
const MAX_IDENTIFIER_LENGTH = 256;
const MAX_RAW_TEXT_SCAN_UNITS = 4_096;
const MAX_BUFFERED_STARTUP_CHUNKS = 32;
const MAX_BUFFERED_STARTUP_BYTES = 16 * 1024 * 1024;
const MAX_UPLOAD_ERROR_MESSAGE_CHARS = 240;
const DEFAULT_UPLOAD_ERROR_MESSAGE = 'Không tải lên được';
// Strips C0/C1 controls (\p{Cc}), format/bidi/zero-width chars (\p{Cf}), lone UTF-16 surrogates (\p{Cs}),
// combining grapheme joiner (\u034F), Hangul fillers (\u115F, \u1160, \u3164, \uFFA0),
// Mongolian vowel separator (\u180E), line/paragraph separators (\u2028-\u2029), Braille blank (\u2800),
// variation selectors (\uFE00-\uFE0F, \u{E0100}-\u{E01EF}, via \p{Variation_Selector}),
// interlinear annotations (\uFFF9-\uFFFB), and Unicode Tags (\u{E0000}-\u{E007F}).
const DISALLOWED_TEXT_CHAR_TEST_RE =
  /(?:[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u180E\u2028\u2029\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\p{Variation_Selector})/u;
// Strips all disallowed characters except U+200D (ZWJ), which is filtered next so interior emoji ZWJ sequences stay intact.
const DISALLOWED_TEXT_CHARS_RE =
  /(?:[\p{Cc}\p{Cs}\u034F\u115F\u1160\u180E\u2028\u2029\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\p{Variation_Selector}|(?!\u200D)\p{Cf})+/gu;
const NON_EMOJI_ZWJ_RE =
  /(?<!(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}))\u200D|\u200D(?!\p{Extended_Pictographic})/gu;
const LEADING_COMBINING_MARK_RE = /^\p{M}/u;
const TRAILING_COMBINING_MARK_RE = /\p{M}+$/u;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|([+-])(\d{2}):?(\d{2}))$/i;

let cachedGraphemeSegmenter: Intl.Segmenter | null | undefined;

function getGraphemeSegmenter(): Intl.Segmenter | null {
  if (typeof Intl === 'undefined' || typeof Intl.Segmenter !== 'function') {
    return null;
  }
  if (cachedGraphemeSegmenter === undefined) {
    cachedGraphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  }
  return cachedGraphemeSegmenter;
}

function countCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += (text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1) {
    count += 1;
  }
  return count;
}

function boundRawText(raw: string, maxRawUnits = MAX_RAW_TEXT_SCAN_UNITS): string {
  if (raw.length <= maxRawUnits) return raw;
  let end = maxRawUnits;
  const prev = raw.charCodeAt(end - 1);
  const next = raw.charCodeAt(end);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return raw.slice(0, end);
}

function sanitizeSingleLineText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return boundRawText(raw)
    .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    .replace(DISALLOWED_TEXT_CHARS_RE, '')
    .replace(NON_EMOJI_ZWJ_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
}

function truncateCodePoints(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0 || text.length === 0) return '';
  const segmenter = getGraphemeSegmenter();
  if (segmenter !== null) {
    let out = '';
    let usedCodePoints = 0;
    for (const { segment } of segmenter.segment(text)) {
      const segCodePoints = countCodePoints(segment);
      if (usedCodePoints + segCodePoints > maxCodePoints) {
        return out.trimEnd();
      }
      out += segment;
      usedCodePoints += segCodePoints;
    }
    return out;
  }
  // Fallback when Intl.Segmenter is unavailable: avoid splitting trailing combining marks or a ZWJ sequence.
  let count = 0;
  let index = 0;
  while (index < text.length) {
    const step = (text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
    if (count + 1 > maxCodePoints) {
      let slice = text.slice(0, index);
      if (LEADING_COMBINING_MARK_RE.test(text.slice(index))) {
        slice = slice.replace(TRAILING_COMBINING_MARK_RE, '');
        if (slice.length > 0) {
          const last = slice.charCodeAt(slice.length - 1);
          const dropLen =
            slice.length >= 2 &&
            last >= 0xdc00 &&
            last <= 0xdfff &&
            slice.charCodeAt(slice.length - 2) >= 0xd800 &&
            slice.charCodeAt(slice.length - 2) <= 0xdbff
              ? 2
              : 1;
          slice = slice.slice(0, slice.length - dropLen);
        }
      }
      while (slice.endsWith('\u200D')) {
        slice = slice.slice(0, -1);
      }
      return slice.trimEnd();
    }
    count += 1;
    index += step;
  }
  return text;
}

function normalizeOrgId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length > MAX_RAW_TEXT_SCAN_UNITS || DISALLOWED_TEXT_CHAR_TEST_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_IDENTIFIER_LENGTH || /\s/.test(trimmed)) return null;
  return trimmed;
}

function isValidIdentifier(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed !== value || value.length > MAX_IDENTIFIER_LENGTH) return false;
  return !DISALLOWED_TEXT_CHAR_TEST_RE.test(value) && !/\s/.test(value);
}

function normalizeStopReason(raw: unknown): 'user' | RecordingStopReason {
  if (raw === undefined) return 'user';
  return isRecordingStopReason(raw) ? raw : 'unknown';
}

function sanitizeUploadErrorText(raw: unknown): string {
  const cleaned = sanitizeSingleLineText(raw);
  if (cleaned.length === 0) return DEFAULT_UPLOAD_ERROR_MESSAGE;
  const capped = truncateCodePoints(cleaned, MAX_UPLOAD_ERROR_MESSAGE_CHARS);
  return capped.length > 0 ? capped : DEFAULT_UPLOAD_ERROR_MESSAGE;
}

function formatUploadErrorMessage(error: unknown): string {
  let rawMessage: unknown = '';
  try {
    if (error instanceof Error) {
      rawMessage = error.message;
    }
  } catch {
    rawMessage = '';
  }
  return sanitizeUploadErrorText(rawMessage);
}

function safeErrorName(error: unknown): string {
  try {
    if (error instanceof Error) {
      const name: unknown = error.name;
      if (typeof name === 'string') return name;
    }
  } catch {
    return 'Error';
  }
  return typeof error;
}

type OwnPropRead =
  | { ok: true; present: true; value: unknown }
  | { ok: true; present: false; value: undefined }
  | { ok: false };

function isRecordObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

function readOwnProp(record: Record<string, unknown>, key: string): OwnPropRead {
  try {
    if (!Object.hasOwn(record, key)) {
      return { ok: true, present: false, value: undefined };
    }
    return { ok: true, present: true, value: record[key] };
  } catch {
    return { ok: false };
  }
}

function safeTimestamp(readNow: () => number): number {
  try {
    const value = readNow();
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return value === 0 ? 0 : value;
    }
  } catch {
    // Fall back to wall clock when injected clock throws or returns non-finite values.
  }
  const fallback = Date.now();
  return Number.isFinite(fallback) && fallback >= 0 ? fallback : 0;
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseIsoSince(raw: unknown): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_HELD_SINCE_LENGTH ||
    hasAsciiControlChar(raw) ||
    DISALLOWED_TEXT_CHAR_TEST_RE.test(raw)
  ) {
    return null;
  }
  // Allow only printable ASCII (including ASCII space padding); reject non-ASCII whitespace such as NBSP or \u3000.
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return null;
  }
  const trimmed = raw.replace(/^ +| +$/g, '');
  if (trimmed.length === 0) return null;
  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  if (match[7] !== undefined) {
    const tzHour = Number(match[8]);
    const tzMinute = Number(match[9]);
    if (tzHour > 23 || tzMinute > 59) return null;
  }
  const utcDate = new Date(0);
  utcDate.setUTCFullYear(year, month - 1, day);
  if (utcDate.getUTCFullYear() !== year || utcDate.getUTCMonth() !== month - 1 || utcDate.getUTCDate() !== day) {
    return null;
  }
  if (!Number.isFinite(Date.parse(trimmed))) return null;
  return trimmed;
}

interface RecorderAttempt {
  mimeType: string | undefined;
  options: MediaRecorderOptions | undefined;
}

function buildRecorderAttempts(
  candidates: readonly (string | undefined)[],
  kind: RecordingKind,
): RecorderAttempt[] {
  const bitrates = {
    audioBitsPerSecond: AUDIO_BITS_PER_SECOND,
    ...(kind === 'video' ? { videoBitsPerSecond: VIDEO_BITS_PER_SECOND } : {}),
  };
  const attempts: RecorderAttempt[] = candidates.map((mimeType) => ({
    mimeType,
    options: { ...(mimeType ? { mimeType } : {}), ...bitrates },
  }));
  // Final safety fallback: browser default with no bitrate or mimeType constraints.
  attempts.push({ mimeType: undefined, options: undefined });
  return attempts;
}

export interface CaptureParams {
  address: string;
  token: string;
  orgId: string;
  uploads: 'presigned' | 'direct';
  title: string;
  consentMethod: ConsentMethod;
  consentAgreed: boolean;
  keepVideo: boolean;
  // Live notes (ADR-0052 L4a): a second, audio-only recorder sends pieces while recording; the final upload stays as it is.
  liveNotes: boolean;
  // Built-in Vietnamese minutes template code (#8979).
  summaryTemplate?: BuiltInSummaryTemplate;
  language?: MeetingLanguage;
  visibility?: MeetingVisibility;
  streamId: string;
  // The tab's address, when the browser gave it: the server reads which call it names (nothing of it is stored).
  joinUrl?: string;
  // Optional pre-tag links selected before recording (#8723).
  projectId?: string;
  partyId?: string;
}

export interface CaptureDeps {
  store: ChunkStore;
  client: (address: string, token: string) => Client;
  // The tab's stream for the constraints of the plan.
  getTabStream(constraints: object): Promise<MediaStream>;
  // The microphone, or null when the member did not allow it.
  getMicStream(): Promise<MediaStream | null>;
  now(): number;
  // Max wait for MediaRecorder's 'stop' event before forcing teardown and upload (default 5000 ms).
  stopTimeoutMs?: number;
}

export const browserDeps = (): CaptureDeps => ({
  store: createIndexedDbChunkStore(),
  client: (address, token) => createClient(address, token),
  getTabStream: (constraints) => navigator.mediaDevices.getUserMedia(constraints as MediaStreamConstraints),
  getMicStream: () => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true } }).catch(() => null),
  now: () => Date.now(),
});

// 'consentPolicy': the org is strict and refused the method (A2, #3160).
// 'captureRunning': the server already has a capture of this call (CAPTURE_ALREADY_RUNNING), held by the kind of client in `held` since its time.
export type Failure = 'title' | 'consentMethod' | 'consentAgreed' | 'consentPolicy' | 'device' | 'store' | 'setup' | 'captureRunning' | 'linkTarget';

// What the refusal says of the capture that holds the call: a kind and a time, or null when it says something else.
export function heldOf(details: unknown): CaptureHeld | null {
  if (!isRecordObject(details)) return null;
  const kindProp = readOwnProp(details, 'kind');
  const sinceProp = readOwnProp(details, 'since');
  const ownProp = readOwnProp(details, 'own');
  if (!kindProp.ok || !sinceProp.ok || !ownProp.ok) return null;
  const kind = kindProp.value;
  if (kind !== 'extension' && kind !== 'app' && kind !== 'desktop') return null;
  const since = parseIsoSince(sinceProp.value);
  if (since === null) return null;
  return { kind, since, ...(ownProp.value === true ? { own: true as const } : {}) };
}

export interface Running {
  meetingId: string;
  startedAt: number;
  micMissing: boolean;
  videoMissing?: boolean;
  elapsedMs(): number;
  isPaused?(): boolean;
  pause?(): Promise<{ paused: boolean; elapsedMs: number }> | { paused: boolean; elapsedMs: number };
  resume?(): Promise<{ paused: boolean; elapsedMs: number; resumedAt: number }> | { paused: boolean; elapsedMs: number; resumedAt: number };
  // Stops, saves the last chunk on the device and uploads; the copy is deleted only after the upload succeeded. `stopReason`
  // is given only for a stop the member did not ask for (A1, #3159): the server keeps the code on the meeting.
  stop(stopReason?: RecordingStopReason): Promise<{ uploaded: boolean; meetingId: string; message?: string }>;
  // Called once when the recording ends without the member's click: the meeting tab closed or its capture was taken away, the
  // recorder failed, or the device refused a chunk. The caller then stops with the reason, which uploads what was saved.
  onLost(listener: (reason: RecordingStopReason) => void): void;
}

function warnMarkStoppedFailure(err: unknown): void {
  let code: string | number | undefined;
  try {
    if (typeof err === 'object' && err !== null && 'code' in err) {
      const rawCode = (err as { code?: unknown }).code;
      if (typeof rawCode === 'string' || typeof rawCode === 'number') {
        code = rawCode;
      }
    }
  } catch {
    code = undefined;
  }
  console.warn('[clipper] markStopped retry failed', {
    name: safeErrorName(err),
    ...(code !== undefined ? { code } : {}),
  });
}

interface RawParamsSnapshot {
  address: unknown;
  token: unknown;
  orgId: unknown;
  uploads: unknown;
  title: unknown;
  consentMethod: unknown;
  consentAgreed: unknown;
  keepVideo: unknown;
  liveNotes: unknown;
  summaryTemplate: unknown;
  language: unknown;
  visibility: unknown;
  streamId: unknown;
  joinUrl: unknown;
  projectId: unknown;
  partyId: unknown;
}

function snapshotRawParams(params: unknown): RawParamsSnapshot | null {
  if (!isRecordObject(params)) return null;
  const addressProp = readOwnProp(params, 'address');
  const tokenProp = readOwnProp(params, 'token');
  const orgIdProp = readOwnProp(params, 'orgId');
  const uploadsProp = readOwnProp(params, 'uploads');
  const titleProp = readOwnProp(params, 'title');
  const consentMethodProp = readOwnProp(params, 'consentMethod');
  const consentAgreedProp = readOwnProp(params, 'consentAgreed');
  const keepVideoProp = readOwnProp(params, 'keepVideo');
  const liveNotesProp = readOwnProp(params, 'liveNotes');
  const summaryTemplateProp = readOwnProp(params, 'summaryTemplate');
  const languageProp = readOwnProp(params, 'language');
  const visibilityProp = readOwnProp(params, 'visibility');
  const streamIdProp = readOwnProp(params, 'streamId');
  const joinUrlProp = readOwnProp(params, 'joinUrl');
  const projectIdProp = readOwnProp(params, 'projectId');
  const partyIdProp = readOwnProp(params, 'partyId');
  if (
    !addressProp.ok ||
    !tokenProp.ok ||
    !orgIdProp.ok ||
    !uploadsProp.ok ||
    !titleProp.ok ||
    !consentMethodProp.ok ||
    !consentAgreedProp.ok ||
    !keepVideoProp.ok ||
    !liveNotesProp.ok ||
    !summaryTemplateProp.ok ||
    !languageProp.ok ||
    !visibilityProp.ok ||
    !streamIdProp.ok ||
    !joinUrlProp.ok ||
    !projectIdProp.ok ||
    !partyIdProp.ok
  ) {
    return null;
  }
  return {
    address: addressProp.value,
    token: tokenProp.value,
    orgId: orgIdProp.value,
    uploads: uploadsProp.value,
    title: titleProp.value,
    consentMethod: consentMethodProp.value,
    consentAgreed: consentAgreedProp.value,
    keepVideo: keepVideoProp.value,
    liveNotes: liveNotesProp.value,
    summaryTemplate: summaryTemplateProp.value,
    language: languageProp.value,
    visibility: visibilityProp.value,
    streamId: streamIdProp.value,
    joinUrl: joinUrlProp.value,
    projectId: projectIdProp.value,
    partyId: partyIdProp.value,
  };
}

interface RawDepsSnapshot {
  store: unknown;
  client: unknown;
  getTabStream: unknown;
  getMicStream: unknown;
  now: unknown;
  hasStopTimeoutMs: boolean;
  stopTimeoutMs: unknown;
}

function snapshotRawDeps(deps: unknown): RawDepsSnapshot | null {
  if (!isRecordObject(deps)) return null;
  const storeProp = readOwnProp(deps, 'store');
  const clientProp = readOwnProp(deps, 'client');
  const getTabStreamProp = readOwnProp(deps, 'getTabStream');
  const getMicStreamProp = readOwnProp(deps, 'getMicStream');
  const nowProp = readOwnProp(deps, 'now');
  const stopTimeoutMsProp = readOwnProp(deps, 'stopTimeoutMs');
  if (
    !storeProp.ok ||
    !clientProp.ok ||
    !getTabStreamProp.ok ||
    !getMicStreamProp.ok ||
    !nowProp.ok ||
    !stopTimeoutMsProp.ok
  ) {
    return null;
  }
  return {
    store: storeProp.value,
    client: clientProp.value,
    getTabStream: getTabStreamProp.value,
    getMicStream: getMicStreamProp.value,
    now: nowProp.value,
    hasStopTimeoutMs: stopTimeoutMsProp.present && stopTimeoutMsProp.value !== undefined,
    stopTimeoutMs: stopTimeoutMsProp.value,
  };
}

function snapshotStore(rawStore: unknown): ChunkStore | null {
  if (!isRecordObject(rawStore)) return null;
  const putProp = readOwnProp(rawStore, 'put');
  const appendProp = readOwnProp(rawStore, 'append');
  const listProp = readOwnProp(rawStore, 'list');
  const chunksProp = readOwnProp(rawStore, 'chunks');
  const removeProp = readOwnProp(rawStore, 'remove');
  if (!putProp.ok || !appendProp.ok || !listProp.ok || !chunksProp.ok || !removeProp.ok) return null;
  if (
    typeof putProp.value !== 'function' ||
    typeof appendProp.value !== 'function' ||
    typeof listProp.value !== 'function' ||
    typeof chunksProp.value !== 'function' ||
    typeof removeProp.value !== 'function'
  ) {
    return null;
  }
  const put = putProp.value as ChunkStore['put'];
  const append = appendProp.value as ChunkStore['append'];
  const list = listProp.value as ChunkStore['list'];
  const chunks = chunksProp.value as ChunkStore['chunks'];
  const remove = removeProp.value as ChunkStore['remove'];
  return {
    put: (meta) => put.call(rawStore, meta),
    append: (id, seq, chunk) => append.call(rawStore, id, seq, chunk),
    list: (scope) => list.call(rawStore, scope),
    chunks: (id) => chunks.call(rawStore, id),
    remove: (id) => remove.call(rawStore, id),
  };
}

function snapshotUploadStore(deps: unknown): ChunkStore | null {
  if (!isRecordObject(deps)) return null;
  const storeProp = readOwnProp(deps, 'store');
  if (!storeProp.ok || !storeProp.present || !isRecordObject(storeProp.value)) return null;
  const rawStore = storeProp.value;
  const chunksProp = readOwnProp(rawStore, 'chunks');
  const removeProp = readOwnProp(rawStore, 'remove');
  if (!chunksProp.ok || !removeProp.ok) return null;
  if (typeof chunksProp.value !== 'function' || typeof removeProp.value !== 'function') return null;
  const chunks = chunksProp.value as ChunkStore['chunks'];
  const remove = removeProp.value as ChunkStore['remove'];
  return {
    put: async () => undefined,
    append: async () => undefined,
    list: async () => [],
    chunks: (id) => chunks.call(rawStore, id),
    remove: (id) => remove.call(rawStore, id),
  };
}

export async function startCapture(params: CaptureParams, deps: CaptureDeps = browserDeps()): Promise<{ ok: true; running: Running } | { ok: false; reason: Failure; held?: CaptureHeld }> {
  const rawParams = snapshotRawParams(params);
  if (rawParams === null) return { ok: false, reason: 'setup' };
  const rawDeps = snapshotRawDeps(deps);
  if (rawDeps === null) return { ok: false, reason: 'setup' };
  const normalizedTitle = sanitizeSingleLineText(rawParams.title);
  const blocker = consentBlocker({
    title: normalizedTitle,
    consentMethod: rawParams.consentMethod as string,
    consentAgreed: rawParams.consentAgreed as boolean,
  });
  if (blocker) return { ok: false, reason: blocker };
  const consentMethod = rawParams.consentMethod as ConsentMethod;
  const orgId = normalizeOrgId(rawParams.orgId);
  if (orgId === null) return { ok: false, reason: 'setup' };
  if (
    typeof rawParams.address !== 'string' ||
    typeof rawParams.token !== 'string' ||
    (rawParams.uploads !== 'presigned' && rawParams.uploads !== 'direct') ||
    typeof rawParams.keepVideo !== 'boolean' ||
    typeof rawParams.liveNotes !== 'boolean'
  ) {
    return { ok: false, reason: 'setup' };
  }
  const optionalStrings = [
    rawParams.summaryTemplate,
    rawParams.language,
    rawParams.visibility,
    rawParams.joinUrl,
    rawParams.projectId,
    rawParams.partyId,
  ];
  if (optionalStrings.some((value) => value !== undefined && typeof value !== 'string')) {
    return { ok: false, reason: 'setup' };
  }
  const address = rawParams.address;
  const token = rawParams.token;
  const uploads = rawParams.uploads;
  const keepVideo = rawParams.keepVideo;
  const liveNotes = rawParams.liveNotes;
  const streamId = rawParams.streamId;
  const summaryTemplate = rawParams.summaryTemplate as BuiltInSummaryTemplate | undefined;
  const language = rawParams.language as MeetingLanguage | undefined;
  const visibility = rawParams.visibility as MeetingVisibility | undefined;
  const joinUrl = rawParams.joinUrl as string | undefined;
  const projectId = rawParams.projectId as string | undefined;
  const partyId = rawParams.partyId as string | undefined;
  const store = snapshotStore(rawDeps.store);
  if (
    store === null ||
    typeof rawDeps.client !== 'function' ||
    typeof rawDeps.getTabStream !== 'function' ||
    typeof rawDeps.getMicStream !== 'function' ||
    typeof rawDeps.now !== 'function'
  ) {
    return { ok: false, reason: 'setup' };
  }
  const clientFactory = rawDeps.client as CaptureDeps['client'];
  const getTabStream = rawDeps.getTabStream as CaptureDeps['getTabStream'];
  const getMicStream = rawDeps.getMicStream as CaptureDeps['getMicStream'];
  const readNow = rawDeps.now as CaptureDeps['now'];
  const hasStopTimeoutMs = rawDeps.hasStopTimeoutMs;
  const safeNow = (): number => safeTimestamp(() => readNow());
  const isTypeSupported = (t: string): boolean => {
    if (typeof MediaRecorder !== 'function' || typeof MediaRecorder.isTypeSupported !== 'function') return false;
    try {
      return MediaRecorder.isTypeSupported(t) === true;
    } catch {
      return false;
    }
  };
  let plan: ReturnType<typeof capturePlan>;
  try {
    plan = capturePlan({ streamId: streamId as string, keepVideo, isTypeSupported });
  } catch {
    return { ok: false, reason: 'setup' };
  }
  if (typeof MediaRecorder !== 'function') {
    return { ok: false, reason: 'device' };
  }
  let client: Client;
  try {
    client = clientFactory(address, token);
  } catch {
    return { ok: false, reason: 'setup' };
  }
  if (!isRecordObject(client)) {
    return { ok: false, reason: 'setup' };
  }
  const assembleLiveProp = readOwnProp(client as unknown as Record<string, unknown>, 'assembleLive');
  const assembleLiveFn =
    assembleLiveProp.ok && typeof assembleLiveProp.value === 'function'
      ? (assembleLiveProp.value as NonNullable<Client['assembleLive']>)
      : null;
  const clock = createClock();
  const stopTimeoutMs =
    typeof rawDeps.stopTimeoutMs === 'number' && Number.isFinite(rawDeps.stopTimeoutMs)
      ? Math.min(MAX_STOP_EVENT_TIMEOUT_MS, Math.max(0, rawDeps.stopTimeoutMs))
      : STOP_EVENT_TIMEOUT_MS;
  const cleanups: Array<() => void> = [];
  const stopStreamTracks = (mediaStream: { getTracks?: () => Array<{ stop(): void }> } | null | undefined): void => {
    if (typeof mediaStream?.getTracks !== 'function') return;
    for (const track of mediaStream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore track teardown errors.
      }
    }
  };
  const runCleanups = (): void => {
    for (const cleanup of cleanups.splice(0)) {
      try {
        cleanup();
      } catch {
        // Ignore device cleanup errors.
      }
    }
    tabStream = null;
    micTracks = [];
  };
  let effectiveKind: RecordingKind = plan.kind;
  // Default-on chunked streaming for audio-only captures when the client supports fast server-side assembly (#13450).
  const shouldStreamAudio = (): boolean => liveNotes || (effectiveKind === 'audio' && assembleLiveFn !== null);
  let attempts: RecorderAttempt[] = buildRecorderAttempts(plan.mimeCandidates, effectiveKind);
  let selectedAttemptIndex = 0;
  let micMissing = false;
  let videoMissing = false;
  let micTracks: Array<{ enabled?: boolean }> = [];
  let paused = false;
  // A1 (#3159): a recording that ends without the member's click is reported once, with a code.
  let stopRequested = false;
  let stopPending = false;
  let stopInFlight: Promise<{ uploaded: boolean; meetingId: string; message?: string }> | null = null;
  let warnMarkStoppedRetry = false;
  let lost: RecordingStopReason | null = null;
  const lostListeners: Array<(reason: RecordingStopReason) => void> = [];
  const fireLost = (reason: RecordingStopReason) => {
    if (stopRequested || stopPending || stopInFlight !== null || lost !== null) return;
    lost = reason;
    for (const listener of lostListeners.slice()) {
      try {
        listener(reason);
      } catch {
        // Isolate throwing listeners so remaining listeners still receive the lost signal.
      }
    }
  };
  const currentLost = (): RecordingStopReason | null => lost;
  // The meeting made for this start, if one was: a capture that fails after it leaves a meeting nobody records into (#3196).
  let createdMeetingId: string | null = null;
  let sessionStartedAt: number | null = null;
  let tabStream: MediaStream | null = null;
  const tabHasEndedTrack = (target: MediaStream | null): boolean =>
    target !== null &&
    typeof target.getTracks === 'function' &&
    target.getTracks().some((track) => track.readyState === 'ended');
  const isSetupLost = (): boolean => {
    if (lost !== null) return true;
    if (tabHasEndedTrack(tabStream)) {
      fireLost('tab_closed');
      return true;
    }
    return false;
  };
  const prepared = await prepareCapture<MediaStream & { getTracks(): MediaStreamTrack[] }, MediaRecorder>({
    openStore: async () => void (await store.list(orgId)),
    async getStream() {
      try {
        const tab = await getTabStream(plan.tabConstraints);
        tabStream = tab;
        const onTabTrackEnded = (): void => {
          fireLost('tab_closed');
        };
        const attachedTabTracks: MediaStreamTrack[] = [];
        cleanups.push(() => {
          for (const track of attachedTabTracks.splice(0)) {
            try {
              track.removeEventListener?.('ended', onTabTrackEnded);
            } catch {
              // Ignore listener teardown errors.
            }
          }
          stopStreamTracks(tab);
        });
        // The tab's own tracks end when the tab is closed or its capture is taken away; the mix below would keep recording silence.
        for (const track of tab.getTracks()) {
          if (track.readyState === 'ended') {
            fireLost('tab_closed');
          } else if (typeof track.addEventListener === 'function') {
            track.addEventListener('ended', onTabTrackEnded);
            attachedTabTracks.push(track);
          }
        }
        if (isSetupLost()) {
          throw new Error('tab capture ended');
        }
        const rawMic = await getMicStream();
        const rawMicAudioTracks =
          rawMic && typeof rawMic.getAudioTracks === 'function' ? rawMic.getAudioTracks() : [];
        let mic: MediaStream | null = null;
        if (rawMic && rawMicAudioTracks.length > 0) {
          mic = rawMic;
          cleanups.push(() => stopStreamTracks(mic));
          micMissing = false;
          micTracks = rawMicAudioTracks as Array<{ enabled?: boolean }>;
        } else {
          if (rawMic) stopStreamTracks(rawMic);
          micMissing = true;
          micTracks = [];
        }
        if (isSetupLost()) {
          throw new Error('tab capture ended');
        }
        const tabAudioTracks = typeof tab.getAudioTracks === 'function' ? tab.getAudioTracks() : [];
        const videoTracks = plan.kind === 'video' && typeof tab.getVideoTracks === 'function' ? tab.getVideoTracks() : [];
        if (plan.kind === 'audio' && tabAudioTracks.length === 0 && micTracks.length === 0) {
          throw new Error('no tab or mic audio tracks');
        }
        if (plan.kind === 'video' && videoTracks.length === 0) {
          // Never construct a video MediaRecorder with zero video tracks; fall back to audio when audio exists, else fail as 'device'.
          if (tabAudioTracks.length === 0 && micTracks.length === 0) {
            throw new Error('no tab audio or video tracks');
          }
          effectiveKind = 'audio';
          videoMissing = true;
          attempts = buildRecorderAttempts(recorderMimeCandidates(isTypeSupported, 'audio'), 'audio');
        }
        // The tab goes quiet for the member when captured; it is played again through the mix's context.
        const context = new AudioContext();
        const audioNodes: Array<{ disconnect?: () => void }> = [];
        cleanups.push(() => {
          for (const node of audioNodes.splice(0)) {
            try {
              if (typeof node.disconnect === 'function') node.disconnect();
            } catch {
              // Ignore AudioNode disconnect errors.
            }
          }
          try {
            void Promise.resolve(context.close()).catch(() => undefined);
          } catch {
            // Ignore AudioContext close errors.
          }
        });
        const mix = context.createMediaStreamDestination();
        cleanups.push(() => stopStreamTracks(mix.stream));
        if (tabAudioTracks.length > 0) {
          const source = context.createMediaStreamSource(tab);
          audioNodes.push(source);
          source.connect(mix);
          source.connect(context.destination);
        }
        if (mic) {
          const micSource = context.createMediaStreamSource(mic);
          audioNodes.push(micSource);
          micSource.connect(mix);
        }
        if (context.state === 'suspended' && typeof context.resume === 'function') {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const outcome = await Promise.race([
            context.resume().then(
              () => 'resumed' as const,
              () => 'rejected' as const,
            ),
            new Promise<'timeout'>((resolve) => {
              timer = setTimeout(() => resolve('timeout'), AUDIO_CONTEXT_RESUME_TIMEOUT_MS);
            }),
          ]);
          clearTimeout(timer);
          if (outcome === 'rejected' || (outcome === 'timeout' && context.state === 'suspended')) {
            throw new Error('AudioContext resume failed');
          }
        }
        if (isSetupLost()) {
          throw new Error('tab capture ended');
        }
        // A video track exists only when the plan asked the tab for one and the browser supplied it.
        return new MediaStream([...mix.stream.getAudioTracks(), ...videoTracks]);
      } catch (err) {
        runCleanups();
        throw err;
      }
    },
    createMeeting: async () => {
      createdMeetingId = (
        await client.createMeeting({
          title: normalizedTitle,
          keepVideo: effectiveKind === 'video',
          consentMethod,
          consentNoticeVersion: RECORDING_NOTICE.version,
          liveNotes: Boolean(liveNotes),
          ...(summaryTemplate ? { summaryTemplate } : {}),
          ...(language ? { language } : {}),
          ...(visibility ? { visibility } : {}),
          ...(joinUrl ? { joinUrl } : {}),
          ...(projectId ? { projectId } : {}),
          ...(partyId ? { partyId } : {}),
        })
      ).meetingId;
      return createdMeetingId;
    },
    makeRecorder: (stream) => {
      let lastError: unknown;
      for (let i = 0; i < attempts.length; i += 1) {
        const attempt = attempts[i]!;
        try {
          const rec = new MediaRecorder(stream, attempt.options);
          selectedAttemptIndex = i;
          return rec;
        } catch (err) {
          lastError = err;
        }
      }
      throw lastError instanceof Error ? lastError : new Error('MediaRecorder unsupported');
    },
    async begin(meetingId, recorder) {
      const selectedAttempt = attempts[selectedAttemptIndex];
      const defaultMime = effectiveKind === 'video' ? 'video/webm' : 'audio/webm';
      sessionStartedAt = safeNow();
      return beginRecording(
        store,
        {
          id: crypto.randomUUID(),
          scope: orgId,
          meetingId,
          title: normalizedTitle,
          kind: effectiveKind,
          mimeType: recorder.mimeType || selectedAttempt?.mimeType || defaultMime,
          startedAt: sessionStartedAt,
        },
        {
          onMarkStoppedError: (err) => {
            if (warnMarkStoppedRetry) warnMarkStoppedFailure(err);
          },
        },
      );
    },
    abortBegin: (writer) => store.remove(writer.meta().id),
    wakeLock: async () => null,
    unmounted: () => isSetupLost(),
  });
  if (prepared.status !== 'ready') {
    runCleanups();
    lostListeners.length = 0;
    // The meeting was made but the recorder never started: release the server capture lock and mark the recording ended (best effort, so immediate retry is not blocked for 90s and the app's chip never waits for it).
    if (createdMeetingId !== null) {
      try {
        void Promise.resolve(client.captureHeartbeat({ meetingId: createdMeetingId, end: true })).catch(() => undefined);
      } catch {
        // Ignore best-effort heartbeat lock release errors.
      }
      await client.recordingStopped({ meetingId: createdMeetingId, reason: currentLost() ?? 'unknown', lengthSeconds: 0 }).catch(() => undefined);
    }
    if (prepared.status === 'failed' && prepared.reason === 'setup') {
      let isLudyError = false;
      try {
        isLudyError = prepared.error instanceof LudyError;
      } catch {
        isLudyError = false;
      }
      if (isLudyError) {
        const ludyError = prepared.error as LudyError;
        let errCode: unknown;
        try {
          errCode = ludyError.code;
        } catch {
          errCode = undefined;
        }
        if (errCode === 'CONSENT_METHOD_NOT_ALLOWED') return { ok: false, reason: 'consentPolicy' };
        // Another capture of this call exists (ADR-0055 slice 1, #4123): no meeting was made, and the person is told which kind of client holds it and since when.
        if (errCode === 'CAPTURE_ALREADY_RUNNING') {
          let details: unknown;
          try {
            details = ludyError.details;
          } catch {
            details = undefined;
          }
          const held = heldOf(details);
          return { ok: false, reason: 'captureRunning', ...(held ? { held } : {}) };
        }
        if (errCode === 'LINK_TARGET_NOT_FOUND' || errCode === 'PROJECT_LINK_UNAVAILABLE') {
          return { ok: false, reason: 'linkTarget' };
        }
      }
    }
    return { ok: false, reason: prepared.status === 'aborted' ? 'setup' : prepared.reason };
  }
  const { recorder: initialRecorder, writer: initialWriter, stream } = prepared;
  const metaStartedAt = initialWriter.meta().startedAt;
  const startedAt =
    sessionStartedAt !== null
      ? sessionStartedAt
      : typeof metaStartedAt === 'number' && Number.isFinite(metaStartedAt) && metaStartedAt >= 0
        ? metaStartedAt === 0
          ? 0
          : metaStartedAt
        : safeNow();
  clock.start(startedAt);
  const meetingId = initialWriter.meta().meetingId;
  const defaultMime = effectiveKind === 'video' ? 'video/webm' : 'audio/webm';
  let activeRecorder: MediaRecorder | null = initialRecorder;
  let activeWriter: RecordingWriter = initialWriter;
  let syncingMime = false;
  const bufferedChunks: Array<{ data: Blob; elapsedMs: number }> = [];
  let bufferedBytes = 0;
  let pendingWrites: Promise<void> = Promise.resolve();
  let stoppedPromise: Promise<void> | null = null;
  let resolveStopped: () => void = () => undefined;
  let detachLifecycle: () => void = () => undefined;

  const clearBufferedChunks = (): void => {
    bufferedChunks.length = 0;
    bufferedBytes = 0;
  };

  const enqueueChunkWrite = (data: Blob | null | undefined, elapsedMs: number): void => {
    if (!data || data.size === 0) return;
    const writer = activeWriter;
    pendingWrites = pendingWrites.then(async () => {
      try {
        await writer.addChunk(data, elapsedMs);
      } catch {
        fireLost('storage_full');
      }
    });
  };

  const flushBufferedChunks = (): void => {
    bufferedBytes = 0;
    for (const chunk of bufferedChunks.splice(0)) {
      enqueueChunkWrite(chunk.data, chunk.elapsedMs);
    }
  };

  const attachDataHandler = (rec: MediaRecorder): void => {
    rec.ondataavailable = (event) => {
      if (activeRecorder !== rec) return;
      if (!event?.data || typeof event.data.size !== 'number' || !Number.isFinite(event.data.size) || event.data.size <= 0) return;
      const elapsedMs = clock.elapsedMs(safeNow());
      if (syncingMime) {
        if (lost !== null) return;
        if (
          bufferedChunks.length >= MAX_BUFFERED_STARTUP_CHUNKS ||
          bufferedBytes + event.data.size > MAX_BUFFERED_STARTUP_BYTES
        ) {
          clearBufferedChunks();
          fireLost('storage_full');
          return;
        }
        bufferedChunks.push({ data: event.data, elapsedMs });
        bufferedBytes += event.data.size;
        return;
      }
      enqueueChunkWrite(event.data, elapsedMs);
    };
  };

  // Bind 'stop'/'error' and the stopped promise only after start(5000) succeeds so failed candidates never latch lost or prematurely settle stop().
  const attachLifecycleHandlers = (rec: MediaRecorder): { stopped: Promise<void>; resolve: () => void; detach: () => void } => {
    let settle!: () => void;
    const promise = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const onStop = (): void => {
      if (activeRecorder !== rec) return;
      // A stop nobody asked for (the browser or the device ended it).
      fireLost('unknown');
      settle();
    };
    const onError = (): void => {
      if (activeRecorder !== rec) return;
      fireLost('unknown');
    };
    rec.addEventListener('stop', onStop, { once: true });
    rec.addEventListener('error', onError);
    const detach = (): void => {
      try {
        rec.removeEventListener?.('stop', onStop);
      } catch {
        // Ignore recorder listener teardown errors.
      }
      try {
        rec.removeEventListener?.('error', onError);
      } catch {
        // Ignore recorder listener teardown errors.
      }
    };
    return { stopped: promise, resolve: settle, detach };
  };

  const syncWriterMimeType = async (mimeType: string): Promise<void> => {
    if (!mimeType || mimeType === activeWriter.meta().mimeType || activeWriter.meta().chunkCount > 0) return;
    activeWriter = await beginRecording(
      store,
      {
        id: activeWriter.meta().id,
        scope: orgId,
        meetingId,
        title: normalizedTitle,
        kind: effectiveKind,
        mimeType,
        startedAt: activeWriter.meta().startedAt,
      },
      {
        onMarkStoppedError: (err) => {
          if (warnMarkStoppedRetry) warnMarkStoppedFailure(err);
        },
      },
    );
  };

  const cleanupFailedStart = async (runningRec?: MediaRecorder): Promise<{ ok: false; reason: 'setup' }> => {
    stopRequested = true;
    syncingMime = false;
    clearBufferedChunks();
    activeRecorder = null;
    if (runningRec) {
      runningRec.ondataavailable = null;
      if (runningRec.state !== 'inactive') {
        try {
          runningRec.stop();
        } catch {
          // Ignore cleanup stop errors on failed start.
        }
      }
    }
    stopStreamTracks(stream);
    detachLifecycle();
    runCleanups();
    lostListeners.length = 0;
    // Wait for any in-flight chunk writes to settle before deleting the recording so late writes cannot recreate orphan rows.
    await pendingWrites.catch(() => undefined);
    await store.remove(activeWriter.meta().id).catch(() => undefined);
    try {
      void Promise.resolve(client.captureHeartbeat({ meetingId, end: true })).catch(() => undefined);
    } catch {
      // Ignore best-effort heartbeat lock release errors.
    }
    await client.recordingStopped({ meetingId, reason: currentLost() ?? 'unknown', lengthSeconds: 0 }).catch(() => undefined);
    return { ok: false, reason: 'setup' };
  };

  if (isSetupLost()) {
    return cleanupFailedStart();
  }

  let recorderStarted = false;
  attachDataHandler(initialRecorder);
  syncingMime = true;
  try {
    initialRecorder.start(5000);
    const lifecycle = attachLifecycleHandlers(initialRecorder);
    stoppedPromise = lifecycle.stopped;
    resolveStopped = lifecycle.resolve;
    detachLifecycle = lifecycle.detach;
    recorderStarted = true;
  } catch {
    recorderStarted = false;
    stoppedPromise = null;
    resolveStopped = () => undefined;
    detachLifecycle = () => undefined;
    syncingMime = false;
    clearBufferedChunks();
    activeRecorder = null;
    initialRecorder.ondataavailable = null;
    if (initialRecorder.state !== 'inactive') {
      try {
        initialRecorder.stop();
      } catch {
        // Ignore cleanup stop errors on failed initial start.
      }
    }
  }
  if (recorderStarted) {
    try {
      if (initialRecorder.mimeType) await syncWriterMimeType(initialRecorder.mimeType);
    } catch {
      return cleanupFailedStart(initialRecorder);
    }
    if (isSetupLost()) {
      return cleanupFailedStart(initialRecorder);
    }
  }

  if (!recorderStarted) {
    for (let i = selectedAttemptIndex + 1; i < attempts.length; i += 1) {
      if (isSetupLost()) {
        return cleanupFailedStart();
      }
      const attempt = attempts[i]!;
      let candidate: MediaRecorder;
      try {
        candidate = new MediaRecorder(stream, attempt.options);
      } catch {
        continue;
      }
      const nextMime = candidate.mimeType || attempt.mimeType || defaultMime;
      try {
        await syncWriterMimeType(nextMime);
      } catch {
        return cleanupFailedStart();
      }
      if (isSetupLost()) {
        return cleanupFailedStart();
      }
      activeRecorder = candidate;
      attachDataHandler(candidate);
      syncingMime = true;
      try {
        candidate.start(5000);
        const lifecycle = attachLifecycleHandlers(candidate);
        stoppedPromise = lifecycle.stopped;
        resolveStopped = lifecycle.resolve;
        detachLifecycle = lifecycle.detach;
        recorderStarted = true;
      } catch {
        recorderStarted = false;
        stoppedPromise = null;
        resolveStopped = () => undefined;
        detachLifecycle = () => undefined;
        syncingMime = false;
        clearBufferedChunks();
        activeRecorder = null;
        candidate.ondataavailable = null;
        if (candidate.state !== 'inactive') {
          try {
            candidate.stop();
          } catch {
            // Ignore cleanup stop errors on failed fallback start.
          }
        }
        continue;
      }
      try {
        if (candidate.mimeType) await syncWriterMimeType(candidate.mimeType);
      } catch {
        return cleanupFailedStart(candidate);
      }
      if (isSetupLost()) {
        return cleanupFailedStart(candidate);
      }
      break;
    }
  }

  if (!recorderStarted || !activeRecorder || !stoppedPromise) {
    return cleanupFailedStart();
  }
  const recorder = activeRecorder;
  const stopped = stoppedPromise;
  if (isSetupLost()) {
    return cleanupFailedStart(recorder);
  }
  syncingMime = false;
  flushBufferedChunks();
  const recorderState = (): string => recorder.state;
  const isStoppingOrInactive = (): boolean => stopRequested || stopPending || stopInFlight !== null || recorder.state === 'inactive';
  let pauseResumeQueue: Promise<void> = Promise.resolve();
  const serializePauseResume = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = pauseResumeQueue.then(fn);
    pauseResumeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const drainPauseResumeQueue = async (): Promise<void> => {
    let pendingTurn = pauseResumeQueue;
    await pendingTurn.catch(() => undefined);
    while (pauseResumeQueue !== pendingTurn) {
      pendingTurn = pauseResumeQueue;
      await pendingTurn.catch(() => undefined);
    }
  };
  let heartbeatInFlight = false;
  // The capture tells the server it is alive; an answer of "not open" (another capture took the call over after a long silence) never stops this recording, and a failed beat is only missed.
  const heartbeat = setInterval(() => {
    if (heartbeatInFlight || stopRequested || stopPending || stopInFlight !== null) return;
    heartbeatInFlight = true;
    try {
      void Promise.resolve(client.captureHeartbeat({ meetingId }))
        .catch(() => undefined)
        .finally(() => {
          heartbeatInFlight = false;
        });
    } catch {
      heartbeatInFlight = false;
      // Ignore best-effort heartbeat errors so a missed beat never crashes the recording.
    }
  }, HEARTBEAT_MS);
  // Live chunk streaming: enabled by default for audio-only captures (or when liveNotes is ticked); never fails the recording.
  let live: ReturnType<typeof startLiveCapture> = null;
  try {
    live = startLiveCapture({
      enabled: shouldStreamAudio(),
      makeRecorder: () => createBrowserLiveRecorder(stream),
      send: (piece) => client.sendLiveChunk({ meetingId, ...piece }),
      now: () => readNow(),
      ...(hasStopTimeoutMs ? { stopGraceMs: stopTimeoutMs } : {}),
    });
  } catch {
    live = null;
  }
  return {
    ok: true,
    running: {
      meetingId,
      startedAt,
      micMissing,
      ...(videoMissing ? { videoMissing: true } : {}),
      elapsedMs: () => clock.elapsedMs(safeNow()),
      isPaused: () => paused,
      async pause() {
        if (isStoppingOrInactive()) {
          paused = false;
          return { paused: false, elapsedMs: clock.elapsedMs(safeNow()) };
        }
        return serializePauseResume(async () => {
          if (isStoppingOrInactive()) {
            paused = false;
            return { paused: false, elapsedMs: clock.elapsedMs(safeNow()) };
          }
          if (!paused) {
            const nowTs = safeNow();
            if (recorderState() === 'recording' && typeof recorder.pause === 'function') {
              try {
                recorder.pause();
              } catch (err) {
                if (recorderState() === 'inactive') {
                  paused = false;
                  clock.pause(nowTs);
                  return { paused: false, elapsedMs: clock.elapsedMs(nowTs) };
                }
                if (recorderState() !== 'paused') {
                  paused = false;
                  throw err;
                }
              }
            }
            if (isStoppingOrInactive()) {
              paused = false;
              return { paused: false, elapsedMs: clock.elapsedMs(safeNow()) };
            }
            paused = true;
            clock.pause(nowTs);
            for (const track of micTracks) {
              if ('enabled' in track) track.enabled = false;
            }
            try {
              live?.pause();
            } catch {
              // Live-notes errors must never abort pause or leave recording state inconsistent.
            }
            await activeWriter.touch(clock.elapsedMs(nowTs)).catch(() => undefined);
            if (isStoppingOrInactive()) {
              paused = false;
              return { paused: false, elapsedMs: clock.elapsedMs(safeNow()) };
            }
          }
          return { paused, elapsedMs: clock.elapsedMs(safeNow()) };
        });
      },
      async resume() {
        if (isStoppingOrInactive()) {
          paused = false;
          const at = safeNow();
          return { paused: false, elapsedMs: clock.elapsedMs(at), resumedAt: at };
        }
        return serializePauseResume(async () => {
          if (isStoppingOrInactive()) {
            paused = false;
            const at = safeNow();
            return { paused: false, elapsedMs: clock.elapsedMs(at), resumedAt: at };
          }
          const resumedAt = safeNow();
          if (paused) {
            if (recorderState() === 'paused' && typeof recorder.resume === 'function') {
              try {
                recorder.resume();
              } catch (err) {
                if (recorderState() === 'inactive') {
                  paused = false;
                  return { paused: false, elapsedMs: clock.elapsedMs(resumedAt), resumedAt };
                }
                if (recorderState() !== 'recording') {
                  paused = true;
                  for (const track of micTracks) {
                    if ('enabled' in track) track.enabled = false;
                  }
                  throw err;
                }
              }
            }
            if (isStoppingOrInactive()) {
              paused = false;
              const at = safeNow();
              return { paused: false, elapsedMs: clock.elapsedMs(at), resumedAt: at };
            }
            paused = false;
            for (const track of micTracks) {
              if ('enabled' in track) track.enabled = true;
            }
            try {
              live?.resume();
            } catch {
              // Live-notes errors must never skip clock.resume() or freeze recording elapsed time.
            }
            clock.resume(resumedAt);
          }
          return { paused: false, elapsedMs: clock.elapsedMs(resumedAt), resumedAt };
        });
      },
      onLost(listener) {
        if (lost !== null) {
          try {
            listener(lost);
          } catch {
            // Ignore throwing listeners.
          }
        } else if (!stopRequested) {
          lostListeners.push(listener);
        }
      },
      async stop(stopReason) {
        if (stopInFlight) return stopInFlight;
        stopPending = true;
        const normalizedStopReason = normalizeStopReason(stopReason);
        const task = (async () => {
          // Wait for any in-flight pause/resume turn to settle while stopPending short-circuits queued pause/resume steps.
          await drainPauseResumeQueue();
          // Persist stopReason before releasing devices if still active so pre-stop IDB errors stay retryable without losing heartbeats or device guards (#4725).
          try {
            if (recorderState() !== 'inactive') {
              await activeWriter.markStopped(normalizedStopReason);
            } else {
              warnMarkStoppedRetry = true;
              try {
                await activeWriter.markStopped(normalizedStopReason).catch(warnMarkStoppedFailure);
              } finally {
                warnMarkStoppedRetry = false;
              }
            }
          } catch (error) {
            stopPending = false;
            throw error;
          }
          stopRequested = true;
          stopPending = false;
          paused = false;
          try {
            // The live recorder stops first and its last piece is taken before the devices are released; always release tracks and listeners even if halt/stopped rejects or times out (#4725, #9934).
            try {
              // The capture is over now, not 90 seconds from now, so a new recording of the call is not refused by this one. Sent and not waited for: a stalled network must never hold up the stop or the upload.
              clearInterval(heartbeat);
              try {
                void Promise.resolve(client.captureHeartbeat({ meetingId, end: true })).catch(() => undefined);
              } catch {
                // Ignore best-effort heartbeat lock release errors.
              }
              clock.pause(safeNow());
              try {
                await live?.halt();
              } catch {
                // Live-notes errors must never block stopping the main recorder or uploading.
              }
              let waitForStopEvent = false;
              if (recorderState() !== 'inactive') {
                try {
                  recorder.stop();
                  waitForStopEvent = true;
                } catch {
                  // Already stopped or inactive: do not wait for a 'stop' event that will never fire.
                  resolveStopped();
                }
              } else {
                resolveStopped();
              }
              if (waitForStopEvent) {
                let timer: ReturnType<typeof setTimeout> | undefined;
                try {
                  await Promise.race([
                    stopped.catch(() => undefined),
                    new Promise<void>((resolve) => {
                      timer = setTimeout(resolve, stopTimeoutMs);
                    }),
                  ]);
                } finally {
                  clearTimeout(timer);
                  resolveStopped();
                }
              }
            } finally {
              stopStreamTracks(stream);
              detachLifecycle();
              runCleanups();
              lostListeners.length = 0;
              activeRecorder = null;
              recorder.ondataavailable = null;
            }
            // Wait for every queued chunk write (including the final dataavailable emitted on stop) before touching meta and uploading.
            await pendingWrites.catch(() => undefined);
            // Once devices have stopped, stop() must never throw and strand offscreen `current` on bookkeeping errors (#4725).
            await activeWriter.touch(clock.elapsedMs(safeNow())).catch(() => undefined);
            // Drain streamed pieces first, then fast-finalize on the server when every piece (including piece 0) landed cleanly.
            // Any drop, recorder error, timeout, video recording, truncated server measurement, or assemble error falls back to uploading the complete locally buffered IndexedDB copy.
            const uploaded = await uploadAfterLive(
              live,
              async () => {
                const meta = activeWriter.meta();
                const recordedSeconds = Math.floor(Math.max(0, meta.durationMs) / 1000);
                const durationComplete = (measuredSeconds: number | null): boolean => {
                  if (measuredSeconds === null || !Number.isFinite(measuredSeconds) || measuredSeconds < 0) return false;
                  const allowedShortfall = Math.max(5, Math.ceil(recordedSeconds * 0.02));
                  return measuredSeconds >= Math.max(0, recordedSeconds - allowedShortfall);
                };
                const confirmCompleteOnServer = async (): Promise<boolean> => {
                  if (typeof client.extensionMeetingStatus !== 'function') return false;
                  const serverStatus = await client.extensionMeetingStatus(meetingId).catch(() => null);
                  return Boolean(
                    serverStatus &&
                      serverStatus.state === 'found' &&
                      serverStatus.hasAudio &&
                      durationComplete(serverStatus.lengthSeconds),
                  );
                };
                let attemptedAssemble = false;
                if (effectiveKind === 'audio' && live !== null && assembleLiveFn !== null) {
                  const delivery = live.deliveryStatus();
                  if (delivery.allDelivered && delivery.hasPieceZero && delivery.sent > 0) {
                    attemptedAssemble = true;
                    try {
                      const assembled = await assembleLiveFn.call(client, {
                        meetingId,
                        finalize: true,
                        expectedLengthSeconds: recordedSeconds,
                        ...stopReasonOf(meta),
                      });
                      if (
                        assembled.missing.length === 0 &&
                        assembled.pieces >= delivery.sent &&
                        durationComplete(assembled.lengthSeconds)
                      ) {
                        await store.remove(meta.id).catch(() => undefined);
                        return { ok: true as const };
                      }
                    } catch (assembleErr: unknown) {
                      // If finalize committed on server before its response dropped (MEDIA_ALREADY_RECORDED, client timeout,
                      // or transient network drop), confirm full duration via extensionMeetingStatus before deleting local copy.
                      const ambiguousCommit =
                        (assembleErr instanceof LudyError && assembleErr.code === 'MEDIA_ALREADY_RECORDED') ||
                        isTransientUploadError(assembleErr);
                      if (ambiguousCommit && (await confirmCompleteOnServer())) {
                        await store.remove(meta.id).catch(() => undefined);
                        return { ok: true as const };
                      }
                      // Fall through to full locally buffered upload so zero audio is lost.
                    }
                  }
                }
                const fallbackResult = await uploadSaved({ store }, client, uploads, meta);
                if (!fallbackResult.ok && attemptedAssemble && (await confirmCompleteOnServer())) {
                  // A timed-out assemble committed and auto-transcribe stamped audio_used_at (MEDIA_JOINED_IN_USE) before fallback landed.
                  await store.remove(meta.id).catch(() => undefined);
                  return { ok: true as const };
                }
                return fallbackResult;
              },
              { timeoutMs: 15_000 },
            ).catch((err) => ({ ok: false as const, message: formatUploadErrorMessage(err) }));
            return {
              uploaded: uploaded.ok,
              meetingId,
              ...(uploaded.ok ? {} : { message: sanitizeUploadErrorText(uploaded.message) }),
            };
          } catch (err) {
            return { uploaded: false, meetingId, message: formatUploadErrorMessage(err) };
          }
        })();
        stopInFlight = task;
        try {
          return await task;
        } catch (error) {
          stopPending = false;
          if (stopInFlight === task) stopInFlight = null;
          throw error;
        }
      },
    },
  };
}

// The reason code goes with the upload only when the recording did not end by the member's click.
const stopReasonOf = (meta: RecordingMeta): { stopReason?: RecordingStopReason } => {
  const stopReason = stopReasonForUpload(meta);
  return stopReason ? { stopReason } : {};
};

interface ReportEndedMetaSnapshot {
  meetingId: string;
  stopped: unknown;
  elapsedMs: unknown;
}

function snapshotReportEndedMeta(meta: unknown): ReportEndedMetaSnapshot | null {
  if (!isRecordObject(meta)) return null;
  const meetingIdProp = readOwnProp(meta, 'meetingId');
  if (!meetingIdProp.ok || !meetingIdProp.present || !isValidIdentifier(meetingIdProp.value)) return null;
  const stoppedProp = readOwnProp(meta, 'stopped');
  const elapsedMsProp = readOwnProp(meta, 'elapsedMs');
  if (!stoppedProp.ok || !elapsedMsProp.ok) return null;
  return {
    meetingId: meetingIdProp.value,
    stopped: stoppedProp.value,
    elapsedMs: elapsedMsProp.value,
  };
}

function snapshotUploadMeta(meta: unknown): RecordingMeta | null {
  if (!isRecordObject(meta)) return null;
  const idProp = readOwnProp(meta, 'id');
  const meetingIdProp = readOwnProp(meta, 'meetingId');
  const kindProp = readOwnProp(meta, 'kind');
  const mimeTypeProp = readOwnProp(meta, 'mimeType');
  const elapsedMsProp = readOwnProp(meta, 'elapsedMs');
  const stoppedProp = readOwnProp(meta, 'stopped');
  if (
    !idProp.ok ||
    !meetingIdProp.ok ||
    !kindProp.ok ||
    !mimeTypeProp.ok ||
    !elapsedMsProp.ok ||
    !stoppedProp.ok
  ) {
    return null;
  }
  if (
    !idProp.present ||
    !meetingIdProp.present ||
    !kindProp.present ||
    !isValidIdentifier(idProp.value) ||
    !isValidIdentifier(meetingIdProp.value) ||
    (kindProp.value !== 'audio' && kindProp.value !== 'video')
  ) {
    return null;
  }
  const mimeType = typeof mimeTypeProp.value === 'string' ? mimeTypeProp.value : '';
  const elapsedMs = typeof elapsedMsProp.value === 'number' ? elapsedMsProp.value : 0;
  return {
    id: idProp.value,
    scope: '',
    meetingId: meetingIdProp.value,
    title: '',
    kind: kindProp.value,
    mimeType,
    startedAt: 0,
    elapsedMs,
    chunkCount: 0,
    updatedAt: 0,
    ...(stoppedProp.present && (stoppedProp.value === 'user' || isRecordingStopReason(stoppedProp.value))
      ? { stopped: stoppedProp.value }
      : {}),
  };
}

// The recording ended and no media reached the server: tell it, best effort, so the app's recording chip lets go at once (#3196). A stop the member asked
// for carries no code; any other carries its code ('unknown' when nobody saw it end). Never throws: the server ignores it when a recording exists.
export async function reportEnded(client: Client, meta: RecordingMeta): Promise<void> {
  const snap = snapshotReportEndedMeta(meta);
  if (snap === null) return;
  const reason = stopReasonForUpload(
    snap.stopped === 'user' || isRecordingStopReason(snap.stopped) ? { stopped: snap.stopped } : {},
  );
  // The server takes at most a day (a longer one would be refused and the report lost); non-finite values default to 0.
  const lengthSeconds =
    typeof snap.elapsedMs === 'number' && Number.isFinite(snap.elapsedMs)
      ? Math.min(24 * 3600, Math.max(0, Math.round(snap.elapsedMs / 1000)))
      : 0;
  try {
    await client.recordingStopped({ meetingId: snap.meetingId, ...(reason ? { reason } : {}), lengthSeconds });
  } catch {
    // Best-effort end report: never throw into upload or recovery callers.
  }
}

export interface UploadSavedOptions {
  signal?: AbortSignal;
  // Bounded retries on transient failures (network drop, timeout, 408/429/5xx, STORAGE_UPLOAD_FAILED).
  // Retrying at this layer obtains a fresh presigned grant if storage timed out or expired on long recordings.
  maxRetries?: number;
  baseDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export type UploadSavedDetailedResult =
  | { ok: true }
  | {
      ok: false;
      message: string;
      retryable: boolean;
      authError: boolean;
      aborted?: boolean;
      empty?: boolean;
      retryAfterMs?: number;
      status?: number;
    };

const DEFAULT_UPLOAD_SAVED_RETRIES = 0;
const DEFAULT_UPLOAD_SAVED_BASE_DELAY_MS = 1_000;
const MAX_UPLOAD_SAVED_BACKOFF_MS = 15_000;

function sleepUploadRetry(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  const clamped = Number.isFinite(ms) && ms > 0 ? Math.min(MAX_UPLOAD_SAVED_BACKOFF_MS, Math.round(ms)) : 0;
  if (clamped <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, clamped);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function safeErrorStatus(error: unknown): number | undefined {
  try {
    return error instanceof LudyError && Number.isFinite(error.status) ? error.status : undefined;
  } catch {
    return undefined;
  }
}

// Detailed saved-recording upload with bounded exponential-backoff retry for transient errors.
// The device copy is deleted only after the server confirms receipt.
export async function uploadSavedDetailed(
  deps: Pick<CaptureDeps, 'store'>,
  client: Client,
  uploads: 'presigned' | 'direct',
  meta: RecordingMeta,
  options?: UploadSavedOptions,
): Promise<UploadSavedDetailedResult> {
  const snapMeta = snapshotUploadMeta(meta);
  if (snapMeta === null || (uploads !== 'presigned' && uploads !== 'direct')) {
    return { ok: false, message: DEFAULT_UPLOAD_ERROR_MESSAGE, retryable: false, authError: false };
  }
  const store = snapshotUploadStore(deps);
  if (store === null) {
    return { ok: false, message: DEFAULT_UPLOAD_ERROR_MESSAGE, retryable: false, authError: false };
  }
  const signal = options?.signal;
  const maxRetries =
    typeof options?.maxRetries === 'number' && Number.isFinite(options.maxRetries) && options.maxRetries >= 0
      ? Math.min(6, Math.floor(options.maxRetries))
      : DEFAULT_UPLOAD_SAVED_RETRIES;
  const baseDelayMs =
    typeof options?.baseDelayMs === 'number' && Number.isFinite(options.baseDelayMs) && options.baseDelayMs >= 0
      ? options.baseDelayMs
      : DEFAULT_UPLOAD_SAVED_BASE_DELAY_MS;
  const sleep = typeof options?.sleep === 'function' ? options.sleep : sleepUploadRetry;
  try {
    if (signal?.aborted) {
      return { ok: false, message: DEFAULT_UPLOAD_ERROR_MESSAGE, retryable: true, authError: false, aborted: true };
    }
    const recording = await assembleRecording(store, snapMeta);
    if (!recording) {
      try {
        await store.remove(snapMeta.id);
      } catch {
        // Ignore best-effort cleanup failure for an empty recording.
      }
      if (!signal?.aborted) {
        await reportEnded(client, snapMeta);
      }
      return { ok: false, message: 'Không có âm thanh nào được lưu', retryable: false, authError: false, empty: true };
    }
    let lastError: unknown;
    for (let attempt = 0; ; attempt += 1) {
      if (signal?.aborted) {
        return { ok: false, message: DEFAULT_UPLOAD_ERROR_MESSAGE, retryable: true, authError: false, aborted: true };
      }
      try {
        await client.uploadMedia({
          meetingId: snapMeta.meetingId,
          kind: snapMeta.kind,
          file: recording.file,
          lengthSeconds: recording.lengthSeconds,
          uploads,
          ...stopReasonOf(snapMeta),
          ...(signal ? { signal } : {}),
        });
        break;
      } catch (error) {
        lastError = error;
        if (signal?.aborted) {
          return { ok: false, message: DEFAULT_UPLOAD_ERROR_MESSAGE, retryable: true, authError: false, aborted: true };
        }
        const retryable = isTransientUploadError(error) || isAbortError(error);
        if (!retryable || attempt >= maxRetries) {
          throw lastError;
        }
        const backoffMs = Math.min(MAX_UPLOAD_SAVED_BACKOFF_MS, baseDelayMs * 2 ** attempt);
        const retryAfterMs = retryAfterMsFromError(error);
        const waitMs = Math.max(backoffMs, Math.min(MAX_UPLOAD_SAVED_BACKOFF_MS, retryAfterMs));
        await sleep(waitMs, signal);
      }
    }
    try {
      await store.remove(snapMeta.id);
    } catch (error) {
      console.warn('[clipper] post-upload local store cleanup failed', {
        name: safeErrorName(error),
      });
    }
    return { ok: true };
  } catch (error) {
    if (signal?.aborted) {
      return { ok: false, message: DEFAULT_UPLOAD_ERROR_MESSAGE, retryable: true, authError: false, aborted: true };
    }
    // The copy stays on the device for automatic/manual retry, but the recording itself is over.
    await reportEnded(client, snapMeta);
    const retryAfterMs = retryAfterMsFromError(error);
    const status = safeErrorStatus(error);
    return {
      ok: false,
      message: formatUploadErrorMessage(error),
      retryable: isTransientUploadError(error) || isAbortError(error),
      authError: isAuthUploadError(error),
      ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
      ...(status !== undefined ? { status } : {}),
    };
  }
}

// The saved recording to the meeting; the device copy goes only after the server has it.
export async function uploadSaved(
  deps: Pick<CaptureDeps, 'store'>,
  client: Client,
  uploads: 'presigned' | 'direct',
  meta: RecordingMeta,
  options?: UploadSavedOptions,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const result = await uploadSavedDetailed(deps, client, uploads, meta, options);
  return result.ok ? { ok: true } : { ok: false, message: result.message };
}
