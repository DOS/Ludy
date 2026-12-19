// SPDX-License-Identifier: AGPL-3.0-only
// The facts the Meetings screens use about recordings a meeting platform finished (meetings integrations C1, #3173): what a row offers, why it cannot be imported, how often to look again
// and which words a failure code gets. Pure functions, so the screens and their tests share one reading of a row.
import {
  IMPORT_CONSENT_METHODS,
  INVISIBLE_PATTERN,
  MEETING_PLATFORM_ERROR_CODES,
  MEETING_PLATFORM_IMPORT_MAX_BYTES,
  MEETING_PLATFORM_PROVIDERS,
  MEETING_PLATFORM_TRANSCRIPT_PROVIDERS,
  MEETING_PLATFORM_VIDEO_MAX_BYTES,
  TRANSCRIPTION_MAKERS,
  TRANSCRIPT_SEGMENTS_MAX,
  consentMethodAllowed,
  type ImportConsentMethod,
  type MeetingConsentPolicy,
  type MeetingPlatformErrorCode,
  type MeetingPlatformProvider,
  type MeetingPlatformRecordingView,
  type TranscriptionMaker,
} from '@ludy/kernel-contract';
import { foldSearchText } from './meeting-series-workbench.ts';

// The guide for the Microsoft 365 administrator of a Teams connection (the two steps in their own admin pages): the runbook of the repository, which is public.
export const MEETINGS_TEAMS_GUIDE = 'https://github.com/DOS/Ludy/blob/main/docs/runbooks/meetings-teams.md';

// The longest recording the import accepts: the transcription limit of 90 minutes (the product owner's rule for C1). A longer one is shown as too long to import.
export const IMPORT_MAX_SECONDS = 90 * 60;

// While a row is being downloaded, waiting to be claimed or being sealed, the list is read every 5 seconds; otherwise once a minute.
export const POLL_BUSY_MS = 5_000;
export const POLL_IDLE_MS = 60_000;

export type RecordingStatus = MeetingPlatformRecordingView['status'];

type ExternalTranscriptionMaker = Exclude<TranscriptionMaker, 'ludy'>;

const MEETING_PLATFORM_PROVIDER_SET: ReadonlySet<string> = new Set(MEETING_PLATFORM_PROVIDERS);
const MEETING_PLATFORM_TRANSCRIPT_PROVIDER_SET: ReadonlySet<string> = new Set(MEETING_PLATFORM_TRANSCRIPT_PROVIDERS);
const MEETING_PLATFORM_ERROR_CODE_SET: ReadonlySet<string> = new Set(MEETING_PLATFORM_ERROR_CODES);
const IMPORT_CONSENT_METHOD_SET: ReadonlySet<string> = new Set(IMPORT_CONSENT_METHODS);
const EXTERNAL_TRANSCRIPTION_MAKER_SET: ReadonlySet<string> = new Set(
  TRANSCRIPTION_MAKERS.filter((maker): maker is ExternalTranscriptionMaker => maker !== 'ludy'),
);
const FINAL_ERROR_SET: ReadonlySet<string> = new Set(['recording_gone', 'no_audio', 'no_transcript', 'too_large', 'too_long']);
const BENIGN_CLAIM_REFUSAL_CODES: ReadonlySet<string> = new Set(['MEETING_PLATFORM_STATE', 'MEETING_PLATFORM_NOT_FOUND']);
const INVISIBLE_TITLE_CHARS_RE = new RegExp(`(?:[\\p{Cc}\\p{Cf}]|${INVISIBLE_PATTERN})+`, 'gu');
const ISO_INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})$/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonArrayObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOwn(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function safeProp(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    const result: unknown = Reflect.get(value, key);
    return result;
  } catch {
    return undefined;
  }
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function hasVisibleTitle(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  return raw.replace(INVISIBLE_TITLE_CHARS_RE, '').trim().length > 0;
}

function isKnownProvider(value: unknown): value is MeetingPlatformProvider {
  return typeof value === 'string' && MEETING_PLATFORM_PROVIDER_SET.has(value);
}

function isKnownErrorCode(value: unknown): value is MeetingPlatformErrorCode {
  return typeof value === 'string' && MEETING_PLATFORM_ERROR_CODE_SET.has(value);
}

function isImportConsentMethod(value: unknown): value is ImportConsentMethod {
  return typeof value === 'string' && IMPORT_CONSENT_METHOD_SET.has(value);
}

function isExternalTranscriptionMaker(value: unknown): value is ExternalTranscriptionMaker {
  return typeof value === 'string' && EXTERNAL_TRANSCRIPTION_MAKER_SET.has(value);
}

export const isInFlight = (status: RecordingStatus): boolean => status === 'importing' || status === 'staged' || status === 'claimed';

export function pollMs(rows: readonly MeetingPlatformRecordingView[] | undefined): number {
  if (!Array.isArray(rows)) return POLL_IDLE_MS;
  for (const r of rows) {
    if (isNonArrayObject(r) && isInFlight(r.status)) return POLL_BUSY_MS;
  }
  return POLL_IDLE_MS;
}

// Why a recording cannot be imported by a click, in the order the server's own checks would meet them; null when it can.
export type ImportBlock = 'video_only' | 'transcript_only' | 'too_long' | 'too_large';

// A recording with neither an audio nor a video file whose provider can hand over its own transcript is imported as that transcript (C2, #3174): Ludy copies the platform's lines and keeps no audio. The
// server applies the same rule (the command, the job and the claim route), so the screen never offers a click the server would refuse.
export function isTranscriptImport(row: Pick<MeetingPlatformRecordingView, 'provider' | 'hasAudio' | 'hasVideo' | 'hasTranscript'>): boolean {
  if (!isNonArrayObject(row)) return false;
  return (
    row.hasAudio === false &&
    row.hasVideo === false &&
    row.hasTranscript === true &&
    typeof row.provider === 'string' &&
    MEETING_PLATFORM_TRANSCRIPT_PROVIDER_SET.has(row.provider)
  );
}

function isVideoPairSide(row: Pick<MeetingPlatformRecordingView, 'hasVideo' | 'hasTranscript'>): boolean {
  return row.hasVideo === true && row.hasTranscript === false;
}

function isPairActiveStatus(status: unknown): boolean {
  return status === 'importing' || status === 'staged' || status === 'claimed' || status === 'imported';
}

function canonicalPairStartedAt(startedAt: string): string {
  const trimmed = startedAt.trim();
  const match = ISO_INSTANT_RE.exec(trimmed);
  if (match === null) return `raw:${trimmed}`;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const fracRaw = match[7] ?? '';
  const tzRaw = match[8] ?? 'Z';
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return `raw:${trimmed}`;
  const monthEnd = new Date(0);
  monthEnd.setUTCFullYear(year, month, 0);
  const maxDay = monthEnd.getUTCDate();
  if (day < 1 || day > maxDay) return `raw:${trimmed}`;
  const msPart = fracRaw === '' ? 0 : Number(fracRaw.slice(0, 3).padEnd(3, '0'));
  let offsetMinutes = 0;
  if (tzRaw !== 'Z' && tzRaw !== 'z') {
    const sign = tzRaw[0] === '-' ? -1 : 1;
    const digits = tzRaw.slice(1).replace(':', '');
    const offH = Number(digits.slice(0, 2));
    const offM = Number(digits.slice(2, 4));
    if (offH > 23 || offM > 59) return `raw:${trimmed}`;
    offsetMinutes = sign * (offH * 60 + offM);
  }
  const instant = new Date(0);
  instant.setUTCFullYear(year, month - 1, day);
  instant.setUTCHours(hour, minute, second, msPart);
  const utcMs = instant.getTime() - offsetMinutes * 60_000;
  return Number.isFinite(utcMs) ? `ms:${utcMs}` : `raw:${trimmed}`;
}

function pairKey(row: Pick<MeetingPlatformRecordingView, 'connectionId' | 'provider' | 'startedAt' | 'title'>): string | null {
  if (
    typeof row.connectionId !== 'string' ||
    typeof row.provider !== 'string' ||
    typeof row.startedAt !== 'string' ||
    typeof row.title !== 'string'
  ) {
    return null;
  }
  return JSON.stringify([row.connectionId, row.provider, canonicalPairStartedAt(row.startedAt), row.title.normalize('NFC')]);
}

interface ActivePairIndex {
  readonly activeVideoByKey: ReadonlyMap<string, string | true>;
  readonly activeTranscriptByKey: ReadonlyMap<string, string | true>;
}

function recordActiveId(map: Map<string, string | true>, key: string, id: string): void {
  const prev = map.get(key);
  if (prev === undefined) {
    map.set(key, id);
  } else if (prev !== true && prev !== id) {
    map.set(key, true);
  }
}

function buildActivePairIndex(rows: readonly MeetingPlatformRecordingView[]): ActivePairIndex {
  const activeVideoByKey = new Map<string, string | true>();
  const activeTranscriptByKey = new Map<string, string | true>();
  for (const row of rows) {
    if (!isNonArrayObject(row) || typeof row.id !== 'string' || !isPairActiveStatus(row.status)) continue;
    const key = pairKey(row);
    if (key === null) continue;
    if (isTranscriptImport(row)) {
      recordActiveId(activeTranscriptByKey, key, row.id);
    } else if (isVideoPairSide(row)) {
      recordActiveId(activeVideoByKey, key, row.id);
    }
  }
  return { activeVideoByKey, activeTranscriptByKey };
}

function isPairTakenInIndex(index: ActivePairIndex, row: MeetingPlatformRecordingView): boolean {
  if (!isNonArrayObject(row) || typeof row.id !== 'string') return false;
  const key = pairKey(row);
  if (key === null) return false;
  if (isTranscriptImport(row)) {
    const entry = index.activeVideoByKey.get(key);
    return entry !== undefined && (entry === true || entry !== row.id);
  }
  if (isVideoPairSide(row)) {
    const entry = index.activeTranscriptByKey.get(key);
    return entry !== undefined && (entry === true || entry !== row.id);
  }
  return false;
}

// The other row of one meeting that a platform offers twice (a video and its transcript alone, ADR-0055) is on its way or done: its start is refused by the server (`MEETING_PLATFORM_PAIR_TAKEN`), so the screen
// shows the row as taken instead of a button that would only fail. The view carries no platform key, so the two rows are told apart the way the server's list makes them: the same connection, title and start,
// one a transcript-only row and the other a row with a video file.
export function pairTaken(rows: readonly MeetingPlatformRecordingView[], row: MeetingPlatformRecordingView): boolean {
  if (!Array.isArray(rows) || !isNonArrayObject(row) || typeof row.id !== 'string') return false;
  const mineTranscript = isTranscriptImport(row);
  if (!mineTranscript && !isVideoPairSide(row)) return false;
  const targetKey = pairKey(row);
  if (targetKey === null) return false;
  for (const other of rows) {
    if (!isNonArrayObject(other) || typeof other.id !== 'string' || other.id === row.id || !isPairActiveStatus(other.status)) continue;
    const matchesSide = mineTranscript ? isVideoPairSide(other) : isTranscriptImport(other);
    if (!matchesSide) continue;
    if (pairKey(other) === targetKey) return true;
  }
  return false;
}

// Why a recording cannot be imported, or null. A recording with only a video file can be imported where the deployment can take the audio out of it (`videoImportMaxBytes`, C2a #3306); then the video's own size
// cap applies, as that deployment sets it (the audio that comes out is capped when it is staged). A transcript-only recording of a provider with a transcript path has no length or size limit of Ludy's own
// (nothing is transcribed or stored but its lines); one of a provider without that path is shown as such.
export function importBlock(
  row: Pick<MeetingPlatformRecordingView, 'provider' | 'hasAudio' | 'hasVideo' | 'hasTranscript' | 'videoImportMaxBytes' | 'lengthSeconds' | 'sizeBytes'>,
): ImportBlock | null {
  if (!isNonArrayObject(row)) return 'video_only';
  if (isTranscriptImport(row)) return null;
  const hasAudio = row.hasAudio === true;
  const hasVideo = row.hasVideo === true;
  const hasTranscript = row.hasTranscript === true;
  const videoCap = isPositiveFinite(row.videoImportMaxBytes) ? row.videoImportMaxBytes : null;
  if (!hasAudio && !(hasVideo && videoCap !== null)) {
    return hasTranscript && !hasVideo ? 'transcript_only' : 'video_only';
  }
  if (row.lengthSeconds !== null && row.lengthSeconds !== undefined) {
    if (typeof row.lengthSeconds !== 'number' || !Number.isFinite(row.lengthSeconds) || row.lengthSeconds > IMPORT_MAX_SECONDS) {
      return 'too_long';
    }
  }
  if (row.sizeBytes !== null && row.sizeBytes !== undefined) {
    const maxBytes = hasAudio ? MEETING_PLATFORM_IMPORT_MAX_BYTES : Math.min(MEETING_PLATFORM_VIDEO_MAX_BYTES, videoCap ?? 0);
    if (typeof row.sizeBytes !== 'number' || !Number.isFinite(row.sizeBytes) || row.sizeBytes > maxBytes) {
      return 'too_large';
    }
  }
  return null;
}

// The words of a failure: the key under meetings.platform.errors for a known code, and the general one for anything else (a code from a newer server).
export function errorKey(code: string | null | undefined): MeetingPlatformErrorCode | 'unknown' {
  return isKnownErrorCode(code) ? code : 'unknown';
}

// A length in words ("1 giờ 5 phút", "45 phút", "under 1 minute") from seconds; the parts are the screen's own translated units.
export function lengthParts(seconds: number): { hours: number; minutes: number } {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return { hours: 0, minutes: 0 };
  }
  const total = Math.round(seconds / 60);
  return { hours: Math.floor(total / 60), minutes: total % 60 };
}

// The submit button of the import dialog: under standard policy a non-blank title and idle submit suffice for 1-click import (sending platform_notice); under strict policy a written consent method accepted by the org's policy is selected and the consent box is ticked.
// Fails closed on any unrecognized or missing policy, invisible-only titles, or non-boolean flags.
export function canSubmitImport(input: { consentMethod: ImportConsentMethod | ''; consentTicked: boolean; title: string; policy: MeetingConsentPolicy; pending: boolean }): boolean {
  const raw: unknown = input;
  if (!isPlainRecord(raw)) return false;
  if (!hasVisibleTitle(readOwn(raw, 'title')) || readOwn(raw, 'pending') !== false) return false;
  const policy = readOwn(raw, 'policy');
  if (policy === 'standard') return true;
  if (policy !== 'strict') return false;
  const consentMethod = readOwn(raw, 'consentMethod');
  return isImportConsentMethod(consentMethod) && consentMethodAllowed('strict', consentMethod) && readOwn(raw, 'consentTicked') === true;
}

// A failed row can be tried again unless the same failure would come back: the platform no longer has it, it has no audio, or it is too large or too long.
export function canRetry(row: Pick<MeetingPlatformRecordingView, 'errorCode' | 'provider' | 'hasAudio' | 'hasVideo' | 'hasTranscript' | 'videoImportMaxBytes' | 'lengthSeconds' | 'sizeBytes'>): boolean {
  if (!isNonArrayObject(row)) return false;
  return importBlock(row) === null && !(typeof row.errorCode === 'string' && FINAL_ERROR_SET.has(row.errorCode));
}

// The rows the member's own request should claim now: staged, linked to their meeting and not tried on this page yet. The caller adds each id to `tried` as it starts, so a row is claimed once per
// page mount and a refusal is never retried in a loop.
export function rowsToClaim(rows: readonly MeetingPlatformRecordingView[] | undefined, tried: ReadonlySet<string>): Array<{ id: string; meetingId: string; transcript: boolean }> {
  if (!Array.isArray(rows)) return [];
  const out: Array<{ id: string; meetingId: string; transcript: boolean }> = [];
  const seen = new Set<string>();
  const hasTried = typeof tried?.has === 'function' ? (id: string) => tried.has(id) : () => false;
  for (const row of rows) {
    if (!isNonArrayObject(row) || row.status !== 'staged') continue;
    if (typeof row.id !== 'string' || row.id.trim().length === 0) continue;
    if (typeof row.meetingId !== 'string' || row.meetingId.trim().length === 0) continue;
    if (hasTried(row.id) || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push({ id: row.id, meetingId: row.meetingId, transcript: isTranscriptImport(row) });
  }
  return out;
}

function isBenignClaimCode(code: unknown): boolean {
  return typeof code === 'string' && BENIGN_CLAIM_REFUSAL_CODES.has(code);
}

// A claim the server refuses because the row has already moved on (another tab claimed it first, or it is no longer staged or no longer the member's) is not an error for the member: the next read of
// the list says what became of it. Any other failure (a network error, a server error, a media check that could not run) is shown, with a way to try again.
export function isBenignClaimRefusal(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if (isBenignClaimCode(safeProp(error, 'code'))) return true;
  const data = safeProp(error, 'data');
  if (isBenignClaimCode(safeProp(data, 'code'))) return true;
  const cause = safeProp(error, 'cause');
  if (isBenignClaimCode(safeProp(cause, 'code'))) return true;
  const causeData = safeProp(cause, 'data');
  return isBenignClaimCode(safeProp(causeData, 'code'));
}

// Whether a suggested recording already matches a visible Ludy meeting (#4123 Step 3): only suggestions show the notice instead of Import.
export function matchedSuggestion(row: Pick<MeetingPlatformRecordingView, 'status' | 'matchedMeeting'>): { meetingId: string } | null {
  if (!isNonArrayObject(row) || row.status !== 'suggested') return null;
  const matched = row.matchedMeeting;
  if (matched === null || !isNonArrayObject(matched) || typeof matched.meetingId !== 'string' || matched.meetingId.trim().length === 0) return null;
  return matched;
}

// Whose transcription a meeting's lines are, when they came from a meeting platform (C2, #3174; C4, #3176): the platform that wrote them, and whether the transcript may have been cut. A draft holds at most
// TRANSCRIPT_SEGMENTS_MAX lines and the import reads no more, so a platform transcript of exactly that many lines is cut or just at the limit; the screen says so in words that hold either way (#3922).
// Null for Ludy's own transcription or unrecognized sources.
export function platformTranscript(segments: ReadonlyArray<{ source: TranscriptionMaker }>): { platform: Exclude<TranscriptionMaker, 'ludy'>; cut: boolean } | null {
  if (!Array.isArray(segments)) return null;
  let platform: ExternalTranscriptionMaker | null = null;
  for (const segment of segments) {
    if (isNonArrayObject(segment) && isExternalTranscriptionMaker(segment.source)) {
      platform = segment.source;
      break;
    }
  }
  if (platform === null) return null;
  return { platform, cut: segments.length >= TRANSCRIPT_SEGMENTS_MAX };
}

export const RECORDING_BUCKETS = ['ready', 'in_progress', 'imported', 'failed', 'blocked'] as const;
export type RecordingBucket = (typeof RECORDING_BUCKETS)[number];
export type RecordingBucketFilter = 'all' | RecordingBucket;
export const RECORDINGS_SEARCH_THRESHOLD = 4;
const RECORDING_BUCKET_SET: ReadonlySet<string> = new Set(RECORDING_BUCKETS);

function classifyRecordingBucket(row: MeetingPlatformRecordingView, isTaken: () => boolean): RecordingBucket | null {
  if (!isNonArrayObject(row)) return null;
  if (isInFlight(row.status)) return 'in_progress';
  if (row.status === 'imported') return 'imported';
  if (row.status === 'failed') return 'failed';
  if (row.status !== 'suggested') return null;
  if (matchedSuggestion(row) !== null) return 'imported';
  if (importBlock(row) !== null || isTaken()) return 'blocked';
  return 'ready';
}

/** Classifies a recording row into its triage bucket. Dismissed rows return null so they appear only under All. */
export function recordingBucket(row: MeetingPlatformRecordingView, allRows: readonly MeetingPlatformRecordingView[]): RecordingBucket | null {
  return classifyRecordingBucket(row, () => pairTaken(allRows, row));
}

export function recordingBucketCounts(rows: readonly MeetingPlatformRecordingView[]): Record<RecordingBucket, number> {
  const counts: Record<RecordingBucket, number> = { ready: 0, in_progress: 0, imported: 0, failed: 0, blocked: 0 };
  if (!Array.isArray(rows) || rows.length === 0) return counts;
  const pairIndex = buildActivePairIndex(rows);
  for (const row of rows) {
    const bucket = classifyRecordingBucket(row, () => isPairTakenInIndex(pairIndex, row));
    if (bucket !== null) counts[bucket] += 1;
  }
  return counts;
}

/** Distinct providers present in the current recordings list, preserving first-seen order. */
export function recordingProviders(rows: readonly MeetingPlatformRecordingView[]): MeetingPlatformProvider[] {
  if (!Array.isArray(rows)) return [];
  const seen = new Set<MeetingPlatformProvider>();
  const out: MeetingPlatformProvider[] = [];
  for (const row of rows) {
    if (!isNonArrayObject(row) || !isKnownProvider(row.provider)) continue;
    if (!seen.has(row.provider)) {
      seen.add(row.provider);
      out.push(row.provider);
    }
  }
  return out;
}

/** Filters platform recordings by triage bucket, provider, and diacritic-folded title search. */
export function filterPlatformRecordings(
  rows: readonly MeetingPlatformRecordingView[],
  filter: { bucket: RecordingBucketFilter; provider: MeetingPlatformProvider | 'all'; query: string },
): MeetingPlatformRecordingView[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const rawFilter: unknown = filter;
  if (!isPlainRecord(rawFilter)) return [];
  const bucket = rawFilter.bucket;
  const provider = rawFilter.provider;
  if (bucket !== 'all' && (typeof bucket !== 'string' || !RECORDING_BUCKET_SET.has(bucket))) return [];
  if (provider !== 'all' && !isKnownProvider(provider)) return [];
  const rawQuery = typeof rawFilter.query === 'string' ? rawFilter.query : '';
  const foldedQuery = foldSearchText(rawQuery);
  const words = foldedQuery === '' ? [] : foldedQuery.split(/\s+/).filter((w) => w !== '');
  const pairIndex = bucket === 'ready' || bucket === 'blocked' ? buildActivePairIndex(rows) : null;
  const out: MeetingPlatformRecordingView[] = [];
  for (const row of rows) {
    if (!isNonArrayObject(row)) continue;
    if (bucket !== 'all' && classifyRecordingBucket(row, () => (pairIndex !== null ? isPairTakenInIndex(pairIndex, row) : false)) !== bucket) {
      continue;
    }
    if (provider !== 'all' && row.provider !== provider) continue;
    if (words.length > 0) {
      const hay = typeof row.title === 'string' ? foldSearchText(row.title) : '';
      if (!words.every((w) => hay.includes(w))) continue;
    }
    out.push(row);
  }
  return out;
}
