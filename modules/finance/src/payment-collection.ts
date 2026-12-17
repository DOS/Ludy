// SPDX-License-Identifier: AGPL-3.0-only
import { defineCommand } from '@ludy/kernel-runtime';
import { CreatePaymentIntentSchema, AssignVirtualAccountSchema, PaymentWebhookUpdateSchema } from '@ludy/kernel-contract';

export const createIntent = defineCommand({
  name: 'finance.payment_collection.create_intent',
  input: CreatePaymentIntentSchema,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  handler: async (_ctx, _payload) => {
    return { success: true };
  }
});

export const assignVa = defineCommand({
  name: 'finance.payment_collection.assign_va',
  input: AssignVirtualAccountSchema,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  handler: async (_ctx, _payload) => {
    return { success: true };
  }
});

export const webhookUpdate = defineCommand({
  name: 'finance.payment_collection.webhook_update',
  input: PaymentWebhookUpdateSchema,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  handler: async (_ctx, _payload) => {
    return { success: true, proposed_receipt: true };
  }
});

export const commands = [createIntent, assignVa, webhookUpdate];
