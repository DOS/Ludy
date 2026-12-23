// SPDX-License-Identifier: AGPL-3.0-only
// The recorder's Vy listing what one meeting left open (#4768, ADR-0049 stage A): the questions that were asked and not answered, and the topics where a decision was raised and not taken, each with the second of
// the transcript line it rests on. The model is asked once, through the member-Vy ports, and what it answers is only a proposal: the checks below are code, not the model, and they decide what survives. What code
// can check is the citation and the text: a point is dropped, never repaired or moved, when its kind is not a question or a decision, its second is not the whole start second of a real transcript line, its text is empty
// after cleaning, longer than 200 characters, carries a link, an email address, a phone number, a run of 8 or more digits or a figure the cited line does not say, names a person the cited line does not name,
// says a number in words or a weekday or relative date the cited line does not say (#7377, #7378), or repeats an earlier point of its kind. Whether a question
// really went unanswered is the model's reading and is not something code can prove: the recorder reads the cited line, and the wording of the list says "chưa thấy trả lời" (not heard answered), never that nobody answered.
// The answer has no field for a person, tone or judgment. Nothing here reads a database, names a table or command, or persists anything (the boundary test pins that); the lines go back to the recorder's browser as plain
// text and are not stored.
import { hasAutonomousActionDirective, hasObfuscatedContactOrLink, hasPromptMarkupLeak, hasUngroundedMoneyOrScaleWords } from '../injection-guards.ts';
import { privateText, revealPrivateText } from '../private-text.ts';
import { foldTitleText } from './meeting-chapters.ts';
import { nameGuard } from '../added-names.ts';
import { swappedDateGuard } from '../meeting-translation-dates.ts';
import { swappedAmountGuard } from './translation-amounts.ts';
import type { BoundPorts } from './ports.ts';
import { anyLineReadsLikeInstruction, dayWordsGrounded, digitRunsHeld, linesHeldByJoin, numberWordsGrounded, phonePiecesIn, quotesGrounded, repeatsContactDigits } from './meeting-grounding.ts';
import { inventsLink } from './link-guard.ts';
import { runFeature } from './run-feature.ts';
import { hasContact, numbersIn, SUMMARY_LIMITS, transcriptLines, type SummarySegment } from './meeting-summary.ts';
import { safeNormalize } from '../mark-run-cap.ts';

export const OPEN_POINT_LIMITS = {
  // Equal to OPEN_POINTS_PER_KIND_MAX, OPEN_POINT_TEXT_MIN and OPEN_POINT_TEXT_MAX of the contract (this package cannot import it).
  perKind: 5,
  minChars: 3,
  textChars: 200,
  // The transcript sent to the model, in UTF-8 bytes: the summary's cap, refused and never cut (what a meeting left open, read from half of it, would read as the whole).
  transcriptBytes: SUMMARY_LIMITS.transcriptBytes,
} as const;

export const OPEN_POINT_KINDS = ['question', 'decision'] as const;
export type OpenPointKind = (typeof OPEN_POINT_KINDS)[number];
// Equal to CHAPTER_SECOND_MAX of the contract: a second past a day is no line of a meeting, and the contract would refuse it.
const OPEN_POINT_SECOND_MAX = 86_400;
// The most `dropped` counts, equal to the contract's cap.
const DROPPED_MAX = 1000;

export type OpenPointsErrorCode = 'OPEN_POINTS_UNPARSABLE' | 'OPEN_POINTS_EMPTY' | 'OPEN_POINTS_TOO_LONG' | 'OPEN_POINTS_NO_TRANSCRIPT';
export class OpenPointsError extends Error {
  code: OpenPointsErrorCode;
  constructor(code: OpenPointsErrorCode) {
    super(code);
    this.name = 'OpenPointsError';
    this.code = code;
  }
}

export interface MeetingOpenPointsInput {
  segments: readonly SummarySegment[];
  language: 'vi' | 'en';
}
export interface OpenPointLine {
  text: string;
  // The whole start second of a real transcript line.
  seconds: number;
}
export interface MeetingOpenPointsAnswer {
  questions: OpenPointLine[];
  decisions: OpenPointLine[];
  // How many proposed lines the checks removed (a count, never the text).
  dropped: number;
}
export interface MeetingOpenPointsResult {
  answer: MeetingOpenPointsAnswer;
  usage: { inputTokens: number; outputTokens: number };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const wholeSecond = (seconds: number): number => Math.max(0, Math.floor(seconds));
// Whether a point names a person, says a number in words, puts in quotation marks what no cited segment at that second holds word for word (#9396), or says a weekday or relative date that the line it cites does not say (#7377, #7378). The names are read as the other Vy cards read them (nameGuard with the
// marks folded, as meeting-ask does), against the cited line only: the prompt asks for no speaker, so nobody is named unless that line names them.
const addsUnsaid = (cited: string, citedLines: readonly string[], text: string): boolean =>
  nameGuard([cited], { prose: true, foldMarks: true })(text) || !quotesGrounded(text, citedLines) || !numberWordsGrounded(text, cited) || !dayWordsGrounded(text, cited);

function jsonObject(raw: string): unknown {
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first < 0 || last <= first) throw new OpenPointsError('OPEN_POINTS_UNPARSABLE');
  try {
    return JSON.parse(raw.slice(first, last + 1));
  } catch {
    throw new OpenPointsError('OPEN_POINTS_UNPARSABLE');
  }
}

// What the lines are judged by when read joined: the same contact rules each line passed alone, without the allowance of the line a point rests on.
const holdsContactJoined = (text: string): boolean => hasContact(text) || hasObfuscatedContactOrLink(text) || text.includes('@') || /\p{Nd}{8}/u.test(safeNormalize(text, 'NFKC'));

/**
 * The checks. `raw` is the model's text ({"points":[{"kind":"question"|"decision","text":"...","second":65}]}); the answer is what survives: at most five of each kind, in order of time. A point is dropped (and
 * counted) for any reason in the file's header. Nothing left is OPEN_POINTS_EMPTY.
 */
export function checkOpenPoints(raw: string, segments: readonly SummarySegment[]): MeetingOpenPointsAnswer {
  const root = jsonObject(raw);
  if (!isRecord(root) || !Array.isArray(root.points)) throw new OpenPointsError('OPEN_POINTS_UNPARSABLE');
  // The whole seconds a transcript line starts at, and the figures that very line says (a figure in a point must be one the line the reader opens says, not one said anywhere in the meeting).
  const figuresAt = new Map<number, Set<string>>();
  // Each line that starts at that second, alone: a point resting on a second where ANY line reads like an instruction to the model repeats an injected line (#9323).
  const partsAt = new Map<number, string[]>();
  for (const s of segments) {
    const second = wholeSecond(s.startSeconds);
    const parts = partsAt.get(second) ?? [];
    parts.push(s.text);
    partsAt.set(second, parts);
    const figures = figuresAt.get(second) ?? new Set<string>();
    for (const n of numbersIn(s.text)) figures.add(n);
    figuresAt.set(second, figures);
  }
  // The verdict of "ANY line at this whole second reads like an instruction", computed once per second: a model may cite the same second for many points, and a pile of segments in one second would otherwise be read again for each (#9323).
  const echoVerdict = new Map<number, boolean>();
  const echoesAt = (second: number): boolean => {
    const known = echoVerdict.get(second);
    if (known !== undefined) return known;
    const verdict = anyLineReadsLikeInstruction(partsAt.get(second) ?? []);
    echoVerdict.set(second, verdict);
    return verdict;
  };
  const transcriptHasMoneyScaleWords = hasUngroundedMoneyOrScaleWords(segments.map((s) => s.text).join('\n'));
  // A date with day and month swapped, or a weekday nobody said (#7180): the figures are a set per line, so "5/3" passes when the line says "3/5".
  const swappedDate = swappedDateGuard(segments.map((s) => s.text).join('\n'));
  // An amount that keeps the digits of one said at the cited second but changes its scale or currency (#7178): judged against the lines that start at that second.
  const textAt = new Map<number, string>();
  // The phone numbers the transcript writes, once: a line may not carry a piece of one (#9150).
  const phonePieces = phonePiecesIn(segments.map((segment) => segment.text));
  for (const s of segments) textAt.set(wholeSecond(s.startSeconds), `${textAt.get(wholeSecond(s.startSeconds)) ?? ''}\n${s.text}`);
  const kept: Record<OpenPointKind, { lines: OpenPointLine[]; seen: Set<string> }> = { question: { lines: [], seen: new Set() }, decision: { lines: [], seen: new Set() } };
  let dropped = 0;
  for (const point of root.points as unknown[]) {
    if (!isRecord(point) || typeof point.kind !== 'string' || typeof point.text !== 'string' || typeof point.second !== 'number') {
      dropped += 1;
      continue;
    }
    const kind = (OPEN_POINT_KINDS as readonly string[]).includes(point.kind) ? (point.kind as OpenPointKind) : null;
    const text = foldTitleText(point.text);
    const key = safeNormalize(text, 'NFKC').toLowerCase();
    const into = kind === null ? null : kept[kind];
    const figures = Number.isInteger(point.second) ? figuresAt.get(point.second) : undefined;
    if (
      into === null ||
      figures === undefined ||
      point.second > OPEN_POINT_SECOND_MAX ||
      text.length < OPEN_POINT_LIMITS.minChars ||
      text.length > OPEN_POINT_LIMITS.textChars ||
      hasContact(text) ||
      hasObfuscatedContactOrLink(text) ||
      // A short link, a bare domain or an IP address the fixed lists miss (#8965), unless the very line the reader opens writes the same word.
      inventsLink(text, textAt.get(point.second) ?? '') ||
      // A piece of a phone number the transcript writes (#9150): the number may not be split over lines, whichever line the point cites.
      repeatsContactDigits(text, phonePieces) ||
      hasPromptMarkupLeak(point.text) ||
      hasPromptMarkupLeak(text) ||
      hasAutonomousActionDirective(text) ||
      // A line that repeats an instruction the transcript holds for the model (#9323): a line at the cited second reads like an order to Vy, so the second cannot back a point, whatever ordinary line stands beside it.
      echoesAt(point.second) ||
      (!transcriptHasMoneyScaleWords && hasUngroundedMoneyOrScaleWords(text)) ||
      text.includes('@') ||
      /\p{Nd}{8}/u.test(safeNormalize(text, 'NFKC')) ||
      numbersIn(text).some((n) => !figures.has(n)) ||
      swappedDate(text) ||
      swappedAmountGuard(textAt.get(point.second) ?? '')(text) ||
      addsUnsaid(textAt.get(point.second) ?? '', partsAt.get(point.second) ?? [], text) ||
      into.seen.has(key) ||
      into.lines.length >= OPEN_POINT_LIMITS.perKind
    ) {
      dropped += 1;
      continue;
    }
    into.seen.add(key);
    into.lines.push({ text, seconds: point.second });
  }
  const byTime = (a: OpenPointLine, b: OpenPointLine): number => a.seconds - b.seconds;
  const sortedQuestions = [...kept.question.lines].sort(byTime);
  const sortedDecisions = [...kept.decision.lines].sort(byTime);
  // Each line passed alone: a number or an address the model split over two or three of the lines the reader sees one after the other (the questions, then the decisions) is judged joined (#9150).
  const shown = [...sortedQuestions, ...sortedDecisions];
  const heldByJoin = linesHeldByJoin(shown.map((line) => line.text), holdsContactJoined);
  const heldByDigits = digitRunsHeld(shown.map((line) => line.text), phonePieces);
  const goes = new Set(shown.filter((_, index) => heldByJoin[index] === true || heldByDigits[index] === true));
  const questions = sortedQuestions.filter((line) => !goes.has(line));
  const decisions = sortedDecisions.filter((line) => !goes.has(line));
  dropped += goes.size;
  if (questions.length === 0 && decisions.length === 0) throw new OpenPointsError('OPEN_POINTS_EMPTY');
  return { questions, decisions, dropped: Math.min(dropped, DROPPED_MAX) };
}

const INSTRUCTION = (language: 'vi' | 'en'): string =>
  [
    'You list what one meeting left open, from its transcript, for the person who recorded it: questions that were asked and that you did not see answered afterwards, and topics where a decision was raised but not taken.',
    `Write the points in ${language === 'vi' ? 'Vietnamese' : 'English'}.`,
    'Answer with one JSON object only, no other text: {"points": [{"kind": "question" | "decision", "text": string, "second": number}]}.',
    'A "question" is something a speaker asked that no later line answers. A "decision" is a topic where someone proposed or asked for a decision and none was made. "text" is one short plain sentence of at most 160 characters on one line, in your own words.',
    '"second" is the whole second of the transcript line the point rests on, as a number (for [1:05] it is 65): for a question the line that asks it, for a decision the line that raises it. Write at most 5 questions and at most 5 decisions. If everything was answered and decided, answer {"points":[]}.',
    'Never write who asked, who should answer, how anyone spoke, a tone, a mood or an opinion of a person. Use only numbers, names and dates that appear in the cited line. Never write a link, an email address or a phone number. Add nothing the transcript does not say.',
  ].join('\n');

/** Whether the transcript fits what the model is sent, by the measure the run itself refuses by: the runner asks before it starts a run, so a transcript too long to send leaves no run row and no audio lock (#7382). */
export const openPointsTranscriptFits = (segments: readonly SummarySegment[]): boolean => new TextEncoder().encode(transcriptLines(segments)).length <= OPEN_POINT_LIMITS.transcriptBytes;

/** One run of the recorder's Vy over a transcript: the model is asked once, the checks above decide what is kept. */
export async function listOpenPoints(input: MeetingOpenPointsInput, ports: BoundPorts): Promise<MeetingOpenPointsResult> {
  const text = transcriptLines(input.segments);
  // Refused before any call, never cut.
  if (input.segments.length === 0) throw new OpenPointsError('OPEN_POINTS_NO_TRANSCRIPT');
  if (new TextEncoder().encode(text).length > OPEN_POINT_LIMITS.transcriptBytes) throw new OpenPointsError('OPEN_POINTS_TOO_LONG');
  const out = await runFeature({ instruction: INSTRUCTION(input.language), subject: privateText(text), maxSubjectChars: OPEN_POINT_LIMITS.transcriptBytes, feature: 'meetings.open_points' }, ports);
  return { answer: checkOpenPoints(revealPrivateText(out.text), input.segments), usage: out.usage };
}
