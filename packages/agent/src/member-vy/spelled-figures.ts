// SPDX-License-Identifier: AGPL-3.0-only
// Figures written in WORDS in a summary entry or a chapter title are grounded against the transcript like digits are (#12272, after #12013 and #9323). `checkSummary` and `checkChapters` refuse an entry that holds a digit run
// the transcript does not hold, but "bảy tỷ", "năm trăm triệu" or "hai mươi ba giờ" has no digit, so an amount, a count or an hour a model made up and wrote in words was kept whether or not anybody said it, with or without an injected line.
//
// The rule: read every spelled Vietnamese figure of the entry into its VALUE ("hai mươi ba giờ" is 23, "năm trăm triệu" is 500000000, "bốn triệu rưỡi" is 4500000) and drop the entry when a value is held by no figure of the transcript,
// spelled or in digits (a digit figure counts with the scale after it applied: "500 triệu" holds 500 and 500000000, "2tr" holds 2 and 2000000). Drop-only, one linear scan of the transcript (made on the first entry that has a spelled figure, so
// a call whose entries have none pays nothing), a set lookup for each figure of an entry. A deterministic check: it works with AI off.
//
// What is a figure: a run of number words that holds "mười", "mươi", "trăm" or a scale word with something before it ("năm trăm", "hai nghìn"), or a run followed by a unit word (giờ, phút, ngày, tuần, tháng, năm, đồng, người, ...).
// That keeps the ordinary words out: "một số khách", "hai bên", "năm nay", "hàng triệu người" (a scale alone is no figure), "thứ ba" (a weekday). A lone "một" is the article ("một tháng" is "a month"), so it is no figure either.
// Residue, by design (disclosed in the PR of #12272): a figure whose value some other line of the transcript holds, a paraphrase that changes the unit, slang ("củ", "chục", "lít"), a number spelled without accents, an English number word
// ("seven billion", left to the phrase check of the typed notes), digits in another script on the transcript side, and a figure whose value is above 9e15.
// Imports only the invisible-character strip and the normalizer, so any feature may use it.
import { stripStealthControls } from '../injection-guards.ts';
import { safeNormalize } from '../mark-run-cap.ts';

const DIGIT_WORDS: ReadonlyMap<string, number> = new Map([
  ['không', 0],
  ['một', 1],
  ['mốt', 1],
  ['hai', 2],
  ['ba', 3],
  ['bốn', 4],
  ['tư', 4],
  ['năm', 5],
  ['lăm', 5],
  ['sáu', 6],
  ['bảy', 7],
  ['tám', 8],
  ['chín', 9],
]);
const SCALE_WORDS: ReadonlyMap<string, number> = new Map([
  ['nghìn', 1e3],
  ['ngàn', 1e3],
  ['triệu', 1e6],
  ['tỷ', 1e9],
  ['tỉ', 1e9],
]);
// "phần trăm" (percent) is one word here, so its "trăm" is not a hundred.
const PERCENT = 'phầntrăm';
const UNIT_WORDS: ReadonlySet<string> = new Set([
  'giờ',
  'phút',
  'giây',
  'ngày',
  'tuần',
  'tháng',
  'quý',
  'năm',
  'đồng',
  'đô',
  PERCENT,
  'người',
  'lần',
  'chiếc',
  'cái',
  'bản',
  'việc',
  'khách',
  'đơn',
  'hợp',
  'tấn',
  'kg',
  'cân',
  'lít',
  'mét',
]);
// Scale words written short next to a digit figure: "500k", "2tr", "2 củ".
const SHORT_SCALES: ReadonlyMap<string, number> = new Map([
  ['k', 1e3],
  ['nghìn', 1e3],
  ['ngàn', 1e3],
  ['tr', 1e6],
  ['triệu', 1e6],
  ['củ', 1e6],
  ['tỷ', 1e9],
  ['tỉ', 1e9],
]);

// A number word that may start or continue a run: "linh" and "lẻ" (the zero of "một trăm linh năm") only continue one.
const isNumberWord = (word: string): boolean => DIGIT_WORDS.has(word) || SCALE_WORDS.has(word) || word === 'mười' || word === 'mươi' || word === 'trăm' || word === 'linh' || word === 'lẻ';
const startsRun = (word: string): boolean => isNumberWord(word) && word !== 'linh' && word !== 'lẻ';

function wordsOf(text: string): string[] {
  const read = safeNormalize(stripStealthControls(text), 'NFKC').toLowerCase().replace(/phần\s+trăm/gu, PERCENT);
  return read.split(/[^\p{L}\p{N}]+/u).filter((word) => word !== '');
}

/**
 * The values of the figures a text writes in words, each as the decimal text of the number: "Gửi lúc hai mươi ba giờ" gives ["23"], "năm trăm triệu một tháng" gives ["500000000"] ("một tháng" is a month), "bốn triệu rưỡi" gives ["4500000"].
 * A figure is a run of number words with a "mười", "mươi", "trăm" or a scale word in it (not alone: a scale or a hundred alone is "hàng triệu", "hàng trăm"), or a run followed by a unit word; a weekday ("thứ ba") and a lone "một" are none.
 */
export function spelledFigureValues(text: string): string[] {
  const words = wordsOf(text);
  const out: string[] = [];
  let at = 0;
  while (at < words.length) {
    if (!startsRun(words[at] as string)) {
      at += 1;
      continue;
    }
    // The longest run of number words that reads as ONE number: a digit word may follow only a ten, a hundred, a scale or a zero word, never another digit word ("hai năm" is two years, not a number).
    let end = at + 1;
    // "năm" right after a ten is the unit ("mười năm" is ten years; fifteen is "mười lăm"), and so is it after "hai mươi" ("hai mươi năm" is twenty years; twenty-five is "hai mươi lăm").
    while (end < words.length && isNumberWord(words[end] as string) && !(DIGIT_WORDS.has(words[end] as string) && DIGIT_WORDS.has(words[end - 1] as string)) && !(words[end] === 'năm' && (words[end - 1] === 'mươi' || words[end - 1] === 'mười'))) end += 1;
    let run = words.slice(at, end);
    const before = words[at - 1] ?? '';
    const next = words[end] ?? '';
    at = end;
    // A scale word that follows a digit figure written in digits ("500 triệu") belongs to that figure.
    if (SCALE_WORDS.has(run[0] as string) && /^\p{Nd}/u.test(before)) run = run.slice(1);
    if (run.length === 0) continue;
    // "một trăm năm" and "hai tỷ năm" end in the unit "năm" (a hundred years), not in the digit five ("một trăm linh năm" and "ba trăm năm mươi" keep it).
    if (run.length > 1 && run[run.length - 1] === 'năm' && (run[run.length - 2] === 'trăm' || SCALE_WORDS.has(run[run.length - 2] as string))) run = run.slice(0, -1);
    // "bảy tỷ một tháng": a lone digit word after a scale or a hundred, then a unit, is a phrase of its own ("một tháng"), not the last digit of the amount.
    let tail: string | null = null;
    const last = run[run.length - 1] as string;
    const beforeLast = run[run.length - 2] as string | undefined;
    if (run.length > 1 && DIGIT_WORDS.has(last) && beforeLast !== undefined && (SCALE_WORDS.has(beforeLast) || beforeLast === 'trăm') && UNIT_WORDS.has(next)) {
      tail = last;
      run = run.slice(0, -1);
    }
    const hasBig = run.some((word) => word === 'mươi' || word === 'mười' || word === 'trăm' || SCALE_WORDS.has(word));
    const alone = run.length === 1 && (SCALE_WORDS.has(run[0] as string) || run[0] === 'trăm');
    const tailUnit = tail === null ? next : (words[end] ?? '');
    const figure = !alone && (hasBig || UNIT_WORDS.has(tailUnit)) && before !== 'thứ' && !(run.length === 1 && (run[0] === 'một' || run[0] === 'mốt' || run[0] === 'không'));
    if (figure) {
      let total = 0;
      let group = 0;
      let digit = 0;
      let lastBig = 0;
      for (const word of run) {
        const d = DIGIT_WORDS.get(word);
        const scale = SCALE_WORDS.get(word);
        if (d !== undefined) digit = d;
        else if (word === 'mười') {
          group += 10;
          digit = 0;
        } else if (word === 'mươi') {
          group += (digit === 0 ? 1 : digit) * 10;
          digit = 0;
        } else if (word === 'trăm') {
          group += (digit === 0 ? 1 : digit) * 100;
          digit = 0;
          lastBig = 100;
        } else if (scale !== undefined) {
          group += digit;
          digit = 0;
          // A scale after a scale multiplies what was said ("hai nghìn tỷ" is 2000 billion).
          if (group === 0 && total > 0) total *= scale;
          else total += (group === 0 ? 1 : group) * scale;
          group = 0;
          lastBig = scale;
        }
      }
      let value = total + group + digit;
      // "hai triệu rưỡi" (2.5 million), "ba giờ rưỡi" (3:30): half of the last scale, a half of the unit.
      if (tail === null && (next === 'rưỡi' || (UNIT_WORDS.has(next) && words[end + 1] === 'rưỡi'))) value += lastBig > 0 ? lastBig / 2 : 0.5;
      out.push(String(value));
    }
    if (tail !== null && UNIT_WORDS.has(next) && tail !== 'một' && tail !== 'mốt') out.push(String(DIGIT_WORDS.get(tail)));
  }
  return out;
}

// A figure in digits with the scale after it: "1.500.000", "1,5 triệu", "500k", "2tr". Grouping dots and a decimal comma are both read, and both readings are held (a figure that could be 1500 or 1.5 holds both).
// The number always counts ("9h30" holds 9 and 30); the scale only when it ends there ("5 triệu", not the start of another word).
const DIGIT_FIGURE_RE = /(\p{Nd}+(?:[.,]\p{Nd}+)*)(?:\s*(nghìn|ngàn|triệu|tỷ|tỉ|tr|k|củ)(?![\p{L}]))?/gu;

/** The values of the figures a text writes in digits, as decimal text: "500 triệu" gives "500" and "500000000". */
export function digitFigureValues(text: string): string[] {
  const read = safeNormalize(stripStealthControls(text), 'NFKC').toLowerCase();
  const out: string[] = [];
  for (const match of read.matchAll(DIGIT_FIGURE_RE)) {
    const raw = match[1] as string;
    const scale = match[2] === undefined ? undefined : SHORT_SCALES.get(match[2]);
    const readings = new Set<number>([Number(raw.replace(/[.,]/gu, '')), Number(raw.replace(/\.(?=\p{Nd}{3}(?:\D|$))/gu, '').replace(',', '.')), Number(raw.replace(/,(?=\p{Nd}{3}(?:\D|$))/gu, ''))]);
    for (const n of readings) {
      if (!Number.isFinite(n)) continue;
      out.push(String(n));
      if (scale !== undefined) out.push(String(n * scale));
    }
  }
  return out;
}

/**
 * The guard of one call: `foreignSpelled(text)` is true when the text writes a figure in words whose value no figure of the transcript holds. The transcript is read once, on the first text that has a spelled figure.
 * A text with no spelled figure is never asked (its digits are the figure test of the caller).
 */
export function spelledFigureGuard(transcript: string): (text: string) => boolean {
  let held: Set<string> | null = null;
  return (text: string): boolean => {
    const said = spelledFigureValues(text);
    if (said.length === 0) return false;
    // By line, so that a run of number words never continues across two lines of the transcript.
    if (held === null) held = new Set(transcript.split('\n').flatMap((line) => [...spelledFigureValues(line), ...digitFigureValues(line)]));
    const known = held;
    return said.some((value) => !known.has(value));
  };
}
