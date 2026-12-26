// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  BankFeedError,
  PLAID_PRODUCTION_HOST,
  PLAID_SANDBOX_HOST,
  PlaidError,
  allowlistedFetch,
  bankFeedHostedProviders,
  firstDayStillFetched,
  parsePlaidSecret,
  plaidBankFeed,
  type Fetch,
} from '../src/index.ts';

const SECRET = JSON.stringify({
  accessToken: 'access-sandbox-secret-token-123',
  clientId: 'plaid-client-id-abc',
  secret: 'plaid-secret-xyz',
});

function jsonResponse(body: unknown, status = 200): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, { status, headers: { 'content-type': 'application/json' } });
}

describe('plaidBankFeed', () => {
  it('creates a strictly read-only link token with products=["transactions"] only', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl: Fetch = async (url, init) => {
      calls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      return jsonResponse({ link_token: 'link-sandbox-abc123', expiration: '2026-12-26T00:00:00Z' });
    };
    const adapter = plaidBankFeed({ fetch: allowlistedFetch([PLAID_SANDBOX_HOST], fetchImpl), host: PLAID_SANDBOX_HOST });
    const out = await adapter.createLinkToken({
      clientId: 'plaid-client-id-abc',
      secret: 'plaid-secret-xyz',
      clientUserId: 'org-1',
      clientName: 'Ludy',
      countryCodes: ['US', 'CA', 'GB', 'XX'],
    });
    expect(out).toEqual({ linkToken: 'link-sandbox-abc123', expiration: '2026-12-26T00:00:00Z' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://sandbox.plaid.com/link/token/create');
    expect(calls[0]?.body.products).toEqual(['transactions']);
    expect(calls[0]?.body.country_codes).toEqual(['US', 'CA', 'GB']);
  });

  it('exchanges a public_token for an access_token and item_id', async () => {
    const fetchImpl: Fetch = async (url) => {
      expect(url).toBe('https://production.plaid.com/item/public_token/exchange');
      return jsonResponse({ access_token: 'access-prod-999', item_id: 'item-prod-777' });
    };
    const adapter = plaidBankFeed({
      fetch: allowlistedFetch([PLAID_PRODUCTION_HOST], fetchImpl),
      clientId: 'cid',
      secret: 'sec',
    });
    const out = await adapter.exchangePublicToken({ publicToken: 'public-prod-111' });
    expect(out).toEqual({ accessToken: 'access-prod-999', itemId: 'item-prod-777' });
  });

  it('lists accounts with opaque accountNumber="" so digits of account_id are never read', async () => {
    const fetchImpl: Fetch = async (url) => {
      expect(url).toBe('https://production.plaid.com/accounts/get');
      return jsonResponse({
        accounts: [
          {
            account_id: 'acc_1234567890',
            name: 'Mercury Checking',
            mask: '4321',
            balances: { iso_currency_code: 'USD' },
          },
        ],
      });
    };
    const adapter = plaidBankFeed({ fetch: allowlistedFetch([PLAID_PRODUCTION_HOST], fetchImpl) });
    const accounts = await adapter.accounts(SECRET);
    expect(accounts).toEqual([
      {
        externalAccountId: 'acc_1234567890',
        displayName: 'Mercury Checking (••••4321) USD',
        accountNumber: '',
        currency: 'USD',
      },
    ]);
  });

  it('pulls /transactions/sync with exact JSON decimal parsing, sign inversion, opaque cursor, and skips pending', async () => {
    const rawJson = `{
      "added": [
        {"account_id": "acc_1", "transaction_id": "tx_out", "date": "2026-12-20", "amount": 12345678901234.55, "name": "AWS Cloud", "merchant_name": "Amazon Web Services", "pending": false},
        {"account_id": "acc_1", "transaction_id": "tx_in", "date": "2026-12-19", "amount": -2500.10, "name": "Stripe Payout", "pending": false},
        {"account_id": "acc_1", "transaction_id": "tx_pending", "date": "2026-12-21", "amount": 50.00, "name": "Pending Coffee", "pending": true},
        {"account_id": "acc_other", "transaction_id": "tx_other", "date": "2026-12-20", "amount": 10.00, "name": "Other Account", "pending": false}
      ],
      "modified": [],
      "next_cursor": "opaque-cursor-page-2",
      "has_more": true
    }`;
    const fetchImpl: Fetch = async () => jsonResponse(rawJson);
    const adapter = plaidBankFeed({ fetch: allowlistedFetch([PLAID_PRODUCTION_HOST], fetchImpl) });
    const pull = await adapter.pull(SECRET, 'acc_1', null);
    expect(pull.cursor).toBe('opaque-cursor-page-2');
    expect(pull.more).toBe(true);
    expect(pull.transactions).toEqual([
      {
        date: '2026-12-19',
        description: 'Stripe Payout',
        amount: '2500.1',
        balance: null,
        reference: 'tx_in',
      },
      {
        date: '2026-12-20',
        description: 'Amazon Web Services - AWS Cloud',
        amount: '-12345678901234.55',
        balance: null,
        reference: 'tx_out',
      },
    ]);
    expect(firstDayStillFetched('bank_plaid', pull.cursor)).toBeNull();
    expect(pull.removedReferences).toBeUndefined();
  });

  it('extracts sanitized, deduplicated removedReferences from /transactions/sync answer.removed (#13072)', async () => {
    const rawJson = `{
      "added": [],
      "modified": [],
      "removed": [
        {"account_id": "acc_1", "transaction_id": "tx_del_b"},
        {"account_id": "acc_1", "transaction_id": "tx_del_a"},
        {"account_id": "acc_1", "transaction_id": "tx_del_a"},
        {"transaction_id": "tx_del_no_acct"},
        {"account_id": "acc_other", "transaction_id": "tx_del_other"},
        {"account_id": "acc_1", "transaction_id": "   "},
        "not-an-object"
      ],
      "next_cursor": "opaque-cursor-page-3",
      "has_more": false
    }`;
    const fetchImpl: Fetch = async () => jsonResponse(rawJson);
    const adapter = plaidBankFeed({ fetch: allowlistedFetch([PLAID_PRODUCTION_HOST], fetchImpl) });
    const pull = await adapter.pull(SECRET, 'acc_1', 'opaque-cursor-page-2');
    expect(pull.cursor).toBe('opaque-cursor-page-3');
    expect(pull.more).toBe(false);
    expect(pull.transactions).toEqual([]);
    expect(pull.removedReferences).toEqual(['tx_del_a', 'tx_del_b', 'tx_del_no_acct']);
  });

  it('classifies ITEM_LOGIN_REQUIRED as credentials, 429 as rate_limited, and never leaks secrets in errors', async () => {
    const loginReq: Fetch = async () => jsonResponse({ error_code: 'ITEM_LOGIN_REQUIRED', error_message: 'secret-leak-check' }, 400);
    const adapter1 = plaidBankFeed({ fetch: allowlistedFetch([PLAID_PRODUCTION_HOST], loginReq) });
    await expect(adapter1.pull(SECRET, 'acc_1', null)).rejects.toMatchObject({ kind: 'credentials' });

    const rateLimit: Fetch = async () => jsonResponse({ error_code: 'RATE_LIMIT_EXCEEDED' }, 429);
    const adapter2 = plaidBankFeed({ fetch: allowlistedFetch([PLAID_PRODUCTION_HOST], rateLimit) });
    await expect(adapter2.pull(SECRET, 'acc_1', null)).rejects.toMatchObject({ kind: 'rate_limited' });

    try {
      parsePlaidSecret('{"accessToken": "bad\nsecret-token-value"}');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(PlaidError);
      expect(err).toBeInstanceOf(BankFeedError);
      expect((err as Error).message).not.toContain('secret-token-value');
    }
  });

  it('refuses disallowed hosts and wires through bankFeedHostedProviders', () => {
    expect(() =>
      plaidBankFeed({
        fetch: async () => jsonResponse({}),
        host: 'evil.example.com' as typeof PLAID_PRODUCTION_HOST,
      }),
    ).toThrow(PlaidError);

    const hosted = bankFeedHostedProviders({ tingee: false, plaid: true, plaidSandbox: true });
    expect(hosted.bank_plaid?.id).toBe('bank_plaid');
    expect(hosted.bank_plaid?.hosts).toEqual([PLAID_SANDBOX_HOST]);
  });
});
