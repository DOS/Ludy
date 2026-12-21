// SPDX-License-Identifier: AGPL-3.0-only
// Pairs the counts of a brief sentence with the label that the cited fact gives them (#9403, the real fix for #9392). `briefFiguresPaired` asks that every figure of a clause is written in a cited fact; it never read
// what a figure counts, so "2 hóa đơn quá hạn" passed for "2 open invoices; 1 overdue" (the 2 counts the open invoices), and "cả 2 người đã ký" for "signed: 1 of 2".
// The facts of a brief are written by code (`briefLines`), so their counts have a fixed grammar: "signed: A of B", "N unpaid bills", "N open invoices", "N overdue", "N pending obligations (M overdue)" and "+N other
// currencies". A fact that writes one of them is a LABELLED fact (an allow-list of fact labels: any other fact is not looked at here). A count of a sentence that rests on labelled facts only is held to this rule, which fails
// closed: it must carry a label from the allow-list of wordings below, and the label must be the one the fact gives to a count of that value. A wording that is not on the list carries no count of a labelled fact (a
// count that the free text of the same fact holds, a title that says "2 bên", is left to the other rules). The rule only ever DROPS more, after the other rules of `briefFiguresPaired`. Every scan here is linear.

/** What a count of a labelled fact counts. */
export type FactClass = 'signed' | 'signers' | 'open_invoices' | 'unpaid_bills' | 'overdue_invoices' | 'overdue_obligations' | 'pending_obligations' | 'other_currencies';
/** What a sentence says a count counts: one of the wordings of the allow-list, or nothing the list knows ('unknown'). */
export type SentenceClass = 'signed' | 'signers' | 'signing' | 'open_docs' | 'overdue' | 'pending' | 'other_currencies' | 'unknown';

export interface LabelledFact {
  /** The counts the fact labels, by value (digits, no leading zero): the classes it gives to a count of that value. */
  readonly byValue: ReadonlyMap<string, ReadonlySet<FactClass>>;
  /** The values of the counts that the fact writes without one of its labels (a title that says "2 bên"). */
  readonly free: ReadonlySet<string>;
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

// A count: a whole number of up to four digits that no letter, digit, dot, comma, slash or hyphen touches, and no money, scale or percent word follows (an amount is the business of `amountPairingGuard`).
const COUNT_FIGURE =
  /(?<![\p{L}\p{N}.,/+-])(\d{1,4})(?![\p{L}\p{N}]|[.,]\d|\/|-\d)(?!\s*(?:%|(?:triệu|trieu|tr|nghìn|nghin|ngàn|ngan|k|tỷ|tỉ|ty|ti|đồng|dong|đ|vnd|vnđ|usd|eur|phần trăm|phan tram|million|billion|thousand)(?![\p{L}\p{N}])))/giu;

// The kinds of facts that write these labels, by the words that open the line (`briefLines`): the receivable and payable of the linked customer or supplier, the eSign contracts and the confirmed obligations. A line of
// any other kind (a decision, an open item, a deal, a bill, an invoice, the facts of the other features that use `briefFiguresPaired`) is never labelled, whatever its text says.
const LABELLED_KINDS = /^(?:Customer receivable|Supplier payable|eSign contract|Confirmed obligation)(?![\p{L}\p{N}])/u;

/** The labelled counts of a fact (text without its dates), or null when the fact writes none of the labels: such a fact is left to the other rules. Linear. */
export function labelledFactOf(factText: string): LabelledFact | null {
  const text = factText.normalize('NFKC').trimStart();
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

// ---- the sentence side: the allow-list of wordings. Matched on tokens without marks (hóa/hoá, ký/ky), lower case.
const fold = (text: string): string => text.toLowerCase().normalize('NFKD').replace(/\p{M}+/gu, '').replace(/đ/gu, 'd');

// A class that is listed first wins when a window holds wordings of two classes ("hóa đơn quá hạn" holds "hóa đơn" and "quá hạn": it is overdue; "tổng 3 hóa đơn" is a count of invoices, not of signers). "người ký" and "bên ký"
// ("2 người ký") are said of the people who sign and of the people who have signed alike, so they carry either; "đã ký", "ký rồi" and "ký xong" say signed, "tổng" and "trên tổng" say the total.
const WORDINGS: ReadonlyArray<readonly [SentenceClass, ReadonlyArray<string>]> = [
  ['overdue', ['qua han', 'tre han', 'overdue']],
  ['signed', ['da ky', 'ky roi', 'ky xong', 'ky duoc', 'signed']],
  ['pending', ['viec cho', 'viec dang cho', 'viec can lam', 'viec con lai', 'viec chua xong', 'nghia vu', 'pending', 'obligations', 'obligation']],
  ['open_docs', ['hoa don', 'chua tra', 'chua thanh toan', 'invoices', 'invoice', 'bills', 'bill', 'unpaid']],
  ['other_currencies', ['loai tien khac', 'tien te khac', 'other currencies', 'other currency']],
  ['signers', ['tong', 'signers', 'signer']],
  ['signing', ['nguoi ky', 'ben ky']],
];
const PHRASES: ReadonlyArray<readonly [SentenceClass, readonly string[]]> = WORDINGS.flatMap(([cls, list]) => list.map((phrase) => [cls, phrase.split(' ')] as const));

// How far from a figure its wording may stand: up to four words after it, up to three before it, never across another figure.
const AFTER = 4;
const BEFORE = 3;
const FRACTION_CONNECTORS: ReadonlyArray<readonly string[]> = [['tren'], ['tren', 'tong'], ['tren', 'tong', 'so'], ['trong'], ['cua'], ['of'], ['out', 'of']];

interface Token {
  readonly text: string;
  readonly figure: boolean;
  /** A count (see COUNT_FIGURE) rather than a number that is part of something else. */
  readonly count: boolean;
}

const TOKEN = /\p{L}+|\p{N}+(?:[.,]\p{N}+)*/gu;

function tokensOf(clause: string): Token[] {
  const text = clause.normalize('NFKC');
  const counts = new Set<number>();
  for (const match of text.matchAll(COUNT_FIGURE)) counts.add(match.index);
  const tokens: Token[] = [];
  for (const match of text.matchAll(TOKEN)) {
    const figure = /^\p{N}/u.test(match[0]);
    tokens.push({ text: figure ? match[0] : fold(match[0]), figure, count: figure && counts.has(match.index) });
  }
  return tokens;
}

function phraseAt(tokens: readonly Token[], at: number): SentenceClass | null {
  for (const [cls, phrase] of PHRASES) {
    if (phrase.every((word, k) => tokens[at + k] !== undefined && !tokens[at + k]!.figure && tokens[at + k]!.text === word)) return cls;
  }
  return null;
}

// The class of the first wording found in a window, by the order of WORDINGS among the wordings of the window.
function classIn(tokens: readonly Token[], from: number, to: number): SentenceClass | null {
  const found = new Set<SentenceClass>();
  for (let at = from; at <= to; at += 1) {
    if (tokens[at] === undefined || tokens[at]!.figure) break;
    const cls = phraseAt(tokens, at);
    if (cls !== null) found.add(cls);
  }
  for (const [cls] of WORDINGS) if (found.has(cls)) return cls;
  return null;
}

// The wording of the figure at `i`: after it, else before it. A window ends at another figure.
function classAround(tokens: readonly Token[], i: number, afterFrom: number): SentenceClass | null {
  const after = classIn(tokens, afterFrom, afterFrom + AFTER - 1);
  if (after !== null) return after;
  let from = Math.max(0, i - BEFORE);
  for (let k = from; k < i; k += 1) if (tokens[k]!.figure) from = k + 1;
  return from < i ? classIn(tokens, from, i - 1) : null;
}

export interface SentenceCount {
  readonly value: string;
  readonly cls: SentenceClass;
}

/** The counts of one clause of a sentence (dates already taken out), each with the class its wording gives it, 'unknown' when the wording is not on the list. Linear in the clause. */
export function sentenceCountsOf(clause: string): SentenceCount[] {
  const tokens = tokensOf(clause);
  const out: SentenceCount[] = [];
  const taken = new Set<number>();
  tokens.forEach((token, i) => {
    if (!token.count || taken.has(i)) return;
    // "A trên B", "A of B", "A out of B", "A trên tổng B": the first is read against the label, the second is the total.
    for (const connector of FRACTION_CONNECTORS) {
      const next = i + 1 + connector.length;
      if (connector.every((word, k) => tokens[i + 1 + k] !== undefined && !tokens[i + 1 + k]!.figure && tokens[i + 1 + k]!.text === word) && tokens[next]?.count === true) {
        const cls = classAround(tokens, i, next + 1);
        const pair = cls === 'signed' || cls === 'signers' || cls === 'signing';
        out.push({ value: noZeros(token.text), cls: pair ? 'signed' : 'unknown' });
        out.push({ value: noZeros(tokens[next]!.text), cls: pair ? 'signers' : 'unknown' });
        taken.add(next);
        return;
      }
    }
    out.push({ value: noZeros(token.text), cls: classAround(tokens, i, i + 1) ?? 'unknown' });
  });
  return out;
}

const COMPATIBLE: Readonly<Record<SentenceClass, readonly FactClass[]>> = {
  signed: ['signed'],
  signers: ['signers'],
  signing: ['signed', 'signers'],
  open_docs: ['open_invoices', 'unpaid_bills'],
  overdue: ['overdue_invoices', 'overdue_obligations'],
  pending: ['pending_obligations'],
  other_currencies: ['other_currencies'],
  unknown: [],
};

/**
 * Whether the counts of a clause agree with a labelled fact. A count with a wording of the allow-list needs, in the fact, a count of its value that the fact labels as the sentence does: a count of the same value that
 * the free text holds does not do (a title that says "2" does not make "2 người đã ký" true). A count with a wording that is not on the list is allowed only for a value that is not one of the fact's labelled counts, or
 * that the free text of the SAME fact also holds (a title that says "2 bên").
 */
export function countsAgreeWith(counts: readonly SentenceCount[], fact: LabelledFact): boolean {
  return counts.every((count) => {
    const held = fact.byValue.get(count.value);
    if (count.cls === 'unknown') return held === undefined || fact.free.has(count.value);
    return held !== undefined && COMPATIBLE[count.cls].some((cls) => held.has(cls));
  });
}
