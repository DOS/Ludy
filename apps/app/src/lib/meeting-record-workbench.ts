// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for the Live Recording Studio & Scratchpad Workbench (#9719):
// quick-tag timestamp insertion with NOTES_BODY_MAX code-point guard, pre-recording countdown pills,
// start-readiness blocker detection, Vietnamese diacritic-insensitive live transcript filtering,
// and sanitized plain-text copy formatters. Zero RPCs; works 100% with AI off.
import { NOTES_BODY_MAX, WRITTEN_CONSENT_METHODS, type ActionItemView, type LiveLine, type MeetingConsentPolicy, type MeetingResults } from '@ludy/kernel-contract';
import { formatClock, startBlocker } from '@ludy/meeting-recorder';
import { foldWord } from './search-fold.ts';
import { foldSegmentWords, parseSearchTerms } from './transcript-search.ts';

export const SCRATCHPAD_QUICK_TAGS = ['decision', 'action', 'question'] as const;
export type ScratchpadQuickTag = (typeof SCRATCHPAD_QUICK_TAGS)[number];

export const RECORD_STARTING_SOON_WINDOW_MS = 5 * 60_000;
export const RECORD_COUNTDOWN_MAX_WINDOW_MS = 60 * 60_000;

export type RecordUpcomingCountdown =
  | 'in_progress'
  | 'starting_soon'
  | { readonly kind: 'in_minutes'; readonly minutes: number }
  | null;

export type RecordingStartBlocker =
  | 'busy'
  | 'unsupported'
  | 'title'
  | 'uploadFile'
  | 'consentMethod'
  | 'consentAgreed'
  | null;

export interface RecordingStartReadinessInput {
  mode: 'live' | 'upload';
  title: string;
  consentPolicy?: MeetingConsentPolicy | undefined;
  consentMethod: string;
  consentAgreed: boolean;
  unsupported: boolean;
  hasUploadAudioFile: boolean;
  uploadingFile: boolean;
  phase: string;
}

/** True when a server mutation rejected the consent method under an org's strict consent policy (422). */
export function isConsentMethodNotAllowed(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'CONSENT_METHOD_NOT_ALLOWED';
}

export type QuickTagInsertResult =
  | { readonly ok: true; readonly value: string; readonly cursor: number }
  | { readonly ok: false; readonly reason: 'too_long' };

export interface RunningVyNotesSnapshot {
  readonly summary: string;
  readonly decisions: readonly string[];
  readonly items?: readonly Pick<ActionItemView, 'title' | 'who' | 'when' | 'whenDate' | 'stage' | 'status'>[] | undefined;
}

const QUICK_TAG_LABELS: Record<'vi' | 'en', Record<ScratchpadQuickTag, string>> = {
  vi: {
    decision: 'Quyết định',
    action: 'Việc cần làm',
    question: 'Câu hỏi',
  },
  en: {
    decision: 'Decision',
    action: 'Action',
    question: 'Question',
  },
};

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function cleanInlineText(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
}

function cleanMultilineText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\p{Zl}\p{Zp}]/gu, '\n')
    .replace(/\t+/g, ' ')
    .replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, '')
    .trim();
}

function formatLiveClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

function formatDueDay(day: string, locale: 'vi' | 'en'): string {
  const clean = cleanInlineText(day);
  if (locale === 'vi') {
    const match = ISO_DAY_RE.exec(clean);
    if (match) return `${match[3]}/${match[2]}/${match[1]}`;
  }
  return clean;
}

/** Counts Unicode code points (surrogate-pair safe), matching server `NOTES_BODY_MAX` validation. */
export function countCodePoints(text: string): number {
  let count = 0;
  for (const _ch of text) count += 1;
  return count;
}

/** Builds a `[mm:ss]` or `[mm:ss] [Tag]` token for the given elapsed milliseconds and locale. */
export function formatQuickTagToken(
  elapsedMs: number,
  tag: ScratchpadQuickTag | null,
  locale: 'vi' | 'en',
): string {
  const safeMs = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  const stamp = `[${formatClock(safeMs)}]`;
  if (tag === null) return stamp;
  return `${stamp} [${QUICK_TAG_LABELS[locale][tag]}]`;
}

/**
 * Inserts a timestamp (with optional quick tag) cleanly at the cursor/selection while strictly
 * enforcing `maxCodePoints` (`NOTES_BODY_MAX`). Tagged entries start on a fresh line when inserted
 * after non-empty line text. Never silently truncates.
 */
export function insertScratchpadQuickTag(
  text: string,
  options: {
    elapsedMs: number;
    tag?: ScratchpadQuickTag | null | undefined;
    locale: 'vi' | 'en';
    selectionStart?: number | null | undefined;
    selectionEnd?: number | null | undefined;
    maxCodePoints?: number | undefined;
  },
): QuickTagInsertResult {
  const maxCodePoints = options.maxCodePoints ?? NOTES_BODY_MAX;
  const rawStart = options.selectionStart ?? text.length;
  const rawEnd = options.selectionEnd ?? rawStart;
  const start = Math.max(0, Math.min(rawStart, text.length));
  const end = Math.max(0, Math.min(rawEnd, text.length));
  const from = Math.min(start, end);
  const to = Math.max(start, end);
  const before = text.slice(0, from);
  const after = text.slice(to);
  const tag = options.tag ?? null;
  const token = formatQuickTagToken(options.elapsedMs, tag, options.locale);
  const prefix =
    tag !== null
      ? before.length > 0 && !before.endsWith('\n')
        ? '\n'
        : ''
      : before.length > 0 && !/\s$/.test(before)
        ? ' '
        : '';
  const insertion = `${prefix}${token} `;
  const next = `${before}${insertion}${after}`;
  if (countCodePoints(next) > maxCodePoints) {
    return { ok: false, reason: 'too_long' };
  }
  return { ok: true, value: next, cursor: before.length + insertion.length };
}

/** Sanitizes scratchpad notes for plain-text clipboard copy, stripping bidi and control chars. */
export function sanitizeScratchpadForCopy(text: string): string {
  return cleanMultilineText(text);
}

/**
 * Computes a deterministic pre-recording countdown badge for an upcoming calendar event:
 * - `'in_progress'` when `startsAt <= nowMs < endsAt`
 * - `'starting_soon'` when `0 < startsAt - nowMs <= 5m`
 * - `{ kind: 'in_minutes', minutes }` when `5m < startsAt - nowMs <= 60m`
 * - `null` otherwise (already ended, more than 60m away, or invalid/reversed timestamps)
 */
export function formatRecordUpcomingCountdown(
  startsAt: string,
  endsAt: string,
  nowMs: number = Date.now(),
): RecordUpcomingCountdown {
  if (!Number.isFinite(nowMs)) return null;
  const startMs = Date.parse(startsAt);
  const endMs = Date.parse(endsAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  if (nowMs >= endMs) return null;
  if (nowMs >= startMs) return 'in_progress';
  const diffMs = startMs - nowMs;
  if (diffMs <= RECORD_STARTING_SOON_WINDOW_MS) return 'starting_soon';
  if (diffMs <= RECORD_COUNTDOWN_MAX_WINDOW_MS) {
    return { kind: 'in_minutes', minutes: Math.ceil(diffMs / 60_000) };
  }
  return null;
}

/**
 * Mirrors the exact disabled conditions of Start Recording / Upload buttons on `/meetings/record`
 * so the polite readiness hint never disagrees with button disabled state.
 */
export function getRecordingStartBlocker(input: RecordingStartReadinessInput): RecordingStartBlocker {
  if (input.phase !== 'idle' || (input.mode === 'upload' && input.uploadingFile)) return 'busy';
  if (input.mode === 'live' && input.unsupported) return 'unsupported';
  const strict = input.consentPolicy === 'strict';
  const strictMethod = (WRITTEN_CONSENT_METHODS as readonly string[]).includes(input.consentMethod) ? input.consentMethod : '';
  const base = startBlocker({
    title: input.title,
    consentMethod: strict ? strictMethod : 'told_at_start',
    consentAgreed: strict ? input.consentAgreed : true,
  });
  if (base === 'title') return 'title';
  if (input.mode === 'upload' && !input.hasUploadAudioFile) return 'uploadFile';
  if (base === 'consentMethod') return 'consentMethod';
  if (base === 'consentAgreed') return 'consentAgreed';
  return null;
}

function lineMatchesTerms(text: string, trimmedQuery: string, terms: readonly string[]): boolean {
  if (terms.length === 0) {
    return foldWord(text).includes(foldWord(trimmedQuery));
  }
  const words = foldSegmentWords(text);
  if (words.length === 0) return false;
  for (const term of terms) {
    if (!words.some((word) => word.startsWith(term))) return false;
  }
  return true;
}

/** True when a live transcript line matches a Vietnamese diacritic-insensitive keyword query. */
export function matchesLiveLineQuery(line: Pick<LiveLine, 'text'>, query: string): boolean {
  const trimmed = query.trim();
  if (trimmed === '') return true;
  return lineMatchesTerms(line.text, trimmed, parseSearchTerms(trimmed));
}

/** Client-side diacritic-insensitive filter over polled live transcript lines (zero allocation when empty). */
export function filterLiveTranscriptLines<T extends Pick<LiveLine, 'text'>>(
  lines: readonly T[],
  query: string,
): T[] {
  const trimmed = query.trim();
  if (trimmed === '') return lines as T[];
  const terms = parseSearchTerms(trimmed);
  return lines.filter((line) => lineMatchesTerms(line.text, trimmed, terms));
}

/** Formats live transcript preview lines as sanitized plain text `[mm:ss] text` for 1-click copy. */
export function formatLiveTranscriptPlainText(
  lines: readonly Pick<LiveLine, 'startSeconds' | 'text'>[],
): string {
  const out: string[] = [];
  for (const line of lines) {
    const clean = cleanInlineText(line.text);
    if (clean === '') continue;
    out.push(`[${formatLiveClock(line.startSeconds)}] ${clean}`);
  }
  return out.join('\n');
}

/** Extracts running Vy draft notes from cached `meetings.results.get` data without extra RPCs. */
export function extractRunningVyNotes(
  results: Pick<MeetingResults, 'draft' | 'items'> | null | undefined,
): RunningVyNotesSnapshot | null {
  if (!results) return null;
  const summary = results.draft?.summary ?? '';
  const decisions = results.draft?.decisions ?? [];
  const draftItems = results.items.filter((item) => item.stage === 'draft' && item.status !== 'dismissed');
  const hasSummary = cleanMultilineText(summary) !== '';
  const hasDecisions = decisions.some((d) => cleanInlineText(d) !== '');
  const hasItems = draftItems.some((item) => cleanInlineText(item.title) !== '');
  if (!hasSummary && !hasDecisions && !hasItems) return null;
  return { summary, decisions, items: draftItems };
}

/** Formats running Vy draft notes (summary, decisions, draft action items) as sanitized plain text. */
export function formatRunningVyNotesPlainText(
  notes: RunningVyNotesSnapshot | null | undefined,
  locale: 'vi' | 'en' = 'vi',
): string {
  if (!notes) return '';
  const summary = cleanMultilineText(notes.summary);
  const decisions = notes.decisions.map(cleanInlineText).filter((d) => d !== '');
  const duePrefix = locale === 'en' ? 'Due' : 'Hạn';
  const actionLines = (notes.items ?? [])
    .filter((item) => item.stage === 'draft' && item.status !== 'dismissed')
    .flatMap((item) => {
      const title = cleanInlineText(item.title);
      if (title === '') return [];
      const meta: string[] = [];
      const who = cleanInlineText(item.who);
      if (who !== '') meta.push(who);
      const dueRaw = item.whenDate !== null && item.whenDate.trim() !== '' ? formatDueDay(item.whenDate, locale) : cleanInlineText(item.when);
      if (dueRaw !== '') meta.push(`${duePrefix}: ${dueRaw}`);
      return [meta.length > 0 ? `- [ ] ${title} (${meta.join(' | ')})` : `- [ ] ${title}`];
    });

  if (summary === '' && decisions.length === 0 && actionLines.length === 0) return '';

  const header = locale === 'en' ? 'Vy live notes (draft)' : 'Ghi chú trực tiếp của Vy (bản nháp)';
  const sections: string[] = [header];
  if (summary !== '') sections.push(summary);
  if (decisions.length > 0) {
    const heading = locale === 'en' ? 'Decisions:' : 'Quyết định:';
    sections.push([heading, ...decisions.map((d) => `- ${d}`)].join('\n'));
  }
  if (actionLines.length > 0) {
    const heading = locale === 'en' ? 'Action items:' : 'Việc cần làm:';
    sections.push([heading, ...actionLines].join('\n'));
  }
  return sections.join('\n\n');
}
