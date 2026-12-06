// SPDX-License-Identifier: AGPL-3.0-only
// The brought-forward depreciation of the register against account 214 of the opening entry (#6792), as pure functions. An asset carried in with the opening balances (#6763) says how much it had
// depreciated and for how many months; nothing ties that amount to what the opening entry carries on 214, and the opening entry can be reversed and posted again on another date. This is a reconciliation for the
// accountant, not a refusal: a register entered before the opening entry is final is legitimate, so the difference is shown and the month close warns, and nothing is blocked.
// Per 214 account, the register's total (every asset with a brought-forward amount, an ended one too: it was in 214 at the opening date) is set against the opening entry's net credit on that account. An asset whose
// first month to post (its start month plus the months brought forward) is not the month after the opening entry in force was registered against another opening date, or against an opening entry that is gone.
// Amounts are decimal strings and the arithmetic is decimal.js; no JS number touches an amount.
import { BF_214_MISMATCH, BF_OPENING_MOVED } from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { addMonths, firstOfMonth } from './depreciation.ts';
import { canonical } from './money.ts';

// An asset of the register that carries a brought-forward amount: the fields the check reads.
export interface BroughtForwardAsset {
  id: string;
  name: string;
  accumulatedAccount: string | null;
  amount: string;
  // The months of use the opening entry carries for it, counted from its start month.
  broughtMonths: number;
  startMonth: string;
}

// The opening entry in force: its date and its net credit (credit less debit) per account of 214, whole-account codes as posted.
interface OpeningCredits {
  entryDate: string;
  byAccount: ReadonlyMap<string, string>;
}

interface AccountDifference {
  code: typeof BF_214_MISMATCH;
  account: string;
  // What the register's assets carry on the account, and what the opening entry carries; difference is registered less opening (above 0: the register states more than the entry).
  registered: string;
  opening: string;
  difference: string;
}

interface MovedAsset {
  code: typeof BF_OPENING_MOVED;
  assetId: string;
  name: string;
  // The first month its schedule posts (YYYY-MM), and the month the opening entry in force makes the first one, or null when there is no opening entry in force.
  scheduledFrom: string;
  openingFrom: string | null;
}

export interface OpeningDepreciationCheck {
  // The date of the opening entry in force, or null when there is none (reversed and not posted again).
  openingDate: string | null;
  // Every 214 account either side holds, with its two totals; `differences` are the rows where they differ.
  accounts: Array<{ account: string; registered: string; opening: string; difference: string }>;
  differences: AccountDifference[];
  moved: MovedAsset[];
  // What the checklist counts: accounts that differ plus assets registered against another opening date.
  open: number;
}

const monthOf = (date: string) => date.slice(0, 7);

// The first month Ludy posts for an opening entry dated `date` (YYYY-MM-DD): the month of the DAY AFTER it, as the register's create check computes it (fixed-assets.ts, checkBroughtForward). An opening date
// that is the last day of a month starts the next month; one on the 1st or mid-month starts that same month, and the months brought forward stop just before it.
export function firstPostedMonth(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 7);
}

export function openingDepreciationCheck(assets: readonly BroughtForwardAsset[], opening: OpeningCredits | null): OpeningDepreciationCheck {
  const registered = new Map<string, ReturnType<typeof money>>();
  for (const a of assets) {
    const account = a.accumulatedAccount ?? '214';
    registered.set(account, (registered.get(account) ?? money(0)).plus(money(a.amount)));
  }
  const codes = [...new Set([...registered.keys(), ...(opening ? opening.byAccount.keys() : [])])].sort();
  const accounts = codes.map((account) => {
    const reg = registered.get(account) ?? money(0);
    const open = money(opening?.byAccount.get(account) ?? '0');
    return { account, registered: canonical(reg), opening: canonical(open), difference: canonical(reg.minus(open)) };
  });
  // With no opening entry in force there is nothing to set the register against: the moved assets carry the finding, and the totals are not a difference.
  const differences: AccountDifference[] = opening ? accounts.filter((r) => !money(r.difference).isZero()).map((r): AccountDifference => ({ code: BF_214_MISMATCH, ...r })) : [];
  const openingFrom = opening ? firstPostedMonth(opening.entryDate) : null;
  const moved: MovedAsset[] = assets.flatMap((a): MovedAsset[] => {
    const scheduledFrom = monthOf(addMonths(firstOfMonth(a.startMonth), a.broughtMonths));
    return scheduledFrom === openingFrom ? [] : [{ code: BF_OPENING_MOVED, assetId: a.id, name: a.name, scheduledFrom, openingFrom }];
  });
  return { openingDate: opening?.entryDate ?? null, accounts, differences, moved, open: differences.length + moved.length };
}
