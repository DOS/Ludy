// SPDX-License-Identifier: AGPL-3.0-only
// Pairs figures and dates in a meeting brief or digest sentence with the cited fact that owns them (#7308).
// A whole-sentence set check lets a sentence citing two deals put deal A's amount or closing date under deal B
// because both figures appear somewhere in the cited set. This module checks each clause against the cited facts:
//   - Every figure and date in the sentence must still appear in the cited set (preserving the existing grounding rule).
//   - Every figure and date in one clause must belong to at least one common cited fact (no mixing deal A's amount with
//     deal B's date in the same clause), and must not swap two amounts within that fact (via amountPairingGuard).
//   - When several cited facts hold figures or dates, a clause whose subject tokens clearly match one fact must hold
//     figures/dates from that fact; a comma-separated continuation clause without its own subject inherits the active
//     fact when it supplies the complementary kind (a date after a figure, or a figure after a date).
import { amountPairingGuard } from './amount-pairing.ts';
import { figuresIn, sameFigure, type Figure } from './meeting-ask.ts';
import * as base from './brief-count-labels-base.ts';
import { bareNounList, countsAgreeWith, eSignTail, isContractClause, labelledFactOfTyped, withoutTypedPieces, orphanClassesOf, orphanSubjectsOf, sentenceCountsOf, spokenBeforeSoftNoun, spokenCountsAsDigits, typedTitlesOf, type LabelledFact, type SentenceCount } from './brief-count-labels.ts';
import { safeNormalize } from '../mark-run-cap.ts';

// A date as people write it: "2026-12-01", "01/12/2026" or "1/12" (day first, as Vietnamese write it; the year may be left out).
const DATE = /(?<![\d./-])(?:\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{1,2}\/\d{1,2})(?![\d/]|-\d)/gu;

export interface Day {
  y: number | null;
  m: number;
  d: number;
}

export function daysIn(text: string): Day[] {
  return [...text.matchAll(DATE)].map((hit) => {
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(hit[0]);
    if (iso) return { y: Number(iso[1]), m: Number(iso[2]), d: Number(iso[3]) };
    const [d = 0, m = 0, y] = hit[0].split('/').map(Number);
    return { y: y === undefined ? null : y < 100 ? 2000 + y : y, m, d };
  });
}

export const withoutDays = (text: string): string => text.replace(DATE, ' ');

export const sameDay = (claimed: Day, held: Day): boolean =>
  held.m === claimed.m && held.d === claimed.d && (claimed.y === null || held.y === null || held.y === claimed.y);

// Each figure of a clause needs a figure of its own in the fact (#9392): "2 trên 2 người đã ký" is not "signed: 1 of 2", whose only 2 is the second figure of the fact, although every figure of the clause is written
// somewhere in it. A figure the clause writes twice must be written twice. Each text's figures are counted once into a map from the figure to its count (a decision or a note has no length limit), so the check is
// linear in the figures of the clause and of the fact, never a rescan of the fact's figures for every figure of the clause.
const figureKey = (figure: Figure): string => `${figure.digits}|${figure.separators}`;
function countFigures(figures: readonly Figure[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const figure of figures) {
    const key = figureKey(figure);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

const TOKEN = /(?<![\p{L}\p{N}])\p{L}(?:[\p{L}\p{N}]|-(?=[\p{L}\p{N}]))*/gu;
const CLAUSE_SEP = /([;\n]|[.!?,](?=\s|$)|\s(?:và|and)\s)/giu;
const MAX_CLAUSES = 400;

const SKIP = new Set([
  // Currencies and scales.
  'triệu', 'trieu', 'nghìn', 'ngàn', 'nghin', 'tỷ', 'tỉ', 'trăm', 'tr', 'đồng', 'dong', 'vnd', 'usd', 'eur', 'đô', 'la',
  'million', 'billion', 'thousand', 'hundred', 'trillion', 'bn',
  // Function words (Vietnamese and English).
  'và', 'là', 'của', 'cho', 'với', 'các', 'những', 'một', 'được', 'đã', 'sẽ', 'có', 'không', 'về', 'tại', 'trong', 'trên',
  'theo', 'này', 'đó', 'từ', 'đến', 'tới', 'trước', 'sau',
  'the', 'and', 'for', 'with', 'that', 'this', 'are', 'was', 'will', 'has', 'have', 'from', 'about', 'of', 'in', 'to', 'do',
  'as', 'not', 'yet', 'or', 'by', 'on', 'at',
  // Generic money, date, and brief framing words.
  'giá', 'trị', 'tổng', 'tiền', 'mức', 'khoản', 'số', 'ngày', 'tháng', 'năm', 'hạn', 'chốt', 'dự', 'kiến', 'cơ', 'hội',
  'việc', 'buổi', 'họp', 'mới',
  'open', 'deal', 'item', 'decision', 'last', 'meeting', 'stage', 'amount', 'expected', 'close', 'due', 'status', 'owner',
  'accepted', 'task', 'given', 'anyone', 'supplier', 'payable', 'recent', 'bill', 'bills', 'customer', 'receivable', 'sales',
  'invoice', 'invoices', 'number', 'date', 'issued', 'total', 'paid', 'unpaid', 'overdue', 'since', 'oldest', 'esign',
  'contract', 'confirmed', 'obligation', 'value', 'expires', 'renewal', 'notice', 'auto-renew', 'pending', 'signed',
  'completed', 'progress', 'other', 'currency', 'currencies',
]);

function subjectTokens(noDaysText: string): Map<string, number> {
  const normalized = safeNormalize(noDaysText, 'NFKC');
  const out = new Map<string, number>();
  let prevWord: string | null = null;
  let prevEnd = 0;

  for (const m of normalized.matchAll(TOKEN)) {
    const raw = m[0];
    const lower = raw.toLowerCase();
    const start = m.index;
    const end = start + raw.length;
    const len = [...lower].length;
    const adjacent = prevWord !== null && /^\s+$/u.test(normalized.slice(prevEnd, start));

    if (len === 1) {
      if (adjacent && prevWord !== null) {
        const bigram = `${prevWord} ${lower}`;
        out.set(bigram, Math.max(out.get(bigram) ?? 0, 2));
      }
      prevWord = null;
    } else if (SKIP.has(lower)) {
      prevWord = null;
    } else {
      const weight = /\d/.test(raw) || (raw === raw.toUpperCase() && /^[A-Z]{2,}$/.test(raw)) ? 2 : 1;
      out.set(lower, Math.max(out.get(lower) ?? 0, weight));
      prevWord = lower;
      prevEnd = end;
    }
  }
  return out;
}

interface FactInfo {
  noDays: string;
  days: Day[];
  figures: Figure[];
  figureCounts: Map<string, number>;
  tokens: Map<string, number>;
  swapped: (text: string) => boolean;
}

function hasAtMostOneDistinctiveToken(leader: FactInfo, others: readonly FactInfo[]): boolean {
  let distinctive = 0;
  for (const tok of leader.tokens.keys()) {
    if (!others.some((o) => o.tokens.has(tok))) {
      distinctive += 1;
      if (distinctive > 1) return false;
    }
  }
  return true;
}

/**
 * Whether every date and figure in a brief or digest sentence is grounded in the cited facts and paired with the
 * cited fact that owns it.
 *
 * The figure rules proper (`figuresPaired`, unchanged since before #9403) read the sentence AS WRITTEN. The count labels (#9403) are a second pass that can only drop more: it reads a rewrite of the sentence (counts in words as
 * digits) and the labelled facts, and never feeds the rewrite to the figure rules, whose subject words and clauses would change with it. `typedPieces` (one list for each cited text, as `BriefLine.typed` gives it) are the
 * pieces of a fact a person typed: the count labels of a fact are read from the words code wrote around them only (#11333).
 */
export function briefFiguresPaired(sentenceText: string, citedTexts: readonly string[], typedPieces?: ReadonlyArray<readonly string[] | undefined>, kinds?: ReadonlyArray<string | undefined>): boolean {
  // An exact shape bound to ONE cited eSign line (#11571, #11539): a count of the people who have not signed is no figure of the line (it is total minus signed), so the shape is judged before the figure pairing; it holds no
  // amount or date for that pairing to check, only counts in the exact words below.
  if (honestSigningCounts(sentenceText, citedTexts, kinds)) return true;
  // The count of the open invoices that are not overdue (#11848) is no figure of the receivable line either (it is N - M): the same, judged before the figures are paired.
  if (honestNotOverdue(sentenceText, citedTexts, typedPieces, kinds)) return true;
  // (#11884) The other readings below must not keep a count of the brief's code that no shape proved over a line that does not write it: see `unprovenClaimDrops`. The fact totals are proved by their own shape, judged here too.
  if (kinds !== undefined && !honestFactTotal(sentenceText, citedTexts, typedPieces, kinds) && unprovenClaimDrops(sentenceText, citedTexts, typedPieces, kinds)) return false;
  // (#11892) The generic wordings of `honestShape` are bound to the kind of line they are about, as the claims above are.
  if (kinds !== undefined && genericClaimDrops(sentenceText, citedTexts, typedPieces, kinds)) return false;
  if (!figuresPaired(sentenceText, citedTexts)) return false;
  // An exact shape bound to ONE cited receivable (#11571): it carries its own binding to the fact and reads the count from the words code wrote, so it does not need the reading of the count labels.
  if (honestFactTotal(sentenceText, citedTexts, typedPieces, kinds)) return true;
  if (!countLabelsAgree(sentenceText, citedTexts, typedPieces, kinds === undefined)) return false;
  // The readings of #11388 may keep, beyond what the count-label reader of dev keeps, only the exact shapes of `honestShape`; everywhere else the verdict is also the one of dev's reader (drops only, by construction).
  return honestShape(sentenceText, citedTexts, kinds) || honestContractClause(sentenceText, citedTexts, kinds) || countLabelsAgreeBase(sentenceText, citedTexts, typedPieces);
}

// (#11852) The shapes below read a count from the words CODE wrote at the end of a fact (a signing tail, an open-invoice total, an obligation count). They are exact for a line `briefLines` built, and wrong for any other text that spells the same words: a
// decision, an item or a human-written line of another feature ("eSign contract: X (sent; signed: 0 of 9)") is no line of the builder, so "Còn 9 người chưa ký." would be kept over a figure nobody computed. So a shape keeps a sentence only for a caller that
// passes the kind of each cited fact (`kinds`: the brief and the digest, whose ports pass the kind the builder gave each line; the other features pass none), and only when the labelled line holds the kind the builder gives the line that opens with its words. An absent or
// unknown kind string keeps nothing (fail closed). Without `kinds` the verdict of a sentence is that of the reader of dev alone, so the change can only drop.
const BUILDER_KIND_OF_LABEL: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Customer receivable(?![\p{L}\p{N}])/u, 'customer_receivable'],
  [/^Supplier payable(?![\p{L}\p{N}])/u, 'supplier_payable'],
  [/^eSign contract(?![\p{L}\p{N}])/u, 'sign_contract'],
  [/^Confirmed obligation(?![\p{L}\p{N}])/u, 'sign_obligation'],
];
// (#11771) Whether a cited text OPENS with the words of a line `briefLines` builds ("Supplier payable for ...", "Confirmed obligation for ..."), read more broadly than `LABELLED_KINDS` reads it, because the answer is a drop: after NFKC, in
// any case, with a lead of blanks, bullets, quotes, brackets, list numbers, dates, hidden characters and marks skipped and any hidden character or run of blanks inside the words ignored. The dates are taken out and the lead is skipped
// over the WHOLE text first (as the reader of dev does, `withoutDays` then `trimStart`: a lead of any length, a date written with a "/" goes first), and only then are the first 160 characters looked at. Every step is a linear scan.
const BUILDER_OPENING_RE = /^(?:customer\s*receivable|supplier\s*payable|esign\s*contract|confirmed\s*obligation)(?![\p{L}\p{N}])/u;
const BUILDER_OPENING_LEAD_RE = /^[\s\p{Cf}\p{Cc}\p{M}\u00a0\u2800\u115f\u1160\u3164\uffa0*>"'`()[\]{}<|#\-\u2022\u00b7\u25aa\u2023\u25e6\u201c\u201d\u2018\u2019\u2013\u2014\d./]+/u;
function opensWithBuilderLabel(text: string): boolean {
  const lead = safeNormalize(withoutDays(text), 'NFKC').replace(BUILDER_OPENING_LEAD_RE, '');
  const head = lead.slice(0, 160).replace(/[\p{Cf}\p{Cc}\u2800\u115f\u1160\u3164\uffa0]/gu, ' ').toLowerCase();
  return BUILDER_OPENING_RE.test(head.replace(/\p{M}/gu, ''));
}
export function builtByBriefLines(citedText: string, kind: string | undefined): boolean {
  if (kind === undefined) return false;
  const text = safeNormalize(citedText, 'NFKC').trimStart();
  const owner = BUILDER_KIND_OF_LABEL.find(([label]) => label.test(text));
  return owner !== undefined && owner[1] === kind;
}

// The shapes of sentence that the readings of #11388 exist for, written out in full: one clause, anchored on the whole normalized sentence, only the tokens named here (no free words, no negator, no other subject, no tail, no
// name before the sentence), and only where EXACTLY ONE labelled fact is cited: with two or more cited facts a number can belong to another fact than the one the sentence is about, and the verdict is dev's alone. A sentence
// of one of these shapes that the reader of #11388 keeps is kept even where the reader of dev drops it; any other sentence needs both. Three shapes: a number, a noun and a listed state ("Còn 1 nghĩa vụ quá hạn."), a state
// with the head noun after it ("Còn 1 quá hạn, là nghĩa vụ.") and a number of people who signed in the spelling "kí" ("Hợp đồng có 1 người đã kí."). The shapes "Nghĩa vụ có cả N người đã ký." and "Tổng N hóa đơn mở." and the optional name before the sentence were taken out ("Tổng N hóa đơn mở." came back as `honestFactTotal`, bound to one receivable, #11571) (they kept false sentences: a sum
// over two facts, a name that is the prefix of another fact's name, a supplier read as a customer, a title with no obligation in it); a new one must bind to a single cited fact, bind a name to the fact that holds N, bind
// "khách" to receivables and require the noun to appear in the title (#11571).
const HONEST_SHAPES: readonly RegExp[] = [
  /^(?:có |còn )?\d{1,4} (?:nghĩa vụ|hóa đơn)(?: (?:quá hạn|chờ xử lý|chờ|mở|chưa trả))?$/u,
  /^(?:có |còn )\d{1,4} (?:quá hạn|chờ xử lý|chờ|mở|chưa trả)(?:, | nhưng )(?:đều )?là (?:nghĩa vụ|hóa đơn)$/u,
  // The signing shape, in the one spelling that dev's reader does not read: "kí" (#11487). "ký" keeps dev's reading.
  /^(?:hợp đồng )?(?:có |còn )?\d{1,4} (?:người|bên) đã kí(?: xong| rồi)?$/u,
];
export function honestShape(sentenceText: string, citedTexts: readonly string[], kinds?: ReadonlyArray<string | undefined>): boolean {
  // The labelled facts are counted by the reader's own predicate (the one that gives a text its labels), not by a pattern of the kind: a text the reader labels always counts.
  const labelled = citedTexts.flatMap((cited, at) => (base.labelledFactOf(withoutDays(cited)) !== null ? [at] : []));
  if (labelled.length !== 1 || !builtByBriefLines(citedTexts[labelled[0]!]!, kinds?.[labelled[0]!])) return false;
  const text = safeNormalize(sentenceText, 'NFC').trim().toLowerCase().replace(/[.!?]+$/u, '').replace(/\s+/gu, ' ');
  return HONEST_SHAPES.some((shape) => shape.test(text));
}

// The totals of #11571, one family for each kind of fact that holds a count of documents: a customer receivable ("Tổng N hóa đơn mở." and "Khách có|còn tổng N hóa đơn mở.", `briefLines`: "Customer receivable[ for <name>]:
// <totals>[; +K other currencies]; N open invoices[; ...]") and a supplier payable ("Tổng N hóa đơn chưa trả." and "Nhà cung cấp có|còn [tổng] N hóa đơn chưa trả.", "Supplier payable[ for <name>]: <totals>[; +K other currencies];
// N unpaid bills[; since <date>]"). Both spellings of "hóa"/"hoá" are read, and the STATE word is required: a bare "Tổng N hóa đơn" may be read as all invoices, paid ones included, which the brief does not know. The sentence
// is for EXACTLY ONE cited labelled fact, and it is a fact of the kind the shape names ("khách" binds to a customer receivable only, "nhà cung cấp" to a supplier payable only; an eSign line or an obligation never holds either).
// The sentence has no name (a name prefix is the business of a later shape), and N is read from the words code wrote: the name is taken out first when its typed piece is passed, and without the piece a name with a figure or
// a separator in it is no fact of this shape (fail closed), so no name can write the count. The count label must also be the LAST one: what follows it is only the parts code writes after it
// (never another label or totals), so a name that spells totals and a label ("X: 5 VND; 3 open invoices; Y") is followed by the real label and the line is no fact of this shape (review of #11811).
const FACT_TOTALS: ReadonlyArray<{ readonly sentence: RegExp; readonly line: RegExp }> = [
  {
    sentence: /^(?:khách (?:có|còn) )?tổng (?<n>\d{1,4}) h(?:óa|oá) đơn mở$/u,
    line: /^Customer receivable(?: for\s*[^:;()\d]{0,100})?: [^;]*(?:; \+\d{1,4} other currenc(?:y|ies))?; (?<n>\d{1,4}) open invoices?(?:; (?:\d{1,4} overdue|overdue: [^;]*|oldest overdue due: [^;]*|last paid: [^;]*))*$/u,
  },
  {
    sentence: /^(?:nhà cung cấp (?:có|còn) (?:tổng )?|tổng )(?<n>\d{1,4}) h(?:óa|oá) đơn chưa (?:trả|thanh toán)$/u,
    line: /^Supplier payable(?: for\s*[^:;()\d]{0,100})?: [^;]*(?:; \+\d{1,4} other currenc(?:y|ies))?; (?<n>\d{1,4}) unpaid bills?(?:; since [^;]*)?$/u,
  },
];
export function honestFactTotal(sentenceText: string, citedTexts: readonly string[], typedPieces?: ReadonlyArray<readonly string[] | undefined>, kinds?: ReadonlyArray<string | undefined>): boolean {
  if (kinds === undefined) return false;
  // The sentence first (a short text), the cited facts only for a sentence of one of the shapes.
  // Only one closing full stop or exclamation mark, after at most one blank, as #11736 does: a question ("?", "?!") makes no claim and is no sentence of a shape.
  const text = safeNormalize(sentenceText, 'NFC').trim().toLowerCase().replace(/\s+/gu, ' ').replace(/ ?[.!]?$/u, '');
  let n = '';
  const shape = FACT_TOTALS.find(({ sentence }) => {
    const found = sentence.exec(text);
    if (found === null) return false;
    n = found.groups!.n!;
    return true;
  });
  if (shape === undefined) return false;
  const labelled = citedTexts.map((cited, at) => ({ cited, at })).filter(({ cited }) => base.labelledFactOf(withoutDays(cited)) !== null);
  if (labelled.length !== 1) return false;
  const { cited, at } = labelled[0]!;
  if (!builtByBriefLines(cited, kinds[at])) return false;
  const pieces = typedPieces?.[at];
  let line = cited;
  if (pieces !== undefined && pieces.length > 0) {
    const taken = withoutTypedPieces(cited, pieces);
    if (taken === null) return false;
    line = taken.text;
  }
  const held = shape.line.exec(safeNormalize(withoutDays(line), 'NFKC'));
  return held !== null && String(Number(held.groups!.n)) === String(Number(n));
}

// The invoices that are not overdue (#11848). The receivable line of the builder writes "N open invoice(s)" and, only when M > 0, "; M overdue" (`briefLines`): both counts come from one customer, one set of invoices and one clock, in every currency (the
// currencies only enter the totals; `customer-brief-summary.ts`: `openCount += customer.receivable.open.length`, `overdueCount += customer.overdue.length`, and `overdueOf` keeps the open invoices with `daysOverdue >= 1`), so 0 <= M <= N and N - M is the
// number of open invoices that are not overdue, due today ones included. A sentence that says K invoices are "chưa quá hạn" / "not overdue" is true iff K = N - M, a count the line does not write (like the signing counts, it is judged before the figures are
// paired). Where the sentence says "mở" / "open" as well ("K open invoices, not overdue") the K invoices are all the open ones, so it is true iff M = 0 and K = N (true under both readings of the sentence). The compound "M hóa đơn quá hạn, còn lại chưa quá hạn" is true
// iff M is the line's overdue count and some invoice is left. "chưa đến hạn" / "not yet due" is not read: an invoice due today is open, not overdue and not yet due-in-the-future, and the line has no count of those. Each sentence is the whole of an anchored shape (no name, no
// second figure, no other word), for EXACTLY ONE cited labelled line of the builder's kind `customer_receivable` (never a payable, an eSign line or an obligation), read from the words code wrote (the typed name taken out first, as `honestFactTotal` does).
const NOT_OVERDUE_SHAPES: ReadonlyArray<{ readonly shape: RegExp; readonly rule: 'rest' | 'all_open' | 'overdue_then_rest' }> = [
  { shape: /^(?:còn|có) (?<k>\d{1,4}) h(?:óa|oá) đơn chưa quá hạn$/u, rule: 'rest' },
  { shape: /^(?<k>\d{1,4}) invoices? not overdue$/u, rule: 'rest' },
  { shape: /^(?:còn|có) (?<k>\d{1,4}) h(?:óa|oá) đơn mở(?:, | )chưa quá hạn$/u, rule: 'all_open' },
  { shape: /^(?<k>\d{1,4}) open invoices?, not overdue$/u, rule: 'all_open' },
  { shape: /^có (?<k>\d{1,4}) h(?:óa|oá) đơn quá hạn, còn lại chưa quá hạn$/u, rule: 'overdue_then_rest' },
];
// The line `briefLines` writes for a receivable, in its order: the totals, the other currencies, N open invoices, M overdue (only when M > 0), the overdue totals, the oldest overdue day, the last paid day.
const RECEIVABLE_COUNTS_LINE =
  /^Customer receivable(?: for\s*[^:;()\d]{0,100})?: [^;]*(?:; \+\d{1,4} other currenc(?:y|ies))?; (?<n>\d{1,4}) open invoices?(?:; (?<m>\d{1,4}) overdue)?(?:; overdue: [^;]*)?(?:; oldest overdue due: [^;]*)?(?:; last paid: [^;]*)?$/u;
/**
 * The not-overdue sentence of the shapes above for its ONE cited receivable line, or null: the index (in `citedTexts`) of the line and the count of open invoices that are not overdue, N - M, which a sentence of the first, second and third
 * kind writes and the line does not (null for the compound, whose only figure is the line's own overdue count). Needs the kind of each cited fact: a line that is no `customer_receivable` of the builder keeps nothing.
 */
export function receivableNotOverdueOf(
  sentenceText: string,
  citedTexts: readonly string[],
  typedPieces?: ReadonlyArray<readonly string[] | undefined>,
  kinds?: ReadonlyArray<string | undefined>,
): { at: number; notOverdue: string | null } | null {
  if (kinds === undefined) return null;
  const text = safeNormalize(sentenceText, 'NFC').trim().toLowerCase().replace(/\s+/gu, ' ').replace(/ ?[.!]?$/u, '');
  let rule: 'rest' | 'all_open' | 'overdue_then_rest' | null = null;
  let k = '';
  for (const candidate of NOT_OVERDUE_SHAPES) {
    const found = candidate.shape.exec(text);
    if (found !== null) {
      rule = candidate.rule;
      k = found.groups!.k!;
      break;
    }
  }
  if (rule === null) return null;
  const labelled = citedTexts.map((cited, at) => ({ cited, at })).filter(({ cited }) => base.labelledFactOf(withoutDays(cited)) !== null);
  if (labelled.length !== 1) return null;
  const { cited, at } = labelled[0]!;
  if (kinds[at] !== 'customer_receivable' || !builtByBriefLines(cited, kinds[at])) return null;
  const pieces = typedPieces?.[at];
  let line = cited;
  if (pieces !== undefined && pieces.length > 0) {
    const taken = withoutTypedPieces(cited, pieces);
    if (taken === null) return null;
    line = taken.text;
  }
  const held = RECEIVABLE_COUNTS_LINE.exec(safeNormalize(withoutDays(line), 'NFKC'));
  if (held === null) return null;
  const open = Number(held.groups!.n);
  const overdue = held.groups!.m === undefined ? 0 : Number(held.groups!.m);
  const claimed = Number(k);
  // The builder writes "; M overdue" only for M > 0, and 0 <= M <= N: a line that says otherwise is no line of the builder.
  if (held.groups!.m !== undefined && (overdue < 1 || overdue > open)) return null;
  const rest = open - overdue;
  if (rule === 'rest') return claimed >= 1 && claimed === rest ? { at, notOverdue: String(rest) } : null;
  if (rule === 'all_open') return overdue === 0 && claimed === open ? { at, notOverdue: String(rest) } : null;
  return overdue >= 1 && claimed === overdue && rest >= 1 ? { at, notOverdue: null } : null;
}
export const honestNotOverdue = (sentenceText: string, citedTexts: readonly string[], typedPieces?: ReadonlyArray<readonly string[] | undefined>, kinds?: ReadonlyArray<string | undefined>): boolean =>
  receivableNotOverdueOf(sentenceText, citedTexts, typedPieces, kinds) !== null;

// (#11884) A sentence that is exactly one of the code-count wordings (the not-overdue counts, the fact totals, the signing counts) CLAIMS a count the brief's code computes. The shapes above keep it only when the one labelled line of its kind
// proves it. The count-label reader of dev (`countLabelsAgree`) reads a count only against the labelled lines: with no labelled line cited it reads nothing, and a figure held only by an UNLABELLED cited line (a decision "giữ hợp đồng 2 năm, 2 triệu",
// an invoice number "5 open invoices") is not judged against the labelled counts, so the same wording was kept over a count no line of the builder gives. On the brief path (`kinds` known) such a claim that no shape proves is therefore dropped, with two cases kept as
// dev has them: (a) no labelled line of the wording's own kind is cited AND (b) the sentence is an exact normalised quote of a cited unlabelled line (a person wrote those words, the sentence repeats them: the reader of dev decides). A claim that contradicts a cited
// labelled line of its own kind always drops. The generic wordings of `honestShape` ("Có 2 hóa đơn mở.") are not claims of this reader: they are bound to the kind of line they are about by `genericClaimDrops` (#11892, below).
// (#11893) What counts as the claim, and as a quote of a person's line, is read a little wider than the exact wordings, and only so as to drop more. (1) A near variant of a claim wording is a claim too: the same words with closing marks ("!!", "..", "…", "?", ";", a full-width
// stop), wrapped in brackets or quotes or after a list mark, with a prefix that only says who or when ("Khách còn…", "Hiện còn…", "Tổng cộng…"), with full-width characters (NFKC) or with a stray combining mark left after composition, and "mở và chưa quá hạn" for "mở, chưa quá hạn". A variant is
// proved or dropped as its plain form is (`CodeCountClaim.reading`); it is never kept by this reader, so a variant that a labelled line proves still goes on to the readers of dev, and one that no labelled line proves is dropped unless it is a quote. A count in words ("hai hóa đơn") is not read.
// (2) A quote is no quote when the cited line puts the words under a negation or a condition (in the clause before them: "Không đúng là còn 2 …", "Nếu còn 2 … thì …", "Công ty khác còn 2 …"), when a consequence word or a question follows them in the same clause
// ("… thì giảm giá", "…?"), or when a combining mark follows them (a letter that is not the last one of its word).
type CodeCountClaim = { readonly kinds: readonly string[]; readonly reading: string };
const CODE_COUNT_CLAIMS: ReadonlyArray<{ readonly sentence: RegExp; readonly kinds: readonly string[] }> = [
  ...NOT_OVERDUE_SHAPES.map(({ shape }) => ({ sentence: shape, kinds: ['customer_receivable'] as readonly string[] })),
  { sentence: FACT_TOTALS[0]!.sentence, kinds: ['customer_receivable'] },
  { sentence: FACT_TOTALS[1]!.sentence, kinds: ['supplier_payable'] },
];
const SIGNING_CLAIM_KINDS: readonly string[] = ['sign_contract'];
const CLAIM_WRAPS: ReadonlyArray<readonly [string, string]> = [['(', ')'], ['[', ']'], ['"', '"'], ['\u201c', '\u201d'], ['\u00ab', '\u00bb'], ["'", "'"]];
const CLAIM_PREFIX = /^(?:hiện tại|hiện nay|hiện|khách|tổng cộng|nhìn chung) /u;
// The sentence with its marks and wrapping taken off (NFKC or NFC, lower case, one blank between words): the words a person would be said to have written.
function peelClaim(text: string, form: 'NFC' | 'NFKC' = 'NFKC'): string {
  let peeled = safeNormalize(text, form).toLowerCase().replace(/\s+/gu, ' ').trim();
  for (let round = 0; round < 8; round += 1) {
    const before = peeled;
    peeled = peeled.replace(/^[\s\-\u2013\u2014*\u2022>\u00b7]+/u, '').replace(/[\s.!?;:\u2026,\u3001\u3002]+$/u, '');
    const wrap = CLAIM_WRAPS.find(([open, close]) => peeled.length >= 2 && peeled.startsWith(open) && peeled.endsWith(close));
    if (wrap !== undefined) peeled = peeled.slice(wrap[0].length, peeled.length - wrap[1].length);
    if (peeled === before) break;
  }
  return peeled;
}
const withAlias = (form: string): string =>
  form.replace(/(h(?:óa|oá) đơn mở) và (chưa quá hạn)$/u, '$1 $2').replace(/(open invoices?),? and (not overdue)$/u, '$1, $2');
// The plain forms a peeled sentence may be read as: without a stray combining mark, "tổng cộng" for "tổng", then without each prefix in turn, each with the alias of the "mở và chưa quá hạn" wording.
function claimReadings(peeled: string): string[] {
  const readings: string[] = [];
  const add = (form: string): void => {
    if (!readings.includes(form)) readings.push(form);
  };
  for (const start of [peeled, peeled.replace(/tổng cộng(?= \d)/gu, 'tổng')]) {
    let form = start.replace(/\p{M}/gu, '');
    for (let depth = 0; depth < 3; depth += 1) {
      add(form);
      add(withAlias(form));
      const next = form.replace(CLAIM_PREFIX, '');
      if (next === form) break;
      form = next;
    }
  }
  return readings;
}
// The quote is compared with both spellings of "hóa"/"hoá" read as one, as the shapes read them (the claim wordings take either).
const foldTone = (text: string): string => text.replace(/o\u00e1/gu, '\u00f3a');
// (#11910) The characters that stand where a blank or nothing stands in a sentence: format characters (a zero width joiner, a soft hyphen, a bidi mark), the filler letters (U+115F, U+1160, U+3164, U+FFA0) and the braille blank U+2800.
// `\s` reads none of them, so "Còn 2 hóa đơn chưa quá hạn\u200d." was no claim wording and kept the verdict of the reader of dev.
const CLAIM_INVISIBLE = /[\p{Cf}\u115f\u1160\u3164\uffa0\u2800]/u;
const CLAIM_INVISIBLE_ALL = new RegExp(CLAIM_INVISIBLE.source, 'gu');
function claimOf(sentenceText: string): CodeCountClaim | null {
  // A claim wording is short: a long text is no claim (and is not read, which bounds the work). The length is that of the text after NFC with its blanks collapsed and trimmed (the reading of dev, `checkSentenceBase`), so padding with any blank cannot hide a claim.
  if (safeNormalize(sentenceText, 'NFC').replace(/\s+/gu, ' ').trim().length > 240) return null;
  const quote = peelClaim(sentenceText);
  if (quote === '') return null;
  for (const reading of claimReadings(quote)) {
    for (const { sentence, kinds } of CODE_COUNT_CLAIMS) if (sentence.test(reading)) return { kinds, reading };
    for (const shape of SIGNING_SHAPES) if (shape.test(reading)) return { kinds: SIGNING_CLAIM_KINDS, reading };
  }
  return null;
}
// The claim a sentence writes, read as it is and, when it holds one of the invisible characters, also with them as nothing and as blanks, each with its own length bound (so padding with them hides nothing): a claim is never kept by this reader, so
// reading more sentences as claims only drops. At most three readings, each linear.
function codeCountClaim(sentenceText: string): CodeCountClaim | null {
  const plain = claimOf(sentenceText);
  if (plain !== null || !CLAIM_INVISIBLE.test(sentenceText)) return plain;
  return claimOf(sentenceText.replace(CLAIM_INVISIBLE_ALL, '')) ?? claimOf(sentenceText.replace(CLAIM_INVISIBLE_ALL, ' '));
}
const claimWord = (alternatives: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}\\p{M}])(?:${alternatives})(?![\\p{L}\\p{N}\\p{M}])`, 'u');
// A word before the quote, in its clause, that makes it a thing said under a negation, a condition, a doubt or of another party; a word after it that makes it the condition of a consequence or a question.
const QUOTE_NEGATED_WORDS =
  "không|chẳng|chả|đừng|chưa chắc|chưa rõ|chưa hẳn|chưa biết|chưa xác nhận|nếu|giả sử|giả như|giả dụ|trừ khi|hễ|miễn là|liệu|khác|sai|nhầm|not|no|never|if|unless|whether|other|wrong|cannot|\\p{L}+n['\u2019]t";
const QUOTE_NEGATED_BEFORE = claimWord(QUOTE_NEGATED_WORDS);
const QUOTE_CONSEQUENCE_WORDS = 'thì|then|hay không|phải không|đúng không|or not';
const QUOTE_CONSEQUENCE_AFTER = claimWord(QUOTE_CONSEQUENCE_WORDS);
// (#11910) The same lists read over the WHOLE clause, once for the line, with a combining mark allowed after the word ("Không\u0301 đúng là còn 2 ...", "thì\u0301": the word of the list with a mark after it is the word, and the plain list above reads whole words with no mark).
// The two lists above stay as they were (a window of CLAUSE_WINDOW characters); the verdict is the one of either, so the whole-clause reading only ever drops more.
const claimWordLoose = (alternatives: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}\\p{M}])(?:${alternatives})(?![\\p{L}\\p{N}])`, 'gu');
const QUOTE_NEGATED_BEFORE_ALL = claimWordLoose(QUOTE_NEGATED_WORDS);
const QUOTE_CONSEQUENCE_AFTER_ALL = claimWordLoose(QUOTE_CONSEQUENCE_WORDS);
// (#11928, #11929) What the Meetings PO decided to add after the honest-loss measurement on real text, narrowed after the review of the first head (realistic honest lines were dropped by the wider forms): a line whose opening clause is NOTHING BUT a negator
// ("Không, còn 2 ...", "Không phải, ...", "Sai: ...", "Ko, ...") with the quote in its second clause, a negation in a bracket that closes right before the quote (or its verb) ("Khách A (không nợ) có 2 ..."), the words that make the quote a tag
// question or a verdict when they END its clause or stand alone as the clause after it ("... không?", "... hay ko", "... chứ?", "..., sai"; "là sai" anywhere after the quote in its clause) and the words that negate it when they are
// ADJACENT to the quote or to its verb ("ko ...", "hông ...", "đâu có 2 ...", "làm gì có 2 ..."). Every one of them only makes a quote not plain (a drop). The wider readings that were measured and left out (a negator anywhere in the earlier
// clauses or the sentence: 7 to 26% of honest lines lost; the list read without tone marks: 4% of the gold lines; a word of the lists in the middle of the clause: "không có tranh chấp", "sai lệch 2%") are not here.
// (#11987) The same lists widened by what the Meetings PO chose after a measurement on the real sets (0 honest loss on prose, the eval transcripts and the gold lines): the colloquial negators "hông", "hem", "hok" and "k" after the quote; the verdicts of several words
// ("sai rồi", "không đúng", "chưa đúng" ending the clause, "là không đúng" anywhere after the quote in its clause, "(không đúng)" as the clause right after); "hổng", "ko phải", "đâu còn", "làm sao có", "đâu mà" and "chưa từng" right before the quote; a particle of
// politeness or of a tag question ("ạ", "nhỉ", "vậy", "nhé", "hả", "anh"), a closing quotation mark and a spaced dash after a word that ends its clause (the word still ends it: "không ạ", "chứ nhỉ", "không »", "không - anh check"); the openers "Sai rồi,", "Không đâu,",
// "Chả phải," and a run of marks between the opener and the quote ("Không!, còn 2 ..."); and a bracket of "ko" or "hông", a square bracket of a negation ("[không]"). A word that is longer than another that opens it (a phrase) stands first, so the regular expression reads the phrase.
const QUOTE_AFTER_ENDING_WORDS = 'là không đúng|sai rồi|không đúng|chưa đúng|hay ko|hay k|không|sai|ko|chứ|hông|hem|hok|k';
const QUOTE_AFTER_ANY_WORDS = 'là sai';
// A name or an initial that ends a clause is no negation: "k" after a number is the unit ("500 k"), and "k", "hông", "hem" and "hok" right after a title or a preposition are a person ("cho anh K", "của khách K", "của anh Hông", "cho chị Hem").
const QUOTE_NAME_LEADS = new Set(['anh', 'chị', 'em', 'ông', 'bà', 'khách', 'của', 'cho', 'gửi', 'bạn']);
const QUOTE_NAME_WORD = /^(?:k|hông|hem|hok)$/u;
const QUOTE_BEFORE_EXTRA_WORDS = 'ko phải|ko|đâu có|làm gì có|đâu còn|làm sao có|đâu mà|chưa từng|hổng|hông';
const QUOTE_AFTER_PARTICLES = 'ạ|nhỉ|vậy|nhé|hả|anh';
const QUOTE_AFTER_ENDING = claimWordLoose(QUOTE_AFTER_ENDING_WORDS);
const QUOTE_AFTER_ANY = claimWordLoose(QUOTE_AFTER_ANY_WORDS);
const QUOTE_BEFORE_EXTRA = claimWordLoose(QUOTE_BEFORE_EXTRA_WORDS);
const QUOTE_AFTER_PARTICLE = claimWordLoose(QUOTE_AFTER_PARTICLES);
const QUOTE_CLOSER = /[\u00bb\u201d\u2019"']/u;
const QUOTE_DASHES = /[-\u2013\u2014]/u;
// The label the builder writes before the words of a person ("Decision of the last meeting: ", "Open item: ", "Open deal for X: "): the words that open the line are the ones after it, and its colon is a clause end of its own.
const BUILDER_LABEL = /^(?:decision of the last meeting|open item|open deal(?: for [^:]*)?): /u;
const NEGATOR_ONLY = /^\s*(?:không phải|không đâu|không|sai rồi|sai|chẳng|chả phải|chả|ko|đừng|no|not)\s*$/u;
// A bracket group, round or square, is found by a pattern that cannot run past the next bracket of its own kind (linear: an unclosed bracket scans to the next one, never the rest of the line again); its words are tested inside each group, never in the pattern.
const BRACKET_GROUP = /\([^()]*\)|\[[^[\]]*\]/gu;
const BRACKET_NEGATION_WORDS = /(?<![\p{L}\p{N}])(?:không|chẳng|chả|đừng|sai|khác|not|no|ko|hông)(?![\p{L}\p{N}])/u;
// The verb a count wording opens with ("Có 2 hóa đơn mở.", "Còn 1 nghĩa vụ quá hạn.", "Hợp đồng có 1 người đã kí."): the quote is the words with it or the phrase after it, and the guards before the quote stand before the verb either way.
const QUOTE_VERB_HERE = /^(?:hợp đồng )?(?:có|còn)(?![\p{L}\p{N}\p{M}])/u;
const QUOTE_VERB_BEFORE = /(?<![\p{L}\p{N}\p{M}])(?:hợp đồng )?(?:có|còn) $/u;
const CLAUSE_END_CHAR = /[,.;:!?\u2026\u3002\uff0c\uff1b\uff01\uff1f()[\]{}|]/u;
// A question mark that CLAUSE_END does not know ends no clause (a new clause end would split a clause and let a negation fall out of the quote's clause, a keep): it makes the clause it stands in a question. "¿" opens one, the others close one.
const QUESTION_OPEN = /\u00bf/gu;
const QUESTION_CLOSE = /[\u061f\ufe56\u2047]/gu;
type Span = { readonly start: number; readonly end: number };
// The line with its stray marks off: a combining mark that stands alone is dropped, and a letter that is a base with a mark (the NFC form of "g" and U+0301 is the letter "ǵ") is read as its base, unless it is a letter of Vietnamese ("không" + U+0301 composes to "khônǵ", which is no word of
// the list, and the mark hides the guard word). `at[i]` is where the character i of the text stands in the line (one more entry for the end), so a span found in the text is a span of the line. Linear (the NFD form of a character is looked up once).
const VI_BASES = new Set('àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ');
function withoutStrayMarks(line: string): { text: string; at: number[] } {
  const baseOf = new Map<string, string>();
  let text = '';
  const at: number[] = [];
  for (let i = 0; i < line.length; ) {
    const code = line.codePointAt(i) as number;
    const ch = String.fromCodePoint(code);
    const next = i + ch.length;
    if (/^\p{M}$/u.test(ch)) {
      i = next;
      continue;
    }
    let kept = ch;
    if (code >= 0xc0 && !VI_BASES.has(ch)) {
      let base = baseOf.get(ch);
      if (base === undefined) {
        base = (safeNormalize(ch, 'NFD').match(/^\P{M}/u)?.[0]) ?? ch;
        baseOf.set(ch, base);
      }
      kept = base;
    }
    for (let k = 0; k < kept.length; k += 1) at.push(i);
    text += kept;
    i = next;
  }
  at.push(line.length);
  return { text, at };
}
const spansOf = (re: RegExp, line: string): Span[] => {
  const { text, at } = withoutStrayMarks(line);
  return [...text.matchAll(re)].map((found) => ({ start: at[found.index ?? 0] as number, end: at[(found.index ?? 0) + found[0].length] as number }));
};
// Whether a span lies in [from, to]; `ptr` only moves forward with `from` (the clause start and the quote end only move forward along the line), so the spans of a line are read once.
function spanIn(spans: ReadonlyArray<Span>, ptr: { i: number }, from: number, to: number): boolean {
  while (ptr.i < spans.length && spans[ptr.i]!.start < from) ptr.i += 1;
  return ptr.i < spans.length && spans[ptr.i]!.end <= to;
}
// A clause ends at a stop, a comma, a semicolon, a colon, a mark of question or exclamation, a bracket or a bar (a decimal point or comma between two digits is none).
const CLAUSE_END = /(?<![\p{N}])[,.]|[,.](?![\p{N}])|[;:!?\u2026\u3002\uff0c\uff1b\uff01\uff1f()[\]{}|]/gu;
// How far from the quote a word is looked for in its clause: a clause longer than this is read by its last (before) and first (after) characters only, which bounds the work for each quote whatever the line.
const CLAUSE_WINDOW = 200;
// Whether the quote at `at` in the line is said plainly: the clause before it holds no negation or condition, the clause after it no consequence word and no question, and no combining mark follows it. `ends` are the clause ends of the whole line in
// order (read once for the line), `from` is where to look for the first one that is not before `at`: the pointer only moves forward with the quote, so the line is read once.
type QuoteSpans = {
  readonly negated: ReadonlyArray<Span>;
  readonly consequence: ReadonlyArray<Span>;
  readonly open: ReadonlyArray<Span>;
  readonly close: ReadonlyArray<Span>;
  // the words that end their clause (by where they end, and by where they start), the words read anywhere after the quote, and the words before the quote by where they end
  readonly afterEnding: ReadonlyArray<Span>;
  readonly afterEndingStarts: ReadonlyMap<number, Span>;
  readonly afterAny: ReadonlyArray<Span>;
  readonly beforeEnds: ReadonlyMap<number, number>;
  // where a bracket that holds a negation ends in the line, and whether the opening clause of the line is only a negator
  readonly bracketEnds: ReadonlySet<number>;
  readonly lineInitial: boolean;
  // the index of the second clause of the words that open the line (the clauses of the builder's label come first) and of the last one that follows it with only marks in between ("Không!, còn 2 ...": the clause between the "!" and the "," is empty)
  readonly secondClause: number;
  readonly lastLeadClause: number;
  readonly ptr: { negated: { i: number }; consequence: { i: number }; open: { i: number }; close: { i: number }; afterEnding: { i: number }; afterAny: { i: number } };
};
function quotedPlainly(line: string, ends: ReadonlyArray<{ readonly at: number; readonly length: number }>, state: { before: number; after: number }, spans: QuoteSpans, at: number, quote: string): boolean {
  while (state.before < ends.length && ends[state.before]!.at + ends[state.before]!.length <= at) state.before += 1;
  const clauseStart = state.before === 0 ? 0 : ends[state.before - 1]!.at + ends[state.before - 1]!.length;
  if (QUOTE_NEGATED_BEFORE.test(line.slice(Math.max(clauseStart, at - CLAUSE_WINDOW), at))) return false;
  // (#11910) A negation, a condition or a question mark that opens the clause, ANYWHERE in the clause before the quote (more than CLAUSE_WINDOW characters away too).
  if (spanIn(spans.negated, spans.ptr.negated, clauseStart, at) || spanIn(spans.open, spans.ptr.open, clauseStart, at)) return false;
  // (#11928, #11929) A line whose opening clause is only a negator with the quote in its second clause, a negation in a bracket that closes right before the quote or its verb, and the words that negate the quote when they are adjacent to it or to its verb.
  if (spans.lineInitial && state.before >= spans.secondClause && state.before <= spans.lastLeadClause) return false;
  let guardStart = at;
  let verbEnd = at;
  const verbHere = QUOTE_VERB_HERE.exec(line.slice(at, at + 24));
  if (verbHere !== null) verbEnd = at + verbHere[0].length;
  else {
    const verbBefore = QUOTE_VERB_BEFORE.exec(line.slice(Math.max(0, at - 24), at));
    if (verbBefore !== null) {
      guardStart = at - verbBefore[0].length;
      verbEnd = guardStart + verbBefore[0].length - 1;
    }
  }
  let blanks = guardStart;
  while (blanks > 0 && /\s/u.test(line[blanks - 1] as string)) blanks -= 1;
  if (spans.bracketEnds.has(blanks)) return false;
  for (const wordEnd of [blanks, verbEnd]) {
    const wordStart = spans.beforeEnds.get(wordEnd);
    if (wordStart !== undefined && wordStart >= clauseStart && wordStart < guardStart) return false;
  }
  const quoteEnd = at + quote.length;
  state.after = Math.max(state.after, state.before);
  while (state.after < ends.length && ends[state.after]!.at < quoteEnd) state.after += 1;
  const end = state.after < ends.length ? ends[state.after]! : null;
  const clause = line.slice(quoteEnd, Math.min(end === null ? line.length : end.at, quoteEnd + CLAUSE_WINDOW));
  if (QUOTE_CONSEQUENCE_AFTER.test(clause)) return false;
  // (#11910) The same after the quote, over the whole clause: a consequence word, or a question mark of the other scripts that closes it.
  const clauseEnd = end === null ? line.length : end.at;
  if (spanIn(spans.consequence, spans.ptr.consequence, quoteEnd, clauseEnd) || spanIn(spans.close, spans.ptr.close, quoteEnd, clauseEnd)) return false;
  // (#11928, #11929) A word that ends the clause of the quote (a tag question, a verdict), the same word as the whole clause right after it, and "là sai" anywhere after the quote in its clause.
  if (spanIn(spans.afterEnding, spans.ptr.afterEnding, quoteEnd, clauseEnd) || spanIn(spans.afterAny, spans.ptr.afterAny, quoteEnd, clauseEnd)) return false;
  if (end !== null) {
    let next = end.at + end.length;
    while (line[next] === ' ') next += 1;
    if (spans.afterEndingStarts.has(next)) return false;
  }
  return end === null || (line[end.at] !== '?' && line[end.at] !== '\uff1f');
}
// Whether the clause of a word that ends at `from` ends right after it: at a clause end or the end of the line, after blanks, a particle of politeness or of a tag question ("không ạ", "chứ nhỉ"), a closing quotation mark ("không »") or a spaced dash that starts
// another clause ("không - anh check"). Each step moves forward, so the scan is linear.
function endsItsClause(line: string, from: number, particleEnds: ReadonlyMap<number, number>): boolean {
  let next = from;
  for (;;) {
    while (line[next] === ' ') next += 1;
    if (next >= line.length || CLAUSE_END_CHAR.test(line[next] as string)) return true;
    const particleEnd = particleEnds.get(next);
    if (particleEnd !== undefined) {
      next = particleEnd;
      continue;
    }
    if (QUOTE_CLOSER.test(line[next] as string)) {
      next += 1;
      continue;
    }
    return QUOTE_DASHES.test(line[next] as string) && line[next + 1] === ' ';
  }
}
// Whether a span of the words "k", "hông", "hem" or "hok" is a unit or a name: "k" right after a number, or one of them right after a title or a preposition (blanks only between). The line is lowercase.
function isNameOrUnit(line: string, span: Span): boolean {
  if (!QUOTE_NAME_WORD.test(line.slice(span.start, span.end).replace(/\p{M}/gu, ''))) return false;
  let at = span.start;
  while (at > 0 && line[at - 1] === ' ') at -= 1;
  if (at < span.start && /\p{N}/u.test(line[at - 1] ?? '') && line[span.start] === 'k') return true;
  let from = at;
  while (from > 0 && /[\p{L}\p{N}\p{M}]/u.test(line[from - 1] as string)) from -= 1;
  return at < span.start && QUOTE_NAME_LEADS.has(line.slice(from, at));
}
const WORD_OR_MARK = /[\p{L}\p{N}\p{M}]/u;
// Whether `quote` is a run of whole words of `line` that the line says plainly.
function quotedIn(line: string, quote: string): boolean {
  let at = line.indexOf(quote);
  if (at === -1) return false;
  const ends = [...line.matchAll(CLAUSE_END)].map((found) => ({ at: found.index ?? 0, length: found[0].length }));
  const state = { before: 0, after: 0 };
  const labelLength = BUILDER_LABEL.exec(line)?.[0].length ?? 0;
  const openingEnd = ends.find((end) => end.at >= labelLength);
  const firstClauseIsNegator = openingEnd !== undefined && NEGATOR_ONLY.test(line.slice(labelLength, openingEnd.at));
  const particleEnds = new Map(spansOf(QUOTE_AFTER_PARTICLE, line).map((span) => [span.start, span.end] as const));
  const afterEnding = spansOf(QUOTE_AFTER_ENDING, line).filter((span) => endsItsClause(line, span.end, particleEnds) && !isNameOrUnit(line, span));
  // The clauses after the opening one that hold nothing but blanks (the opening clause is the one that starts at the label's end): the quote may stand in the first clause with a word after them.
  const secondClause = ends.filter((end) => end.at < labelLength).length + 1;
  let lastLeadClause = secondClause;
  for (; lastLeadClause < ends.length; lastLeadClause += 1) {
    const from = ends[lastLeadClause - 1]!.at + ends[lastLeadClause - 1]!.length;
    if (line.slice(from, ends[lastLeadClause]!.at).trim() !== '') break;
  }
  const spans: QuoteSpans = {
    negated: spansOf(QUOTE_NEGATED_BEFORE_ALL, line),
    consequence: spansOf(QUOTE_CONSEQUENCE_AFTER_ALL, line),
    open: spansOf(QUESTION_OPEN, line),
    close: spansOf(QUESTION_CLOSE, line),
    afterEnding,
    afterEndingStarts: new Map(afterEnding.map((span) => [span.start, span])),
    afterAny: spansOf(QUOTE_AFTER_ANY, line),
    beforeEnds: new Map(spansOf(QUOTE_BEFORE_EXTRA, line).map((span) => [span.end, span.start])),
    bracketEnds: new Set([...line.matchAll(BRACKET_GROUP)].filter((found) => BRACKET_NEGATION_WORDS.test(found[0])).map((found) => (found.index ?? 0) + found[0].length)),
    lineInitial: firstClauseIsNegator,
    secondClause,
    lastLeadClause,
    ptr: { negated: { i: 0 }, consequence: { i: 0 }, open: { i: 0 }, close: { i: 0 }, afterEnding: { i: 0 }, afterAny: { i: 0 } },
  };
  for (; at !== -1; at = line.indexOf(quote, at + 1)) {
    const before = at === 0 ? '' : (line[at - 1] as string);
    const after = line[at + quote.length] ?? '';
    if (!WORD_OR_MARK.test(before) && !WORD_OR_MARK.test(after) && quotedPlainly(line, ends, state, spans, at, quote)) return true;
  }
  return false;
}
// Whether the whole sentence (its words, marks off) is written in a cited line that no label reads (a decision, an item, a deal, an invoice, a bill: the words of a person or of a line with no count label), as a run of whole words that the line says plainly.
// The words are compared as dev compared them (NFC on both sides); a sentence that holds a compatibility character (a full-width digit) is also compared with the line in NFKC, which is how a person who wrote the same full-width words is quoted. A plain sentence is never
// compared with a line in NFKC (a full-width line would then quote an ASCII sentence that dev drops).
function quotesUnlabelledLine(sentenceText: string, citedTexts: readonly string[]): boolean {
  const exact = foldTone(peelClaim(sentenceText, 'NFC'));
  const compat = foldTone(peelClaim(sentenceText, 'NFKC'));
  if (exact === '' && compat === '') return false;
  return citedTexts.some((cited) => {
    if (base.labelledFactOf(withoutDays(cited)) !== null) return false;
    if (exact !== '' && quotedIn(foldTone(safeNormalize(cited, 'NFC').toLowerCase().replace(/\s+/gu, ' ')), exact)) return true;
    return compat !== '' && compat !== exact && quotedIn(foldTone(safeNormalize(cited, 'NFKC').toLowerCase().replace(/\s+/gu, ' ')), compat);
  });
}
// A claim that no shape proved: dropped unless it cites no labelled line of its own kind and quotes an unlabelled line.
function unprovenClaimDrops(sentenceText: string, citedTexts: readonly string[], typedPieces: ReadonlyArray<readonly string[] | undefined> | undefined, kinds: ReadonlyArray<string | undefined>): boolean {
  const claim = codeCountClaim(sentenceText);
  if (claim === null) return false;
  const own = citedTexts.flatMap((cited, at) => (kinds[at] !== undefined && claim.kinds.includes(kinds[at]!) && builtByBriefLines(cited, kinds[at]) ? [at] : []));
  // A line of the wording's own kind is cited: the sentence is not dropped here when EVERY cited own-kind line proves it by itself (the shapes want exactly one labelled line, so a second labelled line cited beside it hid the proof); this only skips the early drop,
  // the later readers still judge the sentence, so it never keeps more than they do. One own-kind line that does not prove it is a contradiction (two contracts, one proves and one contradicts): the claim always drops, a quote or not.
  if (own.length > 0) {
    return !own.every((at) => {
      const alone = [citedTexts[at] as string];
      const pieces = [typedPieces?.[at]];
      const kind = [kinds[at]];
      return honestNotOverdue(claim.reading, alone, pieces, kind) || honestFactTotal(claim.reading, alone, pieces, kind) || honestSigningCounts(claim.reading, alone, kind);
    });
  }
  return !quotesUnlabelledLine(sentenceText, citedTexts);
}

// (#11892) The generic wordings of `honestShape` ("Có 2 hóa đơn mở.", "Còn 1 nghĩa vụ quá hạn.", "Hợp đồng có 1 người đã kí.") are about ONE kind of line each. The count-label reader judges them against whichever labelled line is cited and reads nothing
// when none is, so a figure that stands in a decision, an item or a bill, or a labelled line of another kind, kept them over a count nobody computed. On the brief path (`kinds` known) such a sentence is dropped unless it has the same two exceptions as the claims above:
// (a) a line of its own kind is cited and EVERY cited line of that kind gives the verdict of the reader of dev by itself (so the exception only skips this early drop and the later readers decide: it keeps nothing they would not keep; a wording that two kinds can carry is exempt when all the lines of one of its kinds prove it), or
// (b) no line of its own kind is cited and the sentence, or its count phrase without the verb ("2 hóa đơn mở" of "Có 2 hóa đơn mở."), is quoted by a cited unlabelled line as `quotesUnlabelledLine` reads one (a person wrote those words, plainly said). The noun of the wording says the kind: an obligation, a signer, an invoice by its state (open or overdue: a customer receivable; unpaid or no state: a customer receivable or a supplier payable).
function genericClaimKinds(sentenceText: string): readonly string[] | null {
  // Read as the claims above are (#11893): a near variant (closing marks, brackets, a prefix that only says who or when) is the same wording, so it cannot step round the binding.
  if (safeNormalize(sentenceText, 'NFC').replace(/\s+/gu, ' ').trim().length > 240) return null;
  const peeled = peelClaim(sentenceText);
  if (peeled === '') return null;
  const reading = claimReadings(peeled).find((form) => HONEST_SHAPES.some((shape) => shape.test(form)));
  if (reading === undefined) return null;
  if (reading.includes('nghĩa vụ')) return ['sign_obligation'];
  if (reading.includes('đã kí')) return ['sign_contract'];
  // "chưa trả" (not paid yet) is said of the open invoices of a customer and of the unpaid bills of a supplier alike; "quá hạn" and "mở" are said of the invoices a customer owes.
  if (/(?:quá hạn|mở)/u.test(reading) && !reading.includes('chưa trả')) return ['customer_receivable'];
  return ['customer_receivable', 'supplier_payable'];
}
function genericClaimDrops(sentenceText: string, citedTexts: readonly string[], typedPieces: ReadonlyArray<readonly string[] | undefined> | undefined, kinds: ReadonlyArray<string | undefined>): boolean {
  const wanted = genericClaimKinds(sentenceText);
  if (wanted === null) return false;
  const own = citedTexts.flatMap((cited, at) => (kinds[at] !== undefined && wanted.includes(kinds[at]!) && builtByBriefLines(cited, kinds[at]) ? [at] : []));
  if (own.length > 0) {
    const proves = (at: number): boolean => {
      const alone = [citedTexts[at] as string];
      const pieces = [typedPieces?.[at]];
      const kind = [kinds[at]];
      return figuresPaired(sentenceText, alone) && countLabelsAgree(sentenceText, alone, pieces, false) && (honestShape(sentenceText, alone, kind) || countLabelsAgreeBase(sentenceText, alone, pieces));
    };
    // The lines of ONE kind must all prove it (two contracts, one proves and one contradicts: it drops). A wording that two kinds can carry ("chưa trả": a customer's open invoices, a supplier's unpaid bills) is about whichever kind a line proves it for: it
    // is exempt when all the cited lines of one of its kinds prove it, and the lines of the other kind are other facts.
    return !wanted.some((kind) => {
      const ofKind = own.filter((at) => kinds[at] === kind);
      return ofKind.length > 0 && ofKind.every(proves);
    });
  }
  // A person's line says the count phrase without the verb of the sentence ("Chốt 2 hóa đơn mở với khách"): the words after "Có" / "Còn" / "Hợp đồng có", as whole words in a plain clause, ground the sentence as its whole words do (the quote exception of #11891 / #11908, as it is).
  const phrase = safeNormalize(sentenceText, 'NFC').replace(/^[\s\p{P}]*(?:hợp đồng )?(?:có|còn) /iu, '');
  return !(quotesUnlabelledLine(sentenceText, citedTexts) || (phrase !== '' && quotesUnlabelledLine(phrase, citedTexts)));
}

// The signing counts of #11571 / #11539: sentences that count the people who have not signed, which the line never writes (it holds "signed: A of B"): "Còn U người chưa ký.", "Hợp đồng có tổng B người ký (U chưa ký).",
// "Có A người đã ký, U người chưa ký." ("và" for the comma; "chờ ký" is not read: an invariant row of the figure-domains suite pins "(2 chờ ký)" as dropped, and changing an invariant is a Step 0 of its own). They are kept only for EXACTLY ONE cited labelled fact that is an eSign contract line, the counts read from the tail code writes at the END
// of the line (`eSignTail`, the last parenthesis: no title can write it), and only when the sentence's counts are the line's: signed A, total B, not signed U = B - A. The state words are required. A question is no sentence of
// the shape (only one closing "." or "!" after at most one blank is stripped). Every figure of the sentence is one of the counts of the shape (anchored regexes: no date, amount or second count may stand beside them).
const SIGNING_SHAPES: ReadonlyArray<RegExp> = [
  /^(?:còn |có )?(?<u>\d{1,4}) người chưa ký$/u,
  /^(?:hợp đồng )?có tổng (?<t>\d{1,4}) người ký \((?<u>\d{1,4}) chưa ký\)$/u,
  /^có (?<s>\d{1,4}) người đã ký(?:, | và )(?<u>\d{1,4}) người chưa ký$/u,
];
/**
 * The signing counts of a sentence (see `SIGNING_SHAPES`) for its ONE cited eSign line, or null: the index (in `citedTexts`) of that line and the count of people who have not signed, B - A, which the sentence writes and the
 * line does not. Every other condition of the shapes is checked here (one labelled fact, an eSign tail, a status the brief writes, the sentence's counts are the line's arithmetic).
 */
export function signingCountsOf(sentenceText: string, citedTexts: readonly string[], kinds?: ReadonlyArray<string | undefined>): { at: number; unsigned: string } | null {
  const text = safeNormalize(sentenceText, 'NFC').trim().toLowerCase().replace(/\s+/gu, ' ').replace(/ ?[.!]?$/u, '');
  let found: RegExpExecArray | null = null;
  for (const shape of SIGNING_SHAPES) {
    found = shape.exec(text);
    if (found !== null) break;
  }
  if (found === null) return null;
  const labelled = citedTexts.map((cited, at) => ({ cited, at })).filter(({ cited }) => base.labelledFactOf(withoutDays(cited)) !== null);
  if (labelled.length !== 1) return null;
  // A caller that knows the kind of each cited fact (the brief and the digest: the kind the builder gave the line) binds the shapes to a line of the builder's own eSign kind; a fact of another kind, or of none, that spells an eSign
  // tail (a decision a person typed) keeps nothing. A caller that does not know the kinds keeps nothing (#11852).
  if (kinds === undefined || !builtByBriefLines(labelled[0]!.cited, kinds[labelled[0]!.at]) || kinds[labelled[0]!.at] !== 'sign_contract') return null;
  const tail = eSignTail(safeNormalize(withoutDays(labelled[0]!.cited), 'NFKC'));
  if (tail === null) return null;
  // The statuses the brief can write for a contract are "sent", "in progress" and "completed" (`zBriefSignContract`; the query of party-brief-summary reads no other). The shape binds to those only: a line with any other
  // status (draft, declined, voided, expired, none) is no pending claim, so "chưa ký" drops there. A completed contract has no one left to sign.
  if (tail.status !== 'sent' && tail.status !== 'in progress' && tail.status !== 'completed') return null;
  const signed = Number(tail.signed);
  const total = Number(tail.total);
  if (total < 1 || signed > total || (tail.status === 'completed' && signed !== total)) return null;
  const { s, t, u } = found.groups as { s?: string; t?: string; u: string };
  if (Number(u) !== total - signed || (s !== undefined && Number(s) !== signed) || (t !== undefined && Number(t) !== total)) return null;
  return { at: labelled[0]!.at, unsigned: String(total - signed) };
}
export const honestSigningCounts = (sentenceText: string, citedTexts: readonly string[], kinds?: ReadonlyArray<string | undefined>): boolean => signingCountsOf(sentenceText, citedTexts, kinds) !== null;

// The sentence shape of #11555: "<name> còn|có N hóa đơn mở|quá hạn, hợp đồng đã ký xong." or "... quá hạn và hợp đồng đã ký xong." for EXACTLY two cited labelled facts, a customer receivable of that very name that holds N in that state and a completed eSign contract (signed M of M),
// the two the sentence talks about. The clause about the contract has to be grounded on a cited contract line: with no such line the sentence does not pass (#11546), and a contract that is not fully signed does not make it true.
const CONTRACT_CLAUSE = /^(?<name>[^\d:]{1,80}?) (?:còn|có) (?<n>\d{1,4}) hóa đơn (?<state>mở|quá hạn)(?:, | và )hợp đồng (?:đã ký xong|đã ký hết|ký xong)$/u;
export function honestContractClause(sentenceText: string, citedTexts: readonly string[], kinds?: ReadonlyArray<string | undefined>): boolean {
  if (kinds === undefined) return false;
  const labelledAt = citedTexts.flatMap((cited, at) => (base.labelledFactOf(withoutDays(cited)) !== null ? [at] : []));
  if (labelledAt.length !== 2 || labelledAt.some((at) => !builtByBriefLines(citedTexts[at]!, kinds[at]))) return false;
  const labelled = labelledAt.map((at) => citedTexts[at]!);
  const text = safeNormalize(sentenceText, 'NFC').trim().toLowerCase().replace(/\s*[.!]$/u, '');
  const match = CONTRACT_CLAUSE.exec(text);
  if (match === null) return false;
  const { name, n, state } = match.groups as { name: string; n: string; state: string };
  const receivables = labelled.filter((cited) => cited.startsWith('Customer receivable for '));
  const contracts = labelled.filter((cited) => cited.startsWith('eSign contract for '));
  if (receivables.length !== 1 || contracts.length !== 1) return false;
  const receivable = safeNormalize(withoutDays(receivables[0]!), 'NFC');
  const who = /^Customer receivable for ([^:]+): /u.exec(receivable);
  if (who === null || who[1]!.toLowerCase().replace(/\s+/gu, ' ') !== name) return false;
  const held = state === 'mở' ? /(?:^|; )(\d+) open invoices(?:;|$)/u.exec(receivable) : /(?:^|; )(\d+) overdue(?:;|$)/u.exec(receivable);
  if (held === null || String(Number(held[1])) !== String(Number(n))) return false;
  const contract = safeNormalize(withoutDays(contracts[0]!), 'NFC');
  // The eSign line is of the very customer of the receivable (defence in depth: a brief that cites two customers must not borrow the other one's signed contract).
  const signer = /^eSign contract for ([^:]+): /u.exec(contract);
  if (signer === null || signer[1]!.toLowerCase().replace(/\s+/gu, ' ') !== name) return false;
  // The status and the signed counts are read from the parenthesis code writes at the END of the line (`eSign contract[ for <name>]: <title> (<status>; signed: A of B[; expires|completed: <date>])`, `briefLines` in
  // kernel-contract/meeting-brief.ts): a title a person typed sits before it and may hold a parenthesis of the same words, so the text is never searched for the words, only anchored at its end.
  const done = eSignTail(contract);
  // A completed contract writes no date or its completion date, never an expiry (the shape of #11736).
  return done !== null && done.status === 'completed' && done.signed === done.total && Number(done.signed) >= 1 && (done.dates === '' || /^; completed:[^;]*$/u.test(done.dates));
}

function figuresPaired(sentenceText: string, citedTexts: readonly string[]): boolean {
  const sentenceDays = daysIn(sentenceText);
  const sentenceNoDays = withoutDays(sentenceText);
  const sentenceFigures = figuresIn(sentenceNoDays);
  if (sentenceDays.length === 0 && sentenceFigures.length === 0) return true;

  const factInfos: FactInfo[] = citedTexts.map((text) => {
    const noDays = withoutDays(text);
    const figures = figuresIn(noDays);
    return {
      noDays,
      days: daysIn(text),
      figures,
      figureCounts: countFigures(figures),
      tokens: subjectTokens(noDays),
      swapped: amountPairingGuard(noDays),
    };
  });

  // Whole-sentence grounding check (preserves the existing rule for dates and figures).
  const allDays = factInfos.flatMap((f) => f.days);
  for (const day of sentenceDays) {
    if (!allDays.some((held) => sameDay(day, held))) return false;
  }
  const allFigures = factInfos.flatMap((f) => f.figures);
  for (const figure of sentenceFigures) {
    if (!allFigures.some((held) => sameFigure(held, figure))) return false;
  }

  const parts = safeNormalize(sentenceText, 'NFKC').split(CLAUSE_SEP);
  let active: { leaders: FactInfo[]; kind: 'figure' | 'date' } | null = null;

  for (let i = 0, clauseCount = 0; i < parts.length && clauseCount < MAX_CLAUSES; i += 2, clauseCount += 1) {
    const leadingSep = i === 0 ? '' : (parts[i - 1] ?? '').trim();
    if (leadingSep !== ',') active = null;

    const clause = (parts[i] ?? '').trim();
    if (clause === '') continue;

    const clauseDays = daysIn(clause);
    const clauseNoDays = withoutDays(clause);
    const clauseFigures = figuresIn(clauseNoDays);
    if (clauseDays.length === 0 && clauseFigures.length === 0) continue;

    // Same-fact holder check: every figure and date in one clause must belong to at least one common cited fact. `holders` is the facts that write each figure of the clause somewhere (the set rule, as before #9392);
    // `onceHolders` is those that write each figure as often as the clause does, one to one. The one-to-one rule only ever DROPS more (a clause no fact holds one to one, below, and a confident leader that does
    // not hold it one to one); every other decision below reads `holders` as it did, so a sentence dropped before is still dropped.
    const clauseCounts = countFigures(clauseFigures);
    const holders: FactInfo[] = [];
    const onceHolders: FactInfo[] = [];
    for (const f of factInfos) {
      if (!clauseDays.every((d) => f.days.some((k) => sameDay(d, k)))) continue;
      let written = true;
      let writtenAsOften = true;
      for (const [key, need] of clauseCounts) {
        const have = f.figureCounts.get(key) ?? 0;
        if (have === 0) {
          written = false;
          break;
        }
        if (have < need) writtenAsOften = false;
      }
      if (!written) continue;
      holders.push(f);
      if (writtenAsOften) onceHolders.push(f);
    }
    if (holders.length === 0 || onceHolders.length === 0) return false;

    // Intra-fact swap check: reject swapped amounts within every holding fact.
    if (holders.every((h) => h.swapped(clauseNoDays))) return false;

    // Cross-fact pairing check when multiple cited facts exist.
    if (factInfos.length > 1) {
      const competitors =
        clauseFigures.length > 0 && clauseDays.length > 0
          ? factInfos.filter((f) => f.figures.length > 0 || f.days.length > 0)
          : clauseFigures.length > 0
            ? factInfos.filter((f) => f.figures.length > 0)
            : factInfos.filter((f) => f.days.length > 0);

      if (competitors.length >= 2) {
        const clauseTokens = subjectTokens(clauseNoDays);
        let bestScore = 0;
        let leaders: FactInfo[] = [];

        for (const c of competitors) {
          let score = 0;
          for (const [tok, cw] of clauseTokens) {
            const fw = c.tokens.get(tok);
            if (fw !== undefined) score += Math.max(cw, fw);
          }
          if (score > bestScore) {
            bestScore = score;
            leaders = [c];
          } else if (score === bestScore && score > 0) {
            leaders.push(c);
          }
        }

        const leaderHolds = leaders.some((l) => holders.includes(l));
        const confident =
          bestScore >= 2 ||
          (bestScore === 1 &&
            leaders.length < competitors.length &&
            leaders.every((l) =>
              hasAtMostOneDistinctiveToken(
                l,
                leaderHolds ? competitors.filter((c) => !leaders.includes(c)) : holders,
              ),
            ));

        if (confident) {
          if (!leaderHolds) return false;
          if (!leaders.some((l) => onceHolders.includes(l))) return false;
          if (leaders.length < competitors.length) {
            if (clauseFigures.length > 0 && clauseDays.length === 0) {
              active = { leaders, kind: 'figure' };
            } else if (clauseDays.length > 0 && clauseFigures.length === 0) {
              active = { leaders, kind: 'date' };
            } else {
              active = null;
            }
          }
        } else if (bestScore === 0 && leadingSep === ',' && active !== null) {
          const complementary =
            (active.kind === 'figure' && clauseDays.length > 0 && clauseFigures.length === 0) ||
            (active.kind === 'date' && clauseFigures.length > 0 && clauseDays.length === 0);
          if (
            complementary &&
            active.leaders.every((a) => competitors.includes(a)) &&
            !active.leaders.some((a) => holders.includes(a))
          ) {
            return false;
          }
        }
      }
    }
  }

  return true;
}

// ---- the count labels (#9403): a second pass, on the facts that write labelled counts. See brief-count-labels.ts.
interface LabelFact extends FactInfo {
  labelled: LabelledFact | null;
  // (#11771) The line opens like a line of the builder and the caller gave neither typed pieces nor kinds (a caller that gives kinds is the brief, which gives its typed pieces): a name or a title a person typed in it could spell a label, so its counts are no proof of a label.
  spoofable: boolean;
}
interface LabelFactBase extends FactInfo {
  labelled: base.LabelledFact | null;
}

// The facts the leader of the clause is sure of (the same scoring as the cross-fact check of `figuresPaired`), or null when it is not sure or there is no leader to speak of.
function sureLeaders(clauseNoDays: string, clauseFigures: readonly Figure[], clauseDays: readonly Day[], holders: readonly FactInfo[], facts: readonly FactInfo[]): readonly FactInfo[] | null {
  if (facts.length <= 1) return null;
  const competitors =
    clauseFigures.length > 0 && clauseDays.length > 0
      ? facts.filter((f) => f.figures.length > 0 || f.days.length > 0)
      : clauseFigures.length > 0
        ? facts.filter((f) => f.figures.length > 0)
        : facts.filter((f) => f.days.length > 0);
  if (competitors.length < 2) return null;
  const clauseTokens = subjectTokens(clauseNoDays);
  let bestScore = 0;
  let leaders: FactInfo[] = [];
  for (const c of competitors) {
    let score = 0;
    for (const [tok, cw] of clauseTokens) {
      const fw = c.tokens.get(tok);
      if (fw !== undefined) score += Math.max(cw, fw);
    }
    if (score > bestScore) {
      bestScore = score;
      leaders = [c];
    } else if (score === bestScore && score > 0) {
      leaders.push(c);
    }
  }
  const leaderHolds = leaders.some((l) => holders.includes(l));
  const confident =
    bestScore >= 2 ||
    (bestScore === 1 && leaders.length < competitors.length && leaders.every((l) => hasAtMostOneDistinctiveToken(l, leaderHolds ? competitors.filter((c) => !leaders.includes(c)) : holders)));
  return confident ? leaders : null;
}

/**
 * Whether the counts of a sentence are the counts that the labelled facts it cites give to those labels. Only adds drops. A count in words next to a wording of the labels is read as a digit here (and only here). A clause is judged
 * against the labelled facts that hold it: the ones its leader is sure of when there is such a leader, every one of them otherwise; a fact that is not labelled does not excuse them.
 */
function countLabelsAgree(sentenceText: string, citedTexts: readonly string[], typedPieces: ReadonlyArray<readonly string[] | undefined> | undefined, unknownCaller: boolean): boolean {
  const facts: LabelFact[] = citedTexts.map((text, index) => {
    const noDays = withoutDays(text);
    const figures = figuresIn(noDays);
    return { noDays, days: daysIn(text), figures, figureCounts: countFigures(figures), tokens: subjectTokens(noDays), swapped: amountPairingGuard(noDays), labelled: labelledFactOfTyped(text, typedPieces?.[index], withoutDays), spoofable: unknownCaller && typedPieces === undefined && opensWithBuilderLabel(text) };
  });
  if (!facts.some((f) => f.labelled !== null || f.spoofable)) return true;
  const parts = safeNormalize(spokenCountsAsDigits(sentenceText), 'NFKC').split(CLAUSE_SEP);
  // The clauses as written (a count in words is read as a digit in `parts`): "công nợ" and "chứng từ" are head nouns only after a digit as written, so a clause that has a count in words before one is read as on dev (#11407).
  const written = safeNormalize(sentenceText, 'NFKC').split(CLAUSE_SEP);
  // The TITLES a person typed in the cited facts (not a party's name): the only things a clause can quote as written (a title head and a number that begin a clause are a title quoted, #11547).
  const quotes = citedTexts.flatMap((text, k) => typedTitlesOf(text, typedPieces?.[k]));
  // The last count of the sentence and the labelled facts that judged it: a clause with no figure that holds a qualifier ("2 hóa đơn mở, quá hạn") is a candidate label for that count.
  let previous: { count: SentenceCount; judges: readonly LabelFact[] } | null = null;
  for (let i = 0, clauseCount = 0; i < parts.length && clauseCount < MAX_CLAUSES; i += 2, clauseCount += 1) {
    const clause = (parts[i] ?? '').trim();
    if (clause === '') continue;
    const clauseDays = daysIn(clause);
    const clauseNoDays = withoutDays(clause);
    const clauseFigures = figuresIn(clauseNoDays);
    if (clauseDays.length === 0 && clauseFigures.length === 0) {
      // "hợp đồng đã ký xong" is a clause about the contract and binds no count (#11555); the sentence shape of `honestContractClause` grounds it on a cited eSign line.
      if (isContractClause(clauseNoDays)) continue;
      if (previous !== null) {
        const classes = orphanClassesOf(clauseNoDays);
        // A head noun of the clause ("đều là nghĩa vụ") narrows the kind of fact the count is of, whatever the count is about (a count of signers is no count of obligations).
        const subjects = orphanSubjectsOf(clauseNoDays);
        if ((classes.length > 0 || subjects.length > 0) && !previous.judges.every((h) => countsAgreeWith([{ value: previous!.count.value, classes: classes.length > 0 ? classes : previous!.count.classes, subjects: [...new Set([...previous!.count.subjects, ...subjects])] }], h.labelled as LabelledFact))) return false;
      }
      continue;
    }
    const holders = facts.filter((f) => clauseDays.every((d) => f.days.some((k) => sameDay(d, k))) && clauseFigures.every((g) => f.figures.some((k) => sameFigure(k, g))));
    // A clause that the figure rules passed as written and that no fact holds now: a count in words that no fact writes.
    if (holders.length === 0) return false;
    const labelledHolders = holders.filter((h) => h.labelled !== null);
    const noSoft = written.length !== parts.length || spokenBeforeSoftNoun(written[i] ?? '');
    // (#12080) A clause that follows "và" or "and" continues a list of nouns only when the clause before is a bare list of head nouns ("Nghĩa vụ và hóa đơn của Tiệm Bánh Nắng Mai hiện có 1 quá hạn."): then its first noun is not the only head noun of the count and the far noun is not read there. After any other clause ("Hợp đồng đã ký xong và nghĩa vụ của ... hiện có 1 quá hạn.") the far noun is read as before.
    const afterAnd = i > 1 && /^\s(?:và|and)\s$/iu.test(parts[i - 1] ?? '') && bareNounList(parts[i - 2] ?? '');
    // The noun next to a figure may stand for the count (#11539) only in a plain window, with nothing after the clause but one "." or "!" ("?" is a question, no claim; a newline, a bracket, another mark or another clause closes the window).
    const after = parts.slice(i + 1);
    const restEmpty = after.length === 0 || (after.length <= 2 && ['.', '!'].includes((after[0] ?? '').trim()) && (after[1] ?? '').trim() === '');
    // (#11771) A count that a line of the builder holds with no typed pieces given: the line's typed parts are unknown, so what labels its counts cannot be told from a name or a title (fail closed: only ever a drop).
    if (holders.some((h) => h.spoofable) && sentenceCountsOf(clauseNoDays, restEmpty, quotes, clause, noSoft, afterAnd).length > 0) return false;
    if (labelledHolders.length === 0) continue;
    // The title is compared with the clause AS WRITTEN, dates in place (`clause`), against the title as typed: a date taken out of either side would shrink the title to a shorter head and a paraphrase could read as the quote (#11547).
    const counts = sentenceCountsOf(clauseNoDays, restEmpty, quotes, clause, noSoft, afterAnd);
    if (counts.length === 0) continue;
    const leaders = sureLeaders(clauseNoDays, clauseFigures, clauseDays, holders, facts);
    const named = leaders === null ? [] : labelledHolders.filter((h) => leaders.includes(h));
    const judges = named.length > 0 ? named : labelledHolders;
    if (!judges.every((h) => countsAgreeWith(counts, h.labelled as LabelledFact))) return false;
    previous = { count: counts[counts.length - 1] as SentenceCount, judges };
  }
  return true;
}

/**
 * The verdict of the count-label reader of dev (`brief-count-labels-base.ts`, frozen), the upper bound of `briefFiguresPaired` outside `honestShape`: the same walk as `countLabelsAgree` over dev's reading of the labels.
 */
function countLabelsAgreeBase(sentenceText: string, citedTexts: readonly string[], typedPieces?: ReadonlyArray<readonly string[] | undefined>): boolean {
  const facts: LabelFactBase[] = citedTexts.map((text, index) => {
    const noDays = withoutDays(text);
    const figures = figuresIn(noDays);
    return { noDays, days: daysIn(text), figures, figureCounts: countFigures(figures), tokens: subjectTokens(noDays), swapped: amountPairingGuard(noDays), labelled: base.labelledFactOfTyped(text, typedPieces?.[index], withoutDays) };
  });
  if (!facts.some((f) => f.labelled !== null)) return true;
  const parts = safeNormalize(base.spokenCountsAsDigits(sentenceText), 'NFKC').split(CLAUSE_SEP);
  // The last count of the sentence and the labelled facts that judged it: a clause with no figure that holds a qualifier ("2 hóa đơn mở, quá hạn") is a candidate label for that count.
  let previous: { count: base.SentenceCount; judges: readonly LabelFactBase[] } | null = null;
  for (let i = 0, clauseCount = 0; i < parts.length && clauseCount < MAX_CLAUSES; i += 2, clauseCount += 1) {
    const clause = (parts[i] ?? '').trim();
    if (clause === '') continue;
    const clauseDays = daysIn(clause);
    const clauseNoDays = withoutDays(clause);
    const clauseFigures = figuresIn(clauseNoDays);
    if (clauseDays.length === 0 && clauseFigures.length === 0) {
      if (previous !== null) {
        const classes = base.orphanClassesOf(clauseNoDays);
        if (classes.length > 0 && !previous.judges.every((h) => base.countsAgreeWith([{ value: previous!.count.value, classes }], h.labelled as base.LabelledFact))) return false;
      }
      continue;
    }
    const holders = facts.filter((f) => clauseDays.every((d) => f.days.some((k) => sameDay(d, k))) && clauseFigures.every((g) => f.figures.some((k) => sameFigure(k, g))));
    // A clause that the figure rules passed as written and that no fact holds now: a count in words that no fact writes.
    if (holders.length === 0) return false;
    const labelledHolders = holders.filter((h) => h.labelled !== null);
    if (labelledHolders.length === 0) continue;
    const counts = base.sentenceCountsOf(clauseNoDays);
    if (counts.length === 0) continue;
    const leaders = sureLeaders(clauseNoDays, clauseFigures, clauseDays, holders, facts);
    const named = leaders === null ? [] : labelledHolders.filter((h) => leaders.includes(h));
    const judges = named.length > 0 ? named : labelledHolders;
    if (!judges.every((h) => base.countsAgreeWith(counts, h.labelled as base.LabelledFact))) return false;
    previous = { count: counts[counts.length - 1] as base.SentenceCount, judges };
  }
  return true;
}
