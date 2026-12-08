// SPDX-License-Identifier: AGPL-3.0-only
// What a rewrite of published minutes for a client may not change (#7192, from the AI integration audit): a name nobody said, a negation turned around, a date or a weekday of another item, and a
// number in words or a day word the minutes do not hold. The portal draft check (meeting-portal-update.ts) already refuses links, contacts, directives and digits outside the minutes; these
// are the checks the summary and translation features have, applied to a text a customer reads. All of them are code on the model's text, linear in it, and say "no" only when they can see the change:
// a text they cannot read passes as before, and a refusal sends the person to the deterministic draft, never to a blocked screen.
import { addsName, headingAddsName, nameGuard, norm, titleCaseUngrounded, wordsOf } from './added-names.ts';
import { dayWordsGrounded } from './day-words.ts';
import { numberWordsIn } from './injection-guards.ts';
import { datesIn, datesOrWeekdaysDiffer } from './meeting-translation-dates.ts';
import { negationFlippedAgainst } from './translation-negation.ts';

export interface PortalDraftSource {
  projectName: string;
  portalLabel: string;
  meetingTitle: string;
  meetingDate: string;
  summary: string;
  decisions: readonly string[];
  items: readonly { title: string; whenDate: string | null }[];
}

// How much of an item's words a sentence holds before it is read as naming that item.
const SAME_STATEMENT = 0.6;
const NEGATION_WORDS = new Set(['không', 'chưa', 'chẳng', 'đừng', 'chớ', 'not', 'no', 'never', 'cannot', 'without', 'nothing', 'nobody', 'none', 'neither']);

const sentencesOf = (text: string): string[] =>
  text
    .split(/(?<=[.!?。])\s+|\n+/u)
    .map((part) => part.replace(/^[\s\-*•#>]+/u, '').trim())
    .filter((part) => part !== '');

const contentWords = (sentence: string): Set<string> => new Set(wordsOf(sentence).map(norm).filter((w) => [...w].length >= 2 && !NEGATION_WORDS.has(w)));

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
export function portalDraftAddsName(source: PortalDraftSource, title: string, bodyMd: string): boolean {
  const sources = [trustedText(source), POLITE_WORDS];
  const guard = nameGuard(sources, { prose: true, foldMarks: true, headingSeparators: true });
  // A title in Title Case or ALL CAPS is not read by the guard above, so each of its capitalised words must be one of the minutes or the polite words (#7500).
  return headingAddsName(guard, title) || titleCaseUngrounded(sources, { prose: true, foldMarks: true })(title) || addsName(bodyMd, sources, { prose: true, foldMarks: true });
}

/** Whether the draft turns around a negation of the minutes (one dropped or one added): each clause of the draft against the clause of the minutes it shares the most words with, and each line of the minutes against the draft. Silent when it cannot tell. */
export function portalDraftFlipsNegation(source: PortalDraftSource, draft: string): boolean {
  const lines = sourceSentences(source);
  if (negationFlippedAgainst(lines.join('\n'), draft)) return true;
  return lines.some((line) => negationFlippedAgainst(draft, line));
}

/** Whether the draft writes a date or a weekday that the minutes do not hold, or puts an item's name beside a date that is not its own (a date moved to another line). */
export function portalDraftMovesDate(source: PortalDraftSource, title: string, bodyMd: string): boolean {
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

/** Whether the draft holds a weekday or relative day, or a number in words ("ba tuần"), that the minutes and labels do not hold. */
export function portalDraftClaimsUngrounded(source: PortalDraftSource, title: string, bodyMd: string): boolean {
  const draft = `${title}\n${bodyMd}`;
  const cited = trustedText(source);
  if (!dayWordsGrounded(draft, cited)) return true;
  const held = new Set(numberWordsIn(cited));
  return numberWordsIn(draft).some((word) => !held.has(word));
}

// The count of decisions or of action items the draft may state, only as a count (#7193). The digit allow-list of meeting-portal-update.ts admits a number equal to the decision count, the item count,
// a date part or a digit of a label wherever it stands, so "gia hạn thêm 3 ngày" passed when the item count was 3. A digit that is allowed only because it is a count must stand next to the noun of
// what it counts (3 quyết định, 3 agreed decisions, 3 hạng mục, 3 việc cần làm, 3 action items), at most one word away and not before a unit of time. Anything else with that digit is another claim.
// The text after the digit is cut to 60 characters, and the pattern holds at most one free word: no backtracking on the model's text.
const NOT_A_UNIT = '(?!(?:ngày|tuần|tháng|quý|năm|giờ|phút|days?|weeks?|months?|years?|hours?|minutes?)(?![\\p{L}]))';
const COUNT_NOUNS = {
  decisions: new RegExp(`^\\s+${NOT_A_UNIT}(?:\\p{L}+\\s+)?(?:quyết\\s+định|quyet\\s+dinh|decisions?)(?![\\p{L}])`, 'iu'),
  items: new RegExp(
    `^\\s+${NOT_A_UNIT}(?:\\p{L}+\\s+)?(?:hạng\\s+mục|hang\\s+muc|công\\s+việc|đầu\\s+việc|việc|nhiệm\\s+vụ|nhiem\\s+vu|hành\\s+động|action\\s+items?|items?|tasks?|follow-?ups?)(?![\\p{L}])`,
    'iu',
  ),
};
const NUMBER_TOKEN = /\p{Nd}+(?:[.,]\p{Nd}+)*/gu;

/**
 * Whether a digit of the draft that is allowed only as a count (`countOnly`: the numbers the allow-list admits only because they equal a count) stands somewhere other than next to the noun of that
 * count. `counts` are the decision count and the action item count the allow-list was built from.
 */
export function portalDraftMisplacesCount(counts: { decisions: number; items: number }, countOnly: readonly string[], title: string, bodyMd: string): boolean {
  if (countOnly.length === 0) return false;
  const only = new Set(countOnly);
  const draft = `${title}\n${bodyMd}`.normalize('NFKC');
  for (const match of draft.matchAll(NUMBER_TOKEN)) {
    if (!only.has(match[0])) continue;
    const value = /^\d+$/.test(match[0]) ? Number(match[0]) : Number.NaN;
    const start = (match.index ?? 0) + match[0].length;
    const after = draft.slice(start, start + 60);
    const fits = (value === counts.decisions && COUNT_NOUNS.decisions.test(after)) || (value === counts.items && COUNT_NOUNS.items.test(after));
    if (!fits) return true;
  }
  return false;
}
