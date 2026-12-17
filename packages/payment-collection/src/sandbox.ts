// SPDX-License-Identifier: AGPL-3.0-only
import type { PaymentCollectionProvider } from './index.ts';
import { createHmac, timingSafeEqual } from 'node:crypto';

export class SandboxPaymentCollection implements PaymentCollectionProvider {
  async createLink(_amount: string, reference: string) {
    return { url: 'http://localhost/sandbox-payment/' + reference, qrCode: 'sandbox-qr-' + reference };
  }
  
  async createVirtualAccount(reference: string) {
    return { accountId: 'sandbox-va-' + reference, bankName: 'Sandbox Bank' };
  }
  
  async closeVirtualAccount(_accountId: string) {
    return;
  }
  
  verifyWebhook(signature: string, timestamp: string, body: string, secret: string): boolean {
    const payload = timestamp + ':' + body;
    const hmac = createHmac('sha512', secret).update(payload).digest('hex');
    if (hmac.length !== 128 || signature.length !== 128) return false;
    return timingSafeEqual(Buffer.from(hmac, 'hex'), Buffer.from(signature, 'hex'));
  }
}
