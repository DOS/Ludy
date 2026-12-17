// SPDX-License-Identifier: AGPL-3.0-only
import { defineCommand } from '@ludy/kernel-runtime';
import { CreatePaymentIntentSchema, AssignVirtualAccountSchema, PaymentWebhookUpdateSchema } from '@ludy/kernel-contract/payment-collection';

export const createIntent = defineCommand({
  name: 'finance.payment_collection.create_intent',
  schema: CreatePaymentIntentSchema,
  execute: async (_ctx, _payload) => {
    return { success: true };
  }
});

export const assignVa = defineCommand({
  name: 'finance.payment_collection.assign_va',
  schema: AssignVirtualAccountSchema,
  execute: async (_ctx, _payload) => {
    return { success: true };
  }
});

export const webhookUpdate = defineCommand({
  name: 'finance.payment_collection.webhook_update',
  schema: PaymentWebhookUpdateSchema,
  execute: async (_ctx, _payload) => {
    return { success: true, proposed_receipt: true };
  }
});

export const commands = [createIntent, assignVa, webhookUpdate];
