// SPDX-License-Identifier: AGPL-3.0-only
// What the "Hoàn ứng" actions of the staff advances card start the forms with (#6916, #6927): the person's open balance as a credit on 141 naming them, in a general journal voucher (the person adds the expense lines or
// starts from selected purchase documents: Dr 331 per document supplier, Cr 141 for the employee), or as one counter line on 141 of a cash receipt (the money they hand back). Nothing is posted: both forms are proposals
// like any other, dated today, and the words say the form was started from an advance, not copied from a voucher.
import { ADVANCE_SETTLE_SELECTED_MAX, type AdvanceSettleCandidate, type StaffAdvance } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import type { JournalCopy } from './journal-voucher.ts';
import type { VoucherCopyStart } from './vouchers.ts';

export const ADVANCE_ACCOUNT = '141';
export const PAYABLE_ACCOUNT = '331';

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

export function settleByPurchaseDocuments(
  person: Pick<StaffAdvance, 'partyId' | 'balance'>,
  documents: readonly Pick<AdvanceSettleCandidate, 'documentId' | 'supplierPartyId' | 'total'>[],
  description: string,
  note: string,
): JournalCopy {
  const capped = documents.slice(0, ADVANCE_SETTLE_SELECTED_MAX);
  if (capped.length === 0) {
    return settleByJournal(person, description, note);
  }
  let sum: InstanceType<typeof Decimal> = new Decimal(0);
  const debitLines: JournalCopy['lines'] = [];
  for (const doc of capped) {
    const amt: InstanceType<typeof Decimal> = new Decimal(doc.total);
    if (!amt.isFinite() || !amt.greaterThan(0)) continue;
    sum = sum.plus(amt);
    debitLines.push({
      account: PAYABLE_ACCOUNT,
      debit: amt.toFixed(0),
      credit: '',
      partyId: doc.supplierPartyId,
    });
  }
  if (debitLines.length === 0) {
    return settleByJournal(person, description, note);
  }
  return {
    description,
    note,
    lines: [
      ...debitLines,
      { account: ADVANCE_ACCOUNT, debit: '', credit: sum.toFixed(0), partyId: person.partyId },
    ],
  };
}

export function settleByCash(person: Pick<StaffAdvance, 'partyId' | 'balance'>, description: string, note: string): VoucherCopyStart {
  return { type: 'cash_receipt', cashAccount: '', partyId: person.partyId, personName: '', description, note, lines: [{ account: ADVANCE_ACCOUNT, amount: person.balance }] };
}
