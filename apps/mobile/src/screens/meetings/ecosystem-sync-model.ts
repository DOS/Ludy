// SPDX-License-Identifier: AGPL-3.0-only
// Pure Hermes-safe post-meeting ecosystem sync model (issue #12117):
// deterministic VI/EN Quote & Contract signal detection (AI-off), CRM Deal Update
// validation & sanitizers, CRM Care Activity prefill/payload builders, Project Task
// sync filtering, and SERVER_POLICY-enforced Web handoff URL builders.

import type { LudyClient } from '@ludy/client';
import type { ServerPolicy } from '../../config.ts';
import { buildWebUrl } from '../approvals/format.ts';
import { isValidUuid } from '../conversations/model.ts';
import {
  hasLoneSurrogate,
  isCombiningMarkCodePoint,
  isUnicodeControlOrFormat,
  sanitizeHermesDisplayLine,
} from './hermes-unicode.ts';
import type { MeetingActionItem } from './model.ts';

export type MeetingDealUpdateStatus = Awaited<
  ReturnType<LudyClient['meetings']['dealUpdate']['status']>
>;
export type MeetingDealUpdateAnswer = Awaited<
  ReturnType<LudyClient['meetings']['dealUpdate']['propose']>
>;
export type MeetingDealUpdateConfirmInput = Parameters<
  LudyClient['meetings']['dealUpdate']['confirm']
>[0];
export type MeetingDealUpdateConfirmed = Awaited<
  ReturnType<LudyClient['meetings']['dealUpdate']['confirm']>
>;
export type MeetingCrmActivityCreateInput = Parameters<
  LudyClient['crm']['activities']['create']
>[0];
export type MeetingCrmActivityCreated = Awaited<
  ReturnType<LudyClient['crm']['activities']['create']>
>;
export type MeetingProjectTaskAddInput = Parameters<LudyClient['projects']['addTask']>[0];
export type MeetingProjectTaskAdded = Awaited<ReturnType<LudyClient['projects']['addTask']>>;

export type DealUpdateStatusReason = NonNullable<MeetingDealUpdateStatus['reason']>;
export type DealUpdateAiState = MeetingDealUpdateAnswer['ai'];
export type CrmActivityChannel = NonNullable<MeetingCrmActivityCreateInput['channel']>;
export type CrmActivityOutcome = NonNullable<MeetingCrmActivityCreateInput['outcome']>;

// Contract-mirrored bounds (verified in meetings-ecosystem-sync.test.ts).
export const DEAL_UPDATE_STEP_MAX = 160;
export const DEAL_UPDATE_NOTE_MAX = 500;
export const DEAL_UPDATE_MINUTES_KEY_MAX = 80;
export const DEAL_UPDATE_DUE_ITEM_TITLE_MAX = 200;

export const DEAL_UPDATE_STATUS_REASONS = Object.freeze([
  'off',
  'forbidden',
  'paused',
  'budget',
  'not_recorder',
  'no_crm',
  'no_deal',
  'no_minutes',
  'deal_closed',
] as const);

export const DEAL_UPDATE_AI_STATES = Object.freeze([
  'used',
  'none',
  'off',
  'busy',
  'budget',
  'failed',
] as const);

export const CRM_ACTIVITY_TITLE_MAX = 300;
export const CRM_ACTIVITY_SUMMARY_MAX = 10000;
export const CRM_ACTIVITY_PREFILL_SUMMARY_MAX = 1500;
export const CRM_ACTIVITY_NEXT_STEP_MAX = 300;
export const CRM_ACTIVITY_DURATION_MAX = 1440;

export const CRM_ACTIVITY_CHANNELS = Object.freeze([
  'in_person',
  'phone',
  'video',
  'zalo',
  'other',
] as const);

export const CRM_ACTIVITY_OUTCOMES = Object.freeze([
  'completed',
  'follow_up_needed',
  'rescheduled',
  'no_show',
] as const);

const DEAL_UPDATE_REASON_SET: ReadonlySet<string> = new Set(DEAL_UPDATE_STATUS_REASONS);
const DEAL_UPDATE_AI_STATE_SET: ReadonlySet<string> = new Set(DEAL_UPDATE_AI_STATES);
const CRM_ACTIVITY_CHANNEL_SET: ReadonlySet<string> = new Set(CRM_ACTIVITY_CHANNELS);
const CRM_ACTIVITY_OUTCOME_SET: ReadonlySet<string> = new Set(CRM_ACTIVITY_OUTCOMES);

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMPTZ_RE =
  /^(?!0000-)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-](?:0\d|1[0-5])(?::?[0-5]\d)?)$/i;
const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

const QUOTE_SIGNAL_KEYWORDS = Object.freeze([
  'bao gia',
  'bang gia',
  'chao gia',
  'chiet khau',
  'don gia',
  'quote',
  'quotation',
  'proposal',
  'pricing',
  'price list',
  'estimate',
] as const);

const CONTRACT_SIGNAL_KEYWORDS = Object.freeze([
  'hop dong',
  'phu luc',
  'ky so',
  'ky dien tu',
  'bien ban thoa thuan',
  'thoa thuan',
  'contract',
  'agreement',
  'nda',
  'msa',
  'sow',
  'esign',
  'e-sign',
  'signature',
] as const);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function codePointLength(value: string): number {
  return Array.from(value).length;
}

export function truncateCodePoints(value: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0 || value.length === 0) return '';
  const chars = Array.from(value);
  if (chars.length <= maxCodePoints) return value;
  return chars.slice(0, maxCodePoints).join('');
}

/**
 * Truncates to at most `maxUnits` UTF-16 code units (matching Zod `.max()`) without splitting
 * a surrogate pair at the boundary.
 */
export function truncateUtf16(value: string, maxUnits: number): string {
  if (maxUnits <= 0 || value.length === 0) return '';
  if (value.length <= maxUnits) return value;
  const last = value.charCodeAt(maxUnits - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    return value.slice(0, maxUnits - 1);
  }
  return value.slice(0, maxUnits);
}

/** Validates a Gregorian YYYY-MM-DD calendar date (leap-year aware, Hermes-safe). */
export function isValidCalendarDay(value: string): boolean {
  if (typeof value !== 'string') return false;
  const match = ISO_DAY_RE.exec(value);
  if (!match?.[1] || !match[2] || !match[3]) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && isLeap ? 29 : (MONTH_DAYS[month - 1] ?? 31);
  return day <= maxDay;
}

function isValidMinutesKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.trim() === '' || value.length > DEAL_UPDATE_MINUTES_KEY_MAX) return false;
  if (hasLoneSurrogate(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return false;
    }
  }
  return sanitizeHermesDisplayLine(value).length > 0;
}

function isValidIsoTimestampWithOffset(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return false;
  if (!ISO_TIMESTAMPTZ_RE.test(trimmed)) return false;
  if (!isValidCalendarDay(trimmed.slice(0, 10))) return false;
  const hour = Number(trimmed.slice(11, 13));
  const minute = Number(trimmed.slice(14, 16));
  const second = Number(trimmed.slice(17, 19));
  return hour <= 23 && minute <= 59 && second <= 59;
}

/**
 * Hermes-safe single-line scrubber for deal update and CRM activity titles/next steps.
 */
export function cleanSingleLineText(raw: unknown): string {
  return sanitizeHermesDisplayLine(raw);
}

/**
 * Hermes-safe multi-line sanitizer for CRM care activity summaries:
 * strips NUL, lone surrogates, and non-newline control/format characters while keeping paragraph breaks.
 */
export function sanitizeMultilineSummary(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          if (!isUnicodeControlOrFormat(cp)) {
            out += raw.slice(i, i + 2);
          }
          i += 1;
          continue;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (code === 0x0d) {
      if (i + 1 < raw.length && raw.charCodeAt(i + 1) === 0x0a) {
        continue;
      }
      out += '\n';
      continue;
    }
    if (code === 0x0a || code === 0x2028 || code === 0x2029) {
      out += '\n';
      continue;
    }
    if (code === 0x09) {
      out += ' ';
      continue;
    }
    if (isUnicodeControlOrFormat(code)) {
      continue;
    }
    out += raw[i] ?? '';
  }
  return out
    .normalize('NFC')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Hermes-safe ASCII folding for deterministic Vietnamese/English keyword matching
 * (zero Unicode property escapes, zero lookbehinds).
 */
export function foldCommercialText(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const decomposed = raw.normalize('NFD');
  let out = '';
  for (let i = 0; i < decomposed.length; i += 1) {
    const code = decomposed.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < decomposed.length) {
        const next = decomposed.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1;
        }
      }
      out += ' ';
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += ' ';
      continue;
    }
    if (isCombiningMarkCodePoint(code)) {
      continue;
    }
    if (code === 0x0111 || code === 0x0110) {
      out += 'd';
      continue;
    }
    if (code >= 0x41 && code <= 0x5a) {
      out += String.fromCharCode(code + 32);
      continue;
    }
    if ((code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39) || code === 0x2d) {
      out += decomposed[i] ?? '';
      continue;
    }
    out += ' ';
  }
  return out.replace(/\s+/g, ' ').trim();
}

function isAsciiWordChar(code: number): boolean {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39);
}

function containsBoundedPhrase(foldedHaystack: string, phrase: string): boolean {
  if (foldedHaystack.length === 0 || phrase.length === 0) return false;
  let fromIndex = 0;
  while (fromIndex <= foldedHaystack.length - phrase.length) {
    const idx = foldedHaystack.indexOf(phrase, fromIndex);
    if (idx === -1) return false;
    const beforeOk = idx === 0 || !isAsciiWordChar(foldedHaystack.charCodeAt(idx - 1));
    const afterIdx = idx + phrase.length;
    const afterOk =
      afterIdx >= foldedHaystack.length || !isAsciiWordChar(foldedHaystack.charCodeAt(afterIdx));
    if (beforeOk && afterOk) return true;
    fromIndex = idx + 1;
  }
  return false;
}

export interface MeetingCommercialSignals {
  quote: boolean;
  contract: boolean;
  matchedQuoteKeywords: string[];
  matchedContractKeywords: string[];
}

/**
 * Deterministic 100% AI-off VI/EN detector for Quote and Contract signals from loaded
 * meeting title, summary, decisions, and non-dismissed action items.
 */
export function detectMeetingCommercialSignals(input: {
  title?: string | null;
  summary?: string | null;
  decisions?: readonly string[] | null;
  actionItems?: readonly Pick<MeetingActionItem, 'title' | 'stage' | 'status'>[] | null;
}): MeetingCommercialSignals {
  const parts: string[] = [];
  if (typeof input.title === 'string' && input.title.trim().length > 0) {
    parts.push(input.title);
  }
  if (typeof input.summary === 'string' && input.summary.trim().length > 0) {
    parts.push(input.summary);
  }
  if (Array.isArray(input.decisions)) {
    for (const decision of input.decisions) {
      if (typeof decision === 'string' && decision.trim().length > 0) {
        parts.push(decision);
      }
    }
  }
  if (Array.isArray(input.actionItems)) {
    for (const item of input.actionItems) {
      if (!item || item.stage !== 'published' || item.status === 'dismissed') continue;
      if (typeof item.title === 'string' && item.title.trim().length > 0) {
        parts.push(item.title);
      }
    }
  }

  const folded = foldCommercialText(parts.join(' '));
  if (folded.length === 0) {
    return {
      quote: false,
      contract: false,
      matchedQuoteKeywords: [],
      matchedContractKeywords: [],
    };
  }

  const matchedQuoteKeywords: string[] = [];
  for (const kw of QUOTE_SIGNAL_KEYWORDS) {
    if (containsBoundedPhrase(folded, kw)) {
      matchedQuoteKeywords.push(kw);
    }
  }

  const matchedContractKeywords: string[] = [];
  for (const kw of CONTRACT_SIGNAL_KEYWORDS) {
    if (containsBoundedPhrase(folded, kw)) {
      matchedContractKeywords.push(kw);
    }
  }

  return {
    quote: matchedQuoteKeywords.length > 0,
    contract: matchedContractKeywords.length > 0,
    matchedQuoteKeywords,
    matchedContractKeywords,
  };
}

export type DealUpdateBlockReason =
  | 'offline'
  | 'unavailable'
  | 'empty'
  | 'step-too-long'
  | 'note-too-long'
  | 'need-review'
  | 'need-audience'
  | null;

export interface DealUpdateDraftValidation {
  minutesKey: string | null;
  cleanedStep: string;
  cleanedNote: string;
  stepCount: number;
  noteCount: number;
  stepTooLong: boolean;
  noteTooLong: boolean;
  empty: boolean;
  needsReview: boolean;
  needsAudienceAck: boolean;
  validDueOn: string | null;
  canConfirm: boolean;
  blockReason: DealUpdateBlockReason;
}

/**
 * Evaluates Deal Update form readiness, enforcing:
 * - manual AI-off support when status.available is true,
 * - explicit `reviewed` tick when `fromVy` is true,
 * - explicit `orgVisibleAck` tick when `!status.orgVisible`,
 * - code-point bounds matching the contract.
 */
export function evaluateDealUpdateDraft(input: {
  status: MeetingDealUpdateStatus | null;
  step: string;
  note: string;
  dueOn: string | null;
  proposalKey: string | null;
  fromVy: boolean;
  reviewed: boolean;
  orgVisibleAck: boolean;
  isReadOnly: boolean;
  busy: boolean;
}): DealUpdateDraftValidation {
  const rawMinutesKey = input.proposalKey ?? input.status?.minutesKey ?? null;
  const minutesKey = isValidMinutesKey(rawMinutesKey) ? rawMinutesKey : null;
  const cleanedStep = cleanSingleLineText(input.step);
  const cleanedNote = cleanSingleLineText(input.note);
  const stepCount = codePointLength(cleanedStep);
  const noteCount = codePointLength(cleanedNote);
  const stepTooLong = stepCount > DEAL_UPDATE_STEP_MAX;
  const noteTooLong = noteCount > DEAL_UPDATE_NOTE_MAX;
  const empty = cleanedStep.length === 0 && cleanedNote.length === 0;
  const needsReview = input.fromVy && !input.reviewed;
  const needsAudienceAck = Boolean(input.status && !input.status.orgVisible && !input.orgVisibleAck);
  const validDueOn =
    cleanedStep.length > 0 && input.dueOn !== null && isValidCalendarDay(input.dueOn)
      ? input.dueOn
      : null;

  let blockReason: DealUpdateBlockReason = null;
  if (input.isReadOnly) {
    blockReason = 'offline';
  } else if (!input.status?.available || !input.status.deal || !minutesKey) {
    blockReason = 'unavailable';
  } else if (empty) {
    blockReason = 'empty';
  } else if (stepTooLong) {
    blockReason = 'step-too-long';
  } else if (noteTooLong) {
    blockReason = 'note-too-long';
  } else if (needsReview) {
    blockReason = 'need-review';
  } else if (needsAudienceAck) {
    blockReason = 'need-audience';
  }

  return {
    minutesKey,
    cleanedStep,
    cleanedNote,
    stepCount,
    noteCount,
    stepTooLong,
    noteTooLong,
    empty,
    needsReview,
    needsAudienceAck,
    validDueOn,
    canConfirm: !input.busy && blockReason === null,
    blockReason,
  };
}

export type DealUpdateConfirmBuildError =
  | 'invalid-input'
  | 'empty'
  | 'too-long'
  | 'need-review'
  | 'need-audience';

/**
 * Builds and strictly validates the `meetings.dealUpdate.confirm` payload.
 * Refuses Vy proposals without explicit `reviewed: true` and attendees-only
 * meetings without `orgVisibleAck: true`.
 */
export function buildDealUpdateConfirmPayload(input: {
  meetingId: string;
  dealId: string;
  minutesKey: string;
  step: string;
  note: string;
  dueOn: string | null;
  orgVisible: boolean;
  orgVisibleAck: boolean;
  fromVy: boolean;
  reviewed: boolean;
  idempotencyKey: string;
}): { ok: true; payload: MeetingDealUpdateConfirmInput } | { ok: false; reason: DealUpdateConfirmBuildError } {
  if (
    !isValidUuid(input.meetingId) ||
    !isValidUuid(input.dealId) ||
    !isValidUuid(input.idempotencyKey) ||
    !isValidMinutesKey(input.minutesKey)
  ) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.fromVy && !input.reviewed) {
    return { ok: false, reason: 'need-review' };
  }
  if (!input.orgVisible && !input.orgVisibleAck) {
    return { ok: false, reason: 'need-audience' };
  }

  const cleanedStep = cleanSingleLineText(input.step);
  const cleanedNote = cleanSingleLineText(input.note);
  if (cleanedStep.length === 0 && cleanedNote.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  if (
    codePointLength(cleanedStep) > DEAL_UPDATE_STEP_MAX ||
    codePointLength(cleanedNote) > DEAL_UPDATE_NOTE_MAX
  ) {
    return { ok: false, reason: 'too-long' };
  }

  const validDueOn =
    cleanedStep.length > 0 && input.dueOn !== null && isValidCalendarDay(input.dueOn)
      ? input.dueOn
      : null;

  const payload: MeetingDealUpdateConfirmInput = {
    meetingId: input.meetingId,
    dealId: input.dealId,
    minutesKey: input.minutesKey,
    nextStep: cleanedStep.length > 0 ? { text: cleanedStep, dueOn: validDueOn } : null,
    note: cleanedNote.length > 0 ? cleanedNote : null,
    ...(input.orgVisible ? {} : { orgVisibleAck: true }),
    idempotencyKey: input.idempotencyKey,
  };
  return { ok: true, payload };
}

export function sanitizeDealUpdateStatus(raw: unknown): MeetingDealUpdateStatus | null {
  if (!isRecord(raw)) return null;
  if (!isValidUuid(raw.meetingId)) return null;
  if (
    typeof raw.available !== 'boolean' ||
    typeof raw.enabled !== 'boolean' ||
    typeof raw.orgVisible !== 'boolean'
  ) {
    return null;
  }

  let reason: DealUpdateStatusReason | null = null;
  if (raw.reason !== null && raw.reason !== undefined) {
    if (typeof raw.reason !== 'string' || !DEAL_UPDATE_REASON_SET.has(raw.reason)) return null;
    reason = raw.reason as DealUpdateStatusReason;
  }

  let deal: MeetingDealUpdateStatus['deal'] = null;
  if (raw.deal !== null && raw.deal !== undefined) {
    if (!isRecord(raw.deal)) return null;
    if (!isValidUuid(raw.deal.id)) return null;
    if (typeof raw.deal.title !== 'string' || typeof raw.deal.stage !== 'string') return null;
    deal = {
      id: raw.deal.id,
      title: cleanSingleLineText(raw.deal.title) || raw.deal.title.trim(),
      stage: cleanSingleLineText(raw.deal.stage) || raw.deal.stage.trim(),
    };
  }

  let minutesKey: string | null = null;
  if (raw.minutesKey !== null && raw.minutesKey !== undefined) {
    if (!isValidMinutesKey(raw.minutesKey)) return null;
    minutesKey = raw.minutesKey;
  }

  return {
    meetingId: raw.meetingId,
    available: raw.available,
    enabled: raw.enabled,
    reason,
    deal,
    minutesKey,
    orgVisible: raw.orgVisible,
  };
}

export function sanitizeDealUpdateAnswer(raw: unknown): MeetingDealUpdateAnswer | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.ai !== 'string' || !DEAL_UPDATE_AI_STATE_SET.has(raw.ai)) return null;
  if (
    typeof raw.dropped !== 'number' ||
    !Number.isInteger(raw.dropped) ||
    raw.dropped < 0 ||
    raw.dropped > 100
  ) {
    return null;
  }

  let errorCode: string | null = null;
  if (raw.errorCode !== null && raw.errorCode !== undefined) {
    if (typeof raw.errorCode !== 'string' || !ERROR_CODE_RE.test(raw.errorCode)) return null;
    errorCode = raw.errorCode;
  }

  let dealId: string | null = null;
  if (raw.dealId !== null && raw.dealId !== undefined) {
    if (!isValidUuid(raw.dealId)) return null;
    dealId = raw.dealId;
  }

  let minutesKey: string | null = null;
  if (raw.minutesKey !== null && raw.minutesKey !== undefined) {
    if (!isValidMinutesKey(raw.minutesKey)) return null;
    minutesKey = raw.minutesKey;
  }

  let nextStep: MeetingDealUpdateAnswer['nextStep'] = null;
  if (raw.nextStep !== null && raw.nextStep !== undefined) {
    if (!isRecord(raw.nextStep)) return null;
    if (typeof raw.nextStep.text !== 'string') return null;
    const text = truncateCodePoints(cleanSingleLineText(raw.nextStep.text), DEAL_UPDATE_STEP_MAX);
    const dueOn =
      typeof raw.nextStep.dueOn === 'string' && isValidCalendarDay(raw.nextStep.dueOn)
        ? raw.nextStep.dueOn
        : null;
    const dueItemTitle =
      typeof raw.nextStep.dueItemTitle === 'string'
        ? truncateCodePoints(cleanSingleLineText(raw.nextStep.dueItemTitle), DEAL_UPDATE_DUE_ITEM_TITLE_MAX) || null
        : null;
    if (text.length > 0) {
      nextStep = { text, dueOn, dueItemTitle };
    }
  }

  let note: string | null = null;
  if (raw.note !== null && raw.note !== undefined) {
    if (typeof raw.note !== 'string') return null;
    const cleaned = truncateCodePoints(cleanSingleLineText(raw.note), DEAL_UPDATE_NOTE_MAX);
    note = cleaned.length > 0 ? cleaned : null;
  }

  return {
    ai: raw.ai as DealUpdateAiState,
    errorCode,
    dealId,
    minutesKey,
    nextStep,
    note,
    dropped: raw.dropped,
  };
}

export function sanitizeDealUpdateConfirmed(raw: unknown): MeetingDealUpdateConfirmed | null {
  if (!isRecord(raw)) return null;
  if (!isValidUuid(raw.dealId) || !isValidUuid(raw.taskId)) return null;
  if (typeof raw.noteSaved !== 'boolean') return null;
  if (
    typeof raw.remindersClosed !== 'number' ||
    !Number.isInteger(raw.remindersClosed) ||
    raw.remindersClosed < 0 ||
    raw.remindersClosed > 100
  ) {
    return null;
  }
  return {
    dealId: raw.dealId,
    taskId: raw.taskId,
    noteSaved: raw.noteSaved,
    remindersClosed: raw.remindersClosed,
  };
}

export function isStaleDealUpdateCode(code: string | null | undefined): boolean {
  return code === 'STALE_DEAL_UPDATE';
}

export function isAudienceUnconfirmedCode(code: string | null | undefined): boolean {
  return code === 'DEAL_UPDATE_AUDIENCE_UNCONFIRMED';
}

/** Returns true only when the meeting is explicitly visible to the whole organization. */
export function isMeetingOrgVisible(visibility: string | null | undefined): boolean {
  return visibility === 'org';
}

/**
 * Editing the Deal Update next-step text always clears any Vy-attached due date and source item title
 * (matching Web `meeting-deal-update.tsx`), so rewriting a step never preserves an unrelated deadline.
 */
export function applyDealStepEdit(nextStep: string): {
  step: string;
  dueOn: null;
  dueItemTitle: null;
} {
  return { step: nextStep, dueOn: null, dueItemTitle: null };
}

export interface CrmCareActivityDraft {
  channel: CrmActivityChannel;
  outcome: CrmActivityOutcome;
  title: string;
  summary: string;
  nextStepText: string;
  nextStepDueOn: string;
  createNextStepTask: boolean;
  occurredAt: string | null;
  durationMin: number | null;
}

/**
 * Builds a sanitized, editable CRM Care Activity prefill (`kind: 'meeting'`) from the
 * loaded meeting detail, published summary/decisions, and first non-dismissed action item.
 */
export function buildCrmCareActivityPrefill(input: {
  meetingTitle?: string | null;
  summary?: string | null;
  decisions?: readonly string[] | null;
  actionItems?: readonly Pick<MeetingActionItem, 'title' | 'whenDate' | 'stage' | 'status'>[] | null;
  startedAt?: string | null;
  durationSeconds?: number | null;
  fallbackTitle: string;
}): CrmCareActivityDraft {
  const rawTitle = cleanSingleLineText(input.meetingTitle);
  const title = truncateUtf16(rawTitle || cleanSingleLineText(input.fallbackTitle), CRM_ACTIVITY_TITLE_MAX);

  const summaryParts: string[] = [];
  const cleanedSummary = sanitizeMultilineSummary(input.summary);
  if (cleanedSummary.length > 0) {
    summaryParts.push(cleanedSummary);
  }
  if (Array.isArray(input.decisions)) {
    const cleanDecisions: string[] = [];
    for (const d of input.decisions) {
      const line = cleanSingleLineText(d);
      if (line.length > 0) {
        cleanDecisions.push(`- ${line}`);
      }
      if (cleanDecisions.length >= 3) break;
    }
    if (cleanDecisions.length > 0) {
      summaryParts.push(cleanDecisions.join('\n'));
    }
  }
  const summary = truncateUtf16(summaryParts.join('\n\n'), CRM_ACTIVITY_PREFILL_SUMMARY_MAX);

  let nextStepText = '';
  let nextStepDueOn = '';
  if (Array.isArray(input.actionItems)) {
    for (const item of input.actionItems) {
      if (!item || item.stage !== 'published' || item.status === 'dismissed') continue;
      const itemTitle = cleanSingleLineText(item.title);
      if (itemTitle.length === 0) continue;
      nextStepText = truncateUtf16(itemTitle, CRM_ACTIVITY_NEXT_STEP_MAX);
      if (typeof item.whenDate === 'string' && isValidCalendarDay(item.whenDate)) {
        nextStepDueOn = item.whenDate;
      }
      break;
    }
  }

  const occurredAt = isValidIsoTimestampWithOffset(input.startedAt)
    ? input.startedAt.trim()
    : null;

  let durationMin: number | null = null;
  if (
    typeof input.durationSeconds === 'number' &&
    Number.isFinite(input.durationSeconds) &&
    input.durationSeconds > 0
  ) {
    durationMin = Math.min(CRM_ACTIVITY_DURATION_MAX, Math.max(1, Math.round(input.durationSeconds / 60)));
  }

  return {
    channel: 'video',
    outcome: 'completed',
    title,
    summary,
    nextStepText,
    nextStepDueOn,
    createNextStepTask: false,
    occurredAt,
    durationMin,
  };
}

export type CrmCareActivityBuildError =
  | 'invalid-party'
  | 'invalid-deal'
  | 'need-audience'
  | 'title-empty'
  | 'title-too-long'
  | 'summary-too-long'
  | 'next-step-required'
  | 'next-step-too-long'
  | 'due-invalid';

/**
 * Builds and strictly validates the `crm.activities.create` payload (`kind: 'meeting'`).
 * Enforces explicit `orgVisibleAck` on non-org-visible (attendees-only) meetings before
 * emitting the payload, and produces zero extra keys to match `zCrmActivityCreate` (`z.strictObject`).
 */
export function buildCrmCareActivityPayload(input: {
  partyId: string;
  dealId?: string | null;
  channel?: CrmActivityChannel | null;
  outcome?: CrmActivityOutcome | null;
  title: string;
  summary: string;
  nextStepText: string;
  nextStepDueOn: string;
  createNextStepTask: boolean;
  occurredAt?: string | null;
  durationMin?: number | null;
  orgVisible: boolean;
  orgVisibleAck?: boolean;
}): { ok: true; payload: MeetingCrmActivityCreateInput } | { ok: false; reason: CrmCareActivityBuildError } {
  if (!input.orgVisible && !input.orgVisibleAck) {
    return { ok: false, reason: 'need-audience' };
  }
  if (!isValidUuid(input.partyId)) {
    return { ok: false, reason: 'invalid-party' };
  }
  const hasDeal = input.dealId !== null && input.dealId !== undefined && input.dealId !== '';
  if (hasDeal && !isValidUuid(input.dealId)) {
    return { ok: false, reason: 'invalid-deal' };
  }

  const title = cleanSingleLineText(input.title);
  if (title.length === 0) {
    return { ok: false, reason: 'title-empty' };
  }
  if (title.length > CRM_ACTIVITY_TITLE_MAX) {
    return { ok: false, reason: 'title-too-long' };
  }

  const summary = sanitizeMultilineSummary(input.summary);
  if (summary.length > CRM_ACTIVITY_SUMMARY_MAX) {
    return { ok: false, reason: 'summary-too-long' };
  }

  const nextStepText = cleanSingleLineText(input.nextStepText);
  if (nextStepText.length > CRM_ACTIVITY_NEXT_STEP_MAX) {
    return { ok: false, reason: 'next-step-too-long' };
  }
  if (input.createNextStepTask && nextStepText.length === 0) {
    return { ok: false, reason: 'next-step-required' };
  }

  const trimmedDue = typeof input.nextStepDueOn === 'string' ? input.nextStepDueOn.trim() : '';
  if (trimmedDue.length > 0 && !isValidCalendarDay(trimmedDue)) {
    return { ok: false, reason: 'due-invalid' };
  }

  const channel: CrmActivityChannel | null =
    typeof input.channel === 'string' && CRM_ACTIVITY_CHANNEL_SET.has(input.channel)
      ? input.channel
      : null;
  const outcome: CrmActivityOutcome | null =
    typeof input.outcome === 'string' && CRM_ACTIVITY_OUTCOME_SET.has(input.outcome)
      ? input.outcome
      : null;

  const payload: MeetingCrmActivityCreateInput = {
    partyId: input.partyId,
    kind: 'meeting',
    title,
    summary,
    ...(hasDeal ? { dealId: input.dealId as string } : {}),
    ...(channel ? { channel } : {}),
    ...(outcome ? { outcome } : {}),
    ...(isValidIsoTimestampWithOffset(input.occurredAt)
      ? { occurredAt: input.occurredAt.trim() }
      : {}),
    ...(typeof input.durationMin === 'number' &&
    Number.isInteger(input.durationMin) &&
    input.durationMin >= 0 &&
    input.durationMin <= CRM_ACTIVITY_DURATION_MAX
      ? { durationMin: input.durationMin }
      : {}),
    ...(nextStepText.length > 0 ? { nextStepText } : {}),
    ...(trimmedDue.length > 0 ? { nextStepDueOn: trimmedDue } : {}),
    ...(input.createNextStepTask ? { createNextStepTask: true } : {}),
  };

  return { ok: true, payload };
}

export interface SanitizedCrmActivityCreated {
  id: string;
  partyId: string;
  dealId: string | null;
  title: string;
  linkedTaskId: string | null;
  dealOmitted?: boolean;
}

export function sanitizeCrmActivityCreated(raw: unknown): SanitizedCrmActivityCreated | null {
  if (!isRecord(raw)) return null;
  if (!isValidUuid(raw.id) || !isValidUuid(raw.partyId)) return null;
  if (typeof raw.title !== 'string') return null;
  const dealId = isValidUuid(raw.dealId) ? raw.dealId : null;
  const linkedTaskId = isValidUuid(raw.linkedTaskId) ? raw.linkedTaskId : null;
  return {
    id: raw.id,
    partyId: raw.partyId,
    dealId,
    title: cleanSingleLineText(raw.title) || raw.title.trim(),
    linkedTaskId,
  };
}

export interface SyncableProjectActionItem {
  actionItemId: string;
  taskId: string;
  title: string;
  who: string;
  whenDate: string | null;
}

/**
 * Selects published, accepted action items that already have a created taskId
 * ready to attach to the linked Project via `projects.addTask`.
 */
export function selectSyncableProjectActionItems(
  items: readonly MeetingActionItem[] | null | undefined,
): SyncableProjectActionItem[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const seenTasks = new Set<string>();
  const out: SyncableProjectActionItem[] = [];
  for (const item of items) {
    if (!item || item.stage !== 'published' || item.status !== 'accepted') continue;
    if (!isValidUuid(item.taskId)) continue;
    const key = item.taskId.toLowerCase();
    if (seenTasks.has(key)) continue;
    seenTasks.add(key);
    out.push({
      actionItemId: item.id,
      taskId: item.taskId,
      title: cleanSingleLineText(item.title) || item.title.trim(),
      who: cleanSingleLineText(item.who),
      whenDate:
        typeof item.whenDate === 'string' && isValidCalendarDay(item.whenDate)
          ? item.whenDate
          : null,
    });
  }
  return out;
}

export function buildProjectTaskAddPayload(input: {
  projectId: string;
  taskId: string;
  idempotencyKey: string;
}): { ok: true; payload: MeetingProjectTaskAddInput } | { ok: false; reason: 'invalid-input' } {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.taskId) ||
    !isValidUuid(input.idempotencyKey)
  ) {
    return { ok: false, reason: 'invalid-input' };
  }
  return {
    ok: true,
    payload: {
      projectId: input.projectId,
      taskId: input.taskId,
      idempotencyKey: input.idempotencyKey,
    },
  };
}

export function sanitizeProjectTaskAdded(raw: unknown): MeetingProjectTaskAdded | null {
  if (!isRecord(raw)) return null;
  if (!isValidUuid(raw.projectId) || !isValidUuid(raw.taskId)) return null;
  if (typeof raw.added !== 'boolean') return null;
  return {
    projectId: raw.projectId,
    taskId: raw.taskId,
    added: raw.added,
  };
}

/**
 * Builds the authenticated Web handoff URL for Quotes (`/$slug/deals?deal=<id>` or `/$slug/deals`),
 * strictly enforcing SERVER_POLICY and carrying zero secrets or media tickets.
 */
export function buildDealQuoteWebUrl(
  serverUrl: string,
  orgSlug: string | null,
  dealId: string | null | undefined,
  policy?: ServerPolicy,
): string | null {
  if (dealId !== null && dealId !== undefined && dealId !== '') {
    if (!isValidUuid(dealId)) return null;
    return buildWebUrl(serverUrl, orgSlug, `/deals?deal=${encodeURIComponent(dealId)}`, policy);
  }
  return buildWebUrl(serverUrl, orgSlug, '/deals', policy);
}

/**
 * Builds the authenticated Web handoff URL for Contracts (`/$slug/sign/templates`),
 * strictly enforcing SERVER_POLICY and carrying zero secrets or media tickets.
 */
export function buildContractTemplatesWebUrl(
  serverUrl: string,
  orgSlug: string | null,
  policy?: ServerPolicy,
): string | null {
  return buildWebUrl(serverUrl, orgSlug, '/sign/templates', policy);
}
