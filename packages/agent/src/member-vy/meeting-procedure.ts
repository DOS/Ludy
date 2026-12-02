// SPDX-License-Identifier: AGPL-3.0-only
// "Viết thành quy trình" (#5888, ADR-0049 stage A): the recorder's Vy drafts a written procedure from one meeting's transcript, a title and numbered steps, each step citing the whole start second of the
// transcript lines it rests on. The model is asked once, through the member-Vy ports, and what it answers is only a proposal: the checks below are code, not the model, and they decide what survives. A step is
// dropped, never repaired or moved, when its text is empty after cleaning, shorter than 3 or longer than 300 characters, carries a link, an address, an email, a phone number, a run of 8 or more digits, markup, a
// prompt tag, an autonomous-action directive, a money or scale word the transcript does not use or a figure that none of its cited lines says, when it has no citation, more than three, a repeat, or a citation
// that is not the whole start second of a real transcript line, or when a line it cites itself hands out a contact or tries to command Vy (a line that does that cannot back a step). `who` is a speaker label
// exactly as the transcript spells it, or null: the model never names a person otherwise, and a label it makes up becomes null. The title is held to the same text rules (its figures must be said somewhere
// in the transcript); a title that fails refuses the proposal. At most 30 steps are kept, in the order the model gave them. The answer has no field for tone or any judgment of a person.
// The same checks run again when the recorder saves (recheckProcedure): a proposal is saved only if every step survives them unchanged, so a client that sent other text gets nothing saved.
// Nothing here reads a database, names a table or a store, or persists anything (the boundary test pins that); the proposal goes back to the recorder's browser as plain text and is not stored.
import { hasAutonomousActionDirective, hasObfuscatedContactOrLink, hasPromptMarkupLeak, hasUngroundedMoneyOrScaleWords } from '../injection-guards.ts';
import { privateText, revealPrivateText } from '../private-text.ts';
import { foldTitleText } from './meeting-chapters.ts';
import { contactsIn } from './meeting-translation.ts';
import type { BoundPorts } from './ports.ts';
import { runFeature } from './run-feature.ts';
import { hasContact, numbersIn, SUMMARY_LIMITS, transcriptLines, type SummarySegment } from './meeting-summary.ts';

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
const cleanText = (raw: string): string => foldTitleText(raw.normalize('NFKC'));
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
  taintedAt: Set<number>;
  labels: Set<string>;
  allFigures: Set<string>;
  moneyScaleInTranscript: boolean;
}

function factsOf(segments: readonly SummarySegment[]): Facts {
  const figuresAt = new Map<number, Set<string>>();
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
    // A line that carries a way to reach someone, a prompt tag or an order to act on its own cannot back a step: it is data about the meeting, and here it reads like an attempt to command Vy.
    if (contactsIn(s.text).size > 0 || hasObfuscatedContactOrLink(s.text) || hasPromptMarkupLeak(s.text) || hasAutonomousActionDirective(s.text)) taintedAt.add(second);
    const label = labelOf(s.speakerLabel);
    if (label !== '') labels.add(label);
  }
  return { figuresAt, taintedAt, labels, allFigures, moneyScaleInTranscript: hasUngroundedMoneyOrScaleWords(segments.map((s) => s.text).join('\n')) };
}

// The text rules a title and a step share (the figures are compared by the caller, against the lines each rests on).
function textBreaks(raw: string, text: string, facts: Facts, min: number, max: number): boolean {
  return (
    length(text) < min ||
    length(text) > max ||
    hasContact(text) ||
    hasObfuscatedContactOrLink(text) ||
    hasPromptMarkupLeak(raw) ||
    hasPromptMarkupLeak(text) ||
    hasAutonomousActionDirective(text) ||
    (!facts.moneyScaleInTranscript && hasUngroundedMoneyOrScaleWords(text)) ||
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
  if (textBreaks(root.title, title, facts, PROCEDURE_LIMITS.minTitleChars, PROCEDURE_LIMITS.titleChars) || titleFigures.some((n) => !facts.allFigures.has(n))) {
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
        if (facts.taintedAt.has(c)) backedByTaintedLine = true;
      }
    }
    if (
      !linesReal ||
      backedByTaintedLine ||
      textBreaks(step.text, text, facts, PROCEDURE_LIMITS.minChars, PROCEDURE_LIMITS.textChars) ||
      numbersIn(text).some((n) => !said.has(n)) ||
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
    kept.push({ text, who: facts.labels.has(label) && labelPlain ? label : null, cites: [...(cites as number[])] });
  }
  if (kept.length === 0) throw new ProcedureError('PROCEDURE_REFUSED', dropped);
  return { title, steps: kept, dropped: Math.min(dropped, DROPPED_MAX) };
}

/**
 * The save's second look: the proposal the recorder sends back is checked against the transcript as it stands now, with the same checks as the model's answer. It passes only if every step survives unchanged
 * (same text, label and citations, the title as it was); anything else is PROCEDURE_REFUSED and nothing may be saved.
 */
export function recheckProcedure(proposal: { title: string; steps: readonly ProcedureStepLine[] }, segments: readonly SummarySegment[]): MeetingProcedureAnswer {
  let checked: MeetingProcedureAnswer;
  try {
    checked = checkProcedure(JSON.stringify({ title: proposal.title, steps: proposal.steps.map((s) => ({ text: s.text, who: s.who, cites: s.cites })) }), segments);
  } catch (error: unknown) {
    throw error instanceof ProcedureError && error.code !== 'PROCEDURE_REFUSED' ? new ProcedureError('PROCEDURE_REFUSED') : error;
  }
  const same =
    checked.dropped === 0 &&
    checked.title === proposal.title &&
    checked.steps.length === proposal.steps.length &&
    checked.steps.every((s, i) => {
      const sent = proposal.steps[i] as ProcedureStepLine;
      return s.text === sent.text && s.who === sent.who && s.cites.length === sent.cites.length && s.cites.every((c, j) => c === sent.cites[j]);
    });
  if (!same) throw new ProcedureError('PROCEDURE_REFUSED', checked.dropped);
  return checked;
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

/** One run of the recorder's Vy over a transcript: the model is asked once, the checks above decide what is kept. */
export async function draftProcedure(input: MeetingProcedureInput, ports: BoundPorts): Promise<MeetingProcedureResult> {
  const text = transcriptLines(input.segments);
  // Refused before any call, never cut.
  if (input.segments.length === 0) throw new ProcedureError('PROCEDURE_NO_TRANSCRIPT');
  if (new TextEncoder().encode(text).length > PROCEDURE_LIMITS.transcriptBytes) throw new ProcedureError('PROCEDURE_TOO_LONG');
  const out = await runFeature({ instruction: INSTRUCTION(input.language), subject: privateText(text), maxSubjectChars: PROCEDURE_LIMITS.transcriptBytes, feature: 'meetings.procedure' }, ports);
  return { answer: checkProcedure(revealPrivateText(out.text), input.segments), usage: out.usage };
}
