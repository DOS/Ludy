// SPDX-License-Identifier: AGPL-3.0-only
// FROZEN COPY of `brief-count-labels.ts` as it is on dev before #11388 (the count-label reader of #9403/#11333 without the later domain, subject and fail-closed readings). Never edited: `briefFiguresPaired` asks that a sentence is
// also kept by THIS reader unless it has one of the exact shapes of `honestShape`, so the readings of #11388 can only keep, beyond dev, what that allow-list names. Delete it together with `countLabelsAgreeBase` when the
// readings of #11388 have been reviewed shape by shape (#11555).
// Pairs the counts of a brief sentence with the label that the cited fact gives them (#9403, the real fix for #9392). `briefFiguresPaired` asks that every figure of a clause is written in a cited fact; it never read
// what a figure counts, so "2 hóa đơn quá hạn" passed for "2 open invoices; 1 overdue" (the 2 counts the open invoices), and "cả 2 người đã ký" for "signed: 1 of 2".
// The facts of a brief are written by code (`briefLines`), so their counts have a fixed grammar: "signed: A of B", "N unpaid bills", "N open invoices", "N overdue", "N pending obligations (M overdue)" and "+N other
// currencies". A fact that writes one of them is a LABELLED fact (an allow-list of fact labels: any other fact is not looked at here). A count of a sentence that rests on labelled facts only is held to this rule, which fails
// closed: it must carry a label from the allow-list of wordings below, and the label must be the one the fact gives to a count of that value. A wording that is not on the list carries no count of a labelled fact (a
// count that the free text of the same fact holds, a title that says "2 bên", is left to the other rules). The rule only ever DROPS more, after the other rules of `briefFiguresPaired`. Every scan here is linear.
import { safeNormalize } from '../mark-run-cap.ts';

/** What a count of a labelled fact counts. */
export type FactClass = 'signed' | 'signers' | 'open_invoices' | 'unpaid_bills' | 'overdue_invoices' | 'overdue_obligations' | 'pending_obligations' | 'other_currencies';
/** What a sentence says a count counts: one of the wordings of the allow-list, or nothing the list knows ('unknown'). */
export type SentenceClass = 'signed' | 'all_signed' | 'signers' | 'signing' | 'open_docs' | 'overdue' | 'pending' | 'other_currencies' | 'unknown';

export interface LabelledFact {
  /** The counts the fact labels, by value (digits, no leading zero): the classes it gives to a count of that value. */
  readonly byValue: ReadonlyMap<string, ReadonlySet<FactClass>>;
  /** The values of the counts that the fact writes without one of its labels (a title that says "2 bên"). */
  readonly free: ReadonlySet<string>;
  /** The fact read as a whole, the pieces a person typed included (see `labelledFactOfTyped`): a count must agree with this reading too, so reading the labels from the words code wrote only ever drops more. */
  readonly whole?: LabelledFact | undefined;
}

const noZeros = (digits: string): string => digits.replace(/^0+(?=\d)/u, '');

// The fixed grammar of the facts, one pattern for each label. Every pattern is anchored by the words around the figure, which a title could imitate: a count that a title spells like a label is a label of the fact as
// far as this module goes, and it can only make the fact hold what it already writes (the other rules read the same text).
const FACT_PATTERNS: ReadonlyArray<readonly [RegExp, ReadonlyArray<FactClass>]> = [
  [/(?<![\p{L}\p{N}.,/-])signed: (\d{1,4}) of (\d{1,4})(?![\p{L}\p{N}.,/-])/giu, ['signed', 'signers']],
  [/(?<![\p{L}\p{N}.,/-])(\d{1,4}) unpaid bills?(?![\p{L}\p{N}])/giu, ['unpaid_bills']],
  [/(?<![\p{L}\p{N}.,/-])(\d{1,4}) open invoices?(?![\p{L}\p{N}])/giu, ['open_invoices']],
  [/(?<![\p{L}\p{N}.,/-])(\d{1,4}) overdue(?![\p{L}\p{N}])(?!\))/giu, ['overdue_invoices']],
  [/\((\d{1,4}) overdue\)/giu, ['overdue_obligations']],
  [/(?<![\p{L}\p{N}.,/-])(\d{1,4}) pending obligations?(?![\p{L}\p{N}])/giu, ['pending_obligations']],
  [/\+(\d{1,4}) other currenc(?:y|ies)(?![\p{L}\p{N}])/giu, ['other_currencies']],
];

// A count: a whole number of up to four digits, as the grounding check reads a figure (`numbersIn`: a run of digits, whatever letter stands next to it: "2người" is a 2), that no digit, dot, comma or slash touches, and
// no money, scale or percent word follows (an amount is the business of `amountPairingGuard`).
const COUNT_FIGURE =
  /(?<![\p{N}.,/])(\d{1,4})(?![\p{N}]|[.,]\d|\/|-\d)(?!\s*(?:%|(?:triệu|trieu|tr|nghìn|nghin|ngàn|ngan|k|tỷ|tỉ|ty|ti|đồng|dong|đ|vnd|vnđ|usd|eur|phần trăm|phan tram|million|billion|thousand)(?![\p{L}\p{N}])))/giu;

// The kinds of facts that write these labels, by the words that open the line (`briefLines`): the receivable and payable of the linked customer or supplier, the eSign contracts and the confirmed obligations. A line of
// any other kind (a decision, an open item, a deal, a bill, an invoice, the facts of the other features that use `briefFiguresPaired`) is never labelled, whatever its text says.
const LABELLED_KINDS = /^(?:Customer receivable|Supplier payable|eSign contract|Confirmed obligation)(?![\p{L}\p{N}])/u;

// The most pieces a line has (a name, a title, the titles of its pending items) and the longest one: the caps of the lines of `briefLines`, with room.
const MAX_TYPED_PIECES = 16;
const MAX_TYPED_CHARS = 300;

/**
 * The text of a fact with every piece a person typed taken out, and the counts those pieces write. `typed` is the pieces in the order they sit in the text (`BriefLine.typed`): each is looked for after the one before, and
 * taken out once. A piece that cannot be found in order (a caller whose pieces do not match its line) gives null, and the fact is then read as having no label of its own. Linear: one scan of the text.
 */
export function withoutTypedPieces(factText: string, typed: readonly string[]): { text: string; free: string[] } | null {
  // More pieces than a line has, or a piece longer than any the code writes, is a caller that does not match its line: not found (fail closed).
  if (typed.length > MAX_TYPED_PIECES || typed.some((piece) => piece.length > MAX_TYPED_CHARS)) return null;
  let text = '';
  let at = 0;
  const free: string[] = [];
  for (const piece of typed) {
    if (piece === '') continue;
    const found = factText.indexOf(piece, at);
    if (found < 0) return null;
    text += `${factText.slice(at, found)} `;
    at = found + piece.length;
    for (const match of safeNormalize(piece, 'NFKC').matchAll(COUNT_FIGURE)) free.push(noZeros(match[1] as string));
  }
  return { text: text + factText.slice(at), free };
}

/** The labelled counts of a fact (text without its dates), or null when the fact writes none of the labels: such a fact is left to the other rules. Linear. */
export function labelledFactOf(factText: string): LabelledFact | null {
  const text = safeNormalize(factText, 'NFKC').trimStart();
  if (!LABELLED_KINDS.test(text)) return null;
  const byValue = new Map<string, Set<FactClass>>();
  const spans = new Set<number>();
  for (const [pattern, classes] of FACT_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      let cursor = match.index;
      classes.forEach((cls, group) => {
        const digits = match[group + 1] as string;
        // The figure sits after the words that open the match: find its start from the end of the match for the last group, otherwise from the start.
        const at = text.indexOf(digits, cursor);
        spans.add(at);
        cursor = at + digits.length;
        const value = noZeros(digits);
        const set = byValue.get(value) ?? new Set<FactClass>();
        set.add(cls);
        byValue.set(value, set);
      });
    }
  }
  if (byValue.size === 0) return null;
  const free = new Set<string>();
  for (const match of text.matchAll(COUNT_FIGURE)) if (!spans.has(match.index)) free.add(noZeros(match[1] as string));
  return { byValue, free };
}

/**
 * The labelled counts of a fact whose line carries the pieces a person typed (`BriefLine.typed`, #11333): the pieces are taken out of the raw text first (`withoutTypedPieces`), then `strip` takes the dates out of what is left
 * and the labels are read from the words code wrote; the counts the pieces write are free counts. The fact read as a whole, as `labelledFactOf` reads it, goes along as `whole`, and a count must agree with both readings, so
 * this only ever drops more than the whole reading does. A fact whose pieces cannot be found in its text has no label of its own: it is labelled with no count, so every count of it with a wording of the allow-list is
 * dropped (fail closed). The same as `labelledFactOf` of the stripped text when there are no pieces.
 */
export function labelledFactOfTyped(rawText: string, typed: readonly string[] | undefined, strip: (text: string) => string): LabelledFact | null {
  const whole = labelledFactOf(strip(rawText));
  if (typed === undefined || typed.length === 0 || whole === null) return whole;
  const taken = withoutTypedPieces(rawText, typed);
  if (taken === null) return { byValue: new Map(), free: new Set<string>(), whole };
  const inner = labelledFactOf(strip(taken.text));
  return { byValue: inner?.byValue ?? new Map(), free: new Set([...(inner?.free ?? []), ...taken.free]), whole };
}

// ---- the sentence side: the allow-list of wordings. Matched on tokens without marks (hóa/hoá, ký/ky), lower case.
const fold = (text: string): string => safeNormalize(text.toLowerCase(), 'NFKD').replace(/\p{M}+/gu, '').replace(/đ/gu, 'd');

// A class that is listed first wins when a window holds wordings of two classes ("hóa đơn quá hạn" holds "hóa đơn" and "quá hạn": it is overdue; "tổng 3 hóa đơn" is a count of invoices, not of signers). "người ký" and "bên ký"
// ("2 người ký") are said of the people who sign and of the people who have signed alike, so they carry either; "đã ký", "ký rồi" and "ký xong" say signed, "tổng" and "trên tổng" say the total.
const WORDINGS: ReadonlyArray<readonly [SentenceClass, ReadonlyArray<string>]> = [
  ['overdue', ['qua han', 'tre han', 'cham thanh toan', 'cham tra', 'tre', 'cham', 'past due', 'overdue']],
  ['all_signed', ['deu ky', 'deu da ky', 'ky het', 'da ky het', 'all signed']],
  ['signed', ['da ky', 'ky roi', 'ky xong', 'ky duoc', 'signed']],
  ['pending', ['viec cho', 'viec dang cho', 'viec can lam', 'viec con lai', 'viec chua xong', 'nghia vu', 'pending', 'obligations', 'obligation']],
  ['open_docs', ['hoa don', 'mo', 'chua tra', 'chua thanh toan', 'invoices', 'invoice', 'bills', 'bill', 'unpaid']],
  ['other_currencies', ['loai tien khac', 'tien te khac', 'other currencies', 'other currency']],
  ['signers', ['tong', 'signers', 'signer']],
  ['signing', ['nguoi ky', 'ben ky']],
];
const PHRASES: ReadonlyArray<readonly [SentenceClass, readonly string[]]> = WORDINGS.flatMap(([cls, list]) => list.map((phrase) => [cls, phrase.split(' ')] as const));

// How far from a figure its wording may stand: up to twelve words after it, up to six before it, never across another figure or the end of the clause ("," ";" "và"; "trong đó", "nhưng", "còn", which open another count; the purpose words "để", "tránh", "nhằm", "nếu", which end what the wording says of the count). A negation ("không", "chưa", "chứ không") does NOT end it: a negated qualifier stays a candidate.
const AFTER = 12;
const BEFORE = 6;
// A digit word is an ordinary word unless its wording is close: up to four words after it, up to three before it.
const AFTER_WORD = 4;
const BEFORE_WORD = 3;
// Said in front of the count of "signed": all of them signed ("cả 2 người đã ký", "đủ 2 người ký", "tất cả 2 bên ký").
const ALL_BEFORE: ReadonlyArray<readonly string[]> = [['ca'], ['du'], ['tat', 'ca'], ['toan', 'bo']];
const FRACTION_CONNECTORS: ReadonlyArray<readonly string[]> = [['tren'], ['tren', 'tong'], ['tren', 'tong', 'so'], ['trong'], ['cua'], ['of'], ['out', 'of']];

interface Token {
  readonly text: string;
  /** The word as written (lower case): "mười" and "mươi" are one word once the marks are gone. */
  readonly raw: string;
  readonly figure: boolean;
  /** A count (see COUNT_FIGURE) rather than a number that is part of something else. */
  readonly count: boolean;
  /** A mark or a word that ends a clause ("," ";" "." "và"): no wording and no connector is read across it. */
  readonly barrier: boolean;
  readonly start: number;
  readonly end: number;
}

const TOKEN = /\p{L}+|\p{N}+(?:[.,]\p{N}+)*|[,;.!?]/gu;

function tokensOf(clause: string): Token[] {
  const text = safeNormalize(clause, 'NFKC');
  const counts = new Set<number>();
  for (const match of text.matchAll(COUNT_FIGURE)) counts.add(match.index);
  const tokens: Token[] = [];
  for (const match of text.matchAll(TOKEN)) {
    const figure = /^\p{N}/u.test(match[0]);
    const word = figure ? match[0] : fold(match[0]);
    const barrier = /^[,;.!?]$/u.test(match[0]) || word === 'va' || word === 'and' || word === 'nhung' || word === 'con' || word === 'but' || word === 'de' || word === 'tranh' || word === 'nham' || word === 'neu';
    tokens.push({ text: word, raw: match[0].toLowerCase(), figure, count: figure && counts.has(match.index), barrier, start: match.index, end: match.index + match[0].length });
  }
  // "trong đó" ("of which") opens another count: it ends the window of the count before it.
  tokens.forEach((token, i) => {
    if (token.text === 'trong' && tokens[i + 1]?.text === 'do' && !token.figure) tokens[i] = { ...token, barrier: true };
  });
  return tokens;
}

function phraseAt(tokens: readonly Token[], at: number): { cls: SentenceClass; length: number } | null {
  for (const [cls, phrase] of PHRASES) {
    if (phrase.every((word, k) => tokens[at + k] !== undefined && !tokens[at + k]!.figure && !tokens[at + k]!.barrier && tokens[at + k]!.text === word)) return { cls, length: phrase.length };
  }
  return null;
}

// A head noun of the documents ("hóa đơn", "invoice", "bill"): the words around it say which ones ("hóa đơn quá hạn", "hóa đơn mở"), so any other wording of the clause wins over it, and among those the nearest.
const NOUNS = new Set(['hoa don', 'invoices', 'invoice', 'bills', 'bill']);

interface Found {
  readonly cls: SentenceClass;
  /** Words from the figure: 1 is the word next to it. */
  readonly distance: number;
  readonly noun: boolean;
}

// The wordings in a window, which ends at a figure or at the end of the clause.
function foundIn(tokens: readonly Token[], from: number, to: number, figureAt: number, out: Found[]): void {
  for (let at = from; at <= to; at += 1) {
    if (tokens[at] === undefined || tokens[at]!.figure || tokens[at]!.barrier) break;
    const hit = phraseAt(tokens, at);
    if (hit === null) continue;
    const noun = NOUNS.has(tokens.slice(at, at + hit.length).map((t) => t.text).join(' '));
    out.push({ cls: hit.cls, distance: at > figureAt ? at - figureAt : figureAt - (at + hit.length - 1), noun });
  }
}

// The wordings of the figure at `i`: EVERY class that the qualifiers in reach, after the figure and before it, give the count (a qualifier may come first: "quá hạn 2 hóa đơn"); the count has to agree with each of them, so a
// window that holds two ("2 hóa đơn mở quá hạn", "2 hóa đơn chưa trả đã quá hạn") is dropped unless both are true of the count. A negated qualifier ("không quá hạn", "chưa quá hạn", "chứ không quá hạn") is still a
// candidate: a negation does not end the window. The head noun alone gives a class only when no qualifier is in reach. A window ends at another figure or at the end of the clause, and the stop words "để", "tránh", "nhằm",
// "nếu", "nhưng", "còn", "và" and "trong đó" put a qualifier of another phrase out of reach. "cả", "đủ", "tất cả" in front of a count of "signed" make it all of them; "cần" in front of a count next to a signing wording
// is a total ("hợp đồng cần 2 người ký").
// An orphan qualifier inside the clause: after the count, a "nhưng", "còn", "but" or "trong đó" opens a stretch with no figure of its own up to the end of the clause ("2 hóa đơn mở nhưng quá hạn"); its qualifiers are
// candidates for the count too (the same rule as the clause of its own, `orphanClassesOf`). A stretch that holds a figure belongs to that figure.
function orphanAfter(tokens: readonly Token[], from: number, out: Found[]): void {
  const hard = (token: Token): boolean => /^[,;.!?]$/u.test(token.raw) || token.text === 'va' || token.text === 'and' || token.text === 'de' || token.text === 'tranh' || token.text === 'nham' || token.text === 'neu';
  let at = from;
  const limit = Math.min(tokens.length, from + 3 * AFTER);
  while (at < limit && tokens[at]!.figure === false && !hard(tokens[at]!) && !(tokens[at]!.text === 'nhung' || tokens[at]!.text === 'con' || tokens[at]!.text === 'but' || (tokens[at]!.text === 'trong' && tokens[at + 1]?.text === 'do'))) at += 1;
  if (at >= limit || tokens[at]!.figure || hard(tokens[at]!)) return;
  const found: Found[] = [];
  for (let k = at + 1; k < limit; k += 1) {
    const token = tokens[k]!;
    if (token.figure) return;
    if (hard(token)) break;
    const hit = token.barrier ? null : phraseAt(tokens, k);
    if (hit !== null && !NOUNS.has(tokens.slice(k, k + hit.length).map((t) => t.text).join(' '))) found.push({ cls: hit.cls, distance: k - from + 1, noun: false });
  }
  out.push(...found);
}

function classAround(tokens: readonly Token[], i: number, afterFrom: number, quantifier = true, near = false): SentenceClass[] {
  const found: Found[] = [];
  foundIn(tokens, afterFrom, afterFrom + (near ? AFTER_WORD : AFTER) - 1, i, found);
  let from = Math.max(0, i - (near ? BEFORE_WORD : BEFORE));
  let cutByFigure = false;
  for (let k = from; k < i; k += 1) {
    if (tokens[k]!.figure || tokens[k]!.barrier) from = k + 1;
    cutByFigure = tokens[k]!.figure ? tokens[k]!.count : tokens[k]!.barrier ? false : cutByFigure;
  }
  // The words between the figure before and this one belong to the COUNT before when this count has a qualifier of its own after it (an amount, a date or a code never claims them) ("2 hóa đơn mở (1 quá hạn)": "mở" is the 2's, "quá hạn" the 1's).
  if (!near) orphanAfter(tokens, afterFrom, found);
  const ownAfter = found.some((hit) => !hit.noun);
  if (from < i && !(cutByFigure && ownAfter)) foundIn(tokens, from, i - 1, i, found);
  const qualifiers = found.filter((hit) => !hit.noun);
  const classes = new Set<SentenceClass>((qualifiers.length > 0 ? qualifiers : found).map((hit) => hit.cls));
  if (classes.size === 0) return [];
  const signing = (cls: SentenceClass): boolean => cls === 'signed' || cls === 'signing' || cls === 'all_signed';
  if (quantifier && [...classes].some(signing) && ALL_BEFORE.some((words) => words.every((word, k) => tokens[i - words.length + k]?.text === word && !tokens[i - words.length + k]!.figure))) {
    classes.delete('signed');
    classes.delete('signing');
    classes.add('all_signed');
  }
  if (quantifier && [...classes].some(signing) && tokens[i - 1]?.text === 'can' && !tokens[i - 1]!.figure) classes.add('signers');
  return [...classes];
}

/**
 * The classes that the qualifiers of a clause with NO figure give to the count before it ("2 hóa đơn mở, quá hạn", "..., đều quá hạn", "nhưng quá hạn", "còn quá hạn"). Fail closed: such an orphan qualifier is a candidate for
 * the nearest preceding count of the sentence, which must agree with it. Read from the start of the clause (a leading "nhưng", "còn" does not end it) to a purpose word. A head noun alone gives nothing. Linear.
 */
export function orphanClassesOf(clause: string): SentenceClass[] {
  const tokens = tokensOf(clause);
  let start = 0;
  while (tokens[start] !== undefined && !tokens[start]!.figure && (tokens[start]!.text === 'nhung' || tokens[start]!.text === 'con' || tokens[start]!.text === 'but')) start += 1;
  const classes = new Set<SentenceClass>();
  for (let at = start; at < tokens.length; at += 1) {
    const token = tokens[at]!;
    if (token.figure || token.text === 'de' || token.text === 'tranh' || token.text === 'nham' || token.text === 'neu') break;
    if (token.barrier) continue;
    const hit = phraseAt(tokens, at);
    if (hit !== null && !NOUNS.has(tokens.slice(at, at + hit.length).map((t) => t.text).join(' '))) classes.add(hit.cls);
  }
  return [...classes];
}

export interface SentenceCount {
  readonly value: string;
  /** Every class the wordings in reach give the count; ['unknown'] when none is on the list. */
  readonly classes: readonly SentenceClass[];
}

/** The counts of one clause of a sentence (dates already taken out), each with every class its wordings give it, ['unknown'] when no wording is on the list. Linear in the clause. */
export function sentenceCountsOf(clause: string): SentenceCount[] {
  const tokens = tokensOf(clause);
  const out: SentenceCount[] = [];
  const taken = new Set<number>();
  tokens.forEach((token, i) => {
    if (!token.count || taken.has(i)) return;
    // "A trên B", "A of B", "A out of B", "A trên tổng B": the first is read against the label, the second is the total.
    for (const connector of FRACTION_CONNECTORS) {
      const next = i + 1 + connector.length;
      if (connector.every((word, k) => tokens[i + 1 + k] !== undefined && !tokens[i + 1 + k]!.figure && !tokens[i + 1 + k]!.barrier && tokens[i + 1 + k]!.text === word) && tokens[next]?.count === true) {
        const classes = classAround(tokens, i, next + 1, false);
        const family = (cls: SentenceClass): boolean => cls === 'signed' || cls === 'all_signed' || cls === 'signers' || cls === 'signing';
        const pair = classes.some(family);
        const others = classes.filter((cls) => !family(cls));
        out.push({ value: noZeros(token.text), classes: pair ? ['signed', ...others] : ['unknown'] });
        out.push({ value: noZeros(tokens[next]!.text), classes: pair ? ['signers', ...others] : ['unknown'] });
        taken.add(next);
        return;
      }
    }
    const classes = classAround(tokens, i, i + 1);
    out.push({ value: noZeros(token.text), classes: classes.length > 0 ? classes : ['unknown'] });
  });
  return out;
}

// ---- counts written in words ("hai hóa đơn quá hạn", "cả hai người đã ký"): the grounding check reads digits, so a count in words was never looked at. A digit word that stands next to a wording of the allow-list is a count and is
// read as the digit for the rules of `briefFiguresPaired`; any other digit word is an ordinary word ("hai bên", "ba mẹ", "năm nay") and stays. "một" is left out: it is also the article ("một hóa đơn mới", as for
// the number check of #9390), a known limit. The words are the ones of the number reader of the guards (`numberWordsIn`: một hai ba bốn tư năm sáu bảy tám chín mười), with "tư" for 4; "mười" is left out, it folds to the same letters as "mươi" of "hai mươi".
const DIGIT_WORDS: Readonly<Record<string, string>> = { hai: '2', ba: '3', bon: '4', tu: '4', nam: '5', sau: '6', bay: '7', tam: '8', chin: '9' };
// A word in front of a digit word that makes it a day, a month, a quarter or an order ("thứ hai", "tháng năm", "quý ba", "lần hai"), and a word after it that makes it part of a bigger number ("hai mươi", "hai trăm", "ba rưỡi").
const NOT_A_COUNT_AFTER = new Set(['thu', 'ngay', 'thang', 'quy', 'lan', 'nam', 'tuan', 'muoi', 'chuc', 'tram', 'nghin', 'ngan', 'trieu', 'linh', 'le']);
const NOT_A_COUNT_BEFORE = new Set(['muoi', 'chuc', 'tram', 'nghin', 'ngan', 'trieu', 'ty', 'ti', 'ruoi', 'lam', 'linh', 'le']);

// The word must be spelled as the digit word, or without any mark: "từ" (from), "nằm", "sâu" or "bồn" fold to the same letters as "tư", "năm", "sáu" and "bốn" once the marks are gone, and are ordinary words ("quá hạn từ
// 2026-12-04" is not "quá hạn 4 2026-12-04"). A word typed without marks is still read, as before.
const DIGIT_WORD_SPELLINGS: Readonly<Record<string, string>> = { bon: 'bốn', tu: 'tư', nam: 'năm', sau: 'sáu', bay: 'bảy', tam: 'tám', chin: 'chín' };
function spelledAsDigitWord(token: Token): boolean {
  const raw = safeNormalize(token.raw, 'NFC');
  return raw === token.text || raw === DIGIT_WORD_SPELLINGS[token.text];
}

/** The text with each count written in words, next to a wording of the allow-list, written as a digit ("cả hai người đã ký" is "cả 2 người đã ký"). The text itself when there is none. Linear. */
export function spokenCountsAsDigits(text: string): string {
  const read = safeNormalize(text, 'NFKC');
  const tokens = tokensOf(read);
  const swaps: Array<{ start: number; end: number; digits: string }> = [];
  tokens.forEach((token, i) => {
    if (token.figure || token.barrier) return;
    const before = tokens[i - 1];
    const after = tokens[i + 1];
    // "mười" (ten) and "mười hai" (twelve) are read as the number they are: 10 and 12, not as the "hai" in them; "mươi" ("hai mươi") is a tens word and makes no count of its own.
    let digits = spelledAsDigitWord(token) ? DIGIT_WORDS[token.text] : undefined;
    let start = token.start;
    if (token.raw === 'mười') {
      // "mười hai", "mười lăm", "mười một": read at the word that follows ("mười lăm" and "mười một" are not read at all).
      if (after !== undefined && !after.figure && !after.barrier && (DIGIT_WORDS[after.text] !== undefined || after.text === 'lam' || after.text === 'mot')) return;
      digits = '10';
    } else if (digits !== undefined && before?.raw === 'mười' && !before.figure) {
      digits = String(10 + Number(digits));
      start = before.start;
    }
    if (digits === undefined) return;
    const first = start === token.start ? before : tokens[i - 2];
    if ((first !== undefined && NOT_A_COUNT_AFTER.has(first.text) && first.raw !== 'mười') || (after !== undefined && NOT_A_COUNT_BEFORE.has(after.text))) return;
    // "hai trên 2 người đã ký": the wording that follows the total is the one of the first count too.
    let wording = false;
    for (const connector of FRACTION_CONNECTORS) {
      const next = i + 1 + connector.length;
      if (connector.every((word, k) => tokens[i + 1 + k] !== undefined && !tokens[i + 1 + k]!.figure && !tokens[i + 1 + k]!.barrier && tokens[i + 1 + k]!.text === word) && tokens[next]?.count === true) {
        if (classAround(tokens, i, next + 1, false, true).length > 0) wording = true;
      }
    }
    if (!wording) wording = classAround(tokens, start === token.start ? i : i - 1, i + 1, true, true).length > 0;
    if (wording) swaps.push({ start, end: token.end, digits });
  });
  if (swaps.length === 0) return text;
  // Built once, in order (a rebuild of the string for each swap would be quadratic).
  const pieces: string[] = [];
  let at = 0;
  for (const swap of swaps) {
    pieces.push(read.slice(at, swap.start), swap.digits);
    at = swap.end;
  }
  pieces.push(read.slice(at));
  return pieces.join('');
}

const COMPATIBLE: Readonly<Record<SentenceClass, readonly FactClass[]>> = {
  signed: ['signed'],
  all_signed: ['signed'],
  signers: ['signers'],
  signing: ['signed', 'signers'],
  open_docs: ['open_invoices', 'unpaid_bills'],
  overdue: ['overdue_invoices', 'overdue_obligations'],
  pending: ['pending_obligations'],
  other_currencies: ['other_currencies'],
  unknown: [],
};

/**
 * Whether the counts of a clause agree with a labelled fact. A count with a wording of the allow-list needs, in the fact, a count of its value that the fact labels as EVERY wording in reach does: a count of the same value that
 * the free text holds does not do (a title that says "2" does not make "2 người đã ký" true). A count with a wording that is not on the list is allowed only for a value that is not one of the fact's labelled counts, or
 * that the free text of the SAME fact also holds (a title that says "2 bên").
 */
export function countsAgreeWith(counts: readonly SentenceCount[], fact: LabelledFact): boolean {
  return agreeWith(counts, fact) && (fact.whole === undefined || agreeWith(counts, fact.whole));
}

function agreeWith(counts: readonly SentenceCount[], fact: LabelledFact): boolean {
  return counts.every((count) => {
    const held = fact.byValue.get(count.value);
    // Every class the wordings give the count has to be one the fact gives to a count of that value.
    return count.classes.every((cls) => {
      if (cls === 'unknown') return held === undefined || fact.free.has(count.value);
      // "All of them signed" needs a fact whose signed count is its total, both written with this value ("signed: 2 of 2").
      if (cls === 'all_signed') return held !== undefined && held.has('signed') && held.has('signers');
      return held !== undefined && COMPATIBLE[cls].some((fc) => held.has(fc));
    });
  });
}
