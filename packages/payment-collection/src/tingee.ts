// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PaymentCollectionProvider } from './index.ts';

export const TINGEE_PRODUCTION_HOST = 'open-api.tingee.vn';
export const TINGEE_UAT_HOST = 'uat-open-api.tingee.vn';
export const TINGEE_HOSTS: readonly string[] = [TINGEE_PRODUCTION_HOST];

export class TingeePaymentCollection implements PaymentCollectionProvider {
  constructor(private readonly fetchFn: typeof fetch, private readonly secretToken: string) {}
  
  async createLink(_amount: string, _reference: string) {
    // Only payment link creation.
    return { url: '', qrCode: '' };
  }
  
  async createVirtualAccount(_reference: string) {
    return { accountId: '', bankName: '' };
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
