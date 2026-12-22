// SPDX-License-Identifier: AGPL-3.0-only
// Accounting Partner Connect Slice 3 unit tests (#11761, Refs #11267, ADR-0070):
// verifies fail-safe ACCOUNTING_PARTNER_DIRECTORY_JSON parsing in loadConfig.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.ts';

const BASE_ENV: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgres://ludy_app:pw@127.0.0.1:5432/ludy_test',
  AUTH_JWT_SECRET: 'test-only-partner-config-secret-0123456789-abcdef',
  AUTH_ISSUER: 'ludy-auth-test',
  AUTH_SESSION_CHECK: 'off',
};

const VALID_DIRECTORY = {
  version: 1,
  partners: [
    {
      id: 'example-cpa',
      name: 'Example Accounting Partner',
      tagline: 'Monthly bookkeeping and tax review',
      description: 'Vendor-neutral test partner entry for directory validation.',
      logoUrl: 'https://cdn.example.com/partners/example-cpa.svg',
      websiteUrl: 'https://partner.example.com',
      privacyUrl: 'https://partner.example.com/privacy',
      supportUrl: 'https://partner.example.com/support',
      oauthClientId: 'https://partner.example.com/oauth/client-metadata.json',
      authorizeInitiateUrl: 'https://partner.example.com/connect/ludy',
      localizationPacks: ['vn'],
      countryCodes: ['VN'],
      recommendedScopes: ['finance:partner:read', 'finance:partner:dossier'],
      defaultDuration: '30d',
      recommended: true,
    },
  ],
};

describe('ACCOUNTING_PARTNER_DIRECTORY_JSON config loader (#11761)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults silently to an empty directory when unset', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const config = loadConfig({ ...BASE_ENV });
    expect(config.accountingPartnerDirectory).toEqual({ version: 1, partners: [] });
    expect(warn).not.toHaveBeenCalled();
  });

  it('parses a valid HTTPS partner directory without warnings', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const config = loadConfig({
      ...BASE_ENV,
      ACCOUNTING_PARTNER_DIRECTORY_JSON: JSON.stringify(VALID_DIRECTORY),
    });
    expect(config.accountingPartnerDirectory.version).toBe(1);
    expect(config.accountingPartnerDirectory.partners).toHaveLength(1);
    expect(config.accountingPartnerDirectory.partners[0]?.id).toBe('example-cpa');
    expect(warn).not.toHaveBeenCalled();
  });

  it('logs a warning and falls back to an empty directory when JSON is malformed or violates HTTPS/SSRF rules', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const malformed = loadConfig({
      ...BASE_ENV,
      ACCOUNTING_PARTNER_DIRECTORY_JSON: '{not-json',
    });
    expect(malformed.accountingPartnerDirectory).toEqual({ version: 1, partners: [] });
    expect(warn).toHaveBeenCalledTimes(1);

    warn.mockClear();
    const privateHost = loadConfig({
      ...BASE_ENV,
      ACCOUNTING_PARTNER_DIRECTORY_JSON: JSON.stringify({
        ...VALID_DIRECTORY,
        partners: [
          {
            ...VALID_DIRECTORY.partners[0],
            authorizeInitiateUrl: 'https://127.0.0.1/connect',
          },
        ],
      }),
    });
    expect(privateHost.accountingPartnerDirectory).toEqual({ version: 1, partners: [] });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
