// SPDX-License-Identifier: AGPL-3.0-only
// The messages between the popup, the background worker and the offscreen document. The popup and the background worker
// read storage (the popup calls /api/extension/me and the upload retry with the token); the offscreen document cannot, so
// the worker hands it the token of the one org and the address for the one recording. Every receiver checks who sent a
// message and the shape of what it carries (`parseStartRequest`, `parseCaptureStart`) before acting on it.
import { isRecordingStopReason, type RecordingStopReason } from '@ludy/meeting-recorder';
import {
  CONSENT_METHODS,
  isBuiltInSummaryTemplate,
  isMeetingLanguage,
  isMeetingVisibility,
  type BuiltInSummaryTemplate,
  type ConsentMethod,
  type MeetingLanguage,
  type MeetingVisibility,
} from './consent.ts';
import { parseAddress } from './ludy-address.ts';

const TITLE_MAX_CODE_POINTS = 200;
const TITLE_MAX_RAW_LENGTH = 4096;
const MAX_IDENTIFIER_LENGTH = 2048;
const MAX_TAB_URL_RAW_LENGTH = 16_384;
// Strict disallow list for IDs, tokens, consent methods, origins, and tab URLs:
// controls (\p{Cc}), invisible/format/bidi (\p{Cf}), lone UTF-16 surrogates (\p{Cs}),
// invisible fillers (\u034F, \u115F, \u1160, \u2800, \u3164, \uFFA0), Mongolian vowel separator (\u180E),
// line/paragraph separators (\u2028/\u2029), interlinear annotations (\uFFF9-\uFFFB),
// and Unicode tag characters (\u{E0000}-\u{E007F}).
const CONTROL_OR_BIDI_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u180E\u2028\u2029\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]/u;
// Strips all disallowed chars from titles except U+200D (ZWJ), which is filtered below so interior emoji ZWJ sequences stay intact.
const TITLE_DISALLOWED_NON_ZWJ_RE =
  /(?:[\p{Cc}\p{Cs}\u034F\u115F\u1160\u180E\u2028\u2029\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|(?!\u200D)\p{Cf})+/gu;
const NON_EMOJI_ZWJ_RE = /(?<!(?:\p{Extended_Pictographic}\uFE0F?|\p{Emoji_Modifier}))\u200D|\u200D(?!\p{Extended_Pictographic})/gu;
const WHITESPACE_RE = /\s/u;
const EXPLICIT_HTTP_SCHEME_RE = /^https?:\/\//i;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function isObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwn(record: Record<string, unknown>, key: string): unknown {
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

const isFiniteNonNegative = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const normalizeZero = (value: number): number => (value === 0 ? 0 : value);

function codePointCountExceeds(text: string, limit: number): boolean {
  let count = 0;
  for (let i = 0; i < text.length; i += (text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1) {
    count += 1;
    if (count > limit) return true;
  }
  return false;
}

function countCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += (text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1) {
    count += 1;
  }
  return count;
}

function cleanNonEmptyString(value: unknown, maxLength = MAX_IDENTIFIER_LENGTH): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength || CONTROL_OR_BIDI_RE.test(value)) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === '' || WHITESPACE_RE.test(trimmed) ? undefined : trimmed;
}

function boundRawTitle(raw: string): string {
  if (raw.length <= TITLE_MAX_RAW_LENGTH) return raw;
  let end = TITLE_MAX_RAW_LENGTH;
  const prev = raw.charCodeAt(end - 1);
  const next = raw.charCodeAt(end);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return raw.slice(0, end);
}

function sanitizeTitle(raw: string): string {
  const stripped = boundRawTitle(raw)
    .replace(TITLE_DISALLOWED_NON_ZWJ_RE, '')
    .replace(NON_EMOJI_ZWJ_RE, '')
    .normalize('NFC');
  if (!codePointCountExceeds(stripped, TITLE_MAX_CODE_POINTS)) return stripped;
  let result = '';
  let usedCodePoints = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(stripped)) {
    const segCodePoints = countCodePoints(segment);
    if (usedCodePoints + segCodePoints > TITLE_MAX_CODE_POINTS) break;
    result += segment;
    usedCodePoints += segCodePoints;
  }
  return result;
}

function readOriginAddress(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_IDENTIFIER_LENGTH || CONTROL_OR_BIDI_RE.test(raw)) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed === '' || WHITESPACE_RE.test(trimmed) || !EXPLICIT_HTTP_SCHEME_RE.test(trimmed)) return undefined;
  const afterScheme = trimmed.replace(EXPLICIT_HTTP_SCHEME_RE, '');
  if (
    afterScheme.includes('/') ||
    afterScheme.includes('?') ||
    afterScheme.includes('#') ||
    afterScheme.includes('@') ||
    afterScheme.includes('\\')
  ) {
    return undefined;
  }
  const parsed = parseAddress(trimmed, { allowLoopbackIp: true });
  return 'origin' in parsed && parsed.origin !== 'null' ? parsed.origin : undefined;
}

export interface StartRequest {
  title: string;
  consentMethod: string;
  consentAgreed: boolean;
  keepVideo: boolean;
  // "Ghi chú trực tiếp" (ADR-0052 L4a): off unless ticked for this one recording.
  liveNotes: boolean;
  // Built-in Vietnamese minutes template code (#8979); only the 5 built-in codes are accepted.
  summaryTemplate?: BuiltInSummaryTemplate;
  language?: MeetingLanguage;
  visibility?: MeetingVisibility;
  // From chrome.tabCapture.getMediaStreamId in the popup, after the member's click on the tab.
  streamId: string;
  // The address of that tab when the browser gave it (ADR-0055 slice 1, #4123): the server reads which call it names and stores nothing of the address.
  joinUrl?: string;
  // The active tab id being recorded, used only by the background worker to mount/unmount the optional floating capture bar (#12817).
  tabId?: number;
  // Optional pre-tag links chosen before starting (#8723).
  projectId?: string;
  partyId?: string;
}

// The part of a tab's address the server needs to tell which call it is: https, the host and the path, with no query and no fragment (a Zoom address carries the meeting passcode in its query, and a Teams one a long
// context). Undefined for anything else. The server reads the call from the same host and path, and is the authority on what they mean.
export function tabAddress(raw: unknown): string | undefined {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_TAB_URL_RAW_LENGTH ||
    CONTROL_OR_BIDI_RE.test(raw) ||
    WHITESPACE_RE.test(raw)
  ) {
    return undefined;
  }
  try {
    const url = new URL(raw);
    if (
      url.protocol !== 'https:' ||
      url.origin === 'null' ||
      url.hostname === '' ||
      url.username !== '' ||
      url.password !== ''
    ) {
      return undefined;
    }
    const address = `${url.origin}${url.pathname}`;
    return address.length <= 500 ? address : undefined;
  } catch {
    return undefined;
  }
}

export interface RecordingScope {
  orgId: string;
  address: string;
  tokenId?: string;
}
export const PENDING_SCOPE_KEY_PREFIX = 'ludy-extension-pending-scope:';
export const pendingScopeKey = (meetingId: string): string => `${PENDING_SCOPE_KEY_PREFIX}${meetingId}`;

export interface CaptureStart {
  target: 'offscreen';
  type: 'capture-start';
  address: string;
  token: string;
  orgId: string;
  uploads: 'presigned' | 'direct';
  title: string;
  consentMethod: ConsentMethod;
  consentAgreed: boolean;
  keepVideo: boolean;
  liveNotes: boolean;
  summaryTemplate?: BuiltInSummaryTemplate;
  language?: MeetingLanguage;
  visibility?: MeetingVisibility;
  streamId: string;
  joinUrl?: string;
  projectId?: string;
  partyId?: string;
}

export type OffscreenMessage =
  | CaptureStart
  | { target: 'offscreen'; type: 'capture-stop' }
  | { target: 'offscreen'; type: 'capture-pause' }
  | { target: 'offscreen'; type: 'capture-resume' }
  | { target: 'offscreen'; type: 'capture-status' };

export interface Tick {
  type: 'tick';
  elapsedMs: number;
}

// The offscreen document's once-a-second tick, or null when its time is not a finite, non-negative number: the badge clock is
// built from it, and a NaN, an Infinity, a string or a negative value must not reach `formatClock` or the toolbar title.
export function parseTick(raw: unknown): Tick | null {
  if (!isObject(raw) || readOwn(raw, 'type') !== 'tick') return null;
  const elapsedMs = readOwn(raw, 'elapsedMs');
  return isFiniteNonNegative(elapsedMs) ? { type: 'tick', elapsedMs: normalizeZero(elapsedMs) } : null;
}

// 'captureRunning': the server already has a capture of this call (ADR-0055 slice 1, #4123); the reply says which kind of client holds it and since when.
export type StartFailure = 'invalid' | 'title' | 'consentMethod' | 'consentAgreed' | 'consentPolicy' | 'permission' | 'busy' | 'signedOut' | 'device' | 'store' | 'setup' | 'captureRunning' | 'linkTarget';
export interface CaptureHeld {
  kind: 'extension' | 'app' | 'desktop';
  // An ISO time.
  since: string;
  // True when the capture that holds it is the caller's own, of another meeting (the recorder rule, #5917).
  own?: true;
}
export type StartReply =
  | { ok: true; meetingId: string; startedAt: number; micMissing: boolean; videoMissing?: boolean }
  | { ok: false; reason: StartFailure; held?: CaptureHeld };
export type StopReply = { ok: true; uploaded: boolean; meetingId: string; message?: string } | { ok: false; reason: 'idle' | 'error' };
export type PauseReply = { ok: true; paused: boolean; elapsedMs: number; resumedAt?: number } | { ok: false; reason: 'idle' | 'error' };
export type LiveNoteSyncState = 'idle' | 'saved' | 'queued' | 'error';
export const PENDING_UPLOAD_STATUS_SESSION_KEY = 'ludy-extension-pending-upload-status';
export type PendingUploadItemPhase = 'queued' | 'uploading' | 'retrying' | 'failed' | 'auth_error';
export interface PendingUploadItemStatus {
  id: string;
  meetingId: string;
  phase: PendingUploadItemPhase;
  attempts: number;
  nextRetryAt?: number;
  message?: string;
}
export interface PendingUploadQueueSnapshot {
  orgId: string | null;
  address: string | null;
  tokenId: string | null;
  activeId: string | null;
  items: Record<string, PendingUploadItemStatus>;
}
export interface PendingUploadStatusReply {
  ok: true;
  handled: true;
  snapshot: PendingUploadQueueSnapshot;
}
export interface PendingUploadActionReply {
  ok: boolean;
  handled: true;
  snapshot: PendingUploadQueueSnapshot;
}
export type LiveNoteEnqueueReply =
  | {
      ok: true;
      handled: true;
      status: 'saved' | 'queued';
      elapsedSeconds: number;
      stamp: string;
      text: string;
      isBookmark: boolean;
      savedAt: string;
      pendingCount: number;
    }
  | {
      ok: false;
      handled: true;
      code: 'MEETING_CAPTURE_ENDED' | 'NOTES_TOO_LONG' | 'QUEUE_FULL' | 'IDLE' | 'INVALID' | 'FAILED';
      pendingCount: number;
    };

export interface RecordingState {
  meetingId: string;
  title: string;
  startedAt: number;
  keepVideo: boolean;
  micMissing: boolean;
  videoMissing?: boolean;
  orgId?: string;
  address?: string;
  tokenId?: string;
  tabId?: number;
  paused?: boolean;
  elapsedMs?: number;
  resumedAt?: number;
}
export const RECORDING_KEY = 'ludy-extension-recording';

// Active recorded duration excluding paused spans, safe across popup reopens and service-worker restarts.
export function recordingElapsedMs(recording: RecordingState, nowMs = Date.now()): number {
  const raw: unknown = recording;
  if (!isObject(raw)) return 0;
  const rawElapsedMs = readOwn(raw, 'elapsedMs');
  const banked = isFiniteNonNegative(rawElapsedMs) ? normalizeZero(rawElapsedMs) : 0;
  if (readOwn(raw, 'paused') === true) return banked;
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return banked;
  const rawResumedAt = readOwn(raw, 'resumedAt');
  const rawStartedAt = readOwn(raw, 'startedAt');
  const anchor = isFiniteNonNegative(rawResumedAt)
    ? normalizeZero(rawResumedAt)
    : isFiniteNonNegative(rawStartedAt)
      ? normalizeZero(rawStartedAt)
      : null;
  if (anchor === null) return banked;
  const total = banked + Math.max(0, nowMs - anchor);
  return Number.isFinite(total) ? normalizeZero(total) : banked;
}

// A recording that ended without the member's click (A1, #3159): what the popup shows as "Ghi âm đã dừng lúc ..." until the member
// says they saw it or starts another. Codes and the meeting's own title, kept in the extension's storage only.
export interface LostState {
  meetingId: string;
  title: string;
  reason: RecordingStopReason;
  at: number;
  uploaded: boolean;
  orgId?: string;
  address?: string;
  tokenId?: string;
}
export const LOST_KEY = 'ludy-extension-recording-lost';

// What the offscreen document tells the worker once the recording ended by itself and what was saved has been uploaded (or not).
export interface Lost {
  type: 'lost';
  reason: RecordingStopReason;
  meetingId: string;
  title: string;
  uploaded: boolean;
}

export function parseLost(raw: unknown): Lost | null {
  if (!isObject(raw) || readOwn(raw, 'type') !== 'lost') return null;
  const reason = readOwn(raw, 'reason');
  const meetingId = readOwn(raw, 'meetingId');
  const title = readOwn(raw, 'title');
  const uploaded = readOwn(raw, 'uploaded');
  const validMeetingId = cleanNonEmptyString(meetingId);
  if (!isRecordingStopReason(reason) || !validMeetingId || typeof title !== 'string' || typeof uploaded !== 'boolean') return null;
  return { type: 'lost', reason, meetingId: validMeetingId, title: sanitizeTitle(title), uploaded };
}

export function readLost(raw: unknown): LostState | null {
  if (!isObject(raw)) return null;
  const meetingId = readOwn(raw, 'meetingId');
  const title = readOwn(raw, 'title');
  const reason = readOwn(raw, 'reason');
  const at = readOwn(raw, 'at');
  const uploaded = readOwn(raw, 'uploaded');
  const orgId = readOwn(raw, 'orgId');
  const address = readOwn(raw, 'address');
  const tokenId = readOwn(raw, 'tokenId');
  const validMeetingId = cleanNonEmptyString(meetingId);
  if (!validMeetingId || typeof title !== 'string' || !isRecordingStopReason(reason) || !isFiniteNonNegative(at) || typeof uploaded !== 'boolean') return null;
  const validOrgId = cleanNonEmptyString(orgId);
  const validAddress = readOriginAddress(address);
  const validTokenId = cleanNonEmptyString(tokenId);
  return {
    meetingId: validMeetingId,
    title: sanitizeTitle(title),
    reason,
    at: normalizeZero(at),
    uploaded,
    ...(validOrgId ? { orgId: validOrgId } : {}),
    ...(validAddress ? { address: validAddress } : {}),
    ...(validTokenId ? { tokenId: validTokenId } : {}),
  };
}

// Only this extension's own pages and worker may send it a message: an id that is not ours (another extension, a page
// that reached the runtime) is refused. `chrome.runtime.id` is passed in so the check tests without a browser.
export const isOwnSender = (sender: unknown, ownId: string | undefined): boolean => {
  if (typeof ownId !== 'string') return false;
  const validOwnId = cleanNonEmptyString(ownId);
  if (!validOwnId || validOwnId !== ownId) return false;
  if (!isObject(sender)) return false;
  return readOwn(sender, 'id') === validOwnId;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const optionalUuid = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length === 36 && UUID_RE.test(value) ? value.toLowerCase() : undefined;
const optionalSummaryTemplate = (value: unknown): BuiltInSummaryTemplate | undefined =>
  isBuiltInSummaryTemplate(value) ? value : undefined;
const optionalMeetingLanguage = (value: unknown): MeetingLanguage | undefined =>
  isMeetingLanguage(value) ? value : undefined;
const optionalMeetingVisibility = (value: unknown): MeetingVisibility | undefined =>
  isMeetingVisibility(value) ? value : undefined;

// The start request of the popup, or null when any field is not what it must be. The flags are booleans, not truthy
// values: a string "false" must not count as consent, nor as a video or live notes that were not asked for.
export function parseStartRequest(raw: unknown): StartRequest | null {
  if (!isObject(raw)) return null;
  const title = readOwn(raw, 'title');
  const consentMethod = readOwn(raw, 'consentMethod');
  const consentAgreed = readOwn(raw, 'consentAgreed');
  const keepVideo = readOwn(raw, 'keepVideo');
  const liveNotes = readOwn(raw, 'liveNotes');
  const summaryTemplate = readOwn(raw, 'summaryTemplate');
  const language = readOwn(raw, 'language');
  const visibility = readOwn(raw, 'visibility');
  const streamId = readOwn(raw, 'streamId');
  const joinUrl = readOwn(raw, 'joinUrl');
  const tabId = readOwn(raw, 'tabId');
  const projectId = readOwn(raw, 'projectId');
  const partyId = readOwn(raw, 'partyId');
  const validConsentMethod = cleanNonEmptyString(consentMethod);
  const validStreamId = cleanNonEmptyString(streamId);
  if (typeof title !== 'string' || !validConsentMethod || validConsentMethod !== consentMethod || !validStreamId) return null;
  if (typeof consentAgreed !== 'boolean' || typeof keepVideo !== 'boolean' || typeof liveNotes !== 'boolean') return null;
  // The tab's address is a hint: anything that is not an https address is left out, never a reason to refuse the start, and only its host and path are kept.
  const address = tabAddress(joinUrl);
  const validTabId = typeof tabId === 'number' && Number.isSafeInteger(tabId) && tabId >= 0 ? normalizeZero(tabId) : undefined;
  const validTemplate = optionalSummaryTemplate(summaryTemplate);
  const validLanguage = optionalMeetingLanguage(language);
  const validVisibility = optionalMeetingVisibility(visibility);
  const validProjectId = optionalUuid(projectId);
  const validPartyId = optionalUuid(partyId);
  return {
    title: sanitizeTitle(title),
    consentMethod: validConsentMethod,
    consentAgreed,
    keepVideo,
    liveNotes,
    streamId: validStreamId,
    ...(validTemplate ? { summaryTemplate: validTemplate } : {}),
    ...(validLanguage ? { language: validLanguage } : {}),
    ...(validVisibility ? { visibility: validVisibility } : {}),
    ...(address ? { joinUrl: address } : {}),
    ...(validTabId !== undefined ? { tabId: validTabId } : {}),
    ...(validProjectId ? { projectId: validProjectId } : {}),
    ...(validPartyId ? { partyId: validPartyId } : {}),
  };
}

const PENDING_UPLOAD_PHASES: ReadonlySet<string> = new Set<PendingUploadItemPhase>([
  'queued',
  'uploading',
  'retrying',
  'failed',
  'auth_error',
]);
const PENDING_UPLOAD_SNAPSHOT_MAX_ITEMS = 64;
const UNSAFE_SNAPSHOT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function readPendingUploadQueueSnapshot(raw: unknown): PendingUploadQueueSnapshot | null {
  if (!isObject(raw)) return null;
  const rawOrgId = readOwn(raw, 'orgId');
  const rawAddress = readOwn(raw, 'address');
  const rawTokenId = readOwn(raw, 'tokenId');
  const rawActiveId = readOwn(raw, 'activeId');
  const rawItems = readOwn(raw, 'items');
  const orgId = rawOrgId === null || rawOrgId === undefined ? null : (cleanNonEmptyString(rawOrgId) ?? null);
  const address = rawAddress === null || rawAddress === undefined ? null : (readOriginAddress(rawAddress) ?? null);
  const tokenId = rawTokenId === null || rawTokenId === undefined ? null : (cleanNonEmptyString(rawTokenId) ?? null);
  const activeId = rawActiveId === null || rawActiveId === undefined ? null : (cleanNonEmptyString(rawActiveId) ?? null);
  const items: Record<string, PendingUploadItemStatus> = Object.create(null) as Record<string, PendingUploadItemStatus>;
  if (isObject(rawItems)) {
    let count = 0;
    for (const [key, val] of Object.entries(rawItems)) {
      if (count >= PENDING_UPLOAD_SNAPSHOT_MAX_ITEMS) break;
      if (UNSAFE_SNAPSHOT_KEYS.has(key) || !isObject(val)) continue;
      const id = cleanNonEmptyString(readOwn(val, 'id'));
      const meetingId = cleanNonEmptyString(readOwn(val, 'meetingId'));
      const phase = readOwn(val, 'phase');
      const attempts = readOwn(val, 'attempts');
      const nextRetryAt = readOwn(val, 'nextRetryAt');
      const message = readOwn(val, 'message');
      if (
        !id ||
        id !== key ||
        !meetingId ||
        typeof phase !== 'string' ||
        !PENDING_UPLOAD_PHASES.has(phase) ||
        !isFiniteNonNegative(attempts)
      ) {
        continue;
      }
      items[id] = {
        id,
        meetingId,
        phase: phase as PendingUploadItemPhase,
        attempts: Math.floor(attempts),
        ...(isFiniteNonNegative(nextRetryAt) ? { nextRetryAt: normalizeZero(nextRetryAt) } : {}),
        ...(typeof message === 'string' && message.trim() !== '' ? { message: sanitizeTitle(message) } : {}),
      };
      count += 1;
    }
  }
  return { orgId, address, tokenId, activeId, items };
}

export function readPendingScope(raw: unknown): RecordingScope | null {
  if (!isObject(raw)) return null;
  const orgId = readOwn(raw, 'orgId');
  const address = readOwn(raw, 'address');
  const tokenId = readOwn(raw, 'tokenId');
  const validOrgId = cleanNonEmptyString(orgId);
  const validAddress = readOriginAddress(address);
  if (!validOrgId || !validAddress) return null;
  const validTokenId = cleanNonEmptyString(tokenId);
  return {
    orgId: validOrgId,
    address: validAddress,
    ...(validTokenId ? { tokenId: validTokenId } : {}),
  };
}

// The worker's capture command for the offscreen document, or null when it is malformed.
export function parseCaptureStart(raw: unknown): CaptureStart | null {
  if (!isObject(raw) || readOwn(raw, 'target') !== 'offscreen' || readOwn(raw, 'type') !== 'capture-start') return null;
  const address = readOwn(raw, 'address');
  const token = readOwn(raw, 'token');
  const orgId = readOwn(raw, 'orgId');
  const uploads = readOwn(raw, 'uploads');
  const request = parseStartRequest({
    title: readOwn(raw, 'title'),
    consentMethod: readOwn(raw, 'consentMethod'),
    consentAgreed: readOwn(raw, 'consentAgreed'),
    keepVideo: readOwn(raw, 'keepVideo'),
    liveNotes: readOwn(raw, 'liveNotes'),
    summaryTemplate: readOwn(raw, 'summaryTemplate'),
    language: readOwn(raw, 'language'),
    visibility: readOwn(raw, 'visibility'),
    streamId: readOwn(raw, 'streamId'),
    joinUrl: readOwn(raw, 'joinUrl'),
    projectId: readOwn(raw, 'projectId'),
    partyId: readOwn(raw, 'partyId'),
  });
  if (!request || request.consentAgreed !== true) return null;
  const validAddress = readOriginAddress(address);
  const validToken = cleanNonEmptyString(token);
  const validOrgId = cleanNonEmptyString(orgId);
  if (!validAddress || !validToken || !validOrgId) return null;
  if (uploads !== 'presigned' && uploads !== 'direct') return null;
  if (!(CONSENT_METHODS as readonly string[]).includes(request.consentMethod)) return null;
  return {
    target: 'offscreen',
    type: 'capture-start',
    address: validAddress,
    token: validToken,
    orgId: validOrgId,
    uploads,
    ...request,
    consentMethod: request.consentMethod as ConsentMethod,
  };
}
