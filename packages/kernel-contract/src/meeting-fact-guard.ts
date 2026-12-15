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

// A character that prints as nothing or as a space at the edge of a fact: a space, a control character, a format character or a line separator.
const EDGE_CHAR = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]/u;

/**
 * A text without the characters that print as nothing or as a space at either end (trailing whitespace, a control character, a format character). Two facts are sent on separate lines whatever their ends are, so the
 * join of two facts that is read as one text ("congty." and "vn/gia", glued) must not depend on them: `["Xem congty. ", "vn/gia"]` reads as `["Xem congty.", "vn/gia"]` (#9138). Scans by code point from each end
 * (a format character may be an astral one: a tag character), no pattern with a repeated class at its end, so linear.
 */
export function trimFactEdges(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end) {
    const code = text.codePointAt(start) as number;
    const width = code > 0xffff ? 2 : 1;
    if (!EDGE_CHAR.test(String.fromCodePoint(code))) break;
    start += width;
  }
  while (end > start) {
    const last = text.charCodeAt(end - 1);
    const width = last >= 0xdc00 && last <= 0xdfff && end - 2 >= start && text.charCodeAt(end - 2) >= 0xd800 && text.charCodeAt(end - 2) <= 0xdbff ? 2 : 1;
    if (!EDGE_CHAR.test(text.slice(end - width, end))) break;
    end -= width;
  }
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
  if (text.trim() === '' || holdsContact(text)) return false;
  const sent = shown(text);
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
  // Three runs of the same rules, and the result holds what any of them holds. The floor is the guard as it was before #9138, so that a fact it held is never released. The glued joins of the floor are read from the facts as
  // stored, so a space or a control character at the end of a fact changes what it holds: a run reads them from the facts without the characters at their ends (the trimmed run, which is what the model is sent: the
  // facts go on separate lines), and a run reads no glued join at all (the spaced run, which is how the floor reads a list whose facts all end in a space: a space between two facts, so only the join with a space is read). A list thus holds the same facts
  // whether or not its facts end in a space, and a fact the floor held is held. A fact held by a join is taken out of the neighbours in every run, as in the floor, so a fact is never held for a join with a fact that is held.
  const cache = new Map<string, boolean>();
  const shown = options.shown ?? ((value: string): string => factFlat(value));
  const link = hold.holdsLink;
  // What is read of each fact alone does not depend on the run: the form that is sent (flat, in NFKC) and whether the fact holds something alone (or is blank) are worked out once for the runs.
  const reads = texts.map((text) => shown(text).normalize('NFKC'));
  const alone = texts.map((text, index) => !factEligible(text, shown) || (link !== undefined && link(reads[index] as string)));
  const floor = heldBackWith(texts, hold, options, 'raw', cache, reads, alone);
  const trimmed = heldBackWith(texts, hold, options, 'trimmed', cache, reads, alone);
  const spaced = heldBackWith(texts, hold, options, 'spaced', cache, reads, alone);
  const result = floor.map((value, index) => value || (trimmed[index] as boolean) || (spaced[index] as boolean));
  holdSentSequence(reads, result, hold.holdsLink);
  return result;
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
// at sign, a dot, a slash, a colon, a dash, a bracket or a plus in it, or two short tokens (a word cut in the middle: "cong" and "ty"). A run of facts that makes a contact detail therefore has such an edge at every
// junction inside it, so the sequence is read in the stretches of facts that are joined by such edges, and a list of ordinary sentences (which end and start in long words) is not read at all.
const FRAGMENT_EDGE = /[0-9@./:\-_\\|()+[\]]/u;
const SHORT_EDGE_TOKEN = 6;
function mayJoin(left: string, right: string): boolean {
  const tail = left.slice(left.lastIndexOf(' ') + 1);
  const space = right.indexOf(' ');
  const head = space < 0 ? right : right.slice(0, space);
  return FRAGMENT_EDGE.test(tail) || FRAGMENT_EDGE.test(head) || (tail.length <= SHORT_EDGE_TOKEN && head.length <= SHORT_EDGE_TOKEN);
}

function holdSentSequence(reads: readonly string[], held: boolean[], holdsLink: ((text: string) => boolean) | undefined): void {
  const total = reads.reduce((sum, read) => sum + read.length + 1, 0);
  let work = SEQUENCE_WORK_FACTOR * (total + SEQUENCE_WORK_FLOOR);
  for (let round = 0; round <= SEQUENCE_ROUNDS_MAX; round += 1) {
    const sent = reads.flatMap((read, index) => (read === '' || held[index] === true ? [] : [index]));
    if (sent.length < 2) return;
    const trimmed = sent.map((index) => trimFactEdges(reads[index] as string));
    // The stretches of facts that are joined by edges that may join them, two facts or more.
    const stretches: Array<[number, number]> = [];
    for (let at = 0; at + 1 < sent.length; ) {
      let end = at;
      while (end + 1 < sent.length && mayJoin(reads[sent[end] as number] as string, reads[sent[end + 1] as number] as string)) end += 1;
      if (end > at) stretches.push([at, end]);
      at = end + 1;
    }
    if (stretches.length === 0) return;
    const holds = (first: number, last: number): boolean => {
      const runReads = sent.slice(first, last + 1).map((index) => reads[index] as string);
      work -= 3 * runReads.reduce((sum, read) => sum + read.length + 1, 0);
      if (work < 0) throw new SequenceWorkExhausted();
      const spaced = runReads.join(' ');
      const glued = trimmed.slice(first, last + 1).join('');
      // For the link check a fact that opens like a sentence is not glued onto the one before it (as in the pairs and the triples).
      const linkGlued = holdsLink === undefined ? '' : trimmed.slice(first, last + 1).reduce((joined, part, at) => (at === 0 || opensSentence(part) ? `${joined} ${part}` : `${joined}${part}`), '');
      // The reads are flat and in NFKC already, so the spaced join is read once; the glued join is read again in NFKC only when joining changed it (a mark at the start of a fact joins the letter before it).
      const gluedNfkc = glued.normalize('NFKC');
      return (
        holdsContactDetail(spaced) ||
        holdsContactDetail(glued) ||
        (gluedNfkc !== glued && holdsContactDetail(gluedNfkc)) ||
        (holdsLink !== undefined && (holdsLink(spaced) || holdsLink(linkGlued)))
      );
    };
    let any = false;
    try {
      for (const [from, to] of stretches) {
        const found = factsOfHoldingRuns(to - from + 1, (first, last) => holds(from + first, from + last));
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
  const kept = items.slice(0, Math.max(0, items.length - 2));
  while (kept.length > 0 && /[\d@]$/u.test(factFlat(textOf(kept[kept.length - 1] as T)).normalize('NFKC'))) kept.pop();
  return kept;
}

/**
 * The facts of several lists (the meetings of one feature, each already read on its own by `factsHeldBack`), taken in rounds (the first fact of each list, then the second of each, and so on) up to `max`, as the
 * model is sent them one after the other, and read again as ONE sequence in that order: the last fact of one meeting sits beside the first of the next, so a number or an address cut across two meetings is only seen
 * here (#9150). A fact the sequence holds back is taken out of its list and the rounds are taken again, since the facts after it move up (and new ones may now fit under `max`); this goes on until the sequence holds
 * nothing, in at most SENT_ROUNDS_MAX turns, and past that no fact is given. `text` is the fact in the form that is sent. It only takes facts out: what each list's own read held back is not here to begin with.
 */
const SENT_ROUNDS_MAX = 6;
export function sentInRounds<T extends { text: string }>(lists: ReadonlyArray<readonly T[]>, max: number, perListMax: number, hold: FactHold = {}): Array<{ list: number; entry: T }> {
  const gone = lists.map(() => new Set<number>());
  const take = (): Array<{ list: number; at: number; entry: T }> => {
    const left = lists.map((list, index) => list.flatMap((entry, at) => (gone[index]?.has(at) === true ? [] : [{ at, entry }])));
    const out: Array<{ list: number; at: number; entry: T }> = [];
    for (let round = 0; out.length < max && round < perListMax; round += 1) {
      for (let index = 0; index < left.length; index += 1) {
        const next = left[index]?.[round];
        if (next !== undefined && out.length < max) out.push({ list: index, at: next.at, entry: next.entry });
      }
    }
    return out;
  };
  for (let round = 0; round <= SENT_ROUNDS_MAX; round += 1) {
    const sent = take();
    if (sent.length < 2) return sent.map(({ list, entry }) => ({ list, entry }));
    const held = factsHeldBack(sent.map(({ entry }) => entry.text), hold);
    if (!held.includes(true)) return sent.map(({ list, entry }) => ({ list, entry }));
    // Still holding after the last round: give nothing.
    if (round === SENT_ROUNDS_MAX) return [];
    sent.forEach(({ list, at }, index) => {
      if (held[index] === true) gone[list]?.add(at);
    });
  }
  return [];
}

// One run of the rules. `trimmed`: the glued joins are read from the facts without their edges. `spaced`: only the join with a space is read, never the glued join (the floor of a list whose facts all end in a space).
type ReadVariant = 'raw' | 'trimmed' | 'spaced';
function heldBackWith(texts: readonly string[], hold: FactHold, options: FactHoldOptions, variant: ReadVariant, cache: Map<string, boolean>, reads: readonly string[], aloneHeld: readonly boolean[]): boolean[] {
  const link = hold.holdsLink;
  // A join is read in every pass and in both runs: what the rule says of a text is worked out once (the cache is the caller's, shared by the two runs).
  const contact = (value: string): boolean => {
    let found = cache.get(`c${value}`);
    if (found === undefined) {
      found = holdsContact(value);
      cache.set(`c${value}`, found);
    }
    return found;
  };
  // The caller's bare-link check, on the whole flat text of a join (read once for each distinct join).
  const linkOf = (value: string): boolean => {
    if (link === undefined) return false;
    let found = cache.get(`l${value}`);
    if (found === undefined) {
      found = link(wholeOf(value));
      cache.set(`l${value}`, found);
    }
    return found;
  };
  // Each fact without the characters that print as nothing or as a space at its ends, once, for the glued joins.
  const edges = variant === 'trimmed' ? texts.map(trimFactEdges) : texts;
  const held = aloneHeld.slice();
  // Which facts hold something alone (or are blank), before any neighbour is looked at: the facts the fail-closed option spreads from.
  const alone = held.slice();
  // Which facts are out of the list of neighbours: a fact held back alone, by an "@" or by a digit boundary, or by a join.
  const dropped = held.slice();
  // The facts written, blank ones skipped, in order: the neighbours of the "@" and digit rules are the next fact written, held back or not.
  const order = reads.flatMap((read, index) => (read === '' ? [] : [index]));
  // One pass of the neighbour rules. A fact a pair, a triple, an "@" or a digit boundary holds back takes itself out of the facts the model could be given, so the facts on either side of it become neighbours: the rules
  // are run again until a pass holds nothing new. The loop stops after MAX_PASSES passes and not at a fixed point, on purpose: the first pass is what the features did before this module existed and later passes only
  // add, so the result is never weaker than before, and a fixed point could cost O(n^2) on a long summary (each pass is linear) ("Gọi 0901", "lan@", "example.com", "234 567" holds the two halves of the address first and the number second).
  const pass = (): boolean => {
    const count = (): number => held.reduce((sum, value, index) => sum + (value ? 1 : 0) + (dropped[index] ? 1 : 0), 0);
    const heldBefore = count();
    // The facts the model could be given, in order: a fact held back, or blank, is not one of them .
    const live: number[] = [];
    reads.forEach((read, index) => {
      if (!dropped[index] && read !== '') live.push(index);
    });
    const together = (from: number, to: number): boolean => {
      // What the rules say of a run of facts depends only on which facts they are, not on the pass or the run: it is worked out once for each run of facts (the cache is the caller's, shared by the passes and by both
      // runs; when no part of the run has anything to trim, the floor and the trimmed run read exactly the same forms, so they share the entry; the spaced run has its own).
      const members = live.slice(from, to + 1);
      const plain = members.every((index) => edges[index] === texts[index]);
      const key = `j${variant === 'spaced' ? 's' : plain ? 'p' : 'w'}${members.join(',')}`;
      const known = cache.get(key);
      if (known !== undefined) return known;
      const parts = members.map((index) => texts[index] as string);
      // The facts are sent on separate lines, so a space, a control character or a format character at the end of one does not keep it from reading as joined to the next (#9138): the glued forms are read from the
      // facts without their edges, in the form as stored, in NFKC and flat (`holdsContact` reads all three).
      const edged = members.map((index) => edges[index] as string);
      const spaced = parts.join(' ');
      const glued = edged.join('');
      // For the link check a fact that opens like a sentence is not glued onto the one before it ("cao." and "Khách" are not "cao.Khách"); a tail such as "vn/gia" or "Vn/gia" is.
      const linkGlued = edged.reduce((joined, part, at) => (at === 0 || opensSentence(wholeOf(part)) ? `${joined} ${part}` : `${joined}${part}`), '');
      // A join is read whole: each part is sent whole, so the cut of the shown form does not apply to it.
      const result = variant === 'spaced' ? contact(spaced) || (link !== undefined && linkOf(spaced)) : contact(spaced) || contact(glued) || (link !== undefined && (linkOf(spaced) || linkOf(linkGlued)));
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
      dropped[live[i] as number] = true;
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
        for (const index of [order[k] as number, order[k + 1] as number]) {
          held[index] = true;
          dropped[index] = true;
        }
      }
      if (read.startsWith('@') && k > 0) {
        for (const index of [order[k] as number, order[k - 1] as number]) {
          held[index] = true;
          dropped[index] = true;
        }
      }
    }
    // A fact held back alone whose digits run up to the boundary with a neighbour's digits ("Lan 0901 234" then "567, email lan@example.com") is a number cut in the middle: the neighbour goes too.
    for (let k = 0; k + 1 < order.length; k += 1) {
      const left = order[k] as number;
      const right = order[k + 1] as number;
      if (held[left] === held[right]) continue;
      if (/\d$/u.test(reads[left] as string) && /^\d/u.test(reads[right] as string)) {
        for (const index of [left, right]) {
          held[index] = true;
          dropped[index] = true;
        }
      }
    }
    return count() !== heldBefore;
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
      if (contact(parts.join('')) || contact(parts.join(' ')) || (link !== undefined && linkOf(parts.join(' ')))) for (const index of list) held[index] = true;
    }
  }
  return held;
}
