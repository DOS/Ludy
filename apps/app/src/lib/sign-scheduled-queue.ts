// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 82 (#8586): pure helpers for the scheduled-send dispatch queue on the Action needed tab.
// Filters a bounded draft page to envelopes with a valid scheduledSendAt, orders them chronologically
// (soonest first, ties by envelope id), validates Vietnam-time reschedule slots (including Vy's next
// business-hours slot from Slice 61a), runs sequential per-envelope commands, and builds copy-only
// Zalo heads-up messages (with link/URL sentences stripped from Vy's metered invite drafts, deterministic
// fallback when AI is off, and strict exclusion of confidential hr_contract and meeting_minutes sources).
import { SIGN_SCHEDULE_MIN_LEAD_MINUTES } from '@ludy/kernel-contract';
import {
  buildBusinessHoursPresets,
  formatIctDateTime,
  type BusinessHoursPreset,
} from './sign-business-hours.ts';
import {
  scheduledSendAtOf,
  validateSendLaterSlot,
  type SendLaterSlotResult,
} from './sign-send-later.ts';
import { isConfidentialSignSourceKind } from './sign-zalo-handoff.ts';

export type ScheduledQueueLocale = 'vi' | 'en';

export type ScheduledQueueAction = 'reschedule' | 'cancel' | 'sendNow';

/** Drafts read in one bounded page (the list API caps a page at 100). */
export const SCHEDULED_QUEUE_SOURCE_LIMIT = 100;

/** Scheduled contracts shown before "Show more". */
export const SCHEDULED_QUEUE_PAGE_SIZE = 5;

/** How many contract titles a batch confirmation lists before "+N more". */
export const SCHEDULED_CONFIRM_TITLE_LIMIT = 5;

/** Server code when a Vy invite draft is refused on an HR contract or meeting minutes envelope (#8552). */
export const SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN = 'SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN';

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const VN_OFFSET_MS = 7 * MS_PER_HOUR;

export interface ScheduledRecipientSummary {
  name: string;
  role: 'signer' | 'approver';
}

/** Subset of `SignEnvelopeSummary` needed by the scheduled-send queue. */
export interface ScheduledEnvelopeSource {
  id: string;
  title: string;
  status: string;
  sourceKind?: string | null | undefined;
  scheduledSendAt?: string | null | undefined;
  expiresAt?: string | null | undefined;
  version: number;
  createdBy?: string | null | undefined;
  signerSummary?: { total: number; signed?: number; waitingForMe?: boolean } | undefined;
  recipients?: readonly { displayName: string; signerRole: 'signer' | 'approver' }[] | undefined;
}

export interface ScheduledQueueRow {
  envelopeId: string;
  title: string;
  sourceKind: string;
  scheduledSendAt: string;
  scheduledAtMs: number;
  /** Milliseconds from `nowMs` until `scheduledSendAt` (can be <= 0 while awaiting the worker sweep). */
  msUntilSend: number;
  expiresAt: string | null;
  version: number;
  createdBy: string | null;
  recipientCount: number;
  recipients: ScheduledRecipientSummary[];
  confidential: boolean;
  /** Set by the panel overlay after cancel succeeds while awaiting the list refetch. */
  scheduleCleared?: boolean | undefined;
}

export interface ScheduledQueue {
  rows: ScheduledQueueRow[];
}

export interface BuildScheduledQueueInput {
  items?: readonly ScheduledEnvelopeSource[] | null | undefined;
  nowMs: number;
  maxRows?: number | undefined;
}

function sanitizeInlineText(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}{}]/gu, ' ')
    .replace(/[\u2013\u2014]/gu, '-')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** Confidential sources (HR contracts, meeting minutes) disable Zalo heads-up text and Vy AI drafts. */
export function isConfidentialScheduledSource(sourceKind: string | null | undefined): boolean {
  return typeof sourceKind === 'string' && isConfidentialSignSourceKind(sourceKind);
}

/** Whether an error is the server refusing a Vy invite draft on a confidential source. */
export function isConfidentialScheduledAiRefusal(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { code?: unknown }).code === SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN;
}

/**
 * Builds the chronological queue of scheduled drafts: keeps drafts with a valid `scheduledSendAt`,
 * deduplicates by envelope id, sorts soonest first (ties by envelope id), and caps safely.
 */
export function buildScheduledQueue(input: BuildScheduledQueueInput): ScheduledQueue {
  const cap =
    typeof input.maxRows === 'number' && Number.isFinite(input.maxRows)
      ? Math.max(1, Math.min(SCHEDULED_QUEUE_SOURCE_LIMIT, Math.floor(input.maxRows)))
      : SCHEDULED_QUEUE_SOURCE_LIMIT;
  const byId = new Map<string, ScheduledQueueRow>();
  for (const item of input.items ?? []) {
    const scheduledSendAt = scheduledSendAtOf(item);
    if (!scheduledSendAt || byId.has(item.id)) continue;
    const scheduledAtMs = Date.parse(scheduledSendAt);
    if (!Number.isFinite(scheduledAtMs)) continue;
    const sourceKind = item.sourceKind?.trim() || 'standalone';
    const recipients: ScheduledRecipientSummary[] = [];
    for (const r of item.recipients ?? []) {
      const name = sanitizeInlineText(r.displayName);
      if (!name) continue;
      recipients.push({
        name,
        role: r.signerRole === 'approver' ? 'approver' : 'signer',
      });
    }
    const rawTotal = item.signerSummary?.total;
    const recipientCount =
      typeof rawTotal === 'number' && Number.isFinite(rawTotal) && rawTotal >= 0
        ? Math.max(Math.floor(rawTotal), recipients.length)
        : recipients.length;
    const expiresAt =
      item.expiresAt && Number.isFinite(Date.parse(item.expiresAt)) ? item.expiresAt : null;
    byId.set(item.id, {
      envelopeId: item.id,
      title: sanitizeInlineText(item.title),
      sourceKind,
      scheduledSendAt,
      scheduledAtMs,
      msUntilSend: scheduledAtMs - input.nowMs,
      expiresAt,
      version: item.version,
      createdBy: item.createdBy ?? null,
      recipientCount,
      recipients,
      confidential: isConfidentialScheduledSource(sourceKind),
    });
  }
  const sorted = [...byId.values()].sort((a, b) => {
    const diff = a.scheduledAtMs - b.scheduledAtMs;
    return diff !== 0 ? diff : a.envelopeId.localeCompare(b.envelopeId);
  });
  return { rows: sorted.slice(0, cap) };
}

/** True when the draft page was cut off, so older scheduled drafts beyond the 100-item page may not appear. */
export function scheduledQueueTruncated(
  page:
    | { items: readonly unknown[]; totalCount?: number | undefined; hasMore?: boolean | undefined }
    | null
    | undefined,
): boolean {
  if (!page) return false;
  if (page.hasMore === true) return true;
  return typeof page.totalCount === 'number' && page.totalCount > page.items.length;
}

export type ScheduledTimeUntil =
  | { unit: 'dueNow' }
  | { unit: 'minutes'; value: number }
  | { unit: 'hours'; value: number }
  | { unit: 'days'; value: number };

/** Countdown until `scheduledSendAt`: due now when <= 0, minutes under 1 hour, hours under 48 hours, else days. */
export function scheduledTimeUntil(msUntilSend: number): ScheduledTimeUntil {
  if (msUntilSend <= 0) return { unit: 'dueNow' };
  if (msUntilSend < MS_PER_HOUR) {
    return { unit: 'minutes', value: Math.max(1, Math.ceil(msUntilSend / MS_PER_MINUTE)) };
  }
  if (msUntilSend < 48 * MS_PER_HOUR) {
    return { unit: 'hours', value: Math.floor(msUntilSend / MS_PER_HOUR) };
  }
  return { unit: 'days', value: Math.floor(msUntilSend / MS_PER_DAY) };
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Formats an expiry ISO timestamp as `HH:mm DD/MM/YYYY` in Vietnam time. */
export function formatScheduledVnExpiry(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const vn = new Date(ms + VN_OFFSET_MS);
  return `${pad2(vn.getUTCHours())}:${pad2(vn.getUTCMinutes())} ${pad2(vn.getUTCDate())}/${pad2(vn.getUTCMonth() + 1)}/${String(vn.getUTCFullYear())}`;
}

/**
 * Vy's deterministic next Vietnam business-hours slot (Slice 61a advisor, works with AI off),
 * guaranteed to clear `SIGN_SCHEDULE_MIN_LEAD_MINUTES` even right before 08:30 or 13:30 ICT.
 */
export function suggestNextBusinessHoursSlot(nowMs: number): BusinessHoursPreset | null {
  const minAllowedMs = nowMs + SIGN_SCHEDULE_MIN_LEAD_MINUTES * MS_PER_MINUTE;
  const primary = buildBusinessHoursPresets(nowMs)[0] ?? null;
  if (primary && primary.plannedAtMs >= minAllowedMs) {
    return primary;
  }
  return buildBusinessHoursPresets(minAllowedMs)[0] ?? primary;
}

/** Returns the earliest valid `expiresAt` across a set of rows (or null when none expire). */
export function earliestScheduledExpiryOf(
  rows: readonly Pick<ScheduledQueueRow, 'expiresAt'>[],
): string | null {
  let earliestMs = Number.POSITIVE_INFINITY;
  let earliestIso: string | null = null;
  for (const row of rows) {
    if (!row.expiresAt) continue;
    const ms = Date.parse(row.expiresAt);
    if (Number.isFinite(ms) && ms < earliestMs) {
      earliestMs = ms;
      earliestIso = row.expiresAt;
    }
  }
  return earliestIso;
}

/** Validates a picked Vietnam date and time against schedule lead/horizon bounds and the earliest selected expiry. */
export function validateScheduledRescheduleSlot(
  dateInput: string,
  timeInput: string,
  nowMs: number,
  rows: readonly Pick<ScheduledQueueRow, 'expiresAt'>[],
): SendLaterSlotResult {
  return validateSendLaterSlot(dateInput, timeInput, nowMs, earliestScheduledExpiryOf(rows));
}

/** Newer of the list version and any version returned by an earlier mutation in this panel. */
export function scheduledExpectedVersion(
  listVersion: number | undefined,
  updatedVersion: number | undefined,
): number | undefined {
  const known = [listVersion, updatedVersion].filter(
    (value): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0,
  );
  return known.length > 0 ? Math.max(...known) : undefined;
}

export type ScheduledQueueErrorKey =
  | 'versionConflict'
  | 'notDraft'
  | 'notFound'
  | 'forbidden'
  | 'scheduleTooSoon'
  | 'scheduleTooFar'
  | 'scheduleAfterExpiry'
  | 'unsupportedSource'
  | 'notInspected'
  | 'noSigners'
  | 'signatureFieldRequired'
  | 'approvalNotApproved'
  | 'approvalStale'
  | 'approvalThresholdRequired'
  | 'expired';

/** Maps known server refusal codes from schedule_send, cancel_scheduled_send, and send to i18n keys. */
export function scheduledQueueErrorKey(err: unknown): ScheduledQueueErrorKey | null {
  if (!err || typeof err !== 'object') return null;
  const code = (err as { code?: unknown }).code;
  switch (code) {
    case 'SIGN_VERSION_CONFLICT':
      return 'versionConflict';
    case 'SIGN_ENVELOPE_NOT_DRAFT':
      return 'notDraft';
    case 'SIGN_ENVELOPE_NOT_FOUND':
      return 'notFound';
    case 'SIGN_FORBIDDEN':
    case 'FORBIDDEN':
      return 'forbidden';
    case 'SIGN_SCHEDULE_TOO_SOON':
      return 'scheduleTooSoon';
    case 'SIGN_SCHEDULE_TOO_FAR':
      return 'scheduleTooFar';
    case 'SIGN_SCHEDULE_AFTER_EXPIRY':
      return 'scheduleAfterExpiry';
    case 'SIGN_SCHEDULE_UNSUPPORTED_SOURCE':
      return 'unsupportedSource';
    case 'SIGN_DOCUMENT_NOT_INSPECTED':
      return 'notInspected';
    case 'SIGN_NO_SIGNERS':
      return 'noSigners';
    case 'SIGN_SIGNATURE_FIELD_REQUIRED':
      return 'signatureFieldRequired';
    case 'SIGN_APPROVAL_NOT_APPROVED':
      return 'approvalNotApproved';
    case 'SIGN_APPROVAL_STALE':
      return 'approvalStale';
    case 'SIGN_APPROVAL_THRESHOLD_REQUIRED':
      return 'approvalThresholdRequired';
    case 'SIGN_ENVELOPE_EXPIRED':
      return 'expired';
    default:
      return null;
  }
}

export type ScheduledActionOutcome<T = unknown> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Runs an action sequentially across unique envelope ids so a refusal on one contract never aborts
 * the others and each contract records its own outcome.
 */
export async function runPerScheduledEnvelope<T>(
  envelopeIds: readonly string[],
  action: (envelopeId: string) => Promise<T>,
  onSettled?: (envelopeId: string, outcome: ScheduledActionOutcome<T>) => void,
): Promise<Record<string, ScheduledActionOutcome<T>>> {
  const results: Record<string, ScheduledActionOutcome<T>> = {};
  for (const id of new Set(envelopeIds)) {
    let outcome: ScheduledActionOutcome<T>;
    try {
      const value = await action(id);
      outcome = { ok: true, value };
    } catch (error) {
      outcome = { ok: false, error };
    }
    results[id] = outcome;
    onSettled?.(id, outcome);
  }
  return results;
}

/** Lists up to `limit` (5) contract titles in order for a batch confirmation dialog, plus the overflow count. */
export function scheduledConfirmTitles(
  ids: readonly string[],
  titleOf: (envelopeId: string) => string | undefined,
  fallback: string,
  limit: number = SCHEDULED_CONFIRM_TITLE_LIMIT,
): { items: { envelopeId: string; title: string }[]; more: number } {
  const unique = [...new Set(ids)];
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : SCHEDULED_CONFIRM_TITLE_LIMIT;
  const items = unique.slice(0, cap).map((envelopeId) => {
    const title = sanitizeInlineText(titleOf(envelopeId));
    return { envelopeId, title: title || fallback };
  });
  return { items, more: unique.length - items.length };
}

/** Toggles one envelope id in the explicit batch selection. */
export function toggleScheduledSelection(selection: ReadonlySet<string>, envelopeId: string): Set<string> {
  const next = new Set(selection);
  if (next.has(envelopeId)) next.delete(envelopeId);
  else next.add(envelopeId);
  return next;
}

/** Selects every shown id, or clears them when all shown ids are already selected. */
export function toggleAllScheduledSelection(
  selection: ReadonlySet<string>,
  shownIds: readonly string[],
): Set<string> {
  const allSelected = shownIds.length > 0 && shownIds.every((id) => selection.has(id));
  if (allSelected) {
    const next = new Set(selection);
    for (const id of shownIds) next.delete(id);
    return next;
  }
  return new Set([...selection, ...shownIds]);
}

/** Selected envelope ids still present in `rows`, preserving chronological queue order. */
export function selectedScheduledIds(
  selection: ReadonlySet<string>,
  rows: readonly { envelopeId: string }[],
): string[] {
  return rows.filter((row) => selection.has(row.envelopeId)).map((row) => row.envelopeId);
}

function recipientGreeting(row: Pick<ScheduledQueueRow, 'recipients'>, locale: ScheduledQueueLocale): string {
  const names = row.recipients
    .map((r) => sanitizeInlineText(r.name))
    .filter(Boolean)
    .slice(0, 2)
    .join(', ');
  if (locale === 'en') return names ? `Hi ${names},` : 'Hello,';
  return names ? `Chào ${names},` : 'Chào anh/chị,';
}

/** Deterministic scheduled-arrival line appended to Vy's draft so the Vietnam send time is always exact. */
export function scheduledArrivalNote(
  row: Pick<ScheduledQueueRow, 'title' | 'scheduledAtMs'>,
  locale: ScheduledQueueLocale,
): string {
  const title = sanitizeInlineText(row.title) || (locale === 'en' ? 'the contract' : 'hợp đồng');
  const timeText = formatIctDateTime(row.scheduledAtMs, locale);
  return locale === 'en'
    ? `Scheduled send time for "${title}": ${timeText}.`
    : `Lịch gửi hợp đồng "${title}": ${timeText}.`;
}

/**
 * Deterministic copy-only Zalo heads-up telling the signer when the contract will arrive (works with AI off).
 * Contains no URL or signing link; returns an empty string for confidential sources as a defense-in-depth guard.
 */
export function buildScheduledHeadsUp(
  row: Pick<ScheduledQueueRow, 'title' | 'scheduledAtMs' | 'recipients' | 'confidential' | 'sourceKind'>,
  locale: ScheduledQueueLocale,
): string {
  if (row.confidential || isConfidentialScheduledSource(row.sourceKind)) return '';
  const title = sanitizeInlineText(row.title) || (locale === 'en' ? 'the contract' : 'hợp đồng');
  const timeText = formatIctDateTime(row.scheduledAtMs, locale);
  if (locale === 'en') {
    return [
      recipientGreeting(row, locale),
      `We have scheduled the contract "${title}" to be sent to you at ${timeText} for review and signature. Please keep an eye out for the signing invitation when it arrives.`,
      'Thank you!',
    ].join('\n');
  }
  return [
    recipientGreeting(row, locale),
    `Bên em dự kiến gửi hợp đồng "${title}" tới anh/chị vào lúc ${timeText} để anh/chị tiện xem và ký. Khi lời mời ký được gửi tới đúng giờ hẹn, anh/chị kiểm tra giúp bên em nhé.`,
    'Em cảm ơn!',
  ].join('\n');
}

// Strips sentences pointing at a signing link, button, or web address (no link exists before the scheduled send).
const LINK_SENTENCE_RE = /liên kết|đường link|đường dẫn|\blink\b|\bnút\b|\bbutton\b|\bURL\b|https?:\/\/|www\./iu;

/** Removes link/button/URL sentences and normalizes dashes from a Vy invite draft. */
export function stripScheduledLinkSentences(text: string): string {
  return text
    .replace(/[\u2013\u2014]/gu, ', ')
    .split('\n')
    .map((line) =>
      line
        .split(/(?<=[.!?])\s+/u)
        .filter((sentence) => !LINK_SENTENCE_RE.test(sentence))
        .join(' ')
        .trimEnd(),
    )
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Composes Vy's heads-up draft with link sentences stripped and the deterministic Vietnam arrival note appended.
 * Falls back to the deterministic heads-up when the stripped text is empty, and returns '' on confidential sources.
 */
export function composeVyScheduledHeadsUp(
  vyMessage: string,
  row: Pick<ScheduledQueueRow, 'title' | 'scheduledAtMs' | 'recipients' | 'confidential' | 'sourceKind'>,
  locale: ScheduledQueueLocale,
): string {
  if (row.confidential || isConfidentialScheduledSource(row.sourceKind)) return '';
  const draft = stripScheduledLinkSentences(vyMessage);
  return draft ? `${draft}\n\n${scheduledArrivalNote(row, locale)}` : buildScheduledHeadsUp(row, locale);
}
