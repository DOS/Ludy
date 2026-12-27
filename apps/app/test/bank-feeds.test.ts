// SPDX-License-Identifier: AGPL-3.0-only
// What the bank feed card works out from the API's answers (issue #2099).
import { describe, expect, it } from 'vitest';
import type { BankFeedAccountView } from '@ludy/kernel-contract';
import type { ChartAccount } from '../src/lib/accounts.ts';
import { bankAccountChoices, bankFeedOffered, feedAccountRows, feedFromMin, feedProviderName, hasFeedHook, hookAddress, hookReduce, hookViewStart, latestSync, mappedOf, showsBankFeeds } from '../src/lib/bank-feeds.ts';

const chart = (code: string, rootCode: string, active = true): ChartAccount => ({ code, name: '', parentCode: null, rootCode, active, custom: false });
const mapped = (externalAccountId: string, connectionId = 'c1'): BankFeedAccountView => ({
  id: `m-${externalAccountId}`,
  connectionId,
  provider: 'bank_sandbox',
  connectionName: 'Ngân hàng thử',
  connectionStatus: 'active',
  externalAccountId,
  bankAccount: '1121',
  legalEntityId: 'e1',
  lastSyncedAt: null,
  feedFrom: null,
  feedFromEarliest: '2026-11-13',
  lastPull: null,
});

describe('bank feed gate', () => {
  it('is off unless the deployment offers an adapter', () => {
    expect(bankFeedOffered({})).toBe(false);
    expect(bankFeedOffered({ bankFeeds: { sandbox: false } })).toBe(false);
    expect(bankFeedOffered({ bankFeeds: { sandbox: true } })).toBe(true);
    // Tingee alone is an offer too, and an older server that sends no tingee flag offers nothing more than the sandbox.
    expect(bankFeedOffered({ bankFeeds: { sandbox: false, tingee: true } })).toBe(true);
    expect(bankFeedOffered({ bankFeeds: { sandbox: false, tingee: false } })).toBe(false);
    // SePay alone is an offer too (#5492).
    expect(bankFeedOffered({ bankFeeds: { sandbox: false, tingee: false, sepay: true } })).toBe(true);
    expect(bankFeedOffered({ bankFeeds: { sandbox: false, sepay: false } })).toBe(false);
  });

  it('needs the finance module too', () => {
    expect(showsBankFeeds({ modules: ['finance'], bankFeeds: { sandbox: true } })).toBe(true);
    expect(showsBankFeeds({ modules: ['crm'], bankFeeds: { sandbox: true } })).toBe(false);
    expect(showsBankFeeds({ modules: ['finance'], bankFeeds: { sandbox: false, tingee: true } })).toBe(true);
    expect(showsBankFeeds({ modules: ['finance'], bankFeeds: { sandbox: false } })).toBe(false);
    expect(showsBankFeeds({ modules: ['finance'] })).toBe(false);
  });
});

describe('bankAccountChoices', () => {
  it('keeps the accounts under 112 but not the 112 group, and the inactive one only while it is chosen', () => {
    const accounts = [chart('111', '111'), chart('112', '112'), chart('1121', '1121'), chart('1121.VCB', '1121'), chart('1121.OLD', '1121', false), chart('331', '331')];
    expect(bankAccountChoices(accounts).map((a) => a.code)).toEqual(['1121', '1121.VCB']);
    expect(bankAccountChoices(accounts, '1121.OLD').map((a) => a.code)).toEqual(['1121', '1121.VCB', '1121.OLD']);
  });
});

describe('feedAccountRows', () => {
  const listed = [
    { externalAccountId: 'SBX-001', displayName: 'Tài khoản 1' },
    { externalAccountId: 'SBX-002', displayName: 'Tài khoản 2' },
  ];

  it('lists the listed accounts with their mapping', () => {
    const rows = feedAccountRows(listed, [mapped('SBX-001')]);
    expect(rows.map((r) => [r.externalAccountId, r.mapped?.id ?? null, r.gone])).toEqual([
      ['SBX-001', 'm-SBX-001', false],
      ['SBX-002', null, false],
    ]);
  });

  it('shows a mapped account the provider no longer lists as gone, after the listed ones', () => {
    const rows = feedAccountRows(listed.slice(1), [mapped('SBX-001')]);
    expect(rows.map((r) => [r.externalAccountId, r.gone])).toEqual([
      ['SBX-002', false],
      ['SBX-001', true],
    ]);
  });

  it('calls nothing gone while the listing is not known', () => {
    const rows = feedAccountRows(null, [mapped('SBX-001')]);
    expect(rows.map((r) => [r.externalAccountId, r.gone])).toEqual([['SBX-001', false]]);
  });

  it('is empty right after connecting, until the first sync', () => {
    expect(feedAccountRows([], [])).toEqual([]);
  });
});

describe('mappedOf', () => {
  it('keeps the mappings of one connection', () => {
    expect(mappedOf([mapped('a', 'c1'), mapped('b', 'c2')], 'c2').map((m) => m.externalAccountId)).toEqual(['b']);
  });
});

describe('feedFromMin (#4218)', () => {
  const now = new Date('2026-11-20T08:00:00Z');
  it('is today in Vietnam minus the provider first-pull days', () => {
    expect(feedFromMin('bank_tingee', null, now)).toBe('2026-10-20');
    expect(feedFromMin('bank_sandbox', null, now)).toBe('2026-11-13');
  });
  it('takes the earliest day the server names for a mapped account', () => {
    expect(feedFromMin('bank_sandbox', { ...mapped('SBX-001'), feedFromEarliest: '2026-11-18' }, now)).toBe('2026-11-18');
  });
});

describe('hookAddress and latestSync (#4204)', () => {
  it('builds the address to paste from the API origin, the provider and the key', () => {
    expect(hookAddress('https://api.example.test', 'bank_tingee', 'abcDEF123_-xyz')).toBe('https://api.example.test/api/bank-feed/bank_tingee/webhook/abcDEF123_-xyz');
    expect(hookAddress('https://api.example.test/', 'bank_tingee', 'k')).toBe('https://api.example.test/api/bank-feed/bank_tingee/webhook/k');
  });
  it('takes the most recent sync, or null when nothing pulled yet', () => {
    expect(latestSync([mapped('a'), mapped('b')])).toBeNull();
    expect(latestSync([{ ...mapped('a'), lastSyncedAt: '2026-11-01T00:00:00.000Z' }, mapped('b'), { ...mapped('c'), lastSyncedAt: '2026-11-03T00:00:00.000Z' }])).toBe('2026-11-03T00:00:00.000Z');
  });
});

describe('hookReduce (#4204)', () => {
  it('opens and closes the replace confirmation without touching the address', () => {
    const asked = hookReduce(hookViewStart, { type: 'ask' });
    expect(asked.confirming).toBe(true);
    expect(hookReduce(asked, { type: 'cancel' })).toEqual(hookViewStart);
  });
  it('shows the made address once, closes the confirmation and notes a replaced key when created is false', () => {
    const asked = hookReduce(hookViewStart, { type: 'ask' });
    expect(hookReduce(asked, { type: 'made', address: 'https://x/a', created: true })).toEqual({ address: 'https://x/a', replaced: false, confirming: false });
    expect(hookReduce(asked, { type: 'made', address: 'https://x/b', created: false })).toEqual({ address: 'https://x/b', replaced: true, confirming: false });
  });
  it('drops the address and the note when hidden or when another rotation starts', () => {
    const shown = hookReduce(hookViewStart, { type: 'made', address: 'https://x/b', created: false });
    expect(hookReduce(shown, { type: 'hide' })).toEqual(hookViewStart);
    expect(hookReduce(shown, { type: 'start' })).toEqual(hookViewStart);
  });
});

describe('which providers have a webhook on this screen, and what the screen calls them (#5492)', () => {
  it('knows the hosted feeds with a webhook and names each', () => {
    expect(hasFeedHook('bank_tingee')).toBe(true);
    expect(hasFeedHook('bank_sepay')).toBe(true);
    expect(hasFeedHook('bank_sandbox')).toBe(false);
    expect(hasFeedHook('bank_other')).toBe(false);
    expect(feedProviderName('bank_sepay')).toBe('SePay');
    expect(feedProviderName('bank_tingee')).toBe('Tingee');
    expect(feedProviderName('bank_wise')).toBe('Wise Business');
    expect(feedProviderName('bank_stripe')).toBe('Stripe');
    expect(feedProviderName('bank_plaid')).toBe('Plaid');
    expect(feedProviderName('bank_gocardless')).toBe('GoCardless');
    expect(feedProviderName('bank_sandbox')).toBe('Sandbox');
    expect(feedProviderName('bank_unknown')).not.toBe('Tingee');
    expect(feedProviderName('bank_unknown')).toBe('Nguồn giao dịch ngân hàng');
  });

  it('builds the SePay webhook address from the provider id like any other', () => {
    expect(hookAddress('https://api.example.test', 'bank_sepay', 'abcDEF123_-xyz')).toBe('https://api.example.test/api/bank-feed/bank_sepay/webhook/abcDEF123_-xyz');
  });
});
