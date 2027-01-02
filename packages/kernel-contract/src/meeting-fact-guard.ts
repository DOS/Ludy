// SPDX-License-Identifier: AGPL-3.0-only
// The input side of the member-mode Vy features that read PUBLISHED meeting minutes line by line (share check #9049, customer voice #9050, project status #9051; #9072): which facts may be given to the model (or
// shown in a code-only block) because they hold no contact detail, read alone AND across neighbours. One module, so that the three features cannot drift apart again.
//
// A summary is cut into lines, a list into rows, and a phone number or an address broken over two or three of them ("SĐT: 090" and "1234567", "Gọi 0901", "hoặc lan@example.com" and "234 567") holds no contact detail in
// any one of them but reads as one when the model puts them together. The one rule that finds a contact detail is `holdsContactDetail`; this file decides which facts to keep out because of it. Pure: no model call,
// database or network access, and linear in the text it is given (each fact is looked at a bounded number of times, joined with at most two neighbours).
import { holdsContactDetail } from './contact-detail.ts';

const MAX_PASSES = 4;

/** The most characters of one raw fact a read may hold (the schemas of the minutes-reading features cap a fact's raw text here; the shown text is cut at MEETING_FACT_TEXT_CHARS). */
export const MEETING_FACT_RAW_CHARS_MAX = 2_000;

/** The most characters of a fact the model is given or the screen shows (UTF-16 units, the length `z.string().max()` counts). */
export const MEETING_FACT_TEXT_CHARS = 300;

// Hermes-safe classifier for control, format, BiDi, line/paragraph separator, whitespace,
// variation selector, invisible filler, and Unicode Tag code points (no Unicode property escapes or lookbehinds).
function isFactSeparatorOrInvisible(code: number): boolean {
  if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  if (code >= 0xd800 && code <= 0xdfff) return true;
  if (code >= 0xe0000 && code <= 0xe007f) return true;
  if (code >= 0xe0100 && code <= 0xe01ef) return true;
  if (code >= 0xfe00 && code <= 0xfe0f) return true;
  return (
    code === 0x00a0 ||
    code === 0x00ad ||
    code === 0x034f ||
    (code >= 0x0600 && code <= 0x0605) ||
    code === 0x061c ||
    code === 0x06dd ||
    code === 0x070f ||
    code === 0x0890 ||
    code === 0x0891 ||
    code === 0x08e2 ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x1680 ||
    code === 0x17b4 ||
    code === 0x17b5 ||
    (code >= 0x180b && code <= 0x180f) ||
    (code >= 0x2000 && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202f) ||
    code === 0x205f ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3000 ||
    code === 0x3164 ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    code === 0x110bd ||
    code === 0x110cd ||
    (code >= 0x13430 && code <= 0x1343f) ||
    (code >= 0x1bca0 && code <= 0x1bca3) ||
    (code >= 0x1d173 && code <= 0x1d17a)
  );
}

// Collapses every run of separators, controls, format/BiDi chars, variation selectors, invisible fillers,
// Unicode Tags, and lone surrogates into a single ASCII space and trims leading/trailing spaces in one linear pass.
function flattenFact(value: string): string {
  const len = value.length;
  let out = '';
  let chunkStart = -1;
  let needSpace = false;

  for (let i = 0; i < len; i += 1) {
    const unit = value.charCodeAt(i);
    if (unit >= 0x21 && unit <= 0x7e) {
      if (chunkStart === -1) {
        if (needSpace && out.length > 0) out += ' ';
        needSpace = false;
        chunkStart = i;
      }
      continue;
    }

    let cp = unit;
    let step = 1;
    let isSep = false;

    if (unit <= 0x20 || (unit >= 0x7f && unit <= 0x9f)) {
      isSep = true;
    } else if (unit >= 0xd800 && unit <= 0xdbff) {
      if (i + 1 < len) {
        const low = value.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
          step = 2;
          isSep = isFactSeparatorOrInvisible(cp);
        } else {
          isSep = true;
        }
      } else {
        isSep = true;
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      isSep = true;
    } else {
      isSep = isFactSeparatorOrInvisible(cp);
    }

    if (isSep) {
      if (chunkStart !== -1) {
        out += value.slice(chunkStart, i);
        chunkStart = -1;
      }
      if (out.length > 0) needSpace = true;
    } else if (chunkStart === -1) {
      if (needSpace && out.length > 0) out += ' ';
      needSpace = false;
      chunkStart = i;
    }

    if (step === 2) i += 1;
  }

  if (chunkStart !== -1) {
    out += value.slice(chunkStart, len);
  }
  return out;
}

/** A text cut to at most `max` UTF-16 units, never leaving half of a surrogate pair at the end. */
export function cutUtf16(value: string, max: number): string {
  if (typeof value !== 'string' || typeof max !== 'number' || !Number.isFinite(max)) return '';
  const limit = Math.floor(max);
  if (limit <= 0) return '';
  if (value.length <= limit) return value;
  let end = limit;
  const last = value.charCodeAt(end - 1);
  // A high surrogate at the end of the cut has lost its low half: leave it out.
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

/**
 * A fact on one line (no control or format character, one space between words), at most `max` UTF-16 units long and never cut inside a surrogate pair. With `ellipsis` a cut text ends in "…" (which counts inside
 * `max`).
 */
export function factFlat(value: string, max: number = MEETING_FACT_TEXT_CHARS, ellipsis = false): string {
  if (typeof value !== 'string' || typeof max !== 'number' || !Number.isFinite(max)) return '';
  const limit = Math.floor(max);
  if (limit <= 0) return '';
  const flat = flattenFact(value);
  if (flat.length <= limit) return flat;
  if (ellipsis !== true) return cutUtf16(flat, limit);
  if (limit === 1) return '…';
  return `${cutUtf16(flat, limit - 1).trimEnd()}…`;
}

// A fact flattened without any cut, and in NFKC: what a join of facts reads as. Each fact is sent whole in a join, so the 300-unit cut of the shown form does not apply to it.
const wholeOf = (text: string): string => factFlat(text, Number.MAX_SAFE_INTEGER).normalize('NFKC');

/**
 * A text without the characters that print as nothing or as a space at either end (trailing whitespace, control characters, format/BiDi characters, variation selectors, invisible fillers, Unicode Tags, lone surrogates).
 * Two facts are sent on separate lines whatever their ends are, so the join of two facts that is read as one text ("congty." and "vn/gia", glued) must not depend on them: `["Xem congty. ", "vn/gia"]` reads as
 * `["Xem congty.", "vn/gia"]` (#9138). Scans by code point from each end using the Hermes-safe `isFactSeparatorOrInvisible` helper (taking astral characters whole, never half of a surrogate pair), linear.
 */
export function trimFactEdges(text: string): string {
  if (typeof text !== 'string') return '';
  let start = 0;
  let end = text.length;
  while (start < end) {
    const code = text.codePointAt(start) as number;
    const width = code > 0xffff ? 2 : 1;
    if (!isFactSeparatorOrInvisible(code)) break;
    start += width;
  }
  while (end > start) {
    const last = text.charCodeAt(end - 1);
    let code = last;
    let width = 1;
    if (last >= 0xdc00 && last <= 0xdfff && end - 2 >= start) {
      const prev = text.charCodeAt(end - 2);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        code = ((prev - 0xd800) << 10) + (last - 0xdc00) + 0x10000;
        width = 2;
      }
    }
    if (!isFactSeparatorOrInvisible(code)) break;
    end -= width;
  }
  if (start === 0 && end === text.length) return text;
  return text.slice(start, end);
}

// A contact detail that only shows once the text is flattened ("0901", a no-break space, "234 567") must be found before it is sent or shown: the text as stored, flattened, and in NFKC (a full-width digit, "…" as
// "...") are all read, whole and uncut.
const holdsContact = (value: string): boolean => holdsContactDetail(value) || holdsContactDetail(value.normalize('NFKC')) || holdsContactDetail(wholeOf(value));

/**
 * Whether a text may be given to the model or shown: not blank, and no link, email address or phone number in it, read as stored, as flattened and as it would be sent. `shown` is the exact form that is sent or shown
 * (the default is `factFlat`, 300 units with no ellipsis; the share check sends 299 units and an ellipsis): a cut can end right after a domain and make one ("acme.com1" cut after "acme.com", then "…" read as "..."), so
 * the cut form is read as well as the whole one.
 */
export function factEligible(text: string, shown: (text: string) => string = (value) => factFlat(value)): boolean {
  if (typeof text !== 'string') return false;
  if (text.trim() === '' || holdsContact(text)) return false;
  const format = typeof shown === 'function' ? shown : (value: string): string => factFlat(value);
  const sent = format(text);
  if (typeof sent !== 'string' || sent.trim() === '') return false;
  return !holdsContactDetail(sent) && !holdsContactDetail(sent.normalize('NFKC'));
}

/** What else holds a fact back from the model, given by the caller (the kernel passes the bare-link check of the member-Vy checks: this package imports no agent code). */
export interface FactHold {
  holdsLink?: (text: string) => boolean;
}

export interface FactHoldOptions {
  /**
   * The paragraph of each fact (the same number for the sentences of one paragraph, same length as the facts; a negative number is no paragraph). A paragraph that holds a contact detail as a whole holds back every
   * one of its facts, however it was cut into sentences.
   */
  paragraphs?: readonly number[];
  /**
   * Facts (same length as the facts; true to mark) that are read fail closed among themselves: a marked fact right next to a marked fact that holds a contact detail ALONE is held back too, whatever it says (the share
   * check reads the sentences of a summary so: the sentence beside a phone number is not shown to the model). Unmarked facts, and the facts a pair or a triple holds, spread nothing.
   */
  failClosedNeighbours?: readonly boolean[];
  /**
   * Facts (same length as the facts; true to mark) already held back for another reason (for instance, a row flagged `contact_in_title` or whose owner or due text holds a contact detail): they stay out and leave the
   * same gap as a fact held back alone, so the facts on either side become neighbours (#9110).
   */
  alsoHeld?: readonly boolean[];
  /**
   * When true, the pre-#9138 `raw` glued floor keeps sentence-ending facts separated from sentence-opening next facts
   * (same rule as `keepsSentenceSpace`) so ordinary Vietnamese/English sentence pairs ("Đã chốt xong." + "Ai phụ trách?")
   * never glue into false domains without needing leading-space padding (#9110). Default: false.
   */
  separateSentences?: boolean;
  /**
   * The exact form of a fact that is sent to the model or shown (default: `factFlat`, 300 UTF-16 units with no ellipsis). The guard reads this form of each fact, as well as the whole text, so a cut that makes a
   * contact detail is found; the share check passes the form it sends (299 units and an ellipsis). Receives the fact's position as a second argument so callers with duplicate raw texts and distinct sent forms can
   * return the exact sent form per index (#9110).
   */
  shown?: (text: string, index: number) => string;
}

function isUpperLetter(ch: string, code: number): boolean {
  if (code >= 0x41 && code <= 0x5a) return true;
  if (code < 0x80) return false;
  if ((code >= 0x2160 && code <= 0x216f) || (code >= 0x24b6 && code <= 0x24cf)) return false;
  return ch !== ch.toLowerCase() && ch === ch.toUpperCase();
}

function isLowerLetter(ch: string, code: number): boolean {
  if (code >= 0x61 && code <= 0x7a) return true;
  if (code < 0x80) return false;
  if (code === 0x0345 || (code >= 0x2170 && code <= 0x217f) || (code >= 0x24d0 && code <= 0x24e9)) return false;
  return ch !== ch.toUpperCase() && ch === ch.toLowerCase();
}

function isSentenceTailPunct(code: number): boolean {
  return code === 0x2c || code === 0x3b || code === 0x3a || code === 0x21 || code === 0x3f;
}

// A fact that opens like a sentence (a capital letter then lower-case ones, as a plain word: "Khách chê giá") is not the tail of an address; "Vn/gia" and a lone "Vn" or "Com" are. The text is read flat.
function opensSentence(read: string): boolean {
  const spaceAt = read.indexOf(' ');
  const hasMoreTokens = spaceAt !== -1;
  const first = hasMoreTokens ? read.slice(0, spaceAt) : read;
  if (first.length === 0 || (!hasMoreTokens && first.length < 4)) return false;

  const firstCp = first.codePointAt(0);
  if (firstCp === undefined) return false;
  const firstStep = firstCp > 0xffff ? 2 : 1;
  if (!isUpperLetter(first.slice(0, firstStep), firstCp)) return false;

  let i = firstStep;
  let lowerCount = 0;
  while (i < first.length) {
    const cp = first.codePointAt(i);
    if (cp === undefined) return false;
    const step = cp > 0xffff ? 2 : 1;
    if (isLowerLetter(first.slice(i, i + step), cp)) {
      lowerCount += 1;
      i += step;
    } else {
      break;
    }
  }
  if (lowerCount === 0) return false;

  while (i < first.length) {
    const cp = first.codePointAt(i);
    if (cp === undefined || !isSentenceTailPunct(cp)) return false;
    i += 1;
  }
  return true;
}

// True only when the previous fact ended a real sentence (at least two characters ending in "." or "。", not a bare "." fragment and not an "@"-token),
// so gluing a sentence-opening next fact would create a false TLD ("xong." + "Ai" -> "xong.Ai") while split emails/domains such as
// ["Gửi cho lan@a", "Cong", "ty", ".", "example"] or ["Xem acme", "corp", ".", " Vn nhé"] stay glued.
function keepsSentenceSpace(joined: string, prevPart: string, nextOpens: boolean): boolean {
  if (!nextOpens || prevPart.length < 2) return false;
  const lastChar = prevPart.charCodeAt(prevPart.length - 1);
  if (lastChar !== 0x2e && lastChar !== 0x3002) return false;
  const tail = joined.slice(joined.lastIndexOf(' ') + 1);
  return !tail.includes('@');
}

// One run of the neighbour rules. `raw`: glued joins read from stored facts (the pre-#9138 floor). `trimmed`: glued joins read from facts without their invisible/space edges. `spaced`: only the join with a space is read, never the glued join (the floor of a list whose facts all end in a space).
type ReadVariant = 'raw' | 'trimmed' | 'spaced';

/**
 * Which of a list of facts (one meeting's facts, in the order read) must not be given because of a contact detail, read fact by fact AND across neighbours. A fact is held back when it holds one alone (or a bare
 * link, by `hold.holdsLink`); when two neighbours hold one read together (joined by a space, and joined with nothing, as a number broken in the middle of its digits), and when three do and no pair inside them
 * already does. The neighbours are those of the facts left after taking out the facts held back alone and the blank ones (a line with only invisible characters), so the two sides of a dropped fact are neighbours.
 * An address cut at its "@" holds back both halves, and a fact held back alone whose digits run right up to a neighbour's digits holds that neighbour back (a number cut in the middle). Only the facts that make the
 * contact detail are held back, never their other neighbours. Pure, linear.
 */
export function factsHeldBack(texts: readonly string[], hold: FactHold = {}, options: FactHoldOptions = {}): boolean[] {
  if (!Array.isArray(texts)) return [];
  const safeHold = hold !== null && typeof hold === 'object' ? hold : {};
  const safeOptions = options !== null && typeof options === 'object' ? options : {};
  const link = typeof safeHold.holdsLink === 'function' ? safeHold.holdsLink : undefined;
  const shown = typeof safeOptions.shown === 'function' ? safeOptions.shown : (value: string): string => factFlat(value);
  const extra = Array.isArray(safeOptions.alsoHeld) ? safeOptions.alsoHeld : undefined;
  const separateSentences = safeOptions.separateSentences === true;
  // Three runs of the same neighbour rules, plus a bounded post-union survivor loop when the union adds holds beyond `floor`, `trimmed`, or `spaced`. The floor (`raw`) is the guard as it was before #9138, so that a fact
  // it held is never released. The glued joins of the floor are read from the facts as stored, so a space or control/invisible character at the end of a fact can change what it holds: `trimmed` reads glued joins from the
  // facts without their edge characters (keeping sentence-starting facts separated so Vietnamese sentence boundaries like "Đã chốt xong." + " Ai phụ trách?" do not glue into false domains), and `spaced` reads only the
  // join with a space (never glued). A fact held by a join is taken out of the neighbours in every run, as in the floor, so a fact is never held for a join with a fact that is held; if the union drops facts across
  // different runs and makes two surviving facts newly adjacent, bounded post-union passes re-check those survivors under `raw`, `trimmed`, and `spaced` (#13349).
  const cache = new Map<string, boolean>();
  const contact = (value: string): boolean => {
    let found = cache.get(`c${value}`);
    if (found === undefined) {
      found = holdsContact(value);
      cache.set(`c${value}`, found);
    }
    return found;
  };
  const linkOf = (value: string): boolean => {
    if (link === undefined) return false;
    let found = cache.get(`l${value}`);
    if (found === undefined) {
      found = link(wholeOf(value));
      cache.set(`l${value}`, found);
    }
    return found;
  };
  // The form of each fact that is sent, flat and in NFKC. Non-string entries fail closed.
  const count = texts.length;
  const safeTexts: string[] = [];
  const trimmedTexts: string[] = [];
  const reads: string[] = [];
  const alone: boolean[] = [];
  let anyTrimmed = false;
  for (let index = 0; index < count; index += 1) {
    const raw = texts[index];
    if (typeof raw !== 'string') {
      safeTexts.push('');
      trimmedTexts.push('');
      reads.push('');
      alone.push(true);
      continue;
    }
    safeTexts.push(raw);
    const trimmed = trimFactEdges(raw);
    if (trimmed !== raw) anyTrimmed = true;
    trimmedTexts.push(trimmed);
    const rawShown = shown(raw, index);
    const read = typeof rawShown === 'string' ? rawShown.normalize('NFKC') : '';
    reads.push(read);
    alone.push(
      extra?.[index] === true || !factEligible(raw, (value) => shown(value, index)) || (link !== undefined && link(read)),
    );
  }
  // Whether each fact opens like a sentence (same for stored and trimmed forms, since wholeOf strips edges), computed lazily on first use.
  let opensCache: boolean[] | undefined;
  const opensAt = (index: number): boolean => {
    if (opensCache === undefined) opensCache = safeTexts.map((text) => opensSentence(wholeOf(text)));
    return opensCache[index] === true;
  };
  // The facts written, blank ones skipped, in order: the neighbours of the "@" and digit rules are the next fact written, held back or not.
  const order = reads.flatMap((read, index) => (read === '' ? [] : [index]));

  const runVariant = (variant: ReadVariant, initialHeld: readonly boolean[], keepSentenceSpace = separateSentences): boolean[] => {
    const edges = variant === 'trimmed' ? trimmedTexts : safeTexts;
    const held = initialHeld.slice();
    // One pass of the neighbour rules. A fact a pair, a triple, an "@" or a digit boundary holds back takes itself out of the facts the model could be given, so the facts on either side of it become neighbours: the rules
    // are run again until a pass holds nothing new. The loop stops after MAX_PASSES passes and not at a fixed point, on purpose: the first pass is what the features did before this module existed and later passes only
    // add, so the result is never weaker than before, and a fixed point could cost O(n^2) on a long summary (each pass is linear) ("Gọi 0901", "lan@", "example.com", "234 567" holds the two halves of the address first and the number second).
    const pass = (): boolean => {
      const heldBefore = held.reduce((sum, value) => sum + (value ? 1 : 0), 0);
      // The facts the model could be given, in order: a fact held back, or blank, is not one of them.
      const live: number[] = [];
      reads.forEach((read, index) => {
        if (!held[index] && read !== '') live.push(index);
      });
      const together = (from: number, to: number): boolean => {
        // What the rules say of a run of facts depends only on which facts they are, the variant, and sentence-boundary spacing: cached per variant (`jr`, `jR`, `jt`, `js`) while `contact` (`c`) and `linkOf` (`l`) share results across all variants.
        const members = live.slice(from, to + 1);
        const variantKey = variant === 'spaced' ? 's' : variant === 'trimmed' ? 't' : keepSentenceSpace ? 'R' : 'r';
        const key = `j${variantKey}${members.join(',')}`;
        const known = cache.get(key);
        if (known !== undefined) return known;
        const parts = members.map((index) => safeTexts[index] as string);
        const spaced = parts.join(' ');
        let result: boolean;
        if (variant === 'spaced') {
          result = contact(spaced) || (link !== undefined && linkOf(spaced));
        } else if (variant === 'trimmed') {
          // The facts are sent on separate lines, so a space, control character or invisible character at the end of one does not stop glued joins (#9138); keep sentence-starting facts separated by a space so
          // ordinary sentence boundaries ("Đã chốt xong." + " Ai phụ trách?") do not glue into false domains ("xong.Ai").
          const trimmedGlued = members.reduce((joined, index, at) => {
            const part = edges[index] as string;
            return at === 0 ? part : opensAt(index) ? `${joined} ${part}` : `${joined}${part}`;
          }, '');
          result = contact(spaced) || contact(trimmedGlued) || (link !== undefined && (linkOf(spaced) || linkOf(trimmedGlued)));
        } else {
          // Exact pre-#9138 floor (`raw`): read glued from stored parts so no fact `dev` held is ever released.
          // When callers opt into `separateSentences` or in post-union survivor passes (`keepSentenceSpace`), keep real sentence boundaries ("Đã chốt xong." + "Ai phụ trách?") spaced.
          const glued = keepSentenceSpace
            ? members.reduce((joined, index, at) => {
                const part = parts[at] as string;
                if (at === 0) return part;
                const prevPart = parts[at - 1] as string;
                return keepsSentenceSpace(joined, prevPart, opensAt(index)) ? `${joined} ${part}` : `${joined}${part}`;
              }, '')
            : parts.join('');
          // A join is read whole: each part is sent whole, so the cut of the shown form does not apply to it.
          result = contact(spaced) || contact(glued);
          if (!result && link !== undefined) {
            // For the link check a fact that opens like a sentence is not glued onto the one before it ("cao." and "Khách" are not "cao.Khách"); a tail such as "vn/gia" or "Vn/gia" is.
            const linkGlued = members.reduce((joined, index, at) => {
              const part = parts[at] as string;
              return at === 0 || opensAt(index) ? `${joined} ${part}` : `${joined}${part}`;
            }, '');
            result = linkOf(spaced) || linkOf(linkGlued);
          }
        }
        cache.set(key, result);
        return result;
      };
      const pairs: number[] = [];
      for (let i = 0; i + 1 < live.length; i += 1) if (together(i, i + 1)) pairs.push(i);
      const heldPairs = new Set(pairs.flatMap((i) => [i, i + 1]));
      const triples: number[] = [];
      for (let i = 0; i + 2 < live.length; i += 1) {
        // A triple counts only when no pair inside it does.
        if (heldPairs.has(i) || heldPairs.has(i + 1) || heldPairs.has(i + 2)) continue;
        if (together(i, i + 2)) triples.push(i);
      }
      const holdLive = (i: number): void => {
        held[live[i] as number] = true;
      };
      for (const i of pairs) {
        holdLive(i);
        holdLive(i + 1);
      }
      for (const i of triples) {
        holdLive(i);
        holdLive(i + 1);
        holdLive(i + 2);
      }
      // A fact that ends with an "@" (an email address cut after it) or begins with one is the half of an address whatever its neighbour holds: both halves go.
      for (let k = 0; k < order.length; k += 1) {
        const read = reads[order[k] as number] as string;
        if (read.endsWith('@') && k + 1 < order.length) {
          held[order[k] as number] = true;
          held[order[k + 1] as number] = true;
        }
        if (read.startsWith('@') && k > 0) {
          held[order[k] as number] = true;
          held[order[k - 1] as number] = true;
        }
      }
      // A fact held back alone whose digits run up to the boundary with a neighbour's digits ("Lan 0901 234" then "567, email lan@example.com") is a number cut in the middle: the neighbour goes too.
      for (let k = 0; k + 1 < order.length; k += 1) {
        const left = order[k] as number;
        const right = order[k + 1] as number;
        if (held[left] === held[right]) continue;
        if (/\d$/u.test(reads[left] as string) && /^\d/u.test(reads[right] as string)) {
          held[left] = true;
          held[right] = true;
        }
      }
      return held.reduce((sum, value) => sum + (value ? 1 : 0), 0) !== heldBefore;
    };
    for (let round = 0; round < MAX_PASSES; round += 1) if (!pass()) break;
    return held;
  };

  const floor = runVariant('raw', alone);
  const trimmed = anyTrimmed ? runVariant('trimmed', alone) : floor;
  const spaced = runVariant('spaced', alone);
  const unionHeld = floor.map((value, index) => value || (trimmed[index] as boolean) || (spaced[index] as boolean));
  let held = unionHeld;
  const addsBeyond = (base: readonly boolean[]): boolean => held.some((value, index) => value && !base[index]);
  // If the union (or a post-union round) holds facts that a variant did not, surviving facts on either side become newly adjacent: re-check them under `raw` (with sentence-boundary spacing so unpadded Vietnamese sentences stay unheld), `trimmed`, and `spaced` in a loop bounded by MAX_PASSES (#13349).
  for (let round = 0; round < MAX_PASSES; round += 1) {
    const needRaw = addsBeyond(floor);
    const needTrimmed = addsBeyond(trimmed);
    const needSpaced = addsBeyond(spaced);
    if (!needRaw && !needTrimmed && !needSpaced) break;
    const nextRaw = needRaw ? runVariant('raw', held, true) : held;
    const nextTrimmed = needTrimmed ? runVariant('trimmed', held) : held;
    const nextSpaced = needSpaced ? runVariant('spaced', held) : held;
    let changed = false;
    const nextHeld = held.map((value, index) => {
      const merged = value || (nextRaw[index] as boolean) || (nextTrimmed[index] as boolean) || (nextSpaced[index] as boolean);
      if (merged !== value) changed = true;
      return merged;
    });
    held = nextHeld;
    if (!changed) break;
  }

  // The fail-closed option: a marked fact next to a marked fact that holds a contact detail alone.
  const marked = Array.isArray(safeOptions.failClosedNeighbours) ? safeOptions.failClosedNeighbours : undefined;
  if (marked !== undefined) {
    for (let k = 0; k < order.length; k += 1) {
      const here = order[k] as number;
      if (marked[here] !== true || alone[here] !== true) continue;
      for (const near of [order[k - 1], order[k + 1]]) if (near !== undefined && marked[near] === true) held[near] = true;
    }
  }
  // A paragraph that holds a contact detail as a whole holds back all its facts.
  const paragraphs = Array.isArray(safeOptions.paragraphs) ? safeOptions.paragraphs : undefined;
  if (paragraphs !== undefined) {
    const members = new Map<number, number[]>();
    const limit = Math.min(paragraphs.length, count);
    for (let index = 0; index < limit; index += 1) {
      const paragraph = paragraphs[index];
      if (typeof paragraph !== 'number' || !Number.isFinite(paragraph) || paragraph < 0) continue;
      const list = members.get(paragraph);
      if (list) list.push(index);
      else members.set(paragraph, [index]);
    }
    for (const list of members.values()) {
      if (list.length < 2) continue;
      const parts = list.map((index) => safeTexts[index] as string);
      if (contact(parts.join('')) || contact(parts.join(' ')) || (link !== undefined && linkOf(parts.join(' ')))) {
        for (const index of list) held[index] = true;
      }
    }
  }
  holdSentSequence(reads, held, link);
  return held;
}

// The facts that are left are what the model is sent, one after the other in their sent form. The rules above read pairs and triples of neighbours, in rounds that stop (MAX_PASSES): a number or an address cut over four
// facts or more, and an outer pair that only becomes neighbours once an inner pair is taken out for the fifth time, are not read. This last phase reads the whole sequence: it holds back every fact that is part of a
// shortest run of facts that makes a contact detail (a run of any width), takes them out, and reads what is left again, until what is left holds none. It only adds to `held`: the earlier phases are its floor.
// The work is bounded: the reads of the runs may add up to SEQUENCE_WORK_FACTOR times the text of the facts, and the rounds are at most SEQUENCE_ROUNDS_MAX; past either, every fact that is left is held back (a list
// that nests contact details that deep, or that holds that many, is not one a person wrote).
const SEQUENCE_ROUNDS_MAX = 6;
const SEQUENCE_WORK_FACTOR = 40;
const SEQUENCE_WORK_FLOOR = 20_000;

class SequenceWorkExhausted extends Error {}

// Which of `count` facts, in order, belong to a shortest run that `holds`: the runs are found from the left, each by two binary searches (the smallest end for a start, then the largest start for that end), and the next
// search starts after the start of the run found. `holds(first, last)` reads the facts first..last joined; a run that holds still holds when it is made wider.
function factsOfHoldingRuns(count: number, holds: (first: number, last: number) => boolean): boolean[] {
  const flags = Array.from({ length: count }, () => false);
  let from = 0;
  while (from < count && holds(from, count - 1)) {
    let low = from;
    let high = count - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (holds(from, mid)) high = mid;
      else low = mid + 1;
    }
    // The ends were found by halving: a read that does not agree (a rule that is not monotone) widens the run to what is left rather than looping or leaving it.
    const last = holds(from, low) ? low : count - 1;
    let start = from;
    let top = last;
    while (start < top) {
      const mid = (start + top + 1) >> 1;
      if (holds(mid, last)) start = mid;
      else top = mid - 1;
    }
    const first = holds(start, last) ? start : from;
    for (let k = first; k <= last; k += 1) flags[k] = true;
    from = first + 1;
  }
  return flags;
}

// Two facts that sit side by side in what is sent can be two halves of one contact detail only when what is at the edge between them can be: a token (the last of the first fact, the first of the second) with a digit, an
// at sign, a dot, a slash, a colon, a dash, a bracket, an equals sign or a plus in it, a non-ASCII/CJK/symbol numeral, a trailing scheme prefix or phone-context word, or two short tokens (a word cut in the middle: "cong" and "ty").
// A run of facts that makes a contact detail therefore has such an edge at every junction inside it, so the sequence is read in the stretches of facts that are joined by such edges, and a list of ordinary sentences
// (which end and start in long words) is not read at all.
// Hermes-safe classifiers (no Unicode property escapes or lookbehinds).
const FRAGMENT_EDGE = /[0-9@./:_=\\|()+[\]\u2010-\u2015\u2212\u3002-]/u;
const SHORT_EDGE_TOKEN = 6;
const NON_MONOTONE_WINDOW_MAX = 8;
const DOT_LIKE = /[.\u3002\uff0e\uff61\u2024\ufe52]/u;
const SCHEME_TAIL_PREFIXES = ['https', 'http', 'htt', 'ht', 'ftp', 'ft', 'www', 'ww', 'mailto', 'mailt'] as const;
const PHONE_CONTEXT_EDGE_WORDS: ReadonlySet<string> = new Set([
  'whatsapp',
  'telegram',
  'hotline',
  'messenger',
  'facebook',
  'dienthoai',
  'telephone',
  'telefon',
  'lienhe',
  'contact',
  'mobile',
  'didong',
  'viber',
  'wechat',
  'kakao',
  'skype',
  'phone',
  'zalo',
]);

function isNonAsciiNumeral(code: number): boolean {
  return (
    (code >= 0x0660 && code <= 0x0669) ||
    (code >= 0x06f0 && code <= 0x06f9) ||
    (code >= 0x07c0 && code <= 0x07c9) ||
    (code >= 0x0966 && code <= 0x096f) ||
    (code >= 0x09e6 && code <= 0x09ef) ||
    (code >= 0x0a66 && code <= 0x0a6f) ||
    (code >= 0x0ae6 && code <= 0x0aef) ||
    (code >= 0x0b66 && code <= 0x0b6f) ||
    (code >= 0x0be6 && code <= 0x0bef) ||
    (code >= 0x0c66 && code <= 0x0c6f) ||
    (code >= 0x0ce6 && code <= 0x0cef) ||
    (code >= 0x0d66 && code <= 0x0d6f) ||
    (code >= 0x0de6 && code <= 0x0def) ||
    (code >= 0x0e50 && code <= 0x0e59) ||
    (code >= 0x0ed0 && code <= 0x0ed9) ||
    (code >= 0x0f20 && code <= 0x0f29) ||
    (code >= 0x1040 && code <= 0x1049) ||
    (code >= 0x1090 && code <= 0x1099) ||
    (code >= 0x17e0 && code <= 0x17e9) ||
    (code >= 0x1810 && code <= 0x1819) ||
    (code >= 0x2460 && code <= 0x24ff) ||
    (code >= 0x2776 && code <= 0x2793) ||
    code === 0x3007 ||
    (code >= 0x3280 && code <= 0x3289) ||
    code === 0x4e00 ||
    code === 0x4e03 ||
    code === 0x4e09 ||
    code === 0x4e5d ||
    code === 0x4e8c ||
    code === 0x4e94 ||
    code === 0x516b ||
    code === 0x516d ||
    code === 0x56db ||
    code === 0x96f6 ||
    (code >= 0xff10 && code <= 0xff19) ||
    (code >= 0x1d7ce && code <= 0x1d7ff) ||
    code === 0x1f10b ||
    code === 0x1f10c
  );
}

function hasNonAsciiNumeral(token: string): boolean {
  for (let i = 0; i < token.length; ) {
    const code = token.codePointAt(i) as number;
    if (isNonAsciiNumeral(code)) return true;
    i += code > 0xffff ? 2 : 1;
  }
  return false;
}

function hasSevenNumerals(text: string): boolean {
  let count = 0;
  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i) as number;
    if ((code >= 0x30 && code <= 0x39) || isNonAsciiNumeral(code)) {
      count += 1;
      if (count >= 7) return true;
    }
    i += code > 0xffff ? 2 : 1;
  }
  return false;
}

function lastTokenOf(text: string): string {
  const space = text.lastIndexOf(' ');
  return space < 0 ? text : text.slice(space + 1);
}

function firstTokenOf(text: string): string {
  const space = text.indexOf(' ');
  return space < 0 ? text : text.slice(0, space);
}

function endsWithCutEdgeChar(flatNfkc: string): boolean {
  if (flatNfkc.length === 0) return false;
  const last = flatNfkc.charCodeAt(flatNfkc.length - 1);
  if ((last >= 0x30 && last <= 0x39) || last === 0x40) return true;
  let code = last;
  if (last >= 0xdc00 && last <= 0xdfff && flatNfkc.length >= 2) {
    const prev = flatNfkc.charCodeAt(flatNfkc.length - 2);
    if (prev >= 0xd800 && prev <= 0xdbff) code = ((prev - 0xd800) << 10) + (last - 0xdc00) + 0x10000;
  }
  return isNonAsciiNumeral(code);
}

function hasSchemeOrPhoneEdge(token: string): boolean {
  const lower = token.toLowerCase();
  if (PHONE_CONTEXT_EDGE_WORDS.has(lower)) return true;
  for (const prefix of SCHEME_TAIL_PREFIXES) {
    if (lower.endsWith(prefix)) return true;
  }
  return false;
}

function hasSchemeContinuation(tail: string, head: string): boolean {
  const tailLower = tail.toLowerCase();
  const headLower = head.toLowerCase();
  if (tailLower.endsWith('h') && (headLower === 't' || headLower.startsWith('tt'))) return true;
  if (tailLower.endsWith('w') && (headLower === 'w' || headLower.startsWith('ww'))) return true;
  return false;
}

function mayJoin(left: string, right: string): boolean {
  const tail = left.slice(left.lastIndexOf(' ') + 1);
  const space = right.indexOf(' ');
  const head = space < 0 ? right : right.slice(0, space);
  return (
    FRAGMENT_EDGE.test(tail) ||
    FRAGMENT_EDGE.test(head) ||
    hasNonAsciiNumeral(tail) ||
    hasNonAsciiNumeral(head) ||
    hasSchemeOrPhoneEdge(tail) ||
    hasSchemeContinuation(tail, head) ||
    (tail.length <= SHORT_EDGE_TOKEN && head.length <= SHORT_EDGE_TOKEN)
  );
}

function holdSentSequence(reads: readonly string[], held: boolean[], holdsLink: ((text: string) => boolean) | undefined): void {
  const total = reads.reduce((sum, read) => sum + read.length + 1, 0);
  let work = SEQUENCE_WORK_FACTOR * (total + SEQUENCE_WORK_FLOOR);
  for (let round = 0; round <= SEQUENCE_ROUNDS_MAX; round += 1) {
    const sent = reads.flatMap((read, index) => (read === '' || held[index] === true ? [] : [index]));
    if (sent.length < 2) return;
    const trimmed = sent.map((index) => trimFactEdges(reads[index] as string));
    // The stretches of facts that are joined by edges that may join them, two facts or more.
    // Also continue an unspaced `@`-token across any spaceless fragment (`!right.includes(' ')`, since `trimmed` is already space-flattened) so split email domains with long, accented, or underscored segments stay in one stretch.
    const stretches: Array<[number, number]> = [];
    for (let at = 0; at + 1 < sent.length; ) {
      let end = at;
      let inAtToken = lastTokenOf(trimmed[at] as string).includes('@');
      while (end + 1 < sent.length) {
        const left = trimmed[end] as string;
        const right = trimmed[end + 1] as string;
        const spacelessRight = right !== '' && !right.includes(' ');
        if (!mayJoin(left, right) && !(inAtToken && spacelessRight)) break;
        end += 1;
        const rightTail = lastTokenOf(right);
        if (rightTail.includes('@')) inAtToken = true;
        else if (!spacelessRight) inAtToken = false;
      }
      if (end > at) stretches.push([at, end]);
      at = end + 1;
    }
    if (stretches.length === 0) return;
    const opens = trimmed.map((part) => opensSentence(part));
    const holds = (first: number, last: number): boolean => {
      let runLen = 0;
      for (let i = first; i <= last; i += 1) runLen += (reads[sent[i] as number] as string).length + 1;
      work -= 3 * runLen;
      if (work < 0) throw new SequenceWorkExhausted();
      const spaced = sent
        .slice(first, last + 1)
        .map((index) => reads[index] as string)
        .join(' ');
      // Keep sentence-starting facts separated by a space only at genuine sentence boundaries ("Đã chốt xong." + "Ai phụ trách?"), matching `trimmed`.
      const glued = trimmed.slice(first, last + 1).reduce((joined, part, at) => {
        if (at === 0) return part;
        const prevPart = trimmed[first + at - 1] as string;
        return keepsSentenceSpace(joined, prevPart, opens[first + at] === true) ? `${joined} ${part}` : `${joined}${part}`;
      }, '');
      if (holdsContactDetail(spaced)) return true;
      let gluedNfkc = glued;
      if (glued !== spaced) {
        if (holdsContactDetail(glued)) return true;
        // The reads are flat and in NFKC already; the glued join is read again in NFKC only when joining changed it (a mark at the start of a fact joins the letter before it).
        gluedNfkc = glued.normalize('NFKC');
        if (gluedNfkc !== glued && holdsContactDetail(gluedNfkc)) return true;
      }
      if (holdsLink !== undefined) {
        if (holdsLink(spaced)) return true;
        if (glued !== spaced && (holdsLink(glued) || (gluedNfkc !== glued && holdsLink(gluedNfkc)))) return true;
      }
      return false;
    };
    let any = false;
    try {
      for (const [from, to] of stretches) {
        const found = factsOfHoldingRuns(to - from + 1, (first, last) => holds(from + first, from + last));
        // `factsOfHoldingRuns` assumes `holds` is monotone as a run widens, which fails only when a glued fragment mutates an adjacent token (e.g. ["Xem 360", ".", "v", "n", "2 đơn hàng"] -> "360.vn2").
        // That mutation can only happen across a spaceless interior fact (`!part.includes(' ')`); ordinary multi-word items with spaces ("Việc số 0", "Action item 1", or 100x280-char clean items) have zero spaceless
        // interior facts and incur zero extra work. Scan bounded token sub-windows (width 2..NON_MONOTONE_WINDOW_MAX) only inside maximal spaceless-interior glued spans of length >= 3, charging work on the token text alone.
        for (let cursor = from; cursor <= to; ) {
          if ((trimmed[cursor] as string).includes(' ')) {
            cursor += 1;
            continue;
          }
          const midStart = cursor;
          let spanStart = midStart;
          const parts: string[] = [];
          let accJoined = '';
          if (midStart > from) {
            const leftFull = trimmed[midStart - 1] as string;
            if (!keepsSentenceSpace(leftFull, leftFull, opens[midStart] === true)) {
              spanStart = midStart - 1;
              const leftTok = lastTokenOf(leftFull);
              parts.push(leftTok);
              accJoined = leftTok;
            }
          }
          let midEnd = midStart;
          parts.push(trimmed[midStart] as string);
          accJoined = `${accJoined}${trimmed[midStart] as string}`;
          while (midEnd + 1 <= to) {
            const nextPart = trimmed[midEnd + 1] as string;
            if (nextPart.includes(' ') || keepsSentenceSpace(accJoined, trimmed[midEnd] as string, opens[midEnd + 1] === true)) break;
            midEnd += 1;
            parts.push(nextPart);
            accJoined = `${accJoined}${nextPart}`;
          }
          let spanEnd = midEnd;
          if (midEnd + 1 <= to) {
            const rightFull = trimmed[midEnd + 1] as string;
            if (!keepsSentenceSpace(accJoined, trimmed[midEnd] as string, opens[midEnd + 1] === true)) {
              spanEnd = midEnd + 1;
              const rightTok = firstTokenOf(rightFull);
              parts.push(rightTok);
              accJoined = `${accJoined}${rightTok}`;
            }
          }
          const spanLen = spanEnd - spanStart + 1;
          if (spanLen >= 3 && (DOT_LIKE.test(accJoined) || /[0-9]/.test(accJoined) || hasNonAsciiNumeral(accJoined))) {
            const maxWidth = Math.min(NON_MONOTONE_WINDOW_MAX, spanLen);
            for (let width = 2; width <= maxWidth; width += 1) {
              for (let offset = 0; offset + width <= spanLen; offset += 1) {
                const start = spanStart + offset;
                let anyFlagged = false;
                for (let k = start; k < start + width; k += 1) {
                  if (found[k - from] === true) {
                    anyFlagged = true;
                    break;
                  }
                }
                if (anyFlagged) continue;
                const tok = parts.slice(offset, offset + width).join('');
                if (!DOT_LIKE.test(tok) && !hasSevenNumerals(tok)) continue;
                work -= tok.length;
                if (work < 0) throw new SequenceWorkExhausted();
                let hit = holdsContactDetail(tok);
                if (!hit) {
                  const tokNfkc = tok.normalize('NFKC');
                  if (tokNfkc !== tok) {
                    work -= tokNfkc.length;
                    if (work < 0) throw new SequenceWorkExhausted();
                    hit = holdsContactDetail(tokNfkc);
                  }
                  if (!hit && holdsLink !== undefined) {
                    work -= tok.length;
                    if (work < 0) throw new SequenceWorkExhausted();
                    hit = holdsLink(tok) || (tokNfkc !== tok && holdsLink(tokNfkc));
                  }
                }
                if (hit) {
                  for (let k = start; k < start + width; k += 1) found[k - from] = true;
                }
              }
            }
          }
          cursor = midEnd + 1;
        }
        // Still holding after the last round: hold what is left of the stretch.
        if (found.includes(true) && round === SEQUENCE_ROUNDS_MAX) {
          for (let at = from; at <= to; at += 1) held[sent[at] as number] = true;
          any = true;
          continue;
        }
        found.forEach((flag, offset) => {
          if (flag) held[sent[from + offset] as number] = true;
        });
        if (found.includes(true)) any = true;
      }
    } catch (error) {
      if (!(error instanceof SequenceWorkExhausted)) throw error;
      for (const index of sent) held[index] = true;
      return;
    }
    if (!any) return;
  }
}

/**
 * The facts of a list that a cap cut, without the end that may be the first pieces of a contact detail whose other pieces were cut off (#9150): the last two facts, and then the facts at the end that end in a digit or an
 * at sign. They are taken out AFTER the guard has read all the facts that were kept, so that what is held for what stands next to it is held first. `textOf` gives the text of an item.
 */
export function leaveOutCutEdge<T>(items: readonly T[], textOf: (item: T) => string): T[] {
  if (!Array.isArray(items) || items.length <= 2) return [];
  if (typeof textOf !== 'function') return [];
  const kept = items.slice(0, items.length - 2);
  while (kept.length > 0) {
    const raw = textOf(kept[kept.length - 1] as T);
    if (typeof raw === 'string' && !endsWithCutEdgeChar(factFlat(raw).normalize('NFKC'))) break;
    kept.pop();
  }
  return kept;
}

/**
 * The facts of several lists (the meetings of one feature, each already read on its own by `factsHeldBack`), taken in rounds (the first fact of each list, then the second of each, and so on) up to `max`, as the
 * model is sent them one after the other, and read again as ONE sequence in that order: the last fact of one meeting sits beside the first of the next, so a number or an address cut across two meetings is only seen
 * here (#9150). A fact the sequence holds back is taken out of its list (and that list is re-checked on its own in case two remaining facts of the same meeting became newly adjacent) and the rounds are taken again,
 * since the facts after it move up (and new ones may now fit under `max`); this goes on until the sequence holds nothing, in at most SENT_ROUNDS_MAX turns, and past that no fact is given. `text` is the fact in the
 * form that is sent. It only takes facts out: what each list's own read held back is not here to begin with.
 */
const SENT_ROUNDS_MAX = 6;
export function sentInRounds<T extends { text: string }>(
  lists: ReadonlyArray<readonly T[]>,
  max: number,
  perListMax: number,
  hold: FactHold = {},
): Array<{ list: number; entry: T }> {
  if (!Array.isArray(lists) || typeof max !== 'number' || !Number.isFinite(max) || typeof perListMax !== 'number' || !Number.isFinite(perListMax)) return [];
  const maxCount = Math.floor(max);
  const perList = Math.floor(perListMax);
  if (maxCount <= 0 || perList <= 0) return [];
  const safeLists = lists.map((list) => (Array.isArray(list) ? list : []));
  const gone = safeLists.map(() => new Set<number>());
  // Prefix flattened line entries with a leading space when re-running `factsHeldBack` so the pre-#9138 `raw` floor does not glue two separate meetings' sentence boundaries ("Đã chốt xong." + "Ai phụ trách?" -> "xong.Ai"),
  // while `trimmed`, `spaced`, and `holdSentSequence` still catch every real split contact detail or bare link.
  const asSeparatedText = (entry: T): string =>
    entry !== null && typeof entry === 'object' && typeof entry.text === 'string' ? ` ${entry.text}` : (null as unknown as string);
  const take = (): Array<{ list: number; at: number; entry: T }> => {
    const left = safeLists.map((list, index) =>
      list.flatMap((entry, at) => (gone[index]?.has(at) === true ? [] : [{ at, entry }])),
    );
    const maxListLen = left.reduce((best, list) => (list.length > best ? list.length : best), 0);
    const roundLimit = Math.min(perList, maxListLen);
    const out: Array<{ list: number; at: number; entry: T }> = [];
    for (let round = 0; out.length < maxCount && round < roundLimit; round += 1) {
      for (let index = 0; index < left.length; index += 1) {
        const next = left[index]?.[round];
        if (next !== undefined && out.length < maxCount) out.push({ list: index, at: next.at, entry: next.entry });
      }
    }
    return out;
  };
  for (let round = 0; round <= SENT_ROUNDS_MAX; round += 1) {
    const sent = take();
    if (sent.length === 0) return [];
    const held = factsHeldBack(
      sent.map(({ entry }) => asSeparatedText(entry)),
      hold,
    );
    if (!held.includes(true)) return sent.map(({ list, entry }) => ({ list, entry }));
    // Still holding after the last round: give nothing.
    if (round === SENT_ROUNDS_MAX) return [];
    const changed = new Set<number>();
    sent.forEach(({ list, at }, index) => {
      if (held[index] === true) {
        gone[list]?.add(at);
        changed.add(list);
      }
    });
    // Removing a fact from a meeting can make two remaining facts of that same meeting newly adjacent even when interleaved rounds place other meetings between them.
    for (const listIndex of changed) {
      const remaining = (safeLists[listIndex] ?? []).flatMap((entry, at) =>
        gone[listIndex]?.has(at) === true ? [] : [{ at, entry }],
      );
      if (remaining.length < 2) continue;
      const listHeld = factsHeldBack(
        remaining.map(({ entry }) => asSeparatedText(entry)),
        hold,
      );
      remaining.forEach(({ at }, idx) => {
        if (listHeld[idx] === true) gone[listIndex]?.add(at);
      });
    }
  }
  return [];
}
