// SPDX-License-Identifier: AGPL-3.0-only
// What the "Hoàn ứng" actions of the staff advances card start the forms with (#6916): the person's open balance as a credit on 141 naming them, in a general journal voucher (the person adds the expense lines), or as one counter
// line on 141 of a cash receipt (the money they hand back). Nothing is posted: both forms are proposals like any other, dated today, and the words say the form was started from an advance, not copied from a voucher.
import { isInflow, levelOneAccount, type StaffAdvance, type StaffAdvances, type VoucherType } from '@ludy/kernel-contract';
import { isZeroAmount, toUnits } from './decimal.ts';
import type { JournalCopy } from './journal-voucher.ts';
import { isVoucherAmount, normalizeAmount, type VoucherCopyStart } from './vouchers.ts';

export const ADVANCE_ACCOUNT = '141';

export interface PartyDuplicateRef {
  id: string;
  duplicates?: ReadonlyArray<{ id: string }> | undefined;
  duplicateOf?: string | null | undefined;
}

// Whether an account code is 141 or one of its sub-accounts (1411, 1412, ...).
export function isAdvanceAccount(account: string): boolean {
  return levelOneAccount(account.trim()) === ADVANCE_ACCOUNT;
}

// Follow duplicate-party folding (#887) to the kept party ID that finance.advance.list keys its open balances by.
// `orpc.parties.list` returns kept parties with their folded `duplicates` list; `duplicateOf` is also honored if present.
export function resolveKeptPartyId(partyId: string, parties?: ReadonlyArray<PartyDuplicateRef>): string {
  const trimmed = partyId.trim();
  if (!trimmed || !parties || parties.length === 0) return trimmed;
  const parentById = new Map<string, string>();
  for (const p of parties) {
    if (p.duplicateOf?.trim()) parentById.set(p.id, p.duplicateOf.trim());
    for (const dup of p.duplicates ?? []) {
      const dupId = dup.id.trim();
      if (dupId && dupId !== p.id) parentById.set(dupId, p.id);
    }
  }
  let current = trimmed;
  const seen = new Set<string>([current]);
  while (true) {
    const next = parentById.get(current);
    if (!next || seen.has(next)) return current;
    seen.add(next);
    current = next;
  }
}

// The kept party ID to check for an open advance when entering a cash/bank voucher (#6926): only outflow vouchers
// (cash_payment / bank_debit, which debit 141) with a named party and at least one 141* counter line.
export function voucherAdvancePartyIds(
  input: { type: VoucherType; partyId: string; lines: ReadonlyArray<{ account: string }> },
  parties?: ReadonlyArray<PartyDuplicateRef>,
): string[] {
  if (isInflow(input.type)) return [];
  const partyId = input.partyId.trim();
  if (!partyId) return [];
  if (!input.lines.some((l) => isAdvanceAccount(l.account))) return [];
  return [resolveKeptPartyId(partyId, parties)];
}

// The deduplicated kept party IDs to check for open advances when entering a general journal voucher (#6926): only
// lines that debit 141* (positive whole debit) and name a party; credit lines (settling an advance) are ignored.
export function journalAdvancePartyIds(
  lines: ReadonlyArray<{ account: string; partyId: string; debit: string }>,
  parties?: ReadonlyArray<PartyDuplicateRef>,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    if (!isAdvanceAccount(line.account)) continue;
    const rawPartyId = line.partyId.trim();
    if (!rawPartyId) continue;
    if (!isVoucherAmount(normalizeAmount(line.debit))) continue;
    const kept = resolveKeptPartyId(rawPartyId, parties);
    if (!seen.has(kept)) {
      seen.add(kept);
      out.push(kept);
    }
  }
  return out;
}

// Match the requested party IDs against the open advances returned by finance.advance.list, preserving order and
// ignoring any person whose balance is not strictly positive.
export function findOpenAdvancesForParties(data: StaffAdvances | undefined, partyIds: readonly string[]): StaffAdvance[] {
  if (!data || partyIds.length === 0) return [];
  const byId = new Map(data.persons.map((p) => [p.partyId, p]));
  const seen = new Set<string>();
  const matched: StaffAdvance[] = [];
  for (const id of partyIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const person = byId.get(id);
    if (!person) continue;
    if (isZeroAmount(person.balance) || toUnits(person.balance) <= 0n) continue;
    matched.push(person);
  }
  return matched;
}

export function settleByJournal(person: Pick<StaffAdvance, 'partyId' | 'balance'>, description: string, note: string): JournalCopy {
  return {
    description,
    note,
    lines: [
      { account: ADVANCE_ACCOUNT, debit: '', credit: person.balance, partyId: person.partyId },
      { account: '', debit: '', credit: '' },
    ],
  };
}

export function settleByCash(person: Pick<StaffAdvance, 'partyId' | 'balance'>, description: string, note: string): VoucherCopyStart {
  return { type: 'cash_receipt', cashAccount: '', partyId: person.partyId, personName: '', description, note, lines: [{ account: ADVANCE_ACCOUNT, amount: person.balance }] };
}
