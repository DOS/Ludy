// SPDX-License-Identifier: AGPL-3.0-only
// What the "Hoàn ứng" actions of the staff advances card start the forms with (#6916): the person's open balance as a credit on 141 naming them, in a general journal voucher (the person adds the expense lines), or as one counter
// line on 141 of a cash receipt (the money they hand back). Nothing is posted: both forms are proposals like any other, dated today, and the words say the form was started from an advance, not copied from a voucher.
import type { StaffAdvance } from '@ludy/kernel-contract';
import type { JournalCopy } from './journal-voucher.ts';
import type { VoucherCopyStart } from './vouchers.ts';

export const ADVANCE_ACCOUNT = '141';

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
