// SPDX-License-Identifier: AGPL-3.0-only
// The write connection's provider ids and scopes live in two places that cannot import each other (@ludy/ad-platform depends on the
// channel layer only, the contract on neither): the contract's constants (AD_WRITE_PROVIDERS, ADS_SPEND_SCOPES, READ_PROVIDER_OF_WRITE)
// and the adapters' own. This is the one place that depends on both, and keeps them equal (ADR-0043, #2294, W0b).
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { adActivatorsOf, adManagersOf, adPausersOf, adPlatformsOf, adRevokersOf, adStateReadersOf, adWritersOf, adsWriteAppsShared, channelConnectors, channelRefreshers, metaWriteAppShared, tiktokWriteAppShared, xWriteAppShared } from '../src/kernel.ts';
import { AD_PLATFORM_PROVIDERS, GOOGLE_WRITE_PROVIDER, META_FORBIDDEN_SCOPES, META_WRITE_PROVIDER, META_WRITE_SCOPES, SANDBOX_WRITE_PROVIDER, SANDBOX_WRITE_SCOPES, TIKTOK_ADS_SCOPES, TIKTOK_WRITE_PROVIDER, X_ADS_SCOPES, X_WRITE_PROVIDER, X_WRITE_SCOPES } from '@ludy/ad-platform';
import { ADS_SPEND_SCOPES, AD_PROVIDERS, AD_READ_PROVIDERS, AD_WRITE_PROVIDERS, READ_PROVIDER_OF_WRITE, isAdProviderId, isAdWriteProviderId } from '@ludy/kernel-contract';
import { extraScopesForAdAccount } from '@ludy/mod-ads';

describe('the read and write providers of ads', () => {
  it('keep the contract read list equal to the ad-platform registry and exclude Social _ads providers (#2249)', () => {
    expect([...AD_READ_PROVIDERS].sort()).toEqual([...AD_PLATFORM_PROVIDERS].sort());
    expect([...AD_PROVIDERS].sort()).toEqual([...AD_READ_PROVIDERS, ...AD_WRITE_PROVIDERS].sort());
    for (const provider of AD_PROVIDERS) {
      expect(isAdProviderId(provider), provider).toBe(true);
    }
    for (const socialProvider of ['social_ads', 'page_ads', 'threads_social_ads']) {
      expect(isAdProviderId(socialProvider), socialProvider).toBe(false);
    }
  });

  it('are the adapters’ own, each an ad provider id whose read provider is registered', () => {
    expect([...AD_WRITE_PROVIDERS].sort()).toEqual([GOOGLE_WRITE_PROVIDER, META_WRITE_PROVIDER, SANDBOX_WRITE_PROVIDER, TIKTOK_WRITE_PROVIDER, X_WRITE_PROVIDER].sort());
    for (const provider of AD_WRITE_PROVIDERS) {
      expect(isAdProviderId(provider), provider).toBe(true);
      expect(isAdWriteProviderId(provider), provider).toBe(true);
      expect(isAdWriteProviderId(READ_PROVIDER_OF_WRITE[provider]), provider).toBe(false);
      expect(isAdProviderId(READ_PROVIDER_OF_WRITE[provider]), provider).toBe(true);
    }
    expect(READ_PROVIDER_OF_WRITE).toEqual({
      metawrite_ads: 'meta_ads',
      sandboxwrite_ads: 'sandbox_ads',
      googlewrite_ads: 'google_ads',
      tiktokwrite_ads: 'tiktok_ads',
      xwrite_ads: 'x_ads',
    });
  });

  // The database guard (ludy_ads.write_connection_guard) names the twin of an account's provider by a rule, not a list: the write
  // provider of `<x>_ads` is `<x>write_ads`. A provider that breaks the rule would be refused at every attaching.
  it('follow the rule the database guard uses to name the write twin of a read provider', () => {
    for (const provider of AD_WRITE_PROVIDERS) {
      const read = READ_PROVIDER_OF_WRITE[provider];
      expect(read.endsWith('_ads'), read).toBe(true);
      expect(`${read.slice(0, -4)}write_ads`, read).toBe(provider);
    }
  });

  // The reading connector refuses these while running ads is off, and the switch-off closes a connection that holds one: one list.
  it('keep the permissions the reading connector refuses equal to the contract’s spend-capable ones', () => {
    expect([...META_FORBIDDEN_SCOPES].sort()).toEqual([...ADS_SPEND_SCOPES].sort());
  });

  it('ask for the permission that can change campaigns, which the contract counts as spend-capable', () => {
    for (const scopes of [META_WRITE_SCOPES, SANDBOX_WRITE_SCOPES]) {
      expect(scopes).toContain('ads_read');
      expect(scopes.some((scope) => (ADS_SPEND_SCOPES as readonly string[]).includes(scope))).toBe(true);
    }
  });
});

// Whether the deployment's write Meta app is the read ads app or the Pages app decides how far switching running ads off closes the Meta
// reading connections (ADR-0043 point 4): the same app means a person's reading tokens can hold the permission, an app of its own means they
// cannot, and no write app means no write connection to make.
describe('whether the write Meta app is shared', () => {
  it('is shared when it has the id of the read ads app or of the Pages app, and not with an app of its own or none', () => {
    const config = (write: string | undefined, ads: string | undefined, pages: string | undefined) => ({ CHANNEL_META_ADS_WRITE_APP_ID: write, CHANNEL_META_ADS_APP_ID: ads, CHANNEL_META_APP_ID: pages });
    expect(metaWriteAppShared(config('1', '1', undefined))).toBe(true);
    expect(metaWriteAppShared(config('1', '2', '1'))).toBe(true);
    expect(metaWriteAppShared(config('1', '1', '1'))).toBe(true);
    expect(metaWriteAppShared(config('1', '2', '3'))).toBe(false);
    expect(metaWriteAppShared(config('1', undefined, undefined))).toBe(false);
    expect(metaWriteAppShared(config(undefined, '1', '1'))).toBe(false);
    expect(adsWriteAppsShared(config('1', '1', undefined))).toEqual({ metawrite_ads: true });
    expect(adsWriteAppsShared(config('1', '2', '3'))).toEqual({ metawrite_ads: false });
    expect(
      adsWriteAppsShared({
        ...config('1', '2', '3'),
        CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID: '123456-same.apps.googleusercontent.com',
        CHANNEL_GOOGLE_ADS_CLIENT_ID: '123456-same.apps.googleusercontent.com',
      }),
    ).toEqual({ metawrite_ads: false, googlewrite_ads: true });
    expect(tiktokWriteAppShared({ CHANNEL_TIKTOK_ADS_WRITE_APP_ID: 'tt-1', CHANNEL_TIKTOK_ADS_APP_ID: 'tt-1' })).toBe(true);
    expect(tiktokWriteAppShared({ CHANNEL_TIKTOK_ADS_WRITE_APP_ID: 'tt-1', CHANNEL_TIKTOK_CLIENT_KEY: 'tt-1' })).toBe(true);
    expect(tiktokWriteAppShared({ CHANNEL_TIKTOK_ADS_WRITE_APP_ID: 'tt-1', CHANNEL_TIKTOK_ADS_APP_ID: 'tt-2' })).toBe(false);
    expect(
      adsWriteAppsShared({
        ...config('1', '2', '3'),
        CHANNEL_TIKTOK_ADS_WRITE_APP_ID: '7123456789012345678',
        CHANNEL_TIKTOK_ADS_APP_ID: '7123456789012345678',
      }),
    ).toEqual({ metawrite_ads: false, tiktokwrite_ads: true });
    expect(
      adsWriteAppsShared({
        ...config('1', '2', '3'),
        CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID: '123456-write.apps.googleusercontent.com',
        CHANNEL_GOOGLE_ADS_CLIENT_ID: '123456-read.apps.googleusercontent.com',
      }),
    ).toEqual({ metawrite_ads: false, googlewrite_ads: false });
    expect(xWriteAppShared({ CHANNEL_X_ADS_WRITE_CLIENT_ID: 'x-1', CHANNEL_X_ADS_CLIENT_ID: 'x-1' })).toBe(true);
    expect(xWriteAppShared({ CHANNEL_X_ADS_WRITE_CLIENT_ID: 'x-1', CHANNEL_X_CLIENT_ID: 'x-1' })).toBe(true);
    expect(xWriteAppShared({ CHANNEL_X_ADS_WRITE_CLIENT_ID: 'x-1', CHANNEL_X_ADS_CLIENT_ID: 'x-2' })).toBe(false);
    expect(
      adsWriteAppsShared({
        ...config('1', '2', '3'),
        CHANNEL_X_ADS_WRITE_CLIENT_ID: 'x-shared',
        CHANNEL_X_ADS_CLIENT_ID: 'x-shared',
      }),
    ).toEqual({ metawrite_ads: false, xwrite_ads: true });
    expect(
      adsWriteAppsShared({
        ...config('1', '2', '3'),
        CHANNEL_X_ADS_WRITE_CLIENT_ID: 'x-write',
        CHANNEL_X_ADS_CLIENT_ID: 'x-read',
      }),
    ).toEqual({ metawrite_ads: false, xwrite_ads: false });
  });
});

describe('Google Ads configuration and wiring (#2220)', () => {
  const baseEnv = {
    DATABASE_URL: 'postgres://u:p@localhost:5432/ludy',
    PUBLIC_URL: 'http://localhost:8787',
    AUTH_ISSUER: 'http://localhost:9999/auth/v1',
    AUTH_JWT_SECRET: 'a'.repeat(32),
    AUTH_UPSTREAM_URL: 'http://localhost:9999',
  };
  const validClientId = '123456789012-abcdef0123456789.apps.googleusercontent.com';

  it('requires both CHANNEL_GOOGLE_ADS_CLIENT_ID and CHANNEL_GOOGLE_ADS_CLIENT_SECRET or neither, and checks the Google web client id format', () => {
    expect(() => loadConfig({ ...baseEnv, CHANNEL_GOOGLE_ADS_CLIENT_ID: validClientId })).toThrow(
      'set both CHANNEL_GOOGLE_ADS_CLIENT_ID and CHANNEL_GOOGLE_ADS_CLIENT_SECRET, or neither',
    );
    expect(() => loadConfig({ ...baseEnv, CHANNEL_GOOGLE_ADS_CLIENT_SECRET: 'secret-1' })).toThrow(
      'set both CHANNEL_GOOGLE_ADS_CLIENT_ID and CHANNEL_GOOGLE_ADS_CLIENT_SECRET, or neither',
    );
    expect(() =>
      loadConfig({
        ...baseEnv,
        CHANNEL_GOOGLE_ADS_CLIENT_ID: 'not-a-google-client-id',
        CHANNEL_GOOGLE_ADS_CLIENT_SECRET: 'secret-1',
      }),
    ).toThrow('CHANNEL_GOOGLE_ADS_CLIENT_ID is the client id of a Google OAuth web client');
  });

  it('registers google_ads in adPlatformsOf and channelConnectors only when both Google Ads OAuth credentials are set', () => {
    const unconfigured = loadConfig(baseEnv);
    expect(Object.keys(adPlatformsOf(unconfigured))).not.toContain('google_ads');
    expect(Object.keys(channelConnectors(unconfigured))).not.toContain('google_ads');

    const configured = loadConfig({
      ...baseEnv,
      CHANNEL_GOOGLE_ADS_CLIENT_ID: validClientId,
      CHANNEL_GOOGLE_ADS_CLIENT_SECRET: 'secret-1',
    });
    expect(Object.keys(adPlatformsOf(configured))).toContain('google_ads');
    expect(adPlatformsOf(configured).google_ads?.capabilities.resultKinds).toEqual(['conversion']);
    expect(Object.keys(channelConnectors(configured))).toContain('google_ads');
  });

  it('requires all three CHANNEL_GOOGLE_ADS_WRITE_* vars together or none, and wires googlewrite_ads behind ADS_LIVE_LAUNCH (#8082)', () => {
    const writeClientId = '987654321098-writeclient012345.apps.googleusercontent.com';
    expect(() => loadConfig({ ...baseEnv, CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID: writeClientId })).toThrow(
      'set CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID, CHANNEL_GOOGLE_ADS_WRITE_CLIENT_SECRET, and CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN together, or none',
    );
    expect(() =>
      loadConfig({
        ...baseEnv,
        CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID: writeClientId,
        CHANNEL_GOOGLE_ADS_WRITE_CLIENT_SECRET: 'write-secret-1',
      }),
    ).toThrow('set CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID, CHANNEL_GOOGLE_ADS_WRITE_CLIENT_SECRET, and CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN together, or none');
    expect(() =>
      loadConfig({
        ...baseEnv,
        CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID: 'not-a-google-client-id',
        CHANNEL_GOOGLE_ADS_WRITE_CLIENT_SECRET: 'write-secret-1',
        CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN: 'dev-token-1234',
      }),
    ).toThrow('CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID is the client id of a Google OAuth web client');

    const offLive = loadConfig({
      ...baseEnv,
      CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID: writeClientId,
      CHANNEL_GOOGLE_ADS_WRITE_CLIENT_SECRET: 'write-secret-1',
      CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN: 'dev-token-1234',
    });
    expect(Object.keys(channelConnectors(offLive))).toContain('googlewrite_ads');
    expect(Object.keys(adRevokersOf(offLive))).toContain('googlewrite_ads');
    expect(Object.keys(adPlatformsOf(offLive))).not.toContain('googlewrite_ads');
    expect(Object.keys(adWritersOf(offLive))).not.toContain('googlewrite_ads');
    expect(Object.keys(adPausersOf(offLive))).not.toContain('googlewrite_ads');
    expect(Object.keys(adActivatorsOf(offLive))).not.toContain('googlewrite_ads');
    expect(Object.keys(adManagersOf(offLive))).not.toContain('googlewrite_ads');
    expect(Object.keys(adStateReadersOf(offLive))).not.toContain('googlewrite_ads');

    const onLive = loadConfig({
      ...baseEnv,
      ADS_LIVE_LAUNCH: 'true',
      CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID: writeClientId,
      CHANNEL_GOOGLE_ADS_WRITE_CLIENT_SECRET: 'write-secret-1',
      CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN: 'dev-token-1234',
    });
    expect(Object.keys(adWritersOf(onLive))).toContain('googlewrite_ads');
    expect(Object.keys(adPausersOf(onLive))).toContain('googlewrite_ads');
    expect(Object.keys(adActivatorsOf(onLive))).toContain('googlewrite_ads');
    expect(Object.keys(adManagersOf(onLive))).toContain('googlewrite_ads');
    expect(Object.keys(adStateReadersOf(onLive))).toContain('googlewrite_ads');
  });
});

describe('LinkedIn Ads configuration and wiring (#7926)', () => {
  const baseEnv = {
    DATABASE_URL: 'postgres://u:p@localhost:5432/ludy',
    PUBLIC_URL: 'http://localhost:8787',
    AUTH_ISSUER: 'http://localhost:9999/auth/v1',
    AUTH_JWT_SECRET: 'a'.repeat(32),
    AUTH_UPSTREAM_URL: 'http://localhost:9999',
  };
  const validClientId = 'li_client_123456';

  it('requires both CHANNEL_LINKEDIN_ADS_CLIENT_ID and CHANNEL_LINKEDIN_ADS_CLIENT_SECRET or neither, and checks client id format', () => {
    expect(() => loadConfig({ ...baseEnv, CHANNEL_LINKEDIN_ADS_CLIENT_ID: validClientId })).toThrow(
      'set both CHANNEL_LINKEDIN_ADS_CLIENT_ID and CHANNEL_LINKEDIN_ADS_CLIENT_SECRET, or neither',
    );
    expect(() => loadConfig({ ...baseEnv, CHANNEL_LINKEDIN_ADS_CLIENT_SECRET: 'secret-1' })).toThrow(
      'set both CHANNEL_LINKEDIN_ADS_CLIENT_ID and CHANNEL_LINKEDIN_ADS_CLIENT_SECRET, or neither',
    );
    expect(() =>
      loadConfig({
        ...baseEnv,
        CHANNEL_LINKEDIN_ADS_CLIENT_ID: 'bad',
        CHANNEL_LINKEDIN_ADS_CLIENT_SECRET: 'secret-1',
      }),
    ).toThrow('CHANNEL_LINKEDIN_ADS_CLIENT_ID is the client id of the LinkedIn Ads app');
  });

  it('registers linkedin_ads in adPlatformsOf and channelConnectors only when both LinkedIn Ads OAuth credentials are set', () => {
    const unconfigured = loadConfig(baseEnv);
    expect(Object.keys(adPlatformsOf(unconfigured))).not.toContain('linkedin_ads');
    expect(Object.keys(channelConnectors(unconfigured))).not.toContain('linkedin_ads');

    const configured = loadConfig({
      ...baseEnv,
      CHANNEL_LINKEDIN_ADS_CLIENT_ID: validClientId,
      CHANNEL_LINKEDIN_ADS_CLIENT_SECRET: 'secret-1',
    });
    expect(Object.keys(adPlatformsOf(configured))).toContain('linkedin_ads');
    expect(adPlatformsOf(configured).linkedin_ads?.capabilities.resultKinds).toEqual(['leads', 'conversions', 'clicks']);
    expect(Object.keys(channelConnectors(configured))).toContain('linkedin_ads');
  });

  it('treats r_ads and r_ads_reporting as standard read scopes for linkedin_ads and flags anything extra', () => {
    expect(extraScopesForAdAccount('linkedin_ads', ['r_ads', 'r_ads_reporting'])).toEqual([]);
    expect(extraScopesForAdAccount('linkedin_ads', ['r_ads', 'r_ads_reporting', 'rw_ads'])).toEqual(['rw_ads']);
    expect(extraScopesForAdAccount('meta_ads', ['ads_read', 'public_profile', 'pages_manage_posts'])).toEqual(['pages_manage_posts']);
    expect(extraScopesForAdAccount('google_ads', ['https://www.googleapis.com/auth/adwords'])).toEqual([]);
  });
});

describe('TikTok Ads configuration and wiring (#7924)', () => {
  const baseEnv = {
    DATABASE_URL: 'postgres://u:p@localhost:5432/ludy',
    PUBLIC_URL: 'http://localhost:8787',
    AUTH_ISSUER: 'http://localhost:9999/auth/v1',
    AUTH_JWT_SECRET: 'a'.repeat(32),
    AUTH_UPSTREAM_URL: 'http://localhost:9999',
  };
  const validAppId = '7123456789012345678';

  it('requires both CHANNEL_TIKTOK_ADS_APP_ID and CHANNEL_TIKTOK_ADS_APP_SECRET or neither, and checks app id format', () => {
    expect(() => loadConfig({ ...baseEnv, CHANNEL_TIKTOK_ADS_APP_ID: validAppId })).toThrow(
      'set both CHANNEL_TIKTOK_ADS_APP_ID and CHANNEL_TIKTOK_ADS_APP_SECRET, or neither',
    );
    expect(() => loadConfig({ ...baseEnv, CHANNEL_TIKTOK_ADS_APP_SECRET: 'secret-1' })).toThrow(
      'set both CHANNEL_TIKTOK_ADS_APP_ID and CHANNEL_TIKTOK_ADS_APP_SECRET, or neither',
    );
    expect(() =>
      loadConfig({
        ...baseEnv,
        CHANNEL_TIKTOK_ADS_APP_ID: 'bad id!',
        CHANNEL_TIKTOK_ADS_APP_SECRET: 'secret-1',
      }),
    ).toThrow('CHANNEL_TIKTOK_ADS_APP_ID is the app id of the TikTok for Business app');
  });

  it('registers tiktok_ads in adPlatformsOf and channelConnectors only when both TikTok Ads credentials are set', () => {
    const unconfigured = loadConfig(baseEnv);
    expect(Object.keys(adPlatformsOf(unconfigured))).not.toContain('tiktok_ads');
    expect(Object.keys(channelConnectors(unconfigured))).not.toContain('tiktok_ads');

    const configured = loadConfig({
      ...baseEnv,
      CHANNEL_TIKTOK_ADS_APP_ID: validAppId,
      CHANNEL_TIKTOK_ADS_APP_SECRET: 'secret-1',
    });
    expect(Object.keys(adPlatformsOf(configured))).toContain('tiktok_ads');
    expect(adPlatformsOf(configured).tiktok_ads?.capabilities.resultKinds).toEqual(['conversion', 'complete_payment', 'lead', 'clicks']);
    expect(Object.keys(channelConnectors(configured))).toContain('tiktok_ads');
  });

  it('requires https on a public deployment when CHANNEL_TIKTOK_ADS_APP_ID is set, and does not flag TikTok reporting as an extra scope', () => {
    expect(() =>
      loadConfig({
        ...baseEnv,
        PUBLIC_URL: 'http://app.example.com',
        EXPORT_ENCRYPTION_KEY: 'a'.repeat(64),
        ADS_SANDBOX: 'false',
        EINVOICE_SANDBOX: 'false',
        BANK_FEED_SANDBOX: 'false',
        CHANNEL_TIKTOK_ADS_APP_ID: validAppId,
        CHANNEL_TIKTOK_ADS_APP_SECRET: 'secret-1',
      }),
    ).toThrow('on a public deployment it must be https');

    expect(extraScopesForAdAccount('tiktok_ads', [...TIKTOK_ADS_SCOPES])).toEqual([]);
    expect(extraScopesForAdAccount('tiktok_ads', ['reporting', 'campaign.management'])).toEqual(['campaign.management']);
    expect(extraScopesForAdAccount('meta_ads', ['reporting'])).toEqual(['reporting']);
  });
});

describe('TikTok Ads write configuration and wiring (#8084)', () => {
  const baseEnv = {
    DATABASE_URL: 'postgres://u:p@localhost:5432/ludy',
    PUBLIC_URL: 'http://localhost:8787',
    AUTH_ISSUER: 'http://localhost:9999/auth/v1',
    AUTH_JWT_SECRET: 'a'.repeat(32),
    AUTH_UPSTREAM_URL: 'http://localhost:9999',
  };
  const readAppId = '7123456789012345678';
  const writeAppId = '7987654321098765432';

  it('requires both CHANNEL_TIKTOK_ADS_WRITE_APP_ID and CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET or neither, and checks app id format', () => {
    expect(() => loadConfig({ ...baseEnv, CHANNEL_TIKTOK_ADS_WRITE_APP_ID: writeAppId })).toThrow(
      'set both CHANNEL_TIKTOK_ADS_WRITE_APP_ID and CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET, or neither',
    );
    expect(() => loadConfig({ ...baseEnv, CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET: 'write-secret' })).toThrow(
      'set both CHANNEL_TIKTOK_ADS_WRITE_APP_ID and CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET, or neither',
    );
    expect(() =>
      loadConfig({
        ...baseEnv,
        CHANNEL_TIKTOK_ADS_WRITE_APP_ID: 'bad id!',
        CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET: 'write-secret',
      }),
    ).toThrow('CHANNEL_TIKTOK_ADS_WRITE_APP_ID is the app id of the TikTok for Business write app');
  });

  it('wires tiktokwrite_ads connector and revoker when configured, and gates live launch views behind ADS_LIVE_LAUNCH=true', () => {
    const unconfigured = loadConfig(baseEnv);
    expect(Object.keys(channelConnectors(unconfigured))).not.toContain('tiktokwrite_ads');
    expect(Object.keys(adRevokersOf(unconfigured))).not.toContain('tiktokwrite_ads');

    const writeOff = loadConfig({
      ...baseEnv,
      CHANNEL_TIKTOK_ADS_WRITE_APP_ID: writeAppId,
      CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET: 'write-secret',
    });
    expect(Object.keys(channelConnectors(writeOff))).toContain('tiktokwrite_ads');
    expect(Object.keys(adPlatformsOf(writeOff))).not.toContain('tiktokwrite_ads');
    expect(Object.keys(adRevokersOf(writeOff))).toContain('tiktokwrite_ads');
    expect(Object.keys(adWritersOf(writeOff))).not.toContain('tiktokwrite_ads');
    expect(Object.keys(adPausersOf(writeOff))).not.toContain('tiktokwrite_ads');
    expect(Object.keys(adActivatorsOf(writeOff))).not.toContain('tiktokwrite_ads');
    expect(Object.keys(adManagersOf(writeOff))).not.toContain('tiktokwrite_ads');
    expect(Object.keys(adStateReadersOf(writeOff))).not.toContain('tiktokwrite_ads');

    const writeLive = loadConfig({
      ...baseEnv,
      ADS_LIVE_LAUNCH: 'true',
      CHANNEL_TIKTOK_ADS_WRITE_APP_ID: writeAppId,
      CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET: 'write-secret',
    });
    expect(Object.keys(adWritersOf(writeLive))).toContain('tiktokwrite_ads');
    expect(Object.keys(adPausersOf(writeLive))).toContain('tiktokwrite_ads');
    expect(Object.keys(adActivatorsOf(writeLive))).toContain('tiktokwrite_ads');
    expect(Object.keys(adManagersOf(writeLive))).toContain('tiktokwrite_ads');
    expect(Object.keys(adStateReadersOf(writeLive))).toContain('tiktokwrite_ads');
  });

  it('requires distinct read/write TikTok apps and https on a public deployment', () => {
    const publicBase = {
      ...baseEnv,
      PUBLIC_URL: 'https://app.example.com',
      EXPORT_ENCRYPTION_KEY: 'a'.repeat(64),
      ADS_SANDBOX: 'false',
      EINVOICE_SANDBOX: 'false',
      BANK_FEED_SANDBOX: 'false',
      CHANNEL_TIKTOK_ADS_APP_ID: readAppId,
      CHANNEL_TIKTOK_ADS_APP_SECRET: 'read-secret',
    };
    expect(() =>
      loadConfig({
        ...publicBase,
        CHANNEL_TIKTOK_ADS_WRITE_APP_ID: readAppId,
        CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET: 'write-secret',
      }),
    ).toThrow('CHANNEL_TIKTOK_ADS_WRITE_APP_ID is the read TikTok Ads app');

    expect(() =>
      loadConfig({
        ...publicBase,
        PUBLIC_URL: 'http://app.example.com',
        CHANNEL_TIKTOK_ADS_WRITE_APP_ID: writeAppId,
        CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET: 'write-secret',
      }),
    ).toThrow('on a public deployment it must be https');
  });
});

describe('X Ads configuration and wiring (#7925)', () => {
  const baseEnv = {
    DATABASE_URL: 'postgres://u:p@localhost:5432/ludy',
    PUBLIC_URL: 'http://localhost:8787',
    AUTH_ISSUER: 'http://localhost:9999/auth/v1',
    AUTH_JWT_SECRET: 'a'.repeat(32),
    AUTH_UPSTREAM_URL: 'http://localhost:9999',
  };
  const validClientId = 'xads_client_0123456789';

  it('requires both CHANNEL_X_ADS_CLIENT_ID and CHANNEL_X_ADS_CLIENT_SECRET or neither, and checks the X OAuth 2.0 client id format', () => {
    expect(() => loadConfig({ ...baseEnv, CHANNEL_X_ADS_CLIENT_ID: validClientId })).toThrow(
      'set both CHANNEL_X_ADS_CLIENT_ID and CHANNEL_X_ADS_CLIENT_SECRET, or neither',
    );
    expect(() => loadConfig({ ...baseEnv, CHANNEL_X_ADS_CLIENT_SECRET: 'secret-1' })).toThrow(
      'set both CHANNEL_X_ADS_CLIENT_ID and CHANNEL_X_ADS_CLIENT_SECRET, or neither',
    );
    expect(() =>
      loadConfig({
        ...baseEnv,
        CHANNEL_X_ADS_CLIENT_ID: 'short',
        CHANNEL_X_ADS_CLIENT_SECRET: 'secret-1',
      }),
    ).toThrow('CHANNEL_X_ADS_CLIENT_ID is the OAuth 2.0 client id of an X developer app');
  });

  it('registers x_ads in adPlatformsOf, channelConnectors, and channelRefreshers only when both X Ads OAuth credentials are set', () => {
    const unconfigured = loadConfig(baseEnv);
    expect(Object.keys(adPlatformsOf(unconfigured))).not.toContain('x_ads');
    expect(Object.keys(channelConnectors(unconfigured))).not.toContain('x_ads');
    expect(Object.keys(channelRefreshers(unconfigured))).not.toContain('x_ads');

    const configured = loadConfig({
      ...baseEnv,
      CHANNEL_X_ADS_CLIENT_ID: validClientId,
      CHANNEL_X_ADS_CLIENT_SECRET: 'secret-1',
    });
    expect(Object.keys(adPlatformsOf(configured))).toContain('x_ads');
    expect(adPlatformsOf(configured).x_ads?.capabilities.resultKinds).toEqual(['engagements', 'clicks', 'conversion_purchases', 'leads']);
    expect(Object.keys(channelConnectors(configured))).toContain('x_ads');
    expect(Object.keys(channelRefreshers(configured))).toContain('x_ads');
    expect(extraScopesForAdAccount('x_ads', [...X_ADS_SCOPES])).toEqual([]);
    expect(extraScopesForAdAccount('x_ads', [...X_ADS_SCOPES, 'tweet.write'])).toEqual(['tweet.write']);
  });
});

describe('X Ads write configuration and wiring (#8085)', () => {
  const baseEnv = {
    DATABASE_URL: 'postgres://u:p@localhost:5432/ludy',
    PUBLIC_URL: 'http://localhost:8787',
    AUTH_ISSUER: 'http://localhost:9999/auth/v1',
    AUTH_JWT_SECRET: 'a'.repeat(32),
    AUTH_UPSTREAM_URL: 'http://localhost:9999',
  };
  const validWriteClientId = 'xads_write_client_012345';

  it('requires both CHANNEL_X_ADS_WRITE_CLIENT_ID and CHANNEL_X_ADS_WRITE_CLIENT_SECRET or neither, and checks client id format', () => {
    expect(() => loadConfig({ ...baseEnv, CHANNEL_X_ADS_WRITE_CLIENT_ID: validWriteClientId })).toThrow(
      'set both CHANNEL_X_ADS_WRITE_CLIENT_ID and CHANNEL_X_ADS_WRITE_CLIENT_SECRET, or neither',
    );
    expect(() => loadConfig({ ...baseEnv, CHANNEL_X_ADS_WRITE_CLIENT_SECRET: 'secret-1' })).toThrow(
      'set both CHANNEL_X_ADS_WRITE_CLIENT_ID and CHANNEL_X_ADS_WRITE_CLIENT_SECRET, or neither',
    );
    expect(() =>
      loadConfig({
        ...baseEnv,
        CHANNEL_X_ADS_WRITE_CLIENT_ID: 'short',
        CHANNEL_X_ADS_WRITE_CLIENT_SECRET: 'secret-1',
      }),
    ).toThrow('CHANNEL_X_ADS_WRITE_CLIENT_ID is the OAuth 2.0 client id of an X developer app');
  });

  it('registers xwrite_ads connector, refresher, revoker, and gates live writer/pauser/activator/manager/stateReader behind ADS_LIVE_LAUNCH', () => {
    const unconfigured = loadConfig(baseEnv);
    expect(Object.keys(channelConnectors(unconfigured))).not.toContain('xwrite_ads');
    expect(Object.keys(channelRefreshers(unconfigured))).not.toContain('xwrite_ads');
    expect(Object.keys(adRevokersOf(unconfigured))).not.toContain('xwrite_ads');

    const off = loadConfig({
      ...baseEnv,
      CHANNEL_X_ADS_WRITE_CLIENT_ID: validWriteClientId,
      CHANNEL_X_ADS_WRITE_CLIENT_SECRET: 'secret-1',
    });
    expect(Object.keys(adPlatformsOf(off))).not.toContain('xwrite_ads');
    expect(Object.keys(channelConnectors(off))).toContain('xwrite_ads');
    expect(Object.keys(channelRefreshers(off))).toContain('xwrite_ads');
    expect(Object.keys(adRevokersOf(off))).toContain('xwrite_ads');
    expect(Object.keys(adWritersOf(off))).not.toContain('xwrite_ads');
    expect(Object.keys(adPausersOf(off))).not.toContain('xwrite_ads');
    expect(Object.keys(adActivatorsOf(off))).not.toContain('xwrite_ads');
    expect(Object.keys(adManagersOf(off))).not.toContain('xwrite_ads');
    expect(Object.keys(adStateReadersOf(off))).not.toContain('xwrite_ads');

    const live = loadConfig({
      ...baseEnv,
      ADS_LIVE_LAUNCH: 'true',
      CHANNEL_X_ADS_WRITE_CLIENT_ID: validWriteClientId,
      CHANNEL_X_ADS_WRITE_CLIENT_SECRET: 'secret-1',
    });
    expect(Object.keys(adWritersOf(live))).toContain('xwrite_ads');
    expect(Object.keys(adPausersOf(live))).toContain('xwrite_ads');
    expect(Object.keys(adActivatorsOf(live))).toContain('xwrite_ads');
    expect(Object.keys(adManagersOf(live))).toContain('xwrite_ads');
    expect(Object.keys(adStateReadersOf(live))).toContain('xwrite_ads');
    expect(X_WRITE_SCOPES).toEqual(['ads.read', 'ads.write', 'offline.access']);
  });

  it('rejects reusing read X Ads or Social X credentials for X Ads write on a public deployment', () => {
    const publicBase = {
      ...baseEnv,
      PUBLIC_URL: 'https://app.example.com',
      EXPORT_ENCRYPTION_KEY: 'a'.repeat(64),
      ADS_SANDBOX: 'false',
      EINVOICE_SANDBOX: 'false',
      BANK_FEED_SANDBOX: 'false',
    };
    const readClientId = 'xads_read_client_0123456';
    const socialClientId = 'xsocial_client_012345678';

    expect(() =>
      loadConfig({
        ...publicBase,
        CHANNEL_X_ADS_CLIENT_ID: readClientId,
        CHANNEL_X_ADS_CLIENT_SECRET: 'read-secret',
        CHANNEL_X_ADS_WRITE_CLIENT_ID: readClientId,
        CHANNEL_X_ADS_WRITE_CLIENT_SECRET: 'write-secret',
      }),
    ).toThrow(/CHANNEL_X_ADS_WRITE_CLIENT_ID is the read X Ads app or the Social X app/);

    expect(() =>
      loadConfig({
        ...publicBase,
        CHANNEL_X_CLIENT_ID: socialClientId,
        CHANNEL_X_CLIENT_SECRET: 'social-secret',
        CHANNEL_X_ADS_WRITE_CLIENT_ID: socialClientId,
        CHANNEL_X_ADS_WRITE_CLIENT_SECRET: 'write-secret',
      }),
    ).toThrow(/CHANNEL_X_ADS_WRITE_CLIENT_ID is the read X Ads app or the Social X app/);

    expect(() =>
      loadConfig({
        ...publicBase,
        CHANNEL_X_ADS_CLIENT_ID: readClientId,
        CHANNEL_X_ADS_CLIENT_SECRET: 'shared-secret',
        CHANNEL_X_ADS_WRITE_CLIENT_ID: validWriteClientId,
        CHANNEL_X_ADS_WRITE_CLIENT_SECRET: 'shared-secret',
      }),
    ).toThrow(/CHANNEL_X_ADS_WRITE_CLIENT_ID is the read X Ads app or the Social X app/);

    expect(() =>
      loadConfig({
        ...publicBase,
        CHANNEL_X_CLIENT_ID: socialClientId,
        CHANNEL_X_CLIENT_SECRET: 'shared-social-secret',
        CHANNEL_X_ADS_WRITE_CLIENT_ID: validWriteClientId,
        CHANNEL_X_ADS_WRITE_CLIENT_SECRET: 'shared-social-secret',
      }),
    ).toThrow(/CHANNEL_X_ADS_WRITE_CLIENT_ID is the read X Ads app or the Social X app/);

    expect(() =>
      loadConfig({
        ...publicBase,
        CHANNEL_X_ADS_CLIENT_ID: readClientId,
        CHANNEL_X_ADS_CLIENT_SECRET: 'read-secret',
        CHANNEL_X_CLIENT_ID: socialClientId,
        CHANNEL_X_CLIENT_SECRET: 'social-secret',
        CHANNEL_X_ADS_WRITE_CLIENT_ID: validWriteClientId,
        CHANNEL_X_ADS_WRITE_CLIENT_SECRET: 'distinct-write-secret',
      }),
    ).not.toThrow();
  });
});

