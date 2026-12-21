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
const ISO_DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Validates a strict Gregorian `YYYY-MM-DD` calendar date via UTC round-trip. */
export function isValidIsoDay(value: string): boolean {
  const match = ISO_DAY_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  probe.setUTCFullYear(year, month - 1, day);
  return (
    Number.isFinite(probe.getTime()) &&
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function finiteNumberOr(value: number | null | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function finiteNonNegative(value: number | null | undefined): number {
  const numeric = finiteNumberOr(value, 0);
  return numeric <= 0 ? 0 : numeric;
}

function finiteNonNegativeOrNull(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value === 0 ? 0 : value;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 100) return 100;
  return Math.round(value);
}

function clampUnitShare(value: number | null | undefined): number {
  const numeric = finiteNumberOr(value, 0);
  if (numeric <= 0) return 0;
  if (numeric >= 1) return 1;
  return numeric;
}

function compareDescMetric(a: number | null | undefined, b: number | null | undefined): number {
  const aVal = finiteNonNegativeOrNull(a);
  const bVal = finiteNonNegativeOrNull(b);
  if (aVal === null && bVal === null) return 0;
  if (aVal === null) return 1;
  if (bVal === null) return -1;
  if (bVal > aVal) return 1;
  if (bVal < aVal) return -1;
  return 0;
}

function cleanUnsafeUnicode(value: string): string {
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
    const isInvisible =
      code === 0x00ad ||
      code === 0x034f ||
      (code >= 0x200b && code <= 0x200d) ||
      (code >= 0x2060 && code <= 0x2064) ||
      code === 0x2800 ||
      code === 0x3164 ||
      code === 0xffa0 ||
      code === 0xfeff ||
      (code >= 0xfff9 && code <= 0xfffb);
    const isTag = code >= 0xe0000 && code <= 0xe007f;
    if (!isControl && !isLoneSurrogate && !isBidi && !isInvisible && !isTag) {
      out += ch;
    }
  }
  return out.normalize('NFC');
}

/** Sanitizes inline plain text by stripping unsafe/invisible Unicode and raw UUIDs, normalizing to NFC, and collapsing whitespace. */
export function sanitizeInlineText(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  const cleaned = cleanUnsafeUnicode(value).replace(RAW_UUID_PATTERN, '');
  return scrubIds(cleaned).replace(/\s+/gu, ' ').trim();
}

/**
 * Copies non-empty plain text using `copyPlainText` when `navigator.clipboard.writeText` is available,
 * falling back to `copyTextWithFallback` when the Clipboard API is absent or rejects.
 */
export async function copyAnalyticsText(text: string): Promise<boolean> {
  if (typeof text !== 'string' || text.trim() === '') return false;
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (clipboard?.writeText) {
    const copied = await copyPlainText(text, clipboard);
    if (copied) return true;
  }
  return copyTextWithFallback(text);
}

/** Formats seconds as zero-padded `MM:SS` under an hour or `H:MM:SS` from one hour up (YouTube/Drive/Zalo ready). */
function formatTocTimestamp(seconds: number): string {
  const whole = Math.floor(finiteNonNegative(seconds));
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
    .map((chapter, index) => ({
      chapter,
      index,
      start: finiteNonNegativeOrNull(chapter.startSeconds),
    }))
    .sort((a, b) => {
      if (a.start === null && b.start === null) return a.index - b.index;
      if (a.start === null) return 1;
      if (b.start === null) return -1;
      if (a.start !== b.start) return a.start - b.start;
      return a.index - b.index;
    });

  const knownTotal =
    totalDurationSeconds !== undefined &&
    totalDurationSeconds !== null &&
    Number.isFinite(totalDurationSeconds) &&
    totalDurationSeconds > 0
      ? totalDurationSeconds
      : null;

  return ordered.map((entry, idx) => {
    if (entry.start === null) {
      return { ...entry.chapter, spanSeconds: null };
    }
    const next = ordered[idx + 1];
    const end = next && next.start !== null ? next.start : knownTotal;
    if (end === null || !Number.isFinite(end)) {
      return { ...entry.chapter, spanSeconds: null };
    }
    const rawSpan = end - entry.start;
    if (!Number.isFinite(rawSpan) || rawSpan <= 0) {
      return { ...entry.chapter, spanSeconds: null };
    }
    const spanSeconds = Math.round(rawSpan);
    return { ...entry.chapter, spanSeconds: Number.isFinite(spanSeconds) && spanSeconds > 0 ? spanSeconds : null };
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
  const words = foldSearchText(cleanUnsafeUnicode(query))
    .split(' ')
    .filter((word) => word !== '');
  if (words.length === 0) return [...chapters];
  return chapters.filter((chapter) => {
    const hay = foldSearchText(cleanUnsafeUnicode(chapter.title));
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
    const validSpan =
      chapter.spanSeconds !== null && Number.isFinite(chapter.spanSeconds) && chapter.spanSeconds > 0
        ? chapter.spanSeconds
        : null;
    const span = validSpan !== null ? sanitizeInlineText(options.formatSpan(validSpan)) : '';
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
    .map((speaker, index) => ({
      speaker,
      index,
      cleanName: typeof speaker.speaker === 'string' ? cleanUnsafeUnicode(speaker.speaker) : '',
    }))
    .sort((a, b) => {
      if (sortBy === 'questions') {
        const byQuestions = compareDescMetric(a.speaker.questions, b.speaker.questions);
        if (byQuestions !== 0) return byQuestions;
        const bySeconds = compareDescMetric(a.speaker.seconds, b.speaker.seconds);
        if (bySeconds !== 0) return bySeconds;
        const byTurns = compareDescMetric(a.speaker.turns, b.speaker.turns);
        if (byTurns !== 0) return byTurns;
      } else if (sortBy === 'turns') {
        const byTurns = compareDescMetric(a.speaker.turns, b.speaker.turns);
        if (byTurns !== 0) return byTurns;
        const bySeconds = compareDescMetric(a.speaker.seconds, b.speaker.seconds);
        if (bySeconds !== 0) return bySeconds;
        const byQuestions = compareDescMetric(a.speaker.questions, b.speaker.questions);
        if (byQuestions !== 0) return byQuestions;
      } else {
        const bySeconds = compareDescMetric(a.speaker.seconds, b.speaker.seconds);
        if (bySeconds !== 0) return bySeconds;
      }
      const byName = a.cleanName.localeCompare(b.cleanName, 'vi');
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
  const nfcPercents = new Map<string, number>();
  const cleanPercents = new Map<string, number>();
  for (const [key, value] of options.percentsBySpeaker) {
    if (!Number.isFinite(value)) continue;
    const nfcKey = key.normalize('NFC');
    if (!nfcPercents.has(nfcKey)) {
      nfcPercents.set(nfcKey, value);
    }
    const cleanKey = cleanUnsafeUnicode(key);
    if (cleanKey !== '' && !cleanPercents.has(cleanKey)) {
      cleanPercents.set(cleanKey, value);
    }
  }
  const rows: string[] = [];
  for (const s of speakers) {
    const name = sanitizeInlineText(s.speaker) || fallbackName;
    if (name === '') continue;
    const rawSpeaker = typeof s.speaker === 'string' ? s.speaker : '';
    const exactPct = options.percentsBySpeaker.get(rawSpeaker);
    const nfcSpeaker = rawSpeaker.normalize('NFC');
    const cleanSpeaker = cleanUnsafeUnicode(rawSpeaker);
    const mappedPct =
      exactPct !== undefined && Number.isFinite(exactPct)
        ? exactPct
        : (nfcPercents.get(nfcSpeaker) ?? cleanPercents.get(cleanSpeaker));
    const pct = clampPercent(
      mappedPct !== undefined && Number.isFinite(mappedPct)
        ? mappedPct
        : finiteNonNegative(s.share) * 100,
    );
    const talkTime = sanitizeInlineText(options.formatTime(finiteNonNegative(s.seconds)));
    const turns = sanitizeInlineText(labels.turns(Math.round(finiteNonNegative(s.turns))));
    const longest = sanitizeInlineText(labels.longest(options.formatTime(finiteNonNegative(s.longestMonologue))));
    const questions = sanitizeInlineText(labels.questions(Math.round(finiteNonNegative(s.questions))));
    const safeRate = finiteNonNegativeOrNull(s.questionsPer10Min);
    const formattedRate = safeRate !== null ? sanitizeInlineText(labels.per10Min(options.formatRate(safeRate))) : '';
    const ratePart = formattedRate !== '' ? ` (${formattedRate})` : '';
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
    .map((speaker, index) => ({
      speaker,
      index,
      cleanName: typeof speaker.speaker === 'string' ? cleanUnsafeUnicode(speaker.speaker) : '',
    }))
    .sort((a, b) => {
      if (sortBy === 'fillerShare') {
        const byShare = compareDescMetric(a.speaker.fillerShare, b.speaker.fillerShare);
        if (byShare !== 0) return byShare;
        const byCount = compareDescMetric(a.speaker.fillerWords, b.speaker.fillerWords);
        if (byCount !== 0) return byCount;
        const bySeconds = compareDescMetric(a.speaker.seconds, b.speaker.seconds);
        if (bySeconds !== 0) return bySeconds;
      } else if (sortBy === 'longestStretch') {
        const byStretch = compareDescMetric(a.speaker.longestStretchSeconds, b.speaker.longestStretchSeconds);
        if (byStretch !== 0) return byStretch;
        const bySeconds = compareDescMetric(a.speaker.seconds, b.speaker.seconds);
        if (bySeconds !== 0) return bySeconds;
      } else {
        const byWpm = compareDescMetric(a.speaker.wordsPerMinute, b.speaker.wordsPerMinute);
        if (byWpm !== 0) return byWpm;
        const bySeconds = compareDescMetric(a.speaker.seconds, b.speaker.seconds);
        if (bySeconds !== 0) return bySeconds;
        const byStretch = compareDescMetric(a.speaker.longestStretchSeconds, b.speaker.longestStretchSeconds);
        if (byStretch !== 0) return byStretch;
      }
      const byName = a.cleanName.localeCompare(b.cleanName, 'vi');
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
    const safeWpm = finiteNonNegativeOrNull(s.wordsPerMinute);
    const pace =
      safeWpm === null
        ? sanitizeInlineText(labels.paceNone)
        : sanitizeInlineText(labels.pace(safeWpm));
    const safeFillerWords = Math.round(finiteNonNegative(s.fillerWords));
    const safeFillerShare = clampUnitShare(s.fillerShare);
    const fillers = sanitizeInlineText(labels.fillers(safeFillerWords, options.formatPercent(safeFillerShare)));
    const topWords = (Array.isArray(s.fillerTop) ? s.fillerTop : [])
      .map((entry) => {
        const word = sanitizeInlineText(entry.word);
        const count = finiteNonNegativeOrNull(entry.count);
        const wholeCount = count !== null ? Math.round(count) : 0;
        return word !== '' && wholeCount > 0 ? `${word} ×${wholeCount}` : '';
      })
      .filter((part) => part !== '');
    const topLabel = topWords.length > 0 ? sanitizeInlineText(labels.topFillers(topWords.join(', '))) : '';
    const topPart = topLabel !== '' ? ` (${topLabel})` : '';
    const stretch = sanitizeInlineText(labels.stretch(options.formatTime(finiteNonNegative(s.longestStretchSeconds))));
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
  const day = sanitizeInlineText(item.whenDate);
  const today = sanitizeInlineText(todayIso);
  if (!isValidIsoDay(day) || !isValidIsoDay(today)) return 'none';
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
    const rawWhenDate = sanitizeInlineText(item.whenDate);
    const validWhenDate = isValidIsoDay(rawWhenDate) ? rawWhenDate : '';
    const rawWhen = sanitizeInlineText(item.when);
    const validWhen = ISO_DAY_PATTERN.test(rawWhen) && !isValidIsoDay(rawWhen) ? '' : rawWhen;
    const due = validWhenDate !== '' ? validWhenDate : validWhen;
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
      let citeLabel = '';
      if (line.cite?.kind === 'decision') {
        const citeIndex = line.cite.index;
        if (typeof citeIndex === 'number' && Number.isInteger(citeIndex) && citeIndex >= 0) {
          citeLabel = sanitizeInlineText(labels.citeDecision(citeIndex));
        }
      } else if (line.cite?.kind === 'item') {
        citeLabel = sanitizeInlineText(labels.citeItem);
      }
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
