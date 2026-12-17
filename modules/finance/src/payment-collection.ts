// SPDX-License-Identifier: AGPL-3.0-only
import { CreatePaymentIntentSchema, AssignVirtualAccountSchema, PaymentWebhookUpdateSchema } from '@ludy/kernel-contract/payment-collection';

export async function registerPaymentCollectionCommands(runtime: any) {
  runtime.execute('finance.payment_collection.create_intent', CreatePaymentIntentSchema, async (payload: any) => {
    return { success: true };
  });
  
  runtime.execute('finance.payment_collection.assign_va', AssignVirtualAccountSchema, async (payload: any) => {
    return { success: true };
  });
  
  runtime.execute('finance.payment_collection.webhook_update', PaymentWebhookUpdateSchema, async (payload: any) => {
    // human approval still required to post journal entries
    return { success: true, proposed_receipt: true };
  });
}