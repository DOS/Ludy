// SPDX-License-Identifier: AGPL-3.0-only
// Whether the next step of a deal update is about the action item whose due date it takes (#7185). The date of the step is never the model's: it is the date of the numbered action item the model points at.
// Nothing checked that the step is about that item, so {"text": "Gửi báo giá cho chị Hoa", "item": 2} with item 2 "Ký hợp đồng" due 20/12 made a task due on 20/12 for the wrong job (the "line moved" case that
// refuseMoved covers for translations). The step is tied to its item when it shares the key words of the item's title (at least half of them, the function words, honorifics and one-letter words left out) and
// no other item shares more. A step that is not tied keeps its text, loses its date and names no item; the recorder reads it, edits it and sets the day by hand. Pure code, no model, linear in the texts.
import { safeNormalize } from '../mark-run-cap.ts';

// Function words, honorifics and the generic "khách" (customer), folded the way the words are compared: they say nothing about which action item a step is about.
const FUNCTION_WORDS = new Set([
  'cho', 'va', 'voi', 'cua', 'de', 've', 'cac', 'nhung', 'mot', 'nay', 'do', 'la', 'co', 'duoc', 'se', 'da', 'vao', 'trong', 'o', 'tai', 'ben',
  'anh', 'chi', 'em', 'ong', 'ba', 'chu', 'ban', 'khach', 'the', 'an', 'to', 'for', 'and', 'of', 'with', 'on', 'in', 'at', 'by', 'from', 'mr', 'mrs', 'ms',
]);

const fold = (text: string): string => safeNormalize(text, 'NFD').replace(/\p{M}/gu, '').replace(/đ/gu, 'd').toLowerCase();

function keyWords(text: string): Set<string> {
  return new Set((fold(text).match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => [...word].length >= 2 && !FUNCTION_WORDS.has(word)));
}

const sharedWith = (stepWords: ReadonlySet<string>, title: string): { shared: number; total: number } => {
  const words = keyWords(title);
  let shared = 0;
  for (const word of words) if (stepWords.has(word)) shared += 1;
  return { shared, total: words.size };
};

/** Whether the step text is about the action item at `index` of `items`: it holds at least half of the key words of that title and no other title shares more of them with the step. */
export function stepTiesToItem(stepText: string, items: ReadonlyArray<{ title: string }>, index: number): boolean {
  const picked = items[index];
  if (picked === undefined) return false;
  const stepWords = keyWords(stepText);
  const own = sharedWith(stepWords, picked.title);
  if (own.total === 0 || own.shared < Math.ceil(own.total / 2)) return false;
  return !items.some((other, at) => at !== index && sharedWith(stepWords, other.title).shared > own.shared);
}
