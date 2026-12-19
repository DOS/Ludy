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

/** A text cut to at most `max` UTF-16 units, never leaving half of a surrogate pair at the end. */
export function cutUtf16(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = max;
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
  const flat = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  if (flat.length <= max) return flat;
  if (!ellipsis) return cutUtf16(flat, max);
  return `${cutUtf16(flat, max - 1).trimEnd()}…`;
}

// A fact flattened without any cut, and in NFKC: what a join of facts reads as. Each fact is sent whole in a join, so the 300-unit cut of the shown form does not apply to it.
const wholeOf = (text: string): string => factFlat(text, Number.MAX_SAFE_INTEGER).normalize('NFKC');

// Whether any of the forms of a text holds a contact detail. The forms are usually one string (plain text that is already flat and in NFKC), so the same string is never judged twice: the rule is the cost of a read.
const anyHolds = (forms: readonly string[]): boolean => {
  const seen = new Set<string>();
  for (const form of forms) {
    if (seen.has(form)) continue;
    seen.add(form);
    if (holdsContactDetail(form)) return true;
  }
  return false;
};

// A contact detail that only shows once the text is flattened ("0901", a no-break space, "234 567") must be found before it is sent or shown: the text as stored, flattened, and in NFKC (a full-width digit, "…" as
// "...") are all read, whole and uncut.
const holdsContact = (value: string): boolean => anyHolds([value, value.normalize('NFKC'), wholeOf(value)]);

/**
 * Whether a text may be given to the model or shown: not blank, and no link, email address or phone number in it, read as stored, as flattened and as it would be sent. `shown` is the exact form that is sent or shown
 * (the default is `factFlat`, 300 units with no ellipsis; the share check sends 299 units and an ellipsis): a cut can end right after a domain and make one ("acme.com1" cut after "acme.com", then "…" read as "..."), so
 * the cut form is read as well as the whole one.
 */
export function factEligible(text: string, shown: (text: string) => string = (value) => factFlat(value)): boolean {
  if (text.trim() === '') return false;
  const sent = shown(text);
  return !anyHolds([text, text.normalize('NFKC'), wholeOf(text), sent, sent.normalize('NFKC')]);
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
   * Facts (same length as the facts; true to mark) that the caller keeps out for a reason outside their own text (a flag, an owner that holds a contact detail): they are treated as held back alone, so the facts on
   * either side of one meet as neighbours and an "@" or a digit run at its edge is read against the next fact written, as it would be if the fact were still there.
   */
  alsoHeld?: readonly boolean[];
  /**
   * The exact form of a fact that is sent to the model or shown (default: `factFlat`, 300 UTF-16 units with no ellipsis). The guard reads this form of each fact, as well as the whole text, so a cut that makes a
   * contact detail is found; the share check passes the form it sends (299 units and an ellipsis).
   */
  shown?: (text: string) => string;
}

// A fact that opens like a sentence (a capital letter then lower-case ones, as a plain word: "Khách chê giá") is not the tail of an address; "Vn/gia" and a lone "Vn" or "Com" are. The text is read flat.
function opensSentence(read: string): boolean {
  const tokens = read.split(' ');
  const first = tokens[0] ?? '';
  return /^\p{Lu}\p{Ll}+[,;:!?]*$/u.test(first) && (tokens.length > 1 || first.length >= 4);
}

/**
 * Which of a list of facts (one meeting's facts, in the order read) must not be given because of a contact detail, read fact by fact AND across neighbours. A fact is held back when it holds one alone (or a bare
 * link, by `hold.holdsLink`); when two neighbours hold one read together (joined by a space, and joined with nothing, as a number broken in the middle of its digits), and when three do and no pair inside them
 * already does. The neighbours are those of the facts left after taking out the facts held back alone and the blank ones (a line with only invisible characters), so the two sides of a dropped fact are neighbours.
 * An address cut at its "@" holds back both halves, and a fact held back alone whose digits run right up to a neighbour's digits holds that neighbour back (a number cut in the middle). Only the facts that make the
 * contact detail are held back, never their other neighbours. Pure, linear.
 */
export function factsHeldBack(texts: readonly string[], hold: FactHold = {}, options: FactHoldOptions = {}): boolean[] {
  const link = hold.holdsLink;
  const shown = options.shown ?? ((value: string): string => factFlat(value));
  // The form of each fact that is sent, flat and in NFKC.
  const reads = texts.map((text) => shown(text).normalize('NFKC'));
  const extra = options.alsoHeld;
  const held = texts.map((text, index) => extra?.[index] === true || !factEligible(text, shown) || (link !== undefined && link(reads[index] as string)));
  // Which facts hold something alone (or are blank), before any neighbour is looked at: the facts the fail-closed option spreads from.
  const alone = held.slice();
  // The facts written, blank ones skipped, in order: the neighbours of the "@" and digit rules are the next fact written, held back or not.
  const order = reads.flatMap((read, index) => (read === '' ? [] : [index]));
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
      const parts = live.slice(from, to + 1).map((index) => texts[index] as string);
      const spaced = parts.join(' ');
      const glued = parts.join('');
      // For the link check a fact that opens like a sentence is not glued onto the one before it ("cao." and "Khách" are not "cao.Khách"); a tail such as "vn/gia" or "Vn/gia" is.
      const linkGlued = parts.reduce((joined, part, at) => (at === 0 || opensSentence(wholeOf(part)) ? `${joined} ${part}` : `${joined}${part}`), '');
      // A join is read whole: each part is sent whole, so the cut of the shown form does not apply to it.
      return holdsContact(spaced) || holdsContact(glued) || (link !== undefined && (link(wholeOf(spaced)) || link(wholeOf(linkGlued))));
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
  // The fail-closed option: a marked fact next to a marked fact that holds a contact detail alone.
  const marked = options.failClosedNeighbours;
  if (marked !== undefined) {
    for (let k = 0; k < order.length; k += 1) {
      const here = order[k] as number;
      if (marked[here] !== true || alone[here] !== true) continue;
      for (const near of [order[k - 1], order[k + 1]]) if (near !== undefined && marked[near] === true) held[near] = true;
    }
  }
  // A paragraph that holds a contact detail as a whole holds back all its facts.
  const paragraphs = options.paragraphs;
  if (paragraphs !== undefined) {
    const members = new Map<number, number[]>();
    paragraphs.forEach((paragraph, index) => {
      if (paragraph < 0 || index >= texts.length) return;
      const list = members.get(paragraph);
      if (list) list.push(index);
      else members.set(paragraph, [index]);
    });
    for (const list of members.values()) {
      if (list.length < 2) continue;
      const parts = list.map((index) => texts[index] as string);
      if (holdsContact(parts.join('')) || holdsContact(parts.join(' ')) || (link !== undefined && link(wholeOf(parts.join(' '))))) for (const index of list) held[index] = true;
    }
  }
  return held;
}
