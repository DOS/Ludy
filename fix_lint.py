import os

path_sandbox = 'packages/payment-collection/src/sandbox.ts'
with open(path_sandbox, 'w') as f:
    f.write('''// SPDX-License-Identifier: AGPL-3.0-only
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
''')

path_tingee = 'packages/payment-collection/src/tingee.ts'
with open(path_tingee, 'w') as f:
    f.write('''// SPDX-License-Identifier: AGPL-3.0-only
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
''')

path_test = 'packages/payment-collection/test/tingee.test.ts'
with open(path_test, 'w') as f:
    f.write('''// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SandboxPaymentCollection } from '../src/sandbox.ts';
import { TingeePaymentCollection } from '../src/tingee.ts';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

describe('Payment Collection Adapters', () => {
  it('proves ZERO disbursement/payout endpoints in payment-collection', () => {
    const src = readFileSync(join(__dirname, '../src/tingee.ts'), 'utf8');
    expect(src.toLowerCase()).not.toMatch(/disbursement|payout|refund|chi\\s*ho/);
  });

  it('proves bank-feed tingee.ts is untouched and read-only', () => {
    const bankFeedSrc = readFileSync(join(__dirname, '../../../bank-feed/src/tingee.ts'), 'utf8');
    expect(bankFeedSrc).toContain('This file names no path of any other Tingee product');
    expect(bankFeedSrc.toLowerCase()).not.toMatch(/disbursement|payout|refund|chi\\s*ho/);
  });

  it('sandbox adapter verifies signature correctly', async () => {
    const sandbox = new SandboxPaymentCollection();
    const timestamp = '12345';
    const body = 'body';
    const secret = 'secret';
    const crypto = await import('node:crypto');
    const hmac = crypto.createHmac('sha512', secret).update(timestamp + ':' + body).digest('hex');
    expect(sandbox.verifyWebhook(hmac, timestamp, body, secret)).toBe(true);
    expect(sandbox.verifyWebhook('a'.repeat(128), timestamp, body, secret)).toBe(false);
  });
  
  it('tingee adapter signature verification works correctly with constant-time verify', async () => {
    const tingee = new TingeePaymentCollection(fetch as any, 'secret');
    const timestamp = '12345';
    const body = 'body';
    const secret = 'secret';
    const crypto = await import('node:crypto');
    const hmac = crypto.createHmac('sha512', secret).update(timestamp + ':' + body).digest('hex');
    expect(tingee.verifyWebhook(hmac, timestamp, body, secret)).toBe(true);
    expect(tingee.verifyWebhook('a'.repeat(128), timestamp, body, secret)).toBe(false);
  });
});
''')

path_fin = 'modules/finance/src/payment-collection.ts'
with open(path_fin, 'w') as f:
    f.write('''// SPDX-License-Identifier: AGPL-3.0-only
import { CreatePaymentIntentSchema, AssignVirtualAccountSchema, PaymentWebhookUpdateSchema } from '@ludy/kernel-contract/payment-collection';

export async function registerPaymentCollectionCommands(runtime: any) {
  runtime.execute('finance.payment_collection.create_intent', CreatePaymentIntentSchema, async (_payload: any) => {
    return { success: true };
  });
  
  runtime.execute('finance.payment_collection.assign_va', AssignVirtualAccountSchema, async (_payload: any) => {
    return { success: true };
  });
  
  runtime.execute('finance.payment_collection.webhook_update', PaymentWebhookUpdateSchema, async (_payload: any) => {
    // human approval still required to post journal entries
    return { success: true, proposed_receipt: true };
  });
}
''')

path_test_inv = 'apps/kernel/test/invariant/payment-collection-security.db.test.ts'
with open(path_test_inv, 'r') as f:
    inv = f.read()

inv = inv.replace("import { fileURLToPath } from 'node:url';\n", "")

with open(path_test_inv, 'w') as f:
    f.write(inv)

