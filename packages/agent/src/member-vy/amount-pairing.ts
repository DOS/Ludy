// SPDX-License-Identifier: AGPL-3.0-only
// Which thing an amount belongs to (#7183). `amountsDisagree` compares the amounts of a text with those of its source as a SET: "giá thiết bị 80 triệu, phí lắp 50 triệu" written back as "giá thiết bị 50 triệu,
// phí lắp 80 triệu" holds the same two amounts, so the set check is silent although both sums sit on the wrong thing. This reads the text clause by clause: a clause that writes an amount is set against the
// clause of the source that speaks of the same thing (the one that shares the most content words with it, among the source clauses that write a figure at all), and is flagged when that clause does not hold
// its amounts. Pure and deterministic, no model, no clock; the caller drops the text the way it drops an invented figure.
//   - A clause ends at a sentence stop, a semicolon, a line break, a comma followed by a space, "và" or "and" (so "1,5 tỷ" and "2.000.000" stay whole).
//   - Content words are the letter runs of two or more letters, lower case, without the scale and currency words and a short list of function words: what is left names the thing ("giá thiết bị", "phí lắp").
//   - It stays silent unless the match is clear: at least two shared content words, and no tie (when several source clauses share the most words, one of them holding the amounts is enough). A clause that
//     shares fewer words with every figure clause of the source is another thing's and is left to the set check.
// Linear in the length of the texts: each clause is split once and the amounts are read for the best clause only.
import { amountsDisagree } from './translation-amounts.ts';
import { safeNormalize } from '../mark-run-cap.ts';

const CLAUSE_BREAKS = /[;\n]|[.!?,](?=\s|$)|\s(?:và|and)\s/gu;
const WORD = /\p{L}{2,}/gu;
// The words every amount carries (they say nothing about the thing) and the function words of both languages.
const SKIP = new Set([
  'triệu', 'trieu', 'nghìn', 'ngàn', 'nghin', 'tỷ', 'tỉ', 'trăm', 'tr', 'đồng', 'dong', 'vnd', 'usd', 'eur', 'đô', 'la', 'million', 'billion', 'thousand', 'hundred', 'trillion', 'bn',
  'và', 'là', 'của', 'cho', 'với', 'các', 'những', 'một', 'được', 'đã', 'sẽ', 'có', 'không', 'the', 'and', 'for', 'with', 'that', 'this', 'are', 'was', 'will', 'has', 'have', 'from', 'about',
]);
const MIN_SHARED = 2;
const MAX_CLAUSES = 400;

function clausesOf(text: string): string[] {
  return text.split(CLAUSE_BREAKS).map((c) => c.trim()).filter((c) => c !== '');
}

function wordsOf(clause: string): Set<string> {
  const out = new Set<string>();
  for (const m of clause.toLowerCase().matchAll(WORD)) if (!SKIP.has(m[0])) out.add(m[0]);
  return out;
}

/** Built once per source: whether a text writes an amount next to a thing of the source whose clause holds another amount ("giá thiết bị 50 triệu" where the source says 80 triệu for it). */
export function amountPairingGuard(source: string): (text: string) => boolean {
  const figured = clausesOf(safeNormalize(source, 'NFKC'))
    .filter((c) => /\d/.test(c))
    .slice(0, MAX_CLAUSES)
    .map((clause) => ({ clause, words: wordsOf(clause) }));
  if (figured.length === 0) return () => false;
  return (text) => {
    for (const clause of clausesOf(safeNormalize(text, 'NFKC')).slice(0, MAX_CLAUSES)) {
      if (!/\d/.test(clause)) continue;
      const words = wordsOf(clause);
      let best = 0;
      let leaders: string[] = [];
      for (const candidate of figured) {
        let shared = 0;
        for (const word of words) if (candidate.words.has(word)) shared += 1;
        if (shared > best) {
          best = shared;
          leaders = [candidate.clause];
        } else if (shared === best && shared > 0) leaders.push(candidate.clause);
      }
      if (best < MIN_SHARED) continue;
      if (leaders.every((leader) => amountsDisagree(leader, clause))) return true;
    }
    return false;
  };
}
