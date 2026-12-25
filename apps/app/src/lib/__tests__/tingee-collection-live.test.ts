// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for live Tingee collection helpers (Wave 25-1, #12908).
import { describe, expect, it } from 'vitest';
import {
  buildReminderCollectionSnippet,
  collectionLiveWebhookUrl,
  collectionWebhookUrl,
  isIntentDispatchQueued,
  isVaDispatchQueued,
} from '../tingee-collection.ts';

describe('tingee-collection live helpers (#12908)', () => {
  it('builds live per-connection hookKey webhook URL and preserves sandbox orgId URL', () => {
    expect(collectionLiveWebhookUrl('https://api.ludy.vn/', 'tingee', 'AbCdEfGhIjKlMnOpQrStUv')).toBe(
      'https://api.ludy.vn/api/payment-collection/tingee/webhook/AbCdEfGhIjKlMnOpQrStUv',
    );
    expect(collectionWebhookUrl('https://api.ludy.vn/', 'sandbox', 'org-123')).toBe(
      'https://api.ludy.vn/api/payment-collection/sandbox/webhook/org-123',
    );
  });

  it('detects queued live dispatch state for polling', () => {
    expect(isIntentDispatchQueued({ dispatchStatus: 'queued' })).toBe(true);
    expect(isIntentDispatchQueued({ dispatchStatus: 'ready' })).toBe(false);
    expect(isIntentDispatchQueued({ dispatchStatus: 'failed' })).toBe(false);
    expect(isIntentDispatchQueued(null)).toBe(false);

    expect(isVaDispatchQueued({ dispatchStatus: 'queued' })).toBe(true);
    expect(isVaDispatchQueued({ dispatchStatus: 'ready' })).toBe(false);
    expect(isVaDispatchQueued(undefined)).toBe(false);
  });

  it('includes only live tingee links/VAs in customer reminder snippets and excludes sandbox', () => {
    const liveSnippet = buildReminderCollectionSnippet({
      locale: 'vi',
      paymentUrl: 'https://pay.tingee.vn/link-1',
      paymentProvider: 'tingee',
      va: { provider: 'tingee', bankCode: 'MB', accountNumber: '88001122', accountName: 'CONG TY ABC' },
    });
    expect(liveSnippet).toContain('https://pay.tingee.vn/link-1');
    expect(liveSnippet).toContain('MB - 88001122');

    const sandboxSnippet = buildReminderCollectionSnippet({
      locale: 'vi',
      paymentUrl: 'https://sandbox.tingee.ludy.local/pay/123',
      paymentProvider: 'sandbox',
      va: { provider: 'sandbox', bankCode: 'MB', accountNumber: '88881234', accountName: 'SANDBOX' },
    });
    expect(sandboxSnippet).toBe('');

    const queuedVaSnippet = buildReminderCollectionSnippet({
      locale: 'vi',
      va: {
        provider: 'tingee',
        bankCode: 'MB',
        accountNumber: 'PENDING-01900000-0000-7000-8000-000000000001',
        accountName: 'CONG TY ABC',
        dispatchStatus: 'queued',
      },
    });
    expect(queuedVaSnippet).toBe('');
  });
});
