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

export interface WebhookPayloadFieldCount {
  selectedOptional: number;
  totalOptional: number;
  alwaysSent: number;
  totalFields: number;
  normalized: MeetingHookField[];
}

/** Normalizes and counts webhook payload fields in canonical contract order. */
export function countWebhookPayloadFields(fields: readonly MeetingHookField[]): WebhookPayloadFieldCount {
  const picked = new Set<MeetingHookField>(fields);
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
  const isVi = locale.toLowerCase().startsWith('vi');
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
    url: view.url.trim(),
    fields: [...countWebhookPayloadFields(view.fields).normalized],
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
  let active = 0;
  let expired = 0;
  let hasIssues = false;
  const activeConnectionIds: string[] = [];

  for (const row of rows) {
    if (row.status === 'expired') {
      expired += 1;
      hasIssues = true;
    } else {
      active += 1;
      activeConnectionIds.push(row.id);
      if (row.statusReason !== null) hasIssues = true;
    }
  }

  return {
    total: rows.length,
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
  const uniqueIds = [...new Set(connectionIds.filter((id) => id.trim() !== ''))];
  let attempted = 0;
  let succeeded = 0;
  let failed = 0;
  let hasError = false;
  let firstError: unknown = null;
  let aborted = false;

  for (const id of uniqueIds) {
    if (!isMounted()) {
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
    if (!isMounted()) {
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
  const session = status.session;
  if (!status.enabled || !session) return false;
  if (session.status !== 'claimed' || session.captureOpen || session.noticeConfirmedAt !== null) return false;
  if (session.claimedAt === null) return false;
  const claimedAt = Date.parse(session.claimedAt);
  return Number.isFinite(claimedAt) && now - claimedAt >= noticeWaitPollMs;
}

export type ImportClaimFailureMap = Readonly<Record<string, unknown>>;

/** Records or updates a single recording's claim failure without disturbing sibling failures. */
export function setRecordingClaimFailure(
  failures: ImportClaimFailureMap,
  recordingId: string,
  error: unknown,
): Record<string, unknown> {
  return { ...failures, [recordingId]: error };
}

/** Clears a single recording's claim failure while preserving all sibling recording errors. */
export function clearRecordingClaimFailure(
  failures: ImportClaimFailureMap,
  recordingId: string,
): Record<string, unknown> {
  if (!Object.hasOwn(failures, recordingId)) return { ...failures };
  const next: Record<string, unknown> = {};
  for (const [id, err] of Object.entries(failures)) {
    if (id !== recordingId) next[id] = err;
  }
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
  if (rows === undefined) return { ...failures };
  const stagedIds = new Set<string>();
  for (const row of rows) {
    if (row.status === 'staged') stagedIds.add(row.id);
  }
  const next: Record<string, unknown> = {};
  for (const [id, err] of Object.entries(failures)) {
    if (stagedIds.has(id)) next[id] = err;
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
  const claimingSet = new Set(claiming);
  const retryIds: string[] = [];

  for (const row of rows ?? []) {
    if (row.status !== 'staged' || row.meetingId === null) continue;
    if (claimingSet.has(row.id)) continue;
    const isFailed = Object.hasOwn(failures, row.id);
    const isUnclaimedTried = tried.has(row.id) && !succeeded.has(row.id);
    if (isFailed || isUnclaimedTried) {
      retryIds.push(row.id);
    }
  }

  const retrySet = new Set(retryIds);
  const nextFailures: Record<string, unknown> = {};
  for (const [id, err] of Object.entries(failures)) {
    if (!retrySet.has(id)) nextFailures[id] = err;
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
  const claimingSet = new Set(claiming);
  let waitingCount = 0;
  for (const row of rows ?? []) {
    if (row.status === 'staged' && !claimingSet.has(row.id) && !Object.hasOwn(failures, row.id)) {
      waitingCount += 1;
    }
  }
  return {
    claimingCount: claimingSet.size,
    waitingCount,
    failedCount: Object.keys(failures).length,
  };
}

/**
 * Copies non-empty plain text using Clipboard API first, falling back to an off-screen readonly textarea
 * with `document.execCommand('copy')` when the Clipboard API is unavailable or denied.
 */
export async function copyIntegrationText(text: string, env?: CopyEnv): Promise<boolean> {
  if (text.trim() === '') return false;
  if (env) return copyText(text, env);
  const clipboard =
    typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function'
      ? navigator.clipboard
      : undefined;
  const execCopy =
    typeof document !== 'undefined' && typeof document.createElement === 'function' && document.body
      ? () => {
          const prevActive = document.activeElement as { focus?: () => void } | null;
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
            if (typeof area.focus === 'function') area.focus();
            if (typeof area.select === 'function') area.select();
            return typeof document.execCommand === 'function' && document.execCommand('copy');
          } finally {
            document.body.removeChild(area);
            if (prevActive && typeof prevActive.focus === 'function') {
              prevActive.focus();
            }
          }
        }
      : undefined;
  return copyText(text, { clipboard, execCopy });
}
