// SPDX-License-Identifier: AGPL-3.0-only
// A payment to a supplier approved in Ludy (#3113 S2, #3699). Ludy moves no money: an owner or an admin approves paying one received invoice to the bank account they saw, and the bank file and
// the bank-line match (S3) follow. The request for approval is a proposal (finance.supplier_payment.record, asked for through kernel.proposal.request with `purchaseDocumentId`); its payload names
// the account the approver sees (the bank, the last four digits, the day it was added) so a changed account makes the request stale. No number, holder or hash crosses any of these.
import { z } from 'zod';
import { zCashVoucherProposal, zId, zLocalDate } from './schemas.ts';

export const SUPPLIER_PAYMENT_COMMAND = 'finance.supplier_payment.record';
export const SUPPLIER_PAYMENT_KIND = 'finance.supplier_payment';
// `approved`: waiting to be paid (and exported, from payable_after on). `stale`: the supplier's account changed after the approval, so it can only be asked for again. `paid` follows the bank-line match (S3).
export const SUPPLIER_PAYMENT_STATUSES = ['approved', 'paid', 'cancelled', 'stale'] as const;
// How the supplier confirmed the account: by a channel known beforehand, never one that came with the change. Evidence only: it never shortens the 24-hour hold.
export const SUPPLIER_PAYMENT_CHANNELS = ['phone_on_file', 'in_person', 'email_on_file'] as const;
export const SUPPLIER_PAYMENT_HOLD_REASONS = ['new_account'] as const;

const zAmount = z.string().regex(/^(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,4})?$/);

export const zSupplierPaymentPrepare = z.strictObject({ purchaseDocumentId: z.uuid() });
// What the request for approval holds: the invoice, the supplier, the account the approver is shown and the amount. Parsed when the request is made and again at the approval.
export const zSupplierPaymentPayload = z.strictObject({
  purchaseDocumentId: z.uuid(),
  partyId: z.uuid(),
  accountId: z.uuid(),
  bankName: z.string().min(1).max(100),
  last4: z.string().regex(/^[0-9]{4}$/),
  // The day (Vietnam time) the account was added, so an approver sees a new one.
  accountAddedOn: z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/),
  amount: zAmount,
  currency: z.string().regex(/^[A-Z]{3}$/),
});
export type SupplierPaymentPayload = z.infer<typeof zSupplierPaymentPayload>;
export const zSupplierPaymentRecord = z.object({ payload: zSupplierPaymentPayload });

export const zSupplierPaymentListInput = z.strictObject({ partyId: z.uuid().optional() });
export const zSupplierPaymentConfirm = z.strictObject({ paymentId: z.uuid(), channel: z.enum(SUPPLIER_PAYMENT_CHANNELS) });
export const zSupplierPaymentCancel = z.strictObject({ paymentId: z.uuid(), reason: z.string().trim().min(1).max(300) });

export const zSupplierPayment = z.strictObject({
  id: z.uuid(),
  partyId: z.uuid(),
  purchaseDocumentId: z.uuid(),
  amount: z.string(),
  currency: z.string(),
  status: z.enum(SUPPLIER_PAYMENT_STATUSES),
  bankName: z.string(),
  // Four digits on un-erased accounts; `'****'` when a finished payment's supplier had bank data erased (#3738).
  last4: z.string().regex(/^(?:[0-9]{4}|\*{4})$/),
  approvedAt: z.string(),
  // Set when the 24-hour hold applies: the payment is not exported or paid before this time (the database clock).
  payableAfter: z.string().nullable(),
  holdReason: z.enum(SUPPLIER_PAYMENT_HOLD_REASONS).nullable(),
  confirmedAt: z.string().nullable(),
  confirmedChannel: z.enum(SUPPLIER_PAYMENT_CHANNELS).nullable(),
  staleAt: z.string().nullable(),
  cancelledAt: z.string().nullable(),
  paidAt: z.string().nullable(),
  // When a bank file with this payment was last handed over (the database clock) and how many times; a second file needs the caller's confirmation.
  exportedAt: z.string().nullable(),
  exportCount: z.number().int().min(0),
});
export type SupplierPayment = z.infer<typeof zSupplierPayment>;
export const zSupplierPaymentList = z.array(zSupplierPayment);

// The received invoices that can be asked for payment (#3113 S4b, #3701), owners and admins. Facts only, read from the books and the supplier's accounts: the supplier's name and the invoice's number,
// day and amount, whether the supplier has exactly one active bank account (`ready`), none or several, and the day of its latest account change when that is inside the last 30 days. Never a bank,
// a number or a holder. At most 100, oldest invoice first; `more` says that older ones were not all shown.
export const zSupplierPayable = z.strictObject({
  purchaseDocumentId: z.uuid(),
  partyId: z.uuid(),
  partyName: z.string().max(300),
  invoiceNumber: z.string().max(100),
  invoiceDate: zLocalDate,
  amount: zAmount,
  currency: z.string().regex(/^[A-Z]{3}$/),
  account: z.enum(['ready', 'none', 'many']),
  accountChangedOn: zLocalDate.nullable(),
});
export type SupplierPayable = z.infer<typeof zSupplierPayable>;
export const SUPPLIER_PAYABLE_MAX = 100;
export const zSupplierPayableList = z.strictObject({ items: z.array(zSupplierPayable).max(SUPPLIER_PAYABLE_MAX), more: z.boolean() });
export type SupplierPayableList = z.infer<typeof zSupplierPayableList>;

// The bank file of approved supplier payments (#3113 S3, #3700). `finance.supplier_payment.bank_file.get` is a sensitive query in the requesting owner's or admin's own context: its audit row is
// committed before it reads, it needs a second factor used in the last 5 minutes, and it opens the sealed holder and number of each payment's pinned account there and nowhere else. The answer is
// returned to the caller and never stored. One file holds the payments the caller names, all in one currency; a payment the file cannot carry refuses the whole file, naming the payment (never a number).
export const SUPPLIER_PAYMENT_BANK_FILE_MAX = 200;
// reexport: the caller confirms that a payment whose file was handed over before gets a second file (the first is named in the refusal otherwise).
export const zSupplierPaymentBankFileQuery = z.strictObject({ paymentIds: z.array(z.uuid()).min(1).max(SUPPLIER_PAYMENT_BANK_FILE_MAX), reexport: z.boolean().optional() });
export type SupplierPaymentBankFileQuery = z.infer<typeof zSupplierPaymentBankFileQuery>;
export const zSupplierPaymentBankFileRow = z.strictObject({
  seq: z.string(),
  holder: z.string(),
  account: z.string(),
  bank: z.string(),
  amount: zAmount,
  content: z.string(),
});
export const zSupplierPaymentBankFile = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  rows: z.array(zSupplierPaymentBankFileRow),
  total: zAmount,
});
export type SupplierPaymentBankFile = z.infer<typeof zSupplierPaymentBankFile>;
// The audit row of a handed-over file and the marker on each payment: the payments, a count and the currency, never a name, a number or an amount. reexport says the caller confirmed a second file.
export const zSupplierPaymentBankFileExport = z.strictObject({
  paymentIds: z.array(z.uuid()).min(1).max(SUPPLIER_PAYMENT_BANK_FILE_MAX),
  rows: z.number().int().min(1).max(SUPPLIER_PAYMENT_BANK_FILE_MAX),
  currency: z.string().regex(/^[A-Z]{3}$/),
  reexport: z.boolean().optional(),
});
export type SupplierPaymentBankFileExport = z.infer<typeof zSupplierPaymentBankFileExport>;

// MFA-gated VietQR scan-to-pay read for one approved VND supplier payment (#10711).
// Mirrors every security invariant of `finance.supplier_payment.bank_file.get`: owner/admin only,
// fresh MFA step-up (policy P11), before_read metadata-only audit, 24-hour new/changed-account hold
// on the database clock, and unsealing the pinned bank account strictly scoped to (org_id, legal_entity_id, party_id).
export const zSupplierPaymentVietQrQuery = z.strictObject({ paymentId: z.uuid(), reexport: z.boolean().optional() });
export type SupplierPaymentVietQrQuery = z.infer<typeof zSupplierPaymentVietQrQuery>;
export const zSupplierPaymentVietQrHandover = z.strictObject({ paymentId: z.uuid(), reexport: z.boolean().optional() });
export type SupplierPaymentVietQrHandover = z.infer<typeof zSupplierPaymentVietQrHandover>;
export const zSupplierPaymentVietQrHandoverResult = z.strictObject({ paymentId: z.uuid(), marked: z.literal(true) });
export type SupplierPaymentVietQrHandoverResult = z.infer<typeof zSupplierPaymentVietQrHandoverResult>;
export const zSupplierPaymentVietQr = z.strictObject({
  paymentId: z.uuid(),
  supplierName: z.string(),
  bankName: z.string(),
  bankBin: z.string().regex(/^[0-9]{6}$/),
  accountNumber: z.string(),
  accountHolder: z.string(),
  amount: zAmount,
  currency: z.literal('VND'),
  memo: z.string().regex(/^[A-Za-z0-9]{1,25}$/),
  qrPayload: z.string().min(12),
  invoiceNumber: z.string(),
  dueDate: zLocalDate.nullable(),
});
export type SupplierPaymentVietQr = z.infer<typeof zSupplierPaymentVietQr>;

// The settlement of an approved payment (#3113 S3c, #3700): a bank statement line that is the transfer of the payment records it as a payment voucher (giấy báo Nợ, Dr 331 with the supplier, Cr the
// bank account of the line) and the payment becomes `paid`, in one approved step. Ludy never moves money: the voucher records a transfer the business made. The request is a proposal
// (`finance.supplier_payment.settle.record`, asked for through kernel.proposal.request with the payment and the line); its payload is a voucher that names the payment, and the server builds every
// line and the amount from the payment, never from the requester.
export const SUPPLIER_PAYMENT_SETTLE_COMMAND = 'finance.supplier_payment.settle.record';
export const zSupplierPaymentSettlePrepare = z.strictObject({ paymentId: z.uuid(), bankLineId: zId });
export const zSupplierPaymentSettleProposal = zCashVoucherProposal.extend({ supplierPayment: z.strictObject({ paymentId: zId }) });
export type SupplierPaymentSettleProposal = z.infer<typeof zSupplierPaymentSettleProposal>;
// The payments an open money-out line may be: approved, exported, past the hold, of the line's amount and entity, with the line not before the day of the file. Code decides, by the amount; the
// description's words only rank. The beneficiary account is compared when the settlement is asked for (the refusal SUPPLIER_PAYMENT_ACCOUNT_MISMATCH), never here.
export const zBankSupplierCandidate = z.strictObject({
  paymentId: zId,
  partyId: zId,
  partyName: z.string(),
  invoiceNumber: z.string(),
  amount: zAmount,
  exportedAt: z.string(),
  reason: z.enum(['amount', 'amount_note']),
});
export type BankSupplierCandidate = z.infer<typeof zBankSupplierCandidate>;
export const zBankSupplierMatch = z.strictObject({
  bankLineId: zId,
  date: zLocalDate,
  candidates: z.array(zBankSupplierCandidate),
  // True when the line carries no beneficiary account number and 2+ approved, exported payments match its exact amount (#3788).
  ambiguous: z.boolean(),
  // Total approved, exported payments matching this line's amount, date and legal entity (may exceed candidates.length when > 20 match).
  matchCount: z.number().int().min(0),
});
export type BankSupplierMatch = z.infer<typeof zBankSupplierMatch>;
export const BANK_SUPPLIER_MATCH_BATCH_MAX = 100;
export const zBankSupplierMatchesInput = z.strictObject({
  bankLineIds: z.array(zId).max(BANK_SUPPLIER_MATCH_BATCH_MAX),
});
export type BankSupplierMatchesInput = z.infer<typeof zBankSupplierMatchesInput>;
export const zBankSupplierMatches = z.strictObject({
  matches: z.array(zBankSupplierMatch),
});
export type BankSupplierMatches = z.infer<typeof zBankSupplierMatches>;


// The facts behind the finance coworker's one line above the invoices to pay (#3113 S4c), summed by code from the list above and nothing else: how many invoices, their total in dong, the oldest invoice
// date, how many are of a supplier whose bank account changed recently, and the invoice suggested first (the oldest invoice date among those a person can ask for now; null when none can be asked
// for). They are null when there is no line to give: nothing waits, the list was cut short (`more`) or an invoice is not in dong, so a total or an "oldest" would not be the books' own.
export const zSupplierPayableFacts = z.strictObject({
  invoices: z.number().int().min(1).max(SUPPLIER_PAYABLE_MAX),
  total: zAmount,
  oldestDate: zLocalDate,
  onChangedAccount: z.number().int().min(0).max(SUPPLIER_PAYABLE_MAX),
  suggestedPurchaseDocumentId: z.uuid().nullable(),
});
export type SupplierPayableFacts = z.infer<typeof zSupplierPayableFacts>;
// The line the screen shows: the facts always when there are any (the core works with AI off), and the coworker's sentence when there is one. `ai` says why there is no sentence: `off` (no model),
// `busy` (too frequent), `budget` (the AI budget is spent), `failed` (the call failed or its text was refused; the reason is logged as a code, never the words) or `none` (there is nothing to say).
export const zSupplierPayableLineAsk = z.strictObject({ lang: z.enum(['vi', 'en']).optional() });
export type SupplierPayableLineAsk = z.infer<typeof zSupplierPayableLineAsk>;
export const zSupplierPayableLine = z.strictObject({
  facts: zSupplierPayableFacts.nullable(),
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed', 'none']),
  text: z.string().nullable(),
});
export type SupplierPayableLine = z.infer<typeof zSupplierPayableLine>;
