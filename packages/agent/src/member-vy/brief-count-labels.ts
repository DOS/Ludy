// SPDX-License-Identifier: AGPL-3.0-only
// Pairs the counts of a brief sentence with the label that the cited fact gives them (#9403, the real fix for #9392). `briefFiguresPaired` asks that every figure of a clause is written in a cited fact; it never read
// what a figure counts, so "2 hóa đơn quá hạn" passed for "2 open invoices; 1 overdue" (the 2 counts the open invoices), and "cả 2 người đã ký" for "signed: 1 of 2".
// The facts of a brief are written by code (`briefLines`), so their counts have a fixed grammar: "signed: A of B", "N unpaid bills", "N open invoices", "N overdue", "N pending obligations (M overdue)" and "+N other
// currencies". A fact that writes one of them is a LABELLED fact (an allow-list of fact labels: any other fact is not looked at here). A count of a sentence that rests on labelled facts only is held to this rule, which fails
// closed: it must carry a label from the allow-list of wordings below, and the label must be the one the fact gives to a count of that value. A wording that is not on the list carries no count of a labelled fact (a
// count that the free text of the same fact holds, a title that says "2 bên", is left to the other rules). The rule only ever DROPS more, after the other rules of `briefFiguresPaired`. Every scan here is linear.
import { safeNormalize } from '../mark-run-cap.ts';

/** What a count of a labelled fact counts. */
export type FactClass = 'signed' | 'signers' | 'open_invoices' | 'unpaid_bills' | 'overdue_invoices' | 'overdue_obligations' | 'pending_obligations' | 'other_currencies';
/** What a sentence says a count counts: one of the wordings of the allow-list, nothing the list knows ('unknown'), or a reading that must be dropped whatever the fact writes ('blocked', the fail closed readings). */
export type SentenceClass = 'signed' | 'all_signed' | 'signers' | 'signing' | 'open_docs' | 'overdue' | 'pending' | 'other_currencies' | 'unknown' | 'blocked';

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

/**
 * The TITLE pieces among the typed pieces of a fact line (#11547): a title sits right after the ": " that code writes after the party ("eSign contract for <name>: <title> (...)"), a party name after "for ", a pending item inside the
 * parenthesis. Only a title can be quoted by a clause that starts with a title head, so a customer or supplier named "Hợp đồng 2 bên" quotes nothing. "Title" here means a typed piece right after ": ", which also covers the other typed values
 * that code writes after ": " (an owner, a stage, a bill number): a bill numbered like a title head would quote it, which is implausible and narrower than reading every typed piece (a known residual, #11547). Pieces are found in order as in `withoutTypedPieces`; a piece that cannot be
 * found gives no title at all (fail closed). Linear.
 */
export function typedTitlesOf(factText: string, typed: readonly string[] | undefined): string[] {
  if (typed === undefined || typed.length > MAX_TYPED_PIECES || typed.some((piece) => piece.length > MAX_TYPED_CHARS)) return [];
  const titles: string[] = [];
  let at = 0;
  for (const piece of typed) {
    if (piece === '') continue;
    const found = factText.indexOf(piece, at);
    if (found < 0) return [];
    if (found >= 2 && factText.slice(found - 2, found) === ': ') titles.push(piece);
    at = found + piece.length;
  }
  return titles;
}

// The tail that code writes at the end of an eSign contract line (`briefLines`): "(<status>; signed: A of B; expires: <date>)" or "...; completed: <date>)". The title before it is typed by a person, but the tail is the last
// parenthesis of the line and holds no parenthesis or semicolon of its own, so no title can write it or move it: a title that spells the tail ("Bơ (completed; signed: 3 of 3)") sits before the real one (#11771).
const ESIGN_TAIL = /\((?:(?<status>[^();]+); )?signed: (?<signed>\d{1,4}) of (?<total>\d{1,4})(?<dates>(?:; (?:expires|completed):[^();]*)*)\)\s*$/u;

/** The code-written tail of an eSign contract line (text without its dates): its start, its status ('' when the line writes none), its signed and total counts as digits and the date parts that follow them ("; expires: <date>" or "; completed: <date>", as written). Null for any other line and for an eSign line with no such tail. The ONE reader of the tail: `labelledFactOf` and the sentence shapes that need the status of the contract use it. */
export function eSignTail(text: string): { index: number; status: string; signed: string; total: string; dates: string } | null {
  // The word boundary is checked here too: this is exported, and "eSign contractor" is no eSign line.
  if (!text.startsWith('eSign contract') || /^[\p{L}\p{N}]/u.test(text.slice('eSign contract'.length))) return null;
  const match = ESIGN_TAIL.exec(text);
  if (match === null) return null;
  const { status, signed, total, dates } = match.groups as { status?: string; signed: string; total: string; dates: string };
  return { index: match.index, status: status ?? '', signed, total, dates };
}

/** Where the code-written tail of an eSign contract line starts, or 0 (the whole line is read) for any other line and for an eSign line that has no such tail. */
const labelsFrom = (text: string): number => eSignTail(text)?.index ?? 0;

/**
 * The labelled counts of a fact (text without its dates), or null when the fact writes none of the labels: such a fact is left to the other rules. Linear. The labels of an eSign contract line are read from its code-written
 * tail only (a figure the title spells like a label is neither a label nor a free count of the line: reading it only ever drops more); every other line is read as a whole.
 */
export function labelledFactOf(factText: string): LabelledFact | null {
  const text = safeNormalize(factText, 'NFKC').trimStart();
  if (!LABELLED_KINDS.test(text)) return null;
  const from = labelsFrom(text);
  const byValue = new Map<string, Set<FactClass>>();
  const spans = new Set<number>();
  for (const [pattern, classes] of FACT_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      let cursor = match.index;
      // Before the tail the words are the title's: the figures are marked as read (never free counts, as before) but give the line no label.
      const labels = match.index >= from;
      classes.forEach((cls, group) => {
        const digits = match[group + 1] as string;
        // The figure sits after the words that open the match: find its start from the end of the match for the last group, otherwise from the start.
        const at = text.indexOf(digits, cursor);
        spans.add(at);
        cursor = at + digits.length;
        if (!labels) return;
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
  ['open_docs', ['hoa don', 'cong no', 'chung tu', 'mo', 'chua tra', 'chua thanh toan', 'invoices', 'invoice', 'bills', 'bill', 'unpaid']],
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
  /** A blank (whitespace) stands right before the token: a glued symbol such as "✗" or "‰" is no blank. */
  readonly blankBefore: boolean;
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
    // "kí" (acute, the spelling of "ký") is read as "ky"; "kỉ", "kị", "kĩ" and "ki" are other words and keep the plain fold ("ki"): a bare "ki" is no signing (#11487).
    const word = figure ? match[0] : match[0].toLowerCase() === 'kí' ? 'ky' : fold(match[0]);
    const barrier = /^[,;.!?]$/u.test(match[0]) || word === 'va' || word === 'and' || word === 'nhung' || word === 'con' || word === 'but' || word === 'de' || word === 'tranh' || word === 'nham' || word === 'neu';
    tokens.push({ text: word, raw: match[0].toLowerCase(), figure, count: figure && counts.has(match.index), barrier, blankBefore: /^\s$/u.test(text.charAt(match.index - 1)), start: match.index, end: match.index + match[0].length });
  }
  // "trong đó" ("of which") opens another count: it ends the window of the count before it.
  tokens.forEach((token, i) => {
    if (token.text === 'trong' && tokens[i + 1]?.text === 'do' && !token.figure) tokens[i] = { ...token, barrier: true };
  });
  return tokens;
}

// A soft noun ("công nợ", "chứng từ") is a wording only to `foundIn` (`soft`): every other reader of the wordings (the people words, the orphan stretch, the orphan classes and subjects, a title) sees the list of dev, so a word that follows "người", "bên" or "chữ ký" is no head noun
// there and no helper counts a soft noun by accident (the security review of #12022).
function phraseIn(list: ReadonlyArray<readonly [SentenceClass, readonly string[]]>, tokens: readonly Token[], at: number): { cls: SentenceClass; length: number } | null {
  for (const [cls, phrase] of list) {
    if (phrase.every((word, k) => tokens[at + k] !== undefined && !tokens[at + k]!.figure && !tokens[at + k]!.barrier && tokens[at + k]!.text === word)) return { cls, length: phrase.length };
  }
  return null;
}
function phraseAt(tokens: readonly Token[], at: number, soft = false): { cls: SentenceClass; length: number } | null {
  return phraseIn(soft ? PHRASES : VISIBLE_PHRASES, tokens, at);
}

// A head noun of the documents ("hóa đơn", "invoice", "bill"): the words around it say which ones ("hóa đơn quá hạn", "hóa đơn mở"), so any other wording of the clause wins over it, and among those the nearest.
// "nghĩa vụ" (an obligation) is a head noun too: "1 nghĩa vụ quá hạn" is an overdue one (#11388).
// (#11407) "công nợ" (a debt of a customer or to a supplier) and "chứng từ" (an accounting document) are said of the invoices and bills: a count with one of them is of that kind of fact, as with "hóa đơn", so a number that only an obligation holds no longer passes it.
// "khoản" (an item: an expense, a debt), "đơn" (an order, and a part of "hóa đơn") and "hợp đồng" (the word of the signing domain) are NOT head nouns: they are said of too many kinds, and stay the fallback (measured on the gold sentences and the test files of the checks, #11407).
// "việc" (a task) is not one either: it stands in "việc thanh toán ...", "làm việc", "công việc" and "xong việc" next to a count of invoices, and read as the obligations it dropped honest sentences (the review of the first head of #12022); a count of "việc" in the counted position needs its own measurement.
const NOUNS = new Set(['hoa don', 'cong no', 'chung tu', 'nghia vu', 'invoices', 'invoice', 'bills', 'bill']);
// "công nợ" and "chứng từ" are read as head nouns only as the counted noun right after the figure, and only where NO other head noun stands in the window: next to "hóa đơn" or "nghĩa vụ" ("Có 1 nghĩa vụ gửi chứng từ quá hạn."), in another clause ("Còn 1 nghĩa vụ quá hạn, cần gửi chứng từ.") or in an orphan stretch they are the object of a verb, and the sentence is read exactly as it was on dev (#11407, the reviews of #12022). The figure must be a DIGIT as written: after a count in words ("hai công nợ quá hạn") the clause is read as on dev too (`spokenBeforeSoftNoun`, the strict design).
const SOFT_NOUNS = new Set(['cong no', 'chung tu']);
// The wordings without the soft nouns, built once: every reader but the counted-noun reader walks this list, so it costs nothing per call.
const VISIBLE_PHRASES = PHRASES.filter(([, phrase]) => !(phrase.length === 2 && SOFT_NOUNS.has(`${phrase[0]} ${phrase[1]}`)));
/** What a head noun counts: a count of "hóa đơn" is a count of invoices and bills, a count of "nghĩa vụ" of obligations, whatever qualifier stands beside it. */
export type Subject = 'invoices' | 'obligations';
const SUBJECT_OF_NOUN: Readonly<Record<string, Subject>> = { 'hoa don': 'invoices', 'cong no': 'invoices', 'chung tu': 'invoices', invoices: 'invoices', invoice: 'invoices', bills: 'invoices', bill: 'invoices', 'nghia vu': 'obligations' };
// The counts of a fact that a subject may be: nothing of the other kind, and no count of people who sign.
const SUBJECT_KINDS: Readonly<Record<Subject, ReadonlySet<FactClass>>> = {
  invoices: new Set<FactClass>(['open_invoices', 'unpaid_bills', 'overdue_invoices']),
  obligations: new Set<FactClass>(['pending_obligations', 'overdue_obligations']),
};

// What a class is about: the people who sign a contract, or the documents and obligations of an account. A wording of one does not label a count of the other ("3 hóa đơn mở và hợp đồng đã ký xong": the contract is not
// about the invoices) (#11388). 'unknown' is about neither.
type Domain = 'signing' | 'documents';
function domainOf(cls: SentenceClass): Domain | null {
  if (cls === 'signed' || cls === 'all_signed' || cls === 'signers' || cls === 'signing') return 'signing';
  return cls === 'unknown' || cls === 'blocked' ? null : 'documents';
}

interface Found {
  readonly cls: SentenceClass;
  /** Words from the figure: 1 is the word next to it. */
  readonly distance: number;
  readonly noun: boolean;
  /** What the head noun counts, when this wording is one. */
  readonly subject?: Subject;
  /** A head noun that is only read when no other head noun stands in the window (see `SOFT_NOUNS`). */
  readonly soft?: boolean;
  /** A wording of an orphan stretch (see `orphanAfter`): read only where it is about what the rest of the window is about. */
  readonly orphan?: boolean;
  /** The wording stands in front of the figure. */
  readonly before?: boolean;
  /** "tổng" on its own: a total of the signers, except where a wording of documents stands beside it and no signing wording does ("tổng 2 hóa đơn" is a total of invoices). */
  readonly weak?: boolean;
  /** A negator stands right before the wording ("không quá hạn", "chưa quá hạn", "chả quá hạn", "không phải quá hạn"): the count is NOT of that kind (#11695). */
  readonly negated?: boolean;
}

// (#11695) A negated qualifier is no qualifier of the count: "Có 1 nghĩa vụ không quá hạn." says that the obligation is NOT overdue, and read as "quá hạn" it passed against a fact that writes 1 overdue. A wording of the list that has a negator right before it, in an allow-list of the
// negators the tokenizer sees ("không", "ko", "chưa", "chả", "chẳng", "not", "đâu", with one of "phải", "hề", "bị", "được", "có", "còn" between: "không phải quá hạn", "đâu có quá hạn", "không còn quá hạn"), makes the count of no kind of fact (fail closed: the reading is dropped, never kept), in its own window and in any later clause that has no figure. A wording that BEGINS with the negator ("chưa trả" of
// the unpaid invoices) is the wording itself, never a negation of what follows it.
const NEGATORS = new Set(['khong', 'ko', 'chua', 'cha', 'chang', 'dau', 'not']);
const NEGATION_FILLERS = new Set(['phai', 'he', 'bi', 'duoc', 'co', 'con', 'la', 'tung']);
// "k" and "hông" are negators of chat style ("k quá hạn", "hông quá hạn") and are read from the word AS WRITTEN: "hồng" (a name, a colour) folds to the same letters as "hông" and is no negator, and so is the unaccented "Hong" (a name). A bare "k" is also the thousands of an amount ("50 k"), so it
// is a negator only as a whole word right before a state word, never after a figure or after "ok"/"oke", and never when a figure or a unit follows the state ("k quá hạn 500", "k quá hạn VND"). Known fail-closed loss: a company named "K" directly before a state word ("Công ty K quá hạn") reads as a negation (the case is not kept).
const K_NOT_AFTER = new Set(['ok', 'oke', 'okay']);
const K_UNIT_AFTER = new Set(['vnd', 'usd', 'd', 'dong', 'tr', 'trieu', 'nghin', 'ngan', 'ty', 'k', 'm']);
function chatNegatorAt(tokens: readonly Token[], k: number, stateEnd: number): boolean {
  const token = tokens[k]!;
  if (token.raw === 'hông') return !token.barrier;
  if (token.raw !== 'k' || token.barrier) return false;
  const before = tokens[k - 1];
  if (before !== undefined && (before.figure || K_NOT_AFTER.has(before.text))) return false;
  const after = tokens[stateEnd];
  return after === undefined || (!after.figure && !K_UNIT_AFTER.has(after.text));
}
function negatedAt(tokens: readonly Token[], at: number, length = 1): boolean {
  // Up to two fillers between the negator and the state; "còn" is a word that opens another count (a barrier), but "không còn quá hạn" is a negation of the state: the one filler allowed to be a barrier.
  for (let k = at - 1; k >= 0 && k >= at - 3; k -= 1) {
    const token = tokens[k]!;
    if (token.figure) return false;
    if (NEGATORS.has(token.text) && !token.barrier) return true;
    // "no longer overdue" (#11695)
    if (token.text === 'longer' && tokens[k - 1]?.text === 'no' && !token.barrier && !tokens[k - 1]!.barrier) return true;
    if (chatNegatorAt(tokens, k, at + length)) return true;
    if (!NEGATION_FILLERS.has(token.text) || (token.barrier && token.text !== 'con')) return false;
  }
  return false;
}

// "chưa đến hạn", "chưa tới hạn", "chưa tới kỳ hạn", "not yet due", "not due": the state of NOT being due is no wording of the list, so a count with it was read from its head noun alone and kept against an overdue fact: the count is of no kind of fact (#11695).
const NOT_DUE: ReadonlyArray<readonly string[]> = [['chua', 'den', 'han'], ['chua', 'toi', 'han'], ['chua', 'toi', 'ky', 'han'], ['chua', 'den', 'ky', 'han'], ['not', 'yet', 'due'], ['not', 'due']];
function notDueAt(tokens: readonly Token[], at: number): number {
  for (const words of NOT_DUE) if (words.every((word, k) => tokens[at + k] !== undefined && !tokens[at + k]!.figure && !tokens[at + k]!.barrier && tokens[at + k]!.text === word)) return words.length;
  return 0;
}

// A negator in front of the figure ("Không có 2 hóa đơn quá hạn", "Chưa có 2 ...", "Không còn 2 ..."): the sentence says there are none, whatever it counts after. A comma or a stop in between ("Không, có 2 hóa đơn quá hạn") is an answer and a count: the negator must stand right before "có"/"còn", in the same clause.
// Only a negator AS WRITTEN: "đầu", "Khổng", "Chùa" and "Cha" fold to the letters of a negator and are no negator here, and a bare "k" is no negator in front of the figure.
const NEGATOR_SPELLINGS = new Set(['không', 'khong', 'ko', 'chưa', 'chua', 'chả', 'chẳng', 'hông']);
// A count of people is not read by this rule ("Hợp đồng chưa có 2 người ký" is honest for a contract that is 1 of 2 signed, and dev reads it as it reads "2 người ký"): the counting words right after the figure, one fixed list.
// A people word counts only when a SIGNING word follows it, with at most ONE filler from a fixed list between them ("2 người ký", "2 đối tác đã ký", "2 bên chưa ký", "2 đối tác cùng ký", "2 thành viên đều đã ký"): "vị trí", "bên hóa đơn", "vị khách" and "thành viên cùng quá hạn" are no count of signers and are read by the rule (#11848).
const PEOPLE_WORDS: ReadonlyArray<readonly string[]> = [['nguoi'], ['ben'], ['vi'], ['doi', 'tac'], ['thanh', 'vien']];
const FILLERS_BEFORE_SIGNING: ReadonlyArray<readonly string[]> = [[], ['cung'], ['deu'], ['se'], ['phai'], ['can'], ['da', 'deu']];
const SIGNING_AFTER_PEOPLE: ReadonlyArray<readonly string[]> = [['ky'], ['da', 'ky'], ['chua', 'ky']];
const PEOPLE_AFTER_FIGURE: ReadonlyArray<readonly string[]> = [['chu', 'ky'], ...PEOPLE_WORDS.flatMap((people) => FILLERS_BEFORE_SIGNING.flatMap((filler) => SIGNING_AFTER_PEOPLE.map((signing) => [...people, ...filler, ...signing])))];
function peopleAfterFigure(tokens: readonly Token[], at: number): boolean {
  return PEOPLE_AFTER_FIGURE.some((words) => words.every((word, k) => tokens[at + k] !== undefined && !tokens[at + k]!.figure && !tokens[at + k]!.barrier && tokens[at + k]!.text === word));
}
function negatedBeforeFigure(tokens: readonly Token[], i: number): boolean {
  const have = tokens[i - 1];
  const negator = tokens[i - 2];
  return have !== undefined && !have.figure && (have.text === 'co' || have.text === 'con') && negator !== undefined && !negator.figure && !negator.barrier && NEGATOR_SPELLINGS.has(negator.raw) && !peopleAfterFigure(tokens, i + 1);
}

// The wordings in a window, which ends at a figure or at the end of the clause.
function foundIn(tokens: readonly Token[], from: number, to: number, figureAt: number, out: Found[]): void {
  for (let at = from; at <= to; at += 1) {
    if (tokens[at] === undefined || tokens[at]!.figure || tokens[at]!.barrier) break;
    const notDue = notDueAt(tokens, at);
    if (notDue > 0) {
      out.push({ cls: 'overdue', distance: at > figureAt ? at - figureAt : figureAt - (at + notDue - 1), noun: false, ...(at < figureAt ? { before: true } : {}), negated: true });
      at += notDue - 1;
      continue;
    }
    const hit = phraseAt(tokens, at, true);
    if (hit === null) continue;
    const noun = NOUNS.has(tokens.slice(at, at + hit.length).map((t) => t.text).join(' '));
    const weak = tokens[at]!.text === 'tong' && tokens[at - 1]?.text !== 'tren';
    const subject = noun ? SUBJECT_OF_NOUN[tokens.slice(at, at + hit.length).map((t) => t.text).join(' ')] : undefined;
    out.push({ cls: hit.cls, distance: at > figureAt ? at - figureAt : figureAt - (at + hit.length - 1), noun, ...(at < figureAt ? { before: true } : {}), ...(weak ? { weak } : {}), ...(subject !== undefined ? { subject } : {}), ...(noun && SOFT_NOUNS.has(tokens.slice(at, at + hit.length).map((t) => t.text).join(' ')) ? { soft: true } : {}), ...(!noun && negatedAt(tokens, at, hit.length) ? { negated: true } : {}) });
  }
}

// The wordings of the figure at `i`: EVERY class that the qualifiers in reach, after the figure and before it, give the count (a qualifier may come first: "quá hạn 2 hóa đơn"); the count has to agree with each of them, so a
// window that holds two ("2 hóa đơn mở quá hạn", "2 hóa đơn chưa trả đã quá hạn") is dropped unless both are true of the count. A negated qualifier ("không quá hạn", "chưa quá hạn", "chứ không quá hạn") is still a
// candidate: a negation does not end the window. The head noun alone gives a class only when no qualifier is in reach. A window ends at another figure or at the end of the clause, and the stop words "để", "tránh", "nhằm",
// "nếu", "nhưng", "còn", "và" and "trong đó" put a qualifier of another phrase out of reach. "cả", "đủ", "tất cả" in front of a count of "signed" make it all of them; "cần" in front of a count next to a signing wording
// is a total ("hợp đồng cần 2 người ký").
// A whole clause that says only that the contract is signed, in one of three exact wordings: "hợp đồng đã ký xong", "hợp đồng đã ký hết", "hợp đồng ký xong" (#11555). It is about another subject than the count before it (a count of
// documents is not a count of signers), so it binds no count; whether it is TRUE is for the sentence shape of `honestContractClause`, which needs the eSign line cited. Anything else in the clause (another word, a figure) is no such clause.
const CONTRACT_SIGNED: ReadonlyArray<readonly string[]> = [['đã', 'ký', 'xong'], ['đã', 'ký', 'hết'], ['ký', 'xong']];
function contractClauseAt(tokens: readonly Token[], from: number): boolean {
  let end = tokens.length;
  while (end > from && /^[.!?]$/u.test(tokens[end - 1]!.raw)) end -= 1;
  // The clause is "hợp đồng" and 2 or 3 words (CONTRACT_SIGNED), so 4 or 5 tokens: any other length is no such clause, and the rest of a long clause is never read or normalised (it was, once for each count that reaches a stop word: quadratic, #12036).
  if (end - from < 4 || end - from > 5) return false;
  const words = tokens.slice(from, end).map((token) => (token.figure || token.barrier ? '' : safeNormalize(token.raw, 'NFC')));
  if (words.length < 2 || words[0] !== 'hợp' || words[1] !== 'đồng') return false;
  const rest = words.slice(2);
  return CONTRACT_SIGNED.some((phrase) => phrase.length === rest.length && phrase.every((word, k) => rest[k] === word));
}
/** Whether a clause is only "hợp đồng đã ký xong" (see `contractClauseAt`), with a connector in front allowed ("nhưng", "còn"). */
export function isContractClause(clause: string): boolean {
  const tokens = tokensOf(clause);
  let start = 0;
  while (tokens[start] !== undefined && !tokens[start]!.figure && (tokens[start]!.text === 'nhung' || tokens[start]!.text === 'con' || tokens[start]!.text === 'but' || tokens[start]!.text === 'va')) start += 1;
  return contractClauseAt(tokens, start);
}

// An orphan qualifier inside the clause: after the count, a "nhưng", "còn", "but" or "trong đó" opens a stretch with no figure of its own up to the end of the clause ("2 hóa đơn mở nhưng quá hạn"); its qualifiers are
// candidates for the count too (the same rule as the clause of its own, `orphanClassesOf`). A stretch that holds a figure belongs to that figure.
function orphanAfter(tokens: readonly Token[], from: number, out: Found[]): void {
  const hard = (token: Token): boolean => /^[,;.!?]$/u.test(token.raw) || token.text === 'va' || token.text === 'and' || token.text === 'de' || token.text === 'tranh' || token.text === 'nham' || token.text === 'neu';
  let at = from;
  const limit = Math.min(tokens.length, from + 3 * AFTER);
  while (at < limit && tokens[at]!.figure === false && !hard(tokens[at]!) && !(tokens[at]!.text === 'nhung' || tokens[at]!.text === 'con' || tokens[at]!.text === 'but' || (tokens[at]!.text === 'trong' && tokens[at + 1]?.text === 'do'))) at += 1;
  if (at >= limit || tokens[at]!.figure || hard(tokens[at]!)) return;
  // A stretch that is only "hợp đồng đã ký xong" is about the contract, not about the count before it (#11555).
  if (contractClauseAt(tokens, at + 1)) return;
  const found: Found[] = [];
  for (let k = at + 1; k < limit; k += 1) {
    const token = tokens[k]!;
    if (token.figure) return;
    if (hard(token)) break;
    const notDue = notDueAt(tokens, k);
    if (notDue > 0) {
      found.push({ cls: 'overdue', distance: k - from + 1, noun: false, orphan: true, negated: true });
      k += notDue - 1;
      continue;
    }
    const hit = token.barrier ? null : phraseAt(tokens, k);
    if (hit === null) continue;
    const phrase = tokens.slice(k, k + hit.length).map((t) => t.text).join(' ');
    // A soft noun is never read in an orphan stretch (it is no head noun there: "..., đang chờ chứng từ").
    if (SOFT_NOUNS.has(phrase)) continue;
    // A head noun of the stretch gives no class, only the kind of fact the count is of ("2 quá hạn nhưng là nghĩa vụ").
    if (!NOUNS.has(phrase)) found.push({ cls: hit.cls, distance: k - from + 1, noun: false, orphan: true, ...(negatedAt(tokens, k, hit.length) ? { negated: true } : {}) });
    else found.push({ cls: hit.cls, distance: k - from + 1, noun: true, subject: SUBJECT_OF_NOUN[phrase] as Subject, orphan: true });
  }
  out.push(...found);
}

// The counting word of people directly after a figure: "người", "bên" or "chữ ký", and not the start of a head noun of the documents ("1 bên hóa đơn" is not a count of people).
function peopleWordLength(tokens: readonly Token[], at: number): number {
  const word = tokens[at];
  if (word === undefined || word.figure || word.barrier) return 0;
  const length = word.text === 'nguoi' || word.text === 'ben' ? 1 : word.text === 'chu' && tokens[at + 1]?.text === 'ky' && !tokens[at + 1]!.figure ? 2 : 0;
  if (length === 0) return 0;
  const next = tokens[at + length];
  const hit = next === undefined || next.figure || next.barrier ? null : phraseAt(tokens, at + length);
  return hit === null || !NOUNS.has(tokens.slice(at + length, at + length + hit.length).map((t) => t.text).join(' ')) ? length : 0;
}
function peopleCounted(tokens: readonly Token[], at: number): boolean {
  return peopleWordLength(tokens, at) > 0;
}

// What may follow the counting word of a total of people ("tổng 2 người ...") for the total to be the signers' total: nothing, or only a word of signing ("ký", "đã ký", "đều đã ký", "cùng ký"). Any other tail ("không ký", "sẽ ký",
// "đợi", "còn chờ", "ở bên kia vẫn chưa ký") says something else of the people, and the whole clause is read, past a "còn" or a "nhưng". An allow-list, not a list of the words that must not.
// "kí" is left out of the tail on purpose (the tail is read on RAW spellings): a total of people with it is of no kind of fact, fail closed. The wordings themselves read "kí" as "ký" (#11487).
const SIGNING_TAIL = new Set(['ký', 'đã', 'đều', 'cùng']);
function signingTailOnly(tokens: readonly Token[], from: number): boolean {
  let end = tokens.length;
  while (end > from && /^[,;.!?]$/u.test(tokens[end - 1]!.raw)) end -= 1;
  if (end === from) return true;
  let signs = false;
  // The RAW spellings: a folded "da", "ky" or "cung" is also "dạ", "kỳ", "cũng". A tail that is not empty must hold the word "ký" itself.
  for (let k = from; k < end; k += 1) {
    const word = tokens[k]!;
    // A figure after the signing words ("tổng 2 người ký (1 đã ký)") ends this tail only where it is a real count (not "1%", "1,5", "1/2") and the stretch after it passes the signing allow-list itself; the count of the parenthesis is read on its own (#11539).
    // ...and one blank, and only a blank, stands right after it ("1‰ đã ký" has a symbol there and "1✗đã ký" a glued one, which make no token).
    if (word.figure) return signs && word.count && tokens[k + 1] !== undefined && tokens[k + 1]!.start - word.end === 1 && tokens[k + 1]!.blankBefore && signedStretch(tokens, k + 1, end);
    if (!SIGNING_TAIL.has(word.raw)) return false;
    if (word.raw === 'ký') signs = true;
  }
  return signs;
}
const SIGNED_STRETCH = new Set(['đã', 'đều', 'ký', 'xong', 'rồi']);
function signedStretch(tokens: readonly Token[], from: number, end: number): boolean {
  let signs = false;
  for (let k = from; k < end; k += 1) {
    const word = tokens[k]!;
    if (word.figure || !SIGNED_STRETCH.has(word.raw)) return false;
    if (word.raw === 'ký') signs = true;
  }
  return signs;
}

// A word that says the people of a count have NOT signed or are still to ("chưa ký", "chờ ký", "chờ", "đang chờ", "chưa"), within a few words after the counting word: it is no wording of the list, so a count of people next to it is a
// count of the others than the signers.
function notSignedAfter(tokens: readonly Token[], from: number): boolean {
  for (let k = from; k < from + 4; k += 1) {
    const word = tokens[k];
    if (word === undefined || word.figure || word.barrier) return false;
    if (word.raw === 'chưa' || word.raw === 'chờ' || word.text === 'chua' || (word.text === 'cho' && tokens[k + 1]?.text === 'ky')) return true;
  }
  return false;
}

interface Around {
  readonly classes: SentenceClass[];
  /** What the head nouns of the window count (empty when there is none): the count must be of that kind of fact, whatever qualifier stands beside the noun. */
  readonly subjects: Subject[];
}
function classAround(tokens: readonly Token[], i: number, afterFrom: number, quantifier = true, near = false): SentenceClass[] {
  return around(tokens, i, afterFrom, quantifier, near).classes;
}
// The stretch from the figure to the end of the sentence, across every mark, is made of nothing but the head nouns, a link word of a task ("xuất hóa đơn", "của", "cho", "thuộc", "về") and at most one state of the list: the only
// window in which the noun next to the figure may stand for the count (an ALLOW-list that fails closed, #11539). Any other word, a negator of any wording, a comma or a second state keeps the window closed as dev reads it.
const PLAIN_PHRASES: ReadonlyArray<readonly string[]> = [['nghĩa', 'vụ'], ['hóa', 'đơn']];
const PLAIN_LINKS = new Set(['xuất', 'lập', 'gửi', 'nhận', 'giao', 'của', 'cho', 'thuộc', 'về']);
const PLAIN_STATES: ReadonlyArray<readonly string[]> = [['quá', 'hạn'], ['chờ', 'xử', 'lý'], ['chờ'], ['mở'], ['chưa', 'trả']];
// The words that may stand in front of the figure: nothing, or only "có", "còn", "mới", "đang", "hiện" ("hiện tại", "hiện nay"). A negator in any spelling, a name or any other word keeps the window closed (#11539).
const PLAIN_LEAD = new Set(['có', 'còn', 'mới', 'đang', 'hiện']);
function plainNounWindow(tokens: readonly Token[], from: number, restEmpty: boolean): boolean {
  // Nothing may follow this clause in the sentence (the caller splits a sentence at its marks and passes whether the rest is empty).
  if (!restEmpty) return false;
  for (let k = 0; k < from - 1; k += 1) {
    const word = safeNormalize(tokens[k]!.raw, 'NFC');
    if (tokens[k]!.figure) return false;
    if (word === 'hiện' && (tokens[k + 1]?.raw === 'tại' || tokens[k + 1]?.raw === 'nay') && k + 1 < from - 1) { k += 1; continue; }
    if (!PLAIN_LEAD.has(word)) return false;
  }
  let end = tokens.length;
  while (end > from && /^[.!]$/u.test(tokens[end - 1]!.raw)) end -= 1;
  const matches = (words: readonly string[], at: number): boolean => words.every((word, k) => at + k < end && !tokens[at + k]!.figure && safeNormalize(tokens[at + k]!.raw, 'NFC') === word);
  let states = 0;
  let at = from;
  while (at < end) {
    const noun = PLAIN_PHRASES.find((words) => matches(words, at));
    if (noun !== undefined) { at += noun.length; continue; }
    const state = PLAIN_STATES.find((words) => matches(words, at));
    if (state !== undefined) { states += 1; at += state.length; if (states > 1) return false; continue; }
    if (PLAIN_LINKS.has(safeNormalize(tokens[at]!.raw, 'NFC')) && !tokens[at]!.figure) { at += 1; continue; }
    return false;
  }
  return true;
}
function around(tokens: readonly Token[], i: number, afterFrom: number, quantifier = true, near = false, restEmpty = false, noSoft = false): Around {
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
  // A soft head noun counts only as the counted noun RIGHT AFTER the figure of its own clause ("Còn 2 công nợ quá hạn"); never before the figure, further after it, or in a clause with no figure.
  for (let n = found.length - 1; n >= 0; n -= 1) if (found[n]!.soft === true && (found[n]!.before === true || found[n]!.distance !== 1)) found.splice(n, 1);
  // A soft head noun is read only in a window of qualifiers of its own kind ("quá hạn", "mở"): next to another head noun ("nghĩa vụ gửi chứng từ"), next to a wording that is of the other kind ("việc chờ gửi chứng từ": the pending tasks of an obligation) or where a digit
  // word is only being read as a count (`near`: "chứng từ sau buổi họp" is no "chứng từ 6"), it is no head noun and the window is read as on dev.
  if (near || noSoft || found.some((hit) => hit.soft !== true && (hit.noun || (hit.cls !== 'overdue' && hit.cls !== 'open_docs')))) for (let n = found.length - 1; n >= 0; n -= 1) if (found[n]!.soft === true) found.splice(n, 1);
  // The wordings of the window itself: "tổng" alone is no word of signing unless a signing wording stands beside it, and an orphan stretch counts only where it is about what the window is about.
  const own = found.filter((hit) => hit.orphan !== true);
  const signingFamily = (cls: SentenceClass): boolean => domainOf(cls) === 'signing';
  const signingBeside = own.some((hit) => !hit.noun && hit.weak !== true && signingFamily(hit.cls));
  // A head noun in front of the figure of a count of people ("Hợp đồng xuất hóa đơn có tổng 2 người") is part of a title, not a wording of documents beside "tổng".
  const people = peopleCounted(tokens, afterFrom);
  // "2 người chưa ký", "1 bên chờ", "2 người chờ ký": the people who have not signed are not the signers of the fact, whatever "tổng" or a title says: of no kind of fact (fail closed).
  if (people && !near && notSignedAfter(tokens, afterFrom + 1)) return { classes: ['blocked'], subjects: [] };
  const titleNoun = (hit: Found): boolean => hit.noun && hit.before === true && people;
  const documentsBeside = own.some((hit) => hit.weak !== true && !signingFamily(hit.cls) && !titleNoun(hit));
  // (#11695) A negated qualifier anywhere in the window (after the figure, before it or in an orphan stretch): the count is of no kind of fact.
  if (found.some((hit) => !hit.noun && hit.negated === true)) return { classes: ['blocked'], subjects: [] };
  // Not for a count of people: "Hợp đồng chưa có 2 người ký" is an honest line for a contract that is 1 of 2 signed, and dev reads it as it reads "2 người ký" (kept as before).
  if (!people && negatedBeforeFigure(tokens, i)) return { classes: ['blocked'], subjects: [] };
  const ownQualifiers = own.filter((hit) => !hit.noun && !(hit.weak === true && documentsBeside && !signingBeside));
  // Two head nouns of different kinds in one window ("1 nghĩa vụ xuất hóa đơn"): the count is of the noun next to the figure (several at the same distance all stay: fail closed, #11539).
  // Only where every noun stands AFTER the figure: a noun in front ("Hóa đơn có 1 nghĩa vụ quá hạn", "Hóa đơn quá hạn: 1 nghĩa vụ") is a competing subject and keeps the window closed as before.
  const nounHits = own.filter((hit) => hit.noun);
  // And only where the rest of the sentence is a plain window (`plainNounWindow`: nouns, a link word, at most one state): a negator of any wording, a comma or any other word keeps the window closed as dev reads it.
  const nounBefore = nounHits.some((hit) => hit.before === true) || !plainNounWindow(tokens, afterFrom, restEmpty);
  const nearestNoun = Math.min(...nounHits.map((hit) => hit.distance));
  const ownNouns = (!nounBefore && new Set(nounHits.map((hit) => hit.cls)).size > 1 ? nounHits.filter((hit) => hit.distance === nearestNoun) : nounHits).map((hit) => hit.cls);
  const orphans = found.filter((hit) => hit.orphan === true && !hit.noun).map((hit) => hit.cls);
  // The head nouns of an orphan stretch say what the count is of too, whatever the count is about (a count of signers is no count of obligations).
  const orphanSubjects = found.filter((hit) => hit.orphan === true && hit.subject !== undefined).map((hit) => hit.subject as Subject);
  // A qualifier of any kind, an orphan one included, beats the head noun; the noun alone labels a count only when there is none.
  const classes = new Set<SentenceClass>(ownQualifiers.length > 0 || orphans.length > 0 ? [...ownQualifiers.map((hit) => hit.cls), ...orphans] : ownNouns);
  // No wording of the list, but a head noun of an orphan stretch says what the count is of ("1 khoản nhưng là nghĩa vụ"): the subjects go on, and the count is held by a count of that kind, not by a number that a name writes.
  if (classes.size === 0) return { classes: [], subjects: orphanSubjects };
  // A counting word of people right after the figure ("1 người", "2 bên", "3 chữ ký") on a count that is ONLY a count of signing ("1 người đã ký") says what the count is of: a head noun in front of the figure ("Hợp đồng xuất hóa đơn
  // có 1 người đã ký": the noun is part of a title) narrows nothing then. Every other subject stays: a noun after the counting word, an orphan one, and every noun of a count that has a class of documents ("2 người quá hạn hóa đơn").
  const signingOnly = [...classes].every((cls) => cls === 'signed' || cls === 'signing' || cls === 'all_signed' || cls === 'signers');
  // A count of people under a class of documents ("Có 1 người quá hạn", "Hợp đồng xuất hóa đơn có tổng 2 người quá hạn"), with or without a head noun in front, is not read as a count of those documents: it is of no kind of fact (fail closed, #11454).
  if (people && !signingOnly) return { classes: ['blocked'], subjects: [] };
  // A total of people ("tổng 2 người") read as the total of the signers, or a count of people whose title noun is set aside, needs a tail of nothing or of signing words alone with "ký" in it: any other tail is of no kind of fact (fail closed).
  if (people && !near && signingOnly && (own.some((hit) => hit.weak === true) || own.some(titleNoun)) && !signingTailOnly(tokens, afterFrom + peopleWordLength(tokens, afterFrom))) return { classes: ['blocked'], subjects: [] };
  // Two different head nouns in one window ("1 nghĩa vụ xuất hóa đơn quá hạn"): the count is of the one next to the figure, the other is the object of a verb. Several at the same distance stay (fail closed, #11539).
  const ownSubjectHits = own.filter((hit) => hit.subject !== undefined && !(titleNoun(hit) && signingOnly));
  const nearestSubject = Math.min(...ownSubjectHits.map((hit) => hit.distance));
  const ownSubjects = new Set(ownSubjectHits.map((hit) => hit.subject as Subject));
  const subjectBefore = ownSubjectHits.some((hit) => hit.before === true) || !plainNounWindow(tokens, afterFrom, restEmpty);
  let subjects = [...new Set([...(!subjectBefore && ownSubjects.size > 1 ? ownSubjectHits.filter((hit) => hit.distance === nearestSubject) : ownSubjectHits).map((hit) => hit.subject as Subject), ...orphanSubjects])];
  const signing = (cls: SentenceClass): boolean => cls === 'signed' || cls === 'signing' || cls === 'all_signed';
  if (quantifier && [...classes].some(signing) && ALL_BEFORE.some((words) => words.every((word, k) => tokens[i - words.length + k]?.text === word && !tokens[i - words.length + k]!.figure))) {
    classes.delete('signed');
    classes.delete('signing');
    classes.add('all_signed');
    // "all of them signed": a head noun in front of the figure is part of a title ("Hợp đồng xuất hóa đơn có cả 1 đã ký"); only a noun that comes after it ("Cả 2 nghĩa vụ đã ký") counts something else than the signers.
    subjects = [...new Set([...own.filter((hit) => hit.subject !== undefined && hit.before !== true).map((hit) => hit.subject as Subject), ...orphanSubjects])];
  }
  if (quantifier && [...classes].some(signing) && tokens[i - 1]?.text === 'can' && !tokens[i - 1]!.figure) classes.add('signers');
  return { classes: [...classes], subjects };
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
    // (#11695) A negated wording of a clause with no figure blocks the count before it. This runs on EVERY later figure-less clause of the sentence (the caller's `previous` path), so the negation crosses any number of commas, ";", ". ", " và " and newlines, not one.
    if (notDueAt(tokens, at) > 0) classes.add('blocked');
    if (hit !== null && !NOUNS.has(tokens.slice(at, at + hit.length).map((t) => t.text).join(' '))) classes.add(negatedAt(tokens, at, hit.length) ? 'blocked' : hit.cls);
  }
  return [...classes];
}

/**
 * What the head nouns of a clause with NO figure count ("đều là nghĩa vụ", "là nghĩa vụ", "nghĩa vụ"): the kind of fact the count before it is of, a candidate like the qualifiers of `orphanClassesOf`. Same reading range as
 * `orphanClassesOf`. Linear.
 */
export function orphanSubjectsOf(clause: string): Subject[] {
  const tokens = tokensOf(clause);
  const subjects = new Set<Subject>();
  for (let at = 0; at < tokens.length; at += 1) {
    const token = tokens[at]!;
    if (token.figure || token.text === 'de' || token.text === 'tranh' || token.text === 'nham' || token.text === 'neu') break;
    if (token.barrier) continue;
    const hit = phraseAt(tokens, at);
    const phrase = hit === null ? '' : tokens.slice(at, at + hit.length).map((t) => t.text).join(' ');
    if (NOUNS.has(phrase) && !SOFT_NOUNS.has(phrase)) subjects.add(SUBJECT_OF_NOUN[phrase] as Subject);
  }
  return [...subjects];
}

export interface SentenceCount {
  readonly value: string;
  /** Every class the wordings in reach give the count; ['unknown'] when none is on the list. */
  readonly classes: readonly SentenceClass[];
  /** What the head nouns of its window count ("hóa đơn": invoices, "nghĩa vụ": obligations); empty when there is none. */
  readonly subjects: readonly Subject[];
  /** Set only on a count of no wording of the list that is followed by a counting word of people ("2 người sẽ ký") and does not follow the head noun of a title that starts the clause: a number that a title or a name writes does not hold it (#11547). */
  readonly people?: true;
}

// A count of people that no wording of the list reads, with a counting word of people after the figure ("2 người sẽ ký", "2 vị", "2 thành viên", "2 đối tác"), is held by no number that the fact writes (#11547). Every such count is read this way
// (an allow-list that fails closed), except a figure right after the head noun of a title that starts the clause ("Hợp đồng 2 bên cung cấp bơ"): that is a title quoted as it is written and is left to the other rules. "Hợp đồng 2 bên sẽ ký" is kept by this exemption (a known gap).
const TITLE_HEADS: ReadonlyArray<readonly string[]> = [['hop', 'dong'], ['phu', 'luc'], ['bien', 'ban'], ['thoa', 'thuan']];
function peopleWordAfterFigure(tokens: readonly Token[], at: number): boolean {
  if (peopleCounted(tokens, at)) return true;
  const word = tokens[at];
  if (word === undefined || word.figure || word.barrier) return false;
  const next = tokens[at + 1];
  const second = next !== undefined && !next.figure && !next.barrier ? next.text : '';
  return word.raw === 'vị' || (word.text === 'thanh' && second === 'vien') || (word.text === 'doi' && second === 'tac');
}
// Only a head that STARTS the clause counts (a quote or a bracket in front is no token): "Theo hợp đồng 2 vị chưa ký", "Ký hợp đồng 2 bên sẽ ký" and "Có hợp đồng 2 người sẽ ký" are claims, not a title.
function afterTitleHead(tokens: readonly Token[], at: number): boolean {
  return TITLE_HEADS.some((words) => at === words.length && words.every((word, k) => tokens[k]?.text === word && tokens[k]!.figure === false));
}

// A clause that is the title QUOTED as written: from the head to its end, the clause is a verbatim prefix of a piece a person typed (`quotes`: the typed pieces of the cited facts, #11333), at a word boundary, NFKC-folded, blanks
// collapsed, case ignored, a mark or a quote around it left out. "Hợp đồng 2 bên cung cấp bơ" is the title (so is "Hợp đồng 2 bên cung cấp"), "Hợp đồng 2 bên sẽ ký" is a claim. At least QUOTE_MIN characters, so that a short name or a
// title head alone cannot match; with no typed piece nothing is a quote (fail closed, #11547). The clause may also START with the whole title as typed.
const QUOTE_MIN = 12;
const foldQuote = (value: string): string => safeNormalize(value, 'NFKC').toLowerCase().replace(/\s+/gu, ' ').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
// The character that follows a quote is read as a code point (a pair of surrogates is one letter), two code units are enough for it: a letter or a digit right after the quote means the quote stops inside a word.
const LETTER_NEXT = /^[\p{L}\p{N}]/u;
function quotesTitle(clauseText: string, quotes: readonly string[]): boolean {
  if (quotes.length === 0) return false;
  const clause = foldQuote(clauseText);
  if (clause.length < QUOTE_MIN) return false;
  return quotes.some((quote) => {
    const folded = foldQuote(quote);
    // the clause is the title, or a prefix of it (a shorter quote) ...
    if (folded.startsWith(clause) && !LETTER_NEXT.test(folded.slice(clause.length, clause.length + 2))) return true;
    // ... or it starts with the whole title as typed ("Hợp đồng 2 bên cung cấp bơ còn 1 người chưa ký"): the number is the title's, and what follows is read by the other rules.
    return folded.length >= QUOTE_MIN && clause.startsWith(folded) && !LETTER_NEXT.test(clause.slice(folded.length, folded.length + 2));
  });
}

// (#12015) A head noun EARLIER in the same clause, out of the reach of the window ("Nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 2 quá hạn."): it says what the count is of when the count has no head noun in its own window. STRICT (the security
// review of #12025, the lesson of #12022): the noun counts only when ALL of these hold, and the clause is read exactly as on dev otherwise: (1) it is the FIRST content word of the clause, after at most one opener of a closed list
// ("về", "riêng", "trong", "trong các", "các"); (2) from it to the figure stand only words of a closed list: a party name (capitalised words, after the kind of the party from a closed list: "khách sạn", "công ty", "cửa hàng", "tiệm", "chi nhánh", ...), "của", a time adverb ("hiện", "hiện tại", "đến nay", "tính đến nay") and the verbs "có" and "còn", with
// nothing but blanks between two words (no colon, bracket, quote or dash) and no wording or head noun among them; (3) it is the only head noun, which (1) and (2) give. Read from the nearest figure or barrier before the figure
// (a noun before another count is that count's) once for the figure after it: linear.
// The classes a far noun may speak for: the counts of an overdue, open or pending kind (the kinds a head noun tells apart, `SUBJECT_KINDS`); a count of other currencies is of no kind of invoice or obligation (the Codex review of #12025).
const FAR_CLASSES: ReadonlySet<SentenceClass> = new Set<SentenceClass>(['open_docs', 'overdue', 'pending']);
const FAR_OPENERS: ReadonlyArray<readonly string[]> = [[], ['ve'], ['rieng'], ['trong'], ['trong', 'cac'], ['cac'], ['tong', 'hop']];
// A period of time after the party ("tháng mười", "tháng này", "quý hai", "tuần trước"): the unit and one word of the closed list, "mười một" and "mười hai" being two (#12015).
const FAR_TIME_UNITS = new Set(['thang', 'quy', 'tuan', 'nam']);
const FAR_TIME_WORDS = new Set(['mot', 'hai', 'ba', 'bon', 'tu', 'nam', 'sau', 'bay', 'tam', 'chin', 'muoi', 'nay', 'truoc', 'ngoai', 'toi']);
// The name of a contract between "theo hợp đồng" and "với": one to eight words that are no wording of the list, no figure and no mark ("theo hợp đồng bơ sáu tháng với Tiệm Bánh Nắng Mai"); a wording, a figure or a mark inside the name reads the sentence as before (#12015).
const FAR_CONTRACT_NAME_WORDS = 8;
const FAR_ADVERBS: ReadonlyArray<readonly string[]> = [['hien', 'tai'], ['tinh', 'den', 'nay'], ['den', 'nay'], ['hien']];
// The kind of a party written in front of its name ("Khách sạn Biển Xanh", "Công ty Bột Sạch"): part of the party name, a closed list.
const FAR_PARTY_KINDS: ReadonlyArray<readonly string[]> = [['khach', 'san'], ['cong', 'ty'], ['cua', 'hang'], ['nha', 'hang'], ['doanh', 'nghiep'], ['khach', 'hang'], ['nha', 'cung', 'cap'], ['tiem'], ['chi', 'nhanh']];
const FAR_WORDS = new Set(['cua', 'co', 'con']);
// (#12080) The state words that are written in capitals ("Hóa đơn ĐÃ GỬI ĐỦ còn 1 quá hạn.", "HOÀN TẤT", "PAID"). Such a word is no part of a party name, so RIGHT AFTER the head noun (when no explicit party marker follows before the figure) it ends the far noun instead of counting as a capitalised party word (after an adverb or anything else it is read as before). A closed list, compared on the WRITTEN form with its marks ("ĐÃ" is a state, "ĐÀ" of "ĐÀ NẴNG" is a name; "HỦY"/"HUỶ" is a state, "HUY" is a name), and "THANH" and "HOÀN" count only in the pairs "THANH TOÁN" and "HOÀN TẤT" (a name can hold "THANH" or "HOÀN"). Any other word in capitals ("FPT", "VNPT", "ACB") is a party name as before, so "Nghĩa vụ của FPT hiện có 2 quá hạn." still reads its far noun. Only the word right after the head noun is read that way, and only when no party marker ("của", a party kind, or "theo hợp đồng") follows before the figure, so "của HUY HOÀNG", "Tiệm Bánh OK", and "Nghĩa vụ THANH TOÁN của Khách sạn Biển Xanh hiện có 2 quá hạn." still read their far noun.
const SINGLE_STATE_CAPS: ReadonlySet<string> = new Set(['ĐÃ', 'GỬI', 'ĐỦ', 'XONG', 'KÝ', 'KÍ', 'DUYỆT', 'CHỜ', 'HẾT', 'HỦY', 'HUỶ', 'NHẬN', 'PAID', 'DONE', 'OK', 'SENT', 'VOID']);
function hasPartyMarkerAfter(tokens: readonly Token[], from: number, to: number): boolean {
  for (let j = from; j < to; j += 1) {
    if (tokens[j]!.text === 'cua' || FAR_PARTY_KINDS.some((words) => wordsAt(tokens, j, words)) || (tokens[j]!.text === 'theo' && wordsAt(tokens, j, ['theo', 'hop', 'dong']))) return true;
  }
  return false;
}
// The words that may follow "còn" as its verb in the stretch ("còn có", "còn tới", "còn đến").
const FAR_CON_NEXT: ReadonlySet<string> = new Set(['co', 'toi', 'den']);
const FAR_CON_PAIRS: ReadonlyArray<readonly string[]> = [['con', 'co'], ['con', 'toi'], ['con', 'den']];
function wordsAt(tokens: readonly Token[], at: number, words: readonly string[]): boolean {
  return words.every((word, k) => tokens[at + k] !== undefined && !tokens[at + k]!.figure && tokens[at + k]!.text === word);
}
/** The index after the "với" that closes the name of a contract whose name starts at `at`, -1 when no name of one to eight words (no wording, figure or mark) is closed by "với" before the figure `i`. At most eight words are walked: constant per figure. */
function contractNameEnd(tokens: readonly Token[], at: number, i: number): number {
  let k = at;
  while (k < i && k - at < FAR_CONTRACT_NAME_WORDS && !tokens[k]!.figure && !tokens[k]!.barrier && tokens[k]!.text !== 'voi' && phraseAt(tokens, k, true) === null) k += 1;
  return k < i && k > at && tokens[k]!.text === 'voi' ? k + 1 : -1;
}
function farSubjectsBefore(tokens: readonly Token[], text: string, i: number): Subject[] {
  let start = 0;
  for (let k = i - 1; k >= 0; k -= 1) {
    // "còn" right before the figure is the verb of the count ("hiện còn 2 quá hạn"), not a conjunction that opens another count.
    // "còn có" and "còn tới" right before the figure ("Nghĩa vụ của Tiệm Bánh còn có 2 quá hạn."): the verb is "còn" and the word after it, not a conjunction that opens another count. Anywhere else in the stretch "còn có" may mean "and also" ("... còn có Tiệm Bánh Nắng Mai có 1 ..."), so it stays a barrier there (#12080).
    if (tokens[k]!.figure || (tokens[k]!.barrier && !(k === i - 1 && tokens[k]!.text === 'con') && !(tokens[k]!.text === 'con' && k + 2 === i && FAR_CON_NEXT.has(tokens[k + 1]?.text ?? '')))) {
      start = k + 1;
      break;
    }
  }
  // (1) the first content word, after one opener.
  let at = -1;
  for (const opener of FAR_OPENERS) if (wordsAt(tokens, start, opener) && start + opener.length < i && phraseAt(tokens, start + opener.length) !== null) at = start + opener.length;
  if (at < 0) return [];
  const hit = phraseAt(tokens, at) as { length: number };
  const phrase = tokens.slice(at, at + hit.length).map((t) => t.text).join(' ');
  if (!NOUNS.has(phrase)) return [];
  // (2) only blanks between two words of the stretch, and only words of the closed list.
  for (let k = start; k < i; k += 1) if (!/^\s*$/u.test(text.slice(tokens[k]!.end, tokens[k + 1]!.start))) return [];
  for (let k = at + hit.length; k < i; ) {
    const token = tokens[k]!;
    const adverb = FAR_ADVERBS.find((words) => wordsAt(tokens, k, words));
    const kind = FAR_PARTY_KINDS.find((words) => wordsAt(tokens, k, words));
    const verb = FAR_CON_PAIRS.find((words) => wordsAt(tokens, k, words));
    if (adverb !== undefined) k += adverb.length;
    else if (FAR_TIME_UNITS.has(token.text) && k + 1 < i && FAR_TIME_WORDS.has(tokens[k + 1]!.text)) k += (tokens[k + 1]!.text === 'muoi' && k + 2 < i && (tokens[k + 2]!.text === 'mot' || tokens[k + 2]!.text === 'hai') ? 3 : 2);
    else if (token.text === 'theo' && wordsAt(tokens, k, ['theo', 'hop', 'dong'])) {
      const end = contractNameEnd(tokens, k + 3, i);
      if (end < 0) return [];
      k = end;
    }
    else if (verb !== undefined) k += verb.length;
    else if (kind !== undefined) k += kind.length;
    else if (FAR_WORDS.has(token.text)) k += 1;
    else if (/^\p{Lu}/u.test(text.slice(token.start, token.end)) && phraseAt(tokens, k) === null) {
      // A state word in capitals is no party word: the far noun is not read through it (the clause is read as before the far noun), ONLY for the word RIGHT AFTER the head noun and ONLY when no explicit party marker ("của", a party kind, or "theo hợp đồng") follows before the figure. After "của", a party kind, an adverb or another party word it stays part of the name ("Nghĩa vụ của DONE ...", "Nghĩa vụ của Công ty TNHH HUY HOÀNG ..."), and when a party follows the state word ("Nghĩa vụ THANH TOÁN của Khách sạn Biển Xanh hiện có 2 quá hạn.", "Nghĩa vụ ĐÃ DUYỆT của Khách sạn Biển Xanh còn 2 quá hạn.") the far noun stays bound to that party.
      if (k === at + hit.length) {
        const written = text.slice(token.start, token.end);
        const nextWritten = k + 1 < i ? text.slice(tokens[k + 1]!.start, tokens[k + 1]!.end) : '';
        const stateCaps = SINGLE_STATE_CAPS.has(written) || (written === 'THANH' && nextWritten === 'TOÁN') || (written === 'HOÀN' && nextWritten === 'TẤT');
        if (stateCaps && !hasPartyMarkerAfter(tokens, k + 1, i)) return [];
      }
      k += 1;
    }
    else return [];
  }
  return [SUBJECT_OF_NOUN[phrase] as Subject];
}

const BARE_LEADS = new Set(['ve', 'cac', 'trong', 'rieng', 'tong', 'hop']);
// (#12080) A mark glued to the nouns of the list that can carry a state: a symbol (a check mark, a cross, an arrow, a currency sign) or a bullet ("Hóa đơn ✓ và nghĩa vụ ..."). The marks are no token, so the list skipped them and read the clause as bare nouns; with such a mark it is no bare list and the far noun after "và" is read as it is after any other clause. The separators of a real list ("/", "-", a dash with blanks, "&", brackets, a comma) are left as they were, and so is "+" (a symbol, let through on purpose). "!", "?", "." and the ellipsis never reach this function: the clauses are cut at them (measured: adding them changes no verdict).
// (The full-width plus \uFF0B is let through too, as a guard only: the sentence is NFKC-folded before its clauses reach this function, so it arrives as "+".)
const LIST_MARK = /(?![+\uFF0B])[\p{S}\u2022]/u;
/** A clause that is a BARE list of head nouns and nothing else ("Nghĩa vụ", "Về hóa đơn", "Công nợ"): at least one head noun, no figure, no verb or state word, no name. Only after such a clause may "và" go on with more nouns of the same count ("Nghĩa vụ và hóa đơn của Tiệm Bánh Nắng Mai hiện có 1 quá hạn."), so only then is the far noun left unread in the clause after it (#12080). Linear in the clause. */
export function bareNounList(clause: string): boolean {
  if (LIST_MARK.test(clause)) return false;
  const tokens = tokensOf(clause);
  let nouns = 0;
  for (let k = 0; k < tokens.length; ) {
    const token = tokens[k]!;
    if (token.figure) return false;
    const phrase = phraseAt(tokens, k, true);
    // Only a head noun itself is a noun here (`NOUNS`, the soft ones included): a state, a signing or a label wording ("đã ký", "quá hạn", "tổng", "người ký") is a wording of the list too, but it is no head noun, so the clause that holds it is no bare list of nouns.
    if (phrase !== null && NOUNS.has(tokens.slice(k, k + phrase.length).map((word) => word.text).join(' '))) {
      nouns += 1;
      k += phrase.length;
    } else if (nouns === 0 && BARE_LEADS.has(token.text)) k += 1;
    else return false;
  }
  return nouns > 0;
}

/** The counts of one clause of a sentence (dates already taken out), each with every class its wordings give it, ['unknown'] when no wording is on the list. `clauseWithDays`: the same clause with its dates in place, the only text a title quote is compared with (the title as typed keeps its dates, so a date is never taken out of one side only). `restEmpty`: no other clause follows it in the sentence (see `plainNounWindow`). Linear in the clause. */
export function sentenceCountsOf(clause: string, restEmpty = false, quotes: readonly string[] = [], clauseWithDays: string = clause, noSoft = false, noFar = false): SentenceCount[] {
  const text = safeNormalize(clause, 'NFKC');
  const tokens = tokensOf(clause);
  const out: SentenceCount[] = [];
  const taken = new Set<number>();
  tokens.forEach((token, i) => {
    if (!token.count || taken.has(i)) return;
    // "A trên B", "A of B", "A out of B", "A trên tổng B": the first is read against the label, the second is the total.
    for (const connector of FRACTION_CONNECTORS) {
      const next = i + 1 + connector.length;
      if (connector.every((word, k) => tokens[i + 1 + k] !== undefined && !tokens[i + 1 + k]!.figure && !tokens[i + 1 + k]!.barrier && tokens[i + 1 + k]!.text === word) && tokens[next]?.count === true) {
        const found = around(tokens, i, next + 1, false, false, false, noSoft);
        const classes = found.classes;
        const family = (cls: SentenceClass): boolean => cls === 'signed' || cls === 'all_signed' || cls === 'signers' || cls === 'signing';
        const pair = classes.some(family);
        const others = classes.filter((cls) => !family(cls));
        // The head nouns of the window say what the pair counts: "1 trên 2 nghĩa vụ đã ký" is a pair of obligations, not of signers, so both numbers keep them (and the fact is asked to count that kind of thing).
        const subjects = pair ? found.subjects : [];
        const failClosed = classes.includes('blocked');
        out.push({ value: noZeros(token.text), classes: failClosed ? ['blocked'] : pair ? ['signed', ...others] : ['unknown'], subjects });
        out.push({ value: noZeros(tokens[next]!.text), classes: failClosed ? ['blocked'] : pair ? ['signers', ...others] : ['unknown'], subjects });
        taken.add(next);
        return;
      }
    }
    // The raw text from the end of the figure to the end of the clause holds only letters, blanks and one trailing "." or "!" (a symbol makes no token: "quá hạn ✗" is no plain window; a question is no claim).
    const plainText = restEmpty && /^[\p{L}\p{M}\s]*[.!]?\s*$/u.test(text.slice(tokens[i]!.end));
    const found = around(tokens, i, i + 1, true, false, plainText, noSoft);
    const unlisted = found.classes.length === 0;
    // A count of a listed class of documents with no head noun in its window takes the head noun that stands earlier in its clause (never a count of signers, a count of people or a reading that fails closed).
    const far = !unlisted && !noFar && found.subjects.length === 0 && found.classes.every((cls) => FAR_CLASSES.has(cls)) && !peopleWordAfterFigure(tokens, i + 1) ? farSubjectsBefore(tokens, text, i) : [];
    out.push({ value: noZeros(token.text), classes: unlisted ? ['unknown'] : found.classes, subjects: far.length > 0 ? far : found.subjects, ...(unlisted && peopleWordAfterFigure(tokens, i + 1) && !(afterTitleHead(tokens, i) && quotesTitle(clauseWithDays, quotes)) ? { people: true as const } : {}) });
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

/**
 * Whether a clause writes a count in WORDS right before "công nợ" or "chứng từ" ("hai công nợ quá hạn", "cả ba chứng từ mở"). Those two nouns are read as head nouns only after a count written as a digit (see `SOFT_NOUNS`), so the clause
 * is read as on dev: `noSoft` of `sentenceCountsOf`. Linear.
 */
export function spokenBeforeSoftNoun(clause: string): boolean {
  const tokens = tokensOf(clause);
  for (let k = 0; k + 2 < tokens.length; k += 1) {
    const word = tokens[k]!;
    // The words `spokenCountsAsDigits` reads as a count: a digit word as spelled, and "mười" (10, also in "mười hai").
    if (word.figure || word.barrier || !((DIGIT_WORDS[word.text] !== undefined && spelledAsDigitWord(word)) || word.raw === 'mười')) continue;
    const first = tokens[k + 1]!;
    const second = tokens[k + 2]!;
    if (first.figure || first.barrier || second.figure || second.barrier) continue;
    if (SOFT_NOUNS.has(`${first.text} ${second.text}`)) return true;
  }
  return false;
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
  blocked: [],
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
      // A reading that fails closed is dropped whenever the fact writes the count at all, and never through a count that a title or a name writes (the Codex review of #11401).
      if (cls === 'blocked') return false;
      // A count of no wording of the list that a head noun of a later clause gives a kind of fact ("2 khoản, đều là nghĩa vụ"; "2 khoản nhưng hóa đơn") says nothing the fact can hold: dropped (fail closed), never through a number
      // that a name or a title writes, and never as a count of that kind either.
      if (cls === 'unknown' && count.subjects.length > 0) return false;
      // A count of people with no wording of the list ("Có 2 người sẽ ký") is held by no number that the fact writes, a title or a name included: "Hợp đồng 2 bên" does not make it true (#11547).
      if (cls === 'unknown' && count.people === true) return held === undefined && !fact.free.has(count.value);
      if (cls === 'unknown') return held === undefined || fact.free.has(count.value);
      // "All of them signed" needs a fact whose signed count is its total, both written with this value ("signed: 2 of 2").
      // A head noun of the count ("Cả 2 nghĩa vụ đã ký") counts something else than the people who signed.
      if (cls === 'all_signed') return held !== undefined && held.has('signed') && held.has('signers') && count.subjects.length === 0;
      // The head noun narrows: of the counts the class could be, only those of the kind of fact the noun counts.
      return held !== undefined && COMPATIBLE[cls].some((fc) => held.has(fc) && count.subjects.every((subject) => SUBJECT_KINDS[subject].has(fc)));
    });
  });
}
