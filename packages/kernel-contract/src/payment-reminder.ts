// SPDX-License-Identifier: AGPL-3.0-only
// Customer payment reminders (#2488, "nhắc thu nợ"): the overdue list, one customer's draft and the send. The finance module decides
// every rule (which invoices are overdue, for how much, the notice level, the facts of the mail); the screen shows the answer, lets a
// person edit the words around the facts and sends. Amounts are decimal strings in the org's book currency.
import { z } from 'zod';
import { zId } from './schemas.ts';

// The words a person edits stay this short; a reminder is not a letter.
export const PAYMENT_REMINDER_TEXT_MAX = 1000;
export const PAYMENT_REMINDER_SUBJECT_MAX = 200;
// The most customers one list shows, the longest overdue first.
export const PAYMENT_REMINDER_CUSTOMERS_MAX = 200;

export const zNoticeLevel = z.union([z.literal(1), z.literal(2), z.literal(3)]);
export const zReminderStage = z.enum(['pre_due_3d', 'due', 'overdue']);
export type ReminderStage = z.infer<typeof zReminderStage>;
export const zCadenceStage = z.enum(['upcoming_3d', 'overdue_7d', 'overdue_30d']);
export type CadenceStage = z.infer<typeof zCadenceStage>;
export const zReminderChannel = z.enum(['email', 'zalo_oa']);
export type ReminderChannel = z.infer<typeof zReminderChannel>;
export const zPreDueDays = z.number().int().min(1).max(14);
export const zReminderLang = z.enum(['vi', 'en']);

export const zReminderRecurringTemplate = z.object({
  id: zId,
  label: z.string(),
  frequency: z.string(),
  dayOfMonth: z.number().int(),
});
export type ReminderRecurringTemplate = z.infer<typeof zReminderRecurringTemplate>;

export const zReminderCollectionSnippet = z.object({
  paymentUrl: z.string().nullable(),
  vaBankCode: z.string().nullable(),
  vaAccountNumber: z.string().nullable(),
  vaAccountName: z.string().nullable(),
  text: z.string(),
});
export type ReminderCollectionSnippet = z.infer<typeof zReminderCollectionSnippet>;

export const zCadenceStageSummary = z.object({
  stage: zCadenceStage,
  count: z.number().int(),
  total: z.string(),
  partyIds: z.array(zId),
  recurringCount: z.number().int(),
  readySnippetCount: z.number().int(),
});
export type CadenceStageSummary = z.infer<typeof zCadenceStageSummary>;

export const zCadenceSummary = z.object({
  upcoming_3d: zCadenceStageSummary,
  overdue_7d: zCadenceStageSummary,
  overdue_30d: zCadenceStageSummary,
  totalCount: z.number().int(),
  totalAmount: z.string(),
});
export type CadenceSummary = z.infer<typeof zCadenceSummary>;

// The last reminder sent to the customer, and the notice level it was at.
export const zLastReminder = z.object({
  at: z.string(),
  level: zNoticeLevel,
  stage: zReminderStage.optional(),
  channel: zReminderChannel.optional(),
});

const zReminderForeignAmount = z.object({ currency: z.string(), amountDue: z.string() });

export const zPaymentReminderCustomer = z.object({
  partyId: zId,
  name: z.string(),
  // The customer's email as its party record has it; null means a reminder cannot be sent until one is added.
  email: z.string().nullable(),
  level: zNoticeLevel,
  lang: zReminderLang,
  invoiceCount: z.number().int(),
  // The most days any of the overdue invoices is late.
  daysOverdue: z.number().int(),
  // What the overdue invoices still owe in the book currency, and the balance on 131 no invoice covers (shown, never worded into a reminder).
  total: z.string(),
  foreignTotals: z.array(zReminderForeignAmount),
  hasForeignCurrency: z.boolean(),
  allForeignAmounts: z.boolean(),
  other: z.string(),
  lastReminder: zLastReminder.nullable(),
  // 3-stage reminder classification and Zalo OA availability (#7985, Wave 63b).
  stage: zReminderStage.optional(),
  noticeLevel: zNoticeLevel.nullable().optional(),
  zaloAvailable: z.boolean().optional(),
  zaloUnavailableReason: z.string().nullable().optional(),
  // Multi-stage cadence bucketing, recurring invoice template linkage, and ready Tingee snippet (#13047, Wave 28-1).
  cadenceStage: zCadenceStage.nullable().optional(),
  recurringTemplate: zReminderRecurringTemplate.nullable().optional(),
  collectionSnippet: zReminderCollectionSnippet.nullable().optional(),
});
export type PaymentReminderCustomer = z.infer<typeof zPaymentReminderCustomer>;

// A customer whose reminders are paused: when its pause ends (the last day with no reminder), the terms it set for itself (null: the org's), and what it owes.
export const zPausedCustomer = z.object({
  partyId: zId,
  name: z.string(),
  pausedUntil: z.string(),
  ownTermsDays: z.number().int().nullable(),
  invoiceCount: z.number().int(),
  total: z.string(),
  foreignTotals: z.array(zReminderForeignAmount),
  hasForeignCurrency: z.boolean(),
  allForeignAmounts: z.boolean(),
});

export type PausedCustomer = z.infer<typeof zPausedCustomer>;

export const zPaymentReminderList = z.object({
  currency: z.string(),
  customers: z.array(zPaymentReminderCustomer),
  // The list stopped at PAYMENT_REMINDER_CUSTOMERS_MAX.
  more: z.boolean(),
  // The org's payment terms in days (what the due dates of customers with no terms of their own use).
  termsDays: z.number().int(),
  // Customers with an overdue invoice whose reminders are paused: not in `customers`, no draft, no send.
  paused: z.array(zPausedCustomer),
  // 3-stage org collection defaults and per-stage counts (#7985, Wave 63b).
  preDueDays: zPreDueDays.optional(),
  enablePreDue: z.boolean().optional(),
  enableDueDay: z.boolean().optional(),
  defaultChannel: zReminderChannel.optional(),
  stageCounts: z
    .object({
      pre_due_3d: z.number().int(),
      due: z.number().int(),
      overdue: z.number().int(),
    })
    .optional(),
  // Deterministic 3-stage cadence advisor summary (#13047, Wave 28-1).
  cadenceSummary: zCadenceSummary.optional(),
});
export type PaymentReminderList = z.infer<typeof zPaymentReminderList>;

export const zReminderInvoiceView = z.object({
  id: zId,
  series: z.string(),
  number: z.string(),
  date: z.string(),
  dueDate: z.string(),
  daysOverdue: z.number().int(),
  amountDue: z.string(),
  currency: z.string(),
  foreignTotal: z.string().nullable(),
  foreignAmountDue: z.string().nullable(),
  // An invoice entered behind the opening balance (#6898): no e-invoice series, worded as "số dư đầu kỳ" in the reminder.
  opening: z.boolean().optional(),
  // Deterministic transfer tag (`LDY <series>-<number>`) and 25-char bank-safe wire tag for VietQR collection (#7910).
  transferTag: z.string().optional(),
  wireTag: z.string().optional(),
});
// A bank account of the org with a number recorded (#2183) the reminder can ask to be paid into, with the holder's name.
// `qr` (#6709) is the VietQR payload (EMVCo text) of a transfer of the total due to this account with the draft's memo, or null when none can be made: the account's bank is not recorded, the bank has no verified
// NAPAS BIN, the book currency is not VND or the total holds a foreign amount. The screen draws the picture; the mail never waits for it.
export const zReminderPayTo = z.object({ id: zId, bank: z.string(), number: z.string(), holder: z.string(), qr: z.string().nullable().optional() });

export const zPaymentReminderWords = z.object({
  subject: z.string(),
  greeting: z.string(),
  lead: z.string(),
  closing: z.string(),
});
export type PaymentReminderWords = z.infer<typeof zPaymentReminderWords>;

export const zPaymentReminderDraft = z.object({
  partyId: zId,
  name: z.string(),
  email: z.string().nullable(),
  currency: z.string(),
  // The legal entity the invoices are in: the sender the mail speaks for.
  org: z.string(),
  // The payment terms that dated its invoices, and the terms it set for itself (null: the org's).
  termsDays: z.number().int(),
  // The org's terms, which the customer's own replace.
  orgTermsDays: z.number().int(),
  ownTermsDays: z.number().int().nullable(),
  // A digest of the invoices of this draft: the send must name it, so it is held to the set the person reviewed.
  invoiceKey: z.string().regex(/^[0-9a-f]{64}$/),
  level: zNoticeLevel,
  lang: zReminderLang,
  invoices: z.array(zReminderInvoiceView),
  total: z.string(),
  foreignTotals: z.array(zReminderForeignAmount),
  hasForeignCurrency: z.boolean(),
  allForeignAmounts: z.boolean(),
  other: z.string(),
  lastReminder: zLastReminder.nullable(),
  // The fixed template words for this level and language; a drafted text replaces them only when it passes the same checks.
  words: zPaymentReminderWords,
  // The org's bank accounts with a recorded number in this entity, the first is the one a reminder asks for unless another is chosen.
  payTo: z.array(zReminderPayTo),
  // The transfer note the mail asks the customer to write (#6709): `LN` and eight characters, worked out from the org, the entity, the customer, the notice level and today; the bank matcher recognises it on the
  // statement. It holds no name, tax code, amount or free text. The mail prints the code of the day it is sent (a draft read before midnight and sent after it prints the new day's code).
  memo: z.string(),
  // 3-stage reminder metadata and Zalo OA availability (#7985, Wave 63b).
  stage: zReminderStage.optional(),
  noticeLevel: zNoticeLevel.nullable().optional(),
  defaultChannel: zReminderChannel.optional(),
  zaloAvailable: z.boolean().optional(),
  zaloUnavailableReason: z.string().nullable().optional(),
  // Multi-stage cadence bucketing, recurring invoice template linkage, and ready Tingee snippet (#13047, Wave 28-1).
  cadenceStage: zCadenceStage.nullable().optional(),
  recurringTemplate: zReminderRecurringTemplate.nullable().optional(),
  collectionSnippet: zReminderCollectionSnippet.nullable().optional(),
});
export type PaymentReminderDraft = z.infer<typeof zPaymentReminderDraft>;

export const zPaymentReminderSend = z.object({
  partyId: zId,
  legalEntityId: zId.optional(),
  // What the person reviewed: the notice level, the total owed and the invoices. When the books moved since (a payment, a day past a level), the send
  // is refused with STALE_REMINDER and the screen reads the draft again.
  level: zNoticeLevel,
  total: z.string().max(40),
  // The digest of the invoices of the draft; a send for a different set is stale too.
  invoiceKey: z.string().regex(/^[0-9a-f]{64}$/),
  subject: z.string().trim().min(1).max(PAYMENT_REMINDER_SUBJECT_MAX),
  greeting: z.string().trim().min(1).max(PAYMENT_REMINDER_TEXT_MAX),
  lead: z.string().trim().min(1).max(PAYMENT_REMINDER_TEXT_MAX),
  closing: z.string().trim().min(1).max(PAYMENT_REMINDER_TEXT_MAX),
  // The bank account number to ask to be paid into; null for none.
  payToId: zId.nullable(),
  // Sent anyway although a reminder of this level went out within the last days.
  confirm: z.boolean().optional(),
  // True when lead / closing came from AI drafting; the deterministic no-digit/no-link anti-BEC guard runs unconditionally on send regardless of these flags (#8256).
  aiLead: z.boolean().optional(),
  aiClosing: z.boolean().optional(),
  // 3-stage and multi-channel delivery selectors (#7985, Wave 63b; defaults to overdue + email when omitted).
  stage: zReminderStage.optional(),
  channel: zReminderChannel.optional(),
  // Pinned normalized recipient email at proposal/draft time (anti-BEC four-eyes guard, #13631):
  // when set, execution rejects fail-closed if the customer's current email differs.
  expectedRecipientEmail: z.string().trim().toLowerCase().pipe(z.email().max(320)).optional(),
});
export type PaymentReminderSend = z.infer<typeof zPaymentReminderSend>;

export const zPaymentReminderSent = z.object({
  messageId: zId,
  status: z.enum(['queued', 'sent', 'suppressed', 'failed']),
  level: zNoticeLevel,
  stage: zReminderStage.optional(),
  channel: zReminderChannel.optional(),
  logId: zId.optional(),
  externalMessageId: z.string().nullable().optional(),
});
export type PaymentReminderSent = z.infer<typeof zPaymentReminderSent>;

// The hint a person may type to steer the tone of the coworker's wording (one line).
export const PAYMENT_REMINDER_HINT_MAX = 200;
export const zPaymentReminderWordingAsk = z.object({
  partyId: zId,
  legalEntityId: zId.optional(),
  hint: z.string().trim().max(PAYMENT_REMINDER_HINT_MAX).optional(),
  stage: zReminderStage.optional(),
  channel: zReminderChannel.optional(),
});
// ai: used (words came back), off (the deployment has no model), busy (too many asks at once), budget (the org's AI budget of the month is spent), failed
// (the call failed or its text was refused). Without words the screen keeps the fixed template words.
export const zPaymentReminderWording = z.object({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed']),
  words: z.object({ lead: z.string(), closing: z.string() }).nullable(),
});
export type PaymentReminderWording = z.infer<typeof zPaymentReminderWording>;
// The org's settings for its reminders and a customer's own (#2488, slice 3). Terms are whole days, 1 to 365; a pause is the last day with no reminder.
export const zTermsDays = z.number().int().min(1).max(365);
export const zCollectionSetting = z.object({
  termsDays: zTermsDays,
  weeklyItem: z.boolean(),
  preDueDays: zPreDueDays.optional(),
  enablePreDue: z.boolean().optional(),
  enableDueDay: z.boolean().optional(),
  defaultChannel: zReminderChannel.optional(),
});
export type CollectionSetting = z.infer<typeof zCollectionSetting>;
export const zCustomerCollection = z.object({
  partyId: zId,
  termsDays: zTermsDays.nullable(),
  effectiveTermsDays: zTermsDays,
  pausedUntil: z.string().nullable(),
});
export type CustomerCollection = z.infer<typeof zCustomerCollection>;
// The most customers with custom payment terms one list returns, ordered by name then party id.
export const CUSTOMER_COLLECTION_MAX = 200;
export const zCustomerCollectionSummary = z.object({
  partyId: zId,
  name: z.string(),
  termsDays: zTermsDays,
  pausedUntil: z.string().nullable(),
  paused: z.boolean(),
});
export type CustomerCollectionSummary = z.infer<typeof zCustomerCollectionSummary>;
export const zCustomerCollectionList = z.object({
  orgTermsDays: zTermsDays,
  customers: z.array(zCustomerCollectionSummary),
  more: z.boolean(),
});
export type CustomerCollectionList = z.infer<typeof zCustomerCollectionList>;
// Only what is named changes: leaving a field out keeps it (lifting a pause keeps the customer's own terms).
// When keepLongerPausedUntil is true, an existing longer pausedUntil on the customer is preserved instead of shortened.
export const zCustomerCollectionSet = z.object({
  partyId: zId,
  termsDays: zTermsDays.nullable().optional(),
  pausedUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  keepLongerPausedUntil: z.boolean().optional(),
});

// Dynamic VietQR payload and deterministic LDY transfer tag for an open sales invoice (#7910).
export const zPaymentReminderVietQrInput = z.object({
  documentId: zId,
  legalEntityId: zId.optional(),
  payToId: zId.optional(),
});
export type PaymentReminderVietQrInput = z.infer<typeof zPaymentReminderVietQrInput>;

export const zPaymentReminderVietQrPayTo = z.object({
  id: zId,
  bank: z.string(),
  number: z.string(),
  holder: z.string(),
  qrPayload: z.string().nullable().optional(),
});
export type PaymentReminderVietQrPayTo = z.infer<typeof zPaymentReminderVietQrPayTo>;

export const zPaymentReminderVietQr = z.object({
  documentId: zId,
  partyId: zId,
  series: z.string(),
  number: z.string(),
  currency: z.string(),
  total: z.string(),
  amountDue: z.string(),
  dueDate: z.string().nullable().optional(),
  daysOverdue: z.number().int().optional(),
  transferTag: z.string().nullable().optional(),
  wireTag: z.string().nullable().optional(),
  qrPayload: z.string().nullable().optional(),
  payTo: z.array(zPaymentReminderVietQrPayTo).optional(),
});
export type PaymentReminderVietQr = z.infer<typeof zPaymentReminderVietQr>;
