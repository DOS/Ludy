// SPDX-License-Identifier: AGPL-3.0-only
// A "confirmed" badge of a follow-up reply against the action item it is pinned to (#7190). meeting-followup-reply.ts proves the quote is a verbatim piece of the cited reply; it does not prove the
// quote is about THIS item. The recorder acts on a green badge, so a "confirmed" is accepted only when none of these holds, and the item then falls back to no_word like any other entry that fails a check:
//   - the reply sentence of the quote writes an amount, a decimal figure, a date or a weekday that the item's title and due date do not hold ("chốt 8 triệu" for an item of 10 million, "25/12 thì được" for
//     an item due 20/12);
//   - the quote writes a figure (a run of digits) that the item's title and due date do not hold ("8 thùng" for an item of 5 crates). A quote with no figure ("OK rồi, gửi qua nhé") still confirms an
//     item that has one;
//   - the quote leaves out a negation of its sentence ("Không đồng ý với thứ Sáu" cited as "đồng ý với thứ Sáu"), or starts right after a negation word;
//   - the quote is a bare thanks ("Cảm ơn anh"), which answers no item;
//   - the quote is only our own item words (#7534): every word of it, a thanks and a form of address aside, is a word of the item's title, owner or due day, so it can be our own mail quoted back and not
//     the customer's word ("Gửi hợp đồng bản cuối (Lan, thứ Sáu)" under an item of that very line). The mail's own heading and "Người phụ trách:" / "Hạn:" / "Owner:" / "Due:" labels and a full-width spelling do not free it. A quote with a word of its own ("OK", "ý", "được", a closing "nhé" or "ạ") is not refused.
// "disputed" is never refused here: a quote that contradicts the item is what a dispute is. Pure and deterministic, no model, no clock; a text the checks cannot read is not refused.
import { datesOrWeekdaysDiffer } from '../meeting-translation-dates.ts';
import { negationFlipped } from '../translation-negation.ts';
import { squashSpaces } from './meeting-ask.ts';
import { numbersIn } from './meeting-summary.ts';
import { decimalMoved } from './translation-decimals.ts';
import { amountsDisagree } from './translation-amounts.ts';
import { safeNormalize } from '../mark-run-cap.ts';

// The words of an action item the check reads: its title and due day, and its owner for the own-words check (#7534).
interface ReplyItemText {
  title: string;
  when: string;
  who?: string;
}

const sentencesOf = (text: string): string[] =>
  text
    .split(/(?<=[.!?。])\s+|\n+/u)
    .map((part) => part.trim())
    .filter((part) => part !== '');

// The sentences of the reply that hold the quote; the quote itself when it spans sentences (the checks then read only what it says).
function scopeOf(replyText: string, quote: string): string[] {
  const needle = squashSpaces(quote);
  const holding = sentencesOf(replyText).filter((sentence) => squashSpaces(sentence).includes(needle));
  return holding.length > 0 ? holding : [quote];
}

// A negation word right before the quote, with at most one comma or colon between them ("Không, đồng ý với thứ Sáu").
const NEGATION_BEFORE = /(?:^|[^\p{L}\p{N}_])(?:không|chưa|chẳng|đừng|chớ|not|no|never|cannot|without|nor|neither|[a-z]+n't)\s*[,:;]?\s*$/iu;

function startsAfterNegation(replyText: string, quote: string): boolean {
  const haystack = squashSpaces(replyText);
  const index = haystack.indexOf(squashSpaces(quote));
  return index > 0 && NEGATION_BEFORE.test(haystack.slice(0, index));
}

const THANKS = /(?<![\p{L}\p{N}_])(?:xin\s+)?(?:cảm\s+ơn|cám\s+ơn|thanks?(?:\s+you)?|thank\s+you|many\s+thanks)(?![\p{L}\p{N}_])/giu;
const POLITE = new Set(['anh', 'chị', 'em', 'bạn', 'ông', 'bà', 'cô', 'chú', 'ạ', 'nhé', 'nha', 'nhiều', 'rất', 'vâng', 'dạ', 'xin', 'trước', 'you', 'so', 'much', 'very', 'a', 'lot', 'all', 'again']);

const wordsOf = (text: string): string[] => safeNormalize(text, 'NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// A thanks that holds nothing of the item: after the thanks and the polite words are removed at most two words are left, no digit among them and none of the item's title.
function isBareThanks(quote: string, title: string): boolean {
  const folded = safeNormalize(quote, 'NFC').toLowerCase();
  if (!THANKS.test(folded)) return false;
  THANKS.lastIndex = 0;
  const rest = wordsOf(folded.replace(THANKS, ' ')).filter((word) => !POLITE.has(word));
  const titleWords = new Set(wordsOf(title).filter((word) => word.length >= 2));
  return rest.length <= 2 && !rest.some((word) => /\d/u.test(word) || titleWords.has(word));
}

// The words that address a person: our own mail writes them too (a greeting), so they prove nothing about who wrote the quote. A closing particle ("nhé", "ạ", "dạ", "vâng") is not here: our item line
// never holds one, so it is the customer's word and frees the quote.
const ADDRESS = new Set(['anh', 'chị', 'em', 'bạn', 'ông', 'bà', 'cô', 'chú', 'you']);

// The fixed words our follow-up mail prints around an item line ("Việc cần làm:" above the list, "Người phụ trách:" and "Hạn:" inside a line; `LABELS` in apps/kernel/src/followup-mail.ts, vi and en): the mail's
// own words and not the item's, so they are set aside like a form of address and the real text of the mail, heading included, is still our own words (#7534). A kernel test reads the renderer's `LABELS` and fails
// when one of its words is missing here, so a change of the mail's wording cannot drift from this list.
export const MAIL_LABEL_WORDS: ReadonlySet<string> = new Set(['việc', 'cần', 'làm', 'người', 'phụ', 'trách', 'hạn', 'action', 'items', 'owner', 'due']);

// Words compared in their compatibility form (NFKC), so a full-width letter or a ligature cannot make our own word look like another one.
const ownWordsOf = (text: string): string[] => wordsOf(safeNormalize(text, 'NFKC'));

// A quote made only of the item's own words (#7534): what is left after a thanks, the forms of address and the mail's owner and due labels are removed is a non-empty run of words that all appear in the item's
// title, owner or due day. It may be our own follow-up mail quoted back (an attribution in another locale, a client that quotes with `|`), so it grounds no "confirmed". A word the item does not hold ("ok",
// "được", "nhé") frees it.
function isOwnItemWords(item: ReplyItemText, quote: string): boolean {
  const rest = ownWordsOf(safeNormalize(quote, 'NFKC').replace(THANKS, ' ')).filter((word) => !ADDRESS.has(word) && !MAIL_LABEL_WORDS.has(word));
  if (rest.length === 0) return false;
  const own = new Set(ownWordsOf(`${item.title} ${item.who ?? ''} ${item.when}`));
  return rest.every((word) => own.has(word));
}

const stripZeros = (digits: string): string => digits.replace(/^0+(?=\d)/u, '');

// A figure of the quote that the item does not write (compared as written, leading zeros aside).
function quoteWritesForeignFigure(itemText: string, quote: string): boolean {
  const held = new Set(numbersIn(itemText).map(stripZeros));
  return numbersIn(quote).some((figure) => !held.has(stripZeros(figure)));
}

/** Whether a quote cited for "confirmed" is refused: it is only the item's own words, writes a figure the item does not hold or contradicts the item's amount, date or weekday, drops a negation of its sentence, or is a bare thanks. */
export function confirmationOffItem(item: ReplyItemText, replyText: string, quote: string): boolean {
  if (isBareThanks(quote, item.title)) return true;
  if (isOwnItemWords(item, quote)) return true;
  if (startsAfterNegation(replyText, quote)) return true;
  const itemText = `${item.title} ${item.when}`;
  if (quoteWritesForeignFigure(itemText, quote)) return true;
  // An amount is compared only when the item writes one ("Giao 5 thùng" has none, so a reply sum is not a contradiction of it).
  const itemHoldsAmount = amountsDisagree('', itemText);
  for (const sentence of scopeOf(replyText, quote)) {
    if (itemHoldsAmount && amountsDisagree(itemText, sentence)) return true;
    if (decimalMoved(itemText, sentence)) return true;
    if (datesOrWeekdaysDiffer(itemText, sentence)) return true;
    if (negationFlipped(sentence, quote)) return true;
  }
  return false;
}
