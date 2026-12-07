// SPDX-License-Identifier: AGPL-3.0-only
// Balance confirmation letter per customer or supplier (bien ban doi chieu cong no, issue #6815).
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const PARTY_BALANCE_CONFIRMATION_ACCOUNTS = ['131', '331'] as const;
export const zPartyBalanceConfirmationAccount = z.enum(PARTY_BALANCE_CONFIRMATION_ACCOUNTS);
export type PartyBalanceConfirmationAccount = z.infer<typeof zPartyBalanceConfirmationAccount>;

export const PARTY_BALANCE_CONFIRMATION_ROLES = ['customer', 'supplier', 'both'] as const;
export const zPartyBalanceConfirmationRole = z.enum(PARTY_BALANCE_CONFIRMATION_ROLES);
export type PartyBalanceConfirmationRole = z.infer<typeof zPartyBalanceConfirmationRole>;

export const zPartyBalanceConfirmationInput = z
  .strictObject({
    legalEntityId: zId.optional(),
    partyId: zId,
    accountCode: zPartyBalanceConfirmationAccount.optional(),
    fromDate: zLocalDate,
    asOfDate: zLocalDate,
  })
  .refine((i) => i.fromDate <= i.asOfDate, {
    message: 'fromDate must be on or before asOfDate',
    path: ['asOfDate'],
  });
export type PartyBalanceConfirmationInput = z.infer<typeof zPartyBalanceConfirmationInput>;

export const zPartyBalanceConfirmationOpenInvoice = z.object({
  id: zId,
  series: z.string(),
  number: z.string(),
  date: zLocalDate,
  dueDate: zLocalDate,
  dueDateEstimated: z.boolean(),
  currency: z.string(),
  total: z.string(),
  settled: z.string(),
  remaining: z.string(),
});
export type PartyBalanceConfirmationOpenInvoice = z.infer<typeof zPartyBalanceConfirmationOpenInvoice>;

export const zPartyBalanceConfirmationSignatureBlock = z.object({
  title: z.string(),
  partyName: z.string(),
  roleLabel: z.string(),
});
export type PartyBalanceConfirmationSignatureBlock = z.infer<typeof zPartyBalanceConfirmationSignatureBlock>;

export const zPartyBalanceConfirmation = z.object({
  legalEntityId: zId,
  accountCode: zPartyBalanceConfirmationAccount,
  fromDate: zLocalDate,
  asOfDate: zLocalDate,
  currency: z.string(),
  entity: z.object({
    id: zId,
    name: z.string(),
    taxCode: z.string().nullable(),
    address: z.string().nullable(),
  }),
  party: z.object({
    id: zId,
    name: z.string(),
    taxCode: z.string().nullable(),
    address: z.string().nullable(),
    role: zPartyBalanceConfirmationRole,
  }),
  summary: z.object({
    openingBalance: z.string(),
    periodDebit: z.string(),
    periodCredit: z.string(),
    closingBalance: z.string(),
    unlinkedBalance: z.string(),
  }),
  openInvoices: z.array(zPartyBalanceConfirmationOpenInvoice),
  signatures: z.object({
    entitySide: zPartyBalanceConfirmationSignatureBlock,
    counterpartySide: zPartyBalanceConfirmationSignatureBlock,
  }),
  wording: z.object({
    title: z.string(),
    subtitle: z.string(),
    confirmationStatement: z.string(),
    practiceNote: z.string(),
  }),
});
export type PartyBalanceConfirmation = z.infer<typeof zPartyBalanceConfirmation>;
