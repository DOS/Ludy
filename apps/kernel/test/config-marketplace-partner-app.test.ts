// SPDX-License-Identifier: AGPL-3.0-only
// Ludy's own Lazada partner app (#5491): the deployment's key and secret are both set or neither (refused at boot otherwise), in the shape a connection's secret allows, and no error echoes a value.
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { channelRefreshers, lazadaPartnerApp, marketplaceProvidersOf } from '../src/kernel.ts';

const BASE = { DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: 'unit-test-jwt-secret-0123456789abcdef', AUTH_ISSUER: 'crove-auth' };
const KEY = '900001';
const SECRET = 'config-test-not-a-real-lazada-secret';

describe('MARKETPLACE_LAZADA_APP_KEY and MARKETPLACE_LAZADA_APP_SECRET', () => {
  it('are optional, and set together', () => {
    const none = loadConfig({ ...BASE });
    expect(none.MARKETPLACE_LAZADA_APP_KEY).toBeUndefined();
    expect(none.MARKETPLACE_LAZADA_APP_SECRET).toBeUndefined();
    const both = loadConfig({ ...BASE, MARKETPLACE_LAZADA_APP_KEY: ` ${KEY} `, MARKETPLACE_LAZADA_APP_SECRET: SECRET });
    expect(both.MARKETPLACE_LAZADA_APP_KEY).toBe(KEY);
    expect(both.MARKETPLACE_LAZADA_APP_SECRET).toBe(SECRET);
    // An empty value is unset, as for every optional setting (docker compose passes an empty string).
    expect(loadConfig({ ...BASE, MARKETPLACE_LAZADA_APP_KEY: '', MARKETPLACE_LAZADA_APP_SECRET: '' }).MARKETPLACE_LAZADA_APP_KEY).toBeUndefined();
  });

  it('refuse one without the other, and say which, without the value', () => {
    expect(() => loadConfig({ ...BASE, MARKETPLACE_LAZADA_APP_KEY: KEY })).toThrow(/set both MARKETPLACE_LAZADA_APP_KEY and MARKETPLACE_LAZADA_APP_SECRET, or neither/);
    expect(() => loadConfig({ ...BASE, MARKETPLACE_LAZADA_APP_SECRET: SECRET })).toThrow(/set both MARKETPLACE_LAZADA_APP_KEY and MARKETPLACE_LAZADA_APP_SECRET, or neither/);
    for (const env of [{ MARKETPLACE_LAZADA_APP_KEY: KEY }, { MARKETPLACE_LAZADA_APP_SECRET: SECRET }]) {
      try {
        loadConfig({ ...BASE, ...env });
      } catch (error) {
        expect(String(error)).not.toContain(SECRET);
        expect(String(error)).not.toContain(KEY);
      }
    }
  });

  it('refuse a value a connection\'s secret could not hold, without echoing it', () => {
    const bad = 'has a space';
    for (const env of [{ MARKETPLACE_LAZADA_APP_KEY: bad, MARKETPLACE_LAZADA_APP_SECRET: SECRET }, { MARKETPLACE_LAZADA_APP_KEY: KEY, MARKETPLACE_LAZADA_APP_SECRET: bad }, { MARKETPLACE_LAZADA_APP_KEY: 'k'.repeat(101), MARKETPLACE_LAZADA_APP_SECRET: SECRET }]) {
      let message = '';
      try {
        loadConfig({ ...BASE, ...env });
      } catch (error) {
        message = String(error);
      }
      expect(message).toMatch(/MARKETPLACE_LAZADA_APP_(KEY|SECRET) is the app (key|secret) of the Lazada app/);
      expect(message).not.toContain(bad);
      expect(message).not.toContain(SECRET);
    }
  });
});

describe('the deployment\'s Lazada app in the providers and the refreshers', () => {
  const partner = { MARKETPLACE_PROVIDERS: 'lazada', MARKETPLACE_LAZADA_APP_KEY: KEY, MARKETPLACE_LAZADA_APP_SECRET: SECRET };

  it('turns Lazada into a partner-app adapter only where both are set AND lazada is named', () => {
    const on = marketplaceProvidersOf(partner).lazada;
    expect(on?.connectFields).toEqual([]);
    expect(on?.partnerApp).toEqual({ publicId: KEY });
    expect(JSON.stringify(on?.partnerApp)).not.toContain(SECRET);
    expect(typeof on?.authorizeUrl).toBe('function');
    // The seller's own app stays where the pair is not set (self-hosted), and the pair alone offers nothing.
    const own = marketplaceProvidersOf({ MARKETPLACE_PROVIDERS: 'lazada' }).lazada;
    expect(own?.connectFields).toEqual(['appKey', 'appSecret']);
    expect(own?.partnerApp).toBeUndefined();
    expect(marketplaceProvidersOf({ MARKETPLACE_PROVIDERS: '', MARKETPLACE_LAZADA_APP_KEY: KEY, MARKETPLACE_LAZADA_APP_SECRET: SECRET }).lazada).toBeUndefined();
    expect(lazadaPartnerApp(loadConfig({ ...BASE, ...partner }))).toMatchObject({ publicField: 'appKey', publicId: KEY });
  });

  it('wraps the Lazada refresher on the partner app: a stored public id that is not the deployment\'s is refused with no call', async () => {
    const cfg = loadConfig({ ...BASE, ...partner });
    const refresher = channelRefreshers(cfg).marketplace_lazada;
    expect(await refresher?.refresh(JSON.stringify({ app: 'partner', appKey: '123456', refreshToken: 'rt' }))).toEqual({ refused: 'APP_CHANGED' });
    // Without the pair the plain refresher reads the same secret as malformed (no app secret in it) and refuses it too, so a partner connection never renews without the deployment's app.
    const plain = channelRefreshers(loadConfig({ ...BASE, MARKETPLACE_PROVIDERS: 'lazada' })).marketplace_lazada;
    expect(await plain?.refresh(JSON.stringify({ app: 'partner', appKey: KEY, refreshToken: 'rt' }))).toEqual({ refused: 'BAD_SECRET' });
  });
});
