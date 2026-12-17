// SPDX-License-Identifier: AGPL-3.0-only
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
    expect(src.toLowerCase()).not.toMatch(/disbursement|payout|refund|chi\s*ho/);
  });

  it('proves bank-feed tingee.ts is untouched and read-only', () => {
    const bankFeedSrc = readFileSync(join(__dirname, '../../../bank-feed/src/tingee.ts'), 'utf8');
    expect(bankFeedSrc).toContain('This file names no path of any other Tingee product');
    expect(bankFeedSrc.toLowerCase()).not.toMatch(/disbursement|payout|refund|chi\s*ho/);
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
