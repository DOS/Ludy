// SPDX-License-Identifier: AGPL-3.0-only
// A "confirmed" badge of a follow-up reply against the action item it is pinned to (#7190). meeting-followup-reply.ts proves the quote is a verbatim piece of the cited reply; it does not prove the
// quote is about THIS item. The recorder acts on a green badge, so a "confirmed" is accepted only when none of these holds, and the item then falls back to no_word like any other entry that fails a check:
//   - the reply sentence of the quote writes an amount, a decimal figure, a date or a weekday that the item's title and due date do not hold ("chốt 8 triệu" for an item of 10 million, "25/12 thì được" for
//     an item due 20/12). Only a contradiction is refused: a quote with no figure ("OK rồi, gửi qua nhé") confirms an item that has one, as before;
//   - the quote leaves out a negation of its sentence ("Không đồng ý với thứ Sáu" cited as "đồng ý với thứ Sáu"), or starts right after a negation word;
//   - the quote is a bare thanks ("Cảm ơn anh"), which answers no item.
// "disputed" is never refused here: a quote that contradicts the item is what a dispute is. Pure and deterministic, no model, no clock; a text the checks cannot read is not refused.
import { datesOrWeekdaysDiffer } from '../meeting-translation-dates.ts';
import { negationFlipped } from '../translation-negation.ts';
import { squashSpaces } from './meeting-ask.ts';
import { decimalMoved } from './translation-decimals.ts';
import { amountsDisagree } from './translation-amounts.ts';

interface ReplyItemText {
  title: string;
  when: string;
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

const wordsOf = (text: string): string[] => text.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// A thanks that holds nothing of the item: after the thanks and the polite words are removed at most two words are left, no digit among them and none of the item's title.
function isBareThanks(quote: string, title: string): boolean {
  const folded = quote.normalize('NFC').toLowerCase();
  if (!THANKS.test(folded)) return false;
  THANKS.lastIndex = 0;
  const rest = wordsOf(folded.replace(THANKS, ' ')).filter((word) => !POLITE.has(word));
  const titleWords = new Set(wordsOf(title).filter((word) => word.length >= 2));
  return rest.length <= 2 && !rest.some((word) => /\d/u.test(word) || titleWords.has(word));
}

/** Whether a quote cited for "confirmed" is refused: it contradicts the item's amount, figure, date or weekday, drops a negation of its sentence, or is a bare thanks. */
export function confirmationOffItem(item: ReplyItemText, replyText: string, quote: string): boolean {
  if (isBareThanks(quote, item.title)) return true;
  if (startsAfterNegation(replyText, quote)) return true;
  const itemText = `${item.title} ${item.when}`;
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
