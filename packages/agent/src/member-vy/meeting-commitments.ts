// SPDX-License-Identifier: AGPL-3.0-only
// The recorder's Vy listing what each speaker of one meeting said they would do or said was decided (#3954, ADR-0049 stage A): grouped by speaker, each line a commitment or a decision with the
// second of the transcript line it rests on. The model is asked once, through the member-Vy ports, and what it answers is only a proposal: the checks below are code, not the model, and they decide
// what survives. A speaker is whoever the transcript says (the label or attendee name already on its lines), matched exactly and written back as the transcript spells it: the model never names a person.
// A line is dropped, never repaired or moved to someone else, when its speaker is not one of the transcript's, its second is not the whole start second of a real line spoken by that same speaker, its
// kind is not a commitment or a decision, or its text is empty after cleaning, longer than 200 characters, carries a link, an email address, a phone number, a run of 8 or more digits or a figure the
// cited transcript line does not say, names a person the cited line and the speaker's own label do not hold, says a number in words or a weekday or relative date that cited line does not say (#7377, #7378), a commitment that the cited line reads as a refusal, a question, a condition or another speaker's task (#7384, #9320),
// or repeats an earlier line of that speaker. The answer has no field for talk time, tone or any judgment of a person. Nothing here reads a database, names a table or command,
// or persists anything (the boundary test pins that); the lines go back to the recorder's browser as plain text and are not stored.
import {
  hasAutonomousActionDirective,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasUngroundedMoneyOrScaleWords,
} from '../injection-guards.ts';
import { privateText, revealPrivateText } from '../private-text.ts';
import { foldTitleText } from './meeting-chapters.ts';
import { nameGuard } from '../added-names.ts';
import { swappedDateGuard } from '../meeting-translation-dates.ts';
import { swappedAmountGuard } from './translation-amounts.ts';
import { negationFlippedAgainst } from '../translation-negation.ts';
import { commitmentNotTheirs, selfKinOf, type SelfKin } from './commitment-ownership.ts';
import type { BoundPorts } from './ports.ts';
import { anyLineReadsLikeInstruction, dayWordsGrounded, digitRunsHeld, linesHeldByJoin, numberWordsGrounded, phonePiecesIn, quotesGrounded, repeatsContactDigits } from './meeting-grounding.ts';
import { inventsLink } from './link-guard.ts';
import { runFeature } from './run-feature.ts';
import { hasContact, numbersIn, SUMMARY_LIMITS, transcriptLines, type SummarySegment } from './meeting-summary.ts';
import { safeNormalize } from '../mark-run-cap.ts';

export const COMMITMENT_LIMITS = {
  // Equal to COMMITMENT_SPEAKERS_MAX, COMMITMENT_LINES_MAX and COMMITMENT_TEXT_MAX of the contract (this package cannot import it).
  speakers: 20,
  linesPerSpeaker: 5,
  minChars: 3,
  textChars: 200,
  // The transcript sent to the model, in UTF-8 bytes: the summary's cap, refused and never cut (what each person said, from half a meeting, would read as the whole).
  transcriptBytes: SUMMARY_LIMITS.transcriptBytes,
} as const;

export const COMMITMENT_KINDS = ['commitment', 'decision'] as const;
// Equal to CHAPTER_SECOND_MAX of the contract: a second past a day is no line of a meeting, and the contract would refuse it.
const COMMITMENT_SECOND_MAX = 86_400;
// The most `dropped` counts, equal to the contract's cap: a degenerate answer cannot push the count past what the contract accepts.
const DROPPED_MAX = 1000;
export type CommitmentKind = (typeof COMMITMENT_KINDS)[number];

export type CommitmentsErrorCode = 'COMMITMENTS_UNPARSABLE' | 'COMMITMENTS_EMPTY' | 'COMMITMENTS_TOO_LONG' | 'COMMITMENTS_NO_TRANSCRIPT';
export class CommitmentsError extends Error {
  code: CommitmentsErrorCode;
  constructor(code: CommitmentsErrorCode) {
    super(code);
    this.name = 'CommitmentsError';
    this.code = code;
  }
}

export interface MeetingCommitmentsInput {
  segments: readonly SummarySegment[];
  language: 'vi' | 'en';
}
export interface CommitmentLine {
  kind: CommitmentKind;
  text: string;
  // The whole start second of a real transcript line spoken by this speaker.
  seconds: number;
}
export interface SpeakerCommitments {
  // The speaker as the transcript spells it, never the model's spelling.
  label: string;
  lines: CommitmentLine[];
}
export interface MeetingCommitmentsAnswer {
  // The speakers that have a line left, in the order they first speak, each line in order of time.
  speakers: SpeakerCommitments[];
  // How many proposed lines the checks removed (a count, never the text).
  dropped: number;
}
export interface MeetingCommitmentsResult {
  answer: MeetingCommitmentsAnswer;
  usage: { inputTokens: number; outputTokens: number };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const wholeSecond = (seconds: number): number => Math.max(0, Math.floor(seconds));
// Whether a line of text names a person, puts in quotation marks what no cited segment of the speaker holds word for word (#9396), says a number in words or says a weekday or relative date that the line it cites (the speaker's own words at that second) does not say. A name is read with the checks
// of the other Vy cards (nameGuard with the marks folded, as meeting-ask does), against that line and the speaker's own label; the quotation, number-word and day-word checks are the shared ones of meeting-grounding.
const addsUnsaid = (cited: string, citedLines: readonly string[], label: string, text: string): boolean =>
  nameGuard([cited, label], { prose: true, foldMarks: true })(text) || !quotesGrounded(text, citedLines) || !numberWordsGrounded(text, cited) || !dayWordsGrounded(text, cited);
// A label as the transcript text writes it (transcriptLines folds spaces and keeps 80 characters): the form a speaker is matched in.
const labelOf = (value: string): string => value.replace(/\s+/g, ' ').trim().slice(0, 80);
// A speaker as one person, whatever the hidden characters and the case of the label: NFKC, format and control characters and every default-ignorable code point (the Hangul and Braille fillers, the combining grapheme joiner, the variation
// selectors, U+180B to U+180F) dropped, lower case. A label that folds to nothing is no speaker (it reads as every speaker, and its own lines read as every speaker's).
const foldedLabel = (value: string): string =>
  safeNormalize(labelOf(value), 'NFKC')
    .replace(/[\p{Cf}\p{Cc}\p{Default_Ignorable_Code_Point}\u2800]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();

function jsonObject(raw: string): unknown {
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first < 0 || last <= first) throw new CommitmentsError('COMMITMENTS_UNPARSABLE');
  try {
    return JSON.parse(raw.slice(first, last + 1));
  } catch {
    throw new CommitmentsError('COMMITMENTS_UNPARSABLE');
  }
}

// What the lines are judged by when read joined: the same contact rules each line passed alone, without the allowance of the line a commitment rests on.
const holdsContactJoined = (text: string): boolean => hasContact(text) || hasObfuscatedContactOrLink(text) || text.includes('@') || /\p{Nd}{8}/u.test(safeNormalize(text, 'NFKC'));

/**
 * The checks. `raw` is the model's text; the answer is what survives: the speakers the transcript has, in the order they first speak, each with at most five lines in order of time. A line is dropped
 * (and counted) for any reason in the file's header. Nothing left is COMMITMENTS_EMPTY.
 */
export function checkCommitments(raw: string, segments: readonly SummarySegment[]): MeetingCommitmentsAnswer {
  const root = jsonObject(raw);
  if (!isRecord(root) || !Array.isArray(root.speakers)) throw new CommitmentsError('COMMITMENTS_UNPARSABLE');
  // Who speaks which whole second, and the order speakers first appear in. A speaker's lines are only those that rest on a second this very speaker has, and a figure in a line must be one that
  // very transcript line says (the line the reader opens), not one said anywhere in the meeting.
  const secondsOf = new Map<string, Map<number, Set<string>>>();
  // The words that very line says, for the polarity check (#7179), and each segment of that speaker at that second alone, so a quotation cannot stitch across two segments (#9396).
  const wordsOf = new Map<string, Map<number, string>>();
  const partsOfLabel = new Map<string, Map<number, string[]>>();
  // Each line a speaker says at that second, alone: a commitment resting on a second where ANY line reads like an instruction to the model repeats an injected line (#9323). The lines of EVERY speaker at the cited second are read
  // (the injected line may be under another label, or under the cited label written with a hidden character, and the model sees all of them at that moment), and the lines of the SAME speaker at the second before and after
  // (a label compared by its folded key, so a variant of the cited label is the same speaker): the adjacent second of another speaker is not read, a misfire of the detector on someone else's line would otherwise take too many honest commitments.
  const partsAt = new Map<number, string[]>();
  const partsOfKey = new Map<string, Map<number, string[]>>();
  for (const s of segments) {
    const label = labelOf(s.speakerLabel);
    const atSecond = partsAt.get(wholeSecond(s.startSeconds)) ?? [];
    atSecond.push(s.text);
    partsAt.set(wholeSecond(s.startSeconds), atSecond);
    const key = foldedLabel(s.speakerLabel);
    const byKey = partsOfKey.get(key) ?? new Map<number, string[]>();
    const ofKey = byKey.get(wholeSecond(s.startSeconds)) ?? [];
    ofKey.push(s.text);
    byKey.set(wholeSecond(s.startSeconds), ofKey);
    partsOfKey.set(key, byKey);
    if (label === '') continue;
    const bySecond = secondsOf.get(label) ?? new Map<number, Set<string>>();
    const second = wholeSecond(s.startSeconds);
    const figures = bySecond.get(second) ?? new Set<string>();
    for (const n of numbersIn(s.text)) figures.add(n);
    bySecond.set(second, figures);
    secondsOf.set(label, bySecond);
    const said = wordsOf.get(label) ?? new Map<number, string>();
    said.set(second, [said.get(second), s.text].filter((part) => part !== undefined).join(' '));
    wordsOf.set(label, said);
    const labelParts = partsOfLabel.get(label) ?? new Map<number, string[]>();
    const atSecondParts = labelParts.get(second) ?? [];
    atSecondParts.push(s.text);
    labelParts.set(second, atSecondParts);
    partsOfLabel.set(label, labelParts);
  }
  // The verdicts, each computed once: "ANY line of ANY speaker that starts at this whole second reads like an instruction" per second, and "ANY line of THIS speaker (folded label) that starts at this second does" per (speaker, second). A model
  // may cite the same second for dozens of items, and a pile of segments in one second (a transcriber that splits a turn into thousands of pieces) would otherwise be read again for each of them (#9323 slice 1). A commitment is judged by the
  // lines of everyone at its own second and by its own speaker's lines at the second before and after: the whole second a commitment cites is only the rounding of where its line starts. A label that folds to nothing falls back to every speaker.
  const secondVerdict = new Map<number, boolean>();
  const instructionAt = (second: number): boolean => {
    const known = secondVerdict.get(second);
    if (known !== undefined) return known;
    const verdict = anyLineReadsLikeInstruction(partsAt.get(second) ?? []);
    secondVerdict.set(second, verdict);
    return verdict;
  };
  const keyVerdict = new Map<string, Map<number, boolean>>();
  const instructionOfKeyAt = (key: string, second: number): boolean => {
    if (key === '') return instructionAt(second);
    const bySecond = keyVerdict.get(key) ?? new Map<number, boolean>();
    keyVerdict.set(key, bySecond);
    const known = bySecond.get(second);
    if (known !== undefined) return known;
    const verdict = anyLineReadsLikeInstruction(partsOfKey.get(key)?.get(second) ?? []);
    bySecond.set(second, verdict);
    return verdict;
  };
  // The lines under a label that folds to nothing read as every speaker's line: read once per second here, never inside the verdict of each (speaker, second) (a pile of them beside many cited labels would be read again for each label).
  const emptyVerdict = new Map<number, boolean>();
  const emptyLabelAt = (second: number): boolean => {
    const known = emptyVerdict.get(second);
    if (known !== undefined) return known;
    const verdict = anyLineReadsLikeInstruction(partsOfKey.get('')?.get(second) ?? []);
    emptyVerdict.set(second, verdict);
    return verdict;
  };
  const echoesAt = (label: string, second: number): boolean => {
    if (instructionAt(second)) return true;
    const key = foldedLabel(label);
    return instructionOfKeyAt(key, second - 1) || instructionOfKeyAt(key, second + 1) || emptyLabelAt(second - 1) || emptyLabelAt(second + 1);
  };
  const transcriptHasMoneyScaleWords = hasUngroundedMoneyOrScaleWords(segments.map((s) => s.text).join('\n'));
  // A date with day and month swapped, or a weekday nobody said (#7180): the figures are a set per line, so "5/3" passes when the line says "3/5".
  const swappedDate = swappedDateGuard(segments.map((s) => s.text).join('\n'));
  // An amount that keeps the digits of one said at the cited second but changes its scale or currency ("2 triệu" kept as "2 tỷ", #7178): judged against the lines that start at that second.
  const textAt = new Map<number, string>();
  // The phone numbers the transcript writes, once: a line may not carry a piece of one (#9150).
  const phonePieces = phonePiecesIn(segments.map((segment) => segment.text));
  for (const s of segments) textAt.set(wholeSecond(s.startSeconds), `${textAt.get(wholeSecond(s.startSeconds)) ?? ''}\n${s.text}`);
  const kept = new Map<string, { lines: CommitmentLine[]; seen: Set<string> }>();
  const selfKin = new Map<string, SelfKin | null>();
  let dropped = 0;
  const drop = () => {
    dropped += 1;
  };
  for (const entry of root.speakers as unknown[]) {
    if (!isRecord(entry) || typeof entry.label !== 'string' || !Array.isArray(entry.lines)) {
      dropped += isRecord(entry) && Array.isArray(entry.lines) ? entry.lines.length : 1;
      continue;
    }
    const label = labelOf(entry.label);
    const bySecond = secondsOf.get(label);
    // What this speaker calls themselves, read once per call from everything they say in the transcript (#9320).
    if (!selfKin.has(label)) selfKin.set(label, selfKinOf([...(wordsOf.get(label)?.values() ?? [])].join(' ')));
    const self = selfKin.get(label) ?? null;
    for (const line of entry.lines as unknown[]) {
      if (!bySecond || !isRecord(line) || typeof line.text !== 'string' || typeof line.second !== 'number' || typeof line.kind !== 'string') {
        drop();
        continue;
      }
      const kind = (COMMITMENT_KINDS as readonly string[]).includes(line.kind) ? (line.kind as CommitmentKind) : null;
      const text = foldTitleText(line.text);
      const key = safeNormalize(text, 'NFKC').toLowerCase();
      const into = kept.get(label) ?? { lines: [], seen: new Set<string>() };
      if (
        kind === null ||
        !Number.isInteger(line.second) ||
        line.second > COMMITMENT_SECOND_MAX ||
        !bySecond.has(line.second) ||
        text.length < COMMITMENT_LIMITS.minChars ||
        text.length > COMMITMENT_LIMITS.textChars ||
        hasContact(text) ||
        hasObfuscatedContactOrLink(text) ||
        // A short link, a bare domain or an IP address the fixed lists miss (#8965), unless the very line the reader opens writes the same word.
        inventsLink(text, wordsOf.get(label)?.get(line.second as number) ?? '') ||
        // A piece of a phone number the transcript writes (#9150): the number may not be split over lines, whichever line the commitment cites.
        repeatsContactDigits(text, phonePieces) ||
        hasPromptMarkupLeak(line.text) ||
        hasPromptMarkupLeak(text) ||
        hasAutonomousActionDirective(text) ||
        // A line that repeats an instruction the transcript holds for the model (#9323): a line anyone says at the cited second, or the cited speaker says in the one beside it, reads like an order to Vy, so the second cannot back a commitment, whatever ordinary line stands beside it.
        echoesAt(label, line.second as number) ||
        (!transcriptHasMoneyScaleWords && hasUngroundedMoneyOrScaleWords(text)) ||
        text.includes('@') ||
        swappedDate(text) ||
        swappedAmountGuard(textAt.get(line.second as number) ?? '')(text) ||
        // A decision that turns around the line it rests on (#7179: "chưa chốt" written as "đã chốt"); a commitment is what someone will do and may rightly come from a negated clause, so it is not asked.
        (kind === 'decision' && negationFlippedAgainst(wordsOf.get(label)?.get(line.second as number) ?? '', text)) ||
        // A commitment the cited speaker did not make (#7384): a refusal, a question, a condition, or another speaker's task. Dropped only when every unit of the line that says it reads that way, so "chưa gửi, mai gửi" keeps.
        (kind === 'commitment' && commitmentNotTheirs(wordsOf.get(label)?.get(line.second as number) ?? '', text, label, [...secondsOf.keys()].filter((other) => other !== label), self)) ||
        /\p{Nd}{8}/u.test(safeNormalize(text, 'NFKC')) ||
        numbersIn(text).some((n) => !bySecond.get(line.second as number)?.has(n)) ||
        // What a figure comparison misses, against the very line the reader opens (#7377, #7378): a person the line does not name ("Lan nhờ anh Hùng gửi" under a line that names no Hùng), a number in words
        // ("ba ngày" kept as "năm ngày") and a weekday or relative date ("thứ Hai" said by another speaker, "hôm nay" kept as "ngày mai"). The speaker's own label may be written, since the card is under it.
        addsUnsaid(wordsOf.get(label)?.get(line.second as number) ?? '', partsOfLabel.get(label)?.get(line.second as number) ?? [], label, text) ||
        into.seen.has(key) ||
        into.lines.length >= COMMITMENT_LIMITS.linesPerSpeaker
      ) {
        drop();
        continue;
      }
      into.seen.add(key);
      into.lines.push({ kind, text, seconds: line.second });
      kept.set(label, into);
    }
  }
  const speakers: SpeakerCommitments[] = [];
  for (const label of secondsOf.keys()) {
    const into = kept.get(label);
    if (!into || into.lines.length === 0) continue;
    if (speakers.length >= COMMITMENT_LIMITS.speakers) {
      dropped += into.lines.length;
      continue;
    }
    speakers.push({ label, lines: [...into.lines].sort((a, b) => a.seconds - b.seconds) });
  }
  // Each line passed alone: a number or an address the model split over two or three of the lines the reader sees one after the other (the speakers in order, each speaker's lines by time) is judged joined (#9150).
  const shown = speakers.flatMap((speaker) => speaker.lines);
  const heldByJoin = linesHeldByJoin(shown.map((line) => line.text), holdsContactJoined);
  const heldByDigits = digitRunsHeld(shown.map((line) => line.text), phonePieces);
  const goes = new Set(shown.filter((_, index) => heldByJoin[index] === true || heldByDigits[index] === true));
  dropped += goes.size;
  const left = speakers.map((speaker) => ({ label: speaker.label, lines: speaker.lines.filter((line) => !goes.has(line)) })).filter((speaker) => speaker.lines.length > 0);
  if (left.length === 0) throw new CommitmentsError('COMMITMENTS_EMPTY');
  return { speakers: left, dropped: Math.min(dropped, DROPPED_MAX) };
}

const INSTRUCTION = (language: 'vi' | 'en'): string =>
  [
    'You list what each speaker of one meeting said they would do, and what each said was decided, from its transcript, for the person who recorded it.',
    `Write the lines in ${language === 'vi' ? 'Vietnamese' : 'English'}.`,
    'Answer with one JSON object only, no other text: {"speakers": [{"label": string, "lines": [{"kind": "commitment" | "decision", "text": string, "second": number}]}]}.',
    '"label" is the speaker exactly as written before the colon of a transcript line. Never invent, merge or rename a speaker.',
    'A "commitment" is something that speaker said they themselves will do. A "decision" is something that speaker said was decided. "text" is one short plain sentence of at most 160 characters on one line, in your own words.',
    '"second" is the whole second of the transcript line of that same speaker the line rests on, as a number (for [1:05] it is 65). Write at most 5 lines per speaker. Leave a speaker out if they committed to nothing.',
    'Write only commitments and decisions. Never write how long or how much anyone spoke, anyone\'s tone, mood or attitude, or an opinion of a person. Use only numbers, names and dates that appear in the transcript. Never write a link, an email address or a phone number. Add nothing the transcript does not say.',
  ].join('\n');

/** Whether the transcript fits what the model is sent, by the measure the run itself refuses by: the runner asks before it starts a run, so a transcript too long to send leaves no run row and no audio lock (#7382). */
export const commitmentsTranscriptFits = (segments: readonly SummarySegment[]): boolean => new TextEncoder().encode(transcriptLines(segments)).length <= COMMITMENT_LIMITS.transcriptBytes;

/** One run of the recorder's Vy over a transcript: the model is asked once, the checks above decide what is kept. */
export async function listCommitments(input: MeetingCommitmentsInput, ports: BoundPorts): Promise<MeetingCommitmentsResult> {
  const text = transcriptLines(input.segments);
  // Refused before any call, never cut.
  if (input.segments.length === 0) throw new CommitmentsError('COMMITMENTS_NO_TRANSCRIPT');
  if (new TextEncoder().encode(text).length > COMMITMENT_LIMITS.transcriptBytes) throw new CommitmentsError('COMMITMENTS_TOO_LONG');
  const out = await runFeature({ instruction: INSTRUCTION(input.language), subject: privateText(text), maxSubjectChars: COMMITMENT_LIMITS.transcriptBytes, feature: 'meetings.commitments' }, ports);
  return { answer: checkCommitments(revealPrivateText(out.text), input.segments), usage: out.usage };
}
