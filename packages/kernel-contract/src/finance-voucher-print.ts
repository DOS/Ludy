// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { zId } from './schemas.ts';

export const zFinanceVoucherPrintPayloadInput = z.object({
  id: zId,
});
export type FinanceVoucherPrintPayloadInput = z.infer<typeof zFinanceVoucherPrintPayloadInput>;

export const zFinanceVoucherPrintPayloadLine = z.object({
  debitAccount: z.string().nullable(),
  creditAccount: z.string().nullable(),
  amount: z.string(),
  currency: z.string(),
  memo: z.string().nullable(),
  itemName: z.string().nullable().optional(),
  unit: z.string().nullable().optional(),
  quantity: z.string().nullable().optional(),
  unitPrice: z.string().nullable().optional(),
});
export type FinanceVoucherPrintPayloadLine = z.infer<typeof zFinanceVoucherPrintPayloadLine>;

export const zFinanceVoucherPrintPayloadResult = z.object({
  template: z.enum(['01-TT', '02-TT', 'UNC', '01-VT', '02-VT']),
  companyName: z.string(),
  companyTaxCode: z.string().nullable(),
  companyAddress: z.string().nullable(),
  voucherCode: z.string(),
  voucherDate: z.string(),
  partyName: z.string().nullable(),
  partyAddress: z.string().nullable(),
  reason: z.string().nullable(),
  totalAmount: z.string(),
  currency: z.string(),
  amountInWords: z.string().nullable(),
  lines: z.array(zFinanceVoucherPrintPayloadLine),
  signatures: z.array(z.string()),
  draftWatermark: z.boolean(),
  watermarkKind: z.enum(['draft', 'reversed', 'voided']).optional(),
});
export type FinanceVoucherPrintPayloadResult = z.infer<typeof zFinanceVoucherPrintPayloadResult>;
