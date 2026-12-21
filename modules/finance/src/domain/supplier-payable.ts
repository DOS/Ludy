// SPDX-License-Identifier: AGPL-3.0-only
// Pure 331 ledger netting rules for the "Ask to pay" supplier payable list (#7608).
// A supplier's open 331 credit balance (per legal entity and deduplicated party) is first reserved for bills
// already covered by an approved supplier payment or pending payment proposal (oldest first), and the remaining
// balance is laid over unreserved bills newest first (FIFO: plain vouchers pay the oldest bills first), matching
// `allocateReceivable` in payment-reminder.ts. A bill is askable only when it has no active FX settlement and its
// full book total is still owed on 331.
import { Decimal, money } from '@ludy/l10n-vn';

export interface SupplierPayableCandidate {
  id: string;
  invoiceDate: string;
  invoiceSeries: string;
  invoiceNumber: string;
  total: string;
  isReserved: boolean;
  fxSettledBookVnd?: string | undefined;
  namedSettledVnd?: string | undefined;
  hasActiveFxSettlement: boolean;
}

function oldestFirst(a: SupplierPayableCandidate, b: SupplierPayableCandidate): number {
  return a.invoiceDate.localeCompare(b.invoiceDate) || a.id.localeCompare(b.id);
}

// Newest invoice first: later date, then larger numeric invoiceNumber, then invoiceSeries, then id.
// Matches `newestFirst` in payment-reminder.ts so the order never depends on database row order.
function newestFirst(a: SupplierPayableCandidate, b: SupplierPayableCandidate): number {
  if (a.invoiceDate !== b.invoiceDate) return a.invoiceDate < b.invoiceDate ? 1 : -1;
  const byNumber = b.invoiceNumber.localeCompare(a.invoiceNumber, 'en', { numeric: true });
  if (byNumber !== 0) return byNumber;
  const bySeries = b.invoiceSeries.localeCompare(a.invoiceSeries, 'en', { numeric: true });
  return bySeries !== 0 ? bySeries : b.id.localeCompare(a.id);
}

export function allocateAskablePayables(candidates: readonly SupplierPayableCandidate[], ledgerBalance: string): Set<string> {
  const askable = new Set<string>();
  let left = Decimal.max(money(ledgerBalance), 0);
  if (left.lessThanOrEqualTo(0)) return askable;

  const reserved: SupplierPayableCandidate[] = [];
  const unreserved: SupplierPayableCandidate[] = [];
  for (const candidate of candidates) {
    if (candidate.isReserved) reserved.push(candidate);
    else unreserved.push(candidate);
  }

  reserved.sort(oldestFirst);
  for (const c of reserved) {
    if (left.lessThanOrEqualTo(0)) break;
    const fxSettled = c.fxSettledBookVnd ? money(c.fxSettledBookVnd) : money(0);
    const namedSettled = c.namedSettledVnd ? money(c.namedSettledVnd) : money(0);
    const remainingBook = Decimal.max(money(c.total).minus(fxSettled).minus(namedSettled), 0);
    if (remainingBook.lessThanOrEqualTo(0)) continue;
    const take = Decimal.min(remainingBook, left);
    left = left.minus(take);
  }

  if (left.lessThanOrEqualTo(0)) return askable;

  unreserved.sort(newestFirst);
  for (const c of unreserved) {
    if (left.lessThanOrEqualTo(0)) break;
    const total = money(c.total);
    const fxSettled = c.fxSettledBookVnd ? money(c.fxSettledBookVnd) : money(0);
    const namedSettled = c.namedSettledVnd ? money(c.namedSettledVnd) : money(0);
    const remainingBook = Decimal.max(total.minus(fxSettled).minus(namedSettled), 0);
    if (remainingBook.lessThanOrEqualTo(0)) continue;
    const due = Decimal.min(left, remainingBook);
    left = left.minus(due);
    if (!c.hasActiveFxSettlement && due.equals(total)) {
      askable.add(c.id.toLowerCase());
    }
  }

  return askable;
}
