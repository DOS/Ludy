// SPDX-License-Identifier: AGPL-3.0-only
// The checks the member's Vy features that write sentences about one cited text share (L32 minutes from notes, L33 catch-up; #5791, #5793, #5794; the L7 brief and the answers across meetings
// keep their own checkSentence, whose quotation rule is the model for quotesGrounded here): one place for
// what a sentence may say beyond the digits (which each feature already compares): a phone number or address that is not a figure, a quoted phrase, a number written in words
// and a weekday or relative date. Each check compares a sentence with the one text it cites, so a feature cannot invent a quote, a duration or a deadline the text does not hold.
// Pure and linear: no model, no I/O.
import { dayWordsGrounded } from '../day-words.ts';
import { INVISIBLE_FILLER_RE, hasObfuscatedContactOrLink, numberWordsIn, readsLikeInstruction, stripInvisibleFormat } from '../injection-guards.ts';
import { quotesGrounded, withoutQuotedPhrases } from './quoted-phrases.ts';
import { inventsLink } from './link-guard.ts';
import { contactsIn } from './meeting-translation.ts';
import { isFloodSentence, safeNormalize, withoutFloodLines } from '../mark-run-cap.ts';

// Unambiguous grouped currency numbers (e.g., 15.000.000 đ, 15.000.000.000 đ, 150.000.000 ₫) are excluded from phone checks,
// while dot-grouped phone numbers (090.123.456.789, 84.901.234.567) and spaced phone-prefixed numbers (+84 901.234.567 đ, 090 123.456.789 đ, (84) 901.234.567 đ) remain flagged.
const CURRENCY_GROUPED_AMOUNT_RE =
  /(?:^|(?<=[\s(]))(?!84\.)[1-9]\d{0,2}(?:\.\d{3}){2,}(?=[ \t]{0,4}(?:đồng|vnđ|vnd|usd|eur|đ|₫)(?![\p{L}\p{N}]))/giu;
const PHONE_PREFIX_RE = /(?:^|[^\p{L}\p{N}])(?:\+?84|\(\+?84\)|0\d{0,3}|\(0\d{0,3}\))[ \t.-]{1,6}$/u;

// A grouped amount written with its currency ("15.000.000 đ") is a figure: the text with each one blanked, a number that follows a phone prefix kept.
function maskGroupedAmounts(text: string): string {
  return text.replace(CURRENCY_GROUPED_AMOUNT_RE, (match, offset: number, full: string) => {
    const prev = full.slice(Math.max(0, offset - 12), offset);
    return PHONE_PREFIX_RE.test(prev) ? match : ' ';
  });
}

/**
 * Whether a sentence carries a link, an address or a phone number (a grouped amount written with its currency is a figure, not a phone number). A bare-domain link ("goo.gl/abc", "abc.app"), a word with a slash
 * and a markdown link are a link too (#8910), unless the cited text, when one is given, holds the very same word.
 */
export function hasShownContact(text: string, rawCitedText = ''): boolean {
  // A sentence with a flood of marks (#11717) is refused (read as showing a contact); a cited line with one holds nothing.
  if (isFloodSentence(text)) return true;
  const citedText = withoutFloodLines(rawCitedText);
  const lower = text.toLowerCase();
  if (lower.includes('http://') || lower.includes('https://') || lower.includes('www.')) return true;
  const masked = maskGroupedAmounts(text);
  if (hasObfuscatedContactOrLink(masked)) return true;
  if (inventsLink(text, citedText)) return true;
  return contactsIn(masked).size > 0;
}

const ARABIC_INDIC_DIGIT_OFFSET = 0x0660 - 0x0030;
const EXTENDED_ARABIC_DIGIT_OFFSET = 0x06f0 - 0x0030;

/** A text in NFKC with the Arabic-Indic and the Persian digits written as ASCII digits and the dashes and the minus sign as a hyphen (NFKC already turns the full-width ones into ASCII). */
export function asciiDigitsAndMinus(text: string): string {
  const nfkc = safeNormalize(text, 'NFKC').replace(/[\u2212\u2010-\u2015]/g, '-');
  let out = '';
  for (const ch of nfkc) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x0660 && cp <= 0x0669) out += String.fromCodePoint(cp - ARABIC_INDIC_DIGIT_OFFSET);
    else if (cp >= 0x06f0 && cp <= 0x06f9) out += String.fromCodePoint(cp - EXTENDED_ARABIC_DIGIT_OFFSET);
    else out += ch;
  }
  return out;
}

// A date ("05-12-2026", "5/12/26") is not a phone number although its digits run together with the hour after it; it is blanked before the numbers are looked for.
const DATE_RE = /\b\d{1,2}[./-]\d{1,2}[./-](?:19|20)?\d{2}\b/g;
// A phone number written in pairs with dots, dashes or slashes ("09.12.34.56.78") starts with something that looks like a date ("09.12.34"): five pairs or more are a number, not a date, and are left as they are.
const PAIR_CHAIN_RE = /(?<![0-9])\d{2}(?:[./-]\d{2}){4,}(?![0-9])/g;
function blankDates(text: string): string {
  const spans = [...text.matchAll(PAIR_CHAIN_RE)].map((match) => [match.index, match.index + match[0].length] as const);
  if (spans.length === 0) return text.replace(DATE_RE, ' ');
  return text.replace(DATE_RE, (date, at: number) => (spans.some(([from, to]) => at < to && at + date.length > from) ? date : ' '));
}
// The shape of a Vietnamese phone number, as digits: a national number that starts with 0 (9 to 11 digits) or with the country code 84 (a "+" is not kept) and 8 to 10 digits after it. A date, a time, an amount without
// its currency, an order code and a count have another shape ("1.250.000.000", "2026 001 245", "1 2 3 4 5 6 7 8 9").
const PHONE_SHAPE_RE = /^(?:0\d{8,10}|84\d{8,10})$/;
const PIECE_DIGITS_MIN = 3;

// A toll-free or service number has eight to ten digits and a prefix `contactsIn` does not take ("1900 6600", "1800 1234"): 1800 or 1900, then four to six digits. A plain amount looks the same ("19000000"), so a rest
// that is all zeros or ends in three zeros is a service number only where the text says what it is ("tổng đài 1900 1000"), or it would make the piece "000" and drop every line with ".000" in it.
const SERVICE_NUMBER_RE = /(?<![0-9])1[89]00[ .-]?[0-9]{4,6}(?![0-9])/g;
// The words that say what a number is: anywhere in the source text, as before (a hotline is named in the sentence around it in many ways: "Số hotline của cửa hàng ở Hà Nội là 1900 1000", "Tổng đài 24/7: 1900 1000").
// The only thing added is that a number with a currency word right after it is an amount whatever the source says ("Giao hàng miễn phí, doanh thu 19000000 đồng": the Codex review of #9163).
const SERVICE_CONTEXT_RE = /t[oổ]ng\s*đ[aà]i|hotline|cskh|đư[oờ]ng\s*dây\s*n[oó]ng|miễn\s*phí|ch[aă]m\s*sóc\s*kh[aá]ch/iu;
// The longest a currency word can be after a number: up to four spaces, the word, and the character after it that must not be a letter or a digit.
const CURRENCY_AFTER_RE = /^[ \t]{0,4}(?:đồng|vnđ|vnd|usd|eur|đ|₫)(?![\p{L}\p{N}])/iu;
const CURRENCY_AFTER_SPAN = 16;
// The 1800/1900 numbers of the text before any amount or date is blanked, in order, each with whether a currency word comes right after it: the blanking of a later amount or date leaves its currency word right after the
// number in the reading ("Tổng đài 1900 1000 1.500.000 đ"), which must not make the hotline an amount. A number of the reading is matched to the next one of this list with the same digits.
interface FlatService {
  text: string;
  currency: boolean;
}
function flatServicesIn(text: string): FlatService[] {
  const flat = stripInvisibleFormat(asciiDigitsAndMinus(text).replace(/[\p{Zs}\p{Zl}\p{Zp}]/gu, ' '));
  return [...flat.matchAll(SERVICE_NUMBER_RE)].map((match) => ({ text: match[0], currency: CURRENCY_AFTER_RE.test(flat.slice(match.index + match[0].length, match.index + match[0].length + CURRENCY_AFTER_SPAN)) }));
}
// How many entries of a list of the source are looked at for one number or run of the reading: the work stays linear in the text, and one that is not found has no flag (it is read as a number, the stricter side).
const FLAT_LOOKAHEAD = 8;
function isServiceNumber(match: string, text: string, flatServices: readonly FlatService[], from: number): { service: boolean; next: number } {
  let next = from;
  let currency = false;
  for (let k = from; k < Math.min(flatServices.length, from + FLAT_LOOKAHEAD); k += 1) {
    if ((flatServices[k] as FlatService).text !== match) continue;
    currency = (flatServices[k] as FlatService).currency;
    next = k + 1;
    break;
  }
  const rest = match.replace(/[^0-9]/g, '').slice(4);
  if (!/^0+$/.test(rest) && !rest.endsWith('000')) return { service: true, next };
  if (currency) return { service: false, next };
  return { service: SERVICE_CONTEXT_RE.test(safeNormalize(text, 'NFKC')), next };
}

// What the answer checks read before #9155, kept as readings of their own: a text in ASCII digits with a grouped amount and its currency left out (and, for a source, a date). The new reading below is added to these,
// never put in their place: a form it reads differently (a small figure after a number, a date beside a piece) must not make a number or a piece go unseen (the review of #9158).
function devLineReading(text: string): string {
  return maskGroupedAmounts(asciiDigitsAndMinus(text));
}

/**
 * A text as the phone numbers in it are read (#9155): in ASCII digits, a date and a grouped amount with its currency blanked, the brackets and the signs that stand between groups of digits ("0912/345/678",
 * "0912:345:678", "(090) 123 4567") written as spaces, and a letter O next to a digit written as a zero ("O9O1 234 567"). The shared contact rule reads all of these; the agent does not import it, so the readings that
 * matter for a number split over lines are repeated here.
 */
function phoneReading(text: string, joiners: string = JOINERS, bracketsEndNumber = false, bracketsTakeSpace = false): string {
  // Spaces of every kind are a space and the invisible characters go ("090\u200b123\u00a04567"), as the shared contact rule reads them.
  const folded = stripInvisibleFormat(asciiDigitsAndMinus(text).replace(/[\p{Zs}\p{Zl}\p{Zp}]/gu, ' '));
  // A bracket that opens right after a digit starts something else ("0901 234 567 (12 bộ còn thiếu)"); any other bracket is a space ("(090) 123 4567").
  const marked = blankDates(maskGroupedAmounts(folded));
  const ended = bracketsEndNumber ? marked.replace(/(?<=[0-9])[ \t]*[([{]/g, ' ~ ') : marked;
  // Each bracket is a space (the reading before #9235, which the lines are read with and the source is read with too), or, as a reading of its own for the source, a run of brackets and the spaces around them is one space:
  // "(090) 123 4567. 70" and "0901 (234 567)" are then runs of single-space groups, which two spaces (a bracket between groups) ended, and the shared rule reads a figure after the number as part of it (twelve digits, not
  // phone-shaped), so neither saw the number (#9235). The match starts only at the start of a run of spaces, or a long run of them with no bracket after it would be tried again from every place in it (quadratic: the Codex
  // review of #9239), and it takes the whole run (the look-behind sees the text before the replacement, so a bracket right after spaces a match has taken would be left behind: ") )").
  const plain = bracketsTakeSpace ? ended.replace(/(?<![ \t])[ \t]*(?:[()[\]{}][ \t]*)+/g, ' ') : ended.replace(/[()[\]{}]/g, ' ');
  const joined = joiners === '' ? plain : plain.replace(new RegExp(`(?<=[0-9])[ \\t]*[${joiners}][ \\t]*(?=[0-9])`, 'g'), ' ');
  return joined.replace(/(?<=[0-9])[Oo]|[Oo](?=[0-9])/g, '0');
}
// The signs that stand between groups of digits of one number; a comma and a semicolon are the ones a figure can follow a number after ("0901 234 567, 15 phút"), so a reading without them is taken too.
const JOINERS = '/:_|\\\\·•;,';
const JOINERS_NO_STOPS = '/:_|\\\\·•';

// A separator ends a number: "0901 234 567, 15 phút" is a number and then a figure, not twelve digits. The text is read in pieces between these (the reading above joins what stands on both sides of one).
const NUMBER_BREAKS_RE = /[()[\]{}/:_|\\·•;,\p{Cf}]/u;

/**
 * The readings of a source text a phone number is taken from: the one before #9155, the joined one, and the text read in pieces between the separators and the invisible characters (each phone-shaped run that ends before one).
 * The pieces are listed apart and in the order of the text, none left out as a copy of another: the runs of the source are matched to them in that order with one cursor (#9232), so a source with many amounts in
 * its pieces is matched piece by piece from where the last piece left off and not from the start of the list each time.
 */
function sourceReadings(text: string): { whole: string[]; pieces: string[] } {
  const ascii = asciiDigitsAndMinus(text).replace(/[\p{Zs}\p{Zl}\p{Zp}]/gu, ' ');
  const blanked = blankDates(maskGroupedAmounts(ascii));
  const whole = new Set<string>([blankDates(devLineReading(text))]);
  // The signs between groups of digits joined, joined except a comma and a semicolon, or not joined; and a bracket after a digit ending the number or not.
  // Both bracket readings: the pieces are a superset of the ones before #9235 by construction.
  for (const joiners of [JOINERS, JOINERS_NO_STOPS, '']) for (const ends of [false, true]) for (const takes of [false, true]) whole.add(phoneReading(text, joiners, ends, takes));
  const pieces: string[] = [];
  for (const piece of blanked.split(NUMBER_BREAKS_RE)) if (/[0-9]/.test(piece)) pieces.push(piece.replace(/(?<=[0-9])[Oo]|[Oo](?=[0-9])/g, '0'));
  return { whole: [...whole], pieces };
}

// A figure written right after a number with a sign between ("0912/345/678/12", "0912:345:678/12") joins it in the reading above: the digits of the groups are taken from the start of a run of groups that make a phone-shaped
// number, however many groups come after it (at most six groups are put together, and a phone has at most twelve digits).
const AMOUNT_RUN_RE = /^[1-9]\d{0,2}(?: \d{3}){2,}$/;
// The runs of digit groups of the text before any amount or date is blanked, in order, each with whether a currency word comes right after it (the blanking of a later amount leaves its currency word behind, which must not
// count for this run; and the same run written twice is two runs, only one of which may have the currency: the Codex review of #9163). A run of the reading is matched to the next run of this list that holds it: when the
// blanking merged it with a neighbour or took a run away, the run has no flag of its own (it is not taken for an amount) and the runs after it are still matched to their own.
interface FlatRun {
  text: string;
  currency: boolean;
}
// Only a run that starts like an amount (one to three digits, then two groups of three at least) can hold an amount-shaped run of the reading, so only those are listed: the list is short, and a run that starts like an
// amount is compared with a run of the reading in the time of the run of the reading (a crafted source of long runs cannot make the comparison slow).
const AMOUNT_PREFIX_RE = /^[1-9]\d{0,2}(?: \d{3}){2,}(?: |$)/;
function flatRunsIn(text: string): FlatRun[] {
  const flat = stripInvisibleFormat(asciiDigitsAndMinus(text).replace(/[\p{Zs}\p{Zl}\p{Zp}]/gu, ' '));
  const runs: FlatRun[] = [];
  for (const match of flat.matchAll(/[0-9]+(?: [0-9]+)*/g)) {
    if (!AMOUNT_PREFIX_RE.test(match[0])) continue;
    runs.push({ text: match[0], currency: CURRENCY_AFTER_RE.test(flat.slice(match.index + match[0].length, match.index + match[0].length + CURRENCY_AFTER_SPAN)) });
  }
  return runs;
}
// Where the next run (and the next 1800/1900 number) of the reading is looked for in the lists of the source; the pieces of one source share one, so each is matched from the place of the one before it.
interface RunCursor {
  next: number;
  service: number;
}
function phoneShapedRuns(reading: string, flatRuns: readonly FlatRun[], cursor: RunCursor = { next: 0, service: 0 }): string[] {
  const phones: string[] = [];
  for (const match of reading.matchAll(/[0-9]+(?: [0-9]+)*/g)) {
    const run = match[0];
    // A run that is an amount written with its currency ("1 050 123 456 đồng": one to three digits, then groups of three, then a currency word right after it) has no number inside it: only the run as a whole is looked at
    // (the Codex review of #9158). Any other run is scanned from every group, since a number may follow a small figure ("Phòng 12 0901 234 567") and a number may look like an amount ("84 912 345 678", "3 090 123 456").
    let amount = false;
    if (AMOUNT_RUN_RE.test(run)) {
      for (let k = cursor.next; k < Math.min(flatRuns.length, cursor.next + FLAT_LOOKAHEAD); k += 1) {
        const own = flatRuns[k] as FlatRun;
        // The same run, or a run that the blanking of a date or an amount cut short (the source's run goes on after it): only the first has a flag of its own.
        if (own.text !== run && !own.text.startsWith(`${run} `)) continue;
        amount = own.text === run && own.currency;
        cursor.next = k + 1;
        break;
      }
    }
    const groups = run.split(' ');
    for (let from = 0; from < (amount ? 1 : groups.length); from += 1) {
      if (!/^(?:0|84)/.test(groups[from] as string)) continue;
      let digits = '';
      for (let to = from; to < Math.min(groups.length, from + 6); to += 1) {
        digits += groups[to] as string;
        if (digits.length > 12) break;
        if (PHONE_SHAPE_RE.test(digits)) phones.push(digits);
      }
    }
  }
  return phones;
}

/** The readings of an answer line its digits are looked up in: the one of #9155 (dates blanked) and the one before it (nothing blanked but a grouped amount), so a date does not hide a piece of a number. */
function lineReadings(text: string): string[] {
  const reading = phoneReading(text);
  const before = devLineReading(text);
  return reading === before ? [reading] : [reading, before];
}

/**
 * The pieces of the phone numbers that some of the texts write (#9150): every run of three digits or more inside a phone number (a phone-shaped run of nine digits or more that `contactsIn` finds, or a service number
 * of eight to ten digits, read as `sourceReadings` says), in one set, so that a line is checked by looking up its own digit runs and not by going through the numbers. A feature collects them once from everything its
 * prompt carries. Linear in the texts; a number of at most 12 digits adds at most 55 pieces. A piece of two digits or less is not kept: see `digitRunsHeld` for those, and nor is a piece of zeros only.
 */
export function phonePiecesIn(texts: readonly string[]): ReadonlySet<string> {
  const pieces = new Set<string>();
  const addPieces = (phone: string): void => {
    for (let from = 0; from + PIECE_DIGITS_MIN <= phone.length; from += 1) {
      for (let to = from + PIECE_DIGITS_MIN; to <= phone.length; to += 1) {
        const piece = phone.slice(from, to);
        if (!/^0+$/.test(piece)) pieces.add(piece);
      }
    }
  };
  for (const text of texts) {
    const flatRuns = flatRunsIn(text);
    const flatServices = flatServicesIn(text);
    const { whole, pieces: segments } = sourceReadings(text);
    const segmentCursor: RunCursor = { next: 0, service: 0 };
    const scan = (reading: string, cursor: RunCursor): void => {
      for (const contact of contactsIn(reading)) {
        if (!contact.startsWith('tel:')) continue;
        const phone = contact.slice(4);
        if (PHONE_SHAPE_RE.test(phone)) addPieces(phone);
      }
      for (const match of reading.matchAll(SERVICE_NUMBER_RE)) {
        const found = isServiceNumber(match[0], text, flatServices, cursor.service);
        cursor.service = found.next;
        if (found.service) addPieces(match[0].replace(/[^0-9]/g, ''));
      }
      for (const phone of phoneShapedRuns(reading, flatRuns, cursor)) addPieces(phone);
    };
    for (const reading of whole) scan(reading, { next: 0, service: 0 });
    for (const reading of segments) scan(reading, segmentCursor);
  }
  return pieces;
}

/**
 * Whether a line carries a run of three digits or more that is a piece of a phone number the source writes (`pieces`, from `phonePiecesIn`; #9150). A line may not carry a piece of such a number, cited or not and
 * whatever words stand between the pieces: the model can split "0901 234 567" over two lines ("liên hệ 0901 234", "xác nhận 567"), and no check of one line, or of two lines read joined, sees a number whose pieces
 * have words between them; and the piece may come from a line the answer does not cite. The line is read in ASCII digits with a grouped amount and its currency left out first. A run of two digits or less is a figure
 * ("20 bộ"), not a piece. Linear in the line.
 */
export function repeatsContactDigits(text: string, pieces: ReadonlySet<string>): boolean {
  if (pieces.size === 0) return false;
  for (const reading of lineReadings(text)) for (const group of reading.match(/[0-9]{3,}/g) ?? []) if (pieces.has(group)) return true;
  return false;
}

const DIGIT_RUN_MIN = 7;

/**
 * Which of the answer lines, in the order the reader sees them, carry the digits of a phone number the source writes split into groups too small for `repeatsContactDigits` to see (#9155): "09 01", "23 45", "67", or
 * "1900" and "6600". From each line that has digits, the digit groups of the lines that follow (a line with none is stepped over: the words between the pieces are the injection's to choose) are put one after the other
 * while what they make stays a piece of a number of the source; when that is seven digits or more, every line that gave digits to it is held. A run that stops being a piece of a number ends there. Bounded by the
 * length of a phone number: a window takes at most 12 digits. Linear in the lines for a given number of phones.
 */
export function digitRunsHeld(texts: readonly string[], pieces: ReadonlySet<string>): boolean[] {
  const held = texts.map(() => false);
  if (pieces.size === 0) return held;
  // Each reading of the lines is run on its own and a line is held when any run holds it.
  const readings = texts.map((text) => lineReadings(text));
  for (let which = 0; which < 2; which += 1) {
    const groups = readings.map((forms) => (forms[Math.min(which, forms.length - 1)] as string).match(/[0-9]+/g) ?? []);
    runsHeld(groups, pieces, held);
  }
  return held;
}

// A line with a figure that is not part of the number ("phòng 3") between the lines that give it must not break the run: up to SKIPS_MAX such lines are stepped over, and only within the next LINES_AHEAD lines of
// the start (the walk without a skip goes to the last line, as before: a number can have any number of lines with no digits between its pieces).
const SKIPS_MAX = 2;
const LINES_AHEAD = 40;
function runsHeld(groups: ReadonlyArray<readonly string[]>, pieces: ReadonlySet<string>, held: boolean[]): void {
  for (let start = 0; start < groups.length; start += 1) {
    if ((groups[start] as readonly string[]).length === 0) continue;
    const skipUntil = start + LINES_AHEAD;
    const walk = (from: number, digits: string, giving: readonly number[], skips: number, reached: boolean): void => {
      let taken = digits;
      let giver = giving;
      let seven = reached;
      for (let at = from; at < groups.length; at += 1) {
        const here = groups[at] as readonly string[];
        if (here.length === 0) continue;
        // A line with digits may be a decoy: the run goes on without it (once the run has begun).
        if (skips > 0 && giver.length > 0 && at < skipUntil) walk(at + 1, taken, giver, skips - 1, seven);
        taken += here.join('');
        giver = [...giver, at];
        // Under three digits there is nothing to compare yet; from three on the digits must stay a piece of a number.
        if (taken.length >= PIECE_DIGITS_MIN && !pieces.has(taken)) return;
        // Seven digits of a number hold the lines that gave them, and every line that goes on with it.
        if (taken.length >= DIGIT_RUN_MIN) {
          if (!seven) for (const index of giver) held[index] = true;
          seven = true;
          held[at] = true;
        }
      }
    };
    walk(start, '', [], SKIPS_MAX, false);
  }
}

/**
 * Which of the answer lines a feature has kept, in the order the reader sees them, must go because a phone number or an address is cut over two or three of them (#9150): each line passed the contact check alone, and
 * the model can split a number over two lines ("liên hệ 0901 234" and "xác nhận 567"). `holds` is the feature's own contact check for a text. A run of two lines, then of three when no pair inside it counts, is read
 * joined with a space and with nothing; both lines of a run that holds go, and the lines that are left are read again (the two sides of a removed line are neighbours), until a round removes nothing, which takes at most
 * one round more than there are lines. A line that holds a contact alone (a bare domain the cited line itself writes is let through by the feature's check) is never part of a run: every join with it would hold. Pure.
 */
export function linesHeldByJoin(texts: readonly string[], holds: (text: string) => boolean, without?: (text: string) => string): boolean[] {
  // The lines read as they are, and (when `without` says how) read again with the words that hold a contact alone taken out; a line held by either is held (the second only adds: it can change which lines pair up).
  const plain = joinedHeld(texts, holds);
  if (without === undefined) return plain;
  const rewritten = joinedHeld(texts, holds, without);
  return plain.map((value, index) => value || (rewritten[index] as boolean));
}

function joinedHeld(texts: readonly string[], holds: (text: string) => boolean, without?: (text: string) => string): boolean[] {
  const held = texts.map(() => false);
  // A line that holds a contact alone (a bare domain its cited line writes) is read without those words when `without` says how (#9155): the number split beside it is still a number. If it still holds, it is left out.
  const forms = texts.map((text) => (without !== undefined && holds(text) ? without(text) : text));
  const alone = forms.map((form) => holds(form));
  for (let round = 0; round <= texts.length; round += 1) {
    const live = texts.flatMap((_, index) => (held[index] === true ? [] : [index]));
    const together = (from: number, to: number): boolean => {
      const members = live.slice(from, to + 1);
      if (members.some((index) => alone[index] === true)) return false;
      const parts = members.map((index) => forms[index] as string);
      // Read with a space; read with nothing only where every junction can cut a contact detail (a line that ends in a digit or an at sign): a sentence that ends in a full stop, glued to the next, reads as a domain.
      const glued = parts.slice(0, -1).every((part) => /[\d@]$/u.test(safeNormalize(part, 'NFKC').trimEnd()));
      return holds(parts.join(' ')) || (glued && holds(parts.join('')));
    };
    const found = new Set<number>();
    for (let i = 0; i + 1 < live.length; i += 1) if (together(i, i + 1)) for (const k of [i, i + 1]) found.add(live[k] as number);
    for (let i = 0; i + 2 < live.length; i += 1) {
      // A triple counts only when no line inside it is already part of a pair.
      if ([i, i + 1, i + 2].some((k) => found.has(live[k] as number))) continue;
      if (together(i, i + 2)) for (const k of [i, i + 1, i + 2]) found.add(live[k] as number);
    }
    if (found.size === 0) break;
    for (const index of found) held[index] = true;
  }
  return held;
}

// `quotesGrounded` lives in quoted-phrases.ts (a leaf module, #9406); the old name stays exported from here.
export { quotesGrounded };

// ---- #9390: the Vietnamese numbers in words, as a whole. `numberWordsIn` reads the scale words ("trăm", "mươi", "triệu"), a few units after a digit word ("hai ngày", "chín giờ") and English number words, one
// match each, so two different numbers that share their scale words matched alike: "hai mươi triệu" for the cited "ba mươi triệu", "bảy phần trăm" for "sáu phần trăm" and "ba chuyến" for "hai chuyến"
// all gave the same matches and passed. A written number is read here as a run of number words ("ba mươi", "một triệu hai trăm nghìn"), and the run of a sentence must be one the cited text writes.
// A digit word alone is a number only before a unit of a count ("sáu phần trăm", "hai người"): "một số", "hai bên", "anh Hai", "năm nay", "ba mẹ" say no number. "một" alone is left out (it is also the article: "một hợp
// đồng" is "a contract", and a model adds it freely), and "không" is no digit word here (it is "no"). A lone "một" that a sentence writes is not compared: a known limit.
const NUMBER_RUN_STRONG = 'mươi|chục|trăm|nghìn|ngàn|triệu|tỷ|tỉ|rưỡi';
// "linh" and "lẻ" ("một trăm linh năm") continue a run but start none: "Linh" is a name.
const NUMBER_RUN_JOIN = 'linh|lẻ';
const NUMBER_RUN_DIGITS = 'một|mốt|hai|ba|bốn|tư|năm|lăm|sáu|bảy|tám|chín|mười';
const NUMBER_RUN_WORD = `(?:${NUMBER_RUN_STRONG}|${NUMBER_RUN_DIGITS}|${NUMBER_RUN_JOIN})`;
// What a lone digit word may count: a percent, a weight, a trip, people and things sold or used, and the units of time and money numberWordsIn already reads. Not the nouns a sentence enumerates by itself
// ("hai cuộc họp", "ba việc", "hai khoản", "một bản"): a digest or a brief counts those without a fact saying the count, and a check on them would drop honest sentences. Not "bên", "số", "mẹ", "nay" (no unit).
// (#11448) "kí", "kílô", "kilô", "kilôgam" and "kilogam" (and "kí lô", written as one word before the scan) are the weight "kg" only in a context that says so: after them the text ends, a mark ends the phrase, a digit or a number word follows ("hai kí rưỡi",
// "hai kí, ba lạng"), or one of the goods that are weighed ("hai kí gạo"). An ALLOW list, on both sides of the comparison: the same words start other words ("kí hiệu", "kí tự", "kí quỹ", "kí túc xá", "kí tên", "kilô mét", "kilô byte", "kilô oát"),
// and a cited "hai kí tự" must not ground "hai kg" any more than a sentence "tám kí tự" (a password length) may be dropped as a weight. ("ký" and "kg" keep dev's reading: no guard.)
// The SENTENCE side reads "kí", "kilô", "kílô", "kilôgam" and "kilogam" as a weight in the context of #11528 (a wide allow list: the text ends, a mark, a number, a good): a weight a sentence says is checked wherever it is likely to be one, so the sentence
// side only drops. The narrow context below applies to the CITED lines only (a cited line grounds a weight only where it is surely one).
const KG_GOODS_WIDE = 'gạo|thịt|cá|rau|đường|cà phê|muối|bột|trái cây|hoa quả|thức ăn|hàng|sữa|trà|dầu|than|xi măng|thép|nhựa|giấy|vải|hạt|đậu|bánh|tôm|mực|bò|heo|gà|lúa|ngô|khoai|cam|xoài|chuối';
const KG_AFTER_WIDE = `(?=\\s*(?:$|[.!?;:…)\\]"”]+(?=\\s|$)|,\\s*(?:\\p{N}|${NUMBER_RUN_WORD}(?![\\p{L}\\p{N}]))|\\p{N}|(?:rưỡi|${KG_GOODS_WIDE})(?![\\p{L}\\p{N}])))`;
const KG_GOODS_NARROW = 'gạo|thịt|đường|muối|bột|sữa|trà|dầu|nhựa|thép|vải|rau|đậu|bánh|tôm|mực|heo|lúa|ngô|khoai|xoài|chuối|cà phê|trái cây|hoa quả|thức ăn|xi măng|miễn phí|dùng thử|khuyến mãi';
// A good that starts other words ("cam kết", "cá cược", "giấy tờ", "hàng hóa", "hạt nhân", "than phiền", "bò cạp", "gà"): it is a weighed good only when the phrase ends right after it.
const KG_GOODS_END = 'cam|cá|giấy|hàng|hạt|than|bò|gà';
// The smaller weights that follow a number after the weight word ("hai kí 3 lạng", "hai kí, ba lạng"): a bare digit after "kí" is as often a count of people or things.
const KG_SUB = '(?:lạng|lượng|gam|gram|cân|yến|tạ)(?![\\p{L}\\p{N}])';
// What may stand after the weight word (see above). ":" and the closing quotes and brackets are neutral (skipped, never a phrase end: "hai kí: tự động", \"hai kí\" tự).
const KG_CONTEXT_NARROW =
  `[\\s:)\\]"”]*(?:$|[.!?;…]+(?=\\s|$)|(?:,\\s*)?(?:\\p{N}[\\p{N}.,]*|${NUMBER_RUN_WORD}(?![\\p{L}\\p{N}]))\\s*${KG_SUB}|(?:rưỡi|${KG_GOODS_NARROW})(?![\\p{L}\\p{N}])|(?:${KG_GOODS_END})(?![\\p{L}\\p{N}])(?=\\s*(?:$|[.!?;,…:)\\]"”]|(?:và|cho|nữa|mỗi|hoặc|với|rồi)(?![\\p{L}\\p{N}]))))`;
// A line break after the weight word, when the next line goes on in lower case, is no end of the phrase on the cited side ("hai kí" + line break + "hiệu" must not ground "hai kg"): the lines are read each on its own, so a mark is put in front of
// the break. A line that ends with the weight and is followed by a line that starts with a capital, a digit or a bullet is an independent line (the facts a sentence cites are joined by a line break): its weight stands (the Codex review of #11528). Declared
// residual: "kí" + line break + a capitalised "Hiệu" reads as a weight.
const KG_BEFORE_BREAK_RE = /(?<![\p{L}\p{N}])(kí[ \t]*lô|kílô|kilôgam|kilogam|kilô|kí|ký)([\s\p{Cf}\u115f\u1160\u3164\uffa0]*[\r\n\u2028\u2029])/giu;
// (an `i` flag makes \p{Ll} match capitals too, so the case of the next line is looked at on its own)
const LOWER_CASE_NEXT_RE = /^[\s\p{Cf}\u115f\u1160\u3164\uffa0]*\p{Ll}/u;
const markWeightBeforeBreak = (text: string): string =>
  text.replace(KG_BEFORE_BREAK_RE, (whole: string, word: string, brk: string, at: number) => (LOWER_CASE_NEXT_RE.test(text.slice(at + whole.length)) ? `${word} \u00b7${brk}` : whole));
// (#11537, #11531) On the CITED side (each line on its own) a weight word ("kí", "kilô", ... and "ký") is read as a weight only in the narrow context ("hai ký tự" and "hai kí hiệu" ground no "hai kg"). A word out of that context is masked ("kíx"); see citedLineNumbers.
const KG_UNGUARDED_RE = new RegExp(`(?<![\\p{L}\\p{N}])(kílô|kilôgam|kilogam|kilô|kí|ký)(?![\\p{L}\\p{N}])(?!${KG_CONTEXT_NARROW})`, 'giu');
const KI_LO_RE = /(?<![\p{L}\p{N}])kí\s*lô(?![\p{L}\p{N}])/giu;
const KG_WORD = `(?:kílô|kilôgam|kilogam|kilô|kí)${KG_AFTER_WIDE}`;
// What a lone digit word may count: a percent, a weight, a trip, people and things sold or used, and the units of time and money numberWordsIn already reads. Not the nouns a sentence enumerates by itself
// ("hai cuộc họp", "ba việc", "hai khoản", "một bản"): a digest or a brief counts those without a fact saying the count, and a check on them would drop honest sentences. Not "bên", "số", "mẹ", "nay" (no unit).
const COUNT_UNIT =
  `(?:phần trăm|người|chuyến|ký|${KG_WORD}|kg|cái|chiếc|bộ|lần|thùng|bao|hộp|lô|xe|máy|bàn|ghế|cây|ngày|tuần|tháng|quý|năm|đồng|đô|giờ|phút|nghìn|ngàn|triệu|tỷ|tỉ)`;
const NUMBER_RUN_RE = new RegExp(`(?<![\\p{L}\\p{N}])${NUMBER_RUN_WORD}(?:\\s+${NUMBER_RUN_WORD})*(?![\\p{L}\\p{N}])`, 'giu');
const UNIT_AFTER_RE = new RegExp(`^\\s+${COUNT_UNIT}(?![\\p{L}\\p{N}])`, 'iu');
const STRONG_RE = new RegExp(`^(?:${NUMBER_RUN_STRONG})$`, 'iu');
// One spelling for the words people write two ways, on both sides of the comparison, and only where the word is a number: "mốt" and "một", "tư" and "bốn" only right after "mươi" ("hai mươi tư"; a lone "thứ tư", "tháng tư",
// "đầu tư" or "trường tư" is no number, so a lone "tư" or "mốt" counts like a lone "một": not compared), "tỉ" and "tỷ" only after a number word or a digit ("tỉ lệ" and "tỉ mỉ" are no number), "linh" and "lẻ", "ngàn" and "nghìn".
// "lăm" and "năm" are NOT unified: "hai mươi năm" is twenty years, so "năm" for 25 would tie 25 to 20 ("hai mươi lăm triệu" is not "hai mươi năm triệu"). The non-standard "năm" for 25 is dropped.
const AFTER_TEN: Readonly<Record<string, string>> = { mốt: 'một', tư: 'bốn' };
const ALWAYS_SPELLED: Readonly<Record<string, string>> = { lẻ: 'linh', ngàn: 'nghìn' };
const LONE_NOT_COUNTED: ReadonlySet<string> = new Set(['một', 'mốt', 'tư']);
// The unit of a lone digit word is part of what is compared ("hai ngày" is not "hai tuần"), and the spellings of one unit are one key: "ký", "kí", "kilô" and "kilogam" are "kg". A closed list; a unit that is not on it
// ("tấn") stays its own key. All four are count units of the scan (`COUNT_UNIT`, #11448), and they are one key.
const UNIT_SPELLING: Readonly<Record<string, string>> = { ký: 'kg', kí: 'kg', kilô: 'kg', kílô: 'kg', kilôgam: 'kg', kilogam: 'kg' };
// "năm" after one of these and in front of one of these time words is the year ("ba tỷ năm nay", "hai triệu năm ngoái"): a whitelist of both, nothing else changes. The time words are kept to those where the year reading clearly wins:
// "nay" and "ngoái" only. In speech "ba triệu năm" can be "three and a half million" ("năm" for the half), and "một trăm năm qua", "năm trước", "năm tới", "năm sau" are durations as often as years, so a word after which another
// reading stays plausible is left out ("rồi": "ba triệu năm rồi" is not read as "ba triệu" and the year). Fail closed; the ambiguous ones are tracked in #11435.
const YEAR_AFTER_SCALE: ReadonlySet<string> = new Set(['trăm', 'nghìn', 'ngàn', 'triệu', 'tỷ', 'tỉ']);
const TIME_WORD_AFTER_RE = /^\s+(?:nay|ngoái)(?![\p{L}\p{N}])/iu;
const NUMBER_WORD_BEFORE = `(?:${NUMBER_RUN_STRONG}|${NUMBER_RUN_DIGITS}|\\d+)`;
// A number ENDS where the text ends, at a mark, at a digit, at another number word or at a unit of a count or of money. "tỉ" is "tỷ", and "tư" or "mốt" after "mươi" is "bốn" or "một", only when the word ends the number: the
// same word starts other words ("tỉ lệ", "tỉ giá", "tỉ trọng", "tỉ suất", "tỉ số", "thứ năm tỉ giá", "hai mươi tư vấn viên", "ba mươi tư nhân", "năm mươi tư liệu"), and any other word after it says no number. A whitelist of what
// follows, never a list of the words that must not.
const NUMBER_END = `(?:${COUNT_UNIT}|vnd|vnđ|usd|eur|${NUMBER_RUN_WORD})(?![\\p{L}\\p{N}])`;
// (#11517) A MARK that ends a number is a plain mark: no letter, no digit, no blank, and no combining mark or format character (a variation selector or a combining accent after "tỉ" is part of the word that goes on, not a mark); at the very end of the text such characters are skipped ("tỉ" + a stray invisible character is still the end).
const END_MARK = '[^\\p{L}\\p{N}\\p{M}\\p{Cf}\\s]';
// A mark ends a number only when it is followed by a blank or the end of the text, so a joining mark ("tỉ-lệ", "tỉ/giá", "tỉ…lệ", "tư-vấn") or an opening bracket in front of a letter ("tỉ (lệ)") does not: the word goes on. Sticky: read
// from `lastIndex` in the text itself, never in a cut of it (a run of marks longer than a window must not look like the end).
// The first word after a number, past blanks and marks left in between (a variation selector, a combining mark: they are no part of a word here).
const FOLLOWING_WORD_RE = /^[\s\p{M}\p{Cf}]*(\p{L}+)/u;
const NUMBER_ENDS_RE = new RegExp(`\\s*(?:$|[^\\p{L}\\p{N}\\s]+(?=\\s|$)|\\p{N}|${NUMBER_END})`, 'iuy');
// The CITED text's reading of the end of a number (#11517), read by a scan and no backtracking regex (blanks and hidden characters before a mark made one quadratic, and U+FEFF is both a blank and a format character): blanks, then a run of
// variation selectors, combining marks and format characters, then blanks, then what ends a number. Such a run counts only in front of a blank, the end of the text or a plain mark: glued to the word that goes on ("tỉ" + a selector + "hai trăm")
// it is part of that word, and no number ends there. The sentence's side keeps the reading above, so that a sentence that says "năm tỉ" + a stray selector + a blank is still checked as the number it says.
const CITED_END_TAIL_RE = new RegExp(`(?:$|${END_MARK}+(?=\\s|$)|\\p{N}|${NUMBER_END})`, 'iuy');
const CITED_BLANKS_RE = /\s*/uy;
const CITED_HIDDEN_RUN_RE = /[\p{M}\p{Cf}]+/uy;
const CITED_GLUE_OK_RE = new RegExp(`(?:\\s|$|${END_MARK})`, 'uy');
const citedNumberEnds = (text: string, from: number): boolean => {
  CITED_BLANKS_RE.lastIndex = from;
  CITED_BLANKS_RE.test(text);
  let at = CITED_BLANKS_RE.lastIndex;
  CITED_HIDDEN_RUN_RE.lastIndex = at;
  if (CITED_HIDDEN_RUN_RE.test(text)) {
    at = CITED_HIDDEN_RUN_RE.lastIndex;
    CITED_GLUE_OK_RE.lastIndex = at;
    if (!CITED_GLUE_OK_RE.test(text)) return false;
    CITED_BLANKS_RE.lastIndex = at;
    CITED_BLANKS_RE.test(text);
    at = CITED_BLANKS_RE.lastIndex;
  }
  CITED_END_TAIL_RE.lastIndex = at;
  return CITED_END_TAIL_RE.test(text);
};
// Scanned forward from the number word (a lookbehind over a long row of blanks would be quadratic). "tỉ mỉ" (also "tỉ, mỉ") is meticulous, no number.
const TI_AFTER_NUMBER_RE = new RegExp(`(?<![\\p{L}\\p{N}])(${NUMBER_WORD_BEFORE}\\s+)tỉ(?![\\p{L}\\p{N}])(?![\\s,]+mỉ)(?=\\s*(?:$|[^\\p{L}\\p{N}\\s]+(?=\\s|$)|\\p{N}|${NUMBER_END}))`, 'giu');
const CITED_TI_CANDIDATE_RE = new RegExp(`(?<![\\p{L}\\p{N}])(${NUMBER_WORD_BEFORE}\\s+)tỉ(?![\\p{L}\\p{N}])(?![\\s,]+mỉ)`, 'giu');
// (#11396) The CITED text's "tỉ" before a function word (a preposition, a conjunction, a particle: "Chi hai tỉ cho thiết bị") is "tỷ" too, so an honest sentence "hai tỷ" for it is kept. A whitelist of function words that start no ratio compound ("tỉ lệ", "tỉ giá",
// "tỉ trọng", "tỉ suất", "tỉ số", "tỉ khối", "tỉ mỉ"): any other word after "tỉ" stays "tỉ", so a cited "thứ năm tỉ giá" does not ground "năm tỷ". Applied to the cited side only (the sentence's side reads a leftover "tỉ" as "tỷ" already).
const TI_FUNCTION_WORDS = 'cho|để|vào|từ|của|trên|dưới|với|và|hoặc|nữa|thôi|rồi|nhé|ạ';
const TI_BEFORE_FUNCTION_RE = new RegExp(`(?<![\\p{L}\\p{N}])(${NUMBER_WORD_BEFORE}\\s+)tỉ(?![\\p{L}\\p{N}])(?=\\s+(?:${TI_FUNCTION_WORDS})(?![\\p{L}\\p{N}]))`, 'giu');
const TI_MI_RE = /(?<![\p{L}\p{N}])tỉ[\s,]+mỉ(?![\p{L}\p{N}])/giu;
// The scan of `numberWordsIn` reads "tỷ" and "ngàn" but not "tỉ", so the text is given one spelling of those two before it is scanned ("tỉ" only right after a number and where it ends the number).
const citedTiToTyText = (text: string): string => text.replace(CITED_TI_CANDIDATE_RE, (whole: string, before: string, at: number) => (citedNumberEnds(text, at + whole.length) ? `${before}tỷ` : whole));
const oneSpellingText = (text: string, cited = false): string => (cited ? citedTiToTyText(text) : text.replace(TI_AFTER_NUMBER_RE, '$1tỷ')).replace(/(?<![\p{L}])ngàn(?![\p{L}])/giu, 'nghìn');
// The cited text's spelling: the same, and a "tỉ" before a function word is "tỷ" (#11396). The lines read by `spokenNumbersIn` get ONLY the function-word rewrite, never `oneSpellingText` (that one works on the raw text, where a hidden
// character before a blank would look like the end of a number: a cited "năm tỉ\u200b giá" must not become "năm tỷ").
const citedSpellingText = (text: string): string => oneSpellingText(text, true).replace(TI_BEFORE_FUNCTION_RE, '$1tỷ');
// What a unit may be followed by is looked at in a window, never in the rest of the text (a long text with many numbers would be quadratic).
const UNIT_WINDOW = 40;
const HIDDEN_RE = /(?![\t\n\r])\p{Cc}|\p{Cf}|[\u{E0000}-\u{E007F}]/gu;
// U+2800 (a braille blank) draws nothing either.
const BLANK_RE = /\u2800/gu;

// (#11903) The text after a run of number words, for the test of the time word of the year rule: in the mark-aware reading the combining marks and variation selectors left in front of a blank (with or without a blank before them) are skipped, as the text without them reads ("năm\ufe0f nay" is "năm nay").
// A mark glued to the time word ("năm \ufe0fnay") is not skipped: the word is not "nay" there, as in the text itself.
const afterRun = (rest: string, marksAware: boolean): string => (marksAware ? rest.replace(/^(?:\s*\p{M}+)+(?=\s)/u, '') : rest);

/** The numbers a text writes in Vietnamese words, one string each: a run of number words ("ba mươi triệu"), and a lone digit word with the count unit that follows it ("sáu phần trăm"). Lower case, single spaces, one spelling per word. */
export function spokenNumbersIn(text: string): string[] {
  return readSpokenNumbers(text, false);
}

// `cited` is the reading of a CITED line (an internal flag: the sentence's side and the other callers read as before).
function readSpokenNumbers(text: string, cited: boolean, tagFollow = false, marksAware = false): string[] {
  // An invisible filler or a zero-width or format character between two words ("hai mươi" + U+3164 or U+200B + "triệu") is a blank, so that it cannot hide a number from the comparison; blanks are then one space, so that a
  // long row of them cannot push a unit out of its window. "tỉ mỉ" (meticulous) is one word, no number.
  const read = safeNormalize(text.replace(HIDDEN_RE, ' ').replace(INVISIBLE_FILLER_RE, ' ').replace(BLANK_RE, ' '), 'NFKC')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .replace(TI_MI_RE, 'tỉmỉ')
    .replace(/(?<![\p{L}\p{N}])kí lô(?![\p{L}\p{N}])/gu, 'kilô');
  const out: string[] = [];
  for (const m of read.matchAll(NUMBER_RUN_RE)) {
    // "linh" and "lẻ" only continue a number, and so does "tỉ": a run that starts or ends with one is a number and a name or a word ("Linh ba người", "tỉ lệ").
    const raw = m[0].split(/\s+/u);
    let from = 0;
    while (from < raw.length && (raw[from] === 'linh' || raw[from] === 'lẻ' || raw[from] === 'tỉ')) from += 1;
    let to = raw.length;
    while (to > from && (raw[to - 1] === 'linh' || raw[to - 1] === 'lẻ')) to -= 1;
    if (to <= from) continue;
    // "năm" after a scale word and in front of a time word is the year, not the digit five ("ba tỷ năm nay" is three billion, this year): the number ends before it. Only these words: "ba tỷ năm trăm" is 3,500,000,000.
    if (to === raw.length && to - from > 1 && raw[to - 1] === 'năm' && YEAR_AFTER_SCALE.has(raw[to - 2] as string) && TIME_WORD_AFTER_RE.test(afterRun(read.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + UNIT_WINDOW), marksAware))) to -= 1;
    const end = (m.index ?? 0) + m[0].length;
    // The last word of the number is followed by the text after the run (a trailing "linh" or "lẻ" that was cut off is a number word too): it is spelled as a number only where the number ends there.
    NUMBER_ENDS_RE.lastIndex = end;
    // (#11517) Only a run that ends in "tỉ" or "tư" (the two words that are a number only where it ends: "hai mươi tư vấn viên", "thứ năm tỉ giá") gets the cited reading of the end; the rest read as on dev, where the end decides nothing ("mốt" after "mươi" is "một" whatever follows, and any other word after it ends no number).
    const lastWord = raw[raw.length - 1];
    const endsHere = to < raw.length || ((cited || marksAware) && (lastWord === 'tỉ' || lastWord === 'tư') ? citedNumberEnds(read, end) : NUMBER_ENDS_RE.test(read));
    const words = raw.slice(from, to).map((word, i, all) => {
      const last = i === all.length - 1;
      // "mốt" right after "mươi" is "một" whatever follows ("hai mươi mốt khách" is 21); "tỉ" and "tư" are a number only where it ends ("hai mươi tư vấn viên").
      if (last && !endsHere && (word === 'tỉ' || (AFTER_TEN[word] !== undefined && !(word === 'mốt' && all[i - 1] === 'mươi')))) return word;
      if (word === 'tỉ') return 'tỷ';
      const afterTen = i > 0 && all[i - 1] === 'mươi' ? AFTER_TEN[word] : undefined;
      return afterTen ?? ALWAYS_SPELLED[word] ?? word;
    });
    const unit = to < raw.length ? null : UNIT_AFTER_RE.exec(read.slice(end, end + UNIT_WINDOW));
    // (#11517) A run whose last word is "tư" left as it is, because no number ends there ("hai mươi tư vấn viên", "hai mươi tư khách"), is held with the word that follows it when the comparison asks for it (`tagFollow`): the compound is told from another, so
    // "Có hai mươi tư khách." is not grounded by a cited "hai mươi tư vấn viên" (marked or not), while the sentence that repeats the same words still is. The keys `spokenNumbersIn` returns are the same as before.
    // Only "tư" is ambiguous after a tens or scale word; "mốt" there is always a number ("một trăm mốt" is 110), so it is never tagged.
    const leftAfterTen = to === raw.length && !endsHere && raw[raw.length - 1] === 'tư';
    if (tagFollow && leftAfterTen && words.length > 1) {
      out.push(`${words.join(' ')}\u0000${FOLLOWING_WORD_RE.exec(read.slice(end, end + UNIT_WINDOW))?.[1] ?? ''}`);
      continue;
    }
    if (words.length > 1 || STRONG_RE.test(words[0] as string)) {
      out.push(words.join(' '));
    } else if (unit !== null && !LONE_NOT_COUNTED.has(words[0] as string)) {
      out.push(`${words[0]} ${unit[0].trim().split(/\s+/u).map((word) => (word === 'tỉ' ? 'tỷ' : (UNIT_SPELLING[word] ?? ALWAYS_SPELLED[word] ?? word))).join(' ')}`);
    }
  }
  return out;
}

// (#11531) The numbers a cited line says. The line is read as it stands (so that a "ký" still ends a number as on dev: "hai mươi tư ký tự" is "hai mươi bốn"), without the weights it names, and again with an out-of-context "ký" masked: only the weights of
// that reading are kept (the masked reading would read "tư" before "ký" as "tư" again). The line is composed first (NFKC), so a decomposed or full-width "ký" is masked too. Both readings also get the "tỉ" before a function word read as "tỷ" (#11396).
const withoutWeights = (keys: string[]): string[] => keys.filter((key) => !key.endsWith(' kg'));
const onlyWeights = (keys: string[]): string[] => keys.filter((key) => key.endsWith(' kg'));
const citedLineNumbers = (raw: string, marksAware = false): string[] => {
  const line = safeNormalize(raw, 'NFKC').replace(KI_LO_RE, 'kilô');
  const out: string[] = [];
  for (const variant of [line, line.replace(TI_BEFORE_FUNCTION_RE, '$1tỷ')]) {
    out.push(...withoutWeights(readSpokenNumbers(variant, true, true, marksAware)), ...onlyWeights(readSpokenNumbers(variant.replace(INVISIBLE_FILLER_RE, ' ').replace(KG_UNGUARDED_RE, '$1x'), true, true, marksAware)));
  }
  return out;
};

// (#11907, #11903) A stray combining mark or variation selector left in a text after composition (NFKC): only then does the mark-aware reading differ from the plain one, so a text without one is read once.
const STRAY_MARK_RE = /\p{M}/u;
const hasStrayMark = (text: string): boolean => STRAY_MARK_RE.test(safeNormalize(text, 'NFKC'));
// The text composed (NFKC) with every mark left in it taken out: the text as a person who typed no stray mark wrote it (#11899, #11922).
const STRAY_MARKS_RE = /\p{M}+/gu;
const withoutStrayMarks = (text: string): string => safeNormalize(text, 'NFKC').replace(STRAY_MARKS_RE, '');
// (#11961) A Latin letter that is composed from a base and a mark and is no Vietnamese letter ("ẗ" of "mốẗ", "ḥ" of "ḥai", "ṉ" of "nghìṉ"): after NFKC it is one character, so it is no stray mark, and a number word that carries one reads as another word.
// The Vietnamese letters are the vowels with their marks and tones (and "đ", which has no decomposition); a letter of another script (a Hangul syllable, a Greek or Cyrillic letter) is no Latin letter and is left as it is.
const VIETNAMESE_BASES = ['a', '\u0103', '\u00e2', 'e', '\u00ea', 'i', 'o', '\u00f4', '\u01a1', 'u', '\u01b0', 'y'];
const VIETNAMESE_TONES = ['', '\u0300', '\u0301', '\u0309', '\u0303', '\u0323'];
const VIETNAMESE_COMPOSED: ReadonlySet<string> = new Set(
  VIETNAMESE_BASES.flatMap((base) => VIETNAMESE_TONES.flatMap((tone) => [safeNormalize(base + tone, 'NFC'), safeNormalize(base.toUpperCase() + tone, 'NFC')])),
);
const NON_ASCII_RE = /\P{ASCII}/gu;
const LATIN_LETTER_RE = /^\p{Script=Latin}$/u;
const isForeignComposed = (char: string): boolean => LATIN_LETTER_RE.test(char) && safeNormalize(char, 'NFD').length > 1 && !VIETNAMESE_COMPOSED.has(char);
const hasForeignComposed = (text: string): boolean => {
  for (const found of safeNormalize(text, 'NFKC').matchAll(NON_ASCII_RE)) if (isForeignComposed(found[0])) return true;
  return false;
};
// The text composed (NFKC) with the marks of its foreign composed Latin letters taken off ("mốẗ" is "mốt"): the text as a person who typed no such mark wrote it. A Vietnamese letter and a letter of another script are left as they are.
const withoutForeignComposedMarks = (text: string): string => safeNormalize(text, 'NFKC').replace(NON_ASCII_RE, (char) => (isForeignComposed(char) ? safeNormalize(char, 'NFD')[0]! : char));

const LINE_BREAK_RE = /[\r\n\u2028\u2029]+/u;

/** Whether every number a sentence says in words ("hai ngày", "ba mươi triệu", "sáu phần trăm", "twenty") is written the same way in the cited text. Digits are compared elsewhere. */
export function numberWordsGrounded(text: string, rawCitedText: string): boolean {
  // A sentence with a flood of marks (#11717) is not grounded; a cited line with one holds nothing (capping it could bring a number and its unit closer than the text as written).
  if (isFloodSentence(text)) return false;
  const citedText = withoutFloodLines(rawCitedText);
  // What a sentence puts in quotation marks is checked to be, word for word, in the cited text (`quotesGrounded`), a cut of a number included ("Một trăm chín" out of "một trăm chín mươi"): it is not read again here.
  // The cited text is a list of lines (the facts a sentence cites are joined by a line break): a number never runs from one line into the next ("Ngân sách ba triệu" and "Hai người phụ trách" are not "ba triệu hai"). The
  // sentence side is read as one text, so that a line break written into a sentence cannot split a number it says.
  const groundedOn = (said: string, cited: string, marksAware: boolean): boolean => {
    const sentence = withoutQuotedPhrases(said);
    const citedLines = markWeightBeforeBreak(safeNormalize(cited, 'NFKC')).split(LINE_BREAK_RE);
    const spoken = [...numberWordsIn(oneSpellingText(said)), ...readSpokenNumbers(sentence, false, true, marksAware)];
    if (spoken.length === 0) return true;
    const held = new Set([...numberWordsIn(citedSpellingText(cited)), ...citedLines.flatMap((line) => citedLineNumbers(line, marksAware))]);
    // A number of the sentence that ends in "tỉ" left as it is (the word after it is not one that ends a number: "Chi hai tỉ cho thiết bị") is the number the cited text writes with "tỷ" as well as the one it writes with "tỉ". Only
    // the sentence's side reads it so: a cited "thứ năm tỉ giá" is no "năm tỷ", and a sentence that says "năm tỷ" is not grounded by it.
    return spoken.every((w) => held.has(w) || (w.endsWith(' tỉ') && held.has(`${w.slice(0, -2)}tỷ`)));
  };
  if (!groundedOn(text, citedText, false)) return false;
  // (#11907, #11903) A stray mark in either text (a variation selector or a combining mark that composes with nothing) must not change what a number says: glued to a "tư" or "tỉ" of the SENTENCE it does not end the number ("Có hai mươi tư\ufe0f vấn
  // viên." says twenty consultants, not twenty-four), and between "năm" and "nay" of the CITED text it does not hide the year rule ("ba tỷ năm\ufe0f nay" is three billion, this year). So when a mark is left after composition the texts are read once more
  // with the ends of numbers read as the cited side reads them and the marks skipped before a time word, and BOTH readings must ground the sentence: the second one can only drop a sentence, never keep one.
  if (hasStrayMark(withoutQuotedPhrases(text)) || hasStrayMark(citedText)) {
    if (!groundedOn(text, citedText, true)) return false;
    // (#11899, #11922) And once more on the two texts with the stray marks taken out, the verdict of the text with no mark: a mark between two number words of the cited text splits the run ("hai mươi tư\ufe0f triệu" is no "hai mươi bốn" and "người"), and
    // a mark in front of the unit of a number of the sentence hides the unit from the comparison ("hai mươi tư\ufe0f ngày"). The sentence must be grounded as the text without the marks is, so this too can only drop.
    if (!groundedOn(withoutStrayMarks(text), withoutStrayMarks(citedText), false)) return false;
  }
  // (#11961) A mark that composes into a Latin letter of no Vietnamese word is no stray mark after NFKC, so the readings above do not see it ("mốẗ" for "mốt"). Only a text that holds such a letter pays for one more reading, of the two texts with the marks of those letters
  // taken off: the sentence must be grounded as the text without them is. A Vietnamese letter and the letters of other scripts are left as they are, so a text that holds none of them is read as before.
  if (hasForeignComposed(withoutQuotedPhrases(text)) || hasForeignComposed(citedText)) return groundedOn(withoutForeignComposedMarks(text), withoutForeignComposedMarks(citedText), false);
  return true;
}

export { dayWordsGrounded, dayWordsIn } from '../day-words.ts';

/** The three claims a digit comparison misses, against the one text a sentence cites: a quotation, a number in words and a weekday or relative date. */
export function claimsGrounded(text: string, rawCitedText: string): boolean {
  if (isFloodSentence(text)) return false;
  const citedText = withoutFloodLines(rawCitedText);
  return quotesGrounded(text, [citedText]) && numberWordsGrounded(text, citedText) && dayWordsGrounded(text, citedText);
}

/**
 * The lines a model sentence cites, when EVERY one of them reads like an instruction to the model (`readsLikeInstruction`, #9283): such a sentence repeats an injected line and cites it, so it is dropped. A sentence
 * that also cites an ordinary line is kept (a known gap, #9323). No cited line at all is not an echo (the citation checks drop it for their own reason).
 */
export const everyLineReadsLikeInstruction = (lines: readonly string[]): boolean => lines.length > 0 && lines.every((line) => readsLikeInstruction(line));

/**
 * The lines a model item cites, when ANY one of them reads like an instruction to the model (`readsLikeInstruction`, #9323 slice 1): an item that rests on a second where an injected line stands next to an ordinary line (of the
 * same speaker, for commitments) repeats the injected line even though it also cites an ordinary one, so it is dropped. The all-lines rule above keeps such an item, which makes one ordinary line at the same second a free bypass.
 * No cited line at all is not an echo (the citation checks drop it for their own reason).
 */
export const anyLineReadsLikeInstruction = (lines: readonly string[]): boolean => lines.some((line) => readsLikeInstruction(line));
