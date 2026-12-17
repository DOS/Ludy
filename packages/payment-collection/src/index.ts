// SPDX-License-Identifier: AGPL-3.0-only
export interface PaymentCollectionIntent {
  id: string;
  amount: string;
  status: 'pending' | 'completed' | 'cancelled';
}

export interface PaymentCollectionProvider {
  createLink(amount: string, reference: string): Promise<{ url: string; qrCode: string }>;
  createVirtualAccount(reference: string): Promise<{ accountId: string; bankName: string }>;
  closeVirtualAccount(accountId: string): Promise<void>;
  verifyWebhook(signature: string, timestamp: string, body: string, secret: string): boolean;
}
export * from './tingee.ts';
export * from './sandbox.ts';
