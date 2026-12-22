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

const charCount = (text: string): number => Array.from(text).length;

export const zProcedureStep = z.strictObject({
  // The limits in code points are the checks' (an astral character is one); the schema's length counts UTF-16 units, so it allows twice as many and never refuses a text the checks kept.
  text: z.string().min(PROCEDURE_STEP_TEXT_MIN).max(PROCEDURE_STEP_TEXT_MAX * 2),
  // A speaker label exactly as the transcript spells it, or null: the model never names a person otherwise.
  who: z
    .string()
    .min(1)
    .max(PROCEDURE_WHO_MAX * 2)
    .refine((text) => charCount(text) <= PROCEDURE_WHO_MAX, { message: `A speaker label is at most ${PROCEDURE_WHO_MAX} characters` })
    .nullable(),
  // The whole start seconds of the transcript lines the step rests on, one to three, in the order shown.
  cites: z.array(z.number().int().min(0).max(CHAPTER_SECOND_MAX)).min(1).max(PROCEDURE_CITES_MAX),
});
export type ProcedureStep = z.infer<typeof zProcedureStep>;

// One unit for a title everywhere (#7512): characters as a person counts them (code points), the unit of the agent's check and of procedureProblem. A UTF-16 `.max()` counts an astral character twice, so the proposal
// (which allowed twice the characters) and the stored result (which allowed the characters) disagreed; both now bound the UTF-16 length cheaply and the code points exactly.
const zProcedureTitle = z
  .string()
  .max(PROCEDURE_TITLE_MAX * 2)
  .refine((text) => charCount(text) >= PROCEDURE_TITLE_MIN && charCount(text) <= PROCEDURE_TITLE_MAX, { message: `A title is ${PROCEDURE_TITLE_MIN} to ${PROCEDURE_TITLE_MAX} characters` });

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

// Sorted inclusive [start, end] pairs for Unicode General Category Nd (decimal digits).
const UNICODE_DECIMAL_DIGIT_RANGES: readonly number[] = [
  0x30, 0x39, 0x660, 0x669, 0x6f0, 0x6f9, 0x7c0, 0x7c9, 0x966, 0x96f, 0x9e6, 0x9ef, 0xa66, 0xa6f, 0xae6, 0xaef,
  0xb66, 0xb6f, 0xbe6, 0xbef, 0xc66, 0xc6f, 0xce6, 0xcef, 0xd66, 0xd6f, 0xde6, 0xdef, 0xe50, 0xe59, 0xed0, 0xed9,
  0xf20, 0xf29, 0x1040, 0x1049, 0x1090, 0x1099, 0x17e0, 0x17e9, 0x1810, 0x1819, 0x1946, 0x194f, 0x19d0, 0x19d9,
  0x1a80, 0x1a89, 0x1a90, 0x1a99, 0x1b50, 0x1b59, 0x1bb0, 0x1bb9, 0x1c40, 0x1c49, 0x1c50, 0x1c59, 0xa620, 0xa629,
  0xa8d0, 0xa8d9, 0xa900, 0xa909, 0xa9d0, 0xa9d9, 0xa9f0, 0xa9f9, 0xaa50, 0xaa59, 0xabf0, 0xabf9, 0xff10, 0xff19,
  0x104a0, 0x104a9, 0x10d30, 0x10d39, 0x10d40, 0x10d49, 0x11066, 0x1106f, 0x110f0, 0x110f9, 0x11136, 0x1113f,
  0x111d0, 0x111d9, 0x112f0, 0x112f9, 0x11450, 0x11459, 0x114d0, 0x114d9, 0x11650, 0x11659, 0x116c0, 0x116c9,
  0x116d0, 0x116e3, 0x11730, 0x11739, 0x118e0, 0x118e9, 0x11950, 0x11959, 0x11bf0, 0x11bf9, 0x11c50, 0x11c59,
  0x11d50, 0x11d59, 0x11da0, 0x11da9, 0x11de0, 0x11de9, 0x11f50, 0x11f59, 0x16130, 0x16139, 0x16a60, 0x16a69,
  0x16ac0, 0x16ac9, 0x16b50, 0x16b59, 0x16d70, 0x16d79, 0x1ccf0, 0x1ccf9, 0x1d7ce, 0x1d7ff, 0x1e140, 0x1e149,
  0x1e2f0, 0x1e2f9, 0x1e4f0, 0x1e4f9, 0x1e5f1, 0x1e5fa, 0x1e950, 0x1e959, 0x1fbf0, 0x1fbf9,
];

function isUnicodeDecimalDigit(cp: number): boolean {
  if (cp >= 0x30 && cp <= 0x39) return true;
  if (cp < 0x80) return false;
  let lo = 0;
  let hi = (UNICODE_DECIMAL_DIGIT_RANGES.length >>> 1) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const start = UNICODE_DECIMAL_DIGIT_RANGES[mid * 2] as number;
    const end = UNICODE_DECIMAL_DIGIT_RANGES[mid * 2 + 1] as number;
    if (cp < start) {
      hi = mid - 1;
    } else if (cp > end) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function readCodePointAt(text: string, index: number): { cp: number; size: number } {
  const unit = text.charCodeAt(index);
  if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < text.length) {
    const low = text.charCodeAt(index + 1);
    if (low >= 0xdc00 && low <= 0xdfff) {
      return { cp: ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000, size: 2 };
    }
  }
  return { cp: unit, size: 1 };
}

// Hermes-safe classifier for invisible, format (Cf), BiDi, Hangul/Braille filler, Khmer inherent vowel, and Unicode Tag characters.
// Preserves standard emoji variation selectors U+FE00..U+FE0F (matching INVISIBLE_PATTERN and sanitizeSpeakerLabel so speaker labels like "Lan ❤️" stay valid);
// plainProblem still strips U+FE00..U+FE0F before NFKC markup/contact/digit checks to close variation-selector evasion.
function isProcedureInvisibleCode(code: number): boolean {
  if (code >= 0xe0000 && code <= 0xe007f) return true;
  if (code >= 0xe0100 && code <= 0xe01ef) return true;
  if (
    code === 0x00ad ||
    code === 0x034f ||
    (code >= 0x0600 && code <= 0x0605) ||
    code === 0x061c ||
    code === 0x06dd ||
    code === 0x070f ||
    code === 0x0890 ||
    code === 0x0891 ||
    code === 0x08e2 ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x17b4 ||
    code === 0x17b5 ||
    (code >= 0x180b && code <= 0x180f) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb)
  ) {
    return true;
  }
  return (
    code === 0x110bd ||
    code === 0x110cd ||
    (code >= 0x13430 && code <= 0x1343f) ||
    (code >= 0x1bca0 && code <= 0x1bca3) ||
    (code >= 0x1d173 && code <= 0x1d17a)
  );
}

function stripVariationSelectors(text: string): string {
  let out = '';
  let chunkStart = 0;
  let dirty = false;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xfe00 && unit <= 0xfe0f) {
      dirty = true;
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  if (!dirty) return text;
  return out + text.slice(chunkStart);
}

function isControlOrLineSepCode(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
}

function hasProcedureDisallowedChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (i + 1 >= text.length) return true;
      const low = text.charCodeAt(i + 1);
      if (low < 0xdc00 || low > 0xdfff) return true;
      const cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
      if (isProcedureInvisibleCode(cp)) return true;
      i += 1;
      continue;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) return true;
    if (isControlOrLineSepCode(unit) || isProcedureInvisibleCode(unit)) return true;
  }
  return false;
}

function stripProcedureDisallowedForLabel(text: string): string {
  let out = '';
  let chunkStart = 0;
  let dirty = false;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0x20 && unit <= 0x7e) continue;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (i + 1 < text.length) {
        const low = text.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          const cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
          if (isProcedureInvisibleCode(cp)) {
            dirty = true;
            out += text.slice(chunkStart, i);
            chunkStart = i + 2;
          }
          i += 1;
          continue;
        }
      }
      dirty = true;
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      dirty = true;
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (isProcedureInvisibleCode(unit)) {
      dirty = true;
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (isControlOrLineSepCode(unit)) {
      dirty = true;
      out += `${text.slice(chunkStart, i)} `;
      chunkStart = i + 1;
    }
  }
  if (!dirty) return text;
  return out + text.slice(chunkStart);
}

function figuresOf(text: string): string[] {
  if (typeof text !== 'string' || text === '') return [];
  const folded = text.normalize('NFKC');
  const out: string[] = [];
  let i = 0;
  while (i < folded.length) {
    const first = readCodePointAt(folded, i);
    if (!isUnicodeDecimalDigit(first.cp)) {
      i += first.size;
      continue;
    }
    const start = i;
    i += first.size;
    while (i < folded.length) {
      const cur = readCodePointAt(folded, i);
      if (isUnicodeDecimalDigit(cur.cp)) {
        i += cur.size;
        continue;
      }
      if ((cur.cp === 0x2e || cur.cp === 0x2c) && i + 1 < folded.length) {
        const after = readCodePointAt(folded, i + 1);
        if (isUnicodeDecimalDigit(after.cp)) {
          i += 1 + after.size;
          continue;
        }
      }
      break;
    }
    out.push(folded.slice(start, i));
  }
  return out;
}

function hasEightConsecutiveDigits(folded: string): boolean {
  let run = 0;
  for (let i = 0; i < folded.length; ) {
    const { cp, size } = readCodePointAt(folded, i);
    i += size;
    if (isUnicodeDecimalDigit(cp)) {
      run += 1;
      if (run >= 8) return true;
    } else {
      run = 0;
    }
  }
  return false;
}

// A label as the transcript text writes it: invisible/control/BiDi stripped, NFC normalized, spaces folded, sliced safely to 80 code points.
export const procedureLabelOf = (value: string): string => {
  if (typeof value !== 'string' || value.length === 0) return '';
  const cleaned = stripProcedureDisallowedForLabel(value).normalize('NFC').replace(/\s+/g, ' ').trim();
  if (cleaned === '') return '';
  const points = Array.from(cleaned);
  return points.length <= PROCEDURE_WHO_MAX ? cleaned : points.slice(0, PROCEDURE_WHO_MAX).join('').trim();
};

// Plain text only: no control/invisible/lone-surrogate characters, no tag, no code span, no markdown link, no address, no email, no run of eight digits (checked on NFKC-folded text). The agent's checks hold every kept text to at least these.
function plainProblem(clean: string): boolean {
  if (typeof clean !== 'string') return true;
  if (hasProcedureDisallowedChar(clean)) return true;
  const folded = stripVariationSelectors(clean).normalize('NFKC');
  const lower = folded.toLowerCase();
  return (
    /[<>`]/.test(folded) ||
    folded.includes('](') ||
    folded.includes('@') ||
    lower.includes('://') ||
    lower.includes('www.') ||
    hasEightConsecutiveDigits(folded)
  );
}

/** The text of a title or step as it is checked and stored: followupClean (NFKC, no invisible or control characters, one line). */
export const procedureClean = (text: string): string => (typeof text !== 'string' ? '' : followupClean(text, true));

/**
 * The first rule the proposal breaks against the transcript lines, or null. `title` and every step text must already be cleaned (procedureClean). A step is held to the lines it cites: each cite is the whole start
 * second of a real line, every figure in its text is said in one of those lines, and `who` is null or a label the transcript has; a title's figures must be said somewhere in the transcript.
 */
export function procedureProblem(title: string, steps: readonly ProcedureStep[], lines: readonly ProcedureLine[]): { problem: ProcedureProblem; step: number | null } | null {
  if (typeof title !== 'string') return { problem: 'TITLE', step: null };
  if (charCount(title) < PROCEDURE_TITLE_MIN || charCount(title) > PROCEDURE_TITLE_MAX || plainProblem(title)) return { problem: 'TITLE', step: null };
  const all = new Set<string>();
  const labels = new Set<string>();
  const linesBySecond = new Map<number, ProcedureLine[]>();
  if (Array.isArray(lines)) {
    for (let i = 0; i < lines.length; i += 1) {
      const entry = lines[i];
      if (entry === null || typeof entry !== 'object') continue;
      if (typeof entry.second !== 'number' || !Number.isSafeInteger(entry.second) || entry.second < 0) continue;
      const sec = entry.second === 0 ? 0 : entry.second;
      const text = typeof entry.text === 'string' ? entry.text : '';
      const speaker = typeof entry.speaker === 'string' ? entry.speaker : '';
      for (const fig of figuresOf(text)) all.add(fig);
      const label = procedureLabelOf(speaker);
      if (label !== '') labels.add(label);
      // Compatibility with stored agent runs that sliced speaker labels by UTF-16 code units before code-point slicing:
      // register the cleaned legacy UTF-16 prefix of an existing transcript speaker so valid runs remain savable without accepting lone surrogates or invented names.
      const legacyCollapsed = speaker.replace(/\s+/g, ' ').trim();
      if (legacyCollapsed.length > PROCEDURE_WHO_MAX) {
        const legacyLabel = procedureLabelOf(legacyCollapsed.slice(0, PROCEDURE_WHO_MAX));
        if (legacyLabel !== '') labels.add(legacyLabel);
      }
      const bucket = linesBySecond.get(sec);
      const normalizedLine: ProcedureLine = { second: sec, speaker, text };
      if (bucket !== undefined) {
        bucket.push(normalizedLine);
      } else {
        linesBySecond.set(sec, [normalizedLine]);
      }
    }
  }
  if (figuresOf(title).some((n) => !all.has(n))) return { problem: 'TITLE', step: null };
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > PROCEDURE_STEPS_MAX) return { problem: 'TEXT', step: null };
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    const at = index + 1;
    if (step === null || typeof step !== 'object' || typeof step.text !== 'string') return { problem: 'TEXT', step: at };
    if (charCount(step.text) < PROCEDURE_STEP_TEXT_MIN || charCount(step.text) > PROCEDURE_STEP_TEXT_MAX || plainProblem(step.text)) return { problem: 'TEXT', step: at };
    if (!Array.isArray(step.cites) || step.cites.length === 0 || step.cites.length > PROCEDURE_CITES_MAX) return { problem: 'CITE', step: at };
    const seenCites = new Set<number>();
    const cited: ProcedureLine[] = [];
    for (let c = 0; c < step.cites.length; c += 1) {
      const rawSecond = step.cites[c];
      if (typeof rawSecond !== 'number' || !Number.isSafeInteger(rawSecond) || rawSecond < 0) return { problem: 'CITE', step: at };
      const sec = rawSecond === 0 ? 0 : rawSecond;
      if (seenCites.has(sec)) return { problem: 'CITE', step: at };
      seenCites.add(sec);
      const found = linesBySecond.get(sec);
      if (found === undefined || found.length === 0) return { problem: 'CITE', step: at };
      for (const line of found) cited.push(line);
    }
    // A label is a participant's display name: clean via procedureLabelOf (matching procedureBody) so stored transcript labels with IVS/fillers/NFD remain savable while still enforcing plain text (no link, address, tag or bracket) and transcript membership.
    if (step.who !== null) {
      if (typeof step.who !== 'string') return { problem: 'WHO', step: at };
      const normalizedWho = procedureLabelOf(step.who);
      if (normalizedWho === '' || !labels.has(normalizedWho) || plainProblem(normalizedWho) || /[[\]]/.test(stripVariationSelectors(normalizedWho).normalize('NFKC'))) {
        return { problem: 'WHO', step: at };
      }
    }
    const said = new Set<string>();
    for (const line of cited) {
      for (const fig of figuresOf(line.text)) said.add(fig);
    }
    if (figuresOf(step.text).some((n) => !said.has(n))) return { problem: 'FIGURE', step: at };
  }
  return null;
}

/** A second as a clock, mm:ss (h:mm:ss from an hour on). */
export function procedureClock(seconds: number): string {
  const whole = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.floor(seconds), Number.MAX_SAFE_INTEGER) : 0;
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
  if (!Array.isArray(steps)) return '';
  const out: string[] = [];
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (step === null || typeof step !== 'object' || typeof step.text !== 'string') continue;
    const cleanWho = typeof step.who === 'string' ? procedureLabelOf(step.who) : '';
    const who = cleanWho !== '' ? [cleanWho] : [];
    const cites: string[] = [];
    if (Array.isArray(step.cites)) {
      for (let c = 0; c < step.cites.length; c += 1) {
        cites.push(procedureClock(step.cites[c] as number));
      }
    }
    const where = [...who, ...cites].join(', ');
    out.push(where !== '' ? `${out.length + 1}. ${step.text} (${where})` : `${out.length + 1}. ${step.text}`);
  }
  return out.join('\n');
}
