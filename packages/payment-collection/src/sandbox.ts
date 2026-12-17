// SPDX-License-Identifier: AGPL-3.0-only
import type { PaymentCollectionProvider } from './index.ts';

export class SandboxPaymentCollection implements PaymentCollectionProvider {
  async createLink(amount: string, reference: string) {
    return { url: 'http://localhost/sandbox-payment', qrCode: 'sandbox-qr' };
  }
  
  async createVirtualAccount(reference: string) {
    return { accountId: 'sandbox-va', bankName: 'Sandbox Bank' };
  }
  
  async closeVirtualAccount(accountId: string) {
    return;
  }
  
  verifyWebhook(signature: string, timestamp: string, body: string, secret: string): boolean {
    return true; // Always succeeds for sandbox
  }
}