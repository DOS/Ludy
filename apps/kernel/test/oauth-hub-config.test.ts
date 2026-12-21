// SPDX-License-Identifier: AGPL-3.0-only
// Configuration, pilot-check, and kernel wiring tests for the optional external OAuth hub adapter (#8077, ADR-0025).
import { describe, expect, it } from 'vitest';
import { OAuthHubConnector, OAuthHubRefresher } from '@ludy/ad-platform';
import { OAUTH_HUB_SOCIAL_PROVIDERS, SocialOAuthHubConnector } from '@ludy/channel';
import { loadConfig } from '../src/config.ts';
import {
  adActivatorsOf,
  adManagersOf,
  adPausersOf,
  adPlatformsOf,
  adRevokersOf,
  adStateReadersOf,
  adWritersOf,
  adsWriteAppsShared,
  channelConnectors,
  channelPublishers,
  channelRefreshers,
  oauthHubConfig,
  oauthHubSocialConfig,
} from '../src/kernel.ts';
import { checkEnv } from '../src/pilot-check.ts';

const BASE = {
  DATABASE_URL: 'postgres://localhost/x',
  AUTH_JWT_SECRET: 'unit-test-jwt-secret-0123456789abcdef',
  AUTH_ISSUER: 'crove-auth',
  WEB_DIST: '/nonexistent',
};

const PUBLIC_DEPLOYMENT = {
  PUBLIC_URL: 'https://books.example.com',
  PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1',
  LUDY_CONTEXT_TOKEN_KEY: Buffer.alloc(48, 5).toString('base64'),
  EXPORT_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  AUTH_AUTOCONFIRM: 'false',
};

describe('CHANNEL_OAUTH_HUB_* config validation (#8077)', () => {
  it('defaults to unset/empty with zero behavior change when omitted', () => {
    const config = loadConfig(BASE);
    expect(config.CHANNEL_OAUTH_HUB_URL).toBeUndefined();
    expect(config.CHANNEL_OAUTH_HUB_API_KEY).toBeUndefined();
    expect(config.CHANNEL_OAUTH_HUB_PROVIDERS).toEqual([]);
    expect(config.CHANNEL_OAUTH_HUB_APP_ID).toBe('ludy');
    expect(config.CHANNEL_OAUTH_HUB_APP_HEADER).toBe('X-App-ID');
    expect(oauthHubConfig(config)).toBeNull();
  });

  it('normalizes trailing slashes and validates URL, API key, provider allowlist, app ID, and app header', () => {
    const config = loadConfig({
      ...BASE,
      CHANNEL_OAUTH_HUB_URL: 'https://oauth-hub.example.test///',
      CHANNEL_OAUTH_HUB_API_KEY: 'hub-api-key-0123456789abcdef',
      CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads, metawrite_ads, google_ads, meta_ads',
      CHANNEL_OAUTH_HUB_APP_ID: 'ludy-hosted',
      CHANNEL_OAUTH_HUB_APP_HEADER: 'X-Custom-App-ID',
    });
    expect(config.CHANNEL_OAUTH_HUB_URL).toBe('https://oauth-hub.example.test');
    expect(config.CHANNEL_OAUTH_HUB_PROVIDERS).toEqual(['meta_ads', 'metawrite_ads', 'google_ads']);
    expect(config.CHANNEL_OAUTH_HUB_APP_ID).toBe('ludy-hosted');
    expect(config.CHANNEL_OAUTH_HUB_APP_HEADER).toBe('X-Custom-App-ID');
    expect(oauthHubConfig(config)).not.toBeNull();

    // Missing API key when URL is set
    expect(() =>
      loadConfig({
        ...BASE,
        CHANNEL_OAUTH_HUB_URL: 'https://oauth-hub.example.test',
      }),
    ).toThrow(/CHANNEL_OAUTH_HUB_API_KEY/);

    // Providers set without URL
    expect(() =>
      loadConfig({
        ...BASE,
        CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads',
      }),
    ).toThrow(/CHANNEL_OAUTH_HUB_URL/);

    // Unknown provider ID rejected at config load time
    expect(() =>
      loadConfig({
        ...BASE,
        CHANNEL_OAUTH_HUB_URL: 'https://oauth-hub.example.test',
        CHANNEL_OAUTH_HUB_API_KEY: 'hub-api-key-0123456789abcdef',
        CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads, unknown_provider',
      }),
    ).toThrow(/unknown provider/);

    // Userinfo, query, hash, or non-http(s) rejected
    for (const badUrl of [
      'ftp://oauth-hub.example.test',
      'https://user:pass@oauth-hub.example.test',
      'https://oauth-hub.example.test?foo=1',
      'https://oauth-hub.example.test#hash',
    ]) {
      expect(() =>
        loadConfig({
          ...BASE,
          CHANNEL_OAUTH_HUB_URL: badUrl,
          CHANNEL_OAUTH_HUB_API_KEY: 'hub-api-key-0123456789abcdef',
        }),
      ).toThrow();
    }

    // Invalid app ID or reserved app header rejected
    expect(() =>
      loadConfig({
        ...BASE,
        CHANNEL_OAUTH_HUB_APP_ID: 'UPPERCASE_INVALID',
      }),
    ).toThrow();
    expect(() =>
      loadConfig({
        ...BASE,
        CHANNEL_OAUTH_HUB_APP_HEADER: 'Authorization',
      }),
    ).toThrow();
  });

  it('enforces https non-localhost URL and non-sample API key on public deployments', () => {
    expect(() =>
      loadConfig({
        ...BASE,
        ...PUBLIC_DEPLOYMENT,
        CHANNEL_OAUTH_HUB_URL: 'http://oauth-hub.example.test',
        CHANNEL_OAUTH_HUB_API_KEY: 'hub-api-key-0123456789abcdef',
      }),
    ).toThrow(/https/);

    expect(() =>
      loadConfig({
        ...BASE,
        ...PUBLIC_DEPLOYMENT,
        CHANNEL_OAUTH_HUB_URL: 'https://localhost:4100',
        CHANNEL_OAUTH_HUB_API_KEY: 'hub-api-key-0123456789abcdef',
      }),
    ).toThrow(/https non-localhost/);

    expect(() =>
      loadConfig({
        ...BASE,
        ...PUBLIC_DEPLOYMENT,
        CHANNEL_OAUTH_HUB_URL: 'https://oauth-hub.example.test',
        CHANNEL_OAUTH_HUB_API_KEY: 'change-me-hub-secret',
      }),
    ).toThrow(/sample value/);

    // Valid public deployment with hub-only write provider (no local direct provider secrets required)
    const ok = loadConfig({
      ...BASE,
      ...PUBLIC_DEPLOYMENT,
      CHANNEL_OAUTH_HUB_URL: 'https://oauth-hub.example.test',
      CHANNEL_OAUTH_HUB_API_KEY: 'hub-api-key-0123456789abcdef',
      CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads,metawrite_ads,google_ads,googlewrite_ads',
    });
    expect(ok.CHANNEL_OAUTH_HUB_PROVIDERS).toEqual(['meta_ads', 'metawrite_ads', 'google_ads', 'googlewrite_ads']);
  });

  it('flags sample CHANNEL_OAUTH_HUB_API_KEY in pilot-check', () => {
    const results = checkEnv({
      PUBLIC_URL: 'https://books.example.com',
      CHANNEL_OAUTH_HUB_API_KEY: 'change-me-oauth-hub-key',
    });
    expect(
      results.some((r) => r.item === 'Secrets' && r.status === 'fail' && r.message.includes('CHANNEL_OAUTH_HUB_API_KEY')),
    ).toBe(true);
  });

  it('allows standalone CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN only when googlewrite_ads is routed through the hub', () => {
    // Rejected in direct mode (no hub)
    expect(() =>
      loadConfig({
        ...BASE,
        CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN: 'dev-token-123456',
      }),
    ).toThrow(/CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID/);

    // Rejected when hub is set but googlewrite_ads is NOT in CHANNEL_OAUTH_HUB_PROVIDERS
    expect(() =>
      loadConfig({
        ...BASE,
        CHANNEL_OAUTH_HUB_URL: 'http://localhost:4100',
        CHANNEL_OAUTH_HUB_API_KEY: 'hub-api-key-0123456789abcdef',
        CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads,metawrite_ads',
        CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN: 'dev-token-123456',
      }),
    ).toThrow(/CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID/);

    // Allowed when hub is set AND googlewrite_ads is in CHANNEL_OAUTH_HUB_PROVIDERS (with direct client id/secret unset)
    const hubOnly = loadConfig({
      ...BASE,
      CHANNEL_OAUTH_HUB_URL: 'http://localhost:4100',
      CHANNEL_OAUTH_HUB_API_KEY: 'hub-api-key-0123456789abcdef',
      CHANNEL_OAUTH_HUB_PROVIDERS: 'googlewrite_ads',
      CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN: 'dev-token-123456',
    });
    expect(hubOnly.CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN).toBe('dev-token-123456');
  });
});

describe('Kernel OAuth hub wiring (#8077)', () => {
  it('wires connectors, refreshers, platforms, revokers, isolated write-shared flags, and keeps live-write gate intact', () => {
    const baseHubConfig = loadConfig({
      ...BASE,
      ADS_SANDBOX: 'false',
      ADS_LIVE_LAUNCH: 'false',
      CHANNEL_OAUTH_HUB_URL: 'http://localhost:4100',
      CHANNEL_OAUTH_HUB_API_KEY: 'hub-api-key-0123456789abcdef',
      CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads,google_ads,linkedin_ads,metawrite_ads,googlewrite_ads,tiktokwrite_ads,xwrite_ads',
    });

    const connectors = channelConnectors(baseHubConfig);
    expect(connectors.meta_ads).toBeInstanceOf(OAuthHubConnector);
    expect(connectors.metawrite_ads).toBeInstanceOf(OAuthHubConnector);
    expect(connectors.googlewrite_ads).toBeInstanceOf(OAuthHubConnector);

    const refreshers = channelRefreshers(baseHubConfig);
    expect(refreshers.meta_ads).toBeInstanceOf(OAuthHubRefresher);
    expect(refreshers.xwrite_ads).toBeInstanceOf(OAuthHubRefresher);

    // adPlatformsOf includes only read providers, never write providers
    const platforms = adPlatformsOf(baseHubConfig);
    expect(Object.keys(platforms).sort()).toEqual(['google_ads', 'linkedin_ads', 'meta_ads']);

    // adRevokersOf includes both read and write hub providers
    const revokers = adRevokersOf(baseHubConfig);
    expect(revokers.meta_ads).toBeDefined();
    expect(revokers.metawrite_ads).toBeDefined();
    expect(revokers.googlewrite_ads).toBeDefined();
    expect(revokers.tiktokwrite_ads).toBeDefined();
    expect(revokers.xwrite_ads).toBeDefined();

    // Hub-only write providers leave direct write env vars unset so shared=false
    expect(adsWriteAppsShared(baseHubConfig)).toEqual({
      metawrite_ads: false,
      googlewrite_ads: false,
      tiktokwrite_ads: false,
      xwrite_ads: false,
    });

    // Hybrid deployment with shared direct Meta app ID still reports metawrite_ads=true (never masked by hub)
    const hybridSharedConfig = loadConfig({
      ...BASE,
      CHANNEL_META_ADS_APP_ID: '1234567890',
      CHANNEL_META_ADS_APP_SECRET: 'meta-ads-secret',
      CHANNEL_META_ADS_WRITE_APP_ID: '1234567890',
      CHANNEL_META_ADS_WRITE_APP_SECRET: 'meta-ads-secret',
      CHANNEL_OAUTH_HUB_URL: 'http://localhost:4100',
      CHANNEL_OAUTH_HUB_API_KEY: 'hub-api-key-0123456789abcdef',
      CHANNEL_OAUTH_HUB_PROVIDERS: 'metawrite_ads',
    });
    expect(adsWriteAppsShared(hybridSharedConfig).metawrite_ads).toBe(true);

    // ADS_LIVE_LAUNCH=false keeps ALL live write adapters empty even when hub write providers are configured
    expect(Object.keys(adWritersOf(baseHubConfig))).toEqual([]);
    expect(Object.keys(adPausersOf(baseHubConfig))).toEqual([]);
    expect(Object.keys(adActivatorsOf(baseHubConfig))).toEqual([]);
    expect(Object.keys(adManagersOf(baseHubConfig))).toEqual([]);
    expect(Object.keys(adStateReadersOf(baseHubConfig))).toEqual([]);

    // ADS_LIVE_LAUNCH=true on localhost enables hub write adapters
    const liveHubConfig = loadConfig({
      ...BASE,
      ADS_SANDBOX: 'false',
      ADS_LIVE_LAUNCH: 'true',
      CHANNEL_OAUTH_HUB_URL: 'http://localhost:4100',
      CHANNEL_OAUTH_HUB_API_KEY: 'hub-api-key-0123456789abcdef',
      CHANNEL_OAUTH_HUB_PROVIDERS: 'metawrite_ads,googlewrite_ads,tiktokwrite_ads,xwrite_ads',
      CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN: 'dev-token-123',
    });
    expect(Object.keys(adWritersOf(liveHubConfig)).sort()).toEqual(['googlewrite_ads', 'metawrite_ads', 'tiktokwrite_ads', 'xwrite_ads']);
    expect(Object.keys(adPausersOf(liveHubConfig)).sort()).toEqual(['googlewrite_ads', 'metawrite_ads', 'tiktokwrite_ads', 'xwrite_ads']);
    expect(Object.keys(adActivatorsOf(liveHubConfig)).sort()).toEqual(['googlewrite_ads', 'metawrite_ads', 'tiktokwrite_ads', 'xwrite_ads']);
    expect(Object.keys(adManagersOf(liveHubConfig)).sort()).toEqual(['googlewrite_ads', 'metawrite_ads', 'tiktokwrite_ads', 'xwrite_ads']);
    expect(Object.keys(adStateReadersOf(liveHubConfig)).sort()).toEqual(['googlewrite_ads', 'metawrite_ads', 'tiktokwrite_ads', 'xwrite_ads']);
  });
});

describe('Social OAuth hub config & wiring extension (#9255)', () => {
  it('accepts all 9 Social providers, keeps oauthHubConfig Ads-only, and allows CHANNEL_LINKEDIN_ORGANIZATIONS with hub linkedin_page', () => {
    const socialProviders = OAUTH_HUB_SOCIAL_PROVIDERS.join(',');
    const config = loadConfig({
      ...BASE,
      ...PUBLIC_DEPLOYMENT,
      CHANNEL_OAUTH_HUB_URL: 'https://oauth-hub.example.test',
      CHANNEL_OAUTH_HUB_API_KEY: 'hub-api-key-0123456789abcdef',
      CHANNEL_OAUTH_HUB_PROVIDERS: socialProviders,
      CHANNEL_LINKEDIN_ORGANIZATIONS: 'true',
    });

    expect(config.CHANNEL_OAUTH_HUB_PROVIDERS).toEqual([...OAUTH_HUB_SOCIAL_PROVIDERS]);
    expect(oauthHubConfig(config)).toBeNull();
    const socialHub = oauthHubSocialConfig(config);
    expect(socialHub).not.toBeNull();
    expect(socialHub?.providers).toEqual([...OAUTH_HUB_SOCIAL_PROVIDERS]);

    // Refuses CHANNEL_LINKEDIN_ORGANIZATIONS=true when neither direct LinkedIn credentials nor hub linkedin_page are enabled.
    expect(() =>
      loadConfig({
        ...BASE,
        CHANNEL_OAUTH_HUB_URL: 'http://localhost:4100',
        CHANNEL_OAUTH_HUB_API_KEY: 'hub-api-key-0123456789abcdef',
        CHANNEL_OAUTH_HUB_PROVIDERS: 'linkedin',
        CHANNEL_LINKEDIN_ORGANIZATIONS: 'true',
      }),
    ).toThrow(/CHANNEL_LINKEDIN_ORGANIZATIONS/);
  });

  it('wires SocialOAuthHubConnector, wrapped Social publishers, and refreshers in hub-only and hybrid modes', () => {
    const hubOnlyConfig = loadConfig({
      ...BASE,
      CHANNEL_OAUTH_HUB_URL: 'http://localhost:4100',
      CHANNEL_OAUTH_HUB_API_KEY: 'hub-api-key-0123456789abcdef',
      CHANNEL_OAUTH_HUB_PROVIDERS: OAUTH_HUB_SOCIAL_PROVIDERS.join(','),
    });

    const connectors = channelConnectors(hubOnlyConfig);
    const publishers = channelPublishers(hubOnlyConfig);
    const refreshers = channelRefreshers(hubOnlyConfig);
    for (const provider of OAUTH_HUB_SOCIAL_PROVIDERS) {
      expect(connectors[provider]).toBeInstanceOf(SocialOAuthHubConnector);
      expect(publishers[provider]).toBeDefined();
      expect(refreshers[provider]).toBeInstanceOf(OAuthHubRefresher);
    }
    expect(refreshers.youtube?.horizonSeconds).toBe(15 * 60);
    expect(refreshers.x?.horizonSeconds).toBe(30 * 60);
    expect(refreshers.tiktok?.horizonSeconds).toBe(2 * 3600);
    expect(refreshers.threads?.horizonSeconds).toBe(7 * 86_400);
    expect(refreshers.zalo_oa?.horizonSeconds).toBe(6 * 3600);

    // Hybrid mode: hub overrides connector & wraps direct publisher/refresher when both are configured.
    const hybridConfig = loadConfig({
      ...BASE,
      CHANNEL_META_APP_ID: '1234567890',
      CHANNEL_META_APP_SECRET: 'meta-direct-secret',
      CHANNEL_ZALO_APP_ID: '4318000000000000001',
      CHANNEL_ZALO_APP_SECRET: 'zalo-direct-secret',
      CHANNEL_OAUTH_HUB_URL: 'http://localhost:4100',
      CHANNEL_OAUTH_HUB_API_KEY: 'hub-api-key-0123456789abcdef',
      CHANNEL_OAUTH_HUB_PROVIDERS: 'facebook_page,zalo_oa',
    });
    const hybridConnectors = channelConnectors(hybridConfig);
    const hybridPublishers = channelPublishers(hybridConfig);
    const hybridRefreshers = channelRefreshers(hybridConfig);
    expect(hybridConnectors.facebook_page).toBeInstanceOf(SocialOAuthHubConnector);
    expect(hybridConnectors.zalo_oa).toBeInstanceOf(SocialOAuthHubConnector);
    // Instagram keeps direct connector when only facebook_page and zalo_oa use the hub.
    expect(hybridConnectors.instagram).not.toBeInstanceOf(SocialOAuthHubConnector);
    expect(hybridPublishers.facebook_page).toBeDefined();
    expect(hybridPublishers.zalo_oa).toBeDefined();
    expect(hybridRefreshers.zalo_oa).toBeInstanceOf(OAuthHubRefresher);
  });
});
