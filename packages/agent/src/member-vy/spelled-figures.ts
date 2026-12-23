// SPDX-License-Identifier: AGPL-3.0-only
// Figures written in WORDS in a summary entry or a chapter title are grounded against the transcript like digits are (#12272, after #12013 and #9323). `checkSummary` and `checkChapters` refuse an entry that holds a digit run
// the transcript does not hold, but "bảy tỷ", "năm trăm triệu" or "hai mươi ba giờ" has no digit, so an amount, a count or an hour a model made up and wrote in words was kept whether or not anybody said it, with or without an injected line.
//
// The rule: read every spelled Vietnamese figure of the entry into its VALUE ("hai mươi ba giờ" is 23, "năm trăm triệu" is 500000000, "bốn triệu rưỡi" is 4500000) and drop the entry when no reading of it is held by a figure of the
// transcript, spelled or in digits (a digit figure counts with the scale after it applied: "500 triệu" holds 500 and 500000000, "2tr" holds 2 and 2000000). Drop-only, one linear scan of the transcript (made on the first entry that has a
// spelled figure, so a call whose entries have none pays nothing), a set lookup for each figure of an entry. A deterministic check: it works with AI off.
//
// A figure has more than one READING when the language does: "một tỷ hai" is 1,000,000,002 and 1.2 billion, "một trăm hai nghìn" is 102,000 and 120,000, "hai giờ" is 2 and 14 o'clock, "hai giờ ba mươi" is also 2.5; the digits are read the same way
// ("1tr5", "1 triệu 5", "4 triệu rưỡi", "5 trăm nghìn", "2h30", "14:30"). An entry is dropped only when NONE of its readings is held, so the check stays on the safe side of an honest rewording. A figure after "khoảng", "gần", "hơn", "trên",
// "dưới", "tầm", "chừng" or "ước" is a round figure: it is held when the transcript holds a number within a quarter of it (a factor of 1.25).
//
// What is a figure: a run of number words that holds "mười", "mươi", "trăm" or a scale word with something before it ("năm trăm", "hai nghìn"), or a run followed by a unit word (giờ, phút, ngày, tuần, tháng, năm, đồng, người, ...).
// That keeps the ordinary words out: "một số khách", "hai bên", "năm nay", "hàng triệu người" (a scale alone is no figure), "thứ ba" (a weekday), a lone "một" (the article: "một tháng" is "a month"), and a capitalized digit word right after "anh", "chị",
// "ông", "bà", "cô", "chú" and the like, which is a Southern nickname ("chị Ba hợp đồng", "anh Năm khách quen"; "cho em hai tuần" and "anh em năm người" are counts).
// Residue, by design (disclosed in the PR of #12272): a figure whose value some other line of the transcript holds, a paraphrase that changes the unit, slang ("củ", "chục", "lít"), a number spelled without accents, an English number word
// ("seven billion", left to the phrase check of the typed notes), digits in another script on the transcript side, a figure whose value is above 9e15, and a decimal comma that moves a figure by ten ("1,5 triệu" holds 15 and 1.5).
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
// What a digit word right after one of these is: a nickname ("chị Ba", "anh Năm"), never a figure.
const KINSHIP: ReadonlySet<string> = new Set(['anh', 'chị', 'em', 'ông', 'bà', 'cô', 'chú', 'bác', 'cậu', 'dì', 'thím', 'mợ']);
// What makes the figure after it a round one ("xấp xỉ" is two words).
// How near a number the transcript holds must be to ground a round figure: from a quarter below to a quarter above (a factor of 1.25).
const ROUND_BAND = 1.25;
const APPROXIMATORS: ReadonlySet<string> = new Set(['khoảng', 'gần', 'hơn', 'trên', 'dưới', 'tầm', 'chừng', 'ước', 'xỉ']);

// A number word that may start or continue a run: "linh" and "lẻ" (the zero of "một trăm linh năm") and "phẩy" (the decimal point, "hai phẩy năm") only continue one.
const isNumberWord = (word: string): boolean => DIGIT_WORDS.has(word) || SCALE_WORDS.has(word) || word === 'mười' || word === 'mươi' || word === 'trăm' || word === 'linh' || word === 'lẻ' || word === 'phẩy';
const startsRun = (word: string): boolean => isNumberWord(word) && word !== 'linh' && word !== 'lẻ' && word !== 'phẩy';

// A number as text, without the noise of a floating point sum ("2.3333333333333335" and the same number computed another way are one number).
const fmt = (value: number): string => String(Number(value.toPrecision(12)));

function wordsOf(text: string): string[] {
  const read = safeNormalize(stripStealthControls(text), 'NFKC').toLowerCase().replace(/phần\s+trăm/gu, PERCENT);
  return read.split(/[^\p{L}\p{N}]+/u).filter((word) => word !== '');
}

/** One figure a text writes in words: the readings of it (the first is the literal one), whether it is a round figure ("khoảng", "gần", "hơn"), and the unit that follows it. */
export interface SpelledFigure {
  readonly readings: readonly string[];
  readonly approx: boolean;
  readonly unit: string;
}

/**
 * The value of a run of number words, as the literal reading and the colloquial one: after a hundred a lone digit word is the tens ("một trăm hai" is 120), and at the end of a run after a scale it is a tenth of that scale ("một tỷ hai" is 1.2 billion).
 * A decimal point ("hai phẩy năm triệu") has one reading. `null` when the run says no number.
 */
function readRun(run: readonly string[]): { literal: number; colloquial: number | null } | null {
  const point = run.indexOf('phẩy');
  if (point >= 0) {
    const left = readRun(run.slice(0, point));
    if (left === null) return null;
    let at = point + 1;
    let fraction = '';
    while (at < run.length && DIGIT_WORDS.has(run[at] as string)) {
      fraction += String(DIGIT_WORDS.get(run[at] as string));
      at += 1;
    }
    if (fraction === '') return null;
    let scale = 1;
    for (; at < run.length; at += 1) {
      const s = SCALE_WORDS.get(run[at] as string);
      if (s === undefined) return null;
      scale *= s;
    }
    return { literal: (left.literal + Number(`0.${fraction}`)) * scale, colloquial: null };
  }
  const read = (colloquial: boolean): number => {
    let total = 0;
    let group = 0;
    let digit: number | null = null;
    let lastScale = 0;
    for (let i = 0; i < run.length; i += 1) {
      const word = run[i] as string;
      const d = DIGIT_WORDS.get(word);
      const scale = SCALE_WORDS.get(word);
      const last = i === run.length - 1;
      if (d !== undefined) {
        const previous = run[i - 1];
        const endsGroup = last || SCALE_WORDS.has(run[i + 1] as string);
        if (colloquial && endsGroup && previous === 'trăm') group += d * 10;
        else if (colloquial && last && previous !== undefined && SCALE_WORDS.has(previous) && lastScale > 0) total += (d * lastScale) / 10;
        else digit = d;
      } else if (word === 'mười') {
        group += 10;
        digit = null;
      } else if (word === 'mươi') {
        group += (digit === null ? 1 : digit) * 10;
        digit = null;
      } else if (word === 'trăm') {
        // "không trăm" is a hundred of nothing ("hai nghìn không trăm hai mươi sáu" is 2026), not a hundred.
        group += (digit === null ? 1 : digit) * 100;
        digit = null;
      } else if (scale !== undefined) {
        group += digit ?? 0;
        digit = null;
        // A scale after a scale multiplies what was said ("hai nghìn tỷ" is 2000 billion).
        if (group === 0 && total > 0) total *= scale;
        else total += (group === 0 ? 1 : group) * scale;
        group = 0;
        lastScale = scale;
      }
    }
    return total + group + (digit ?? 0);
  };
  const literal = read(false);
  const colloquial = read(true);
  return { literal, colloquial: colloquial === literal ? null : colloquial };
}

interface Found {
  figure: SpelledFigure;
  // The words the figure covers, [from, to), and its literal value.
  from: number;
  to: number;
  value: number;
}

/** The figures a text writes in words, with their readings (see the head of this file for what is a figure). */
export function spelledFigures(text: string, shift = true): SpelledFigure[] {
  const words = wordsOf(text);
  // The same words as written (case kept), to tell a nickname ("chị Ba") from a count ("cho em hai tuần"): only a digit word that starts with a capital letter right after a kinship word is a name.
  const cased = safeNormalize(stripStealthControls(text), 'NFKC').replace(/phần\s+trăm/giu, PERCENT).split(/[^\p{L}\p{N}]+/u).filter((word) => word !== '');
  const found: Found[] = [];
  let at = 0;
  while (at < words.length) {
    if (!startsRun(words[at] as string)) {
      at += 1;
      continue;
    }
    const from = at;
    // The longest run of number words that reads as ONE number: a digit word may follow only a ten, a hundred, a scale or a zero word, never another digit word ("hai năm" is two years, not a number), except the digits after a decimal point.
    let end = at + 1;
    let afterPoint = false;
    while (end < words.length && isNumberWord(words[end] as string)) {
      const word = words[end] as string;
      const previous = words[end - 1] as string;
      if (DIGIT_WORDS.has(word) && DIGIT_WORDS.has(previous) && !afterPoint) break;
      // "năm" right after a ten is the unit ("mười năm" is ten years; fifteen is "mười lăm"), and so is it after "hai mươi" ("hai mươi năm" is twenty years; twenty-five is "hai mươi lăm").
      if (word === 'năm' && (previous === 'mươi' || previous === 'mười') && !afterPoint) break;
      if (word === 'phẩy') afterPoint = true;
      end += 1;
    }
    let run = words.slice(at, end);
    const before = words[at - 1] ?? '';
    let next = words[end] ?? '';
    at = end;
    // A scale word that follows a digit figure written in digits ("500 triệu") belongs to that figure.
    if (SCALE_WORDS.has(run[0] as string) && /^\p{Nd}/u.test(before)) run = run.slice(1);
    if (run.length === 0) continue;
    // "một trăm năm" and "hai tỷ năm" end in the unit "năm" (a hundred years), not in the digit five ("một trăm linh năm" and "ba trăm năm mươi" keep it).
    if (run.length > 1 && run[run.length - 1] === 'năm' && (run[run.length - 2] === 'trăm' || SCALE_WORDS.has(run[run.length - 2] as string))) {
      run = run.slice(0, -1);
      next = 'năm';
    }
    // "bảy tỷ một tháng": a lone digit word after a scale or a hundred, then a unit, is a phrase of its own ("một tháng"), not the last digit of the amount; the amount keeps the colloquial reading too ("một tỷ hai đồng").
    let tail: string | null = null;
    const last = run[run.length - 1] as string;
    const beforeLast = run[run.length - 2] as string | undefined;
    if (run.length > 1 && DIGIT_WORDS.has(last) && beforeLast !== undefined && (SCALE_WORDS.has(beforeLast) || beforeLast === 'trăm') && UNIT_WORDS.has(next)) {
      tail = last;
      run = run.slice(0, -1);
    }
    const hasBig = run.some((word) => word === 'mươi' || word === 'mười' || word === 'trăm' || SCALE_WORDS.has(word));
    const alone = run.length === 1 && (SCALE_WORDS.has(run[0] as string) || run[0] === 'trăm');
    const article = run.length === 1 && (run[0] === 'một' || run[0] === 'mốt' || run[0] === 'không');
    const nickname = run.length === 1 && DIGIT_WORDS.has(run[0] as string) && KINSHIP.has(before) && cased.length === words.length && /^\p{Lu}\p{Ll}/u.test(cased[from] ?? '');
    if (!alone && !article && !nickname && before !== 'thứ' && (hasBig || UNIT_WORDS.has(next))) {
      const read = readRun(run);
      if (read !== null) {
        const lastBig = SCALE_WORDS.get(run[run.length - 1] as string) ?? (run[run.length - 1] === 'trăm' ? 100 : 0);
        // "hai triệu rưỡi" (2.5 million), "ba giờ rưỡi" (3:30): half of the last scale, a half of the unit.
        const half = tail === null && (next === 'rưỡi' || (UNIT_WORDS.has(next) && words[end + 1] === 'rưỡi')) ? (lastBig > 0 ? lastBig / 2 : 0.5) : 0;
        const value = read.literal + half;
        const readings = [value];
        if (read.colloquial !== null) readings.push(read.colloquial + half);
        if (tail !== null && lastBig > 0) readings.push(value + ((DIGIT_WORDS.get(tail) as number) * lastBig) / 10);
        found.push({ figure: { readings: readings.map(fmt), approx: APPROXIMATORS.has(before), unit: tail === null ? next : '' }, from, to: end, value });
      }
    }
    if (tail !== null && tail !== 'một' && tail !== 'mốt') {
      const value = DIGIT_WORDS.get(tail) as number;
      found.push({ figure: { readings: [fmt(value)], approx: false, unit: next }, from: end - 1, to: end, value });
    }
  }
  // An hour: "hai giờ" is 2 and 14 o'clock, and "hai giờ ba mươi" or "hai giờ rưỡi" is 2.5 (and 14.5).
  for (let i = 0; i < found.length; i += 1) {
    const hour = found[i] as Found;
    if (hour.figure.unit !== 'giờ') continue;
    const readings = new Set(hour.figure.readings);
    const candidates = hour.figure.readings.map(Number);
    const minutes = found[i + 1];
    if (minutes !== undefined && minutes.from === hour.to + 1 && minutes.value >= 0 && minutes.value < 60) candidates.push(hour.value + minutes.value / 60);
    for (const h of candidates) {
      readings.add(fmt(h));
      // The other half of the day is a reading of the TRANSCRIPT's hour only: the transcript side already says it in digits and words, and an entry's own hour shifted would let a made-up hour match a plain count ("hai mươi ba giờ" for "11 người").
      if (!shift) continue;
      if (h < 12.5) readings.add(fmt(h + 12));
      else if (h > 12) readings.add(fmt(h - 12));
    }
    found[i] = { ...hour, figure: { ...hour.figure, readings: [...readings] } };
  }
  return found.map((entry) => entry.figure);
}

/** The first (literal) reading of each figure a text writes in words, as the decimal text of the number: "Gửi lúc hai mươi ba giờ" gives ["23"], "năm trăm triệu một tháng" gives ["500000000"], "bốn triệu rưỡi" gives ["4500000"]. */
export function spelledFigureValues(text: string): string[] {
  return spelledFigures(text).map((figure) => figure.readings[0] as string);
}

// A figure in digits with what can follow it: "1.500.000", "1,5 triệu", "500k", "2tr", "5 trăm nghìn", "4 triệu rưỡi", "2 năm rưỡi", "1tr5", "1 triệu 5". The number always counts ("9h30" holds 9 and 30); the scale only when it ends there.
const DIGIT_FIGURE_RE =
  /(\p{Nd}+(?:[.,]\p{Nd}+)*)(?:\s*(trăm))?(?:\s*(nghìn|ngàn|triệu|tỷ|tỉ|tr|k|củ)(?![\p{L}])(?:(?<=tr|k)(\p{Nd}{1,3})(?!\p{Nd})|\s+(\p{Nd}{1,3})(?!\p{Nd}|[.,]\p{Nd}))?)?(\s*(?:(?:giờ|tiếng|năm|tháng|ngày|tuần|phút|h)\s*)?rưỡi)?/gu;
// A time: "14:30", "2h30", "9 giờ 30", "14 giờ".
const TIME_RE = /(\p{Nd}{1,2})\s*(?::|h(?![\p{L}])|giờ)\s*(\p{Nd}{1,2})?/gu;

/** The values of the figures a text writes in digits, as decimal text: "500 triệu" gives "500" and "500000000", "1tr5" gives 1500000, "2h30" gives 2, 30, 2.5 and 14.5. */
export function digitFigureValues(text: string): string[] {
  const read = safeNormalize(stripStealthControls(text), 'NFKC').toLowerCase();
  const out: string[] = [];
  for (const match of read.matchAll(DIGIT_FIGURE_RE)) {
    const raw = match[1] as string;
    const hundred = match[2] !== undefined;
    const scale = match[3] === undefined ? undefined : SHORT_SCALES.get(match[3]);
    const glued = match[4] ?? match[5];
    const half = match[6] !== undefined;
    const readings = new Set<number>([Number(raw.replace(/[.,]/gu, '')), Number(raw.replace(/\.(?=\p{Nd}{3}(?:\D|$))/gu, '').replace(',', '.')), Number(raw.replace(/,(?=\p{Nd}{3}(?:\D|$))/gu, ''))]);
    for (const n of readings) {
      if (!Number.isFinite(n)) continue;
      out.push(fmt(n));
      const base = hundred ? n * 100 : n;
      if (hundred) out.push(fmt(base));
      if (scale !== undefined) {
        out.push(fmt(base * scale));
        if (glued !== undefined) out.push(fmt(base * scale + (Number(glued) * scale) / 10 ** glued.length));
        if (half) out.push(fmt(base * scale + scale / 2));
      } else if (half) out.push(fmt(base + 0.5));
    }
  }
  for (const match of read.matchAll(TIME_RE)) {
    const hour = Number(match[1]);
    const minutes = match[2] === undefined ? null : Number(match[2]);
    for (const h of minutes === null ? [hour] : [hour, hour + minutes / 60]) {
      out.push(fmt(h));
      if (h < 12.5) out.push(fmt(h + 12));
      else if (h > 12) out.push(fmt(h - 12));
    }
    if (minutes !== null) out.push(fmt(minutes));
  }
  return out;
}

/**
 * The guard of one call: `foreignSpelled(text)` is true when the text writes a figure in words that no figure of the transcript holds, by any reading. The transcript is read once, on the first text that has a spelled figure.
 * A text with no spelled figure is never asked (its digits are the figure test of the caller).
 */
export function spelledFigureGuard(transcript: string): (text: string) => boolean {
  let held: Set<string> | null = null;
  let heldNumbers: number[] = [];
  // A round figure is held when the transcript holds a number within a quarter of it ("gần năm trăm triệu" for 480 triệu, "hơn hai mươi" for 23 or 24; not "gần bốn tỷ" for 2 tỷ).
  const near = (value: number): boolean => {
    let low = 0;
    let high = heldNumbers.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if ((heldNumbers[mid] as number) < value / ROUND_BAND) low = mid + 1;
      else high = mid;
    }
    return low < heldNumbers.length && (heldNumbers[low] as number) <= value * ROUND_BAND;
  };
  return (text: string): boolean => {
    const said = spelledFigures(text, false);
    if (said.length === 0) return false;
    if (held === null) {
      // By line, so that a run of number words never continues across two lines of the transcript.
      held = new Set(transcript.split('\n').flatMap((line) => [...spelledFigures(line).flatMap((figure) => figure.readings), ...digitFigureValues(line)]));
      heldNumbers = [...held].map(Number).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
    }
    const known = held;
    return said.some((figure) => !figure.readings.some((reading) => known.has(reading)) && !(figure.approx && figure.readings.some((reading) => near(Number(reading)))));
  };
}
