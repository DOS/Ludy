// SPDX-License-Identifier: AGPL-3.0-only
// The entry the year-end revaluation worksheet turns into (#6934, slice 2 of #6896): the lines of a general journal voucher pre-filled from the worksheet, dated the reporting date. Pure: nothing is posted here. The
// person opens the existing journal voucher form with these lines, and it goes out as a proposal like any other (finance.journal_voucher.record, approved in the Inbox).
// The description opens with the key (fxRevalKey in the contract) so the server can refuse a second entry for the entity and date. Rules (docs/plan/fx-revaluation.md; TT133/2016 Điều 52 khoản 1.4.2 and khoản 3, TT99/2025 Phụ lục II TK 413 mục 1.5.2 and 4.2):
//  - Each counted row has a difference d within the book currency's ISO 4217 minor units (whole dong for VND, up to 2 decimals for USD/EUR/GBP/SGD, up to 3 for KWD/BHD), positive for a gain and negative for a loss, for an asset (revalued less book) and a liability (book less revalued) alike. Its line sits on the row's own account:
//    Dr for a gain, Cr for a loss (an asset gain raises the asset, a liability gain lowers the liability).
//  - TT99: straight to 515 (Cr, all the gains) and 635 (Dr, all the losses).
//  - TT133: through 413, gross (Cr 413 for the gains, Dr 413 for the losses), then the net closed out of 413: Dr 413 and Cr 515 for a net gain, Dr 635 and Cr 413 for a net loss. 413 ends at nil.
// Lines are grouped per account and party (the net of the group) so the entry fits the voucher's line limit; an entry that still does not fit is refused, never cut. Rates are typed, never fixed or fetched.
import { JOURNAL_VOUCHER_MAX_LINES, fxRevalKey, isInternationalRegime, needsParty, parseFxRevalKey, type FxRevaluation, type FxRevaluationRow } from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { fxMinorUnits } from './fx-revaluation.ts';
import type { JournalCopy } from './journal-voucher.ts';

export const FX_REVAL_SOURCE_TYPE = 'finance.journal_voucher';
export const FX_DESCRIPTION_MAX = 300;

// The accounts the counter lines use. 413 has no sub-account under TT133 (khoản 3); international regimes post directly to 7050 (FX Gain) / 7150 (FX Loss).
export const FX_ACCOUNTS = { revaluation: '413', gain: '515', loss: '635' } as const;
export const FX_INTL_ACCOUNTS = { revaluation: '3300', gain: '7050', loss: '7150' } as const;
const FX_REVAL_ACCOUNT = /^(413|515|635|3300|7050|7150)/;

export interface FxVoucherLine {
  account: string;
  partyId: string;
  debit: string;
  credit: string;
  memo: string;
}

export interface FxVoucherStart {
  date: string;
  description: string;
  lines: FxVoucherLine[];
}

// Why no entry is offered: a row waits for a rate, the list of open invoices was cut, every difference is nil, the lines do not fit one voucher, an invoice row has no party, or a difference exceeds the book currency's ISO 4217 minor units (nothing is rounded or cut silently).
export type FxVoucherBlock = 'needs_rate' | 'truncated' | 'nothing_to_post' | 'too_many_lines' | 'party_missing' | 'not_whole';

export type FxVoucherResult = { ok: true; voucher: FxVoucherStart } | { ok: false; block: FxVoucherBlock };

export interface FxVoucherOptions {
  body: string;
  bookCurrency?: string | undefined;
}

const DECIMAL_AMOUNT = /^-?\d+(?:\.\d+)?$/;

function parseScaleCheckedDecimal(value: string, maxDecimals: number): DecimalValue | null {
  const trimmed = value.trim();
  if (!DECIMAL_AMOUNT.test(trimmed)) return null;
  const parsed = new Decimal(trimmed);
  if (!parsed.isFinite()) return null;
  if (parsed.decimalPlaces() > maxDecimals) return null;
  return parsed;
}

function canonicalAmount(value: DecimalValue): string {
  const fixed = value.toFixed();
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}

interface Group {
  account: string;
  partyId: string;
  net: DecimalValue;
  count: number;
  // currency -> rate, in the order met
  rates: Map<string, string | null>;
}

const side = (amount: DecimalValue): { debit: string; credit: string } =>
  amount.greaterThan(0) ? { debit: canonicalAmount(amount), credit: '' } : { debit: '', credit: canonicalAmount(amount.abs()) };

// The description: the marker and the words first, then the regime and the rates used; the details are cut with an ellipsis when it would pass the limit, the marker and the regime never.
function describe(view: FxRevaluation, body: string): string {
  const head = `${fxRevalKey(view.asOf)} ${body.trim()}`;
  const regime =
    view.regime === 'tt99'
      ? 'TT99'
      : view.regime === 'us_gaap'
        ? 'US GAAP'
        : view.regime === 'uk_gaap'
          ? 'UK GAAP'
          : view.regime === 'ifrs_sme'
            ? 'IFRS SME'
            : 'TT133';
  const rates = view.currencies.filter((c) => c.rate !== null).map((c) => `${c.currency} ${c.rate}`);
  const details = [...rates, ...(view.bankName ? [view.bankName] : [])].join('; ');
  const tail = (d: string) => ` (${regime}${d ? `; ${d}` : ''})`;
  const full = head + tail(details);
  if (full.length <= FX_DESCRIPTION_MAX) return full;
  const room = FX_DESCRIPTION_MAX - head.length - tail('').length - 3;
  if (room > 0) return `${head}${tail(`${details.slice(0, room)}…`)}`.slice(0, FX_DESCRIPTION_MAX);
  return `${head.slice(0, FX_DESCRIPTION_MAX - tail('').length)}${tail('')}`;
}

export function fxRevaluationVoucher(view: FxRevaluation, options: FxVoucherOptions): FxVoucherResult {
  if (view.truncated) return { ok: false, block: 'truncated' };
  if (view.needsRate > 0) return { ok: false, block: 'needs_rate' };
  const live = view.rows.filter((r): r is FxRevaluationRow & { difference: string } => !r.excluded && r.difference !== null);
  const intl = isInternationalRegime(view.regime);
  const scale = fxMinorUnits(options.bookCurrency);
  const parsedLive: Array<{ row: FxRevaluationRow & { difference: string }; diff: DecimalValue }> = [];
  for (const row of live) {
    const diff = parseScaleCheckedDecimal(row.difference, scale);
    if (diff === null) return { ok: false, block: 'not_whole' };
    parsedLive.push({ row, diff });
  }
  const counted = parsedLive.filter((entry) => !entry.diff.isZero());
  if (counted.length === 0) return { ok: false, block: 'nothing_to_post' };

  let gains = new Decimal(0);
  let losses = new Decimal(0);
  const groups = new Map<string, Group>();
  for (const { row, diff: d } of counted) {
    if (d.greaterThan(0)) gains = gains.plus(d);
    else losses = losses.plus(d.abs());
    const partyId = row.partyId ?? '';
    if (needsParty(row.account, view.regime) && !partyId) return { ok: false, block: 'party_missing' };
    const key = `${row.account}\u0000${partyId}`;
    const group = groups.get(key) ?? { account: row.account, partyId, net: new Decimal(0), count: 0, rates: new Map() };
    group.net = group.net.plus(d);
    group.count += 1;
    group.rates.set(row.currency, row.rate);
    groups.set(key, group);
  }

  const lines: FxVoucherLine[] = [...groups.values()]
    .filter((g) => !g.net.isZero())
    .sort((a, b) => (a.account === b.account ? a.partyId.localeCompare(b.partyId) : a.account.localeCompare(b.account)))
    .map((g) => ({
      account: g.account,
      partyId: g.partyId,
      ...side(g.net),
      memo: [...g.rates].map(([currency, rate]) => `${currency}${rate ? ` @ ${rate}` : ''}`).join(', ') + ` x${g.count}`,
    }));

  // Under TT133 the gains and losses meet in 413 and only the net moves: when every group nets to nil there is nothing to post (a Cr 413 against a Dr 413 would be a voucher that does nothing).
  if (view.regime === 'tt133' && lines.length === 0) return { ok: false, block: 'nothing_to_post' };

  const counter = (account: string, amount: DecimalValue, debit: boolean): FxVoucherLine => ({
    account,
    partyId: '',
    debit: debit ? canonicalAmount(amount) : '',
    credit: debit ? '' : canonicalAmount(amount),
    memo: '',
  });
  const { revaluation, gain, loss } = intl ? FX_INTL_ACCOUNTS : FX_ACCOUNTS;
  if (view.regime === 'tt99' || intl) {
    if (gains.greaterThan(0)) lines.push(counter(gain, gains, false));
    if (losses.greaterThan(0)) lines.push(counter(loss, losses, true));
  } else {
    if (gains.greaterThan(0)) lines.push(counter(revaluation, gains, false));
    if (losses.greaterThan(0)) lines.push(counter(revaluation, losses, true));
    const net = gains.minus(losses);
    if (net.greaterThan(0)) {
      lines.push(counter(revaluation, net, true));
      lines.push(counter(gain, net, false));
    } else if (net.lessThan(0)) {
      lines.push(counter(loss, net.abs(), true));
      lines.push(counter(revaluation, net.abs(), false));
    }
  }
  if (lines.length > JOURNAL_VOUCHER_MAX_LINES) return { ok: false, block: 'too_many_lines' };
  return { ok: true, voucher: { date: view.asOf, description: describe(view, options.body), lines } };
}

// The card's state, not the guard: the posted entry made from the worksheet for the date, to show a link instead of the button. The guard is the server's (refuseSecondFxRevaluation: a second entry, or a second proposal,
// for the entity and date is refused at the request and at the approval). This looks at the entries the caller read (finance.journal.list for the entity and date), keeps the journal vouchers that are not reversals
// and were not reversed, and matches the key (fxRevalKey) anywhere in the description, as the server does. A reversed entry no longer counts, so the entry can be made again.
export interface FxEntryLike {
  id: string;
  description: string;
  sourceType: string;
  lines: ReadonlyArray<{ accountCode: string }>;
  reverses: unknown;
  reversedBy: unknown;
}

export function fxVoucherToJournalCopy(voucher: FxVoucherStart, note: string): JournalCopy {
  return {
    date: voucher.date,
    description: voucher.description,
    note,
    lines: voucher.lines.map((l) => ({
      account: l.account,
      debit: l.debit,
      credit: l.credit,
      ...(l.partyId ? { partyId: l.partyId } : {}),
      ...(l.memo ? { memo: l.memo } : {}),
    })),
  };
}

export function postedFxRevaluation<T extends FxEntryLike>(entries: readonly T[], asOf: string): T | null {
  // As the server counts it: a journal voucher with the key and a line on 413, 515 or 635 (or a sub-account), not a reversal and not reversed.
  const revaluation = (e: FxEntryLike) => e.lines.some((l) => FX_REVAL_ACCOUNT.test(l.accountCode));
  return entries.find((e) => e.sourceType === FX_REVAL_SOURCE_TYPE && !e.reverses && !e.reversedBy && parseFxRevalKey(e.description) === asOf && revaluation(e)) ?? null;
}
