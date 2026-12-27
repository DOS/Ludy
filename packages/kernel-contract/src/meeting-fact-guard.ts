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
   * The exact form of a fact that is sent to the model or shown (default: `factFlat`, 300 UTF-16 units with no ellipsis). The guard reads this form of each fact, as well as the whole text, so a cut that makes a
   * contact detail is found; the share check passes the form it sends (299 units and an ellipsis).
   */
  shown?: (text: string) => string;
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
  // Three runs of the same neighbour rules, plus a bounded post-union survivor pass when the union adds holds beyond `trimmed`. The floor (`raw`) is the guard as it was before #9138, so that a fact it held is never
  // released. The glued joins of the floor are read from the facts as stored, so a space or control/invisible character at the end of a fact can change what it holds: `trimmed` reads glued joins from the facts without
  // their edge characters (keeping sentence-starting facts separated so Vietnamese sentence boundaries like "Đã chốt xong." + " Ai phụ trách?" do not glue into false domains), and `spaced` reads only the join with a
  // space (never glued). A fact held by a join is taken out of the neighbours in every run, as in the floor, so a fact is never held for a join with a fact that is held; if the union drops facts across different runs
  // and makes two surviving facts newly adjacent, a bounded post-union `trimmed` pass checks those new neighbours too.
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
    const rawShown = shown(raw);
    const read = typeof rawShown === 'string' ? rawShown.normalize('NFKC') : '';
    reads.push(read);
    alone.push(!factEligible(raw, shown) || (link !== undefined && link(read)));
  }
  // Whether each fact opens like a sentence (same for stored and trimmed forms, since wholeOf strips edges), computed lazily on first use.
  let opensCache: boolean[] | undefined;
  const opensAt = (index: number): boolean => {
    if (opensCache === undefined) opensCache = safeTexts.map((text) => opensSentence(wholeOf(text)));
    return opensCache[index] === true;
  };
  // The facts written, blank ones skipped, in order: the neighbours of the "@" and digit rules are the next fact written, held back or not.
  const order = reads.flatMap((read, index) => (read === '' ? [] : [index]));

  const runVariant = (variant: ReadVariant, initialHeld: readonly boolean[]): boolean[] => {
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
        // What the rules say of a run of facts depends only on which facts they are and the variant: cached per variant (`jr`, `jt`, `js`) while `contact` (`c`) and `linkOf` (`l`) share results across all variants.
        const members = live.slice(from, to + 1);
        const key = `j${variant === 'spaced' ? 's' : variant === 'trimmed' ? 't' : 'r'}${members.join(',')}`;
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
          const glued = parts.join('');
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
  // If the union holds facts that `trimmed` did not (dropped by `raw` or `spaced`), surviving facts on either side become newly adjacent: re-check those survivors with a bounded `trimmed` pass.
  const held = unionHeld.some((value, index) => value && !trimmed[index]) ? runVariant('trimmed', unionHeld) : unionHeld;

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
  return held;
}
