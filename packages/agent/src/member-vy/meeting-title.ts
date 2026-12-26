// SPDX-License-Identifier: AGPL-3.0-only
// The recorder's Vy suggesting a title for one meeting from its transcript (#3947, ADR-0049 stage A): up to three candidates, shown to the recorder who picks one or none. The model is asked once, through
// the member-Vy ports, and what it answers is only a proposal: the checks below are code, not the model, and they decide what survives. A candidate is dropped when it is empty after cleaning, shorter than 3 or longer
// than 80 characters, carries a link, an email address, a phone number, a run of 8 or more digits or a figure the transcript does not hold, or repeats another. The characters are cleaned first, with the class the
// chapters' titles and the minutes templates' titles use (controls, bidi, zero-width and separators). Nothing here reads a database, names a table or command, or persists anything (the boundary test pins that):
// the candidates go back to the recorder's browser as plain text and are not stored; the recorder's own click on one runs the rename command.
import { hasAutonomousActionDirective, hasPromptMarkupLeak, numberWordsIn, stripStealthControls, ungroundedMoneyOrScaleMatches } from '../injection-guards.ts';
import { privateText, revealPrivateText } from '../private-text.ts';
import { headingAddsName, nameGuard, titleCaseUngrounded } from '../added-names.ts';
import { GLOSSARY_LINE, glossaryData, glossaryTerms, spellGlossary } from './glossary.ts';
import { foldTitleText } from './meeting-chapters.ts';
import { dayWordsIn } from './meeting-grounding.ts';
import type { BoundPorts } from './ports.ts';
import { runFeature } from './run-feature.ts';
import { linkGuardFor } from './link-guard.ts';
import { hasContact, numbersIn, SUMMARY_LIMITS, transcriptLines, type SummarySegment } from './meeting-summary.ts';
import { safeNormalize } from '../mark-run-cap.ts';

export const TITLE_LIMITS = {
  candidates: 3,
  minChars: 3,
  maxChars: 80,
  // The transcript sent to the model, in UTF-8 bytes: the summary's cap, refused and never cut (a title from half a meeting would read as the whole).
  transcriptBytes: SUMMARY_LIMITS.transcriptBytes,
} as const;

export type TitleErrorCode = 'TITLE_UNPARSABLE' | 'TITLE_EMPTY' | 'TITLE_TOO_LONG' | 'TITLE_NO_TRANSCRIPT';
export class TitleError extends Error {
  code: TitleErrorCode;
  constructor(code: TitleErrorCode) {
    super(code);
    this.name = 'TitleError';
    this.code = code;
  }
}

export interface MeetingTitleInput {
  segments: readonly SummarySegment[];
  language: 'vi' | 'en';
  // The organization's glossary (#4043), as the caller read it for the recorder: data beside the transcript, and the candidates are spelled its way by code. Absent or empty: the run is what it was.
  glossary?: readonly string[];
}
export interface MeetingTitleAnswer {
  // The candidates that passed the checks, in the order the model wrote them, at most TITLE_LIMITS.candidates.
  titles: string[];
  // How many candidates the checks removed (a count, never the text).
  dropped: number;
}
export interface MeetingTitleResult {
  answer: MeetingTitleAnswer;
  usage: { inputTokens: number; outputTokens: number };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const NUM_LEAD_WORD =
  'không|một|hai|ba|bốn|tư|năm|lăm|sáu|bảy|tám|chín|mười|mươi|mốt|trăm|nghìn|ngàn|triệu|tỷ|tỉ|lẻ|linh|khong|mot|bon|tu|nam|lam|sau|bay|tam|chin|muoi|tram|nghin|ngan|trieu|ty|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion';
const LEADING_NUM_WORDS_RE = new RegExp(`(?:^|[^\\p{L}\\p{N}])((?:(?:${NUM_LEAD_WORD})\\s+){1,6})$`, 'iu');

function moneyScalePhrasesIn(text: string): string[] {
  const raw = ungroundedMoneyOrScaleMatches(text);
  if (raw.length === 0) return [];
  const normalized = safeNormalize(stripStealthControls(text), 'NFC').toLowerCase();
  const out: string[] = [];
  for (const phrase of new Set(raw)) {
    const clean = phrase.replace(/\s+/gu, ' ');
    let found = false;
    for (let at = normalized.indexOf(phrase); at >= 0; at = normalized.indexOf(phrase, at + 1)) {
      if (at > 0 && /\p{L}$/u.test(normalized.slice(Math.max(0, at - 2), at))) continue;
      if (at + phrase.length < normalized.length && /^\p{L}/u.test(normalized.slice(at + phrase.length, at + phrase.length + 2))) continue;
      found = true;
      const start = Math.max(0, at - 120);
      let prefix = normalized.slice(start, at);
      if (start > 0) {
        const isWordChar = /[\p{L}\p{N}]$/u.test(normalized.slice(Math.max(0, start - 2), start));
        prefix = (isWordChar ? 'a' : ' ') + prefix;
      }
      const lead = LEADING_NUM_WORDS_RE.exec(prefix)?.[1];
      out.push(lead ? `${lead.trim().replace(/\s+/gu, ' ')} ${clean}` : clean);
    }
    if (!found) out.push(clean);
  }
  return out;
}

function jsonObject(raw: string): unknown {
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first < 0 || last <= first) throw new TitleError('TITLE_UNPARSABLE');
  try {
    return JSON.parse(raw.slice(first, last + 1));
  } catch {
    throw new TitleError('TITLE_UNPARSABLE');
  }
}

/**
 * The checks. `raw` is the model's text; the answer is what survives, in the model's order, at most three. No candidate left is TITLE_EMPTY. A candidate is dropped (and counted) when it is not a string,
 * is empty after cleaning, is not 3 to 80 characters (counted in UTF-16 units, like the contract and the database; never cut to fit), carries a way to reach someone off the page or a link the glossary does not hold (#9002), a run of 8 or more digits or a
 * figure the transcript does not write, or repeats an earlier candidate (compared without case and after NFKC).
 */
export function checkTitles(raw: string, segments: readonly SummarySegment[], glossary: readonly string[] = []): MeetingTitleAnswer {
  const root = jsonObject(raw);
  if (!isRecord(root) || !Array.isArray(root.titles)) throw new TitleError('TITLE_UNPARSABLE');
  // The figures the meeting says (the speakers' words, not the clock of the lines).
  const transcriptText = segments.map((s) => s.text).join('\n');
  const known = new Set(numbersIn(transcriptText));
  const knownMoneyPhrases = new Set(moneyScalePhrasesIn(transcriptText));
  // A link the model made up (#9002): a title almost never needs a domain, and anyone who spoke one (or a calendar invite that named the meeting) could otherwise launder it into a title, so the only words a title may
  // write a link from are the glossary's, never the transcript. Built once for the whole answer.
  const linksInvented = linkGuardFor(glossary.join('\n'));
  const knownDayWords = new Set(dayWordsIn(transcriptText));
  const knownNumberWords = new Set(numberWordsIn(transcriptText));
  // A name nobody said (#7144): the transcript, the speaker labels and the glossary are what a title may name; a title in Title Case or ALL CAPS is read word by word instead (#7385: each capitalised word must be one the sources hold).
  const nameSources = [transcriptText, ...segments.map((s) => s.speakerLabel), ...glossary];
  const addsName = nameGuard(nameSources, { prose: true, foldMarks: true, headingSeparators: true });
  // A title in Title Case or ALL CAPS is not read by the guard above, so each of its capitalised words must be one the meeting holds (#7385).
  const capsUngrounded = titleCaseUngrounded(nameSources, { prose: true, foldMarks: true });
  const seen = new Set<string>();
  const titles: string[] = [];
  let dropped = 0;
  for (const entry of root.titles as unknown[]) {
    if (typeof entry !== 'string') {
      dropped += 1;
      continue;
    }
    const folded = foldTitleText(entry);
    const title = glossary.length === 0 ? folded : spellGlossary(folded, glossary);
    const key = safeNormalize(title, 'NFKC').toLowerCase();
    const digits = safeNormalize(title, 'NFKC').replace(/[^\p{Nd}]/gu, '').length;
    if (
      title.length < TITLE_LIMITS.minChars ||
      title.length > TITLE_LIMITS.maxChars ||
      // The cheap refusals first (a repeat, the cap), then the expensive guards: the order changes nothing about what is dropped.
      seen.has(key) ||
      titles.length >= TITLE_LIMITS.candidates ||
      hasContact(title) ||
      linksInvented(title) ||
      hasPromptMarkupLeak(entry) ||
      hasPromptMarkupLeak(title) ||
      hasAutonomousActionDirective(title) ||
      moneyScalePhrasesIn(title).some((phrase) => !knownMoneyPhrases.has(phrase)) ||
      dayWordsIn(title).some((d) => !knownDayWords.has(d)) ||
      numberWordsIn(title).some((w) => !knownNumberWords.has(w)) ||
      title.includes('@') ||
      digits >= 8 ||
      numbersIn(title).some((n) => !known.has(n)) ||
      headingAddsName(addsName, title) ||
      // Read as the model wrote it, before the glossary spelling: "Chốt crove" spelled "Chốt Crove" is not Title Case, its capital is the glossary's.
      capsUngrounded(folded)
    ) {
      dropped += 1;
      continue;
    }
    seen.add(key);
    titles.push(title);
  }
  if (titles.length === 0) throw new TitleError('TITLE_EMPTY');
  return { titles, dropped };
}

const INSTRUCTION = (language: 'vi' | 'en', glossary: readonly string[] = []): string =>
  [
    'You suggest a title for one meeting from its transcript, for the person who recorded it.',
    `Write the titles in ${language === 'vi' ? 'Vietnamese' : 'English'}.`,
    'Answer with one JSON object only, no other text: {"titles": [string]}.',
    'Write 3 different titles, best first. Each is a short plain phrase of 3 to 60 characters on one line that says what the meeting was about, like a subject line.',
    'Use only numbers, names and dates that appear in the transcript. Never write a link, an email address or a phone number. Add nothing the transcript does not say.',
    ...(glossary.length === 0 ? [] : [GLOSSARY_LINE]),
  ].join('\n');

/** Whether the transcript fits what the model is sent, by the measure the run itself refuses by: the runner asks before it starts a run, so a transcript too long to send leaves no run row and no audio lock (#7382). */
export const titleTranscriptFits = (segments: readonly SummarySegment[]): boolean => new TextEncoder().encode(transcriptLines(segments)).length <= TITLE_LIMITS.transcriptBytes;

/** One run of the recorder's Vy over a transcript: the model is asked once, the checks above decide what is kept. */
export async function suggestMeetingTitles(input: MeetingTitleInput, ports: BoundPorts): Promise<MeetingTitleResult> {
  const text = transcriptLines(input.segments);
  // Refused before any call, never cut.
  if (input.segments.length === 0) throw new TitleError('TITLE_NO_TRANSCRIPT');
  if (new TextEncoder().encode(text).length > TITLE_LIMITS.transcriptBytes) throw new TitleError('TITLE_TOO_LONG');
  const glossary = glossaryTerms(input.glossary);
  const block = glossary.length === 0 ? '' : `${glossaryData(glossary)}TRANSCRIPT:\n`;
  const out = await runFeature(
    { instruction: INSTRUCTION(input.language, glossary), subject: privateText(block + text), maxSubjectChars: TITLE_LIMITS.transcriptBytes + block.length, feature: 'meetings.title' },
    ports,
  );
  const answer = checkTitles(revealPrivateText(out.text), input.segments, glossary);
  return { answer, usage: out.usage };
}
