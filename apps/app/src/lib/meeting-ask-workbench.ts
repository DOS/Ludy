// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for the Web Meetings Ask Workbench (#9875):
// plain-text answer formatting with inline citations (title, date, [mm:ss]) sanitized via scrubIds,
// clipboard copy with execCommand fallback, scoped quick-question starter chips (AI-on and AI-off),
// IME-safe Ctrl/Cmd+Enter and Escape keyboard predicates, and character-counter thresholds.
// Zero React dependencies, zero network/RPC calls, and zero AI logic.
import {
  ASK_QUESTION_MAX,
  type AskAnswer,
  type DecisionAskAnswer,
  type DecisionRegisterRow,
  type MeetingSearchHit,
} from '@ludy/kernel-contract';
import { isImeComposing, type ImeKeyboardEventLike } from './ime.ts';
import { scrubIds } from './meeting-series-workbench.ts';

export const ASK_BUDGET_LOW_PERCENT = 15;
export const ASK_COPY_FEEDBACK_MS = 4_000;
export const ASK_COUNTER_SHOW_RATIO = 0.75;
export const ASK_COUNTER_WARN_RATIO = 0.9;
export const ASK_CLOCK_MAX_SECONDS = 359_999;

export const ASK_WORKBENCH_SCOPES = Object.freeze(['all', 'meeting', 'customer', 'decisions'] as const);
export type AskWorkbenchScope = (typeof ASK_WORKBENCH_SCOPES)[number];

export const ASK_STARTER_IDS = Object.freeze(['commitments', 'pricing', 'blockers', 'decisions'] as const);
export type AskStarterId = (typeof ASK_STARTER_IDS)[number];

export interface AskStarterSpec {
  readonly id: AskStarterId;
  readonly labelKey: `starters.${AskStarterId}.label`;
  readonly questionKey: `starters.${AskStarterId}.question`;
}

const STARTER_SPEC_MAP: Readonly<Record<AskStarterId, AskStarterSpec>> = Object.freeze({
  commitments: Object.freeze({
    id: 'commitments',
    labelKey: 'starters.commitments.label',
    questionKey: 'starters.commitments.question',
  }),
  pricing: Object.freeze({
    id: 'pricing',
    labelKey: 'starters.pricing.label',
    questionKey: 'starters.pricing.question',
  }),
  blockers: Object.freeze({
    id: 'blockers',
    labelKey: 'starters.blockers.label',
    questionKey: 'starters.blockers.question',
  }),
  decisions: Object.freeze({
    id: 'decisions',
    labelKey: 'starters.decisions.label',
    questionKey: 'starters.decisions.question',
  }),
});

const STARTERS_BY_SCOPE: Readonly<Record<AskWorkbenchScope, readonly AskStarterSpec[]>> = Object.freeze({
  all: Object.freeze([
    STARTER_SPEC_MAP.commitments,
    STARTER_SPEC_MAP.pricing,
    STARTER_SPEC_MAP.blockers,
    STARTER_SPEC_MAP.decisions,
  ]),
  meeting: Object.freeze([
    STARTER_SPEC_MAP.commitments,
    STARTER_SPEC_MAP.pricing,
    STARTER_SPEC_MAP.blockers,
    STARTER_SPEC_MAP.decisions,
  ]),
  customer: Object.freeze([
    STARTER_SPEC_MAP.pricing,
    STARTER_SPEC_MAP.commitments,
    STARTER_SPEC_MAP.blockers,
    STARTER_SPEC_MAP.decisions,
  ]),
  decisions: Object.freeze([
    STARTER_SPEC_MAP.decisions,
    STARTER_SPEC_MAP.pricing,
    STARTER_SPEC_MAP.commitments,
    STARTER_SPEC_MAP.blockers,
  ]),
});

const EMPTY_STARTERS: readonly AskStarterSpec[] = Object.freeze([]);

const RAW_UUID_PATTERN = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;
const ISO_DATE_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:$|[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:[Zz]|[+-](\d{2})(?::?(\d{2}))?)?$)/;

function stripUnsafeChars(value: string): string {
  if (typeof value !== 'string' || value === '') return '';
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      ch === '\t' ||
      ch === '\n' ||
      ch === '\r' ||
      code === 0x000b ||
      code === 0x000c ||
      code === 0x0085 ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      out += ' ';
      continue;
    }
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isLoneSurrogate = code >= 0xd800 && code <= 0xdfff;
    const isBidi =
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    const isZeroWidthOrFormat =
      code === 0x00ad ||
      code === 0x034f ||
      code === 0x115f ||
      code === 0x1160 ||
      (code >= 0x180b && code <= 0x180e) ||
      (code >= 0x200b && code <= 0x200d) ||
      (code >= 0x2060 && code <= 0x2065) ||
      (code >= 0x206a && code <= 0x206f) ||
      code === 0x2800 ||
      code === 0x3164 ||
      code === 0xfeff ||
      code === 0xffa0 ||
      (code >= 0xfff9 && code <= 0xfffb) ||
      (code >= 0x1d173 && code <= 0x1d17a);
    const isUnicodeTag = code >= 0xe0000 && code <= 0xe007f;
    if (!isControl && !isLoneSurrogate && !isBidi && !isZeroWidthOrFormat && !isUnicodeTag) {
      out += ch;
    }
  }
  return out.normalize('NFC');
}

/**
 * Removes raw UUIDs, control characters, bidi overrides, zero-width/format chars, Unicode tags,
 * and lone surrogates, normalizes Vietnamese NFD to NFC, and collapses whitespace to a single plain-text line.
 */
export function sanitizeAskCopyText(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  const cleaned = stripUnsafeChars(value).replace(RAW_UUID_PATTERN, '');
  return scrubIds(cleaned);
}

/** Formats seconds as m:ss (or h:mm:ss when >= 1 hour), clamped to [0, 359_999], matching transcript timestamps. */
export function formatAskClock(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.min(ASK_CLOCK_MAX_SECONDS, Math.max(0, Math.floor(seconds))) : 0;
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth =
    month === 2
      ? isLeap
        ? 29
        : 28
      : month === 4 || month === 6 || month === 9 || month === 11
        ? 30
        : 31;
  return day <= daysInMonth;
}

/** Validates an ISO date/timestamp prefix against real Gregorian month and leap-year lengths, returning YYYY-MM-DD or ''. */
export function defaultFormatDate(iso: string | null | undefined): string {
  if (typeof iso !== 'string') return '';
  const trimmed = iso.trim();
  const match = ISO_DATE_PATTERN.exec(trimmed);
  if (!match) return '';
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidGregorianDate(year, month, day)) return '';
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    if (hour > 23 || minute > 59 || second > 59) return '';
  }
  if (match[7] !== undefined) {
    const tzHour = Number(match[7]);
    const tzMinute = match[8] !== undefined ? Number(match[8]) : 0;
    if (tzHour > 23 || tzMinute > 59) return '';
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function formatTranscriptCitation(
  source: Pick<MeetingSearchHit, 'meetingTitle' | 'heldAt' | 'startSeconds'>,
  formatDate: (iso: string) => string,
  formatTime: (seconds: number) => string,
): string {
  const title = sanitizeAskCopyText(source.meetingTitle);
  const date = typeof source.heldAt === 'string' ? sanitizeAskCopyText(formatDate(source.heldAt)) : '';
  const time =
    typeof source.startSeconds === 'number' && Number.isFinite(source.startSeconds)
      ? sanitizeAskCopyText(formatTime(source.startSeconds))
      : '';
  const prefix = [title, date].filter((part) => part !== '').join(', ');
  if (prefix !== '' && time !== '') return `${prefix} [${time}]`;
  if (prefix !== '') return prefix;
  return time !== '' ? `[${time}]` : '';
}

function formatDecisionCitation(
  source: Pick<DecisionRegisterRow, 'meetingTitle' | 'heldAt'>,
  formatDate: (iso: string) => string,
): string {
  const title = sanitizeAskCopyText(source.meetingTitle);
  const date = typeof source.heldAt === 'string' ? sanitizeAskCopyText(formatDate(source.heldAt)) : '';
  return [title, date].filter((part) => part !== '').join(', ');
}

export interface FormatAskAnswerOptions {
  readonly question?: string | null | undefined;
  readonly formatDate?: ((iso: string) => string) | undefined;
  readonly formatTime?: ((seconds: number) => string) | undefined;
}

/**
 * Formats an answered transcript Q&A result (`AskAnswer`) as plain text with inline citations
 * (`title, date [mm:ss]`) ready to paste into Zalo or email. Returns empty string when unanswered.
 */
export function formatAskAnswerCopy(
  answer: AskAnswer | null | undefined,
  options: FormatAskAnswerOptions | null | undefined = {},
): string {
  if (
    !answer ||
    typeof answer !== 'object' ||
    answer.state !== 'answered' ||
    !Array.isArray(answer.sentences) ||
    answer.sentences.length === 0
  ) {
    return '';
  }
  const safeOptions = options && typeof options === 'object' ? options : {};
  const formatDate = typeof safeOptions.formatDate === 'function' ? safeOptions.formatDate : defaultFormatDate;
  const formatTime = typeof safeOptions.formatTime === 'function' ? safeOptions.formatTime : formatAskClock;
  const sources = Array.isArray(answer.sources) ? answer.sources : [];
  const lines: string[] = [];
  const cleanQuestion = sanitizeAskCopyText(safeOptions.question);
  if (cleanQuestion !== '') {
    lines.push(cleanQuestion);
  }
  let itemNumber = 0;
  for (const sentence of answer.sentences) {
    if (!sentence || typeof sentence !== 'object') continue;
    const text = sanitizeAskCopyText(sentence.text);
    if (text === '') continue;
    itemNumber += 1;
    const citations: string[] = [];
    const seenCitations = new Set<string>();
    const places = Array.isArray(sentence.sources) ? sentence.sources : [];
    for (const place of places) {
      if (!Number.isInteger(place) || place < 0 || place >= sources.length) continue;
      const source = sources[place];
      if (!source || typeof source !== 'object') continue;
      const citation = formatTranscriptCitation(source, formatDate, formatTime);
      if (citation !== '' && !seenCitations.has(citation)) {
        seenCitations.add(citation);
        citations.push(citation);
      }
    }
    const suffix = citations.length > 0 ? ` (${citations.join('; ')})` : '';
    lines.push(`${itemNumber}. ${text}${suffix}`);
  }
  return itemNumber > 0 ? lines.join('\n') : '';
}

export interface FormatDecisionAskAnswerOptions {
  readonly question?: string | null | undefined;
  readonly formatDate?: ((iso: string) => string) | undefined;
}

/**
 * Formats an answered decision-register Q&A result (`DecisionAskAnswer`) as plain text with inline
 * citations (`title, date`) ready to paste into Zalo or email. Returns empty string when unanswered.
 */
export function formatDecisionAskAnswerCopy(
  answer: DecisionAskAnswer | null | undefined,
  options: FormatDecisionAskAnswerOptions | null | undefined = {},
): string {
  if (
    !answer ||
    typeof answer !== 'object' ||
    answer.state !== 'answered' ||
    !Array.isArray(answer.sentences) ||
    answer.sentences.length === 0
  ) {
    return '';
  }
  const safeOptions = options && typeof options === 'object' ? options : {};
  const formatDate = typeof safeOptions.formatDate === 'function' ? safeOptions.formatDate : defaultFormatDate;
  const sources = Array.isArray(answer.sources) ? answer.sources : [];
  const lines: string[] = [];
  const cleanQuestion = sanitizeAskCopyText(safeOptions.question);
  if (cleanQuestion !== '') {
    lines.push(cleanQuestion);
  }
  let itemNumber = 0;
  for (const sentence of answer.sentences) {
    if (!sentence || typeof sentence !== 'object') continue;
    const text = sanitizeAskCopyText(sentence.text);
    if (text === '') continue;
    itemNumber += 1;
    const citations: string[] = [];
    const seenCitations = new Set<string>();
    const places = Array.isArray(sentence.sources) ? sentence.sources : [];
    for (const place of places) {
      if (!Number.isInteger(place) || place < 0 || place >= sources.length) continue;
      const source = sources[place];
      if (!source || typeof source !== 'object') continue;
      const citation = formatDecisionCitation(source, formatDate);
      if (citation !== '' && !seenCitations.has(citation)) {
        seenCitations.add(citation);
        citations.push(citation);
      }
    }
    const suffix = citations.length > 0 ? ` (${citations.join('; ')})` : '';
    lines.push(`${itemNumber}. ${text}${suffix}`);
  }
  return itemNumber > 0 ? lines.join('\n') : '';
}

export interface AskCopyTextareaLike {
  value: string;
  setAttribute(name: string, value: string): void;
  style: { position: string; left: string; top: string };
  focus(): void;
  select(): void;
}

export interface AskCopyDocumentLike {
  activeElement?: { focus?: (() => void) | undefined } | null | undefined;
  createElement(tag: 'textarea'): AskCopyTextareaLike;
  body?: {
    appendChild(node: unknown): unknown;
    removeChild(node: unknown): unknown;
  } | null | undefined;
  execCommand?(command: string): boolean;
}

export interface AskCopyEnvironment {
  readonly clipboard?: { writeText(text: string): Promise<void> } | undefined;
  readonly document?: AskCopyDocumentLike | undefined;
}

/**
 * Copies non-empty plain text using the async Clipboard API first, then falls back to a hidden
 * readonly textarea with `document.execCommand('copy')`. Returns false when text is empty/invisible or both fail.
 */
export async function copyText(
  text: string | null | undefined,
  env?: AskCopyEnvironment | null | undefined,
): Promise<boolean> {
  if (typeof text !== 'string' || stripUnsafeChars(text).trim() === '') return false;
  const hasEnv = Boolean(env && typeof env === 'object');
  const clipboard = hasEnv ? env?.clipboard : typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (typeof clipboard?.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback when Clipboard API permission is unavailable.
    }
  }
  const doc = hasEnv
    ? env?.document
    : typeof document !== 'undefined'
      ? (document as unknown as AskCopyDocumentLike)
      : undefined;
  if (!doc?.body || typeof doc.execCommand !== 'function') return false;
  try {
    const previousFocus = doc.activeElement;
    const area = doc.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    area.style.top = '0';
    doc.body.appendChild(area);
    try {
      area.focus();
      area.select();
      return doc.execCommand('copy') === true;
    } finally {
      try {
        doc.body.removeChild(area);
      } catch {
        // Ignore DOM cleanup errors when the fallback node was already detached.
      }
      try {
        previousFocus?.focus?.();
      } catch {
        // Ignore focus restoration errors on detached or non-focusable elements.
      }
    }
  } catch {
    return false;
  }
}

/** Returns the deterministic quick-question starter chip specs for an Ask Workbench scope. */
export function getAskStarters(scope: AskWorkbenchScope): readonly AskStarterSpec[] {
  if (typeof scope !== 'string' || !Object.hasOwn(STARTERS_BY_SCOPE, scope)) {
    return EMPTY_STARTERS;
  }
  return STARTERS_BY_SCOPE[scope];
}

export interface AskKeyboardEventLike extends ImeKeyboardEventLike {
  readonly key: string;
  readonly ctrlKey?: boolean | undefined;
  readonly metaKey?: boolean | undefined;
  readonly altKey?: boolean | undefined;
  readonly shiftKey?: boolean | undefined;
}

/** True when Ctrl+Enter or Cmd+Enter is pressed outside an active IME composition. */
export function shouldSubmitAskShortcut(event: AskKeyboardEventLike | null | undefined): boolean {
  if (!event || typeof event !== 'object' || isImeComposing(event)) return false;
  return event.key === 'Enter' && (Boolean(event.ctrlKey) || Boolean(event.metaKey)) && !event.altKey;
}

/** True when bare Escape is pressed outside IME composition while the box has text, errors, or results to clear. */
export function shouldClearAskOnEscape(
  event: AskKeyboardEventLike | null | undefined,
  hasContentOrResult: boolean,
): boolean {
  if (!hasContentOrResult || !event || typeof event !== 'object' || isImeComposing(event)) return false;
  return event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
}

export interface AskCharCountState {
  readonly count: number;
  readonly max: number;
  readonly remaining: number;
  readonly visible: boolean;
  readonly nearLimit: boolean;
  readonly atLimit: boolean;
}

/** Computes character-counter visibility and warning thresholds for an Ask textarea. */
export function getAskCharCountState(
  text: string | null | undefined,
  max: number = ASK_QUESTION_MAX,
): AskCharCountState {
  const safeText = typeof text === 'string' ? text : '';
  const safeMax =
    typeof max === 'number' && Number.isFinite(max) && max >= 1
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(max))
      : ASK_QUESTION_MAX;
  const count = safeText.length;
  const remaining = Math.max(0, safeMax - count);
  return {
    count,
    max: safeMax,
    remaining,
    visible: count >= Math.ceil(safeMax * ASK_COUNTER_SHOW_RATIO),
    nearLimit: count >= Math.ceil(safeMax * ASK_COUNTER_WARN_RATIO),
    atLimit: count >= safeMax,
  };
}
