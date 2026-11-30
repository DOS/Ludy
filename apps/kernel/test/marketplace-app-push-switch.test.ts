// SPDX-License-Identifier: AGPL-3.0-only
// The switch of Ludy's app-level marketplace push (#5491 slices 4 and 5, MARKETPLACE_APP_PUSH): an adapter's app route, its worker relay entry and the push card are on only when the adapter is LISTED there AND is
// offered (MARKETPLACE_PROVIDERS) AND its partner app is complete. Unset means `lazada` only (it has been live since slice 4, so unset changes nothing); empty means none; TikTok Shop and Shopee are added to the list only
// after their callbacks are registered and the live check (#2522) has passed. No database and no network: the pure gating and the config's reading of the variable.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { marketplacePartnerAppsOf } from '../src/kernel.ts';

const BASE = { DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: 'unit-test-jwt-secret-0123456789abcdef', AUTH_ISSUER: 'crove-auth' };
// Every app complete and every adapter offered: only the switch decides.
const ALL = {
  MARKETPLACE_PROVIDERS: 'lazada,tiktok_shop,shopee',
  MARKETPLACE_LAZADA_APP_KEY: '900001',
  MARKETPLACE_LAZADA_APP_SECRET: 'switch-test-lazada-secret',
  MARKETPLACE_TIKTOK_APP_KEY: '6dep0key',
  MARKETPLACE_TIKTOK_APP_SECRET: 'switch-test-tiktok-secret',
  MARKETPLACE_TIKTOK_SERVICE_ID: '7000000000099',
  MARKETPLACE_SHOPEE_PARTNER_ID: '1000012',
  MARKETPLACE_SHOPEE_PARTNER_KEY: 'switch-test-shopee-key',
};
const on = (env: Record<string, string | undefined>) =>
  Object.keys(marketplacePartnerAppsOf({ ...ALL, ...(env as Partial<typeof ALL>) })).sort();

describe('MARKETPLACE_APP_PUSH in the configuration', () => {
  it('is `lazada` when unset, empty when empty, and a list as written', () => {
    expect(loadConfig(BASE).MARKETPLACE_APP_PUSH).toBe('lazada');
    expect(loadConfig({ ...BASE, MARKETPLACE_APP_PUSH: '' }).MARKETPLACE_APP_PUSH).toBe('');
    expect(loadConfig({ ...BASE, MARKETPLACE_APP_PUSH: 'lazada,tiktok_shop,shopee' }).MARKETPLACE_APP_PUSH).toBe('lazada,tiktok_shop,shopee');
    expect(loadConfig({ ...BASE, MARKETPLACE_APP_PUSH: ' shopee , lazada ' }).MARKETPLACE_APP_PUSH).toBe(' shopee , lazada ');
  });
  it('refuses an adapter id it does not know, so a typo never turns a route on or off silently', () => {
    for (const bad of ['laz', 'lazada,sandbox', 'tiktok', 'LAZADA', 'lazada;shopee']) {
      expect(() => loadConfig({ ...BASE, MARKETPLACE_APP_PUSH: bad }), bad).toThrow(/lazada, tiktok_shop and shopee/);
    }
  });
});

describe('which apps take app-level pushes', () => {
  it('unset: Lazada only, even with every app set and every adapter offered (nothing changes for a deployment that never set the variable)', () => {
    expect(on({})).toEqual(['lazada']);
    expect(on({ MARKETPLACE_APP_PUSH: undefined })).toEqual(['lazada']);
    expect(Object.keys(marketplacePartnerAppsOf(loadConfig({ ...BASE, ...ALL })))).toEqual(['lazada']);
  });
  it('empty: none', () => {
    expect(on({ MARKETPLACE_APP_PUSH: '' })).toEqual([]);
    expect(Object.keys(marketplacePartnerAppsOf(loadConfig({ ...BASE, ...ALL, MARKETPLACE_APP_PUSH: '' })))).toEqual([]);
  });
  it('a list: exactly the adapters named, in any order and with spaces; naming one does not turn another on', () => {
    expect(on({ MARKETPLACE_APP_PUSH: 'lazada,tiktok_shop,shopee' })).toEqual(['lazada', 'shopee', 'tiktok_shop']);
    expect(on({ MARKETPLACE_APP_PUSH: ' shopee , tiktok_shop ' })).toEqual(['shopee', 'tiktok_shop']);
    expect(on({ MARKETPLACE_APP_PUSH: 'tiktok_shop' })).toEqual(['tiktok_shop']);
    expect(on({ MARKETPLACE_APP_PUSH: 'shopee' })).toEqual(['shopee']);
  });
  it('an adapter that is listed but has no complete app, or is not offered, stays off', () => {
    const { MARKETPLACE_TIKTOK_SERVICE_ID: _serviceId, ...noTiktokServiceId } = ALL;
    const { MARKETPLACE_SHOPEE_PARTNER_KEY: _partnerKey, ...noShopeeKey } = ALL;
    const list = 'lazada,tiktok_shop,shopee';
    expect(Object.keys(marketplacePartnerAppsOf({ ...noTiktokServiceId, MARKETPLACE_APP_PUSH: list })).sort()).toEqual(['lazada', 'shopee']);
    expect(Object.keys(marketplacePartnerAppsOf({ ...noShopeeKey, MARKETPLACE_APP_PUSH: list })).sort()).toEqual(['lazada', 'tiktok_shop']);
    // Listed, app complete, but the deployment does not offer the adapter (MARKETPLACE_PROVIDERS): off.
    expect(on({ MARKETPLACE_PROVIDERS: 'lazada', MARKETPLACE_APP_PUSH: list })).toEqual(['lazada']);
    expect(on({ MARKETPLACE_PROVIDERS: 'sandbox', MARKETPLACE_APP_PUSH: list })).toEqual([]);
    // Nothing set at all: nothing on, whatever the list says.
    expect(Object.keys(marketplacePartnerAppsOf({ MARKETPLACE_PROVIDERS: list, MARKETPLACE_APP_PUSH: list }))).toEqual([]);
  });
});

describe('how the variable reaches the kernel', () => {
  it('compose passes it without a colon, so an unset variable passes `lazada` and an empty one passes empty, and .env.example documents it unset', () => {
    const compose = readFileSync(fileURLToPath(new URL('../../../docker-compose.yml', import.meta.url)), 'utf8');
    expect(compose).toContain('MARKETPLACE_APP_PUSH: ${MARKETPLACE_APP_PUSH-lazada}');
    // The colon form would turn an unset variable into an empty one, which means none: it must never be the line.
    expect(compose).not.toContain('MARKETPLACE_APP_PUSH: ${MARKETPLACE_APP_PUSH:-');
    const example = readFileSync(fileURLToPath(new URL('../../../.env.example', import.meta.url)), 'utf8');
    expect(example).toMatch(/^# MARKETPLACE_APP_PUSH=lazada$/m);
    expect(example).not.toMatch(/^MARKETPLACE_APP_PUSH=/m);
  });
});
