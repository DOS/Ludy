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
// "dưới", "tầm", "chừng" or "ước" is a round figure: it is held when the transcript holds a number within a quarter of it (a factor of 1.25), respecting direction for "hơn"/"trên" and "dưới".
//
// What is a figure: a run of number words that holds "mười", "mươi", "trăm" or a scale word with something before it ("năm trăm", "hai nghìn"), or a run followed by a unit word (giờ, tiếng, phút, ngày, tuần, tháng, năm, đồng, người, ...).
// That keeps the ordinary words out: "một số khách", "hai bên", "năm nay", "hàng triệu người" (a scale alone is no figure unless followed by "rưỡi"), "thứ ba" (a weekday), a lone "một" (the article: "một tháng" is "a month", except "một phần trăm" and "một <unit> rưỡi"),
// a lone "tư" ("đầu tư năm trăm triệu"), a year-context "năm" ("cuối năm hợp đồng"), and a capitalized digit word right after "anh", "chị", "ông", "bà", "cô", "chú" and the like, which is a Southern nickname ("chị Ba hợp đồng", "anh Năm khách quen"; "cho em hai tuần" and "anh em năm người" are counts).
// Residue, by design (disclosed in the PR of #12272): a figure whose value some other line of the transcript holds, a paraphrase that changes the unit, slang ("củ", "chục", "lít"), a number spelled without accents, an English number word
// ("seven billion", left to the phrase check of the typed notes), digits in another script on the transcript side, a figure whose value is above 9e15, and a decimal comma that moves a figure by ten ("1,5 triệu" holds 15 and 1.5).
// Imports only the invisible-character strip and the normalizer, so any feature may use it.
import { stripInvisibleFormat } from '../injection-guards.ts';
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
const CURRENCY_UNITS: ReadonlySet<string> = new Set(['đồng', 'đô', PERCENT]);
const UNIT_WORDS: ReadonlySet<string> = new Set([
  'giờ',
  'tiếng',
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
// Words right before "năm" that make a lone "năm" mean "year" rather than 5 ("cuối năm hợp đồng", "một năm hợp đồng").
const YEAR_BEFORE: ReadonlySet<string> = new Set(['cuối', 'đầu', 'giữa', 'mỗi', 'hàng', 'sang', 'suốt', 'một']);
// Words right after "<scale> năm" that confirm "năm" is the unit "years" rather than the colloquial half-scale ("một tỷ năm trước" vs "một tỷ năm" = 1.5B).
const YEAR_AFTER: ReadonlySet<string> = new Set(['nay', 'ngoái', 'trước', 'sau', 'tới', 'qua']);
// Period cues that fix a 12-hour clock time to the morning so "11 giờ sáng" / "11h sáng" never shifts to 23.
const MORNING_AFTER: ReadonlySet<string> = new Set(['sáng', 'am']);
// How near a number the transcript holds must be to ground a round figure: from a quarter below to a quarter above (a factor of 1.25).
const ROUND_BAND = 1.25;
const APPROXIMATORS: ReadonlySet<string> = new Set(['khoảng', 'gần', 'hơn', 'trên', 'dưới', 'tầm', 'chừng', 'ước', 'xỉ']);
const APPROX_MORE: ReadonlySet<string> = new Set(['hơn', 'trên']);
const APPROX_LESS: ReadonlySet<string> = new Set(['dưới']);

// Invisible fillers that must separate words rather than gluing them ("bảy\u3164tỷ" -> "bảy tỷ").
const FILLER_SPACE_RE = /[\u115F\u1160\u2800\u3164\uFFA0]+/gu;
// Letter-adjacent hyphens/underscores ("bảy-tỷ", "năm-trăm-triệu", "bảy_tỷ") act as word spaces rather than clause boundaries.
const INTRA_WORD_SEP_RE = /(?<=\p{L})[-_\u2010\u2011]+(?=\p{L})/gu;
// Variation selectors (U+FE00..U+FE0F, U+E0100..U+E01EF) stripped so they never split number words ("b\ufe0fảy").
const SELECTOR_GLOBAL_RE = /[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu;
// Leftover combining marks after NFKC (all legitimate Vietnamese letters + tones are precomposed in NFKC; stray marks on consonants like "b\u0301ảy" are stripped).
const LEFTOVER_MARK_RE = /\p{M}+/gu;
// Keep punctuation as boundary tokens so separate figures never merge across commas, full stops or clauses.
const TOKEN_RE = /[\p{L}\p{N}]+|[^\p{L}\p{N}\s]+/gu;

// A number word that may start or continue a run: "linh" and "lẻ" (the zero of "một trăm linh năm") and "phẩy" (the decimal point, "hai phẩy năm") only continue one.
const isNumberWord = (word: string): boolean => DIGIT_WORDS.has(word) || SCALE_WORDS.has(word) || word === 'mười' || word === 'mươi' || word === 'trăm' || word === 'linh' || word === 'lẻ' || word === 'phẩy';
const startsRun = (word: string): boolean => isNumberWord(word) && word !== 'linh' && word !== 'lẻ' && word !== 'phẩy';

// Exact integer text up to MAX_SAFE_INTEGER (9e15), and noise-free decimal text for non-integers ("2.3333333333333335").
const fmt = (value: number): string =>
  Number.isInteger(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? String(value) : String(Number(value.toPrecision(12)));

function cleanText(text: string): string {
  const spaced = text.replace(FILLER_SPACE_RE, ' ');
  const stripped = stripInvisibleFormat(spaced).replace(SELECTOR_GLOBAL_RE, '');
  return safeNormalize(stripped, 'NFKC').replace(LEFTOVER_MARK_RE, '').replace(INTRA_WORD_SEP_RE, ' ');
}

function tokenize(text: string): { words: string[]; cased: string[] } {
  const cleaned = cleanText(text).replace(/phần\s+trăm/giu, PERCENT);
  const cased = cleaned.match(TOKEN_RE) ?? [];
  const words = cased.map((token) => token.toLowerCase());
  return { words, cased };
}

export type ApproxDirection = 'around' | 'more' | 'less';

/** One figure a text writes in words: the readings of it (the first is the literal one), whether it is a round figure ("khoảng", "gần", "hơn"), and the unit that follows it. */
export interface SpelledFigure {
  readonly readings: readonly string[];
  readonly approx: boolean;
  readonly approxDir?: ApproxDirection;
  readonly unit: string;
}

/**
 * The value of a run of number words, as the literal reading and the colloquial one: after a hundred a lone digit word is the tens ("một trăm hai" is 120), and at the end of a run after a scale it is a tenth of that scale ("một tỷ hai" is 1.2 billion).
 * A decimal point ("hai phẩy năm triệu", "bảy phẩy hai mươi lăm tỷ", "bảy phẩy linh năm tỷ") has one reading. `null` when the run is malformed or overflows (caller fails closed).
 */
function readRun(run: readonly string[]): { literal: number; colloquial: number | null } | null {
  const point = run.indexOf('phẩy');
  if (point >= 0) {
    if (point === 0 || run.indexOf('phẩy', point + 1) >= 0) return null;
    const left = readRun(run.slice(0, point));
    if (left === null) return null;
    let scaleStart = run.length;
    while (scaleStart > point + 1 && SCALE_WORDS.has(run[scaleStart - 1] as string)) scaleStart -= 1;
    const fracWords = run.slice(point + 1, scaleStart);
    if (fracWords.length === 0) return null;
    let z = 0;
    let leadingZeros = '';
    while (z < fracWords.length && (fracWords[z] === 'không' || fracWords[z] === 'linh' || fracWords[z] === 'lẻ')) {
      leadingZeros += '0';
      z += 1;
    }
    const rem = fracWords.slice(z);
    let fraction = leadingZeros;
    if (rem.length > 0) {
      if (rem.every((word) => DIGIT_WORDS.has(word))) {
        for (const word of rem) fraction += String(DIGIT_WORDS.get(word));
      } else {
        const sub = readRun(rem);
        if (sub === null || !Number.isInteger(sub.literal) || sub.literal < 0) return null;
        fraction += String(sub.literal);
      }
    }
    if (fraction === '') return null;
    let scale = 1;
    for (let at = scaleStart; at < run.length; at += 1) {
      const s = SCALE_WORDS.get(run[at] as string);
      if (s === undefined) return null;
      scale *= s;
    }
    const value = (left.literal + Number(`0.${fraction}`)) * scale;
    if (!Number.isFinite(value)) return null;
    return { literal: value, colloquial: null };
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
        if (digit !== null && digit >= 2 && digit <= 9 && (word === 'mốt' || word === 'lăm' || word === 'tư')) {
          // Colloquial tens contraction without "mươi": "hai mốt" (21), "ba mốt" (31), "hai tư" (24), "hai lăm" (25).
          group += digit * 10 + d;
          digit = null;
        } else if (colloquial && endsGroup && previous === 'trăm') group += d * 10;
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
  if (!Number.isFinite(literal) || !Number.isFinite(colloquial)) return null;
  return { literal, colloquial: colloquial === literal ? null : colloquial };
}

interface Found {
  figure: SpelledFigure;
  // The words the figure covers, [from, to), and its literal value (NaN when malformed / fail-closed).
  from: number;
  to: number;
  value: number;
}

const approxDirFor = (before: string): ApproxDirection | undefined => {
  if (!APPROXIMATORS.has(before)) return undefined;
  if (APPROX_MORE.has(before)) return 'more';
  if (APPROX_LESS.has(before)) return 'less';
  return 'around';
};

/** The figures a text writes in words, with their readings (see the head of this file for what is a figure). */
export function spelledFigures(text: string, shift = true): SpelledFigure[] {
  const { words, cased } = tokenize(text);
  const found: Found[] = [];
  let at = 0;
  while (at < words.length) {
    if (!startsRun(words[at] as string)) {
      at += 1;
      continue;
    }
    const from = at;
    // The longest run of number words that reads as ONE number: a digit word may follow only a ten, a hundred, a scale or a zero word, never another digit word ("hai năm" is two years, not a number),
    // except the digits after a decimal point or the colloquial tens contraction "hai mốt"/"hai lăm".
    let end = at + 1;
    let afterPoint = false;
    while (end < words.length && isNumberWord(words[end] as string)) {
      const word = words[end] as string;
      const previous = words[end - 1] as string;
      const afterWord = words[end + 1] ?? '';
      if (DIGIT_WORDS.has(word) && DIGIT_WORDS.has(previous) && !afterPoint) {
        const prevDigit = DIGIT_WORDS.get(previous) as number;
        const isTensContraction = prevDigit >= 2 && prevDigit <= 9 && (word === 'mốt' || word === 'lăm' || (word === 'tư' && afterWord !== 'vấn'));
        if (!isTensContraction) break;
      }
      // "năm" right after a ten is the unit ("mười năm" is ten years, "hai mươi năm" is twenty years), unless a scale or "trăm" follows ("hai mươi năm triệu" is 25 million).
      if (word === 'năm' && (previous === 'mươi' || previous === 'mười') && !afterPoint && !SCALE_WORDS.has(afterWord) && afterWord !== 'trăm') break;
      if (word === 'phẩy') afterPoint = true;
      end += 1;
    }
    let run = words.slice(at, end);
    const before = words[at - 1] ?? '';
    let next = words[end] ?? '';
    at = end;
    // "trăm" and scale words that follow a digit figure written in digits ("500 triệu", "5 trăm nghìn", "2 trăm rưỡi") belong to that figure.
    if (/^\p{Nd}/u.test(before)) {
      while (run.length > 0 && (run[0] === 'trăm' || SCALE_WORDS.has(run[0] as string))) run = run.slice(1);
    }
    if (run.length === 0) continue;
    // "một trăm năm" ends in the unit "năm" (100 years). After a scale ("một tỷ năm", "hai triệu năm"), "năm" is the colloquial half-scale (1.5B, 2.5M) unless an explicit year context follows ("một tỷ năm trước").
    if (run.length > 1 && run[run.length - 1] === 'năm' && (run[run.length - 2] === 'trăm' || (SCALE_WORDS.has(run[run.length - 2] as string) && YEAR_AFTER.has(next)))) {
      run = run.slice(0, -1);
      next = 'năm';
    }
    // "bảy tỷ một tháng": a lone digit word after a scale or a hundred, then a non-currency unit, is a phrase of its own ("một tháng"), not the last digit of the amount;
    // currency units ("một tỷ hai đồng", "hai triệu tư đồng") stay attached so the colloquial reading holds without requiring a separate standalone digit.
    let tail: string | null = null;
    const last = run[run.length - 1] as string;
    const beforeLast = run[run.length - 2] as string | undefined;
    if (run.length > 1 && DIGIT_WORDS.has(last) && beforeLast !== undefined && (SCALE_WORDS.has(beforeLast) || beforeLast === 'trăm') && UNIT_WORDS.has(next) && !CURRENCY_UNITS.has(next)) {
      tail = last;
      run = run.slice(0, -1);
    }
    const hasBig =
      run.some((word) => word === 'mươi' || word === 'mười' || word === 'trăm' || SCALE_WORDS.has(word)) ||
      (run.length >= 2 && DIGIT_WORDS.has(run[0] as string) && (run[1] === 'mốt' || run[1] === 'lăm' || run[1] === 'tư'));
    const hasHalf = tail === null && (next === 'rưỡi' || (UNIT_WORDS.has(next) && words[end + 1] === 'rưỡi'));
    const alone = run.length === 1 && (SCALE_WORDS.has(run[0] as string) || run[0] === 'trăm') && !hasHalf;
    const loneMotNumeric = run.length === 1 && run[0] === 'một' && (next === PERCENT || hasHalf);
    const article = run.length === 1 && ((run[0] === 'một' && !loneMotNumeric) || run[0] === 'không');
    // Standalone "tư" is never cardinal 4 ("đầu tư năm trăm triệu", "vật tư tháng 10").
    const loneTu = run.length === 1 && run[0] === 'tư';
    const nextCompound = (next === 'khách' && words[end + 1] === 'hàng') || (next === 'hợp' && words[end + 1] === 'đồng');
    // Lone "năm" after a year determiner ("cuối năm"), after a preceding number ("2 năm rưỡi", "hai năm hợp đồng"), or in "trong/cả năm khách hàng/hợp đồng" is the unit "year", not 5.
    const loneNamYear =
      run.length === 1 &&
      run[0] === 'năm' &&
      (YEAR_BEFORE.has(before) || /^\p{Nd}/u.test(before) || isNumberWord(before) || ((before === 'trong' || before === 'cả') && nextCompound));
    const nickname = run.length === 1 && DIGIT_WORDS.has(run[0] as string) && KINSHIP.has(before) && cased.length === words.length && /^\p{Lu}\p{Ll}/u.test(cased[from] ?? '');
    // "thứ" only exempts single-digit weekdays/ordinals ("thứ ba", "lần thứ hai"), never multi-word/scaled or money/hour/half figures ("thứ bảy tỷ", "thứ hai mươi ba giờ").
    const isOrdinalThu = before === 'thứ' && run.length === 1 && !hasBig && !hasHalf && next !== 'giờ' && next !== 'tiếng' && !CURRENCY_UNITS.has(next);
    if (!alone && !article && !loneTu && !loneNamYear && !nickname && !isOrdinalThu && (hasBig || UNIT_WORDS.has(next) || hasHalf)) {
      const approxDir = approxDirFor(before);
      const read = readRun(run);
      if (read === null) {
        // Fail closed on malformed/overflowing number runs ("hai mươi ba phẩy giờ", "bảy phẩy năm phẩy ba tỷ"): empty readings can never be grounded.
        found.push({ figure: { readings: [], approx: approxDir !== undefined, ...(approxDir !== undefined ? { approxDir } : {}), unit: tail === null ? next : '' }, from, to: end, value: Number.NaN });
      } else {
        const lastBig = SCALE_WORDS.get(run[run.length - 1] as string) ?? (run[run.length - 1] === 'trăm' ? 100 : 0);
        // "hai triệu rưỡi" (2.5 million), "ba giờ rưỡi" (3:30), "tỷ rưỡi" (1.5 billion): half of the last scale, a half of the unit.
        const half = hasHalf ? (lastBig > 0 ? lastBig / 2 : 0.5) : 0;
        const value = read.literal + half;
        const readings: number[] = [];
        if (Number.isFinite(value)) readings.push(value);
        if (read.colloquial !== null && Number.isFinite(read.colloquial + half)) readings.push(read.colloquial + half);
        if (tail !== null && lastBig > 0) {
          const tailColloquial = value + ((DIGIT_WORDS.get(tail) as number) * lastBig) / 10;
          if (Number.isFinite(tailColloquial)) readings.push(tailColloquial);
        }
        found.push({
          figure: { readings: readings.map(fmt), approx: approxDir !== undefined, ...(approxDir !== undefined ? { approxDir } : {}), unit: tail === null ? next : '' },
          from,
          to: end,
          value,
        });
      }
    }
    if (tail !== null && tail !== 'một' && tail !== 'mốt' && tail !== 'không') {
      const value = DIGIT_WORDS.get(tail) as number;
      found.push({ figure: { readings: [fmt(value)], approx: false, unit: next }, from: end - 1, to: end, value });
    }
  }
  // A clock hour: "hai giờ" is 2 and (on transcript side, unless morning) 14 o'clock, and "hai giờ ba mươi" or "hai giờ rưỡi" is 2.5 (and 14.5).
  for (let i = 0; i < found.length; i += 1) {
    const hour = found[i] as Found;
    if (hour.figure.unit !== 'giờ' || !Number.isFinite(hour.value) || hour.value < 0 || hour.value > 24) continue;
    const readings = new Set(hour.figure.readings);
    const candidates = hour.figure.readings.map(Number).filter((h) => Number.isFinite(h) && h >= 0 && h <= 24);
    const minutes = found[i + 1];
    const minutesPaired =
      minutes !== undefined &&
      words[hour.to] === 'giờ' &&
      minutes.from === hour.to + 1 &&
      (minutes.figure.unit === 'phút' || !UNIT_WORDS.has(minutes.figure.unit)) &&
      Number.isFinite(minutes.value) &&
      minutes.value >= 0 &&
      minutes.value < 60 &&
      hour.value < 24;
    let afterIdx = hour.to + 1;
    let combinedHour: number | null = null;
    if (minutesPaired) {
      combinedHour = hour.value + minutes.value / 60;
      candidates.push(combinedHour);
      afterIdx = minutes.to;
      if (words[afterIdx] === 'phút') afterIdx += 1;
    } else if (words[afterIdx] === 'rưỡi') {
      afterIdx += 1;
    }
    const isMorning = MORNING_AFTER.has(words[afterIdx] ?? '');
    for (const h of candidates) {
      readings.add(fmt(h));
      // The other half of the day is a reading of the TRANSCRIPT's hour only: the transcript side already says it in digits and words, and an entry's own hour shifted would let a made-up hour match a plain count ("hai mươi ba giờ" for "11 người").
      if (!shift) continue;
      if (h >= 1 && h < 12 && !isMorning) readings.add(fmt(h + 12));
      else if (h >= 13 && h < 24) readings.add(fmt(h - 12));
    }
    found[i] = { ...hour, figure: { ...hour.figure, readings: [...readings] } };
    if (minutesPaired && combinedHour !== null) {
      // Ground the paired minutes ("hai giờ ba mươi phút") when the combined time (2.5) matches ("hai giờ rưỡi" / "2h30").
      const minReadings = new Set(minutes.figure.readings);
      minReadings.add(fmt(combinedHour));
      if (shift) {
        if (combinedHour >= 1 && combinedHour < 12 && !isMorning) minReadings.add(fmt(combinedHour + 12));
        else if (combinedHour >= 13 && combinedHour < 24) minReadings.add(fmt(combinedHour - 12));
      }
      found[i + 1] = { ...minutes, figure: { ...minutes.figure, readings: [...minReadings] } };
    }
  }
  return found.map((entry) => entry.figure);
}

/** The first (literal) reading of each figure a text writes in words, as the decimal text of the number: "Gửi lúc hai mươi ba giờ" gives ["23"], "năm trăm triệu một tháng" gives ["500000000"], "bốn triệu rưỡi" gives ["4500000"]. */
export function spelledFigureValues(text: string): string[] {
  return spelledFigures(text)
    .filter((figure) => figure.readings.length > 0)
    .map((figure) => figure.readings[0] as string);
}

// A figure in digits with what can follow it: "1.500.000", "1,5 triệu", "500k", "2tr", "5 trăm nghìn", "4 triệu rưỡi", "2 năm rưỡi", "1tr5".
// Spaced trailing digits ("1 triệu 5", "1 triệu 350.") are peeked without consuming so the following number ("10 triệu 15 ngày", "1 tỷ 50 triệu") is always still parsed on its own.
const DIGIT_FIGURE_RE =
  /(?<!\p{Nd})(\p{Nd}+(?:[.,]\p{Nd}+)*)(?:\s*(trăm)(?![\p{L}]))?(?:\s*(nghìn|ngàn|triệu|tỷ|tỉ|tr|k|củ)(?![\p{L}])(?:(?<=tr|k)(\p{Nd}{1,3})(?!\p{Nd}))?)?(\s*(?:(?:giờ|tiếng|năm|tháng|ngày|tuần|phút|h)\s*)?rưỡi(?![\p{L}]))?/gu;
const SPACED_TAIL_RE = /^\s+(\p{Nd}{1,3})(?!\p{Nd}|[.,]\p{Nd})(?:\s*([\p{L}%]+))?/u;
// A clock time: "14:30" (colon requires 2-digit minutes so "nhóm 11: họp" is not a time), "2h30", "2h", "9 giờ 30", "14 giờ"; never matches after a decimal separator ("1,5 giờ").
const TIME_RE = /(?<![\p{Nd}.,])(\p{Nd}{1,2})\s*(?::\s*(\p{Nd}{2})(?!\p{Nd})|(?:h(?![\p{L}])|giờ(?![\p{L}]))(?:\s*(\p{Nd}{1,2})(?!\p{Nd}))?)(?:\s*(?:phút|rưỡi)(?![\p{L}]))?(?:\s*(sáng|am)(?![\p{L}]))?/gu;
// Round-half-hour minute durations ("90 phút" = 1.5 hours, "30 phút" = 0.5 hours) so "Mất một tiếng rưỡi" stays grounded against "Mất 90 phút".
const MINUTES_RE = /(?<!\p{Nd})(\p{Nd}{1,3})(?!\p{Nd})\s*phút(?![\p{L}])/gu;

const pushFinite = (out: string[], value: number): void => {
  if (Number.isFinite(value)) out.push(fmt(value));
};

/** The values of the figures a text writes in digits, as decimal text: "500 triệu" gives "500" and "500000000", "1tr5" gives 1500000, "2h30" gives 2, 30, 2.5 and 14.5, "1 tỷ 50 triệu" gives 1050000000. */
export function digitFigureValues(text: string): string[] {
  const read = cleanText(text).toLowerCase();
  const out: string[] = [];
  let prevEnd = -1;
  let prevScale = 0;
  let compoundTotal = 0;
  for (const match of read.matchAll(DIGIT_FIGURE_RE)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const raw = match[1] as string;
    const hundred = match[2] !== undefined;
    const scale = match[3] === undefined ? undefined : SHORT_SCALES.get(match[3]);
    const glued = match[4];
    const half = match[5] !== undefined;
    const readings = new Set<number>([Number(raw.replace(/[.,]/gu, '')), Number(raw.replace(/\.(?=\p{Nd}{3}(?:\D|$))/gu, '').replace(',', '.')), Number(raw.replace(/,(?=\p{Nd}{3}(?:\D|$))/gu, ''))]);
    let primaryScaled: number | null = null;
    for (const n of readings) {
      if (!Number.isFinite(n)) continue;
      pushFinite(out, n);
      const base = hundred ? n * 100 : n;
      if (hundred) pushFinite(out, base);
      if (scale !== undefined) {
        const scaled = base * scale;
        pushFinite(out, scaled);
        if (primaryScaled === null && Number.isFinite(scaled)) primaryScaled = scaled;
        if (glued !== undefined) pushFinite(out, scaled + (Number(glued) * scale) / 10 ** glued.length);
        if (half) pushFinite(out, scaled + scale / 2);
      } else if (half) pushFinite(out, hundred ? base + 50 : base + 0.5);
    }
    // Peek a spaced colloquial tail ("1 triệu 5", "1 triệu 350.") only when no scale or non-currency unit follows it.
    if (scale !== undefined && glued === undefined && !half) {
      const tailMatch = SPACED_TAIL_RE.exec(read.slice(end, end + 64));
      if (tailMatch !== null) {
        const spacedDigits = tailMatch[1] as string;
        const afterWord = tailMatch[2] ?? '';
        const isScaleOrUnit = SHORT_SCALES.has(afterWord) || afterWord === 'trăm' || (UNIT_WORDS.has(afterWord) && !CURRENCY_UNITS.has(afterWord)) || afterWord === '%' || afterWord === 'h';
        if (!isScaleOrUnit) {
          for (const n of readings) {
            if (!Number.isFinite(n)) continue;
            const base = hundred ? n * 100 : n;
            pushFinite(out, base * scale + (Number(spacedDigits) * scale) / 10 ** spacedDigits.length);
          }
        }
      }
    }
    // Compound additive amounts with strictly decreasing scales ("1 tỷ 50 triệu" -> 1050000000, "2 triệu 50 nghìn" -> 2050000, "10 triệu 150k" -> 10150000).
    if (scale !== undefined && primaryScaled !== null && glued === undefined && !half) {
      if (prevEnd >= 0 && prevScale > scale && /^\s+$/u.test(read.slice(prevEnd, start))) {
        compoundTotal += primaryScaled;
        pushFinite(out, compoundTotal);
      } else {
        compoundTotal = primaryScaled;
      }
      prevEnd = end;
      prevScale = scale;
    } else {
      prevEnd = -1;
      prevScale = 0;
      compoundTotal = 0;
    }
  }
  for (const match of read.matchAll(TIME_RE)) {
    const hour = Number(match[1]);
    const minutesRaw = match[2] ?? match[3];
    const minutes = minutesRaw === undefined ? null : Number(minutesRaw);
    const isMorning = match[4] !== undefined;
    if (hour > 24 || (minutes !== null && (minutes >= 60 || (hour === 24 && minutes > 0)))) continue;
    for (const h of minutes === null ? [hour] : [hour, hour + minutes / 60]) {
      pushFinite(out, h);
      if (h >= 1 && h < 12 && !isMorning) pushFinite(out, h + 12);
      else if (h >= 13 && h < 24) pushFinite(out, h - 12);
    }
    if (minutes !== null) pushFinite(out, minutes);
  }
  for (const match of read.matchAll(MINUTES_RE)) {
    const minutes = Number(match[1]);
    if (minutes > 0 && minutes <= 360 && minutes % 30 === 0) pushFinite(out, minutes / 60);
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
  // A round figure is held when the transcript holds a number within a quarter of it ("gần năm trăm triệu" for 480 triệu, "hơn hai mươi" for 23 or 24; not "gần bốn tỷ" for 2 tỷ),
  // honoring strict direction for "hơn"/"trên" (> value) and "dưới" (< value).
  const near = (value: number, dir: ApproxDirection): boolean => {
    if (!Number.isFinite(value) || value <= 0) return false;
    const min = dir === 'more' ? value : value / ROUND_BAND;
    const max = dir === 'less' ? value : value * ROUND_BAND;
    let low = 0;
    let high = heldNumbers.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      const n = heldNumbers[mid] as number;
      if (dir === 'more' ? n <= min : n < min) low = mid + 1;
      else high = mid;
    }
    if (low >= heldNumbers.length) return false;
    const candidate = heldNumbers[low] as number;
    return dir === 'less' ? candidate < max : candidate <= max;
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
    return said.some((figure) => {
      if (figure.readings.length === 0) return true;
      if (figure.readings.some((reading) => known.has(reading))) return false;
      if (figure.approx) {
        const dir = figure.approxDir ?? 'around';
        if (figure.readings.some((reading) => near(Number(reading), dir))) return false;
      }
      return true;
    });
  };
}
