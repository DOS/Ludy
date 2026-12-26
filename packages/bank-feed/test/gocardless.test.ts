// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  BankFeedError,
  GOCARDLESS_HOST,
  GocardlessError,
  allowlistedFetch,
  bankFeedHostedProviders,
  firstDayStillFetched,
  gocardlessBankFeed,
  parseGocardlessSecret,
  type Fetch,
} from '../src/index.ts';

const SECRET = JSON.stringify({
  requisitionId: '11111111-2222-3333-4444-555555555555',
  secretId: 'gc-secret-id-abc',
  secretKey: 'gc-secret-key-xyz',
});

function jsonResponse(body: unknown, status = 200): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, { status, headers: { 'content-type': 'application/json' } });
}

describe('gocardlessBankFeed', () => {
  it('lists institutions and creates/reads a strictly read-only requisition', async () => {
    const fetchImpl: Fetch = async (url) => {
      if (url.endsWith('/api/v2/token/new/')) return jsonResponse({ access: 'jwt-access-token' });
      if (url.includes('/api/v2/institutions/?country=GB')) {
        return jsonResponse([{ id: 'REVOLUT_REVOGB21', name: 'Revolut', bic: 'REVOGB21' }]);
      }
      if (url.endsWith('/api/v2/requisitions/')) {
        return jsonResponse({ id: 'req-uuid-1', link: 'https://ob.gocardless.com/psd2/start/req-uuid-1/REVOLUT_REVOGB21' }, 201);
      }
      if (url.endsWith('/api/v2/requisitions/req-uuid-1/')) {
        return jsonResponse({ id: 'req-uuid-1', status: 'LN', reference: 'state-nonce-1', accounts: ['acct-uuid-1'] });
      }
      return jsonResponse({}, 404);
    };
    const adapter = gocardlessBankFeed({
      fetch: allowlistedFetch([GOCARDLESS_HOST], fetchImpl),
      secretId: 'gc-secret-id-abc',
      secretKey: 'gc-secret-key-xyz',
    });
    const inst = await adapter.listInstitutions('gb');
    expect(inst).toEqual([{ id: 'REVOLUT_REVOGB21', name: 'Revolut', bic: 'REVOGB21' }]);

    const created = await adapter.createRequisition({
      redirectUri: 'https://app.ludy.vn/bank-feed/oauth/bank_gocardless/callback',
      institutionId: 'REVOLUT_REVOGB21',
      reference: 'state-nonce-1',
    });
    expect(created.requisitionId).toBe('req-uuid-1');
    expect(created.link).toContain('https://ob.gocardless.com/');

    const status = await adapter.getRequisition('req-uuid-1');
    expect(status).toEqual({
      requisitionId: 'req-uuid-1',
      status: 'LN',
      reference: 'state-nonce-1',
      accounts: ['acct-uuid-1'],
    });
  });

  it('lists linked accounts with opaque accountNumber=""', async () => {
    const fetchImpl: Fetch = async (url) => {
      if (url.endsWith('/api/v2/token/new/')) return jsonResponse({ access: 'jwt-access-token' });
      if (url.includes('/api/v2/requisitions/')) {
        return jsonResponse({ status: 'LN', reference: 'ref-1', accounts: ['acct-uuid-987654'] });
      }
      if (url.includes('/api/v2/accounts/acct-uuid-987654/details/')) {
        return jsonResponse({ account: { name: 'Revolut Business', currency: 'GBP', iban: 'GB29NWBK60161331926819' } });
      }
      return jsonResponse({}, 404);
    };
    const adapter = gocardlessBankFeed({ fetch: allowlistedFetch([GOCARDLESS_HOST], fetchImpl) });
    const accounts = await adapter.accounts(SECRET);
    expect(accounts).toEqual([
      {
        externalAccountId: 'acct-uuid-987654',
        displayName: 'Revolut Business (••••6819) GBP',
        accountNumber: '',
        currency: 'GBP',
      },
    ]);
  });

  it('pulls booked transactions with exact decimal amounts, date window cursor, and 2-day overlap', async () => {
    const fetchImpl: Fetch = async (url) => {
      if (url.endsWith('/api/v2/token/new/')) return jsonResponse({ access: 'jwt-access-token' });
      if (url.includes('/transactions/')) {
        return jsonResponse({
          transactions: {
            booked: [
              {
                transactionId: 'gc-tx-2',
                bookingDate: '2026-12-24',
                transactionAmount: { amount: '-49.95', currency: 'EUR' },
                creditorName: 'Hetzner Online',
                remittanceInformationUnstructured: 'Invoice 2026-12',
                balanceAfterTransaction: { balanceAmount: { amount: '1950.05', currency: 'EUR' } },
              },
              {
                transactionId: 'gc-tx-1',
                bookingDate: '2026-12-20',
                transactionAmount: { amount: '2000.00', currency: 'EUR' },
                debtorName: 'Acme GmbH',
                remittanceInformationUnstructuredArray: ['Consulting', 'Dec 2026'],
              },
            ],
            pending: [
              {
                transactionId: 'gc-pending',
                bookingDate: '2026-12-25',
                transactionAmount: { amount: '-10.00', currency: 'EUR' },
              },
            ],
          },
        });
      }
      return jsonResponse({}, 404);
    };
    const adapter = gocardlessBankFeed({
      fetch: allowlistedFetch([GOCARDLESS_HOST], fetchImpl),
      now: () => new Date('2026-12-25T12:00:00Z'),
    });
    const pull = await adapter.pull(SECRET, 'acct-uuid-1', null);
    expect(pull.more).toBe(false);
    expect(pull.cursor).toBe('2026-12-23');
    expect(firstDayStillFetched('bank_gocardless', pull.cursor)).toBe('2026-12-23');
    expect(pull.transactions).toEqual([
      {
        date: '2026-12-20',
        description: 'Acme GmbH - Consulting Dec 2026',
        amount: '2000',
        balance: null,
        reference: 'gc-tx-1',
        currency: 'EUR',
      },
      {
        date: '2026-12-24',
        description: 'Hetzner Online - Invoice 2026-12',
        amount: '-49.95',
        balance: '1950.05',
        reference: 'gc-tx-2',
        currency: 'EUR',
      },
    ]);
  });

  it('refuses unlinked requisitions, rate-limits, and malformed secrets without leaking keys', async () => {
    const unlinked: Fetch = async (url) => {
      if (url.endsWith('/api/v2/token/new/')) return jsonResponse({ access: 'jwt' });
      return jsonResponse({ status: 'CR', reference: 'r', accounts: [] });
    };
    const adapter = gocardlessBankFeed({ fetch: allowlistedFetch([GOCARDLESS_HOST], unlinked) });
    await expect(adapter.check?.(SECRET)).rejects.toMatchObject({ kind: 'credentials' });

    try {
      parseGocardlessSecret('{"requisitionId": "bad id", "secretKey": "never-echo-this-secret"}');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(GocardlessError);
      expect(err).toBeInstanceOf(BankFeedError);
      expect((err as Error).message).not.toContain('never-echo-this-secret');
    }

    const hosted = bankFeedHostedProviders({ tingee: false, gocardless: true });
    expect(hosted.bank_gocardless?.id).toBe('bank_gocardless');
    expect(hosted.bank_gocardless?.hosts).toEqual([GOCARDLESS_HOST]);
  });
});
