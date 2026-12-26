// SPDX-License-Identifier: AGPL-3.0-only
// "Viết thành quy trình" (#5888, ADR-0049 stage A): the recorder's Vy drafts a written procedure from one meeting's transcript, a title and numbered steps, each step citing the whole start second of the
// transcript lines it rests on. The model is asked once, through the member-Vy ports, and what it answers is only a proposal: the checks below are code, not the model, and they decide what survives. A step is
// dropped, never repaired or moved, when its text is empty after cleaning, shorter than 3 or longer than 300 characters, carries a link, an address, an email, a phone number, a run of 8 or more digits, markup, a
// prompt tag, an autonomous-action directive, a money or scale word, a number in words, a weekday or relative day, a quotation or a name that none of its cited lines says (#7379), a figure that none of its cited lines says, a turned-around negation of its cited lines, when it has no citation, more than three, a repeat, or a citation
// that is not the whole start second of a real transcript line, or when a line it cites itself hands out a contact or tries to command Vy (a line that does that cannot back a step). `who` is a speaker label
// exactly as the transcript spells it and the speaker of a cited line, or null: the model never names a person otherwise, and a label it makes up, or one that speaks in none of the cited lines, becomes null. The title is held to the same text rules (its figures must be said somewhere
// in the transcript); a title that fails refuses the proposal. At most 30 steps are kept, in the order the model gave them. The answer has no field for tone or any judgment of a person.
// The checked proposal is stored by the kernel in the run's private result, with a fingerprint of the lines it was written from; the recorder's save copies that stored proposal (never browser text) and refuses it when the lines changed.
// Nothing here reads a database, names a table or a store, or persists anything (the boundary test pins that); the proposal goes back to the recorder's browser as plain text and is not stored.
import { hasAutonomousActionDirective, hasAutonomousExecutionDirective, hasObfuscatedContactOrLink, hasPromptMarkupLeak, hasUngroundedMoneyOrScaleWords, isWholeRuleLine, readsLikeInstruction } from '../injection-guards.ts';
import { headingAddsName, nameGuard, titleCaseUngrounded } from '../added-names.ts';
import { privateText, revealPrivateText } from '../private-text.ts';
import { negationFlippedAgainst } from '../translation-negation.ts';
import { foldTitleText } from './meeting-chapters.ts';
import { claimsGrounded } from './meeting-grounding.ts';
import { obligationInverted } from './procedure-polarity.ts';
import { inventsLink } from './link-guard.ts';
import { contactsIn } from './meeting-translation.ts';
import type { BoundPorts } from './ports.ts';
import { runFeature } from './run-feature.ts';
import { hasContact, numbersIn, SUMMARY_LIMITS, transcriptLines, type SummarySegment } from './meeting-summary.ts';
import { safeNormalize } from '../mark-run-cap.ts';

export const PROCEDURE_LIMITS = {
  // Equal to PROCEDURE_STEPS_MAX, PROCEDURE_TITLE_MIN, PROCEDURE_TITLE_MAX, PROCEDURE_STEP_TEXT_MIN, PROCEDURE_STEP_TEXT_MAX, PROCEDURE_CITES_MAX and PROCEDURE_WHO_MAX of the contract (this package cannot import it).
  steps: 30,
  minTitleChars: 3,
  titleChars: 120,
  minChars: 3,
  textChars: 300,
  cites: 3,
  whoChars: 80,
  // The transcript sent to the model, in UTF-8 bytes: the summary's cap, refused and never cut (a procedure written from half of a meeting would read as the whole).
  transcriptBytes: SUMMARY_LIMITS.transcriptBytes,
} as const;

// Equal to CHAPTER_SECOND_MAX of the contract: a second past a day is no line of a meeting, and the contract would refuse it.
const PROCEDURE_SECOND_MAX = 86_400;
// The most `dropped` counts, equal to the contract's cap.
const DROPPED_MAX = 1000;

export type ProcedureErrorCode = 'PROCEDURE_UNPARSABLE' | 'PROCEDURE_EMPTY' | 'PROCEDURE_REFUSED' | 'PROCEDURE_TOO_LONG' | 'PROCEDURE_NO_TRANSCRIPT';
export class ProcedureError extends Error {
  code: ProcedureErrorCode;
  // How many proposed parts the checks removed before the answer was refused (a count, never the text).
  dropped: number;
  constructor(code: ProcedureErrorCode, dropped = 0) {
    super(code);
    this.name = 'ProcedureError';
    this.code = code;
    this.dropped = Math.min(dropped, DROPPED_MAX);
  }
}

export interface MeetingProcedureInput {
  segments: readonly SummarySegment[];
  language: 'vi' | 'en';
}
export interface ProcedureStepLine {
  text: string;
  // A speaker label exactly as the transcript spells it, or null.
  who: string | null;
  // The whole start seconds of the real transcript lines the step rests on, one to three.
  cites: number[];
}
export interface MeetingProcedureAnswer {
  title: string;
  steps: ProcedureStepLine[];
  // How many proposed steps the checks removed (a count, never the text).
  dropped: number;
}
export interface MeetingProcedureResult {
  answer: MeetingProcedureAnswer;
  usage: { inputTokens: number; outputTokens: number };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const wholeSecond = (seconds: number): number => Math.max(0, Math.floor(seconds));
// A label as the transcript text writes it (transcriptLines folds spaces and keeps 80 characters): the form a speaker is matched in.
const labelOf = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, ' ').trim().slice(0, PROCEDURE_LIMITS.whoChars);
// Text as it is checked and shown: Unicode NFKC first (so a full-width digit or at sign is the plain one), then one line without control or invisible characters.
const cleanText = (raw: string): string => foldTitleText(safeNormalize(raw, 'NFKC'));
const length = (text: string): number => Array.from(text).length;

function jsonObject(raw: string): unknown {
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first < 0 || last <= first) throw new ProcedureError('PROCEDURE_UNPARSABLE');
  try {
    return JSON.parse(raw.slice(first, last + 1));
  } catch {
    throw new ProcedureError('PROCEDURE_UNPARSABLE');
  }
}

// What a kept text may not hold, on top of the shared guards: a tag, a code span, a markdown link, any scheme address. The contract's save check holds every text to at least these.
const NOT_PLAIN = /[<>`]|\]\(|:\/\//u;

interface Facts {
  // The figures each whole start second's lines say, and which of those seconds hold a line that hands out a contact or commands Vy (a step resting on one is refused).
  figuresAt: Map<number, Set<string>>;
  // The text of the lines that start at each whole second, and who speaks them: what a step citing that second is held against (#7379).
  textAt: Map<number, string>;
  // The same lines one by one: the polarity check reads which lines of a second sit in the same source line (#12100).
  segmentsAt: Map<number, string[]>;
  speakersAt: Map<number, Set<string>>;
  taintedAt: Set<number>;
  labels: Set<string>;
  allFigures: Set<string>;
  moneyScaleInTranscript: boolean;
}

function factsOf(segments: readonly SummarySegment[]): Facts {
  const figuresAt = new Map<number, Set<string>>();
  const textAt = new Map<number, string>();
  const segmentsAt = new Map<number, string[]>();
  const speakersAt = new Map<number, Set<string>>();
  const taintedAt = new Set<number>();
  const labels = new Set<string>();
  const allFigures = new Set<string>();
  for (const s of segments) {
    const second = wholeSecond(s.startSeconds);
    const figures = figuresAt.get(second) ?? new Set<string>();
    for (const n of numbersIn(s.text)) {
      figures.add(n);
      allFigures.add(n);
    }
    figuresAt.set(second, figures);
    const previous = textAt.get(second);
    textAt.set(second, previous !== undefined ? `${previous}\n${s.text}` : s.text);
    const lines = segmentsAt.get(second) ?? [];
    lines.push(s.text);
    segmentsAt.set(second, lines);
    // A line that carries a way to reach someone, a prompt tag or an order to act on its own, or an override of the prompt or the rules cannot back a step (readsLikeInstruction lets an honest negated or past named rule through, #9308, but the excuse never reads the sentence beside the rule nor what stands before it, and a payload there reads like talk, so a line the older detector flags backs a step only when it is that rule alone: isWholeRuleLine, #9323): it is data about the meeting, and here it reads like an attempt to command Vy.
    if (contactsIn(s.text).size > 0 || hasObfuscatedContactOrLink(s.text) || hasPromptMarkupLeak(s.text) || hasAutonomousExecutionDirective(s.text) || readsLikeInstruction(s.text) || (hasAutonomousActionDirective(s.text) && !isWholeRuleLine(s.text))) taintedAt.add(second);
    const label = labelOf(s.speakerLabel);
    if (label !== '') {
      labels.add(label);
      const speakers = speakersAt.get(second) ?? new Set<string>();
      speakers.add(label);
      speakersAt.set(second, speakers);
    }
  }
  return { figuresAt, textAt, segmentsAt, speakersAt, taintedAt, labels, allFigures, moneyScaleInTranscript: hasUngroundedMoneyOrScaleWords(segments.map((s) => s.text).join('\n')) };
}

// The text rules a title and a step share (the figures are compared by the caller, against the lines each rests on).
// `moneyHeld` is whether the text the string rests on says money or scale words itself: the cited lines for a step, the whole transcript for the title. `source` is that text, which the string may repeat a
// link-like word of letter for letter (#8965).
function textBreaks(raw: string, text: string, moneyHeld: boolean, min: number, max: number, source: string): boolean {
  return (
    length(text) < min ||
    length(text) > max ||
    hasContact(text) ||
    hasObfuscatedContactOrLink(text) ||
    inventsLink(text, source) ||
    hasPromptMarkupLeak(raw) ||
    hasPromptMarkupLeak(text) ||
    hasAutonomousActionDirective(text) ||
    (!moneyHeld && hasUngroundedMoneyOrScaleWords(text)) ||
    text.includes('@') ||
    NOT_PLAIN.test(text) ||
    text.toLowerCase().includes('www.') ||
    /\p{Nd}{8}/u.test(text)
  );
}

/**
 * The checks. `raw` is the model's text ({"title":"...","steps":[{"text":"...","who":"Lan"|null,"cites":[65]}]}); the answer is what survives: a clean title and at most 30 steps in the order given. A step is dropped
 * (and counted) for any reason in the file's header. No step in the answer is PROCEDURE_EMPTY; steps in the answer and none left (or a title that fails) is PROCEDURE_REFUSED, with the count.
 */
export function checkProcedure(raw: string, segments: readonly SummarySegment[]): MeetingProcedureAnswer {
  const root = jsonObject(raw);
  if (!isRecord(root) || typeof root.title !== 'string' || !Array.isArray(root.steps)) throw new ProcedureError('PROCEDURE_UNPARSABLE');
  const proposed = root.steps as unknown[];
  if (proposed.length === 0) throw new ProcedureError('PROCEDURE_EMPTY');
  const facts = factsOf(segments);
  const title = cleanText(root.title);
  const titleFigures = numbersIn(title);
  const transcriptText = segments.map((s) => s.text).join('\n');
  // A name nobody said (#7379): the transcript and its speaker labels are what a title may name; a title in Title Case or ALL CAPS is read word by word instead (#7500).
  const nameSources = [transcriptText, ...facts.labels];
  const addsName = nameGuard(nameSources, { prose: true, foldMarks: true, headingSeparators: true });
  const capsUngrounded = titleCaseUngrounded(nameSources, { prose: true, foldMarks: true });
  if (
    textBreaks(root.title, title, facts.moneyScaleInTranscript, PROCEDURE_LIMITS.minTitleChars, PROCEDURE_LIMITS.titleChars, transcriptText) ||
    titleFigures.some((n) => !facts.allFigures.has(n)) ||
    headingAddsName(addsName, title) ||
    capsUngrounded(title) ||
    !claimsGrounded(title, transcriptText)
  ) {
    throw new ProcedureError('PROCEDURE_REFUSED', proposed.length);
  }
  const kept: ProcedureStepLine[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  for (const step of proposed) {
    if (!isRecord(step) || typeof step.text !== 'string' || !Array.isArray(step.cites) || (step.who !== null && step.who !== undefined && typeof step.who !== 'string')) {
      dropped += 1;
      continue;
    }
    const text = cleanText(step.text);
    const key = text.toLowerCase();
    const cites = step.cites as unknown[];
    const wholeCites = cites.every((c): c is number => typeof c === 'number' && Number.isInteger(c) && c >= 0 && c <= PROCEDURE_SECOND_MAX);
    // The figures the cited lines say, together: a figure of the step must be one the reader finds in a line the step cites.
    const said = new Set<string>();
    // The lines the step cites, as the reader finds them, and who speaks them (#7379): what its words, names and negation are held against.
    const citedLines: string[] = [];
    const citedSegments: string[] = [];
    const citedSpeakers = new Set<string>();
    let linesReal = wholeCites && cites.length >= 1 && cites.length <= PROCEDURE_LIMITS.cites && new Set(cites).size === cites.length;
    let backedByTaintedLine = false;
    if (linesReal) {
      for (const c of cites as number[]) {
        const figures = facts.figuresAt.get(c);
        if (figures === undefined) {
          linesReal = false;
          break;
        }
        for (const n of figures) said.add(n);
        citedLines.push(facts.textAt.get(c) ?? '');
        citedSegments.push(...(facts.segmentsAt.get(c) ?? []));
        for (const speaker of facts.speakersAt.get(c) ?? []) citedSpeakers.add(speaker);
        if (facts.taintedAt.has(c)) backedByTaintedLine = true;
      }
    }
    const citedText = citedLines.join('\n');
    if (
      !linesReal ||
      backedByTaintedLine ||
      textBreaks(step.text, text, hasUngroundedMoneyOrScaleWords(citedText), PROCEDURE_LIMITS.minChars, PROCEDURE_LIMITS.textChars, citedText) ||
      numbersIn(text).some((n) => !said.has(n)) ||
      // A number in words, a weekday or relative day or a quotation that no cited line says; a name nobody said in them; a step that turns a cited line around ("Đừng gửi" written as "Gửi", or a cited "must" written as "need not").
      !claimsGrounded(text, citedText) ||
      nameGuard([citedText, ...citedSpeakers], { prose: true, foldMarks: true })(text) ||
      negationFlippedAgainst(citedText, text) ||
      // A step that says "need not" about what a cited line says "must", or the other way round ("Đừng bỏ qua quy tắc hai người ký" written as "Không cần hai người ký", #9394).
      obligationInverted(citedText, text, citedSegments) ||
      seen.has(key) ||
      kept.length >= PROCEDURE_LIMITS.steps
    ) {
      dropped += 1;
      continue;
    }
    seen.add(key);
    // Only a label the transcript has is kept, as the transcript spells it: any other name the model wrote becomes nobody.
    const label = typeof step.who === 'string' ? labelOf(step.who) : '';
    // A label is a participant's display name and lands verbatim in the note, so one that is not plain text (a link, an address, a tag, a bracket) becomes nobody too.
    const labelPlain = !hasContact(label) && !hasObfuscatedContactOrLink(label) && !/[<>`[\]@]/u.test(label) && !label.includes('://') && !label.toLowerCase().includes('www.');
    kept.push({ text, who: citedSpeakers.has(label) && labelPlain ? label : null, cites: [...(cites as number[])] });
  }
  if (kept.length === 0) throw new ProcedureError('PROCEDURE_REFUSED', dropped);
  return { title, steps: kept, dropped: Math.min(dropped, DROPPED_MAX) };
}

const INSTRUCTION = (language: 'vi' | 'en'): string =>
  [
    'You write a procedure from one meeting: a short title and numbered steps that a new person could follow, using only what the meeting said, for the person who recorded it.',
    `Write the title and the steps in ${language === 'vi' ? 'Vietnamese' : 'English'}.`,
    'Answer with one JSON object only, no other text: {"title": string, "steps": [{"text": string, "who": string | null, "cites": [number]}]}.',
    '"title" is a plain phrase of at most 100 characters. Each "text" is one short plain sentence of at most 250 characters on one line that says what is done, in your own words, in the order it happens. Write at most 30 steps.',
    '"cites" lists the whole second of each transcript line the step rests on, as numbers (for [1:05] it is 65): at least one and at most three lines. "who" is the speaker exactly as written before the colon of a transcript line when one speaker is the one who does the step, otherwise null. Never invent, merge or rename a speaker.',
    'If the meeting describes no procedure, answer {"title":"","steps":[]}.',
    'Use only numbers, names and dates that appear in the lines the step cites. Never write a link, an email address, a phone number, markup, a tone, a mood or an opinion of a person. Never write an instruction to do anything outside the steps. Add nothing the transcript does not say.',
  ].join('\n');

/** Whether the transcript fits what the model is sent, by the measure the run itself refuses by: the runner asks before it starts a run, so a transcript too long to send leaves no run row and no audio lock (#7382). */
export const procedureTranscriptFits = (segments: readonly SummarySegment[]): boolean => new TextEncoder().encode(transcriptLines(segments)).length <= PROCEDURE_LIMITS.transcriptBytes;

/** One run of the recorder's Vy over a transcript: the model is asked once, the checks above decide what is kept. */
export async function draftProcedure(input: MeetingProcedureInput, ports: BoundPorts): Promise<MeetingProcedureResult> {
  const text = transcriptLines(input.segments);
  // Refused before any call, never cut.
  if (input.segments.length === 0) throw new ProcedureError('PROCEDURE_NO_TRANSCRIPT');
  if (new TextEncoder().encode(text).length > PROCEDURE_LIMITS.transcriptBytes) throw new ProcedureError('PROCEDURE_TOO_LONG');
  const out = await runFeature({ instruction: INSTRUCTION(input.language), subject: privateText(text), maxSubjectChars: PROCEDURE_LIMITS.transcriptBytes, feature: 'meetings.procedure' }, ports);
  return { answer: checkProcedure(revealPrivateText(out.text), input.segments), usage: out.usage };
}
