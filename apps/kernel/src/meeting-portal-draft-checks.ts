// SPDX-License-Identifier: AGPL-3.0-only
// What a rewrite of published minutes for a client may not change (#7192, from the AI integration audit). It lives in the API layer, not in packages/agent/src: the checks it reuses are the pure string checks of the member-Vy
// modules, and the agent package keeps its org-level features from importing those modules (member-vy-boundary invariant); the API layer calls them on the portal draft after the agent's own check passed.
// It refuses a name nobody said, a negation turned around, a date or a weekday of another item, and a
// quotation, a number in words or a day word the minutes do not hold. The portal draft check (meeting-portal-update.ts) already refuses links, contacts, directives and digits outside the minutes; these
// are the checks the summary and translation features have, applied to a text a customer reads. All of them are code on the model's text, linear in it, and say "no" only when they can see the change:
// a text they cannot read passes as before, and a refusal sends the person to the deterministic draft, never to a blocked screen.
import { addsName, claimsGrounded, datesIn, datesOrWeekdaysDiffer, headingAddsName, nameGuard, negationFlipped } from '@ludy/agent/member-vy';

export interface PortalDraftSource {
  projectName: string;
  portalLabel: string;
  meetingTitle: string;
  meetingDate: string;
  summary: string;
  decisions: readonly string[];
  items: readonly { title: string; whenDate: string | null }[];
}

// How much of the shorter sentence's words (three at least) the other holds before the two are read as the same statement.
const SAME_STATEMENT = 0.6;
const MIN_WORDS = 3;
const NEGATION_WORDS = new Set(['không', 'chưa', 'chẳng', 'đừng', 'chớ', 'not', 'no', 'never', 'cannot', 'without', 'nothing', 'nobody', 'none', 'neither']);

const sentencesOf = (text: string): string[] =>
  text
    .split(/(?<=[.!?。])\s+|\n+/u)
    .map((part) => part.replace(/^[\s\-*•#>]+/u, '').trim())
    .filter((part) => part !== '');

const wordsOf = (text: string): string[] => text.normalize('NFC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w !== '');
const contentWords = (sentence: string): Set<string> => new Set(wordsOf(sentence).filter((w) => [...w].length >= 2 && !NEGATION_WORDS.has(w)));

interface Prepared {
  text: string;
  words: Set<string>;
}
const prepare = (sentences: readonly string[]): Prepared[] => sentences.map((text) => ({ text, words: contentWords(text) })).filter((p) => p.words.size >= MIN_WORDS);

// The prepared sentence that says the most of what `sentence` says, with how much: the words they share over the words of the shorter, none when either has fewer than three.
function bestMatch(sentence: string, candidates: readonly Prepared[]): { text: string; share: number } | null {
  const words = contentWords(sentence);
  if (words.size < MIN_WORDS) return null;
  let best: { text: string; share: number } | null = null;
  for (const candidate of candidates) {
    let shared = 0;
    for (const w of words) if (candidate.words.has(w)) shared += 1;
    const share = shared / Math.min(words.size, candidate.words.size);
    if (share >= SAME_STATEMENT && (best === null || share > best.share)) best = { text: candidate.text, share };
  }
  return best;
}

const sourceSentences = (source: PortalDraftSource): string[] => [...sentencesOf(source.summary), ...source.decisions.flatMap(sentencesOf), ...source.items.flatMap((item) => sentencesOf(item.title))];

// Every text the draft may draw a word from: the minutes, the item dates and the labels the person chose.
function trustedText(source: PortalDraftSource): string {
  return [source.projectName, source.portalLabel, source.meetingTitle, source.meetingDate, source.summary, ...source.decisions, ...source.items.flatMap((item) => [item.title, item.whenDate ?? ''])]
    .filter((part) => part !== '')
    .join('\n');
}

// The words a polite client note capitalises without naming anyone ("Kính gửi Quý khách", "Dear Valued Customer", "Trân trọng", "The Team"): a source of words for the name check, never of names.
const POLITE_WORDS = 'Kính gửi Quý khách Quý vị Công ty Trân trọng Cảm ơn Dear Valued Customer Customers Client Clients Team Thanks Thank Regards Best Hello Hi The';

/** Whether the draft's title or body holds a capitalised name that neither the minutes nor the labels hold (a person or a company the model added). */
function portalDraftAddsName(source: PortalDraftSource, title: string, bodyMd: string): boolean {
  const sources = [trustedText(source), POLITE_WORDS];
  const guard = nameGuard(sources, { prose: true, foldMarks: true, headingSeparators: true });
  return headingAddsName(guard, title) || addsName(bodyMd, sources, { prose: true, foldMarks: true });
}

/** Whether a sentence of the draft says the opposite (a negation dropped or added) of the sentence of the minutes it is closest to, in either direction. Silent when no sentences match. */
function portalDraftFlipsNegation(source: PortalDraftSource, draft: string): boolean {
  const from = sourceSentences(source);
  const into = sentencesOf(draft);
  const preparedFrom = prepare(from);
  const preparedInto = prepare(into);
  for (const sentence of into) {
    const match = bestMatch(sentence, preparedFrom);
    if (match !== null && negationFlipped(match.text, sentence)) return true;
  }
  for (const sentence of from) {
    const match = bestMatch(sentence, preparedInto);
    if (match !== null && negationFlipped(sentence, match.text)) return true;
  }
  return false;
}

/** Whether the draft writes a date or a weekday that the minutes do not hold, or puts an item's name beside a date that is not its own (a date moved to another line). */
function portalDraftMovesDate(source: PortalDraftSource, title: string, bodyMd: string): boolean {
  const combined = `${title}\n${bodyMd}`;
  if (datesOrWeekdaysDiffer(trustedText(source), combined)) return true;
  const dated = source.items.flatMap((item) => {
    const words = contentWords(item.title);
    return item.whenDate === null || words.size < 2 ? [] : [{ words, whenDate: item.whenDate }];
  });
  for (const sentence of sentencesOf(bodyMd)) {
    if (datesIn(sentence).length === 0) continue;
    const words = contentWords(sentence);
    for (const item of dated) {
      let shared = 0;
      for (const w of item.words) if (words.has(w)) shared += 1;
      // The sentence names this item (most of its words) and writes a date: each date has to be the item's own or the meeting's ("Sau cuộc họp ngày 10/12, ... vào ngày 20/12"), never another item's.
      if (shared / item.words.size >= SAME_STATEMENT && datesOrWeekdaysDiffer(`${item.whenDate}\n${source.meetingDate}`, sentence)) return true;
    }
  }
  return false;
}

/** Whether the draft holds a quotation, a number in words or a weekday or relative date that the minutes and labels do not hold. */
function portalDraftClaimsUngrounded(source: PortalDraftSource, title: string, bodyMd: string): boolean {
  return !claimsGrounded(`${title}\n${bodyMd}`, trustedText(source));
}

export type PortalDraftChange = 'name' | 'negation' | 'date' | 'claim';

/** What the draft changed from the minutes, the first of the four checks that sees it, or null when it keeps the minutes' names, negations, dates and day words. */
export function portalDraftChange(source: PortalDraftSource, title: string, bodyMd: string): PortalDraftChange | null {
  if (portalDraftAddsName(source, title, bodyMd)) return 'name';
  if (portalDraftFlipsNegation(source, `${title}\n${bodyMd}`)) return 'negation';
  if (portalDraftMovesDate(source, title, bodyMd)) return 'date';
  if (portalDraftClaimsUngrounded(source, title, bodyMd)) return 'claim';
  return null;
}
