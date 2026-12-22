// SPDX-License-Identifier: AGPL-3.0-only
// Who did the talking in a meeting (#4765; the web page is its only reader today): each speaker's talk time and share of it, turns and longest monologue, worked out in code from the transcript
// lines (speaker label, start and end seconds). Overlapping lines of one speaker are counted once; a line with no text or no length counts for nothing. The questions each speaker asked (#8845) are
// counted from the same lines by the fixed rule of meeting-questions.ts.
import { isQuestion } from './meeting-questions.ts';

// The questions per 10 minutes is only given from this much talk time: under it one question says nothing about how often someone asks (the pace of the speaking-style card has the same floor idea).
export const QUESTION_RATE_MIN_SECONDS = 60;

export interface TalkLine {
  startSeconds: number;
  endSeconds: number;
  speakerLabel: string;
  text: string;
}

export interface SpeakerFigure {
  speaker: string;
  // Seconds this speaker talked. A speaker's lines that overlap are counted once.
  seconds: number;
  // This speaker's part of all talk time, 0 to 1.
  share: number;
  // A turn is a run of consecutive lines by one speaker; another speaker's line (in start order) ends it.
  turns: number;
  // The talk time inside this speaker's longest turn, pauses between its lines left out.
  longestMonologue: number;
  // The lines of this speaker that are questions (meeting-questions.ts), over the lines that count here.
  questions: number;
  // Questions per 10 minutes of this speaker's talk time, to one decimal; null under QUESTION_RATE_MIN_SECONDS of talk time.
  questionsPer10Min: number | null;
}

export interface SpeakerFigures {
  // Most talk first, then by name.
  speakers: SpeakerFigure[];
  totalSeconds: number;
}

type Span = readonly [start: number, end: number];

interface NormalizedLine {
  startSeconds: number;
  endSeconds: number;
  speaker: string;
  text: string;
}

function isWhitespaceControl(code: number): boolean {
  return code === 0x09 || code === 0x0a || code === 0x0b || code === 0x0c || code === 0x0d || code === 0x0085 || code === 0x2028 || code === 0x2029;
}

function isUnsafeUnicodeCodePoint(code: number): boolean {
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
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    (code >= 0x200b && code <= 0x200d) ||
    (code >= 0x2060 && code <= 0x2065) ||
    (code >= 0x206a && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xffa0 ||
    code === 0xfeff ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    (code >= 0x1d173 && code <= 0x1d17a);
  const isTag = code >= 0xe0000 && code <= 0xe007f;
  return isControl || isLoneSurrogate || isBidi || isInvisible || isTag;
}

function cleanSpeakerLabel(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (isWhitespaceControl(code)) {
      out += ' ';
      continue;
    }
    if (!isUnsafeUnicodeCodePoint(code)) {
      out += ch;
    }
  }
  return out.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

function hasVisibleText(value: unknown): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (isWhitespaceControl(code) || isUnsafeUnicodeCodePoint(code)) continue;
    if (ch.trim() !== '') return true;
  }
  return false;
}

function addSpanLength(total: number, from: number, to: number): number {
  if (!(to > from)) return total;
  const length = to - from;
  if (!Number.isFinite(length)) return Number.MAX_VALUE;
  const next = total + length;
  return Number.isFinite(next) ? next : Number.MAX_VALUE;
}

// The length covered by the spans, an overlap counted once.
export function coveredSeconds(spans: readonly Span[]): number {
  if (!Array.isArray(spans) || spans.length === 0) return 0;
  const valid: Span[] = [];
  for (const entry of spans) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const start = entry[0];
    const end = entry[1];
    if (typeof start !== 'number' || typeof end !== 'number') continue;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    valid.push([start, end]);
  }
  if (valid.length === 0) return 0;
  valid.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  let total = 0;
  let from = Number.NEGATIVE_INFINITY;
  let to = Number.NEGATIVE_INFINITY;
  for (const [start, end] of valid) {
    if (start > to) {
      total = addSpanLength(total, from, to);
      from = start;
      to = end;
    } else if (end > to) {
      to = end;
    }
  }
  total = addSpanLength(total, from, to);
  return Number.isFinite(total) && total > 0 ? total : 0;
}

/** The figures of a meeting's lines, or null when no line counts (no transcript, or none with text and a length). */
export function speakerFigures(lines: readonly TalkLine[]): SpeakerFigures | null {
  if (!Array.isArray(lines) || lines.length === 0) return null;
  const ordered: NormalizedLine[] = [];
  for (const raw of lines) {
    if (typeof raw !== 'object' || raw === null) continue;
    const { startSeconds, endSeconds, speakerLabel, text } = raw as Partial<TalkLine>;
    if (typeof startSeconds !== 'number' || typeof endSeconds !== 'number') continue;
    if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) || startSeconds < 0 || endSeconds <= startSeconds) continue;
    const speaker = cleanSpeakerLabel(speakerLabel);
    if (speaker === '' || typeof text !== 'string' || !hasVisibleText(text)) continue;
    ordered.push({ startSeconds: startSeconds === 0 ? 0 : startSeconds, endSeconds, speaker, text });
  }
  if (ordered.length === 0) return null;
  // The same order the transcript is shown in; the sort is stable, so equal starts keep the order they came in.
  ordered.sort((a, b) => (a.startSeconds < b.startSeconds ? -1 : a.startSeconds > b.startSeconds ? 1 : 0));

  const spansBySpeaker = new Map<string, Span[]>();
  const turnsBySpeaker = new Map<string, number>();
  const longestBySpeaker = new Map<string, number>();
  const questionsBySpeaker = new Map<string, number>();
  let run: { speaker: string; spans: Span[] } | null = null;
  const closeRun = () => {
    if (!run) return;
    turnsBySpeaker.set(run.speaker, (turnsBySpeaker.get(run.speaker) ?? 0) + 1);
    longestBySpeaker.set(run.speaker, Math.max(longestBySpeaker.get(run.speaker) ?? 0, coveredSeconds(run.spans)));
    run = null;
  };
  for (const line of ordered) {
    const span: Span = [line.startSeconds, line.endSeconds];
    if (isQuestion(line.text)) questionsBySpeaker.set(line.speaker, (questionsBySpeaker.get(line.speaker) ?? 0) + 1);
    const all = spansBySpeaker.get(line.speaker);
    if (all) all.push(span);
    else spansBySpeaker.set(line.speaker, [span]);
    if (run && run.speaker === line.speaker) {
      run.spans.push(span);
    } else {
      closeRun();
      run = { speaker: line.speaker, spans: [span] };
    }
  }
  closeRun();

  const seconds = new Map<string, number>();
  let rawTotal = 0;
  let maxOwn = 0;
  for (const [speaker, spans] of spansBySpeaker) {
    const own = coveredSeconds(spans);
    if (!Number.isFinite(own) || own <= 0) continue;
    seconds.set(speaker, own);
    rawTotal += own;
    if (own > maxOwn) maxOwn = own;
  }
  if (seconds.size === 0 || maxOwn <= 0) return null;

  const totalIsFinite = Number.isFinite(rawTotal) && rawTotal > 0;
  const totalSeconds = totalIsFinite ? rawTotal : Number.MAX_VALUE;
  const scaledTotal = totalIsFinite ? 0 : [...seconds.values()].reduce((acc, own) => acc + own / maxOwn, 0);
  if (!totalIsFinite && (!Number.isFinite(scaledTotal) || scaledTotal <= 0)) return null;

  const speakers = [...seconds].map(([speaker, own]): SpeakerFigure => {
    const rawShare = totalIsFinite ? own / totalSeconds : own / maxOwn / scaledTotal;
    const share = Number.isFinite(rawShare) && rawShare > 0 ? Math.min(1, rawShare) : 0;
    const questions = questionsBySpeaker.get(speaker) ?? 0;
    let questionsPer10Min: number | null = null;
    if (own >= QUESTION_RATE_MIN_SECONDS && Number.isFinite(own) && totalSeconds > 0 && Number.isFinite(totalSeconds)) {
      const rawRate = (questions / own) * 6000;
      if (Number.isFinite(rawRate) && rawRate >= 0) {
        const rounded = Math.round(rawRate) / 10;
        questionsPer10Min = Number.isFinite(rounded) ? rounded : null;
      }
    }
    return {
      speaker,
      seconds: own,
      share,
      turns: turnsBySpeaker.get(speaker) ?? 0,
      longestMonologue: longestBySpeaker.get(speaker) ?? 0,
      questions,
      questionsPer10Min,
    };
  });
  speakers.sort((a, b) => (b.seconds < a.seconds ? -1 : b.seconds > a.seconds ? 1 : a.speaker < b.speaker ? -1 : a.speaker > b.speaker ? 1 : 0));
  return { speakers, totalSeconds };
}

/**
 * Whole percentages of the shares that add up to 100 (the largest remainders take the missing points), so a list of them never reads 99 or 101. The result has the order of `shares`.
 */
export function wholePercents(shares: readonly number[]): number[] {
  if (!Array.isArray(shares) || shares.length === 0) return [];
  const cleaned: number[] = [];
  let maxShare = 0;
  let rawSum = 0;
  for (let i = 0; i < shares.length; i += 1) {
    const raw = shares[i];
    const safe = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
    cleaned.push(safe);
    if (safe > maxShare) maxShare = safe;
    rawSum += safe;
  }
  if (maxShare <= 0) return cleaned;

  const sumIsFinite = Number.isFinite(rawSum) && rawSum > 0;
  const scaled = sumIsFinite ? cleaned : cleaned.map((s) => s / maxShare);
  const divisor = sumIsFinite ? rawSum : scaled.reduce((acc, s) => acc + s, 0);
  if (!Number.isFinite(divisor) || divisor <= 0) return cleaned.map(() => 0);

  const exact = scaled.map((s) => (s / divisor) * 100);
  const floors = exact.map((e) => (Number.isFinite(e) && e > 0 ? Math.floor(e) : 0));
  let missing = 100 - floors.reduce((a, b) => a + b, 0);

  if (missing > 0) {
    const byRemainder = cleaned
      .map((s, i) => ({ i, active: s > 0, rest: (exact[i] ?? 0) - (floors[i] ?? 0) }))
      .filter((entry) => entry.active)
      .sort((a, b) => b.rest - a.rest || a.i - b.i);
    if (byRemainder.length > 0) {
      let cursor = 0;
      while (missing > 0) {
        const entry = byRemainder[cursor % byRemainder.length];
        if (!entry) break;
        floors[entry.i] = (floors[entry.i] ?? 0) + 1;
        missing -= 1;
        cursor += 1;
      }
    }
  } else if (missing < 0) {
    const bySmallestRemainder = floors
      .map((f, i) => ({ i, floor: f, rest: (exact[i] ?? 0) - f }))
      .filter((entry) => entry.floor > 0)
      .sort((a, b) => a.rest - b.rest || b.i - a.i);
    for (const entry of bySmallestRemainder) {
      if (missing >= 0) break;
      const current = floors[entry.i] ?? 0;
      if (current <= 0) continue;
      const take = Math.min(current, -missing);
      floors[entry.i] = current - take;
      missing += take;
    }
  }

  return floors;
}
