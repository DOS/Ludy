// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';

export const CreatePaymentIntentSchema = z.object({
  amount: z.string().regex(/^(?!0(\.0+)?$)\d+(\.\d+)?$/),
  currency: z.string(),
  referenceId: z.string()
});

export const AssignVirtualAccountSchema = z.object({
  accountId: z.string(),
  bankName: z.string(),
  referenceId: z.string()
});

export const PaymentWebhookUpdateSchema = z.object({
  transactionId: z.string(),
  amount: z.string(),
  referenceId: z.string(),
  timestamp: z.string(),
  signature: z.string()
});