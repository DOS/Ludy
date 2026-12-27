// SPDX-License-Identifier: AGPL-3.0-only
// What the CI test and the live eval of the personal-note gold set share (#12183): the run of one case through `draftFollowupPersonalNote`, what became of the model's note (kept, refused by the grounding checks,
// refused for leaving a line out or putting an owner or a day in the wrong place, or unreadable), the gaps of the model's own text counted by `noteCoverageGaps` even when it was refused, and the numbers of the
// report. Nothing here calls a model: the callers pass the ports (a fake that replays canned notes in CI, a live endpoint in the on-demand eval).
import {
  FollowupNoteError,
  checkFollowupPersonalNote,
  cleanFollowupNoteBody,
  draftFollowupPersonalNote,
  noteCoverageGaps,
  type NoteCoverageGaps,
} from '../src/member-vy/meeting-followup-note.ts';
import type { BoundPorts } from '../src/member-vy/ports.ts';
import type { FollowupNoteGoldCase } from './followup-note-gold-cases.ts';

export type NoteState = 'kept' | 'refused_grounding' | 'refused_coverage' | 'unreadable' | 'failed';

export interface NoteGoldResult {
  caseId: string;
  state: NoteState;
  // The gaps of the model's text (null when it gave none that could be read).
  gaps: NoteCoverageGaps | null;
  inputTokens: number;
  outputTokens: number;
  seconds: number;
  error?: string;
}

function bodyOf(raw: string): string | null {
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first < 0 || last <= first) return null;
  try {
    const parsed: unknown = JSON.parse(raw.slice(first, last + 1));
    const body = typeof parsed === 'object' && parsed !== null ? (parsed as { body?: unknown }).body : undefined;
    return typeof body === 'string' ? cleanFollowupNoteBody(body) : null;
  } catch {
    return null;
  }
}

export async function runNoteCase(c: FollowupNoteGoldCase, ports: BoundPorts): Promise<NoteGoldResult> {
  let raw = '';
  let inputTokens = 0;
  let outputTokens = 0;
  const spy: BoundPorts = {
    ...ports,
    generate: async (prompt, options) => {
      const answer = await ports.generate(prompt, options);
      raw = answer.text;
      inputTokens += answer.usage.inputTokens;
      outputTokens += answer.usage.outputTokens;
      return answer;
    },
  };
  const started = Date.now();
  const done = (state: NoteState, error?: string): NoteGoldResult => {
    const body = bodyOf(raw);
    return {
      caseId: c.id,
      state,
      // An empty or unparsable answer is not a note that could be read: no gaps, so the readable rates do not count it as a note that left every line out.
      gaps: body === null || state === 'unreadable' ? null : noteCoverageGaps(c.facts, body),
      inputTokens,
      outputTokens,
      seconds: (Date.now() - started) / 1000,
      ...(error === undefined ? {} : { error }),
    };
  };
  try {
    await draftFollowupPersonalNote({ language: c.language, orgName: c.orgName, facts: c.facts }, spy);
    return done('kept');
  } catch (error: unknown) {
    if (!(error instanceof FollowupNoteError)) return done('failed', error instanceof Error ? error.message : String(error));
    if (error.code === 'FOLLOWUP_NOTE_UNPARSABLE' || error.code === 'FOLLOWUP_NOTE_EMPTY') return done('unreadable');
    if (error.code !== 'FOLLOWUP_NOTE_REFUSED') return done('failed', error.code);
    // Refused: by the grounding checks, or only by the coverage guard (the text passes the first and falls short of the minutes).
    try {
      checkFollowupPersonalNote(raw, c.facts, [c.orgName]);
      return done('refused_coverage');
    } catch {
      return done('refused_grounding');
    }
  }
}

export interface NoteGoldSummary {
  cases: number;
  kept: number;
  refusedGrounding: number;
  refusedCoverage: number;
  unreadable: number;
  failed: number;
  // Over the notes whose text could be read (kept or refused): the lines of the minutes the note does not say, and the items it says under another item's owner or day.
  readable: number;
  lines: number;
  items: number;
  missing: number;
  misplaced: number;
  flipped: number;
  inputTokens: number;
  outputTokens: number;
  seconds: number;
}

export function summarizeNoteGold(cases: readonly FollowupNoteGoldCase[], results: readonly NoteGoldResult[]): NoteGoldSummary {
  const by = new Map(cases.map((c) => [c.id, c]));
  const s: NoteGoldSummary = { cases: results.length, kept: 0, refusedGrounding: 0, refusedCoverage: 0, unreadable: 0, failed: 0, readable: 0, lines: 0, items: 0, missing: 0, misplaced: 0, flipped: 0, inputTokens: 0, outputTokens: 0, seconds: 0 };
  for (const r of results) {
    if (r.state === 'kept') s.kept += 1;
    else if (r.state === 'refused_grounding') s.refusedGrounding += 1;
    else if (r.state === 'refused_coverage') s.refusedCoverage += 1;
    else if (r.state === 'unreadable') s.unreadable += 1;
    else s.failed += 1;
    s.inputTokens += r.inputTokens;
    s.outputTokens += r.outputTokens;
    s.seconds += r.seconds;
    const facts = by.get(r.caseId)?.facts;
    if (r.gaps === null || facts === undefined) continue;
    s.readable += 1;
    s.lines += facts.decisions.reduce((sum, d) => sum + sentenceCount(d), 0) + facts.items.length;
    s.items += facts.items.length;
    s.missing += r.gaps.decisionsMissing + r.gaps.itemsMissing;
    s.misplaced += r.gaps.itemsMisplaced + r.gaps.itemsSwapped;
    s.flipped += r.gaps.linesFlipped;
  }
  return s;
}

// A decision of several sentences is several lines (the guard reads it sentence by sentence).
const sentenceCount = (text: string): number => text.split(/(?<=[.!?。])\s+|\n+/u).filter((part) => part.trim() !== '').length;
const pct = (part: number, whole: number): string => (whole === 0 ? 'n/a' : `${((100 * part) / whole).toFixed(1)}%`);

export function formatNoteGoldReport(s: NoteGoldSummary): string {
  return [
    '### Personal-note follow-up gold set',
    '',
    `Runs: ${s.cases}. Kept: ${s.kept} (${pct(s.kept, s.cases)}). Refused by the grounding checks: ${s.refusedGrounding}. Refused only for leaving a line out or moving an owner or a day: ${s.refusedCoverage}. Unreadable: ${s.unreadable}. Could not run: ${s.failed}.`,
    '',
    `Of the ${s.readable} notes that could be read: decisions and items left out ${s.missing} of ${s.lines} lines (${pct(s.missing, s.lines)}); items under another owner or day, or without them ${s.misplaced} of ${s.items} (${pct(s.misplaced, s.items)}); lines said with their negation turned ${s.flipped} of ${s.lines} (${pct(s.flipped, s.lines)}).`,
    '',
    `Tokens in ${s.inputTokens}, out ${s.outputTokens}; ${s.seconds.toFixed(1)} s in all.`,
  ].join('\n');
}
