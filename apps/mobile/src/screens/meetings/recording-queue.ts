// SPDX-License-Identifier: AGPL-3.0-only
// Persistent, tenant-scoped, atomic offline upload queue for mobile meeting recordings (issue #4889, Slice 3b).
// Keyed strictly by (serverUrl, orgId, userId), persisted in Keychain-safe UTF-8 chunks with epoch/generation isolation,
// and wiped completely on sign-out. Raw audio bytes stay in memory or local device URI only (never written to Keychain).

import type { KeyValue } from '../../auth/vault.ts';
import { isSafeLocalReceiptUri } from '../../platform/media.ts';
import { type MeetingVisibility } from './model.ts';
import {
  ACCEPTED_MEETING_AUDIO_MIME_TYPES,
  CONSENT_NOTICE_VERSION,
  isLiveConsentMethod,
  MAX_MEETING_AUDIO_BYTES,
  MEETING_TITLE_MAX,
  normalizeSummaryTemplate,
  sanitizePendingRecordingNotes,
  type AcceptedMeetingAudioMimeType,
  type BuiltInSummaryTemplate,
  type LiveConsentMethod,
  type MeetingLanguage,
  type PendingRecordingNote,
} from './recording-model.ts';

const MANIFEST_KEY = 'ludy.meetings.recqueue.manifest.v1';
const VERIFIED_ORGS_KEY = 'ludy.meetings.recqueue.orgs.v1';
const CLEANUP_KEY = 'ludy.meetings.recqueue.cleanup.v1';
const SLOT_META_PREFIX = 'ludy.meetings.recqueue.slot.meta.v1.';
const SLOT_STAGE_PREFIX = 'ludy.meetings.recqueue.slot.stage.v1.';
const SLOT_CHUNK_PREFIX = 'ludy.meetings.recqueue.slot.v1.';

const QUEUE_VERSION = 1;
const MAX_CHUNKS_PER_SLOT = 32;
const MAX_CHUNK_BYTES = 1600;
export const MAX_RECORDING_QUEUE_ITEMS = 15;
export const MAX_RECORDING_SCOPES = 8;

export const MAX_RECORDING_RETRY_ATTEMPTS = 5;

// A recording that failed to upload is kept this long, shown with the days left, and then deleted with its audio file. Counted from the entry's last change (the day it failed).
export const FAILED_RECORDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// A time this far ahead of the clock is a clock that is wrong now: such an entry is never judged by it.
export const FUTURE_SLACK_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// The manifest is one secure-store value (the platform limit is 2048 bytes): it is cut only above this, and only by slots that hold nothing unsent.
const MANIFEST_MAX_BYTES = 1900;
const SWEEP_STATE_KEY = 'ludy.meetings.recqueue.sweep.v1';
// After the store finds something it cannot read (an invalid manifest, a slot with a missing chunk), the file sweep judges no file for this long: those entries may still name files.
export const UNREADABLE_HOLD_MS = 30 * DAY_MS;
// An unreadable slot or manifest is not overwritten by the next save at once (a flaky read is not a lost queue): only when it has stayed unreadable this long.
export const UNREADABLE_OVERWRITE_AFTER_MS = DAY_MS;
// The slot ids the store hands out and the sweep and the wipe look through (one slot per account on the phone, a handful at most).
const SLOT_ID_SCAN_LIMIT = 200;
// Two findings this far apart are two episodes (a flaky read that healed, then a real corruption): the day of protection starts again for the second.
const UNREADABLE_EPISODE_GAP_MS = 3 * DAY_MS;

export interface MeetingRecordingScope {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
}

export type RecordingQueueItemStatus = 'queued' | 'uploading' | 'uploaded' | 'failed';

export interface QueuedMeetingRecording {
  id: string;
  idempotencyKey: string;
  // The key of the create call (meetings.create): a repeat of the call with the same key returns the same meeting. Its own key, never the media key above (one key for two commands is
  // refused). Absent on an entry saved before it existed: that one is created without a key, as before.
  createKey?: string | null;
  title: string;
  language: MeetingLanguage;
  visibility: MeetingVisibility;
  summaryTemplate?: BuiltInSummaryTemplate;
  consentMethod: LiveConsentMethod;
  consentNoticeVersion: string;
  consentConfirmed: true;
  filename: string;
  mimeType: AcceptedMeetingAudioMimeType;
  sizeBytes: number;
  lengthSeconds: number | null;
  uri: string | null;
  status: RecordingQueueItemStatus;
  attempts: number;
  nextRetryAt: number | null;
  retryable: boolean;
  lastErrorCode: string | null;
  serverMeetingId: string | null;
  serverFileId: string | null;
  mediaUploaded?: boolean;
  projectId?: string | null;
  partyId?: string | null;
  agendaId?: string | null;
  agendaLinkFailed?: boolean;
  pendingNotes?: PendingRecordingNote[];
  notesFlushSkipped?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface RecordingQueueWriteOptions {
  expectedEpoch?: number;
  isSessionStillActive?: () => boolean;
}

export interface RecordingQueueUpdateResult<R = void> {
  saved: boolean;
  items: QueuedMeetingRecording[];
  result: R;
}

const DEFAULT_RECORDING_FILENAME = 'ghi-am-cuoc-hop.m4a';
const MAX_QUEUE_FILENAME_LENGTH = 200;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function isWhitespaceControlCode(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x85 ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function isStrippedBmpInvisibleOrControlCode(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x00ad ||
    code === 0x034f ||
    (code >= 0x0600 && code <= 0x0605) ||
    code === 0x061c ||
    code === 0x06dd ||
    code === 0x070f ||
    code === 0x0890 ||
    code === 0x0891 ||
    code === 0x08e2 ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    (code >= 0x200b && code <= 0x200f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb)
  );
}

function isStrippedSupplementaryCodePoint(cp: number): boolean {
  return (
    cp === 0x110bd ||
    cp === 0x110cd ||
    (cp >= 0x13430 && cp <= 0x1343f) ||
    (cp >= 0x1bca0 && cp <= 0x1bca3) ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    (cp >= 0xe0000 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

function isSurrogatePairAt(text: string, index: number): boolean {
  if (index < 0 || index + 1 >= text.length) return false;
  const high = text.charCodeAt(index);
  const low = text.charCodeAt(index + 1);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

function scrubUnsafeUnicodeText(value: string, replaceWhitespaceControls: boolean): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (!isStrippedSupplementaryCodePoint(cp)) {
            out += value.slice(i, i + 2);
          }
          i += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (replaceWhitespaceControls && isWhitespaceControlCode(code)) {
      out += ' ';
      continue;
    }
    if (isStrippedBmpInvisibleOrControlCode(code)) {
      continue;
    }
    out += value.charAt(i);
  }
  return out;
}

function sanitizeUnicodeText(raw: string, collapseWhitespace: boolean): string {
  if (raw.length === 0) return '';
  const cleaned = scrubUnsafeUnicodeText(raw, collapseWhitespace).normalize('NFC');
  return collapseWhitespace ? cleaned.replace(/\s+/gu, ' ').trim() : cleaned;
}

function truncateCodePoints(text: string, maxUnits: number): string {
  if (maxUnits <= 0 || text.length === 0) return '';
  let end = 0;
  while (end < text.length) {
    const step = isSurrogatePairAt(text, end) ? 2 : 1;
    if (end + step > maxUnits) break;
    end += step;
  }
  return text.slice(0, end);
}

function sanitizeItemId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return truncateCodePoints(sanitizeUnicodeText(raw, false).trim(), 80).trim();
}

function sanitizeQueueFilename(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_RECORDING_FILENAME;
  const cleaned = sanitizeUnicodeText(raw, false).trim();
  if (cleaned.length === 0) return DEFAULT_RECORDING_FILENAME;
  const segments = cleaned.split(/[\\/]/);
  if (segments.some((segment) => segment.trim() === '..')) {
    return DEFAULT_RECORDING_FILENAME;
  }
  const lastSegment = (segments[segments.length - 1] ?? '').trim();
  if (lastSegment.length === 0 || lastSegment === '.' || lastSegment === '..') {
    return DEFAULT_RECORDING_FILENAME;
  }
  const stripped = lastSegment.replace(/^[.\s]+/, '').trim();
  if (stripped.length === 0) return DEFAULT_RECORDING_FILENAME;
  const safe = truncateCodePoints(stripped, MAX_QUEUE_FILENAME_LENGTH).trim();
  if (safe.length === 0 || safe === '.' || safe === '..') return DEFAULT_RECORDING_FILENAME;
  return safe;
}

// The moment an entry last changed, or null when the entry does not say (never judged, so never deleted by age).
function lastChangeOf(item: Pick<QueuedMeetingRecording, 'updatedAt' | 'createdAt'>): number | null {
  if (!item || typeof item !== 'object') return null;
  const updatedAt = item.updatedAt;
  if (typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt > 0) {
    return updatedAt;
  }
  if (updatedAt !== 0 && updatedAt !== undefined) {
    return null;
  }
  const createdAt = item.createdAt;
  return typeof createdAt === 'number' && Number.isFinite(createdAt) && createdAt > 0 ? createdAt : null;
}

// Whole days left before a failed entry is deleted, or null when it is not failed or its time is unknown. `notBefore` is the day this version first ran: an entry that failed
// before it counts from it, so no recording is deleted the day the update arrives.
export function failedRecordingDaysLeft(item: QueuedMeetingRecording, nowMs: number, notBefore = 0): number | null {
  if (!item || typeof item !== 'object' || item.status !== 'failed') return null;
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return null;
  if (typeof notBefore !== 'number' || !Number.isFinite(notBefore) || notBefore < 0) return null;
  const changed = lastChangeOf(item);
  if (changed === null) return null;
  const at = Math.max(changed, notBefore);
  const left = FAILED_RECORDING_MAX_AGE_MS - Math.max(0, nowMs - at);
  return Math.max(0, Math.ceil(left / DAY_MS));
}

// The name of a recording file, whatever the path in front of it: the app container of an iOS phone changes between runs (and /var is /private/var, and a file URL may name
// localhost), the file name does not. Two files with one name are one file here: a sweep that confuses them keeps a file, never deletes one.
export function fileKeyOf(uri: string): string {
  if (typeof uri !== 'string') return '';
  // A query or a fragment is not part of the file's name.
  let path = (uri.trim().split(/[?#]/, 1)[0] ?? '').trim();
  try {
    path = decodeURIComponent(path);
  } catch {
    // Not valid percent-encoding: compared as it is.
  }
  const rawName = path.split(/[\\/]/).filter((part) => part.length > 0).pop() ?? '';
  return sanitizeUnicodeText(rawName, false).trim().toLowerCase().normalize('NFC');
}

// The failed entries past their time. Only `failed` ever expires: a recording that waits for a network, or is uploading, is never deleted by age, and neither is one whose time
// is unknown or ahead of the clock.
export function expiredFailedRecordings(items: readonly QueuedMeetingRecording[], nowMs: number, notBefore = 0): QueuedMeetingRecording[] {
  if (!Array.isArray(items)) return [];
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return [];
  if (typeof notBefore !== 'number' || !Number.isFinite(notBefore) || notBefore < 0) return [];
  return items.filter((item) => {
    if (!item || typeof item !== 'object' || item.status !== 'failed') return false;
    const changed = lastChangeOf(item);
    if (changed === null || changed - nowMs > FUTURE_SLACK_MS) return false;
    return nowMs - Math.max(changed, notBefore) > FAILED_RECORDING_MAX_AGE_MS;
  });
}

export interface MeetingRecordingSnapshot {
  readable: boolean;
  scopes: { scope: MeetingRecordingScope; items: QueuedMeetingRecording[] }[];
  // The audio file of every stored entry as it is written, the ones validation would drop included: a file named here is never an orphan.
  names: string[];
}

export interface MeetingRecordingSweepState {
  // The day this version first ran: failed entries count their seven days from it at the earliest.
  expiryEpoch: number;
  // The last time a sweep ran (a clock that jumped far ahead shows as a gap longer than the retention).
  lastSweepAt: number | null;
}

export interface MeetingRecordingQueueStoreOptions {
  // Told which entries left the queue without anyone removing them (cut by the size fit, by the limit, or with an evicted account), so their audio files can go too.
  // Never throws into the store.
  onDropped?: (items: readonly QueuedMeetingRecording[]) => void;
  now?: () => number;
}

export interface MeetingRecordingQueueStore {
  epoch(): number;
  rememberVerifiedOrgId(scope: MeetingRecordingScope, options?: RecordingQueueWriteOptions): Promise<void>;
  resolveVerifiedOrgId(serverUrl: string, orgSlug: string, userId: string | null): Promise<string | null>;
  load(scope: MeetingRecordingScope): Promise<QueuedMeetingRecording[]>;
  save(scope: MeetingRecordingScope, items: readonly QueuedMeetingRecording[], options?: RecordingQueueWriteOptions): Promise<boolean>;
  update<R = void>(
    scope: MeetingRecordingScope,
    updater: (current: QueuedMeetingRecording[]) => { items: QueuedMeetingRecording[]; write: boolean; result: R },
    options?: RecordingQueueWriteOptions,
  ): Promise<RecordingQueueUpdateResult<R>>;
  putMemoryBytes(scope: MeetingRecordingScope, itemId: string, bytes: Uint8Array): void;
  getMemoryBytes(scope: MeetingRecordingScope, itemId: string): Uint8Array | null;
  deleteMemoryBytes(scope: MeetingRecordingScope, itemId: string): void;
  // `requireReadable`: a manifest that is there and cannot be read rejects with RecordingQueueUnreadableError instead of reading as no accounts (the sweep must not take it for
  // an empty queue and record a run over it, #9994). Without it the call keeps reading an unreadable manifest as no accounts.
  listScopes(options?: { requireReadable?: boolean }): Promise<MeetingRecordingScope[]>;
  // Every account's entries at once, for the file sweep. `readable` is false when anything could not be read (the manifest is there but invalid, a slot's meta or chunk is missing
  // or invalid, the secure store throws): the sweep then judges no file, because an entry it cannot see may still name one.
  snapshot(): Promise<MeetingRecordingSnapshot>;
  sweepState(nowMs: number): Promise<MeetingRecordingSweepState>;
  recordSweep(nowMs: number): Promise<void>;
  // After a gap longer than the retention (a phone that was off, or a clock that jumped ahead): the retention clocks start again from now.
  restartExpiry(nowMs: number): Promise<void>;
  markScopeForRecovery(scope: MeetingRecordingScope): void;
  clearScope(scope: { serverUrl: string; orgId: string; userId: string; orgSlug?: string }): Promise<void>;
  clear(): Promise<void>;
}

// The manifest is there and cannot be read (bad JSON, the secure store locked): not an empty queue.
export class RecordingQueueUnreadableError extends Error {
  constructor() {
    super('recording queue manifest unreadable');
    this.name = 'RecordingQueueUnreadableError';
  }
}

const encoder = new TextEncoder();
const ACCEPTED_AUDIO_SET = new Set<string>(ACCEPTED_MEETING_AUDIO_MIME_TYPES);
const UUID_SHAPE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function utf8ByteLength(text: string): number {
  return encoder.encode(text).length;
}

export function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  if (typeof text !== 'string' || text.length === 0) return [''];
  const limit =
    typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0
      ? Math.max(4, Math.floor(maxBytes))
      : MAX_CHUNK_BYTES;
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + limit);
    if (end > start && end < text.length && isSurrogatePairAt(text, end - 1)) {
      end -= 1;
    }
    while (end > start && encoder.encode(text.slice(start, end)).length > limit) {
      const nextEnd = start + Math.max(1, Math.floor((end - start) * 0.75));
      end = nextEnd < end ? nextEnd : end - 1;
      if (end > start && end < text.length && isSurrogatePairAt(text, end - 1)) {
        end -= 1;
      }
    }
    if (end <= start) {
      end = isSurrogatePairAt(text, start) ? start + 2 : start + 1;
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

function scopeTupleKey(serverUrl: string, orgId: string, userId: string): string {
  return `${serverUrl}|${orgId}|${userId}`;
}

function memoryKey(scope: { serverUrl: string; orgId: string; userId: string }, itemId: string): string {
  return `${scopeTupleKey(scope.serverUrl, scope.orgId, scope.userId)}|${itemId}`;
}

function slotMetaKey(slotId: number): string {
  return `${SLOT_META_PREFIX}${slotId}`;
}

function slotStageKey(slotId: number): string {
  return `${SLOT_STAGE_PREFIX}${slotId}`;
}

function slotChunkKey(slotId: number, gen: number, index: number): string {
  return `${SLOT_CHUNK_PREFIX}${slotId}.${gen}.${index}`;
}

interface ManifestSlotEntry {
  slotId: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  updatedAt: number;
}

interface VerifiedOrgMapping {
  serverUrl: string;
  orgSlug: string;
  userId: string;
  orgId: string;
}

interface QueueManifest {
  v: number;
  nextSlotId: number;
  slots: ManifestSlotEntry[];
  // Set in memory only: the stored manifest was there and could not be read.
  unreadable?: true;
  // Set in memory only: there is no stored manifest (a new phone, or one that was lost).
  missing?: true;
}

// What was found unreadable, by what: 'manifest', or 'slot:<id>'. `since` is when the current episode began, `at` the last time it was found.
interface UnreadableEpisode {
  since: number;
  at: number;
}

interface StoredSweepState {
  expiryEpoch: number | null;
  lastSweepAt: number | null;
  unreadableAt: number | null;
  unreadable: Record<string, UnreadableEpisode>;
}

interface VerifiedOrgsStore {
  v: number;
  items: VerifiedOrgMapping[];
}

interface SlotMeta {
  v: number;
  slotId: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  chunks: number;
  updatedAt: number;
}

interface SlotStage {
  v: number;
  slotId: number;
  gen: number;
  chunks: number;
}

interface CleanupEntry {
  slotId: number;
  gen: number;
  chunks: number;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function createUnreadableMap(): Record<string, UnreadableEpisode> {
  return Object.create(null) as Record<string, UnreadableEpisode>;
}

function isValidEpisodeKey(key: string): boolean {
  if (key === 'manifest') return true;
  if (!key.startsWith('slot:')) return false;
  const id = Number(key.slice(5));
  return isPositiveInt(id) && key === `slot:${id}`;
}

function cloneUnreadableMap(source: Record<string, UnreadableEpisode>): Record<string, UnreadableEpisode> {
  const copy = createUnreadableMap();
  for (const key of Object.keys(source)) {
    if (!Object.hasOwn(source, key) || !isValidEpisodeKey(key)) continue;
    const episode = source[key];
    if (episode) copy[key] = { since: episode.since, at: episode.at };
  }
  return copy;
}

function isManifest(raw: unknown): raw is QueueManifest {
  if (!isPlainRecord(raw)) return false;
  const v = ownProp(raw, 'v');
  const nextSlotId = ownProp(raw, 'nextSlotId');
  const slots = ownProp(raw, 'slots');
  if (v !== QUEUE_VERSION || !isPositiveInt(nextSlotId) || !Array.isArray(slots)) {
    return false;
  }
  return slots.every((entry) => {
    if (!isPlainRecord(entry)) return false;
    const slotId = ownProp(entry, 'slotId');
    const serverUrl = ownProp(entry, 'serverUrl');
    const orgId = ownProp(entry, 'orgId');
    const orgSlug = ownProp(entry, 'orgSlug');
    const userId = ownProp(entry, 'userId');
    const updatedAt = ownProp(entry, 'updatedAt');
    return (
      isPositiveInt(slotId) &&
      typeof serverUrl === 'string' &&
      serverUrl.length > 0 &&
      typeof orgId === 'string' &&
      orgId.length > 0 &&
      typeof orgSlug === 'string' &&
      typeof userId === 'string' &&
      userId.length > 0 &&
      isNonNegativeFinite(updatedAt)
    );
  });
}

function isVerifiedOrgsStore(raw: unknown): raw is VerifiedOrgsStore {
  if (!isPlainRecord(raw)) return false;
  const v = ownProp(raw, 'v');
  const items = ownProp(raw, 'items');
  if (v !== QUEUE_VERSION || !Array.isArray(items)) return false;
  return items.every((entry) => {
    if (!isPlainRecord(entry)) return false;
    const serverUrl = ownProp(entry, 'serverUrl');
    const orgSlug = ownProp(entry, 'orgSlug');
    const userId = ownProp(entry, 'userId');
    const orgId = ownProp(entry, 'orgId');
    return (
      typeof serverUrl === 'string' &&
      serverUrl.length > 0 &&
      typeof orgSlug === 'string' &&
      orgSlug.length > 0 &&
      typeof userId === 'string' &&
      userId.length > 0 &&
      typeof orgId === 'string' &&
      orgId.length > 0
    );
  });
}

function isSlotMeta(raw: unknown): raw is SlotMeta {
  if (!isPlainRecord(raw)) return false;
  const v = ownProp(raw, 'v');
  const slotId = ownProp(raw, 'slotId');
  const gen = ownProp(raw, 'gen');
  const serverUrl = ownProp(raw, 'serverUrl');
  const orgId = ownProp(raw, 'orgId');
  const orgSlug = ownProp(raw, 'orgSlug');
  const userId = ownProp(raw, 'userId');
  const chunks = ownProp(raw, 'chunks');
  const updatedAt = ownProp(raw, 'updatedAt');
  return (
    v === QUEUE_VERSION &&
    isPositiveInt(slotId) &&
    isPositiveInt(gen) &&
    typeof serverUrl === 'string' &&
    typeof orgId === 'string' &&
    typeof orgSlug === 'string' &&
    typeof userId === 'string' &&
    isPositiveInt(chunks) &&
    chunks <= MAX_CHUNKS_PER_SLOT &&
    isNonNegativeFinite(updatedAt)
  );
}

function isSlotStage(raw: unknown): raw is SlotStage {
  if (!isPlainRecord(raw)) return false;
  const v = ownProp(raw, 'v');
  const slotId = ownProp(raw, 'slotId');
  const gen = ownProp(raw, 'gen');
  const chunks = ownProp(raw, 'chunks');
  return (
    v === QUEUE_VERSION &&
    isPositiveInt(slotId) &&
    isPositiveInt(gen) &&
    isPositiveInt(chunks) &&
    chunks <= MAX_CHUNKS_PER_SLOT
  );
}

function isCleanupList(raw: unknown): raw is CleanupEntry[] {
  if (!Array.isArray(raw)) return false;
  return raw.every((entry) => {
    if (!isPlainRecord(entry)) return false;
    const slotId = ownProp(entry, 'slotId');
    const gen = ownProp(entry, 'gen');
    const chunks = ownProp(entry, 'chunks');
    return isPositiveInt(slotId) && isPositiveInt(gen) && isPositiveInt(chunks) && chunks <= MAX_CHUNKS_PER_SLOT;
  });
}

function sanitizeStoredItem(raw: unknown): QueuedMeetingRecording | null {
  if (!isPlainRecord(raw)) return null;
  const id = sanitizeItemId(ownProp(raw, 'id'));
  if (!id) return null;
  const idempotencyKey = sanitizeItemId(ownProp(raw, 'idempotencyKey'));
  if (!idempotencyKey) return null;
  const rawTitle = ownProp(raw, 'title');
  if (typeof rawTitle !== 'string') return null;
  const title = truncateCodePoints(sanitizeUnicodeText(rawTitle, true), MEETING_TITLE_MAX).trim();
  if (!title) return null;
  if (ownProp(raw, 'consentConfirmed') !== true) return null;
  const consentMethod = ownProp(raw, 'consentMethod');
  if (!isLiveConsentMethod(consentMethod)) return null;
  const rawMimeType = ownProp(raw, 'mimeType');
  if (typeof rawMimeType !== 'string' || !ACCEPTED_AUDIO_SET.has(rawMimeType)) return null;
  const rawSizeBytes = ownProp(raw, 'sizeBytes');
  if (typeof rawSizeBytes !== 'number' || !Number.isFinite(rawSizeBytes) || rawSizeBytes > MAX_MEETING_AUDIO_BYTES) {
    return null;
  }
  const sizeBytes = Math.trunc(rawSizeBytes);
  if (sizeBytes <= 0) return null;

  const rawUri = ownProp(raw, 'uri');
  const uri = typeof rawUri === 'string' && isSafeLocalReceiptUri(rawUri) ? rawUri.trim() : null;
  const rawStatus = ownProp(raw, 'status');
  const status =
    rawStatus === 'queued' || rawStatus === 'uploading' || rawStatus === 'uploaded' || rawStatus === 'failed'
      ? rawStatus
      : 'queued';

  const rawLengthSeconds = ownProp(raw, 'lengthSeconds');
  const lengthSeconds =
    typeof rawLengthSeconds === 'number' && Number.isInteger(rawLengthSeconds) && rawLengthSeconds > 0
      ? rawLengthSeconds
      : null;

  const rawServerMeetingId = ownProp(raw, 'serverMeetingId');
  const serverMeetingId =
    typeof rawServerMeetingId === 'string' && UUID_SHAPE_RE.test(rawServerMeetingId)
      ? rawServerMeetingId.toLowerCase()
      : null;
  const rawServerFileId = ownProp(raw, 'serverFileId');
  const serverFileId =
    typeof rawServerFileId === 'string' && UUID_SHAPE_RE.test(rawServerFileId)
      ? rawServerFileId.toLowerCase()
      : null;
  const mediaUploaded = serverMeetingId !== null && ownProp(raw, 'mediaUploaded') === true;
  const rawProjectId = ownProp(raw, 'projectId');
  const projectId =
    typeof rawProjectId === 'string' && UUID_SHAPE_RE.test(rawProjectId)
      ? rawProjectId.toLowerCase()
      : null;
  const rawPartyId = ownProp(raw, 'partyId');
  const partyId =
    typeof rawPartyId === 'string' && UUID_SHAPE_RE.test(rawPartyId)
      ? rawPartyId.toLowerCase()
      : null;
  const rawAgendaId = ownProp(raw, 'agendaId');
  const agendaId =
    typeof rawAgendaId === 'string' && UUID_SHAPE_RE.test(rawAgendaId)
      ? rawAgendaId.toLowerCase()
      : null;
  const agendaLinkFailed = ownProp(raw, 'agendaLinkFailed') === true;
  const pendingNotes = sanitizePendingRecordingNotes(ownProp(raw, 'pendingNotes'));
  const notesFlushSkipped = pendingNotes.length > 0 && ownProp(raw, 'notesFlushSkipped') === true;
  const rawCreateKey = ownProp(raw, 'createKey');
  const rawLanguage = ownProp(raw, 'language');
  const rawVisibility = ownProp(raw, 'visibility');
  const rawSummaryTemplate = ownProp(raw, 'summaryTemplate');
  const rawConsentNoticeVersion = ownProp(raw, 'consentNoticeVersion');
  const consentNoticeVersion =
    typeof rawConsentNoticeVersion === 'string'
      ? truncateCodePoints(sanitizeUnicodeText(rawConsentNoticeVersion, false).trim(), 20).trim() || CONSENT_NOTICE_VERSION
      : CONSENT_NOTICE_VERSION;
  const rawAttempts = ownProp(raw, 'attempts');
  const rawNextRetryAt = ownProp(raw, 'nextRetryAt');
  const rawRetryable = ownProp(raw, 'retryable');
  const rawLastErrorCode = ownProp(raw, 'lastErrorCode');
  const lastErrorCode =
    typeof rawLastErrorCode === 'string'
      ? truncateCodePoints(sanitizeUnicodeText(rawLastErrorCode, false).trim(), 64).trim() || null
      : null;
  const rawCreatedAt = ownProp(raw, 'createdAt');
  const rawUpdatedAt = ownProp(raw, 'updatedAt');

  return {
    id,
    idempotencyKey,
    createKey: typeof rawCreateKey === 'string' && UUID_SHAPE_RE.test(rawCreateKey) ? rawCreateKey.toLowerCase() : null,
    title,
    language: rawLanguage === 'en' ? 'en' : 'vi',
    visibility: rawVisibility === 'org' ? 'org' : 'attendees',
    summaryTemplate: normalizeSummaryTemplate(rawSummaryTemplate),
    consentMethod,
    consentNoticeVersion,
    consentConfirmed: true,
    filename: sanitizeQueueFilename(ownProp(raw, 'filename')),
    mimeType: rawMimeType as AcceptedMeetingAudioMimeType,
    sizeBytes,
    lengthSeconds,
    uri,
    status,
    attempts: typeof rawAttempts === 'number' && Number.isInteger(rawAttempts) && rawAttempts >= 0 ? rawAttempts : 0,
    nextRetryAt: isNonNegativeFinite(rawNextRetryAt) ? rawNextRetryAt : null,
    retryable: typeof rawRetryable === 'boolean' ? rawRetryable : true,
    lastErrorCode,
    serverMeetingId,
    serverFileId,
    ...(mediaUploaded ? { mediaUploaded: true } : {}),
    ...(projectId ? { projectId } : {}),
    ...(partyId ? { partyId } : {}),
    ...(agendaId ? { agendaId } : {}),
    ...(agendaLinkFailed ? { agendaLinkFailed: true } : {}),
    ...(pendingNotes.length > 0 ? { pendingNotes } : {}),
    ...(notesFlushSkipped ? { notesFlushSkipped: true } : {}),
    createdAt: isNonNegativeFinite(rawCreatedAt) ? rawCreatedAt : 0,
    updatedAt: isNonNegativeFinite(rawUpdatedAt) ? rawUpdatedAt : 0,
  };
}

function sanitizeItems(items: readonly QueuedMeetingRecording[]): QueuedMeetingRecording[] {
  if (!Array.isArray(items)) return [];
  const deduped: QueuedMeetingRecording[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const clean = sanitizeStoredItem(raw);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    deduped.push(clean);
  }
  return trimToLimit(deduped);
}

// Over the limit (only a store written by something else gets here: enqueue keeps the count at the limit): an entry already uploaded goes first, oldest first,
// and an entry still waiting for its upload goes only when nothing else is left.
function trimToLimit(items: QueuedMeetingRecording[]): QueuedMeetingRecording[] {
  const kept = [...items];
  while (kept.length > MAX_RECORDING_QUEUE_ITEMS) {
    const uploaded = kept.findIndex((item) => item.status === 'uploaded');
    kept.splice(uploaded >= 0 ? uploaded : 0, 1);
  }
  return kept;
}

// The entries that still hold a recording nobody has uploaded yet. Only these count against the limit: an uploaded entry is history, and it makes room by itself.
export function waitingRecordingCount(items: readonly Pick<QueuedMeetingRecording, 'status'>[]): number {
  return items.filter((item) => item.status !== 'uploaded').length;
}

// True when one more recording fits: the member is told before recording, not after.
export function queueHasRoomForRecording(items: readonly Pick<QueuedMeetingRecording, 'status'>[]): boolean {
  return waitingRecordingCount(items) < MAX_RECORDING_QUEUE_ITEMS;
}

function fitSlotChunks(items: readonly QueuedMeetingRecording[]): {
  chunks: string[];
  fitted: QueuedMeetingRecording[];
} {
  let candidate = sanitizeItems(items);
  while (true) {
    const json = JSON.stringify({ v: QUEUE_VERSION, items: candidate });
    const chunks = splitUtf8Chunks(json, MAX_CHUNK_BYTES);
    if (chunks.length <= MAX_CHUNKS_PER_SLOT) {
      return { chunks, fitted: candidate };
    }
    if (candidate.length === 0) {
      return {
        chunks: splitUtf8Chunks(JSON.stringify({ v: QUEUE_VERSION, items: [] }), MAX_CHUNK_BYTES),
        fitted: [],
      };
    }
    const uploadedIdx = candidate.findIndex((i) => i.status === 'uploaded');
    if (uploadedIdx >= 0) {
      candidate = [...candidate.slice(0, uploadedIdx), ...candidate.slice(uploadedIdx + 1)];
    } else {
      candidate = candidate.slice(1);
    }
  }
}

function parseClearScope(
  scope: { serverUrl: string; orgId: string; userId: string; orgSlug?: string },
): { serverUrl: string; orgId: string; userId: string; orgSlug: string | undefined } | null {
  if (!isPlainRecord(scope)) return null;
  const serverUrl = ownProp(scope, 'serverUrl');
  const orgId = ownProp(scope, 'orgId');
  const userId = ownProp(scope, 'userId');
  const orgSlug = ownProp(scope, 'orgSlug');
  if (
    typeof serverUrl !== 'string' ||
    serverUrl.length === 0 ||
    typeof orgId !== 'string' ||
    orgId.length === 0 ||
    typeof userId !== 'string' ||
    userId.length === 0
  ) {
    return null;
  }
  const validOrgSlug = typeof orgSlug === 'string' && orgSlug.length > 0 ? orgSlug : undefined;
  return { serverUrl, orgId, userId, orgSlug: validOrgSlug };
}

function isValidScope(scope: MeetingRecordingScope): boolean {
  const parsed = parseClearScope(scope);
  return parsed !== null && parsed.orgSlug !== undefined;
}

export function createMeetingRecordingQueueStore(store: KeyValue, options: MeetingRecordingQueueStoreOptions = {}): MeetingRecordingQueueStore {
  let clearEpoch = 0;
  let lock = Promise.resolve();
  const memoryBytes = new Map<string, Uint8Array>();
  const recoveredScopesOnStart = new Set<string>();

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lock.then(fn, fn);
    lock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  function isWriteStale(options?: RecordingQueueWriteOptions): boolean {
    if (options?.expectedEpoch !== undefined && options.expectedEpoch !== clearEpoch) return true;
    if (options?.isSessionStillActive && !options.isSessionStillActive()) return true;
    return false;
  }

  const nowMs = (): number => options.now?.() ?? Date.now();

  async function readSweepState(): Promise<StoredSweepState> {
    const empty: StoredSweepState = {
      expiryEpoch: null,
      lastSweepAt: null,
      unreadableAt: null,
      unreadable: createUnreadableMap(),
    };
    const raw = await store.get(SWEEP_STATE_KEY);
    if (!raw) return empty;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isPlainRecord(parsed)) return empty;
      const nonNegNum = (value: unknown): number | null => (isNonNegativeFinite(value) ? value : null);
      const episodes = createUnreadableMap();
      const stored = ownProp(parsed, 'unreadable');
      if (isPlainRecord(stored)) {
        let count = 0;
        for (const key of Object.keys(stored)) {
          if (count >= SLOT_ID_SCAN_LIMIT + 1) break;
          if (!Object.hasOwn(stored, key) || !isValidEpisodeKey(key)) continue;
          const value = stored[key];
          if (!isPlainRecord(value)) continue;
          const since = nonNegNum(ownProp(value, 'since'));
          const at = nonNegNum(ownProp(value, 'at'));
          if (since !== null && at !== null) {
            episodes[key] = { since, at };
            count += 1;
          }
        }
      }
      return {
        expiryEpoch: nonNegNum(ownProp(parsed, 'expiryEpoch')),
        lastSweepAt: nonNegNum(ownProp(parsed, 'lastSweepAt')),
        unreadableAt: nonNegNum(ownProp(parsed, 'unreadableAt')),
        unreadable: episodes,
      };
    } catch {
      return empty;
    }
  }

  async function writeSweepState(state: StoredSweepState): Promise<void> {
    const unreadable: Record<string, UnreadableEpisode> = {};
    for (const key of Object.keys(state.unreadable)) {
      if (!Object.hasOwn(state.unreadable, key) || !isValidEpisodeKey(key)) continue;
      const episode = state.unreadable[key];
      if (episode) unreadable[key] = { since: episode.since, at: episode.at };
    }
    await store.set(
      SWEEP_STATE_KEY,
      JSON.stringify({
        expiryEpoch: state.expiryEpoch,
        lastSweepAt: state.lastSweepAt,
        unreadableAt: state.unreadableAt,
        unreadable,
      }),
    );
  }

  // The things that have an unreadable episode on the store (null until read once): a healthy read of one of them ends its episode, at the cost of one lookup in memory.
  let episodeKeys: Set<string> | null = null;

  // A thing that was unreadable and reads fine now starts no new episode with the next failure: two failed reads with healthy ones between them are not one long outage.
  async function clearEpisode(what: string): Promise<void> {
    if (!isValidEpisodeKey(what)) return;
    try {
      if (episodeKeys === null) episodeKeys = new Set(Object.keys((await readSweepState()).unreadable));
      if (!episodeKeys.has(what)) return;
      const state = await readSweepState();
      const next = cloneUnreadableMap(state.unreadable);
      delete next[what];
      await writeSweepState({ ...state, unreadable: next });
      episodeKeys.delete(what);
    } catch {
      // Best effort: the episode stays, which only keeps things protected for longer.
    }
  }

  // Something stored could not be read: the file sweep judges no file for a while, and the next save does not overwrite it at once. The day of protection is that of the thing found
  // ('manifest', or one slot): a new failure elsewhere starts its own day. Best effort (a locked store fails here too).
  async function markUnreadable(what: string): Promise<void> {
    if (!isValidEpisodeKey(what)) return;
    try {
      const state = await readSweepState();
      const now = nowMs();
      if (!isNonNegativeFinite(now)) return;
      const known = Object.hasOwn(state.unreadable, what) ? state.unreadable[what] : undefined;
      const sameEpisode = known !== undefined && now - known.at < UNREADABLE_EPISODE_GAP_MS;
      const next = cloneUnreadableMap(state.unreadable);
      next[what] = { since: sameEpisode ? known.since : now, at: now };
      await writeSweepState({ ...state, unreadableAt: now, unreadable: next });
      episodeKeys?.add(what);
    } catch {
      // Nothing more to do.
    }
  }

  // True once what could not be read has stayed unreadable long enough to be taken for lost, not for a flaky read.
  async function mayOverwriteUnreadable(what: string): Promise<boolean> {
    if (!isValidEpisodeKey(what)) return false;
    try {
      const state = await readSweepState();
      const known = Object.hasOwn(state.unreadable, what) ? state.unreadable[what] : undefined;
      const now = nowMs();
      return known !== undefined && isNonNegativeFinite(now) && now - known.since >= UNREADABLE_OVERWRITE_AFTER_MS;
    } catch {
      return false;
    }
  }

  // A new slot takes the first id from the counter on that has no meta on the store and is not listed. Ids stay within the range every scan looks through, so no slot can sit
  // out of reach of a rebuild, a wipe or the file sweep. A meta that is there but invalid still holds its id.
  async function allocateSlotId(manifest: QueueManifest): Promise<number | null> {
    const listed = new Set(manifest.slots.map((slot) => slot.slotId));
    const start = ((manifest.nextSlotId - 1) % SLOT_ID_SCAN_LIMIT) + 1;
    for (let i = 0; i < SLOT_ID_SCAN_LIMIT; i += 1) {
      const slotId = ((start - 1 + i) % SLOT_ID_SCAN_LIMIT) + 1;
      if (listed.has(slotId)) continue;
      if ((await store.get(slotMetaKey(slotId))) === null) return slotId;
    }
    return null;
  }

  // The manifest lists every slot that is on the store. One that cannot be read is rebuilt from the slot metas (each names its own account), not started again empty: the slots stay
  // readable and nothing forgets them. Two slots of one account: the newer one is listed (the other is adopted or removed by `adoptStrays`). A manifest that is not there is rebuilt
  // the same way when a slot is; with no slot (`writeEmpty` false) nothing is written.
  async function repairManifest(writeEmpty: boolean): Promise<void> {
    const found = new Map<string, { slot: ManifestSlotEntry; gen: number }>();
    let highest = 0;
    for (let slotId = 1; slotId <= SLOT_ID_SCAN_LIMIT; slotId += 1) {
      const meta = await readSlotMeta(slotId);
      if (!meta) continue;
      highest = slotId;
      if (!meta.serverUrl || !meta.orgId || !meta.userId) continue;
      const key = scopeTupleKey(meta.serverUrl, meta.orgId, meta.userId);
      const known = found.get(key);
      if (!known || meta.updatedAt > known.slot.updatedAt || (meta.updatedAt === known.slot.updatedAt && meta.gen > known.gen)) {
        found.set(key, {
          slot: { slotId, serverUrl: meta.serverUrl, orgId: meta.orgId, orgSlug: meta.orgSlug, userId: meta.userId, updatedAt: meta.updatedAt },
          gen: meta.gen,
        });
      }
    }
    if (found.size === 0 && !writeEmpty) return;
    const slots = [...found.values()].map((entry) => entry.slot).sort((a, b) => a.updatedAt - b.updatedAt);
    // The same bound as every other write of the manifest (number of accounts, size of the value).
    await writeManifest({ v: QUEUE_VERSION, nextSlotId: (highest % SLOT_ID_SCAN_LIMIT) + 1, slots });
  }

  // Whether the slot metas were looked through once for a manifest that is not there: a phone with no queue at all is looked through once per start, not on every read.
  let missingManifestScanned = false;

  // The first look for stray slots in a run looks through every id; later ones only up to the counter and the highest listed id (a stray appears when a save or a delete is cut short).
  let strayScanComplete = false;

  // A slot with a meta on the store that the manifest does not list: its entries may name files, and nothing knows them.
  async function slotOutsideManifest(listed: ReadonlySet<number>, nextSlotId: number): Promise<boolean> {
    const bound = strayScanComplete ? Math.min(SLOT_ID_SCAN_LIMIT, Math.max(nextSlotId, ...listed)) : SLOT_ID_SCAN_LIMIT;
    for (let slotId = 1; slotId <= bound; slotId += 1) {
      if (!listed.has(slotId) && (await readSlotMeta(slotId)) !== null) return true;
    }
    if (bound === SLOT_ID_SCAN_LIMIT) strayScanComplete = true;
    return false;
  }

  // A stray slot is taken back: listed when no slot of its account is, removed when its account has another slot and it holds nothing unsent. One that holds a recording still
  // waiting while its account has another slot stays as it is (the file sweep stands down while it does).
  async function adoptStrays(manifest: QueueManifest): Promise<QueueManifest> {
    const listed = new Set(manifest.slots.map((slot) => slot.slotId));
    let changed = false;
    for (let slotId = 1; slotId <= SLOT_ID_SCAN_LIMIT; slotId += 1) {
      if (listed.has(slotId)) continue;
      const meta = await readSlotMeta(slotId);
      if (!meta || !meta.serverUrl || !meta.orgId || !meta.userId) continue;
      const owner = manifest.slots.find((slot) => slot.serverUrl === meta.serverUrl && slot.orgId === meta.orgId && slot.userId === meta.userId);
      if (!owner) {
        manifest.slots.push({ slotId, serverUrl: meta.serverUrl, orgId: meta.orgId, orgSlug: meta.orgSlug, userId: meta.userId, updatedAt: meta.updatedAt });
        listed.add(slotId);
        changed = true;
      } else if (await slotIsDroppable(slotId)) {
        reportDropped(await readSlotItems(slotId));
        await deleteSlotStorage(slotId);
      }
    }
    if (changed) await writeManifest(manifest);
    return manifest;
  }

  async function readManifest(): Promise<QueueManifest> {
    const raw = await store.get(MANIFEST_KEY);
    if (!raw) return { v: QUEUE_VERSION, nextSlotId: 1, slots: [], missing: true };
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isManifest(parsed)) {
        await clearEpisode('manifest');
        return parsed;
      }
    } catch {
      // Invalid JSON: handled below like any other manifest that cannot be read.
    }
    await markUnreadable('manifest');
    return { v: QUEUE_VERSION, nextSlotId: 1, slots: [], unreadable: true };
  }

  // A slot that holds nothing unsent (empty, or only uploaded entries) may be dropped to make room. One that cannot be read, or holds a recording still waiting, never is.
  async function slotIsDroppable(slotId: number): Promise<boolean> {
    const slot = await readSlotParsed(slotId);
    // An entry written by another version that validation here would drop is still an entry: a slot that holds one is not dropped.
    return slot !== null && slot.rawCount === slot.items.length && slot.items.every((item) => item.status === 'uploaded');
  }

  async function oldestDroppable(slots: readonly ManifestSlotEntry[], protectSlotId: number | undefined): Promise<ManifestSlotEntry | null> {
    const candidates = slots.filter((slot) => slot.slotId !== protectSlotId).sort((a, b) => a.updatedAt - b.updatedAt);
    for (const candidate of candidates) {
      if (await slotIsDroppable(candidate.slotId)) return candidate;
    }
    return null;
  }

  async function writeManifest(manifest: QueueManifest, protectSlotId?: number): Promise<void> {
    let slots = [...manifest.slots];
    const sizeOf = (list: readonly ManifestSlotEntry[]): number => utf8ByteLength(JSON.stringify({ v: QUEUE_VERSION, nextSlotId: manifest.nextSlotId, slots: list }));
    const dropped: ManifestSlotEntry[] = [];
    // Over the number of accounts, or over the size of the value: only a slot with nothing unsent goes. When none can, the manifest keeps them all (a save that then does not
    // fit the store fails, and the recording is held): a recording is never dropped to make room.
    while ((slots.length > MAX_RECORDING_SCOPES || sizeOf(slots) > MANIFEST_MAX_BYTES) && slots.length > 1) {
      const victim = await oldestDroppable(slots, protectSlotId);
      if (!victim) break;
      slots = slots.filter((slot) => slot.slotId !== victim.slotId);
      dropped.push(victim);
    }
    const bounded: QueueManifest = {
      v: QUEUE_VERSION,
      nextSlotId: manifest.nextSlotId,
      slots,
    };
    await store.set(MANIFEST_KEY, JSON.stringify(bounded));
    for (const s of dropped) {
      deleteScopeMemory(s.serverUrl, s.orgId, s.userId);
      recoveredScopesOnStart.delete(scopeTupleKey(s.serverUrl, s.orgId, s.userId));
      reportDropped(await readSlotItems(s.slotId));
      await deleteSlotStorage(s.slotId);
    }
  }

  async function readVerifiedOrgs(): Promise<VerifiedOrgsStore> {
    const raw = await store.get(VERIFIED_ORGS_KEY);
    if (!raw) return { v: QUEUE_VERSION, items: [] };
    try {
      const parsed: unknown = JSON.parse(raw);
      return isVerifiedOrgsStore(parsed) ? parsed : { v: QUEUE_VERSION, items: [] };
    } catch {
      return { v: QUEUE_VERSION, items: [] };
    }
  }

  async function readSlotMeta(slotId: number): Promise<SlotMeta | null> {
    const raw = await store.get(slotMetaKey(slotId));
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isSlotMeta(parsed) && parsed.slotId === slotId ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readSlotStage(slotId: number): Promise<SlotStage | null> {
    const raw = await store.get(slotStageKey(slotId));
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isSlotStage(parsed) && parsed.slotId === slotId ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readCleanup(): Promise<CleanupEntry[]> {
    const raw = await store.get(CLEANUP_KEY);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return isCleanupList(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async function removeChunks(slotId: number, gen: number, count: number): Promise<void> {
    if (count <= 0) return;
    await Promise.all(
      Array.from({ length: count }, (_, i) => store.remove(slotChunkKey(slotId, gen, i))),
    );
  }

  async function flushCleanup(entries: CleanupEntry[], skip?: { slotId: number; gen: number }): Promise<void> {
    if (entries.length === 0) return;
    const remaining: CleanupEntry[] = [];
    for (const e of entries) {
      if (skip && e.slotId === skip.slotId && e.gen === skip.gen) {
        remaining.push(e);
        continue;
      }
      await removeChunks(e.slotId, e.gen, e.chunks);
    }
    if (remaining.length === 0) {
      await store.remove(CLEANUP_KEY);
    } else {
      await store.set(CLEANUP_KEY, JSON.stringify(remaining));
    }
  }

  async function deleteSlotStorage(slotId: number): Promise<void> {
    const meta = await readSlotMeta(slotId);
    const stage = await readSlotStage(slotId);
    const pending = await readCleanup();
    const toClean = [...pending];
    if (meta && !toClean.some((e) => e.slotId === slotId && e.gen === meta.gen)) {
      toClean.push({ slotId, gen: meta.gen, chunks: meta.chunks });
    }
    if (stage && !toClean.some((e) => e.slotId === slotId && e.gen === stage.gen)) {
      toClean.push({ slotId, gen: stage.gen, chunks: stage.chunks });
    }
    if (toClean.length > 0) {
      await store.set(CLEANUP_KEY, JSON.stringify(toClean));
    }
    await store.remove(slotMetaKey(slotId));
    await store.remove(slotStageKey(slotId));
    await flushCleanup(toClean);
  }

  // Only entries already uploaded are reported (their file should be gone already): the file of a recording still waiting is left for the file sweep, which gives it its grace period.
  function reportDropped(dropped: readonly QueuedMeetingRecording[]): void {
    const items = dropped.filter((item) => item.status === 'uploaded');
    if (items.length === 0 || !options.onDropped) return;
    try {
      options.onDropped(items);
    } catch {
      // The callback is the app's; a failure there never breaks the queue.
    }
  }

  // The entries of a slot as stored (and the audio file of each as written, validation or not), or null when they cannot be read: a missing or foreign meta, a missing chunk,
  // bad JSON, a store that throws. Unreadable is not empty.
  async function readSlotParsed(slotId: number): Promise<{ items: QueuedMeetingRecording[]; names: string[]; rawCount: number } | null> {
    try {
      const meta = await readSlotMeta(slotId);
      if (!meta) return null;
      const parts: string[] = [];
      for (let i = 0; i < meta.chunks; i += 1) {
        const part = await store.get(slotChunkKey(meta.slotId, meta.gen, i));
        if (part === null) return null;
        parts.push(part);
      }
      const parsed: unknown = JSON.parse(parts.join(''));
      const rawItems = isPlainRecord(parsed) ? ownProp(parsed, 'items') : null;
      if (!Array.isArray(rawItems)) return null;
      const names = rawItems.flatMap((raw) => {
        const uri = isPlainRecord(raw) ? ownProp(raw, 'uri') : null;
        return typeof uri === 'string' && uri.trim() ? [uri.trim()] : [];
      });
      return { items: sanitizeItems(rawItems as QueuedMeetingRecording[]), names, rawCount: rawItems.length };
    } catch {
      return null;
    }
  }

  async function readSlotItemsOrNull(slotId: number): Promise<QueuedMeetingRecording[] | null> {
    return (await readSlotParsed(slotId))?.items ?? null;
  }

  // The entries of a slot about to be dropped: none when they cannot be read (best effort).
  async function readSlotItems(slotId: number): Promise<QueuedMeetingRecording[]> {
    return (await readSlotItemsOrNull(slotId)) ?? [];
  }

  function deleteScopeMemory(serverUrl: string, orgId: string, userId: string): void {
    const prefix = `${scopeTupleKey(serverUrl, orgId, userId)}|`;
    for (const key of memoryBytes.keys()) {
      if (key.startsWith(prefix)) memoryBytes.delete(key);
    }
  }

  async function saveSlotUnlocked(
    scope: MeetingRecordingScope,
    items: readonly QueuedMeetingRecording[],
    options?: RecordingQueueWriteOptions,
  ): Promise<{ saved: boolean; fitted: QueuedMeetingRecording[] }> {
    if (!isValidScope(scope) || isWriteStale(options)) {
      return { saved: false, fitted: [] };
    }

    let manifest = await readManifest();
    // A manifest that is there and cannot be read is not replaced by the first save: it is kept for a day (a flaky read is not a lost queue). After that it is rebuilt from the
    // slot metas, so every slot still on the store stays listed; the file sweep stays off for 30 days from the day it was found.
    if (manifest.unreadable) {
      if (!(await mayOverwriteUnreadable('manifest'))) return { saved: false, fitted: [] };
      await repairManifest(true);
      manifest = await readManifest();
    }
    // A manifest with no slot may be a lost one with slots on the store: they are listed again before anything is saved, so the account's own old slot is found and no other account
    // is forgotten. Nothing is written when no slot is there (a new phone).
    if (manifest.slots.length === 0) {
      await repairManifest(false);
      manifest = await readManifest();
    }
    let entry = manifest.slots.find(
      (s) => s.serverUrl === scope.serverUrl && s.orgId === scope.orgId && s.userId === scope.userId,
    );

    const evictedSlots: number[] = [];
    if (!entry) {
      const slotId = await allocateSlotId(manifest);
      if (slotId === null) return { saved: false, fitted: [] };
      manifest.nextSlotId = (slotId % SLOT_ID_SCAN_LIMIT) + 1;
      // A slot id that is used again does not inherit the unreadable episode of its earlier owner.
      await clearEpisode(`slot:${slotId}`);
      entry = {
        slotId,
        serverUrl: scope.serverUrl,
        orgId: scope.orgId,
        orgSlug: scope.orgSlug,
        userId: scope.userId,
        updatedAt: Date.now(),
      };
      manifest.slots.push(entry);
      const newSlotId = entry.slotId;
      // A ninth account makes room only by an account with nothing unsent; when there is none, the phone holds one account more than the limit.
      while (manifest.slots.length > MAX_RECORDING_SCOPES) {
        const victim = await oldestDroppable(manifest.slots, newSlotId);
        if (!victim) break;
        manifest.slots = manifest.slots.filter((s) => s.slotId !== victim.slotId);
        evictedSlots.push(victim.slotId);
        deleteScopeMemory(victim.serverUrl, victim.orgId, victim.userId);
        recoveredScopesOnStart.delete(scopeTupleKey(victim.serverUrl, victim.orgId, victim.userId));
      }
    } else {
      entry.orgSlug = scope.orgSlug;
      entry.updatedAt = Date.now();
    }

    const slotId = entry.slotId;
    const previous = await readSlotMeta(slotId);
    const staged = await readSlotStage(slotId);
    const pendingCleanup = await readCleanup();
    const maxCleanupGen = pendingCleanup
      .filter((e) => e.slotId === slotId)
      .reduce((acc, e) => Math.max(acc, e.gen), 0);
    const nextGen = (Math.max(previous?.gen ?? 0, staged?.gen ?? 0, maxCleanupGen) % 1_000_000) + 1;

    const { chunks, fitted } = fitSlotChunks(items);
    // The fit keeps the sanitized form of an id (trimmed, code-point bounded): compare in that form.
    const fittedIds = new Set(fitted.map((item) => sanitizeItemId(item.id)));
    const cutByFit = Array.isArray(items)
      ? items.filter((item) => isPlainRecord(item) && !fittedIds.has(sanitizeItemId(ownProp(item, 'id'))))
      : [];

    if (staged && staged.gen !== previous?.gen) {
      await removeChunks(slotId, staged.gen, staged.chunks);
    }

    if (isWriteStale(options)) {
      await store.remove(slotStageKey(slotId));
      return { saved: false, fitted: [] };
    }

    const stage: SlotStage = { v: QUEUE_VERSION, slotId, gen: nextGen, chunks: chunks.length };
    await store.set(slotStageKey(slotId), JSON.stringify(stage));

    await Promise.all(
      chunks.map((chunk, i) => store.set(slotChunkKey(slotId, nextGen, i), chunk)),
    );

    if (isWriteStale(options)) {
      await removeChunks(slotId, nextGen, chunks.length);
      await store.remove(slotStageKey(slotId));
      return { saved: false, fitted: [] };
    }

    const toClean = [...pendingCleanup];
    if (previous && previous.gen !== nextGen && !toClean.some((e) => e.slotId === slotId && e.gen === previous.gen)) {
      toClean.push({ slotId, gen: previous.gen, chunks: previous.chunks });
    }
    if (toClean.length > 0) {
      await store.set(CLEANUP_KEY, JSON.stringify(toClean));
    }

    const meta: SlotMeta = {
      v: QUEUE_VERSION,
      slotId,
      gen: nextGen,
      serverUrl: scope.serverUrl,
      orgId: scope.orgId,
      orgSlug: scope.orgSlug,
      userId: scope.userId,
      chunks: chunks.length,
      updatedAt: entry.updatedAt,
    };
    await store.set(slotMetaKey(slotId), JSON.stringify(meta));
    // The scope just saved goes to the end: the manifest keeps its last entries when it is cut for size, and the slot being saved must never be the one cut.
    manifest.slots = [...manifest.slots.filter((slot) => slot.slotId !== entry.slotId), entry];
    await writeManifest(manifest, entry.slotId);
    await store.remove(slotStageKey(slotId));
    await flushCleanup(toClean, { slotId, gen: nextGen });

    reportDropped(cutByFit);
    for (const oldSlotId of evictedSlots) {
      reportDropped(await readSlotItems(oldSlotId));
      await deleteSlotStorage(oldSlotId);
    }

    recoveredScopesOnStart.add(scopeTupleKey(scope.serverUrl, scope.orgId, scope.userId));
    return { saved: true, fitted };
  }

  // The entries of a scope, and whether its slot (or the manifest) was there and could not be read. An unreadable slot reads as no entries to a screen, but is marked: the file
  // sweep stands down, and `update` does not write over it at once.
  async function loadSlotChecked(scope: MeetingRecordingScope): Promise<{ items: QueuedMeetingRecording[]; unreadable: string | null }> {
    if (!isValidScope(scope)) return { items: [], unreadable: null };
    const tuple = scopeTupleKey(scope.serverUrl, scope.orgId, scope.userId);
    let manifest = await readManifest();
    // No manifest, but slots may be on the store (it was lost): they are listed again BEFORE the account's entries are read, so an update that follows never starts from an empty list and
    // writes over the account's old slot.
    if (manifest.missing && !missingManifestScanned) {
      await repairManifest(false);
      missingManifestScanned = true;
      manifest = await readManifest();
    }
    if (manifest.unreadable) {
      recoveredScopesOnStart.add(tuple);
      return { items: [], unreadable: 'manifest' };
    }
    const entry = manifest.slots.find(
      (s) => s.serverUrl === scope.serverUrl && s.orgId === scope.orgId && s.userId === scope.userId,
    );
    if (!entry) {
      recoveredScopesOnStart.add(tuple);
      return { items: [], unreadable: null };
    }

    const meta = await readSlotMeta(entry.slotId);
    const parsedSlot = meta && meta.serverUrl === scope.serverUrl && meta.orgId === scope.orgId && meta.userId === scope.userId ? await readSlotParsed(entry.slotId) : null;
    if (!parsedSlot) {
      recoveredScopesOnStart.add(tuple);
      await markUnreadable(`slot:${entry.slotId}`);
      return { items: [], unreadable: `slot:${entry.slotId}` };
    }

    await clearEpisode(`slot:${entry.slotId}`);
    const clean = parsedSlot.items;
    const shouldRecover = !recoveredScopesOnStart.has(tuple);
    recoveredScopesOnStart.add(tuple);

    if (!shouldRecover) return { items: clean, unreadable: null };

    let changed = false;
    const recovered = clean.map((item) => {
      if (item.status === 'uploading') {
        changed = true;
        return { ...item, status: 'queued' as const };
      }
      return item;
    });

    if (changed) {
      await saveSlotUnlocked(scope, recovered);
    }
    return { items: recovered, unreadable: null };
  }

  async function loadSlotUnlocked(scope: MeetingRecordingScope): Promise<QueuedMeetingRecording[]> {
    return (await loadSlotChecked(scope)).items;
  }

  return {
    epoch() {
      return clearEpoch;
    },

    rememberVerifiedOrgId(scope, options) {
      if (!isValidScope(scope) || isWriteStale(options)) return Promise.resolve();
      return serialize(async () => {
        if (isWriteStale(options)) return;
        const current = await readVerifiedOrgs();
        const filtered = current.items.filter(
          (i) => !(i.serverUrl === scope.serverUrl && i.orgSlug === scope.orgSlug && i.userId === scope.userId),
        );
        filtered.push({
          serverUrl: scope.serverUrl,
          orgSlug: scope.orgSlug,
          userId: scope.userId,
          orgId: scope.orgId,
        });
        await store.set(VERIFIED_ORGS_KEY, JSON.stringify({ v: QUEUE_VERSION, items: filtered.slice(-MAX_RECORDING_SCOPES) }));
      });
    },

    resolveVerifiedOrgId(serverUrl, orgSlug, userId) {
      if (!serverUrl || !orgSlug || !userId) return Promise.resolve(null);
      return serialize(async () => {
        const current = await readVerifiedOrgs();
        const found = current.items.find(
          (i) => i.serverUrl === serverUrl && i.orgSlug === orgSlug && i.userId === userId,
        );
        return found ? found.orgId : null;
      });
    },

    load(scope) {
      if (!isValidScope(scope)) return Promise.resolve([]);
      return serialize(() => loadSlotUnlocked(scope));
    },

    save(scope, items, options) {
      if (!isValidScope(scope) || isWriteStale(options)) return Promise.resolve(false);
      return serialize(async () => {
        const { saved } = await saveSlotUnlocked(scope, items, options);
        return saved;
      });
    },

    update(scope, updater, options) {
      if (!isValidScope(scope) || isWriteStale(options)) {
        return Promise.resolve({ saved: false, items: [], result: updater([]).result });
      }
      return serialize(async () => {
        if (isWriteStale(options)) {
          return { saved: false, items: [], result: updater([]).result };
        }
        let loaded = await loadSlotChecked(scope);
        // A manifest that has stayed unreadable for a day is rebuilt from the slot metas first, and the account's own entries are read again from the slot it lists.
        if (loaded.unreadable === 'manifest' && (await mayOverwriteUnreadable('manifest'))) {
          await repairManifest(true);
          loaded = await loadSlotChecked(scope);
        }
        const current = loaded.items;
        // Nothing is written over a slot that could not be read until it has stayed unreadable for a day: the entries it held may still be there.
        if (loaded.unreadable !== null && !(await mayOverwriteUnreadable(loaded.unreadable))) {
          return { saved: false, items: [], result: updater([]).result };
        }
        const next = updater(current);
        if (!next.write) {
          return { saved: false, items: current, result: next.result };
        }
        const { saved, fitted } = await saveSlotUnlocked(scope, next.items, options);
        return { saved, items: saved ? fitted : current, result: next.result };
      });
    },

    putMemoryBytes(scope, itemId, bytes) {
      if (!isValidScope(scope) || !itemId || bytes.byteLength === 0) return;
      memoryBytes.set(memoryKey(scope, itemId), Uint8Array.from(bytes));
    },

    getMemoryBytes(scope, itemId) {
      if (!isValidScope(scope) || !itemId) return null;
      return memoryBytes.get(memoryKey(scope, itemId)) ?? null;
    },

    deleteMemoryBytes(scope, itemId) {
      if (!isValidScope(scope) || !itemId) return;
      memoryBytes.delete(memoryKey(scope, itemId));
    },

    snapshot() {
      return serialize(async () => {
        const none: MeetingRecordingSnapshot = { readable: false, scopes: [], names: [] };
        try {
          const state = await readSweepState();
          // Something was found unreadable not long ago: the entries it hid may still name files.
          const now = nowMs();
          let readable = isNonNegativeFinite(now) && !(state.unreadableAt !== null && now - state.unreadableAt < UNREADABLE_HOLD_MS);
          const raw = await store.get(MANIFEST_KEY);
          // A manifest that was never written is an empty queue, unless a slot is on the store all the same; one that is there and cannot be parsed is not.
          if (raw === null) return { readable: readable && !(await slotOutsideManifest(new Set(), SLOT_ID_SCAN_LIMIT)), scopes: [], names: [] };
          const parsed: unknown = JSON.parse(raw);
          if (!isManifest(parsed)) return none;
          // A slot the manifest does not list may still name files, and nothing can say which: the sweep stands down while one is there.
          if (await slotOutsideManifest(new Set(parsed.slots.map((slot) => slot.slotId)), parsed.nextSlotId)) readable = false;
          const scopes: MeetingRecordingSnapshot['scopes'] = [];
          const names: string[] = [];
          for (const slot of parsed.slots) {
            const slotRead = await readSlotParsed(slot.slotId);
            if (slotRead === null) {
              readable = false;
              continue;
            }
            names.push(...slotRead.names);
            scopes.push({ scope: { serverUrl: slot.serverUrl, orgId: slot.orgId, orgSlug: slot.orgSlug, userId: slot.userId }, items: slotRead.items });
          }
          return { readable, scopes, names };
        } catch {
          return none;
        }
      });
    },

    sweepState(now) {
      return serialize(async () => {
        const state = await readSweepState();
        if (state.expiryEpoch === null) {
          if (isNonNegativeFinite(now)) {
            await writeSweepState({ ...state, expiryEpoch: now });
            return { expiryEpoch: now, lastSweepAt: state.lastSweepAt };
          }
          return { expiryEpoch: 0, lastSweepAt: state.lastSweepAt };
        }
        return { expiryEpoch: state.expiryEpoch, lastSweepAt: state.lastSweepAt };
      });
    },

    recordSweep(now) {
      return serialize(async () => {
        if (!isNonNegativeFinite(now)) return;
        await writeSweepState({ ...(await readSweepState()), lastSweepAt: now });
      });
    },

    restartExpiry(now) {
      return serialize(async () => {
        if (!isNonNegativeFinite(now)) return;
        await writeSweepState({ ...(await readSweepState()), expiryEpoch: now });
      });
    },

    listScopes(options) {
      return serialize(async () => {
        const read = await readManifest();
        if (read.unreadable && options?.requireReadable) throw new RecordingQueueUnreadableError();
        // The sweep asks for the accounts first: a stray slot is taken back here, so the queue it then reads is the whole one.
        const manifest = read.unreadable ? read : await adoptStrays(read);
        return manifest.slots.map((s) => ({
          serverUrl: s.serverUrl,
          orgId: s.orgId,
          orgSlug: s.orgSlug,
          userId: s.userId,
        }));
      });
    },

    markScopeForRecovery(scope) {
      if (!isValidScope(scope)) return;
      recoveredScopesOnStart.delete(scopeTupleKey(scope.serverUrl, scope.orgId, scope.userId));
    },

    clearScope(scope) {
      const parsed = parseClearScope(scope);
      if (!parsed) return Promise.resolve();
      const { serverUrl, orgId, userId, orgSlug } = parsed;
      clearEpoch += 1;
      deleteScopeMemory(serverUrl, orgId, userId);
      recoveredScopesOnStart.delete(scopeTupleKey(serverUrl, orgId, userId));
      return serialize(async () => {
        let manifest = await readManifest();
        // A manifest that cannot be read is rebuilt from the slot metas first (nothing is lost by it): writing the manifest without the account's slot over it would forget every other one.
        if (manifest.unreadable) {
          await repairManifest(true);
          manifest = await readManifest();
        }
        const matching = manifest.slots.filter(
          (s) => s.serverUrl === serverUrl && s.orgId === orgId && s.userId === userId,
        );
        manifest.slots = manifest.slots.filter(
          (s) => !(s.serverUrl === serverUrl && s.orgId === orgId && s.userId === userId),
        );
        await writeManifest(manifest);
        for (const slot of matching) {
          await deleteSlotStorage(slot.slotId);
        }
        if (orgSlug) {
          const verified = await readVerifiedOrgs();
          const nextVerified = verified.items.filter(
            (i) => !(i.serverUrl === serverUrl && i.orgSlug === orgSlug && i.userId === userId),
          );
          if (nextVerified.length !== verified.items.length) {
            await store.set(VERIFIED_ORGS_KEY, JSON.stringify({ v: QUEUE_VERSION, items: nextVerified }));
          }
        }
      });
    },

    clear() {
      clearEpoch += 1;
      memoryBytes.clear();
      recoveredScopesOnStart.clear();
      return serialize(async () => {
        const manifest = await readManifest();
        const pending = await readCleanup();
        const manifestSlotIds = new Set(manifest.slots.map((s) => s.slotId));
        // The manifest goes first: a wipe that is cut short then leaves slots nobody lists (swept by the next wipe), never a manifest that lists slots already gone, which would
        // read as unreadable and hold back the next recording.
        await store.remove(MANIFEST_KEY);
        await store.remove(VERIFIED_ORGS_KEY);
        for (const slot of manifest.slots) {
          await deleteSlotStorage(slot.slotId);
        }
        // Every slot id is looked through, not only up to the manifest's next id: a manifest that was lost leaves slots no id counter says anything about.
        for (let slotId = 1; slotId <= SLOT_ID_SCAN_LIMIT; slotId += 1) {
          if (!manifestSlotIds.has(slotId)) {
            await deleteSlotStorage(slotId);
          }
        }
        await flushCleanup(pending);
        await store.remove(MANIFEST_KEY);
        await store.remove(VERIFIED_ORGS_KEY);
        await store.remove(CLEANUP_KEY);
      });
    },
  };
}
