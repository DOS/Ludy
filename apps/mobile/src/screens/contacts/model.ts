// SPDX-License-Identifier: AGPL-3.0-only
// Mobile contact lookup data model, bounded search/debounce helpers, decimal-string money addition, Vy draft summary state, and quick note validation (issue #5637, parent #4887).

import { isMfaRequired, isStepUpRequired, type LudyClient } from '@ludy/client';
import { formatMoney, type Locale } from '../approvals/format.ts';
import {
  isAuthBlockingError,
  isLikelyNetworkError,
  readErrorCodeAndStatus,
} from '../approvals/model.ts';
import {
  isRateLimitedError,
  isValidUuid,
  type ConversationDetail,
  type ConversationMessage,
  type OrgRole,
} from '../conversations/model.ts';

export type ContactPage = Awaited<ReturnType<LudyClient['crm']['contacts']['list']>>;
export type ContactRecord = ContactPage['items'][number];
export type ContactDealsPage = Awaited<ReturnType<LudyClient['crm']['deals']['list']>>;
export type ContactDeal = ContactDealsPage['items'][number];
export type PipelineStage = Awaited<ReturnType<LudyClient['crm']['pipeline']['stages']>>[number];
export type ContactConversationRef = Awaited<ReturnType<LudyClient['crm']['contacts']['conversations']>>[number];
export type ContactNotePanel = Awaited<ReturnType<LudyClient['notes']['panel']>>;
export type ContactNoteSummary = ContactNotePanel['latest'][number];
export type NoteVyStatus = Awaited<ReturnType<LudyClient['notes']['vyStatus']>>;
export type NoteSummarizeResult = Awaited<ReturnType<LudyClient['notes']['summarize']>>;
export type LinkedMeetingItem = Awaited<ReturnType<LudyClient['meetings']['links']['byTarget']>>[number];
export type MeetingBriefStatus = Awaited<ReturnType<LudyClient['meetings']['brief']['status']>>;
export type MeetingBriefAnswer = Awaited<ReturnType<LudyClient['meetings']['brief']['write']>>;
export type CrmFollowupDraft = Awaited<ReturnType<LudyClient['crm']['nextSteps']['draft']>>;

// Matches saved-view `crm.party` search `text` limit (packages/kernel-contract/src/saved-view.ts).
export const CONTACT_SEARCH_MAX = 100;
export const CONTACT_SEARCH_DEBOUNCE_MS = 300;
export const CONTACT_SEARCH_PAGE_LIMIT = 20;
export const CONTACT_OPEN_DEALS_LIMIT = 20;
export const CONTACT_RECENT_MESSAGES_LIMIT = 3;
export const QUICK_NOTE_TITLE_MAX = 200;
export const QUICK_NOTE_BODY_MAX = 5000;
export const DEFAULT_VY_NAME = 'Vy';

const DECIMAL_2_RE = /^(\d{1,18})(?:\.(\d{1,2}))?$/;
const QUICK_NOTE_DERIVED_TITLE_MAX = 80;

export interface NormalizedSearchQuery {
  query: string;
  truncated: boolean;
  hasInvalidChar: boolean;
}

/**
 * Strips NUL bytes, trims whitespace, and bounds the search query to CONTACT_SEARCH_MAX Unicode code points
 * so the client never sends an oversized query to `crm.contacts.list`.
 */
export function normalizeContactSearchQuery(raw: string): NormalizedSearchQuery {
  const hasInvalidChar = raw.includes('\u0000');
  const cleaned = raw.replaceAll('\u0000', '').trim();
  const chars = Array.from(cleaned);
  if (chars.length <= CONTACT_SEARCH_MAX) {
    return { query: cleaned, truncated: false, hasInvalidChar };
  }
  return {
    query: chars.slice(0, CONTACT_SEARCH_MAX).join('').trim(),
    truncated: true,
    hasInvalidChar,
  };
}

export function buildContactSearchInput(
  rawQuery: string,
  options?: { cursor?: string; limit?: number },
): Parameters<LudyClient['crm']['contacts']['list']>[0] {
  const { query } = normalizeContactSearchQuery(rawQuery);
  const limit = Math.min(Math.max(1, Math.trunc(options?.limit ?? CONTACT_SEARCH_PAGE_LIMIT)), 100);
  const cursor = options?.cursor?.trim() ? options.cursor.trim() : undefined;

  if (query.length === 0) {
    return {
      sort: { field: 'updated', dir: 'desc' },
      limit,
      ...(cursor ? { cursor } : {}),
    };
  }
  return {
    filters: {
      v: 1,
      all: [{ field: 'search', op: 'contains', value: query }],
    },
    sort: { field: 'name', dir: 'asc' },
    limit,
    ...(cursor ? { cursor } : {}),
  };
}

export interface DebounceTimerPort {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
}

export interface SearchDebouncer {
  schedule(rawQuery: string, onFire: (normalizedQuery: string) => void): void;
  flush(): void;
  cancel(): void;
  pending(): boolean;
}

/**
 * Pure, testable debouncer for contact search typing. Cancels any prior timer on every keystroke,
 * normalizes the query before firing, and supports immediate flush or cancel on org switch / unmount.
 */
export function createSearchDebouncer(
  delayMs: number = CONTACT_SEARCH_DEBOUNCE_MS,
  timers?: DebounceTimerPort,
): SearchDebouncer {
  const setTimer = timers?.setTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const clearTimer = timers?.clearTimeout ?? ((id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id));
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let latestCallback: (() => void) | null = null;

  return {
    schedule(rawQuery, onFire) {
      if (timerId !== null) {
        clearTimer(timerId);
        timerId = null;
      }
      const normalized = normalizeContactSearchQuery(rawQuery).query;
      const run = () => {
        timerId = null;
        latestCallback = null;
        onFire(normalized);
      };
      latestCallback = run;
      if (delayMs <= 0) {
        run();
        return;
      }
      timerId = setTimer(run, delayMs);
    },
    flush() {
      if (timerId !== null) {
        clearTimer(timerId);
        timerId = null;
      }
      const fn = latestCallback;
      latestCallback = null;
      fn?.();
    },
    cancel() {
      if (timerId !== null) {
        clearTimer(timerId);
        timerId = null;
      }
      latestCallback = null;
    },
    pending() {
      return timerId !== null;
    },
  };
}

export function mergeContactPages(pages: readonly ContactPage[]): ContactRecord[] {
  const seen = new Set<string>();
  const merged: ContactRecord[] = [];
  for (const page of pages) {
    for (const item of page.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

/**
 * Exact non-negative decimal-string sum (up to 2 decimal places) using integer BigInt arithmetic.
 * Never converts monetary amounts through JS floating-point `number`.
 */
export function sumDecimalMoneyStrings(amounts: readonly (string | null | undefined)[]): string {
  let totalMinor = 0n;
  for (const raw of amounts) {
    if (!raw) continue;
    const trimmed = raw.trim();
    const match = DECIMAL_2_RE.exec(trimmed);
    if (!match) continue;
    const intPart = match[1] ?? '0';
    const fracPart = (match[2] ?? '').padEnd(2, '0');
    totalMinor += BigInt(intPart) * 100n + BigInt(fracPart);
  }
  const whole = totalMinor / 100n;
  const minor = totalMinor % 100n;
  if (minor === 0n) return whole.toString();
  const frac = minor.toString().padStart(2, '0').replace(/0+$/, '');
  return `${whole.toString()}.${frac}`;
}

export function formatDealAmount(amount: string, currency: string, locale: Locale): string {
  return formatMoney(amount, currency, locale);
}

export function filterOpenDeals(deals: readonly ContactDeal[]): ContactDeal[] {
  return deals.filter((deal) => deal.stageKind === 'open');
}

export function resolveStageName(
  stageId: string,
  stageKind: ContactDeal['stageKind'],
  stages: readonly PipelineStage[],
  locale: Locale,
): string {
  const found = stages.find((stage) => stage.id === stageId);
  if (found?.name) return found.name;
  if (stageKind === 'open') return locale === 'vi' ? 'Đang mở' : 'Open';
  if (stageKind === 'won') return locale === 'vi' ? 'Thắng' : 'Won';
  return locale === 'vi' ? 'Thua' : 'Lost';
}

export function extractLastConversationMessages(
  detail: Pick<ConversationDetail, 'messages'>,
  maxCount: number = CONTACT_RECENT_MESSAGES_LIMIT,
): ConversationMessage[] {
  const limit = Math.max(1, Math.trunc(maxCount));
  const visible = detail.messages.filter((m) => !m.removed && !m.hidden);
  if (visible.length <= limit) return visible;
  return visible.slice(visible.length - limit);
}

export function buildContactsListWebPath(): string {
  return '/contacts';
}

export function buildContactWebPath(contact: Pick<ContactRecord, 'id' | 'kind'>): string | null {
  if (!isValidUuid(contact.id)) return null;
  const base = contact.kind === 'organization' ? '/companies' : '/contacts';
  return `${base}?c=${encodeURIComponent(contact.id)}`;
}

export function isModuleUnavailableError(error: unknown): boolean {
  if (isAuthBlockingError(error) || isStepUpRequired(error) || isMfaRequired(error)) return false;
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (code === 'MODULE_DISABLED' || code === 'MODULE_OFF' || code === 'APP_DISABLED') return true;
  if (status === 404 && /mô-đun|module|chưa bật|disabled/i.test(message)) return true;
  return false;
}

export function isContactForbiddenOrMissing(error: unknown): boolean {
  if (isStepUpRequired(error) || isMfaRequired(error) || isAuthBlockingError(error)) return false;
  const { code, status } = readErrorCodeAndStatus(error);
  if (code === 'PARTY_NOT_FOUND' || code === 'CONTACT_NOT_FOUND' || code === 'NOT_FOUND' || code === 'FORBIDDEN') {
    return true;
  }
  return status === 403 || status === 404;
}

export function isContactsAccessRefusal(error: unknown): boolean {
  return isAuthBlockingError(error) || isContactForbiddenOrMissing(error);
}

export type QuickNoteTargetMode = 'notes' | 'conversation';

export type QuickNoteValidationResult =
  | { ok: true; title: string; body: string }
  | { ok: false; reason: 'empty' | 'invalid-char' | 'title-too-long' | 'body-too-long'; max?: number };

function stripControlCharsForSingleLine(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

export function deriveQuickNoteTitle(
  rawTitle: string | undefined,
  rawBody: string,
  contactName: string,
  locale: Locale,
): string {
  const custom = rawTitle ? stripControlCharsForSingleLine(rawTitle) : '';
  if (custom.length > 0) {
    return Array.from(custom).slice(0, QUICK_NOTE_TITLE_MAX).join('').trim();
  }
  const firstLine =
    rawBody
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => stripControlCharsForSingleLine(line))
      .find((line) => line.length > 0) ?? '';
  if (firstLine.length > 0) {
    const chars = Array.from(firstLine);
    if (chars.length <= QUICK_NOTE_DERIVED_TITLE_MAX) return firstLine;
    return `${chars.slice(0, QUICK_NOTE_DERIVED_TITLE_MAX - 3).join('').trimEnd()}...`;
  }
  const cleanName = stripControlCharsForSingleLine(contactName);
  const prefix = locale === 'vi' ? 'Ghi chú nhanh' : 'Quick note';
  const fallback = cleanName ? `${prefix} - ${cleanName}` : prefix;
  return Array.from(fallback).slice(0, QUICK_NOTE_TITLE_MAX).join('').trim();
}

export function validateQuickNoteInput(input: {
  title?: string;
  body: string;
  contactName: string;
  locale: Locale;
  targetMode: QuickNoteTargetMode;
}): QuickNoteValidationResult {
  const rawTitle = input.title ?? '';
  if (rawTitle.includes('\u0000') || input.body.includes('\u0000')) {
    return { ok: false, reason: 'invalid-char' };
  }
  const trimmedTitle = rawTitle.trim();
  const trimmedBody = input.body.replace(/\r\n?/g, '\n').trim();

  if (input.targetMode === 'conversation') {
    const combined = trimmedTitle && trimmedBody ? `${trimmedTitle}\n${trimmedBody}` : trimmedBody || trimmedTitle;
    if (combined.length === 0) return { ok: false, reason: 'empty' };
    if (combined.length > QUICK_NOTE_BODY_MAX) {
      return { ok: false, reason: 'body-too-long', max: QUICK_NOTE_BODY_MAX };
    }
    return { ok: true, title: '', body: combined };
  }

  if (trimmedTitle.length === 0 && trimmedBody.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  if (trimmedTitle.length > QUICK_NOTE_TITLE_MAX) {
    return { ok: false, reason: 'title-too-long', max: QUICK_NOTE_TITLE_MAX };
  }
  if (trimmedBody.length > QUICK_NOTE_BODY_MAX) {
    return { ok: false, reason: 'body-too-long', max: QUICK_NOTE_BODY_MAX };
  }
  const title = deriveQuickNoteTitle(trimmedTitle, trimmedBody, input.contactName, input.locale);
  if (title.length === 0) return { ok: false, reason: 'empty' };
  return { ok: true, title, body: trimmedBody };
}

export type VySummarySourceKind = 'meeting-brief' | 'note-summary' | 'followup-draft' | 'conversation-draft';

export type VySummaryRequestSource =
  | { kind: 'meeting-brief'; meetingId: string; label: string }
  | { kind: 'note-summary'; noteId: string; label: string }
  | { kind: 'followup-draft'; nextStepId: string; label: string };

export interface VyDraftSummaryContent {
  sourceKind: VySummarySourceKind;
  sourceLabel: string;
  summary: string;
  bullets: string[];
  tainted: true;
}

export type VySummaryAvailability =
  | { available: false; reason: 'ai-off' | 'offline' | 'viewer' | 'paused' | 'budget' | 'forbidden' | 'no-source' }
  | { available: true; requestSource: VySummaryRequestSource | null; liveConversationDraft: VyDraftSummaryContent | null };

/**
 * Determines whether Vy draft summary can be shown or requested for a contact.
 * Strictly fails closed when deployment AI is off (`aiEnabled === false`), offline, or caller is a viewer.
 */
export function resolveVySummaryAvailability(params: {
  aiEnabled: boolean;
  isOffline: boolean;
  role: OrgRole;
  latestMeeting: LinkedMeetingItem | null;
  meetingBriefStatus: MeetingBriefStatus | null;
  latestNote: ContactNoteSummary | null;
  noteVyStatus: NoteVyStatus | null;
  latestConversationDetail: ConversationDetail | null;
  openDeals: readonly ContactDeal[];
  locale: Locale;
}): VySummaryAvailability {
  if (!params.aiEnabled) return { available: false, reason: 'ai-off' };
  if (params.isOffline) return { available: false, reason: 'offline' };
  if (params.role === 'viewer') return { available: false, reason: 'viewer' };

  const liveDraft =
    params.latestConversationDetail?.draft &&
    params.latestConversationDetail.draft.state === 'live' &&
    params.latestConversationDetail.draft.body?.trim()
      ? ({
          sourceKind: 'conversation-draft',
          sourceLabel: params.latestConversationDetail.conversation.channel.displayName,
          summary: params.latestConversationDetail.draft.body.trim(),
          bullets: [],
          tainted: true,
        } satisfies VyDraftSummaryContent)
      : null;

  let requestSource: VySummaryRequestSource | null = null;
  if (params.latestMeeting && params.meetingBriefStatus?.enabled) {
    requestSource = {
      kind: 'meeting-brief',
      meetingId: params.latestMeeting.meetingId,
      label: params.latestMeeting.title,
    };
  } else if (params.latestNote && params.noteVyStatus?.available) {
    requestSource = {
      kind: 'note-summary',
      noteId: params.latestNote.id,
      label: params.latestNote.title,
    };
  } else {
    const dealWithStep = params.openDeals.find((d) => d.followUp !== null);
    if (dealWithStep?.followUp) {
      requestSource = {
        kind: 'followup-draft',
        nextStepId: dealWithStep.followUp.id,
        label: dealWithStep.title,
      };
    }
  }

  if (requestSource || liveDraft) {
    return { available: true, requestSource, liveConversationDraft: liveDraft };
  }

  const noteReason = params.noteVyStatus && !params.noteVyStatus.available ? params.noteVyStatus.reason : null;
  const meetingReason = params.meetingBriefStatus && !params.meetingBriefStatus.enabled ? params.meetingBriefStatus.reason : null;
  const combinedReason = noteReason ?? meetingReason;
  if (combinedReason === 'paused') return { available: false, reason: 'paused' };
  if (combinedReason === 'budget') return { available: false, reason: 'budget' };
  if (combinedReason === 'forbidden') return { available: false, reason: 'forbidden' };
  if (combinedReason === 'off') return { available: false, reason: 'ai-off' };

  return { available: false, reason: 'no-source' };
}

export { isAuthBlockingError, isLikelyNetworkError, isRateLimitedError, isValidUuid, readErrorCodeAndStatus };
