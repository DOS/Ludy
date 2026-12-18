// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for Meeting Detail Chapters, Speaker Analytics & Reader Catch-Up Workbench (#9766):
// chapter span calculation, diacritic-insensitive chapter filtering, timestamped TOC plain-text formatting,
// factual Talk-Time and Speaking-Style sorting and plain-text summaries (zero scoring/judgment),
// Vietnam UTC+7 catch-up urgency classification, and catch-up checklist plain-text formatting
// (sanitizing bidi/control characters and stripping raw UUIDs). Zero AI and zero extra RPCs.
import {
  vietnamToday,
  type CatchUpAnswer,
  type CatchUpYourItem,
  type Chapter,
  type SpeakerFigure,
  type SpeakerStyle,
  type TranscriptSegment,
} from '@ludy/kernel-contract';
import { foldSearchText, scrubIds } from './meeting-series-workbench.ts';
import { copyPlainText } from './open-actions-filters.ts';
import { copyTextWithFallback } from './project-calendar-ics.ts';

export type ChapterWithSpan<C extends Pick<Chapter, 'id' | 'title' | 'startSeconds'> = Chapter> = C & {
  spanSeconds: number | null;
};

export const TALK_TIME_SORTS = ['talkMs', 'questions', 'turns'] as const;
export type TalkTimeSort = (typeof TALK_TIME_SORTS)[number];

export const SPEAKING_STYLE_SORTS = ['wpm', 'fillerShare', 'longestStretch'] as const;
export type SpeakingStyleSort = (typeof SPEAKING_STYLE_SORTS)[number];

export type CatchUpUrgency = 'overdue' | 'today' | 'none';

const RAW_UUID_PATTERN = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;
const ISO_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function stripUnsafeChars(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\t' || ch === '\n' || ch === '\r') {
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

function sanitizeInlineText(value: string | null | undefined): string {
  if (!value) return '';
  const cleaned = stripUnsafeChars(value).replace(RAW_UUID_PATTERN, '');
  return scrubIds(cleaned);
}

/**
 * Copies non-empty plain text using `copyPlainText` when `navigator.clipboard.writeText` is available,
 * falling back to `copyTextWithFallback` only when the Clipboard API is absent.
 */
export async function copyAnalyticsText(text: string): Promise<boolean> {
  if (text === '') return false;
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (clipboard?.writeText) {
    return copyPlainText(text, clipboard);
  }
  return copyTextWithFallback(text);
}

/** Formats seconds as zero-padded `MM:SS` under an hour or `H:MM:SS` from one hour up (YouTube/Drive/Zalo ready). */
function formatTocTimestamp(seconds: number): string {
  const whole = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

/** Computes total duration in seconds from already-loaded transcript segments without issuing an extra RPC. */
export function transcriptDurationSeconds(
  segments: readonly Pick<TranscriptSegment, 'endSeconds' | 'stage'>[],
  stage?: 'published' | 'draft',
): number | null {
  let maxEnd = 0;
  for (const seg of segments) {
    if (stage !== undefined && seg.stage !== stage) continue;
    if (Number.isFinite(seg.endSeconds) && seg.endSeconds > maxEnd) {
      maxEnd = seg.endSeconds;
    }
  }
  return maxEnd > 0 ? maxEnd : null;
}

/**
 * Computes each chapter's duration span (from its start timestamp to the next chapter's start,
 * or to `totalDurationSeconds` for the last chapter when known). Preserves chronological order
 * without mutating the input array.
 */
export function computeChapterSpans<C extends Pick<Chapter, 'id' | 'title' | 'startSeconds'>>(
  chapters: readonly C[],
  totalDurationSeconds?: number | null,
): Array<ChapterWithSpan<C>> {
  const ordered = chapters
    .map((chapter, index) => ({ chapter, index }))
    .sort((a, b) => a.chapter.startSeconds - b.chapter.startSeconds || a.index - b.index)
    .map((entry) => entry.chapter);

  const knownTotal =
    totalDurationSeconds !== undefined &&
    totalDurationSeconds !== null &&
    Number.isFinite(totalDurationSeconds) &&
    totalDurationSeconds > 0
      ? totalDurationSeconds
      : null;

  return ordered.map((chapter, idx) => {
    const next = ordered[idx + 1];
    const end = next ? next.startSeconds : knownTotal;
    if (end === null || !Number.isFinite(chapter.startSeconds)) {
      return { ...chapter, spanSeconds: null };
    }
    const rawSpan = end - chapter.startSeconds;
    const spanSeconds = rawSpan > 0 ? Math.round(rawSpan) : 0;
    return { ...chapter, spanSeconds: spanSeconds > 0 ? spanSeconds : null };
  });
}

/** Formats a chapter span in human-readable localized units (seconds under 1 min, else rounded minutes/hours). */
export function formatChapterSpan(
  spanSeconds: number | null,
  labels: {
    seconds: (seconds: number) => string;
    minutes: (minutes: number) => string;
    hours: (hours: number) => string;
    hoursMinutes: (hours: number, minutes: number) => string;
  },
): string | null {
  if (spanSeconds === null || !Number.isFinite(spanSeconds)) return null;
  const whole = Math.round(spanSeconds);
  if (whole <= 0) return null;
  if (whole < 60) return labels.seconds(whole);
  const totalMinutes = Math.round(whole / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return labels.minutes(minutes);
  return minutes === 0 ? labels.hours(hours) : labels.hoursMinutes(hours, minutes);
}

/** Filters chapters with Vietnamese diacritic-insensitive word matching. Empty queries keep all chapters. */
export function filterChapters<C extends Pick<Chapter, 'title'>>(chapters: readonly C[], query: string): C[] {
  const words = foldSearchText(query)
    .split(' ')
    .filter((word) => word !== '');
  if (words.length === 0) return [...chapters];
  return chapters.filter((chapter) => {
    const hay = foldSearchText(chapter.title);
    return words.every((word) => hay.includes(word));
  });
}

/**
 * Formats visible chapters as timestamped Table of Contents plain text (`00:00 Title (5 phút)`),
 * ready to paste into Zalo, Slack, YouTube, or Drive, stripping bidi/control chars and raw UUIDs.
 */
export function formatChaptersToc(
  chapters: readonly Pick<ChapterWithSpan, 'title' | 'startSeconds' | 'spanSeconds'>[],
  options: {
    formatSpan: (spanSeconds: number | null) => string | null;
  },
): string {
  if (chapters.length === 0) return '';
  const lines: string[] = [];
  for (const chapter of chapters) {
    const title = sanitizeInlineText(chapter.title);
    if (title === '') continue;
    const time = formatTocTimestamp(chapter.startSeconds);
    const span = chapter.spanSeconds !== null ? sanitizeInlineText(options.formatSpan(chapter.spanSeconds)) : '';
    lines.push(span !== '' ? `${time} ${title} (${span})` : `${time} ${title}`);
  }
  return lines.join('\n');
}

/**
 * Deterministically sorts talk-time speaker figures by talk duration, question count, or turn count
 * with stable tie-breaking. Never mutates the input array.
 */
export function sortTalkTimeSpeakers(
  speakers: readonly SpeakerFigure[],
  sortBy: TalkTimeSort,
): SpeakerFigure[] {
  return speakers
    .map((speaker, index) => ({ speaker, index }))
    .sort((a, b) => {
      if (sortBy === 'questions') {
        const byQuestions = b.speaker.questions - a.speaker.questions;
        if (byQuestions !== 0) return byQuestions;
        const bySeconds = b.speaker.seconds - a.speaker.seconds;
        if (bySeconds !== 0) return bySeconds;
        const byTurns = b.speaker.turns - a.speaker.turns;
        if (byTurns !== 0) return byTurns;
      } else if (sortBy === 'turns') {
        const byTurns = b.speaker.turns - a.speaker.turns;
        if (byTurns !== 0) return byTurns;
        const bySeconds = b.speaker.seconds - a.speaker.seconds;
        if (bySeconds !== 0) return bySeconds;
        const byQuestions = b.speaker.questions - a.speaker.questions;
        if (byQuestions !== 0) return byQuestions;
      } else {
        const bySeconds = b.speaker.seconds - a.speaker.seconds;
        if (bySeconds !== 0) return bySeconds;
      }
      const byName = a.speaker.speaker.localeCompare(b.speaker.speaker, 'vi');
      if (byName !== 0) return byName;
      return a.index - b.index;
    })
    .map((entry) => entry.speaker);
}

/**
 * Formats strictly factual talk-time statistics as plain text (zero scoring, zero judgment, zero raw UUIDs).
 */
export function formatTalkTimeSummary(
  speakers: readonly SpeakerFigure[],
  options: {
    percentsBySpeaker: ReadonlyMap<string, number>;
    formatTime: (seconds: number) => string;
    formatRate: (value: number | null) => string;
    labels: {
      title: string;
      speakerFallback: string;
      turns: (count: number) => string;
      longest: (time: string) => string;
      questions: (count: number) => string;
      per10Min: (rate: string) => string;
      factualNote: string;
    };
  },
): string {
  if (speakers.length === 0) return '';
  const { labels } = options;
  const fallbackName = sanitizeInlineText(labels.speakerFallback);
  const rows: string[] = [];
  for (const s of speakers) {
    const name = sanitizeInlineText(s.speaker) || fallbackName;
    if (name === '') continue;
    const pct = options.percentsBySpeaker.get(s.speaker) ?? Math.round(s.share * 100);
    const talkTime = sanitizeInlineText(options.formatTime(s.seconds));
    const turns = sanitizeInlineText(labels.turns(s.turns));
    const longest = sanitizeInlineText(labels.longest(options.formatTime(s.longestMonologue)));
    const questions = sanitizeInlineText(labels.questions(s.questions));
    const ratePart =
      s.questionsPer10Min !== null
        ? ` (${sanitizeInlineText(labels.per10Min(options.formatRate(s.questionsPer10Min)))})`
        : '';
    rows.push(`- ${name}: ${pct}% (${talkTime}), ${turns}, ${longest}, ${questions}${ratePart}`);
  }
  if (rows.length === 0) return '';

  const sections: string[] = [];
  const heading = sanitizeInlineText(labels.title);
  sections.push(heading !== '' ? [heading, ...rows].join('\n') : rows.join('\n'));
  const note = sanitizeInlineText(labels.factualNote);
  if (note !== '') sections.push(note);
  return sections.join('\n\n');
}

/**
 * Deterministically sorts speaking-style speaker figures by WPM (null pace always last),
 * filler word share, or longest uninterrupted stretch, with stable tie-breaking. Never mutates input.
 */
export function sortSpeakingStyleSpeakers(
  speakers: readonly SpeakerStyle[],
  sortBy: SpeakingStyleSort,
): SpeakerStyle[] {
  return speakers
    .map((speaker, index) => ({ speaker, index }))
    .sort((a, b) => {
      if (sortBy === 'fillerShare') {
        const byShare = b.speaker.fillerShare - a.speaker.fillerShare;
        if (byShare !== 0) return byShare;
        const byCount = b.speaker.fillerWords - a.speaker.fillerWords;
        if (byCount !== 0) return byCount;
        const bySeconds = b.speaker.seconds - a.speaker.seconds;
        if (bySeconds !== 0) return bySeconds;
      } else if (sortBy === 'longestStretch') {
        const byStretch = b.speaker.longestStretchSeconds - a.speaker.longestStretchSeconds;
        if (byStretch !== 0) return byStretch;
        const bySeconds = b.speaker.seconds - a.speaker.seconds;
        if (bySeconds !== 0) return bySeconds;
      } else {
        const aWpm = a.speaker.wordsPerMinute;
        const bWpm = b.speaker.wordsPerMinute;
        if (aWpm === null && bWpm !== null) return 1;
        if (aWpm !== null && bWpm === null) return -1;
        if (aWpm !== null && bWpm !== null && bWpm !== aWpm) return bWpm - aWpm;
        const bySeconds = b.speaker.seconds - a.speaker.seconds;
        if (bySeconds !== 0) return bySeconds;
        const byStretch = b.speaker.longestStretchSeconds - a.speaker.longestStretchSeconds;
        if (byStretch !== 0) return byStretch;
      }
      const byName = a.speaker.speaker.localeCompare(b.speaker.speaker, 'vi');
      if (byName !== 0) return byName;
      return a.index - b.index;
    })
    .map((entry) => entry.speaker);
}

/**
 * Formats strictly factual speaking-style statistics as plain text (zero scoring, zero judgment, zero raw UUIDs).
 */
export function formatSpeakingStyleSummary(
  speakers: readonly SpeakerStyle[],
  options: {
    formatPercent: (share: number) => string;
    formatTime: (seconds: number) => string;
    labels: {
      title: string;
      speakerFallback: string;
      pace: (wpm: number) => string;
      paceNone: string;
      fillers: (count: number, pct: string) => string;
      topFillers: (list: string) => string;
      stretch: (time: string) => string;
      factualNote: string;
    };
  },
): string {
  if (speakers.length === 0) return '';
  const { labels } = options;
  const fallbackName = sanitizeInlineText(labels.speakerFallback);
  const rows: string[] = [];
  for (const s of speakers) {
    const name = sanitizeInlineText(s.speaker) || fallbackName;
    if (name === '') continue;
    const pace =
      s.wordsPerMinute === null
        ? sanitizeInlineText(labels.paceNone)
        : sanitizeInlineText(labels.pace(s.wordsPerMinute));
    const fillers = sanitizeInlineText(labels.fillers(s.fillerWords, options.formatPercent(s.fillerShare)));
    const topWords = s.fillerTop
      .map((entry) => {
        const word = sanitizeInlineText(entry.word);
        return word !== '' ? `${word} ×${entry.count}` : '';
      })
      .filter((part) => part !== '');
    const topPart = topWords.length > 0 ? ` (${sanitizeInlineText(labels.topFillers(topWords.join(', ')))})` : '';
    const stretch = sanitizeInlineText(labels.stretch(options.formatTime(s.longestStretchSeconds)));
    rows.push(`- ${name}: ${pace}, ${fillers}${topPart}, ${stretch}`);
  }
  if (rows.length === 0) return '';

  const sections: string[] = [];
  const heading = sanitizeInlineText(labels.title);
  sections.push(heading !== '' ? [heading, ...rows].join('\n') : rows.join('\n'));
  const note = sanitizeInlineText(labels.factualNote);
  if (note !== '') sections.push(note);
  return sections.join('\n\n');
}

/**
 * Classifies a catch-up item's Vietnam UTC+7 due-date urgency (`overdue`, `today`, or `none`)
 * against `todayIso` (defaults to `vietnamToday()`, injectable for deterministic tests).
 */
export function classifyCatchUpUrgency(
  item: Pick<CatchUpYourItem, 'whenDate'>,
  todayIso: string = vietnamToday(),
): CatchUpUrgency {
  const day = item.whenDate?.trim() ?? '';
  const today = todayIso.trim();
  if (!ISO_DAY_PATTERN.test(day) || !ISO_DAY_PATTERN.test(today)) return 'none';
  if (day < today) return 'overdue';
  if (day === today) return 'today';
  return 'none';
}

/**
 * Formats the reader's catch-up checklist as plain text (100% functional with AI off from `yourItems`,
 * optionally appending current-session Vy lines when present and written, clearly labeled,
 * sanitizing bidi/control chars and stripping raw UUIDs).
 */
export function formatCatchUpChecklist(
  items: readonly CatchUpYourItem[],
  options: {
    todayIso?: string | undefined;
    vyAnswer?: CatchUpAnswer | null | undefined;
    labels: {
      title: string;
      yourItemsTitle: string;
      overdue: string;
      today: string;
      duePrefix: string;
      statusAccepted: string;
      statusSuggested: string;
      vyTitle: string;
      vyNote: string;
      citeDecision: (index: number) => string;
      citeItem: string;
    };
  },
): string {
  const { labels } = options;
  const todayIso = options.todayIso ?? vietnamToday();
  const sections: string[] = [];

  const itemLines: string[] = [];
  for (const item of items) {
    const title = sanitizeInlineText(item.title);
    if (title === '') continue;
    const meta: string[] = [];
    const urgency = classifyCatchUpUrgency(item, todayIso);
    if (urgency === 'overdue') {
      const label = sanitizeInlineText(labels.overdue);
      if (label !== '') meta.push(label);
    } else if (urgency === 'today') {
      const label = sanitizeInlineText(labels.today);
      if (label !== '') meta.push(label);
    }
    const due = sanitizeInlineText(item.whenDate ?? item.when);
    if (due !== '') {
      const duePrefix = sanitizeInlineText(labels.duePrefix);
      meta.push(duePrefix !== '' ? `${duePrefix}: ${due}` : due);
    }
    const who = sanitizeInlineText(item.who);
    if (who !== '') meta.push(who);
    const statusLabel = sanitizeInlineText(
      item.status === 'accepted' ? labels.statusAccepted : labels.statusSuggested,
    );
    if (statusLabel !== '') meta.push(statusLabel);
    itemLines.push(meta.length > 0 ? `- [ ] ${title} (${meta.join(' | ')})` : `- [ ] ${title}`);
  }

  if (itemLines.length > 0) {
    const heading = sanitizeInlineText(labels.yourItemsTitle);
    sections.push(heading !== '' ? [`${heading}:`, ...itemLines].join('\n') : itemLines.join('\n'));
  }

  const vy = options.vyAnswer ?? null;
  if (vy !== null && vy.state === 'written' && vy.lines.length > 0) {
    const vyLines: string[] = [];
    for (const line of vy.lines) {
      const text = sanitizeInlineText(line.text);
      if (text === '') continue;
      const citeLabel = sanitizeInlineText(
        line.cite.kind === 'decision' ? labels.citeDecision(line.cite.index) : labels.citeItem,
      );
      vyLines.push(citeLabel !== '' ? `- ${text} (${citeLabel})` : `- ${text}`);
    }
    if (vyLines.length > 0) {
      const vyHeading = sanitizeInlineText(labels.vyTitle);
      const vyNote = sanitizeInlineText(labels.vyNote);
      const block = [
        ...(vyHeading !== '' ? [vyHeading] : []),
        ...(vyNote !== '' ? [vyNote] : []),
        ...vyLines,
      ];
      sections.push(block.join('\n'));
    }
  }

  if (sections.length === 0) return '';
  const title = sanitizeInlineText(labels.title);
  return title !== '' ? [title, ...sections].join('\n\n') : sections.join('\n\n');
}
