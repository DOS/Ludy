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

export const ASK_WORKBENCH_SCOPES = ['all', 'meeting', 'customer', 'decisions'] as const;
export type AskWorkbenchScope = (typeof ASK_WORKBENCH_SCOPES)[number];

export const ASK_STARTER_IDS = ['commitments', 'pricing', 'blockers', 'decisions'] as const;
export type AskStarterId = (typeof ASK_STARTER_IDS)[number];

export interface AskStarterSpec {
  readonly id: AskStarterId;
  readonly labelKey: `starters.${AskStarterId}.label`;
  readonly questionKey: `starters.${AskStarterId}.question`;
}

const STARTER_SPEC_MAP: Record<AskStarterId, AskStarterSpec> = {
  commitments: { id: 'commitments', labelKey: 'starters.commitments.label', questionKey: 'starters.commitments.question' },
  pricing: { id: 'pricing', labelKey: 'starters.pricing.label', questionKey: 'starters.pricing.question' },
  blockers: { id: 'blockers', labelKey: 'starters.blockers.label', questionKey: 'starters.blockers.question' },
  decisions: { id: 'decisions', labelKey: 'starters.decisions.label', questionKey: 'starters.decisions.question' },
};

const STARTERS_BY_SCOPE: Record<AskWorkbenchScope, readonly AskStarterSpec[]> = {
  all: [STARTER_SPEC_MAP.commitments, STARTER_SPEC_MAP.pricing, STARTER_SPEC_MAP.blockers, STARTER_SPEC_MAP.decisions],
  meeting: [STARTER_SPEC_MAP.commitments, STARTER_SPEC_MAP.pricing, STARTER_SPEC_MAP.blockers, STARTER_SPEC_MAP.decisions],
  customer: [STARTER_SPEC_MAP.pricing, STARTER_SPEC_MAP.commitments, STARTER_SPEC_MAP.blockers, STARTER_SPEC_MAP.decisions],
  decisions: [STARTER_SPEC_MAP.decisions, STARTER_SPEC_MAP.pricing, STARTER_SPEC_MAP.commitments, STARTER_SPEC_MAP.blockers],
};

const RAW_UUID_PATTERN = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;

function stripUnsafeChars(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\t' || ch === '\n' || ch === '\r' || code === 0x2028 || code === 0x2029) {
      out += ' ';
      continue;
    }
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isBidi =
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    if (!isControl && !isBidi) {
      out += ch;
    }
  }
  return out;
}

/** Removes raw UUIDs, control characters, and bidi overrides, collapsing whitespace to a single plain-text line. */
export function sanitizeAskCopyText(value: string | null | undefined): string {
  if (!value) return '';
  const cleaned = stripUnsafeChars(value).replace(RAW_UUID_PATTERN, '');
  return scrubIds(cleaned);
}

/** Formats seconds as m:ss (or h:mm:ss when >= 1 hour), matching transcript timestamps. */
export function formatAskClock(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

function defaultFormatDate(iso: string): string {
  const trimmed = iso.trim();
  return trimmed.length >= 10 ? trimmed.slice(0, 10) : trimmed;
}

function formatTranscriptCitation(
  source: Pick<MeetingSearchHit, 'meetingTitle' | 'heldAt' | 'startSeconds'>,
  formatDate: (iso: string) => string,
  formatTime: (seconds: number) => string,
): string {
  const title = sanitizeAskCopyText(source.meetingTitle);
  const date = sanitizeAskCopyText(formatDate(source.heldAt));
  const time = sanitizeAskCopyText(formatTime(source.startSeconds));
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
  const date = sanitizeAskCopyText(formatDate(source.heldAt));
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
export function formatAskAnswerCopy(answer: AskAnswer, options: FormatAskAnswerOptions = {}): string {
  if (answer.state !== 'answered' || answer.sentences.length === 0) return '';
  const formatDate = options.formatDate ?? defaultFormatDate;
  const formatTime = options.formatTime ?? formatAskClock;
  const lines: string[] = [];
  const cleanQuestion = sanitizeAskCopyText(options.question);
  if (cleanQuestion !== '') {
    lines.push(cleanQuestion);
  }
  let itemNumber = 0;
  for (const sentence of answer.sentences) {
    const text = sanitizeAskCopyText(sentence.text);
    if (text === '') continue;
    itemNumber += 1;
    const citations: string[] = [];
    for (const place of sentence.sources) {
      const source = answer.sources[place];
      if (!source) continue;
      const citation = formatTranscriptCitation(source, formatDate, formatTime);
      if (citation !== '' && !citations.includes(citation)) {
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
  answer: DecisionAskAnswer,
  options: FormatDecisionAskAnswerOptions = {},
): string {
  if (answer.state !== 'answered' || answer.sentences.length === 0) return '';
  const formatDate = options.formatDate ?? defaultFormatDate;
  const lines: string[] = [];
  const cleanQuestion = sanitizeAskCopyText(options.question);
  if (cleanQuestion !== '') {
    lines.push(cleanQuestion);
  }
  let itemNumber = 0;
  for (const sentence of answer.sentences) {
    const text = sanitizeAskCopyText(sentence.text);
    if (text === '') continue;
    itemNumber += 1;
    const citations: string[] = [];
    for (const place of sentence.sources) {
      const source = answer.sources[place];
      if (!source) continue;
      const citation = formatDecisionCitation(source, formatDate);
      if (citation !== '' && !citations.includes(citation)) {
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
 * readonly textarea with `document.execCommand('copy')`. Returns false when text is empty or both fail.
 */
export async function copyText(text: string, env?: AskCopyEnvironment): Promise<boolean> {
  if (text.trim() === '') return false;
  const clipboard = env ? env.clipboard : typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback when Clipboard API permission is unavailable.
    }
  }
  const doc = env
    ? env.document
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
      doc.body.removeChild(area);
      previousFocus?.focus?.();
    }
  } catch {
    return false;
  }
}

/** Returns the deterministic quick-question starter chip specs for an Ask Workbench scope. */
export function getAskStarters(scope: AskWorkbenchScope): readonly AskStarterSpec[] {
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
export function shouldSubmitAskShortcut(event: AskKeyboardEventLike): boolean {
  if (isImeComposing(event)) return false;
  return event.key === 'Enter' && !event.isComposing && event.keyCode !== 229 && (Boolean(event.ctrlKey) || Boolean(event.metaKey)) && !event.altKey;
}

/** True when bare Escape is pressed outside IME composition while the box has text, errors, or results to clear. */
export function shouldClearAskOnEscape(event: AskKeyboardEventLike, hasContentOrResult: boolean): boolean {
  if (!hasContentOrResult || isImeComposing(event)) return false;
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
export function getAskCharCountState(text: string, max: number = ASK_QUESTION_MAX): AskCharCountState {
  const safeMax = Math.max(1, max);
  const count = text.length;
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
