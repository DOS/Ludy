// SPDX-License-Identifier: AGPL-3.0-only
// "Viết thành quy trình" (#5888): the recorder's Vy drafts a written procedure (a title and numbered steps) from a meeting's transcript, each step citing the whole start second of a real transcript line.
// The run stores its checked proposal in its own private result (sealed to the recorder, under the meeting as subject, so the meeting's delete, a redaction and a personal-data erase drop it) together with a
// fingerprint of the transcript lines it was written from; the browser shows the same proposal from the run's answer. The recorder reads it first; only the explicit save writes anything, and it takes the RUN,
// never text from the browser: the server reads the stored proposal, refuses it when the transcript changed since (the fingerprint differs), holds it to the rules below once more, and writes one PRIVATE, tainted
// note linked to the meeting (notes.note.from_meeting_procedure, which the meeting's delete removes). The model's checks run in packages/agent (member-vy/meeting-procedure.ts); the rules below are the ones every
// proposal the agent keeps already meets, applied again by the module's save (this package is the only one both sides share, and the agent cannot import it). There is no field for a person's tone or
// judgment: a step is an action, who does it (a label the transcript has, or nobody) and the lines it rests on.
import { z } from 'zod';
import { followupClean } from './meeting-followup.ts';
import { CHAPTER_SECOND_MAX } from './meeting-chapters.ts';
import { zId } from './schemas.ts';

export const PROCEDURE_STEPS_MAX = 30;
export const PROCEDURE_TITLE_MAX = 120;
export const PROCEDURE_TITLE_MIN = 3;
export const PROCEDURE_STEP_TEXT_MIN = 3;
export const PROCEDURE_STEP_TEXT_MAX = 300;
export const PROCEDURE_CITES_MAX = 3;
// A speaker label is at most the transcript's own 80 characters.
export const PROCEDURE_WHO_MAX = 80;

// Why there is no proposal: Vy found no procedure ('empty'), every step was refused by the checks ('refused'), or the run did not finish ('failed', with a fixed code).
export const PROCEDURE_REASONS = ['empty', 'refused', 'failed'] as const;
export type ProcedureReason = (typeof PROCEDURE_REASONS)[number];

export const zProcedureStep = z.strictObject({
  // The limits in code points are the checks' (an astral character is one); the schema's length counts UTF-16 units, so it allows twice as many and never refuses a text the checks kept.
  text: z.string().min(PROCEDURE_STEP_TEXT_MIN).max(PROCEDURE_STEP_TEXT_MAX * 2),
  // A speaker label exactly as the transcript spells it, or null: the model never names a person otherwise.
  who: z.string().min(1).max(PROCEDURE_WHO_MAX).nullable(),
  // The whole start seconds of the transcript lines the step rests on, one to three, in the order shown.
  cites: z.array(z.number().int().min(0).max(CHAPTER_SECOND_MAX)).min(1).max(PROCEDURE_CITES_MAX),
});
export type ProcedureStep = z.infer<typeof zProcedureStep>;

// One unit for a title everywhere (#7512): characters as a person counts them (code points), the unit of the agent's check and of procedureProblem. A UTF-16 `.max()` counts an astral character twice, so the proposal
// (which allowed twice the characters) and the stored result (which allowed the characters) disagreed; both now bound the UTF-16 length cheaply and the code points exactly.
const titleChars = (text: string): number => Array.from(text).length;
const zProcedureTitle = z
  .string()
  .max(PROCEDURE_TITLE_MAX * 2)
  .refine((text) => titleChars(text) >= PROCEDURE_TITLE_MIN && titleChars(text) <= PROCEDURE_TITLE_MAX, { message: `A title is ${PROCEDURE_TITLE_MIN} to ${PROCEDURE_TITLE_MAX} characters` });

export const zProcedureProposal = z.strictObject({
  title: zProcedureTitle,
  steps: z.array(zProcedureStep).min(1).max(PROCEDURE_STEPS_MAX),
});
export type ProcedureProposal = z.infer<typeof zProcedureProposal>;

// What the one click returns: the checked proposal, or no proposal and the reason, and the run whose stored proposal the save takes (null when the run stored nothing: no proposal). A count of what code dropped.
export const zProcedureAnswer = z.strictObject({
  // The run the save names; null when nothing was stored (empty, refused or failed).
  runId: zId.nullable(),
  proposal: zProcedureProposal.nullable(),
  reason: z.enum(PROCEDURE_REASONS).nullable(),
  // The fixed code of a failure (reason 'failed'), a name and never the model's or the provider's words.
  errorCode: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
    .nullable(),
  dropped: z.number().int().min(0).max(1000),
});
export type ProcedureAnswer = z.infer<typeof zProcedureAnswer>;

// What a finished run keeps in its private result: the checked proposal itself and the fingerprint (the first 32 hex characters of a sha256) of ALL the transcript lines it was written from. The save reads THIS,
// never text the browser sends, and refuses it when the lines now hash differently (a redaction, a re-transcription, a personal-data erase since).
export const zProcedureResult = z.strictObject({
  v: z.literal(1),
  title: zProcedureTitle,
  steps: z.array(zProcedureStep).min(1).max(PROCEDURE_STEPS_MAX),
  dropped: z.number().int().min(0).max(1000),
  transcriptHash: z.string().regex(/^[0-9a-f]{32}$/),
});
export type ProcedureResult = z.infer<typeof zProcedureResult>;

// The transcript lines a run is written from, as the recorder's own read returns them (the working draft lines while any exist, else all lines), with the fingerprint of exactly these lines.
export const zProcedureLine = z.strictObject({ second: z.number().int().min(0), speaker: z.string(), text: z.string() });
export const zProcedureFacts = z.strictObject({
  meetingId: zId,
  language: z.enum(['vi', 'en']),
  lines: z.array(zProcedureLine).min(1).max(100_000),
  transcriptHash: z.string().regex(/^[0-9a-f]{32}$/),
});
export type ProcedureFacts = z.infer<typeof zProcedureFacts>;

// The recorder's save: the run only. The server reads the proposal that run stored; nothing here is text from the screen.
export const zProcedureSave = z.strictObject({ meetingId: zId, runId: zId });
export type ProcedureSave = z.infer<typeof zProcedureSave>;
export const zProcedureSaved = z.strictObject({ meetingId: zId, noteId: zId, revision: z.number().int().min(1) });
export type ProcedureSaved = z.infer<typeof zProcedureSaved>;

// A transcript line as the checks need it: the whole start second, the speaker label as the transcript spells it and the text.
export interface ProcedureLine {
  second: number;
  speaker: string;
  text: string;
}
export type ProcedureProblem = 'TITLE' | 'TEXT' | 'CITE' | 'WHO' | 'FIGURE';

const NUMBER = /\p{Nd}+(?:[.,]\p{Nd}+)*/gu;
const figuresOf = (text: string): string[] => text.normalize('NFKC').match(NUMBER) ?? [];
// A label as the transcript text writes it: spaces folded, 80 characters.
export const procedureLabelOf = (value: string): string => value.replace(/\s+/g, ' ').trim().slice(0, PROCEDURE_WHO_MAX);
// Plain text only: no tag, no code span, no markdown link, no address, no email, no run of eight digits. The agent's checks hold every kept text to at least these.
function plainProblem(clean: string): boolean {
  const lower = clean.toLowerCase();
  return (
    /[<>`]/u.test(clean) ||
    clean.includes('](') ||
    clean.includes('@') ||
    lower.includes('://') ||
    lower.includes('www.') ||
    /\p{Nd}{8}/u.test(clean.normalize('NFKC'))
  );
}

/** The text of a title or step as it is checked and stored: followupClean (NFKC, no invisible or control characters, one line). */
export const procedureClean = (text: string): string => followupClean(text, true);

/**
 * The first rule the proposal breaks against the transcript lines, or null. `title` and every step text must already be cleaned (procedureClean). A step is held to the lines it cites: each cite is the whole start
 * second of a real line, every figure in its text is said in one of those lines, and `who` is null or a label the transcript has; a title's figures must be said somewhere in the transcript.
 */
export function procedureProblem(title: string, steps: readonly ProcedureStep[], lines: readonly ProcedureLine[]): { problem: ProcedureProblem; step: number | null } | null {
  const length = (text: string): number => Array.from(text).length;
  if (length(title) < PROCEDURE_TITLE_MIN || length(title) > PROCEDURE_TITLE_MAX || plainProblem(title)) return { problem: 'TITLE', step: null };
  const all = new Set(lines.flatMap((l) => figuresOf(l.text)));
  if (figuresOf(title).some((n) => !all.has(n))) return { problem: 'TITLE', step: null };
  if (steps.length === 0 || steps.length > PROCEDURE_STEPS_MAX) return { problem: 'TEXT', step: null };
  const labels = new Set(lines.map((l) => procedureLabelOf(l.speaker)).filter((l) => l !== ''));
  for (const [index, step] of steps.entries()) {
    const at = index + 1;
    if (length(step.text) < PROCEDURE_STEP_TEXT_MIN || length(step.text) > PROCEDURE_STEP_TEXT_MAX || plainProblem(step.text)) return { problem: 'TEXT', step: at };
    if (step.cites.length === 0 || step.cites.length > PROCEDURE_CITES_MAX || new Set(step.cites).size !== step.cites.length) return { problem: 'CITE', step: at };
    const cited = step.cites.map((second) => lines.filter((l) => l.second === second));
    if (cited.some((found) => found.length === 0)) return { problem: 'CITE', step: at };
    // A label is a participant's display name: it must be a label the transcript has AND plain text (no link, address, tag or bracket), as it ends up verbatim in the note.
    if (step.who !== null && (!labels.has(step.who) || plainProblem(step.who) || /[[\]]/u.test(step.who))) return { problem: 'WHO', step: at };
    const said = new Set(cited.flat().flatMap((l) => figuresOf(l.text)));
    if (figuresOf(step.text).some((n) => !said.has(n))) return { problem: 'FIGURE', step: at };
  }
  return null;
}

/** A second as a clock, mm:ss (h:mm:ss from an hour on). */
export function procedureClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const two = (n: number): string => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

/**
 * The note body, made by code from the checked steps: one numbered line each, `1. text (who, mm:ss)`. The text is plain text as checked, never markup the model wrote; the label and the times are the
 * transcript's own.
 */
export function procedureBody(steps: readonly ProcedureStep[]): string {
  return steps
    .map((step, index) => {
      const where = [...(step.who === null ? [] : [step.who]), ...step.cites.map(procedureClock)].join(', ');
      return `${index + 1}. ${step.text} (${where})`;
    })
    .join('\n');
}
