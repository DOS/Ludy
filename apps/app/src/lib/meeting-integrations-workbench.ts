// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for the Meetings Integrations, Bot Consent & Import Auto-Claim Workbench (#9882):
// webhook payload field counts and secret-free sample JSON builder, saved-URL pause payload resolver,
// platform connection health summary and unmount-safe sequential refresh planner, bot 15m notice-wait
// lapse detector, per-recording import claim failure map and duplicate-free retry planner, and
// safe clipboard copy with execCommand fallback. All functions are 100% AI-off and side-effect free.
import {
  MEETING_HOOK_FIELDS,
  type BotStatus,
  type MeetingHookEvent,
  type MeetingHookField,
  type MeetingHookView,
  type MeetingPlatformConnectionView,
  type MeetingPlatformRecordingView,
} from '@ludy/kernel-contract';
import { copyText, type CopyEnv } from './minutes-link.ts';

// Always-sent payload fields described in MeetingHookCard: event id, meeting id, published_at, started_at, length_seconds.
export const WEBHOOK_ALWAYS_SENT_COUNT = 5;

// Matches NOTICE_WAIT_POLL_MS in meeting-bot.tsx (15 minutes from claim while unconfirmed).
export const BOT_NOTICE_WAIT_POLL_MS = 15 * 60_000;

const UNSAFE_INVISIBLE_RE = /[\p{Cc}\p{Cf}\p{Cs}]/gu;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VIETNAMESE_BCP47_RE = /^vi(?:[-_]|$)/i;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;
const MAX_ISO_TIMESTAMP_CHARS = 64;
const MINUTE_MS = 60_000;
const FORBIDDEN_MAP_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function safeArray<T>(value: readonly T[] | null | undefined): readonly T[] {
  return Array.isArray(value) ? (value as readonly T[]) : [];
}

function scrubInvisible(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(UNSAFE_INVISIBLE_RE, '').trim();
}

function canonicalizeId(value: unknown): string {
  const cleaned = scrubInvisible(value);
  if (cleaned === '') return '';
  return UUID_RE.test(cleaned) ? cleaned.toLowerCase() : cleaned;
}

function isSafeMapKey(key: string): boolean {
  return key !== '' && !FORBIDDEN_MAP_KEYS.has(key);
}

function setOwnProp(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function sanitizeFailureMap(failures: ImportClaimFailureMap | null | undefined): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  if (!failures || typeof failures !== 'object' || Array.isArray(failures)) return next;
  for (const key of Object.keys(failures)) {
    const cleanKey = canonicalizeId(key);
    if (!isSafeMapKey(cleanKey)) continue;
    setOwnProp(next, cleanKey, failures[key]);
  }
  return next;
}

function canonicalIdSet(values: Iterable<unknown> | null | undefined): Set<string> {
  const result = new Set<string>();
  if (
    values == null ||
    typeof values !== 'object' ||
    !(Symbol.iterator in values) ||
    typeof (values as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== 'function'
  ) {
    return result;
  }
  for (const raw of values as Iterable<unknown>) {
    const cleanId = canonicalizeId(raw);
    if (isSafeMapKey(cleanId)) result.add(cleanId);
  }
  return result;
}

function isVietnameseLocale(locale: unknown): boolean {
  if (typeof locale !== 'string') return false;
  return VIETNAMESE_BCP47_RE.test(scrubInvisible(locale));
}

function safeIsMounted(isMounted: () => boolean): boolean {
  if (typeof isMounted !== 'function') return false;
  try {
    return isMounted() === true;
  } catch {
    return false;
  }
}

function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 100 || month < 1 || month > 12 || day < 1) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay =
    month === 2 ? (isLeap ? 29 : 28) : month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
  return day <= maxDay;
}

function parseStrictIsoTimestamp(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ISO_TIMESTAMP_CHARS) return null;
  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidGregorianDate(year, month, day)) return null;

  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (hour > 23 || minute > 59 || second > 59) return null;

  let offsetMs = 0;
  if (match[8] !== undefined && match[9] !== undefined && match[10] !== undefined) {
    const tzHour = Number(match[9]);
    const tzMinute = Number(match[10]);
    if (tzHour > 23 || tzMinute > 59) return null;
    const sign = match[8] === '+' ? 1 : -1;
    offsetMs = sign * (tzHour * 60 + tzMinute) * MINUTE_MS;
  }

  const ms = match[7] === undefined ? 0 : Number(match[7].slice(0, 3).padEnd(3, '0'));
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMs;
  return Number.isFinite(utcMs) ? utcMs : null;
}

export interface WebhookPayloadFieldCount {
  selectedOptional: number;
  totalOptional: number;
  alwaysSent: number;
  totalFields: number;
  normalized: MeetingHookField[];
}

/** Normalizes and counts webhook payload fields in canonical contract order. */
export function countWebhookPayloadFields(fields: readonly MeetingHookField[]): WebhookPayloadFieldCount {
  const picked = new Set<MeetingHookField>(safeArray(fields));
  const normalized = MEETING_HOOK_FIELDS.filter((field) => picked.has(field));
  return {
    selectedOptional: normalized.length,
    totalOptional: MEETING_HOOK_FIELDS.length,
    alwaysSent: WEBHOOK_ALWAYS_SENT_COUNT,
    totalFields: WEBHOOK_ALWAYS_SENT_COUNT + normalized.length,
    normalized,
  };
}

/**
 * Builds a deterministic, strictly secret-free sample webhook event matching `meetingHookEvent`.
 * Never includes any webhook secret, signing header, transcript, audio, video, or attendee contact info.
 */
export function buildWebhookSamplePayload(
  fields: readonly MeetingHookField[],
  locale: string = 'en',
): MeetingHookEvent {
  const { normalized } = countWebhookPayloadFields(fields);
  const isVi = isVietnameseLocale(locale);
  const data: Extract<MeetingHookEvent, { type: 'meeting.result_published' }>['data'] = {
    meeting_id: '00000000-0000-7000-8000-000000000003',
    published_at: '2026-12-01T09:00:00Z',
    started_at: '2026-12-01T08:00:00Z',
    length_seconds: 3600,
  };

  if (normalized.includes('title')) {
    data.title = isVi ? 'Họp giao ban tuần' : 'Weekly team sync';
  }
  if (normalized.includes('summary')) {
    data.summary = isVi
      ? 'Chốt kế hoạch bán hàng tháng 12 và lịch giao hàng.'
      : 'Aligned on December sales plan and delivery schedule.';
  }
  if (normalized.includes('decisions')) {
    data.decisions = [
      isVi
        ? 'Áp dụng bảng chiết khấu mới cho đại lý từ ngày 05/12.'
        : 'Apply the updated wholesale discount table from Dec 5.',
    ];
  }
  if (normalized.includes('action_items')) {
    data.action_items = [
      {
        text: isVi ? 'Gửi bảng giá cập nhật trước thứ Sáu' : 'Send updated price sheet by Friday',
        owner: 'Minh',
        due: '2026-12-05',
      },
    ];
  }

  return {
    id: '00000000-0000-7000-8000-000000000001',
    type: 'meeting.result_published',
    created_at: '2026-12-01T09:00:00Z',
    org: '00000000-0000-7000-8000-000000000002',
    data,
  };
}

/** Formats the secret-free sample webhook event as pretty-printed JSON for 1-click copy. */
export function formatWebhookSampleJson(fields: readonly MeetingHookField[], locale: string = 'en'): string {
  return JSON.stringify(buildWebhookSamplePayload(fields, locale), null, 2);
}

/**
 * Builds the mutation payload for pausing a saved webhook using the persisted `view.url` and `view.fields`,
 * never an unsaved or invalid local draft.
 */
export function resolveWebhookPausePayload(
  view: Pick<MeetingHookView, 'url' | 'fields'>,
): { url: string; fields: MeetingHookField[]; enabled: false } {
  return {
    url: scrubInvisible(view?.url),
    fields: [...countWebhookPayloadFields(view?.fields ?? []).normalized],
    enabled: false,
  };
}

export interface PlatformConnectionHealth {
  total: number;
  active: number;
  expired: number;
  activeConnectionIds: string[];
  hasIssues: boolean;
}

/** Summarizes connected meeting platform health counts and active IDs in display order. */
export function summarizePlatformConnections(
  rows: readonly Pick<MeetingPlatformConnectionView, 'id' | 'status' | 'statusReason'>[],
): PlatformConnectionHealth {
  const list = safeArray(rows);
  let active = 0;
  let expired = 0;
  let hasIssues = false;
  const activeConnectionIds: string[] = [];
  const seenActiveIds = new Set<string>();

  for (const row of list) {
    if (!row || typeof row !== 'object') {
      hasIssues = true;
      continue;
    }
    if (row.status === 'expired') {
      expired += 1;
      hasIssues = true;
    } else if (row.status === 'active') {
      active += 1;
      const cleanId = canonicalizeId(row.id);
      if (cleanId !== '' && !seenActiveIds.has(cleanId)) {
        seenActiveIds.add(cleanId);
        activeConnectionIds.push(cleanId);
      }
      if (scrubInvisible(row.statusReason) !== '') hasIssues = true;
    } else {
      hasIssues = true;
    }
  }

  return {
    total: list.length,
    active,
    expired,
    activeConnectionIds,
    hasIssues,
  };
}

export interface BatchRefreshSummary {
  attempted: number;
  succeeded: number;
  failed: number;
  firstError: unknown;
  aborted: boolean;
}

/**
 * Refreshes active platform connections sequentially via the existing single-connection RPC.
 * Checks `isMounted()` before each step so unmounting immediately stops queued calls.
 */
export async function refreshActiveConnectionsSequentially(
  connectionIds: readonly string[],
  refreshOne: (connectionId: string) => Promise<unknown>,
  isMounted: () => boolean,
): Promise<BatchRefreshSummary> {
  const seen = new Set<string>();
  const uniqueIds: string[] = [];
  for (const rawId of safeArray(connectionIds)) {
    const cleanId = canonicalizeId(rawId);
    if (cleanId === '' || seen.has(cleanId)) continue;
    seen.add(cleanId);
    uniqueIds.push(cleanId);
  }
  let attempted = 0;
  let succeeded = 0;
  let failed = 0;
  let hasError = false;
  let firstError: unknown = null;
  let aborted = false;

  for (const id of uniqueIds) {
    if (!safeIsMounted(isMounted)) {
      aborted = true;
      break;
    }
    attempted += 1;
    try {
      await refreshOne(id);
      succeeded += 1;
    } catch (error: unknown) {
      failed += 1;
      if (!hasError) {
        hasError = true;
        firstError = error ?? new Error('Refresh failed');
      }
    }
    if (!safeIsMounted(isMounted)) {
      aborted = true;
      break;
    }
  }

  return { attempted, succeeded, failed, firstError, aborted };
}

/**
 * Returns true when bot polling has paused because the session is claimed, capture is closed,
 * in-call notice is still unconfirmed, and at least `noticeWaitPollMs` (15 min) elapsed since `claimedAt`.
 */
export function isNoticeWaitPollLapsed(
  status: BotStatus,
  now: number = Date.now(),
  noticeWaitPollMs: number = BOT_NOTICE_WAIT_POLL_MS,
): boolean {
  if (!status || typeof status !== 'object') return false;
  const session = status.session;
  if (!status.enabled || !session || typeof session !== 'object') return false;
  if (session.status !== 'claimed' || session.captureOpen) return false;
  const hasNoticeConfirmed =
    typeof session.noticeConfirmedAt === 'string'
      ? scrubInvisible(session.noticeConfirmedAt) !== ''
      : session.noticeConfirmedAt != null;
  if (hasNoticeConfirmed) return false;
  if (typeof now !== 'number' || !Number.isFinite(now)) return false;
  if (typeof noticeWaitPollMs !== 'number' || !Number.isFinite(noticeWaitPollMs) || noticeWaitPollMs < 0) {
    return false;
  }
  const claimedAt = parseStrictIsoTimestamp(session.claimedAt);
  return claimedAt !== null && now - claimedAt >= noticeWaitPollMs;
}

export type ImportClaimFailureMap = Readonly<Record<string, unknown>>;

/** Records or updates a single recording's claim failure without disturbing sibling failures. */
export function setRecordingClaimFailure(
  failures: ImportClaimFailureMap,
  recordingId: string,
  error: unknown,
): Record<string, unknown> {
  const next = sanitizeFailureMap(failures);
  const cleanId = canonicalizeId(recordingId);
  if (!isSafeMapKey(cleanId)) return next;
  setOwnProp(next, cleanId, error);
  return next;
}

/** Clears a single recording's claim failure while preserving all sibling recording errors. */
export function clearRecordingClaimFailure(
  failures: ImportClaimFailureMap,
  recordingId: string,
): Record<string, unknown> {
  const next = sanitizeFailureMap(failures);
  const cleanId = canonicalizeId(recordingId);
  if (!isSafeMapKey(cleanId) || !Object.hasOwn(next, cleanId)) return next;
  delete next[cleanId];
  return next;
}

/**
 * Keeps only failure entries for recordings that are still `staged` in the latest query snapshot.
 * If `rows` is undefined (still loading), preserves existing entries.
 */
export function pruneRecordingClaimFailures(
  failures: ImportClaimFailureMap,
  rows: readonly Pick<MeetingPlatformRecordingView, 'id' | 'status'>[] | undefined,
): Record<string, unknown> {
  const sanitized = sanitizeFailureMap(failures);
  if (rows === undefined) return sanitized;
  const seenRowIds = new Set<string>();
  const stagedIds = new Set<string>();
  for (const row of safeArray(rows)) {
    if (!row || typeof row !== 'object') continue;
    const cleanId = canonicalizeId(row.id);
    if (!isSafeMapKey(cleanId) || seenRowIds.has(cleanId)) continue;
    seenRowIds.add(cleanId);
    if (row.status === 'staged') stagedIds.add(cleanId);
  }
  const next: Record<string, unknown> = {};
  for (const [id, err] of Object.entries(sanitized)) {
    if (stagedIds.has(id)) setOwnProp(next, id, err);
  }
  return next;
}

export interface ImportClaimRetryPlan {
  retryIds: string[];
  nextFailures: Record<string, unknown>;
}

/**
 * Plans which staged recordings to re-queue on Retry:
 * includes failed or unclaimed staged rows that are NOT currently in-flight (`claiming`) and NOT already succeeded,
 * preventing duplicate concurrent claims for rows already being claimed or already completed.
 */
export function planImportClaimRetry(
  rows: readonly Pick<MeetingPlatformRecordingView, 'id' | 'status' | 'meetingId'>[] | undefined,
  tried: ReadonlySet<string>,
  claiming: readonly string[],
  failures: ImportClaimFailureMap,
  succeeded: ReadonlySet<string> = new Set(),
): ImportClaimRetryPlan {
  const sanitizedFailures = sanitizeFailureMap(failures);
  const triedSet = canonicalIdSet(tried);
  const claimingSet = canonicalIdSet(claiming);
  const succeededSet = canonicalIdSet(succeeded);
  const seenRowIds = new Set<string>();
  const retryIds: string[] = [];

  for (const row of safeArray(rows)) {
    if (!row || typeof row !== 'object') continue;
    const cleanId = canonicalizeId(row.id);
    if (!isSafeMapKey(cleanId) || seenRowIds.has(cleanId)) continue;
    seenRowIds.add(cleanId);
    if (row.status !== 'staged' || scrubInvisible(row.meetingId) === '') continue;
    if (claimingSet.has(cleanId)) continue;
    const isFailed = Object.hasOwn(sanitizedFailures, cleanId);
    const isUnclaimedTried = triedSet.has(cleanId) && !succeededSet.has(cleanId);
    if (isFailed || isUnclaimedTried) {
      retryIds.push(cleanId);
    }
  }

  const retrySet = new Set(retryIds);
  const nextFailures: Record<string, unknown> = {};
  for (const [id, err] of Object.entries(sanitizedFailures)) {
    if (!retrySet.has(id)) setOwnProp(nextFailures, id, err);
  }

  return { retryIds, nextFailures };
}

export interface ImportClaimSummary {
  claimingCount: number;
  waitingCount: number;
  failedCount: number;
}

/** Computes live active/waiting/failed counts for ImportAutoClaim status announcements. */
export function summarizeImportClaimState(
  rows: readonly Pick<MeetingPlatformRecordingView, 'id' | 'status'>[] | undefined,
  claiming: readonly string[],
  failures: ImportClaimFailureMap,
): ImportClaimSummary {
  const claimingSet = canonicalIdSet(claiming);
  const sanitizedFailures = sanitizeFailureMap(failures);

  if (rows === undefined) {
    let failedCount = 0;
    for (const id of Object.keys(sanitizedFailures)) {
      if (!claimingSet.has(id)) failedCount += 1;
    }
    return {
      claimingCount: claimingSet.size,
      waitingCount: 0,
      failedCount,
    };
  }

  const seenRowIds = new Set<string>();
  let claimingCount = 0;
  let waitingCount = 0;
  let failedCount = 0;
  for (const row of safeArray(rows)) {
    if (!row || typeof row !== 'object') continue;
    const cleanId = canonicalizeId(row.id);
    if (!isSafeMapKey(cleanId) || seenRowIds.has(cleanId)) continue;
    seenRowIds.add(cleanId);
    if (row.status !== 'staged') continue;
    if (claimingSet.has(cleanId)) {
      claimingCount += 1;
    } else if (Object.hasOwn(sanitizedFailures, cleanId)) {
      failedCount += 1;
    } else {
      waitingCount += 1;
    }
  }
  return {
    claimingCount,
    waitingCount,
    failedCount,
  };
}

/**
 * Copies non-empty plain text using Clipboard API first, falling back to an off-screen readonly textarea
 * with `document.execCommand('copy')` when the Clipboard API is unavailable or denied.
 */
export async function copyIntegrationText(text: string, env?: CopyEnv): Promise<boolean> {
  if (typeof text !== 'string' || scrubInvisible(text) === '') return false;
  if (env) return copyText(text, env);
  let clipboard: CopyEnv['clipboard'];
  try {
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      clipboard = navigator.clipboard;
    }
  } catch {
    clipboard = undefined;
  }
  const execCopy =
    typeof document !== 'undefined' && typeof document.createElement === 'function' && document.body
      ? () => {
          const prevActive = document.activeElement as {
            focus?: (options?: { preventScroll?: boolean }) => void;
          } | null;
          const area = document.createElement('textarea');
          area.value = text;
          area.setAttribute('readonly', '');
          area.setAttribute('aria-hidden', 'true');
          area.tabIndex = -1;
          area.style.position = 'fixed';
          area.style.left = '-9999px';
          area.style.top = '0';
          document.body.appendChild(area);
          try {
            if (typeof area.focus === 'function') area.focus({ preventScroll: true });
            if (typeof area.select === 'function') area.select();
            if (typeof area.setSelectionRange === 'function') {
              area.setSelectionRange(0, area.value.length);
            }
            return typeof document.execCommand === 'function' && document.execCommand('copy') === true;
          } finally {
            try {
              area.parentNode?.removeChild(area);
            } catch {
              // Ignore if the fallback textarea was already detached during copy.
            }
            if (prevActive && typeof prevActive.focus === 'function') {
              try {
                prevActive.focus({ preventScroll: true });
              } catch {
                // Detached or unfocusable prior element must never mask a successful copy.
              }
            }
          }
        }
      : undefined;
  return copyText(text, { clipboard, execCopy });
}
