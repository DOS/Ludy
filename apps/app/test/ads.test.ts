// SPDX-License-Identifier: AGPL-3.0-only
// The Ads screen's small rules (ADR-0040, #2217): the periods worked out on the ad account's own clock, the comparison
// with the books as exact decimals, what the settings form sends, the search params, and the words for what the server
// refuses and for how an update failed, in both languages. And the connection that can run ads (ADR-0043, W0b): which OAuth
// providers read and which run ads, what a deployment offers the owner, and what the screen says when such a connection is closed.
import {
  ADS_ERROR_KINDS,
  ADS_SANDBOX_CURRENCIES,
  ADS_SUMMARY_MAX_DAYS,
  metaAdAccountBillingUrl,
  metaAdAccountNumericId,
  type AdAccountView,
} from '@ludy/kernel-contract';
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { translatorFor } from '../src/i18n/runtime.ts';
import {
  AD_OAUTH_PROVIDERS,
  AD_READ_OAUTH_PROVIDERS,
  AD_WRITE_OAUTH_PROVIDERS,
  AD_PLATFORM_SELLER_NAMES,
  ADS_RANGES,
  NAMED_RESULT_KINDS,
  NO_WRITE_OFFER,
  adOAuthProviders,
  adProviderName,
  adReadOAuthProviders,
  adWriteOAuthProviders,
  adWriteOffer,
  bankLineSearch,
  bankLinesByMonth,
  adsRange,
  awaitsFirstSync,
  booksDifference,
  booksExpense,
  booksMonths,
  CONNECTION_WARN_MS,
  configureChanges,
  connectionEndsSoon,
  documentCounts,
  documentsRange,
  errorCode,
  foldSellerName,
  expenseCodeProblem,
  sellerIsPlatform,
  hasFigures,
  isAdOAuthProvider,
  isAdWriteOAuthProvider,
  isCalmRefusal,
  isNamedResultKind,
  isSandboxProvider,
  keyFor,
  parseAdsSearch,
  recentlyRan,
  resultKindChoices,
  syncHeld,
  todayIn,
  writeConnectWay,
  type AdsRangeKind,
} from '../src/lib/ads.ts';
import { accountOffToastText, disableConfirmText, disabledToastText, disconnectConfirmText, hasOpenWriteConnection, keepsPlatformGrant, writeConnectionStopped } from '../src/lib/ads-write.ts';
import { ApiError, describeError } from '../src/lib/errors.ts';

const inVi = translatorFor('vi');
const inEn = translatorFor('en');

const account = (over: Partial<AdAccountView> = {}): AdAccountView => ({
  id: '0190c4a1-0000-7000-8000-000000000001',
  connectionId: '0190c4a1-0000-7000-8000-000000000002',
  connectionStatus: 'active',
  pausedSince: null,
  pausedReason: null,
  connectionExpiresAt: null,
  writeEnabled: false,
  writeConnectionStatus: null,
  canRunAds: false,
  extraScopes: [],
  provider: 'sandbox_ads',
  name: 'Quảng cáo cửa hàng',
  currency: 'VND',
  timeZone: 'Asia/Ho_Chi_Minh',
  legalEntityId: '0190c4a1-0000-7000-8000-000000000003',
  expenseAccountCode: null,
  resultKind: null,
  resultKinds: ['purchase', 'lead'],
  backfillFrom: '2025-10-01',
  settledThrough: null,
  syncedThrough: null,
  lastRunAt: null,
  lastErrorKind: null,
  nextRunAt: null,
  ...over,
});

describe('todayIn', () => {
  it('reads the wall clock of the account time zone, not the browser one', () => {
    // 20:30 UTC on 1 November 2026: already the 2nd in Vietnam (UTC+7), still the 1st in California and in UTC.
    const now = new Date('2026-11-01T20:30:00Z');
    expect(todayIn('Asia/Ho_Chi_Minh', now)).toBe('2026-11-02');
    expect(todayIn('America/Los_Angeles', now)).toBe('2026-11-01');
    expect(todayIn('UTC', now)).toBe('2026-11-01');
  });

  it('falls back to the browser clock before the first sync (no zone) and for a zone the browser does not know', () => {
    const now = new Date(2026, 10, 2, 12, 0, 0);
    expect(todayIn(null, now)).toBe('2026-11-02');
    expect(todayIn('Not/AZone', now)).toBe('2026-11-02');
  });
});

describe('adsRange', () => {
  const vn = (kind: AdsRangeKind, iso: string) => adsRange(kind, 'Asia/Ho_Chi_Minh', new Date(iso));

  it('this month runs from its first day to today, in the account time zone', () => {
    expect(vn('thisMonth', '2026-11-01T20:30:00Z')).toEqual({ from: '2026-11-01', to: '2026-11-02' });
    // 18:00 UTC on 31 October is 01:00 on 1 November in Vietnam: the month has already turned there, not in UTC.
    expect(vn('thisMonth', '2026-10-31T18:00:00Z')).toEqual({ from: '2026-11-01', to: '2026-11-01' });
    expect(adsRange('thisMonth', 'UTC', new Date('2026-10-31T18:00:00Z'))).toEqual({ from: '2026-10-01', to: '2026-10-31' });
  });

  it('last month is the whole month before, a leap February and a year end included', () => {
    expect(vn('lastMonth', '2026-03-15T05:00:00Z')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(vn('lastMonth', '2028-03-15T05:00:00Z')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
    expect(vn('lastMonth', '2026-01-10T05:00:00Z')).toEqual({ from: '2025-12-01', to: '2025-12-31' });
  });

  it('the last 3 and 13 months are this month so far and the 2 and 12 months before it', () => {
    expect(vn('last3Months', '2026-11-02T05:00:00Z')).toEqual({ from: '2026-09-01', to: '2026-11-02' });
    expect(vn('last3Months', '2026-02-10T05:00:00Z')).toEqual({ from: '2025-12-01', to: '2026-02-10' });
    expect(vn('last13Months', '2026-11-02T05:00:00Z')).toEqual({ from: '2025-11-01', to: '2026-11-02' });
    expect(vn('last13Months', '2026-01-31T05:00:00Z')).toEqual({ from: '2025-01-01', to: '2026-01-31' });
  });

  it('never asks for more days than the server takes, whatever day it is', () => {
    const start = Date.parse('2027-12-01T00:00:00Z');
    for (let day = 0; day < 800; day++) {
      const now = new Date(start + day * 86_400_000 + 5 * 3_600_000);
      for (const kind of ADS_RANGES) {
        const { from, to } = vn(kind, now.toISOString());
        const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
        expect(span, `${kind} at ${now.toISOString()}`).toBeGreaterThanOrEqual(0);
        // The server refuses a span of ADS_SUMMARY_MAX_DAYS or more.
        expect(span, `${kind} at ${now.toISOString()}`).toBeLessThan(ADS_SUMMARY_MAX_DAYS);
      }
    }
  });
});

describe('the books comparison', () => {
  // A line of the account ledger as the books report it: the account's side, and the accounts on the other side.
  const line = (debit: string, credit: string, counterAccounts: string[], reversal = false) => ({ debit, credit, counterAccounts, reversal });

  it('works out what the books hold as the debits less the credits of the lines, exactly', () => {
    expect(booksExpense({ lines: [line('12000000.0000', '0.0000', ['331']), line('0.0000', '500000.0000', ['111'])] })).toBe('11500000');
    expect(booksExpense({ lines: [] })).toBe('0');
    expect(booksExpense({ lines: [line('0.0000', '0.0000', ['331'])] })).toBe('0');
    expect(booksExpense({ lines: [line('100.5000', '0.0000', ['331']), line('0.0000', '200.2500', ['111'])] })).toBe('-99.75');
  });

  it('leaves out the year closing in December: it credits the whole year against 911, which is not December spend', () => {
    // December's own spend is 3,000,000 and 1,000,000; the closing entry of 31 December credits the year's 40,000,000.
    const december = {
      lines: [line('3000000.0000', '0.0000', ['331']), line('1000000.0000', '0.0000', ['112']), line('0.0000', '40000000.0000', ['911'])],
    };
    // Counted with the closing line, the month would read as December less the year: -36,000,000.
    expect(booksExpense(december)).toBe('4000000');
    expect(booksExpense({ lines: [line('0.0000', '40000000.0000', ['911'])] })).toBe('0');
  });

  it('leaves out the closing of a Global chart, against 8900', () => {
    expect(booksExpense({ lines: [line('3000.00', '0.00', ['2000']), line('0.00', '40000.00', ['8900'])] })).toBe('3000');
  });

  it('counts a line against other accounts, and a reversal that is not a closing', () => {
    // A credit against 331 or 111 is an ordinary correction: it stays.
    expect(booksExpense({ lines: [line('5000000.0000', '0.0000', ['331']), line('0.0000', '1200000.0000', ['331'])] })).toBe('3800000');
    // A reversal's credit (reversal: true, the original's accounts on the other side) stays too.
    expect(booksExpense({ lines: [line('2000000.0000', '0.0000', ['112']), line('0.0000', '2000000.0000', ['112'], true)] })).toBe('0');
    expect(booksExpense({ lines: [line('2500000.0000', '0.0000', ['112']), line('0.0000', '500000.0000', ['112', '1331'], true)] })).toBe('2000000');
    // An entry with 911 among several counter accounts is still the closing's.
    expect(booksExpense({ lines: [line('1000000.0000', '0.0000', ['331']), line('0.0000', '900000.0000', ['4212', '911'])] })).toBe('1000000');
  });

  it('shows the platform spend less the books, with no float error and no loss on large amounts', () => {
    expect(booksDifference('12000000', '11500000')).toBe('500000');
    expect(booksDifference('10000000', '10500000.5')).toBe('-500000.5');
    expect(booksDifference('0.1', '0.2')).toBe('-0.1');
    expect(booksDifference('500', '500')).toBe('0');
    // Past 2^53 a JS number is off by whole units; a decimal string is not.
    expect(booksDifference('9999999999999999', '1')).toBe('9999999999999998');
  });

  it('compares only the months that have spend, the last 13 at most', () => {
    expect(booksMonths([{ month: '2026-09', spend: '0' }, { month: '2026-10', spend: '0.00' }, { month: '2026-11', spend: '1500000' }])).toEqual([{ month: '2026-11', spend: '1500000' }]);
    const many = Array.from({ length: 15 }, (_, i) => ({ month: `${2025 + Math.floor((i + 9) / 12)}-${String(((i + 9) % 12) + 1).padStart(2, '0')}`, spend: '1' }));
    expect(booksMonths(many)).toHaveLength(13);
    expect(booksMonths(many)[12]).toEqual(many[14]);
  });
});

describe('the settings form', () => {
  const base = account({ legalEntityId: 'e1' });
  const same = { resultKind: '', expenseAccountCode: '', legalEntityId: 'e1' };

  it('sends nothing when nothing differs', () => {
    expect(configureChanges(base, same, true)).toBeNull();
    expect(configureChanges(account({ resultKind: 'lead', expenseAccountCode: '6421', legalEntityId: 'e1' }), { resultKind: 'lead', expenseAccountCode: ' 6421 ', legalEntityId: 'e1' }, true)).toBeNull();
  });

  it('sends only what changed, the account code as stored', () => {
    expect(configureChanges(base, { ...same, resultKind: 'purchase' }, false)).toEqual({ resultKind: 'purchase' });
    expect(configureChanges(base, { ...same, expenseAccountCode: ' 1121.vcb ' }, false)).toEqual({ expenseAccountCode: '1121.VCB' });
    expect(configureChanges(base, { resultKind: 'lead', expenseAccountCode: '6421', legalEntityId: 'e1' }, false)).toEqual({ resultKind: 'lead', expenseAccountCode: '6421' });
  });

  it('clears a setting with null, never with an empty string', () => {
    const set = account({ resultKind: 'lead', expenseAccountCode: '6421', legalEntityId: 'e1' });
    expect(configureChanges(set, same, false)).toEqual({ resultKind: null, expenseAccountCode: null });
  });

  it('sends the legal entity only where the org has several, and only when it moved', () => {
    expect(configureChanges(base, { ...same, legalEntityId: 'e2' }, false)).toBeNull();
    expect(configureChanges(base, { ...same, legalEntityId: 'e2' }, true)).toEqual({ legalEntityId: 'e2' });
  });

  it('accepts an account code as the books do, or an empty one', () => {
    for (const ok of ['', '  ', '6421', '64211', '6421.QC', '1121.vcb', ' 6421 ']) expect(expenseCodeProblem(ok), ok).toBeNull();
    for (const bad of ['64', '64a1', '6421.', '.QC', '12345678901', '6421 QC', '6421.Q-C']) expect(expenseCodeProblem(bad), bad).toBe('format');
  });

  it('offers the result kinds of the platform, and the chosen one even when the platform no longer lists it', () => {
    expect(resultKindChoices(['purchase', 'lead'], null)).toEqual(['purchase', 'lead']);
    expect(resultKindChoices(['purchase', 'lead'], 'lead')).toEqual(['purchase', 'lead']);
    expect(resultKindChoices(['purchase'], 'messaging_started')).toEqual(['purchase', 'messaging_started']);
    expect(resultKindChoices([], null)).toEqual([]);
  });

  it('has words of its own for the kinds the sandbox offers, and shows any other as the platform names it', () => {
    expect(NAMED_RESULT_KINDS.every(isNamedResultKind)).toBe(true);
    expect(isNamedResultKind('messaging_started')).toBe(false);
    for (const kind of NAMED_RESULT_KINDS) {
      expect(vi.ads.resultKinds[kind]).toBeTruthy();
      expect(en.ads.resultKinds[kind]).toBeTruthy();
    }
  });
});

describe('idempotency keys held across retries', () => {
  it('keeps the key of the same input, so a retry is the same request, and renews it for another input', () => {
    let n = 0;
    const fresh = () => `key-${++n}`;
    const first = keyFor(null, 'a', fresh);
    expect(first).toEqual({ signature: 'a', key: 'key-1' });
    expect(keyFor(first, 'a', fresh)).toBe(first);
    expect(keyFor(first, 'b', fresh)).toEqual({ signature: 'b', key: 'key-2' });
    // A success clears the holder: the next request starts fresh even with the same input.
    expect(keyFor(null, 'a', fresh)).toEqual({ signature: 'a', key: 'key-3' });
  });
});

describe('the address', () => {
  it('keeps a valid account and period, lower-cases the id, and drops anything else', () => {
    expect(parseAdsSearch({ account: '0190C4A1-0000-7000-8000-000000000001', range: 'last3Months' })).toEqual({ account: '0190c4a1-0000-7000-8000-000000000001', range: 'last3Months' });
    expect(parseAdsSearch({ account: 'not-an-id', range: 'forever' })).toEqual({});
    // The Ads settings (#3640): only a true value opens them; anything else is the figures.
    expect(parseAdsSearch({ settings: true })).toEqual({ settings: true });
    expect(parseAdsSearch({ settings: 'true' })).toEqual({ settings: true });
    expect(parseAdsSearch({ settings: 1 })).toEqual({ settings: true });
    expect(parseAdsSearch({ settings: 'yes' })).toEqual({});
    expect(parseAdsSearch({ settings: false })).toEqual({});
    expect(parseAdsSearch({ account: 7, range: 3 })).toEqual({});
    expect(parseAdsSearch({})).toEqual({});
    for (const range of ADS_RANGES) expect(parseAdsSearch({ range })).toEqual({ range });
  });
});

describe('what an account says about its figures', () => {
  it('has figures once the platform has given its currency and time zone', () => {
    expect(hasFigures(account())).toBe(true);
    expect(hasFigures(account({ currency: null }))).toBe(false);
    expect(hasFigures(account({ timeZone: null }))).toBe(false);
  });

  it('awaits the first sync only while connected, never read, and nothing has failed', () => {
    expect(awaitsFirstSync(account({ currency: null }))).toBe(true);
    expect(awaitsFirstSync(account({ currency: null, lastErrorKind: 'transient' }))).toBe(false);
    expect(awaitsFirstSync(account({ currency: null, connectionStatus: 'expired' }))).toBe(false);
    expect(awaitsFirstSync(account())).toBe(false);
  });

  it('keeps asking for a minute after a run, since a first backfill lands slice by slice', () => {
    const now = Date.parse('2026-11-02T10:00:30Z');
    expect(recentlyRan(account({ lastRunAt: '2026-11-02T10:00:00Z' }), now)).toBe(true);
    expect(recentlyRan(account({ lastRunAt: '2026-11-02T09:58:00Z' }), now)).toBe(false);
    expect(recentlyRan(account({ lastRunAt: null }), now)).toBe(false);
  });

  it('holds the account back only while its next try is later than now', () => {
    const now = Date.parse('2026-11-02T10:00:00Z');
    expect(syncHeld(account({ nextRunAt: '2026-11-02T10:05:00Z' }), now)).toBe(true);
    expect(syncHeld(account({ nextRunAt: '2026-11-02T10:00:00Z' }), now)).toBe(false);
    expect(syncHeld(account({ nextRunAt: '2026-11-02T09:00:00Z' }), now)).toBe(false);
    expect(syncHeld(account({ nextRunAt: null }), now)).toBe(false);
  });

  it('says calmly the two refusals of a refresh that are not faults, and alarms for any other', () => {
    expect(isCalmRefusal(new ApiError('ADS_SYNC_TOO_SOON', 429, null))).toBe(true);
    expect(isCalmRefusal(new ApiError('ADS_SYNC_ON_HOLD', 429, null))).toBe(true);
    expect(isCalmRefusal(new ApiError('ADS_CONNECTION_INACTIVE', 422, null))).toBe(false);
    expect(isCalmRefusal(new ApiError('FORBIDDEN', 403, null))).toBe(false);
    expect(isCalmRefusal(null)).toBe(false);
  });

  it('marks the sandbox platform as making its figures up', () => {
    expect(isSandboxProvider('sandbox_ads')).toBe(true);
    expect(isSandboxProvider('meta_ads')).toBe(false);
  });

  it('knows the ad platforms connected through an OAuth dialog, reading and running ads apart, and names them', () => {
    // Both kinds are ad providers: the Social channels screen leaves every one of them out (it filters with isAdOAuthProvider).
    expect(AD_OAUTH_PROVIDERS).toEqual(['meta_ads', 'google_ads', 'linkedin_ads', 'tiktok_ads', 'x_ads', 'metawrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads']);
    expect(isAdOAuthProvider('meta_ads')).toBe(true);
    expect(isAdOAuthProvider('google_ads')).toBe(true);
    expect(isAdOAuthProvider('linkedin_ads')).toBe(true);
    expect(isAdOAuthProvider('tiktok_ads')).toBe(true);
    expect(isAdOAuthProvider('x_ads')).toBe(true);
    expect(isAdOAuthProvider('metawrite_ads')).toBe(true);
    expect(isAdOAuthProvider('googlewrite_ads')).toBe(true);
    expect(isAdOAuthProvider('tiktokwrite_ads')).toBe(true);
    expect(isAdOAuthProvider('xwrite_ads')).toBe(true);
    expect(isAdOAuthProvider('sandbox_ads')).toBe(false);
    expect(isAdOAuthProvider('facebook_page')).toBe(false);
    expect(['facebook_page', 'meta_ads', 'google_ads', 'linkedin_ads', 'tiktok_ads', 'x_ads', 'metawrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads', 'instagram'].filter((p) => !isAdOAuthProvider(p))).toEqual(['facebook_page', 'instagram']);
    // Connecting an account for reading offers Meta, Google, LinkedIn, TikTok and X's read providers; the ones that run ads are separate offers.
    expect(AD_READ_OAUTH_PROVIDERS).toEqual(['meta_ads', 'google_ads', 'linkedin_ads', 'tiktok_ads', 'x_ads']);
    expect(AD_WRITE_OAUTH_PROVIDERS).toEqual(['metawrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads']);
    expect(isAdWriteOAuthProvider('metawrite_ads')).toBe(true);
    expect(isAdWriteOAuthProvider('googlewrite_ads')).toBe(true);
    expect(isAdWriteOAuthProvider('tiktokwrite_ads')).toBe(true);
    expect(isAdWriteOAuthProvider('xwrite_ads')).toBe(true);
    expect(isAdWriteOAuthProvider('meta_ads')).toBe(false);
    expect(isAdWriteOAuthProvider('google_ads')).toBe(false);
    expect(isAdWriteOAuthProvider('linkedin_ads')).toBe(false);
    expect(isAdWriteOAuthProvider('tiktok_ads')).toBe(false);
    expect(isAdWriteOAuthProvider('x_ads')).toBe(false);
    expect(isAdWriteOAuthProvider('sandboxwrite_ads')).toBe(false);
    // Named platforms to the reader.
    expect(adProviderName('meta_ads')).toBe('Meta');
    expect(adProviderName('metawrite_ads')).toBe('Meta');
    expect(adProviderName('google_ads')).toBe('Google Ads');
    expect(adProviderName('googlewrite_ads')).toBe('Google Ads');
    expect(adProviderName('linkedin_ads')).toBe('LinkedIn Ads');
    expect(adProviderName('tiktok_ads')).toBe('TikTok Ads');
    expect(adProviderName('tiktokwrite_ads')).toBe('TikTok Ads');
    expect(adProviderName('x_ads')).toBe('X Ads');
    expect(adProviderName('xwrite_ads')).toBe('X Ads');
    // An unknown platform is shown by its id.
    expect(adProviderName('unknown_ads')).toBe('unknown_ads');
  });

  it('offers an ad platform only where the deployment lists it among the OAuth providers', () => {
    expect(adOAuthProviders({ channels: { oauth: ['facebook_page', 'meta_ads'] } })).toEqual(['meta_ads']);
    expect(adOAuthProviders({ channels: { oauth: ['facebook_page', 'meta_ads', 'metawrite_ads'] } })).toEqual(['meta_ads', 'metawrite_ads']);
    // Social providers alone offer no ad platform.
    expect(adOAuthProviders({ channels: { oauth: ['facebook_page', 'instagram'] } })).toEqual([]);
    expect(adOAuthProviders({ channels: { oauth: [] } })).toEqual([]);
    // A config without the list, without channels, or none at all.
    expect(adOAuthProviders({ channels: {} })).toEqual([]);
    expect(adOAuthProviders({})).toEqual([]);
    expect(adOAuthProviders(null)).toEqual([]);
    expect(adOAuthProviders(undefined)).toEqual([]);
  });

  it('keeps what a deployment offers for reading apart from what it offers for running ads', () => {
    const both = { channels: { oauth: ['facebook_page', 'meta_ads', 'metawrite_ads'] } };
    expect(adReadOAuthProviders(both)).toEqual(['meta_ads']);
    expect(adWriteOAuthProviders(both)).toEqual(['metawrite_ads']);
    // The app for running ads alone offers no way to connect an account for reading, and the other way round.
    expect(adReadOAuthProviders({ channels: { oauth: ['metawrite_ads'] } })).toEqual([]);
    expect(adWriteOAuthProviders({ channels: { oauth: ['metawrite_ads'] } })).toEqual(['metawrite_ads']);
    expect(adWriteOAuthProviders({ channels: { oauth: ['meta_ads'] } })).toEqual([]);
    expect(adWriteOAuthProviders(null)).toEqual([]);
  });

  it('works out what an owner can connect to run ads from the deployment config: Meta, Google Ads, TikTok Ads, and X Ads through their dialogs, the sandbox offline', () => {
    expect(adWriteOffer({ channels: { oauth: ['meta_ads', 'metawrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads'] }, ads: { sandbox: true } })).toEqual({ meta: true, google: true, tiktok: true, x: true, sandbox: true });
    expect(adWriteOffer({ channels: { oauth: ['meta_ads', 'tiktok_ads', 'x_ads'] }, ads: { sandbox: false } })).toEqual({ meta: false, google: false, tiktok: false, x: false, sandbox: false });
    expect(adWriteOffer({ ads: { sandbox: true } })).toEqual({ meta: false, google: false, tiktok: false, x: false, sandbox: true });
    expect(adWriteOffer(null)).toEqual(NO_WRITE_OFFER);
    expect(adWriteOffer(undefined)).toEqual({ meta: false, google: false, tiktok: false, x: false, sandbox: false });
  });

  it('picks the way an account is connected to run ads from its own platform and what is offered', () => {
    const all = { meta: true, google: true, tiktok: true, x: true, sandbox: true };
    expect(writeConnectWay('meta_ads', all)).toBe('meta');
    expect(writeConnectWay('google_ads', all)).toBe('google');
    expect(writeConnectWay('tiktok_ads', all)).toBe('tiktok');
    expect(writeConnectWay('x_ads', all)).toBe('x');
    expect(writeConnectWay('sandbox_ads', all)).toBe('sandbox');
    expect(writeConnectWay('meta_ads', { meta: false, google: true, tiktok: true, x: true, sandbox: true })).toBeNull();
    expect(writeConnectWay('google_ads', { meta: true, google: false, tiktok: true, x: true, sandbox: true })).toBeNull();
    expect(writeConnectWay('tiktok_ads', { meta: true, google: true, tiktok: false, x: true, sandbox: true })).toBeNull();
    expect(writeConnectWay('x_ads', { meta: true, google: true, tiktok: true, x: false, sandbox: true })).toBeNull();
    expect(writeConnectWay('sandbox_ads', { meta: true, google: true, tiktok: true, x: true, sandbox: false })).toBeNull();
    expect(writeConnectWay('meta_ads', NO_WRITE_OFFER)).toBeNull();
    // A platform with no way yet is offered none.
    expect(writeConnectWay('linkedin_ads', all)).toBeNull();
  });

  it('reads the code of an error, when it has one', () => {
    expect(errorCode(new ApiError('ADS_SYNC_TOO_SOON', 429, null))).toBe('ADS_SYNC_TOO_SOON');
    expect(errorCode(new Error('x'))).toBeNull();
    expect(errorCode(null)).toBeNull();
  });
});

describe('the words of the screen', () => {
  const CODES = [
    'ADS_ACCOUNT_NOT_FOUND',
    'ADS_CONNECTION_NOT_FOUND',
    'ADS_CONNECTION_INACTIVE',
    'ADS_SYNC_TOO_SOON',
    'ADS_SYNC_ON_HOLD',
    'ADS_RANGE_INVALID',
    'ADS_SANDBOX_DISABLED',
    'ADS_ROWS_INVALID',
    'ADS_CURRENCY_CHANGED',
    // Running ads (ADR-0043, #2294): the requests and the lowering of a cap.
    'ADS_WRITE_OFF',
    'ADS_WRITE_NEEDS_READ',
    'ADS_MISSING_PAYMENT_METHOD',
    'ADS_CAP_ACCOUNT_UNSYNCED',
    'ADS_CAP_CURRENCY',
    'ADS_REQUEST_OPEN',
    'ADS_WRITE_ALREADY_ON',
    'ADS_ACCOUNT_ALREADY_ON',
    'ADS_LAUNCHES_NOT_BLOCKED',
    'ADS_CAP_NOT_RAISED',
    'ADS_CAP_NOT_SET',
    'ADS_CAP_NOT_LOWER',
    'ADS_CAP_CHANGED',
    'ADS_BLOCK_CHANGED',
    'ADS_SWITCH_CHANGED',
  ] as const;

  it('words every refusal of the ads module in both languages, the kernel Vietnamese when the reader reads Vietnamese', () => {
    for (const code of CODES) {
      const refusal = new ApiError(code, 422, 'Thông báo của máy chủ');
      expect(describeError(refusal, inVi, 'vi'), code).toBe('Thông báo của máy chủ');
      expect(describeError(refusal, inEn, 'en'), code).toBe(en.kernelErrors.codes[code]);
      expect(vi.kernelErrors.codes[code], `vi ${code}`).toBeTruthy();
    }
    expect(describeError(new ApiError('ADS_SYNC_TOO_SOON', 429, null), inEn, 'en')).toBe('This account was just refreshed; try again in about a minute.');
  });

  it('has a sentence for each way an update fails, a currency, a period and a connection state, in both languages', () => {
    for (const messages of [vi.ads, en.ads]) {
      for (const kind of ADS_ERROR_KINDS) expect(messages.errors[kind], kind).toBeTruthy();
      for (const currency of ADS_SANDBOX_CURRENCIES) expect(messages.currencies[currency], currency).toBeTruthy();
      for (const range of ADS_RANGES) expect(messages.ranges[range], range).toBeTruthy();
      for (const status of ['expired', 'revoked', 'error'] as const) {
        expect(messages.connection[status], status).toBeTruthy();
        expect(messages.connectionHint[status], status).toBeTruthy();
      }
    }
    expect(describeError(new ApiError('ADS_SYNC_ON_HOLD', 429, null), inEn, 'en')).toBe(
      'The platform is limiting how often this account is read; the system will try again when the limit ends.',
    );
  });

  it('tells, before a disconnect, that the stored figures stay and that the account can be connected again', () => {
    expect(vi.ads.settings.disconnectBody).toContain('Số liệu đã lưu vẫn được giữ để xem lại.');
    expect(en.ads.settings.disconnectBody).toContain('The stored figures are kept, to read.');
    expect(vi.ads.connectionHint.expired).toContain('Chủ sở hữu hoặc quản trị viên cần kết nối lại');
    expect(en.ads.connectionHint.expired).toContain('An owner or admin must connect the account again');
  });

  it('has the Meta connection words in both languages, with the same shape and the same arguments', () => {
    for (const messages of [vi.ads, en.ads]) {
      for (const text of [...Object.values(messages.connectMeta), ...Object.values(messages.oauth)]) expect(text).toBeTruthy();
    }
    expect(Object.keys(vi.ads.connectMeta).sort()).toEqual(Object.keys(en.ads.connectMeta).sort());
    expect(Object.keys(vi.ads.oauth).sort()).toEqual(Object.keys(en.ads.oauth).sort());
    expect(vi.ads.connectMeta.action).toBe('Kết nối tài khoản quảng cáo Meta');
    expect(en.ads.connectMeta.action).toBe('Connect a Meta ad account');
    expect(en.ads.connectMeta.another).toBe('Connect another Meta ad account');
    expect(vi.ads.oauth.backToAds).toBe('Về Quảng cáo');
    expect(en.ads.oauth.backToAds).toBe('Back to Ads');
    // They say it only reads, with the permission named, and that the connection lasts about 60 days.
    expect(en.ads.connectMeta.note).toContain('only asks for permission to read ad reports');
    expect(vi.ads.connectMeta.note).toContain('chỉ xin quyền đọc báo cáo quảng cáo');
    expect(vi.ads.connectTikTok.note).toContain('trừ khi bạn bật chạy quảng cáo');
    expect(en.ads.connectTikTok.note).toContain('unless you turn on running ads');
    expect(vi.ads.connectX.note).toContain('trừ khi bạn bật chạy quảng cáo');
    expect(en.ads.connectX.note).toContain('unless you turn on running ads');
    expect(en.ads.connectMeta.expiry).toContain('60 days');
    expect(vi.ads.connectMeta.expiry).toContain('60 ngày');
    // The success text names the connected accounts in both languages.
    expect(vi.ads.oauth.connected).toContain('{list}');
    expect(en.ads.oauth.connected).toContain('{list}');
  });

  it('has the words of the connection that can run ads in both languages, with the same arguments', () => {
    for (const messages of [vi.ads, en.ads]) {
      for (const text of [
        messages.canRunAds,
        messages.readOnly,
        messages.oauth.writeTitle,
        messages.oauth.writeConnected,
        messages.oauth.writeFailed,
        messages.settings.disconnectClosesWrite,
        messages.write.accountConnect,
        messages.write.accountConnectedToast,
        messages.write.accountCanRun,
        messages.write.accountStopped,
        messages.write.disableClosesConnections,
        messages.write.platformNote,
      ]) {
        expect(text).toBeTruthy();
      }
      expect(messages.oauth.writeConnected).toContain('{list}');
      expect(messages.oauth.writeFailed).toContain('{list}');
    }
    // Ludy removes the permission at the platform from a sealed copy of the token, seven days at most; if it cannot, the person removes it: said plainly, with where.
    expect(en.ads.write.platformNote).toContain('removes the app’s permission at Meta by itself');
    expect(en.ads.write.platformNote).toContain('seven days at most');
    expect(en.ads.write.platformNote).toContain('Facebook settings (Settings, Business integrations)');
    expect(en.ads.write.platformNote).toContain('Meta still honours the permission');
    expect(en.ads.write.platformNote).toContain('a read-only reconnect works only after you have');
    expect(vi.ads.write.platformNote).toContain('Tích hợp doanh nghiệp');
    expect(en.ads.canRunAds).toContain('Every launch still needs a person to approve it, within the caps.');
    expect(en.kernelErrors.codes.ADS_WRITE_NEEDS_READ).toBe('Connect this ad account for reading first, then connect it to run ads.');
  });

  it('labels the commands of the connection that can run ads in the audit log, in both languages', () => {
    for (const labels of [vi.commands.ads.account, en.commands.ads.account]) {
      expect(labels.link_write).toBeTruthy();
      expect(labels.disconnect).toBeTruthy();
      expect(labels.write_target).toBeTruthy();
    }
  });

  it('writes no tax or VAT figure and no em or en dash anywhere in the screen', () => {
    const text = JSON.stringify([vi.ads, en.ads]);
    expect(text).not.toMatch(new RegExp('[\\u2013\\u2014]'));
    // The CRM product picker's price label states that the customer price includes VAT, with no tax rate or figure.
    // Every other string in the Ads screen must still carry no tax or VAT mention (ADR-0040).
    expect(vi.ads.autopilotBuilder.productPriceVat).toBe('Giá {price} (đã gồm VAT)');
    expect(en.ads.autopilotBuilder.productPriceVat).toBe('Price {price} (VAT included)');
    const withoutProductPriceVat = JSON.stringify([
      { ...vi.ads, autopilotBuilder: { ...vi.ads.autopilotBuilder, productPriceVat: '' } },
      { ...en.ads, autopilotBuilder: { ...en.ads.autopilotBuilder, productPriceVat: '' } },
    ]);
    expect(withoutProductPriceVat).not.toMatch(/\bVAT\b|GTGT|thuế/i);
  });

  it('builds safe Meta Billing URLs strictly from ASCII digits and rejects malformed or injected IDs (#9890)', () => {
    expect(metaAdAccountNumericId('act_1234567890')).toBe('1234567890');
    expect(metaAdAccountNumericId('1234567890')).toBe('1234567890');
    expect(metaAdAccountBillingUrl('act_1234567890')).toBe(
      'https://adsmanager.facebook.com/ads/manager/account_settings/account_billing/?act=1234567890',
    );
    expect(metaAdAccountBillingUrl('987654321')).toBe(
      'https://adsmanager.facebook.com/ads/manager/account_settings/account_billing/?act=987654321',
    );
    for (const bad of ['', 'act_', 'act_123&x=1', 'javascript:alert(1)', 'act_123/../../evil', '123456789012345678901234567890123', 'act_12a34']) {
      expect(metaAdAccountNumericId(bad), bad).toBeNull();
      expect(metaAdAccountBillingUrl(bad), bad).toBeNull();
    }
  });
});

describe('the connection that can run ads (ADR-0043, W0b)', () => {
  const metaWrite = (writeConnectionStatus: AdAccountView['writeConnectionStatus'] = 'active') => account({ provider: 'meta_ads', writeConnectionStatus, canRunAds: writeConnectionStatus === 'active' });
  const sandboxWrite = (writeConnectionStatus: AdAccountView['writeConnectionStatus'] = 'active') => account({ writeConnectionStatus, canRunAds: writeConnectionStatus === 'active' });

  it('tells a connection that is open from one that is closed, and a real platform from the offline sandbox', () => {
    for (const status of ['active', 'expired', 'error'] as const) expect(hasOpenWriteConnection(account({ writeConnectionStatus: status })), status).toBe(true);
    expect(hasOpenWriteConnection(account({ writeConnectionStatus: 'revoked' }))).toBe(false);
    expect(hasOpenWriteConnection(account())).toBe(false);
    // Only a real platform keeps the permission on its side.
    expect(keepsPlatformGrant(metaWrite('active'))).toBe(true);
    expect(keepsPlatformGrant(metaWrite('expired'))).toBe(true);
    expect(keepsPlatformGrant(metaWrite('revoked'))).toBe(false);
    expect(keepsPlatformGrant(account({ provider: 'meta_ads' }))).toBe(false);
    expect(keepsPlatformGrant(sandboxWrite('active'))).toBe(false);
  });

  it('knows a connection that stopped: it existed and is not live now', () => {
    for (const status of ['expired', 'error', 'revoked'] as const) expect(writeConnectionStopped(account({ writeConnectionStatus: status, canRunAds: false })), status).toBe(true);
    expect(writeConnectionStopped(account({ writeConnectionStatus: 'active', canRunAds: true }))).toBe(false);
    expect(writeConnectionStopped(account())).toBe(false);
  });

  it('says, in the confirmation of the switch-off and in both languages, that every connection is closed and where a real platform keeps the permission', () => {
    for (const t of [inEn, inVi]) {
      const note = t('ads.write.platformNote');
      const closes = t('ads.write.disableClosesConnections');
      const reads = t('ads.write.disableClosesReads');
      const body = t('ads.write.disableBody');
      // Nothing to close and no platform's account that ever made a connection to run ads: the confirmation is the old one.
      expect(disableConfirmText(t, [account(), account({ provider: 'meta_ads' })])).toBe(body);
      // A Meta connection: it is closed, and the permission stays at Meta until the app is removed there.
      // The platform's reading connections close too (a Meta permission belongs to the app and the person): said once. A write connection
      // that is already closed counts, since the server remembers it after its account is gone.
      expect(disableConfirmText(t, [account(), metaWrite('active')])).toBe(`${body} ${closes} ${reads} ${note}`);
      expect(disableConfirmText(t, [account(), metaWrite('revoked')])).toBe(`${body} ${reads} ${note}`);
      // One that expired still holds its sealed token and the platform's permission.
      expect(disableConfirmText(t, [metaWrite('expired')])).toBe(`${body} ${closes} ${reads} ${note}`);
      // A reading token that can change campaigns (accepted while running ads was on) closes with the switch-off even with no write
      // connection; the offline sandbox's does not count.
      expect(disableConfirmText(t, [account({ provider: 'meta_ads', extraScopes: ['ads_management'] })])).toBe(`${body} ${reads} ${note}`);
      expect(disableConfirmText(t, [account({ provider: 'meta_ads', extraScopes: ['pages_manage_posts'] })])).toBe(body);
      // A closed connection keeps its scopes but holds no token: it does not warn again.
      expect(disableConfirmText(t, [account({ provider: 'meta_ads', connectionStatus: 'revoked', extraScopes: ['ads_management'] })])).toBe(body);
      expect(disableConfirmText(t, [account({ extraScopes: ['ads_management'] })])).toBe(body);
      // The offline sandbox holds no permission anywhere: closing it is said, the platform note is not.
      expect(disableConfirmText(t, [sandboxWrite('active')])).toBe(`${body} ${closes}`);
    }
  });

  it('adds the platform note to the toast of the switch-off only when a connection was closed on an org with a real platform account', () => {
    const note = inEn('ads.write.platformNote');
    const done = inEn('ads.write.disabledToast');
    expect(disabledToastText(inEn, [metaWrite()], 1, 0)).toBe(`${done} ${note}`);
    expect(disabledToastText(inEn, [metaWrite(), sandboxWrite()], 2, 0)).toBe(`${done} ${note}`);
    // Nothing was closed, or only the sandbox exists: no permission was held anywhere.
    expect(disabledToastText(inEn, [metaWrite()], 0, 0)).toBe(done);
    expect(disabledToastText(inEn, [sandboxWrite()], 1, 0)).toBe(done);
    expect(disabledToastText(inVi, [metaWrite()], 1, 0)).toBe(`${inVi('ads.write.disabledToast')} ${inVi('ads.write.platformNote')}`);
    // Reading connections whose token could change campaigns were closed too: how many, and that they are connected again for reading
    // once the app is removed at Meta, even when no write connection was open.
    const reads = inEn('ads.write.readsClosedToast', { count: '2' });
    expect(disabledToastText(inEn, [metaWrite()], 1, 2)).toBe(`${done} ${reads} ${note}`);
    expect(disabledToastText(inEn, [account({ provider: 'meta_ads' })], 0, 2)).toBe(`${done} ${reads} ${note}`);
    expect(disabledToastText(inEn, [sandboxWrite()], 0, 1)).toBe(`${done} ${inEn('ads.write.readsClosedToast', { count: '1' })}`);
    expect(disabledToastText(inVi, [metaWrite()], 0, 3)).toBe(`${inVi('ads.write.disabledToast')} ${inVi('ads.write.readsClosedToast', { count: '3' })} ${inVi('ads.write.platformNote')}`);
  });

  it('adds the platform note to the toast of withdrawing one account when its connection was closed', () => {
    const note = inEn('ads.write.platformNote');
    const done = inEn('ads.write.accountOffToast');
    expect(accountOffToastText(inEn, metaWrite(), 1)).toBe(`${done} ${note}`);
    expect(accountOffToastText(inEn, metaWrite(), 0)).toBe(done);
    expect(accountOffToastText(inEn, sandboxWrite(), 1)).toBe(done);
    expect(accountOffToastText(inVi, metaWrite(), 1)).toBe(`${inVi('ads.write.accountOffToast')} ${inVi('ads.write.platformNote')}`);
  });

  it('says in the confirmation of a disconnect that the connection to run ads is closed too, with the platform note, only where there is one', () => {
    const name = 'Quảng cáo cửa hàng';
    const body = inEn('ads.settings.disconnectBody', { name });
    const closes = inEn('ads.settings.disconnectClosesWrite');
    const note = inEn('ads.write.platformNote');
    // The old confirmation, for an account that reads only (or whose connection to run ads is closed already).
    expect(disconnectConfirmText(inEn, account({ provider: 'meta_ads' }))).toBe(body);
    expect(disconnectConfirmText(inEn, metaWrite('revoked'))).toBe(body);
    expect(disconnectConfirmText(inEn, metaWrite('active'))).toBe(`${body} ${closes} ${note}`);
    expect(disconnectConfirmText(inEn, metaWrite('error'))).toBe(`${body} ${closes} ${note}`);
    expect(disconnectConfirmText(inEn, sandboxWrite('active'))).toBe(`${body} ${closes}`);
    expect(disconnectConfirmText(inVi, metaWrite('active'))).toContain(inVi('ads.settings.disconnectBody', { name }));
    expect(disconnectConfirmText(inVi, metaWrite('active'))).toContain(inVi('ads.write.platformNote'));

    // Google, TikTok and X use separate write connections: never claim Meta read connections close, and show platform-specific revoke notes.
    const googleWrite = account({ provider: 'google_ads', writeConnectionStatus: 'active', canRunAds: true });
    const tiktokWrite = account({ provider: 'tiktok_ads', writeConnectionStatus: 'active', canRunAds: true });
    const xWrite = account({ provider: 'x_ads', writeConnectionStatus: 'active', canRunAds: true });
    for (const [acc, key] of [
      [googleWrite, 'ads.write.platformNoteGoogle'],
      [tiktokWrite, 'ads.write.platformNoteTikTok'],
      [xWrite, 'ads.write.platformNoteX'],
    ] as const) {
      for (const t of [inEn, inVi]) {
        const confirm = disableConfirmText(t, [acc]);
        expect(confirm, `${acc.provider} confirm`).toContain(t(key));
        expect(confirm, `${acc.provider} no meta note`).not.toContain(t('ads.write.platformNote'));
        expect(confirm, `${acc.provider} no read close`).not.toContain(t('ads.write.disableClosesReads'));
        expect(disabledToastText(t, [acc], 1, 0)).toContain(t(key));
        expect(accountOffToastText(t, acc, 1)).toContain(t(key));
        expect(disconnectConfirmText(t, acc)).toContain(t(key));
      }
    }
  });
});

describe('the platform documents beside the books (slice D1)', () => {
  it('names the sellers of Meta, Google and TikTok, and the sandbox, as a constant', () => {
    expect(AD_PLATFORM_SELLER_NAMES.meta_ads).toEqual(['Meta Platforms', 'Facebook']);
    expect(AD_PLATFORM_SELLER_NAMES.google_ads).toEqual(['Google']);
    expect(AD_PLATFORM_SELLER_NAMES.linkedin_ads).toEqual(['LinkedIn']);
    expect(AD_PLATFORM_SELLER_NAMES.x_ads).toEqual(['X Corp', 'Twitter']);
    expect(AD_PLATFORM_SELLER_NAMES.tiktok_ads).toEqual(['TikTok']);
    expect(AD_PLATFORM_SELLER_NAMES.tiktokwrite_ads).toEqual(AD_PLATFORM_SELLER_NAMES.tiktok_ads);
    expect(AD_PLATFORM_SELLER_NAMES.metawrite_ads).toEqual(AD_PLATFORM_SELLER_NAMES.meta_ads);
    expect(AD_PLATFORM_SELLER_NAMES.googlewrite_ads).toEqual(AD_PLATFORM_SELLER_NAMES.google_ads);
    expect(AD_PLATFORM_SELLER_NAMES.xwrite_ads).toEqual(AD_PLATFORM_SELLER_NAMES.x_ads);
  });

  it('sets Vietnamese marks, case and punctuation aside', () => {
    expect(foldSellerName('  CÔNG TY Đỗ-Việt, Ltd. ')).toBe('cong ty do viet ltd');
    expect(sellerIsPlatform('meta_ads', 'META PLATFORMS')).toBe(true);
    expect(sellerIsPlatform('meta_ads', 'facebook')).toBe(true);
    expect(sellerIsPlatform('google_ads', 'GOOGLE')).toBe(true);
  });

  it('matches a seller that only contains the name, on whole words', () => {
    expect(sellerIsPlatform('meta_ads', 'Meta Platforms Ireland Limited')).toBe(true);
    expect(sellerIsPlatform('meta_ads', 'Facebook Ireland Ltd.')).toBe(true);
    expect(sellerIsPlatform('google_ads', 'Google Asia Pacific Pte. Ltd.')).toBe(true);
    expect(sellerIsPlatform('linkedin_ads', 'LinkedIn Ireland Unlimited Company')).toBe(true);
    expect(sellerIsPlatform('linkedin_ads', 'LinkedIn')).toBe(true);
    expect(sellerIsPlatform('x_ads', 'X Corp.')).toBe(true);
    expect(sellerIsPlatform('x_ads', 'Twitter International Unlimited Company')).toBe(true);
    expect(sellerIsPlatform('tiktok_ads', 'TikTok Pte. Ltd.')).toBe(true);
    expect(sellerIsPlatform('google_ads', 'Googlers Cafe')).toBe(false);
    expect(sellerIsPlatform('meta_ads', 'Metallica Platforms')).toBe(false);
    expect(sellerIsPlatform('meta_ads', 'Meta')).toBe(false);
  });

  it('matches only the names of the account’s own platform, and nothing for a platform without names', () => {
    expect(sellerIsPlatform('google_ads', 'Meta Platforms')).toBe(false);
    expect(sellerIsPlatform('unknown_ads', 'Google')).toBe(false);
  });

  it('asks for the days from the first day of the first month to the last day of the last', () => {
    expect(documentsRange([])).toBeNull();
    expect(documentsRange([{ month: '2026-09' }, { month: '2026-11' }])).toEqual({ from: '2026-09-01', to: '2026-11-30' });
    expect(documentsRange([{ month: '2026-02' }])).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(documentsRange([{ month: '2028-02' }])).toEqual({ from: '2028-02-01', to: '2028-02-29' });
    expect(documentsRange([{ month: '2026-12' }])).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  });

  it('counts the purchase documents of the platform by the month of their date, and not a voided one or a sale', () => {
    const doc = (partyName: string, issueDate: string, over: Partial<{ direction: string; voided: unknown }> = {}) => ({
      direction: 'purchase',
      partyName,
      issueDate,
      voided: null,
      ...over,
    });
    const counts = documentCounts(
      [
        doc('Google Asia Pacific Pte. Ltd.', '2026-09-30'),
        doc('GOOGLE', '2026-09-02'),
        doc('Google Asia Pacific Pte. Ltd.', '2026-11-01'),
        doc('Google', '2026-10-05', { voided: { reversalEntryId: 'r', reason: 'x', voidedAt: '2026-10-06T00:00:00.000Z' } }),
        doc('Google', '2026-10-07', { direction: 'sale' }),
        doc('Công ty Văn phòng phẩm', '2026-10-08'),
      ],
      'google_ads',
    );
    expect([...counts.entries()]).toEqual([
      ['2026-09', 2],
      ['2026-11', 1],
    ]);
  });
});

describe('the bank and card lines that paid the platform (slice D2)', () => {
  const l = (id: string, date: string, description: string, amount: string, bankAccount = '1121') => ({ id, bankAccount, date, description, amount });

  it('groups the platform’s lines by month, newest month first, and totals what went out', () => {
    const months = bankLinesByMonth(
      [
        l('1', '2026-11-05', 'GOOGLE ADS 4567', '-500000'),
        l('2', '2026-09-30', 'Google Asia Pacific', '-1500000.5'),
        l('3', '2026-11-20', 'Google Ads', '-250000'),
        l('4', '2026-09-02', 'Google Ads', '-1000000'),
      ],
      'google_ads',
    );
    expect(months.map((m) => [m.month, m.paid, m.lines.map((x) => x.id)])).toEqual([
      ['2026-11', '750000', ['1', '3']],
      ['2026-09', '2500000.5', ['2', '4']],
    ]);
  });

  it('nets a refund against what went out, exactly', () => {
    const [month] = bankLinesByMonth([l('1', '2026-11-05', 'Google Ads', '-500000.10'), l('2', '2026-11-09', 'Google Ads refund', '100000.05')], 'google_ads');
    expect(month?.paid).toBe('400000.05');
  });

  it('leaves out a line that does not name the platform, as whole words, and every line of a platform without names', () => {
    expect(bankLinesByMonth([l('1', '2026-11-05', 'Googlers Cafe', '-45000'), l('2', '2026-11-06', 'Tien dien', '-900000')], 'google_ads')).toEqual([]);
    expect(bankLinesByMonth([l('1', '2026-11-05', 'Google Ads', '-500000')], 'unknown_ads')).toEqual([]);
    expect(bankLinesByMonth([], 'google_ads')).toEqual([]);
  });

  it('opens the bank screen at the line’s account and month', () => {
    expect(bankLineSearch({ bankAccount: '1121', date: '2026-11-05' })).toEqual({ account: '1121', month: '2026-11' });
  });
});

describe('the warning before a connection ends (#3476)', () => {
  const NOW = Date.parse('2026-11-16T10:00:00.000Z');
  const at = (ms: number) => new Date(NOW + ms).toISOString();
  const acc = (over: Partial<Pick<AdAccountView, 'connectionStatus' | 'connectionExpiresAt' | 'provider'>> = {}) => ({
    connectionStatus: 'active' as AdAccountView['connectionStatus'],
    connectionExpiresAt: at(5 * 86_400_000) as string | null,
    provider: 'meta_ads',
    ...over,
  });

  it('warns 14 days ahead of the end, on the day itself and after it, and not before', () => {
    expect(CONNECTION_WARN_MS).toBe(14 * 86_400_000);
    expect(connectionEndsSoon(acc({ connectionExpiresAt: at(5 * 86_400_000) }), NOW)).toBe(true);
    expect(connectionEndsSoon(acc({ connectionExpiresAt: at(CONNECTION_WARN_MS) }), NOW)).toBe(true);
    expect(connectionEndsSoon(acc({ connectionExpiresAt: at(0) }), NOW)).toBe(true);
    expect(connectionEndsSoon(acc({ connectionExpiresAt: at(-3_600_000) }), NOW)).toBe(true);
    expect(connectionEndsSoon(acc({ connectionExpiresAt: at(CONNECTION_WARN_MS + 1) }), NOW)).toBe(false);
    expect(connectionEndsSoon(acc({ connectionExpiresAt: at(40 * 86_400_000) }), NOW)).toBe(false);
  });

  it('says nothing for a connection with no end date, a bad date, a paused or closed one, or Google (which has its own words)', () => {
    expect(connectionEndsSoon(acc({ connectionExpiresAt: null }), NOW)).toBe(false);
    expect(connectionEndsSoon(acc({ connectionExpiresAt: 'not a date' }), NOW)).toBe(false);
    for (const connectionStatus of ['expired', 'revoked', 'disconnected', 'error'] as const) {
      expect(connectionEndsSoon(acc({ connectionStatus: connectionStatus as AdAccountView['connectionStatus'] }), NOW)).toBe(false);
    }
    expect(connectionEndsSoon(acc({ provider: 'google_ads' }), NOW)).toBe(false);
    expect(connectionEndsSoon(acc({ provider: 'x_ads' }), NOW)).toBe(false);
  });

  it('has the warning in both languages with the date in it', () => {
    const inEn = translatorFor('en');
    const inVi = translatorFor('vi');
    expect(inEn('ads.connectionEndsSoon', { when: '30/11/2026' })).toContain('30/11/2026');
    expect(inVi('ads.connectionEndsSoon', { when: '30/11/2026' })).toContain('30/11/2026');
  });
});
