// Who a bank statement line paid or was paid by (issue #326, stage 2a). The module reads the org's parties, the invoices
// of the line's amount and the party balances that equal it; this ranks them by what the line's description and amount
// say. Pure and deterministic: a person confirms the suggestion when entering the voucher, and an approver checks the
// voucher again (R3, four-eyes), so a suggestion never posts anything by itself.
//
// Reasons, strongest first:
// - reminder (#6709): the description writes the transfer note (`LN` and eight characters) of a payment reminder the org sent the party, found in the mail log by the caller (reminder-memo.ts);
// - tax_code: a party's tax code (mã số thuế) is written in the description;
// - invoice: an invoice of the line's direction (a sale for money in, a purchase for money out) for exactly the line's
//   amount, whose number is written in the description;
// - account: the line's counterparty account number is the key of a rule a person taught by matching such a line to the party by
//   hand (#2402); only a hint, and only when exactly one party holds it (a settlement or shared account says nothing);
// - learned: the line's distinctive words are the key of a rule a person taught by matching such a line to the party by
//   hand (#2402); only a hint of the party, a person still makes and approves the voucher;
// - name: a party's name, without its legal form (Công ty TNHH ...), is written in the description;
// - balance: a party's open balance (receivable on 131 for money in, payable on 331 for money out) equals the amount;
// - invoice_amount (#6649): the amount is the total of exactly one invoice the org still has open, whether or not its number is written;
// - invoices_sum (#6649): the amount is the total of two to four of one party's oldest open invoices (SUM_POOL of them are tried).
// The last two are weaker than everything above, are given only for the one line a person opens, and are never enough for a bulk match.
// The line's suggestion is the party of the strongest reason when no other party shares that reason; otherwise the
// candidates are listed and none is chosen.
import {
  BANK_MATCH_REASONS,
  type BankMatchReason,
  type ConfidenceReasonCode,
  type ConfidenceTier,
} from '@ludy/kernel-contract';
import { Decimal, evaluateBankMatchConfidence, money } from '@ludy/l10n-vn';
import { foldVietnamese } from './portal-status.ts';
import { matchesInvoiceTransferTag } from './vietqr-collection.ts';

export interface MatchParty {
  id: string;
  name: string;
  taxCode: string | null;
}

export interface PreparedMatchParty extends MatchParty {
  readonly normalizedTaxCode: string | null;
  readonly computedNameKey: readonly string[] | null;
  readonly nameSpaced: string | null;
  readonly nameCompact: string | null;
}

export interface PreparedMatchParties {
  readonly parties: readonly PreparedMatchParty[];
  readonly known: ReadonlySet<string>;
  readonly byTaxCode: ReadonlyMap<string, ReadonlyArray<{ idx: number; id: string }>>;
}

export interface MatchInvoice {
  partyId: string;
  series: string;
  number: string;
  total: string;
}

export interface MatchBalance {
  partyId: string;
  // The open amount the party owes (131) or is owed (331), positive.
  balance: string;
}

// The open invoices a weak reason is looked for in, oldest first within a party, and whether the read that gave them is complete (a bound hit means other parties may hold some too, so none is trusted).
export interface OpenInvoices {
  invoices: readonly MatchInvoice[];
  complete: boolean;
}

// The most of a party's oldest open invoices tried for a sum, and the most invoices in one sum (12 choose up to 4 is at most 781 sums).
export const SUM_POOL = 12;
export const SUM_MAX = 4;

// Whether two to SUM_MAX of the first SUM_POOL totals add up to the amount exactly. Bounded: at most 781 sums.
export function hasInvoiceSum(totals: readonly string[], amount: string): boolean {
  const target = new Decimal(amount);
  const values = totals.slice(0, SUM_POOL).map((t) => new Decimal(t)).filter((v) => v.greaterThan(0));
  const walk = (from: number, size: number, sum: InstanceType<typeof Decimal>): boolean => {
    if (size >= 2 && sum.equals(target)) return true;
    if (size === SUM_MAX) return false;
    for (let i = from; i < values.length; i++) {
      const value = values[i];
      if (value === undefined) continue;
      const next = sum.plus(value);
      if (next.greaterThan(target)) continue;
      if (walk(i + 1, size + 1, next)) return true;
    }
    return false;
  };
  return walk(0, 0, new Decimal(0));
}

export interface MatchCandidate {
  partyId: string;
  reason: BankMatchReason;
  // The invoice found in the description, for the invoice reason, or the one open invoice of the amount, for invoice_amount.
  invoice?: { series: string; number: string };
}

export interface LineMatch {
  suggested: MatchCandidate | null;
  candidates: MatchCandidate[];
  confidenceTier: ConfidenceTier;
  confidenceScore: string;
  confidenceReasons: ConfidenceReasonCode[];
}

// At most this many candidates are listed.
export const MAX_CANDIDATES = 5;

// Legal forms a name starts or ends with, folded (no diacritics, lower case), longest first so "cong ty tnhh mtv" is
// taken whole. They say nothing about which party it is.
const LEADING_FORMS = [
  'cong ty trach nhiem huu han mot thanh vien',
  'cong ty trach nhiem huu han',
  'cong ty tnhh mot thanh vien',
  'doanh nghiep tu nhan',
  'cong ty tnhh mtv',
  'cong ty co phan',
  'cong ty tnhh',
  'cty tnhh mtv',
  'ho kinh doanh',
  'cong ty cp',
  'chi nhanh',
  'cty tnhh',
  'cty cp',
  'cong ty',
  'cty',
  'dntn',
  'hkd',
].map((f) => f.split(' '));
const TRAILING_FORMS = ['company limited', 'joint stock company', 'co ltd', 'corporation', 'company', 'corp', 'jsc', 'ltd'].map((f) => f.split(' '));

const startsWith = (list: string[], form: string[]) => form.every((w, i) => list[i] === w);
const endsWith = (list: string[], form: string[]) => form.every((w, i) => list[list.length - form.length + i] === w);

// Folded words of a text, letters and digits only.
function words(text: string): string[] {
  return foldVietnamese(text)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
}

// Tax codes written in a text: 10 digits, or 10 digits, a dash and 3 digits (a branch), not part of a longer number. Ten
// digits followed by a dash and any other count of digits (a reference such as 1234567890-12) are not a tax code.
export function taxCodesIn(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/(?<![0-9])([0-9]{10})(?:\s*-\s*([0-9]+))?(?![0-9])/g)) {
    const branch = m[2];
    if (branch === undefined) found.add(m[1] as string);
    else if (branch.length === 3) found.add(`${m[1]}-${branch}`);
  }
  return [...found];
}

// Whole numbers written in a text, without leading zeros: "HD 0000123" and "HĐ123" both give 123.
export function numbersIn(text: string): Set<string> {
  const found = new Set<string>();
  for (const m of text.matchAll(/[0-9]+/g)) {
    const n = m[0].replace(/^0+(?=[0-9])/, '');
    if (n !== '0') found.add(n);
  }
  return found;
}

// A party's name as a description would write it: its folded words without the legal form it starts or ends with,
// or null when nothing distinctive is left (fewer than four letters in all).
export function nameKey(name: string): string[] | null {
  let core = words(name);
  for (let changed = true; changed; ) {
    changed = false;
    const lead = LEADING_FORMS.find((f) => core.length >= f.length && startsWith(core, f));
    if (lead) {
      core = core.slice(lead.length);
      changed = true;
    }
    const trail = TRAILING_FORMS.find((f) => core.length >= f.length && endsWith(core, f));
    if (trail) {
      core = core.slice(0, core.length - trail.length);
      changed = true;
    }
  }
  return core.join('').length >= 4 ? core : null;
}

// Precomputes party lookup sets, normalized tax codes, and name keys once per request so multi-line matching
// never recomputes nameKey() per party per bank line (#8170).
export function prepareMatchParties(parties: readonly MatchParty[]): PreparedMatchParties {
  const prepared: PreparedMatchParty[] = [];
  const known = new Set<string>();
  const byTaxCode = new Map<string, Array<{ idx: number; id: string }>>();
  for (let idx = 0; idx < parties.length; idx++) {
    const party = parties[idx] as MatchParty;
    known.add(party.id);
    const normalizedTaxCode = party.taxCode ? party.taxCode.replace(/\s/g, '') : null;
    if (normalizedTaxCode) {
      const list = byTaxCode.get(normalizedTaxCode);
      if (list) list.push({ idx, id: party.id });
      else byTaxCode.set(normalizedTaxCode, [{ idx, id: party.id }]);
    }
    const key = nameKey(party.name);
    const joined = key ? key.join('') : null;
    prepared.push({
      ...party,
      normalizedTaxCode,
      computedNameKey: key,
      nameSpaced: key ? ` ${key.join(' ')} ` : null,
      nameCompact: joined && joined.length >= 6 ? joined : null,
    });
  }
  return { parties: prepared, known, byTaxCode };
}

function isPreparedMatchParties(value: readonly MatchParty[] | PreparedMatchParties): value is PreparedMatchParties {
  return !Array.isArray(value);
}

// Ranks the parties a line may be about. amount: the line's amount without its sign; invoices: invoices of the line's
// direction for exactly that amount; balances: parties whose open balance on the line's side equals it.
export function matchLine(
  line: { description: string; amount: string; ambiguous?: boolean | undefined; bookCurrency?: string | undefined },
  parties: readonly MatchParty[] | PreparedMatchParties,
  invoices: readonly MatchInvoice[],
  balances: readonly MatchBalance[],
  // The parties whose learned rule the line's text hits (bank-rules.ts, same org and legal entity as the line).
  learned: readonly string[] = [],
  // The parties whose learned rule the line's counterparty account number hits (#2402).
  accounts: readonly string[] = [],
  // The open invoices of the parties that owe at least the amount (#6649), for the two weakest reasons; left out where the line is not the one a person opens.
  open?: OpenInvoices,
  // The parties whose payment reminder's transfer note the line's text writes (#6709, reminder-memo.ts remindedParties, same org and legal entity as the line).
  reminded: readonly string[] = [],
  // The org's book currency for currency-aware high-value confidence capping (#12641); defaults to VND.
  bookCurrency?: string,
): LineMatch {
  const prepared = isPreparedMatchParties(parties) ? parties : prepareMatchParties(parties);
  const amount = new Decimal(line.amount).abs();
  const known = prepared.known;
  const byReason = new Map<BankMatchReason, MatchCandidate[]>(BANK_MATCH_REASONS.map((r) => [r, []]));
  const seen = new Set<string>();
  const add = (candidate: MatchCandidate) => {
    if (!known.has(candidate.partyId) || seen.has(candidate.partyId)) return;
    seen.add(candidate.partyId);
    byReason.get(candidate.reason)?.push(candidate);
  };

  // A note that is the code of a reminder really sent to the party names it: the strongest reason, added first so a party found by it keeps it.
  for (const partyId of reminded) add({ partyId, reason: 'reminder' });
  const codes = taxCodesIn(line.description);
  if (codes.length === 1) {
    const hits = prepared.byTaxCode.get((codes[0] as string).replace(/\s/g, ''));
    if (hits) {
      for (const hit of hits) add({ partyId: hit.id, reason: 'tax_code' });
    }
  } else if (codes.length > 1) {
    const hits: Array<{ idx: number; id: string }> = [];
    for (const c of codes) {
      const list = prepared.byTaxCode.get(c.replace(/\s/g, ''));
      if (list) hits.push(...list);
    }
    hits.sort((a, b) => a.idx - b.idx);
    for (const hit of hits) add({ partyId: hit.id, reason: 'tax_code' });
  }
  // An account that several parties were matched to (a payment gateway's settlement account, a shared account) points at none of them.
  const accountParties = [...new Set(accounts)];
  const knownAccountParty = accountParties.length === 1 ? accountParties[0] : undefined;

  // Deterministic LDY invoice transfer tag (#7910): only emit when the LDY tag matches a single unambiguous
  // invoice AND does not conflict with a known single-party counterparty account on the bank line.
  const ldyMatches = invoices.filter(
    (invoice) => matchesInvoiceTransferTag(line.description, invoice) && new Decimal(invoice.total).greaterThanOrEqualTo(amount),
  );
  if (ldyMatches.length === 1) {
    const only = ldyMatches[0] as MatchInvoice;
    if (knownAccountParty === undefined || knownAccountParty === only.partyId) {
      add({ partyId: only.partyId, reason: 'invoice', invoice: { series: only.series, number: only.number } });
    }
  } else if (ldyMatches.length === 0) {
    const numbers = numbersIn(line.description);
    for (const invoice of invoices) {
      const number = invoice.number.replace(/^0+(?=[0-9])/, '');
      if (numbers.has(number) && new Decimal(invoice.total).equals(amount)) {
        add({ partyId: invoice.partyId, reason: 'invoice', invoice: { series: invoice.series, number: invoice.number } });
      }
    }
  }
  if (knownAccountParty !== undefined) add({ partyId: knownAccountParty, reason: 'account' });
  for (const partyId of learned) add({ partyId, reason: 'learned' });
  const descriptionWords = words(line.description);
  const descriptionText = ` ${descriptionWords.join(' ')} `;
  const compact = descriptionWords.join('');
  for (const party of prepared.parties) {
    if (party.nameSpaced !== null && (descriptionText.includes(party.nameSpaced) || (party.nameCompact !== null && compact.includes(party.nameCompact)))) {
      add({ partyId: party.id, reason: 'name' });
    }
  }
  for (const b of balances) {
    if (new Decimal(b.balance).equals(amount)) add({ partyId: b.partyId, reason: 'balance' });
  }
  if (open?.complete) {
    // Exactly one open invoice of the amount in the whole entity: its party, whether or not its number is written (a number that is written gave `invoice` above).
    const ofAmount = open.invoices.filter((i) => new Decimal(i.total).equals(amount));
    const only = ofAmount.length === 1 ? ofAmount[0] : undefined;
    if (only) add({ partyId: only.partyId, reason: 'invoice_amount', invoice: { series: only.series, number: only.number } });
    // A set of one party's oldest open invoices that adds up to the amount (a single invoice is the reason above).
    const byParty = new Map<string, string[]>();
    for (const invoice of open.invoices) byParty.set(invoice.partyId, [...(byParty.get(invoice.partyId) ?? []), invoice.total]);
    for (const [partyId, totals] of byParty) {
      if (hasInvoiceSum(totals, amount.toFixed())) add({ partyId, reason: 'invoices_sum' });
    }
  }

  const candidates = BANK_MATCH_REASONS.flatMap((r) => byReason.get(r) ?? []).slice(0, MAX_CANDIDATES);
  const strongest = BANK_MATCH_REASONS.map((r) => byReason.get(r) ?? []).find((list) => list.length > 0) ?? [];
  const suggested = strongest.length === 1 ? (strongest[0] as MatchCandidate) : null;
  const confidence = evaluateBankMatchConfidence({
    reason: suggested ? suggested.reason : (strongest[0]?.reason ?? null),
    candidateCount: candidates.length,
    amount: amount.toFixed(),
    bookCurrency: bookCurrency ?? line.bookCurrency,
    isAmbiguous: Boolean(line.ambiguous) || strongest.length > 1,
  });
  return {
    suggested,
    candidates,
    confidenceTier: confidence.tier,
    confidenceScore: confidence.score,
    confidenceReasons: confidence.reasons,
  };
}

// Maximum calendar days between the two sides of an internal bank-to-bank transfer (#6764).
export const INTERNAL_TRANSFER_MAX_DAYS = 2;

export interface InternalTransferLine {
  id: string;
  bankAccount: string;
  legalEntityId: string;
  date: string;
  description: string;
  amount: string;
}

export interface InternalTransferPairCandidate {
  counterLineId: string;
  counterBankAccount: string;
  counterDate: string;
  counterDescription: string;
  amount: string;
  daysApart: number;
}

export interface CashBankTransferHint {
  kind: 'cash_deposit' | 'cash_withdrawal';
  counterAccountRoot: '111';
}

const MS_PER_DAY = 86_400_000;

// Signed calendar day difference (b - a) between two YYYY-MM-DD dates, timezone-free.
export function daysBetweenIsoDates(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number) as [number, number, number];
  const [by, bm, bd] = b.split('-').map(Number) as [number, number, number];
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / MS_PER_DAY);
}

// Pure detector for internal transfers between two of the org's own bank accounts (#6764):
// same exact decimal amount, opposite sign, two different bank accounts of the same legal entity, dates <= 2 days apart.
export function detectInternalTransferPairs(
  line: InternalTransferLine,
  candidates: readonly InternalTransferLine[],
): InternalTransferPairCandidate[] {
  const lineAmount = money(line.amount);
  if (lineAmount.isZero()) return [];
  const lineAbs = lineAmount.abs();
  const linePositive = lineAmount.isPositive();
  const lineIdLower = line.id.toLowerCase();

  const matches: InternalTransferPairCandidate[] = [];
  for (const cand of candidates) {
    if (cand.id.toLowerCase() === lineIdLower) continue;
    if (cand.legalEntityId !== line.legalEntityId) continue;
    if (cand.bankAccount === line.bankAccount) continue;
    const candAmount = money(cand.amount);
    if (candAmount.isZero()) continue;
    if (candAmount.isPositive() === linePositive) continue;
    if (!candAmount.abs().equals(lineAbs)) continue;
    const daysApart = Math.abs(daysBetweenIsoDates(line.date, cand.date));
    if (daysApart > INTERNAL_TRANSFER_MAX_DAYS) continue;
    matches.push({
      counterLineId: cand.id,
      counterBankAccount: cand.bankAccount,
      counterDate: cand.date,
      counterDescription: cand.description,
      amount: lineAbs.toFixed(),
      daysApart,
    });
  }
  matches.sort(
    (a, b) =>
      a.daysApart - b.daysApart ||
      a.counterDate.localeCompare(b.counterDate) ||
      a.counterBankAccount.localeCompare(b.counterBankAccount) ||
      a.counterLineId.localeCompare(b.counterLineId),
  );
  return matches;
}

const CASH_DEPOSIT_PHRASES: readonly string[] = [
  'nop tien mat',
  'gui tien mat',
  'nop tm',
  'nap tien mat',
  'nop quy vao ngan hang',
  'chuyen quy vao ngan hang',
  'cash deposit',
];

const CASH_WITHDRAWAL_PHRASES: readonly string[] = [
  'rut tien mat',
  'rut tm',
  'rut tien atm',
  'rut atm',
  'rut quy',
  'rut tien tai quay',
  'cash withdrawal',
];

// Pure detector for cash deposits (111 -> 112, money in) and cash withdrawals (112 -> 111, money out) on a single bank line (#6764).
export function detectCashBankTransfer(line: { description: string; amount: string }): CashBankTransferHint | null {
  const lineAmount = money(line.amount);
  if (lineAmount.isZero()) return null;
  const text = ` ${words(line.description).join(' ')} `;
  if (lineAmount.isPositive()) {
    return CASH_DEPOSIT_PHRASES.some((phrase) => text.includes(` ${phrase} `))
      ? { kind: 'cash_deposit', counterAccountRoot: '111' }
      : null;
  }
  return CASH_WITHDRAWAL_PHRASES.some((phrase) => text.includes(` ${phrase} `))
    ? { kind: 'cash_withdrawal', counterAccountRoot: '111' }
    : null;
}
